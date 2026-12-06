import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { parseIosWidgetPreview, type StoredIosWidgetPreview } from "@/lib/ios-extension-layout";
import {
  fetchRepositoryTree,
  fetchSources,
  iosPreviewFeatureHash,
  iosPreviewSourceHash,
  isIosPreviewStale,
} from "@/lib/ios-extension-sources";
import {
  IOS_WIDGET_SNAPSHOT_SCRIPT_PATH,
  loadIosWidgetSnapshotRuns,
  loadIosWidgetSnapshots,
} from "@/lib/ios-widget-snapshot-jobs";
import type { IosWidgetSnapshotRun, StoredIosWidgetSnapshots } from "@/lib/ios-widget-snapshots";
import {
  detectExtensions,
  groupIosExtensionFeatures,
  IOS_EXTENSION_REPOSITORY_NAMES,
  isExtensionCandidatePath,
  type IosExtension,
} from "@/lib/ios-extensions";

/**
 * iOS拡張（ウィジェット等）の一覧（#3708）。対象は`IOS_EXTENSION_REPOSITORY_NAMES`の固定リストだけ。
 * リポジトリのデフォルトブランチのツリーから拡張らしいSwiftファイルを選び、宣言から種類を推定する。
 * 結果は5分キャッシュする（`?refresh=1`で取り直す）。件数だけが要る呼び出し（`?summary=1`。
 * アプリを開くたびに呼ぶ。#6015）は1時間までキャッシュを使う。
 * 保存済みの中身の図（#6014）とMacで実際に描画した画像（#6025）はキャッシュせず毎回DBから足す。
 */
const CACHE_TTL_MS = 5 * 60_000;
const SUMMARY_CACHE_TTL_MS = 60 * 60_000;
const MAX_FILES = 40;

type RepositoryResult = {
  fullName: string;
  htmlUrl: string;
  extensions: IosExtension[];
  scannedFiles: number;
  /** ツリーが大きすぎる・候補が多すぎて、走査を打ち切ったか */
  truncated: boolean;
  error: string | null;
  /** 読めなかったSwiftファイルがあり、検出が欠けているか */
  incomplete: boolean;
  /** 機能ごとの図の元ソースの版（キーは`iosFeatureKey`） */
  sourceHashes: Record<string, string>;
  /** 走査を始めた時刻。これより後に作った図は`sourceHashes`と比べない */
  scanStartedAt: number;
  /** 実描画の書き出しスクリプト（`ios/scripts/render-widget-snapshots.sh`）を持つか（#6025） */
  snapshotSupported: boolean;
};

/** Blobの中身はSHAが同じなら変わらないため、前回の走査で読んだぶんは取り直さない（#6015） */
const blobCache = new Map<string, Map<string, string>>();

const cache = new Map<string, { at: number; value: RepositoryResult }>();

export function GET(request: NextRequest) {
  return withGithubApiFeature("ios_extensions", () => handleGET(request));
}

async function scanRepository(
  token: string,
  fullName: string,
  defaultBranch: string,
): Promise<
  Pick<RepositoryResult, "extensions" | "scannedFiles" | "truncated" | "error" | "incomplete" | "sourceHashes" | "snapshotSupported">
> {
  const tree = await fetchRepositoryTree(token, fullName, defaultBranch);
  if (!tree) {
    return {
      extensions: [],
      scannedFiles: 0,
      truncated: false,
      incomplete: true,
      error: "ツリーを取得できませんでした",
      sourceHashes: {},
      snapshotSupported: false,
    };
  }

  const candidates = tree.tree.filter((entry) => entry.type === "blob" && isExtensionCandidatePath(entry.path));
  const selected = candidates.slice(0, MAX_FILES);
  // 今回の候補だけを残して作り直す（消えたファイルの中身を持ち続けない）
  const sources = new Map<string, string>();
  const files = await fetchSources(token, fullName, selected, { previous: blobCache.get(fullName), next: sources });
  blobCache.set(fullName, sources);
  const extensions = detectExtensions(files);

  return {
    extensions,
    scannedFiles: selected.length,
    truncated: Boolean(tree.truncated) || candidates.length > MAX_FILES,
    incomplete: files.length < selected.length,
    error: null,
    sourceHashes: Object.fromEntries(
      groupIosExtensionFeatures(extensions).map((feature) => [feature.key, iosPreviewSourceHash(tree.tree, feature.path)]),
    ),
    snapshotSupported: tree.tree.some((entry) => entry.type === "blob" && entry.path === IOS_WIDGET_SNAPSHOT_SCRIPT_PATH),
  };
}

/** 保存済みの図を機能のキーで引けるようにする。読めなくても一覧は出す */
async function loadPreviews(
  repositoryId: string,
  result: RepositoryResult,
): Promise<Record<string, StoredIosWidgetPreview>> {
  const rows = await db.iosWidgetPreview.findMany({ where: { repositoryId } }).catch((error) => {
    console.error(`[GET /api/repositories/ios-extensions] preview ${result.fullName}:`, error);
    return [];
  });
  const byHash = new Map(rows.map((row) => [row.featureHash, row]));
  const previews: Record<string, StoredIosWidgetPreview> = {};
  for (const feature of groupIosExtensionFeatures(result.extensions)) {
    const row = byHash.get(iosPreviewFeatureHash(feature.path, feature.name));
    const preview = row ? parseIosWidgetPreview(row.preview) : null;
    if (!row || !preview) continue;
    previews[feature.key] = {
      preview,
      generatedAt: row.generatedAt.toISOString(),
      stale: isIosPreviewStale(row, { sourceHash: result.sourceHashes[feature.key], startedAt: result.scanStartedAt }),
    };
  }
  return previews;
}

/** Macで実際に描画した画像（#6025）。読めなくても一覧は出す */
async function loadSnapshots(repositoryId: string, result: RepositoryResult): Promise<Record<string, StoredIosWidgetSnapshots>> {
  return loadIosWidgetSnapshots(repositoryId, groupIosExtensionFeatures(result.extensions), {
    sourceHashes: result.sourceHashes,
    startedAt: result.scanStartedAt,
  }).catch((error) => {
    console.error(`[GET /api/repositories/ios-extensions] snapshot ${result.fullName}:`, error);
    return {};
  });
}

async function handleGET(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const refresh = request.nextUrl.searchParams.get("refresh") === "1";
  const ttl = request.nextUrl.searchParams.get("summary") === "1" ? SUMMARY_CACHE_TTL_MS : CACHE_TTL_MS;

  const repositories = await db.repository.findMany({
    where: {
      fullName: { in: [...IOS_EXTENSION_REPOSITORY_NAMES] },
      archived: false,
      installation: { userInstallations: { some: { userId } } },
    },
    include: { installation: true },
    orderBy: { fullName: "asc" },
  });

  // リネーム前後の名前（kurashio／myroom）が同じリポジトリを指すことがあるため、GitHub上のidで重複を除く
  const unique = [...new Map(repositories.map((repository) => [repository.githubRepositoryId, repository])).values()];

  const results = await Promise.all(
    unique.map(async (repository): Promise<RepositoryResult> => {
      const cached = cache.get(repository.fullName);
      if (!refresh && cached && Date.now() - cached.at < ttl) return cached.value;

      let value: RepositoryResult;
      const scanStartedAt = Date.now();
      try {
        const token = await getInstallationToken(repository.installation.installationId);
        const scanned = await scanRepository(token, repository.fullName, repository.defaultBranch);
        value = { fullName: repository.fullName, htmlUrl: repository.htmlUrl, scanStartedAt, ...scanned };
      } catch (error) {
        console.error(`[GET /api/repositories/ios-extensions] ${repository.fullName}:`, error);
        value = {
          fullName: repository.fullName,
          htmlUrl: repository.htmlUrl,
          extensions: [],
          scannedFiles: 0,
          truncated: false,
          incomplete: true,
          error: "拡張を取得できませんでした",
          sourceHashes: {},
          scanStartedAt,
          snapshotSupported: false,
        };
      }
      // 失敗・欠けは保持しない（次の表示で取り直す）
      if (value.error === null && !value.incomplete) cache.set(repository.fullName, { at: Date.now(), value });
      else cache.delete(repository.fullName);
      return value;
    }),
  );

  const runs = await loadIosWidgetSnapshotRuns(results.map((scan) => scan.fullName)).catch((error) => {
    console.error("[GET /api/repositories/ios-extensions] snapshot runs:", error);
    return {} as Record<string, IosWidgetSnapshotRun>;
  });
  const withPreviews = await Promise.all(
    results.map(async (scan, index) => {
      const [previews, snapshots] = await Promise.all([
        loadPreviews(unique[index].id, scan),
        loadSnapshots(unique[index].id, scan),
      ]);
      // 図の判定にだけ使う値は応答へ出さない
      const { sourceHashes: _hashes, scanStartedAt: _startedAt, ...result } = scan;
      return { ...result, previews, snapshots, snapshotRun: runs[scan.fullName] ?? null };
    }),
  );

  return NextResponse.json({ repositories: withPreviews });
}
