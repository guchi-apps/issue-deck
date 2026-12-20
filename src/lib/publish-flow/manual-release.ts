/**
 * `deploy.yml`の無いアプリの「本番反映の確かめ方」（#6426）。画面・サーバーの両方から読むので依存を持たない。
 *
 * **ここに載っていないリポジトリで`deploy.yml`が無ければ、公開は止まる**（`decideDeployStep`）。
 * ファイルの消し忘れ・消失を完了扱いにしないため、対象は固定の一覧で持つ。
 *
 * - `user_confirm`: 実機へ手で入れるアプリ。mainへのマージ後に利用者へ確かめてもらう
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
      /** 利用者が実行するコマンド。画面はコピーできる形で出す */
      command: string;
      /** コマンドを実行する端末 */
      commandHost: string;
      /** 「確認した」の説明 */
      confirmDescription: string;
    }
  | { kind: "source_release" };

const NO_DEPLOY_RELEASES: Readonly<Record<string, NoDeployRelease>> = {
  "guchi-apps/kakitori": {
    kind: "user_confirm",
    question: "mainへマージしました。iPhoneに入れて、新しい版が動くことを確かめてください",
    instruction:
      "下のコマンドを実行すると、mainの版をビルドしてiPhoneへ入れます。キーボードを切り替えて話し、文字が入ることを確かめてから「確認した」を選んでください。",
    command: "cd ~/apps/kakitori && ios/scripts/install-on-iphone.sh",
    commandHost: "Mac mini",
    confirmDescription: "iPhoneに入れた新しい版が動くことを確かめました。developへ戻して公開を完了します",
  },
  "guchi-apps/pi0w": { kind: "source_release" },
};

export function getNoDeployRelease(repositoryFullName: string): NoDeployRelease | null {
  return NO_DEPLOY_RELEASES[repositoryFullName] ?? null;
}
