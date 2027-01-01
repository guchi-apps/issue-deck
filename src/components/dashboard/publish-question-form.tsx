"use client";

import { useState } from "react";
import { ReferenceLines, ReferenceText } from "@/components/dashboard/publish/publish-reference-text";
import { Button } from "@/components/ui/button";
import type { PublishFlow } from "@/hooks/use-publish-flow";
import type { PublishQuestionView } from "@/lib/publish-flow/types";
import { cn } from "@/lib/utils";

/**
 * 新方式の公開フローの質問（#5714）。おすすめと理由を1つ添え、選択肢か自由記述で答える。
 * 回答は端末へは送らず、サーバーが次の操作（直し直し・取り込み・中止など）へ読み替える。
 */
export function PublishQuestionForm({
  question,
  flow,
  repositoryFullName,
}: {
  repositoryFullName: string;
  question: PublishQuestionView;
  flow: PublishFlow;
}) {
  const [choice, setChoice] = useState<string | null>(null);
  const [text, setText] = useState("");
  const answerable = choice !== null || text.trim() !== "";

  return (
    <div role="group" aria-label="質問" className="flex min-w-0 flex-col gap-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-2.5 py-2">
      <p role="alert" className="font-semibold break-words">
        <ReferenceText text={question.question} repositoryFullName={repositoryFullName} />
      </p>
      {question.detail && (
        <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-muted-foreground">
          <ReferenceLines text={question.detail} repositoryFullName={repositoryFullName} />
        </div>
      )}
      <ul className="flex flex-col gap-1">
        {question.options.map((option) => (
          <li key={option.key}>
            <label
              className={cn(
                "flex min-w-0 cursor-pointer items-start gap-2 rounded-md border bg-card px-2 py-1.5",
                choice === option.key && "border-primary bg-primary/10",
              )}
            >
              <input
                type="radio"
                name={question.id}
                className="mt-0.5"
                checked={choice === option.key}
                onChange={() => setChoice(option.key)}
              />
              <span className="min-w-0 break-words">
                <span className="font-semibold">{option.label}</span>
                {question.recommendation === option.key && (
                  <span className="ml-1.5 rounded-full border border-primary px-1.5 text-[10px] text-primary">おすすめ</span>
                )}
                {option.description && <span className="block text-muted-foreground">{option.description}</span>}
              </span>
            </label>
          </li>
        ))}
      </ul>
      {question.recommendation && question.reason && (
        <p className="break-words text-muted-foreground">おすすめの理由: <ReferenceText text={question.reason} repositoryFullName={repositoryFullName} /></p>
      )}
      <textarea
        aria-label="指示（自由記述）"
        placeholder="指示を足す・自由に答える（任意）"
        rows={2}
        maxLength={2000}
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="w-full rounded-md border bg-background px-2 py-1.5 text-base sm:text-xs"
      />
      <div>
        <Button
          size="sm"
          disabled={flow.busy || !answerable}
          onClick={() => {
            if (choice === "cancel" && !window.confirm("この公開を中止しますか？本番へは反映しません。")) return;
            void flow.run("answer", { questionId: question.id, choice, text: text.trim() || null });
          }}
        >
          回答する
        </Button>
      </div>
    </div>
  );
}
