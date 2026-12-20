// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReleaseHistoryPanel } from "@/components/dashboard/release-history-panel";
import type { ReleaseHistoryItem } from "@/lib/github/release-api";

function entry(overrides: Partial<ReleaseHistoryItem> = {}): ReleaseHistoryItem {
  return {
    repoFullName: "guchi-apps/issue-deck",
    tagName: "v4.78.0",
    name: null,
    htmlUrl: "https://github.com/guchi-apps/issue-deck/releases/tag/v4.78.0",
    publishedAt: "2026-09-06T05:00:00.000Z",
    body: "## What's Changed\n* 修正を依頼する導線を足す by @m-guchi in guchi-apps/issue-deck#2919\n",
    ...overrides,
  };
}

const SINCE = "2026-09-01T00:00:00.000Z";

function renderPanel(props: Partial<Parameters<typeof ReleaseHistoryPanel>[0]> = {}) {
  const onToggleChecked = vi.fn();
  const onToggleCheckedLine = vi.fn();
  const onToggleCheckTarget = vi.fn();
  render(
    <ReleaseHistoryPanel
      entries={[entry()]}
      isLoading={false}
      error={null}
      onRefresh={() => {}}
      checkTargets={[{ repoFullName: "guchi-apps/issue-deck", since: SINCE }]}
      checkRecords={[]}
      checkLineRecords={[]}
      checkRepositoryOptions={[
        { id: "repo-1", name: "issue-deck", fullName: "guchi-apps/issue-deck" },
        { id: "repo-2", name: "car-care", fullName: "guchi-apps/car-care" },
      ]}
      onToggleChecked={onToggleChecked}
      onToggleCheckedLine={onToggleCheckedLine}
      onToggleCheckTarget={onToggleCheckTarget}
      {...props}
    />,
  );
  return { onToggleChecked, onToggleCheckedLine, onToggleCheckTarget };
}

/** 初期表示は未確認だけなので、確認済み・対象外のカードを見るときは先にこのボタンを押す（#3170） */
function showAllReleases() {
  // 未確認が0件のときは案内の横にも同名の入口が出るので、ヘッダーのボタン（先頭）を押す
  fireEvent.click(screen.getAllByRole("button", { name: "確認済みも表示" })[0]);
}

afterEach(() => {
  cleanup();
});

/** 行の「⋯」を開く（Radixのメニューはpointerdownで開く） */
function openLineMenu(text: string) {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  fireEvent.pointerDown(screen.getByRole("button", { name: `「${text}」のその他の操作` }), {
    button: 0,
    ctrlKey: false,
    pointerType: "mouse",
  });
}

describe("ReleaseHistoryPanel の箇条書き表示（#3526）", () => {
  it("箇条書きは折りたたまず全行を表示し、開閉ボタンを出さない", () => {
    const body = `## What's Changed\n${[1, 2, 3, 4, 5, 6]
      .map((n) => `* 変更${n}を足す by @m-guchi in guchi-apps/issue-deck#${2900 + n}`)
      .join("\n")}\n`;
    renderPanel({ entries: [entry({ body })] });
    for (const n of [1, 2, 3, 4, 5, 6]) {
      expect(screen.getByText(`変更${n}を足す`)).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: /ほか.*件を見る|折りたたむ/ })).toBeNull();
  });
});

describe("ReleaseHistoryPanel の動作確認フラグ（#2930）", () => {
  it("対象リポジトリの新しいリリースには未確認のバッジと件数が出る", () => {
    renderPanel();
    expect(screen.getByText("未確認")).toBeTruthy();
    expect(screen.getByText("未確認 1件")).toBeTruthy();
    expect(screen.getByRole("button", { name: "確認済みにする" })).toBeTruthy();
  });

  it("行の確認が残っているあいだは「確認済みにする」を押せない（#6190）", () => {
    const { onToggleChecked } = renderPanel();
    const button = screen.getByRole("button", { name: "確認済みにする" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onToggleChecked).not.toHaveBeenCalled();
  });

  it("「確認済みにする」を押すとリポジトリとタグを渡して呼ばれる（全行が確認済み）", () => {
    const { onToggleChecked } = renderPanel({
      checkLineRecords: [
        {
          repoFullName: "guchi-apps/issue-deck",
          tagName: "v4.78.0",
          lineKey: "guchi-apps/issue-deck#2919",
          checkedAt: "2026-09-07T12:00:00.000Z",
        },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "確認済みにする" }));
    expect(onToggleChecked).toHaveBeenCalledWith(
      { repoFullName: "guchi-apps/issue-deck", tagName: "v4.78.0" },
      true,
    );
  });

  it("確認済みの記録があるリリースは、確認済みの表示と戻す導線になる", () => {
    const { onToggleChecked } = renderPanel({
      checkRecords: [
        {
          repoFullName: "guchi-apps/issue-deck",
          tagName: "v4.78.0",
          checkedAt: "2026-09-07T12:00:00.000Z",
        },
      ],
    });
    // 確認済みだけなので、初期表示では隠れている
    expect(screen.queryByText("確認済み")).toBeNull();
    showAllReleases();
    expect(screen.getByText("確認済み")).toBeTruthy();
    expect(screen.queryByText("未確認 1件")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "未確認に戻す" }));
    expect(onToggleChecked).toHaveBeenCalledWith(
      { repoFullName: "guchi-apps/issue-deck", tagName: "v4.78.0" },
      false,
    );
  });

  it("対象に加える前のリリースにはフラグが付かない", () => {
    renderPanel({ entries: [entry({ publishedAt: "2026-08-20T00:00:00.000Z" })] });
    showAllReleases();
    expect(screen.getByText("v4.78.0")).toBeTruthy();
    expect(screen.queryByText("未確認")).toBeNull();
    expect(screen.queryByRole("button", { name: "確認済みにする" })).toBeNull();
  });

  it("対象を1つも選んでいなければ「対象外」の印も出さない", () => {
    renderPanel({ checkTargets: [] });
    showAllReleases();
    expect(screen.getByText("v4.78.0")).toBeTruthy();
    expect(screen.queryByText("対象外")).toBeNull();
    expect(screen.queryByText("未確認")).toBeNull();
  });

  it("対象を選んでいるとき、選んでいないリポジトリには「対象外」が出る", () => {
    renderPanel({
      entries: [entry(), entry({ repoFullName: "guchi-apps/car-care", tagName: "v1.12.0" })],
    });
    showAllReleases();
    expect(screen.getByText("対象外")).toBeTruthy();
  });
});

describe("ReleaseHistoryPanel の初期表示（#3170）", () => {
  const mixedEntries = [
    entry(),
    entry({ repoFullName: "guchi-apps/car-care", tagName: "v1.12.0" }),
    entry({ tagName: "v4.77.0", publishedAt: "2026-09-05T05:00:00.000Z" }),
  ];
  const checkedRecord = {
    repoFullName: "guchi-apps/issue-deck",
    tagName: "v4.77.0",
    checkedAt: "2026-09-07T12:00:00.000Z",
  };

  it("初期表示は未確認のカードだけで、確認済みと対象外は隠れる", () => {
    renderPanel({ entries: mixedEntries, checkRecords: [checkedRecord] });
    expect(screen.getByText("v4.78.0")).toBeTruthy();
    expect(screen.queryByText("v4.77.0")).toBeNull();
    expect(screen.queryByText("car-care")).toBeNull();
  });

  it("「確認済みも表示」を押すと全件に切り替わり、もう一度押すと未確認だけに戻る", () => {
    renderPanel({ entries: mixedEntries, checkRecords: [checkedRecord] });
    const toggle = screen.getByRole("button", { name: "確認済みも表示" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("v4.77.0")).toBeTruthy();
    expect(screen.getByText("car-care")).toBeTruthy();
    // 件数は絞り込みの前の母集団から数えるので動かない
    expect(screen.getByText("未確認 1件")).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.queryByText("v4.77.0")).toBeNull();
    expect(screen.queryByText("car-care")).toBeNull();
  });

  it("未確認が1件も無いときは専用の案内と、全件へ切り替える入口を出す", () => {
    renderPanel({ checkTargets: [] });
    expect(screen.getByText("未確認のリリースはありません。")).toBeTruthy();
    expect(screen.queryByText("v4.78.0")).toBeNull();

    // 案内の横の入口はヘッダーのボタンと同じ名前で、押すと全件が出る
    const [, entrance] = screen.getAllByRole("button", { name: "確認済みも表示" });
    fireEvent.click(entrance);
    expect(screen.getByText("v4.78.0")).toBeTruthy();
    expect(screen.queryByText("未確認のリリースはありません。")).toBeNull();
  });

  it("リリースがまだ無いときは、絞り込みの案内ではなく従来の案内を出す", () => {
    renderPanel({ entries: [] });
    expect(screen.getByText("リリースがまだありません。")).toBeTruthy();
    expect(screen.queryByText("未確認のリリースはありません。")).toBeNull();
  });
});

describe("ReleaseHistoryPanel の箇条書き行ごとの確認チェック（#2982）", () => {
  it("箇条書き行にチェックボックスが出て、押すとリポジトリ・タグ・行番号を渡して呼ばれる", () => {
    const { onToggleCheckedLine } = renderPanel();
    const checkbox = screen.getByRole("checkbox", {
      name: "「修正を依頼する導線を足す」を確認済みにする（参考）",
    });
    expect(checkbox).toBeTruthy();

    fireEvent.click(checkbox);
    expect(onToggleCheckedLine).toHaveBeenCalledWith(
      { repoFullName: "guchi-apps/issue-deck", tagName: "v4.78.0", lineKey: "guchi-apps/issue-deck#2919" },
      "checked",
      "unchecked",
    );
  });

  it("記録済みの行はチェック済みで表示され、外すとfalseで呼ばれる", () => {
    const { onToggleCheckedLine } = renderPanel({
      checkLineRecords: [
        {
          repoFullName: "guchi-apps/issue-deck",
          tagName: "v4.78.0",
          lineKey: "guchi-apps/issue-deck#2919",
          checkedAt: "2026-09-07T12:00:00.000Z",
        },
      ],
    });
    const checkbox = screen.getByRole("checkbox", {
      name: "「修正を依頼する導線を足す」を確認済みにする（参考）",
    });
    expect(checkbox.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(checkbox);
    expect(onToggleCheckedLine).toHaveBeenCalledWith(
      { repoFullName: "guchi-apps/issue-deck", tagName: "v4.78.0", lineKey: "guchi-apps/issue-deck#2919" },
      "unchecked",
      "checked",
    );
  });

  it("対象外のリリースでも参考チェックは表示される", () => {
    renderPanel({
      entries: [entry({ repoFullName: "guchi-apps/car-care", tagName: "v1.12.0" })],
    });
    showAllReleases();
    expect(
      screen.getByRole("checkbox", { name: "「修正を依頼する導線を足す」を確認済みにする（参考）" }),
    ).toBeTruthy();
  });
});

describe("ReleaseHistoryPanel のPR詳細への導線（#3128・#5920）", () => {
  const URL_BODY =
    "## What's Changed\n* 修正を依頼する導線を足す by @m-guchi in https://github.com/guchi-apps/issue-deck/pull/3114\n";

  it("行のタイトルを押してもPR詳細は開かず、確認の切り替えになる（#5920）", () => {
    const onOpenPullRequest = vi.fn();
    const { onToggleCheckedLine } = renderPanel({ entries: [entry({ body: URL_BODY })], onOpenPullRequest });
    fireEvent.click(screen.getByText("修正を依頼する導線を足す"));
    expect(onToggleCheckedLine).toHaveBeenCalledTimes(1);
    expect(onOpenPullRequest).not.toHaveBeenCalled();
  });

  it("「⋯」メニューからPR詳細を開く（自動生成本文のURL形式）", () => {
    const onOpenPullRequest = vi.fn();
    renderPanel({ entries: [entry({ body: URL_BODY })], onOpenPullRequest });
    openLineMenu("修正を依頼する導線を足す");
    fireEvent.click(screen.getByRole("menuitem", { name: "PRの詳細を開く" }));
    expect(onOpenPullRequest).toHaveBeenCalledWith("guchi-apps/issue-deck#3114");
  });

  it("「⋯」メニューから、行の下書きを渡して修正Issueの起案を開く（#6388）", () => {
    const onCreateFixIssue = vi.fn();
    renderPanel({ entries: [entry({ body: URL_BODY })], onCreateFixIssue });
    openLineMenu("修正を依頼する導線を足す");
    fireEvent.click(screen.getByRole("menuitem", { name: "確認してダメだった・修正を依頼する" }));
    expect(onCreateFixIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryFullName: "guchi-apps/issue-deck",
        title: "#3114 の修正: 修正を依頼する導線を足す",
      }),
    );
  });

  it("PR参照を持たない手書きの行のメニューにはPR詳細が出ない", () => {
    renderPanel({ entries: [entry({ body: "* 手書きのメモ書き\n" })], onOpenPullRequest: vi.fn() });
    openLineMenu("手書きのメモ書き");
    expect(screen.queryByRole("menuitem", { name: "PRの詳細を開く" })).toBeNull();
  });
});

describe("ReleaseHistoryPanel の「確認不要」（#5920）", () => {
  const lineTarget = {
    repoFullName: "guchi-apps/issue-deck",
    tagName: "v4.78.0",
    lineKey: "guchi-apps/issue-deck#2919",
  };

  it("メニューから「確認しないでOKにする」を選ぶとskippedで呼ばれる", () => {
    const { onToggleCheckedLine } = renderPanel();
    openLineMenu("修正を依頼する導線を足す");
    fireEvent.click(screen.getByRole("menuitem", { name: "確認不要にする（確認しなくてOK）" }));
    expect(onToggleCheckedLine).toHaveBeenCalledWith(lineTarget, "skipped", "unchecked");
  });

  it("確認しないの行は印を出し、押すと未確認へ戻す。進捗にも数える", () => {
    const { onToggleCheckedLine } = renderPanel({
      checkLineRecords: [{ ...lineTarget, checkedAt: "2026-09-07T12:00:00.000Z", skipped: true }],
    });
    const row = screen.getByRole("checkbox", { name: "「修正を依頼する導線を足す」を確認済みにする（参考）" });
    expect(row.getAttribute("aria-checked")).toBe("mixed");
    expect(screen.getByTestId("release-line-progress").textContent).toContain("確認不要 1");
    fireEvent.click(row);
    expect(onToggleCheckedLine).toHaveBeenCalledWith(lineTarget, "unchecked", "skipped");
  });

  it("リリース作業のPRはチェックを付けず折りたたみに分ける", () => {
    renderPanel({
      entries: [
        entry({
          body: [
            "* 修正を依頼する導線を足す by @m-guchi in guchi-apps/issue-deck#2919",
            "* リリース: release/7 by @bot in guchi-apps/issue-deck#2920",
          ].join("\n"),
        }),
      ],
    });
    expect(screen.getByText("リリース作業のPR 1件（チェック対象外）")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /リリース: release\/7/ })).toBeNull();
    expect(screen.getAllByRole("checkbox", { name: /（参考）/ })).toHaveLength(1);
  });
});

describe("ReleaseHistoryPanel のiOS配布バッジ（#3800）", () => {
  it("配布済みのリリースにだけビルド番号つきのバッジを出す", () => {
    renderPanel({
      entries: [
        entry({ tagName: "v4.78.0", iosDeliveredBuild: 318 }),
        entry({ tagName: "v4.77.0", htmlUrl: "https://github.com/guchi-apps/issue-deck/releases/tag/v4.77.0" }),
      ],
    });
    showAllReleases();
    expect(screen.getAllByText(/TestFlight配布済み/)).toHaveLength(1);
    expect(screen.getByText(/TestFlight配布済み #318/)).toBeTruthy();
  });

  it("取得中はiOS対応リポジトリの状況が無い版にだけ「確認中」を出す（#5214）", () => {
    renderPanel({
      iosStatusLoading: true,
      entries: [
        entry({ repoFullName: "guchi-apps/issue-deck", tagName: "v4.79.0" }),
        entry({ repoFullName: "guchi-apps/issue-deck", tagName: "v4.78.0", iosDeliveredBuild: 318 }),
        entry({ repoFullName: "guchi-apps/clip-hive", tagName: "v1.0.0" }),
      ],
    });
    showAllReleases();
    expect(screen.getAllByText("iOS配布を確認中")).toHaveLength(1);
  });

  it("iOS配布の状況を取れなかったときは案内を1行出す（#5214）", () => {
    renderPanel({ entries: [entry({})], iosStatusError: "iOS配布の状況を取得できませんでした。" });
    expect(screen.getByText("iOS配布の状況を取得できませんでした。")).toBeTruthy();
  });

  it("iOSに自動配布されなかったリリースに「iOS自動配布なし」を出す", () => {
    renderPanel({
      entries: [
        entry({ tagName: "v4.78.0", iosNotDistributed: true }),
        entry({ tagName: "v4.77.0", htmlUrl: "https://github.com/guchi-apps/issue-deck/releases/tag/v4.77.0" }),
      ],
    });
    showAllReleases();
    expect(screen.getAllByText("iOS自動配布なし")).toHaveLength(1);
  });

  it("iOS配布が失敗したリリースにだけ失敗段階つきのバッジを出す", () => {
    renderPanel({
      entries: [
        entry({ tagName: "v4.78.0", iosFailureStage: "アップロード" }),
        entry({ tagName: "v4.77.0", htmlUrl: "https://github.com/guchi-apps/issue-deck/releases/tag/v4.77.0" }),
      ],
    });
    showAllReleases();
    expect(screen.getAllByText(/iOS配布に失敗/)).toHaveLength(1);
    expect(screen.getByText("iOS配布に失敗（アップロード）")).toBeTruthy();
  });
});

describe("ReleaseHistoryPanel のデプロイ失敗版と修正版（#4003）", () => {
  const failed = entry({
    tagName: "v8.34.0",
    htmlUrl: "https://github.com/guchi-apps/issue-deck/tree/v8.34.0",
    publishedAt: "2026-09-06T04:00:00.000Z",
    body: "## What's Changed\n* PR自動修復を繰り返す by @m-guchi in https://github.com/guchi-apps/issue-deck/pull/3980\n",
    deployState: "failed",
    releaseNotes: { status: "ok", changes: ["PRの自動修復を繰り返し実行できるようになりました。"], usage: ["1. 修復ボタンを押します。"] },
    recoveredBy: "v8.34.1",
  });
  const recovery = entry({
    tagName: "v8.34.1",
    body: "## What's Changed\n* マイグレーション失敗を復旧する by @m-guchi in https://github.com/guchi-apps/issue-deck/pull/3997\n",
    carriedOver: [
      {
        tagName: "v8.34.0",
        htmlUrl: failed.htmlUrl,
        deployState: "failed",
        releaseNotes: failed.releaseNotes!,
        body: failed.body,
      },
    ],
  });

  it("修正版は追加した修正と、元版から引き継いだ説明・PRを分けて出し、未確認は1件だけ", () => {
    renderPanel({ entries: [recovery, failed] });
    expect(screen.getByText("復旧のために追加した修正")).toBeTruthy();
    expect(screen.getByText("マイグレーション失敗を復旧する")).toBeTruthy();
    expect(screen.getByText("から引き継いだ変更")).toBeTruthy();
    expect(screen.getByText("PRの自動修復を繰り返し実行できるようになりました。")).toBeTruthy();
    expect(screen.getByText("PR自動修復を繰り返す")).toBeTruthy();
    expect(screen.getByText("未確認 1件")).toBeTruthy();
  });

  it("失敗版は全件表示で読め、デプロイ失敗と後継の版が分かる", () => {
    renderPanel({ entries: [recovery, failed] });
    showAllReleases();
    expect(screen.getAllByText("デプロイ失敗").length).toBeGreaterThan(0);
    expect(screen.getByText(/で本番へ反映されました/)).toBeTruthy();
    expect(screen.getByText("この版に含まれるPR")).toBeTruthy();
    expect(screen.getAllByText("1. 修復ボタンを押します。")).toHaveLength(2);
  });

  it("説明を取得できない失敗版は、空欄にせず理由を出す", () => {
    renderPanel({
      entries: [
        entry({
          tagName: "v9.0.0",
          deployState: "failed",
          releaseNotes: { status: "unavailable", reason: "説明ファイルの取得に失敗しました" },
          body: null,
          bodyUnavailableReason: "この版に含まれるPRの一覧を取得できませんでした",
        }),
      ],
    });
    showAllReleases();
    expect(screen.getByText("説明を取得できませんでした（説明ファイルの取得に失敗しました）")).toBeTruthy();
    expect(screen.getByText("この版に含まれるPRの一覧を取得できませんでした")).toBeTruthy();
    expect(screen.getByText("この版の変更は、まだ本番へ反映されていません。")).toBeTruthy();
  });
});

describe("ReleaseHistoryPanel の候補への導線（#4597）", () => {
  it("候補を持つ版は、RC-nとrevisionを出して物理PRを開く", () => {
    const onOpenPullRequest = vi.fn();
    renderPanel({
      entries: [entry({ releaseCandidate: { sequence: 3, revision: 2, prNumber: 4500 } })],
      onOpenPullRequest,
    });
    fireEvent.click(screen.getByTestId("release-history-candidate-link"));
    expect(screen.getByTestId("release-history-candidate-link").textContent).toContain("RC-3（revision 2）");
    expect(onOpenPullRequest).toHaveBeenCalledWith("guchi-apps/issue-deck#4500");
  });

  it("候補を持たない版には導線を出さない", () => {
    renderPanel();
    expect(screen.queryByTestId("release-history-candidate-link")).toBeNull();
  });
});

describe("ReleaseHistoryPanel の前回の取得結果の表示（#5230）", () => {
  it("前回の取得結果を出している間は帯を出し、確認のボタンとチェックを押させない", () => {
    renderPanel({ freshness: "stale", fetchedAt: "2026-11-06T05:32:00.000Z", isLoading: true });
    expect(screen.getByRole("status").textContent).toContain("前回取得");
    expect((screen.getByRole("button", { name: "確認済みにする" }) as HTMLButtonElement).disabled).toBe(true);
    const checkbox = screen.getByRole("checkbox", { name: "「修正を依頼する導線を足す」を確認済みにする（参考）" });
    expect(checkbox.hasAttribute("disabled")).toBe(true);
  });

  it("確認対象が最新になったら押せるようになり、その他を取得中だと案内する", () => {
    renderPanel({
      freshness: "partial",
      fetchedAt: "2026-11-06T05:35:00.000Z",
      isLoading: true,
      checkLineRecords: [
        {
          repoFullName: "guchi-apps/issue-deck",
          tagName: "v4.78.0",
          lineKey: "guchi-apps/issue-deck#2919",
          checkedAt: "2026-09-07T12:00:00.000Z",
        },
      ],
    });
    expect(screen.getByRole("status").textContent).toContain("確認対象のリポジトリは最新です");
    expect((screen.getByRole("button", { name: "確認済みにする" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    { freshness: "stale" as const, isLoading: true },
    { freshness: "partial" as const, isLoading: true },
    { freshness: "fresh" as const, isLoading: true },
    { freshness: "fresh" as const, isLoading: false },
    { freshness: "fresh" as const, isLoading: false, error: "取得に失敗しました (500)" },
    { freshness: "fresh" as const, isLoading: true, entries: null },
    { freshness: "stale" as const, isLoading: false, entries: null, error: "取得に失敗しました (500)" },
  ])("どの状態でも高さ固定の状態行を1つ置く（#5994: %o）", (props) => {
    renderPanel({ fetchedAt: "2026-11-06T05:35:00.000Z", ...props });
    expect(screen.getByTestId("release-history-status-line").className).toContain("h-6");
  });

  it("失敗は状態行に出し、「詳細」で全文を読める（#5994）", () => {
    renderPanel({ error: "取得に失敗しました (500)", iosStatusError: "iOS配布の状況を取得できませんでした。" });
    expect(screen.getByRole("alert").textContent).toContain("取得に失敗しました (500)");
    fireEvent.click(screen.getByRole("button", { name: "詳細" }));
    expect(screen.getByText("iOS配布の状況を取得できませんでした。")).toBeTruthy();
  });

  it("すべて最新なら帯を出さず、取得時刻だけを出す", () => {
    renderPanel({ freshness: "fresh", fetchedAt: "2026-11-06T05:35:00.000Z" });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText(/最新（.*取得）/)).toBeTruthy();
  });
});
