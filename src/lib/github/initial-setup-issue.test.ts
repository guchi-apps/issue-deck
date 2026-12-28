import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchOpenIssuesForRepo = vi.fn();
const createIssue = vi.fn();

vi.mock("@/lib/github/issues-api", () => ({
  get fetchOpenIssuesForRepo() {
    return fetchOpenIssuesForRepo;
  },
  get createIssue() {
    return createIssue;
  },
}));

import { ensureInitialSetupIssue } from "@/lib/github/initial-setup-issue";
import { INITIAL_SETUP_ISSUE_TITLE } from "@/lib/workflow-initial-setup";

const URL = "https://github.com/guchi-apps/sample/issues/3";

describe("ensureInitialSetupIssue（#6578）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchOpenIssuesForRepo.mockResolvedValue([]);
    createIssue.mockResolvedValue({ number: 3, html_url: URL });
  });

  it("openな導入Issueが無ければ1件作る", async () => {
    await expect(ensureInitialSetupIssue("guchi-apps/sample", "token")).resolves.toEqual({
      number: 3,
      url: URL,
      created: true,
    });
    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it("同じタイトルのopenなIssueがあれば作らない", async () => {
    fetchOpenIssuesForRepo.mockResolvedValue([{ number: 3, title: INITIAL_SETUP_ISSUE_TITLE, html_url: URL }]);
    const result = await ensureInitialSetupIssue("guchi-apps/sample", "token");
    expect(result.created).toBe(false);
    expect(createIssue).not.toHaveBeenCalled();
  });

  it("同時に押されても1件しか作らない", async () => {
    await Promise.all([
      ensureInitialSetupIssue("guchi-apps/sample", "token"),
      ensureInitialSetupIssue("guchi-apps/sample", "token"),
    ]);
    expect(createIssue).toHaveBeenCalledTimes(1);
  });
});
