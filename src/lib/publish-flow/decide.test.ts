import { describe, expect, it } from "vitest";

import { isPublishBranch } from "@/lib/publish-flow/branch";
import {
  decideDeployStep,
  decideFinalStep,
  decideVersionStep,
  isVersionOnlyDiff,
  judgeCi,
  judgeConflict,
  judgeVerification,
  parsePublishContents,
  parseSystemPullRequests,
  publishWorkPullRequests,
  summarizeChecks,
  VERSION_RUN_GRACE_MS,
} from "@/lib/publish-flow/decide";
import { isSystemBranch } from "@/lib/system-branch";

const check = (name: string, conclusion: string | null, status = "completed") => ({ name, status, conclusion });

describe("点検の判定", () => {
  it("mergeableが判定中なら待ち、コンフリクトなら失敗", () => {
    expect(judgeConflict(null).state).toBe("waiting");
    expect(judgeConflict(false).state).toBe("failed");
    expect(judgeConflict(true).state).toBe("passed");
  });

  it("版上げ前だけ版タグ検査を外す", () => {
    const checks = [check("ci", "success"), check("version-tag-check", "failure")];
    expect(judgeCi(checks, { beforeVersionBump: true, unmetRequired: [] }).state).toBe("passed");
    expect(judgeCi(checks, { beforeVersionBump: false, unmetRequired: [] }).state).toBe("failed");
    // 失敗ジョブ名が、自動修正を続けるかを見分ける識別子になる（#6705）
    expect(judgeCi(checks, { beforeVersionBump: false, unmetRequired: [] }).keys).toEqual(["ci:version-tag-check"]);
  });

  it("CIが無い・実行中は合格にしない", () => {
    expect(judgeCi([], { beforeVersionBump: true, unmetRequired: [] }).state).toBe("waiting");
    expect(judgeCi([check("version-tag-check", "failure")], { beforeVersionBump: true, unmetRequired: [] }).state).toBe("waiting");
    expect(judgeCi([check("ci", null, "in_progress")], { beforeVersionBump: true, unmetRequired: [] }).state).toBe("waiting");
    expect(judgeCi([check("ci", "cancelled")], { beforeVersionBump: true, unmetRequired: [] }).state).toBe("failed");
  });

  it("必須チェックがまだ揃っていなければ合格にしない", () => {
    const checks = [check("lint", "success")];
    expect(judgeCi(checks, { beforeVersionBump: false, unmetRequired: ["ci"] }).state).toBe("waiting");
    expect(judgeCi(checks, { beforeVersionBump: false, unmetRequired: null }).state).toBe("waiting");
    expect(judgeCi(checks, { beforeVersionBump: true, unmetRequired: ["version-tag-check"] }).state).toBe("passed");
  });

  it("要確認のレビューは指摘ありとして止める。記録が無ければ待ち、届かなければ失敗", () => {
    const view = { kind: "ai_review" as const, state: "needs_check" as const };
    expect(judgeVerification("ai_review", view, { message: "指摘あり", stalled: false }).state).toBe("failed");
    expect(judgeVerification("ai_review", undefined, { message: null, stalled: false }).state).toBe("waiting");
    expect(judgeVerification("ai_review", { kind: "ai_review", state: "waiting" }, { message: null, stalled: true }).state).toBe("failed");
  });

  it("統合ビルドの失敗は、失敗出力をdetailに残す。長ければ両端を残して省く（#6306）", () => {
    const view = { kind: "integration" as const, state: "failed" as const };
    const output = `先頭の失敗${"x".repeat(20_000)}末尾のエラー`;
    const result = judgeVerification("integration", view, { message: "統合検証が失敗しました: pnpm test", output, stalled: false });
    expect(result.message).toBe("統合検証が失敗しました: pnpm test");
    expect(result.detail).toContain("先頭の失敗");
    expect(result.detail).toContain("末尾のエラー");
    expect(result.detail!.length).toBeLessThan(8_100);
  });

  it("1つでも失敗すれば、他を待たずに止める", () => {
    expect(
      summarizeChecks([
        { kind: "ci", state: "waiting", message: null },
        { kind: "integration", state: "failed", message: "ビルド失敗" },
      ]),
    ).toEqual({ kind: "stop", reason: "ビルド失敗" });
  });
});

describe("版上げ", () => {
  const now = new Date("2026-01-01T01:00:00Z");
  const base = { headVersion: "1.2.0", mainVersion: "1.2.0", mainVersionFileMissing: false, headTagExists: true, requestedAt: null, run: null, now };

  it("mainと同じ版なら起動する", () => {
    expect(decideVersionStep(base)).toEqual({ kind: "dispatch" });
  });

  it("mainより新しい未公開の版はそのまま使い、タグがあれば上げ直す", () => {
    expect(decideVersionStep({ ...base, headVersion: "1.3.0", headTagExists: false })).toEqual({ kind: "already_bumped", version: "1.3.0" });
    expect(decideVersionStep({ ...base, headVersion: "1.3.0", headTagExists: true })).toEqual({ kind: "dispatch" });
  });

  it("失敗・未起動は止め、猶予内は待つ", () => {
    const requestedAt = new Date(now.getTime() - 60_000);
    expect(decideVersionStep({ ...base, requestedAt })).toEqual({ kind: "wait" });
    expect(decideVersionStep({ ...base, requestedAt, run: { status: "completed", conclusion: "failure" } }).kind).toBe("stop");
    expect(decideVersionStep({ ...base, requestedAt: new Date(now.getTime() - VERSION_RUN_GRACE_MS - 1) }).kind).toBe("stop");
  });

  it("mainに版ファイルが無い初回公開は、developの版をそのまま使う（#6427）", () => {
    const first = { ...base, mainVersion: null, mainVersionFileMissing: true, headVersion: "0.1.0", headTagExists: false };
    expect(decideVersionStep(first)).toEqual({ kind: "already_bumped", version: "0.1.0" });
    expect(decideVersionStep({ ...first, headTagExists: true }).kind).toBe("stop");
  });

  it("版が読めないときは待たずに止める", () => {
    expect(decideVersionStep({ ...base, mainVersion: null }).kind).toBe("stop");
    expect(decideVersionStep({ ...base, headVersion: null }).kind).toBe("stop");
  });

  it("版ファイル・更新履歴・iOSの版番号行だけを許す", () => {
    const patches = {
      "ios/App.xcodeproj/project.pbxproj": "@@ -1 +1 @@\n-\tMARKETING_VERSION = 1.2.0;\n+\tMARKETING_VERSION = 1.3.0;",
    };
    const files = ["package.json", "src/lib/changelog.ts", ".github/release-notes.md", "ios/App.xcodeproj/project.pbxproj"];
    expect(isVersionOnlyDiff(files, patches, "1.3.0")).toBe(true);
    expect(isVersionOnlyDiff([...files, "src/lib/db.ts"], patches, "1.3.0")).toBe(false);
    expect(isVersionOnlyDiff(["src/lib/changelog.ts"], {}, "1.3.0")).toBe(false);
    expect(isVersionOnlyDiff(files, {}, "1.3.0")).toBe(false);
  });

  it("版ファイルがルートに無いアプリは、callerの版ファイルで判定する（#5919）", () => {
    const files = ["frontend/package.json", "frontend/package-lock.json", "frontend/lib/changelog.ts"];
    expect(isVersionOnlyDiff(files, {}, "1.3.0", "frontend/package.json")).toBe(true);
    expect(isVersionOnlyDiff(files, {}, "1.3.0")).toBe(false);
  });
});

describe("最終確認と本番反映", () => {
  const ok = [{ kind: "ci" as const, state: "passed" as const, message: null }];

  it("CIが通れば、そのままマージする", () => {
    expect(decideFinalStep({ results: ok })).toEqual({ kind: "merge" });
  });

  it("稼働版の照合が通ったときだけ確認済み", () => {
    const run = { status: "completed", conclusion: "success" };
    const step = (input: Partial<Parameters<typeof decideDeployStep>[0]>) =>
      decideDeployStep({ hasDeployWorkflow: true, hasVersionCheckWorkflow: true, run, versionCheckPassed: false, ...input }).kind;
    expect(step({ versionCheckPassed: true })).toBe("verified");
    expect(step({})).toBe("failed");
    expect(step({ run: { ...run, conclusion: "failure" } })).toBe("failed");
    expect(step({ run: null })).toBe("wait");
    expect(step({ hasDeployWorkflow: false, hasVersionCheckWorkflow: false })).toBe("stop");
  });

  it("照合の無いdeploy.ymlは、デプロイを見届けてから利用者に聞く（#6416）", () => {
    const run = { status: "completed", conclusion: "success" };
    const step = (input: Partial<Parameters<typeof decideDeployStep>[0]>) =>
      decideDeployStep({ hasDeployWorkflow: true, hasVersionCheckWorkflow: false, run, versionCheckPassed: false, ...input }).kind;
    expect(step({})).toBe("ask_verify");
    expect(step({ run: null })).toBe("wait");
    expect(step({ run: { status: "in_progress", conclusion: null } })).toBe("wait");
    expect(step({ run: { ...run, conclusion: "failure" } })).toBe("failed");
  });

  it("外で配備するアプリは、デプロイの成功後に配備の結果へ従い、届かないときだけ聞く（#6501）", () => {
    const run = { status: "completed", conclusion: "success" };
    const step = (input: Partial<Parameters<typeof decideDeployStep>[0]>) =>
      decideDeployStep({ hasDeployWorkflow: true, hasVersionCheckWorkflow: false, run, versionCheckPassed: false, ...input }).kind;
    expect(step({ external: { kind: "verified" } })).toBe("verified");
    expect(step({ external: { kind: "wait" } })).toBe("wait");
    expect(step({ external: { kind: "failed", reason: "失敗" } })).toBe("failed");
    expect(step({ external: { kind: "expired" } })).toBe("ask_verify");
    expect(step({ external: { kind: "verified" }, run: { ...run, conclusion: "failure" } })).toBe("failed");
  });

  it("deploy.ymlの無いアプリは、登録した確かめ方に従う（#6426）", () => {
    const run = { status: "completed", conclusion: "success" };
    const step = (input: Partial<Parameters<typeof decideDeployStep>[0]>) =>
      decideDeployStep({ hasDeployWorkflow: false, hasVersionCheckWorkflow: false, run: null, versionCheckPassed: false, ...input }).kind;
    // 実行とReleaseの公開の両方がそろうまで完了にしない。利用者には聞かない（#6447）
    const noDeploy = { failedReason: "配布が失敗しました" };
    expect(step({ noDeploy })).toBe("wait");
    expect(step({ noDeploy, run: { ...run, conclusion: "failure" } })).toBe("failed");
    expect(step({ noDeploy, run, releasePublished: false })).toBe("failed");
    expect(step({ noDeploy, run, releasePublished: true })).toBe("verified");
    expect(step({ noDeploy: null })).toBe("stop");
  });
});

describe("公開に含む変更とブランチ名", () => {
  it("マージコミットからPR番号と作業Issueを拾う", () => {
    expect(
      parsePublishContents([
        "Merge pull request #20 from guchi-apps/issue-18\n\n本文",
        "Merge pull request #21 from guchi-apps/release-sync/main-abc",
        "issue-99の話をする普通のコミット",
      ]),
    ).toEqual({ pullRequests: [20, 21], issues: [18] });
  });

  it("リリース用ブランチのPRだけを別に拾う（#5904）", () => {
    expect(
      parseSystemPullRequests([
        "Merge pull request #20 from guchi-apps/issue-18",
        "Merge pull request #21 from guchi-apps/release-sync/main-abc",
        "Merge pull request #22 from guchi-apps/dependabot/npm/x",
      ]),
    ).toEqual([21]);
  });

  it("自動公開の件数は「公開するPR」と同じ集合で数え、マージ時刻を添える（#6229）", () => {
    const commits = [
      { message: "Merge pull request #22 from guchi-apps/issue-20", committedAt: "2026-12-12T03:00:00Z" },
      { message: "コミット", committedAt: "2026-12-12T02:30:00Z" },
      { message: "Merge pull request #21 from guchi-apps/release-sync/main-abc", committedAt: "2026-12-12T02:00:00Z" },
      { message: "Merge pull request #20 from guchi-apps/issue-18", committedAt: null },
    ];
    const messages = commits.map((c) => c.message);
    const system = new Set(parseSystemPullRequests(messages));
    const expected = parsePublishContents(messages).pullRequests.filter((n) => !system.has(n));
    const work = publishWorkPullRequests(commits);
    expect(work.map((w) => w.number)).toEqual(expected);
    expect(work).toEqual([
      { number: 20, mergedAt: null, issueNumber: 18 },
      { number: 22, mergedAt: "2026-12-12T03:00:00Z", issueNumber: 20 },
    ]);
  });

  it("release/<番号>だけを新方式のブランチとし、自動マージの対象外にする", () => {
    expect(isPublishBranch("release/3")).toBe(true);
    expect(isPublishBranch("release/v1.2.0")).toBe(false);
    expect(isPublishBranch("release-rc/3")).toBe(false);
    expect(isSystemBranch("release/3")).toBe(true);
  });
});
