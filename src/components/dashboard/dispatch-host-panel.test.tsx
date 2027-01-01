// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CompactHostCardSkeleton,
  DispatchHostPanel,
} from "@/components/dashboard/dispatch-host-panel";
import type { DispatchHostView, DispatchJobView } from "@/lib/dispatch/dispatch-job";
import type { RemoteSessionView } from "@/lib/dispatch/remote-session-rules";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";

const NOW = new Date("2026-08-15T12:00:00.000Z");

function makeHost(overrides: Partial<DispatchHostView> = {}): DispatchHostView {
  return {
    name: "subpc",
    repositories: ["guchi-apps/issue-deck"],
    contractVersion: 2,
    online: true,
    lastSeenAt: NOW.toISOString(),
    sessionControlCapable: true,
    instructionCapable: true,
    manualStepCapable: null,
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
    planReviewSessions: [],
    maxSessions: 12,
    liveSessions: 2,
    metrics: {
      cpuPercent: 34,
      memoryUsedMb: 12_698,
      memoryTotalMb: 32_650,
      diskUsedGb: 219.4,
      diskTotalGb: 468.2,
      swapUsedMb: 1_024,
      swapTotalMb: 8_192,
    },
    launchHold: null,
    checkout: null,
    ...overrides,
  };
}

function makeSelfUpdateJob(overrides: Partial<DispatchJobView> = {}): DispatchJobView {
  return {
    id: "job-1",
    repositoryFullName: "guchi-apps/issue-deck",
    // Issueに紐づかないジョブなので、番号は埋め草の0（#1875）
    issueNumber: 0,
    issueTitle: null,
    issueId: null,
    targetHost: "subpc",
    agent: "claude",
    claudeModel: null,
    kind: "SELF_UPDATE",
    status: "QUEUED",
    message: null,
    instruction: null,
    recovery: false,
    command: null,
    placeholderValues: null,
    resolvedCommand: null,
    manualStepLine: null,
    manualStepRunTarget: "subpc",
    targetJobId: null,
    previewAction: null,
    exitCode: null,
    commandOutput: null,
    codexPairingCode: null,
    codexPairingExpiresAt: null,
    tmuxSessionName: null,
    queuePriority: 0,
    createdAt: NOW.toISOString(),
    claimedAt: null,
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

function makeSession(overrides: Partial<DispatchSessionView> = {}): DispatchSessionView {
  return {
    host: "subpc",
    tmuxSessionName: "issue-deck-issue-1567",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1567,
    issueTitle: "DeskMini上のセッション表示とリソース使用率の表示機能",
    issueId: null,
    state: "ALIVE",
    exitStatus: null,
    firstSeenAt: NOW.toISOString(),
    lastReportedAt: NOW.toISOString(),
    activity: null,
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

// 行に相対時刻（「たった今」）が入るため、現在時刻を固定しないと実行した日で結果が変わる
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

// 区切りを置かず間隔で分けた行は複数の要素にまたがるので、要素の文字列全体で照合する
const textIs = (text: string) => (_: string, element: Element | null) => element?.textContent === text;

describe("DispatchHostPanel", () => {
  it("申告しているホストが無ければ何も出さない", () => {
    const { container } = render(<DispatchHostPanel hosts={[]} sessions={[]} />);
    expect(container.innerHTML).toBe("");
  });

  it("ホスト名・セッション本数・使用率を出す", () => {
    render(<DispatchHostPanel hosts={[makeHost()]} sessions={[]} />);
    expect(screen.getByText("DeskMini")).toBeTruthy();
    expect(screen.getByText("セッション 2/12")).toBeTruthy();
    expect(screen.getByText("34%")).toBeTruthy();
    expect(screen.getByText("39%（12.4 / 31.9 GB）")).toBeTruthy();
    // SWAP（#1624）。メモリが埋まった後の余力はここにしか出ない
    expect(screen.getByText("13%（1.0 / 8.0 GB）")).toBeTruthy();
    expect(screen.getByText("SWAP")).toBeTruthy();
  });

  // SWAPを持たないホスト・SWAPを申告しない古いpollerで0%のメーターを並べると、
  // 「SWAPが空いている」と「SWAPが無い」を見分けられない（#1624）
  it("SWAPが未申告のホストではSWAPの行を出さず、他の3つは出す", () => {
    render(
      <DispatchHostPanel
        hosts={[
          makeHost({
            metrics: {
              cpuPercent: 34,
              memoryUsedMb: 12_698,
              memoryTotalMb: 32_650,
              diskUsedGb: 219.4,
              diskTotalGb: 468.2,
              swapUsedMb: null,
              swapTotalMb: null,
            },
          }),
        ]}
        sessions={[]}
      />,
    );
    expect(screen.queryByText("SWAP")).toBeNull();
    expect(screen.getByText("34%")).toBeTruthy();
    expect(screen.getByText("39%（12.4 / 31.9 GB）")).toBeTruthy();
  });

  // 従来は本数しか出ておらず、その中身は`tmux ls`かops-dashboardでしか見られなかった（#1567）
  it("動いているセッションを番号とタイトルで出す", () => {
    render(<DispatchHostPanel hosts={[makeHost()]} sessions={[makeSession()]} />);
    expect(screen.getByText("#1567 DeskMini上のセッション表示とリソース使用率の表示機能")).toBeTruthy();
    expect(screen.getByText(textIs("issue-deck実行中Claude Codeたった今"))).toBeTruthy();
  });

  it("稼働中の計画レビューを実装セッションと分けて出す", () => {
    render(
      <DispatchHostPanel
        hosts={[
          makeHost({
            planReviewSessions: [
              {
                repositoryFullName: "guchi-apps/issue-deck",
                issueNumber: 3924,
                issueTitle: "実行状況の画面に計画レビューの実行状況を表示してほしい",
                issueId: "issue-3924",
              },
            ],
          }),
        ]}
        sessions={[]}
      />,
    );
    expect(screen.getByText("#3924 実行状況の画面に計画レビューの実行状況を表示してほしい")).toBeTruthy();
    expect(screen.getByText(textIs("issue-deck計画レビュー中"))).toBeTruthy();
  });

  it("計画レビューのジョブがあれば、担当エージェントを色と文字で出す（#5648）", () => {
    const { container } = render(
      <DispatchHostPanel
        hosts={[
          makeHost({
            planReviewSessions: [
              { repositoryFullName: "guchi-apps/issue-deck", issueNumber: 5648, issueTitle: "計画レビュー", issueId: "issue-5648" },
            ],
          }),
        ]}
        sessions={[]}
        jobs={[
          makeSelfUpdateJob({
            kind: "PLAN_REVIEW",
            status: "RUNNING",
            issueNumber: 5648,
            agent: "codex",
            codexModel: "gpt-6.2-sol",
          }),
        ]}
      />,
    );
    expect(screen.getByText(textIs("issue-deck計画レビュー中、Codex CLI（gpt-6.2-sol）"))).toBeTruthy();
    expect(container.querySelector('[data-agent="codex"]')).toBeTruthy();
  });

  // #5655。写しはpollerの申告周期でしか更新されず、1分足らずで終わるレビューは一度も載らなかった
  it("tmuxの写しに無くても、起動済みで指摘が届いていない計画レビューを出す", () => {
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[]}
        jobs={[
          makeSelfUpdateJob({
            kind: "PLAN_REVIEW",
            status: "SUCCEEDED",
            issueNumber: 5654,
            issueTitle: "AI使用料画面",
            claudeModel: "opus",
            claimedAt: NOW.toISOString(),
            finishedAt: NOW.toISOString(),
          }),
        ]}
      />,
    );
    expect(screen.getByText("計画レビュー 1")).toBeTruthy();
    expect(screen.getByText("#5654 AI使用料画面")).toBeTruthy();
    expect(screen.getByText(textIs("issue-deck計画レビュー中、Claude Code（opus）たった今"))).toBeTruthy();
  });

  it("起動待ちの計画レビューを待っている理由と取り消しボタン付きで出す", () => {
    const onCancel = vi.fn();
    render(
      <DispatchHostPanel
        hosts={[
          makeHost({ launchHold: { reason: "CPU", percent: 99, thresholdPercent: 90 } }),
        ]}
        sessions={[]}
        onCancelPlanReview={onCancel}
        jobs={[
          makeSelfUpdateJob({
            id: "plan-review-1",
            kind: "PLAN_REVIEW",
            status: "QUEUED",
            issueNumber: 5660,
            issueTitle: "通知設定",
            // 10分を超えた起動待ち（queued_overdue）でも消さない
            createdAt: new Date(NOW.getTime() - 15 * 60_000).toISOString(),
          }),
        ]}
      />,
    );
    expect(screen.getByText(textIs("issue-deck起動待ち、CPU 99%（上限 90%）のため15分前"))).toBeTruthy();
    screen.getByRole("button", { name: "#5660の計画レビューを取り消す" }).click();
    expect(onCancel).toHaveBeenCalledWith("plan-review-1");
  });

  it("コンパクト表示にも計画レビューの件数を出す", () => {
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[]}
        compact
        jobs={[makeSelfUpdateJob({ kind: "PLAN_REVIEW", status: "QUEUED", issueNumber: 5660 })]}
      />,
    );
    expect(screen.getByText("レビュー 1")).toBeTruthy();
  });

  // #1817。Issue詳細と同じ`describeSessionReap`を通す（同じ状態が画面によって違う言い方に
  // ならないようにする）。理由の1行はここには出さない（行が2倍になるため）
  it("自動終了までの残り時間を行の末尾に足す", () => {
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[
          makeSession({
            activity: "RESPONDED",
            activityAt: NOW.toISOString(),
            reapAt: new Date(NOW.getTime() + 3 * 60_000 + 30_000).toISOString(),
            reapReason: "HANDOFF_PR_OPEN",
          }),
        ]}
      />,
    );
    expect(screen.getByText("あと3分")).toBeTruthy();
    expect(screen.queryByText(/引き渡し済みのため/)).toBeNull();
  });

  it("タイトルが引けなければ番号だけを出す（穴埋めの文言を作らない）", () => {
    render(<DispatchHostPanel hosts={[makeHost()]} sessions={[makeSession({ issueTitle: null })]} />);
    expect(screen.getByText("#1567")).toBeTruthy();
  });

  // Issue詳細のセッション表示（issue-session-status.tsx）と同じ`summarizeIssueSession`を通す。
  // ここで独自の言い方を作ると、同じセッションが画面によって違う状態に見える
  it("入力待ちはその旨とRemote Controlへの導線を出す", () => {
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[
          makeSession({
            activity: "WAITING_INPUT",
            activityAt: NOW.toISOString(),
            remoteControlUrl: "https://claude.ai/code/session_1",
          }),
        ]}
      />,
    );
    expect(screen.getByText(textIs("issue-deck入力を待っていますClaude Codeたった今"))).toBeTruthy();
    expect(screen.getByLabelText("#1567のRemote Controlを開く")).toBeTruthy();
  });

  it("畳んだセッションは出さず、異常終了は出す", () => {
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[
          makeSession({ tmuxSessionName: "a", issueNumber: 1, issueTitle: null, state: "EXITED" }),
          makeSession({
            tmuxSessionName: "b",
            issueNumber: 2,
            issueTitle: null,
            state: "FAILED",
            exitStatus: 1,
          }),
        ]}
      />,
    );
    expect(screen.queryByText("#1")).toBeNull();
    expect(screen.getByText("#2")).toBeTruthy();
    expect(screen.getByText(textIs("issue-deck異常終了Claude Codeたった今"))).toBeTruthy();
  });

  // 0%として並べると、実際には埋まっているホストが空いているように見える
  it("応答していないホストでは使用率も本数も出さず、最後の申告を出す", () => {
    render(<DispatchHostPanel hosts={[makeHost({ online: false })]} sessions={[]} />);
    expect(screen.queryByText("34%")).toBeNull();
    expect(screen.queryByText("セッション 2/12")).toBeNull();
    expect(screen.getByText(/応答していません/)).toBeTruthy();
  });

  /**
   * #1612。**pollerは自分と同じチェックアウトの回収スクリプト・ランチャーを動かす**ため、
   * developへマージしただけでは効かない。効いていないことに気付く手掛かりがどこにも無く、
   * 実際に97コミット遅れたまま#1454・#1541が一度も働いていなかった。
   */
  it("動かしているスクリプトの版と、developからの遅れを出す", () => {
    render(
      <DispatchHostPanel
        hosts={[
          makeHost({
            checkout: {
              commit: "fbb809d",
              startedCommit: "fbb809d",
              branch: "develop",
              committedAt: NOW.toISOString(),
              behindCount: 97,
              fetchedAt: NOW.toISOString(),
            },
          }),
        ]}
        sessions={[]}
      />,
    );
    expect(screen.getByText("スクリプト develop fbb809d")).toBeTruthy();
    expect(screen.getByText(textIs("97コミット遅れ（たった今）"))).toBeTruthy();
  });

  it("版を申告していない古いpollerではその行を出さない", () => {
    render(<DispatchHostPanel hosts={[makeHost()]} sessions={[]} />);
    expect(screen.queryByText(/スクリプト/)).toBeNull();
  });

  it("使用率を申告していない古いpollerではメーターを出さない", () => {
    render(<DispatchHostPanel hosts={[makeHost({ metrics: null })]} sessions={[]} />);
    expect(screen.queryByText("34%")).toBeNull();
    expect(screen.getByText("セッション 2/12")).toBeTruthy();
  });

  // 画面に出ているIssueを開くのに、一覧へ戻って番号で探し直す必要があった（#1625）
  it("Issueのidが引けていれば、タイトルを押してそのIssueを開ける", () => {
    const onOpenIssue = vi.fn();
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[makeSession({ issueId: "issue-1567" })]}
        onOpenIssue={onOpenIssue}
      />,
    );

    const button = screen.getByLabelText(
      "#1567 DeskMini上のセッション表示とリソース使用率の表示機能をissue-deckで開く",
    );
    button.click();
    expect(onOpenIssue).toHaveBeenCalledWith("issue-1567");
  });

  // 同期前・GitHub Appを外したリポジトリではidが引けない。押しても何も起きないリンクは出さない
  it("Issueのidが引けていない行はリンクにしない", () => {
    const onOpenIssue = vi.fn();
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[makeSession({ issueId: null })]}
        onOpenIssue={onOpenIssue}
      />,
    );

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("#1567 DeskMini上のセッション表示とリソース使用率の表示機能")).toBeTruthy();
  });

  // スマホのホーム画面など、遷移先を持たない置き方でも表示だけは従来どおり出す
  it("遷移の受け取り手が無ければタイトルはただの文字列のまま", () => {
    render(
      <DispatchHostPanel hosts={[makeHost()]} sessions={[makeSession({ issueId: "issue-1567" })]} />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("ホストが2台以上なら、それぞれのセッションを自分のカードの下に出す", () => {
    render(
      <DispatchHostPanel
        hosts={[makeHost(), makeHost({ name: "mainpc", metrics: null })]}
        sessions={[
          makeSession({ tmuxSessionName: "a", issueNumber: 1, issueTitle: null }),
          makeSession({ tmuxSessionName: "b", issueNumber: 2, issueTitle: null, host: "mainpc" }),
        ]}
      />,
    );
    expect(screen.getByText("DeskMini")).toBeTruthy();
    expect(screen.getByText("mainpc")).toBeTruthy();
    expect(screen.getByText("#1")).toBeTruthy();
    expect(screen.getByText("#2")).toBeTruthy();
  });

  // 縮めた版（#1933）。スマホのホームだけがこれを使う
  describe("compact（#1933）", () => {
    it("使用率を横並びの4列で出し、実数は落とす", () => {
      const { container } = render(<DispatchHostPanel hosts={[makeHost()]} sessions={[]} compact />);

      expect(container.querySelector(".grid-cols-4")).toBeTruthy();
      expect(screen.getByText("34%")).toBeTruthy();
      // 実数（`39%（12.4 / 31.9 GB）`）は4列に入れると読める字幅にならないので割合だけにする
      expect(screen.getByText("39%")).toBeTruthy();
      expect(screen.queryByText("39%（12.4 / 31.9 GB）")).toBeNull();
      expect(screen.getByText("稼働 2/12")).toBeTruthy();
    });

    it("SWAPが未申告のホストでは3列にする（0%の枠を置かない）", () => {
      const { container } = render(
        <DispatchHostPanel
          hosts={[
            makeHost({
              metrics: {
                cpuPercent: 34,
                memoryUsedMb: 12_698,
                memoryTotalMb: 32_650,
                diskUsedGb: 219.4,
                diskTotalGb: 468.2,
                swapUsedMb: null,
                swapTotalMb: null,
              },
            }),
          ]}
          sessions={[]}
          compact
        />,
      );

      expect(container.querySelector(".grid-cols-3")).toBeTruthy();
      expect(screen.queryByText("SWAP")).toBeNull();
    });

    // 件数の印を右寄せの縮まない1行に並べると画面外へはみ出した（#5675）
    it("件数の印は折り返せる並びに置く", () => {
      render(
        <DispatchHostPanel hosts={[makeHost()]} sessions={[]} queuedCounts={{ subpc: 1 }} compact />,
      );

      const row = screen.getByText("順番 1").parentElement;
      expect(row?.classList.contains("flex-wrap")).toBe(true);
      expect(row?.classList.contains("shrink-0")).toBe(false);
    });

    // 同じ一覧をヘッダーの実行状況シートが持っているので、ホームには出さない（#1933）
    it("動いているセッションを出さない", () => {
      render(<DispatchHostPanel hosts={[makeHost()]} sessions={[makeSession()]} compact />);

      expect(
        screen.queryByText("#1567 DeskMini上のセッション表示とリソース使用率の表示機能"),
      ).toBeNull();
    });

    /**
     * 一覧を落とすと、シートを開くべきときを示すものがホームから消える（本数は本数でしかなく、
     * ホームの「実行中」はIssueの件数）。入力待ちだけは見出しに残す
     */
    it("入力待ちのセッションがあれば本数を見出しに残す", () => {
      render(
        <DispatchHostPanel
          hosts={[makeHost()]}
          sessions={[
            makeSession({ tmuxSessionName: "a", activity: "WAITING_INPUT", activityAt: NOW.toISOString() }),
            makeSession({ tmuxSessionName: "b" }),
          ]}
          compact
        />,
      );

      expect(screen.getByText("入力 1")).toBeTruthy();
    });

    it("入力待ちが無ければ印を出さない", () => {
      render(<DispatchHostPanel hosts={[makeHost()]} sessions={[makeSession()]} compact />);

      expect(screen.queryByText(/入力 /)).toBeNull();
    });

    it("スクリプトの版は遅れているときだけ出す", () => {
      const latest = render(
        <DispatchHostPanel
          hosts={[
            makeHost({
              checkout: {
                commit: "fbb809d",
                startedCommit: "fbb809d",
                branch: "develop",
                committedAt: NOW.toISOString(),
                behindCount: 0,
                fetchedAt: NOW.toISOString(),
              },
            }),
          ]}
          sessions={[]}
          compact
        />,
      );
      expect(screen.queryByText(/スクリプト/)).toBeNull();
      latest.unmount();

      render(
        <DispatchHostPanel
          hosts={[
            makeHost({
              checkout: {
                commit: "fbb809d",
                startedCommit: "fbb809d",
                branch: "develop",
                committedAt: NOW.toISOString(),
                behindCount: 97,
                fetchedAt: NOW.toISOString(),
              },
            }),
          ]}
          sessions={[]}
          compact
        />,
      );
      expect(screen.getByText("スクリプト develop fbb809d")).toBeTruthy();
      expect(screen.getByText("97コミット遅れ")).toBeTruthy();
    });

    it("受け取り手を渡すと、カード全体が実行状況を開くボタンになる", () => {
      const onOpenDetail = vi.fn();
      render(
        <DispatchHostPanel
          hosts={[makeHost()]}
          sessions={[]}
          compact
          onOpenDetail={onOpenDetail}
        />,
      );

      screen.getByRole("button", { name: "DeskMiniの実行状況を開く" }).click();
      expect(onOpenDetail).toHaveBeenCalledTimes(1);
    });

    // 「更新して再起動」はシート側の担当（カード全体がボタンなので中にボタンを重ねられない）
    it("遅れていても更新のボタンは出さない", () => {
      render(
        <DispatchHostPanel
          hosts={[
            makeHost({
              selfUpdateCapable: true,
              previewCapable: null,
              rebootCapable: null,
              reboot: null,
              previewRepositories: null,
              preview: null,
              checkout: {
                commit: "7b71764",
                startedCommit: "7b71764",
                branch: "develop",
                committedAt: NOW.toISOString(),
                behindCount: 31,
                fetchedAt: NOW.toISOString(),
              },
            }),
          ]}
          sessions={[]}
          compact
          onRequestSelfUpdate={vi.fn()}
          onOpenDetail={() => {}}
        />,
      );

      expect(screen.queryByRole("button", { name: "更新して再起動" })).toBeNull();
    });
  });

  /**
   * 取得できるまでのあいだ、縮めた版と同じ高さで場所を取るスケルトン（#2090）。
   * **高さが揃っていることがこの部品の目的**なので、実物と同じ組み方で描けているかを見る。
   */
  describe("CompactHostCardSkeleton（#2090）", () => {
    /**
     * **高さを決めているクラスが実物と1つずつ一致することを見る。**
     * 縮めた版の高さは固定値ではなく、文字サイズ（`text-xs`・`text-[10px]`など＝行の高さ）と
     * 余白（`p-2`・`mt-2`・`gap-*`・`h-1`）の積み上げで決まる。片方だけを直すと、
     * 見た目には気付かないまま差し替えの瞬間に行が動くので、ここで並べて突き合わせる。
     */
    it("高さを決めるクラスが実物と一致する", () => {
      const HEIGHT_CLASS =
        /^(?:text-(?:xs|sm|base|\[[\d.]+px\])|mt-\d|p-\d|gap-[\d.]+|size-[\d.]+|h-\d)$/;
      // 数えるのはカード1枚の中だけ。`DispatchHostPanel`が複数枚を縦に積むための
      // `gap-2`はカードの外側の話で、1枚しか描かないスケルトンには無くてよい
      const cardOf = (container: Element) => {
        const card = container.querySelector(".rounded-md.border.p-2");
        if (!card) throw new Error("カードが見つからない");
        return card;
      };
      const collect = (card: Element) =>
        [card, ...Array.from(card.querySelectorAll<HTMLElement>("*"))]
          .flatMap((el) => Array.from(el.classList))
          .filter((name) => HEIGHT_CLASS.test(name))
          .sort();

      // 山括弧（`size-3.5`）は`onOpenDetail`を渡したときだけ付く飾りで、行の高さ
      // （`text-[11px]`の16.5px）より小さい。突き合わせの邪魔になるので渡さずに描く
      const real = render(<DispatchHostPanel hosts={[makeHost()]} sessions={[]} compact />);
      const realClasses = collect(cardOf(real.container));
      real.unmount();

      const { container } = render(<CompactHostCardSkeleton />);

      expect(collect(cardOf(container))).toEqual(realClasses);
      expect(realClasses.length).toBeGreaterThan(0);
    });

    it("count枚ぶんを実物と同じ縦積みで描く（#5573）", () => {
      const { container } = render(<CompactHostCardSkeleton count={2} />);
      expect(screen.getAllByTestId("dispatch-host-skeleton")).toHaveLength(2);
      expect(container.firstElementChild?.className).toBe("flex flex-col gap-2");

      const real = render(
        <DispatchHostPanel
          hosts={[makeHost({ name: "macmini" }), makeHost()]}
          sessions={[]}
          compact
        />,
      );
      expect(real.container.firstElementChild?.className).toBe("flex flex-col gap-2");
    });

    it("中身は読み上げず、読み込み中であることだけを渡す", () => {
      render(<CompactHostCardSkeleton />);

      expect(screen.getByRole("status").textContent).toBe("ホストの状態を読み込み中");
      // 帯の下に敷いた文字（`サブPC`・`CPU`など）は幅を実物へ合わせるためだけのものなので、
      // まとめて`aria-hidden`の中へ入れる
      expect(screen.getByText("CPU").closest("[aria-hidden]")).toBeTruthy();
      expect(screen.getByText("DeskMini").closest("[aria-hidden]")).toBeTruthy();
    });
  });

  /**
   * #1875で入れたボタンは、押しても画面に何も出なかった（#1927）。積めなかった理由も、
   * pollerが返した失敗も捨てられており、`SELF_UPDATE`は実行キューの一覧にも出ないため、
   * 「反応しない」以外の見え方が無かった。
   */
  describe("更新して再起動（#1875・#1927）", () => {
    const BEHIND = makeHost({
      selfUpdateCapable: true,
      previewCapable: null,
      rebootCapable: null,
      reboot: null,
      previewRepositories: null,
      preview: null,
      checkout: {
        commit: "7b71764",
        startedCommit: "7b71764",
        branch: "develop",
        committedAt: NOW.toISOString(),
        behindCount: 31,
        fetchedAt: NOW.toISOString(),
      },
    });

    it("最新でも「poller を再起動」が出て、確認を通した1回だけ積む（#5557）", async () => {
      const onRequestSelfUpdate = vi.fn().mockResolvedValue({ ok: true });
      render(
        <DispatchHostPanel
          hosts={[
            {
              ...BEHIND,
              liveSessions: 2,
              checkout: { ...BEHIND.checkout!, behindCount: 0 },
            },
          ]}
          sessions={[]}
          onRequestSelfUpdate={onRequestSelfUpdate}
        />,
      );

      expect(screen.queryByRole("button", { name: "更新して再起動" })).toBeNull();
      await act(async () => {
        screen.getByRole("button", { name: "常駐プログラムを再起動" }).click();
      });
      // 確認の段階ではまだ積まない。セッション数と「止まらない」旨を出す
      expect(onRequestSelfUpdate).not.toHaveBeenCalled();
      expect(screen.getByText(/2本/)).toBeTruthy();
      expect(screen.getByText(/このホストに常駐し/)).toBeTruthy();
      await act(async () => {
        screen.getByRole("button", { name: "再起動する" }).click();
      });
      expect(onRequestSelfUpdate).toHaveBeenCalledWith("subpc");
    });

    it("ボタンはホスト名の行に置く（#6010）", () => {
      render(<DispatchHostPanel hosts={[BEHIND]} sessions={[]} onRequestSelfUpdate={vi.fn()} />);

      const button = screen.getByRole("button", { name: "更新して再起動" });
      expect(button.parentElement?.textContent).toContain("セッション");
    });

    it("押すとホスト名を渡して更新を積む", async () => {
      const onRequestSelfUpdate = vi.fn().mockResolvedValue({ ok: true });
      render(
        <DispatchHostPanel
          hosts={[BEHIND]}
          sessions={[]}
          onRequestSelfUpdate={onRequestSelfUpdate}
        />,
      );

      await act(async () => {
        screen.getByRole("button", { name: "更新して再起動" }).click();
      });
      expect(onRequestSelfUpdate).toHaveBeenCalledWith("subpc");
    });

    it("積めなかった理由をボタンの下に出す", async () => {
      const onRequestSelfUpdate = vi
        .fn()
        .mockResolvedValue({ ok: false, message: "subpc の更新は既に積まれています。" });
      render(
        <DispatchHostPanel
          hosts={[BEHIND]}
          sessions={[]}
          onRequestSelfUpdate={onRequestSelfUpdate}
        />,
      );

      await act(async () => {
        screen.getByRole("button", { name: "更新して再起動" }).click();
      });
      expect(screen.getByText("subpc の更新は既に積まれています。")).toBeTruthy();
    });

    // pull型で届くまで数秒〜30秒あり、その間に何も出ないと押し直される
    it("積んだ更新が届くまでの間はその旨を出し、押せなくする", () => {
      render(
        <DispatchHostPanel
          hosts={[BEHIND]}
          sessions={[]}
          jobs={[makeSelfUpdateJob()]}
          onRequestSelfUpdate={vi.fn()}
        />,
      );

      expect(screen.getByText("更新を積みました（届くまで数秒〜30秒）")).toBeTruthy();
      expect(screen.getByRole("button", { name: "更新して再起動" }).hasAttribute("disabled")).toBe(
        true,
      );
    });

    // 届いた後の失敗はpollerからしか返らない。ここに出さないと画面のどこにも出ない
    it("pollerが返した失敗の理由を出す", () => {
      render(
        <DispatchHostPanel
          hosts={[BEHIND]}
          sessions={[]}
          jobs={[
            makeSelfUpdateJob({
              status: "FAILED",
              message: "作業ツリーに未コミットの変更があります。手元で確認してください。",
              finishedAt: NOW.toISOString(),
            }),
          ]}
          onRequestSelfUpdate={vi.fn()}
        />,
      );

      expect(
        screen.getByText(
          "更新できませんでした: 作業ツリーに未コミットの変更があります。手元で確認してください。",
        ),
      ).toBeTruthy();
    });

    // 更新に成功すると遅れは0になるが、そこでボタンごと消すと押した結果が読めないまま終わる
    it("遅れが解消していても、直前の更新の結果は出す", () => {
      render(
        <DispatchHostPanel
          hosts={[
            makeHost({
              selfUpdateCapable: true,
              previewCapable: null,
              rebootCapable: null,
              reboot: null,
              previewRepositories: null,
              preview: null,
              checkout: {
                commit: "fbb809d",
                startedCommit: "fbb809d",
                branch: "develop",
                committedAt: NOW.toISOString(),
                behindCount: 0,
                fetchedAt: NOW.toISOString(),
              },
            }),
          ]}
          sessions={[]}
          jobs={[
            makeSelfUpdateJob({
              status: "SUCCEEDED",
              message: "7b71764 → fbb809d へ更新しました。再起動します。",
              finishedAt: NOW.toISOString(),
            }),
          ]}
          onRequestSelfUpdate={vi.fn()}
        />,
      );

      expect(screen.getByText("7b71764 → fbb809d へ更新しました。再起動します。")).toBeTruthy();
    });

    it("遅れておらず積んだ更新も無ければボタンを出さない", () => {
      render(
        <DispatchHostPanel
          hosts={[
            makeHost({
              selfUpdateCapable: true,
              previewCapable: null,
              rebootCapable: null,
              reboot: null,
              previewRepositories: null,
              preview: null,
              checkout: {
                commit: "fbb809d",
                startedCommit: "fbb809d",
                branch: "develop",
                committedAt: NOW.toISOString(),
                behindCount: 0,
                fetchedAt: NOW.toISOString(),
              },
            }),
          ]}
          sessions={[]}
          onRequestSelfUpdate={vi.fn()}
        />,
      );

      expect(screen.queryByRole("button", { name: "更新して再起動" })).toBeNull();
    });

    /**
     * #2815。`git pull`だけではプロセスの中身が入れ替わらないので、遅れが0に戻っても古い
     * コードが走り続ける。`SELF_UPDATE`は追い付いていても`exec`で入れ替わるため、
     * この状態もこのボタン1つで解ける。
     */
    it("遅れていなくても、pollerが古いコードのまま走っていれば出す", () => {
      render(
        <DispatchHostPanel
          hosts={[
            makeHost({
              selfUpdateCapable: true,
              previewCapable: null,
              rebootCapable: null,
              reboot: null,
              previewRepositories: null,
              preview: null,
              checkout: {
                commit: "6f54ae5",
                startedCommit: "6e4a38e",
                branch: "develop",
                committedAt: NOW.toISOString(),
                behindCount: 0,
                fetchedAt: NOW.toISOString(),
              },
            }),
          ]}
          sessions={[]}
          onRequestSelfUpdate={vi.fn()}
        />,
      );

      expect(screen.getByText("スクリプト develop 6f54ae5")).toBeTruthy();
      expect(screen.getByText(textIs("再起動待ち（起動時 6e4a38e で動作中、たった今）"))).toBeTruthy();
      expect(screen.getByRole("button", { name: "更新して再起動" })).toBeTruthy();
    });

    // 申告していないpollerへ配っても、未知の種別として失敗するだけ
    it("更新に対応していないpollerには出さない", () => {
      render(
        <DispatchHostPanel
          hosts={[makeHost({ selfUpdateCapable: null, checkout: BEHIND.checkout })]}
          sessions={[]}
          onRequestSelfUpdate={vi.fn()}
        />,
      );

      expect(screen.queryByRole("button", { name: "更新して再起動" })).toBeNull();
    });
  });
  describe("ホストごとの再起動（#2496）", () => {
    /** 再起動が要る（`/var/run/reboot-required`が立っている）ホスト */
    const NEEDS_REBOOT = makeHost({
      rebootCapable: true,
      liveSessions: 0,
      reboot: {
        required: true,
        requiredSince: new Date(NOW.getTime() - 9 * 24 * 60 * 60 * 1000).toISOString(),
        bootedAt: new Date(NOW.getTime() - 13 * 24 * 60 * 60 * 1000).toISOString(),
      },
    });

    function rebootJob(overrides: Partial<DispatchJobView> = {}): DispatchJobView {
      return makeSelfUpdateJob({ id: "reboot-1", kind: "REBOOT", ...overrides });
    }

    it("確認を挟んでから、ホスト名を渡して積む", async () => {
      const onRequestReboot = vi.fn().mockResolvedValue({ ok: true });
      render(
        <DispatchHostPanel
          hosts={[NEEDS_REBOOT]}
          sessions={[]}
          onRequestReboot={onRequestReboot}
        />,
      );

      // いつから落としていないか・なぜ落とすのかが行に出る
      expect(screen.getByText("再起動 稼働 13日")).toBeTruthy();

      await act(async () => {
        screen.getByRole("button", { name: "再起動する" }).click();
      });
      // **押し間違えても戻せない操作なので、1回目の押下では積まない**
      expect(onRequestReboot).not.toHaveBeenCalled();
      expect(screen.getByText(/OSごと落とします/)).toBeTruthy();

      await act(async () => {
        screen.getByRole("button", { name: "再起動する" }).click();
      });
      expect(onRequestReboot).toHaveBeenCalledWith("subpc");
    });

    it("セッションが走っていれば押せず、理由をボタンの下に出す", () => {
      render(
        <DispatchHostPanel
          hosts={[makeHost({ ...NEEDS_REBOOT, liveSessions: 3 })]}
          sessions={[]}
          onRequestReboot={vi.fn()}
        />,
      );

      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "再起動する" }).disabled,
      ).toBe(true);
      expect(screen.getByText(/セッションが走っている間は押せません/)).toBeTruthy();
    });

    it("積めなかった理由をボタンの下に出す", async () => {
      const onRequestReboot = vi
        .fn()
        .mockResolvedValue({ ok: false, message: "subpc の再起動は既に積まれています。" });
      render(
        <DispatchHostPanel
          hosts={[NEEDS_REBOOT]}
          sessions={[]}
          onRequestReboot={onRequestReboot}
        />,
      );

      await act(async () => {
        screen.getByRole("button", { name: "再起動する" }).click();
      });
      await act(async () => {
        screen.getByRole("button", { name: "再起動する" }).click();
      });
      expect(screen.getByText("subpc の再起動は既に積まれています。")).toBeTruthy();
    });

    // **`REBOOT`は実行キューの一覧に出ない**（起動ジョブでも制御ジョブでもない）。
    // ここに出さないと、pollerが返した失敗が画面のどこにも現れない（#1927と同じ罠）
    it("pollerが返した失敗をボタンの下に出す", () => {
      render(
        <DispatchHostPanel
          hosts={[NEEDS_REBOOT]}
          sessions={[]}
          jobs={[
            rebootJob({
              status: "FAILED",
              message: "セッションが2本走っています。",
              finishedAt: NOW.toISOString(),
            }),
          ]}
          onRequestReboot={vi.fn()}
        />,
      );

      expect(screen.getByText(/セッションが2本走っています。/)).toBeTruthy();
    });

    it("積んだ後は押し直させず、起動を止めていることを出す", () => {
      render(
        <DispatchHostPanel
          hosts={[NEEDS_REBOOT]}
          sessions={[]}
          jobs={[rebootJob()]}
          onRequestReboot={vi.fn()}
        />,
      );

      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "再起動する" }).disabled,
      ).toBe(true);
      expect(screen.getByText(/新しいセッションの起動を止めています/)).toBeTruthy();
    });

    // **落とす理由が無いときに、取り返しのつかないボタンを並べ続けない**（#52の結論とも揃う）
    it("再起動が要らないホストにはボタンを出さない", () => {
      render(
        <DispatchHostPanel
          hosts={[
            makeHost({
              ...NEEDS_REBOOT,
              reboot: { required: false, requiredSince: null, bootedAt: NOW.toISOString() },
            }),
          ]}
          sessions={[]}
          onRequestReboot={vi.fn()}
        />,
      );

      expect(screen.queryByRole("button", { name: "再起動する" })).toBeNull();
    });

    it("対応していないpollerにはボタンを出さない", () => {
      render(
        <DispatchHostPanel
          hosts={[makeHost({ ...NEEDS_REBOOT, rebootCapable: null })]}
          sessions={[]}
          onRequestReboot={vi.fn()}
        />,
      );

      expect(screen.queryByRole("button", { name: "再起動する" })).toBeNull();
    });
  });

  describe("メモリ・SWAPの逼迫による起動の見送り（#2095）", () => {
    const HOLD = { reason: "MEMORY", percent: 92.3, thresholdPercent: 85 } as const;

    it("見送っていることと、判断に使った使用率を出す", () => {
      render(<DispatchHostPanel hosts={[makeHost({ launchHold: HOLD })]} sessions={[]} />);

      expect(
        screen.getByText("メモリ 92%（上限 85%）のため、新しいセッションの起動を見送っています"),
      ).toBeTruthy();
    });

    // ホームで「実行中」が増えないことに気付くのがいちばん早く、そこに理由が無いと
    // 結局サブPCを見に行くことになる
    it("縮めた版（スマホのホーム）にも出す", () => {
      render(<DispatchHostPanel hosts={[makeHost({ launchHold: HOLD })]} sessions={[]} compact />);

      expect(
        screen.getByText("メモリ 92%（上限 85%）のため、新しいセッションの起動を見送っています"),
      ).toBeTruthy();
    });

    it("見送っていなければ何も出さない", () => {
      render(<DispatchHostPanel hosts={[makeHost()]} sessions={[]} />);

      expect(screen.queryByText(/起動を見送っています/)).toBeNull();
    });
  });
});

describe("セッション終了（#4881）", () => {
  it("行の終了ボタンは確認を挟んでから終了を送る", async () => {
    const onClose = vi.fn().mockResolvedValue({ ok: true });
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[makeSession({ activity: "RESPONDED", activityAt: NOW.toISOString() })]}
        onCloseSession={onClose}
      />,
    );
    act(() => screen.getByRole("button", { name: "#1567のセッションを終了する" }).click());
    expect(onClose).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog");
    await act(async () => within(dialog).getByRole("button", { name: "セッション終了" }).click());
    expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ tmuxSessionName: "issue-deck-issue-1567" }));
  });

  it("導線を渡さない・終了に対応していないホストではボタンを出さない", () => {
    const { unmount } = render(<DispatchHostPanel hosts={[makeHost()]} sessions={[makeSession()]} />);
    expect(screen.queryByRole("button", { name: "#1567のセッションを終了する" })).toBeNull();
    unmount();
    render(
      <DispatchHostPanel
        hosts={[makeHost({ sessionControlCapable: null })]}
        sessions={[makeSession()]}
        onCloseSession={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "#1567のセッションを終了する" })).toBeNull();
  });

  it("終了を積めなかったときは理由を行に出す", async () => {
    const onClose = vi.fn().mockResolvedValue({ ok: false, message: "DeskMiniがオフラインです。" });
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[makeSession({ activity: "RESPONDED", activityAt: NOW.toISOString() })]}
        onCloseSession={onClose}
      />,
    );
    act(() => screen.getByRole("button", { name: "#1567のセッションを終了する" }).click());
    await act(async () =>
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "セッション終了" }).click(),
    );
    expect(screen.getByText("DeskMiniがオフラインです。")).toBeTruthy();
  });
});

describe("リモートセッション（#4836）", () => {
  function makeRemote(overrides: Partial<RemoteSessionView> = {}): RemoteSessionView {
    return {
      id: "remote-1",
      repositoryFullName: "guchi-apps/myroom",
      host: "subpc",
      tmuxSessionName: "myroom-remote-abcdefgh",
      status: "running",
      remoteControlUrl: "https://claude.ai/code/session_x",
      failureMessage: null,
      stopping: false,
      createdAt: new Date(NOW.getTime() - 35 * 60_000).toISOString(),
      lastSeenAt: NOW.toISOString(),
      ...overrides,
    };
  }

  it("ホストカードの最下段に、本数と上限・状態・開く導線を出す", () => {
    const onOpen = vi.fn();
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[]}
        remoteSessions={[
          makeRemote(),
          makeRemote({ id: "remote-2", repositoryFullName: "guchi-apps/car-care", status: "starting", remoteControlUrl: null }),
          makeRemote({ id: "remote-3", status: "ended" }),
        ]}
        onOpenRemoteSessions={onOpen}
      />,
    );
    expect(screen.getByText("リモートセッション 2/3")).toBeTruthy();
    expect(screen.getByText("myroom")).toBeTruthy();
    expect(screen.getByText(/^稼働中/)).toBeTruthy();
    expect(screen.getByText(/^起動中/)).toBeTruthy();
    // URLが届いているものだけにClaude Codeアプリへの出口を出す
    expect(screen.getAllByLabelText(/Claude Codeアプリで開く$/)).toHaveLength(1);
    act(() => screen.getByRole("button", { name: "画面を開く" }).click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("終了ジョブを待っている間は「終了中」と出す", () => {
    render(<DispatchHostPanel hosts={[makeHost()]} sessions={[]} remoteSessions={[makeRemote({ stopping: true })]} />);
    expect(screen.getByText(/^終了中/)).toBeTruthy();
    // 導線を渡さなければボタンは出さない
    expect(screen.queryByRole("button", { name: "画面を開く" })).toBeNull();
  });

  it("終了ボタンは確認を挟んでから終了を送る（#4845）", async () => {
    const onStop = vi.fn().mockResolvedValue({ ok: true });
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[]}
        remoteSessions={[makeRemote()]}
        onStopRemoteSession={onStop}
      />,
    );
    act(() => screen.getByRole("button", { name: "myroomのリモートセッションを終了する" }).click());
    // 押しただけでは送らない
    expect(onStop).not.toHaveBeenCalled();
    act(() => screen.getByRole("button", { name: "やめる" }).click());
    expect(screen.queryByRole("button", { name: "終了する" })).toBeNull();

    act(() => screen.getByRole("button", { name: "myroomのリモートセッションを終了する" }).click());
    await act(async () => screen.getByRole("button", { name: "終了する" }).click());
    expect(onStop).toHaveBeenCalledWith("remote-1");
    expect(screen.queryByRole("button", { name: "終了する" })).toBeNull();
  });

  it("終了を積めなかったときは理由を行の下に出す", async () => {
    const onStop = vi.fn().mockResolvedValue({ ok: false, message: "DeskMiniがオフラインのため終了できません。" });
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[]}
        remoteSessions={[makeRemote()]}
        onStopRemoteSession={onStop}
      />,
    );
    act(() => screen.getByRole("button", { name: "myroomのリモートセッションを終了する" }).click());
    await act(async () => screen.getByRole("button", { name: "終了する" }).click());
    expect(screen.getByText("DeskMiniがオフラインのため終了できません。")).toBeTruthy();
  });

  it("終了中の行の終了ボタンは押せない・受け取り手が無ければボタンを出さない", () => {
    const { unmount } = render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[]}
        remoteSessions={[makeRemote({ stopping: true })]}
        onStopRemoteSession={vi.fn()}
      />,
    );
    const button = screen.getByRole("button", { name: "myroomのリモートセッションを終了する" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    unmount();
    render(<DispatchHostPanel hosts={[makeHost()]} sessions={[]} remoteSessions={[makeRemote()]} />);
    expect(screen.queryByRole("button", { name: /リモートセッションを終了する$/ })).toBeNull();
  });

  it("別のホストのもの・動いているものが無いときは小見出しごと出さない", () => {
    render(
      <DispatchHostPanel hosts={[makeHost()]} sessions={[]} remoteSessions={[makeRemote({ host: "mainpc" })]} />,
    );
    expect(screen.queryByText(/^リモートセッション/)).toBeNull();
  });

  it("縮めた版の見出しに本数だけを出す", () => {
    render(<DispatchHostPanel hosts={[makeHost()]} sessions={[]} remoteSessions={[makeRemote()]} compact />);
    expect(screen.getByText("リモート 1")).toBeTruthy();
    expect(screen.queryByText("myroom")).toBeNull();
  });
});

// 本番リリース（#5830）
describe("DispatchHostPanel の本番リリース", () => {
  it("そのホストのジョブを担当のモデル付きで出す", () => {
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[makeSession({ models: ["claude-sonnet-5-5"] })]}
        releaseRows={[
          {
            jobId: "job-release",
            repositoryFullName: "guchi-apps/issue-deck",
            host: "subpc",
            queued: false,
            title: "issue-deck 公開 #31",
            stage: "全体レビュー",
            agent: "claude",
            model: "opus",
            assignee: "Claude Opus 5.5",
            since: NOW.toISOString(),
            prNumber: 5831,
          },
        ]}
      />,
    );
    expect(screen.getByText("本番公開 1")).toBeTruthy();
    expect(screen.getByText("Claude Opus 5.5")).toBeTruthy();
    // 実装セッションの行にもモデル名を文字で出す
    expect(screen.getByText("Claude Sonnet 5.5")).toBeTruthy();
  });

  it("モデル未確定のセッションでもエージェント名や起動時モデルを文字で出す（#6864）", () => {
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[
          makeSession({
            issueNumber: 1,
            tmuxSessionName: "issue-deck-issue-1",
            agent: "claude",
            models: [],
            requestedModel: "sonnet",
          }),
          makeSession({
            issueNumber: 2,
            tmuxSessionName: "issue-deck-issue-2",
            agent: "codex",
            codexThreadKnown: false,
            models: [],
            requestedModel: null,
          }),
          makeSession({
            issueNumber: 3,
            tmuxSessionName: "issue-deck-issue-3",
            agent: "gemini",
            models: [],
            requestedModel: "gemini-helium-medium",
          }),
          makeSession({
            issueNumber: 4,
            tmuxSessionName: "issue-deck-issue-4",
            agent: "gemini",
            models: [],
            requestedModel: null,
          }),
        ]}
      />,
    );
    expect(screen.getByText("Claude Sonnet 5.6（確認中）")).toBeTruthy();
    expect(screen.getByText("Codex CLI")).toBeTruthy();
    expect(screen.getByText("Gemini Helium")).toBeTruthy();
    expect(screen.getByText("Gemini")).toBeTruthy();
  });

  it("縮めたカードは件数だけを出す", () => {
    render(
      <DispatchHostPanel
        hosts={[makeHost()]}
        sessions={[]}
        compact
        releaseRows={[
          {
            jobId: "job-release",
            repositoryFullName: "guchi-apps/issue-deck",
            host: "subpc",
            queued: false,
            title: "issue-deck 公開 #31",
            stage: "全体レビュー",
            agent: "claude",
            model: "opus",
            assignee: "Claude Opus 5.5",
            since: new Date().toISOString(),
            prNumber: 5831,
          },
        ]}
      />,
    );
    expect(screen.getByText("リリース 1")).toBeTruthy();
    expect(screen.queryByText("全体レビュー中")).toBeNull();
  });
});
