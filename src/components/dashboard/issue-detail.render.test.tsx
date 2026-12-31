// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { IssueDetail } from "@/components/dashboard/issue-detail";
import { MobileIssueDetail } from "@/components/dashboard/mobile/mobile-issue-detail";
import type { DispatchHostView, DispatchJobView } from "@/lib/dispatch/dispatch-job";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import {
  QA_ANSWER_MARKER,
  QUESTION_COMMENT_MARKER,
} from "@/lib/github/ask-claude";
import { selectScheduledRunQueuedMarks } from "@/lib/nightly-run";
import type { Issue, IssueComment } from "@/types/issue";
import type { ConnectedRepository } from "@/types/repository";

/**
 * 質問Issueの出口（#1770）が、コメント欄の下に出ることを確かめる。
 *
 * 表示条件そのもの（`canCloseAskRepoQuestion`）は`lib/github/ask-claude.test.ts`が見ているので、
 * ここでは**画面のどこに出るか**と**主ボタンがどれか**だけを見る。フックの戻り値は毎レンダー
 * 同じ参照を返す（都度作ると依存配列が変わり続けて再レンダーが止まらない）。
 */
const comments: IssueComment[] = [
  {
    id: "comment-1",
    author: { login: "guchi" },
    createdAtLabel: "2026/08/01 09:00",
    body: `@claude 質問: ラベルはどこで付いていますか？\n\n${QUESTION_COMMENT_MARKER}`,
    reactionCount: 0,
  },
  {
    id: "comment-2",
    author: { login: "github-actions[bot]" },
    createdAtLabel: "2026/08/01 09:10",
    body: `issue-labels.ymlが付けています。\n\n${QA_ANSWER_MARKER}`,
    reactionCount: 0,
  },
];

const commentsState = { comments, isLoading: false, error: null, setComments: vi.fn(), refresh: vi.fn() };
const subIssues = { relations: { parent: null, children: [] }, isLoading: false };
const manualStepPrerequisites = { prerequisites: [], summary: null, dependents: [] };
const taskList = {
  body: "本文",
  progress: { completed: 0, total: 0 },
  isToggling: false,
  error: null,
  toggleTask: vi.fn(),
};
const commentSummaries = {
  summaries: {},
  generatingIds: new Set<number>(),
  errors: {},
  notConfigured: false,
  generate: vi.fn(),
};
const workflowRun: {
  run: { status: string } | null;
  isLoading: boolean;
  runId: number | null;
  commentId: string | null;
} = { run: null, isLoading: false, runId: null, commentId: null };
const issueMutations = {
  updateIssue: vi.fn(),
  deleteIssue: vi.fn(),
  isSubmitting: false,
  error: null,
  setError: vi.fn(),
};
const commentMutations = {
  createComment: vi.fn(),
  updateComment: vi.fn(),
  deleteComment: vi.fn(),
  isSubmitting: false,
  error: null,
  setError: vi.fn(),
};
const dispatchState: {
  hosts: DispatchHostView[];
  jobs: DispatchJobView[];
  sessions: DispatchSessionView[];
  planRequests: unknown[];
  concurrency: number;
  isLoaded: boolean;
  error: string | null;
  isSubmitting: boolean;
  agentPause: { claude: string | null; codex: string | null };
  enqueue: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  setError: ReturnType<typeof vi.fn>;
} = {
  hosts: [],
  jobs: [],
  sessions: [],
  planRequests: [],
  concurrency: 2,
  isLoaded: true,
  error: null,
  isSubmitting: false,
  // エージェント別の一時停止（#2994）。既定は両方とも稼働中
  agentPause: { claude: null, codex: null },
  enqueue: vi.fn(),
  cancel: vi.fn(),
  setError: vi.fn(),
};
const pullRequestLinks: [] = [];
const pullRequestsState = {
  pullRequests: [],
  loadFailed: false,
  isLoadingDetails: false,
  refresh: vi.fn(),
};
const mergeMutation = {
  mergePullRequest: vi.fn(),
  isSubmitting: false,
  error: null,
  setError: vi.fn(),
};

vi.mock("@/hooks/use-issue-comments", () => ({ useIssueComments: () => commentsState }));
const openRemoteSessions = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-reference-navigation", () => ({
  useReferenceNavigation: () => ({ openIssue: vi.fn(), openPullRequest: vi.fn(), openRemoteSessions }),
}));
vi.mock("@/hooks/use-issue-sub-issues", () => ({ useIssueSubIssues: () => subIssues }));
vi.mock("@/hooks/use-manual-step-prerequisites", () => ({
  useManualStepPrerequisites: () => manualStepPrerequisites,
}));
vi.mock("@/hooks/use-issue-task-list", () => ({ useIssueTaskList: () => taskList }));
vi.mock("@/hooks/use-issue-comment-summaries", () => ({
  useIssueCommentSummaries: () => commentSummaries,
}));
vi.mock("@/hooks/use-issue-workflow-run", () => ({ useIssueWorkflowRun: () => workflowRun }));
vi.mock("@/hooks/use-issue-mutations", () => ({ useIssueMutations: () => issueMutations }));
vi.mock("@/hooks/use-issue-comment-mutations", () => ({
  useIssueCommentMutations: () => commentMutations,
}));
vi.mock("@/hooks/use-dispatch-state", () => ({ useDispatchState: () => dispatchState }));
vi.mock("@/hooks/use-pull-request-link", () => ({
  usePullRequestLinks: () => ({ links: pullRequestLinks, isLoading: false }),
}));
vi.mock("@/hooks/use-issue-pull-requests", () => ({
  useIssuePullRequests: () => pullRequestsState,
}));
vi.mock("@/hooks/use-pull-request-merge-mutation", () => ({
  usePullRequestMergeMutation: () => mergeMutation,
}));

// 中身の描画はこのテストの対象外。自前でfetchするものだけ差し替える
vi.mock("@/components/dashboard/comment-thread", () => ({
  CommentThread: ({ onDismissCheckUser }: { onDismissCheckUser?: (text?: string) => void }) => (
    <div data-testid="comment-thread">
      <button type="button" data-testid="dismiss-check-user" onClick={() => onDismissCheckUser?.()} />
    </div>
  ),
}));
vi.mock("@/components/dashboard/issue-session-status", () => ({
  IssueSessionStatus: () => null,
  summarizeIssueSession: () => ({ remoteControlUrl: null }),
}));

const repository: ConnectedRepository = {
  id: "repo-1",
  name: "issue-deck",
  fullName: "guchi-apps/issue-deck",
  private: false,
  archived: false,
  hasClaudeWorkflow: true,
  hasLocalStartScript: true,
  dispatchRunnable: false,
  hidden: false,
  favorite: false,
  excludedFromIssueCreation: false,
  releaseCheckSince: null,
};

function buildIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    number: 1,
    title: "[質問] ラベルはどこで付いていますか？",
    body: "本文",
    state: "open",
    stateReason: null,
    repositoryFullName: "guchi-apps/issue-deck",
    repositoryPrivate: false,
    repositoryArchived: false,
    author: { login: "guchi" },
    assignee: null,
    labels: [],
    milestone: null,
    commentCount: comments.length,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    closedAt: null,
    checkUserLabeledAt: null,
    qaAnswerPendingAt: null,
    lastCommentAt: null,
    dispatchPendingAt: null,
    manualStepVerifiedAt: null,
    projectStatus: null,
    htmlUrl: "https://github.com/guchi-apps/issue-deck/issues/1",
    hasUnreadComments: false,
    ...overrides,
  };
}

function detailElement(issue: Issue, overrides: Partial<ComponentProps<typeof IssueDetail>> = {}) {
  return (
    <IssueDetail
      issue={issue}
      issues={[issue]}
      repositories={[repository]}
      currentUserLogin="guchi"
      onEdit={vi.fn()}
      onIssueMoved={vi.fn()}
      onIssueUpdated={vi.fn()}
      onIssueDeleted={vi.fn()}
      onCreateFollowupIssue={vi.fn()}
      onCreateConfigIssue={vi.fn()}
      onCreateCodeReviewFindingIssue={vi.fn()}
      onBulkCreateCodeReviewFindingIssues={vi.fn()}
      onStartCodeReview={vi.fn()}
      onSelectRepository={vi.fn()}
      claudeLocalModel="sonnet"
      codexModel="gpt-6.1-terra"
      {...overrides}
    />
  );
}

function renderDetail(issue: Issue, overrides: Partial<ComponentProps<typeof IssueDetail>> = {}) {
  return render(detailElement(issue, overrides));
}

function mobileDetailElement(
  issue: Issue,
  overrides: Partial<ComponentProps<typeof MobileIssueDetail>> = {},
) {
  return (
    <MobileIssueDetail
      issue={issue}
      issues={[issue]}
      repositories={[repository]}
      currentUserLogin="guchi"
      claudeLocalModel="sonnet"
      codexModel="gpt-6.1-terra"
      onBack={vi.fn()}
      onEdit={vi.fn()}
      onIssueMoved={vi.fn()}
      onIssueUpdated={vi.fn()}
      onIssueDeleted={vi.fn()}
      onCreateFollowupIssue={vi.fn()}
      onCreateConfigIssue={vi.fn()}
      onCreateCodeReviewFindingIssue={vi.fn()}
      onBulkCreateCodeReviewFindingIssues={vi.fn()}
      onStartCodeReview={vi.fn()}
      onSelectRepository={vi.fn()}
      {...overrides}
    />
  );
}

function renderMobileDetail(
  issue: Issue,
  overrides: Partial<ComponentProps<typeof MobileIssueDetail>> = {},
) {
  return render(mobileDetailElement(issue, overrides));
}

/** コメント入力欄そのもの */
function composerTextarea(): HTMLTextAreaElement {
  return screen.getByPlaceholderText("コメントを追加...") as HTMLTextAreaElement;
}

/** コメント入力欄と同じブロックにあるボタンだけを見る（ヘッダーの同名ボタンと区別する） */
function composer(): HTMLElement {
  const block = composerTextarea().closest("div.mt-4");
  if (!block) throw new Error("コメント入力欄のブロックが見つからない");
  return block as HTMLElement;
}

/** ボタンの強さ（`Button`が`data-variant`に出している値）を読む */
function variantOf(name: string): string | null {
  return within(composer()).getByRole("button", { name }).getAttribute("data-variant");
}

/** 入力欄へ下書きを入れる（主ボタンの付け替えは入力の有無で決まる。#2345） */
function typeDraft(text: string): void {
  fireEvent.change(composerTextarea(), { target: { value: text } });
}

afterEach(cleanup);

describe("計画レビューのコメント再取得（#3936）", () => {
  const plan = {
    id: "plan-1",
    repositoryFullName: repository.fullName,
    issueNumber: 1,
    hostName: "subpc",
    plan: "## 要約\n\n計画",
    status: "WAITING",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    decidedAt: null,
    delivered: false,
  };
  const reviewJob = {
    kind: "PLAN_REVIEW",
    repositoryFullName: repository.fullName,
    issueNumber: 1,
    status: "SUCCEEDED",
    createdAt: new Date(Date.now() - 30_000).toISOString(),
    finishedAt: new Date(Date.now() - 20_000).toISOString(),
    planReviewDecidedAt: new Date(Date.now() - 10_000).toISOString(),
    reviewPostedAt: new Date(Date.now() - 15_000).toISOString(),
  } as DispatchJobView;

  afterEach(() => {
    dispatchState.planRequests = [];
    dispatchState.jobs = [];
    commentsState.comments = comments;
    commentsState.refresh.mockClear();
  });

  for (const [name, element] of [
    ["PC", detailElement],
    ["モバイル", mobileDetailElement],
  ] as const) {
    it(`${name}は計画の出し直しとレビュー投稿のたびにコメントを取り直す`, () => {
      const issue = buildIssue({ title: "計画のレビューを確認する" });
      dispatchState.planRequests = [plan];
      // 手元に前の版のレビューがあると、従来の定期再取得は止まっていた。
      commentsState.comments = [
        { ...comments[0], id: "old-plan", body: "<!-- issue-deck:session-plan -->", authorTrusted: true },
        { ...comments[0], id: "old-review", body: "<!-- supervisor:plan-review -->", authorTrusted: true },
      ];

      const view = render(element(issue));
      expect(commentsState.refresh).toHaveBeenCalledTimes(1);

      dispatchState.planRequests = [{ ...plan, id: "plan-2" }];
      view.rerender(element(issue));
      expect(commentsState.refresh).toHaveBeenCalledTimes(2);

      dispatchState.jobs = [reviewJob];
      view.rerender(element(issue));
      expect(commentsState.refresh).toHaveBeenCalledTimes(3);
    });

    it(`${name}はレビュー到着後に推奨と承認操作を同じ欄に表示する`, () => {
      dispatchState.planRequests = [plan];
      commentsState.comments = [
        { ...comments[0], id: "plan", body: "<!-- issue-deck:session-plan -->", authorTrusted: true },
        {
          ...comments[0],
          id: "review",
          body: "## 計画レビュー（G1）\n\n指摘なし。\n\n推奨: このまま承認してよい\n\n<!-- supervisor:plan-review -->",
          authorTrusted: true,
        },
      ];

      render(element(buildIssue({ title: "計画のレビューを確認する" })));
      expect(screen.getByText(/このまま承認してよい/)).toBeTruthy();
      expect(screen.getByRole("button", { name: /承認して実装へ進む/ })).toBeTruthy();
    });
  }
});

describe("IssueDetailのコメント欄の下の操作列（#1770・#2345）", () => {
  it("回答済みの質問Issueでは「回答を確認してクローズ」が出る", () => {
    renderDetail(buildIssue());
    expect(within(composer()).getByRole("button", { name: "回答を確認してクローズ" })).toBeTruthy();
  });

  it("入力が空なら、クローズが主ボタンで「コメント」は枠なしまで沈む", () => {
    renderDetail(buildIssue());
    expect(variantOf("回答を確認してクローズ")).toBe("default");
    expect(variantOf("リモートセッションで聞く")).toBe("outline");
    expect(variantOf("コメント")).toBe("ghost");
  });

  it("入力があれば、主ボタンが「コメント」へ移りクローズは枠線へ下がる", () => {
    renderDetail(buildIssue());
    typeDraft("その場合、`11.local`が付いたままだとどうなりますか？");
    expect(variantOf("コメント")).toBe("default");
    expect(variantOf("回答を確認してクローズ")).toBe("outline");
  });

  it("空白だけの入力では主ボタンが移らない", () => {
    renderDetail(buildIssue());
    typeDraft("   ");
    expect(variantOf("回答を確認してクローズ")).toBe("default");
  });

  it("通常のIssueでは出ず、「コメント」が主ボタンのまま", () => {
    renderDetail(buildIssue({ title: "ログイン画面のレイアウトを見直す" }));
    expect(within(composer()).queryByRole("button", { name: "回答を確認してクローズ" })).toBeNull();
    expect(variantOf("コメント")).toBe("default");
  });

  it("回答待ち（最後が質問コメント）ではクローズが出ず、「コメント」が主ボタン", () => {
    commentsState.comments = [comments[0]];
    try {
      renderDetail(buildIssue());
      expect(
        within(composer()).queryByRole("button", { name: "回答を確認してクローズ" }),
      ).toBeNull();
      expect(variantOf("コメント")).toBe("default");
    } finally {
      commentsState.comments = comments;
    }
  });
});

/**
 * `Ctrl`+`Enter`は常に「コメント」（#2345）。**クローズには割り当てない。** 質問の送信は#5047で廃止した。
 */
describe("IssueDetailのコメント欄のCtrl+Enter（#2345）", () => {
  afterEach(() => commentMutations.createComment.mockReset());

  function pressCtrlEnter(): void {
    fireEvent.keyDown(composerTextarea(), { key: "Enter", ctrlKey: true });
  }

  it("質問Issueでも、ふつうのコメントとして投稿する", () => {
    renderDetail(buildIssue());
    typeDraft("続きの質問です");
    pressCtrlEnter();
    expect(commentMutations.createComment.mock.calls[0][0]).toEqual(
      expect.objectContaining({ body: "続きの質問です" }),
    );
    expect(commentMutations.createComment.mock.calls[0][0]).not.toHaveProperty("askQuestion");
  });

  it("スマホも同じ", () => {
    renderMobileDetail(buildIssue());
    typeDraft("スマホから続きの質問です");
    pressCtrlEnter();
    const body = commentMutations.createComment.mock.calls[0][0].body as string;
    expect(body).toBe("スマホから続きの質問です");
    expect(body).not.toContain(QUESTION_COMMENT_MARKER);
  });
});

/**
 * スマホの詳細にも同じ出口を置く（#1770）。こちらは同じ操作が⋯メニューの奥にしかなく、
 * 開き直さないと終えられなかった
 */
describe("MobileIssueDetailのコメント欄の下の操作列（#1770・#2345）", () => {
  it("入力が空なら、クローズが主ボタンで「コメント」は枠なしまで沈む", () => {
    renderMobileDetail(buildIssue());
    expect(variantOf("回答を確認してクローズ")).toBe("default");
    expect(variantOf("コメント")).toBe("ghost");
  });

  it("入力があれば、主ボタンが「コメント」へ移る（PCと同じ）", () => {
    renderMobileDetail(buildIssue());
    typeDraft("続きの質問です");
    expect(variantOf("コメント")).toBe("default");
    expect(variantOf("回答を確認してクローズ")).toBe("outline");
  });

  it("通常のIssueでは出ない", () => {
    renderMobileDetail(buildIssue({ title: "ログイン画面のレイアウトを見直す" }));
    expect(within(composer()).queryByRole("button", { name: "回答を確認してクローズ" })).toBeNull();
  });
});

/**
 * 実行を開始した直後は、進捗（Project Status）もジョブもセッションもまだ画面へ届かない（#1815）。
 *
 * 届いているのは**積むより先に付けている`11.local`だけ**なので、これを見ずに開始ボタンを
 * 出し続けると、押した後もまったく同じ主ボタンが残り、効かなかったように見える。
 */
describe("実行を開始したIssueの開始ボタン（#1815）", () => {
  const localLabel = [{ name: "11.local", color: "d73a4a", description: null }];

  it("PCは、`11.local`が付いていれば開始ボタンを出さない", () => {
    renderDetail(buildIssue({ title: "ログイン画面のレイアウトを見直す", labels: localLabel }));
    expect(screen.queryByRole("button", { name: /で開始$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "実装を開始" })).toBeNull();
  });

  it("PCは、`11.local`が無ければ従来どおり開始ボタンを出す", () => {
    renderDetail(buildIssue({ title: "ログイン画面のレイアウトを見直す" }));
    expect(screen.getByRole("button", { name: /GitHub Actionsで開始/ })).toBeTruthy();
  });

  it("スマホも同じ（`11.local`が付いていれば出さない）", () => {
    renderMobileDetail(
      buildIssue({ title: "ログイン画面のレイアウトを見直す", labels: localLabel }),
    );
    expect(screen.queryByRole("button", { name: /で開始$/ })).toBeNull();
  });

  it("スマホも、`11.local`が無ければ従来どおり出す", () => {
    renderMobileDetail(buildIssue({ title: "ログイン画面のレイアウトを見直す" }));
    expect(screen.getByRole("button", { name: /GitHub Actionsで開始/ })).toBeTruthy();
  });

  /** ボタンを消したぶん、何が起きているのかは`IssueStatusCard`が1行で出す */
  it("開始ボタンの代わりに「ローカルで対応中」が出る", () => {
    renderMobileDetail(
      buildIssue({ title: "ログイン画面のレイアウトを見直す", labels: localLabel }),
    );
    expect(screen.getByText("ローカルで対応中")).toBeTruthy();
  });
});

/**
 * GitHub Actionsで実装が走っている最中も、サブPCの起動ボタンだけは残っていた（#2032）。
 *
 * 進捗が`Implementation`へ進むため「実装を開始」ダイアログは消えるが、そこが消えると
 * `StartLocalSessionButton`の起動ボタンが出る（落ちたセッションを立て直すための導線・#1349）。
 * ジョブもセッションもまだ無く、停止フラグ（`11.local`）はActions側が判定を終えた後では
 * 効かないので、押すと同じ`issue-<番号>`ブランチをActionsとサブPCが別々に進める。
 */
describe("GitHub Actionsが走っているIssueの起動ボタン（#2032）", () => {
  /** 起動先が1台だけなら、ボタンの文言はそのホスト名になる（`StartLocalSessionButton`） */
  const subpc = {
    name: "subpc",
    repositories: ["guchi-apps/issue-deck"],
    contractVersion: 2,
    online: true,
    lastSeenAt: "2026-08-20T00:00:00.000Z",
    sessionControlCapable: true,
    instructionCapable: true,
    manualStepCapable: true,
    manualStepAbortCapable: null,
    manualStepValuesCapable: null,
    manualStepVpsCapable: null,
    planReviewCapable: null,
    codeReviewCapable: null,
    codexCapable: null,
    codexRemoteControlCapable: null,
    manualStepSessionCapable: null,
    chatCodexCapable: null,
    selfUpdateCapable: null,
    previewCapable: null,
    rebootCapable: null,
    reboot: null,
    previewRepositories: null,
    preview: null,
    maxSessions: 12,
    liveSessions: 0,
    metrics: null,
    launchHold: null,
    checkout: null,
  };

  /** Actionsが実装中のIssue。`Implementation`なので「実装を開始」ダイアログは出ない */
  function runningIssue() {
    return buildIssue({
      title: "ログイン画面のレイアウトを見直す",
      projectStatus: "Implementation",
    });
  }

  function withState(run: { status: string } | null, body: () => void) {
    dispatchState.hosts = [subpc];
    workflowRun.run = run;
    try {
      body();
    } finally {
      dispatchState.hosts = [];
      workflowRun.run = null;
    }
  }

  it("PCは、Actionsの実行中なら起動ボタンを出さない", () => {
    withState({ status: "in_progress" }, () => {
      renderDetail(runningIssue());
      expect(screen.queryByRole("button", { name: /で開始$/ })).toBeNull();
    });
  });

  it("PCは、Actionsの実行が終わっていれば従来どおり出す（立て直しの導線を塞がない）", () => {
    withState({ status: "completed" }, () => {
      renderDetail(runningIssue());
      expect(screen.getByRole("button", { name: "DeskMiniで開始" })).toBeTruthy();
    });
  });

  it("スマホも同じ（実行中なら出さない）", () => {
    withState({ status: "queued" }, () => {
      renderMobileDetail(runningIssue());
      expect(screen.queryByRole("button", { name: /で開始$/ })).toBeNull();
    });
  });

  it("スマホも、実行が終わっていれば従来どおり出す", () => {
    withState({ status: "completed" }, () => {
      renderMobileDetail(runningIssue());
      expect(screen.getByRole("button", { name: "DeskMiniで開始" })).toBeTruthy();
    });
  });
});

/**
 * フッターが画面下端に浮いているため（#5990）、スマホはスクロール領域の下端にそのぶんの余白が
 * 無いと、最下部までスクロールしたときコメント入力欄の操作列へ重なる（#1793）。
 *
 * jsdomでは実寸を測れないので、`mobile-screen-scroll-container.test.ts`（#1664）と同じく
 * クラスの有無で規約を固定する。
 */
describe("Issue詳細の下端の余白（#1793）", () => {
  function scrollContainer(): HTMLElement {
    const container = document.querySelector("[data-scroll-container]");
    if (!container) throw new Error("スクロール領域が見つからない");
    return container as HTMLElement;
  }

  // 浮かせたフッターのぶん（#5990）
  it("スマホはスクロール領域にフッターぶんの下余白がある", () => {
    renderMobileDetail(buildIssue());
    expect(scrollContainer().className).toContain("pb-(--mobile-nav-space)");
  });
});

/**
 * 確認待ちの案内は、セッションの状態（`/api/dispatch`）が届いてから出す（#1810）。
 *
 * 取得前の`sessions`は`[]`で、ローカルセッションが入力待ちかどうかは分からない。それを
 * 「入力待ちではない」と読むと、Remote Controlの案内を出すべき場面で承認欄への案内を
 * 先に出してしまう（実際、サブPCで走っているIssueを開くと一瞬だけそちらが見えていた）。
 *
 * ここで使う`checkUserIssue()`は理由が`01.check-input`＝行き先が常に承認欄（コメント欄末尾）
 * になるケースで、#2924で行き先が計画・質問・対応PRのときだけ案内を出さなくした後も、
 * この理由では従来どおり出る（`issue-status-card.test.tsx`が出し分け自体のテストを持つ）。
 */
describe("確認待ちの案内が出るタイミング（#1810）", () => {
  const waitingSession = {
    host: "subpc",
    tmuxSessionName: "issue-deck-issue-1810",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1,
    issueTitle: null,
    issueId: null,
    state: "ALIVE" as const,
    exitStatus: null,
    firstSeenAt: "2026-08-01T00:00:00.000Z",
    lastReportedAt: "2026-08-01T00:10:00.000Z",
    activity: "WAITING_INPUT" as const,
    activityAt: "2026-08-01T00:10:00.000Z",
    remoteControlUrl: "https://claude.ai/code/session_abc",
    previewUrl: null,
    codexThreadKnown: null,
    step: null,
    stepAt: null,
    stepSeenAt: null,
    interruptedReason: null,
    interruptedAt: null,
  };

  const checkUserIssue = () =>
    buildIssue({
      title: "DeskMiniで実装中のIssue",
      labels: ["00.check-user", "01.check-input", "11.local"].map((name) => ({
        name,
        color: "d73a4a",
        description: null,
      })),
    });

  function withSessions<T>(sessions: unknown[], isLoaded: boolean, run: () => T): T {
    const prev = { sessions: dispatchState.sessions, isLoaded: dispatchState.isLoaded };
    Object.assign(dispatchState, { sessions, isLoaded });
    try {
      return run();
    } finally {
      Object.assign(dispatchState, prev);
    }
  }

  it("PCは、届くまで承認欄への案内を出さない", () => {
    withSessions([], false, () => {
      renderDetail(checkUserIssue());
      expect(screen.queryByText("質問への回答が必要です")).toBeNull();
      expect(screen.queryByRole("button", { name: /承認欄へ移動/ })).toBeNull();
    });
  });

  /** 案内パネル（`CheckUserReasonNotice`）の中だけを見る（コメント欄の案内にも同名のリンクがある） */
  function guidancePanel(): HTMLElement {
    // 見出しは`<p>`の中の`<span>`（#2057で「待機中」タグを同じ行へ寄せた）。
    // パネルはその外側のdivなので、階層の数ではなく`closest`で辿る
    const panel = screen.getByText("質問への回答が必要です").closest("div");
    if (!panel) throw new Error("確認待ちの案内が見つからない");
    return panel;
  }

  /**
   * 計画への返事待ち（#2061）。**セッション表示のすぐ下**に出るので、待っている間は
   * ここが唯一の答える場所になる（切れると従来どおり端末の承認プロンプトへ戻る）。
   */
  it("PCは、計画の返事待ちがあれば承認パネルを出す", () => {
    const prev = dispatchState.planRequests;
    dispatchState.planRequests = [
      {
        id: "req-1",
        repositoryFullName: repository.fullName,
        issueNumber: 1,
        hostName: "subpc",
        plan: "## 要約\n\n**計画の承認パネルをIssue詳細に出す**",
        status: "WAITING",
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 27 * 60_000).toISOString(),
        decidedAt: null,
        delivered: false,
      },
    ];
    try {
      withSessions([waitingSession], true, () => {
        renderDetail(checkUserIssue());
        expect(screen.getByText("計画の承認を待っています")).toBeTruthy();
        expect(screen.getByRole("button", { name: /承認して実装へ進む/ })).toBeTruthy();
      });
    } finally {
      dispatchState.planRequests = prev;
    }
  });

  /** #6021。確認待ちはタイトル欄のバッジ1か所で言い、状態の帯とステッパーでは言い直さない */
  it("PCは、確認待ちをタイトル欄のバッジで出し、重複する帯を出さない", () => {
    withSessions([waitingSession], true, () => {
      const { container } = renderDetail(checkUserIssue());
      expect(screen.getByText("確認待ち（質問への回答）")).toBeTruthy();
      expect(screen.getByText("質問への回答が必要です")).toBeTruthy();
      expect(container.querySelector('[data-attention-kind="input"]')).toBeNull();
      expect(screen.queryByText(/^ユーザー確認待ち/)).toBeNull();
    });
  });

  it("PCは、届いた時点でRemote Controlの案内を出す", () => {
    withSessions([waitingSession], true, () => {
      renderDetail(checkUserIssue());
      expect(within(guidancePanel()).getByRole("link", { name: /Claude Codeアプリで開く/ })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /承認欄へ移動/ })).toBeNull();
    });
  });

  it("スマホも同じ（届くまで出さず、届いたらRemote Controlへ寄せる）", () => {
    withSessions([], false, () => {
      renderMobileDetail(checkUserIssue());
      expect(screen.queryByText("質問への回答が必要です")).toBeNull();
    });
    cleanup();
    withSessions([waitingSession], true, () => {
      renderMobileDetail(checkUserIssue());
      expect(within(guidancePanel()).getByRole("link", { name: /Claude Codeアプリで開く/ })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /承認欄へ移動/ })).toBeNull();
    });
  });
});

/**
 * 質問の送信は#5047で廃止し、コメント欄の下の「質問する」を「リモートセッションで聞く」へ
 * 置き換えた。押すとそのIssueのリポジトリを選んだ状態でリモートセッション画面を開く
 */
describe("リモートセッションで聞く（#5047）", () => {
  afterEach(() => openRemoteSessions.mockReset());

  it("PCは「質問する」を出さず、押すとIssueのリポジトリでリモートセッション画面を開く", () => {
    renderDetail(buildIssue());
    expect(screen.queryByRole("button", { name: "Claudeに質問する" })).toBeNull();
    expect(within(composer()).queryByRole("button", { name: "質問する" })).toBeNull();
    fireEvent.click(within(composer()).getByRole("button", { name: "リモートセッションで聞く" }));
    expect(openRemoteSessions).toHaveBeenCalledWith(repository.fullName);
  });

  it("スマホも同じ", () => {
    renderMobileDetail(buildIssue());
    expect(within(composer()).queryByRole("button", { name: "質問する" })).toBeNull();
    fireEvent.click(within(composer()).getByRole("button", { name: "リモートセッションで聞く" }));
    expect(openRemoteSessions).toHaveBeenCalledWith(repository.fullName);
  });
});

/**
 * 「いまは実施しない」の選択肢（#2398）を⋯メニューから開いたときの振る舞い（#2458）。
 *
 * Radixのメニューは**マウスが乗った項目へフォーカスを移す**ため、選択肢を出したあとに
 * マウスを動かすとポップオーバー側が「フォーカスが外れた」と見なして勝手に閉じ、
 * パソコンからは何も選べなくなっていた。
 */
describe("⋯メニューの「いまは実施しない」（#2458）", () => {
  /** Radixのメニューはポインタ関連のAPIを触るため、jsdomに無いものだけ足す */
  function stubPointerApis() {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    Element.prototype.scrollIntoView ??= () => {};
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }

  /** ⋯メニューを開いて「いまは実施しない」まで進む（Radixのメニューはpointerdownで開く） */
  function openSnoozeMenu(onSnooze = vi.fn()) {
    stubPointerApis();
    renderDetail(buildIssue(), { snoozes: new Map(), onSnooze, onUnsnooze: vi.fn() });
    fireEvent.pointerDown(screen.getByRole("button", { name: "操作メニュー" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "いまは実施しない" }));
    return onSnooze;
  }

  /** メニューの別の項目の上へマウスを動かす（Radixはここで項目へフォーカスを移す） */
  function movePointerToItem(name: string) {
    fireEvent.pointerMove(screen.getByRole("menuitem", { name }), { pointerType: "mouse" });
  }

  it("開いた選択肢はマウスを動かしても閉じない", () => {
    openSnoozeMenu();
    expect(screen.getByRole("button", { name: /明日まで/ })).toBeTruthy();
    movePointerToItem("編集");
    expect(screen.getByRole("button", { name: /明日まで/ })).toBeTruthy();
  });

  it("マウスを動かしたあとでも選択肢を押せる", () => {
    const onSnooze = openSnoozeMenu();
    movePointerToItem("編集");
    fireEvent.click(screen.getByRole("button", { name: /明日まで/ }));
    expect(onSnooze).toHaveBeenCalledTimes(1);
    expect(onSnooze.mock.calls[0][0]).toEqual({
      kind: "issue",
      repositoryFullName: "guchi-apps/issue-deck",
      number: 1,
    });
  });

  it("選んだら⋯メニューごと閉じる", () => {
    openSnoozeMenu();
    fireEvent.click(screen.getByRole("button", { name: /明日まで/ }));
    expect(screen.queryByRole("menuitem", { name: "編集" })).toBeNull();
  });
});

// 「次の5時間枠」に積まれているIssueの注釈（#2866・#2995）
describe("予約実行に積まれているIssueの注釈", () => {
  function marksFor(enabled: boolean) {
    return selectScheduledRunQueuedMarks({
      nextWindow: {
        settings: { enabled, leadMinutes: 60, intervalMinutes: 10, fiveHourFloorPercent: 0, weeklyFloorPercent: 0, codexWeeklyFloorPercent: 0 },
        window: null,
        codexWeeklyWindow: null,
        queued: [
          {
            id: "entry-1",
            repositoryFullName: "guchi-apps/issue-deck",
            issueNumber: 1,
            issueId: "issue-1",
            issueTitle: null,
            targetHost: "subpc",
            agent: "claude",
            claudeModel: null,
            optionLabels: [],
            kind: "NEXT_WINDOW",
            status: "QUEUED",
            nightKey: null,
            createdAt: "2026-09-07T10:00:00.000Z",
            resolvedAt: null,
            outcome: null,
          },
        ],
        results: null,
      },
    });
  }

  it("開始時間帯を出し、その場で予定を取り消せる", () => {
    const onCancelNightlyRun = vi.fn();
    renderDetail(buildIssue(), {
      nightlyRunQueued: marksFor(true),
      onCancelNightlyRun,
      onOpenNightlyRun: vi.fn(),
    });

    expect(screen.getByText(/次の5時間枠に積まれています（枠の終わり際から順に起動）/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "予定を取り消す" }));
    expect(onCancelNightlyRun).toHaveBeenCalledWith("entry-1");
  });

  it("次枠実行がOFFなら、このままでは起動しないことを言う", () => {
    renderDetail(buildIssue(), { nightlyRunQueued: marksFor(false) });

    expect(screen.getByText(/次枠実行はOFFです/)).toBeTruthy();
  });

  it("積まれていなければ何も出さない", () => {
    renderDetail(buildIssue());

    expect(screen.queryByText(/次の5時間枠に積まれています/)).toBeNull();
  });

  it("スマホの詳細でも同じ注釈を出す", () => {
    renderMobileDetail(buildIssue(), { nightlyRunQueued: marksFor(true) });

    expect(screen.getByText(/次の5時間枠に積まれています/)).toBeTruthy();
  });
});

describe("クローズの分類を選ぶダイアログ（#6524）", () => {
  afterEach(() => {
    issueMutations.updateIssue.mockReset();
    vi.unstubAllGlobals();
  });

  for (const [name, element] of [
    ["PC", detailElement],
    ["モバイル", mobileDetailElement],
  ] as const) {
    it(`${name}の⋯メニューから開き、分類と内訳を選んで閉じられる`, async () => {
      const onIssueUpdated = vi.fn();
      const issue = buildIssue();
      issueMutations.updateIssue.mockResolvedValue({ ...issue, state: "closed" });
      render(element(issue, { onIssueUpdated }));
      fireEvent.pointerDown(screen.getByRole("button", { name: "操作メニュー" }), {
        button: 0,
        ctrlKey: false,
        pointerType: "mouse",
      });
      fireEvent.click(screen.getByRole("menuitem", { name: "クローズする" }));
      const dialog = within(screen.getByRole("dialog", { name: "Issueをクローズ" }));
      fireEvent.click(dialog.getByRole("radio", { name: /^別で対応/ }));
      fireEvent.click(dialog.getByRole("radio", { name: /^リポジトリが違う/ }));
      fireEvent.click(dialog.getByRole("button", { name: "クローズする" }));
      await vi.waitFor(() => expect(onIssueUpdated).toHaveBeenCalled());
      expect(issueMutations.updateIssue).toHaveBeenCalledWith(
        expect.objectContaining({
          state: "closed",
          stateReason: "not_planned",
          closeReasonLabel: "97.Close: wrong-repository",
        }),
      );
    });
  }

  it("クローズ済みのバッジに分類と内訳を出す", () => {
    renderDetail(
      buildIssue({
        state: "closed",
        stateReason: "not_planned",
        labels: [{ name: "95.Close: obsolete", color: "c5def5" }] as Issue["labels"],
      }),
    );
    expect(screen.getByText("対応しない・不要になった")).toBeTruthy();
  });
});

describe("全画面の確認待ち（#6677）", () => {
  const issue = buildIssue({
    title: "並び替えを足す",
    labels: [
      { name: "00.check-user", color: "d93f0b", description: null },
      { name: "01.check-plan", color: "d93f0b", description: null },
    ],
  });
  const plan = {
    id: "plan-flow",
    repositoryFullName: repository.fullName,
    issueNumber: 1,
    hostName: "subpc",
    plan: "## 要約\n\n概要: 探しやすくする\n\n追加\n- 並び替えボタン\n\n### 確認の背景\n- ここまで: 調査した\n- 確認の理由: 方針の承認が要る\n- 押すと: 実装を始める",
    status: "WAITING",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    decidedAt: null,
    delivered: false,
  };

  afterEach(() => {
    dispatchState.planRequests = [];
  });

  it("スマホのIssue詳細は小さな枠と開くボタンだけを出す", () => {
    dispatchState.planRequests = [plan];
    const onOpenCheckFlow = vi.fn();
    renderMobileDetail(issue, { onOpenCheckFlow });

    expect(screen.queryByRole("button", { name: /承認して実装へ進む/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "開いて確認する" }));
    expect(onOpenCheckFlow).toHaveBeenCalled();
  });

  it("全画面では背景・計画の要点・承認を並べる", () => {
    dispatchState.planRequests = [plan];
    renderMobileDetail(issue, { checkFlow: true });

    expect(screen.getByTestId("check-context").textContent).toContain("方針の承認が要る");
    expect(within(screen.getByRole("list", { name: "計画の要点" })).getByText("並び替えボタン")).toBeTruthy();
    expect(screen.getByRole("button", { name: /承認して実装へ進む/ })).toBeTruthy();
  });
});

/** 詳細はIssueを切り替えても同じスクロール領域を使い回すため、位置を明示的に戻す（#6736） */
describe("詳細の表示位置を先頭へ戻す（#6736）", () => {
  afterEach(() => {
    issueMutations.updateIssue.mockReset();
    commentMutations.createComment.mockReset();
  });

  function scrolledContainer(): HTMLElement {
    const container = document.querySelector<HTMLElement>("[data-scroll-container]");
    if (!container) throw new Error("スクロール領域が見つからない");
    container.scrollTop = 400;
    return container;
  }

  it("別のIssueを開くと先頭になる。同じIssueの更新では動かさない", () => {
    const view = renderDetail(buildIssue());
    const container = scrolledContainer();
    view.rerender(detailElement(buildIssue({ commentCount: 9 })));
    expect(container.scrollTop).toBe(400);
    view.rerender(detailElement(buildIssue({ id: "issue-2", number: 2 })));
    expect(container.scrollTop).toBe(0);
  });

  it("同じIssueを押し直すと先頭になる", () => {
    const view = renderDetail(buildIssue(), { scrollResetSignal: 0 });
    const container = scrolledContainer();
    view.rerender(detailElement(buildIssue(), { scrollResetSignal: 1 }));
    expect(container.scrollTop).toBe(0);
  });

  it("スマホも別のIssueを開くと先頭になる", () => {
    const view = renderMobileDetail(buildIssue());
    const container = scrolledContainer();
    view.rerender(mobileDetailElement(buildIssue({ id: "issue-2", number: 2 })));
    expect(container.scrollTop).toBe(0);
  });

  it("操作が成功すると先頭になる", async () => {
    const issue = buildIssue();
    issueMutations.updateIssue.mockResolvedValue(issue);
    commentMutations.createComment.mockResolvedValue(comments[0]);
    renderDetail(issue);
    const container = scrolledContainer();
    fireEvent.click(screen.getByTestId("dismiss-check-user"));
    await waitFor(() => expect(container.scrollTop).toBe(0));
  });
});
