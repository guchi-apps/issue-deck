"use client";

import { useState, type ReactNode } from "react";

import type { MergeCheckItem, MergeCheckTone } from "@/lib/pull-request-merge-checks";
import { releaseVersionFromRef } from "@/lib/pull-request-primary-state";
import { describeCandidateTarget, type ReleaseCandidate } from "@/lib/release-candidate-checks";
import { cn } from "@/lib/utils";

const TONE_TEXT: Record<MergeCheckTone, string> = {
  ok: "text-green-700 dark:text-green-400",
  warn: "text-amber-700 dark:text-amber-400",
  bad: "text-destructive",
  run: "text-blue-700 dark:text-blue-400",
  muted: "text-muted-foreground",
};

/**
 * PR詳細・PR一覧・ブランチ画面・本番マージ確認の一覧に出す6チェック（#4366。#4305の5項目の後継）。
 *
 * 塗りのチップにはせず、既存の検証区分と同じ「記号＋文字」で出す。ラベルを上・状態を下に積み、
 * 個別PR（`ownOnly`）は1行に並べる。iOSを足した4項目（PR詳細。#4882）は、スマホ幅（iPhone 15の393px）でも
 * 改行しないよう、狭い幅だけ文字を小さくして項目内の折り返しを止める。
 * スマホ幅は3項目ずつの2段（CI・コード・統合／全体・競合・iOS）、広い画面は横1行にする
 * （横スクロール・ホバーに頼らない）。色に頼らず、記号と日本語の状態で読める。各項目は44px以上の
 * タップ領域で、押すと下に詳細（正式名称・状態・判定対象・理由・証跡）を開く。
 * 共通結果（統合・全体・iOS）は、判定対象の候補PRとSHAを常に添える。複数の候補に含まれる変更は
 * 候補を選べる。
 */
export function PullRequestMergeChecks({
  checks,
  candidate,
  choices = [],
  onSelectCandidate,
  onOpenPullRequest,
  onOpenCandidate,
  grouped = false,
  ownOnly = false,
  showCandidateNote = false,
  pullRequestEvidenceLabel,
  ciDetail,
  openKey: controlledOpenKey,
  onOpenKeyChange,
  className,
}: {
  checks: readonly MergeCheckItem[];
  /** 共通結果の判定対象の候補。無ければ「リリース未作成」などの理由が各項目に出る */
  candidate: ReleaseCandidate | null;
  /** 対象にできる候補（2件以上のとき選択肢を出す） */
  choices?: readonly ReleaseCandidate[];
  onSelectCandidate?: (candidateNumber: number) => void;
  onOpenPullRequest: (() => void) | null;
  /** 共通結果の詳細（候補PRの詳細）を開く */
  onOpenCandidate: ((candidateNumber: number) => void) | null;
  /**
   * 「このPR（競合）」と「リリース候補（統合・全体・iOS）」の2グループに分けて出す（#4427）。
   * 一覧・通常PR詳細が使う。省略時は従来どおり6項目を1つの並びで出す（ブランチ画面・本番マージ確認）
   */
  grouped?: boolean;
  /** 「このPR」の項目だけを1つの並びで出す（#4841。個別PR向け。リリース候補のグループ・補足文は出さない） */
  ownOnly?: boolean;
  /** `grouped`のとき、候補が無い・読めない理由を共通説明として1回出す（詳細向け。一覧は見出しの印だけ） */
  showCandidateNote?: boolean;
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

  // 4項目の1行（PR詳細のCI・コード・競合・iOS、ブランチ画面のリリースPRの統合・全体・競合・iOS）。
  // 393pxで1行に収まるよう、狭い幅だけ文字を小さくする。ブランチ画面は「– リリース未作成」が最長で、
  // 収まらない幅では状態だけが項目内で折り返し、4項目は1行のまま保つ
  const ownRow = ownOnly && checks.length > 3;
  const releaseRow = !ownOnly && !grouped && checks.length === 4;
  const textSize = ownRow
    ? "text-xs leading-4 sm:text-sm sm:leading-5"
    : releaseRow
      ? "text-[10px] leading-3 sm:text-sm sm:leading-5"
      : grouped
        ? "text-xs leading-4 sm:text-sm sm:leading-5"
        : "text-sm leading-5";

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
        <span
          className={cn(
            textSize,
            "text-muted-foreground",
            (ownRow || grouped) && "whitespace-nowrap",
            !grouped && check.common && "font-bold text-foreground",
          )}
        >
          {grouped || releaseRow ? check.shortLabel.replace("〔共通〕", "") : check.shortLabel}
        </span>
        <span className={cn(textSize, "font-bold", (ownRow || grouped) && "whitespace-nowrap", TONE_TEXT[check.tone])}>
          <span aria-hidden="true">{check.mark}</span> {check.state}
        </span>
      </button>
    </div>
  );

  const own = checks.filter((check) => !check.common);
  const common = checks.filter((check) => check.common);
  const candidateLabel = candidate
    ? [releaseVersionFromRef(candidate.headRef), `#${candidate.number}`].filter(Boolean).join(" ")
    : null;
  const candidateNote = common[0]?.reason ?? null;

  return (
    <div className={cn("px-3 pb-1.5", className)} data-testid="pull-request-checks">
      {ownOnly ? (
        <div className={ownRow ? "grid grid-cols-4" : "grid grid-cols-3"}>{own.map(renderButton)}</div>
      ) : grouped ? (
        // スマホ幅（sm未満）は見出しを省き、競合・統合・全体・iOSを4列1行に流し込む（#5374）
        <div className="grid grid-cols-4 gap-x-3 gap-y-1 sm:grid-cols-2">
          <section aria-label="このPRのチェック" className="contents min-w-0 sm:block">
            <h3 className="hidden px-1 text-sm leading-5 font-semibold text-muted-foreground sm:block">
              このPR<span className="font-normal">（競合）</span>
            </h3>
            <div className="contents sm:grid sm:grid-cols-3">{own.map(renderButton)}</div>
          </section>
          <section aria-label="リリース候補のチェック" className="contents min-w-0 sm:block">
            <h3 className="hidden px-1 text-sm leading-5 font-semibold text-muted-foreground sm:block">
              リリース候補
              <span className="font-normal">
                {candidateLabel ? `（${candidateLabel}）` : "（統合・全体・iOS）"}
              </span>
            </h3>
            <div className="contents sm:grid sm:grid-cols-3">{common.map(renderButton)}</div>
          </section>
        </div>
      ) : (
        <div className={releaseRow ? "grid grid-cols-4" : "grid grid-cols-3 xl:grid-cols-6"}>{checks.map(renderButton)}</div>
      )}

      {grouped && showCandidateNote && !candidate && candidateNote && (
        <p className="mt-0.5 px-1 text-xs leading-4 text-muted-foreground" data-testid="release-candidate-note">
          リリース候補: {candidateNote}。通常PRのマージ条件には影響しません。
        </p>
      )}

      {!grouped && candidate && (
        <p className="mt-0.5 px-1 text-xs leading-4 text-muted-foreground">
          共通結果の対象: {describeCandidateTarget(candidate)}
        </p>
      )}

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
            <dd className="break-words">
              {open.key === "all"
                ? `${open.reason ?? "なし"}（指摘本文は候補PRの全体レビューの詳細で確認します）`
                : (open.reason ?? "なし")}
            </dd>
          </dl>
          {open.key === "ci" && ciDetail && <div className="mt-2">{ciDetail}</div>}
          {open.common && choices.length > 1 && onSelectCandidate && (
            <p className="mt-1.5">
              <label className="flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground">対象の候補</span>
                <select
                  value={candidate?.number ?? ""}
                  onChange={(event) => onSelectCandidate(Number(event.target.value))}
                  className="min-h-8 max-w-full rounded border bg-background px-1.5"
                >
                  {choices.map((choice) => (
                    <option key={choice.number} value={choice.number}>
                      {`#${choice.number} ${choice.headRef}（${choice.headSha.slice(0, 7)}）`}
                    </option>
                  ))}
                </select>
              </label>
            </p>
          )}
          {open.evidence && (
            <p className="mt-1.5">
              {open.evidence.kind === "candidate"
                ? onOpenCandidate &&
                  open.candidateNumber !== null && (
                    <button
                      type="button"
                      onClick={() => onOpenCandidate(open.candidateNumber as number)}
                      className="min-h-8 text-primary underline-offset-2 hover:underline"
                    >
                      {open.evidence.label} ›
                    </button>
                  )
                : onOpenPullRequest && (
                    <button
                      type="button"
                      onClick={onOpenPullRequest}
                      className="min-h-8 text-primary underline-offset-2 hover:underline"
                    >
                      {pullRequestEvidenceLabel ?? open.evidence.label} ›
                    </button>
                  )}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
