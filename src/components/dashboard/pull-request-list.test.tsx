// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PullRequestList } from "@/components/dashboard/pull-request-list";
import { AI_REVIEW_NONE } from "@/lib/github/check-rollup";
import type { PullRequestSummary, PullRequestViewId } from "@/types/pull-request";

function makePullRequest(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  const repositoryFullName = overrides.repositoryFullName ?? "guchi-apps/issue-deck";
  const number = overrides.number ?? 1;
  return {
    ciRunId: null,
    ciChecks: [],
    id: `${repositoryFullName}#${number}`,
    repositoryFullName,
    repositoryPrivate: false,
    number,
    title: "PRのタイトル",
    htmlUrl: `https://github.com/${repositoryFullName}/pull/${number}`,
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

type RenderOverrides = Partial<{
  view: PullRequestViewId;
  isLoading: boolean;
  error: string | null;
  failedRepositories: string[];
  selectedPullRequestId: string | null;
  onSelectPullRequest: (pullRequest: PullRequestSummary) => void;
  onPullToRefresh: () => Promise<unknown> | void;
}>;

function renderList(pullRequests: PullRequestSummary[], overrides: RenderOverrides = {}) {
  return render(
    <PullRequestList
      view={overrides.view ?? "in-progress"}
      pullRequests={pullRequests}
      failedRepositories={overrides.failedRepositories ?? []}
      fetchedAt="2026-08-11T10:30:00Z"
      isLoading={overrides.isLoading ?? false}
      error={overrides.error ?? null}
      onPullToRefresh={overrides.onPullToRefresh}
      selectedPullRequestId={overrides.selectedPullRequestId ?? null}
      onSelectPullRequest={overrides.onSelectPullRequest}
    />,
  );
}

/**
 * jsdomには`TouchEvent`のコンストラクタが無いため、ハンドラが読む`touches`だけを持つ
 * イベントを組み立てる（`use-pull-to-refresh.test.tsx`と同じ作り）。
 */
function touchEvent(type: string, x: number, y: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: [{ clientX: x, clientY: y }] });
  return event;
}

describe("PullRequestList", () => {
  afterEach(() => {
    cleanup();
  });

  it("公開PRにもCIの失敗と内訳を表示する", () => {
    const check = (name: string, conclusion: string) => ({ name, status: "completed", conclusion, startedAt: null, completedAt: null, htmlUrl: null, runId: null });
    renderList([makePullRequest({ baseRef: "main", headRef: "release/1", kind: "other", ciState: "failure", ciChecks: [check("version-tag-check", "failure"), check("build", "failure")], publication: { status: "running", reason: null, reasonKind: null, beforeVersionBump: true } })]);
    expect(screen.getByTestId("pull-request-ci-line").textContent).toContain("build");
    expect(screen.getByTestId("pull-request-ci-line").textContent).not.toContain("version-tag-check");
    fireEvent.click(screen.getByTestId("pull-request-ci-line"));
    expect(screen.getByText(/版上げ前は失敗が正常/)).toBeTruthy();
  });

  it("PRが無いときはビューに応じた空状態を表示する", () => {
    renderList([]);
    expect(screen.getByText("実行中のPull Requestはありません。")).toBeTruthy();

    cleanup();
    renderList([], { view: "all" });
    expect(screen.getByText("開いているPull Requestはありません。")).toBeTruthy();
  });

  it("リポジトリごとにグループ化し、件数を表示する", () => {
    renderList([
      makePullRequest({ repositoryFullName: "guchi-apps/issue-deck", number: 1 }),
      makePullRequest({ repositoryFullName: "guchi-apps/dayspan", number: 2, createdAt: "2026-08-02T00:00:00Z" }),
      makePullRequest({ repositoryFullName: "guchi-apps/dayspan", number: 3, createdAt: "2026-08-03T00:00:00Z" }),
    ]);

    const headings = screen.getAllByRole("heading", { level: 2 });
    expect(headings.map((heading) => heading.textContent)).toEqual([
      "guchi-apps/issue-deck1",
      "guchi-apps/dayspan2",
    ]);
    expect(screen.getByText("3件")).toBeTruthy();
  });

  // マージ・自動修正の操作は詳細の主操作へ集約した（#4427）。一覧は状態を読んで詳細へ進む場所
  it("一覧にはマージ・自動修正の操作を置かず、詳細への導線を出す（#4427）", () => {
    renderList(
      [
        makePullRequest({ number: 1, ciState: "success", mergeable: true }),
        makePullRequest({ number: 2, ciState: "failure" }),
        makePullRequest({ number: 3, mergeable: false }),
      ],
      { onSelectPullRequest: vi.fn() },
    );
    expect(screen.queryByRole("button", { name: /マージする|判定中|PRを自動修正/ })).toBeNull();
    expect(screen.getAllByRole("button", { name: /詳細を開く/ })).toHaveLength(3);
  });

  it("代表状態と理由を、状態ごとに区別して出す（#4427）", () => {
    renderList([
      makePullRequest({ number: 1, ciState: "success", mergeable: true, autoMergeEnabled: true }),
      makePullRequest({ number: 2, ciState: "failure" }),
      makePullRequest({ number: 3, mergeable: false }),
      makePullRequest({ number: 4, ciState: "pending" }),
      makePullRequest({
        number: 5,
        mergeable: true,
        mergeJudgement: { state: "pending", step: null, runUrl: null, aiReview: AI_REVIEW_NONE },
      }),
      makePullRequest({ number: 6, mergeable: null }),
      // 判定の記録が無く自動マージが予約されていないPRは「マージ可能」で済ませない（#4952）
      makePullRequest({ number: 7, ciState: "success", mergeable: true }),
    ]);
    const labels = screen
      .getAllByTestId("pull-request-primary-state")
      .map((element) => element.textContent ?? "");
    expect(labels[0]).toContain("マージ可能");
    expect(labels[1]).toContain("CI失敗");
    expect(labels[2]).toContain("競合あり");
    expect(labels[3]).toContain("CI実行中");
    expect(labels[4]).toContain("判定中");
    // 読めない値は成功へ倒さない
    expect(labels[5]).toContain("競合を確認中");
    expect(labels[6]).toContain("手動マージ待ち");
  });

  it("自動修正が走っているあいだは「修正中」と経過を出し、再起動は促さない（#2072・#4427）", () => {
    renderList([
      makePullRequest({
        ciState: "failure",
        repairRun: {
          kind: "ci",
          startedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
          runUrl: "https://github.com/guchi-apps/issue-deck/actions/runs/1",
        },
      }),
    ]);
    expect(screen.getByTestId("pull-request-primary-state").textContent).toContain("修正中");
    expect(screen.getByText(/自動修正中（3分経過）/).closest("a")?.getAttribute("href")).toBe(
      "https://github.com/guchi-apps/issue-deck/actions/runs/1",
    );
    expect(screen.queryByRole("button", { name: "PRを自動修正" })).toBeNull();
  });

  it("自動マージの保留理由は一覧にも残す（#4377・#4427）", () => {
    renderList([
      makePullRequest({ ciState: "success", mergeable: true, linkedIssueCheckUser: true, linkedIssueCheckReason: "merge" }),
    ]);
    expect(screen.getByTestId("merge-hold").textContent).toContain("：マージ待ち");
  });

  it("通常PRはこのPRの3チェックだけを出し、リリース候補は出さない（#4841）", () => {
    renderList([makePullRequest({ ciState: "success", mergeable: false })]);
    expect(screen.getByRole("button", { name: "CI（個別PRのチェック）: 成功" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "コンフリクト: あり" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^全体/ })).toBeNull();
    expect(screen.queryByLabelText("リリース候補のチェック")).toBeNull();
  });

  it("draftのPRはGitHubがマージを受け付けないためボタンを出さない", () => {
    renderList([makePullRequest({ draft: true })]);
    expect(screen.queryByRole("button", { name: "マージする" })).toBeNull();
    expect(screen.getByRole("button", { name: /^CI（個別PRのチェック）: / })).toBeTruthy();
  });

  it("判定が終わっていれば判定中のバッジは出さない（#2059）", () => {
    renderList([
      makePullRequest({
        ciState: "success",
        mergeJudgement: { state: "settled", step: null, runUrl: null, aiReview: AI_REVIEW_NONE },
      }),
    ]);
    expect(screen.queryByText("マージ可否を判定中")).toBeNull();
    expect(screen.queryByText("レビュー実施中")).toBeNull();
  });

  it("種別・ブランチ・対応Issueへの導線を表示する", () => {
    renderList([
      makePullRequest({
        number: 7,
        kind: "release",
        baseRef: "main",
        headRef: "develop",
        linkedIssueNumber: null,
      }),
    ]);

    expect(screen.getByText("リリース（develop→main）")).toBeTruthy();
    expect(screen.getByText("develop")).toBeTruthy();
    expect(screen.getByText("main")).toBeTruthy();
    expect(screen.queryByText(/^Issue #/)).toBeNull();
  });

  it("対応Issueが特定できたPRにはIssueへのリンクを出す", () => {
    renderList([makePullRequest({ number: 9, linkedIssueNumber: 1058 })]);
    const link = screen.getByRole("link", { name: "Issue #1058" });
    expect(link.getAttribute("href")).toBe("https://github.com/guchi-apps/issue-deck/issues/1058");
  });

  it("取得に失敗したリポジトリがあることを画面に出す", () => {
    renderList([], { failedRepositories: ["guchi-apps/vps"] });
    expect(screen.getByText(/取得できなかったリポジトリがあります: guchi-apps\/vps/)).toBeTruthy();
  });

  it("エラー時はメッセージを表示し、空状態は出さない", () => {
    renderList([], { error: "リクエストに失敗しました (502)" });
    expect(screen.getByText("リクエストに失敗しました (502)")).toBeTruthy();
    expect(screen.queryByText("処理中のPull Requestはありません。")).toBeNull();
  });

  it("リポジトリ・番号をタイトルの前の行に表示し、GitHubのPRへのリンクを併記する", () => {
    renderList([makePullRequest({ number: 42, title: "マージ待ちPR一覧を追加する" })]);
    // 上の行にリポジトリと番号、その下にタイトル。タイトルのボタンは読み上げ用に番号を含める
    const title = screen.getByRole("button", { name: /マージ待ちPR一覧を追加する/ });
    expect(title.textContent).toBe("マージ待ちPR一覧を追加する");
    expect(title.getAttribute("aria-label")).toBe("#42 マージ待ちPR一覧を追加する");
    const link = screen.getByRole("link", { name: "#42 をGitHubで開く" });
    expect(link.getAttribute("href")).toBe("https://github.com/guchi-apps/issue-deck/pull/42");
  });

  it("タイトルを押すと選択を親へ通知する（#1087）", () => {
    const onSelectPullRequest = vi.fn();
    renderList([makePullRequest({ number: 42, title: "PR詳細を追加する" })], {
      onSelectPullRequest,
    });

    fireEvent.click(screen.getByRole("button", { name: /#42 PR詳細を追加する/ }));
    expect(onSelectPullRequest).toHaveBeenCalledTimes(1);
    expect(onSelectPullRequest.mock.calls[0][0].number).toBe(42);
  });

  it("選択中のPRは一覧側でも見分けられるようにする", () => {
    renderList([makePullRequest({ number: 42 }), makePullRequest({ number: 43 })], {
      selectedPullRequestId: "guchi-apps/issue-deck#43",
    });

    const rows = screen.getAllByRole("listitem");
    expect(rows[0].classList.contains("bg-accent")).toBe(false);
    expect(rows[1].classList.contains("bg-accent")).toBe(true);
  });

  // 選択の正はURLクエリで、その反映はトランジション（低優先度）で入るため、親から
  // selectedPullRequestIdが返ってくるのは1テンポあと（#1597。Issue一覧と同じ）。
  it("押した行は、親から選択中PRが渡ってくる前にハイライトされる", () => {
    renderList([makePullRequest({ number: 42 }), makePullRequest({ number: 43 })], {
      onSelectPullRequest: vi.fn(),
    });

    fireEvent.click(screen.getByRole("button", { name: /#43 PRのタイトル/ }));

    const rows = screen.getAllByRole("listitem");
    expect(rows[0].classList.contains("bg-accent")).toBe(false);
    expect(rows[1].classList.contains("bg-accent")).toBe(true);
  });
});

// #1891。1時間未満をまとめて「1時間以内」に丸めていたため、作ったばかりのPRが
// どれくらい前のものか読めなかった
describe("PullRequestList 経過時間", () => {
  it("1時間未満は「1時間以内」ではなく分で刻んで出す", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 18, 12, 0, 0));
    try {
      renderList([
        makePullRequest({
          number: 50,
          createdAt: new Date(2026, 7, 18, 11, 43, 0).toISOString(),
        }),
      ]);

      expect(screen.getByText("17分前")).toBeTruthy();
      expect(screen.queryByText("1時間以内")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

// #1947。ヘッダーの「更新」ボタンを外し、代わりに一覧を下へ引っ張って更新できるようにした。
// ジェスチャーの判定そのものは`use-pull-to-refresh.test.tsx`が実DOMで見る
describe("PullRequestList の更新（#1947）", () => {
  afterEach(() => {
    cleanup();
  });

  it("ヘッダーに「更新」ボタンを出さない", () => {
    renderList([makePullRequest()]);

    expect(screen.queryByRole("button", { name: "再読み込み" })).toBeNull();
  });

  it("一覧を先頭から下へ引っ張ると更新が走る", async () => {
    const onPullToRefresh = vi.fn().mockResolvedValue(undefined);
    const { container } = renderList([makePullRequest()], { onPullToRefresh });

    // タッチを受けるのはスクロール領域を包む枠（0件でも残る側）
    const pullContainer = container.querySelector("div.relative");
    expect(pullContainer).toBeTruthy();

    await act(async () => {
      pullContainer!.dispatchEvent(touchEvent("touchstart", 100, 100));
      pullContainer!.dispatchEvent(touchEvent("touchmove", 100, 140));
      // しきい値（64px）を超えるまで引く。追従は移動量の半分（PULL_RESISTANCE）
      pullContainer!.dispatchEvent(touchEvent("touchmove", 100, 300));
      pullContainer!.dispatchEvent(new Event("touchend", { bubbles: true }));
    });

    expect(onPullToRefresh).toHaveBeenCalledTimes(1);
  });

  it("引っ張っている途中は「離すと更新」を出す", () => {
    const { container } = renderList([makePullRequest()], {
      onPullToRefresh: vi.fn().mockResolvedValue(undefined),
    });
    const pullContainer = container.querySelector("div.relative")!;

    act(() => {
      pullContainer.dispatchEvent(touchEvent("touchstart", 100, 100));
      pullContainer.dispatchEvent(touchEvent("touchmove", 100, 140));
    });
    expect(screen.getByText("引っ張って更新")).toBeTruthy();

    act(() => {
      pullContainer.dispatchEvent(touchEvent("touchmove", 100, 300));
    });
    expect(screen.getByText("離すと更新")).toBeTruthy();
  });
});

describe("PullRequestList のCIの要約行（#6537）", () => {
  beforeEach(cleanup);
  const ciChecks = [
    {
      name: "test",
      status: "in_progress",
      conclusion: null,
      startedAt: "2026-08-01T01:00:00Z",
      completedAt: null,
      htmlUrl: null,
      runId: null,
      workflowName: "CI",
    },
  ];

  it("実行中のジョブを1行で出し、押すと内訳を開く", () => {
    renderList([makePullRequest({ ciState: "pending", ciChecks })]);
    const line = screen.getByTestId("pull-request-ci-line");
    expect(line.textContent).toContain("test を実行中（0/1完了）");
    expect(screen.queryByTestId("ci-workflow-progress")).toBeNull();
    fireEvent.click(line);
    expect(screen.getByTestId("ci-workflow-progress")).toBeTruthy();
    fireEvent.click(line);
    expect(screen.queryByTestId("ci-workflow-progress")).toBeNull();
  });

  it("CIが通っているPRには要約行を出さない", () => {
    renderList([makePullRequest({ ciState: "success", ciChecks: [] })]);
    expect(screen.queryByTestId("pull-request-ci-line")).toBeNull();
  });
});
