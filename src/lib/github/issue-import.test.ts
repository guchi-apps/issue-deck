import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchIssue = vi.fn();
const upsertIssueFromWebhookPayload = vi.fn();

vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn(async () => "token") }));
vi.mock("@/lib/github/issues-api", () => ({
  get fetchIssue() {
    return fetchIssue;
  },
}));
vi.mock("@/lib/github/sync-issues", () => ({
  get upsertIssueFromWebhookPayload() {
    return upsertIssueFromWebhookPayload;
  },
}));

import { importIssueByNumber } from "@/lib/github/issue-import";

const REPOSITORY = {
  id: "repo-1",
  ownerLogin: "guchi-apps",
  name: "issue-deck",
  fullName: "guchi-apps/issue-deck",
  installation: { installationId: 42 },
};
const RAW = { id: 999, number: 12, html_url: "https://github.com/guchi-apps/issue-deck/issues/12" };

beforeEach(() => {
  fetchIssue.mockReset().mockResolvedValue(RAW);
  upsertIssueFromWebhookPayload.mockReset().mockResolvedValue(undefined);
});

describe("importIssueByNumber", () => {
  it("このリポジトリのIssueなら取り込み、GitHub IDを返す", async () => {
    await expect(importIssueByNumber(REPOSITORY, 12)).resolves.toBe(BigInt(999));
    expect(upsertIssueFromWebhookPayload).toHaveBeenCalledWith("repo-1", RAW);
  });

  it.each([
    ["存在しない", null],
    ["PRの番号", { ...RAW, pull_request: {} }],
    ["移動済み", { ...RAW, number: 3, html_url: "https://github.com/guchi-apps/dayspan/issues/3" }],
  ])("%sなら取り込まずnullを返す", async (_name, raw) => {
    fetchIssue.mockResolvedValue(raw);

    await expect(importIssueByNumber(REPOSITORY, 12)).resolves.toBeNull();
    expect(upsertIssueFromWebhookPayload).not.toHaveBeenCalled();
  });
});
