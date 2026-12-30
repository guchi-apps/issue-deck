import { createPublicKey, verify, type JsonWebKey } from "node:crypto";

/**
 * GitHub ActionsのOIDCトークン（実行ごとの短期の値）の検証（#6622）。
 *
 * ワークフローが`id-token: write`で発行を受けたJWTを、GitHubの公開鍵（JWKS）で検証する。
 * ここが確かめるのは「GitHubが発行した、このissue-deck宛ての、期限内のトークンか」まで。
 * どの呼び出し元に何を許すかは`src/lib/actions-auth.ts`が持つ。
 */

export const ACTIONS_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

/** ワークフロー側が発行時に指定する宛先。`ISSUE_DECK_AUTH_SH`と揃える */
export const ACTIONS_OIDC_AUDIENCE = "issue-deck";

const JWKS_URL = `${ACTIONS_OIDC_ISSUER}/.well-known/jwks`;
const CLOCK_SKEW_SECONDS = 60;
const JWKS_TTL_MS = 60 * 60 * 1000;
/** 知らない`kid`で鍵を引き直す最短の間隔。でたらめな`kid`で連続して取りに行かせない */
const JWKS_MIN_REFETCH_MS = 60 * 1000;

export type ActionsOidcClaims = {
  /** 呼び出し元のリポジトリ（`owner/name`） */
  repository: string;
  repositoryOwner: string;
  /** 実行しているワークフロー本体（再利用可能ワークフローなら呼ばれた側） */
  jobWorkflowRef: string;
};

type Jwk = JsonWebKey & { kid?: string };

let cache: { keys: Jwk[]; fetchedAt: number } | null = null;

export function resetActionsOidcKeyCache() {
  cache = null;
}

async function findKey(kid: string): Promise<Jwk | null> {
  const now = Date.now();
  const cached = cache?.keys.find((key) => key.kid === kid);
  if (cache && cached && now - cache.fetchedAt < JWKS_TTL_MS) return cached;
  if (cache && !cached && now - cache.fetchedAt < JWKS_MIN_REFETCH_MS) return null;

  try {
    const response = await fetch(JWKS_URL, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return cached ?? null;
    const body = (await response.json()) as { keys?: Jwk[] };
    if (!Array.isArray(body.keys)) return cached ?? null;
    cache = { keys: body.keys, fetchedAt: now };
  } catch (error) {
    console.error("[actions-oidc] 公開鍵を取得できませんでした:", error);
    return cached ?? null;
  }
  return cache.keys.find((key) => key.kid === kid) ?? null;
}

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 固定の値と区別するための、JWTの形かどうかの判定。検証はしない */
export function looksLikeJwt(token: string): boolean {
  const segments = token.split(".");
  return segments.length === 3 && decodeSegment(segments[0])?.alg !== undefined;
}

/** 検証に通ればクレームを返し、通らなければ`null`（理由は呼び出し元へ返さない） */
export async function verifyActionsOidcToken(token: string): Promise<ActionsOidcClaims | null> {
  const segments = token.split(".");
  if (segments.length !== 3) return null;
  const [headerSegment, payloadSegment, signatureSegment] = segments;

  const header = decodeSegment(headerSegment);
  const payload = decodeSegment(payloadSegment);
  // `alg`はトークンの言い値を使わず、RS256だけを受ける
  if (!header || !payload || header.alg !== "RS256" || typeof header.kid !== "string") return null;

  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== ACTIONS_OIDC_ISSUER || payload.aud !== ACTIONS_OIDC_AUDIENCE) return null;
  if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_SECONDS < now) return null;
  if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_SECONDS > now) return null;

  const jwk = await findKey(header.kid);
  if (!jwk) return null;
  try {
    const valid = verify(
      "RSA-SHA256",
      Buffer.from(`${headerSegment}.${payloadSegment}`),
      createPublicKey({ key: jwk, format: "jwk" }),
      Buffer.from(signatureSegment, "base64url"),
    );
    if (!valid) return null;
  } catch {
    return null;
  }

  const { repository, repository_owner: repositoryOwner, job_workflow_ref: jobWorkflowRef } = payload;
  if (
    typeof repository !== "string" ||
    typeof repositoryOwner !== "string" ||
    typeof jobWorkflowRef !== "string"
  ) {
    return null;
  }
  return { repository, repositoryOwner, jobWorkflowRef };
}
