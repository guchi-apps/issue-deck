import { describe, expect, it } from "vitest";

import {
  applyOptimisticMerges,
  classifyPullRequest,
  computePullRequestNavCounts,
  extractLinkedIssueNumber,
  extractLinkedIssueNumbers,
  filterPullRequestsByView,
  groupPullRequestsByRepository,
  canMergeFromDeck,
  isMergeJudgementPending,
  mergeJudgementLabel,
  mergeJudgementReason,
  mergeWarnings,
  pullRequestsAwaitingUserMerge,
  pullRequestsCountedAsCheckUser,
  pullRequestsWaitingForMergeChecks,
  checkUserIssueKeys,
  isIssueAwaitingMerge,
  mergePendingIssueKeys,
  isLinkedIssueListed,
  splitSnoozedPullRequests,
  requiresUserMerge,
  resolvePullRequestHeader,
  resolvePullRequestViewFor,
  filterMergePendingIncludingRelease,
  sortOpenPullRequests,
  sortPullRequestsByUpdated,
} from "@/lib/pull-request-list";
import { AI_REVIEW_NONE } from "@/lib/github/check-rollup";
import type { PullRequestReviewVerdict } from "@/lib/github/pull-request-review-verdict";
import { buildSnoozeMap } from "@/lib/snooze";
import type { PullRequestSummary } from "@/types/pull-request";

function pullRequest(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  return {
    ciRunId: null,
    ciChecks: [],
    id: "guchi-apps/issue-deck#1",
    repositoryFullName: "guchi-apps/issue-deck",
    repositoryPrivate: false,
    number: 1,
    title: "タイトル",
    htmlUrl: "https://github.com/guchi-apps/issue-deck/pull/1",
    authorLogin: "claude",
    draft: false,
    state: "open",
    merged: false,
    mergedAt: null,
    baseRef: "develop",
    headRef: "issue-1",
    headSha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
    kind: "issue",
    linkedIssueNumber: 1,
    linkedIssueNumbers: [],
    autoMergeEnabled: false,
    linkedIssueCheckUser: false,
    linkedIssueCheckReason: null,
    ciState: "success",
    mergeJudgement: { state: "unknown", step: null, runUrl: null, aiReview: AI_REVIEW_NONE },
    mergeable: null,
    repairWorkflowAvailability: {},
    repairRun: null,
    reviewVerdict: null,
    releaseVerification: null,
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
    ...overrides,
  };
}

/** 対応Issueを持たないdevelop→mainのリリースPR。`requiresUserMerge`が`kind`だけで真になる */
function releasePullRequest(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  return pullRequest({
    kind: "release",
    baseRef: "main",
    headRef: "develop",
    linkedIssueNumber: null,
    reviewVerdict: null,
    ...overrides,
  });
}

describe("classifyPullRequest", () => {
  it("develop→mainはリリースPRとして扱う", () => {
    expect(classifyPullRequest({ baseRef: "main", headRef: "develop" })).toBe("release");
  });

  it("release-main/vX.Y.Z→mainはリリースPRとして扱う（#2117の固定ブランチ）", () => {
    expect(classifyPullRequest({ baseRef: "main", headRef: "release-main/v2.19.0" })).toBe(
      "release",
    );
  });

  it("リリース用の固定ブランチはバージョンバンプPRと取り違えない", () => {
    // `release/v`（バンプPR）と接頭辞が重ならないことの回帰テスト。重なると
    // classifyPullRequestの判定順でリリースPRがversion-bumpに落ちる
    expect(classifyPullRequest({ baseRef: "develop", headRef: "release-main/v2.19.0" })).toBe(
      "other",
    );
  });

  it("release/vX.Y.Zブランチはバージョンバンプとして扱う", () => {
    expect(classifyPullRequest({ baseRef: "develop", headRef: "release/v2.19.0" })).toBe(
      "version-bump",
    );
  });

  it("issue-<番号>ブランチは実装PRとして扱う", () => {
    expect(classifyPullRequest({ baseRef: "develop", headRef: "issue-1058" })).toBe("issue");
  });

  it("規約から外れたブランチはotherになる", () => {
    expect(classifyPullRequest({ baseRef: "develop", headRef: "feature/foo" })).toBe("other");
    // issue-<番号>の前後に余計な文字が付くものは実装PRとみなさない
    expect(classifyPullRequest({ baseRef: "develop", headRef: "issue-1058-fix" })).toBe("other");
  });
});

describe("extractLinkedIssueNumber", () => {
  it("ブランチ名を最優先で使う", () => {
    expect(
      extractLinkedIssueNumber({ headRef: "issue-1058", title: "#999 の対応", body: null }),
    ).toBe(1058);
  });

  it("ブランチ名から取れない場合はタイトルの#参照を使う", () => {
    expect(
      extractLinkedIssueNumber({ headRef: "feature/foo", title: "#624 の対応", body: "#625" }),
    ).toBe(624);
  });

  it("タイトルに無ければ本文の#参照を使う", () => {
    expect(
      extractLinkedIssueNumber({ headRef: "feature/foo", title: "PRのタイトル", body: "対応Issue: #625" }),
    ).toBe(625);
  });

  it("手掛かりが無ければnullを返す", () => {
    expect(
      extractLinkedIssueNumber({ headRef: "release/v2.19.0", title: "v2.19.0", body: null }),
    ).toBeNull();
  });
});

describe("extractLinkedIssueNumbers", () => {
  it("他リポジトリへの参照（owner/repo#番号）は自リポジトリのIssueとして拾わない（#4529）", () => {
    expect(
      extractLinkedIssueNumbers({
        headRef: "fix/x",
        title: "guchi-apps/vps#124 の件",
        body: "see guchi-apps/docs#5 and #7",
      }),
    ).toEqual([7]);
  });

  it("参照をすべて確度の高い順に返す（ブランチ名→タイトル→本文）", () => {
    expect(
      extractLinkedIssueNumbers({
        headRef: "issue-1058",
        title: "#624 と #625 をまとめて直す",
        body: "対応Issue: #625 #700",
      }),
    ).toEqual([1058, 624, 625, 700]);
  });

  it("同じ番号は1度だけ返す", () => {
    expect(
      extractLinkedIssueNumbers({ headRef: "issue-624", title: "#624 の対応", body: "#624" }),
    ).toEqual([624]);
  });

  it("手掛かりが無ければ空配列を返す", () => {
    expect(
      extractLinkedIssueNumbers({ headRef: "release/v2.19.0", title: "v2.19.0", body: null }),
    ).toEqual([]);
  });
});

describe("sortOpenPullRequests", () => {
  it("作成が古い順に並べる", () => {
    const sorted = sortOpenPullRequests([
      pullRequest({ number: 2, createdAt: "2026-08-03T00:00:00Z" }),
      pullRequest({ number: 1, createdAt: "2026-08-01T00:00:00Z" }),
      pullRequest({ number: 3, createdAt: "2026-08-02T00:00:00Z" }),
    ]);
    expect(sorted.map((pr) => pr.number)).toEqual([1, 3, 2]);
  });

  it("元の配列を破壊しない", () => {
    const input = [
      pullRequest({ number: 2, createdAt: "2026-08-03T00:00:00Z" }),
      pullRequest({ number: 1, createdAt: "2026-08-01T00:00:00Z" }),
    ];
    sortOpenPullRequests(input);
    expect(input.map((pr) => pr.number)).toEqual([2, 1]);
  });
});

describe("sortPullRequestsByUpdated", () => {
  it("更新が新しい順に並べる", () => {
    const sorted = sortPullRequestsByUpdated([
      pullRequest({ number: 2, updatedAt: "2026-08-03T00:00:00Z" }),
      pullRequest({ number: 1, updatedAt: "2026-08-01T00:00:00Z" }),
      pullRequest({ number: 3, updatedAt: "2026-08-02T00:00:00Z" }),
    ]);
    expect(sorted.map((pr) => pr.number)).toEqual([2, 3, 1]);
  });

  it("元の配列を破壊しない", () => {
    const input = [
      pullRequest({ number: 1, updatedAt: "2026-08-01T00:00:00Z" }),
      pullRequest({ number: 2, updatedAt: "2026-08-03T00:00:00Z" }),
    ];
    sortPullRequestsByUpdated(input);
    expect(input.map((pr) => pr.number)).toEqual([1, 2]);
  });
});

describe("filterPullRequestsByView", () => {
  // 共通知識の反映PRは専用メニュー「共通知識」で扱う（#3082）
  it("共通知識の反映PRは実行中・マージ待ちから外し、すべてのPRには残す", () => {
    const promotion = (number: number, ciState: PullRequestSummary["ciState"]) =>
      pullRequest({
        number,
        repositoryFullName: "guchi-apps/docs",
        headRef: "knowledge/promote-20260918-223656",
        baseRef: "main",
        kind: "other",
        ciState,
      });
    const pullRequests = [
      pullRequest({ number: 1, ciState: "success" }),
      promotion(2, "success"),
      promotion(3, "pending"),
    ];

    expect(filterPullRequestsByView(pullRequests, "completed").map((pr) => pr.number)).toEqual([1]);
    expect(filterPullRequestsByView(pullRequests, "in-progress")).toEqual([]);
    expect(filterPullRequestsByView(pullRequests, "all").map((pr) => pr.number)).toEqual([1, 2, 3]);
  });

  it("他のリポジトリの同名ブランチは外さない", () => {
    const pullRequests = [
      pullRequest({ number: 1, headRef: "knowledge/promote-20260918-223656", ciState: "success" }),
    ];

    expect(filterPullRequestsByView(pullRequests, "completed")).toHaveLength(1);
  });

  // 「すべてのPR」はマージ済み・クローズ済みを含めるのをやめた（#1613）
  it("allはopenなPRだけを返す", () => {
    const pullRequests = [
      pullRequest({ number: 1 }),
      pullRequest({ number: 2, state: "closed", merged: true, ciState: "unknown" }),
    ];
    expect(filterPullRequestsByView(pullRequests, "all").map((pr) => pr.number)).toEqual([1]);
  });

  it("完了はCIが確定したopenなPRだけを返す", () => {
    const pullRequests = [
      pullRequest({ number: 1, ciState: "success" }),
      pullRequest({ number: 2, ciState: "failure" }),
      pullRequest({ number: 3, ciState: "pending" }),
      pullRequest({ number: 4, ciState: "unknown" }),
      pullRequest({ number: 5, draft: true, ciState: "unknown" }),
    ];
    expect(filterPullRequestsByView(pullRequests, "completed").map((pr) => pr.number)).toEqual([
      1, 2,
    ]);
  });

  // 判定ワークフローのcheck-runはCI状態の集約から外してあるため（#1799）、Claudeがレビュー
  // している最中でも`ciState`は`success`のまま。押せる操作が無いので「実行中」側へ入れる。
  it("マージ可否の判定中はCI通過でも完了に入れない（#2283）", () => {
    const pullRequests = [
      pullRequest({ number: 1, ciState: "success" }),
      pullRequest({
        number: 2,
        ciState: "success",
        mergeJudgement: {
          state: "pending",
          step: "claude-review",
          runUrl: "https://github.com/guchi-apps/issue-deck/actions/runs/1",
          aiReview: AI_REVIEW_NONE,
        },
      }),
    ];

    expect(filterPullRequestsByView(pullRequests, "completed").map((pr) => pr.number)).toEqual([1]);
    expect(filterPullRequestsByView(pullRequests, "in-progress").map((pr) => pr.number)).toEqual([
      2,
    ]);
  });

  // 判定はCIと並行に走り、`wait-for-ci`はCIのconclusionを見ずに抜ける（#2066）ため、CIが
  // 落ちた後も判定が終わるまでの数分は`pending`のまま。ここで外すとベルの赤い「チェック失敗」が
  // その間だけ消える。判定の結果によらず人が直すしかないので「マージ待ち」に残す。
  it("CI失敗は判定中でも完了に残す（#2283）", () => {
    const pullRequests = [
      pullRequest({
        number: 1,
        ciState: "failure",
        mergeJudgement: {
          state: "pending",
          step: "claude-review",
          runUrl: null,
          aiReview: AI_REVIEW_NONE,
        },
      }),
    ];

    expect(filterPullRequestsByView(pullRequests, "completed").map((pr) => pr.number)).toEqual([1]);
    expect(filterPullRequestsByView(pullRequests, "in-progress")).toEqual([]);
  });

  // 判定のcheck-runが1件も無いリポジトリ（ワークフロー未配布・起動前）まで巻き込まない。
  it("判定がsettled・unknownのPRは今までどおり完了に入る（#2283）", () => {
    const pullRequests = [
      pullRequest({
        number: 1,
        ciState: "success",
        mergeJudgement: { state: "settled", step: null, runUrl: null, aiReview: AI_REVIEW_NONE },
      }),
      pullRequest({ number: 2, ciState: "success" }),
    ];

    expect(filterPullRequestsByView(pullRequests, "completed").map((pr) => pr.number)).toEqual([
      1, 2,
    ]);
  });

  // ドラフトはCI状態を取得していないので常にunknown。CI状態を取得したが確定していないPRと
  // 同じく「まだ判断できない」ため処理中側へ入れる。
  it("処理中はCI待ち・CI状態不明・ドラフトを返す", () => {
    const pullRequests = [
      pullRequest({ number: 1, ciState: "success" }),
      pullRequest({ number: 2, ciState: "failure" }),
      pullRequest({ number: 3, ciState: "pending" }),
      pullRequest({ number: 4, ciState: "unknown" }),
      pullRequest({ number: 5, draft: true, ciState: "unknown" }),
      pullRequest({ number: 6, draft: true, ciState: "success" }),
    ];
    expect(filterPullRequestsByView(pullRequests, "in-progress").map((pr) => pr.number)).toEqual([
      3, 4, 5, 6,
    ]);
  });

  it("処理中と完了でopenなPRを過不足なく二分する", () => {
    const pullRequests = [
      pullRequest({ number: 1, ciState: "success" }),
      pullRequest({ number: 2, ciState: "pending" }),
      pullRequest({ number: 3, draft: true, ciState: "unknown" }),
      pullRequest({ number: 4, ciState: "failure" }),
      // closedはどちらにも入らない（母集団はopenのみ）
      pullRequest({ number: 5, state: "closed", merged: true, ciState: "unknown" }),
    ];
    const inProgress = filterPullRequestsByView(pullRequests, "in-progress");
    const completed = filterPullRequestsByView(pullRequests, "completed");

    expect([...inProgress, ...completed].map((pr) => pr.number).sort()).toEqual([1, 2, 3, 4]);
  });
});

describe("resolvePullRequestViewFor（#5024）", () => {
  it("本番リリースPR（リリース候補・バンプ・本番復旧）は「PR：本番リリース」", () => {
    expect(resolvePullRequestViewFor(pullRequest({ kind: "release", baseRef: "main" }))).toBe("release");
    expect(resolvePullRequestViewFor(pullRequest({ kind: "version-bump" }))).toBe("release");
    expect(
      resolvePullRequestViewFor(
        pullRequest({ kind: "other", baseRef: "main", headRef: "deploy-recovery/run-1" }),
      ),
    ).toBe("release");
  });

  it("それ以外は、どのPRも載る「PR一覧」", () => {
    expect(resolvePullRequestViewFor(pullRequest({}))).toBe("all");
  });

  it("選んだビューの一覧に、そのPRが必ず含まれる", () => {
    const pullRequests = [
      pullRequest({ number: 1, kind: "release", baseRef: "main" }),
      pullRequest({ number: 2, ciState: "pending" }),
      pullRequest({ number: 3, ciState: "success" }),
    ];
    for (const pr of pullRequests) {
      expect(filterPullRequestsByView(pullRequests, resolvePullRequestViewFor(pr))).toContain(pr);
    }
  });
});

describe("computePullRequestNavCounts", () => {
  it("実行中・完了の件数を数え、すべてのPRはopenな全件を数える（#1613）", () => {
    const counts = computePullRequestNavCounts(
      [
        pullRequest({ number: 1, ciState: "success" }),
        pullRequest({ number: 2, ciState: "failure" }),
        pullRequest({ number: 3, ciState: "pending" }),
        pullRequest({ number: 4, draft: true, ciState: "unknown" }),
        pullRequest({ number: 5, state: "closed", merged: true, ciState: "unknown" }),
      ],
      true,
    );

    expect(counts).toEqual({ all: 4, "in-progress": 2, completed: 2, release: 0 });
  });

  it("マージ可否の判定中のPRは実行中側に数える（#2283）", () => {
    const counts = computePullRequestNavCounts(
      [
        pullRequest({ number: 1, ciState: "success" }),
        pullRequest({
          number: 2,
          ciState: "success",
          mergeJudgement: {
            state: "pending",
            step: "claude-review",
            runUrl: null,
            aiReview: AI_REVIEW_NONE,
          },
        }),
      ],
      true,
    );

    expect(counts).toEqual({ all: 2, "in-progress": 1, completed: 1, release: 0 });
  });

  it("未取得のときは読み込み中、取得に失敗していれば失敗にする（#6667）", () => {
    expect(computePullRequestNavCounts([], false)).toEqual({
      all: "loading",
      "in-progress": "loading",
      completed: "loading",
      release: "loading",
    });
    expect(computePullRequestNavCounts([], false, true).all).toBe("failed");
  });

  it("取得済みでPRが1件も無ければ0を出す", () => {
    expect(computePullRequestNavCounts([], true)).toEqual({
      all: 0,
      "in-progress": 0,
      completed: 0,
      release: 0,
    });
  });

  it("本番リリースPRは通常の3ビューから外し、本番リリースだけに数える（#4542）", () => {
    const prs = [
      pullRequest({ number: 1, ciState: "success" }),
      releasePullRequest({ number: 2, ciState: "success" }),
      pullRequest({ number: 3, headRef: "deploy-recovery/1-2-abc", baseRef: "main", kind: "other" }),
    ];
    expect(computePullRequestNavCounts(prs, true)).toEqual({
      all: 1,
      "in-progress": 0,
      completed: 1,
      release: 2,
    });
  });

  // クローズ済みまで取得した結果を渡しても、openなPRしか数えないので値は変わらない。
  it("母集団にクローズ済みが含まれていても件数は変わらない", () => {
    const openOnly = [pullRequest({ number: 1, ciState: "success" })];
    const withClosed = [
      ...openOnly,
      pullRequest({ number: 2, state: "closed", merged: true, ciState: "unknown" }),
      pullRequest({ number: 3, state: "closed", merged: false, ciState: "unknown" }),
    ];

    expect(computePullRequestNavCounts(withClosed, true)).toEqual(
      computePullRequestNavCounts(openOnly, true),
    );
  });
});

describe("groupPullRequestsByRepository", () => {
  it("最も古いPRを持つリポジトリを先頭に並べる", () => {
    const groups = groupPullRequestsByRepository(
      [
        pullRequest({
          repositoryFullName: "guchi-apps/dayspan",
          number: 10,
          createdAt: "2026-08-05T00:00:00Z",
        }),
        pullRequest({
          repositoryFullName: "guchi-apps/issue-deck",
          number: 20,
          createdAt: "2026-08-01T00:00:00Z",
        }),
        pullRequest({
          repositoryFullName: "guchi-apps/dayspan",
          number: 11,
          createdAt: "2026-08-02T00:00:00Z",
        }),
      ],
      "in-progress",
    );

    // dayspanの最古は08-02、issue-deckの最古は08-01なのでissue-deckが先
    expect(groups.map((group) => group.repositoryFullName)).toEqual([
      "guchi-apps/issue-deck",
      "guchi-apps/dayspan",
    ]);
    expect(groups[1].pullRequests.map((pr) => pr.number)).toEqual([11, 10]);
  });

  // 全てのPRビューはマージ済みを含むため、作成が古い順だと完了済みの古いPRが先頭を占める（#1312）
  it("全てのPRビューでは更新が新しい順に並べる", () => {
    const groups = groupPullRequestsByRepository(
      [
        pullRequest({
          repositoryFullName: "guchi-apps/dayspan",
          number: 10,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-08-05T00:00:00Z",
        }),
        pullRequest({
          repositoryFullName: "guchi-apps/issue-deck",
          number: 20,
          createdAt: "2025-01-01T00:00:00Z",
          updatedAt: "2026-08-01T00:00:00Z",
        }),
        pullRequest({
          repositoryFullName: "guchi-apps/dayspan",
          number: 11,
          createdAt: "2026-02-01T00:00:00Z",
          updatedAt: "2026-08-02T00:00:00Z",
        }),
      ],
      "all",
    );

    expect(groups.map((group) => group.repositoryFullName)).toEqual([
      "guchi-apps/dayspan",
      "guchi-apps/issue-deck",
    ]);
    expect(groups[0].pullRequests.map((pr) => pr.number)).toEqual([10, 11]);
  });
});

describe("pullRequestsAwaitingUserMerge", () => {
  // 対応Issueを持たないリリースPRも、対応Issueが確認待ちに並ぶdevelop向けPRも返す（#1613・#3345）
  it("対応Issueの有無を問わずマージ待ちPRを返す", () => {
    const release = pullRequest({
      number: 100,
      kind: "release",
      baseRef: "main",
      headRef: "develop",
      linkedIssueNumber: null,
    });
    const listed = pullRequest({
      number: 101,
      linkedIssueNumber: 1590,
      linkedIssueCheckReason: "merge",
      linkedIssueCheckUser: true,
    });
    const notListed = pullRequest({
      number: 102,
      linkedIssueNumber: 1600,
      linkedIssueCheckReason: "merge",
      linkedIssueCheckUser: true,
    });

    const result = pullRequestsAwaitingUserMerge([release, listed, notListed]);

    expect(result.map((pr) => pr.number)).toEqual([100, 101, 102]);
  });

  it("マージ待ちでないPRは返さない", () => {
    const result = pullRequestsAwaitingUserMerge(
      [
        pullRequest({ number: 1, linkedIssueCheckUser: false }),
        pullRequest({ number: 2, autoMergeEnabled: true, linkedIssueCheckUser: true }),
        pullRequest({ number: 3, state: "closed", merged: true, linkedIssueCheckUser: true }),
      ],
    );

    expect(result).toEqual([]);
  });

  // Issueの本題（#2081）。CIが回っている間はGitHubがマージを弾き、判定中は画面が
  // マージボタンを無効化するため、並べても開いた先に押せる操作が無い
  it("CI実行中・判定中のPRは返さない", () => {
    const result = pullRequestsAwaitingUserMerge(
      [
        releasePullRequest({ number: 1, ciState: "pending" }),
        releasePullRequest({
          number: 2,
          mergeJudgement: { state: "pending", step: "claude-review", runUrl: null, aiReview: AI_REVIEW_NONE },
        }),
        releasePullRequest({ number: 3 }),
      ],
    );

    expect(result.map((pr) => pr.number)).toEqual([3]);
  });

  // 待っても解消せず、人が動くしかないもの。CI失敗は確認ダイアログを挟めばマージでき、
  // コンフリクトは「コンフリクトを自動解消」の入口になる
  it("CI失敗・コンフリクト・CI状態不明のPRは返す", () => {
    const result = pullRequestsAwaitingUserMerge(
      [
        releasePullRequest({ number: 1, ciState: "failure" }),
        releasePullRequest({ number: 2, mergeable: false }),
        releasePullRequest({ number: 3, ciState: "unknown" }),
      ],
    );

    expect(result.map((pr) => pr.number)).toEqual([1, 2, 3]);
  });

});

describe("pullRequestsCountedAsCheckUser", () => {
  // 対応Issueが並んでいるPRはそのIssueとして数えているため、件数へ足さない（#1713・#3345）
  it("対応Issueが確認待ちに並んでいるPRを除く", () => {
    const result = pullRequestsCountedAsCheckUser(
      [
        releasePullRequest({ number: 100 }),
        pullRequest({ number: 101, linkedIssueNumber: 1590 }),
        pullRequest({ number: 102, linkedIssueNumber: 1600 }),
      ],
      checkUserIssueKeys([{ repositoryFullName: "guchi-apps/issue-deck", number: 1590 }]),
    );

    expect(result.map((pr) => pr.number)).toEqual([100, 102]);
  });

  // リポジトリが違えば同じ番号でも別のIssue
  it("重複の判定はリポジトリと番号の組で行う", () => {
    const result = pullRequestsCountedAsCheckUser(
      [pullRequest({ number: 5, linkedIssueNumber: 12 })],
      checkUserIssueKeys([{ repositoryFullName: "guchi-apps/car-care", number: 12 }]),
    );

    expect(result.map((pr) => pr.number)).toEqual([5]);
  });
});

describe("mergePendingIssueKeys（#3650）", () => {
  // スマホは確認待ちからマージ待ちを外す。外す対象は「いまユーザーのマージを待っているPR」の対応Issueだけ
  it("ユーザーのマージを待っているPRの対応Issueだけを引ける形にする", () => {
    const keys = mergePendingIssueKeys([
      pullRequest({ number: 101, linkedIssueNumber: 1590, linkedIssueCheckReason: "merge" }),
      // 自動マージが有効なPRは待てば入るので対象外
      pullRequest({
        number: 102,
        linkedIssueNumber: 1600,
        linkedIssueCheckReason: "merge",
        autoMergeEnabled: true,
      }),
      // 対応Issueが無い（リリースPRなど）
      releasePullRequest({ number: 100 }),
    ]);

    expect(isIssueAwaitingMerge({ repositoryFullName: "guchi-apps/issue-deck", number: 1590 }, keys)).toBe(true);
    expect(isIssueAwaitingMerge({ repositoryFullName: "guchi-apps/issue-deck", number: 1600 }, keys)).toBe(false);
  });

  // 失敗PRは「マージ待ち」に出るので、確認待ちの理由が何であっても外す（#4963）
  it("失敗PR（CI失敗・要修正レビュー）の対応Issueを含め、実行中・要確認・ドラフトは含めない", () => {
    const keys = mergePendingIssueKeys([
      pullRequest({ number: 201, linkedIssueNumber: 11, ciState: "failure", linkedIssueCheckReason: "blocked" }),
      pullRequest({
        number: 202,
        linkedIssueNumber: 12,
        ciState: "success",
        headSha: "aaa",
        reviewVerdict: { reviewKind: "changes-requested", reviewedSha: "aaa" } as never,
      }),
      pullRequest({ number: 203, linkedIssueCheckReason: null, linkedIssueNumber: 13, ciState: "pending", mergeable: false }),
      pullRequest({
        number: 204,
        linkedIssueCheckReason: null,
        linkedIssueNumber: 14,
        ciState: "success",
        headSha: "aaa",
        reviewVerdict: { reviewKind: "needs-check", reviewedSha: "aaa" } as never,
      }),
      pullRequest({ number: 205, linkedIssueCheckReason: null, linkedIssueNumber: 15, ciState: "failure", draft: true }),
    ]);

    const has = (number: number) =>
      isIssueAwaitingMerge({ repositoryFullName: "guchi-apps/issue-deck", number }, keys);
    expect(has(11)).toBe(true);
    expect(has(12)).toBe(true);
    expect(has(13)).toBe(false);
    expect(has(14)).toBe(false);
    expect(has(15)).toBe(false);
  });

  // 理由ラベルが`merge`でなくても、マージ待ちに出ているPRの対応Issueは外す（#5122）
  it("理由ラベルがblockedでも、マージ待ちのPRの対応Issueを含める", () => {
    const keys = mergePendingIssueKeys([
      pullRequest({ number: 301, linkedIssueNumber: 21, ciState: "success", linkedIssueCheckReason: "blocked" }),
    ]);
    expect(isIssueAwaitingMerge({ repositoryFullName: "guchi-apps/issue-deck", number: 21 }, keys)).toBe(true);
  });

  // 判定より先にマージされた「事後の確認」は開いているPRが無いので、外さず確認待ちに残す
  it("マージ済みPRの対応Issueは含めない", () => {
    const keys = mergePendingIssueKeys([
      pullRequest({
        number: 103,
        linkedIssueNumber: 1700,
        linkedIssueCheckReason: "merge",
        state: "closed",
        merged: true,
      }),
    ]);

    expect(keys.size).toBe(0);
  });
});

describe("isLinkedIssueListed", () => {
  it("対応Issueが無いPRは並んでいない扱いにする", () => {
    const keys = checkUserIssueKeys([{ repositoryFullName: "guchi-apps/issue-deck", number: 1 }]);

    expect(isLinkedIssueListed(pullRequest({ linkedIssueNumber: null }), keys)).toBe(false);
    expect(isLinkedIssueListed(pullRequest({ linkedIssueNumber: 1 }), keys)).toBe(true);
  });
});

describe("pullRequestsWaitingForMergeChecks", () => {
  it("一覧から外した「完了待ち」だけを返す（合計は従来の件数と一致する）", () => {
    const pullRequests = [
      releasePullRequest({ number: 1, ciState: "pending" }),
      releasePullRequest({
        number: 2,
        mergeJudgement: { state: "pending", step: "risk-check", runUrl: null, aiReview: AI_REVIEW_NONE },
      }),
      releasePullRequest({ number: 3 }),
      // マージ待ちですらないものは、どちらにも入らない
      pullRequest({ number: 4, linkedIssueCheckReason: null, ciState: "pending" }),
    ];

    const waiting = pullRequestsWaitingForMergeChecks(pullRequests);
    const awaiting = pullRequestsAwaitingUserMerge(pullRequests);

    expect(waiting.map((pr) => pr.number)).toEqual([1, 2]);
    expect(awaiting.map((pr) => pr.number)).toEqual([3]);
  });

  // 枠に並べるPRと同じ母集団から数える（#3345）。対応Issueが並んでいても「あと何件来るか」に入る
  it("対応Issueが同じ一覧に並ぶPRも、完了待ちとして数える", () => {
    const result = pullRequestsWaitingForMergeChecks([
      pullRequest({
        number: 5,
        linkedIssueNumber: 12,
        linkedIssueCheckReason: "merge",
        linkedIssueCheckUser: true,
        ciState: "pending",
      }),
    ]);

    expect(result.map((pr) => pr.number)).toEqual([5]);
  });
});

describe("canMergeFromDeck", () => {
  it("draft以外はCIの状態によらずマージ操作の対象にする", () => {
    expect(canMergeFromDeck(pullRequest({ ciState: "success" }))).toBe(true);
    expect(canMergeFromDeck(pullRequest({ ciState: "failure" }))).toBe(true);
    expect(canMergeFromDeck(pullRequest({ ciState: "pending" }))).toBe(true);
    expect(canMergeFromDeck(pullRequest({ autoMergeEnabled: true }))).toBe(true);
  });

  it("draftはGitHub側がマージを受け付けないため対象にしない", () => {
    expect(canMergeFromDeck(pullRequest({ draft: true }))).toBe(false);
  });

  it("コンフリクトしているPRは対象にしない（#1742）", () => {
    expect(canMergeFromDeck(pullRequest({ mergeable: false }))).toBe(false);
  });

  it("コンフリクトの判定が出ていないPRは従来どおり対象にする（#1742）", () => {
    expect(canMergeFromDeck(pullRequest({ mergeable: null }))).toBe(true);
    expect(canMergeFromDeck(pullRequest({ mergeable: true }))).toBe(true);
  });

  // 画面内のリンクからマージ済み・クローズ済みのPRも開けるようになったため（#1260）
  it("openでないPRは対象にしない", () => {
    expect(canMergeFromDeck(pullRequest({ state: "closed", merged: true }))).toBe(false);
    expect(canMergeFromDeck(pullRequest({ state: "closed", merged: false }))).toBe(false);
  });
});

describe("isMergeJudgementPending", () => {
  it("判定が走っている間だけ真になる（#1968）", () => {
    expect(isMergeJudgementPending({ state: "pending", step: null, runUrl: null, aiReview: AI_REVIEW_NONE })).toBe(true);
    expect(isMergeJudgementPending({ state: "settled", step: null, runUrl: null, aiReview: AI_REVIEW_NONE })).toBe(false);
    // 判定のワークフローが配られていないリポジトリまで塞がない。
    expect(isMergeJudgementPending({ state: "unknown", step: null, runUrl: null, aiReview: AI_REVIEW_NONE })).toBe(false);
  });

  it("未取得（null・undefined）は押せる側として扱う（#2059）", () => {
    expect(isMergeJudgementPending(null)).toBe(false);
    expect(isMergeJudgementPending(undefined)).toBe(false);
  });

  it("待っている段階を画面の文言へ言い換える（#2059）", () => {
    expect(mergeJudgementLabel("claude-review")).toBe("レビュー実施中");
    expect(mergeJudgementLabel("wait-for-ci")).toBe("CIの完了待ち");
    // 段階を特定できないときも「何かを判定中」だと分かる文言へ縮退させる。
    expect(mergeJudgementLabel(null)).toBe("マージ可否を判定中");
    expect(mergeJudgementReason("claude-review")).toContain("レビュー実施中です");
    expect(mergeJudgementReason(null)).toContain("マージ可否を判定中です");
  });

  it("GitHubの状態が食い違っているときは「再確認中」と理由を出し、判定中は維持する（#4049）", () => {
    expect(mergeJudgementLabel("state-mismatch")).toBe("GitHubの状態を再確認中");
    expect(mergeJudgementReason("state-mismatch")).toContain("終了を確定できません");
    expect(
      isMergeJudgementPending({ state: "pending", step: "state-mismatch", runUrl: null, aiReview: AI_REVIEW_NONE }),
    ).toBe(true);
  });

  it("判定中でも`mergeWarnings`は増やさない（止め方はボタンの無効化。#1968）", () => {
    const judging = pullRequest({
      ciState: "success",
      mergeJudgement: { state: "pending", step: null, runUrl: null, aiReview: AI_REVIEW_NONE },
    });
    expect(mergeWarnings(judging)).toEqual([]);
  });
});

function reviewVerdict(
  reviewKind: PullRequestReviewVerdict["reviewKind"],
  reviewLabel: string,
): PullRequestReviewVerdict {
  return {
    reviewKind,
    reviewLabel,
    riskKind: "none",
    riskLabel: "該当なし",
    riskReasons: [],
    confirmLabel: null,
    reviewedSha: null,
  };
}

describe("mergeWarnings", () => {
  it("CI通過済み・Auto-merge無効なら確認は不要", () => {
    expect(mergeWarnings(pullRequest({ ciState: "success" }))).toEqual([]);
  });

  it("CIの状態ごとに確認文言を返す", () => {
    expect(mergeWarnings(pullRequest({ ciState: "failure" }))).toEqual(["CIが失敗しています。"]);
    expect(mergeWarnings(pullRequest({ ciState: "pending" }))).toEqual(["CIがまだ実行中です。"]);
    expect(mergeWarnings(pullRequest({ ciState: "unknown" }))).toEqual([
      "CIの状態を確認できていません。",
    ]);
  });

  it("Auto-merge有効なPRは待てば自動でマージされることを伝える", () => {
    expect(mergeWarnings(pullRequest({ autoMergeEnabled: true }))).toEqual([
      "Auto-mergeが有効です。待てばCI通過後に自動でマージされます。",
    ]);
  });

  it("main宛のPRは、CIが通っていても本番デプロイが走ることを必ず伝える（#1548）", () => {
    expect(
      mergeWarnings(
        pullRequest({ baseRef: "main", headRef: "develop", kind: "release", ciState: "success" }),
      ),
    ).toEqual(["マージすると本番デプロイが走ります。"]);
  });

  it("main宛でCIも落ちている場合は両方返す（#1548）", () => {
    expect(
      mergeWarnings(
        pullRequest({ baseRef: "main", headRef: "develop", kind: "release", ciState: "failure" }),
      ),
    ).toEqual([
      "マージすると本番デプロイが走ります。",
      "CIが失敗しています。",
    ]);
  });

  it("CI未通過とAuto-merge有効は両方並べる", () => {
    expect(mergeWarnings(pullRequest({ ciState: "pending", autoMergeEnabled: true }))).toEqual([
      "CIがまだ実行中です。",
      "Auto-mergeが有効です。待てばCI通過後に自動でマージされます。",
    ]);
  });

  it("自動レビューが要修正・要確認のPRは、CIが通っていても確認を挟む（#2843）", () => {
    expect(
      mergeWarnings(pullRequest({ reviewVerdict: reviewVerdict("changes-requested", "要修正") })),
    ).toEqual(["自動レビューが「要修正」と判定しています。"]);
    expect(
      mergeWarnings(pullRequest({ reviewVerdict: reviewVerdict("needs-check", "要確認") })),
    ).toEqual(["自動レビューが「要確認」と判定しています。"]);
  });

  it("判定の後にコミットが積まれていれば、警告の時制も変える（#3172）", () => {
    const stale = pullRequest({
      reviewVerdict: {
        ...reviewVerdict("changes-requested", "要修正"),
        reviewedSha: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
      },
      headSha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432",
    });

    expect(mergeWarnings(stale)).toEqual([
      "自動レビューが「要修正」と判定していました（この判定の後にコミットが積まれています）。",
    ]);
  });

  it("問題なし・実施なし・記録なしでは確認を挟まない（本当の指摘が埋もれる）", () => {
    expect(
      mergeWarnings(pullRequest({ reviewVerdict: reviewVerdict("ok", "問題なし（LGTM）") })),
    ).toEqual([]);
    expect(mergeWarnings(pullRequest({ reviewVerdict: reviewVerdict("skipped", "実施なし") }))).toEqual(
      [],
    );
    expect(mergeWarnings(pullRequest({ reviewVerdict: reviewVerdict("unknown", "記録なし") }))).toEqual(
      [],
    );
  });
});

describe("requiresUserMerge", () => {
  it("対応Issueに00.check-userが付いたIssue対応PRはユーザーのマージが必要", () => {
    expect(requiresUserMerge(pullRequest({ linkedIssueCheckUser: true }))).toBe(true);
  });

  it("対応Issueに00.check-userが無ければ出さない（判定がまだ確定していない）", () => {
    expect(requiresUserMerge(pullRequest({ linkedIssueCheckUser: false }))).toBe(false);
  });

  it("理由ラベルが読めるなら01.check-mergeのときだけ出す（#1490）", () => {
    expect(
      requiresUserMerge(
        pullRequest({ linkedIssueCheckUser: true, linkedIssueCheckReason: "merge" }),
      ),
    ).toBe(true);
  });

  it("理由が計画の承認待ち・質問の回答待ちなら出さない（#1490）", () => {
    for (const reason of ["plan", "input", "blocked", "answered"] as const) {
      expect(
        requiresUserMerge(
          pullRequest({ linkedIssueCheckUser: true, linkedIssueCheckReason: reason }),
        ),
      ).toBe(false);
    }
  });

  it("理由ラベルが配られていないリポジトリでは00.check-userの有無で判定する（#1490）", () => {
    expect(
      requiresUserMerge(pullRequest({ linkedIssueCheckUser: true, linkedIssueCheckReason: null })),
    ).toBe(true);
  });

  it("develop→mainのリリースPRは常にユーザーのマージが必要", () => {
    expect(
      requiresUserMerge(
        pullRequest({
          kind: "release",
          baseRef: "main",
          headRef: "develop",
          linkedIssueNumber: null,
          linkedIssueCheckReason: null,
        }),
      ),
    ).toBe(true);
  });

  it("バージョンバンプPRはAuto-mergeでdevelopへ入るため出さない", () => {
    expect(
      requiresUserMerge(
        pullRequest({ kind: "version-bump", headRef: "release/v2.19.0", linkedIssueCheckUser: true }),
      ),
    ).toBe(false);
  });

  it("規約から外れたブランチのPRは判定材料が無いため出さない", () => {
    expect(
      requiresUserMerge(
        pullRequest({ kind: "other", headRef: "feature/foo", linkedIssueCheckUser: true }),
      ),
    ).toBe(false);
  });

  it("Auto-merge有効なPRは待てば入るため出さない", () => {
    expect(
      requiresUserMerge(pullRequest({ linkedIssueCheckUser: true, autoMergeEnabled: true })),
    ).toBe(false);
  });

  it("ドラフト・クローズ済み・マージ済みには出さない", () => {
    expect(requiresUserMerge(pullRequest({ linkedIssueCheckUser: true, draft: true }))).toBe(false);
    expect(requiresUserMerge(pullRequest({ linkedIssueCheckUser: true, state: "closed" }))).toBe(
      false,
    );
    expect(
      requiresUserMerge(pullRequest({ linkedIssueCheckUser: true, state: "closed", merged: true })),
    ).toBe(false);
  });

  it("CIの状態によらず出す（自動でマージされないことはCIの結果と無関係）", () => {
    for (const ciState of ["pending", "success", "failure", "unknown"] as const) {
      expect(requiresUserMerge(pullRequest({ linkedIssueCheckUser: true, ciState }))).toBe(true);
    }
  });
});

describe("applyOptimisticMerges", () => {
  it("マージしたPRをマージ済みへ差し替える（他のPRはそのまま）", () => {
    const merged = pullRequest({ id: "repo#1", number: 1 });
    const other = pullRequest({ id: "repo#2", number: 2 });

    const result = applyOptimisticMerges(
      [merged, other],
      [{ id: "repo#1", mergedAt: "2026-08-16T10:00:00.000Z" }],
    );

    expect(result[0]).toMatchObject({
      id: "repo#1",
      state: "closed",
      merged: true,
      mergedAt: "2026-08-16T10:00:00.000Z",
    });
    expect(result[1]).toBe(other);
  });

  it("マージ済みとして扱ったPRには画面からのマージボタンを出さない", () => {
    const [result] = applyOptimisticMerges(
      [pullRequest({ id: "repo#1", linkedIssueCheckUser: true })],
      [{ id: "repo#1", mergedAt: "2026-08-16T10:00:00.000Z" }],
    );

    expect(canMergeFromDeck(result)).toBe(false);
    expect(requiresUserMerge(result)).toBe(false);
    // openなPRだけを通す一覧からも消える（従来「伏せて」いたのと同じ結果）
    expect(filterPullRequestsByView([result], "all")).toEqual([]);
  });

  it("取得結果の方が進んでいる（既にclosed）場合は取得結果を正とする", () => {
    const closed = pullRequest({
      id: "repo#1",
      state: "closed",
      merged: false,
      mergedAt: null,
    });

    const [result] = applyOptimisticMerges(
      [closed],
      [{ id: "repo#1", mergedAt: "2026-08-16T10:00:00.000Z" }],
    );

    expect(result).toBe(closed);
  });

  it("対象が無ければ配列をそのまま返す", () => {
    const pullRequests = [pullRequest()];
    expect(applyOptimisticMerges(pullRequests, [])).toBe(pullRequests);
  });
});

describe("resolvePullRequestHeader", () => {
  const summaryFromDetail = pullRequest({ title: "詳細から来たタイトル" });

  function detail(fetchedAt: string, summary = summaryFromDetail) {
    return { id: summary.id, summary, fetchedAt };
  }

  it("未選択ならnull", () => {
    expect(
      resolvePullRequestHeader(null, [pullRequest()], "2026-08-01T00:00:00Z", null),
    ).toBeNull();
  });

  it("一覧に載っていればその項目を使う", () => {
    const listed = pullRequest({ title: "一覧から来たタイトル" });
    expect(
      resolvePullRequestHeader(listed.id, [listed], "2026-08-01T00:00:00Z", null),
    ).toBe(listed);
  });

  it("一覧に載っていなければ詳細の`summary`で補う", () => {
    expect(
      resolvePullRequestHeader(
        summaryFromDetail.id,
        [],
        "2026-08-01T00:00:00Z",
        detail("2026-08-01T00:00:00Z"),
      ),
    ).toBe(summaryFromDetail);
  });

  it("一覧にも詳細にも無ければnull", () => {
    expect(
      resolvePullRequestHeader("guchi-apps/issue-deck#999", [], "2026-08-01T00:00:00Z", null),
    ).toBeNull();
  });

  it("両方あるときは取得が新しい方を採る（#1578）", () => {
    const listed = pullRequest({ title: "一覧から来たタイトル" });
    // 詳細ヘッダーの更新ボタンを押した直後＝詳細の方が新しい
    expect(
      resolvePullRequestHeader(
        listed.id,
        [listed],
        "2026-08-01T00:00:00Z",
        detail("2026-08-01T00:05:00Z"),
      ),
    ).toBe(summaryFromDetail);
    // 一覧のポーリングが後から回った＝一覧の方が新しい
    expect(
      resolvePullRequestHeader(
        listed.id,
        [listed],
        "2026-08-01T00:10:00Z",
        detail("2026-08-01T00:05:00Z"),
      ),
    ).toBe(listed);
  });

  it("別のPRの詳細が残っていても使わない", () => {
    const listed = pullRequest({ title: "一覧から来たタイトル" });
    const other = pullRequest({ id: "guchi-apps/issue-deck#2", number: 2 });
    expect(
      resolvePullRequestHeader(
        listed.id,
        [listed],
        "2026-08-01T00:00:00Z",
        detail("2026-08-01T00:05:00Z", other),
      ),
    ).toBe(listed);
  });
});

// #2398: 「いまは実施しない」として伏せたPull Requestを一覧から外す
describe("splitSnoozedPullRequests", () => {
  const NOW = Date.parse("2026-08-27T12:00:00.000Z");

  it("効いている保留を持つPRだけを分ける", () => {
    const snoozes = buildSnoozeMap([
      {
        kind: "pull-request",
        repositoryFullName: "guchi-apps/issue-deck",
        number: 1,
        until: "2026-09-01T00:00:00.000Z",
      },
    ]);

    const result = splitSnoozedPullRequests(
      [pullRequest({ number: 1 }), pullRequest({ number: 2 })],
      snoozes,
      NOW,
    );

    expect(result.listed.map((pr) => pr.number)).toEqual([2]);
    expect(result.snoozed.map((pr) => pr.number)).toEqual([1]);
  });

  it("期限を過ぎた保留は効かない（何もしなくても一覧へ戻る）", () => {
    const snoozes = buildSnoozeMap([
      {
        kind: "pull-request",
        repositoryFullName: "guchi-apps/issue-deck",
        number: 1,
        until: "2026-08-01T00:00:00.000Z",
      },
    ]);

    const result = splitSnoozedPullRequests([pullRequest({ number: 1 })], snoozes, NOW);

    expect(result.listed.map((pr) => pr.number)).toEqual([1]);
    expect(result.snoozed).toEqual([]);
  });

  it("同じ番号のIssueを伏せていてもPRは伏せない（種別で分けている）", () => {
    const snoozes = buildSnoozeMap([
      {
        kind: "issue",
        repositoryFullName: "guchi-apps/issue-deck",
        number: 1,
        until: null,
      },
    ]);

    const result = splitSnoozedPullRequests([pullRequest({ number: 1 })], snoozes, NOW);

    expect(result.snoozed).toEqual([]);
  });

  it("保留が1件も無ければ元の配列をそのまま返す", () => {
    const pullRequests = [pullRequest({ number: 1 })];
    expect(splitSnoozedPullRequests(pullRequests, buildSnoozeMap([]), NOW).listed).toBe(
      pullRequests,
    );
  });
});

describe("本番公開後のdevelop同期PRの一覧（#5799）", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const sync = (overrides: Partial<PullRequestSummary> = {}) =>
    pullRequest({
      kind: "other",
      headRef: "release-sync/main-1",
      linkedIssueNumber: null,
      ciState: "success",
      createdAt: "2026-12-01T11:30:00Z",
      ...overrides,
    });
  const count = (pr: PullRequestSummary, view: "all" | "completed" | "in-progress") =>
    filterPullRequestsByView([pr], view, now).length;

  it("自動で進んでいる間は「すべてのPR」にだけ出す", () => {
    for (const pr of [sync(), sync({ ciState: "pending" }), sync({ developSyncAutoMerge: { status: "auto", reason: "r" } })]) {
      expect([count(pr, "all"), count(pr, "completed"), count(pr, "in-progress")]).toEqual([1, 0, 0]);
    }
  });

  it("停止の判定・CI失敗・競合があれば出す", () => {
    expect(count(sync({ developSyncAutoMerge: { status: "held", reason: "r" } }), "completed")).toBe(1);
    expect(count(sync({ ciState: "failure" }), "completed")).toBe(1);
    expect(count(sync({ mergeable: false }), "completed")).toBe(1);
  });

  it("作成から60分を超えたら、CI実行中でもマージ待ちに出す", () => {
    expect(count(sync({ createdAt: "2026-12-01T11:00:00Z" }), "completed")).toBe(0);
    expect(count(sync({ createdAt: "2026-12-01T10:59:59Z", ciState: "pending" }), "completed")).toBe(1);
  });

  it("60分を超えた同期PRは、CI未取得を待ちに変換した判定でも確認待ちに残る", () => {
    const decision = { status: "auto" as const, reason: "CIの状態の反映を待っています" };
    const old = new Date(Date.now() - 61 * 60_000).toISOString();
    expect(requiresUserMerge(sync({ ciState: "unknown", developSyncAutoMerge: decision, createdAt: old }))).toBe(true);
    expect(
      requiresUserMerge(sync({ ciState: "unknown", developSyncAutoMerge: decision, createdAt: new Date().toISOString() })),
    ).toBe(false);
  });
});

describe("新方式の公開PR（release/<番号>→main。#5900）", () => {
  const publish = (overrides: Partial<PullRequestSummary> = {}) =>
    pullRequest({ number: 10, kind: "other", baseRef: "main", headRef: "release/6", ciState: "failure", ...overrides });

  it("公開が進行中なら、CIが赤くてもマージ待ち・実行中・すべてに出さず、本番リリースにだけ出す", () => {
    const pr = publish({ publication: { status: "running", reason: null, reasonKind: null } });
    expect(filterPullRequestsByView([pr], "completed")).toEqual([]);
    expect(filterPullRequestsByView([pr], "in-progress")).toEqual([]);
    expect(filterPullRequestsByView([pr], "all")).toEqual([]);
    expect(filterPullRequestsByView([pr], "release")).toEqual([pr]);
    expect(filterMergePendingIncludingRelease([pr])).toEqual([]);
  });

  it("公開の記録が無いときも、マージ待ち・ベルに出さない", () => {
    const pr = publish({ publication: null });
    expect(filterPullRequestsByView([pr], "completed")).toEqual([]);
    expect(filterMergePendingIncludingRelease([pr])).toEqual([]);
    expect(resolvePullRequestViewFor(pr)).toBe("release");
  });

  it("公開があなたの番なら、CIの状態にかかわらずマージ待ちとベルに1回だけ出す", () => {
    const pr = publish({ ciState: "pending", publication: { status: "your_turn", reason: "止まりました", reasonKind: "stopped" } });
    expect(filterPullRequestsByView([pr], "completed")).toEqual([pr]);
    expect(filterPullRequestsByView([pr], "in-progress")).toEqual([]);
    expect(filterPullRequestsByView([pr], "release")).toEqual([pr]);
    expect(filterMergePendingIncludingRelease([pr])).toEqual([pr]);
  });

  it("画面からはマージさせない", () => {
    expect(canMergeFromDeck(publish({ ciState: "success" }))).toBe(false);
  });

  it("main以外へのrelease/<番号>や、版上げPR（release/vX.Y.Z）は対象にしない", () => {
    const toDevelop = pullRequest({ number: 11, kind: "other", baseRef: "develop", headRef: "release/6", ciState: "success" });
    expect(filterPullRequestsByView([toDevelop], "completed")).toEqual([toDevelop]);
    expect(canMergeFromDeck(toDevelop)).toBe(true);
  });
});
