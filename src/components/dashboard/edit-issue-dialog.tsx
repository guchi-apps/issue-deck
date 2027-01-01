"use client";

import { Bot, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ApiErrorMessage } from "@/components/dashboard/api-error-message";
import { BodyCleanupButton } from "@/components/dashboard/body-cleanup-button";
import { getRepoIssueSuggestions, MentionTextarea } from "@/components/dashboard/mention-textarea";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useIssueMutations } from "@/hooks/use-issue-mutations";
import { useIssueSuggest } from "@/hooks/use-issue-suggest";
import type { Issue } from "@/types/issue";

type EditIssueDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  issue: Issue | null;
  issues: Issue[];
  onUpdated: (issue: Issue) => void;
};

export function EditIssueDialog({ open, onOpenChange, issue, issues, onUpdated }: EditIssueDialogProps) {
  const { updateIssue, isSubmitting, error, setError } = useIssueMutations();

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [isImageUploading, setIsImageUploading] = useState(false);
  const issueSuggestions = useMemo(
    () => (issue ? getRepoIssueSuggestions(issues, issue.repositoryFullName) : []),
    [issues, issue],
  );
  const {
    isGenerating: isSuggesting,
    error: suggestError,
    notConfigured: suggestNotConfigured,
    generate: generateSuggestion,
  } = useIssueSuggest();
  /** 本文からのタイトル付け直し（#2986）。材料（本文）が要り、保存中・生成中は二重に押せない */
  const canRegenerateTitle = Boolean(body.trim()) && !isSubmitting && !isSuggesting;
  useEffect(() => {
    if (!open || !issue) return;
    // ダイアログを開くたびに対象Issueの最新値でフォームを初期化する。外部トリガー（開閉・対象切替）に
    // 同期する一度きりの処理であり、ループや連鎖的な再レンダリングは発生しない。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTitle(issue.title);
    setBody(issue.body);
    setIsImageUploading(false);
    setError(null);
  }, [open, issue, setError]);

  /**
   * 本文がまだ届いていない（一覧で外されたclosedのIssue。#3390）。このまま保存すると空の本文で
   * 上書きしてしまうので、届くまで本文の欄と保存を止める（届けば`issue`が差し替わる）
   */
  const bodyPending = Boolean(issue?.bodyOmitted);

  async function handleSubmit() {
    if (!issue || !title.trim() || bodyPending) return;
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      title,
      body,
    });
    if (updated) {
      onUpdated(updated);
      onOpenChange(false);
    }
  }

  /**
   * 「付け直す」（#2986）。内容（本文）を変えたあと、タイトルを本文に合わせてAIで再生成する。
   * 新規作成フォームの同名ボタンと違い、編集画面にはラベル・種別（issue/question）の概念が
   * 無いため、応答のうちタイトルだけを使う。
   */
  async function handleRegenerateTitle() {
    // 使うのはタイトルだけ。ラベルを渡すと、Jevを選んでいるときに使わない判定を呼んでしまう（#3245）
    const result = await generateSuggestion(body, [], { repository: issue?.repositoryFullName });
    if (!result) return;
    setTitle(result.title);
  }

  if (!issue) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg md:pointer-coarse:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            #{issue.number} を編集
          </DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <Label htmlFor="edit-issue-title">タイトル</Label>
              <Button
                variant="outline"
                size="xs"
                disabled={!canRegenerateTitle}
                onClick={handleRegenerateTitle}
              >
                {isSuggesting ? <Loader2 className="animate-spin" /> : <Bot />}
                付け直す
              </Button>
            </div>
            <Input
              id="edit-issue-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              autoFocus
            />
            {suggestNotConfigured && (
              <p className="text-xs text-muted-foreground">
                選択したAIモデルの認証情報が設定されていないため、自動では決められません。自分で入力してください。
              </p>
            )}
            {suggestError && <p className="text-xs text-destructive">{suggestError}</p>}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="edit-issue-body">本文</Label>
            {bodyPending ? (
              <p className="rounded-md border border-dashed px-3 py-6 text-center text-sm text-muted-foreground">
                {issue.bodyLoadFailed
                  ? "本文を読み込めませんでした。閉じて開き直してください。"
                  : "本文を読み込んでいます…"}
              </p>
            ) : (
              <>
                <MentionTextarea
                  id="edit-issue-body"
                  value={body}
                  onChange={setBody}
                  issueSuggestions={issueSuggestions}
                  onUploadingChange={setIsImageUploading}
                  repositoryFullName={issue.repositoryFullName}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      handleSubmit().catch(console.error);
                    }
                  }}
                  className="min-h-32"
                />
                <BodyCleanupButton value={body} onCleaned={setBody} repository={issue.repositoryFullName} />
              </>
            )}
          </div>

          <ApiErrorMessage message={error} />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            キャンセル
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={
              isSubmitting || isSuggesting || !title.trim() || isImageUploading || bodyPending
            }
          >
            {isSubmitting ? "保存中..." : "保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
