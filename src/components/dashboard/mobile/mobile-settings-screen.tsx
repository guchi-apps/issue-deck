"use client";

import { useState } from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, X } from "lucide-react";

import { ClaudeUsageGauge } from "@/components/dashboard/claude-usage-gauge";
import { MobileReloadButton } from "@/components/dashboard/mobile/mobile-reload-button";
import { MobileDispatchStatusButton } from "@/components/dashboard/mobile/mobile-dispatch-status-button";
import { MobileNotificationButton } from "@/components/dashboard/mobile/mobile-notification-button";
import { UserAvatar } from "@/components/dashboard/user-avatar";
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
  SETTINGS_LIST_SECTIONS,
  SETTINGS_SECTION_GROUPS,
  SETTINGS_SECTIONS,
  type SettingsSectionKey,
} from "@/components/dashboard/settings/settings-sections";
import { SecretsSection } from "@/components/dashboard/settings/secrets-section";
import { StatusSection } from "@/components/dashboard/settings/status-section";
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

type MobileSettingsScreenProps = {
  /** 最初に開く区分（#5452）。開いたあとの切り替えには効かないので、変えるときは`key`で作り直す */
  initialSection?: SettingsSectionKey;
  /**
   * 設定の一覧から前の画面へ戻る（#1638）。フッターのタブから外し、ホームのヘッダーの
   * 歯車から開く画面になったため、区分の中だけでなくトップレベルにも戻る導線が要る。
   */
  onBack: () => void;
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
 * スマホの設定画面（#1539）。PCの設定ダイアログと**同じ`SETTINGS_SECTIONS`**を一覧にし、
 * タップで各区分へ入る。中身のコンポーネントもPCと共有しているため、片方だけ直して
 * 表示が食い違うことがない。器（一覧から区分へ入るか、左タブか）だけがPCと違う。
 */
export function MobileSettingsScreen({
  initialSection,
  onBack,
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
}: MobileSettingsScreenProps) {
  const [section, setSection] = useState<SettingsSectionKey | null>(initialSection ?? null);
  // 使用量・レート制限は「状態」を開いているあいだだけ取りに行く（#2022）
  const data = useSettingsData(true);
  const dispatch = useDispatchState(true);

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
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 items-center gap-2 border-b py-2 pr-2 pl-4">
        {/* 区分の中では一覧へ戻り、一覧では設定を閉じる（#1638・#5889）。
            戻る判定は選択中のキーで行う（見出しは全区分の定義から引く） */}
        <button
          type="button"
          onClick={() => (section !== null ? setSection(null) : onBack())}
          className="-ml-2 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
          aria-label={section !== null ? "戻る" : "閉じる"}
        >
          {section !== null ? <ChevronLeft className="size-5" /> : <X className="size-5" />}
        </button>
        <h1 className="flex-1 text-base font-semibold">{activeSection?.label ?? "設定"}</h1>
        <ClaudeUsageGauge variant="mobile" />
        <MobileDispatchStatusButton />
        {/* 通知ベル（#1772）。実行状況の右隣で全画面そろえる */}
        <MobileNotificationButton />
        {/* 画面の更新（#1681）。ホームのヘッダーから移した（#4107）。PWAにはブラウザの再読み込みが
            無いので、設定を開いた右上に置く */}
        <MobileReloadButton />
      </header>

      {/* 一覧は画面の端まで線で区切るため余白を持たず、区分の中だけ余白を付ける（#5889） */}
      <div className={cn("flex flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain", section !== null && "gap-4 p-4")}>
        {section === null && (
          <>
            {/* アカウント設定はアカウント名のカードを押して開く（#3744） */}
            <button
              type="button"
              onClick={() => setSection("account")}
              aria-label="アカウント設定"
              className="flex shrink-0 items-center gap-3 border-b px-4 py-3 text-left hover:bg-accent"
            >
              <UserAvatar
                login={currentUser?.login ?? "?"}
                image={currentUser?.image}
                className="size-10"
              />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">
                  {currentUser?.name ?? currentUser?.login}
                </p>
                <p className="truncate text-xs text-muted-foreground">@{currentUser?.login}</p>
              </div>
              <ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground" />
            </button>

            <div className="flex flex-col">
              {SETTINGS_SECTION_GROUPS.map((group) => <section key={group.label} aria-label={group.label}>
                <h2 className="border-b bg-muted px-4 py-1.5 text-xs font-semibold text-muted-foreground">{group.label}</h2>
                <ul className="flex flex-col">{group.keys.map((key) => {
                const item = SETTINGS_LIST_SECTIONS.find((candidate) => candidate.key === key);
                if (!item) return null;
                const Icon = item.icon;
                return (
                  <li key={item.key}>
                    <button
                      type="button"
                      onClick={() => setSection(item.key)}
                      className="flex w-full items-center gap-3 border-b px-4 py-3 text-left hover:bg-accent"
                    >
                      <Icon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0">
                        <span className="block text-sm font-medium">{item.label}</span>
                        <span className="block text-xs text-muted-foreground">
                          {item.description}
                        </span>
                      </span>
                      {alerts[item.key] ? (
                        <AlertTriangle className="ml-auto size-4 shrink-0 text-destructive" />
                      ) : (
                        <ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground" />
                      )}
                    </button>
                  </li>
                );
              })}</ul></section>)}
            </div>

            {/* バージョンは区分の中ではなく一覧の最下部へ。設定を開けば必ず目に入り、
                押すと更新履歴へ入る（#1764） */}
            <div className="mt-auto px-4 py-3">
              <AppVersionButton onClick={() => setSection("changelog")} />
            </div>
          </>
        )}

        {section === "account" && <AccountSection currentUser={currentUser} />}
        {section === "display" && (
          <div className="flex flex-col gap-5">
            <PostCreateDestinationSection />
            <CheckUserToastSection />
          </div>
        )}
        {section === "notification" && <NotificationSettingsSection />}
        {section === "secrets" && <SecretsSection dispatch={dispatch} />}
        {section === "repositories" && <RepositoryVisibilitySection repositories={repositories} onSetRepositoryHidden={onSetRepositoryHidden} onSetRepositoriesHidden={onSetRepositoriesHidden} onSetRepositoryIssueCreationExcluded={onSetRepositoryIssueCreationExcluded} onSetRepositoryBranchViewMode={onSetRepositoryBranchViewMode} layout="accordion" />}
        {section === "ai-models" && <AiModelSettingsSection {...settingsProps} />}
        {section === "execution" && <ExecutionControlSettingsSection {...settingsProps} />}
        {section === "automation" && <AutomationSettingsSection {...settingsProps} />}
        {section === "fleet" && (
          <FleetOpsSection
            fineGrainedTokens={data.fineGrainedTokens}
            sharedTokens={data.sharedTokens}
            expiringFineGrainedTokenCount={data.expiringFineGrainedTokenCount}
                  onDraftReviewGateIssue={onDraftReviewGateIssue}
                  creatableRepositoryNames={creatableRepositoryNames}
          />
        )}
        {section === "privacy" && <PrivacySection repositories={repositories} compact />}
        {section === "images" && <ImagesSection />}
        {section === "knowledge" && <KnowledgeSection compact />}
        {section === "status" && (
          <StatusSection
            githubStatus={data.githubStatus}
          />
        )}
        {section === "changelog" && <ChangelogSection />}
      </div>
    </div>
  );
}
