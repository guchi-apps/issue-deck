/**
 * 立ち上げで置く、自動マージ判定と修復系のcaller（#6578）。
 *
 * **写しは作らず、配布用の雛形`.github/templates/callers/`を`main`から読んで置く。** 画面の
 * 「不足しているワークフローを配る」と同じ雛形を使うので、直す場所が1つで済む。差し込む値は
 * 配布スクリプト（`.github/scripts/propagate-repair-workflows.sh`）と同じ意味にする。
 *
 * このファイルは純粋関数だけにする。
 */

import { newAppProfile, type NewAppSpec } from "@/lib/new-app/spec";
import { SCAFFOLD_CI_WORKFLOW_NAME, SCAFFOLD_NODE_VERSION } from "@/lib/new-app/scaffold-workflows";

const TEMPLATE_DIRECTORY = ".github/templates/callers";

/** 雛形の`deploy.yml`の`name:`。`deploy-retry.yml`がこの名前で購読する */
export const SCAFFOLD_DEPLOY_WORKFLOW_NAME = "Deploy to Production";

/** develop向けPRの自動マージ判定のcaller */
export const REVIEW_DEVELOP_CALLER_PATH = ".github/workflows/claude-review-develop.yml";

/**
 * 立ち上げ時点で`deploy.yml`と`ci.yml`が揃う構成か。FastAPI・静的サイトは初期化Issueが作るので、
 * `deploy.yml`が要るcallerは置かず、あとから画面で配る。
 */
export function scaffoldsCiAndDeploy(spec: NewAppSpec): boolean {
  return spec.target === "cloudflare" || spec.kind === "next" || spec.kind === "next-db";
}

/** 置くcallerのファイル名。順序は画面の配布一覧（`REPAIR_WORKFLOW_SPECS`）に揃える */
export function scaffoldCallerFiles(spec: NewAppSpec): string[] {
  return [
    "claude-conflict-resolve.yml",
    "claude-ci-fix.yml",
    ...(scaffoldsCiAndDeploy(spec) ? ["claude-pr-repair.yml"] : []),
    "claude-review-develop.yml",
    "claude-review-fix.yml",
    ...(scaffoldsCiAndDeploy(spec) ? ["deploy-retry.yml"] : []),
  ];
}

/** 修復系callerの`with:`へ差し込む行（インデントは雛形に合わせて6桁） */
function withInputs(spec: NewAppSpec): string[] {
  if (!scaffoldsCiAndDeploy(spec)) return ["      runtime-setup: minimal"];
  const runtime = spec.target !== "cloudflare" && newAppProfile(spec).usesDatabase ? "node-db" : "node";
  return [
    `      runtime-setup: ${runtime}`,
    `      package-manager: ${spec.target === "cloudflare" ? "npm" : "pnpm"}`,
    `      node-version: "${SCAFFOLD_NODE_VERSION}"`,
  ];
}

export type ScaffoldCallerCopy = {
  source: string;
  path: string;
  transform: (content: string) => string;
};

/**
 * 雛形からcallerを作る定義。置換し損ないが残った場合は`transform`が例外を投げ、
 * 呼び出し側が警告にする（壊れたYAMLは置いた瞬間からpushのたびに失敗する。#2330）。
 */
export function scaffoldCallerCopies(spec: NewAppSpec, workflowTag: string): ScaffoldCallerCopy[] {
  return scaffoldCallerFiles(spec).map((file) => ({
    source: `${TEMPLATE_DIRECTORY}/${file}`,
    path: `.github/workflows/${file}`,
    transform: (content: string) => {
      const rendered = content
        .replace(/^__WITH_INPUTS__$/m, () => withInputs(spec).join("\n"))
        .replaceAll("__TAG__", workflowTag)
        .replaceAll("__CI_WORKFLOW__", SCAFFOLD_CI_WORKFLOW_NAME)
        .replaceAll("__DEPLOY_WORKFLOW__", SCAFFOLD_DEPLOY_WORKFLOW_NAME)
        .replaceAll("__APP_NAME__", spec.repositoryName);
      if (rendered.includes("\r") || /__[A-Z0-9_]+__/.test(rendered)) {
        throw new Error("未展開のプレースホルダが残っています");
      }
      return rendered;
    },
  }));
}
