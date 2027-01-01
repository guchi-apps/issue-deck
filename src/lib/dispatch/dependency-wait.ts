/**
 * 実装セッションの依存待ち（#4321）の判断と表示。副作用を持たない純関数だけを置く。
 *
 * **`11.local`は「ローカルで対応中」の抑止フラグで、何を待っているのかは表せない。** 待ち理由・
 * 依存先・再開条件は`SessionDependencyWait`が持ち、このファイルが「条件が成り立ったか」と
 * 「画面にどう出すか」を決める。
 *
 * **条件を区別する。** 依存先のIssueがクローズされた・PRがdevelopへマージされた・実行環境（main）へ
 * 反映された・人による検証が済んだ、は別の条件で、前者が成立しても後者を満たしたとはみなさない。
 */

import { formatMonthDayTime } from "@/lib/format-date-time";
import { classifyInstructionSkip } from "@/lib/dispatch/input-stash";

export const DEPENDENCY_WAIT_CONDITIONS = ["closed", "merged", "released", "verified"] as const;
export type DependencyWaitCondition = (typeof DEPENDENCY_WAIT_CONDITIONS)[number];

export const DEPENDENCY_WAIT_CONDITION_LABELS: Record<DependencyWaitCondition, string> = {
  closed: "依存先がクローズされる",
  merged: "依存先のPRがマージされる",
  released: "依存先の変更が本番（main）へ反映される",
  verified: "依存先の実環境での検証が済む（人の確認が必要）",
};

export type DependencyWaitStatus =
  | "WAITING"
  | "NEEDS_CONFIRM"
  | "RESUME_REQUESTED"
  | "RESUME_SENT"
  | "RESUMED"
  | "RESUME_FAILED"
  | "CANCELLED";

const STATUSES: readonly string[] = [
  "WAITING",
  "NEEDS_CONFIRM",
  "RESUME_REQUESTED",
  "RESUME_SENT",
  "RESUMED",
  "RESUME_FAILED",
  "CANCELLED",
];

export function parseDependencyWaitStatus(value: unknown): DependencyWaitStatus | null {
  return typeof value === "string" && STATUSES.includes(value) ? (value as DependencyWaitStatus) : null;
}

/** 待ちが続いている（`activeKey`を持つ）状態。RESUMED・CANCELLEDで終わる */
export function isActiveDependencyWaitStatus(status: DependencyWaitStatus): boolean {
  return status !== "RESUMED" && status !== "CANCELLED";
}

/**
 * 一時的な理由で見送られた再開を、巡回が自動で再試行するまでの間隔（#5005）。要素数が上限回数。
 * 失敗した時刻（`resumeFailedAt`）から数え、n回目の再試行は`[n-1]`だけ空ける。
 */
export const DEPENDENCY_RESUME_AUTO_RETRY_DELAYS_MS = [2, 5, 15].map((m) => m * 60 * 1000);

/**
 * 時間が経てば解けうる失敗か。**未送信入力**（人が送るか消せば解ける）と**作業中**だけを対象にする。
 * 承認待ち・状態不明・セッション終了・退避失敗は自動では解けない（または入力欄の保護に関わる）ので、
 * 従来どおり人の「作業を再開」を待つ。理由文は`describeInstructionJobFailure`が組み立てたもの。
 */
export function isTransientResumeFailure(failureReason: string | null | undefined): boolean {
  if (!failureReason?.startsWith("再開の指示は見送られました")) return false;
  const kind = classifyInstructionSkip(failureReason).kind;
  return kind === "unsent_input" || kind === "busy";
}

/** 次の自動再試行の時刻。対象外・使い切り・失敗時刻が無い記録は`null` */
export function nextDependencyResumeRetryAt(row: {
  failureReason: string | null;
  autoRetryCount: number;
  resumeFailedAt: Date | null;
}): Date | null {
  if (!row.resumeFailedAt || !isTransientResumeFailure(row.failureReason)) return null;
  const delay = DEPENDENCY_RESUME_AUTO_RETRY_DELAYS_MS[row.autoRetryCount];
  return delay === undefined ? null : new Date(row.resumeFailedAt.getTime() + delay);
}

/**
 * 再開に失敗した待ちを、人が進めた作業から回収するために見直す間隔（#5758）。
 * 失敗した行は人の「作業を再開」を待つだけで巡回が素通りしていたため、端末・Remote Control・
 * 「作業を再開」で作業が進んでも待ちが残り続けた。GitHub APIを毎分は呼ばないよう間引く。
 */
export const DEPENDENCY_RESUME_RECOVERY_INTERVAL_MS = 5 * 60 * 1000;

/**
 * 失敗の後のセッションの活動を「再開された」根拠にしてよいか（#5758）。
 *
 * - 自動再試行が残っている行は対象外（巡回の再試行に任せる。活動で終えると再試行が消える）
 * - 見送り理由が**作業中・承認待ち**の行は対象外。指示が一度も届かないまま、待つ前から続いていた
 *   ターンの活動（終了時の`RESPONDED`など）で成立してしまうため、実装PRでだけ判定する
 * - 失敗時刻の無い古い行も、比べる基準が無いので対象外
 */
export function canRecoverResumeByActivity(row: {
  failureReason: string | null;
  autoRetryCount: number;
  resumeFailedAt: Date | null;
}): boolean {
  if (!row.resumeFailedAt) return false;
  if (nextDependencyResumeRetryAt(row)) return false;
  const kind = classifyInstructionSkip(row.failureReason).kind;
  return kind !== "busy" && kind !== "approval";
}

export type ResumeRecoveryDecision =
  | { kind: "closed" }
  | { kind: "resumed"; basis: "pr" | "activity" }
  | { kind: "none" };

/**
 * 再開に失敗した待ちを終えてよいか（#5758）。待っているIssue自体のcloseは解除、
 * 条件成立後に作られた自分の実装PR、または（許される行だけ）失敗後のセッションの活動は再開済み。
 */
export function decideResumeRecovery(input: {
  failureReason: string | null;
  autoRetryCount: number;
  resumeFailedAt: Date | null;
  satisfiedAt: Date | null;
  issueState: "open" | "closed" | null;
  /** このIssueの実装PR（`issue-<番号>`）の作成時刻 */
  implementationPrCreatedAt: readonly string[];
  /** このIssueのセッションのツール実行・応答の時刻 */
  sessionActivityTimes: readonly (string | null | undefined)[];
}): ResumeRecoveryDecision {
  if (input.issueState === "closed") return { kind: "closed" };
  const since = input.satisfiedAt ?? input.resumeFailedAt;
  if (since && input.implementationPrCreatedAt.some((t) => Date.parse(t) > since.getTime())) {
    return { kind: "resumed", basis: "pr" };
  }
  if (
    canRecoverResumeByActivity(input) &&
    input.sessionActivityTimes.some((t) => t != null && Date.parse(t) > input.resumeFailedAt!.getTime())
  ) {
    return { kind: "resumed", basis: "activity" };
  }
  return { kind: "none" };
}

export type DependencyRef = {
  repository: string;
  number: number;
  kind: "issue" | "pr";
};

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const REASON_MAX_LENGTH = 300;

export type DependencyWaitReport = {
  repositoryFullName: string;
  issueNumber: number;
  dependency: DependencyRef;
  conditions: DependencyWaitCondition[];
  reason: string;
};

function parseCondition(value: unknown): DependencyWaitCondition | null {
  return typeof value === "string" && (DEPENDENCY_WAIT_CONDITIONS as readonly string[]).includes(value)
    ? (value as DependencyWaitCondition)
    : null;
}

export function parseDependencyRef(value: unknown): DependencyRef | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.repository !== "string" || !REPOSITORY_PATTERN.test(v.repository)) return null;
  if (typeof v.number !== "number" || !Number.isInteger(v.number) || v.number < 1) return null;
  if (v.kind !== "issue" && v.kind !== "pr") return null;
  return { repository: v.repository, number: v.number, kind: v.kind };
}

/** 依存先・条件・理由を検証する。**どれかが欠ければ拒む**（推定で補わない） */
export function parseDependencyWaitInput(payload: unknown): {
  dependency: DependencyRef;
  conditions: DependencyWaitCondition[];
  reason: string;
} | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const dependency = parseDependencyRef(p.dependency);
  if (!dependency) return null;
  if (!Array.isArray(p.conditions) || p.conditions.length === 0) return null;
  const conditions: DependencyWaitCondition[] = [];
  for (const raw of p.conditions) {
    const condition = parseCondition(raw);
    if (!condition) return null;
    if (!conditions.includes(condition)) conditions.push(condition);
  }
  const reason = typeof p.reason === "string" ? p.reason.replace(/\s+/g, " ").trim() : "";
  if (!reason) return null;
  return { dependency, conditions, reason: reason.slice(0, REASON_MAX_LENGTH) };
}

/** 日時が来たときの扱い（#6730） */
export const DEPENDENCY_SCHEDULE_ACTIONS = ["resume", "confirm", "ready"] as const;
export type DependencyScheduleAction = (typeof DEPENDENCY_SCHEDULE_ACTIONS)[number];

export type DependencyWaitSchedule = { scheduledAt: Date; scheduledAction: DependencyScheduleAction };

/** 指定できる最も先の日時 */
export const DEPENDENCY_SCHEDULE_MAX_MS = 366 * 24 * 60 * 60 * 1000;

export function parseDependencyScheduleAction(value: unknown): DependencyScheduleAction | null {
  return (DEPENDENCY_SCHEDULE_ACTIONS as readonly unknown[]).includes(value)
    ? (value as DependencyScheduleAction)
    : null;
}

/** `YYYY-MM-DD`（9:00）・`YYYY-MM-DD HH:MM`は日本時間、時差付きのISO 8601はそのまま読む */
function parseScheduleTime(value: string): Date | null {
  const local = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?$/.exec(value);
  if (local) {
    const date = new Date(`${local[1]}T${local[2] ?? "09:00"}:00+09:00`);
    // 2月30日のような存在しない日付は、繰り上げずに拒む
    const day = new Date(`${local[1]}T00:00:00Z`);
    if (Number.isNaN(date.getTime()) || Number.isNaN(day.getTime())) return null;
    return day.toISOString().startsWith(local[1]) ? date : null;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * `until`（日時）と`then`（扱い）を読む。指定が無ければ`null`、不正なら`"invalid"`。
 * **`resume`は人が画面で選んだときだけ**（`allowResume`）で、セッションの報告の既定は`confirm`。
 */
export function parseDependencySchedule(
  payload: unknown,
  options: { now: Date; allowResume: boolean },
): DependencyWaitSchedule | null | "invalid" {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  if (p.until === undefined || p.until === null || p.until === "") {
    return p.then === undefined || p.then === null || p.then === "" ? null : "invalid";
  }
  const scheduledAt = typeof p.until === "string" ? parseScheduleTime(p.until.trim()) : null;
  if (!scheduledAt) return "invalid";
  const ahead = scheduledAt.getTime() - options.now.getTime();
  if (ahead <= 0 || ahead > DEPENDENCY_SCHEDULE_MAX_MS) return "invalid";
  const scheduledAction =
    p.then === undefined || p.then === null || p.then === ""
      ? options.allowResume
        ? "resume"
        : "confirm"
      : parseDependencyScheduleAction(p.then);
  if (!scheduledAction || (scheduledAction === "resume" && !options.allowResume)) return "invalid";
  return { scheduledAt, scheduledAction };
}

/** 「自動で再開」の日時が来たら、人の確認（`verified`）を満たしたとみなす */
export function applyScheduledVerification(results: readonly ConditionResult[]): ConditionResult[] {
  return results.map((r) =>
    r.condition === "verified"
      ? { ...r, satisfied: true, detail: "指定した日時になったため、人の確認を満たしたとみなします" }
      : r,
  );
}

/** 日時が来たことで自動で再開する待ちか（再開の指示に自己確認を足す） */
export function isScheduledSelfCheckResume(
  wait: { scheduledAt?: Date | string | null; scheduledAction?: string | null },
  now: Date = new Date(),
): boolean {
  return (
    wait.scheduledAction === "resume" &&
    !!wait.scheduledAt &&
    new Date(wait.scheduledAt).getTime() <= now.getTime()
  );
}

export const DEPENDENCY_SELF_CHECK_TEXT =
  "指定された日時になったので、待っていた内容（様子見・確認）を自分で確かめ、異常があれば進めず質問してください。";

const SCHEDULE_ACTION_SHORT: Record<DependencyScheduleAction, string> = {
  resume: "に再開",
  confirm: "に確認待ちへ",
  ready: "に未着手へ",
};

const SCHEDULE_ACTION_SENTENCE: Record<DependencyScheduleAction, string> = {
  resume: "に自動で再開します",
  confirm: "に確認を求めます",
  ready: "に未着手へ戻します",
};

/** 日時の前の待ちの予定。日時が無い・過ぎた・待ち以外の状態なら`null` */
export function describeDependencySchedule(
  wait: { status: string; scheduledAt?: string | null; scheduledAction?: string | null },
  now: Date = new Date(),
): { at: string; short: string; sentence: string } | null {
  const action = parseDependencyScheduleAction(wait.scheduledAction);
  if (wait.status !== "WAITING" || !action || !wait.scheduledAt) return null;
  if (Date.parse(wait.scheduledAt) <= now.getTime()) return null;
  const at = formatMonthDayTime(wait.scheduledAt);
  return { at, short: `${at}${SCHEDULE_ACTION_SHORT[action]}`, sentence: `${at}${SCHEDULE_ACTION_SENTENCE[action]}` };
}

/** 通常の実装依存の既定条件（#4570）。依存先の実装PRが統合ブランチ（develop）へマージ済み */
export const DEFAULT_IMPLEMENTATION_CONDITIONS: readonly DependencyWaitCondition[] = ["merged"];

/** 統合ブランチの既定名。`develop`が無いリポジトリは`observeDependency`がデフォルトブランチを渡す */
export const DEFAULT_INTEGRATION_BRANCH = "develop";

/** Issue参照から`issue-<番号>`ブランチで解決した実装PRの1件分の観測 */
export type ImplementationPrObservation = {
  number: number;
  merged: boolean;
  baseRef: string | null;
  inProduction: boolean | null;
};

/** 依存先の観測結果。取得できなかった項目は`null` */
export type DependencyObservation = {
  state: "open" | "closed";
  /** PRがマージ済みか。Issueでは`null` */
  merged: boolean | null;
  baseRef: string | null;
  /** マージ済みPRの内容が本番ブランチ（main）へ入っているか。PRでなければ`null` */
  inProduction: boolean | null;
  /** 開発の統合ブランチ（既定`develop`）。`undefined`/`null`は統合ブランチを確認できなかった観測で、`merged`は成立にしない（人の確認待ち） */
  integrationBranch?: string | null;
  /** 依存先がIssueのとき、実装ブランチ（`issue-<番号>`）から解決したPR。未解決は`undefined`/`null` */
  implementationPrs?: ImplementationPrObservation[] | null;
  /** 実装PRの解決に失敗した理由。成立とは扱わない */
  implementationError?: string | null;
};

export type ConditionResult = {
  condition: DependencyWaitCondition;
  /** `true`成立 / `false`未成立 / `null`機械では判断できない（人の確認が要る） */
  satisfied: boolean | null;
  detail: string;
};

function prRef(n: number): string {
  return `PR #${n}`;
}

/**
 * 実装PR（1件以上）に対して`merged`/`released`を評価する。**全てのPRが条件を満たしたときだけ成立**
 * （無関係な1件のマージで成立させない）。mainへのマージはdevelopへのマージとはみなさない。
 */
function evaluatePrSet(
  condition: "merged" | "released",
  prs: readonly ImplementationPrObservation[],
  integrationBranch: string | null,
): ConditionResult {
  const pending = prs.filter((pr) => !pr.merged);
  if (pending.length > 0) {
    return {
      condition,
      satisfied: false,
      detail: `${pending.map((pr) => prRef(pr.number)).join("、")}がまだマージされていません`,
    };
  }
  if (condition === "merged") {
    // 統合ブランチを確定できない観測では、developへ取り込まれた証拠が無い。成立とも未成立とも言わない
    if (!integrationBranch) {
      return { condition, satisfied: null, detail: "統合ブランチを確認できないため、developへのマージを判断できません" };
    }
    const wrongBase = prs.filter((pr) => pr.baseRef !== integrationBranch);
    if (wrongBase.length > 0) {
      return {
        condition,
        satisfied: false,
        detail: `${wrongBase.map((pr) => `${prRef(pr.number)}は${pr.baseRef ?? "不明"}`).join("、")}へのマージで、${integrationBranch}へはマージされていません`,
      };
    }
    return {
      condition,
      satisfied: true,
      detail: `${prs.map((pr) => prRef(pr.number)).join("、")}が${integrationBranch}へマージ済み`,
    };
  }
  if (prs.some((pr) => pr.inProduction === null)) {
    return { condition, satisfied: null, detail: "mainへの反映を確認できませんでした" };
  }
  const notYet = prs.filter((pr) => pr.inProduction !== true);
  return notYet.length === 0
    ? { condition, satisfied: true, detail: "mainへ反映済み" }
    : {
        condition,
        satisfied: false,
        detail: `${notYet.map((pr) => prRef(pr.number)).join("、")}は${prs[0].baseRef ?? "develop"}へマージ済みですが、mainへは未反映です`,
      };
}

export function evaluateConditions(
  conditions: readonly DependencyWaitCondition[],
  dependency: DependencyRef,
  observation: DependencyObservation,
): ConditionResult[] {
  const integration = observation.integrationBranch ?? null;
  return conditions.map((condition): ConditionResult => {
    switch (condition) {
      case "closed":
        return observation.state === "closed"
          ? { condition, satisfied: true, detail: "クローズ済み" }
          : { condition, satisfied: false, detail: "まだオープン" };
      case "merged":
      case "released": {
        if (dependency.kind === "pr") {
          if (!observation.merged) return { condition, satisfied: false, detail: "まだマージされていません" };
          return evaluatePrSet(
            condition,
            [
              {
                number: dependency.number,
                merged: true,
                baseRef: observation.baseRef,
                inProduction: observation.inProduction,
              },
            ],
            integration,
          );
        }
        // 依存先がIssue: 実装ブランチのPRへ解決できたときだけ評価する。クローズ・PR作成・取得失敗は成立にしない
        if (observation.implementationError) {
          return { condition, satisfied: null, detail: `実装PRを確認できません（${observation.implementationError}）` };
        }
        if (observation.implementationPrs === undefined || observation.implementationPrs === null) {
          return {
            condition,
            satisfied: null,
            detail: "依存先がPRではなく、実装PRも解決できていないため、機械では判断できません",
          };
        }
        if (observation.implementationPrs.length === 0) {
          return observation.state === "closed"
            ? { condition, satisfied: null, detail: "実装PRが無いままクローズされています。人の確認が必要です" }
            : { condition, satisfied: false, detail: "実装PRがまだありません" };
        }
        return evaluatePrSet(condition, observation.implementationPrs, integration);
      }
      case "verified":
        return { condition, satisfied: null, detail: "実環境での検証は人の確認が必要です" };
    }
  });
}

export type DependencyWaitDecision = "wait" | "needs_confirm" | "resume";

/**
 * 条件ごとの結果から次の動きを決める。
 *
 * 1つでも未成立があれば待つ（何が残るかを表示する）。未成立が無く、機械で判断できない条件だけが
 * 残るなら**人の確認へ回し、自動では再開しない**。全部成立したときだけ再開する。
 */
export function decideDependencyWait(results: readonly ConditionResult[]): DependencyWaitDecision {
  if (results.some((r) => r.satisfied === false)) return "wait";
  if (results.some((r) => r.satisfied === null)) return "needs_confirm";
  return "resume";
}

export function formatDependencyRef(ref: DependencyRef): string {
  return `${ref.repository}#${ref.number}`;
}

export function buildDependencyUrl(ref: DependencyRef): string {
  return `https://github.com/${ref.repository}/${ref.kind === "pr" ? "pull" : "issues"}/${ref.number}`;
}

/**
 * 条件が成立したセッションへ送る固定の1行（`DispatchJob.instruction`は改行なし1行・500文字以内）。
 * 依存先の参照だけが入り、検証済みの形（`owner/repo#番号`）に限る。本文の仕様は送らず、
 * 「最新の依存先と関連コメント・元Issueの要件を読み直せ」と指示する。
 */
export function buildDependencyResumeInstruction(
  ref: DependencyRef,
  options: { selfCheck?: boolean } = {},
): string {
  return `依存先 ${formatDependencyRef(ref)} の再開条件が成立しました。依存先の最新の内容と関連コメント、このIssueの要件を読み直して、実装を再開してください。${
    options.selfCheck ? DEPENDENCY_SELF_CHECK_TEXT : ""
  }`;
}

export type DependencyWaitView = {
  id: string;
  repositoryFullName: string;
  issueNumber: number;
  /** 依存先。**依存先を持たない日付待ち（#6742）では`null`** */
  dependency: DependencyRef | null;
  dependencyUrl: string;
  conditions: DependencyWaitCondition[];
  reason: string;
  status: DependencyWaitStatus;
  source: "session" | "manual";
  results: ConditionResult[];
  lastCheckedAt: string | null;
  lastError: string | null;
  failureReason: string | null;
  resumeRequestedAt: string | null;
  resumeSentAt: string | null;
  resumedAt: string | null;
  /** 仕組みがセッションを閉じた時刻（#6690。閉じていなければ`null`） */
  suspendedAt?: string | null;
  /** 日時を決めて待つ（#6730）。指定していなければ`null` */
  scheduledAt?: string | null;
  scheduledAction?: DependencyScheduleAction | null;
  /** 一時的な失敗からの自動再試行の回数と、次に試す時刻（#5005。予定が無ければ`null`） */
  autoRetryCount?: number;
  nextAutoRetryAt?: string | null;
  /** 再開条件を見直した履歴（#4570）。見直していなければ空 */
  conditionHistory?: DependencyConditionRevision[];
};

export type DependencyConditionRevision = {
  at: string;
  by: string | null;
  before: DependencyWaitCondition[];
  after: DependencyWaitCondition[];
  reason: string;
};

const WAIT_TARGET_SUFFIX: Record<DependencyWaitCondition, string> = {
  closed: "のクローズ待ち",
  merged: "のdevelopマージ待ち",
  released: "の本番反映待ち",
  verified: "の検証待ち",
};

/** 「#Aのdevelopマージ待ち」のように、条件を区別して表す（PC・スマホ共通） */
export function describeWaitTarget(ref: DependencyRef, condition: DependencyWaitCondition): string {
  return `#${ref.number}${WAIT_TARGET_SUFFIX[condition]}`;
}

/**
 * 既存の`closed`だけの待ちのうち、通常の実装の取り込み待ちとして`merged`へ見直せる候補か（#4570）。
 * **`closed`単独のIssue依存だけ**。本番反映・検証を含む明示的な条件や、PR参照は対象にしない
 * （意図不明のものを一括で書き換えない）。見直しは人が1件ずつ確認して行う。
 */
export function isClosedWaitReviewCandidate(view: Pick<DependencyWaitView, "conditions" | "dependency" | "status">): boolean {
  return (
    (view.status === "WAITING" || view.status === "NEEDS_CONFIRM") &&
    view.dependency !== null &&
    view.dependency.kind === "issue" &&
    view.conditions.length === 1 &&
    view.conditions[0] === "closed"
  );
}

/** 待ちがまだ続いているか。一覧のバッジ・「依存待ち」ビュー（#6254）が同じ判定を使う */
export function isActiveDependencyWait(wait: Pick<DependencyWaitView, "status">): boolean {
  return wait.status !== "RESUMED" && wait.status !== "CANCELLED";
}

/** 依存先を持たない日付待ち（#6742）。依存先の3列が`null`の待ち */
export function isDateOnlyDependencyWait(wait: Pick<DependencyWaitView, "dependency">): boolean {
  return wait.dependency === null;
}

/**
 * 依存待ち中のIssueのid（#6254）。件数と一覧がこの集合を読み、「未着手」から除いて
 * 「依存待ち」へ出す。
 */
export function selectDependencyWaitingIssueIds(
  issues: readonly { id: string; repositoryFullName: string; number: number }[],
  waits: readonly Pick<DependencyWaitView, "repositoryFullName" | "issueNumber" | "status">[],
): Set<string> {
  const keys = new Set(
    waits.filter(isActiveDependencyWait).map((w) => `${w.repositoryFullName}#${w.issueNumber}`),
  );
  return new Set(
    issues
      .filter((issue) => keys.has(`${issue.repositoryFullName}#${issue.number}`))
      .map((issue) => issue.id),
  );
}

export type DependencyWaitNotice = {
  /** 一覧のバッジ用の短い文言 */
  shortLabel: string;
  label: string;
  /** `pending`は待機中（アニメーションを付けない）、`attention`は人の対応が要る */
  tone: "pending" | "attention" | "progress" | "done";
  /** 次に何が起きるか */
  nextStep: string;
};

/**
 * 「作業を再開」を押したのに再開へ進まなかった理由。進んでいれば`null`。
 * 押しても何も変わらないように見えるため、画面はこれをエラーとして出す
 */
export function describeResumeNotStarted(
  view: Pick<DependencyWaitView, "status" | "results" | "lastError" | "dependency">,
): string | null {
  if (view.status !== "WAITING" && view.status !== "NEEDS_CONFIRM") return null;
  if (view.lastError) return `依存先の状態を取得できないため、再開していません: ${view.lastError}`;
  const unmet = view.results.filter((r) => r.satisfied === false);
  if (unmet.length === 0) return "まだ再開できませんでした。少し待ってからもう一度押してください。";
  return `未成立の条件が残っているため、再開していません: ${unmet
    .map((r) => `${view.dependency ? describeWaitTarget(view.dependency, r.condition) : ""}（${r.detail}）`)
    .join("、")}`;
}

export function describeDependencyWait(view: DependencyWaitView, now: Date = new Date()): DependencyWaitNotice {
  if (isDateOnlyDependencyWait(view)) return describeDateOnlyWait(view, now);
  const schedule = describeDependencySchedule(view, now);
  const notice: DependencyWaitNotice = schedule
    ? {
        shortLabel: schedule.short,
        label: `${schedule.at}まで待ちます`,
        tone: "pending",
        nextStep: `${schedule.sentence}。それまで確認待ちには出ず、自動では再開しません。`,
      }
    : describeDependencyWaitStatus(view);
  if (!view.suspendedAt || (view.status !== "WAITING" && view.status !== "NEEDS_CONFIRM")) return notice;
  return {
    ...notice,
    nextStep: `${notice.nextStep} セッションは閉じています（作業ツリーと会話の履歴は残っています）。再開するときは会話を引き継いで起こし直します。`,
  };
}

/**
 * 依存先を持たない日付待ち（#6742）。確認待ちから外れていて、日時が来たら`confirm`（確認待ちへ戻す）か
 * `ready`（未着手へ戻す）になる。依存先の状態は無いので、残る条件や再開の表示は持たない。
 */
function describeDateOnlyWait(view: DependencyWaitView, now: Date): DependencyWaitNotice {
  const schedule = describeDependencySchedule(view, now);
  if (schedule) {
    return {
      shortLabel: schedule.short,
      label: "日付待ち",
      tone: "pending",
      nextStep: `${schedule.sentence}。それまで確認待ちには出ません。`,
    };
  }
  // 日時の指定が無い・日時を過ぎた日付待ち（通常は直ちにCANCELLEDへ進むため、ここにはほぼ来ない）
  return {
    shortLabel: "日付待ち",
    label: "日付待ち",
    tone: "pending",
    nextStep: "指定した日時を過ぎました。確認待ちへ戻します。",
  };
}

function describeDependencyWaitStatus(view: DependencyWaitView): DependencyWaitNotice {
  const remaining = view.results.filter((r) => r.satisfied !== true);
  const remainingText = remaining.length
    ? remaining
        .map((r) =>
          view.dependency ? `${describeWaitTarget(view.dependency, r.condition)}（${r.detail}）` : r.detail,
        )
        .join("、")
    : null;
  switch (view.status) {
    case "WAITING":
      return {
        shortLabel: "依存待ち",
        label: "依存待ち",
        tone: "pending",
        nextStep: remainingText
          ? `残りの条件: ${remainingText}。進捗は未着手へ戻しています。成立すると自動で実装を再開します。操作は不要です。`
          : "条件を確認中です。成立すると自動で実装を再開します。",
      };
    case "NEEDS_CONFIRM":
      return {
        shortLabel: "依存待ち・要確認",
        label: "依存待ち（人の確認が必要）",
        tone: "attention",
        nextStep:
          view.scheduledAt && view.scheduledAction === "confirm"
            ? `指定した日時になったため、確認を求めています。${
                remainingText ? `残りの条件: ${remainingText}。` : ""
              }${
                view.results.some((r) => r.satisfied === false)
                  ? "未成立の条件があるため、まだ再開できません。成立してから「作業を再開」を押してください。"
                  : "確認できたら「作業を再開」を押してください。"
              }`
            : remainingText
              ? `自動では判断できない条件が残っています: ${remainingText}。確認できたら「作業を再開」を押してください。`
              : "確認できたら「作業を再開」を押してください。",
      };
    case "RESUME_REQUESTED":
      return {
        shortLabel: "再開を要求中",
        label: "条件が成立し、再開を要求しました",
        tone: "progress",
        nextStep: "セッションへの指示の送信を待っています。",
      };
    case "RESUME_SENT":
      return {
        shortLabel: "再開を送信済み",
        label: "再開の指示を送信しました",
        tone: "progress",
        nextStep: "セッションが実際に動き出したことを確認します。",
      };
    case "RESUMED":
      return {
        shortLabel: "再開済み",
        label: "依存待ちは解消済み",
        tone: "done",
        // 失敗理由が残ったまま再開済みになるのは、失敗の後に人が進めた作業から回収したときだけ（#5758）
        nextStep: view.failureReason
          ? `自動の再開は見送られましたが（${view.failureReason}）、その後このIssueの作業が進んだため、依存待ちを終えました。`
          : "依存待ちは解消しました。",
      };
    case "RESUME_FAILED": {
      const reason = view.failureReason ?? "理由を取得できませんでした";
      const unsentInput = classifyInstructionSkip(view.failureReason).kind === "unsent_input";
      if (view.nextAutoRetryAt) {
        const left = DEPENDENCY_RESUME_AUTO_RETRY_DELAYS_MS.length - (view.autoRetryCount ?? 0);
        return {
          shortLabel: "再開に失敗・自動で再試行",
          label: "再開を見送りました（自動で再試行します）",
          tone: "attention",
          nextStep: `${reason}。少し待って自動で再試行します（残り${left}回）。${
            unsentInput ? "入力欄の文字を送信するか消すと、次の再試行で再開します。" : ""
          }すぐに再開するなら「作業を再開」を押してください。`,
        };
      }
      const exhausted = isTransientResumeFailure(view.failureReason) && (view.autoRetryCount ?? 0) > 0;
      return {
        shortLabel: "再開に失敗",
        label: exhausted ? "再開に失敗しました（自動の再試行を使い切りました）" : "再開に失敗しました",
        tone: "attention",
        nextStep: `${reason}。「作業を再開」で再試行できます。`,
      };
    }
    case "CANCELLED":
      return {
        shortLabel: "待機を解除",
        label: "依存待ちを解除しました",
        tone: "done",
        nextStep: "このIssueはもう依存先を待っていません。",
      };
  }
}

/**
 * 「保留コメントと`11.local`だけが残る」既存の保留（#687相当）の依存先候補を、コメントから拾う。
 *
 * **自由文からの推定なので、結果は「要確認の候補」としてしか使わない。** 見つかっても自動では
 * 待機を登録せず、再開もしない。保留を述べる語（保留・待つ・待機）と、`owner/repo#番号`か
 * GitHubのURLが**同じ段落**にあるものだけを候補にする。「承認待ち」などは人の操作を待つ話で、
 * 他のIssueを待つ話ではないので保留の語に数えない（#6851）。
 */
export function detectLegacyHoldCandidate(
  commentBodies: readonly string[],
): { dependency: DependencyRef; excerpt: string } | null {
  const holds = (text: string) => /保留|待機|待つ|待ち/.test(text.replace(/(承認|確認|回答|入力|許可)待ち/g, ""));
  for (let i = commentBodies.length - 1; i >= 0; i -= 1) {
    for (const paragraph of commentBodies[i].split(/\r?\n\s*\r?\n/)) {
      if (!holds(paragraph)) continue;
      const url = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(issues|pull)\/(\d+)/.exec(paragraph);
      const short = /(?<![A-Za-z0-9_./-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)/.exec(paragraph);
      const dependency: DependencyRef | null = url
        ? { repository: url[1], number: Number(url[3]), kind: url[2] === "pull" ? "pr" : "issue" }
        : short
          ? { repository: short[1], number: Number(short[2]), kind: "issue" }
          : null;
      if (!dependency) continue;
      const line = paragraph.split("\n").find(holds) ?? paragraph;
      return { dependency, excerpt: line.trim().slice(0, 160) };
    }
  }
  return null;
}
