/**
 * 起票前の点検の共通部分（#6212・#6214）。Issue作成画面（`POST /api/privacy/check`）と
 * iOSの共有画面（`POST /api/share/privacy-check`）が同じ判定を使う。
 *
 * 対象のリポジトリは利用者の連携リポジトリに限り、非公開なら点検しない（`isPublic: false`）。
 * **作成は止めない**——結果は書き手へ見せる警告にだけ使う。
 */

import { db } from "@/lib/db";
import { inspectPrivacy, isPrivacyHit, type PrivacyInspection } from "@/lib/privacy/check";

/** 点検する本文の上限（Issue本文の上限に合わせる） */
export const PRIVACY_PRECHECK_MAX_TEXT_LENGTH = 65_536;

export type PrivacyPrecheckResponse = PrivacyInspection & { isPublic: boolean; hit: boolean };

const NOT_PUBLIC: PrivacyPrecheckResponse = { isPublic: false, hit: false, termMatches: [], aiProbability: null };

/** リクエスト本文を読む。形が合わなければnull */
export function parsePrivacyPrecheckPayload(
  payload: unknown,
): { repositoryFullName: string; text: string } | null {
  if (!payload || typeof payload !== "object") return null;
  const { repositoryFullName, text } = payload as Record<string, unknown>;
  if (typeof repositoryFullName !== "string" || typeof text !== "string") return null;
  if (text.length > PRIVACY_PRECHECK_MAX_TEXT_LENGTH) return null;
  return { repositoryFullName, text };
}

/**
 * 利用者の連携リポジトリへ起票する前に本文を点検する。リポジトリが見つからなければnull（呼び出し側で404）。
 */
export async function precheckPrivacyForUser(
  userId: string,
  repositoryFullName: string,
  text: string,
): Promise<PrivacyPrecheckResponse | null> {
  const repository = await db.repository.findFirst({
    where: { fullName: repositoryFullName, installation: { userInstallations: { some: { userId } } } },
    select: { private: true },
  });
  if (!repository) return null;
  if (repository.private) return NOT_PUBLIC;
  const inspection = await inspectPrivacy(text);
  return { isPublic: true, hit: isPrivacyHit(inspection), ...inspection };
}
