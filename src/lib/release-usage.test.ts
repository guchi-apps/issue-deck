import { describe, expect, it } from "vitest";

import {
  applyIncludedIssueCosts,
  attributeReleaseEntry,
  mergeReleaseRows,
  parseReleaseTranscript,
  type ReleaseRecord,
} from "@/lib/release-usage";
import { createUsageIssue, type SessionUsageEntry } from "@/lib/session-usage-view";

const REVIEW =
  "/home/u/.claude/projects/-tmp-issue-deck-release-review-sample-app-1210-6866f051d51d/s.jsonl";
const FIX =
  "/home/u/.claude/projects/-tmp-issue-deck-release-fix-sample-app-release-12-AbC123-repo/s.jsonl";

function record(overrides: Partial<ReleaseRecord> = {}): ReleaseRecord {
  return {
    repositoryFullName: "example/sample-app",
    sequence: 12,
    pullRequestNumber: 1210,
    version: "1.8.0",
    branch: "release/12",
    status: "done",
    contents: { issues: [1201, 1204] },
    createdAt: new Date("2026-01-10T00:00:00Z"),
    finishedAt: new Date("2026-01-10T01:00:00Z"),
    ...overrides,
  };
}

function entry(overrides: Partial<SessionUsageEntry>): SessionUsageEntry {
  return { kind: "release-fix", repository: null, prNumber: null, ...overrides } as SessionUsageEntry;
}

describe("parseReleaseTranscript", () => {
  it("全体レビューと自動修正の番号を読む", () => {
    expect(parseReleaseTranscript(REVIEW)).toEqual({ kind: "review", repositorySlug: "sample-app", prNumber: 1210 });
    expect(parseReleaseTranscript(FIX)).toEqual({ kind: "fix", repositorySlug: "sample-app", sequence: 12 });
  });

  it("番号の無い旧来の作業フォルダはnull", () => {
    expect(parseReleaseTranscript("/p/-tmp-issue-deck-release-fix-job-AbC123-repo/s.jsonl")).toBeNull();
  });
});

describe("attributeReleaseEntry", () => {
  const saved = (releaseRepository: string) => ({ transcript: FIX, releaseRepository, releaseSequence: 12 });
  const label = (fullName: string) => fullName;

  it("旧い行は、候補が1つなら公開PRとリポジトリを補う", () => {
    expect(attributeReleaseEntry(entry({}), { transcript: FIX }, [record()])).toMatchObject({
      repository: "sample-app",
      prNumber: 1210,
    });
  });

  it("ownerが違う同名リポジトリは、保存したowner/repoの公開にだけ結び付ける", () => {
    const records = [record(), record({ repositoryFullName: "other/sample-app", pullRequestNumber: 7 })];
    expect(attributeReleaseEntry(entry({}), saved("other/sample-app"), records, label)).toMatchObject({
      repository: "other/sample-app",
      prNumber: 7,
    });
    expect(attributeReleaseEntry(entry({}), saved("example/sample-app"), records, label)).toMatchObject({
      repository: "example/sample-app",
      prNumber: 1210,
    });
    expect(attributeReleaseEntry(entry({}), { transcript: FIX }, records)).toBeNull();
  });

  it("パス上で同じ文字列になるリポジトリも混ぜない", () => {
    const records = [record(), record({ repositoryFullName: "example/sample.app", pullRequestNumber: 8 })];
    expect(attributeReleaseEntry(entry({}), saved("example/sample.app"), records)).toMatchObject({
      repository: "sample.app",
      prNumber: 8,
    });
    expect(attributeReleaseEntry(entry({}), { transcript: FIX }, records)).toBeNull();
  });

  it("保存したowner/repoと公開番号の両方が一致しなければ外す", () => {
    expect(attributeReleaseEntry(entry({}), saved("other/sample-app"), [record()])).toBeNull();
    expect(attributeReleaseEntry(entry({}), saved("example/sample-app"), [record({ sequence: 3 })])).toBeNull();
  });

  it("全体レビューはPR番号を補う", () => {
    const review = entry({ kind: "release-review", repository: "sample-app" });
    expect(attributeReleaseEntry(review, { transcript: REVIEW }, [])).toMatchObject({ prNumber: 1210 });
  });

  it("ほかの種別は変えない", () => {
    const other = entry({ kind: "other" });
    expect(attributeReleaseEntry(other, { transcript: FIX }, [record()])).toBe(other);
  });
});

describe("mergeReleaseRows", () => {
  const since = new Date("2026-01-09T00:00:00Z").getTime();

  it("作業の記録がある行に公開の情報を付け、無い公開は行を足す", () => {
    const worked = createUsageIssue({
      repository: "sample-app",
      issueNumber: null,
      prNumber: 1210,
      latestStartedAt: "2026-01-10T00:30:00.000Z",
    });
    const rows = mergeReleaseRows(
      [worked],
      [record(), record({ sequence: 11, pullRequestNumber: 1198, version: null, branch: "release/11" })],
      since,
    );
    expect(rows.map((row) => [row.prNumber, row.title])).toEqual([
      [1210, "v1.8.0 の公開（release/12）"],
      [1198, "公開（release/11）"],
    ]);
    expect(rows[0].release?.includedIssues.map((i) => i.issueNumber)).toEqual([1201, 1204]);
  });

  it("中止した公開と期間外の公開は、記録が無ければ足さない", () => {
    const rows = mergeReleaseRows(
      [],
      [
        record({ status: "cancelled" }),
        record({ pullRequestNumber: 900, finishedAt: new Date("2026-01-01T00:00:00Z") }),
      ],
      since,
    );
    expect(rows).toEqual([]);
  });

  it("含まれるIssueの金額は金額の多い順に並べ、記録の無いものはnullのままにする", () => {
    const rows = mergeReleaseRows([], [record()], since);
    applyIncludedIssueCosts(rows, new Map([["sample-app#1204", 3.5]]));
    expect(rows[0].release?.includedIssues).toEqual([
      { issueNumber: 1204, title: null, costUsd: 3.5 },
      { issueNumber: 1201, title: null, costUsd: null },
    ]);
    expect(rows[0].release?.includedCostUsd).toBe(3.5);
    expect(rows[0].costUsd).toBe(0);
  });
});
