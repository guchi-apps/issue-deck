// scripts/claude-credit-run.sh（#5932）。偽の`claude`をPATHに置き、キーの渡し方と切替を確かめる。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "claude-credit-run.sh");

let dir;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "claude-credit-"));
  mkdirSync(path.join(dir, "bin"));
  const fake = path.join(dir, "bin", "claude");
  writeFileSync(
    fake,
    `#!/usr/bin/env bash
input="$(cat)"
printf '%s|%s|%s\\n' "\${ANTHROPIC_API_KEY:-sub}" "$input" "$*" >>"${dir}/calls"
if [[ -n "\${ANTHROPIC_API_KEY:-}" && -n "\${FAKE_COST:-}" ]]; then
  printf '{"total_cost_usd":%s,"result":"Credit balance is too low"}\\n' "$FAKE_COST"; exit 1
fi
if [[ -n "\${ANTHROPIC_API_KEY:-}" && -n "\${FAKE_ERROR:-}" ]]; then echo "$FAKE_ERROR"; exit 1; fi
echo ok
`,
  );
  chmodSync(fake, 0o755);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(env = {}, args = []) {
  return spawnSync("bash", [SCRIPT, "-p", ...args], {
    input: "prompt",
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      HOME: dir,
      ISSUE_DECK_CLAUDE_CREDIT_ENV: path.join(dir, "key.env"),
      ISSUE_DECK_CLAUDE_CREDIT_STATE_DIR: path.join(dir, "state"),
      ...env,
    },
  });
}

const calls = () => readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
const setKey = () => writeFileSync(path.join(dir, "key.env"), "CLAUDE_CREDIT_API_KEY=sk-test\n");

describe("claude-credit-run.sh", () => {
  it("キーが無ければそのままclaudeを呼ぶ", () => {
    expect(run().stdout).toBe("ok\n");
    expect(calls()).toEqual(["sub|prompt|-p"]);
    expect(existsSync(path.join(dir, "state"))).toBe(false);
  });

  it("キーがあればクレジットで実行し、セッションIDを残す", () => {
    setKey();
    expect(run().stdout).toBe("ok\n");
    const id = readFileSync(path.join(dir, "state", "sessions"), "utf8").trim();
    expect(calls()).toEqual([`sk-test|prompt|--session-id ${id} -p`]);
  });

  it("残高切れは同じ入力でサブスク枠へ戻し、次からしばらくクレジットを使わない", () => {
    setKey();
    const result = run({ FAKE_ERROR: "Credit balance is too low" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ok\n");
    expect(calls()[1]).toBe("sub|prompt|-p");
    run();
    expect(calls()[2]).toBe("sub|prompt|-p");
  });

  it("再実行の条件が通らなければ、1回目の失敗を返す", () => {
    setKey();
    const result = run({ FAKE_ERROR: "Credit balance is too low", CLAUDE_CREDIT_BEFORE_RETRY: "false" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("Credit balance is too low\n");
    expect(calls()).toHaveLength(1);
  });

  it("やり直しの予算は1回目の費用を引き、費用をファイルへ残す", () => {
    setKey();
    const spent = path.join(dir, "spent");
    const result = run({ FAKE_COST: "1.5", CLAUDE_CREDIT_SPENT_FILE: spent }, ["--max-budget-usd", "10"]);
    expect(result.status).toBe(0);
    expect(calls()[1]).toBe("sub|prompt|-p --max-budget-usd 8.5000");
    expect(readFileSync(spent, "utf8")).toBe("1.5\n");
  });

  it("予算を使い切っていたら実行し直さない", () => {
    setKey();
    const result = run({ FAKE_COST: "10" }, ["--max-budget-usd", "10"]);
    expect(result.status).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  it("クレジットが原因でない失敗は実行し直さない", () => {
    setKey();
    expect(run({ FAKE_ERROR: "boom" }).status).toBe(1);
    expect(calls()).toHaveLength(1);
  });
});
