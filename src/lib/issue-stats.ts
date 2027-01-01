import type { Issue, LabelSummary, NavViewId } from "@/types/issue";
import type { IssueFilters, IssueSort } from "@/hooks/use-issue-filters";
import { isAskRepoQuestionIssue } from "@/lib/github/ask-claude";
import { isCodeReviewIssue } from "@/lib/github/code-review";
import { isSameParentRunChildMark } from "@/lib/parent-run/child-state";
import { resolveProgressStatus, resolveReleaseLeftover } from "@/lib/issue-progress";
import { isVerificationOnlyIssue, resolveLeftoverViewReason } from "@/lib/verification-only-issue";
import { computeManualStepAttention } from "@/lib/manual-step-attention";
import { isManualStepAutomated } from "@/lib/manual-step-auto-start";
import { CHECK_USER_LABEL, MANUAL_STEP_LABEL } from "@/lib/github/approval-labels";
import {
  getNavView,
  getNavViewDefaultState,
  navViewIgnoresIssueFilters,
  navViews,
} from "@/lib/nav-views";
import { matchesSearchQuery } from "@/lib/search-query";

const DAY_MS = 1000 * 60 * 60 * 24;
const RECENTLY_ADDED_WINDOW_MS = DAY_MS;

/**
 * 同一リリースでcloseされたIssueとみなす、closedAtの許容差。
 * develop→mainのPRがマージされると、対象Issueは1つのworkflow run内で連続して
 * `Done`への報告・closeが行われる（.github/workflows/reusable-issue-labels.yml の main-pr-merged）。
 * 実際の間隔は数秒〜数分だが、リリース同士は通常それよりずっと離れているため
 * 1時間を境界とする。
 */
const RELEASE_CLOSE_BATCH_WINDOW_MS = 1000 * 60 * 60;

/**
 * 最新リリースでcloseされたIssueだけを残す。
 * `Done`は一度入ると戻らないため、Statusだけで絞ると過去の全リリース分が累積する。
 * リポジトリごとにclosedAtの最大値（＝最新リリースのclose時刻）を求め、そこから
 * 一定時間内にcloseされたIssueを同じリリースの分とみなす。
 * closedAtの基準は、検索・状態などの絞り込み前の集合（referenceIssues）から求める。
 */
function filterLatestReleaseIssues(issues: Issue[], referenceIssues: Issue[]): Issue[] {
  const latestClosedAtByRepo = new Map<string, number>();
  for (const issue of referenceIssues) {
    if (!issue.closedAt) continue;
    const closedAt = new Date(issue.closedAt).getTime();
    const latest = latestClosedAtByRepo.get(issue.repositoryFullName);
    if (latest === undefined || closedAt > latest) {
      latestClosedAtByRepo.set(issue.repositoryFullName, closedAt);
    }
  }

  return issues.filter((issue) => {
    if (!issue.closedAt) return false;
    const latest = latestClosedAtByRepo.get(issue.repositoryFullName);
    if (latest === undefined) return false;
    return latest - new Date(issue.closedAt).getTime() <= RELEASE_CLOSE_BATCH_WINDOW_MS;
  });
}

export function filterIssuesByView(
  issues: Issue[],
  view: NavViewId,
  currentUserLogin: string | null,
  // 「最新リリース」の基準時刻を求めるための、絞り込み前の集合（省略時はissuesと同じ）
  referenceIssues: Issue[] = issues,
  // 依存待ち中のIssueのid（#6254。`selectDependencyWaitingIssueIds`）。省略すると「依存待ち」は
  // 空になり、「未着手」は待ち中も含む
  dependencyWaitingIssueIds?: ReadonlySet<string>,
): Issue[] {
  switch (view) {
    case "recently-added":
      return issues.filter(
        (issue) => Date.now() - new Date(issue.createdAt).getTime() < RECENTLY_ADDED_WINDOW_MS,
      );
    case "all":
      return issues;
    default: {
      // 定型ビューの絞り込み条件は4種類。進捗（実行中・本番反映待ちなど）はProject Status
      // のOR一致（#991 Phase 5）、条件系（ユーザーの確認待ち）はラベルのOR一致、
      // 「未着手」のように特定ラベルの不在で定義するものはexcludeLabelsの不一致、
      // 質問Issueかどうか（#1514）はタイトル接頭辞で絞り込む。
      const navView = getNavView(view);
      const viewLabels = navView.labels;
      const excludeLabels = navView.excludeLabels;
      const viewStatuses = navView.statuses;
      const hasNoCondition =
        (!viewLabels || viewLabels.length === 0) &&
        (!excludeLabels || excludeLabels.length === 0) &&
        (!viewStatuses || viewStatuses.length === 0) &&
        !navView.excludeQuestions &&
        !navView.codeReviewOnly &&
        !navView.excludeCodeReviews &&
        !navView.dependencyWait &&
        !navView.releaseLeftover;
      if (hasNoCondition) return issues;

      const matchesView = (issue: Issue) => {
        // 過去の質問Issueの除外（#1514）。**他のどの特例よりも先に判定する。** 特に
        // excludeQuestionsを下のqaAnswerPendingAt特例より後ろに置くと、回答待ちの質問Issueが
        // 「実行中」へ抜けてしまう。
        if (navView.excludeQuestions && isAskRepoQuestionIssue(issue)) return false;
        // レビューIssue（#698）も質問と同じ扱い。**下の`dispatchPendingAt`の特例より先に
        // 判定する。** 後ろに置くと、レビューを積んだ直後のIssueが「実行中」へ抜ける
        const isCodeReview = isCodeReviewIssue(issue);
        if (navView.codeReviewOnly && !isCodeReview) return false;
        if (navView.excludeCodeReviews && isCodeReview) return false;
        // 「リポジトリに質問する」等（@claude 質問: コメント）の回答待ちは、進捗を進めない
        // （付与元のmode=askは進捗の報告を行わない）ため、Statusだけでは実行中ビューに
        // 出てこない。qaAnswerPendingAtが立っている間は実行中とみなし、他の条件より優先する
        // （#978）。質問Issue自体は上で除外済みで、ここに残るのは通常のIssueへ質問した場合。
        // 着手後に依存待ち・日時待ちになったもの（自動で進む手作業を含む）は動いていないので、
        // 「実行中」ではなく「依存待ち」へ出す（#6860）。確認待ちと、起動・回答を待っているものは除く
        const parked =
          (dependencyWaitingIssueIds?.has(issue.id) ?? false) &&
          !issue.dispatchPendingAt &&
          !issue.qaAnswerPendingAt &&
          !issue.labels.some((label) => label.name === CHECK_USER_LABEL) &&
          (isManualStepAutomated(issue) ||
            (!issue.labels.some((label) => label.name === MANUAL_STEP_LABEL) &&
              ["planning", "implementation", "develop-pr"].includes(resolveProgressStatus(issue))));
        if (parked && (view === "in-progress" || view === "dependency-wait")) return view === "dependency-wait";
        if (view === "in-progress" && issue.qaAnswerPendingAt) return true;
        // サブPCへ積んだジョブが未完了の間も、進捗Statusは起動したセッションが報告するまで
        // `Ready`のまま。押した直後のIssueが「未着手」に居座ると、そこから同じIssueを
        // もう一度選んでしまうため、「実行中」へ移す（#1347）。
        if (view === "in-progress" && issue.dispatchPendingAt) return true;
        // 自動で進んでいる手作業（#6678）は「実行中」にだけ並べる。人を呼んだ時点で「作業待ち」へ戻る
        if (isManualStepAutomated(issue)) return view === "in-progress";
        if ((view === "not-started" || view === "dependency-wait") && issue.dispatchPendingAt) {
          return false;
        }
        if (navView.dependencyWait) {
          const waiting = dependencyWaitingIssueIds?.has(issue.id) ?? false;
          if (waiting !== (navView.dependencyWait === "only")) return false;
        }
        // 動作の確認だけの手作業は「公開済み・残作業」へ出す（#6538）。進捗は`Ready`のままなので、
        // 下の進捗の条件は見ない
        if (view === "manual-step" && isVerificationOnlyIssue(issue)) return false;
        if (navView.releaseLeftover === "only") return resolveLeftoverViewReason(issue) !== null;
        if (navView.releaseLeftover === "exclude" && resolveReleaseLeftover(issue)) return false;
        if (viewStatuses && viewStatuses.length > 0) {
          if (!viewStatuses.includes(resolveProgressStatus(issue))) return false;
        }
        const issueLabelNames = issue.labels.map((label) => label.name);
        if (viewLabels && viewLabels.length > 0) {
          if (!issueLabelNames.some((name) => viewLabels.includes(name))) return false;
        }
        if (excludeLabels && excludeLabels.length > 0) {
          if (issueLabelNames.some((name) => excludeLabels.includes(name))) return false;
        }
        return true;
      };
      const matched = issues.filter(matchesView);
      if (!navView.latestReleaseOnly) return matched;
      return filterLatestReleaseIssues(matched, referenceIssues.filter(matchesView));
    }
  }
}

/** 一覧の母集団を減らす絞り込み条件（＝ユーザーがTopBar・左メニューで指定するもの） */
export type IssueFilterInput = Pick<
  IssueFilters,
  "q" | "repos" | "state" | "labels" | "assignee"
> & {
  /**
   * AIあいまい検索で選ばれたIssueのid集合（#1788）。URLには載らない一時的な状態なので
   * `IssueFilters`（＝クエリパラメータ）ではなくここにだけ持つ。
   *
   * **一覧も左メニューの件数も同じ`applyIssueFilters`を通すため、ここへ足しておけば数字は
   * 食い違わない**（#1689・#1750と同じ理由）。
   */
  aiMatchedIds?: ReadonlySet<string> | null;
};

/**
 * PC側の絞り込み（URLの`q`・`repos`・`labels`など）を何も指定していない状態（#5972）。
 *
 * **スマホの件数と一覧はこれを土台にする。** スマホには`repos`などを表示・解除する手段が無く、
 * 公開画面へのリンク（`publishScreenHref`）などでURLに残った条件を適用すると、ホームの数字だけが
 * 黙って絞られて一覧の件数と食い違う。
 */
export const UNFILTERED_ISSUE_FILTERS: IssueFilterInput = {
  q: "",
  repos: [],
  state: "open",
  labels: [],
  assignee: null,
};

export function applyIssueFilters(
  issues: Issue[],
  filters: IssueFilterInput,
): Issue[] {
  const q = filters.q.trim();
  const aiMatchedIds = filters.aiMatchedIds ?? null;

  return issues.filter((issue) => {
    if ((q || aiMatchedIds) && !matchesSearchQuery(issue, q, { aiMatchedIds })) return false;
    if (filters.repos.length > 0 && !filters.repos.includes(issue.repositoryFullName)) {
      return false;
    }
    if (filters.state !== "all" && issue.state !== filters.state) return false;
    if (filters.labels.length > 0) {
      const issueLabelNames = new Set(issue.labels.map((label) => label.name));
      if (!filters.labels.some((name) => issueLabelNames.has(name))) return false;
    }
    if (filters.assignee) {
      if (filters.assignee === "unassigned") {
        if (issue.assignee) return false;
      } else if (issue.assignee?.login !== filters.assignee) {
        return false;
      }
    }
    return true;
  });
}

/**
 * そのビューで実際に適用する絞り込み条件を求める（#1750）。
 *
 * 「ユーザーの確認待ち」「ユーザーの作業待ち」「質問」はリポジトリ横断で全体を見る場所なので、
 * ユーザーが指定した条件（キーワード・リポジトリ・状態・ラベル・担当者）を一切適用しない。
 * **状態だけはビューの既定値へ戻す**——ビューの定義の一部（`00.check-user`はopenのものを見る）で
 * あって、ユーザーの絞り込みではないため。
 *
 * 一覧・件数の両方が必ずここを通す。片方だけ素の`filters`を使うと、左メニューの件数と
 * 一覧に並ぶ件数が食い違う（#1689と同じ失敗）。
 */
export function resolveFiltersForView<T extends IssueFilterInput>(
  filters: T,
  view: NavViewId,
): T {
  if (!navViewIgnoresIssueFilters(view)) return filters;
  return {
    ...filters,
    q: "",
    // キーワードを外すビューでは、その結果であるAI検索の絞り込み（#1788）も一緒に外す。
    // 片方だけ残すと「キーワードは効かないのに件数だけAIで絞られている」状態になる。
    aiMatchedIds: null,
    repos: [],
    state: getNavViewDefaultState(view),
    labels: [],
    assignee: null,
  };
}

/**
 * 絞り込みが指定されているのに、そのビューでは適用されない状態か（#1750）。
 * 黙って無視すると「キーワードを入れても件数が変わらない」理由が画面から読めないため、
 * 一覧のヘッダーに注記を出すかどうかの判定に使う。
 */
export function hasIgnoredIssueFilters(filters: IssueFilterInput, view: NavViewId): boolean {
  if (!navViewIgnoresIssueFilters(view)) return false;
  return (
    filters.q.trim() !== "" ||
    filters.repos.length > 0 ||
    filters.labels.length > 0 ||
    filters.assignee !== null ||
    filters.state !== getNavViewDefaultState(view)
  );
}

/**
 * 「ユーザーの確認待ち」ビュー（view=check-user）では、TopBarの並び順選択によらず
 * 確認待ちの起点となった日時の古い順に固定する。先に確認待ちになったIssueから順番に
 * 確認してもらうため。実際の未読コメント投稿日時（lastCommentAt）を優先し、
 * Webhook経由でまだ記録されていないIssueは00.check-userラベルが付与された日時
 * （checkUserLabeledAt）にフォールバックする。どちらも取れないIssueは最も古いものとして
 * 先頭に寄せる。
 */
export function sortIssues(issues: Issue[], sort: IssueSort, view?: NavViewId): Issue[] {
  if (view === "check-user") {
    return [...issues].sort(
      (a, b) => checkUserPendingSinceTime(a) - checkUserPendingSinceTime(b),
    );
  }

  const key: keyof Pick<Issue, "updatedAt" | "createdAt"> =
    sort === "created" ? "createdAt" : "updatedAt";
  return [...issues].sort(
    (a, b) => new Date(b[key]).getTime() - new Date(a[key]).getTime(),
  );
}

function checkUserPendingSinceTime(issue: Issue): number {
  const basis = issue.lastCommentAt ?? issue.checkUserLabeledAt;
  return basis ? new Date(basis).getTime() : -Infinity;
}

export type IssueRepositoryGroup = {
  repositoryFullName: string;
  repositoryPrivate: boolean;
  repositoryArchived: boolean;
  issues: Issue[];
};

/**
 * リポジトリごとにIssueをグループ化する（#849）。issuesの並び順（＝呼び出し側で
 * 確定済みのソート順）はグループ内でそのまま保つ。グループ自体の並び順は既定では
 * repositoryFullNameの昇順（サイドバーの既定順と同じ）だが、`sortByLatestClosedAt`を
 * 指定すると、リポジトリごとのclosedAt最大値（＝最後に本番反映されたissueの日時）の
 * 降順で並べる（#922）。「直近本番に反映した」ビューでは、最後に反映したリポジトリを
 * 上に表示したいため。closedAtを持つissueが1件もないリポジトリは末尾に回す。
 */
export function groupIssuesByRepository(
  issues: Issue[],
  options?: { sortByLatestClosedAt?: boolean },
): IssueRepositoryGroup[] {
  const groups = new Map<string, IssueRepositoryGroup>();
  for (const issue of issues) {
    const existing = groups.get(issue.repositoryFullName);
    if (existing) {
      existing.issues.push(issue);
    } else {
      groups.set(issue.repositoryFullName, {
        repositoryFullName: issue.repositoryFullName,
        repositoryPrivate: issue.repositoryPrivate,
        repositoryArchived: issue.repositoryArchived,
        issues: [issue],
      });
    }
  }
  const groupList = [...groups.values()];

  if (options?.sortByLatestClosedAt) {
    const latestClosedAtByRepo = new Map<string, number>();
    for (const issue of issues) {
      if (!issue.closedAt) continue;
      const closedAt = new Date(issue.closedAt).getTime();
      const latest = latestClosedAtByRepo.get(issue.repositoryFullName);
      if (latest === undefined || closedAt > latest) {
        latestClosedAtByRepo.set(issue.repositoryFullName, closedAt);
      }
    }
    return groupList.sort((a, b) => {
      const aLatest = latestClosedAtByRepo.get(a.repositoryFullName) ?? -Infinity;
      const bLatest = latestClosedAtByRepo.get(b.repositoryFullName) ?? -Infinity;
      return bLatest - aLatest;
    });
  }

  return groupList.sort((a, b) => a.repositoryFullName.localeCompare(b.repositoryFullName));
}

export function getAssigneeOptions(issues: Issue[]): string[] {
  const logins = new Set<string>();
  for (const issue of issues) {
    if (issue.assignee) logins.add(issue.assignee.login);
  }
  return [...logins].sort();
}

/**
 * 表示中の絞り込み（状態・ラベル・担当者など）を適用したうえで、ビューごとの件数を数える
 * （#1689）。絞り込み前の全Issueを数えると、一覧に並ぶ件数と食い違う（例: 状態がopenの
 * 一覧なのに、ビュー名の隣にclose済みを含めた総数が出る）。
 *
 * **絞り込みはビューごとに解決する**（#1750）。「ユーザーの確認待ち」のように条件を適用しない
 * ビューがあるため、絞り込み済みの集合を外から受け取る形（旧`computeNavCounts`）は成立しない。
 * PC（`issue-deck-shell`）・スマホの一覧のどちらもここを通す。
 *
 * - 状態（open/closed）の絞り込みを外した集合を基準にするビューがあるのは、「直近本番に
 *   反映した」のようにclose済みIssueが対象のビューを、現在の状態絞り込みで0件にしないため。
 * - 「最新リリース」の基準時刻（`filterIssuesByView`のreferenceIssues）は絞り込み前の
 *   issuesから求める。一覧側も絞り込み前の集合を基準にしているため、揃えないと
 *   「直近本番に反映した」の件数だけがズレる。
 *
 * **「ユーザーの作業待ち」（`manual-step`）だけは、いま実行できる件数を出す**
 * （#1763。`lib/manual-step-attention.ts`）。前提待ちを含む総数は「いま手を動かせば片付く数」
 * として読めないため`actionable`を返す。**数え方をここで差し替えることで、左メニュー・スマホの
 * ホーム・スマホの一覧のビュー切替が同じ数字になる。** 一覧のヘッダーだけは行数を出す場所なので、
 * そちらは`formatManualStepListCount`が内訳（`2件・前提待ち2件`）を添えて食い違いを説明する。
 *
 * **「質問」は#1910で未確認の件数へ差し替えていたが、#2070で一覧と同じ件数へ戻した。**
 * 読み終えた質問しか無いと、質問が何件も開いたままでも`0`と出て「質問は無い」と読めていた。
 * 「回答が届いていてまだ読んでいない」という合図はオレンジの丸（`computeQuestionAttention`）に
 * 残してあり、件数の内訳は一覧ヘッダーの`formatQuestionListCount`（`3件・未確認1件`）で読む。
 *
 * **保留中の項目はどのビューの件数からも外す**（#2398・#2456。`lib/snooze.ts`）。
 * ユーザーが「いまは実施しない」と決めたものは、いま手を動かせば減る数には入らない。
 * **#2398では要対応の2ビュー（`check-user`・`manual-step`）だけだったが、#2456で全ビューへ
 * 広げた**——「すべてのIssue」に並んだままでは、保留にしても日常的に見る一覧からは減らない。
 * 消えたことは一覧の1行（`describeSnoozeResume`）で読め、そこから「表示」で開ける。
 *
 * **「ユーザーの確認待ち」（`check-user`）は、まだエージェントが動いているものを外す**
 * （#2174。`lib/check-user-attention.ts`）。`00.check-user`が付いていてもCI・自動マージ判定・
 * サブPCのセッションが動いている間は押せる操作が無く、数えるとオレンジの丸が「手を動かせば
 * 減る数」として読めない。**一覧には今までどおり並べ**、食い違いは一覧ヘッダーの
 * `formatCheckUserListCount`（`2件・実行中1件`）で説明する（手作業待ちと同じ形）。
 *
 * @param referenceIssues 「最新リリース」の基準時刻と、手作業Issueの前提条件（#1763）を
 *   解決するための母集団。**リポジトリで絞り込んだ一覧を数えるときは、絞り込む前の全Issueを
 *   渡す**（`mobile-repo-issues-screen.tsx`）。手作業Issueは`guchi-apps/vps#88`のように別
 *   リポジトリを待っていることがあり、母集団から外れていると「状態不明＝実行できる」と
 *   数えてしまう。省略時は`issues`（＝この一覧の母集団）。
 * @param checkUserRunningIssueIds まだエージェントが動いている確認待ちIssueのid（#2174）。
 *   **省略時は従来どおり全件を数える**——材料（PR一覧・セッション）を持たない呼び出し元
 *   （リポジトリ別の一覧など）で、判定できないことを理由に件数を減らさないため。
 * @param snoozedIssueIds ユーザーが「いまは実施しない」として伏せたIssueのid（#2398。
 *   `selectSnoozedIssueIds`）。**引くのは全ビュー**（#2456）。伏せたIssueがどこにも出て
 *   こなくなるのを避けるのは、一覧の上の1行（「保留中がN件あります」＋「表示」）の役目に
 *   する。同上、省略時は従来どおり全件を数える。
 * @param notStartedHiddenIssueIds 「未着手」の件数からだけ引くIssueのid（#3822。予約実行に積まれた
 *   Issue。`selectReservedIssueIdsToHide`）。一覧も同じ集合で伏せるので、数と行数は食い違わない。
 *   省略時は従来どおり全件を数える。
 * @param dependencyWaitingIssueIds 依存待ち中のIssueのid（#6254）。「未着手」から引いて
 *   「依存待ち」に数える。省略時は「依存待ち」が0件になる。
 */
export function computeNavCountsForFilters(
  issues: Issue[],
  filters: IssueFilterInput,
  currentUserLogin: string | null,
  referenceIssues: Issue[] = issues,
  checkUserRunningIssueIds?: ReadonlySet<string>,
  snoozedIssueIds?: ReadonlySet<string>,
  notStartedHiddenIssueIds?: ReadonlySet<string>,
  dependencyWaitingIssueIds?: ReadonlySet<string>,
): Record<NavViewId, number> {
  const counts = {} as Record<NavViewId, number>;
  for (const view of navViews) {
    const matched = selectNavViewIssues(
      view.id,
      issues,
      filters,
      currentUserLogin,
      referenceIssues,
      snoozedIssueIds,
      notStartedHiddenIssueIds,
      dependencyWaitingIssueIds,
    );
    counts[view.id] =
      view.id === "manual-step"
        ? computeManualStepAttention(matched, referenceIssues).actionable
        : view.id === "check-user" && checkUserRunningIssueIds
          ? matched.filter((issue) => !checkUserRunningIssueIds.has(issue.id)).length
          : matched.length;
  }
  return counts;
}

/**
 * 1つのビューに並ぶIssue（件数から「確認待ちの実行中」「手作業の前提待ち」を引く前の集合）を求める。
 * `computeNavCountsForFilters`の1ビューぶんで、画面の件数とAIDE向けの集計API（#3999）が
 * 同じ集合を数える。
 */
export function selectNavViewIssues(
  viewId: NavViewId,
  issues: Issue[],
  filters: IssueFilterInput,
  currentUserLogin: string | null,
  referenceIssues: Issue[] = issues,
  snoozedIssueIds?: ReadonlySet<string>,
  notStartedHiddenIssueIds?: ReadonlySet<string>,
  dependencyWaitingIssueIds?: ReadonlySet<string>,
): Issue[] {
  const view = getNavView(viewId);
  const viewFilters = resolveFiltersForView(filters, view.id);
  const base = applyIssueFilters(
    issues,
    view.defaultState === "all" ? { ...viewFilters, state: "all" } : viewFilters,
  );
  const all = filterIssuesByView(
    base,
    view.id,
    currentUserLogin,
    referenceIssues,
    dependencyWaitingIssueIds,
  );
  // 保留中はどのビューの件数からも引く（#2456。#2398では要対応の2ビューだけだった）。
  // 一覧の側も同じ集合で伏せる（`issue-list.tsx`の`snoozeEnabled`）ので、メニューの数と
  // 並んでいる行数は食い違わない
  const unsnoozed = snoozedIssueIds
    ? all.filter((issue) => !snoozedIssueIds.has(issue.id))
    : all;
  return view.id === "not-started" && notStartedHiddenIssueIds
    ? unsnoozed.filter((issue) => !notStartedHiddenIssueIds.has(issue.id))
    : unsnoozed;
}

// ポーリング等で取得した最新のIssue一覧を、内容が変わっていないIssueについては
// 直前のオブジェクト参照を再利用してマージする。これにより、ポーリングのたびに
// 全Issueのオブジェクト参照が入れ替わることで発生する不要な再レンダリング・副作用の
// 再実行（コメント欄の一瞬の再読み込み表示など）を防ぐ。
/**
 * 作成したIssueを一覧へ入れる。**すでに同じIssueがあれば置き換える**——作成直後は
 * ポーリングが先に反映していることがあり、単純に先頭へ足すと同じIssueが2行並ぶ（#449）。
 * 自分の画面で作った場合（`handleIssueCreated`）と、別ウィンドウで作られた場合（#1728）の
 * どちらもここを通す。
 */
export function upsertIssue(issues: Issue[], issue: Issue): Issue[] {
  return issues.some((item) => item.id === issue.id)
    ? issues.map((item) => (item.id === issue.id ? issue : item))
    : [issue, ...issues];
}

/**
 * 別リポジトリへ移動したIssueを一覧へ反映する（#3145）。移動でGitHub IDが変わり`id`が別物になるため、
 * `id`で置換する`upsertIssue`だけでは移動元が残る。移動元を外してから移動先を入れる。
 */
export function replaceMovedIssue(issues: Issue[], source: Issue, moved: Issue): Issue[] {
  return upsertIssue(
    issues.filter((item) => item.id !== source.id),
    moved,
  );
}

export function reconcileIssues(prevIssues: Issue[], nextIssues: Issue[]): Issue[] {
  const prevById = new Map(prevIssues.map((issue) => [issue.id, issue] as const));
  return nextIssues.map((issue) => {
    const prevIssue = prevById.get(issue.id);
    return prevIssue && isIssueContentEqual(prevIssue, issue) ? prevIssue : issue;
  });
}

/**
 * ポーリング前後のIssue配列を比較し、checkUserLabeledAtがnull→非nullに変わった
 * （＝00.check-userラベルが新たに付与された）Issueを抽出する。画面を開いている間の
 * トースト通知（#852）の発火判定に使う。
 * 直前の配列に存在しないIssue（新規作成・初回ポーリング等）はcheckUserLabeledAtが
 * nullだったとみなし、既に付与済みの状態で現れた場合も対象に含める。
 */
export function detectNewlyCheckUserIssues(prevIssues: Issue[], nextIssues: Issue[]): Issue[] {
  const prevById = new Map(prevIssues.map((issue) => [issue.id, issue] as const));
  return nextIssues.filter((issue) => {
    if (!issue.checkUserLabeledAt) return false;
    const prevIssue = prevById.get(issue.id);
    return !prevIssue?.checkUserLabeledAt;
  });
}

function isIssueContentEqual(a: Issue, b: Issue): boolean {
  return (
    a.title === b.title &&
    a.body === b.body &&
    // 本文を外した版と本文入りの版（編集直後など）は、本文が同じ空文字でも別物（#3390）
    a.bodyOmitted === b.bodyOmitted &&
    a.state === b.state &&
    // Project Statusが変われば進捗表示も変わるため、再描画の判定に含める（#991）
    a.projectStatus === b.projectStatus &&
    // 順番待ちの開始・終了でビューの振り分けが変わるため同様に含める（#1347）
    a.dispatchPendingAt === b.dispatchPendingAt &&
    // 外れたときに保留中の通知を出し直すため含める（#6284）
    Boolean(a.planReviewPending) === Boolean(b.planReviewPending) &&
    // 確認待ちの文言（質問／コマンドの実行許可）が変わるため含める（#6754）
    Boolean(a.commandApprovalPending) === Boolean(b.commandApprovalPending) &&
    // 公開済み・残作業の振り分けが変わるため含める（#6257）
    a.releaseLeftover === b.releaseLeftover &&
    // 親の自動実行の印が変わると行の表示が変わるため含める（#4953）
    isSameParentRunChildMark(a.parentRunChild ?? null, b.parentRunChild ?? null) &&
    // 完了確認の巡回が通ると一覧の印が変わるため含める（#2008）
    a.manualStepVerifiedAt === b.manualStepVerifiedAt &&
    // 手作業の自動の進み具合が変わると、並ぶビューと件数が変わるため含める（#6678）
    a.manualStepAutomation?.state === b.manualStepAutomation?.state &&
    a.manualStepAutomation?.note === b.manualStepAutomation?.note &&
    a.commentCount === b.commentCount &&
    a.updatedAt === b.updatedAt &&
    a.hasUnreadComments === b.hasUnreadComments &&
    a.htmlUrl === b.htmlUrl &&
    a.assignee?.login === b.assignee?.login &&
    a.milestone?.name === b.milestone?.name &&
    a.milestone?.progressPercent === b.milestone?.progressPercent &&
    a.labels.length === b.labels.length &&
    a.labels.every((label, i) => label.name === b.labels[i]?.name && label.color === b.labels[i]?.color)
  );
}

export function computeLabelSummary(
  issues: Issue[],
  options?: {
    /**
     * 渡したissuesに1件も無くても、件数0として一覧に残すラベル名（＝選択中のラベル）。
     * 絞り込みを適用した集合を基準にすると、選択中のラベルが該当0件になった瞬間に
     * サイドバーから消えて選択を解除できなくなるため（#1441）。
     */
    keepLabelNames?: string[];
    /** keepLabelNamesの色を引くための、絞り込み前のラベル一覧 */
    fallbackLabels?: LabelSummary[];
  },
): LabelSummary[] {
  const summaryByName = new Map<string, LabelSummary>();

  for (const issue of issues) {
    for (const label of issue.labels) {
      const existing = summaryByName.get(label.name);
      if (existing) {
        existing.count += 1;
      } else {
        summaryByName.set(label.name, { name: label.name, color: label.color, count: 1 });
      }
    }
  }

  for (const name of options?.keepLabelNames ?? []) {
    if (summaryByName.has(name)) continue;
    const fallback = options?.fallbackLabels?.find((label) => label.name === name);
    // 色を引けないラベル（絞り込み前にも1件も無い＝手入力のクエリ等）はグレーで表示する
    summaryByName.set(name, { name, color: fallback?.color ?? "#6e7781", count: 0 });
  }

  return [...summaryByName.values()].sort((a, b) => b.count - a.count);
}

/**
 * 左メニュー「ラベル」に出す一覧と件数を求める（#1441）。
 * 絞り込み前の全Issueから数えると、リポジトリを選んでいても全リポジトリ分の件数が出てしまい、
 * 同じメニューの「全体」の件数（computeNavCounts）とも食い違う。ラベル以外の絞り込み
 * （キーワード・リポジトリ・状態・担当者）を適用した集合を基準にする。ラベルの絞り込み自体を
 * 外すのは、1つ選んだ時点で他のラベルが0件になり選び直せなくなるため。
 * fallbackLabelsは、選択中のラベルが該当0件になったときに色を引くための絞り込み前の一覧。
 */
export function computeFilterLabelSummary(
  issues: Issue[],
  filters: IssueFilterInput,
  fallbackLabels?: LabelSummary[],
): LabelSummary[] {
  return computeLabelSummary(applyIssueFilters(issues, { ...filters, labels: [] }), {
    keepLabelNames: filters.labels,
    fallbackLabels,
  });
}
