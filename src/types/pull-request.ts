import type { AgentId } from "@/lib/agents/registry";
import type { MergeCheckReasons } from "@/lib/merge-check-reasons";
import type { ReviewEvidenceStage } from "@/lib/release-review-reevaluation";
import type { ReleaseCandidateFix } from "@/lib/release-fix-series";
import type { CheckUserReason } from "@/lib/github/approval-labels";
import type { MergeJudgement, RollupCiCheck } from "@/lib/github/check-rollup";
import type { IosPrecheckSummary } from "@/lib/github/ios-precheck";
import type { PullRequestCiStatus } from "@/lib/github/pull-request-ci";
import type { RepairWorkflowAvailability } from "@/lib/github/pull-request-repair";
import type { PullRequestAgentReview } from "@/lib/dispatch/pr-review-agent-summary";
import type { PullRequestAutoRepairSummary } from "@/lib/github/pull-request-auto-repair-status";
import type { PullRequestRepairRunSummary } from "@/lib/github/pull-request-repair-run";
import type { PullRequestReviewVerdict } from "@/lib/github/pull-request-review-verdict";
import type { PullRequestRole } from "@/lib/github/pull-request-role";
import type { PullRequestStopCause } from "@/lib/pull-request-stop-cause";
import type { CiState } from "@/lib/github/release-api";
import type { ReleaseVerification } from "@/lib/github/release-verification";
import type { UnmetRequiredCheck } from "@/lib/github/required-checks";

/** CIの内訳に並べるチェック1件（#2777）。中身は`RollupCiCheck`そのもの */
export type PullRequestCiCheck = RollupCiCheck;

/** マージ待ちPRの種別。リポジトリ横断の一覧で「何を待っているPRか」を一目で区別するために使う */
export type PullRequestKind =
  /** develop → main のリリースPR（本番反映待ち） */
  | "release"
  /** release/vX.Y.Z → develop のバージョンバンプPR */
  | "version-bump"
  /** issue-<番号> ブランチからの実装PR */
  | "issue"
  /** 上記のいずれにも当てはまらないPR */
  | "other";

/**
 * 一覧・詳細のヘッダーを描くのに必要なPR1件ぶんの情報。
 *
 * 一覧（`/api/pull-requests`）は既定ではマージ待ち（open）のPRしか返さないが、画面内のリンクから
 * 開くPRはマージ済み・クローズ済みでもありうる（#1260）し、「全てのPR」ビューでは一覧にも
 * closedが載る（#1312）。そのため`state`・`merged`を持ち、
 * 詳細（`/api/pull-requests/detail`）も同じ形をあわせて返す。
 */
/** 一覧に出す検証1区分の状態（`viewReleaseVerifications`の状態を一覧向けに畳んだもの） */
export type PullRequestReleaseCheckState =
  | "passed"
  | "running"
  | "needs_check"
  | "failed"
  | "not_run"
  | "invalidated"
  | "not_applicable";

export type PullRequestReleaseChecks = {
  aiReview: PullRequestReleaseCheckState;
  integration: PullRequestReleaseCheckState;
  /**
   * 検証結果を通常マージの必須条件にしているか（#4365の台帳）。省略時は強制ありとして扱う。
   * PR一覧の2枠は強制しているリポジトリだけに出す（#4349）。見出しの状態（#4390）は強制の有無にかかわらず使う
   */
  enforced?: boolean;
  /**
   * `running`のうち、実行側が実際に動き出している区分（#4390）。`false`は順番待ち（待機中）。
   * `mac`は統合検証ジョブが今iOS検証の工程にいる
   */
  started?: { aiReview: boolean; integration: boolean; mac: boolean };
  /** 統合検証の設定不足の理由（#4365）。`integration`が`failed`ならこれが原因。対象外とは混同しない */
  integrationSetupGap?: string | null;
  /**
   * 現在の先端に対して、再検証が自動で走る見込みがある区分（#4862）。`invalidated`のとき、これがtrueなら
   * 「再検証が必要」でなく進行中として出す。省略・falseは見込みなし
   */
  rerun?: { aiReview: boolean; integration: boolean };
  /** 検証の記録を読めなかった。状態は推測せず、マージ待ちにもしない（#4390） */
  unavailable?: boolean;
  /**
   * 統合検証の証跡から見た全体レビューの共通の段階（#4664。`release-review-reevaluation.ts`）。
   * 「コード確認済み・統合検証待ち」「検証結果を確認中」を要確認と取り違えないために使う。旧応答では省略
   */
  aiReviewStage?: ReviewEvidenceStage;
  /** 修正系列の進み具合（#4972）。修正対応中・停止の表示に使う。系列が無い・検証結果に任せるときは省略 */
  fix?: ReleaseCandidateFix | null;
  /**
   * この候補（現在のhead）を追っている、進行中の「修正の自動継続」（`ReleaseCompletionRun`。#5614）。
   * 公開承認から始めた系列は修正を起案しないので載せない。修正系列ができる前の「原因を調査中」でも
   * 人の判断の番に見せないために使う。系列が無ければ省略
   */
  completion?: { status: string; label: string } | null;
  /** 公開承認済みで、mainへは自動でマージされる（#5064）。「人が押す番」にしない */
  publishApproved?: boolean;
  /**
   * 新方式の候補（`release-rc/<番号>`）の記録（#5076）。工程の表示（`resolveReleaseJourney`）の入力。
   * 旧方式・候補の記録が無いPRはnull。読めなかったときは`unavailableParts`に`rc`が入る
   */
  rc?: ReleaseRcFacts | null;
  /**
   * 読めなかった補助の情報（#5076）。読めなかった項目が支える工程は、済み・まだに倒さず「取得不能」にする。
   * 検証記録そのものが読めないときは従来どおり`unavailable`
   */
  unavailableParts?: ReleaseFactsPart[];
};

/** `releaseChecks`のうち、読めないことがある補助の情報（#5076） */
export type ReleaseFactsPart = "reviewStage" | "fix" | "rc";

/**
 * 新方式のリリース候補1件の記録（#5076）。DBだけから作り、PR一覧・ブランチ画面が同じ値を読む。
 * 状態の語は記録のまま（`phase`は`RcPhase`、承認の`progress`は`PublishProgressStage`）で、解釈は`release-journey.ts`が持つ
 */
export type ReleaseRcFacts = {
  /** 候補の記録ID。取消の対象を指す（#5331）。古い応答には無い */
  candidateId?: string;
  sequence: number;
  phase: string;
  /** 未完了の更新要求（作成・修正の取り込みなど）。無ければnull */
  /** `queuedRunUrl`は、dispatchしたrunがGitHub Actionsで起動待ちのまま一定時間たっているときのrunのURL（#5330） */
  pendingRevision: { revision: number; reason: string; queuedRunUrl?: string | null } | null;
  /** 最新の公開承認。無ければnull（承認の記録が無い候補） */
  approval: {
    status: string;
    progress: string;
    approvedAt: string;
    revision: number;
    /** 失効・取消の理由（利用者向けの文）。有効ならnull */
    invalidMessage: string | null;
    /** 自動公開の系列の状態。系列が無ければnull */
    runStatus: string | null;
    runActive: boolean;
    /** mainへのマージ条件を待っている理由（系列が`merging`の間だけ） */
    waitMessage: string | null;
    waitStalled: boolean;
    stopMessage: string | null;
  } | null;
  /** 最新の公開準備（正式バンプ・最終検証）。無ければnull */
  finalization: {
    status: string;
    failureReason: string | null;
    updatedAt: string;
    /** この公開準備で確定した版（適用済みのときだけ。`v`なし）。古い応答には無い（#5788） */
    version?: string | null;
  } | null;
  /** 稼働確認が止まった理由の短い名前。止まっていなければnull */
  productionStopLabel: string | null;
  /** 本番公開の全自動が動いている。指摘の扱い・公開承認を利用者の番にしない */
  autoPublishActive?: boolean;
  /** 本番公開の全自動の対象（停止中も含む）。公開承認の工程を出さない */
  autoPublish?: boolean;
  autoPublishStopReason?: string | null;
  /** 全自動が動いたまま、候補の修正が待っても進まず止まっている（#5773・#5782） */
  stalledFix?: { issueNumber: number; reason: string | null } | null;
  /** 直前に取り消された候補（作り直しの元）。この候補の進捗には数えない */
  predecessor: { sequence: number; cancelReason: string | null } | null;
  /**
   * 適用済みのrevisionで候補へ取り込んだ作業PR（#5103）。初回の凍結後に取り込んだ修正をブランチ画面の
   * 「リリース候補」へ数えるための証拠。要求しただけ・適用失敗のrevisionは含めない。
   * `currentHeadShas`は、この記録が支える候補PRの先端（最新の適用済みrevisionのheadと、公開準備後の最終head）。
   * 候補PRの現在のheadがこれに無ければ、記録は古いので使わない
   */
  importedPrs?: { number: number; revision: number }[];
  currentHeadShas?: string[];
  /** 記録の最終更新（ISO8601） */
  updatedAt: string;
};

/** 公開PRに付ける公開の記録の状態（#5900）。`your_turn`の理由は公開画面に出るものと同じ */
export type PullRequestPublicationState = {
  status: "running" | "your_turn";
  reason: string | null;
  reasonKind: string | null;
};

export type PullRequestSummary = {
  /** 一覧のkey・選択状態に使う識別子（`<owner>/<repo>#<番号>`） */
  id: string;
  repositoryFullName: string;
  repositoryPrivate: boolean;
  number: number;
  title: string;
  htmlUrl: string;
  authorLogin: string;
  draft: boolean;
  /** open（マージ待ち）かclosed（マージ済み・却下）か */
  state: "open" | "closed";
  /** マージ済みか。`state`がclosedのときだけtrueになりうる */
  merged: boolean;
  /**
   * マージされた時刻（ISO8601）。マージされていなければnull。
   *
   * 「どのリリースに乗ったか」の判定に使う（#1455）。作業PRがdevelopへ入った時刻と、
   * develop→mainのリリースPRがマージされた時刻を比べれば、追加のAPI呼び出し無しに
   * 「その変更がどのバージョンで本番へ出たか」が分かる。
   */
  mergedAt: string | null;
  baseRef: string;
  headRef: string;
  /**
   * headコミットのSHA（#3172）。自動レビューの判定が「いまの中身に対するものか」を
   * 突き合わせるために持つ。
   *
   * **一覧・詳細のどちらの経路もPR本体のレスポンスを受け取っている**ので、これを持つことで
   * GitHub APIの消費は増えない（`reviewVerdict`と同じ立場）。
   */
  headSha: string;
  kind: PullRequestKind;
  /** headブランチ名・タイトル・本文から推定した対応Issue番号。特定できなければnull */
  linkedIssueNumber: number | null;
  /**
   * このPRが参照しているIssue番号を確度の高い順に並べたもの（#1455）。先頭は
   * `linkedIssueNumber`と同じで、2件目以降は1本のPRで複数のIssueを扱った場合の残り。
   * **本文の`#番号`には単なる言及も混ざる**ため、2件目以降は「関連」として扱う。
   */
  linkedIssueNumbers: number[];
  /** GitHubのAuto-mergeが有効か（＝CI通過後に自動でマージされる見込みか） */
  autoMergeEnabled: boolean;
  /**
   * 対応Issue（`linkedIssueNumber`）に`00.check-user`が付いているか。対応Issueを特定できない
   * 場合・DBキャッシュに無い場合は`false`。
   *
   * develop向けPRを「自動マージしてよい」「ユーザーのマージが必要」のどちらかへ確定させるのは
   * `claude-review-develop.yml`（`risk-check` → `auto-merge`）と、その経路を持たないリポジトリ
   * 向けの保険（`reusable-issue-labels.yml`の`develop-pr-opened`。#1470）で、どちらも結論を
   * **PRではなく対応Issueの`00.check-user`**として書く。PR画面はこれを合流させて
   * 「ユーザーのマージが必要です」を出す（#1469。判定は`requiresUserMerge`）。
   */
  linkedIssueCheckUser: boolean;
  /**
   * 対応Issueの`00.check-user`が付いている理由（`01.check-*`。#1490）。理由ラベルが
   * 配られていないリポジトリ・`00.check-user`が付いていない場合は`null`で、そのときは
   * `linkedIssueCheckUser`だけを見る従来の判定へフォールバックする（`requiresUserMerge`）。
   */
  linkedIssueCheckReason: CheckUserReason | null;
  /** headコミットのcheck-runsを集約したCI状態。closedなPRでは取得せず`unknown` */
  ciState: CiState;
  /**
   * CIの内訳（ジョブ単位の進み具合・所要時間）を開くためのrun id（#2777）。読めなければnull。
   *
   * **CI状態と同じ1回のGraphQLに含まれる`detailsUrl`から取り出しているだけ**なので、
   * これを持ってもGitHub APIの消費は増えない。nullのときは内訳を出さず、従来どおり
   * CI状態のバッジだけを出す。
   */
  ciRunId: number | null;
  /**
   * CIの内訳に並べるチェック一覧（#2777）。CI状態のバッジと**同じ母集団**で、
   * CI状態と同じ1回のGraphQLから作っているためGitHub APIの消費は増えない。
   *
   * **`ciRunId`の実行のジョブで代用しない。** mainへのリリースPRでは`ci.yml`のほかに
   * `version-tag-check.yml`のジョブもCI状態に入るため、run 1本ぶんだけを並べると
   * 「バッジは失敗・内訳は全部成功」という食い違いを作れる。
   */
  ciChecks: PullRequestCiCheck[];
  /**
   * 自動マージ可否の判定（`claude-review-develop.yml`）の進み具合（#1968）。
   *
   * **CI状態（`ciState`）とは別の軸。** 判定のcheck-runは#1799でCI状態の集約から外して
   * あるため、判定が走っている最中でも`ciState`は`success`になる。`pending`のあいだは
   * 「developへマージしてよいか」がまだ決まっていないので、画面のマージボタンを押せなく
   * する（`isMergeJudgementPending`）。CI状態と同じ1回のGraphQLで取れるため、
   * これを持つことでGitHub APIの消費は増えない。
   */
  mergeJudgement: MergeJudgement;
  /**
   * baseブランチとのコンフリクトの有無（#1742）。`false`＝コンフリクトあり・`true`＝マージ可能・
   * `null`＝GitHubが判定中（非同期に計算される）か、そもそも取得していない（draft・closed）。
   *
   * **`null`を「コンフリクトなし」として扱わない。** 判定が出るまではコンフリクトの表示も
   * 自動解消ボタンも出さないという意味で、`repairKindsFor`もその方針で書かれている。
   * CI状態と同じ1回のGraphQLで取るため、これを持つことでGitHub APIの消費は増えない。
   */
  mergeable: boolean | null;
  /**
   * GitHubの`mergeable_state`（`behind`＝マージ先の最新を取り込んでいない・`dirty`・`clean`等。#4626）。
   * **詳細（`/api/pull-requests/detail`）だけが載せる**ので省略可能で、無ければ`behind`とは扱わない。
   */
  mergeableState?: string | null;
  /**
   * マージ先で必須のチェックのうち、headでまだ成功していないもの（#4884）。**詳細だけが、
   * `mergeableState`が`blocked`のときに載せる**。省略・nullは「調べていない・読めなかった」で、
   * 空配列は「必須チェックはすべて成功」。代表状態はこれが空でなければ「マージ可能」にしない。
   */
  unmetRequiredChecks?: UnmetRequiredCheck[] | null;
  /**
   * 自動修復ワークフローが対象リポジトリに置かれているか（#1960）。修復ボタンを出す種類
   * （`repairKindsFor`の結果）ごとに持つ。
   *
   * **判定するのはボタンを出すPRだけ**なので、ボタンが出ないPR（CIが通っている・closed・draft）
   * では`{}`になる。`{}`のキーが無い種類は「押せる」扱い（`isRepairWorkflowMissing`）。
   * これが`false`の種類は押しても`workflow_dispatch`が404になるため、画面側で無効化する。
   */
  repairWorkflowAvailability: RepairWorkflowAvailability;
  /**
   * このPRの自動修復がいま走っているか（#2072）。走っていなければnull。
   *
   * **CI状態（`ciState`）・コンフリクト（`mergeable`）とは別の軸。** CIが失敗したまま
   * 修復が走っている時間帯があり、そこを「チェック失敗」だけで見せると、放っておけば
   * 片付くのか自分で直すのかが判断できない（それがこのIssueの起点）。
   *
   * 材料はGitHubではなくissue-deckのDB（`PullRequestRepairRun`）で、走っている
   * ワークフロー自身が報告する。**GitHub APIからは引けない**理由は
   * [`lib/github/pull-request-repair-run.ts`](../lib/github/pull-request-repair-run.ts)を参照。
   */
  repairRun: PullRequestRepairRunSummary | null;
  /**
   * 自動修復系列（`PullRequestAutoRepairLoop`。#3978）の状態（#4015）。系列が無い・完了済みなら
   * 無い。**一覧（`/api/pull-requests`）だけが載せる**ので省略可能で、無いことは「系列なし」と
   * 同じ扱い。ブランチ画面の「再検証待ち」「停止（理由）」の材料。
   */
  autoRepair?: PullRequestAutoRepairSummary | null;
  /**
   * 本番公開後のdevelop同期PR（`release-sync/*`）への、巡回の直近の自動マージ判定（#5081）。`auto`は巡回が
   * 自動でマージする（条件の成立待ちを含む）、`held`は人の対応が要る。判定がまだ無い・HEADが変わったときは無い
   */
  developSyncAutoMerge?: { status: "auto" | "held"; reason: string } | null;
  /**
   * 対応Issueが、いま動いている「修正を自動で続ける」（リリース完了系列）の修正Issueのとき、その系列が見ている候補（#5138）。
   * 系列が止まって付けた確認待ちが残っていても、動いている間は人の確認待ちとして見せない。一覧だけが載せる
   */
  releaseAutoFix?: { candidatePrNumber: number } | null;
  /**
   * 新方式の公開PR（`release/<番号>`→main。#5713）のとき、進行中の公開の記録（`Publication`）の状態（#5900）。
   * 進行中・あなたの番の記録が無ければnull。一覧・詳細だけが載せる。表示の正は公開画面で、ここは
   * マージ待ちへ出すか・代表状態を何と出すかの材料
   */
  publication?: PullRequestPublicationState | null;
  /**
   * 現在のHEADに対する、エージェント別（Codex等）のAIレビュー（`PR_REVIEW`ジョブ。#4024）。
   * ジョブが無ければ無い。**一覧だけが載せる**ので省略可能。Claudeのレビューは`reviewVerdict`・
   * `mergeJudgement`から読むためここには入らない。
   */
  agentReviews?: PullRequestAgentReview[];
  /**
   * このPR1本ぶんの自動レビュー判定（#2843）。PR本文の`## 検証結果`から読む。記録が無ければnull。
   *
   * **本文は一覧・詳細のどちらの経路も既に受け取っている**ので、これを持ってもGitHub APIの
   * 消費は増えない（`lib/github/pull-request-review-verdict.ts`）。マージ確認ダイアログで
   * 「押す前に判定を読む」ために使う。
   */
  reviewVerdict: PullRequestReviewVerdict | null;
  /**
   * リリースPR（develop→main）の本文に載っている検証結果の表（#2843）。main宛以外ではnull。
   *
   * **レビューコメントの本文（`reviewBody`）は落として渡す。** PR一覧は全リポジトリぶんを
   * 1つの応答で返すため、指摘の本文まで載せると応答が数十KB膨らむ。本文を読むのは
   * PR詳細のパネル（`VerificationSummaryPanel`）の役割で、そちらは詳細APIの本文から
   * 読み直している。
   */
  releaseVerification: ReleaseVerification | null;
  /**
   * リリースPRの統合検証・全体AIレビューの状態（#4349）。リリースPR以外・記録を読めなかった
   * 場合はnull／省略で、その場合は枠自体を出さない（成功と推測しない）。DBの記録を引くだけで
   * GitHub APIの消費は増えない。
   */
  releaseChecks?: PullRequestReleaseChecks | null;
  /**
   * iOS事前検証（#4138）の結果と検証したSHA（#4602）。**開いているリリース候補PRだけ**に、
   * ブランチ画面の「iOS検証中」表示のために追加で引く（通常PRは引かない。接続のノード数が
   * PR件数×コミット窓になり、10秒間隔の一覧の消費を押し上げるため）。引いていない・対象外・
   * 取得失敗は未定義かnullで、その場合は「iOS検証中」を出さない（推測しない）。
   * PR詳細（`GET /api/pull-requests/detail`）も、openかつdraftでないPRで引き、チェック欄の「iOS」に出す（#4882）
   */
  iosPrecheck?: IosPrecheckSummary | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * PR1件が本番へ届いたか（#1814）。`GET /api/pull-requests/deploy-status`が返す。
 *
 * - `develop-only` … developへは入ったが、まだmainへ運ばれていない（本番未反映）
 * - `waiting` … mainへ入ったが、そのデプロイ実行がまだ現れていない
 * - `running` … `deploy.yml`が実行中
 * - `deployed` … デプロイが成功した（＝ここで初めて「本番反映」と言ってよい）
 * - `failed` … デプロイが失敗した（**mainには入ったが本番には出ていない**）
 *
 * 判定できない場合（未マージ・`deploy.yml`が無い・取得した範囲より古いPR）は状態そのものが
 * `null`になり、画面は何も出さない。**間違った状態を出すより「何も言わない」方がよい**
 * （ブランチ画面の`BranchFlowDeployState`と同じ方針。#1579）。
 */
export type PullRequestDeployStatusKind =
  | "develop-only"
  | "waiting"
  | "running"
  | "deployed"
  | "failed";

export type PullRequestDeployStatus = {
  kind: PullRequestDeployStatusKind;
  /** 本番へ運んだ（運ぼうとしている）リリースの版。タイトルから取れなければnull */
  version: string | null;
  /** 運んだリリースPRの番号。特定できなければnull */
  releasePullRequestNumber: number | null;
  /** デプロイ実行のログURL。実行がまだ無い（`waiting`・`develop-only`）場合はnull */
  deployRunUrl: string | null;
};

export type PullRequestDeployStatusResponse = {
  /** 判定できなければnull */
  status: PullRequestDeployStatus | null;
  /** 取得時刻（ISO8601） */
  fetchedAt: string;
};

/**
 * Issue画面の「対応PR」1件ぶんの情報（#1339）。
 *
 * 1つのIssueに複数のPRがぶら下がりうるため、Issue画面はこれを配列で持つ。
 * `PullRequestSummary`（PR一覧・PR詳細向け）は作者・base/head・Auto-merge等まで持つが、
 * Issue画面が要るのは「どのPRか・マージできるか」だけなので別の型にしている。
 * CI状態も`PullRequestSummary`の`CiState`ではなく、マージボタンと同じ
 * `PullRequestCiStatus`（`lib/github/pull-request-ci.ts`）に揃える。
 */
export type IssuePullRequest = {
  number: number;
  htmlUrl: string;
  title: string;
  /** open（マージ待ち）かclosed（マージ済み・却下）か */
  state: "open" | "closed";
  draft: boolean;
  /** マージ済みか。`state`がclosedのときだけtrueになりうる */
  merged: boolean;
  /** マージ先ブランチ（#4223）。マージ済みPRがdevelopまでなのかmainまで届いたのかの判定に使う */
  baseRef: string;
  /**
   * headコミットのCI状態。openかつdraftでないPRでのみ取得し、それ以外はnull
   * （closedやdraftでCIを見ても判断に使わないため、1リクエストを使わない）
   */
  ciStatus: PullRequestCiStatus | null;
  /**
   * 自動マージ可否の判定の進み具合（#1968）。`ciStatus`と同じくopenかつdraftでないPRでのみ
   * 取得し、それ以外は`unknown`。`pending`のあいだはIssue画面のマージボタンを押せなくする。
   */
  mergeJudgement: MergeJudgement;
  /**
   * baseブランチとのコンフリクトの有無（#2145）。意味は`PullRequestSummary.mergeable`と同じで、
   * `false`＝コンフリクトあり・`true`＝マージ可能・`null`＝GitHubが判定中か未取得（draft・closed）。
   *
   * **`null`を「コンフリクトなし」として扱わない。** CI状態と同じ1回のGraphQLから取れるため、
   * これを持つことでGitHub APIの消費は増えない。
   */
  mergeable: boolean | null;
  /**
   * このPRの自動修復がいま走っているか（#2145）。走っていなければnull。意味は
   * `PullRequestSummary.repairRun`と同じで、材料もGitHubではなくissue-deckのDB
   * （`PullRequestRepairRun`）。
   *
   * **CI状態・コンフリクトとは別の軸。** コンフリクトしたまま自動解消が走っている時間帯を
   * 「コンフリクトあり」だけで見せると、放っておけば片付くのか自分で直すのかが判断できない。
   */
  repairRun: PullRequestRepairRunSummary | null;
  /** headブランチ名・タイトル・本文から推定した対応Issue番号。特定できなければnull */
  linkedIssueNumber: number | null;
  /**
   * このIssueを閉じるPRか、途中PRか（#3334）。PR本文の`<!-- issue-deck-pr-role:… -->`
   * マーカーから読む（`lib/github/pull-request-role.ts`）。書かれていなければnull
   * （マーカー導入前のPR・このリポジトリの運用に従っていないPRを含む）。
   */
  role: PullRequestRole | null;
  /**
   * このPRの自動レビュー判定（#2843）。意味は`PullRequestSummary.reviewVerdict`と同じで、
   * 材料も同じPR本文。Issue画面のマージ確認にも同じ判定を出すために持つ。
   */
  reviewVerdict: PullRequestReviewVerdict | null;
  /**
   * headコミットのSHA（#3172）。意味は`PullRequestSummary.headSha`と同じ。
   * **同じ判定が画面によって鮮度つき・鮮度なしで出ないように、こちらにも持たせる。**
   */
  headSha: string;
  /**
   * iOS事前検証（`issue-deck/ios-precheck`。#4138）の結果と検証したSHA（#4140）。openかつdraftで
   * ないPRでのみ引き、PRの直近のコミットのどれにもstatusが無ければnull（対象外・未依頼）。
   * **CI状態（`ciStatus`）とは別の軸**で、CIの集約には数えない（`lib/github/check-rollup.ts`）。
   */
  iosPrecheck: IosPrecheckSummary | null;
};

export type IssuePullRequestListResponse = {
  pullRequests: IssuePullRequest[];
};

/**
 * 一覧APIが取りに行く母集団（#1312）。
 *
 * `open`はマージ待ちのPRだけ、`all`はそこへクローズ済み（マージ済み・却下）を直近ぶんだけ足す。
 * クライアント側のビュー（処理中・完了）はどちらも`open`の結果を絞るだけなので、
 * ビューを切り替えてもGitHub APIを叩き直さない。
 */
export type PullRequestListScope = "open" | "all";

/**
 * 左メニューの「Pull Request」セクションで選べる状態別ビュー（#1312）。
 *
 * - `all` … openなPRの全件
 * - `in-progress` … CIの結果待ち（ドラフト・CI状態不明を含む）と、CI通過後に自動マージ可否の
 *   判定が動いているPR（Claudeのレビュー中など。#2283）。待つしかないPR
 * - `completed` … CIも判定も終わったopenなPR（マージできる）と、CIが失敗しているPR
 *   （判定中でもここに残す。#2283）。手を動かすべきPR。
 *   画面上の表示名は「マージ待ち」（#2120）。idを変えると`prview=completed`のURLが切れるため、
 *   ここは`completed`のままにしてある
 *
 * `in-progress`と`completed`でopenなPRを過不足なく二分する。
 */
export type PullRequestViewId = "all" | "in-progress" | "completed" | "release";

export type PullRequestListResponse = {
  pullRequests: PullRequestSummary[];
  /** 取得時刻（ISO8601）。一覧のヘッダーに「最終更新」として表示する */
  fetchedAt: string;
  /**
   * 取得に失敗したリポジトリのfullName。1件の失敗で一覧全体を落とさず、
   * 「取れていないリポジトリがある」ことだけを画面に出すために返す。
   */
  failedRepositories: string[];
};

/** PR詳細のタイムラインに並ぶ1件の種別 */
export type PullRequestEventKind =
  /** 会話タブのコメント（`gh pr comment`・画面からの投稿・botの通知） */
  | "comment"
  /** レビューの送信（Approve・変更要求・総評コメント） */
  | "review"
  /** 差分の行に紐づくレビューコメント */
  | "review-comment";

/** レビューの結果。GitHubの`state`（APPROVED等）を画面表示用に正規化したもの */
export type PullRequestReviewState = "approved" | "changes_requested" | "commented" | "dismissed";

/**
 * 会話コメント・レビュー・レビューコメントを同じ形に均した1件。取得元のエンドポイントは
 * 3つに分かれるが、画面では「PRで何が起きたか」を時系列に1本で読みたいため統合する。
 */
export type PullRequestEvent = {
  /** 種別ごとにID空間が別なので、種別を接頭辞に付けて一意にする（例: `comment-123`） */
  id: string;
  kind: PullRequestEventKind;
  authorLogin: string;
  body: string;
  createdAt: string;
  /** `review`のときのみ。Approveと変更要求を区別して表示する */
  reviewState: PullRequestReviewState | null;
  /** `review-comment`のときのみ。指摘対象のファイルパス */
  path: string | null;
  /** `review-comment`のときのみ。指摘対象の行。差分が古くなり特定できない場合はnull */
  line: number | null;
};

/**
 * PR1件の詳細。
 *
 * 元々は「タイトル・ブランチ・CI状態など一覧が既に持っているものは返さない」設計だったが、
 * 画面内のリンクから直接PRを開けるようにした結果、一覧に載っていないPR（マージ済み・
 * クローズ済み）を開く経路ができた（#1260）。その場合はヘッダーを描く材料が無いため、
 * `summary`をあわせて返す。一覧から開いた場合は一覧の項目を優先して使うので、
 * 表示が遅れることはない。
 */
export type PullRequestDetail = {
  /** 一覧の項目と対応づける識別子（`<owner>/<repo>#<番号>`） */
  id: string;
  /** ヘッダー表示用のPR情報。一覧を経由せず開いた場合はこれだけが手掛かりになる */
  summary: PullRequestSummary;
  /**
   * 取得時刻（ISO8601）。ヘッダーに出す`summary`を一覧の項目と詳細のどちらから採るかの
   * 判定に使う（新しい方を採る。#1578）。一覧の`fetchedAt`と同じくサーバー側の時刻。
   */
  fetchedAt: string;
  /** PRの本文。未記入なら空文字 */
  body: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: number;
  /** 時系列（古い順）に並べたコメント・レビュー */
  events: PullRequestEvent[];
  /**
   * ユーザーのマージが必要な理由（#4088）。`requiresUserMerge`なPRでだけ入り、それ以外は`null`。
   * 理由の出所は対応Issueの理由コメント・ラベル（`resolveMergeCheckReasons`）で、リリースPRは固定文。
   * 省略されうるのは、この項目を持たない古いレスポンスを読んだ場合のため。
   */
  userMergeReasons?: MergeCheckReasons | null;
  /**
   * レビュー指摘への対応パネルの材料（#4482）。要修正・要確認のレビュー判定が付いた、
   * Issueに紐づくopenなPRでだけ入る。それ以外・古い応答では省略またはnull。
   */
  reviewResponse?: PullRequestReviewResponseContext | null;
  /** 現在のレビュー判定への「確認済み・対応済み」の記録（#5159）。無ければnull・古い応答では省略 */
  reviewAcknowledgement?: PullRequestReviewAcknowledgement | null;
  /**
   * 対応Issueの`00.check-user`で自動マージが止まっているときの直接原因（#5080）。理由が`merge`以外の
   * 確認待ちで止まっているopenなPRでだけ入り、それ以外・古い応答では省略またはnull。
   */
  stopCause?: PullRequestStopCause | null;
};

/**
 * 現在のレビュー判定に対する「確認済み・対応済み」の記録（#5159）。PR単位で、レビューしたshaに紐付く。
 * 追いコミットで再レビューされると別のshaになり、前の記録は効かなくなる。
 */
export type PullRequestReviewAcknowledgement = {
  sha: string;
  /** 記録した人のGitHubログイン。取得できなければnull */
  recordedBy: string | null;
};

export type PullRequestReviewResponseContext = {
  /** 依頼を渡す先のIssue */
  issueNumber: number;
  /** そのIssueがローカルセッションで対応中（11.local）か。dispatchが反応しないため依頼を送れない */
  linkedIssueLocal: boolean;
  /**
   * `linkedIssueLocal`のとき、そのIssueで生きている（`ALIVE`の）ローカルセッションがあるか（#5160）。
   * `false`なら11.localは作業を終えたセッションの外し忘れとみなし、外す案内を出す。
   * 確かめられなかった・11.localが無い・古い応答ではnullまたは省略
   */
  linkedIssueSessionAlive?: boolean | null;
  /** そのIssueがクローズ済みか。dispatchは閉じたIssueへの`@claude`をskipするため依頼を送れない */
  linkedIssueClosed?: boolean;
  /** 現在のHEADに対して既に出ている修正依頼。無ければnull */
  currentFixRequest: { commentUrl: string | null; createdAt: string } | null;
  /** 現在のHEADへの依頼が実行前に中止された・失敗した場合（#4639）。画面から同じ依頼を再送できる */
  interruptedFixRequest?: {
    kind: "aborted" | "failed";
    reason: string;
    requestUrl: string | null;
    resultUrl: string | null;
  } | null;
  /** 現在のHEADへの依頼に、pushせず「変更不要」と回答された場合（#6113） */
  noChangeFixReply?: { replyUrl: string | null; createdAt: string } | null;
  /** Issueのコメントを読めず、依頼済みかを確かめられなかった */
  fetchFailed: boolean;
  /**
   * 「Issueのセッションで直す」の送り先（#5493）。そのIssueのセッションの記録から決める。
   * 確かめられなかった・古い応答ではnullまたは省略（ボタンを出さず従来の案内にする）
   */
  reviewFixRoute?: ReviewFixSessionRoute | null;
};

/**
 * 「Issueのセッションで直す」の送り先（#5493。判定は`src/lib/dispatch/review-fix-session.ts`）。
 * - `session` … 動いているセッションへ固定の1行を送る
 * - `resume` … 終了したセッションを同じホスト・エージェントで再開する
 * - `launch` … 記録が無いので、対応できるホストで新しく起動する
 */
export type ReviewFixSessionRoute =
  | { kind: "session"; host: string }
  | { kind: "resume"; host: string; agent: AgentId }
  | { kind: "launch" };

/**
 * 変更ファイルの種別（#1987）。GitHubの`status`（`added`・`modified`ほか）を、画面に出す
 * 4種類へ寄せたもの。`copied`・`changed`のように滅多に出ない値まで別扱いにしても
 * 読む側の判断は変わらないため、`modified`（変更）へ寄せる。
 */
export type PullRequestFileChange = "added" | "modified" | "removed" | "renamed";

/** PRで変更されたファイル1件（#1987） */
export type PullRequestFile = {
  /** 変更後のパス。削除されたファイルは削除前のパス */
  path: string;
  change: PullRequestFileChange;
  additions: number;
  deletions: number;
  /** GitHubでそのファイルを開くURL */
  blobUrl: string;
  /** `renamed`のときのみ、変更前のパス。それ以外はnull */
  previousPath: string | null;
};

/**
 * マージ確認ダイアログに並べる「このマージに含まれる変更」1件（#2080）。
 *
 * - `issue` … developへ入った作業PR（`issue-<番号>`ブランチ）
 * - `version-bump` … バージョンバンプPR（`release/vX.Y.Z`）。利用者から見た変更ではない
 * - `commit` … マージコミットへ畳めなかったコミット（squash運用のリポジトリ、またはマージコミットの
 *   運用に混ざったsquashのPR。#3339）
 */
export type PullRequestChangeKind = "issue" | "version-bump" | "commit";

export type PullRequestChange = {
  /** 一覧のkeyに使う識別子（コミットのSHA） */
  id: string;
  /** developへ入ったPRの番号。マージコミットから取れなければnull */
  pullRequestNumber: number | null;
  /** そのPRの対応Issue番号（ブランチ名`issue-<番号>`から）。取れなければnull */
  issueNumber: number | null;
  /** 画面に出す見出し。対応Issueのタイトル→PRのタイトル→コミットの件名の順で決まる */
  title: string;
  kind: PullRequestChangeKind;
};

export type PullRequestChangeListResponse = {
  /** 新しい順 */
  changes: PullRequestChange[];
  /** 取得できたコミット数（打ち切っている場合は上限値） */
  commitCount: number;
  /**
   * 1ページの上限で打ち切ったか（#2080）。trueのときは画面に「一部である」旨を出し、
   * 残りはGitHubで見てもらう（`PullRequestFileListResponse.truncated`と同じ方針）。
   */
  truncated: boolean;
  /**
   * マージ先（main）の現在の版（#3260。例: `1.0.12`）。リリースPRの「どの版から上げるか」に使う。
   * mainの`package.json`から読めないリポジトリ（`version.json`型など）と、読み取りに失敗したときはnull。
   */
  previousVersion: string | null;
};

export type PullRequestFileListResponse = {
  files: PullRequestFile[];
  /**
   * 1ページの上限で打ち切ったか（#1987）。trueのときは画面に「先頭100件」である旨を出し、
   * 残りはGitHubで見てもらう。
   */
  truncated: boolean;
};

/**
 * 変更ファイル一覧の各行にある「差分を表示」を押したときの応答（#3383）。
 *
 * `patch`が`null`のときは、対象ファイルがバイナリ・差分が大きすぎるなどでGitHubが省略した
 * ケースで、画面はGitHubへの誘導に倒す。
 */
export type PullRequestFileDiffResponse = {
  patch: string | null;
};

/**
 * 本番マージ確認ダイアログの6チェック（#4305・#4366）で、PRごとに追加取得する個別PRのCIの記録。
 * `none`は取得できたがチェックが1件も無い、`unavailable`は取得に失敗した（成功とは扱わない）
 */
export type ReleaseChangeCiCheck = {
  state: "success" | "pending" | "failure" | "none" | "unavailable";
};

/** 起動確認ダイアログの「今回反映する内容」の1行（PR単位。#4201） */
export type ReleaseChangePullRequest = {
  number: number;
  /** PRのタイトル（マージコミットの本文・squashコミットの件名から） */
  title: string;
  /** ブランチ名`issue-<番号>`から取れた対応Issue。取れなければnull（補足にだけ使う） */
  issueNumber: number | null;
  isVersionBump: boolean;
  /**
   * PR本文の`## 検証結果`から読んだ自動レビュー判定（PR作成時に記録済み）。記録が無ければnull。
   * バージョンバンプPRはレビューの対象ではないので常にnull
   */
  review: PullRequestReviewVerdict | null;
  /** そのPRの最新コミット。判定時点のコミットと突き合わせる鮮度の表示に使う。取れなければnull */
  prHeadSha: string | null;
  /** 本文を取得できなかった。**「記録なし」（`review: null`）とは別物**で、画面は取得不可と出す */
  reviewUnavailable: boolean;
  /**
   * 5チェック用の追加取得（#4305）。`include=merge-checks`を指定した呼び出し（本番マージ確認
   * ダイアログ）だけに付く。無ければ未取得で、他の画面の応答・コストは変わらない
   */
  mergeChecks?: { ci: ReleaseChangeCiCheck };
  /**
   * このPRを指摘の対象にした修正系列の修正PRが、同じ一覧へ取り込まれている（#5175）。
   * **個別判定の解消を断定する根拠ではない**（全体レビュー指摘の関連PRの紐づきだけ）ので、判定・件数は変えず補足にだけ使う
   */
  fixedBy?: { fixPrNumber: number; fixIssueNumber: number };
};

/** PR番号を特定できなかったコミット */
export type ReleaseChangeCommit = {
  sha: string;
  title: string;
};

export type ReleaseChangeListResponse = {
  /** 新しい順 */
  pullRequests: ReleaseChangePullRequest[];
  unknownCommits: ReleaseChangeCommit[];
  /**
   * 差分の範囲。`develop`は`main...develop`の現在の差分、`release-pr`は作成済みリリースPRの
   * 固定された範囲（作成後にdevelopへ入った変更は含まない）
   */
  source: "develop" | "release-pr";
  /** 差分の取得時点の終端コミット（短縮SHA）。表示と操作の対象を突き合わせる目印 */
  headSha: string | null;
  /** 1ページの上限で打ち切ったか */
  truncated: boolean;
  /**
   * 前のリリースでmainへ取り込み済み（cherry-pick）のため一覧から外したPR番号（#5469）。
   * developの元のマージがこの範囲に残っていても、変更はすでにmainに入っている
   */
  releasedByPick?: number[];
};
