"use client";

import { useState, type ReactNode } from "react";

import type { MergeCheckItem, MergeCheckTone } from "@/lib/pull-request-merge-checks";
import { cn } from "@/lib/utils";

const TONE_TEXT: Record<MergeCheckTone, string> = {
  ok: "text-green-700 dark:text-green-400",
  warn: "text-amber-700 dark:text-amber-400",
  bad: "text-destructive",
  run: "text-blue-700 dark:text-blue-400",
  muted: "text-muted-foreground",
};

/**
 * PR詳細・PR一覧・ブランチ画面に出す、このPRのチェック（#4366・#4841）。
 *
 * 塗りのチップにはせず、既存の検証区分と同じ「記号＋文字」で出す。ラベルを上・状態を下に積み、1行に並べる。
 * iOSを足した4項目（PR詳細。#4882）は、スマホ幅（iPhone 15の393px）でも改行しないよう、狭い幅だけ文字を
 * 小さくして項目内の折り返しを止める。色に頼らず、記号と日本語の状態で読める。各項目は44px以上の
 * タップ領域で、押すと下に詳細（正式名称・状態・判定対象・理由・証跡）を開く。
 */
export function PullRequestMergeChecks({
  checks,
  onOpenPullRequest,
  pullRequestEvidenceLabel,
  ciDetail,
  openKey: controlledOpenKey,
  onOpenKeyChange,
  className,
}: {
  checks: readonly MergeCheckItem[];
  onOpenPullRequest: (() => void) | null;
  /** このPRの証跡の導線の文言を差し替える（詳細では「PR詳細を開く」が自画面を指してしまうため） */
  pullRequestEvidenceLabel?: string;
  /** 「CI」の詳細の下に足す内訳（#6537）。開いている間だけ描く */
  ciDetail?: ReactNode;
  /** 開いている項目を呼び出し側が持つとき（PR一覧の要約行から「CI」を開く。#6537） */
  openKey?: string | null;
  onOpenKeyChange?: (key: string | null) => void;
  className?: string;
}) {
  const [ownOpenKey, setOwnOpenKey] = useState<string | null>(null);
  const openKey = controlledOpenKey === undefined ? ownOpenKey : controlledOpenKey;
  const setOpenKey = onOpenKeyChange ?? setOwnOpenKey;
  const open = checks.find((check) => check.key === openKey) ?? null;

  // 4項目（iOSを足したPR詳細）は、393pxで1行に収まるよう狭い幅だけ文字を小さくする
  const compact = checks.length > 3;
  const textSize = compact ? "text-xs leading-4 sm:text-sm sm:leading-5" : "text-sm leading-5";

  const renderButton = (check: MergeCheckItem) => (
    <div key={check.key} className="min-w-0">
      <button
        type="button"
        aria-expanded={openKey === check.key}
        aria-label={`${check.fullName}: ${check.state}`}
        onClick={() => setOpenKey(openKey === check.key ? null : check.key)}
        className={cn(
          "flex min-h-11 w-full flex-col items-start justify-center rounded px-1 py-0.5 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none",
          openKey === check.key && "bg-muted",
        )}
      >
        <span className={cn(textSize, "text-muted-foreground", compact && "whitespace-nowrap")}>{check.shortLabel}</span>
        <span className={cn(textSize, "font-bold", compact && "whitespace-nowrap", TONE_TEXT[check.tone])}>
          <span aria-hidden="true">{check.mark}</span> {check.state}
        </span>
      </button>
    </div>
  );

  return (
    <div className={cn("px-3 pb-1.5", className)} data-testid="pull-request-checks">
      <div className={compact ? "grid grid-cols-4" : "grid grid-cols-3"}>{checks.map(renderButton)}</div>

      {open && (
        <div role="group" aria-label={`${open.fullName}の詳細`} className="mt-1 rounded border bg-muted/30 px-2.5 py-2 text-sm">
          <p className="font-semibold">{open.fullName}</p>
          <dl className="mt-1 grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-0.5">
            <dt className="text-muted-foreground">状態</dt>
            <dd className={cn("font-bold", TONE_TEXT[open.tone])}>
              <span aria-hidden="true">{open.mark}</span> {open.state}
            </dd>
            <dt className="text-muted-foreground">判定対象</dt>
            <dd className="break-words">{open.target}</dd>
            <dt className="text-muted-foreground">理由・指摘</dt>
            <dd className="break-words">{open.reason ?? "なし"}</dd>
          </dl>
          {open.key === "ci" && ciDetail && <div className="mt-2">{ciDetail}</div>}
          {open.evidence && onOpenPullRequest && (
            <p className="mt-1.5">
              <button
                type="button"
                onClick={onOpenPullRequest}
                className="min-h-8 text-primary underline-offset-2 hover:underline"
              >
                {pullRequestEvidenceLabel ?? open.evidence.label} ›
              </button>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
