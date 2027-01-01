import { describeDependencySchedule } from "@/lib/dispatch/dependency-wait";
import {
  findSessionReportedJobForIssue,
  isActiveDispatchJobStatus,
  isLaunchAwaitingSessionReport,
  type DispatchJobView,
} from "@/lib/dispatch/dispatch-job";
import { describeSessionPermission, isSessionWaitingInput } from "@/lib/dispatch/issue-session";
import {
  buildIssueQueueStates,
  describeIssueQueueState,
  findIssueQueueState,
} from "@/lib/dispatch/issue-queue-state";
import { summarizeDispatchQueue } from "@/lib/dispatch/queue-summary";
import type { CheckUserReason } from "@/lib/github/approval-labels";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { describeSessionStall } from "@/lib/dispatch/session-stall";
import {
  isPlanReviewListStateHolding,
  type PlanReviewListState,
} from "@/lib/dispatch/plan-review-list-state";

/**
 * Issueの「いま何を待っているか」と「次に何をするか」を1つにまとめた表示用の状態（#4425）。
 *
 * 一覧の行・Issue詳細（PC・スマホ）が同じ入力から同じ結果を得るための純関数。
 * 判定の材料は呼び出し側が既存の関数（`findPlanRequestForIssue`・`describeSessionPermission`・
 * `resolvePlanReviewListState`など）で解決して渡す。ここで材料を取り直さない。
 *
 * **ボタンの名前は、押して起きることと一致させる。** 一覧の行のボタンは詳細へ移動するだけで
 * 承認・マージはその場で行わないため、「計画を確認」「PRを確認」「質問を確認」と書く。
 */
export type IssueAttentionKind =
  | "permission"
  | "input"
  | "command"
  | "question"
  | "plan"
  | "merge"
  | "plan-review-creating"
  | "plan-review-queued"
  | "error"
  | "stalled"
  | "responded"
  | "dependency"
  | "reserved"
  | "running"
  | "queued"
  | "manual"
  | "not-started";

/** 色の意味。色だけで伝えないため、表示側は必ずアイコンと文言を併用する */
export type IssueAttentionTone = "needs-user" | "blocked" | "error" | "running" | "idle";

export type IssueAttentionInput = {
  /** 外部（Claude Codeアプリ・端末）でしか解消できない権限待ち */
  permissionPending: boolean;
  questionPending: boolean;
  /** コマンドの実行許可を待っている（#6754）。質問とは別の状態として言う */
  commandPending?: boolean;
  planPending: boolean;
  mergePending: boolean;
  planReviewState: PlanReviewListState | null;
  /**
   * セッションが入力待ち（`isSessionWaitingInput`）。`waitingTool`が無い質問・選択フォームの待ちは
   * `permissionPending`に出ないため、ここで拾う。アプリで答えられる待ち・マージ待ちより後に見る
   */
  inputPending?: boolean;
  /** 起動ジョブの失敗など、人が見ないと進まないエラー */
  failed?: boolean;
  /** 依存先の完了待ち。依存先の表示名（`#4375`など） */
  dependencyWaitLabel?: string | null;
  /** 日時を決めた依存待ちの予定（「1/7 9:00に自動で再開します」。#6730） */
  dependencyWaitSchedule?: string | null;
  /**
   * セッションが停滞の引き上げ（`describeSessionStall`）を受けたまま動いていない（#4562）。
   * 計画を提示せずに止まった・文章で問いかけて止まった、など。人が続け方を送るまで進まない
   */
  stalled?: boolean;
  /** 手作業で、いまあなたの番（`isUserManualStepTurn`。#6734） */
  manualStepTurn?: boolean;
  /**
   * セッションは生きているが応答を終えている（`activity === "RESPONDED"`。#4562）。
   * 作業完了か次の指示待ちで、**「実装を進めています」とは言えない**
   */
  responded?: boolean;
  /** 予約実行に積まれている */
  reserved: boolean;
  /** 実行キューでの待ち（「順番待ち 2番目」「起動中」） */
  queueLabel?: string | null;
  running: boolean;
  /** まだ着手していない（openで、進捗がReady・未設定のとき）。他の待ちが無ければ「未着手」を返す */
  notStarted: boolean;
  /** 終了したセッションが残っている（「作業を再開」が出る）。未着手の案内を再開向けに変える */
  sessionEnded?: boolean;
};

export type IssueAttention = {
  kind: IssueAttentionKind;
  tone: IssueAttentionTone;
  /** 代表状態（短い名詞） */
  label: string;
  /** 次の行動。人の操作が要らないときは「操作は不要」で始まる文 */
  nextAction: string;
  /** 人が何かをする必要があるか。要対応の判別に使う */
  needsUser: boolean;
  /** 一覧の行に出す遷移ボタンの名前（押すと詳細が開くだけ）。無ければnull */
  openButtonLabel: string | null;
};

/** 何も言うことが無い（進行中の通常段階・完了済みなど）ときはnullを返し、表示側は何も出さない */
export function resolveIssueAttention(input: IssueAttentionInput): IssueAttention | null {
  if (input.permissionPending) {
    return {
      kind: "permission",
      tone: "blocked",
      label: "権限待ち",
      nextAction: "Claude Codeアプリまたは端末でアクセスの許可を選んでください（この画面では解消できません）",
      needsUser: true,
      openButtonLabel: null,
    };
  }
  if (input.failed) {
    return {
      kind: "error",
      tone: "error",
      label: "エラー",
      nextAction: "実行に失敗しています。詳細で原因を確認してください",
      needsUser: true,
      openButtonLabel: "詳細を確認",
    };
  }
  if (input.commandPending) {
    return {
      kind: "command",
      tone: "needs-user",
      label: "実行の許可待ち",
      nextAction: "実行するコマンドを確認して、許可か却下を返してください",
      needsUser: true,
      openButtonLabel: "コマンドを確認",
    };
  }
  if (input.questionPending) {
    return {
      kind: "question",
      tone: "needs-user",
      label: "質問への回答待ち",
      nextAction: "質問を確認して回答してください",
      needsUser: true,
      openButtonLabel: "質問を確認",
    };
  }
  if (input.planPending) {
    return {
      kind: "plan",
      tone: "needs-user",
      label: "計画の承認待ち",
      nextAction: "計画を確認して、承認または修正を送ってください",
      needsUser: true,
      openButtonLabel: "計画を確認",
    };
  }
  if (input.mergePending) {
    return {
      kind: "merge",
      tone: "needs-user",
      label: "マージ待ち",
      nextAction: "自動マージされなかった理由とPRを確認してください",
      needsUser: true,
      openButtonLabel: "PRを確認",
    };
  }
  if (input.stalled) {
    return {
      kind: "stalled",
      tone: "blocked",
      label: "停止中・要確認",
      nextAction: "セッションが止まっています。詳細の「セッションが停滞しています」で理由を確認し、続け方を送ってください",
      needsUser: true,
      openButtonLabel: "詳細を確認",
    };
  }
  if (isPlanReviewListStateHolding(input.planReviewState)) {
    // 起動待ちはまだ何も動いていないので、作成中と言わない（#5667）
    if (input.planReviewState === "queued") {
      return {
        kind: "plan-review-queued",
        tone: "idle",
        label: "計画レビュー起動待ち",
        nextAction: "操作は不要（レビュー開始待ち）",
        needsUser: false,
        openButtonLabel: null,
      };
    }
    return {
      kind: "plan-review-creating",
      tone: "running",
      label: "計画レビュー作成中",
      nextAction: "操作は不要（レビュー作成中）",
      needsUser: false,
      openButtonLabel: null,
    };
  }
  if (input.inputPending) {
    return {
      kind: "input",
      tone: "needs-user",
      label: "入力待ち",
      nextAction: "Claude Codeアプリまたは端末で、セッションからの確認に答えてください",
      needsUser: true,
      openButtonLabel: null,
    };
  }
  if (input.dependencyWaitLabel) {
    return {
      kind: "dependency",
      tone: "idle",
      label: "依存待ち",
      nextAction: `操作は不要（${
        input.dependencyWaitSchedule ?? `${input.dependencyWaitLabel}の完了待ち`
      }）`,
      needsUser: false,
      openButtonLabel: null,
    };
  }
  // 応答を終えたセッションに「実装を進めています・操作不要」を出し続けない（#4562）。
  // 正常完了・PR作成後もこの形になるため、要対応（`needsUser`）にはしない
  if (input.responded) {
    return {
      kind: "responded",
      tone: "idle",
      label: "応答終了",
      nextAction: "セッションは応答を終えています（作業完了か次の指示待ち）。続ける場合は追加指示を送ってください",
      needsUser: false,
      openButtonLabel: null,
    };
  }
  if (input.running) {
    return {
      kind: "running",
      tone: "running",
      label: "実行中",
      nextAction: "操作は不要（実装中）",
      needsUser: false,
      openButtonLabel: null,
    };
  }
  if (input.queueLabel) {
    return {
      kind: "queued",
      tone: "idle",
      label: input.queueLabel,
      nextAction: "操作は不要（開始待ち）",
      needsUser: false,
      openButtonLabel: null,
    };
  }
  if (input.reserved) {
    return {
      kind: "reserved",
      tone: "idle",
      label: "予約済み",
      nextAction: "操作は不要（予約枠で自動開始）",
      needsUser: false,
      openButtonLabel: null,
    };
  }
  if (input.manualStepTurn) {
    return {
      kind: "manual",
      tone: "needs-user",
      label: "あなたの作業",
      nextAction: "手順を確かめて操作し、AIに確認を依頼してください",
      needsUser: true,
      openButtonLabel: null,
    };
  }
  if (!input.notStarted) return null;
  return {
    kind: "not-started",
    tone: "idle",
    label: "未着手",
    nextAction: input.sessionEnded
      ? "前回の続きから作業を再開できます"
      : "実装を開始するか、計画を立案できます",
    needsUser: false,
    openButtonLabel: null,
  };
}

/**
 * Issue詳細で、代表状態の帯がタイトル欄の確認待ちバッジと同じことを言うか（#6021）。
 * 真なら帯を出さない。一覧の行はバッジを持たないので使わない。
 *
 * **バッジの理由（`01.check-*`）と帯の種類が一致するときだけ**隠す。理由が読めない・食い違う
 * ときは帯にしか無い情報があるので残す。権限待ち・エラー・停滞なども同じく残す。
 */
export function isAttentionCoveredByCheckUserBadge(params: {
  attention: IssueAttention;
  /** バッジに出ている理由。バッジを出していない・理由ラベルが無いならnull */
  badgeReason: CheckUserReason | null;
  /** 状態カードに案内パネルが出ているか（`isCheckUserNoticeShownInStatus`） */
  noticeShown: boolean;
}): boolean {
  const { attention, badgeReason, noticeShown } = params;
  switch (attention.kind) {
    case "plan":
      return badgeReason === "plan";
    case "command":
    case "question":
      return badgeReason === "input";
    case "merge":
      return badgeReason === "merge";
    // 入力待ちの行き先は案内パネルが言う。出ていなければ帯が唯一の案内になる
    case "input":
      return badgeReason === "input" && noticeShown;
    default:
      return false;
  }
}

/**
 * Issue詳細（PC・スマホ）が`resolveIssueAttention`を呼ぶための材料の組み立て。
 *
 * 詳細は一覧と違い、セッションの要約・計画／質問のリクエストを直接持っている。PCとスマホで
 * 同じ組み立てを2回書かないよう、ここで1回だけ書く（#4425）。
 */
export function resolveIssueDetailAttention(params: {
  issue: { state: string; projectStatus: string | null };
  session: { state: string } | null;
  permissionPending: boolean;
  planDecisionPending: boolean;
  questionAnswerPending: boolean;
  commandApprovalPending?: boolean;
  mergeApprovalPending: boolean;
  /** 計画レビューを作成中か（`isPlanReviewAttentionHeld`の結果。一覧の`creating`と同じ集合） */
  planReviewCreating: boolean;
  /**
   * 実行状況（ジョブ・セッション）の取得が済んでいるか（#5417）。未取得の間の`planReviewCreating`は
   * 「橙を出さないための保留」にすぎず、実際にレビューを作成中とは限らない。
   * 計画承認待ちの詳細を開いた直後に「計画レビュー作成中」が一瞬出るのを防ぐため、未取得なら何も出さない。
   * 省略時は取得済みとして扱う。
   */
  stateLoaded?: boolean;
  dependencyWaitLabel?: string | null;
  dependencyWaitSchedule?: string | null;
  /** `resolveSessionAttentionFlags`の結果（#4562） */
  stalled?: boolean;
  responded?: boolean;
  /** `resolveSessionAttentionFlags`の結果。入力待ち */
  inputPending?: boolean;
  reserved: boolean;
  queueLabel?: string | null;
  manualStepTurn?: boolean;
}): IssueAttention | null {
  const planReviewCreating = params.planReviewCreating;
  if (planReviewCreating && params.stateLoaded === false) return null;
  const attention = resolveIssueAttention({
    permissionPending: params.permissionPending,
    questionPending: params.questionAnswerPending,
    commandPending: params.commandApprovalPending ?? false,
    planPending: params.planDecisionPending && !planReviewCreating,
    mergePending: params.mergeApprovalPending,
    planReviewState: planReviewCreating ? "creating" : null,
    // 立て直しを積んだ後は、前の失敗ではなく起動の進み具合を言う
    failed: params.session?.state === "FAILED" && !params.queueLabel,
    dependencyWaitLabel: params.dependencyWaitLabel ?? null,
    dependencyWaitSchedule: params.dependencyWaitSchedule ?? null,
    stalled: params.stalled ?? false,
    responded: params.responded ?? false,
    inputPending: params.inputPending ?? false,
    reserved: params.reserved,
    queueLabel: params.queueLabel ?? null,
    manualStepTurn: params.manualStepTurn,
    running: params.session?.state === "ALIVE",
    sessionEnded: params.session !== null && params.session.state !== "ALIVE",
    notStarted:
      params.issue.state === "open" &&
      (params.issue.projectStatus === null || params.issue.projectStatus === "Ready"),
  });
  // 実行状況の読み込み前はセッションの有無が分からないので、「未着手」と言い切らない（#6659）
  return params.stateLoaded === false && attention?.kind === "not-started" ? null : attention;
}

/**
 * 起動を依頼してから、セッションが画面に現れるまでの段階（#6659）。
 *
 * - `pending` … 起動ジョブが順番待ち・起動中。`label`は一覧の進捗バーと同じ文言
 * - `awaiting-report` … 起動ジョブは成功したが、セッションの報告がまだ届いていない
 *
 * この間はセッションが無いので、何もしないと「未着手」に見える。
 */
export type IssueLaunchProgress = { phase: "pending" | "awaiting-report"; label: string };

export function resolveIssueLaunchProgress(params: {
  /** 全ジョブ（`dispatch.jobs`）。画面の`LAUNCH`限定の1件を渡さないこと（手作業が漏れる） */
  jobs: readonly DispatchJobView[];
  sessions: readonly DispatchSessionView[];
  concurrency: number | null;
  repositoryFullName: string;
  issueNumber: number;
  /** 描画前で現在時刻が無ければnull（報告待ちは判定しない） */
  now: Date | null;
}): IssueLaunchProgress | null {
  const { jobs, sessions, repositoryFullName, issueNumber, now } = params;
  const job = findSessionReportedJobForIssue(jobs, repositoryFullName, issueNumber);
  if (!job) return null;
  if (isActiveDispatchJobStatus(job.status)) {
    const state = findIssueQueueState(
      buildIssueQueueStates(summarizeDispatchQueue(jobs, params.concurrency)),
      repositoryFullName,
      issueNumber,
    );
    return { phase: "pending", label: state ? describeIssueQueueState(state) : "起動中" };
  }
  if (now && isLaunchAwaitingSessionReport({ job, sessions, now })) {
    return { phase: "awaiting-report", label: "起動中" };
  }
  return null;
}

/**
 * PC・スマホの詳細が、手元の状態からそのまま代表状態を引くための入口（#4436）。
 *
 * 許可待ちの判定と依存待ちの引き当てまでここで行い、画面側に同じ組み立てを2回書かない。
 */
export function resolveIssueDetailAttentionFromState(params: {
  issue: { state: string; projectStatus: string | null; repositoryFullName: string; number: number };
  session: Parameters<typeof describeSessionPermission>[0] | null;
  dependencyWaits: Parameters<typeof findActiveDependencyWaitLabel>[0] | undefined;
  planDecisionPending: boolean;
  questionAnswerPending: boolean;
  commandApprovalPending?: boolean;
  mergeApprovalPending: boolean;
  planReviewCreating: boolean;
  stateLoaded?: boolean;
  reserved: boolean;
  manualStepTurn?: boolean;
  /** 起動の進み具合を引く材料（`resolveIssueLaunchProgress`） */
  dispatch?: {
    jobs: readonly DispatchJobView[];
    sessions: readonly DispatchSessionView[];
    concurrency: number | null;
  };
}): IssueAttention | null {
  const launch = params.dispatch
    ? resolveIssueLaunchProgress({
        ...params.dispatch,
        repositoryFullName: params.issue.repositoryFullName,
        issueNumber: params.issue.number,
        now: new Date(),
      })
    : null;
  return resolveIssueDetailAttention({
    stateLoaded: params.stateLoaded,
    issue: params.issue,
    session: params.session,
    permissionPending: params.session ? describeSessionPermission(params.session) !== null : false,
    planDecisionPending: params.planDecisionPending,
    questionAnswerPending: params.questionAnswerPending,
    commandApprovalPending: params.commandApprovalPending,
    mergeApprovalPending: params.mergeApprovalPending,
    planReviewCreating: params.planReviewCreating,
    dependencyWaitLabel: findActiveDependencyWaitLabel(
      params.dependencyWaits ?? [],
      params.issue.repositoryFullName,
      params.issue.number,
    ),
    dependencyWaitSchedule: findActiveDependencyWaitSchedule(
      params.dependencyWaits ?? [],
      params.issue.repositoryFullName,
      params.issue.number,
    ),
    ...resolveSessionAttentionFlags(params.session),
    reserved: params.reserved,
    manualStepTurn: params.manualStepTurn,
    queueLabel: launch?.label ?? null,
  });
}

/**
 * セッションが「停滞の引き上げを受けたまま」か「応答を終えている」かを、一覧と詳細で同じ材料から
 * 引く（#4562）。入力待ちは`inputPending`だけが真。
 * `running`（生きている）・`failed`（異常終了）もここで引き、一覧と詳細で食い違わせない（#6659）。
 */
export function resolveSessionAttentionFlags(
  session: DispatchSessionView | null,
): {
  stalled: boolean;
  responded: boolean;
  inputPending: boolean;
  running: boolean;
  failed: boolean;
} {
  if (!session || session.state !== "ALIVE") {
    return {
      stalled: false,
      responded: false,
      inputPending: false,
      running: false,
      failed: session?.state === "FAILED",
    };
  }
  const stalled = describeSessionStall(session) !== null;
  return {
    stalled,
    responded: !stalled && session.activity === "RESPONDED",
    inputPending: isSessionWaitingInput(session),
    running: true,
    failed: false,
  };
}

/** 実装セッションの依存待ち（#4321）のうち、いま待っているものの表示名（`#4375`など）。無ければnull */
export function findActiveDependencyWaitLabel(
  waits: readonly {
    repositoryFullName: string;
    issueNumber: number;
    status: string;
    dependency: { number: number } | null;
    scheduledAt?: string | null;
    scheduledAction?: string | null;
  }[],
  repositoryFullName: string,
  issueNumber: number,
): string | null {
  const wait = waits.find(
    (w) =>
      w.repositoryFullName === repositoryFullName &&
      w.issueNumber === issueNumber &&
      w.status !== "RESUMED" &&
      w.status !== "CANCELLED",
  );
  if (!wait) return null;
  return wait.dependency ? `#${wait.dependency.number}` : "日付待ち";
}

/** いま待っている依存待ちに日時の指定があれば、その予定の文（#6730） */
export function findActiveDependencyWaitSchedule(
  waits: Parameters<typeof findActiveDependencyWaitLabel>[0],
  repositoryFullName: string,
  issueNumber: number,
): string | null {
  const wait = waits.find(
    (w) =>
      w.repositoryFullName === repositoryFullName &&
      w.issueNumber === issueNumber &&
      w.status !== "RESUMED" &&
      w.status !== "CANCELLED",
  );
  return wait ? (describeDependencySchedule(wait)?.sentence ?? null) : null;
}

/**
 * Issue詳細で帯を出さないか。確認待ちの間に「操作は不要」と言うと矛盾する（#6829）。
 * 計画レビューの作成中は確認待ちの札が隠れるので、帯を残す。
 */
export function isAttentionMutedByCheckUser(attention: IssueAttention, checkUserPending: boolean): boolean {
  return checkUserPending && !attention.needsUser && !attention.kind.startsWith("plan-review");
}
