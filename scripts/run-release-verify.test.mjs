import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");

// 偽のcurl: 呼ばれた回数と本文を残し、先頭の`failTimes`回は`failCode`を返す（#5778）
function report({ failTimes = 0, failCode = "000", responseBody = '{"ok":true,"applied":true}', status = "succeeded", result = '{"state":"passed"}' }) {
  const dir = mkdtempSync(path.join(tmpdir(), "verify-report-"));
  mkdirSync(path.join(dir, "bin"));
  const fake = `#!/usr/bin/env bash
n=$(( $(cat "${dir}/count" 2>/dev/null || echo 0) + 1 )); echo "$n" >"${dir}/count"
while [[ $# -gt 0 ]]; do [[ "$1" == --data-binary ]] && cat "\${2#@}" >"${dir}/sent.json"; shift; done
if (( n <= ${failTimes} )); then printf '\\n${failCode}'; exit 22; fi
printf '%s\\n200' '${responseBody}'
`;
  writeFileSync(path.join(dir, "bin", "curl"), fake);
  chmodSync(path.join(dir, "bin", "curl"), 0o755);
  writeFileSync(path.join(dir, "result.json"), result);
  const run = spawnSync(
    "bash",
    ["-c", `set -euo pipefail; source "${repoRoot}/scripts/run-release-verify.sh"; JOB_ID=job1; release_verify_report ${status} ok "$(cat "${dir}/result.json")"`],
    {
      env: {
        ...process.env,
        PATH: `${dir}/bin:${process.env.PATH}`,
        ISSUE_DECK_RELEASE_VERIFY_REPORT_LOG_DIR: path.join(dir, "state"),
        ISSUE_DECK_RELEASE_VERIFY_REPORT_INTERVALS: "0 0",
        APP_BASE_URL: "http://example.invalid",
        DISPATCH_SECRET: "s",
        RELEASE_PROGRESS_FILE: path.join(dir, "none"),
      },
      encoding: "utf8",
    },
  );
  const read = (file) => (existsSync(path.join(dir, file)) ? readFileSync(path.join(dir, file), "utf8") : "");
  return {
    code: run.status,
    count: Number(read("count")),
    sent: read("sent.json"),
    log: read("state/release-verify-report.log"),
    kept: read("state/release-verify-report/job1.json"),
  };
}

describe("run-release-verify.sh の最終結果の送信（#5778）", { timeout: 30_000 }, () => {
  it.each(["000", "500", "401"])("HTTP %s は再送し、届けば本文を残さない", (failCode) => {
    const r = report({ failTimes: 1, failCode });
    expect(r.code).toBe(0);
    expect(r.count).toBe(2);
    expect(r.log).toContain(`job=job1 status=succeeded HTTP=${failCode}`);
    expect(r.kept).toBe("");
  });

  it("再送しても届かなければ、ジョブID・HTTPステータスと本文を残す", () => {
    const r = report({ failTimes: 99, failCode: "502" });
    expect(r.code).toBe(0);
    expect(r.count).toBe(3);
    expect(r.log).toContain("job=job1 status=succeeded HTTP=502 3回送っても届きませんでした");
    expect(JSON.parse(r.kept).releaseVerification.state).toBe("passed");
  });

  it("サーバーが反映しなかった結果も残す", () => {
    const r = report({ responseBody: '{"ok":true,"applied":false,"reason":"already_finished"}' });
    expect(r.count).toBe(1);
    expect(r.log).toContain("already_finished");
    expect(r.kept).not.toBe("");
  });

  it("再送の末に反映されなかった場合は、先の試行で反映済みの可能性を添える", () => {
    const r = report({ failTimes: 1, responseBody: '{"ok":true,"applied":false}' });
    expect(r.log).toContain("先の試行で反映済みの可能性");
  });

  it("長い行のログは切り詰め、結果の組み立てが引数の上限を超えない", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "verify-excerpt-"));
    const log = path.join(dir, "build.out");
    writeFileSync(log, `${"y".repeat(20_000)}\n`.repeat(20));
    const run = spawnSync(
      "bash",
      ["-c", `set -euo pipefail; source "${repoRoot}/scripts/run-release-verify.sh"; result_json failed "$(log_excerpt "${log}")"`],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout).summary.length).toBeLessThan(25_000);
  });

  it("vitestの失敗したテスト名が末尾20行より前でも、抜粋に残る（#6306）", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "verify-vitest-"));
    const log = path.join(dir, "test.out");
    const lines = [
      " RUN  v4.0.0 /Users/someone/work",
      "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯",
      "",
      " \u001b[41m FAIL \u001b[0m scripts/sample.test.mjs > サンプル > 時間内に終わる",
      "Error: Test timed out in 5000ms.",
      ...Array.from({ length: 25 }, (_, i) => `trailing line ${i}`),
      "      Tests  1 failed | 10 passed (11)",
    ];
    writeFileSync(log, `${lines.join("\n")}\n`);
    const excerpt = execFileSync("bash", ["-c", `set -euo pipefail; source "${repoRoot}/scripts/run-release-verify.sh"; log_excerpt "${log}"`], {
      encoding: "utf8",
    });
    expect(excerpt).toContain("FAIL  scripts/sample.test.mjs > サンプル > 時間内に終わる");
    expect(excerpt).toContain("Error: Test timed out in 5000ms.");
    expect(excerpt).toContain("Tests  1 failed | 10 passed");
  });

  it("切り詰めの境目をまたぐ値も伏せる（#6321）", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "verify-redact-"));
    const log = path.join(dir, "test.out");
    const value = "dummyvalue ".repeat(200);
    writeFileSync(log, ` FAIL  sample.test.mjs password="${value}"\npassword="${value}"\n`);
    const excerpt = execFileSync("bash", ["-c", `set -euo pipefail; source "${repoRoot}/scripts/run-release-verify.sh"; log_excerpt "${log}"`], {
      encoding: "utf8",
    });
    expect(excerpt).toContain("[除去]");
    expect(excerpt).not.toContain("dummyvalue");
  });

  it("実行中の報告は再送も記録もしない", () => {
    const r = report({ failTimes: 99, status: "running" });
    expect(r.count).toBe(1);
    expect(r.log).toBe("");
  });

  it("引数の上限（128KiB）を超える結果も送れる", () => {
    const summary = "x".repeat(300_000);
    const r = report({ result: JSON.stringify({ state: "failed", summary }) });
    expect(r.count).toBe(1);
    expect(JSON.parse(r.sent).releaseVerification.summary).toHaveLength(300_000);
  });
});

describe("run-release-verify.sh の後片付けと最終報告の順序（#5809・#5810）", { timeout: 30_000 }, () => {
  it("worktreeの削除とロックの解放は、最終結果の報告より前に済ませる", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "verify-order-"));
    const bin = path.join(dir, "bin");
    const worktree = path.join(dir, "worktree");
    const lock = path.join(dir, "evidence.lock");
    mkdirSync(bin);
    mkdirSync(worktree);
    mkdirSync(lock);
    writeFileSync(path.join(lock, "pid"), "PID_PLACEHOLDER");
    // 最終結果（running以外）を受け取った時点の、worktreeとロックの有無を残す
    writeFileSync(
      path.join(bin, "curl"),
      `#!/usr/bin/env bash
while [[ $# -gt 0 ]]; do [[ "$1" == --data-binary ]] && body="$(cat "\${2#@}")"; shift; done
if [[ "$(jq -r .status <<<"$body")" != running ]]; then
  { [ -e "${worktree}" ] && echo worktree=present || echo worktree=gone
    [ -e "${lock}" ] && echo lock=present || echo lock=gone; } >"${dir}/at-report"
fi
printf '{"ok":true,"applied":true}\\n200'`,
    );
    chmodSync(path.join(bin, "curl"), 0o755);
    const script = `set -euo pipefail; source "${repoRoot}/scripts/run-release-verify.sh"
JOB_ID=job1; WORKTREE="${worktree}"; LOCAL_PATH="${dir}"; LOCK_DIR="${lock}"; HEARTBEAT_PID=""
printf '%s' "$$" >"$LOCK_DIR/pid"
finish succeeded ok '{"state":"passed"}'`;
    const run = spawnSync("bash", ["-c", script], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ISSUE_DECK_RELEASE_VERIFY_REPORT_LOG_DIR: path.join(dir, "state"),
        APP_BASE_URL: "http://example.invalid",
        DISPATCH_SECRET: "s",
        RELEASE_PROGRESS_FILE: path.join(dir, "none"),
      },
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    expect(readFileSync(path.join(dir, "at-report"), "utf8")).toBe("worktree=gone\nlock=gone\n");
  });
});

describe("run-release-verify.sh の二重実行防止（#5800）", { timeout: 60_000 }, () => {
  it("同じ候補の同時実行は、mkdirが既存のディレクトリで成功を返す環境でも1件だけになる", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "verify-lock-"));
    const bin = path.join(dir, "bin");
    const clone = path.join(dir, "clone");
    mkdirSync(bin);
    const writeExecutable = (name, body) => {
      writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    };
    // uutils版mkdirの競合後と同じく、`-p`なしでも対象が既にディレクトリなら成功を返す
    const realMkdir = execFileSync("bash", ["-c", "command -v mkdir"], { encoding: "utf8" }).trim();
    writeExecutable(
      "mkdir",
      `case " $* " in *" -p "*) exec "${realMkdir}" "$@" ;; esac
[ -d "\${@: -1}" ] && exit 0
exec "${realMkdir}" "$@"`,
    );
    writeExecutable("gh", "echo '[]'");
    // 最終結果の本文をジョブごとに残す
    writeExecutable(
      "curl",
      `while [[ $# -gt 0 ]]; do
  [[ "$1" == --data-binary ]] && body="$(cat "\${2#@}")"
  shift
done
[[ "$(jq -r .status <<<"$body")" == running ]] || printf '%s' "$body" >"${dir}/$(jq -r .jobId <<<"$body").json"
printf '\\n200'`,
    );

    const git = (...args) => execFileSync("git", ["-C", clone, ...args], { encoding: "utf8" }).trim();
    execFileSync("git", ["init", "--quiet", clone]);
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "--allow-empty", "-m", "init");
    const sha = git("rev-parse", "HEAD");
    writeFileSync(path.join(dir, "repos.conf"), `o/r ${clone}\n`);

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      ISSUE_DECK_LOCAL_REPOS_CONFIG: path.join(dir, "repos.conf"),
      ISSUE_DECK_RELEASE_VERIFY_ROOT: path.join(dir, "work"),
      ISSUE_DECK_RELEASE_EVIDENCE_ROOT: path.join(dir, "evidence"),
      ISSUE_DECK_RELEASE_VERIFY_REPORT_LOG_DIR: path.join(dir, "state"),
      ISSUE_DECK_DISPATCH_ENV: path.join(dir, "none.env"),
      APP_BASE_URL: "http://example.invalid",
      DISPATCH_SECRET: "s",
      DISPATCH_HOST_NAME: "test",
    };
    // 検証コマンドは合図ファイルができるまで待つ。先の1件がロックを持ったまま、後の1件を終わらせるため
    const command = `echo run >>"${dir}/runs"; for i in $(seq 300); do [ -e "${dir}/release" ] && exit 0; sleep 0.1; done; exit 1`;
    const done = [];
    const jobs = ["job1", "job2"].map(
      (jobId) =>
        new Promise((resolve) => {
          const child = spawn(
            "bash",
            [`${repoRoot}/scripts/run-release-verify.sh`, "--run", "o", "r", "1", sha, sha, jobId, JSON.stringify([command]), "false"],
            { env, stdio: "ignore" },
          );
          child.on("close", (code) => {
            done.push(jobId);
            resolve(code);
          });
        }),
    );

    const runs = () => (existsSync(path.join(dir, "runs")) ? readFileSync(path.join(dir, "runs"), "utf8").trim().split("\n") : []);
    try {
      // 後の1件が終わる（正しい排他）か、2件とも検証コマンドへ入る（排他が破れた）まで待つ
      await expect.poll(() => done.length > 0 || runs().length > 1, { timeout: 30_000 }).toBe(true);
    } finally {
      writeFileSync(path.join(dir, "release"), "");
    }
    expect(await Promise.all(jobs)).toEqual([0, 0]);

    expect(runs()).toHaveLength(1);
    const results = ["job1", "job2"].map((jobId) => JSON.parse(readFileSync(path.join(dir, `${jobId}.json`), "utf8")).releaseVerification);
    expect(results.map((result) => result.failureKind ?? result.state).sort()).toEqual(["duplicate_run", "passed"]);
  });
});

describe("run-release-verify.sh の検証コマンドの実行", { timeout: 30_000 }, () => {
  // tmuxと同じく、擬似端末を制御端末に持つ状態で`run_step`を動かす
  const runInTerminal = (command, env = {}) => {
    const script = `source "${repoRoot}/scripts/run-release-verify.sh"; set +e; ${command}; echo "code=$?"`;
    return spawnSync("python3", ["-c", "import pty, sys; pty.spawn(sys.argv[1:])", "bash", "-c", script], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      input: "",
      timeout: 15_000,
      killSignal: "SIGKILL",
    }).stdout;
  };

  it("端末の中で対話シェルを起動するコマンドでも、一時停止せずに終わる", () => {
    const out = runInTerminal(`run_step 10 bash -c 'bash --norc --noprofile -ic "echo finished"; exit 3'`);
    expect(out).toContain("finished");
    expect(out).toContain("code=3");
  });

  it("SIGTERMで終わらないコマンドも、時間切れのあとに終わらせる", () => {
    const out = runInTerminal(`run_step 1 bash -c 'trap "" TERM; while :; do sleep 0.2; done'`, {
      ISSUE_DECK_RELEASE_VERIFY_STEP_KILL_AFTER_SECONDS: "1",
    });
    expect(out).toContain("code=137");
  });

  it("setsidが無いホストでも端末から切り離す", () => {
    // `command -v setsid`だけを失敗させて、perlでの切り離しを通す
    const noSetsid = `command() { [[ "$2" == setsid ]] && return 1; builtin command "$@"; }; `;
    const out = runInTerminal(`${noSetsid}run_step 10 bash -c 'bash --norc --noprofile -ic "echo finished"; exit 3'`);
    expect(out).toContain("finished");
    expect(out).toContain("code=3");
  });
});
