// iOS事前検証（`scripts/ios-precheck.sh`と`scripts/lib/ios-precheck-remote.sh`）の契約を固定する（#4138）。
//
// **Macを使わずに、依頼側とMac側の両方を本物のまま動かす。** `ssh`は「最後の引数をそのまま
// `bash -c`で実行する」偽物に差し替え、Mac側の`HOME`を一時ディレクトリへ向ける。`xcodebuild`・
// `xcrun`は振る舞いを環境変数で切り替える偽物を置く。`git archive`→`git get-tar-commit-id`・
// nohupでの切り離し・ロック・タイムアウトでの停止は実物が動く。
//
// 見張っていること:
// - 未設定のリポジトリ・接続不可・環境不足・タイムアウトを**成功にも検証失敗にもしない**
// - ビルドとテストの成否を別々に返し、テスト未設定・0件を成功と区別する
// - 検証したSHAをtarから読み直したものとして返す
// - 同じジョブIDの再送で二重に走らせず、別SHAの同時依頼はMac単位で1件ずつ走らせる
// - 修正の試行回数に上限があり、環境の問題ではソースの修正を促さない
// - commit statusは成功・失敗をMacの結果からだけ出し、接続不可はpendingのままにする

import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts/ios-precheck.sh");

let work;
let env;

function writeExecutable(file, body) {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();
}

function commit(message) {
  writeFileSync(path.join(work, "app", "change.txt"), `${message}\n`);
  git(path.join(work, "app"), "add", "-A");
  git(path.join(work, "app"), "commit", "-q", "-m", message);
  return git(path.join(work, "app"), "rev-parse", "HEAD");
}

function writeConfig(extra = "") {
  writeFileSync(
    path.join(work, "ios-precheck.conf"),
    [
      "# テスト用",
      "[test-owner/app]",
      "project=ios/App.xcodeproj",
      "scheme=App",
      "simulator=iPhone 17",
      "tests=none",
      "kind=build",
      "required=true",
      extra,
    ].join("\n"),
  );
}

beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), "ios-precheck-"));
  const bin = path.join(work, "bin");
  const macHome = path.join(work, "mac-home");
  mkdirSync(bin);
  mkdirSync(macHome);

  // 対象リポジトリ（サブPC側のチェックアウト）
  const app = path.join(work, "app");
  mkdirSync(path.join(app, "ios", "App.xcodeproj"), { recursive: true });
  writeFileSync(path.join(app, "ios", "App.xcodeproj", "project.pbxproj"), "// fake\n");
  execFileSync("git", ["init", "-q", "-b", "issue-1", app]);
  git(app, "remote", "add", "origin", "https://github.com/test-owner/app.git");
  commit("init");

  // ssh: オプションとホストを読み捨て、最後の引数をMac側のHOMEで実行する
  writeExecutable(
    path.join(bin, "fake-ssh"),
    `#!/usr/bin/env bash
if [ -n "\${FAKE_SSH_FAIL:-}" ]; then
  echo "ssh: connect to host mac port 22: Connection refused" >&2
  exit 255
fi
# 状態の取得だけを落とす（依頼の後でSSHが切れた形）
if [ -n "\${FAKE_SSH_FAIL_STATUS:-}" ] && [[ "\${@: -1}" == *" status "* ]]; then
  echo "Connection to mac closed by remote host." >&2
  exit 255
fi
HOME="${macHome}" exec bash -c "\${@: -1}"
`,
  );
  // xcodebuild: 呼ばれた引数を記録し、FAKE_XCODE_MODEで結果を変える
  writeExecutable(
    path.join(bin, "xcodebuild"),
    `#!/usr/bin/env bash
if [ "\${1:-}" = "-version" ]; then printf 'Xcode 99.0\\nBuild version 99A1\\n'; exit 0; fi
action="\${@: -1}"
printf '%s %s start %s\\n' "$(date +%s.%N)" "$action" "$$" >> "${work}/xcodebuild-calls.log"
mode="\${FAKE_XCODE_MODE:-ok}"
for a in "$@"; do
  if [ "$prev" = "-resultBundlePath" ]; then mkdir -p "$a"; fi
  prev="$a"
done
case "$action:$mode" in
  build*:build_fail) echo "App.swift:3:1: error: cannot find 'foo' in scope"; echo "** BUILD FAILED **"; exit 65 ;;
  build*:env_fail) echo "xcodebuild: error: Unable to find a destination matching the provided destination specifier"; exit 70 ;;
  build*:hang) sleep 60 ;;
  test-without-building:test_fail) echo "Test Case '-[AppTests testA]' failed"; exit 65 ;;
esac
sleep "\${FAKE_XCODE_SLEEP:-0}"
printf '%s %s end %s\\n' "$(date +%s.%N)" "$action" "$$" >> "${work}/xcodebuild-calls.log"
echo "** SUCCEEDED **"
`,
  );
  // mkdir: uutils版（ubuntu-26.04のcoreutils）の競合後と同じく、`-p`なしでも対象が既にディレクトリなら
  // 成功を返す（#5796）。CIで2件が同時にロックを取れた経路を、タイミングに頼らず決定的に再現する。
  // Mac側の実行体が外部のmkdirに排他を頼っていれば、ロックもジョブIDの重複防止も素通りになる
  const realMkdir = execFileSync("bash", ["-c", "command -v mkdir"], { encoding: "utf8" }).trim();
  writeExecutable(
    path.join(bin, "mkdir"),
    `#!/usr/bin/env bash
case " $* " in *" -p "*) exec "${realMkdir}" "$@" ;; esac
[ -d "\${@: -1}" ] && exit 0
exec "${realMkdir}" "$@"
`,
  );
  // xcrun: Simulatorの確認（ロックの取得後・ビルドの前に呼ばれる）で、FAKE_STEAL_LOCKがあれば
  // ロックの持ち主を生きている別のジョブへ書き換える（ロックを失ったジョブがビルドしないことの確認用）
  writeExecutable(
    path.join(bin, "xcrun"),
    `#!/usr/bin/env bash
if [ -n "\${FAKE_STEAL_LOCK:-}" ] && [ "$*" = "simctl list devices available" ]; then
  printf '%s' "\${FAKE_STEAL_LOCK}" > "${macHome}/.issue-deck/ios-precheck/lock/owner"
fi
case "$*" in
  "simctl list devices available") printf -- '== Devices ==\\n-- iOS 27.0 --\\n    iPhone 17 (0000-1111) (Shutdown) \\n' ;;
  "simctl list runtimes") printf 'iOS 27.0 (27.0 - 24A1) - com.apple.CoreSimulator.SimRuntime.iOS-27-0\\n' ;;
  xcresulttool*) printf '%s' "\${FAKE_TEST_SUMMARY:-}"; [ -n "\${FAKE_TEST_SUMMARY:-}" ] ;;
  *) exit 1 ;;
esac
`,
  );
  // cat: FAKE_WAIT_WORKER_EXITがあれば、worker.pidを読んだ後、そのworkerが終わるまで返さない。
  // 「実行中と読んだ直後にworkerが正常に終わる」競合（#6689）をタイミングに頼らず再現する
  const realCat = execFileSync("bash", ["-c", "command -v cat"], { encoding: "utf8" }).trim();
  writeExecutable(
    path.join(bin, "cat"),
    `#!/usr/bin/env bash
if [ -n "\${FAKE_WAIT_WORKER_EXIT:-}" ] && [[ "\${1:-}" == */worker.pid ]] && pid="$("${realCat}" "$1" 2>/dev/null)"; then
  echo waited >> "${work}/waited-worker.log"
  for _ in $(seq 200); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
  printf '%s\\n' "$pid"
  exit 0
fi
exec "${realCat}" "$@"
`,
  );
  // sed: FAKE_RECEIVER_FINISHESがあれば、receivingを読んだ直後に受け手が正常に終わった形
  // （status.jsonを書いて印を消す）にする（#6689）
  const realSed = execFileSync("bash", ["-c", "command -v sed"], { encoding: "utf8" }).trim();
  writeExecutable(
    path.join(bin, "sed"),
    `#!/usr/bin/env bash
file="\${@: -1}"
if [ -n "\${FAKE_RECEIVER_FINISHES:-}" ] && [[ "$file" == */receiving ]] && [ -f "$file" ]; then
  "${realSed}" "$@"
  printf '%s\\n' "\${FAKE_RECEIVER_FINISHES}" > "\${file%/*}/status.json"
  rm -f "$file"
  exit 0
fi
exec "${realSed}" "$@"
`,
  );
  // gh: commit statusの投稿だけを記録する
  writeExecutable(
    path.join(bin, "gh"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${work}/gh-calls.log"
`,
  );

  writeConfig();
  env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    IOS_PRECHECK_SSH: path.join(bin, "fake-ssh"),
    IOS_PRECHECK_HOST: "mac",
    IOS_PRECHECK_POLL_INTERVAL: "1",
    IOS_PRECHECK_MAX_POLL_FAILURES: "2",
    ISSUE_DECK_IOS_PRECHECK_CONFIG: path.join(work, "ios-precheck.conf"),
    ISSUE_DECK_IOS_PRECHECK_STATE: path.join(work, "state"),
    ISSUE_DECK_IOS_PRECHECK_ENV: path.join(work, "missing.env"),
  };
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** 1回実行して、終了コードと標準出力のJSONを返す */
function run(args, extraEnv = {}) {
  return new Promise((resolve) => {
    execFile(
      "bash",
      [script, ...args],
      { cwd: path.join(work, "app"), env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 60_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
        const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "null";
        resolve({ code, json: JSON.parse(line), stderr });
      },
    );
  });
}

function ghCalls() {
  const file = path.join(work, "gh-calls.log");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

function xcodeCalls() {
  const file = path.join(work, "xcodebuild-calls.log");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

/** Mac側の全ジョブのworker.logをつなげて返す（失敗時の手掛かり用） */
function workerLogs() {
  const jobs = path.join(work, "mac-home", ".issue-deck", "ios-precheck", "jobs");
  if (!existsSync(jobs)) return "(jobs directory not found)";
  return readdirSync(jobs)
    .map((id) => {
      const file = path.join(jobs, id, "worker.log");
      return `----- ${id}/worker.log -----\n${existsSync(file) ? readFileSync(file, "utf8") : "(none)"}`;
    })
    .join("\n");
}

describe("ios-precheck.sh run", { timeout: 40_000 }, () => {
  it("設定の無いリポジトリは未設定の検証待ちで返し、Macへ接続もstatusの投稿もしない", async () => {
    writeFileSync(path.join(work, "ios-precheck.conf"), "[other/repo]\nproject=x\n");
    const { code, json } = await run(["run"]);
    expect(code).toBe(2);
    expect(json.state).toBe("waiting");
    expect(json.waitingReason).toBe("not_configured");
    expect(json.client.nextAction).toBe("not_configured");
    expect(ghCalls()).toEqual([]);
    expect(xcodeCalls()).toEqual([]);
  });

  it("ビルドが通れば成功を返し、検証したSHAはtarから読み直した値になる", async () => {
    const sha = git(path.join(work, "app"), "rev-parse", "HEAD");
    const { code, json } = await run(["run"]);
    expect(code).toBe(0);
    expect(json).toMatchObject({
      state: "succeeded",
      repository: "test-owner/app",
      requestedSha: sha,
      verifiedSha: sha,
      jobId: `app-${sha.slice(0, 12)}-build`,
      build: { status: "passed", exitCode: 0 },
      test: { status: "not_requested" },
      environment: { xcode: "Xcode 99.0 Build version 99A1" },
      client: { branch: "issue-1", required: true, nextAction: "proceed" },
    });
    expect(json.environment.simulator).toContain("iPhone 17");
    expect(json.artifacts.buildResult).toMatch(/build\.xcresult$/);
    // pendingで始まり、最後にsuccessをそのSHAへ付ける
    const calls = ghCalls();
    expect(calls[0]).toContain(`repos/test-owner/app/statuses/${sha}`);
    expect(calls[0]).toContain("state=pending");
    expect(calls.at(-1)).toContain("state=success");
    expect(calls.every((c) => c.includes("context=issue-deck/ios-precheck"))).toBe(true);
  });

  it("IOS_PRECHECK_HOST=local ならsshを呼ばずにその場で検証し、同じ結果を返す（#5535）", async () => {
    const sha = git(path.join(work, "app"), "rev-parse", "HEAD");
    // sshが呼ばれたら失敗させ、呼ばれたこと自体も記録する
    const sshLog = path.join(work, "ssh-called.log");
    writeExecutable(
      path.join(work, "bin", "fail-ssh"),
      `#!/usr/bin/env bash\necho called >> "${sshLog}"\nexit 255\n`,
    );
    const macHome = path.join(work, "mac-home");
    const { code, json } = await run(["run"], {
      IOS_PRECHECK_HOST: "local",
      IOS_PRECHECK_SSH: path.join(work, "bin", "fail-ssh"),
      HOME: macHome,
    });
    expect(code, workerLogs()).toBe(0);
    expect(json).toMatchObject({
      state: "succeeded",
      verifiedSha: sha,
      build: { status: "passed", exitCode: 0 },
    });
    expect(existsSync(sshLog)).toBe(false);
    expect(ghCalls().at(-1)).toContain("state=success");
  });

  it("テスト未設定のアプリにテストを依頼しても、テスト成功とは返さない", async () => {
    const { code, json } = await run(["run", "--kind", "test"]);
    expect(code).toBe(0);
    expect(json.build.status).toBe("passed");
    expect(json.test.status).toBe("not_configured");
    expect(json.message).toContain("自動テストが設定されていません");
  });

  it("テストを設定した対象では、xcresultから件数を読んで返す", async () => {
    writeConfig("tests=scheme");
    const { code, json } = await run(["run", "--kind", "test"], {
      FAKE_TEST_SUMMARY: JSON.stringify({ totalTestCount: 5, passedTests: 4, failedTests: 0, skippedTests: 1 }),
    });
    expect(code).toBe(0);
    expect(json.test).toEqual({ status: "passed", exitCode: 0, total: 5, passed: 4, failed: 0, skipped: 1 });
    expect(xcodeCalls().map((l) => l.split(" ")[1])).toEqual([
      "build-for-testing",
      "build-for-testing",
      "test-without-building",
      "test-without-building",
    ]);
  });

  it("テストが0件なら成功にしない", async () => {
    writeConfig("tests=scheme");
    const { code, json } = await run(["run", "--kind", "test"], {
      FAKE_TEST_SUMMARY: JSON.stringify({ totalTestCount: 0, passedTests: 0, failedTests: 0, skippedTests: 0 }),
    });
    expect(code).toBe(1);
    expect(json.state).toBe("failed");
    expect(json.test.status).toBe("zero_tests");
  });

  it("テスト失敗はビルド成功と分けて返す", async () => {
    writeConfig("tests=scheme");
    const { code, json } = await run(["run", "--kind", "test"], {
      FAKE_XCODE_MODE: "test_fail",
      FAKE_TEST_SUMMARY: JSON.stringify({ totalTestCount: 3, passedTests: 2, failedTests: 1, skippedTests: 0 }),
    });
    expect(code).toBe(1);
    expect(json).toMatchObject({
      state: "failed",
      failedStage: "test",
      build: { status: "passed" },
      test: { status: "failed", total: 3, failed: 1 },
    });
  });

  it("ビルド失敗は検証失敗として返し、ログの抜粋を出す。同じブランチで上限まで失敗したら修正をやめさせる", async () => {
    const first = await run(["run"], { FAKE_XCODE_MODE: "build_fail" });
    expect(first.code).toBe(1);
    expect(first.json).toMatchObject({ state: "failed", failedStage: "build", build: { status: "failed", exitCode: 65 } });
    expect(first.json.client).toMatchObject({ nextAction: "fix_and_recheck", fixAttempts: 1, maxFixAttempts: 3 });
    expect(first.stderr).toContain("cannot find 'foo' in scope");
    expect(ghCalls().at(-1)).toContain("state=failure");

    commit("fix 1");
    await run(["run"], { FAKE_XCODE_MODE: "build_fail" });
    commit("fix 2");
    const third = await run(["run"], { FAKE_XCODE_MODE: "build_fail" });
    expect(third.json.client).toMatchObject({ nextAction: "stop_fix_limit", fixAttempts: 3 });

    // 修正コミットで通れば、そのSHAの成功として返る
    const fixedSha = commit("fix 3");
    const fixed = await run(["run"]);
    expect(fixed.code).toBe(0);
    expect(fixed.json.verifiedSha).toBe(fixedSha);
    expect(fixed.json.client.nextAction).toBe("proceed");
  });

  it("Macの環境が原因の失敗は検証失敗にせず、環境の解消を促す", async () => {
    const { code, json } = await run(["run"], { FAKE_XCODE_MODE: "env_fail" });
    expect(code).toBe(2);
    expect(json).toMatchObject({ state: "waiting", waitingReason: "environment", build: { status: "not_run" } });
    expect(json.client.nextAction).toBe("resolve_environment");
    expect(ghCalls().at(-1)).toContain("state=pending");
  });

  it("タイムアウトは成功にも失敗にもせず、そのジョブのプロセスだけを止める", async () => {
    writeConfig("build_timeout=2");
    const { code, json } = await run(["run"], { FAKE_XCODE_MODE: "hang" });
    expect(code).toBe(2);
    expect(json).toMatchObject({ state: "waiting", waitingReason: "timeout", build: { status: "timeout" } });
    expect(json.client.nextAction).toBe("retry_or_report");
  });

  it("Macに接続できなければ理由付きの検証待ちにし、statusはpendingのままにする", async () => {
    const { code, json } = await run(["run"], { FAKE_SSH_FAIL: "1" });
    expect(code).toBe(2);
    expect(json).toMatchObject({ state: "waiting", waitingReason: "unreachable" });
    expect(json.client.nextAction).toBe("resolve_environment");
    expect(ghCalls().every((c) => c.includes("state=pending"))).toBe(true);
  });

  it("依頼の後でSSHが切れたら切断として返し、Mac側で走り続けたジョブへ再接続できる", async () => {
    const lost = await run(["run"], { FAKE_SSH_FAIL_STATUS: "1", FAKE_XCODE_SLEEP: "1" });
    expect(lost.code).toBe(2);
    expect(lost.json).toMatchObject({ state: "waiting", waitingReason: "disconnected" });
    expect(lost.json.client.nextAction).toBe("resume");
    expect(lost.json.client.resumeCommand).toContain(`status --job ${lost.json.jobId}`);
    expect(ghCalls().every((c) => c.includes("state=pending"))).toBe(true);

    const resumed = await run(["status", "--job", lost.json.jobId, "--wait"]);
    expect(resumed.code).toBe(0);
    expect(resumed.json.state).toBe("succeeded");
    expect(ghCalls().at(-1)).toContain("state=success");
  });

  it("接続先が未設定なら、設定場所を示して検証待ちにする", async () => {
    const { code, json } = await run(["run"], { IOS_PRECHECK_HOST: "" });
    expect(code).toBe(2);
    expect(json.waitingReason).toBe("environment");
    expect(json.message).toContain("IOS_PRECHECK_HOST");
  });

  it("同じSHAの再送は二重に実行せず、--retryのときだけやり直す", async () => {
    const first = await run(["run"]);
    const second = await run(["run"]);
    expect(second.json.jobId).toBe(first.json.jobId);
    expect(second.json.state).toBe("succeeded");
    expect(second.stderr).toContain("同じジョブIDの依頼が既にあります");
    expect(xcodeCalls().filter((l) => l.includes(" start "))).toHaveLength(1);

    const retried = await run(["run", "--retry"]);
    expect(retried.json.jobId).not.toBe(first.json.jobId);
    expect(xcodeCalls().filter((l) => l.includes(" start "))).toHaveLength(2);
  });

  it("別SHAの同時依頼はMac単位で1件ずつ実行する", async () => {
    const shaA = git(path.join(work, "app"), "rev-parse", "HEAD");
    const shaB = commit("second");
    const [a, b] = await Promise.all([
      run(["run", "--sha", shaA], { FAKE_XCODE_SLEEP: "2" }),
      run(["run", "--sha", shaB], { FAKE_XCODE_SLEEP: "2" }),
    ]);
    expect(a.json.state).toBe("succeeded");
    expect(b.json.state).toBe("succeeded");
    expect(a.json.verifiedSha).toBe(shaA);
    expect(b.json.verifiedSha).toBe(shaB);
    // start/endが交互に並ぶ（重なっていない）
    const calls = xcodeCalls();
    const events = calls
      .map((l) => l.split(" "))
      .sort((x, y) => Number(x[0]) - Number(y[0]))
      .map((p) => p[2]);
    // CIで断続的に重なった（#5244・#5319）。失敗したときに原因を辿れるよう、xcodebuildの呼び出しと
    // 両ジョブのworker.log（ロックの取得・回収・解放の記録）を失敗メッセージへ載せる
    expect(events, `xcodebuild:\n${calls.join("\n")}\n${workerLogs()}`).toEqual(["start", "end", "start", "end"]);
  });

  it("同じSHAの同時依頼は、mkdirが既存のディレクトリで成功を返す環境でも1回だけ実行する（#5796）", async () => {
    const [a, b] = await Promise.all([run(["run"], { FAKE_XCODE_SLEEP: "1" }), run(["run"], { FAKE_XCODE_SLEEP: "1" })]);
    expect(a.json.jobId).toBe(b.json.jobId);
    // `waiting`で落ちたとき理由が分かるよう、理由と文面も失敗メッセージへ載せる（#6689）
    const detail = `${JSON.stringify([a.json, b.json], null, 2)}\n${workerLogs()}`;
    expect(a.json.state, detail).toBe("succeeded");
    expect(b.json.state, detail).toBe("succeeded");
    expect(xcodeCalls().filter((l) => l.includes(" start ")), workerLogs()).toHaveLength(1);
  });

  it("実行中と読んだ直後にworkerが正常に終わっても、中断で上書きせず成功を返す（#6689）", async () => {
    const { code, json } = await run(["run"], { FAKE_XCODE_SLEEP: "1", FAKE_WAIT_WORKER_EXIT: "1" });
    // 競合の形を実際に通っていること（通らなければ、この確認は何も見ていない）
    expect(existsSync(path.join(work, "waited-worker.log"))).toBe(true);
    expect(json, workerLogs()).toMatchObject({ state: "succeeded", waitingReason: null });
    expect(code).toBe(0);
  });

  it("workerが結果を書かずに消えたジョブは中断として返す", async () => {
    const { json: submitted } = await run(["run", "--no-wait"], { FAKE_XCODE_SLEEP: "5" });
    const dir = path.join(work, "mac-home", ".issue-deck", "ios-precheck", "jobs", submitted.jobId);
    // ビルドが始まってから、workerとそのステップだけを強制終了する
    await expect.poll(() => existsSync(path.join(dir, "step.pid")), { timeout: 20_000 }).toBe(true);
    const worker = Number(readFileSync(path.join(dir, "worker.pid"), "utf8"));
    const step = Number(readFileSync(path.join(dir, "step.pid"), "utf8"));
    // workerを先に落とすと、ステップのプロセスグループが先に消えて`ESRCH`になることがある。
    // どちらも終了させたいだけなので、すでに居ないことは失敗にしない
    for (const target of [worker, -step]) {
      try {
        process.kill(target, "SIGKILL");
      } catch (error) {
        if (error?.code !== "ESRCH") throw error;
      }
    }
    const { json } = await run(["status", "--job", submitted.jobId, "--wait"]);
    expect(json).toMatchObject({ state: "waiting", waitingReason: "interrupted" });
  });

  it("ビルドの前にロックを失ったジョブは、ビルドを始めずにキュー待ちへ戻る（#5796）", async () => {
    const lock = path.join(work, "mac-home", ".issue-deck", "ios-precheck", "lock");
    const thief = `pid=${process.pid}\njob=other-job\n`;
    const { json } = await run(["run"], { FAKE_STEAL_LOCK: thief, IOS_PRECHECK_QUEUE_TIMEOUT: "0" });
    expect(json).toMatchObject({ state: "waiting", waitingReason: "queue_timeout" });
    expect(xcodeCalls()).toEqual([]);
    expect(workerLogs()).toContain("lost the lock before build; back to the queue");
    // 今の持ち主（別のジョブ）のロックは消さない
    expect(readFileSync(path.join(lock, "owner"), "utf8")).toBe(thief);
  });

  it("持ち主が死んだロックは回収して実行し、回収したことをworker.logへ残す", async () => {
    const lock = path.join(work, "mac-home", ".issue-deck", "ios-precheck", "lock");
    mkdirSync(lock, { recursive: true });
    // 存在しないPID（pid_maxより大きい）
    writeFileSync(path.join(lock, "owner"), "pid=99999999\njob=dead-job\n");
    const { code, json } = await run(["run"]);
    expect(code).toBe(0);
    expect(json.state).toBe("succeeded");
    expect(workerLogs()).toContain("reclaimed the lock of a dead owner");
    expect(existsSync(lock)).toBe(false);
  });

  it.each([
    ["持ち主が生きているロック", `pid=${process.pid}\njob=alive-job\n`],
    ["ownerを書く前（取得中）のロック", null],
  ])("%sは外さずにキュー待ちのまま待つ", async (_label, owner) => {
    const lock = path.join(work, "mac-home", ".issue-deck", "ios-precheck", "lock");
    mkdirSync(lock, { recursive: true });
    if (owner !== null) writeFileSync(path.join(lock, "owner"), owner);
    const { json } = await run(["run"], { IOS_PRECHECK_QUEUE_TIMEOUT: "0" });
    expect(json).toMatchObject({ state: "waiting", waitingReason: "queue_timeout" });
    expect(existsSync(lock)).toBe(true);
    expect(xcodeCalls()).toEqual([]);
  });

  describe("tarの受信中に終わったジョブ（#5807）", () => {
    const jobId = () => `app-${git(path.join(work, "app"), "rev-parse", "HEAD").slice(0, 12)}-build`;
    const jobDir = (id) => path.join(work, "mac-home", ".issue-deck", "ios-precheck", "jobs", id);
    /** 受信の途中で切れた形を作る（status.jsonが無く、書きかけのsrc.tarだけがある） */
    function leaveAbortedReceive(id, receiving) {
      const dir = jobDir(id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "src.tar"), "partial");
      if (receiving !== null) writeFileSync(path.join(dir, "receiving"), receiving);
      return dir;
    }

    it("受け手が居なくなったジョブはqueuedのままにせず、中断として返して書きかけのtarを消す", async () => {
      const dir = leaveAbortedReceive(jobId(), "pid=99999999\n");
      const { code, json } = await run(["status", "--job", jobId()]);
      expect(code).toBe(2);
      expect(json).toMatchObject({ state: "waiting", waitingReason: "interrupted", failedStage: "prepare" });
      expect(json.client.nextAction).toBe("retry_or_report");
      expect(existsSync(path.join(dir, "src.tar"))).toBe(false);
      expect(existsSync(path.join(dir, "receive-aborted"))).toBe(true);
    });

    it("同じSHAを送り直すと、受信中に終わった残骸を作り直して1回だけ実行する", async () => {
      leaveAbortedReceive(jobId(), "pid=99999999\n");
      const { code, json, stderr } = await run(["run"]);
      expect(code).toBe(0);
      expect(json).toMatchObject({ jobId: jobId(), state: "succeeded" });
      expect(stderr).not.toContain("同じジョブIDの依頼が既にあります");
      expect(xcodeCalls().filter((l) => l.includes(" start "))).toHaveLength(1);
      expect(existsSync(path.join(jobDir(jobId()), "receiving"))).toBe(false);
      expect(existsSync(path.join(jobDir(jobId()), "receive-aborted"))).toBe(false);
    });

    it("中断として決着した後に送り直しても、作り直して実行する", async () => {
      leaveAbortedReceive(jobId(), "pid=99999999\n");
      await run(["status", "--job", jobId()]);
      const { json } = await run(["run"]);
      expect(json.state).toBe("succeeded");
      expect(xcodeCalls().filter((l) => l.includes(" start "))).toHaveLength(1);
    });

    it("受け手が生きている間は受信中としてqueuedを返し、残骸として消さない", async () => {
      // コマンドラインに`submit`を含む、生きているプロセスを受け手にする
      const receiver = spawn("bash", ["-c", "sleep 30; :", "runner.sh", "submit", "id=x"], { stdio: "ignore" });
      try {
        const dir = leaveAbortedReceive(jobId(), `pid=${receiver.pid}\n`);
        const { json } = await run(["status", "--job", jobId()]);
        expect(json.state).toBe("queued");
        expect(existsSync(path.join(dir, "src.tar"))).toBe(true);
      } finally {
        receiver.kill();
      }
    });

    it("受け手が印を書き終える前（空のreceiving）は、受信中としてqueuedを返す（#6689）", async () => {
      const dir = leaveAbortedReceive(jobId(), "");
      const { json } = await run(["status", "--job", jobId()]);
      expect(json.state).toBe("queued");
      expect(existsSync(path.join(dir, "src.tar"))).toBe(true);
    });

    it("印を読んだ直後に受け手が正常に終わったジョブは、同時の再送が残骸として捨てない（#6689）", async () => {
      leaveAbortedReceive(jobId(), "pid=99999999\n");
      const finished = JSON.stringify({ jobId: jobId(), state: "succeeded", message: "先の依頼の結果" });
      const { json, stderr } = await run(["run"], { FAKE_RECEIVER_FINISHES: finished });
      expect(json).toMatchObject({ state: "succeeded", message: "先の依頼の結果" });
      expect(stderr).toContain("同じジョブIDの依頼が既にあります");
      expect(xcodeCalls()).toEqual([]);
    });

    it("PIDが使い回されて受け手でないプロセスが居ても、受け手とは扱わない", async () => {
      leaveAbortedReceive(jobId(), `pid=${process.pid}\n`);
      const { json } = await run(["status", "--job", jobId()]);
      expect(json).toMatchObject({ state: "waiting", waitingReason: "interrupted" });
    });

    it("印の無い（前の版の）受信は、書き込みが止まってから一定時間たったものだけを中断とみなす", async () => {
      const dir = leaveAbortedReceive(jobId(), null);
      expect((await run(["status", "--job", jobId()])).json.state).toBe("queued");
      const old = new Date(Date.now() - 3600_000);
      utimesSync(path.join(dir, "src.tar"), old, old);
      utimesSync(dir, old, old);
      const { json } = await run(["status", "--job", jobId()]);
      expect(json).toMatchObject({ state: "waiting", waitingReason: "interrupted" });
    });

    it("別のジョブの依頼のついでに、誰も見に来ない受信中断のジョブも決着させる", async () => {
      const dir = leaveAbortedReceive("app-000000000000-build", "pid=99999999\n");
      const { json } = await run(["run"]);
      expect(json.state).toBe("succeeded");
      expect(readFileSync(path.join(dir, "status.json"), "utf8")).toContain('"waitingReason":"interrupted"');
      expect(existsSync(path.join(dir, "src.tar"))).toBe(false);
    });
  });

  it("--no-waitで依頼だけして、status --job --waitで再接続して結果を受け取れる", async () => {
    const submitted = await run(["run", "--no-wait"], { FAKE_XCODE_SLEEP: "2" });
    expect(submitted.code).toBe(2);
    expect(submitted.json.state).toBe("queued");
    expect(submitted.json.client.resumeCommand).toContain(`status --job ${submitted.json.jobId}`);
    const resumed = await run(["status", "--job", submitted.json.jobId, "--wait"]);
    expect(resumed.code).toBe(0);
    expect(resumed.json.state).toBe("succeeded");
    expect(resumed.json.client.branch).toBe("issue-1");
  });
});

describe("ios-precheck.sh config", { timeout: 20_000 }, () => {
  it("設定の誤りを列挙し、configuredをfalseにする", async () => {
    writeConfig("tests=maybe");
    const { code, json } = await run(["config"]);
    expect(code).not.toBe(0);
    expect(json.configured).toBe(false);
    expect(json.problems.join("\n")).toContain("tests は none か scheme です");
  });

  it("正しい設定はそのまま返す", async () => {
    const { code, json } = await run(["config", "--repo", "test-owner/app"]);
    expect(code).toBe(0);
    expect(json).toMatchObject({ configured: true, project: "ios/App.xcodeproj", scheme: "App", required: true });
  });
});
