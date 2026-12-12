import type {
  SharedToken as SharedTokenRow,
  SharedTokenInspection as SharedTokenInspectionRow,
  SharedTokenUsage,
} from "@prisma/client";

import type {
  SharedToken,
  SharedTokenInput,
  SharedTokenInspection,
  SharedTokenReference,
} from "@/types/shared-token";

export const SHARED_TOKEN_NAME_MAX_LENGTH = 100;
export const SHARED_TOKEN_VALUE_MAX_LENGTH = 16_384;
export const SHARED_TOKEN_DESCRIPTION_MAX_LENGTH = 1_000;
export const SHARED_TOKEN_SOURCE_REFERENCE_MAX_LENGTH = 500;
export const SHARED_TOKEN_CONSUMER_MAX_LENGTH = 100;
/** 1トークンに登録できる想定利用元の数 */
export const SHARED_TOKEN_EXPECTED_CONSUMERS_MAX = 20;

/** 一覧の表示に要る利用記録の要約（利用元ごとの最終利用日時）。全行は読まない（#4165） */
export type SharedTokenUsageSummary = Pick<SharedTokenUsage, "consumer" | "usedAt">;

type SharedTokenWithUsages = SharedTokenRow & {
  usages: SharedTokenUsageSummary[];
  /** `action: "read"`の最終日時。省略は記録なし */
  lastReadAt?: Date | null;
  inspection?: SharedTokenInspectionRow | null;
};

/** この期間内に取得があれば使用中とみなす。登録からこの期間内のトークンも削除候補にしない */
export const SHARED_TOKEN_RECENT_DAYS = 60;

function optionalText(value: unknown, maxLength: number): string | null | undefined {
  // 画面は空欄を null で送るため、undefined（キー省略）と同じく未入力として扱う（#3547）。
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLength ? trimmed : undefined;
}

export function parseSharedTokenInput(payload: unknown): SharedTokenInput | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as Record<string, unknown>;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  // value 省略（キー無し・null）はサーバーでの自動生成を意味する（#4121）。空文字は不正として弾く。
  const rawValue = body.value;
  const value = rawValue === undefined || rawValue === null ? null : typeof rawValue === "string" ? rawValue : undefined;
  const description = optionalText(body.description, SHARED_TOKEN_DESCRIPTION_MAX_LENGTH);
  const sourceReference = optionalText(body.sourceReference, SHARED_TOKEN_SOURCE_REFERENCE_MAX_LENGTH);
  if (
    !name ||
    name.length > SHARED_TOKEN_NAME_MAX_LENGTH ||
    value === undefined ||
    (value !== null && (!value || value.length > SHARED_TOKEN_VALUE_MAX_LENGTH)) ||
    description === undefined ||
    sourceReference === undefined
  ) {
    return null;
  }
  return { name, value, description, sourceReference };
}

export function parseSharedTokenConsumer(value: string | null): string | null {
  if (!value) return null;
  const consumer = value.trim();
  return consumer && consumer.length <= SHARED_TOKEN_CONSUMER_MAX_LENGTH ? consumer : null;
}

/**
 * 外部APIから書き込める利用元を限定するトークン名（#4164）。
 * issue-deck自身のログイン判定（StatusHub判定API）に使うトークンは、誤った値で上書きされると
 * 全員拒否になり、直す設定画面もログインの後ろにあるため画面から戻せない。
 * StatusHubの再発行経路（#3786）の利用元だけに書き込みを許す。
 */
const PROTECTED_TOKEN_WRITERS: Readonly<Record<string, readonly string[]>> = {
  ISSUE_DECK_ACCESS_APP_TOKEN: ["status-hub", "statushub", "ops-dashboard"],
};

/** この利用元が、そのトークン名へPOST/PUTで書き込んでよいか。 */
export function canWriteSharedToken(name: string, consumer: string): boolean {
  const writers = PROTECTED_TOKEN_WRITERS[name];
  return !writers || writers.includes(consumer.toLowerCase());
}

/**
 * 想定利用元の入力（配列、またはカンマ・空白区切りの文字列）を、小文字・重複なしの配列へ正規化する（#4998）。
 * 不正なら undefined。空配列は「未設定（検知の対象外）」を意味する。
 */
export function parseExpectedConsumers(value: unknown): string[] | undefined {
  const items = typeof value === "string" ? value.split(/[\s,、]+/) : Array.isArray(value) ? value : null;
  if (!items || !items.every((item) => typeof item === "string")) return undefined;
  const consumers = [...new Set(items.map((item) => item.trim().toLowerCase()).filter(Boolean))];
  if (consumers.length > SHARED_TOKEN_EXPECTED_CONSUMERS_MAX) return undefined;
  return consumers.every((consumer) => consumer.length <= SHARED_TOKEN_CONSUMER_MAX_LENGTH) ? consumers : undefined;
}

/** DBのJSON列から想定利用元を読む。壊れた値・未設定は空配列（検知の対象外）として扱う */
export function readExpectedConsumers(value: unknown): string[] {
  return parseExpectedConsumers(value ?? []) ?? [];
}

/**
 * 想定外の利用元か（#4998）。想定利用元が未設定のトークンは段階的に広げる前提で検知しない。
 * 利用元は自己申告なので大文字小文字の違いは同じ利用元として扱う。
 */
export function isUnexpectedConsumer(expectedConsumers: readonly string[], consumer: string): boolean {
  return expectedConsumers.length > 0 && !expectedConsumers.includes(consumer.trim().toLowerCase());
}

export function toSharedToken(row: SharedTokenWithUsages): SharedToken {
  const usages = [...row.usages].sort((a, b) => b.usedAt.getTime() - a.usedAt.getTime());
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    sourceReference: row.sourceReference,
    expectedConsumers: readExpectedConsumers(row.expectedConsumers),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastUsedAt: usages[0]?.usedAt.toISOString() ?? null,
    consumers: [...new Set(usages.map((usage) => usage.consumer))],
    lastReadAt: row.lastReadAt?.toISOString() ?? null,
    inspection: row.inspection ? toSharedTokenInspection(row.inspection) : null,
  };
}

function isReference(value: unknown): value is SharedTokenReference {
  if (!value || typeof value !== "object") return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref.repository === "string" &&
    typeof ref.path === "string" &&
    typeof ref.url === "string" &&
    (ref.kind === "code" || ref.kind === "doc" || ref.kind === "loose")
  );
}

export function toSharedTokenInspection(row: SharedTokenInspectionRow): SharedTokenInspection {
  const stored: unknown = row.references;
  const references = Array.isArray(stored) ? stored.filter(isReference) : [];
  return {
    checkedAt: row.checkedAt.toISOString(),
    references,
    // 参照の記録が壊れていたら「参照なし」とは扱わない
    incompleteReason: Array.isArray(stored) ? row.incompleteReason : "参照の記録を読めませんでした",
    purpose: row.purpose,
  };
}

export type SharedTokenVerdict = "in_use" | "review" | "unused_candidate";

/**
 * 使用状況の判定（#6294）。チェックしておらず最近の取得も無いトークンは null（判定しない）。
 * **削除候補は「調べ切れて、取得もコードも文書も参照が無い」ときだけ**。判断に迷う材料があれば要確認へ倒す。
 */
export function judgeSharedToken(
  token: Pick<SharedToken, "createdAt" | "lastReadAt" | "inspection">,
  now: number = Date.now(),
): SharedTokenVerdict | null {
  const since = now - SHARED_TOKEN_RECENT_DAYS * 24 * 60 * 60 * 1000;
  if (token.lastReadAt && Date.parse(token.lastReadAt) >= since) return "in_use";
  const inspection = token.inspection;
  if (!inspection) return null;
  if (inspection.references.some((ref) => ref.kind === "code")) return "in_use";
  if (inspection.incompleteReason || inspection.references.length > 0) return "review";
  return Date.parse(token.createdAt) >= since ? "review" : "unused_candidate";
}

export type SharedTokenDetails = {
  description?: string | null;
  sourceReference?: string | null;
  expectedConsumers?: string[];
};

/** 後から直せる項目（#6294）。指定されたキーだけを返し、不正・指定なしは null。空欄は null（消す） */
export function parseSharedTokenDetails(payload: unknown): SharedTokenDetails | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as Record<string, unknown>;
  const details: SharedTokenDetails = {};
  if (body.description !== undefined) {
    const description = optionalText(body.description, SHARED_TOKEN_DESCRIPTION_MAX_LENGTH);
    if (description === undefined) return null;
    details.description = description;
  }
  if (body.sourceReference !== undefined) {
    const sourceReference = optionalText(body.sourceReference, SHARED_TOKEN_SOURCE_REFERENCE_MAX_LENGTH);
    if (sourceReference === undefined) return null;
    details.sourceReference = sourceReference;
  }
  if (body.expectedConsumers !== undefined) {
    const expectedConsumers = parseExpectedConsumers(body.expectedConsumers);
    if (!expectedConsumers) return null;
    details.expectedConsumers = expectedConsumers;
  }
  return Object.keys(details).length > 0 ? details : null;
}

/** 取得した利用元のうち、想定外のものが1つでもあるか（#6272） */
export function hasUnexpectedConsumer(token: Pick<SharedToken, "consumers" | "expectedConsumers">): boolean {
  return token.consumers.some((consumer) => isUnexpectedConsumer(token.expectedConsumers, consumer));
}

/**
 * 一覧の絞り込み（#6272）。トークンはリポジトリに紐付いていないため、利用元（取得したアプリ名）と
 * 想定される利用元をリポジトリ（アプリ）別の代わりに使う。
 */
export type SharedTokenFilter =
  | { kind: "all" }
  | { kind: "consumer"; consumer: string }
  | { kind: "unexpected" }
  | { kind: "unused" }
  | { kind: "verdict"; verdict: SharedTokenVerdict };

/** トークンに関わる利用元（取得した利用元と想定される利用元）を小文字・重複なしで返す */
function relatedConsumers(token: Pick<SharedToken, "consumers" | "expectedConsumers">): string[] {
  return [...new Set([...token.consumers, ...token.expectedConsumers].map((c) => c.trim().toLowerCase()).filter(Boolean))];
}

/** 絞り込みの候補にする利用元と、それぞれに関わるトークンの件数。件数の多い順、同数は名前順 */
export function summarizeSharedTokenConsumers(
  tokens: readonly Pick<SharedToken, "consumers" | "expectedConsumers">[],
): { consumer: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    for (const consumer of relatedConsumers(token)) counts.set(consumer, (counts.get(consumer) ?? 0) + 1);
  }
  return [...counts]
    .map(([consumer, count]) => ({ consumer, count }))
    .sort((a, b) => b.count - a.count || a.consumer.localeCompare(b.consumer));
}

export function matchesSharedTokenFilter(token: SharedToken, filter: SharedTokenFilter): boolean {
  switch (filter.kind) {
    case "all":
      return true;
    case "consumer":
      return relatedConsumers(token).includes(filter.consumer.trim().toLowerCase());
    case "unexpected":
      return hasUnexpectedConsumer(token);
    case "unused":
      return token.lastUsedAt === null;
    case "verdict":
      return judgeSharedToken(token) === filter.verdict;
  }
}

/** 絞り込みと検索（名前・説明・移行元。大文字小文字を区別しない）を合わせて適用する */
export function filterSharedTokens(tokens: readonly SharedToken[], filter: SharedTokenFilter, query: string): SharedToken[] {
  const needle = query.trim().toLowerCase();
  return tokens.filter(
    (token) =>
      matchesSharedTokenFilter(token, filter) &&
      (!needle ||
        [token.name, token.description ?? token.inspection?.purpose ?? "", token.sourceReference ?? ""].some((text) => text.toLowerCase().includes(needle))),
  );
}
