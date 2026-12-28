import { beforeEach, describe, expect, it, vi } from "vitest";

import { releaseWorkflowExists } from "@/lib/github/release-workflow-cache";

const workflowExists = vi.hoisted(() => vi.fn());

vi.mock("@/lib/github/workflow-exists-cache", () => ({ workflowExists }));
vi.mock("@/lib/github/release-api", () => ({
  RELEASE_WORKFLOW_FILE: "release-flow-version.yml",
  DEPLOY_WORKFLOW_FILE: "deploy.yml",
}));

function place(...files: string[]) {
  workflowExists.mockImplementation(async (_owner: string, _repo: string, file: string) => files.includes(file));
}

describe("releaseWorkflowExists", () => {
  beforeEach(() => workflowExists.mockReset());

  it("版上げcallerがあれば対象", async () => {
    place("release-flow-version.yml");
    expect(await releaseWorkflowExists("o", "r", "t")).toBe(true);
  });

  it("版上げcallerが未配布でも、deploy.ymlがあれば対象（本番デプロイの失敗を隠さない。#6536）", async () => {
    place("deploy.yml");
    expect(await releaseWorkflowExists("o", "r", "t")).toBe(true);
  });

  it("どちらも無ければ対象外", async () => {
    place();
    expect(await releaseWorkflowExists("o", "r", "t")).toBe(false);
  });
});
