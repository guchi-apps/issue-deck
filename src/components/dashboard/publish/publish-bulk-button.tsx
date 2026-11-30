"use client";

import { useCallback, useEffect, useState } from "react";
import { Rocket } from "lucide-react";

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

/** ダイアログの1行。リポジトリごとに公開の状態を読み、公開前で変更があるものだけ選べる */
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
  const selectable = !unknown && flow.hidesLegacy && state === "idle" && pending > 0;
  // 選べなくなった行は選択からも外す（#5743）。チェックの表示だけを消すと送信対象に残る
  const stale = checked && !selectable;
  useEffect(() => {
    if (stale) onChange(repository.repositoryFullName, false);
  }, [stale, onChange, repository.repositoryFullName]);
  if (flow.loadState === "ready" && !flow.hidesLegacy) return null;
  return (
    <li className="flex min-w-0 items-center gap-2 border-b py-2 last:border-b-0">
      <input
        type="checkbox"
        aria-label={`${repository.repositoryFullName}を公開する`}
        disabled={!selectable}
        checked={selectable && checked}
        onChange={(event) => onChange(repository.repositoryFullName, event.target.checked)}
      />
      <span className="min-w-0 flex-1 truncate font-semibold">{repository.repositoryFullName.split("/").at(-1)}</span>
      <span className="shrink-0 text-muted-foreground">
        {flow.loadState === "failed" ? "取得できません" : unknown ? "読み込み中..." : selectable ? `未公開 ${pending}件` : ""}
      </span>
      {!unknown && <PublishStatePill state={state} />}
    </li>
  );
}

/**
 * まとめて公開（#5715）。新方式に切り替えたリポジトリのうち、公開前で変更のあるものを選んで
 * 1回で「公開する」を送る。版の上げ方は各リポジトリとも自動判定（1件ずつ選ぶときはリポジトリの画面から）。
 * 新方式のリポジトリが1つも無ければ出さない。
 */
export function PublishBulkButton({ repositories }: { repositories: BranchFlowRepository[] }) {
  const candidates = repositories.filter(
    (repository) => !repository.deviceBuild && supportsPublishFlow(repository.repositoryFullName),
  );
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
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
    if (!window.confirm(`選んだ${targets.length}件を本番へ公開しますか？点検に合格すると、そのまま本番反映まで進みます。`)) return;
    setBusy(true);
    setFailures([]);
    const result = await startPublications(targets.map((repositoryFullName) => ({ repositoryFullName, bump: null })));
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
            <Button size="sm" disabled={busy || targets.length === 0} onClick={() => void handlePublish()}>
              <Rocket className="size-3.5" aria-hidden />
              選んだ{targets.length}件を公開する
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
