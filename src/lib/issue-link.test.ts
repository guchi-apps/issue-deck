import { describe, expect, it } from "vitest";

import { issueDetailDashboardPath, issueLinkPath, parseIssueLink } from "@/lib/issue-link";

describe("parseIssueLink", () => {
  it("owner・repo・番号を読む", () => {
    expect(parseIssueLink({ owner: "guchi-apps", repo: "morrow", number: "1312" })).toEqual({
      owner: "guchi-apps",
      repo: "morrow",
      number: 1312,
    });
  });

  it.each([
    { owner: "-bad", repo: "morrow", number: "1" },
    { owner: "evil.example", repo: "morrow", number: "1" },
    { owner: "guchi-apps", repo: "..", number: "1" },
    { owner: "guchi-apps", repo: "a%2Fb", number: "1" },
    { owner: "guchi-apps", repo: "morrow", number: "0" },
    { owner: "guchi-apps", repo: "morrow", number: "01" },
    { owner: "guchi-apps", repo: "morrow", number: "1e3" },
    { owner: "guchi-apps", repo: "morrow", number: "9999999999" },
  ])("形の正しくない値はnull: %o", (params) => {
    expect(parseIssueLink(params)).toBeNull();
  });
});

describe("パスの組み立て", () => {
  it("入口のパスを作る", () => {
    expect(issueLinkPath({ owner: "guchi-apps", repo: "morrow", number: 1312 })).toBe(
      "/issues/guchi-apps/morrow/1312",
    );
  });

  it("PC・スマホの両方で詳細が開くURLを作る", () => {
    expect(issueDetailDashboardPath(BigInt(6022306920))).toBe(
      "/dashboard?issue=6022306920&mscreen=issue-detail&missue=6022306920",
    );
  });
});
