import { describe, expect, it } from "vitest";

import {
  buildMergeChecks,
  ciCell,
  cellsFromReleaseChange,
  cellsFromSummary,
  iosPrecheckCheck,
  type MergeCheckItem,
} from "@/lib/pull-request-merge-checks";
import { NO_RELEASE_CELLS } from "@/lib/release-candidate-checks";
import type { PullRequestSummary, ReleaseChangePullRequest } from "@/types/pull-request";

const changePr = (overrides: Partial<ReleaseChangePullRequest> = {}): ReleaseChangePullRequest => ({
  number: 10,
  title: "t",
  issueNumber: 5,
  isVersionBump: false,
  review: { reviewKind: "ok", reviewLabel: "問題なし", reviewedSha: "aaa" } as never,
  prHeadSha: "aaa",
  reviewUnavailable: false,
  mergeChecks: { ci: { state: "success" } },
  ...overrides,
});

const build = (pr: ReleaseChangePullRequest | null, release = NO_RELEASE_CELLS): MergeCheckItem[] =>
  buildMergeChecks({
    ...cellsFromReleaseChange(pr, "候補のCIは成功"),
    conflict: { mark: "●", state: "なし", tone: "ok", reason: null, target: "候補", evidence: null },
    release,
  });
const item = (items: MergeCheckItem[], key: string) => items.find((i) => i.key === key)!;

describe("buildMergeChecks", () => {
  it("追加取得が無い・失敗は取得不可で、成功と推測しない", () => {
    expect(item(build(changePr({ mergeChecks: undefined })), "ci")).toMatchObject({ state: "取得不可", tone: "warn" });
    expect(item(build(null), "code").state).toBe("取得不可");
  });

  it("コードレビューの省略・記録なし・取得不可・古い結果を区別する", () => {
    const code = (p: ReleaseChangePullRequest | null) => item(build(p), "code");
    expect(code(changePr({ review: { reviewKind: "skipped", reviewLabel: "", reviewedSha: "aaa" } as never })).state).toBe("省略");
    expect(code(changePr({ review: null })).state).toBe("未実施");
    expect(code(changePr({ reviewUnavailable: true })).state).toBe("取得不可");
    expect(code(changePr({ prHeadSha: "bbb" }))).toMatchObject({ state: "無効", tone: "warn" });
  });

  it("CIは個別PRの結果で、リリース候補のCIと混ぜない", () => {
    const ci = item(build(changePr({ mergeChecks: { ci: { state: "none" } } })), "ci");
    expect(ci.state).toBe("未実施");
    expect(ci.target).toContain("個別PR");
    expect(ci.reason).toContain("候補");
  });
});

describe("PRの概要（PR詳細・一覧・ブランチ）から作るセル", () => {
  const summary = (overrides: Record<string, unknown> = {}) =>
    ({
      number: 10,
      state: "open",
      merged: false,
      draft: false,
      ciState: "success",
      mergeable: true,
      headSha: "aaa",
      reviewVerdict: null,
      mergeJudgement: { aiReview: { state: "passed" } },
      ...overrides,
    }) as unknown as PullRequestSummary;

  it("レビュー本体の失敗は「失敗」のまま理由を付け、前段の失敗は「未実施」にする（#5261）", () => {
    const stopped = (job: string) =>
      summary({ mergeJudgement: { aiReview: { state: "failed" }, reviewStopped: { job, reason: "failed", url: null } } });
    expect(cellsFromSummary(stopped("claude-review")).code).toMatchObject({
      state: "失敗",
      tone: "bad",
      reason: "レビューのジョブ（claude-review）が途中で失敗し、判定が出ませんでした",
    });
    expect(cellsFromSummary(stopped("review-provider")).code).toMatchObject({ state: "未実施", tone: "warn" });
  });

  it("コンフリクトの有無・確認中を区別する", () => {
    expect(cellsFromSummary(summary()).conflict.state).toBe("なし");
    expect(cellsFromSummary(summary({ mergeable: false })).conflict).toMatchObject({ state: "あり", tone: "bad" });
    expect(cellsFromSummary(summary({ mergeable: null })).conflict).toMatchObject({ state: "確認中", tone: "warn" });
  });

  it("クローズ済みは対象外、CIの失敗・実行中・不明を区別する", () => {
    expect(cellsFromSummary(summary({ merged: true })).ci.state).toBe("対象外");
    expect(cellsFromSummary(summary({ ciState: "failure" })).ci.state).toBe("失敗");
    expect(cellsFromSummary(summary({ ciState: "pending" })).ci.state).toBe("実行中");
    expect(cellsFromSummary(summary({ ciState: "unknown" })).ci.state).toBe("取得不可");
  });

  it("CIが成功でも必須チェックが未成功なら「成功」と出さない（#5298）", () => {
    const missing = cellsFromSummary(
      summary({ unmetRequiredChecks: [{ name: "issue-deck/ci-gate", state: "missing", description: null }] }),
    ).ci;
    expect(missing).toMatchObject({ state: "必須待ち", tone: "run" });
    expect(missing.reason).toContain("issue-deck/ci-gate（未実行）");
    const failed = cellsFromSummary(
      summary({ unmetRequiredChecks: [{ name: "ios-precheck", state: "failure", description: "ビルド失敗" }] }),
    ).ci;
    expect(failed).toMatchObject({ state: "失敗", tone: "bad" });
    expect(failed.reason).toContain("ios-precheck（失敗: ビルド失敗）");
    expect(cellsFromSummary(summary({ unmetRequiredChecks: [] })).ci.state).toBe("成功");
    expect(cellsFromSummary(summary({ unmetRequiredChecks: null })).ci.state).toBe("成功");
    // CI自体が失敗・実行中なら、その状態を優先する
    expect(
      cellsFromSummary(
        summary({ ciState: "pending", unmetRequiredChecks: [{ name: "x", state: "missing", description: null }] }),
      ).ci.state,
    ).toBe("実行中");
  });

  it("レビュー実行中・省略・記録なしを区別し、headが進んだ判定は古い判定にする", () => {
    expect(cellsFromSummary(summary({ mergeJudgement: { aiReview: { state: "pending" } } })).code.state).toBe("実行中");
    expect(cellsFromSummary(summary({ mergeJudgement: { aiReview: { state: "none" } } })).code.state).toBe("未実施");
    const stale = cellsFromSummary(
      summary({ reviewVerdict: { reviewKind: "ok", reviewLabel: "", reviewedSha: "old" }, headSha: "new" }),
    );
    expect(stale.code).toMatchObject({ state: "古い判定", tone: "muted" });
  });

  it("判定したコミットと再レビューの進み具合を出す（#5210）", () => {
    const stale = cellsFromSummary(
      summary({
        reviewVerdict: { reviewKind: "changes-requested", reviewLabel: "要修正", reviewedSha: "a2629e66184490" },
        headSha: "d4da57c5ddcd13",
        mergeJudgement: { aiReview: { state: "skipped" }, reviewProgress: "queued" },
      }),
    );
    expect(stale.code.state).toBe("古い判定");
    expect(stale.code.target).toContain("a2629e6");
    expect(stale.code.target).toContain("d4da57c");
    expect(stale.code.reason).toContain("待ち行列");
    const current = cellsFromSummary(
      summary({
        reviewVerdict: { reviewKind: "changes-requested", reviewLabel: "要修正", reviewedSha: "d4da57c5ddcd13" },
        headSha: "d4da57c5ddcd13",
        mergeJudgement: { aiReview: { state: "passed" } },
      }),
    );
    expect(current.code.state).toBe("要修正");
    expect(current.code.target).toContain("d4da57c");
    // 待ち行列の新しいレビューは「実行中」と言わない
    expect(
      cellsFromSummary(summary({ mergeJudgement: { aiReview: { state: "pending" }, reviewProgress: "queued" } })).code.state,
    ).toBe("待機中");
  });

  it("ciCellのnoneは成功扱いにしない", () => {
    expect(ciCell("none")).toMatchObject({ state: "未実施", tone: "muted" });
  });
});

describe("iosPrecheckCheck（#4882）", () => {
  const result = (phase: "success" | "failure" | "running" | "waiting", sha = "a".repeat(40), description: string | null = null) => ({
    phase,
    description,
    sha,
    updatedAt: null,
  });

  it("headの結果を、記号と日本語の状態・検証したSHAつきで出す", () => {
    const cases = [
      ["success", "成功", "ok"],
      ["failure", "失敗", "bad"],
      ["running", "検証中", "run"],
      ["waiting", "検証待ち", "warn"],
    ] as const;
    for (const [phase, state, tone] of cases) {
      const item = iosPrecheckCheck({ headSha: "a".repeat(40), head: result(phase), previous: null });
      expect(item).toMatchObject({ key: "ios", shortLabel: "iOS", state, tone, common: false });
      expect(item.target).toContain("aaaaaaa");
    }
  });

  it("headに結果が無ければ、前回の成功を引き継がず未実施にする", () => {
    const item = iosPrecheckCheck({ headSha: "c".repeat(40), head: null, previous: result("success", "b".repeat(40)) });
    expect(item.state).toBe("未実施");
    expect(item.tone).toBe("muted");
    expect(item.reason).toContain("bbbbbbb");
    expect(item.reason).toContain("成功");
  });

  it("記録なし・取得中・クローズ済みを区別する", () => {
    expect(iosPrecheckCheck(null).state).toBe("記録なし");
    expect(iosPrecheckCheck("loading").state).toBe("取得中");
    expect(iosPrecheckCheck(null, { closed: true }).state).toBe("対象外");
  });
});
