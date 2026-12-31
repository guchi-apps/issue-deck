import {
  classifyManualStepToolCall,
  MANUAL_STEP_COMMAND_MAX_LENGTH,
  type ManualStepCommandTarget,
  type ManualStepToolContext,
} from "@/lib/manual-step-approval";

/**
 * 手作業セッションが、これから行う操作を一覧にして出し、まとめて承認を取る形（#6760）。
 *
 * 一覧は、**表示するだけの`cat`のヒアドキュメント**として届く（形は`scripts/prompts/manual-step-agent.md`）。
 * 専用のスクリプトを作らないのは、同じ名前の別物を実行させないため。`cat`なら、IssueDeckが一覧として
 * 扱わなかったときも、文字が表示されるだけで終わる。
 *
 * **一覧の承認は、種類や範囲ではなく「コマンドの完全一致」にだけ効く。** 影響の判定は説明用の正規表現で、
 * 当たらない操作が安全とは言えないため、範囲で広げると見せていない操作まで通る。
 */

export const COMMAND_PLAN_TOOL_NAME = "CommandPlan";
export const COMMAND_PLAN_MAX_ITEMS = 20;
export const COMMAND_PLAN_MAX_USES = 5;
/** 承認してから効く時間 */
export const COMMAND_PLAN_VALID_MS = 3 * 60 * 60 * 1000;

const DELIMITER = "MANUAL_STEP_PLAN";
const PLAN_COMMAND = new RegExp(`^\\s*cat <<'${DELIMITER}'\\n([\\s\\S]*?)\\n${DELIMITER}\\s*$`);

export type CommandPlanItem = {
  title: string;
  condition: string | null;
  undo: string | null;
  command: string;
  target: ManualStepCommandTarget;
  impact: string[];
  maxUses: number;
};

export type CommandPlanParseResult =
  /** 一覧ではない。普通のコマンドとして判定する */
  | { kind: "none" }
  /** 一覧のつもりだが受け付けられない。`reason`はエージェントへ返る */
  | { kind: "invalid"; reason: string }
  /** 承認が要る操作が1件も無い */
  | { kind: "nothing" }
  | { kind: "plan"; summary: string; items: CommandPlanItem[] };

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() !== "" && value.length <= max ? value.trim() : null;

const invalid = (reason: string): CommandPlanParseResult => ({
  kind: "invalid",
  reason: `操作の一覧を受け付けられません: ${reason}`,
});

export function parseCommandPlan(
  toolName: string,
  input: Record<string, unknown>,
  context: ManualStepToolContext,
): CommandPlanParseResult {
  if (toolName !== "Bash" || typeof input.command !== "string") return { kind: "none" };
  const match = PLAN_COMMAND.exec(input.command);
  // 終端の行が途中にもあると、続きは一覧ではなくコマンドとして実行される
  if (!match || match[1].split("\n").includes(DELIMITER)) return { kind: "none" };

  let payload: { summary?: unknown; items?: unknown } | null;
  try {
    payload = JSON.parse(match[1]);
  } catch {
    return invalid("JSONとして読めません。");
  }
  const summary = text(payload?.summary, 500);
  if (!summary) return invalid("`summary`（全体で何をするか。500字まで）がありません。");
  const rows = payload?.items;
  if (!Array.isArray(rows) || rows.length === 0) return invalid("`items`がありません。");
  if (rows.length > COMMAND_PLAN_MAX_ITEMS) return invalid(`操作は${COMMAND_PLAN_MAX_ITEMS}件までです。`);

  const items: CommandPlanItem[] = [];
  for (const [index, row] of rows.entries()) {
    const label = `${index + 1}件目の`;
    const title = text(row?.title, 300);
    if (!title) return invalid(`${label}\`title\`（何がどうなるかの文章。300字まで）がありません。`);
    const command = row?.command;
    // 前後の空白も含めて完全一致で照合するので、整えずにそのまま持つ
    if (typeof command !== "string" || command.trim() === "" || command.length > MANUAL_STEP_COMMAND_MAX_LENGTH) {
      return invalid(`${label}\`command\`が無いか、長すぎます。`);
    }
    for (const key of ["when", "undo"] as const) {
      if (row[key] !== undefined && !text(row[key], 300)) return invalid(`${label}\`${key}\`は300字までの文章です。`);
    }
    const maxUses = row.times ?? 1;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > COMMAND_PLAN_MAX_USES) {
      return invalid(`${label}\`times\`は1〜${COMMAND_PLAN_MAX_USES}の整数です。`);
    }
    if (items.some((item) => item.command === command)) {
      return invalid(`${label}\`command\`が、前の操作と同じです。繰り返すなら\`times\`で回数を書いてください。`);
    }
    const decision = classifyManualStepToolCall("Bash", { command }, context);
    if (decision.kind === "deny") return invalid(`${label}コマンドは実行できない書き方です。${decision.reason}`);
    if (decision.kind === "pass") continue;
    items.push({
      title,
      condition: text(row.when, 300),
      undo: text(row.undo, 300),
      command,
      target: decision.target,
      impact: decision.impact,
      maxUses,
    });
  }
  return items.length === 0 ? { kind: "nothing" } : { kind: "plan", summary, items };
}
