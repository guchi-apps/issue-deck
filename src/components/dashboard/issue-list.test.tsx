// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { IssueList } from "@/components/dashboard/issue-list";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import type { ManualStepRunView } from "@/lib/manual-step-run-view";
import { selectScheduledRunQueuedMarks } from "@/lib/nightly-run";
import { buildSnoozeMap } from "@/lib/snooze";
import type { CodeReviewSummary } from "@/lib/github/code-review";
import type { Issue, IssueLabel } from "@/types/issue";

const dispatchState: {
  hosts: { name: string; online: boolean; repositories: string[] }[];
  jobs: unknown[];
  sessions: unknown[];
  manualStepRuns: ManualStepRunView[];
} = { hosts: [], jobs: [], sessions: [], manualStepRuns: [] };

vi.mock("@/hooks/use-dispatch-state", () => ({
  useDispatchState: () => ({
    ...dispatchState,
    concurrency: null,
    error: null,
    isSubmitting: false,
    setError: vi.fn(),
    enqueue: vi.fn(),
    cancel: vi.fn(),
  }),
}));

let workflowRunningByIssueId: Record<string, { isRunning: boolean }> = {};

// レビュー結果の取得（#2855）はGitHubのコメントを引くので、行の描画だけを見るここでは差し込む
let codeReviewSummaries = new Map<string, CodeReviewSummary>();

vi.mock("@/hooks/use-code-review-reports", () => ({
  useCodeReviewReports: () => ({ summaries: codeReviewSummaries, reload: () => {} }),
  codeReviewSummaryKey: (issue: { repositoryFullName: string; number: number }) =>
    `${issue.repositoryFullName}#${issue.number}`,
}));

let mergedPrCounts = new Map<string, number>();
vi.mock("@/hooks/use-code-review-merged-pr-counts", () => ({
  useCodeReviewMergedPrCounts: () => ({ counts: mergedPrCounts, loading: false }),
}));

vi.mock("@/hooks/use-issues-workflow-running", () => ({
  useIssuesWorkflowRunning: () => workflowRunningByIssueId,
}));

vi.mock("@/hooks/use-issue-list-scroll", () => ({
  useIssueListScroll: () => undefined,
}));

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  const number = overrides.number ?? 1;
  return {
    id: String(number),
    number,
    title: `Issue ${number}`,
    body: "",
    state: "open",
    stateReason: null,
    repositoryFullName: "guchi-apps/issue-deck",
    repositoryPrivate: false,
    repositoryArchived: false,
    author: { login: "guchi", avatarUrl: "" },
    assignee: null,
    labels: [],
    milestone: null,
    commentCount: 0,
    createdAt: "2026-08-11T00:00:00Z",
    updatedAt: "2026-08-11T00:00:00Z",
    closedAt: null,
    checkUserLabeledAt: null,
    qaAnswerPendingAt: null,
    lastCommentAt: null,
    projectStatus: null,
    htmlUrl: "https://github.com/guchi-apps/issue-deck/issues/1",
    favorite: false,
    hasUnreadComments: false,
    ...overrides,
  } as Issue;
}

const issues = [makeIssue({ number: 1 }), makeIssue({ number: 2 }), makeIssue({ number: 3 })];

// 行の枠は`<li>`（#1915）。カード全面に敷いた選択用ボタンと本文が兄弟に分かれたため、
// 選択ハイライトのクラスも`<li>`側に付く
function rowOf(issueNumber: number): HTMLElement {
  return screen.getByText(`#${issueNumber} Issue ${issueNumber}`).closest("li")!;
}

/** 行を選ぶ当たり判定（カード全面に敷いたボタン）。本文の中のボタン（チェックボックス等）と区別する */
function selectButtonOf(issueNumber: number): HTMLElement {
  return rowOf(issueNumber).querySelector(":scope > button")!;
}

function renderList(props: Partial<React.ComponentProps<typeof IssueList>> = {}) {
  return render(
    <IssueList
      title="すべて"
      issues={issues}
      selectedIssueId={null}
      onSelectIssue={vi.fn()}
      {...props}
    />,
  );
}

afterEach(() => {
  cleanup();
  dispatchState.hosts = [];
  dispatchState.manualStepRuns = [];
  workflowRunningByIssueId = {};
  codeReviewSummaries = new Map();
  mergedPrCounts = new Map();
});

describe("IssueListの選択ハイライト（#1597）", () => {
  it("押した行は、親から選択中Issueが渡ってくる前にハイライトされる", () => {
    // 選択の正はURLクエリで、その反映はトランジション（低優先度）で入るため、
    // 親（IssueDeckShell）のselectedIssueIdが変わるのは1テンポあと。
    // 押した瞬間の反応をここで作っている。
    const onSelectIssue = vi.fn();
    renderList({ onSelectIssue });

    fireEvent.click(selectButtonOf(2));

    expect(onSelectIssue).toHaveBeenCalledTimes(1);
    expect(rowOf(2).classList.contains("bg-accent")).toBe(true);
    expect(rowOf(1).classList.contains("bg-accent")).toBe(false);
  });

  it("別経路で選択が変わったら、押した行のハイライトは残らない", () => {
    // 確認待ちトースト・本文中のIssueリンクなど、一覧の外から選択が変わる経路がある。
    const { rerender } = renderList();

    fireEvent.click(selectButtonOf(2));
    expect(rowOf(2).classList.contains("bg-accent")).toBe(true);

    rerender(
      <IssueList title="すべて" issues={issues} selectedIssueId="3" onSelectIssue={vi.fn()} />,
    );

    expect(rowOf(3).classList.contains("bg-accent")).toBe(true);
    expect(rowOf(2).classList.contains("bg-accent")).toBe(false);
  });
});

describe("手作業Issueの前提条件アイコン（#1763）", () => {
  const readiness = new Map([
    ["1", { ready: true, blocking: [], message: "前提はすべて満たされています。いま実行できます。" }],
    [
      "2",
      {
        ready: false,
        blocking: [],
        message: "まだ実行できません。#100 がmainへ反映されるのを待ってください。",
      },
    ],
  ]);

  it("いま実行できる手作業と前提待ちの手作業を、別のアイコンで示す", () => {
    renderList({ prerequisiteReadiness: readiness });

    expect(rowOf(1).contains(screen.getByLabelText("前提条件がそろっている"))).toBe(true);
    expect(rowOf(2).contains(screen.getByLabelText("依存先を待っている・操作不要"))).toBe(true);
  });

  // 判定に載らないIssue（手作業でない・closed）へ印を付けない
  it("判定に無いIssueにはアイコンを出さない", () => {
    renderList({ prerequisiteReadiness: readiness });

    expect(rowOf(3).querySelector("[aria-label='前提条件がそろっている']")).toBeNull();
    expect(rowOf(3).querySelector("[aria-label='依存先を待っている・操作不要']")).toBeNull();
  });

  it("待っている相手はホバーで読めるようにする", () => {
    renderList({ prerequisiteReadiness: readiness });

    expect(
      rowOf(2).querySelector(
        "[title='まだ実行できません。#100 がmainへ反映されるのを待ってください。']",
      ),
    ).not.toBeNull();
  });

  // 左メニューが「いま実行できる件数」を出すため、一覧の行数のままだと数が食い違う
  it("「ユーザーの作業待ち」のヘッダーは、実行できる件数と前提待ちの件数を出す", () => {
    renderList({ prerequisiteReadiness: readiness, view: "manual-step" });

    expect(screen.getByText("1件、前提待ち1件")).toBeTruthy();
  });

  it("他のビューのヘッダーは今までどおり並んでいる件数を出す", () => {
    renderList({ prerequisiteReadiness: readiness, view: "all" });

    expect(screen.getByText("3件")).toBeTruthy();
  });
});

// #2174: 左メニューが実行中の確認待ちを件数から外すため、一覧の行数のままだと数が食い違う
describe("「ユーザーの確認待ち」のヘッダーの件数（#2174）", () => {
  it("実行中のIssueを引いた件数と、その内訳を出す", () => {
    renderList({ view: "check-user", checkUserRunningIssueIds: new Set(["1"]) });

    expect(screen.getByText("2件、実行中1件")).toBeTruthy();
  });

  it("実行中が無ければ今までどおり並んでいる件数を出す", () => {
    renderList({ view: "check-user", checkUserRunningIssueIds: new Set<string>() });

    expect(screen.getByText("3件")).toBeTruthy();
  });

  it("行は実行中でも一覧から消さない", () => {
    renderList({ view: "check-user", checkUserRunningIssueIds: new Set(["1"]) });

    expect(rowOf(1)).toBeTruthy();
  });
});

// #1945: 右下の丸ボタンが一覧の行の後ろに回っていた
describe("行の重なり順（#1945）", () => {
  it("行の中の重なり順を`isolate`で行の内側に閉じ込める", () => {
    // jsdomは重なりを計算しないため、クラスの有無で守る。
    // 行の中では当たり判定（z-0）と本文（z-10）の前後を決めているが、`isolate`が外れると
    // その比較が一覧の外まで及び、z-indexを持たない右下の丸ボタンが行の後ろへ回る。
    renderList();

    expect(rowOf(1).className).toContain("isolate");
  });
});

describe("IssueListの縦方向の縮小（#1665）", () => {
  it("ルートにmin-h-0が付いている", () => {
    // jsdomはレイアウトを計算しないため、クラスの有無で守る。
    // このクラスが外れると、`flex-1`で縦に並べたスマホのIssue一覧で、
    // Issue件数が多いときに下端の絞り込み行が画面外へ押し出される。
    const { container } = renderList({ className: "flex-1" });

    expect((container.firstChild as HTMLElement).className).toContain("min-h-0");
  });
});

// #1750: 絞り込みを黙って無視すると、件数が変わらない理由が画面から読めない
describe("絞り込みが効かないビューの注記（#1750）", () => {
  afterEach(cleanup);

  it("filtersIgnoredのときだけ件数の隣に注記を出す", () => {
    renderList({ filtersIgnored: true });
    expect(screen.getByText(/絞り込みは適用外/)).toBeTruthy();
  });

  it("既定では出さない", () => {
    renderList();
    expect(screen.queryByText(/絞り込みは適用外/)).toBeNull();
  });
});

// #1796: 回答が届いたのに読んでいない質問を、一覧の行だけで見分けられるようにする
describe("質問Issueの状態ラベル（#1796）", () => {
  const questions = [
    makeIssue({ number: 10, title: "[質問] 未確認のもの", commentCount: 2, hasUnreadComments: true }),
    makeIssue({
      number: 11,
      title: "[質問] 回答待ちのもの",
      commentCount: 1,
      hasUnreadComments: true,
      qaAnswerPendingAt: "2026-08-16T00:00:00Z",
    }),
    makeIssue({ number: 12, title: "[質問] 確認済みのもの", commentCount: 3 }),
  ];

  function questionRow(number: number): HTMLElement {
    const issue = questions.find((item) => item.number === number)!;
    return screen.getByText(`#${issue.number} ${issue.title}`).closest("li")!;
  }

  it("回答が届いていて未読なら「未確認」、まだ回答が来ていなければ「回答待ち」を出す", () => {
    renderList({ issues: questions, view: "all", showHeader: true });

    expect(questionRow(10).textContent).toContain("未確認");
    expect(questionRow(11).textContent).toContain("回答待ち");
    expect(questionRow(12).textContent).not.toContain("未確認");
    expect(questionRow(12).textContent).not.toContain("回答待ち");
  });

  it("質問Issueでなければラベルを出さない", () => {
    renderList({ issues: [makeIssue({ number: 20, hasUnreadComments: true })] });

    expect(rowOf(20).textContent).not.toContain("未確認");
  });

  // 廃止前の「質問する」はIssue詳細のコメント欄にもあり、通常のIssueも回答待ちになっていた（#2309）
  it("質問Issueでなくても、進捗バッジが出ない行なら「回答待ち」を出す", () => {
    renderList({
      issues: [makeIssue({ number: 21, qaAnswerPendingAt: "2026-08-16T00:00:00Z" })],
    });

    expect(rowOf(21).textContent).toContain("回答待ち");
  });

  // 進捗バッジ（右上）は回答待ちを青いパイ＋ツールチップで既に出している。同じ行の左右で
  // 2回言わせない（#2309）
  it("進捗バッジが回答待ちを出す行にはラベルを重ねない", () => {
    renderList({
      issues: [
        makeIssue({
          number: 22,
          projectStatus: "Implementation",
          qaAnswerPendingAt: "2026-08-16T00:00:00Z",
        }),
      ],
    });

    const row = rowOf(22);
    expect(row.querySelector('[title*="Claudeの回答待ち"]')).not.toBeNull();
    // ラベル側の「回答待ち」ピルは出さない（ツールチップの文言だけが残る）
    expect(row.querySelector(".ring-blue-500")).toBeNull();
  });

  // 待っているのは処理なので回す。未確認（人が読む番）は回さない（#2309）
  it("回答待ちだけ回るアイコンを添える", () => {
    renderList({ issues: questions, view: "all", showHeader: true });

    expect(questionRow(11).querySelector(".animate-spin")).not.toBeNull();
    expect(questionRow(10).querySelector(".animate-spin")).toBeNull();
    expect(questionRow(12).querySelector(".animate-spin")).toBeNull();
  });
});

// #1891。当日ぶんをまとめて「今日」に丸めていたため、朝更新したIssueと数分前に
// 更新したIssueが同じ表記になっていた
describe("IssueList 更新日時", () => {
  it("当日の更新は「今日」ではなく分・時間まで刻んで出す", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 18, 12, 0, 0));
    try {
      renderList({
        issues: [
          makeIssue({ number: 30, updatedAt: new Date(2026, 7, 18, 11, 43, 0).toISOString() }),
          makeIssue({ number: 31, updatedAt: new Date(2026, 7, 18, 9, 0, 0).toISOString() }),
        ],
      });

      expect(rowOf(30).textContent).toContain("17分前");
      expect(rowOf(31).textContent).toContain("3時間前");
      expect(rowOf(30).textContent).not.toContain("今日");
    } finally {
      vi.useRealTimers();
    }
  });
});

function label(name: string): IssueLabel {
  return { name, color: "ededed", description: null };
}

function makeSession(overrides: Partial<DispatchSessionView> = {}): DispatchSessionView {
  return {
    host: "subpc",
    tmuxSessionName: "issue-deck-issue-1",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1,
    issueTitle: null,
    issueId: null,
    state: "ALIVE",
    exitStatus: null,
    activity: "WAITING_INPUT",
    activityAt: "2026-08-18T00:00:00Z",
    remoteControlUrl: "https://claude.ai/remote/abc",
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
    firstSeenAt: "2026-08-18T00:00:00Z",
    lastReportedAt: "2026-08-18T00:00:00Z",
    ...overrides,
  };
}

function makePlanRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "req-1",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1,
    hostName: "subpc",
    plan: "## 要約",
    status: "WAITING",
    createdAt: "2026-08-22T09:58:00.000Z",
    expiresAt: "2126-08-22T10:28:00.000Z",
    decidedAt: null,
    delivered: false,
    ...overrides,
  };
}

function makeDispatch(
  sessions: DispatchSessionView[],
  planRequests: unknown[] = [],
  jobs: unknown[] = [],
): DispatchStateHandle {
  return {
    hosts: [],
    jobs,
    sessions,
    planRequests,
    concurrency: null,
    error: null,
    isSubmitting: false,
    setError: vi.fn(),
    enqueue: vi.fn(),
    cancel: vi.fn(),
    sendSessionControl: vi.fn(),
  } as unknown as DispatchStateHandle;
}

describe("Issue一覧のモデル・実行ホスト表示（#5581）", () => {
  it("モデル名と実行ホストを出し、Claude・Codexの文字バッジは出さない", () => {
    renderList({
      dispatch: makeDispatch([
        makeSession({ codexThreadKnown: null, models: ["claude-opus-5-5"], host: "subpc" }),
      ]),
    });
    expect(screen.getByText("Opus 5.5")).toBeTruthy();
    expect(screen.getByText("DeskMini")).toBeTruthy();
    expect(screen.queryByText("Claude")).toBeNull();
    expect(screen.queryByText("Codex")).toBeNull();
  });

  it("モデルがまだ分からないときはエージェント名を先に出す（#6864）", () => {
    renderList({ dispatch: makeDispatch([makeSession({ codexThreadKnown: false, models: [] })]) });
    expect(screen.getByText("Codex（モデル確認中）")).toBeTruthy();
  });

  it("Claude・Geminiの未集計セッションでも判明しているエージェント名・指定モデルを先に出す（#6864）", () => {
    const cases: Array<[Partial<DispatchSessionView>, string]> = [
      [{ agent: "claude", codexThreadKnown: null, models: [] }, "Claude（モデル確認中）"],
      [{ agent: "claude", codexThreadKnown: null, models: [], requestedModel: "opus" }, "Opus 5.6（確認中）"],
      [
        { agent: "claude", codexThreadKnown: null, models: [], requestedModel: "deepseek-flash" },
        "DeepSeek Flash（確認中）",
      ],
      [{ agent: "gemini", codexThreadKnown: null, models: [] }, "Gemini"],
      [
        { agent: "gemini", codexThreadKnown: null, models: [], requestedModel: "gemini-helium-medium" },
        "Gemini Helium",
      ],
    ];
    for (const [overrides, expected] of cases) {
      const { unmount } = renderList({ dispatch: makeDispatch([makeSession(overrides)]) });
      expect(screen.getByText(expected)).toBeTruthy();
      unmount();
    }
  });

  it("セッションが無いIssueにはモデル表示を出さない", () => {
    renderList({ dispatch: makeDispatch([]) });
    expect(document.querySelector("[data-session-runtime]")).toBeNull();
  });
});

// #1915: 入力待ちに気づいてから答えるまで、Issueを開き直さずに済むようにする
describe("一覧からRemote Controlを開く（#1915）", () => {
  it("Remote ControlのURLがあるセッションの行にだけボタンを出す", () => {
    renderList({ dispatch: makeDispatch([makeSession()]) });

    expect(screen.getByRole("link", { name: "#1のClaude Codeアプリで開く" })).toBeTruthy();
    // セッションが無い行には出さない
    expect(screen.queryByRole("link", { name: "#2のClaude Codeアプリで開く" })).toBeNull();
  });

  // 開いても意味が無いURLを残さない（判定はsummarizeIssueSessionと共通）
  it("終了したセッションには出さない", () => {
    renderList({
      dispatch: makeDispatch([makeSession({ state: "EXITED" })]),
    });

    expect(screen.queryByRole("link", { name: "#1のClaude Codeアプリで開く" })).toBeNull();
  });

  it("まだ開始していないセッションには出さない", () => {
    renderList({
      dispatch: makeDispatch([makeSession({ activity: "NOT_STARTED" })]),
    });

    expect(screen.queryByRole("link", { name: "#1のClaude Codeアプリで開く" })).toBeNull();
  });

  // リンクを選択用ボタンの中に置くと、押したときにIssueの選択まで走る（不正なHTMLでもある）
  it("押してもIssueの選択は起こらない", () => {
    const onSelectIssue = vi.fn();
    renderList({ onSelectIssue, dispatch: makeDispatch([makeSession()]) });

    const link = screen.getByRole("link", { name: "#1のClaude Codeアプリで開く" });
    expect(selectButtonOf(1).contains(link)).toBe(false);

    fireEvent.click(link);

    expect(onSelectIssue).not.toHaveBeenCalled();
  });
});

// #1964: 押さないと先へ進まない行を、一覧のまま見分けられるようにする
describe("Remoteボタンの強調（#1964）", () => {
  function remoteLinkOf(issueNumber: number): HTMLElement {
    return screen.getByRole("link", { name: `#${issueNumber}のClaude Codeアプリで開く` });
  }

  it("セッションが入力待ちの行は枠線がamberになる", () => {
    renderList({ dispatch: makeDispatch([makeSession({ activity: "WAITING_INPUT" })]) });

    expect(remoteLinkOf(1).className).toContain("border-amber-500");
  });

  it("動いているだけの行は今までどおりの枠線", () => {
    renderList({ dispatch: makeDispatch([makeSession({ activity: "WORKING" })]) });

    expect(remoteLinkOf(1).className).not.toContain("border-amber-500");
  });

  it("00.check-userが付いていれば、入力待ちでなくても強調する", () => {
    renderList({
      issues: [makeIssue({ number: 1, labels: [{ name: "00.check-user" }] as IssueLabel[] })],
      dispatch: makeDispatch([makeSession({ activity: "WORKING" })]),
    });

    expect(remoteLinkOf(1).className).toContain("border-amber-500");
  });

  // マージはGitHub側の操作で、画面の対応PRから実行できる
  it("理由が01.check-mergeなら強調しない", () => {
    renderList({
      issues: [
        makeIssue({
          number: 1,
          labels: [{ name: "00.check-user" }, { name: "01.check-merge" }] as IssueLabel[],
        }),
      ],
      dispatch: makeDispatch([makeSession({ activity: "WORKING" })]),
    });

    expect(remoteLinkOf(1).className).not.toContain("border-amber-500");
  });
});

/**
 * #2061: 計画の承認・修正はアプリの中で完結する。一覧の主導線をRemote Controlから
 * アプリ内（Issueを開くと出る計画パネル）へ向け直す。
 */
describe("計画の承認への入口（#2061）", () => {
  function planButton(issueNumber: number): HTMLElement {
    return screen.getByRole("button", { name: `#${issueNumber}の計画を確認する` });
  }

  it("計画の返事を待っている行にだけ「計画を確認」を出す", () => {
    renderList({
      issues: [makeIssue({ number: 1 }), makeIssue({ number: 2 })],
      dispatch: makeDispatch([makeSession({ activity: "WAITING_INPUT" })], [makePlanRequest()]),
    });

    expect(planButton(1)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "#2の計画を確認する" })).toBeNull();
  });

  it("押すとそのIssueを開く（外部へは出ない）", () => {
    const onSelectIssue = vi.fn();
    renderList({
      onSelectIssue,
      dispatch: makeDispatch([makeSession({ activity: "WAITING_INPUT" })], [makePlanRequest()]),
    });

    fireEvent.click(planButton(1));

    expect(onSelectIssue).toHaveBeenCalledTimes(1);
    expect(onSelectIssue.mock.calls[0][0].number).toBe(1);
  });

  /** 行の中でオレンジが2つ並ぶと、どちらを押せばよいのか分からなくなる */
  it("「計画を確認」を出す行では、Remote Controlの強調を下ろす", () => {
    renderList({
      dispatch: makeDispatch([makeSession({ activity: "WAITING_INPUT" })], [makePlanRequest()]),
    });

    expect(
      screen.getByRole("link", { name: "#1のClaude Codeアプリで開く" }).className,
    ).not.toContain("border-amber-500");
  });

  /** 決まったあと（承認済み・待ち時間切れ）は押す相手がいない */
  it("返事が決まっている行には出さない", () => {
    renderList({
      dispatch: makeDispatch(
        [makeSession({ activity: "WAITING_INPUT" })],
        [makePlanRequest({ status: "APPROVED", decidedAt: "2026-08-22T10:00:00.000Z" })],
      ),
    });

    expect(screen.queryByRole("button", { name: "#1の計画を確認する" })).toBeNull();
  });
});

describe("計画レビュー中の詳細状態（#3941）", () => {
  it("一覧で解決した計画レビュー状態をPlanning行の進捗文言へ渡す", () => {
    renderList({
      issues: [makeIssue({ number: 1, projectStatus: "Planning" })],
      dispatch: makeDispatch([], [], [
        {
          kind: "PLAN_REVIEW",
          repositoryFullName: "guchi-apps/issue-deck",
          issueNumber: 1,
          status: "RUNNING",
          createdAt: "2026-08-22T10:00:00.000Z",
          finishedAt: null,
        },
      ]),
    });

    expect(rowOf(1).textContent).toContain("計画レビュー中");
    // #5667: 同じ状態を行の中で2回出さない
    expect(rowOf(1).textContent?.match(/計画レビュー作成中/g)).toHaveLength(1);
  });

  // #4869: 起動待ちの間も「計画を確認」が出ていた。詳細画面と同じく、猶予内だけ伏せる
  const queuedReview = (createdAt: string) => ({
    kind: "PLAN_REVIEW",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1,
    status: "QUEUED",
    createdAt,
    finishedAt: null,
  });

  it("起動待ち（猶予内）の行には「計画を確認」を出さない", () => {
    renderList({
      dispatch: makeDispatch(
        [makeSession({ activity: "WAITING_INPUT" })],
        [makePlanRequest()],
        [queuedReview(new Date(Date.now() - 60_000).toISOString())],
      ),
    });

    expect(screen.queryByRole("button", { name: "#1の計画を確認する" })).toBeNull();
    expect(rowOf(1).textContent?.match(/計画レビュー起動待ち/g)).toHaveLength(1);
    expect(rowOf(1).textContent).not.toContain("計画レビュー作成中");
  });

  it("起動待ちが猶予を超えたら「計画を確認」を出す", () => {
    renderList({
      dispatch: makeDispatch(
        [makeSession({ activity: "WAITING_INPUT" })],
        [makePlanRequest()],
        [queuedReview("2026-01-01T00:00:00.000Z")],
      ),
    });

    expect(screen.getByRole("button", { name: "#1の計画を確認する" })).toBeTruthy();
  });
});

// #3083: 自動マージされなかった行に「Remote」しか出ず、なぜ確認が要るのかが読めなかった
describe("PRのマージへの入口（#3083）", () => {
  const mergeLabels = [{ name: "00.check-user" }, { name: "01.check-merge" }] as IssueLabel[];

  it("CI実行中は「PRを確認」を通常の枠で出し、「マージの確認待ち」を出さない（#6398）", () => {
    const issue = makeIssue({ number: 1, labels: mergeLabels });
    const pullRequest = {
      state: "open",
      repositoryFullName: issue.repositoryFullName,
      linkedIssueNumber: 1,
      ciState: "pending",
      mergeable: null,
      repairRun: null,
      mergeJudgement: { state: "unknown" },
    } as unknown as NonNullable<React.ComponentProps<typeof IssueList>["pullRequests"]>[number];
    renderList({ issues: [issue], pullRequests: [pullRequest] });

    const button = screen.getByRole("button", { name: "#1のPRを確認する" });
    expect(button.className).not.toContain("amber");
    expect(screen.queryByText("マージ待ち")).toBeNull();
  });

  it("理由が01.check-mergeの行に「PRを確認」を出し、押すとそのIssueを開く", () => {
    const onSelectIssue = vi.fn();
    renderList({
      onSelectIssue,
      issues: [makeIssue({ number: 1, labels: mergeLabels })],
      dispatch: makeDispatch([makeSession({ activity: "WORKING" })]),
    });

    fireEvent.click(screen.getByRole("button", { name: "#1のPRを確認する" }));

    expect(onSelectIssue).toHaveBeenCalledTimes(1);
    expect(onSelectIssue.mock.calls[0][0].number).toBe(1);
  });

  it("確認待ちの主ボタンは全画面を開き、行を押すと詳細を開く（#6734）", () => {
    const onSelectIssue = vi.fn();
    const onOpenTodo = vi.fn();
    renderList({
      view: "check-user",
      onSelectIssue,
      onOpenTodo,
      issues: [makeIssue({ number: 1, labels: mergeLabels })],
    });

    fireEvent.click(screen.getByRole("button", { name: "#1 PRを確認" }));
    expect(onOpenTodo).toHaveBeenCalledTimes(1);
    expect(onSelectIssue).not.toHaveBeenCalled();

    fireEvent.click(selectButtonOf(1));
    expect(onSelectIssue).toHaveBeenCalledTimes(1);
    expect(onOpenTodo).toHaveBeenCalledTimes(1);
  });

  it("00.check-userが無ければ出さない", () => {
    renderList({
      issues: [makeIssue({ number: 1, labels: [{ name: "01.check-merge" }] as IssueLabel[] })],
    });

    expect(screen.queryByRole("button", { name: "#1のPRを確認する" })).toBeNull();
  });

  it("理由がマージ以外なら出さない", () => {
    renderList({
      issues: [
        makeIssue({
          number: 1,
          labels: [{ name: "00.check-user" }, { name: "01.check-blocked" }] as IssueLabel[],
        }),
      ],
    });

    expect(screen.queryByRole("button", { name: "#1のPRを確認する" })).toBeNull();
  });

  /** 行の中でオレンジが2つ並ぶと、どちらを押せばよいのか分からなくなる */
  it("計画の返事待ちがあれば、そちらを優先して出さない", () => {
    renderList({
      issues: [makeIssue({ number: 1, labels: mergeLabels })],
      dispatch: makeDispatch([makeSession({ activity: "WAITING_INPUT" })], [makePlanRequest()]),
    });

    expect(screen.getByRole("button", { name: "#1の計画を確認する" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "#1のPRを確認する" })).toBeNull();
  });
});

// #3159: GitHubのラベルは一覧のカードに出さない（付いているものはIssue詳細で見る）。
// 例外は未着手ビューの種類ラベル（#3285）
describe("一覧のカードにGitHubラベルを出さない（#3159）", () => {
  const labeled = [
    makeIssue({
      number: 1,
      labels: [
        label("50.feature"),
        label("21.plan-required"),
        label("25.artifact-required"),
        label("11.local"),
        label("80.Priority: High"),
      ],
    }),
  ];
  const names = [
    "50.feature",
    "21.plan-required",
    "25.artifact-required",
    "11.local",
    "80.Priority: High",
  ];

  it("未着手以外のビューでは、実装オプション・実行状態・分類・優先度のどれも出さない", () => {
    render(
      <IssueList
        title="すべて"
        issues={labeled}
        selectedIssueId={null}
        onSelectIssue={vi.fn()}
        view="all"
      />,
    );

    for (const name of names) expect(screen.queryByText(name)).toBeNull();
    // 行そのものは描かれている
    expect(screen.getByRole("button", { name: /#1 / })).toBeTruthy();
  });

  it("ビューを指定しない一覧でも出さない", () => {
    render(
      <IssueList title="すべて" issues={labeled} selectedIssueId={null} onSelectIssue={vi.fn()} />,
    );

    for (const name of names) expect(screen.queryByText(name)).toBeNull();
  });
});

// #3285: 未着手ビューの行にだけ、種類ラベル（30〜69番台）を1行・横スクロールで出す
describe("未着手ビューの種類ラベル（#3285）", () => {
  const renderNotStarted = (
    issues: Issue[],
    onSelectIssue: (issue: Issue) => void = vi.fn(),
  ) =>
    render(
      <IssueList
        title="未着手"
        issues={issues}
        selectedIssueId={null}
        onSelectIssue={onSelectIssue}
        view="not-started"
      />,
    );

  it("30〜69番台のラベルだけを番号順に出し、要対応・オプション・優先度は出さない", () => {
    renderNotStarted([
      makeIssue({
        number: 1,
        labels: [
          label("62.design"),
          label("11.local"),
          label("21.plan-required"),
          label("30.bug"),
          label("80.Priority: High"),
          label("51.improvement"),
        ],
      }),
    ]);

    const shown = ["30.bug", "51.improvement", "62.design"].map((name) => screen.getByText(name));
    // 番号順に並んでいる
    expect(shown[0].compareDocumentPosition(shown[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(shown[1].compareDocumentPosition(shown[2]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const name of ["11.local", "21.plan-required", "80.Priority: High"]) {
      expect(screen.queryByText(name)).toBeNull();
    }
  });

  it("ラベルは折り返さず、収まらないぶんは横スクロールにする", () => {
    renderNotStarted([
      makeIssue({ number: 1, labels: [label("30.bug"), label("50.feature"), label("65.docs")] }),
    ]);

    const container = screen.getByText("30.bug").parentElement as HTMLElement;
    expect(container.className).toContain("flex-nowrap");
    expect(container.className).toContain("overflow-x-auto");
    expect(screen.getByText("30.bug").className).toContain("whitespace-nowrap");
  });

  it("ラベル行を押しても行が選択される", () => {
    const onSelectIssue = vi.fn();
    const issue = makeIssue({ number: 1, labels: [label("30.bug")] });
    renderNotStarted([issue], onSelectIssue);

    fireEvent.click(screen.getByText("30.bug"));

    expect(onSelectIssue).toHaveBeenCalledWith(issue);
  });

  it("種類ラベルが付いていない行では何も出さない", () => {
    renderNotStarted([makeIssue({ number: 1, labels: [label("11.local")] })]);

    expect(screen.queryByText("11.local")).toBeNull();
    expect(screen.getByRole("button", { name: /#1 / })).toBeTruthy();
  });
});

/**
 * #1797。この一覧は開いている間ずっと10秒間隔で取り直しているのに、その形跡が画面に無く、
 * 止まっていても正常時と見分けが付かなかった。PR一覧・ブランチ画面と同じ並び・同じ文言にそろえる。
 */
describe("IssueList ヘッダーの自動更新の状態（#1797）", () => {
  it("いつ時点の内容かと自動更新の間隔を、件数の後ろに出す", () => {
    renderList({
      showHeader: true,
      fetchedAt: "2026-08-22T05:32:00.000Z",
      autoRefreshIntervalMs: 10_000,
    });

    const meta = screen.getByText(/件/).textContent ?? "";
    expect(meta).toContain("時点");
    expect(meta).toContain("自動更新10秒間隔");
  });

  // 何も出さないと「自動更新していない」のか「この一覧は状態を出さない」のかを見分けられない
  it("自動更新しない一覧では「手動更新のみ」と出す", () => {
    renderList({ showHeader: true, fetchedAt: null, autoRefreshIntervalMs: null });

    expect(screen.getByText(/件/).textContent).toContain("手動更新のみ");
  });

  // 取り直しを持たない一覧に「手動更新のみ」と出しても、押す手段が無いことしか伝わらない
  it("状態を渡していない一覧には何も足さない", () => {
    renderList({ showHeader: true });

    const meta = screen.getByText(/件/).textContent ?? "";
    expect(meta).not.toContain("時点");
    expect(meta).not.toContain("更新");
  });
});

describe("コードレビュー ビューの入口", () => {
  // #698。**このビュー唯一の起動口**（リポジトリ別の枠の「コードレビューを実行」モーダル）なので、Issueが0件でも出す
  it("「コードレビュー」ビューでは、Issueが1件も無くても実行の入口の枠を出す", () => {
    renderList({ issues: [], view: "code-review", onStartCodeReview: vi.fn() });

    expect(screen.getByRole("region", { name: "リポジトリ別のレビュー" })).toBeTruthy();
    // 見出しの「レビューを実行」は無くした（#3125）
    expect(screen.queryByRole("button", { name: "レビューを実行" })).toBeNull();
  });

  it("他のビューには実行の入口を出さない", () => {
    renderList({ view: "all", onStartCodeReview: vi.fn() });

    expect(screen.queryByRole("region", { name: "リポジトリ別のレビュー" })).toBeNull();
  });
});

/**
 * jsdomには`TouchEvent`のコンストラクタが無いため、フックが読む`touches`だけを持つ
 * イベントを組み立ててdispatchする（`use-pull-to-refresh.test.tsx`と同じやり方）。
 */
function touchEvent(type: string, x: number, y: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: [{ clientX: x, clientY: y }] });
  return event;
}

describe("先頭に固定したセクションの引っ張って更新（#2175）", () => {
  it("固定セクションの上から下へ引っ張っても更新が走る", async () => {
    // 「ユーザーの確認待ち」の先頭に並ぶマージ待ちPR（#1613）は画面の上半分を占めることが
    // あり、引っ張りのタッチを受ける枠の外に置くと、そこを下へなぞっても何も起きなかった。
    const onPullToRefresh = vi.fn().mockResolvedValue(undefined);
    renderList({
      pinnedSection: <div data-testid="pinned">あなたのマージを待っているPull Request</div>,
      onPullToRefresh,
    });

    const pinned = screen.getByTestId("pinned");
    await act(async () => {
      pinned.dispatchEvent(touchEvent("touchstart", 100, 100));
      pinned.dispatchEvent(touchEvent("touchmove", 100, 140));
      pinned.dispatchEvent(touchEvent("touchmove", 100, 300));
      pinned.dispatchEvent(new Event("touchend", { bubbles: true }));
    });

    expect(onPullToRefresh).toHaveBeenCalledTimes(1);
  });

  it("引っ張って下がった中身は、切り抜く枠の中に収まっている（#2885）", async () => {
    // 引っ張った量だけ中身を`translateY`で下げるが、`translateY`はレイアウトを動かさない。
    // 包む枠が切り抜かないと、下がったぶんが枠の外へはみ出して下の兄弟（スマホなら下端の
    // 絞り込み行）へ重なり、Issueの行がフッターに透けて見える。
    const onPullToRefresh = vi.fn().mockResolvedValue(undefined);
    const { container } = renderList({ onPullToRefresh });

    const list = container.querySelector("ul");
    await act(async () => {
      list!.dispatchEvent(touchEvent("touchstart", 100, 100));
      list!.dispatchEvent(touchEvent("touchmove", 100, 140));
      list!.dispatchEvent(touchEvent("touchmove", 100, 200));
    });

    // 実際に下がっている要素から、それを包む枠が切り抜く指定を持つことを確かめる
    const shifted = container.querySelector<HTMLElement>('[style*="translateY"]');
    expect(shifted).not.toBeNull();
    expect(shifted!.style.transform).not.toBe("");
    expect(shifted!.parentElement!.className).toContain("overflow-hidden");
  });
});

// #3165: マージ待ちPRが多いと、固定セクションが高さを取り切ってIssueの行が1件も出ず、
// 枠自身にもスクロールが無いので下へも届かなかった
describe("先頭に固定したセクションの置き場所（#3165）", () => {
  it("固定セクションは、Issueの行と同じスクロール領域（<ul>）の中に入る", () => {
    const { container } = renderList({
      pinnedSection: <div data-testid="pinned">あなたのマージを待っているPull Request</div>,
    });

    const list = container.querySelector("ul")!;
    expect(list.className).toContain("overflow-y-auto");
    expect(list.contains(screen.getByTestId("pinned"))).toBe(true);
  });

  it("Issueが0件でも固定セクションは残り、その下に文言を出す", () => {
    renderList({
      issues: [],
      pinnedSection: <div data-testid="pinned">あなたのマージを待っているPull Request</div>,
    });

    expect(screen.getByTestId("pinned")).toBeTruthy();
    expect(screen.getByText("該当するIssueがありません")).toBeTruthy();
  });

  it("固定セクションが無ければ、0件の文言は今までどおり<ul>の外に出す", () => {
    const { container } = renderList({ issues: [] });

    expect(container.querySelector("ul")).toBeNull();
    expect(screen.getByText("該当するIssueがありません")).toBeTruthy();
  });
});

// #2398: 「いまは実施しない」として伏せた項目を一覧・件数から外し、1行だけで知らせる
describe("IssueListの保留（#2398）", () => {
  const snoozedIssue = makeIssue({ number: 2 });

  function snoozeMapFor(until: string | null) {
    return buildSnoozeMap([
      {
        kind: "issue" as const,
        repositoryFullName: snoozedIssue.repositoryFullName,
        number: snoozedIssue.number,
        until,
      },
    ]);
  }

  it("保留中の行は一覧から消え、件数にも足さず、1行だけで知らせる", async () => {
    renderList({
      view: "check-user",
      snoozes: snoozeMapFor("2099-09-01T00:00:00.000Z"),
      onSnooze: vi.fn(),
      onUnsnooze: vi.fn(),
    });
    // `useNow`はマウント後に現在時刻を入れる（それまでは保留を判定しない）
    await act(async () => {});

    expect(screen.queryByText("#2 Issue 2")).toBeNull();
    expect(screen.getByText("#1 Issue 1")).toBeTruthy();
    expect(screen.getByRole("button", { name: "表示" })).toBeTruthy();
    // ヘッダーの件数は保留中を除いた2件で、伏せたぶんは内訳としてだけ添える
    expect(screen.getByText("2件、保留中1件")).toBeTruthy();
  });

  it("「表示」を押すと保留中の行が開き、その場で解除できる", async () => {
    const onUnsnooze = vi.fn();
    renderList({
      view: "check-user",
      snoozes: snoozeMapFor(null),
      onSnooze: vi.fn(),
      onUnsnooze,
    });
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "表示" }));
    expect(screen.getByText("#2 Issue 2")).toBeTruthy();
    expect(screen.getByText("手動で解除するまで")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "保留を解除" }));
    expect(onUnsnooze).toHaveBeenCalledWith({
      kind: "issue",
      repositoryFullName: "guchi-apps/issue-deck",
      number: 2,
    });
  });

  it("期限を過ぎた保留は効かない（何もしなくても一覧へ戻る）", async () => {
    renderList({
      view: "check-user",
      snoozes: snoozeMapFor("2020-01-01T00:00:00.000Z"),
      onSnooze: vi.fn(),
      onUnsnooze: vi.fn(),
    });
    await act(async () => {});

    expect(screen.getByText("#2 Issue 2")).toBeTruthy();
    expect(screen.queryByText(/^保留中$|保留中 /)).toBeNull();
  });

  // ユーザーの決定（#2456）: #2398の2ビュー限定をやめ、Issue一覧の全ビューで伏せる
  it("「すべてのIssue」でも伏せる", async () => {
    renderList({
      view: "all",
      snoozes: snoozeMapFor("2099-09-01T00:00:00.000Z"),
      onSnooze: vi.fn(),
      onUnsnooze: vi.fn(),
    });
    await act(async () => {});

    expect(screen.queryByText("#2 Issue 2")).toBeNull();
    expect(screen.getByRole("button", { name: "表示" })).toBeTruthy();
    expect(screen.getByText("2件、保留中1件")).toBeTruthy();
  });

  it("「すべてのIssue」でも「表示」で開ける", async () => {
    renderList({
      view: "all",
      snoozes: snoozeMapFor(null),
      onSnooze: vi.fn(),
      onUnsnooze: vi.fn(),
    });
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "表示" }));
    expect(screen.getByText("#2 Issue 2")).toBeTruthy();
    expect(screen.getByText("手動で解除するまで")).toBeTruthy();
  });

  // #6652: 行は高さを詰めるため保留の操作を持たない（Issue詳細の「⋯」から設定する）
  it("行には保留にするボタンを置かない", async () => {
    renderList({ view: "manual-step", snoozes: buildSnoozeMap([]), onSnooze: vi.fn() });
    await act(async () => {});

    expect(screen.queryByRole("button", { name: "保留にする" })).toBeNull();
  });
});

/**
 * 実行が始まる前の状態を行に出す（#2449）。積んだ直後のIssueは進捗Statusが`Ready`のまま
 * なので右上の進捗バーが描かれず、行が押す前とまったく同じに見えていた。
 */
describe("順番待ちのバッジ（#2449）", () => {
  function makeJob(overrides: Record<string, unknown> = {}) {
    return {
      id: "job-1",
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1,
      targetHost: "subpc",
      agent: "claude",
      kind: "LAUNCH",
      status: "QUEUED",
      queuePriority: 0,
      createdAt: "2026-08-29T00:00:00.000Z",
      ...overrides,
    };
  }

  it("積んだ順番と件数を行に出す", () => {
    renderList({
      dispatch: makeDispatch(
        [],
        [],
        [
          makeJob({ id: "a", issueNumber: 2, createdAt: "2026-08-29T00:00:00.000Z" }),
          makeJob({ id: "b", issueNumber: 1, createdAt: "2026-08-29T00:01:00.000Z" }),
        ],
      ),
    });

    expect(screen.getByText("順番待ち 1番目")).toBeTruthy();
    expect(screen.getByText("順番待ち 2番目")).toBeTruthy();
    // 積んでいないIssueには出さない
    expect(screen.queryByText("順番待ち 3番目")).toBeNull();
  });

  it("起動中は「起動中」を出す", () => {
    renderList({
      dispatch: makeDispatch([], [], [makeJob({ status: "RUNNING" })]),
    });

    expect(screen.getByText("起動中")).toBeTruthy();
  });

  it("進捗バーが出る行ではバーを2つ並べず、添える字にする", () => {
    renderList({
      issues: [makeIssue({ number: 1, projectStatus: "Implementation" })],
      dispatch: makeDispatch([], [], [makeJob()]),
    });

    // 単独のバッジ（「順番待ち」だけの行）は出さず、進捗バーへ添える
    expect(screen.queryByText("順番待ち")).toBeNull();
    expect(screen.getByText("実装中（DeskMini、順番待ち）")).toBeTruthy();
  });
});

describe("コードレビュービューの行に出す結果（#2855）", () => {
  const reviews = [
    makeIssue({ number: 30, title: "[レビュー] issue-deck（2026-09-03）" }),
    makeIssue({
      number: 31,
      title: "[レビュー] myroom（2026-08-29）",
      state: "closed",
      closedAt: "2026-08-30T00:00:00Z",
    }),
  ];

  // 指摘から起票したIssue。一覧（レビューIssueだけ）には並ばないので、母集団として別に渡す
  const findingIssues = [
    ...reviews,
    makeIssue({ number: 40, title: "起票済みの指摘" }),
    makeIssue({
      number: 41,
      title: "close済みの指摘",
      state: "closed",
      closedAt: "2026-09-05T00:00:00Z",
    }),
  ];

  function reviewRow(number: number): HTMLElement {
    const issue = reviews.find((item) => item.number === number)!;
    return screen.getByText(`#${issue.number} ${issue.title}`).closest("li")!;
  }

  it("結果が取れている行には重要度ごとの件数を出す", () => {
    codeReviewSummaries = new Map([
      [
        "guchi-apps/issue-deck#30",
        {
          state: "reported",
          counts: { high: 1, medium: 2, low: 0 },
          findingCount: 3,
          findingTitles: ["起票済みの指摘", "close済みの指摘", "まだIssueにしていない指摘"],
        } satisfies CodeReviewSummary,
      ],
    ]);
    renderList({
      issues: reviews,
      view: "code-review",
      showHeader: true,
      codeReviewFindingIssues: findingIssues,
    });

    expect(reviewRow(30).textContent).toContain("重大 1");
    expect(reviewRow(30).textContent).toContain("中 2");
    // 指摘から起票したIssueの対応状況（#2868）も同じ行に出す
    expect(reviewRow(30).textContent).toContain("対応 1/3");
    // 取れていない行はバッジを出さないだけで、行そのものは並ぶ
    expect(reviewRow(31).textContent).not.toContain("重大");
  });

  it("母集団（絞り込み前の全Issue）が渡らなければ対応状況は出さない", () => {
    codeReviewSummaries = new Map([
      [
        "guchi-apps/issue-deck#30",
        {
          state: "reported",
          counts: { high: 1, medium: 0, low: 0 },
          findingCount: 1,
          findingTitles: ["起票済みの指摘"],
        } satisfies CodeReviewSummary,
      ],
    ]);
    renderList({ issues: reviews, view: "code-review", showHeader: true });

    expect(reviewRow(30).textContent).toContain("重大 1");
    expect(reviewRow(30).textContent).not.toContain("対応");
    expect(reviewRow(30).textContent).not.toContain("未起票");
  });

  it("結果がまだ返っていない行は「レビュー中」", () => {
    codeReviewSummaries = new Map([
      [
        "guchi-apps/issue-deck#30",
        {
          state: "pending",
          counts: { high: 0, medium: 0, low: 0 },
          findingCount: 0,
          findingTitles: [],
        } satisfies CodeReviewSummary,
      ],
    ]);
    renderList({ issues: reviews, view: "code-review", showHeader: true });

    expect(reviewRow(30).textContent).toContain("レビュー中");
    expect(reviewRow(30).querySelector(".animate-spin")).not.toBeNull();
  });
});

describe("IssueListの予約実行の目印（#2866・#2995）", () => {
  function marksFor(enabled: boolean) {
    return selectScheduledRunQueuedMarks({
      nextWindow: {
        settings: { enabled, leadMinutes: 60, intervalMinutes: 10, fiveHourFloorPercent: 0, weeklyFloorPercent: 0, codexWeeklyFloorPercent: 0 },
        window: null,
        codexWeeklyWindow: null,
        queued: [
          {
            id: "e1",
            repositoryFullName: "guchi-apps/issue-deck",
            issueNumber: 2,
            issueId: "2",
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

  it("積まれている行にだけチップを出す", () => {
    renderList({ nightlyRunQueued: marksFor(true) });

    expect(rowOf(2).textContent).toContain("次枠");
    expect(rowOf(1).textContent).not.toContain("次枠");
  });

  it("次枠実行がOFFなら、止まっている対象の名前を出す", () => {
    renderList({ nightlyRunQueued: marksFor(false) });

    expect(rowOf(2).textContent).toContain("次枠実行OFF");
  });

  it("渡されていない画面では何も出さない", () => {
    renderList();

    expect(rowOf(2).textContent).not.toContain("次枠");
  });
});

describe("IssueListの一括予約（#3284）", () => {
  const bulkIssues = [
    makeIssue({ number: 1 }),
    makeIssue({ number: 2 }),
    makeIssue({ number: 3, labels: [label("25.artifact-required")] }),
    makeIssue({ number: 4, labels: [label("11.local")] }),
  ];

  function useHost() {
    dispatchState.hosts = [
      { name: "subpc", online: true, repositories: ["guchi-apps/issue-deck"] },
    ];
  }

  function stubFetch(handler: (body: Record<string, unknown>) => { ok: boolean; message?: string }) {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const outcome = handler(JSON.parse(String(init?.body ?? "{}")));
      return {
        ok: outcome.ok,
        status: outcome.ok ? 201 : 409,
        json: async () => (outcome.message ? { message: outcome.message } : {}),
      } as Response;
    });
    // 選択モードに入るときの初期モデルの読み込み（#3438）は予約の呼び出しに数えない
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      url === "/api/nightly-run/settings"
        ? ({ ok: true, json: async () => ({ nextWindow: { bulkModel: "" } }) } as Response)
        : fetchMock(url, init),
    );
    return fetchMock;
  }

  async function startBulk() {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "まとめて予約" }));
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("予約実行へ積む口を渡していない画面では入口を出さない", () => {
    useHost();
    renderList({ issues: bulkIssues });

    expect(screen.queryByRole("button", { name: "まとめて予約" })).toBeNull();
  });

  it.each(["all", "in-progress", "release-pending"] as const)(
    "%sビューでは入口を出さない",
    (view) => {
      useHost();
      renderList({ issues: bulkIssues, view, onNightlyRunQueued: vi.fn() });

      expect(screen.queryByRole("button", { name: "まとめて予約" })).toBeNull();
    },
  );

  it("未着手ビューでだけ入口を出す", () => {
    useHost();
    renderList({ issues: bulkIssues, view: "not-started", onNightlyRunQueued: vi.fn() });

    expect(screen.getByRole("button", { name: "まとめて予約" })).toBeTruthy();
  });

  it("選択モードでは選べない行に理由を出し、行を押しても詳細は開かない", async () => {
    useHost();
    const onSelectIssue = vi.fn();
    renderList({ issues: bulkIssues, view: "not-started", onSelectIssue, onNightlyRunQueued: vi.fn() });

    await startBulk();

    expect(rowOf(3).textContent).toContain("デザインを提示");
    expect(rowOf(4).textContent).toContain("11.local");
    expect(rowOf(1).textContent).not.toContain("着手済み");

    fireEvent.click(selectButtonOf(1));
    expect(onSelectIssue).not.toHaveBeenCalled();
    expect(selectButtonOf(1).getAttribute("aria-checked")).toBe("true");
    // 選べない行は押しても選択にならない
    fireEvent.click(selectButtonOf(3));
    expect(selectButtonOf(3).getAttribute("aria-checked")).toBe("false");
  });

  // スマホはフッターが一覧の下端に重なる（#6182）
  it("フッターがある画面では予約バーが下余白を持ち、一覧末尾の空白は出さない", async () => {
    useHost();
    const { container } = renderList({
      issues: bulkIssues,
      view: "not-started",
      onNightlyRunQueued: vi.fn(),
      footerSpacing: true,
    });
    const spacer = () => container.querySelector("li[aria-hidden].shrink-0");
    expect(spacer()).toBeTruthy();

    await startBulk();

    const dock = screen.getByRole("region", { name: "予約実行への登録" });
    expect(dock.hasAttribute("data-bulk-dock")).toBe(true);
    expect(dock.className).toContain("pb-(--mobile-nav-space)");
    expect(spacer()).toBeNull();
  });

  it("全選択で選べる行だけを選び、登録すると次枠実行として1件ずつ積む", async () => {
    useHost();
    const onNightlyRunQueued = vi.fn();
    const fetchMock = stubFetch(() => ({ ok: true }));
    renderList({ issues: bulkIssues, view: "not-started", onNightlyRunQueued });

    await startBulk();
    fireEvent.click(screen.getByRole("button", { name: "全選択" }));
    expect(screen.getByText("2件を選択中")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "次の5時間枠に2件を予約" }));
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.issue)).toEqual([1, 2]);
    expect(bodies[0]).toMatchObject({
      repository: "guchi-apps/issue-deck",
      host: "subpc",
      kind: "next-window",
    });
    expect(onNightlyRunQueued).toHaveBeenCalledTimes(1);
    // 全件積めたら選択モードを閉じ、結果だけを伝える
    expect(screen.getByText("2件を予約しました")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "選択を終了" })).toBeNull();
  });

  it("積めなかった行だけ選択のまま残し、理由を行に出す", async () => {
    useHost();
    stubFetch((body) =>
      body.issue === 2 ? { ok: false, message: "このIssueはすでに予約実行に積んであります" } : { ok: true },
    );
    renderList({ issues: bulkIssues, view: "not-started", onNightlyRunQueued: vi.fn() });

    await startBulk();
    fireEvent.click(screen.getByRole("button", { name: "全選択" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "次の5時間枠に2件を予約" }));
    });

    expect(screen.getByText("1件を予約、1件は積めませんでした")).toBeTruthy();
    expect(rowOf(2).textContent).toContain("すでに予約実行に積んであります");
    expect(selectButtonOf(2).getAttribute("aria-checked")).toBe("true");
    expect(selectButtonOf(1).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("button", { name: "次の5時間枠に1件を予約" })).toBeTruthy();
  });

  it("予約済みの行と、実行できるホストが無いリポジトリの行は選べない", async () => {
    // ホスト無し
    renderList({ issues: bulkIssues, view: "not-started", onNightlyRunQueued: vi.fn() });
    await startBulk();
    expect(rowOf(1).textContent).toContain("ローカルのホストが登録されていません");
    cleanup();

    useHost();
    renderList({
      issues: bulkIssues,
      view: "not-started",
      onNightlyRunQueued: vi.fn(),
      nightlyRunQueued: new Map([
        [
          "2",
          {
            entryId: "e1",
            kind: "NEXT_WINDOW",
            enabled: true,
            chip: "次枠",
            title: "",
            detail: "",
          },
        ],
      ]) as never,
    });
    await startBulk();
    expect(rowOf(2).textContent).toContain("予約済みです");
  });
});

// #3092。リポジトリ別の枠から選ぶと、そのリポジトリのレビューだけに絞る
describe("コードレビューのリポジトリ別の枠", () => {
  const reviews = [
    makeIssue({
      number: 11,
      title: "[レビュー] issue-deck（2026-08-20）",
      createdAt: "2026-08-20T00:00:00.000Z",
    }),
    makeIssue({
      number: 12,
      title: "[レビュー] issue-deck（2026-09-17）",
      createdAt: "2026-09-17T00:00:00.000Z",
    }),
    makeIssue({
      number: 21,
      title: "[レビュー] car-care（2026-09-01）",
      repositoryFullName: "guchi-apps/car-care",
      createdAt: "2026-09-01T00:00:00.000Z",
    }),
  ];

  it("行を押すとそのリポジトリのレビューだけが並び、前回からのPR件数が出る。「全件に戻す」で戻る", async () => {
    mergedPrCounts = new Map([
      ["guchi-apps/issue-deck|2026-08-20T00:00:00.000Z|2026-09-17T00:00:00.000Z", 187],
    ]);
    renderList({
      issues: reviews,
      view: "code-review",
      codeReviewIssues: reviews,
      codeReviewRepositoryFullNames: ["guchi-apps/issue-deck", "guchi-apps/car-care"],
    });

    // 枠は既定でたたんでいて行が出ない（#3125）ので、先に開く
    fireEvent.click(await screen.findByRole("button", { name: /すべて表示/ }));
    fireEvent.click(await screen.findByRole("button", { name: "issue-deck" }));

    expect(screen.queryByText(/car-care（2026-09-01）/)).toBeNull();
    expect(screen.getByText(/issue-deck（2026-09-17）/)).toBeTruthy();
    expect(screen.getByText("前回から PR 187件")).toBeTruthy();
    expect(screen.getByText("初回")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "全件に戻す" }));
    expect(screen.getByText(/car-care（2026-09-01）/)).toBeTruthy();
  });
});

describe("動作の確認だけの手作業（#6538）", () => {
  it("行に理由を添える", () => {
    renderList({
      issues: [
        makeIssue({
          title: "[手作業] iPhone: 録音が続くかを確かめる",
          labels: [{ name: "71.manual-step", color: "d876e3", description: null }],
        }),
      ],
    });
    expect(screen.getByText("動作の確認のみ")).toBeTruthy();
  });
});

// #6718: 確認待ちのカードは「やること」1行と主ボタン1つを出す
describe("確認待ちのカードの「やること」（#6718）", () => {
  const failedWait = {
    id: "wait-1",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1,
    dependency: { repository: "guchi-apps/issue-deck", number: 10, kind: "issue" },
    dependencyUrl: "https://github.com/guchi-apps/issue-deck/issues/10",
    conditions: ["merged"],
    reason: "テスト",
    status: "RESUME_FAILED",
    results: [],
    failureReason: "再開の指示は見送られました: 入力欄に未送信の文字が残っています",
    nextAutoRetryAt: null,
    autoRetryCount: 0,
  };

  function makeStashDispatch(controlDependencyWait = vi.fn().mockResolvedValue({ ok: true, wait: { status: "RESUME_REQUESTED" } })) {
    return {
      ...makeDispatch([makeSession({ activity: "RESPONDED" })]),
      hosts: [{ name: "subpc", online: true, instructionCapable: true, stashInputCapable: true }],
      dependencyWaits: [failedWait],
      controlDependencyWait,
    } as unknown as DispatchStateHandle;
  }

  it("下書きが残るときは確認を挟んで退避して再開する。札は1枚にまとめる", async () => {
    const controlDependencyWait = vi.fn().mockResolvedValue({ ok: true, wait: { status: "RESUME_REQUESTED" } });
    const onSelectIssue = vi.fn();
    renderList({
      view: "check-user",
      onSelectIssue,
      dispatch: makeStashDispatch(controlDependencyWait),
    });

    expect(screen.queryByTestId("dependency-wait-badge")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "#1 下書きを退避して再開" }));
    expect(controlDependencyWait).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "退避して送信" }));
    });

    expect(controlDependencyWait).toHaveBeenCalledWith({
      id: "wait-1",
      action: "resume",
      stashInput: true,
    });
    expect(onSelectIssue).not.toHaveBeenCalled();
  });

  it("Remoteは主ボタンでない文字リンクにする", () => {
    renderList({ view: "check-user", dispatch: makeStashDispatch() });

    const link = screen.getByRole("link", { name: "#1のClaude Codeアプリで開く" });
    expect(link.className).not.toContain("border-amber-500");
  });

  it("ほかのビューには「やること」を出さない", () => {
    renderList({ view: "all", dispatch: makeStashDispatch() });

    expect(screen.queryByTestId("check-user-todo")).toBeNull();
  });
});
