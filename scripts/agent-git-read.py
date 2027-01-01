#!/usr/bin/env python3
"""Gemini向けに、引数を限定してGitの調査コマンドを実行する。"""
import os
import re
import subprocess
import sys

FLAGS = {
    "grep": {"-n", "--line-number", "-i", "--ignore-case", "-I", "-F", "--fixed-strings", "-E", "--extended-regexp", "-G", "--basic-regexp", "-w", "--word-regexp", "-v", "--invert-match", "-l", "--files-with-matches", "-L", "--files-without-match", "-c", "--count", "-h", "-H", "--full-name", "--cached"},
    "blame": {"-L", "-w", "-M", "-C", "--line-porcelain", "--porcelain", "--show-email", "--show-name", "--date=short", "--root"},
    "ls-tree": {"-r", "-d", "-t", "-l", "--long", "--name-only", "--name-status", "--full-name", "--full-tree"},
}


def fail():
    print("許可されていない引数です。対応する調査コマンドと許可された引数を指定してください。", file=sys.stderr)
    sys.exit(2)


def main():
    args = sys.argv[1:]
    if not args or args[0] not in FLAGS:
        fail()
    command, args = args[0], args[1:]
    positional = []
    options_done = False
    i = 0
    while i < len(args):
        arg = args[i]
        if not options_done and arg == "--":
            options_done = True
        elif not options_done and arg.startswith("-"):
            if arg not in FLAGS[command]:
                fail()
            if command == "blame" and arg == "-L":
                i += 1
                if i >= len(args) or not re.fullmatch(r"[0-9]+(?:,[0-9]+)?", args[i]):
                    fail()
        else:
            # パターン以外に任意のファイルやGitのパス指定構文を渡さない。
            if not (command == "grep" and not positional):
                if arg.startswith(("/", ":", "-")) or ".." in arg.split("/") or "\\" in arg:
                    fail()
            positional.append(arg)
        i += 1
    if not positional or (command == "blame" and len(positional) > 2):
        fail()
    env = os.environ.copy()
    env.update({"GIT_PAGER": "cat", "PAGER": "cat", "GIT_EXTERNAL_DIFF": "", "GIT_TERMINAL_PROMPT": "0"})
    return subprocess.call(["git", "--no-pager", command, *args], env=env)


if __name__ == "__main__":
    sys.exit(main())
