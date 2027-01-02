// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GithubReferenceNavigationProvider } from "@/components/dashboard/github-reference-navigation";
import { PublishProgressInline, PublishRepositoryScreen, publishScreenState } from "@/components/dashboard/publish/publish-repository-screen";
import type { PublishFlow } from "@/hooks/use-publish-flow";
import type { PublicationView } from "@/lib/publish-flow/types";

afterEach(cleanup);

function publication(extra: Partial<PublicationView> = {}): PublicationView {
  return {
    id: "p1",
    sequence: 3,
    status: "running",
    step: "check",
    branch: "release/3",
    pullRequestNumber: 50,
    version: null,
    reason: null,
    needsConfirm: false,
    autoResume: true,
    merged: false,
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
    startedAt: "2026-11-29T00:00:00Z",
    finishedAt: null,
    checks: [],
    events: [],
    stepTimes: {},
    fixApplied: false,
    ...extra,
  };
}

function flow(pub: PublicationView | null, run = vi.fn()): PublishFlow {
  return { supported: true, loadState: "ready", retry: () => {}, view: { available: true, blocked: null, publication: pub }, busy: false, error: null, run };
}

describe("publishScreenState（#5715）", () => {
  it("進行中・あなたの番は公開の状態、それ以外は未公開の変更の有無で決める", () => {
    expect(publishScreenState(publication(), 0)).toBe("running");
    expect(publishScreenState(publication({ status: "your_turn" }), 0)).toBe("your_turn");
    expect(publishScreenState(publication({ status: "done" }), 0)).toBe("done");
    expect(publishScreenState(publication({ status: "done" }), 2)).toBe("idle");
    expect(publishScreenState(publication({ status: "cancelled" }), 0)).toBe("idle");
    expect(publishScreenState(null, 0)).toBe("idle");
  });
});

describe("PublishProgressInline（#5892）", () => {
  it("あなたの番は状態・いまの工程・n/全工程を1つにまとめて出す", () => {
    render(<PublishProgressInline publication={publication({ status: "your_turn", step: "final", needsConfirm: true })} />);
    const el = screen.getByTestId("publish-progress-inline");
    expect(el.textContent).toContain("あなたの番");
    expect(el.textContent).toContain("マージ前の確認待ち");
    expect(el.textContent).toContain("2/5");
  });

  it("進行中は「進行中」と動いている工程を出す", () => {
    render(<PublishProgressInline publication={publication({ step: "version" })} />);
    const el = screen.getByTestId("publish-progress-inline");
    expect(el.textContent).toContain("進行中");
    expect(el.textContent).toContain("版上げ中");
    expect(el.textContent).toContain("1/5");
  });

  it("公開が動いていないときは何も出さない", () => {
    render(<PublishProgressInline publication={publication({ status: "done" })} />);
    expect(screen.queryByTestId("publish-progress-inline")).toBeNull();
  });
});

describe("PublishRepositoryScreen（#5715）", () => {
  it("公開前は未公開の変更を出し、版は自動のまま「公開する」を送る", () => {
    const run = vi.fn();
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/a"
        flow={flow(null, run)}
        productionVersion="1.4.2"
        pendingChanges={[{ number: 12, title: "画面を直す", mergedAt: null }]}
        titleOf={() => null}
      />,
    );
    expect(screen.getByText("公開前")).toBeTruthy();
    expect(screen.getByText("画面を直す")).toBeTruthy();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "公開する" }));
    // 押しただけでは始めず、自作の確認モーダルを出す（#5908）
    const dialog = screen.getByRole("alertdialog", { name: "公開しますか？" });
    expect(dialog.textContent).toContain("o/a");
    expect(dialog.textContent).toContain("v1.4.2");
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "公開する" }));
    expect(run).toHaveBeenCalledWith("start", { bump: null });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("版上げの準備が足りないリポジトリは理由を出して「公開する」を押せなくする（#6536）", () => {
    const base = flow(null);
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/a"
        flow={{ ...base, view: { available: true, blocked: "版上げの仕組みがありません", publication: null } }}
        productionVersion="1.4.2"
        pendingChanges={[{ number: 12, title: "画面を直す", mergedAt: null }]}
        titleOf={() => null}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe("版上げの仕組みがありません");
    expect(screen.getByRole("button", { name: "公開する" })).toHaveProperty("disabled", true);
  });

  it("自動公開の判定があれば、未公開のPRごとに公開の扱いを出す（#6252）", () => {
    const base = flow(null);
    const withAuto: PublishFlow = {
      ...base,
      view: {
        available: true,
        blocked: null,
        publication: null,
        autoPublish: {
          kind: "wait",
          message: "待機中 — 公開を進めるPR 1件・未公開 2/5件",
          at: "2026-12-12T03:00:00Z",
          pending: 2,
          oldestHours: 1,
          idleForHours: 1,
          intents: [
            { number: 12, intent: "now" },
            { number: 13, intent: "batch" },
          ],
        },
      },
    };
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/a"
        flow={withAuto}
        productionVersion="1.4.2"
        pendingChanges={[
          { number: 13, title: "不具合を直す", mergedAt: null },
          { number: 12, title: "機能を足す", mergedAt: null },
          { number: 11, title: "判定より後に入ったPR", mergedAt: null },
        ]}
        titleOf={() => null}
      />,
    );
    expect(screen.getByTestId("auto-publish-line").textContent).toContain("公開を進めるPR 1件");
    const list = screen.getByRole("list", { name: "未公開の変更" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows[0].textContent).toContain("まとめて公開");
    expect(rows[1].textContent).toContain("公開を進める");
    expect(within(rows[2]).queryByTestId("publish-intent-badge")).toBeNull();
  });

  it("確認モーダルでキャンセルすると公開しない（#5908）", () => {
    const run = vi.fn();
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/a"
        flow={flow(null, run)}
        productionVersion="1.4.2"
        pendingChanges={[{ number: 12, title: "画面を直す", mergedAt: null }]}
        titleOf={() => null}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "公開する" }));
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("進行中は工程と中止を出し、「公開する」は出さない", () => {
    render(
      <PublishRepositoryScreen repositoryFullName="o/a" flow={flow(publication())} productionVersion="1.4.2" pendingChanges={[]} titleOf={() => null} />,
    );
    expect(screen.getByRole("list", { name: "公開の工程" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "中止" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "公開する" })).toBeNull();
  });

  it("確認待ちは担当（承認）の札と主操作を出す（#5867）", () => {
    const run = vi.fn();
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/a"
        flow={flow(publication({ status: "your_turn", step: "final", needsConfirm: true, reason: "確認が必要です" }), run)}
        productionVersion="1.4.2"
        pendingChanges={[]}
        titleOf={() => null}
      />,
    );
    expect(screen.getByTestId("release-journey-owner").textContent).toBe("担当: あなた、承認");
    fireEvent.click(screen.getByRole("button", { name: "確認して公開を続ける" }));
    expect(run).toHaveBeenCalledWith("confirm");
  });

  it("完了は公開した版と内容・起票した作業を出す", () => {
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/a"
        flow={flow(
          publication({
            status: "done",
            version: "1.5.0",
            finishedAt: "2026-11-29T10:00:00Z",
            contents: { pullRequests: [12], issues: [] },
            tasks: [{ kind: "post_release", issueNumber: 90, title: "後で直す", state: null }],
          }),
        )}
        productionVersion="1.5.0"
        pendingChanges={[]}
        titleOf={(n) => (n === 12 ? "画面を直す" : null)}
      />,
    );
    expect(screen.getAllByText("完了").length).toBeGreaterThan(0);
    expect(screen.getByText("v1.5.0 を公開しました")).toBeTruthy();
    expect(screen.getByText("後で直す")).toBeTruthy();
    expect(screen.getByText("公開する変更はありません。")).toBeTruthy();
  });

  it("公開前の手作業をAIが進めている間は聞かず、人の操作が要るときは理由と質問を出す（#6838）", () => {
    const question = {
      id: "q1",
      kind: "manual" as const,
      question: "公開の前に確認する作業があります",
      detail: "- #91 設定を確かめる",
      options: [{ key: "done", label: "完了した", description: "" }],
      recommendation: "done",
      reason: null,
    };
    const show = (extra: Partial<PublicationView>) =>
      render(
        <PublishRepositoryScreen
          repositoryFullName="o/a"
          flow={flow(publication({ question, ...extra }))}
          productionVersion="1.5.0"
          pendingChanges={[]}
          titleOf={() => null}
        />,
      );

    const running = show({ status: "running" });
    expect(screen.queryByRole("group", { name: "質問" })).toBeNull();
    expect(screen.getByTestId("publish-now").textContent).toContain("公開前の確認を実行中");
    running.unmount();

    show({ status: "your_turn", reason: "公開の前に、あなたの操作が必要です。#91: あなたの答えを待っています。" });
    expect(screen.getByRole("group", { name: "質問" })).toBeTruthy();
    expect(screen.getByTestId("publish-now").textContent).toContain("#91: あなたの答えを待っています。");
  });

  it("完了後も、起票した作業が質問待ちなら状態と注記を出す（#6100）", () => {
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/a"
        flow={flow(
          publication({
            status: "done",
            version: "1.5.0",
            finishedAt: "2026-11-29T10:00:00Z",
            tasks: [
              {
                kind: "post_release",
                issueNumber: 90,
                title: "公開後に対応すること（release/3）",
                state: { kind: "question", label: "質問への回答待ち", tone: "needs-user", needsUser: true },
              },
              {
                kind: "manual",
                issueNumber: 91,
                title: "[手作業] VPS: 設定を足す",
                state: { kind: "done", label: "完了", tone: "done", needsUser: false },
              },
            ],
          }),
        )}
        productionVersion="1.5.0"
        pendingChanges={[]}
        titleOf={() => null}
      />,
    );
    const notice = screen.getByTestId("publish-tasks-waiting");
    expect(notice.textContent).toContain("#90 質問への回答待ち");
    expect(notice.textContent).not.toContain("#91");
    const list = screen.getByRole("list", { name: "起票した作業" });
    expect(list.querySelector('[data-task-state="question"]')?.textContent).toBe("質問への回答待ち");
    expect(list.querySelector('[data-task-state="done"]')?.textContent).toBe("完了");
    // 番号だけでなく、題を含む行全体がリンク（#6839）
    expect(within(list).getByRole("link", { name: /#90.*公開後に対応すること/ }).getAttribute("href")).toBe(
      "https://github.com/o/a/issues/90",
    );
  });

  it("人を待っている作業が無ければ注記を出さない（#6100）", () => {
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/a"
        flow={flow(
          publication({
            status: "done",
            finishedAt: "2026-11-29T10:00:00Z",
            tasks: [
              {
                kind: "post_release",
                issueNumber: 90,
                title: "公開後に対応すること（release/3）",
                state: { kind: "running", label: "実行中", tone: "running", needsUser: false },
              },
            ],
          }),
        )}
        productionVersion="1.5.0"
        pendingChanges={[]}
        titleOf={() => null}
      />,
    );
    expect(screen.queryByTestId("publish-tasks-waiting")).toBeNull();
    expect(screen.getByText("実行中")).toBeTruthy();
  });

  it("進行中は公開するPRを、同期PRを除き、外したPRに印を付けて出す（#5904）", () => {
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/r"
        flow={flow(
          publication({
            contents: { pullRequests: [1, 2, 3, 4, 5, 6, 7, 8], issues: [] },
            systemPullRequests: [8],
            droppedPullRequests: [6],
          }),
        )}
        productionVersion="1.4.2"
        pendingChanges={[]}
        titleOf={(n) => `変更${n}`}
      />,
    );
    const box = screen.getByTestId("publish-pull-requests");
    expect(box.textContent).toContain("6件");
    expect(box.textContent).toContain("公開から除外");
    expect(screen.queryByText("変更8")).toBeNull();
    expect(screen.queryByText("変更1")).toBeNull();
    expect(screen.getByRole("link", { name: /変更7/ }).getAttribute("href")).toBe("https://github.com/o/r/pull/7");
    fireEvent.click(screen.getByRole("button", { name: "残り2件も表示" }));
    expect(screen.getByText("変更1")).toBeTruthy();
  });

  it("対象が無い間は公開するPRを出さず、履歴は件数と最新の出来事を開閉の行に出す（#5904）", () => {
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/r"
        flow={flow(publication({ events: [{ message: "点検に合格しました", createdAt: "2026-11-29T00:00:00Z" }] }))}
        productionVersion="1.4.2"
        pendingChanges={[]}
        titleOf={() => null}
      />,
    );
    expect(screen.queryByTestId("publish-pull-requests")).toBeNull();
    const summary = screen.getByTestId("publish-history").querySelector("summary");
    expect(summary?.textContent).toContain("出来事の履歴（1件）");
    expect(summary?.textContent).toContain("点検に合格しました");
  });
});

describe("PublishRepositoryScreen のPR一覧（#6120）", () => {
  it.each([
    ["未公開の変更", publication({ status: "cancelled" })],
    ["公開した内容", publication({ status: "done", contents: { pullRequests: [12], issues: [] } })],
    ["公開するPR", publication({ contents: { pullRequests: [12], issues: [] } })],
  ])("「%s」の行を押すと、画面を移動せずPR詳細を重ねて開く", (name, pub) => {
    const openReference = vi.fn();
    const openPullRequestOverlay = vi.fn();
    render(
      <GithubReferenceNavigationProvider openReference={openReference} openPullRequestOverlay={openPullRequestOverlay}>
        <PublishRepositoryScreen
          repositoryFullName="o/a"
          flow={flow(pub)}
          productionVersion="1.4.2"
          pendingChanges={name === "未公開の変更" ? [{ number: 12, title: "画面を直す", mergedAt: null }] : []}
          titleOf={() => "画面を直す"}
        />
      </GithubReferenceNavigationProvider>,
    );
    const list = screen.getByRole("list", { name, hidden: true });
    fireEvent.click(within(list).getByRole("link", { name: /画面を直す/, hidden: true }));
    expect(openPullRequestOverlay).toHaveBeenCalledWith({ repositoryFullName: "o/a", number: 12, kind: "pull" });
    expect(openReference).not.toHaveBeenCalled();
  });
});

describe("PublishRepositoryScreen の状態欄（#6261）", () => {
  function renderNow(pub: PublicationView, openPullRequestOverlay = vi.fn()) {
    render(
      <GithubReferenceNavigationProvider openReference={vi.fn()} openPullRequestOverlay={openPullRequestOverlay}>
        <PublishRepositoryScreen repositoryFullName="o/a" flow={flow(pub)} productionVersion="1.4.2" pendingChanges={[]} titleOf={() => null} />
      </GithubReferenceNavigationProvider>,
    );
    return within(screen.getByTestId("publish-now"));
  }

  it("「いま・担当・次」を押すと本番PRの詳細を重ねて開く", () => {
    const openPullRequestOverlay = vi.fn();
    const now = renderNow(publication(), openPullRequestOverlay);
    fireEvent.click(now.getByRole("link", { name: /本番PR #50の詳細を開く/ }));
    expect(openPullRequestOverlay).toHaveBeenCalledWith({ repositoryFullName: "o/a", number: 50, kind: "pull" });
  });

  it("本番PRがまだ無い間はリンクにしない", () => {
    expect(renderNow(publication({ pullRequestNumber: null })).queryByRole("link")).toBeNull();
  });
});

describe("PublishRepositoryScreen のiOS配布の欄（#5960）", () => {
  const follows = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  function renderWith(pub: PublicationView) {
    render(
      <PublishRepositoryScreen
        repositoryFullName="o/a"
        flow={flow(pub)}
        productionVersion="1.4.2"
        pendingChanges={[{ number: 12, title: "画面を直す", mergedAt: null }]}
        titleOf={() => null}
        iosStatus={<div data-testid="ios-slot" />}
      />,
    );
    return screen.getByTestId("ios-slot");
  }

  it("公開完了後は、前回の公開の結果と未公開の変更の間に出す", () => {
    const slot = renderWith(publication({ status: "done" }));
    expect(follows(screen.getByTestId("publish-last"), slot)).toBe(true);
    expect(follows(slot, screen.getByRole("list", { name: "未公開の変更" }))).toBe(true);
  });

  it("進行中は、いまの状況と公開するPRの間に出す", () => {
    const slot = renderWith(publication({ contents: { pullRequests: [12], issues: [] } }));
    expect(follows(screen.getByTestId("publish-now"), slot)).toBe(true);
    expect(follows(slot, screen.getByTestId("publish-pull-requests"))).toBe(true);
  });
});

describe("PublishRepositoryScreen の点検チップ（#6537）", () => {
  it("押すと状態と説明文を開き、もう一度押すと閉じる", () => {
    render(
      <PublishRepositoryScreen
        flow={flow(publication({ checks: [{ kind: "integration", state: "waiting", message: "ビルドの結果を待っています" }] }))}
        repositoryFullName="example/sample-app"
        productionVersion="1.0.0"
        pendingChanges={[]}
        titleOf={() => null}
      />,
    );
    const chip = within(screen.getByTestId("publish-checks")).getByRole("button", { name: /統合ビルド/ });
    fireEvent.click(chip);
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("group", { name: "統合ビルドの詳細" }).textContent).toContain("ビルドの結果を待っています");
    fireEvent.click(chip);
    expect(screen.queryByRole("group", { name: "統合ビルドの詳細" })).toBeNull();
  });
});
