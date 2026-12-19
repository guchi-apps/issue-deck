import type {
  AiReview,
  AiReviewState,
  MergeJudgement,
  MergeJudgementStep,
} from "@/lib/github/check-rollup";
import { developSyncDisplayState } from "@/lib/develop-sync-display";
import { isReleaseJourneyNeedingUser, resolvePullRequestJourney } from "@/lib/release-journey";
import {
  needsReviewAttention,
  type PullRequestReviewVerdict,
} from "@/lib/github/pull-request-review-verdict";
import { isReviewNotRun, resolveReviewVerdictFreshness, reviewStoppedReason } from "@/lib/github/review-verdict-freshness";
import { isPromotionPullRequest } from "@/lib/knowledge-promotion-pr";
import type { CiState } from "@/lib/github/release-api";
import { findActiveSnooze, type SnoozeMap } from "@/lib/snooze";
import { isDeployRecoveryHeadRef, isRcReleaseCandidateHeadRef } from "@/lib/release-branch";
import { isPublishPullRequest } from "@/lib/publish-flow/branch";
import { isPublicationWaitingForUser } from "@/lib/pull-request-publication";
import type {
  PullRequestKind,
  PullRequestSummary,
  PullRequestViewId,
} from "@/types/pull-request";

/** Issue専用ブランチの命名規約（`scripts/start-issue.sh`が作成する`issue-<番号>`） */
const ISSUE_BRANCH_PATTERN = /^issue-(\d+)$/;

/** バージョンバンプPRのheadブランチ（`release-develop-to-main.yml`が作る`release/vX.Y.Z`） */
const VERSION_BUMP_BRANCH_PREFIX = "release/v";

/**
 * リリースPR（→`main`）のheadブランチ（`release-develop-to-main.yml`が作る
 * `release-main/vX.Y.Z`。#2117）。
 *
 * **`develop`そのものではなく固定したブランチをheadにする**のは、PRのheadが常にブランチの
 * 先端を追うため、`develop`のままだとバンプ後にdevelopへ入った変更まで同じリリースで
 * mainへ出てしまうから（更新履歴にも対象issueにも載らないまま出る）。
 *
 * `release/v`（バンプPR）と接頭辞が重ならない名前にしてある。ここを変えると
 * `classifyPullRequest`がリリースPRを`other`と判定し、リリース画面・ブランチ画面から
 * リリースPRが消える。
 */
export const RELEASE_BRANCH_PREFIX = "release-main/v";

/**
 * バージョンバンプPR（`release/vX.Y.Z`→`develop`）のheadか。
 *
 * `classifyPullRequest`のほか、未リリース件数の内訳（`lib/github/branches-api.ts`。#2333）が
 * マージコミットのメッセージから読んだブランチ名の判定にも使う。接頭辞を2か所に写さない。
 */
export function isVersionBumpHeadRef(headRef: string): boolean {
  return headRef.startsWith(VERSION_BUMP_BRANCH_PREFIX);
}

/**
 * リリースPR（→`main`）のheadか。`develop`は`release-main/v`導入前の形式（#2117）、
 * `release-rc/<番号>`は正式版を上げる前に固定した新方式の候補（#4495）
 */
export function isReleaseHeadRef(headRef: string): boolean {
  return headRef === "develop" || headRef.startsWith(RELEASE_BRANCH_PREFIX) || isRcReleaseCandidateHeadRef(headRef);
}

/**
 * 本番のリリース用ブランチ。`lib/branch-flow.ts`の`MAIN_BRANCH`と同じ値だが、あちらが
 * こちらをimportしているため定数の向きを逆にできず、ここでも持つ。
 */
const MAIN_BRANCH = "main";

/**
 * 本番のバージョンアップに関わるPRか（#4542）。リリースPR（→`main`。候補を含む）・バンプPR・
 * 本番復旧PR（`deploy-recovery/*`→`main`）・新方式の公開PR（`release/<番号>`→`main`。#5900）。復旧PRと公開PRは
 * `kind`が`other`になるためheadとbaseで見る。PR一覧の「PR：本番リリース」ビューだけに出し、通常の3ビューからは外す
 * （公開があなたの番のときだけはマージ待ちにも出す。`filterPullRequestsByView`）。
 */
export function isProductionReleasePullRequest(pullRequest: {
  repositoryFullName: string;
  baseRef: string;
  headRef: string;
  kind: PullRequestKind;
}): boolean {
  if (pullRequest.kind === "release" || pullRequest.kind === "version-bump") return true;
  if (isPublishPullRequest(pullRequest)) return true;
  return pullRequest.baseRef === MAIN_BRANCH && isDeployRecoveryHeadRef(pullRequest.headRef);
}

/**
 * タイトル・本文中の`#123`形式のIssue参照。`owner/repo#123`のような他リポジトリへの参照は、
 * 同じ番号の自リポジトリのIssueと取り違えないよう拾わない（#4529）。
 */
const ISSUE_REFERENCE_PATTERN_GLOBAL = /(?<![\w/.-])#(\d+)/g;

/**
 * PRのbase/headブランチから種別を判定する。
 *
 * ブランチ名だけで判定できるのは、issue-deckのマルチエージェント運用がブランチ名の規約
 * （`issue-<番号>` / `release/vX.Y.Z` / `release-main/vX.Y.Z` / `develop` / `main`）に
 * 依存しているため（[docs/multi-agent/branching.md](../../docs/multi-agent/branching.md)）。
 * 規約から外れたブランチは`other`になるだけで、一覧からは落とさない。
 *
 * **`main`宛のリリースPRはheadが2通りある。** `release-main/vX.Y.Z`（#2117以降）と`develop`
 * （それ以前・共有ワークフローの参照タグが古いリポジトリ）で、どちらも`release`として扱う。
 */
export function classifyPullRequest(pullRequest: {
  baseRef: string;
  headRef: string;
}): PullRequestKind {
  const { baseRef, headRef } = pullRequest;
  if (baseRef === MAIN_BRANCH && isReleaseHeadRef(headRef)) return "release";
  if (isVersionBumpHeadRef(headRef)) return "version-bump";
  if (ISSUE_BRANCH_PATTERN.test(headRef)) return "issue";
  return "other";
}

/**
 * PRに対応するIssue番号を推定する。`issue-<番号>`ブランチ名を最優先し、規約から外れた
 * ブランチではタイトル→本文の順に最初の`#<番号>`参照を使う。特定できなければnull。
 *
 * Issue側の「対応PR」表示（`pull-request-link.ts`）がコメント本文のPR URLから逆方向に
 * 引くのに対し、こちらはPR側からIssueを引く。PR一覧はIssueのコメントを取得しないため、
 * 同じ対応関係を別の手掛かりで解決している。
 */
export function extractLinkedIssueNumber(pullRequest: {
  headRef: string;
  title: string;
  body: string | null;
}): number | null {
  return extractLinkedIssueNumbers(pullRequest)[0] ?? null;
}

/**
 * PRが参照しているIssue番号を、確度の高い順にすべて返す（#1455）。
 *
 * 1本のPRで複数のIssueに対応することがあるため、`extractLinkedIssueNumber`（先頭1件）では
 * 関連を取りこぼす。先頭は「そのブランチが何の作業か」を最もよく表すもの
 * （`issue-<番号>`ブランチ名 → タイトル → 本文の順）で、以降は同じ順で拾った参照。
 *
 * **本文中の`#番号`は単なる言及も混ざる**ため、2件目以降は「対応Issue」ではなく
 * 「関連Issue」として扱う（画面もその文言で出す）。
 */
export function extractLinkedIssueNumbers(pullRequest: {
  headRef: string;
  title: string;
  body: string | null;
}): number[] {
  const numbers: number[] = [];
  const add = (value: number) => {
    if (!numbers.includes(value)) numbers.push(value);
  };

  const branchMatch = ISSUE_BRANCH_PATTERN.exec(pullRequest.headRef);
  if (branchMatch) add(Number(branchMatch[1]));

  for (const text of [pullRequest.title, pullRequest.body ?? ""]) {
    for (const match of text.matchAll(ISSUE_REFERENCE_PATTERN_GLOBAL)) {
      add(Number(match[1]));
    }
  }
  return numbers;
}

/**
 * 作成が古い順（＝最も長くマージを待っている順）に並べる。作成日時が同じ場合は
 * リポジトリ名・PR番号で安定させる。
 */
export function sortOpenPullRequests(pullRequests: PullRequestSummary[]): PullRequestSummary[] {
  return [...pullRequests].sort((a, b) => {
    const diff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    if (diff !== 0) return diff;
    const byRepo = a.repositoryFullName.localeCompare(b.repositoryFullName);
    return byRepo !== 0 ? byRepo : a.number - b.number;
  });
}

/**
 * 更新が新しい順に並べる。更新日時が同じ場合はリポジトリ名・PR番号で安定させる。
 * 「すべてのPR」ビュー向け（#1312）。滞留の長さで並べる他のビューと違い、こちらは
 * 「いま何が動いたか」を追う一覧なので、直近に動いたPRを上に出す。
 */
export function sortPullRequestsByUpdated(
  pullRequests: PullRequestSummary[],
): PullRequestSummary[] {
  return [...pullRequests].sort((a, b) => {
    const diff = new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    if (diff !== 0) return diff;
    const byRepo = a.repositoryFullName.localeCompare(b.repositoryFullName);
    return byRepo !== 0 ? byRepo : a.number - b.number;
  });
}

/**
 * ビューごとの絞り込み（#1312）。母集団の広さ（closedを取りに行くか）は
 * `scopeForPullRequestView`が決め、ここは受け取った一覧を絞るだけ。
 *
 * **どのビューもopenなPRしか通さない**（#1613）。「すべてのPR」もマージ済み・クローズ済みを
 * 含めるのをやめたため、`scope`が`all`の取得結果（ブランチ画面が要求する）を渡しても
 * 一覧の内容は変わらない。
 *
 * ドラフトとCI状態不明を`in-progress`側へ入れているのは、どちらも「まだ結果が確定していない」
 * ためにマージの判断ができない点で同じだから（ドラフトはCI状態を取得していないので常に`unknown`）。
 *
 * **CIが通ったあと自動マージ可否の判定が動いている間（`isMergeJudgementPending`）も
 * `in-progress`側へ入れる**（#2283）。判定ワークフロー（`claude-review-develop.yml`）の
 * check-runはCI状態の集約から外してあるため（#1799）、Claudeがレビューしている最中でも
 * `ciState`は`success`になり「マージ待ち」に並んでいた。だが判定中は画面のマージボタン自体が
 * 無効で（#1968）、押せる操作が何も無い。ベルの「対応が必要なもの」もこの母集団を使うため、
 * 一覧・件数バッジからも同時に外れる（`lib/notifications.ts`）。
 *
 * **CI失敗（`ciState`が`failure`）だけは判定中でも`completed`に残す。** 判定はCIと並行に走り、
 * `wait-for-ci`はCIのconclusionを見ずに抜ける（#2066）ため、**CIが落ちた後も判定が終わるまでの
 * 数分は`pending`のまま**になる。この窓で外すと、ベルの赤い「チェック失敗」がその間だけ消える。
 * 判定の結果がどうであれCIが落ちたPRは人が直すしかなく、`isMergeWaitingForChecks`が
 * 「待っても解消しないもの」としてCI失敗を外さないのと同じ扱いにそろえる。
 *
 * **共通知識の反映PR（`isPromotionPullRequest`）は`in-progress`・`completed`のどちらからも外す**
 * （#3082）。左メニュー「共通知識」の件数で扱う別の待ちで、「すべてのPR」にだけ残す。
 *
 * **自動で進んでいるdevelop同期PRも両方から外す**（#5799。`developSyncDisplayState`）。作成から60分を
 * 超えて未マージのものは、CI・判定の状態にかかわらず`completed`に出す。
 *
 * **新方式の公開PRは、公開があなたの番のときだけ`completed`にも出す**（#5900）。進行中は公開の工程が自動で
 * 進めるので出さない。集約CIは版上げ前に必ず赤くなり（`version-tag-check`）、CIの状態では判断しない。
 */
export function filterPullRequestsByView(
  pullRequests: PullRequestSummary[],
  view: PullRequestViewId,
  now: number = Date.now(),
): PullRequestSummary[] {
  return pullRequests.filter((pullRequest) => {
    if (pullRequest.state !== "open") return false;
    // 本番リリースに関わるPRは専用ビューだけに出し、通常の3ビューからは外す（#4542）
    if (view === "release") return isProductionReleasePullRequest(pullRequest);
    if (isPublishPullRequest(pullRequest)) return view === "completed" && isPublicationWaitingForUser(pullRequest);
    if (isProductionReleasePullRequest(pullRequest)) return false;
    if (view === "all") return true;
    // 共通知識の反映PRは専用メニュー「共通知識」の件数で扱う（#3082）。実行中・マージ待ちの
    // 一覧・件数・丸・ベルはここを通るため、ここで外せば全部から消える
    if (isPromotionPullRequest(pullRequest)) return false;
    const developSync = developSyncDisplayState(pullRequest, now);
    if (developSync === "progressing") return false;
    const completed = developSync === "stale" || isMergeCompleted(pullRequest);
    return view === "completed" ? completed : !completed;
  });
}

/**
 * 一覧の外（ブランチ画面・通知・本文中のリンク）からPRを開いたときに、左の一覧に使うビュー（#5024）。
 *
 * 本番リリースPRは`all`から外してある（#4542）ため、既定の`all`のまま開くと左の一覧に出ない。
 * それ以外は`all`にすれば必ず載る（`in-progress`/`completed`は時間で入れ替わり、共通知識PRは
 * どちらにも出ないため、`all`より狭いビューは選ばない）。
 */
export function resolvePullRequestViewFor(pullRequest: {
  repositoryFullName: string;
  baseRef: string;
  headRef: string;
  kind: PullRequestKind;
}): PullRequestViewId {
  return isProductionReleasePullRequest(pullRequest) ? "release" : "all";
}

function isMergeCompleted(pullRequest: PullRequestSummary): boolean {
  return (
    !pullRequest.draft &&
    (pullRequest.ciState === "failure" ||
      (pullRequest.ciState === "success" && !isMergeJudgementPending(pullRequest.mergeJudgement)))
  );
}

/**
 * 「マージ待ち」の母集団に、本番リリースPRのマージ待ち分も足したもの（#4542）。ベルの通知用。
 * 通常のマージ待ちビューからは本番リリースPRを外したが、人がマージするまで進まないため通知は拾い続ける。
 */
export function filterMergePendingIncludingRelease(
  pullRequests: PullRequestSummary[],
): PullRequestSummary[] {
  return [
    ...filterPullRequestsByView(pullRequests, "completed"),
    // 公開PRはあなたの番のときだけ上の`completed`に入っている。進行中は公開の工程がマージするので足さない（#5900）
    ...filterPullRequestsByView(pullRequests, "release").filter((pullRequest) => !isPublishPullRequest(pullRequest) && isMergeCompleted(pullRequest)),
  ];
}


/**
 * 左メニュー「Pull Request」セクションに出す件数（#1389）。`null`は「件数を出さない」。
 */
export type PullRequestNavCounts = Record<PullRequestViewId, number | null>;

/**
 * ビューごとの件数を数える（#1389）。Issue側の`computeNavCounts`と同じく、渡すのは
 * ビューの絞り込みを掛ける前・それ以外（リポジトリ絞り込みなど）は掛けた後の集合にする。
 * そうしないとメニューの件数と一覧の件数が食い違う。
 *
 * `null`になるのは**未取得**（`loaded`がfalse）のときだけ。PR一覧はDBキャッシュを持たず取得に
 * 時間がかかるため、取得前に`0`を出すと「PRが無い」と読めてしまう。
 *
 * 「すべてのPR」は以前、母集団が`scope`（openだけか、直近のクローズ済みまで含むか）に依存して
 * 「全PR数」として読める数にならないため件数を出していなかった（#1389）。openなPRだけを出す
 * ビューになったので（#1613）、どの`scope`の取得結果を渡しても同じ値になり、件数を出せる。
 */
export function computePullRequestNavCounts(
  pullRequests: PullRequestSummary[],
  loaded: boolean,
): PullRequestNavCounts {
  if (!loaded) return { all: null, "in-progress": null, completed: null, release: null };
  return {
    release: filterPullRequestsByView(pullRequests, "release").length,
    all: filterPullRequestsByView(pullRequests, "all").length,
    "in-progress": filterPullRequestsByView(pullRequests, "in-progress").length,
    completed: filterPullRequestsByView(pullRequests, "completed").length,
  };
}

/** ビューごとの、リポジトリ内・リポジトリ間の並び順（#1312） */
export function sortPullRequestsForView(
  pullRequests: PullRequestSummary[],
  view: PullRequestViewId,
): PullRequestSummary[] {
  return view === "all" || view === "release"
    ? sortPullRequestsByUpdated(pullRequests)
    : sortOpenPullRequests(pullRequests);
}

export type PullRequestRepositoryGroup = {
  repositoryFullName: string;
  repositoryPrivate: boolean;
  pullRequests: PullRequestSummary[];
};

/**
 * リポジトリごとにまとめる。グループの並び順はリポジトリ名順ではなく、`view`が決める並びで
 * 最初に来るPRを持つリポジトリから順に並ぶ。マージ待ち系のビューは「最も古いPRの作成日時」の
 * 昇順で、滞留が長いリポジトリを上に出す。「全てのPR」だけは更新が新しい順。
 */
export function groupPullRequestsByRepository(
  pullRequests: PullRequestSummary[],
  view: PullRequestViewId,
): PullRequestRepositoryGroup[] {
  const groups = new Map<string, PullRequestRepositoryGroup>();
  for (const pullRequest of sortPullRequestsForView(pullRequests, view)) {
    const existing = groups.get(pullRequest.repositoryFullName);
    if (existing) {
      existing.pullRequests.push(pullRequest);
    } else {
      groups.set(pullRequest.repositoryFullName, {
        repositoryFullName: pullRequest.repositoryFullName,
        repositoryPrivate: pullRequest.repositoryPrivate,
        pullRequests: [pullRequest],
      });
    }
  }
  // 並べ替え済みの結果を順に詰めているため、Mapの挿入順が既にグループの並び順になる。
  return [...groups.values()];
}

/**
 * issue-deckの画面からマージ操作を出してよいPRか。draft以外はすべて対象にする（#1087）。
 *
 * 以前はCI通過済み・Auto-merge無効のPRだけにボタンを出していたが、CIが落ちたPRを確認のうえ
 * マージする、Auto-mergeの完了を待たずに今すぐ入れる、といった操作のためだけにGitHubへ
 * 移動する必要があった。「そのままマージしてよいか」の判断材料は`mergeWarnings`が文言で返し、
 * 実行前に確認を挟む形にしている。draftだけはGitHub側がマージを受け付けないため対象外。
 *
 * 画面内のリンクからマージ済み・クローズ済みのPRも開けるようになったため（#1260）、
 * openでないPRも対象外にする。
 *
 * **コンフリクトしているPR（`mergeable`が`false`）も対象外**（#1742）。CI失敗と違って
 * 「確認のうえマージする」余地が無く、押してもGitHubが受け付けないため。代わりに同じ場所へ
 * 「コンフリクトを自動解消」が出る（`repairKindsFor`）。`null`（判定中・未取得）のときは
 * 従来どおりボタンを出す——判定前を「コンフリクトあり」として扱わないため。
 */
export function canMergeFromDeck(pullRequest: PullRequestSummary): boolean {
  // 新方式の公開PRは公開の工程が点検に合格したSHAを指定してマージする（#5713）。画面からは押させない（#5900）
  if (isPublishPullRequest(pullRequest)) return false;
  return pullRequest.state === "open" && !pullRequest.draft && pullRequest.mergeable !== false;
}

/**
 * 自動ではマージされず、ユーザーが手でマージする必要があるPRか（#1469）。
 *
 * develop向けPRを「自動マージしてよい」「ユーザーのマージが必要」のどちらかへ確定させるのは
 * `claude-review-develop.yml`（`risk-check` → `auto-merge`）だけで、そのcallerを持たない
 * リポジトリでは`reusable-issue-labels.yml`の`develop-pr-opened`がPR作成時に保険として
 * 確定させる（#1470）。**どちらも結論をPRではなく対応Issueの`00.check-user`として書く**ため、
 * ここでは`linkedIssueCheckUser`をその確定結果として読む。
 *
 * - `release`（develop→main）は`CLAUDE.md`の自動マージ不可カテゴリで、常にユーザーがマージする。
 * - `version-bump`（`release/vX.Y.Z`→develop）は`release-develop-to-main.yml`がAuto-mergeで
 *   developへ入れるため対象外。
 * - `other`（規約から外れたブランチ）は判定材料が無いため出さない。対応Issueの推定が
 *   タイトル・本文の`#123`参照頼りになり、単なる言及を拾って誤検知しうる。
 * - Auto-merge有効なPRは待てば入るので出さない。
 * - **CIの結果は見ない。** #1433がCI実行中を「要操作」から外しているのは押しても弾かれる
 *   ボタンの強調についてで、こちらは「自動ではマージされない」という事実の表示にあたる。
 *
 * **理由ラベル（`01.check-*`）が読めるならそれで判定する**（#1490）。`01.check-merge`だけを
 * マージ待ちとして扱い、計画の承認待ち・質問の回答待ちで付いた`00.check-user`は除く。
 * 理由ラベルが配られていないリポジトリでは`linkedIssueCheckReason`が`null`になり、
 * 従来どおり`00.check-user`の有無だけで判定する。そちらでも、ここで見るのは「そのIssueに
 * openなdevelop向けPRがある」場面に限られるため、マージ保留以外の意味にはなりにくい。
 */
export function requiresUserMerge(pullRequest: PullRequestSummary): boolean {
  if (pullRequest.state !== "open" || pullRequest.merged || pullRequest.draft) return false;
  // 60分を超えて未マージのdevelop同期PRは、判定やCIの状態にかかわらず確認待ちに数える（#5799）
  if (developSyncDisplayState(pullRequest) === "stale") return true;
  if (pullRequest.autoMergeEnabled) return false;
  if (pullRequest.kind === "release") {
    // 新方式の候補は、工程の担当が人のときだけ（#5076。公開承認待ち・失効・停止は数え、承認後の自動公開・検証中は数えない）。
    // ブランチ画面・件数APIと同じ判定。旧方式は従来どおり人がmainへマージする
    const journey = resolvePullRequestJourney(pullRequest);
    return journey ? isReleaseJourneyNeedingUser(journey) : true;
  }
  // 本番公開後のdevelop同期PRは巡回が自動でマージする。止まって人の対応が要るときだけ数える（#5081）
  if (pullRequest.developSyncAutoMerge?.status === "held") return true;
  if (pullRequest.kind !== "issue") return false;
  // 「修正を自動で続ける」の修正PRは、系列が動いている間は人の番ではない（#5138）
  if (pullRequest.releaseAutoFix) return false;
  if (pullRequest.linkedIssueCheckReason !== null) {
    return pullRequest.linkedIssueCheckReason === "merge";
  }
  return pullRequest.linkedIssueCheckUser;
}

/**
 * 「ユーザーの確認待ち」へ一緒に出す候補のPull Request（#1613・#3345）。
 *
 * `requiresUserMerge`なPRを**対応Issueの有無を問わず**返す。#1613では対応Issueが同じ一覧に
 * 並ぶPRを二重表示を避けるために外していたが、それでは枠に出るのがリリースPR（develop→main）
 * だけになり、develop向けのマージ待ちPRはIssueを1件ずつ見ないと分からなかった（#3345）。
 * 同じ案件がIssue行と枠の両方に出るのは許容し、枠のカードに対応Issueの印を付けて同じ案件だと
 * 読めるようにする（`isLinkedIssueListed`）。**件数だけは二重に数えない**
 * （`pullRequestsCountedAsCheckUser`）。
 *
 * ここから先、「いま押せるもの」（`pullRequestsAwaitingUserMerge`）と「CI・判定の完了待ち」
 * （`pullRequestsWaitingForMergeChecks`）へ分かれる。母集団を1か所に持つのは、2つの数を
 * 足したものが母集団の件数と必ず一致するようにするため。
 */
function pullRequestsRequiringUserMerge(pullRequests: PullRequestSummary[]): PullRequestSummary[] {
  return sortOpenPullRequests(pullRequests.filter(requiresUserMerge));
}

/**
 * 「ユーザーの確認待ち」に並んでいるIssueを、`isLinkedIssueListed`で引ける形にする（#3345）。
 *
 * @param checkUserIssues 「ユーザーの確認待ち」ビューに並んでいるIssue（リポジトリ名と番号だけ見る）
 */
export function checkUserIssueKeys(
  checkUserIssues: readonly { repositoryFullName: string; number: number }[],
): ReadonlySet<string> {
  return new Set(checkUserIssues.map((issue) => `${issue.repositoryFullName}#${issue.number}`));
}

/**
 * PRの対応Issueが「ユーザーの確認待ち」に並んでいるか（#1613・#3345）。
 *
 * 本文の`#番号`参照から拾った2件目以降（`linkedIssueNumbers`）は単なる言及のことがあり、
 * それで同じ案件と見なすと件数からPRが漏れるため、対応Issueの1件だけで判定する。
 * リポジトリが違えば同じ番号でも別のIssue。
 *
 * @param listedIssues `checkUserIssueKeys`の結果
 */
export function isLinkedIssueListed(
  pullRequest: PullRequestSummary,
  listedIssues: ReadonlySet<string>,
): boolean {
  if (pullRequest.linkedIssueNumber === null) return false;
  return listedIssues.has(`${pullRequest.repositoryFullName}#${pullRequest.linkedIssueNumber}`);
}

/**
 * ユーザーのマージを待っているPR（`requiresUserMerge`）の対応Issueを、`isIssueAwaitingMerge`で
 * 引ける形にする（#3650）。スマホのホームは「マージ待ち」を独立したタイルへ寄せ、確認待ちからは
 * 外すため、外す対象のIssueをここで決める。
 *
 * **失敗しているPR（CI失敗・コンフリクト・要修正レビュー）の対応Issueも外す**（#4963）。
 * 失敗は「マージ待ち」に出るので、確認待ちに残すと同じ案件が2か所に出る。母集団は
 * **理由ラベルが`merge`以外でも、「マージ待ち」に出ていて人のマージだけが残るPRの対応Issueは
 * 外す**（#5122。`01.check-blocked`が付いたIssueが両方に出ていた）。自動マージ有効・ドラフト・
 * レビュー要確認は対象外。母集団は
 * 「マージ待ち」ビューに実際に出るPR（`filterPullRequestsByView`の`completed`）に限り、
 * そこに出ないPR（CI実行中・ドラフト・リリース等）の対応Issueは確認待ちに残す。
 *
 * **対応するopenなPRが無い`01.check-merge`のIssue（判定より先にマージされた「事後の確認」など）は
 * ここに入らない**ので、確認待ちに残る。外すとマージ待ちにも確認待ちにも出なくなるため。
 */
export function mergePendingIssueKeys(pullRequests: PullRequestSummary[]): ReadonlySet<string> {
  const keys = new Set<string>();
  const completed = filterPullRequestsByView(pullRequests, "completed");
  const failed = new Set(completed.filter(isFailedPullRequest));
  // 「マージ待ち」に出ていて、あとは人のマージだけが残っているPR。対応Issueに付いた理由ラベルが
  // `merge`でなくても（`01.check-blocked`など）、同じ案件を確認待ちとマージ待ちの両方へ出さない（#5122）
  const mergeWaiting = new Set(
    completed.filter(
      (pullRequest) =>
        pullRequest.kind === "issue" &&
        !pullRequest.draft &&
        !pullRequest.autoMergeEnabled &&
        pullRequest.reviewVerdict?.reviewKind !== "needs-check",
    ),
  );
  for (const pullRequest of pullRequests) {
    if (pullRequest.linkedIssueNumber === null) continue;
    if (!requiresUserMerge(pullRequest) && !failed.has(pullRequest) && !mergeWaiting.has(pullRequest)) continue;
    keys.add(`${pullRequest.repositoryFullName}#${pullRequest.linkedIssueNumber}`);
  }
  return keys;
}

/**
 * 失敗しているPRか（#4963）。CI失敗・コンフリクト・現在のHEADへの自動レビュー要修正。
 * 要確認（`needs-check`）は失敗ではなく判断待ちなので含めない。
 */
function isFailedPullRequest(pullRequest: PullRequestSummary): boolean {
  if (pullRequest.ciState === "failure" || pullRequest.mergeable === false) return true;
  const verdict = pullRequest.reviewVerdict;
  return (
    verdict?.reviewKind === "changes-requested" &&
    resolveReviewVerdictFreshness({
      reviewedSha: verdict.reviewedSha,
      headSha: pullRequest.headSha,
    }) !== "stale"
  );
}

/** Issueがユーザーのマージ待ちPRの対応Issueか（#3650）。`mergePendingIssueKeys`の結果で引く */
export function isIssueAwaitingMerge(
  issue: { repositoryFullName: string; number: number },
  keys: ReadonlySet<string>,
): boolean {
  return keys.has(`${issue.repositoryFullName}#${issue.number}`);
}

/**
 * 枠に並べるPRのうち、確認待ちの**件数へ足す**もの（#1713・#3345）。
 *
 * develop向けPRは判定結果を対応Issueの`00.check-user`として書く（`requiresUserMerge`の
 * コメント参照）ので、対応Issueが同じ一覧に並んでいるPRはそのIssueとして既に1件数えている。
 * 足すのは対応Issueが並んでいないもの（主にリリースPR）だけにして、左メニュー・一覧ヘッダー・
 * スマホホームの「要対応」が同じ案件を2回数えないようにする。
 *
 * @param pullRequests 枠に並べるPR（`pullRequestsAwaitingUserMerge`・保留を外した後）
 * @param listedIssues `checkUserIssueKeys`の結果
 */
export function pullRequestsCountedAsCheckUser(
  pullRequests: PullRequestSummary[],
  listedIssues: ReadonlySet<string>,
): PullRequestSummary[] {
  return pullRequests.filter((pullRequest) => !isLinkedIssueListed(pullRequest, listedIssues));
}

/**
 * ユーザーのマージを待ってはいるが、**いま押しても入らない**PRか（#2081）。
 *
 * 外すのは「待てば勝手に状態が変わるもの」だけに絞る。CI実行中（`ciState`が`pending`）は
 * GitHubがマージを弾き、自動マージ可否の判定中（`isMergeJudgementPending`）は画面側が
 * マージボタンを無効化する（#1968）ので、どちらも並べたところで押す先が無い。
 * リリースPRを各リポジトリへ一斉に起票した直後は、この2つで一覧が埋まっていた。
 *
 * **CI失敗・コンフリクトは外さない。** 待っても解消せず人が動くしかないもので、CI失敗は
 * 確認ダイアログを挟めば画面からマージでき（`mergeWarnings`）、コンフリクトは同じ場所が
 * 「コンフリクトを自動解消」の入口になる（`repairKindsFor`）。
 *
 * `ciState`が`unknown`（`Checks: read`が無い・CIを持たないリポジトリ・取得失敗）も外さない。
 * #1433がリリースボタンの「要操作」判定で取った倒し方と同じで、状態が取れないことを理由に
 * マージの導線まで消さない。
 */
export function isMergeWaitingForChecks(
  pullRequest: Pick<PullRequestSummary, "ciState" | "mergeJudgement">,
): boolean {
  return pullRequest.ciState === "pending" || isMergeJudgementPending(pullRequest.mergeJudgement);
}

/**
 * 詳細のヘッダーに出す`PullRequestSummary`を、一覧の項目と詳細APIの`summary`から選ぶ
 * （#1578・#2149）。
 *
 * 一覧に載っていればそれを使う（CI状態まで揃っていて即座に描ける）。載っていない場合は
 * 詳細APIが返す`summary`で補う——画面内のリンクからマージ済み・クローズ済みのPRを開いた
 * 経路（#1260）。
 *
 * **両方あるときは取得が新しい方を採る**（#1578）。一覧はPR画面を開いている間しか自動更新
 * されず、詳細ヘッダーの更新ボタンは詳細しか取り直さない。一覧を無条件に優先すると、更新を
 * 押してCIが通ったことを取り直しても、一覧を開いた時点の「CI失敗」が出たまま消えなかった。
 *
 * 取得中・別のPRへ切り替えた直後に前のPRのヘッダーが残らないよう、`detail`はidの一致を
 * 確認してから使う。
 *
 * @param pullRequestId 詳細を開いているPRのid（`<owner>/<repo>#<番号>`）。未選択はnull
 * @param pullRequests 一覧の母集団
 * @param pullRequestsFetchedAt 一覧の取得時刻（ISO8601）。未取得はnull
 * @param detail 詳細APIの結果。取得前・取得失敗時はnull
 */
export function resolvePullRequestHeader(
  pullRequestId: string | null,
  pullRequests: readonly PullRequestSummary[],
  pullRequestsFetchedAt: string | null,
  detail: { id: string; summary: PullRequestSummary; fetchedAt: string } | null,
): PullRequestSummary | null {
  if (!pullRequestId) return null;
  const fromList = pullRequests.find((pullRequest) => pullRequest.id === pullRequestId) ?? null;
  const fromDetail = detail && detail.id === pullRequestId ? detail : null;
  if (!fromDetail) return fromList;
  if (!fromList) return fromDetail.summary;
  return pullRequestsFetchedAt && pullRequestsFetchedAt > fromDetail.fetchedAt
    ? fromList
    : fromDetail.summary;
}

/**
 * 「ユーザーの確認待ち」へ一緒に出すPull Requestを選ぶ（#1613・#2081・#3345）。
 *
 * 返すのは`pullRequestsRequiringUserMerge`のうち**いまマージを押せるもの**だけ。件数
 * （左メニュー・一覧ヘッダー・スマホホームの「要対応」）はこの結果を
 * `pullRequestsCountedAsCheckUser`で絞って数える（#1713）。
 */
export function pullRequestsAwaitingUserMerge(
  pullRequests: PullRequestSummary[],
): PullRequestSummary[] {
  return pullRequestsRequiringUserMerge(pullRequests).filter(
    (pullRequest) => !isMergeWaitingForChecks(pullRequest),
  );
}

/**
 * 一覧から外した「CI・判定の完了待ち」のPull Request（#2081）。
 *
 * 外したものを画面から完全に消すと、リリースPRのように対応Issueを持たないPRは
 * **どこにも現れないまま数分後に突然6件現れる**。一覧には並べないが、枠の下に件数だけ
 * 1行出して「あと何件来るのか」を読めるようにする。**件数には足さない**——手作業待ちが
 * 前提待ちを件数から外して一覧の見出しにだけ出すのと同じ扱い（#1763）。
 */
export function pullRequestsWaitingForMergeChecks(
  pullRequests: PullRequestSummary[],
): PullRequestSummary[] {
  return pullRequestsRequiringUserMerge(pullRequests).filter(
    isMergeWaitingForChecks,
  );
}

/**
 * 「いまは実施しない」として伏せたPull Requestを一覧から外す（#2398）。
 *
 * **`pullRequestsAwaitingUserMerge`の結果へ後から掛ける。** 母集団を絞る側（`requiresUserMerge`）へ
 * 混ぜると、CI・判定の完了待ちの件数（`pullRequestsWaitingForMergeChecks`）からも消えてしまい、
 * 「終わればここに並びます」と言いながら永久に並ばないPRが出る。伏せるのは押せる状態のものだけ。
 *
 * @param snoozes 引き当て表（`buildSnoozeMap`）
 * @param now 現在時刻(epoch ms)
 */
export function splitSnoozedPullRequests(
  pullRequests: PullRequestSummary[],
  snoozes: SnoozeMap,
  now: number,
): { listed: PullRequestSummary[]; snoozed: PullRequestSummary[] } {
  if (snoozes.size === 0) return { listed: pullRequests, snoozed: [] };
  const listed: PullRequestSummary[] = [];
  const snoozed: PullRequestSummary[] = [];
  for (const pullRequest of pullRequests) {
    const entry = findActiveSnooze(
      snoozes,
      {
        kind: "pull-request",
        repositoryFullName: pullRequest.repositoryFullName,
        number: pullRequest.number,
      },
      now,
    );
    (entry ? snoozed : listed).push(pullRequest);
  }
  return { listed, snoozed };
}

/**
 * CI状態の呼び名（#2150・#2816）。**CI状態の言葉を持つのはここ1か所だけ。**
 *
 * 元は`components/dashboard/pull-request-badges.tsx`のモジュール私有定数で、`CiStateBadge`
 * だけが読んでいた。進捗表示の内訳（`lib/issue-pull-request-progress.ts`）も同じ言葉で
 * 呼ぶ必要が出たため、判定の文言（`MERGE_JUDGEMENT_STEP_LABEL`・`AI_REVIEW_SETTLED_LABEL`）と
 * 同じ場所へ移してある。**コンポーネント側に写しを作らない**——「CI通過」と「CI成功」が
 * 画面によって食い違った#2145・#2150へ戻る。
 */
export const CI_STATE_LABEL: Record<CiState, string> = {
  pending: "CI実行中",
  success: "CI通過",
  failure: "CI失敗",
  unknown: "CI状態は不明",
};

/** 判定中でマージボタンを押せないときに、ボタンへ出す短い表示（#1968） */
export const MERGE_JUDGEMENT_PENDING_LABEL = "判定中";

/**
 * 判定のどの段階を待っているかを表す、画面のバッジの文言（#2059）。
 *
 * ジョブ名をそのまま出さないのは、待っている人が知りたいのが「いま何が動いているか」では
 * なく「あと何が終われば押せるのか」だから。とくに`claude-review`は数分かかり、CIより長い
 * ことが多いため、CIと並行して走るようにした後（#2066）も「CI通過」が出た後にここだけが
 * 動いている窓は残る。
 */
export const MERGE_JUDGEMENT_STEP_LABEL: Record<MergeJudgementStep, string> = {
  "wait-for-ci": "CIの完了待ち",
  "risk-check": "マージ可否を判定中",
  "claude-review": "レビュー実施中",
  "auto-merge": "自動マージの判定中",
  // GitHubから矛盾した状態が返り、終了を確定できないとき（#4049）。再取得で解消を待つ。
  "state-mismatch": "GitHubの状態を再確認中",
};

/** 段階を特定できないときの表示。ジョブ名が想定外・チェックが多すぎて1件ずつ見られない場合（#2059） */
export const MERGE_JUDGEMENT_FALLBACK_LABEL = "マージ可否を判定中";

/** 判定中のバッジに出す文言。段階が分からなければ`MERGE_JUDGEMENT_FALLBACK_LABEL`（#2059） */
export function mergeJudgementLabel(step: MergeJudgementStep | null): string {
  return step === null ? MERGE_JUDGEMENT_FALLBACK_LABEL : MERGE_JUDGEMENT_STEP_LABEL[step];
}

/**
 * 判定中でマージボタンを押せない理由。ボタンとバッジの`title`に出す（#1968・#2059）。
 *
 * **`title`は補助でしかない。** スマホではツールチップが表示されないため、待っている相手は
 * バッジ（`MergeJudgementBadge`）として画面に出す。理由の文言をここへ寄せているのは、
 * PCでマウスを載せたときに「押せない理由」まで読めるようにするため。
 */
export function mergeJudgementReason(step: MergeJudgementStep | null): string {
  if (step === "state-mismatch") {
    return "GitHubが判定のチェックを「実行中」のまま返していますが、結論や終了時刻と食い違っており終了を確定できません。自動で取り直し、終了を確かめられた時点で押せるようになります。";
  }
  return `${mergeJudgementLabel(step)}です。判定が終わると、自動マージされるか、確認が必要な場合は00.check-userが付いて押せるようになります。`;
}

/**
 * バッジとして描く、レビューの「終わった後」の状態（#2150）。
 * `AiReviewState`から`pending`（実行中）と`none`（check-runが無い）を除いたもの。
 */
export type AiReviewSettledState = Exclude<AiReviewState, "pending" | "none">;

/**
 * レビューの状態を表す、画面のバッジの文言（#2150）。
 *
 * **`pending`は入っていない。** 実行中の言い回しは`MERGE_JUDGEMENT_STEP_LABEL`の
 * 「レビュー実施中」が既に持っており、両方出すと同じことを2回言うことになる。
 * このバッジが引き受けるのは「終わった後」の3状態だけ。
 */
export const AI_REVIEW_SETTLED_LABEL: Record<AiReviewSettledState, string> = {
  passed: "レビュー完了",
  skipped: "レビュー省略",
  failed: "レビュー失敗",
};

/** バッジの`title`に出す説明（#2150）。PCでマウスを載せたときに、その状態の意味まで読めるようにする */
export const AI_REVIEW_SETTLED_REASON: Record<AiReviewSettledState, string> = {
  passed: "レビューが終わっています。",
  skipped:
    "差分が小さくリスクのあるパスも含まれないため、レビューは実行されていません。",
  failed:
    "レビューが失敗しました。対応Issueへ00.check-userが付き、ユーザーの確認待ちになります。",
};

/**
 * バッジを出す状態か（#2150）。**出すのは終わった3状態だけ。**
 *
 * `pending`は上のとおり「Claudeがレビュー中」が受け持ち、`none`（check-runが無い）は
 * ワークフロー未配布・リリースPR・起動前のいずれかで、言えることが何も無いため出さない。
 */
export function aiReviewSettledState(
  aiReview: AiReview | null | undefined,
): AiReviewSettledState | null {
  const state = aiReview?.state;
  return state === "passed" || state === "skipped" || state === "failed" ? state : null;
}

/**
 * レビューの「終わった後」の状態に、PR本文の検証結果（要確認・要修正）を重ねたもの（#3373）。
 *
 * **`AiReviewSettledState`（ジョブが実行できたか）だけでは、CIのように✔/△/×を出し分けられない。**
 * ジョブが`passed`（実行できた）ときだけ`reviewVerdict.reviewKind`を見て、`ok`をさらに
 * `needs-check`・`changes-requested`へ分ける。ジョブ自体の成否を表す`skipped`・`failed`は
 * そのまま通す——判定が取れない・落ちたことと、判定が「要修正」だったことは別の軸のため。
 *
 * `reviewVerdict`が無い（節が無い・`unknown`）場合は`ok`に倒す。**記録が無いのは危険信号
 * ではない**（`needsReviewAttention`と同じ方針）ので、従来どおり✔として扱う。
 */
export type AiReviewVerdictState = "ok" | "needs-check" | "changes-requested" | "skipped" | "failed";

export function resolveAiReviewVerdictState(
  aiReview: AiReview | null | undefined,
  reviewVerdict: PullRequestReviewVerdict | null | undefined,
): AiReviewVerdictState | null {
  const settled = aiReviewSettledState(aiReview);
  if (settled === null) return null;
  if (settled !== "passed") return settled;

  switch (reviewVerdict?.reviewKind) {
    case "changes-requested":
      return "changes-requested";
    case "needs-check":
      return "needs-check";
    default:
      return "ok";
  }
}

/**
 * `AiReviewVerdictState`の文言（#3373）。PR一覧・PR詳細のどちらもこれを使う。
 *
 * **`AI_REVIEW_SETTLED_LABEL`とは別に持つ。** あちらは`AiReviewBadge`（Issue詳細の
 * マージ済み・クローズ済み・下書き行だけに出る）専用で、ジョブの成否しか見ない。
 * マージ後は判定内容の意味が薄れるため、今回はそちらまでは広げない。
 */
export const AI_REVIEW_VERDICT_LABEL: Record<AiReviewVerdictState, string> = {
  ok: "レビュー完了",
  "needs-check": "レビュー要確認",
  "changes-requested": "レビュー要修正",
  skipped: "レビュー省略",
  failed: "レビュー失敗",
};

/**
 * 自動マージ可否の判定がまだ下っていないPRか（#1968）。**真のあいだは画面からマージさせない。**
 *
 * 判定を行う`claude-review-develop.yml`のcheck-runは、CI状態の集約から外してある（#1799）。
 * そのため判定が走っている最中でも`ciState`は`success`になり、`mergeWarnings`が空＝確認
 * ダイアログすら出ないまま1クリックでマージできていた。実際にPR #1959は判定の6分前に
 * 画面のマージボタンでdevelopへ入り、`00.check-user`・`01.check-merge`はマージ後に付いた
 * （マージ前の確認として機能していない）。
 *
 * **この窓のあいだ、人がマージを押す必要は本来ない。** 判定が「自動マージしてよい」なら
 * ワークフロー自身がマージし、「確認が必要」なら対応Issueへ`00.check-user`が付いて
 * `requiresUserMerge`が真になり、ボタンはまた押せるようになる。
 *
 * 警告ダイアログではなく無効化にしているのは、事故が「ダイアログを読み飛ばした」ではなく
 * 「ダイアログが出なかった」ために起きているため。判定のcheck-runが1件も無いリポジトリ
 * （ワークフロー未配布・起動前）は`unknown`で従来どおり押せる。
 *
 * `null`・`undefined`（未取得）も押せる側＝`false`として扱う。呼び出し元
 * （`PullRequestMergeButton`など）でその場しのぎの既定値を組み立てさせないための判定側の責務（#2059）。
 */
export function isMergeJudgementPending(
  mergeJudgement: MergeJudgement | null | undefined,
): boolean {
  return mergeJudgement?.state === "pending";
}

/**
 * mainへ入る＝押した瞬間に本番デプロイが走るPRか（#2080）。
 *
 * 「確認ダイアログを必ず挟む」（`mergeWarnings`）と「ダイアログに含まれる変更を並べる」
 * （`PullRequestMergeProduction`）が同じ条件で動く必要があるため、判定をここへ置いて共有する。
 */
export function isProductionMerge(pullRequest: { baseRef: string }): boolean {
  return pullRequest.baseRef === MAIN_BRANCH;
}

/**
 * CIが成功していないときの警告文。成功していれば`null`。
 *
 * mainへのPRの確認ダイアログは「マージ前の確認」パネル（#3093）がCIの状態を出すため、
 * 警告リストからこの1件だけを外す。文言の一致で外すと文言を直したときに黙って効かなく
 * なるので、`mergeWarnings`と同じ関数から取る。
 */
export function ciWarning(pullRequest: Pick<PullRequestSummary, "ciState">): string | null {
  switch (pullRequest.ciState) {
    case "failure":
      return "CIが失敗しています。";
    case "pending":
      return "CIがまだ実行中です。";
    case "unknown":
      return "CIの状態を確認できていません。";
    default:
      return null;
  }
}

/**
 * そのままマージすると意図しない結果になりうる状態の説明。空配列なら確認なしでマージしてよい。
 * 画面はこの内容を確認ダイアログに並べる。
 *
 * 自動マージ可否の判定中（`isMergeJudgementPending`）はここではなくボタンの無効化で止める。
 * 「確認して押す」余地がある状態ではなく、判定が終わるまで待つべき状態のため（#1968）。
 */
export function mergeWarnings(pullRequest: PullRequestSummary): string[] {
  const warnings: string[] = [];
  // mainへのマージは本番へ出す操作そのもので、押した瞬間にdeploy.ymlが走る。CI通過済みで
  // 待ちが無いPRは1クリックでマージする既定のままだと、確認なしで本番反映まで進んでしまう。
  // **警告を1つ返すことで、既存の「警告があれば確認ダイアログを挟む」経路に必ず乗せる**（#1548）。
  if (isProductionMerge(pullRequest)) {
    warnings.push("マージすると本番デプロイが走ります。");
  }
  const ci = ciWarning(pullRequest);
  if (ci) warnings.push(ci);
  if (pullRequest.autoMergeEnabled) {
    warnings.push("Auto-mergeが有効です。待てばCI通過後に自動でマージされます。");
  }
  // 自動レビューが指摘を残しているPRは、必ず確認ダイアログを通す（#2843）。CIが通っていれば
  // 1クリックでマージできてしまい、判定を読む場所がどこにも無かった。**「実施なし」「記録なし」
  // では止めない**——レビューを省くのは設計どおりの動きで、そこで止めるとほぼ全てのPRで
  // ダイアログが出ることになり、本当に読むべき指摘が埋もれる（`needsReviewAttention`）。
  if (pullRequest.reviewVerdict && needsReviewAttention(pullRequest.reviewVerdict.reviewKind)) {
    // 判定の後にコミットが積まれているときは、時制で先に言う（#3172）。判定そのものは
    // 残っているので警告自体は出したうえで、修正前の話かどうかを読めるようにする
    const stale =
      resolveReviewVerdictFreshness({
        reviewedSha: pullRequest.reviewVerdict.reviewedSha,
        headSha: pullRequest.headSha,
      }) === "stale";
    warnings.push(
      stale
        ? `自動レビューが「${pullRequest.reviewVerdict.reviewLabel}」と判定していました（この判定の後にコミットが積まれています）。`
        : `自動レビューが「${pullRequest.reviewVerdict.reviewLabel}」と判定しています。`,
    );
  }
  // レビューが走らないまま止まったPRは、レビューを通っていないことを確かめてからマージする（#5212）
  const reviewStopped = pullRequest.mergeJudgement.reviewStopped;
  if (
    reviewStopped &&
    isReviewNotRun({ reviewStopped, reviewedSha: pullRequest.reviewVerdict?.reviewedSha, headSha: pullRequest.headSha })
  ) {
    warnings.push(`最新のコミットは自動レビューを通っていません。${reviewStoppedReason(reviewStopped)}。`);
  }
  return warnings;
}

/** 画面からマージして、まだ取得結果に反映されていないPR（#1756） */
export type OptimisticMerge = {
  /** `PullRequestSummary.id`（`<owner>/<repo>#<番号>`） */
  id: string;
  /** マージ操作が成功した時刻（ISO8601）。GitHubが記録する時刻とは数秒ずれる */
  mergedAt: string;
};

/**
 * 画面からマージしたPRを、取得が追いつくまでのあいだマージ済みとして扱う（#1756）。
 *
 * **マージの成否は押した時点で確定しているのに、それが画面へ届くのは次のPR取得が返ってから**で、
 * 数秒のあいだ「マージ待ち」のまま残る。以前はこの間だけ一覧から伏せていたが、伏せるのは
 * PR一覧にとってしか正しくない——ブランチ画面（`lib/branch-flow.ts`）は同じ集合をレーンの
 * 組み立てに使っているため、PRが消えるとレーンが「PR未作成」に化けていた。
 *
 * マージ済みとして差し替えれば、どの画面も「マージした後の状態」を一貫して描ける。
 * PR一覧・左メニューの件数はopenだけを通すので今までどおり消え（`filterPullRequestsByView`）、
 * ブランチ画面のレーンは次のリリースの束へ移り、**マージボタンは`canMergeFromDeck`が
 * falseを返して消える（＝同じPRを二度マージできない）。**
 *
 * 反映は呼び出し側が「次の取得が返るまで」に限る（`components/dashboard/issue-deck-shell.tsx`）。
 * マージできていなければ取得結果にopenのまま現れ、ボタンも戻る。
 */
export function applyOptimisticMerges(
  pullRequests: PullRequestSummary[],
  merges: readonly OptimisticMerge[],
): PullRequestSummary[] {
  if (merges.length === 0) return pullRequests;
  const mergedAtById = new Map(merges.map((merge) => [merge.id, merge.mergedAt]));

  return pullRequests.map((pullRequest) => {
    const mergedAt = mergedAtById.get(pullRequest.id);
    // 取得結果の方が進んでいる（既にマージ済み・クローズ済み）ならそちらを正とする
    if (mergedAt === undefined || pullRequest.state !== "open") return pullRequest;
    return { ...pullRequest, state: "closed", merged: true, mergedAt };
  });
}
