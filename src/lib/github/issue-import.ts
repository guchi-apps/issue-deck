import { getInstallationToken } from "@/lib/github/app-auth";
import { fetchIssue } from "@/lib/github/issues-api";
import { upsertIssueFromWebhookPayload } from "@/lib/github/sync-issues";

/** 取り込み先のリポジトリ（`Repository`の行に`installation`を含めたもの） */
export type IssueImportRepository = {
  id: string;
  ownerLogin: string;
  name: string;
  fullName: string;
  installation: { installationId: number };
};

/**
 * まだDBに無いIssueを、番号を指定してGitHubから1件だけ取り込む。取り込んだIssueのGitHub IDを返す。
 *
 * **番号の指す相手がこのリポジトリのIssueでなければ取り込まず`null`を返す。**
 * - 番号がPRのもの（Issueの一覧へPRを混ぜない）
 * - 別リポジトリへ移動済みの番号（GitHubはリダイレクト先を返すので、そのまま書くと
 *   「移動元のリポジトリにある、移動先の番号」という実在しない行ができる）
 *
 * 存在しない場合も`null`。それ以外の取得失敗は投げる。
 */
export async function importIssueByNumber(
  repository: IssueImportRepository,
  number: number,
): Promise<bigint | null> {
  const token = await getInstallationToken(repository.installation.installationId);
  const raw = await fetchIssue(repository.ownerLogin, repository.name, number, token);
  if (!raw || raw.pull_request) return null;
  const expectedUrl = `https://github.com/${repository.fullName}/issues/${number}`;
  if (raw.html_url.toLowerCase() !== expectedUrl.toLowerCase()) return null;

  await upsertIssueFromWebhookPayload(repository.id, raw);
  return BigInt(raw.id);
}
