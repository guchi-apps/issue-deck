import {
  type ClaudeApiFeature,
  recordClaudeApiCall,
} from "@/lib/claude/api-usage";
import {
  APP_AI_MODEL_DEFAULT,
  APP_AI_MODEL_REASONING_DEFAULT,
  appAiProvider,
  type AppAiModel,
  resolveAppAiModel,
} from "@/lib/app-settings";
import {
  CODEX_APP_AI_TOKEN,
  CODEX_EXCLUDED_FEATURES,
  runAppAiOnCodex,
} from "@/lib/claude/app-ai-codex";
import {
  areAllRepositoriesPublic,
  DEEPSEEK_FEATURES,
  DEEPSEEK_TOKEN_NAME,
  hasImageBlock,
  sendToDeepSeek,
} from "@/lib/claude/deepseek";
import { API_CREDIT_MODEL_PREFIX } from "@/lib/ai-model-pricing";
import { fetchWithApiCredit } from "@/lib/claude/credit";
import { db } from "@/lib/db";
import { readSharedTokenValue } from "@/lib/shared-token-reader";

/**
 * アプリ内AIからAnthropic APIを呼ぶ唯一の入口（#2347・#2568）。
 *
 * **OpenAI API（従量課金）は呼ばない**（#4147）。設定でGPT系を選んだ機能は、サブPCのログイン済み
 * Codex CLI（ChatGPTサブスク枠）で実行する（#5067。`app-ai-codex.ts`）。Codex経路の失敗は
 * `AppAiCodexError`として投げ、Claudeへは戻さない。Codexへ回さない機能（`CODEX_EXCLUDED_FEATURES`）だけは
 * 従来どおりClaude系の既定モデルで実行する。DeepSeek系を選んだ場合は、公開リポジトリが対象だと確かめられた
 * 呼び出しだけをDeepSeek APIへ送り、それ以外はClaude系の既定モデルで実行する（#6283。`deepseek.ts`）。機能ごとの実行先は設定画面の実行フロー（`execution-flow-settings.ts`）に表示する
 *
 * 以前は`lib/claude/`の各機能がそれぞれ`fetch`を書いており、エンドポイント・ヘッダ・
 * ベータ指定が9か所に写っていた。消費量を数えるには**すべての呼び出しが1か所を通る**必要が
 * あるため、送信をここへ寄せて、応答の`usage`をそのまま`api-usage.ts`へ計上する。
 *
 * **応答の解釈（テキストの取り出し・JSONの検証・エラー文言）は呼び出し元に残す。**
 * 機能ごとに必要な形が違い、ここへ寄せると分岐だけが増えるため。
 * この関数は`res.ok`でなくても例外を投げず、`json`をnullにして返す。
 */

const ANTHROPIC_API = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const OAUTH_BETA = "oauth-2025-04-20";

/**
 * サブスク枠のOAuthトークンは、`system`の**独立した最初のブロック**がこの名乗りでないと、
 * Sonnet・Opusを`429 rate_limit_error`（message `"Error"`。利用枠ヘッダは`allowed`のまま）で拒否する
 * （Haikuは通る。#5006）。文字列へ連結しても通らないため、機能ごとの`system`はこの後ろのブロックに置く
 */
const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

type SystemBlock = { type: "text"; text: string } & Record<string, unknown>;

/** 機能が渡した`system`（無し・文字列・ブロック配列）の前に名乗りブロックを差し込む */
export function withClaudeCodeIdentity(system: unknown): SystemBlock[] {
  const identity: SystemBlock = { type: "text", text: CLAUDE_CODE_IDENTITY };
  if (typeof system === "string") return system ? [identity, { type: "text", text: system }] : [identity];
  if (Array.isArray(system)) {
    const blocks = system as SystemBlock[];
    return blocks[0]?.text === CLAUDE_CODE_IDENTITY ? blocks : [identity, ...blocks];
  }
  return [identity];
}

/** 応答のうち、どの機能でも共通して読む部分。 */
export type ClaudeMessagesResponse = {
  content?: { type: string; text?: string }[];
  stop_reason?: string;
  model?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
};

export type ClaudeMessagesResult<T> = {
  response: Response;
  /** 応答をJSONとして読めた場合のみ入る（`response.ok`でない場合はnull）。 */
  json: T | null;
  /** 失敗応答に含まれる、利用者へ出してよい機械可読な原因。 */
  error: AiApiError | null;
};

export type AiApiError = {
  code: string | null;
  requestId: string | null;
  /** 429などで再試行できるようになる時刻（epochミリ秒）。ヘッダから読めなければnull */
  retryAt: number | null;
};

/** `retry-after`（秒）か統合レート制限のリセット時刻（epoch秒）から、再試行できる時刻を読む */
export function readRetryAt(headers: Headers, now: number = Date.now()): number | null {
  const retryAfterRaw = headers.get("retry-after");
  const retryAfter = Number(retryAfterRaw);
  if (retryAfterRaw && Number.isFinite(retryAfter) && retryAfter >= 0) return now + retryAfter * 1000;
  // 窓ごとのヘッダ（usage.tsと同じ名前）。拒否された窓があればそのリセットを、無ければ最も近いリセットを使う
  const resets: { at: number; rejected: boolean }[] = [];
  for (const key of ["5h", "7d", ""]) {
    const prefix = key ? `anthropic-ratelimit-unified-${key}` : "anthropic-ratelimit-unified";
    const raw = headers.get(`${prefix}-reset`);
    const at = Number(raw) * 1000;
    if (raw && Number.isFinite(at) && at > now) resets.push({ at, rejected: headers.get(`${prefix}-status`) === "rejected" });
  }
  const rejected = resets.filter((r) => r.rejected);
  if (rejected.length > 0) return Math.max(...rejected.map((r) => r.at));
  return resets.length > 0 ? Math.min(...resets.map((r) => r.at)) : null;
}

function readTokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function readAiApiError(response: Response): Promise<AiApiError> {
  let code: string | null = null;
  try {
    const body: unknown = await response.clone().json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const error = (body as { error?: unknown }).error;
      if (typeof error === "object" && error !== null) {
        const details = error as { code?: unknown; type?: unknown };
        if (typeof details.code === "string") code = details.code;
        else if (typeof details.type === "string") code = details.type;
      }
    }
  } catch {
    // 失敗本文がJSONでなくても、HTTPステータスを扱う呼び出し元は継続できる。
  }
  return { code, requestId: response.headers.get("x-request-id"), retryAt: readRetryAt(response.headers) };
}

const REASONING_FEATURES = new Set<ClaudeApiFeature>([
  "manual_step_fix",
  "new_app_consult",
  // 全体レビューの採否の推奨（#4676）。公開前の判断を支えるため推論側。対象ごとに1回しか呼ばない
  "release_review_recommend",
  // iOSウィジェットの見本図（#6014）。SwiftUIの表示を読み解くため推論側。ボタンを押したときだけ呼ぶ
  "ios_widget_preview",
]);

/**
 * 思考を切れないモデル（Sonnet・Opus・Fable）で呼ぶときに`max_tokens`へ足す思考ぶんの余裕。思考も
 * `max_tokens`を消費する。各機能の上限は答えの長さに合わせてあるので、足さないと答えが途中で切れる（#6466・#6468）
 */
export const THINKING_HEADROOM = 14_000;

/** Haiku 5.5だけは思考を切れる（切って呼ぶ） */
function canDisableThinking(model: string): boolean {
  return model.startsWith("claude-haiku-5-5");
}

/**
 * 機能とモデルに応じた既定を本文へ足す。
 *
 * - 思考を切れないモデルは、機能の区分に関係なく`max_tokens`へ思考ぶんの余裕を足す（#6468）。
 *   利用枠の探り（`plan_usage`）は応答を読まず、足すと思考ぶんの枠を使うので足さない
 * - 推論側の機能は`output_config`に`effort`を足す。Opus・Sonnet 5.6は`effort`の既定が`medium`で、
 *   指定しないと思考が浅くなる（#6457）。呼び出し元が`effort`を指定していればそちらを優先する。
 *   思考を切れるモデルでも余裕は足す
 */
function withModelDefaults(
  feature: ClaudeApiFeature,
  model: string,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const reasoning = REASONING_FEATURES.has(feature);
  const needsHeadroom = reasoning || (!canDisableThinking(model) && feature !== "plan_usage");
  const outputConfig = body.output_config as Record<string, unknown> | undefined;
  return {
    ...body,
    ...(needsHeadroom && typeof body.max_tokens === "number" ? { max_tokens: body.max_tokens + THINKING_HEADROOM } : {}),
    ...(reasoning ? { output_config: { effort: "high", ...outputConfig } } : {}),
  };
}

/** 保存済みの設定から、その機能に選ばれているモデル（GPT系もそのまま）を読む */
async function getSelectedAppAiModel(feature: ClaudeApiFeature): Promise<AppAiModel> {
  const reasoning = REASONING_FEATURES.has(feature);
  try {
    const setting = await db.appSetting.findUnique({
      where: { id: 1 },
      select: { appAiModel: true, appAiModelReasoning: true, aiExecutionProvider: true },
    });
    return reasoning
      ? resolveAppAiModel(setting?.appAiModelReasoning, setting?.aiExecutionProvider, true)
      : resolveAppAiModel(setting?.appAiModel, setting?.aiExecutionProvider);
  } catch {
    return resolveAppAiModel(undefined, undefined, reasoning);
  }
}

/** 実際の実行先。GPT系はCodex CLI（#5067）、DeepSeek系はDeepSeek API（#6283）、それ以外はAnthropic API */
export type AppAiRoute = { runtime: "codex" | "deepseek" | "claude"; model: AppAiModel };

/** 選んだ先へ回せないときに使うClaude系の既定モデル */
function claudeFallbackRoute(feature: ClaudeApiFeature): AppAiRoute {
  return { runtime: "claude", model: REASONING_FEATURES.has(feature) ? APP_AI_MODEL_REASONING_DEFAULT : APP_AI_MODEL_DEFAULT };
}

/** DeepSeek系の公開判定はここでは行わない（呼び出しごとの対象リポジトリが要るため`callClaudeMessages`が見る） */
export function routeAppAi(feature: ClaudeApiFeature, selected: AppAiModel): AppAiRoute {
  const provider = appAiProvider(selected);
  switch (provider) {
    case "anthropic":
      return { runtime: "claude", model: selected };
    case "openai":
      // Codexへ回さない機能は、OpenAI APIへは送らずClaude系の既定モデルへ固定する（#4147）
      return CODEX_EXCLUDED_FEATURES.has(feature) ? claudeFallbackRoute(feature) : { runtime: "codex", model: selected };
    case "deepseek":
      return DEEPSEEK_FEATURES.has(feature) ? { runtime: "deepseek", model: selected } : claudeFallbackRoute(feature);
    default: {
      const unknown: never = provider;
      throw new Error(`unknown app AI provider: ${String(unknown)}`);
    }
  }
}

async function resolveAppAiRoute(feature: ClaudeApiFeature): Promise<AppAiRoute> {
  return routeAppAi(feature, await getSelectedAppAiModel(feature));
}

/**
 * アプリ内AIの認証情報を返す。Codex経路ではClaudeのOAuthトークンを前提にしない（#5067）ので、
 * 呼び出し元の「未設定なら501」を通す目印（`CODEX_APP_AI_TOKEN`）を返す
 */
export async function getAppAiToken(feature: ClaudeApiFeature): Promise<string | null> {
  const route = await resolveAppAiRoute(feature);
  if (route.runtime === "codex") return CODEX_APP_AI_TOKEN;
  const oauth = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null;
  // DeepSeek系でも、非公開が対象の呼び出しはClaudeで動くのでOAuthトークンを優先して返す
  if (route.runtime !== "deepseek" || oauth) return oauth;
  return (await readSharedTokenValue(DEEPSEEK_TOKEN_NAME)) ? DEEPSEEK_TOKEN_NAME : null;
}

/**
 * Anthropic APIへPOSTし、消費したトークンを機能別に計上する。
 *
 * Haiku 5.5は思考が既定で有効になり、思考ぶんも`max_tokens`を消費する。各機能の上限は短い答えに
 * 合わせてあるので、思考を切って呼ぶ（呼び出し元が`thinking`を指定すればそちらを優先する。#5668）
 *
 * `body`は`max_tokens`・`messages`のほか、`system`や`output_config`など
 * 機能ごとの指定をそのまま渡してよい。`model`は保存済みの共通設定をここで加える。
 */
export async function callClaudeMessages<T extends ClaudeMessagesResponse = ClaudeMessagesResponse>(
  options: {
    feature: ClaudeApiFeature;
    token: string;
    body: Record<string, unknown>;
    /**
     * 応答を待つ上限（ミリ秒）。**巡回の途中から呼ぶものは必ず指定する**（#2995）。
     * `POST /api/dispatch/claim`の相乗り処理は同期で走るため、ここが返らないとジョブの
     * 払い出しごと待たされる。省略時は待ち続ける（画面から呼ぶ長い生成のため）
     */
    timeoutMs?: number;
    /**
     * この呼び出しで送る内容が属するリポジトリ（`owner/repo`）。DeepSeek系を選んでいるとき、
     * **すべて公開だと確かめられた場合だけ**DeepSeekへ送る。省略はClaudeで実行する（#6283）
     */
    repositories?: readonly string[];
  },
): Promise<ClaudeMessagesResult<T>> {
  let route = await resolveAppAiRoute(options.feature);
  if (
    route.runtime === "deepseek" &&
    (hasImageBlock(options.body) || !(await areAllRepositoriesPublic(options.repositories)))
  ) {
    route = claudeFallbackRoute(options.feature);
  }
  if (route.runtime === "codex") {
    // 失敗は`AppAiCodexError`として投げる（Claudeへは戻さない）。使用量は受け口が`codex-cli/<model>`で記録する
    const result = await runAppAiOnCodex({
      feature: options.feature,
      model: route.model,
      body: options.body,
      timeoutMs: options.timeoutMs,
    });
    const json = { content: [{ type: "text", text: result.text }], stop_reason: "end_turn", model: result.model };
    return { response: new Response(null, { status: 200 }), json: json as T, error: null };
  }
  const model = route.model;
  const send = (auth: Record<string, string>, system: unknown) =>
    fetch(`${ANTHROPIC_API}/v1/messages`, {
      method: "POST",
      headers: {
        ...auth,
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...(canDisableThinking(model) ? { thinking: { type: "disabled" } } : {}),
        ...withModelDefaults(options.feature, model, options.body),
        ...(system === undefined ? {} : { system }),
        model,
      }),
      cache: "no-store",
      ...(options.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(options.timeoutMs) }),
    });
  // 月次APIクレジットを先に使い、使えなければサブスク枠へ戻す（#5932）。利用枠の探り（`plan_usage`）は
  // サブスクのレート制限ヘッダを読むためのものなので、常にサブスクで送る
  const deepSeek = route.runtime === "deepseek";
  const credit =
    deepSeek || options.feature === "plan_usage"
      ? null
      : await fetchWithApiCredit((key) => send({ "x-api-key": key }, options.body.system));
  const response =
    (deepSeek ? await sendToDeepSeek(model, options.body, options.timeoutMs) : credit) ??
    (await send(
      { Authorization: `Bearer ${options.token}`, "anthropic-beta": OAUTH_BETA },
      withClaudeCodeIdentity(options.body.system),
    ));
  const error = response.ok ? null : await readAiApiError(response);

  // 拒否された呼び出し（レート制限の429など）はプラン枠を消費しないため計上しない。
  if (!response.ok) {
    console.error(`[AI API] ${options.feature} ${response.status}`, {
      code: error?.code,
      requestId: error?.requestId,
    });
    return { response, json: null, error };
  }

  let json: T | null = null;
  try {
    const raw: unknown = await response.json();
    json = raw as T;
  } catch {
    // 応答が壊れていても計測のためだけに機能を落とさない。呼び出し元が扱えるようnullで返す。
    return { response, json: null, error: null };
  }

  const usage = json?.usage;
  recordClaudeApiCall({
    feature: options.feature,
    // モデルは応答が返す実際の値を優先する（別名を指定した場合に実体へ寄せるため）。
    // DeepSeekは指定したIDで記録する（応答の版名は単価表に無く、金額が出なくなる）
    model: deepSeek ? model : `${credit ? API_CREDIT_MODEL_PREFIX : ""}${json?.model ?? model}`,
    tokens: {
      inputTokens: readTokenCount(usage?.input_tokens),
      outputTokens: readTokenCount(usage?.output_tokens),
      cacheReadTokens: readTokenCount(usage?.cache_read_input_tokens),
      cacheCreationTokens: readTokenCount(usage?.cache_creation_input_tokens),
    },
  });

  return { response, json, error: null };
}
