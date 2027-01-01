import { type GeminiModel, type LaunchEffort } from "@/lib/app-settings";
import type { CodexLocalModel, JobClaudeModel } from "@/lib/app-settings";
import type { ReviewDeepSeekModel } from "@/lib/review-deepseek";
import {
  AGENT_IDS,
  DEFAULT_AGENT_ID,
  agentToolLabel,
  assertNeverAgent,
  otherAgentIds,
  parseAgentId,
  type AgentId,
} from "@/lib/agents/registry";
import { isCodeReviewExcludedRepository } from "@/lib/code-review-excluded-repos";
// 型だけのimport（コンパイル時に消える）。`host-checkout.ts`側も`DispatchHostView`を
// 型としてしか使わないため、実行時の循環importにはならない（`host-metrics.ts`と同じ）
import type { DispatchHostCheckout } from "@/lib/dispatch/host-checkout";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
// 型だけのimport（コンパイル時に消える）。`host-metrics.ts`側も`DispatchHostView`を
// 型としてしか使わないため、実行時の循環importにはならない
import type { DispatchHostLaunchHold, DispatchHostMetrics } from "@/lib/dispatch/host-metrics";
// 型だけのimport（コンパイル時に消える）。`host-reboot.ts`側も`DispatchHostView`・
// `DispatchJobView`を型としてしか使わないため、実行時の循環importにはならない
import type { DispatchHostReboot } from "@/lib/dispatch/host-reboot";
// 型だけのimport（コンパイル時に消える）。`preview-server.ts`側も`DispatchHostView`を
// 型としてしか使わないため、実行時の循環importにはならない（`host-checkout.ts`と同じ）
import type { DispatchHostPreview } from "@/lib/dispatch/preview-server";
import type { DispatchPlanReviewSession } from "@/lib/dispatch/plan-review-session";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { parseRepositoryFullName } from "@/lib/local-session";
// 対話が要るコマンドの表記は`manual-step-command.ts`が持つ（判定もそちら）。ここでは
// 理由文の出し分けに使うためだけに`op signin`の表記を借りる（#2401）
import {
  OP_SIGNIN_COMMAND,
  type ManualStepRunTarget,
} from "@/lib/manual-step-command";

/**
 * サブPCへのディスパッチ（#1179）で使う純粋関数と定数。
 *
 * DBに触る処理は`src/lib/dispatch/jobs.ts`、認証は`dispatch-auth.ts`。ここは
 * 「値の検証」と「時間で状態が変わる判定」だけを持ち、テストで固定できるようにしている。
 */

/** ジョブの状態。Prismaの`DispatchJobStatus`と同じ並び */
export type DispatchJobStatus =
  | "QUEUED"
  | "CLAIMED"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "SKIPPED"
  | "TIMEOUT"
  | "CANCELED";

/**
 * ジョブの種別（#1332）。Prismaの`DispatchJobKind`と同じ並び。
 *
 * - `LAUNCH` … セッションを立てる（従来のジョブ）
 * - `INTERRUPT` … 走っている処理を中断する（`tmux send-keys … C-c`）。セッションは残る
 * - `KILL` … セッションごと畳む（`tmux kill-session`）
 * - `INSTRUCTION` … 走っているセッションへ追加指示を1行流す（#1012）。pollerが3段階プロトコル
 *   （状態確認 → 本文のみ送出 → 反映の再確認 → 確定キーを別送）で送る。**Codexのセッションへは
 *   `codex queue`で積む**（#2519。`send-keys`を使わないので3段階プロトコルを通らない）
 * - `PLAN_REVIEW` … 計画の関門（G1・#1218）のセッションを立てる（#1855）。計画コメントの投稿を
 *   契機に自動で積まれ、対象リポジトリの`origin/develop`のスナップショットを読んで指摘を
 *   Issueコメントへ投稿する。**worktreeは作らず、レビュー1本で終わってセッションごと畳む**
 * - `CODE_REVIEW` … リポジトリ全体のコードレビューのセッションを立てる（#698）。`PLAN_REVIEW`と
 *   同じく`origin/develop`のスナップショットを読むだけで、指摘は**レビュー用に1件作ったIssueへの
 *   コメント**として返す。人が画面から押して起こす
 * - `MANUAL_STEP_SESSION` … 手作業Issueを実施するエージェントセッションを立てる（#2771）。
 *   手作業アシスタントの代行実行（`MANUAL_STEP`）が本文のコマンドをpollerが1件ずつ実行するのに
 *   対し、こちらは`LAUNCH`と同じくtmuxセッションを1本立て、本文の手順を止まるところまで
 *   流す（#2830。人が呼ばれるのは代行できない手順・失敗・クローズの可否のときだけで、
 *   答える先は`AskUserQuestion`の回答パネル・Claude Codeアプリの両方から
 *   答えられる）。**worktreeは作らず**、cwdはリポジトリごとの固定ディレクトリ。実装セッションと
 *   同じ枠を使う（`SESSION_LAUNCH_JOB_KINDS`）
 * - `MANUAL_STEP_ABORT` … 走っている代行実行を止める（#1882）。pollerが
 *   `systemctl --user stop issue-deck-manual-step-<対象ジョブID>`を実行する。**セッションを
 *   操作するジョブではない**（相手はtmuxではなくtransient unit）ので`SESSION_CONTROL_JOB_KINDS`
 *   には入れない
 * - `PREVIEW` … 確認環境（#2444）を起こす・最新へ入れ替える・止める。pollerが
 *   `scripts/start-preview-dev.sh`を実行する。**Issueに紐づかない**（対象はリポジトリ）ので
 *   `issueNumber`には埋め草の0が入り、セッションも立てない
 * - `REBOOT` … ホストごと再起動する（#2496）。pollerがセッションが0本であることを実機で
 *   確かめ直してから`sudo reboot`を打つ。**`SELF_UPDATE`とは別物**で、あちらが畳むのは
 *   pollerのプロセスだけ（`exec`で入れ替わるためセッションは残る）なのに対し、こちらは
 *   OSごと落ちるため走っているセッションは戻らない。対象はホストなので`issueNumber`は0
 * - `CODEX_PAIRING` … CodexのRemote Control相当（#2524）。pollerが
 *   `codex remote-control start` / `pair`を打ち、**10分で切れるペアリングコードを画面へ返す**。
 *   Claude Code側（#1219）がセッションごとのURLなのに対し、こちらは**ホストに紐づく**
 *   （`serverName`はホスト名で、Issueごとには分かれない）ので`issueNumber`は0
 * - `PR_REVIEW` … develop向けPRのAIレビュー（#3990）。PR番号・base/head SHA・agentを専用列で持ち、
 *   `activeKey`は`repository + PR + head SHA + agent`。**GitHub Actionsは結果を待たずに積んで終わり**、
 *   サブPCのpollerが取ってCodex CLIを走らせ、完了の報告で最終マージ判定（`auto-merge`ジョブ）が
 *   再開される。`CODE_REVIEW`（リポジトリ全体を人が起こす）とは別物。**`issueNumber`にはPR番号を
 *   埋め草として入れる**（必須列。GitHubはIssueとPRで番号を共有するので衝突しない）
 * - `RELEASE_VERIFY` … リリースPR（base=`main`）の固定内容に対する統合検証（#4237）。`PR_REVIEW`と
 *   同じ専用列（PR番号・base/head SHA）を使い、`activeKey`は`release_verify:repo#PR@base:head:kind`。
 *   サブPCがmainとリリースheadの統合状態でビルド・テストし、結果は`ReleaseVerification`へ記録する
 * - `RELEASE_REVIEW` … リリースPRの差分全体のAIレビュー（#4238）。`activeKey`は`release_review:repo#PR@base:head`。
 *   担当（claude／codex）とモデルは`resolveReleaseReviewAssignee`で決めて`agent`列と表示へ載せる。結果は`ReleaseVerification`（`ai_review`）へ記録する
 * - `RELEASE_FIX` … 新方式の公開の自動修正（#5714）。`activeKey`は`release_fix:<PublicationFixのID>`。
 *   リリースブランチを直して`release-fix/*`へpushするだけで、取り込むかはサーバーが決める。`issueNumber`はPR番号の埋め草
 * - `REMOTE_SESSION` … Issueに紐づかないリモートセッションを立てる（#4743）。リポジトリの既定ブランチから
 *   作ったworktreeで`claude --remote-control`を起こし、Remote ControlのURLを報告する。tmux名は
 *   `<repo>-remote-<8文字>`で`tmuxSessionName`列に載せて渡す。`issueNumber`は埋め草の0
 * - `REMOTE_SESSION_KILL` … そのリモートセッションを畳み、worktreeを片付ける（#4743）
 *
 * - `SECRET_PROVISION` … 設定「秘密値」で入力された秘密値を1Passwordへ登録し、GitHubのsecretへ同期する（#6452）。
 *   **値はジョブに載せない**（ランナーが専用の受け口から1回だけ受け取る。`secret-input-run.ts`）
 *
 * かつての質問ジョブ（`QUESTION`・#1294と`CROSS_REPO_QUESTION`・#1454）は、質問機能の入口（#5047）に
 * 続いてバックエンドも撤去した（#5051）。DBのenumからも外し、過去の行はマイグレーションで消している。
 */
export type DispatchJobKind =
  | "LAUNCH"
  | "INTERRUPT"
  | "KILL"
  | "INSTRUCTION"
  | "MANUAL_STEP"
  | "MANUAL_STEP_ABORT"
  | "PLAN_REVIEW"
  | "SELF_UPDATE"
  | "CODE_REVIEW"
  | "PREVIEW"
  | "REBOOT"
  | "CODEX_PAIRING"
  | "MANUAL_STEP_SESSION"
  | "PR_REVIEW"
  | "REVIEW_FIX"
  | "CHAT_TURN"
  | "RELEASE_VERIFY"
  | "RELEASE_REVIEW"
  | "RELEASE_FIX"
  | "REMOTE_SESSION"
  | "REMOTE_SESSION_KILL"
  | "IOS_WIDGET_SNAPSHOT"
  | "SECRET_PROVISION";

/**
 * 既に立っているセッションを操作するジョブ（起動しないジョブ）。
 *
 * **払い出しの可否は種別ごとに違う。** `INTERRUPT`・`KILL`は`sessionControlCapable`、
 * `INSTRUCTION`は`instructionCapable`を申告したホストにだけ配る（`claimDispatchJobs`）。
 * 前者が送るのは固定の`C-c`だけなのに対し、後者は**内容のある文字列**を送るため、
 * 対応していないpollerへ渡したときの事故の質が違う。
 */
export const SESSION_CONTROL_JOB_KINDS = ["INTERRUPT", "KILL", "INSTRUCTION"] as const;

export type SessionControlJobKind = (typeof SESSION_CONTROL_JOB_KINDS)[number];

export function isSessionControlJobKind(kind: DispatchJobKind): kind is SessionControlJobKind {
  return (SESSION_CONTROL_JOB_KINDS as readonly DispatchJobKind[]).includes(kind);
}

/**
 * tmuxセッションを立てるジョブ＝**同時実行数の枠を消費するジョブ**（#1544）。
 *
 * 払い出しの空き計算（`claimDispatchJobs`）・画面の実行キュー（`summarizeDispatchQueue`）・
 * 「先頭へ上げる」（`prioritizeDispatchJob`）は、**すべて同じ集合を見る必要がある**。
 * 枠の計算だけが横断質問（#1454・#5051で撤去）を含み画面が`LAUNCH`しか数えていなかったため、
 * そのセッションが枠を埋めていても「実行中 0/2」と出ていた。
 *
 * 制御ジョブ（`SESSION_CONTROL_JOB_KINDS`）は含めない。あちらは**枠外で先に配られる**（#1332）。
 */
export const SESSION_LAUNCH_JOB_KINDS = [
  "LAUNCH",
  "PLAN_REVIEW",
  "CODE_REVIEW",
  "MANUAL_STEP_SESSION",
  "REVIEW_FIX",
] as const;

export type SessionLaunchJobKind = (typeof SESSION_LAUNCH_JOB_KINDS)[number];

export function isSessionLaunchJobKind(kind: DispatchJobKind): kind is SessionLaunchJobKind {
  return (SESSION_LAUNCH_JOB_KINDS as readonly DispatchJobKind[]).includes(kind);
}

/**
 * 立てたセッションの名前が`<リポジトリ名>-issue-<番号>`の規約に従い、**pollerの
 * `report_sessions`から`DispatchSession`の行として報告される種別**（#2443）。
 *
 * 計画レビュー（#1855）とコードレビュー（#698）は、セッション名を
 * `<リポジトリ名>-plan-review-<番号>`・`<リポジトリ名>-code-review-<番号>`と
 * 規約から外してあるため、報告の対象（`scripts/subpc-dispatch-poller.sh`の
 * `^(.+)-issue-([1-9][0-9]*)$`）に載らない。**「セッションが立っているか」を
 * `DispatchSession`で確かめる処理は、この集合だけを対象にする**——外の種別を混ぜると、
 * 同じIssueの実装セッションの行に誤って一致する（`findSessionsForStaleLaunchJobs`）。
 *
 * 種別が増えるたびに同じ判断を繰り返さないよう、ここを一箇所の正とする。
 */
export const SESSION_REPORTED_JOB_KINDS = [
  "LAUNCH",
  "MANUAL_STEP_SESSION",
] as const satisfies readonly SessionLaunchJobKind[];

export type SessionReportedJobKind = (typeof SESSION_REPORTED_JOB_KINDS)[number];

export function isSessionReportedJobKind(kind: DispatchJobKind): kind is SessionReportedJobKind {
  return (SESSION_REPORTED_JOB_KINDS as readonly DispatchJobKind[]).includes(kind);
}

/** 画面・pollerとやり取りするときの表記（小文字）を内部の表現へ写す */
export function parseDispatchJobKind(value: unknown): DispatchJobKind | null {
  // **省略時は`LAUNCH`。** 既存の呼び出し元（実装開始ダイアログなど）は`kind`を送らない
  if (value === undefined || value === null || value === "launch") return "LAUNCH";
  if (value === "interrupt") return "INTERRUPT";
  if (value === "kill") return "KILL";
  if (value === "instruction") return "INSTRUCTION";
  if (value === "manual_step") return "MANUAL_STEP";
  if (value === "manual_step_abort") return "MANUAL_STEP_ABORT";
  if (value === "plan_review") return "PLAN_REVIEW";
  if (value === "self_update") return "SELF_UPDATE";
  if (value === "code_review") return "CODE_REVIEW";
  if (value === "preview") return "PREVIEW";
  if (value === "reboot") return "REBOOT";
  if (value === "codex_pairing") return "CODEX_PAIRING";
  if (value === "manual_step_session") return "MANUAL_STEP_SESSION";
  if (value === "review_fix") return "REVIEW_FIX";
  if (value === "pr_review") return "PR_REVIEW";
  if (value === "release_verify") return "RELEASE_VERIFY";
  if (value === "release_review") return "RELEASE_REVIEW";
  if (value === "release_fix") return "RELEASE_FIX";
  if (value === "remote_session") return "REMOTE_SESSION";
  if (value === "remote_session_kill") return "REMOTE_SESSION_KILL";
  if (value === "ios_widget_snapshot") return "IOS_WIDGET_SNAPSHOT";
  return null;
}

/**
 * ローカルセッションで起こすエージェントCLI（#2505）。**`scripts/lib/agent-cli.sh`の
 * `AGENT_CLI_KINDS`と同じ語で、そのまま`ISSUE_DECK_AGENT`へ渡る。**
 *
 * 画面で選ばせるのは「起動ジョブ（`LAUNCH`）をどのCLIで立てるか」だけで、付けるラベル・
 * 積むジョブの種類・進捗の報告は変わらない（変わるのはtmuxの中で立つコマンドだけ。
 * [docs/multi-agent/codex.md](../../../docs/multi-agent/codex.md)）。
 */
export const DISPATCH_AGENTS = AGENT_IDS;

/** 種別の正は`@/lib/agents/registry`（#5720）。ここは既存の呼び出し側のための別名 */
export type DispatchAgent = AgentId;

/** 既定のエージェント。**選ばなかった経路はすべてこれで立つ**（従来どおりの挙動） */
export const DEFAULT_DISPATCH_AGENT: DispatchAgent = DEFAULT_AGENT_ID;

/**
 * 画面・APIから届いた値を既知の語だけに絞る。未知の値は`null`（400で弾く）。
 *
 * **黙って既定へ落とさない。** Codexを指定したつもりでClaude Codeが立つ方が、その場で
 * 断られるより分かりにくい（`agent_cli_resolve_kind`と同じ向き）。
 */
export function parseDispatchAgent(value: unknown): DispatchAgent | null {
  return parseAgentId(value);
}

/**
 * DBに入っている値を読む。**こちらは既定へ落とす** — 列を手で書き換えられても、
 * pollerへ届く語は`DISPATCH_AGENTS`のどれかにしかならない（`parsePreviewAction`と同じ作法）。
 */
export function readDispatchAgent(value: unknown): DispatchAgent {
  return parseDispatchAgent(value) ?? DEFAULT_DISPATCH_AGENT;
}

/**
 * エージェント別の新規実行の一時停止理由（#2994）。`null`＝稼働中。
 *
 * - `manual` … 人がトグルをOFFにした。人がONに戻すまで自動では解除しない
 * - `usage_limit` … サブスク枠を使い切ったと自動検知してOFFにした。枠が回復すれば自動で解除する
 *
 * 自動検知（`sweepAgentUsageLimitPause`・`jobs.ts`）が上書きしてよいのは`usage_limit`だけで、
 * `manual`は人がトグルをONに戻すまで触らない。
 */
export const AGENT_PAUSE_REASONS = ["manual", "usage_limit"] as const;

export type AgentPauseReason = (typeof AGENT_PAUSE_REASONS)[number];

/**
 * DBに入っている値を読む。**知らないコードは`null`（＝稼働中）へ落とす**
 * （`parseSessionReapReason`と同じ作法。列は`String?`なので古い版・知らない値がありうる）。
 */
export function parseAgentPauseReason(value: unknown): AgentPauseReason | null {
  if (typeof value !== "string") return null;
  return (AGENT_PAUSE_REASONS as readonly string[]).includes(value)
    ? (value as AgentPauseReason)
    : null;
}

/** 画面へ返すエージェント別の一時停止状態。エージェントごとの理由（稼働中なら`null`） */
export type DispatchAgentPauseState = Record<Exclude<DispatchAgent, "gemini">, AgentPauseReason | null> & { gemini?: AgentPauseReason | null };

/** 画面・ログに出す表示名（`agent_cli_display_name`と揃える） */
export function describeDispatchAgent(agent: DispatchAgent): string {
  return agentToolLabel(agent);
}

/**
 * ジョブに載っているモデルのうち、そのエージェントのもの（#5720）。モデルの列は種別ごとに
 * 分かれている（`claudeModel`・`codexModel`）ため、種別を足したら列とここの`case`を足す。
 */
export function dispatchJobAgentModel(
  job: { agent: DispatchAgent; claudeModel?: string | null; codexModel?: string | null; geminiModel?: string | null },
): string | null {
  switch (job.agent) {
    case "claude":
      return job.claudeModel ?? null;
    case "codex":
      return job.codexModel ?? null;
    case "gemini":
      return job.geminiModel ?? null;
    default:
      return assertNeverAgent(job.agent);
  }
}

/** 計画レビューの担当表示（「Codex CLI・gpt-5」のように、エージェント名とモデルを文字で出す。#5648）。 */
export function describePlanReviewAssignee(
  job: Pick<DispatchJobView, "agent" | "claudeModel" | "codexModel" | "geminiModel">,
): string {
  const model = dispatchJobAgentModel(job);
  return model ? `${describeDispatchAgent(job.agent)}（${model}）` : describeDispatchAgent(job.agent);
}

/**
 * Codexで効かなくなる画面連携（#2505・docs/multi-agent/codex.md の比較表）。
 *
 * **選んだ時点で出す。** 起動してから気づくと、届かない通知を待ち続けるか、不具合として
 * 報告することになる。
 *
 * **#2509でCodexにもフックを繋いだ**ので、停止（応答終了）の報告と「まだ開始していません」の
 * 検知は動く。効かないのは、Codexに対応するイベント・ツールが無いもの（入力待ちの`Notification`・
 * `AskUserQuestion`）とRemote Control。**ここは動かないものだけを挙げる**——
 * 動くものまで書くと、通知が来ないことを不具合だと受け取る側の判断材料にならない。
 *
 * **できるようになったものは消す**（#2551）。計画の承認・修正は#2545（`scripts/submit-plan.sh`）で
 * 画面へ出るようになり、前回の会話の引き継ぎは#2520（`codex resume <UUID>`）で動く。
 * **質問への回答も#2579（`scripts/submit-question.sh`）で画面へ出るようになったので外した**（#3169）。
 * ここに古い制限が残っていると、動いていないのはそういう仕様だと読まれ、不具合が報告されない。
 */
export const CODEX_LIMITATIONS = [
  "専用コマンドを使わず文章で質問して停止した場合、確認待ちのPush通知は届きません",
  // #2524でペアリングコード方式のRemote Control相当を足したが、**繋がる先はホストごと**で、
  // Issueを指して開くリンクにはならない（`codex-pairing.ts`）
  "Remote Controlのリンクは出ません（実行キューのカードからホストごとに繋ぎます）",
  // APIエラー（#3178）とターンの取りこぼし（#3174）はCodexの転記から検知して`codex queue`で
  // 再開する。残るのはClaude Code固有の「ツール呼び出し風テキスト」の空振りだけで、これは
  // Codexがツールをネイティブに呼ぶ（`custom_tool_call`）以上、同じ形では起こらない
  // （`session-tool-call-stall.sh`）。**制限として出す理由が無くなったので、ここから外した。**
] as const;

/**
 * そのホストでエージェントを選べるか（#2505）。選べるなら`true`。
 *
 * **`null`（未申告＝古いpoller）は「できない」**（`planReviewCapable`と同じ向き）。古いpollerは
 * ジョブの`agent`を読まないため、配るとCodexを選んだのにClaude Codeが黙って立つ。
 */
export function isDispatchAgentSelectable(host: DispatchHostView | null): boolean {
  return otherAgentIds(DEFAULT_DISPATCH_AGENT).some((agent) => hostSupportsAgent(host, agent));
}

/** 計画レビューはagentを読むpollerだけでCodexを選べる（#3186）。 */
export function isPlanReviewAgentSelectable(host: DispatchHostView | null): boolean {
  return otherAgentIds(DEFAULT_DISPATCH_AGENT).some((agent) => hostSupportsPlanReviewAgent(host, agent));
}

/**
 * そのホストがそのエージェントのCLIを起こせると申告しているか（#5720）。
 *
 * **既定（`claude`）は申告なしで起こせる**（申告の仕組みより前から動いているため）。それ以外は
 * 種別ごとの申告列を見る。**`null`（未申告＝古いpoller）は「できない」**。種別を足したら
 * 申告の列とここの`case`を足す（`default`へ黙って落とさない）。
 */
export function hostSupportsAgent(
  host: { geminiCapable?: boolean | null; codexCapable?: boolean | null } | null | undefined,
  agent: DispatchAgent,
): boolean {
  switch (agent) {
    case "claude":
      return true;
    case "codex":
      return host?.codexCapable === true;
    case "gemini":
      return host?.geminiCapable === true;
    default:
      return assertNeverAgent(agent);
  }
}

/** 計画レビューのジョブで、ジョブの`agent`を読んでそのCLIを起こせるか（#3186） */
export function hostSupportsPlanReviewAgent(
  host: { geminiCapable?: boolean | null; codexCapable?: boolean | null; planReviewAgentCapable?: boolean | null } | null | undefined,
  agent: DispatchAgent,
): boolean {
  if (agent === DEFAULT_DISPATCH_AGENT) return true;
  return agent !== "gemini" && hostSupportsAgent(host, agent) && host?.planReviewAgentCapable === true;
}

/**
 * そのホストへそのエージェントで積めるか。積めない理由を返し、積めるなら`null`。
 *
 * **既定（`claude`）は常に積める。** 申告が無いホストでも従来どおり動く必要があるため、
 * ここで塞ぐのは既定以外を選んだ場合だけにする。
 */
export function resolveDispatchAgentRejection(
  host: DispatchHostView | null,
  agent: DispatchAgent,
): string | null {
  if (agent === DEFAULT_DISPATCH_AGENT) return null;
  if (!host) return null;
  if (hostSupportsAgent(host, agent)) return null;
  return `${formatDispatchHostName(host.name)}は${describeDispatchAgent(agent)}での起動に対応していません（${describeDispatchAgent(agent)}が未導入か、常駐プログラムが古い可能性があります）。`;
}

/**
 * 確認環境（#2444）への操作。**pollerへ渡すのはこの3語だけ**で、コマンドもポートも渡さない。
 *
 * - `start` … そのリポジトリのdevelopで起こす（別のものが動いていれば止めてから）
 * - `refresh` … 動いているものを最新のdevelopで入れ替える
 * - `stop` … 止める
 *
 * `start`と`refresh`はpoller側では同じ処理（`start-preview-dev.sh <owner>/<repo>`）になるが、
 * **画面のキューに出る言葉が変わる**ので分けている。押したボタンとキューの表示が食い違うと、
 * それが自分の押したものかどうか分からなくなる（`SESSION_CONTROL_LABELS`と同じ考え方）。
 */
export const PREVIEW_ACTIONS = ["start", "refresh", "stop"] as const;

export type PreviewAction = (typeof PREVIEW_ACTIONS)[number];

export function parsePreviewAction(value: unknown): PreviewAction | null {
  if (typeof value !== "string") return null;
  return (PREVIEW_ACTIONS as readonly string[]).includes(value) ? (value as PreviewAction) : null;
}

/**
 * 確認環境のジョブが使う`DispatchJob.issueNumber`の埋め草。
 *
 * `SELF_UPDATE`（`SELF_UPDATE_ISSUE_NUMBER`）と同じ理由で、**このジョブはIssueに紐づかない**
 * のに`DispatchJob`は`issueNumber`を必須で持つ。0は「Issueではない」印。
 */
export const PREVIEW_ISSUE_NUMBER = 0;

/**
 * 確認環境のジョブの活性キー。**リポジトリではなくホストで一意にする。**
 *
 * 同時に動かせる確認環境は1つなので、「issue-deckを起こす」と「dayspanを起こす」が同時に
 * 積まれると、後から届いた方が前を止めて上書きする。押した人から見れば「押したのに別のものが
 * 立った」ようにしか見えないため、**ホストごとに未処理を1件へ絞る**。
 * `buildDispatchActiveKey`が作る`preview:owner/repo#0`と混ざらないよう`host:`を挟む
 * （`buildSelfUpdateActiveKey`と同じ作法）。
 */
export function buildPreviewActiveKey(hostName: string): string {
  return `preview:host:${hostName}`;
}

/**
 * セッションを立てず、tmuxにも触らないジョブ（#1828）。手作業の代行実行と、その中断（#1882）、
 * チェックアウトの更新（#1875）、確認環境（#2444）、ホストの再起動（#2496）。
 *
 * **払い出しは制御ジョブと同じ「枠外」**（`SESSION_LAUNCH_JOB_KINDS`に入れない）で、
 * `QUEUED`のまま5分で`TIMEOUT`にするのも制御ジョブと揃える——**待たせるほど危険になる**
 * 性質が同じだから（何時間も後に届いたコマンドは、そのときのホストの状態に対する実行になる）。
 *
 * 一方で`SESSION_CONTROL_JOB_KINDS`には**入れない**。あちらはpollerがセッション名を組み立て直して
 * 突き合わせる種別の集合で、こちらは操作する相手がセッションではない。
 */
export const OUT_OF_BAND_JOB_KINDS = [
  "MANUAL_STEP",
  "MANUAL_STEP_ABORT",
  "SELF_UPDATE",
  "PREVIEW",
  "REBOOT",
  "CODEX_PAIRING",
  "CHAT_TURN",
  // リモートセッション（#4743）はtmuxセッションを立てるが、Issueの実装枠とは別に数える
  // （上限はpoller側の`REMOTE_SESSION_MAX`）。待たせて意味のある起動でもないので枠外で配る
  "REMOTE_SESSION",
  "REMOTE_SESSION_KILL",
  // iOSウィジェットの実描画（#6025）。Macのシミュレータで数分走るだけでセッションは立てない。
  // 人がボタンを押して待っているものなので、起動待ちの後ろに並ばせない
  "IOS_WIDGET_SNAPSHOT",
  // 秘密値の登録（#6452）。暗号化した値を長く置かないため、起動待ちの後ろに並ばせない
  "SECRET_PROVISION",
] as const;

export function isOutOfBandJobKind(kind: DispatchJobKind): boolean {
  return (OUT_OF_BAND_JOB_KINDS as readonly DispatchJobKind[]).includes(kind);
}

export type OutOfBandJobKind = (typeof OUT_OF_BAND_JOB_KINDS)[number];

/** ホストの申告のうち、`boolean | null`で「できる／できない」を表すフィールドの名前 */
type DispatchHostCapabilityField = {
  [K in keyof DispatchHostView]-?: Exclude<DispatchHostView[K], undefined> extends boolean | null ? K : never;
}[keyof DispatchHostView];

/**
 * 枠外ジョブの種別と、**それを配ってよいかを決めるホストの申告**の対応（#3211）。
 *
 * **払い出し（`claimDispatchJobs`）はこの表だけを見る。** 種別ごとに`if`を書き足す形にして
 * いたため、`CODEX_PAIRING`（#2524）が積む側・実行する側とも揃っているのに**払い出しの分岐
 * だけ書き漏れ**、ペアリングコードのジョブが`QUEUED`のまま5分で`TIMEOUT`になっていた
 * （押した人からは「押しても繋がらない」としか見えない。#3211）。
 *
 * **`Record<OutOfBandJobKind, …>`にしてあるので、`OUT_OF_BAND_JOB_KINDS`へ種別を足すと
 * ここも埋めるまで型が通らない。** 同じ書き漏れをもう一度できないようにするのが目的。
 *
 * 値は`DispatchHost`（Prismaのモデル）と`DispatchHostView`で同じ名前のフィールドを指す。
 * **`null`（未申告＝古いpoller）は「できない」**——`=== true`で判定する側の作法は変えない。
 */
export const OUT_OF_BAND_JOB_KIND_CAPABILITY = {
  MANUAL_STEP: "manualStepCapable",
  MANUAL_STEP_ABORT: "manualStepAbortCapable",
  SELF_UPDATE: "selfUpdateCapable",
  PREVIEW: "previewCapable",
  REBOOT: "rebootCapable",
  CODEX_PAIRING: "codexRemoteControlCapable",
  CHAT_TURN: "chatCodexCapable",
  REMOTE_SESSION: "remoteSessionCapable",
  REMOTE_SESSION_KILL: "remoteSessionCapable",
  IOS_WIDGET_SNAPSHOT: "iosWidgetSnapshotCapable",
  SECRET_PROVISION: "secretProvisionCapable",
} as const satisfies Record<OutOfBandJobKind, DispatchHostCapabilityField>;

/**
 * 追加指示の本文の上限（#1012）。長い指示はIssueコメントに書き、ここへは
 * 「コメントを読んでから続けて」の1行を流す運用にする。
 */
export const SESSION_INSTRUCTION_MAX_LENGTH = 500;

/**
 * 走っているセッションへ流す追加指示の本文を検証する（#1012）。**受け口とpollerの両方で行う。**
 *
 * - **改行を含まない1行に限る。** 複数行は確定キーの解釈が画面の実装に依存し、
 *   途中の改行が意図せず1回目の送信になりうる
 * - **制御文字・ESCを弾く。** `tmux send-keys -l`はリテラル送出だが、ここを端末へ生の
 *   エスケープシーケンスを流す経路にはしない（`\u0000`〜`\u001f`に改行・タブ・ESCが含まれる）
 *
 * 通れば前後の空白を落とした本文を、通らなければ`null`を返す。
 */
export function parseSessionInstruction(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > SESSION_INSTRUCTION_MAX_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * 「まだ終わっていない」状態。この間だけ`activeKey`が入り、同じIssueに対して
 * 2件目を積めない（unique制約でDBが保証する）。
 */
export const ACTIVE_DISPATCH_JOB_STATUSES: readonly DispatchJobStatus[] = [
  "QUEUED",
  "CLAIMED",
  "RUNNING",
];

export function isActiveDispatchJobStatus(status: DispatchJobStatus): boolean {
  return ACTIVE_DISPATCH_JOB_STATUSES.includes(status);
}

/**
 * 画面へ返すジョブ。DBの行をそのまま出さず、必要な項目だけを整える。
 *
 * **型をここ（DBに触らない側）に置く**のは、クライアントコンポーネント（#1180の起動先選択）が
 * `jobs.ts`をimportせずに同じ形を参照できるようにするため。`jobs.ts`はPrismaクライアントを
 * 読み込むため、そちらをimportするとブラウザ向けのバンドルへ入ってしまう。
 */
export type DispatchJobView = {
  id: string;
  repositoryFullName: string;
  issueNumber: number;
  /**
   * Issueのタイトル（#1519）。**DBのIssueキャッシュから引けたときだけ入る。**
   *
   * 実行キューの行に番号しか出ないと、番号を覚えていないIssueはGitHubを開くまで何のジョブか
   * 分からない。夜にまとめて積むと順番待ちが並ぶため、「これを先頭へ上げる」（#1541）を
   * 押す判断がその場でできなかった。
   *
   * **引けなくても`null`で通す**（同期前・GitHub Appを外したリポジトリ）。タイトルが無いことを
   * 理由に行を落としたり例外にしたりすると、キュー全体が見えなくなる方が害が大きい。
   */
  issueTitle: string | null;
  /**
   * Issueのid（#1625）。**行のタイトルをissue-deckのIssue詳細への導線にするために返す。**
   *
   * 番号（`issueNumber`）だけでは画面から詳細を開けない。選択中のIssueはidで持っており
   * （`?issue=<id>`）、リポジトリと番号からidを引くのは画面側の仕事ではないため、タイトルと
   * 同じ引き当て（`resolveDispatchIssues`）でここへ入れる。
   *
   * **画面の`Issue.id`と同じ`String(githubIssueId)`であること**（#1671）。DBの行id（cuid）を
   * 入れると一覧のどのIssueにも一致せず、押しても詳細が開かない（スマホはホームへ落ちる）。
   *
   * **引けなければ`null`で、そのときはリンクにしない**（`issueTitle`と同じ条件で揃う）。押しても
   * 何も起きない行を作るより、番号だけのプレーンな行のままにする方がよい。
   */
  issueId: string | null;
  targetHost: string;
  /** 何をするジョブか（#1332）。省略しない（画面が起動ジョブと制御ジョブを取り違えないため） */
  kind: DispatchJobKind;
  /**
   * 起こすエージェントCLI（#2505。`kind`が`LAUNCH`のときだけ意味がある）。
   *
   * **画面へ出すために返す。** ダイアログを閉じた後にどちらで起こしたのかが分からないと、
   * 通知が来ないことを不具合と受け取ることになる（Codexでは入力待ち・計画・質問の通知が
   * 飛ばない。#2509で停止の通知だけは飛ぶようになった）。
   * pollerはこの値を`ISSUE_DECK_AGENT`として受け口へ渡す。
   */
  agent: DispatchAgent;
  /**
   * このIssueだけに使うClaudeのモデル（#2717。`kind`が`LAUNCH`・`agent`が`claude`のときだけ）。
   *
   * **`null`は「設定の既定に従う」**（`AppSetting.claudeLocalModel`）。払い出し
   * （`POST /api/dispatch/claim`）が、この値があればジョブごとの`claudeLocalModel`として載せる。
   *
   * **画面へ出すために返す。** 起動してからどのモデルで立ったのかが分からないと、
   * 金額の見積りと突き合わせられない。
   */
  claudeModel: JobClaudeModel | null;
  /**
   * このIssueだけに使うCodexのモデル（#3192。`kind`が`LAUNCH`・`agent`が`codex`のときだけ）。
   *
   * `claudeModel`と同じく**`null`は「設定の既定に従う」**（`AppSetting.codexModel`）で、払い出しが
   * この値があればジョブごとの`codexModel`として載せる。**省略可にしているのは**、この列を知らない
   * 時点の呼び出し元・テストの値を壊さないため（`toJobView`は常に返す）。
   */
  codexModel?: CodexLocalModel | null;
  /** このIssueだけに使うGeminiのモデル（#6826。`agent`が`gemini`のときだけ）。`null`はCLIの既定 */
  geminiModel?: GeminiModel | null;
  /** 推論の強さ（#6863。`LAUNCH`だけ）。`null`はCLIの既定 */
  effort?: LaunchEffort | null;
  /**
   * 公開リポジトリのレビューをDeepSeekで実行するときのモデル（#6290。`PLAN_REVIEW`・`CODE_REVIEW`・
   * `RELEASE_REVIEW`だけ）。**`claudeModel`は上書きしない**——実行側が公開を確かめられないときは
   * `claudeModel`のClaudeへ戻す。省略可にしているのは`codexModel`と同じ理由
   */
  deepSeekModel?: ReviewDeepSeekModel | null;
  /**
   * 引き継ぎ元のエージェント（#3496。`kind`が`LAUNCH`のときだけ）。**`null`は通常の起動。**
   *
   * 値があるとpollerは、元セッションを止める前に引き継ぎ要約を書き出し、新しいセッションの
   * 最初の指示へ添える。省略可にしているのは、この列を知らない時点の呼び出し元・テストの値を
   * 壊さないため（`toJobView`は常に返す）。
   */
  handoffFrom?: DispatchAgent | null;
  /** 引き継ぎ要約に元セッションの生の転記も添えるか（#3496。`handoffFrom`があるときだけ意味がある） */
  handoffTranscript?: boolean;
  status: DispatchJobStatus;
  message: string | null;
  /**
   * 追加指示の本文（#1012。`kind`が`INSTRUCTION`のときだけ入る）。
   *
   * **画面に出すために返す。** pull型なので届くまで最大1分ほどかかり、その間に何を送ったのかが
   * 見えないと、送り直してよいのか（同じ指示が二重に届かないか）判断できない。
   */
  instruction: string | null;
  /**
   * その追加指示が「停滞からの復旧」か（#2886。`kind`が`INSTRUCTION`のときだけ意味がある）。
   *
   * **pollerが許可する状態イベントと、確認待ちを外す時点がここで変わる**（`DispatchJob.recovery`の
   * コメントを参照）。画面へ返すのは、報告の`message`と並べて「復旧として送ったもの」だと
   * 分かるようにするため。
   */
  recovery: boolean;
  /**
   * 未送信入力を確認付きで退避してから送る追加指示か（#4383）。pollerが入力欄の未送信入力を
   * 保存してよい唯一の印。**本文は返さない**（機密を含み得るため、退避の閲覧は別の受け口）。
   */
  stashInput?: boolean;
  /**
   * 代行実行したコマンド（#1828。`kind`が`MANUAL_STEP`のときだけ入る）。
   *
   * **サーバーが手作業Issueの本文から抽出し直したものが入る。** 画面はこれを「承認したものと
   * 同じか」の確認に使えるが、実行そのものはこの値で行われる（画面から届いた文字列は照合専用）。
   */
  command: string | null;
  /**
   * 人が埋めたプレースホルダの値（#2403。`<控えたkey>`の表記 → 値）。
   *
   * **`command`は`<…>`が入ったままのテンプレート**で、値を差し込むのは本文照合を通した
   * あとのpollerだけ。したがってここが載るのは`POST /api/dispatch/claim`の応答だけで、
   * 画面が読む`GET /api/dispatch`では常に`null`にしてある（値はシークレットでありうる）。
   */
  placeholderValues: Record<string, string> | null;
  /**
   * `command`のプレースホルダへ`placeholderValues`を差し込んだもの（#2403）。値が無ければ
   * `command`と同じ。
   *
   * **pollerが実行するのは、poller自身が差し込み直した文字列**で、これはそれと突き合わせる
   * ためだけに渡す（一致しなければ実行しない）。引用の規則を2実装持つことになるが、
   * ずれたときの結果は「誤った実行」ではなく「実行しない」になる。
   * `placeholderValues`と同じく、画面が読む`GET /api/dispatch`では常に`null`。
   */
  resolvedCommand: string | null;
  /** 代行実行した手順の行番号（#1828）。画面がジョブと手順を対応付ける */
  manualStepLine: number | null;
  /**
   * 代行実行をどこで走らせるか（#2901）。pollerはこれを見て、`vps`ならSSH越しに実行する。
   *
   * **接続先そのものは渡さない**——SSHの宛先はサブPCの`dispatch.env`が持つ。`MANUAL_STEP`
   * 以外のジョブと、この列より前に積まれたジョブは`subpc`になる。
   */
  manualStepRunTarget: ManualStepRunTarget;
  /**
   * 止める対象のジョブid（#1882。`kind`が`MANUAL_STEP_ABORT`のときだけ入る）。
   *
   * 画面は「この実行を止めようとしている中断ジョブがあるか」をこれで引く（中断も届くまで
   * 最大1巡かかるため、押した後に何も出ないと押し直してよいのか分からない）。
   */
  targetJobId: string | null;
  /**
   * 確認環境への操作（#2444。`kind`が`PREVIEW`のときだけ入る）。
   *
   * **画面とpollerの両方が読む。** pollerはこれを見て起こす／止めるを決め、画面は
   * 「押したのがどの操作だったか」を出す（届くまで最大1巡かかるため、何も出ないと
   * 押し直してよいのか分からない）。
   */
  previewAction: PreviewAction | null;
  /** 代行実行の終了コード（#1828）。`0`のときだけ画面が手順のチェックを付ける */
  exitCode: number | null;
  /**
   * 代行実行の出力（#1828。末尾を残して切ったもの）。
   *
   * **シークレットが混ざりうるため、ログイン必須のこの画面より外へは出さない**
   * （GitHubのIssueにも通知にも載せない）。
   */
  commandOutput: string | null;
  /**
   * 発行されたCodexのペアリングコード（#2524。`kind`が`CODEX_PAIRING`のときだけ入る）。
   *
   * **これは資格情報。** `commandOutput`と同じくログイン必須のこの画面より外へは出さず、
   * さらに**期限（`codexPairingExpiresAt`）を過ぎたら`null`で返す**——切れたコードを画面に
   * 出し続けると、押した人は効かないコードを打ち込むことになる。
   *
   * **pollerが取りに来る`POST /api/dispatch/claim`には出てこない。** あちらが返すのは
   * `QUEUED`のジョブだけで、コードが入るのはpollerが実行して報告した後だから
   * （`placeholderValues`のように読む側で消す必要が無い）。
   */
  codexPairingCode: string | null;
  /** 上のコードが切れる時刻（#2524）。コードが無ければ`null` */
  codexPairingExpiresAt: string | null;
  tmuxSessionName: string | null;
  /**
   * develop向けPRのAIレビュー（`kind`が`PR_REVIEW`・#3990）の対象と結果。**古い応答・テストの
   * 差し込みでは欠けうる**ので任意にしてある。`issueNumber`はPR番号の埋め草で、読むのはこちら。
   */
  prNumber?: number | null;
  baseSha?: string | null;
  headSha?: string | null;
  /** 統合検証（`RELEASE_VERIFY`・#4237）で実行する内容。ほかの種別では入らない */
  releaseVerify?: { commands: string[]; macBuildCheck: boolean };
  /** `lgtm` / `needs-check` / `changes-requested`。失敗・時間切れは入らず`status`と`message`が持つ */
  reviewVerdict?: string | null;
  /**
   * 順番待ちの中で先に払い出す度合い（#1541。大きいほど先）。
   *
   * **画面はこれで並べ替えたうえで、値そのものは出さない。** 押した結果は「1番になった」
   * という並びの変化として見えれば十分で、数値を出すと意味を説明する必要が出る。
   */
  queuePriority: number;
  createdAt: string;
  /**
   * 取りに来たホスト（#5722）。計画レビューは宛先（`targetHost`）とは別のホストが引き取ることが
   * あり、そのときは`targetHost`を書き換えずにこちらで区別する（実行状況はこちらのホストに出し、
   * 「◯◯から移動」を添える）。**テストの差し込みや古い応答では欠けうる**
   */
  claimedByHost?: string | null;
  claimedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /**
   * 計画レビュー（G1）の指摘コメントが届いた時刻（#3659。`kind`が`PLAN_REVIEW`のときだけ入る）。
   * 入っていれば`isPlanReviewJobCreating`は猶予内でも「作成中」とみなさない。
   * **テストの差し込みや古い応答では欠けうる**ので、無ければ「まだ届いていない」として読む
   */
  reviewPostedAt?: string | null;
  /** 計画レビューの採否が決まった時刻（#3648）。入るまでは「作成中」として扱う */
  planReviewDecidedAt?: string | null;
};

/** 画面へ返すホスト。実行可能リポジトリは配列に展開し、生存判定も済ませて渡す */
export type DispatchHostView = {
  name: string;
  repositories: string[];
  contractVersion: number | null;
  online: boolean;
  lastSeenAt: string;
  /**
   * 走っているセッションを画面から操作できるか（#1332）。**`null`（未申告＝古いpoller）は
   * 「できない」として扱う**。判定材料が無いまま制御ジョブを配ると、古いpollerは`kind`を
   * 読まないため起動ジョブとして解釈してしまう。
   */
  sessionControlCapable: boolean | null;
  /**
   * 走っているセッションへ追加指示を流せるか（#1012）。3段階プロトコルを実装したpollerだけが
   * 申告する。**`null`（未申告）は「できない」として扱う**（`sessionControlCapable`と同じ）。
   *
   * **`sessionControlCapable`と分けて持つ。** あちらが送るのは固定の`C-c`だけなのに対し、
   * こちらは**内容のある文字列**を送るため、対応していないpollerへ渡したときの事故の質が違う。
   */
  instructionCapable: boolean | null;
  stashInputCapable?: boolean | null;
  /**
   * 手作業アシスタントからの代行実行（#1828）を実行できるか。**`null`（未申告）は「できない」として
   * 扱う**（`sessionControlCapable`と同じ）。
   *
   * **`instructionCapable`とも分けて持つ。** あちらは走っているセッションの入力欄へ1行流すだけで、
   * こちらは**シェルでコマンドを実行する**。同じ「文字列を届ける」でも、届いた先で起きることが違う。
   */
  manualStepCapable: boolean | null;
  /**
   * 走っている代行実行を止められるか（#1882）。**`null`（未申告）は「できない」として扱う**
   * （`manualStepCapable`と同じ向き）。
   *
   * **画面はこれを見て、中断の効き目を先に伝える。** 止められないホストでは「打ち切り
   * （5分）まで待つことになります」と出す。押せば止まるように見せて実際は止まらない、
   * という状態を作らないための材料。
   */
  manualStepAbortCapable: boolean | null;
  /**
   * 埋めた値を差し込んで代行実行できるか（#2403）。**`null`（未申告）は「できない」として扱う**
   * （`manualStepCapable`と同じ向き）。
   *
   * **画面はこれを見て、値を埋めても代行できないことを押す前に出す。** 古いpollerは
   * 知らないフィールドを黙って無視して、穴が空いたままのコマンドを実行してしまうため、
   * 「配ってから`failed`で返る」では済まない種類の非対応にあたる。
   */
  manualStepValuesCapable: boolean | null;
  /**
   * VPSの手順を代行実行できるか（#2901）。**`null`（未申告）は「できない」として扱う**
   * （`manualStepCapable`と同じ向き）。
   *
   * 申告するのは、サブPCからVPSへSSHで到達できるpollerだけ。**`manualStepValuesCapable`と
   * 同じで「配ってから`failed`で返る」では済まない**——古いpollerはジョブの実行先を黙って
   * 無視し、VPSで実行するはずのコマンドをサブPCで実行してしまう。
   */
  manualStepVpsCapable: boolean | null;
  /**
   * 計画の関門（G1・#1218）のセッションを起こせるか（#1855）。**`null`（未申告）は「できない」として
   * 扱う**（`sessionControlCapable`と同じ）。
   *
   * **判定材料が無いことを理由に配らない向きは、この種別でいちばん効く。** 計画レビューは
   * 計画コメントの投稿を契機に自動で積まれるため、対応していないpollerへ配ると、計画を出すたびに
   * 未知の種別として`failed`になったジョブが画面へ並ぶ。
   */
  planReviewCapable: boolean | null;
  /** 計画レビューでジョブのagentを読めるか。未申告の古いpollerはCodexを選べない */
  planReviewAgentCapable?: boolean | null;
  /**
   * リポジトリ全体のコードレビュー（#698）のセッションを起こせるか。**`null`（未申告）は
   * 「できない」として扱う**（`planReviewCapable`と同じ）。
   *
   * **画面はこれを見て、選べないホストの理由を押す前に出す。** レビューは人が押して起こすため、
   * 配ってから`failed`で返るより、選択肢の側で「pollerが対応していない」と言う方が早い。
   */
  codeReviewCapable: boolean | null;
  /**
   * Codex CLIでローカルセッションを起こせるか（#2505）。**`null`（未申告）は「できない」として
   * 扱う**（`planReviewCapable`と同じ向き）。
   *
   * **画面はこれを見て、エージェントの選択欄を出すかどうかを決める。** 古いpollerはジョブの
   * `agent`を読まないため、配ると**Codexを選んだのにClaude Codeが黙って立つ**——「配ってから
   * `failed`で返る」では済まない種類の非対応にあたる（`manualStepValuesCapable`と同じ）。
   */
  codexCapable: boolean | null;
  /** Antigravity CLIを起動できるか。未申告は非対応。 */
  geminiCapable?: boolean | null;
  /**
   * Codexのペアリングコードを発行できるか（#2524）。**`null`（未申告）は「できない」**。
   *
   * **`codexCapable`とは別に持つ。** あちらは`codex`コマンドがあるかだけを見るが、
   * `remote-control`が動くのは公式インストーラのstandalone installで入れたCodexだけで、
   * npmで入れたものはサブコマンドが存在しても共有のapp-serverデーモンを起こせない（#2521）。
   * 画面はこれを見て「Codexに繋ぐ」を出すかどうかを決める。
   */
  codexRemoteControlCapable: boolean | null;
  /**
   * 手作業Issueを実施するエージェントセッション（#2771）を起こせるか。**`null`（未申告）は
   * 「できない」として扱う**（`sessionControlCapable`と同じ向き）。古いpollerは未知の種別を
   * `failed`で返すため、配ると押した起動が失われる。
   */
  manualStepSessionCapable: boolean | null;
  /** 手作業セッションへコマンドの承認フックを必ず掛けるか（#6678）。`true`以外は起動できない */
  manualStepApprovalCapable?: boolean | null;
  /** 手作業の担当ホストの優先順（#5568）。小さい方が先。未申告は最後尾 */
  priority?: number | null;
  /**
   * develop向けPRのAIレビュー（#3990）を実行できるか。**`null`・未定義は「できない」**
   * （古いpollerは未知の種別を`failed`で返すため、配るとレビューが必ず失敗として残る）。
   */
  reviewFixCapable?: boolean | null;
  prReviewCapable?: boolean | null;
  /** mainへ直接マージするPRのClaudeレビュー（#6704）を実行できるか。**`null`・未定義は「できない」** */
  claudePrReviewCapable?: boolean | null;
  releaseVerifyCapable?: boolean | null;
  releaseReviewCapable?: boolean | null;
  releaseFixCapable?: boolean | null;
  /**
   * アプリ内AIのCodex実行（`CHAT_TURN`・#4109・#5067）ができるか。
   * **`null`は「できない」**（古いpollerへ配ると未知の種別として`failed`になり、回答が必ず失敗する）
   */
  chatCodexCapable: boolean | null;
  /** Issueに紐づかないリモートセッション（#4743）を起こせるか。**`null`は「できない」** */
  remoteSessionCapable?: boolean | null;
  /** iOSウィジェットの実描画（`IOS_WIDGET_SNAPSHOT`・#6025）を実行できるか。**`null`は「できない」** */
  iosWidgetSnapshotCapable?: boolean | null;
  /** 秘密値の登録（`SECRET_PROVISION`・#6452）を実行できるか。**`null`は「できない」** */
  secretProvisionCapable?: boolean | null;

  /**
   * チェックアウトの更新と自己再起動ができるか（#1875）。**`null`（未申告）は「できない」として
   * 扱う**（他のCapableと同じ）。`manualStepCapable`と分けて持つ理由はスキーマ側のコメント参照。
   */
  selfUpdateCapable: boolean | null;
  /**
   * 確認環境（#2444）を起こせるか。**`null`（未申告）は「できない」として扱う**
   * （他のCapableと同じ）。画面はこれを見て、押せない理由を押す前に出す。
   */
  previewCapable: boolean | null;
  /**
   * ホストごと再起動できるか（#2496）。**`null`（未申告）は「できない」として扱う**
   * （他のCapableと同じ）。画面はこれを見て、押せない理由を押す前に出す。
   *
   * **`selfUpdateCapable`とは分けて持つ。** あちらが畳むのはpollerのプロセスだけで、
   * こちらはOSごと落ちる。更新に対応したpollerでも、サブPCのsudoの許可が入っているとは
   * 限らない（許可は`guchi-apps/subpc`の管理下）。
   */
  rebootCapable: boolean | null;
  /**
   * 再起動が要るか・いつから起動しているか（#2496）。**申告していなければ`null`**（古いpoller）。
   *
   * **`metrics`・`checkout`と同じく画面へ出すための写しで、判定には使わない。**
   * 押せるかどうかに効くのはセッション本数だけで、落とすかどうかは人が決める。
   */
  reboot: DispatchHostReboot | null;
  /**
   * 確認環境を起こせるリポジトリ（#2444）。**`repositories`の部分集合**で、開発サーバーを
   * 持たないリポジトリ（`package.json`が無いもの）が除かれている。
   *
   * **`null`（未申告＝古いpoller）は「絞り込めない」**で、そのときは`repositories`をそのまま
   * 使う（他のCapableの`null`＝「できない」とは向きが違う。ここで空にすると、確認環境を
   * 起こせるホストの一覧が丸ごと消える）。
   */
  previewRepositories: string[] | null;
  /**
   * いま動いている確認環境（#2444）。動いていなければ`null`。
   *
   * **`metrics`・`checkout`と同じく画面へ出すためだけの写しで、判定には使わない。**
   * 実体はサブPCのプロセスで、30秒ごとの申告で置き換わる。
   */
  preview: DispatchHostPreview | null;
  /** poller が検出した、現在稼働中の計画レビュー（G1）。実装セッションの本数には含めない。 */
  planReviewSessions?: DispatchPlanReviewSession[];
  /**
   * 生かしておく実装セッションの本数の上限（#1361）と、申告した時点で生きていた本数（#1394）。
   *
   * **同時実行数（`concurrency`）とは別物。** あちらはジョブの払い出しにしか効かず、ジョブは
   * tmuxセッションが立った時点で`succeeded`になるため、本数を止めているのはこちらだけ。
   * 上限に達している間、pollerは起動ジョブを取りに行かない（制御ジョブだけを受け取る）。
   *
   * **`null`は「申告していない」**（古いpoller）。0本であることとは区別する。
   */
  maxSessions: number | null;
  liveSessions: number | null;
  /**
   * 申告した時点のリソース使用率（#1567）。**申告していなければ`null`**（古いpoller・
   * 取得に失敗した巡）。5つの値はまとめて入るかまとめて`null`かのどちらかで、
   * 部分的には埋まらない（`parseDispatchHostMetrics`）。
   *
   * **割り当ての判定には使わない。** 起動を止めているのは`maxSessions`と同時実行数だけで、
   * こちらは画面へ出すための写し。
   */
  metrics: DispatchHostMetrics | null;
  /**
   * メモリ・SWAPが逼迫しているため、pollerが起動ジョブを見送っている（#2095）。
   * **見送っていない巡と、見送りを申告しない古いpollerでは`null`。**
   *
   * **`metrics`とは立場が違う。** あちらは画面へ出すためだけの写しだが、こちらは
   * その巡のpollerの実際の動き（`maxJobs: 0`でclaimした）そのもの。ただし**判定は
   * poller側のまま**で、issue-deckは閾値を持たない（`maxSessions`と同じ）。
   */
  launchHold: DispatchHostLaunchHold | null;
  /**
   * pollerが動かしているチェックアウトの版（#1612）。**申告していなければ`null`**
   * （古いpoller・gitが無い・読めなかった巡）。
   *
   * **`contractVersion`・`agentVersion`とは別物。** あちらは約束を変えたときに手で上げる
   * 版数で、チェックアウトの鮮度とは無関係（実際、版数が同じまま97コミット遅れていた）。
   *
   * **割り当ての判定には使わない**（`metrics`と同じ立場）。遅れているホストへジョブを
   * 配らない、といった判断はしない。取り込むかどうかは人が決める。
   */
  checkout: DispatchHostCheckout | null;
};

/**
 * ホストがセッション本数の上限に達しているか（#1394）。
 *
 * **判定材料が揃っているときだけ真を返す。** 申告していない古いpollerでは`null`が入るため、
 * そこで「達している」と決めると、実際には動いているホストに止まっている旨の説明が出る。
 */
export function isDispatchHostAtSessionCapacity(host: DispatchHostView): boolean {
  if (host.maxSessions === null || host.liveSessions === null) return false;
  return host.liveSessions >= host.maxSessions;
}

/**
 * ホストが生存していると見なす猶予（ミリ秒）。pollerのポーリング間隔は既定30秒なので、
 * 一時的な取りこぼしでofflineに倒れないよう数回分の余裕を取る。
 */
export const DISPATCH_HOST_ONLINE_WINDOW_MS = 5 * 60 * 1000;

/**
 * claimしたまま`running`へ進まないジョブを見限るまでの時間（ミリ秒）。
 * pollerがclaim直後に落ちた場合がこれに当たる。
 */
export const DISPATCH_CLAIM_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * `running`のままheartbeatが途絶えたジョブを見限るまでの時間（ミリ秒）。
 *
 * `running`は「worktree作成〜pnpm install〜tmux起動」の最中で、冷えた状態では数分かかる
 * （#1177の実測でビルド単体が35秒、3本並行で88秒）。短すぎると正常な起動をtimeoutで
 * 潰すため、claimのタイムアウトと同じ幅を取る。
 */
export const DISPATCH_HEARTBEAT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 積んだまま取りに来られない制御ジョブ（#1332）を見限るまでの時間（ミリ秒）。
 *
 * **起動ジョブと違い、待たせるほど危険になる。** `QUEUED`のまま残った`C-c`が何時間も後に
 * 届くと、そのときセッションでは別の作業が走っている。ポーリング間隔（既定30秒）の
 * 数回ぶんを過ぎたら「届かなかった」として落とす。
 */
export const DISPATCH_CONTROL_QUEUE_TIMEOUT_MS = 5 * 60 * 1000;

/** ホスト名に許可する文字。パスやtmuxのターゲット指定に混ざらない範囲へ絞る */
const HOST_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function parseDispatchHostName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!HOST_NAME_PATTERN.test(trimmed)) return null;
  // `.`を許可文字に含めているため`.`・`..`自体が通る。ホスト名としても実在しないので弾く
  if (/^\.+$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * ディスパッチ対象（リポジトリ・Issue番号）を検証する。
 *
 * owner/repoの検証は`src/lib/local-session.ts`の`parseRepositoryFullName`を使い回す。
 * この値は最終的にサブPC側でパスの一部・シェル引数になるため、**ワンクリック起動と
 * 同じ文字集合に揃える**（片側だけを緩めると、緩めた側が単独で穴になる）。
 */
export function parseDispatchTarget(
  repository: unknown,
  issue: unknown,
): { repositoryFullName: string; issueNumber: number } | null {
  if (typeof repository !== "string") return null;
  if (!parseRepositoryFullName(repository)) return null;
  if (typeof issue !== "number" || !Number.isInteger(issue) || issue <= 0) return null;
  return { repositoryFullName: repository, issueNumber: issue };
}

/**
 * 未完了ジョブの一意キー。`DispatchJob.activeKey`に入れ、終了時にnullへ戻す。
 * MySQLのunique indexは複数のNULLを許すため、これで「未完了は1件まで」が成立する。
 *
 * **種別ごとに名前空間を分ける**（#1332）。起動ジョブは従来どおり`owner/repo#番号`で、制御ジョブは
 * `interrupt:owner/repo#番号`のように前置きする。制御ジョブでnullにすると起動ジョブとは
 * 衝突しない代わりに、スマホでの連打ぶんだけ`C-c`が積まれる。前置きなら衝突せず、
 * 「同じIssueに未処理の停止は1件まで」もDBが保証する。
 */
export function buildDispatchActiveKey(
  repositoryFullName: string,
  issueNumber: number,
  kind: DispatchJobKind = "LAUNCH",
): string {
  const target = `${repositoryFullName}#${issueNumber}`;
  return kind === "LAUNCH" ? target : `${kind.toLowerCase()}:${target}`;
}

/**
 * チェックアウトの更新（#1875）が使う`DispatchJob`の埋め草。
 *
 * **このジョブはIssueに紐づかない**（ホストに対する操作）が、`DispatchJob`は
 * `repositoryFullName`・`issueNumber`を必須で持つ。pollerが動かしているチェックアウトは
 * issue-deck自身なので、リポジトリはそれを入れ、番号は「Issueではない」印として0を置く。
 */
export const SELF_UPDATE_REPOSITORY = "guchi-apps/issue-deck";
export const SELF_UPDATE_ISSUE_NUMBER = 0;

/**
 * アプリ内AIのCodex実行（`CHAT_TURN`・#4109・#5067）が使う埋め草。**Issueに紐づかない**
 * （番号の無い相談もある）ので、`SELF_UPDATE`と同じくissue-deck自身と0を置く。
 * 活性キーは`chat-turn:<AppAiCodexRun.id>`で、1つの回答待ちにつき未完了のジョブは1件まで。
 */
export const CHAT_TURN_REPOSITORY = SELF_UPDATE_REPOSITORY;
export const CHAT_TURN_ISSUE_NUMBER = 0;

export function buildChatTurnActiveKey(runId: string): string {
  return `chat-turn:${runId}`;
}

/**
 * 更新ジョブの活性キー。**Issueではなくホストで一意にする。**
 *
 * 同じホストへ更新を二重に積むと、1本目の再起動中に2本目が届いて中途半端な状態になる。
 * `buildDispatchActiveKey`が作る`self_update:owner/repo#0`と混ざらないよう`host:`を挟む。
 */
export function buildSelfUpdateActiveKey(hostName: string): string {
  return `self_update:host:${hostName}`;
}

/**
 * ホストごとの再起動（#2496）が使う`DispatchJob`の埋め草。**`SELF_UPDATE`と同じ理由**で、
 * このジョブもIssueに紐づかない（相手はホスト）。
 */
export const REBOOT_REPOSITORY = SELF_UPDATE_REPOSITORY;
export const REBOOT_ISSUE_NUMBER = 0;

/**
 * 再起動ジョブの活性キー。**Issueではなくホストで一意にする**（`buildSelfUpdateActiveKey`と同じ）。
 *
 * 同じホストへ再起動を二重に積むと、落ちて戻ってきた直後に2本目が届いて、もう一度落ちる。
 * `buildDispatchActiveKey`が作る`reboot:owner/repo#0`と混ざらないよう`host:`を挟む。
 */
export function buildRebootActiveKey(hostName: string): string {
  return `reboot:host:${hostName}`;
}

/** 申告が届いてから一定時間内なら生存とみなす */
export function isDispatchHostOnline(lastSeenAt: Date, now: Date): boolean {
  return now.getTime() - lastSeenAt.getTime() <= DISPATCH_HOST_ONLINE_WINDOW_MS;
}

/**
 * ホストが申告した実行可能リポジトリのJSON配列を読む。**壊れていれば空配列**を返し、
 * 「何も実行できないホスト」として扱う。例外を投げると申告の破損だけで画面が落ちる。
 */
export function parseDispatchHostRepositories(value: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is string => typeof item === "string" && parseRepositoryFullName(item) !== null,
  );
}

/** 申告として保存する形（重複を落とし、検証を通ったものだけ） */
export function normalizeDispatchHostRepositories(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    if (!parseRepositoryFullName(item)) continue;
    seen.add(item);
  }
  return [...seen].sort();
}

/**
 * issue-deck側の上限とホスト側の申告から、実際に払い出してよい本数を決める。
 * **小さい方を採る。** 設定値がホストの実力を超えていても、ホストが自分で守れる。
 */
export function resolveDispatchConcurrency(
  settingLimit: number,
  hostMaxConcurrency: number | null,
): number {
  if (hostMaxConcurrency === null || hostMaxConcurrency <= 0) return settingLimit;
  return Math.min(settingLimit, hostMaxConcurrency);
}

/** pollerが報告してよい状態。`timeout`・`canceled`はissue-deck側だけが付ける */
export type DispatchReportStatus = "running" | "succeeded" | "failed" | "skipped";

export function parseDispatchReportStatus(value: unknown): DispatchReportStatus | null {
  if (value === "running" || value === "succeeded" || value === "failed") return value;
  // 起動を見送ったときの報告（#1229）。**古いpollerは送ってこない**ため、受け口だけが先に
  // 新しくなっても従来どおり動く
  if (value === "skipped") return value;
  return null;
}

/**
 * ジョブを積めない理由。**画面にそのまま出す前提**で、
 * 「投げたのに何も起きない」状態を作らないための情報（#1179のコメント）。
 */
export type DispatchEnqueueRejection =
  | "host_unknown"
  | "host_offline"
  | "repository_not_runnable"
  | "already_queued"
  | "session_alive"
  // 起動した直後で、起動したセッションの報告がまだ届いていない（#5656）。
  // 判定は`isLaunchAwaitingSessionReport`と同じ
  | "launch_awaiting_session"
  // 既定以外のエージェントを、対応を申告していないホストへ積もうとした（#2505）。
  // **理由の文言は`resolveDispatchAgentRejection`が持つ**（画面と同じものを使う）ので、
  // ここでは受け取った文言をそのまま返す経路になる
  | "agent_not_capable"
  // そのエージェントの新規実行が一時停止されている（#2994）。理由（`manual`／`usage_limit`）は
  // `context.agentPauseReason`から読んで文言を出し分ける
  | "agent_paused";

export function describeDispatchEnqueueRejection(
  rejection: DispatchEnqueueRejection,
  context: {
    hostName: string;
    repositoryFullName?: string;
    /** `session_alive`のときに、既に動いているセッションの居場所を添えるための情報 */
    session?: Pick<DispatchSessionView, "host" | "tmuxSessionName"> | null;
    /** `agent_paused`のときの理由。`agent`は文言に含めない（呼び出し元が選んだエージェントで分かるため） */
    agentPauseReason?: AgentPauseReason | null;
  },
): string {
  switch (rejection) {
    case "agent_not_capable":
      // 画面はこの分岐に来ない（選べないホストにはエージェントの選択欄自体を出さない）。
      // ここへ来るのはAPIを直接叩いた場合で、ホスト名だけで書ける一般形を返す
      return `${formatDispatchHostName(context.hostName)} は指定されたエージェントでの起動に対応していません。`;
    case "agent_paused":
      return context.agentPauseReason === "usage_limit"
        ? "サブスク枠を使い切ったため、新規実行を自動で一時停止しています。枠が回復すると自動で再開します（トグルをオンにすると今すぐ再開できます）。"
        : "新規実行が一時停止されています。トグルをオンにすると再開できます。";
    case "host_unknown":
      return `${formatDispatchHostName(context.hostName)} からの申告がまだ届いていません。実行先の常駐プログラムが動いているか確認してください。`;
    case "host_offline":
      return `${formatDispatchHostName(context.hostName)} が応答していません（最後の申告から時間が経ちすぎています）。`;
    case "repository_not_runnable":
      return `${context.repositoryFullName ?? "このリポジトリ"} は ${formatDispatchHostName(context.hostName)} で実行できません（cloneされていないか、ローカル起動に対応していません）。`;
    case "already_queued":
      return "このIssueには実行中または待機中のジョブが既にあります。";
    case "launch_awaiting_session":
      // 起動した先は積み先と違うことがある（別ホストで起動した直後）ので、ホスト名は出さない
      return "このIssueは起動した直後で、セッションの報告を待っています。1分ほどで様子が表示されます。";
    case "session_alive": {
      // **セッション名まで出す。** 畳むにはサブPCでその名前を指す必要があり、名前が無いと
      // 「押せないが、どうすれば押せるようになるか分からない」で終わる
      const where = context.session
        ? `${formatDispatchHostName(context.session.host)}で「${context.session.tmuxSessionName}」`
        : "起動先で このIssueのセッション";
      const how = context.session
        ? `${formatDispatchHostName(context.session.host)}で \`tmux kill-session -t ${context.session.tmuxSessionName}\` を実行してください`
        : "起動先でtmuxセッションを畳んでください";
      // 畳んでも次のセッション報告（既定30秒間隔）が届くまでは押せないままになる。#1321で解消予定
      return `${where}が動いています。作り直す場合は${how}（畳んでから押せるようになるまで最大1分ほどかかります）。`;
    }
  }
}

/**
 * 制御ジョブ（#1332）の呼び方。**画面のボタンとジョブの状態表示で同じ言葉を使う。**
 * 押したボタンと画面に出る文言が違うと、届いたのかどうかが分からなくなる。
 */
export const SESSION_CONTROL_LABELS = {
  INTERRUPT: {
    /** ボタンの文言 */
    action: "停止",
    /** 積んだ直後（まだ届いていない） */
    sending: "停止を送信しました",
    /** poller側で実行できた */
    done: "停止を送りました",
    /** 実行できなかった */
    failed: "停止できませんでした",
  },
  KILL: {
    action: "セッション終了",
    sending: "セッションの終了を送信しました",
    done: "セッションを終了しました",
    failed: "セッションを終了できませんでした",
  },
  INSTRUCTION: {
    action: "追加指示",
    sending: "追加指示を送信しました",
    done: "追加指示を送りました",
    failed: "追加指示を送れませんでした",
  },
} as const satisfies Record<SessionControlJobKind, Record<string, string>>;

/**
 * ジョブの種別の呼び方（#1519）。実行キューの行に出すチップの文言。
 *
 * **すべての種別に文言を持たせる。** 既定の`LAUNCH`だけ無印にすると「チップが無い＝実装」という
 * 暗黙のルールを覚える必要が出る。状態ラベル（`describeDispatchJobStatus`）だけでは、
 * **`QUEUED`のときに`LAUNCH`と`PLAN_REVIEW`がどちらも「順番待ち」**になり区別が付かない。
 *
 * 制御ジョブは`SESSION_CONTROL_LABELS`の`action`（＝押したボタンの文言）をそのまま使う。
 * 押したボタンとキューに出る言葉が違うと、それが自分の押したものかどうか分からなくなる。
 */
export function describeDispatchJobKind(kind: DispatchJobKind): string {
  switch (kind) {
    case "LAUNCH":
      return "実装";
    case "MANUAL_STEP":
      return "手作業の代行";
    case "MANUAL_STEP_ABORT":
      return "代行の中断";
    case "PLAN_REVIEW":
      return "計画レビュー";
    case "CODE_REVIEW":
      return "コードレビュー";
    case "SELF_UPDATE":
      return "チェックアウトの更新";
    case "PREVIEW":
      return "確認環境";
    case "REBOOT":
      return "ホストの再起動";
    case "CODEX_PAIRING":
      return "Codexのペアリング";
    case "MANUAL_STEP_SESSION":
      return "手作業セッション";
    case "REVIEW_FIX":
      return "レビュー指摘の修正";
    case "PR_REVIEW":
      return "PRレビュー";
    case "RELEASE_VERIFY":
      return "リリース統合検証";
    case "RELEASE_REVIEW":
      return "リリース全体レビュー";
    case "RELEASE_FIX":
      return "リリース自動修正";
    case "CHAT_TURN":
      return "アプリ内AI";
    case "REMOTE_SESSION":
      return "リモートセッション";
    case "REMOTE_SESSION_KILL":
      return "リモートセッションの終了";
    case "IOS_WIDGET_SNAPSHOT":
      return "iOSウィジェットの描画";
    case "SECRET_PROVISION":
      return "秘密値の登録";
    case "INTERRUPT":
    case "KILL":
    case "INSTRUCTION":
      return SESSION_CONTROL_LABELS[kind].action;
  }
}

/**
 * 手作業の代行実行（#1828）を押せない理由。**画面にそのまま出す前提**。
 *
 * 起動側（`DispatchEnqueueRejection`）・制御ジョブ側（`SessionControlRejection`）と同じ立場のもので、
 * 判定は画面とAPIで同じ関数（`resolveManualStepExecutionRejection`）を使う。
 */
export type ManualStepExecutionRejection =
  | "not_manual_step"
  | "device_not_runnable"
  | "no_command"
  | "interactive_command"
  | "placeholder_command"
  | "host_unknown"
  | "host_offline"
  | "manual_step_unsupported"
  | "manual_step_values_unsupported"
  | "manual_step_vps_unsupported"
  | "already_queued"
  | "body_changed";

export function describeManualStepExecutionRejection(
  rejection: ManualStepExecutionRejection,
  context: {
    hostName: string;
    device?: string | null;
    /** 対話が要ると判定されたコマンドの表記（`interactive_command`のときだけ使う） */
    interactiveCommand?: string | null;
    /** プレースホルダと判定された表記（`placeholder_command`のときだけ使う。#2051） */
    placeholder?: string | null;
  },
): string {
  switch (rejection) {
    case "not_manual_step":
      return "この Issue は手作業Issue（`71.manual-step`）ではないため代行できません。";
    case "device_not_runnable":
      // **どこで実行する手作業なのかまで書く。** メインPC・1Password・GitHub App・ブラウザでの
      // 設定はissue-deckから到達できず、代行できるようになる見込みも無い（「更新すれば押せる」
      // ではない）。**サブPCとVPSだけが代行できる**（VPSは#2901でサブPCからのSSH越しに加わった）
      return context.device
        ? `この手作業は${context.device}で実行するため、画面からは代行できません。手順どおり実行して「実行した・次へ」で進めてください。`
        : "この手作業はDeskMini・VPS以外で実行するため、画面からは代行できません。手順どおり実行して「実行した・次へ」で進めてください。";
    case "no_command":
      // 0個・2個以上のどちらもここに来る。**どちらなのかは書き分けない**——実行する側にとっては
      // 「この手順は代行できない」で同じで、直すには本文を1手順1コマンドに書き直すしかない
      return "この手順は代行できません。実行するコマンドのブロックがちょうど1つ書かれている手順だけを代行します。";
    case "interactive_command": {
      // **代行できるようになる見込みが無い理由**（`device_not_runnable`と同じ立場）。
      // 代行実行のシェルには標準入力が無く、サインインの答えを渡せない。ここだけは人が
      // 実行して、続きは自動実行に任せてもらう（#2025）
      const head = context.interactiveCommand
        ? `この手順には対話が必要なコマンド（${context.interactiveCommand}）が含まれるため代行できません。${formatDispatchHostName(context.hostName)} の端末で実行してから、続きへ進めてください。`
        : `この手順には対話が必要なコマンドが含まれるため代行できません。${formatDispatchHostName(context.hostName)} の端末で実行してから、続きへ進めてください。`;
      // **`op signin`だけは、書き換えれば代行できる**（#2401）。サブPCには書き込み権限つきの
      // サービスアカウントがあり、1Passwordの読み書きは非対話で通る（#1874）。ここへ出すのは、
      // 人が「自分で実行するしかない」と受け取って毎回手で実行してしまうため
      return context.interactiveCommand === OP_SIGNIN_COMMAND
        ? `${head}なお、1Passwordの読み書きは\`scripts/provision-secret.sh\`（DeskMiniの書き込み用トークンを使う）へ書き換えると代行できます。`
        : head;
    }
    case "placeholder_command":
      // **代行できるようになる見込みが無い理由**（`interactive_command`と同じ立場）。
      // 値が埋まっていないコマンドは、積んでも失敗するか——`KEY=<値>`のように
      // シェルのリダイレクトとして解釈されて——意図しない失敗の仕方をする（#2051）
      return context.placeholder
        ? `この手順には値を埋めるプレースホルダ（\`${context.placeholder}\`）が含まれるため代行できません。値を埋めて ${formatDispatchHostName(context.hostName)} の端末で実行してから、続きへ進めてください。`
        : `この手順には値を埋めるプレースホルダが含まれるため代行できません。値を埋めて ${formatDispatchHostName(context.hostName)} の端末で実行してから、続きへ進めてください。`;
    case "host_unknown":
      return `${formatDispatchHostName(context.hostName)} からの申告がまだ届いていません。実行先の常駐プログラムが動いているか確認してください。`;
    case "host_offline":
      return `${formatDispatchHostName(context.hostName)} が応答していません（最後の申告から時間が経ちすぎています）。`;
    case "manual_step_unsupported":
      return `${formatDispatchHostName(context.hostName)} の常駐プログラムが手作業の代行実行に対応していません（更新してから押せるようになります）。`;
    case "manual_step_values_unsupported":
      // **ホストの都合**（更新すれば押せる）。古いpollerは知らないフィールドを黙って無視し、
      // 穴が空いたままのコマンドを実行してしまうので、申告が無いホストへは配らない（#2403）
      return `${formatDispatchHostName(context.hostName)} の常駐プログラムが、埋めた値を差し込む代行実行に対応していません（更新してから押せるようになります）。それまでは値を埋めたコマンドをコピーして、手元で実行してください。`;
    case "manual_step_vps_unsupported":
      // **ホストの都合**（`manual_step_values_unsupported`と同じ立場）。pollerが古いか、
      // VPSへの接続先（`MANUAL_STEP_VPS_SSH_TARGET`）が設定されていないか、SSHが通らない。
      // 申告が無いホストへ配ると、VPSで実行するはずのコマンドがサブPCで走ってしまう（#2901）
      return `${formatDispatchHostName(context.hostName)} からVPSへ接続できないため、VPSの手順を代行できません（常駐プログラムの更新と、VPSへのSSH接続の設定が要ります）。それまでは手順どおりVPSで実行して「実行した・次へ」で進めてください。`;
    case "already_queued":
      return "この手作業には未処理の代行実行が既にあります。";
    case "body_changed":
      // **押した後にしか出ない。** 承認した内容とサーバーが読み直した本文が食い違った場合で、
      // 実行はしていない（画面を更新して、変わった内容を見てから押し直してもらう）
      return "本文が変わったため実行しませんでした。画面を更新して、実行する内容をもう一度確かめてください。";
  }
}

/**
 * 手作業の代行実行を押せるか、**押される前に**判定する（#1828）。
 *
 * 判定の並びと文言は`enqueueManualStepJob`（`jobs.ts`）と同じものを使う。片方だけが持つと
 * 「押せるのにAPIが拒否する」（その逆も）が生まれるのは、起動側（#1180）・制御ジョブ（#1332）と同じ。
 *
 * **`body_changed`はここでは返さない。** 画面が見ている本文＝人が承認した本文なので、
 * ずれを検出できるのはサーバーだけ（押した後にしか分からない）。
 */
export function resolveManualStepExecutionRejection(params: {
  host:
    | Pick<
        DispatchHostView,
        "online" | "manualStepCapable" | "manualStepValuesCapable" | "manualStepVpsCapable"
      >
    | null
    | undefined;
  /** 対象が手作業Issue（`71.manual-step`）か */
  isManualStepIssue: boolean;
  /**
   * その手順をどこで走らせるか（`resolveManualStepRunTarget`の結果。#2901）。`null`は
   * 代行の対象外——メインPC・ブラウザ・端末が1つに決まらない本文がここに来る。
   *
   * **判定そのものは`lib/manual-step-command.ts`が持つ**（`interactiveCommand`と同じ理由）。
   */
  runTarget: ManualStepRunTarget | null;
  /** その手順から実行するコマンドを1つだけ取り出せたか */
  hasCommand: boolean;
  /**
   * そのコマンドに含まれる、対話が要るコマンドの表記（`findInteractiveCommand`の結果。#2025）。
   * **判定そのものは`lib/manual-step-command.ts`が持つ**——ここで文字列を見ると、画面・API・
   * 自動実行がそれぞれ別の条件を持つことになる。
   */
  interactiveCommand: string | null;
  /**
   * そのコマンドに含まれる、人が値を埋めるプレースホルダの表記（`findPlaceholder`の結果。#2051）。
   * **判定そのものは`lib/manual-step-command.ts`が持つ**——`interactiveCommand`と同じ理由。
   */
  placeholder: string | null;
  /**
   * 人が埋めた値を差し込んで実行しようとしているか（#2403）。`true`のとき、pollerが
   * 値の差し込みに対応していなければ配らない。
   *
   * **`placeholder`が`null`になった理由が「埋めたから」なのかを、ここでだけ区別する。**
   * `placeholder`は差し込んだ**後**の文字列に対する`findPlaceholder`の結果なので、
   * 埋めて消えた場合と最初から無かった場合を、あちらからは見分けられない。
   */
  usesPlaceholderValues?: boolean;
  hasActiveJob: boolean;
}): ManualStepExecutionRejection | null {
  // **Issueと手順の性質を先に見る。** ホストの都合（更新すれば押せる）と違い、こちらは
  // そもそも代行の対象外で、ホストの状態を理由に出しても直す手がかりにならない
  if (!params.isManualStepIssue) return "not_manual_step";
  if (params.runTarget === null) return "device_not_runnable";
  if (!params.hasCommand) return "no_command";
  // **ホストの都合より先に見る。** 更新すれば押せるようになるものではなく、人が実行するしかない
  if (params.interactiveCommand) return "interactive_command";
  // **こちらもホストの都合より先に見る**（#2051）。穴が空いたまま積むと、失敗するだけでなく
  // `KEY=<値>`がリダイレクトとして解釈されるなど、意図しない失敗の仕方をする
  if (params.placeholder) return "placeholder_command";
  if (!params.host) return "host_unknown";
  if (!params.host.online) return "host_offline";
  if (params.host.manualStepCapable !== true) return "manual_step_unsupported";
  // **値を差し込む実行は、pollerの申告とセットにする**（#2403）。古いpollerは`placeholderValues`を
  // 黙って無視し、`command`（＝`<…>`が入ったままのテンプレート）をそのまま実行してしまう
  if (params.usesPlaceholderValues === true && params.host.manualStepValuesCapable !== true) {
    return "manual_step_values_unsupported";
  }
  // **VPSで走らせる実行も、pollerの申告とセットにする**（#2901）。古いpollerはジョブの
  // `manualStepRunTarget`を黙って無視し、VPSで実行するはずのコマンドをサブPCで実行してしまう
  if (params.runTarget === "vps" && params.host.manualStepVpsCapable !== true) {
    return "manual_step_vps_unsupported";
  }
  if (params.hasActiveJob) return "already_queued";
  return null;
}

/**
 * セッションを操作できない理由（#1332）。**画面にそのまま出す前提**で、
 * 起動側の`DispatchEnqueueRejection`と同じ立場のもの。
 */
export type SessionControlRejection =
  | "host_unknown"
  | "host_offline"
  | "session_control_unsupported"
  | "instruction_unsupported"
  | "stash_input_unsupported"
  | "session_not_found"
  | "session_not_alive"
  | "codex_thread_unknown"
  | "already_queued";

export function describeSessionControlRejection(
  rejection: SessionControlRejection,
  context: { hostName: string; kind: SessionControlJobKind },
): string {
  const label = SESSION_CONTROL_LABELS[context.kind];
  switch (rejection) {
    case "host_unknown":
      return `${formatDispatchHostName(context.hostName)} からの申告がまだ届いていません。実行先の常駐プログラムが動いているか確認してください。`;
    case "host_offline":
      return `${formatDispatchHostName(context.hostName)} が応答していません（最後の申告から時間が経ちすぎています）。`;
    case "session_control_unsupported":
      // **何をすれば押せるようになるかまで書く。** pollerはサブPC側の作業ツリーから動くため、
      // 更新するのは人の作業になる（issue-deck側を新しくしても解消しない）
      return `${formatDispatchHostName(context.hostName)} の常駐プログラムがセッションの操作に対応していません（更新してから押せるようになります）。`;
    case "stash_input_unsupported":
      return `${formatDispatchHostName(context.hostName)} の常駐プログラムが未送信入力の退避に対応していません。ホストの「更新して再起動」を実行し、対応の申告を待ってください。`;
    case "instruction_unsupported":
      // **停止・終了とは別に断る**（#1012）。あちらに対応していても、文字列を送る3段階
      // プロトコルはpollerを更新しないと入らない
      return `${formatDispatchHostName(context.hostName)} の常駐プログラムが追加指示の送信に対応していません（更新してから押せるようになります）。`;
    case "session_not_found":
      return `${formatDispatchHostName(context.hostName)} にこのIssueのセッションが見当たりません。`;
    case "session_not_alive":
      return "このセッションは既に終了しています。";
    case "codex_thread_unknown":
      // **Codexのセッションだけに出る**（#2519）。`codex queue`の宛先はセッションUUIDで、
      // それが手に入るのは`SessionStart`フックのJSONだけ。フックはディレクトリの信頼確認に
      // 答えるまで1つも飛ばないため、答えるまでは送る相手を特定できない。
      // **何をすれば送れるようになるかまで書く**（`instruction_unsupported`と同じ立場）
      return "Codexのセッションの宛先がまだ分かりません（起動直後のディレクトリの信頼確認に答えると送れるようになります）。";
    case "already_queued":
      return `このIssueには未処理の${label.action}が既にあります。`;
  }
}

/**
 * セッションを操作できるか、**押される前に**判定する（#1332）。
 *
 * 判定の並びと文言は`enqueueSessionControlJob`（`jobs.ts`）と同じものを使う。画面だけに置くと
 * 「押せるのにAPIが拒否する」（その逆も）が生まれるのは、起動側（#1180）と同じ。
 */
export function resolveSessionControlRejection(params: {
  host:
    | Pick<DispatchHostView, "online" | "sessionControlCapable" | "instructionCapable" | "stashInputCapable">
    | null
    | undefined;
  session: Pick<DispatchSessionView, "state" | "codexThreadKnown" | "agent"> | null | undefined;
  kind: SessionControlJobKind;
  hasActiveControlJob: boolean;
  stashInput?: boolean;
}): SessionControlRejection | null {
  if (!params.host) return "host_unknown";
  if (!params.host.online) return "host_offline";
  // **対応の申告は種別で分けて見る**（#1012）。停止・終了に対応していても、内容のある文字列を
  // 送る3段階プロトコルは別に申告が要る
  if (params.kind === "INSTRUCTION") {
    if (params.session?.agent === "gemini" || params.host.instructionCapable !== true) return "instruction_unsupported";
    if (params.stashInput && params.host.stashInputCapable !== true) return "stash_input_unsupported";
  } else if (params.host.sessionControlCapable !== true) {
    return "session_control_unsupported";
  }
  if (!params.session) return "session_not_found";
  // **`INTERRUPT`・`INSTRUCTION`は生きているセッションにしか意味が無い**（死んだペインには
  // 送る相手がいない）。`KILL`は逆に、終了したペインが残っている（`EXITED`/`FAILED`）
  // セッションを片付ける用途があるので許す
  if (params.session.state === "GONE") return "session_not_found";
  if (params.kind !== "KILL" && params.session.state !== "ALIVE") return "session_not_alive";
  // **Codexのセッションは宛先（スレッドUUID）が分かるまで送れない**（#2519）。`false`を送って
  // くるのは、Codexで起きていてまだ`SessionStart`フックが飛んでいないセッションだけ。
  // Claude Codeの行と、この項目を申告しない古いpollerでは`null`のまま＝従来どおり送れる。
  // **停止・終了には効かない**（`C-c`も`kill-session`もtmux側の操作で、宛先が要らない）
  if (params.kind === "INSTRUCTION" && params.session.codexThreadKnown === false) {
    return "codex_thread_unknown";
  }
  if (params.hasActiveControlJob) return "already_queued";
  return null;
}

/**
 * 起動先として選べない理由を、**押される前に**判定する（#1180）。
 *
 * 判定の並びと理由の文言は`enqueueDispatchJob`（`jobs.ts`）と同じものを使う。片方だけで
 * 判定を持つと、画面では押せるのにAPIが拒否する（またはその逆）状態が生まれる。ここは
 * 「押せてしまわないようにする」ための先出しで、**最終的な拒否はAPI側が行う**
 * （申告が古い・押した瞬間にホストが落ちる、といったずれは避けられない）。
 */
export function resolveDispatchTargetRejection(params: {
  host: Pick<DispatchHostView, "online" | "repositories"> | null | undefined;
  repositoryFullName: string;
  hasActiveJob: boolean;
  /** 既に動いているセッション（`findBlockingSession`の戻り値）。無ければ`null` */
  blockingSession: Pick<DispatchSessionView, "host" | "tmuxSessionName"> | null;
  /**
   * 起こすエージェントの一時停止理由（#2994）。**省略・`null`は「稼働中」**（従来どおり）。
   * `enqueueDispatchJob`（`jobs.ts`）と同じ位置（ホストの生存確認の直後）で見る——ここで
   * 弾かないと、一括投入がオプションのラベルだけ書いてジョブを
   * 1件も積めない事態になる。
   */
  agentPauseReason?: AgentPauseReason | null;
}): DispatchEnqueueRejection | null {
  if (!params.host) return "host_unknown";
  if (!params.host.online) return "host_offline";
  if (!params.host.repositories.includes(params.repositoryFullName)) {
    return "repository_not_runnable";
  }
  if (params.agentPauseReason) return "agent_paused";
  if (params.hasActiveJob) return "already_queued";
  // **セッションの判定は未完了ジョブの後ろ。** 両方あてはまる場合は、押した直後から見えている
  // ジョブの方が利用者にとって直近の事実で、そちらを出す方が話が通じる
  if (params.blockingSession) return "session_alive";
  return null;
}

/**
 * 手作業セッション（#2771）を起こせない理由。**画面にそのまま出す前提**で、判定の並びと文言は
 * `enqueueManualStepSessionJob`（`jobs.ts`）と同じものを使う（起動側・#1180と同じ作法）。
 */
export type ManualStepSessionRejection =
  | "host_unknown"
  | "host_offline"
  | "manual_step_session_unsupported"
  | "agent_not_capable"
  | "not_manual_step"
  | "already_queued"
  | "session_alive";

export function describeManualStepSessionRejection(
  rejection: ManualStepSessionRejection,
  context: { hostName: string },
): string {
  switch (rejection) {
    case "host_unknown":
      return `${formatDispatchHostName(context.hostName)} からの申告がまだ届いていません。実行先の常駐プログラムが動いているか確認してください。`;
    case "host_offline":
      return `${formatDispatchHostName(context.hostName)} が応答していません（最後の申告から時間が経ちすぎています）。`;
    case "manual_step_session_unsupported":
      return `${formatDispatchHostName(context.hostName)} の常駐プログラムが手作業セッションに対応していません（issue-deckを更新して再起動してください）。`;
    case "agent_not_capable":
      return "手作業セッションはClaude Codeでだけ起動できます（ほかのエージェントではコマンドの承認を強制できません）。";
    case "not_manual_step":
      return "手作業Issue（`71.manual-step`）ではないため、手作業セッションは起こせません。";
    case "already_queued":
      return "この手作業Issueには実行中または待機中の起動ジョブが既にあります。";
    case "session_alive":
      return "この手作業Issueのセッションは既に動いています。続きはそのセッションへ追加指示を送るか、起動したエージェントの対話画面から伝えてください。";
  }
}

/**
 * 手作業セッションを起こせない理由を、**押される前に**判定する（#2771）。
 * 起動側（#1180）と同じ立場で、片方だけで持つと「画面では押せるのにAPIが
 * 断る」状態が生まれるため、投入側（`jobs.ts`）もこの関数を通す。
 */
export function resolveManualStepSessionRejection(params: {
  host:
    | Pick<DispatchHostView, "online" | "manualStepSessionCapable" | "manualStepApprovalCapable">
    | null
    | undefined;
  isManualStepIssue: boolean;
  hasActiveJob: boolean;
  blockingSession: Pick<DispatchSessionView, "host" | "tmuxSessionName"> | null;
  /** 省略時は従来どおりClaude Codeで起動する */
  agent?: DispatchAgent;
}): ManualStepSessionRejection | null {
  if (!params.isManualStepIssue) return "not_manual_step";
  if (!params.host) return "host_unknown";
  if (!params.host.online) return "host_offline";
  // 本番などに触る操作を実行直前に止められないホスト・エージェントでは起こさない（#6678）
  if (params.host.manualStepSessionCapable !== true || params.host.manualStepApprovalCapable !== true) {
    return "manual_step_session_unsupported";
  }
  if (params.agent && params.agent !== "claude") return "agent_not_capable";
  if (params.hasActiveJob) return "already_queued";
  if (params.blockingSession) return "session_alive";
  return null;
}

/**
 * 手作業セッションの既定の起動先を決める（#2771）。対応を申告しているオンラインのホストが
 * 無ければ`null`（GitHub Actionsへのフォールバックは無い）。
 */
export function resolveDefaultManualStepSessionHost(
  hosts: readonly DispatchHostView[],
): DispatchHostView | null {
  return (
    sortDispatchHostsByPriority(hosts).find(
      (host) =>
        host.online && host.manualStepSessionCapable === true && host.manualStepApprovalCapable === true,
    ) ?? null
  );
}

/**
 * ある手作業Issueについて画面に出す手作業セッションの起動ジョブ（#2771）を1件選ぶ。
 * **起動ジョブ（`LAUNCH`）とは別に返す**（`findPlanReviewJobForIssue`と同じ理由）。
 */
export function findManualStepSessionJobForIssue(
  jobs: readonly DispatchJobView[],
  repositoryFullName: string,
  issueNumber: number,
): DispatchJobView | null {
  return findJobForIssue(
    jobs,
    repositoryFullName,
    issueNumber,
    (job) => job.kind === "MANUAL_STEP_SESSION",
  );
}

/**
 * 計画の関門（G1・#1855）のセッションを起こせない理由。
 *
 * 起動ジョブ（`DispatchEnqueueRejection`）と似ているが、要点は2つ違う。
 *
 * - **`repository_not_runnable`がある。** 計画レビューは対象リポジトリのコードを読んで計画と
 *   突き合わせるので、そのリポジトリがcloneされている必要がある
 * - **`session_alive`が無い。** 計画を出したセッションは承認待ちで生きているのが常態で、
 *   そこで弾くと**自動起動が常に断られる**（この機能そのものが成立しない）
 */
export type PlanReviewRejection =
  | "host_unknown"
  | "host_offline"
  | "plan_review_unsupported"
  | "repository_not_runnable"
  | "agent_not_capable"
  | "already_queued";

export function describePlanReviewRejection(
  rejection: PlanReviewRejection,
  context: { hostName: string; repositoryFullName?: string },
): string {
  switch (rejection) {
    case "host_unknown":
      return `${formatDispatchHostName(context.hostName)} からの申告がまだ届いていません。実行先の常駐プログラムが動いているか確認してください。`;
    case "host_offline":
      return `${formatDispatchHostName(context.hostName)} が応答していません（最後の申告から時間が経ちすぎています）。`;
    case "plan_review_unsupported":
      // **何をすれば押せるようになるかまで書く**（`session_control_unsupported`と同じ）。
      // pollerはサブPC側の作業ツリーから動くため、更新するのは人の作業になる
      return `${formatDispatchHostName(context.hostName)} の常駐プログラムが計画レビューに対応していません（更新してから押せるようになります）。`;
    case "repository_not_runnable":
      return `${context.repositoryFullName ?? "このリポジトリ"} は ${formatDispatchHostName(context.hostName)} で実行できません（cloneされていないか、ローカル起動に対応していません）。`;
    case "agent_not_capable":
      return `${formatDispatchHostName(context.hostName)} はCodexでの計画レビューに対応していません（codexが未導入か、常駐プログラムが古い可能性があります）。`;
    case "already_queued":
      return "このIssueには実行中または待機中の計画レビューが既にあります。";
  }
}

/**
 * 計画レビューを起こせない理由を、**押される前に**判定する（#1855）。
 *
 * 判定の並びと文言は`enqueuePlanReviewJob`（`jobs.ts`）と同じものを使う。片方だけで持つと
 * 「画面では押せるのにAPIが断る」状態が生まれるのは、起動側（#1180）・制御側（#1332）と同じ。
 */
export function resolvePlanReviewRejection(params: {
  host:
    | (Pick<DispatchHostView, "online" | "planReviewCapable" | "repositories"> &
        Partial<Pick<DispatchHostView, "codexCapable" | "planReviewAgentCapable">>)
    | null
    | undefined;
  repositoryFullName: string;
  hasActiveJob: boolean;
  /** 省略時は既存どおりClaude Codeでレビューする */
  agent?: DispatchAgent;
}): PlanReviewRejection | null {
  if (!params.host) return "host_unknown";
  if (!params.host.online) return "host_offline";
  if (params.host.planReviewCapable !== true) return "plan_review_unsupported";
  if (!params.host.repositories.includes(params.repositoryFullName)) {
    return "repository_not_runnable";
  }
  if (params.agent && !hostSupportsPlanReviewAgent(params.host, params.agent)) return "agent_not_capable";
  if (params.hasActiveJob) return "already_queued";
  return null;
}

/**
 * 宛先ホストで動き出さない計画レビューを、別のホストが引き取るまでの待ち時間（#5722）。
 *
 * 宛先が起動の見送り（`launchHold`）を申告しているか応答していなければ待たずに引き取る。
 * それ以外でも、この時間を過ぎて`QUEUED`のままなら理由を問わず引き取る——ログイン切れ・
 * 空きメモリでの上限・計画レビュー枠の満杯のように、見送りとしてサーバーへ申告されない理由でも
 * 宛先は取りに来ないため。pollerの巡回は数秒〜数十秒なので、2分あれば宛先が取る機会は十分ある。
 */
export const PLAN_REVIEW_TAKEOVER_QUEUED_MS = 2 * 60 * 1000;

/**
 * 他のホスト宛てに積まれた計画レビューを、`taker`が引き取ってよいか（#5722）。
 *
 * 計画レビューは計画を出したセッションのホストに積まれる。そのホストが逼迫して起動を
 * 見送っている間はレビューが動かず、計画の承認を待つセッションがそのホストの資源を使い続ける
 * ため、詰まりが自然には解けない。そこで、**起動できている別のホスト（DeskMiniとMac miniの
 * 空いている方）が引き取る。** 見送りの判定そのものは変えない（引き取る側は、自分が見送って
 * いないとき＝計画レビューの空き枠を申告したときにしか取りに来ない）。
 *
 * 引き取る側が満たすべき条件は、積むときと同じ`resolvePlanReviewRejection`で判定する
 * （オンライン・計画レビュー対応・リポジトリ・エージェント）。エージェントは積まれたものを
 * そのまま使い、別のCLIへ黙って切り替えない。
 */
export function canTakeOverPlanReview(params: {
  job: { targetHost: string; repositoryFullName: string; agent: DispatchAgent; createdAt: Date };
  /** 宛先ホスト。申告が一度も無い（一覧に無い）なら`null` */
  targetHost: Pick<DispatchHostView, "online" | "launchHold"> | null;
  taker: Pick<DispatchHostView, "name" | "online" | "planReviewCapable" | "repositories"> &
    Partial<Pick<DispatchHostView, "codexCapable" | "planReviewAgentCapable">>;
  now: Date;
}): boolean {
  const { job, targetHost, taker, now } = params;
  if (job.targetHost === taker.name) return false;
  const rejection = resolvePlanReviewRejection({
    host: taker,
    repositoryFullName: job.repositoryFullName,
    hasActiveJob: false,
    agent: job.agent,
  });
  if (rejection !== null) return false;
  if (!targetHost || !targetHost.online || targetHost.launchHold) return true;
  return now.getTime() - job.createdAt.getTime() >= PLAN_REVIEW_TAKEOVER_QUEUED_MS;
}

/**
 * 計画レビューの既定の起動先を決める（#1855）。選べるホストが1台も無ければ`null`。
 *
 * **GitHub Actionsへのフォールバックは無い**（`resolveDefaultManualStepSessionHost`と同じ）。
 * 無人実行のG1は`reusable-issue-dispatch.yml`が計画提示の直後に自分で走らせるもので、
 * こちらから積む相手ではない。
 */
export function resolveDefaultPlanReviewHost(
  hosts: readonly DispatchHostView[],
  repositoryFullName: string,
): string | null {
  return (
    hosts.find(
      (host) =>
        resolvePlanReviewRejection({ host, repositoryFullName, hasActiveJob: false }) === null,
    )?.name ?? null
  );
}

/**
 * リポジトリ全体のコードレビュー（#698）のセッションを起こせない理由。
 *
 * 判定の並びは計画レビュー（`PlanReviewRejection`）とそっくりだが、**別の型・別の申告として持つ。**
 * 走らせ方が似ていても、対応していないpollerへ配ったときに起きることは違う（あちらは自動で
 * 積まれるので`failed`が溜まり、こちらは押した人がその場で理由を知りたい）。
 *
 * **`session_alive`は無い。** レビューは実行のたびに新しいIssueを作るため、そのIssueの
 * セッションが既に動いていることはあり得ない。
 */
export type CodeReviewRejection =
  | "host_unknown"
  | "host_offline"
  | "code_review_unsupported"
  | "repository_excluded"
  | "repository_not_runnable"
  | "already_queued";

export function describeCodeReviewRejection(
  rejection: CodeReviewRejection,
  context: { hostName: string; repositoryFullName?: string },
): string {
  switch (rejection) {
    case "host_unknown":
      return `${formatDispatchHostName(context.hostName)} からの申告がまだ届いていません。実行先の常駐プログラムが動いているか確認してください。`;
    case "host_offline":
      return `${formatDispatchHostName(context.hostName)} が応答していません（最後の申告から時間が経ちすぎています）。`;
    case "code_review_unsupported":
      // **何をすれば押せるようになるかまで書く**（`plan_review_unsupported`と同じ）
      return `${formatDispatchHostName(context.hostName)} の常駐プログラムがコードレビューに対応していません（更新してから押せるようになります）。`;
    case "repository_excluded":
      return `${context.repositoryFullName ?? "このリポジトリ"} はコードレビューの対象外です（指摘からIssueを起こして直す運用を入れていないリポジトリのため）。`;
    case "repository_not_runnable":
      return `${context.repositoryFullName ?? "このリポジトリ"} は ${formatDispatchHostName(context.hostName)} にチェックアウトされていないためレビューできません（cloneと \`local-repos.conf\` への記載を確認してください）。`;
    case "already_queued":
      return "このレビューIssueには実行中または待機中のジョブが既にあります。";
  }
}

/**
 * コードレビューを起こせない理由を、**押される前に**判定する（#698）。
 *
 * 判定の並びと文言は`enqueueCodeReviewJob`（`jobs.ts`）と同じものを使う。片方だけで持つと
 * 「画面では押せるのにAPIが断る」状態が生まれる（起動側・計画レビュー側と同じ）。
 */
export function resolveCodeReviewRejection(params: {
  host: Pick<DispatchHostView, "online" | "codeReviewCapable" | "repositories"> | null | undefined;
  repositoryFullName: string;
  hasActiveJob: boolean;
}): CodeReviewRejection | null {
  // ホストの状態より先に見る。どのホストを選んでも押せるようにはならない（#3453）
  if (isCodeReviewExcludedRepository(params.repositoryFullName)) return "repository_excluded";
  if (!params.host) return "host_unknown";
  if (!params.host.online) return "host_offline";
  if (params.host.codeReviewCapable !== true) return "code_review_unsupported";
  if (!params.host.repositories.includes(params.repositoryFullName)) {
    return "repository_not_runnable";
  }
  if (params.hasActiveJob) return "already_queued";
  return null;
}

/**
 * コードレビューの既定の起動先を決める（#698）。選べるホストが1台も無ければ`null`。
 *
 * **GitHub Actionsへのフォールバックは無い**（`resolveDefaultPlanReviewHost`と同じ）。
 * レビューはホスト上のチェックアウトを読むもので、Actions側に同じ経路が無い。
 */
export function resolveDefaultCodeReviewHost(
  hosts: readonly DispatchHostView[],
  repositoryFullName: string,
): string | null {
  return (
    hosts.find(
      (host) =>
        resolveCodeReviewRejection({ host, repositoryFullName, hasActiveJob: false }) === null,
    )?.name ?? null
  );
}

/**
 * あるIssueについて画面に出すコードレビュージョブ（#698）を1件選ぶ。
 *
 * **起動ジョブとは別に返す**（`findPlanReviewJobForIssue`と同じ理由）。
 */
export function findCodeReviewJobForIssue(
  jobs: readonly DispatchJobView[],
  repositoryFullName: string,
  issueNumber: number,
): DispatchJobView | null {
  return findJobForIssue(
    jobs,
    repositoryFullName,
    issueNumber,
    (job) => job.kind === "CODE_REVIEW",
  );
}

/**
 * そのリポジトリをレビューできるホストがあるか（#698）。
 *
 * ダイアログのリポジトリの選択肢を絞るのに使う。**選ばせてから断らない**——サブPCに
 * チェックアウトが無いリポジトリは、そもそも読むコードが無い。
 */
export function canCodeReviewRepository(
  hosts: readonly DispatchHostView[],
  repositoryFullName: string,
): boolean {
  return resolveDefaultCodeReviewHost(hosts, repositoryFullName) !== null;
}

/**
 * そのIssueの起動を止めるべきセッションを探す（#1311）。
 *
 * 起動済みのIssueをもう一度積むと、pollerの重複起動ガードに弾かれるまで（実測で最大75秒）
 * 待たされたうえで何も起きない。**押した時点で無駄だと分かるものは押させない。**
 *
 * 判定は3つ。
 *
 * - **`ALIVE`だけを見る。** `paneDead`のセッションは`EXITED`/`FAILED`になるが、そちらは
 *   前回の終了の痕跡で、`start-issue.sh`は畳んで作り直す。ここで止めると**二度と起動できなくなる**
 * - **所属ホストが応答している場合だけ止める。** pollerが落ちている間、行は`ALIVE`のまま
 *   古びる（`GONE`へ倒すのは「報告に含まれなかった」ときだけ）。判定材料が無いことと
 *   「動いている」ことは違う
 * - **ホストは問わない。** ホストAで動いているIssueをホストBへ積むのは、各pollerが自分の
 *   tmuxしか見ないため向こう側では防げない
 *
 * `issue-execution-target.ts`の`newestSessionForIssue`とは別に持つ。あちらは「実行先を知る」
 * ためにALIVEを**優先**する（無ければ終了済みも返す）が、ここはALIVEに**限る**必要がある。
 */
export function findBlockingSession(params: {
  sessions: readonly DispatchSessionView[];
  hosts: readonly Pick<DispatchHostView, "name" | "online">[];
  repositoryFullName: string;
  issueNumber: number;
}): DispatchSessionView | null {
  return (
    params.sessions.find(
      (session) =>
        session.state === "ALIVE" &&
        session.repositoryFullName === params.repositoryFullName &&
        session.issueNumber === params.issueNumber &&
        (params.hosts.find((host) => host.name === session.host)?.online ?? false),
    ) ?? null
  );
}

/**
 * GitHub Actionsの実行が進行中か（#2032）。**`completed`以外はすべて進行中**（`queued`で
 * 順番待ちのものも含む。走り出す前に積めてしまえば結果は同じ）。
 *
 * **`null`／`undefined`は「進行中ではない」ではなく「分からない」。** 実行ログのリンクは
 * Actions側がIssueへコメントして初めて画面に現れるため、起動直後の数十秒はここが`null`に
 * なる。それでも`false`（＝止めない）を返すのは、**分からないことを理由に起動を塞ぐと
 * Actionsを一度も使っていないIssueまで積めなくなる**ため。塞ぎ切れない隙間は残るが、
 * 実際に問題になっているのは「Actionsが数分〜数十分走っている最中に押せる」方であり、
 * そちらはリンクが出た時点から消える。
 */
export function isActionsRunInProgress(
  /** そのIssueに紐づく実行（`useIssueWorkflowRun`の`run`／`/api/issues/workflow-run`の応答） */
  run: { status: string } | null | undefined,
): boolean {
  return run != null && run.status !== "completed";
}

/**
 * Actionsが走っている間、サブPCへ積めない理由の文言（#2032）。
 *
 * **`describeDispatchEnqueueRejection`とは別に持つ。** あちらの`DispatchEnqueueRejection`は
 * API側（`enqueueDispatchJob`）の判定と1対1で対応する取り決めで、API側はActionsの実行状況を
 * 持っていない（画面のポーリング結果が判定材料）。そこへ混ぜると「画面にしか無い拒否理由」が
 * 拒否一覧に並び、対応が崩れる。
 *
 * 積む導線が複数ある（「実装を開始」・「作業を再開」など）ので、文言だけはここで揃える。
 */
export const ACTIONS_RUNNING_ENQUEUE_REASON =
  "GitHub Actionsの実行が進行中です。同じブランチを2つの経路が進めることになるため、実行が終わるまでDeskMiniへは積めません。";

/**
 * そのIssueの実行が**もう始まっているか**（#1667）。開始の導線を出すかどうかの判定に使う。
 *
 * **未完了のジョブ（順番待ち・受け取り済み・起動中）か、生きているセッションか、進行中の
 * GitHub Actionsの実行があれば`true`。** どれも既存の判定
 * （`isActiveDispatchJobStatus`・`findBlockingSession`・`isActionsRunInProgress`）をそのまま読む。
 *
 * 積んだ直後のIssueは、進捗（Project Status）がまだ`Ready`のままで
 * （報告するのは起動したランチャー側・#1236）、`canStartImplementation`は`true`を返し続ける。
 * そのうえ**自分が積んだジョブでサブPCが塞がるため既定の実行先がGitHub Actionsへ移り**、
 * 「順番待ち」の真下に押せる「GitHub Actionsで開始」が並ぶ。押せば二重に走る。
 *
 * **Actionsの実行を見るのは逆向きの穴を塞ぐため**（#2032）。「GitHub Actions」→「サブPC」の
 * 順で開始すると、どこにも止めるものが無く両方が走る——ジョブもセッションもまだ無く、停止
 * フラグ（`11.local`）はActions側が判定を終えた後では効かない。同じ`issue-<番号>`ブランチを
 * 2つの経路が別々に進めることになる。
 *
 * **失敗・取り消し・起動済みで終わったジョブでは`false`に戻る**（未完了ではなくなる）。
 * Actionsの実行も`completed`になれば`false`へ戻るので、**落ちたセッション・失敗した実行を
 * 立て直す導線まで塞がない。**
 */
export function isIssueExecutionPending(params: {
  /** そのIssueへ積んだ起動ジョブ（`findDispatchJobForIssue`の結果） */
  job: Pick<DispatchJobView, "status"> | null;
  /** 動いているセッション（`findBlockingSession`の結果） */
  blockingSession: DispatchSessionView | null;
  /**
   * 起動直後でセッションの報告がまだ届いていないか（`isLaunchAwaitingSessionReport`の結果。#5656）。
   * **省略できる**（セッション一覧を持っていない呼び出し元は従来どおりの判定になる）。
   */
  awaitingSessionReport?: boolean;
  /**
   * そのIssueで走っているGitHub Actionsの実行（`useIssueWorkflowRun`の`run`）。#2032。
   *
   * **省略できる。** 実行状況を持っていない画面（取得口を増やしたくない場所）からは渡さず、
   * ジョブとセッションだけで判定する。
   */
  actionsRun?: { status: string } | null;
}): boolean {
  if (params.job !== null && isActiveDispatchJobStatus(params.job.status)) return true;
  if (params.blockingSession !== null) return true;
  if (params.awaitingSessionReport) return true;
  return isActionsRunInProgress(params.actionsRun);
}

/**
 * 起動ジョブが「起動しました」になってから、セッションの報告を待つ上限（#5656）。
 *
 * 報告はpollerの巡回（既定30秒＋巡回本体の所要時間）に載るため、通常は数秒〜1分強で届く。
 * 報告が来ないまま（起動直後にtmuxごと消えた等）でも、この時間を過ぎれば立て直しの導線を戻す。
 */
export const LAUNCH_SESSION_REPORT_GRACE_MS = 3 * 60 * 1000;

/**
 * 起動直後で、起動したセッションの報告がまだ届いていないか（#5656）。
 *
 * 起動ジョブは「tmuxセッションが立った」時点で`SUCCEEDED`（終了扱い）になる一方、
 * セッションが画面へ届くのはpollerの次の報告から。**その間はジョブも生きているセッションも
 * 見えず、Issue詳細が「DeskMiniで開始」を出し直して起動していないように見えていた**
 * （押せば同じIssueを二重に起動する）。この隙間を「実行中」として扱うための判定。
 *
 * **起動後の報告は`lastReportedAt`で見分ける**（`firstSeenAt`ではない）。行は
 * `host + tmuxSessionName`でupsertされ、`firstSeenAt`は作成時と`ALIVE`へ戻ったときにしか
 * 更新されない。過去に同じ名前で終わった`EXITED`の行へ今回も`EXITED`が報告された場合、
 * `firstSeenAt`では今回の報告を見分けられない。報告は巡ごとに全行の`lastReportedAt`を
 * 更新するので、ジョブの`finishedAt`以降なら起動後の報告と分かる。**状態は問わない**
 * （すぐ落ちたセッションも、報告が届けば立て直しの導線を戻す）。
 */
export function isLaunchAwaitingSessionReport(params: {
  job: Pick<
    DispatchJobView,
    "kind" | "status" | "finishedAt" | "targetHost" | "repositoryFullName" | "issueNumber"
  > | null;
  sessions: readonly Pick<
    DispatchSessionView,
    "host" | "repositoryFullName" | "issueNumber" | "lastReportedAt"
  >[];
  now: Date;
}): boolean {
  const { job } = params;
  // 手作業セッション（`MANUAL_STEP_SESSION`）も同じ隙間を持つ（#6659）。報告される種別だけを見る
  if (!job || !isSessionReportedJobKind(job.kind) || job.status !== "SUCCEEDED" || !job.finishedAt) {
    return false;
  }
  const finishedAt = Date.parse(job.finishedAt);
  if (Number.isNaN(finishedAt)) return false;
  if (params.now.getTime() - finishedAt >= LAUNCH_SESSION_REPORT_GRACE_MS) return false;
  const reported = params.sessions.some(
    (session) =>
      session.host === job.targetHost &&
      session.repositoryFullName === job.repositoryFullName &&
      session.issueNumber === job.issueNumber &&
      Date.parse(session.lastReportedAt) >= finishedAt,
  );
  return !reported;
}

/**
 * ジョブの状態の見せ方（#1180）。**`succeeded`は「tmuxセッションが立ち上がった」まで**で
 * 実装の完了ではないため、「完了」ではなく「起動しました」と書く。以降の進捗は
 * Project Statusが持つ唯一の正（progress-status-architecture.md）。
 */
export type DispatchJobTone = "pending" | "running" | "success" | "error" | "muted";

export function describeDispatchJobStatus(
  status: DispatchJobStatus,
  /** 制御ジョブ（#1332）などは「起動しました」では意味が通らないため、種別で文言を変える */
  kind: DispatchJobKind = "LAUNCH",
): {
  label: string;
  tone: DispatchJobTone;
} {
  if (kind === "MANUAL_STEP_SESSION") return describeManualStepSessionJobStatus(status);
  if (kind === "MANUAL_STEP") return describeManualStepJobStatus(status);
  if (kind === "PLAN_REVIEW") return describePlanReviewJobStatus(status);
  if (kind === "CODE_REVIEW") return describeCodeReviewJobStatus(status);
  if (kind === "PR_REVIEW" || kind === "RELEASE_VERIFY" || kind === "RELEASE_REVIEW" || kind === "RELEASE_FIX") {
    return describePrReviewJobStatus(status);
  }
  if (kind === "IOS_WIDGET_SNAPSHOT") return describeIosWidgetSnapshotJobStatus(status);
  if (kind === "SECRET_PROVISION") return describeSecretProvisionJobStatus(status);
  if (kind !== "LAUNCH") return describeSessionControlJobStatus(status, kind);
  switch (status) {
    case "QUEUED":
      return { label: "順番待ち", tone: "pending" };
    case "CLAIMED":
      return { label: "起動先が受け取りました", tone: "pending" };
    case "RUNNING":
      return { label: "起動中", tone: "running" };
    case "SUCCEEDED":
      return { label: "起動しました", tone: "success" };
    case "FAILED":
      return { label: "失敗", tone: "error" };
    // 起動を見送っただけで、何も壊れていない（#1229）。**赤くしない。**
    // 正常に働いた安全機構を「失敗」として見せると、ログと突き合わせるまで起動できなかったのか
    // どうか判断できない（#1224で実際に起きた）
    case "SKIPPED":
      return { label: "起動済みのため見送り", tone: "muted" };
    case "TIMEOUT":
      return { label: "応答なし", tone: "error" };
    case "CANCELED":
      return { label: "取り消し済み", tone: "muted" };
  }
}

/**
 * 制御ジョブ（#1332）の状態の見せ方。
 *
 * **押してから効くまでの間（`QUEUED`）を「送信しました」と出す。** pull型なので最大で
 * ポーリング間隔（既定30秒）は何も起きず、そこを黙っていると押せていないように見える。
 */
/**
 * 手作業セッション（#2771）の状態の見せ方。**`succeeded`は「セッションが立った」まで**で、
 * 手順が進んだことではない（計画レビューと同じ立場）。以降の様子は`IssueSessionStatus`が出す。
 */
function describeManualStepSessionJobStatus(status: DispatchJobStatus): {
  label: string;
  tone: DispatchJobTone;
} {
  switch (status) {
    case "QUEUED":
      return { label: "順番待ち", tone: "pending" };
    case "CLAIMED":
      return { label: "起動先が受け取りました", tone: "pending" };
    case "RUNNING":
      return { label: "手作業セッションを起動中", tone: "running" };
    case "SUCCEEDED":
      return { label: "手作業セッションを起動しました", tone: "success" };
    case "FAILED":
      return { label: "失敗", tone: "error" };
    case "SKIPPED":
      return { label: "起動済みのため見送り", tone: "muted" };
    case "TIMEOUT":
      return { label: "応答なし", tone: "error" };
    case "CANCELED":
      return { label: "取り消し済み", tone: "muted" };
  }
}

/**
 * 計画レビュー（G1・#1855）の状態の見せ方。
 *
 * **`succeeded`は「レビューのセッションが立った」まで**で、指摘が投稿されたことではない
 * （手作業セッションと同じ立場）。指摘はIssueのコメントとして返るため、そちらを見てもらう。
 *
 * **`skipped`は「レビューしなかった」**（同じ計画のレビューが既に動いていた・対象の計画が
 * 見つからなかった）。何も壊れていないので赤くしない。
 */
function describePlanReviewJobStatus(status: DispatchJobStatus): {
  label: string;
  tone: DispatchJobTone;
} {
  switch (status) {
    case "QUEUED":
      return { label: "順番待ち", tone: "pending" };
    case "CLAIMED":
      return { label: "起動先が受け取りました", tone: "pending" };
    case "RUNNING":
      return { label: "計画レビューを起動中", tone: "running" };
    case "SUCCEEDED":
      return { label: "計画レビューを起動しました", tone: "success" };
    case "FAILED":
      return { label: "計画レビューを起動できませんでした", tone: "error" };
    case "SKIPPED":
      return { label: "起動済みのため見送り", tone: "muted" };
    case "TIMEOUT":
      return { label: "応答なし", tone: "error" };
    case "CANCELED":
      return { label: "取り消し済み", tone: "muted" };
  }
}

/**
 * コードレビュー（#698）の状態の見せ方。
 *
 * **#4116から`succeeded`は「結果コメントの到達を確かめた」まで**（PRレビューと同じ立場）。
 * 起動しただけでは`RUNNING`のままで、ランナー（`scripts/run-code-review.sh`）が生存報告を続け、
 * 結果の到達・失敗・時間切れを報告する。旧版のpollerは起動時点で`succeeded`にするため、
 * 結果が無いまま`SUCCEEDED`になった行は画面で「状態不明」として扱う（`resolveCodeReviewRunStatus`）。
 */
function describeCodeReviewJobStatus(status: DispatchJobStatus): {
  label: string;
  tone: DispatchJobTone;
} {
  switch (status) {
    case "QUEUED":
      return { label: "順番待ち", tone: "pending" };
    case "CLAIMED":
      return { label: "起動先が受け取りました", tone: "pending" };
    case "RUNNING":
      return { label: "コードレビューを実行中", tone: "running" };
    case "SUCCEEDED":
      return { label: "コードレビューが完了しました", tone: "success" };
    case "FAILED":
      return { label: "コードレビューが失敗しました", tone: "error" };
    case "SKIPPED":
      return { label: "コードレビューを見送りました", tone: "muted" };
    case "TIMEOUT":
      return { label: "時間切れ・応答なし", tone: "error" };
    case "CANCELED":
      return { label: "取り消し済み", tone: "muted" };
  }
}

/**
 * develop向けPRのAIレビュー（#3990）の状態の見せ方。
 *
 * **他の種別と違い、`succeeded`は「レビューが終わった」まで**（セッションが立っただけではない）。
 * 実行中はpollerではなくレビューのスクリプトが生存報告を送る。判定そのもの（lgtm等）は
 * `reviewVerdict`に入り、画面は状態ラベルへ添える。
 */
/** 秘密値の登録（#6452）の状態。失敗の理由は設定「秘密値」の入力パネルに出る */
export function describeSecretProvisionJobStatus(status: DispatchJobStatus): {
  label: string;
  tone: DispatchJobTone;
} {
  switch (status) {
    case "QUEUED":
      return { label: "受け取り待ち", tone: "pending" };
    case "CLAIMED":
    case "RUNNING":
      return { label: "登録中", tone: "running" };
    case "SUCCEEDED":
      return { label: "登録しました", tone: "success" };
    case "FAILED":
    case "SKIPPED":
      return { label: "登録できませんでした", tone: "error" };
    case "TIMEOUT":
      return { label: "応答なし", tone: "error" };
    case "CANCELED":
      return { label: "取り消し済み", tone: "muted" };
  }
}

/** iOSウィジェットの実描画（#6025）。`QUEUED`のまま5分で`TIMEOUT`になるのは他の枠外ジョブと同じ */
export function describeIosWidgetSnapshotJobStatus(status: DispatchJobStatus): {
  label: string;
  tone: DispatchJobTone;
} {
  switch (status) {
    case "QUEUED":
      return { label: "受け取り待ち", tone: "pending" };
    case "CLAIMED":
    case "RUNNING":
      return { label: "Macで描画中", tone: "running" };
    case "SUCCEEDED":
      return { label: "取り込みました", tone: "success" };
    case "FAILED":
      return { label: "描画できませんでした", tone: "error" };
    case "SKIPPED":
      return { label: "見送りました", tone: "muted" };
    case "TIMEOUT":
      return { label: "実行先へ届きませんでした", tone: "error" };
    case "CANCELED":
      return { label: "取り消しました", tone: "muted" };
  }
}

function describePrReviewJobStatus(status: DispatchJobStatus): {
  label: string;
  tone: DispatchJobTone;
} {
  switch (status) {
    case "QUEUED":
      return { label: "キュー待ち", tone: "pending" };
    case "CLAIMED":
      return { label: "DeskMini受付済み", tone: "pending" };
    case "RUNNING":
      return { label: "レビュー実行中", tone: "running" };
    case "SUCCEEDED":
      return { label: "完了", tone: "success" };
    case "FAILED":
      return { label: "失敗", tone: "error" };
    case "SKIPPED":
      return { label: "見送り", tone: "muted" };
    case "TIMEOUT":
      return { label: "タイムアウト", tone: "error" };
    // 新しいHEADが積まれて取り消された（古いHEADの結果はマージ判定に使わない）
    case "CANCELED":
      return { label: "古いコミット（取り消し）", tone: "muted" };
  }
}

/**
 * 手作業の代行実行（#1828）の状態の見せ方。
 *
 * **`succeeded`は「コマンドが終了コード0で終わった」まで**。ここだけは他の種別と違い、
 * ジョブの成否がやりたかったこと（手順の実行）の成否と一致する——起動ジョブのように
 * 「その先はProject Statusが持つ」という続きが無い。
 *
 * **押してから届くまで（`QUEUED`）を黙らない。** pull型なので最大でポーリング間隔
 * （既定30秒）は何も起きず、そこを黙っていると押せていないように見える（#1332と同じ）。
 */
function describeManualStepJobStatus(status: DispatchJobStatus): {
  label: string;
  tone: DispatchJobTone;
} {
  switch (status) {
    case "QUEUED":
      return { label: "DeskMiniへ送信しました", tone: "pending" };
    case "CLAIMED":
      return { label: "DeskMiniが受け取りました", tone: "pending" };
    case "RUNNING":
      return { label: "実行中", tone: "running" };
    case "SUCCEEDED":
      return { label: "実行しました", tone: "success" };
    case "FAILED":
      return { label: "失敗しました", tone: "error" };
    // pollerが実行しなかった場合（本文と照合できなかった・`gh`が使えない）。**何も実行して
    // いない**ので、失敗と同じ赤にはしない。理由は`message`に入る
    case "SKIPPED":
      return { label: "実行を見送りました", tone: "muted" };
    case "TIMEOUT":
      return { label: "DeskMiniへ届きませんでした", tone: "error" };
    case "CANCELED":
      return { label: "取り消し済み", tone: "muted" };
  }
}

function describeSessionControlJobStatus(
  status: DispatchJobStatus,
  kind: DispatchJobKind,
): { label: string; tone: DispatchJobTone } {
  const label = isSessionControlJobKind(kind)
    ? SESSION_CONTROL_LABELS[kind]
    : SESSION_CONTROL_LABELS.INTERRUPT;
  switch (status) {
    case "QUEUED":
    case "CLAIMED":
    case "RUNNING":
      return { label: label.sending, tone: "pending" };
    case "SUCCEEDED":
      return { label: label.done, tone: "success" };
    case "FAILED":
      return { label: label.failed, tone: "error" };
    // 操作しようとしたセッションが既に無かった場合（poller側の`skipped`）。
    // **止めたかったものが止まっているので赤くしない**
    //
    // **追加指示（#1012）の`skipped`は意味が違う。** 3段階プロトコルの状態確認で
    // 「いま送ってはいけない」と判断した（承認プロンプト表示中・作業中・入力欄に打ちかけが
    // ある）ときで、セッションは動いている。理由はジョブの`message`に入るので、
    // ここでは「送らなかった」ことだけを言い、断定しない
    case "SKIPPED":
      return {
        label: kind === "INSTRUCTION" ? "送信を見送りました" : "セッションは既にありませんでした",
        tone: "muted",
      };
    case "TIMEOUT":
      return { label: "起動先へ届きませんでした", tone: "error" };
    case "CANCELED":
      return { label: "取り消し済み", tone: "muted" };
  }
}

/** 画面から取り消せる状態か（`running`は途中で止めると中途半端なworktreeが残るため不可） */
export function isCancelableDispatchJobStatus(status: DispatchJobStatus): boolean {
  return status === "QUEUED" || status === "CLAIMED";
}

/**
 * あるIssueについて画面に出すジョブを1件選ぶ（#1180）。
 *
 * 未完了のものを最優先し、無ければ直近に作られたものを返す。**終わったジョブも出す**のは、
 * 押した結果（起動した・失敗した）が消えると「押しても何も起きなかった」と区別が付かないため。
 * APIが返す範囲そのものが直近24時間に絞られている（`FINISHED_JOB_RETENTION_MS`）。
 */
export function findDispatchJobForIssue(
  jobs: readonly DispatchJobView[],
  repositoryFullName: string,
  issueNumber: number,
): DispatchJobView | null {
  // **起動ジョブに限る**（#1332）。呼び出し元は戻り値の未完了判定をそのまま
  // 「起動を塞ぐか」（`hasActiveJob`）に使うため、制御ジョブが混ざると停止を押した瞬間に
  // 起動が押せなくなる。制御ジョブは`findSessionControlJobForIssue`が返す
  return findJobForIssue(jobs, repositoryFullName, issueNumber, (job) => job.kind === "LAUNCH");
}

/**
 * あるIssueの、セッションが報告される起動ジョブ（`LAUNCH`・`MANUAL_STEP_SESSION`）を1件選ぶ（#6659）。
 *
 * 代表状態（「順番待ち」「起動中」）の表示専用。**起動ボタンの判定には使わない**——そちらは
 * `findDispatchJobForIssue`（`LAUNCH`のみ）のまま。
 */
export function findSessionReportedJobForIssue(
  jobs: readonly DispatchJobView[],
  repositoryFullName: string,
  issueNumber: number,
): DispatchJobView | null {
  return findJobForIssue(jobs, repositoryFullName, issueNumber, (job) =>
    isSessionReportedJobKind(job.kind),
  );
}

/**
 * あるIssueについて画面に出す制御ジョブ（#1332）を1件選ぶ。
 * 選び方は`findDispatchJobForIssue`と同じで、対象が制御ジョブ（`INTERRUPT`/`KILL`）になる。
 */
export function findSessionControlJobForIssue(
  jobs: readonly DispatchJobView[],
  repositoryFullName: string,
  issueNumber: number,
): DispatchJobView | null {
  return findJobForIssue(jobs, repositoryFullName, issueNumber, (job) =>
    isSessionControlJobKind(job.kind),
  );
}

/**
 * ある手順について画面に出す代行実行ジョブ（#1828）を1件選ぶ。
 *
 * **手順の行番号まで一致するものに限る。** 同じIssueの別の手順の結果を、いま開いている手順の
 * 結果として出すと、実行していないコマンドが成功したように見える。
 *
 * `manualStepLine`を持たない行（古いジョブ）はどの手順にも一致しない。
 */
export function findManualStepJobForStep(
  jobs: readonly DispatchJobView[],
  repositoryFullName: string,
  issueNumber: number,
  stepLine: number,
): DispatchJobView | null {
  return findJobForIssue(
    jobs,
    repositoryFullName,
    issueNumber,
    (job) => job.kind === "MANUAL_STEP" && job.manualStepLine === stepLine,
  );
}

/** そのIssueに未処理の代行実行があるか（`activeKey`はIssue単位なので、手順で分けない） */
export function findManualStepJobForIssue(
  jobs: readonly DispatchJobView[],
  repositoryFullName: string,
  issueNumber: number,
): DispatchJobView | null {
  return findJobForIssue(
    jobs,
    repositoryFullName,
    issueNumber,
    (job) => job.kind === "MANUAL_STEP",
  );
}

/**
 * ある代行実行を止めようとしている中断ジョブ（#1882）を1件選ぶ。
 *
 * **押した中断が届くまでにも最大1巡（既定30秒）かかる。** その間に画面へ何も出ないと、
 * 押せていないのか届いていないのかが分からず押し直すことになるため、未処理の中断ジョブを
 * 引けるようにしておく。
 */
export function findManualStepAbortJobForJob(
  jobs: readonly DispatchJobView[],
  targetJobId: string,
): DispatchJobView | null {
  return (
    jobs.find((job) => job.kind === "MANUAL_STEP_ABORT" && job.targetJobId === targetJobId) ?? null
  );
}

/**
 * 走っている代行実行を止められない理由（#1882）。**画面にそのまま出す前提**。
 *
 * `null`なら押せる。ここで返す理由は「押しても効かない」ことの説明であって、中断の操作
 * （自動実行を止めること）自体は常に行える——止められないのは**走っている1件**だけ。
 */
export type ManualStepAbortRejection = "host_unknown" | "host_offline" | "abort_unsupported";

export function describeManualStepAbortRejection(
  rejection: ManualStepAbortRejection,
  context: { hostName: string; timeoutMinutes: number },
): string {
  switch (rejection) {
    case "host_unknown":
      return `${context.hostName}が見つからないため、走っているコマンドは止められません（${context.timeoutMinutes}分で打ち切られます）。`;
    case "host_offline":
      return `${context.hostName}が応答していないため、走っているコマンドは止められません（${context.timeoutMinutes}分で打ち切られます）。`;
    case "abort_unsupported":
      // **「更新すれば止められる」ことまで書く。** 止められない理由がpollerの版であることが
      // 分かれば、次にやること（poller更新の手作業）へ繋がる
      return `${context.hostName}の常駐プログラムが中断に対応していないため、走っているコマンドは止められません（${context.timeoutMinutes}分で打ち切られます）。常駐プログラムを更新すると止められるようになります。`;
  }
}

export function resolveManualStepAbortRejection(
  host: Pick<DispatchHostView, "online" | "manualStepAbortCapable"> | null | undefined,
): ManualStepAbortRejection | null {
  if (!host) return "host_unknown";
  if (!host.online) return "host_offline";
  if (host.manualStepAbortCapable !== true) return "abort_unsupported";
  return null;
}

/**
 * あるIssueについて画面に出す計画レビュージョブ（#1855）を1件選ぶ。
 *
 * **起動ジョブとは別に返す**（`findDispatchJobForIssue`が`LAUNCH`に限っているのと同じ理由）。計画レビューは
 * 実装セッションが動いている最中に走るのが常態なので、混ぜると計画を出した瞬間に
 * そのIssueの実装の起動が押せなくなる。
 */
export function findPlanReviewJobForIssue(
  jobs: readonly DispatchJobView[],
  repositoryFullName: string,
  issueNumber: number,
): DispatchJobView | null {
  return findJobForIssue(
    jobs,
    repositoryFullName,
    issueNumber,
    (job) => job.kind === "PLAN_REVIEW",
  );
}

/**
 * 計画レビュー（G1）ジョブを「作成中」とみなす猶予（#3565）。`SUCCEEDED`は「レビューの
 * セッションが立った」時点を指し、指摘コメントの投稿はそこから実測3分26秒〜5分45秒かかる
 * （`scripts/wait-plan-review.sh`）。6分では余裕が薄く、超えると採否が決まる前に通知が鳴って
 * 後から自動反映で確認待ちが消えるため、10分へ延ばしてある（#3709）。
 */
const PLAN_REVIEW_CREATING_GRACE_MS = 600_000;

/**
 * 計画レビュー（G1）ジョブの起動待ち（`QUEUED`）を「作成中」と同じく扱う猶予（#3772）。
 * 計画レビューは実装セッションの本数上限の外で払い出すため、起動待ちは通常pollerの1巡（約40秒）で
 * 抜ける。積んだ直後から確認待ちへ出すと、毎回Push通知と一覧の出入りが起きる。一方、メモリ逼迫
 * （#2095）・再起動待ち（#2496）・計画レビューの本数埋まりの間は待ちに上限が無いので、
 * 「作成中は数分」という#3625の前提を超えたぶんは人の目へ戻す
 */
const PLAN_REVIEW_QUEUED_GRACE_MS = 600_000;

/**
 * 計画レビュー（G1）ジョブの段階（#3772）。
 *
 * - `queued`: 起動待ち（`QUEUED`）で、積んでから猶予内
 * - `queued_overdue`: 起動待ちのまま猶予を超えた（サブPCの空きを待っている）
 * - `creating`: 起動済みでレビューを書いている（`CLAIMED`/`RUNNING`、または成功から猶予内で採否が未決定）
 * - `null`: どれでもない（終わった・見送られた・ジョブが無い）
 *
 * `QUEUED`を`creating`に含めていた頃は、サブPCがセッション上限で取りに来ない間も
 * 「計画レビューを作成中」と出し続け、5時間超その表示のままになっていた
 */
export type PlanReviewJobPhase = "queued" | "queued_overdue" | "creating";

export function resolvePlanReviewJobPhase(
  job: Pick<DispatchJobView, "status" | "createdAt" | "finishedAt" | "planReviewDecidedAt"> | null,
  now: Date,
): PlanReviewJobPhase | null {
  if (job === null) return null;
  if (job.status === "QUEUED") {
    return now.getTime() - new Date(job.createdAt).getTime() < PLAN_REVIEW_QUEUED_GRACE_MS
      ? "queued"
      : "queued_overdue";
  }
  if (isActiveDispatchJobStatus(job.status)) return "creating";
  if (job.status !== "SUCCEEDED" || job.finishedAt === null) return null;
  if (job.planReviewDecidedAt) return null;
  return now.getTime() - new Date(job.finishedAt).getTime() < PLAN_REVIEW_CREATING_GRACE_MS
    ? "creating"
    : null;
}

/**
 * 計画レビュー（G1）ジョブを「作成中」とみなし、承認を人へ回さずに待つかどうか（#3565）。
 * 起動待ち（`QUEUED`）は猶予内だけ含める（#3772。`resolvePlanReviewJobPhase`）。
 *
 * **`SUCCEEDED`も対象に含める。** 除外すると、実際に指摘コメントを書いている時間
 * （`SUCCEEDED`後の数分間）をほとんど拾えず表示区間が数秒〜十数秒しかなくなる。
 * ただし無条件に含めると、ジョブが積めなかった等で**古い計画に対する`SUCCEEDED`ジョブ**が
 * 残ったままになった場合に表示が消えなくなるため、`finishedAt`からの経過時間で区切る。
 *
 * **指摘の採否が決まったら（`planReviewDecidedAt`）猶予内でも作成中にしない**（#3648。#3659では
 * 届いた時刻`reviewPostedAt`で外していた）。届いてからJevの判定と自動反映が終わるまでの数秒に
 * 通知が鳴らないよう、外す時点を「届いた」から「採否が決まった」へ後ろへ寄せた。Issue一覧・通知の
 * 保留・承認パネルは**すべてこの関数を読む**（判定を分けると、画面と通知で食い違う）。
 */
export function isPlanReviewJobCreating(
  job: Pick<DispatchJobView, "status" | "createdAt" | "finishedAt" | "planReviewDecidedAt"> | null,
  now: Date,
): boolean {
  const phase = resolvePlanReviewJobPhase(job, now);
  return phase === "queued" || phase === "creating";
}

/**
 * 計画レビュー待ちのために、確認待ち（橙）の表示を保留するかどうか（#4304）。
 * PC・モバイルの概要・進捗・バッジ・承認パネルがすべてこの1つを読む（画面ごとに判定が分かれると、
 * prop渡し忘れで「起動待ち」と「確認待ち」が同時に出る）。
 *
 * - 状態取得前（`isLoaded`がfalse）は、理由が計画の確認待ちに限り保留する。取得前を
 *   「レビュー待ちではない」と扱うと確認待ちが一瞬出てから消える
 * - 取得後は`isPlanReviewJobCreating`と同じ（起動待ち・作成中・採否判定中・自動反映中）。
 *   **指摘コメントの到着では外さない**（通知・一覧は採否が決まるまで保留しており、揃える）
 */
export function isPlanReviewAttentionHeld(params: {
  job: Pick<DispatchJobView, "status" | "createdAt" | "finishedAt" | "planReviewDecidedAt"> | null;
  now: Date;
  isLoaded: boolean;
  isPlanReason: boolean;
}): boolean {
  if (!params.isLoaded) return params.isPlanReason;
  return isPlanReviewJobCreating(params.job, params.now);
}

function findJobForIssue(
  jobs: readonly DispatchJobView[],
  repositoryFullName: string,
  issueNumber: number,
  matches: (job: DispatchJobView) => boolean,
): DispatchJobView | null {
  const mine = jobs.filter(
    (job) =>
      job.repositoryFullName === repositoryFullName &&
      job.issueNumber === issueNumber &&
      matches(job),
  );
  if (mine.length === 0) return null;

  const byNewest = [...mine].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return byNewest.find((job) => isActiveDispatchJobStatus(job.status)) ?? byNewest[0];
}

/**
 * 既定の実行先を決める（#1262）。**サブPCが既定で、GitHub Actionsはフォールバック。**
 *
 * 選べないホスト（応答していない・そのリポジトリを実行できない・未完了ジョブがある・
 * 既にセッションが動いている）は飛ばし、
 * 1つも無ければ`null`＝GitHub Actionsを返す。判定は`resolveDispatchTargetRejection`と同じものを
 * 使う。**ボタンの文言とダイアログの既定選択が別々に決まると、押す前に見えていた実行先と
 * 実際に起動する先がずれる。**
 */
export function resolveDefaultDispatchHost(params: {
  hosts: readonly DispatchHostView[];
  repositoryFullName: string;
  hasActiveJob: boolean;
  blockingSession: Pick<DispatchSessionView, "host" | "tmuxSessionName"> | null;
}): string | null {
  const { hosts, repositoryFullName, hasActiveJob, blockingSession } = params;
  return (
    hosts.find(
      (host) =>
        resolveDispatchTargetRejection({
          host,
          repositoryFullName,
          hasActiveJob,
          blockingSession,
        }) === null,
    )?.name ?? null
  );
}

/**
 * 手作業の代行実行（#1828）を行うホストを決める。
 *
 * **実行できるリポジトリ（`repositories`）は見ない。** 代行するのはホスト上のコマンドで、
 * worktreeを作るわけではないため、対象の手作業Issueがどのリポジトリのものかは関係がない
 * （実際、`~/apps/issue-deck`を更新する手作業は他リポジトリのIssueとしても起票されうる）。
 *
 * 対応しているホストが無ければ**先頭のホストを返す**。押せない理由（未対応・応答なし）を
 * 出すのに相手の名前が要るためで、`null`になるのは申告が1件も無いときだけ。
 */
export function resolveManualStepHost(
  hosts: readonly DispatchHostView[],
): DispatchHostView | null {
  const sorted = sortDispatchHostsByPriority(hosts);
  return sorted.find((host) => host.online && host.manualStepCapable === true) ?? sorted[0] ?? null;
}

/**
 * 同じ条件を満たすホストが複数あるときの並び順を**決定的**にする（#5568）。
 * 優先順（`priority`。小さい方が先。未申告は最後尾）→ホスト名。申告の到着順や`findMany`の
 * 返り順に左右されると、サブPCとMac miniの両方がオンラインのときに毎回違うホストで実行される。
 */
export function sortDispatchHostsByPriority<T extends { name: string; priority?: number | null }>(
  hosts: readonly T[],
): T[] {
  return [...hosts].sort(
    (a, b) =>
      (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * 取りに来られないまま失効した制御ジョブ（#1332）に残す理由。
 *
 * **時間が経った操作は届けない方が安全。** 何時間も後に`C-c`が着弾すると、そのとき
 * セッションでは別の作業が走っている。
 */
export function describeDispatchControlTimeout(): string {
  return "起動先が取りに来なかったため取り消しました（常駐プログラムが動いているか確認してください）。";
}

/** 起動が届かなかったジョブに残す理由（timeoutの内訳） */
export function describeDispatchTimeout(status: "CLAIMED" | "RUNNING"): string {
  return status === "CLAIMED"
    ? "起動先がジョブを取得したまま開始しませんでした（ホストが停止した可能性があります）。"
    : "起動処理からの応答が途絶えました。tmuxセッションが残っていないか確認してください。";
}

/**
 * 完了の報告だけが届かなかった起動ジョブに残す理由（#1620）。
 *
 * pollerは報告に失敗しても再送しない（`report_job`は数回試して諦める）ため、tmuxセッションは
 * 立っているのに`RUNNING`のまま残るジョブができる。それをそのままタイムアウトさせると、
 * **同じIssueが実行キューの「実行中」（セッション一覧）と「直近の失敗」に同時に出る。**
 */
export function describeDispatchReportLost(tmuxSessionName: string): string {
  return `起動先からの完了報告が届きませんでしたが、tmuxセッション ${tmuxSessionName} が動いているため起動できたものとして扱います。`;
}
