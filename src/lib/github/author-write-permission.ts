import { isTrustedGithubAuthor } from "@/lib/github/trusted-author";
import { GITHUB_API, githubFetch } from "@/lib/github/request";

/**
 * `author_association`で信頼できない投稿者を、リポジトリへの書き込み権限で見直す（#6608）。
 *
 * `author_association`は読むトークンから見える範囲で値が変わる。Organizationのメンバーシップが
 * 非公開だと、GitHub Appのインストールトークンには本人でも`CONTRIBUTOR`が返る（直接の
 * コラボレーターに登録していないリポジトリで実測。webhookのIssueも同じ）。
 * 書き込み権限（`admin`/`write`）があれば`COLLABORATOR`へ書き換え、以降の判定
 * （`isTrustedGithubAuthor`・DBの`authorAssociation`）はそのまま使えるようにする。
 */

/** 書き換え後の値。直接の登録が無くても、書き込める人はコラボレーターとして扱う */
const WRITER_ASSOCIATION = "COLLABORATOR";

const CACHE_TTL_MS = 10 * 60_000;
const cache = new Map<string, { canWrite: boolean; expiresAt: number }>();

/** 書き込み権限の有無。**確認できなかったときは`null`**（権限が無いこととは区別し、覚えない） */
export async function fetchWritePermission(
  repositoryFullName: string,
  login: string,
  token: string,
): Promise<boolean | null> {
  const key = `${repositoryFullName}\n${login}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.canWrite;

  try {
    const url = `${GITHUB_API}/repos/${repositoryFullName}/collaborators/${encodeURIComponent(login)}/permission`;
    const res = await githubFetch(url, token);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { permission } = (await res.json()) as { permission?: string };
    const canWrite = permission === "admin" || permission === "write";
    cache.set(key, { canWrite, expiresAt: Date.now() + CACHE_TTL_MS });
    return canWrite;
  } catch (error) {
    console.warn(`[author-write-permission] ${repositoryFullName} の ${login} の権限を確認できません:`, error);
    return null;
  }
}

/**
 * 権限を引いて見直す必要があるか。`author_association`が応答に無いもの（`undefined`・`null`）は
 * 見直さない。
 */
export function needsWritePermissionCheck(login: string | undefined, association: string | null | undefined): boolean {
  if (!login || !association) return false;
  return !isTrustedGithubAuthor({ login, association });
}

/** GitHubの応答（Issue・コメント）の`author_association`を、書き込み権限で見直して返す */
export async function withWriterAssociation<
  T extends { user?: { login: string } | null; author_association?: string },
>(repositoryFullName: string, items: T[], token: string): Promise<T[]> {
  const logins = new Set<string>();
  for (const item of items) {
    const login = item.user?.login;
    if (needsWritePermissionCheck(login, item.author_association)) logins.add(login!);
  }
  if (logins.size === 0) return items;

  const writers = new Set<string>();
  await Promise.all(
    [...logins].map(async (login) => {
      if (await fetchWritePermission(repositoryFullName, login, token)) writers.add(login);
    }),
  );
  return items.map((item) =>
    item.user && writers.has(item.user.login) ? { ...item, author_association: WRITER_ASSOCIATION } : item,
  );
}
