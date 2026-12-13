// 公開リポジトリのレビューをDeepSeekで実行する部品（#6290）。偽の`claude`・`gh`・`curl`をPATHに置き、
// 隔離した起動（何を渡し、何を渡さないか）・公開の確認・鍵の取得・計画レビューの投稿を確かめる。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(SCRIPTS, "deepseek-claude-run.sh");
const PLAN_RUNNER = path.join(SCRIPTS, "run-deepseek-plan-review.sh");
const LIB = path.join(SCRIPTS, "lib", "deepseek-review.sh");
const RELEASE_RUNNER = path.join(SCRIPTS, "run-release-review.sh");

let dir;

function writeExec(name, body) {
  const file = path.join(dir, "bin", name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "deepseek-review-"));
  mkdirSync(path.join(dir, "bin"));
  mkdirSync(path.join(dir, "work"));
  writeFileSync(path.join(dir, "work", "CLAUDE.md"), "PUBLIC_REPO_RULE\n");
  writeFileSync(path.join(dir, "key"), "DEEPSEEK_TEST_KEY\n");
  // 受け取った環境・引数・システムプロンプトをJSONで残す偽のclaude
  // `env -i`で起動されるので、制御は環境変数ではなく固定のファイルで行う（出力 fake-output・終了コード fake-exit）
  writeExec(
    "claude",
    `input="$(cat)"
sys=""
for ((i=1;i<=$#;i++)); do [[ "\${!i}" == --append-system-prompt-file ]] && { j=$((i+1)); sys="\${!j}"; }; done
node -e 'const fs=require("fs");const [log,sys,stdin,...args]=process.argv.slice(1);fs.writeFileSync(log, JSON.stringify({env: process.env, args, system: sys?fs.readFileSync(sys,"utf8"):"", stdin}))' \\
  "${dir}/claude.json" "$sys" "$input" "$@"
cat "${dir}/fake-output" 2>/dev/null || printf ok
exit "$(cat "${dir}/fake-exit" 2>/dev/null || echo 0)"
`,
  );
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function runRunner(args, env = {}) {
  const result = spawnSync("bash", [RUNNER, ...args], {
    cwd: path.join(dir, "work"),
    input: "PROMPT",
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      HOME: dir,
      ISSUE_DECK_DEEPSEEK_MODEL: "deepseek-v4-pro",
      ISSUE_DECK_DEEPSEEK_KEY_FILE: path.join(dir, "key"),
      ISSUE_DECK_DEEPSEEK_CLAUDE_BIN: path.join(dir, "bin", "claude"),
      // 引き継がせてはいけないもの
      CLAUDE_CODE_OAUTH_TOKEN: "OAUTH_SHOULD_NOT_PASS",
      ANTHROPIC_API_KEY: "ANTHROPIC_SHOULD_NOT_PASS",
      ANTHROPIC_AUTH_TOKEN: "AUTH_SHOULD_NOT_PASS",
      GH_TOKEN: "GH_SHOULD_NOT_PASS",
      ...env,
    },
  });
  const called = existsSync(path.join(dir, "claude.json"))
    ? JSON.parse(readFileSync(path.join(dir, "claude.json"), "utf8"))
    : null;
  return { result, called };
}

describe("deepseek-claude-run.sh", () => {
  it("DeepSeekの鍵と接続先だけを渡し、OAuth・Anthropicのキー・GitHubのトークンを引き継がない", () => {
    const { result, called } = runRunner(["-p"]);
    expect(result.status).toBe(0);
    expect(called.env.ANTHROPIC_API_KEY).toBe("DEEPSEEK_TEST_KEY");
    expect(called.env.ANTHROPIC_BASE_URL).toBe("https://api.deepseek.com/anthropic");
    expect(called.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(called.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(called.env.GH_TOKEN).toBeUndefined();
    expect(JSON.stringify(called.env)).not.toMatch(/SHOULD_NOT_PASS/);
    // 個人設定（~/.claude）ではなく、使い捨ての設定ディレクトリ
    expect(called.env.CLAUDE_CONFIG_DIR).toContain(path.join(dir, ".local", "state", "issue-deck", "deepseek"));
    expect(called.stdin).toBe("PROMPT");
  });

  it("隔離のフラグを付け、呼び出し元の--add-dir・--model・許可ツールは捨てる", () => {
    const { called } = runRunner([
      "-p", "--add-dir", "/home/x/apps/_docs", "--model", "opus", "--allowedTools", "Read", "Grep", "Bash(gh:*)",
      "--max-turns", "30", "--effort", "high",
    ]);
    const args = called.args;
    expect(args).toEqual(expect.arrayContaining(["--bare", "--strict-mcp-config", "-p", "--max-turns", "30", "--effort", "high"]));
    expect(args).not.toContain("--add-dir");
    expect(args).not.toContain("/home/x/apps/_docs");
    expect(args[args.indexOf("--model") + 1]).toBe("deepseek-v4-pro");
    expect(args.filter((a) => a === "--model")).toHaveLength(1);
    const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"));
    expect(allowed).toEqual(["Read(./**)", "Grep(./**)", "Glob(./**)", `Bash(bash ${path.join(SCRIPTS, "deepseek-read-git.sh")}:*)`]);
    expect(args).toEqual(
      expect.arrayContaining(["Bash(gh:*)", "Bash(git:*)", "Read(**/.env*)", "Read(~/.claude/**)", "Read(~/apps/_docs/**)"]),
    );
  });

  it("対象リポジトリのCLAUDE.mdと道具の読み替えをシステムプロンプトへ渡し、使い終わった設定は消す", () => {
    const { called } = runRunner(["-p"]);
    expect(called.system).toContain("PUBLIC_REPO_RULE");
    expect(called.system).toContain("deepseek-read-git.sh grep");
    expect(existsSync(called.env.CLAUDE_CONFIG_DIR)).toBe(false);
  });

  it("モデルか鍵が無ければ起動しない", () => {
    expect(runRunner(["-p"], { ISSUE_DECK_DEEPSEEK_MODEL: "opus" }).result.status).toBe(2);
    expect(runRunner(["-p"], { ISSUE_DECK_DEEPSEEK_KEY_FILE: path.join(dir, "missing") }).result.status).toBe(2);
    expect(existsSync(path.join(dir, "claude.json"))).toBe(false);
  });
});

function runLib(script, env = {}) {
  return spawnSync("bash", ["-c", `source ${JSON.stringify(LIB)}; ${script}`], {
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      HOME: dir,
      APP_BASE_URL: "https://deck.example",
      DISPATCH_SECRET: "secret",
      ISSUE_DECK_DISPATCH_ENV: path.join(dir, "none.env"),
      ...env,
    },
  });
}

function stubGhAndCurl() {
    // `FAKE_PRIVATE`に挙げたリポジトリだけ非公開、`FAKE_GH_FAIL`なら取得失敗
    writeExec(
      "gh",
      `[[ -z "\${FAKE_GH_FAIL:-}" ]] || { echo '{"message":"Not Found"}'; exit 1; }
repo="\${2#repos/}"
[[ " \${FAKE_PRIVATE:-} " == *" $repo "* ]] && echo true || echo false
`,
    );
    writeExec(
      "curl",
      `cat >/dev/null
printf '%s\\n' "$*" >>"${dir}/curl-calls"
printf '%s' "\${FAKE_KEY_RESPONSE:-}"
[[ -n "\${FAKE_KEY_RESPONSE:-}" ]] || exit 22
`,
    );
}

describe("lib/deepseek-review.sh", () => {
  beforeEach(stubGhAndCurl);

  it("すべて公開で鍵を受け取れたら0を返し、鍵を600のファイルへ書く", () => {
    const out = runLib(
      'deepseek_review_prepare deepseek-flash o/a o/b; rc=$?; echo "rc=$rc"; cat "$DEEPSEEK_REVIEW_KEY_DIR/key"; stat -c %a "$DEEPSEEK_REVIEW_KEY_DIR/key"',
      { FAKE_KEY_RESPONSE: '{"allowed":true,"key":"K123"}' },
    );
    expect(out.stdout).toContain("rc=0");
    expect(out.stdout).toContain("K123");
    expect(out.stdout).toContain("600");
    // 鍵はURLにも引数にも載せず、確かめたリポジトリをすべてサーバーへ渡す
    expect(readFileSync(path.join(dir, "curl-calls"), "utf8")).toContain("repositories=o/a,o/b");
  });

  it("1件でも非公開・確かめられないなら2（Claudeへ戻す）で、鍵を取りに行かない", () => {
    const priv = runLib("deepseek_review_prepare deepseek-flash o/a o/b; echo rc=$?", { FAKE_PRIVATE: "o/b" });
    expect(priv.stdout).toContain("rc=2");
    const fail = runLib("deepseek_review_prepare deepseek-flash o/a; echo rc=$?", { FAKE_GH_FAIL: "1" });
    expect(fail.stdout).toContain("rc=2");
    expect(existsSync(path.join(dir, "curl-calls"))).toBe(false);
  });

  it("サーバーが断ったら理由で分ける（設定オフ・非公開は2、鍵なし・通信失敗は1）", () => {
    const code = (response) =>
      runLib("deepseek_review_prepare deepseek-flash o/a; echo rc=$?", { FAKE_KEY_RESPONSE: response }).stdout;
    expect(code('{"allowed":false,"reason":"disabled"}')).toContain("rc=2");
    expect(code('{"allowed":false,"reason":"not_public"}')).toContain("rc=2");
    expect(code('{"allowed":false,"reason":"no_key"}')).toContain("rc=1");
    expect(code("")).toContain("rc=1");
    // 失敗した回は鍵のディレクトリを残さない
    const stateDir = path.join(dir, ".local", "state", "issue-deck", "deepseek");
    expect(existsSync(stateDir) ? readdirSync(stateDir) : []).toEqual([]);
  });
});

describe("deepseek-read-git.sh", () => {
  const READ_GIT = path.join(SCRIPTS, "deepseek-read-git.sh");
  const run = (...args) => spawnSync("bash", [READ_GIT, ...args], { cwd: path.join(dir, "work"), encoding: "utf8" });

  beforeEach(() => {
    const git = (...args) =>
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
        cwd: path.join(dir, "work"),
      });
    git("init", "-q");
    git("add", "CLAUDE.md");
    git("commit", "-qm", "init");
  });

  it("検索・一覧・履歴は読める", () => {
    expect(run("grep", "PUBLIC_REPO", "--", "CLAUDE.md").stdout).toContain("PUBLIC_REPO_RULE");
    expect(run("ls-files").stdout).toContain("CLAUDE.md");
    expect(run("log", "-p", "-n", "1", "HEAD").stdout).toContain("PUBLIC_REPO_RULE");
    expect(run("show", "HEAD:CLAUDE.md").stdout).toContain("PUBLIC_REPO_RULE");
  });

  it("コマンドの実行・書き込み・追跡外の読み取りになるオプションは断る", () => {
    const marker = path.join(dir, "marker");
    for (const args of [
      ["grep", `-Otouch ${marker}`, "PUBLIC"],
      ["grep", "--open-files-in-pager=touch", "PUBLIC"],
      ["grep", "--no-index", "PUBLIC"],
      ["log", `--output=${marker}`],
      ["show", `--output=${marker}`, "HEAD"],
      ["diff", "HEAD"],
    ]) {
      expect(run(...args).status).toBe(2);
    }
    expect(existsSync(marker)).toBe(false);
  });
});

describe("deepseek_review_issue_text", () => {
  it("題名・本文・コメントを出し、題名が取れなければ失敗する", () => {
    const json = '{"title":"TITLE","body":"BODY","comments":[{"author":{"login":"u"},"createdAt":"2026-01-01","body":"NOTE"}]}';
    writeExec("gh", `printf '%s' "$FAKE_ISSUE"`);
    const out = runLib("deepseek_review_issue_text o/a 1", { FAKE_ISSUE: json });
    expect(out.status).toBe(0);
    for (const text of ["TITLE", "BODY", "NOTE"]) expect(out.stdout).toContain(text);
    expect(runLib("deepseek_review_issue_text o/a 1", { FAKE_ISSUE: "{}" }).status).not.toBe(0);
  });
});

describe("run-deepseek-plan-review.sh", () => {
  function runPlan({ output, exit = 0 }) {
    writeFileSync(path.join(dir, "fake-output"), output);
    writeFileSync(path.join(dir, "fake-exit"), String(exit));
    rmSync(path.join(dir, "gh-calls"), { force: true });
    const keyDir = path.join(dir, "keydir");
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(path.join(keyDir, "key"), "K");
    writeFileSync(path.join(dir, "prompt.md"), "PLAN PROMPT");
    writeExec("gh", `printf '%s\\n' "$*" >>"${dir}/gh-calls"; cp "\${@: -1}" "${dir}/posted.md"`);
    const result = spawnSync(
      "bash",
      [PLAN_RUNNER, "--repo", "o/a", "--issue", "12", "--prompt", path.join(dir, "prompt.md"), "--timeout", "0",
        "--model", "deepseek-flash", "--key-dir", keyDir],
      {
        cwd: path.join(dir, "work"),
        encoding: "utf8",
        env: {
          PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
          HOME: dir,
          ISSUE_DECK_DEEPSEEK_CLAUDE_BIN: path.join(dir, "bin", "claude"),
        },
      },
    );
    return { result, keyDir };
  }

  it("最終応答をIssueへ投稿し、役割マーカーを補い、鍵を消す", () => {
    const { result, keyDir } = runPlan({ output: "```\n## 計画レビュー（G1）\n\n指摘なし\n\n<!-- supervisor:plan-review -->\n```" });
    expect(result.status).toBe(0);
    const posted = readFileSync(path.join(dir, "posted.md"), "utf8");
    expect(posted.startsWith("## 計画レビュー（G1）")).toBe(true);
    expect(posted).toContain("<!-- supervisor:plan-review -->");
    expect(posted).toContain("<!-- issue-deck-agent:reviewer -->");
    expect(readFileSync(path.join(dir, "gh-calls"), "utf8")).toContain("issue comment 12 --repo o/a --body-file");
    expect(existsSync(keyDir)).toBe(false);
  });

  it("マーカーの無い応答・異常終了は投稿せず失敗で終わる", () => {
    expect(runPlan({ output: "途中で終わりました" }).result.status).toBe(3);
    expect(runPlan({ output: "<!-- supervisor:plan-review -->", exit: 1 }).result.status).toBe(1);
    expect(existsSync(path.join(dir, "gh-calls"))).toBe(false);
  });
});

// 全体レビュー（run-release-review.sh）の判定。連携資料に入るリポジトリをすべて確かめ、
// 非公開の資料がある回はClaudeの従来モデルへ戻す（判断1＝A）
describe("run-release-review.sh の release_review_decide_deepseek", () => {
  beforeEach(stubGhAndCurl);

  function decide({ manifest = null, fingerprint = "abc", shared = "[]", ctx = "{}", env = {} }) {
    const integration = path.join(dir, "integration");
    mkdirSync(integration, { recursive: true });
    writeFileSync(path.join(integration, "fingerprint"), fingerprint);
    if (manifest) writeFileSync(path.join(integration, "manifest.json"), JSON.stringify(manifest));
    const script = `
eval "$(sed -n '/^DEEPSEEK_ACTIVE=0$/,/^# run_agent /p' ${JSON.stringify(RELEASE_RUNNER)} | sed '$d')"
SCRIPT_DIR=${JSON.stringify(SCRIPTS)}
claude_model=sonnet
release_review_decide_deepseek deepseek-flash o/target ${JSON.stringify(integration)} "$1" "$2"
echo "rc=$? active=$DEEPSEEK_ACTIVE note=$DEEPSEEK_NOTE"
[[ -z "$DEEPSEEK_KEY_DIR" ]] || cat "$DEEPSEEK_KEY_DIR/key"
`;
    return spawnSync("bash", ["-c", script, "decide", shared, ctx], {
      encoding: "utf8",
      env: {
        PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
        HOME: dir,
        APP_BASE_URL: "https://deck.example",
        DISPATCH_SECRET: "secret",
        FAKE_KEY_RESPONSE: '{"allowed":true,"key":"K"}',
        ...env,
      },
    }).stdout;
  }
  const curlCalls = () =>
    existsSync(path.join(dir, "curl-calls")) ? readFileSync(path.join(dir, "curl-calls"), "utf8") : "";

  it("資料のリポジトリ（連携先PR・API契約・連携リポジトリ）がすべて公開ならDeepSeekで確認する", () => {
    const out = decide({
      manifest: {
        resolved: [{ repository: "o/linked-pr" }],
        apiContracts: [{ provider: "o/api" }],
        linkedRepos: [{ provider: "o/caller" }, { consumer: "o/reader" }],
        secretRegistrations: [],
      },
    });
    expect(out).toContain("rc=0 active=1");
    expect(curlCalls()).toContain("repositories=o/target,guchi-apps/issue-deck,o/api,o/caller,o/linked-pr,o/reader");
  });

  it("資料のリポジトリが1件でも非公開ならClaudeの従来モデルで確認する", () => {
    const out = decide({
      manifest: { resolved: [], apiContracts: [{ provider: "o/private-api" }], linkedRepos: [] },
      env: { FAKE_PRIVATE: "o/private-api" },
    });
    expect(out).toContain("rc=0 active=0");
    expect(out).toContain("Claude（sonnet）で確認します");
    expect(curlCalls()).toBe("");
  });

  it.each([
    ["Secrets／Variablesの名前の照合結果", { manifest: { secretRegistrations: [{ name: "X" }] } }],
    ["共有トークンの登録状況", { shared: '[{"name":"TOKEN"}]' }],
    ["利用者の判断理由", { ctx: '{"decisions":[{"id":"f1","reason":"r"}]}' }],
    ["連携資料を取得できなかった", { fingerprint: "script-failed" }],
  ])("%sを含む回はClaudeの従来モデルで確認する", (reason, input) => {
    const out = decide(input);
    expect(out).toContain("rc=0 active=0");
    expect(out).toContain(reason);
    expect(curlCalls()).toBe("");
  });

  it("鍵を取得できなければエラー（Claudeへは戻さない）", () => {
    const out = decide({ env: { FAKE_KEY_RESPONSE: '{"allowed":false,"reason":"no_key"}' } });
    expect(out).toContain("rc=1 active=0");
  });
});
