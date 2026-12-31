import { Archive, ArrowRightLeft, FolderGit2, Lock } from "lucide-react";
import { useRef, useState } from "react";

import { IssueLabelEditor } from "@/components/dashboard/issue-label-editor";
import { IssueProgressSelect } from "@/components/dashboard/issue-progress-select";
import {
  moveDestinationRepositories,
  MoveIssueDialog,
} from "@/components/dashboard/move-issue-dialog";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useScrollToTop } from "@/hooks/use-scroll-to-top";
import { useIssueMutations } from "@/hooks/use-issue-mutations";
import { useIssueRepoMeta } from "@/hooks/use-issue-repo-meta";
import { formatDateTimeFull } from "@/lib/format-date-time";
import type { Issue } from "@/types/issue";
import type { ConnectedRepository } from "@/types/repository";

type IssuePropertiesPanelProps = {
  issue: Issue;
  repositories: ConnectedRepository[];
  onIssueUpdated: (issue: Issue) => void;
  /** 「Issueを移動」の成功後。移動でIDが変わるため、`onIssueUpdated`ではなく移動元・移動先を両方渡す（#3145） */
  onIssueMoved: (source: Issue, moved: Issue) => void;
};

export function IssuePropertiesPanel({
  issue,
  repositories,
  onIssueUpdated,
  onIssueMoved,
}: IssuePropertiesPanelProps) {
  const { labels: repoLabels, assignees: repoAssignees, isLoading: isMetaLoading } =
    useIssueRepoMeta(issue.repositoryFullName);
  const { updateIssue, isSubmitting } = useIssueMutations();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  useScrollToTop(scrollContainerRef, issue.id);
  const [isMoveDialogOpen, setIsMoveDialogOpen] = useState(false);
  const canMove = moveDestinationRepositories(repositories, issue.repositoryFullName).length > 0;

  async function handleAssigneeChange(login: string | null) {
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      assignee: login,
    });
    if (updated) onIssueUpdated(updated);
  }

  return (
    <div ref={scrollContainerRef} className="flex h-full flex-col gap-6 overflow-y-auto p-4 text-sm">
      {/* 進捗（`Issue.projectStatus`）。中身と注記は`IssueProgressSelect`が持ち、
          スマホのプロパティ折りたたみと同じものを使う（#1350・#1920） */}
      <section>
        <IssueProgressSelect issue={issue} onIssueUpdated={onIssueUpdated} />
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold text-muted-foreground">ラベル</h3>
        <IssueLabelEditor
          key={issue.id}
          issue={issue}
          repoLabels={repoLabels}
          isLoading={isMetaLoading}
          disabled={isSubmitting}
          onIssueUpdated={onIssueUpdated}
        />
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold text-muted-foreground">担当者</h3>
        <Select
          value={issue.assignee?.login ?? "__none__"}
          onValueChange={(value) => handleAssigneeChange(value === "__none__" ? null : value)}
        >
          <SelectTrigger className="w-full" disabled={isMetaLoading || isSubmitting}>
            <SelectValue placeholder="担当者を選択" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__none__">未設定</SelectItem>
            {repoAssignees.map((login) => (
              <SelectItem key={login} value={login}>
                {login}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </section>

      {/* 詳細のヘッダーからは日付を外し、ここへ集約した（#1577）。両方に出すと狭いペインで
          メタ情報が2行に折り返すだけの重複になる。ヘッダーには相対時刻の「更新」だけが残る */}
      <section>
        <h3 className="mb-2 text-xs font-semibold text-muted-foreground">日付</h3>
        <dl className="flex flex-col gap-1 text-sm">
          <div className="flex items-center justify-between gap-2">
            <dt className="text-muted-foreground">作成日</dt>
            <dd>{formatDateTimeFull(issue.createdAt)}</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className="text-muted-foreground">更新日</dt>
            <dd>{formatDateTimeFull(issue.updatedAt)}</dd>
          </div>
        </dl>
      </section>

      {issue.milestone && (
        <section>
          <h3 className="mb-2 text-xs font-semibold text-muted-foreground">マイルストーン</h3>
          <div className="flex items-center justify-between text-sm">
            <span>{issue.milestone.name}</span>
            <span className="text-xs text-muted-foreground">{issue.milestone.progressPercent}%</span>
          </div>
          <Progress value={issue.milestone.progressPercent} className="mt-1.5 h-1.5" />
        </section>
      )}

      <section>
        <h3 className="mb-2 text-xs font-semibold text-muted-foreground">関連するリポジトリ</h3>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <FolderGit2 className="size-4 text-muted-foreground" />
            {issue.repositoryFullName}
            {issue.repositoryArchived && (
              <Archive className="size-3.5 text-muted-foreground" aria-label="アーカイブ済み" />
            )}
            {issue.repositoryPrivate && (
              <Lock className="size-3.5 text-muted-foreground" aria-label="プライベート" />
            )}
          </div>
          {canMove && (
            <Button
              variant="outline"
              size="xs"
              onClick={() => setIsMoveDialogOpen(true)}
            >
              <ArrowRightLeft />
              移動
            </Button>
          )}
        </div>
      </section>

      <MoveIssueDialog
        open={isMoveDialogOpen}
        onOpenChange={setIsMoveDialogOpen}
        issue={issue}
        repositories={repositories}
        onMoved={(moved) => onIssueMoved(issue, moved)}
      />
    </div>
  );
}
