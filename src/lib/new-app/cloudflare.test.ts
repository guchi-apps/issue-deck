import { describe, expect, it } from "vitest";

import { hasVersionCheck } from "@/lib/deploy-version-check";
import { parseNewAppSpec } from "@/lib/new-app/parse";
import {
  buildDeployCheckIssueBody,
  buildInitIssueBody,
  buildNewAppPlan,
  buildParentIssueBody,
  buildSubpcManualIssueBody,
  type NewAppIssueRefs,
} from "@/lib/new-app/plan";
import { buildScaffoldFiles, scaffoldPathList } from "@/lib/new-app/scaffold";
import {
  emptyNewAppSpec,
  publicUrlFor,
  validateNewAppSpec,
  type NewAppSpec,
} from "@/lib/new-app/spec";

const spec: NewAppSpec = {
  ...emptyNewAppSpec(),
  displayName: "クイズ大会",
  repositoryName: "quiz-night",
  target: "cloudflare",
};

const refs: NewAppIssueRefs = {
  parent: "guchi-apps/issue-deck#1",
  vps: null,
  subpc: "guchi-apps/issue-deck#2",
  init: "guchi-apps/quiz-night#1",
  localPortBase: 64000,
  portBandPullRequest: "guchi-apps/issue-deck#3",
};

const options = { workflowTag: "workflows/v59" };

function file(target: NewAppSpec, path: string): string {
  const found = buildScaffoldFiles(target, options).find((entry) => entry.path === path);
  if (!found) throw new Error(`${path} が雛形にありません`);
  return found.content;
}

describe("配置先がCloudflare Workersの立ち上げ（#6155）", () => {
  it("サブドメインやポートを入れなくても進め、公開URLはworkers.devになる", () => {
    expect(validateNewAppSpec(spec)).toEqual([]);
    expect(publicUrlFor(spec)).toBe("https://quiz-night.guchi-apps.workers.dev/");
  });

  it("画面に残っていたVPS向けの値はサーバーで落とす", () => {
    const parsed = parseNewAppSpec({
      ...spec,
      port: 3125,
      databaseName: "app_quiz_night",
      auth: "supabase-google",
    });
    expect(parsed).toMatchObject({ port: null, databaseName: null, auth: "none" });
    expect(parseNewAppSpec({ ...spec, target: "aws" })).toBeNull();
  });

  it("VPS向けの2件を作らない", () => {
    expect(buildNewAppPlan(spec).map((artifact) => artifact.kind)).toEqual([
      "repository",
      "port-band",
      "parent-issue",
      "init-issue",
      "deploy-check-issue",
      "manual-subpc",
    ]);
  });

  it("Cloudflare用の雛形を置き、VPS向けのファイルは置かない", () => {
    const paths = scaffoldPathList(spec, options);
    expect(paths).toEqual(
      expect.arrayContaining([
        ".github/workflows/ci.yml",
        ".github/workflows/deploy.yml",
        ".github/workflows/preview.yml",
        ".github/workflows/release-develop-to-main.yml",
        "scripts/version-changelog.mjs",
        "wrangler.jsonc",
      ]),
    );
    expect(paths).not.toContain("deploy/ecosystem.config.js");
    expect(paths).not.toContain("pnpm-workspace.yaml");
    const manifest = file(spec, ".github/secrets-manifest.tsv");
    expect(manifest).toContain("op://apps/Cloudflare/api-token");
    expect(manifest).not.toContain("SSH_PRIVATE_KEY");
  });

  it("manifestとアイコンは選んだテーマカラーを使う（#6171）", () => {
    const colored = { ...spec, pwa: true, themeColor: "#7c3aed" };
    expect(JSON.parse(file(colored, "public/manifest.webmanifest")).theme_color).toBe("#7c3aed");
    expect(file(colored, "public/icon.svg")).toContain('fill="#7c3aed"');
  });

  it("デプロイは稼働版を照合する", () => {
    expect(hasVersionCheck(file(spec, ".github/workflows/deploy.yml"))).toBe(true);
  });

  it("wrangler.jsoncは保存の有無でDurable Objectsを出し分ける", () => {
    const parse = (text: string) => JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
    const stored = parse(file(spec, "wrangler.jsonc"));
    expect(stored.name).toBe("quiz-night");
    expect(stored.previews.durable_objects).toEqual(stored.durable_objects);
    expect(parse(file({ ...spec, durableObjects: false }, "wrangler.jsonc")).migrations).toBeUndefined();
  });

  it("Issueの本文にVPSの手順が混ざらない", () => {
    const scaffold = { paths: scaffoldPathList(spec, options), workflowTag: options.workflowTag };
    const bodies = [
      buildParentIssueBody(spec),
      buildInitIssueBody(spec, refs, scaffold),
      buildDeployCheckIssueBody(spec, refs),
      buildSubpcManualIssueBody(spec, refs),
    ];
    for (const body of bodies) {
      expect(body).toContain("quiz-night");
      expect(body).not.toMatch(/PM2|certbot --apache|ecosystem\.config|provision-app|MariaDB/);
    }
    expect(bodies[1]).toContain("/api/app-version");
    expect(bodies[3]).toContain("--only CLOUDFLARE_API_TOKEN,CLOUDFLARE_ACCOUNT_ID");
  });
});
