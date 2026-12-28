import { ChevronDown, ChevronRight, ChevronUp, CircleHelp, Loader2, Stamp } from "lucide-react";
import type React from "react";
import { GithubReferenceLink } from "@/components/dashboard/github-reference-link";
import { formatMonthDayTime } from "@/lib/format-date-time";
import type { GithubReference } from "@/lib/github-reference";
import {
  JOURNEY_STATE_TEXT,
  type JourneyAttention,
  type JourneyOwner,
  type JourneyState,
  type JourneyTone,
} from "@/lib/release-step-state";
import { cn } from "@/lib/utils";

/**
 * リリースの工程を描く共通部品（#5076・#5867）。旧方式の本番リリース工程（`release-journey.tsx`）と
 * 新方式の公開画面が使う。**旧方式を片付けるときもこのファイルは残す。**
 *
 * 色と形の約束: 緑＝済み、紫＝自動で動いている、紫の点線＝自動で始まる、琥珀＝あなたの番、青緑の斜線＝修正中、
 * 赤＝直す必要がある、灰の斜線＋点線の枠＝取得不能（推測しない）、点線の枠＝対象外（分母から外す）。
 *
 * あなたの番は2つに描き分ける（#5099）。**琥珀の塗り＋はんこ＝承認**（進めてよいかを決める）、
 * **薄い琥珀＋破線の枠＋「？」＝判断**（検証で見つかった問題をどう扱うかを決める）。色が同じでも形・記号・文言で分かる。
 */
// 斜線・点線は工程の状態を塗り分ける模様（装飾のグラデーションではない）。実行中は点滅させず、
// ラベルの回転アイコンと文字で示す
const SEGMENT_CLASS: Record<JourneyState, string> = {
  done: "bg-green-600 dark:bg-green-500",
  running: "bg-purple-600 dark:bg-purple-500",
  waiting: "bg-[repeating-linear-gradient(90deg,#a855f7_0_3px,transparent_3px_6px)] opacity-70",
  user: "bg-amber-500",
  fixing: "bg-[repeating-linear-gradient(135deg,#0891b2_0_4px,rgba(8,145,178,0.35)_4px_8px)]",
  failed: "bg-destructive",
  unknown:
    "bg-[repeating-linear-gradient(135deg,var(--color-muted-foreground)_0_2px,transparent_2px_5px)] outline-1 -outline-offset-1 outline-dashed outline-muted-foreground/60",
  todo: "bg-muted-foreground/20",
  skipped: "outline-1 -outline-offset-1 outline-dashed outline-border",
};

export const TONE_CLASS: Record<JourneyTone, string> = {
  running: "font-semibold text-purple-700 dark:text-purple-300",
  waiting: "text-purple-700/80 dark:text-purple-300/80",
  user: "font-semibold text-amber-700 dark:text-amber-400",
  fixing: "font-semibold text-cyan-700 dark:text-cyan-300",
  failed: "font-semibold text-destructive",
  unknown: "text-muted-foreground",
};

const LABEL_CLASS: Record<JourneyState, string> = {
  ...TONE_CLASS,
  done: "text-foreground",
  todo: "text-muted-foreground",
  skipped: "text-muted-foreground/60",
};

const OWNER_TEXT: Record<Exclude<JourneyOwner, "none">, string> = { auto: "自動", user: "あなた" };

export const ATTENTION_TEXT: Record<JourneyAttention, string> = { approval: "承認", decision: "判断" };

/** 判断の区切りは薄い琥珀＋破線の枠。承認は`SEGMENT_CLASS.user`の塗り */
const DECISION_SEGMENT_CLASS = "bg-amber-500/25 outline-1 -outline-offset-1 outline-dashed outline-amber-500";

export function segmentClass(state: JourneyState, attention: JourneyAttention | null): string {
  return state === "user" && attention === "decision" ? DECISION_SEGMENT_CLASS : SEGMENT_CLASS[state];
}

/** 人の番の記号。承認＝はんこ、判断＝？ */
export function AttentionIcon({ attention, className }: { attention: JourneyAttention; className?: string }) {
  const Icon = attention === "approval" ? Stamp : CircleHelp;
  return <Icon className={cn("size-3 shrink-0", className)} aria-hidden="true" />;
}

export function ToneIcon({ tone, attention = "approval" }: { tone: JourneyState; attention?: JourneyAttention | null }) {
  if (tone === "user") return <AttentionIcon attention={attention ?? "approval"} />;
  if (tone === "running") return <Loader2 className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />;
  if (tone === "waiting") return <span className="size-3 shrink-0 rounded-full border-2 border-dotted border-current" aria-hidden="true" />;
  const mark: Partial<Record<JourneyState, string>> = { failed: "■", fixing: "✎", unknown: "?", done: "✓", skipped: "–" };
  return (
    <span aria-hidden="true" className="shrink-0 text-[10px] leading-none">
      {mark[tone] ?? "○"}
    </span>
  );
}

export function JourneyOwnerChip({ owner, attention = null }: { owner: JourneyOwner; attention?: JourneyAttention | null }) {
  if (owner === "none") return null;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-full border px-1.5 text-[10.5px] leading-4 whitespace-nowrap",
        owner === "auto"
          ? "border-purple-500/50 text-purple-700 dark:text-purple-300"
          : attention === "approval"
            ? "border-amber-500 bg-amber-500 font-semibold text-amber-950"
            : attention === "decision"
              ? "border-dashed border-amber-500 bg-amber-500/10 font-semibold text-amber-700 dark:text-amber-400"
              : "border-amber-500 bg-amber-500/10 font-semibold text-amber-700 dark:text-amber-400",
      )}
      data-testid="release-journey-owner"
      data-attention={attention ?? undefined}
    >
      {attention && <AttentionIcon attention={attention} className="size-2.5" />}
      担当: {OWNER_TEXT[owner]}
      {attention && `、${ATTENTION_TEXT[attention]}`}
    </span>
  );
}

export type StepBarItem = {
  key: string;
  label: string;
  state: JourneyState;
  /** 人の番（`user`）の内訳。それ以外はnull */
  attention: JourneyAttention | null;
  /** 工程名の下に出す文言。無ければ時刻 */
  status: string | null;
  /** 済んだ時刻（ISO8601）。分かるときだけ */
  at: string | null;
  title: string | null;
};

/** 区切りごとに工程名と時刻を添えたバー */
export function StepBar({ steps, ariaLabel, testId }: { steps: StepBarItem[]; ariaLabel: string; testId: string }) {
  return (
    <ol
      className="grid min-w-0 gap-[3px]"
      style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
      aria-label={ariaLabel}
      data-testid={testId}
    >
      {steps.map((step) => {
        const sub = step.status ?? (step.at ? formatMonthDayTime(step.at) : step.state === "skipped" ? "対象外" : null);
        return (
          <li
            key={step.key}
            className="flex min-w-0 flex-col gap-0.5"
            aria-label={`${step.label}: ${JOURNEY_STATE_TEXT[step.state]}${sub ? `（${sub}）` : ""}`}
            aria-current={step.state !== "done" && step.state !== "todo" && step.state !== "skipped" ? "step" : undefined}
            title={step.title ?? undefined}
          >
            <span className={cn("h-1.5 rounded-sm", segmentClass(step.state, step.attention))} aria-hidden="true" />
            <span className={cn("truncate text-[10.5px] leading-tight", LABEL_CLASS[step.state])} aria-hidden="true">
              {step.state === "done" && "✓ "}
              {step.state === "running" && <Loader2 className="mr-0.5 inline size-2.5 animate-spin motion-reduce:animate-none" />}
              {step.label}
            </span>
            {sub && (
              <span className="truncate text-[10px] leading-tight text-muted-foreground tabular-nums" aria-hidden="true">
                {sub}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

export type CheckChip = {
  key: string;
  label: string;
  state: JourneyState;
  status: string | null;
  title: string | null;
};

/** 並行して進む検証の内訳（旧方式の「RC検証」、新方式の「点検」） */
export function CheckChips({
  heading,
  checks,
  testId,
  openKey = null,
  onToggle,
}: {
  heading: string;
  checks: CheckChip[];
  testId: string;
  openKey?: string | null;
  /** 渡すとチップを押せる（内訳を開く。#6537）。旧方式の「RC検証」は渡さない */
  onToggle?: (key: string) => void;
}) {
  const Chip = onToggle ? "button" : "span";
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]" data-testid={testId}>
      <span className="text-muted-foreground">{heading}:</span>
      {checks.map((check) => (
        <Chip
          key={check.key}
          {...(onToggle
            ? { type: "button" as const, "aria-expanded": openKey === check.key, onClick: () => onToggle(check.key) }
            : {})}
          className={cn(
            "inline-flex min-w-0 items-center gap-1 rounded-full border bg-muted/40 px-2",
            LABEL_CLASS[check.state],
            check.state === "user" && "border-dashed border-amber-500 bg-amber-500/10",
            onToggle && "min-h-8 cursor-pointer hover:bg-muted",
            openKey === check.key && "border-2 border-primary bg-muted",
          )}
          title={check.title ?? undefined}
        >
          {/* 検証の内訳の人の番は要確認（判断）だけ */}
          <ToneIcon tone={check.state} attention="decision" />
          <span className="truncate">
            {check.state === "done" || check.state === "todo" || check.state === "skipped"
              ? `${check.label}${check.state === "skipped" ? " 対象外" : ""}`
              : (check.status ?? check.label)}
          </span>
          {onToggle &&
            (openKey === check.key ? (
              <ChevronUp className="size-3 shrink-0" aria-hidden />
            ) : (
              <ChevronDown className="size-3 shrink-0" aria-hidden />
            ))}
        </Chip>
      ))}
    </div>
  );
}

/** 「いま・担当・次」の枠。主操作は呼び出し側が1つだけ渡し、ほかは「その他の操作」へ置く */
export function NowBox({
  headline,
  note,
  noteRole,
  others = [],
  owner,
  attention,
  next,
  stale = false,
  actions,
  footer,
  link,
  testId,
}: {
  /** 指定すると「いま・担当・次」の部分を押してPRの詳細を重ねて開ける（#6261）。操作ボタンは含めない */
  link?: { href: string; reference: GithubReference; label: string };
  headline: { label: string; tone: JourneyTone } | null;
  /** 見出しの下の補足 */
  note?: string | null;
  noteRole?: "alert";
  others?: string[];
  owner: JourneyOwner;
  attention: JourneyAttention | null;
  next: string | null;
  /** 取得に失敗して古い情報を出している（点線の枠） */
  stale?: boolean;
  actions?: React.ReactNode;
  footer?: React.ReactNode;
  testId: string;
}) {
  const summary = (
    <dl className="grid min-w-0 grid-cols-[3.6em_minmax(0,1fr)] gap-x-2 gap-y-0.5">
      <dt className="text-muted-foreground">いま</dt>
      <dd className="min-w-0">
        {headline ? (
          <span className={cn("inline-flex min-w-0 items-start gap-1 break-words", TONE_CLASS[headline.tone])}>
            <span className="pt-[3px]">
              <ToneIcon tone={headline.tone} attention={attention} />
            </span>
            <span>{headline.label}</span>
          </span>
        ) : (
          <span className="text-muted-foreground">動いている工程はありません</span>
        )}
        {note && (
          <span role={noteRole} className="block whitespace-pre-wrap break-words text-muted-foreground">
            {note}
          </span>
        )}
        {others.length > 0 && <span className="block break-words text-muted-foreground">並行して: {others.join("、")}</span>}
      </dd>
      <dt className="text-muted-foreground">担当</dt>
      <dd>{owner === "none" ? <span className="text-muted-foreground">—</span> : <JourneyOwnerChip owner={owner} attention={attention} />}</dd>
      {next && (
        <>
          <dt className="text-muted-foreground">次</dt>
          <dd className="min-w-0 break-words">{next}</dd>
        </>
      )}
    </dl>
  );
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-md border-2 px-2.5 py-2 text-xs",
        stale ? "border-dashed border-muted-foreground/60" : "border-primary/50",
      )}
      data-testid={testId}
    >
      {link ? (
        <GithubReferenceLink
          href={link.href}
          reference={link.reference}
          overlay
          className="-mx-1 flex min-w-0 items-center gap-2 rounded px-1 hover:bg-muted/60"
        >
          <span className="sr-only">{link.label}</span>
          <div className="min-w-0 flex-1">{summary}</div>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </GithubReferenceLink>
      ) : (
        summary
      )}
      {actions && <div className="flex min-w-0 flex-wrap items-center gap-2">{actions}</div>}
      {footer}
    </div>
  );
}

/** 主操作以外を畳んで置く「その他の操作」。中身が無ければ出さない */
export function JourneyMoreActions({ children, count }: { children: React.ReactNode; count: number }) {
  if (count === 0) return null;
  return (
    <details className="min-w-0 text-xs" data-testid="release-journey-more">
      <summary className="cursor-pointer text-muted-foreground hover:text-foreground">その他の操作（{count}）</summary>
      <div className="mt-1.5 flex min-w-0 flex-col items-start gap-1.5">{children}</div>
    </details>
  );
}
