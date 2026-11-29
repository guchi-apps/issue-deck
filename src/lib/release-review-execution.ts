import {
  CLAUDE_LOCAL_MODEL_DEFAULT,
  CODEX_MODEL_DEFAULT,
  parseClaudeLocalModel,
  parseCodexLocalModel,
  type ClaudeLocalModel,
  type CodexLocalModel,
} from "@/lib/app-settings";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";

/**
 * 本番レビュー（リリース候補の統合検証・全体レビュー）の担当と実行ホストの設定（#5721）。
 *
 * 既定（`inherit`・`auto`・フォールバックあり）は設定追加前と同じ動き——担当はアプリ内AI（推論）に従い、
 * ホストはDeskMini優先の表示順（`sortDispatchHosts`）の先頭。値の読み書きは
 * `/api/settings/release-review-execution`、ジョブを積む側は`AppSetting`を直接読んでここの関数へ渡す。
 */

export const RELEASE_REVIEW_AGENT_OPTIONS = [
  { value: "inherit", label: "アプリ内AI（推論）に従う" },
  { value: "claude", label: "Claude Code" },
  { value: "codex", label: "Codex CLI" },
] as const;
export type ReleaseReviewAgentSetting = (typeof RELEASE_REVIEW_AGENT_OPTIONS)[number]["value"];

/** ホストの「自動」（DeskMini優先の表示順の先頭）を表す値。それ以外は`DispatchHost.name` */
export const RELEASE_REVIEW_HOST_AUTO = "auto";

export type ReleaseReviewTargetSetting = {
  agent: ReleaseReviewAgentSetting;
  claudeModel: ClaudeLocalModel;
  codexModel: CodexLocalModel;
  host: string;
  hostFallback: boolean;
};

export const RELEASE_REVIEW_TARGET_DEFAULTS: ReleaseReviewTargetSetting = {
  agent: "inherit",
  claudeModel: CLAUDE_LOCAL_MODEL_DEFAULT,
  codexModel: CODEX_MODEL_DEFAULT,
  host: RELEASE_REVIEW_HOST_AUTO,
  hostFallback: true,
};

export function parseReleaseReviewAgent(value: unknown): ReleaseReviewAgentSetting | null {
  return RELEASE_REVIEW_AGENT_OPTIONS.some((option) => option.value === value)
    ? (value as ReleaseReviewAgentSetting)
    : null;
}

/** ホスト名の形だけを検証する（存在するかは問わない。オフラインのホストも選べるようにするため） */
export function parseReleaseReviewHost(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed) ? trimmed : null;
}

/** DBの`AppSetting`行（未作成・不正値を含む）から設定を読む。不正値は既定へ倒す */
export function readReleaseReviewTarget(
  setting:
    | {
        releaseReviewAgent?: unknown;
        releaseReviewClaudeModel?: unknown;
        releaseReviewCodexModel?: unknown;
        releaseReviewHost?: unknown;
        releaseReviewHostFallback?: unknown;
      }
    | null
    | undefined,
): ReleaseReviewTargetSetting {
  const d = RELEASE_REVIEW_TARGET_DEFAULTS;
  return {
    agent: parseReleaseReviewAgent(setting?.releaseReviewAgent) ?? d.agent,
    claudeModel: parseClaudeLocalModel(setting?.releaseReviewClaudeModel) ?? d.claudeModel,
    codexModel: parseCodexLocalModel(setting?.releaseReviewCodexModel) ?? d.codexModel,
    host: parseReleaseReviewHost(setting?.releaseReviewHost) ?? d.host,
    hostFallback: typeof setting?.releaseReviewHostFallback === "boolean" ? setting.releaseReviewHostFallback : d.hostFallback,
  };
}

export type ReleaseReviewHostPick = { host: string } | { host: null; reason: string };

/**
 * 適格なホスト（表示順に並べ済み）から実行ホストを選ぶ純関数。
 *
 * - `preferredHost`（全体レビューで、証跡のある統合検証の実行ホスト。#4763）が適格なら最優先。
 *   証跡はそのホストのローカルファイルなので、設定のホストより優先する
 * - 次に設定のホスト。適格でなければ、フォールバックありなら表示順の先頭、なしなら理由付きで`null`
 * - 自動なら表示順の先頭
 */
export function pickReleaseReviewTargetHost(params: {
  eligibleHosts: readonly string[];
  setting: Pick<ReleaseReviewTargetSetting, "host" | "hostFallback">;
  preferredHost?: string | null;
}): ReleaseReviewHostPick {
  const { eligibleHosts, setting, preferredHost } = params;
  if (preferredHost && eligibleHosts.includes(preferredHost)) return { host: preferredHost };
  if (setting.host !== RELEASE_REVIEW_HOST_AUTO) {
    if (eligibleHosts.includes(setting.host)) return { host: setting.host };
    if (!setting.hostFallback) {
      return {
        host: null,
        reason: `設定で実行ホストに指定した${formatDispatchHostName(setting.host)}が使えないため、実行しませんでした（オフライン・未対応・このリポジトリが未登録のいずれか）。設定＞AI・モデル＞本番レビューで、他のホストで実行するよう変えられます`,
      };
    }
  }
  const first = eligibleHosts[0];
  return first ? { host: first } : { host: null, reason: "" };
}
