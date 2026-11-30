/**
 * 前の版へ戻すデプロイ（新方式の公開の本番復旧。#5715）の実行を見分ける。**IOを持たない純関数だけを置く。**
 *
 * 戻すデプロイは`deploy.yml`を`main`で手動起動し、前の版のタグをチェックアウトして配る。実行の`head_sha`は
 * 起動時点のmainの先端（多くは今回のマージコミット）になるため、SHAだけでデプロイの実行を引く判定
 * （稼働版の確認・リリース完了・復旧系列・未リリース版の表示など）は、そのSHAの版が成功したと
 * 取り違える（#5748）。`deploy.yml`の`run-name`が`rollback <タグ> <依頼の識別子>`になるので、題で除く。
 */
export function isRollbackDeployRunTitle(title: string | null | undefined): boolean {
  return /^rollback v\S+ \S+$/.test(title ?? "");
}
