import { describe, expect, it } from "vitest";

import {
  buildClosedStrandedRecoveredComment,
  buildDevelopMergedComment,
  buildMergedOpenClosedComment,
  buildStrandedComment,
  buildPartialInMainComment,
  decideClosedStrandedIssue,
  decideContentInMain,
  hasPartialInMainNotice,
  decideMergedOpenIssue,
  releaseLeftoverForSkip,
  decidePostMergeCheckUser,
  decideProgressSweep,
  decideStaleCheckUser,
  findCheckUserWaitReasons,
  hasDevelopMergedNotice,
  hasUnresolvedFollowups,
  importingRevisionHeads,
  isResidualAlreadyInBase,
  MAX_IMPORTING_REVISION_HEADS,
  residualLookupPaths,
  hasStrandedNotice,
  isManualStepTitle,
  needsStrandedCheck,
  progressSweepBoardIntervalMinutes,
  progressSweepIntervalMinutes,
  PROGRESS_SWEEP_DEFAULT_BOARD_INTERVAL_MINUTES,
  PROGRESS_SWEEP_DEFAULT_INTERVAL_MINUTES,
  PROGRESS_SWEEP_STRANDED_GRACE_MINUTES,
  strandedCommentMarker,
  type ClosedStrandedFacts,
  type MergedOpenFacts,
  type ProgressSweepFacts,
} from "@/lib/github/progress-sweep";

const NOW = new Date("2026-08-25T12:00:00Z");
const MERGED = { url: "https://github.com/guchi-apps/issue-deck/pull/1", headSha: "aaa111", body: null };

/** 何分前のコミットか */
function minutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60_000).toISOString();
}

function facts(overrides: Partial<ProgressSweepFacts> = {}): ProgressSweepFacts {
  return {
    mergedPullRequest: MERGED,
    branchHead: MERGED.headSha,
    compare: null,
    hasOpenDevelopPullRequest: false,
    ...overrides,
  };
}

describe("needsStrandedCheck", () => {
  it("先端が一致していれば比較まで見に行かない", () => {
    expect(needsStrandedCheck("aaa111", "aaa111")).toBe(false);
  });

  it("ブランチが消えていれば追加のpushは無いので見に行かない", () => {
    expect(needsStrandedCheck(null, "aaa111")).toBe(false);
  });

  it("先端が食い違うときだけ見に行く", () => {
    expect(needsStrandedCheck("bbb222", "aaa111")).toBe(true);
  });
});

describe("decideProgressSweep", () => {
  it("マージ済みPRが無ければ何もしない", () => {
    expect(decideProgressSweep(facts({ mergedPullRequest: null }), { now: NOW })).toEqual({
      action: "skip",
      reason: "no_merged_pr",
    });
  });

  it("マージ済みPRの先端とブランチの先端が一致すればDevelopへ進める", () => {
    expect(decideProgressSweep(facts(), { now: NOW })).toEqual({
      action: "advance",
      pullRequestUrl: MERGED.url,
    });
  });

  it("マージ後にブランチが削除されていれば、追加のpushが無い証拠として進める", () => {
    expect(decideProgressSweep(facts({ branchHead: null }), { now: NOW })).toEqual({
      action: "advance",
      pullRequestUrl: MERGED.url,
    });
  });

  it("先端が食い違うのに比較を取得できなければ、次の巡回へ回す", () => {
    const decision = decideProgressSweep(facts({ branchHead: "bbb222", compare: null }), {
      now: NOW,
    });

    expect(decision).toEqual({ action: "skip", reason: "compare_unavailable" });
  });

  it("developへ入っていないコミットが無ければ、先端が違っても進める", () => {
    const decision = decideProgressSweep(
      facts({
        branchHead: "bbb222",
        compare: { aheadBy: 0, changedFiles: 0, lastCommitAt: minutesAgo(5) },
      }),
      { now: NOW },
    );

    expect(decision).toEqual({ action: "advance", pullRequestUrl: MERGED.url });
  });

  it("コミットは残っていてもdevelopへ持ち込む変更が0件なら進める（#2289のコンフリクト解消マージ）", () => {
    const decision = decideProgressSweep(
      facts({
        branchHead: "bbb222",
        compare: { aheadBy: 2, changedFiles: 0, lastCommitAt: minutesAgo(1000) },
      }),
      { now: NOW },
    );

    expect(decision).toEqual({ action: "advance", pullRequestUrl: MERGED.url });
  });

  it("変更ファイル数を読めなかった場合は、従来どおり取り残しとして扱う", () => {
    const decision = decideProgressSweep(
      facts({
        branchHead: "bbb222",
        compare: { aheadBy: 2, changedFiles: null, lastCommitAt: minutesAgo(1000) },
      }),
      { now: NOW },
    );

    expect(decision).toMatchObject({ action: "notify_stranded", aheadBy: 2 });
  });

  it("develop向けPRが開いていれば実装中とみなして見送る", () => {
    const decision = decideProgressSweep(
      facts({
        branchHead: "bbb222",
        compare: { aheadBy: 1, changedFiles: 3, lastCommitAt: minutesAgo(1000) },
        hasOpenDevelopPullRequest: true,
      }),
      { now: NOW },
    );

    expect(decision).toEqual({ action: "skip", reason: "develop_pr_open" });
  });

  it("最後のコミットから猶予時間が経っていなければ様子を見る", () => {
    const decision = decideProgressSweep(
      facts({
        branchHead: "bbb222",
        compare: {
          aheadBy: 1,
          changedFiles: 3,
          lastCommitAt: minutesAgo(PROGRESS_SWEEP_STRANDED_GRACE_MINUTES - 1),
        },
      }),
      { now: NOW },
    );

    expect(decision).toEqual({ action: "skip", reason: "within_grace" });
  });

  it("猶予時間を過ぎたら取り残しとして通知する", () => {
    const decision = decideProgressSweep(
      facts({
        branchHead: "bbb222",
        compare: {
          aheadBy: 2,
          changedFiles: 3,
          lastCommitAt: minutesAgo(PROGRESS_SWEEP_STRANDED_GRACE_MINUTES + 30),
        },
      }),
      { now: NOW },
    );

    expect(decision).toEqual({
      action: "notify_stranded",
      pullRequestUrl: MERGED.url,
      pullRequestHeadSha: MERGED.headSha,
      branchHead: "bbb222",
      aheadBy: 2,
      ageMinutes: PROGRESS_SWEEP_STRANDED_GRACE_MINUTES + 30,
    });
  });

  it("コミット日時が読めなければ判定せず次の巡回へ回す", () => {
    const decision = decideProgressSweep(
      facts({
        branchHead: "bbb222",
        compare: { aheadBy: 2, changedFiles: 3, lastCommitAt: null },
      }),
      { now: NOW },
    );

    expect(decision).toEqual({ action: "skip", reason: "compare_unavailable" });
  });
});

describe("progressSweepBoardIntervalMinutes（#5440）", () => {
  it("未設定・数値でない・負なら既定値（60分）", () => {
    expect(PROGRESS_SWEEP_DEFAULT_BOARD_INTERVAL_MINUTES).toBe(60);
    expect(progressSweepBoardIntervalMinutes(undefined)).toBe(60);
    expect(progressSweepBoardIntervalMinutes("")).toBe(60);
    expect(progressSweepBoardIntervalMinutes("abc")).toBe(60);
    expect(progressSweepBoardIntervalMinutes("-1")).toBe(60);
  });

  it("0（毎巡読む）と指定した値を通す", () => {
    expect(progressSweepBoardIntervalMinutes("0")).toBe(0);
    expect(progressSweepBoardIntervalMinutes("30")).toBe(30);
  });
});

describe("progressSweepIntervalMinutes", () => {
  it("未設定なら既定値", () => {
    expect(progressSweepIntervalMinutes(undefined)).toBe(PROGRESS_SWEEP_DEFAULT_INTERVAL_MINUTES);
    expect(progressSweepIntervalMinutes("")).toBe(PROGRESS_SWEEP_DEFAULT_INTERVAL_MINUTES);
  });

  it("数値でなければ既定値", () => {
    expect(progressSweepIntervalMinutes("abc")).toBe(PROGRESS_SWEEP_DEFAULT_INTERVAL_MINUTES);
    expect(progressSweepIntervalMinutes("-1")).toBe(PROGRESS_SWEEP_DEFAULT_INTERVAL_MINUTES);
  });

  it("0は「巡回しない」として通す", () => {
    expect(progressSweepIntervalMinutes("0")).toBe(0);
  });

  it("指定した値を使う", () => {
    expect(progressSweepIntervalMinutes("15")).toBe(15);
  });
});

describe("コメント本文", () => {
  it("マージ完了の通知は同じPRのURLで重複を見分けられる", () => {
    const body = buildDevelopMergedComment(MERGED.url);

    expect(hasDevelopMergedNotice([body], MERGED.url)).toBe(true);
    expect(hasDevelopMergedNotice([body], "https://github.com/guchi-apps/issue-deck/pull/2")).toBe(
      false,
    );
    expect(hasDevelopMergedNotice([null, "無関係なコメント"], MERGED.url)).toBe(false);
  });

  it("取り残しの通知は先端のSHAごとに重複を見分けられる", () => {
    const body = buildStrandedComment({
      issueNumber: 99,
      branchHead: "bbb222",
      pullRequestUrl: MERGED.url,
      pullRequestHeadSha: MERGED.headSha,
      aheadBy: 2,
      ageMinutes: 130,
    });

    expect(body).toContain(strandedCommentMarker(99, "bbb222"));
    expect(body).toContain("issue-99");
    expect(hasStrandedNotice([body], 99, "bbb222")).toBe(true);
    // 別のコミットがpushされれば改めて通知する
    expect(hasStrandedNotice([body], 99, "ccc333")).toBe(false);
  });
});

describe("isManualStepTitle", () => {
  it("[手作業]で始まるタイトルだけを拾う", () => {
    expect(isManualStepTitle("[手作業] VPS: .envを更新する")).toBe(true);
    expect(isManualStepTitle("手作業でVPSの.envを更新する")).toBe(false);
    expect(isManualStepTitle("対応の前に[手作業]が要る")).toBe(false);
  });
});

describe("decideStaleCheckUser", () => {
  const MERGED_AT = "2026-08-25T11:28:28Z";
  /** signaly#200の実測。11:27:25にラベルが付き、11:28:28にマージされた */
  const LABELED_BEFORE = new Date("2026-08-25T11:27:25Z");
  const LABELED_AFTER = new Date("2026-08-25T11:30:00Z");

  it("マージより前に付いた確認待ちなら外す（#2335。signaly#200の形）", () => {
    expect(
      decideStaleCheckUser({
        pullRequests: [{ state: "closed", mergedAt: MERGED_AT }],
        checkUserLabeledAt: LABELED_BEFORE,
      }),
    ).toEqual({ action: "clear", mergedAt: MERGED_AT });
  });

  it("マージより後に付いた確認待ちは外さない（判定前にマージされた場合の事後確認。#1968）", () => {
    expect(
      decideStaleCheckUser({
        pullRequests: [{ state: "closed", mergedAt: MERGED_AT }],
        checkUserLabeledAt: LABELED_AFTER,
      }),
    ).toEqual({ action: "skip", reason: "check_user_after_merge" });
  });

  it("比較の相手は最後のマージ。古いマージより後に付いたものは外さない", () => {
    expect(
      decideStaleCheckUser({
        pullRequests: [
          { state: "closed", mergedAt: "2026-08-20T00:00:00Z" },
          { state: "closed", mergedAt: MERGED_AT },
        ],
        checkUserLabeledAt: LABELED_AFTER,
      }),
    ).toEqual({ action: "skip", reason: "check_user_after_merge" });
  });

  it("開いているPRが1件でもあれば外さない（本物のマージ待ち）", () => {
    expect(
      decideStaleCheckUser({
        pullRequests: [
          { state: "closed", mergedAt: MERGED_AT },
          { state: "open", mergedAt: null },
        ],
        checkUserLabeledAt: LABELED_BEFORE,
      }),
    ).toEqual({ action: "skip", reason: "check_user_pr_open" });
  });

  it("PRが1件も無ければ外さない（人が手で付けた確認待ちを消さない）", () => {
    expect(decideStaleCheckUser({ pullRequests: [], checkUserLabeledAt: LABELED_BEFORE })).toEqual({
      action: "skip",
      reason: "check_user_no_merged_pr",
    });
  });

  it("closeされただけでマージされていないPRしか無ければ外さない", () => {
    expect(
      decideStaleCheckUser({
        pullRequests: [{ state: "closed", mergedAt: null }],
        checkUserLabeledAt: LABELED_BEFORE,
      }),
    ).toEqual({ action: "skip", reason: "check_user_no_merged_pr" });
  });

  it("付与の時刻が分からなければ外さない（DBの同期が追い付いていない可能性がある）", () => {
    expect(
      decideStaleCheckUser({
        pullRequests: [{ state: "closed", mergedAt: MERGED_AT }],
        checkUserLabeledAt: null,
      }),
    ).toEqual({ action: "skip", reason: "check_user_after_merge" });
  });
});

describe("decideClosedStrandedIssue", () => {
  function closedFacts(overrides: Partial<ClosedStrandedFacts> = {}): ClosedStrandedFacts {
    return {
      mergedPullRequest: MERGED,
      compareWithMain: { aheadBy: 0 },
      ...overrides,
    };
  }

  it("developへのマージ済みPRが無ければ見送る", () => {
    expect(decideClosedStrandedIssue(closedFacts({ mergedPullRequest: null }))).toEqual({
      action: "skip",
      reason: "closed_no_merged_pr",
    });
  });

  it("mainとの比較を取得できなければ次の巡回へ回す", () => {
    expect(decideClosedStrandedIssue(closedFacts({ compareWithMain: null }))).toEqual({
      action: "skip",
      reason: "closed_compare_unavailable",
    });
  });

  it("まだmainの祖先になっていなければ見送る（次のリリース待ち）", () => {
    expect(
      decideClosedStrandedIssue(closedFacts({ compareWithMain: { aheadBy: 3 } })),
    ).toEqual({ action: "skip", reason: "closed_not_in_main_yet" });
  });

  it("mainの祖先になっていればdoneへ進める", () => {
    expect(decideClosedStrandedIssue(closedFacts())).toEqual({
      action: "advance_done",
      pullRequestUrl: MERGED.url,
    });
  });

  it("祖先でなくても、取り込んだ候補がmainへ入っていればdoneへ進める（#5133）", () => {
    expect(
      decideClosedStrandedIssue(
        closedFacts({ compareWithMain: { aheadBy: 1 }, importedCandidateInMain: true }),
      ),
    ).toEqual({ action: "advance_done", pullRequestUrl: MERGED.url });
  });

  it("候補の取り込みがあっても、mainとの比較が取れなければ見送る", () => {
    expect(
      decideClosedStrandedIssue(
        closedFacts({ compareWithMain: null, importedCandidateInMain: true }),
      ),
    ).toEqual({ action: "skip", reason: "closed_compare_unavailable" });
  });
});

describe("importingRevisionHeads", () => {
  it("指定PRを取り込んだrevisionのheadだけを、渡した順に重複なく返す", () => {
    expect(
      importingRevisionHeads(
        [
          { headSha: "c3", importedPrs: [{ number: 800, title: "修正" }] },
          { headSha: "c2", importedPrs: [{ number: 801 }] },
          { headSha: "c3", importedPrs: [{ number: 800 }] },
          { headSha: null, importedPrs: [{ number: 800 }] },
          { headSha: "c1", importedPrs: [{ number: 799 }, { number: 800 }] },
        ],
        800,
      ),
    ).toEqual(["c3", "c1"]);
  });

  it("JSONが配列でない・番号が無い行は無視する", () => {
    expect(
      importingRevisionHeads(
        [
          { headSha: "a", importedPrs: null },
          { headSha: "b", importedPrs: { number: 800 } },
          { headSha: "c", importedPrs: [null, { number: "800" }] },
        ],
        800,
      ),
    ).toEqual([]);
  });

  it("上限件数で打ち切る", () => {
    const revisions = Array.from({ length: MAX_IMPORTING_REVISION_HEADS + 2 }, (_, i) => ({
      headSha: `h${i}`,
      importedPrs: [{ number: 1 }],
    }));
    expect(importingRevisionHeads(revisions, 1)).toHaveLength(MAX_IMPORTING_REVISION_HEADS);
  });
});

describe("buildClosedStrandedRecoveredComment", () => {
  it("PRのURLと発信元マーカーを含む", () => {
    const body = buildClosedStrandedRecoveredComment(MERGED.url);

    expect(body).toContain(MERGED.url);
    expect(body).toContain("<!-- issue-deck-source:progress-sweep -->");
  });
});

describe("decideMergedOpenIssue", () => {
  function openFacts(overrides: Partial<MergedOpenFacts> = {}): MergedOpenFacts {
    return {
      status: "develop",
      mergedPullRequest: MERGED,
      compareWithMain: { aheadBy: 0 },
      ...overrides,
    };
  }

  it("Doneのままopenなら、GitHubへ確かめずにcloseする（doneの再報告はしない）", () => {
    expect(
      decideMergedOpenIssue({
        status: "done",
        mergedPullRequest: null,
        compareWithMain: null,
      }),
    ).toEqual({ action: "close", pullRequestUrl: null, reportDone: false });
  });

  it("Doneでマージ済みPRが分かっていればコメントへ載せる", () => {
    expect(decideMergedOpenIssue(openFacts({ status: "done" }))).toEqual({
      action: "close",
      pullRequestUrl: MERGED.url,
      reportDone: false,
    });
  });

  it("Develop・Releaseでmainの祖先になっていればdoneを報告してcloseする", () => {
    expect(decideMergedOpenIssue(openFacts())).toEqual({
      action: "close",
      pullRequestUrl: MERGED.url,
      reportDone: true,
    });
    expect(decideMergedOpenIssue(openFacts({ status: "release" }))).toEqual({
      action: "close",
      pullRequestUrl: MERGED.url,
      reportDone: true,
    });
  });

  it("まだmainの祖先になっていなければ見送る（次のリリース待ち＝正常）", () => {
    expect(decideMergedOpenIssue(openFacts({ compareWithMain: { aheadBy: 2 } }))).toEqual({
      action: "skip",
      reason: "open_not_in_main_yet",
    });
  });

  it("祖先でなくても、取り込んだ候補がmainへ入っていればdoneを報告してcloseする（#5133）", () => {
    expect(
      decideMergedOpenIssue(
        openFacts({ compareWithMain: { aheadBy: 2 }, importedCandidateInMain: true }),
      ),
    ).toEqual({ action: "close", pullRequestUrl: MERGED.url, reportDone: true });
  });

  it("直近のマージ済みPRが途中PRなら、本番へ出ていてもcloseしない（#5756）", () => {
    const interim = { ...MERGED, body: "途中PR。 <!-- issue-deck-pr-role:interim -->" };
    for (const status of ["develop", "release"] as const) {
      expect(decideMergedOpenIssue(openFacts({ status, mergedPullRequest: interim }))).toEqual({
        action: "skip",
        reason: "open_interim_released",
      });
    }
    // 候補経由・内容一致で出た途中PRも「反映済み」（#6257）
    for (const extra of [{ importedCandidateInMain: true }, { contentInMain: "all" as const }]) {
      expect(
        decideMergedOpenIssue(
          openFacts({ mergedPullRequest: interim, compareWithMain: { aheadBy: 2 }, ...extra }),
        ),
      ).toEqual({ action: "skip", reason: "open_interim_released" });
    }
    expect(
      decideMergedOpenIssue(openFacts({ mergedPullRequest: interim, compareWithMain: { aheadBy: 2 } })),
    ).toEqual({ action: "skip", reason: "open_interim_pull_request" });
    const closing = { ...MERGED, body: "<!-- issue-deck-pr-role:closing -->" };
    expect(decideMergedOpenIssue(openFacts({ mergedPullRequest: closing })).action).toBe("close");
  });

  it("developへのマージ済みPRが無ければ見送る", () => {
    expect(decideMergedOpenIssue(openFacts({ mergedPullRequest: null }))).toEqual({
      action: "skip",
      reason: "open_no_merged_pr",
    });
  });

  it("mainとの比較を取得できなければ次の巡回へ回す", () => {
    expect(decideMergedOpenIssue(openFacts({ compareWithMain: null }))).toEqual({
      action: "skip",
      reason: "open_compare_unavailable",
    });
  });
});

describe("buildMergedOpenClosedComment", () => {
  it("doneを報告した場合はPRのURLと発信元マーカーを含む", () => {
    const body = buildMergedOpenClosedComment({ pullRequestUrl: MERGED.url, reportedDone: true });

    expect(body).toContain(MERGED.url);
    expect(body).toContain("進捗を Done へ進めて");
    expect(body).toContain("<!-- issue-deck-source:progress-sweep -->");
  });

  it("Doneのままだった場合はURLが無くても本文が成立する", () => {
    const body = buildMergedOpenClosedComment({ pullRequestUrl: null, reportedDone: false });

    expect(body).toContain("Done（本番反映済み）のままopenで残っていた");
    expect(body).not.toContain("undefined");
    expect(body).toContain("<!-- issue-deck-source:progress-sweep -->");
  });
});

describe("取り残しの中身がdevelopに既にある場合（#4070）", () => {
  const strandedCompare = { aheadBy: 1, changedFiles: 4, lastCommitAt: minutesAgo(300) };

  it("中身が既にdevelopにあれば、猶予を待たずにDevelopへ進める（#4039・#4056の形）", () => {
    expect(
      decideProgressSweep(
        facts({ branchHead: "bbb222", compare: strandedCompare, residualAlreadyInDevelop: true }),
        { now: NOW },
      ),
    ).toEqual({ action: "advance", pullRequestUrl: MERGED.url });
    expect(
      decideProgressSweep(
        facts({
          branchHead: "bbb222",
          compare: { ...strandedCompare, lastCommitAt: minutesAgo(1) },
          residualAlreadyInDevelop: true,
        }),
        { now: NOW },
      ),
    ).toEqual({ action: "advance", pullRequestUrl: MERGED.url });
  });

  it("中身がdevelopに無ければ、従来どおり取り残しとして通知する", () => {
    expect(
      decideProgressSweep(
        facts({ branchHead: "bbb222", compare: strandedCompare, residualAlreadyInDevelop: false }),
        { now: NOW },
      ).action,
    ).toBe("notify_stranded");
  });
});

describe("isResidualAlreadyInBase（#4070）", () => {
  const modified = { filename: "a.md", status: "modified", sha: "s1", previousFilename: null };

  it("全ファイルのblobがbaseと一致すればtrue", () => {
    expect(isResidualAlreadyInBase([modified], new Map([["a.md", "s1"]]))).toBe(true);
  });

  it("1件でも食い違えばfalse", () => {
    const other = { ...modified, filename: "b.md", sha: "s2" };
    expect(
      isResidualAlreadyInBase(
        [modified, other],
        new Map([
          ["a.md", "s1"],
          ["b.md", "old"],
        ]),
      ),
    ).toBe(false);
  });

  it("削除はbaseにも無いときだけ一致とみなす", () => {
    const removed = { filename: "gone.md", status: "removed", sha: null, previousFilename: null };
    expect(isResidualAlreadyInBase([removed], new Map([["gone.md", null]]))).toBe(true);
    expect(isResidualAlreadyInBase([removed], new Map([["gone.md", "s9"]]))).toBe(false);
  });

  it("リネームは元のパスがbaseに無いことも求める", () => {
    const renamed = { filename: "new.md", status: "renamed", sha: "s1", previousFilename: "old.md" };
    expect(residualLookupPaths([renamed])).toEqual(["new.md", "old.md"]);
    expect(
      isResidualAlreadyInBase(
        [renamed],
        new Map([
          ["new.md", "s1"],
          ["old.md", null],
        ]),
      ),
    ).toBe(true);
    expect(
      isResidualAlreadyInBase(
        [renamed],
        new Map([
          ["new.md", "s1"],
          ["old.md", "s0"],
        ]),
      ),
    ).toBe(false);
  });

  it("確かめられない（一覧・blobが取れない・引いていないパスがある）ならfalse", () => {
    expect(isResidualAlreadyInBase(null, new Map())).toBe(false);
    expect(isResidualAlreadyInBase([], new Map())).toBe(false);
    expect(isResidualAlreadyInBase([modified], null)).toBe(false);
    expect(isResidualAlreadyInBase([modified], new Map())).toBe(false);
  });
});

describe("hasUnresolvedFollowups（#4070）", () => {
  it("「無し」とだけ書かれていれば残りは無い", () => {
    expect(hasUnresolvedFollowups("## 実装内容\n- x\n\n## 未対応事項\n無し\n\n## テスト内容\n- y")).toBe(false);
    expect(hasUnresolvedFollowups("## 未対応事項\n- なし。\n")).toBe(false);
    expect(hasUnresolvedFollowups("## 未対応事項\n特になし")).toBe(false);
  });

  it("残りが書かれていればtrue（#4022の形）", () => {
    expect(
      hasUnresolvedFollowups(
        "## 未対応事項\n- StatusHubへのアプリ登録・既存許可の取り込み（#4060）\n\n## 確認方法\n- x",
      ),
    ).toBe(true);
  });

  it("節が無い・本文が無いときは読み取れないのでfalse", () => {
    expect(hasUnresolvedFollowups("## 実装内容\n- x")).toBe(false);
    expect(hasUnresolvedFollowups(null)).toBe(false);
  });

  it("HTMLコメントは残りとして数えない", () => {
    expect(hasUnresolvedFollowups("## 未対応事項\n無し\n<!-- memo -->\n")).toBe(false);
  });
});

describe("findCheckUserWaitReasons（#4070）", () => {
  const base = {
    subIssuesTotal: null,
    subIssuesCompleted: null,
    openPrerequisiteCount: 0,
    mergedPullRequestBody: "## 未対応事項\n無し\n<!-- issue-deck-pr-role:closing -->",
  };

  it("closing PRで残りが無ければ理由は無い（#4039の形）", () => {
    expect(findCheckUserWaitReasons(base)).toEqual([]);
  });

  it("手作業などの子Issueが残っていれば理由になる", () => {
    expect(findCheckUserWaitReasons({ ...base, subIssuesTotal: 1, subIssuesCompleted: 0 })).toEqual([
      "open_sub_issues",
    ]);
    expect(findCheckUserWaitReasons({ ...base, subIssuesTotal: 2, subIssuesCompleted: 2 })).toEqual([]);
  });

  it("前提条件のIssueがopenなら理由になる", () => {
    expect(findCheckUserWaitReasons({ ...base, openPrerequisiteCount: 1 })).toEqual([
      "open_prerequisites",
    ]);
  });

  it("interim PRのマージは理由になる", () => {
    expect(
      findCheckUserWaitReasons({
        ...base,
        mergedPullRequestBody: "## 未対応事項\n無し\n<!-- issue-deck-pr-role:interim -->",
      }),
    ).toEqual(["interim_pull_request"]);
  });

  it("closing PRでも未対応事項（本番設定・移行・検証）が残っていれば理由になる（#4022の形）", () => {
    expect(
      findCheckUserWaitReasons({
        ...base,
        subIssuesTotal: 1,
        subIssuesCompleted: 0,
        mergedPullRequestBody:
          "<!-- issue-deck-pr-role:closing -->\n## 未対応事項\n- StatusHubへの登録・移行・検証（#4060）",
      }),
    ).toEqual(["open_sub_issues", "unresolved_followups"]);
  });
});

describe("decidePostMergeCheckUser（#4070）", () => {
  const mergedAt = "2026-10-05T16:21:30Z";
  const afterMerge = new Date("2026-10-05T18:27:26Z");
  const beforeMerge = new Date("2026-10-05T16:00:00Z");

  it("マージ後に付いた確認待ちでも、待つ理由が無ければ外す（#4039の形）", () => {
    expect(decidePostMergeCheckUser({ checkUserLabeledAt: afterMerge, mergedAt, reasons: [] })).toEqual({
      action: "clear",
    });
  });

  it("マージ後に付いた確認待ちは、待つ理由が残っていれば外さない（#4022の形）", () => {
    expect(
      decidePostMergeCheckUser({
        checkUserLabeledAt: afterMerge,
        mergedAt,
        reasons: ["open_sub_issues"],
      }),
    ).toEqual({ action: "keep", reasons: ["open_sub_issues"] });
  });

  it("マージ前に付いた確認待ち（計画・マージの確認）は、マージで片付いたので外す", () => {
    expect(
      decidePostMergeCheckUser({
        checkUserLabeledAt: beforeMerge,
        mergedAt,
        reasons: ["open_sub_issues"],
      }),
    ).toEqual({ action: "clear" });
  });

  it("付与時刻・マージ時刻が分からなければ従来どおり外す", () => {
    expect(
      decidePostMergeCheckUser({ checkUserLabeledAt: null, mergedAt, reasons: ["open_sub_issues"] }),
    ).toEqual({ action: "clear" });
    expect(
      decidePostMergeCheckUser({
        checkUserLabeledAt: afterMerge,
        mergedAt: null,
        reasons: ["open_sub_issues"],
      }),
    ).toEqual({ action: "clear" });
  });
});

describe("中身が同じ別コミットがmainにある（#5141）", () => {
  const files = [
    { filename: "a.ts", status: "modified" },
    { filename: "b.ts", status: "added" },
  ];
  const head = new Map<string, string | null>([
    ["a.ts", "h-a"],
    ["b.ts", "h-b"],
  ]);

  it("すべてのファイルでmainの内容がPR先端と一致すれば all", () => {
    expect(decideContentInMain(files, head, new Map(head))).toBe("all");
  });

  it("developにしか無い変更（mainは古い内容）は none", () => {
    const main = new Map<string, string | null>([
      ["a.ts", "old-a"],
      ["b.ts", null],
    ]);
    expect(decideContentInMain(files, head, main)).toBe("none");
  });

  it("一部だけ一致すれば partial", () => {
    const main = new Map<string, string | null>([
      ["a.ts", "h-a"],
      ["b.ts", "other"],
    ]);
    expect(decideContentInMain(files, head, main)).toBe("partial");
  });

  it("削除は、mainにも無ければ一致", () => {
    const removed = [{ filename: "c.ts", status: "removed" }];
    expect(
      decideContentInMain(removed, new Map([["c.ts", null]]), new Map([["c.ts", null]])),
    ).toBe("all");
    expect(
      decideContentInMain(removed, new Map([["c.ts", null]]), new Map([["c.ts", "x"]])),
    ).toBe("none");
  });

  it("リネームは元のパスがmainに残っていれば一致としない", () => {
    const renamed = [{ filename: "n.ts", status: "renamed", previous_filename: "o.ts" }];
    const headBlobs = new Map<string, string | null>([
      ["n.ts", "h"],
      ["o.ts", null],
    ]);
    expect(
      decideContentInMain(renamed, headBlobs, new Map([["n.ts", "h"], ["o.ts", null]])),
    ).toBe("all");
    expect(
      decideContentInMain(renamed, headBlobs, new Map([["n.ts", "h"], ["o.ts", "left"]])),
    ).toBe("none");
  });

  it("取得できなかった・一覧が空・パスが欠けていれば unknown", () => {
    expect(decideContentInMain(null, head, head)).toBe("unknown");
    expect(decideContentInMain([], head, head)).toBe("unknown");
    expect(decideContentInMain(files, null, head)).toBe("unknown");
    expect(decideContentInMain(files, head, null)).toBe("unknown");
    expect(decideContentInMain(files, head, new Map([["a.ts", "h-a"]]))).toBe("unknown");
  });

  describe("closedの判定", () => {
    const base = { mergedPullRequest: MERGED, compareWithMain: { aheadBy: 2 } };
    it("all ならdoneへ進める", () => {
      expect(decideClosedStrandedIssue({ ...base, contentInMain: "all" })).toEqual({
        action: "advance_done",
        pullRequestUrl: MERGED.url,
      });
    });
    it("partial は進めず人へ渡す", () => {
      expect(decideClosedStrandedIssue({ ...base, contentInMain: "partial" })).toEqual({
        action: "notify_partial",
        pullRequestUrl: MERGED.url,
        pullRequestHeadSha: MERGED.headSha,
      });
    });
    it("partial でも候補を経由した形跡が無いと確かめられたら、人へ渡さず待つ（#6067）", () => {
      expect(
        decideClosedStrandedIssue({ ...base, contentInMain: "partial", candidateImportRecorded: false }),
      ).toEqual({ action: "skip", reason: "closed_not_in_main_yet" });
    });
    it("partial で形跡の有無を確かめられなければ従来どおり人へ渡す（#6067）", () => {
      expect(
        decideClosedStrandedIssue({ ...base, contentInMain: "partial", candidateImportRecorded: true }),
      ).toMatchObject({ action: "notify_partial" });
    });
    it("none・unknown・未確認は進めない（developにしか無いIssue）", () => {
      for (const contentInMain of ["none", "unknown", undefined] as const) {
        expect(decideClosedStrandedIssue({ ...base, contentInMain })).toEqual({
          action: "skip",
          reason: "closed_not_in_main_yet",
        });
      }
    });
  });

  describe("openの判定", () => {
    const base = {
      status: "develop" as const,
      mergedPullRequest: MERGED,
      compareWithMain: { aheadBy: 2 },
    };
    it("all ならdoneを報告してcloseする", () => {
      expect(decideMergedOpenIssue({ ...base, contentInMain: "all" })).toEqual({
        action: "close",
        pullRequestUrl: MERGED.url,
        reportDone: true,
      });
    });
    it("partial は人へ渡す", () => {
      expect(decideMergedOpenIssue({ ...base, contentInMain: "partial" })).toEqual({
        action: "notify_partial",
        pullRequestUrl: MERGED.url,
        pullRequestHeadSha: MERGED.headSha,
      });
    });
    it("partial でも候補を経由した形跡が無いと確かめられたら、人へ渡さず待つ（#6067）", () => {
      expect(
        decideMergedOpenIssue({ ...base, contentInMain: "partial", candidateImportRecorded: false }),
      ).toEqual({ action: "skip", reason: "open_not_in_main_yet" });
    });
    it("リリース後は祖先になり、partialでも done へ進む（#6067）", () => {
      expect(
        decideMergedOpenIssue({
          ...base,
          compareWithMain: { aheadBy: 0 },
          contentInMain: "partial",
          candidateImportRecorded: false,
        }),
      ).toEqual({ action: "close", pullRequestUrl: MERGED.url, reportDone: true });
    });
    it("none・unknown は見送る", () => {
      for (const contentInMain of ["none", "unknown", undefined] as const) {
        expect(decideMergedOpenIssue({ ...base, contentInMain })).toEqual({
          action: "skip",
          reason: "open_not_in_main_yet",
        });
      }
    });
  });

  it("通知は同じ先端について1回だけ", () => {
    const body = buildPartialInMainComment({
      issueNumber: 7,
      pullRequestUrl: MERGED.url,
      pullRequestHeadSha: "abc",
    });
    expect(hasPartialInMainNotice([body], 7, "abc")).toBe(true);
    expect(hasPartialInMainNotice([body], 7, "def")).toBe(false);
    expect(hasPartialInMainNotice([body], 8, "abc")).toBe(false);
  });
});

describe("releaseLeftoverForSkip（#6257）", () => {
  it("反映済みの途中PRはinterim、未反映は消し、確かめられないものは前の値を保つ", () => {
    expect(releaseLeftoverForSkip("open_interim_released", undefined)).toBe("interim");
    expect(releaseLeftoverForSkip("open_interim_pull_request", "none")).toBeNull();
    expect(releaseLeftoverForSkip("open_interim_pull_request", "partial")).toBeUndefined();
    expect(releaseLeftoverForSkip("open_not_in_main_yet", "unknown")).toBeUndefined();
    expect(releaseLeftoverForSkip("open_compare_unavailable", undefined)).toBeUndefined();
  });
});
