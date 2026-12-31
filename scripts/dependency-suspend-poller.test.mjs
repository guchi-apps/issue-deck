// #6690: 依存待ちのセッションを閉じる関数をpollerから切り出して、閉じない条件を固定する
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";

const source = readFileSync("scripts/subpc-dispatch-poller.sh", "utf8");
const extract = (name) => source.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, "m"))[0];

function run(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dependency-suspend-test-"));
  const script = `
set -euo pipefail
source scripts/lib/dependency-suspend.sh
${extract("expected_session_name")}
${extract("suspend_dependency_session")}
tmux() {
  case "$1" in
    display-message) echo "\${ATTACHED:-0}" ;;
    kill-session) echo kill; return "\${KILL_RC:-0}" ;;
    *) return 0 ;;
  esac
}
session_state_agent_kind() { echo "\${AGENT:-claude}"; }
instruction_ready() { return "\${READY_RC:-0}"; }
report_dependency_wait_suspend() { echo "report $3"; API_RESPONSE_BODY='{"ok":'"\${CLAIM_OK:-true}"'}'; }
report_api_failure() { :; }
session_state_remove() { :; }
request_ios_precheck_resweep() { :; }
suspend_dependency_session w1 example/demo 12 demo-issue-12 | grep -v 依存待ち || true
echo "list=$(cat "$ISSUE_DECK_SUSPENDED_SESSIONS_FILE" 2>/dev/null || true)"
`;
  const result = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, ISSUE_DECK_SUSPENDED_SESSIONS_FILE: join(dir, "list"), ...env },
  });
  rmSync(dir, { recursive: true, force: true });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim().split("\n");
}

describe("suspend_dependency_session", () => {
  it("入力欄が空なら、席取りしてから閉じて一覧へ残す", () => {
    expect(run()).toEqual(["report claim", "kill", "report done", "list=demo-issue-12"]);
  });

  it.each([
    ["入力欄の確認ができない", { READY_RC: "1" }],
    ["未送信の文字がある", { READY_RC: "3" }],
    ["端末で開いている", { ATTACHED: "1" }],
    ["Codex", { AGENT: "codex" }],
  ])("%sときは閉じない", (_, env) => {
    expect(run(env)).toEqual(["list="]);
  });

  it("席取りを断られたら閉じない", () => {
    expect(run({ CLAIM_OK: "false" })).toEqual(["report claim", "list="]);
  });

  it("閉じられなければ印を戻す", () => {
    expect(run({ KILL_RC: "1" })).toEqual(["report claim", "kill", "report release", "list="]);
  });
});
