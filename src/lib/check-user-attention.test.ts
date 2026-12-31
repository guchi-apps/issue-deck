import { describe, expect, it } from "vitest";

import {
  areIssueMergeChecksRunning,
  formatCheckUserListCount,
  isCheckUserWaitingForAgent,
  isMergeCheckRunning,
  selectCheckUserRunningIssueIds,
} from "@/lib/check-user-attention";
import { AI_REVIEW_NONE } from "@/lib/github/check-rollup";
import type { SessionPlanRequestView } from "@/lib/dispatch/session-plan-request";
import type { SessionQuestionRequestView } from "@/lib/dispatch/session-question-request";
import type { DispatchJobView } from "@/lib/dispatch/dispatch-job";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import type { Issue } from "@/types/issue";
import type { PullRequestSummary } from "@/types/pull-request";

const REPO = "guchi-apps/shopping-list";
const NOW = Date.parse("2026-08-22T12:00:00.000Z");

function label(name: string) {
  return { name, color: "ffffff", description: null };
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-100",
    number: 100,
    title: "サンプルIssue",
    body: "",
    state: "open",
    stateReason: null,
    repositoryFullName: REPO,
    repositoryPrivate: false,
    repositoryArchived: false,
    author: { login: "author-user" },
    assignee: null,
    labels: [label("00.check-user"), label("01.check-merge")],
    milestone: null,
    commentCount: 0,
    createdAt: "2026-08-22T00:00:00.000Z",
    updatedAt: "2026-08-22T00:00:00.000Z",
    closedAt: null,
    checkUserLabeledAt: "2026-08-22T01:00:00.000Z",
    qaAnswerPendingAt: null,
    lastCommentAt: null,
    dispatchPendingAt: null,
    manualStepVerifiedAt: null,
    projectStatus: null,
    htmlUrl: `https://github.com/${REPO}/issues/100`,
    hasUnreadComments: false,
    ...overrides,
  };
}

function makePullRequest(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  return {
    ciRunId: null,
    ciChecks: [],
    id: `${REPO}#146`,
    repositoryFullName: REPO,
    repositoryPrivate: false,
    number: 146,
    title: "PRのタイトル",
    htmlUrl: `https://github.com/${REPO}/pull/146`,
    authorLogin: "claude",
    draft: false,
    state: "open",
    merged: false,
    mergedAt: null,
    baseRef: "develop",
    headRef: "issue-100",
    headSha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
    kind: "issue",
    linkedIssueNumber: 100,
    linkedIssueNumbers: [100],
    autoMergeEnabled: false,
    linkedIssueCheckUser: true,
    linkedIssueCheckReason: "merge",
    ciState: "success",
    mergeJudgement: { state: "unknown", step: null, runUrl: null, aiReview: AI_REVIEW_NONE },
    mergeable: null,
    repairWorkflowAvailability: {},
    repairRun: null,
    reviewVerdict: null,
    releaseVerification: null,
    createdAt: "2026-08-22T00:00:00.000Z",
    updatedAt: "2026-08-22T00:00:00.000Z",
    ...overrides,
  };
}

function makeSession(overrides: Partial<DispatchSessionView> = {}): DispatchSessionView {
  return {
    host: "subpc",
    tmuxSessionName: "issue-deck-issue-100",
    repositoryFullName: REPO,
    issueNumber: 100,
    issueTitle: null,
    issueId: null,
    state: "ALIVE",
    exitStatus: null,
    firstSeenAt: "2026-08-22T00:00:00.000Z",
    lastReportedAt: new Date(NOW - 10_000).toISOString(),
    activity: "WORKING",
    activityAt: null,
    remoteControlUrl: null,
    previewUrl: null,
    answerInApp: false,
    reapAt: null,
    reapReason: null,
    codexThreadKnown: null,
    step: null,
    stepAt: null,
    stepSeenAt: null,
    interruptedReason: null,
    interruptedAt: null,
    waitingTool: null,
    waitingTarget: null,
    models: [],
    ...overrides,
  };
}

function makePlanRequest(
  overrides: Partial<SessionPlanRequestView> = {},
): SessionPlanRequestView {
  return {
    id: "plan-1",
    repositoryFullName: REPO,
    issueNumber: 100,
    hostName: "subpc",
    plan: "## 要約",
    status: "WAITING",
    createdAt: new Date(NOW - 60_000).toISOString(),
    expiresAt: new Date(NOW + 29 * 60 * 1000).toISOString(),
    decidedAt: null,
    delivered: false,
    ...overrides,
  };
}

function makeQuestionRequest(
  overrides: Partial<SessionQuestionRequestView> = {},
): SessionQuestionRequestView {
  return {
    id: "question-1",
    repositoryFullName: REPO,
    issueNumber: 100,
    hostName: "subpc",
    questions: [],
    context: null,
    answers: null,
    status: "WAITING",
    createdAt: new Date(NOW - 60_000).toISOString(),
    expiresAt: new Date(NOW + 4 * 60 * 1000).toISOString(),
    decidedAt: null,
    delivered: false,
    ...overrides,
  };
}

function context(overrides: Partial<Parameters<typeof isCheckUserWaitingForAgent>[1]> = {}) {
  return { pullRequests: [], sessions: [], now: NOW, ...overrides };
}

describe("isCheckUserWaitingForAgent", () => {
  it("00.check-userが付いていなければ常にfalse", () => {
    expect(
      isCheckUserWaitingForAgent(makeIssue({ labels: [] }), {
        ...context({ pullRequests: [makePullRequest({ ciState: "pending" })] }),
      }),
    ).toBe(false);
  });

  it("計画レビューの作成中は、計画の承認待ちがあっても実行中とみなす（#3625）", () => {
    const planJob = {
      repositoryFullName: REPO,
      issueNumber: 100,
      kind: "PLAN_REVIEW",
      status: "RUNNING",
      finishedAt: null,
      createdAt: "2026-08-22T11:59:00.000Z",
    } as unknown as DispatchJobView;
    const plan = makeIssue({ labels: [label("00.check-user"), label("01.check-plan")] });
    expect(isCheckUserWaitingForAgent(plan, context({ jobs: [planJob] }))).toBe(true);
    expect(
      isCheckUserWaitingForAgent(
        plan,
        context({ jobs: [{ ...planJob, status: "FAILED", finishedAt: "2026-08-22T11:00:00.000Z" }] }),
      ),
    ).toBe(false);
  });

  it("対応PRのCIが実行中なら実行中とみなす", () => {
    expect(
      isCheckUserWaitingForAgent(
        makeIssue(),
        context({ pullRequests: [makePullRequest({ ciState: "pending" })] }),
      ),
    ).toBe(true);
  });

  it("対応PRのコンフリクト自動解消が走っている間は実行中とみなす（#4924）", () => {
    const blocked = makeIssue({ labels: [label("00.check-user"), label("01.check-blocked")] });
    const repairRun = { kind: "conflict" as const, startedAt: "2026-08-22T11:55:00.000Z", runUrl: null };
    expect(
      isCheckUserWaitingForAgent(
        blocked,
        context({ pullRequests: [makePullRequest({ mergeable: false, repairRun })] }),
      ),
    ).toBe(true);
    expect(
      isCheckUserWaitingForAgent(
        blocked,
        context({ pullRequests: [makePullRequest({ mergeable: false, repairRun: null })] }),
      ),
    ).toBe(false);
  });

  it("自動マージ可否の判定中も実行中とみなす（#2081と同じ判定）", () => {
    const pullRequest = makePullRequest({
      mergeJudgement: {
        state: "pending",
        step: null,
        runUrl: null,
        aiReview: AI_REVIEW_NONE,
      },
    });
    expect(
      isCheckUserWaitingForAgent(makeIssue(), context({ pullRequests: [pullRequest] })),
    ).toBe(true);
  });

  it("CIが確定していて判定も終わっていれば実行中ではない", () => {
    expect(
      isCheckUserWaitingForAgent(makeIssue(), context({ pullRequests: [makePullRequest()] })),
    ).toBe(false);
  });

  it("対応PRが無くても、DeskMiniのセッションが作業中なら実行中とみなす", () => {
    expect(
      isCheckUserWaitingForAgent(
        makeIssue({ labels: [label("00.check-user"), label("01.check-plan")] }),
        context({ sessions: [makeSession()] }),
      ),
    ).toBe(true);
  });

  it("セッションが入力待ち・終了済み・報告が古いものは実行中ではない", () => {
    const plan = makeIssue({ labels: [label("00.check-user"), label("01.check-plan")] });
    expect(
      isCheckUserWaitingForAgent(
        plan,
        context({ sessions: [makeSession({ activity: "WAITING_INPUT" })] }),
      ),
    ).toBe(false);
    expect(
      isCheckUserWaitingForAgent(plan, context({ sessions: [makeSession({ state: "EXITED" })] })),
    ).toBe(false);
    expect(
      isCheckUserWaitingForAgent(
        plan,
        context({
          sessions: [makeSession({ lastReportedAt: new Date(NOW - 10 * 60 * 1000).toISOString() })],
        }),
      ),
    ).toBe(false);
  });

  it("計画の承認待ちがあれば、セッションが作業中でも実行中ではない（#2238）", () => {
    const issue = makeIssue({ labels: [label("00.check-user"), label("01.check-plan")] });
    expect(
      isCheckUserWaitingForAgent(
        issue,
        context({ sessions: [makeSession()], planRequests: [makePlanRequest()] }),
      ),
    ).toBe(false);
  });

  it("質問の回答待ちがあれば、セッションが作業中でも実行中ではない（#2238）", () => {
    const issue = makeIssue({ labels: [label("00.check-user"), label("01.check-input")] });
    expect(
      isCheckUserWaitingForAgent(
        issue,
        context({ sessions: [makeSession()], questionRequests: [makeQuestionRequest()] }),
      ),
    ).toBe(false);
  });

  it("対応PRのCIが実行中でも、答えを待っているなら実行中ではない（#2238）", () => {
    expect(
      isCheckUserWaitingForAgent(
        makeIssue(),
        context({
          pullRequests: [makePullRequest({ ciState: "pending" })],
          planRequests: [makePlanRequest()],
        }),
      ),
    ).toBe(false);
    expect(
      isCheckUserWaitingForAgent(
        makeIssue(),
        context({
          pullRequests: [makePullRequest({ ciState: "pending" })],
          questionRequests: [makeQuestionRequest()],
        }),
      ),
    ).toBe(false);
  });

  it("答えが済んだ・別Issueの待ちは材料にしない（#2238）", () => {
    const issue = makeIssue({ labels: [label("00.check-user"), label("01.check-plan")] });
    expect(
      isCheckUserWaitingForAgent(
        issue,
        context({
          sessions: [makeSession()],
          planRequests: [
            makePlanRequest({
              status: "APPROVED",
              decidedAt: new Date(NOW - 1_000).toISOString(),
            }),
          ],
        }),
      ),
    ).toBe(true);
    expect(
      isCheckUserWaitingForAgent(
        issue,
        context({ sessions: [makeSession()], planRequests: [makePlanRequest({ issueNumber: 999 })] }),
      ),
    ).toBe(true);
  });

  it("別Issueのセッションは材料にしない", () => {
    expect(
      isCheckUserWaitingForAgent(
        makeIssue({ labels: [label("00.check-user"), label("01.check-plan")] }),
        context({ sessions: [makeSession({ issueNumber: 999 })] }),
      ),
    ).toBe(false);
  });
});

describe("selectCheckUserRunningIssueIds", () => {
  it("実行中のIssueだけを集める", () => {
    const running = makeIssue({ id: "running", number: 100 });
    const actionable = makeIssue({
      id: "actionable",
      number: 101,
      htmlUrl: `https://github.com/${REPO}/issues/101`,
    });
    const ids = selectCheckUserRunningIssueIds(
      [running, actionable],
      context({ pullRequests: [makePullRequest({ ciState: "pending" })] }),
    );
    expect([...ids]).toEqual(["running"]);
  });

  it("計画・質問の待ちを抱えた2件は、セッションが作業中でも実行中に数えない（#2238）", () => {
    // #2238の再現。どちらもサブPCのセッションが`WORKING`のまま残っており、
    // 待ちを見ないと2件とも実行中に落ちて左メニューの件数が0になっていた
    const planIssue = makeIssue({
      id: "plan",
      number: 2236,
      labels: [label("00.check-user"), label("01.check-plan")],
    });
    const questionIssue = makeIssue({
      id: "question",
      number: 2237,
      labels: [label("00.check-user"), label("01.check-input")],
    });
    const sessions = [makeSession({ issueNumber: 2236 }), makeSession({ issueNumber: 2237 })];

    expect([
      ...selectCheckUserRunningIssueIds([planIssue, questionIssue], context({ sessions })),
    ]).toEqual(["plan", "question"]);

    expect([
      ...selectCheckUserRunningIssueIds(
        [planIssue, questionIssue],
        context({
          sessions,
          planRequests: [makePlanRequest({ issueNumber: 2236 })],
          questionRequests: [makeQuestionRequest({ issueNumber: 2237 })],
        }),
      ),
    ]).toEqual([]);
  });
});

describe("formatCheckUserListCount", () => {
  it("実行中が無ければnull（呼び出し側が今までどおりの件数を出す）", () => {
    expect(formatCheckUserListCount(3, 0)).toBeNull();
  });

  it("実行中があれば、メニューと同じ件数に内訳を添える", () => {
    expect(formatCheckUserListCount(3, 1)).toBe("2件、実行中1件");
  });

  it("全件が実行中でも0件を下回らない", () => {
    expect(formatCheckUserListCount(2, 3)).toBe("0件、実行中3件");
  });

  // #2398: 保留中は一覧から外してあるので、listedCountに入っていない。差ではなくそのまま足す
  it("保留中があれば内訳に添える", () => {
    expect(formatCheckUserListCount(2, 0, 2)).toBe("2件、保留中2件");
  });

  it("実行中と保留中が両方あれば並べる", () => {
    expect(formatCheckUserListCount(3, 1, 2)).toBe("2件、実行中1件、保留中2件");
  });

  it("保留中も実行中も無ければ今までどおりnull", () => {
    expect(formatCheckUserListCount(3, 0, 0)).toBeNull();
  });
});

describe("isMergeCheckRunning（#6398）", () => {
  const pendingJudgement = {
    state: "pending" as const,
    step: null,
    runUrl: null,
    aiReview: AI_REVIEW_NONE,
  };

  it("CI実行中・自動マージ判定中は実行中", () => {
    expect(isMergeCheckRunning(makePullRequest({ ciState: "pending" }))).toBe(true);
    expect(isMergeCheckRunning(makePullRequest({ mergeJudgement: pendingJudgement }))).toBe(true);
  });

  it("CIが失敗していれば、判定中でも実行中にしない", () => {
    const pullRequest = makePullRequest({ ciState: "failure", mergeJudgement: pendingJudgement });
    expect(isMergeCheckRunning(pullRequest)).toBe(false);
  });

  it("コンフリクトは実行中にしないが、自動解消中は実行中", () => {
    const conflicted = { ciState: "pending" as const, mergeable: false };
    expect(isMergeCheckRunning(makePullRequest(conflicted))).toBe(false);
    const repairing = makePullRequest({
      ...conflicted,
      repairRun: { kind: "conflict" } as PullRequestSummary["repairRun"],
    });
    expect(isMergeCheckRunning(repairing)).toBe(true);
  });

  it("Issue詳細は、失敗したPRが1件でもあれば実行中にしない", () => {
    const pr = {
      state: "open" as const,
      draft: false,
      merged: false,
      mergeable: null,
      repairRun: null,
      mergeJudgement: makePullRequest().mergeJudgement,
    };
    const labels = makeIssue().labels;
    const running = { ...pr, ciStatus: "in_progress" as const };
    expect(areIssueMergeChecksRunning(labels, [running])).toBe(true);
    expect(areIssueMergeChecksRunning(labels, [running, { ...pr, ciStatus: "failure" }])).toBe(false);
    expect(areIssueMergeChecksRunning([label("00.check-user")], [running])).toBe(false);
  });
});

it("手作業セッションがコマンドの承認を待つ間は、作業中と報告されていても人の番（#6678）", () => {
  const labels = [label("00.check-user"), label("01.check-input")];
  const session = {
    repositoryFullName: REPO,
    issueNumber: 100,
    state: "ALIVE",
    activity: "WORKING",
    lastReportedAt: new Date(NOW).toISOString(),
  } as DispatchSessionView;
  const context = { pullRequests: [], sessions: [session], now: NOW };
  expect(isCheckUserWaitingForAgent(makeIssue({ labels }), context)).toBe(true);
  const waiting = makeIssue({ labels, manualStepAutomation: { state: "attention", note: null } });
  expect(isCheckUserWaitingForAgent(waiting, context)).toBe(false);
});
