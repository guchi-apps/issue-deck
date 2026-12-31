"use client";

import { useState } from "react";
import { Loader2, ScanSearch } from "lucide-react";

import { AGENT_IDS, type AgentId } from "@/lib/agents/registry";
import { Button } from "@/components/ui/button";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import {
  describeDispatchJobStatus,
  describePlanReviewRejection,
  DEFAULT_DISPATCH_AGENT,
  findPlanReviewJobForIssue,
  isPlanReviewAgentSelectable,
  isActiveDispatchJobStatus,
  resolveDefaultPlanReviewHost,
  resolvePlanReviewRejection,
  type DispatchAgent,
} from "@/lib/dispatch/dispatch-job";
import { parseRepositoryFullName } from "@/lib/local-session";
import type { Issue } from "@/types/issue";

/** 担当の選択ボタンの名前。種別を足したら1件足す（`Record`なので漏れは型エラーになる） */
const PLAN_REVIEW_AGENT_LABELS: Readonly<Record<AgentId, string>> = {
  gemini: "Gemini",
  claude: "Claude Code",
  codex: "ChatGPT（Codex CLI）",
};

/**
 * 計画の関門（G1・#1218）を人が起こす導線（#1855）。
 *
 * **主経路は自動起動**（計画コメントの投稿を契機に`postSessionPlan`が積む）で、ここは
 * その取りこぼしを拾うためのボタン。押したくなるのは次の3つ。
 *
 * - 自動で積まれなかった（計画を出した時点でサブPCが落ちていた・pollerが古かった）
 * - 指摘を受けて計画を直したので、直した計画にもう一度かけたい
 * - `21.plan-required`を後から付けた（自動起動はラベルが付いている計画だけを対象にする）
 *
 * **押せない理由は押す前に出し、ボタンごと消さない**（#1180・#1332と同じ立場）。導線ごと
 * 消すと、なぜレビューを起こせないのかが画面から分からなくなる。
 */
export function PlanReviewButton({
  issue,
  dispatch,
  hideStatus = false,
}: {
  issue: Issue;
  /** 画面で1回だけ取ったディスパッチの状態（#1262） */
  dispatch: DispatchStateHandle;
  /**
   * 下の状態表示を出さない（#3565）。承認パネル（`PlanApprovalPanel`）に同じ「作成中」の
   * インジケータが実際に出ているときだけ`true`にする——失敗・見送り等の理由はここにしか
   * 出ないため、承認待ちというだけで一律に隠さない。
   */
  hideStatus?: boolean;
}) {
  const [agent, setAgent] = useState<DispatchAgent>(DEFAULT_DISPATCH_AGENT);
  const job = findPlanReviewJobForIssue(dispatch.jobs, issue.repositoryFullName, issue.number);
  const hasActiveJob = job !== null && isActiveDispatchJobStatus(job.status);

  // 起動先は「計画レビューを実行できると申告しているホスト」から選ぶ。**GitHub Actionsへの
  // フォールバックは無い**（無人実行のG1は計画提示の直後にActions自身が走らせるもので、
  // こちらから積む相手ではない）
  const hostName = resolveDefaultPlanReviewHost(dispatch.hosts, issue.repositoryFullName);
  // **理由を出すために見るホストと、積む先のホストは分けて考える。** 選べるホストが1台も無い
  // ときに`null`のまま判定へ渡すと、pollerが未対応でもcloneが無くても
  // 「申告がまだ届いていません」になり、何をすれば押せるようになるかが分からなくなる。
  // 申告が1つでも届いているなら、そのホストに対する具体的な理由を出す
  const judgedHost =
    (hostName ? dispatch.hosts.find((candidate) => candidate.name === hostName) : null) ??
    dispatch.hosts[0] ??
    null;
  const rejection = resolvePlanReviewRejection({
    host: judgedHost,
    repositoryFullName: issue.repositoryFullName,
    hasActiveJob,
    agent,
  });
  const showAgentSelector = isPlanReviewAgentSelectable(judgedHost);

  if (parseRepositoryFullName(issue.repositoryFullName) === null) return null;

  const rejectionMessage = rejection
    ? describePlanReviewRejection(rejection, {
        // 名指しする相手は判定に使ったホスト。1台も申告が無ければ特定のホストを名指ししない
        // （起動先はDeskMini・Mac miniのどちらにもなりうる。#5528）
        hostName: judgedHost?.name ?? "実行先",
        repositoryFullName: issue.repositoryFullName,
      })
    : null;

  return (
    <div className="mt-2 flex w-full flex-col items-end gap-1">
      {showAgentSelector && (
        <div role="radiogroup" aria-label="計画レビューのエージェント" className="flex w-full gap-1">
          {AGENT_IDS.filter((id) => id !== "gemini").map((id) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={agent === id}
              onClick={() => setAgent(id)}
              className={`rounded-md border px-2 py-1 text-xs ${
                agent === id ? "border-foreground bg-muted" : "text-muted-foreground"
              }`}
            >
              {PLAN_REVIEW_AGENT_LABELS[id]}
            </button>
          ))}
        </div>
      )}
      <Button
        variant="outline"
        size="sm"
        className="w-full sm:w-auto"
        disabled={dispatch.isSubmitting || rejection !== null || hostName === null}
        onClick={() => {
          if (!hostName) return;
          void dispatch.enqueue({
            repositoryFullName: issue.repositoryFullName,
            issueNumber: issue.number,
            hostName,
            kind: "plan_review",
            agent,
          });
        }}
      >
        {dispatch.isSubmitting ? <Loader2 className="animate-spin" /> : <ScanSearch />}
        計画をレビュー
      </Button>
      {/* 積んだ後は状態を出す。**pull型で最大1分ほど何も起きない**ので、黙っていると
          押せていないように見える（#1332と同じ理由） */}
      {job && !hideStatus && (
        <p className="w-full break-words text-right text-xs text-muted-foreground">
          {describeDispatchJobStatus(job.status, job.kind).label}
          {job.message ? `（${job.message}）` : ""}
        </p>
      )}
      {/* 未処理のジョブがある場合は、上の状態表示が同じことを言うので理由は出さない */}
      {rejectionMessage && rejection !== "already_queued" && (
        <p className="w-full break-words text-right text-xs text-muted-foreground">
          {rejectionMessage}
        </p>
      )}
    </div>
  );
}
