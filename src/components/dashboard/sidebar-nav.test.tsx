// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { SidebarNav, SidebarNavView } from "@/components/dashboard/sidebar-nav";
import type { DashboardPane } from "@/hooks/use-issue-filters";
import type { YourTurnCardData } from "@/components/dashboard/your-turn-card";
import { navViews } from "@/lib/nav-views";
import type { PullRequestNavCounts } from "@/lib/pull-request-list";
import type { ReleaseActivityCounts } from "@/lib/release-activity";
import { getPullRequestView } from "@/lib/pull-request-views";
import type { NavViewId } from "@/types/issue";
import type { PullRequestViewId } from "@/types/pull-request";
import type { ConnectedRepository } from "@/types/repository";

const NAV_COUNTS = Object.fromEntries(navViews.map((view) => [view.id, 0])) as Record<
  NavViewId,
  number
>;

const YOUR_TURN: YourTurnCardData = {
  total: 0,
  counts: { check: 0, manual: 0, merge: 0, publish: 0, leftover: 0 },
};

/** 「さらに表示」の中の行も調べられるよう、既定では開いた状態で描く（閉じた状態は`moreOpen: false`） */
function renderSidebar(
  pullRequestNavCounts: PullRequestNavCounts,
  navCounts: Record<NavViewId, number> = NAV_COUNTS,
  {
    yourTurn = YOUR_TURN,
    releaseActivity = null,
    releaseNeedsUser = null,
    releaseUncheckedCount = null,
    ideasCount = null,
    remoteSessionCount = null,
    remoteSessionStarting = false,
    activePane = "issues",
    previewRunning = false,
    moreOpen = true,
  }: {
    yourTurn?: YourTurnCardData;
    releaseActivity?: ReleaseActivityCounts | null;
    releaseNeedsUser?: { total: number; deployFailed: number } | null;
    releaseUncheckedCount?: number | null;
    ideasCount?: number | null;
    remoteSessionCount?: number | null;
    remoteSessionStarting?: boolean;
    activePane?: DashboardPane;
    previewRunning?: boolean;
    moreOpen?: boolean;
  } = {},
) {
  render(
    <SidebarNavView
      activeView="all"
      onSelectView={() => {}}
      activePane={activePane}
      activePullRequestView="all"
      onSelectPullRequestView={() => {}}
      onSelectFlow={() => {}}
      onSelectPreview={() => {}}
      previewRunning={previewRunning}
      onSelectUsage={() => {}}
      onSelectReleaseHistory={() => {}}
      onSelectNightlyRun={() => {}}
      ideasCount={ideasCount}
      remoteSessionCount={remoteSessionCount}
      remoteSessionStarting={remoteSessionStarting}
      navCounts={navCounts}
      yourTurn={yourTurn}
      releaseActivity={releaseActivity}
      releaseNeedsUser={releaseNeedsUser}
      releaseUncheckedCount={releaseUncheckedCount}
      pullRequestNavCounts={pullRequestNavCounts}
      repositories={[]}
    />,
  );
  if (moreOpen) fireEvent.click(screen.getByRole("button", { name: "さらに表示" }));
}

function repository(name: string, overrides: Partial<ConnectedRepository> = {}): ConnectedRepository {
  return {
    id: name,
    name,
    fullName: `guchi-apps/${name}`,
    private: false,
    archived: false,
    hasClaudeWorkflow: true,
    hasLocalStartScript: true,
    dispatchRunnable: false,
    hidden: false,
    favorite: false,
    excludedFromIssueCreation: false,
    releaseCheckSince: null,
    ...overrides,
  };
}

function renderSidebarWithRepositories(
  repositories: ConnectedRepository[],
  selectedRepoFullNames: string[] = [],
) {
  render(
    <SidebarNav
      activeView="all"
      onSelectView={() => {}}
      activePane="issues"
      activePullRequestView="all"
      onSelectPullRequestView={() => {}}
      onSelectFlow={() => {}}
      onSelectPreview={() => {}}
      onSelectUsage={() => {}}
      onSelectReleaseHistory={() => {}}
      onSelectNightlyRun={() => {}}
      navCounts={NAV_COUNTS}
      yourTurn={YOUR_TURN}
      pullRequestNavCounts={{ all: 0, "in-progress": 0, completed: 0, release: 0 }}
      repositories={repositories}
      selectedRepoFullNames={selectedRepoFullNames}
    />,
  );
}

/** リポジトリ一覧に並んでいる名前を、表示順のまま取り出す（区切り線の行は空なので除く） */
function repositoryNamesInOrder() {
  fireEvent.click(screen.getByRole("button", { name: /リポジトリで絞り込み/ }));
  const list = document.getElementById("sidebar-repo-filter")?.querySelector("ul");
  if (!list) throw new Error("リポジトリ一覧が見つかりません");
  return Array.from(list.querySelectorAll("li"))
    .map((item) => item.textContent?.trim() ?? "")
    .filter((text) => text.length > 0);
}

/**
 * PRビューのボタンは判定条件の補足をtitle属性に持つので、それを手掛かりに引く。
 * 「マージ待ち」だけは内訳が後ろに付く（#2334）ため、前方一致で引く。
 */
function pullRequestNavItem(view: PullRequestViewId) {
  const description = getPullRequestView(view).description;
  return screen.getByTitle((_content, element) =>
    (element?.getAttribute("title") ?? "").startsWith(description),
  );
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

/** 左メニューに並んでいる行の名前を、表示順のまま取り出す（件数は除く） */
function menuLabels() {
  return Array.from(document.querySelectorAll("nav button"))
    .map((button) => button.textContent?.replace(/\d+$/, "").trim())
    .filter((label) => label);
}

const NO_PULL_REQUESTS: PullRequestNavCounts = { all: 0, "in-progress": 0, completed: 0, release: 0 };
const MAIN_LABELS = [
  "すべてのリポジトリ",
  "Issue一覧",
  "PR一覧",
  "確認待ち",
  "作業待ち",
  "マージ待ち",
  "公開",
  "公開済み・残作業",
  "Issue：未着手",
  "公開",
  "リリース履歴",
];

describe("SidebarNav さらに表示（#6530）", () => {
  it("初期表示は閉じていて、重要な項目だけを出す", () => {
    renderSidebar(NO_PULL_REQUESTS, NAV_COUNTS, { moreOpen: false });

    expect(menuLabels()).toEqual([...MAIN_LABELS, "さらに表示"]);
    expect(
      screen.getByRole("button", { name: "さらに表示" }).getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("開閉を記憶し、次に描いたときも同じ状態で出す", () => {
    renderSidebar(NO_PULL_REQUESTS);
    cleanup();
    renderSidebar(NO_PULL_REQUESTS, NAV_COUNTS, { moreOpen: false });

    fireEvent.click(screen.getByRole("button", { name: "表示を減らす" }));
    expect(screen.queryByText("AI使用量")).toBeNull();
  });

  it("閉じていても、いま開いている画面の行は残す", () => {
    renderSidebar(NO_PULL_REQUESTS, NAV_COUNTS, { moreOpen: false, activePane: "usage" });

    expect(menuLabels()).toEqual([...MAIN_LABELS, "AI使用量", "さらに表示"]);
  });

  it("閉じていても、動作中の確認環境は残す", () => {
    renderSidebar(NO_PULL_REQUESTS, NAV_COUNTS, { moreOpen: false, previewRunning: true });

    expect(menuLabels()).toEqual([...MAIN_LABELS, "確認環境", "さらに表示"]);
  });

  it("依存待ちは「実行中」に添え、押すと依存待ちの一覧へ進む（#6679）", () => {
    renderSidebar(NO_PULL_REQUESTS, { ...NAV_COUNTS, "dependency-wait": 2 });
    expect(screen.getByRole("button", { name: "相手待ち 2件" })).toBeTruthy();
    expect(screen.queryByText("Issue：依存待ち")).toBeNull();
  });
});

describe("SidebarNav 構想の件数（#3639）", () => {
  const ideasRow = () => screen.getByText("構想").closest("button") as HTMLElement;

  it("構想の行に件数をグレーの数字で出す（丸は付けない）", () => {
    renderSidebar({ all: 0 } as never, undefined, { ideasCount: 7 });

    expect(ideasRow().textContent).toBe("構想7");
    expect(ideasRow().innerHTML).not.toContain("bg-amber-500");
  });

  it("0件は0と出し、未取得（null）なら何も出さない", () => {
    renderSidebar({ all: 0 } as never, undefined, { ideasCount: 0 });
    expect(ideasRow().textContent).toBe("構想0");

    cleanup();
    window.localStorage.clear();
    renderSidebar({ all: 0 } as never, undefined, { ideasCount: null });
    expect(ideasRow().textContent).toBe("構想");
  });
});

describe("SidebarNav リモートセッションの起動数（#4948）", () => {
  const remoteRow = () => screen.getByText("リモートセッション").closest("button") as HTMLElement;

  it("起動数を出し、未取得（null）なら何も出さない", () => {
    renderSidebar({ all: 0 } as never, undefined, { remoteSessionCount: 2 });
    expect(remoteRow().textContent).toBe("リモートセッション2");

    cleanup();
    window.localStorage.clear();
    renderSidebar({ all: 0 } as never, undefined, { remoteSessionCount: null });
    expect(remoteRow().textContent).toBe("リモートセッション");
  });

  it("起動中があるときだけ回転アイコンを出す", () => {
    renderSidebar({ all: 0 } as never, undefined, { remoteSessionCount: 1, remoteSessionStarting: true });
    expect(remoteRow().querySelector(".animate-spin")).toBeTruthy();

    cleanup();
    window.localStorage.clear();
    renderSidebar({ all: 0 } as never, undefined, { remoteSessionCount: 1 });
    expect(remoteRow().querySelector(".animate-spin")).toBeNull();
  });
});

describe("SidebarNav", () => {
  it("実行中のPRは件数を出す", () => {
    renderSidebar({ all: 4, "in-progress": 3, completed: 1, release: 0 });

    expect(pullRequestNavItem("in-progress").textContent).toContain("3");
  });

  it("0件でも件数を出す（Issue側の項目と揃える）", () => {
    renderSidebar({ all: 0, "in-progress": 0, completed: 0, release: 0 });

    expect(pullRequestNavItem("in-progress").textContent).toContain("0");
  });

  // openなPRだけを出すビューになり、母集団がscopeに依存しなくなったため（#1613）。
  it("すべてのPRにも件数を出す", () => {
    renderSidebar({ all: 4, "in-progress": 3, completed: 1, release: 0 });

    expect(pullRequestNavItem("all").textContent).toContain("4");
  });

  it("「あなたの番」に合計と内訳を出し、待ちがあればカードを強調する（#6679）", () => {
    renderSidebar({ all: 0, "in-progress": 0, completed: 0, release: 0 }, NAV_COUNTS, {
      yourTurn: { total: 6, counts: { check: 3, manual: 1, merge: 1, publish: 1, leftover: 0 } },
    });

    const card = screen.getByTestId("your-turn-card");
    expect(card.className).toContain("border-amber-500");
    expect(card.textContent).toContain("あなたの番6");
    expect(screen.getByRole("button", { name: /^確認待ち/ }).textContent).toBe("確認待ち3");
  });

  it("0件ならカードを強調しない", () => {
    renderSidebar({ all: 0, "in-progress": 0, completed: 0, release: 0 });

    const card = screen.getByTestId("your-turn-card");
    expect(card.className).not.toContain("border-amber-500");
    expect(card.textContent).toContain("いま対応するものはありません");
  });

  // 「質問」の行は#5047で廃止した。並んでいたコードレビューの行は件数だけを出す（#2325）
  it("「質問」の行を出さず、コードレビューの行は合図なしで件数だけを出す", () => {
    renderSidebar(
      { all: 0, "in-progress": 0, completed: 0, release: 0 },
      { ...NAV_COUNTS, "code-review": 2 },
    );

    expect(screen.queryByRole("button", { name: /^質問/ })).toBeNull();
    const button = screen.getByRole("button", { name: /コードレビュー/ });
    expect(button.textContent).toContain("2");
    expect(button.querySelector(".animate-spin")).toBeNull();
    expect(button.querySelector("span:last-child")?.className).not.toContain("amber");
    expect(button.getAttribute("title")).toBeNull();
  });

  // 取得前に0を出すと「PRが無い」と読めてしまうため。
  it("未取得のときはどのPRビューにも件数を出さない", () => {
    renderSidebar({ all: null, "in-progress": null, completed: null, release: 0 });

    for (const view of ["all", "in-progress"] as const) {
      expect(pullRequestNavItem(view).textContent).toBe(getPullRequestView(view).pcLabel);
    }
  });

  it("開くと、残りの項目を分類ごとに並べる", () => {
    renderSidebar(NO_PULL_REQUESTS);

    expect(menuLabels()).toEqual([
      ...MAIN_LABELS,
      "表示を減らす",
      "リモートセッション",
      "構想",
      "iOS拡張",
      "コードレビュー",
      "予約実行",
      "Issue：実行中",
      "PR：検証中",
      "PR：本番公開",
      "Issue：本番反映待ち",
      "確認環境",
      "AI使用量",
    ]);
    expect(Array.from(document.querySelectorAll("nav h2")).map((h) => h.textContent)).toEqual([
      "あなたの番",
      "構想・相談",
      "準備・実行",
      "本番反映",
      "その他",
    ]);
  });

  it("ラベル一覧と新規アプリの行を出さない", () => {
    renderSidebar({ all: 0, "in-progress": 0, completed: 0, release: 0 });

    expect(screen.queryByText("すべてのラベルを見る")).toBeNull();
    expect(screen.queryByText("新規アプリを立ち上げる")).toBeNull();
  });

  it("リポジトリ一覧は初期表示で閉じ、押すと開閉できる", () => {
    renderSidebarWithRepositories([repository("alpha")]);

    const toggle = screen.getByRole("button", { name: /リポジトリで絞り込み/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("alpha")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("alpha")).toBeTruthy();
  });

  it("閉じていても選択名を出し、解除できる", () => {
    renderSidebarWithRepositories(
      [repository("alpha"), repository("beta")],
      ["guchi-apps/alpha", "guchi-apps/beta"],
    );

    expect(screen.getByText("2件のリポジトリ")).toBeTruthy();
    expect(screen.getByRole("button", { name: "リポジトリの選択を解除" })).toBeTruthy();
  });

  // 連携数が増えると選択中の行がスクロール範囲の外へ出てしまうため（#1480）。
  it("選択中のリポジトリを一覧の先頭に並べる", () => {
    renderSidebarWithRepositories(
      [repository("alpha"), repository("beta"), repository("gamma")],
      ["guchi-apps/gamma"],
    );

    expect(repositoryNamesInOrder()).toEqual(["gamma", "alpha", "beta"]);
  });

  it("選択が無いときは渡された並び順のまま出す", () => {
    renderSidebarWithRepositories([repository("alpha"), repository("beta"), repository("gamma")]);

    expect(repositoryNamesInOrder()).toEqual(["alpha", "beta", "gamma"]);
  });

  it("複数選択でもグループ内の並び順は変えない", () => {
    renderSidebarWithRepositories(
      [repository("alpha"), repository("beta"), repository("gamma"), repository("delta")],
      ["guchi-apps/gamma", "guchi-apps/alpha"],
    );

    expect(repositoryNamesInOrder()).toEqual(["alpha", "gamma", "beta", "delta"]);
  });

  // 行が消えると選択だけが残り、その行から解除できなくなるため（#1480）。
  it("非表示のリポジトリでも選択中なら一覧に出す", () => {
    renderSidebarWithRepositories(
      [repository("alpha"), repository("beta", { hidden: true })],
      ["guchi-apps/beta"],
    );

    expect(repositoryNamesInOrder()).toEqual(["beta", "alpha"]);
    // 表示済みの1件を数に含めると、押しても増えない件数を出してしまう
    expect(screen.queryByText(/すべて表示する/)).toBeNull();
  });
});

describe("SidebarNavの「ブランチ」行（#2167）", () => {
  const NO_PR_COUNTS: PullRequestNavCounts = { all: 0, "in-progress": 0, completed: 0, release: 0 };

  /** 内訳のうち指定したものだけを立てた件数（`total`・`actionRequired`は合計で埋める） */
  function activity({
    progressing = 0,
    mergePending = 0,
    failed = 0,
  }: {
    progressing?: number;
    mergePending?: number;
    failed?: number;
  }): ReleaseActivityCounts {
    return {
      total: progressing + mergePending + failed,
      progressing,
      mergePending,
      failed,
      actionRequired: mergePending + failed,
    };
  }

  /** 「ブランチ」行はラベルが1語なので、ボタンのテキストで引く */
  function branchNavItem() {
    return screen.getByRole("button", { name: /^公開$/ });
  }

  it("未取得のうちは件数を出さない（0件と区別する）", () => {
    renderSidebar(NO_PR_COUNTS, NAV_COUNTS, { releaseActivity: null });

    expect(branchNavItem().textContent).toBe("公開");
  });

  it("動いているだけのリポジトリは数えず、橙の丸も点けない（#5423）", () => {
    renderSidebar(NO_PR_COUNTS, NAV_COUNTS, {
      releaseActivity: activity({ progressing: 3 }),
      releaseNeedsUser: { total: 0, deployFailed: 0 },
    });

    expect(branchNavItem().textContent).toBe("公開");
  });

  it("人が動く番の内訳は吹き出しで補う（件数は「あなたの番」の「公開」が出す。#6679）", () => {
    renderSidebar(NO_PR_COUNTS, NAV_COUNTS, {
      releaseActivity: activity({ progressing: 2, mergePending: 1 }),
      releaseNeedsUser: { total: 3, deployFailed: 1 },
    });

    expect(branchNavItem().textContent).toBe("公開");
    expect(branchNavItem().getAttribute("title")).toContain(
      "手が要るもの: 承認・判断・マージ待ち2件、デプロイ失敗1件",
    );
  });

  it("Providerの外では件数を出さない（未取得と同じ扱い）", () => {
    renderSidebarWithRepositories([]);

    expect(branchNavItem().textContent).toBe("公開");
  });
});

describe("SidebarNavの「リリース履歴」行（#2951）", () => {
  const NO_PR_COUNTS: PullRequestNavCounts = { all: 0, "in-progress": 0, completed: 0, release: 0 };

  function releaseHistoryNavItem() {
    return screen.getByRole("button", { name: /リリース履歴/ });
  }

  it("未取得のうちは件数を出さない（0件と区別する）", () => {
    renderSidebar(NO_PR_COUNTS, NAV_COUNTS, { releaseUncheckedCount: null });

    expect(releaseHistoryNavItem().textContent).toBe("リリース履歴");
  });

  it("未確認が0件なら件数を出さない", () => {
    renderSidebar(NO_PR_COUNTS, NAV_COUNTS, { releaseUncheckedCount: 0 });

    expect(releaseHistoryNavItem().textContent).toBe("リリース履歴");
  });

  it("未確認があれば件数をオレンジの丸で出す", () => {
    renderSidebar(NO_PR_COUNTS, NAV_COUNTS, { releaseUncheckedCount: 4 });

    expect(releaseHistoryNavItem().textContent).toContain("4");
    expect(releaseHistoryNavItem().querySelector("span:last-child")?.className).toContain(
      "bg-amber-500",
    );
    expect(releaseHistoryNavItem().getAttribute("title")).toContain("未確認のリリースが4件");
  });
});
