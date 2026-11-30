import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { checkSync, extractJobs } from "./check-ci-definition-sync.mjs";
import { expandChecks } from "./run-required-checks.mjs";

const manifest = {
  schemaVersion: 1,
  groups: { "lint-and-build": { checks: [{ id: "lint", run: "pnpm lint" }] } },
};
const ciYaml = `name: CI
jobs:
  lint-and-build:
    steps:
      - run: node scripts/ci/run-required-checks.mjs --group lint-and-build
  notify:
    steps:
      - run: echo hi
`;

describe("check-ci-definition-sync", () => {
  it("ジョブを取り出す", () => {
    expect([...extractJobs(ciYaml).keys()]).toEqual(["lint-and-build", "notify"]);
  });

  it("一致していればエラーなし", () => {
    expect(checkSync({ manifest, ciYaml, exists: () => true })).toEqual([]);
  });

  it("定義の外に検査ジョブを足すと落ちる", () => {
    const yaml = `${ciYaml}  extra-check:\n    steps:\n      - run: pnpm x\n`;
    expect(checkSync({ manifest, ciYaml: yaml, exists: () => true }).join()).toContain("extra-check");
  });

  it("ジョブがランナーを呼ばないと落ちる", () => {
    const yaml = ciYaml.replace("--group lint-and-build", "--group other");
    expect(checkSync({ manifest, ciYaml: yaml, exists: () => true }).length).toBe(1);
  });

  it("参照先のスクリプトが無いと落ちる", () => {
    const m = { schemaVersion: 1, groups: { "lint-and-build": { checks: [{ id: "x", run: "scripts/missing.sh" }] } } };
    expect(checkSync({ manifest: m, ciYaml, exists: () => false }).join()).toContain("scripts/missing.sh");
  });
});

describe("まとめ役と分割実行（#5786）", () => {
  // 実物のci.ymlと定義を読み、壊し方ごとに検出できることを確かめる
  const real = JSON.parse(readFileSync("ci/required-checks.json", "utf8"));
  const yaml = readFileSync(".github/workflows/ci.yml", "utf8");
  const errorsOf = (ciYaml) => checkSync({ manifest: real, ciYaml, exists: () => true }).join("\n");

  it("実物は一致している", () => {
    expect(errorsOf(yaml)).toBe("");
  });

  it.each([
    ["needsから検査が抜ける", "needs: [lint, typecheck, unit-tests, build]\n    if", "needs: [lint, typecheck, build]\n    if", "needs は"],
    ["always()が無い", "build]\n    if: always()\n", "build]\n", "if: always()"],
    ["結果を確かめない", "toJSON(needs)", "github.sha", "確かめていません"],
    ["分割が連番でない", "shard: [1, 2, 3]", "shard: [1, 3]", "連番"],
    ["分母を直書きする", "${{ strategy.job-total }}", "4", "job-total"],
  ])("%sと落ちる", (_name, from, to, message) => {
    expect(yaml).toContain(from);
    expect(errorsOf(yaml.replace(from, to))).toContain(message);
  });
});

describe("run-required-checks expandChecks", () => {
  it("存在しないグループ・空のグループは例外（0件で通さない）", () => {
    expect(() => expandChecks(manifest, ["nope"])).toThrow();
    expect(() => expandChecks({ schemaVersion: 1, groups: { a: { checks: [] } } }, null)).toThrow();
    expect(expandChecks(manifest, null)).toHaveLength(1);
  });
});
