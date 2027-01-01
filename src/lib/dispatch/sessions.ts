import { parseAgentId, type AgentId } from "@/lib/agents/registry";
import { resolveIssueImplementationAgent } from "./issue-session";
import { readAgentId, type AgentId } from "@/lib/agents/registry";
import {
  CLAUDE_LOCAL_MODEL_DEFAULT,
  CODEX_MODEL_DEFAULT,
  parseCodexLocalModel,
  parseGeminiModel,
} from "@/lib/app-settings";
import { recordImplementationRun } from "@/lib/dispatch/implementation-provider";
import type { DispatchSession } from "@prisma/client";

import { db } from "@/lib/db";
import { SESSION_TIMELINE_MAX_EVENTS } from "@/lib/dispatch/session-timeline";
import { buildTimelineStepTitle } from "@/lib/dispatch/issue-session";
import {
  isRevivedSession,
  nextEscalatedState,
  parseSessionInterruptedReason,
  parseSessionReapReason,
  parseSessionStep,
  parseSessionWaitingTarget,
  parseSessionWaitingTool,
  resolveSessionState,
  resolveStartingActivityTransition,
  shouldEscalateSession,
  type DispatchSessionActivity,
  type DispatchSessionReport,
  type DispatchSessionState,
  type DispatchSessionView,
  type SessionInterruptedReason,
} from "@/lib/dispatch/session-state";
import {
  escalateFailedSession,
  escalateInterruptedSession,
  escalateNotStartedSession,
  resolveInterruptedSession,
  resolveNotStartedSession,
} from "@/lib/dispatch/session-escalation";
import { describeSessionStall, hasSessionLeftStall } from "@/lib/dispatch/session-stall";
import { postSessionWrapupComment } from "@/lib/dispatch/session-wrapup";

/**
 * 起動後のtmuxセッションの状態（#1217）のDB操作。
 *
 * 判定そのものは`session-state.ts`（DBに触らない純粋関数）が持つ。ここは保存と、
 * 報告に含まれなくなった行を`GONE`へ倒す突き合わせを担当する。
 *
 * `jobs.ts`と同じく、このモジュールはPrismaクライアントを読み込むためクライアント
 * コンポーネントからimportできない。型は`session-state.ts`側に置いてある。
 */

export type { DispatchSessionView };

function toSessionView(session: DispatchSession): DispatchSessionView {
  // いま何をしているか（#2705）。**保存されているコードも読み直しで検証する**（畳む理由と同じで、
  // 列はStringなので古い版が書いた・知らないコードが残っていることがある）
  const step = parseSessionStep(session.step);
  // 中断・停滞の引き上げ（#2886）。ステップと同じ理由で保存されているコードも読み直す
  const interruptedReason = parseSessionInterruptedReason(session.interruptedReason);
  return {
    id: session.id,
    host: session.host,
    tmuxSessionName: session.tmuxSessionName,
    repositoryFullName: session.repositoryFullName,
    issueNumber: session.issueNumber,
    // タイトルとidの引き当ては`listDispatchState`（jobs.ts）が一括で行う（#1567・#1625）。
    // ここで引くとセッション1件ごとにクエリが増えるうえ、jobs.ts → sessions.ts の依存が逆流する
    issueTitle: null,
    issueId: null,
    state: session.state as DispatchSessionState,
    exitStatus: session.exitStatus,
    firstSeenAt: session.firstSeenAt.toISOString(),
    lastReportedAt: session.lastReportedAt.toISOString(),
    activity: (session.activity as DispatchSessionActivity | null) ?? null,
    activityAt: session.activityAt?.toISOString() ?? null,
    remoteControlUrl: session.remoteControlUrl,
    previewUrl: session.previewUrl,
    // 質問・計画をClaude Codeアプリ側で受け取るか（#2822）。押した向きがそのまま画面に出る
    answerInApp: session.answerInApp,
    // 畳む予定（#1817）。**保存されている理由コードも読み直しで検証する**（列はStringなので、
    // 古い版が書いた・知らないコードが残っていることがある）
    reapAt: session.reapAt?.toISOString() ?? null,
    reapReason: parseSessionReapReason(session.reapReason),
    // Codexのセッションの宛先が分かっているか（#2519）。**Claude Codeの行では`null`**で、
    // 追加指示の判定に効かない
    agent: session.agent,
    codexThreadKnown: session.codexThreadKnown,
    codexThreadId: session.codexThreadId,
    // 未コミットの変更の件数（#4881）。「セッション終了」の確認ダイアログが使う
    worktreeChangeCount: session.worktreeChangeCount,
    // コードが読めなければ時刻も出さない（経過時間だけが宙に浮くのを防ぐ）
    step,
    stepAt: step === null ? null : (session.stepAt?.toISOString() ?? null),
    stepSeenAt: step === null ? null : (session.stepSeenAt?.toISOString() ?? null),
    // 中断・停滞の引き上げ（#2886）。**理由コードは読み直しで検証する**（ステップ・畳む理由と
    // 同じで、列はStringなので新しい版が書いた・知らないコードが残っていることがある）。
    // コードが読めなければ時刻も出さない——原因が分からないと停滞パネルは文面を選べない
    interruptedReason,
    interruptedAt: interruptedReason === null ? null : (session.interruptedAt?.toISOString() ?? null),
    // 許可を求めているツール（#2971）。**入力待ちのときだけ出す**（古い値が残っていても、
    // 答えた後の様子に「許可を待っています」を重ねない）。保存値も読み直しで検証する
    waitingTool:
      session.activity === "WAITING_INPUT" ? parseSessionWaitingTool(session.waitingTool) : null,
    waitingTarget:
      session.activity === "WAITING_INPUT" && parseSessionWaitingTool(session.waitingTool) !== null
        ? parseSessionWaitingTarget(session.waitingTarget)
        : null,
    // 実際に使っているモデル（#2723）と起動時のモデル（#6864）の引き当ては`listDispatchSessions`が一括で行う
    // （タイトルの引き当てと同じ理由で、ここで引くとセッション1件ごとにクエリが増える）
    models: [],
    requestedModel: null,
  };
}

/**
 * セッション自身がフック（#1219）から報告してくる様子を記録する（#1264）。
 *
 * **pollerの一括報告（`reportDispatchSessions`）とは別の入口にする。** あちらは「そのホストで
 * 今見えているセッションの全て」を前提に、含まれない行を`GONE`へ倒す。フックの1件を同じ
 * 経路へ流すと、他のセッションが全部消えたことになる。
 *
 * **セッションの行が無ければ何もしない。** フックはpollerより先に飛びうるが、行を作ると
 * `host`・`tmuxSessionName`をフック側が知らないため嘘の値が入る。1巡（既定30秒）待てば
 * pollerが作るので、取りこぼしても次のフックで載る。
 */
export async function recordDispatchSessionActivity(params: {
  repositoryFullName: string;
  issueNumber: number;
  /** 様子。URLだけを報告する呼び出し（#1265のプレビュー公開時）では省略する */
  activity?: DispatchSessionActivity | null;
  remoteControlUrl?: string | null;
  previewUrl?: string | null;
  /**
   * 許可を求めているツールと対象（#2971）。**`activity`と一緒にしか書かない**——入力待ちなら
   * 渡された値（無ければ`null`＝質問の待ち）、それ以外の様子なら消す
   */
  waitingTool?: string | null;
  waitingTarget?: string | null;
  now?: Date;
}): Promise<{ updated: number }> {
  const now = params.now ?? new Date();
  // 停滞の引き上げを受けた行が、この報告で動き出すかを見るために前の値を控える（#5326）。
  // 様子を書かない報告（URLだけ）では停滞は解けないので読まない
  const stalledBefore = params.activity
    ? (
        await db.dispatchSession.findMany({
          where: {
            repositoryFullName: params.repositoryFullName,
            issueNumber: params.issueNumber,
            state: "ALIVE",
            interruptedAt: { not: null },
          },
        })
      ).filter((row) => describeSessionStall(toSessionView(row)) !== null)
    : [];
  const result = await db.dispatchSession.updateMany({
    where: {
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
      // 終わったセッションの行に「入力待ち」を後から書かない
      state: "ALIVE",
    },
    data: {
      // **渡された項目だけを書く。** URLが取れなかった回で既存の値を消さない
      // （Claude Codeの内部ファイル依存で欠けうる。プレビューは公開時の1回しか報告しない）
      ...(params.activity ? { activity: params.activity, activityAt: now } : {}),
      ...(params.activity
        ? params.activity === "WAITING_INPUT" && params.waitingTool
          ? { waitingTool: params.waitingTool, waitingTarget: params.waitingTarget ?? null }
          : { waitingTool: null, waitingTarget: null }
        : {}),
      ...(params.remoteControlUrl ? { remoteControlUrl: params.remoteControlUrl } : {}),
      ...(params.previewUrl ? { previewUrl: params.previewUrl } : {}),
    },
  });
  if (stalledBefore.length > 0) {
    const after = await db.dispatchSession.findMany({
      where: { id: { in: stalledBefore.map((row) => row.id) } },
    });
    const left = after.some((row) => {
      const before = stalledBefore.find((candidate) => candidate.id === row.id);
      return hasSessionLeftStall(before ? toSessionView(before) : null, toSessionView(row));
    });
    if (left) {
      await resolveInterruptedSession({
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
      });
    }
  }
  return { updated: result.count };
}

/**
 * 「何の許可を待っているか」の説明だけを消す（#2985）。
 *
 * **計画・質問の待ちに入るときに呼ぶ。** ホスト側の記録（`<セッション名>.permission`）は
 * `session-notify.sh`が同じ場面で消しているのに、issue-deckのDBには消す相手がいなかった。
 * 計画・質問の待ちは`activity`を動かさない（#2238）ため、直前の許可待ちで入った
 * `activity=WAITING_INPUT`と`waitingTool`がそのまま残り、画面には「質問に答える」と
 * 「許可待ち」が並んで出ていた（許可を拒否した後に質問したときも同じ形になる）。
 *
 * **`activity`には触らない。** 人を待っていること自体は変わらず、待っている理由が
 * 許可から質問・計画へ移っただけなので、消すのは説明の2列だけにする。
 */
export async function clearDispatchSessionWaitingTool(params: {
  repositoryFullName: string;
  issueNumber: number;
}): Promise<{ updated: number }> {
  const result = await db.dispatchSession.updateMany({
    where: {
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
      state: "ALIVE",
    },
    data: { waitingTool: null, waitingTarget: null },
  });
  return { updated: result.count };
}

/**
 * 中断・停滞したまま止まっていると引き上げたことを記録する（#2886）。
 *
 * **これまで引き上げはIssueコメントと`00.check-user`にしか残っていなかった**（#1971・#2655・
 * #2844）。そのため画面はセッションが停滞していることを知らず、復旧文面がコメントの中の
 * コードブロックとして書かれているだけで、送るにはRemote Controlか`tmux attach`が要った。
 * ここに残しておくと、Issue詳細が停滞パネル（`session-stall.ts`）を出せる。
 *
 * **`ALIVE`の行だけへ書く。** 中断は「セッションは生きているのに進んでいない」状態で、
 * 終わった行に書いても停滞パネルは出ない（出す相手＝送る先がいない）。
 *
 * **解除の受け口は作らない。** 動き出したかどうかは`activityAt`・`stepSeenAt`が
 * `interruptedAt`を追い越したかで決まる（`describeSessionStall`）。
 *
 * **失敗しても例外を投げない。** 記録できなくても引き上げ（Issueコメントとラベル）は進める。
 */
export async function recordDispatchSessionInterruption(params: {
  hostName: string;
  tmuxSessionName: string;
  reason: SessionInterruptedReason;
  detail?: string | null;
  now?: Date;
}): Promise<{ updated: number }> {
  const now = params.now ?? new Date();
  try {
    const result = await db.dispatchSession.updateMany({
      where: {
        host: params.hostName,
        tmuxSessionName: params.tmuxSessionName,
        state: "ALIVE",
      },
      data: {
        interruptedReason: params.reason,
        interruptedAt: now,
        interruptedDetail: params.detail ?? null,
        interruptedEscalationPending: false,
      },
    });
    return { updated: result.count };
  } catch (error) {
    console.error(
      `[dispatch] セッションの中断を記録できませんでした（${params.hostName}/${params.tmuxSessionName}）`,
      error,
    );
    return { updated: 0 };
  }
}

/**
 * 中断の引き上げに失敗したことを残し、次のセッション報告でやり直させる（#6836）。
 * pollerは中断報告を一度しか送らない。失敗しても例外を投げない。
 */
export async function markInterruptionEscalationPending(params: {
  hostName: string;
  tmuxSessionName: string;
}): Promise<void> {
  try {
    await db.dispatchSession.updateMany({
      where: { host: params.hostName, tmuxSessionName: params.tmuxSessionName, state: "ALIVE" },
      data: { interruptedEscalationPending: true },
    });
  } catch (error) {
    console.error(
      `[dispatch] 引き上げのやり直しを記録できませんでした（${params.hostName}/${params.tmuxSessionName}）`,
      error,
    );
  }
}

/**
 * そのIssueを担当しているセッションを1件だけ引く（#2886）。
 *
 * **停滞パネルの受け口（`POST /api/dispatch/session-recovery`）が、押された内容を実行して
 * よいかを確かめるために使う。** 画面が言ってきた「停滞している」をそのまま信じると、
 * 停滞していないセッションへ固定文面を送りつつ`00.check-user`まで外せてしまう。
 *
 * 引くのは`enqueueSessionControlJob`と同じ形（ホストを問わず、最後に報告された1件）。
 * **`models`は空のまま**で、停滞の判定には使わない。
 */
export async function findDispatchSessionForIssue(params: {
  repositoryFullName: string;
  issueNumber: number;
}): Promise<DispatchSessionView | null> {
  const session = await db.dispatchSession.findFirst({
    where: {
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
    },
    orderBy: { lastReportedAt: "desc" },
  });
  return session ? toSessionView(session) : null;
}

/**
 * 依存待ちのために仕組みが閉じたセッションか（#6690）。条件が成立すれば起こし直すので、
 * 「記録を残さず終わった」の締めコメントは出さない。
 */
async function isSuspendedForDependencyWait(repositoryFullName: string, issueNumber: number): Promise<boolean> {
  try {
    const wait = await db.sessionDependencyWait.findUnique({
      where: { activeKey: `${repositoryFullName}#${issueNumber}` },
      select: { suspendedAt: true },
    });
    return wait?.suspendedAt != null;
  } catch (error) {
    console.warn("[sessions] 依存待ちの記録を読めません", repositoryFullName, issueNumber, error);
    return false;
  }
}

/**
 * セッション自身が「畳まれた」ことを終了時に報告してきたときの記録（#1321）。
 *
 * **pollerの一括報告を待たずに`ALIVE`を降ろすためだけの入口。** #1311で生きているセッションの
 * あるIssueは起動を押せなくしたため、`tmux kill-session`で畳んだ直後に「畳んだのにまだ押せない」
 * 時間が最大75秒（当時の`sleep`60秒＋1巡の実処理の約14秒）生まれていた。#1624で既定の間隔を
 * 30秒へ短くしたぶん縮むが、遅れが残ること自体は変わらない。報告するのは
 * `scripts/run-issue-session.sh`の`cleanup`（`trap ... EXIT HUP TERM`）。
 *
 * **終了コードは受け取らず、`FAILED`にも`EXITED`にもしない。** `tmux kill-session`ではHUPで
 * trapに入るため、そこで拾える終了コードは「セッションが異常終了したか」を表さない。ここから
 * `FAILED`を書けるようにすると、**畳んだだけのセッションでIssueコメント＋`00.check-user`の
 * 引き上げが起きる**。異常終了の判定はpollerの担当のまま（`remain-on-exit`で死んだペインが
 * 残っている場合は、次の巡回で`EXITED`/`FAILED`へ上書きされる。`escalatedState`をここで
 * 落としているため、引き上げも従来どおり働く）。
 *
 * **`ALIVE`の行だけを倒す。** 二重に報告されても2回目は0件で、pollerが先に`FAILED`を
 * 書いていればそれを消さない。
 */
export async function markDispatchSessionEnded(params: {
  hostName: string;
  tmuxSessionName: string;
  now?: Date;
}): Promise<{ updated: number }> {
  const now = params.now ?? new Date();
  // 締めコメント（#1119）の判定に`repositoryFullName`・`issueNumber`・`firstSeenAt`が要る。
  // `updateMany`は更新後の行を返さないので、倒す前に読んでおく
  const target = await db.dispatchSession.findUnique({
    where: {
      host_tmuxSessionName: {
        host: params.hostName,
        tmuxSessionName: params.tmuxSessionName,
      },
    },
  });
  const result = await db.dispatchSession.updateMany({
    where: {
      host: params.hostName,
      tmuxSessionName: params.tmuxSessionName,
      state: "ALIVE",
    },
    data: {
      state: "GONE",
      lastReportedAt: now,
      // 消えた時点で引き上げの記録は落とす（`reportDispatchSessions`のGONE化と同じ理由）。
      // 同じ名前で起動し直して落ちたときに、2回目の引き上げが起きなくなる
      escalatedState: null,
    },
  });

  // **実際に`ALIVE`から倒した1回だけ締める（#1119）。** 二重に報告されても2回目は0件なので、
  // ここを通らない。投稿するかどうか（記録が残っているか）の判定は`session-wrapup.ts`側。
  if (result.count > 0 && target) {
    try {
      await db.dispatchSessionTimelineEvent.create({
        data: {
          sessionId: target.id,
          source: "session",
          occurredAt: now,
          kind: "event",
          title: "セッション消失",
        },
      });
    } catch {
      // タイムラインは表示用の補助情報なので、記録失敗で終了処理を止めない。
    }

    if (!(await isSuspendedForDependencyWait(target.repositoryFullName, target.issueNumber))) {
      await postSessionWrapupComment({
        repositoryFullName: target.repositoryFullName,
        issueNumber: target.issueNumber,
        hostName: params.hostName,
        tmuxSessionName: params.tmuxSessionName,
        firstSeenAt: target.firstSeenAt,
        now,
      });
    }
  }

  return { updated: result.count };
}

/**
 * 消えたセッションの行を残しておく期間。
 *
 * すぐ消さないのは、**画面が「さっきまで動いていたセッションが終わった」ことを出せるようにする**
 * ため。無期限に残すと一覧が伸び続けるだけなので、`DispatchJob`の終了済みジョブと同じ感覚で切る。
 */
const GONE_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * ホストからの報告を1件まとめて受ける。
 *
 * **報告は「そのホストで今見えているセッションの全て」**という前提で扱う。含まれていない行は
 * 消えたとみなして`GONE`へ倒す。そのためpoller側は、セッションが0本でも空配列を送る必要がある
 * （送らないと消失を判定できない）。
 *
 * 戻り値の`escalated`は、このリクエストで引き上げ（Issueコメント＋`00.check-user`）を行った件数。
 * 異常終了（#1217）と、Claude Codeが開始しないまま止まっているセッション（#1465）の合計。
 */
export async function reportDispatchSessions(params: {
  hostName: string;
  sessions: DispatchSessionReport[];
  now?: Date;
}): Promise<{ sessions: DispatchSessionView[]; escalated: number }> {
  const now = params.now ?? new Date();
  const existing = await db.dispatchSession.findMany({ where: { host: params.hostName } });
  const existingByName = new Map(existing.map((row) => [row.tmuxSessionName, row]));

  const reportedNames = new Set<string>();
  const escalations: { repositoryFullName: string; issueNumber: number; session: string; exitStatus: number | null }[] =
    [];
  // Claude Codeが開始しないまま止まっているセッション（#1465）。異常終了の引き上げと同じく、
  // DBの更新を終えてからまとめて処理する
  const notStarted: {
    repositoryFullName: string;
    issueNumber: number;
    session: string;
    agent: AgentId | null;
    retrySince?: Date;
  }[] = [];
  // 前の報告で引き上げに失敗した中断（#6836）
  const interruptedRetries: DispatchSession[] = [];
  const notStartedResolved: { repositoryFullName: string; issueNumber: number }[] = [];
  // 停滞の引き上げから動き出したセッション（#5326）。引き上げのラベルを外す
  const stallResolved: { repositoryFullName: string; issueNumber: number }[] = [];

  for (const report of params.sessions) {
    reportedNames.add(report.tmuxSessionName);
    const previous = existingByName.get(report.tmuxSessionName) ?? null;
    const state = resolveSessionState(report);
    const previousEscalated = (previous?.escalatedState ?? null) as DispatchSessionState | null;
    const escalate = shouldEscalateSession(previousEscalated, state);
    const escalatedState = nextEscalatedState(previousEscalated, state, escalate);
    const revived = isRevivedSession(previous?.state as DispatchSessionState | undefined, state);
    // 立ち上がり直した行は前のセッションの様子を捨てるので、判定でも捨てた後の値を見る（#1353）
    const startingTransition = resolveStartingActivityTransition({
      state,
      previousActivity: revived
        ? null
        : ((previous?.activity ?? null) as DispatchSessionActivity | null),
      claudeStarting: report.claudeStarting,
    });
    // 畳む予定（#1817）。**送ってきた巡の値でそのまま置き換える。** 回収スクリプトは毎巡
    // 判定し直し、条件を満たさなくなれば予定を消すので、前の巡の値を残す意味が無い（残すと
    // 作業が再開したセッションに終了予告が出たままになる）。
    // 古いpollerは項目そのものを送ってこない（`undefined`）ので、そのときは触らない。
    const reap =
      report.reapAt === undefined
        ? {}
        : {
            reapAt: report.reapAt === null ? null : new Date(report.reapAt),
            reapReason: report.reapReason ?? null,
          };
    // Codexのセッションの宛先（#2519）。**送ってきた巡の値でそのまま置き換える**（畳む予定と
    // 同じ扱い）。ディレクトリの信頼確認に人が答えれば`false` → `true`へ変わる値なので、
    // 前の巡の値を残す意味が無い。古いpollerは項目そのものを送ってこない（`undefined`）
    const codexThread =
      report.codexThreadKnown === undefined ? {} : { codexThreadKnown: report.codexThreadKnown };
    // UUIDはpollerが読めた巡の値で置き換える。古いpollerが項目を送らない場合は既存値を
    // 触らず、`null`は新しいpollerが未取得と確認した値として消す。
    const codexThreadId =
      report.codexThreadId === undefined ? {} : { codexThreadId: report.codexThreadId };
    // いま何をしているか（#2705）。**送ってきた巡の値でそのまま置き換える**（畳む予定と同じ扱い）。
    // 時刻は「そのステップに入った時刻」で、ホスト側が同じコードの間は書き換えないため、
    // 毎巡上書きしても経過時間は伸び続ける。古いpollerは項目そのものを送ってこない（`undefined`）
    const step =
      report.step === undefined
        ? {}
        : {
            step: report.step,
            stepAt: report.stepAt == null ? null : new Date(report.stepAt),
            stepSeenAt: report.stepSeenAt == null ? null : new Date(report.stepSeenAt),
          };

    // 未コミットの変更の件数（#4881）。**送ってきた巡の値でそのまま置き換える**（畳む予定と同じ
    // 扱い）。古いpollerは項目そのものを送ってこない（`undefined`）ので、そのときは触らない
    const worktreeChanges =
      report.worktreeChangeCount === undefined
        ? {}
        : { worktreeChangeCount: report.worktreeChangeCount };

    const stored = await db.dispatchSession.upsert({
      where: {
        host_tmuxSessionName: {
          host: params.hostName,
          tmuxSessionName: report.tmuxSessionName,
        },
      },
      create: {
        host: params.hostName,
        tmuxSessionName: report.tmuxSessionName,
        repositoryFullName: report.repositoryFullName,
        issueNumber: report.issueNumber,
        state,
        exitStatus: report.paneDeadStatus,
        firstSeenAt: now,
        lastReportedAt: now,
        escalatedState,
        escalatedAt: escalate ? now : null,
        // 1巡目の報告で既に止まっている場合（起動から猶予を過ぎてからpollerが最初に見た場合）
        ...(startingTransition === "enter" ? { activity: "NOT_STARTED", activityAt: now } : {}),
        ...reap,
        agent: report.agent ?? null,
        ...codexThread,
        ...codexThreadId,
        ...step,
        ...worktreeChanges,
        // Remote ControlのURL（#2771）。pollerが引けた巡だけ載る。フックの報告より先に行を
        // 作る1巡目でも、ここで入れば起動直後から「Claude Codeアプリで開く」が出る
        ...(report.remoteControlUrl ? { remoteControlUrl: report.remoteControlUrl } : {}),
      },
      update: {
        repositoryFullName: report.repositoryFullName,
        issueNumber: report.issueNumber,
        state,
        exitStatus: report.paneDeadStatus,
        lastReportedAt: now,
        escalatedState,
        ...(escalate ? { escalatedAt: now } : {}),
        // 立ち上がり直した行は、前のセッションが残した様子を捨てる（#1353）。
        // **`previewUrl`だけは残す。** あれはworktreeに固定のポートを指すので次のセッションでも
        // 繋がる一方、報告は起動時の1回だけで、その時点の行が`GONE`だと（`ALIVE`の行しか
        // 更新しないため）捨てられて二度と載らない。
        // **畳む予定（#1817）も捨てる。** 前のセッションに出ていた「あと3分」が、
        // 起動し直した直後のセッションにそのまま出るのを防ぐ（古いpollerで`reap`が空のときも）
        ...(revived
          ? {
              activity: null,
              activityAt: null,
              remoteControlUrl: null,
              codexThreadId: null,
              // 未コミットの件数も捨てる（#4881）。古いpollerでは送られず、前の値が残るため
              worktreeChangeCount: null,
              firstSeenAt: now,
              reapAt: null,
              reapReason: null,
              // ステップも捨てる（#2705）。前のセッションの「テスト中」が、起動し直した
              // 直後のセッションにそのまま出るのを防ぐ（古いpollerで`step`が空のときも）
              step: null,
              stepAt: null,
              stepSeenAt: null,
              // 「アプリで答える」も捨てる（#2822）。**セッション1本ぶんの設定**なので、
              // 起動し直した直後は既定（画面で受け取る）から始める
              answerInApp: false,
              // 中断・停滞の引き上げも捨てる（#2886）。前のセッションで出ていた停滞パネルが、
              // 起動し直した直後のセッションにそのまま出るのを防ぐ
              interruptedReason: null,
              interruptedAt: null,
              interruptedDetail: null,
              // 引き上げのやり直しも捨てる（#6836）
              interruptedEscalationPending: false,
              notStartedEscalationPending: false,
              // 返事の終了の記録も捨てる（#6809）
              turnEndedAt: null,
              turnEndExcerpt: null,
              turnEndCheckedAt: null,
              // 許可待ちの説明も捨てる（#2971）。`activity`と対の値なので一緒に消す
              waitingTool: null,
              waitingTarget: null,
            }
          : {}),
        // 起動確認で止まっている／人が答えて始まった（#1465）。**`revived`の後に置く**
        // （立ち上がり直した行では、捨てた後の状態から立て直す）
        ...(startingTransition === "enter"
          ? { activity: "NOT_STARTED" as const, activityAt: now }
          : {}),
        ...(startingTransition === "leave"
          ? { activity: null, activityAt: null, notStartedEscalationPending: false }
          : {}),
        // **`revived`の後に置く**（立ち上がり直した行では、捨てた後にこの巡の値を入れる）
        ...reap,
        agent: report.agent ?? null,
        ...codexThread,
        ...codexThreadId,
        ...step,
        ...worktreeChanges,
        // **`revived`の後に置く**（立ち上がり直した行では、捨てた後にこの巡のURLを入れる。
        // 引くのは同じtmux名を持つ最新の記録なので、前のセッションのURLは載らない）
        ...(report.remoteControlUrl ? { remoteControlUrl: report.remoteControlUrl } : {}),
      },
    });

    // 停滞の引き上げを受けていた行が、この巡のステップの報告で動き出した（#5326）
    if (hasSessionLeftStall(previous ? toSessionView(previous) : null, toSessionView(stored))) {
      stallResolved.push({
        repositoryFullName: stored.repositoryFullName,
        issueNumber: stored.issueNumber,
      });
    }

    // セッション行は回収されるため、開始時の担当だけは別に残す（#4037）。
    // NOT_STARTEDは実行前の確認待ちなので担当の切替とは扱わない。
    if (stored.activity !== "NOT_STARTED") {
      await recordImplementationRun({
        repositoryFullName: stored.repositoryFullName, issueNumber: stored.issueNumber,
        runKey: `local:${stored.id}:${stored.firstSeenAt.toISOString()}`,
        agent: resolveIssueImplementationAgent(stored), source: "local",
        startedAt: stored.firstSeenAt,
      });
    }

    // 同じtmux名で起動し直した場合はDB上のDispatchSession行を再利用するため、前回実行の
    // タイムラインをここで明示的に捨てる。実行単位を跨いだ会話・stepが新しいセッション詳細へ
    // 混ざらないようにし、この巡の「セッション開始」から新しい履歴を作り直す。
    if (revived) {
      try {
        await db.dispatchSessionTimelineEvent.deleteMany({ where: { sessionId: stored.id } });
      } catch {
        // タイムラインは補助情報なので、履歴の初期化失敗でセッション報告本体を止めない。
      }
    }

    // pollerが既に運んでいる状態・固定語彙のstepだけを時系列へ残す。画面や転記の本文、
    // コマンド・tool結果はここへ入れない。会話本文はtimeline APIの許可済みイベントだけが担う。
    const previousStep = revived ? null : previous?.step;
    // 古いpollerはstepを送らない。省略値は保存済みの値を引き継いで毎巡の重複記録を防ぐが、
    // 明示的なnullは終了時などにstepを消したことを表すため、区別してそのまま反映する。
    const currentStep = report.step === undefined ? previousStep : report.step;
    const stateChanged = !previous || revived || previous.state !== state;
    if (stateChanged || previousStep !== currentStep) {
      // 終了・異常終了を作業イベントで覆わないよう、状態変化をstepより優先する。
      const title = stateChanged
        ? state === "ALIVE"
          ? "セッション開始"
          : state === "EXITED"
            ? "セッション終了"
            : state === "FAILED"
              ? "セッション異常終了"
              : "セッション消失"
        : currentStep
          ? buildTimelineStepTitle(currentStep)
          : "作業状態を解除";
      try {
        await db.dispatchSessionTimelineEvent.create({
          data: {
            sessionId: stored.id,
            source: "session",
            occurredAt: now,
            kind: stateChanged || !currentStep ? "event" : "step",
            title,
          },
        });
        // 長時間セッションでもサーバー生成履歴が無制限に増えないよう、表示上限と同じ件数へ
        // 切り詰める。transcript側も含めた全イベントの最新N件を残す。
        const overflow = await db.dispatchSessionTimelineEvent.findMany({
          where: { sessionId: stored.id },
          orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
          skip: SESSION_TIMELINE_MAX_EVENTS,
          select: { id: true },
        });
        if (overflow.length > 0) {
          await db.dispatchSessionTimelineEvent.deleteMany({
            where: { id: { in: overflow.map((event) => event.id) } },
          });
        }
      } catch {
        // タイムラインは表示用の補助情報であり、重複記録の失敗でセッション報告本体を止めない。
      }
    }

    if (startingTransition === "enter") {
      notStarted.push({
        repositoryFullName: report.repositoryFullName,
        issueNumber: report.issueNumber,
        session: report.tmuxSessionName,
        agent: parseAgentId(report.agent),
      });
    }
    // 前の報告で引き上げに失敗したぶんをやり直す（#6836）。様子・中断の記録は消さない
    if (
      startingTransition === "none" &&
      state === "ALIVE" &&
      stored.activity === "NOT_STARTED" &&
      stored.notStartedEscalationPending
    ) {
      notStarted.push({
        repositoryFullName: report.repositoryFullName,
        issueNumber: report.issueNumber,
        session: report.tmuxSessionName,
        agent: parseAgentId(report.agent),
        retrySince: stored.activityAt ?? now,
      });
    }
    if (stored.interruptedEscalationPending && state === "ALIVE") {
      interruptedRetries.push(stored);
    }
    if (startingTransition === "leave") {
      notStartedResolved.push({
        repositoryFullName: report.repositoryFullName,
        issueNumber: report.issueNumber,
      });
    }

    if (escalate) {
      escalations.push({
        repositoryFullName: report.repositoryFullName,
        issueNumber: report.issueNumber,
        session: report.tmuxSessionName,
        exitStatus: report.paneDeadStatus,
      });
    }
  }

  // 報告に含まれなくなった行はGONEへ倒す。**削除しない。**
  // 引き上げ済みかどうか（escalatedState）を覚えておく必要があるのと、画面が「終わった
  // セッション」を出せるようにするため。
  const goneRows = existing.filter(
    (row) => !reportedNames.has(row.tmuxSessionName) && row.state !== "GONE",
  );
  const goneNames = goneRows.map((row) => row.tmuxSessionName);
  if (goneNames.length > 0) {
    await db.dispatchSession.updateMany({
      where: { host: params.hostName, tmuxSessionName: { in: goneNames } },
      data: {
        state: "GONE",
        lastReportedAt: now,
        // 消えた時点で引き上げの記録は落とす。同じ名前で起動し直して再び落ちたときに、
        // 前回の記録が残っていると2回目の引き上げが起きない
        escalatedState: null,
      },
    });

    // 報告から消えたセッションは上のupsertループを通らないため、GONEへの状態変化も
    // ここでタイムラインへ残す。表示用の補助履歴なので、記録失敗で報告APIは止めない。
    for (const row of goneRows) {
      try {
        await db.dispatchSessionTimelineEvent.create({
          data: {
            sessionId: row.id,
            source: "session",
            occurredAt: now,
            kind: "event",
            title: "セッション消失",
          },
        });
      } catch {
        // タイムラインの記録失敗はセッション状態の更新を妨げない。
      }
    }
  }

  // 何も記録を残さずに終わったセッションを締める（#1119）。**`markDispatchSessionEnded`と
  // 二重に呼ばれうるが、投稿は1回で済む**（`session-wrapup.ts`が自分のマーカーを「記録あり」に
  // 数える）。ここを残しておかないと、`SIGKILL`・ホストの再起動で`trap`を通らなかったセッションを
  // 拾えない（#1321の多層防御と同じ理由）。
  //
  // **引き上げ（`escalations`）と同じく、失敗で報告APIを落とさない。**
  for (const row of goneRows) {
    if (await isSuspendedForDependencyWait(row.repositoryFullName, row.issueNumber)) continue;
    await postSessionWrapupComment({
      repositoryFullName: row.repositoryFullName,
      issueNumber: row.issueNumber,
      hostName: params.hostName,
      tmuxSessionName: row.tmuxSessionName,
      firstSeenAt: row.firstSeenAt,
      now,
    });
  }

  await db.dispatchSession.deleteMany({
    where: {
      host: params.hostName,
      state: "GONE",
      lastReportedAt: { lt: new Date(now.getTime() - GONE_SESSION_RETENTION_MS) },
    },
  });

  // **引き上げの失敗で報告APIを失敗させない。** pollerは報告の失敗で処理を止めない取り決めなので、
  // ここで500を返しても状態は既に保存済みで、pollerにできることは何も無い。
  let escalated = 0;
  for (const target of escalations) {
    const ok = await escalateFailedSession({
      repositoryFullName: target.repositoryFullName,
      issueNumber: target.issueNumber,
      hostName: params.hostName,
      tmuxSessionName: target.session,
      exitStatus: target.exitStatus,
    });
    if (ok) {
      escalated += 1;
    } else {
      // 引き上げ済みの印を戻し、次の報告でやり直す
      await db.dispatchSession.updateMany({
        where: { host: params.hostName, tmuxSessionName: target.session, escalatedState: "FAILED" },
        data: { escalatedState: null },
      });
    }
  }

  // 起動確認で止まっているセッション（#1465）。**引き上げと同じく、失敗で報告APIを落とさない。**
  for (const target of notStarted) {
    const ok = await escalateNotStartedSession({
      repositoryFullName: target.repositoryFullName,
      issueNumber: target.issueNumber,
      hostName: params.hostName,
      tmuxSessionName: target.session,
      agent: target.agent,
      retrySince: target.retrySince,
    });
    if (ok) escalated += 1;
    // 失敗なら印を立てて次の報告でやり直し、やり直しが通ったら下ろす（#6836）
    if (ok === (target.retrySince !== undefined)) {
      await db.dispatchSession.updateMany({
        where: { host: params.hostName, tmuxSessionName: target.session },
        data: { notStartedEscalationPending: !ok },
      });
    }
  }
  for (const row of interruptedRetries) {
    // 動き出したセッションは、人の続け方を待っていないので引き上げない
    const stalled = describeSessionStall(toSessionView(row)) !== null;
    if (stalled) {
      const ok = await escalateInterruptedSession({
        repositoryFullName: row.repositoryFullName,
        issueNumber: row.issueNumber,
        hostName: params.hostName,
        tmuxSessionName: row.tmuxSessionName,
        detail: row.interruptedDetail,
        remoteControlUrl: row.remoteControlUrl,
        reason: parseSessionInterruptedReason(row.interruptedReason) ?? "api_error",
        retrySince: row.interruptedAt ?? now,
      });
      if (!ok) continue;
      escalated += 1;
    }
    await db.dispatchSession.updateMany({
      where: { id: row.id, interruptedAt: row.interruptedAt },
      data: { interruptedEscalationPending: false },
    });
  }
  for (const target of notStartedResolved) {
    await resolveNotStartedSession({
      repositoryFullName: target.repositoryFullName,
      issueNumber: target.issueNumber,
    });
  }
  for (const target of stallResolved) {
    await resolveInterruptedSession(target);
  }

  const saved = await db.dispatchSession.findMany({
    where: { host: params.hostName },
    orderBy: { lastReportedAt: "desc" },
  });
  return { sessions: saved.map(toSessionView), escalated };
}

/** `SessionUsage`の行とセッションを突き合わせるキー。ホスト・`owner/repo`・Issue番号で決まる */
function sessionUsageKey(host: string, repositoryFullName: string, issueNumber: number): string {
  return `${host}\n${repositoryFullName}\n${issueNumber}`;
}

/** `SessionUsage.models`はモデルIDのJSON配列。壊れていれば無かったことにする */
function parseUsageModels(models: string): string[] {
  try {
    const parsed: unknown = JSON.parse(models);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((model): model is string => typeof model === "string");
  } catch {
    return [];
  }
}

/**
 * そのセッションが**実際に使っているモデル**を引き当てる（#2723）。
 *
 * 「おまかせ」でも「設定に従う」でも、起動したモデルは画面から見えなかった。指定した値
 * （`DispatchJob.claudeModel`）は残っているが、`auto`（CLIの既定）では何で立ったのか分からず、
 * ジョブの行はしばらくすると消える。
 *
 * **出どころは転記の集計（`SessionUsage.models`）しか無い。** サブPCのpollerが5分ごとに
 * 報告しているもので、**最初の応答が集計されるまでは空**になる（起動直後は出ない）。
 *
 * 突き合わせはホスト・`owner/repo`・Issue番号で行う（`SessionUsage`は転記のファイル名と
 * 作業ディレクトリから作られるので、tmuxのセッション名を持っていない）。**同じIssueの前回の
 * セッションを拾わないよう、`endedAt`がそのセッションの`firstSeenAt`以降の行だけを見る。**
 *
 * 推論の深さ（#6845）も同じ行から取る。Codexの行も同じ形で突き合わせる。
 */
async function resolveSessionModels(
  sessions: readonly DispatchSession[],
): Promise<Map<string, { models: string[]; effort: string | null }>> {
  const resolved = new Map<string, { models: string[]; effort: string | null }>();
  if (sessions.length === 0) return resolved;

  // いちばん古いセッションの開始時刻より前の行は、どのセッションにも当たらない
  const earliest = sessions.reduce(
    (oldest, session) => (session.firstSeenAt < oldest ? session.firstSeenAt : oldest),
    sessions[0].firstSeenAt,
  );
  const rows = await db.sessionUsage.findMany({
    where: {
      agent: { in: ["claude", "codex"] },
      endedAt: { gte: earliest },
      OR: sessions.map((session) => ({
        host: session.host,
        // ownerまで一致する行だけ。同名の別リポジトリのモデルを出さない
        repositoryFullName: session.repositoryFullName,
        issueNumber: session.issueNumber,
      })),
    },
    select: {
      host: true,
      agent: true,
      repositoryFullName: true,
      issueNumber: true,
      models: true,
      effort: true,
      endedAt: true,
    },
    // 同じセッションに複数の転記が当たる（再開したセッション）ことがあるので、
    // 新しい順に読んで最初に当たったものを採る
    orderBy: { endedAt: "desc" },
  });

  for (const session of sessions) {
    const agent = resolveIssueImplementationAgent({
      agent: session.agent,
      codexThreadKnown: session.codexThreadKnown ?? null,
    });
    const latest = rows.find(
      (row) =>
        row.host === session.host &&
        row.agent === agent &&
        row.repositoryFullName?.toLowerCase() === session.repositoryFullName.toLowerCase() &&
        row.issueNumber === session.issueNumber &&
        row.endedAt >= session.firstSeenAt,
    );
    if (!latest) continue;
    const models = parseUsageModels(latest.models);
    if (models.length > 0) {
      resolved.set(sessionUsageKey(session.host, session.repositoryFullName, session.issueNumber), {
        models,
        effort: latest.effort ?? null,
      });
    }
  }
  return resolved;
}

/**
 * 起動ジョブの払い出し（`claimedAt`）から、pollerの初回報告（`firstSeenAt`）までに許容する時間（#6864）。
 *
 * 過去に終了した起動ジョブが、そのあと端末から手動起動されたセッションへ誤って結び付かないよう
 * 起動の所要時間内だけに絞る。`claimedAt`も`firstSeenAt`もサーバー時計なので時刻差の補正は要らない。
 */
const SESSION_LAUNCH_MATCH_WINDOW_MS = 10 * 60 * 1000;

/**
 * 起動ジョブの列から、実際に払い出されたモデルを復元する（#6864）。
 *
 * `POST /api/dispatch/claim`はClaude・Codexの`null`を固定既定値へ補完して渡す。一方`auto`は
 * CLI任せ（指定なし）、Geminiの`null`もCLIの既定なので`null`としてエージェント名だけを出す。
 */
function resolveLaunchRequestedModel(
  agent: AgentId,
  job: { claudeModel: string | null; codexModel: string | null; geminiModel: string | null },
): string | null {
  switch (agent) {
    case "claude":
      if (job.claudeModel === "auto") return null;
      return job.claudeModel ?? CLAUDE_LOCAL_MODEL_DEFAULT;
    case "codex":
      if (job.codexModel === "auto") return null;
      return parseCodexLocalModel(job.codexModel) ?? CODEX_MODEL_DEFAULT;
    case "gemini":
      return parseGeminiModel(job.geminiModel);
  }
}

/**
 * 実モデルが未集計のセッションに限り、対応する`LAUNCH`ジョブのモデルを引き当てる（#6864）。
 *
 * ホスト（`claimedByHost`）・エージェント・リポジトリ・Issue番号・`claimedAt <= firstSeenAt`かつ
 * 起動所要時間内・失敗／取消を除く（報告順の前後により`CLAIMED`・`RUNNING`も含める）の最新1件だけを見る。
 */
async function resolveSessionRequestedModels(
  sessions: readonly DispatchSession[],
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (sessions.length === 0) return resolved;

  const earliest = new Date(
    sessions.reduce(
      (oldest, session) => Math.min(oldest, session.firstSeenAt.getTime()),
      sessions[0].firstSeenAt.getTime(),
    ) - SESSION_LAUNCH_MATCH_WINDOW_MS,
  );
  const latest = new Date(
    sessions.reduce(
      (newest, session) => Math.max(newest, session.firstSeenAt.getTime()),
      sessions[0].firstSeenAt.getTime(),
    ),
  );
  const jobs = await db.dispatchJob.findMany({
    where: {
      kind: "LAUNCH",
      status: { in: ["CLAIMED", "RUNNING", "SUCCEEDED"] },
      claimedAt: { gte: earliest, lte: latest },
      OR: sessions.map((session) => ({
        claimedByHost: session.host,
        repositoryFullName: session.repositoryFullName,
        issueNumber: session.issueNumber,
      })),
    },
    select: {
      claimedByHost: true,
      repositoryFullName: true,
      issueNumber: true,
      agent: true,
      claudeModel: true,
      codexModel: true,
      geminiModel: true,
      claimedAt: true,
    },
    orderBy: { claimedAt: "desc" },
  });

  for (const session of sessions) {
    const agent = resolveIssueImplementationAgent({
      agent: session.agent,
      codexThreadKnown: session.codexThreadKnown ?? null,
    });
    const firstSeenMs = session.firstSeenAt.getTime();
    const windowStartMs = firstSeenMs - SESSION_LAUNCH_MATCH_WINDOW_MS;
    const matched = jobs.find(
      (job) =>
        job.claimedByHost === session.host &&
        readAgentId(job.agent) === agent &&
        job.repositoryFullName.toLowerCase() === session.repositoryFullName.toLowerCase() &&
        job.issueNumber === session.issueNumber &&
        job.claimedAt !== null &&
        job.claimedAt.getTime() <= firstSeenMs &&
        job.claimedAt.getTime() >= windowStartMs,
    );
    if (!matched) continue;
    const requestedModel = resolveLaunchRequestedModel(agent, matched);
    if (requestedModel) {
      resolved.set(
        sessionUsageKey(session.host, session.repositoryFullName, session.issueNumber),
        requestedModel,
      );
    }
  }
  return resolved;
}

/** 画面へ返すセッション一覧。`listDispatchState`から呼ぶ */
export async function listDispatchSessions(now: Date = new Date()): Promise<DispatchSessionView[]> {
  const sessions = await db.dispatchSession.findMany({
    where: {
      OR: [
        { state: { in: ["ALIVE", "EXITED", "FAILED"] } },
        { lastReportedAt: { gte: new Date(now.getTime() - GONE_SESSION_RETENTION_MS) } },
      ],
    },
    orderBy: { lastReportedAt: "desc" },
    take: 100,
  });
  // 実際に動いているモデル（#2723）は1クエリでまとめて引く。Issueのタイトルを
  // `listDispatchState`が一括で引いているのと同じ理由で、1件ずつ引かない
  const models = await resolveSessionModels(sessions);
  const unresolved = sessions.filter(
    (session) =>
      !(models.get(sessionUsageKey(session.host, session.repositoryFullName, session.issueNumber))?.models.length),
  );
  const requestedModels = await resolveSessionRequestedModels(unresolved);
  return sessions.map((session) => {
    const key = sessionUsageKey(session.host, session.repositoryFullName, session.issueNumber);
    const usage = models.get(key);
    const sessionModels = usage?.models ?? [];
    return {
      ...toSessionView(session),
      models: sessionModels,
      requestedModel: sessionModels.length > 0 ? null : (requestedModels.get(key) ?? null),
      effort: usage?.effort ?? null,
    };
  });
}
