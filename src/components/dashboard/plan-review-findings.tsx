"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight, Loader2, ScanSearch } from "lucide-react";

import { FlowActions } from "@/components/dashboard/check-flow/flow-actions";
import { MarkdownBody } from "@/components/dashboard/markdown-body";
import { MentionTextarea } from "@/components/dashboard/mention-textarea";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  buildPlanReviewDecisionRequestText,
  isPlanReviewDecisionRequestTooLong,
  type PlanReviewChoice,
  PLAN_REVIEW_REFLECT_REQUEST_TEXT,
  SESSION_PLAN_REVISION_MAX_ATTACHMENTS,
  SESSION_PLAN_REVISION_MAX_LENGTH,
} from "@/lib/dispatch/session-plan-request";
import { splitAttachments } from "@/lib/markdown-attachments";
import { isNoteOnlyApprove } from "@/lib/github/plan-review";
import type {
  ParsedPlanReview,
  PlanReviewDecision,
  PlanReviewFinding,
  PlanReviewRecommendationKind,
} from "@/lib/github/plan-review";
import { cn } from "@/lib/utils";

/**
 * 計画レビュー（G1・`<!-- supervisor:plan-review -->`）を、推奨と指摘ごとのカードに分けて出し、
 * 指摘ごとに「反映する／見送る」を選んで送らせる（#3554）。見出しには何回目のレビューかを出す（#3757）。
 *
 * **これまで画面に出ていたのは「計画レビューが届いています」の1行と、全部を任せる
 * 「レビューを反映して計画を出し直す」だけ**（#3521）で、何を指摘されたのかはコメント欄まで
 * 下りて読むしかなく、どれを取り込ませるかも選べなかった。
 *
 * **送る先は呼び出し側が決める。** ローカルセッションの計画は計画承認パネルの「修正」
 * （`decidePlan`の`revise`）、無人実行の計画は承認欄の「修正」と同じ`@claude`コメント
 * （`handleReject`）。ここは送る文を組み立てるだけで、どちらの経路かは知らない。
 *
 * **既定は全件「反映する」。** 従来の一括ボタンと同じ1タップで送れ、見送りたいものだけ切り替える。
 * **指摘に分けられなかったレビューは本文を1枚で出し、従来の一括の依頼文に戻す**
 * （書式は自由記述の慣習頼みなので、分けられないときに何も押せなくならないようにする）。
 */
export function PlanReviewFindings({
  review,
  reviewedAtLabel,
  round,
  kind,
  repositoryFullName,
  submitLabel,
  fallbackSubmitLabel,
  disabled = false,
  isSubmitting = false,
  remainingMs,
  deemphasizeSubmit = false,
  approveHint = DEFAULT_APPROVE_HINT,
  unavailable,
  additional: controlledAdditional,
  onAdditionalChange,
  extraText = "",
  onSubmit,
}: {
  /** 計画の要点に書いた指示（#6677）。送る本文の後ろへ足し、1回の「修正を送る」にまとめる */
  extraText?: string;
  review: ParsedPlanReview;
  /** レビューコメントの投稿日時の表示（`IssueComment.createdAtLabel`）。無ければ出さない */
  reviewedAtLabel?: string;
  /**
   * このIssueで何回目の計画レビューか（#3757）。無ければ回数を出さない。見出しの旧表記「G1」は
   * 関門の番号（gates.md）で回数ではなく、何度レビューしても変わらないため利用者を迷わせていた
   */
  round?: number;
  /** 初回レビューか解消確認か（#3765）。無ければ種別を出さない */
  kind?: "initial" | "resolve";
  repositoryFullName?: string;
  /** 指摘ごとの判断を送るボタンの文言（例: 「選んだ指摘で計画を出し直す」） */
  submitLabel: string;
  /** 指摘に分けられなかったときの一括ボタンの文言（例: 「レビューを反映して計画を出し直す」） */
  fallbackSubmitLabel: string;
  disabled?: boolean;
  isSubmitting?: boolean;
  /** 計画待ちの残り時間（ミリ秒）。判断が残っている間だけ「あと◯分」を出す。無ければ出さない */
  remainingMs?: number;
  /** 推奨が「このまま承認」のとき、出し直しのボタンを主ボタンにしない（#3670） */
  deemphasizeSubmit?: boolean;
  /** 「そのまま承認する」操作の場所と文言（例: 「承認して実装へ進む」を押す）。経路ごとに承認ボタンの位置が違うので呼び出し側が渡す */
  approveHint?: string;
  /** 承認・修正が届かない理由（セッション終了／計画待ちの期限切れ）。無ければ送れる状態 */
  unavailable?: PlanReviewUnavailable;
  /**
   * 「追加で修正したいこと」の下書き。親が持つと、カードの外の承認ボタンが未送信の文章に気付ける
   * （#3852。内部状態だけだと承認で黙って捨てられる）。両方渡さなければ従来どおりカード内で持つ
   */
  additional?: string;
  onAdditionalChange?: (value: string) => void;
  onSubmit: (text: string) => void | Promise<void>;
}) {
  // 番号ごとの判断。**無い番号は「反映する」**として扱う（既定を全件反映にするため）
  const [skipped, setSkipped] = useState<Record<number, boolean>>({});
  const [reasons, setReasons] = useState<Record<number, string>>({});
  const [isBodyOpen, setIsBodyOpen] = useState(false);
  // 判断ごとの選択（#3660）。**無い番号は未選択**で、全件選ぶまで送れない（指摘と違い既定を持たない）
  const [choices, setChoices] = useState<Record<number, string>>({});
  // 推奨の理由とレビュー要約は細かい文字で読まれないので、既定は閉じておく（#3754）
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  // 選択に加えて送る自由記述（#3829）。画像の貼り付けも使えるので、アップロード中は送らせない
  const [innerAdditional, setInnerAdditional] = useState("");
  const additional = controlledAdditional ?? innerAdditional;
  const setAdditional = onAdditionalChange ?? setInnerAdditional;
  const [isUploadingImage, setIsUploadingImage] = useState(false);

  const { findings, decisions } = review;
  const hasFindings = findings.length > 0 || decisions.length > 0;
  // 補足だけで承認が推奨のときは、反映・見送りを選ばせず読み物にする（#3850）
  const noteOnly = isNoteOnlyApprove(review);
  const undecidedCount = decisions.filter((decision) => choices[decision.number] === undefined).length;
  const skipCount = findings.filter((finding) => skipped[finding.number]).length;
  const applyCount = findings.length - skipCount;
  const { body: additionalBody, attachments: additionalAttachments } = splitAttachments(additional);
  const hasAdditional = additionalBody.trim() !== "";
  const tooManyAttachments = additionalAttachments.length > SESSION_PLAN_REVISION_MAX_ATTACHMENTS;

  const findingDecisions = findings.map((finding) => ({
    number: finding.number,
    title: finding.title,
    decision: skipped[finding.number] ? ("skip" as const) : ("apply" as const),
    reason: skipped[finding.number] ? reasons[finding.number] : undefined,
  }));
  const planChoices = decisions.map((decision): PlanReviewChoice => {
    const letter = choices[decision.number];
    const option = decision.options.find((item) => item.letter === letter);
    return option
      ? { number: decision.number, title: decision.title, letter: option.letter, label: option.label }
      : { number: decision.number, title: decision.title, letter: null };
  });
  // 項目への指示を足した長さで判定する（#6721）。超えたまま送るとサーバーが弾く。
  // 指摘に分けられないレビューは固定の依頼文に指示を足して送る
  const fallbackText = [PLAN_REVIEW_REFLECT_REQUEST_TEXT, extraText].filter(Boolean).join("\n\n");
  const tooLong = hasFindings
    ? isPlanReviewDecisionRequestTooLong(findingDecisions, planChoices, additional, extraText)
    : extraText !== "" && fallbackText.length > SESSION_PLAN_REVISION_MAX_LENGTH;
  const tooLongMessage = `項目への指示や追記を足すと${SESSION_PLAN_REVISION_MAX_LENGTH}文字を超えます。短くすると送れます。`;

  function submitDecisions() {
    void onSubmit(buildPlanReviewDecisionRequestText(findingDecisions, planChoices, additional, extraText));
  }

  // 指摘を全件見送って判断も無いなら、出し直させる材料が無い（従来どおり）
  // 追記があれば「全件見送り＋追加の修正」でも送れる（#3829）
  const canSubmit =
    undecidedCount === 0 &&
    !isUploadingImage &&
    !tooManyAttachments &&
    !tooLong &&
    (applyCount > 0 || decisions.length > 0 || hasAdditional || extraText !== "");
  const footerMessage =
    undecidedCount > 0
      ? `判断があと${undecidedCount}件残っています${remainingMs !== undefined ? `（計画待ちはあと${formatRemaining(remainingMs)}）` : ""}。`
      : applyCount === 0 && decisions.length === 0 && !hasAdditional
        ? "すべて見送る場合は、この計画のまま承認してください。"
        : `${decisions.length > 0 ? `判断 ${decisions.length}件、` : ""}反映 ${applyCount}件、見送り ${skipCount}件${skipCount > 0 ? "。見送る理由も一緒に送ります" : ""}${hasAdditional ? "、追加の修正あり" : ""}`;

  const hasDetail = Boolean(review.recommendation?.reason) || (hasFindings && Boolean(review.summary));
  const effectiveSubmitLabel = decisions.length > 0 ? submitLabel.replace("選んだ指摘", "選んだ内容") : submitLabel;
  const nextSteps = buildNextSteps({
    hasFindings,
    noFindings: review.noFindings,
    undecidedCount,
    decisionCount: decisions.length,
    applyCount,
    hasAdditional,
    approveRecommended: deemphasizeSubmit,
    submitLabel: effectiveSubmitLabel,
    fallbackSubmitLabel,
    approveHint,
  });

  return (
    <section className="overflow-hidden rounded-md border bg-card" aria-label="計画レビュー">
      <header className="flex flex-wrap items-center gap-2 border-b bg-blue-500/10 px-3 py-2">
        <h4 className="text-sm font-semibold text-blue-700 dark:text-blue-300">
          計画レビュー{round !== undefined && `（${round}回目）`}
        </h4>
        {kind !== undefined && (
          <span className="rounded-full bg-blue-500/15 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:text-blue-300">
            {kind === "resolve" ? "解消確認" : "初回レビュー"}
          </span>
        )}
        <span className="rounded-full bg-blue-500/15 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:text-blue-300">
          {hasFindings ? `指摘 ${findings.length}件` : review.noFindings ? "指摘なし" : "本文のみ"}
        </span>
        {decisions.length > 0 && (
          <span
            className={cn(
              "rounded-full px-2 py-0.5 text-[11px] font-medium",
              undecidedCount > 0
                ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
            )}
          >
            {undecidedCount > 0 ? `要判断 ${undecidedCount}件` : "判断 済"}
          </span>
        )}
        {reviewedAtLabel && (
          <span className="ml-auto text-[11px] text-muted-foreground">{reviewedAtLabel}</span>
        )}
      </header>

      <NextActionBand steps={nextSteps} unavailable={unavailable} />

      {review.recommendation && (
        <div className="flex flex-col gap-1 border-b px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
                RECOMMENDATION_TONE[review.recommendation.kind],
              )}
            >
              推奨: {recommendationLabel(review.recommendation.kind, review.recommendation.text)}
            </span>
            {hasDetail && (
              <button
                type="button"
                onClick={() => setIsDetailOpen((prev) => !prev)}
                className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                aria-expanded={isDetailOpen}
              >
                {isDetailOpen ? (
                  <ChevronDown aria-hidden className="size-3" />
                ) : (
                  <ChevronRight aria-hidden className="size-3" />
                )}
                推奨の理由とレビュー要約
              </button>
            )}
          </div>
          {isDetailOpen && review.recommendation.reason && (
            <span className="text-muted-foreground">{review.recommendation.reason}</span>
          )}
        </div>
      )}

      {hasFindings ? (
        <>
          {isDetailOpen && review.summary && (
            <div className="border-b px-3 py-2">
              <MarkdownBody
                content={review.summary}
                className="text-xs text-muted-foreground"
                repositoryFullName={repositoryFullName}
              />
            </div>
          )}
          {decisions.length > 0 && (
            <>
              <h5 className="border-y border-amber-500/50 bg-amber-500/10 px-3 py-1.5 text-[11px] font-bold tracking-wide text-amber-700 dark:text-amber-400">
                あなたの判断が必要（{decisions.length}件）
              </h5>
              <ol className="divide-y">
                {decisions.map((decision) => (
                  <DecisionItem
                    key={decision.number}
                    decision={decision}
                    choice={choices[decision.number]}
                    repositoryFullName={repositoryFullName}
                    onChoose={(letter) => setChoices((prev) => ({ ...prev, [decision.number]: letter }))}
                  />
                ))}
              </ol>
            </>
          )}
          {findings.length > 0 && decisions.length > 0 && (
            <h5 className="border-y bg-muted/60 px-3 py-1.5 text-[11px] font-bold tracking-wide text-muted-foreground">
              指摘（レビューが根拠付きで判断した点）
            </h5>
          )}
          <ol className="divide-y">
            {findings.map((finding) => (
              <FindingItem
                key={finding.number}
                finding={finding}
                readOnly={noteOnly}
                skipped={Boolean(skipped[finding.number])}
                reason={reasons[finding.number] ?? ""}
                repositoryFullName={repositoryFullName}
                onChangeSkipped={(value) =>
                  setSkipped((prev) => ({ ...prev, [finding.number]: value }))
                }
                onChangeReason={(value) =>
                  setReasons((prev) => ({ ...prev, [finding.number]: value }))
                }
              />
            ))}
          </ol>
          {!noteOnly && (
          <div className="flex flex-col gap-1.5 border-t border-emerald-600/40 bg-emerald-500/10 px-3 py-2">
            <label className="text-xs font-semibold text-emerald-700 dark:text-emerald-400" htmlFor="plan-review-additional">
              追加で修正したいこと（任意）
            </label>
            <MentionTextarea
              id="plan-review-additional"
              value={additional}
              onChange={setAdditional}
              onUploadingChange={setIsUploadingImage}
              repositoryFullName={repositoryFullName}
              maxLength={SESSION_PLAN_REVISION_MAX_LENGTH}
              rows={3}
              placeholder="上の選択に加えて直してほしいことがあれば書いてください。選んだ内容と一緒にClaudeへ渡ります。画像も貼り付けできます。"
            />
            {tooManyAttachments && (
              <p className="text-xs text-destructive">
                添付できる画像は{SESSION_PLAN_REVISION_MAX_ATTACHMENTS}枚までです。
              </p>
            )}
          </div>
          )}
          {!noteOnly && (
          <footer className="flex flex-col gap-2 border-t bg-muted/50 px-3 py-2 sm:flex-row sm:items-center">
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              {footerMessage}
            </p>
            {tooLong && <p className="text-xs text-destructive">{tooLongMessage}</p>}
            <FlowActions>
              <Button
                size="sm"
                variant={deemphasizeSubmit ? "outline" : "default"}
                className="h-11 md:h-8"
                disabled={disabled || isSubmitting || !canSubmit}
                onClick={submitDecisions}
              >
                {isSubmitting ? <Loader2 className="animate-spin" /> : <ScanSearch />}
                {effectiveSubmitLabel}
              </Button>
            </FlowActions>
          </footer>
          )}
        </>
      ) : (
        /* 指摘なし・分けられなかったときは本文を畳んで出す。**指摘なしなら送るボタンは出さない**
           （出し直させる材料が無い。承認は計画承認パネルの主ボタンで行う） */
        <>
          <div className="px-3 py-2">
            <button
              type="button"
              onClick={() => setIsBodyOpen((prev) => !prev)}
              className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
              aria-expanded={isBodyOpen}
            >
              {isBodyOpen ? (
                <ChevronDown aria-hidden className="size-3" />
              ) : (
                <ChevronRight aria-hidden className="size-3" />
              )}
              レビュー本文
            </button>
            {isBodyOpen && review.body !== "" && (
              <MarkdownBody
                content={review.body}
                className="mt-1 text-xs"
                repositoryFullName={repositoryFullName}
              />
            )}
          </div>
          {!review.noFindings && (
            <footer className="flex flex-col gap-2 border-t bg-muted/50 px-3 py-2 sm:flex-row sm:items-center">
              <p className="min-w-0 flex-1 text-xs text-muted-foreground">
                指摘ごとに分けられませんでした。取り込むかどうかの判断はセッションに任せます。
              </p>
              {tooLong && <p className="text-xs text-destructive">{tooLongMessage}</p>}
              <Button
                size="sm"
                variant={deemphasizeSubmit ? "outline" : "default"}
                disabled={disabled || isSubmitting || tooLong}
                onClick={() => void onSubmit(fallbackText)}
              >
                {isSubmitting ? <Loader2 className="animate-spin" /> : <ScanSearch />}
                {fallbackSubmitLabel}
              </Button>
            </footer>
          )}
        </>
      )}
    </section>
  );
}

/** 承認・修正が届かない理由。呼び出し側（セッション・残り時間を知っている側）が決めて渡す */
export type PlanReviewUnavailable = "session-gone" | "expired";

const DEFAULT_APPROVE_HINT = "そのまま進めるなら承認する";

export type NextStep = { text: string; done?: boolean };

/**
 * 人がこのカードで次に何をするかを、押すボタンの名前つきの短い手順にする（#3754）。
 * 細かい文字の本文を読まなくても、操作だけが分かるようにするためのもの。
 */
export function buildNextSteps(input: {
  hasFindings: boolean;
  noFindings: boolean;
  undecidedCount: number;
  decisionCount: number;
  applyCount: number;
  /** 追加で修正したいことが書かれている（#3829）。無ければ`false`として扱う */
  hasAdditional?: boolean;
  approveRecommended: boolean;
  submitLabel: string;
  fallbackSubmitLabel: string;
  approveHint: string;
}): NextStep[] {
  const push = { text: `「${input.submitLabel}」を押す` };
  if (!input.hasFindings) {
    if (input.noFindings) return [{ text: `指摘はありません。${input.approveHint}` }];
    return [
      { text: `指摘ごとに分けられませんでした。「${input.fallbackSubmitLabel}」を押すか、${input.approveHint}` },
    ];
  }
  if (input.undecidedCount > 0) {
    return [{ text: `下の判断${input.undecidedCount}件で選択肢を選ぶ` }, push];
  }
  if (input.approveRecommended) {
    return [{ text: `操作は承認だけです。${input.approveHint}` }];
  }
  if (input.decisionCount > 0) {
    return [{ text: `判断${input.decisionCount}件を選んだ`, done: true }, push];
  }
  if (input.applyCount === 0 && !input.hasAdditional) {
    return [{ text: `すべて見送る場合は、${input.approveHint}` }];
  }
  return [
    { text: "各指摘を「反映する」か「見送る」で選ぶ（初期は全件「反映する」）" },
    push,
  ];
}

function NextActionBand({ steps, unavailable }: { steps: NextStep[]; unavailable?: PlanReviewUnavailable }) {
  if (unavailable) {
    return (
      <div className="border-b border-amber-500/50 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-700 dark:text-amber-400">
        <p className="text-sm font-bold">いまはここから送れません</p>
        <p className="mt-0.5">
          {unavailable === "expired"
            ? "計画待ちの時間が切れました。端末かRemote Controlで答えてください。"
            : "セッションが終了しています。続きを頼むには「セッションを復旧」から起こし直してください。"}
        </p>
      </div>
    );
  }
  return (
    <div className="border-b border-amber-500/50 bg-amber-500/10 px-3 py-2.5" aria-label="あなたの操作">
      <p className="text-sm font-bold text-amber-700 dark:text-amber-400">あなたの操作が必要です</p>
      <ol className="mt-1.5 flex flex-col gap-1">
        {steps.map((step, index) => (
          <li key={index} className="flex items-baseline gap-2 text-xs text-foreground">
            <span
              aria-hidden
              className={cn(
                "inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold",
                step.done ? "bg-emerald-600 text-white" : "bg-amber-500 text-amber-950",
              )}
            >
              {step.done ? "✓" : steps.length === 1 ? "!" : index + 1}
            </span>
            <span className="min-w-0">{step.text}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** 残り時間の表示。1分未満は「1分未満」 */
function formatRemaining(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes <= 0) return "1分未満";
  if (minutes >= 60) return `${Math.floor(minutes / 60)}時間${minutes % 60 > 0 ? `${minutes % 60}分` : ""}`;
  return `${minutes}分`;
}

const RECOMMENDATION_TONE: Readonly<Record<PlanReviewRecommendationKind, string>> = {
  approve: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  revise: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  redo: "bg-red-500/15 text-red-700 dark:text-red-400",
  other: "bg-muted text-foreground",
};

/** 推奨のチップに出す語。定型句はそのまま、当たらなければ全文を出す（理由は隣に出さない） */
function recommendationLabel(kind: PlanReviewRecommendationKind, text: string): string {
  switch (kind) {
    case "approve":
      return "このまま承認してよい";
    case "revise":
      return "修正のうえ承認";
    case "redo":
      return "計画の作り直し";
    case "other":
      return text;
  }
}

function FindingItem({
  finding,
  readOnly = false,
  skipped,
  reason,
  repositoryFullName,
  onChangeSkipped,
  onChangeReason,
}: {
  finding: PlanReviewFinding;
  /** 反映・見送りの切り替えを出さない（補足だけのレビュー。#3850） */
  readOnly?: boolean;
  skipped: boolean;
  reason: string;
  repositoryFullName?: string;
  onChangeSkipped: (value: boolean) => void;
  onChangeReason: (value: string) => void;
}) {
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  const reasonId = `plan-review-skip-reason-${finding.number}`;
  // 3項目が1つも読めなかった指摘は、見出しの下の文章をそのまま本文として出す
  const hasFields = finding.problem !== null || finding.proposal !== null || finding.evidence !== null;
  const summaryText = buildFindingSummary(finding);
  // 根拠が無く、要約が短く全文と変わらないときは、開く意味が無いので詳細ボタンを出さない
  const hasDetail = finding.evidence !== null || summaryText.length > SUMMARY_SHORT_LIMIT || hasMarkdownStructure(finding);

  return (
    <li className="flex flex-col gap-1.5 px-3 py-2.5">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
        <p
          className={cn(
            "flex min-w-0 flex-1 gap-2 text-sm font-semibold",
            skipped && "text-muted-foreground line-through decoration-border",
          )}
        >
          <span className="shrink-0 font-mono text-xs font-normal tabular-nums text-muted-foreground no-underline">
            {finding.number}
          </span>
          <span className="min-w-0">{finding.title}</span>
          {finding.severity === "note" && (
            <span className="shrink-0 self-start rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground no-underline">
              実装時対応の補足
            </span>
          )}
        </p>
        {!readOnly && (
        <div
          role="group"
          aria-label={`指摘${finding.number}の扱い`}
          className="flex shrink-0 overflow-hidden rounded-md border"
        >
          <button
            type="button"
            aria-pressed={!skipped}
            onClick={() => onChangeSkipped(false)}
            className={cn(
              "h-11 flex-1 whitespace-nowrap px-3 text-xs md:h-7",
              !skipped ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-muted",
            )}
          >
            反映する
          </button>
          <button
            type="button"
            aria-pressed={skipped}
            onClick={() => onChangeSkipped(true)}
            className={cn(
              "h-11 flex-1 whitespace-nowrap border-l px-3 text-xs md:h-7",
              skipped ? "bg-muted font-semibold text-foreground" : "bg-background text-muted-foreground hover:bg-muted",
            )}
          >
            見送る
          </button>
        </div>
        )}
      </div>

      <div className="flex flex-col gap-1 pl-5 text-xs">
        {/* 閉じている間は、指摘と提案をつないだ要約だけを最大3行で出す。開くと従来の指摘・提案・根拠を出す */}
        {!isDetailOpen && summaryText !== "" && (
          <p className="line-clamp-3 text-muted-foreground" data-testid={`finding-summary-${finding.number}`}>
            {summaryText}
          </p>
        )}
        {isDetailOpen && (
          <>
            {finding.problem && <FindingField label="指摘" content={finding.problem} repositoryFullName={repositoryFullName} />}
            {finding.proposal && <FindingField label="提案" content={finding.proposal} repositoryFullName={repositoryFullName} />}
            {!hasFields && finding.rest && (
              <MarkdownBody content={finding.rest} className="text-xs" repositoryFullName={repositoryFullName} />
            )}
            {finding.evidence && (
              <FindingField
                label="根拠"
                content={finding.evidence}
                repositoryFullName={repositoryFullName}
              />
            )}
          </>
        )}
        {hasDetail && (
          <button
            type="button"
            onClick={() => setIsDetailOpen((prev) => !prev)}
            className="flex w-fit items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
            aria-expanded={isDetailOpen}
          >
            {isDetailOpen ? (
              <ChevronDown aria-hidden className="size-3" />
            ) : (
              <ChevronRight aria-hidden className="size-3" />
            )}
            {isDetailOpen ? "詳細を閉じる" : "詳細を開く"}
          </button>
        )}
        {skipped && (
          <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
            <label htmlFor={reasonId} className="shrink-0 text-[11px] text-muted-foreground">
              見送る理由（任意）
            </label>
            <Input
              id={reasonId}
              value={reason}
              maxLength={300}
              onChange={(event) => onChangeReason(event.target.value)}
              placeholder="例: 別のIssueでまとめて直す"
              className="h-9 text-xs md:h-7"
            />
          </div>
        )}
      </div>
    </li>
  );
}

/** これ以下の文字数なら3行に収まるとみなし、根拠も無ければ詳細ボタンを出さない */
const SUMMARY_SHORT_LIMIT = 80;

/** 指摘と提案（無ければ本文）をつないだ、Markdown記号を除いた1段落の要約文（#5579） */
export function buildFindingSummary(finding: PlanReviewFinding): string {
  const parts = finding.problem !== null || finding.proposal !== null
    ? [finding.problem, finding.proposal]
    : [finding.rest];
  return parts
    .filter((part): part is string => Boolean(part))
    .map(toPlainText)
    .filter((part) => part !== "")
    .join(" ");
}

function toPlainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/[`*_>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 箇条書き・コードブロック・複数段落は要約で崩れるので、開いて読めるようにする */
function hasMarkdownStructure(finding: PlanReviewFinding): boolean {
  return [finding.problem, finding.proposal, finding.rest].some((text) => text !== null && /\n|```/.test(text.trim()));
}

/**
 * 人が決める判断1件（#3660）。選択肢を押しボタンで並べ、レビューの推奨は印だけ付ける
 * （**初期は何も選ばれていない**。推奨を既定にすると、読まずに送れてしまう）。
 * 迷うときは「セッションに任せる」を選べる。
 */
function DecisionItem({
  decision,
  choice,
  repositoryFullName,
  onChoose,
}: {
  decision: PlanReviewDecision;
  choice: string | undefined;
  repositoryFullName?: string;
  onChoose: (letter: string) => void;
}) {
  return (
    <li className="flex flex-col gap-2 px-3 py-3" aria-label={`判断${decision.number}`}>
      <p className="flex gap-2 text-sm font-bold">
        <span className="mt-0.5 h-fit shrink-0 rounded bg-amber-500/15 px-1.5 font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-400">
          判断{decision.number}
        </span>
        <span className="min-w-0">{decision.title}</span>
      </p>
      {decision.question && (
        <MarkdownBody
          content={decision.question}
          className="text-xs text-muted-foreground"
          repositoryFullName={repositoryFullName}
        />
      )}
      <div
        role="group"
        aria-label={`判断${decision.number}の選択肢`}
        className="grid gap-2 sm:grid-cols-[repeat(auto-fit,minmax(13rem,1fr))]"
      >
        {decision.options.map((option) => {
          const selected = choice === option.letter;
          return (
            <button
              key={option.letter}
              type="button"
              aria-pressed={selected}
              onClick={() => onChoose(option.letter)}
              className={cn(
                "flex min-h-14 flex-col gap-0.5 rounded-md border-[1.5px] px-2.5 py-2 text-left text-xs md:min-h-11",
                selected
                  ? "border-primary bg-blue-500/10 ring-1 ring-primary"
                  : "bg-background hover:border-muted-foreground",
              )}
            >
              <span className="flex items-center gap-1.5 text-[13px] font-semibold">
                <span
                  aria-hidden
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-full border-[1.5px]",
                    selected ? "border-primary" : "border-muted-foreground",
                  )}
                >
                  {selected && <span className="size-2 rounded-full bg-primary" />}
                </span>
                <span className="min-w-0">
                  {option.letter}. {option.label}
                </span>
                {option.recommended && (
                  <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-400">
                    レビュー推奨
                  </span>
                )}
              </span>
              {option.description && (
                <span className="pl-[22px] text-muted-foreground">{option.description}</span>
              )}
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <button
          type="button"
          aria-pressed={choice === DELEGATE}
          onClick={() => onChoose(DELEGATE)}
          className={cn(
            "min-h-8 rounded-md border border-dashed px-2.5",
            choice === DELEGATE ? "border-solid border-primary bg-blue-500/10 text-foreground" : "hover:bg-muted",
          )}
        >
          セッションに任せる
        </button>
        <span>迷うときはこちら。セッションが決めて理由を添えます</span>
      </div>
    </li>
  );
}

/** 「セッションに任せる」の選択値。選択肢の記号（A〜Z）とは重ならない */
const DELEGATE = "_delegate";

function FindingField({
  label,
  content,
  repositoryFullName,
}: {
  label: string;
  content: string;
  repositoryFullName?: string;
}) {
  return (
    <div className="flex gap-2">
      <span className="shrink-0 font-semibold text-muted-foreground">{label}</span>
      <MarkdownBody content={content} className="min-w-0 flex-1 text-xs" repositoryFullName={repositoryFullName} />
    </div>
  );
}
