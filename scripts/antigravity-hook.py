#!/usr/bin/env python3
"""Issue Deck で起動した Antigravity の親会話の状態だけを通知する。"""

import json
import os
from pathlib import Path
import shlex
import subprocess
import sys


EVENTS = {
    "SessionStart": "AntigravityWorking",
    "PreInvocation": "AntigravityWorking",
    "Stop": "AntigravityIdle",
}


def main():
    if sys.argv[1:] == ["--config"]:
        command = "python3 " + shlex.quote(str(Path(__file__).resolve()))
        # `hooks` で包むのは PreToolUse・PostToolUse だけ。ここの3イベントはハンドラーを直接並べる。
        # 形を誤ると agy はファイル全体の読み込みを拒否し、フックが1つも動かない（#6832）。
        handlers = [{"type": "command", "command": command}]
        print(json.dumps({"issue-deck": dict.fromkeys(EVENTS, handlers)}, indent=2))
        return

    number = os.getenv("ISSUE_DECK_AGY_NUMBER", "")
    repo = os.getenv("ISSUE_DECK_AGY_REPO")
    slug = os.getenv("ISSUE_DECK_AGY_SLUG")
    if os.getenv("ISSUE_DECK_AGENT") != "gemini" or not number.isdigit() or not repo or not slug:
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

    # 通知先には会話本文や転記ファイルのパスを渡さない。
    notify = Path(__file__).with_name("session-notify.sh")
    subprocess.run(
        [notify, number, repo, slug],
        input=json.dumps({"hook_event_name": "AntigravityWorking" if working else EVENTS[event]}),
        stdout=subprocess.DEVNULL,
        text=True,
        check=False,
    )


if __name__ == "__main__":
    main()
    if sys.argv[1:] != ["--config"]:
        # フックは標準出力にJSONを返す決まり。何も指示しない。
        print("{}")
