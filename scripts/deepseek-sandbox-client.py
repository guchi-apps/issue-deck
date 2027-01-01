#!/usr/bin/env python3
"""隔離内のコマンド`ids`（#6783。docs/deepseek.md）。

隔離内にはネットワークもGitHubの認証も無い。GitHubへの操作は、このコマンドでホストへ依頼する。

使い方:
  ids read                          Issue・担当PRのコメント・レビュー・CIの結果を読む
  ids push                          コミット済みの内容を担当ブランチへpushする（検査あり）
  ids pr --title "<題>" <<'EOF'      developへのPRを作る・本文を更新する
  ids comment [--pr] <<'EOF'        担当Issue（--prは担当PR）へコメントする
  ids ask <<'EOF'                   質問・作業の依頼を出して回答を待つ（questions配列のJSON）
  ids ask-wait <ID>                 区切りで返った質問の回答を待ち直す
  ids plan <<'EOF'                  計画を出し、承認・修正を待つ
  ids artifact <HTMLファイル>       見た目案を登録する
  ids plan-wait <ID>                区切りで返った計画の判断を待ち直す
  ids plan-review                   計画レビューが届くのを待つ
  ids wait <依存先owner/repo> <番号> <issue|pr> <条件> "<理由>" [--until <日時> [--then confirm|ready]]
  ids sync                          最新のorigin/developと担当ブランチを取り込む
  ids done                          `11.local`を外す
"""

import json
import os
import socket
import subprocess
import sys
import tempfile
import threading

SOCKET_PATH = os.environ.get("IDS_SOCKET", "/run/ids/broker.sock")
PROXY_PORT = int(os.environ.get("IDS_PROXY_PORT", "3128"))


def request(name, body):
    """`(HTTPの状態, 終了コード, 本文)`"""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.connect(SOCKET_PATH)
        head = f"POST /op/{name} HTTP/1.1\r\nHost: sandbox\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n"
        sock.sendall(head.encode() + body)
        chunks = []
        while data := sock.recv(65536):
            chunks.append(data)
    header, _, content = b"".join(chunks).partition(b"\r\n\r\n")
    lines = header.decode("latin-1").split("\r\n")
    status = int(lines[0].split()[1])
    fields = dict(line.split(": ", 1) for line in lines[1:] if ": " in line)
    # フックの返り値はClaude Codeが標準出力から読む（返事の終了時の差し戻し。#6809）
    if name == "hook" and status == 200 and content.strip():
        print(content.decode("utf-8", "replace"))
    return status, int(fields.get("X-Exit-Code", "0" if status == 200 else "1")), content


def call(name, payload):
    status, code, content = request(name, json.dumps(payload).encode())
    text = content.decode("utf-8", "replace")
    if text:
        print(text, file=sys.stdout if status == 200 else sys.stderr)
    return code


def git(*args, check=True):
    return subprocess.run(["git", *args], check=check, capture_output=True, text=True, errors="replace").stdout.strip()


def push():
    with tempfile.TemporaryDirectory() as directory:
        path = os.path.join(directory, "push.bundle")
        created = subprocess.run(
            ["git", "bundle", "create", "--quiet", path, "HEAD", "--not", "refs/remotes/origin/develop"],
            capture_output=True,
            text=True,
        )
        if created.returncode != 0:
            print(f"pushするコミットがありません: {created.stderr.strip()}", file=sys.stderr)
            return 1
        with open(path, "rb") as handle:
            status, code, content = request("push", handle.read())
    print(content.decode("utf-8", "replace"), file=sys.stdout if status == 200 else sys.stderr)
    if status == 200:
        branch = git("branch", "--show-current")
        git("update-ref", f"refs/remotes/origin/{branch}", "HEAD", check=False)
    return code


def sync(quiet=False):
    status, code, content = request("sync", b"{}")
    if status != 200:
        print(content.decode("utf-8", "replace"), file=sys.stderr)
        return code
    with tempfile.TemporaryDirectory() as directory:
        path = os.path.join(directory, "sync.bundle")
        with open(path, "wb") as handle:
            handle.write(content)
        git("fetch", "--quiet", path, "+refs/remotes/origin/*:refs/remotes/origin/*")
    if not quiet:
        print("origin/developと担当ブランチを最新にしました（取り込むにはマージしてください）。")
    return 0


def has_local_only_work():
    """HEADの外にしか無い作業があるか（未コミット・stash・別ブランチ）。確かめられなければ「ある」"""
    try:
        return any(
            git(*args)
            for args in (
                ("status", "--porcelain"),
                ("stash", "list"),
                ("rev-list", "--max-count=1", "--branches", "--not", "HEAD", "--remotes"),
            )
        )
    except (OSError, subprocess.SubprocessError):
        return True


def hook():
    """Claude Codeのフック。失敗してもセッションは止めない"""
    try:
        data = json.loads(sys.stdin.read())
        if data.get("hook_event_name") == "Stop":
            data["head"] = git("rev-parse", "HEAD", check=False)
            data["dirty"] = has_local_only_work()
        request("hook", json.dumps(data).encode())
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return 0


def pipe(source, target):
    try:
        while data := source.recv(65536):
            target.sendall(data)
    except OSError:
        pass
    finally:
        for sock in (source, target):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def start_forwarder():
    """隔離内の`127.0.0.1:<ポート>`を、ホストの中継（UNIXソケット）へつなぐ"""
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", PROXY_PORT))
    listener.listen(64)

    def accept_loop():
        while True:
            client, _ = listener.accept()
            upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                upstream.connect(SOCKET_PATH)
            except OSError:
                client.close()
                continue
            for pair in ((client, upstream), (upstream, client)):
                threading.Thread(target=pipe, args=pair, daemon=True).start()

    threading.Thread(target=accept_loop, daemon=True).start()


def run_session(command):
    """中継を立ててからエージェントを起動する"""
    import signal

    start_forwarder()
    # 取り込めないまま始めると、push済みのコミットを見落とした古い状態で作業してしまう
    try:
        code = sync(quiet=True)
    except (OSError, ValueError, IndexError, subprocess.SubprocessError) as error:
        print(f"{error}", file=sys.stderr)
        code = 1
    if code != 0:
        print("Error: 最新のorigin/developと担当ブランチを取り込めないため、セッションを開始しません。", file=sys.stderr)
        return code
    child = subprocess.Popen(command)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    return child.wait()


def main(argv):
    command, args = (argv[0], argv[1:]) if argv else ("", [])
    if command == "run" and args[:1] == ["--"]:
        return run_session(args[1:])
    if command == "hook":
        return hook()
    if command == "push" and not args:
        return push()
    if command == "sync" and not args:
        return sync()
    if command in ("read", "done", "plan-review") and not args:
        return call(command, {})
    if command == "pr" and len(args) == 2 and args[0] == "--title":
        return call("pr", {"title": args[1], "body": sys.stdin.read()})
    if command == "comment" and args in ([], ["--pr"]):
        return call("comment", {"body": sys.stdin.read(), "target": "pr" if args else "issue"})
    if command == "ask" and not args:
        return call("ask", {"questions": sys.stdin.read()})
    if command == "ask-wait" and len(args) == 1:
        return call("ask-wait", {"id": args[0]})
    if command == "plan" and not args:
        return call("plan", {"plan": sys.stdin.read()})
    if command == "artifact" and len(args) == 1:
        try:
            with open(args[0], "rb") as handle:
                raw = handle.read(2 * 1024 * 1024 + 1)
            if len(raw) > 2 * 1024 * 1024 or not args[0].lower().endswith((".html", ".htm")):
                raise ValueError("HTMLは2MiB以下の.htmlまたは.htmファイルにしてください。")
            return call("artifact", {"html": raw.decode("utf-8")})
        except (OSError, ValueError) as error:
            print(f"HTMLを読み込めません: {error}", file=sys.stderr)
            return 1
    if command == "plan-wait" and len(args) == 1:
        return call("plan-wait", {"id": args[0]})
    if command == "wait" and len(args) >= 5:
        payload = dict(zip(("depRepo", "depNumber", "kind", "conditions", "reason"), args[:5]))
        rest = args[5:]
        if len(rest) % 2 == 0 and all(flag in ("--until", "--then") for flag in rest[0::2]):
            payload.update({flag[2:]: value for flag, value in zip(rest[0::2], rest[1::2])})
            return call("wait", payload)
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
