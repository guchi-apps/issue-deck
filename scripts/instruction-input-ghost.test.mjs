import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";

const source = readFileSync(new URL("./subpc-dispatch-poller.sh", import.meta.url), "utf8");
const fn = (name) => source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))[0];

/** `tmux capture-pane`を差し替えて、入力欄の行を読み取らせる */
function inputLine(pane) {
  const script = [
    "set -euo pipefail",
    "INSTRUCTION_PROMPT_MARK=$'❯'",
    'tmux() { printf "%s\\n" "$PANE"; }',
    fn("instruction_strip_ghost_text"),
    fn("instruction_input_line"),
    "instruction_input_line dummy",
  ].join("\n");
  return execFileSync("bash", ["-c", script], {
    env: { ...process.env, PANE: pane },
    encoding: "utf8",
  }).replace(/\n$/, "");
}

describe("instruction_input_line", () => {
  it("薄字の入力候補は入力とみなさない", () => {
    assert.equal(inputLine("\x1b[39m❯\u00a0\x1b[2m#1がマージされたので再開して\x1b[0m"), "❯\u00a0");
  });

  it("先頭がカーソル（反転）で描かれた入力候補も落とす", () => {
    assert.equal(inputLine("❯ \x1b[7mT\x1b[0m\x1b[2mry a command\x1b[0m"), "❯ ");
  });

  it("人が打った文字は残す", () => {
    assert.equal(inputLine("❯ 打ちかけの本文\x1b[7m \x1b[0m"), "❯ 打ちかけの本文 ");
  });

  it("色指定の引数を薄字と読み違えない", () => {
    assert.equal(
      inputLine("❯ \x1b[38;2;10;20;30mabc\x1b[38;5;2mdef\x1b[39m"),
      "❯ abcdef",
    );
  });
});
