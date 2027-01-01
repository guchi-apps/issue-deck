"use client";

import { useCallback, useEffect, useState } from "react";
import { Rocket } from "lucide-react";

import { PublishConfirmDialog } from "@/components/dashboard/publish/publish-confirm-dialog";
import {
  PUBLISH_REVIEW_AI_SETTING,
  PublishReviewAiSelect,
  publishReviewModelOption,
} from "@/components/dashboard/publish/publish-review-ai-select";
import { PublishStatePill, publishScreenState } from "@/components/dashboard/publish/publish-repository-screen";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { startPublications, usePublishFlow } from "@/hooks/use-publish-flow";
import { supportsPublishFlow } from "@/lib/publish-flow/branch";
import { publishPendingChanges } from "@/lib/publish-flow/pending";
import type { BranchFlowRepository } from "@/types/branch-flow";

/** 選べない行の理由。空欄にすると、なぜ0件なのかが分からない（#5856） */
function rowNote({
  failed,
  unknown,
  selectable,
  state,
  pending,
}: {
  failed: boolean;
  unknown: boolean;
  selectable: boolean;
  state: ReturnType<typeof publishScreenState>;
  pending: number;
}): string {
  if (failed) return "取得できません";
  if (unknown) return "読み込み中...";
  if (selectable) return `未公開 ${pending}件`;
  if (state === "idle" && pending === 0) return "未公開なし";
  return "";
}

/**
 * ダイアログの1行。リポジトリごとに公開の状態を読み、公開前・変更ありで準備が揃っているものだけ選べる
 */
function BulkRow({
  repository,
  checked,
  onChange,
}: {
  repository: BranchFlowRepository;
  checked: boolean;
  onChange: (fullName: string, checked: boolean) => void;
}) {
  const flow = usePublishFlow(repository.repositoryFullName, !repository.deviceBuild);
  const pending = publishPendingChanges(repository).length;
  // ブランチ状況が無い間は未公開の件数が決まらないので、状態も選択も出さない（#5774）
  const unknown = flow.loadState !== "ready" || !repository.branchesLoaded;
  const state = publishScreenState(flow.view?.publication ?? null, pending);
  const blocked = flow.view?.blocked ?? null;
  const selectable = !unknown && blocked === null && state === "idle" && pending > 0;
  // 選べなくなった行は選択からも外す（#5743）。チェックの表示だけを消すと送信対象に残る
  const stale = checked && !selectable;
  useEffect(() => {
    if (stale) onChange(repository.repositoryFullName, false);
  }, [stale, onChange, repository.repositoryFullName]);
  const name = repository.repositoryFullName.split("/").at(-1);
  return (
    <li className="flex min-w-0 flex-col gap-1 border-b py-2 last:border-b-0">
      <div className="flex min-w-0 items-center gap-2">
        <input
          type="checkbox"
          aria-label={`${repository.repositoryFullName}を公開する`}
          disabled={!selectable}
          checked={selectable && checked}
          onChange={(event) => onChange(repository.repositoryFullName, event.target.checked)}
        />
        <span className="min-w-0 flex-1 truncate font-semibold">{name}</span>
        <span className="shrink-0 text-muted-foreground">
          {rowNote({ failed: flow.loadState === "failed", unknown, selectable, state, pending })}
        </span>
        {!unknown && <PublishStatePill state={state} />}
      </div>
      {!unknown && blocked && <p className="pl-5 break-words text-muted-foreground">{blocked}</p>}
    </li>
  );
}

/**
 * まとめて公開（#5715）。公開の対象のリポジトリのうち、公開前で変更のあるものを選んで
 * 1回で「公開する」を送る。版の上げ方は各リポジトリとも自動判定。
 * 対象のリポジトリが1つも無ければ出さない。
 */
export function PublishBulkButton({ repositories }: { repositories: BranchFlowRepository[] }) {
  const candidates = repositories.filter(
    (repository) => !repository.deviceBuild && supportsPublishFlow(repository.repositoryFullName),
  );
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [reviewModel, setReviewModel] = useState(PUBLISH_REVIEW_AI_SETTING);
  const [failures, setFailures] = useState<{ repositoryFullName: string; message: string }[]>([]);
  const handleChange = useCallback((fullName: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(fullName);
      else next.delete(fullName);
      return next;
    });
  }, []);
  if (candidates.length === 0) return null;

  // 選べるのは公開前で変更のある行だけで、選べなくなった行は`BulkRow`が選択から外す。
  // 一覧から消えたリポジトリは行が無いのでここで除く。押した後に状態が変わっていれば
  // サーバーが拒み、理由を下に出す
  const targets = candidates
    .map((repository) => repository.repositoryFullName)
    .filter((fullName) => selected.has(fullName));

  async function handlePublish() {
    setBusy(true);
    setFailures([]);
    const result = await startPublications(
      targets.map((repositoryFullName) => ({ repositoryFullName, bump: null, reviewModel: publishReviewModelOption(reviewModel) })),
    );
    setBusy(false);
    setFailures(result);
    if (result.length === 0) {
      setSelected(new Set());
      setOpen(false);
    }
  }

  return (
    <>
      <Button size="sm" variant="outline" className="h-8 shrink-0" onClick={() => setOpen(true)}>
        <Rocket className="size-3.5" aria-hidden />
        まとめて公開
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>まとめて公開</DialogTitle>
            <DialogDescription>
              公開前で未公開の変更があるアプリを選びます。版の上げ方は変更の内容から自動で決めます。
            </DialogDescription>
          </DialogHeader>
          <ul className="flex flex-col text-xs" aria-label="公開するアプリ">
            {candidates.map((repository) => (
              <BulkRow
                key={repository.repositoryFullName}
                repository={repository}
                checked={selected.has(repository.repositoryFullName)}
                onChange={handleChange}
              />
            ))}
          </ul>
          {failures.length > 0 && (
            <ul role="alert" className="flex flex-col gap-0.5 text-xs text-destructive">
              {failures.map((failure) => (
                <li key={failure.repositoryFullName} className="break-words">
                  {failure.repositoryFullName.split("/").at(-1)}: {failure.message}
                </li>
              ))}
            </ul>
          )}
          <DialogFooter>
            <Button size="sm" disabled={busy || targets.length === 0} onClick={() => {
                setReviewModel(PUBLISH_REVIEW_AI_SETTING);
                setConfirmOpen(true);
              }}
            >
              <Rocket className="size-3.5" aria-hidden />
              選んだ{targets.length}件を公開する
            </Button>
          </DialogFooter>
          <PublishConfirmDialog
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            title={`${targets.length}件を公開しますか？`}
            description="点検に合格すると、そのまま本番反映まで進みます。"
            rows={[
              {
                label: "公開するアプリ",
                value: (
                  <ul>
                    {targets.map((fullName) => (
                      <li key={fullName}>{fullName.split("/").at(-1)}</li>
                    ))}
                  </ul>
                ),
              },
              { label: "版", value: "変更の内容から自動で決定" },
            ]}
            disabled={busy || targets.length === 0}
            onConfirm={() => void handlePublish()}
          >
            <PublishReviewAiSelect repositoryFullNames={targets} value={reviewModel} onChange={setReviewModel} />
          </PublishConfirmDialog>
        </DialogContent>
      </Dialog>
    </>
  );
}
