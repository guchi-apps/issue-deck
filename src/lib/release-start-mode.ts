/**
 * リリースの開始方式（#4604）。リポジトリごとに、通常の開始操作が新方式（候補を作成して検証）で動くか、
 * 旧方式で動くか、起動できないかを決める。
 *
 * **候補作成だけ有効にして公開できない状態にしない**ため、候補（`candidate_request`）と
 * 公開準備（`finalize_request`）の**両方**にcallerが対応しているときだけ新方式にする。
 * 判定の材料はdevelopにあるcallerの本文だけで、読めなければ`unknown`（起動しない）。
 */

import type { DevelopSyncStatus } from "@/lib/release-develop-sync";
import { parseFinalizeCallerSupport } from "@/lib/release-finalize";
import type { ProductionTargetKind } from "@/lib/release-production-verification";
import { parseRcCallerSupport, type RcBlockSummary } from "@/lib/release-rc";

export type ReleaseStartMode =
  /**
   * 候補作成・公開準備の両方に対応。通常の開始操作は候補を作る。`successorOf`は、証拠未設定で稼働確認が止まった
   * 既存候補（#4712）。開始するとその候補は後続の確認待ちへ移り、新しい候補の稼働確認で完了する
   */
  | {
      mode: "candidate";
      successorOf?: RcBlockSummary;
      /** 直近の候補の作成が失敗・期限切れだった理由（#5773） */
      lastCreationFailure?: string;
      /**
       * developの配布workflowの方式（#4713の判定）。照合が無いまま公開すると公開URLの照合か人の確認が要り、
       * 無ければ稼働確認で止まるので、開始前に知らせる（#4712）。読めなければnull、未取得なら省略
       */
      productionKind?: ProductionTargetKind | null;
    }
  /** どちらか（または両方）に未対応。caller・参照タグの更新が要る。通常開始は止まる（旧方式へ落とさない） */
  | { mode: "legacy"; reason: "caller_without_input" | "finalize_without_input"; label: string }
  /** 新方式の公開フロー（#5713）を使うリポジトリ。旧方式は起動しない */
  | { mode: "publish_flow"; label: string }
  /** callerを読めず判定できない。起動しない（旧方式を黙って起動しない） */
  | { mode: "unknown"; label: string }
  /** 新方式に対応しているが、新規開始を妨げる既存候補がある（#4628）。起動しない */
  | { mode: "blocked"; label: string; block: RcBlockSummary }
  /** 前回の公開がdevelopへ戻っていない、または戻っているか判定できない（#4641）。起動しない */
  | { mode: "develop_sync"; label: string; sync: DevelopSyncStatus };

export const START_MODE_LEGACY_LABEL =
  "新方式（候補の作成・検証）に未対応です。caller（.github/workflows/release-develop-to-main.yml）へ`candidate_request`・`finalize_request`のinputと受け渡しを足し、共有ワークフローの参照タグを最新へ更新してください。更新するまで通常開始は止まります（旧方式では起動しません）";

export function decideReleaseStartMode(callerText: string | null, errorStatus?: number | null, errorCause?: string): ReleaseStartMode {
  if (callerText === null) {
    const cause = errorStatus ? `（${errorCause ?? `GitHub APIが${errorStatus}を返しました`}）` : errorStatus === null ? "（GitHubへ接続できませんでした）" : "";
    return { mode: "unknown", label: `リリースworkflowのcallerを読めず、新方式に対応しているか判定できません${cause}` };
  }
  if (!parseRcCallerSupport(callerText).supported) {
    return { mode: "legacy", reason: "caller_without_input", label: START_MODE_LEGACY_LABEL };
  }
  if (!parseFinalizeCallerSupport(callerText).supported) {
    return {
      mode: "legacy",
      reason: "finalize_without_input",
      label: "候補の作成には対応していますが公開準備（finalize_request）に未対応のため、新方式を有効にしていません。callerへ`finalize_request`のinputと受け渡しを足し、参照タグを更新してください。更新するまで通常開始は止まります",
    };
  }
  return { mode: "candidate" };
}
