// 種別を足したのに扱いを書き忘れたとき、黙ってClaude Code（やCodex）へ落ちないことを固定する
// （#5728）。`unknown-agent`は「まだ扱いを書いていない3種類目」の代わり。

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const lib = (name) => JSON.stringify(path.join(scriptsDir, "lib", name));
const poller = JSON.stringify(path.join(scriptsDir, "subpc-dispatch-poller.sh"));
const tempDir = mkdtempSync(path.join(os.tmpdir(), "agent-kind-unknown-"));

afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

function bash(script, env = {}) {
  const result = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, ISSUE_DECK_SESSION_STATE_DIR: tempDir, ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("agent-cli.sh", () => {
  it.each(["agent_cli_command_name", "agent_cli_display_name"])(
    "%sは知らない種別で何も出力せず失敗する",
    (fn) => {
      const result = bash(`source ${lib("agent-cli.sh")}\n${fn} unknown-agent`);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("対応していないエージェントです: unknown-agent");
    },
  );

  it("指定が無ければclaude", () => {
    expect(bash(`source ${lib("agent-cli.sh")}\nagent_cli_display_name ""`).stdout).toBe(
      "Claude Code",
    );
  });
});

describe("セッションの記述子に知らない種別があるとき", () => {
  const setup = `
source ${lib("session-state.sh")}
source ${lib("session-transcript.sh")}
session_state_write_descriptor repo-issue-1 /tmp o/repo 1 0 implementation unknown-agent
`;

  it("claudeへ読み替えずにそのまま返し、転記は引かない", () => {
    const result = bash(`${setup}
session_state_agent_kind repo-issue-1
session_transcript_path repo-issue-1 || echo " no-transcript"`);
    expect(result.stdout.trim()).toBe("unknown-agent no-transcript");
  });

  it("追加指示は送らない", () => {
    const result = bash(`${setup}
eval "$(sed -n '/^deliver_session_instruction() {/,/^}/p' ${poller})"
instruction_ready() { echo called-instruction-ready; }
deliver_codex_instruction() { echo called-codex; }
tmux() { echo called-tmux; }
deliver_session_instruction repo-issue-1 本文`);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("追加指示の送り方がありません: unknown-agent");
    expect(result.stdout).not.toContain("called-");
  });
});

describe("引き継ぎ要約", () => {
  it("読み方の分からない転記は失敗にする", () => {
    const transcript = path.join(tempDir, "t.jsonl");
    writeFileSync(transcript, '{"type":"user","message":{"content":"こんにちは"}}\n');
    const result = bash(
      `source ${lib("session-handoff.sh")}\nsession_handoff_extract_turns ${JSON.stringify(transcript)} unknown-agent`,
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });
});

describe("画面への登録", () => {
  it.each(["submit-plan.sh", "submit-question.sh"])("%sは登録する前に止まる", (script) => {
    const input = path.join(tempDir, "input.json");
    writeFileSync(input, "[]\n");
    expect(() =>
      execFileSync("bash", [path.join(scriptsDir, script), input], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ISSUE_DECK_AGENT: "unknown-agent" },
      }),
    ).toThrow(/対応していないエージェントです: unknown-agent/);
  });
});
