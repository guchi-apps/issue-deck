"use client";

import { ArrowDown, ArrowUp, CircleAlert } from "lucide-react";

import { focusCheckUserTarget } from "@/lib/check-user-focus";
import {
  CHECK_USER_REASON_TEXT,
  checkUserReason,
  checkUserReasonText,
} from "@/lib/github/approval-labels";
import type { CheckUserGuidance } from "@/lib/github/check-user-guidance";
import type { IssueLabel } from "@/types/issue";

const BADGE_CLASS =
  "inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 ring-1 ring-inset ring-amber-500 dark:text-amber-400";

/**
 * Issue詳細のタイトル欄に出す確認待ちのバッジ（#6021）。PCとスマホで共通。
 *
 * **Issue詳細の上部で「確認待ち」を言うのはここだけ。** 以前はここ（スマホのみ）に加えて
 * 状態の帯と進捗ステッパーの下にも同じ内容が出て、本文が下へ押し出されていた。
 *
 * 画面内に操作する場所がある（`guidance.action`が`scroll`）ときは、押すとそこへ移動する。
 * Claude Codeアプリへ誘導する場合は状態カードの案内パネルが出口を持つので、ここは表示だけ。
 * 表示するかどうか（`00.check-user`と計画レビュー作成中）は呼び出し側が決める。
 */
export function CheckUserBadge({
  labels,
  guidance,
  commandApprovalPending,
}: {
  labels: readonly IssueLabel[];
  guidance?: CheckUserGuidance | null;
  /** 案内が無い間もラベル由来の「質問への回答」を出さないための印（#6754） */
  commandApprovalPending?: boolean;
}) {
  const reason = checkUserReason(labels);
  const reasonText = guidance?.badgeText ?? checkUserReasonText(reason, commandApprovalPending);
  // 「マージ待ち」は一覧・全画面と同じ名前だけで言う（#6734）
  const text = reasonText === CHECK_USER_REASON_TEXT.merge ? reasonText : `確認待ち${reasonText ? `（${reasonText}）` : ""}`;
  const action = guidance?.action?.kind === "scroll" ? guidance.action : null;

  if (!action) {
    return (
      <span className={BADGE_CLASS}>
        <CircleAlert className="size-3" aria-hidden />
        {text}
      </span>
    );
  }

  const Arrow = action.direction === "up" ? ArrowUp : ArrowDown;
  return (
    // 見た目は小さいまま、疑似要素で押せる範囲を広げる
    <button
      type="button"
      title="操作する場所へ移動"
      onClick={() => focusCheckUserTarget(action.target)}
      className={`${BADGE_CLASS} relative cursor-pointer after:absolute after:-inset-x-1 after:-inset-y-2.5 hover:bg-amber-500/25 active:bg-amber-500/25`}
    >
      <CircleAlert className="size-3" aria-hidden />
      {text}
      <Arrow className="size-3" aria-hidden />
    </button>
  );
}
