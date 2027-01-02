/**
 * 公開後の確認チェックリスト（#6815）のDB・自動確認・Issue起案処理。
 *
 * - `done`の公開とその引き継ぎ元（`originPublicationId`の連鎖）に記録された項目を1リリースに集約する。
 * - 本番反映完了後、1リリース1回だけ読み取り専用の`RELEASE_FIX`（`mode: "verify_post_release"`）を起動し、
 *   項目ごとに根拠付きの結果を受け取る（`passed`＝自動確認済み、`failed`＝Issue自動起案、`unconfirmed`＝作業待ち）。
 */
import type { Publication, PublicationCheckItem, PublicationFix } from "@prisma/client";

import { db } from "@/lib/db";
import { requestReleaseFixJob } from "@/lib/dispatch/release-fix-jobs";
import { getInstallationToken } from "@/lib/github/app-auth";
import { fetchDeployRunsForSha, hasVersionVerification } from "@/lib/github/deploy-run-observation";
import { createIssue, findIssueByBodyMarker, type CreateIssueInput } from "@/lib/github/issues-api";
import {
  buildCheckItemIssueDraft,
  collectPublicationChainIds,
  normalizePostReleaseCheckResults,
  summarizeCheckItems,
  type CheckItemCheckedBy,
  type CheckItemSource,
  type CheckItemStatus,
  type PostReleaseCheckDraft,
  type PostReleaseCheckItemView,
  type PostReleaseChecklistSummary,
} from "@/lib/publish-flow/post-release-check";
import type { ReleaseFixReport } from "@/lib/publish-flow/fix-report";

/** 読み取り専用エージェントのモード名（`RELEASE_FIX`を流用し、poller更新を不要にする） */
export const POST_RELEASE_VERIFY_MODE = "verify_post_release";
/** 公開後の自動確認1回ぶんの費用上限（USD）。修正の費用枠とは別で1リリース1回まで */
export const POST_RELEASE_CHECK_BUDGET_USD = 3;
/** 完了からこの時間を過ぎた公開は自動確認を起動しない */
const AUTO_CHECK_WINDOW_MS = 24 * 60 * 60 * 1000;

type Context = { owner: string; repo: string; token: string };

// routeと巡回でモジュールが別々に読み込まれても共有できるようglobalThisに置く。
// 本番は1プロセス（deploy/ecosystem.config.jsの`instances: 1`）なので、プロセス内の直列化で足りる
const lockStore = globalThis as unknown as { __checkItemIssueLocks?: Map<string, Promise<unknown>> };

/** 同じ確認項目への起案（手動・自動確認）を1件ずつ実行する（#6911） */
export async function withCheckItemIssueLock<T>(itemId: string, task: () => Promise<T>): Promise<T> {
  const locks = (lockStore.__checkItemIssueLocks ??= new Map<string, Promise<unknown>>());
  const previous = locks.get(itemId) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  locks.set(itemId, current);
  try {
    return await current;
  } finally {
    if (locks.get(itemId) === current) locks.delete(itemId);
  }
}

/**
 * 確認項目のIssueを起案する。作成後の保存に失敗した回のIssueが残っていれば、
 * 本文の印で見つけて再利用する（#6911）。`withCheckItemIssueLock`の中で呼ぶ
 */
export async function createCheckItemIssueOnce(
  ctx: Context,
  itemId: string,
  input: CreateIssueInput & { body: string },
) {
  const marker = `<!-- issue-deck:post-release-check-item:${itemId} -->`;
  const existing = await findIssueByBodyMarker(ctx.owner, ctx.repo, ctx.token, marker);
  if (existing) return existing;
  return createIssue(ctx.owner, ctx.repo, ctx.token, { ...input, body: `${input.body}\n${marker}` });
}

function toItemView(row: PublicationCheckItem): PostReleaseCheckItemView {
  return {
    id: row.id,
    publicationId: row.publicationId,
    itemKey: row.itemKey,
    source: row.source as CheckItemSource,
    title: row.title,
    detail: row.detail,
    status: row.status as CheckItemStatus,
    checkedBy: (row.checkedBy as CheckItemCheckedBy | null) ?? null,
    evidence: row.evidence,
    autoCheckNote: row.autoCheckNote,
    autoCheckedAt: row.autoCheckedAt?.toISOString() ?? null,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    linkedIssueNumber: row.linkedIssueNumber,
    linkedIssueUrl: row.linkedIssueUrl,
  };
}

/**
 * `review_failed`の`defer`回答で記録した未確認項目を保存する。
 * 同じ公開でも候補（`candidateKey = baseSha:headSha`）が変わって再回答した場合は、
 * 古い候補の`review_unverified`項目を削除して置き換える。
 */
export async function replaceReviewUnverifiedItems(
  publicationId: string,
  candidateKey: string | null,
  drafts: readonly PostReleaseCheckDraft[],
): Promise<number> {
  if (drafts.length === 0) return 0;
  await db.$transaction(async (tx) => {
    await tx.publicationCheckItem.deleteMany({
      where: {
        publicationId,
        source: "review_unverified",
        ...(candidateKey === null
          ? { candidateKey: { not: null } }
          : { OR: [{ candidateKey: null }, { candidateKey: { not: candidateKey } }] }),
      },
    });
    for (const draft of drafts) {
      await tx.publicationCheckItem.upsert({
        where: { publicationId_itemKey: { publicationId, itemKey: draft.itemKey } },
        create: {
          publicationId,
          itemKey: draft.itemKey,
          source: draft.source,
          candidateKey: draft.candidateKey,
          title: draft.title.slice(0, 250),
          detail: draft.detail.slice(0, 4000),
          status: "pending",
        },
        update: {
          candidateKey: draft.candidateKey,
          title: draft.title.slice(0, 250),
          detail: draft.detail.slice(0, 4000),
        },
      });
    }
  });
  return drafts.length;
}

/** 明示された確認項目（`kind === "check"`）を重複なく追記する */
export async function recordPostReleaseCheckItems(
  publicationId: string,
  drafts: readonly PostReleaseCheckDraft[],
): Promise<number> {
  if (drafts.length === 0) return 0;
  for (const draft of drafts) {
    await db.publicationCheckItem.upsert({
      where: { publicationId_itemKey: { publicationId, itemKey: draft.itemKey } },
      create: {
        publicationId,
        itemKey: draft.itemKey,
        source: draft.source,
        candidateKey: null,
        title: draft.title.slice(0, 250),
        detail: draft.detail.slice(0, 4000),
        status: "pending",
      },
      update: {},
    });
  }
  return drafts.length;
}

/** 指定した公開の`originPublicationId`連鎖をDBからすべて集める */
async function loadPublicationChainIds(publication: Pick<Publication, "id" | "originPublicationId">): Promise<string[]> {
  const originById = new Map<string, string | null>([[publication.id, publication.originPublicationId]]);
  let cursor = publication.originPublicationId;
  while (cursor && !originById.has(cursor)) {
    const row = await db.publication.findUnique({
      where: { id: cursor },
      select: { id: true, originPublicationId: true },
    });
    if (!row) {
      originById.set(cursor, null);
      break;
    }
    originById.set(row.id, row.originPublicationId);
    cursor = row.originPublicationId;
  }
  return collectPublicationChainIds(publication.id, originById);
}

/**
 * 完了した公開（`done`）のチェックリスト一覧を集約する。
 * 引き継ぎ元の公開（`cancelled`等）に記録された項目も、完了した公開のチェックリストへまとめる。
 * 未公開・中止されたままの公開はここには含めない。
 */
export async function loadPostReleaseChecklists(options: {
  repositoryFullNames: readonly string[];
  onlyPending?: boolean;
}): Promise<PostReleaseChecklistSummary[]> {
  if (options.repositoryFullNames.length === 0) return [];
  const allItems = await db.publicationCheckItem.findMany({
    where: { publication: { repositoryFullName: { in: [...options.repositoryFullNames] } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (allItems.length === 0) return [];

  const publications = await db.publication.findMany({
    where: { repositoryFullName: { in: [...options.repositoryFullNames] } },
    select: {
      id: true,
      repositoryFullName: true,
      sequence: true,
      branch: true,
      version: true,
      pullRequestNumber: true,
      status: true,
      originPublicationId: true,
      finishedAt: true,
    },
    orderBy: [{ finishedAt: "desc" }, { sequence: "desc" }],
  });
  const originById = new Map(publications.map((p) => [p.id, p.originPublicationId]));
  const itemsByPublication = new Map<string, PublicationCheckItem[]>();
  for (const item of allItems) {
    const list = itemsByPublication.get(item.publicationId) ?? [];
    list.push(item);
    itemsByPublication.set(item.publicationId, list);
  }

  const summaries: PostReleaseChecklistSummary[] = [];
  for (const pub of publications) {
    if (pub.status !== "done") continue;
    const chainIds = collectPublicationChainIds(pub.id, originById);
    const seenKeys = new Set<string>();
    const views: PostReleaseCheckItemView[] = [];
    for (const id of chainIds) {
      for (const row of itemsByPublication.get(id) ?? []) {
        if (seenKeys.has(row.itemKey)) continue;
        seenKeys.add(row.itemKey);
        views.push(toItemView(row));
      }
    }
    if (views.length === 0) continue;
    const counts = summarizeCheckItems(views);
    if (options.onlyPending && counts.pendingCount === 0) continue;
    summaries.push({
      publicationId: pub.id,
      repositoryFullName: pub.repositoryFullName,
      sequence: pub.sequence,
      branch: pub.branch,
      version: pub.version,
      pullRequestNumber: pub.pullRequestNumber,
      finishedAt: pub.finishedAt?.toISOString() ?? null,
      ...counts,
      items: views,
    });
  }
  return summaries;
}

/** 完了した公開1件のチェックリスト項目（引き継ぎ元を含む） */
export async function loadChainCheckItems(publication: Pick<Publication, "id" | "originPublicationId">): Promise<PublicationCheckItem[]> {
  const chainIds = await loadPublicationChainIds(publication);
  const rows = await db.publicationCheckItem.findMany({
    where: { publicationId: { in: chainIds } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const seenKeys = new Set<string>();
  const result: PublicationCheckItem[] = [];
  // 新しい公開（先頭）の項目を優先する
  for (const id of chainIds) {
    for (const row of rows) {
      if (row.publicationId !== id || seenKeys.has(row.itemKey)) continue;
      seenKeys.add(row.itemKey);
      result.push(row);
    }
  }
  return result;
}

/**
 * 読み取り専用エージェントへ渡す、本番デプロイの事前証跡（GitHub APIの読み取り結果のみ）。
 * 取得失敗時も例外にせず、読めなかった事実を文字列で返す。
 */
export async function buildDeployEvidenceSnapshot(publication: Publication): Promise<string> {
  const lines: string[] = [
    `リポジトリ: ${publication.repositoryFullName}`,
    `ブランチ: ${publication.branch}`,
    `版: ${publication.version ? `v${publication.version}` : "未確定"}`,
    `公開PR: ${publication.pullRequestNumber !== null ? `#${publication.pullRequestNumber}` : "なし"}`,
    `mergeSha: ${publication.mergeSha ?? "なし"}`,
    `完了時刻: ${publication.finishedAt?.toISOString() ?? "未完了"}`,
  ];
  const recentEvents = await db.publicationEvent.findMany({
    where: { publicationId: publication.id },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { type: true, message: true, createdAt: true },
  });
  if (recentEvents.length > 0) {
    lines.push("", "直近の公開イベント:");
    for (const event of recentEvents) {
      lines.push(`- [${event.createdAt.toISOString()}] ${event.type}: ${event.message}`);
    }
  }
  if (publication.mergeSha) {
    try {
      const repo = await db.repository.findFirst({
        where: { fullName: publication.repositoryFullName },
        include: { installation: true },
      });
      if (repo) {
        const token = await getInstallationToken(repo.installation.installationId);
        const runs = await fetchDeployRunsForSha(repo.ownerLogin, repo.name, publication.mergeSha, token);
        if (runs.length === 0) {
          lines.push("", "deploy.yml実行: 記録なし");
        } else {
          lines.push("", "deploy.yml実行:");
          for (const run of runs.slice(0, 3)) {
            const versionOk =
              run.status === "completed" && run.conclusion === "success"
                ? await hasVersionVerification(repo.ownerLogin, repo.name, run, token).catch(() => false)
                : false;
            lines.push(
              `- run #${run.id}: status=${run.status} conclusion=${run.conclusion ?? "none"} versionCheck=${versionOk} url=${run.htmlUrl}`,
            );
          }
        }
      }
    } catch (error) {
      lines.push("", `GitHubデプロイ記録の取得に失敗: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return lines.join("\n");
}

/**
 * 本番反映が完了（`done`）した公開のうち、未確認のチェックリスト項目があり、まだ自動確認ジョブを
 * 起こしていないリリースに対して、1リリース1回だけ読み取り専用エージェント（`verify_post_release`）を起動する。
 */
export async function launchPostReleaseChecks({ now = new Date() }: { now?: Date } = {}): Promise<number> {
  const since = new Date(now.getTime() - AUTO_CHECK_WINDOW_MS);
  const donePublications = await db.publication.findMany({
    where: { status: "done", finishedAt: { gte: since } },
    orderBy: { finishedAt: "desc" },
  });
  let launched = 0;
  for (const publication of donePublications) {
    try {
      const existingJob = await db.publicationFix.findFirst({
        where: { publicationId: publication.id, mode: POST_RELEASE_VERIFY_MODE },
        select: { id: true },
      });
      if (existingJob) continue;
      const items = await loadChainCheckItems(publication);
      const pending = items.filter((item) => item.status === "pending" && item.autoCheckedAt === null);
      if (pending.length === 0) continue;

      const lastFix = await db.publicationFix.findFirst({
        where: { publicationId: publication.id },
        orderBy: { sequence: "desc" },
        select: { sequence: true },
      });
      const sequence = (lastFix?.sequence ?? 0) + 1;
      const headSha = publication.mergeSha ?? publication.headSha ?? publication.frozenSha;
      const instruction = [
        "本番反映後の確認チェックリストの各項目を、読み取り専用の調査と添付の本番証跡だけで確認してください。",
        "推測で合格にせず、根拠を確認できた項目のみ passed にしてください。",
        "不具合が確認できた項目は failed、実機操作・外部管理画面・認証付き疎通など確認できない項目は unconfirmed にしてください。",
        "",
        ...pending.map((item) => `- itemKey=${item.itemKey} / ${item.title}: ${item.detail.slice(0, 600)}`),
      ].join("\n");

      const fix = await db.publicationFix.create({
        data: {
          publicationId: publication.id,
          sequence,
          status: "pending",
          userOrdered: false,
          mode: POST_RELEASE_VERIFY_MODE,
          headSha,
          pushBranch: `release-fix/${publication.sequence}-${sequence}`,
          instruction,
          budgetUsd: POST_RELEASE_CHECK_BUDGET_USD,
        },
      });
      const requested = await requestReleaseFixJob({
        repositoryFullName: publication.repositoryFullName,
        fixId: fix.id,
        prNumber: publication.pullRequestNumber ?? 0,
        baseSha: publication.baseSha ?? headSha,
        headSha,
      });
      if (!requested.ok) {
        await db.publicationFix.delete({ where: { id: fix.id } });
        await db.publicationCheckItem.updateMany({
          where: { id: { in: pending.map((i) => i.id) }, status: "pending" },
          data: { autoCheckNote: `自動確認を起動できませんでした（次回巡回で再試行します）: ${requested.message}` },
        });
        continue;
      }
      await db.publicationEvent.create({
        data: {
          publicationId: publication.id,
          type: "post_release_check_started",
          message: `公開後の自動確認（${pending.length}件）を読み取り専用セッションで開始しました`,
        },
      });
      launched += 1;
    } catch (error) {
      console.error("[publish-flow] 公開後の自動確認を起動できませんでした", publication.repositoryFullName, publication.id, error);
    }
  }
  return launched;
}

/**
 * 読み取り専用エージェント（`verify_post_release`）の終了報告を各チェックリスト項目へ反映する。
 * - `passed`（根拠あり）: `status: "passed"`, `checkedBy: "auto"`
 * - `failed`: Issueを自動起案して紐付け、`status: "issue_created"`, `checkedBy: "auto"`
 * - `unconfirmed` / 根拠なし / ジョブ失敗: `status: "pending"`のまま`autoCheckNote`へ理由を記録
 */
export async function applyPostReleaseCheckReport(
  ctx: Context,
  publication: Publication,
  fix: PublicationFix,
  report: ReleaseFixReport | null,
): Promise<void> {
  const now = new Date();
  const items = await loadChainCheckItems(publication);
  const pending = items.filter((item) => item.status === "pending");
  if (pending.length === 0) return;

  if (!report || report.outcome !== "verified" || !report.checkResults) {
    const reason = report?.summary ?? "自動確認セッションが結果を返さずに終了しました。手動で確認してください。";
    await db.publicationCheckItem.updateMany({
      where: { id: { in: pending.map((i) => i.id) }, status: "pending" },
      data: { autoCheckNote: `自動確認を完了できませんでした: ${reason.slice(0, 1500)}`, autoCheckedAt: now },
    });
    await db.publicationEvent.create({
      data: {
        publicationId: publication.id,
        type: "post_release_check_failed",
        message: `公開後の自動確認を完了できませんでした（未確認${pending.length}件は作業待ちに残ります）`,
      },
    });
    return;
  }

  const normalized = normalizePostReleaseCheckResults(
    pending.map((item) => item.itemKey),
    report.checkResults,
  );
  const byKey = new Map(pending.map((item) => [item.itemKey, item]));
  let passedCount = 0;
  let failedCount = 0;
  let unconfirmedCount = 0;

  for (const result of normalized) {
    const item = byKey.get(result.itemKey);
    if (!item) continue;
    if (result.status === "passed") {
      await db.publicationCheckItem.updateMany({
        where: { id: item.id, status: "pending" },
        data: {
          status: "passed",
          checkedBy: "auto",
          evidence: result.evidence,
          autoCheckNote: null,
          autoCheckedAt: now,
          resolvedAt: now,
        },
      });
      passedCount += 1;
      continue;
    }
    if (result.status === "failed") {
      const draft = buildCheckItemIssueDraft({
        repositoryFullName: publication.repositoryFullName,
        version: publication.version,
        branch: publication.branch,
        pullRequestNumber: publication.pullRequestNumber,
        title: item.title,
        detail: item.detail,
        autoCheckNote: item.autoCheckNote,
        evidence: result.evidence,
        autoFailed: true,
      });
      await withCheckItemIssueLock(item.id, async () => {
        // 手動の起案と競合しうるので、排他の中で読み直す
        const latest = await db.publicationCheckItem.findUnique({ where: { id: item.id } });
        if (!latest || latest.linkedIssueNumber !== null || latest.status !== "pending") return;
        const created = await createCheckItemIssueOnce(ctx, item.id, { title: draft.title, body: draft.body });
        await db.publicationCheckItem.updateMany({
          where: { id: item.id, status: "pending" },
          data: {
            status: "issue_created",
            checkedBy: "auto",
            evidence: result.evidence,
            autoCheckedAt: now,
            resolvedAt: now,
            linkedIssueNumber: created.number,
            linkedIssueUrl: `https://github.com/${ctx.owner}/${ctx.repo}/issues/${created.number}`,
          },
        });
      });
      failedCount += 1;
      continue;
    }
    await db.publicationCheckItem.updateMany({
      where: { id: item.id, status: "pending" },
      data: {
        autoCheckNote: result.evidence,
        autoCheckedAt: now,
      },
    });
    unconfirmedCount += 1;
  }

  await db.publicationEvent.create({
    data: {
      publicationId: publication.id,
      type: "post_release_check_done",
      message: `公開後の自動確認を完了しました（自動確認済み ${passedCount}件・Issue起案 ${failedCount}件・未確認 ${unconfirmedCount}件）`,
    },
  });
}

/** 項目IDから、属するリポジトリと`done`の公開情報を解決する（ユーザー権限確認用） */
export async function findCheckItemPublication(itemId: string) {
  const item = await db.publicationCheckItem.findUnique({
    where: { id: itemId },
    include: { publication: true },
  });
  if (!item) return null;
  // 引き継ぎ元（cancelled）の項目でも、完了先の公開（done）の情報をタイトル等に使う
  let targetPublication = item.publication;
  if (targetPublication.status !== "done") {
    const child = await db.publication.findFirst({
      where: { originPublicationId: targetPublication.id, status: "done" },
      orderBy: { finishedAt: "desc" },
    });
    if (child) targetPublication = child;
  }
  return { item, publication: targetPublication };
}
