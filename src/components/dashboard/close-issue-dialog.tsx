"use client";

import { CircleCheck, CircleSlash, EyeOff, Forward, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ApiErrorMessage } from "@/components/dashboard/api-error-message";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useIssueCommentMutations } from "@/hooks/use-issue-comment-mutations";
import { useIssueMutations } from "@/hooks/use-issue-mutations";
import { MANUAL_STEP_LABEL } from "@/lib/github/approval-labels";
import { CLOSE_CATEGORIES, type CloseCategoryId } from "@/lib/github/issue-close";
import { cn } from "@/lib/utils";
import type { Issue, IssueComment } from "@/types/issue";

const CATEGORY_ICONS: Record<CloseCategoryId, { icon: LucideIcon; className: string }> = {
  done: { icon: CircleCheck, className: "text-purple-600" },
  skipped: { icon: EyeOff, className: "text-muted-foreground" },
  declined: { icon: CircleSlash, className: "text-muted-foreground" },
  elsewhere: { icon: Forward, className: "text-blue-600" },
};

type CloseIssueDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  issue: Issue;
  onIssueUpdated: (issue: Issue) => void;
  onCommentCreated: (comment: IssueComment) => void;
};

/** 対応先のコメント本文。番号だけの入力はGitHubがリンクにする`#番号`へ揃える */
export function closeTargetCommentBody(target: string): string | null {
  const trimmed = target.trim();
  if (!trimmed) return null;
  return `別で対応するためクローズします。\n\n対応先: ${/^\d+$/.test(trimmed) ? `#${trimmed}` : trimmed}`;
}

/** クローズの分類と内訳を選ぶダイアログ（#6524）。PC・スマホの両方で使う */
export function CloseIssueDialog({
  open,
  onOpenChange,
  issue,
  onIssueUpdated,
  onCommentCreated,
}: CloseIssueDialogProps) {
  const { updateIssue, isSubmitting: isClosing, error, setError } = useIssueMutations();
  const {
    createComment,
    isSubmitting: isCommenting,
    error: commentError,
    setError: setCommentError,
  } = useIssueCommentMutations();
  const [categoryId, setCategoryId] = useState<CloseCategoryId>("done");
  const [reasonName, setReasonName] = useState<string | null>(null);
  const [target, setTarget] = useState("");
  // クローズだけ失敗して押し直したときに、同じコメントを二重に投稿しない。
  // ダイアログを開き直しても残し、クローズできた時点でそのIssueのぶんを忘れる（#6528）
  const postedCommentsRef = useRef(new Map<string, Set<string>>());

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCategoryId("done");
    setReasonName(null);
    setTarget("");
    setError(null);
    setCommentError(null);
  }, [open, setError, setCommentError]);

  const isManualStep = issue.labels.some((label) => label.name === MANUAL_STEP_LABEL);
  const categories = CLOSE_CATEGORIES.filter((option) => !option.manualStepOnly || isManualStep);
  const category = categories.find((candidate) => candidate.id === categoryId) ?? categories[0];
  const isSubmitting = isClosing || isCommenting;
  const canSubmit = !isSubmitting && (category.reasons.length === 0 || reasonName !== null);

  async function handleSubmit() {
    if (!canSubmit) return;
    const body = categoryId === "elsewhere" ? closeTargetCommentBody(target) : null;
    const issueKey = `${issue.repositoryFullName}#${issue.number}`;
    const posted = postedCommentsRef.current.get(issueKey) ?? new Set<string>();
    if (body && !posted.has(body)) {
      const [owner, repo] = issue.repositoryFullName.split("/");
      const created = await createComment({ owner, repo, number: issue.number, body });
      if (!created) return;
      postedCommentsRef.current.set(issueKey, posted.add(body));
      onCommentCreated(created);
    }
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      state: "closed",
      stateReason: category.stateReason,
      closeReasonLabel: category.labelName ?? reasonName ?? undefined,
    });
    if (!updated) return;
    postedCommentsRef.current.delete(issueKey);
    onIssueUpdated(updated);
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !isSubmitting && onOpenChange(next)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Issueをクローズ</DialogTitle>
          <DialogDescription className="truncate pr-6 text-xs">
            #{issue.number} {issue.title}
          </DialogDescription>
        </DialogHeader>

        <fieldset className="flex min-w-0 flex-col gap-2" disabled={isSubmitting}>
          <legend className="sr-only">クローズの分類</legend>
          {categories.map((option) => {
            const selected = option.id === categoryId;
            const { icon: Icon, className } = CATEGORY_ICONS[option.id];
            return (
              <div
                key={option.id}
                className={cn(
                  "rounded-lg border has-[input:focus-visible]:ring-3 has-[input:focus-visible]:ring-ring/50",
                  selected && "border-foreground ring-1 ring-foreground",
                )}
              >
                <label className="flex min-h-13 cursor-pointer items-center gap-2.5 px-3 py-2">
                  <input
                    type="radio"
                    name="close-category"
                    className="sr-only"
                    checked={selected}
                    onChange={() => {
                      setCategoryId(option.id);
                      setReasonName(null);
                    }}
                  />
                  <Icon className={cn("size-5 shrink-0", className)} aria-hidden />
                  <span className="min-w-0">
                    <span className="block font-semibold">{option.label}</span>
                    <span className="block text-xs text-muted-foreground">
                      {option.description}
                    </span>
                  </span>
                </label>
                {selected && option.reasons.length > 0 && (
                  <div
                    role="radiogroup"
                    aria-label={`${option.label}の内訳`}
                    className="border-t p-1"
                  >
                    {option.reasons.map((reason) => (
                      <label
                        key={reason.name}
                        className={cn(
                          "flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1",
                          reasonName === reason.name && "bg-muted",
                        )}
                      >
                        <input
                          type="radio"
                          name="close-reason"
                          className="size-4 shrink-0 accent-foreground"
                          checked={reasonName === reason.name}
                          onChange={() => setReasonName(reason.name)}
                        />
                        <span className="min-w-0">
                          <span className="block">{reason.label}</span>
                          <span className="block text-xs text-muted-foreground">
                            {reason.description}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {categoryId === "elsewhere" && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="close-target" className="text-xs">
                対応先（任意）
              </Label>
              <Input
                id="close-target"
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                placeholder="#123 または URL"
              />
            </div>
          )}
        </fieldset>

        <ApiErrorMessage message={commentError ?? error} />
        <DialogFooter>
          <Button variant="outline" disabled={isSubmitting} onClick={() => onOpenChange(false)}>
            キャンセル
          </Button>
          <Button disabled={!canSubmit} onClick={handleSubmit}>
            {isSubmitting ? "クローズ中..." : "クローズする"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
