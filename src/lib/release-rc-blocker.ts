import { isInternalHoldReason, isStallPause, type InternalResumeNeed, type InternalStopReason } from "@/lib/release-fix-internal";
import { isReleaseFixStoppable, normalizeFindingTitle, type ReleaseFixStatus } from "@/lib/release-fix-series";

/**
 * 新方式の候補が、修正系列のために公開承認へ進めないときの「止まっている理由1つ・いま押せる次の操作1つ・
 * ほかの解除方法」（#5864）。**純関数だけ**を置く。
 *
 * サーバーは候補に進行中の修正系列が1件でもあれば公開承認の契約を作らない（`decideAiReviewWaivable`の
 * `fixInProgress`）。画面はその理由をここで1つに決め、**返した操作は必ず画面がボタンまたはリンク先の
 * ボタンとして出す**（出せない操作は返さない）。
 */

export type RcBlockerSeries = {
  id: string;
  status: ReleaseFixStatus;
  active: boolean;
  issueNumber: number;
  fixPrNumber: number | null;
  stopReason: string | null;
  sourceKind: string;
  itemTitles: readonly string[];
  /** 内部確認の未解決の指摘の件数。確認を求めない系列は0 */
  openInternalFindings?: number;
  /** 内部確認の欄（再開ボタンのある場所）が画面に出るときの一時停止。無ければnull */
  pause: { kind: InternalStopReason; message: string; nextAction: string; autoResumable: boolean; resumeNeed: InternalResumeNeed } | null;
};

/** 内部確認の再開ボタンの名前。ボタン本体（修正パネル）と案内が同じ文言を使う */
export function resumeButtonLabel(pause: { autoResumable: boolean; resumeNeed: InternalResumeNeed }): string {
  return pause.autoResumable ? "再開する" : pause.resumeNeed === "budget" ? "予算を追加して再開" : "方針を入力して再開";
}

export const STOP_FIX_SERIES_LABEL = "この自動修正を止める";
export const ACCEPT_EXTRA_LABEL = "無関係な変更も含めて修正をリリースに反映";

export type RcBlockerActionKind =
  /** 内部確認の再開（下の内部確認の欄にあるボタンへ移動する） */
  | "resume_internal"
  /** 無関係な変更も含めて取り込む */
  | "accept_extra"
  /** 作成済みで未開始の修正を始める */
  | "start_fix"
  /** この修正系列を止める */
  | "stop_series"
  /** 内部確認の指摘を直さずに受け入れる（カード内に内部確認の欄を開く） */
  | "accept_internal"
  /** 指摘ごとの判断で受け入れる（下の全体レビュー欄へ移動する） */
  | "accept_findings"
  /** 自動で進むので、進捗を見るだけ */
  | "view_progress";

export type RcBlockerAction = { kind: RcBlockerActionKind; label: string; /** 押すとどうなるか */ effect: string };

export type RcBlocker = {
  /** 止まっている理由（1つ） */
  reason: string;
  /** 系列に記録された理由。無ければnull */
  detail: string | null;
  /** 人の操作が要るか。falseなら待てば進む */
  needsUser: boolean;
  primary: RcBlockerAction;
  /** ほかの解除方法 */
  others: RcBlockerAction[];
  seriesId: string;
  issueNumber: number;
  fixPrNumber: number | null;
};

const STOP_EFFECT = "この修正を候補へ取り込むのをやめ、自動対応を理由にした公開承認の保留を解きます。修正Issue・PRは残ります";

export function decideRcFixBlocker(input: {
  /** 候補の段階。公開承認の前（`review`）でだけ止まっている理由を出す */
  phase: string;
  /** この候補に関わる修正系列（新しい順） */
  series: readonly RcBlockerSeries[];
  /** 現在の全体レビューの指摘の題。指摘の判断を保存できない（結果が無い・読み取り専用）ならnull */
  currentFindingTitles: readonly string[] | null;
}): RcBlocker | null {
  if (input.phase !== "review") return null;
  // 画面の他の部分（内部確認の欄・工程）と同じく、最初の進行中の系列を対象にする
  const series = input.series.find((s) => s.active) ?? null;
  if (series === null || !isReleaseFixStoppable(series.status)) return null;

  const stop: RcBlockerAction = { kind: "stop_series", label: STOP_FIX_SERIES_LABEL, effect: STOP_EFFECT };
  const view: RcBlockerAction = { kind: "view_progress", label: "進捗を見る", effect: "修正が候補へ取り込まれると、次の操作が出ます" };
  // 系列の指摘がすべて現在の結果にあるときだけ、判断で受け入れて系列を止められる（巡回の`stopSeriesDecidedNonFix`）
  const titles = new Set((input.currentFindingTitles ?? []).map(normalizeFindingTitle));
  const acceptable =
    series.sourceKind === "review_finding" &&
    series.itemTitles.length > 0 &&
    series.itemTitles.every((t) => titles.has(normalizeFindingTitle(t)));
  const accept: RcBlockerAction[] = acceptable
    ? [
        {
          kind: "accept_findings",
          label: "指摘を受け入れる（判断を選ぶ）",
          effect: `この自動対応の指摘${series.itemTitles.length}件すべてで「公開後対応」「見送り」「不採用」を選ぶと、次の巡回で自動対応が止まります`,
        },
      ]
    : [];

  const openInternal = series.openInternalFindings ?? 0;
  // 内部確認の保留と、停滞（同じ指摘の再指摘・進捗なし）による一時停止は、未解決の指摘を受け入れても解ける（#5875）。
  // 予算・環境・判断による一時停止は受け入れでは解けない（`acceptInternalFinding`）ので、再開も要ると書く（#5886）
  const unpausedByAccept = series.pause === null || isStallPause(series.pause.kind);
  const acceptInternal: RcBlockerAction[] =
    openInternal > 0
      ? [
          {
            kind: "accept_internal",
            label: "内部確認の指摘を受け入れる",
            effect: unpausedByAccept
              ? `未解決の指摘${openInternal}件を、理由を付けて直さずに受け入れます。レビューとテストが同じ内容で完了していれば取り込みます`
              : `未解決の指摘${openInternal}件を、理由を付けて直さずに受け入れます。この一時停止は受け入れでは解けないため、取り込むには「${resumeButtonLabel(series.pause!)}」も必要です`,
          },
        ]
      : [];

  const base = {
    seriesId: series.id,
    issueNumber: series.issueNumber,
    fixPrNumber: series.fixPrNumber,
    detail: series.stopReason,
  };
  const issue = `修正Issue #${series.issueNumber}`;
  const suffix = "公開承認は、この自動修正が終わるか止まるまで出ません";

  if (series.pause) {
    return {
      ...base,
      detail: `${series.pause.message}。${series.pause.nextAction}`,
      reason: `修正の内部確認が一時停止しています（${issue}）。${suffix}`,
      needsUser: true,
      primary: { kind: "resume_internal", label: resumeButtonLabel(series.pause), effect: "内部確認を続けます。終わると修正を候補へ取り込みます" },
      others: [stop, ...acceptInternal, ...accept],
    };
  }
  if (series.status === "awaiting_decision" && isInternalHoldReason(series.stopReason)) {
    return {
      ...base,
      reason: `修正の内部確認が終わっていないため、修正を候補へ反映できずに保留しています（${issue}）。${suffix}`,
      needsUser: true,
      primary: stop,
      others: [...acceptInternal, ...accept],
    };
  }
  if (series.status === "awaiting_decision") {
    return {
      ...base,
      reason: `修正を候補へ反映してよいか、あなたの判断を待っています（${issue}）。${suffix}`,
      needsUser: true,
      primary: { kind: "accept_extra", label: ACCEPT_EXTRA_LABEL, effect: "示された変更も含めて、修正を候補へ反映して検証し直します" },
      others: [stop, ...accept],
    };
  }
  if (series.status === "issue_created") {
    return {
      ...base,
      reason: `修正Issueを作成しましたが、修正はまだ始まっていません（${issue}）。${suffix}`,
      needsUser: true,
      primary: { kind: "start_fix", label: "修正を開始", effect: "修正の実装を起動します" },
      others: [stop, ...accept],
    };
  }
  return {
    ...base,
    reason: `指摘の修正を進めています（${issue}）。${suffix}`,
    needsUser: false,
    primary: view,
    others: [stop, ...accept],
  };
}
