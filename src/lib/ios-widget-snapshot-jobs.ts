/**
 * iOSウィジェットの実描画（#6025）のジョブとDB操作。サーバー専用。
 *
 * 流れ: 画面の「Macで実際の描画を取り込む」→ `enqueueIosWidgetSnapshot`が`IOS_WIDGET_SNAPSHOT`ジョブを積む
 * （描くコミットはその時点の既定ブランチの先頭に固定して`headSha`へ入れる）→ pollerが取って
 * `scripts/run-ios-widget-snapshot.sh`を起こす → ランナーが対象リポジトリの`ios/scripts/render-widget-snapshots.sh`
 * を実行し、画像を`POST /api/dispatch/ios-widget-snapshots`へ送る（`saveIosWidgetSnapshotUpload`）→
 * ランナーが`succeeded`を報告する。
 */
import { db } from "@/lib/db";
import { isDispatchHostOnline, sortDispatchHostsByPriority } from "@/lib/dispatch/dispatch-job";
import { notifyDispatchHostWake } from "@/lib/dispatch/wake-notify";
import { getInstallationToken } from "@/lib/github/app-auth";
import {
  fetchBranchHeadSha,
  fetchRepositoryTree,
  iosPreviewFeatureHash,
  iosPreviewSourceHash,
  isIosPreviewStale,
} from "@/lib/ios-extension-sources";
import type { IosExtensionFeature } from "@/lib/ios-extensions";
import {
  buildIosWidgetSnapshotActiveKey,
  IOS_WIDGET_SNAPSHOT_ISSUE_NUMBER,
  IOS_WIDGET_SNAPSHOT_MAX_BYTES,
  parseIosWidgetSnapshotManifest,
  readPngSize,
  type IosWidgetSnapshotRun,
  type StoredIosWidgetSnapshots,
} from "@/lib/ios-widget-snapshots";
import { isUniqueConstraintError } from "@/lib/prisma-error";

/** 各アプリが置く書き出しスクリプト。一覧の走査でこれがあるリポジトリだけボタンを出す */
export const IOS_WIDGET_SNAPSHOT_SCRIPT_PATH = "ios/scripts/render-widget-snapshots.sh";

type SnapshotRepository = { id: string; fullName: string; defaultBranch: string; installation: { installationId: number } };

export type EnqueueIosWidgetSnapshotResult =
  | { ok: true; run: IosWidgetSnapshotRun }
  | { ok: false; status: number; error: string; message: string };

/** オンラインで実描画に対応したホストを、手作業と同じ優先順（`DISPATCH_HOST_PRIORITY`）で1台選ぶ */
async function pickSnapshotHost(now: Date): Promise<string | null> {
  const hosts = await db.dispatchHost.findMany();
  const capable = hosts.filter((host) => host.iosWidgetSnapshotCapable === true && isDispatchHostOnline(host.lastSeenAt, now));
  return sortDispatchHostsByPriority(capable)[0]?.name ?? null;
}

export async function enqueueIosWidgetSnapshot(params: {
  repository: SnapshotRepository;
  requestedByUserId: string;
  now?: Date;
}): Promise<EnqueueIosWidgetSnapshotResult> {
  const now = params.now ?? new Date();
  const { repository } = params;
  const host = await pickSnapshotHost(now);
  if (!host) {
    return {
      ok: false,
      status: 409,
      error: "host_unavailable",
      message: "実描画に対応したホスト（DeskMini・Mac mini）がオンラインではありません。常駐プログラムの更新が要るかもしれません",
    };
  }

  const token = await getInstallationToken(repository.installation.installationId);
  const sha = await fetchBranchHeadSha(token, repository.fullName, repository.defaultBranch);
  if (!sha) {
    return { ok: false, status: 502, error: "commit_unavailable", message: "描画するコミットを取得できませんでした" };
  }

  try {
    await db.dispatchJob.create({
      data: {
        repositoryFullName: repository.fullName,
        issueNumber: IOS_WIDGET_SNAPSHOT_ISSUE_NUMBER,
        targetHost: host,
        kind: "IOS_WIDGET_SNAPSHOT",
        status: "QUEUED",
        activeKey: buildIosWidgetSnapshotActiveKey(repository.fullName),
        headSha: sha,
        requestedByUserId: params.requestedByUserId,
      },
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return { ok: false, status: 409, error: "already_queued", message: "このアプリの描画は実行中です" };
    }
    throw error;
  }
  notifyDispatchHostWake(host);
  return { ok: true, run: { status: "queued", message: null, finishedAt: null } };
}

export type SaveIosWidgetSnapshotResult =
  | { ok: true; saved: number; skipped: number }
  | { ok: false; status: number; error: string; message?: string };

/**
 * ランナーから届いた画像を保存する。**ジョブを取ったホスト・ジョブに固定したコミットからの送信だけを受け付け**、
 * そのリポジトリの画像を丸ごと置き換える（消えたウィジェットの画像を残さない）
 */
export async function saveIosWidgetSnapshotUpload(params: {
  jobId: string;
  host: string;
  commitSha: string;
  manifest: unknown;
  images: Record<string, unknown>;
}): Promise<SaveIosWidgetSnapshotResult> {
  const job = await db.dispatchJob.findUnique({ where: { id: params.jobId } });
  if (!job || job.kind !== "IOS_WIDGET_SNAPSHOT") return { ok: false, status: 404, error: "not_found" };
  if (job.claimedByHost !== params.host || (job.status !== "CLAIMED" && job.status !== "RUNNING")) {
    return { ok: false, status: 409, error: "job_not_active" };
  }
  if (job.headSha !== params.commitSha) {
    return { ok: false, status: 409, error: "commit_mismatch", message: "ジョブで指定したコミットと違います" };
  }

  const manifest = parseIosWidgetSnapshotManifest(params.manifest);
  if (!manifest.ok) return { ok: false, status: 400, error: "invalid_manifest", message: manifest.error };

  const repository = await db.repository.findFirst({
    where: { fullName: job.repositoryFullName, archived: false },
    include: { installation: true },
  });
  if (!repository) return { ok: false, status: 404, error: "repository_not_found" };
  const token = await getInstallationToken(repository.installation.installationId);
  const tree = await fetchRepositoryTree(token, repository.fullName, params.commitSha);
  if (!tree) return { ok: false, status: 502, error: "tree_unavailable", message: "ツリーを取得できませんでした" };
  const paths = new Set(tree.tree.filter((entry) => entry.type === "blob").map((entry) => entry.path));

  const rows: {
    repositoryId: string;
    featureHash: string;
    surface: string;
    png: Uint8Array<ArrayBuffer>;
    width: number;
    height: number;
    commitSha: string;
    sourceHash: string;
    jobId: string;
  }[] = [];
  let skipped = 0;
  for (const entry of manifest.entries) {
    const encoded = params.images[entry.file];
    const png = typeof encoded === "string" ? Buffer.from(encoded, "base64") : null;
    const size = png ? readPngSize(png) : null;
    // 書き出したファイルがツリーに無い（パスの書き間違い）・PNGでない・大きすぎるものは保存しない
    if (!png || !size || png.length > IOS_WIDGET_SNAPSHOT_MAX_BYTES || !paths.has(entry.path)) {
      skipped += 1;
      continue;
    }
    rows.push({
      repositoryId: repository.id,
      featureHash: iosPreviewFeatureHash(entry.path, entry.widget),
      surface: entry.surface,
      png: new Uint8Array(png),
      width: size.width,
      height: size.height,
      commitSha: params.commitSha,
      sourceHash: iosPreviewSourceHash(tree.tree, entry.path),
      jobId: job.id,
    });
  }
  if (rows.length === 0) {
    return { ok: false, status: 400, error: "no_images", message: "保存できる画像がありませんでした" };
  }

  await db.$transaction([
    db.iosWidgetSnapshot.deleteMany({ where: { repositoryId: repository.id } }),
    db.iosWidgetSnapshot.createMany({ data: rows }),
  ]);
  return { ok: true, saved: rows.length, skipped };
}

/** 一覧に載せる実描画。画像の本体は読まず、配信URLだけを返す */
export async function loadIosWidgetSnapshots(
  repositoryId: string,
  features: IosExtensionFeature[],
  scan: { sourceHashes: Record<string, string>; startedAt: number },
): Promise<Record<string, StoredIosWidgetSnapshots>> {
  const rows = await db.iosWidgetSnapshot.findMany({
    where: { repositoryId },
    select: { id: true, featureHash: true, surface: true, width: true, height: true, commitSha: true, sourceHash: true, capturedAt: true },
  });
  const result: Record<string, StoredIosWidgetSnapshots> = {};
  for (const feature of features) {
    const hash = iosPreviewFeatureHash(feature.path, feature.name);
    const own = rows.filter((row) => row.featureHash === hash);
    if (own.length === 0) continue;
    const first = own[0];
    result[feature.key] = {
      images: Object.fromEntries(
        own.map((row) => [
          row.surface,
          { url: `/api/repositories/ios-extensions/snapshots/${row.id}`, width: row.width, height: row.height },
        ]),
      ),
      commitSha: first.commitSha,
      capturedAt: first.capturedAt.toISOString(),
      stale: isIosPreviewStale(
        { sourceHash: first.sourceHash, generatedAt: first.capturedAt },
        { sourceHash: scan.sourceHashes[feature.key], startedAt: scan.startedAt },
      ),
    };
  }
  return result;
}

const RUN_STATUS = {
  QUEUED: "queued",
  CLAIMED: "running",
  RUNNING: "running",
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  SKIPPED: "failed",
  TIMEOUT: "failed",
  CANCELED: "failed",
} as const;

/** リポジトリごとの直近の書き出し。ジョブの行をそのまま読む（状態の保存先を増やさない） */
export async function loadIosWidgetSnapshotRuns(fullNames: string[]): Promise<Record<string, IosWidgetSnapshotRun>> {
  if (fullNames.length === 0) return {};
  const jobs = await db.dispatchJob.findMany({
    where: { kind: "IOS_WIDGET_SNAPSHOT", repositoryFullName: { in: fullNames } },
    orderBy: { createdAt: "desc" },
    // リポジトリごとに最新の1件
    distinct: ["repositoryFullName"],
    select: { repositoryFullName: true, status: true, message: true, finishedAt: true },
  });
  const runs: Record<string, IosWidgetSnapshotRun> = {};
  for (const job of jobs) {
    if (runs[job.repositoryFullName]) continue;
    runs[job.repositoryFullName] = {
      status: RUN_STATUS[job.status],
      message: job.status === "TIMEOUT" ? "実行先へ届きませんでした（ホストがオフラインか、常駐プログラムが未更新です）" : job.message,
      finishedAt: job.finishedAt?.toISOString() ?? null,
    };
  }
  return runs;
}
