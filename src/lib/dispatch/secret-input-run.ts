/**
 * 秘密値の入力の依頼（#6452）のDB操作とGitHubへの書き込み。サーバー専用。
 *
 * **値の寿命はここが持つ。** 平文は`submitSecretInput`で受け取った直後に暗号化し、DeskMiniが
 * `takeSecretValue`で受け取った時点・失敗・期限切れ・取り消しのどれでも列を空にする。
 * ログ・例外・コメント・戻り値（`takeSecretValue`を除く）には出さない。
 */
import type { SecretInputRequest } from "@prisma/client";

import { decryptSecret, encryptSecret } from "@/lib/crypto/secret-cipher";
import { db } from "@/lib/db";
import { addCheckUserWithReason } from "@/lib/dispatch/check-user-labels";
import { isDispatchHostOnline, sortDispatchHostsByPriority } from "@/lib/dispatch/dispatch-job";
import { describeInstructionJobFailure } from "@/lib/dispatch/input-stash";
import { resolveInstallationToken } from "@/lib/dispatch/installation-token";
import { enqueueSessionControlJob } from "@/lib/dispatch/jobs";
import {
  buildSecretInputActiveKey,
  describeSecretInputFailure,
  isFinishedJobStatus,
  isOwnSecretItem,
  manifestReferences,
  resolveSecretManifestEntry,
  SECRET_CANCELED_INSTRUCTION,
  SECRET_INPUT_ENTERABLE,
  SECRET_INPUT_OPEN,
  SECRET_MANIFEST_PATH,
  SECRET_REGISTERED_INSTRUCTION,
  SECRET_VALUE_TTL_MS,
  type SecretInputFailureKind,
  type SecretInputRequestView,
  type SecretInputStatus,
} from "@/lib/dispatch/secret-input";
import { resolveFixedInstructionCheckUser } from "@/lib/dispatch/session-escalation";
import { findDispatchSessionForIssue } from "@/lib/dispatch/sessions";
import { notifyDispatchHostWake } from "@/lib/dispatch/wake-notify";
import { createComment } from "@/lib/github/issues-api";
import { fetchFileTextAtRef } from "@/lib/github/release-api";
import { fetchBranchHeadSha } from "@/lib/ios-extension-sources";
import { parseRepositoryFullName } from "@/lib/local-session";

const AGENT_MARKER = "<!-- issue-deck-agent:implementer -->";
/** organizationの共通値の対応表。共有値かどうかの確認で一緒に見る */
const ORG_MANIFEST = { repository: "guchi-apps/issue-deck", path: ".github/org-secrets-manifest.tsv" };
/** 終わった依頼を画面に残す時間 */
const FINISHED_VISIBLE_MS = 60 * 60 * 1000;
/** pollerが報告した失敗を、報告の受け口が依頼へ写し終えるまで巡回が待つ時間 */
const REPORT_SETTLE_GRACE_MS = 60 * 1000;
/** 取り消しのうち、セッションへの連絡が要る行（連絡の要らない取り消しは両方とも空） */
const CANCELED_NEEDS_NOTICE = {
  status: "canceled",
  OR: [{ notifyFailure: { not: null } }, { notifyJobId: { not: null } }],
};

type Target = { repositoryFullName: string; issueNumber: number };
export type SecretInputResult = { ok: true } | { ok: false; status: number; message: string };

function reject(status: number, message: string) {
  return { ok: false as const, status, message };
}

function toView(row: SecretInputRequest): SecretInputRequestView {
  const status = row.status as SecretInputStatus;
  const notify =
    status !== "registered" && status !== "canceled"
      ? "none"
      : row.notifiedAt
        ? "sent"
        : row.notifyFailure
          ? "failed"
          : row.notifyJobId
            ? "sending"
            : "none";
  return {
    id: row.id,
    repositoryFullName: row.repositoryFullName,
    issueNumber: row.issueNumber,
    key: row.key,
    purpose: row.purpose,
    opReference: row.opReference,
    githubName: row.githubName,
    status,
    failureMessage: status === "failed" ? describeSecretInputFailure(row.failureKind) : null,
    canReplace: status === "failed" && (row.failureKind === "exists" || row.replaceExisting),
    notify,
    notifyFailure: notify === "failed" ? row.notifyFailure : null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function postIssueComment(target: Target, text: string): Promise<boolean> {
  const parsed = parseRepositoryFullName(target.repositoryFullName);
  if (!parsed) return false;
  try {
    const token = await resolveInstallationToken(target.repositoryFullName);
    if (!token) return false;
    await createComment(parsed.owner, parsed.repo, target.issueNumber, token, { body: `${text}\n\n${AGENT_MARKER}` });
    return true;
  } catch (error) {
    console.error("[secret-input] Issueコメントを投稿できませんでした", error);
    return false;
  }
}

/** エージェントからの依頼を登録し、Issueへコメントして確認待ちにする */
export async function requestSecretInput(
  params: Target & { key: string; purpose: string; ref: string },
): Promise<{ ok: true; id: string } | { ok: false; status: number; message: string }> {
  const parsed = parseRepositoryFullName(params.repositoryFullName);
  const token = parsed ? await resolveInstallationToken(params.repositoryFullName) : null;
  if (!parsed || !token) return reject(404, "このリポジトリはIssueDeckに連携されていません。");

  // ブランチが後から動いても登録先が変わらないよう、依頼した時点のコミットに固定する
  const commitSha = await fetchBranchHeadSha(token, params.repositoryFullName, params.ref);
  if (!commitSha) return reject(409, `${params.ref} のコミットを取得できませんでした。pushされているか確かめてください。`);
  const manifest = await fetchFileTextAtRef(parsed.owner, parsed.repo, SECRET_MANIFEST_PATH, commitSha, token);
  if (manifest === null) return reject(409, `${params.ref} に ${SECRET_MANIFEST_PATH} がありません。`);
  const resolved = resolveSecretManifestEntry(manifest, params.key);
  if (!resolved.ok) return reject(409, resolved.message);

  const activeKey = buildSecretInputActiveKey(params.repositoryFullName, params.issueNumber, params.key);
  const fields = { purpose: params.purpose, commitSha, ...resolved.entry };
  const existing = await db.secretInputRequest.findUnique({ where: { activeKey } });
  let id: string;
  if (existing) {
    // 依頼し直しは同じ行を更新する。登録の実行中は登録先を動かさない
    const updated = await db.secretInputRequest.updateMany({
      where: { id: existing.id, status: { in: SECRET_INPUT_ENTERABLE } },
      data: { ...fields, status: "waiting", failureKind: null, replaceExisting: false },
    });
    if (updated.count === 0) return reject(409, `${params.key} は登録の実行中です。`);
    id = existing.id;
  } else {
    const created = await db.secretInputRequest.create({
      data: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        key: params.key,
        activeKey,
        ...fields,
      },
    });
    id = created.id;
  }

  // 前の依頼の取り消しを知らせそびれていても、新しい依頼が出たので送り直させない
  await db.secretInputRequest.updateMany({
    where: {
      repositoryFullName: params.repositoryFullName,
      issueNumber: params.issueNumber,
      status: "canceled",
      notifiedAt: null,
    },
    data: { notifyJobId: null, notifyFailure: null },
  });

  await postIssueComment(
    params,
    [
      `秘密値 \`${params.key}\` の入力が必要です。**値はこのIssueやコメントに書かず**、IssueDeckの「設定 ＞ 秘密値」から登録してください（このIssueの画面にある「設定で登録する」からも移れます）。`,
      "",
      `- 用途: ${params.purpose}`,
      `- 登録先: 1Password \`${resolved.entry.opReference}\` ／ GitHubのsecret \`${resolved.entry.githubName}\``,
    ].join("\n"),
  );
  try {
    await addCheckUserWithReason(parsed.owner, parsed.repo, params.issueNumber, token, "input");
  } catch (error) {
    console.error("[secret-input] 確認待ちを記録できませんでした", error);
  }
  return { ok: true, id };
}

/**
 * 既存の値を置き換えてよいか。**他のアプリと共有している値は、ここからは置き換えない。**
 * 参照の有無を確かめられなかったときも断る。
 */
async function checkReplaceable(row: SecretInputRequest): Promise<SecretInputResult> {
  if (!isOwnSecretItem(row.opReference, row.repositoryFullName)) {
    return reject(409, "1Passwordの登録先がこのアプリ専用の項目ではないため、ここからは置き換えられません。");
  }
  try {
    const { getInstallationToken } = await import("@/lib/github/app-auth");
    const repositories = await db.repository.findMany({
      where: { archived: false },
      select: { fullName: true, defaultBranch: true, installation: { select: { installationId: true } } },
    });
    const files = repositories
      .filter((repository) => repository.fullName !== row.repositoryFullName)
      .flatMap((repository) =>
        [...new Set([repository.defaultBranch, "develop"])].map((ref) => ({ repository, path: SECRET_MANIFEST_PATH, ref })),
      );
    const orgRepository = repositories.find((repository) => repository.fullName === ORG_MANIFEST.repository);
    if (orgRepository) {
      files.push({ repository: orgRepository, path: ORG_MANIFEST.path, ref: orgRepository.defaultBranch });
    }
    const users = await Promise.all(
      files.map(async ({ repository, path, ref }) => {
        const [owner, repo] = repository.fullName.split("/");
        const token = await getInstallationToken(repository.installation.installationId);
        const text = await fetchFileTextAtRef(owner, repo, path, ref, token);
        return text !== null && manifestReferences(text, row.opReference);
      }),
    );
    if (users.some(Boolean)) {
      return reject(409, "他のアプリも使っている値のため、ここからは置き換えられません。");
    }
    return { ok: true };
  } catch (error) {
    console.error("[secret-input] 共有値かどうかを確認できませんでした", error);
    return reject(502, "他のアプリが使っている値かどうかを確認できなかったため、置き換えを中止しました。");
  }
}

/** 画面で入力された値を受け取り、DeskMiniへの登録ジョブを積む。`value`は検証済みの平文 */
export async function submitSecretInput(params: {
  id: string;
  userId: string;
  value: string;
  replace: boolean;
  now?: Date;
}): Promise<SecretInputResult> {
  const now = params.now ?? new Date();
  const row = await db.secretInputRequest.findUnique({ where: { id: params.id } });
  if (!row) return reject(404, "依頼が見つかりません。");
  const status = row.status as SecretInputStatus;
  if (!SECRET_INPUT_ENTERABLE.includes(status)) return reject(409, "この依頼は、いま入力を受け付けていません。");
  if (params.replace) {
    if (!toView(row).canReplace) return reject(409, "置き換えは、既に値があって止まったときだけ選べます。");
    const replaceable = await checkReplaceable(row);
    if (!replaceable.ok) return replaceable;
  }

  const hosts = await db.dispatchHost.findMany();
  const host = sortDispatchHostsByPriority(
    hosts.filter((candidate) => candidate.secretProvisionCapable === true && isDispatchHostOnline(candidate.lastSeenAt, now)),
  )[0]?.name;
  if (!host) {
    return reject(409, "秘密値を登録できるホスト（DeskMini）がオンラインではありません。常駐プログラムの更新が要るかもしれません。");
  }

  const encryptedValue = encryptSecret(params.value);
  // ジョブと値は同時に確定させる。ジョブだけ先に見えると、値の無いままDeskMiniが取りに来る
  const accepted = await db.$transaction(async (tx) => {
    const claimed = await tx.secretInputRequest.updateMany({
      // 読んだ後に依頼し直されて登録先が変わっていたら受け付けない（人が見た登録先と違うため）
      where: { id: row.id, status: row.status, commitSha: row.commitSha, updatedAt: row.updatedAt },
      data: {
        status: "submitted",
        failureKind: null,
        replaceExisting: params.replace,
        encryptedValue,
        valueExpiresAt: new Date(now.getTime() + SECRET_VALUE_TTL_MS),
        submittedByUserId: params.userId,
      },
    });
    if (claimed.count === 0) return false;
    const job = await tx.dispatchJob.create({
      data: {
        repositoryFullName: row.repositoryFullName,
        issueNumber: row.issueNumber,
        targetHost: host,
        kind: "SECRET_PROVISION",
        status: "QUEUED",
        activeKey: `secret_provision:${row.id}`,
        requestedByUserId: params.userId,
      },
    });
    await tx.secretInputRequest.update({ where: { id: row.id }, data: { jobId: job.id } });
    return true;
  });
  if (!accepted) return reject(409, "依頼の内容が変わりました。登録先を確かめて、もう一度入力してください。");
  notifyDispatchHostWake(host);
  return { ok: true };
}

export type SecretHandover = {
  repository: string;
  key: string;
  commitSha: string;
  replace: boolean;
  value: string;
};

/**
 * DeskMiniへ値を渡す。**1回だけ**で、渡すのと同時に暗号文を消す。
 * ジョブを取ったホストで、期限内のときに限る。
 */
export async function takeSecretValue(params: { jobId: string; host: string; now?: Date }): Promise<SecretHandover | null> {
  const now = params.now ?? new Date();
  const job = await db.dispatchJob.findUnique({ where: { id: params.jobId } });
  if (!job || job.kind !== "SECRET_PROVISION" || job.claimedByHost !== params.host) return null;
  if (job.status !== "CLAIMED" && job.status !== "RUNNING") return null;
  const row = await db.secretInputRequest.findUnique({ where: { jobId: job.id } });
  if (!row || row.status !== "submitted" || !row.encryptedValue) return null;
  if (!row.valueExpiresAt || row.valueExpiresAt <= now) return null;
  const taken = await db.secretInputRequest.updateMany({
    where: { id: row.id, jobId: job.id, status: "submitted", encryptedValue: { not: null } },
    data: { encryptedValue: null, valueExpiresAt: null },
  });
  if (taken.count === 0) return null;
  return {
    repository: row.repositoryFullName,
    key: row.key,
    commitSha: row.commitSha,
    replace: row.replaceExisting,
    value: decryptSecret(row.encryptedValue),
  };
}

const CLEARED_VALUE = { encryptedValue: null, valueExpiresAt: null };

/** 登録のジョブの結末を依頼へ写す。何度呼んでも1回しか効かない */
export async function settleSecretProvision(params: {
  jobId: string;
  succeeded: boolean;
  failure: SecretInputFailureKind;
  now?: Date;
}): Promise<void> {
  const now = params.now ?? new Date();
  const row = await db.secretInputRequest.findUnique({ where: { jobId: params.jobId } });
  if (!row) return;
  const settled = await db.secretInputRequest.updateMany({
    where: { id: row.id, jobId: params.jobId, status: "submitted" },
    data: params.succeeded
      ? { status: "registered", registeredAt: now, activeKey: null, failureKind: null, ...CLEARED_VALUE }
      : { status: "failed", failureKind: params.failure, ...CLEARED_VALUE },
  });
  if (settled.count === 0 || !params.succeeded) return;

  await postIssueComment(
    row,
    `秘密値 \`${row.key}\` を登録しました（1Passwordへの登録とGitHubのsecret \`${row.githubName}\` への同期まで。本番へは次のデプロイで反映されます）。`,
  );
  await notifySecretRegistered(row, row.submittedByUserId);
}

/**
 * 登録が終わった（依頼がすべて取り消された）ことを、固定の1行でセッションへ知らせる。
 * **同じIssueに未登録の依頼が残っていれば送らない。**
 * 見送り・失敗は`notifyFailure`に残り、画面の「もう一度知らせる」で送り直せる。
 */
export async function notifySecretRegistered(target: Target, userId: string | null): Promise<SecretInputResult> {
  const issue = { repositoryFullName: target.repositoryFullName, issueNumber: target.issueNumber };
  const open = await db.secretInputRequest.count({ where: { ...issue, status: { in: SECRET_INPUT_OPEN } } });
  if (open > 0) return reject(409, "未登録の依頼が残っています。すべて登録すると知らせます。");
  const pending = { ...issue, notifiedAt: null, OR: [{ status: "registered" }, CANCELED_NEEDS_NOTICE] };
  // 連絡済みの後に古い画面から送り直されても、知らせる行が無ければ何も送らない
  if ((await db.secretInputRequest.count({ where: pending })) === 0) return { ok: true };
  const registered = await db.secretInputRequest.count({ where: { ...issue, status: "registered", notifiedAt: null } });

  const session = await findDispatchSessionForIssue(issue);
  const result =
    session && session.state === "ALIVE"
      ? await enqueueSessionControlJob({
          ...issue,
          hostName: session.host,
          kind: "INSTRUCTION",
          instruction: registered > 0 ? SECRET_REGISTERED_INSTRUCTION : SECRET_CANCELED_INSTRUCTION,
          // **`recovery`は立てない。** 立てると作業中のセッションにも送る扱いになる。
          // 確認待ちは、この送信が届いたことを`settleSecretNotify`で確かめてから外す
          recovery: false,
          requestedByUserId: userId,
        })
      : {
          ok: false as const,
          message: "実装セッションが動いていません。「セッションを復旧」で呼び戻してから、もう一度知らせてください。",
        };
  if (!result.ok) {
    // 同時に終わった別の依頼が先に送っていれば、その結果を待つ（失敗で上書きしない）
    await db.secretInputRequest.updateMany({
      where: { AND: [pending, { notifyJobId: null }] },
      data: { notifyFailure: result.message.slice(0, 500) },
    });
    return reject(409, result.message);
  }
  await db.secretInputRequest.updateMany({
    where: pending,
    data: { notifyJobId: result.job.id, notifyFailure: null },
  });
  return { ok: true };
}

/** 固定の1行の送信結果を写す。**届いたと確かめたときだけ**確認待ちを外す */
export async function settleSecretNotify(params: {
  jobId: string;
  status: "SUCCEEDED" | "FAILED" | "TIMEOUT" | "CANCELED" | "SKIPPED";
  message: string | null;
  now?: Date;
}): Promise<void> {
  const row = await db.secretInputRequest.findFirst({ where: { notifyJobId: params.jobId, notifiedAt: null } });
  if (!row) return;
  const where = { notifyJobId: params.jobId, notifiedAt: null };
  if (params.status !== "SUCCEEDED") {
    const reason = describeInstructionJobFailure(params.status, params.message).replace("再開の指示", "セッションへの連絡");
    // `notifyJobId`を外すと、画面の「もう一度知らせる」で送り直せる
    await db.secretInputRequest.updateMany({ where, data: { notifyJobId: null, notifyFailure: reason.slice(0, 500) } });
    return;
  }
  const sent = await db.secretInputRequest.updateMany({
    where,
    data: { notifiedAt: params.now ?? new Date(), notifyFailure: null },
  });
  if (sent.count === 0) return;
  // 送っている間に次の依頼が来ていれば、確認待ちはその依頼のものなので外さない
  const open = await db.secretInputRequest.count({
    where: {
      repositoryFullName: row.repositoryFullName,
      issueNumber: row.issueNumber,
      status: { in: SECRET_INPUT_OPEN },
    },
  });
  if (open === 0) {
    await resolveFixedInstructionCheckUser({
      repositoryFullName: row.repositoryFullName,
      issueNumber: row.issueNumber,
    });
  }
}

/** 依頼を取り消す（登録の実行中は取り消せない）。残りが無くなれば、ここでセッションへ知らせる */
export async function cancelSecretInput(id: string, userId: string): Promise<SecretInputResult> {
  const row = await db.secretInputRequest.findUnique({ where: { id } });
  if (!row) return reject(404, "依頼が見つかりません。");
  const canceled = await db.secretInputRequest.updateMany({
    where: { id, status: { in: SECRET_INPUT_ENTERABLE } },
    data: { status: "canceled", activeKey: null, notifyJobId: null, notifyFailure: null, ...CLEARED_VALUE },
  });
  if (canceled.count === 0) return reject(409, "登録の実行中か、既に終わった依頼です。");
  await postIssueComment(row, `秘密値 \`${row.key}\` の入力の依頼を取り消しました。値は登録していません。`);
  const issue = { repositoryFullName: row.repositoryFullName, issueNumber: row.issueNumber };
  const open = await db.secretInputRequest.count({ where: { ...issue, status: { in: SECRET_INPUT_OPEN } } });
  if (open > 0) return { ok: true };
  const registered = await db.secretInputRequest.findMany({
    where: { ...issue, status: "registered", notifiedAt: null },
  });
  // 登録済みのぶんを送っている最中なら、その結果を待つ
  if (registered.some((r) => r.notifyJobId)) return { ok: true };
  if (registered.length === 0) {
    // 送れなかったときに画面から送り直せるよう、この行を「連絡が要る」にしておく
    await db.secretInputRequest.updateMany({
      where: { id },
      data: { notifyFailure: "セッションへまだ知らせていません。" },
    });
  }
  await notifySecretRegistered(row, userId);
  return { ok: true };
}

/**
 * 報告が届かないまま終わったジョブを依頼へ写し、期限の切れた値を消す。
 * 常駐プロセスは置かず、画面の取得とpollerの巡回のついでに呼ぶ。
 */
export async function sweepSecretInputs(now: Date = new Date()): Promise<void> {
  await db.secretInputRequest.updateMany({
    where: { encryptedValue: { not: null }, valueExpiresAt: { lte: now } },
    data: CLEARED_VALUE,
  });
  const rows = await db.secretInputRequest.findMany({
    where: {
      OR: [
        { status: "submitted" },
        { status: { in: ["registered", "canceled"] }, notifiedAt: null, notifyJobId: { not: null } },
      ],
    },
  });
  if (rows.length === 0) return;
  const ids = [...new Set(rows.map((row) => (row.status === "submitted" ? row.jobId : row.notifyJobId)))];
  const jobs = await db.dispatchJob.findMany({
    where: { id: { in: ids.filter((id): id is string => id !== null) } },
    select: { id: true, status: true, message: true, finishedAt: true },
  });
  for (const job of jobs) {
    if (!isFinishedJobStatus(job.status)) continue;
    if (rows.some((row) => row.status === "submitted" && row.jobId === job.id)) {
      // pollerが失敗を報告した直後は、受け口が失敗の理由ごと写すので先回りしない
      const reported = job.status === "FAILED" || job.status === "SKIPPED";
      if (reported && job.finishedAt && now.getTime() - job.finishedAt.getTime() < REPORT_SETTLE_GRACE_MS) continue;
      await settleSecretProvision({ jobId: job.id, succeeded: job.status === "SUCCEEDED", failure: "not_processed", now });
    } else {
      await settleSecretNotify({
        jobId: job.id,
        status: job.status as "SUCCEEDED" | "FAILED" | "TIMEOUT" | "CANCELED" | "SKIPPED",
        message: job.message,
        now,
      });
    }
  }
}

/**
 * 画面に出す依頼。**利用者が連携しているリポジトリのぶんだけ**返す。値は含まない。
 * closeされたIssueのぶんは返さない（再openすれば戻る）。
 */
export async function listSecretInputViews(userId: string, now: Date = new Date()): Promise<SecretInputRequestView[]> {
  const rows = await db.secretInputRequest.findMany({
    where: {
      OR: [
        { status: { in: SECRET_INPUT_OPEN } },
        { status: "registered", notifiedAt: null },
        { notifiedAt: null, ...CANCELED_NEEDS_NOTICE },
        { status: "registered", notifiedAt: { gte: new Date(now.getTime() - FINISHED_VISIBLE_MS) } },
      ],
    },
    orderBy: { createdAt: "asc" },
  });
  if (rows.length === 0) return [];
  const accessible = await db.repository.findMany({
    where: {
      fullName: { in: [...new Set(rows.map((row) => row.repositoryFullName))] },
      installation: { userInstallations: { some: { userId } } },
    },
    select: { fullName: true },
  });
  const names = new Set(accessible.map((repository) => repository.fullName));
  const visible = rows.filter((row) => names.has(row.repositoryFullName));
  if (visible.length === 0) return [];
  const closed = await db.issue.findMany({
    where: {
      state: "CLOSED",
      OR: visible.map((row) => ({ number: row.issueNumber, repository: { fullName: row.repositoryFullName } })),
    },
    select: { number: true, repository: { select: { fullName: true } } },
  });
  const closedKeys = new Set(closed.map((issue) => `${issue.repository.fullName}#${issue.number}`));
  return visible.filter((row) => !closedKeys.has(`${row.repositoryFullName}#${row.issueNumber}`)).map(toView);
}

export async function findSecretInputTarget(id: string): Promise<Target | null> {
  return db.secretInputRequest.findUnique({ where: { id }, select: { repositoryFullName: true, issueNumber: true } });
}
