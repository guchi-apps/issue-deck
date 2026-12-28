import type { MergeJudgement } from "@/lib/github/check-rollup";
import type { RepairWorkflowAvailability } from "@/lib/github/pull-request-repair";
import type { PullRequestRepairRunSummary } from "@/lib/github/pull-request-repair-run";
import type { ReleaseVerificationSummary } from "@/lib/release-verification-summary";

/** リリース状況の型。`release-button-status.ts`の要約が読む */

/** CIの集約状態。`unknown`は権限不足やチェック未検出で判定できないことを表す */
export type CiState = "pending" | "success" | "failure" | "unknown";

export type ReleasePullRequest = {
  number: number;
  url: string;
  title: string;
  /**
   * PRのheadブランチ（リリースPRなら`release-main/vX.Y.Z`、旧世代は`develop`）。凍結ブランチの
   * リリースPRにだけ作り直しの導線を出すのに使う（#3014）。バンプPRでは使わないので省略可
   */
  headRef?: string;
  ciState: CiState | null;
  /**
   * コンフリクトの有無。GitHubが判定中・取得できなかった場合はnull（#1293）。
   * `false`のときだけ「コンフリクトあり」と自動解消ボタンを出す。
   */
  mergeable: boolean | null;
  /**
   * このPRを直す自動修復ワークフロー（`claude-pr-repair.yml`）が配られているか（#1960）。
   * 修復ボタンを出す状態（CI失敗・コンフリクト）のときだけ判定するため、それ以外は`{}`。
   */
  repairWorkflowAvailability: RepairWorkflowAvailability;
  /**
   * このPRでいま走っている自動修復（#2072）。走っていなければnull。
   * CI失敗・コンフリクトの表示に重ねて「自動修正中」を出し、同じ種類のボタンを押せなくする。
   */
  repairRun: PullRequestRepairRunSummary | null;
  /**
   * 自動マージ可否の判定（`claude-review-develop.yml`）の進み具合（#2326）。
   *
   * **`ciState`とは別の軸。** 判定のcheck-runはCI状態の集約から外してある（#1799）ため、
   * Claudeのレビューが走っている最中でも`ciState`は`success`になる。この間は画面のマージ
   * ボタンが「判定中」で無効（#1968）なので、ヘッダーのリリース状況を「人が押す番」
   * （琥珀）にしないためにここまで運ぶ（`summarizeReleaseButtonStatus`）。
   * CI状態と同じ1回のGraphQLで取れるため、これを持ってもGitHub APIの消費は増えない。
   */
  mergeJudgement: MergeJudgement;
  /**
   * リリースPRの統合検証・全体AIレビューの状態（#4238。リリースPRだけ。記録を読めなかった・
   * 古いサーバーの応答ではnull／省略）
   */
  verification?: ReleaseVerificationSummary | null;
  /** 公開承認済みで、mainへは自動でマージされる（#5064）。「人が押す番」にしない。読めない・古い応答では省略 */
  publishApproved?: boolean;
};

export type BumpPullRequest = ReleasePullRequest & {
  /** バンプPRのブランチ名から取り出した次バージョン（例: "1.2.3"）。取得できない場合はnull */
  version: string | null;
  /** バンプPR本文の「## バージョンの判断根拠」セクションから抜き出した判断根拠。取得できない場合はnull */
  reason: string | null;
  /**
   * バンプPR本文の「## 更新履歴（生成された利用者向け文言）」セクションから抜き出した更新履歴。
   * "version" npm lifecycleスクリプトで更新履歴を消費する仕組みを導入していないリポジトリでは
   * このセクション自体がPR本文に現れないためnull
   */
  changelog: string | null;
  /**
   * バンプPR本文の「## 使い方（生成された利用者向け文言）」セクションから抜き出した操作手順（#1729）。
   * 更新履歴と違い、**画面で使える変化が無いリリースでは生成自体が行われない**ためnullになる。
   */
  usage: string | null;
};

export type ReleaseWorkflowRun = {
  /** queued | in_progress | completed など */
  status: string;
  /** success | failure | cancelled | null（未完了時） */
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
};

/** バンプPR自身を除いた、develop向けのその他のオープンPR（#977） */
export type OtherPullRequest = {
  number: number;
  url: string;
  title: string;
  /** タイトル・本文から抽出した参照Issue番号（見つからない場合は空配列） */
  issueNumbers: number[];
};

/** リリース進行の論理段階。詳細はAPI(route.ts)側のコメントを参照 */
export type ReleasePhase = "none" | "bump_pr_open" | "release_pending" | "release_pr_open";

export type ReleaseStatus =
  | { available: false }
  | {
      available: true;
      mainVersion: string | null;
      developVersion: string | null;
      phase: ReleasePhase;
      workflowRun: ReleaseWorkflowRun | null;
      /** mainブランチ上の本番デプロイworkflow（deploy.yml）の最新実行。mainへのマージ後の見届けに使う(#392) */
      deployWorkflowRun: ReleaseWorkflowRun | null;
      bumpPullRequest: BumpPullRequest | null;
      releasePullRequest: ReleasePullRequest | null;
      otherPullRequests: OtherPullRequest[];
    };
