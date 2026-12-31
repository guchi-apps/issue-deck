import {
  CLAUDE_LOCAL_MODEL_DEFAULT,
  CODEX_MODEL_DEFAULT,
  encodeBulkReserveModel,
  parseBulkReserveModelChoice,
  parseClaudeLocalModel,
  parseCodexLocalModel,
  type ClaudeLocalModel,
  type CodexLocalModel,
} from "@/lib/app-settings";
import { hostSupportsAgent, type DispatchAgent } from "@/lib/dispatch/dispatch-job";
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

/**
 * 設定カードの「全体レビューのモデル」（#5754）。担当とモデルを1つの選択欄にまとめるための値で、
 * `inherit`か`<agent>:<model>`（一括予約と同じ形式。選択肢は`BULK_RESERVE_MODEL_GROUPS`）。
 * 保存先は担当とモデルの別々の列のままで、画面の外にこの形は持ち出さない。
 */
export const RELEASE_REVIEW_MODEL_INHERIT = "inherit";

export function releaseReviewModelValue(
  setting: Pick<ReleaseReviewTargetSetting, "agent" | "claudeModel" | "codexModel">,
): string {
  if (setting.agent === "claude") return encodeBulkReserveModel({ agent: "claude", model: setting.claudeModel });
  if (setting.agent === "codex") return encodeBulkReserveModel({ agent: "codex", model: setting.codexModel });
  return RELEASE_REVIEW_MODEL_INHERIT;
}

/** 選んだ値を保存する項目へ直す。選ばなかった側のモデルは変えない。読めない値は`null` */
export function releaseReviewModelPatch(
  value: string,
): Partial<Pick<ReleaseReviewTargetSetting, "agent" | "claudeModel" | "codexModel">> | null {
  if (value === RELEASE_REVIEW_MODEL_INHERIT) return { agent: "inherit" };
  const choice = parseBulkReserveModelChoice(value);
  if (!choice || choice.agent === "gemini") return null;
  return choice.agent === "claude"
    ? { agent: "claude", claudeModel: choice.model }
    : { agent: "codex", codexModel: choice.model };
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
        reason: `設定で実行先に指定した${formatDispatchHostName(setting.host)}が使えないため、実行しませんでした（オフライン・未対応・このリポジトリが未登録のいずれか）。設定＞AI・モデル＞本番レビューで、他のホストで実行するよう変えられます`,
      };
    }
  }
  const first = eligibleHosts[0];
  return first ? { host: first } : { host: null, reason: "" };
}

/** 設定カードが持つホストの状態（`/api/settings/release-review-execution`の`hosts`。表示順に並べ済み） */
export type ReleaseReviewHostStatus = {
  name: string;
  label: string;
  online: boolean;
  verify: boolean;
  review: boolean;
  codex: boolean;
};

type ReleaseReviewPhase = "verify" | "review";

/** そのホストへ積めない理由。積めるなら`null`。ジョブを積む側の適格性判定と同じ条件（リポジトリごとの条件を除く） */
function ineligibleReason(host: ReleaseReviewHostStatus | undefined, phase: ReleaseReviewPhase, agent: DispatchAgent): string | null {
  if (!host?.online) return "オフラインの";
  if (phase === "verify") return host.verify ? null : "統合検証に未対応の";
  if (!host.review) return "全体レビューに未対応の";
  return hostSupportsAgent({ codexCapable: host.codex }, agent) ? null : "Codexに未対応の";
}

/**
 * 設定カードの「いまの実効」（#5740）。オンラインかどうかだけでなく、ジョブを積むときと同じ適格性
 * （能力の申告・担当エージェントの対応）と同じ選び方（`pickReleaseReviewTargetHost`）で、
 * 統合検証と全体レビューの実行先を別々に出す。リポジトリごとの条件はここでは分からないので扱わない。
 */
export function describeReleaseReviewEffectiveHosts(params: {
  hosts: readonly ReleaseReviewHostStatus[];
  setting: Pick<ReleaseReviewTargetSetting, "host" | "hostFallback">;
  agent: DispatchAgent;
}): { verify: string; review: string } {
  const { hosts, setting, agent } = params;
  const labelOf = (name: string) => hosts.find((host) => host.name === name)?.label ?? formatDispatchHostName(name);
  const specified = setting.host === RELEASE_REVIEW_HOST_AUTO ? null : setting.host;

  function describe(phase: ReleaseReviewPhase, preferredHost: string | null): { host: string | null; text: string } {
    const eligibleHosts = hosts.filter((host) => ineligibleReason(host, phase, agent) === null).map((host) => host.name);
    const { host } = pickReleaseReviewTargetHost({ eligibleHosts, setting, preferredHost });
    const reason = specified === null ? null : ineligibleReason(hosts.find((row) => row.name === specified), phase, agent);
    const why = specified !== null && reason !== null ? `${labelOf(specified)}は${reason}` : null;
    if (host === null) {
      const cause = why !== null && !setting.hostFallback ? why : "実行できるホストがない";
      return { host, text: `実行しない（${cause}ため、失敗として記録）` };
    }
    if (specified === null) return { host, text: `${labelOf(host)}（自動）` };
    if (host === specified) return { host, text: labelOf(host) };
    return { host, text: `${labelOf(host)}（${why !== null ? `${why}ため` : "統合検証と同じホスト"}）` };
  }

  const verify = describe("verify", null);
  // 全体レビューは、適格なら統合検証を実行するホストで続ける（証跡の在りか。#4763）
  const review = describe("review", verify.host);
  return { verify: verify.text, review: review.text };
}
