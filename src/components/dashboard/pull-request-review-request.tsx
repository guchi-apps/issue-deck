"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { DISPATCH_AGENTS, describeDispatchAgent, type DispatchAgent } from "@/lib/dispatch/dispatch-job";
import type { PullRequestSummary } from "@/types/pull-request";

/**
 * mainへ直接マージするPRのAIレビューを依頼するボタン（#6704）。実行中・判定済みの担当は出さない
 * （同じコミットは二重にレビューしない）。失敗した担当は「もう一度」として出す。
 */
export function PullRequestReviewRequest({ pullRequest }: { pullRequest: PullRequestSummary }) {
  const [sending, setSending] = useState<DispatchAgent | null>(null);
  const [requested, setRequested] = useState<DispatchAgent[]>([]);
  const [error, setError] = useState<string | null>(null);

  const stateOf = (agent: DispatchAgent) =>
    pullRequest.agentReviews?.find((review) => review.agent === agent)?.state;
  const agents = DISPATCH_AGENTS.filter((agent) => {
    if (agent === "gemini") return false;
    const state = stateOf(agent);
    return state === undefined || state === "failed";
  });
  if (agents.length === 0) return null;

  const request = async (agent: DispatchAgent) => {
    setSending(agent);
    setError(null);
    const [owner, repo] = pullRequest.repositoryFullName.split("/");
    try {
      const res = await fetch("/api/pull-requests/review-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner, repo, number: pullRequest.number, agent }),
      });
      if (res.ok) {
        setRequested((current) => [...current, agent]);
      } else {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        setError(body.message ?? "レビューを依頼できませんでした。");
      }
    } catch {
      setError("レビューを依頼できませんでした。");
    } finally {
      setSending(null);
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap gap-2">
        {agents.map((agent) => (
          <Button
            key={agent}
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            disabled={sending !== null || requested.includes(agent)}
            onClick={() => void request(agent)}
          >
            {requested.includes(agent)
              ? `${describeDispatchAgent(agent)}に依頼しました`
              : `${describeDispatchAgent(agent)}で${stateOf(agent) === "failed" ? "もう一度" : ""}レビュー`}
          </Button>
        ))}
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
