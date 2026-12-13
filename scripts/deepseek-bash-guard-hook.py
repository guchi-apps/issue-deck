#!/usr/bin/env python3
"""DeepSeekのセッションの`PreToolUse(Bash)`フック。シェルが展開を行うコマンドを拒否する。

このセッションの環境変数には接続先のAPIキーがあり、`git commit`・`gh issue comment`・
`submit-plan.sh -`の本文は公開リポジトリへ出る。引用符なしのヒアドキュメント（`<<EOF`）や
二重引用符の中の`$VAR`は実行前にシェルが値へ置き換えるため、受け取るスクリプト側では防げない。
許可規則の照合がこの形をどう扱うかに依存せず、ここで拒否する（docs/deepseek.md）。

拒否するもの: 単一引用符と引用符付きヒアドキュメントの外にある`$`・バッククォート、
区切り語を引用符で囲んでいないヒアドキュメント。
"""

import json
import re
import sys

HEREDOC = re.compile(r"""<<(-?)[ \t]*(?:'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)"|\\([A-Za-z0-9_]+))(?=$|[\s;&|<>()])""")
WORD_BREAK = " \t\n;&|()<>"


def find_expansion(command):
    """展開が起きうる形なら理由を返す。無ければNone。"""
    variable = "`$`かバッククォートが、展開される位置にあります"
    pending = []  # 本文をまだ読んでいないヒアドキュメント: (区切り語, <<-か)
    quote = ""
    escaped_end = -1  # 直前のエスケープが終わる位置。そこの`#`は単語の途中
    i = 0
    while i < len(command):
        char = command[i]
        # `<`の直後の行継続は、`<<`を見分ける前に取り除く
        while not quote and char == "<" and command.startswith("\\\n", i + 1):
            command = command[: i + 1] + command[i + 3 :]
        if quote == '"':
            if char == "\\":
                i += 2
                continue
            if char in "$`":
                return variable
            if char == '"':
                quote = ""
            i += 1
        elif command.startswith("\\\n", i):
            # 行継続はシェルが先に取り除く（`<\<改行><EOF`が`<<EOF`になる）
            command = command[:i] + command[i + 2 :]
        elif char == "\\":
            i += 2
            escaped_end = i
        elif char == "'":
            end = command.find("'", i + 1)
            i = len(command) if end < 0 else end + 1
        elif char == '"':
            quote = '"'
            i += 1
        elif char in "$`":
            return variable
        elif char == "#" and (i == 0 or (i != escaped_end and command[i - 1] in WORD_BREAK)):
            end = command.find("\n", i)
            i = len(command) if end < 0 else end
        elif command.startswith("<<<", i):
            i += 3
        elif command.startswith("<<", i):
            match = HEREDOC.match(command, i)
            if not match:
                return "ヒアドキュメントの区切り語が引用符で囲まれていません"
            pending.append((match.group(2) or match.group(3) or match.group(4), match.group(1) == "-"))
            i = match.end()
        elif char == "\n" and pending:
            i += 1
            for delimiter, strip_tabs in pending:
                while i < len(command):
                    end = command.find("\n", i)
                    end = len(command) if end < 0 else end
                    line = command[i:end]
                    i = end + 1
                    if (line.lstrip("\t") if strip_tabs else line) == delimiter:
                        break
            pending = []
        else:
            i += 1
    return None


def main():
    try:
        command = json.load(sys.stdin).get("tool_input", {}).get("command", "")
        reason = find_expansion(command) if command else None
    except Exception:
        reason = "コマンドを解析できませんでした"
    if reason is None:
        return
    print(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": (
                        f"DeepSeekのセッションでは実行できません: {reason}。"
                        "本文は`<<'EOF'`のヒアドキュメントで渡し、それ以外の値は単一引用符で囲んで直接書いてください。"
                    ),
                }
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
