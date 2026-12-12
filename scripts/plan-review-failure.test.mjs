// #6293: 前回の失敗で死んだペインだけが残ったセッションは畳んでから起動し、
// 起動後に異常終了した計画レビューはジョブを失敗として報告する。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const poller = readFileSync(path.join(scriptsDir, "subpc-dispatch-poller.sh"), "utf8");
const reportScript = path.join(scriptsDir, "report-plan-review-failure.sh");

let dir;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "plan-review-failure-"));
  mkdirSync(path.join(dir, "bin"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("discard_dead_tmux_session", () => {
  const body = poller.match(/^discard_dead_tmux_session\(\) \{[\s\S]*?^\}/m)[0];

  function run(panes) {
    const log = path.join(dir, "log");
    const script = `set -euo pipefail
${body}
tmux() {
  case "$1" in
    has-session) return ${panes === null ? 1 : 0} ;;
    list-panes) printf '%b' '${panes ?? ""}' ;;
    capture-pane) echo "Credit balance is too low" ;;
    kill-session) echo killed >>"${log}" ;;
  esac
}
discard_dead_tmux_session issue-deck-plan-review-1
`;
    const result = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    expect(result.status).toBe(0);
    return existsSync(log);
  }

  it("死んだペインだけなら畳む", () => expect(run("1\\n")).toBe(true));
  it("生きているペインがあれば残す", () => expect(run("1\\n0\\n")).toBe(false));
  it("セッションが無ければ何もしない", () => expect(run(null)).toBe(false));

  it("launch_and_reportは一覧を取る前に畳む", () => {
    const launch = poller.match(/^launch_and_report\(\) \{[\s\S]*?^\}/m)[0];
    const discard = launch.indexOf('discard_dead_tmux_session "$expected_session"');
    expect(discard).toBeGreaterThan(-1);
    expect(discard).toBeLessThan(launch.indexOf('before="$(tmux_session_names)"'));
  });
});

describe("report-plan-review-failure.sh", () => {
  function run(found) {
    const fake = (name, content) => {
      const file = path.join(dir, "bin", name);
      writeFileSync(file, `#!/usr/bin/env bash\n${content}\n`);
      chmodSync(file, 0o755);
    };
    fake("gh", `printf '%s' '${found}'`);
    fake(
      "curl",
      `cat >/dev/null
while [[ $# -gt 0 ]]; do [[ "$1" == "--data-binary" ]] && printf '%s' "$2" >"${dir}/body"; shift; done
printf 200`,
    );
    const log = path.join(dir, "review.log");
    writeFileSync(log, "Credit balance is too low\n");
    return spawnSync("bash", [reportScript, "job-1", "o/r", "1", "2026-01-01T00:00:00Z", "1", log], {
      encoding: "utf8",
      env: {
        PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
        HOME: dir,
        APP_BASE_URL: "https://deck.example",
        DISPATCH_SECRET: "s3cret",
        DISPATCH_HOST_NAME: "host",
      },
    });
  }

  it("指摘が無ければ失敗を終了コードとログ付きで報告する", () => {
    expect(run("").status).toBe(0);
    const body = JSON.parse(readFileSync(path.join(dir, "body"), "utf8"));
    expect(body).toMatchObject({ jobId: "job-1", host: "host", status: "failed", exitCode: 1 });
    expect(body.message).toContain("Credit balance is too low");
  });

  it("指摘が投稿済みなら報告しない", () => {
    expect(run("123").status).toBe(0);
    expect(existsSync(path.join(dir, "body"))).toBe(false);
  });
});
