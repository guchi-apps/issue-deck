/**
 * 公開できる準備が整っているか（#5886）。対象（`supportsPublishFlow`）であっても、版上げcallerの追加や
 * 参照タグの配布が済んでいないことがある。版上げを起動できないと点検に合格した公開が版上げで止まるため、
 * 公開の開始と画面の表示の両方で確かめる（#6536）
 */
import { fetchRepositoryFileText } from "@/lib/github/release-api";
import {
  checkIssueLabelsCallerTag,
  ISSUE_LABELS_CALLER_PATH,
  parsePublishVersionCaller,
  PUBLISH_CALLER_LOCAL_MISSING_MESSAGE,
  PUBLISH_CALLER_MISSING_MESSAGE,
  PUBLISH_CALLER_NO_REUSABLE_MESSAGE,
  PUBLISH_VERSION_REUSABLE_PATH,
  PUBLISH_VERSION_WORKFLOW,
  publishCallerRefMissingMessage,
} from "@/lib/publish-flow/branch";

/** 画面の定期取得で毎回GitHubへ問い合わせないための控え */
const READY_TTL_MS = 10 * 60_000;
const BLOCKED_TTL_MS = 60_000;
const cache = new Map<string, { reason: string | null; until: number }>();

function readFailure(fetched: { status: number | null; cause?: string }): string {
  return `版上げのcallerを確かめられませんでした（${fetched.cause ?? `GitHub API ${fetched.status ?? "通信失敗"}`}）。時間をおいて公開してください`;
}

/** 問題が無ければnull、あれば利用者向けの理由 */
export async function checkPublishReadiness(owner: string, repo: string, token: string): Promise<string | null> {
  const caller = await fetchRepositoryFileText(owner, repo, `.github/workflows/${PUBLISH_VERSION_WORKFLOW}`, "develop", token);
  if (caller.kind === "missing") return PUBLISH_CALLER_MISSING_MESSAGE;
  if (caller.kind === "error") return readFailure(caller);
  const target = parsePublishVersionCaller(caller.text);
  if (target.kind === "none") return PUBLISH_CALLER_NO_REUSABLE_MESSAGE;
  // ローカル参照は同じリポジトリのdevelop、それ以外は指定の参照先に本体があるかを確かめる
  const local = target.kind === "local";
  const [targetOwner, targetRepo] = local ? [owner, repo] : target.repository.split("/");
  const ref = local ? "develop" : target.ref;
  const reusable = await fetchRepositoryFileText(targetOwner, targetRepo, PUBLISH_VERSION_REUSABLE_PATH, ref, token);
  if (reusable.kind === "missing") return local ? PUBLISH_CALLER_LOCAL_MISSING_MESSAGE : publishCallerRefMissingMessage(target);
  if (reusable.kind === "error") return readFailure(reusable);
  // 公開PRの進捗連携（Release・Done）は参照タグがv57以上でないと動かない（#5919）
  const labels = await fetchRepositoryFileText(owner, repo, ISSUE_LABELS_CALLER_PATH, "develop", token);
  if (labels.kind === "error") return readFailure(labels);
  return checkIssueLabelsCallerTag(labels.kind === "missing" ? null : labels.text);
}

/** 画面の表示用。控えがある間はGitHubへ問い合わせない */
export async function loadPublishReadiness(owner: string, repo: string, token: string): Promise<string | null> {
  const key = `${owner}/${repo}`;
  const cached = cache.get(key);
  if (cached && cached.until > Date.now()) return cached.reason;
  const reason = await checkPublishReadiness(owner, repo, token);
  cache.set(key, { reason, until: Date.now() + (reason === null ? READY_TTL_MS : BLOCKED_TTL_MS) });
  return reason;
}
