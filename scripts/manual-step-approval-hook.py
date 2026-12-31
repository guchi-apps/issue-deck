#!/usr/bin/env python3
"""手作業セッションのツール呼び出しを、実行の直前にIssueDeckへ確かめる`PreToolUse`フック（#6678）。

`run-issue-session.sh`が手作業セッションにだけ、**全ツール**を対象に差し込む。

- 判定（何を自動で通すか）はIssueDeck側にある（`src/lib/manual-step-approval.ts`）。ここは
  呼び出しの内容を送り、承認待ちになったら画面で答えが出るまで待つだけ
- **「通してよい」と確かめられたとき以外は、必ず拒否を返す。** 届かない・応答が読めない・
  時間切れ・想定外の例外はすべて拒否になる
- Claude Codeは、フックの異常終了（終了コード1・127など）を拒否として扱わず、そのまま実行へ進む。
  そのため呼び出し側は必ず`… || exit 2`を付ける（`run-issue-session.sh`）

使い方: manual-step-approval-hook.py <Issue番号> <owner/repo> <作業ディレクトリ> <一時ディレクトリ>
"""

import json
import os
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request

CONFIG_FILE = os.environ.get("ISSUE_DECK_DISPATCH_ENV") or os.path.expanduser(
    "~/.config/issue-deck/dispatch.env"
)
CONFIG_NAMES = ("APP_BASE_URL", "DISPATCH_SECRET", "DISPATCH_HOST_NAME", "MANUAL_STEP_VPS_SSH_TARGET")

PATH = "/api/dispatch/sessions/command-approval"
# 画面の答えを待つ時間。`run-issue-session.sh`のフックのタイムアウトより必ず短くする
# （先に打ち切られると、拒否を返せないまま実行へ進む）
WAIT_SECONDS = int(os.environ.get("ISSUE_DECK_APPROVAL_WAIT_SECONDS") or 12 * 60 * 60)
POLL_SECONDS = float(os.environ.get("ISSUE_DECK_APPROVAL_POLL_SECONDS") or 3)
# 最初の問い合わせ・待っている間に、届かない状態を許す時間（デプロイの再起動ぐらいは越える）
FIRST_CONTACT_SECONDS = float(os.environ.get("ISSUE_DECK_APPROVAL_CONTACT_SECONDS") or 60)
LOST_SECONDS = float(os.environ.get("ISSUE_DECK_APPROVAL_LOST_SECONDS") or 8 * 60)


class Denied(Exception):
    """拒否して、理由をエージェントへ返す"""


def read_config():
    """`dispatch.env`はシェルの構文なので、シェルに読ませて必要な値だけ受け取る"""
    script = 'set +eu; [ -f "$0" ] && . "$0" >/dev/null 2>&1; for n in "$@"; do printf "%s\\0" "${!n:-}"; done'
    out = subprocess.run(
        ["bash", "-c", script, CONFIG_FILE, *CONFIG_NAMES], capture_output=True, timeout=10, check=True
    ).stdout.decode("utf-8")
    return dict(zip(CONFIG_NAMES, out.split("\0")))


class IssueDeck:
    def __init__(self, base_url, secret):
        self.base_url = base_url.rstrip("/")
        self.secret = secret

    def call(self, path, body=None):
        """応答のJSON。**届かない・一時的な失敗は`None`**、受け付けられない応答は拒否"""
        request = urllib.request.Request(
            self.base_url + path,
            data=None if body is None else json.dumps(body).encode("utf-8"),
            headers={"Authorization": f"Bearer {self.secret}", "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = json.load(response)
        except urllib.error.HTTPError as error:
            # 設定か形の食い違い。待っても直らない
            if error.code in (400, 401, 403, 404):
                raise Denied(f"IssueDeckが承認の確認を受け付けませんでした（HTTP {error.code}）。") from error
            return None
        except (OSError, ValueError):
            return None
        return payload if isinstance(payload, dict) else None


def ask(deck, body):
    deadline = time.monotonic() + FIRST_CONTACT_SECONDS
    while True:
        response = deck.call(PATH, body)
        if response is not None:
            return response
        if time.monotonic() >= deadline:
            raise Denied(
                "IssueDeckに届かず、実行してよいか確かめられませんでした。"
                "時間を置いて同じ操作をやり直し、続くようなら状況を報告して終えてください。"
            )
        time.sleep(min(POLL_SECONDS, 5))


def wait_for_decision(deck, approval_id):
    """画面の答えを待つ。許可されたときだけ戻る"""
    deadline = time.monotonic() + WAIT_SECONDS
    last_contact = time.monotonic()
    while True:
        time.sleep(POLL_SECONDS)
        response = deck.call(f"{PATH}/decision?id={approval_id}")
        now = time.monotonic()
        status = response.get("status") if response else None
        if response is not None:
            last_contact = now
        if status == "APPROVED":
            return
        if status == "REJECTED":
            raise Denied(
                "利用者がこの操作を許可しませんでした。別の書き方で同じことを試さず、"
                "この操作なしで進められる作業を続けるか、理由を質問してください。"
            )
        if status in ("EXPIRED", "GONE") or now >= deadline:
            raise Denied(
                "承認の答えが無いまま時間切れになりました。実行していません。"
                "残っている作業と、承認が要る操作をまとめて報告して終えてください。"
            )
        if now - last_contact >= LOST_SECONDS:
            raise Denied("承認を待っている間にIssueDeckへ届かなくなりました。実行していません。")


def stop(_signum, _frame):
    raise Denied("承認を待っている間に中断されました。実行していません。")


def decide():
    issue, repository, session_dir, tmp_dir = sys.argv[1:5]
    call = json.load(sys.stdin)
    tool = call["tool_name"]
    config = read_config()
    if not config["APP_BASE_URL"] or not config["DISPATCH_SECRET"]:
        raise Denied("IssueDeckの宛先か鍵が設定されておらず、実行してよいか確かめられません。")
    deck = IssueDeck(config["APP_BASE_URL"], config["DISPATCH_SECRET"])

    response = ask(
        deck,
        {
            "repository": repository,
            "issue": int(issue),
            "hostName": config["DISPATCH_HOST_NAME"] or None,
            "tool": tool,
            "input": call.get("tool_input") or {},
            "cwd": call.get("cwd") or os.getcwd(),
            "home": os.path.expanduser("~"),
            "sessionDir": session_dir,
            "tmpDir": tmp_dir,
            "vpsTarget": config["MANUAL_STEP_VPS_SSH_TARGET"] or None,
            # まとめて承認した一覧（#6760）を、出したセッションにだけ効かせる
            "sessionId": call.get("session_id"),
            "waitSeconds": WAIT_SECONDS,
        },
    )
    decision = response.get("decision")
    if decision == "pass":
        # 何も返さず、Claude Codeの通常の許可判定に任せる（許可は広げない）
        return None
    if decision == "deny":
        raise Denied(str(response.get("reason") or "この操作は受け付けられません。"))
    approval_id = response.get("id")
    if decision != "wait" or not isinstance(approval_id, str) or not approval_id.isalnum():
        raise Denied("IssueDeckの応答を読み取れませんでした。実行していません。")

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        wait_for_decision(deck, approval_id)
    except BaseException:
        # 押しても誰も受け取らない依頼を画面に残さない
        try:
            deck.call(f"{PATH}/decision", {"id": approval_id})
        except Exception:  # noqa: BLE001
            pass
        raise
    return ("allow", "利用者がIssueDeckの画面でこの実行を許可しました。")


def main():
    try:
        result = decide()
    except Denied as denied:
        result = ("deny", str(denied))
    except BaseException as error:  # noqa: BLE001
        result = ("deny", f"承認の確認中に問題が起きたため、実行していません（{type(error).__name__}）。")
    if result is None:
        return
    decision, reason = result
    print(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": decision,
                    "permissionDecisionReason": reason,
                }
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
