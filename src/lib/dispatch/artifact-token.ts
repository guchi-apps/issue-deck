import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * 成果物の登録だけに使える短期の値（#6617）。
 *
 * セッションへ`DISPATCH_SECRET`を渡さずに済むよう、対象のリポジトリ・Issue・期限を署名した値を発行する。
 * 形は`art1.<期限(UNIX秒)>.<署名>`。DBは持たず、鍵は`DISPATCH_SECRET`。
 */
const PREFIX = "art1";
export const ARTIFACT_TOKEN_TTL_SECONDS = 14 * 24 * 60 * 60;

type Target = { repositoryFullName: string; issueNumber: number };

function sign(secret: string, target: Target, expiresAt: number): string {
  return createHmac("sha256", secret)
    .update(`${PREFIX}|${target.repositoryFullName}|${target.issueNumber}|${expiresAt}`)
    .digest("base64url");
}

export function issueArtifactToken(secret: string, target: Target, now = Date.now()) {
  const expiresAt = Math.floor(now / 1000) + ARTIFACT_TOKEN_TTL_SECONDS;
  return { token: `${PREFIX}.${expiresAt}.${sign(secret, target, expiresAt)}`, expiresAt };
}

export function verifyArtifactToken(
  authorization: string | null,
  secret: string | undefined,
  target: Target,
  now = Date.now(),
): boolean {
  if (!secret || !authorization?.startsWith("Bearer ")) return false;
  const [prefix, expiry, signature, ...rest] = authorization.slice("Bearer ".length).split(".");
  const expiresAt = Number(expiry);
  if (prefix !== PREFIX || rest.length > 0 || !signature || !Number.isInteger(expiresAt)) return false;
  if (expiresAt * 1000 <= now) return false;
  const expected = Buffer.from(sign(secret, target, expiresAt));
  const actual = Buffer.from(signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
