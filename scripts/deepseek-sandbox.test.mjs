// DeepSeekの隔離セッション（#6783。docs/deepseek.md）の確認。見るのは3つ。
//   1. 送る前の検査（`lib/deepseek-push-check.py`）が止めるもの
//   2. ホスト側の中継（`deepseek-sandbox-broker.py`）が、隔離内の依頼と設定を信用しないこと
//   3. `bwrap`の中から、ホームとネットワークが見えないこと（`bwrap`を使えないホストでは飛ばす）
// 実物のGitHub・issue-deck・DeepSeekは使わない。

import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const TIMEOUT = 60_000;
const exec = promisify(execFile);

const bwrapUsable = spawnSync("bwrap", ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "true"]).status === 0;

let workDir;

beforeAll(() => {
  workDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ds-sandbox-")));
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Claude Code",
  GIT_AUTHOR_EMAIL: "claude-code@example.com",
  GIT_COMMITTER_NAME: "Claude Code",
  GIT_COMMITTER_EMAIL: "claude-code@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv }).trim();
}

function commit(repo, files, message = "変更") {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), content);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", message);
}

function newRepo(name) {
  const repo = path.join(workDir, name);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "develop");
  commit(repo, { "README.md": "hello\n" }, "初期");
  git(repo, "checkout", "-q", "-b", "issue-7");
  return repo;
}

function checkCommits(repo) {
  const program = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("c", sys.argv[1])
c = importlib.util.module_from_spec(spec); spec.loader.exec_module(c)
print(json.dumps(c.check_commits(sys.argv[2], ["develop"], "HEAD"), ensure_ascii=False))
`;
  return JSON.parse(
    execFileSync("python3", ["-B", "-c", program, path.join(scripts, "lib/deepseek-push-check.py"), repo], { encoding: "utf8" }),
  );
}

describe("pushの前の検査", () => {
  it("普通の変更は通し、developの取り込みで入る`.github`は数えない", () => {
    const repo = newRepo("clean");
    commit(repo, { "src/a.ts": "export const a = 'user@example.com';\n" });
    git(repo, "checkout", "-q", "develop");
    commit(repo, { ".github/workflows/ci.yml": "on: push\n" });
    git(repo, "checkout", "-q", "issue-7");
    git(repo, "merge", "-q", "--no-ff", "-m", "developを取り込む", "develop");
    expect(checkCommits(repo)).toEqual([]);
  }, TIMEOUT);

  it("`.github/**`・依存関係・秘密値・個人情報・バイナリを、値を出さずに挙げる", () => {
    const repo = newRepo("bad");
    const token = `ghp_${"A".repeat(30)}`;
    commit(repo, {
      ".github/workflows/x.yml": "on: push\n",
      "package.json": "{}\n",
      "cfg.txt": `token=${token}\nmail: someone@real-domain.jp\n`,
      "blob.bin": "\0\x01\x02",
    });
    // 後のコミットで消しても、途中のコミットに残るものは挙げる
    git(repo, "rm", "-q", "cfg.txt");
    git(repo, "commit", "-qm", "消す (closes #3)");
    const reasons = checkCommits(repo).join("\n");
    for (const expected of [".github/**", "依存関係", "GitHubトークン", "メールアドレス", "バイナリ", "Issueを閉じる語"]) {
      expect(reasons).toContain(expected);
    }
    expect(reasons).not.toContain(token);
    expect(reasons).not.toContain("real-domain");
  }, TIMEOUT);
});

describe("中継", () => {
  let broker, socketPath, model, sandbox, worktree, marker, ghLog;
  const seen = [];

  function send(method, url, body = "", headers = {}) {
    return new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      const chunks = [];
      socket.on("error", reject);
      socket.on("data", (chunk) => {
        chunks.push(chunk);
        // CONNECTの応答は接続が開いたままなので、状態行が読めたら閉じる
        if (method === "CONNECT") socket.end();
      });
      socket.on("close", () => resolve(Buffer.concat(chunks).toString()));
      const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
      socket.write(
        `${method} ${url} HTTP/1.1\r\nHost: x\r\n${extra}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
  }

  beforeAll(async () => {
    model = createServer((request, response) => {
      if (request.url.endsWith("/privacy/precheck")) {
        // 「登録語」を含む文章だけを該当にする点検の代役
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => response.end(JSON.stringify({ hit: JSON.parse(body).text.includes("登録語"), termMatches: [] })));
        return;
      }
      if (request.url.endsWith("/sessions/artifact")) {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          seen.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(body) });
          response.end('{"artifact":{"id":"art_1"}}');
        });
        return;
      }
      seen.push({ url: request.url, authorization: request.headers.authorization });
      response.end('{"ok":true}');
    });
    await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));

    sandbox = path.join(workDir, "sandbox");
    worktree = newRepo("host-worktree");
    git(worktree, "update-ref", "refs/remotes/origin/develop", "develop");
    marker = path.join(workDir, "pwned");
    ghLog = path.join(workDir, "gh.log");
    const bin = path.join(workDir, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gh"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >>${ghLog}
case "$*" in
  "api repos/o/r/issues/7") echo '{"title":"t","body":"b","state":"open","labels":[],"author_association":"OWNER","user":{"login":"o"}}' ;;
  *comments*) echo '[[{"author_association":"OWNER","user":{"login":"o"},"body":"OWNER-TEXT"},{"author_association":"NONE","user":{"login":"x"},"body":"THIRD-PARTY-TEXT"}]]' ;;
  "pr list"*) echo '[]' ;;
esac
`,
    );
    chmodSync(path.join(bin, "gh"), 0o755);
    socketPath = path.join(workDir, "broker.sock");
    const env = {
      ...gitEnv,
      PATH: `${bin}:${process.env.PATH}`,
      IDS_REPOSITORY: "o/r",
      IDS_ISSUE: "7",
      IDS_WORKTREE: worktree,
      IDS_SCRIPTS_DIR: scripts,
      IDS_SANDBOX_DIR: sandbox,
      IDS_SOCKET: socketPath,
      IDS_MODEL_BASE_URL: `http://127.0.0.1:${model.address().port}/anthropic`,
      IDS_MODEL_KEY: "sk-real-key",
      IDS_PROJECTS_DIR: path.join(workDir, "projects"),
      APP_BASE_URL: `http://127.0.0.1:${model.address().port}`,
      DISPATCH_SECRET: "dummy",
      // `Stop`の通知が、実行している人の設定・tmuxのセッションに触れないようにする
      HOME: workDir,
      XDG_STATE_HOME: path.join(workDir, "state"),
      TMUX: "",
    };
    const program = path.join(scripts, "deepseek-sandbox-broker.py");
    await exec("python3", [program, "prepare"], { env });
    broker = spawn("python3", [program, "serve"], { env, stdio: "ignore" });
    for (let i = 0; i < 100 && !existsSync(socketPath); i++) await new Promise((r) => setTimeout(r, 100));
  }, TIMEOUT);

  afterAll(() => {
    broker?.kill();
    model?.close();
  });

  it("独立cloneと、第三者のコメントを除いた指示ファイルを用意する", () => {
    const prompt = execFileSync("cat", [path.join(sandbox, "prompt/instructions.md")], { encoding: "utf8" });
    expect(prompt).toContain("OWNER-TEXT");
    expect(prompt).not.toContain("THIRD-PARTY-TEXT");
    expect(git(path.join(sandbox, "work"), "branch", "--show-current")).toBe("issue-7");
  });

  it("元の作業ツリーに、隔離cloneから見えない作業があれば用意を断る", () => {
    const program = path.join(scripts, "deepseek-sandbox-broker.py");
    const repo = newRepo("dirty-worktree");
    git(repo, "update-ref", "refs/remotes/origin/develop", "develop");
    const env = {
      ...gitEnv,
      IDS_REPOSITORY: "o/r",
      IDS_ISSUE: "7",
      IDS_WORKTREE: repo,
      IDS_SCRIPTS_DIR: scripts,
      IDS_SANDBOX_DIR: path.join(workDir, "dirty-sandbox"),
    };
    const prepare = () => spawnSync("python3", [program, "prepare"], { env, encoding: "utf8" });
    writeFileSync(path.join(repo, "wip.txt"), "wip\n");
    expect(prepare().stderr).toContain("未コミットの変更が1件");
    git(repo, "stash", "push", "-u", "-q");
    expect(prepare().stderr).toContain("stashが1件");
    expect(existsSync(env.IDS_SANDBOX_DIR)).toBe(false);
  }, TIMEOUT);

  it("モデルのAPIにはホストでキーを付け、隔離内の認証ヘッダーは使わない", async () => {
    const response = await send("POST", "/anthropic/v1/messages", "{}", { Authorization: "Bearer sandbox" });
    expect(response).toContain('{"ok":true}');
    expect(seen.at(-1)).toEqual({ url: "/anthropic/v1/messages", authorization: "Bearer sk-real-key" });
    expect(await send("POST", "/anthropic/v1/files", "{}")).toContain("404");
  }, TIMEOUT);

  it("許可した取得先以外へのCONNECTは断る", async () => {
    for (const host of ["github.com:443", "api.deepseek.com:443", "registry.npmjs.org:80"]) {
      expect(await send("CONNECT", host)).toContain("403");
    }
  }, TIMEOUT);

  it("秘密値を含む文章・登録語に当たる文章は投稿しない", async () => {
    const token = `ghp_${"B".repeat(30)}`;
    for (const body of [token, "登録語を含む文章"]) {
      const response = await send("POST", "/op/comment", JSON.stringify({ body }));
      expect(response).toContain("422");
    }
    expect(execFileSync("cat", [ghLog], { encoding: "utf8" })).not.toContain("issue comment");
  }, TIMEOUT);

  it.each([
    ["登録語を含むファイル名", false],
    ["通常のファイル名", true],
  ])("pushを止めた通知は、%sのとき内容を載せる=%s（#6810）", (reason, shown) => {
    const program = `
import importlib.util, pathlib, sys, types
spec = importlib.util.spec_from_file_location('broker', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
b = m.Broker(types.SimpleNamespace(host=pathlib.Path(sys.argv[2]), issue=7))
b.state = types.SimpleNamespace(read=lambda: {}, update=lambda **kwargs: None)
b.privacy_precheck = lambda text: {'hit': '登録語' in text}
b.add_check_user = lambda: None
b.post_comment = lambda number, body: print(body)
b.report_blocked('head', [sys.argv[3]])
`;
    const args = ["-B", "-c", program, path.join(scripts, "deepseek-sandbox-broker.py"), workDir, reason];
    expect(execFileSync("python3", args, { encoding: "utf8" }).includes(reason)).toBe(shown);
  });

  it("見た目案は検査後に固定したIssueへ登録し、不正な内容は送らない", async () => {
    const response = await send("POST", "/op/artifact", JSON.stringify({ html: "<html>見た目案</html>", issue: 99 }));
    expect(response).toContain("/artifacts/art_1");
    const posted = seen.findLast((item) => item.url.endsWith("/sessions/artifact"));
    expect(posted.body).toMatchObject({ repository: "o/r", issue: 7, html: "<html>見た目案</html>" });
    expect(posted.authorization).toBe("Bearer dummy");
    const count = seen.length;
    expect(await send("POST", "/op/artifact", JSON.stringify({ html: "登録語" }))).toContain("422");
    expect(await send("POST", "/op/artifact", JSON.stringify({ html: "x".repeat(2 * 1024 * 1024 + 1) }))).toContain("422");
    expect(seen.length).toBe(count);
    expect(await send("POST", "/op/plan-wait", JSON.stringify({ id: "old" }))).toContain("422");
  }, TIMEOUT);

  it("見た目案の承認前はpushを拒否し、別の計画IDでは承認できない", () => {
    const program = `
import importlib.util, pathlib, sys, types
spec = importlib.util.spec_from_file_location('broker', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
c = types.SimpleNamespace(host=pathlib.Path(sys.argv[2]), artifact_required=True, plan_required=False)
b = m.Broker(c)
def refused(fn):
    try: fn()
    except m.Refused: return
    raise AssertionError('拒否されませんでした')
refused(lambda: b.push(b''))
refused(lambda: b.plan({}, wait_id='old'))
b.check_post = lambda *args: None
b.state.update(artifact_url='https://example.invalid/artifacts/a')
b.script = lambda *args, **kwargs: types.SimpleNamespace(returncode=4, stdout='/x/submit-plan.sh --wait current', stderr='')
b.plan({'plan': '確認'})
refused(lambda: b.plan({}, wait_id='old'))
refused(lambda: b.push(b''))
b.script = lambda *args, **kwargs: types.SimpleNamespace(returncode=0, stdout='計画がissue-deckの画面で承認されました。実装へ進んでください。', stderr='')
b.plan({}, wait_id='current')
assert b.state.read()['artifact_approved'] is True
`;
    execFileSync("python3", ["-B", "-c", program, path.join(scripts, "deepseek-sandbox-broker.py"), path.join(sandbox, "host")]);
  });

  it("cloneに仕込んだ`.git/config`とフックを、ホストは実行しない", async () => {
    const work = path.join(sandbox, "work");
    commit(work, { "a.txt": "a\n" });
    const bundle = path.join(workDir, "push.bundle");
    git(work, "bundle", "create", "-q", bundle, "HEAD", "--not", "refs/remotes/origin/develop");
    writeFileSync(path.join(work, ".git/config"), `[core]\n\tfsmonitor = touch ${marker}; true\n`, { flag: "a" });
    writeFileSync(path.join(work, ".git/hooks/pre-push"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    // 作業ツリーのremoteをローカルのbareにして、pushが届くことも見る
    const remote = path.join(workDir, "remote.git");
    git(workDir, "init", "-q", "--bare", remote);
    git(worktree, "remote", "add", "origin", remote);
    git(worktree, "push", "-q", "origin", "develop");
    await send("POST", "/op/sync", "{}");
    const { stdout } = await exec(
      "curl",
      ["-sS", "--unix-socket", socketPath, "--data-binary", `@${bundle}`, "http://x/op/push"],
      { encoding: "utf8" },
    );
    expect(stdout).toContain("pushしました");
    expect(git(remote, "log", "-1", "--format=%s", "issue-7")).toBe("変更");
    expect(existsSync(marker)).toBe(false);
  }, TIMEOUT);

  it("担当ブランチを取得できない・確かめたコミットが揃わない同期は断る", async () => {
    const url = git(worktree, "remote", "get-url", "origin");
    git(worktree, "remote", "set-url", "origin", path.join(workDir, "missing.git"));
    expect(await send("POST", "/op/sync", "{}")).toContain("422");
    git(worktree, "remote", "set-url", "origin", url);

    const statePath = path.join(sandbox, "host/state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    writeFileSync(statePath, JSON.stringify({ ...state, required: "0".repeat(40) }));
    expect(await send("POST", "/op/sync", "{}")).toContain("422");
    writeFileSync(statePath, JSON.stringify(state));
  }, TIMEOUT);

  it("起動時の同期に失敗したら、エージェントを起動しない", () => {
    const started = path.join(workDir, "started");
    const result = spawnSync("python3", [path.join(scripts, "deepseek-sandbox-client.py"), "run", "--", "touch", started], {
      env: { ...gitEnv, IDS_SOCKET: path.join(workDir, "missing.sock"), IDS_PROXY_PORT: "0" },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(existsSync(started)).toBe(false);
  }, TIMEOUT);

  it("`Stop`で確かめられるまでは、未push作業ありとして記録する（途中終了・通知の失敗）", async () => {
    const state = () => JSON.parse(readFileSync(path.join(sandbox, "host/state.json"), "utf8"));
    const stop = () =>
      send("POST", "/op/hook", JSON.stringify({ hook_event_name: "Stop", session_id: "0123abcd-0000", head: state().pushed, dirty: false }));
    // 起動した時点とpushの後は、`Stop`が届くまで下げない
    expect(state().unpushed).toBe(true);
    await stop();
    expect(state().unpushed).toBe(false);
    await send("POST", "/anthropic/v1/messages", "{}");
    expect(state().unpushed).toBe(true);
  }, TIMEOUT);
});

describe.skipIf(!bwrapUsable)("bwrapの中", () => {
  it("ホームの中身・ホストの環境変数・外部への通信に届かない", () => {
    const sandbox = path.join(workDir, "bw");
    for (const dir of ["work", "home", "claude", "prompt", "sock"]) mkdirSync(path.join(sandbox, dir), { recursive: true });
    const home = path.join(workDir, "fake-home");
    mkdirSync(path.join(home, ".config/issue-deck"), { recursive: true });
    writeFileSync(path.join(home, ".config/issue-deck/dispatch.env"), "DISPATCH_SECRET=x\n");
    const output = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
source "${scripts}/lib/deepseek-sandbox.sh"
args=()
while IFS= read -r a; do args+=("$a"); done < <(
  deepseek_sandbox_bwrap_args "${sandbox}" "${home}/wt" "${sandbox}/sock" /usr/bin/true /usr/bin/true /usr/share
  deepseek_sandbox_env_args deepseek-flash deepseek-flash /usr
)
bwrap "\${args[@]}" -- /usr/bin/python3 -c '
import os, socket
print("HOME-FILES", os.path.exists("${home}/.config"))
print("SECRET", os.environ.get("HOST_SECRET"), os.environ["ANTHROPIC_AUTH_TOKEN"])
try:
    socket.create_connection(("1.1.1.1", 443), 3); print("NET reachable")
except OSError:
    print("NET blocked")
'`,
      ],
      { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, HOST_SECRET: "leak" } },
    );
    expect(output).toContain("HOME-FILES False");
    expect(output).toContain("SECRET None sandbox");
    expect(output).toContain("NET blocked");
  }, TIMEOUT);

  it("隔離を作れないホストでは使えないと判定する", () => {
    const bin = path.join(workDir, "nobwrap");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "bwrap"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const out = execFileSync(
      "bash",
      ["-c", `source "${scripts}/lib/deepseek-sandbox.sh"; deepseek_sandbox_available && echo yes || echo no`],
      { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}` } },
    );
    expect(out.trim()).toBe("no");
  });
});
