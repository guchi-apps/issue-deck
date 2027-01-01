import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = resolve("scripts/agent-own-branch.sh");
let dir;
let env;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "issue-deck-own-branch-"));
  writeFileSync(join(dir, "gh"), '#!/bin/bash\necho "$*" > "$HOME/gh-args"\n', { mode: 0o755 });
  env = { ...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}` };
  execFileSync("git", ["init", "-q", "-b", "issue-12", dir]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args) => spawnSync("bash", [script, ...args], { cwd: dir, env, encoding: "utf8" });

describe("agent-own-branch.sh", () => {
  it("11.localの解除はブランチ名の番号だけを対象にする", () => {
    expect(run("unlabel").status).toBe(0);
    expect(readFileSync(join(dir, "gh-args"), "utf8").trim()).toBe("issue edit 12 --remove-label 11.local");
  });

  it("余分な引数と未知の操作は断る", () => {
    expect(run("push", "--force").status).toBe(1);
    expect(run("unlabel", "13").status).toBe(1);
    expect(run("merge").status).toBe(1);
  });

  it("担当ブランチ以外では何もしない", () => {
    execFileSync("git", ["-C", dir, "checkout", "-q", "-b", "develop"]);
    expect(run("push").status).toBe(1);
  });
});
