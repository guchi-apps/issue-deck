/**
 * iOS拡張のSwiftソースの取得と、図の元にするファイルの選び方（#3708・#6014）。サーバー専用。
 */
import { createHash } from "node:crypto";

import { GITHUB_API, githubFetch } from "@/lib/github/request";
import { iosFeatureKey, isWatchExtensionPath } from "@/lib/ios-extensions";

export type IosSourceEntry = { path: string; type: string; sha: string };

async function getJson<T>(url: string, token: string): Promise<T | null> {
  const res = await githubFetch(url, token);
  if (!res.ok) return null;
  return (await res.json()) as T;
}

export async function fetchRepositoryTree(token: string, fullName: string, defaultBranch: string) {
  return getJson<{ truncated?: boolean; tree: IosSourceEntry[] }>(
    `${GITHUB_API}/repos/${fullName}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`,
    token,
  );
}

/** ブランチの先頭のコミットSHA（#6025。実描画はこのコミットを固定して描く） */
export async function fetchBranchHeadSha(token: string, fullName: string, branch: string): Promise<string | null> {
  const commit = await getJson<{ sha?: unknown }>(
    `${GITHUB_API}/repos/${fullName}/commits/${encodeURIComponent(branch)}`,
    token,
  );
  return typeof commit?.sha === "string" && /^[0-9a-f]{40}$/.test(commit.sha) ? commit.sha : null;
}

/**
 * Blobを取って本文にする。読めなかったファイルは結果から除く。
 * `cache`を渡すと、SHAが同じなら`previous`の中身を使い、今回読んだぶんを`next`へ入れる（#6015）
 */
export async function fetchSources(
  token: string,
  fullName: string,
  entries: IosSourceEntry[],
  cache?: { previous?: Map<string, string>; next: Map<string, string> },
): Promise<{ path: string; source: string }[]> {
  const files = await Promise.all(
    entries.map(async (entry) => {
      let source = cache?.previous?.get(entry.sha);
      if (source === undefined) {
        const blob = await getJson<{ content: string; encoding: string }>(
          `${GITHUB_API}/repos/${fullName}/git/blobs/${entry.sha}`,
          token,
        );
        if (!blob || blob.encoding !== "base64") return null;
        source = Buffer.from(blob.content, "base64").toString("utf8");
      }
      cache?.next.set(entry.sha, source);
      return { path: entry.path, source };
    }),
  );
  return files.filter((file): file is { path: string; source: string } => file !== null);
}

const directoryOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);

/** ウィジェットのファイルと同じディレクトリのSwiftファイル（表示の実装はここに分かれていることが多い） */
export function siblingSwiftEntries(tree: IosSourceEntry[], path: string): IosSourceEntry[] {
  const directory = directoryOf(path);
  return tree.filter(
    (entry) => entry.type === "blob" && entry.path.endsWith(".swift") && directoryOf(entry.path) === directory,
  );
}

const APP_ENTRY_NAME = /(?:App|ContentView|UniversalLink|DeepLink|Router)\.swift$/;
const MAX_APP_FILES = 4;
/** アプリ側ファイルの別枠の上限。ウィジェット側の枠（`MAX_SOURCE_CHARS`）とは共有しない */
export const MAX_APP_SOURCE_CHARS = 20_000;

/**
 * タップ先を受けるアプリ側のファイル候補（`@main`の`App`・`onOpenURL`の受け口。#6057）。
 * ウィジェットとは別ディレクトリにあるため名前で絞り、Apple Watchのパスがあれば優先する。
 * 図の古さ判定（`iosPreviewSourceHash`）には含めない（含めると保存済みの図が全て古くなる）
 */
export function appEntryPointEntries(tree: IosSourceEntry[], widgetPath: string): IosSourceEntry[] {
  const directory = directoryOf(widgetPath);
  const watch = isWatchExtensionPath(widgetPath);
  return tree
    .filter(
      (entry) =>
        entry.type === "blob" &&
        APP_ENTRY_NAME.test(entry.path) &&
        directoryOf(entry.path) !== directory &&
        !/Tests?\//i.test(entry.path) &&
        isWatchExtensionPath(entry.path) === watch,
    )
    .slice(0, MAX_APP_FILES);
}

/** アプリ側ファイルを、別枠の上限（文字数）に収めて返す。タップ先に関係しそうなものを先頭に */
export function selectAppSources(files: { path: string; source: string }[]): { path: string; source: string }[] {
  const score = (source: string) => (/onOpenURL|widgetURL|openURL|\.onContinue|Link\(/.test(source) ? 0 : 1);
  const ordered = [...files].sort((a, b) => score(a.source) - score(b.source));
  const selected: { path: string; source: string }[] = [];
  let used = 0;
  for (const file of ordered) {
    const source = file.source.slice(0, Math.max(0, MAX_APP_SOURCE_CHARS - used));
    if (!source) break;
    selected.push({ path: file.path, source });
    used += source.length;
  }
  return selected;
}

/** 図の元ソースの版。ツリーのSHAだけで出せるので、一覧のたびにBlobを取り直さない */
export function iosPreviewSourceHash(tree: IosSourceEntry[], path: string): string {
  const parts = siblingSwiftEntries(tree, path)
    .map((entry) => `${entry.path}:${entry.sha}`)
    .sort();
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

/** DBの一意キー。パスは長くなり得るのでハッシュで持つ */
export function iosPreviewFeatureHash(path: string, name: string): string {
  return createHash("sha256").update(iosFeatureKey(path, name)).digest("hex");
}

const MAX_SOURCE_CHARS = 60_000;

/**
 * AIへ渡すファイルを上限内で選ぶ。ウィジェットのファイルを先頭に、選んだファイルが参照している型を
 * 宣言するファイルを順に足し、余れば残りを足す
 */
export function selectPreviewSources(
  files: { path: string; source: string }[],
  widgetPath: string,
  maxChars = MAX_SOURCE_CHARS,
): { path: string; source: string }[] {
  const declared = (source: string) =>
    [...source.matchAll(/\b(?:struct|class|enum)\s+([A-Z]\w+)/g)].map((match) => match[1]);
  const rest = files.filter((file) => file.path !== widgetPath);
  const ordered = files.filter((file) => file.path === widgetPath);
  for (let i = 0; i < ordered.length; i += 1) {
    const words = new Set(ordered[i].source.match(/\b[A-Z]\w+/g) ?? []);
    for (let j = 0; j < rest.length; j += 1) {
      if (declared(rest[j].source).some((name) => words.has(name))) ordered.push(...rest.splice(j--, 1));
    }
  }

  const selected: { path: string; source: string }[] = [];
  let used = 0;
  for (const file of [...ordered, ...rest]) {
    const source = file.source.slice(0, Math.max(0, maxChars - used));
    if (!source) break;
    selected.push({ path: file.path, source });
    used += source.length;
  }
  return selected;
}

/**
 * 保存済みの図が古いか。一覧の走査結果はキャッシュするため、走査より後に作った図は
 * 走査時点の版と比べられない（新しいほうを古いと誤判定する。#6033）。次の走査で判定する。
 */
export function isIosPreviewStale(
  row: { sourceHash: string; generatedAt: Date },
  scanned: { sourceHash: string | undefined; startedAt: number },
): boolean {
  return row.generatedAt.getTime() < scanned.startedAt && row.sourceHash !== scanned.sourceHash;
}
