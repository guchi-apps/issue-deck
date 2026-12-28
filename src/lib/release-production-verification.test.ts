import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { classifyProductionTarget } from "@/lib/release-production-verification";

describe("classifyProductionTarget", () => {
  it("2語をコメントやechoに書いただけでは照合付きにならない", () => {
    expect(classifyProductionTarget({ deployWorkflowText: "# APP_COMMIT_SHA /api/app-version\n- run: echo APP_COMMIT_SHA /api/app-version", releaseArtifactsWorkflowText: null })).toBe("deploy_without_version_check");
  });

  it("deploy.ymlに稼働SHAの照合があれば従来の方式、無ければHTTP応答のみの方式", () => {
    expect(classifyProductionTarget({ deployWorkflowText: readFileSync(".github/workflows/deploy.yml", "utf-8"), releaseArtifactsWorkflowText: null })).toBe("deploy_version_check");
    expect(classifyProductionTarget({ deployWorkflowText: "curl -fsS http://127.0.0.1/login", releaseArtifactsWorkflowText: null })).toBe("deploy_without_version_check");
  });

  it("deploy.ymlが無くソース配布のworkflowがあるrepo（pi0w）はソース公開、どちらも無ければ判定不能", () => {
    expect(classifyProductionTarget({ deployWorkflowText: null, releaseArtifactsWorkflowText: "on: push" })).toBe("source_publish_only");
    expect(classifyProductionTarget({ deployWorkflowText: null, releaseArtifactsWorkflowText: null })).toBe("unknown");
  });
});
