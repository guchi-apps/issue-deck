import { describe, expect, it } from "vitest";

import {
  countProcessOverrides,
  NO_AI_PROVIDER_OVERRIDES,
  readAiProviderOverrides,
  resolveExecutionFlows,
  resolveProviderFlowRows,
} from "@/lib/execution-flow-settings";

const settings = {
  claudeModel: "sonnet",
  githubActionsAgent: "claude",
  githubActionsCodexModel: "gpt-6.1-terra",
  claudeModelAssist: "haiku",
  claudeLocalModel: "pick",
  codexModel: "pick",
  planReviewAgentForClaude: "codex",
  planReviewAgentForCodex: "claude",
  planReviewClaudeModel: "opus",
  planReviewCodexModel: "gpt-6.2-sol",
  appAiModel: "claude-haiku-5-5",
  appAiModelReasoning: "gpt-6.2-sol",
  modelPickEngine: "jev",
} as const;

describe("resolveExecutionFlows", () => {
  it("設定キーではなく実行経路ごとに、場所・エージェント・実効モデルを返す", () => {
    const flows = resolveExecutionFlows(settings);

    expect(flows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "通常実装・追加修正（無人実行）",
        location: "GitHub Actions",
        agent: "Claude Code",
        model: "Sonnet 5.5",
      }),
      expect.objectContaining({
        name: "自動計画レビュー（Claude Codeで開始後）",
        location: "DeskMini",
        agent: "Codex CLI",
        model: "GPT-6.2 Sol",
      }),
      expect.objectContaining({
        name: "おまかせのモデル選択・Issueラベル判定",
        location: "TypeSafe",
        agent: "Jev",
      }),
    ]));
  });

  it("おまかせは決定時期と、ダイアログを通らない経路のフォールバックを明示する", () => {
    const flows = resolveExecutionFlows(settings);
    const claude = flows.find((flow) => flow.name === "通常実装・セッション継続（Claude）");
    const codex = flows.find((flow) => flow.name === "通常実装・セッション継続（Codex）");

    expect(claude?.model).toBe("おまかせ（実装開始時に判定）");
    expect(claude?.note).toContain("Sonnet 5.5 にフォールバック");
    expect(codex?.note).toContain("GPT-6.1 Terra にフォールバック");
  });
});

describe("アプリ内AIの実行基盤表示（#4143）", () => {
  const find = (flows: ReturnType<typeof resolveExecutionFlows>, name: string) => flows.find((flow) => flow.name === name)!;

  it("GPT系はアプリ内AIの各機能をDeskMiniのCodex CLIで実行すると表示する（#5067）", () => {
    const flows = resolveExecutionFlows({ ...settings, appAiModel: "gpt-6-luna", appAiModelReasoning: "gpt-6.1-terra", modelPickEngine: "app-ai" });
    for (const name of [
      "新規アプリ相談・手作業の修正提案・全体レビューの判断の推奨・iOSウィジェットの見本図",
      "要約・検索・文章整理・Issue作成補助・手作業アシスタント",
    ]) {
      expect(find(flows, name)).toEqual(expect.objectContaining({ location: "DeskMini", agent: "Codex CLI（ChatGPTサブスク）" }));
    }
    const routine = find(flows, "要約・検索・文章整理・Issue作成補助・手作業アシスタント");
    expect(routine.model).toContain("GPT-6 Luna");
    // 画像入力もCodexで動くこと（#5068）と、Claudeへ戻さないことを明記する
    expect(routine.note).toContain("画像からの変更内容の抽出も、画像をDeskMiniへ渡してCodex CLIで読み取ります");
    expect(routine.note).toContain("Claudeへは切り替えません");
    expect(find(flows, "おまかせのモデル選択・Issueラベル判定").note).toContain("ルール");
  });

  it("Claude系はAnthropic API", () => {
    const flows = resolveExecutionFlows({ ...settings, appAiModelReasoning: "claude-sonnet-5-5" });
    expect(find(flows, "新規アプリ相談・手作業の修正提案・全体レビューの判断の推奨・iOSウィジェットの見本図").agent).toBe("Anthropic API");
  });

  it("推論の機能はDeepSeekを選んでもClaudeの既定モデルと表示する（#6298）", () => {
    const flows = resolveExecutionFlows({ ...settings, appAiModelReasoning: "deepseek-v4-pro" });
    const flow = find(flows, "新規アプリ相談・手作業の修正提案・全体レビューの判断の推奨・iOSウィジェットの見本図");
    expect(flow.agent).toBe("Anthropic API");
    expect(flow.note).toContain("DeepSeekへは送らず");
  });
});

describe("resolveProviderFlowRows", () => {
  // 画面へ渡る値は保存時点のプロバイダーで解決済み。個別設定でない項目はプロバイダーで解き直される
  const resolved = {
    ...settings,
    claudeLocalModel: "sonnet",
    codexModel: "gpt-6.1-terra",
    defaultDispatchAgent: "claude",
    planReviewAgentForClaude: "claude",
    planReviewAgentForCodex: "claude",
    appAiModel: "claude-haiku-5-5",
    appAiModelReasoning: "claude-sonnet-5-5",
    modelPickEngine: "app-ai",
  } as const;
  const steps = ["計画", "実装", "計画レビュー", "PRレビュー", "レビュー修復", "アプリ内AI", "判定"];

  it("Claude・Codexのどちらでも工程の並びを変えない", () => {
    for (const provider of ["claude", "codex"] as const) {
      expect(resolveProviderFlowRows(resolved, provider, NO_AI_PROVIDER_OVERRIDES).map((row) => row.step)).toEqual(steps);
    }
  });

  it("個別設定の無い項目はプロバイダーへ追従する", () => {
    const rows = resolveProviderFlowRows(resolved, "codex", NO_AI_PROVIDER_OVERRIDES);
    const plan = rows.find((row) => row.step === "計画")!;

    expect(plan.entries).toEqual([
      expect.objectContaining({ label: "DeskMini", agent: "Codex CLI", model: "GPT-6.1 Terra", binding: "provider" }),
      expect.objectContaining({ label: "GitHub Actions", agent: "Codex Action", model: "GPT-6.1 Terra", binding: "provider" }),
    ]);
    expect(rows.find((row) => row.step === "計画レビュー")!.entries[0]).toEqual(
      // 計画レビューは全体プロバイダーに追従せず、開始元（Claude Code）の反対側になる（#5648）
      expect.objectContaining({ agent: "Codex CLI", model: "GPT-6.2 Sol", binding: "opposite" }),
    );
    const appAi = rows.find((row) => row.step === "アプリ内AI")!.entries;
    expect(appAi[1]).toEqual(expect.objectContaining({ agent: "Codex CLI（ChatGPTサブスク）", binding: "provider" }));
  });

  it("個別設定した項目はプロバイダーを切り替えても変わらない", () => {
    const overrides = { ...NO_AI_PROVIDER_OVERRIDES, planReviewAgentForCodex: true, appAiModel: true };
    const rows = resolveProviderFlowRows(resolved, "codex", overrides);

    // 開始元ごとに結果が分かれるので、固定している側と追従している側を別々に出す（#4139）
    const planReview = rows.find((row) => row.step === "計画レビュー")!.entries;
    expect(planReview).toHaveLength(2);
    expect(planReview.find((entry) => entry.label.includes("Codex CLIの計画"))).toEqual(
      expect.objectContaining({ agent: "Claude Code", model: "Opus 5.5", binding: "override" }),
    );
    expect(planReview.find((entry) => entry.label.includes("Claude Codeの計画"))).toEqual(
      expect.objectContaining({ agent: "Codex CLI", binding: "opposite" }),
    );
    expect(rows.find((row) => row.step === "アプリ内AI")!.entries[0]).toEqual(
      expect.objectContaining({ agent: "Anthropic API", binding: "override" }),
    );
  });

  it("継承なら全体の切替に関わらず開始元の反対側になり、開始元ごとに2行で出す（#5648）", () => {
    for (const provider of ["claude", "codex"] as const) {
      const entries = resolveProviderFlowRows(resolved, provider, NO_AI_PROVIDER_OVERRIDES)
        .find((row) => row.step === "計画レビュー")!.entries;
      expect(entries).toHaveLength(2);
      expect(entries.find((entry) => entry.label.includes("Claude Codeの計画"))).toEqual(
        expect.objectContaining({ agent: "Codex CLI", binding: "opposite" }),
      );
      expect(entries.find((entry) => entry.label.includes("Codex CLIの計画"))).toEqual(
        expect.objectContaining({ agent: "Claude Code", binding: "opposite" }),
      );
    }
  });

  it("PRレビュー・修復は実装したエージェントの側で走り、実装先が分かれれば両方を出す", () => {
    const claude = resolveProviderFlowRows(resolved, "claude", NO_AI_PROVIDER_OVERRIDES);
    expect(claude.find((row) => row.step === "PRレビュー")!.entries).toEqual([
      expect.objectContaining({ label: "GitHub Actions（Claude実装）", agent: "Claude Code", binding: "implementation" }),
    ]);

    const split = resolveProviderFlowRows(resolved, "claude", { ...NO_AI_PROVIDER_OVERRIDES, githubActionsAgent: true });
    expect(resolveProviderFlowRows({ ...resolved, githubActionsAgent: "codex" }, "claude", { ...NO_AI_PROVIDER_OVERRIDES, githubActionsAgent: true })
      .find((row) => row.step === "レビュー修復")!.entries.map((entry) => entry.agent)).toEqual(["Claude Code", "Codex CLI"]);
    expect(split.find((row) => row.step === "PRレビュー")!.entries).toHaveLength(1);
  });

  it("判定はJevならプロバイダーと無関係", () => {
    const rows = resolveProviderFlowRows({ ...resolved, modelPickEngine: "jev" }, "codex", NO_AI_PROVIDER_OVERRIDES);
    expect(rows.find((row) => row.step === "判定")!.entries[0].binding).toBe("independent");
  });
});

describe("readAiProviderOverrides", () => {
  it("inheritと未設定は追従、値が読めるものは個別設定と読む", () => {
    expect(readAiProviderOverrides({
      githubActionsAgent: "inherit",
      defaultDispatchAgent: "codex",
      planReviewAgentForClaude: undefined,
      planReviewAgentForCodex: "claude",
      appAiModel: "inherit",
      appAiModelReasoning: "claude-sonnet-5",
    })).toEqual({
      githubActionsAgent: false,
      defaultDispatchAgent: true,
      planReviewAgentForClaude: false,
      planReviewAgentForCodex: true,
      appAiModel: false,
      appAiModelReasoning: true,
    });
  });
});

describe("countProcessOverrides", () => {
  const defaults = {
    planReviewAgentForClaude: "inherit",
    planReviewAgentForCodex: "inherit",
    workflowClaudeModel: "auto",
    workflowCodexModel: "auto",
    workflowCodexReasoningEffort: "default",
  };

  it("全体設定に従っているときは0件", () => {
    expect(countProcessOverrides(defaults)).toBe(0);
  });

  it("計画レビューの担当の固定と、PRレビュー・修復の既定以外を数える（#5643）", () => {
    expect(countProcessOverrides({ ...defaults, planReviewAgentForCodex: "claude" })).toBe(1);
    expect(countProcessOverrides({
      ...defaults,
      planReviewAgentForClaude: "codex",
      workflowClaudeModel: "opus",
      workflowCodexReasoningEffort: "high",
    })).toBe(3);
  });
});
