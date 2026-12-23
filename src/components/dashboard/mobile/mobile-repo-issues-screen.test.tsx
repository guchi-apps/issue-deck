// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MobileRepoIssuesScreen } from "@/components/dashboard/mobile/mobile-repo-issues-screen";
import type { Issue } from "@/types/issue";
import type { ConnectedRepository } from "@/types/repository";

// 一覧本体はこの画面の関心事ではない（取得系フックを丸ごと抱えるため）ので差し替える
vi.mock("@/components/dashboard/issue-list", () => ({
  IssueList: () => <div data-testid="issue-list" />,
}));

// リリースボタンの状態はGitHub APIを叩くため、この画面の件数表示とは切り離す
vi.mock("@/hooks/use-release-status", () => ({
  useReleaseStatus: () => ({
    data: null,
    isLoading: false,
    error: null,
    triggerRelease: vi.fn(),
    isTriggering: false,
  }),
}));

// ヘッダーの構成だけを確かめるので、シートとメーターは中身を差し替える
vi.mock("@/components/dashboard/mobile/mobile-release-sheet", () => ({
  MobileReleaseSheet: ({ open }: { open: boolean }) => (open ? <div data-testid="release-sheet" /> : null),
}));
vi.mock("@/components/dashboard/claude-usage-gauge", () => ({
  ClaudeUsageGauge: () => <div data-testid="usage-gauge" />,
}));

const REPOSITORY: ConnectedRepository = {
  id: "repo-1",
  name: "repo",
  fullName: "owner/repo",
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

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "1",
    number: 1,
    title: "サンプルIssue",
    body: "",
    state: "open",
    stateReason: null,
    repositoryFullName: "owner/repo",
    repositoryPrivate: false,
    repositoryArchived: false,
    author: { login: "author-user" },
    assignee: null,
    labels: [],
    milestone: null,
    commentCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    closedAt: null,
    checkUserLabeledAt: null,
    qaAnswerPendingAt: null,
    lastCommentAt: null,
    dispatchPendingAt: null,
    manualStepVerifiedAt: null,
    projectStatus: null,
    htmlUrl: "https://github.com/owner/repo/issues/1",
    hasUnreadComments: false,
    ...overrides,
  };
}

function renderScreen(issues: Issue[]) {
  render(
    <MobileRepoIssuesScreen
      repository={REPOSITORY}
      issues={issues}
      currentUserLogin={null}
      selectedIssueId={null}
      view="all"
      labels={[]}
      state="open"
      assignee={null}
      sort="created"
      onChangeView={vi.fn()}
      onChangeFilters={vi.fn()}
      onSelectIssue={vi.fn()}
      onBack={vi.fn()}
    />,
  );
}

// 区切りを置かず間隔で分けた行は複数の要素にまたがるので、要素の文字列全体で照合する
const textIs = (text: string) => (_: string, element: Element | null) => element?.textContent === text;

describe("MobileRepoIssuesScreen のビュー件数（#1689）", () => {
  afterEach(() => {
    cleanup();
  });

  it("表示中のリポジトリと状態の絞り込みを適用した件数を出す", () => {
    renderScreen([
      makeIssue({ id: "1" }),
      makeIssue({ id: "2" }),
      // 同じリポジトリのclose済み（状態の絞り込みで一覧に出ない）
      makeIssue({ id: "3", state: "closed", closedAt: "2026-01-09T10:00:00.000Z" }),
      // 別リポジトリのIssue
      makeIssue({ id: "4", repositoryFullName: "owner/other" }),
    ]);

    // ヘッダーの件数（＝一覧に並ぶ件数）とビュー選択ボタンの件数が揃っていること
    expect(screen.getByText(textIs("PublicすべてのIssue2件"))).toBeTruthy();
    expect(screen.getByRole("button", { name: /すべてのIssue/ }).textContent).toContain("2");
  });
});

describe("MobileRepoIssuesScreen のヘッダー（#6446）", () => {
  afterEach(() => {
    cleanup();
  });

  it("使用量メーターを出さず、リポジトリアイコンからリリースシートを開く", () => {
    renderScreen([]);

    expect(screen.queryByTestId("usage-gauge")).toBeNull();
    expect(screen.queryByTestId("release-sheet")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "リリース（状況を読み込み中）" }));
    expect(screen.getByTestId("release-sheet")).toBeTruthy();
  });
});
