import { createHmac, timingSafeEqual } from "node:crypto";
import { after, NextResponse, type NextRequest } from "next/server";

import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { fetchWritePermission, needsWritePermissionCheck } from "@/lib/github/author-write-permission";
import { type GithubApiIssue } from "@/lib/github/issues-api";
import { fetchProjectItem } from "@/lib/github/projects-api";
import { reportProgressStatus } from "@/lib/github/report-progress";
import { isTrustedGithubAuthor } from "@/lib/github/trusted-author";
import { CLOSE_TERMINAL_SOURCE_STATUSES, resolveProgressStatus } from "@/lib/issue-progress";
import {
  deleteIssueByGithubId,
  syncRepositoryIssues,
  updateQaAnswerPendingState,
  upsertIssueFromWebhookPayload,
} from "@/lib/github/sync-issues";
import { fetchLocalStartScriptSupported } from "@/lib/github/local-session-support";
import { cancelDependencyWaitsForClosedIssue } from "@/lib/dispatch/dependency-wait-run";
import { autoReflectPlanReview } from "@/lib/dispatch/plan-review-auto-reflect";
import { markPlanReviewPosted } from "@/lib/dispatch/plan-review-posted";
import { sweepCheckUserPushNotifications } from "@/lib/notifications/check-user-push";
import { applyCommentEventToCache } from "@/lib/issue-detail-cache";
import { inspectWebhookContent, issuePrivacyText, resolveDeletedPrivacyTarget } from "@/lib/privacy/check";
import { refreshReleaseHistoryForRepository } from "@/lib/release-history-server";
import { recordRepositoryRename } from "@/lib/repository-alias";
import { fetchClaudeWorkflowExists } from "@/lib/github/workflow-support";
import type { AccountType } from "@prisma/client";

type InstallationRepoPayload = {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
};

type InstallationPayload = {
  id: number;
  account: { id: number; login: string; type: string } | null;
  repository_selection: "all" | "selected";
};

/**
 * Releaseの作成・編集・削除を受けて、そのリポジトリのリリース履歴の写しを取り直す（#5392）。
 * 写しを正として画面へ返すため、Releaseの変化をここで取り込む。**失敗してもWebhookは成功で返す**
 * （非2xxにするとGitHubが再送し、他の処理が二重に走る。写しはTTLで自然に取り直される）。
 * タグだけの版（Releaseが無い失敗版）は`release`イベントでは変化を受けられない。
 */
async function handleReleaseEvent(payload: { action?: string; repository?: { full_name?: string } }) {
  const fullName = payload.repository?.full_name;
  if (!fullName) return;
  if (!["published", "created", "edited", "deleted", "released", "prereleased", "unpublished"].includes(payload.action ?? "")) {
    return;
  }
  try {
    const repository = await db.repository.findFirst({
      where: { fullName, archived: false },
      select: {
        id: true,
        fullName: true,
        ownerLogin: true,
        name: true,
        installation: { select: { installationId: true } },
      },
    });
    if (!repository) return;
    const token = await getInstallationToken(repository.installation.installationId);
    await refreshReleaseHistoryForRepository(repository, token);
  } catch (error) {
    console.error("[webhooks/github] リリース履歴の写しを更新できませんでした", fullName, error);
  }
}

function verifySignature(rawBody: string, signatureHeader: string | null, secret: string): boolean {
  if (!signatureHeader) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;

  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(signatureHeader);
  if (expectedBuffer.length !== actualBuffer.length) return false;

  return timingSafeEqual(expectedBuffer, actualBuffer);
}

function toAccountType(githubType: string): AccountType {
  return githubType === "Organization" ? "ORGANIZATION" : "USER";
}

async function handleIssuesEvent(payload: {
  action: string;
  issue: GithubApiIssue;
  repository: { id: number };
  changes?: { new_issue?: GithubApiIssue; new_repository?: { id: number } };
}) {
  if (payload.action === "deleted") {
    await deleteIssueByGithubId(payload.issue.id);
    const deletedRepository = await db.repository.findUnique({
      where: { githubRepositoryId: payload.repository.id },
      select: { fullName: true },
    });
    if (deletedRepository) {
      after(() =>
        resolveDeletedPrivacyTarget({
          repositoryFullName: deletedRepository.fullName,
          issueNumber: payload.issue.number,
          commentId: null,
        }),
      );
    }
    return;
  }

  if (payload.action === "transferred") {
    // issue-deck経由ではなくGitHub上で直接Issueが移動された場合も、DBの整合性を保つために対応する。
    // Webhookは移動元リポジトリ（payload.repository）宛に配信されるが、移動先はchanges.new_repositoryに入る。
    const newRepositoryId = payload.changes?.new_repository?.id;
    if (typeof newRepositoryId !== "number") {
      // 移動先が特定できないため移動先への反映はできないが、移動元に古いリポジトリ・番号のまま
      // 行を残し続けると重複表示の原因になるため、最低限のフォールバックとして削除しておく
      // （移動先での再表示は、移動先リポジトリの次回同期・Webhookで改めて行われる）
      console.error(
        "[webhooks/github] issues.transferred event is missing changes.new_repository.id",
        payload,
      );
      await deleteIssueByGithubId(payload.issue.id);
      return;
    }

    // **書くのは`changes.new_issue`（移動後のIssue）で、トップレベルの`issue`ではない**（#2406）。
    // `issues.transferred`のペイロードのトップレベルの`issue`は「移動する前のIssue」で、
    // 番号もURLも移動元のまま。これを移動先の`repositoryId`と組み合わせて書くと、
    // 「移動先リポジトリの、移動元の番号」という**GitHub上に存在しない行**ができる
    // （`guchi-apps/myroom #420`・URLは`guchi-apps/dayspan/issues/420`として報告された）。
    const newIssue = payload.changes?.new_issue;
    if (!newIssue) {
      console.error(
        "[webhooks/github] issues.transferred event is missing changes.new_issue",
        payload,
      );
      await deleteIssueByGithubId(payload.issue.id);
      return;
    }

    const destinationRepository = await db.repository.findUnique({
      where: { githubRepositoryId: newRepositoryId },
    });
    if (!destinationRepository) {
      // 移動先がissue-deckに未接続のリポジトリの場合、移動元のレコードを削除して整合性を保つ
      await deleteIssueByGithubId(payload.issue.id);
      return;
    }

    await upsertIssueFromWebhookPayload(destinationRepository.id, newIssue);
    // 移動でIssueのGitHub IDは変わるため、移動元の行は上の`upsert`（`githubIssueId`がキー）では
    // 更新されず残る。**IDが変わったときだけ**消す——同じIDなら上の`upsert`が同じ行を移動先へ
    // 書き換えており、消すとその行に紐づくローカルの記録（`00.check-user`の待ち時間など）を失う。
    if (newIssue.id !== payload.issue.id) {
      await deleteIssueByGithubId(payload.issue.id);
    }
    return;
  }

  const repository = await db.repository.findUnique({
    where: { githubRepositoryId: payload.repository.id },
  });
  if (!repository) return;

  await upsertIssueFromWebhookPayload(repository.id, payload.issue);

  // 公開リポジトリへ伏せたい情報が載っていないかを点検する（#6212）。作成・編集のときだけ。
  // **応答を返した後に走らせる**——Jev（外部API）を待つとWebhookの応答が遅れ、GitHubの再送で
  // 上の取り込みが二重に走る。点検は例外を投げない
  if (payload.action === "opened" || payload.action === "edited") {
    const issue = payload.issue;
    after(() =>
      inspectWebhookContent(
        repository,
        { issueNumber: issue.number, commentId: null, htmlUrl: issue.html_url },
        issuePrivacyText(issue),
      ),
    );
  }

  // **closeを進捗の終端への遷移として扱う（#1856）。** DBのstateをclosedにした後に行う。
  //
  // `reopened`では何も戻さない。戻す先（`Implementation`だったのか`Ready`だったのか）を
  // 復元する材料が無く、推測で書くと人が意図して置いた状態を壊す。必要なら右パネルの
  // 進捗セレクトから選べる。
  if (payload.action === "closed") {
    await closeStrandedProgress(repository.id, repository.fullName, payload.issue.number);
    // 待っているIssue自体がcloseされたら依存待ちも終える（#5758）。失敗してもWebhookは成功で返す
    await cancelDependencyWaitsForClosedIssue(repository.fullName, payload.issue.number).catch((error) => {
      console.error("[webhooks/github] failed to cancel dependency waits of the closed issue", error);
    });
  }
}

/**
 * closeされたIssueのStatusが`Planning`・`Implementation`・`Develop PR`に取り残されていれば、
 * 終端（`Closed`）へ送る（#1856）。
 *
 * **ワークフロー（`reusable-issue-labels.yml`の`cleanup-on-close`）ではなくここに置く。**
 * Projectへの読み書きはissue-deckに一本化するという#991の中核の判断に沿ううえ、
 * ワークフロー側へ入れると`workflows/vN`タグを配布先リポジトリすべてへ配り直すまで効かない。
 * issue-deckのGitHub Appは接続済みの全リポジトリの`issues`イベントを既に受けており、
 * **`GITHUB_TOKEN`起点のcloseでもApp宛のWebhookは届く**（他のワークフローを起動しないという
 * GitHubの仕様はActionsの中だけの話で、Webhookの配信には及ばない）。そのため
 * `main-pr-merged`が`gh issue close`した場合もここへ来るが、そちらは`Develop`・`Release`から
 * closeするため対象外になり、`done`の報告と競合しない。
 *
 * DBの`projectStatus`での事前判定は、無関係なcloseでGraphQLを叩かないための足切りにすぎない。
 * **正しさは`onlyFrom`側（Projectの実物を読む）が担保する。**
 */
async function closeStrandedProgress(
  repositoryId: string,
  repositoryFullName: string,
  issueNumber: number,
) {
  try {
    const issue = await db.issue.findUnique({
      where: { repositoryId_number: { repositoryId, number: issueNumber } },
      select: { projectStatus: true },
    });
    const current = resolveProgressStatus({ projectStatus: issue?.projectStatus ?? null });
    if (!CLOSE_TERMINAL_SOURCE_STATUSES.includes(current)) return;

    await reportProgressStatus({
      repositoryFullName,
      issueNumber,
      status: "closed",
      onlyFrom: CLOSE_TERMINAL_SOURCE_STATUSES,
    });
  } catch (error) {
    // 進捗の更新でissue-deckを単一障害点にしない（#991）。ここで投げるとWebhook全体が500になり、
    // 成功済みのIssue取り込みごとGitHubに再送される
    console.error(
      "[webhooks/github] failed to move closed issue to the terminal status",
      repositoryFullName,
      issueNumber,
      error,
    );
  }
}

/** コメントの作成・編集を応答の後に点検し、削除なら該当を閉じる（#6212） */
function schedulePrivacyCommentCheck(
  repository: { fullName: string; private: boolean },
  payload: {
    action: string;
    issue: GithubApiIssue;
    comment: { id?: number; html_url?: string; body: string };
  },
) {
  if (typeof payload.comment.id !== "number") return;
  const target = {
    issueNumber: payload.issue.number,
    commentId: String(payload.comment.id),
    htmlUrl: payload.comment.html_url ?? payload.issue.html_url,
  };
  if (payload.action === "created" || payload.action === "edited") {
    const text = payload.comment.body ?? "";
    after(() => inspectWebhookContent(repository, target, text));
  } else if (payload.action === "deleted") {
    after(() => resolveDeletedPrivacyTarget({ ...target, repositoryFullName: repository.fullName }));
  }
}

async function isTrustedCommentAuthor(
  repository: { fullName: string; installationId: string },
  comment: { user?: { login: string } | null; author_association?: string },
): Promise<boolean> {
  const login = comment.user?.login ?? "";
  if (isTrustedGithubAuthor({ login, association: comment.author_association ?? null })) return true;
  if (!needsWritePermissionCheck(login, comment.author_association)) return false;
  try {
    const installation = await db.githubInstallation.findUnique({ where: { id: repository.installationId } });
    if (!installation) return false;
    const token = await getInstallationToken(installation.installationId);
    return (await fetchWritePermission(repository.fullName, login, token)) === true;
  } catch (error) {
    console.warn("[webhooks/github] 投稿者の権限を確認できません:", error);
    return false;
  }
}

async function handleIssueCommentEvent(payload: {
  action: string;
  issue: GithubApiIssue;
  comment: {
    id?: number;
    html_url?: string;
    body: string;
    created_at: string;
    user?: { login: string } | null;
    author_association?: string;
  };
  repository: { id: number };
}) {
  const repository = await db.repository.findUnique({
    where: { githubRepositoryId: payload.repository.id },
  });
  if (!repository) return;

  // 公開リポジトリのコメントを点検する（#6212。理由は`handleIssuesEvent`と同じ）。
  // PRの会話のコメントも公開されるので、下のPRの除外より前に行う
  schedulePrivacyCommentCheck(repository, payload);

  // issue_commentイベントはPRへのコメントでも発火する（GitHub内部ではPRもissueの一種のため）。
  // PRはissue一覧の対象外なので、pull_requestキーを持つペイロードは無視する。
  if (payload.issue.pull_request) return;

  // 詳細画面が先に出すコメントの写し（#6669）。失敗は中で握りつぶすのでWebhookは止まらない
  await applyCommentEventToCache(repository.id, payload.issue.number, payload.action, payload.comment);

  // lastCommentAt（確認待ちフィルターのソート基準）は新規コメントの実際の投稿日時を
  // 反映したいため、action=createdの場合のみ渡す。edited/deletedではcomment.created_at自体が
  // 新規投稿を意味しないため対象外とする
  const commentCreatedAt =
    payload.action === "created" ? new Date(payload.comment.created_at) : undefined;
  await upsertIssueFromWebhookPayload(repository.id, payload.issue, commentCreatedAt);


  // 編集・削除は対象外とし、新規投稿のみを回答待ち状態の判定に使う
  if (payload.action === "created") {
    await updateQaAnswerPendingState(payload.issue.id, payload.comment.body);
    // 計画レビューの記録と自動反映は本文のマーカーだけで動くため、投稿者を絞る（#3716）。
    // issue-deckはPUBLICで、外部の誰でもマーカー入りのコメントを書ける。通すと最も古いジョブへ
    // 偽の到着が記録され、本文がそのまま採否の判定（LLM）と計画待ちへの「修正」に渡る
    // `author_association`は本人でも`CONTRIBUTOR`で届くことがあるので、書き込み権限で見直す（#6608）
    if (!(await isTrustedCommentAuthor(repository, payload.comment))) return;
    // 計画レビュー（G1）が届いたことをジョブへ記録し、一覧の「作成中」を終える（#3659）
    let postedJob: Awaited<ReturnType<typeof markPlanReviewPosted>> = null;
    try {
      postedJob = await markPlanReviewPosted({
        repositoryFullName: repository.fullName,
        issueNumber: payload.issue.number,
        commentBody: payload.comment.body,
        commentCreatedAt: new Date(payload.comment.created_at),
      });
    } catch (error) {
      console.error("[webhooks/github] 計画レビューの到着の記録に失敗しました", error);
    }
    // 計画レビュー（G1）が届いたら、指摘を自動で計画へ反映させる（#3616）。失敗しても
    // Webhook本来の処理は成功として返す（再送で二重に走らせない）
    try {
      const reflected = await autoReflectPlanReview({
        repositoryFullName: repository.fullName,
        issueNumber: payload.issue.number,
        commentBody: payload.comment.body,
        postedJob,
      });
      // 見送った理由を残す（#3697。残っていなかったため、反映されない原因を後から追えなかった）。
      // `not_review`は計画レビュー以外の全コメントで返るので出さない
      if (!reflected.reflected && reflected.reason !== "not_review") {
        console.info(
          `[webhooks/github] 計画レビューを自動反映しませんでした（${repository.fullName}#${payload.issue.number}・ジョブ${postedJob?.jobId ?? "なし"}）: ${reflected.reason}`,
        );
      }
    } catch (error) {
      console.error("[webhooks/github] 計画レビューの自動反映に失敗しました", error);
    }
  }
}

async function handleLabelEvent(payload: {
  action: string;
  label: { id: number; name: string; color: string; description: string | null };
  repository: { id: number };
}) {
  const repository = await db.repository.findUnique({
    where: { githubRepositoryId: payload.repository.id },
  });
  if (!repository) return;

  const githubLabelId = BigInt(payload.label.id);

  if (payload.action === "deleted") {
    await db.issueLabel.deleteMany({
      where: { githubLabelId, issue: { repositoryId: repository.id } },
    });
    return;
  }

  if (payload.action === "edited") {
    await db.issueLabel.updateMany({
      where: { githubLabelId, issue: { repositoryId: repository.id } },
      data: {
        name: payload.label.name,
        color: payload.label.color,
        description: payload.label.description,
      },
    });
  }
}

async function handleInstallationRepositoriesEvent(payload: {
  action: "added" | "removed";
  installation: InstallationPayload;
  repositories_added?: InstallationRepoPayload[];
  repositories_removed?: InstallationRepoPayload[];
}) {
  const installation = await db.githubInstallation.findUnique({
    where: { installationId: payload.installation.id },
  });
  if (!installation) return;

  if (payload.action === "removed" && payload.repositories_removed) {
    await db.repository.deleteMany({
      where: {
        installationId: installation.id,
        githubRepositoryId: { in: payload.repositories_removed.map((repo) => repo.id) },
      },
    });
  }

  if (payload.action === "added" && payload.repositories_added) {
    const installationToken = await getInstallationToken(installation.installationId);
    for (const repo of payload.repositories_added) {
      const ownerLogin = repo.full_name.split("/")[0];
      const hasClaudeWorkflow = await fetchClaudeWorkflowExists(
        ownerLogin,
        repo.name,
        installationToken,
      ).catch(() => false);
      // ローカル起動プロトコルへの適合（#1073）。Actions側の対応とは別の軸なので個別に問い合わせる。
      const hasLocalStartScript = await fetchLocalStartScriptSupported(
        ownerLogin,
        repo.name,
        installationToken,
      ).catch(() => false);
      const previous = await db.repository.findUnique({
        where: { githubRepositoryId: repo.id },
        select: { name: true },
      });
      if (previous && previous.name !== repo.name) {
        await recordRepositoryRename({
          githubRepositoryId: repo.id,
          oldName: previous.name,
          newName: repo.name,
        });
      }
      const created = await db.repository.upsert({
        where: { githubRepositoryId: repo.id },
        create: {
          githubRepositoryId: repo.id,
          installationId: installation.id,
          ownerLogin,
          name: repo.name,
          fullName: repo.full_name,
          private: repo.private,
          htmlUrl: `https://github.com/${repo.full_name}`,
          archived: false,
          defaultBranch: "main",
          hasClaudeWorkflow,
          hasLocalStartScript,
          lastSyncedAt: new Date(),
        },
        update: {
          ownerLogin,
          name: repo.name,
          fullName: repo.full_name,
          private: repo.private,
          hasClaudeWorkflow,
          hasLocalStartScript,
        },
      });
      await syncRepositoryIssues({
        id: created.id,
        ownerLogin,
        name: created.name,
        installation: { installationId: installation.installationId },
      });
    }
  }
}

async function handleInstallationEvent(payload: {
  action: string;
  installation: InstallationPayload;
}) {
  if (payload.action === "deleted") {
    await db.githubInstallation.deleteMany({
      where: { installationId: payload.installation.id },
    });
    return;
  }

  if (payload.action === "suspend" || payload.action === "unsuspend") {
    await db.githubInstallation.updateMany({
      where: { installationId: payload.installation.id },
      data: { suspendedAt: payload.action === "suspend" ? new Date() : null },
    });
    return;
  }

  if (payload.installation.account) {
    await db.githubInstallation.updateMany({
      where: { installationId: payload.installation.id },
      data: {
        accountLogin: payload.installation.account.login,
        accountType: toAccountType(payload.installation.account.type),
        repositorySelection: payload.installation.repository_selection === "all" ? "ALL" : "SELECTED",
      },
    });
  }
}

/**
 * GitHub Projects v2 のカンバン操作を受けて、対応するIssueのStatusをDBへ反映する（#991）。
 *
 * ペイロードは`content_node_id`（GraphQLのnode ID）しか持たず、DBが持つ`githubIssueId`
 * （RESTの数値ID）と直接突き合わせられない。そのため`fetchProjectItem`でnodeを解決し、
 * ついでに現在のStatusも取得する。`changes`を見ない設計にしているのは、`created`・`restored`
 * のように`changes`を持たないactionでも同じ経路で扱えるようにするため。
 */
async function handleProjectsV2ItemEvent(payload: {
  action: string;
  projects_v2_item: { node_id: string };
  installation?: { id: number };
  organization?: { login: string };
  sender?: { login?: string };
}) {
  const installation = payload.installation?.id
    ? await db.githubInstallation.findUnique({
        where: { installationId: payload.installation.id },
      })
    : payload.organization
      ? await db.githubInstallation.findFirst({
          where: { accountLogin: payload.organization.login },
        })
      : null;
  if (!installation) return;

  // Projectから外れた場合はStatusを消し、進捗ラベル起点の判定へ戻す（フォールバック）
  if (payload.action === "deleted" || payload.action === "archived") {
    await db.issue.updateMany({
      where: { projectItemId: payload.projects_v2_item.node_id },
      data: { projectStatus: null, projectItemId: null },
    });
    return;
  }

  const token = await getInstallationToken(installation.installationId);
  const item = await fetchProjectItem(payload.projects_v2_item.node_id, token);
  // Issue以外（PR等）が追加された場合はnullになる。運用対象外なので何もしない
  if (!item) return;

  const repository = await db.repository.findUnique({
    where: { githubRepositoryId: item.repositoryDatabaseId },
  });
  // issue-deckが接続していないリポジトリのIssueは無視する（handleIssuesEventと同じ方針）
  if (!repository) return;

  const issue = await db.issue.findUnique({
    where: { repositoryId_number: { repositoryId: repository.id, number: item.issueNumber } },
    select: { projectStatus: true, state: true, labels: { select: { name: true } } },
  });
  const previousStatus = issue?.projectStatus ?? null;

  // 遷移前のStatusを条件に含めた比較更新にする（compare-and-set）。Webhookの再配信や
  // 同一イベントの同時配信があっても、実際に状態を進めた1回だけがcount > 0になるため、
  // 後続の起動が二重に走らない（#991 Phase 3）。
  const updated = await db.issue.updateMany({
    where: {
      repositoryId: repository.id,
      number: item.issueNumber,
      projectStatus: previousStatus,
    },
    data: { projectStatus: item.status, projectItemId: item.itemId },
  });
  if (updated.count === 0) return;

  // GitHub上のStatus変更は状態の同期のみ。実装はIssueDeckのホスト選択から開始する。
}

export function POST(request: NextRequest) {
  return withGithubApiFeature("setup", () => handlePOST(request));
}

async function handlePOST(request: NextRequest) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "webhook_not_configured" }, { status: 500 });
  }

  const rawBody = await request.text();
  const signature = request.headers.get("x-hub-signature-256");

  if (!verifySignature(rawBody, signature, secret)) {
    return NextResponse.json({ error: "invalid_signature" }, { status: 401 });
  }

  const event = request.headers.get("x-github-event");
  const payload = JSON.parse(rawBody);

  try {
    if (event === "issues") {
      await handleIssuesEvent(payload);
    } else if (event === "issue_comment") {
      await handleIssueCommentEvent(payload);
    } else if (event === "label") {
      await handleLabelEvent(payload);
    } else if (event === "installation_repositories") {
      await handleInstallationRepositoriesEvent(payload);
    } else if (event === "installation") {
      await handleInstallationEvent(payload);
    } else if (event === "projects_v2_item") {
      await handleProjectsV2ItemEvent(payload);
    } else if (event === "release") {
      await handleReleaseEvent(payload);
    }
  } catch (error) {
    // 非2xxを返すとGitHubが自動再送・手動redeliveryの対象にしてくれるため、
    // 握りつぶさずエラーとして返す。
    console.error("[webhooks/github] failed to process event", event, error);
    return NextResponse.json({ error: "processing_failed" }, { status: 500 });
  }

  // 確認待ちのPush通知（#838）を1歩進める。主経路はサブPCのpollerが叩く
  // `POST /api/dispatch/claim`だが、**GitHub Actionsの無人実行はサブPCを介さずに
  // `00.check-user`を付ける**ため、サブPCが止まっているあいだの受け口としてここにも置く。
  // **成否は応答に影響させない**——ここで失敗を返すとGitHubがWebhookを再送し、
  // 本来の処理（Issueの取り込み）が二重に走る。
  try {
    await sweepCheckUserPushNotifications();
  } catch (error) {
    console.error("[webhooks/github] 確認待ちのPush通知を送れませんでした", error);
  }

  return NextResponse.json({ ok: true });
}
