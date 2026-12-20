// mainの版を読めないとき（版ファイルが無い・キーが無い）に、版の計算・書き換えの前で止まること（#6424）。
// 3つのワークフローの判定部分を実物から切り出して、そのままbashで走らせる。

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(repoRoot, ".github/workflows", file), "utf8");

/** `from`の行から`to`の行の手前までを、インデントを外して取り出す */
function slice(file, from, to) {
  const yaml = read(file);
  const start = yaml.indexOf(from);
  const end = yaml.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`判定部分が見つかりません: ${file}`);
  return yaml.slice(start, end).split("\n").map((line) => line.slice(10)).join("\n");
}

const develop = "reusable-release-develop-to-main.yml";
const guards = {
  旧方式のbump: {
    script: slice(develop, "          SEMVER=", '          echo "need_bump='),
    env: { NEED_BUMP: "true", NEED_MAIN_PR: "false" },
  },
  公開準備: {
    script: slice(develop, '          if [ "$ALREADY_BUMPED" != "true" ]', "          {\n"),
    env: { ALREADY_BUMPED: "false" },
  },
  新方式の版上げ: {
    script: slice("reusable-release-flow-version.yml", '          if ! [[ "$MAIN_VERSION"', '          echo "main_version='),
    env: {},
  },
};

function run(script, env) {
  const dir = mkdtempSync(path.join(tmpdir(), "release-main-version-"));
  try {
    return spawnSync("bash", ["-ec", script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, VERSION_FILE: "version.json", VERSION_QUERY: ".version", ...env },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.each(Object.entries(guards))("%s", (_name, { script, env }) => {
  it.each(["", "null", "1.2", "v1.2.3", "1.2.3-rc.1"])("mainの版が'%s'なら理由を出して失敗する", (version) => {
    const result = run(script, { ...env, MAIN_VERSION: version });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("::error::mainの版を読めません");
  });

  it("x.y.z形式なら続行する", () => {
    expect(run(script, { ...env, MAIN_VERSION: "1.2.3" }).status).toBe(0);
  });
});

describe("版を作らないrun", () => {
  const { script } = guards.旧方式のbump;

  it("バンプもPR作成もしないrunは、mainの版が無くても止めない", () => {
    expect(run(script, { NEED_BUMP: "false", NEED_MAIN_PR: "false", MAIN_VERSION: "" }).status).toBe(0);
  });

  it("初回リリースでmainに版ファイルが無くても、developの版があればリリースPRの作成は続ける", () => {
    const env = { NEED_BUMP: "false", NEED_MAIN_PR: "true", MAIN_VERSION: "", DEV_VERSION: "0.1.0" };
    expect(run(script, env).status).toBe(0);
  });

  it("developの版を読めなければ、リリースPRは作らない", () => {
    const env = { NEED_BUMP: "false", NEED_MAIN_PR: "true", MAIN_VERSION: "1.0.0", DEV_VERSION: "null" };
    expect(run(script, env).status).toBe(1);
  });
});
