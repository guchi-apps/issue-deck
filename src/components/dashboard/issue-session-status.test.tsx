// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IssueSessionStatus } from "@/components/dashboard/issue-session-status";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import type { DispatchHostView, DispatchJobView } from "@/lib/dispatch/dispatch-job";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";

const NOW = new Date("2026-08-14T12:00:00.000Z");

const sendSessionControl = vi.fn();
const requestCodexPairing = vi.fn();
const setSessionAnswerMode = vi.fn();

function session(overrides: Partial<DispatchSessionView> = {}): DispatchSessionView {
  return {
    host: "subpc",
    tmuxSessionName: "issue-deck-issue-1353",
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1353,
    issueTitle: null,
    issueId: null,
    state: "ALIVE",
    exitStatus: null,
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
    firstSeenAt: "2026-08-14T09:00:00.000Z",
    // pollerが1巡ごとに更新するので、生きている限り常に「今」に近い
    lastReportedAt: NOW.toISOString(),
    ...overrides,
  };
}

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
    maxSessions: 12,
    liveSessions: 0,
    metrics: null,
    launchHold: null,
    checkout: null,
    ...overrides,
  };
}

function makeDispatch(overrides: Partial<DispatchStateHandle> = {}): DispatchStateHandle {
  return {
    hosts: [makeHost()],
    jobs: [] as DispatchJobView[],
    sessions: [],
    concurrency: 2,
    error: null,
    setError: vi.fn(),
    isSubmitting: false,
    enqueue: vi.fn(),
    sendSessionControl,
    requestCodexPairing,
    setSessionAnswerMode,
    cancel: vi.fn(),
    ...overrides,
  } as DispatchStateHandle;
}

beforeEach(() => {
  vi.clearAllMocks();
  sendSessionControl.mockResolvedValue({ ok: true });
  requestCodexPairing.mockResolvedValue({ ok: true });
  setSessionAnswerMode.mockResolvedValue({ ok: true });
});

/**
 * 操作は既定で畳まれている（#1676）。押せる／押せないを見るテストは、まず「操作」で開く。
 * 開く前に何が出ていないかは`describe("畳んだ状態（#1676）")`で確かめる。
 */
function openControls() {
  fireEvent.click(screen.getByRole("button", { name: /操作/ }));
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("IssueSessionStatus", () => {
  /**
   * #1353。バッジの時刻に`lastReportedAt`を添えていたため、**何時間前の入力待ちでも
   * 「たった今」**と出ていた。古い値が残っていることに画面から気づけない。
   */
  it("入力待ちにはフックが報告してきた時刻を添える", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    render(
      <IssueSessionStatus
        session={session({
          activity: "WAITING_INPUT",
          activityAt: "2026-08-14T09:00:00.000Z",
        })}
        dispatch={makeDispatch()}
      />,
    );

    expect(screen.getByText("3時間前")).toBeTruthy();
    expect(screen.getByText(/DeskMini.*入力を待っています/)).toBeTruthy();
  });

  // #6031。走っていて報告が届いている間は時刻を出さない。途絶えたら気づけるように出す
  it("実行中は、最終報告が新しければ時刻を出さない", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);

    expect(screen.queryByText(/たった今|最終報告/)).toBeNull();
    expect(screen.getByText(/DeskMini.*実行中/)).toBeTruthy();
  });

  it("実行中でも最終報告が古ければ、最終報告の時刻を出す", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    render(
      <IssueSessionStatus
        session={session({ lastReportedAt: "2026-08-14T11:50:00.000Z" })}
        dispatch={makeDispatch()}
      />,
    );

    expect(screen.getByText("最終報告 10分前")).toBeTruthy();
  });

  it("応答を終えているセッションには時刻を出す", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    render(
      <IssueSessionStatus
        session={session({ activity: "RESPONDED", activityAt: "2026-08-14T11:58:00.000Z" })}
        dispatch={makeDispatch()}
      />,
    );

    expect(screen.getByText("2分前")).toBeTruthy();
  });

  /**
   * #1817。猶予待ちの数分間、画面には「応答を終えています」としか出ておらず、このまま消えるのか
   * 残るのかが読み取れなかった。**畳まずに出す**（次に何が起きるかは、押す気になったときだけ
   * 要る情報ではない）。
   */
  it("自動終了までの残り時間と理由を、畳まずに出す", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    render(
      <IssueSessionStatus
        session={session({
          activity: "RESPONDED",
          activityAt: NOW.toISOString(),
          reapAt: "2026-08-14T12:03:30.000Z",
          reapReason: "PR_MERGED",
        })}
        dispatch={makeDispatch()}
      />,
    );

    expect(screen.getByText("あと3分")).toBeTruthy();
    expect(screen.getByText(/PRがマージ済みのため/)).toBeTruthy();
  });

  it("畳む予定が無ければ残り時間を出さない", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    render(
      <IssueSessionStatus session={session({ activity: "RESPONDED" })} dispatch={makeDispatch()} />,
    );

    expect(screen.queryByText(/^あと\d+分$/)).toBeNull();
    expect(screen.queryByText("まもなく")).toBeNull();
  });

  /**
   * #2705。それまでこの行は「サブPC・実行中」までしか言えず、テストで詰まっているのか
   * 調べているだけなのかが分からなかった。**状態ピルとは分けて出す**（状態と作業の中身は
   * 別のことを言っており、1つのピルに詰めるとどちらが今の話なのか読み取れない）。
   */
  it("いま何をしているかを、状態ピルとは別のピルで出す", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    render(
      <IssueSessionStatus
        session={session({
          activity: "RESPONDED",
          activityAt: "2026-08-14T11:50:00.000Z",
          step: "LINTING",
          stepAt: "2026-08-14T11:58:00.000Z",
          stepSeenAt: "2026-08-14T11:59:00.000Z",
        })}
        dispatch={makeDispatch()}
      />,
    );

    expect(screen.getByText("Lintチェック中")).toBeTruthy();
    expect(screen.getByText("2分")).toBeTruthy();
    // 最後の`Stop`のあとにツールが走っているので「応答を終えています」にはしない（#2705）
    expect(screen.getByText(/DeskMini.*作業中/)).toBeTruthy();
  });

  // モデルはセッション詳細の中に置き、カードには出さない（#6031）
  it("モデルはカードに出さず、詳細を開くと読める", () => {
    render(
      <IssueSessionStatus session={session({ models: ["claude-opus-5"] })} dispatch={makeDispatch()} />,
    );

    expect(screen.queryByText("Opus 5")).toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));
    expect(screen.getAllByText("Opus 5").length).toBeGreaterThan(0);
    vi.unstubAllGlobals();
  });

  it("入力待ちのあいだはステップを出さない（次にやることが読み取れなくなる）", () => {
    render(
      <IssueSessionStatus
        session={session({
          activity: "WAITING_INPUT",
          activityAt: NOW.toISOString(),
          step: "EDITING",
          stepAt: NOW.toISOString(),
          stepSeenAt: NOW.toISOString(),
        })}
        dispatch={makeDispatch()}
      />,
    );

    expect(screen.queryByText("実装中")).toBeNull();
  });

  it("Claude Codeのセッションを開く導線を出す", () => {
    render(
      <IssueSessionStatus
        session={session({
          activity: "WAITING_INPUT",
          activityAt: NOW.toISOString(),
          remoteControlUrl: "https://claude.ai/code/session_01ABC",
        })}
        dispatch={makeDispatch()}
      />,
    );

    expect(screen.getByRole("link", { name: /セッションを開く/ }).getAttribute("href")).toBe(
      "https://claude.ai/code/session_01ABC",
    );
  });

  it("CodexのUUIDがあればDeep LinkとRemote host向けの再開コマンドを出す", () => {
    render(
      <IssueSessionStatus
        session={session({
          codexThreadKnown: true,
          codexThreadId: "a0b1c2d3-1234-4abc-9def-0123456789ab",
        })}
        dispatch={makeDispatch()}
      />,
    );

    expect(screen.getByRole("link", { name: /セッションを開く/ }).getAttribute("href")).toBe(
      "codex://threads/a0b1c2d3-1234-4abc-9def-0123456789ab",
    );
    expect(screen.queryByRole("button", { name: /再開コマンドをコピー/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));
    expect(screen.getByRole("button", { name: /再開コマンドをコピー/ })).toBeTruthy();
  });
});

/**
 * 画面からセッションを止める導線（#1332）。
 *
 * 見たいのは**押せる／押せないの判定が押す前に見えているか**で、実際にtmuxを叩くのは
 * サブPCのpoller。ここではAPIへ何を積んだかまでを確かめる。
 */
describe("IssueSessionStatus のセッション操作", () => {
  it("hideControlsでは「操作」欄を出さず、詳細モーダルの入口は残す（#3991）", () => {
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} hideControls />);
    expect(screen.queryByRole("button", { name: /操作/ })).toBeNull();
    expect(screen.getByRole("button", { name: /詳細/ })).toBeTruthy();
  });


  it("生きているセッションでは停止と終了を押せる", () => {
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);
    openControls();

    expect(screen.getByRole("button", { name: "停止" }).hasAttribute("disabled")).toBe(false);
    expect(
      screen.getByRole("button", { name: "セッション終了" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  /**
   * #1557で添えていた「停止と閉じるの違い」の説明文は、#3108で画面から外した（違いはdocsと確認
   * ダイアログに残す）。**3つのボタンは折り返さず1行に並べる**（狭い幅でも1行に収める）。
   */
  it("停止・追加指示・セッション終了を同じ1行に並べ、違いの説明文は出さない", () => {
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);
    openControls();

    const row = screen.getByRole("button", { name: "停止" }).parentElement;
    expect(row).toBe(screen.getByRole("button", { name: "追加指示" }).parentElement);
    expect(row).toBe(screen.getByRole("button", { name: "セッション終了" }).parentElement);
    expect(row?.className).toContain("flex-nowrap");
    expect(screen.queryByText(/今動いている処理だけを止めます/)).toBeNull();
    expect(screen.queryByText(/セッションごと終了します/)).toBeNull();
  });

  // 出口（アプリで開く等）と操作の間を線で分ける（#3108）
  it("出口の行があるときは、操作の上に区切り線を引く", () => {
    render(
      <IssueSessionStatus
        session={session({ remoteControlUrl: "https://claude.ai/code/session_01ABC" })}
        dispatch={makeDispatch()}
      />,
    );
    openControls();

    const controls = screen.getByRole("button", { name: "停止" }).parentElement?.parentElement;
    expect(controls?.className).toContain("border-t");
  });

  it("停止を押すとそのセッションのホストへ積む", async () => {
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);
    openControls();
    fireEvent.click(screen.getByRole("button", { name: "停止" }));

    await waitFor(() =>
      expect(sendSessionControl).toHaveBeenCalledWith({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 1353,
        hostName: "subpc",
        kind: "interrupt",
      }),
    );
  });

  // 畳むと戻せないため、閉じるだけ確認を挟む
  it("閉じるは確認してから積む", async () => {
    render(
      <IssueSessionStatus
        session={session({ activity: "RESPONDED", activityAt: NOW.toISOString() })}
        dispatch={makeDispatch()}
      />,
    );
    openControls();
    fireEvent.click(screen.getByRole("button", { name: "セッション終了" }));

    expect(sendSessionControl).not.toHaveBeenCalled();
    const confirm = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "セッション終了" }));

    await waitFor(() =>
      expect(sendSessionControl).toHaveBeenCalledWith(expect.objectContaining({ kind: "kill" })),
    );
  });

  // 古いpollerは`kind`を読まないため、押せてしまうと起動ジョブとして解釈される
  it("pollerが対応していないホストでは押せず、理由が出る", () => {
    render(
      <IssueSessionStatus
        session={session()}
        dispatch={makeDispatch({ hosts: [makeHost({ sessionControlCapable: null })] })}
      />,
    );
    openControls();

    expect(screen.getByRole("button", { name: "停止" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/常駐プログラムがセッションの操作に対応していません/)).not.toBeNull();
  });

  // 終了したペインが残っているセッションは「閉じる」で片付けられる
  it("終了済みのセッションでは停止を出さない", () => {
    render(<IssueSessionStatus session={session({ state: "EXITED" })} dispatch={makeDispatch()} />);
    openControls();

    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "セッション終了" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("消えたセッションには操作を出さない", () => {
    render(<IssueSessionStatus session={session({ state: "GONE" })} dispatch={makeDispatch()} />);

    // 畳む相手が1つも無いので、開くトグルごと出さない（#1676）
    expect(screen.queryByRole("button", { name: /操作/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    expect(screen.queryByRole("button", { name: "セッション終了" })).toBeNull();
  });

  // pull型なので、押した直後は何も起きない時間がある
  it("未処理の操作があれば送信済みと出し、重ねて押させない", () => {
    const job: DispatchJobView = {
      id: "job-1",
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1353,
      issueTitle: null,
      issueId: null,
      targetHost: "subpc",
      agent: "claude",
      claudeModel: null,
      kind: "INTERRUPT",
      status: "QUEUED",
      queuePriority: 0,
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
      tmuxSessionName: "issue-deck-issue-1353",
      createdAt: "2026-08-14T00:06:00Z",
      claimedAt: null,
      startedAt: null,
      finishedAt: null,
    };
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch({ jobs: [job] })} />);

    expect(screen.getByRole("button", { name: "停止" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/停止を送信しました/)).not.toBeNull();
  });

  it("失敗の理由はその場に出す", async () => {
    sendSessionControl.mockResolvedValue({ ok: false, message: "DeskMini が応答していません。" });
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);
    openControls();
    fireEvent.click(screen.getByRole("button", { name: "停止" }));

    expect(await screen.findByText("DeskMini が応答していません。")).not.toBeNull();
  });

  /**
   * #1012。人が書いた1行を走っているセッションへ流す。**本文を決めるのは人**で、
   * 画面が状況から組み立てて自動送信する経路は無い（docs/multi-agent/gates.md）。
   */
  describe("追加指示（#1012）", () => {
    function openForm() {
      openControls();
      fireEvent.click(screen.getByRole("button", { name: "追加指示" }));
      return screen.getByLabelText("追加指示の本文") as HTMLInputElement;
    }

    it("書いた本文を送る", async () => {
      render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);
      const input = openForm();
      fireEvent.change(input, { target: { value: "  計画を承認します。  " } });
      fireEvent.click(screen.getByRole("button", { name: "追加指示を送る" }));

      await waitFor(() =>
        expect(sendSessionControl).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "instruction", instruction: "計画を承認します。" }),
        ),
      );
    });

    // 押した勢いでそのまま届くと、書き直す機会が無い
    it("定型文は差し込むだけで送らない", () => {
      render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);
      const input = openForm();
      fireEvent.click(screen.getByRole("button", { name: /^計画を承認します/ }));

      expect(input.value).toContain("計画を承認します");
      expect(sendSessionControl).not.toHaveBeenCalled();
    });

    it("空の本文では送信できない", () => {
      render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);
      openForm();

      expect(screen.getByRole("button", { name: "追加指示を送る" }).hasAttribute("disabled")).toBe(true);
    });

    // 停止・終了に対応していても、内容のある文字列を送るのは別の実装
    it("追加指示に対応していないpollerでは押せず、理由が出る", () => {
      render(
        <IssueSessionStatus
          session={session()}
          dispatch={makeDispatch({ hosts: [makeHost({ instructionCapable: null })] })}
        />,
      );
      openControls();

      expect(
        screen.getByRole("button", { name: "追加指示" }).hasAttribute("disabled"),
      ).toBe(true);
      expect(screen.getByText(/常駐プログラムが追加指示の送信に対応していません/)).not.toBeNull();
      // 停止・終了はそのまま押せる（申告が独立している）
      expect(screen.getByRole("button", { name: "停止" }).hasAttribute("disabled")).toBe(false);
    });

    /**
     * #2519。Codexのセッションへは`codex queue --thread <UUID>`で送るが、UUIDは
     * `SessionStart`フックからしか取れず、ディレクトリの信頼確認に答えるまで飛ばない。
     * **押せてしまうと、pollerが見送るまで何が起きたか分からない。**
     */
    it("Codexのセッションは宛先が分かるまで押せず、理由が出る", () => {
      render(
        <IssueSessionStatus
          session={session({ codexThreadKnown: false })}
          dispatch={makeDispatch()}
        />,
      );
      openControls();

      expect(
        screen.getByRole("button", { name: "追加指示" }).hasAttribute("disabled"),
      ).toBe(true);
      expect(screen.getByText(/宛先がまだ分かりません/)).not.toBeNull();
      // 停止・終了はtmux側の操作なので宛先が要らない
      expect(screen.getByRole("button", { name: "停止" }).hasAttribute("disabled")).toBe(false);
    });

    // 届き方がClaude Codeと違う（走っているターンは止まらず、次のターンの頭に入る）
    it("Codexのセッションでは、届き方の説明が変わる", () => {
      render(
        <IssueSessionStatus
          session={session({ codexThreadKnown: true })}
          dispatch={makeDispatch()}
        />,
      );
      openForm();

      expect(screen.getByText(/次のターンの頭に届きます/)).not.toBeNull();
      expect(screen.queryByText(/承認プロンプトや選択フォームが出ている間/)).toBeNull();
    });

    it("終了済みのセッションには出さない", () => {
      render(
        <IssueSessionStatus session={session({ state: "EXITED" })} dispatch={makeDispatch()} />,
      );
      openControls();

      expect(screen.queryByRole("button", { name: "追加指示" })).toBeNull();
    });

    // 見送りの理由はここにしか残らない（承認プロンプト表示中・打ちかけがある、など）
    it("pollerが見送った理由を画面に出す", () => {
      const job: DispatchJobView = {
        id: "job-2",
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 1353,
        issueTitle: null,
        issueId: null,
        targetHost: "subpc",
        agent: "claude",
        claudeModel: null,
        kind: "INSTRUCTION",
        status: "SKIPPED",
        queuePriority: 0,
        message: "承認プロンプトまたは選択フォームの表示中のため送りませんでした",
        instruction: "計画を承認します。",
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
        tmuxSessionName: "issue-deck-issue-1353",
        createdAt: "2026-08-14T00:06:00Z",
        claimedAt: null,
        startedAt: null,
        finishedAt: "2026-08-14T00:07:00Z",
      };
      render(<IssueSessionStatus session={session()} dispatch={makeDispatch({ jobs: [job] })} />);

      expect(screen.getByText(/送信を見送りました/)).not.toBeNull();
      expect(screen.getByText(/承認プロンプトまたは選択フォームの表示中/)).not.toBeNull();
    });
  });
});

/**
 * #1676。スマホのIssue詳細では、このブロックだけで14行を占めてIssue本文が初期表示から
 * 押し出されていた。**畳むのは「押す気になったときだけ要るもの」に限る**ので、
 * 出口（Remote Control）と、押した操作の結果は畳まない。
 */
describe("IssueSessionStatus の畳んだ状態（#1676）", () => {
  function launchJob(overrides: Partial<DispatchJobView> = {}): DispatchJobView {
    return {
      id: "job-launch",
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 1353,
      issueTitle: null,
      issueId: null,
      targetHost: "subpc",
      agent: "claude",
      claudeModel: null,
      kind: "LAUNCH",
      status: "SUCCEEDED",
      queuePriority: 0,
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
      tmuxSessionName: "issue-deck-issue-1353",
      createdAt: "2026-08-14T00:06:00Z",
      claimedAt: null,
      startedAt: null,
      finishedAt: "2026-08-14T00:07:00Z",
      ...overrides,
    };
  }

  it("既定では停止・追加指示・閉じるを出さない", () => {
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);

    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    expect(screen.queryByRole("button", { name: "追加指示" })).toBeNull();
    expect(screen.queryByRole("button", { name: "セッション終了" })).toBeNull();
    // 違いの説明（#1557）も、ボタンを見ているときにしか要らない
    expect(screen.queryByText(/今動いている処理だけを止めます/)).toBeNull();
    expect(screen.getByRole("button", { name: /操作/ }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  // 入力待ちのときRemote Controlが唯一の出口で、畳むと画面から`00.check-user`を外せない
  it("出口と次にやることは畳まない", () => {
    render(
      <IssueSessionStatus
        session={session({
          activity: "WAITING_INPUT",
          activityAt: NOW.toISOString(),
          remoteControlUrl: "https://claude.ai/code/session_01ABC",
          previewUrl: "http://subpc.example.ts.net:5676",
          answerInApp: false,
        })}
        dispatch={makeDispatch()}
      />,
    );

    expect(screen.getByRole("link", { name: /セッションを開く/ })).not.toBeNull();
    expect(screen.getByRole("link", { name: "Agent PITで開く" }).getAttribute("href")).toBe(
      "agentpit://session?name=issue-deck-issue-1353&host=subpc",
    );
    expect(screen.queryByRole("link", { name: /開発環境を開く/ })).toBeNull();
    expect(screen.getByText(/Remote Controlから答えてください/)).not.toBeNull();
  });

  // iPhoneアプリ用なので、セッション詳細と同じくスマホ幅だけに出す（#6916）
  it("Agent PITへのリンクはスマホ幅だけに出す", () => {
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);

    const link = screen.getByRole("link", { name: "Agent PITで開く" });
    expect(link.className).toContain("sm:hidden");
  });

  it("終了したセッションにはAgent PITへのリンクを出さない", () => {
    render(<IssueSessionStatus session={session({ state: "GONE" })} dispatch={makeDispatch()} />);

    expect(screen.queryByRole("link", { name: "Agent PITで開く" })).toBeNull();
  });

  it("開発環境のURLがなくてもAgent PITへのリンクを出す", () => {
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);

    expect(screen.getByRole("link", { name: "Agent PITで開く" })).toBeTruthy();
  });

  // 押した直後に自分の操作が畳まれて見えなくなると、送り直してよいのか判断できない
  it("未処理の操作があるあいだは開いた状態で出す", () => {
    const job = launchJob({ id: "job-1", kind: "INTERRUPT", status: "QUEUED", finishedAt: null });
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch({ jobs: [job] })} />);

    expect(screen.getByRole("button", { name: "停止" })).not.toBeNull();
    expect(screen.getByRole("button", { name: /操作/ }).getAttribute("aria-expanded")).toBe("true");
  });

  // 起動ジョブの行（「サブPCで起動しました」）はこの行へ畳んでいる
  it("起動時刻とtmuxのコピーは展開したときに出す", () => {
    render(
      <IssueSessionStatus
        session={session()}
        dispatch={makeDispatch()}
        launchJob={launchJob()}
      />,
    );

    expect(screen.queryByText(/\d時\d+分に起動|\d+:\d+に起動/)).toBeNull();
    openControls();
    expect(screen.getByText(/\d時\d+分に起動|\d+:\d+に起動/)).not.toBeNull();
    expect(screen.getByRole("button", { name: /tmuxのコマンドをコピー/ })).not.toBeNull();
  });
});

/**
 * CodexのRemote Control相当（#2537）。**Codexのセッションでは`remoteControlUrl`が空**
 * （Codexが出すのはURLではなく10分で切れるペアリングコード。#2524）で、その導線は
 * 実行キューのホストのカードにしか無かった。入力待ちのCodexのセッションを開いても、
 * 画面から答える出口が1つも無いように見えていた。
 */
describe("IssueSessionStatus のCodex接続（#2537）", () => {
  function pairingJob(overrides: Partial<DispatchJobView> = {}): DispatchJobView {
    return {
      id: "job-pairing",
      repositoryFullName: "guchi-apps/issue-deck",
      issueNumber: 0,
      issueTitle: null,
      issueId: null,
      targetHost: "subpc",
      agent: "claude",
      claudeModel: null,
      kind: "CODEX_PAIRING",
      status: "SUCCEEDED",
      queuePriority: 0,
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
      createdAt: "2026-08-14T11:59:00.000Z",
      claimedAt: null,
      startedAt: null,
      finishedAt: "2026-08-14T11:59:30.000Z",
      ...overrides,
    };
  }

  it("送信済みの追加指示はカードに表示せず詳細で確認できる", () => {
    const job = pairingJob({
      kind: "INSTRUCTION", issueNumber: 1353, status: "SUCCEEDED",
      instruction: "表示を確認してください", message: "送信が完了しました",
    });
    render(<IssueSessionStatus session={session({ codexThreadKnown: true })} dispatch={makeDispatch({ jobs: [job] })} />);
    expect(screen.queryByText(/表示を確認してください/)).toBeNull();
    expect(screen.queryByText(/送信が完了しました/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));
    expect(screen.getByText(/表示を確認してください/)).toBeTruthy();
    expect(screen.getByText(/送信が完了しました/)).toBeTruthy();
  });

  it.each(["QUEUED", "FAILED"] as const)("追加指示が%sの場合はカードで内容を確認できる", (status) => {
    const job = pairingJob({
      kind: "INSTRUCTION", issueNumber: 1353, status,
      instruction: "表示を確認してください", message: status === "FAILED" ? "送信できませんでした" : null,
    });
    render(<IssueSessionStatus session={session({ codexThreadKnown: true })} dispatch={makeDispatch({ jobs: [job] })} />);
    expect(screen.getByText(/表示を確認してください/)).toBeTruthy();
    if (status === "FAILED") expect(screen.getByText(/送信できませんでした/)).toBeTruthy();
  });

  // Claude Codeのセッションには`アプリで開く`があり、ペアリングコードは使わない
  it("Claude Codeのセッションには出さない", () => {
    render(
      <IssueSessionStatus
        session={session({ codexThreadKnown: null })}
        dispatch={makeDispatch({ hosts: [makeHost({ codexRemoteControlCapable: true })] })}
      />,
    );

    expect(screen.queryByRole("button", { name: "接続" })).toBeNull();
  });

  it("走っているCodexのセッションでは押せる", async () => {
    render(
      <IssueSessionStatus
        session={session({ codexThreadKnown: true })}
        dispatch={makeDispatch({ hosts: [makeHost({ codexRemoteControlCapable: true })] })}
      />,
    );

    expect(screen.queryByRole("button", { name: "接続" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));
    const button = screen.getByRole("button", { name: "接続" });
    expect(button.hasAttribute("disabled")).toBe(false);
    // **繋がる先はホスト単位。** 押したIssueだけに繋がると誤解させない
    expect(screen.getByText(/このIssueだけでなく/)).not.toBeNull();
    expect(screen.getByText(/実行中はChatGPTアプリから開けません/)).not.toBeNull();

    fireEvent.click(button);
    await waitFor(() => expect(requestCodexPairing).toHaveBeenCalledWith("subpc"));
  });

  /**
   * ホストのカードとはここが違う（あちらは申告の無いホストには出さない）。Codexで
   * 動いていると分かっている行で黙って消すと、「Codexだけ対応していない」としか読めない。
   */
  it("standalone installを申告していないホストでは、理由を出して無効にする", () => {
    render(
      <IssueSessionStatus
        session={session({ codexThreadKnown: true })}
        dispatch={makeDispatch({
          hosts: [makeHost({ codexCapable: true, codexRemoteControlCapable: null })],
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));
    expect(screen.getByRole("button", { name: "接続" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/standalone installのCodexが要ります/)).not.toBeNull();
  });

  // 終わったセッションはCodexのデーモンにも載っておらず、繋いでも見る相手がいない
  it("終わったセッションには出さない", () => {
    render(
      <IssueSessionStatus
        session={session({ codexThreadKnown: true, state: "EXITED" })}
        dispatch={makeDispatch({ hosts: [makeHost({ codexRemoteControlCapable: true })] })}
      />,
    );

    expect(screen.queryByRole("button", { name: "接続" })).toBeNull();
  });

  // 発行されたコードは、押した人が別の端末へ打ち込むもの。残り時間も添える
  it("同じホストへ発行されたコードを出す", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    render(
      <IssueSessionStatus
        session={session({ codexThreadKnown: true })}
        dispatch={makeDispatch({
          hosts: [makeHost({ codexRemoteControlCapable: true })],
          jobs: [
            pairingJob({
              codexPairingCode: "A1B2-C3D4",
              codexPairingExpiresAt: new Date(NOW.getTime() + 540_000).toISOString(),
            }),
          ],
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));
    expect(screen.getByText("A1B2-C3D4")).not.toBeNull();
    expect(screen.getByText("あと 9分00秒")).not.toBeNull();
  });

  // **コードは資格情報。** 期限を過ぎたものは画面に出さない（打ち込んでも通らない）
  it("期限の切れたコードは出さない", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    render(
      <IssueSessionStatus
        session={session({ codexThreadKnown: true })}
        dispatch={makeDispatch({
          hosts: [makeHost({ codexRemoteControlCapable: true })],
          jobs: [
            pairingJob({
              codexPairingCode: "A1B2-C3D4",
              codexPairingExpiresAt: new Date(NOW.getTime() - 1_000).toISOString(),
            }),
          ],
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));
    expect(screen.queryByText("A1B2-C3D4")).toBeNull();
  });
});

/**
 * 質問・計画をClaude Codeアプリ側で受け取る設定（#2822）。切り替えはセッション詳細の中にあり、
 * カードにはONのときの注記だけを出す（#6031）。
 */
describe("アプリで答える（#2822）", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function openDetail() {
    fireEvent.click(screen.getByRole("button", { name: /詳細/ }));
  }

  it("OFFのときはカードに何も出さず、詳細の中で切り替えられる", () => {
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);

    expect(screen.queryByText(/アプリで答える|アプリで受け取ります/)).toBeNull();
    openDetail();
    const toggle = screen.getByRole("button", { name: /アプリで答える/ });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("押すとセッション名つきで切り替えを送る", async () => {
    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);
    openDetail();
    fireEvent.click(screen.getByRole("button", { name: /アプリで答える/ }));

    await waitFor(() => {
      expect(setSessionAnswerMode).toHaveBeenCalledWith({
        repositoryFullName: "guchi-apps/issue-deck",
        issueNumber: 1353,
        hostName: "subpc",
        tmuxSessionName: "issue-deck-issue-1353",
        answerInApp: true,
      });
    });
  });

  it("ONのときは、カードに注記を出す", () => {
    render(
      <IssueSessionStatus session={session({ answerInApp: true })} dispatch={makeDispatch()} />,
    );

    expect(screen.getByText(/質問・計画の承認はアプリで受け取ります/)).toBeTruthy();
    openDetail();
    expect(
      screen.getByRole("button", { name: /アプリで答える/ }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  // Codexには`AskUserQuestion`のフックもRemote Controlも無く、切り替えた先が存在しない
  it.each([
    ["Codexのセッション", { codexThreadKnown: true }],
    ["終了したセッション", { state: "GONE" as const }],
  ])("%sには出さない", (_label, overrides) => {
    render(
      <IssueSessionStatus
        session={session({ ...overrides, answerInApp: true })}
        dispatch={makeDispatch()}
      />,
    );

    expect(screen.queryByText(/アプリで受け取ります/)).toBeNull();
    openDetail();
    expect(screen.queryByRole("button", { name: /アプリで答える/ })).toBeNull();
  });

  it("切り替えに失敗したら理由を詳細の中に出す", async () => {
    setSessionAnswerMode.mockResolvedValue({ ok: false, message: "このセッションは終了しています。" });

    render(<IssueSessionStatus session={session()} dispatch={makeDispatch()} />);
    openDetail();
    fireEvent.click(screen.getByRole("button", { name: /アプリで答える/ }));

    await waitFor(() => {
      expect(
        within(screen.getByRole("dialog")).getByText("このセッションは終了しています。"),
      ).toBeTruthy();
    });
  });
});

// #2971。何の許可を待っているかを、Claude Codeアプリを開く前に読めるようにする
describe("許可待ち（#2971）", () => {
  afterEach(cleanup);

  it("ツールと対象を畳まずに出す", () => {
    render(
      <IssueSessionStatus
        session={session({
          activity: "WAITING_INPUT",
          activityAt: NOW.toISOString(),
          waitingTool: "Read",
          waitingTarget: "/tmp/issue-deck-images/a.png",
          remoteControlUrl: "https://claude.ai/code/s_1",
        })}
        dispatch={makeDispatch()}
      />,
    );
    expect(screen.getByText(/許可を待っています/)).toBeTruthy();
    expect(screen.getByText("Read（ファイルの読み取り）")).toBeTruthy();
    expect(screen.getByText("/tmp/issue-deck-images/a.png")).toBeTruthy();
    expect(screen.getByRole("link", { name: /セッションを開く/ })).toBeTruthy();
  });

  it("Bashでは対象の欄を出さない", () => {
    render(
      <IssueSessionStatus
        session={session({ activity: "WAITING_INPUT", waitingTool: "Bash" })}
        dispatch={makeDispatch()}
      />,
    );
    expect(screen.getByText("Bash（コマンドの実行）")).toBeTruthy();
    expect(screen.queryByText("対象")).toBeNull();
  });
});
