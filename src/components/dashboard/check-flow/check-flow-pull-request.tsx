"use client";

import { ExternalLink } from "lucide-react";

import { CheckContextCard } from "@/components/dashboard/check-flow/check-context-card";
import { FlowActions } from "@/components/dashboard/check-flow/flow-actions";
import { MarkdownBody } from "@/components/dashboard/markdown-body";
import { MergeCheckReasonNotice } from "@/components/dashboard/merge-check-reason-notice";
import { PublishScreenLink } from "@/components/dashboard/publish-screen-link";
import { PullRequestMergeButton } from "@/components/dashboard/pull-request-merge-button";
import { PullRequestMergeHoldNotice } from "@/components/dashboard/pull-request-merge-hold";
import { PullRequestReviewResponse } from "@/components/dashboard/pull-request-review-response";
import { Button } from "@/components/ui/button";
import { usePullRequestDetail } from "@/hooks/use-pull-request-detail";
import { resolveCheckContext } from "@/lib/check-flow/context";
import { isMergeCheckRunning } from "@/lib/check-user-attention";
import { selectPullRequestReviewComment } from "@/lib/github/pull-request-review-comment";
import { isPublishPullRequest } from "@/lib/publish-flow/branch";
import { canMergeFromDeck, requiresUserMerge } from "@/lib/pull-request-list";
import { deriveReviewAction } from "@/lib/pull-request-review-action";

/** 全画面の確認待ちのPR（#6677）。マージの可否と抑止はPR詳細と同じ部品・判定を使う */
export function CheckFlowPullRequest({
  pullRequestId,
  mergeLabel,
  onMerged,
}: {
  pullRequestId: string;
  /** 対応PRが複数あるとき、どのPRのボタンかを名前で分ける */
  mergeLabel?: string;
  onMerged: () => void;
}) {
  const { detail, error, refresh } = usePullRequestDetail(pullRequestId);
  if (error) return <p className="text-sm text-destructive">{error}</p>;
  if (!detail || detail.id !== pullRequestId) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        Pull Requestを読み込み中...
      </p>
    );
  }

  const pullRequest = detail.summary;
  const comments = detail.events.filter((event) => event.kind === "comment");
  const review = selectPullRequestReviewComment(
    comments.map((event) => ({ body: event.body, createdAt: event.createdAt, htmlUrl: null })),
    pullRequest.headSha,
  );
  const action = deriveReviewAction({
    pullRequest,
    review,
    context: detail.reviewResponse,
    acknowledgement: detail.reviewAcknowledgement,
  });
  // 指摘への対応が残っている間は「マージする」を主操作にしない（PR詳細と同じ）
  const reviewUnresolved = ["respond", "requested", "repairing", "not-run"].includes(action.kind);
  const publishPullRequest = isPublishPullRequest(pullRequest);
  const context = resolveCheckContext([
    detail.body,
    ...comments.slice(-3).reverse().map((event) => event.body),
  ]);
  const handleMerged = () => {
    refresh();
    onMerged();
  };

  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className="text-xs text-muted-foreground">
          {pullRequest.repositoryFullName} #{pullRequest.number}
        </p>
        <h2 className="text-base font-semibold break-words">{pullRequest.title}</h2>
      </div>
      <CheckContextCard
        context={context}
        defaultEffect={`${pullRequest.baseRef}へマージします。${pullRequest.baseRef === "main" ? "本番へ反映されます。" : "本番にはまだ出ません。"}`}
        fallbackBody={detail.body}
        fallbackComment={comments.at(-1)?.body}
      />
      {pullRequest.merged ? (
        <p className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">マージ済みです。</p>
      ) : (
        <>
          {!publishPullRequest && <PullRequestMergeHoldNotice pullRequest={pullRequest} />}
          {requiresUserMerge(pullRequest) && !isMergeCheckRunning(pullRequest) && detail.userMergeReasons && (
            <MergeCheckReasonNotice reasons={detail.userMergeReasons} />
          )}
          <PullRequestReviewResponse
            action={action}
            questions={detail.reviewQuestions ?? null}
            pullRequest={pullRequest}
            reviewUrl={review?.htmlUrl ?? pullRequest.htmlUrl}
            onRefresh={refresh}
            onMerged={handleMerged}
          />
          {publishPullRequest ? (
            <FlowActions>
              <Button asChild>
                <PublishScreenLink repositoryFullName={pullRequest.repositoryFullName}>公開画面で見る</PublishScreenLink>
              </Button>
            </FlowActions>
          ) : (
            !reviewUnresolved &&
            canMergeFromDeck(pullRequest) && (
              <FlowActions>
                <PullRequestMergeButton pullRequest={pullRequest} onMerged={handleMerged} label={mergeLabel} />
              </FlowActions>
            )
          )}
        </>
      )}
      {detail.body && (
        <details className="rounded-md border px-3 py-2 text-sm">
          <summary className="cursor-pointer text-muted-foreground">PRの本文</summary>
          <div className="mt-2">
            <MarkdownBody content={detail.body} repositoryFullName={pullRequest.repositoryFullName} />
          </div>
        </details>
      )}
      {review && (
        <details className="rounded-md border px-3 py-2 text-sm">
          <summary className="cursor-pointer text-muted-foreground">レビュー指摘の全文</summary>
          <div className="mt-2">
            <MarkdownBody content={review.body} repositoryFullName={pullRequest.repositoryFullName} />
          </div>
        </details>
      )}
      <a
        href={`/dashboard?pane=pull-requests&pr=${encodeURIComponent(pullRequestId)}&mscreen=pull-requests`}
        className="inline-flex items-center gap-1 text-sm text-primary underline-offset-2 hover:underline"
      >
        差分・チェックの記録をPR詳細で見る
        <ExternalLink className="size-3.5" aria-hidden />
      </a>
    </div>
  );
}
