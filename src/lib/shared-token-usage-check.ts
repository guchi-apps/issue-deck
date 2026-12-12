import { suggestSharedTokenPurpose, type SharedTokenPurposeSource } from "@/lib/claude/shared-token-purpose";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { GITHUB_API, githubFetch } from "@/lib/github/request";
import { NEW_APP_ORG } from "@/lib/new-app/spec";
import type { SharedTokenCheckProgress, SharedTokenReference, SharedTokenReferenceKind } from "@/types/shared-token";

/**
 * 共有トークンがコードから参照されているかを、orgのコード検索で調べる（#6294）。
 *
 * - **非公開リポジトリを引けていないと、エラーではなく0件が返る。** そのまま「参照なし」にすると
 *   削除候補になるので、非公開でも参照している語（`PRIVATE_SEARCH_CANARY`）を同じトークンで引き、
 *   非公開の結果が出なければ「調べ切れなかった」にする
 * - 対象は既定ブランチだけ。コード検索は毎分10回までなので、間隔を空けて1件ずつ調べる
 * - 結果は`SharedTokenInspection`にだけ書く（`SharedToken.updatedAt`を動かさない）
 */

/** 利用側のアプリが必ず持つ名前。非公開リポジトリからの参照がある */
export const PRIVATE_SEARCH_CANARY = "SHARED_TOKEN_API_SECRET";

const SEARCH_INTERVAL_MS = 6_500;
const MAX_WAIT_MS = 90_000;
const PER_PAGE = 100;
const MAX_PAGES = 2;
const CANARY_MAX_PAGES = 3;
const CANARY_TTL_MS = 10 * 60 * 1000;

type SearchItem = {
  path: string;
  html_url: string;
  repository: { full_name: string; private: boolean };
  text_matches?: { fragment?: string }[];
};
type SearchResponse = { total_count: number; incomplete_results: boolean; items: SearchItem[] };

type CheckState = SharedTokenCheckProgress & {
  nextSearchAt: number;
  canary: { reason: string | null; expiresAt: number } | null;
};

const globalState = globalThis as unknown as { sharedTokenCheck?: CheckState };
const state: CheckState = (globalState.sharedTokenCheck ??= {
  running: false,
  total: 0,
  done: 0,
  error: null,
  nextSearchAt: 0,
  canary: null,
});

export function getSharedTokenCheckProgress(): SharedTokenCheckProgress {
  const { running, total, done, error } = state;
  return { running, total, done, error };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 次の検索まで待つ。枠は呼び出し順に予約するので、並行して呼んでも間隔が詰まらない */
async function takeSearchSlot(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, state.nextSearchAt);
  state.nextSearchAt = at + SEARCH_INTERVAL_MS;
  if (at > now) await sleep(at - now);
}

async function searchCode(token: string, term: string, page: number): Promise<SearchResponse> {
  const q = `"${term.replace(/["\\]/g, " ")}" org:${NEW_APP_ORG}`;
  const url = `${GITHUB_API}/search/code?q=${encodeURIComponent(q)}&per_page=${PER_PAGE}&page=${page}`;
  for (let attempt = 1; ; attempt += 1) {
    await takeSearchSlot();
    const res = await githubFetch(url, token, { accept: "application/vnd.github.text-match+json" });
    if (res.ok) return (await res.json()) as SearchResponse;
    const limited = res.status === 429 || res.status === 403;
    const retryAfter = Number(res.headers.get("retry-after")) * 1000;
    const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000 - Date.now();
    const wait = retryAfter > 0 ? retryAfter : reset > 0 ? reset : 60_000;
    if (!limited || attempt > 1 || wait > MAX_WAIT_MS) throw new Error(`コード検索に失敗しました (${res.status})`);
    await sleep(wait);
  }
}

/** 非公開リポジトリまで検索が届いているか。届いていれば null、そうでなければ理由 */
async function checkPrivateReach(token: string): Promise<string | null> {
  if (state.canary && state.canary.expiresAt > Date.now()) return state.canary.reason;
  let reason: string | null = "非公開リポジトリを検索できることを確認できませんでした";
  try {
    for (let page = 1; page <= CANARY_MAX_PAGES; page += 1) {
      const result = await searchCode(token, PRIVATE_SEARCH_CANARY, page);
      if (result.items.some((item) => item.repository.private)) {
        reason = null;
        break;
      }
      if (page * PER_PAGE >= result.total_count) break;
    }
  } catch (cause) {
    console.warn("[shared-token-check] 非公開リポジトリの到達確認に失敗しました", cause instanceof Error ? cause.message : cause);
  }
  state.canary = { reason, expiresAt: Date.now() + CANARY_TTL_MS };
  return reason;
}

/** 文書だけの参照は、使っている根拠としては弱いので分ける */
export function classifyReference(repository: string, path: string, fragments: readonly string[], name: string): SharedTokenReferenceKind {
  // 検索は記号を無視するので、名前そのものが該当行に無い一致がある
  if (!fragments.some((fragment) => fragment.includes(name))) return "loose";
  const isDoc = /\.(md|mdx|txt)$/i.test(path) || /(^|\/)docs\//.test(path) || repository === `${NEW_APP_ORG}/docs`;
  return isDoc ? "doc" : "code";
}

/** AIへ渡す前に、鍵らしい長い文字列を伏せる（大文字とアンダースコアだけの定数名は残す） */
export function redactSecretLikeText(text: string): string {
  return text.replace(/[A-Za-z0-9+/_=.-]{20,}/g, (word) =>
    /\d/.test(word) && /[a-z]/.test(word) && /[A-Z0-9]/.test(word) ? "[伏せ字]" : word,
  );
}

async function findReferences(
  token: string,
  name: string,
  archived: ReadonlySet<string>,
): Promise<{ references: SharedTokenReference[]; sources: SharedTokenPurposeSource[]; incompleteReason: string | null }> {
  const references: SharedTokenReference[] = [];
  const sources: (SharedTokenPurposeSource & { kind: SharedTokenReferenceKind })[] = [];
  let incompleteReason: string | null = null;
  try {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const result = await searchCode(token, name, page);
      if (result.incomplete_results) incompleteReason = "コード検索が時間内に終わりませんでした";
      for (const item of result.items) {
        const repository = item.repository.full_name;
        // アーカイブしたリポジトリは運用していないので、使っている根拠にしない
        if (archived.has(repository)) continue;
        const fragments = (item.text_matches ?? []).map((match) => match.fragment ?? "");
        const kind = classifyReference(repository, item.path, fragments, name);
        references.push({ repository, path: item.path, url: item.html_url, kind });
        if (kind !== "loose") sources.push({ repository, path: item.path, kind, lines: fragments.map(redactSecretLikeText) });
      }
      if (page * PER_PAGE >= result.total_count) break;
    }
  } catch (cause) {
    incompleteReason = cause instanceof Error ? cause.message : "コード検索に失敗しました";
  }
  // コードの参照を先にして、AIへ渡す件数の上限に文書が先に入らないようにする
  sources.sort((a, b) => Number(a.kind !== "code") - Number(b.kind !== "code"));
  return { references, sources, incompleteReason };
}

async function loadSearchContext(): Promise<{ token: string; archived: Set<string> }> {
  const repository = await db.repository.findFirst({
    where: { ownerLogin: NEW_APP_ORG, archived: false },
    include: { installation: true },
  });
  if (!repository) throw new Error("検索に使うGitHub Appのインストールがありません");
  const archived = await db.repository.findMany({
    where: { ownerLogin: NEW_APP_ORG, archived: true },
    select: { fullName: true },
  });
  return {
    token: await getInstallationToken(repository.installation.installationId),
    archived: new Set(archived.map((row) => row.fullName)),
  };
}

async function inspect(target: { id: string; name: string }, context: { token: string; archived: Set<string> }) {
  const reachReason = await checkPrivateReach(context.token);
  const found = await findReferences(context.token, target.name, context.archived);
  const purpose = await suggestSharedTokenPurpose(target.name, found.sources);
  const data = {
    references: found.references,
    incompleteReason: reachReason ?? found.incompleteReason,
    checkedAt: new Date(),
  };
  // AIが今回失敗しても、前の推定は残す
  await db.sharedTokenInspection.upsert({
    where: { sharedTokenId: target.id },
    create: { sharedTokenId: target.id, ...data, purpose },
    update: { ...data, ...(purpose ? { purpose } : {}) },
  });
}

/** 1件だけ調べる。トークンが無ければ false */
export async function checkSharedTokenUsage(id: string): Promise<boolean> {
  const target = await db.sharedToken.findUnique({ where: { id }, select: { id: true, name: true } });
  if (!target) return false;
  await withGithubApiFeature("shared_token_check", async () => inspect(target, await loadSearchContext()));
  return true;
}

/**
 * 全件チェックの開始を確保する。実行中なら null。返った関数を応答の後（`after()`）で呼ぶ。
 * 進み具合はプロセス内に持つので、再起動すると止まる（済んだぶんの結果は残る）。
 */
export function startSharedTokenCheck(): (() => Promise<void>) | null {
  if (state.running) return null;
  Object.assign(state, { running: true, total: 0, done: 0, error: null, canary: null });
  return () =>
    withGithubApiFeature("shared_token_check", async () => {
      try {
        const targets = await db.sharedToken.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } });
        state.total = targets.length;
        for (const target of targets) {
          try {
            // インストールトークンは1時間で切れるので、1件ごとに取り直す（キャッシュされる）
            await inspect(target, await loadSearchContext());
          } catch (cause) {
            state.error = "一部のトークンを調べられませんでした";
            console.error(`[shared-token-check] ${target.name}のチェックに失敗しました`, cause);
          }
          state.done += 1;
        }
      } catch (cause) {
        state.error = "チェックを実行できませんでした";
        console.error("[shared-token-check] チェックに失敗しました", cause);
      } finally {
        state.running = false;
      }
    });
}
