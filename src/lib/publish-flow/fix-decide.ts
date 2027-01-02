/**
 * 新方式の公開フローの自動修正と質問（#5714）の判定。**IOを持たない純関数だけを置く。** 実行は`fix.ts`。
 *
 * 聞くのは親Issue #5712の表の場面だけで、それ以外は黙って直す・待つ。
 */
import type { CheckResult } from "@/lib/publish-flow/decide";
import type { RiskScope } from "@/lib/publish-flow/fix-risk";
import { PUBLISH_CHECK_LABELS, type PublishQuestionKind, type PublishQuestionOption } from "@/lib/publish-flow/types";

/** 指摘が同じでも、利用者に聞かずに直す回数 */
export const UNCONDITIONAL_FIX_ROUNDS = 2;
/** 指摘が前と違う間、利用者に聞かずに直し続ける回数の上限（#6705） */
export const MAX_AUTO_FIX_ROUNDS = 5;
/** 修正の指示に必ず足す、同じ種類の問題の洗い出し（#6705） */
export const SAME_KIND_INSTRUCTION =
  "指摘の箇所だけを直して終えず、同じ種類の問題がほかに無いかをGrepやReadで洗い出し、見つかったものもまとめて直してください（これも直す内容に含みます）。";
/** 同じ前提の修正が続けて失敗したときに足す（#6739）。summaryは次の回の「これまでの修正」に載る */
export const PREMISE_INSTRUCTION =
  "直す前に、これまでの修正が正しいと置いていた前提を1文で書き出し、それが成り立つかをReadやGrepで確かめてから直してください。書き出した前提と確かめた結果はsummaryに含めてください。";
/** 1つの公開で修正に使ってよい合計（USD） */
export const FIX_COST_LIMIT_USD = 30;
/** 修正ジョブ1回の上限（USD）。残りが少なければ残りまで */
export const FIX_JOB_BUDGET_USD = 10;
/** これより残りが少なければ、ジョブを起こしても直し切れないので上限到達とみなす */
const MIN_JOB_BUDGET_USD = 0.5;

export function nextFixBudget(spentUsd: number): number | null {
  const remaining = FIX_COST_LIMIT_USD - spentUsd;
  return remaining < MIN_JOB_BUDGET_USD ? null : Math.min(FIX_JOB_BUDGET_USD, remaining);
}

export type FixRecord = { status: string; userOrdered: boolean; costUsd: number | null; budgetUsd: number; mode?: string };

/** 実績が取れなかったジョブは、上限まで使ったものとして数える（上限が効かなくならないように） */
export function spentFixCost(fixes: readonly FixRecord[]): number {
  return fixes.reduce((sum, f) => sum + (f.costUsd ?? (f.status === "queued" ? 0 : f.budgetUsd)), 0);
}

/** 自動の往復として数える回数。質問を返しただけの実行と、利用者の回答で起こした修正は数えない */
export function autoFixRounds(fixes: readonly FixRecord[]): number {
  return fixes.filter((f) => !f.userOrdered && isFixAttempt(f)).length;
}

/** 指摘を直そうとして終わった修正（利用者の回答で起こしたものも含む） */
export function isFixAttempt(fix: { status: string; mode?: string }): boolean {
  return (fix.mode ?? "fix") === "fix" && ["applied", "no_change", "failed", "discarded"].includes(fix.status);
}

/**
 * 今回の指摘を、前の修正が対象にしたものと比べる。識別子が無い指摘や、識別子を残す前の修正があって
 * 比べられないときは`unknown`（聞く点は`repeated`と同じで、文面だけを分ける。#6727）
 */
export function compareWithPrevious(
  failed: readonly CheckResult[],
  previousTargets: readonly (readonly string[])[],
): "repeated" | "new" | "unknown" {
  const previous = new Set(previousTargets.flat());
  if (failed.some((r) => r.keys?.some((key) => previous.has(key)))) return "repeated";
  const comparable = previousTargets.length > 0 && previousTargets.every((keys) => keys.length > 0);
  return comparable && failed.every((r) => r.keys?.length) ? "new" : "unknown";
}

/** 直近の修正が取り込まれずに終わったか（指摘が残るのは当然で、「直しても残った」のではない） */
export function lastFixUnapplied(fixes: readonly { status: string; mode?: string }[]): boolean {
  const last = fixes.filter(isFixAttempt).at(-1);
  return last !== undefined && last.status !== "applied";
}

/** 「指摘を直して再レビュー」で利用者が起こす修正の指示の書き出し。回数の集計にも使う */
export const REVIEW_FIX_HEAD = "全体レビューの指摘を直してください。確認が足りないという指摘なら確認を実施し、不備なら修正してください。";
/** 「指摘を直して再レビュー」を出す回数の上限（直らない指摘で回り続けないように） */
export const MAX_REVIEW_FIX_ROUNDS = 2;

export function reviewFixRounds(fixes: readonly { instruction: string }[]): number {
  return fixes.filter((f) => (f.instruction ?? "").includes(REVIEW_FIX_HEAD)).length;
}

export type AfterChecks =
  | { kind: "pass" }
  | { kind: "wait" }
  | { kind: "stop"; reason: string }
  | { kind: "retry_review" }
  /**
   * `unverifiedOnly`は指摘0件で未確認範囲（確認不足）だけが理由のもの。`fixExhausted`は「指摘を直して再レビュー」を
   * 使い切ったもの（`fixable`が偽になる理由を区別する）
   */
  | { kind: "ask_review_failed"; reason: string; fixable: boolean; unverifiedOnly: boolean; fixExhausted: boolean }
  | { kind: "fix"; problems: string }
  | { kind: "ask_exhausted"; reason: string; cause: ExhaustedCause; canDefer: boolean };

/** 自動修正をやめて聞く理由。費用の上限／同じ指摘が残った／比べられないが解消していない／直近の修正を取り込めなかった／回数の上限 */
export type ExhaustedCause = "cost" | "repeated" | "unresolved" | "unapplied" | "rounds";

const CHECK_OUTPUT_START = "--- 実行ログの抜粋 ---";
const CHECK_OUTPUT_END = "--- 実行ログの抜粋ここまで ---";

function describeProblems(results: readonly CheckResult[]): string {
  return results
    .map((r) => {
      const head = `【${PUBLISH_CHECK_LABELS[r.kind]}】`;
      const message = r.message ?? "失敗しました";
      if (r.kind !== "integration") return `${head}${message}${r.detail ? `\n${r.detail}` : ""}`;
      // 統合ビルドの出力は公開の場へ載せないので、区切って持つ（`withoutCheckOutput`）。文面が無く出力で代えた場合も同じ
      const [first, ...rest] = message.split("\n");
      const output = [rest.join("\n"), r.detail ?? ""].filter(Boolean).join("\n");
      return `${head}${first}${output ? `\n${CHECK_OUTPUT_START}\n${output}\n${CHECK_OUTPUT_END}` : ""}`;
    })
    .join("\n");
}

/**
 * GitHubのIssue・PR本文へ書く前に、統合ビルドの実行ログを省く（#6321）。リポジトリは公開で、伏せ字は
 * 形の一致でしかないため、サブPCで取った出力は載せない。終わりの区切りが無ければ末尾まで省く。
 * ログ自身が区切りを含んでも漏れないよう、最後の区切りまでを1つと数える
 */
export function withoutCheckOutput(text: string): string {
  const start = text.indexOf(CHECK_OUTPUT_START);
  if (start < 0) return text;
  const end = text.lastIndexOf(CHECK_OUTPUT_END);
  const tail = end > start ? text.slice(end + CHECK_OUTPUT_END.length) : "";
  return `${text.slice(0, start)}（実行ログは公開のIssue・PRへ載せないため省きました）${tail}`;
}

/**
 * 点検の結果が出揃ってから、次の1手を決める。**全項目が終わるまで直し始めない**（1回の修正で
 * まとめて直すため）。
 */
export function decideAfterChecks(input: {
  results: readonly CheckResult[];
  /** 全体レビューが指摘ではなく実行の失敗で終わった */
  reviewError: boolean;
  /** このheadで全体レビューを自動でやり直し済み */
  reviewRetried: boolean;
  /** 全体レビューは最後まで走り、構造化された指摘は無いが理由文がある（確認不足など。再実行では直らない） */
  reviewFixable?: boolean;
  /** 「指摘を直して再レビュー」で直した回数 */
  reviewFixRounds?: number;
  autoRounds: number;
  spentUsd: number;
  /** 前の修正ごとの、対象にした指摘の識別子 */
  previousTargets?: readonly (readonly string[])[];
  lastFixUnapplied?: boolean;
}): AfterChecks {
  if (input.results.some((r) => r.state === "waiting")) return { kind: "wait" };
  const failed = input.results.filter((r) => r.state === "failed");
  if (failed.length === 0) return { kind: "pass" };

  // コンフリクトと公開前の前提は修正ジョブでは解けない
  const unfixable = failed.filter((r) => r.kind === "conflict" || r.kind === "prerequisites");
  if (unfixable.length > 0) return { kind: "stop", reason: describeProblems(unfixable) };

  const reviewErrored = input.reviewError && failed.some((r) => r.kind === "ai_review");
  if (reviewErrored) {
    if (!input.reviewRetried) return { kind: "retry_review" };
    if (failed.length === 1) {
      const unverifiedOnly = input.reviewFixable ?? false;
      const fixExhausted = (input.reviewFixRounds ?? 0) >= MAX_REVIEW_FIX_ROUNDS;
      return {
        kind: "ask_review_failed",
        reason: describeProblems(failed),
        fixable: unverifiedOnly && !fixExhausted,
        unverifiedOnly,
        fixExhausted,
      };
    }
  }

  const fixable = failed.filter((r) => !(reviewErrored && r.kind === "ai_review"));
  const problems = describeProblems(fixable);
  // CI・統合ビルドが失敗したままでは公開しないので、「後で直して公開」はレビュー指摘だけのときに出す
  const canDefer = fixable.every((r) => r.kind === "ai_review");
  const ask = (cause: ExhaustedCause): AfterChecks => ({ kind: "ask_exhausted", reason: problems, cause, canDefer });
  if (nextFixBudget(input.spentUsd) === null) return ask("cost");
  if (input.autoRounds >= UNCONDITIONAL_FIX_ROUNDS) {
    const compared = compareWithPrevious(fixable, input.previousTargets ?? []);
    if (compared !== "new") {
      if (input.lastFixUnapplied) return ask("unapplied");
      return ask(compared === "repeated" ? "repeated" : "unresolved");
    }
    if (input.autoRounds >= MAX_AUTO_FIX_ROUNDS) return ask("rounds");
  }
  return { kind: "fix", problems };
}

export type QuestionDraft = {
  kind: PublishQuestionKind;
  question: string;
  detail: string | null;
  options: PublishQuestionOption[];
  recommendation: string | null;
  reason: string | null;
  riskScopes?: RiskScope[];
};

const DROP: PublishQuestionOption = {
  key: "drop",
  label: "この変更を外して公開",
  description: "下の欄に外すPR番号（例: #12 #34）を入力します。外した変更はdevelopに残し、直すIssueを起票します",
};

const CANCEL: PublishQuestionOption = { key: "cancel", label: "中止", description: "公開をやめます。本番へは反映しません" };

export function exhaustedQuestion(input: {
  problems: string;
  cause: ExhaustedCause;
  canDefer: boolean;
  /** 自動で直した回数 */
  rounds?: number;
}): QuestionDraft {
  const overCost = input.cause === "cost";
  const rounds = input.rounds ?? UNCONDITIONAL_FIX_ROUNDS;
  const options: PublishQuestionOption[] = [];
  if (!overCost) {
    options.push({ key: "retry", label: "方針を指定して再挑戦", description: "下の欄の指示に沿ってもう一度直します" });
  }
  if (input.canDefer) {
    options.push({ key: "defer", label: "後で直して公開", description: "残る指摘をIssueにして、公開を続けます" });
  }
  options.push(DROP, CANCEL);
  const recommendation = input.canDefer && overCost ? "defer" : overCost ? "cancel" : "retry";
  return {
    kind: "exhausted",
    question: overCost
      ? `修正の費用が上限（$${FIX_COST_LIMIT_USD}）に達しました。どうしますか？`
      : input.cause === "repeated"
        ? `${rounds}回直しても同じ指摘が残っています。どうしますか？`
        : input.cause === "unresolved"
          ? `${rounds}回直しても解消していません。どうしますか？`
          : input.cause === "unapplied"
            ? "直前の修正を取り込めず、指摘が残っています。どうしますか？"
            : `自動修正の上限（${MAX_AUTO_FIX_ROUNDS}回）に達しました。どうしますか？`,
    detail: input.problems,
    options,
    recommendation,
    reason: overCost
      ? input.canDefer
        ? "残っているのは全体レビューの指摘だけで、CIと統合ビルドは通っています"
        : "CIか統合ビルドが失敗しているため、このままでは公開できません"
      : "方針を足すと解消できる可能性があります",
  };
}

/** 未確認範囲の理由文が、公開後にしか確かめられない確認だと書いているか（おすすめの切替だけに使い、合否には使わない） */
export function mentionsPostReleaseCheck(detail: string): boolean {
  return /公開後|リリース後|本番(反映|公開)後|配布後|デプロイ後/.test(detail);
}

/** 未確認範囲だけで止まったときに出す「公開後に確認して公開」（#6090・#6815）。回答はIssueを作らずチェックリストへ記録する */
const DEFER_UNVERIFIED: PublishQuestionOption = {
  key: "defer",
  label: "公開後に確認して公開",
  description: "確認できていない範囲をこのリリースのチェックリストに記録し、この候補に限り全体レビューを使わずに公開を続けます",
};

export function reviewFailedQuestion(
  detail: string,
  fixable = false,
  macLine: string | null = null,
  options: { unverifiedOnly?: boolean; fixExhausted?: boolean } = {},
): QuestionDraft {
  const unverifiedOnly = options.unverifiedOnly ?? false;
  // レビュー環境に無いもの（実機・本番の外部サービスなど）は、再実行しても直しても同じ理由で止まる（#6090）
  const preferDefer = unverifiedOnly && (mentionsPostReleaseCheck(detail) || (options.fixExhausted ?? false));
  const choices: PublishQuestionOption[] = [];
  if (preferDefer) choices.push(DEFER_UNVERIFIED);
  if (fixable) {
    choices.push({
      key: "fix_review",
      label: "指摘を直して再レビュー",
      description: "指摘の内容を修正セッションが確認・修正し、直したあとで全体レビューをやり直します。下の欄に補足を書けます",
    });
  }
  if (unverifiedOnly && !preferDefer) choices.push(DEFER_UNVERIFIED);
  choices.push(
    { key: "rerun", label: "もう一度実行", description: "全体レビューを再実行します" },
    { key: "skip_review", label: "レビューなしで公開", description: "CIと統合ビルドの結果だけで公開します" },
    CANCEL,
  );
  const [recommendation, reason] = preferDefer
    ? [
        "defer",
        "公開前の環境では確かめられない範囲で、再実行しても直しても同じ理由で止まるため。確認事項はIssueに残ります",
      ]
    : fixable
      ? ["fix_review", "指摘の中身があり、同じレビューを再実行しても同じ理由で失敗しやすいため"]
      : ["rerun", "一時的な失敗なら、再実行で通ります"];
  return {
    kind: "review_failed",
    question: "全体レビューが、やり直しても失敗しました。どうしますか？",
    detail: macLine ? `${detail}\n\n${macLine}` : detail,
    options: choices,
    recommendation,
    reason,
  };
}

export function riskyQuestion(input: {
  reasons: readonly string[];
  summary: string | null;
  riskScopes: RiskScope[];
}): QuestionDraft {
  return {
    kind: "risky",
    riskScopes: input.riskScopes,
    question: "修正が、確認の必要な箇所に触れています。この内容で直しますか？",
    detail: [`触れる箇所:`, ...input.reasons.map((r) => `- ${r}`), "", input.summary ?? ""].join("\n").trim(),
    options: [
      { key: "apply", label: "この内容で直す", description: "修正を取り込んで、点検し直します" },
      { key: "redo", label: "別の直し方を指定", description: "この修正は捨てて、下の欄の指示で直し直します" },
      DROP,
      CANCEL,
    ],
    recommendation: "apply",
    reason: "取り込んだ後にもう一度点検してから公開します",
  };
}

export function manualQuestion(tasks: readonly { issueNumber: number; title: string }[]): QuestionDraft {
  return {
    kind: "manual",
    question: "公開の前に確認する作業があります。AIが確かめて、完了すると公開を自動で続けます",
    detail: tasks.map((t) => `- #${t.issueNumber} ${t.title}`).join("\n"),
    options: [
      { key: "done", label: "完了した", description: "上のIssueが完了確認を経てcloseされていることを確かめて、続行します" },
      CANCEL,
    ],
    recommendation: "done",
    reason: "人の操作が要るときだけ通知します。手順は各Issueに書いてあります",
  };
}

export type AgentQuestion = {
  question: string;
  reason: string | null;
  options: { label: string; description: string | null }[];
  /** おすすめの選択肢の添字 */
  recommended: number | null;
};

/** 修正セッションが返した「仕様の選び方」の質問 */
export function choiceQuestion(asked: AgentQuestion): QuestionDraft {
  const options = asked.options.slice(0, 4).map((o, i) => ({ key: `a${i + 1}`, label: o.label, description: o.description }));
  const recommended = asked.recommended !== null && options[asked.recommended] ? options[asked.recommended].key : null;
  return {
    kind: "choice",
    question: asked.question,
    detail: null,
    options: [...options, CANCEL],
    recommendation: recommended,
    reason: asked.reason,
  };
}

export type AnswerEffect =
  | { kind: "cancel" }
  | { kind: "waive_review"; defer: boolean }
  | { kind: "rerun_review" }
  | { kind: "apply_fix" }
  | { kind: "manual_done" }
  | { kind: "drop"; pullRequests: number[] }
  /**
   * デプロイ失敗から、修正だけの公開を作って出し直す（#5715）。`reported`は、デプロイは成功したが利用者が
   * 本番で動いていないと報告したもの（#6416。`text`が症状）
   */
  | { kind: "republish"; text: string | null; reported?: boolean }
  /** 照合の無いrepoで、利用者が本番の稼働を確かめた（#6416） */
  | { kind: "production_confirmed" }
  /** デプロイ失敗から、前の版へ戻す（#5715） */
  | { kind: "rollback" }
  /** 指示を足して直し直す（`discardFix`なら待たせている修正は捨てる） */
  | { kind: "fix"; instruction: string; discardFix: boolean };

/** 回答を、次に起こす操作へ読み替える。選択肢が無く自由記述だけの回答は、直し直しの指示 */
export function decideAnswerEffect(
  question: { kind: PublishQuestionKind; question: string; detail: string | null; options: PublishQuestionOption[] },
  answer: { choice: string | null; text: string | null },
): AnswerEffect | { kind: "invalid"; message: string } {
  const text = answer.text?.trim() || null;
  const option = answer.choice ? question.options.find((o) => o.key === answer.choice) : undefined;
  if (answer.choice && !option) return { kind: "invalid", message: "選べない選択肢です" };
  if (!option && !text) return { kind: "invalid", message: "選択肢を選ぶか、指示を入力してください" };

  const instruct = (head: string): AnswerEffect => ({
    kind: "fix",
    discardFix: question.kind === "risky",
    instruction: [head, question.detail ?? "", text ? `利用者の指示: ${text}` : "", SAME_KIND_INSTRUCTION].filter(Boolean).join("\n"),
  });

  // デプロイ失敗（#5715）。mainへマージ済みなので中止は無く、自由記述は直し方の指示として出し直しに添える
  if (question.kind === "deploy_failed") {
    if (option?.key === "rollback") return { kind: "rollback" };
    return { kind: "republish", text };
  }

  // 本番の稼働確認（#6416）。完了か、症状を添えた出し直しのどちらか。自由記述だけでは決めない
  if (question.kind === "verify_production") {
    if (option?.key === "confirmed") return { kind: "production_confirmed" };
    if (option?.key === "republish") {
      return text ? { kind: "republish", text, reported: true } : { kind: "invalid", message: "どう動いていないかを入力してください" };
    }
    return { kind: "invalid", message: "選択肢を選んでください" };
  }

  switch (option?.key) {
    case "cancel":
      return { kind: "cancel" };
    case "defer":
      return { kind: "waive_review", defer: true };
    case "skip_review":
      return { kind: "waive_review", defer: false };
    case "rerun":
      return { kind: "rerun_review" };
    case "fix_review":
      return instruct(REVIEW_FIX_HEAD);
    case "apply":
      return { kind: "apply_fix" };
    case "done":
      return { kind: "manual_done" };
    case "drop": {
      const pullRequests = [...new Set([...(text ?? "").matchAll(/#?(\d+)/g)].map((m) => Number(m[1])))];
      return pullRequests.length > 0 ? { kind: "drop", pullRequests } : { kind: "invalid", message: "外すPR番号を入力してください" };
    }
    case "retry":
    case "redo":
      return text ? instruct("次の失敗を直してください。") : { kind: "invalid", message: "どう直すかを入力してください" };
    case undefined:
      return instruct("利用者の指示に沿って直してください。");
    default:
      return instruct(`質問「${question.question}」への回答は「${option!.label}」です。この方針で実装してください。`);
  }
}
