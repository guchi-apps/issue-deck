/**
 * 自動修正が失敗したPRを、Issueのセッションへ引き継ぐときの固定の文言と純関数（#6691）。
 *
 * 流すのは固定の1行だけで、失敗した工程と出力の末尾はIssueコメントの側に置く
 * （`review-fix-session.ts`と同じ作り）。
 */

import { redactDiagnosticText } from "@/lib/release-review-diagnostic";

export const REPAIR_HANDOFF_SOURCES = ["codex-review-fix", "ci-fix", "review-fix"] as const;
export type RepairHandoffSource = (typeof REPAIR_HANDOFF_SOURCES)[number];

export const REPAIR_HANDOFF_SOURCE_LABEL: Record<RepairHandoffSource, string> = {
  "codex-review-fix": "DeskMiniのCodexレビュー修正",
  "ci-fix": "GitHub ActionsのCI修正",
  "review-fix": "GitHub Actionsのレビュー修正",
};

export function isRepairHandoffSource(value: unknown): value is RepairHandoffSource {
  return (REPAIR_HANDOFF_SOURCES as readonly unknown[]).includes(value);
}

/** 動いているセッションへ流す固定の1行。ジョブの目印（`DispatchJob.instruction`）も兼ねる */
export const REPAIR_HANDOFF_INSTRUCTION =
  "Issueに自動修正の失敗の引き継ぎコメントを追加しました。読んで、同じブランチ・同じPRで対応してください。";

/** 1つのPRで引き継ぐ上限（違うコミットの数）。超えたら人へ知らせる */
export const REPAIR_HANDOFF_MAX_PER_PULL_REQUEST = 2;

/** 見送られた（作業中など）指示を送り直す回数の上限（最初の1回を含む）と間隔 */
export const REPAIR_HANDOFF_MAX_ATTEMPTS = 4;
export const REPAIR_HANDOFF_RETRY_DELAY_MS = 5 * 60 * 1000;
/** 送り直しの回数を数える範囲。これより前のジョブは別の引き継ぎとして扱う */
export const REPAIR_HANDOFF_ATTEMPT_WINDOW_MS = 2 * 60 * 60 * 1000;

const OUTPUT_MAX_LINES = 40;
const OUTPUT_MAX_LENGTH = 3000;
const STEP_MAX_LENGTH = 100;

/**
 * 公開Issueへ載せる前に、秘密値らしい文字列・ホームのパス・接続先を伏せる。
 * 伏せすぎる側に倒す。
 */
export function redactRepairOutput(text: string): string {
  return (
    redactDiagnosticText(
      text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/[\u0000-\u0008\u000b-\u001f]/g, ""),
    )
      // 名前に機密語を含む「名前: 値」「名前=値」（JSON・YAML・ヘッダー）
      .replace(
        /([A-Za-z0-9_-]*(?:token|secret|passwor?d|passphrase|pwd|key|auth|cred|cookie|signature|dsn)[A-Za-z0-9_-]*["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"'&]{6,})/gi,
        "$1[除去]",
      )
      // 大文字・小文字・数字をすべて含む長い不透明な値
      .replace(/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{32,}/g, "[除去]")
      // ホームディレクトリ（ユーザー名が入る）
      .replace(/(?:\/home|\/Users)\/[^/\s"':]+/g, "~")
      .replace(/[A-Za-z]:\\Users\\[^\\\s"':]+/g, "~")
      .replace(/(?<![\w.-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![\w-])/g, "[メールアドレス]")
      .replace(/(?<![\w.-])[\w-]+(?:\.[\w-]+)*\.ts\.net(?![\w-])/g, "[ホスト名]")
      .replace(/(?<![\d.])(?!127\.0\.0\.1|0\.0\.0\.0)(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g, "[IPアドレス]")
  );
}

/** 出力の末尾を、伏せて長さを切った形にする。空ならnull */
export function buildRepairOutputExcerpt(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // 切る位置で値が欠けて伏せられなくならないよう、先に広めに取ってから伏せて切る
  const tail = raw.slice(-20_000).trimEnd().split("\n").slice(-OUTPUT_MAX_LINES).join("\n");
  const redacted = redactRepairOutput(tail).trim();
  if (!redacted) return null;
  return redacted.length > OUTPUT_MAX_LENGTH ? `…${redacted.slice(-OUTPUT_MAX_LENGTH)}` : redacted;
}

export function normalizeRepairStep(raw: unknown): string {
  if (typeof raw !== "string") return "不明";
  const line = redactRepairOutput(raw.replace(/[\r\n`<>]/g, " ")).trim();
  return line ? line.slice(0, STEP_MAX_LENGTH) : "不明";
}

/** 引き継ぎ済みの印。同じHEADは2回引き継がず、違うHEADの数で上限を数える */
export function repairHandoffMarker(pullRequestNumber: number, headSha: string): string {
  return `<!-- issue-deck-repair-handoff pr=${pullRequestNumber} sha=${headSha} -->`;
}

/** 引き継げないと知らせた印。同じHEADへは1回しか知らせない */
export function repairHandoffNoticeMarker(pullRequestNumber: number, headSha: string): string {
  return `<!-- issue-deck-repair-handoff-notice pr=${pullRequestNumber} sha=${headSha} -->`;
}

export function countHandedOffHeads(bodies: readonly string[], pullRequestNumber: number): Set<string> {
  const pattern = new RegExp(`<!-- issue-deck-repair-handoff pr=${pullRequestNumber} sha=([a-f0-9]+) -->`, "g");
  const heads = new Set<string>();
  for (const body of bodies) for (const match of body.matchAll(pattern)) heads.add(match[1]);
  return heads;
}

type CommentInput = {
  source: RepairHandoffSource;
  pullRequestNumber: number;
  headSha: string;
  step: string;
  output: string | null;
  runUrl: string | null;
};

/** 出力の中身が印やコードフェンスとして解釈されないようにする */
function fenced(output: string): string {
  const safe = output.replace(/<!--/g, "<! --");
  const longest = Math.max(2, ...[...safe.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${safe}\n${fence}`;
}

function describeFailure(input: CommentInput): string[] {
  const lines = [`- 失敗した工程: ${input.step}`];
  if (input.runUrl) lines.push(`- 実行ログ: ${input.runUrl}`);
  if (input.output) lines.push("", "出力の末尾:", "", fenced(input.output));
  return lines;
}

export function buildRepairHandoffComment(input: CommentInput): string {
  return [
    `**PR #${input.pullRequestNumber} の${REPAIR_HANDOFF_SOURCE_LABEL[input.source]}が失敗しました**（HEAD \`${input.headSha.slice(0, 7)}\`）。このIssueのセッションで、同じPRを直してください。`,
    "",
    ...describeFailure(input),
    "",
    "進め方:",
    "- 同じブランチで原因を直してpushしてください。新しいIssue・PRは作りません",
    "- 同じ直し方を繰り返さず、失敗の原因を確かめてから直してください",
    "- 仕様の選択や実機での確認が要る場合は、推測で直さずIssueで確認してください",
    "",
    repairHandoffMarker(input.pullRequestNumber, input.headSha),
  ].join("\n");
}

export function buildRepairHandoffNoticeComment(input: CommentInput & { reason: string }): string {
  return [
    `⚠️ PR #${input.pullRequestNumber} の${REPAIR_HANDOFF_SOURCE_LABEL[input.source]}の失敗を、Issueのセッションへ引き継げませんでした。`,
    "",
    "### 確認の背景",
    `- ここまで: ${REPAIR_HANDOFF_SOURCE_LABEL[input.source]}が失敗しました`,
    `- 確認の理由: ${input.reason}`,
    "- 押すと: PR詳細やIssue詳細から直し方を指示できます（自動では直りません）",
    "",
    ...describeFailure(input),
    "",
    repairHandoffNoticeMarker(input.pullRequestNumber, input.headSha),
  ].join("\n");
}
