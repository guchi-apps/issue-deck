/**
 * Push通知の種類（#4159）。**種類の一覧と表示名の正はここだけ**で、送信側は宛先を引くとき
 * `notMutedWhere(kind)`を足し、設定画面は`PUSH_KINDS`を並べる。
 *
 * OFFは`PushMutedKind`の行で表す（行があればOFF）。既定は全ON。
 */

export const PUSH_KINDS = ["check-user", "release-merge", "release", "deploy-launch", "review-stalled", "token-expiry", "privacy", "shared-token"] as const;

export type PushKind = (typeof PUSH_KINDS)[number];

export const PUSH_KIND_LABELS: Record<PushKind, { title: string; description: string }> = {
  "check-user": {
    title: "確認待ち",
    description: "Issueに00.check-userが付いたとき",
  },
  "release-merge": {
    title: "本番マージ待ち",
    description: "develop→mainのリリースPRが人のマージ待ちで残っているとき・リリースの自動公開・自動対応が止まったとき",
  },
  release: {
    title: "リリース完了",
    description: "公開（本番反映）が完了したとき",
  },
  "deploy-launch": {
    title: "デプロイ起動漏れ",
    description: "mainへのマージ後にデプロイが起動しなかったとき",
  },
  "review-stalled": {
    title: "自動レビューの停止",
    description: "実行機待ちで止まった自動レビューが、自動でやり直しても直らなかったとき",
  },
  "token-expiry": {
    title: "外部エージェント用トークンの期限",
    description: "外部エージェント用トークン（MCP）の期限が14日以内に迫ったとき・切れたとき",
  },
  privacy: {
    title: "公開情報の点検",
    description: "公開リポジトリのIssue・コメントに、伏せたい語や勤務先を連想させる記述が見つかったとき",
  },
  "shared-token": {
    title: "共有トークンの警告",
    description: "想定していない利用元が共有トークンを取得したとき",
  },
};

export function isPushKind(value: unknown): value is PushKind {
  return typeof value === "string" && (PUSH_KINDS as readonly string[]).includes(value);
}

/** その種類をOFFにしていないユーザーだけに絞る`user`条件。`user: { ..., ...notMutedWhere(kind) }`の形で足す */
export function notMutedWhere(kind: PushKind) {
  return { pushMutedKinds: { none: { kind } } };
}

/** その種類をOFFにしているユーザーの条件（OFFのせいで宛先が空になったかを数えるため） */
export function mutedWhere(kind: PushKind) {
  return { pushMutedKinds: { some: { kind } } };
}
