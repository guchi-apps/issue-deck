import {
  API_CREDIT_MODE_DEFAULT,
  type ApiCreditDecision,
  type ApiCreditMode,
  decideApiCreditUse,
  parseApiCreditMode,
} from "@/lib/claude/credit-policy";
import { peekClaudeUsage } from "@/lib/claude/usage";
import { db } from "@/lib/db";
import { readSharedTokenValue } from "@/lib/shared-token-reader";

/**
 * サブスクに付く月次APIクレジットを、アプリ内AIで先に使う（#5932）。
 *
 * キーは共有トークン画面に`CLAUDE_CREDIT_API_KEY`の名前で登録する（クレジットを受け取った
 * Consoleの組織で発行したAPIキー）。**未登録なら何もしない**（従来どおりサブスク枠）。
 * サブPC・Mac miniの`claude -p`は`scripts/claude-credit-run.sh`が同じ方針で扱う。
 * 詳細は`docs/multi-agent/claude-api-credit.md`。
 */
export const CLAUDE_CREDIT_TOKEN_NAME = "CLAUDE_CREDIT_API_KEY";

/** 残高切れ・キー不備のあと、クレジットを試さない時間。毎回2回送らないため */
export const CREDIT_UNAVAILABLE_MS = 60 * 60_000;

let unavailableUntil = 0;

export function resetApiCreditState(): void {
  unavailableUntil = 0;
}

/** `unavailable`はしばらく見送る失敗、`retry`は今回だけサブスクへ戻す失敗、`null`はそのまま返す */
export async function classifyCreditFailure(response: Response): Promise<"unavailable" | "retry" | null> {
  if (response.ok) return null;
  if ([401, 402, 403].includes(response.status)) return "unavailable";
  // 429はキー側の一時的なレート制限もあるので、見送らず今回だけ戻す
  if (response.status === 429) return "retry";
  if (response.status !== 400) return null;
  const body = await response.clone().text().catch(() => "");
  // 残高切れ。それ以外の400は送った内容の問題なので、サブスクで送り直しても変わらない
  return /credit balance|billing/i.test(body) ? "unavailable" : null;
}

/** 画面で選んだ使いどころ（#6011）。読めなければ従来どおり`always` */
export async function readApiCreditMode(): Promise<ApiCreditMode> {
  const setting = await db.appSetting
    .findUnique({ where: { id: 1 }, select: { claudeCreditMode: true } })
    .catch(() => null);
  return parseApiCreditMode(setting?.claudeCreditMode) ?? API_CREDIT_MODE_DEFAULT;
}

export type ApiCreditPolicy = {
  mode: ApiCreditMode;
  /** 共有トークン画面に`CLAUDE_CREDIT_API_KEY`があるか（サブPCのキーファイルは見えない） */
  keyRegistered: boolean;
  decision: ApiCreditDecision;
  /** 判定に使った枠の値を取得した時刻（epoch ms）。まだ一度も取れていなければnull */
  usageFetchedAt: number | null;
};

/** いまの使いどころと判定（#6011）。枠の値は最後に見たものを読むだけで、探りは送らない */
export async function readApiCreditPolicy(nowMs: number = Date.now()): Promise<ApiCreditPolicy> {
  const [mode, key] = await Promise.all([
    readApiCreditMode(),
    readSharedTokenValue(CLAUDE_CREDIT_TOKEN_NAME).catch(() => null),
  ]);
  const usage = peekClaudeUsage();
  return {
    mode,
    keyRegistered: Boolean(key?.trim()),
    decision: decideApiCreditUse({ mode, usage, nowMs }),
    usageFetchedAt: usage?.fetchedAt ?? null,
  };
}

/**
 * クレジットのキーで`send`を呼ぶ。**`null`はサブスク枠で送るべきとき**（未登録・見送り中・
 * 使いどころの判定でサブスク枠になった・クレジットで送れなかった）。通信の失敗・時間切れは従来どおり例外のまま返す。
 */
export async function fetchWithApiCredit(
  send: (apiKey: string) => Promise<Response>,
  now: () => number = Date.now,
): Promise<Response | null> {
  if (now() < unavailableUntil) return null;
  const key = (await readSharedTokenValue(CLAUDE_CREDIT_TOKEN_NAME))?.trim();
  if (!key) return null;
  // 画面で選んだ使いどころ（#6011）。サブスク枠で送るときはキーを使わない
  const decision = decideApiCreditUse({ mode: await readApiCreditMode(), usage: peekClaudeUsage(), nowMs: now() });
  if (!decision.use) return null;

  const response = await send(key);
  const failure = await classifyCreditFailure(response);
  if (failure === null) return response;
  if (failure === "unavailable") unavailableUntil = now() + CREDIT_UNAVAILABLE_MS;
  console.warn(`[AI API] APIクレジットで送れないためサブスク枠で送り直します（${response.status}）`);
  return null;
}
