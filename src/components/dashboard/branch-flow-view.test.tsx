// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BranchFlowView, type BranchFlowReleaseHistory } from "@/components/dashboard/branch-flow-view";
import { buildBranchFlow, type BranchFlowIssueSource } from "@/lib/branch-flow";
import type { BranchViewMode } from "@/lib/branch-view-visibility";
import type { PublicationView } from "@/lib/publish-flow/types";
import { AI_REVIEW_NONE } from "@/lib/github/check-rollup";
import type { RepositoryBranchStatus, RepositoryDeployStatus } from "@/types/branch-flow";
import type { PullRequestSummary } from "@/types/pull-request";

// リリース準備の失敗の帯（#4335）は自分で取得するため、fetchの回数を数えるテストから外す
vi.mock("@/components/dashboard/release-preparation-alert", () => ({ ReleasePreparationAlert: () => null }));
// 準備状況の取得（#4421）もfetchの回数を数えるテストから外す
vi.mock("@/hooks/use-release-preparation", () => ({
  useReleasePreparation: () => ({ failure: null, prepState: "idle", reload: async () => {} }),
}));
// 作り直しの履歴（#4359）も自分で取得するため同様に外す
vi.mock("@/components/dashboard/release-rebuild-history-panel", () => ({ ReleaseRebuildHistoryPanel: () => null }));

// 新方式の公開フロー（#5713）の取得は、このファイルの取得回数の確認に混ぜない
const publishFlowMock = vi.hoisted(() => ({ hidesLegacy: false, view: null as { publication: PublicationView } | null }));
vi.mock("@/hooks/use-publish-flow", () => ({
  usePublishFlow: () => ({ hidesLegacy: publishFlowMock.hidesLegacy, loadState: "ready", retry: () => {}, view: publishFlowMock.view, busy: false, error: null, run: async () => {} }),
}));
// リンクから1件を開く`flowrepo`（#5970）の確認で差し替える
const searchParamsMock = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(searchParamsMock.query),
}));

/**
 * `fetch`の差し替え。開始方式の取得（#4604。`/release/start-mode`）には全リポジトリ`mode`で答え、
 * それ以外の呼び出しは`respond`（Responseそのもの、または関数）で答える
 */
function mockFetchWithMode(
  mode: "candidate" | "legacy",
  respond: Response | ((url: string, init?: RequestInit) => Promise<Response>),
) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/release/start-mode")) {
      const repos = decodeURIComponent(url.split("repos=")[1] ?? "").split(",");
      const modes = Object.fromEntries(repos.map((name) => [name, mode === "candidate" ? { mode } : { mode, label: "未対応" }]));
      return new Response(JSON.stringify({ modes }), { status: 200 });
    }
    if (url === "/api/repositories/release/rc" && init?.method === "POST" && typeof respond !== "function") {
      return new Response(JSON.stringify({ ok: true, candidateId: "c1", revision: 0, existing: false }), { status: 200 });
    }
    return typeof respond === "function" ? respond(url, init) : respond;
  });
}

const REPO = "guchi-apps/issue-deck";
/** サマリー行に出るリポジトリ名（`owner/`は落とす） */
const REPO_SHORT = "issue-deck";

/** 実行中のチェックが1つある状態（工程バッジの「CI実行中」は根拠のcheck-runから決まる。#4602） */
const RUNNING_CI_CHECKS: PullRequestSummary["ciChecks"] = [
  { name: "ci", status: "in_progress", conclusion: null, startedAt: null, completedAt: null, htmlUrl: null, runId: null },
];

function makePullRequest(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  const number = overrides.number ?? 1;
  return {
    ciRunId: null,
    ciChecks: [],
    id: `${REPO}#${number}`,
    repositoryFullName: REPO,
    repositoryPrivate: false,
    number,
    title: "PRのタイトル",
    htmlUrl: `https://github.com/${REPO}/pull/${number}`,
    authorLogin: "claude",
    draft: false,
    state: "open",
    merged: false,
    mergedAt: null,
    baseRef: "develop",
    headRef: `issue-${number}`,
    headSha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
    kind: "issue",
    linkedIssueNumber: number,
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

/** develop→mainのリリースPR */
function makeReleasePullRequest(overrides: Partial<PullRequestSummary>): PullRequestSummary {
  return makePullRequest({
    baseRef: "main",
    headRef: "develop",
    kind: "release",
    linkedIssueNumber: null,
    reviewVerdict: null,
    ...overrides,
  });
}

function renderFlow(input: {
  /** 複数リポジトリのテスト（一括リリース、#2770）だけが上書きする。既定は{@link REPO}の1件 */
  repositories?: { fullName: string; private: boolean }[];
  pullRequests?: PullRequestSummary[];
  issues?: BranchFlowIssueSource[];
  branchStatuses?: RepositoryBranchStatus[];
  deployStatuses?: RepositoryDeployStatus[];
  now?: number;
  failedRepositories?: string[];
  /** マージ済みPRまで取得済みか（#1711）。既定は取得済み */
  mergedPullRequestsLoaded?: boolean;
  /** ブランチ状況の最終取得時刻（#4913）。`null`は未取得。既定は取得済み */
  fetchedAt?: string | null;
  error?: string | null;
  isRefreshing?: boolean;
  /** 自動更新の間隔（#1767）。既定は「自動更新しない」 */
  autoRefreshIntervalMs?: number | null;
  /** デプロイ状況だけが回っている間隔（#1797）。既定は回っていない */
  deployAutoRefreshIntervalMs?: number | null;
  onChangeAutoRefreshInterval?: (intervalMs: number | null) => void;
  onRefresh?: () => void;
  /** マージできたときの後始末（#1756）。渡さない場合は`onRefresh`へ縮退する */
  onMerged?: (pullRequest: PullRequestSummary) => void;
  /** 引っ張って更新（#1958）。渡した画面（スマホ）でだけ有効になる */
  onPullToRefresh?: () => Promise<unknown> | void;
  /** ヘッダーの更新を文字なしのアイコンだけにするか（#1958） */
  refreshIconOnly?: boolean;
  /** 「過去のリリース」の追加取得（#4844）。渡さなければ取り足しの導線は出ない */
  releaseHistory?: BranchFlowReleaseHistory;
  /** ブランチ画面でのリポジトリ表示（#5087） */
  branchViewModes?: Record<string, BranchViewMode>;
  expandedRepositoryFullNames?: string[];
  /** 「表示リポジトリを編集」（#5452） */
  onEditBranchView?: () => void;
}) {
  const flow = buildBranchFlow({
    repositories: input.repositories ?? [{ fullName: REPO, private: false }],
    pullRequests: input.pullRequests ?? [],
    issues: input.issues ?? [],
    branchStatuses: input.branchStatuses ?? [],
    deployStatuses: input.deployStatuses,
    now: input.now,
  });

  return render(
    <BranchFlowView
      flow={flow}
      fetchedAt={input.fetchedAt === undefined ? "2026-08-15T10:30:00Z" : input.fetchedAt}
      isLoading={false}
      isRefreshing={input.isRefreshing}
      error={input.error ?? null}
      failedRepositories={input.failedRepositories ?? []}
      mergedPullRequestsLoaded={input.mergedPullRequestsLoaded ?? true}
      autoRefreshIntervalMs={input.autoRefreshIntervalMs ?? null}
      deployAutoRefreshIntervalMs={input.deployAutoRefreshIntervalMs ?? null}
      onChangeAutoRefreshInterval={input.onChangeAutoRefreshInterval}
      onRefresh={input.onRefresh ?? vi.fn()}
      onMerged={input.onMerged}
      onPullToRefresh={input.onPullToRefresh}
      refreshIconOnly={input.refreshIconOnly}
      releaseHistory={input.releaseHistory}
      branchViewModes={input.branchViewModes}
      expandedRepositoryFullNames={input.expandedRepositoryFullNames}
      onEditBranchView={input.onEditBranchView}
    />,
  );
}

/** 既定では畳まれているため、中身を見るテストは先に開く */
function openRepository() {
  fireEvent.click(screen.getByText(REPO_SHORT));
}

/**
 * 中身が開いた状態にする。自動展開は無くなった（#1932）ので通常は`openRepository`と同じだが、
 * 開閉の既定が変わっても呼び出し側のテストが壊れないようにこの形で残す。
 */
function ensureRepositoryOpen() {
  const row = screen.getByText(REPO_SHORT).closest("button");
  if (row?.getAttribute("aria-expanded") !== "true") openRepository();
}

/** 「過去のリリース」アコーディオン（#4721）。閉じている間も中身はDOMに残る */
function releasedAccordion() {
  return screen.getByTestId("released-versions").querySelector("details") as HTMLDetailsElement;
}

function branchStatus(overrides: Partial<RepositoryBranchStatus> = {}): RepositoryBranchStatus {
  return {
    repositoryFullName: REPO,
    checkedBranches: ["main", "develop"],
    existingBranches: ["main", "develop"],
    developVsMain: null,
    hasReleaseWorkflow: false,
    hasDeployWorkflow: false,
    ...overrides,
  };
}

/** 6チェックの表示が読むリリース候補の取得（GET）を除いた、マージ要求の呼び出し */
function mergeCalls(fetchMock: { mock: { calls: unknown[][] } }) {
  return fetchMock.mock.calls.filter(([url]) => !String(url).includes("/api/repositories/release/candidates"));
}

describe("BranchFlowView", () => {
  afterEach(() => {
    cleanup();
    // リリース起動の二度押し防止は起動時刻をlocalStorageへ置く（#1548）。
    // 消さないと後続のテストが「リリース起動中…」の状態から始まる。
    window.localStorage.clear();
    vi.restoreAllMocks();
    publishFlowMock.hidesLegacy = false;
    publishFlowMock.view = null;
  });

  describe("新方式の公開画面のアコーディオン（#5925・#6160）", () => {
    function summaryOf(testId: string) {
      return screen.getByTestId(testId).querySelector("summary") as HTMLElement;
    }
    /** 公開画面の中身は新方式の取得結果を持たないモックなので、下のアコーディオンだけを見る */
    function renderSections(input: Parameters<typeof renderFlow>[0]) {
      publishFlowMock.hidesLegacy = true;
      renderFlow(input);
      ensureRepositoryOpen();
    }

    it("閉じたまま作業中と未マージPRの件数が見える", () => {
      renderSections({
        pullRequests: [makePullRequest({ number: 1461, headRef: "issue-1454" })],
        branchStatuses: [branchStatus({ checkedBranches: ["issue-1454"], existingBranches: ["issue-1454"] })],
      });
      expect(summaryOf("publish-working-prs").closest("details")?.open).toBe(false);
      expect(summaryOf("publish-working-prs").textContent).toContain("作業中 1件");
      expect(summaryOf("publish-working-prs").textContent).toContain("未マージPR 1件");
      expect(summaryOf("publish-live-version").textContent).toContain("公開中のバージョン");
      expect(summaryOf("released-versions").textContent).toContain("過去のバージョン");
      expect(screen.queryByTestId("publish-waiting-prs")).toBeNull();
    });

    it("公開作業中にdevelopへ入ったPRは「公開待ちのPR」に出す", () => {
      publishFlowMock.view = {
        publication: {
          status: "running",
          step: "check",
          kind: "release",
          startedAt: "2026-08-10T00:00:00Z",
          contents: { pullRequests: [], issues: [] },
          systemPullRequests: [],
          droppedPullRequests: [],
          merged: false,
          version: null,
          rollbackTag: null,
          fix: { rounds: 0, maxRounds: 2, costUsd: 0, costLimitUsd: 30 },
          tasks: [],
          checks: [],
          events: [],
          stepTimes: {},
          mac: null,
          question: null,
        } as unknown as PublicationView,
      };
      renderSections({
        pullRequests: [
          makePullRequest({ number: 1461, title: "開始後の変更", state: "closed", merged: true, mergedAt: "2026-08-11T00:00:00Z" }),
        ],
        branchStatuses: [
          branchStatus({
            developVsMain: { aheadBy: 1, behindBy: 0, sameContent: false, units: { mergeCount: 1, directCount: 0, versionBumpCount: 0, mergedHeadRefs: ["issue-1461"] } },
          }),
        ],
      });
      expect(summaryOf("publish-waiting-prs").textContent).toContain("1件");
      expect(within(screen.getByTestId("publish-waiting-prs")).getByText("開始後の変更")).toBeTruthy();
    });

    it("揃うまでは件数を出さない", () => {
      renderSections({
        pullRequests: [makePullRequest({ number: 1461, headRef: "issue-1454" })],
        branchStatuses: [branchStatus()],
        mergedPullRequestsLoaded: false,
      });
      expect(summaryOf("publish-working-prs").textContent).toContain("読み込み中");
      expect(summaryOf("publish-working-prs").textContent).not.toContain("件");
    });

    it("取得できないときは0件と言わない", () => {
      renderSections({ error: "取得に失敗しました", mergedPullRequestsLoaded: false });
      expect(summaryOf("publish-working-prs").textContent).toContain("取得できませんでした");
    });
  });

  describe("畳む・開く", () => {
    it("画面の見出しは「ブランチ」（#1586）", () => {
      renderFlow({});
      expect(screen.getByRole("heading", { name: "公開" })).toBeTruthy();
    });

    it("既定ではリポジトリを1行に畳み、中身は出さない", () => {
      renderFlow({
        pullRequests: [makePullRequest({ number: 1461, headRef: "issue-1454" })],
        branchStatuses: [
          branchStatus({
            checkedBranches: ["issue-1454"],
            existingBranches: ["issue-1454"],
          }),
        ],
      });

      expect(screen.getByText(REPO_SHORT)).toBeTruthy();
      // 件数はアイコンと数字だけで出し、言葉は読み上げ・ツールチップに持たせる（#1886）
      expect(screen.getByLabelText("進行中 1件")).toBeTruthy();
      expect(screen.queryByText("進行中1")).toBeNull();
      expect(screen.queryByText("issue-1454")).toBeNull();
    });

    it("クリックで開き、もう一度クリックで閉じる", () => {
      renderFlow({
        pullRequests: [makePullRequest({ number: 1461, headRef: "issue-1454" })],
        branchStatuses: [
          branchStatus({ checkedBranches: ["issue-1454"], existingBranches: ["issue-1454"] }),
        ],
      });

      openRepository();
      expect(screen.getByText("issue-1454")).toBeTruthy();
      openRepository();
      expect(screen.queryByText("issue-1454")).toBeNull();
    });

    it("通常PRのCI失敗は畳んだ行にもヘッダーの件数にも出さない（#1932・#4540）", () => {
      renderFlow({
        pullRequests: [
          makePullRequest({ number: 1461, headRef: "issue-1454", ciState: "failure" }),
        ],
        branchStatuses: [
          branchStatus({ checkedBranches: ["issue-1454"], existingBranches: ["issue-1454"] }),
        ],
      });

      // 通常PRの状態は本番リリース工程ではないので、バッジも件数も出さない（#4540）
      expect(screen.queryByText("CI失敗")).toBeNull();
      expect(screen.queryByText(/手が要るもの/)).toBeNull();
      expect(screen.queryByText("issue-1454")).toBeNull();

      // 開いても個別PRの結果バッジは並べず、番号・タイトルのリンクだけが残る
      openRepository();
      expect(screen.getByText("issue-1454")).toBeTruthy();
      expect(screen.queryByText("CI失敗")).toBeNull();
      expect(screen.getByText(/#1461/)).toBeTruthy();
    });

    it("通常PRのユーザーのマージ待ちは畳んだ行にもヘッダーの件数にも出さない（#2172・#4540）", () => {
      renderFlow({
        pullRequests: [
          makePullRequest({
            number: 1461,
            headRef: "issue-1454",
            linkedIssueCheckUser: true,
            linkedIssueCheckReason: "merge",
          }),
        ],
        branchStatuses: [
          branchStatus({ checkedBranches: ["issue-1454"], existingBranches: ["issue-1454"] }),
        ],
      });

      // 畳んだ行にピルは出さない（#2172）。文言が長く、スマホ幅で行が2段に折り返していた
      expect(screen.queryByText("ユーザーのマージが必要")).toBeNull();
      expect(screen.queryByText(/手が要るもの/)).toBeNull();
      expect(screen.queryByText("issue-1454")).toBeNull();

      // 開けばマージの導線は従来どおり出る（#1469・#1756）
      openRepository();
      expect(screen.getByText("issue-1454")).toBeTruthy();
      expect(screen.getByText("ユーザーのマージが必要です")).toBeTruthy();
    });

    it("動きの無いリポジトリも1行で並べる", () => {
      renderFlow({ branchStatuses: [branchStatus()] });
      expect(screen.getByText(REPO_SHORT)).toBeTruthy();
      expect(screen.getByText("動きなし")).toBeTruthy();
    });

    it("ブランチ状況を取得できなかったことはサマリー行に出す", () => {
      renderFlow({ failedRepositories: [REPO] });
      expect(screen.getByText("ブランチ状況を取得できず")).toBeTruthy();
    });

    it("ヘッダーのボタンは「表示リポジトリを編集」と「更新」だけ（#5452）", () => {
      const onEditBranchView = vi.fn();
      renderFlow({ onEditBranchView });

      for (const removed of [/すべて開く/, /クローズも表示/, /一時表示/, /まとめてリリース/]) {
        expect(screen.queryByText(removed)).toBeNull();
      }
      fireEvent.click(screen.getByRole("button", { name: "表示リポジトリを編集" }));
      expect(onEditBranchView).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "再読み込み" })).toBeTruthy();
    });

    it("スマホ向けの短い表示を持ち、読み上げ名は変えない（#5835）", () => {
      renderFlow({ onEditBranchView: vi.fn() });

      const button = screen.getByRole("button", { name: "表示リポジトリを編集" });
      expect(within(button).getByText("表示を編集").className).toContain("md:hidden");
    });

    it("編集の導線を渡していない画面では「表示リポジトリを編集」を出さない", () => {
      renderFlow({});
      expect(screen.queryByRole("button", { name: "表示リポジトリを編集" })).toBeNull();
    });
  });

  /**
   * PCの左右分割（#2157）。
   *
   * 分けるかどうかは画面が占めている幅の実測で決まるが、jsdomはレイアウトを持たず
   * `getBoundingClientRect()`が常に0を返す。**幅を差し替えないテストは従来どおり
   * 折りたたみのまま**で、そこは既存のテストがそのまま押さえている。
   */
  describe("PCの左右分割（#2157）", () => {
    const REPO_B = "guchi-apps/myroom";
    const REPO_B_SHORT = "myroom";
    /** 右ペインの中身にだけ出る文字（左の畳んだ1行には出ない） */
    const REPO_BRANCH = "issue-1454";
    const REPO_B_BRANCH = "issue-5";

    /** 2ペインに分かれる幅があることにする */
    function mockWideLayout(width = 1200) {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        width,
        height: 800,
        top: 0,
        left: 0,
        right: width,
        bottom: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);
    }

    function renderTwoRepositories(
      options: { splitLayout?: boolean; expandedRepositoryFullNames?: string[] } = {},
    ) {
      const flow = buildBranchFlow({
        repositories: [
          { fullName: REPO, private: false },
          { fullName: REPO_B, private: false },
        ],
        pullRequests: [
          makePullRequest({ number: 1461, headRef: REPO_BRANCH }),
          makePullRequest({
            id: `${REPO_B}#7`,
            repositoryFullName: REPO_B,
            number: 7,
            headRef: REPO_B_BRANCH,
          }),
        ],
        issues: [],
        branchStatuses: [
          branchStatus({ checkedBranches: [REPO_BRANCH], existingBranches: [REPO_BRANCH] }),
          branchStatus({
            repositoryFullName: REPO_B,
            checkedBranches: [REPO_B_BRANCH],
            existingBranches: [REPO_B_BRANCH],
          }),
        ],
      });

      return render(
        <BranchFlowView
          flow={flow}
          fetchedAt="2026-08-15T10:30:00Z"
          isLoading={false}
          error={null}
          failedRepositories={[]}
          mergedPullRequestsLoaded
          expandedRepositoryFullNames={options.expandedRepositoryFullNames}
          onRefresh={vi.fn()}
          splitLayout={options.splitLayout ?? true}
        />,
      );
    }

    /** その文字が、畳んだ1行と同じ`<section>`（＝行の下）に出ているか */
    function isInsideRow(rowLabel: string, text: string) {
      const section = screen.getByText(rowLabel).closest("section");
      return section !== null && section.contains(screen.getByText(text));
    }

    it("行をクリックすると、行の下ではなく右ペインに流れ図を出す", () => {
      mockWideLayout();
      renderTwoRepositories();

      fireEvent.click(screen.getByText(REPO_SHORT));

      expect(screen.getByText(REPO_BRANCH)).toBeTruthy();
      expect(isInsideRow(REPO_SHORT, REPO_BRANCH)).toBe(false);
      // 右ペインの見出しは`owner/`まで出す（左の行では落としているため）
      expect(screen.getByRole("heading", { level: 2, name: REPO })).toBeTruthy();
    });

    it("別のリポジトリを選ぶと右ペインが差し替わる（同時に出せるのは1件）", () => {
      mockWideLayout();
      renderTwoRepositories();

      fireEvent.click(screen.getByText(REPO_SHORT));
      expect(screen.getByText(REPO_BRANCH)).toBeTruthy();

      fireEvent.click(screen.getByText(REPO_B_SHORT));
      expect(screen.queryByText(REPO_BRANCH)).toBeNull();
      expect(screen.getByText(REPO_B_BRANCH)).toBeTruthy();
      expect(screen.getByRole("heading", { level: 2, name: REPO_B })).toBeTruthy();
    });

    it("何も選んでいないうちは右ペインに選び方を出す", () => {
      mockWideLayout();
      renderTwoRepositories();

      expect(screen.getByText("左の一覧からリポジトリを選ぶと、ここに流れを表示します。")).toBeTruthy();
      expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
    });

    it("分割中は「すべて開く」を出さない（同時に1件しか出せないため）", () => {
      mockWideLayout();
      renderTwoRepositories();

      expect(screen.queryByText("すべて開く")).toBeNull();
    });

    it("幅が足りなければ分割せず、今までどおり行の下に開く", () => {
      renderTwoRepositories();

      fireEvent.click(screen.getByText(REPO_SHORT));

      expect(isInsideRow(REPO_SHORT, REPO_BRANCH)).toBe(true);
      expect(screen.queryByText("すべて開く")).toBeNull();
    });

    it("分割を渡していない画面（スマホ）は、幅が足りても行の下に開く", () => {
      mockWideLayout();
      renderTwoRepositories({ splitLayout: false });

      fireEvent.click(screen.getByText(REPO_SHORT));

      expect(isInsideRow(REPO_SHORT, REPO_BRANCH)).toBe(true);
    });

    it("左メニューで選んだリポジトリの先頭を右へ出す（#1750の「展開」の代わり）", () => {
      mockWideLayout();
      renderTwoRepositories({ expandedRepositoryFullNames: [REPO_B, REPO] });

      expect(screen.getByRole("heading", { level: 2, name: REPO_B })).toBeTruthy();
      expect(screen.getByText(REPO_B_BRANCH)).toBeTruthy();
      // 同時に出せるのは1件なので、ヘッダーも「◯件を展開」とは言わない
      expect(screen.getByText(/絞り込み中の先頭を表示/)).toBeTruthy();
      expect(screen.queryByText(/件を展開/)).toBeNull();
    });

    it("折りたたみのときは今までどおり「◯件を展開」と出す", () => {
      renderTwoRepositories({ expandedRepositoryFullNames: [REPO_B, REPO] });

      expect(screen.getByText(/絞り込み中の2件を展開/)).toBeTruthy();
    });
  });

  describe("流れ図", () => {
    it("Issue・ブランチ・PRを1本のレーンとして並べる", () => {
      renderFlow({
        pullRequests: [
          makePullRequest({ number: 1461, headRef: "issue-1454", linkedIssueNumber: 1454 }),
        ],
        issues: [
          {
            number: 1454,
            title: "複数リポジトリ横断質問",
            repositoryFullName: REPO,
            state: "open",
            projectStatus: "Implementation",
          },
        ],
        branchStatuses: [
          branchStatus({
            checkedBranches: ["issue-1454"],
            existingBranches: ["issue-1454"],
            developVsMain: { aheadBy: 12, behindBy: 0, sameContent: false, units: null },
          }),
        ],
      });

      openRepository();
      expect(screen.getByText("issue-1454")).toBeTruthy();
      expect(screen.getByText("#1461 PRのタイトル")).toBeTruthy();
      expect(screen.getByText(/Issue #1454/)).toBeTruthy();
      expect(screen.getByText("実装中")).toBeTruthy();
      expect(screen.getByText("未リリース 12コミット")).toBeTruthy();
    });

    // #2333。コミット数のままだと「PR 2件ぶん」が5コミットに見えていた
    it("内訳が取れていればマージコミット単位の件数で出す", () => {
      renderFlow({
        branchStatuses: [
          branchStatus({
            developVsMain: {
              aheadBy: 5,
              behindBy: 0,
              sameContent: false,
              units: { mergeCount: 2, directCount: 0, versionBumpCount: 1, mergedHeadRefs: [] },
            },
          }),
        ],
      });

      openRepository();
      expect(screen.getByText("未リリース 2件（+版番号の更新1件）")).toBeTruthy();
    });

    // #2316。リリース直後はバンプPRのマージコミットだけが`develop`に残り、`aheadBy`は1のまま
    it("コミットが残っていても中身の差分が無ければ未リリースの表示を出さない", () => {
      renderFlow({
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 1, behindBy: 24, sameContent: true, units: null } })],
      });

      openRepository();
      expect(screen.queryByText(/未リリース/)).toBeNull();
    });

    it("mainにしか無いコミット数は出さない（リリースのマージコミットで必ず増えるだけのため）", () => {
      renderFlow({
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 0, behindBy: 26, sameContent: false, units: null } })],
      });

      openRepository();
      expect(screen.queryByText(/未取り込み/)).toBeNull();
    });

    it("PRが無いブランチは「PR未作成」として出す", () => {
      renderFlow({
        branchStatuses: [
          branchStatus({
            checkedBranches: ["develop", "issue-1455"],
            existingBranches: ["develop", "issue-1455"],
          }),
        ],
      });

      openRepository();
      expect(screen.getByText("PR未作成")).toBeTruthy();
      expect(screen.getByText("issue-1455")).toBeTruthy();
    });

    it("マージ済みのレーンには状態のピルを出さず、バージョンの束で表す", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1452,
            title: "v3.17.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-10T00:00:00Z",
          }),
          makePullRequest({
            number: 1460,
            headRef: "issue-1456",
            linkedIssueNumber: 1456,
            state: "closed",
            merged: true,
            mergedAt: "2026-08-01T00:00:00Z",
          }),
        ],
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 0, behindBy: 0, sameContent: false, units: null } })],
      });

      openRepository();
      // 次のリリースに乗る分が無いので、いちばん新しい版の束が既定で開いている（#1711）
      expect(screen.getByText("issue-1456")).toBeTruthy();
      // 畳んだ行の現在の版・「次のリリース」の本番稼働中（#4428）・束の見出しに出る
      expect(screen.getAllByText("v3.17.0")).toHaveLength(3);
      expect(screen.getByText("このバージョンに乗った変更 1件")).toBeTruthy();
      // 旧表示のピルはもう出さない
      expect(screen.queryByText("developへマージ済み")).toBeNull();
      expect(screen.queryByText("v3.17.0で本番反映")).toBeNull();
    });

    it("mainへ直接マージされた作業は「mainへマージ済み」の束として既定で出す（#2911）", () => {
      renderFlow({
        pullRequests: [
          makePullRequest({
            number: 228,
            baseRef: "main",
            headRef: "issue-227",
            linkedIssueNumber: 227,
            state: "closed",
            merged: true,
            mergedAt: "2026-09-08T14:13:16Z",
          }),
        ],
        // developはバージョンバンプのマージ1件ぶんだけ先行している＝出すものは無い
        branchStatuses: [
          branchStatus({
            developVsMain: {
              aheadBy: 1,
              behindBy: 16,
              sameContent: false,
              units: {
                mergeCount: 0,
                directCount: 0,
                versionBumpCount: 1,
                mergedHeadRefs: ["release/v4.0.1"],
              },
            },
          }),
        ],
      });

      openRepository();
      expect(screen.getByText("mainへマージ済み")).toBeTruthy();
      // 「すべての版を表示」を押さなくてもレーンが出る
      expect(screen.getByText("issue-227")).toBeTruthy();
      // デプロイまで届いたかは判定していないので「本番反映」とは言わない
      expect(screen.getByText("9/8にマージ")).toBeTruthy();
    });

    it("本番未反映の束は「リリース中」または「本番未反映」として先頭に出す", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1452,
            title: "v3.17.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-01T00:00:00Z",
          }),
          makePullRequest({
            number: 1460,
            headRef: "issue-1456",
            linkedIssueNumber: 1456,
            state: "closed",
            merged: true,
            mergedAt: "2026-08-10T00:00:00Z",
          }),
        ],
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });

      openRepository();
      expect(screen.getByText("本番未反映")).toBeTruthy();
      // リリース候補が無いので、レーンは「developへ反映済み」へ入る（#4787）
      const waiting = screen.getByTestId("release-waiting-prs");
      expect(waiting.textContent).toContain("developへ反映済み");
      expect(waiting.textContent).toContain("issue-1456");
      // 「リリース候補のPR」は候補が無い間も畳めるアコーディオンにし、既定は閉じる。developへ反映済みの後に並ぶ（#4830）
      const candidate = screen.getByText("リリース候補").closest("details");
      expect(candidate?.open).toBe(false);
      expect(waiting.compareDocumentPosition(candidate!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText("状態・操作・検証は上の「次のリリース」にあります")).toBeNull();
      // 「次のリリース」カードには件数の2マスを出さない（#4830）
      expect(screen.queryByText("次のリリースで反映")).toBeNull();
      expect(screen.queryByText("反映待ち/実装中のPR")).toBeNull();
      expect(screen.getByText("mainへ反映済み")).toBeTruthy();
    });

    it.each([
      ["8.119.2", "v8.119.2"],
      [null, "版を確認できません"],
    ])("mainマージ後の本番反映中は、見出しに候補の版を出す（版=%s。#5788）", (version, expected) => {
      renderFlow({
        branchStatuses: [
          branchStatus({
            releaseRc: {
              prNumber: 5781,
              facts: {
                sequence: 102,
                phase: "deploying",
                pendingRevision: null,
                approval: null,
                finalization: { status: "applied", failureReason: null, updatedAt: "2026-08-10T00:00:00Z", version },
                productionStopLabel: null,
                predecessor: null,
                updatedAt: "2026-08-10T00:00:00Z",
              },
            },
          }),
        ],
      });

      openRepository();
      const candidate = screen.getByTestId("next-release-candidate");
      expect(candidate.textContent).toContain(`RC-102${expected}`);
    });

    it("既定は次のリリースの束だけを出し、リリース済みはアコーディオンで開く（#1586）", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 900,
            title: "v3.15.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-01T00:00:00Z",
          }),
          makeReleasePullRequest({
            number: 910,
            title: "v3.16.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-05T00:00:00Z",
          }),
          makeReleasePullRequest({
            number: 920,
            title: "v3.17.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-10T00:00:00Z",
          }),
          makePullRequest({
            number: 800,
            headRef: "issue-800",
            state: "closed",
            merged: true,
            mergedAt: "2026-07-31T00:00:00Z",
          }),
          makePullRequest({
            number: 905,
            headRef: "issue-905",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-03T00:00:00Z",
          }),
          makePullRequest({
            number: 915,
            headRef: "issue-915",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-08T00:00:00Z",
          }),
        ],
        // 次のリリースに乗る分がある状態。無いと、いちばん新しい版の束が既定で開く（#1711）
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });

      openRepository();
      // 本番へ出た版はひとつ前（v3.17.0）も含めてアコーディオンに畳む（閉じている間は中身が開かない）
      expect(releasedAccordion().open).toBe(false);
      expect(screen.getByText("過去のリリース").textContent).not.toMatch(/\d+件/);

      fireEvent.click(screen.getByText("過去のリリース"));
      expect(releasedAccordion().open).toBe(true);
      expect(screen.getByText("過去のリリース").textContent).not.toMatch(/\d+件/);
      // 中は版ごとに畳まず、直前の版だけを出す。「さらに表示」で1版ずつ過去へ続ける（#4830）
      expect(releasedAccordion().querySelector("details")).toBeNull();
      expect(screen.getByText("issue-915")).toBeTruthy();
      expect(screen.queryByText("issue-905")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "さらに表示" }));
      expect(screen.getByText("issue-905")).toBeTruthy();
      expect(screen.queryByText("issue-800")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "さらに表示" }));
      expect(screen.getByText("issue-800")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /さらに表示/ })).toBeNull();
    });

    describe("過去のリリースの取り足し（#4844）", () => {
      const pullRequests = () => [
        makeReleasePullRequest({
          number: 910,
          title: "v3.16.0をmainへリリースする",
          state: "closed",
          merged: true,
          mergedAt: "2026-08-05T00:00:00Z",
        }),
        makeReleasePullRequest({
          number: 920,
          title: "v3.17.0をmainへリリースする",
          state: "closed",
          merged: true,
          mergedAt: "2026-08-10T00:00:00Z",
        }),
        makePullRequest({ number: 905, headRef: "issue-905", state: "closed", merged: true, mergedAt: "2026-08-03T00:00:00Z" }),
        makePullRequest({ number: 915, headRef: "issue-915", state: "closed", merged: true, mergedAt: "2026-08-08T00:00:00Z" }),
        makePullRequest({ number: 930, headRef: "issue-930", state: "closed", merged: true, mergedAt: "2026-08-12T00:00:00Z" }),
      ];
      const branchStatuses = [
        branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } }),
      ];

      it("表示済みの版を出し切るまでは取りに行かず、出し切ったあとの「さらに表示」で取り足す", () => {
        const loadMore = vi.fn();
        renderFlow({
          pullRequests: pullRequests(),
          branchStatuses,
          releaseHistory: {
            statusFor: () => ({ hasMore: true, loading: false, error: null }),
            loadMore,
          },
        });

        openRepository();
        fireEvent.click(screen.getByText("過去のリリース"));
        expect(screen.getByText("issue-915")).toBeTruthy();
        // 取得済みの版が残っている間は、従来どおり画面の中だけで1版進める
        fireEvent.click(screen.getByRole("button", { name: "さらに表示" }));
        expect(screen.getByText("issue-905")).toBeTruthy();
        expect(loadMore).not.toHaveBeenCalled();
        // 出し切ったら、GitHubから取り足す「さらに表示」に替わる
        fireEvent.click(screen.getByRole("button", { name: "さらに表示" }));
        expect(loadMore).toHaveBeenCalledWith(REPO);
        expect(screen.queryByText("ここまでが全履歴です")).toBeNull();
      });

      it("取得中は押せず、取り切ったら「ここまでが全履歴です」を出す", () => {
        const { unmount } = renderFlow({
          pullRequests: pullRequests(),
          branchStatuses,
          releaseHistory: {
            statusFor: () => ({ hasMore: true, loading: true, error: null }),
            loadMore: vi.fn(),
          },
        });
        openRepository();
        fireEvent.click(screen.getByText("過去のリリース"));
        fireEvent.click(screen.getByRole("button", { name: "さらに表示" }));
        expect(screen.getByRole("button", { name: /読み込み中/ }).hasAttribute("disabled")).toBe(true);
        unmount();

        renderFlow({
          pullRequests: pullRequests(),
          branchStatuses,
          releaseHistory: {
            statusFor: () => ({ hasMore: false, loading: false, error: null }),
            loadMore: vi.fn(),
          },
        });
        openRepository();
        fireEvent.click(screen.getByText("過去のリリース"));
        fireEvent.click(screen.getByRole("button", { name: "さらに表示" }));
        expect(screen.queryByRole("button", { name: "さらに表示" })).toBeNull();
        expect(screen.getByText("ここまでが全履歴です")).toBeTruthy();
      });

      it("畳んだ版が無くても、本番へ出た版があれば遡る入口として「過去のリリース」を出す", () => {
        const loadMore = vi.fn();
        renderFlow({
          // 次のリリースに乗る分が無く、いちばん新しい版の束が既定で開いている（#1711）
          pullRequests: pullRequests().filter((pullRequest) => pullRequest.number !== 930 && pullRequest.number !== 910 && pullRequest.number !== 905),
          releaseHistory: {
            statusFor: () => ({ hasMore: true, loading: false, error: null }),
            loadMore,
          },
        });
        openRepository();
        fireEvent.click(screen.getByText("過去のリリース"));
        fireEvent.click(screen.getByRole("button", { name: "さらに表示" }));
        expect(loadMore).toHaveBeenCalledWith(REPO);
      });
    });

    it("次のリリースに乗る分は畳まずに出す（#1586）", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 920,
            title: "v3.17.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-05T00:00:00Z",
          }),
          // v3.17.0より後にdevelopへ入った＝次のリリースに乗る
          makePullRequest({
            number: 930,
            headRef: "issue-930",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-12T00:00:00Z",
          }),
          // v3.17.0で本番へ出た
          makePullRequest({
            number: 905,
            headRef: "issue-905",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-03T00:00:00Z",
          }),
        ],
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });

      ensureRepositoryOpen();
      expect(screen.getByText("本番未反映")).toBeTruthy();
      expect(screen.getByText("issue-930")).toBeTruthy();
      // 本番へ出た版はアコーディオンの中にあり、閉じている
      expect(releasedAccordion().open).toBe(false);
      expect(releasedAccordion().textContent).toContain("issue-905");
      expect(screen.getByText("過去のリリース").textContent).not.toMatch(/\d+件/);
    });

    it("PRと同じ題のIssueはタイトルを繰り返さない", () => {
      renderFlow({
        pullRequests: [
          makePullRequest({
            number: 1461,
            title: "リリースタグの重複を検査する",
            headRef: "issue-1454",
            linkedIssueNumber: 1454,
          }),
        ],
        issues: [
          {
            number: 1454,
            title: "リリースタグの重複を検査する",
            repositoryFullName: REPO,
            state: "open",
            projectStatus: "Implementation",
          },
        ],
        branchStatuses: [
          branchStatus({ checkedBranches: ["issue-1454"], existingBranches: ["issue-1454"] }),
        ],
      });

      openRepository();
      expect(screen.getByText("Issue #1454")).toBeTruthy();
      expect(screen.getByText("（PRと同じ題）")).toBeTruthy();
    });

    it("タイトルを出せない関連Issueは番号だけを1行に並べる", () => {
      renderFlow({
        pullRequests: [
          makePullRequest({
            number: 1461,
            headRef: "issue-1454",
            linkedIssueNumber: 1454,
            linkedIssueNumbers: [1454, 55, 1459],
          }),
        ],
        branchStatuses: [
          branchStatus({ checkedBranches: ["issue-1454"], existingBranches: ["issue-1454"] }),
        ],
      });

      openRepository();
      expect(screen.getByText("関連")).toBeTruthy();
      expect(screen.getByText("#55")).toBeTruthy();
      expect(screen.getByText("#1459")).toBeTruthy();
      expect(screen.queryByText("一覧に無いIssue")).toBeNull();
    });

    /** #2386: 実装中は押した直後の正常な状態なので、警告するのは`developへマージ`から */
    it("ブランチもPRも無いdevelopへマージのIssueを別枠で出す", () => {
      renderFlow({
        issues: [
          {
            number: 1450,
            title: "何も上がっていないIssue",
            repositoryFullName: REPO,
            state: "open",
            projectStatus: "Develop PR",
          },
        ],
        branchStatuses: [branchStatus()],
      });

      openRepository();
      expect(screen.getByText("ブランチもPRも見つからないIssue")).toBeTruthy();
      expect(screen.getByText(/Issue #1450/)).toBeTruthy();
    });

    it("同じIssueでもブランチが違えばレーンを分けて出す", () => {
      renderFlow({
        pullRequests: [
          makePullRequest({ number: 10, headRef: "issue-1455", linkedIssueNumber: 1455 }),
          makePullRequest({
            number: 11,
            headRef: "fix/1455-followup",
            kind: "other",
            linkedIssueNumber: 1455,
          }),
        ],
        issues: [
          {
            number: 1455,
            title: "可視化する",
            repositoryFullName: REPO,
            state: "open",
            projectStatus: "Implementation",
          },
        ],
        branchStatuses: [
          branchStatus({ checkedBranches: ["issue-1455"], existingBranches: ["issue-1455"] }),
        ],
      });

      openRepository();
      expect(screen.getByText("issue-1455")).toBeTruthy();
      expect(screen.getByText("fix/1455-followup")).toBeTruthy();
      expect(screen.getAllByText(/Issue #1455/)).toHaveLength(2);
    });

    it("表示できるリポジトリが無いときは空状態を出す", () => {
      const flow = buildBranchFlow({
        repositories: [],
        pullRequests: [],
        issues: [],
        branchStatuses: [],
      });
      render(
        <BranchFlowView
          flow={flow}
          fetchedAt={null}
          isLoading={false}
          error={null}
          failedRepositories={[]}
          mergedPullRequestsLoaded
          onRefresh={vi.fn()}
        />,
      );
      expect(screen.getByText("表示できるリポジトリがありません。")).toBeTruthy();
    });
  });

  describe("手作業Issue", () => {
    const manualStepIssue: BranchFlowIssueSource = {
      number: 184,
      title: "[手作業] VPS: リダイレクトを外す",
      repositoryFullName: REPO,
      state: "open",
      projectStatus: "Ready",
      labels: ["71.manual-step"],
      body: "## 関連\n\n- 起点Issue #1454",
    };

    it("起点Issueのレーンにぶら下げる", () => {
      renderFlow({
        pullRequests: [
          makePullRequest({ number: 1461, headRef: "issue-1454", linkedIssueNumber: 1454 }),
        ],
        issues: [
          {
            number: 1454,
            title: "リダイレクトの整理",
            repositoryFullName: REPO,
            state: "open",
            projectStatus: "Implementation",
          },
          manualStepIssue,
        ],
        branchStatuses: [
          branchStatus({ checkedBranches: ["issue-1454"], existingBranches: ["issue-1454"] }),
        ],
      });

      openRepository();
      expect(screen.getByText(/手作業 #184/)).toBeTruthy();
      expect(screen.getByText("未完了")).toBeTruthy();
    });

    it("完了した手作業は薄く出す", () => {
      renderFlow({
        pullRequests: [
          makePullRequest({ number: 1461, headRef: "issue-1454", linkedIssueNumber: 1454 }),
        ],
        issues: [{ ...manualStepIssue, state: "closed" }],
        branchStatuses: [
          branchStatus({ checkedBranches: ["issue-1454"], existingBranches: ["issue-1454"] }),
        ],
      });

      openRepository();
      expect(screen.getByText("完了")).toBeTruthy();
    });

    /**
     * 本番へ出た版のレーンに手作業がぶら下がっている状況（#1586）。
     * 束そのものは畳むが、未完了の手作業だけは別枠で出す。
     */
    function renderReleasedLaneWithManualStep(manualStepState: "open" | "closed") {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 920,
            title: "v3.17.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-10T00:00:00Z",
          }),
          makePullRequest({
            number: 1461,
            headRef: "issue-1454",
            linkedIssueNumber: 1454,
            state: "closed",
            merged: true,
            mergedAt: "2026-08-05T00:00:00Z",
          }),
        ],
        issues: [{ ...manualStepIssue, state: manualStepState }],
        // 次のリリースに乗る分（未リリースのコミット）がある＝v3.17.0の束は畳まれる。
        // 無いと、いちばん新しい版の束が既定で開く（#1711）
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });
    }

    it("畳んだリリース済みの束に残る未完了の手作業は別枠で出す（#1586）", () => {
      renderReleasedLaneWithManualStep("open");

      openRepository();
      // 束もレーンもアコーディオンに畳まれている
      expect(releasedAccordion().open).toBe(false);
      // 手作業だけは別枠に出て、由来のブランチ名が添う
      expect(screen.getByText("リリース済みの変更に残っている手作業")).toBeTruthy();
      expect(screen.getAllByText(/手作業 #184/).length).toBeGreaterThan(0);
      expect(screen.getByText("起点")).toBeTruthy();
      // 畳んだ行にも件数を出す（アイコン＋数字なので読み上げの語で引く。#2243）
      const count = screen.getByLabelText("手作業 1件");
      expect(count.textContent).toBe("1");
      expect(count.className).toContain("text-amber-600");
    });

    it("完了した手作業は畳んだ束と一緒に隠す（#1586）", () => {
      renderReleasedLaneWithManualStep("closed");

      openRepository();
      expect(screen.queryByText("リリース済みの変更に残っている手作業")).toBeNull();
      expect(screen.queryByLabelText("手作業 1件")).toBeNull();
    });

    it("束を開いたら別枠は出さず、レーンにぶら下げる（#1586）", async () => {
      renderReleasedLaneWithManualStep("open");

      openRepository();
      fireEvent.click(screen.getByText("過去のリリース"));
      await waitFor(() => expect(screen.queryByText("リリース済みの変更に残っている手作業")).toBeNull());
      expect(screen.getByText("issue-1454")).toBeTruthy();
      // 手作業のリンクに加え、リリース済みでも機能全体は未完了の注記にも出る（#4748）
      expect(screen.getAllByText(/手作業 #184/)).toHaveLength(2);
      expect(screen.getByTestId("lane-feature-incomplete").textContent).toContain("機能全体は未完了です");
      expect(screen.getByText("リリース後")).toBeTruthy();
    });
  });

  describe("本番デプロイ起動ボタン（#2020）", () => {
    const deployable = branchStatus({
      developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null },
      hasDeployWorkflow: true,
    });

    it("deploy.ymlを持つリポジトリを開くと出す", () => {
      renderFlow({ branchStatuses: [deployable] });
      openRepository();
      expect(screen.getByText("本番へ再デプロイ")).toBeTruthy();
    });

    it("deploy.ymlが無ければ出さない", () => {
      renderFlow({
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });
      openRepository();
      expect(screen.queryByText("本番へ再デプロイ")).toBeNull();
    });

    it("押すと本番へ出るものを確認ダイアログに出す", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1452,
            title: "v3.17.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-01T00:00:00Z",
          }),
        ],
        branchStatuses: [deployable],
      });
      openRepository();
      fireEvent.click(screen.getByText("本番へ再デプロイ"));

      expect(screen.getByText("mainを本番へ出し直しますか？")).toBeTruthy();
      // **developの差分は出ない**ことを、リリースと取り違えないよう明示する
      expect(screen.getByText("3コミットぶんは出ません")).toBeTruthy();
      // いま本番に出ている版を添える（押す前に「同じものが出る」と分かるようにする）
      expect(screen.getByText("いまの本番")).toBeTruthy();
    });
  });

  describe("リリース起動ボタン", () => {
    const unreleased = branchStatus({
      developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null },
      hasReleaseWorkflow: true,
    });

    it("未リリースの変更があり、リリース用workflowを持つときだけ出す", async () => {
      mockFetchWithMode("candidate", new Response(JSON.stringify({ ok: true }), { status: 200 }));
      renderFlow({ branchStatuses: [unreleased] });
      openRepository();
      expect(await screen.findByText("本番公開を開始")).toBeTruthy();
    });

    // #2711。押せない状態でもボタンは残し、理由を添える（消すと「次のリリース（本番未反映）」
    // の束から本番へ出す手段が画面のどこにも無くなる）
    it("リリース用workflowが無ければ、無効のボタンと理由を出す（#1538・#2711）", () => {
      renderFlow({
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });
      openRepository();
      expect(screen.getByText("リリースする").closest("button")?.disabled).toBe(true);
      expect(screen.getByText("リリース用ワークフローがありません")).toBeTruthy();
    });

    // #2711のスクリーンショットの状態。レーンの束はPR一覧だけからも組み立てられるため、
    // ブランチ状況が取れていなくても「次のリリース（本番未反映）」は出る
    it("ブランチ状況を取得できていなければ、無効のボタンと理由を出す（#2711）", () => {
      renderFlow({
        pullRequests: [
          makePullRequest({
            number: 2700,
            headRef: "issue-2700",
            linkedIssueNumber: 2700,
            state: "closed",
            merged: true,
            mergedAt: "2026-08-20T00:00:00Z",
          }),
          makeReleasePullRequest({
            number: 1452,
            title: "v3.17.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-01T00:00:00Z",
          }),
        ],
        branchStatuses: [],
      });
      openRepository();
      expect(screen.getByText("本番未反映")).toBeTruthy();
      expect(screen.getByText("リリースする").closest("button")?.disabled).toBe(true);
      expect(screen.getByText("ブランチ状況を取得できず")).toBeTruthy();
    });

    it("未リリースの変更が無ければ出さない", () => {
      renderFlow({
        branchStatuses: [
          branchStatus({ developVsMain: { aheadBy: 0, behindBy: 0, sameContent: false, units: null }, hasReleaseWorkflow: true }),
        ],
      });
      openRepository();
      expect(screen.queryByText("リリースする")).toBeNull();
    });

    it("リリースPRが動いている間は出さない", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 183,
            title: "v3.8.6をmainへリリースする",
            state: "open",
          }),
        ],
        branchStatuses: [unreleased],
      });
      openRepository();
      expect(screen.queryByText("リリースする")).toBeNull();
      // CIが終わっているリリースPRなので、表示は人のマージ待ちになる（#2038）
      expect(screen.getAllByText("mainへマージ待ち").length).toBeGreaterThan(0);
    });

    it("押すと今回反映する内容をPR単位で確認ダイアログに出す（#4201）", async () => {
      mockFetchWithMode("candidate", 
        new Response(
          JSON.stringify({
            pullRequests: [
              {
                number: 1460,
                title: "本番へ出したい変更",
                issueNumber: 1456,
                isVersionBump: false,
                review: {
                  reviewKind: "needs-check",
                  reviewLabel: "要確認",
                  riskKind: "hit",
                  riskLabel: "該当あり",
                  riskReasons: ["認証・認可に関わる変更"],
                  confirmLabel: null,
                  reviewedSha: null,
                },
                prHeadSha: "def5678",
                reviewUnavailable: false,
              },
              {
                number: 1461,
                title: "本文を取れなかった変更",
                issueNumber: null,
                isVersionBump: false,
                review: null,
                prHeadSha: null,
                reviewUnavailable: true,
              },
            ],
            unknownCommits: [],
            source: "develop",
            headSha: "abc1234",
            truncated: false,
          }),
          { status: 200 },
        ),
      );
      renderFlow({ branchStatuses: [unreleased] });

      openRepository();
      fireEvent.click(await screen.findByText("本番公開を開始"));

      expect(screen.getByText("本番公開を開始しますか？")).toBeTruthy();
      expect(await screen.findByText("#1460 本番へ出したい変更")).toBeTruthy();
      expect(screen.getByText(/今回反映する内容/)).toBeTruthy();
      // 一覧は1PR1行に絞る（#5163）。関連Issue・機械的リスクの理由は出さない
      expect(screen.queryByText("関連Issue #1456")).toBeNull();
      // PRごとのレビュー判定（#4245）。取得できなかったPRは「記録なし」と区別して出す
      expect(screen.getAllByText("要確認").length).toBeGreaterThan(0);
      expect(screen.queryByText("・認証・認可に関わる変更")).toBeNull();
      expect(screen.getByText("取得不可")).toBeTruthy();
    });

    it("反映内容の取得に失敗したときは0件とせず失敗を出す（#4201）", async () => {
      mockFetchWithMode("candidate", 
        new Response(JSON.stringify({ error: "github_api_error", message: "boom" }), { status: 502 }),
      );
      renderFlow({ branchStatuses: [unreleased] });

      openRepository();
      fireEvent.click(await screen.findByText("本番公開を開始"));

      expect(await screen.findByText(/今回反映する内容を取得できませんでした/)).toBeTruthy();
      expect(screen.queryByText(/未反映のPRはありません/)).toBeNull();
    });

    it("新方式に未対応のrepoは旧方式へ落とさず、押せずに更新手順を出す（#4623）", async () => {
      const spy = mockFetchWithMode("legacy", new Response(JSON.stringify({ ok: true }), { status: 200 }));
      renderFlow({ branchStatuses: [unreleased] });
      openRepository();

      const button = (await screen.findByText("本番公開を開始")).closest("button");
      await waitFor(() => expect(screen.getByText("未対応")).toBeTruthy());
      expect(button?.disabled).toBe(true);
      expect(spy.mock.calls.some(([url]) => String(url) === "/api/repositories/release")).toBe(false);
    });

    it("起動に成功したら、バンプPRが現れるまで押せないままにする（#1548）", async () => {
      mockFetchWithMode("candidate", 
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );

      renderFlow({ branchStatuses: [unreleased] });
      openRepository();
      fireEvent.click(await screen.findByText("本番公開を開始"));
      fireEvent.click(screen.getByText("本番公開を開始する"));

      await screen.findByText("リリース起動中…");
      expect(screen.queryByText("本番公開を開始")).toBeNull();
    });

    it("起動に成功しても完了のポップアップは出さない（#1590）", async () => {
      mockFetchWithMode("candidate", 
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );

      renderFlow({ branchStatuses: [unreleased] });
      openRepository();
      fireEvent.click(await screen.findByText("本番公開を開始"));
      fireEvent.click(screen.getByText("本番公開を開始する"));

      // 確認ダイアログは閉じ、「リリースを起動しました」のダイアログは現れない
      await screen.findByText("リリース起動中…");
      expect(screen.queryByText("リリースを起動しました")).toBeNull();
      expect(screen.queryByText("本番公開を開始しますか？")).toBeNull();
    });

    describe("畳んだ1行の「リリース起動中」（#1955）", () => {
      async function trigger() {
        mockFetchWithMode("candidate", 
          new Response(JSON.stringify({ ok: true }), { status: 200 }),
        );
        fireEvent.click(await screen.findByText("本番公開を開始"));
        fireEvent.click(screen.getByText("本番公開を開始する"));
        await screen.findByText("リリース起動中…");
      }

      it("起動すると、行を畳んでも「リリース起動中」が残る", async () => {
        mockFetchWithMode("candidate", new Response(JSON.stringify({ ok: true }), { status: 200 }));
        renderFlow({ branchStatuses: [unreleased] });
        openRepository();
        await trigger();

        expect(screen.getByText("リリース起動中")).toBeTruthy();

        // 畳んでも、押したことと進んでいることが行から分かる（開いた中身のボタンは消える）
        fireEvent.click(screen.getByText(REPO_SHORT));
        expect(screen.getByText("リリース起動中")).toBeTruthy();
        expect(screen.queryByText("リリース起動中…")).toBeNull();
      });

      it("起動中も「未リリース ◯コミット」を出し続ける（#4897）", async () => {
        mockFetchWithMode("candidate", new Response(JSON.stringify({ ok: true }), { status: 200 }));
        renderFlow({ branchStatuses: [unreleased] });
        openRepository();
        expect(screen.getAllByLabelText("未リリース 3コミット").length).toBeGreaterThan(0);

        await trigger();
        expect(screen.getAllByLabelText("未リリース 3コミット").length).toBeGreaterThan(0);
      });

      it("押していなければ出さない", () => {
        renderFlow({ branchStatuses: [unreleased] });
        expect(screen.queryByText("リリース起動中")).toBeNull();
      });

      it("バンプPRが現れたら工程バッジへ引き継ぐ", () => {
        // 起動の記録は端末に残ったまま、バンプPRが画面に現れた状態
        window.localStorage.setItem(
          `issue-deck:release-triggered-at:${REPO}`,
          JSON.stringify(new Date().toISOString()),
        );
        renderFlow({
          pullRequests: [
            makePullRequest({
              number: 1547,
              title: "v3.21.0をリリースする",
              headRef: "release/v3.21.0",
              kind: "version-bump",
              state: "open",
              ciState: "pending",
              ciChecks: RUNNING_CI_CHECKS,
            }),
          ],
          branchStatuses: [unreleased],
        });

        expect(screen.getByText("版番号の更新のCI実行中")).toBeTruthy();
        expect(screen.queryByText("リリース起動中")).toBeNull();
      });
    });
  });

  describe("mainへのマージ（#1548）", () => {
    const unreleased = branchStatus({
      developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null },
      hasReleaseWorkflow: true,
    });

    it("openなリリースPRにはマージボタンを出す", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1550,
            title: "v3.22.0をmainへリリースする",
            state: "open",
          }),
        ],
        branchStatuses: [unreleased],
      });

      ensureRepositoryOpen();
      // 主操作は「次のリリース」カードへ集約する（#4428）
      expect(screen.getByText("本番公開へ進む")).toBeTruthy();
    });

    it("openなリリースPRがあっても、畳んだ行に本番反映待ちの件数を出す（#4897・#5489）", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1550,
            title: "v3.22.0をmainへリリースする",
            state: "open",
          }),
        ],
        branchStatuses: [unreleased],
      });

      // 候補ができているときは「本番候補に入っている」件数として出す（#5489）
      expect(screen.getAllByLabelText("本番候補に入っている 3件").length).toBeGreaterThan(0);
    });

    it("押すと本番デプロイが走る旨の確認を挟む", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1550,
            title: "v3.22.0をmainへリリースする",
            state: "open",
          }),
        ],
        branchStatuses: [unreleased],
      });

      ensureRepositoryOpen();
      fireEvent.click(screen.getByText("本番公開へ進む"));

      expect(screen.getByText("このPRをマージしますか？")).toBeTruthy();
      expect(
        screen.getByText("マージすると本番デプロイが走ります。"),
      ).toBeTruthy();
    });

    it("マージ済みのリリースPR（過去の束）にはマージボタンを出さない", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1452,
            title: "v3.17.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-01T00:00:00Z",
          }),
          makePullRequest({
            number: 1460,
            headRef: "issue-1456",
            linkedIssueNumber: 1456,
            state: "closed",
            merged: true,
            mergedAt: "2026-07-01T00:00:00Z",
          }),
        ],
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 0, behindBy: 0, sameContent: false, units: null } })],
      });

      ensureRepositoryOpen();
      expect(screen.queryByText("マージする")).toBeNull();
    });
  });

  describe("作業ブランチのPRのマージ（#1756）", () => {
    /** ユーザーがマージするしかないdevelop向けPR（`00.check-user` + `01.check-merge`） */
    function userMergePullRequest(overrides: Partial<PullRequestSummary> = {}) {
      return makePullRequest({
        number: 91,
        headRef: "issue-88",
        linkedIssueNumber: 88,
        linkedIssueCheckUser: true,
        linkedIssueCheckReason: "merge",
        ...overrides,
      });
    }

    it("ユーザーのマージが必要なPRにはボタンと理由のバッジを出す", () => {
      renderFlow({ pullRequests: [userMergePullRequest()] });

      ensureRepositoryOpen();
      expect(screen.getByText("ユーザーのマージが必要です")).toBeTruthy();
      expect(screen.getByText("マージする")).toBeTruthy();
    });

    it("自動でマージされるPRには出さない（押す必要が無いものを押させない）", () => {
      renderFlow({
        pullRequests: [
          userMergePullRequest({ linkedIssueCheckUser: false, linkedIssueCheckReason: null }),
        ],
      });

      ensureRepositoryOpen();
      expect(screen.queryByText("ユーザーのマージが必要です")).toBeNull();
      expect(screen.queryByText("マージする")).toBeNull();
    });

    it("Auto-merge有効なPRには出さない（待てば入る）", () => {
      renderFlow({ pullRequests: [userMergePullRequest({ autoMergeEnabled: true })] });

      ensureRepositoryOpen();
      expect(screen.queryByText("マージする")).toBeNull();
    });

    it("コンフリクトしているPRにはボタンを出さない（バッジは出す）", () => {
      renderFlow({ pullRequests: [userMergePullRequest({ mergeable: false })] });

      ensureRepositoryOpen();
      expect(screen.getByText("ユーザーのマージが必要です")).toBeTruthy();
      expect(screen.queryByText("マージする")).toBeNull();
    });

    it("CI実行中のPRにはボタンを出さない（バッジは出す）", () => {
      renderFlow({ pullRequests: [userMergePullRequest({ ciState: "pending" })] });

      ensureRepositoryOpen();
      // 実行中は確認待ちの色にせず、文言も「チェック後に」と言う（#6398）
      expect(screen.getByText("チェック後にユーザーのマージが必要です")).toBeTruthy();
      expect(screen.queryByText("マージする")).toBeNull();
    });

    it("CIが通っていればダイアログを挟まずマージし、onMergedへ対象のPRを渡す", async () => {
      // この describe の afterEach が拾えるよう、stubGlobalではなくspyOnで差し替える
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      const onMerged = vi.fn();
      const pullRequest = userMergePullRequest();

      renderFlow({ pullRequests: [pullRequest], onMerged });
      ensureRepositoryOpen();
      fireEvent.click(screen.getByText("マージする"));

      await screen.findByText("マージ済み");
      // 6チェックの表示用の読み取り（リリース候補の取得）は数えない。マージ要求が1回だけであること
      expect(mergeCalls(fetchMock)).toHaveLength(1);
      expect(onMerged).toHaveBeenCalledWith(expect.objectContaining({ id: pullRequest.id }));
    });

    it("マージ後のボタンは無効のまま残し、二度目の要求を飛ばさない", async () => {
      // この describe の afterEach が拾えるよう、stubGlobalではなくspyOnで差し替える
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

      renderFlow({ pullRequests: [userMergePullRequest()], onMerged: vi.fn() });
      ensureRepositoryOpen();
      fireEvent.click(screen.getByText("マージする"));

      const merged = await screen.findByText("マージ済み");
      fireEvent.click(merged);
      expect(mergeCalls(fetchMock)).toHaveLength(1);
    });

    it("マージ済みになったPRからはボタンが消える（親が取得を待たず反映した後）", () => {
      renderFlow({
        pullRequests: [
          userMergePullRequest({
            state: "closed",
            merged: true,
            mergedAt: "2026-08-16T10:00:00Z",
          }),
        ],
      });

      ensureRepositoryOpen();
      expect(screen.queryByText("マージする")).toBeNull();
    });

    it("リリースPRのマージボタンは「次のリリース」の1つだけ（見出し・行と二重に出さない）", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1550,
            title: "v3.22.0をmainへリリースする",
            state: "open",
          }),
        ],
        branchStatuses: [
          branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null }, hasReleaseWorkflow: true }),
        ],
      });

      ensureRepositoryOpen();
      expect(screen.getAllByText("本番公開へ進む")).toHaveLength(1);
      expect(screen.queryByText("マージする")).toBeNull();
    });

    it("RCカード全体を押すと本番PRへ移動し、内側のボタンでは移動しない（#4721）", () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({ number: 1550, title: "v3.22.0をmainへリリースする", state: "open" }),
        ],
        branchStatuses: [
          branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null }, hasReleaseWorkflow: true }),
        ],
      });

      ensureRepositoryOpen();
      fireEvent.click(screen.getByText("本番公開へ進む"));
      expect(open).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId("next-release-candidate"));
      expect(open).toHaveBeenCalledTimes(1);
      expect(String(open.mock.calls[0][0])).toContain("1550");
      open.mockRestore();
    });
  });

  describe("バージョンバンプPRの表示（#1548）", () => {
    function makeBumpPullRequest(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
      return makePullRequest({
        number: 1547,
        title: "v3.21.0をリリースする",
        headRef: "release/v3.21.0",
        kind: "version-bump",
        // 本文に並ぶリリース対象issueを拾ってしまう状態を再現する
        linkedIssueNumber: 1503,
        linkedIssueNumbers: [1503, 1527],
        state: "open",
        autoMergeEnabled: true,
        ciState: "pending",
        ciChecks: RUNNING_CI_CHECKS,
        ...overrides,
      });
    }

    const unreleased = branchStatus({
      developVsMain: { aheadBy: 16, behindBy: 0, sameContent: false, units: null },
      hasReleaseWorkflow: true,
    });

    it("作業レーンではなく束の見出しの中に出し、無関係なIssueを添えない", () => {
      renderFlow({
        pullRequests: [makeBumpPullRequest()],
        issues: [
          {
            number: 1503,
            title: "共有ワークフローの取得に失敗する",
            repositoryFullName: REPO,
            state: "open",
            projectStatus: "Develop",
          },
        ],
        branchStatuses: [unreleased],
      });

      ensureRepositoryOpen();
      // レーンとしてのブランチ名は出さず、幹の1行として版を出す
      expect(screen.queryByText("release/v3.21.0")).toBeNull();
      expect(screen.getByText("版番号の更新 v3.21.0")).toBeTruthy();
      expect(screen.getAllByText("版番号の更新のCI実行中").length).toBeGreaterThan(0);
      expect(screen.getByText(/#1547 v3.21.0をリリースする/)).toBeTruthy();
      // バンプPRが拾っていた無関係なIssueは出さない
      expect(screen.queryByText(/Issue #1503/)).toBeNull();
    });

    it("Auto-mergeが有効な間はマージボタンを出さない（待てば入るため）", () => {
      renderFlow({ pullRequests: [makeBumpPullRequest()], branchStatuses: [unreleased] });

      ensureRepositoryOpen();
      expect(screen.getByText("Auto-merge有効")).toBeTruthy();
      expect(screen.queryByText("マージする")).toBeNull();
    });

    it("Auto-mergeが効かず滞留している場合はマージボタンを出す", () => {
      renderFlow({
        pullRequests: [makeBumpPullRequest({ autoMergeEnabled: false, ciState: "success" })],
        branchStatuses: [unreleased],
      });

      ensureRepositoryOpen();
      // 畳んだ1行・次のリリースの工程と現在地（#5076）・幹のバンプPRの行に出る（#2038）
      expect(screen.getAllByText("developへマージ待ち").length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText("マージする")).toBeTruthy();
    });
  });
  describe("本番デプロイの状態（#1579）", () => {
    const MERGED_AT = "2026-08-15T10:00:00Z";
    const NOW = new Date("2026-08-15T10:01:00Z").getTime();

    const released = [
      makeReleasePullRequest({
        number: 1573,
        title: "v3.22.0をmainへリリースする",
        state: "closed",
        merged: true,
        mergedAt: MERGED_AT,
      }),
      makePullRequest({
        number: 1570,
        headRef: "issue-1524",
        linkedIssueNumber: 1524,
        state: "closed",
        merged: true,
        mergedAt: "2026-08-15T09:00:00Z",
      }),
    ];

    function deployStatuses(
      overrides: Partial<RepositoryDeployStatus["deployRun"] & object> = {},
    ): RepositoryDeployStatus[] {
      return [
        {
          repositoryFullName: REPO,
          deployRun: {
            id: 1,
            status: "completed",
            conclusion: "success",
            htmlUrl: `https://github.com/${REPO}/actions/runs/1`,
            createdAt: "2026-08-15T10:00:30Z",
            // 既定はmainへのpushで走った本番反映（手動の出し直しは`event`で分ける。#2020）
            event: "push",
            // 既定は初回の試行（自動再実行は`runAttempt`で分ける。#2134）
            runAttempt: 1,
            ...overrides,
          },
        },
      ];
    }

    it("デプロイ実行中は「本番へデプロイ中」を出し、まだ本番反映とは書かない", () => {
      renderFlow({
        pullRequests: released,
        branchStatuses: [branchStatus()],
        deployStatuses: deployStatuses({ status: "in_progress", conclusion: null }),
        now: NOW,
      });

      ensureRepositoryOpen();
      // 次のリリースに乗る分が無いので、いちばん新しい版の束が既定で開いている（#1711）
      expect(screen.getByText("本番へデプロイ中")).toBeTruthy();
      expect(screen.getByText("8/15にmainへマージ")).toBeTruthy();
      expect(screen.queryByText("8/15に本番反映")).toBeNull();
      // 畳んだ1行にも出す（開かなくても気づけるように）。工程の本番反映の区切りが引き継ぐ（#4930・#5076）。
      // 旧方式の版なので公開承認・最終検証・稼働確認は対象外で、分母から外す
      expect(screen.getAllByText("本番反映中").length).toBeGreaterThan(0);
      expect(screen.getByLabelText(/^本番公開 3\/4：本番反映中/)).toBeTruthy();
      expect(screen.queryByText("デプロイ中")).toBeNull();
    });

    it("新方式の公開が動いている間は、旧方式の工程を重ねず公開の進捗だけを出す（#5970）", () => {
      publishFlowMock.hidesLegacy = true;
      publishFlowMock.view = { publication: runningPublication() };
      renderFlow({
        pullRequests: released,
        branchStatuses: [branchStatus()],
        deployStatuses: deployStatuses({ status: "in_progress", conclusion: null }),
        now: NOW,
      });

      expect(screen.getByTestId("publish-progress-inline")).toBeTruthy();
      expect(screen.queryByLabelText(/^本番公開 /)).toBeNull();
      expect(screen.getAllByText("本番反映中")).toHaveLength(1);
    });

    it("デプロイ失敗は実行ログへのリンク付きで出し、隣に内訳の開閉を置く（#2777）", () => {
      renderFlow({
        pullRequests: released,
        branchStatuses: [branchStatus()],
        deployStatuses: deployStatuses({ conclusion: "failure" }),
        now: NOW,
      });

      ensureRepositoryOpen();
      // 次のリリースに乗る分が無いので、いちばん新しい版の束が既定で開いている（#1711）
      // 畳んだ1行（ボタンなのでリンクにしない）・次のリリースの工程（#5076）と束の見出しに出る
      const badges = screen.getAllByText("デプロイ失敗");
      expect(badges.length).toBeGreaterThanOrEqual(2);
      expect(badges.some((badge) => badge.closest("a") === null)).toBe(true);
      expect(
        badges.map((badge) => badge.closest("a")?.getAttribute("href")),
      ).toContain(`https://github.com/${REPO}/actions/runs/1`);
      // ピルの押下は実行ログのまま。内訳は隣の独立したトリガーで開く（#2777）
      expect(screen.getByRole("button", { name: "実行の内訳を開く" })).toBeTruthy();
      expect(screen.getByText("8/15にmainへマージ")).toBeTruthy();
    });

    it("デプロイ失敗のときは、リポジトリの節にその場で出し直せる帯を出す（#2236）", () => {
      renderFlow({
        pullRequests: released,
        branchStatuses: [branchStatus({ hasDeployWorkflow: true })],
        deployStatuses: deployStatuses({ conclusion: "failure", runAttempt: 2 }),
        now: NOW,
      });

      ensureRepositoryOpen();
      expect(screen.getByText("本番デプロイが失敗しています")).toBeTruthy();
      // 1回やり直したうえでの失敗であることを言う（#2134の自動再実行）
      expect(screen.getByText(/自動で1回やり直しても失敗/)).toBeTruthy();
      // **押す口は1つだけ**（帯を出しているあいだ、凡例の行のボタンは出さない）
      expect(screen.getAllByRole("button", { name: /本番へ再デプロイ/ })).toHaveLength(1);
    });

    it("失敗の帯は、次のリリースが動き出して束が畳まれても消えない（#2236）", () => {
      renderFlow({
        // openなリリースPRがあると`visibleGroups`は未リリースの束だけになり、
        // 落ちた版の束は畳まれる。帯を束に置いていたらここで画面から消えていた。
        pullRequests: [
          ...released,
          makeReleasePullRequest({
            number: 1600,
            title: "v3.23.0をmainへリリースする",
            state: "open",
          }),
        ],
        branchStatuses: [branchStatus({ hasDeployWorkflow: true })],
        deployStatuses: deployStatuses({ conclusion: "failure" }),
        now: NOW,
      });

      ensureRepositoryOpen();
      expect(screen.getByText("本番デプロイが失敗しています")).toBeTruthy();
    });

    it("手動の出し直しが落ちた場合は帯を出さない（その版が本番へ出ていないことを意味しないため）", () => {
      renderFlow({
        pullRequests: released,
        branchStatuses: [branchStatus({ hasDeployWorkflow: true })],
        deployStatuses: deployStatuses({ conclusion: "failure", event: "workflow_dispatch" }),
        now: NOW,
      });

      ensureRepositoryOpen();
      expect(screen.queryByText("本番デプロイが失敗しています")).toBeNull();
      // 帯を出さないぶん、凡例の行のボタンは従来どおり出る
      expect(screen.getAllByRole("button", { name: /本番へ再デプロイ/ })).toHaveLength(1);
    });

    it("デプロイ成功のときだけ「本番反映」と書き、裏付けのバッジを添える", () => {
      renderFlow({
        pullRequests: released,
        branchStatuses: [branchStatus()],
        deployStatuses: deployStatuses(),
        now: NOW,
      });

      ensureRepositoryOpen();
      // 次のリリースに乗る分が無いので、いちばん新しい版の束が既定で開いている（#1711）
      expect(screen.getByText("8/15に本番反映")).toBeTruthy();
      expect(screen.getByText("デプロイ成功")).toBeTruthy();
    });

    // 計画レビューの指摘1（#2020）。出し直しは「その版が本番へ出たか」を表さない
    it("手動の出し直し中でも、すでに出た版の「本番反映」を取り消さない", () => {
      renderFlow({
        pullRequests: released,
        branchStatuses: [branchStatus()],
        deployStatuses: deployStatuses({
          status: "in_progress",
          conclusion: null,
          event: "workflow_dispatch",
          createdAt: "2026-08-15T10:05:00Z",
        }),
        now: NOW,
      });

      ensureRepositoryOpen();
      expect(screen.getByText("8/15に本番反映")).toBeTruthy();
      expect(screen.queryByText("8/15にmainへマージ")).toBeNull();
      // 状態そのものは、リリースの本番反映とは別の言葉で出す
      expect(screen.getByText("本番へ再デプロイ中")).toBeTruthy();
      expect(screen.getByText("再デプロイ中")).toBeTruthy();
    });

    it("手動の出し直しに失敗しても、すでに出た版の「本番反映」を取り消さない", () => {
      renderFlow({
        pullRequests: released,
        branchStatuses: [branchStatus()],
        deployStatuses: deployStatuses({
          conclusion: "failure",
          event: "workflow_dispatch",
          createdAt: "2026-08-15T10:05:00Z",
        }),
        now: NOW,
      });

      ensureRepositoryOpen();
      expect(screen.getByText("8/15に本番反映")).toBeTruthy();
      expect(screen.getAllByText("再デプロイ失敗").length).toBeGreaterThan(0);
      expect(screen.queryByText("デプロイ失敗")).toBeNull();
    });

    // #2134。走っている最中に何も言わないと、人は自分で「本番へ再デプロイ」を押しに行く
    // しかないと読む
    it("自動再実行中は「自動で再デプロイ中」と出す", () => {
      renderFlow({
        pullRequests: released,
        branchStatuses: [branchStatus()],
        deployStatuses: deployStatuses({
          status: "in_progress",
          conclusion: null,
          runAttempt: 2,
        }),
        now: NOW,
      });

      ensureRepositoryOpen();
      expect(screen.getAllByText("自動で再デプロイ中").length).toBeGreaterThan(0);
      expect(screen.queryByText("本番へデプロイ中")).toBeNull();
    });

    // やり直しても駄目だった＝人が見る番になった、と読めるようにする
    it("自動再実行しても失敗したときは、初回の失敗と言葉を分ける", () => {
      renderFlow({
        pullRequests: released,
        branchStatuses: [branchStatus()],
        deployStatuses: deployStatuses({ conclusion: "failure", runAttempt: 2 }),
        now: NOW,
      });

      ensureRepositoryOpen();
      expect(screen.getByText("再デプロイしても失敗")).toBeTruthy();
      expect(screen.queryByText("デプロイ失敗")).toBeNull();
    });

    it("状態が分からないときは従来どおりの表示のまま", () => {
      renderFlow({ pullRequests: released, branchStatuses: [branchStatus()], now: NOW });

      ensureRepositoryOpen();
      // 次のリリースに乗る分が無いので、いちばん新しい版の束が既定で開いている（#1711）
      expect(screen.getByText("8/15に本番反映")).toBeTruthy();
      expect(screen.queryByText("デプロイ成功")).toBeNull();
    });

    it("mainへのマージ待ちは「mainへマージ待ち」と出す", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1600,
            title: "v3.23.0をmainへリリースする",
            state: "open",
            ciState: "success",
          }),
        ],
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });

      ensureRepositoryOpen();
      // 畳んだ1行・次のリリースの工程と現在地（#5076）・束の見出しに出す（#2038）。開かなくても押す番だと分かるようにする
      expect(screen.getAllByText("mainへマージ待ち").length).toBeGreaterThanOrEqual(2);
      // 「リリース中」（待てば進む）とは同時に出さない
      expect(screen.queryByText("リリース中")).toBeNull();
    });

    it("CI実行中はまだマージできないので工程バッジのままにする", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1600,
            title: "v3.23.0をmainへリリースする",
            state: "open",
            ciState: "pending",
            ciChecks: RUNNING_CI_CHECKS,
          }),
        ],
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });

      ensureRepositoryOpen();
      expect(screen.queryByText("mainへマージ待ち")).toBeNull();
      // 畳んだ1行と束の見出しの2か所に出る
      expect(screen.getAllByText("リリース候補のCI実行中").length).toBeGreaterThan(1);
    });

    // 自動で進んでいるのか、人がマージする番なのかを行を開かずに見分けられるようにする（#1931）
    it("CI実行中の工程バッジにはローディングを添える", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1600,
            title: "v3.23.0をmainへリリースする",
            state: "open",
            ciState: "pending",
            ciChecks: RUNNING_CI_CHECKS,
          }),
        ],
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });

      ensureRepositoryOpen();
      // 畳んだ1行の進行バー（#4930）に付く
      const pills = screen.getAllByLabelText(/^本番公開 \d\/\d：リリース候補のCI実行中/);
      expect(pills.length).toBeGreaterThan(0);
      // 「デプロイ中」と同じ回るアイコン。止まったアイコンを添えても状態は伝わらない
      pills.forEach((pill) => expect(pill.querySelector(".animate-spin")).toBeTruthy());
    });

    /**
     * CI通過後にClaudeのレビューが走っている窓（#2326）。判定のcheck-runはCI状態の集約から
     * 外してある（#1799）ため`ciState`は`success`で、CIだけを見ていると琥珀の
     * 「mainへマージ待ち」が出ていた。そのあいだ隣のマージボタンは「判定中」で無効（#1968）で、
     * 押せる操作は無い。
     */
    it("Claudeがレビュー中の間は「mainへマージ待ち」を出さず「マージ判定中」を回す（#2326）", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1600,
            title: "v3.23.0をmainへリリースする",
            state: "open",
            ciState: "success",
            mergeJudgement: {
              state: "pending",
              step: "claude-review",
              runUrl: null,
              aiReview: { state: "pending", runUrl: null },
            },
          }),
        ],
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });

      ensureRepositoryOpen();
      expect(screen.queryByText("mainへマージ待ち")).toBeNull();
      // 畳んだ1行の進行バー（#4930）が、回るアイコン付きの「マージ判定中」に戻る
      const pills = screen.getAllByLabelText(/^本番公開 .*\d\/\d：リリース候補のマージ判定中/);
      expect(pills.length).toBeGreaterThan(0);
      pills.forEach((pill) => expect(pill.querySelector(".animate-spin")).toBeTruthy());
    });

    it("CIが終わっていればローディングは出さない（止まっている状態を回さない）", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1600,
            title: "v3.23.0をmainへリリースする",
            state: "open",
            ciState: "success",
          }),
        ],
        branchStatuses: [branchStatus({ developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null } })],
      });

      ensureRepositoryOpen();
      // CIが終わった時点で「リリース中」ではなくなる（#2038）。止まっている状態を回さない
      expect(screen.queryByLabelText(/^リリース候補の(CI実行中|マージ判定中)/)).toBeNull();
      expect(screen.queryByText("リリース中")).toBeNull();
    });
  });

  /**
   * 本番デプロイの直後（#1711）。進行中の作業もdevelopとmainの差も無いため、
   * この画面に出るものはリリース済みの束しか残らない。
   */
  /**
   * 畳んだ1行とヘッダーの件数で、待てばよいのか自分が押す番なのかを見分ける（#2038）。
   * どちらも行を開かずに読むものなので、開かない状態で確かめる。
   */
  describe("リリース中と押す番の見分け（#2038）", () => {
    const unreleased = branchStatus({
      developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null },
      hasReleaseWorkflow: true,
    });

    function renderRelease(ciState: PullRequestSummary["ciState"]) {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1600,
            title: "v3.23.0をmainへリリースする",
            state: "open",
            ciState,
            ciChecks: ciState === "pending" ? RUNNING_CI_CHECKS : [],
          }),
        ],
        branchStatuses: [unreleased],
      });
    }

    it("CIが終わっていれば、畳んだままでも「mainへマージ待ち」と出す", () => {
      renderRelease("success");

      expect(screen.getByText("mainへマージ待ち")).toBeTruthy();
      expect(screen.queryByText("リリース中")).toBeNull();
      expect(screen.getByText(/手が要るもの1件/)).toBeTruthy();
    });

    it("CI実行中は工程バッジのままで、見出しの件数には数えない（#5664）", () => {
      renderRelease("pending");

      expect(screen.getByText("リリース候補のCI実行中")).toBeTruthy();
      expect(screen.queryByText("mainへマージ待ち")).toBeNull();
      expect(screen.queryByText(/待てば進むもの/)).toBeNull();
      expect(screen.queryByText(/手が要るもの/)).toBeNull();
    });

    // CI通過後の自動マージ可否の判定中も、押せる操作は無い＝人の番ではない（#2326）
    it("Claudeがレビュー中は「マージ判定中」のままで、「手が要るもの」に数えない（#2326）", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1600,
            title: "v3.23.0をmainへリリースする",
            state: "open",
            ciState: "success",
            mergeJudgement: {
              state: "pending",
              step: "claude-review",
              runUrl: null,
              aiReview: { state: "pending", runUrl: null },
            },
          }),
        ],
        branchStatuses: [unreleased],
      });

      expect(screen.getAllByText("リリース候補のマージ判定中").length).toBeGreaterThan(0);
      expect(screen.queryByText("mainへマージ待ち")).toBeNull();
      expect(screen.queryByText(/待てば進むもの/)).toBeNull();
      expect(screen.queryByText(/手が要るもの/)).toBeNull();
    });

    // #554相当（#4390）: CI成功・判定済みでも、全体レビューの実行中はマージ待ちと併記しない
    function renderCandidate(releaseChecks: PullRequestSummary["releaseChecks"]) {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1600,
            title: "v3.23.0をmainへリリースする",
            headRef: "release-main/v3.23.0",
            state: "open",
            ciState: "success",
            releaseChecks,
          }),
        ],
        branchStatuses: [unreleased],
      });
    }

    it("全体レビューの実行中は「全体レビュー中」で、マージ待ちを出さず「手が要るもの」に数えない（#4390）", () => {
      renderCandidate({
        aiReview: "running",
        integration: "not_applicable",
        enforced: false,
        started: { aiReview: true, integration: false, mac: false },
      });

      expect(screen.getByText("全体レビュー中")).toBeTruthy();
      expect(screen.queryByText("mainへマージ待ち")).toBeNull();
      expect(screen.queryByText("リリース中")).toBeNull();
      expect(screen.queryByText(/待てば進むもの/)).toBeNull();
      expect(screen.queryByText(/手が要るもの/)).toBeNull();
    });

    it("全体レビューと統合検証が並行しているとき、両方の工程が回り、汎用の「リリース中」「CI実行中」は出さない（#4602）", () => {
      renderCandidate({
        aiReview: "running",
        integration: "running",
        enforced: true,
        started: { aiReview: true, integration: true, mac: false },
      });

      // 工程（#5076）のRC検証の見出しは先の統合検証、並行する全体レビューは後ろへ添える
      expect(screen.getAllByText("統合検証中").length).toBeGreaterThan(0);
      expect(screen.getByText("＋全体レビュー中")).toBeTruthy();
      expect(screen.queryByText("リリース中")).toBeNull();
      expect(screen.queryByText(/CI実行中/)).toBeNull();
    });

    it("CI実行中の件数チップを出さず、同じ実行を工程バッジだけで表示する（#4602）", () => {
      renderRelease("pending");

      expect(screen.queryByText("CI実行中")).toBeNull();
      expect(screen.getAllByText("リリース候補のCI実行中").length).toBeGreaterThan(0);
    });

    it("根拠が無いCI未完了は回さず、実行中とも言わない（#4602）", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1600,
            title: "v3.23.0をmainへリリースする",
            state: "open",
            ciState: "pending",
            ciChecks: [],
          }),
        ],
        branchStatuses: [unreleased],
      });

      const pill = screen.getAllByText("リリース候補のCI未完了")[0];
      expect(pill.closest("span")?.querySelector(".animate-spin")).toBeNull();
      expect(screen.queryByText(/CI実行中/)).toBeNull();
    });

    it("検証の失敗は理由付きの「検証失敗」で、マージ待ちではなく「手が要るもの」に数える（#4390）", () => {
      renderCandidate({ aiReview: "failed", integration: "passed", enforced: false });

      // 進行バー（#4930）の全体レビューの区切りが赤になり、理由は見出しの補足に入る
      expect(screen.getByText("全体レビューが失敗")).toBeTruthy();
      expect(screen.getByTitle("全体レビューが失敗しています")).toBeTruthy();
      expect(screen.queryByText("mainへマージ待ち")).toBeNull();
      expect(screen.getByText(/手が要るもの1件/)).toBeTruthy();
    });

    it("必要な検証が揃ったリリース候補は「mainへマージ待ち」になる（#4390）", () => {
      renderCandidate({ aiReview: "passed", integration: "passed", enforced: true });

      expect(screen.getByText("mainへマージ待ち")).toBeTruthy();
      expect(screen.queryByText("全体レビュー中")).toBeNull();
    });

    // 赤の「CI失敗」と重ねない（直すのかマージするのかを取り違えさせない。#1059）
    it("CIが落ちていれば「CI失敗」だけを出す", () => {
      renderRelease("failure");

      expect(screen.getByText("CI失敗")).toBeTruthy();
      expect(screen.queryByText("mainへマージ待ち")).toBeNull();
      expect(screen.getByText(/手が要るもの1件/)).toBeTruthy();
    });

    // 押す操作は無いので、見出しの件数には出さない（#5664）
    it("デプロイ中は「手が要るもの」に数えない", () => {
      renderFlow({
        pullRequests: [
          makeReleasePullRequest({
            number: 1573,
            title: "v3.22.0をmainへリリースする",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-15T10:00:00Z",
          }),
        ],
        branchStatuses: [branchStatus()],
        deployStatuses: [
          {
            repositoryFullName: REPO,
            deployRun: {
              id: 1,
              status: "in_progress",
              conclusion: null,
              htmlUrl: `https://github.com/${REPO}/actions/runs/1`,
              createdAt: "2026-08-15T10:00:30Z",
              event: "push",
              runAttempt: 1,
            },
          },
        ],
        now: new Date("2026-08-15T10:01:00Z").getTime(),
      });

      expect(screen.queryByText(/待てば進むもの/)).toBeNull();
      expect(screen.queryByText(/手が要るもの/)).toBeNull();
    });
  });

  describe("本番デプロイ直後", () => {
    /** v3.17.0で本番へ出たレーンだけがある状態（未リリースの分は無い） */
    const justReleased = [
      makeReleasePullRequest({
        number: 920,
        title: "v3.17.0をmainへリリースする",
        state: "closed",
        merged: true,
        mergedAt: "2026-08-10T00:00:00Z",
      }),
      makeReleasePullRequest({
        number: 910,
        title: "v3.16.0をmainへリリースする",
        state: "closed",
        merged: true,
        mergedAt: "2026-08-05T00:00:00Z",
      }),
      makePullRequest({
        number: 915,
        headRef: "issue-915",
        state: "closed",
        merged: true,
        mergedAt: "2026-08-08T00:00:00Z",
      }),
      makePullRequest({
        number: 905,
        headRef: "issue-905",
        state: "closed",
        merged: true,
        mergedAt: "2026-08-03T00:00:00Z",
      }),
    ];

    it("次のリリースに乗る分が無いときは、いちばん新しい版の束を既定で出す（#1711）", () => {
      renderFlow({ pullRequests: justReleased, branchStatuses: [branchStatus()] });

      ensureRepositoryOpen();
      expect(screen.getByText("issue-915")).toBeTruthy();
      expect(screen.getAllByText("このバージョンに乗った変更 1件").length).toBeGreaterThan(0);
      // ひとつ前の版はアコーディオンに畳んだまま
      expect(releasedAccordion().open).toBe(false);
      expect(screen.getByText("過去のリリース").textContent).not.toMatch(/\d+件/);
      expect(screen.queryByText("developへ向かっている作業はありません。")).toBeNull();
    });

    it("マージ済みPRが揃うまでは「作業はありません」と言い切らない（#1711）", () => {
      renderFlow({
        // 母集団が`open`のままの一瞬を再現する（クローズ済みのPRがまだ1件も入っていない）
        pullRequests: [],
        branchStatuses: [branchStatus()],
        mergedPullRequestsLoaded: false,
      });

      openRepository();
      expect(screen.getByText("リリース済みのバージョンを読み込み中...")).toBeTruthy();
      expect(screen.queryByText("developへ向かっている作業はありません。")).toBeNull();
      // 畳んだ行も「動きなし」と言い切らない
      expect(screen.getByText("読み込み中")).toBeTruthy();
      expect(screen.queryByText("動きなし")).toBeNull();
    });

    describe("畳んだ行は届いた材料の表示から順に出す（#4913・#5666）", () => {
      const activeLane = {
        pullRequests: [makePullRequest({ number: 940 })],
        issues: [],
        branchStatuses: [branchStatus()],
      };

      it("PRが揃ってもブランチ状況が未着の間は「動きなし」も進行中も出さない", () => {
        renderFlow({ ...activeLane, fetchedAt: null });

        const row = screen.getByText(REPO_SHORT).closest("button")!;
        expect(row.textContent).toContain("読み込み中");
        expect(row.querySelector(".animate-spin")).not.toBeNull();
        expect(screen.queryByText("動きなし")).toBeNull();
        expect(screen.queryByLabelText(/進行中 \d+件/)).toBeNull();
      });

      const readyIssue = {
        number: 1,
        title: "未着手のもの",
        repositoryFullName: REPO,
        state: "open" as const,
        projectStatus: "Ready",
      };
      const unreleasedStatus = branchStatus({
        developVsMain: { aheadBy: 3, behindBy: 0, sameContent: false, units: null },
      });

      it("PRだけ届いた時点で未着手を出し、「読み込み中」を残す（#5666）", () => {
        renderFlow({ issues: [readyIssue], fetchedAt: null });

        const row = screen.getByText(REPO_SHORT).closest("button")!;
        expect(screen.getByLabelText("未着手 1件")).toBeTruthy();
        expect(row.textContent).toContain("読み込み中");
        expect(screen.queryByText("動きなし")).toBeNull();
      });

      it("ブランチ状況だけ届いた時点で未リリースを出し、未着手は待つ（#5666）", () => {
        renderFlow({ issues: [readyIssue], branchStatuses: [unreleasedStatus], mergedPullRequestsLoaded: false });

        const row = screen.getByText(REPO_SHORT).closest("button")!;
        expect(screen.getByLabelText(/^未リリース /)).toBeTruthy();
        expect(screen.queryByLabelText("未着手 1件")).toBeNull();
        expect(row.textContent).toContain("読み込み中");
      });

      it("ブランチ状況が届けば件数に切り替わる", () => {
        renderFlow({ ...activeLane });

        const row = screen.getByText(REPO_SHORT).closest("button")!;
        expect(row.textContent).not.toContain("読み込み中");
        expect(screen.getByLabelText(/進行中 1件/)).toBeTruthy();
      });

      it("取り直し中も件数を出したままにする", () => {
        renderFlow({ ...activeLane, isRefreshing: true });

        const row = screen.getByText(REPO_SHORT).closest("button")!;
        expect(row.textContent).not.toContain("読み込み中");
        expect(screen.getByLabelText(/進行中 1件/)).toBeTruthy();
      });
    });

    it("取得に失敗したときは読み込み中で止めない（#1711）", () => {
      renderFlow({
        pullRequests: [],
        branchStatuses: [branchStatus()],
        mergedPullRequestsLoaded: false,
        error: "リクエストに失敗しました (500)",
      });

      openRepository();
      expect(screen.queryByText("リリース済みのバージョンを読み込み中...")).toBeNull();
      // 失敗を「作業はありません」と言い切らない（#5774）
      expect(screen.getByText(/作業とリリースの状況を取得できませんでした/)).toBeTruthy();
      expect(screen.queryByText("developへ向かっている作業はありません。")).toBeNull();
    });

    it("マージ済みPRが揃えば、いつもどおりの空状態に戻る（#1711）", () => {
      renderFlow({ pullRequests: [], branchStatuses: [branchStatus()] });

      openRepository();
      expect(screen.getByText("developへ向かっている作業はありません。")).toBeTruthy();
      expect(screen.getByText("動きなし")).toBeTruthy();
      expect(screen.queryByText("リリース済みのバージョンを読み込み中...")).toBeNull();
    });

    it("手が要るリポジトリでも自動で開かない（#1932）", () => {
      const flow = buildBranchFlow({
        repositories: [{ fullName: REPO, private: false }],
        // CIが落ちている＝手が要る。以前（#1711）はこの条件で自動展開していた
        pullRequests: [makePullRequest({ number: 940, ciState: "failure" })],
        issues: [],
        branchStatuses: [branchStatus()],
      });
      const props = {
        flow,
        fetchedAt: "2026-08-15T10:30:00Z",
        isLoading: false,
        error: null,
        failedRepositories: [],
        onRefresh: vi.fn(),
      };

      const { rerender } = render(<BranchFlowView {...props} mergedPullRequestsLoaded={false} />);
      expect(screen.getByText(REPO_SHORT).closest("button")?.getAttribute("aria-expanded")).toBe(
        "false",
      );

      // マージ済みPRまで揃っても畳んだまま。開くのはユーザーの操作だけ
      rerender(<BranchFlowView {...props} mergedPullRequestsLoaded />);
      expect(screen.getByText(REPO_SHORT).closest("button")?.getAttribute("aria-expanded")).toBe(
        "false",
      );

      openRepository();
      expect(screen.getByText(REPO_SHORT).closest("button")?.getAttribute("aria-expanded")).toBe(
        "true",
      );
    });

    it("どの版で出たか特定できない変更しか無いときもアコーディオンを出す（#1711）", () => {
      renderFlow({
        // リリースPRを1件も取得できていない＝版を決められないマージ済みレーン
        pullRequests: [
          makePullRequest({
            number: 915,
            headRef: "issue-915",
            state: "closed",
            merged: true,
            mergedAt: "2026-08-08T00:00:00Z",
          }),
        ],
        branchStatuses: [branchStatus()],
      });

      openRepository();
      expect(releasedAccordion().open).toBe(false);
      fireEvent.click(screen.getByText("本番反映済みの変更"));
      expect(releasedAccordion().open).toBe(true);
      expect(screen.getByText("issue-915")).toBeTruthy();
    });
  });
});

/**
 * 左メニューのリポジトリ絞り込みを、この画面では「展開」として効かせる（#1750）。
 * 母集団は絞らないので、選ばれていないリポジトリも畳んだ行として残る。
 */
describe("選択中リポジトリの展開（#1750）", () => {
  const OTHER = "guchi-apps/car-care";

  function renderTwoRepositories(expandedRepositoryFullNames: string[]) {
    const flow = buildBranchFlow({
      repositories: [
        { fullName: REPO, private: false },
        { fullName: OTHER, private: false },
      ],
      pullRequests: [],
      issues: [],
      branchStatuses: [],
    });

    return render(
      <BranchFlowView
        flow={flow}
        fetchedAt="2026-08-15T10:30:00Z"
        isLoading={false}
        error={null}
        failedRepositories={[]}
        mergedPullRequestsLoaded
        expandedRepositoryFullNames={expandedRepositoryFullNames}
        onRefresh={vi.fn()}
      />,
    );
  }

  function repositoryRow(shortName: string) {
    return screen.getByText(shortName).closest("button");
  }

  afterEach(cleanup);

  it("選択中のリポジトリだけを開いた状態にし、他は畳んだまま残す", () => {
    renderTwoRepositories([REPO]);

    expect(repositoryRow(REPO_SHORT)?.getAttribute("aria-expanded")).toBe("true");
    expect(repositoryRow("car-care")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("選択があることをヘッダーに出す", () => {
    renderTwoRepositories([REPO]);
    expect(screen.getByText(/絞り込み中の1件を展開/)).toBeTruthy();
  });

  it("選択が無ければ従来どおり（すべて畳む・注記も出さない）", () => {
    renderTwoRepositories([]);

    expect(repositoryRow(REPO_SHORT)?.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/絞り込み中の/)).toBeNull();
  });

  it("手で畳んだあとは、再描画で勝手に開き直さない", () => {
    const { rerender } = renderTwoRepositories([REPO]);
    fireEvent.click(screen.getByText(REPO_SHORT));
    expect(repositoryRow(REPO_SHORT)?.getAttribute("aria-expanded")).toBe("false");

    const flow = buildBranchFlow({
      repositories: [
        { fullName: REPO, private: false },
        { fullName: OTHER, private: false },
      ],
      pullRequests: [],
      issues: [],
      branchStatuses: [],
    });
    rerender(
      <BranchFlowView
        flow={flow}
        fetchedAt="2026-08-15T10:31:00Z"
        isLoading={false}
        error={null}
        failedRepositories={[]}
        mergedPullRequestsLoaded
        expandedRepositoryFullNames={[REPO]}
        onRefresh={vi.fn()}
      />,
    );

    expect(repositoryRow(REPO_SHORT)?.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("着手中のIssue（#1704・#2386）", () => {
  afterEach(() => {
    cleanup();
  });

  /** 実行ボタンを押して実装中になったIssueを、番号だけ変えて並べる */
  function startedIssues(numbers: number[]): BranchFlowIssueSource[] {
    return numbers.map((number) => ({
      number,
      title: `やること${number}`,
      repositoryFullName: REPO,
      state: "open",
      projectStatus: "Implementation",
    }));
  }

  it("畳んだ1行にはアイコンと数字だけを出す（#1886）", () => {
    renderFlow({ issues: startedIssues([10, 11]), branchStatuses: [branchStatus()] });

    expect(screen.getByLabelText("着手中 2件")).toBeTruthy();
    // 開いたときの見出しは畳んだ状態では出さない
    expect(screen.queryByText(/着手中 2件/)).toBeNull();
  });

  /** #2386: 頭出しをやめた。走っているものを見に来た画面で、続きをボタンの下へ隠さない */
  it("開くと全件を出し、頭出しのボタンは出さない", () => {
    renderFlow({
      issues: startedIssues([10, 11, 12, 13, 14]),
      branchStatuses: [branchStatus()],
    });
    ensureRepositoryOpen();

    expect(screen.getByText("着手中 5件")).toBeTruthy();
    for (const number of [10, 11, 12, 13, 14]) {
      expect(screen.getByText(new RegExp(`Issue #${number}`))).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: /着手中(の残り|を)/ })).toBeNull();
  });

  /** #2386: 押した直後（まだpushが無い）を異常として警告しない */
  it("実装中でブランチが無いIssueを、琥珀の「ブランチもPRも見つからない」枠に出さない", () => {
    renderFlow({ issues: startedIssues([10]), branchStatuses: [branchStatus()] });
    ensureRepositoryOpen();

    expect(screen.getByText("着手中 1件")).toBeTruthy();
    expect(screen.queryByText("ブランチもPRも見つからないIssue")).toBeNull();
  });

  it("優先度が付いているIssueにはピルを出す", () => {
    renderFlow({
      issues: [
        {
          number: 20,
          title: "急ぎのやること",
          repositoryFullName: REPO,
          state: "open",
          projectStatus: "Implementation",
          labels: ["80.Priority: High"],
        },
      ],
      branchStatuses: [branchStatus()],
    });
    ensureRepositoryOpen();

    expect(screen.getByText("優先度 高")).toBeTruthy();
  });

  /** #2386: 未着手（Ready）はバックログ全体なので、この画面には出さない */
  it("未着手しか無ければ見出しごと出さない", () => {
    renderFlow({
      issues: [
        {
          number: 30,
          title: "未着手のもの",
          repositoryFullName: REPO,
          state: "open",
          projectStatus: "Ready",
        },
      ],
      branchStatuses: [branchStatus()],
    });
    ensureRepositoryOpen();

    expect(screen.queryByText(/着手中/)).toBeNull();
    expect(screen.queryByLabelText(/着手中/)).toBeNull();
    expect(screen.queryByText(/Issue #30/)).toBeNull();
  });

  /** #3163: 未着手は着手中とは別の薄い件数として畳んだ行に出す。動いているものは無いので「動きなし」は残す */
  it("未着手の件数を畳んだ1行に出し、未着手だけなら「動きなし」も残す", () => {
    renderFlow({
      issues: [10, 11, 12].map((number) => ({
        number,
        title: `未着手${number}`,
        repositoryFullName: REPO,
        state: "open" as const,
        projectStatus: "Ready",
      })),
      branchStatuses: [branchStatus()],
    });

    expect(screen.getByLabelText("未着手 3件")).toBeTruthy();
    expect(screen.queryByLabelText(/着手中/)).toBeNull();
    expect(screen.getByText("動きなし")).toBeTruthy();
  });
});

describe("BranchFlowView の自動更新（#1767）", () => {
  afterEach(() => {
    cleanup();
  });

  it("自動更新中は何分間隔なのかをヘッダーに出す", () => {
    renderFlow({ autoRefreshIntervalMs: 60_000 });

    expect(screen.getByText(/自動更新1分間隔/)).toBeTruthy();
  });

  // #1797。何も出さないと「自動更新していない」のか「この画面は状態を出さない」のかを
  // 見分けられないため、黙らずに言い切る
  it("自動更新しないときは「手動更新のみ」と出す", () => {
    renderFlow({ autoRefreshIntervalMs: null });

    expect(screen.getByText(/手動更新のみ/)).toBeTruthy();
  });

  it("更新ボタンのツールチップに、押すと何が起きるかと自動更新の状態を出す（#1797）", () => {
    renderFlow({ autoRefreshIntervalMs: 60_000 });
    expect(screen.getByRole("button", { name: "再読み込み" }).getAttribute("title")).toBe(
      "今すぐ更新（自動更新1分間隔）",
    );

    cleanup();
    renderFlow({ autoRefreshIntervalMs: null });
    expect(screen.getByRole("button", { name: "再読み込み" }).getAttribute("title")).toBe(
      "今すぐ更新（手動更新のみ）",
    );
  });

  // デプロイ状況（`use-deploy-status.ts`）だけは、この画面が「自動更新しない」設定でも
  // デプロイが動いている間は30秒ごとに回っている（#1797）
  it("デプロイ中に回っているぶんは、その旨を添える", () => {
    renderFlow({ autoRefreshIntervalMs: null, deployAutoRefreshIntervalMs: 30_000 });

    expect(screen.getByText(/手動更新のみ/)).toBeTruthy();
    expect(screen.getByText(/デプロイ中は30秒間隔で確認/)).toBeTruthy();
  });

  it("自動更新中の取得でも更新アイコンを回す（isLoadingは立てない）", () => {
    const { container } = renderFlow({ isRefreshing: true });

    // 更新ボタンは押せるまま（自動更新のたびに無効化しない）
    const refreshButton = screen.getByRole("button", { name: "再読み込み" });
    expect(refreshButton.hasAttribute("disabled")).toBe(false);
    expect(refreshButton.querySelectorAll(".animate-spin").length).toBe(1);
  });

  it("取得していない間は更新アイコンを回さない", () => {
    renderFlow({ isRefreshing: false });

    expect(screen.getByRole("button", { name: "再読み込み" }).querySelectorAll(".animate-spin").length).toBe(0);
  });

  it("間隔を変える導線は、いまの間隔をラベルに出す", () => {
    renderFlow({ autoRefreshIntervalMs: 300_000, onChangeAutoRefreshInterval: vi.fn() });

    expect(screen.getByRole("button", { name: "自動更新の間隔（現在: 5分間隔）" })).toBeTruthy();
  });

  it("間隔を変える手段が無い画面では、その導線を出さない", () => {
    renderFlow({});

    expect(screen.queryByRole("button", { name: /自動更新の間隔/ })).toBeNull();
  });
});

// 引っ張って更新とスマホのヘッダー（#1958）
describe("BranchFlowView の引っ張って更新（#1958）", () => {
  afterEach(cleanup);

  // jsdomには`TouchEvent`のコンストラクタが無いため、ハンドラが読む`touches`だけを持つ
  // イベントを組み立てる（`use-pull-to-refresh.test.tsx`と同じ作り）
  function touchEvent(type: string, x: number, y: number) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: [{ clientX: x, clientY: y }] });
    return event;
  }

  /** 引っ張りのタッチを受ける枠（スクロール領域を包む枠） */
  function pullContainer(container: HTMLElement) {
    const scroller = container.querySelector(".overflow-y-auto");
    if (!scroller?.parentElement) throw new Error("スクロール領域が見つからない");
    return scroller.parentElement;
  }

  it("下へ引っ張ると表示が出て、離すと更新が走る", async () => {
    const onPullToRefresh = vi.fn().mockResolvedValue(undefined);
    const { container } = renderFlow({ onPullToRefresh });
    const target = pullContainer(container);

    act(() => {
      target.dispatchEvent(touchEvent("touchstart", 100, 100));
      target.dispatchEvent(touchEvent("touchmove", 100, 140));
    });
    expect(screen.getByText("引っ張って更新")).toBeTruthy();

    act(() => {
      target.dispatchEvent(touchEvent("touchmove", 100, 300));
    });
    expect(screen.getByText("離すと更新")).toBeTruthy();

    await act(async () => {
      target.dispatchEvent(new Event("touchend", { bubbles: true }));
    });
    expect(onPullToRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText("更新中…")).toBeTruthy();
  });

  it("引っ張って更新を渡さない画面（PC）では反応しない", () => {
    const { container } = renderFlow({});
    const target = pullContainer(container);

    act(() => {
      target.dispatchEvent(touchEvent("touchstart", 100, 100));
      target.dispatchEvent(touchEvent("touchmove", 100, 300));
    });
    expect(screen.queryByText("離すと更新")).toBeNull();
  });

  // スマホの公開画面はこの一覧を使うため、`mobile/`直下を見る静的な検査には掛からない（#6516）
  it("スマホの幅では一覧のスクロール領域の左右を固定する", () => {
    const { container } = renderFlow({});
    expect(container.querySelector(".overflow-y-auto")?.classList).toContain("max-md:overflow-x-hidden");
  });

  it("スマホでは更新ボタンを文字なしのアイコンだけにする", () => {
    renderFlow({ refreshIconOnly: true });
    const button = screen.getByRole("button", { name: "再読み込み" });
    expect(button.textContent).toBe("");
  });

  it("PCでは更新ボタンに文字を出す", () => {
    renderFlow({});
    expect(screen.getByRole("button", { name: "再読み込み" }).textContent).toBe("再読み込み");
  });
});

describe("Xcodeで実機へ反映するリポジトリ（#3468）", () => {
  afterEach(() => {
    cleanup();
  });

  const IOS = "guchi-apps/aide-ios";

  function renderIos(pullRequests: PullRequestSummary[] = []) {
    renderFlow({
      repositories: [{ fullName: IOS, private: true }],
      pullRequests: pullRequests.map((pullRequest) => ({ ...pullRequest, repositoryFullName: IOS })),
      branchStatuses: [
        branchStatus({
          repositoryFullName: IOS,
          hasReleaseWorkflow: true,
          developVsMain: { aheadBy: 2, behindBy: 0, sameContent: false, units: null },
          mainHead: { oid: "3f2a1c9aaaa", committedAt: "2026-09-23T12:14:00Z" },
          developHeadOid: "a81b0e2bbbb",
        }),
      ],
    });
    fireEvent.click(screen.getByText("aide-ios"));
  }

  it("mainの先頭を実機に入っている版として出す", () => {
    renderIos();
    expect(screen.getByText("実機に入っている版")).toBeTruthy();
    expect(screen.getByText("main 3f2a1c9")).toBeTruthy();
  });

  it("未反映の束にはリリースボタンの代わりにMacで打つコマンドとビルド対象を出す", () => {
    renderIos();
    expect(screen.getByText(/cd ~\/Projects\/AIDEios &&/)).toBeTruthy();
    expect(screen.getByText("release")).toBeTruthy();
    expect(screen.getByText(/持ち出したiPhoneがMacから見えない間は/)).toBeTruthy();
    expect(screen.getByText("a81b0e2")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /リリースする/ })).toBeNull();
  });

  it("リリースPRが開いていても「mainへマージ待ち」と言わず、マージボタンを出さない", () => {
    renderIos([
      makeReleasePullRequest({
        number: 30,
        title: "developをmainへ",
        state: "open",
        ciState: "success",
      }),
    ]);
    // 畳んだ1行と束の見出しの2か所
    expect(screen.getAllByText("実機未反映")).toHaveLength(2);
    expect(screen.queryByText("mainへマージ待ち")).toBeNull();
    expect(screen.queryByRole("button", { name: /マージ/ })).toBeNull();
  });
});

describe("iOS自動配布の印（#3759）", () => {
  afterEach(cleanup);

  function renderRepositories(fullNames: string[]) {
    const flow = buildBranchFlow({
      repositories: fullNames.map((fullName) => ({ fullName, private: false })),
      pullRequests: [],
      issues: [],
      branchStatuses: [],
    });
    return render(
      <BranchFlowView
        flow={flow}
        fetchedAt="2026-08-15T10:30:00Z"
        isLoading={false}
        error={null}
        failedRepositories={[]}
        mergedPullRequestsLoaded
        onRefresh={vi.fn()}
      />,
    );
  }

  it("iOSアプリを持つリポジトリの畳んだ行にだけ、文字なしの印を出す", () => {
    renderRepositories(["guchi-apps/yoteiflow", "guchi-apps/clip-hive"]);

    const marks = screen.getAllByLabelText("iOS自動配布");
    expect(marks).toHaveLength(1);
    expect(marks[0].closest("button")?.textContent).toContain("yoteiflow");
    expect(marks[0].textContent).toBe("");
  });
});

describe("ブランチ画面の情報配置 (#4683)", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); window.localStorage.clear(); });
  it("手が要らない行は2行目の状態文言と導線を出さず、開くと中身が出る (#4848)", () => {
    renderFlow({ branchStatuses: [branchStatus()], pullRequests: [makePullRequest()] });
    expect(screen.queryByText("開発中")).toBeNull();
    expect(screen.queryByText("作業・PRを見る")).toBeNull();
    openRepository();
    const section = screen.getByText("作業中").closest("details");
    expect(section?.open).toBe(true);
    expect(section?.textContent).toContain("PRのタイトル");

  });

  it("取得不能では公開を促さず取得状況の確認へ誘導する", () => {
    renderFlow({ failedRepositories: [REPO] });
    expect(screen.getByText("取得状況を確認")).toBeTruthy();
    expect(screen.queryByText("公開する変更を見る")).toBeNull();
    openRepository();
    expect(screen.getByText("公開する変更を取得できませんでした")).toBeTruthy();
  });
});

describe("ブランチ画面でのリポジトリ表示（#5087）", () => {
  const REPO2 = "guchi-apps/docs";
  const REPO2_SHORT = "docs";
  const TWO = [
    { fullName: REPO, private: false },
    { fullName: REPO2, private: false },
  ];

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("未設定は常に表示（従来どおり）", () => {
    renderFlow({ repositories: TWO });
    expect(screen.getByText(REPO_SHORT)).toBeTruthy();
    expect(screen.getByText(REPO2_SHORT)).toBeTruthy();
    expect(screen.queryByText(/一時表示/)).toBeNull();
  });

  it("「動きがある時だけ表示」で動きが無ければ省き、見出しに省略件数を出さない（#5664）", () => {
    renderFlow({ repositories: TWO, branchViewModes: { [REPO2]: "active" } });

    expect(screen.getByText(REPO_SHORT)).toBeTruthy();
    expect(screen.queryByText(REPO2_SHORT)).toBeNull();
    expect(screen.getByText(/1リポジトリ/)).toBeTruthy();
    expect(screen.queryByText(/省略中/)).toBeNull();
  });

  it("「動きがある時だけ表示」でも進行中のレーンがあれば表示する", () => {
    renderFlow({
      repositories: TWO,
      branchViewModes: { [REPO2]: "active" },
      pullRequests: [
        makePullRequest({ number: 7, repositoryFullName: REPO2, id: `${REPO2}#7`, headRef: "issue-7" }),
      ],
      branchStatuses: [
        branchStatus({ repositoryFullName: REPO2, checkedBranches: ["main", "develop", "issue-7"], existingBranches: ["main", "develop", "issue-7"] }),
      ],
    });
    expect(screen.getByText(REPO2_SHORT)).toBeTruthy();
  });

  it("「表示しない」は、動きがあっても並べない", () => {
    renderFlow({
      repositories: TWO,
      branchViewModes: { [REPO2]: "never" },
      pullRequests: [
        makePullRequest({ number: 7, repositoryFullName: REPO2, id: `${REPO2}#7`, headRef: "issue-7" }),
      ],
    });
    expect(screen.queryByText(REPO2_SHORT)).toBeNull();
  });

  it("取得に失敗したリポジトリは「動きなし」と断定せず表示する", () => {
    renderFlow({
      repositories: TWO,
      branchViewModes: { [REPO2]: "active" },
      failedRepositories: [REPO2],
    });
    expect(screen.getByText(REPO2_SHORT)).toBeTruthy();
  });

  it("「動きがある時だけ表示」は行の数が揃う前（読み込み中）は出さない（#5494）", () => {
    renderFlow({ repositories: TWO, branchViewModes: { [REPO2]: "active" }, fetchedAt: null });
    expect(screen.queryByText(REPO2_SHORT)).toBeNull();
  });

  it("左メニューで選んだリポジトリは、設定にかかわらず並べる", () => {
    renderFlow({
      repositories: TWO,
      branchViewModes: { [REPO2]: "never" },
      expandedRepositoryFullNames: [REPO2],
    });
    expect(screen.getByText(REPO2_SHORT)).toBeTruthy();
  });

  it("全件を省いたときは、その旨を出す", () => {
    renderFlow({
      repositories: TWO,
      branchViewModes: { [REPO]: "never", [REPO2]: "never" },
    });
    expect(screen.getByText(/ブランチ画面に並べるリポジトリがありません（2件は設定で省略しています）/)).toBeTruthy();
  });
});

/** 本番反映の工程にいる新方式の公開（#5970） */
function runningPublication(): PublicationView {
  return {
    id: "p1",
    sequence: 3,
    status: "running",
    step: "release",
    branch: "release/3",
    pullRequestNumber: 50,
    version: "8.128.0",
    reason: null,
    needsConfirm: false,
    autoResume: true,
    merged: true,
    question: null,
    fix: { rounds: 0, maxRounds: 2, costUsd: 0, costLimitUsd: 30 },
    tasks: [],
    mac: null,
    waivedReview: false,
    bumpKind: null,
    kind: "release",
    rollbackTag: null,
    rollbackUnconfirmed: false,
    contents: { pullRequests: [], issues: [] },
    systemPullRequests: [],
    droppedPullRequests: [],
    startedAt: "2026-08-15T09:00:00Z",
    finishedAt: null,
    checks: [],
    events: [],
    stepTimes: {},
    fixApplied: false,
  };
}

describe("リンクから1件を開く（#5970）", () => {
  const OTHER = "guchi-apps/car-care";

  afterEach(() => {
    cleanup();
    searchParamsMock.query = "";
    vi.restoreAllMocks();
  });

  it("並び順を変えずにその行を開き、flowrepoをURLから消す", () => {
    searchParamsMock.query = `pane=flow&flowrepo=${encodeURIComponent(REPO)}`;
    const replaceState = vi.spyOn(window.history, "replaceState");
    const flow = buildBranchFlow({
      repositories: [
        { fullName: OTHER, private: false },
        { fullName: REPO, private: false },
      ].sort((a, b) => a.fullName.localeCompare(b.fullName)),
      pullRequests: [],
      issues: [],
      branchStatuses: [],
    });
    const { container } = render(
      <BranchFlowView
        flow={flow}
        fetchedAt="2026-08-15T10:30:00Z"
        isLoading={false}
        error={null}
        failedRepositories={[]}
        mergedPullRequestsLoaded
        expandedRepositoryFullNames={[]}
        onRefresh={vi.fn()}
      />,
    );

    const order = Array.from(container.querySelectorAll<HTMLElement>("[data-flow-repository]")).map(
      (element) => element.dataset.flowRepository,
    );
    expect(order).toEqual([OTHER, REPO]);
    // 名前順で後ろのissue-deckを開いても先頭へ寄せない（`repos`で来ていた頃は先頭へ寄っていた）
    expect(screen.getByText(REPO_SHORT).closest("button")?.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("car-care").closest("button")?.getAttribute("aria-expanded")).toBe("false");
    expect(replaceState).toHaveBeenCalledWith(null, "", "/dashboard?pane=flow");
  });
});
