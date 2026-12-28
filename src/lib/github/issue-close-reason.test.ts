import { beforeEach, describe, expect, it, vi } from "vitest";

import { replaceCloseReasonLabel } from "@/lib/github/issue-close-reason";
import * as api from "@/lib/github/issues-api";

vi.mock("@/lib/github/issues-api", () => ({
  addIssueLabels: vi.fn(),
  fetchIssueLabelNames: vi.fn(),
  fetchRepositoryLabelNames: vi.fn(),
  removeIssueLabel: vi.fn(),
}));

const run = (label: string | null) => replaceCloseReasonLabel("o", "r", 1, "t", label);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.fetchIssueLabelNames).mockResolvedValue([
    "30.bug",
    "91.Close: duplicate",
    "96.Close: completed",
  ]);
  vi.mocked(api.fetchRepositoryLabelNames).mockResolvedValue(new Set(["94.Close: wontfix"]));
});

describe("replaceCloseReasonLabel", () => {
  it("前回の理由ラベルだけを外し、今回の1枚を付ける", async () => {
    await run("94.Close: wontfix");
    expect(vi.mocked(api.removeIssueLabel).mock.calls.map((call) => call[4])).toEqual([
      "91.Close: duplicate",
      "96.Close: completed",
    ]);
    expect(api.addIssueLabels).toHaveBeenCalledWith("o", "r", 1, "t", ["94.Close: wontfix"]);
  });

  it("理由なし（完了）でも前回の分を外す", async () => {
    await run(null);
    expect(api.removeIssueLabel).toHaveBeenCalledTimes(2);
    expect(api.addIssueLabels).not.toHaveBeenCalled();
  });

  it("リポジトリに定義が無いラベルは付けない", async () => {
    await run("97.Close: wrong-repository");
    expect(api.addIssueLabels).not.toHaveBeenCalled();
  });

  it("GitHubの失敗でクローズを巻き込まない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(api.fetchIssueLabelNames).mockRejectedValue(new Error("boom"));
    await expect(run(null)).resolves.toBeUndefined();
  });
});
