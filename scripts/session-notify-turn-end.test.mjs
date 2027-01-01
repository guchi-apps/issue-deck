// 返事の終了時に、人に頼める先が無ければ1回だけ差し戻す経路（#6809）の境界を固定する。
//
// issue-deckの代わりに返すだけのHTTPサーバーを置き、`Stop`のJSONを流し込んで標準出力を見る。

import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts/session-notify.sh");

let server;
let workDir;
let needsAsk;
let payloads;

beforeEach(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), "session-notify-turn-end-"));
  needsAsk = true;
  payloads = [];
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      if (request.url === "/api/dispatch/sessions/turn-end") payloads.push(JSON.parse(body));
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ needsAsk }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeFileSync(
    path.join(workDir, "dispatch.env"),
    `APP_BASE_URL=http://127.0.0.1:${server.address().port}\nDISPATCH_SECRET=test-secret\n`,
  );
  writeFileSync(path.join(workDir, "notify.env"), "");
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(workDir, { recursive: true, force: true });
});

function runStop(hook = {}, env = {}) {
  const child = execFile("bash", [script, "6809", "issue-deck", "guchi-apps/issue-deck"], {
    encoding: "utf8",
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: workDir,
      TMUX: "",
      SESSION_NOTIFY_TMUX_SESSION: "issue-deck-issue-6809",
      ISSUE_DECK_SESSION_STATE_DIR: path.join(workDir, "state"),
      ISSUE_DECK_DISPATCH_ENV: path.join(workDir, "dispatch.env"),
      ISSUE_DECK_NOTIFY_ENV: path.join(workDir, "notify.env"),
      ISSUE_DECK_AGENT: "claude",
      ISSUE_DECK_SESSION_KIND: "implementation",
      ...env,
    },
  });
  const done = new Promise((resolve, reject) => {
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("error", reject);
    child.on("close", () => resolve(stdout.trim()));
  });
  child.stdin.end(
    JSON.stringify({
      hook_event_name: "Stop",
      last_assistant_message: "ラベルを外してください。",
      transcript_path: "",
      ...hook,
    }),
  );
  return done;
}

describe("返事の終了時の差し戻し", () => {
  it("頼める先が無ければ1回だけ差し戻し、2回目は差し戻さない", async () => {
    const first = JSON.parse(await runStop());
    expect(first.decision).toBe("block");
    expect(first.reason).toContain("AskUserQuestion");

    expect(await runStop()).toBe("");
    expect(payloads[0]).toMatchObject({
      issue: 6809,
      tmuxSessionName: "issue-deck-issue-6809",
      lastMessage: "ラベルを外してください。",
      busy: false,
    });
  });

  it("差し戻しで続けたターン（stop_hook_active）は差し戻さない", async () => {
    expect(await runStop({ stop_hook_active: true })).toBe("");
  });

  it("頼める先があると確かめられたら、次に無くなったときはまた差し戻せる", async () => {
    expect(await runStop()).not.toBe("");
    needsAsk = false;
    expect(await runStop()).toBe("");
    needsAsk = true;
    expect(await runStop()).not.toBe("");
  });

  it("裏の処理が残っていることを伝える", async () => {
    needsAsk = false;
    await runStop({ background_tasks: [{ id: "a" }] });
    expect(payloads[0].busy).toBe(true);
  });

  it("Codexには質問コマンドを案内し、Geminiは差し戻さない", async () => {
    expect(JSON.parse(await runStop({}, { ISSUE_DECK_AGENT: "codex" })).reason).toContain(
      "submit-question.sh",
    );
    expect(
      await runStop({}, { ISSUE_DECK_AGENT: "gemini", SESSION_NOTIFY_TMUX_SESSION: "other" }),
    ).toBe("");
  });

  it("手作業セッションは問い合わせない", async () => {
    expect(await runStop({}, { ISSUE_DECK_SESSION_KIND: "manual-step" })).toBe("");
    expect(payloads).toHaveLength(0);
  });
});
