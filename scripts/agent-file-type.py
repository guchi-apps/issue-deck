#!/usr/bin/env python3
"""Gemini向けに、引数と対象パスを限定してファイル種別を確認する（#6867）。"""
import os
import subprocess
import sys

FLAGS = {
    "-b",
    "--brief",
    "-i",
    "--mime",
    "--mime-type",
    "--mime-encoding",
    "--extension",
    "-k",
    "--keep-going",
    "-N",
    "--no-pad",
}


def fail(message="許可されていない引数または対象パスです。"):
    print(message, file=sys.stderr)
    sys.exit(2)


def allowed_roots():
    cwd = os.path.realpath(os.getcwd())
    image_dir = os.environ.get("ISSUE_DECK_IMAGE_DIR") or os.path.join(
        os.environ.get("TMPDIR") or "/tmp", "issue-deck-images"
    )
    return (cwd, os.path.realpath(image_dir))


def is_within(path, root):
    try:
        return os.path.commonpath([path, root]) == root
    except ValueError:
        return False


def main():
    args = sys.argv[1:]
    if not args:
        fail("Usage: agent-file-type.py [options] <file>...")

    options = []
    targets = []
    options_done = False
    for arg in args:
        if not options_done and arg == "--":
            options_done = True
            continue
        if not options_done and arg.startswith("-"):
            if arg not in FLAGS:
                fail(f"許可されていないオプションです: {arg}")
            options.append(arg)
        else:
            if not arg or arg.startswith("-"):
                fail(f"許可されていない対象パスです: {arg}")
            targets.append(arg)

    if not targets:
        fail("対象ファイルを1つ以上指定してください。")

    roots = allowed_roots()
    resolved_targets = []
    for target in targets:
        real = os.path.realpath(target)
        if not any(is_within(real, root) for root in roots):
            fail(f"許可された範囲外のパスは指定できません: {target}")
        resolved_targets.append(target)

    return subprocess.call(["file", *options, "--", *resolved_targets])


if __name__ == "__main__":
    sys.exit(main())
