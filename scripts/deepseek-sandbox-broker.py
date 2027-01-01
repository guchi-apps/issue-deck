#!/usr/bin/env python3
"""DeepSeekの隔離セッションの、ホスト側の中継と代行（#6783。docs/deepseek.md）。

隔離内（`bwrap`）にはネットワークもGitHubの認証もモデルのAPIキーも無い。外へ出る道は、ここが
待ち受けるUNIXソケット1本だけで、通すのは次の3つ。

- モデルのAPI（`/anthropic/v1/messages`）。キーはここで付ける
- パッケージの取得先への`CONNECT`（`PACKAGE_HOSTS`）
- 代行の依頼（`POST /op/<名前>`）。対象のリポジトリ・Issue・ブランチは起動時の値に固定する

**隔離内から届くものは、すべて信用しない。** 隔離内が書けるディレクトリで`git`を実行しない
（`.git/config`を書き換えられると、ホストで任意のコマンドが動く）。コミットはbundleの中身として
受け取り、ホストだけが書ける`host.git`へ取り込んでから調べてpushする。

使い方:
  deepseek-sandbox-broker.py prepare   # 隔離内のclone・指示ファイルを用意する
  deepseek-sandbox-broker.py serve     # ソケットで待ち受ける（SIGTERMで終わる）
"""

import http.client
import importlib.util
import json
import os
import re
import select
import signal
import socket
import socketserver
import stat
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler
from pathlib import Path

PACKAGE_HOSTS = {"registry.npmjs.org:443", "binaries.prisma.sh:443"}
TRUSTED_ASSOCIATIONS = {"OWNER", "MEMBER", "COLLABORATOR"}
TRUSTED_BOTS = {"issue-deck[bot]", "github-actions[bot]", "claude[bot]"}
IMPLEMENTER_MARKER = "<!-- issue-deck-agent:implementer -->"
FORBIDDEN_MARKER = re.compile(r"<!--\s*(?:supervisor:|issue-deck-agent:(?:planner|reviewer)|issue-deck:)")
MAX_TEXT = 60000
MAX_BUNDLE = 200 * 1024 * 1024
MAX_REQUEST = 50 * 1024 * 1024
MAX_ARTIFACT = 2 * 1024 * 1024
PLAN_CALL_WAIT_SECONDS = "540"
TRANSCRIPT_NAME = re.compile(r"^(?:[0-9a-f-]{8,64}|agent-[A-Za-z0-9_-]{1,64})\.jsonl$")
TOOL_NAMES = {"Bash", "Read", "Edit", "Write", "Grep", "Glob", "Task", "Agent", "TodoWrite", "NotebookEdit"}
DEPENDENCY_CONDITIONS = {"closed", "merged", "released", "verified"}


def load_checks():
    path = Path(__file__).resolve().parent / "lib" / "deepseek-push-check.py"
    spec = importlib.util.spec_from_file_location("deepseek_push_check", path)
    module = importlib.util.module_from_spec(spec)
    sys.dont_write_bytecode = True  # 作業ツリーに`__pycache__`を残さない
    spec.loader.exec_module(module)
    return module


CHECKS = load_checks()


class Refused(Exception):
    """依頼を断る。文面はそのまま隔離内へ返す"""


class Config:
    def __init__(self, env=os.environ):
        self.repository = env["IDS_REPOSITORY"]
        self.issue = int(env["IDS_ISSUE"])
        self.worktree = env["IDS_WORKTREE"]
        self.scripts = env["IDS_SCRIPTS_DIR"]
        self.sandbox = Path(env["IDS_SANDBOX_DIR"])
        self.socket = env.get("IDS_SOCKET", "")
        self.model_base_url = env.get("IDS_MODEL_BASE_URL", "")
        self.model_key = env.get("IDS_MODEL_KEY", "")
        self.plan_required = env.get("IDS_PLAN_REQUIRED") == "1"
        self.artifact_required = env.get("IDS_ARTIFACT_REQUIRED") == "1"
        self.projects_dir = env.get("IDS_PROJECTS_DIR") or str(Path.home() / ".claude" / "projects")
        self.app_base_url = env.get("APP_BASE_URL", "").rstrip("/")
        self.dispatch_secret = env.get("DISPATCH_SECRET", "")
        self.branch = f"issue-{self.issue}"
        self.slug = re.sub(r"[^a-zA-Z0-9]", "-", self.worktree)
        # ホストだけが書ける場所。隔離内へは見せない
        self.host = self.sandbox / "host"
        self.work = self.sandbox / "work"
        self.claude = self.sandbox / "claude"
        self.host_git = str(self.host / "repo.git")


class State:
    def __init__(self, config):
        self.path = config.host / "state.json"
        self.lock = threading.RLock()

    def read(self):
        with self.lock:
            try:
                return json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return {}

    def update(self, **values):
        with self.lock:
            data = self.read()
            data.update(values)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data), encoding="utf-8")
            os.replace(tmp, self.path)


def run(args, input_text=None, cwd=None, env=None, check=True, timeout=300):
    result = subprocess.run(
        args, input=input_text, cwd=cwd, env=env, capture_output=True, text=True, errors="replace", timeout=timeout
    )
    if check and result.returncode != 0:
        raise Refused(f"`{args[0]} {args[1] if len(args) > 1 else ''}`が失敗しました: {result.stderr.strip()[-600:]}")
    return result


def gh_json(args):
    return json.loads(run(["gh", *args]).stdout or "null")


def gh_pages(path):
    pages = gh_json(["api", "--paginate", "--slurp", path]) or []
    return [item for page in pages for item in page]


def trusted(item):
    user = (item.get("user") or {}).get("login", "")
    return item.get("author_association") in TRUSTED_ASSOCIATIONS or user in TRUSTED_BOTS


def comment_block(items, title):
    lines = [f"## {title}"]
    for item in items:
        if not trusted(item) or not (item.get("body") or "").strip():
            continue
        who = (item.get("user") or {}).get("login", "unknown")
        where = f" {item['path']}:{item.get('line') or ''}" if item.get("path") else ""
        state = f" [{item['state']}]" if item.get("state") else ""
        lines.append(f"### {who}{state}{where}（{item.get('created_at') or item.get('submitted_at') or ''}）\n{item['body']}")
    if len(lines) == 1:
        lines.append("（ありません）")
    return "\n\n".join(lines)


def fetch_issue(config):
    issue = gh_json(["api", f"repos/{config.repository}/issues/{config.issue}"])
    if not trusted(issue):
        raise Refused(f"#{config.issue} は第三者が起票したIssueなので、DeepSeekの隔離セッションでは扱いません。")
    comments = gh_pages(f"repos/{config.repository}/issues/{config.issue}/comments?per_page=100")
    return issue, comments


def find_pull_request(config):
    rows = gh_json(
        ["pr", "list", "--repo", config.repository, "--head", config.branch, "--base", "develop",
         "--state", "all", "--json", "number,state,url", "--limit", "5"]
    )
    for row in rows:
        if row["state"] == "OPEN":
            return row
    return rows[0] if rows else None


# --- 用意 -------------------------------------------------------------------


def check_uncommitted(config):
    """隔離cloneへ渡るのはコミットだけなので、元worktreeに未コミットの作業が残っていれば起動しない"""
    changes = run(["git", "-C", config.worktree, "status", "--porcelain", "--untracked-files=normal"]).stdout.splitlines()
    stashes = run(["git", "-C", config.worktree, "stash", "list", "--format=%gs"]).stdout.splitlines()
    stashed = [s for s in stashes if re.match(rf"(WIP on|On) {re.escape(config.branch)}:", s)]
    if changes or stashed:
        raise Refused(
            f"元の作業ツリー（{config.worktree}）に未コミットの変更が{len(changes)}件、stashが{len(stashed)}件あります。"
            "DeepSeekの隔離環境からは見えないため、起動しません。コミットするか取り除いてから再開してください。"
        )


def check_unseen_commits(config):
    """clone作成後に元worktreeで増えたコミットは、push済み（`ids sync`で取り込める）でなければ起動しない"""
    state = State(config).read()
    head = run(["git", "-C", config.worktree, "rev-parse", "HEAD"]).stdout.strip()
    run(["git", "-C", config.worktree, "fetch", "--quiet", "origin",
         f"+refs/heads/{config.branch}:refs/remotes/origin/{config.branch}"], check=False)
    known = [state.get("seed"), state.get("pushed"), "refs/remotes/origin/develop",
             f"refs/remotes/origin/{config.branch}"]
    for ref in filter(None, known):
        if run(["git", "-C", config.worktree, "merge-base", "--is-ancestor", head, ref], check=False).returncode == 0:
            # cloneにまだ無いコミットは、起動時の同期で渡ったことを`sync_bundle`が確かめる
            in_clone = ref in (state.get("seed"), state.get("pushed"))
            State(config).update(required=None if in_clone else head)
            return
    raise Refused(
        f"元の作業ツリー（{config.worktree}）に、隔離環境の作成後に増えた未pushのコミットがあります。"
        f"{config.branch}へpushしてから再開してください。"
    )


def prepare(config):
    check_uncommitted(config)
    issue, comments = fetch_issue(config)
    labels = [label["name"] for label in issue.get("labels", [])]
    for directory in (config.host, config.work, config.claude, config.sandbox / "home", config.sandbox / "prompt"):
        directory.mkdir(parents=True, exist_ok=True)
    os.chmod(config.sandbox, 0o700)

    marker = config.host / "initialized"
    if not marker.exists():
        # **cloneへホストがgitを実行してよいのは、隔離内が1度も触っていないこの時だけ。**
        work = str(config.work)
        develop = run(["git", "-C", config.worktree, "rev-parse", "refs/remotes/origin/develop"]).stdout.strip()
        head = run(["git", "-C", config.worktree, "rev-parse", "HEAD"]).stdout.strip()
        run(["git", "init", "--quiet", "--initial-branch", config.branch, work])
        run(["git", "-C", work, "fetch", "--quiet", "--no-tags", config.worktree,
             "+HEAD:refs/remotes/seed/head", "+refs/remotes/origin/develop:refs/remotes/origin/develop"])
        run(["git", "-C", work, "reset", "--quiet", "--hard", "refs/remotes/seed/head"])
        run(["git", "-C", work, "update-ref", "-d", "refs/remotes/seed/head"])
        State(config).update(pushed=head, base=develop, seed=head, required=None)
        marker.write_text("1", encoding="utf-8")
    else:
        check_unseen_commits(config)

    # Claude Codeの初回の確認（オンボーディング・フォルダの信頼）で止まらないようにする
    claude_json = {
        "hasCompletedOnboarding": True,
        "theme": "dark",
        "projects": {config.worktree: {"hasTrustDialogAccepted": True, "hasCompletedProjectOnboarding": True}},
    }
    (config.claude / ".claude.json").unlink(missing_ok=True)
    (config.claude / ".claude.json").write_text(json.dumps(claude_json), encoding="utf-8")

    template = (Path(config.scripts) / "prompts" / "deepseek-implementation-agent.md").read_text(encoding="utf-8")
    values = {
        "{{REPOSITORY}}": config.repository,
        "{{ISSUE_NUMBER}}": str(config.issue),
        "{{ISSUE_TITLE}}": issue["title"],
        "{{ISSUE_LABELS}}": ", ".join(labels) or "(なし)",
        "{{ISSUE_BODY}}": issue.get("body") or "(本文なし)",
        "{{ISSUE_COMMENTS}}": comment_block(comments, "コメント"),
    }
    # 本文に含まれる`{{…}}`を二重に置き換えないよう、1回の走査で差し込む
    prompt = re.sub("|".join(map(re.escape, values)), lambda match: values[match.group(0)], template)
    (config.sandbox / "prompt" / "instructions.md").write_text(prompt, encoding="utf-8")


# --- 転記 -------------------------------------------------------------------


def mirror_transcripts(config, state):
    """隔離内の転記を、ホストの`~/.claude/projects`へ写す（使用量の集計・中断の検知が読む場所）。

    シンボリックリンクはたどらない。写した先の目印があるディレクトリは、Claudeのセッションが
    `--continue`で再開しない（`run-issue-session.sh`。隔離内が作った会話を権限のある場所で続けない）。
    """
    source = config.claude / "projects" / config.slug
    dest = Path(config.projects_dir) / config.slug
    owned = set(state.read().get("mirrored", []))
    changed = False
    for root, dirs, files in os.walk(source, followlinks=False):
        dirs[:] = [d for d in dirs if re.match(r"^[0-9a-f-]{8,64}$|^subagents$", d) and not os.path.islink(os.path.join(root, d))]
        relative = os.path.relpath(root, source)
        if os.path.islink(root) or os.path.islink(source) or os.path.islink(config.claude / "projects"):
            continue
        for name in files:
            if not TRANSCRIPT_NAME.match(name):
                continue
            key = os.path.normpath(os.path.join(relative, name))
            target = dest / key
            if key not in owned and target.exists():
                continue  # 自分が作っていないファイル（過去のClaudeの会話など）は上書きしない
            try:
                fd = os.open(os.path.join(root, name), os.O_RDONLY | os.O_NOFOLLOW)
            except OSError:
                continue
            with os.fdopen(fd, "rb") as handle:
                info = os.fstat(handle.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BUNDLE:
                    continue
                # 走査の後で途中のディレクトリがリンクへ差し替わっても、置き場の外は写さない
                if not os.path.realpath(f"/proc/self/fd/{handle.fileno()}").startswith(f"{config.claude.resolve()}{os.sep}"):
                    continue
                if target.exists() and target.stat().st_mtime_ns == info.st_mtime_ns:
                    continue
                data = handle.read(info.st_size)
            target.parent.mkdir(parents=True, exist_ok=True)
            (dest / ".issue-deck-deepseek").write_text("", encoding="utf-8")
            if key not in owned:
                owned.add(key)
                changed = True
                state.update(mirrored=sorted(owned))
            tmp = target.with_name(target.name + ".tmp")
            tmp.write_bytes(data)
            os.utime(tmp, ns=(info.st_atime_ns, info.st_mtime_ns))
            os.replace(tmp, target)
    return changed


# --- 代行 -------------------------------------------------------------------


class Broker:
    def __init__(self, config):
        self.config = config
        self.state = State(config)
        self.lock = threading.RLock()

    # 公開の場所へ出る文章の検査

    def privacy_precheck(self, text):
        """登録した語との照合はissue-deck側が持つ。確かめられなければ通さない"""
        config = self.config
        if not config.app_base_url or not config.dispatch_secret:
            raise Refused("公開情報の点検の宛先（dispatch.env）が無いため、送れません。")
        result = {"terms": False, "hit": False}
        for start in range(0, len(text), MAX_TEXT - 1000):
            request = urllib.request.Request(
                f"{config.app_base_url}/api/dispatch/privacy/precheck",
                data=json.dumps({"repositoryFullName": config.repository, "text": text[start : start + MAX_TEXT]}).encode(),
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {config.dispatch_secret}"},
            )
            try:
                with urllib.request.urlopen(request, timeout=60) as response:
                    body = json.load(response)
            except (OSError, ValueError):
                raise Refused("公開情報の点検に接続できないため、送れません。少し待ってやり直してください。")
            result["hit"] = result["hit"] or bool(body.get("hit"))
            result["terms"] = result["terms"] or bool(body.get("termMatches"))
        return result

    def check_post(self, text, where):
        if not text.strip():
            raise Refused(f"{where}が空です。")
        if len(text) > MAX_TEXT:
            raise Refused(f"{where}が長すぎます（{MAX_TEXT}文字まで）。")
        if FORBIDDEN_MARKER.search(text):
            raise Refused(f"{where}に、issue-deckが読む制御用の印が含まれています。取り除いてください。")
        reasons = CHECKS.check_text(text, where)
        if self.config.model_key and self.config.model_key in text:
            reasons.append(f"{where}: モデルのAPIキー")
        if not reasons and self.privacy_precheck(text)["hit"]:
            reasons.append(f"{where}: 公開情報の点検に該当")
        if reasons:
            raise Refused(
                "次の内容が含まれるため、送りませんでした。取り除いて送り直してください。\n- " + "\n- ".join(reasons)
            )

    def post_comment(self, number, body):
        run(["gh", "issue", "comment", str(number), "--repo", self.config.repository, "--body-file", "-"], input_text=body)

    def add_check_user(self):
        run(["gh", "issue", "edit", str(self.config.issue), "--repo", self.config.repository,
             "--add-label", "00.check-user", "--add-label", "01.check-blocked"], check=False)

    def report_blocked(self, head, reasons):
        """pushを止めたことを人へ知らせる。同じコミットでは1回だけ"""
        if self.state.read().get("blocked") == head:
            return
        listing = "\n".join(f"- {reason}" for reason in reasons[:30])
        # 場所（ファイル名）に値が入っていても公開しない
        try:
            # 登録した語も点検する。確かめられないときは載せない（#6810）
            unsafe = bool(CHECKS.scan(listing)) or self.privacy_precheck(listing)["hit"]
        except Refused:
            unsafe = True
        if unsafe:
            listing = f"- {len(reasons)}件（内容はセッションの画面を確認してください）"
        body = (
            "⛔ **DeepSeekのセッションのpushを、検査で止めました。** CIは走っていません。\n\n"
            f"{listing}\n\n"
            "### 確認の背景\n"
            "- ここまで: 隔離内でコミットし、pushを依頼しました\n"
            "- 確認の理由: 秘密値・個人情報・`.github/**`・依存関係の変更は、人が確かめるまで公開しません\n"
            "- 押すと: このコメントに答えるまでpushしません。問題の無い変更なら、人の手でpushするか、"
            "Claude Codeのセッションへ引き継いでください\n\n"
            f"{IMPLEMENTER_MARKER}"
        )
        self.post_comment(self.config.issue, body)
        self.add_check_user()
        self.state.update(blocked=head)

    def push(self, bundle):
        config = self.config
        with self.lock:
            if config.plan_required and not self.state.read().get("approved"):
                raise Refused("このIssueは計画の承認が必要です。`ids plan`で計画を出し、承認を受けてからpushしてください。")
            if config.artifact_required and not self.state.read().get("artifact_approved"):
                raise Refused("見た目案を登録し、`ids plan`で承認を受けてからpushしてください。")
            repo = config.host_git
            if not Path(repo).exists():
                run(["git", "init", "--quiet", "--bare", repo])
            url = run(["git", "-C", config.worktree, "config", "--get", "remote.origin.url"]).stdout.strip()
            run(["git", "-C", config.worktree, "fetch", "--quiet", "origin", "develop"], check=False)
            run(["git", "-C", repo, "fetch", "--quiet", "--no-tags", config.worktree,
                 "+refs/remotes/origin/develop:refs/remotes/origin/develop"])
            self.fetch_branch(url, "refs/remotes/origin/branch")

            path = config.host / "incoming.bundle"
            path.write_bytes(bundle)
            run(["git", "-C", repo, "-c", "fetch.fsckObjects=true", "fetch", "--quiet", "--no-tags",
                 str(path), "+HEAD:refs/heads/incoming"])
            head = run(["git", "-C", repo, "rev-parse", "refs/heads/incoming"]).stdout.strip()

            # developにあるものと、担当ブランチへpush済みのもの（人や自動修正のコミットを含む）は調べ直さない
            excluded = ["refs/remotes/origin/develop"]
            if run(["git", "-C", repo, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/branch"], check=False).returncode == 0:
                excluded.append("refs/remotes/origin/branch")
            reasons = CHECKS.check_commits(repo, excluded, head)
            if not reasons:
                log = run(["git", "-C", repo, "log", "-p", "--no-textconv", "--no-ext-diff", "--format=%B",
                           head, "--not", *excluded]).stdout
                text = "\n".join(line for line in log.splitlines() if not line.startswith("-"))
                if text.strip() and self.privacy_precheck(text)["terms"]:
                    reasons = ["公開情報の点検: 登録した語に該当"]
            if reasons:
                self.report_blocked(head, reasons)
                raise Refused(
                    "検査で止めました。pushしていません。Issueへ理由を投稿して人の確認待ちにしました。\n- "
                    + "\n- ".join(reasons)
                )

            result = run(["git", "-C", repo, "push", url, f"refs/heads/incoming:refs/heads/{config.branch}"], check=False)
            if result.returncode != 0:
                raise Refused(
                    "pushできませんでした。リモートが進んでいるなら`ids sync`のあとマージしてやり直してください: "
                    + result.stderr.strip()[-600:]
                )
            # `unpushed`はここで下げない。コミットしていない変更が残りうるので、下げるのは`Stop`の確認だけ
            self.state.update(pushed=head, blocked=None)
            return f"{config.branch}へpushしました（{head[:9]}）。"

    def fetch_branch(self, url, ref):
        """担当ブランチを`host.git`の`ref`へ取り込む。古い参照は残さず、「ブランチが無い」と取得の失敗を分ける"""
        repo, source = self.config.host_git, f"refs/heads/{self.config.branch}"
        run(["git", "-C", repo, "update-ref", "-d", ref], check=False)
        if run(["git", "-C", repo, "ls-remote", url, source]).stdout.strip():
            run(["git", "-C", repo, "fetch", "--quiet", "--no-tags", url, f"+{source}:{ref}"])

    def sync_bundle(self):
        """最新のdevelopと担当ブランチを、隔離内へ渡すbundleにする"""
        config = self.config
        with self.lock:
            repo = config.host_git
            if not Path(repo).exists():
                run(["git", "init", "--quiet", "--bare", repo])
            run(["git", "-C", config.worktree, "fetch", "--quiet", "origin", "develop"], check=False)
            run(["git", "-C", repo, "fetch", "--quiet", "--no-tags", config.worktree,
                 "+refs/remotes/origin/develop:refs/remotes/origin/develop"])
            url = run(["git", "-C", config.worktree, "config", "--get", "remote.origin.url"]).stdout.strip()
            self.fetch_branch(url, f"refs/remotes/origin/{config.branch}")
            refs = run(["git", "-C", repo, "for-each-ref", "--format=%(refname)", "refs/remotes/origin"]).stdout.split()
            refs = [r for r in refs if r in ("refs/remotes/origin/develop", f"refs/remotes/origin/{config.branch}")]
            required = self.state.read().get("required")
            if required:
                if not any(
                    run(["git", "-C", repo, "merge-base", "--is-ancestor", required, ref], check=False).returncode == 0
                    for ref in refs
                ):
                    raise Refused(
                        f"起動の前に確かめたコミット（{required[:9]}）を隔離環境へ渡せません。"
                        f"{config.branch}へpushされていることを確かめて、再開し直してください。"
                    )
            path = config.host / "sync.bundle"
            run(["git", "-C", repo, "bundle", "create", "--quiet", str(path), *refs])
            data = path.read_bytes()
            # 確かめるのは起動につき1回。隔離内の取り込みに失敗すれば起動せず、次の`prepare`が立て直す
            self.state.update(required=None)
            return data

    def read(self, _payload):
        config = self.config
        issue, comments = fetch_issue(config)
        parts = [
            f"# Issue #{config.issue} {issue['title']}（{issue['state']}）",
            issue.get("body") or "(本文なし)",
            comment_block(comments, "Issueのコメント"),
        ]
        pr = find_pull_request(config)
        if pr:
            number = pr["number"]
            base = f"repos/{config.repository}"
            parts.append(f"# Pull Request #{number}（{pr['state']}） {pr['url']}")
            parts.append(comment_block(gh_pages(f"{base}/issues/{number}/comments?per_page=100"), "PRのコメント"))
            parts.append(comment_block(gh_pages(f"{base}/pulls/{number}/reviews?per_page=100"), "レビュー"))
            parts.append(comment_block(gh_pages(f"{base}/pulls/{number}/comments?per_page=100"), "差分へのコメント"))
            checks = run(["gh", "pr", "checks", str(number), "--repo", config.repository], check=False).stdout
            parts.append("## CI\n" + (checks or "（ありません）"))
            failed = gh_json(["run", "list", "--repo", config.repository, "--branch", config.branch,
                              "--status", "failure", "--limit", "1", "--json", "databaseId,headSha"])
            if failed:
                log = run(["gh", "run", "view", str(failed[0]["databaseId"]), "--repo", config.repository,
                           "--log-failed"], check=False).stdout
                parts.append(f"## 直近の失敗ログ（{failed[0]['headSha'][:9]}）\n" + "\n".join(log.splitlines()[-200:]))
        return "\n\n".join(parts)

    def pr(self, payload):
        title = str(payload.get("title", "")).strip()
        body = str(payload.get("body", ""))
        if not title or "\n" in title or len(title) > 200:
            raise Refused("PRのタイトルは1行・200文字以内にしてください。")
        self.check_post(title, "PRのタイトル")
        self.check_post(body, "PRの本文")
        existing = find_pull_request(self.config)
        if existing and existing["state"] == "OPEN":
            run(["gh", "pr", "edit", str(existing["number"]), "--repo", self.config.repository,
                 "--title", title, "--body-file", "-"], input_text=body)
            return f"PRを更新しました: {existing['url']}"
        result = run(["gh", "pr", "create", "--repo", self.config.repository, "--base", "develop",
                      "--head", self.config.branch, "--title", title, "--body-file", "-"], input_text=body)
        return f"PRを作りました: {result.stdout.strip()}"

    def comment(self, payload):
        body = str(payload.get("body", ""))
        self.check_post(body, "コメント")
        number = self.config.issue
        if payload.get("target") == "pr":
            pr = find_pull_request(self.config)
            if not pr:
                raise Refused("このブランチのPRがまだありません。")
            number = pr["number"]
        if "issue-deck-agent:" not in body:
            body = f"{body.rstrip()}\n\n{IMPLEMENTER_MARKER}"
        self.post_comment(number, body)
        return "投稿しました。"

    def ask(self, payload, wait_id=None):
        """質問を登録して回答を待つ（#6809）。`(本文, 終了コード)`"""
        args, text = ["-"], None
        if wait_id is None:
            text = str(payload.get("questions", ""))
            self.check_post(text, "質問")
            try:
                valid = isinstance(json.loads(text), list)
            except ValueError:
                valid = False
            if not valid:
                raise Refused("`ids ask`には、AskUserQuestionと同じquestions配列のJSONを渡してください。")
        else:
            if not re.match(r"^[A-Za-z0-9_-]{1,64}$", wait_id):
                raise Refused("質問のIDの形式が違います。")
            if wait_id != self.state.read().get("pending_question"):
                raise Refused("このセッションで待機中の質問IDではありません。")
            args = ["--wait", wait_id]
        result = self.script(
            "submit-question.sh", args, input_text=text,
            env={"SESSION_QUESTION_CALL_WAIT_SECONDS": PLAN_CALL_WAIT_SECONDS},
        )
        if result.returncode == 4:
            match = re.search(r"submit-question\.sh --wait ([A-Za-z0-9_-]+)", result.stdout)
            self.state.update(pending_question=match.group(1) if match else None)
        else:
            self.state.update(pending_question=None)
        output = re.sub(r"\S*submit-question\.sh --wait", "ids ask-wait", result.stdout)
        if result.returncode not in (0, 4):
            output += "\n" + result.stderr.strip()[-600:]
        return output, result.returncode

    def done(self, _payload):
        run(["gh", "issue", "edit", str(self.config.issue), "--repo", self.config.repository,
             "--remove-label", "11.local"])
        return "`11.local`を外しました。"

    def script(self, name, args, input_text=None, env=None, timeout=700):
        config = self.config
        environment = {
            **{k: v for k, v in os.environ.items() if not k.startswith("IDS_")},
            "ISSUE_DECK_AGENT": "claude",
            "ISSUE_SESSION_REPOSITORY": config.repository,
            "ISSUE_SESSION_ISSUE_NUMBER": str(config.issue),
            **(env or {}),
        }
        path = str(Path(config.scripts) / name)
        return run([path, *args], input_text=input_text, cwd=config.worktree, env=environment, check=False, timeout=timeout)

    def plan(self, payload, wait_id=None):
        with self.lock:
            return self._plan(payload, wait_id)

    def _plan(self, payload, wait_id=None):
        args, text = ["-"], None
        if wait_id is None:
            text = str(payload.get("plan", ""))
            self.check_post(text, "計画")
            artifact = self.state.read().get("artifact_url")
            if self.config.artifact_required and not artifact:
                raise Refused("先に`ids artifact <HTMLファイル>`で見た目案を登録してください。")
            if self.config.artifact_required:
                text += f"\n\n見た目案: {artifact}\n"
            self.state.update(approved=False, artifact_approved=False, pending_plan=None)
        else:
            if not re.match(r"^[A-Za-z0-9_-]{1,64}$", wait_id):
                raise Refused("計画のIDの形式が違います。")
            if wait_id != self.state.read().get("pending_plan"):
                raise Refused("このセッションで待機中の計画IDではありません。")
            args = ["--wait", wait_id]
        result = self.script(
            "submit-plan.sh", args, input_text=text,
            env={"ISSUE_DECK_PLAN_STDIN_ONLY": "1", "SESSION_PLAN_CALL_WAIT_SECONDS": PLAN_CALL_WAIT_SECONDS},
        )
        if result.returncode == 0 and "計画がissue-deckの画面で承認されました。実装へ進んでください。" in result.stdout.splitlines():
            self.state.update(approved=True, artifact_approved=bool(self.state.read().get("artifact_url")), pending_plan=None)
        elif result.returncode == 4:
            match = re.search(r"submit-plan\.sh --wait ([A-Za-z0-9_-]+)", result.stdout)
            self.state.update(pending_plan=match.group(1) if match else None)
        else:
            self.state.update(pending_plan=None)
        output = re.sub(r"\S*submit-plan\.sh --wait", "ids plan-wait", result.stdout)
        if result.returncode not in (0, 4):
            output += "\n" + result.stderr.strip()[-600:]
        return output, result.returncode

    def artifact(self, payload):
        with self.lock:
            html = payload.get("html")
            if not isinstance(html, str) or not html.strip() or len(html.encode("utf-8")) > MAX_ARTIFACT:
                raise Refused("HTMLは空でないUTF-8、2MiB以下にしてください。")
            # 投稿と同じ検査をサイズ制限だけ分けて適用する。
            reasons = CHECKS.check_text(html, "見た目案")
            if FORBIDDEN_MARKER.search(html) or (self.config.model_key and self.config.model_key in html):
                reasons.append("見た目案: 制御用の印またはモデルのAPIキー")
            if not reasons and self.privacy_precheck(html)["hit"]:
                reasons.append("見た目案: 公開情報の点検に該当")
            if reasons:
                raise Refused("見た目案に送れない内容が含まれています。取り除いて送り直してください。")
            if not self.config.app_base_url or not self.config.dispatch_secret:
                raise Refused("アーティファクトの登録先がありません。")
            self.state.update(approved=False, artifact_approved=False, pending_plan=None, artifact_url=None)
            data = {"repository": self.config.repository, "issue": self.config.issue,
                    "sourcePath": f"deepseek-artifact:{self.config.repository}#{self.config.issue}", "html": html}
            request = urllib.request.Request(
                f"{self.config.app_base_url}/api/dispatch/sessions/artifact",
                data=json.dumps(data).encode(),
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {self.config.dispatch_secret}"},
            )
            try:
                with urllib.request.urlopen(request, timeout=60) as response:
                    artifact_id = json.load(response)["artifact"]["id"]
                if not isinstance(artifact_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", artifact_id):
                    raise ValueError("invalid artifact id")
            except (OSError, ValueError, KeyError, TypeError):
                raise Refused("アーティファクトを登録できませんでした。")
            url = f"{self.config.app_base_url}/artifacts/{artifact_id}"
            self.state.update(artifact_url=url)
            return f"登録しました: {url}\n`ids plan`で見た目案の承認を受けてください。"

    def plan_review(self, _payload):
        result = self.script("wait-plan-review.sh", [str(self.config.issue), "--repo", self.config.repository])
        return result.stdout

    def wait(self, payload):
        repo = str(payload.get("depRepo", ""))
        number = str(payload.get("depNumber", ""))
        kind = str(payload.get("kind", ""))
        conditions = str(payload.get("conditions", ""))
        reason = str(payload.get("reason", ""))
        until = str(payload.get("until") or "")
        then = str(payload.get("then") or "")
        valid = (
            re.match(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", repo)
            and number.isdigit()
            and kind in ("issue", "pr")
            and conditions
            and set(conditions.split(",")) <= DEPENDENCY_CONDITIONS
            and (not until or re.match(r"^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?$", until))
            and then in ("", "confirm", "ready")
        )
        if not valid:
            raise Refused("依存待ちの指定が違います（依存先owner/repo・番号・issue|pr・条件・理由）。")
        self.check_post(reason, "保留の理由")
        args = [self.config.repository, str(self.config.issue), repo, number, kind, conditions, reason]
        if until:
            args += ["--until", until]
        if then:
            args += ["--then", then]
        result = self.script("report-dependency-wait.sh", args)
        if result.returncode != 0:
            raise Refused("依存待ちを登録できませんでした: " + result.stderr.strip()[-600:])
        return result.stdout

    def hook(self, payload):
        """フックの内容は、決まった項目だけを作り直して`session-notify.sh`へ渡す"""
        config = self.config
        event = payload.get("hook_event_name")
        if event not in ("SessionStart", "Stop", "PostToolUse", "PreToolUse"):
            return ""
        session_id = str(payload.get("session_id", ""))
        if not re.match(r"^[0-9a-f-]{8,64}$", session_id):
            return ""
        with self.lock:
            mirror_transcripts(config, self.state)
        data = {
            "hook_event_name": event,
            "session_id": session_id,
            "cwd": config.worktree,
            "transcript_path": str(Path(config.projects_dir) / config.slug / f"{session_id}.jsonl"),
        }
        if event in ("PostToolUse", "PreToolUse"):
            self.state.update(unpushed=True)
            tool = payload.get("tool_name")
            if tool not in TOOL_NAMES:
                return ""
            data["tool_name"] = tool
            command = (payload.get("tool_input") or {}).get("command") if tool == "Bash" else None
            data["tool_input"] = {"command": str(command)[:2000]} if command else {}
        if event == "Stop":
            head = str(payload.get("head", ""))
            current = self.state.read()
            self.state.update(unpushed=bool(payload.get("dirty")) or head not in (current.get("pushed"), current.get("base")))
            # 返事の終了時の差し戻し（#6809）に要る入力
            data["stop_hook_active"] = bool(payload.get("stop_hook_active"))
            message = payload.get("last_assistant_message")
            if isinstance(message, str):
                data["last_assistant_message"] = message[-8000:]
            for key in ("background_tasks", "session_crons"):
                if payload.get(key):
                    data[key] = [True]
            pending = current.get("pending_question")
            if pending and not data["stop_hook_active"]:
                # 質問の回答は待っている側にしか届かない
                return json.dumps({"decision": "block", "reason": f"質問の回答をまだ受け取っていません。`ids ask-wait {pending}`を実行して待ってください。"}, ensure_ascii=False)
        result = self.script(
            "session-notify.sh",
            [str(config.issue), config.repository.split("/", 1)[1], config.repository],
            input_text=json.dumps(data),
            env={"ISSUE_DECK_ASK_COMMAND": "`ids ask`（questions配列のJSONを標準入力で渡す）"},
            timeout=60,
        )
        # 隔離内へ戻すのは差し戻しの判定だけ
        return result.stdout.strip() if event == "Stop" else ""

    def operate(self, name, payload):
        """`(本文, 終了コード)`を返す"""
        if name == "plan":
            return self.plan(payload)
        if name == "plan-wait":
            return self.plan(payload, wait_id=str(payload.get("id", "")))
        if name == "ask":
            return self.ask(payload)
        if name == "ask-wait":
            return self.ask(payload, wait_id=str(payload.get("id", "")))
        handler = {
            "read": self.read,
            "pr": self.pr,
            "comment": self.comment,
            "done": self.done,
            "plan-review": self.plan_review,
            "wait": self.wait,
            "hook": self.hook,
            "artifact": self.artifact,
        }.get(name)
        if handler is None:
            raise Refused(f"対応していない依頼です: {name}")
        return handler(payload), 0


# --- ソケット ----------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    broker = None

    def log_message(self, *_args):
        pass

    def address_string(self):
        return "sandbox"

    def reply(self, status, body, content_type="text/plain; charset=utf-8", headers=()):
        self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        for key, value in headers:
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def read_body(self, limit):
        length = int(self.headers.get("Content-Length") or 0)
        if length < 0 or length > limit:
            raise Refused("依頼が大きすぎます。")
        return self.rfile.read(length)

    def do_CONNECT(self):
        self.close_connection = True
        if self.path not in PACKAGE_HOSTS:
            self.reply(403, f"not allowed: {self.path}\n".encode())
            return
        host, port = self.path.rsplit(":", 1)
        try:
            upstream = socket.create_connection((host, int(port)), timeout=30)
        except OSError:
            self.reply(502, b"connect failed\n")
            return
        self.wfile.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        self.wfile.flush()
        peers = {self.connection: upstream, upstream: self.connection}
        with upstream:
            while True:
                ready, _, _ = select.select(list(peers), [], [], 600)
                if not ready:
                    return
                for source in ready:
                    try:
                        data = source.recv(65536)
                        if not data:
                            return
                        peers[source].sendall(data)
                    except OSError:
                        return

    def do_GET(self):
        self.reply(404, b"not found\n")

    do_HEAD = do_GET

    def do_POST(self):
        try:
            if self.path.startswith("/anthropic/"):
                self.proxy_model()
                return
            if not self.path.startswith("/op/"):
                self.reply(404, b"not found\n")
                return
            name = self.path[len("/op/") :]
            if name == "push":
                self.reply(200, self.broker.push(self.read_body(MAX_BUNDLE)).encode(), headers=[("X-Exit-Code", "0")])
                return
            body = self.read_body(MAX_REQUEST)
            if name == "sync":
                self.reply(200, self.broker.sync_bundle(), "application/octet-stream", [("X-Exit-Code", "0")])
                return
            payload = json.loads(body or b"{}")
            if not isinstance(payload, dict):
                raise Refused("依頼の形が違います。")
            output, code = self.broker.operate(name, payload)
            self.reply(200, output.encode(), headers=[("X-Exit-Code", str(code))])
        except Refused as error:
            self.reply(422, str(error).encode())
        except Exception as error:  # noqa: BLE001 - 失敗は隔離内へ返して、待ち受けは続ける
            print(f"deepseek-sandbox-broker: {type(error).__name__}: {error}", file=sys.stderr, flush=True)
            self.reply(500, f"代行に失敗しました（{type(error).__name__}）。".encode())

    def proxy_model(self):
        config = self.broker.config
        path = self.path[len("/anthropic") :]
        if urllib.parse.urlsplit(path).path not in ("/v1/messages", "/v1/messages/count_tokens"):
            self.reply(404, b"not found\n")
            return
        body = self.read_body(MAX_REQUEST)
        # モデルが応答すれば作業ツリーが変わりうる。`Stop`で確かめ直すまで「未push作業なし」を取り消す
        if urllib.parse.urlsplit(path).path == "/v1/messages":
            self.broker.state.update(unpushed=True)
        base = urllib.parse.urlsplit(config.model_base_url)
        connection_class = http.client.HTTPSConnection if base.scheme == "https" else http.client.HTTPConnection
        upstream = connection_class(base.netloc, timeout=900)
        headers = {
            key: value
            for key in ("content-type", "accept", "anthropic-version", "anthropic-beta", "user-agent")
            if (value := self.headers.get(key))
        }
        headers["authorization"] = f"Bearer {config.model_key}"
        try:
            upstream.request("POST", base.path.rstrip("/") + path, body=body, headers=headers)
            response = upstream.getresponse()
            self.close_connection = True
            self.send_response(response.status)
            for key in ("content-type", "retry-after", "request-id"):
                value = response.getheader(key)
                if value:
                    self.send_header(key, value)
            self.send_header("Connection", "close")
            self.end_headers()
            while chunk := response.read1(65536):
                self.wfile.write(chunk)
                self.wfile.flush()
        finally:
            upstream.close()


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def handle_error(self, _request, _client_address):
        pass


def serve(config):
    broker = Broker(config)
    Handler.broker = broker
    # 途中終了や通知の失敗でも掃除が消さないよう、起動の時点で立てる（ソケットができる前に記録する）
    broker.state.update(unpushed=True)
    Path(config.socket).unlink(missing_ok=True)
    old_mask = os.umask(0o177)
    server = Server(config.socket, Handler)
    os.umask(old_mask)

    stopping = threading.Event()

    def mirror_loop():
        while not stopping.wait(5):
            try:
                with broker.lock:
                    mirror_transcripts(config, broker.state)
            except OSError:
                pass

    def stop(_signum, _frame):
        stopping.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, signal.SIG_IGN)  # 端末のCtrl+Cは隔離内のClaude Codeが受け取る
    signal.signal(signal.SIGHUP, stop)
    threading.Thread(target=mirror_loop, daemon=True).start()
    server.serve_forever(poll_interval=0.2)
    server.server_close()
    mirror_transcripts(config, broker.state)


def main():
    command = sys.argv[1] if len(sys.argv) > 1 else ""
    config = Config()
    try:
        if command == "prepare":
            prepare(config)
        elif command == "serve":
            serve(config)
        else:
            print(__doc__, file=sys.stderr)
            sys.exit(2)
    except Refused as error:
        print(f"Error: {error}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
