import { describe, expect, it } from "vitest";

import { isRollbackDeployRunTitle } from "@/lib/deploy-rollback-run";

describe("isRollbackDeployRunTitle", () => {
  it("deploy.ymlのrun-name（rollback <タグ> <依頼の識別子>）だけを戻すデプロイとみなす", () => {
    expect(isRollbackDeployRunTitle("rollback v1.2.3 cmabc123")).toBe(true);
    expect(isRollbackDeployRunTitle("Deploy to Production")).toBe(false);
    expect(isRollbackDeployRunTitle("rollback v1.2.3")).toBe(false);
    expect(isRollbackDeployRunTitle("Merge pull request #1 from guchi-apps/rollback")).toBe(false);
    expect(isRollbackDeployRunTitle(undefined)).toBe(false);
  });
});
