import { describe, expect, it } from "vitest";

import { supportsPublishFlow } from "@/lib/publish-flow/branch";
import { getNoDeployRelease } from "@/lib/publish-flow/manual-release";
import { decideRollback, hotfixInstruction } from "@/lib/publish-flow/recovery-decide";

describe("deploy.ymlの無いアプリの公開（#6426）", () => {
  it("kakitori・pi0w・agent-tobanは新方式の対象で、確かめ方が登録されている", () => {
    expect(supportsPublishFlow("guchi-apps/kakitori")).toBe(true);
    expect(supportsPublishFlow("guchi-apps/pi0w")).toBe(true);
    expect(getNoDeployRelease("guchi-apps/kakitori")?.workflow).toBe("ios-testflight.yml");
    expect(getNoDeployRelease("guchi-apps/pi0w")?.workflow).toBe("release-artifacts.yml");
    expect(supportsPublishFlow("guchi-apps/agent-toban")).toBe(true);
    expect(getNoDeployRelease("guchi-apps/agent-toban")?.workflow).toBe("release-artifacts.yml");
    expect(getNoDeployRelease("guchi-apps/issue-deck")).toBeNull();
  });

  it("配布の失敗の指示は、本番デプロイの失敗と書かない", () => {
    const instruction = hotfixInstruction({ reason: "失敗", runUrl: null, failedJobs: [], logExcerpt: null, noDeploy: true });
    expect(instruction).toContain("このアプリに本番デプロイはありません");
    expect(instruction).not.toContain("本番デプロイ（または稼働確認）が失敗しました");
  });

  it("deploy.ymlが無ければ、前の版へ戻す選択肢を出さない（戻すデプロイは起動しない）", () => {
    const plan = decideRollback({ capable: false, noDeployWorkflow: true, previousVersion: null, previousTagExists: false, changedFiles: null });
    expect(plan).toEqual({ ok: false, reason: "このアプリには前の版へデプロイし直す手段がありません" });
  });
});
