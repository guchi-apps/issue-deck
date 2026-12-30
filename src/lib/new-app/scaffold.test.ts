import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { extractWorkflowTagRef } from "@/lib/workflow-tags";
import {
  buildScaffoldFiles,
  scaffoldCopies,
  scaffoldPathList,
  type ScaffoldFile,
} from "@/lib/new-app/scaffold";
import { emptyNewAppSpec, type NewAppSpec } from "@/lib/new-app/spec";
import { classifyProductionTarget } from "@/lib/release-production-verification";

function spec(overrides: Partial<NewAppSpec> = {}): NewAppSpec {
  return {
    ...emptyNewAppSpec(),
    displayName: "家計レポート",
    repositoryName: "kakei-report",
    summary: "家計の月次推移をZaimのデータから作る",
    subdomain: "kakei-report",
    port: 3112,
    databaseName: "app_kakei_report",
    auth: "supabase-google",
    ...overrides,
  };
}

const TAG = "workflows/v25";

function filesOf(target: NewAppSpec, workflowTag: string | null = TAG): Map<string, ScaffoldFile> {
  return new Map(buildScaffoldFiles(target, { workflowTag }).map((file) => [file.path, file]));
}

function content(target: NewAppSpec, path: string, workflowTag: string | null = TAG): string {
  const file = filesOf(target, workflowTag).get(path);
  if (!file) throw new Error(`${path} が雛形にありません`);
  return file.content;
}

describe("buildScaffoldFiles", () => {
  it("廃止したActions実装callerを生成しない", () => {
    expect(filesOf(spec()).has(".github/workflows/claude-issue-dispatch.yml")).toBe(false);
  });

  it("参照タグを決められなければcallerを1枚も置かない（存在しないタグを指すと全イベントが失敗する）", () => {
    const paths = [...filesOf(spec(), null).keys()];
    expect(paths.filter((path) => path.startsWith(".github/workflows/"))).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/deploy.yml",
    ]);
  });

  it("マルチエージェント運用に対応させないときは、進捗・無人実行のcallerを置かない", () => {
    const paths = [...filesOf(spec({ multiAgent: false })).keys()];
    expect(paths).not.toContain(".github/workflows/claude-issue-dispatch.yml");
    expect(paths).not.toContain(".github/workflows/issue-labels.yml");
    // シークレット同期は運用形態に依存しないので残す
    expect(paths).toContain(".github/workflows/sync-secrets.yml");
  });

  it("マルチエージェント運用に対応させなくても、版上げと版の確認のcallerを置く（#2378・#6536）", () => {
    const paths = [...filesOf(spec({ multiAgent: false })).keys()];
    expect(paths).toContain(".github/workflows/version-tag-check.yml");
    expect(paths).toContain(".github/workflows/release-flow-version.yml");
    expect(paths).not.toContain(".github/workflows/release-develop-to-main.yml");
    expect(paths).not.toContain("version.json");
  });

  it("package.jsonの無い構成はversion.jsonを版ファイルにする（#6536）", () => {
    const target = spec({ kind: "fastapi", multiAgent: false });
    expect(JSON.parse(content(target, "version.json"))).toEqual({ version: "0.1.0" });
    for (const name of ["release-flow-version.yml", "version-tag-check.yml"]) {
      expect(content(target, `.github/workflows/${name}`)).toContain("version-file: version.json");
    }
    expect(content(target, ".github/workflows/release-flow-version.yml")).toContain("bump-command: jq");
  });

  it("CLAUDE.mdのワークフロー一覧は、実際に置いたcallerだけを並べる", () => {
    const target = spec({ multiAgent: false });
    const claudeMd = content(target, "CLAUDE.md");
    const placed = [...filesOf(target).keys()].filter((path) =>
      path.startsWith(".github/workflows/"),
    );
    for (const name of [
      "issue-labels.yml",
      "claude-issue-dispatch.yml",
      "release-flow-version.yml",
      "version-tag-check.yml",
      "sync-secrets.yml",
    ]) {
      const listed = claudeMd.includes(`- \`${name}\``);
      expect(listed, name).toBe(placed.includes(`.github/workflows/${name}`));
    }
  });

  it("pnpm-workspace.yamlでPrismaのビルドスクリプトを承認済みにする（#2378）", () => {
    // pnpm 10系は未承認のビルドスクリプトを警告だけ出して終了コード0で素通りするため、
    // 承認漏れは`pnpm install`の成功では気づけない
    const workspace = content(spec(), "pnpm-workspace.yaml");
    expect(workspace).toContain("allowBuilds:");
    expect(workspace).toContain("prisma: true");
    expect(workspace).toContain("'@prisma/engines': true");
    // VPSへは配られない（deploy.ymlのtarに入っていない）ことを本文に断ってある
    expect(workspace).toContain("pnpm install --prod");
  });

  it("DBを使わないNext.jsではPrismaを承認一覧に入れない", () => {
    const workspace = content(spec({ kind: "next", databaseName: null }), "pnpm-workspace.yaml");
    const entries = workspace.slice(workspace.indexOf("allowBuilds:"));
    expect(entries).not.toContain("prisma");
    expect(entries).toContain("sharp: true");
  });

  it("pnpmを使わない種別にはpnpm-workspace.yamlを置かない", () => {
    expect(filesOf(spec({ kind: "fastapi" })).has("pnpm-workspace.yaml")).toBe(false);
    expect(filesOf(spec({ kind: "static" })).has("pnpm-workspace.yaml")).toBe(false);
  });

  it("CLAUDE.mdにエスケープ用のバックスラッシュが残らない", () => {
    for (const multiAgent of [true, false]) {
      expect(content(spec({ multiAgent }), "CLAUDE.md")).not.toContain("\\`");
    }
  });

  it("CLAUDE.mdの検証コマンドに next typegen の理由を書く（#2378）", () => {
    const claudeMd = content(spec(), "CLAUDE.md");
    expect(claudeMd).toContain("next typegen && tsc --noEmit");
    expect(claudeMd).toContain("pnpm approve-builds");
  });

  it("すべてのcallerで uses: のタグと prompts-ref が一致する", () => {
    const callers = [...filesOf(spec()).entries()].filter(([path]) =>
      path.startsWith(".github/workflows/"),
    );
    const refs = callers
      .map(([path, file]) => extractWorkflowTagRef(path, file.content))
      .filter((ref) => ref !== null);
    // ci.yml・deploy.yml は共有ワークフローを参照しないので出てこない
    expect(refs.length).toBe(4);
    for (const ref of refs) {
      expect(ref!.uses).toBe(TAG);
      if (ref!.promptsRef !== null) expect(ref!.promptsRef).toBe(TAG);
    }

  });

  it("テンプレートリテラルの補間が文字列として漏れない", () => {
    // YAMLの`${{ }}`とシェルの`${VAR}`は正しい出力なので、TS側の識別子だけを見張る
    for (const file of buildScaffoldFiles(spec(), { workflowTag: TAG })) {
      expect(file.content, file.path).not.toMatch(/\$\{(?:spec|target|profile|options)\b/);
    }
  });
});

describe("deploy.yml（#2247。aide-botで踏んだ2件を雛形の側で潰す）", () => {
  it("待受ポートを vars.PORT ではなく平文で持つ（guchi-apps/aide-bot#5）", () => {
    const deploy = content(spec(), ".github/workflows/deploy.yml");
    expect(deploy).not.toContain("vars.PORT");
    expect(deploy).toContain("PORT=3112");
  });

  it("VPSへはアプリ専用鍵でgateの3語（upload・env・deploy）だけを送り、任意のシェルコマンドを実行しない（#3348）", () => {
    const deploy = content(spec(), ".github/workflows/deploy.yml");
    expect(deploy).not.toContain("appleboy/ssh-action");
    expect(deploy).not.toContain("SERVER_SSH_PRIVATE_KEY");
    expect(deploy).toContain("SSH_PRIVATE_KEY: ${{ secrets.SSH_PRIVATE_KEY }}");
    expect(deploy).toContain('"${USERNAME}@${HOST}" upload < deploy.tar.gz');
    expect(deploy).toContain('"${USERNAME}@${HOST}" env');
    expect(deploy).toContain('"${USERNAME}@${HOST}" deploy');
    // 対象アプリは鍵のcommand=が固定するので、置き場のパスをワークフローに持たない。
    expect(deploy).not.toContain("TARGET_DIR");
  });

  it("gateへ渡す変数は、env: で宣言した名前と printf で送る名前がそろっている", () => {
    const deploy = content(spec(), ".github/workflows/deploy.yml");
    const block = /- name: Send environment variables\n([\s\S]*?)\n\n/.exec(deploy)?.[1] ?? "";
    const declared = [...block.matchAll(/^ {10}([A-Z_]+): \$\{\{ (?:env\.|github\.sha)/gm)].map((m) => m[1]).filter((name) => !["HOST", "USERNAME", "SSH_PORT"].includes(name));
    const sent = [...block.matchAll(/"([A-Z_]+)=\$\{/g)].map((m) => m[1]);
    expect(sent.sort()).toEqual(declared.sort());
    expect(sent).toContain("DATABASE_URL");
    expect(block).toContain('"PORT=3112"');
  });

  it("SSH_PRIVATE_KEYはアプリ専用の1Password参照で、organization共通鍵をinheritしない（#3348）", () => {
    const manifest = content(spec(), ".github/secrets-manifest.tsv");
    expect(manifest).toContain("SSH_PRIVATE_KEY\trepo\tsecret\tSSH_PRIVATE_KEY\top://apps/kakei-report/deploy-ssh-key");
    expect(manifest).not.toContain("SERVER_SSH_PRIVATE_KEY");
    // 置き場はgateが固定するので、配置先のsecret（TARGET_DIR）も持たない
    expect(manifest).not.toContain("TARGET_DIR");
  });

  it("配布するのは next.config.mjs で、旧名の next.config.ts は含めない（#3223）", () => {
    // 新規アプリの設定ファイルは`.mjs`にして出す（本番の`next start`にSWCを読み込ませない）
    const deploy = content(spec(), ".github/workflows/deploy.yml");
    expect(deploy).toContain("next.config.mjs");
    expect(deploy).not.toContain("next.config.ts");
  });

  it("DBを使う種別だけマイグレーションとDATABASE_URLの組み立てを持つ", () => {
    const withDb = content(spec(), ".github/workflows/deploy.yml");
    expect(withDb).toContain("MIGRATE_DATABASE_URL");
    expect(withDb).toContain("scripts/construct-database-url.sh");

    const withoutDb = content(
      spec({ kind: "next", databaseName: null }),
      ".github/workflows/deploy.yml",
    );
    expect(withoutDb).not.toContain("MIGRATE_DATABASE_URL");
    expect(withoutDb).not.toContain("scripts/construct-database-url.sh");
    expect(withoutDb).not.toContain("SHARED_DB_HOST");
  });

  it("公開URLの疎通を確認するが、deployジョブの成否にはしない（#2252から引き継ぎ）", () => {
    const deploy = content(spec(), ".github/workflows/deploy.yml");
    expect(deploy).toContain("https://kakei-report.gucchii.com/");
    expect(deploy).toContain("::warning::");
    const step = /- name: 公開URLの疎通を確認する（警告のみ）\n([\s\S]*?)(?:\n\n|\n$)/.exec(deploy)?.[1] ?? "";
    expect(step).toContain("continue-on-error: true");
  });
});

describe("prisma.config.ts（guchi-apps/aide-bot#9）", () => {
  it("loadEnv に quiet: true を必ず含める", () => {
    expect(content(spec(), "prisma.config.ts")).toContain("quiet: true");
  });

  it("DBを使わない種別と、Prismaを使わない種別（FastAPI）では置かない", () => {
    expect(filesOf(spec({ kind: "next", databaseName: null })).has("prisma.config.ts")).toBe(false);
    expect(filesOf(spec({ kind: "fastapi" })).has("prisma.config.ts")).toBe(false);
  });
});

describe("deploy/ecosystem.config.js", () => {
  it("既定の env も本番と同じ値にする（PM2の resurrect で 503 になるのを防ぐ。#2259）", () => {
    const config = content(spec(), "deploy/ecosystem.config.js");
    expect(config).not.toContain('NODE_ENV: "development"');
    expect([...config.matchAll(/PORT: process\.env\.PORT \|\| 3112/g)]).toHaveLength(2);
  });
});

describe(".github/secrets-manifest.tsv", () => {
  const rows = (target: NewAppSpec) =>
    content(target, ".github/secrets-manifest.tsv")
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((line) => line.split("\t"));

  it("列は5つで、scopeがrepoの行はSOURCEを必ず持つ（guchi-apps/aide-bot#5）", () => {
    for (const row of rows(spec())) {
      expect(row).toHaveLength(5);
      if (row[1] === "repo") expect(row[4]).not.toBe("-");
      if (row[1] === "inherit") expect(row[4]).toBe("-");
    }
  });

  it("1Passwordの参照先はアプリ名のアイテムに揃える", () => {
    const repoRows = rows(spec()).filter((row) => row[1] === "repo");
    expect(repoRows.length).toBeGreaterThan(0);
    // 共有トークンAPIの鍵だけはissue-deckのアイテムを正にする（値を複製しない。#6616）
    for (const row of repoRows.filter((entry) => entry[0] !== "SHARED_TOKEN_API_SECRET")) {
      expect(row[4]).toMatch(/^op:\/\/apps\/kakei-report\//);
    }
  });

  it("DBも認証も無い種別では、その行を出さない", () => {
    const keys = rows(spec({ kind: "static", port: null, databaseName: null, auth: "none" })).map(
      (row) => row[0],
    );
    expect(keys).not.toContain("DB_NAME");
    expect(keys).not.toContain("ALLOWED_GOOGLE_EMAILS");
  });

  it("Signalyの通知スクリプト・webhookはマニフェスト・.env.example・ワークフローに出さない（#5180）", () => {
    expect(rows(spec()).map((row) => row[0]).join(" ")).not.toMatch(/SIGNALY/);
    expect(content(spec(), ".env.example")).not.toMatch(/SIGNALY/i);
    for (const workflow of ["ci.yml", "deploy.yml"]) {
      expect(content(spec(), `.github/workflows/${workflow}`)).not.toMatch(/signaly/i);
    }
  });
});

describe("PWA・更新履歴の受け皿（#2254）", () => {
  it("Next.js系では manifest・アイコン・changelog を置く", () => {
    const paths = [...filesOf(spec()).keys()];
    expect(paths).toContain("src/app/manifest.ts");
    expect(paths).toContain("public/icon.svg");
    expect(paths).toContain("src/lib/changelog.ts");
  });

  it("Next.js以外では置かない（src/ を持たないため）", () => {
    const paths = [...filesOf(spec({ kind: "static", port: null, databaseName: null })).keys()];
    expect(paths).not.toContain("src/app/manifest.ts");
    expect(paths).not.toContain("src/lib/changelog.ts");
  });

  it("更新履歴は空で始め、追記の仕組み（scripts/version-changelog.mjs）を指す", () => {
    expect(content(spec(), "src/lib/changelog.ts")).toContain(
      "export const APP_CHANGELOG: ChangelogEntry[] = [];",
    );
    expect(content(spec(), "src/lib/changelog.ts")).toContain("scripts/version-changelog.mjs");
    expect(scaffoldPathList(spec(), { workflowTag: TAG })).toContain(
      "scripts/version-changelog.mjs",
    );
  });
});

describe("scaffoldCopies（issue-deckの実物をそのまま配る）", () => {
  const targets = [
    spec(),
    spec({ kind: "next", databaseName: null }),
    spec({ kind: "static", port: null, databaseName: null, auth: "none" }),
    spec({ kind: "fastapi" }),
  ];

  it("配布元がissue-deckに実在する", () => {
    for (const target of targets) {
      for (const copy of scaffoldCopies(target, { workflowTag: TAG })) {
        expect(existsSync(join(process.cwd(), copy.source)), copy.source).toBe(true);
      }
    }
  });

  it("実行ビットの指定が配布元と一致する", () => {
    for (const copy of scaffoldCopies(spec(), { workflowTag: TAG })) {
      const executable = (statSync(join(process.cwd(), copy.source)).mode & 0o111) !== 0;
      expect(Boolean(copy.executable), copy.source).toBe(executable);
    }
  });

  it("書き換えの目印が配布元に実在する（消えたら写しが黙って壊れる）", () => {
    for (const copy of scaffoldCopies(spec(), { workflowTag: TAG })) {
      if (!copy.rewrite) continue;
      const source = readFileSync(join(process.cwd(), copy.source), "utf8");
      expect(source, copy.source).toContain(copy.rewrite.anchor);
      expect(copy.rewrite.replacement(spec())).toContain("guchi-apps/kakei-report");
    }
  });

  it("deploy.ymlが実行時に読むスクリプトを必ず配る（無いと初回デプロイがその場で落ちる）", () => {
    const paths = scaffoldCopies(spec(), { workflowTag: TAG }).map((copy) => copy.path);
    expect(paths).toContain("scripts/update-env-file.sh");
    expect(paths).toContain("scripts/construct-database-url.sh");
    expect(paths).not.toContain(".github/scripts/signaly-notify.sh");
    expect(paths).not.toContain(".github/scripts/discord-alert.sh");
  });

  it("sync-secrets.yml が読むスクリプトと対応表がそろう", () => {
    const paths = scaffoldPathList(spec(), { workflowTag: TAG });
    expect(paths).toContain(".github/workflows/sync-secrets.yml");
    expect(paths).toContain("scripts/sync-github-secrets.sh");
    expect(paths).toContain(".github/secrets-manifest.tsv");
  });
});

describe("生成したワークフローが「Invalid workflow file」にならないこと", () => {
  // 式として解釈できない `${{ ... }}` が1つでもあると、そのファイルはpushのたびに失敗runを
  // 積み、トリガーが一切発火しなくなる（#2181）。issue-deck自身のワークフローに使っている
  // 検査スクリプトを、生成したcallerにもそのまま通す。
  const dirs: string[] = [];

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  const kinds: NewAppSpec["kind"][] = ["next-db", "next", "fastapi", "static"];

  it.each(kinds)("%s の雛形が式の構文検査を通る", (kind) => {
    const target = spec(
      kind === "next-db"
        ? {}
        : kind === "next"
          ? { kind, databaseName: null, auth: "none" }
          : kind === "fastapi"
            ? { kind, port: 8004 }
            : { kind, port: null, databaseName: null, auth: "none" },
    );
    const dir = mkdtempSync(join(tmpdir(), `scaffold-${kind}-`));
    dirs.push(dir);
    let written = 0;
    for (const file of buildScaffoldFiles(target, { workflowTag: TAG })) {
      if (!file.path.startsWith(".github/workflows/")) continue;
      writeFileSync(join(dir, file.path.slice(".github/workflows/".length)), file.content);
      written += 1;
    }
    expect(written).toBeGreaterThan(0);

    expect(() =>
      execFileSync("node", [join(process.cwd(), "scripts/check-workflow-expression-syntax.mjs"), dir], {
        encoding: "utf-8",
      }),
    ).not.toThrow();
  });
});

describe("稼働確認の契約（#4712）", () => {
  it("雛形は稼働中のコミットを返す /api/app-version と、gateへのAPP_COMMIT_SHAの受け渡しを持つ", () => {
    expect(content(spec(), "src/app/api/app-version/route.ts")).toContain("process.env.APP_COMMIT_SHA");
    expect(content(spec(), ".github/workflows/deploy.yml")).toContain("APP_COMMIT_SHA: ${{ github.sha }}");
  });

  it("gateが稼働版SHAを照合する（vps#298）ので、雛形のdeploy.ymlは照合付き（稼働確認の証拠）と判定される", () => {
    const deploy = content(spec(), ".github/workflows/deploy.yml");
    expect(classifyProductionTarget({ deployWorkflowText: deploy, releaseArtifactsWorkflowText: null })).toBe("deploy_version_check");
  });
});

describe("版上げcaller（#6427）", () => {
  const PATH = ".github/workflows/release-flow-version.yml";

  it("配布用の雛形と、コメントを除いて同じ内容になる", () => {
    const strip = (text: string) =>
      text
        .split("\n")
        .filter((line) => line.trim() !== "" && !line.trim().startsWith("#") && !line.includes("__VERSION_INPUTS__"))
        .join("\n");
    const template = readFileSync(join(process.cwd(), ".github/templates/callers/release-flow-version.yml"), "utf8");
    expect(strip(content(spec(), PATH))).toBe(strip(template.replaceAll("__TAG__", TAG)));
  });

  it("ルートにpackage.jsonを持たない構成にも置く（#6536）", () => {
    expect([...filesOf(spec({ kind: "fastapi" })).keys()]).toContain(PATH);
  });
});

describe("自動マージ判定と修復系のcaller（#6578）", () => {
  const callers = (target: NewAppSpec) =>
    new Map(
      scaffoldCopies(target, { workflowTag: TAG })
        .filter((copy) => copy.transform && copy.path.startsWith(".github/workflows/"))
        .map((copy) => [
          copy.path.slice(".github/workflows/".length),
          copy.transform!(readFileSync(join(process.cwd(), copy.source), "utf8")),
        ]),
    );

  it("Next.js系は修復系を含む全部を置き、構成に合う値を差し込む", () => {
    const files = callers(spec());
    expect([...files.keys()]).toEqual([
      "claude-conflict-resolve.yml",
      "claude-ci-fix.yml",
      "claude-pr-repair.yml",
      "claude-review-develop.yml",
      "claude-review-fix.yml",
      "deploy-retry.yml",
    ]);
    for (const content of files.values()) expect(content).toContain(`@${TAG}`);
    expect(files.get("claude-ci-fix.yml")).toContain("      runtime-setup: node-db\n      package-manager: pnpm\n");
    expect(files.get("claude-ci-fix.yml")).toContain('- "CI"');
    expect(files.get("deploy-retry.yml")).toContain('- "Deploy to Production"');
  });

  it("deploy.ymlを置かない構成には、それを要るcallerを置かない", () => {
    const files = callers(spec({ kind: "fastapi", port: 8004 }));
    expect(files.has("claude-review-develop.yml")).toBe(true);
    expect(files.has("claude-pr-repair.yml")).toBe(false);
    expect(files.has("deploy-retry.yml")).toBe(false);
  });

  it("マルチエージェント運用に対応させない・タグが分からないときは置かない", () => {
    expect(callers(spec({ multiAgent: false })).size).toBe(0);
    expect(scaffoldCopies(spec(), { workflowTag: null }).some((copy) => copy.transform && copy.path.startsWith(".github/"))).toBe(false);
  });

  it("生成したcallerが式の構文検査を通る", () => {
    const dir = mkdtempSync(join(tmpdir(), "scaffold-callers-"));
    for (const [file, content] of callers(spec())) writeFileSync(join(dir, file), content);
    expect(() =>
      execFileSync("node", [join(process.cwd(), "scripts/check-workflow-expression-syntax.mjs"), dir]),
    ).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });

  it("CLAUDE.mdは、カテゴリ該当だけではdevelopへのマージを止めないと書く", () => {
    const claudeMd = content(spec(), "CLAUDE.md");
    expect(claudeMd).toContain("merge-policy: relaxed");
    expect(claudeMd).toContain("claude-review-develop.yml");
    expect(claudeMd).not.toContain("はまだ置かれていない");
  });
});
