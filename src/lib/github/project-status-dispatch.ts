import { type ProgressStatusKey } from "@/lib/issue-progress";

/**
 * ローカル（VS Code等）のClaude Codeセッションで対応中であることを人間が明示するラベル（#919）。
 * 付いている間は`reusable-issue-dispatch.yml`が無人実行を起動しないため、こちらも起動しない。
 */
export const LOCAL_LABEL_NAME = "11.local";

/**
 * `11.local`を足したラベル名の配列を返す。**既に付いていれば`null`**（更新不要）。
 *
 * 画面からサブPCへ起動する経路が2つ（「サブPCで開始」ボタンと、スマホの「実装を開始」
 * ダイアログでの実行先選択・#1248）になったため、判定をここに1つだけ置く。
 */
export function labelNamesWithLocal(labels: readonly { name: string }[]): string[] | null {
  const names = labels.map((label) => label.name);
  if (names.includes(LOCAL_LABEL_NAME)) return null;
  return [...names, LOCAL_LABEL_NAME];
}

/**
 * そのIssueが**ローカル（サブPCまたは手元）で対応中か**（`11.local`が付いているか）。
 *
 * 起動の経路によらず、**画面から起動したときは積むより先にこのラベルを付ける**
 * （`start-local-session-button.tsx`の`ensureLocalLabel`・「実装を開始」ダイアログも同じ）。
 * サブPCのランチャー（`start-issue.sh`）も起動時に付けるため、**ジョブ・セッションの記録が
 * まだ画面へ届いていない間、実行が始まったことを知っている唯一の材料**になる（#1815）。
 */
export function isLocalSessionIssue(labels: readonly { name: string }[]): boolean {
  return labels.some((label) => label.name === LOCAL_LABEL_NAME);
}

/**
 * 起動によってのみ到達する段階かどうか。
 *
 * この段階にいるのにGitHub Actionsの実行が1つも紐づいていなければ「起動待ち」とみなせる。
 * `develop-pr`以降は起動ではなくPRのイベントで進むため、実行が無くても異常ではない。
 */
export function isDispatchedStatusKey(key: ProgressStatusKey): boolean {
  return key === "planning" || key === "implementation";
}

/** `reusable-issue-dispatch.yml`が投稿者マーカーから人間のログイン名を復元するためのマーカー */
export function posterMarker(login: string): string {
  return `<!-- issue-deck:posted-by:${login} -->`;
}
