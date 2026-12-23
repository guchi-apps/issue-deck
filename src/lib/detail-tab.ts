/** PR詳細のタブ（#4427）。概要＝本文と補足、指摘＝CI・レビューの根拠、変更ファイル、活動＝コメント */
export const DETAIL_TABS = ["overview", "findings", "files", "activity"] as const;
export type DetailTab = (typeof DETAIL_TABS)[number];

/**
 * タブを持つURLクエリと、そのタブが属するPRを持つクエリの対（#6485）。
 * PRを開き直す・閉じるときは、前のPRのタブを引き継がないようタブ側を落とす。
 */
export const DETAIL_TAB_PARAMS = [
  ["pr", "prtab"],
  ["prmodal", "prmodaltab"],
] as const;
