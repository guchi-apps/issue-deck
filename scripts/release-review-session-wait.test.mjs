// 全体レビューの残りバッチの続き（#5702）は、前回の実行が結果を報告した直後に積まれる。前回のtmuxセッションは
// 報告のあとも終了処理を続けているので、pollerが即座に`skipped`にすると続きが失われる（#5707）。
// `run_release_review_job`を実行し、前回のセッションが終わるまで待ってから起動することを固定する。

import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const poller = path.join(repoRoot, "scripts", "subpc-dispatch-poller.sh");
const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

// tmuxは偽物にする。`has-session`は、カウンタが`alive`回に達するまで「まだ動いている」と答える
function run({ alive, waitSeconds = 10, kind = "review" }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "release-review-wait-"));
  tempDirs.push(dir);
  const runner = path.join(dir, "runner.sh");
  writeFileSync(runner, "#!/usr/bin/env bash\n");
  chmodSync(runner, 0o755);
  const script = `
set -euo pipefail
eval "$(sed -n '/^release_review_wait_session_end() {/,/^}/p' ${JSON.stringify(poller)})"
eval "$(sed -n '/^run_release_${kind}_job() {/,/^}/p' ${JSON.stringify(poller)})"
COUNTER=${JSON.stringify(path.join(dir, "count"))}
printf 0 >"$COUNTER"
tmux() {
  case "$1" in
    has-session)
      local n; n=$(cat "$COUNTER"); printf '%s' $((n + 1)) >"$COUNTER"
      ((n < ${alive})) ;;
    list-panes) printf '0\\n' ;;
    new-session) echo "launched" ;;
    *) return 0 ;;
  esac
}
sleep() { :; }
ensure_tmux_server_scope() { :; }
report_job() { echo "report:$2"; }
RELEASE_REVIEW_RUNNER=${JSON.stringify(runner)}
RELEASE_VERIFY_RUNNER=${JSON.stringify(runner)}
RELEASE_REVIEW_SESSION_WAIT_SECONDS=${waitSeconds}
RELEASE_REVIEW_SESSION_WAIT_STEP=1
DRY_RUN=0
run_release_${kind}_job job-1 guchi-apps issue-deck 9 ${BASE} ${HEAD} ${kind === "review" ? 'codex "" m' : "'[]' false"}
`;
  return execFileSync("bash", ["-c", script], { encoding: "utf8" }).trim().split("\n");
}

describe("全体レビューの起動前に、前回のセッションの終了を待つ（#5707）", () => {
  it("終了処理中の前回のセッションが待ちの間に終われば、見送らずに起動する", () => {
    const lines = run({ alive: 3 });
    expect(lines).toContain("launched");
    expect(lines).toContain("report:running");
    expect(lines).not.toContain("report:skipped");
  });

  it("待ちの上限を過ぎても動いていれば、従来どおり見送る", () => {
    const lines = run({ alive: 1000, waitSeconds: 3 });
    expect(lines).toContain("report:skipped");
    expect(lines).not.toContain("launched");
  });

  it("前回のセッションが無ければ待たずに起動する", () => {
    expect(run({ alive: 0 })).toContain("launched");
  });
});

describe("統合検証の起動前にも、前回のセッションの終了を待つ（#5809）", () => {
  it("自動のやり直しは、終了処理中の元のセッションが終われば見送らずに起動する", () => {
    const lines = run({ alive: 3, kind: "verify" });
    expect(lines).toContain("launched");
    expect(lines).not.toContain("report:skipped");
  });

  it("待ちの上限を過ぎても動いていれば見送る", () => {
    expect(run({ alive: 1000, waitSeconds: 3, kind: "verify" })).toContain("report:skipped");
  });
});
