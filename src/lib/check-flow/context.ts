/**
 * 確認待ちの背景3項目（#6677）。AIは確認待ちにするときに次の形で書く（指示は`scripts/prompts/`）。
 *
 * ```
 * ### 確認の背景
 * - ここまで: …
 * - 確認の理由: …
 * - 押すと: …
 * ```
 *
 * 書かれていなければ画面はIssue本文と直近のコメントを代わりに出す。
 */

export type CheckContext = {
  done: string | null;
  why: string | null;
  effect: string | null;
};

const HEADING = /^\s*#{2,4}\s*確認の背景\s*$/;
const LINE = /^\s*[-*]\s*(?:\*\*)?(ここまで|確認の理由|押すと)(?:\*\*)?\s*[:：]\s*(.+?)\s*$/;
const FIELD: Record<string, keyof CheckContext> = {
  ここまで: "done",
  確認の理由: "why",
  押すと: "effect",
};

export function parseCheckContext(text: string | null | undefined): CheckContext | null {
  if (!text) return null;
  const lines = text.split("\n");
  const start = lines.findIndex((line) => HEADING.test(line));
  if (start < 0) return null;
  const context: CheckContext = { done: null, why: null, effect: null };
  for (const line of lines.slice(start + 1)) {
    if (/^\s*#{1,6}\s/.test(line)) break;
    const match = line.match(LINE);
    if (match) context[FIELD[match[1]]] = match[2];
  }
  return context.done || context.why || context.effect ? context : null;
}

/** 新しい順に渡した候補から、背景が書かれている最初のものを採る */
export function resolveCheckContext(
  texts: ReadonlyArray<string | null | undefined>,
): CheckContext | null {
  for (const text of texts) {
    const context = parseCheckContext(text);
    if (context) return context;
  }
  return null;
}

/** 本文・コメントを数行で見せるための抜粋。HTMLコメント（マーカー）と背景の枠は落とす */
export function excerpt(text: string, maxLength = 280): string {
  const plain = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/[`*_>]/g, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return plain.length > maxLength ? `${plain.slice(0, maxLength)}…` : plain;
}

/** 専用の枠が同じ内容を出すコメント（計画・計画レビュー）は、直近のコメントに使わない */
const SHOWN_ELSEWHERE = /<!--\s*(?:supervisor:plan-review|issue-deck:session-plan|issue-deck:plan-review)/;

export function pickFallbackComment(
  comments: ReadonlyArray<{ body: string }>,
): string | null {
  return comments.findLast((comment) => !SHOWN_ELSEWHERE.test(comment.body))?.body ?? null;
}
