/**
 * 条件付きの自動公開（#6229）の判定。巡回（`auto-start-run.ts`）が材料を集め、ここが
 * 「開始する／待つ（理由つき）／止まっている（人が要る）」を決める。何度呼んでも同じ材料なら同じ結果になる。
 *
 * 条件は全リポジトリ共通（`AppSetting.autoPublish*`）。発火の式は
 * 「(未公開の作業PRがN件以上 または 最古の未公開からH時間以上) かつ 最後の作業からM時間 かつ 作業中なし」。
 * 「作業中なし」は設定でOFFにできる。H・Mは0で「使わない／待たない」。
 */

export type AutoPublishSettings = {
  enabled: boolean;
  minPending: number;
  maxWaitHours: number;
  idleHours: number;
  requireNoWork: boolean;
  enabledByUserId: string | null;
  enabledAt: Date | null;
};

export type AutoPublishFacts = {
  /** developの先端 */
  developSha: string;
  /** mainに無い作業PR（`publishWorkPullRequests`）。`mergedAt`はマージコミットの時刻 */
  workPullRequests: readonly { number: number; mergedAt: string | null }[];
  /** 最後の作業の時刻（developの最新コミット・実装の開始・セッションの報告のうち最も新しいもの） */
  lastWorkAt: Date | null;
  /** develop向けのopenな作業PR（システムブランチを除く） */
  openWorkPullRequests: readonly number[];
  /** 動いているセッションのIssue番号 */
  aliveSessionIssues: readonly number[];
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
  idleHours: number;
  requireNoWork: boolean;
  pending: number;
  oldestHours: number | null;
  idleForHours: number | null;
  /** どの条件で発火したか */
  reason: "count" | "max_wait";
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
};

export type AutoPublishDecision = AutoPublishResult & { trigger: AutoPublishTrigger | null };

const HOUR_MS = 60 * 60 * 1000;

function hoursSince(time: string | Date | null, now: Date): number | null {
  if (time === null) return null;
  const at = typeof time === "string" ? Date.parse(time) : time.getTime();
  if (!Number.isFinite(at)) return null;
  return Math.max(0, (now.getTime() - at) / HOUR_MS);
}

/** 画面用の時間の表記（1時間未満は分） */
export function formatHours(hours: number): string {
  if (hours < 1) return `${Math.floor(hours * 60)}分`;
  return `${Math.floor(hours)}時間`;
}

export function decideAutoPublish(settings: AutoPublishSettings, facts: AutoPublishFacts): AutoPublishDecision | null {
  if (!settings.enabled) return null;
  const pending = facts.workPullRequests.length;
  const mergedTimes = facts.workPullRequests.flatMap((pr) => (pr.mergedAt ? [pr.mergedAt] : []));
  const oldest = mergedTimes.length > 0 ? mergedTimes.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b)) : null;
  const oldestHours = hoursSince(oldest, facts.now);
  const idleForHours = hoursSince(facts.lastWorkAt, facts.now);
  const base = { at: facts.now.toISOString(), pending, oldestHours, idleForHours };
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

  const byCount = pending >= settings.minPending;
  const byWait = settings.maxWaitHours > 0 && oldestHours !== null && oldestHours >= settings.maxWaitHours;
  const progress = `未公開 ${pending}/${settings.minPending}件${oldestHours !== null ? `・最古 ${formatHours(oldestHours)}` : ""}`;
  if (!byCount && !byWait) return result("wait", `待機中 — ${progress}`);

  if (settings.idleHours > 0 && (idleForHours === null || idleForHours < settings.idleHours)) {
    const idle = idleForHours === null ? "最後の作業の時刻が不明" : `最後の作業から ${formatHours(idleForHours)}`;
    return result("wait", `待機中 — ${progress}・${idle}（${settings.idleHours}時間待ちます）`);
  }
  if (settings.requireNoWork) {
    const work = [
      ...(facts.openWorkPullRequests.length > 0 ? [`作業中のPR ${facts.openWorkPullRequests.length}件`] : []),
      ...(facts.aliveSessionIssues.length > 0 ? [`動いているセッション ${facts.aliveSessionIssues.length}件`] : []),
    ];
    if (work.length > 0) return result("wait", `待機中 — ${progress}・${work.join("・")}`);
  }

  return {
    ...base,
    kind: "start",
    message: `条件を満たしたため公開を開始します — ${progress}`,
    trigger: {
      enabledByUserId: settings.enabledByUserId,
      enabledAt: settings.enabledAt?.toISOString() ?? null,
      minPending: settings.minPending,
      maxWaitHours: settings.maxWaitHours,
      idleHours: settings.idleHours,
      requireNoWork: settings.requireNoWork,
      pending,
      oldestHours,
      idleForHours,
      reason: byCount ? "count" : "max_wait",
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
  };
}

/** 設定の入力値の範囲（API・画面で共用） */
export const AUTO_PUBLISH_LIMITS = {
  minPending: { min: 1, max: 100 },
  maxWaitHours: { min: 0, max: 24 * 14 },
  idleHours: { min: 0, max: 24 * 7 },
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
