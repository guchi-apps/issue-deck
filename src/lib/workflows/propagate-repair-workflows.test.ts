import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// 不足しているcallerの生成は `.github/scripts/propagate-repair-workflows.sh` が
// 雛形（`.github/templates/callers/`）の置換で行う（#1948・#1475）。GitHub API を伴う部分
// （clone・PR作成・リポジトリ設定）は切り離せないため、**置換のロジックだけ**を同じコマンド列で
// 再現して確認する。
//
// ここを間違えると、他リポジトリへ**動かないワークフロー**を配ることになる。特に
// `with:` に写す入力は、再利用ワークフローが宣言していない名前を混ぜるとワークフローの
// 読み込み自体が失敗するため、写す範囲を固定しておく。
const SCRIPT = join(process.cwd(), ".github", "scripts", "propagate-repair-workflows.sh");
const TEMPLATE_DIR = join(process.cwd(), ".github", "templates", "callers");

const TEMPLATES = [
  "claude-ci-fix.yml",
  "claude-conflict-resolve.yml",
  "claude-pr-repair.yml",
  "claude-review-develop.yml",
  "claude-review-fix.yml",
  "release-flow-version.yml",
] as const;

/** 参照元。実際の caller（guchi-apps/aide）と同じ形にしてある */
const DISPATCH = `name: Claude Issue Dispatch

on:
  issues:
    types: [labeled]

jobs:
  dispatch:
    uses: guchi-apps/issue-deck/.github/workflows/reusable-issue-dispatch.yml@workflows/v23
    with:
      runtime-setup: node
      package-manager: npm
      # database-name は runtime-setup: node では使われないため指定しない。
      database-name: app_ci
      node-version: "24"
      prompts-ref: workflows/v23
    secrets: inherit
`;

let workspace: string | null = null;

/**
 * スクリプト本体から `validate_generated` の定義を取り出す。
 *
 * **写経しない。** ここへ条件をコピーすると、スクリプト側だけ直したときにテストが
 * 通り続けてしまう（画面側の`brokenRepairWorkflows`と条件を揃える必要がある関門なので、
 * 実物を動かして確かめる）。
 */
function validateGeneratedFunction(): string {
  const script = readFileSync(SCRIPT, "utf8");
  const found = /^validate_generated\(\) \{\n[\s\S]*?\n\}$/m.exec(script);
  if (!found) throw new Error("validate_generated がスクリプトに見つかりません");
  return found[0];
}

afterEach(() => {
  if (workspace) rmSync(workspace, { recursive: true, force: true });
  workspace = null;
});

/**
 * スクリプト本体から生成部分だけを取り出して実行する。
 * 参照元から写す行の抽出（grep）→ 雛形への差し込み（awk）→ プレースホルダ置換（sed）。
 */
/** スクリプト本体から `insert_block` の定義を取り出す（`validate_generated`と同じく写経しない） */
function insertBlockFunction(): string {
  const script = readFileSync(SCRIPT, "utf8");
  const found = /^insert_block\(\) \{\n[\s\S]*?\n\}$/m.exec(script);
  if (!found) throw new Error("insert_block がスクリプトに見つかりません");
  return found[0];
}

function render(template: string, dispatch: string, ciWorkflow = "CI", versionInputs = ""): string {
  workspace = mkdtempSync(join(tmpdir(), "callers-"));
  const dispatchPath = join(workspace, "claude-issue-dispatch.yml");
  const withPath = join(workspace, "with-inputs.txt");
  const versionPath = join(workspace, "version-inputs.txt");
  const stagePath = join(workspace, "stage.yml");
  const outPath = join(workspace, template);
  writeFileSync(dispatchPath, dispatch);
  writeFileSync(versionPath, versionInputs);

  execFileSync(
    "bash",
    [
      "-c",
      `set -uo pipefail
${insertBlockFunction()}
TAG="$(grep -oE '^\\s*uses:.*@workflows/v[0-9]+' "${dispatchPath}" | grep -oE 'workflows/v[0-9]+' | head -1)"
grep -E "^      (runtime-setup|package-manager|node-version):" "${dispatchPath}" > "${withPath}"
insert_block '__WITH_INPUTS__' "${withPath}" "${join(TEMPLATE_DIR, template)}" > "${stagePath}"
insert_block '__VERSION_INPUTS__' "${versionPath}" "${stagePath}" \
  | sed -e "s|__TAG__|$TAG|g" -e "s|__CI_WORKFLOW__|${ciWorkflow}|g" > "${outPath}"`,
    ],
    { encoding: "utf8" },
  );

  return readFileSync(outPath, "utf8");
}

describe("propagate-repair-workflows.sh", () => {
  it("スクリプトの構文が正しい", () => {
    expect(() => execFileSync("bash", ["-n", SCRIPT])).not.toThrow();
  });

  it("雛形は配布対象のファイルぶんある", () => {
    for (const name of TEMPLATES) {
      expect(() => readFileSync(join(TEMPLATE_DIR, name), "utf8"), name).not.toThrow();
    }
  });

  it("生成結果の検証がCRと未展開のプレースホルダを弾く", () => {
    // **配る前に落とすための関門**（#2330）。CRLFのリポジトリのCIワークフロー名（`name: CI\r`）を
    // 差し込んだcallerはYAMLが閉じず、GitHubが読めないまま配られていた。スクリプト本体から
    // 関数を取り出して、実物の判定をそのまま動かす
    const validate = validateGeneratedFunction();
    const dir = mkdtempSync(join(tmpdir(), "validate-"));
    workspace = dir;

    const check = (name: string, body: string) => {
      const path = join(dir, name);
      writeFileSync(path, body);
      try {
        execFileSync("bash", ["-c", `${validate}\nvalidate_generated "${path}"`]);
        return true;
      } catch {
        return false;
      }
    };

    expect(check("ok.yml", 'workflows:\n  - "CI"\n')).toBe(true);
    expect(check("cr.yml", 'workflows:\n  - "CI\r"\n')).toBe(false);
    expect(check("placeholder.yml", "uses: x.yml@__TAG__\n")).toBe(false);
  });

  it("既にあるcallerでも壊れていれば作り直す", () => {
    // 無条件にスキップしていたため、読めないYAMLのまま配られたcallerを直す経路が
    // どこにも無かった（#2330）
    const script = readFileSync(SCRIPT, "utf8");

    expect(script).toContain("REBUILD=true");
    expect(script).toContain('if validate_generated "$TARGET"; then');
  });

  it("配布できるファイル名の許可リストが雛形と一致している", () => {
    // ここがずれると、画面から配ろうとしたファイルが黙ってスキップされる
    const script = readFileSync(SCRIPT, "utf8");
    for (const name of TEMPLATES) {
      expect(script, name).toContain(name);
    }
  });
});

/** `reusable-*.yml` が `workflow_call` で宣言している入力名 */
function declaredInputs(reusableFile: string): string[] {
  const source = readFileSync(join(process.cwd(), ".github", "workflows", reusableFile), "utf8");
  const inputs = /^ {4}inputs:\n((?: {6}\S.*\n|\n| {8}.*\n| {10}.*\n)*)/m.exec(source);
  if (!inputs) return [];
  return [...(inputs[1] as string).matchAll(/^ {6}([a-z][a-z0-9-]*):/gm)].map((m) => m[1] as string);
}

/** 生成された caller が `with:` で渡している入力名 */
function passedInputs(body: string): string[] {
  const withBlock = /^ {4}with:\n((?: {6}.*\n|\n| {8}.*\n)*)/m.exec(body);
  if (!withBlock) return [];
  return [...(withBlock[1] as string).matchAll(/^ {6}([a-z][a-z0-9-]*):/gm)].map((m) => m[1] as string);
}

describe("callerの生成", () => {
  it("渡す入力は、呼ぶ先の再利用ワークフローが宣言しているものだけ", () => {
    // **宣言されていない入力を渡すとワークフローの読み込み自体が失敗する。**
    // ジョブが1つも作られず、`gh run view`も「workflow file issue」としか出さない（#1181）。
    // 雛形ごとに呼ぶ先が違い、写す入力の要否も違う（#1475）ため、実物と突き合わせる
    for (const name of TEMPLATES) {
      const body = render(name, DISPATCH);
      const reusable = /uses:.*\/(reusable-[a-z-]+\.yml)@/.exec(body)?.[1];
      expect(reusable, name).toBeTruthy();

      const declared = declaredInputs(reusable as string);
      expect(declared.length, reusable).toBeGreaterThan(0);
      for (const passed of passedInputs(body)) {
        expect(declared, `${name} -> ${reusable}: ${passed}`).toContain(passed);
      }
    }
  });

  it("uses と prompts-ref が参照元と同じタグになる", () => {
    // **片方だけずれると、新しいワークフローで古いプロンプトが使われる**
    const body = render("claude-ci-fix.yml", DISPATCH);

    expect(body).toContain("reusable-claude-ci-fix.yml@workflows/v23");
    expect(body).toContain("prompts-ref: workflows/v23");
  });

  it("参照元の with: を写す", () => {
    const body = render("claude-conflict-resolve.yml", DISPATCH);

    expect(body).toContain("      runtime-setup: node");
    expect(body).toContain("      package-manager: npm");
    expect(body).toContain('      node-version: "24"');
  });

  it("再利用ワークフローが宣言していない入力は写さない", () => {
    // 宣言されていない入力を渡すと、ワークフローの読み込み自体が失敗する
    const body = render("claude-ci-fix.yml", DISPATCH);

    expect(body).not.toContain("database-name");
  });

  it("CIワークフローの名前を workflow_run の購読先へ差し込む", () => {
    // 名前で購読するため、`CI`固定にすると名前が違うリポジトリでは黙って発火しない
    const body = render("claude-conflict-resolve.yml", DISPATCH, "Tests");

    expect(body).toContain('      - "Tests"');
    expect(body).not.toContain("__CI_WORKFLOW__");
  });

  it("生成後にプレースホルダが残らない", () => {
    for (const name of TEMPLATES) {
      const body = render(name, DISPATCH);
      expect(body, name).not.toContain("__");
    }
  });

  it("claude-review-develop.yml には with: を写さない", () => {
    // reusable-claude-review-develop.yml は runtime-setup 等を宣言していない。
    // 渡すとワークフローの読み込み自体が失敗する（#1475）
    const body = render("claude-review-develop.yml", DISPATCH);

    expect(body).not.toContain("runtime-setup");
    expect(body).not.toContain("package-manager");
    expect(body).not.toContain("node-version");
    expect(body).toContain("reusable-claude-review-develop.yml@workflows/v23");
    expect(body).toContain("prompts-ref: workflows/v23");
  });

  it("claude-review-develop.yml は内蔵パターンで拾えないリスクパスだけを渡す", () => {
    // 内蔵（.github/workflows/** ・.env* ・**/auth/** など）は書かない。
    // `.env.tpl` は内蔵の `(^|/)\.env` に当たらないため、ここで補う
    const body = render("claude-review-develop.yml", DISPATCH);

    expect(body).toContain("risk-paths:");
    expect(body).toContain("\\.env\\.tpl$");
    expect(body).toContain("secrets-manifest");
    expect(body).not.toContain("^\\.github/workflows/");
  });

  it("ルート以外の依存ファイルをリスクパスで補う", () => {
    // `dependency-check`はルートの`package.json`しか見ない。signalyは`backend/requirements.txt`
    // だけ、myroomはルートが空スタブで実体が`frontend/package.json`のため、
    // 補わないと依存の更新が一度もリスク判定されないまま自動マージされる（#1475）
    const body = render("claude-review-develop.yml", DISPATCH);
    const riskPaths = /^ {6}risk-paths: \|\n((?: {8}.*\n)+)/m.exec(body)?.[1] ?? "";
    const patterns = riskPaths
      .trim()
      .split("\n")
      .map((line) => line.trim().split(" :: ")[0] as string);

    const matches = (path: string) =>
      patterns.some((pattern) => new RegExp(pattern).test(path));

    expect(matches("backend/requirements.txt")).toBe(true);
    expect(matches("frontend/package.json")).toBe(true);
    expect(matches("deployment/nginx.conf")).toBe(true);
    // ルートの`package.json`は`dependency-check`の担当なので、ここでは拾わない
    expect(matches("package.json")).toBe(false);
    // 普通の実装PRを巻き込まない
    expect(matches("src/app/page.tsx")).toBe(false);
  });

  it("release-flow-version.yml へ版の設定を差し込む（#5919）", () => {
    const versionInputs = "      version-file: version.json\n";
    const body = render("release-flow-version.yml", DISPATCH, "CI", versionInputs);

    expect(body).toContain("reusable-release-flow-version.yml@workflows/v23");
    expect(body).toContain("      version-file: version.json\n");
    expect(body).not.toContain("__");
  });

  it("差し込む版の設定が無くても雛形を壊さない（#5919）", () => {
    // 以前の差し込み（awk 'FNR == NR …'）は、中身が空だと雛形を飲み込んで空ファイルを出していた
    const body = render("release-flow-version.yml", DISPATCH);

    expect(body).toContain("run-name: release-flow-version ${{ inputs.branch }} ${{ inputs.expected_sha }}");
    expect(body).toContain("      bump-kind: ${{ inputs.bump_kind }}\n    secrets: inherit");
    expect(body).not.toContain("__");
  });

  it("版上げcallerの参照タグは、旧Issue callerを除くcallerの最大の版を使う（#5938）", () => {
    // 旧Issue callerはタグ配布の対象外で古いまま残る。参照元の先頭なので、そのまま使うと
    // タグを配ったあとも本体の無い版を指し続ける
    const found = /^version_caller_tag\(\) \{\n[\s\S]*?\n\}$/m.exec(readFileSync(SCRIPT, "utf8"));
    expect(found).toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), "version-tag-"));
    workspace = dir;
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    const write = (name: string, reusable: string, tag: string) =>
      writeFileSync(
        join(dir, ".github", "workflows", name),
        `jobs:\n  a:\n    uses: guchi-apps/issue-deck/.github/workflows/${reusable}@workflows/${tag}\r\n`,
      );
    const run = () =>
      execFileSync("bash", ["-c", `set -uo pipefail\n${found?.[0]}\nversion_caller_tag`], { cwd: dir, encoding: "utf8" }).trim();

    write("claude-issue-dispatch.yml", "reusable-issue-dispatch.yml", "v99");
    expect(run()).toBe("");

    write("claude-ci-fix.yml", "reusable-claude-ci-fix.yml", "v9");
    write("issue-labels.yml", "reusable-issue-labels.yml", "v58");
    expect(run()).toBe("58");
  });

  it("pr-repair は workflow_dispatch の入力を再利用ワークフローへ渡す", () => {
    // 再利用ワークフロー内の inputs は workflow_call のものを指すため、明示的に渡す必要がある
    const body = render("claude-pr-repair.yml", DISPATCH);

    expect(body).toContain("pr-number: ${{ inputs.pr_number }}");
    expect(body).toContain("mode: ${{ inputs.mode }}");
  });
});

describe("existing_version_inputs", () => {
  const extract = (caller: string): string => {
    const found = /^existing_version_inputs\(\) \{\n[\s\S]*?\n\}$/m.exec(readFileSync(SCRIPT, "utf8"));
    if (!found) throw new Error("existing_version_inputs がスクリプトに見つかりません");
    workspace = mkdtempSync(join(tmpdir(), "version-inputs-"));
    const path = join(workspace, "release-flow-version.yml");
    writeFileSync(path, caller);
    return execFileSync("bash", ["-c", `${found[0]}\nexisting_version_inputs "${path}"`], { encoding: "utf8" });
  };

  it("壊れたcallerから版の設定だけを複数行の値ごと取り出す", () => {
    const caller = [
      "    with:",
      "      branch: ${{ inputs.branch }}",
      "      version-file: frontend/package.json",
      "      bump-command: |",
      "        npm version --prefix frontend \"$NEW_VERSION\"",
      "      version-query: __QUERY__",
      "    secrets: inherit",
      "",
    ].join("\r\n");

    expect(extract(caller)).toBe(
      '      version-file: frontend/package.json\n      bump-command: |\n        npm version --prefix frontend "$NEW_VERSION"\n',
    );
  });
});
