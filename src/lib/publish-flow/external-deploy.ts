/**
 * `deploy.yml`の外で本番へ配備するアプリの稼働確認（#6501）。IOを持たない。
 *
 * clip-hiveの`deploy.yml`はタグとReleaseを作るだけで、配備はサブPCがタグを取りに行って行う。そのため
 * Actionsの成功は稼働の証拠にならない。配備スクリプトが**稼働版のSHAの一致を確かめてから**マージSHAへ
 * 書くcommit statusを、稼働版の照合の代わりに読む。
 *
 * 登録してよいのは、`success`を書く前に稼働版のSHAを照合する配備だけ（HTTP 200だけでは旧版と区別できない）
 */
import type { CommitStatus } from "@/lib/github/commit-status-api";

export type ExternalDeploy = {
  /** 配備スクリプトが結果を書くcommit statusの名前 */
  context: string;
  /** 配備先の呼び名（質問・指示に出す） */
  place: string;
  /** 失敗した版をコードを変えずに配備し直すコマンド */
  retryCommand: (tag: string) => string;
  /** 配備のログを読むコマンド */
  logCommand: string;
};

const EXTERNAL_DEPLOYS: Readonly<Record<string, ExternalDeploy>> = {
  // 5分ごとのタイマーが配備する（guchi-apps/clip-hiveの`deploy/subpc/deploy.sh`）
  "guchi-apps/clip-hive": {
    context: "clip-hive/subpc-deploy",
    place: "サブPC",
    retryCommand: (tag) => `~/srv/clip-hive/repo/deploy/subpc/deploy.sh --retry ${tag}`,
    logCommand: "journalctl --user -u clip-hive-deploy.service",
  },
};

export function getExternalDeploy(repositoryFullName: string): ExternalDeploy | null {
  return EXTERNAL_DEPLOYS[repositoryFullName] ?? null;
}

/** 結果を待つ上限。配備側の上限（`TimeoutStartSec=30min`）より長くする */
export const EXTERNAL_DEPLOY_WAIT_MS = 35 * 60_000;

export type ExternalDeployResult =
  | { kind: "verified" }
  | { kind: "wait" }
  | { kind: "failed"; reason: string }
  /** 結果が届かない（配備先の停止など）。利用者に聞く */
  | { kind: "expired" };

/**
 * 配備の結果。待つ起点は最新のstatusの時刻で、1件も無いときだけデプロイの実行の時刻にする
 * （時間が経ってからやり直した配備を、始まった直後に期限切れにしないため）
 */
export function evaluateExternalDeploy(input: { status: CommitStatus | null; runCreatedAt: string; place: string; now: Date }): ExternalDeployResult {
  const { status } = input;
  if (status?.state === "success") return { kind: "verified" };
  if (status && status.state !== "pending") {
    return { kind: "failed", reason: `${input.place}への本番の配備が失敗しました${status.description ? `（${status.description}）` : ""}` };
  }
  const since = new Date(status?.createdAt ?? input.runCreatedAt).getTime();
  return input.now.getTime() - since > EXTERNAL_DEPLOY_WAIT_MS ? { kind: "expired" } : { kind: "wait" };
}
