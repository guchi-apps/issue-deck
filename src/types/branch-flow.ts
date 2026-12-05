import type { ReleaseMergeTarget } from "@/lib/github/release-button-status";
import type { ReleaseCandidateVerification } from "@/lib/release-candidate-status";
import type { ReleaseStageBadge } from "@/lib/release-stage-badges";
import type { ReleaseJourney } from "@/lib/release-journey";
import type { PullRequestHealthSummary } from "@/lib/pull-request-health";
import type { ProgressStatusKey } from "@/lib/issue-progress";
import type { PullRequestKind, PullRequestSummary, ReleaseRcFacts } from "@/types/pull-request";

/**
 * 未リリースの変更を「マージコミット単位」で数えた内訳（#2333）。
 *
 * **数えるのは`main..develop`のfirst-parentの列だけ。** 通常マージ運用では、PR 1件の
 * マージにつき作業ブランチ側のコミット（1個とは限らない）とマージコミットが両方
 * `aheadBy`へ載るため、コミット数は実質的な作業の件数より必ず多く出る。first-parentを
 * たどると、developの幹に直接載った単位＝「PRのマージ1回」または「直接push 1回」だけが
 * 残るので、squash mergeのリポジトリ（1PR＝1コミット）でも同じ数え方で正しくなる。
 */
export type UnreleasedUnits = {
  /** PRのマージコミットの数。**バージョンバンプのマージは含まない**（`versionBumpCount`へ分ける） */
  mergeCount: number;
  /**
   * マージを経ずdevelopの幹へ直接載ったコミットの数。直接pushのほか、
   * squash mergeしたPRもここに入る（マージコミットが残らないため）。
   */
  directCount: number;
  /**
   * バージョンバンプPR（`release/vX.Y.Z`→`develop`）のマージコミットの数。
   * リリースの配管であって出す中身ではないので、件数の本体からは外して別枠で数える。
   */
  versionBumpCount: number;
  /**
   * `main..develop`のマージコミットのメッセージから読んだ、取り込んだブランチ名（#2661）。
   *
   * **「developにはあるがmainにはまだ無い」ことが確定しているブランチの集合。** レーンが
   * どのリリースで本番へ出たかは`resolveReleaseState`がPRのマージ時刻とリリースPRの
   * 作成時刻を比べて推測しているだけで、実際にそのコミットが`main`へ入ったかは見ていない
   * （リリース作業に時間がかかるほど、間に合わせで割り込んだ変更を誤って含めてしまう。
   * 実例: developへ先に入った#2657が、後から作られたv4.69.0のリリースPRに「含まれる」と
   * 誤判定された）。ここに載っているブランチ名は、この一覧と同じ1回の取得だけで分かる
   * 「実際にまだ本番へ出ていない」という裏付けなので、レーンの振り分けはこちらを優先する。
   */
  mergedHeadRefs: string[];
  /**
   * developの幹に残っているが、実際にはmainへ入っているPR（#4528）。**件数・`mergedHeadRefs`には含めない。**
   * 選んで作り直した候補（cherry-pick）や手作業の候補では元のマージコミットがmainの祖先にならないため、
   * 祖先関係だけだと本番へ出た後も未リリースに残っていた。根拠は`cherry-pick`（mainの本流に同じPRの
   * 取り込み痕跡）か`content`（PRの全変更ファイルがmainとdevelop先端で同一）。無ければ省略。
   */
  includedInMain?: { prNumber: number; headRef: string; evidence: "cherry-pick" | "content" }[];
  /**
   * mainへ入っているか確かめきれなかったPR（#4528）。件数には含める（反映済みと断定しない）。
   * `partial`は一部のファイルだけ一致、`unknown`は取得上限・取得失敗で照合できなかったもの。
   */
  unverified?: { prNumber: number; headRef: string; state: "partial" | "unknown" }[];
};

/** `develop`が`main`よりどれだけ進んでいるか */
export type BranchComparison = {
  /** baseに対してheadが進んでいるコミット数 */
  aheadBy: number;
  /** baseに対してheadが遅れているコミット数 */
  behindBy: number;
  /**
   * `main`と`develop`の**中身（tree）が同一**か（#2316）。
   *
   * **`aheadBy`が1以上でも、出すものが無いことがある。** リリースフローは
   * バンプPR（`release/vX.Y.Z`→develop）のhead（`$GITHUB_SHA^2`）を`release-main/vX.Y.Z`
   * として凍結してmainへ出す（#2117）ため、バンプPRを`develop`へマージしたときにできる
   * **マージコミットだけがdevelop側に取り残される**。差分は0ファイルなのに`aheadBy`は1に
   * なり、リリース直後のリポジトリすべてが「未リリース 1コミット」に見えていた。
   *
   * tree OIDの一致で判定するので、コミット数ではなく実際に出るものの有無を表す。
   * 取得できなかった場合はfalse（＝差分があるものとして扱い、リリースを止めない）。
   *
   * **`main`と`develop`の先端同士を見るため、`main`が`develop`より先行している
   * リポジトリでは常にfalseになる**（#2678）。その場合の判定は`units`を使う
   * （`unreleasedCommitCount`を参照）。
   */
  sameContent: boolean;
  /**
   * マージコミット単位で数えた内訳（#2333）。**コミット一覧を取れなければ`null`**で、
   * その場合は従来どおり`aheadBy`をコミット数として出す。
   *
   * 取れないのは、比較のコミットが取得上限（100件）を超えているとき、または
   * `headTarget`のOIDが読めずfirst-parentをたどれないとき。
   */
  units: UnreleasedUnits | null;
};

/** ブランチの先頭コミット（#3468） */
export type BranchHead = {
  oid: string;
  /** コミット日時（ISO 8601）。`--merge`でマージした`main`ではマージした時刻になる */
  committedAt: string;
};

/**
 * リポジトリ1件ぶんのブランチ状況。`GET /api/branch-flow`が返す。
 *
 * **ブランチを列挙するのではなく、知りたいブランチだけを名指しで確認した結果**を持つ
 * （理由は`lib/github/branches-api.ts`）。そのため「確認したもの」と「存在したもの」を
 * 分けて返す。確認していないブランチについては、この応答は何も言っていない。
 */
export type RepositoryBranchStatus = {
  repositoryFullName: string;
  /** 存在を問い合わせたブランチ名 */
  checkedBranches: string[];
  /** そのうち実在したブランチ名 */
  existingBranches: string[];
  /** `main`と`develop`の差分。どちらかのブランチが無いリポジトリではnull */
  developVsMain: BranchComparison | null;
  /**
   * リリース用workflow（`release-develop-to-main.yml`）を持つか（#1538）。
   * 「リリースする」ボタンを出してよいかの前提。取得に失敗した場合はfalse（出さない）。
   */
  hasReleaseWorkflow: boolean;
  /**
   * 本番デプロイworkflow（`deploy.yml`）を持つか（#2020）。
   * 「本番へ再デプロイ」ボタンを出してよいかの前提。取得に失敗した場合はfalse（出さない）。
   *
   * **`hasReleaseWorkflow`で代用しない。** 現時点ではこの2つを持つリポジトリの集合は一致して
   * いるが、条件としては別物（`deploy.yml`だけを置いたリポジトリでも出し直しは要る）。
   * 一致しなくなった瞬間に「押せるのに進捗が出ない」「押せないのに出せる」が起こる。
   */
  hasDeployWorkflow: boolean;
  /** `main`の先頭コミット（#3468）。取れなければnull。古い応答には無い */
  mainHead?: BranchHead | null;
  /** `develop`の先頭コミットのOID（#3468）。`develop`が無ければnull。古い応答には無い */
  developHeadOid?: string | null;
  /**
   * 新方式のリリース候補で最後に公開した版（`ReleaseVersionReservation`の`consumed`。#4848）。
   * 候補PRのタイトル（`リリース候補 RC-13`）は版を含まないため、最新のリリースが候補だったときに
   * 版を補う。記録が無ければnull。古い応答には無い
   */
  releasedVersion?: string | null;
  /**
   * 新方式のリリース候補で公開した版を、リリースPR番号で引く記録（#5154）。候補PRのタイトルは版を含まないため、
   * 過去のリリースの見出しを「v4.34.0」にするのに使う。引けないPRは載らない（見出しは「リリース済み」のまま）。
   * 古い応答には無い
   */
  releasedVersionByPr?: Record<number, string>;
  /** 新方式の公開PR番号→その公開から外したPR番号（#5922）。古い応答には無い */
  droppedByReleasePr?: Record<number, number[]>;
  /**
   * 開いたPRに載らない新方式の候補（作成を受け付けてPRができるまで・mainへマージした後の本番反映と稼働確認。#5076）。
   * 該当が無ければnull。古い応答には無い
   */
  releaseRc?: { prNumber: number | null; facts: ReleaseRcFacts } | null;
};

/**
 * mainブランチ上の本番デプロイworkflow（`deploy.yml`）の最新実行（#1579）。
 * `GET /api/branch-flow/deploy`が返す。取得できなければnull（`deploy.yml`が無い・権限が無い等）。
 */
export type BranchFlowDeployRun = {
  /**
   * runのid（#2777）。**実行の内訳（`GET /api/workflow-runs`）を開くための鍵。**
   * `htmlUrl`からも取り出せるが、URLの形に依存させないためここまで運ぶ。
   */
  id: number;
  /** queued | in_progress | completed など */
  status: string;
  /** success | failure | cancelled | null（未完了時） */
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
  /**
   * この実行を起こしたイベント（#2020）。`push`＝mainへのマージを受けた本番反映、
   * `workflow_dispatch`＝画面からの手動の出し直し。
   */
  event: string;
  /**
   * 何回目の試行か（初回は1。#2134）。2以上なら`deploy-retry.yml`が自動で再実行したもの
   * （人がGitHubの画面から再実行した場合も同じく増える）。
   */
  runAttempt: number;
};

/** リポジトリ1件ぶんの本番デプロイ状況。`GET /api/branch-flow/deploy`が返す */
export type RepositoryDeployStatus = {
  repositoryFullName: string;
  deployRun: BranchFlowDeployRun | null;
};

export type BranchFlowDeployResponse = {
  repositories: RepositoryDeployStatus[];
  /** 取得に失敗したリポジトリ（#5774。「デプロイなし」と区別する）。古い応答には無い */
  failedRepositories?: string[];
  /** 取得時刻（ISO8601） */
  fetchedAt: string;
};

/**
 * mainへマージした変更が本番へ届いたか（#1579）。
 *
 * - `waiting` … マージ済みだが、今回のデプロイ実行がまだ現れていない
 * - `running` … デプロイ実行中
 * - `success` … デプロイ成功（＝ここで初めて「本番反映」と言ってよい）
 * - `failure` … デプロイが失敗した（**mainには入ったが本番には出ていない**）
 *
 * 判定できない場合（実行を1件も取得できない）は`null`にし、画面は従来の表示のままにする。
 */
export type BranchFlowDeployStateKind = "waiting" | "running" | "success" | "failure";

export type BranchFlowDeployState = {
  kind: BranchFlowDeployStateKind;
  /** 実行ログのURL。`waiting`（実行がまだ現れていない）ではnull */
  htmlUrl: string | null;
  /**
   * この状態が指しているrunのid（#2777）。`waiting`（実行がまだ現れていない）ではnull。
   *
   * **ジョブ単位の内訳を開くために持つ。** これが無いと、画面は「デプロイ中」の1語から先へ
   * 進めない（どのジョブで止まっているのか・あと何分かを問い合わせる先が無い）。
   */
  runId: number | null;
  /**
   * 画面から手動で起こした出し直しの実行か（#2020）。
   *
   * **この状態が「その版が本番へ出たか」を表していないことの印。** 出し直しはすでに本番へ出た
   * mainをもう一度出しているだけなので、走っている間も失敗したときも、版の見出しの「本番反映」を
   * 取り消してはいけない（取り消すと、出ている版が出ていないように読める）。
   */
  manual: boolean;
  /**
   * 失敗を自動で再実行した後の実行か（#2134）。
   *
   * **「失敗しか通知されない」状態を画面側でも作らないための印。** これが無いと、自動再実行が
   * 走っている間の表示は初回の実行中と見分けが付かず、人は自分で「本番へ再デプロイ」を押しに
   * 行くしかないと読んでしまう（#2072と同じ問題）。`failure`と組み合わさったときは
   * 「1回やり直しても駄目だった」＝人が見る番になったことを意味する。
   */
  autoRetried: boolean;
};

export type BranchFlowResponse = {
  repositories: RepositoryBranchStatus[];
  /** 取得時刻（ISO8601）。画面のヘッダーに「〜時点」として出す */
  fetchedAt: string;
  /** 取得に失敗したリポジトリのfullName。1件の失敗で全体を落とさないため個別に返す */
  failedRepositories: string[];
};

/**
 * 作業レーン1本の状態。「ブランチとPRがどうなっているか」を1語で表す。
 *
 * - `no-pull-request` … ブランチはあるがPRが1件も無い（実装中、またはPRの作り忘れ）
 * - `open` … マージ待ちのPRがある
 * - `merged` … マージ済み
 * - `closed` … PRが未マージのままクローズされた
 *
 * **「マージ済みなのにブランチが残っている」は状態として持たない。** このリポジトリ群は
 * マージ後のブランチ削除を自動化しておらず（`delete_branch_on_merge`が無効）、実際に数百本の
 * `issue-*`が残っているため、全件が該当してしまい情報にならない。ブランチの掃除は別の
 * 仕組みの話として切り離す。
 */
export type BranchFlowLaneStatus = "no-pull-request" | "open" | "merged" | "closed";

/**
 * レーンに残っている手作業Issue（`71.manual-step`。#1510）。
 *
 * **GitHubネイティブのサブIssue関係は使わない。** 親子関係はDBへキャッシュしておらず
 * （`/api/issues/sub-issues`はIssue詳細を開いたときだけ取る）、持たせるにはGitHub Appの
 * `sub_issues`Webhook購読の追加とスキーマ変更が要る。手作業Issueは本文の`## 関連`へ
 * 起点Issueの番号を書く決まりなので、**DBキャッシュにある本文からの推定で足りる**。
 */
export type BranchFlowManualStep = {
  number: number;
  title: string;
  state: "open" | "closed";
  /** 現在地・前提・リリース前後（#4748）。キャッシュに無ければ付かない */
  tracking?: BranchFlowIssueTracking | null;
};

/**
 * リリース画面のIssue行に出す追跡情報（#4748）。Issue詳細・一覧と同じ語彙で、
 * 依存待ち（操作不要）と本人の操作待ちを別の状態にする。
 */
export type BranchFlowIssueTracking = {
  waitKind: "dependency_wait" | "user_action" | null;
  /** まだ待っている前提。`reference`は`#123`形式の表示名、`label`は状態の短い日本語 */
  blocking: { reference: string; label: string }[];
  /** 次のリリースの前に要る作業か、版が出た後に残る作業か。判定できなければnull */
  timing: "pre-release" | "post-release" | null;
};

/** レーンに紐づくIssue。DBキャッシュに無いIssueでも番号だけは出せるようにする */
export type BranchFlowIssueRef = {
  number: number;
  /** DBキャッシュに無い場合はnull（番号だけ表示する） */
  title: string | null;
  /** DBキャッシュに無い場合はnull */
  progress: ProgressStatusKey | null;
  /** DBキャッシュに無い場合はnull */
  state: "open" | "closed" | null;
  /** 現在地・前提・リリース前後（#4748）。openでない・キャッシュに無い場合は付かない */
  tracking?: BranchFlowIssueTracking | null;
};

/**
 * Issueの優先度（`80.Priority: High` / `89.Priority: Low`）。付いていない・`85.Priority: Medium`（通常）ならnull（#1704・#3237）。
 *
 * ブランチ画面が使うのは**実装予定の並び順と1行の表示だけ**なので、ラベル名から解決した結果を
 * この2値へ潰して持つ。優先度ラベルは`11.local`と番号帯が重ならないよう80番台にある。
 */
export type BranchFlowIssuePriority = "high" | "low";

/**
 * レーンのPRが本文・タイトルで参照している、同じリポジトリの別PR（#4529）。
 * リリース修正PRが「#4517の指摘に対応」と書いた参照先の旧リリースPRなど。
 * 番号はIssueとPRで共通のため、PR一覧に実在する番号はIssueではなくPRとして扱う。
 */
export type BranchFlowReferencedPullRequest = {
  number: number;
  title: string;
  htmlUrl: string;
  state: "open" | "closed";
  merged: boolean;
  kind: PullRequestKind;
};

/**
 * 実行ボタンを押して動き出した、まだブランチが無いIssue（#1704・#2386）。
 *
 * ブランチ画面のレーンはPRのheadブランチと実在する作業ブランチの和集合で作るため、
 * **押した直後のIssueは画面のどこにも現れない**（作業ブランチがGitHubへ現れるのは最初のpushから）。
 * 「いま何本走っているか」を同じ画面で見せるために、レーンにならないIssueをそのまま並べる。
 * 材料は既存のIssueキャッシュだけで、追加の取得は無い。
 *
 * **`ready`（未着手）は入らない**（#2386）。ここが未着手を含んでいたころは、バックログ全体の
 * 大きさが畳んだ1行の件数になっており、見ても何も起こせなかった。
 */
export type BranchFlowStartedIssue = BranchFlowIssueRef & {
  priority: BranchFlowIssuePriority | null;
};

/**
 * マージ済みの作業が本番（main）まで届いているか（#1455）。
 *
 * - `released` … develop→mainのリリースPRに乗ってmainへ入った。`version`はそのリリースの版
 *   （リリースPRのタイトルから取れなかった場合はnull）
 * - `merged-to-main` … 作業PRが`main`へ直接マージされた（#2911）。developを経由していないので
 *   運んだリリースPRは存在しないが、**mainに入っていることは確実**
 * - `pending` … developには入ったが、まだリリースPRが出ていない（本番未反映）
 * - `unknown` … 取得しているクローズ済みPRの範囲より古く、どのリリースに乗ったか特定できない
 */
export type BranchFlowReleaseState =
  | { kind: "released"; version: string | null; pullRequestNumber: number }
  | { kind: "merged-to-main" }
  | { kind: "pending" }
  | { kind: "unknown" };

/**
 * `develop`へ向かう作業1本ぶん（Issue → ブランチ → PR → マージ先）。
 *
 * PRのあるブランチと、**進行中のIssueに対応する実在のブランチ**の和集合で作る。後者を
 * 混ぜることで「ブランチは上がっているがPRがまだ無い」作業が画面に現れる。
 */
export type BranchFlowLane = {
  /** 一覧のkey。ブランチ名（リポジトリ内で一意） */
  key: string;
  branchName: string;
  kind: PullRequestKind;
  /** このブランチをheadとするPR。新しい順（openを先頭に寄せる） */
  pullRequests: PullRequestSummary[];
  issue: BranchFlowIssueRef | null;
  /**
   * このレーンのPRが参照している、`issue`以外のIssue（#1455）。1本のPRで複数のIssueを
   * 扱った場合にここへ入る。**本文の`#番号`は単なる言及も混ざるため「関連」として出す。**
   */
  relatedIssues: BranchFlowIssueRef[];
  /** `#番号`の参照先がPRだったもの（#4529）。Issueとしては出さず「修正対象PR」として出す */
  referencedPullRequests: BranchFlowReferencedPullRequest[];
  status: BranchFlowLaneStatus;
  /**
   * 本番（main）へ届いているか。**マージ済みのレーンでのみ意味を持ち**、
   * まだマージされていないレーンではnull。どのリリースの束へ入れるかもこれで決まる。
   */
  releaseState: BranchFlowReleaseState | null;
  /** このレーンの対応Issueから生まれた手作業Issue（#1510）。無ければ空配列 */
  manualSteps: BranchFlowManualStep[];
  /**
   * 本番（main）へ届いたのに残っている作業（#4748）。空でなければ「リリース済みだが機能全体は
   * 未完了」。対応Issueがopenのままの場合と、未完了の手作業を1件ずつ文にして持つ。
   */
  featureIncomplete: string[];
  /** 並び順に使う代表日時（PRがあればその更新日時、無ければnull） */
  updatedAt: string | null;
};

/**
 * リリース1回ぶんの束（#1510）。「このバージョンに何が乗ったか」を表す。
 *
 * 画面はこれを横線1本として描き、`lanes`をその下にぶら下げる。束の作り方は
 * `resolveReleaseState`と同じ計算——作業PRがdevelopへ入った後、最初に内容を凍結した
 * リリースPRがその変更を運んだ（#2489）——なので、**追加のGitHub API取得は要らない**。
 */
export type BranchFlowReleaseGroup = {
  /** 一覧のkey */
  key: string;
  /** 版。リリースPRのタイトルから取れなかった場合はnull */
  version: string | null;
  /** develop→mainのPR。まだリリースPRが無い（これから出す）束ではnull */
  pullRequest: PullRequestSummary | null;
  /**
   * openなバージョンバンプPR（`release/vX.Y.Z`→develop。#1548）。**先頭（未リリース）の束にだけ入る。**
   *
   * バンプPRは幹の一部なので作業レーンには出さない。レーンとして扱っていたころは、PR本文に並ぶ
   * 「今回のリリース対象issue」の番号を`linkedIssueNumbers`が拾い、無関係なIssueが対応Issue・関連
   * としてぶら下がっていた。マージ済みのバンプPRは持たない（どの版で出たかは束の見出しが表す）。
   */
  bumpPullRequest: PullRequestSummary | null;
  /**
   * リリースPRが運ぶ内容の凍結点の推定時刻（ISO8601。#3601）。**未リリースの束にだけ入る。**
   * 凍結点はバンプPRのhead（＝バンプPRを作った時点のdevelop）なので、マージ済みのバンプPRの
   * 作成時刻を使う。見つからなければリリースPRの作成時刻（`releaseContentFrozenAt`）へ戻すため
   * 未指定にする。
   */
  frozenAt?: string;
  /**
   * mainへマージ済みで本番デプロイが終わっていない新方式のRC（#5227）。**未リリースの束にだけ入り、
   * openなリリースPRが無いときに限る。** 「リリース候補」への振り分け（`splitLanesByReleaseCandidate`）
   * だけが凍結基準として読む。`pullRequest`ではないので、作り直し・検証表示の判定には影響しない
   */
  deployingCandidate?: PullRequestSummary;
  /** mainへ入った日時（ISO8601）。**nullなら未リリース**（進行中またはこれから） */
  mergedAt: string | null;
  /**
   * この版の本番デプロイの状態（#1579）。**いちばん新しくmainへ入った束にだけ入る。**
   * 判定に使うのはmainブランチの`deploy.yml`の最新実行なので、それより前の版については
   * 何も言えない（＝null）。`mergedAt`がnullの束（未リリース）でも常にnull。
   */
  deploy: BranchFlowDeployState | null;
  lanes: BranchFlowLane[];
  /** この束に残っている未完了の手作業Issueの件数 */
  openManualStepCount: number;
};

/**
 * 畳んだ1行（サマリー行）に出す集計（#1510）。
 *
 * **「手が要るか」だけを表す。** 進行中の本数のような量の情報と、CI失敗・マージ待ちのような
 * 手を動かす必要がある情報を分けて持ち、後者をヘッダーの「手が要るもの◯件」に数える
 * （#1932で初回の自動展開をやめたので、開く条件としては使わない）。
 */
export type BranchFlowRepositorySummary = {
  /** まだどのバージョンにも乗っていないレーンの本数（クローズ済みを除く） */
  activeLaneCount: number;
  /** CIが失敗しているopenなPRがある */
  hasCiFailure: boolean;
  /**
   * openなバージョンバンプPR・リリースPRのCI・レビュー・コンフリクト・自動修正の件数（#4015）。
   * **通常PRは数えない**（#4540。通常PRの状態はPR一覧・PR詳細が持つ）。畳んだ行の件数チップと、
   * 「手が要るもの」「待てば進むもの」の分類の共通の元。マージ済み・クローズ済み・下書きは数えない。
   */
  pullRequestHealth: PullRequestHealthSummary;
  /**
   * このリポジトリに残っている未完了の手作業Issue（`71.manual-step`）の件数（#1586）。
   *
   * **既定の表示を「次のリリースに乗る分」まで畳んだぶん、ここで数える。** 手作業は
   * 本番へ出た版に紐づいたまま残ることがあり、畳んだ行に出さないと開くまで気づけない。
   * 同じIssueが複数レーンに現れても1件として数える。
   */
  openManualStepCount: number;
  /**
   * リリースが進行中（openなリリースPR、またはopenなバージョンバンプPRがある）。
   * バンプPRを作業レーンから外した（#1548）ぶん、ここで数える。
   */
  releaseInProgress: boolean;
  /**
   * リリースを進めているPR（リリースPR・バージョンバンプPR）が自動で進んでいる最中
   * （CIの実行中、または自動マージ可否の判定中）（#1931・#2326）。
   *
   * **畳んだ1行の「リリース中」に回るアイコンを出すためだけに持つ。** 「リリース中」は
   * CIが走っている間も、CIが終わって人のマージを待っている間も同じ見た目で、開くまで
   * 「待てばよいのか、自分が押す番なのか」を区別できなかった。`unknown`（`Checks: read`が
   * 無い・取得失敗）では実行中と言い切れないためfalseにする。
   *
   * **自動マージ可否の判定中（`claude-review-develop`）も含む**（#2326）。判定はCI状態の
   * 集約から外してある（#1799）ため、CIだけを見ているとClaudeのレビュー中だけアイコンが
   * 止まり、自動で進んでいるリリースが止まって見えていた。
   */
  releaseAutoProgressing: boolean;
  /**
   * リリースを進めているPRのうち、**人がマージするしかない状態で止まっているもの**の
   * マージ先（#2038）。待っていなければnull。
   *
   * 畳んだ1行で「リリース中」（紫・待てば進む）と「mainへマージ待ち」（琥珀・押す番）を
   * 書き分けるために持つ。**紫と琥珀の対比はこの画面の既存の約束**（「ユーザーのマージが
   * 必要」「手作業◯」が琥珀）で、そこへリリースのマージ待ちを合流させる。
   *
   * 判定の基準は展開したときのリリースの見出し（`ReleaseGroupHeader`）と同じく
   * 「CIが`pending`でなくなり、自動マージ可否の判定も終わった時点」（#2326）。
   * **`failure`だけは除く**——赤の「CI失敗」と並べると
   * 「直す必要がある」と「マージすればよい」を取り違えるため（#1059と同じ優先順位）。
   * `unknown`（`Checks: read`が無い・取得失敗）はマージ待ちのまま残す（CI状態が取れない
   * だけで、待っているものが画面から消える方が困る）。
   */
  releaseMergeTarget: ReleaseMergeTarget | null;
  /**
   * openなリリース候補の統合検証・全体レビューの状態（#4390）。候補が無ければnull。
   *
   * **`releaseMergeTarget`の「main」はこれが進行中・問題なしのときだけ立つ**（同じ判定
   * `release-candidate-status.ts`を通す）。畳んだ1行・束の見出し・「手が要るもの／待てば進むもの」の
   * 集計が同じ値を読み、検証中に「mainへマージ待ち」を併記しない。
   */
  releaseVerification: ReleaseCandidateVerification | null;
  /** 本番リリース工程の実行中バッジ（#4602）。畳んだ行・見出しが同じ値を読む */
  releaseStages: ReleaseStageBadge[];
  /**
   * 本番リリースの工程（#5076。#4930の進行バーを置き換え）。7区切りの工程・いま・担当・次を畳んだ行・カード・件数が共有する。
   * リリースが動いていない（開いたバンプPR・候補PR・PRに載らない候補が無く、リリースのデプロイも進行中・失敗でない）ときはnull
   */
  releaseJourney: ReleaseJourney | null;
  /**
   * 実行ボタンを押したがまだブランチが無いIssueの件数（#1704・#2386）。畳んだ1行に再生マークの丸の
   * アイコンと数字だけで出す（#1886・#3163。言葉は`title`と`aria-label`が持つ）。
   *
   * **`activeLaneCount`（進行中）と足し合わせて「いま動いている総数」になる。** ブランチが
   * 上がったIssueはレーンとして数えられているため、こちらからは外してある。
   *
   * **手が要るものではない**ので、「手が要るもの◯件」の判定（`needsAttention`）には加えない。
   * 開かずに走っている本数だけ分かればよい、というのがこの数字の役目。
   */
  startedIssueCount: number;
  /**
   * 未着手（`Ready`）のopen Issueの件数（#3163）。畳んだ1行に破線の丸のアイコンと数字だけを、
   * **着手中より薄い色**で出す。保留にしているIssueも含むため、すぐ動くとは限らない数として
   * 目立たせない。
   *
   * **着手中（`startedIssueCount`）へは足さない。** #2386で「いま何本走っているか」を読めるよう
   * `ready`を外した経緯があり、別の数字として並べる。**Project Statusが無いIssueは数えない**
   * （`resolveProgressStatus`は未登録を一律`ready`とみなすため、盤面へ載っていないリポジトリの
   * バックログ全件が並んでしまう）。サブPCへ積んだ直後のIssue（`dispatchPendingAt`）と、質問・
   * レビューIssueも数えない（左メニューの「未着手」ビューと同じ線）。`00.check-user`が付いた
   * 保留のIssueは意図して含める。
   *
   * **手が要るものではない**ので、`needsAttention`には加えず、`hasAnything`（「動きなし」の判定）
   * にも入れない。
   */
  readyIssueCount: number;
  /**
   * 直近のリリースの本番デプロイの状態（#1579）。畳んだ1行に「デプロイ中」「デプロイ失敗」を
   * 出すために持つ。**mainへマージした後もここが動いている間はまだ本番へ出ていない。**
   */
  deploy: BranchFlowDeployState | null;
};

/** `develop` → `main` のリリースレーン */
export type BranchFlowRelease = {
  /** develop→mainのPR。無ければnull */
  pullRequest: PullRequestSummary | null;
  comparison: BranchComparison | null;
  /**
   * 直近でmainへ出た版（マージ済みのリリースPRのうち最も新しいもののタイトルから取る）。
   * 取得できたPRの範囲に1件も無ければnull。
   */
  latestVersion: string | null;
};

/**
 * 「リリースする」を押せない理由（#2711）。画面はこれを無効のボタンへ添える文言にする。
 *
 * - `branches-unloaded`: ブランチ状況（`/api/branch-flow`）をまだ取得できていない。
 *   **レーンの束はPR一覧だけからも組み立てられる**ため、この状態でも「次のリリース
 *   （本番未反映）」は出る。判定の材料が無いだけで、出すものが無いとは限らない
 * - `no-workflow`: `release-develop-to-main.yml`を持たないリポジトリ（#1538）
 * - `release-in-progress`: openなリリースPR・バンプPRがある（起こし直すと二重に走る）
 * - `nothing-to-release`: developの中身がmainに入りきっている（#2316・#2678・#2704）
 * - `deploy-failed`: 直近の本番デプロイが失敗している（#3897）
 * - `release-preparing`: 修正を取り込んだリリースの準備が自動で進行中（#4421。PRはまだ無い）
 * - `preparation-failed`: リリース準備が失敗している（#4421。再開は帯から）
 * - `preparation-unknown`: リリース準備の記録をまだ取得できていない（#4556。idle扱いで起動させない。確認のうえの上書きも不可）
 */
export type ReleaseBlockedReason =
  | "branches-unloaded"
  | "branches-loading"
  | "deploy-loading"
  | "deploy-unknown"
  | "no-workflow"
  | "release-in-progress"
  | "nothing-to-release"
  | "deploy-failed"
  | "production-suspended"
  | "release-preparing"
  | "preparation-failed"
  | "preparation-unknown";

/**
 * Xcodeで実機へ反映するリポジトリ（#3468。`lib/device-build-repos.ts`）の表示材料。
 * **「`main`にある版＝実機に入れた版」と運用で定義している**ので、`main`の先頭をそのまま
 * 「実機に入っている版」として出す。
 */
export type BranchFlowDeviceBuild = {
  /** 反映が済んでいない束の札（「実機未反映」。Macのビルド成否は含まない） */
  pendingLabel: string;
  /** 反映が済んだ束の日付に添える語（「実機反映（Xcode）」） */
  reflectedLabel: string;
  /** Macで実行するコマンド */
  command: string;
  /** 実機に入っている版＝`main`の先頭。ブランチ状況を取れていなければnull */
  installed: BranchHead | null;
  /** 次にビルドする版＝`develop`の先頭OID。未反映の変更が無ければnull */
  buildTargetOid: string | null;
};

export type BranchFlowRepository = {
  repositoryFullName: string;
  repositoryPrivate: boolean;
  release: BranchFlowRelease;
  /**
   * まだどのバージョンにも乗っていない作業レーン（#1510）。マージ待ち・PR未作成・
   * 未マージのままクローズ。図のいちばん上に置く。
   */
  activeLanes: BranchFlowLane[];
  /** バージョンごとの束。**新しい順**で、先頭が未リリース（進行中またはこれから）の束 */
  releaseGroups: BranchFlowReleaseGroup[];
  /**
   * developへは入ったが、どの版で本番へ出たか特定できなかったレーン。
   * 取得しているクローズ済みPRの範囲より古いもの。図のいちばん下へまとめる。
   */
  unassignedLanes: BranchFlowLane[];
  summary: BranchFlowRepositorySummary;
  /**
   * リリース用workflow（`release-develop-to-main.yml`）を持つか。「リリースする」を
   * 出してよいリポジトリの前提。**ブランチ状況を取得できていない場合はfalse**（#1538）。
   */
  canRelease: boolean;
  /**
   * いま「リリースする」を押してよいか（#1510）。リリース用workflowがあり、
   * openなリリースPRもバンプPRも無く、未リリースの変更が1つ以上ある場合だけtrue。
   */
  canTriggerRelease: boolean;
  /**
   * 「リリースする」を押せない理由（#2711）。`canTriggerRelease`がtrueのときはnull。
   *
   * 押せないときにボタンごと消すと、「次のリリース（本番未反映）」と出ている束から本番へ出す
   * 手段が画面のどこにも無くなり、**押せないのか、そもそも操作が無いのかを区別できない**。
   * 無効のボタンへ添える文言の材料として持つ。`deploy-failed`では修正リリースの
   * 手動上書きを選ぶボタンへ切り替える（#3912）。
   */
  releaseBlockedReason: ReleaseBlockedReason | null;
  /**
   * 公開停止中ならその理由（#5353。`RELEASE_PRODUCTION_SUSPENSIONS`）。公開中ならnull。
   * 本番が無いので、未リリース件数・まとめてリリース・手が要る件数に数えない
   */
  productionSuspension: string | null;
  /**
   * いま「本番へ再デプロイ」を押してよいか（#2020）。`deploy.yml`があり、デプロイが
   * 動いていない（`summary.deploy`が`waiting`・`running`でない）場合だけtrue。
   *
   * **未リリースの変更の有無は見ない。** これは`main`をそのまま出し直す操作で、
   * developとの差分は出ないため、リリースの可否とは関係が無い。
   */
  canTriggerDeploy: boolean;
  /**
   * 本番デプロイの状態がまだ分からない（#5774）。`loading`は取得中、`failed`は取得失敗。
   * この間は「本番反映」と言い切らず、リリース・再デプロイを開始させない。分かっていればnull・省略
   */
  deployUnknown?: "loading" | "failed" | null;
  /**
   * developへマージの段階まで進んでいるはずなのに、ブランチもPRも見つからないIssue。
   * 「関連が付いていない」ことを隠さないために出す。
   *
   * **実装中は含めない**（#2386）。押した直後は必ずブランチが無い状態を通るため、異常として
   * 警告すると起動したセッションのぶんだけ枠が出る。そちらは`startedIssues`が普通に並べる。
   */
  orphanIssues: BranchFlowIssueRef[];
  /**
   * 実行ボタンを押して動き出したIssue（#1704・#2386）。進捗が`planning`・`implementation`で、
   * まだどのレーンにも現れていないもの。
   *
   * **`orphanIssues`とは別物。** あちらは「developへマージの段階なのにPRが見つからない」という
   * 異常を隠さないための枠で、こちらは正常な上流（押した直後で、まだpushが無いIssue）。
   * 並びは計画検討中 → 実装中、同じ進捗では優先度の高い順、最後に番号の新しい順。
   */
  startedIssues: BranchFlowStartedIssue[];
  /** ブランチ状況を取得できたか。falseのときはPRだけから組み立てている */
  branchesLoaded: boolean;
  /** Xcodeで実機へ反映するリポジトリならその表示材料（#3468）。それ以外はnull */
  deviceBuild: BranchFlowDeviceBuild | null;
};
