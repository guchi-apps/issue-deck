#!/usr/bin/env python3
"""Issue Deck で起動した Antigravity の親会話の状態だけを通知する。"""

import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import time


EVENTS = {
    "SessionStart": "AntigravityWorking",
    "PreInvocation": "AntigravityWorking",
    "Stop": "AntigravityIdle",
}

# 許可待ちを知らせるフックは無いので、`--log-file`のログから拾う（#6872。1.6.7の実測）。
# 会話本文に同じ文字列が混ざっても拾わないよう、行頭の出力元（ファイル名）まで照合する。
LOG_PREFIX = r"^I\d{4} [\d:.]+\s+\d+ "
LOG_ASKED = re.compile(LOG_PREFIX + r'tool_confirmation_manager\.go:\d+\] Surfacing tool confirmation: .* at step (\d+)')
LOG_ANSWERED = re.compile(LOG_PREFIX + r"input_loop\.go:\d+\] Responding to tool confirmation: .*stepIdx=(\d+), approved=(true|false)")
LOG_CLEARED = re.compile(LOG_PREFIX + r"input_loop\.go:\d+\] Interrupt cleared pending tool confirmation")


def session():
    """通知先の引数。Issue Deck が起動した Gemini のセッションでなければ None。"""
    number = os.getenv("ISSUE_DECK_AGY_NUMBER", "")
    repo = os.getenv("ISSUE_DECK_AGY_REPO")
    slug = os.getenv("ISSUE_DECK_AGY_SLUG")
    if os.getenv("ISSUE_DECK_AGENT") != "gemini" or not number.isdigit() or not repo or not slug:
        return None
    return [number, repo, slug]


def send(target, event):
    # 通知先には会話本文や転記ファイルのパスを渡さない。
    notify = Path(__file__).with_name("session-notify.sh")
    subprocess.run(
        [notify, *target],
        input=json.dumps({"hook_event_name": event}),
        stdout=subprocess.DEVNULL,
        text=True,
        check=False,
    )


def permission_event(line, pending):
    """ログの1行で`pending`（答えを待っている手順）を更新し、通知するイベントを返す。"""
    if asked := LOG_ASKED.match(line):
        pending.add(asked[1])
        # 2件目以降は、すでに確認待ちを出している
        return "AntigravityPermission" if len(pending) == 1 else None
    if answered := LOG_ANSWERED.match(line):
        if answered[1] not in pending:
            return None
        pending.discard(answered[1])
        if pending:
            return None
        # 拒否（No, cancel）は応答ごと中断し、`Stop`が飛ばないまま次の指示を待つ
        return "AntigravityWorking" if answered[2] == "true" else "AntigravityIdle"
    if LOG_CLEARED.match(line) and pending:
        pending.clear()
        # Esc での取り消し。こちらも`Stop`が飛ばない
        return "AntigravityIdle"
    return None


def watch(log, parent):
    """`log`を末尾まで追い続ける。起動元（`parent`）が居なくなったら終える。"""
    target = session()
    if not target:
        return
    pending = set()
    position = 0
    while os.getppid() == parent:
        try:
            with open(log, "rb") as f:
                f.seek(position)
                chunk = f.read()
        except OSError:
            chunk = b""
        # 書きかけの行は次の回に読み直す
        complete = chunk[: chunk.rfind(b"\n") + 1]
        position += len(complete)
        for line in complete.decode("utf-8", "replace").splitlines():
            if event := permission_event(line, pending):
                send(target, event)
        time.sleep(1)


def main():
    if sys.argv[1:] == ["--config"]:
        command = "python3 " + shlex.quote(str(Path(__file__).resolve()))
        # `hooks` で包むのは PreToolUse・PostToolUse だけ。ここの3イベントはハンドラーを直接並べる。
        # 形を誤ると agy はファイル全体の読み込みを拒否し、フックが1つも動かない（#6832）。
        handlers = [{"type": "command", "command": command}]
        print(json.dumps({"issue-deck": dict.fromkeys(EVENTS, handlers)}, indent=2))
        return

    if sys.argv[1:2] == ["--watch-log"]:
        watch(sys.argv[2], os.getppid())
        return

    target = session()
    if not target:
        return

    try:
        hook = json.load(sys.stdin)
    except (ValueError, OSError):
        return
    if not isinstance(hook, dict):
        return
    event = hook.get("hookEventName")
    conversation = hook.get("conversationId")
    if not isinstance(event, str) or event not in EVENTS or not conversation:
        return
    if hook.get("rootConversationId", conversation) != conversation:
        return
    # 応答は終わっても裏の処理が残っている間は、入力待ちにしない。
    working = event == "Stop" and hook.get("fullyIdle") is False

    send(target, "AntigravityWorking" if working else EVENTS[event])


if __name__ == "__main__":
    main()
    if sys.argv[1:2] not in (["--config"], ["--watch-log"]):
        # フックは標準出力にJSONを返す決まり。何も指示しない。
        print("{}")
