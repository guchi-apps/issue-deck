"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { REVIEW_ANSWER_TEXT_MAX_LENGTH, type ReviewQuestionSet } from "@/lib/review-questions";
import { cn } from "@/lib/utils";
import type { PullRequestSummary, ReviewAnswerOutcome } from "@/types/pull-request";

const OUTCOME_MESSAGE = {
  repair: "回答を記録し、自動修正を始めました。完了するとCI・再レビューが走ります。",
  session: "回答を記録し、Issueのセッションへ修正を依頼しました。",
  acknowledged: "回答を記録しました。直す点が無いため、指摘は対応済みとして扱います。",
} as const;

/**
 * 自動レビューの確認事項に、選択肢か自由記述で答える（#6636）。回答は端末へは送らず、
 * サーバーがIssueのコメントに残して、修正の起動か対応済みの記録へ読み替える。
 */
export function ReviewQuestionForm({
  questions,
  pullRequest,
  onAnswered,
  fixUnavailableReason = null,
}: {
  questions: ReviewQuestionSet;
  pullRequest: PullRequestSummary;
  onAnswered: () => void;
  /** このPRは直す回答をしても修正を始められないときの理由（#6646）。答える前に出す */
  fixUnavailableReason?: string | null;
}) {
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const answerable = questions.questions.every((q) => choices[q.id] || texts[q.id]?.trim());

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const [owner, repo] = pullRequest.repositoryFullName.split("/");
      const response = await fetch("/api/pull-requests/review-answers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          owner,
          repo,
          number: pullRequest.number,
          headSha: pullRequest.headSha,
          answers: questions.questions.map((q) => ({
            questionId: q.id,
            choice: choices[q.id] ?? null,
            text: texts[q.id]?.trim() || null,
          })),
        }),
      });
      const data = (await response.json().catch(() => null)) as (ReviewAnswerOutcome & { message?: string }) | null;
      if (!response.ok || !data) throw new Error(data?.message ?? "回答を送れませんでした");
      setMessage(data.outcome === "recorded" ? (data.message ?? null) : OUTCOME_MESSAGE[data.outcome]);
      onAnswered();
    } catch (e) {
      setError(e instanceof Error ? e.message : "回答を送れませんでした");
    } finally {
      setBusy(false);
    }
  };

  if (message) {
    return (
      <p role="status" className="rounded-md border bg-card p-2.5 text-xs">
        {message}
      </p>
    );
  }

  return (
    <div role="group" aria-label="確認事項への回答" className="flex min-w-0 flex-col gap-2">
      <p className="text-xs font-semibold">確認が{questions.questions.length}件あります。どうするか選んでください</p>
      {fixUnavailableReason && (
        <p className="break-words text-xs text-amber-800 dark:text-amber-300">
          このPRは、直す回答をしても修正が自動では始まりません（回答の記録はできます）。{fixUnavailableReason}
        </p>
      )}
      {questions.questions.map((question, index) => (
        <fieldset key={question.id} className="flex min-w-0 flex-col gap-1.5 rounded-md border bg-card p-2.5">
          <legend className="sr-only">{question.question}</legend>
          <p className="text-xs font-semibold break-words">
            {index + 1}. {question.question}
          </p>
          {question.detail && <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{question.detail}</p>}
          {question.options.map((option) => (
            <label
              key={option.key}
              className={cn(
                "flex min-w-0 cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 text-xs",
                choices[question.id] === option.key && "border-primary bg-primary/10",
              )}
            >
              <input
                type="radio"
                name={question.id}
                className="mt-0.5"
                checked={choices[question.id] === option.key}
                onChange={() => setChoices((current) => ({ ...current, [question.id]: option.key }))}
              />
              <span className="min-w-0 break-words">
                <span className="font-semibold">{option.label}</span>
                {question.recommended === option.key && (
                  <span className="ml-1.5 rounded-full border border-primary px-1.5 text-[10px] text-primary">おすすめ</span>
                )}
                {option.description && <span className="block text-muted-foreground">{option.description}</span>}
              </span>
            </label>
          ))}
          {question.recommended && question.reason && (
            <p className="break-words text-xs text-muted-foreground">おすすめの理由: {question.reason}</p>
          )}
          <textarea
            aria-label={`質問${index + 1}への自由記述`}
            placeholder="指示を足す・自由に答える（任意）"
            rows={2}
            maxLength={REVIEW_ANSWER_TEXT_MAX_LENGTH}
            value={texts[question.id] ?? ""}
            onChange={(event) => setTexts((current) => ({ ...current, [question.id]: event.target.value }))}
            className="w-full rounded-md border bg-background px-2 py-1.5 text-base sm:text-xs"
          />
        </fieldset>
      ))}
      {questions.hasOtherFindings && (
        <p className="text-xs text-muted-foreground">
          {fixUnavailableReason ? "このほかに、判断の要らない指摘もあります。" : "あわせて、判断の要らない指摘も同じ修正で直します。"}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" className="h-9 text-xs" disabled={busy || !answerable} onClick={() => void submit()}>
          {busy ? "送信中…" : "回答する"}
        </Button>
        {!answerable && <span className="text-xs text-muted-foreground">すべての質問に答えると押せます</span>}
        {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
      </div>
    </div>
  );
}
