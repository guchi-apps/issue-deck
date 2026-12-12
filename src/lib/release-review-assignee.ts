import { agentAssigneeLabel, type AgentId } from "@/lib/agents/registry";
import { dispatchJobAgentModel } from "@/lib/dispatch/dispatch-job";
import {
  appAiProvider,
  parseClaudeLocalModel,
  parseCodexLocalModel,
  resolveAppAiModel,
  type AppAiModel,
  type ClaudeLocalModel,
  type CodexLocalModel,
} from "@/lib/app-settings";
import { readReleaseReviewTarget } from "@/lib/release-review-execution";

/**
 * リリース全体のAIレビュー（`RELEASE_REVIEW`・#4238）の担当。**アプリ内AIの「判断力が要る用途」の
 * モデル（`appAiModelReasoning`）に従う**——差分全体を1回で見る重い判断なので、要約用の軽いモデルではなく
 * 推論用の設定を使う。OpenAI系のモデルならCodex、それ以外はClaude Codeで実行する。
 * 設定＞AI・モデル＞本番レビューで担当を明示したとき（#5721）は、そちらを使う。
 *
 * 画面（AIモデル設定）とジョブを積む処理が同じ関数を使うので、表示と実際の担当がずれない。
 */
export type ReleaseReviewAssignee = {
  agent: AgentId;
  /** 設定で決まったアプリ内AIのモデルID */
  appModel: AppAiModel;
  /** ローカルのClaude Codeへ渡すエイリアス（agentがclaudeのときだけ） */
  claudeModel: ClaudeLocalModel | null;
  /** ローカルのCodexへ渡すモデル名（agentがcodexのときだけ） */
  codexModel: CodexLocalModel | null;
};

const CLAUDE_ALIASES: Readonly<Record<string, ClaudeLocalModel>> = {
  "claude-fable-5-2": "fable",
  "claude-opus-5-5": "opus",
  "claude-sonnet-5-5": "sonnet",
  // レビューはまだDeepSeekで動かせないので、DeepSeek系を選んでいるときは下の既定（Sonnet）になる
  // Haikuはローカルセッションのauto modeで動かないため、全体レビューではSonnetへ読み替える
  "claude-haiku-5-5": "sonnet",
};

export function resolveReleaseReviewAssignee(
  setting:
    | {
        appAiModelReasoning?: unknown;
        aiExecutionProvider?: unknown;
        releaseReviewAgent?: unknown;
        releaseReviewClaudeModel?: unknown;
        releaseReviewCodexModel?: unknown;
      }
    | null
    | undefined,
): ReleaseReviewAssignee {
  const appModel = resolveAppAiModel(setting?.appAiModelReasoning, setting?.aiExecutionProvider, true);
  // 本番レビューの担当を明示したとき（#5721）は、アプリ内AIの設定より優先する
  const target = readReleaseReviewTarget(setting);
  if (target.agent === "codex") {
    return { agent: "codex", appModel, claudeModel: null, codexModel: target.codexModel };
  }
  if (target.agent === "claude") {
    return { agent: "claude", appModel, claudeModel: target.claudeModel, codexModel: null };
  }
  if (appAiProvider(appModel) === "openai") {
    return { agent: "codex", appModel, claudeModel: null, codexModel: parseCodexLocalModel(appModel) };
  }
  return {
    agent: "claude",
    appModel,
    claudeModel: parseClaudeLocalModel(CLAUDE_ALIASES[appModel] ?? "sonnet"),
    codexModel: null,
  };
}

/** 画面用の表記（例: `Claude Code · opus`） */
export function describeReleaseReviewAssignee(assignee: ReleaseReviewAssignee): string {
  return `${agentAssigneeLabel(assignee.agent)} · ${dispatchJobAgentModel(assignee) ?? assignee.appModel}`;
}
