import { db } from "@/lib/db";
import { addCheckUserWithReason } from "@/lib/dispatch/check-user-labels";
import {
  CHECK_USER_LABEL,
  MANUAL_STEP_LABEL,
  isCheckUserReasonLabel,
} from "@/lib/github/approval-labels";
import { getInstallationToken } from "@/lib/github/app-auth";
import {
  compareBranches,
  fetchBlobShasAtRef,
  fetchBranchHeadSha,
} from "@/lib/github/branches-api";
import { sweepCompletedCodeReviews } from "@/lib/github/code-review-close-sweep-run";
import type { CodeReviewCloseSkipReason } from "@/lib/github/code-review-close-sweep";
import {
  addIssueLabels,
  createComment,
  fetchCommentsForIssue,
  fetchRepositoryLabelNames,
  hasReopenedEvent,
  removeIssueLabel,
  updateIssue,
} from "@/lib/github/issues-api";
import { getProjectLocation } from "@/lib/github/project-location";
import { fetchProjectItems } from "@/lib/github/projects-api";
import {
  buildClosedStrandedRecoveredComment,
  buildDevelopMergedComment,
  buildPartialInMainComment,
  contentLookupPaths,
  decideContentInMain,
  hasPartialInMainNotice,
  buildMergedOpenClosedComment,
  buildStrandedComment,
  decideClosedStrandedIssue,
  decideMergedOpenIssue,
  decidePostMergeCheckUser,
  decideProgressSweep,
  decideStaleCheckUser,
  findCheckUserWaitReasons,
  hasDevelopMergedNotice,
  hasStrandedNotice,
  importingRevisionHeads,
  isResidualAlreadyInBase,
  needsStrandedCheck,
  progressSweepBoardIntervalMinutes,
  progressSweepIntervalMinutes,
  residualLookupPaths,
  type ClosedStrandedSkipReason,
  type ContentInMain,
  type MergedOpenFacts,
  type MergedOpenSkipReason,
  type ProgressSweepCompare,
  type ProgressSweepSkipReason,
  releaseLeftoverForSkip,
} from "@/lib/github/progress-sweep";
import {
  PULL_REQUEST_FILES_PER_PAGE,
  fetchPullRequestFiles,
  fetchPullRequestsForHead,
} from "@/lib/github/pull-requests-api";
import { parsePullRequestRole } from "@/lib/github/pull-request-role";
import { reportProgressStatus } from "@/lib/github/report-progress";
import {
  getProgressStatusDef,
  matchProjectStatus,
  type ProgressStatusKey,
} from "@/lib/issue-progress";
import { extractManualStepReferences } from "@/lib/manual-step-prerequisites";
import type { ReleaseLeftover } from "@/types/issue";

/**
 * developへのマージ後に取り残された進捗を巡回して回収する（#2294）。
 *
 * 何を回収するのか・なぜGitHub Actionsのscheduleから移したのかは
 * [`progress-sweep.ts`](./progress-sweep.ts)のヘッダーコメントを参照。ここはそのIO側で、
 * 「進める／取り残しとして通知する／見送る」の判定は`decideProgressSweep`に閉じている。
 *
 * **連携済みリポジトリ全部を1回の巡回で見る。** 呼ぶのはログインセッションを持たない
 * サブPCのpollerなので、ユーザー単位の絞り込み（`HiddenRepository`・`userInstallations`）は
 * 行わない。画面に出していないリポジトリの進捗が取り残されるのは同じことで、それを直すのに
 * 「誰が見ているか」は関係しない（コンフリクト巡回#2116・デプロイ失敗巡回#2236と同じ方針）。
 *
 * ## GitHub APIの消費
 *
 * **消費先が変わる点に注意。** ジョブだったときは各リポジトリの`GITHUB_TOKEN`（リポジトリごと
 * 1,000 req/時で隔離）だったが、ここではissue-deckのインストールトークン（5,000 req/時〜。
 * PR一覧・Issue同期・CI状態と共有）を使う。共有枠を食い潰すと巻き添えで他の機能が落ちるため
 * （`docs/code-map.md`「条件付きGET」）、平常時にほとんど消費しない形にしてある。
 *
 * - **対象選びは毎巡issue-deckのDB**（`Issue.projectStatus`・`state`）で行う（#5440）。DBは
 *   `projects_v2_item`のWebhookと`reportProgressStatus`で盤面に追随している
 * - **Projectのアイテム一覧（GraphQL）は`PROGRESS_SWEEP_BOARD_INTERVAL_MINUTES`（既定60分）に1回だけ**、
 *   installationごとに読む。盤面は約4,600件で1回読むとGraphQLが約46回出るため、5分ごとに読むと
 *   これだけで約550回/時になっていた。読んだ巡回ではDBの分との和集合を対象にし、Webhookの
 *   取りこぼしでDBがずれたIssueを拾う安全網にする。**読んだ結果は巡回をまたいで使わない**——
 *   `Done`のclose・closedの`done`報告は候補の進捗とopen/closedだけを根拠に進むので、
 *   古いスナップショットで判断すると、その間にreopen・差し戻されたIssueを閉じうる
 * - `Develop PR`・`Implementation`にいるopenなIssueぶんだけREST 1回（そのブランチの
 *   クローズ済みPR）。**ETagの条件付きGETを通すので、状況が変わらない間は304になり
 *   レート制限を消費しない**——ジョブだったときの`gh pr list`には無かった性質
 * - マージ済みPRが見つかったIssueについてだけ、先端SHAの取得が1回。先端が食い違うときだけ
 *   developとの比較、さらに取り残しの疑いがあるときだけ開いているPRの確認（こちらも条件付きGET）
 * - **コメント一覧は「書くと決めてから」1回だけ**。見送るだけの巡回では引かない
 *
 * 進めたIssueは次の巡回で対象から外れるので、増え続けるのは「取り残しとして通知済み」の
 * ものだけになる（1件あたり2回・巡回ごと）。
 *
 * 手作業ラベルの埋め直し（`manual-step-label`ジョブのschedule分）は**issue-deckのDBを引く**
 * ので、GitHubへの問い合わせは実際に付けるときだけになる。滞留した`00.check-user`の回収
 * （#2335）も同じで、`Develop`・`Release`にいるopenなIssueに絞るため、対象が無ければ
 * REST 1回も出ない。
 *
 * ## closedなIssueの取り残し回収（#2690）
 *
 * `Develop`・`Release`のまま本番反映後も放置される問題が#2689の調査で見つかった（8リポジトリ
 * 15件）。共通原因は「closeされた後は`queryIssuesByProgressStatus`がcloseなIssueを除外する
 * ため、以後どのリリースの一括遷移にも二度と拾われない」の一点（詳細は
 * `docs/progress-status-architecture.md`「取り残しが本当に起きる原因は3パターンある」）。
 *
 * - **対象は`fetchProjectItems`のスナップショットで拾う。** `queryIssuesByProgressStatus`は
 *   設計上closeを除外するため使えず、ここだけは`item.issueOpen === false`を直接見る
 * - **判定は`issue-<番号>`ブランチの直近マージ済みPRのheadが`main`の祖先か**
 *   （`compare/main...head`の`aheadBy === 0`）だけ。祖先なら`done`を報告する
 *   （Issueは既にcloseされているため`close`は行わない）
 *
 * ## リリース候補（`release-rc/<番号>`）経由のリリース（#5133）
 *
 * **新方式の候補がmainへマージされたとき、含まれるIssueを`Done`へ進めてcloseするのはこの巡回だけ。**
 * `reusable-issue-labels.yml`の`main-pr-merged`はheadが`develop`・`release-main/v*`のPRにしか
 * 発火しない（候補PRの本文には`## 対象issue`も無い）。候補に固定されたPRはdevelopのマージコミットが
 * そのままmainの祖先になるので、下の2経路の祖先判定で拾える。
 *
 * 祖先判定で拾えないのは、**候補へ後から取り込んだ修正PR**（リリース候補の修正Issue）。候補ブランチへ
 * 別コミットとして当てられるため、develop側のheadはmainの祖先にならない。そこで`aheadBy !== 0`の
 * ときだけ、候補の取り込み記録（`ReleaseCandidateRevision.importedPrs`）からそのPRを取り込んだ
 * revisionを探し、そのheadがmainの祖先かを確かめる（`isImportedIntoCandidateInMain`）。
 *
 * ## 中身が同じ別コミットがmainにある場合（#5141）
 *
 * 候補ブランチ側に別コミットとして入った修正PRは、developのheadがmainの祖先にならず、候補の
 * 取り込み記録でも拾えないことがある（work-relay#322・asset-manager#799・aide#732）。
 * `aheadBy !== 0`で候補経由でもないときだけ、PRの変更ファイルについて**PR先端とmain先端の
 * blobが一致するか**を見る（`checkContentInMain`）。全部一致なら回収、一部だけなら進めずに
 * `00.check-user`＋`01.check-blocked`で人へ渡し、1つも一致しなければ（developにしかない
 * Issue）何もしない。mainとPR先端が前回と同じなら問い合わせない。回収した件は
 * `content_in_main_recovered`として返し、ログにも出す——**0でない状態が続くなら原因側
 * （#5133）の取りこぼし**。
 *
 * ## openなIssueのclose漏れ回収（#2715）
 *
 * #2690では「openなIssueは対象にしない。`Develop`には次のリリースを待っているだけの正常な
 * openなIssueが常にいるため、それら全部を巡回のたびに`compare`APIへ問い合わせるとGitHub
 * APIの消費が跳ね上がる。openな取りこぼしは`main-pr-merged`のrunを再実行する経路に委ねる」
 * としたが、**その経路は誰も実行しないまま溜まり続けた。** 2026-09-01時点で`Done`のまま
 * openなIssueが13件、`Develop`のままだが実物は既に`main`へ入っているIssueが10件残っており、
 * 直近のv4.73.0（PR #2713）でも4件が同じ形で増えている。判断を覆してここで拾う。
 *
 * 消費が跳ね上がらないことは実測で確かめてある。
 *
 * - **`Done`でopenなものはGitHubへ1回も問い合わせない。** `Done`＝本番反映済みの定義そのもの
 *   なので、盤面のスナップショットだけで判定が閉じる
 * - **`compare`を投げるのは`Develop`・`Release`でopenなものだけ**で、フリート全体で13件
 *   （2026-09-01の実測）。PR一覧は条件付きGETで304になり、レート制限を消費しない
 * - **reopenの確認（イベント一覧）はcloseすると決めてからの1回だけ。** closeすれば次の巡回の
 *   対象から外れるので、同じIssueへ2回投げることはない
 */

/** 巡回が実際に行ったこと1件ぶん */
export type ProgressSweepAction = {
  repositoryFullName: string;
  issueNumber: number;
  kind:
    | "advanced"
    | "stranded"
    | "manual_step_labeled"
    | "check_user_cleared"
    /** closedなIssueの取り残しをdoneへ回収した（#2690） */
    | "closed_advanced"
    /** 本番反映済みなのにopenのまま残っていたIssueをcloseした（#2715） */
    | "open_closed"
    /** 中身が同じ別コミットが`main`にあったので`Done`へ回収した（#5141）。0でない状態が続くなら原因側の取りこぼし */
    | "content_in_main_recovered"
    /** 変更の一部だけが`main`にあり、判定できないので人へ渡した（#5141） */
    | "partial_in_main_notified"
    /** 全指摘が対応済みのコードレビューIssueをcloseした（#3216） */
    | "code_review_closed";
};

export type ProgressSweepResult = {
  /** 実際に巡回したか。間隔に達していない・無効化されている場合は`false` */
  swept: boolean;
  /** `PROGRESS_SWEEP_INTERVAL_MINUTES=0`で止めているか */
  disabled: boolean;
  /** 見たリポジトリ数 */
  repositories: number;
  /** `Develop PR`・`Implementation`にいて実際に見たopenなIssue数 */
  candidates: number;
  /** `Develop`・`Release`にいて実際に見たclosedなIssue数（#2690） */
  closedCandidates: number;
  /** `Develop`・`Release`・`Done`にいて実際に見たopenなIssue数（#2715） */
  mergedOpenCandidates: number;
  /** この巡回で盤面（Project）の全件を読んだか（#5440）。読まない巡回はDBだけで対象を選ぶ */
  boardRead: boolean;
  /** 進めた・通知した・ラベルを付けたもの */
  actions: ProgressSweepAction[];
  /** 見送った理由ごとの件数 */
  skipped: Partial<
    Record<
      | ProgressSweepSkipReason
      | ClosedStrandedSkipReason
      | MergedOpenSkipReason
      | CodeReviewCloseSkipReason
      | "fetch_failed"
      | "action_failed",
      number
    >
  >;
  /** 状況を取得できなかったリポジトリ */
  failedRepositories: string[];
};

/** 巡回の対象にする進捗。`develop-pr`へ一度も到達しないまま取り残されるケースがある（#1861） */
const TARGET_STATUSES: readonly ProgressStatusKey[] = ["develop-pr", "implementation"];

/** 進める先。`onlyFrom`で「この段階にいるものだけ」に限る */
const ADVANCE_TO: ProgressStatusKey = "develop";

/**
 * closedなIssueの取り残しを疑って拾い直す進捗（#2690）。`queryIssuesByProgressStatus`は
 * closeなIssueを除外するため、この2段だけは`fetchProjectItems`のスナップショットを直接読む。
 */
const CLOSED_TARGET_STATUSES: readonly ProgressStatusKey[] = ["develop", "release"];

/**
 * 本番反映済みのclose漏れを疑って拾うopenなIssueの進捗（#2715）。`done`を含めるのが要で、
 * 「`done`は報告されたがcloseだけ落ちた」形（フリートに13件）はここでしか拾えない。
 */
const MERGED_OPEN_TARGET_STATUSES: readonly ProgressStatusKey[] = ["develop", "release", "done"];

/** `MergedOpenFacts["status"]`と`ProgressStatusKey`の重なり。集合は上の定数と一致する */
type MergedOpenStatus = MergedOpenFacts["status"];

/** `done`を報告するときの`onlyFrom`。`done`にいるものは報告せずcloseだけ行う */
const MERGED_OPEN_ADVANCE_FROM: readonly ProgressStatusKey[] = ["develop", "release"];

/** Issue用ブランチが向く先。この運用ではdevelop固定（`develop`を持たないリポジトリでは対象0件） */
const BASE_BRANCH = "develop";

/** closedなIssueの取り残し回収で、本番反映済みかを確かめる比較先（#2690） */
const MAIN_BRANCH = "main";

/**
 * 外しそこねた`00.check-user`を探す進捗（#2335）。**マージ後まで進んだものだけ**を見る。
 * `Done`はIssueがcloseされるので`state: "OPEN"`の時点で外れ、`cleanup-on-close`と
 * issue-deckの`clearLabelsOnIssueClose`（#2178）が受け持つ。
 */
const STALE_CHECK_USER_STATUSES = ["Develop", "Release"];

/**
 * 最後に巡回した時刻（epoch ms）。**プロセス内にしか持たない**（既存の巡回2本と同じ）。
 * 再起動で忘れても起きるのは「1回余分に巡回する」だけで、巡回自体は冪等。
 */
let lastSweptAt: number | null = null;

/**
 * 最後に盤面を読み切った時刻（epoch ms。#5440）。`lastSweptAt`と同じくプロセス内にしか持たず、
 * 再起動で忘れても起きるのは「1回余分に盤面を読む」だけ。**時刻だけを持ち、読んだ中身は持たない。**
 */
let lastBoardReadAt: number | null = null;

/** テスト用。プロセスをまたがないので本番では呼ばない */
export function resetProgressSweepIntervalForTest(): void {
  lastSweptAt = null;
  lastBoardReadAt = null;
}

function emptyResult(overrides: Partial<ProgressSweepResult>): ProgressSweepResult {
  return {
    swept: false,
    disabled: false,
    repositories: 0,
    candidates: 0,
    closedCandidates: 0,
    mergedOpenCandidates: 0,
    boardRead: false,
    actions: [],
    skipped: {},
    failedRepositories: [],
    ...overrides,
  };
}

export async function runProgressSweep(
  options: { force?: boolean; now?: Date } = {},
): Promise<ProgressSweepResult> {
  const now = options.now ?? new Date();
  const intervalMinutes = progressSweepIntervalMinutes();
  if (intervalMinutes === 0) return emptyResult({ disabled: true });
  // 間隔の判定はサーバー側に置く（pollerは1巡ごとに素直に呼ぶだけでよい）。
  if (
    !options.force &&
    lastSweptAt !== null &&
    now.getTime() - lastSweptAt < intervalMinutes * 60_000
  ) {
    return emptyResult({});
  }
  lastSweptAt = now.getTime();

  const repositories = await db.repository.findMany({
    where: { archived: false },
    orderBy: { fullName: "asc" },
    include: { installation: true },
  });
  if (repositories.length === 0) return emptyResult({ swept: true });

  const skipped: ProgressSweepResult["skipped"] = {};
  function countSkip(reason: keyof ProgressSweepResult["skipped"]): void {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  }

  // 同一installationのリポジトリ間でトークン取得を使い回す（既存の巡回2本と同じ）。
  const tokenPromises = new Map<string, Promise<string>>();
  function tokenFor(installationId: number, cacheKey: string): Promise<string> {
    let token = tokenPromises.get(cacheKey);
    if (!token) {
      token = getInstallationToken(installationId);
      tokenPromises.set(cacheKey, token);
    }
    return token;
  }

  const actions: ProgressSweepAction[] = [];
  const failedRepositories: string[] = [];

  try {
    await clearOutdatedReleaseLeftover();
  } catch (error) {
    console.error("[progress-sweep] 公開済み・残作業の記録の掃除:", error);
  }

  const { openCandidates, closedCandidates, mergedOpenCandidates, boardRead } =
    await collectCandidates({
      repositories,
      tokenFor,
      failedRepositories,
      now,
      forceBoardRead: options.force === true,
    });

  for (const candidate of openCandidates) {
    try {
      const action = await sweepIssue({ ...candidate, now, countSkip });
      if (action) actions.push(action);
    } catch (error) {
      // 1件の失敗で巡回全体を止めない。次の巡回で拾い直せる。
      console.error(
        `[progress-sweep] ${candidate.repositoryFullName}#${candidate.issueNumber}:`,
        error,
      );
      countSkip("fetch_failed");
    }
  }

  for (const candidate of closedCandidates) {
    try {
      const action = await sweepClosedIssue({ ...candidate, countSkip });
      if (action) actions.push(action);
    } catch (error) {
      // 1件の失敗で巡回全体を止めない。次の巡回で拾い直せる。
      console.error(
        `[progress-sweep] ${candidate.repositoryFullName}#${candidate.issueNumber}（closed）:`,
        error,
      );
      countSkip("fetch_failed");
    }
  }

  // 作業中のローカルセッションが付いているIssueは閉じない（#2715）。DBを1回引くだけで、
  // GitHubへの問い合わせは増やさない。対象が無ければクエリ自体を出さない。
  const liveSessions = mergedOpenCandidates.length > 0 ? await fetchLiveSessionKeys() : new Set<string>();

  for (const candidate of mergedOpenCandidates) {
    try {
      const action = await sweepMergedOpenIssue({ ...candidate, liveSessions, countSkip });
      if (action) actions.push(action);
    } catch (error) {
      // 1件の失敗で巡回全体を止めない。次の巡回で拾い直せる。
      console.error(
        `[progress-sweep] ${candidate.repositoryFullName}#${candidate.issueNumber}（close漏れ）:`,
        error,
      );
      countSkip("fetch_failed");
    }
  }

  actions.push(...(await sweepStaleCheckUser({ tokenFor, countSkip })));
  actions.push(...(await sweepManualStepLabels({ tokenFor, countSkip })));
  // 全指摘が対応済みのコードレビューIssueを閉じる（#3216）。1件の失敗は中で握るが、
  // DBの取得自体が落ちた場合に、ここまでの巡回の成果（actions）まで捨てないよう外側でも握る。
  try {
    const closedReviews = await sweepCompletedCodeReviews({ tokenFor, countSkip });
    actions.push(
      ...closedReviews.map((review) => ({ ...review, kind: "code_review_closed" as const })),
    );
  } catch (error) {
    console.error("[progress-sweep] コードレビューIssueの自動close:", error);
    countSkip("fetch_failed");
  }

  return {
    swept: true,
    disabled: false,
    repositories: repositories.length,
    candidates: openCandidates.length,
    closedCandidates: closedCandidates.length,
    mergedOpenCandidates: mergedOpenCandidates.length,
    boardRead,
    actions,
    skipped,
    failedRepositories,
  };
}

type RepositoryRow = {
  id: string;
  githubRepositoryId: number;
  ownerLogin: string;
  name: string;
  fullName: string;
  installation: { id: string; installationId: number };
};

type Candidate = {
  repositoryFullName: string;
  ownerLogin: string;
  name: string;
  issueNumber: number;
  token: string;
};

/** `collectCandidates`が返す、経路ごとの対象一覧 */
type CandidateGroups = {
  /** `Develop PR`・`Implementation`にいるopenなIssue */
  openCandidates: Candidate[];
  /** `Develop`・`Release`にいるclosedなIssue（#2690） */
  closedCandidates: Candidate[];
  /** `Develop`・`Release`・`Done`にいるopenなIssue（#2715）。判定に進捗そのものを使う */
  mergedOpenCandidates: (Candidate & { status: MergedOpenStatus })[];
  /** この巡回で盤面を読んだか（#5440） */
  boardRead: boolean;
};

/** 対象を振り分ける前の1件。DB・盤面のどちらから来ても同じ形にそろえる */
type CandidateSource = {
  repository: RepositoryRow;
  issueNumber: number;
  issueOpen: boolean;
  status: ProgressStatusKey;
};

/** 進捗キーから盤面（とDBの`projectStatus`）に入っているStatus名を引く */
function projectStatusNames(keys: readonly ProgressStatusKey[]): string[] {
  return keys.map((key) => getProgressStatusDef(key).projectStatus);
}

/**
 * open向け・closed向け、両方の巡回対象を集める。
 *
 * **対象選びは毎巡issue-deckのDBで行い、盤面は間隔を空けて読む安全網にする**（#5440）。
 * 盤面を読んだ巡回では、DBの分とその場で読んだ盤面の分の和集合を対象にする。同じIssueが
 * 両方にあれば、読んだばかりの盤面の進捗・open/closedを採る（DBはWebhookの反映を待つ側のため）。
 *
 * **Projectのアイテム一覧はinstallationごとに1回だけ引く。** リポジトリごとに
 * `queryIssuesByProgressStatus`を呼ぶと、同じ盤面をリポジトリ数ぶん読み直すことになる
 * （盤面はorganization単位で1つしかない）。openとclosedを同じ一覧から振り分けるのも、
 * 同じ理由で取得を2回に増やさないため。
 */
async function collectCandidates(params: {
  repositories: RepositoryRow[];
  tokenFor: (installationId: number, cacheKey: string) => Promise<string>;
  failedRepositories: string[];
  now: Date;
  /** 間隔に関係なく盤面を読む（画面からの手動実行） */
  forceBoardRead: boolean;
}): Promise<CandidateGroups> {
  const location = getProjectLocation();
  // Project連携が無効なら進捗そのものが無い。手作業ラベルの埋め直しだけを行う。
  if (!location) {
    return { openCandidates: [], closedCandidates: [], mergedOpenCandidates: [], boardRead: false };
  }

  const byInstallation = new Map<string, RepositoryRow[]>();
  for (const repository of params.repositories) {
    const rows = byInstallation.get(repository.installation.id) ?? [];
    rows.push(repository);
    byInstallation.set(repository.installation.id, rows);
  }

  // `<repo>#<番号>`ごとに1件。挿入順（DB→盤面にしか無いもの）がそのまま巡回の順になる。
  const sources = new Map<string, CandidateSource>();
  for (const source of await collectFromDatabase(params.repositories)) {
    sources.set(`${source.repository.fullName}#${source.issueNumber}`, source);
  }

  const boardIntervalMinutes = progressSweepBoardIntervalMinutes();
  const boardDue =
    params.forceBoardRead ||
    lastBoardReadAt === null ||
    params.now.getTime() - lastBoardReadAt >= boardIntervalMinutes * 60_000;

  const tokens = new Map<string, string>();
  let boardFailed = false;
  for (const [installationKey, rows] of byInstallation) {
    let token: string;
    try {
      token = await params.tokenFor(rows[0].installation.installationId, installationKey);
    } catch (error) {
      console.error(`[progress-sweep] installation ${installationKey} のトークン取得:`, error);
      params.failedRepositories.push(...rows.map((row) => row.fullName));
      boardFailed = true;
      continue;
    }
    tokens.set(installationKey, token);
    if (!boardDue) continue;

    let items: Awaited<ReturnType<typeof fetchProjectItems>>;
    try {
      items = await fetchProjectItems(location.owner, location.number, token);
    } catch (error) {
      // 盤面が読めなくても、DBで選んだ分はそのまま巡回する。盤面は次の巡回で読み直す。
      console.error(`[progress-sweep] installation ${installationKey} の盤面取得:`, error);
      params.failedRepositories.push(...rows.map((row) => row.fullName));
      boardFailed = true;
      continue;
    }

    const byRepositoryId = new Map<number, RepositoryRow>(
      rows.map((row) => [row.githubRepositoryId, row]),
    );
    const seenOnBoard = new Set<string>();
    for (const item of items) {
      const repository = byRepositoryId.get(item.repositoryDatabaseId);
      if (!repository) continue;
      const key = `${repository.fullName}#${item.issueNumber}`;
      // 同じIssueが盤面に2つ載っていても、従来どおり先に出たほうだけを使う。
      if (seenOnBoard.has(key)) continue;
      seenOnBoard.add(key);
      const status = item.status ? matchProjectStatus(item.status) : null;
      if (!status) {
        // 盤面ではStatusが無い（外された）なら、DBの古い進捗で巡回しない。
        sources.delete(key);
        continue;
      }
      sources.set(key, { repository, issueNumber: item.issueNumber, issueOpen: item.issueOpen, status });
    }
  }
  // 読み切ったときだけ時刻を進める（読めなかったinstallationがあれば次の巡回で読み直す）。
  const boardRead = boardDue && !boardFailed;
  if (boardRead) lastBoardReadAt = params.now.getTime();

  const wantedOpen = new Set<ProgressStatusKey>(TARGET_STATUSES);
  const wantedClosed = new Set<ProgressStatusKey>(CLOSED_TARGET_STATUSES);
  const wantedMergedOpen = new Set<ProgressStatusKey>(MERGED_OPEN_TARGET_STATUSES);
  const openCandidates: Candidate[] = [];
  const closedCandidates: Candidate[] = [];
  const mergedOpenCandidates: CandidateGroups["mergedOpenCandidates"] = [];

  for (const source of sources.values()) {
    const token = tokens.get(source.repository.installation.id);
    if (!token) continue;
    const candidate: Candidate = {
      repositoryFullName: source.repository.fullName,
      ownerLogin: source.repository.ownerLogin,
      name: source.repository.name,
      issueNumber: source.issueNumber,
      token,
    };
    const { status } = source;
    if (source.issueOpen) {
      // `Develop PR`・`Implementation`（進める側）と`Develop`・`Release`・`Done`
      // （close漏れ側）は重ならないので、同じ走査で振り分けてよい。
      if (wantedMergedOpen.has(status)) {
        mergedOpenCandidates.push({ ...candidate, status: status as MergedOpenStatus });
      } else if (wantedOpen.has(status)) {
        openCandidates.push(candidate);
      }
    } else if (wantedClosed.has(status)) {
      closedCandidates.push(candidate);
    }
  }

  return { openCandidates, closedCandidates, mergedOpenCandidates, boardRead };
}

/**
 * 巡回の3経路が見る進捗にいるIssueを、issue-deckのDBから引く（#5440）。GitHub APIは消費しない。
 * `projectStatus`は盤面のStatus名そのまま（`syncProjectStatuses`・Webhook・`reportProgressStatus`が書く）。
 */
async function collectFromDatabase(repositories: RepositoryRow[]): Promise<CandidateSource[]> {
  const byId = new Map(repositories.map((repository) => [repository.id, repository]));
  const rows = await db.issue.findMany({
    where: {
      repositoryId: { in: [...byId.keys()] },
      OR: [
        {
          state: "OPEN",
          projectStatus: {
            in: projectStatusNames([...TARGET_STATUSES, ...MERGED_OPEN_TARGET_STATUSES]),
          },
        },
        { state: "CLOSED", projectStatus: { in: projectStatusNames(CLOSED_TARGET_STATUSES) } },
      ],
    },
    select: { repositoryId: true, number: true, state: true, projectStatus: true },
    orderBy: [{ repositoryId: "asc" }, { number: "asc" }],
  });

  const sources: CandidateSource[] = [];
  for (const row of rows ?? []) {
    const repository = byId.get(row.repositoryId);
    const status = row.projectStatus ? matchProjectStatus(row.projectStatus) : null;
    if (!repository || !status) continue;
    sources.push({ repository, issueNumber: row.number, issueOpen: row.state === "OPEN", status });
  }
  return sources;
}

/** 1つのIssueを見て、進める・通知する・見送るのいずれかを行う */
async function sweepIssue(params: {
  repositoryFullName: string;
  ownerLogin: string;
  name: string;
  issueNumber: number;
  token: string;
  now: Date;
  countSkip: (reason: keyof ProgressSweepResult["skipped"]) => void;
}): Promise<ProgressSweepAction | null> {
  const { ownerLogin, name, issueNumber, token, now, countSkip } = params;
  const branch = `issue-${issueNumber}`;

  const closed = await fetchPullRequestsForHead(ownerLogin, name, BASE_BRANCH, branch, "closed", token);
  const merged = closed
    .filter((pullRequest) => pullRequest.merged_at !== null)
    .sort((a, b) => Date.parse(a.merged_at ?? "") - Date.parse(b.merged_at ?? ""))
    .at(-1);
  if (!merged) {
    countSkip("no_merged_pr");
    return null;
  }
  const mergedPullRequest = { url: merged.html_url, headSha: merged.head.sha };

  // ブランチが消えている（404）なら追加のpushが無い証拠。それ以外の失敗は例外のまま上へ返し、
  // 次の巡回で再判定する。
  const branchHead = await fetchBranchHeadSha(ownerLogin, name, branch, token);

  let compare: ProgressSweepCompare | null = null;
  let hasOpenDevelopPullRequest = false;
  let residualAlreadyInDevelop = false;
  if (needsStrandedCheck(branchHead, mergedPullRequest.headSha)) {
    const compared = await compareBranches(ownerLogin, name, BASE_BRANCH, branch, token);
    compare = compared;
    // 残ったコミットの中身がdevelopの先端に既にあるかを確かめる（#4070）。GraphQL 1回で、
    // 先端が食い違うIssueでしか投げない（平常時の消費は増えない）。
    if (compared && compared.aheadBy !== 0 && compared.changedFiles !== 0 && compared.files) {
      const baseBlobShas = await fetchBlobShasAtRef(
        ownerLogin,
        name,
        BASE_BRANCH,
        residualLookupPaths(compared.files),
        token,
      );
      residualAlreadyInDevelop = isResidualAlreadyInBase(compared.files, baseBlobShas);
    }
    // developへ持ち込む変更が残っているときだけ、開いているPRの有無まで確かめる
    // （compareが読めなかった場合も含めて、判定は`decideProgressSweep`に任せる）。
    if (
      compare &&
      compare.aheadBy !== 0 &&
      compare.changedFiles !== 0 &&
      !residualAlreadyInDevelop
    ) {
      const open = await fetchPullRequestsForHead(
        ownerLogin,
        name,
        BASE_BRANCH,
        branch,
        "open",
        token,
      );
      hasOpenDevelopPullRequest = open.length > 0;
    }
  }

  const decision = decideProgressSweep(
    { mergedPullRequest, branchHead, compare, hasOpenDevelopPullRequest, residualAlreadyInDevelop },
    { now },
  );

  if (decision.action === "skip") {
    countSkip(decision.reason);
    return null;
  }

  // **既存コメントは、書くと決めてから読む。** 見送るだけの巡回（`develop_pr_open`・
  // `within_grace`など、同じIssueで何度も繰り返される側）でコメント一覧を引かないため。
  const commentBodies = (await fetchCommentsForIssue(ownerLogin, name, issueNumber, token)).map(
    (comment) => comment.body,
  );

  if (decision.action === "notify_stranded") {
    // 同じ先端について通知を繰り返さない。冪等でないと同じ内容が一日に何十件も積まれる。
    // **マーカーは`develop-merge-sweep`ジョブと同じ形にしてある**ので、参照タグを配り終える
    // までの間に両方が動いても二重には通知されない。
    if (hasStrandedNotice(commentBodies, issueNumber, decision.branchHead)) {
      countSkip("already_notified");
      return null;
    }
    // ユーザーがやることは「計画の承認」ではなく「続け方の指示」なので理由は`01.check-blocked`。
    await addCheckUserWithReason(ownerLogin, name, issueNumber, token, "blocked");
    await createComment(ownerLogin, name, issueNumber, token, {
      body: buildStrandedComment({
        issueNumber,
        branchHead: decision.branchHead,
        pullRequestUrl: decision.pullRequestUrl,
        pullRequestHeadSha: decision.pullRequestHeadSha,
        aheadBy: decision.aheadBy,
        ageMinutes: decision.ageMinutes,
      }),
    });
    return { repositoryFullName: params.repositoryFullName, issueNumber, kind: "stranded" };
  }

  // 進める。**確認待ちを先に解く**（人がやることは無くなったため）。ただしマージ後に
  // 付いた確認待ちは、手作業・前提・後続PRが残っていれば外さない（#4070）。
  const checkUser = await decideCheckUserOnAdvance({
    repositoryFullName: params.repositoryFullName,
    issueNumber,
    mergedAt: merged.merged_at,
    mergedPullRequestBody: merged.body,
  });
  if (checkUser.action === "clear") {
    await clearCheckUser(ownerLogin, name, issueNumber, token);
  } else {
    console.info(
      `[progress-sweep] ${params.repositoryFullName}#${issueNumber} の${CHECK_USER_LABEL}は待つ理由が残っているため外しません（${checkUser.reasons.join(", ")}）`,
    );
  }
  // 通知の重複判定も`develop-merge-sweep`ジョブと同じ（PRのURLと定型文で見分ける）ため、
  // 配布前のリポジトリで両方が動いてもコメントは1件しか付かない。
  if (!hasDevelopMergedNotice(commentBodies, decision.pullRequestUrl)) {
    await createComment(ownerLogin, name, issueNumber, token, {
      body: buildDevelopMergedComment(decision.pullRequestUrl),
    });
  }
  const reported = await reportProgressStatus({
    repositoryFullName: params.repositoryFullName,
    issueNumber,
    status: ADVANCE_TO,
    onlyFrom: TARGET_STATUSES,
  });
  if (!reported.applied) {
    console.warn(
      `[progress-sweep] ${params.repositoryFullName}#${issueNumber} の進捗を進められませんでした（${reported.reason}）`,
    );
  }
  return { repositoryFullName: params.repositoryFullName, issueNumber, kind: "advanced" };
}

/**
 * `Develop`へ進めるとき、付いている`00.check-user`を外すかを決める（#4070）。
 *
 * 材料はissue-deckのDB（付与時刻・子Issueの件数・本文の`## 前提条件`）と、マージした
 * PRの本文だけで、**GitHub APIは消費しない。** 判定は`decidePostMergeCheckUser`。
 *
 * `00.check-user`が付いていない・DBに行が無いIssueは、従来どおり`clear`（付いていなければ
 * `clearCheckUser`は何もしない）。
 */
async function decideCheckUserOnAdvance(params: {
  repositoryFullName: string;
  issueNumber: number;
  mergedAt: string | null;
  mergedPullRequestBody: string | null;
}) {
  const row = await db.issue.findFirst({
    where: {
      number: params.issueNumber,
      repository: { fullName: params.repositoryFullName },
    },
    select: {
      body: true,
      checkUserLabeledAt: true,
      subIssuesTotal: true,
      subIssuesCompleted: true,
    },
  });
  if (!row || row.checkUserLabeledAt === null) {
    return decidePostMergeCheckUser({ checkUserLabeledAt: null, mergedAt: params.mergedAt, reasons: [] });
  }

  const prerequisites = extractManualStepReferences(
    row.body,
    params.repositoryFullName,
    params.issueNumber,
    { includeOrigin: false },
  );
  const openPrerequisiteCount =
    prerequisites.length === 0
      ? 0
      : await db.issue.count({
          where: {
            state: "OPEN",
            OR: prerequisites.map((reference) => ({
              number: reference.number,
              repository: { fullName: reference.repositoryFullName },
            })),
          },
        });

  return decidePostMergeCheckUser({
    checkUserLabeledAt: row.checkUserLabeledAt,
    mergedAt: params.mergedAt,
    reasons: findCheckUserWaitReasons({
      subIssuesTotal: row.subIssuesTotal,
      subIssuesCompleted: row.subIssuesCompleted,
      openPrerequisiteCount,
      mergedPullRequestBody: params.mergedPullRequestBody,
    }),
  });
}

/**
 * closedなIssueが`Develop`・`Release`に取り残されていないか確認する（#2690）。
 *
 * `issue-<番号>`ブランチの直近マージ済みPRのheadが`main`の祖先になっていれば、既に本番へ
 * 出ているということなので`done`を報告する。Issueは既にcloseされているため`close`は行わない。
 * 判定は`decideClosedStrandedIssue`。
 */
async function sweepClosedIssue(params: {
  repositoryFullName: string;
  ownerLogin: string;
  name: string;
  issueNumber: number;
  token: string;
  countSkip: (reason: keyof ProgressSweepResult["skipped"]) => void;
}): Promise<ProgressSweepAction | null> {
  const { ownerLogin, name, issueNumber, token, countSkip } = params;
  const branch = `issue-${issueNumber}`;

  const closed = await fetchPullRequestsForHead(ownerLogin, name, BASE_BRANCH, branch, "closed", token);
  const merged = closed
    .filter((pullRequest) => pullRequest.merged_at !== null)
    .sort((a, b) => Date.parse(a.merged_at ?? "") - Date.parse(b.merged_at ?? ""))
    .at(-1);
  const mergedPullRequest = merged ? { url: merged.html_url, headSha: merged.head.sha } : null;

  const compareWithMain = mergedPullRequest
    ? await compareAgainstMain(ownerLogin, name, mergedPullRequest.headSha, token)
    : null;
  const importedCandidateInMain =
    merged && compareWithMain && compareWithMain.aheadBy !== 0
      ? await isImportedIntoCandidateInMain({
          repositoryFullName: params.repositoryFullName,
          ownerLogin,
          name,
          prNumber: merged.number,
          token,
        })
      : false;

  const contentInMain =
    merged && compareWithMain && compareWithMain.aheadBy !== 0 && !importedCandidateInMain
      ? await checkContentInMain({
          repositoryFullName: params.repositoryFullName,
          ownerLogin,
          name,
          issueNumber,
          prNumber: merged.number,
          prHeadSha: merged.head.sha,
          token,
        })
      : undefined;

  const candidateImportRecorded =
    contentInMain === "partial"
      ? await hasCandidateImportRecord(params.repositoryFullName, merged?.number ?? 0)
      : undefined;

  const decision = decideClosedStrandedIssue({
    mergedPullRequest,
    compareWithMain,
    importedCandidateInMain,
    contentInMain,
    candidateImportRecorded,
  });
  if (decision.action === "skip") {
    countSkip(decision.reason);
    return null;
  }
  if (decision.action === "notify_partial") {
    return notifyPartialInMain({
      repositoryFullName: params.repositoryFullName,
      ownerLogin,
      name,
      issueNumber,
      token,
      pullRequestUrl: decision.pullRequestUrl,
      pullRequestHeadSha: decision.pullRequestHeadSha,
      countSkip,
    });
  }

  const reported = await reportProgressStatus({
    repositoryFullName: params.repositoryFullName,
    issueNumber,
    status: "done",
    onlyFrom: CLOSED_TARGET_STATUSES,
  });
  if (!reported.applied) {
    console.warn(
      `[progress-sweep] ${params.repositoryFullName}#${issueNumber}（closed）の進捗をdoneへ進められませんでした（${reported.reason}）`,
    );
    countSkip("action_failed");
    return null;
  }

  // developへのマージ時に外しそこねた確認待ちが残っていれば、ここでもついでに外す
  // （`sweepIssue`の「進める」経路と同じ扱い）。
  await clearCheckUser(ownerLogin, name, issueNumber, token);
  await createComment(ownerLogin, name, issueNumber, token, {
    body: buildClosedStrandedRecoveredComment(decision.pullRequestUrl),
  });

  if (contentInMain === "all" && !importedCandidateInMain) {
    console.warn(
      `[progress-sweep] ${params.repositoryFullName}#${issueNumber}（closed）を中身の一致で回収しました（原因側の取りこぼしの可能性）`,
    );
    return {
      repositoryFullName: params.repositoryFullName,
      issueNumber,
      kind: "content_in_main_recovered",
    };
  }
  return { repositoryFullName: params.repositoryFullName, issueNumber, kind: "closed_advanced" };
}

/**
 * 候補の取り込み履歴（`ReleaseCandidateRevision.importedPrs`）の中で、新しいものから何件まで見るか（#5133）。
 * 取り込みはリポジトリごとに数十件の規模で、巡回の対象Issueぶんだけ引く
 */
const IMPORTING_REVISION_LOOKUP_LIMIT = 100;

/**
 * そのPRを取り込んだリリース候補のrevisionが、すでに`main`の祖先になっているか（#5133）。
 *
 * リリース候補の修正Issueは、修正PRがdevelopへマージされたあと候補ブランチ（`release-rc/<番号>`）へ
 * 別コミットとして当てられ、候補ごとmainへ出る。中身が同じでもdevelop側のPRのheadはmainの祖先に
 * ならないため、`compare/main...head`だけでは本番反映を判定できない。そこで**候補の記録で取り込みを
 * 確かめたうえで、取り込んだrevisionのheadがmainの祖先か**を見る（公開準備のバンプはrevisionの
 * headに積むので、マージされていれば祖先になる。中止した候補のrevisionは祖先にならない）。
 *
 * 呼ぶのは`compare/main...head`の`aheadBy !== 0`のときだけで、DBで取り込みが見つからなければ
 * GitHubへは問い合わせない（平常時の消費は増えない）。確かめられなかったものは`false`。
 */
async function isImportedIntoCandidateInMain(params: {
  repositoryFullName: string;
  ownerLogin: string;
  name: string;
  prNumber: number;
  token: string;
}): Promise<boolean> {
  const revisions = await db.releaseCandidateRevision.findMany({
    where: {
      status: "applied",
      headSha: { not: null },
      candidate: { repositoryFullName: params.repositoryFullName },
    },
    orderBy: { createdAt: "desc" },
    take: IMPORTING_REVISION_LOOKUP_LIMIT,
    select: { headSha: true, importedPrs: true },
  });
  for (const head of importingRevisionHeads(revisions, params.prNumber)) {
    const compared = await compareAgainstMain(params.ownerLogin, params.name, head, params.token);
    if (compared && compared.aheadBy === 0) return true;
  }
  return false;
}

/**
 * そのPRを取り込んだ候補revisionの記録がDBに1件でもあるか（#6067）。状態は問わない。
 * 記録が無ければ候補を経由した形跡が無い。確かめられなかったときは`undefined`（人へ渡す側に倒す）。
 */
async function hasCandidateImportRecord(
  repositoryFullName: string,
  prNumber: number,
): Promise<boolean | undefined> {
  try {
    const revisions = await db.releaseCandidateRevision.findMany({
      where: { candidate: { repositoryFullName } },
      orderBy: { createdAt: "desc" },
      take: IMPORTING_REVISION_LOOKUP_LIMIT,
      select: { importedPrs: true },
    });
    return revisions.some(
      (revision) =>
        Array.isArray(revision.importedPrs) &&
        revision.importedPrs.some(
          (pr) => (pr as { number?: unknown } | null)?.number === prNumber,
        ),
    );
  } catch (error) {
    console.warn(`[progress-sweep] ${repositoryFullName}#${prNumber}の候補取り込み記録:`, error);
    return undefined;
  }
}

/**
 * `main...{head}`を三点比較する（#5438）。
 *
 * `main`をブランチ名のまま渡すと先端が動きうるため`compareBranches`のSHAメモに載らず、`Develop`・`Release`に
 * 留まるIssueぶんを5分おきに毎回取り直していた（本番の実測で進捗巡回のRESTの大半）。先に`main`の先端SHAを
 * 条件付きGET（先端が動かない間は304で枠を消費しない）で読み、SHA同士の比較にしてメモへ載せる。
 * 先端を読めなかったときだけ、従来どおりブランチ名で比較する。
 */
async function compareAgainstMain(
  owner: string,
  repo: string,
  head: string,
  token: string,
): Promise<Awaited<ReturnType<typeof compareBranches>>> {
  let mainSha: string | null = null;
  try {
    mainSha = await fetchBranchHeadSha(owner, repo, MAIN_BRANCH, token);
  } catch {
    // 読めなくても比較自体は続ける（ブランチ名での比較に倒す）
  }
  return compareBranches(owner, repo, mainSha || MAIN_BRANCH, head, token);
}

/** 「公開済み・残作業」の理由をIssueへ記録する（#6257）。値が変わる行だけ書く */
async function recordReleaseLeftover(
  repositoryFullName: string,
  issueNumber: number,
  value: ReleaseLeftover | null,
): Promise<void> {
  await db.issue.updateMany({
    where: {
      repository: { fullName: repositoryFullName },
      number: issueNumber,
      ...(value === null
        ? { releaseLeftover: { not: null } }
        : { OR: [{ releaseLeftover: null }, { releaseLeftover: { not: value } }] }),
    },
    data: { releaseLeftover: value },
  });
}

/**
 * closeされた・本番反映待ちより前の進捗へ戻ったIssueから記録を消す（#6257）。追加対応の変更が
 * developへ入った直後に、前の記録で「公開済み」と出さないため。DBだけで済む。
 */
async function clearOutdatedReleaseLeftover(): Promise<void> {
  await db.issue.updateMany({
    where: {
      releaseLeftover: { not: null },
      OR: [
        { state: "CLOSED" },
        { projectStatus: null },
        { projectStatus: { notIn: projectStatusNames(MERGED_OPEN_TARGET_STATUSES) } },
      ],
    },
    data: { releaseLeftover: null },
  });
}

/** 生きているローカルセッションが担当しているIssueの`<repo>#<番号>`（#2715） */
async function fetchLiveSessionKeys(): Promise<ReadonlySet<string>> {
  const sessions = await db.dispatchSession.findMany({
    where: { state: "ALIVE" },
    select: { repositoryFullName: true, issueNumber: true },
  });
  return new Set(
    sessions.map((session) => `${session.repositoryFullName}#${session.issueNumber}`),
  );
}

/**
 * 本番（`main`）へ出たのにopenのまま残っているIssueをcloseする（#2715）。
 *
 * `sweepClosedIssue`と対になる経路。あちらは「closeはされたが`done`が報告されなかった」もの、
 * こちらは「本番へ出たのにcloseされなかった」もの——`main-pr-merged`が対象を1件も特定
 * できずに成功して終わると、後者だけが残る（#2689のパターン3。v4.73.0のPR #2713で再発）。
 *
 * **`done`の報告を`gh issue close`相当より先に行う（順序が意味を持つ）。** issue-deckは
 * Issueのcloseを受け取ると、Statusが`Planning`・`Implementation`・`Develop PR`のときに限り
 * 終端`Closed`へ送る（#1856。`closeStrandedProgress`）。先にcloseすると、盤面の同期が
 * 遅れている状況で`Done`ではなく`Closed`（対応終了）へ落ちうる。`reusable-issue-labels.yml`の
 * `main-direct-merged`が`done`報告を先に置いているのと同じ理由。
 *
 * **closeすると決めてからreopenを確かめる。** 追加対応のために人が開け直したIssueを閉じ直さない
 * ための歯止めで、GitHubへの問い合わせを見送るだけの巡回で増やさないため直前に1回だけ引く
 * （`notify_stranded`が`hasStrandedNotice`を書く直前に確かめるのと同じ形）。
 */
async function sweepMergedOpenIssue(params: {
  repositoryFullName: string;
  ownerLogin: string;
  name: string;
  issueNumber: number;
  token: string;
  status: MergedOpenStatus;
  /** 生きているローカルセッションの`<repo>#<番号>` */
  liveSessions: ReadonlySet<string>;
  countSkip: (reason: keyof ProgressSweepResult["skipped"]) => void;
}): Promise<ProgressSweepAction | null> {
  const { repositoryFullName, ownerLogin, name, issueNumber, token, status, countSkip } = params;

  // `Done`は「本番反映済み」の定義そのものなので、確かめるための問い合わせを一切行わない。
  let mergedPullRequest: MergedOpenFacts["mergedPullRequest"] = null;
  let compareWithMain: MergedOpenFacts["compareWithMain"] = null;
  let importedCandidateInMain = false;
  let contentInMain: ContentInMain | undefined;
  let prNumber: number | null = null;
  if (status !== "done") {
    const branch = `issue-${issueNumber}`;
    const closed = await fetchPullRequestsForHead(
      ownerLogin,
      name,
      BASE_BRANCH,
      branch,
      "closed",
      token,
    );
    const merged = closed
      .filter((pullRequest) => pullRequest.merged_at !== null)
      .sort((a, b) => Date.parse(a.merged_at ?? "") - Date.parse(b.merged_at ?? ""))
      .at(-1);
    mergedPullRequest = merged
      ? { url: merged.html_url, headSha: merged.head.sha, body: merged.body }
      : null;
    prNumber = merged?.number ?? null;
    // 途中PRは閉じないが、本番へ出たかは「公開済み・残作業」の区別に要るので同じ経路で確かめる（#6257）
    compareWithMain = mergedPullRequest
      ? await compareAgainstMain(ownerLogin, name, mergedPullRequest.headSha, token)
      : null;
    if (merged && compareWithMain && compareWithMain.aheadBy !== 0) {
      importedCandidateInMain = await isImportedIntoCandidateInMain({
        repositoryFullName,
        ownerLogin,
        name,
        prNumber: merged.number,
        token,
      });
      if (!importedCandidateInMain) {
        contentInMain = await checkContentInMain({
          repositoryFullName,
          ownerLogin,
          name,
          issueNumber,
          prNumber: merged.number,
          prHeadSha: merged.head.sha,
          token,
          // 途中PRは通知しない代わりに、前回の「一部だけ一致」を保つためそのまま受け取る
          keepCachedResult: parsePullRequestRole(merged.body) === "interim",
        });
      }
    }
  }

  const candidateImportRecorded =
    contentInMain === "partial" && prNumber !== null
      ? await hasCandidateImportRecord(repositoryFullName, prNumber)
      : undefined;

  const decision = decideMergedOpenIssue({
    status,
    mergedPullRequest,
    compareWithMain,
    importedCandidateInMain,
    contentInMain,
    candidateImportRecorded,
  });
  if (decision.action === "skip") {
    const leftover = releaseLeftoverForSkip(decision.reason, contentInMain);
    if (leftover !== undefined) {
      await recordReleaseLeftover(repositoryFullName, issueNumber, leftover);
    }
    countSkip(decision.reason);
    return null;
  }
  // 進捗が`Done`のままopenなIssueから追加対応を始めることがある。走っているセッションの
  // 担当Issueを巡回が閉じると、画面のセッション表示と噛み合わなくなるので触らない。
  // 上の記録は画面の振り分けだけなので、セッションがあっても行う（#6257）。
  const sessionAlive = params.liveSessions.has(`${repositoryFullName}#${issueNumber}`);
  if (decision.action === "notify_partial") {
    if (sessionAlive) {
      countSkip("open_session_alive");
      return null;
    }
    return notifyPartialInMain({
      repositoryFullName,
      ownerLogin,
      name,
      issueNumber,
      token,
      pullRequestUrl: decision.pullRequestUrl,
      pullRequestHeadSha: decision.pullRequestHeadSha,
      countSkip,
    });
  }

  const reopened = await hasReopenedEvent(ownerLogin, name, issueNumber, token);
  // 確かめられなかったものは閉じない（次の巡回で引き直す）。
  if (reopened === null) {
    countSkip("open_reopen_unknown");
    return null;
  }
  if (reopened) {
    await recordReleaseLeftover(repositoryFullName, issueNumber, "reopened");
    countSkip("open_reopened");
    return null;
  }
  if (sessionAlive) {
    countSkip("open_session_alive");
    return null;
  }

  if (decision.reportDone) {
    const reported = await reportProgressStatus({
      repositoryFullName,
      issueNumber,
      status: "done",
      onlyFrom: MERGED_OPEN_ADVANCE_FROM,
    });
    if (!reported.applied) {
      console.warn(
        `[progress-sweep] ${repositoryFullName}#${issueNumber}の進捗をdoneへ進められませんでした（${reported.reason}）`,
      );
      countSkip("action_failed");
      return null;
    }
  }

  // developへのマージ時に外しそこねた確認待ちが残っていれば、ここでもついでに外す
  // （`sweepIssue`の「進める」経路と同じ扱い）。
  await clearCheckUser(ownerLogin, name, issueNumber, token);

  try {
    await updateIssue(ownerLogin, name, issueNumber, token, {
      state: "closed",
      state_reason: "completed",
    });
  } catch (error) {
    // closeできなければ「closeしました」と書けない。進捗の報告はそのままでよく、
    // 次の巡回では`done`側の経路として拾い直される。
    console.error(`[progress-sweep] ${repositoryFullName}#${issueNumber}のclose:`, error);
    countSkip("action_failed");
    return null;
  }

  await createComment(ownerLogin, name, issueNumber, token, {
    body: buildMergedOpenClosedComment({
      pullRequestUrl: decision.pullRequestUrl,
      reportedDone: decision.reportDone,
    }),
  });

  if (contentInMain === "all" && !importedCandidateInMain) {
    console.warn(
      `[progress-sweep] ${repositoryFullName}#${issueNumber}を中身の一致で回収しました（原因側の取りこぼしの可能性）`,
    );
    return { repositoryFullName, issueNumber, kind: "content_in_main_recovered" };
  }
  return { repositoryFullName, issueNumber, kind: "open_closed" };
}

/**
 * 判定済みの結果を覚える（#5141）。キーは`<repo>#<番号>`、値は`<mainの先端>:<PRの先端>`と結果。
 * `main`もPRの先端も変わらなければ結果は変わらないので、次の巡回ではGitHubへ問い合わせない。
 * プロセス内にしか持たない（再起動で忘れても1回余分に引くだけ）。
 */
const contentCheckCache = new Map<string, { stamp: string; result: ContentInMain }>();

/** テスト用 */
export function resetContentCheckCacheForTest(): void {
  contentCheckCache.clear();
}

/**
 * PRの変更が別コミットとして`main`に入っているかを確かめる（#5141）。
 *
 * リリース候補の修正PRは候補ブランチへ別コミットとして当てられ、developのheadが`main`の
 * 祖先にならない。呼ぶのは`compare/main...head`が`aheadBy !== 0`で候補経由でもなかった
 * Issueだけ（developにしか無いIssueが主）。`main`の先端とPRの先端が前回と同じなら
 * 問い合わせずに`none`を返す。確かめられなかったものは`unknown`（キャッシュしない）。
 */
async function checkContentInMain(params: {
  repositoryFullName: string;
  ownerLogin: string;
  name: string;
  issueNumber: number;
  prNumber: number;
  prHeadSha: string;
  token: string;
  /** 同じ組み合わせを確かめ済みのとき、通知を繰り返さないための`none`ではなく前回の結果を返す */
  keepCachedResult?: boolean;
}): Promise<ContentInMain> {
  const { ownerLogin, name, token } = params;
  const key = `${params.repositoryFullName}#${params.issueNumber}`;
  try {
    const mainSha = await fetchBranchHeadSha(ownerLogin, name, MAIN_BRANCH, token);
    if (!mainSha) return "unknown";
    const stamp = `${mainSha}:${params.prHeadSha}`;
    const cached = contentCheckCache.get(key);
    if (cached?.stamp === stamp) return params.keepCachedResult ? cached.result : "none";

    const files = await fetchPullRequestFiles(ownerLogin, name, params.prNumber, token);
    // 1ページに収まらないPRは全ファイルを見られないので判定しない
    if (files.length >= PULL_REQUEST_FILES_PER_PAGE) return "unknown";
    const paths = contentLookupPaths(files);
    const headBlobs = await fetchBlobShasAtRef(ownerLogin, name, params.prHeadSha, paths, token);
    const mainBlobs = await fetchBlobShasAtRef(ownerLogin, name, MAIN_BRANCH, paths, token);
    const result = decideContentInMain(files, headBlobs, mainBlobs);
    if (result === "none" || result === "partial") contentCheckCache.set(key, { stamp, result });
    return result;
  } catch (error) {
    console.warn(`[progress-sweep] ${key}の中身の一致確認:`, error);
    return "unknown";
  }
}

/** 変更の一部だけが`main`にあるIssueを、進めずに`00.check-user`＋`01.check-blocked`で人へ渡す（#5141） */
async function notifyPartialInMain(params: {
  repositoryFullName: string;
  ownerLogin: string;
  name: string;
  issueNumber: number;
  token: string;
  pullRequestUrl: string;
  pullRequestHeadSha: string;
  countSkip: (reason: keyof ProgressSweepResult["skipped"]) => void;
}): Promise<ProgressSweepAction | null> {
  const { ownerLogin, name, issueNumber, token } = params;
  // 書くと決めてから既存コメントを読む（冪等のため）
  const bodies = (await fetchCommentsForIssue(ownerLogin, name, issueNumber, token)).map(
    (comment) => comment.body ?? "",
  );
  if (hasPartialInMainNotice(bodies, issueNumber, params.pullRequestHeadSha)) {
    params.countSkip("already_notified");
    return null;
  }
  await addCheckUserWithReason(ownerLogin, name, issueNumber, token, "blocked");
  await createComment(ownerLogin, name, issueNumber, token, {
    body: buildPartialInMainComment({
      issueNumber,
      pullRequestUrl: params.pullRequestUrl,
      pullRequestHeadSha: params.pullRequestHeadSha,
    }),
  });
  return {
    repositoryFullName: params.repositoryFullName,
    issueNumber,
    kind: "partial_in_main_notified",
  };
}

/**
 * `00.check-user`と理由ラベル（`01.check-*`。旧名`00.qa-answered`を含む）を外す。
 *
 * ローカルセッション用の`removeCheckUserWithReason`と違い、**誰が付けたかを問わずに外す。**
 * developへマージされた時点で、計画の承認もマージの確認も待つ相手がいなくなるため
 * （`develop-merge-sweep`ジョブが`gh issue edit --remove-label`を並べていたのと同じ扱い）。
 *
 * 戻り値は「実際に`00.check-user`が付いていて外したか」。DBの同期が遅れて対象に挙がった
 * だけのIssueを、巡回の成果として数えないために見る（#2335）。
 */
async function clearCheckUser(
  owner: string,
  repo: string,
  issueNumber: number,
  token: string,
): Promise<boolean> {
  const remaining = await removeIssueLabel(owner, repo, issueNumber, token, CHECK_USER_LABEL);
  // 404（もともと付いていない）なら理由ラベルも付いていない
  if (remaining === null) return false;
  for (const name of remaining.filter(isCheckUserReasonLabel)) {
    await removeIssueLabel(owner, repo, issueNumber, token, name);
  }
  return true;
}

/**
 * developへのマージ時に外しそこねた`00.check-user`を外す（#2335）。
 *
 * 外す役はPRのマージを受け取る`reusable-issue-labels.yml`の`develop-pr-merged`だけで、
 * そこの`gh issue edit`には再試行が無い。guchi-apps/signaly#200ではGitHubの
 * `502 Bad Gateway`に当たり、次のmainリリースまでの18分間、盤面の「確認待ち」に
 * 押せない札が残った。ワークフロー側にも再試行を足したが、恒久的な失敗と、参照タグが
 * 古いままのリポジトリは拾えないので、こちらを最後の受け皿にする。
 * 外してよいかの判定は`decideStaleCheckUser`。
 *
 * **探し先はissue-deckのDB**（`sweepManualStepLabels`と同じ）。対象を
 * **`Develop`・`Release`にいるopenなIssue**へ絞るのがGitHub APIを消費しないための要で、
 * ここには「進捗はマージ後まで進んだのに確認待ちが残っている」ものしか入らない。
 * 進捗の報告も一緒に落ちて`Develop PR`・`Implementation`に留まった場合は、上の
 * `sweepIssue`が`Develop`へ進めるときに`clearCheckUser`を呼ぶので、そちらで拾える。
 *
 * **進捗（Status）は動かさない。** 進めるのは`sweepIssue`の役目で、こちらは進み終えた
 * Issueに取り残されたラベルだけを相手にする。
 */
async function sweepStaleCheckUser(params: {
  tokenFor: (installationId: number, cacheKey: string) => Promise<string>;
  countSkip: (reason: keyof ProgressSweepResult["skipped"]) => void;
}): Promise<ProgressSweepAction[]> {
  const targets = await db.issue.findMany({
    where: {
      state: "OPEN",
      repository: { archived: false },
      labels: { some: { name: CHECK_USER_LABEL } },
      // 付与の時刻が分からないものは`decideStaleCheckUser`が見送るので、ここで落としておく。
      checkUserLabeledAt: { not: null },
      projectStatus: { in: STALE_CHECK_USER_STATUSES },
    },
    select: {
      number: true,
      checkUserLabeledAt: true,
      repository: {
        select: {
          ownerLogin: true,
          name: true,
          fullName: true,
          installation: { select: { id: true, installationId: true } },
        },
      },
    },
    orderBy: { number: "asc" },
  });
  if (targets.length === 0) return [];

  const actions: ProgressSweepAction[] = [];
  for (const target of targets) {
    const repository = target.repository;
    try {
      const token = await params.tokenFor(
        repository.installation.installationId,
        repository.installation.id,
      );
      // baseは絞らない。`develop`を持たないリポジトリでは`issue-<番号>`→`main`が唯一のPRで、
      // そちらにも`01.check-merge`が付く（`main-pr-in-progress`ジョブ）。
      const pullRequests = await fetchPullRequestsForHead(
        repository.ownerLogin,
        repository.name,
        null,
        `issue-${target.number}`,
        "all",
        token,
      );
      const decision = decideStaleCheckUser({
        pullRequests: pullRequests.map((pullRequest) => ({
          state: pullRequest.state,
          mergedAt: pullRequest.merged_at,
        })),
        checkUserLabeledAt: target.checkUserLabeledAt,
      });
      if (decision.action === "skip") {
        params.countSkip(decision.reason);
        continue;
      }
      const cleared = await clearCheckUser(
        repository.ownerLogin,
        repository.name,
        target.number,
        token,
      );
      // DBの同期が遅れて対象に挙がっただけなら、巡回の成果として数えない。
      if (!cleared) continue;
      actions.push({
        repositoryFullName: repository.fullName,
        issueNumber: target.number,
        kind: "check_user_cleared",
      });
    } catch (error) {
      // 1件の失敗で残りを止めない（次の巡回で拾い直せる）。
      console.error(
        `[progress-sweep] ${repository.fullName}#${target.number} の ${CHECK_USER_LABEL} 除去:`,
        error,
      );
      params.countSkip("action_failed");
    }
  }

  return actions;
}

/**
 * タイトルが`[手作業]`で始まるのに`71.manual-step`が付いていないopenなIssueへ、ラベルを付け直す。
 *
 * `manual-step-label`ジョブのschedule分（#2010の埋め直し）にあたる。**イベントだけでは
 * 取りこぼす**——callerの`on: issues: types:`に`opened`が無い時期に起票されたIssueは
 * 後からイベントが再発火せず、永久に埋まらない。
 *
 * **探し先はissue-deckのDB。** GitHubの検索APIを引かずに済み、対象が無い平常時は
 * GitHubへのリクエストが1回も出ない。DBはWebhookと再同期で追随しており、ワークフローの
 * 有無とは無関係に埋まる。
 */
async function sweepManualStepLabels(params: {
  tokenFor: (installationId: number, cacheKey: string) => Promise<string>;
  countSkip: (reason: keyof ProgressSweepResult["skipped"]) => void;
}): Promise<ProgressSweepAction[]> {
  const targets = await db.issue.findMany({
    where: {
      state: "OPEN",
      title: { startsWith: "[手作業]" },
      labels: { none: { name: MANUAL_STEP_LABEL } },
      repository: { archived: false },
    },
    select: {
      number: true,
      title: true,
      repository: {
        select: {
          ownerLogin: true,
          name: true,
          fullName: true,
          installation: { select: { id: true, installationId: true } },
        },
      },
    },
    orderBy: { number: "asc" },
  });
  if (targets.length === 0) return [];

  const actions: ProgressSweepAction[] = [];
  // ラベル定義の有無はリポジトリごとに1回だけ確かめる。付与エンドポイントは存在しない
  // ラベル名をその場で作ってしまうため、配布前のリポジトリへ色も説明も無いラベルを生やさない。
  const definedLabels = new Map<string, Set<string> | null>();

  for (const target of targets) {
    const repository = target.repository;
    try {
      const token = await params.tokenFor(
        repository.installation.installationId,
        repository.installation.id,
      );
      let defined = definedLabels.get(repository.fullName);
      if (defined === undefined) {
        defined = await fetchRepositoryLabelNames(repository.ownerLogin, repository.name, token);
        definedLabels.set(repository.fullName, defined);
      }
      if (!defined?.has(MANUAL_STEP_LABEL)) continue;

      await addIssueLabels(repository.ownerLogin, repository.name, target.number, token, [
        MANUAL_STEP_LABEL,
      ]);
      actions.push({
        repositoryFullName: repository.fullName,
        issueNumber: target.number,
        kind: "manual_step_labeled",
      });
    } catch (error) {
      // 1件の失敗で残りを止めない（次の巡回で拾い直せる）。
      console.error(
        `[progress-sweep] ${repository.fullName}#${target.number} への ${MANUAL_STEP_LABEL} 付与:`,
        error,
      );
      params.countSkip("action_failed");
    }
  }

  return actions;
}
