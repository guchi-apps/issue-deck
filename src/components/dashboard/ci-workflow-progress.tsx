"use client";

import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";

import { WorkflowRunProgressPanel } from "@/components/dashboard/workflow-run-progress-panel";
import { groupCiChecks, type CiCheckWithWorkflow, type CiWorkflowGroup } from "@/lib/ci-workflow-groups";
import { VERSION_TAG_CHECK_NAME } from "@/lib/publish-flow/types";
import { cn } from "@/lib/utils";
import { resolveCheckState } from "@/lib/workflow-run-progress";

/**
 * CIの内訳をワークフローごとに並べる（#6537）。PR一覧・PR詳細・公開画面で共通。
 *
 * 実行中・失敗のワークフローは開き、全成功は1行に畳む。**畳んでいる間は内訳を取りにいかない**
 * （`WorkflowRunProgressPanel`は開いている間だけ取得する）。
 */
export function CiWorkflowProgress({
  repositoryFullName,
  checks,
  runId = null,
  beforeVersionBump = false,
  className,
}: {
  repositoryFullName: string;
  checks: readonly CiCheckWithWorkflow[];
  /** チェックが空のときに、実行1本の内訳を出すためのrun */
  runId?: number | null;
  /** 新方式の公開の版上げ前。版タグ検査の失敗を合否に数えない */
  beforeVersionBump?: boolean;
  className?: string;
}) {
  if (checks.length === 0) {
    return (
      <WorkflowRunProgressPanel
        repositoryFullName={repositoryFullName}
        runId={runId}
        open
        title="CIの内訳"
        className={className}
      />
    );
  }
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)} data-testid="ci-workflow-progress">
      {groupCiChecks(checks, { beforeVersionBump }).map((group) => (
        <WorkflowGroup key={group.title} repositoryFullName={repositoryFullName} group={group} />
      ))}
    </div>
  );
}

function WorkflowGroup({ repositoryFullName, group }: { repositoryFullName: string; group: CiWorkflowGroup }) {
  // 利用者が押すまでは状態に追従する（実行中に開いた内訳が、終わった瞬間に勝手に畳まれないよう押下を優先）
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = group.checks.length > 0 && (toggled ?? (group.state === "failed" || group.state === "running"));
  const Icon = open ? ChevronDown : ChevronRight;
  const note = group.ignoredVersionTag
    ? `${VERSION_TAG_CHECK_NAME}は版上げ前は失敗が正常です（合否に数えません）`
    : null;

  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        disabled={group.checks.length === 0}
        onClick={() => setToggled(!open)}
        className="flex min-h-9 w-full flex-wrap items-center gap-x-2 rounded-md border bg-muted/40 px-3 py-1.5 text-left text-xs enabled:hover:bg-muted"
      >
        {group.checks.length > 0 && <Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden />}
        <span className="min-w-0 font-semibold break-words">{group.title}</span>
        {group.state === "done" && (
          <span className="text-green-700 dark:text-green-400">✓ {group.checks.length}件すべて完了</span>
        )}
        {group.state === "failed" && (
          <span className="text-destructive">
            ✕ {group.checks.some((check) => resolveCheckState(check) === "failure") ? "失敗" : "中止"}あり
          </span>
        )}
        {group.state === "running" && <span className="text-purple-700 dark:text-purple-300">実行中</span>}
      </button>
      {note && <p className="px-3 pt-1 text-[11px] text-muted-foreground">{note}</p>}
      {open && (
        <WorkflowRunProgressPanel
          repositoryFullName={repositoryFullName}
          runId={group.runId}
          open
          title={group.title}
          hideWorkflowName
          checks={group.checks}
          className="mt-1"
        />
      )}
    </div>
  );
}
