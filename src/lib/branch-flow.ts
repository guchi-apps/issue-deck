import { getDeviceBuildRepository } from "@/lib/device-build-repos";
import { isRcReleaseCandidateHeadRef, isReleaseCandidateHeadRef } from "@/lib/release-branch";
import {
  findCarryingRelease,
  isHotfixPublishPullRequest,
  isPublishBranch,
  isPublishPullRequest,
  publishReapplyTitle,
} from "@/lib/publish-flow/branch";
import { isDevelopSyncHeadRef } from "@/lib/release-develop-sync";
import { CHECK_USER_LABEL, MANUAL_STEP_LABEL } from "@/lib/github/approval-labels";
import type { ManualStepReadinessMap } from "@/lib/manual-step-attention";
import { formatManualStepReference } from "@/lib/manual-step-prerequisites";
import { isAskRepoQuestionIssue } from "@/lib/github/ask-claude";
import { isCodeReviewIssue } from "@/lib/github/code-review";
import type { ReleaseMergeTarget } from "@/lib/github/release-button-status";
import { resolveProgressStatus, type ProgressStatusKey } from "@/lib/issue-progress";
import {
  classifyPullRequest,
  extractLinkedIssueNumber,
  isMergeJudgementPending,
} from "@/lib/pull-request-list";
import { resolveReleaseStageBadges } from "@/lib/release-stage-badges";
import {
  isReleaseJourneyMerged,
  isReleaseJourneyNeedingUser,
  resolveReleaseJourney,
  type ReleaseJourney,
} from "@/lib/release-journey";
import { summarizePullRequestHealth, type PullRequestHealthSummary } from "@/lib/pull-request-health";
import { describeProductionSuspension } from "@/lib/release-verification-config";
import {
  isReleaseCandidateClear,
  resolvePullRequestReleaseVerification,
} from "@/lib/release-candidate-status";
import type {
  BranchComparison,
  BranchFlowDeployRun,
  BranchFlowDeviceBuild,
  BranchFlowDeployState,
  BranchFlowIssuePriority,
  BranchFlowIssueRef,
  BranchFlowIssueTracking,
  BranchFlowLane,
  BranchFlowLaneStatus,
  BranchFlowManualStep,
  BranchFlowReleaseGroup,
  BranchFlowReleaseState,
  BranchFlowRepository,
  BranchFlowRepositorySummary,
  BranchFlowStartedIssue,
  ReleaseBlockedReason,
  RepositoryBranchStatus,
  RepositoryDeployStatus,
} from "@/types/branch-flow";
import type { PullRequestSummary } from "@/types/pull-request";

/** issue-deckのブランチ運用モデルの幹（docs/multi-agent/branching.md） */
export const MAIN_BRANCH = "main";
export const DEVELOP_BRANCH = "develop";

/**
 * `main`へ直接マージされた作業をまとめる束のkey（#2911）。
 *
 * リリースPRが運んだ束（`release-<番号>`）とは違い、**版を持たない**。画面はこのkeyを見て
 * 見出しを「mainへマージ済み」にする（`v◯`とも「リリース済み」とも言えないため）。
 */
export const MERGED_TO_MAIN_GROUP_KEY = "merged-to-main";

/**
 * まだdevelopへ入っていない＝作業ブランチが生きているはずの進捗（#1455）。
 *
 * `ready`・`planning`はまだブランチが無くて当然、`develop`以降はマージ済みなので、
 * ブランチの有無を確かめる意味があるのはこの2つだけ。
 * **使うのはブランチ存在確認（`GET /api/branch-flow`）だけ**で、「ブランチもPRも見つからない
 * Issue」の抽出は`ORPHAN_ISSUE_PROGRESS_SET`が別に持つ（#2386）。**この定数は狭めない**
 * ——`implementation`を外すと、実装中のIssueのブランチを問い合わせなくなり、
 * 「ブランチは上がっているがPRがまだ無い」レーンが丸ごと消える。
 */
export const ACTIVE_ISSUE_PROGRESS_STATUSES: readonly ProgressStatusKey[] = [
  "implementation",
  "develop-pr",
];

/**
 * 「ブランチもPRも見つからないIssue」として警告する進捗（#2386）。
 *
 * **`implementation`（実装中）は含めない。** 「実装を開始」を押した時点でStatusは実装中になり、
 * 作業ブランチがGitHubへ現れるのは最初のpushからなので、**押した直後のIssueは必ずこの状態を
 * 通る**。そこを異常として警告すると、起動したセッションのぶんだけ毎回琥珀の枠が出る。
 * 実装中でまだブランチが無いIssueは、上流の「着手中」（`collectStartedIssues`）が
 * 破線の丸で普通に出すので、隠しているわけではない。
 *
 * 残った`develop-pr`は、PRが開いたと報告されているのにそのPRが画面のどこにも無い状態で、
 * これは今も異常（`issue-<番号>`をheadとするPRが取得範囲に無い）。
 *
 * **平時はほぼ空になる集合**で、それを承知で残している。`Implementation` → `Develop PR`は
 * pushとPR作成をトリガーに`issue-labels.yml`が報告するため、この進捗のIssueはほぼ必ずPRを
 * 持つ。枠ごと畳まないのは、取得済みPRの範囲外・報告だけ進んだといった例外を検知する口を
 * 残すため（出たときは実際に見るべき状態になっている）。
 */
const ORPHAN_ISSUE_PROGRESS_SET: ReadonlySet<ProgressStatusKey> = new Set<ProgressStatusKey>([
  "develop-pr",
]);

/**
 * ユーザーが「実装を開始」を押して動き出した進捗（#2386）。
 *
 * **`ready`（未着手）は含めない。** ここに`ready`を入れていたころ（#1704の「実装予定」）は、
 * 畳んだ1行の件数がバックログ全体の大きさになり、見ても何も起こせなかった。数えたいのは
 * 「いま何本走っているか」なので、実行ボタンを押した後の2状態だけにする。
 *
 * **ブランチの存在確認（`ACTIVE_ISSUE_PROGRESS_STATUSES`）には足さない。** `planning`は
 * ブランチが無いのが正常で、名指しで問い合わせてもGitHub APIの消費が増えるだけになる。
 * `implementation`はもともと確認対象なので、ブランチが上がっていればレーンとして出る。
 */
export const STARTED_ISSUE_PROGRESS_STATUSES: readonly ProgressStatusKey[] = [
  "planning",
  "implementation",
];

const STARTED_ISSUE_PROGRESS_SET: ReadonlySet<ProgressStatusKey> = new Set(
  STARTED_ISSUE_PROGRESS_STATUSES,
);

/**
 * 優先度ラベル。`11.local`と番号帯が重ならないよう80番台にある（CLAUDE.md）。
 * **`85.Priority: Medium`（通常）はここに持たない。** 付いていないIssueと扱いが同じ（並びも
 * 表示も「通常」）なので、`resolveIssuePriority`はどちらもnullを返す（#3237）。
 */
export const HIGH_PRIORITY_LABEL = "80.Priority: High";
export const LOW_PRIORITY_LABEL = "89.Priority: Low";

/** 優先度ラベルから優先度を取る。付いていなければnull（#1704） */
export function resolveIssuePriority(labels: readonly string[]): BranchFlowIssuePriority | null {
  if (labels.includes(HIGH_PRIORITY_LABEL)) return "high";
  if (labels.includes(LOW_PRIORITY_LABEL)) return "low";
  return null;
}

/** Issue番号から作業ブランチ名を作る（`scripts/start-issue.sh`が作る命名規約） */
export function issueBranchName(issueNumber: number): string {
  return `issue-${issueNumber}`;
}

/**
 * リリースPR・バンプPRのタイトルからバージョンを取る（`v3.17.0をmainへリリースする`）。
 * 文面は`.github/workflows/reusable-release-develop-to-main.yml`が作る。
 */
const VERSION_PATTERN = /v(\d+\.\d+\.\d+)/;

/**
 * リリースPRのタイトル（やバンプPRのブランチ名）から版を取り出す。取れなければnull。
 * PR詳細のデプロイ表示（`lib/pull-request-deploy.ts`。#1814）も同じ取り出し方に揃えるため、
 * 正規表現を写さずここを共用する。
 */
export function releaseVersionFromTitle(title: string): string | null {
  return VERSION_PATTERN.exec(title)?.[1] ?? null;
}

/**
 * 既定では隠すレーン（#1510）。
 *
 * **区切りは「本番へ出たか」ではなく「まだ流れているか」に置く。** バージョンごとの束
 * （`BranchFlowReleaseGroup`）が「どの版で本番へ出たか」を表すようになったため、
 * マージ済みのレーンを畳む必要はもう無い。既定で隠すのは、どこにも合流しないまま終わった
 * **未マージのクローズ**だけ。
 */
export function isClosedLane(lane: BranchFlowLane): boolean {
  return lane.status === "closed";
}

/**
 * 画面に出す「未リリース ◯コミット」の数（#2316・#2678）。**コミット数をそのまま出さない。**
 *
 * リリースフローはバンプPR（`release/vX.Y.Z`→develop）のheadを`release-main/vX.Y.Z`として
 * 凍結してmainへ出す（#2117）ため、バンプPRを`develop`へマージしたときにできる
 * **マージコミットだけがdevelop側に残る**。中身の差分は0ファイルなのに`aheadBy`は1になり、
 * リリース直後のリポジトリがすべて「未リリース 1コミット」に見えていた。表示だけの問題では
 * なく、`canTriggerRelease`が`aheadBy > 0`で決まるため、**出すものが無くても
 * 「リリースする」が押せて中身ゼロのリリースが1本走る**状態だった。
 *
 * `main`と`develop`のtreeが一致するときは0を返す。**中身が同じなら出すものは無い**、
 * という判定なので、バンプのマージコミット以外の「差分ゼロで残るコミット」にも同じく効く。
 *
 * **tree一致だけでは判定しきれない場合がある（#2678）。** tree比較は`main`・`develop`
 * 双方の**先端同士**を見るため、`main`が`develop`より先行している（`develop`にしかない
 * 差分だけでなく、`main`にしかない差分もある）リポジトリでは、`develop`が空でも
 * 先端同士のtreeが永久に一致しない。そこで`units`（`main..develop`をfirst-parentで
 * たどった内訳）が取れている場合は、**バンプ以外の実質的な作業コミット
 * （`mergeCount + directCount`）が0かどうか**で判定する。この内訳は`develop`の先端から
 * たどるだけで`main`の先行状況を見ないため、`main`がどれだけ先行していても影響を受けない
 * （実例: guchi-apps/vps#209。`main`だけが持つ19ファイルの差分により`sameContent`が
 * 常にfalseになり、バンプのマージコミットしか無い`develop`が「未リリース 1件」のまま
 * 消えず、押すたびに中身ゼロのリリースが発行されていた）。
 *
 * `units`が取れない（比較のコミットが取得上限を超えている等）場合は、従来どおり
 * `sameContent`とaheadByだけで判定する。
 *
 * `comparison`が取れていない（ブランチが無い・取得に失敗した）ときは0。
 */
export function unreleasedCommitCount(comparison: BranchComparison | null | undefined): number {
  if (!comparison || comparison.sameContent) return 0;
  const { units } = comparison;
  if (units !== null && units.mergeCount + units.directCount === 0) return 0;
  return comparison.aheadBy;
}

/**
 * `develop`の中身が`main`に入りきっているか（＝本番へ出すものが残っていないか。#2704）。
 *
 * **コミットがmainへ到達したかと、中身がmainにあるかは別物。** back-merge
 * （`main`の内容へ`develop`を揃え直すPR）をdevelopへマージすると、そのマージコミットは
 * developにしか無いのにファイルの中身はすべてmainにある、という状態になる。コミットの
 * 到達だけを見る判定（`resolveReleaseState`・`unreleasedHeadRefs`）はこれを「未反映」と
 * 読むため、画面が「次のリリースに1件乗る」と言いながら`canTriggerRelease`はfalseで
 * 「リリースする」を出さない、という食い違いが起きていた（実例: guchi-apps/vps#211）。
 *
 * 判定は`unreleasedCommitCount`をそのまま使う。「リリースする」を押させるかどうかと
 * 同じ材料で決まるので、**ボタンとレーンの結論がずれない**（#2316・#2678）。
 *
 * `comparison`が取れていない（ブランチが無い・取得に失敗した）ときはfalse。
 * **何も分かっていない状態を「出すものは無い」と読まない。**
 */
export function isDevelopContentInMain(
  comparison: BranchComparison | null | undefined,
): boolean {
  if (!comparison) return false;
  return unreleasedCommitCount(comparison) === 0;
}

/** 画面に出す「未リリース ◯」の数と単位（#2333） */
export type UnreleasedSummary = {
  /** 出す数字。0なら何も出さない */
  count: number;
  /** 数字に添える単位。コミット一覧を取れなかったときだけ`コミット` */
  unit: "件" | "コミット";
  /** 別枠で添えるバージョンバンプのマージの数。0なら添えない */
  versionBumpCount: number;
};

/**
 * 「未リリース ◯コミット」を「◯件」へ言い換えるための数（#2333）。
 *
 * **コミット数は実質的な未リリースの作業量を表さない。** 通常マージ運用ではPR 1件につき
 * 作業コミットとマージコミットが両方`aheadBy`へ載るため、必ず実態より多い数字が出ていた
 * （PR 2件で5コミット、など）。`main..develop`のfirst-parentだけを数えると、developの幹に
 * 載った単位＝「PRのマージ1回」または「直接push 1回」になり、PR単位の感覚と一致する。
 * squash mergeのリポジトリでも1PR＝1コミットが幹に載るので、同じ数え方でそのまま正しい。
 *
 * **バージョンバンプのマージは件数の本体から外す。** リリースの配管であって出す中身では
 * ないため、他に未リリースの作業があるときだけ「（+バージョンバンプ1件）」として添える。
 * バンプのマージしか残っていない（＝出すものが無い）状態は`unreleasedCommitCount`が0へ
 * 落とすので、ここで別枠にしても「未リリース」が消えることはない（#2316・#2678）。
 *
 * コミット一覧を取れなかったとき（取得上限超え・head OIDが読めない）は従来どおりコミット数。
 */
export function unreleasedSummary(
  comparison: BranchComparison | null | undefined,
): UnreleasedSummary {
  const commits = unreleasedCommitCount(comparison);
  const units = comparison?.units ?? null;
  if (commits === 0 || units === null) {
    return { count: commits, unit: "コミット", versionBumpCount: 0 };
  }
  const work = units.mergeCount + units.directCount;
  return { count: work, unit: "件", versionBumpCount: units.versionBumpCount };
}

/**
 * 画面に出す未リリースの件数。**公開停止中（#5353）は0件**にする——出す先の本番が無く、
 * 「未リリース」と数え続けると手を動かす必要があるように読めるため
 */
export function repositoryUnreleasedSummary(repository: {
  release: { comparison: BranchComparison | null };
  productionSuspension: string | null;
}): UnreleasedSummary {
  if (repository.productionSuspension !== null) return { count: 0, unit: "コミット", versionBumpCount: 0 };
  return unreleasedSummary(repository.release.comparison);
}

/**
 * `unreleasedSummary`を「5件（+バージョンバンプ1件）」の形にする（#2333）。
 * 「未リリース 」のような前置きは呼び出し側が付ける。0件のときは空文字。
 */
export function formatUnreleasedSummary(summary: UnreleasedSummary): string {
  if (summary.count === 0) return "";
  const bump =
    summary.versionBumpCount > 0 ? `（+バージョンバンプ${summary.versionBumpCount}件）` : "";
  return `${summary.count}${summary.unit}${bump}`;
}

/**
 * リリースを進めているPRが自動で進んでいる最中か（#1931・#2326）。
 * **回るアイコンを出してよいかの唯一の判定。**
 *
 * 「リリース中」のバッジは、CIが走っている間も、CIが終わって人のマージを待っている間も
 * 同じ見た目だったため、行を開くまで「待てばよいのか、自分が押す番なのか」が分からなかった。
 * 畳んだ1行（`summary.releaseAutoProgressing`）と束の見出しで同じ規則にするためここに置く。
 *
 * **CIの実行中に加えて、自動マージ可否の判定中（`claude-review-develop`）も回す**（#2326）。
 * 判定はCI状態の集約から外してある（#1799）ため、Claudeのレビューが走っている最中でも
 * `ciState`は`success`になる。CIだけを見ていると、レビューが終わるまでの数分間だけ
 * 「止まっているリリース」に見えていた。
 *
 * **`unknown`（`Checks: read`が無い・チェックが0件・取得失敗）では回さない。** 実行中だと
 * 言い切れないものを「進行中」と見せると、止まっているものを待ち続けることになる。
 */
export function isReleaseAutoProgressing(
  ...pullRequests: (PullRequestSummary | null)[]
): boolean {
  return pullRequests.some(
    (pullRequest) =>
      pullRequest?.ciState === "pending" ||
      isMergeJudgementPending(pullRequest?.mergeJudgement) ||
      // 公開承認済みは、mainへのマージを含めて待てば進む（#5064）
      pullRequest?.releaseChecks?.publishApproved === true ||
      // 統合検証・全体レビューの実行中・待機中も、待てば進む（#4390）
      (pullRequest !== null && resolvePullRequestReleaseVerification(pullRequest).progress !== null),
  );
}

/**
 * リリースを進めているPRが人のマージを待っているか。待っていればマージ先を返す（#2038）。
 *
 * **「リリース中」が自動で進んでいる状態か、人が押す番かを分ける唯一の判定。** 畳んだ1行では
 * どちらも同じ紫のバッジで、違いは回るアイコンの有無しか無かったため、一覧を流し見して
 * 「自分の番のリポジトリ」を見つけられなかった（#2038）。展開したときの見出し
 * （`ReleaseGroupHeader`の`waitingUserMerge`）と同じ「CIが`pending`でなくなった時点」を基準にする。
 *
 * **自動マージ可否の判定中（`claude-review-develop`）は待ちにしない**（#2326）。判定のcheck-runは
 * CI状態の集約から外してある（#1799）ため、Claudeのレビューが走っている最中でも`ciState`は
 * `success`になり、CIだけを基準にすると琥珀の「mainへマージ待ち」が出ていた。その窓の
 * あいだ画面のマージボタンは「判定中」で無効（#1968）なので、押せる操作が無いのに
 * 「あなたの番」と促していたことになる。通知ベル・PR一覧が既に同じ理由で判定中のPRを
 * 母集団から外している（#2283）ので、リリースの表示もそこへ揃える。
 *
 * **`failure`は待ちに数えない。** 畳んだ1行にはリリースPR・バンプPRのCI失敗も含む「CI失敗」の
 * バッジが出る（`summary.hasCiFailure`）ため、両方を出すと赤と琥珀が同じ行に並ぶ。
 * 「直す必要がある」と「マージすればよい」を取り違えさせないという#1059の優先順位に従い、
 * 失敗しているあいだは赤だけを出す。
 *
 * **バンプPRはauto-mergeが効いている間は待ちにしない**——放っておけばdevelopへ入る。
 * 効いていないバンプPRが残るのは滞留そのもので、展開したときも「developへマージ待ち」と
 * 出している（`BumpPullRequestLine`）。
 */
export function resolveReleaseMergeTarget(
  releasePullRequest: PullRequestSummary | null,
  bumpPullRequest: PullRequestSummary | null,
): ReleaseMergeTarget | null {
  if (isWaitingUserMerge(releasePullRequest)) return "main";
  if (isWaitingUserMerge(bumpPullRequest) && !bumpPullRequest?.autoMergeEnabled) return "develop";
  return null;
}

/**
 * 新方式の候補（`release-rc/<番号>`）の「mainへマージ待ち」を工程の担当で絞る（#5455）。
 *
 * 新方式の候補は人がmainへマージするのではなく、公開承認の後にシステムがマージする。CIだけで決める
 * `isWaitingUserMerge`は、作成直後（CIが未登録の`unknown`・候補記録がまだPRに紐づかず工程が取得不能）にも
 * 「main」を立て、畳んだ行に琥珀の「承認: 公開手順を確認」を出していた。通知ベル・Push通知
 * （`release-button-status.ts`の`journeyNeedsUser`）と同じく、工程の担当が人のときだけ待ちにする。
 * **絞るだけで足さない**（旧方式のリリースPR・バンプPRの判定は変えない）
 */
export function narrowRcMergeTarget(
  target: ReleaseMergeTarget | null,
  releasePullRequest: PullRequestSummary | null,
  journey: ReleaseJourney | null,
): ReleaseMergeTarget | null {
  if (target !== "main" || releasePullRequest === null) return target;
  if (!isRcReleaseCandidateHeadRef(releasePullRequest.headRef)) return target;
  return isReleaseJourneyNeedingUser(journey) ? target : null;
}

/**
 * openで、CIが実行中でも失敗でもなく、自動マージ可否の判定も終わっている
 * （＝マージできる状態で止まっている）
 */
function isWaitingUserMerge(pullRequest: PullRequestSummary | null): boolean {
  if (pullRequest === null || pullRequest.state !== "open") return false;
  if (isMergeJudgementPending(pullRequest.mergeJudgement)) return false;
  // リリース候補は、統合検証・全体レビューが進行中・問題ありのあいだ「マージ待ち」にしない（#4390）
  if (!isReleaseCandidateClear(resolvePullRequestReleaseVerification(pullRequest))) return false;
  // 公開承認済みの候補は、条件が揃えばシステムがmainへマージする（#5064）
  if (pullRequest.releaseChecks?.publishApproved) return false;
  return pullRequest.ciState !== "pending" && pullRequest.ciState !== "failure";
}

/** どのバージョンにも乗っていないレーンの並び順。手を動かす必要があるものから並べる */
function laneOrder(lane: BranchFlowLane): number {
  if (lane.status === "open") return 0;
  if (lane.status === "no-pull-request") return 1;
  return 2;
}

/** 進捗の判定に必要な最小限のIssue。表示用の`Issue`型からそのまま渡せる */
export type BranchFlowIssueSource = {
  /** 前提条件の判定（`prerequisiteReadiness`）を引くキー。無ければ追跡情報は付かない（#4748） */
  id?: string;
  number: number;
  title: string;
  repositoryFullName: string;
  state: "open" | "closed";
  projectStatus: string | null;
  /** 手作業Issueの起点を引くために使う（#1510）。DBキャッシュ由来 */
  body?: string | null;
  /** ラベル名だけ。手作業Issue（`71.manual-step`）の判定に使う（#1510） */
  labels?: string[];
  /** サブPCへ積んだジョブが未完了の間の時刻。未着手の件数から外すために使う（#3163） */
  dispatchPendingAt?: string | null;
  /** 依存待ち中。「依存待ち」は別に数えるので、未着手の件数から外す（#6254） */
  dependencyWaiting?: boolean;
};

export type BuildBranchFlowInput = {
  repositories: {
    fullName: string;
    private: boolean;
  }[];
  pullRequests: PullRequestSummary[];
  issues: BranchFlowIssueSource[];
  /** `GET /api/branch-flow`の結果。未取得のリポジトリはPRだけから組み立てる */
  branchStatuses: RepositoryBranchStatus[];
  /**
   * `GET /api/branch-flow/deploy`の結果（#1579）。未取得のリポジトリはデプロイの状態を出さない
   * （＝マージ済みの束は従来どおり「◯/◯に本番反映」のまま）。
   */
  deployStatuses?: RepositoryDeployStatus[];
  /** デプロイ状況の取得状態（#5774）。省略時は取得済みとして扱う */
  deployLoad?: { loaded: boolean; failed: boolean; failedRepositories: string[] };
  /** Issueのid → 前提がそろっているか（`computeIssuePrerequisiteReadiness`）。無ければ依存待ちは出さない（#4748） */
  prerequisiteReadiness?: ManualStepReadinessMap;
  /** 現在時刻（ミリ秒）。デプロイ待ちの打ち切り判定に使う。テストから注入する */
  now?: number;
};

export type BranchFlow = {
  /**
   * 表示対象のリポジトリ。**動きの無いリポジトリも除かない**（#1510）。
   * 既定で1行に畳むようになったため、隠す理由が「場所を取るから」でなくなり、
   * 隠すと「集計から漏れていないか」を画面で確かめられなくなる方が問題になった。
   */
  repositories: BranchFlowRepository[];
};

/**
 * Issue・ブランチ・PRを、リポジトリごとの「流れ」へ組み立てる（#1455）。
 *
 * 一覧画面がIssueとPRを別々に並べるのに対し、ここでは**ブランチ名を軸に3つを1本へ束ねる**。
 * `issue-<番号>` → `develop` → `main` というブランチ規約
 * （[docs/multi-agent/branching.md](../../docs/multi-agent/branching.md)）があるため、
 * ブランチ名だけで「どのIssueの作業か」「どこへ向かっているか」が決まる。
 *
 * レーンは**ブランチとPRの和集合**で作る。PRがまだ無いブランチも、ブランチが消えたPRも
 * 落とさずに1本のレーンとして扱い、片方しか無いことを`status`で表す。これが無いと
 * 「PRを作り忘れているブランチ」「マージ後に消し忘れたブランチ」が画面のどこにも現れない。
 */
export function buildBranchFlow(input: BuildBranchFlowInput): BranchFlow {
  const branchStatusByRepo = new Map(
    input.branchStatuses.map((status) => [status.repositoryFullName, status]),
  );
  const deployRunByRepo = new Map(
    (input.deployStatuses ?? []).map((status) => [status.repositoryFullName, status.deployRun]),
  );
  const now = input.now ?? Date.now();

  const deployLoad = input.deployLoad;
  const deployFetchFailed = new Set(deployLoad?.failedRepositories ?? []);

  const repositories = input.repositories.map((repository) =>
    buildRepository({
      deployLoad: deployRunByRepo.has(repository.fullName) || !deployLoad
        ? null
        : deployFetchFailed.has(repository.fullName) || (!deployLoad.loaded && deployLoad.failed)
          ? "failed"
          : deployLoad.loaded
            ? null
            : "loading",
      repository,
      pullRequests: input.pullRequests.filter(
        (pullRequest) => pullRequest.repositoryFullName === repository.fullName,
      ),
      issues: input.issues.filter((issue) => issue.repositoryFullName === repository.fullName),
      branchStatus: branchStatusByRepo.get(repository.fullName) ?? null,
      deployRun: deployRunByRepo.get(repository.fullName) ?? null,
      prerequisiteReadiness: input.prerequisiteReadiness,
      now,
    }),
  );

  return { repositories };
}

/**
 * 選択中のリポジトリを一覧の先頭へ寄せる（#1750）。
 *
 * ブランチ画面はリポジトリ絞り込みを適用せず全リポジトリを並べるため、選択したリポジトリを
 * 展開しても、連携数が増えると画面の外にあって気付けない。左メニューのリポジトリ一覧（#1480）と
 * 同じ考え方で先頭へ寄せる。**グループ内の並びは元のまま保ち**、選択が0件なら並びは変わらない。
 */
export function orderRepositoriesBySelection<T extends { fullName: string }>(
  repositories: readonly T[],
  selectedFullNames: readonly string[],
): T[] {
  if (selectedFullNames.length === 0) return [...repositories];
  const selected = repositories.filter((repo) => selectedFullNames.includes(repo.fullName));
  const rest = repositories.filter((repo) => !selectedFullNames.includes(repo.fullName));
  return [...selected, ...rest];
}

/**
 * 「リリースする」を押せない理由（#2711）。押せるとき（`canTriggerRelease`）はnull。
 *
 * **押せない状態をボタンごと消さないために持つ。** 「次のリリース」の束はPR一覧だけからも
 * 組み立てられるのに対し、`canTriggerRelease`はブランチ状況（`/api/branch-flow`）が要る。
 * そのため取得が済んでいないリポジトリでは、画面が「本番未反映」と言いながら本番へ出す手段を
 * 1つも出さない状態になっていた（Issue #2711のスクリーンショットがこれにあたる）。
 *
 * 並びは`canTriggerRelease`の判定と同じ順で、**先に決まったものを返す**。ブランチ状況が
 * 無い間は他の判定材料も無いため`branches-unloaded`が最優先になる。
 */
export function resolveReleaseBlockedReason({
  branchStatus,
  releasePullRequest,
  bumpPullRequest,
  deployState,
  productionSuspended = false,
  deployUnknown = null,
}: {
  branchStatus: RepositoryBranchStatus | null;
  releasePullRequest: PullRequestSummary | null;
  bumpPullRequest: PullRequestSummary | null;
  deployState: BranchFlowDeployState | null;
  /** 公開停止中（#5353）。出す先の本番が無いのでリリースを開始させない */
  productionSuspended?: boolean;
  /** 本番デプロイの状態が未取得・取得失敗（#5774） */
  deployUnknown?: "loading" | "failed" | null;
}): ReleaseBlockedReason | null {
  if (branchStatus === null) return "branches-unloaded";
  if (!branchStatus.hasReleaseWorkflow) return "no-workflow";
  if (releasePullRequest !== null || bumpPullRequest !== null) return "release-in-progress";
  if (productionSuspended) return "production-suspended";
  if (unreleasedCommitCount(branchStatus.developVsMain) === 0) return "nothing-to-release";
  if (deployUnknown !== null) return deployUnknown === "loading" ? "deploy-loading" : "deploy-unknown";
  if (deployState?.kind === "failure") return "deploy-failed";
  return null;
}

function buildRepository({
  repository,
  pullRequests,
  issues,
  branchStatus,
  deployRun,
  prerequisiteReadiness,
  deployLoad,
  now,
}: {
  /** このリポジトリのデプロイ状況が分からない理由。分かっていればnull */
  deployLoad: "loading" | "failed" | null;
  repository: { fullName: string; private: boolean };
  pullRequests: PullRequestSummary[];
  issues: BranchFlowIssueSource[];
  branchStatus: RepositoryBranchStatus | null;
  deployRun: BranchFlowDeployRun | null;
  prerequisiteReadiness?: ManualStepReadinessMap;
  now: number;
}): BranchFlowRepository {
  // リリースPR（develop→main）はレーンではなく幹の一部なので、作業レーンからは外す。
  // マージ済みのリリースPRは「今どうなっているか」を表さないため、openなものだけを出す。
  const releasePullRequest =
    pullRequests.find(
      (pullRequest) => pullRequest.kind === "release" && pullRequest.state === "open",
    ) ?? null;

  // **バージョンバンプPR（`release/vX.Y.Z`→develop）も幹の一部**（#1548）。レーンとして扱うと、
  // PR本文に並ぶ「今回のリリース対象issue」の番号を`linkedIssueNumbers`が拾い、無関係なIssueが
  // そのレーンの「対応Issue」「関連」としてぶら下がる（#1547で実際にそう見えていた）。
  // マージ済みのバンプPRは出さない——どの版で本番へ出たかはリリースの束の見出しが表しているため。
  const bumpPullRequest =
    pullRequests.find(
      (pullRequest) => pullRequest.kind === "version-bump" && pullRequest.state === "open",
    ) ?? null;

  const lanePullRequests = pullRequests.filter(
    (pullRequest) =>
      pullRequest.kind !== "release" &&
      pullRequest.kind !== "version-bump" &&
      !isReleasePlumbingPullRequest(pullRequest),
  );

  // 実在が確認できた作業ブランチ。PRを持たないものだけがレーンを増やす（PRを持つブランチは
  // PR側から拾えるため）。確認していないブランチについては何も言えないので触れない。
  // 配管のPR（公開PR・マージ済みの同期PR）のブランチが残っていても、PRの無い作業ブランチとして拾わない（#5901）
  const plumbingHeadRefs = new Set(
    pullRequests.filter(isReleasePlumbingPullRequest).map((pullRequest) => pullRequest.headRef),
  );
  const existingBranches = (branchStatus?.existingBranches ?? []).filter(
    (name) =>
      name !== MAIN_BRANCH &&
      name !== DEVELOP_BRANCH &&
      !isPublishBranch(name) &&
      !(plumbingHeadRefs.has(name) && !lanePullRequests.some((pullRequest) => pullRequest.headRef === name)),
  );

  const laneKeys = new Set<string>([
    ...existingBranches,
    ...lanePullRequests.map((pullRequest) => pullRequest.headRef),
  ]);

  const issueByNumber = new Map(issues.map((issue) => [issue.number, issue]));
  // 番号はIssueとPRで共通。PR一覧に実在する番号は、Issueキャッシュに無い限りIssueとして扱わない（#4529）
  const pullRequestByNumber = new Map(pullRequests.map((pullRequest) => [pullRequest.number, pullRequest]));
  const releases = collectReleases(
    pullRequests,
    branchStatus?.releasedVersionByPr ?? null,
    branchStatus?.releasedVersion ?? null,
  );
  const manualStepsByIssue = collectManualSteps(issues);
  // developとmainの差分から実際に確認できた「まだ本番へ出ていないブランチ」（#2661）。
  // タイムスタンプ頼みの`resolveReleaseState`より優先して使う。
  const unreleasedHeadRefs = new Set(branchStatus?.developVsMain?.units?.mergedHeadRefs ?? []);
  // 中身がmainに入りきっているなら、mainへ到達していない変更は1件も無い（#2704）。
  const developContentInMain = isDevelopContentInMain(branchStatus?.developVsMain);
  const lanes = [...laneKeys].map((key) =>
    buildLane({
      branchName: key,
      pullRequests: lanePullRequests.filter((pullRequest) => pullRequest.headRef === key),
      issueByNumber,
      pullRequestByNumber,
      releases,
      drops: {
        droppedByReleasePr: branchStatus?.droppedByReleasePr ?? null,
        reappliedAt: (branch: string) => reappliedAt(pullRequests, branch),
      },
      manualStepsByIssue,
      unreleasedHeadRefs,
      developContentInMain,
      prerequisiteReadiness,
    }),
  );

  // どこかのレーンに現れたIssueは「関連が見つからない」側に出さない。**関連として出したぶんも
  // 含める**——1本のPRが複数のIssueを扱っている場合、2件目以降も画面には現れているため。
  const linkedIssueNumbers = new Set(
    lanes.flatMap((lane) => [
      ...(lane.issue ? [lane.issue.number] : []),
      ...lane.relatedIssues.map((issue) => issue.number),
    ]),
  );

  // 「着手中」の除外はレーンの**対応Issueだけ**に限る（#2386）。`relatedIssues`はPRのタイトル・
  // 本文の`#番号`をそのまま拾ったもの（`extractLinkedIssueNumbers`）で、**単なる言及も混ざる**。
  // 上の`linkedIssueNumbers`をそのまま使うと、走っているIssueが他のPRの本文で言及されている
  // だけで件数から消える（実例: PR #2387の本文にある`#2388`）。「いま何本走っているか」を
  // 表す数字でそれが起きると、数えたいものが理由も分からず減る。
  const laneMainIssueNumbers = new Set(
    lanes.flatMap((lane) => (lane.issue ? [lane.issue.number] : [])),
  );

  // 本番デプロイの状態は、いちばん新しくmainへ入ったリリースに対してだけ決まる（#1579）
  // hotfixの公開（#5715）は作業を運ばないが、mainへ入ってデプロイを起こすので、待ちの判定には数える（#5901）
  const deployState = resolveDeployState({
    deployRun,
    releaseMergedAt: latestMergedAt([
      releases.at(-1)?.pullRequest.mergedAt ?? null,
      ...pullRequests.filter(isHotfixPublishPullRequest).map((pullRequest) => pullRequest.mergedAt),
    ]),
    now,
  });

  const { activeLanes, releaseGroups, unassignedLanes } = groupLanesByRelease({
    lanes,
    releases,
    openReleasePullRequest: releasePullRequest,
    openBumpPullRequest: bumpPullRequest,
    unreleasedCommits: unreleasedCommitCount(branchStatus?.developVsMain),
    pullRequests,
    deployState,
  });

  // 実行ボタンを押して動き出したIssue（#1704・#2386）。レーンに現れているものは除くので、
  // `laneMainIssueNumbers`を作った後でなければ組み立てられない。
  const startedIssues = collectStartedIssues(issues, laneMainIssueNumbers);

  const openLanePullRequests = lanePullRequests.filter(
    (pullRequest) => pullRequest.state === "open",
  );
  // 畳んだ行・ヘッダー件数の状態集計は本番リリース工程（バンプPR・リリースPR）だけを数える（#4540）。
  // 通常PRのCI・レビュー・コンフリクト・修正状態はPR一覧・PR詳細が持つ。
  const baseMergeTarget = resolveReleaseMergeTarget(releasePullRequest, bumpPullRequest);
  const releaseJourney = fillMergedJourneyVersion(
    resolveReleaseJourney({
      bumpPullRequest,
      candidatePullRequest: releasePullRequest,
      mergeTarget: baseMergeTarget,
      deploy: deployState,
      detached: branchStatus?.releaseRc?.facts ?? null,
    }),
    releases.at(-1)?.pullRequest ?? null,
  );
  const summarizedPullRequests = [
    ...(releasePullRequest ? [releasePullRequest] : []),
    ...(bumpPullRequest ? [bumpPullRequest] : []),
  ];
  // `deploy.yml`が無いと分かっているリポジトリは、デプロイ状況を待たない（#5774）
  const deployUnknown = branchStatus?.hasDeployWorkflow === false ? null : deployLoad;
  const summary: BranchFlowRepositorySummary = {
    // 実行中のCI・レビュー（判定）は工程バッジ（`releaseStages`）が工程名つきで出すので、
    // 件数チップとして二重に出さない（#4602）。失敗・要修正などの問題の件数は残す
    pullRequestHealth: withoutRunningCounts(summarizePullRequestHealth(summarizedPullRequests)),
    activeLaneCount: activeLanes.filter((lane) => !isClosedLane(lane)).length,
    // バンプPRもレーンから外したぶんここで数える（#1548）。CIが落ちたバンプPRは
    // auto-mergeが効かず止まっている状態そのもので、畳んだ行から気づけないと困る。
    hasCiFailure: [
      ...openLanePullRequests,
      ...(releasePullRequest ? [releasePullRequest] : []),
      ...(bumpPullRequest ? [bumpPullRequest] : []),
    ].some((pullRequest) => pullRequest.ciState === "failure"),
    // 既定で出す束を「次のリリースに乗る分」まで畳んだぶん（#1586）、畳んだ行で件数だけ出す。
    // 本番へ出た版に紐づいたまま残る手作業があるため、リポジトリ全体のレーンから数える。
    openManualStepCount: countOpenManualSteps([
      ...activeLanes,
      ...releaseGroups.flatMap((group) => group.lanes),
      ...unassignedLanes,
    ]),
    // バンプPRが開いている間もリリースは進行中。レーンとして数えていたころは
    // `activeLaneCount`が畳んだ行に「進行中1」として出ていた（#1548）。
    releaseInProgress: releasePullRequest !== null || bumpPullRequest !== null,
    // 自動で進んでいる間だけ畳んだ1行の「リリース中」を回す（#1931・#2326）。マージ待ちで
    // 止まっているのか自動で進んでいるのかを、行を開かずに見分けられるようにするため。
    releaseAutoProgressing: isReleaseAutoProgressing(releasePullRequest, bumpPullRequest),
    // 人が押す番になったら、紫の「リリース中」から琥珀の「mainへマージ待ち」へ変える（#2038）。
    // 展開したときの見出しと同じ判定・同じ文言を、開かなくても読めるところまで引き上げる。
    releaseMergeTarget: narrowRcMergeTarget(baseMergeTarget, releasePullRequest, releaseJourney),
    // 検証の進行・問題（#4390）。見出しと畳んだ1行・集計が同じ値を読む
    releaseVerification: releasePullRequest
      ? resolvePullRequestReleaseVerification(releasePullRequest)
      : null,
    releaseStages: resolveReleaseStageBadges({
      bumpPullRequest,
      candidatePullRequest: releasePullRequest,
    }),
    releaseJourney,
    // 畳んだ1行にアイコンと数字だけで出す（#1704・#1886）。手が要るものではないので、
    // 「手が要るもの◯件」の判定（`needsAttention`）には入れない。
    startedIssueCount: startedIssues.length,
    // 未着手は着手中とは別の数字として、薄く出す（#3163）
    readyIssueCount: countReadyIssues(issues, laneMainIssueNumbers),
    deploy: deployState,
  };

  // リリース用workflow（`release-develop-to-main.yml`）を実際に持つリポジトリだけで押させる
  // （#1538）。`claude-issue-dispatch.yml`の有無で代用していたころは、Claude運用には載って
  // いてもリリース用workflowを持たないリポジトリでボタンが出て、押すとdispatchが404になった。
  // ブランチ状況を取得できていないリポジトリでは判定できないためfalse（＝出さない）。
  const canRelease = branchStatus?.hasReleaseWorkflow ?? false;
  // 公開停止中（#5353）は本番が無い。一括リリースの対象・未リリース件数から外すため、押させない
  const productionSuspension = describeProductionSuspension(repository.fullName);

  return {
    repositoryFullName: repository.fullName,
    repositoryPrivate: repository.private,
    release: {
      pullRequest: releasePullRequest,
      comparison: branchStatus?.developVsMain ?? null,
      latestVersion:
        newerHotfixVersion(pullRequests, releases, branchStatus?.releasedVersionByPr) ??
        resolveLatestVersion(releases, branchStatus?.releasedVersion ?? null),
    },
    activeLanes,
    releaseGroups,
    unassignedLanes,
    summary,
    canRelease,
    // openなバンプPRがある間は、リリースworkflowを起こし直すと二重に走る。
    // 未リリースの変更が無い場合も押させない（出すものが無い）。
    canTriggerRelease:
      canRelease &&
      releasePullRequest === null &&
      bumpPullRequest === null &&
      deployState?.kind !== "failure" &&
      deployUnknown === null &&
      productionSuspension === null &&
      unreleasedCommitCount(branchStatus?.developVsMain) > 0,
    // 押せないときも「なぜ押せないか」を画面へ渡す（#2711）。ボタンごと消すと、
    // 「次のリリース（本番未反映）」の束から本番へ出す手段が画面のどこにも無くなる。
    releaseBlockedReason: resolveReleaseBlockedReason({
      branchStatus,
      releasePullRequest,
      bumpPullRequest,
      deployState,
      productionSuspended: productionSuspension !== null,
      deployUnknown,
    }),
    productionSuspension,
    deployUnknown,
    // 「本番へ再デプロイ」（#2020）。**リリースの可否とは条件が別物**——`main`をそのまま
    // 出し直すだけなので、未リリースの変更があってもなくても押してよい。
    // デプロイが動いている間だけ押させない（`deploy.yml`の`concurrency`は
    // `cancel-in-progress: true`で、重ねて起動すると走っているデプロイを打ち切るため）。
    canTriggerDeploy:
      (branchStatus?.hasDeployWorkflow ?? false) &&
      deployUnknown === null &&
      (deployState === null || deployState.kind === "success" || deployState.kind === "failure"),
    orphanIssues: issues
      .filter(
        (issue) =>
          issue.state === "open" &&
          !isManualStepIssue(issue) &&
          ORPHAN_ISSUE_PROGRESS_SET.has(resolveProgressStatus(issue)) &&
          !linkedIssueNumbers.has(issue.number),
      )
      .map(toIssueRef)
      .sort((a, b) => b.number - a.number),
    startedIssues,
    branchesLoaded: branchStatus !== null,
    deviceBuild: resolveDeviceBuild(repository.fullName, branchStatus),
  };
}

/**
 * Xcodeで実機へ反映するリポジトリ（#3468）の表示材料を組み立てる。表に無いリポジトリはnull。
 *
 * ビルド対象（`develop`の先頭）は**未反映の変更があるときだけ**出す。無いときに出すと、
 * 実機に入っている版と同じ中身をもう一度ビルドさせることになる。
 */
function resolveDeviceBuild(
  repositoryFullName: string,
  branchStatus: RepositoryBranchStatus | null,
): BranchFlowDeviceBuild | null {
  const device = getDeviceBuildRepository(repositoryFullName);
  if (!device) return null;
  const hasUnreleased = unreleasedCommitCount(branchStatus?.developVsMain) > 0;
  return {
    pendingLabel: device.pendingLabel,
    reflectedLabel: device.reflectedLabel,
    command: device.command,
    installed: branchStatus?.mainHead ?? null,
    buildTargetOid: hasUnreleased ? (branchStatus?.developHeadOid ?? null) : null,
  };
}

/** 着手中の並び順。計画検討中を先に、次に優先度の高い順（`orphanIssues`と同じく最後は番号の新しい順） */
const STARTED_PROGRESS_ORDER: Record<string, number> = { planning: 0, implementation: 1 };
const STARTED_PRIORITY_ORDER: Record<string, number> = { high: 0, low: 2 };

/**
 * ユーザーが実行ボタンを押して動き出したIssueのうち、**まだブランチが無いもの**を集める
 * （#1704・#2386）。
 *
 * すでにレーンとして画面に出ているIssue（＝ブランチかPRがある）は除くので、ここに残るのは
 * 「押したがGitHubにはまだ何も現れていない」もの——計画検討中の全部と、実装中のうち
 * 最初のpushがまだのもの。**畳んだ1行の「進行中」（レーンの本数）と足し合わせて総数になる**
 * ように、二重に数えないための除外。
 *
 * **除外に使うのはレーンの対応Issueだけ**（`laneMainIssueNumbers`。#2386）。PR本文の`#番号`から
 * 拾った「関連」まで除くと、他のPRで言及されているだけのIssueが件数から消える。
 *
 * 手作業Issue（`71.manual-step`）は実装するものではなく、既にレーンの下と束の外へ出している
 * （#1510・#1586）ため、ここには混ぜない。
 */
function collectStartedIssues(
  issues: BranchFlowIssueSource[],
  laneIssueNumbers: ReadonlySet<number>,
): BranchFlowStartedIssue[] {
  return issues
    .filter(
      (issue) =>
        issue.state === "open" &&
        !isManualStepIssue(issue) &&
        STARTED_ISSUE_PROGRESS_SET.has(resolveProgressStatus(issue)) &&
        !laneIssueNumbers.has(issue.number),
    )
    .map((issue) => ({
      ...toIssueRef(issue),
      priority: resolveIssuePriority(issue.labels ?? []),
    }))
    .sort(compareStartedIssues);
}

/**
 * 未着手（`Ready`）のopen Issueの件数（#3163）。畳んだ1行に薄く出すためだけの数字で、
 * 一覧としては持たない（開いた中身には並べない）。
 *
 * 条件は左メニューの「未着手」ビュー（`not-started`）に揃えるが、**`00.check-user`は除かない**——
 * 保留にしているIssueも「待っている量」として見せるのがこの数字の目的。
 * - **Project Statusが無いIssueも数える**（#3651）。`resolveProgressStatus`は未登録を`ready`と
 *   みなす。Issueとして登録済みのものは、盤面へ載せる前でも未着手のバックログの一部なので、
 *   セッションを起動したものだけでなく登録済みの量を出す
 * - **`dispatchPendingAt`が立っているIssueは数えない。** 押した直後はStatusが`Ready`のままで、
 *   数えると押したのに未着手が減らない（#1347）
 * - 手作業Issue・質問Issue・レビューIssueは実装するものではないので数えない
 * - すでにレーンとして出ているIssueは、着手中と同じく二重に数えない
 */
function countReadyIssues(
  issues: BranchFlowIssueSource[],
  laneIssueNumbers: ReadonlySet<number>,
): number {
  return issues.filter(
    (issue) =>
      issue.state === "open" &&
      !issue.dispatchPendingAt &&
      !issue.dependencyWaiting &&
      !isManualStepIssue(issue) &&
      !isAskRepoQuestionIssue(issue) &&
      !isCodeReviewIssue(issue) &&
      resolveProgressStatus(issue) === "ready" &&
      !laneIssueNumbers.has(issue.number),
  ).length;
}

function compareStartedIssues(a: BranchFlowStartedIssue, b: BranchFlowStartedIssue): number {
  const byProgress =
    (STARTED_PROGRESS_ORDER[a.progress ?? ""] ?? 1) - (STARTED_PROGRESS_ORDER[b.progress ?? ""] ?? 1);
  if (byProgress !== 0) return byProgress;
  const byPriority =
    (STARTED_PRIORITY_ORDER[a.priority ?? ""] ?? 1) - (STARTED_PRIORITY_ORDER[b.priority ?? ""] ?? 1);
  if (byPriority !== 0) return byPriority;
  return b.number - a.number;
}

/** マージ済みのリリースPR（develop→main）を、マージが古い順に並べたもの */
type MergedRelease = {
  mergedAt: number;
  /** この版が運ぶ内容が確定した時刻（ミリ秒）。`releaseContentFrozenAt`を参照 */
  frozenAt: number;
  version: string | null;
  pullRequestNumber: number;
  headRef: string;
  pullRequest: PullRequestSummary;
};

/** 公開から外した変更の扱いに要る材料（#5922。`findCarryingRelease`） */
type ReleaseDrops = {
  droppedByReleasePr: Record<number, number[]> | null;
  reappliedAt: (branch: string) => number | null;
};

/** 公開で外した変更がdevelopへ戻った時刻。戻すPRがまだマージされていなければnull */
function reappliedAt(pullRequests: PullRequestSummary[], branch: string): number | null {
  const title = publishReapplyTitle(branch);
  const back = pullRequests.find(
    (pullRequest) => pullRequest.baseRef === DEVELOP_BRANCH && pullRequest.mergedAt !== null && pullRequest.title === title,
  );
  return back?.mergedAt ? new Date(back.mergedAt).getTime() : null;
}

/**
 * 直近の通常公開より後にmainへ入った修正だけの公開（hotfix）の版（#5922）。hotfixは作業を運ばないので
 * `releases`に居ないが、本番の版は進む。無ければnull
 */
function newerHotfixVersion(
  pullRequests: PullRequestSummary[],
  releases: MergedRelease[],
  versionByPr: Record<number, string> | undefined,
): string | null {
  let since = releases.at(-1)?.mergedAt ?? 0;
  let version: string | null = null;
  for (const pullRequest of pullRequests) {
    if (!isHotfixPublishPullRequest(pullRequest) || pullRequest.mergedAt === null) continue;
    const mergedAt = new Date(pullRequest.mergedAt).getTime();
    const recorded = versionByPr?.[pullRequest.number];
    if (mergedAt <= since || !recorded) continue;
    since = mergedAt;
    version = recorded;
  }
  return version;
}

/**
 * リリースPRが「何を運ぶか」を確定させた時刻（#2489）。**マージ時刻ではない。**
 *
 * `release-main/vX.Y.Z`をheadにするリリースPR（#2117以降）は、**PRを作る時点でその内容を
 * 固定ブランチへ凍結している**。PRを作った後にdevelopへ入った変更はそのリリースには含まれず、
 * 次のリリースへ回る（PR本文にもそう書いてある）。にもかかわらずマージ時刻で突き合わせて
 * いたため、**リリースPRが開いている間にdevelopへ入った作業が、その版で本番へ出たことに
 * なっていた**（#2489。実例: PR #2485は17:58にdevelopへ入り、17:33に作られたv4.51.0の
 * リリースPRが18:04にマージされたことで「v4.51.0で本番反映」と表示されていたが、
 * `release-main/v4.51.0`にはそのコミットが入っていない）。develop→mainのマージは人が行う
 * ため、この窓は数十分〜数日開く。
 *
 * **head が`develop`のリリースPR（#2117以前・共有ワークフローの参照タグが古いリポジトリ）は
 * 従来どおりマージ時刻で判定する。** あちらはheadがブランチの先端を追い続けるので、
 * 実際にmainへ入るのはマージ時点のdevelopであり、作成時刻で切ると「入っているのに未反映」と
 * 逆向きに誤る。判定の材料はPR1件が既に持っている値だけなので、**GitHub APIの消費は増えない。**
 *
 * 凍結点そのものはバンプPRのhead（＝バンプPRを作った時点のdevelop）で、リリースPRの作成は
 * その数十秒〜数分後になる。バンプPRのCIが走っている間にdevelopへ入った作業だけは、
 * ここでも1つ前の版に数えてしまう。**それでも作成時刻を使う**——PR詳細のデプロイ表示
 * （`lib/pull-request-deploy.ts`）はmain宛のPRしか取らずバンプPRを見られないため、
 * バンプPRを使うと2つの画面で結論がずれる（#1814の「同じ計算を共有する」前提が崩れる）。
 */
export function releaseContentFrozenAt(release: {
  headRef: string;
  createdAt: string;
  mergedAt: string | null;
}): string {
  // 新方式の公開ブランチ（`release/<番号>`。#5713）も「公開する」の時点でdevelopを固定している（#5901）
  return isReleaseCandidateHeadRef(release.headRef) || isPublishBranch(release.headRef)
    ? release.createdAt
    : (release.mergedAt ?? release.createdAt);
}

/**
 * リポジトリごとの「直近でmainへ入ったリリースPRのマージ時刻」（#1579）。
 *
 * デプロイの状態を決めるのに要るのはこの1点だけなので、**流れ図を組み立てずに取り出せる形**で
 * 出しておく。デプロイ状況の取得（`hooks/use-deploy-status.ts`）が「まだ追いかける必要があるか」を
 * 自分で判断するために使う。
 */
export function latestReleaseMergedAtByRepository(
  pullRequests: PullRequestSummary[],
): Map<string, string> {
  const byRepository = new Map<string, string>();
  for (const pullRequest of pullRequests) {
    // 新方式の公開PR（hotfixを含む）もmainへ入ってデプロイを起こすので数える（#5901）
    if ((pullRequest.kind !== "release" && !isPublishPullRequest(pullRequest)) || pullRequest.mergedAt === null) continue;
    const current = byRepository.get(pullRequest.repositoryFullName);
    if (current === undefined || current < pullRequest.mergedAt) {
      byRepository.set(pullRequest.repositoryFullName, pullRequest.mergedAt);
    }
  }
  return byRepository;
}

/**
 * mainマージ後で記録から版が分からない工程へ、直近にマージしたリリースPRの**タイトルの版**を入れる（#5788）。
 * 直近に公開した版（`releasedVersion`）で補った値は使わない——RCはタイトルに版が無く、マージ直後はまだ
 * 前の版のままなので、分からないままにする
 */
function fillMergedJourneyVersion(
  journey: ReleaseJourney | null,
  latestMergedRelease: PullRequestSummary | null,
): ReleaseJourney | null {
  if (!journey || journey.version !== null || !latestMergedRelease || !isReleaseJourneyMerged(journey)) return journey;
  return { ...journey, version: releaseVersionFromTitle(latestMergedRelease.title) };
}

/**
 * 本番の版。最新のリリースPRのタイトルから取る。新方式のリリース候補（`リリース候補 RC-13`）は
 * タイトルに版を含まないので、公開時に記録した版（`releasedVersion`）で補う（#4848）。
 * **古いリリースPRの版へ遡らない**——本番の版とずれた値を出すより、出さない方がよい。
 */
export function resolveLatestVersion(
  releases: { version: string | null }[],
  releasedVersion: string | null,
): string | null {
  const latest = releases.at(-1);
  if (latest === undefined) return releasedVersion;
  return latest.version ?? releasedVersion;
}

/**
 * 本番へ出たリリースPRの一覧（古い順）。版はPRタイトルから取り、取れないとき（新方式のリリース候補
 * `リリース候補 RC-23`。#5154）は公開時の記録（PR番号→版）で補う。それでも無い**最新の1件だけ**は、
 * 従来どおり直近に公開した版（`releasedVersion`）で補う。古い束へは流用しない（ずれた版を出すより出さない）
 */
function collectReleases(
  pullRequests: PullRequestSummary[],
  versionByPr: Record<number, string> | null = null,
  latestReleasedVersion: string | null = null,
): MergedRelease[] {
  const releases = pullRequests
    .filter((pullRequest) => isWorkCarryingRelease(pullRequest) && pullRequest.mergedAt !== null)
    .map((pullRequest) => ({
      mergedAt: new Date(pullRequest.mergedAt as string).getTime(),
      frozenAt: new Date(releaseContentFrozenAt(pullRequest)).getTime(),
      version: releaseVersionFromTitle(pullRequest.title) ?? versionByPr?.[pullRequest.number] ?? null,
      pullRequestNumber: pullRequest.number,
      headRef: pullRequest.headRef,
      pullRequest,
    }))
    .sort((a, b) => a.mergedAt - b.mergedAt);
  const latest = releases.at(-1);
  if (latest !== undefined && latest.version === null) latest.version = latestReleasedVersion;
  return releases;
}

/**
 * developの作業を本番へ運ぶリリースPRか。旧方式のリリースPR・RCに加え、新方式の通常公開
 * （`release/<番号>`→main。#5713）を含む。**hotfixの公開は含めない**——mainの先端から切るので
 * developの作業を持たず、運び手にすると未公開の作業まで「公開済み」になる（#5901）
 */
function isWorkCarryingRelease(pullRequest: PullRequestSummary): boolean {
  if (pullRequest.kind === "release") return true;
  return isPublishPullRequest(pullRequest) && !isHotfixPublishPullRequest(pullRequest);
}

/**
 * 作業レーンに出さない、リリースの配管のPR（#5901）。
 * - 新方式の公開PR（`release/<番号>`→main）。openもマージ済みも、作業ではない
 * - マージ済みの同期PR（mainをdevelopへ戻す`release-sync/*`）。中身はmainにあるのに、凍結後に
 *   developへ入るため必ず「未公開」に数えられていた。止まっているものに気付けるよう、openは残す
 */
function isReleasePlumbingPullRequest(pullRequest: PullRequestSummary): boolean {
  if (isPublishPullRequest(pullRequest)) return true;
  return pullRequest.merged && pullRequest.baseRef === DEVELOP_BRANCH && isDevelopSyncHeadRef(pullRequest.headRef);
}

function latestMergedAt(values: (string | null)[]): string | null {
  let latest: string | null = null;
  for (const value of values) {
    if (value !== null && (latest === null || new Date(value).getTime() > new Date(latest).getTime())) latest = value;
  }
  return latest;
}

/**
 * mainへマージしてから、そのデプロイ実行が現れるまで「デプロイ待ち」と出し続ける上限（#1579）。
 *
 * **`deploy.yml`がmainへのpushで走らないリポジトリでは、待っている実行が永久に現れない。**
 * その場合まで「待ち」と言い続けると、いつまでも本番の状態を言い当てられないバッジが残るため、
 * この時間を過ぎたら判定できなかったもの（＝従来どおりの表示）へ縮退させる。
 */
const DEPLOY_WAIT_LIMIT_MS = 15 * 60 * 1000;

/**
 * mainへ入った変更が本番へ届いたかを、`deploy.yml`の最新実行から判定する（#1579）。
 *
 * **リリースPRのマージ＝本番反映ではない。** マージの後に`deploy.yml`が数分走り、その結果が
 * 出るまで本番には出ていない。画面はマージした瞬間に「◯/◯に本番反映」と言い切っていたため、
 * デプロイが実行中なのか落ちたのかが分からなかった（Issue #1579）。
 *
 * 突き合わせは**リリースPRのマージ時刻と実行の開始時刻の比較だけ**で行う。mainへのpushで走る
 * workflowなので、そのマージ以降に始まった実行が今回のデプロイになる。追加の取得は要らない。
 *
 * 判定できない場合（実行を1件も取得できない・比較する版が無い）はnullを返し、画面は
 * 従来の表示のままにする——**間違った状態を出すより「何も言わない」方がよい。**
 */
export function resolveDeployState({
  deployRun,
  releaseMergedAt,
  now,
}: {
  deployRun: BranchFlowDeployRun | null;
  /** いちばん新しくmainへ入ったリリースPRのマージ時刻（ISO8601）。無ければnull */
  releaseMergedAt: string | null;
  now: number;
}): BranchFlowDeployState | null {
  if (deployRun === null) return null;

  // 画面から起こした出し直し（#2020）。**その版が本番へ出たかどうかは、この実行からは分からない**
  // ——出し直しは、すでに出ている版をもう一度出しているだけ。状態は出すが、版の見出しの
  // 「本番反映」を取り消さないよう印を付けて渡す。
  const manual = deployRun.event === "workflow_dispatch";

  // 自動再実行（#2134）。`deploy-retry.yml`は同じrunのattemptを増やすので、`createdAt`も
  // `event`も初回のまま変わらない。**再実行されたことはこの値でしか分からない。**
  // 人がGitHubの画面から再実行した場合も2以上になるが、どちらも「1回やり直している」点は
  // 同じで、画面で言いたいこと（自分で押しに行く前にもう一度走っている）も変わらない。
  const autoRetried = deployRun.runAttempt > 1;

  if (releaseMergedAt !== null && !manual) {
    const mergedAt = new Date(releaseMergedAt).getTime();
    if (new Date(deployRun.createdAt).getTime() < mergedAt) {
      // 今回のマージに対する実行がまだ現れていない。上限を過ぎたら判定を諦める
      // まだ現れていない実行に試行回数は無い
      return now - mergedAt < DEPLOY_WAIT_LIMIT_MS
        ? { kind: "waiting", htmlUrl: null, runId: null, manual: false, autoRetried: false }
        : null;
    }
  }

  const runId = deployRun.id > 0 ? deployRun.id : null;
  if (deployRun.status !== "completed")
    return { kind: "running", htmlUrl: deployRun.htmlUrl, runId, manual, autoRetried };
  return deployRun.conclusion === "success"
    ? { kind: "success", htmlUrl: deployRun.htmlUrl, runId, manual, autoRetried }
    : { kind: "failure", htmlUrl: deployRun.htmlUrl, runId, manual, autoRetried };
}

/**
 * レーンを「どのバージョンで本番へ出たか」の束へ分ける（#1510）。
 *
 * 束の作り方は`resolveReleaseState`が既に済ませているので、ここはその結果で仕分けるだけ。
 * **追加のGitHub API取得は要らない。**
 *
 * - まだdevelopへ入っていないレーン（マージ待ち・PR未作成・未マージのクローズ）は`activeLanes`
 * - developへ入ったが本番未反映のレーンは、先頭の束（未リリース）
 * - `main`へ直接マージされたレーンは`merged-to-main`の束（#2911）。版ごとの束と日付順に並べる（#4863）
 * - 本番へ出たレーンは、それを運んだリリースPRごとの束
 * - どの版か特定できないレーン（取得したPRの範囲より古い）は`unassignedLanes`
 *
 * 先頭の未リリースの束は、**中身が空でもリリースPRか未リリースのコミットがあれば作る**——
 * 「これから何を出すのか」を置く場所であり、「リリースする」ボタンの居場所でもあるため。
 */
function groupLanesByRelease({
  lanes,
  releases,
  openReleasePullRequest,
  openBumpPullRequest,
  unreleasedCommits,
  pullRequests,
  deployState,
}: {
  lanes: BranchFlowLane[];
  releases: MergedRelease[];
  openReleasePullRequest: PullRequestSummary | null;
  /** openなバージョンバンプPR。先頭（未リリース）の束へ幹の一部として乗せる（#1548） */
  openBumpPullRequest: PullRequestSummary | null;
  unreleasedCommits: number;
  /** バンプPRの作成時刻から、リリースPRの凍結点を推定するのに使う（#3601） */
  pullRequests: PullRequestSummary[];
  /** 本番デプロイの状態。**いちばん新しくmainへ入った束にだけ乗せる**（#1579） */
  deployState: BranchFlowDeployState | null;
}): {
  activeLanes: BranchFlowLane[];
  releaseGroups: BranchFlowReleaseGroup[];
  unassignedLanes: BranchFlowLane[];
} {
  const activeLanes: BranchFlowLane[] = [];
  const pendingLanes: BranchFlowLane[] = [];
  const mergedToMainLanes: BranchFlowLane[] = [];
  const unassignedLanes: BranchFlowLane[] = [];
  const lanesByRelease = new Map<number, BranchFlowLane[]>();

  for (const lane of lanes) {
    if (lane.status !== "merged") {
      activeLanes.push(lane);
      continue;
    }
    // マージ時刻が無い（`releaseState`がnull）レーンも、版を決められない点は`unknown`と同じ
    if (lane.releaseState === null || lane.releaseState.kind === "unknown") {
      unassignedLanes.push(lane);
    } else if (lane.releaseState.kind === "merged-to-main") {
      mergedToMainLanes.push(lane);
    } else if (lane.releaseState.kind === "pending") {
      pendingLanes.push(lane);
    } else {
      const number = lane.releaseState.pullRequestNumber;
      lanesByRelease.set(number, [...(lanesByRelease.get(number) ?? []), lane]);
    }
  }

  // openなリリースPRが無く、最新のリリースPRが新方式のRCで本番デプロイが終わっていない間は、
  // そのRCに入った作業を「リリース候補」へ数える（#5227）
  const latestRelease = releases.at(-1)?.pullRequest ?? null;
  const deployingCandidate =
    openReleasePullRequest === null &&
    latestRelease !== null &&
    isReleaseCandidateHeadRef(latestRelease.headRef) &&
    deployState !== null &&
    deployState.kind !== "success"
      ? latestRelease
      : null;

  const releaseGroups: BranchFlowReleaseGroup[] = [];
  if (
    pendingLanes.length > 0 ||
    openReleasePullRequest !== null ||
    openBumpPullRequest !== null ||
    unreleasedCommits > 0
  ) {
    releaseGroups.push(
      toReleaseGroup({
        key: "unreleased",
        // 版はリリースPRのタイトルから取り、まだ無ければバンプPRのブランチ名（`release/vX.Y.Z`）
        // から取る（#1548）。バンプ中は次に出る版が既に決まっているため、「次のリリース」より
        // 版数を出すほうが状況を表す。
        version:
          (openReleasePullRequest ? releaseVersionFromTitle(openReleasePullRequest.title) : null) ??
          (openBumpPullRequest ? releaseVersionFromTitle(openBumpPullRequest.headRef) : null),
        pullRequest: openReleasePullRequest,
        bumpPullRequest: openBumpPullRequest,
        frozenAt: mergedBumpPullRequestCreatedAt(pullRequests, openReleasePullRequest),
        ...(deployingCandidate ? { deployingCandidate } : {}),
        mergedAt: null,
        // まだmainへ入っていない束にデプロイの状態は無い
        deploy: null,
        lanes: pendingLanes.sort(compareLanes),
      }),
    );
  }

  // `main`へ直接マージされた作業の束（#2911）。版ごとの束と一緒に**日付の新しい順**へ差し込む（#4863）。
  // 以前は日付に関係なく版ごとの束の前に置いていたため、古い直接マージ（本番デプロイの復旧PRなど）が
  // 最新の版より上に出て、最新のリリースに見えた。
  // developを経由しないリポジトリ（vps・subpc・docs等）ではリリースPRが1件も無いか、あっても
  // 古い版だけなので、日付順でもこの束が先頭に来る——既定で出すのは配列の先頭からの連続した
  // 並びだけ（#1586・#1711）なので、直近の作業が「過去のリリース」へ畳まれることはない。
  // 束は1つしか作らないため、直接マージが多くても版の束を押し出すのは高々1枠。
  const sortedMergedToMainLanes = mergedToMainLanes.sort(compareLanes);
  const mergedToMainGroup =
    sortedMergedToMainLanes.length > 0
      ? toReleaseGroup({
          key: MERGED_TO_MAIN_GROUP_KEY,
          // 版もリリースPRも無い。見出しは画面がkeyから決める
          version: null,
          pullRequest: null,
          bumpPullRequest: null,
          // 束の日付は、この束に入っている作業のうち最後にmainへ入った時刻
          mergedAt: laneMergedAts(sortedMergedToMainLanes).at(-1) ?? null,
          // デプロイの状態はリリースPRのマージ時刻と突き合わせて決まる（#1579）ため、
          // リリースPRを持たないこの束については何も言えない
          deploy: null,
          lanes: sortedMergedToMainLanes,
        })
      : null;

  const latestReleaseNumber = releases.at(-1)?.pullRequestNumber ?? null;

  // 本番へ出た束は新しい順。中身が1本も無い版は、画面に出しても線が増えるだけなので作らない
  for (const release of [...releases].reverse()) {
    const groupLanes = lanesByRelease.get(release.pullRequestNumber);
    if (!groupLanes || groupLanes.length === 0) continue;
    releaseGroups.push(
      toReleaseGroup({
        key: `release-${release.pullRequestNumber}`,
        version: release.version,
        pullRequest: release.pullRequest,
        // 本番へ出た束にバンプPRは出さない（版の見出しがそれを表している）
        bumpPullRequest: null,
        mergedAt: release.pullRequest.mergedAt,
        // 判定に使うのはmainの最新の実行なので、それ以前の版については何も言えない（#1579）
        deploy: release.pullRequestNumber === latestReleaseNumber ? deployState : null,
        lanes: groupLanes.sort(compareLanes),
      }),
    );
  }

  if (mergedToMainGroup !== null) {
    // 自分より古い最初の版の束の前へ入れる。**同時刻なら版の束を先に出す**（版を持つ束のほうが
    // 「いま本番に出ているもの」を表すため）。日付が取れない場合は、直近の作業を見失わないよう
    // 従来どおり版ごとの束の前に置く
    const mergedAt =
      mergedToMainGroup.mergedAt === null ? null : new Date(mergedToMainGroup.mergedAt).getTime();
    const index = releaseGroups.findIndex(
      (group) =>
        group.mergedAt !== null && (mergedAt === null || new Date(group.mergedAt).getTime() < mergedAt),
    );
    releaseGroups.splice(index === -1 ? releaseGroups.length : index, 0, mergedToMainGroup);
  }

  return {
    activeLanes: activeLanes.sort(compareLanes),
    releaseGroups,
    unassignedLanes: unassignedLanes.sort(compareLanes),
  };
}

/** レーン群がマージされた時刻を古い順に並べたもの（#2911） */
function laneMergedAts(lanes: BranchFlowLane[]): string[] {
  return lanes
    .flatMap((lane) =>
      lane.pullRequests
        .filter((pullRequest) => pullRequest.merged && pullRequest.mergedAt !== null)
        .map((pullRequest) => pullRequest.mergedAt as string),
    )
    .sort();
}

/**
 * リリースPRの凍結後にdevelopへマージされた作業があるか（#3601）。「修正を入れて作り直す」を
 * 出すかどうかの判定で、**追加のGitHub API取得は要らない**（束が持つレーンと、リリースPRの
 * 凍結点の推定時刻`frozenAt`だけで決まる）。
 *
 * **基準はリリースPRの作成時刻ではなくバンプPRの作成時刻**（凍結点）。リリースPRの作成は
 * それより数分遅く、その間にdevelopへ入った修正はリリースPRに乗っていない（サーバーの
 * 比較基点`releaseHeadSha`と同じ側に揃える）。
 *
 * 凍結後に入った変更が無いと、作り直しても中身が変わらない。リリースPRが無い束、または
 * 凍結ブランチでない旧世代のリリースPR（head=develop）ではfalse（そもそも作り直さない）。
 */
export function hasChangesAfterReleaseFreeze(
  group: Pick<BranchFlowReleaseGroup, "pullRequest" | "lanes" | "frozenAt">,
): boolean {
  return splitLanesByReleaseFreeze(group).afterFreeze.length > 0;
}

/**
 * 候補PRへ適用済みのrevisionで取り込まれた作業PRの番号（#5103）。**証拠が取れなければ空**
 * （記録が無い・読めない・候補PRの現在のheadが記録の先端と違う＝古い記録のときは断定しない）
 */
function importedPullRequestNumbers(release: PullRequestSummary): Set<number> {
  const rc = release.releaseChecks?.rc;
  if (!rc?.importedPrs || !rc.currentHeadShas?.includes(release.headSha)) return new Set();
  return new Set(rc.importedPrs.map((pr) => pr.number));
}

/**
 * 未リリースの束のレーンを、リリースPRの凍結の前後で分ける（#3664）。
 *
 * 凍結後にdevelopへ入った作業（`afterFreeze`）はそのリリースに含まれず次のリリースへ回るので、
 * 画面ではリリース見出しの上へ出す。**基準は「レーン内の最新のマージ時刻が凍結点より後」**で、
 * 「修正を入れて作り直す」の判定（`hasChangesAfterReleaseFreeze`）もここから導く（食い違わせない）。
 * リリースPRが無い束・凍結ブランチでない旧世代のリリースPRでは分けず、全て`included`に入れる。
 */
export function splitLanesByReleaseFreeze(
  group: Pick<BranchFlowReleaseGroup, "pullRequest" | "lanes" | "frozenAt">,
): { afterFreeze: BranchFlowLane[]; included: BranchFlowLane[] } {
  return splitLanesByFreezeOf(group.pullRequest, group.frozenAt, group.lanes);
}

function splitLanesByFreezeOf(
  release: PullRequestSummary | null,
  groupFrozenAt: string | undefined,
  groupLanes: BranchFlowLane[],
): { afterFreeze: BranchFlowLane[]; included: BranchFlowLane[] } {
  if (release === null || !isReleaseCandidateHeadRef(release.headRef)) {
    return { afterFreeze: [], included: groupLanes };
  }
  const frozenAt = new Date(groupFrozenAt ?? releaseContentFrozenAt(release)).getTime();
  const imported = importedPullRequestNumbers(release);
  const afterFreeze: BranchFlowLane[] = [];
  const included: BranchFlowLane[] = [];
  for (const lane of groupLanes) {
    const latest = laneMergedAts([lane]).at(-1);
    const late =
      latest !== undefined &&
      new Date(latest).getTime() > frozenAt &&
      // 凍結後にマージされたPRが全て適用済みrevisionで取り込まれていれば、候補に入っている（#5103）
      !lane.pullRequests.every(
        (pullRequest) =>
          !pullRequest.merged ||
          pullRequest.mergedAt === null ||
          new Date(pullRequest.mergedAt).getTime() <= frozenAt ||
          imported.has(pullRequest.number),
      );
    (late ? afterFreeze : included).push(lane);
  }
  return { afterFreeze, included };
}

/**
 * 束のレーンを「リリース候補のPR」（`included`）と「完了したPR」（`waiting`）に分ける（#4787・#4830）。
 *
 * - リリース済みの束: 全て`included`（従来どおり）
 * - 未リリースでリリースPRが無い（リリース候補を作っていない）束: 全て`waiting`
 * - 未リリースでリリースPRがある束: 凍結の前後で分ける（`splitLanesByReleaseFreeze`。凍結後のレーンが`waiting`）
 */
export function splitLanesByReleaseCandidate(
  group: Pick<BranchFlowReleaseGroup, "pullRequest" | "lanes" | "frozenAt" | "mergedAt"> &
    Partial<Pick<BranchFlowReleaseGroup, "deployingCandidate">>,
): { included: BranchFlowLane[]; waiting: BranchFlowLane[] } {
  if (group.mergedAt !== null) return { included: group.lanes, waiting: [] };
  if (group.pullRequest === null) {
    // 本番反映中のRC（mainへマージ済み・デプロイ未完了）に入った作業はまだ`pending`のままなので、
    // その候補の凍結基準で分ける（#5227）。`pullRequest`は渡していないので、他の判定には影響しない
    if (group.deployingCandidate) {
      const { afterFreeze, included } = splitLanesByFreezeOf(group.deployingCandidate, undefined, group.lanes);
      return { included, waiting: afterFreeze };
    }
    return { included: [], waiting: group.lanes };
  }
  const { afterFreeze, included } = splitLanesByReleaseFreeze(group);
  return { included, waiting: afterFreeze };
}

/** 未リリース件数を「候補に入っていない／入っている」に分けたもの（#5489） */
export type UnreleasedCandidateSplit = {
  /** 候補ができた後に増えるなどして、次の本番候補に入っていない件数。候補が無ければ0 */
  outsideCount: number;
  /** 本番候補に入っている件数。候補が無ければ0（分けずに総数だけを出す） */
  insideCount: number;
  /** 候補（リリースPR・本番反映中の候補）が1つでもあるか。falseなら分けて出さない */
  hasCandidate: boolean;
};

/**
 * 未リリースの件数（`repositoryUnreleasedSummary`）を、本番候補に入っている分と入っていない分へ分ける（#5489）。
 *
 * 振り分けは「リリース候補」の見出しへ入れるレーンと同じ規則（`splitLanesByReleaseCandidate`）で、
 * 画面の他の部分と食い違わせない。**候補が無い（リリースPR・本番反映中の候補が無い）ときは分けない**
 * ——全てが「入っていない」側になり、2つの数字を並べる意味が無いため`hasCandidate=false`で返す。
 *
 * 総数はコミット単位の既存の数、候補外はレーン数で数えるため、**候補外は総数を超えないよう上限を掛け**、
 * 候補入りは「総数−候補外」とする。
 */
export function splitUnreleasedByReleaseCandidate(repository: {
  release: { comparison: BranchComparison | null };
  productionSuspension: string | null;
  releaseGroups: BranchFlowReleaseGroup[];
}): UnreleasedCandidateSplit {
  const total = repositoryUnreleasedSummary(repository).count;
  const group = repository.releaseGroups.find(
    (candidate) => candidate.mergedAt === null && candidate.key !== MERGED_TO_MAIN_GROUP_KEY,
  );
  const hasCandidate = !!group && (group.pullRequest !== null || !!group.deployingCandidate);
  if (total === 0 || !group || !hasCandidate) {
    return { outsideCount: 0, insideCount: total, hasCandidate: false };
  }
  const outsideCount = Math.min(total, splitLanesByReleaseCandidate(group).waiting.length);
  return { outsideCount, insideCount: total - outsideCount, hasCandidate: true };
}

/** リリースPRの版に対応する、マージ済みバンプPR（`release/v<版>`）の作成時刻。無ければundefined */
function mergedBumpPullRequestCreatedAt(
  pullRequests: PullRequestSummary[],
  release: PullRequestSummary | null,
): string | undefined {
  const version = release ? releaseVersionFromTitle(release.title) : null;
  if (version === null) return undefined;
  return pullRequests.find(
    (pullRequest) =>
      pullRequest.kind === "version-bump" &&
      pullRequest.merged &&
      pullRequest.headRef === `release/v${version}`,
  )?.createdAt;
}

function toReleaseGroup(
  group: Omit<BranchFlowReleaseGroup, "openManualStepCount">,
): BranchFlowReleaseGroup {
  return {
    ...group,
    openManualStepCount: countOpenManualSteps(group.lanes),
  };
}

/**
 * 未完了の手作業Issueの件数（#1586）。
 *
 * **番号で重複を除く。** 同じIssueが複数のブランチで作業された場合、手作業は起点Issue番号で
 * 引いているためレーンの本数だけ現れ、そのまま数えると二重に数えることになる。
 */
export function countOpenManualSteps(lanes: BranchFlowLane[]): number {
  return new Set(
    lanes.flatMap((lane) =>
      lane.manualSteps
        .filter((manualStep) => manualStep.state === "open")
        .map((manualStep) => manualStep.number),
    ),
  ).size;
}

function isManualStepIssue(issue: BranchFlowIssueSource): boolean {
  return (issue.labels ?? []).includes(MANUAL_STEP_LABEL);
}

/**
 * 手作業Issue（`71.manual-step`）を、起点Issueの番号ごとにまとめる（#1510）。
 *
 * 手作業Issueの本文は`## 関連`の見出しに起点Issueの番号を書く決まり
 * （[docs/multi-agent/labels.md](../../docs/multi-agent/labels.md)）なので、そこを読む。
 * 見出しが無い場合だけ「起点」の語を含む行へ落とす——**本文の先頭から最初の`#番号`を
 * 拾うのは誤り**で、`## 前提条件`に「#1461がdevelopへマージされた後」のような
 * 別のIssueへの参照が入るため。
 */
function collectManualSteps(
  issues: BranchFlowIssueSource[],
): Map<number, BranchFlowManualStep[]> {
  const byOrigin = new Map<number, BranchFlowManualStep[]>();

  for (const issue of issues) {
    if (!isManualStepIssue(issue)) continue;
    const origin = extractManualStepOrigin(issue.body ?? null);
    if (origin === null || origin === issue.number) continue;
    byOrigin.set(origin, [
      ...(byOrigin.get(origin) ?? []),
      { number: issue.number, title: issue.title, state: issue.state },
    ]);
  }

  for (const manualSteps of byOrigin.values()) {
    // 未完了を先に、あとは番号の新しい順。手を動かす必要があるものが上に来る
    manualSteps.sort((a, b) => {
      if (a.state !== b.state) return a.state === "open" ? -1 : 1;
      return b.number - a.number;
    });
  }

  return byOrigin;
}

const ISSUE_REFERENCE_PATTERN = /#(\d+)/;
const RELATED_HEADING_PATTERN = /^##\s*関連\s*$/;
const HEADING_PATTERN = /^##\s/;

/** 手作業Issueの本文から起点Issueの番号を取る。見つからなければnull */
export function extractManualStepOrigin(body: string | null): number | null {
  if (!body) return null;
  const lines = body.split("\n");

  const headingIndex = lines.findIndex((line) => RELATED_HEADING_PATTERN.test(line.trim()));
  if (headingIndex >= 0) {
    const rest = lines.slice(headingIndex + 1);
    const nextHeading = rest.findIndex((line) => HEADING_PATTERN.test(line));
    const section = (nextHeading === -1 ? rest : rest.slice(0, nextHeading)).join("\n");
    const number = ISSUE_REFERENCE_PATTERN.exec(section)?.[1];
    if (number) return Number(number);
  }

  const originLine = lines.find((line) => line.includes("起点"));
  const fromOriginLine = originLine ? ISSUE_REFERENCE_PATTERN.exec(originLine)?.[1] : undefined;
  return fromOriginLine ? Number(fromOriginLine) : null;
}

/**
 * マージ済みの作業が本番へ届いているかを判定する（#1455・#2489）。
 *
 * **作業PRがdevelopへ入った後、最初に内容を凍結したリリースPRがその変更を本番へ運ぶ**ので、
 * タイムスタンプの比較だけで版が決まる（追加のAPI呼び出しが要らない）。
 *
 * 比べる相手はリリースPRのマージ時刻ではなく**凍結時刻**（`releaseContentFrozenAt`）。
 * `release-main/vX.Y.Z`をheadにするリリースPRは作成時点で内容が止まっており、その後に
 * developへ入った作業は次のリリースへ回る（#2117）。マージ時刻で比べていたころは、
 * リリースPRが開いている間にdevelopへ入った作業まで「その版で本番反映」と出ていた（#2489）。
 *
 * クローズ済みPRの取得は直近30件（更新が新しい順）で打ち切っているが、**作業PRが取得できて
 * いれば、その後にマージされたリリースPRも取得できている**——後からマージされたPRの方が
 * 更新が新しく、先に切り捨てられることはないため。よって「後続のリリースが1件も無い」は
 * 「まだ本番へ出ていない」と読んでよい。
 *
 * 例外はリリースPRを1件も取得できていない場合で、そのときは比較の材料が無いだけかもしれない
 * ので`unknown`にする——**間違った版を出すより「分からない」と出す方がよい。**
 */
function resolveReleaseState(
  mergedAtIso: string | null,
  releases: MergedRelease[],
  workNumber: number | null,
  drops: ReleaseDrops,
): BranchFlowReleaseState {
  if (mergedAtIso === null || releases.length === 0) return { kind: "unknown" };

  const found = findCarryingRelease({
    releases,
    workNumber: workNumber ?? 0,
    mergedAt: new Date(mergedAtIso).getTime(),
    ...drops,
  });
  if (found.release) {
    return { kind: "released", version: found.release.version, pullRequestNumber: found.release.pullRequestNumber };
  }
  // 公開から外された後、戻した記録が無いまま次のリリースが出ていれば、どの版かは言えない（#5922）
  return found.dropped && found.laterReleases ? { kind: "unknown" } : { kind: "pending" };
}

/**
 * レーン1本の版を、4つの材料をこの優先順で突き合わせて決める（#2661・#2704・#2911）。
 *
 * 0. **作業PRが`main`へ直接マージされているなら`merged-to-main`**（#2911）。以降の判定は
 *    どれも「作業はdevelopへ入り、リリースPRがmainへ運ぶ」前提で組んであり、developを
 *    通らない変更に当てると必ず答えを外す。
 * 1. **`develop`の中身が`main`に入りきっているなら`pending`にしない**（#2704）。
 *    「出すものが無い」ことは`unreleasedCommitCount`が実差分から確認済みなので、
 *    そこにコミットの到達だけを見る判定を重ねると「次のリリースに乗る変更」が消えなくなる。
 *    ただし**どの版が運んだかまでは言えない**ので`unknown`（「どの版で本番へ出たか特定
 *    できない変更」）へ落とす——`released`と言い切ると、実際には出ていない版を名乗る。
 * 2. developとmainの実差分で「まだ出ていない」と確認できたブランチは`pending`（#2661）
 * 3. どちらでもなければタイムスタンプの比較（`resolveReleaseState`）
 */
function resolveLaneReleaseState({
  branchName,
  mergedAt,
  mergedBaseRef,
  workNumber,
  releases,
  drops,
  unreleasedHeadRefs,
  developContentInMain,
}: {
  branchName: string;
  mergedAt: string;
  /** そのレーンで最後にマージされたPRのbase。`main`ならdevelopを経由していない（#2911） */
  mergedBaseRef: string | null;
  /** そのレーンで最後にマージされたPR。公開から外されたかの突き合わせに使う */
  workNumber: number | null;
  releases: MergedRelease[];
  drops: ReleaseDrops;
  unreleasedHeadRefs: ReadonlySet<string>;
  developContentInMain: boolean;
}): BranchFlowReleaseState {
  if (mergedBaseRef === MAIN_BRANCH) return { kind: "merged-to-main" };
  if (developContentInMain) {
    const state = resolveReleaseState(mergedAt, releases, workNumber, drops);
    // 公開から外された変更は中身がmainに無いので、`pending`のまま残す（#5922）
    const dropped = releases.some((release) => drops.droppedByReleasePr?.[release.pullRequestNumber]?.includes(workNumber ?? 0));
    return state.kind === "pending" && !dropped ? { kind: "unknown" } : state;
  }
  return unreleasedHeadRefs.has(branchName)
    ? { kind: "pending" }
    : resolveReleaseState(mergedAt, releases, workNumber, drops);
}

function buildLane({
  branchName,
  pullRequests,
  issueByNumber,
  pullRequestByNumber,
  releases,
  drops,
  manualStepsByIssue,
  unreleasedHeadRefs,
  developContentInMain,
  prerequisiteReadiness,
}: {
  branchName: string;
  pullRequests: PullRequestSummary[];
  issueByNumber: Map<number, BranchFlowIssueSource>;
  /** 同じリポジトリのPR（番号→PR）。参照先がPRかIssueかの判定に使う（#4529） */
  pullRequestByNumber: Map<number, PullRequestSummary>;
  releases: MergedRelease[];
  drops: ReleaseDrops;
  manualStepsByIssue: Map<number, BranchFlowManualStep[]>;
  /** developとmainの差分から「まだ本番へ出ていない」と確認できたブランチ名（#2661） */
  unreleasedHeadRefs: ReadonlySet<string>;
  /** developの中身がmainに入りきっているか（#2704。`isDevelopContentInMain`） */
  developContentInMain: boolean;
  /** Issueのid → 前提の判定（#4748） */
  prerequisiteReadiness?: ManualStepReadinessMap;
}): BranchFlowLane {
  // openなPRを先頭に、あとは更新が新しい順。1本のブランチで作り直した2本目のPRがある場合に、
  // 「今生きているPR」が先に来るようにする。
  const sorted = [...pullRequests].sort((a, b) => {
    if (a.state !== b.state) return a.state === "open" ? -1 : 1;
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });

  // 参照先がPRと確認できる番号（Issueキャッシュに無いもの）はIssueとして扱わない（#4529）。
  // ブランチ名の`issue-<番号>`だけは作業Issueの宣言なので常にIssueとして扱う。
  const branchIssueNumber = extractLinkedIssueNumber({ headRef: branchName, title: "", body: null });
  const isPullRequestReference = (number: number) =>
    number !== branchIssueNumber &&
    !issueByNumber.has(number) &&
    pullRequestByNumber.has(number);

  const orderedNumbers = [
    ...new Set(
      sorted.flatMap((pullRequest) => [
        ...(pullRequest.linkedIssueNumber === null ? [] : [pullRequest.linkedIssueNumber]),
        ...pullRequest.linkedIssueNumbers,
      ]),
    ),
  ];
  const issueNumbers = orderedNumbers.filter((number) => !isPullRequestReference(number));
  const ownNumbers = new Set(sorted.map((pullRequest) => pullRequest.number));
  const referencedPullRequests = orderedNumbers
    .filter((number) => isPullRequestReference(number) && !ownNumbers.has(number))
    .map((number) => pullRequestByNumber.get(number) as PullRequestSummary)
    .map((pullRequest) => ({
      number: pullRequest.number,
      title: pullRequest.title,
      htmlUrl: pullRequest.htmlUrl,
      state: pullRequest.state,
      merged: pullRequest.merged,
      kind: pullRequest.kind,
    }));

  // PRが無い（＝タイトル・本文が無い）ブランチは、ブランチ名の規約からだけ引く。
  const issueNumber = issueNumbers[0] ?? branchIssueNumber;

  const issue = issueNumber === null ? null : issueByNumber.get(issueNumber) ?? null;

  // 1本のPRが複数のIssueを扱っている場合の残り（#1455）。順序はPRの並び（openが先）と
  // 参照の確度をそのまま引き継ぐ。
  const relatedIssueNumbers = issueNumbers.filter((number) => number !== issueNumber);

  // 版が意味を持つのは「マージされた変更」だけ。複数PRがぶら下がるレーンでは、
  // 実際にdevelopへ入ったマージ（最後にマージされたもの）を基準にする。
  // **baseもここから取る**（#2911）。`main`へ直接マージされたレーンは、リリースPRとの
  // 突き合わせでは版を決められない（そもそも運んだリリースPRが存在しない）。
  const lastMerged = pullRequests
    .filter((pullRequest) => pullRequest.merged && pullRequest.mergedAt !== null)
    .sort((a, b) => (a.mergedAt as string).localeCompare(b.mergedAt as string))
    .at(-1);
  const mergedAt = lastMerged?.mergedAt ?? undefined;
  const releaseState =
    mergedAt === undefined || mergedAt === null
      ? null
      : resolveLaneReleaseState({
          branchName,
          mergedAt,
          mergedBaseRef: lastMerged?.baseRef ?? null,
          workNumber: lastMerged?.number ?? null,
          releases,
          drops,
          unreleasedHeadRefs,
          developContentInMain,
        });
  const trackIssue = (source: BranchFlowIssueSource | null | undefined, ref: BranchFlowIssueRef) =>
    source
      ? { ...ref, tracking: resolveIssueTracking({ issue: source, readiness: prerequisiteReadiness, releaseState }) }
      : ref;
  const mainRef = issueNumber === null ? null : toIssueRefOrNumber(issueNumber, issue);
  const manualSteps = (issueNumber === null ? [] : (manualStepsByIssue.get(issueNumber) ?? [])).map(
    (manualStep) => ({
      ...manualStep,
      tracking: resolveIssueTracking({
        issue: issueByNumber.get(manualStep.number) ?? null,
        readiness: prerequisiteReadiness,
        releaseState,
        manualStep: true,
      }),
    }),
  );

  return {
    key: branchName,
    branchName,
    kind: sorted[0]?.kind ?? classifyPullRequest({ baseRef: DEVELOP_BRANCH, headRef: branchName }),
    pullRequests: sorted,
    issue: mainRef === null ? null : trackIssue(issue, mainRef),
    relatedIssues: relatedIssueNumbers.map((number) => {
      const related = issueByNumber.get(number) ?? null;
      return trackIssue(related, toIssueRefOrNumber(number, related));
    }),
    referencedPullRequests,
    status: resolveLaneStatus(sorted),
    releaseState,
    // 手作業は「対応Issueから生まれたもの」なので、関連Issueぶんまでは拾わない
    manualSteps,
    featureIncomplete: resolveFeatureIncomplete({
      releaseState,
      issue: issue && issueNumber !== null ? { number: issueNumber, state: issue.state } : null,
      manualSteps,
    }),
    updatedAt: sorted[0]?.updatedAt ?? null,
  };
}

/**
 * Issue1件の現在地・前提・リリース前後（#4748）。Issue詳細・一覧（`resolveWorkStatus`）と同じく、
 * 本人の操作待ちを依存待ちより優先する。openでないIssueは何も言わない（完了済みを待ち扱いしない）。
 *
 * リリース前後の規則: 手作業Issueは版が出た後に残る作業＝`post-release`。それ以外は、レーンが
 * まだ本番へ届いていない（未マージ・developまで）間だけ`pre-release`。本番へ届いた後は言わない。
 */
export function resolveIssueTracking({
  issue,
  readiness,
  releaseState,
  manualStep = false,
}: {
  issue: BranchFlowIssueSource | null;
  readiness?: ManualStepReadinessMap;
  releaseState: BranchFlowReleaseState | null;
  manualStep?: boolean;
}): BranchFlowIssueTracking | null {
  if (!issue || issue.state !== "open") return null;
  const blocking = (issue.id ? readiness?.get(issue.id)?.blocking : undefined) ?? [];
  const waitKind = (issue.labels ?? []).includes(CHECK_USER_LABEL)
    ? "user_action"
    : blocking.length > 0
      ? "dependency_wait"
      : null;
  const timing =
    manualStep || isManualStepIssue(issue)
      ? "post-release"
      : releaseState === null || releaseState.kind === "pending"
        ? "pre-release"
        : null;
  if (waitKind === null && timing === null) return null;
  return {
    waitKind,
    blocking: blocking.map((item) => ({
      reference: formatManualStepReference(item, issue.repositoryFullName),
      label: item.label,
    })),
    timing,
  };
}

/** 本番へ届いたのに残っている作業を文にする。届いていないレーンは空（#4748） */
function resolveFeatureIncomplete({
  releaseState,
  issue,
  manualSteps,
}: {
  releaseState: BranchFlowReleaseState | null;
  issue: { number: number; state: "open" | "closed" } | null;
  manualSteps: BranchFlowManualStep[];
}): string[] {
  if (releaseState?.kind !== "released" && releaseState?.kind !== "merged-to-main") return [];
  return [
    ...(issue?.state === "open" ? [`Issue #${issue.number}（本番での確認などが残っています）`] : []),
    ...manualSteps
      .filter((manualStep) => manualStep.state === "open")
      .map((manualStep) => `手作業 #${manualStep.number}`),
  ];
}

/**
 * レーンの状態。PRが1件も無いレーンは、実在が確認できたブランチからしか作られないので
 * 「ブランチはあるがPRが無い」と読んでよい。
 */
function resolveLaneStatus(pullRequests: PullRequestSummary[]): BranchFlowLaneStatus {
  if (pullRequests.length === 0) return "no-pull-request";
  if (pullRequests.some((pullRequest) => pullRequest.state === "open")) return "open";
  return pullRequests.some((pullRequest) => pullRequest.merged) ? "merged" : "closed";
}

function compareLanes(a: BranchFlowLane, b: BranchFlowLane): number {
  const byStatus = laneOrder(a) - laneOrder(b);
  if (byStatus !== 0) return byStatus;
  // 更新日時を持たない（PRが無い）レーン同士はブランチ名で安定させる。
  if (a.updatedAt && b.updatedAt) {
    const byUpdated = new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    if (byUpdated !== 0) return byUpdated;
  } else if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt ? -1 : 1;
  }
  return a.branchName.localeCompare(b.branchName);
}

/** DBキャッシュに無いIssueでも、番号だけは残して画面に出す */
function toIssueRefOrNumber(
  number: number,
  issue: BranchFlowIssueSource | null,
): BranchFlowIssueRef {
  return issue ? toIssueRef(issue) : { number, title: null, progress: null, state: null };
}

function toIssueRef(issue: BranchFlowIssueSource): BranchFlowIssueRef {
  return {
    number: issue.number,
    title: issue.title,
    progress: resolveProgressStatus(issue),
    state: issue.state,
  };
}

/** 実行中のCI・レビューの件数を0にした集計。工程バッジが同じ実行を表示するときに二重表示を避ける（#4602） */
function withoutRunningCounts(summary: PullRequestHealthSummary): PullRequestHealthSummary {
  return { ...summary, counts: { ...summary.counts, "ci-running": 0, "review-running": 0 } };
}
