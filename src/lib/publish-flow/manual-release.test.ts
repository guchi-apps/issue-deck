import { describe, expect, it } from "vitest";

import { supportsPublishFlow } from "@/lib/publish-flow/branch";
import { getNoDeployRelease } from "@/lib/publish-flow/manual-release";
import { decideRollback, hotfixInstruction, verifyProductionQuestion } from "@/lib/publish-flow/recovery-decide";

describe("deploy.ymlの無いアプリの公開（#6426）", () => {
  it("kakitori・pi0wは新方式の対象で、確かめ方が登録されている", () => {
    expect(supportsPublishFlow("guchi-apps/kakitori")).toBe(true);
    expect(supportsPublishFlow("guchi-apps/pi0w")).toBe(true);
    expect(getNoDeployRelease("guchi-apps/kakitori")?.kind).toBe("user_confirm");
    expect(getNoDeployRelease("guchi-apps/pi0w")?.kind).toBe("source_release");
    expect(getNoDeployRelease("guchi-apps/issue-deck")).toBeNull();
  });

  it("実機の確認はデプロイ成功と書かない", () => {
    const manual = getNoDeployRelease("guchi-apps/kakitori");
    if (manual?.kind !== "user_confirm") throw new Error("user_confirmではない");
    const question = verifyProductionQuestion({ runUrl: null, manual });
    expect(question.question).toContain("iPhone");
    expect(question.question + question.detail).not.toContain("デプロイ");
    expect(question.detail).toContain("TestFlight");
    expect(question.detail).not.toContain("install-on-iphone");
    const instruction = hotfixInstruction({
      reason: "動いていません",
      runUrl: null,
      failedJobs: [],
      logExcerpt: null,
      reported: true,
      manualRelease: true,
    });
    expect(instruction).not.toContain("本番デプロイは成功しました");
  });

  it("deploy.ymlが無ければ、前の版へ戻す選択肢を出さない（戻すデプロイは起動しない）", () => {
    const plan = decideRollback({ capable: false, noDeployWorkflow: true, previousVersion: null, previousTagExists: false, changedFiles: null });
    expect(plan).toEqual({ ok: false, reason: "このアプリには前の版へデプロイし直す手段がありません" });
  });
});
