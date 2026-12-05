// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import packageJson from "../../../../package.json";
import { SettingsDialog } from "@/components/dashboard/settings/settings-dialog";

// フックの戻り値は毎レンダー同じ参照を返す（都度 vi.fn() を作ると identity が変わり続け、
// 依存に入れているeffectが再実行され続ける）
const updateAutoRetryLimit = vi.fn().mockResolvedValue(true);
const updateClaudeModel = vi.fn().mockResolvedValue(true);
const updateDispatchConcurrency = vi.fn().mockResolvedValue(true);
const appSettingsMutations = {
  updateAutoRetryLimit,
  updateClaudeModel,
  updateDispatchConcurrency,
  isSubmitting: false,
  error: null,
  setError: vi.fn(),
};

const settingsData = {
  claudeUsage: { data: null, isLoading: false, error: null, notConfigured: true },
  codexUsage: { data: null, isLoading: false, error: null, notConfigured: true },
  githubStatus: { data: null, isLoading: false, error: null },
  fineGrainedTokens: { data: [], isLoading: false, error: null, refetch: vi.fn() },
  sharedTokens: { data: [], isLoading: false, error: null, refetch: vi.fn() },
  hasExpiringFineGrainedToken: false,
  hasGithubIncident: false,
};

vi.mock("@/hooks/use-settings-data", () => ({
  useSettingsData: () => {
    return settingsData;
  },
}));

vi.mock("@/hooks/use-app-settings-mutations", () => ({
  useAppSettingsMutations: () => appSettingsMutations,
}));

vi.mock("@/hooks/use-issue-sync", () => ({
  useIssueSync: () => ({ isSyncing: false, handleSync: vi.fn() }),
}));

vi.mock("@/hooks/use-repository-sync", () => ({
  useRepositorySync: () => ({ isSyncing: false, handleSync: vi.fn() }),
}));

vi.mock("@/hooks/use-workflow-tags", () => ({
  useWorkflowTags: () => ({ overview: null, isLoading: false, error: null, reload: vi.fn() }),
}));

vi.mock("@/hooks/use-secrets-sync", () => ({
  useSecretsSync: () => ({ repositories: [], isLoading: false, error: null, reload: vi.fn() }),
}));

vi.mock("@/hooks/use-fine-grained-token-mutations", () => ({
  useFineGrainedTokenMutations: () => ({
    createFineGrainedToken: vi.fn(),
    deleteFineGrainedToken: vi.fn(),
    isSubmitting: false,
    error: null,
    setError: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-account-actions", () => ({
  useAccountActions: () => ({ handleLogout: vi.fn(), handleDeleteAccount: vi.fn() }),
}));

const onUpdated = vi.fn();
const onSetRepositoryHidden = vi.fn();
const onSetRepositoriesHidden = vi.fn();
const onSetRepositoryIssueCreationExcluded = vi.fn();
const onSetRepositoryBranchViewMode = vi.fn();

const repositories = [
  {
    id: "repo-1",
    name: "issue-deck",
    fullName: "guchi-apps/issue-deck",
    private: false,
    archived: false,
    hasClaudeWorkflow: true,
    hasLocalStartScript: true,
    dispatchRunnable: false,
    hidden: false,
    favorite: false,
    excludedFromIssueCreation: false,
    releaseCheckSince: null,
  },
  {
    id: "repo-2",
    name: "car-care",
    fullName: "guchi-apps/car-care",
    private: true,
    archived: false,
    hasClaudeWorkflow: true,
    hasLocalStartScript: false,
    dispatchRunnable: false,
    hidden: true,
    favorite: false,
    excludedFromIssueCreation: false,
    releaseCheckSince: null,
  },
];

// 区分を切り替えても入力中の値を失わないよう、設定の区分は`hidden`で隠すだけでマウントしたままにしている。
// 非表示の区分に属する要素は「画面に出ていない」ものとして扱う。
function isShown(element: Element | null): boolean {
  return element !== null && element.closest("[hidden]") === null;
}

function renderDialog() {
  return render(
    <SettingsDialog
      open
      onOpenChange={() => {}}
      currentUser={{ login: "octocat", name: "Octo Cat", image: null }}
      autoRetryLimit={2}
      claudeModel="auto"
      claudeModelAssist="haiku"
      claudeLocalModel="sonnet"
      codexModel="auto"
      appAiModel="claude-haiku-5-5"
      appAiModelReasoning="claude-sonnet-5-5"
      modelPickEngine="app-ai"
      dispatchConcurrency={2}
      repositories={repositories}
      onSetRepositoryHidden={onSetRepositoryHidden}
      onSetRepositoriesHidden={onSetRepositoriesHidden}
      onSetRepositoryIssueCreationExcluded={onSetRepositoryIssueCreationExcluded}
      onSetRepositoryBranchViewMode={onSetRepositoryBranchViewMode}
      onUpdated={onUpdated}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("SettingsDialog", () => {
  it("全画面で開き、中央寄せの大きさ指定が残らない（#5889）", () => {
    renderDialog();

    const classes = screen.getByRole("dialog").className.split(" ");
    for (const expected of ["top-0", "left-0", "h-dvh", "max-w-none", "rounded-none"]) {
      expect(classes).toContain(expected);
    }
    for (const removed of ["top-1/2", "left-1/2", "max-w-[calc(100%-2rem)]", "sm:max-w-sm", "rounded-xl"]) {
      expect(classes).not.toContain(removed);
    }
    expect(screen.getByRole("button", { name: "閉じる" })).toBeTruthy();
  });

  it("目的別のグループと区分を出し、既定ではAI・モデルを開く（#3983）", () => {
    renderDialog();

    for (const label of ["一般", "AI・実行", "管理", "情報"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    for (const label of ["AI・モデル", "実行", "自動化", "リポジトリ", "フリート", "ストレージ", "システム状態"]) {
      expect(screen.getByRole("button", { name: new RegExp(`^${label}$`) })).toBeTruthy();
    }
    // 「アカウント」は区分に並べず、アカウント名の行から開く（#3744）
    expect(screen.queryByRole("button", { name: /^アカウント$/ })).toBeNull();
    expect(screen.getByRole("group", { name: "AI実行プロバイダー" })).toBeTruthy();
    expect(screen.getByRole("list", { name: "Claudeを選んだときの各工程" })).toBeTruthy();
    expect(isShown(screen.queryByLabelText("自動リトライ回数"))).toBe(false);
  });

  it("AI・モデルは共通→実行場所ごと→個別設定→いまの実行内容の順に並び、どこに効くかを見出しに出す（#5643）", () => {
    renderDialog();

    const order = [
      "ai-provider-settings", "subpc-model-settings", "github-actions-settings", "app-ai-settings",
      "process-override-settings", "execution-flow-summary",
    ].map((id) => document.getElementById(id));
    for (const element of order) expect(element).not.toBeNull();
    for (let index = 1; index < order.length; index += 1) {
      expect(order[index - 1]!.compareDocumentPosition(order[index]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(within(document.getElementById("subpc-model-settings")!).getByText("DeskMini・Mac mini 共通")).toBeTruthy();
    expect(within(document.getElementById("ai-provider-settings")!).getByText("すべての場所に効く")).toBeTruthy();
    // ローカル・GitHub Actionsは、いま使われる側（プロバイダーのClaude）を強調する
    const localActive = document.querySelector("#subpc-model-settings [data-active=true]");
    expect(localActive?.textContent).toContain("Claude Code のとき");
    // GitHub ActionsのCodexモデルは、エージェントがClaudeでも常に表示する
    expect(screen.getByLabelText("計画・実装・レビュー", { selector: "#github-actions-codex-model" })).toBeTruthy();
  });

  it("保存バーに未保存の項目名を出し、元に戻すで編集前へ戻す（#5643）", () => {
    renderDialog();

    const group = screen.getByRole("group", { name: "AI実行プロバイダー" });
    fireEvent.click(within(group).getByRole("button", { name: "Codex" }));
    expect(screen.getByText("未保存の変更があります（1件：AI実行プロバイダー）")).toBeTruthy();
    // プロバイダーを切り替えると、ローカルで強調する列もCodexへ移る
    expect(document.querySelector("#subpc-model-settings [data-active=true]")?.textContent).toContain("Codex CLI のとき");

    fireEvent.click(screen.getByRole("button", { name: "元に戻す" }));
    expect(screen.queryByText(/未保存の変更があります/)).toBeNull();
    expect(within(group).getByRole("button", { name: "Claude" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("アカウント名の行を押すとアカウント設定が開き、削除ボタンは無い（#3744）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: "アカウント設定" }));

    expect(screen.getByRole("button", { name: /ログアウト/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /アカウントを削除/ })).toBeNull();
    expect(isShown(screen.queryByLabelText("自動リトライ回数"))).toBe(false);
  });

  it("バージョンはアカウントを開かなくても見え、押すと更新履歴が開く（#1764）", () => {
    renderDialog();

    // 既定はAI・モデル。区分を切り替えてもバージョンは左タブの最下部に出たまま。
    const version = screen.getByRole("button", { name: /Issue Deck v/ });
    expect(version.textContent).toContain(`v${packageJson.version}`);

    fireEvent.click(screen.getByRole("button", { name: /^フリート$/ }));
    expect(screen.getByRole("button", { name: /Issue Deck v/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Issue Deck v/ }));
    expect(screen.getByText("これまでの更新内容")).toBeTruthy();
    // 更新履歴の先頭のエントリに「使用中」の印が付く（画面で使える変化が無いリリースでは
    // 現行バージョンぴったりのエントリが無いことがあるため、先頭＝直近の実体あるエントリで
    // 判定する。#3282）
    const badge = screen.getByText("使用中");
    const section = badge.closest("section");
    expect(section).not.toBeNull();
    expect(within(section!).getByRole("heading", { name: /^v\d+\.\d+\.\d+$/ })).toBeTruthy();
  });

  it("実行と自動化は区分ごとに自分の保存ボタンを持ち、即時保存の項目も自動化に並ぶ（#3983）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^実行$/ }));
    expect(screen.getByRole("button", { name: "保存" })).toBeTruthy();
    expect(isShown(screen.getByLabelText("自動リトライ回数"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /^自動化$/ }));

    // 計画レビューの担当AI・モデルはAI・モデル区分へ移した（#4139）。自動化に保存ボタンは無く、
    // 担当AIの変更先へのリンクだけがある。
    expect(isShown(screen.getByLabelText("自動リトライ回数"))).toBe(false);
    expect(screen.queryAllByRole("button", { name: "保存" }).some((button) => isShown(button))).toBe(false);
    expect(screen.getByRole("button", { name: "担当AIはAIモデル設定で変更" })).toBeTruthy();
    expect(screen.queryByLabelText("リリース準備の自動実行間隔")).toBeNull();
  });

  it("フリートの各区画は畳んであり、開いた区画だけを読み込む（#2022）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^フリート$/ }));

    // 見出しは出るが、中身（＝取得を伴う一覧）はまだ無い
    expect(screen.getByText("1Password → GitHub のシークレット同期")).toBeTruthy();
    expect(screen.queryByLabelText(/対象キー/)).toBeNull();

    const panel = screen
      .getByText("1Password → GitHub のシークレット同期")
      .closest("section") as HTMLElement;
    fireEvent.click(within(panel).getByRole("button", { name: /開く/ }));

    expect(screen.getByLabelText(/対象キー/)).toBeTruthy();
  });

  it("変更が無いあいだ保存は押せず、変更すると押せるようになる", async () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^実行$/ }));

    const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("自動リトライ回数"), { target: { value: "5" } });
    expect(save.disabled).toBe(false);

    fireEvent.click(save);
    await waitFor(() => expect(updateAutoRetryLimit).toHaveBeenCalledWith(5));
    // 実行の区分は、自分が持つ設定（既定エージェント・フェイルオーバー）だけを保存する
    expect(updateClaudeModel).toHaveBeenCalledWith({
      defaultDispatchAgent: "claude",
      dispatchFailoverEnabled: true,
      dispatchFailoverThresholdPercent: 90,
    });
    expect(onUpdated).toHaveBeenCalledWith({
      aiExecutionProvider: "claude",
      autoRetryLimit: 5,
      claudeModel: "auto",
      githubActionsAgent: "claude",
      githubActionsCodexModel: "gpt-6.1-terra",
      claudeModelAssist: "haiku",
      claudeLocalModel: "sonnet",
      codexModel: "auto",
      defaultDispatchAgent: "claude",
      planReviewAgentForClaude: "codex",
      planReviewAgentForCodex: "claude",
      planReviewClaudeModel: "sonnet",
      planReviewCodexModel: "gpt-6.1-terra",
      dispatchFailoverEnabled: true,
      dispatchFailoverThresholdPercent: 90,
      appAiModel: "claude-haiku-5-5",
      appAiModelReasoning: "claude-sonnet-5-5",
      modelPickEngine: "app-ai",
      dispatchConcurrency: 2,
      // 実行の区分は既定エージェントを送るので、保存後はプロバイダーに追従しない個別設定になる（#4108）
      aiProviderOverrides: {
        githubActionsAgent: false,
        defaultDispatchAgent: true,
        planReviewAgentForClaude: false,
        planReviewAgentForCodex: false,
        appAiModel: false,
        appAiModelReasoning: false,
      },
    });
  });

  it("計画レビューはAI・モデル区分にあり、継承のまま保存しても担当AIを固定しない（#4139）", async () => {
    renderDialog();

    const block = document.getElementById("plan-review-settings")!;
    expect(block).not.toBeNull();
    expect(document.querySelectorAll("#plan-review-claude-model").length).toBe(1);

    const group = screen.getByRole("group", { name: "AI実行プロバイダー" });
    fireEvent.click(within(group).getByRole("button", { name: "Codex" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(updateClaudeModel).toHaveBeenCalled());
    // プロバイダーだけを切り替えた保存は、計画レビューの値を一切送らない
    expect(updateClaudeModel).toHaveBeenCalledWith({ aiExecutionProvider: "codex" });
  });

  it("プロバイダーを切り替えると、保存前でも工程ごとの実効エージェントを切り替えて見せる（#4108）", async () => {
    renderDialog();

    const group = screen.getByRole("group", { name: "AI実行プロバイダー" });
    fireEvent.click(within(group).getByRole("button", { name: "Codex" }));

    const flow = screen.getByRole("list", { name: "Codexを選んだときの各工程" });
    expect(within(flow).getAllByText(/Codex CLI/).length).toBeGreaterThan(0);
    expect(screen.getByText("未保存")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(updateClaudeModel).toHaveBeenCalledWith({ aiExecutionProvider: "codex" }));
    // 追従している項目は、保存したプロバイダーで解き直した値を親へ返す
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({
      aiExecutionProvider: "codex",
      githubActionsAgent: "codex",
      defaultDispatchAgent: "codex",
      appAiModel: "gpt-6.1-terra",
    }));
  });

  it("兄弟区分の保存済み値を同期し、後の保存で古い値へ巻き戻さない（#3983）", async () => {
    const view = renderDialog();

    // 親からAIモデルの保存済み値が更新された状態を再現する。
    view.rerender(
      <SettingsDialog
        open onOpenChange={() => {}} currentUser={{ login: "octocat", name: "Octo Cat", image: null }}
        autoRetryLimit={2} claudeModel="sonnet" claudeModelAssist="haiku" claudeLocalModel="sonnet"
        codexModel="auto" appAiModel="claude-haiku-5-5" appAiModelReasoning="claude-sonnet-5-5"
        modelPickEngine="app-ai" dispatchConcurrency={2} repositories={repositories}
        onSetRepositoryHidden={onSetRepositoryHidden} onSetRepositoriesHidden={onSetRepositoriesHidden}
        onSetRepositoryIssueCreationExcluded={onSetRepositoryIssueCreationExcluded}
      onSetRepositoryBranchViewMode={onSetRepositoryBranchViewMode} onUpdated={onUpdated}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^実行$/ }));
    fireEvent.change(screen.getByLabelText("自動リトライ回数"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalled());

    // 実行フォームも親の最新保存値へ同期済みなので、古いautoを親へ戻さない。
    expect(onUpdated.mock.calls.at(-1)?.[0].claudeModel).toBe("sonnet");
  });

  it("別区分を保存してもAI・モデルの未保存変更を保存済み扱いにしない（#3983）", async () => {
    renderDialog();

    // AI・モデル側に未保存変更を作る。
    const appAi = screen.getByLabelText("要約・検索・文章整理");
    fireEvent.change(appAi, { target: { value: "claude-sonnet-5-5" } });

    // 実行区分だけを保存する。
    fireEvent.click(screen.getByRole("button", { name: /^実行$/ }));
    fireEvent.change(screen.getByLabelText("自動リトライ回数"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalled());

    // 親へ通知するAI値は保存済み初期値のまま。未保存の値を保存済み扱いにしない。
    expect(onUpdated.mock.calls.at(-1)?.[0].appAiModel).toBe("claude-haiku-5-5");

    // このテストの親はonUpdated後にpropsを更新しない単純なspyなので、フォーム表示値の
    // 再同期まではここで仮定しない。重要な契約は「実行の保存がAIの未保存値を保存済みとして親へ渡さない」こと。
    expect(onUpdated.mock.calls.at(-1)?.[0].appAiModel).toBe("claude-haiku-5-5");
  });

  it("リポジトリの区分は「全体に表示」の分割ボタンで非表示にする（#3983・#5087）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^リポジトリ$/ }));

    expect(screen.getByText(/2件中/).textContent).toContain("2件中1件を表示中");

    const issueDeck = screen.getByRole("group", { name: "issue-deckを全体に表示" });
    const carCare = screen.getByRole("group", { name: "car-careを全体に表示" });
    // 現在値は押された状態（aria-pressed）で示す。1件目は表示、2件目は非表示
    expect(within(issueDeck).getByRole("button", { name: "表示" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(carCare).getByRole("button", { name: "非表示" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(within(issueDeck).getByRole("button", { name: "非表示" }));
    expect(onSetRepositoryHidden).toHaveBeenCalledWith(repositories[0], true);
  });

  it("リポジトリの区分は行のどこを押しても何も変わらない（#5087）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^リポジトリ$/ }));

    fireEvent.click(screen.getByText("issue-deck"));
    expect(onSetRepositoryHidden).not.toHaveBeenCalled();
    expect(onSetRepositoryIssueCreationExcluded).not.toHaveBeenCalled();
    expect(onSetRepositoryBranchViewMode).not.toHaveBeenCalled();
  });

  it("ブランチ画面の設定を変えても、全体表示やIssue作成は動かない（#5087）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^リポジトリ$/ }));

    const group = screen.getByRole("group", { name: "issue-deckのブランチ画面での表示" });
    fireEvent.click(within(group).getByRole("button", { name: "動きがある時だけ" }));
    expect(onSetRepositoryBranchViewMode).toHaveBeenCalledWith(repositories[0], "active");
    expect(onSetRepositoryHidden).not.toHaveBeenCalled();
    expect(onSetRepositoryIssueCreationExcluded).not.toHaveBeenCalled();
  });

  it("全体に非表示の行は、Issue作成とブランチ画面の部品が非活性になる（#5087）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^リポジトリ$/ }));

    const branch = screen.getByRole("group", { name: "car-careのブランチ画面での表示" });
    expect((within(branch).getByRole("button", { name: "表示しない" }) as HTMLButtonElement).disabled).toBe(true);
    const creation = screen.getByRole("group", { name: "car-careをIssue作成の選択肢に含める" });
    expect((within(creation).getByRole("button", { name: "除外" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("保存に失敗したら、行の下に理由を出す（#5087）", async () => {
    onSetRepositoryBranchViewMode.mockResolvedValueOnce(false);
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^リポジトリ$/ }));

    const group = screen.getByRole("group", { name: "issue-deckのブランチ画面での表示" });
    fireEvent.click(within(group).getByRole("button", { name: "表示しない" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("issue-deckの「ブランチ画面」を保存できませんでした");
  });

  it("リポジトリの区分の一括操作は、状態が変わる行だけを渡す（#3983）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^リポジトリ$/ }));

    fireEvent.click(screen.getByRole("button", { name: "すべて表示" }));
    expect(onSetRepositoriesHidden).toHaveBeenCalledWith([repositories[1]], false);

    fireEvent.click(screen.getByRole("button", { name: "すべて非表示" }));
    expect(onSetRepositoriesHidden).toHaveBeenCalledWith([repositories[0]], true);
  });

  it("リポジトリの区分の「Issue作成」を除外にすると、Issue作成の選択肢からだけ除外する（#2760・#5087）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^リポジトリ$/ }));

    const group = screen.getByRole("group", { name: "issue-deckをIssue作成の選択肢に含める" });
    fireEvent.click(within(group).getByRole("button", { name: "除外" }));
    expect(onSetRepositoryIssueCreationExcluded).toHaveBeenCalledWith(repositories[0], true);
    expect(onSetRepositoryHidden).not.toHaveBeenCalled();
  });

  it("システム状態の区分ではGitHubの障害状況だけを出す（使用量はStatusHubへ移した）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^システム状態$/ }));

    expect(screen.getByText("GitHub障害状況")).toBeTruthy();
    expect(screen.queryByText("GitHub使用量")).toBeNull();
  });

  // #2631。プラン枠のメーターがAI使用量画面と丸ごと重複していたため、カードごと移した。
  // 見出しの文字列だけを見張ると「AI使用量画面で見られます」の案内文にも当たるので、
  // カードの見出しに使っている要素（`p.text-xs.font-medium`）に絞って見る。
  it("状態の区分にAI使用量のカードは出さない（AI使用量画面へ移した）", () => {
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /^システム状態$/ }));

    // ダイアログはportalでbody直下へ描かれるので、renderのcontainerからは辿れない
    const cardTitles = Array.from(
      document.body.querySelectorAll("p.text-xs.font-medium"),
    ).map((node) => node.textContent);
    expect(cardTitles).toEqual(["GitHub障害状況"]);
  });
});
