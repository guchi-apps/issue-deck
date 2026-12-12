/**
 * 条件付きの自動公開（#6229）の判定。巡回（`auto-start-run.ts`）が材料を集め、ここが
 * 「開始する／待つ（理由つき）／止まっている（人が要る）」を決める。何度呼んでも同じ材料なら同じ結果になる。
 *
 * 条件は全リポジトリ共通（`AppSetting.autoPublish*`）。発火の式は
 * 「(公開を進めるPRがある または 未公開の作業PRがN件以上 または 最古の未公開からH時間以上)
 *   かつ 最後の作業からM分 かつ 作業中なし」。
 * 「公開を進めるPR」（#6252）はPR本文の印かIssueの種別ラベルで決まり（`publish-intent.ts`）、設定でOFFにできる。
 * 「作業中なし」は設定でOFFにでき、S分以上動きの無いPR・セッションは作業中に数えない（Sは0で常に数える）。
 * H・Mは0で「使わない／待たない」。
 * 「開始する」と決まった後に、AIの使用枠が足りなければ見送る（#6278・`auto-start-usage.ts`）。
 */
import type { PublishIntent } from "@/lib/publish-flow/publish-intent";

export type AutoPublishSettings = {
  enabled: boolean;
  minPending: number;
  maxWaitHours: number;
  idleMinutes: number;
  requireNoWork: boolean;
  /** 公開を進めるPRがあれば件数・最古の待ち時間を待たない（#6252） */
  featureTrigger: boolean;
  /** この分数以上動きの無いPR・セッションは作業中に数えない。0は常に数える（#6252） */
  stallMinutes: number;
  /** Claude・Codexの5時間枠の使用率がこの値以上なら開始しない（#6278）。0は確認しない */
  maxFiveHourUsagePercent: number;
  /** 同じく週間枠 */
  maxWeeklyUsagePercent: number;
  enabledByUserId: string | null;
  enabledAt: Date | null;
};

export type AutoPublishFacts = {
  /** developの先端 */
  developSha: string;
  /** mainに無い作業PR（`publishWorkPullRequests`）。`mergedAt`はマージコミットの時刻 */
  workPullRequests: readonly { number: number; mergedAt: string | null; intent: PublishIntent }[];
  /** 最後の作業の時刻（developの最新コミット・実装の開始・セッションの最後の動きのうち最も新しいもの） */
  lastWorkAt: Date | null;
  /** develop向けのopenな作業PR（システムブランチを除く）。`updatedAt`は最後の動き */
  openWorkPullRequests: readonly { number: number; updatedAt: string | null }[];
  /** 動いているセッション。`lastMovedAt`は最後の動き（`sessionLastMovedAt`。pollerの定期報告の時刻ではない） */
  aliveSessions: readonly { issueNumber: number; lastMovedAt: Date | null }[];
  /** 進行中・あなたの番の公開がある */
  activePublication: boolean;
  /** main向けのopenなPR（あれば番号） */
  openMainPullRequest: number | null;
  /** 自動公開が前回開始した公開のdevelopの先端 */
  lastTriedSha: string | null;
  /** ONにした人が今もこのリポジトリへアクセスできる */
  starterHasAccess: boolean;
  now: Date;
};

/** 開始した公開に残す根拠（`Publication.autoTrigger`） */
export type AutoPublishTrigger = {
  enabledByUserId: string;
  enabledAt: string | null;
  minPending: number;
  maxWaitHours: number;
  /** #6265より前の記録は時間単位の`idleHours`・`stallHours`を持ち、この2つは無い */
  idleMinutes: number;
  requireNoWork: boolean;
  featureTrigger?: boolean;
  stallMinutes?: number;
  /** 開始時の使用率の上限（#6278） */
  maxFiveHourUsagePercent?: number;
  maxWeeklyUsagePercent?: number;
  /** 発火の根拠になった公開を進めるPR（#6252） */
  nowPullRequests?: number[];
  pending: number;
  oldestHours: number | null;
  idleForHours: number | null;
  /** どの条件で発火したか */
  reason: "feature" | "count" | "max_wait";
  developSha: string;
};

/**
 * 直近の判定（`PublishFlowSetting.autoLastResult`へ保存し、公開画面の1行に出す）。
 * `start`＝開始する、`wait`＝条件を満たすのを待つ（人は不要）、`blocked`＝人が対応しないと進まない
 */
export type AutoPublishResult = {
  kind: "start" | "wait" | "blocked";
  /** 画面に出す1行 */
  message: string;
  at: string;
  pending: number;
  oldestHours: number | null;
  idleForHours: number | null;
  /** 未公開の作業PRごとの公開の扱い（#6252。公開画面のバッジ）。古い判定には無い */
  intents?: { number: number; intent: PublishIntent }[];
};

export type AutoPublishDecision = AutoPublishResult & { trigger: AutoPublishTrigger | null };

const HOUR_MS = 60 * 60 * 1000;

/** `sessionLastMovedAt`が読むセッションの列 */
export type AutoPublishSessionRow = {
  state: "ALIVE" | "EXITED" | "FAILED" | "GONE";
  activity: "WAITING_INPUT" | "WORKING" | "RESPONDED" | "NOT_STARTED" | null;
  activityAt: Date | null;
  stepSeenAt: Date | null;
  interruptedAt: Date | null;
  firstSeenAt: Date;
};

/**
 * セッションの最後の動き（#6267）。「最後の作業から」と「動きの無いものは作業中に数えない」の両方がこれを見る。
 *
 * `lastReportedAt`はpollerの約60秒ごとの報告で必ず動くため使わない。動きは、フックが報告する様子の変化
 * （`activityAt`）とツールの実行（`stepSeenAt`）のうち新しい方で、どちらも無ければセッションの開始（`firstSeenAt`）。
 *
 * ただし**ターンの途中なら`now`を返す**（いま動いているとみなす）。長いコマンドの実行中はフックが飛ばず
 * どちらの時刻も止まるため、時刻だけで見ると停滞と区別できない。ターンの途中かは`isSessionBusy`と同じ見分けで、
 * 様子が`WORKING`か未申告、または`RESPONDED`の後にツールが走っている。質問・承認待ち（`WAITING_INPUT`）や
 * 応答を終えたまま（`RESPONDED`）は途中ではない。APIエラーの中断はStopフックが飛ばず途中に見えたままになるので、
 * 停滞の引き上げ（`interruptedAt`）が動きより新しければ途中とみなさない。終わったセッションは途中とみなさない。
 */
export function sessionLastMovedAt(row: AutoPublishSessionRow, now: Date): Date {
  const activityAt = row.activityAt?.getTime() ?? null;
  const stepSeenAt = row.stepSeenAt?.getTime() ?? null;
  const moved = Math.max(activityAt ?? 0, stepSeenAt ?? 0, row.firstSeenAt.getTime());
  const midTurn =
    row.state === "ALIVE" &&
    (row.activity === null ||
    row.activity === "WORKING" ||
    (row.activity === "RESPONDED" && stepSeenAt !== null && (activityAt === null || stepSeenAt >= activityAt)));
  const interrupted = row.interruptedAt !== null && row.interruptedAt.getTime() >= moved;
  if (midTurn && !interrupted) return now;
  return new Date(Math.min(moved, now.getTime()));
}

function hoursSince(time: string | Date | null, now: Date): number | null {
  if (time === null) return null;
  const at = typeof time === "string" ? Date.parse(time) : time.getTime();
  if (!Number.isFinite(at)) return null;
  return Math.max(0, (now.getTime() - at) / HOUR_MS);
}

/** 画面用の時間の表記（「15分」「3時間」「1時間30分」）。分未満は切り捨てる */
export function formatMinutes(minutes: number): string {
  const total = Math.floor(minutes);
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (hours === 0) return `${rest}分`;
  return rest === 0 ? `${hours}時間` : `${hours}時間${rest}分`;
}

/** 経過時間（時間の小数）を分にする。換算の誤差で境界の分を取りこぼさないようミリ秒で丸める */
function toMinutes(hours: number): number {
  return Math.round(hours * HOUR_MS) / 60_000;
}

export function decideAutoPublish(settings: AutoPublishSettings, facts: AutoPublishFacts): AutoPublishDecision | null {
  if (!settings.enabled) return null;
  const pending = facts.workPullRequests.length;
  const mergedTimes = facts.workPullRequests.flatMap((pr) => (pr.mergedAt ? [pr.mergedAt] : []));
  const oldest = mergedTimes.length > 0 ? mergedTimes.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b)) : null;
  const oldestHours = hoursSince(oldest, facts.now);
  const idleForHours = hoursSince(facts.lastWorkAt, facts.now);
  const intents = facts.workPullRequests.map((pr) => ({ number: pr.number, intent: pr.intent }));
  const nowPullRequests = facts.workPullRequests.filter((pr) => pr.intent === "now").map((pr) => pr.number);
  const base = { at: facts.now.toISOString(), pending, oldestHours, idleForHours, intents };
  const result = (kind: AutoPublishResult["kind"], message: string): AutoPublishDecision => ({ ...base, kind, message, trigger: null });

  if (!settings.enabledByUserId) return result("blocked", "自動公開をONにした人が分からないため開始しません。設定でONにし直してください");
  if (!facts.starterHasAccess) {
    return result("blocked", "自動公開をONにした人がこのリポジトリへアクセスできないため開始しません。設定でONにし直してください");
  }
  if (facts.activePublication) return result("wait", "公開を進めています");
  if (pending === 0) return result("wait", "未公開の作業PRはありません");
  if (facts.openMainPullRequest !== null) {
    return result("blocked", `main向けのPR（#${facts.openMainPullRequest}）が開いているため開始しません`);
  }
  if (facts.lastTriedSha === facts.developSha) {
    return result("wait", "前回自動で開始した公開と同じ内容です。developへ新しい変更が入るまで待ちます");
  }

  const byFeature = settings.featureTrigger && nowPullRequests.length > 0;
  const byCount = pending >= settings.minPending;
  const byWait = settings.maxWaitHours > 0 && oldestHours !== null && oldestHours >= settings.maxWaitHours;
  const counts = `未公開 ${pending}/${settings.minPending}件${oldestHours !== null ? `・最古 ${formatMinutes(toMinutes(oldestHours))}` : ""}`;
  const progress = settings.featureTrigger
    ? `${nowPullRequests.length > 0 ? `公開を進めるPR ${nowPullRequests.length}件` : "公開を進めるPRなし"}・${counts}`
    : counts;
  if (!byFeature && !byCount && !byWait) return result("wait", `待機中 — ${progress}`);

  if (settings.idleMinutes > 0 && (idleForHours === null || toMinutes(idleForHours) < settings.idleMinutes)) {
    const idle = idleForHours === null ? "最後の作業の時刻が不明" : `最後の作業から ${formatMinutes(toMinutes(idleForHours))}`;
    return result("wait", `待機中 — ${progress}・${idle}（${formatMinutes(settings.idleMinutes)}待ちます）`);
  }
  if (settings.requireNoWork) {
    // S分以上動きの無いものは作業中に数えない（#6252。止まった作業で公開が保留され続けないように）
    const moving = (time: string | Date | null) => {
      if (settings.stallMinutes <= 0) return true;
      const hours = hoursSince(time, facts.now);
      return hours === null || toMinutes(hours) < settings.stallMinutes;
    };
    const openPullRequests = facts.openWorkPullRequests.filter((pr) => moving(pr.updatedAt));
    const sessionIssues = [
      ...new Set(facts.aliveSessions.filter((session) => moving(session.lastMovedAt)).map((session) => session.issueNumber)),
    ];
    const work = [
      ...(openPullRequests.length > 0 ? [`作業中のPR ${openPullRequests.length}件`] : []),
      ...(sessionIssues.length > 0 ? [`作業中のセッション ${sessionIssues.length}件`] : []),
    ];
    if (work.length > 0) {
      const stall =
        settings.stallMinutes > 0 ? `（動きが止まって${formatMinutes(settings.stallMinutes)}で作業中から外れます）` : "";
      return result("wait", `待機中 — ${progress}・${work.join("・")}${stall}`);
    }
  }

  return {
    ...base,
    kind: "start",
    message: byFeature
      ? `条件を満たしたため公開を開始します — 公開を進めるPR ${nowPullRequests.map((number) => `#${number}`).join("・")}`
      : `条件を満たしたため公開を開始します — ${progress}`,
    trigger: {
      enabledByUserId: settings.enabledByUserId,
      enabledAt: settings.enabledAt?.toISOString() ?? null,
      minPending: settings.minPending,
      maxWaitHours: settings.maxWaitHours,
      idleMinutes: settings.idleMinutes,
      requireNoWork: settings.requireNoWork,
      featureTrigger: settings.featureTrigger,
      stallMinutes: settings.stallMinutes,
      maxFiveHourUsagePercent: settings.maxFiveHourUsagePercent,
      maxWeeklyUsagePercent: settings.maxWeeklyUsagePercent,
      nowPullRequests,
      pending,
      oldestHours,
      idleForHours,
      reason: byFeature ? "feature" : byCount ? "count" : "max_wait",
      developSha: facts.developSha,
    },
  };
}

/** 保存した直近の判定を読む。形が合わなければnull */
export function readAutoPublishResult(value: unknown): AutoPublishResult | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.kind !== "start" && record.kind !== "wait" && record.kind !== "blocked") return null;
  if (typeof record.message !== "string" || typeof record.at !== "string") return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    kind: record.kind,
    message: record.message,
    at: record.at,
    pending: num(record.pending) ?? 0,
    oldestHours: num(record.oldestHours),
    idleForHours: num(record.idleForHours),
    intents: Array.isArray(record.intents)
      ? record.intents.flatMap((item: unknown) => {
          if (!item || typeof item !== "object") return [];
          const { number, intent } = item as Record<string, unknown>;
          return typeof number === "number" && (intent === "now" || intent === "batch") ? [{ number, intent }] : [];
        })
      : undefined,
  };
}

/** 設定の入力値の範囲（API・画面で共用） */
export const AUTO_PUBLISH_LIMITS = {
  minPending: { min: 1, max: 100 },
  maxWaitHours: { min: 0, max: 24 * 14 },
  idleMinutes: { min: 0, max: 60 * 24 * 7 },
  stallMinutes: { min: 0, max: 60 * 24 * 7 },
  maxFiveHourUsagePercent: { min: 0, max: 100 },
  maxWeeklyUsagePercent: { min: 0, max: 100 },
} as const;

export function clampAutoPublishNumber(key: keyof typeof AUTO_PUBLISH_LIMITS, value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  const { min, max } = AUTO_PUBLISH_LIMITS[key];
  return value < min || value > max ? null : value;
}

/** `Publication.autoTrigger`を読む。手動の公開・形が合わないものはnull */
export function readAutoTrigger(value: unknown): (AutoPublishTrigger & { confirmedAt?: string | null }) | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.enabledByUserId !== "string") return null;
  return record as AutoPublishTrigger & { confirmedAt?: string | null };
}

/**
 * 自動で開始した公開の承認が失効したか（#6229）。自動公開がOFFになった、またはONにした人が変わったら、
 * mainへマージする前に「あなたの番」で止めて人の確認を待つ。人が確認した（`confirmedAt`）後は失効を問わない
 */
export function isAutoTriggerRevoked(
  autoTrigger: unknown,
  settings: Pick<AutoPublishSettings, "enabled" | "enabledByUserId">,
): boolean {
  const trigger = readAutoTrigger(autoTrigger);
  if (!trigger || trigger.confirmedAt) return false;
  return !settings.enabled || settings.enabledByUserId !== trigger.enabledByUserId;
}

export const AUTO_TRIGGER_REVOKED_REASON =
  "自動公開がOFFになった（またはONにした人が変わった）ため、mainへのマージ前に止めました。続けるなら確認してください。やめるなら中止してください";
