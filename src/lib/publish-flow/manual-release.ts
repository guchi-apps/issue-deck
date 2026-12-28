/**
 * `deploy.yml`の無いアプリの「本番反映の確かめ方」（#6426）。画面・サーバーの両方から読むので依存を持たない。
 *
 * **ここに載っていないリポジトリで`deploy.yml`が無ければ、公開は止まる**（`decideDeployStep`）。
 * ファイルの消し忘れ・消失を完了扱いにしないため、対象は固定の一覧で持つ。
 *
 * どのアプリも、`workflow`の成功と、版のタグのGitHub ReleaseがマージSHAを指して公開されていることを
 * 確かめて完了する。実機への配備・実機での確認は公開と別管理で、公開は待たない（#6447）
 */
export type NoDeployRelease = {
  /** mainのマージSHAで成功を見届けるworkflowのファイル名 */
  workflow: string;
  /** `workflow`が失敗したときの理由 */
  failedReason: string;
  /** 公開の完了の記録（出来事の1行） */
  doneMessage: string;
  /** 公開の完了の通知の本文 */
  pushBody: string;
};

const NO_DEPLOY_RELEASES: Readonly<Record<string, NoDeployRelease>> = {
  // mainへのpushでTestFlightへ配布し、配布できた版にだけReleaseを作る（guchi-apps/kakitori#98）
  "guchi-apps/kakitori": {
    workflow: "ios-testflight.yml",
    failedReason: "TestFlightへの配布が失敗しました",
    doneMessage: "TestFlightへの配布とReleaseの公開を確認し、mainをdevelopへ戻しました",
    pushBody: "TestFlightへの配布とReleaseの公開を確認しました",
  },
  "guchi-apps/pi0w": {
    workflow: "release-artifacts.yml",
    failedReason: "ソースのRelease公開が失敗しました",
    doneMessage: "ソースのReleaseの公開を確認し、mainをdevelopへ戻しました",
    pushBody: "ソースのReleaseを公開しました",
  },
  // mainへのpushでWindows用インストーラーをReleaseへ公開する。利用者のPCへ入るのはアプリ内の更新ボタンを
  // 押したときなので、公開はReleaseの掲載までを完了とする
  "guchi-apps/agent-toban": {
    workflow: "release-artifacts.yml",
    failedReason: "Windows用インストーラーの公開が失敗しました",
    doneMessage: "Windows用インストーラーのReleaseの公開を確認し、mainをdevelopへ戻しました",
    pushBody: "Windows用インストーラーを公開しました。アプリの「更新を確認」から更新できます",
  },
};

export function getNoDeployRelease(repositoryFullName: string): NoDeployRelease | null {
  return NO_DEPLOY_RELEASES[repositoryFullName] ?? null;
}
