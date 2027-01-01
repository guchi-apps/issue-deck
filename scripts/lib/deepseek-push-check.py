"""DeepSeekの隔離セッションが出すものを、公開の場所へ送る前に機械的に調べる（#6783）。

対象は2種類。**引っかかったら送らずに人へ渡す**（CIが走る前に止める）。

- コミット（`check_commits`）: コミットごとの追加行・変更したパス・コミット文・Author
- 投稿する文章（`check_text`）: Issueコメント・PRのタイトルと本文・計画

返すのは「分類と場所」だけで、**当たった値そのものは返さない**（理由の説明は公開Issueへ書くため）。
"""

import re
import subprocess

AGENT_EMAIL = "claude-code@example.com"

SECRET_PATTERNS = (
    ("秘密鍵", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY")),
    ("GitHubトークン", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})")),
    ("APIキー", re.compile(r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}")),
    ("AWSアクセスキー", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Google APIキー", re.compile(r"\bAIza[0-9A-Za-z_-]{35}")),
    ("Slackトークン", re.compile(r"\bxox[abposr]-[0-9A-Za-z-]{10,}")),
    ("JWT", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    (
        "パスワードを含む接続先",
        re.compile(r"\b[a-z][a-z0-9+.-]*://[^\s:/@'\"`]+:[^\s@'\"`$<{]+@(?!localhost|127\.0\.0\.1|db[:/])[^\s'\"`]+"),
    ),
)

PERSONAL_PATTERNS = (
    ("メールアドレス", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b")),
    ("電話番号", re.compile(r"(?<![0-9-])0[789]0-?\d{4}-?\d{4}(?![0-9-])")),
    ("tailnetのホスト名", re.compile(r"\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b")),
    ("tailnetのアドレス", re.compile(r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b")),
)

# 例・規約として本文に現れてよいメールアドレス
SAFE_EMAIL = re.compile(
    r"@(?:example\.(?:com|org|net|jp)|[A-Za-z0-9.-]*\.(?:test|invalid|example|local)|users\.noreply\.github\.com)$"
    r"|^noreply@anthropic\.com$|^git@github\.com$",
    re.I,
)
SAFE_TAILNET = re.compile(r"(?:example|xxx|tailnet)", re.I)

# GitHubが他のIssueを閉じる語・他の人やボットを呼ぶ記述。担当の外へ作用させない
CLOSING_KEYWORD = re.compile(
    r"\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b\s*:?\s*(?:#\d+|[\w.-]+/[\w.-]+#\d+|https://github\.com/\S+/issues/\d+)",
    re.I,
)
BOT_MENTION = re.compile(r"(?<![\w/`])@(?:claude|codex|gemini-cli|copilot)\b", re.I)

DEPENDENCY_FILES = re.compile(
    r"(?:^|/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|"
    r"\.npmrc|\.pnpmfile\.cjs|\.yarnrc(?:\.yml)?|requirements[^/]*\.txt|pyproject\.toml|uv\.lock|poetry\.lock|"
    r"Pipfile(?:\.lock)?|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|Gemfile(?:\.lock)?|Podfile(?:\.lock)?|"
    r"Package\.(?:swift|resolved)|Dockerfile|\.gitmodules)$"
)
ENV_FILE = re.compile(r"(?:^|/)\.env(?:\.(?!example$|local\.example$)[^/]*)?$")


def scan(text):
    """文章に含まれる秘密値・個人情報の分類を返す"""
    found = []
    for label, pattern in SECRET_PATTERNS:
        if pattern.search(text):
            found.append(label)
    for label, pattern in PERSONAL_PATTERNS:
        for match in pattern.finditer(text):
            value = match.group(0)
            if label == "メールアドレス" and SAFE_EMAIL.search(value):
                continue
            if label == "tailnetのホスト名" and SAFE_TAILNET.search(value):
                continue
            found.append(label)
            break
    return found


def check_text(text, where):
    reasons = [f"{where}: {label}" for label in scan(text)]
    if CLOSING_KEYWORD.search(text):
        reasons.append(f"{where}: Issueを閉じる語（closes・fixes・resolves）")
    if BOT_MENTION.search(text):
        reasons.append(f"{where}: ボットの呼び出し")
    return reasons


def check_path(path):
    if path == ".github" or path.startswith(".github/"):
        return "`.github/**`の変更"
    if DEPENDENCY_FILES.search(path):
        return "依存関係の変更"
    if ENV_FILE.search(path):
        return "`.env`系のファイル"
    return None


def _git(repo, *args):
    return subprocess.run(
        ["git", "-C", repo, "-c", "core.quotePath=false", *args],
        check=True,
        capture_output=True,
    ).stdout.decode("utf-8", "replace")


def check_commits(repo, excluded, head):
    """`excluded`から届かない`head`側の各コミットを調べる。`repo`は**ホストだけが書けるリポジトリ**を渡すこと"""
    reasons = []

    def add(reason):
        if reason not in reasons:
            reasons.append(reason)

    commits = _git(repo, "rev-list", "--reverse", head, "--not", *excluded).split()
    for commit in commits:
        short = commit[:8]
        meta = _git(repo, "show", "-s", "--format=%ae%x00%ce%x00%an%x00%cn%x00%B", commit)
        author_email, committer_email, author_name, committer_name, message = meta.split("\0", 4)
        if author_email != AGENT_EMAIL or committer_email != AGENT_EMAIL:
            add(f"コミット{short}: AuthorかCommitterが`{AGENT_EMAIL}`でない")
        for reason in check_text(f"{author_name}\n{committer_name}\n{message}", f"コミット{short}の説明"):
            add(reason)

        # 1つ前との差分（マージは、どの親とも違う内容だけ）。名前の変更は削除＋追加として扱う
        merge = len(_git(repo, "rev-list", "--parents", "-n", "1", commit).split()) > 2
        diff_args = ["diff-tree", "--root", "-r", "--no-renames", "--no-commit-id"]
        if merge:
            diff_args.append("-c")
        raw = _git(repo, *diff_args, "-z", "--raw", commit)
        fields = raw.split("\0")
        for header, path in zip(fields[0::2], fields[1::2]):
            modes = header.lstrip(":").split()
            new_mode = modes[len(header) - len(header.lstrip(":"))]
            reason = check_path(path)
            if reason:
                add(f"{reason}（`{path}`）")
            if new_mode in ("120000", "160000"):
                add(f"シンボリックリンク・サブモジュールの追加（`{path}`）")
            for label in scan(path):
                add(f"コミット{short}のファイル名: {label}")

        patch = _git(repo, "show", "--format=", "--no-renames", "--no-textconv", "--no-ext-diff", "--cc", commit)
        current = ""
        added = {}
        for line in patch.splitlines():
            if line.startswith(("diff --git ", "diff --cc ", "diff --combined ")):
                current = line.split(" b/", 1)[-1] if " b/" in line else line.split(" ", 2)[-1]
            elif line.startswith(("Binary files ", "GIT binary patch")):
                add(f"中身を調べられないバイナリ（`{current}`）")
            elif line.startswith(("+++", "---", "@@")):
                continue
            elif "+" in line[: 2 if merge else 1]:
                added.setdefault(current, []).append(line[2 if merge else 1 :])
        for path, lines in added.items():
            for label in scan("\n".join(lines)):
                add(f"{label}（`{path}`）")

    return reasons
