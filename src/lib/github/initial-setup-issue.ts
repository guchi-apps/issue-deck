/** 初回設定の導入Issueを作る（#6578）。**サーバー専用。** */

import { createIssue, fetchOpenIssuesForRepo } from "@/lib/github/issues-api";
import {
  buildInitialSetupIssueBody,
  findInitialSetupIssue,
  INITIAL_SETUP_ISSUE_TITLE,
  type InitialSetupIssue,
} from "@/lib/workflow-initial-setup";

export type InitialSetupIssueResult = InitialSetupIssue & { created: boolean };

/** 処理中のリポジトリ。同時に押された2回目は1回目の結果を待つ（本番は1プロセス） */
const inFlight = new Map<string, Promise<InitialSetupIssueResult>>();

async function ensure(repository: string, token: string): Promise<InitialSetupIssueResult> {
  const [owner, repo] = repository.split("/");
  const open = await fetchOpenIssuesForRepo(owner!, repo!, token);
  const existing = findInitialSetupIssue(
    open.map((issue) => ({ number: issue.number, title: issue.title, url: issue.html_url })),
  );
  if (existing) return { ...existing, created: false };

  const issue = await createIssue(owner!, repo!, token, {
    title: INITIAL_SETUP_ISSUE_TITLE,
    body: buildInitialSetupIssueBody(repository),
  });
  return { number: issue.number, url: issue.html_url, created: true };
}

/** 同じタイトルのopenなIssueがあれば作らずに返す */
export function ensureInitialSetupIssue(
  repository: string,
  token: string,
): Promise<InitialSetupIssueResult> {
  const running = inFlight.get(repository);
  if (running) return running;
  const promise = ensure(repository, token).finally(() => inFlight.delete(repository));
  inFlight.set(repository, promise);
  return promise;
}
