"use client";

import { Check, CircleAlert, Tags, X } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useIssueMutations } from "@/hooks/use-issue-mutations";
import { isAttentionLabel, matchStatusStep, STATUS_STEP_MAX } from "@/lib/issue-status";
import { getLabelBadgeStyle, getLabelDotStyle } from "@/lib/label-color";
import { cn } from "@/lib/utils";
import type { Issue, IssueLabel } from "@/types/issue";

type IssueLabelEditorProps = {
  issue: Issue;
  /** リポジトリに定義されているラベル（`useIssueRepoMeta`の結果） */
  repoLabels: IssueLabel[];
  isLoading: boolean;
  /** 親がIssueを更新中で、操作を止めたいとき */
  disabled?: boolean;
  onIssueUpdated: (issue: Issue) => void;
};

/**
 * Issue詳細のラベル欄（#5924）。付いているラベルは表示だけにし、付け外しは一覧ダイアログで
 * まとめて選んで「変更する」の1回で保存する。PCのプロパティパネルとスマホの折りたたみで共用する。
 */
export function IssueLabelEditor({
  issue,
  repoLabels,
  isLoading,
  disabled = false,
  onIssueUpdated,
}: IssueLabelEditorProps) {
  const { updateIssue, isSubmitting, error, setError } = useIssueMutations();
  const [isOpen, setIsOpen] = useState(false);
  /**
   * 利用者が触ったラベルの「付いていてほしいか」だけを持つ。選択の全体を持たないのは、
   * 開いている間にエージェントが付け外ししたラベルを、保存で巻き戻さないため。
   */
  const [changes, setChanges] = useState<ReadonlyMap<string, boolean>>(new Map());

  const current = new Set(issue.labels.map((label) => label.name));
  const added = [...changes].filter(([name, on]) => on && !current.has(name)).map(([n]) => n);
  const removed = [...changes].filter(([name, on]) => !on && current.has(name)).map(([n]) => n);
  const hasChanges = added.length > 0 || removed.length > 0;

  // リポジトリの一覧に無いラベルが付いていても、外せるように末尾へ足す
  const options = [
    ...repoLabels,
    ...issue.labels.filter((label) => !repoLabels.some((repo) => repo.name === label.name)),
  ];

  function handleOpenChange(open: boolean) {
    // 保存中は閉じない（結果と失敗の理由を見届けられなくなる）
    if (isSubmitting) return;
    if (open) {
      setChanges(new Map());
      setError(null);
    }
    setIsOpen(open);
  }

  function toggle(name: string) {
    setChanges((prev) => {
      const next = new Map(prev);
      const checked = !(next.get(name) ?? current.has(name));
      // 元の状態へ戻したら「触っていない」扱いに戻す
      if (checked === current.has(name)) next.delete(name);
      else next.set(name, checked);
      return next;
    });
  }

  async function submit() {
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      labels: [...[...current].filter((name) => !removed.includes(name)), ...added],
    });
    if (!updated) return;
    onIssueUpdated(updated);
    setIsOpen(false);
  }

  return (
    <div className="flex flex-col items-start gap-2">
      {issue.labels.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {issue.labels.map((label) => {
            const step = matchStatusStep(label.name);
            return (
              <span
                key={label.name}
                className="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs ring-1 ring-inset ring-border"
                style={getLabelBadgeStyle(label.color)}
                title={step ? `${label.name}（ステップ${step}/${STATUS_STEP_MAX}）` : undefined}
              >
                {isAttentionLabel(label.name) && (
                  <CircleAlert className="size-3 shrink-0" aria-hidden="true" />
                )}
                {step && (
                  <span
                    className="h-1.5 w-5 overflow-hidden rounded-full bg-border"
                    aria-hidden="true"
                  >
                    <span
                      className="block h-full rounded-full"
                      style={{
                        width: `${(step / STATUS_STEP_MAX) * 100}%`,
                        backgroundColor: label.color,
                      }}
                    />
                  </span>
                )}
                {label.name}
              </span>
            );
          })}
        </div>
      )}

      <Dialog open={isOpen} onOpenChange={handleOpenChange}>
        <DialogTrigger asChild>
          <Button variant="outline" size="sm" className="max-md:h-11 max-md:w-full" disabled={disabled}>
            <Tags aria-hidden="true" />
            ラベルを変更
          </Button>
        </DialogTrigger>
        {/* スマホは画面下からのシート、md以上は中央のダイアログ */}
        <DialogContent
          showCloseButton={false}
          className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 max-md:top-auto max-md:bottom-0 max-md:left-0 max-md:max-w-full max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none sm:max-w-full md:max-w-md"
        >
          <div className="flex items-center justify-between gap-2 border-b py-1.5 pr-1.5 pl-4">
            <div className="min-w-0">
              <DialogTitle>ラベルを変更</DialogTitle>
              <DialogDescription className="mt-1 truncate text-xs">
                #{issue.number} {issue.repositoryFullName}
              </DialogDescription>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="size-11 shrink-0"
              aria-label="閉じる"
              disabled={isSubmitting}
              onClick={() => handleOpenChange(false)}
            >
              <X />
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain max-md:pb-[env(safe-area-inset-bottom)]">
            {options.map((label) => {
              const checked = changes.get(label.name) ?? current.has(label.name);
              return (
                <button
                  key={label.name}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  aria-label={label.name}
                  disabled={isSubmitting}
                  onClick={() => toggle(label.name)}
                  className="flex min-h-12 w-full items-start gap-3 border-b px-4 py-2.5 text-left last:border-b-0 hover:bg-accent disabled:opacity-50"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded border",
                      checked && "border-primary bg-primary text-primary-foreground",
                    )}
                  >
                    {checked && <Check className="size-3.5" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 break-all">
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={getLabelDotStyle(label.color)}
                      />
                      {label.name}
                    </span>
                    {label.description && (
                      <span className="block pl-3.5 text-xs text-muted-foreground">
                        {label.description}
                      </span>
                    )}
                  </span>
                  {added.includes(label.name) && (
                    <span className="shrink-0 text-xs text-emerald-600">追加</span>
                  )}
                  {removed.includes(label.name) && (
                    <span className="shrink-0 text-xs text-destructive">外す</span>
                  )}
                </button>
              );
            })}
            {(isLoading || options.length === 0) && (
              <p className="px-4 py-3 text-sm text-muted-foreground">
                {isLoading ? "読み込み中..." : "ラベルがありません"}
              </p>
            )}
          </div>

          {(hasChanges || error) && (
            <div className="border-t bg-muted/50 px-4 pt-2.5 pb-3 max-md:pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
              {error && (
                <p role="alert" className="mb-2 text-xs text-destructive">
                  {error}
                </p>
              )}
              {hasChanges && (
                <p className="mb-2 text-xs text-muted-foreground">
                  追加 {added.length}件<span className="ml-3">外す {removed.length}件</span>
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button
                  variant="outline"
                  className="max-md:h-11 max-md:flex-1"
                  disabled={isSubmitting}
                  onClick={() => handleOpenChange(false)}
                >
                  キャンセル
                </Button>
                {hasChanges && (
                  <Button className="max-md:h-11 max-md:flex-1" disabled={isSubmitting} onClick={submit}>
                    {isSubmitting ? "変更中..." : "変更する"}
                  </Button>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
