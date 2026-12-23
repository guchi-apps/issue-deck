"use client";

import type { ReactNode } from "react";
import { ChevronRight, ExternalLink } from "lucide-react";

import { PullRequestMergeChecks } from "@/components/dashboard/pull-request-merge-checks";
import { REVIEW_MARK, REVIEW_TONE } from "@/components/dashboard/review-verdict";
import { Skeleton } from "@/components/ui/skeleton";
import type { UsePullRequestChangesResult } from "@/hooks/use-pull-request-changes";
import type { ReviewVerdictKind } from "@/lib/github/release-verification";
import {
  buildMergeChecks,
  cellsFromReleaseChange,
  type PerPullRequestCell,
} from "@/lib/pull-request-merge-checks";
import type { ReleaseCheckCells } from "@/lib/release-candidate-checks";
import { pullRequestChangeIssueLabel, pullRequestChangeLabel } from "@/lib/pull-request-changes";
import { cn } from "@/lib/utils";
import type {
  PullRequestChange,
  PullRequestSummary,
  ReleaseChangePullRequest,
} from "@/types/pull-request";

/** 指摘の判定だけは、丸に加えて短い文言も出して優先して読めるようにする */
const FINDING_LABEL: Partial<Record<ReviewVerdictKind, string>> = {
  "changes-requested": "要修正",
  "needs-check": "要確認",
};

/**
 * 色だけに頼らず、支援技術でも読めるレビュー状態の丸。
 *
 * `reviewKind`がある行には常に出す。以前は指摘がある行だけに印を出していたため、
 * 問題なしとレビューされていない行を見分けられなかった（#3904）。
 */
function ReviewStatusDot({ kind, label }: { kind: ReviewVerdictKind; label: string }) {
  const tone: Record<ReviewVerdictKind, string> = {
    ok: "bg-green-600 dark:bg-green-400",
    "needs-check": "bg-amber-500 dark:bg-amber-400",
    "changes-requested": "bg-destructive",
    // 省略（低リスクでレビューを省いた）と記録なし（判定を取得できていない）は、色を変えず形で分ける。
    // どちらも危険信号ではないので灰色のまま（#2448）
    skipped: "border-2 border-muted-foreground bg-transparent",
    unknown: "border-2 border-dashed border-muted-foreground bg-transparent",
  };

  return (
    <span
      role="img"
      aria-label={`AIレビュー: ${label}`}
      className={cn("box-border size-3 shrink-0 rounded-full", tone[kind])}
    />
  );
}

/**
 * 一覧に出すのは実際に入る変更だけ。**バージョンバンプのPRは外す**（#3260）。
 *
 * リリースには前の版のバンプPR（`v1.0.12をリリースする`）が必ず含まれ、毎回同じ行が並んでいた。
 * 何が上がるかは上の「バージョン」（`PullRequestMergeVersion`）が示すので、行としては要らない。
 * PR件数にも数えない（数えると、見えている行数と件数がずれる）。
 */
function withoutVersionBumps(changes: PullRequestChange[]): PullRequestChange[] {
  return changes.filter((change) => change.kind !== "version-bump");
}

type PullRequestMergeChangesProps = {
  pullRequest: PullRequestSummary;
  /** 変更点の取得結果。取得は親（`PullRequestMergeProduction`）が1回だけ行い、「マージ前の確認」と共有する */
  state: UsePullRequestChangesResult;
  /** 変更（`change.id`）ごとのClaudeレビューの判定（#3904）。無い行には状態の丸を出さない */
  reviewKinds?: ReadonlyMap<string, ReviewVerdictKind>;
  /** 行を押したときにPR詳細を開く（#3592）。PR番号が取れない行は押せない */
  onOpenPullRequest?: (pullRequestNumber: number) => void;
  /**
   * 凍結リリースPRの一覧で6チェック（CI・コード・競合・全体・統合・iOS。#4366）を各行に出すための材料。
   * あれば旧来のコードレビューの丸とピルは出さない（コードのチェックが引き継ぐ）
   */
  mergeChecks?: {
    byNumber: ReadonlyMap<number, ReleaseChangePullRequest>;
    /** リリース候補のコンフリクト（全行共通。個別PRの過去の結果ではない） */
    conflict: PerPullRequestCell;
    /** 個別PRのCIに併記する、リリース候補のCI（別の判定） */
    releaseCiNote: string;
    release: ReleaseCheckCells;
    onOpenCandidate: () => void;
  };
};

function ChangeRow({
  change,
  reviewKind,
  onOpen,
  checks,
}: {
  change: PullRequestChange;
  reviewKind: ReviewVerdictKind | undefined;
  onOpen: (() => void) | null;
  checks: ReactNode;
}) {
  const label = pullRequestChangeLabel(change);
  const issueLabel = pullRequestChangeIssueLabel(change);
  const findingLabel = reviewKind ? FINDING_LABEL[reviewKind] : undefined;
  const reviewLabel = reviewKind
    ? reviewKind === "ok"
      ? "問題なし"
      : reviewKind === "needs-check"
        ? "要確認"
        : reviewKind === "changes-requested"
          ? "要修正"
          : reviewKind === "skipped"
            ? "実施なし"
            : "記録なし"
    : null;

  const body = (
    <>
      {label && (
        <span className="w-11 shrink-0 text-right font-mono text-[11px] leading-6 text-primary tabular-nums">
          {label}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-xs leading-6">{change.title}</span>
      {/* 対応Issue番号は主語ではなくなったが、Issueから探す読み方も残す。幅が足りない画面では畳む */}
      {issueLabel && (
        <span className="hidden shrink-0 font-mono text-[11px] leading-6 text-muted-foreground tabular-nums sm:inline">
          {issueLabel}
        </span>
      )}
      {!checks && reviewKind && reviewLabel && <ReviewStatusDot kind={reviewKind} label={reviewLabel} />}
      {!checks && reviewKind === "unknown" && (
        <span className="shrink-0 rounded-full bg-muted px-2 text-[10.5px] leading-5 font-bold whitespace-nowrap text-muted-foreground">
          <span aria-hidden="true">{REVIEW_MARK.unknown}</span> 未確認
        </span>
      )}
      {!checks && reviewKind && findingLabel && (
        <span
          className={cn(
            "shrink-0 rounded-full bg-muted px-2 text-[10.5px] leading-5 font-bold whitespace-nowrap",
            REVIEW_TONE[reviewKind],
          )}
        >
          <span aria-hidden="true">{REVIEW_MARK[reviewKind]}</span> {findingLabel}
        </span>
      )}
    </>
  );

  return (
    <li className="border-b last:border-b-0">
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
        >
          {body}
          <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      ) : (
        <div className="flex items-center gap-2 px-3 py-1.5">{body}</div>
      )}
      {checks}
    </li>
  );
}

/**
 * マージ確認ダイアログに出す「このリリースに含まれる変更」（#2080）。
 *
 * **mainへのPRでしか出さない**（呼び出し側の`isProductionMerge`で分岐する）。押した瞬間に
 * 本番デプロイが走るマージなのに、ダイアログにはPR番号とブランチ名しか出ておらず、何を本番へ
 * 出そうとしているのかがその場では分からなかった——確かめるにはGitHubのPRを開くしかなく、
 * スマホの通知から辿り着いた場面ではそこで判断が止まっていた。
 *
 * 並べるのは**developへ入ったPRとその対応Issue**（`toPullRequestChanges`）。PR本文の
 * 「## 対象issue」は使わない——あれはPRを作った時点の一覧で、PRが開いているあいだにdevelopへ
 * 入った変更が抜けるため、コミットから毎回組み立て直す。
 *
 * **取得できなくてもマージは止めない。** 変更点は判断材料であって、マージの前提条件ではない。
 * 取得中は骨組みだけを出し、失敗したときは理由とGitHubへの導線を出す。
 *
 * **行の主語はPull Request。判定は総合の見方を「マージ前の確認」のレビュー行へ集約し**（#3093。
 * `PullRequestMergePrecheck`）、この一覧の各行には状態を示す丸を付ける（#3904）。問題なしも緑で
 * 表示し、実施なし・記録なしは灰色にする。要修正・要確認だけは丸に加えて文言も残し、見落としを
 * 防ぐ。行を押すとPR詳細を開く（`onOpenPullRequest`）。
 */
export function PullRequestMergeChanges({
  pullRequest,
  state,
  reviewKinds,
  onOpenPullRequest,
  mergeChecks,
}: PullRequestMergeChangesProps) {
  const { changes: allChanges, commitCount, truncated, isLoading, error } = state;
  const changes = allChanges === null ? null : withoutVersionBumps(allChanges);

  return (
    <div className="overflow-hidden rounded-lg border">
      <div className="flex items-center gap-2 border-b bg-muted/50 px-3 py-2">
        <span className="text-xs font-semibold">このリリースに含まれる変更</span>
        {changes !== null && (
          <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
            <span className="mr-3">PR {changes.length}件</span>コミット{" "}
            {truncated ? `${commitCount}件以上` : `${commitCount}件`}
          </span>
        )}
      </div>

      {isLoading && (
        <div className="space-y-2 px-3 py-2.5">
          <Skeleton className="h-2.5 w-3/4" />
          <Skeleton className="h-2.5 w-3/5" />
          <Skeleton className="h-2.5 w-1/2" />
        </div>
      )}

      {error && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground">
          <span className="font-semibold text-foreground">変更点を取得できませんでした。</span>{" "}
          {error}
        </p>
      )}

      {changes !== null && changes.length === 0 && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground">
          このマージに含まれる変更はありません。
        </p>
      )}

      {changes !== null && changes.length > 0 && (
        <ul className={mergeChecks ? "max-h-[min(30rem,60vh)] overflow-y-auto" : "max-h-[min(13.5rem,40vh)] overflow-y-auto"}>
          {changes.map((change) => (
            <ChangeRow
              key={change.id}
              change={change}
              reviewKind={reviewKinds?.get(change.id)}
              checks={
                mergeChecks ? (
                  <PullRequestMergeChecks
                    checks={buildMergeChecks({
                      ...cellsFromReleaseChange(
                        change.pullRequestNumber !== null
                          ? (mergeChecks.byNumber.get(change.pullRequestNumber) ?? null)
                          : null,
                        mergeChecks.releaseCiNote,
                      ),
                      conflict: mergeChecks.conflict,
                      release: mergeChecks.release,
                    })}
                    candidate={mergeChecks.release.candidate}
                    onOpenPullRequest={
                      onOpenPullRequest && change.pullRequestNumber !== null
                        ? () => onOpenPullRequest(change.pullRequestNumber as number)
                        : null
                    }
                    onOpenCandidate={mergeChecks.onOpenCandidate}
                  />
                ) : null
              }
              onOpen={
                onOpenPullRequest && change.pullRequestNumber !== null
                  ? () => onOpenPullRequest(change.pullRequestNumber as number)
                  : null
              }
            />
          ))}
        </ul>
      )}

      <div className="flex items-center gap-2 border-t px-3 py-1.5 text-[11px] text-muted-foreground">
        {truncated ? (
          <span>コミットが多いため一部だけを出しています</span>
        ) : (
          <span>番号はPull Request</span>
        )}
        <a
          href={`${pullRequest.htmlUrl}/files`}
          target="_blank"
          rel="noopener noreferrer"
          className="ml-auto inline-flex shrink-0 items-center gap-1 text-foreground hover:underline"
        >
          GitHubで差分を見る
          <ExternalLink aria-hidden className="size-3" />
        </a>
      </div>
    </div>
  );
}
