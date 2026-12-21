/**
 * `deploy.yml`の無いアプリの「本番反映の確かめ方」（#6426）。画面・サーバーの両方から読むので依存を持たない。
 *
 * **ここに載っていないリポジトリで`deploy.yml`が無ければ、公開は止まる**（`decideDeployStep`）。
 * ファイルの消し忘れ・消失を完了扱いにしないため、対象は固定の一覧で持つ。
 *
 * - `user_confirm`: 実機で確かめるアプリ。mainへのマージ後に利用者へ確かめてもらう
 * - `source_release`: ソースをReleaseで配るアプリ。`release-artifacts.yml`の成功とReleaseの公開を
 *   確かめる（実機への配備は公開と別管理で、対象外）
 */
export type NoDeployRelease =
  | {
      kind: "user_confirm";
      /** 稼働確認の質問文 */
      question: string;
      /** 何をすれば確かめられるか */
      instruction: string;
      /** 「確認した」の説明 */
      confirmDescription: string;
    }
  | { kind: "source_release" };

const NO_DEPLOY_RELEASES: Readonly<Record<string, NoDeployRelease>> = {
  "guchi-apps/kakitori": {
    kind: "user_confirm",
    question: "mainへマージしました。iPhoneのTestFlightで公開した版にして、動くことを確かめてください",
    instruction: [
      "mainの版は、kakitoriのActions「iOS TestFlight」が内部テストグループへ自動で配信します。完了まで数分かかります。失敗した場合は配信されないので、実行結果を確認してください: https://github.com/guchi-apps/kakitori/actions/workflows/ios-testflight.yml",
      "iPhoneのTestFlightでkakitoriが公開した版になっていることを確かめてください（自動アップデート前なら「アップデート」を押します）。キーボードを切り替えて話し、文字が入ることを確かめてから「確認した」を選んでください。",
    ].join("\n"),
    confirmDescription: "TestFlightで公開した版が動くことを確かめました。developへ戻して公開を完了します",
  },
  "guchi-apps/pi0w": { kind: "source_release" },
};

export function getNoDeployRelease(repositoryFullName: string): NoDeployRelease | null {
  return NO_DEPLOY_RELEASES[repositoryFullName] ?? null;
}
