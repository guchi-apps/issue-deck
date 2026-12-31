import type { ParentRunChildMark } from "@/lib/parent-run/child-state";

export type IssueState = "open" | "closed";

export type IssueStateReason = "completed" | "not_planned" | "reopened" | null;

export type GithubUser = {
  login: string;
};

export type IssueLabel = {
  name: string;
  color: string;
  description: string | null;
};

export type LabelSummary = {
  name: string;
  color: string;
  count: number;
};

export type IssueComment = {
  id: string;
  author: GithubUser;
  /**
   * GitHub上の実際の投稿者がOWNER/MEMBER/COLLABORATORか`[bot]`か（`isTrustedGithubAuthor`。#3716）。
   * 本文のマーカーだけで判定する表示（計画レビューの未反映など）は、これがtrueのコメントだけを見る
   */
  authorTrusted?: boolean;
  /**
   * `posted-by`マーカーで操作者の人へ寄せて表示しているコメントか（#3756）。App名義で投稿されるが
   * 実際は人の操作（画面の承認・修正など）で、本文の引用にボット用マーカーが含まれていても人として扱う
   */
  postedOnBehalfOfHuman?: boolean;
  createdAtLabel: string;
  body: string;
  reactionCount: number;
};

export type IssueMilestone = {
  name: string;
  progressPercent: number;
};

/**
 * 親子関係で結ばれたIssue1件。`GET /api/issues/sub-issues`が返す。
 *
 * 番号・タイトル・stateはGitHub（ネイティブのサブIssue関係）から、`projectStatus`だけを
 * ローカルDBのキャッシュから合流させている。DBに無い相手（同期対象外・古すぎてキャッシュに
 * 載っていない）でもリンクとタイトルは欠けない。
 */
export type SubIssue = {
  number: number;
  title: string;
  state: IssueState;
  htmlUrl: string;
  /**
   * その親子が置かれているリポジトリ（`owner/repo`）。**サブIssueはリポジトリをまたげる**ため、
   * 番号だけでは相手を特定できない（#1722）。表示のキーも進捗の引き当ても、ここまで含めて突き合わせる
   */
  repositoryFullName: string;
  /**
   * 進捗（DBの`Issue.projectStatus`）。未設定・DBに無い場合はnull。
   * 進捗の判定は@/lib/issue-progressのresolveProgressStatusを通すこと
   */
  projectStatus: string | null;
};

/** 選択中のIssueから見た親子関係。どちらも無い場合がふつうにある */
export type SubIssueRelations = {
  parent: SubIssue | null;
  children: SubIssue[];
  /** GitHub上の子の総数。`children.length`より多い場合、取得しきれていない分がある */
  childCount: number;
};

/** 一覧の行に出す親子関係（#3469） */
export type IssueHierarchy = {
  /** 子Issueの総数・完了数。子を持たなければnull */
  children: { total: number; completed: number } | null;
  /** 親Issue。親を持たなければnull */
  parent: { repositoryFullName: string; number: number } | null;
};

/** 本番へ反映済みで残作業がある理由（#6257）。`interim`＝途中PRのみ反映、`reopened`＝再openされている */
export type ReleaseLeftover = "interim" | "reopened";

/** 手作業Issueの自動の進み具合（#6678） */
export type ManualStepAutomation = {
  state: "starting" | "running" | "attention";
  note: string | null;
};

export type Issue = {
  id: string;
  number: number;
  title: string;
  /**
   * 本文（Markdown）。**`bodyOmitted`が立っている間は空文字で、本文が無いことを意味しない。**
   */
  body: string;
  /**
   * 一覧の取得で本文を外したIssue（#3390）。closedのIssueは件数・本文の容量の大半を占めるのに、
   * 一覧側で本文を使うのは検索くらいなので、`GET /api/issues`と初期表示では本文を送らない。
   * 詳細を開いたときに`GET /api/issues/body`で1件ぶんを取り、`useIssueBodies`が埋め戻す。
   * 本文を持っているIssueでは項目ごと無い
   */
  bodyOmitted?: true;
  /** 外した本文の取得に失敗した（#3390）。`bodyOmitted`と一緒にだけ立つ */
  bodyLoadFailed?: true;
  state: IssueState;
  stateReason: IssueStateReason;
  repositoryFullName: string;
  repositoryPrivate: boolean;
  repositoryArchived: boolean;
  author: GithubUser;
  assignee: GithubUser | null;
  labels: IssueLabel[];
  milestone: IssueMilestone | null;
  commentCount: number;
  /**
   * 親子関係（#3469）。一覧の行へ「親Issue／子Issue」を出す。同期でGitHubの`sub_issues_summary`と
   * `parent_issue_url`を保存した値で、取れていないIssue（古い行・取得できない環境）は省略される。
   * 詳細で使う正確な関係は`SubIssueRelations`（`/api/issues/sub-issues`）
   */
  hierarchy?: IssueHierarchy;
  createdAt: string;
  updatedAt: string;
  /** closeされた日時（ISO8601）。openなIssueはnull */
  closedAt: string | null;
  /** 00.check-userラベルが最後に付与された日時（ISO8601）。未付与・解除済みはnull */
  checkUserLabeledAt: string | null;
  /**
   * 「質問する」ボタン経由の質問コメントが投稿された日時（ISO8601）。
   * 対応する回答コメントが投稿されると解除されnullに戻る。一覧向けのDBキャッシュ由来の
   * 近似値（詳細画面ではコメント全件から@/lib/github/ask-claudeのisQaAnswerPendingで
   * 正確に算出する）
   */
  qaAnswerPendingAt: string | null;
  /** 実際に最後にコメントが投稿された日時（ISO8601）。Webhook経由で未取得の場合はnull */
  lastCommentAt: string | null;
  /**
   * サブPCへ積んだ実行ジョブ（#1179）が未完了の間だけ入る、積んだ日時（ISO8601）。
   * 対象は`DispatchJob.activeKey`が入っている間＝QUEUED・CLAIMED・RUNNING（#1347）。
   *
   * 順番待ちの間、進捗Statusはセッションが起動して報告するまで`Ready`のままなので、
   * これが無いと「未着手」ビューに居座る。値を入れるのはジョブを引く側
   * （@/lib/issues-for-user・@/lib/github/sync-issues）で、マッパーの既定はnull
   */
  dispatchPendingAt: string | null;
  /**
   * 計画レビューの採否が決まるのを待っている確認待ちか（#6284）。真の間はアプリ内下部の通知を出さない。
   * 判定はPush通知の保留（`selectPlanReviewHoldKeys`）と同じで、値を入れるのは`@/lib/issues-for-user`
   */
  planReviewPending?: boolean;
  /**
   * コマンドの実行許可を待っているか（#6754）。理由ラベル（`01.check-input`）は質問と同じなので、
   * 文言を分けるためにサーバーで引いて載せる。値を入れるのは`@/lib/issues-for-user`
   */
  commandApprovalPending?: boolean;
  /**
   * 本番へ反映済みなのにopenで残っている理由（#6257）。該当しなければnull。
   * 表示に使うときは進捗と状態も見る`resolveReleaseLeftover`（`@/lib/issue-progress`）を通す
   */
  releaseLeftover?: ReleaseLeftover | null;
  /**
   * 親Issueの自動実行（#4536）の対象になっている子の印（#4953）。対象外・実行が終了した親の子はnull。
   * `running`の子は`dispatchPendingAt`にも合流して「実行中」へ振り分ける。値を入れるのは
   * ジョブを引く側（@/lib/issues-for-user・@/lib/github/sync-issues）で、マッパーの既定はnull
   */
  parentRunChild?: ParentRunChildMark | null;
  /**
   * 手作業Issue（`71.manual-step`）の`## 完了の確認方法`が、定期巡回で**すべて終了コード0で
   * 通った**日時（ISO8601。#2008）。通っていない・巡回の対象外はnull。
   *
   * **「完了済みの可能性」であって完了ではない。** 本文の「期待する出力」との照合はしないので、
   * 0で終わっても完了とは限らない——クローズを押すのは人（`lib/manual-step-verification.ts`）。
   * 値を入れるのはジョブを引く側（@/lib/issues-for-user・@/lib/github/sync-issues）で、
   * マッパーの既定はnull（`dispatchPendingAt`と同じ形）
   */
  manualStepVerifiedAt: string | null;
  /**
   * 手作業Issueが自動で進んでいるか（#6678）。`starting`（起動待ち）・`running`（作業中）の間は
   * 「実行中」に並べ、「ユーザーの作業待ち」・通知には数えない。`attention`は人の番で、`note`が理由。
   * 値を入れるのは`@/lib/issues-for-user`・`@/lib/github/sync-issues`（判定は`@/lib/manual-step-auto-start`）
   */
  manualStepAutomation?: ManualStepAutomation | null;
  /**
   * ローカルの全ホストで揃える手作業（`（ローカル・全ホスト）`。#5568）の、ホストごとの適用状況。
   * 対象外のIssueは未定義。値を入れるのは`@/lib/issues-for-user`（成功した確認コマンドのジョブから導く）
   */
  manualStepHostApplications?: { host: string; applied: boolean }[] | null;
  /**
   * 進捗（例: "Implementation"）。この値の正はissue-deckのDB（#6670）。未設定ならnull。
   * 進捗状態を判定するときはこの値を直接見ず、@/lib/issue-progressのresolveProgressStatusを通すこと
   */
  projectStatus: string | null;
  htmlUrl: string;
  hasUnreadComments: boolean;
};

/**
 * 運用ラベル（00.check-userやワークフロー状況ラベル）・進捗Status・Issueの性質で
 * 絞り込む定型ビューのID。「自分の担当」などのビューと同じくviewクエリで表現し、
 * URLの持ち方を揃える。
 *
 * 名前のとおりラベル起点で始まったが、進捗ラベルの廃止（#991 Phase 5）でStatus起点の
 * ビューが加わり、`code-review`（#698）はタイトル接頭辞で判定する（`question`〈#1514〉は#5047で廃止）。
 * 判定材料はビューごとに異なるが、URLと件数の扱いを揃えるため同じ枠にまとめている。
 */
export const LABEL_NAV_VIEW_IDS = [
  "check-user",
  "manual-step",
  "code-review",
  "not-started",
  "dependency-wait",
  "in-progress",
  "release-pending",
  "release-leftover",
  "recently-merged",
] as const;

export type LabelNavViewId = (typeof LABEL_NAV_VIEW_IDS)[number];

export const NAV_VIEW_IDS = [
  "all",
  "recently-added",
  ...LABEL_NAV_VIEW_IDS,
] as const;

export type NavViewId = (typeof NAV_VIEW_IDS)[number];

