/**
 * 自動公開の開始を、AIの使用枠で見送る判定（#6278）。枠が尽きると全体レビューや自動修正が走らず
 * 公開が途中で止まるため、使用率が上限以上の間は自動で始めない。手動の公開と開始済みの公開には効かない。
 *
 * - Claudeは常に見る（自動修正と版上げが、レビュー担当に関係なくClaudeを使う）。本番レビューの担当が
 *   CodexならCodexの枠も見る
 * - 使用率を取得できないときも見送る
 * - リセット時刻を過ぎた枠の値は前の枠のものなので使わない
 * - APIの残高は取得する手段が無いので見ない
 */
import { fetchClaudeUsage } from "@/lib/claude/usage";
import { db } from "@/lib/db";
import { getCodexUsage } from "@/lib/dispatch/codex-usage";
import type { AutoPublishSettings } from "@/lib/publish-flow/auto-start";
import { resolveReleaseReviewAssignee } from "@/lib/release-review-assignee";

export type AutoPublishUsageWindow = {
  kind: "fiveHour" | "weekly";
  usedPercent: number;
  /** リセット時刻（epoch ms）。分からなければnull */
  resetsAt: number | null;
  /** 上限に達して拒否されている */
  rejected?: boolean;
};

export type AutoPublishAgentUsage = {
  agent: "claude" | "codex";
  /** 取得できなければnull */
  windows: AutoPublishUsageWindow[] | null;
};

export type AutoPublishUsageLimits = Pick<AutoPublishSettings, "maxFiveHourUsagePercent" | "maxWeeklyUsagePercent">;

const AGENT_NAMES = { claude: "Claude", codex: "Codex" } as const;
const WINDOW_NAMES = { fiveHour: "5時間枠", weekly: "週間枠" } as const;

/** 2つの上限がどちらも0なら確認しない（使用率の取得もしない） */
export function checksAutoPublishUsage(limits: AutoPublishUsageLimits): boolean {
  return limits.maxFiveHourUsagePercent > 0 || limits.maxWeeklyUsagePercent > 0;
}

/** 開始を見送る理由。開始してよければnull */
export function describeAutoPublishUsageBlock(
  limits: AutoPublishUsageLimits,
  usages: readonly AutoPublishAgentUsage[],
  now: Date,
): string | null {
  if (!checksAutoPublishUsage(limits)) return null;
  const reasons: string[] = [];
  for (const { agent, windows } of usages) {
    const name = AGENT_NAMES[agent];
    if (!windows || windows.length === 0) {
      reasons.push(`${name}の使用率を取得できません`);
      continue;
    }
    for (const window of windows) {
      const limit = window.kind === "fiveHour" ? limits.maxFiveHourUsagePercent : limits.maxWeeklyUsagePercent;
      if (limit <= 0 || (window.resetsAt !== null && window.resetsAt <= now.getTime())) continue;
      // 比率×100の誤差（0.58が57.999…になる）で境界を取りこぼさないよう丸める
      const used = Math.round(window.usedPercent * 100) / 100;
      if (window.rejected) reasons.push(`${name}の${WINDOW_NAMES[window.kind]}が上限に達しています`);
      else if (used >= limit) reasons.push(`${name}の${WINDOW_NAMES[window.kind]}が使用率${Math.floor(used)}%（上限${limit}%）`);
    }
  }
  return reasons.length > 0 ? reasons.join("・") : null;
}

/**
 * Claudeの使用率。取り直せず古い値しか無いときは取得できない扱いにする。
 * 取得は最小の推論1回（5分はキャッシュ）で、呼ぶのは開始の直前だけ
 */
async function loadClaudeUsage(): Promise<AutoPublishAgentUsage> {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) return { agent: "claude", windows: null };
  try {
    const usage = await fetchClaudeUsage(token);
    if (usage.stale) return { agent: "claude", windows: null };
    return {
      agent: "claude",
      windows: usage.windows.map((window) => ({
        kind: window.key === "5h" ? "fiveHour" : "weekly",
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt === null ? null : window.resetsAt * 1000,
        rejected: window.status === "rejected",
      })),
    };
  } catch {
    return { agent: "claude", windows: null };
  }
}

/**
 * Codexの使用率。転記から報告された値はCodexを動かしたときしか更新されないため、古くても
 * リセット前の枠は最後の値で判定する
 */
async function loadCodexUsage(): Promise<AutoPublishAgentUsage> {
  const usage = await getCodexUsage().catch(() => null);
  return {
    agent: "codex",
    windows:
      usage?.windows.map((window) => ({
        kind: window.durationMs <= 24 * 60 * 60_000 ? "fiveHour" : "weekly",
        usedPercent: window.usedPercent,
        // `expired`の枠もリセット時刻で落ちる
        resetsAt: window.resetsAt * 1000,
      })) ?? null,
  };
}

/** 公開で使うAIの使用率を集める */
export async function loadAutoPublishUsage(): Promise<AutoPublishAgentUsage[]> {
  const setting = await db.appSetting.findUnique({
    where: { id: 1 },
    select: {
      appAiModelReasoning: true,
      aiExecutionProvider: true,
      releaseReviewAgent: true,
      releaseReviewClaudeModel: true,
      releaseReviewCodexModel: true,
    },
  });
  const reviewer = resolveReleaseReviewAssignee(setting).agent;
  return Promise.all([loadClaudeUsage(), ...(reviewer === "codex" ? [loadCodexUsage()] : [])]);
}
