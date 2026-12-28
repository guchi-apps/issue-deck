import {
  ATTENTION_TEXT,
  JourneyOwnerChip,
  segmentClass,
  TONE_CLASS,
  ToneIcon,
} from "@/components/dashboard/release-step-parts";
import { JOURNEY_STATE_TEXT, type ReleaseJourney } from "@/lib/release-journey";
import { cn } from "@/lib/utils";

/**
 * 「公開する」を使わないリポジトリの本番リリースの工程（#5076）。ブランチ画面の畳んだ行と「次のリリース」で使う。
 * 色と形の約束と描画の部品は`release-step-parts.tsx`にあり、公開画面と共有する（#5867）。
 */
const OWNER_TEXT = { auto: "自動", user: "あなた" } as const;

function describe(journey: ReleaseJourney): string {
  const head = journey.headline ? `：${journey.headline.label}` : "";
  const owner =
    journey.owner === "none" ? "" : `（担当: ${OWNER_TEXT[journey.owner]}${journey.attention ? `、${ATTENTION_TEXT[journey.attention]}` : ""}）`;
  return `本番公開${journey.candidateLabel ? ` ${journey.candidateLabel}` : ""} ${journey.done}/${journey.total}${head}${owner}`;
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
        <span key={step.key} className={cn("h-1.5 rounded-sm", segmentClass(step.state, step.state === "user" ? "approval" : null))} title={`${step.label}: ${JOURNEY_STATE_TEXT[step.state]}`} />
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
      {journey.others.length > 0 && <span className="min-w-0 shrink-[8] truncate text-[11px] text-muted-foreground">＋{journey.others.join("、")}</span>}
    </span>
  );
}
