import { fetchClaudeUsage, peekClaudeUsage, type ClaudeUsageWindow } from "@/lib/claude/usage";
import { isClaudeFiveHourWindowActive } from "@/lib/widget-usage";

export type PassiveClaudeUsage = {
  windows: ClaudeUsageWindow[];
  /** 値を観測した時刻（epoch ms） */
  fetchedAt: number;
  /** 取り直そうとして失敗し、前の値を返している */
  stale?: boolean;
};

/**
 * 人の操作を伴わない読み取り（ウィジェット#4890・ヘッダーのゲージ#5927）。
 *
 * 値は探り（推論1回）でしか取れず、送信が5時間枠を開始する。取り直すのは5時間枠が動いている間と、
 * 呼び出し側が「いま枠を使っている」と分かっている間（`inUse`）だけで、他は最後に見た値を返す。
 * 一度も取れていなければnull。
 */
export async function readClaudeUsagePassively(
  token: string | undefined,
  nowMs: number,
  inUse: () => Promise<boolean> = async () => false,
): Promise<PassiveClaudeUsage | null> {
  const cached = peekClaudeUsage();
  if (!token) return cached;
  const active = cached !== null && isClaudeFiveHourWindowActive(cached.windows, nowMs);
  if (!active && !(await inUse().catch(() => false))) return cached;
  try {
    return await fetchClaudeUsage(token);
  } catch {
    return cached && { ...cached, stale: true };
  }
}
