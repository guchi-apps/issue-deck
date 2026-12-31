// 手作業セッションの承認フック（#6678）。**「通してよい」と確かめられたとき以外は必ず拒否する**ことを固定する。
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), "manual-step-approval-hook.py");

let dir;
let server;
let requests;
let respond;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "manual-step-approval-"));
  requests = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const entry = { method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null };
      requests.push(entry);
      const [status, payload] = respond(entry);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeConfig(`http://127.0.0.1:${server.address().port}`);
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const writeConfig = (baseUrl) =>
  writeFileSync(
    path.join(dir, "dispatch.env"),
    `APP_BASE_URL="${baseUrl}"\nDISPATCH_SECRET=dummy\nDISPATCH_HOST_NAME=samplehost\nMANUAL_STEP_VPS_SSH_TARGET=deploy@vps.example\n`,
  );

function run({ stdin, env = {}, onStart } = {}) {
  return new Promise((resolve) => {
    const child = spawn("python3", [hook, "12", "example/sample", "/work", "/tmp/sample-12"], {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        ISSUE_DECK_DISPATCH_ENV: path.join(dir, "dispatch.env"),
        ISSUE_DECK_APPROVAL_POLL_SECONDS: "0.02",
        ISSUE_DECK_APPROVAL_CONTACT_SECONDS: "0.1",
        ISSUE_DECK_APPROVAL_LOST_SECONDS: "0.1",
        ...env,
      },
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => {
      const output = out ? JSON.parse(out).hookSpecificOutput : null;
      resolve({ code, decision: output?.permissionDecision ?? "none", reason: output?.permissionDecisionReason });
    });
    child.stdin.end(stdin ?? JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm x" }, cwd: "/work" }));
    onStart?.(child);
  });
}

const waitThen = (status) => (entry) =>
  entry.url.includes("/decision?") ? [200, { status }] : [200, { decision: "wait", id: "abc123" }];

describe("manual-step-approval-hook.py", () => {
  it("安全と判定されたら何も返さず、通常の許可判定に任せる", async () => {
    respond = () => [200, { decision: "pass" }];
    expect(await run()).toMatchObject({ code: 0, decision: "none" });
    expect(requests[0]).toMatchObject({
      auth: "Bearer dummy",
      body: {
        repository: "example/sample", issue: 12, hostName: "samplehost", tool: "Bash", input: { command: "rm x" },
        cwd: "/work", sessionDir: "/work", tmpDir: "/tmp/sample-12", vpsTarget: "deploy@vps.example",
      },
    });
  });

  it("セッションの識別子を送る（#6760）", async () => {
    respond = () => [200, { decision: "pass" }];
    await run({ stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" }, cwd: "/work", session_id: "s-1" }) });
    expect(requests[0].body.sessionId).toBe("s-1");
  });

  it("画面で許可されるまで待ち、その1回だけ許可する", async () => {
    let polls = 0;
    respond = (entry) =>
      entry.url.includes("/decision?")
        ? [200, { status: ++polls < 3 ? "WAITING" : "APPROVED" }]
        : [200, { decision: "wait", id: "abc123" }];
    expect(await run()).toMatchObject({ code: 0, decision: "allow" });
    expect(polls).toBe(3);
  });

  it.each(["REJECTED", "EXPIRED", "GONE"])("%sなら拒否する", async (status) => {
    respond = waitThen(status);
    expect(await run()).toMatchObject({ code: 0, decision: "deny" });
  });

  it("差し戻しの理由をそのまま返す", async () => {
    respond = () => [200, { decision: "deny", reason: "分けてください" }];
    expect(await run()).toMatchObject({ decision: "deny", reason: "分けてください" });
  });

  it.each([
    ["認証エラー", [401, {}]],
    ["サーバーエラー", [500, {}]],
    ["JSONではない", [200, "<html>"]],
    ["オブジェクトではない", [200, []]],
    ["知らない結論", [200, { decision: "allow" }]],
    ["idが無い", [200, { decision: "wait" }]],
  ])("応答が%sなら拒否する", async (_name, response) => {
    respond = () => response;
    expect(await run()).toMatchObject({ code: 0, decision: "deny" });
  });

  it("届かない・設定が無い・入力が読めないときも拒否する", async () => {
    respond = () => [200, { decision: "pass" }];
    expect(await run({ stdin: "{" })).toMatchObject({ code: 0, decision: "deny" });
    writeConfig("http://127.0.0.1:1");
    expect(await run()).toMatchObject({ code: 0, decision: "deny" });
    expect(await run({ env: { ISSUE_DECK_DISPATCH_ENV: "/nonexistent" } })).toMatchObject({ decision: "deny" });
  });

  it("待っている間に届かなくなったら拒否し、待ちを取り下げる", async () => {
    respond = (entry) =>
      entry.method === "GET" ? [502, {}] : [200, { decision: "wait", id: "abc123" }];
    expect(await run()).toMatchObject({ decision: "deny" });
    expect(requests.at(-1)).toMatchObject({ method: "POST", body: { id: "abc123" } });
  });

  it("待ち時間を過ぎたら拒否する", async () => {
    respond = waitThen("WAITING");
    expect(await run({ env: { ISSUE_DECK_APPROVAL_WAIT_SECONDS: "1" } })).toMatchObject({ decision: "deny" });
  });

  it("中断されたら拒否し、待ちを取り下げる", async () => {
    let child;
    respond = (entry) => {
      if (entry.method === "GET") child.kill("SIGTERM");
      return waitThen("WAITING")(entry);
    };
    expect(await run({ onStart: (started) => (child = started) })).toMatchObject({ decision: "deny" });
    expect(requests.at(-1)).toMatchObject({ method: "POST", body: { id: "abc123" } });
  });

  it("起動できないときは`|| exit 2`で終了コード2になる", () => {
    const result = spawnSync("sh", ["-c", "python3 /nonexistent.py || exit 2"]);
    expect(result.status).toBe(2);
  });
});
