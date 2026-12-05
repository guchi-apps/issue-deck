import type React from "react";
import {
  ATTENTION_TEXT,
  CheckChips,
  JourneyOwnerChip,
  NowBox,
  segmentClass,
  StepBar,
  TONE_CLASS,
  ToneIcon,
} from "@/components/dashboard/release-step-parts";
import { formatMonthDayTime } from "@/lib/format-date-time";
import { JOURNEY_STATE_TEXT, journeyAttentionOf, type JourneyState, type ReleaseJourney } from "@/lib/release-journey";
import { cn } from "@/lib/utils";

export { ATTENTION_TEXT, AttentionIcon, JourneyMoreActions, JourneyOwnerChip } from "@/components/dashboard/release-step-parts";

/**
 * 本番リリースの工程（#5076）。ブランチ画面（畳んだ行・次のリリース）・PR：本番リリース一覧・本番PR詳細で同じ部品を使う。
 * 色と形の約束と描画の部品は`release-step-parts.tsx`にあり、新方式の公開画面と共有する（#5867）。
 */
const OWNER_TEXT = { auto: "自動", user: "あなた" } as const;

/** 判断の区切りかどうかは工程で決まる */
function attentionOf(step: { key: ReleaseJourney["steps"][number]["key"]; state: JourneyState }) {
  return step.state === "user" ? journeyAttentionOf(step.key) : null;
}

function describe(journey: ReleaseJourney): string {
  const head = journey.headline ? `：${journey.headline.label}` : "";
  const owner =
    journey.owner === "none" ? "" : `（担当: ${OWNER_TEXT[journey.owner]}${journey.attention ? `・${ATTENTION_TEXT[journey.attention]}` : ""}）`;
  return `本番リリース${journey.candidateLabel ? ` ${journey.candidateLabel}` : ""} ${journey.done}/${journey.total}${head}${owner}`;
}

/** 区切りだけの棒。**幅は固定**にして、横の文言の長さで行ごとに長さが変わらないようにする（#4930の要件を引き継ぐ） */
function Segments({ journey, className }: { journey: ReleaseJourney; className?: string }) {
  return (
    <span
      className={cn("grid shrink-0 gap-[3px]", className)}
      style={{ gridTemplateColumns: `repeat(${journey.steps.length}, minmax(0, 1fr))` }}
      aria-hidden="true"
    >
      {journey.steps.map((step) => (
        <span key={step.key} className={cn("h-1.5 rounded-sm", segmentClass(step.state, attentionOf(step)))} title={`${step.label}: ${JOURNEY_STATE_TEXT[step.state]}`} />
      ))}
    </span>
  );
}

/** 畳んだ行・一覧の行に出す1行（候補名＋バー＋いまの工程＋担当＋件数＋並行する工程） */
export function ReleaseJourneyInline({ journey, showCandidate = true }: { journey: ReleaseJourney; showCandidate?: boolean }) {
  const { headline } = journey;
  return (
    <span
      role="img"
      aria-label={[describe(journey), ...journey.others].join("、")}
      title={headline?.title ?? undefined}
      className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs"
      data-testid="release-journey"
    >
      {showCandidate && journey.candidateLabel && (
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{journey.candidateLabel}</span>
      )}
      <Segments journey={journey} className="w-28 sm:w-[168px]" />
      {headline && (
        <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1", TONE_CLASS[headline.tone])}>
          <ToneIcon tone={headline.tone} attention={journey.attention} />
          <span className="truncate">{headline.label}</span>
        </span>
      )}
      {/* 自動担当のバッジは出さず、その幅を工程名に回す（#5197）。人の操作待ち（あなた）だけ残す */}
      {journey.owner !== "auto" && <JourneyOwnerChip owner={journey.owner} attention={journey.attention} />}
      <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
        {journey.done}/{journey.total}
      </span>
      {journey.others.length > 0 && <span className="min-w-0 shrink-[8] truncate text-[11px] text-muted-foreground">＋{journey.others.join("・")}</span>}
    </span>
  );
}

/** 区切りごとに工程名を添えたバーと、RC検証の内訳・作り直しの注記 */
export function ReleaseJourneySteps({ journey, hideChecks = false }: { journey: ReleaseJourney; /** RC検証の内訳を出さない（下に検証の項目がある本番PR詳細。#5290） */ hideChecks?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <StepBar
        steps={journey.steps.map((step) => ({ ...step, attention: attentionOf(step) }))}
        ariaLabel={`本番リリースの工程 ${journey.done}/${journey.total}`}
        testId="release-journey-steps"
      />
      {journey.checks && !hideChecks && <CheckChips heading="RC検証" checks={journey.checks} testId="release-journey-checks" />}
      {journey.predecessor && (
        <p className="border-l-2 pl-2 text-[11px] text-muted-foreground" data-testid="release-journey-predecessor">
          {journey.predecessor}
        </p>
      )}
    </div>
  );
}

/**
 * 「いま・担当・次」の枠。主操作は呼び出し側が1つだけ渡し、ほかは`more`（その他の操作）へ置く。
 * 取得に失敗して古い情報を出しているときは点線の枠と最終更新の行で示す
 */
export function ReleaseJourneyNow({
  journey,
  action,
  more,
  link,
  fetchedAt,
}: {
  journey: ReleaseJourney;
  action?: React.ReactNode;
  more?: React.ReactNode;
  link?: React.ReactNode;
  /** 画面が最後に取得できた時刻（ISO8601） */
  fetchedAt?: string | null;
}) {
  const { headline } = journey;
  return (
    <NowBox
      testId="release-journey-now"
      headline={headline}
      note={headline?.title}
      others={journey.others}
      owner={journey.owner}
      attention={journey.attention}
      next={journey.next}
      stale={journey.stale}
      actions={
        (action || more || link) && (
          <>
            {action}
            {link}
            {more}
          </>
        )
      }
      footer={
        (journey.updatedAt || fetchedAt || journey.stale) && (
          <p className={cn("text-[11px]", journey.stale ? "text-destructive" : "text-muted-foreground")} data-testid="release-journey-updated">
            {journey.stale
              ? `最新の状態を取得できません${fetchedAt ? `（${formatMonthDayTime(fetchedAt)} 時点の情報）` : ""}`
              : [journey.updatedAt && `記録の更新 ${formatMonthDayTime(journey.updatedAt)}`, fetchedAt && `${formatMonthDayTime(fetchedAt)} 時点`]
                  .filter(Boolean)
                  .join("・")}
          </p>
        )
      }
    />
  );
}
