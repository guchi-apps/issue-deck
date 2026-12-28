import { githubGraphql } from "@/lib/github/graphql";
import type { ReviewRunProgress, ReviewStopped } from "@/lib/github/review-verdict-freshness";
import {
  IOS_PRECHECK_COMMIT_FIELDS,
  IOS_PRECHECK_COMMIT_WINDOW,
  IOS_PRECHECK_CONTEXT,
  toIosPrecheckSummary,
  type IosPrecheckCommitNode,
  type IosPrecheckSummary,
} from "@/lib/github/ios-precheck";
import { extractRunIdFromDetailsUrl } from "@/lib/workflow-run-progress";

/**
 * コミットの「GitHubがPRのChecksとして数えるチェック」を取得する（#1578）。
 *
 * **RESTの`/commits/{sha}/check-runs`を使ってはいけない。** あれはそのSHAに紐づくチェックを
 * 分け隔てなく返すため、`issues`・`issue_comment`・`workflow_dispatch`・`workflow_run`・
 * `schedule`で起動したワークフローのジョブまで混ざる。issue-deckの`develop`は無人実行の
 * ワークフローが常時走っているため、リリースPR（headが`develop`そのもの）のheadコミットには
 * 実測で**58件のワークフロー実行・218件のcheck-run**がぶら下がっており、そのうちGitHubが
 * PRのChecksとして数えるのは`pull_request`・`push`で起動した**5件のワークフロー実行・27件**
 * だけだった。残りをそのまま集約すると、無関係な自動化のキャンセル1件で「CI失敗」、実行中1件で
 * 「CI実行中」になり、GitHubの画面では成功・マージ可能なのにissue-deckだけが失敗を出す。
 *
 * GraphQLの`Commit.statusCheckRollup`は**GitHubの画面が出しているものそのもの**で、この
 * 選別を自前で再現しなくてよい（起動イベントで絞る自作フィルタは、GitHub Actions以外の
 * チェック——外部CIのcommit status——を落としてしまう）。
 */

/** チェック1件。RESTのcheck-runと同じ語彙（小文字）へ正規化したもの */
export type RollupCheck = { status: string; conclusion: string | null };

/**
 * CIの内訳に並べるチェック1件（#2777）。
 *
 * **`RollupCheck`（状態の集約用）とは別に持つ。** あちらは「CIが通ったか」を決めるための
 * 最小限で、名前も時刻も捨てている。こちらは画面に並べるためのもので、
 * **CIバッジ（`CiStateBadge`）が数えているのと同じ母集団**をそのまま運ぶ。
 *
 * **run 1本のジョブで代用しない。** mainへのリリースPRでは`ci.yml`のほかに
 * `version-tag-check.yml`のジョブも集約に入る（`NON_CI_WORKFLOW_FILES`が外すのは運用自動化
 * だけ）ため、1本のrunだけを開くと、バッジは「CI失敗」なのに内訳は全部成功、という
 * 食い違いを作れる。
 */
export type RollupCiCheck = {
  /** ジョブ名（`review / claude-review`の右側だけ。`jobNameOf`と同じ切り出し） */
  name: string;
  /** queued | in_progress | completed など（小文字） */
  status: string;
  /** success | failure | skipped など（小文字）。未完了ならnull */
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** 実行ログのURL。取れなければnull */
  htmlUrl: string | null;
  /** そのチェックが属するrunのid。`htmlUrl`から読めなければnull */
  runId: number | null;
  /** ワークフロー名（`CI`など）。内訳をワークフロー別に分けるために使う（#6537） */
  workflowName?: string | null;
};

/**
 * CI状態の集約から外すワークフローのファイル名（#1799）。
 *
 * **これらはCIではなく、issue-deck自身が各リポジトリへ配っている運用自動化**（ラベル付け・
 * 自動レビュー・自動マージ・自動修復・リリース起動）で、callerのファイル名は配布先でも同じ。
 * PRのheadコミットにはこれらのcheck-runもぶら下がるため、素直に集約すると「CI」を名乗る
 * バッジが運用自動化の進行状況になってしまう。
 *
 * とくに`claude-review-develop.yml`は**レビューして通ったらマージする**ワークフローで、
 * `wait-for-ci`・`risk-check` → `claude-review` → `auto-merge`のいずれかがPRが開いている間
 * ずっと実行中になる（#1799の当時はCIの完了を待ってからレビューする直列構成だった。#2066で
 * レビューはCIと並行になったが、`auto-merge`が終わるまでcheck-runが残る点は変わらない）。
 * つまり集約に含めている限り、自動マージされるPRは
 * 一度も「CI通過」を表示できない——CIが終わった後に更新ボタンを押しても「CI実行中」のままで、
 * ボタンが効いていないように見えていた（#1799。マージボタンが押せない事例は
 * [docs/multi-agent/labels.md](../../../docs/multi-agent/labels.md)にも記録がある）。
 *
 * 外すのはここに挙げたものだけで、`ci.yml`・`deploy.yml`・`version-tag-check.yml`などの
 * 検査系と、リポジトリ固有のワークフロー・外部CIのcommit statusはそのまま数える
 * （**知らないものは数える**側に倒し、CIを見落とさないようにする）。
 */
const NON_CI_WORKFLOW_FILES = new Set([
  "claude-issue-dispatch.yml",
  "claude-review-develop.yml",
  "claude-conflict-resolve.yml",
  "claude-ci-fix.yml",
  "claude-review-fix.yml",
  "claude-pr-repair.yml",
  "issue-labels.yml",
  "release-develop-to-main.yml",
  "release-flow-version.yml",
  "shared-knowledge-propose.yml",
  "propagate-workflow-tag.yml",
  "sync-secrets.yml",
]);

/**
 * 自動マージ可否の判定（`claude-review-develop.yml`）の進み具合（#1968）。
 *
 * - `pending` … 判定のcheck-runがまだ完了していない（＝マージしてよいかがまだ決まっていない）
 * - `settled` … 判定のcheck-runが揃って完了している（結論は対応Issueの`00.check-user`側にある）
 * - `unknown` … 判定のcheck-runが1件も無い。ワークフローが配られていないリポジトリ、
 *   起動前、あるいはチェックが多すぎて1件ずつ見られなかった場合
 */
export type MergeJudgementState = "pending" | "settled" | "unknown";

/**
 * 判定のどの段階で止まっているか（#2059）。`state`が`pending`のときだけ意味を持つ。
 *
 * `claude-review-develop.yml`のジョブは`identify-issue` →
 * {`wait-for-ci` ‖ `risk-check` → `claude-review`} → `auto-merge`で、**CIの完了を待つのは
 * 実際にマージを有効化する`auto-merge`だけ**（#2066。それまでは直列で、CI完了後にレビューが
 * 始まっていた）。並行にしてもレビューがCIより長いことが多く、実測（PR #2056）でCI完了が
 * 06:42:11・`claude-review`完了が06:45:03だったように、**画面に「CI通過」が出てからも判定だけが
 * 動いている窓は残る**。この窓で何を待っているかを画面に出すためにジョブ名を取り出す。
 */
export type MergeJudgementStep =
  | "wait-for-ci"
  | "risk-check"
  | "claude-review"
  | "auto-merge"
  /**
   * 残っている未完了のcheck-runが、GitHubから**矛盾した状態**で返ってきたものだけのとき（#4049）。
   * `status`は未完了なのに`conclusion`や`completedAt`が入っている、など。終了を確定できないため
   * 判定中は維持するが、「何かが動いている」とは名乗らせない（`checkRunPhaseOf`）。
   */
  | "state-mismatch";

/**
 * Claude（AI）によるレビューが終わったか（#2150）。`claude-review`ジョブのcheck-runだけを見る。
 *
 * - `pending` … まだ完了していない（実行中・後続待ち）
 * - `passed` … レビューを実行し終えた
 * - `skipped` … 差分が小さくリスクのあるパスも含まれず、そもそも実行されなかった
 *   （`risk-check`の`needs-review`が`false`。GitHubは`if`で飛ばしたジョブも
 *   `conclusion: skipped`のcheck-runとして出す）
 * - `failed` … レビュー自体が落ちた・打ち切られた（`claude-review-fallback`が
 *   `00.check-user`を付けにいく）
 * - `none` … check-runが1件も無い。ワークフローが配られていないリポジトリ、起動前、
 *   リリースPR、チェックが多すぎて1件ずつ見られなかった場合
 */
export type AiReviewState = "pending" | "passed" | "skipped" | "failed" | "none";

/** Claudeのレビューの状態と、その実行ログURL（#2150） */
export type AiReview = {
  state: AiReviewState;
  /** そのジョブの実行ログURL。取得できなければnull */
  runUrl: string | null;
};

/** レビューのcheck-runを1件も見られなかったときの値。画面には何も出さない */
export const AI_REVIEW_NONE: AiReview = { state: "none", runUrl: null };

/** 自動マージ可否の判定（`claude-review-develop.yml`）の進み具合（#1968・#2059） */
export type MergeJudgement = {
  state: MergeJudgementState;
  /** 進行中のジョブ。`pending`以外・ジョブ名が想定外のときはnull（#2059） */
  step: MergeJudgementStep | null;
  /** 進行中のジョブの実行ログURL。`pending`以外・取得できなければnull（#2059） */
  runUrl: string | null;
  /**
   * Claudeのレビューが終わったか（#2150）。**判定全体（`state`）とは別の軸。**
   *
   * 判定は`identify-issue` → {`wait-for-ci` ‖ `risk-check` → `claude-review`} → `auto-merge`と
   * 進み、`state`が`settled`になるのは`auto-merge`まで終わってから。「レビューは終わったが
   * まだマージの判定が動いている」窓（実測で数分）を`state`だけでは表せないため、
   * レビューのcheck-runだけをここへ取り出す。**同じ1回のGraphQLの応答から読むので、
   * これを持つことでGitHub APIの消費は増えない。**
   */
  aiReview: AiReview;
  /**
   * レビュー系ジョブの進み具合（#5210）。`aiReview`は`claude-review`の結果の軸で、待ち行列と実行中を
   * 区別しない。古い判定が出ているときに「待てば更新されるのか」を出すために持つ。
   * 判定ワークフローのcheck-runが1件も無ければ省略
   */
  reviewProgress?: ReviewRunProgress;
  /**
   * レビューが実行されないまま止まった原因のジョブ（#5212）。省略は「止まっていない」。
   * 差分が小さくて省略された（設計どおりの）PRには付かない
   */
  reviewStopped?: ReviewStopped;
  /**
   * 失敗で終わった判定ジョブの名前（`review-provider`・`auto-merge`など。#4952）。同じジョブが複数回
   * 走ったときは最後の結果で決める。マージ待ちの「自動マージされません」の理由に使う。省略は「無し」
   */
  failedJobs?: string[];
  /**
   * 最後に完了した`auto-merge`ジョブ（#5080）。PR詳細の「止まった原因」が、直近の判定の時刻と
   * ログへのリンクを出すために使う。同じ1回のGraphQLの応答から読む。完了したものが無ければ省略
   */
  autoMergeRun?: { url: string | null; completedAt: string | null };
};

/** 判定のcheck-runを1件も見られなかったときの値。従来どおり画面からマージできる側へ倒す */
export const MERGE_JUDGEMENT_UNKNOWN: MergeJudgement = {
  state: "unknown",
  step: null,
  runUrl: null,
  aiReview: AI_REVIEW_NONE,
};

/**
 * 自動マージ可否を判定するワークフローのファイル名（#1968）。callerのファイル名は配布先でも同じ。
 *
 * このワークフローのcheck-runは`NON_CI_WORKFLOW_FILES`でCI状態の集約から外れている（#1799）。
 * 外したこと自体は正しい（外さないと自動マージされるPRが一度も「CI通過」を表示できない）が、
 * その結果**判定が走っている最中でもCI状態が`success`になり、画面のマージボタンが警告も
 * 確認ダイアログも無しに1クリックでマージできる状態になっていた**。実際にPR #1959が判定の
 * 6分前にマージされている。CI状態とは別の軸としてここで進み具合を取り出し、判定中は
 * 画面からマージできないようにする（`isMergeJudgementPending`）。
 */
const MERGE_JUDGEMENT_WORKFLOW_FILE = "claude-review-develop.yml";

/**
 * 判定ワークフローのジョブ名 → 画面へ出す段階（#2059）。
 *
 * check-runの名前は`review / claude-review`のように「callerのジョブID / 呼び出し先のジョブ名」
 * になるため、最後の`/`より後ろだけを見る（callerのジョブIDは配布先で変わりうる）。
 * 失敗時の肩代わりジョブ（`*-fallback`）は本体と同じ段階として扱う——待っている人から見れば
 * 「レビュー中」「自動マージの判定中」であることに変わりがない。
 */
const JUDGEMENT_STEP_BY_JOB: Record<string, MergeJudgementStep> = {
  "wait-for-ci": "wait-for-ci",
  "risk-check": "risk-check",
  "claude-review": "claude-review",
  "claude-review-fallback": "claude-review",
  "auto-merge": "auto-merge",
  "auto-merge-fallback": "auto-merge",
  // レビューに使うプロバイダーを決める補助ジョブ（#4049）。レビューの前段なので判定の段階として扱う。
  "review-provider": "risk-check",
  "codex-review": "claude-review",
  "codex-review-fallback": "claude-review",
};

/**
 * Claudeがレビューするジョブの名前（#2150）。**肩代わりジョブ（`claude-review-fallback`）は
 * 含めない。** あれはレビューが落ちたときに`00.check-user`を付けるためのもので、レビューを
 * やり直すわけではないため、「レビューが終わったか」の材料にはならない。
 */
const AI_REVIEW_JOB = "claude-review";

/** 実際にレビューを行うジョブ（#5210）。`review-provider`はその前段 */
const REVIEW_EXECUTOR_JOBS: ReadonlySet<string> = new Set([AI_REVIEW_JOB, "codex-review"]);
const REVIEW_PROGRESS_JOBS: ReadonlySet<string> = new Set([...REVIEW_EXECUTOR_JOBS, "review-provider"]);

/**
 * 未完了のジョブが複数あるときに、先に来る方を「いま待っているもの」として名乗らせる順（#2059）。
 *
 * **ジョブの実行順ではなく、待っている人にとっての知りたさの順で並べる**（#2066）。
 * `wait-for-ci`は`risk-check`・`claude-review`と並行して走るため、実行順（`wait-for-ci`が先）で
 * 選ぶと、Claudeがレビューしている最中でもピルが「CIの完了待ち」になる。CIの進み具合は隣の
 * CI状態のピルが既に出しているので、ここでは判定側で動いているものを優先して出す。
 * `wait-for-ci`だけが残っている＝レビューは終わってCIの完了だけを待っている状態で、
 * そのときに初めて「CIの完了待ち」を名乗る。
 */
const JUDGEMENT_STEP_ORDER: MergeJudgementStep[] = [
  "risk-check",
  "claude-review",
  "wait-for-ci",
  "auto-merge",
];

export type CheckRollup = {
  /**
   * GitHub自身の集約結果（小文字。`success` / `pending` / `failure` / `error` / `expected`）。
   * チェックが1件も無ければnull。
   */
  state: string | null;
  /**
   * チェック1件ずつ。`CONTEXTS_PAGE_SIZE`を超える場合だけnullで、そのときは`state`だけで判断する
   * （ページングを重ねるより、GitHubの集約値をそのまま使う方が問い合わせ1回で済み、ずれも生まない）。
   */
  checks: RollupCheck[] | null;
  /**
   * 自動マージ可否の判定の進み具合（#1968）。CI状態（`checks`）とは別の軸で、
   * `claude-review-develop.yml`のcheck-runだけを見て決める。
   */
  mergeJudgement: MergeJudgement;
  /**
   * CIの内訳（`GET /api/workflow-runs`）を開くためのrun id（#2777）。読めなければnull。
   *
   * **`detailsUrl`から取り出しているだけで、GitHub APIは増えていない。** CI状態と同じ1回の
   * GraphQLに既に含まれている値で、そこから「どのジョブがどこまで進んだか」へ辿れる。
   * 読めなかったときはnullにし、**内訳を出さない側へ倒す**（従来どおりバッジだけになる）。
   */
  ciRunId: number | null;
  /**
   * CIの内訳に並べるチェック一覧（#2777）。CI状態と同じ母集団で、同じ1回のGraphQLから作る。
   * 1件ずつ見られない（`CONTEXTS_PAGE_SIZE`超え）ときは空。
   */
  ciChecks: RollupCiCheck[];
};

/** 1回のクエリで引くチェックの上限。GraphQLの`first`の上限値でもある */
const CONTEXTS_PAGE_SIZE = 100;

/**
 * `statusCheckRollup`の中身。ref経由・PR経由のどちらのクエリでも同じ形を引く。
 *
 * `checkSuite.workflowRun.workflow.resourcePath`は、そのcheck-runがどのワークフローのものかを
 * 見て運用自動化を集約から外すために取る（#1799。`NON_CI_WORKFLOW_FILES`）。`name`と
 * `detailsUrl`は、判定中に何を待っているのかを画面へ出すために取る（#2059）。いずれも同じ
 * クエリに足すだけなのでGitHub APIの消費は増えない。
 */
const ROLLUP_FIELDS = `
  state
  contexts(first: ${CONTEXTS_PAGE_SIZE}) {
    totalCount
    nodes {
      __typename
      ... on CheckRun {
        name
        detailsUrl
        status
        conclusion
        startedAt
        completedAt
        checkSuite {
          status
          workflowRun {
            workflow {
              name
              resourcePath
            }
          }
        }
      }
      ... on StatusContext {
        context
        state
      }
    }
  }
`;

const QUERY = `
  query($owner: String!, $name: String!, $expression: String!) {
    repository(owner: $owner, name: $name) {
      object(expression: $expression) {
        ... on Commit {
          statusCheckRollup {
            ${ROLLUP_FIELDS}
          }
        }
      }
    }
  }
`;

/**
 * PR1件ぶんに引く中身（#1742）。**CI状態とコンフリクト有無を1回のクエリでまとめて取る**ためにある。
 *
 * `mergeable`はRESTだとPRの単体取得でしか返らないため、PR一覧で出そうとするとPR1件につき
 * 1回APIが増える。GraphQLの`PullRequest`は`mergeable`と（headコミットの）`statusCheckRollup`を
 * 同じ1クエリで返せるので、いま消費しているCI状態の1回に相乗りさせられる。
 *
 * `commits(last: 1)`が返すのはPRのheadコミットで、ref経由で`head.sha`を指定した場合と同じもの。
 */
const PULL_REQUEST_FIELDS = `
  mergeable
  commits(last: 1) {
    nodes {
      commit {
        statusCheckRollup {
          ${ROLLUP_FIELDS}
        }
      }
    }
  }
`;

/**
 * iOS事前検証（#4140）を見るときだけ足すフィールド。PRの直近のコミットそれぞれの
 * `issue-deck/ios-precheck`を1件ずつ引く。headに結果が無いとき「前回どのSHAで何だったか」を
 * 出すため、headだけでなく遡って見る。
 *
 * **PR一覧（10秒間隔の自動更新）では引かない。** 接続のノード数がPR件数×`IOS_PRECHECK_COMMIT_WINDOW`に
 * なり、まとめ取りの消費（#1962）を押し上げるため、Issue詳細の対応PR（多くて数件）だけが使う。
 */
const IOS_PRECHECK_FIELDS = `
  iosPrecheckCommits: commits(last: ${IOS_PRECHECK_COMMIT_WINDOW}) {
    nodes {
      commit {
        ${IOS_PRECHECK_COMMIT_FIELDS}
      }
    }
  }
`;

/**
 * 複数PRを**エイリアス（`p0`・`p1`…）で1本のクエリへ並べる**（#1962）。
 *
 * PR一覧はPR1件につき1回GraphQLを投げており、10秒間隔の自動更新と合わせると消費が
 * 「360巡/時 × draft以外のopen PR数」になっていた。共有ワークフローの参照タグを配ると
 * 14リポジトリ前後へ一斉にPRが出るため、いちばん見たい場面で上限（5,000ポイント/時）に
 * 触れる形になっていた。
 *
 * **エイリアスで並べても消費はほぼ増えない。** GraphQLのコストは`first`/`last`を持つ
 * 接続のノード数から計算され、`repository` → `pullRequest`はどちらも単一ノードのため、
 * 実測（`rateLimit { cost }`）で50PRまで1ポイント・100PRで2ポイントだった。1件ずつ投げると
 * PR件数ぶんのポイントになるのと対照的で、これがまとめる理由そのものになっている。
 */
function buildPullRequestQuery(count: number, includeIosPrecheck = false): string {
  const declarations = Array.from(
    { length: count },
    (_, index) => `$owner${index}: String!, $name${index}: String!, $number${index}: Int!`,
  ).join(", ");
  const selections = Array.from(
    { length: count },
    (_, index) => `  p${index}: repository(owner: $owner${index}, name: $name${index}) {
    pullRequest(number: $number${index}) {
      ${PULL_REQUEST_FIELDS}${includeIosPrecheck ? IOS_PRECHECK_FIELDS : ""}
    }
  }`,
  ).join("\n");
  return `query(${declarations}) {\n${selections}\n}`;
}

export type RollupContextNode = {
  __typename?: string;
  /** CheckRun。`review / claude-review`のように「callerのジョブID / ジョブ名」（#2059） */
  name?: string | null;
  /** CheckRun。そのジョブの実行ログのURL（#2059） */
  detailsUrl?: string | null;
  /** CheckRun。`QUEUED` / `IN_PROGRESS` / `COMPLETED`など */
  status?: string | null;
  /** CheckRun。`SUCCESS` / `FAILURE` / `CANCELLED` / `SKIPPED`など */
  conclusion?: string | null;
  /** CheckRun。開始時刻（ISO8601）。#2777で所要時間を出すために取る */
  startedAt?: string | null;
  /** CheckRun。完了時刻（ISO8601）。未完了ならnull（#2777） */
  completedAt?: string | null;
  /** StatusContext（外部CIのcommit status）。`SUCCESS` / `PENDING` / `FAILURE`など */
  state?: string | null;
  /** StatusContext。commit statusの名前 */
  context?: string | null;
  /** CheckRun。GitHub Actions発なら`/owner/repo/actions/workflows/ci.yml`が入る（#1799） */
  checkSuite?: {
    /** check-runが属するcheck-suiteの`QUEUED` / `IN_PROGRESS` / `COMPLETED`など（#4049） */
    status?: string | null;
    workflowRun?: { workflow?: { name?: string | null; resourcePath?: string | null } | null } | null;
  } | null;
};

/** `statusCheckRollup`のノード。ref経由・PR経由で同じ形を受ける */
type RollupNode = {
  state: string | null;
  contexts: { totalCount: number; nodes: RollupContextNode[] };
};

type RollupResponse = {
  repository: {
    object: {
      statusCheckRollup: RollupNode | null;
    } | null;
  } | null;
};

type PullRequestNode = {
  /** `MERGEABLE` / `CONFLICTING` / `UNKNOWN`（GitHubが判定中） */
  mergeable: string | null;
  commits: { nodes: { commit: { statusCheckRollup: RollupNode | null } | null }[] };
  /** `includeIosPrecheck`のときだけ入る（#4140） */
  iosPrecheckCommits?: { nodes: { commit: IosPrecheckCommitNode | null }[] } | null;
};

/** エイリアス（`p0`・`p1`…）をキーにしたPRごとの応答。読めなかったエイリアスはnullで返る */
type PullRequestRollupResponse = Record<string, { pullRequest: PullRequestNode | null } | null>;

/**
 * commit status（StatusContext）を、check-runと同じ`status`/`conclusion`の形へ寄せる。
 * `PENDING`・`EXPECTED`は完了していない扱いにして、check-runの実行中と同じ経路で判定させる。
 */
function fromStatusContext(state: string): RollupCheck {
  const normalized = state.toLowerCase();
  if (normalized === "pending" || normalized === "expected") {
    return { status: normalized, conclusion: null };
  }
  return {
    status: "completed",
    conclusion: normalized === "success" ? "success" : "failure",
  };
}

/**
 * check-run 1件が終わっているかを、`status`だけでなく**終了の根拠と照らし合わせて**決める（#4049）。
 *
 * - `completed` … `status`が`COMPLETED`。または`status`は未完了でも、`conclusion`が入っていて、
 *   かつ`completedAt`かcheck-suiteの完了のどちらかで終了を裏付けられるもの
 * - `running` … 終了の根拠が何も無い、ふつうの実行中・待機中
 * - `mismatch` … 終了の根拠が一部だけある（`conclusion`だけ・`completedAt`だけ・check-suiteの
 *   完了だけ）。結論を確定できないため終わった扱いにはしないが、実行中とも区別する
 *
 * kurashio#712では、`review-provider`のcheck-runだけが`status: IN_PROGRESS`・`conclusion:
 * SUCCESS`・`completedAt`ありという矛盾した値のまま残り、ワークフローも全ジョブも終わって
 * いるのに画面が「マージ可否を判定中」から抜けなかった。`status`だけを見ていたため。
 *
 * **時間の経過では終わった扱いにしない。** 根拠にするのはGitHubが返した終了の値だけで、
 * 結論（`conclusion`）が無いものは何があっても`completed`にしない。判定中の解除は「確認待ち」を
 * 表示できるようにするだけで、マージの可否は従来どおり対応Issueの`00.check-user`と
 * レビュー結果が決める。check-runはHEADのコミットに付くもので、旧HEADのcheck-runは
 * 集約に入らない。判定は1件ずつ行うため、旧attemptが終わっても今動いている別のcheck-runの
 * 状態は変わらない。
 */
export type CheckRunPhase = "completed" | "running" | "mismatch";

export function checkRunPhaseOf(node: RollupContextNode): CheckRunPhase {
  if ((node.status ?? "").toLowerCase() === "completed") return "completed";
  const hasConclusion = Boolean(node.conclusion);
  const hasCompletedAt = Boolean(node.completedAt);
  const suiteCompleted = (node.checkSuite?.status ?? "").toLowerCase() === "completed";
  if (hasConclusion && (hasCompletedAt || suiteCompleted)) return "completed";
  if (hasConclusion || hasCompletedAt || suiteCompleted) return "mismatch";
  return "running";
}

/**
 * runは終わったのに、始まらないまま取り残されたcheck-runか（#5212）。
 *
 * asset-manager#826では`review-provider`が`status: QUEUED`・結論なし・`completedAt`なしのまま、
 * check-suiteだけが`COMPLETED`で終わった。待っても動かないので、**判定の待ちからは外す**（外さないと
 * 画面のマージボタンが「判定中」のまま永久に押せない）。
 *
 * ジョブ自体を終わった扱いにはしない（結論が無いものは成功にも失敗にもしない。#4049）。`IN_PROGRESS`の
 * ものは動き始めた後の矛盾なので対象にせず、従来どおり判定中のまま取り直す。再実行が始まるとcheck-suiteは
 * 未完了へ戻るので、ここから外れる。
 */
export function isAbandonedCheckRun(node: RollupContextNode): boolean {
  return (
    checkRunPhaseOf(node) === "mismatch" &&
    !node.conclusion &&
    !node.completedAt &&
    (node.status ?? "").toLowerCase() !== "in_progress"
  );
}

/** `checkRunPhaseOf`で終わったと確かめられたものは`completed`、それ以外は元の`status`（小文字） */
function normalizedCheckRunStatus(node: RollupContextNode): string {
  return checkRunPhaseOf(node) === "completed" ? "completed" : (node.status ?? "").toLowerCase();
}

function toRollupCheck(node: RollupContextNode): RollupCheck | null {
  if (node.__typename === "CheckRun") {
    return {
      status: normalizedCheckRunStatus(node),
      conclusion: node.conclusion ? node.conclusion.toLowerCase() : null,
    };
  }
  if (node.__typename === "StatusContext" && node.state) {
    return fromStatusContext(node.state);
  }
  return null;
}

/** `/owner/repo/actions/workflows/ci.yml` → `ci.yml`。Actions発でなければnull */
function workflowFileOf(node: RollupContextNode): string | null {
  const path = node.checkSuite?.workflowRun?.workflow?.resourcePath;
  if (!path) return null;
  return path.slice(path.lastIndexOf("/") + 1);
}

/** CI状態の集約に数えるチェックか（#1799）。ワークフローが分からないものは数える */
/**
 * iOS事前検証（#4138）のcommit statusか。**CI状態の集約には数えない**（#4140）。
 *
 * サブPCから人・エージェントが依頼したときだけ付き、Macへ届かないあいだは理由付きの`pending`の
 * まま残る（成功にも失敗にもしない設計）。CIに数えると、検証待ちのPRが「CI実行中」から抜けず、
 * StatusContextが混ざることでCIの内訳（`toRollupCiChecks`）まで消える。結果は
 * Issue詳細の対応PRに別の行として出す（`lib/github/ios-precheck.ts`）。必須検証にした
 * リポジトリでマージを止めるのはGitHubの必須チェックで、issue-deckのCI状態ではない。
 */
function isIosPrecheckNode(node: RollupContextNode): boolean {
  return node.__typename === "StatusContext" && node.context === IOS_PRECHECK_CONTEXT;
}

function isCiCheck(node: RollupContextNode): boolean {
  const file = workflowFileOf(node);
  return file === null || !NON_CI_WORKFLOW_FILES.has(file);
}

/** check-run名（`review / claude-review`）からジョブ名だけを取り出す（#2059） */
function jobNameOf(node: RollupContextNode): string {
  const name = node.name ?? "";
  return name.slice(name.lastIndexOf("/") + 1).trim();
}

/** そのcheck-runがどの段階のものか。想定外のジョブ名（`identify-issue`など）はnull（#2059） */
function judgementStepOf(node: RollupContextNode): MergeJudgementStep | null {
  return JUDGEMENT_STEP_BY_JOB[jobNameOf(node)] ?? null;
}

/**
 * 未完了のcheck-runから「いま待っているもの」を1件選ぶ（#2059）。
 *
 * `needs`で待っている後続ジョブもcheck-runとしては`queued`で先に並ぶため、単に先頭を取ると
 * 実行中でないジョブを指してしまう。実行中（`in_progress`）があればそれを優先し、無ければ
 * ワークフロー内の進行順（`JUDGEMENT_STEP_ORDER`）がいちばん早いものを選ぶ。
 */
function currentJudgementCheck(pendingChecks: RollupContextNode[]): RollupContextNode | null {
  const running = pendingChecks.filter(
    (node) => checkRunPhaseOf(node) === "running" && (node.status ?? "").toLowerCase() === "in_progress",
  );
  const candidates = running.length > 0 ? running : pendingChecks;
  const orderOf = (node: RollupContextNode) => {
    const step = judgementStepOf(node);
    // 想定外のジョブ名は最後尾へ。既知の段階が動いているならそちらを名乗らせる。
    return step === null ? JUDGEMENT_STEP_ORDER.length : JUDGEMENT_STEP_ORDER.indexOf(step);
  };
  return [...candidates].sort((a, b) => orderOf(a) - orderOf(b))[0] ?? null;
}

/**
 * 自動マージ可否の判定の進み具合を決める（#1968）。
 *
 * **`claude-review-develop.yml`のcheck-runだけを見る。** 1件でも未完了なら`pending`で、
 * 判定が下るまで画面からマージさせない。1件も無ければ`unknown`——ワークフローを配って
 * いないリポジトリまで巻き込んでマージできなくしないため、そこは従来どおり押せる側へ倒す。
 *
 * キャンセル・スキップされたcheck-runは`completed`なので`settled`として扱う。判定が
 * 得られないまま止まった場合に画面を塞ぎ続けるより、押せる側へ戻す方を選んでいる
 * （ワークフロー側も`wait-for-ci`のタイムアウトをfail-openにしており、方針を揃える）。
 *
 * `pending`のときは**どのジョブを待っているか**（`step`）と、その実行ログのURL（`runUrl`）も
 * 返す（#2059）。「CI通過」なのにマージボタンが「判定中」で押せない理由が、画面のどこにも
 * 書かれていなかったため（唯一あった文言はボタンの`title`属性で、スマホでは表示されない）。
 */
function toMergeJudgement(nodes: RollupContextNode[]): MergeJudgement {
  const judgementChecks = nodes.filter(
    (node) => workflowFileOf(node) === MERGE_JUDGEMENT_WORKFLOW_FILE,
  );
  if (judgementChecks.length === 0) return MERGE_JUDGEMENT_UNKNOWN;

  const { progress: reviewProgress, stopped: reviewStopped } = toReviewProgress(judgementChecks);
  // 走れなかった`skipped`を「レビュー省略」（設計どおり）として見せない（#5212）
  const baseAiReview = toAiReview(judgementChecks);
  const aiReview: AiReview = reviewStopped && baseAiReview.state === "skipped" ? { ...baseAiReview, state: "failed" } : baseAiReview;
  // 失敗・完了した`auto-merge`が無ければ省く（省略は「無し」と同じ扱い）
  const failed = failedJudgementJobs(judgementChecks);
  const autoMerge = judgementChecks.findLast(
    (node) => jobNameOf(node) === "auto-merge" && checkRunPhaseOf(node) === "completed",
  );
  const failedJobs = {
    reviewProgress,
    ...(reviewStopped ? { reviewStopped } : {}),
    ...(failed.length > 0 ? { failedJobs: failed } : {}),
    ...(autoMerge
      ? { autoMergeRun: { url: autoMerge.detailsUrl ?? null, completedAt: autoMerge.completedAt ?? null } }
      : {}),
  };
  const pendingChecks = judgementChecks.filter(
    (node) => checkRunPhaseOf(node) !== "completed" && !isAbandonedCheckRun(node),
  );
  if (pendingChecks.length === 0) return { state: "settled", step: null, runUrl: null, aiReview, ...failedJobs };

  // 本当に動いているものが1件でもあれば、そちらを待っているものとして名乗らせる（#4049）。
  // 残りが矛盾した状態のものだけなら、終わったとは言えないが何かが動いているとも言えない。
  const runningChecks = pendingChecks.filter((node) => checkRunPhaseOf(node) === "running");
  if (runningChecks.length === 0) {
    return {
      state: "pending",
      step: "state-mismatch",
      runUrl: pendingChecks[0]?.detailsUrl ?? null,
      aiReview,
      ...failedJobs,
    };
  }

  const current = currentJudgementCheck(runningChecks);
  return {
    state: "pending",
    step: current ? judgementStepOf(current) : null,
    runUrl: current?.detailsUrl ?? null,
    aiReview,
    ...failedJobs,
  };
}

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

/** レビューの前段のジョブ（#5212）。これが止まると`claude-review`等は`skipped`になる */
const REVIEW_PREREQUISITE_JOBS: ReadonlySet<string> = new Set(["risk-check", "review-provider"]);
/** 前段が「実行できなかった」とみなす結論。`cancelled`は手で止めた場合で、やはりレビューは走らない */
const REVIEW_STOPPING_CONCLUSIONS = new Set([...FAILED_CONCLUSIONS, "cancelled"]);

/** 判定ジョブのうち、最後の実行が失敗で終わったものの名前（#4952）。並びはcheck-runの順 */
function failedJudgementJobs(judgementChecks: RollupContextNode[]): string[] {
  const latest = new Map<string, RollupContextNode>();
  for (const node of judgementChecks) latest.set(jobNameOf(node), node);
  return [...latest.entries()]
    .filter(([, node]) => checkRunPhaseOf(node) === "completed" && FAILED_CONCLUSIONS.has((node.conclusion ?? "").toLowerCase()))
    .map(([job]) => job);
}

/**
 * レビュー系ジョブの進み具合を決める（#5210）。同じジョブが複数回走ったときは最後のものを見る。
 *
 * **実行中を最優先にする。** `running`（`checkRunPhaseOf`）は「終わった根拠が無い」だけで、
 * `in_progress`のものだけが本当に動いている。残りは始まっていない（待ち行列）。
 * 実行担当のジョブがまだ現れておらず判定が動いているなら、これから始まる側に置く。
 *
 * **レビューが走らずに止まったものも見分ける（#5212）。** 実行担当が動いておらず、前段のジョブか
 * 実行担当が取り残された・失敗したなら`stopped`を返す。実行担当が走ったうえで落ちた場合も、判定が
 * 残らないので`stopped`を返す（#5261）。やり直しのrunが動いている間は古いrunの取り残しを
 * 原因にしない。GraphQLの並びは時刻順とは限らない（#826の実データで確認）ため、取り残されたものより
 * 他の実行を優先し、再実行で置き換えられた失敗は`dropSupersededCheckRuns`で除く。
 */
function toReviewProgress(judgementChecks: RollupContextNode[]): {
  progress: ReviewRunProgress;
  stopped: ReviewStopped | null;
} {
  const checks = dropSupersededCheckRuns(judgementChecks);
  const latest = new Map<string, RollupContextNode>();
  for (const node of checks) {
    const job = jobNameOf(node);
    if (!REVIEW_PROGRESS_JOBS.has(job) && !REVIEW_PREREQUISITE_JOBS.has(job)) continue;
    if (latest.has(job) && isAbandonedCheckRun(node)) continue;
    latest.set(job, node);
  }
  const nodes = [...latest.entries()].filter(([job]) => REVIEW_PROGRESS_JOBS.has(job)).map(([, node]) => node);
  const unfinished = nodes.filter((node) => checkRunPhaseOf(node) === "running");
  if (unfinished.some((node) => (node.status ?? "").toLowerCase() === "in_progress")) {
    return { progress: "running", stopped: null };
  }
  if (unfinished.length > 0) return { progress: "queued", stopped: null };

  const executorRan = [...latest.entries()].some(([job, node]) => {
    if (!REVIEW_EXECUTOR_JOBS.has(job) || isAbandonedCheckRun(node)) return false;
    const conclusion = (node.conclusion ?? "").toLowerCase();
    return conclusion !== "skipped" && conclusion !== "neutral";
  });
  if (!executorRan) {
    const blocked = [...latest.entries()].find(
      ([, node]) =>
        isAbandonedCheckRun(node) ||
        (checkRunPhaseOf(node) === "completed" && REVIEW_STOPPING_CONCLUSIONS.has((node.conclusion ?? "").toLowerCase())),
    );
    if (blocked) {
      // 同じrunの残りのジョブ、またはやり直しのrunが動いている間は結論を出さない
      if (checks.some((node) => checkRunPhaseOf(node) === "running")) return { progress: "queued", stopped: null };
      const [job, node] = blocked;
      const stalled = isAbandonedCheckRun(node);
      return {
        progress: stalled ? "stalled" : "not-run",
        stopped: { job, reason: stalled ? "stalled" : "failed", url: node.detailsUrl ?? null },
      };
    }
  }

  // レビュー本体が走ったが途中で落ちた（#5261）。判定も本文も残らないため、前段の失敗と同じく
  // 「止まった」として返し、画面から再実行できるようにする。別の実行担当が成功していれば止まっていない
  const executors = [...latest.entries()].filter(([job, node]) => REVIEW_EXECUTOR_JOBS.has(job) && !isAbandonedCheckRun(node));
  const failedExecutor = executors.find(
    ([, node]) =>
      checkRunPhaseOf(node) === "completed" && REVIEW_STOPPING_CONCLUSIONS.has((node.conclusion ?? "").toLowerCase()),
  );
  const executorSucceeded = executors.some(
    ([, node]) => checkRunPhaseOf(node) === "completed" && (node.conclusion ?? "").toLowerCase() === "success",
  );
  if (failedExecutor && !executorSucceeded) {
    if (checks.some((node) => checkRunPhaseOf(node) === "running")) return { progress: "queued", stopped: null };
    const [job, node] = failedExecutor;
    return { progress: "not-run", stopped: { job, reason: "failed", url: node.detailsUrl ?? null } };
  }

  if (nodes.some((node) => checkRunPhaseOf(node) === "mismatch")) return { progress: "stalled", stopped: null };
  const hasExecutor = [...latest.keys()].some((job) => REVIEW_EXECUTOR_JOBS.has(job));
  if (!hasExecutor && judgementChecks.some((node) => checkRunPhaseOf(node) !== "completed")) {
    return { progress: "queued", stopped: null };
  }
  return { progress: "completed", stopped: null };
}

/**
 * Claudeのレビューが終わったかを決める（#2150）。判定ワークフローの`claude-review`ジョブの
 * check-runだけを見る。
 *
 * **完了したときの`conclusion`で3つに分ける。** `success`は実行し終えた、`skipped`・`neutral`は
 * そもそも実行されなかった（差分が小さくレビュー不要と判定された）、それ以外（`failure`・
 * `cancelled`・`timed_out`）は落ちた。「走らなかった」を「まだ終わっていない」と同じ扱いに
 * すると、画面で見分けが付かないまま待ち続けることになるため分けている。
 *
 * check-runが複数ある（再実行した）ときは**最後のものを今の状態とする**。GraphQLは
 * check-suiteの並び順で返し、後から作られたものが後ろに来る。
 */
function toAiReview(judgementChecks: RollupContextNode[]): AiReview {
  const reviewChecks = judgementChecks.filter((node) => jobNameOf(node) === AI_REVIEW_JOB);
  const check = reviewChecks[reviewChecks.length - 1];
  if (!check) return AI_REVIEW_NONE;

  const runUrl = check.detailsUrl ?? null;
  if (checkRunPhaseOf(check) !== "completed") return { state: "pending", runUrl };

  const conclusion = (check.conclusion ?? "").toLowerCase();
  if (conclusion === "success") return { state: "passed", runUrl };
  if (conclusion === "skipped" || conclusion === "neutral") return { state: "skipped", runUrl };
  return { state: "failed", runUrl };
}

/**
 * PRの`statusCheckRollup`の全ノードから、Claudeのレビューの結果と`risk-check`が落ちたかを返す
 * （#2948。設定＞フリート運用の「Claudeレビューの実行条件」が使う）。
 *
 * **判定はPR一覧と同じ`toAiReview`を通す。** 別に作ると、PR一覧の「レビュー未実行」と件数が
 * 食い違う（再実行したPRで最後のcheck-runを採るかどうか、など）。
 *
 * **`risk-check`の失敗を一緒に返すのは、`claude-review`の`skipped`が2つの意味を持つため。**
 * `claude-review`は`needs: [identify-issue, risk-check]`なので、callerの`risk-paths`の書式誤りで
 * `risk-check`が落ちてもskipになる。そのまま数えると、callerの書き間違いが「ゲートで
 * skipされただけ」に見える。
 */
export function claudeReviewOfContexts(nodes: RollupContextNode[]): {
  aiReview: AiReview;
  riskCheckFailed: boolean;
} {
  const judgementChecks = nodes.filter(
    (node) => workflowFileOf(node) === MERGE_JUDGEMENT_WORKFLOW_FILE,
  );
  const riskChecks = judgementChecks.filter((node) => jobNameOf(node) === "risk-check");
  const riskCheck = riskChecks[riskChecks.length - 1];
  const riskCheckFailed =
    riskCheck !== undefined &&
    checkRunPhaseOf(riskCheck) === "completed" &&
    (riskCheck?.conclusion ?? "").toLowerCase() === "failure";
  return { aiReview: toAiReview(judgementChecks), riskCheckFailed };
}

/**
 * CIの内訳を開くrunを1つ選ぶ（#2777）。
 *
 * **選ぶ順は「失敗 → 実行中 → 先頭」。** 開いた人が見たいのは落ちたジョブか、いま動いている
 * ジョブで、成功して久しいrunではない。ワークフローが複数走っているPRでも、この順なら
 * 手が要るものへ最初に辿り着く。
 */
function toCiRunId(nodes: RollupContextNode[]): number | null {
  const checkRuns = nodes.filter((node) => node.__typename === "CheckRun");
  const failed = checkRuns.find((node) => {
    const conclusion = (node.conclusion ?? "").toLowerCase();
    return conclusion !== "" && conclusion !== "success" && conclusion !== "skipped" && conclusion !== "neutral";
  });
  const running = checkRuns.find((node) => checkRunPhaseOf(node) !== "completed");
  return extractRunIdFromDetailsUrl((failed ?? running ?? checkRuns[0])?.detailsUrl);
}

/**
 * 画面へ並べるチェック一覧を作る（#2777）。**GitHub Actions発のcheck-runだけ**を並べる。
 *
 * 外部CIのcommit status（`StatusContext`）は名前も時刻も持たないため行として出せない。
 * CI状態の集約（`checks`）からは外さないので、**バッジは通っていないのに内訳の行は全部成功**
 * に見えることがありうる。それを避けるため、`StatusContext`が混ざっているときは
 * 内訳そのものを出さない（空を返す）。
 */
function toRollupCiChecks(nodes: RollupContextNode[]): RollupCiCheck[] {
  if (nodes.some((node) => node.__typename !== "CheckRun")) return [];
  return nodes.map((node) => ({
    name: jobNameOf(node) || (node.name ?? "(名前なし)"),
    status: normalizedCheckRunStatus(node),
    conclusion: node.conclusion ? node.conclusion.toLowerCase() : null,
    startedAt: node.startedAt ?? null,
    completedAt: node.completedAt ?? null,
    htmlUrl: node.detailsUrl ?? null,
    runId: extractRunIdFromDetailsUrl(node.detailsUrl),
    workflowName: node.checkSuite?.workflowRun?.workflow?.name ?? null,
  }));
}

/** 後から同じジョブが走り直したなら、結果を数えなくてよい（打ち切られた）conclusion */
const SUPERSEDABLE_CONCLUSIONS = new Set(["CANCELLED", "STALE"]);

/**
 * 同じheadコミットで**同じジョブが後から走り直した**とき、古い実行を外す（#4070）。
 *
 * `statusCheckRollup`は、同じSHAに付いたcheck-runを実行（check-suite）ごとに全部返す。
 * 同じジョブが失敗→再実行で成功した、あるいは同時実行の制御でキャンセル→後続が成功した場合、
 * 古い失敗・キャンセルが残ったままだと、**今の実行は通っているのに「CI失敗」**になる。
 *
 * 外すのは次のどちらかに当たる古い実行だけ（キーはワークフローのファイルとジョブ名）。
 *
 * - 同じキーの別の実行が、**その実行が終わった後に**始まっている（終わった後の再実行）
 * - その実行がキャンセル・staleで、同じキーの別の実行が**同時かそれより後に**始まっている
 *
 * `push`と`pull_request`で同じCIが並行して走るような、**時刻が重なる実行どうしは両方残す**
 * （どちらも今の結果なので、片方の失敗を隠さない）。時刻が読めないものも外さない。
 */
export function dropSupersededCheckRuns(nodes: RollupContextNode[]): RollupContextNode[] {
  const keyOf = (node: RollupContextNode) =>
    node.__typename === "CheckRun" && node.name
      ? `${workflowFileOf(node) ?? ""}\u0000${node.name}`
      : null;
  const byKey = new Map<string, RollupContextNode[]>();
  for (const node of nodes) {
    const key = keyOf(node);
    if (key === null) continue;
    const bucket = byKey.get(key);
    if (bucket) bucket.push(node);
    else byKey.set(key, [node]);
  }

  const superseded = new Set<RollupContextNode>();
  for (const bucket of byKey.values()) {
    if (bucket.length < 2) continue;
    for (const node of bucket) {
      const startedMs = node.startedAt ? Date.parse(node.startedAt) : Number.NaN;
      const completedMs = node.completedAt ? Date.parse(node.completedAt) : Number.NaN;
      const cancelled = SUPERSEDABLE_CONCLUSIONS.has((node.conclusion ?? "").toUpperCase());
      const replaced = bucket.some((other) => {
        if (other === node || !other.startedAt) return false;
        const otherStartedMs = Date.parse(other.startedAt);
        if (Number.isNaN(otherStartedMs)) return false;
        if (!Number.isNaN(completedMs) && otherStartedMs >= completedMs) return true;
        if (!cancelled || Number.isNaN(startedMs)) return false;
        // 同時刻に始まったキャンセルどうしが互いを外し合って両方消えないよう、同時刻は
        // 相手が打ち切られていないときだけ数える
        if (otherStartedMs > startedMs) return true;
        return (
          otherStartedMs === startedMs &&
          !SUPERSEDABLE_CONCLUSIONS.has((other.conclusion ?? "").toUpperCase())
        );
      });
      if (replaced) superseded.add(node);
    }
  }
  return superseded.size === 0 ? nodes : nodes.filter((node) => !superseded.has(node));
}

function toRollupChecks(nodes: RollupContextNode[]): RollupCheck[] {
  return nodes.map(toRollupCheck).filter((check): check is RollupCheck => check !== null);
}

/**
 * GraphQLの`statusCheckRollup`ノードを`CheckRollup`へ写す。
 * ノードがnull（＝refは解決できたがチェックが1件も無い）の場合は空の一覧を返す。
 *
 * 運用自動化のcheck-runは数えない（#1799。`NON_CI_WORKFLOW_FILES`）。ただし**除いた結果が
 * 空になるなら、除く前をそのまま返す**——CIを持たず運用自動化のワークフローしか無い
 * リポジトリで、CI状態が一律「不明」になってPRが「実行中」のビューから出られなくなるため
 * （そこでの表示はこの変更の前と同じままになる）。
 */
function toCheckRollup(rollup: RollupNode | null | undefined): CheckRollup {
  if (!rollup) {
    return {
      state: null,
      checks: [],
      mergeJudgement: MERGE_JUDGEMENT_UNKNOWN,
      ciRunId: null,
      ciChecks: [],
    };
  }

  const state = rollup.state ? rollup.state.toLowerCase() : null;
  if (rollup.contexts.totalCount > CONTEXTS_PAGE_SIZE) {
    // 1件ずつ見られないためGitHubの集約値（＝運用自動化も含む）へ縮退する。
    // 判定の進み具合も1件ずつ見ないと分からないため`unknown`にする（#1968）。
    return {
      state,
      checks: null,
      mergeJudgement: MERGE_JUDGEMENT_UNKNOWN,
      ciRunId: null,
      ciChecks: [],
    };
  }
  const otherNodes = rollup.contexts.nodes.filter((node) => !isIosPrecheckNode(node));
  const contextNodes = otherNodes;
  const ciNodes = dropSupersededCheckRuns(otherNodes.filter(isCiCheck));
  const ciChecks = toRollupChecks(ciNodes);
  const countedNodes = ciChecks.length > 0 ? ciNodes : otherNodes;
  return {
    state,
    checks: ciChecks.length > 0 ? ciChecks : toRollupChecks(contextNodes),
    mergeJudgement: toMergeJudgement(rollup.contexts.nodes),
    ciRunId: toCiRunId(countedNodes),
    ciChecks: toRollupCiChecks(countedNodes),
  };
}

/**
 * 指定ref（ブランチ名・タグ・SHA）のチェック集約を取得する。取得できなければnull
 * （呼び出し側で`unknown`へ縮退させる。CI状態が取れないだけでマージの導線を消さないため）。
 */
export async function fetchCheckRollup(
  owner: string,
  repo: string,
  ref: string,
  token: string,
): Promise<CheckRollup | null> {
  const data = await githubGraphql<RollupResponse>(
    token,
    QUERY,
    { owner, name: repo, expression: ref },
    "statusCheckRollup",
    { permissionHint: "（Checks: Readの権限が要ります）" },
  ).catch((error: unknown) => {
    // 取れないと画面のCI状態が一律`unknown`になる。原因が分かるようログには残す。
    console.warn(`[fetchCheckRollup] ${owner}/${repo}@${ref} の取得に失敗しました:`, error);
    return null;
  });
  if (!data) return null;

  return toCheckRollup(data.repository?.object?.statusCheckRollup);
}

/** PR1件ぶんのチェック集約とコンフリクト有無（#1742） */
export type PullRequestRollup = {
  /** headコミットのチェック集約。取得できなければnull */
  rollup: CheckRollup | null;
  /**
   * コンフリクトの有無。`true`＝マージ可能・`false`＝コンフリクトあり・
   * `null`＝GitHubが判定中（`UNKNOWN`）または取得できなかった。
   */
  mergeable: boolean | null;
  /**
   * iOS事前検証の要約（#4140）。`includeIosPrecheck`を指定しなかった・PRのコミットのどれにも
   * statusが無ければnull。
   */
  iosPrecheck: IosPrecheckSummary | null;
};

export type PullRequestRollupOptions = {
  /** iOS事前検証（`issue-deck/ios-precheck`）の結果も引くか（#4140）。Issue詳細の対応PRだけが立てる */
  includeIosPrecheck?: boolean;
};

/** GraphQLの`MergeableState`をbooleanへ写す。`UNKNOWN`（判定中）はnullのまま扱う */
function toMergeable(state: string | null | undefined): boolean | null {
  if (state === "MERGEABLE") return true;
  if (state === "CONFLICTING") return false;
  return null;
}

/** まとめ取りの対象PR。同一installationのものだけを1本のクエリへ混ぜられる */
export type PullRequestRollupTarget = {
  owner: string;
  repo: string;
  number: number;
};

/** まとめ取りの結果を引くキー。`owner/repo#number` */
export function pullRequestRollupKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`;
}

/**
 * 1本のクエリへ並べるPRの上限（#1962）。
 *
 * ポイント消費の面では100件でも2ポイントで足りるが、PR1件につきチェックを最大100件
 * （`CONTEXTS_PAGE_SIZE`）返すため、応答の大きさで頭打ちになる。実運用のPR数（十数件）は
 * 1クエリに収まり、それを超えても件数に比例するのは応答の大きさだけで消費はほぼ一定になる。
 */
const PULL_REQUESTS_PER_QUERY = 25;

/**
 * 複数PRのチェック集約とコンフリクト有無を、**PR件数によらず少ない回数の**GraphQLで取得する（#1962）。
 *
 * 返すのは`pullRequestRollupKey()`をキーにしたMap。**取得できなかったPRはキーごと落とす**ので、
 * 呼び出し側は`?? { rollup: null, mergeable: null }`で未取得へ縮退させる（1件ずつ引いていた
 * ときと同じ扱い。CI状態やコンフリクトが取れないだけで一覧を落とさない）。
 *
 * `allowPartialData`を立てるのは、1PRが読めない（削除済み・権限が無いなど）ときにGraphQLが
 * そのエイリアスだけnullの`data`と`errors`を同時に返すため。既定のまま全体を失敗にすると、
 * 1件の欠けで同じクエリに乗った他のPRまで一斉に`unknown`になる。
 */
export async function fetchPullRequestRollups(
  targets: PullRequestRollupTarget[],
  token: string,
  options: PullRequestRollupOptions = {},
): Promise<Map<string, PullRequestRollup>> {
  const rollups = new Map<string, PullRequestRollup>();
  const chunks: PullRequestRollupTarget[][] = [];
  for (let start = 0; start < targets.length; start += PULL_REQUESTS_PER_QUERY) {
    chunks.push(targets.slice(start, start + PULL_REQUESTS_PER_QUERY));
  }

  await Promise.all(
    chunks.map(async (chunk) => {
      const variables: Record<string, unknown> = {};
      chunk.forEach((target, index) => {
        variables[`owner${index}`] = target.owner;
        variables[`name${index}`] = target.repo;
        variables[`number${index}`] = target.number;
      });

      const data = await githubGraphql<PullRequestRollupResponse>(
        token,
        buildPullRequestQuery(chunk.length, options.includeIosPrecheck),
        variables,
        "pullRequestStatusCheckRollup",
        {
          permissionHint: "（Pull requests: ReadとChecks: Readの権限が要ります）",
          allowPartialData: true,
        },
      ).catch((error: unknown) => {
        const labels = chunk.map((target) => pullRequestRollupKey(target.owner, target.repo, target.number));
        console.warn(`[fetchPullRequestRollups] ${labels.join(", ")} の取得に失敗しました:`, error);
        return null;
      });
      if (!data) return;

      chunk.forEach((target, index) => {
        const pullRequest = data[`p${index}`]?.pullRequest;
        if (!pullRequest) return;
        rollups.set(pullRequestRollupKey(target.owner, target.repo, target.number), {
          rollup: toCheckRollup(pullRequest.commits.nodes[0]?.commit?.statusCheckRollup),
          mergeable: toMergeable(pullRequest.mergeable),
          iosPrecheck: pullRequest.iosPrecheckCommits
            ? toIosPrecheckSummary(
                pullRequest.iosPrecheckCommits.nodes
                  .map((node) => node.commit)
                  .filter((commit): commit is IosPrecheckCommitNode => commit !== null),
              )
            : null,
        });
      });
    }),
  );

  return rollups;
}

/**
 * PR番号で、headコミットのチェック集約とコンフリクト有無を**1回のクエリで**取得する（#1742）。
 *
 * `mergeable`をCI状態と同じクエリに相乗りさせることで、RESTの単体取得を足さずにコンフリクトを
 * 出せるようにしている。PRが複数あるならまとめ取り（`fetchPullRequestRollups`）を使う。
 */
export async function fetchPullRequestRollup(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<PullRequestRollup> {
  const rollups = await fetchPullRequestRollups([{ owner, repo, number }], token);
  return (
    rollups.get(pullRequestRollupKey(owner, repo, number)) ?? { rollup: null, mergeable: null, iosPrecheck: null }
  );
}
