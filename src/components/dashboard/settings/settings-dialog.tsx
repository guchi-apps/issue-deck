"use client";

import { useState } from "react";
import { AlertTriangle, X } from "lucide-react";

import { AccountSection } from "@/components/dashboard/settings/account-section";
import { AppVersionButton } from "@/components/dashboard/settings/app-version-button";
import { ChangelogSection } from "@/components/dashboard/settings/changelog-section";
import {
  type AppSettingsValues,
} from "@/components/dashboard/settings/execution-settings-section";
import { AiModelSettingsSection } from "@/components/dashboard/settings/ai-model-settings-section";
import { AutomationSettingsSection } from "@/components/dashboard/settings/automation-settings-section";
import { ExecutionControlSettingsSection } from "@/components/dashboard/settings/execution-control-settings-section";
import { FleetOpsSection } from "@/components/dashboard/settings/fleet-ops-section";
import { ImagesSection } from "@/components/dashboard/settings/images-section";
import { KnowledgeSection } from "@/components/dashboard/settings/knowledge-section";
import { PrivacySection } from "@/components/dashboard/settings/privacy-section";
import { NotificationSettingsSection } from "@/components/dashboard/settings/notification-settings-section";
import { CheckUserToastSection } from "@/components/dashboard/settings/check-user-toast-section";
import { PostCreateDestinationSection } from "@/components/dashboard/settings/post-create-destination-section";
import { RepositoryVisibilitySection } from "@/components/dashboard/settings/repository-visibility-section";
import {
  DEFAULT_SETTINGS_SECTION,
  SETTINGS_SECTION_GROUPS,
  SETTINGS_LIST_SECTIONS,
  SETTINGS_SECTIONS,
  type SettingsSectionKey,
} from "@/components/dashboard/settings/settings-sections";
import { SecretsSection } from "@/components/dashboard/settings/secrets-section";
import { StatusSection } from "@/components/dashboard/settings/status-section";
import { UserAvatar } from "@/components/dashboard/user-avatar";
import { FULL_SCREEN_SETTINGS_CLASS } from "@/components/dashboard/settings/full-screen-settings";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useDispatchState } from "@/hooks/use-dispatch-state";
import { useSettingsData } from "@/hooks/use-settings-data";
import { groupSecretInputRequests, summarizeSecretRequests } from "@/lib/dispatch/secret-input";
import { cn } from "@/lib/utils";
import type {
  AppAiModel,
  ClaudeLocalModelSetting,
  ClaudeLocalModel,
  ClaudeModel,
  CodexModelSetting,
  CodexLocalModel,
  DefaultDispatchAgent,
  GithubActionsAgent,
  ModelPickEngine,
  PlanReviewAgent,
  AiExecutionProvider,
} from "@/lib/app-settings";
import type { BranchViewMode } from "@/lib/branch-view-visibility";
import type { ConnectedRepository } from "@/types/repository";
import type { ReviewGateIssueDraft } from "@/lib/review-gate-issue-draft";
import type { CurrentUser } from "@/types/user";
import { scrollToSetting } from "@/components/dashboard/settings/ai-model-layout";

type SettingsDialogProps = {
  /** 最初に開く区分（#5452）。開いたあとの切り替えには効かないので、変えるときは`key`で作り直す */
  initialSection?: SettingsSectionKey;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentUser: CurrentUser | null;
  autoRetryLimit: number;
  aiExecutionProvider?: AiExecutionProvider;
  aiProviderOverrides?: import("@/lib/execution-flow-settings").AiProviderOverrides;
  claudeModel: ClaudeModel;
  githubActionsAgent?: GithubActionsAgent;
  githubActionsCodexModel?: CodexLocalModel;
  claudeModelAssist: ClaudeModel;
  claudeLocalModel: ClaudeLocalModelSetting;
  codexModel: CodexModelSetting;
  defaultDispatchAgent?: DefaultDispatchAgent;
  planReviewAgentForClaude?: PlanReviewAgent;
  planReviewAgentForCodex?: PlanReviewAgent;
  planReviewClaudeModel?: ClaudeLocalModel;
  planReviewCodexModel?: CodexLocalModel;
  dispatchFailoverEnabled?: boolean;
  dispatchFailoverThresholdPercent?: number;
  appAiModel: AppAiModel;
  appAiModelReasoning: AppAiModel;
  modelPickEngine: ModelPickEngine;
  dispatchConcurrency: number;
  repositories: ConnectedRepository[];
  onSetRepositoryHidden: (repository: ConnectedRepository, hidden: boolean) => boolean | void | Promise<boolean | void>;
  onSetRepositoriesHidden: (repositories: ConnectedRepository[], hidden: boolean) => void;
  onSetRepositoryIssueCreationExcluded: (repository: ConnectedRepository, excluded: boolean) => boolean | void | Promise<boolean | void>;
  onSetRepositoryBranchViewMode: (
    repository: ConnectedRepository,
    mode: BranchViewMode,
  ) => boolean | void | Promise<boolean | void>;
  onUpdated: (values: AppSettingsValues) => void;
  onDraftReviewGateIssue?: (draft: ReviewGateIssueDraft) => void;
  creatableRepositoryNames?: readonly string[];
};

/**
 * PCの設定画面（#1539）。右上のアバターから開く全画面の表示（#5889）で、左のタブで区分を切り替える。
 *
 * **なぜ1枚にしたか。** 以前は「アカウントメニュー」から「アプリ設定」をさらに開く入れ子で、
 * 戻る導線が無く、内側のダイアログが幅384pxだったためリポジトリ一覧が読めなかった。
 * 区分の定義（`SETTINGS_SECTIONS`）はスマホの設定画面と共有している。
 */
export function SettingsDialog({
  initialSection,
  open,
  onOpenChange,
  currentUser,
  autoRetryLimit,
  aiExecutionProvider = "claude",
  aiProviderOverrides,
  claudeModel,
  githubActionsAgent = "claude",
  githubActionsCodexModel = "gpt-6.1-terra",
  claudeModelAssist,
  claudeLocalModel,
  codexModel,
  defaultDispatchAgent = "claude",
  planReviewAgentForClaude = "claude",
  planReviewAgentForCodex = "codex",
  planReviewClaudeModel = "sonnet",
  planReviewCodexModel = "gpt-6.1-terra",
  dispatchFailoverEnabled = true,
  dispatchFailoverThresholdPercent = 90,
  appAiModel,
  appAiModelReasoning,
  modelPickEngine,
  dispatchConcurrency,
  repositories,
  onSetRepositoryHidden,
  onSetRepositoriesHidden,
  onSetRepositoryIssueCreationExcluded,
  onSetRepositoryBranchViewMode,
  onUpdated,
  onDraftReviewGateIssue,
  creatableRepositoryNames,
}: SettingsDialogProps) {
  const [section, setSection] = useState<SettingsSectionKey>(initialSection ?? DEFAULT_SETTINGS_SECTION);
  // 使用量・レート制限は「状態」を開いているあいだだけ取りに行く（#2022）
  const data = useSettingsData(open);
  const dispatch = useDispatchState(open);

  const alerts: Partial<Record<SettingsSectionKey, boolean>> = {
    secrets: groupSecretInputRequests(dispatch.secretInputs).some(
      (group) => summarizeSecretRequests(group.requests).attention,
    ),
    fleet: data.hasExpiringFineGrainedToken,
    status: data.hasGithubIncident,
  };
  const activeSection = SETTINGS_SECTIONS.find((item) => item.key === section);
  const settingsProps = {
    autoRetryLimit, aiExecutionProvider, claudeModel, githubActionsAgent, githubActionsCodexModel, claudeModelAssist,
    claudeLocalModel, codexModel, defaultDispatchAgent, planReviewAgentForClaude,
    planReviewAgentForCodex, planReviewClaudeModel, planReviewCodexModel,
    dispatchFailoverEnabled, dispatchFailoverThresholdPercent, appAiModel, appAiModelReasoning,
    modelPickEngine, dispatchConcurrency, aiProviderOverrides, onUpdated,
    // 自動化区分から、AI・モデル区分の計画レビュー欄へ移る（#4139）
    onOpenPlanReviewSettings: () => {
      setSection("ai-models");
      setTimeout(() => scrollToSetting("plan-review-settings"), 50);
    },
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={FULL_SCREEN_SETTINGS_CLASS}
        showCloseButton={false}
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <DialogHeader className="shrink-0 flex-row items-center gap-2 border-b px-3 py-2.5">
          <DialogClose asChild>
            <Button variant="ghost" size="icon-sm" aria-label="閉じる">
              <X />
            </Button>
          </DialogClose>
          <DialogTitle>設定</DialogTitle>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 grid-cols-[11rem_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] lg:grid-cols-[14rem_minmax(0,1fr)]">
          <nav className="flex flex-col gap-0.5 overflow-y-auto border-r bg-muted/30 p-2">
            {/* アカウント設定は区分の一覧に並べず、アカウント名の行から開く（#3744） */}
            <button
              type="button"
              onClick={() => setSection("account")}
              aria-current={section === "account" ? "page" : undefined}
              aria-label="アカウント設定"
              className={cn(
                "mb-1.5 flex items-center gap-2 rounded-md border bg-background px-2 py-2 text-left",
                section === "account"
                  ? "border-primary ring-1 ring-primary"
                  : "hover:bg-accent",
              )}
            >
              <UserAvatar
                login={currentUser?.login ?? "?"}
                image={currentUser?.image}
                className="size-7 shrink-0"
              />
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">
                  {currentUser?.name ?? currentUser?.login}
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  アカウント設定
                </span>
              </span>
            </button>
            {SETTINGS_SECTION_GROUPS.map((group) => <div key={group.label} className="mb-1.5">
              <p className="px-2.5 pt-2 pb-1 text-[11px] font-semibold text-muted-foreground">{group.label}</p>
              {group.keys.map((key) => {
              const item = SETTINGS_LIST_SECTIONS.find((candidate) => candidate.key === key);
              if (!item) return null;
              const Icon = item.icon; const isActive = item.key === section;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setSection(item.key)}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "flex items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm",
                    isActive
                      ? "bg-background font-medium shadow-xs ring-1 ring-foreground/10"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  <Icon className="size-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                  {alerts[item.key] && (
                    <AlertTriangle className="ml-auto size-4 shrink-0 text-destructive" />
                  )}
                </button>
              );
            })}</div>)}

            {/* バージョンは区分の外（左タブの最下部）に常設する。どの区分を開いていても
                目に入り、押すと更新履歴へ入る（#1764） */}
            <div className="mt-auto border-t pt-1.5">
              <AppVersionButton onClick={() => setSection("changelog")} />
            </div>
          </nav>

          <div className="flex min-w-0 flex-col overflow-y-auto">
            {/* 全画面でも本文が横に間延びしないよう、中央寄せで幅を止める（#5889） */}
            <div className="mx-auto w-full max-w-4xl px-5 py-5 lg:px-8">
              <p className="mb-4 text-xs text-muted-foreground">{activeSection?.description}</p>
              {section === "account" && <AccountSection currentUser={currentUser} />}
              {section === "display" && (
                <div className="flex flex-col gap-5">
                  <PostCreateDestinationSection />
                  <CheckUserToastSection />
                </div>
              )}
              {section === "notification" && <NotificationSettingsSection />}
              {section === "secrets" && <SecretsSection dispatch={dispatch} />}
              {section === "repositories" && <RepositoryVisibilitySection repositories={repositories} onSetRepositoryHidden={onSetRepositoryHidden} onSetRepositoriesHidden={onSetRepositoriesHidden} onSetRepositoryIssueCreationExcluded={onSetRepositoryIssueCreationExcluded} onSetRepositoryBranchViewMode={onSetRepositoryBranchViewMode} />}
              {/* 3区分は切替時もマウントを維持し、保存前のフォーム入力を失わない。 */}
              <div hidden={section !== "ai-models"}><AiModelSettingsSection {...settingsProps} /></div>
              <div hidden={section !== "execution"}><ExecutionControlSettingsSection {...settingsProps} /></div>
              <div hidden={section !== "automation"}><AutomationSettingsSection {...settingsProps} /></div>
              {section === "fleet" && (
                <FleetOpsSection
                  fineGrainedTokens={data.fineGrainedTokens}
                  sharedTokens={data.sharedTokens}
                  expiringFineGrainedTokenCount={data.expiringFineGrainedTokenCount}
                  onDraftReviewGateIssue={onDraftReviewGateIssue}
                  creatableRepositoryNames={creatableRepositoryNames}
                />
              )}
              {section === "privacy" && <PrivacySection repositories={repositories} />}
              {section === "images" && <ImagesSection />}
              {section === "knowledge" && <KnowledgeSection />}
        {section === "status" && (
                <StatusSection
                  githubStatus={data.githubStatus}
                />
              )}
              {section === "changelog" && <ChangelogSection />}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
