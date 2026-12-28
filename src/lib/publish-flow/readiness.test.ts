import { beforeEach, describe, expect, it, vi } from "vitest";

import { fetchRepositoryFileText } from "@/lib/github/release-api";
import { PUBLISH_CALLER_LOCAL_MISSING_MESSAGE, PUBLISH_VERSION_REUSABLE_PATH } from "@/lib/publish-flow/branch";
import { checkPublishReadiness } from "@/lib/publish-flow/readiness";

vi.mock("@/lib/github/release-api", () => ({ fetchRepositoryFileText: vi.fn() }));

const LOCAL_CALLER = `jobs:\n  bump:\n    uses: ./${PUBLISH_VERSION_REUSABLE_PATH}\n`;

function mockFiles(files: Record<string, string>) {
  vi.mocked(fetchRepositoryFileText).mockImplementation(async (_owner, _repo, path) =>
    path in files ? { kind: "found", text: files[path] } : { kind: "missing" },
  );
}

describe("checkPublishReadiness（ローカル参照の版上げcaller）", () => {
  beforeEach(() => vi.clearAllMocks());

  it("参照先のworkflowが無ければ公開できない", async () => {
    mockFiles({ ".github/workflows/release-flow-version.yml": LOCAL_CALLER });
    expect(await checkPublishReadiness("o", "r", "t")).toBe(PUBLISH_CALLER_LOCAL_MISSING_MESSAGE);
  });

  it("参照先があってもissue-labelsの参照タグが古ければ公開できない", async () => {
    mockFiles({
      ".github/workflows/release-flow-version.yml": LOCAL_CALLER,
      [PUBLISH_VERSION_REUSABLE_PATH]: "on: workflow_call\n",
      ".github/workflows/issue-labels.yml": "jobs:\n  l:\n    uses: o/r/.github/workflows/reusable-issue-labels.yml@workflows/v1\n",
    });
    expect(await checkPublishReadiness("o", "r", "t")).toContain("v1");
  });
});
