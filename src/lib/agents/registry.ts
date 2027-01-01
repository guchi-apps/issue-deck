/**
 * ローカルセッションで起こすAIエージェント（CLI）の登録表（#5720）。
 *
 * **エージェントの種別はここだけで定義する。** 以前は`"claude" | "codex"`の型が20か所ほどに
 * 別々に書かれ、`agent === "codex" ? … : …`のように「Codexでなければ Claude」と決め打ちした
 * 2択が100か所近くあった。3種類目を足すと、その全部が黙ってClaude扱いになる。
 *
 * 種別ごとに違うものは次の2つに分けて持つ（追加手順は`docs/multi-agent/adding-an-agent.md`）。
 *
 * - **性質**（表示名・CLI名・Remote Control／Plan modeの有無・5時間枠の有無）… この表に書く。
 *   呼び出し側は種別名で比べず`getAgentDefinition(agent)`から引く
 * - **種別ごとの処理**（モデル設定列の読み分け・利用枠の取得など）… 呼び出し側で
 *   `switch`＋`assertNeverAgent`か`Record<AgentId, …>`にする。種別を足すと型エラーで
 *   触る場所が全部出る
 *
 * `agent === "codex"`で**Codexにしか無い機能**（スレッドの再開・ペアリング等）を出し分けるのは
 * 構わない。3種類目はその機能が無い側へ倒れるだけで、Claudeとして扱われはしないため。
 *
 * Prismaに触れないため、クライアントコンポーネントからimportできる。
 * **語は`scripts/lib/agent-cli.sh`の`AGENT_CLI_KINDS`と同じ**（`ISSUE_DECK_AGENT`へそのまま渡る。
 * 一致は`scripts/agent-cli.test.mjs`が確かめる）。DBの`agent`列も同じ語を文字列で持つ。
 */

export type AgentCapabilities = {
  /** Claude CodeのRemote Controlのように、画面からセッションへ繋げるか */
  remoteControl: boolean;
  /** Plan modeの計画をフック経由で画面から承認できるか */
  planModeApproval: boolean;
  /** サブスク枠に5時間枠があるか（ChatGPT〈Codex〉は週間枠だけ。#3859） */
  fiveHourWindow: boolean;
};

export type AgentDefinition = {
  /** 短い名前。バッジ・利用量の凡例など */
  label: string;
  /** CLIの名前。起動先・実行経路の表示など */
  toolLabel: string;
  /** 「担当 · モデル」の形で出すときの名前（全体レビューの担当・一括予約のモデルなど） */
  assigneeLabel: string;
  capabilities: AgentCapabilities;
};

/** 登録順＝画面に並べる順。先頭が既定 */
export const AGENT_IDS = ["claude", "codex", "gemini"] as const;

export type AgentId = (typeof AGENT_IDS)[number];

/** 選ばなかった経路はすべてこれで立つ */
export const DEFAULT_AGENT_ID: AgentId = AGENT_IDS[0];

export const AGENT_DEFINITIONS: Readonly<Record<AgentId, AgentDefinition>> = {
  gemini: {
    label: "Gemini",
    toolLabel: "Gemini（Antigravity CLI）",
    assigneeLabel: "Gemini",
    capabilities: { remoteControl: false, planModeApproval: false, fiveHourWindow: false },
  },
  claude: {
    label: "Claude",
    toolLabel: "Claude Code",
    assigneeLabel: "Claude Code",
    capabilities: { remoteControl: true, planModeApproval: true, fiveHourWindow: true },
  },
  codex: {
    label: "Codex",
    toolLabel: "Codex CLI",
    assigneeLabel: "Codex",
    capabilities: { remoteControl: false, planModeApproval: false, fiveHourWindow: false },
  },
};

export function getAgentDefinition(agent: AgentId): AgentDefinition {
  return AGENT_DEFINITIONS[agent];
}

export function agentLabel(agent: AgentId): string {
  return AGENT_DEFINITIONS[agent].label;
}

export function agentToolLabel(agent: AgentId): string {
  return AGENT_DEFINITIONS[agent].toolLabel;
}

export function agentAssigneeLabel(agent: AgentId): string {
  return AGENT_DEFINITIONS[agent].assigneeLabel;
}

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === "string" && (AGENT_IDS as readonly string[]).includes(value);
}

/**
 * 画面・APIから届いた値を既知の語だけに絞る。未知の値は`null`（呼び出し側が400で弾く）。
 * **黙って既定へ落とさない**（指定したつもりの種別と違うCLIが立つ方が分かりにくい）。
 */
export function parseAgentId(value: unknown): AgentId | null {
  return isAgentId(value) ? value : null;
}

/**
 * DBに入っている値を読む。**こちらは既定へ落とす**（列は文字列なので古い版・手書きの値がありうる）。
 */
export function readAgentId(value: unknown): AgentId {
  return parseAgentId(value) ?? DEFAULT_AGENT_ID;
}

/** 自分以外の種別（登録順）。「別のエージェントへ引き継ぐ」「反対側でレビューする」の候補 */
export function otherAgentIds(agent: AgentId): AgentId[] {
  return AGENT_IDS.filter((id) => id !== agent);
}

/**
 * 「別のエージェント」を1つ選ぶ。候補が複数あるときは登録順で最初のもの。
 * 登録が1種類だけなら自分自身を返す（別の担当がいないため）。
 */
export function alternativeAgentId(agent: AgentId): AgentId {
  return otherAgentIds(agent)[0] ?? agent;
}

/** `switch (agent)`の網羅検査。種別を足すと、ここへ届く`case`の漏れが型エラーになる */
export function assertNeverAgent(agent: never): never {
  throw new Error(`未対応のエージェントです: ${String(agent)}`);
}
