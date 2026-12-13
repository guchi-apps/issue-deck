import {
  agentLabel as agentShortLabel,
  agentToolLabel,
  assertNeverAgent,
  type AgentId,
} from "@/lib/agents/registry";
import {
  REVIEW_DEEPSEEK_OFF,
  REVIEW_DEEPSEEK_TARGET_OPTIONS,
  describeReviewDeepSeekModel,
  type ReviewDeepSeekSetting,
} from "@/lib/review-deepseek";
import {
  AI_PROVIDER_INHERIT,
  APP_AI_MODEL_OPTIONS,
  APP_AI_MODEL_REASONING_DEFAULT,
  CODEX_MODEL_DEFAULT,
  CODEX_REASONING_EFFORT_DEFAULT,
  appAiProvider,
  type AppAiProvider,
  parseAppAiModel,
  parseDefaultDispatchAgent,
  resolveAppAiModel,
  MODEL_PICK_SETTING,
  describeClaudeModel,
  describeCodexModel,
  type AppAiModel,
  type ClaudeLocalModel,
  type ClaudeLocalModelSetting,
  type ClaudeModel,
  type CodexLocalModel,
  type CodexModel,
  type CodexModelSetting,
  type CodexReasoningEffort,
  type DefaultDispatchAgent,
  type GithubActionsAgent,
  type ModelPickEngine,
  type PlanReviewAgent,
  resolvePlanReviewAgent,
} from "@/lib/app-settings";

/** 設定画面が表示する、利用者の処理単位の実行経路。実行側の既定値は app-settings の定数から読む。 */
export type ExecutionFlow = {
  group: "計画" | "実装" | "レビュー" | "修復" | "アプリ内AI" | "判定";
  name: string;
  location: string;
  agent: string;
  model: string;
  source: string;
  sourceId?: string;
  setting?: string;
  reasoningEffort?: string;
  note?: string;
};

export type ExecutionFlowSettings = {
  claudeModel: ClaudeModel;
  githubActionsAgent: GithubActionsAgent;
  githubActionsCodexModel: CodexLocalModel;
  workflowClaudeModel?: ClaudeModel;
  workflowCodexModel?: CodexModel;
  workflowCodexReasoningEffort?: CodexReasoningEffort;
  claudeModelAssist: ClaudeModel;
  claudeLocalModel: ClaudeLocalModelSetting;
  codexModel: CodexModelSetting;
  planReviewAgentForClaude: PlanReviewAgent;
  planReviewAgentForCodex: PlanReviewAgent;
  planReviewClaudeModel: ClaudeLocalModel;
  planReviewCodexModel: CodexLocalModel;
  appAiModel: AppAiModel;
  appAiModelReasoning: AppAiModel;
  modelPickEngine: ModelPickEngine;
  /** 公開リポジトリのレビューをDeepSeekで実行する設定（#6290）。読み込み前・未指定は行を出さない */
  reviewDeepSeek?: ReviewDeepSeekSetting;
};

/** 公開リポジトリのレビューをDeepSeekで実行する設定が有効なときだけ1行出す（#6290） */
function reviewDeepSeekFlows(setting: ReviewDeepSeekSetting | undefined) {
  if (!setting || setting.model === REVIEW_DEEPSEEK_OFF || setting.targets.length === 0) return [];
  const targets = REVIEW_DEEPSEEK_TARGET_OPTIONS.filter((option) => setting.targets.includes(option.value))
    .map((option) => option.label)
    .join("・");
  return [{
    group: "レビュー" as const, name: `公開リポジトリの${targets}`, location: "DeskMini",
    agent: "Claude Code（DeepSeek API）", model: describeReviewDeepSeekModel(setting.model),
    source: "公開リポジトリのレビュー設定", sourceId: "review-deepseek-settings",
    note: "公開と確かめられたリポジトリだけをDeepSeekで実行します。非公開リポジトリと、全体レビューで非公開の連携資料がある回は、それぞれのレビューの設定どおりClaudeで実行します。",
  }];
}

function appAiModelLabel(model: AppAiModel) {
  return APP_AI_MODEL_OPTIONS.find((option) => option.value === model)?.label ?? model;
}

// 種別ごとの設定列を読み分ける関数は`switch`＋`assertNeverAgent`で書く（#5720）。種別を足すと
// ここが型エラーになり、表示する列を決める場所が漏れない
function actionsAgent(settings: ExecutionFlowSettings) {
  const agent = settings.githubActionsAgent;
  switch (agent) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex Action";
    default:
      return assertNeverAgent(agent);
  }
}

function actionsModel(settings: ExecutionFlowSettings) {
  const agent = settings.githubActionsAgent;
  switch (agent) {
    case "claude":
      return describeClaudeModel(settings.claudeModel);
    case "codex":
      return describeCodexModel(settings.githubActionsCodexModel);
    default:
      return assertNeverAgent(agent);
  }
}

/** 質問回答・Issue分割のモデルと設定元。Claudeだけ専用の設定（`claudeModelAssist`）を持つ */
function actionsAssist(settings: ExecutionFlowSettings): { model: string; source: string } {
  const agent = settings.githubActionsAgent;
  switch (agent) {
    case "claude":
      return { model: describeClaudeModel(settings.claudeModelAssist), source: "質問・Issue分割設定" };
    case "codex":
      return { model: actionsModel(settings), source: "GitHub Actions 共通設定" };
    default:
      return assertNeverAgent(agent);
  }
}

function localModel(setting: ClaudeLocalModelSetting | CodexModelSetting, agent: AgentId) {
  if (setting === MODEL_PICK_SETTING) return "おまかせ（実装開始時に判定）";
  switch (agent) {
    case "claude":
      return describeClaudeModel(setting as ClaudeModel);
    case "codex":
      return describeCodexModel(setting as never);
    default:
      return assertNeverAgent(agent);
  }
}

function planReviewModel(settings: ExecutionFlowSettings, agent: PlanReviewAgent) {
  switch (agent) {
    case "claude":
      return describeClaudeModel(settings.planReviewClaudeModel);
    case "codex":
      return describeCodexModel(settings.planReviewCodexModel);
    default:
      return assertNeverAgent(agent);
  }
}

/**
 * アプリ内AIはGPT系を選ぶとサブPCのCodex CLI（ChatGPTサブスク枠）で動く（#4143・#5067）。
 * OpenAI API（従量課金）は使わず、Codexが失敗してもClaudeへは戻さない。
 */
const APP_AI_RUNTIMES: Record<AppAiProvider, { agent: string; location: string; note?: string }> = {
  anthropic: { agent: "Anthropic API", location: "IssueDeckサーバー" },
  openai: {
    agent: "Codex CLI（ChatGPTサブスク）",
    location: "DeskMini",
    note: "GPT系はOpenAI APIを使わず、DeskMiniのCodex CLI（ChatGPTサブスク枠）で実行します。Codexが使えないときはエラーを表示し、Claudeへは切り替えません。",
  },
  deepseek: {
    agent: "DeepSeek API",
    location: "IssueDeckサーバー",
    note: "DeepSeekへ送るのは、公開リポジトリが対象だと確かめられた呼び出しだけです。それ以外はClaudeの既定モデルで実行します。",
  },
};

function appAiRuntime(model: AppAiModel) {
  return APP_AI_RUNTIMES[appAiProvider(model)];
}
/**
 * 画面専用の文言を各フォームへ散らさず、保存前の値から現在の実効設定を組み立てる。
 * Actions の修復系はモデル入力を受け取らないため、CLI の既定と明示して推測表示を避ける。
 */
export function resolveExecutionFlows(settings: ExecutionFlowSettings): ExecutionFlow[] {
  const workflowClaudeModel = settings.workflowClaudeModel ?? "auto";
  const workflowCodexModel = settings.workflowCodexModel ?? "auto";
  const workflowCodexReasoningEffort = settings.workflowCodexReasoningEffort ?? "default";
  const localClaudeNote = settings.claudeLocalModel === MODEL_PICK_SETTING
    ? `候補: Sonnet 5.5 / Opus 5.5 / Fable 5.2。ダイアログを経由しない起動は ${describeClaudeModel("sonnet")} にフォールバックします。`
    : undefined;
  const localCodexNote = settings.codexModel === MODEL_PICK_SETTING
    ? `候補: GPT-6.2 Astra / GPT-6.2 Sol / GPT-6.1 Terra / GPT-6 Luna。ダイアログを経由しない起動は ${describeCodexModel(CODEX_MODEL_DEFAULT)} にフォールバックします。`
    : undefined;
  const actionFlow = (name: string): ExecutionFlow => ({
    group: "計画",
    name,
    location: "GitHub Actions",
    agent: actionsAgent(settings),
    model: actionsModel(settings),
    source: "GitHub Actions 共通設定",
    sourceId: "github-actions-settings",
  });

  // 推論の機能はどれもDeepSeekへ送らない（#6298）ので、実際に動くClaudeの既定モデルを表示する
  const reasoningIsDeepSeek = appAiProvider(settings.appAiModelReasoning) === "deepseek";
  const reasoningModel = reasoningIsDeepSeek ? APP_AI_MODEL_REASONING_DEFAULT : settings.appAiModelReasoning;

  return [
    actionFlow("計画作成（無人実行）"),
    {
      group: "計画", name: "計画作成（DeskMini）", location: "DeskMini", agent: "Claude Code",
      model: localModel(settings.claudeLocalModel, "claude"), source: "DeskMini Claude 設定", sourceId: "subpc-model-settings", note: localClaudeNote,
    },
    {
      group: "計画", name: "計画作成（DeskMini）", location: "DeskMini", agent: "Codex CLI",
      model: localModel(settings.codexModel, "codex"), source: "DeskMini Codex 設定", sourceId: "subpc-model-settings", note: localCodexNote,
    },
    ...(["Claude Codeで開始後", "Codex CLIで開始後"] as const).map((name, index) => {
      const agent = index === 0 ? settings.planReviewAgentForClaude : settings.planReviewAgentForCodex;
      return {
        group: "計画" as const, name: `自動計画レビュー（${name}）`, location: "DeskMini",
        agent: agentToolLabel(agent), model: planReviewModel(settings, agent),
        source: "計画レビュー設定", sourceId: "plan-review-settings",
      };
    }),
    {
      group: "実装", name: "通常実装・追加修正（無人実行）", location: "GitHub Actions",
      agent: actionsAgent(settings), model: actionsModel(settings), source: "GitHub Actions 共通設定", sourceId: "github-actions-settings",
    },
    {
      group: "実装", name: "通常実装・セッション継続（Claude）", location: "DeskMini", agent: "Claude Code",
      model: localModel(settings.claudeLocalModel, "claude"), source: "DeskMini Claude 設定", sourceId: "subpc-model-settings", note: localClaudeNote,
    },
    {
      group: "実装", name: "通常実装・セッション継続（Codex）", location: "DeskMini", agent: "Codex CLI",
      model: localModel(settings.codexModel, "codex"), source: "DeskMini Codex 設定", sourceId: "subpc-model-settings", note: localCodexNote,
    },
    {
      group: "実装", name: "質問回答・Issue分割", location: "GitHub Actions", agent: actionsAgent(settings),
      ...actionsAssist(settings), sourceId: "github-actions-settings",
    },
    ...reviewDeepSeekFlows(settings.reviewDeepSeek),
    {
      group: "レビュー", name: "PRコードレビュー（Claude）", location: "GitHub Actions", agent: "Claude Code",
      model: describeClaudeModel(workflowClaudeModel), source: "PRレビュー・修復設定", setting: workflowClaudeModel === "auto" ? "デフォルト継承" : describeClaudeModel(workflowClaudeModel), sourceId: "workflow-model-settings",
    },
    {
      group: "レビュー", name: "PRコードレビュー（Codex）", location: "DeskMini", agent: "Codex CLI",
      model: describeCodexModel(workflowCodexModel), source: "PRレビュー・修復設定", setting: workflowCodexModel === "auto" ? "デフォルト継承" : describeCodexModel(workflowCodexModel), reasoningEffort: workflowCodexReasoningEffort === "default" ? "デフォルト継承" : workflowCodexReasoningEffort, sourceId: "workflow-model-settings",
    },
    {
      group: "修復", name: "レビュー指摘修正（Claude）・CI自動修正・コンフリクト解消・PR repair", location: "GitHub Actions", agent: "Claude Code",
      model: describeClaudeModel(workflowClaudeModel), source: "PRレビュー・修復設定", setting: workflowClaudeModel === "auto" ? "デフォルト継承" : describeClaudeModel(workflowClaudeModel), sourceId: "workflow-model-settings", note: "Claude実装のレビュー指摘修正と、CI自動修正・コンフリクト解消・PR repairで共有します。",
    },
    {
      group: "修復", name: "レビュー指摘修正（Codex）", location: "DeskMini", agent: "Codex CLI",
      model: describeCodexModel(workflowCodexModel), source: "PRレビュー・修復設定", setting: workflowCodexModel === "auto" ? "デフォルト継承" : describeCodexModel(workflowCodexModel), reasoningEffort: workflowCodexReasoningEffort === "default" ? "デフォルト継承" : workflowCodexReasoningEffort, sourceId: "workflow-model-settings", note: "Codexで実装したIssueのレビュー指摘を、DeskMiniのChatGPT購読認証で修正します。APIキーは不要です。",
    },
    {
      group: "アプリ内AI", name: "要約・検索・文章整理・Issue作成補助・手作業アシスタント", location: appAiRuntime(settings.appAiModel).location,
      agent: appAiRuntime(settings.appAiModel).agent, model: appAiModelLabel(settings.appAiModel), source: "アプリ内AI設定", sourceId: "app-ai-settings",
      note: appAiProvider(settings.appAiModel) === "openai"
        ? `${appAiRuntime(settings.appAiModel).note}画像からの変更内容の抽出も、画像をDeskMiniへ渡してCodex CLIで読み取ります（画像は処理が終われば消えます）。`
        : appAiRuntime(settings.appAiModel).note,
    },
    {
      group: "アプリ内AI", name: "新規アプリ相談・手作業の修正提案・全体レビューの判断の推奨・iOSウィジェットの見本図", location: appAiRuntime(reasoningModel).location,
      agent: appAiRuntime(reasoningModel).agent, model: appAiModelLabel(reasoningModel), source: "アプリ内AI（推論）設定", sourceId: "app-ai-settings",
      note: reasoningIsDeepSeek
        ? "これらの機能は非公開の情報を含みうるためDeepSeekへは送らず、Claudeの既定モデルで実行します。"
        : appAiRuntime(reasoningModel).note,
    },
    {
      group: "判定", name: "おまかせのモデル選択・Issueラベル判定", location: settings.modelPickEngine === "jev" ? "TypeSafe" : appAiRuntime(settings.appAiModel).location,
      agent: settings.modelPickEngine === "jev" ? "Jev" : appAiRuntime(settings.appAiModel).agent, model: settings.modelPickEngine === "jev" ? "Jev（候補から判定）" : appAiModelLabel(settings.appAiModel),
      source: "判定に使うAI設定", sourceId: "model-pick-settings",
      note: settings.modelPickEngine === "jev"
        ? "Jevが利用できない場合はアプリ内AIで判定します。"
        : appAiProvider(settings.appAiModel) === "openai"
          ? "GPT系ではラベル判定をCodex CLIで行います。モデル選択は起動を待たせないよう、Codexを呼ばずにルール（Issueの内容から規則で選ぶ）で判定します。"
          : appAiRuntime(settings.appAiModel).note,
    },
  ];
}

/**
 * 機能別のAI設定のうち、プロバイダー（`aiExecutionProvider`）へ追従させず個別に固定しているもの（#4108）。
 *
 * 画面へ渡す値は`inherit`を解決済みなので、追従か固定かは値からは読めない。DBの生の値が
 * `inherit`以外（＝その値として読める）なら固定、と判定してここへ持つ。
 */
export type AiProviderOverrides = {
  githubActionsAgent: boolean;
  defaultDispatchAgent: boolean;
  planReviewAgentForClaude: boolean;
  planReviewAgentForCodex: boolean;
  appAiModel: boolean;
  appAiModelReasoning: boolean;
};

export const NO_AI_PROVIDER_OVERRIDES: AiProviderOverrides = {
  githubActionsAgent: false,
  defaultDispatchAgent: false,
  planReviewAgentForClaude: false,
  planReviewAgentForCodex: false,
  appAiModel: false,
  appAiModelReasoning: false,
};

/** DBの`AppSetting`行（生の値）から、個別に固定している項目を読む。 */
export function readAiProviderOverrides(row: {
  githubActionsAgent?: unknown;
  defaultDispatchAgent?: unknown;
  planReviewAgentForClaude?: unknown;
  planReviewAgentForCodex?: unknown;
  appAiModel?: unknown;
  appAiModelReasoning?: unknown;
} | null | undefined): AiProviderOverrides {
  return {
    githubActionsAgent: parseDefaultDispatchAgent(row?.githubActionsAgent) !== null,
    defaultDispatchAgent: parseDefaultDispatchAgent(row?.defaultDispatchAgent) !== null,
    planReviewAgentForClaude: parseDefaultDispatchAgent(row?.planReviewAgentForClaude) !== null,
    planReviewAgentForCodex: parseDefaultDispatchAgent(row?.planReviewAgentForCodex) !== null,
    appAiModel: parseAppAiModel(row?.appAiModel) !== null,
    appAiModelReasoning: parseAppAiModel(row?.appAiModelReasoning) !== null,
  };
}

/**
 * 工程ごとの値が何で決まるか。
 * - provider: プロバイダーの切替に追従する
 * - override: 個別に固定しており、切替の影響を受けない
 * - implementation: その工程の前に実装したエージェントで決まる（PRレビュー・修復）
 * - independent: プロバイダーと無関係な設定（判定に使うAI）
 */
export type ProviderFlowBinding = "provider" | "override" | "implementation" | "independent" | "opposite";

export type ProviderFlowEntry = {
  /** 実行先、またはアプリ内AIのように同じ実行先で用途が分かれるときは用途 */
  label: string;
  agent: string;
  model: string;
  reasoningEffort?: string;
  binding: ProviderFlowBinding;
  note?: string;
};

export type ProviderFlowStep = "計画" | "実装" | "計画レビュー" | "PRレビュー" | "レビュー修復" | "アプリ内AI" | "判定";

export type ProviderFlowRow = {
  step: ProviderFlowStep;
  entries: ProviderFlowEntry[];
  /** 「設定へ」で移動する設定欄のid */
  sourceId: string;
};

export type ProviderFlowSettings = ExecutionFlowSettings & {
  defaultDispatchAgent: DefaultDispatchAgent;
};

function agentLabel(agent: PlanReviewAgent) {
  return agentToolLabel(agent);
}

/** 実装したCLIの側で走るレビュー指摘修正の行（流れの一覧の`name`）。種別を足したら行も足す */
const REVIEW_FIX_FLOW_NAMES: Readonly<Record<AgentId, string>> = {
  claude: "レビュー指摘修正（Claude）・CI自動修正・コンフリクト解消・PR repair",
  codex: "レビュー指摘修正（Codex）",
};

/**
 * 「このプロバイダーを選ぶと各工程は何で動くか」を、工程の並びを固定して返す（#4108）。
 *
 * 個別に固定していない項目をプロバイダーで解決し直してから`resolveExecutionFlows`に渡し、
 * その結果から工程ごとの行を選ぶ。モデル名の解決は`resolveExecutionFlows`に任せ、ここでは
 * 「どの行を選ぶか」と「何で決まるか」だけを持つ。
 */
export function resolveProviderFlowRows(
  settings: ProviderFlowSettings,
  provider: DefaultDispatchAgent,
  overrides: AiProviderOverrides,
): ProviderFlowRow[] {
  const pick = <T>(fixed: boolean, value: T, inherited: T) => (fixed ? value : inherited);
  const subAgent = pick(overrides.defaultDispatchAgent, settings.defaultDispatchAgent, provider);
  const actionsAgentValue = pick(overrides.githubActionsAgent, settings.githubActionsAgent, provider);
  // 計画レビューは全体プロバイダーに追従せず、未固定なら開始元の反対側（#5648）
  const planReviewAgentForClaude = pick(overrides.planReviewAgentForClaude, settings.planReviewAgentForClaude, resolvePlanReviewAgent(undefined, "claude"));
  const planReviewAgentForCodex = pick(overrides.planReviewAgentForCodex, settings.planReviewAgentForCodex, resolvePlanReviewAgent(undefined, "codex"));
  const appAiModel = pick(overrides.appAiModel, settings.appAiModel, resolveAppAiModel(undefined, provider));
  const appAiModelReasoning = pick(
    overrides.appAiModelReasoning,
    settings.appAiModelReasoning,
    resolveAppAiModel(undefined, provider, true),
  );
  const flows = resolveExecutionFlows({
    ...settings,
    githubActionsAgent: actionsAgentValue,
    planReviewAgentForClaude,
    planReviewAgentForCodex,
    appAiModel,
    appAiModelReasoning,
  });
  const find = (name: string, agent?: string) => {
    const flow = flows.find((candidate) => candidate.name === name && (!agent || candidate.agent === agent));
    if (!flow) throw new Error(`実行経路が見つかりません: ${name}`);
    return flow;
  };
  const entry = (flow: ExecutionFlow, binding: ProviderFlowBinding, label = flow.location): ProviderFlowEntry => ({
    label,
    agent: flow.agent,
    model: flow.model,
    ...(flow.reasoningEffort ? { reasoningEffort: flow.reasoningEffort } : {}),
    binding,
    ...(flow.note ? { note: flow.note } : {}),
  });
  const subBinding: ProviderFlowBinding = overrides.defaultDispatchAgent ? "override" : "provider";
  const actionsBinding: ProviderFlowBinding = overrides.githubActionsAgent ? "override" : "provider";
  // PRレビュー・修復は実装したCLIの側で走る。サブPCとActionsで実装エージェントが違えば両方を出す
  const implementationAgents = [...new Set([subAgent, actionsAgentValue])];
  const reviewFlows = (prefix: "PRコードレビュー" | "レビュー指摘修正") =>
    implementationAgents.map((agent) => {
      const flow = prefix === "PRコードレビュー"
        ? find(`PRコードレビュー（${agentShortLabel(agent)}）`)
        : find(REVIEW_FIX_FLOW_NAMES[agent]);
      return entry(flow, "implementation", `${flow.location}（${agentShortLabel(agent)}実装）`);
    });
  const pickFlow = find("おまかせのモデル選択・Issueラベル判定");
  // 計画レビューは、計画を出したCLIごとに担当AIを持つ。未固定なら開始元の反対側になり（#5648）開始元ごとに
  // 結果が分かれるので2行で見せる。両方を同じ担当に固定して結果が揃ったときだけ1行にまとめる（#4139）
  const planReviewEntries = (): ProviderFlowEntry[] => {
    const sources = [
      { start: "Claude Codeで開始後", fixed: overrides.planReviewAgentForClaude, label: "Claude Codeの計画" },
      { start: "Codex CLIで開始後", fixed: overrides.planReviewAgentForCodex, label: "Codex CLIの計画" },
    ] as const;
    const built = sources.map((source) => {
      const flow = find(`自動計画レビュー（${source.start}）`);
      return { source, flow, binding: (source.fixed ? "override" : "opposite") as ProviderFlowBinding };
    });
    const same = built[0].flow.agent === built[1].flow.agent && built[0].flow.model === built[1].flow.model &&
      built[0].binding === built[1].binding;
    if (same) return [entry(built[0].flow, built[0].binding)];
    return built.map(({ source, flow, binding }) => entry(flow, binding, `${flow.location}（${source.label}）`));
  };

  return [
    {
      step: "計画",
      entries: [
        entry(find("計画作成（DeskMini）", agentLabel(subAgent)), subBinding),
        entry(find("計画作成（無人実行）"), actionsBinding),
      ],
      sourceId: "subpc-model-settings",
    },
    {
      step: "実装",
      entries: [
        entry(find(`通常実装・セッション継続（${agentShortLabel(subAgent)}）`), subBinding),
        entry(find("通常実装・追加修正（無人実行）"), actionsBinding),
      ],
      sourceId: "subpc-model-settings",
    },
    {
      step: "計画レビュー",
      entries: planReviewEntries(),
      sourceId: "plan-review-settings",
    },
    { step: "PRレビュー", entries: reviewFlows("PRコードレビュー"), sourceId: "workflow-model-settings" },
    { step: "レビュー修復", entries: reviewFlows("レビュー指摘修正"), sourceId: "workflow-model-settings" },
    {
      step: "アプリ内AI",
      entries: [
        entry(find("要約・検索・文章整理・Issue作成補助・手作業アシスタント"), overrides.appAiModel ? "override" : "provider", "要約・検索・文章整理"),
        entry(find("新規アプリ相談・手作業の修正提案・全体レビューの判断の推奨・iOSウィジェットの見本図"), overrides.appAiModelReasoning ? "override" : "provider", "新規アプリ相談・修正提案・判断の推奨・見本図"),
      ],
      sourceId: "app-ai-settings",
    },
    {
      step: "判定",
      entries: [
        entry(
          pickFlow,
          settings.modelPickEngine === "jev" ? "independent" : overrides.appAiModel ? "override" : "provider",
          "おまかせ・ラベル付与",
        ),
      ],
      sourceId: "model-pick-settings",
    },
  ];
}

/**
 * 「工程ごとの個別設定」で、全体設定から外して固定している項目の数（#5643）。
 *
 * 計画レビューの担当は`inherit`以外、PRレビュー・修復のworkflow専用モデルは既定（任せる・既定の推論強度）
 * 以外を固定として数える。畳んだ見出しに件数を出し、開かなくても固定の有無が分かるようにする。
 */
export function countProcessOverrides(values: {
  planReviewAgentForClaude: string;
  planReviewAgentForCodex: string;
  workflowClaudeModel: string;
  workflowCodexModel: string;
  workflowCodexReasoningEffort: string;
}): number {
  return [
    values.planReviewAgentForClaude !== AI_PROVIDER_INHERIT,
    values.planReviewAgentForCodex !== AI_PROVIDER_INHERIT,
    values.workflowClaudeModel !== "auto",
    values.workflowCodexModel !== "auto",
    values.workflowCodexReasoningEffort !== CODEX_REASONING_EFFORT_DEFAULT,
  ].filter(Boolean).length;
}
