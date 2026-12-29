import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * 成果物の登録だけに使える短期の値（#6617）。
 *
 * セッションへ`DISPATCH_SECRET`を渡さずに済むよう、対象のリポジトリ・Issue・期限を署名した値を発行する。
 * 形は`art2.<期限(UNIX秒)>.<Issue番号>.<リポジトリ(base64url)>.<署名>`。DBは持たず、鍵は`DISPATCH_SECRET`。
 * 対象を値に含めるので、受け口はリクエスト本文を読まずに署名まで照合できる（#6628）。
 */
const PREFIX = "art2";
export const ARTIFACT_TOKEN_TTL_SECONDS = 14 * 24 * 60 * 60;

type Target = { repositoryFullName: string; issueNumber: number };

function sign(secret: string, target: Target, expiresAt: number): string {
  return createHmac("sha256", secret)
    .update(`${PREFIX}|${target.repositoryFullName}|${target.issueNumber}|${expiresAt}`)
    .digest("base64url");
}

export function issueArtifactToken(secret: string, target: Target, now = Date.now()) {
  const expiresAt = Math.floor(now / 1000) + ARTIFACT_TOKEN_TTL_SECONDS;
  const repository = Buffer.from(target.repositoryFullName).toString("base64url");
  const token = [PREFIX, expiresAt, target.issueNumber, repository, sign(secret, target, expiresAt)].join(".");
  return { token, expiresAt };
}

/** 署名と期限が正しければ、値が指す対象を返す。 */
export function verifyArtifactToken(
  authorization: string | null,
  secret: string | undefined,
  now = Date.now(),
): Target | null {
  if (!secret || !authorization?.startsWith("Bearer ")) return null;
  const [prefix, expiry, issue, repository, signature, ...rest] = authorization.slice("Bearer ".length).split(".");
  const expiresAt = Number(expiry);
  const issueNumber = Number(issue);
  if (prefix !== PREFIX || rest.length > 0 || !repository || !signature) return null;
  if (!Number.isInteger(expiresAt) || !Number.isInteger(issueNumber) || expiresAt * 1000 <= now) return null;
  const target = { repositoryFullName: Buffer.from(repository, "base64url").toString(), issueNumber };
  const expected = Buffer.from(sign(secret, target, expiresAt));
  const actual = Buffer.from(signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? target : null;
}
