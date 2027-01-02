/**
 * 入力欄の確認を、画面の読み取りからClaude Codeのmodへ置き換えた部分（#6846）。
 *
 * modが状態ファイルを書き（`claude-mods/input-state`）、pollerの`instruction_ready`が読む。
 * ファイルが一度も作られていないセッションは今までどおり画面を読む。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

import { register } from "./claude-mods/input-state/hooks/register";

const run = promisify(execFile);
const source = readFileSync(new URL("./subpc-dispatch-poller.sh", import.meta.url), "utf8");
const fn = (name) => source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))[0];

let dir;
let stateFile;
let timer;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "instruction-input-mod-"));
  stateFile = path.join(dir, "s.input");
  timer = undefined;
});

afterEach(() => {
  clearInterval(timer);
  rmSync(dir, { recursive: true, force: true });
});

/** modが書き続けている状態をまねる。書き途中を読ませないよう置き換える。 */
function keepWriting(status, box) {
  let sequence = 0;
  const write = () => {
    sequence += 1;
    writeFileSync(`${stateFile}.tmp`, `${sequence} 1 ${status} ${box}\n`);
    renameSync(`${stateFile}.tmp`, stateFile);
  };
  write();
  timer = setInterval(write, 50);
}

/** `instruction_ready`を実行し、返り値と理由を返す。画面は「空の入力欄」を返す偽の`tmux`。 */
async function ready({ event = "Stop", allowed = "Stop", pane = "❯ " } = {}) {
  const script = [
    "set -uo pipefail",
    "INSTRUCTION_PROMPT_MARK=$'❯'",
    'INSTRUCTION_BUSY_HINT="esc to interrupt"',
    "INSTRUCTION_STATUS_LINES=4",
    "INSTRUCTION_MOD_WAIT_ATTEMPTS=10",
    "INSTRUCTION_MOD_WAIT_INTERVAL=0.05",
    'session_state_read_event() { echo "1 $EVENT"; }',
    'session_state_input_file() { echo "$STATE_FILE"; }',
    'tmux() { printf "%s\\n" "$PANE"; }',
    fn("instruction_strip_ghost_text"),
    fn("instruction_input_line"),
    fn("instruction_ready_by_mod"),
    fn("instruction_ready"),
    'instruction_ready dummy "$ALLOWED"',
  ].join("\n");
  const env = { ...process.env, EVENT: event, ALLOWED: allowed, PANE: pane, STATE_FILE: stateFile };
  try {
    const { stdout } = await run("bash", ["-c", script], { env });
    return { code: 0, reason: stdout.trim() };
  } catch (error) {
    return { code: error.code, reason: error.stdout.trim() };
  }
}

describe("instruction_ready（modの状態ファイル）", () => {
  it("更新があり、idleで、入力欄が空なら送れる", async () => {
    keepWriting("idle", "empty");
    assert.deepEqual(await ready(), { code: 0, reason: "" });
  });

  it("画面に何が出ていても、modの状態で決める", async () => {
    keepWriting("idle", "empty");
    assert.equal((await ready({ pane: "❯ 打ちかけに見える表示" })).code, 0);
  });

  it("打ちかけがあれば3（退避に進んでよい唯一の返り値）", async () => {
    keepWriting("idle", "draft");
    const result = await ready();
    assert.equal(result.code, 3);
    assert.match(result.reason, /未送信の文字/);
  });

  it.each([
    ["waiting", /承認プロンプト/],
    ["busy", /処理中/],
    ["unknown", /確かめられない/],
  ])("%sなら入力欄が空でも送らない", async (status, message) => {
    keepWriting(status, "empty");
    const result = await ready();
    assert.equal(result.code, 1);
    assert.match(result.reason, message);
  });

  it("更新が止まったファイルがあれば、画面が空でも送らない", async () => {
    writeFileSync(stateFile, "5 1 idle empty\n");
    const result = await ready();
    assert.equal(result.code, 1);
    assert.match(result.reason, /更新が止まって/);
  });

  it("形の合わない中身は送らない", async () => {
    writeFileSync(stateFile, "");
    assert.equal((await ready()).code, 1);
  });

  it("フックの状態の確認は残る", async () => {
    keepWriting("idle", "empty");
    assert.equal((await ready({ event: "permission_prompt" })).code, 1);
    assert.equal((await ready({ event: "working" })).code, 1);
  });

  it("APIエラーからの自動再開（workingのまま残る）は、idleなら送れる", async () => {
    keepWriting("idle", "empty");
    assert.equal((await ready({ event: "working", allowed: "Stop|working" })).code, 0);
  });

  it("ファイルが一度も作られていなければ画面を読む", async () => {
    assert.equal((await ready()).code, 0);
    assert.equal((await ready({ pane: "❯ 打ちかけ" })).code, 3);
  });
});

describe("input-state mod", () => {
  /** modを偽の`$`で動かし、1周期ぶんの書き込みを返す。 */
  async function tick({ file, status, text }) {
    const written = [];
    let sessionStart;
    let period;
    register((event, hook) => {
      if (event === "session.start") sessionStart = hook;
    });
    const $ = {
      env: { get: async () => file },
      clock: { now: async () => 123, every: (_ms, callback) => (period = callback) },
      session: { info: async () => ({ state: status ? { status } : undefined }) },
      prompt: { read: async () => ({ text, cursor: 0 }) },
      fs: { write: async (...args) => written.push(args) },
    };
    await sessionStart($, {}, async () => ({}));
    period?.();
    if (period) await vi.waitFor(() => assert.equal(written.length, 1));
    return written;
  }

  it("状態と空かどうかだけを書き、入力欄の本文は書かない", async () => {
    const [[file, content]] = await tick({ file: "/x.input", status: "idle", text: "秘密のはず" });
    assert.equal(file, "/x.input");
    assert.equal(content, "1 123 idle draft\n");
  });

  it("状態が分からなければunknown", async () => {
    const [[, content]] = await tick({ file: "/x.input", status: undefined, text: "" });
    assert.equal(content, "1 123 unknown empty\n");
  });

  it("書き先が渡されていなければ何もしない", async () => {
    assert.deepEqual(await tick({ file: undefined, status: "idle", text: "" }), []);
  });
});
