/**
 * developへのマージ後に取り残された進捗を**issue-deck側から巡回して回収する**（#2294）。
 *
 * ## なぜGitHub Actionsのscheduleから移したか
 *
 * この巡回は`reusable-issue-labels.yml`の`develop-merge-sweep`ジョブだった。
 * caller（各リポジトリの`issue-labels.yml`）の`schedule:`（15分ごとのcron）で起き、
 * `manual-step-label`とあわせて**毎回2ジョブ**を立ち上げていた。
 *
 * Actionsの課金はジョブ単位の1分未満切り上げなので、実測で20秒・5秒しか動かない2ジョブでも
 * 1回の実行で2分が課金される。publicリポジトリは全額割引で$0だが、privateリポジトリ
 * （`vps`・`subpc`・`docs`・`claude-config`）はそのまま従量課金になり、2026年8月に
 * 無料枠が枯れた時点でActionsの請求のほぼ全部がこの2ジョブになっていた
 * （[docs/github-billing.md](../../../docs/github-billing.md)）。
 *
 * 一方で、**同じ「全リポジトリを巡回する安全網」はissue-deckに既に2本ある**
 * （コンフリクト巡回#2116・デプロイ失敗巡回#2236）。サブPCのpollerが1巡ごとに叩き、
 * issue-deckが連携済みリポジトリ全部を見る形で、Actionsの実行を1回も起こさない。
 * この巡回もその3本目として置き直す。
 *
 * 移すと課金が消えるだけでなく**速くなる**。GitHubのscheduleはcronに15分と書いても
 * そのとおりには走らず、実測は24〜36分間隔だった（`conflict-sweep.ts`のヘッダー参照）。
 * pollerは30秒ごとに呼ぶので、間隔を決めるのはissue-deck側の
 * `PROGRESS_SWEEP_INTERVAL_MINUTES`（既定5分）だけになる。
 *
 * ## 何を回収するか
 *
 * `Develop PR`・`Implementation`にいるopenなIssueについて、対応ブランチ（`issue-<番号>`）から
 * developへのPRが既にマージ済みかを確かめ、マージ済みなら`Develop`へ進める。
 *
 * **`Implementation`も対象にするのは、`Develop PR`へ一度も到達しないまま取り残される
 * ケースがあるため**（#1861）。PR作成時の進捗報告が一時的な5xxで失敗するとStatusは
 * `Implementation`のまま動かず、そのまま人がPRをマージし、マージ時の報告も同じ時間帯の
 * API不調で落ちると、拾い直す経路がどこにも無かった。
 *
 * ただし`Implementation`には「developへマージしたあと追加対応でブランチへpushした」正規の
 * 状態も含まれる。マージ済みPRがあるだけで進めると実装中のIssueを勝手に動かすため、
 * **マージ済みPRの先端と現在のブランチの先端が一致するか**を必ず確かめる。
 *
 * **先端が一致しないときに黙って見送らない**（#1999）。先端不一致には「追加対応で実装中」
 * だけでなく「PRのマージとほぼ同時にpushされ、どのPRにも載らないままdevelopへ入らない
 * コミット」も含まれる。従来はどちらも見送るだけだったため、後者は15分ごとに見送られ続ける
 * だけで誰にも伝わらなかった（guchi-apps/subscription-lists#99で実測。本番の画面が404の
 * まま残った）。developへ入っていないコミットの有無を比較で確かめ、猶予時間を過ぎても
 * develop向けPRが開かれないものへ`00.check-user`＋`01.check-blocked`を付けて通知する。
 *
 * **closedなIssueは別経路で拾う**（#2690）。上のopenなIssue向けの巡回とは対象も判定も異なる
 * ——`queryIssuesByProgressStatus`はcloseなIssueを常に除外するため、一度closeされた
 * `Develop`・`Release`のIssueはどのリリースの一括遷移にも二度と拾われない。`decideClosedStrandedIssue`が
 * 「`issue-<番号>`ブランチの直近マージ済みPRのheadが`main`の祖先か」だけを見て`done`を判定する。
 *
 * あわせて、**developへのマージ時に外しそこねた`00.check-user`も外す**（#2335）。外す役は
 * PRのマージを受け取るワークフローだけで再試行が無く、GitHubの一時的な5xxに当たると、
 * 次のmainリリース（`main-pr-merged`）かIssueのcloseまで確認待ちが残る。
 * 判定は`decideStaleCheckUser`。
 *
 * **判定はこの純粋関数に閉じる。** 「進める」「取り残しとして通知する」「見送る」の分岐は
 * 人の目を通らないまま進捗とラベルを書き換えるため、IOから切り離してテストできる形にする
 * （コンフリクト巡回の`decideConflictSweep`と同じ分け方）。IOは
 * [`progress-sweep-run.ts`](./progress-sweep-run.ts)。
 */

import type { CompareFile } from "@/lib/github/branches-api";
import { parsePullRequestRole } from "@/lib/github/pull-request-role";
import type { ReleaseLeftover } from "@/types/issue";

/** 巡回の間隔（分）の既定値。`PROGRESS_SWEEP_INTERVAL_MINUTES`で変えられる */
export const PROGRESS_SWEEP_DEFAULT_INTERVAL_MINUTES = 5;

/**
 * 取り残しを通知するまでの猶予（分）。
 *
 * 先端不一致が「追加対応で実装中」なのか「取り残し」なのかは、その瞬間には区別が付かない。
 * (1)developへのPRが開いていない (2)最後のコミットから猶予時間が過ぎている の両方を
 * 満たすものだけを取り残しとして扱う。**回数ではなく時間で見るのは、巡回が実行間の状態を
 * 持たないため**（#1999。ジョブだった頃からの制約で、移した後も同じ値にしてある）。
 */
export const PROGRESS_SWEEP_STRANDED_GRACE_MINUTES = 120;

/** 巡回が投稿するコメントの発信元マーカー（`comment-source.ts`のid） */
export const COMMENT_SOURCE_MARKER = "<!-- issue-deck-source:progress-sweep -->";

/** 見送った理由。ログにそのまま出す（なぜ動かなかったのかを後から追うため） */
export type ProgressSweepSkipReason =
  /** developへマージ済みのPRがまだ無い（大多数はこれ） */
  | "no_merged_pr"
  /** developとの比較を取得できなかった。次の巡回で再判定する */
  | "compare_unavailable"
  /** developへ入っていないコミットがあるが、develop向けPRが開いている（実装中） */
  | "develop_pr_open"
  /** 取り残しの疑いはあるが、最後のコミットから猶予時間が経っていない */
  | "within_grace"
  /** 同じ先端についての取り残しを既に通知済み（判定後に既存コメントを見て分かる） */
  | "already_notified"
  /** 滞留した`00.check-user`の確認で、まだ開いているPRがあった（本当にマージ待ち） */
  | "check_user_pr_open"
  /** 滞留した`00.check-user`の確認で、`issue-<番号>`のマージ済みPRが無かった */
  | "check_user_no_merged_pr"
  /** 滞留した`00.check-user`の確認で、付与がマージより後だった（事後確認・人が付けたもの） */
  | "check_user_after_merge";

/** developとの三点比較の結果。取得できなかった場合はIO側が`null`を渡す */
export type ProgressSweepCompare = {
  /** developへ入っていないコミット数 */
  aheadBy: number;
  /**
   * developへ持ち込む変更のファイル数。**応答に`files`が無ければ`null`。**
   *
   * コミット数だけでは取り残しと言えない（#2289）。コンフリクト解消のワークフローと
   * ローカルセッションが同じコンフリクトを別々に解消し、PRには片方だけが載ってマージ
   * された場合、残るのは中身の同じマージコミットだけになる（#2249で`aheadBy=2`・
   * 変更ファイル0件のIssueに`00.check-user`が付いた）。三点比較なので`files`が空＝
   * マージしても何も入らない。
   *
   * **`null`（読めなかった）は従来どおり取り残しとして扱う。** 応答の形が変わったのを
   * 「変更なし」と読み違えると、本物の取り残しを黙って見送ることになる。
   */
  changedFiles: number | null;
  /** developへ入っていない最後のコミットの時刻（ISO8601）。取れなければ`null` */
  lastCommitAt: string | null;
};

/** 1つのIssueについて、判定に必要な事実をすべて解決したもの */
export type ProgressSweepFacts = {
  /** 直近のマージ済み`issue-<番号>`→developのPR。無ければ`null` */
  mergedPullRequest: { url: string; headSha: string } | null;
  /** ブランチ`issue-<番号>`の先端。**マージ後に削除済みなら`null`**（追加のpushが無い証拠） */
  branchHead: string | null;
  /** developとの比較。`needsStrandedCheck`が`false`のときは参照しない */
  compare: ProgressSweepCompare | null;
  /** 開いているdevelop向けPRがあるか */
  hasOpenDevelopPullRequest: boolean;
  /**
   * developへ入っていないコミットの**中身が、developの先端に既にある**か（#4070）。
   * 確かめていない・確かめられなかったときは`false`（従来どおり取り残しとして扱う）。
   * 判定は`isResidualAlreadyInBase`。
   */
  residualAlreadyInDevelop?: boolean;
};

export type ProgressSweepDecision =
  /** `Develop`へ進める */
  | { action: "advance"; pullRequestUrl: string }
  /** developへ入らないコミットが残っている。`00.check-user`＋`01.check-blocked`で人へ渡す */
  | {
      action: "notify_stranded";
      pullRequestUrl: string;
      pullRequestHeadSha: string;
      branchHead: string;
      aheadBy: number;
      ageMinutes: number;
    }
  | { action: "skip"; reason: ProgressSweepSkipReason };

/**
 * developとの比較まで見に行く必要があるか。
 *
 * **ブランチが消えている（`null`）なら追加のpushは無い**ので、先端の一致を確かめるまでもなく
 * 進めてよい。比較のREST（`GET /repos/{owner}/{repo}/compare/...`）はこれが`true`のときだけ
 * 投げる——先端が一致するのが平常なので、平常時の消費を1回ぶん増やさないため。
 */
export function needsStrandedCheck(branchHead: string | null, mergedHeadSha: string): boolean {
  return branchHead !== null && branchHead !== mergedHeadSha;
}

/** このIssueをどう扱うか。事実の取得に失敗したものはIO側が判定にかけず、次の巡回へ回す */
export function decideProgressSweep(
  facts: ProgressSweepFacts,
  context: { now: Date; graceMinutes?: number },
): ProgressSweepDecision {
  const merged = facts.mergedPullRequest;
  if (!merged) return { action: "skip", reason: "no_merged_pr" };

  if (!needsStrandedCheck(facts.branchHead, merged.headSha)) {
    return { action: "advance", pullRequestUrl: merged.url };
  }
  // needsStrandedCheckがtrueなら`branchHead`は必ず文字列
  const branchHead = facts.branchHead as string;

  const compare = facts.compare;
  if (!compare) return { action: "skip", reason: "compare_unavailable" };

  // developへ入っていないコミットが無い（または持ち込む変更が無い）なら、先端が違っても
  // 取り残しは無いのでそのまま進めてよい。人がcherry-pick等で解消した後にここで
  // 止まり続けないための経路でもある。
  if (compare.aheadBy === 0 || compare.changedFiles === 0) {
    return { action: "advance", pullRequestUrl: merged.url };
  }
  // 残ったコミットの中身が、別のコミットで既にdevelopへ入っている（#4070）。CI自動修正が
  // PRのマージとほぼ同時に生成物を再生成してpushした形で、マージしても何も変わらない。
  // 猶予時間を待たずに進める（待つ理由が無く、待つあいだ盤面が`Implementation`のまま残る）。
  if (facts.residualAlreadyInDevelop === true) {
    return { action: "advance", pullRequestUrl: merged.url };
  }

  if (facts.hasOpenDevelopPullRequest) return { action: "skip", reason: "develop_pr_open" };
  if (!compare.lastCommitAt) return { action: "skip", reason: "compare_unavailable" };

  const lastCommitMs = Date.parse(compare.lastCommitAt);
  if (Number.isNaN(lastCommitMs)) return { action: "skip", reason: "compare_unavailable" };

  const ageMinutes = Math.floor((context.now.getTime() - lastCommitMs) / 60_000);
  const grace = context.graceMinutes ?? PROGRESS_SWEEP_STRANDED_GRACE_MINUTES;
  if (ageMinutes < grace) return { action: "skip", reason: "within_grace" };

  // 「同じ先端について通知済みか」はここでは見ない。**既存コメントの取得はGitHub APIを
  // 消費する**ので、書く直前（この関数が`notify_stranded`を返した後）にIOが
  // `hasStrandedNotice`で確かめる。見送るだけの巡回でコメントを引かないため。
  return {
    action: "notify_stranded",
    pullRequestUrl: merged.url,
    pullRequestHeadSha: merged.headSha,
    branchHead,
    aheadBy: compare.aheadBy,
    ageMinutes,
  };
}

/**
 * ブランチに残ったコミットの中身が、baseの先端に既にあるか（#4070）。
 *
 * ## なぜ要るか
 *
 * CI自動修正（`claude-ci-fix`）はPRが開いている間に起動し、修正をpushするまでに数分かかる。
 * その間にPRが自動マージされると、修正コミットはどのPRにも載らないままブランチに残る。
 * #4039・#4056・#4022では、どれもプロンプト共有テンプレートの再生成で、**同じ内容は別の
 * コミットで既にdevelopへ入っていた**。それでも三点比較（merge-base基準）は差分を返すため、
 * 取り残しとして`00.check-user`＋`01.check-blocked`が付き、実装もマージも済んだIssueが
 * 「ユーザーの確認待ち」に残った。
 *
 * ## 判定
 *
 * 三点比較が返した各ファイルについて、ブランチ側のblobとbaseの先端のblobが一致するかを見る。
 * 削除は「baseにも無い」、リネームは「元のパスがbaseに無い」ことも求める。**1件でも
 * 確かめられない（取得できない・一覧が無い）ものがあれば`false`**——本物の取り残しを
 * 黙って見送るより、確認待ちが1件多く出る方を選ぶ。
 *
 * @param files 三点比較の`files`。`null`（応答に無かった）なら確かめられない
 * @param baseBlobShas baseの先端での各パスのblob SHA（ファイルが無ければ`null`）。
 *   取得できなければ`null`
 */
export function isResidualAlreadyInBase(
  files: readonly CompareFile[] | null,
  baseBlobShas: ReadonlyMap<string, string | null> | null,
): boolean {
  if (!files || files.length === 0 || !baseBlobShas) return false;
  return files.every((file) => {
    if (!baseBlobShas.has(file.filename)) return false;
    const baseSha = baseBlobShas.get(file.filename) ?? null;
    if (file.status === "removed") return baseSha === null;
    if (file.sha === null || baseSha !== file.sha) return false;
    if (file.status === "renamed" && file.previousFilename) {
      if (!baseBlobShas.has(file.previousFilename)) return false;
      return baseBlobShas.get(file.previousFilename) === null;
    }
    return true;
  });
}

/** `isResidualAlreadyInBase`のためにbaseで引くパス（リネーム元を含む） */
export function residualLookupPaths(files: readonly CompareFile[]): string[] {
  const paths = new Set<string>();
  for (const file of files) {
    paths.add(file.filename);
    if (file.previousFilename) paths.add(file.previousFilename);
  }
  return [...paths];
}

/**
 * developへのマージ後も`00.check-user`を残す理由（#4070）。
 *
 * - `open_sub_issues` … 子Issue（`71.manual-step`の手作業Issueなど）が残っている
 * - `open_prerequisites` … 本文の`## 前提条件`に書かれたIssueがまだopen
 * - `interim_pull_request` … マージしたPRが途中PR（`issue-deck-pr-role:interim`）で、後続がある
 * - `unresolved_followups` … マージしたPRの本文の`## 未対応事項`に残りが書かれている
 */
export type CheckUserWaitReason =
  | "open_sub_issues"
  | "open_prerequisites"
  | "interim_pull_request"
  | "unresolved_followups";

/** `## 未対応事項`に「無い」とだけ書かれている行（`無し`・`なし`・`特になし`など） */
const NO_FOLLOWUP_PATTERN = /^(?:[-*]\s*)?(?:特に)?(?:無し|なし|ない|ありません|有りません|none|n\/a)[。.]?$/i;
const FOLLOWUP_HEADING_PATTERN = /^#{2,3}\s*未対応事項\s*$/;
const ANY_HEADING_PATTERN = /^#{1,6}\s/;

/**
 * PR本文の`## 未対応事項`に、まだ残っている作業が書かれているか（#4070）。
 *
 * PR本文テンプレート（`CLAUDE.md`）は、Issueの完了条件のうちそのPRで満たしていないものを
 * ここへ書き、無ければ「無し」と書く決まり。節が無いPR（人が作ったPR・テンプレート導入前）は
 * 残りを読み取れないので`false`。HTMLコメントは読まない。
 */
export function hasUnresolvedFollowups(body: string | null | undefined): boolean {
  if (!body) return false;
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const headingIndex = lines.findIndex((line) => FOLLOWUP_HEADING_PATTERN.test(line.trim()));
  if (headingIndex === -1) return false;
  const rest = lines.slice(headingIndex + 1);
  const nextHeading = rest.findIndex((line) => ANY_HEADING_PATTERN.test(line.trim()));
  const section = (nextHeading === -1 ? rest : rest.slice(0, nextHeading))
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return section.some((line) => !NO_FOLLOWUP_PATTERN.test(line));
}

/** マージ後も確認待ちを残す理由を並べる。空なら残す理由は無い */
export function findCheckUserWaitReasons(facts: {
  subIssuesTotal: number | null;
  subIssuesCompleted: number | null;
  /** `## 前提条件`に書かれ、まだopenなIssueの数 */
  openPrerequisiteCount: number;
  mergedPullRequestBody: string | null;
}): CheckUserWaitReason[] {
  const reasons: CheckUserWaitReason[] = [];
  if ((facts.subIssuesTotal ?? 0) > (facts.subIssuesCompleted ?? 0)) {
    reasons.push("open_sub_issues");
  }
  if (facts.openPrerequisiteCount > 0) reasons.push("open_prerequisites");
  if (parsePullRequestRole(facts.mergedPullRequestBody) === "interim") {
    reasons.push("interim_pull_request");
  }
  if (hasUnresolvedFollowups(facts.mergedPullRequestBody)) reasons.push("unresolved_followups");
  return reasons;
}

export type PostMergeCheckUserDecision =
  /** `00.check-user`と理由ラベルを外す */
  | { action: "clear" }
  /** 有効な待ち理由があるので残す */
  | { action: "keep"; reasons: CheckUserWaitReason[] };

/**
 * developへ進めるとき、付いている`00.check-user`を外してよいか（#4070）。
 *
 * **マージより前に付いたもの**（計画の承認・マージの確認など）は、マージそのものが確認の
 * 完了なので従来どおり外す（`develop-pr-merged`ジョブと同じ扱い。#266）。
 *
 * **マージより後に付いたもの**（取り残しの通知・事後確認・人が付けたもの）は、マージでは
 * 片付いていない。待つ理由（`findCheckUserWaitReasons`）が残っていれば外さない——手作業や
 * 本番設定が残る#4022の形を、確認待ちから黙って消さないため。理由が無ければ外す。
 *
 * 付与時刻が分からないもの（DBに行が無い・同期が遅れている）は、従来どおり外す。
 */
export function decidePostMergeCheckUser(facts: {
  checkUserLabeledAt: Date | null;
  /** 直近のマージ済みPRのマージ時刻（ISO8601） */
  mergedAt: string | null;
  reasons: readonly CheckUserWaitReason[];
}): PostMergeCheckUserDecision {
  const mergedAtMs = facts.mergedAt ? Date.parse(facts.mergedAt) : Number.NaN;
  const labeledAfterMerge =
    facts.checkUserLabeledAt !== null &&
    !Number.isNaN(mergedAtMs) &&
    facts.checkUserLabeledAt.getTime() >= mergedAtMs;
  if (labeledAfterMerge && facts.reasons.length > 0) {
    return { action: "keep", reasons: [...facts.reasons] };
  }
  return { action: "clear" };
}

/**
 * 滞留した`00.check-user`の判定に使う、`issue-<番号>`ブランチのPull Request1件ぶん。
 * 見るのは状態とマージ済みかだけで、baseがdevelopかmainかは問わない。
 */
export type StaleCheckUserPullRequest = {
  /** `open` / `closed` */
  state: string;
  /** マージされた時刻（ISO8601）。マージされていなければ`null` */
  mergedAt: string | null;
};

export type StaleCheckUserDecision =
  /** `00.check-user`と理由ラベルを外す */
  | { action: "clear"; mergedAt: string }
  | {
      action: "skip";
      reason: "check_user_pr_open" | "check_user_no_merged_pr" | "check_user_after_merge";
    };

/**
 * developへのマージ時に外しそこねた`00.check-user`を外してよいかを決める（#2335）。
 *
 * ## なぜ要るか
 *
 * `00.check-user`と理由ラベル（`01.check-*`）を**7枚まとめて1回の`gh issue edit`で**外すのが
 * `reusable-issue-labels.yml`の`develop-pr-merged`で、そこには再試行が無く、失敗しても
 * 警告を出して先へ進む（進捗の報告を最優先で守る設計。#1861）。guchi-apps/signaly#200では
 * GitHubの`502 Bad Gateway`に当たって素通りし、マージ済みのIssueに「マージの確認待ち」が
 * 残った（実行ログ 32842492174）。
 *
 * **残り続けるわけではない。** 同じ7枚は`main-pr-merged`とIssueのcloseでも外れるので、
 * 次のmainリリースまでで解消する（signaly#200の実測は18分で、リリースPR #203のマージが
 * 外した）。それでも直す理由は、その窓のあいだ**盤面の「確認待ち」に押せない札が積まれる**
 * こと——開いてもマージ済みで、できる操作が無い。リリースまで日をまたげばPush通知も飛ぶ。
 *
 * ## 外す条件
 *
 * **`01.check-merge`に限定しない。** 落ちるのは7枚まとめての1回なので、そのとき付いていた
 * 理由ラベルが何であれ同じように残る（`01.check-answered`はマージ待ちと同時に成立しうる）。
 * 見るのは`00.check-user`が付いていることだけにして、理由ラベルの除去は
 * `clearCheckUser`の既存の挙動（付いているものを外す）に任せる。
 *
 * そのうえで、次のどれかに当たるものには触らない。
 *
 * - **開いているPRが1件でもある。** それは本物のマージ待ちで、`01.check-merge`が
 *   指しているものそのもの
 * - **`issue-<番号>`のマージ済みPRが無い。** マージの記録が無いのに外すと、人が手で
 *   付けた確認待ちまで黙って消してしまう
 * - **`00.check-user`が付いたのがマージより後。** 判定が下る前にPRがマージされた場合、
 *   `reusable-claude-review-develop.yml`は文面だけを事後確認向けに変えて
 *   `00.check-user`＋`01.check-merge`を**そのまま付ける**（#1968）。取り残しの通知
 *   （`01.check-blocked`）も人が手で付けたものも同じ形になる。**マージ時の除去が
 *   落ちたものだけ**を相手にするので、付与の時刻がマージより前のものに限る
 *
 * 判定をIOから切り離してあるのは`decideProgressSweep`と同じ理由で、人の目を通らないまま
 * ラベルを書き換えるため。IOは[`progress-sweep-run.ts`](./progress-sweep-run.ts)。
 */
export function decideStaleCheckUser(facts: {
  pullRequests: readonly StaleCheckUserPullRequest[];
  /** `Issue.checkUserLabeledAt`。`00.check-user`が外れるとnullへ戻る列 */
  checkUserLabeledAt: Date | null;
}): StaleCheckUserDecision {
  if (facts.pullRequests.some((pullRequest) => pullRequest.state === "open")) {
    return { action: "skip", reason: "check_user_pr_open" };
  }

  // 最後にマージされたPRと比べる。1つのIssueに複数のPRが発生するため、比較の相手は
  // 「直近のマージ」でなければならない（古いマージと比べると、その後に付いた確認待ちを
  // 「マージより後」と判定できない）。
  let mergedAt: string | null = null;
  let mergedAtMs = Number.NEGATIVE_INFINITY;
  for (const pullRequest of facts.pullRequests) {
    if (pullRequest.mergedAt === null) continue;
    const ms = Date.parse(pullRequest.mergedAt);
    if (Number.isNaN(ms) || ms <= mergedAtMs) continue;
    mergedAt = pullRequest.mergedAt;
    mergedAtMs = ms;
  }
  if (mergedAt === null) return { action: "skip", reason: "check_user_no_merged_pr" };

  // 付与の時刻が分からないものは触らない。DBの同期が追い付いていない可能性があり、
  // 「マージより前」と決めつける根拠が無い。
  const labeledAt = facts.checkUserLabeledAt;
  if (labeledAt === null || labeledAt.getTime() >= mergedAtMs) {
    return { action: "skip", reason: "check_user_after_merge" };
  }

  return { action: "clear", mergedAt };
}

/** 巡回の間隔（分）。環境変数が読めない・数値でない場合は既定値。**0以下は「巡回しない」** */
export function progressSweepIntervalMinutes(
  raw: string | undefined = process.env.PROGRESS_SWEEP_INTERVAL_MINUTES,
): number {
  if (raw === undefined || raw.trim() === "") return PROGRESS_SWEEP_DEFAULT_INTERVAL_MINUTES;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return PROGRESS_SWEEP_DEFAULT_INTERVAL_MINUTES;
  return value;
}

/**
 * 盤面（Project）の全件読みの間隔（分）の既定値（#5440）。`PROGRESS_SWEEP_BOARD_INTERVAL_MINUTES`で変えられる。
 * 対象選びは毎巡DB（`Issue.projectStatus`・`state`）で行い、盤面はDBのずれを拾う安全網として
 * この間隔でだけ読む（盤面は約4,600件で、1回読むとGraphQLが約46回出る）。
 */
export const PROGRESS_SWEEP_DEFAULT_BOARD_INTERVAL_MINUTES = 60;

/** 盤面の全件読みの間隔（分）。環境変数が読めない・数値でない・負の場合は既定値。**0は「毎巡読む」**（従来の挙動） */
export function progressSweepBoardIntervalMinutes(
  raw: string | undefined = process.env.PROGRESS_SWEEP_BOARD_INTERVAL_MINUTES,
): number {
  if (raw === undefined || raw.trim() === "") return PROGRESS_SWEEP_DEFAULT_BOARD_INTERVAL_MINUTES;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return PROGRESS_SWEEP_DEFAULT_BOARD_INTERVAL_MINUTES;
  return value;
}

/**
 * 取り残しの通知が二重に積まれないようにする印。**先端のSHAを含める**ので、
 * 別のコミットがpushされれば改めて通知される。
 */
export function strandedCommentMarker(issueNumber: number, branchHead: string): string {
  return `<!-- issue-deck-stranded:issue-${issueNumber}@${branchHead} -->`;
}

/** developへ入らないコミットが残っていることを伝えるコメント本文 */
export function buildStrandedComment(params: {
  issueNumber: number;
  branchHead: string;
  pullRequestUrl: string;
  pullRequestHeadSha: string;
  aheadBy: number;
  ageMinutes: number;
}): string {
  const branch = `issue-${params.issueNumber}`;
  return [
    `⚠️ developへ入っていないコミットが \`${branch}\` に残っています。`,
    "",
    `- ブランチ \`${branch}\` の先端: \`${params.branchHead}\``,
    `- 直近のマージ済みPR: ${params.pullRequestUrl} （head \`${params.pullRequestHeadSha}\`）`,
    `- developへ入っていないコミット: ${params.aheadBy}件（最後のコミットから約${params.ageMinutes}分）`,
    "",
    "PRのマージとほぼ同時にpushされたコミットは、そのPRに含まれずdevelopへも入りません。このままでは進捗も`Develop`へ進みません。次のどちらかで解消してください。",
    "",
    `1. コミットが必要なら、\`${branch}\` から \`develop\` への新しいPull Requestを作成してマージする`,
    `2. コミットが不要なら、ブランチ \`${branch}\` を削除する`,
    "",
    strandedCommentMarker(params.issueNumber, params.branchHead),
    COMMENT_SOURCE_MARKER,
  ].join("\n");
}

/** developへのマージが完了したことを伝えるコメント本文 */
export function buildDevelopMergedComment(pullRequestUrl: string): string {
  return [
    `✅ developへのマージが完了しました: ${pullRequestUrl}`,
    "",
    COMMENT_SOURCE_MARKER,
  ].join("\n");
}

/** マージ完了の通知が既に投稿されているか。**同じPRのURLを含むものだけ**を見る */
export function hasDevelopMergedNotice(
  commentBodies: readonly (string | null)[],
  pullRequestUrl: string,
): boolean {
  return commentBodies.some(
    (body) =>
      typeof body === "string" &&
      body.includes(pullRequestUrl) &&
      body.includes("developへのマージが完了しました"),
  );
}

/** 取り残しの通知が既に投稿されているか */
export function hasStrandedNotice(
  commentBodies: readonly (string | null)[],
  issueNumber: number,
  branchHead: string,
): boolean {
  const marker = strandedCommentMarker(issueNumber, branchHead);
  return commentBodies.some((body) => typeof body === "string" && body.includes(marker));
}

/**
 * 手作業Issueのタイトルか（`manual-step-label`ジョブのschedule分と同じ判定）。
 *
 * **`[手作業]`で始まるかどうかだけを見る。** 「手作業」を含むだけの別Issueを拾わないため、
 * 検索での絞り込みに頼らず前方一致で確かめる。
 */
export function isManualStepTitle(title: string): boolean {
  return title.startsWith("[手作業]");
}

/**
 * closedなIssueが`Develop`・`Release`に取り残されているかの判定に使う事実（#2690）。
 *
 * `queryIssuesByProgressStatus`（`GET /api/progress?...`）はcloseなIssueを常に除外するため、
 * 一度closeされるとどのリリースの一括遷移（`main-pr-in-progress`・`main-pr-merged`）にも
 * 二度と拾われない。原因は#2689で3パターン確認できている
 * （`docs/progress-status-architecture.md`「取り残しが本当に起きる原因は3パターンある」）。
 */
export type ClosedStrandedFacts = {
  /** `issue-<番号>`→developの直近マージ済みPR。無ければ`null`（developへ一度も入っていない） */
  mergedPullRequest: { url: string; headSha: string } | null;
  /** `main...headSha`の二点比較。取得できなければ`null` */
  compareWithMain: { aheadBy: number } | null;
  /**
   * そのPRを取り込んだリリース候補のrevisionが`main`の祖先になっているか（#5133）。
   * `aheadBy !== 0`のときだけIO側が確かめる。省略時は`false`
   */
  importedCandidateInMain?: boolean;
  /**
   * PRの変更が、別コミットとして`main`に入っているか（#5141）。`aheadBy !== 0`で候補経由でも
   * ないときだけIO側が確かめる。省略時は`unknown`（確かめていない・確かめられなかった）
   */
  contentInMain?: ContentInMain;
  /**
   * そのPRを取り込んだ候補revisionの記録がDBに1件でもあるか（#6067）。`false`は「候補を経由した
   * 形跡が無い」＝別コミットで入った経路が追えない、を意味し、`partial`でも未反映と言える。
   * 省略時は確かめていない扱い（従来どおり人へ渡す）
   */
  candidateImportRecorded?: boolean;
};

export type ClosedStrandedSkipReason =
  /** `issue-<番号>`からdevelopへのマージ済みPRが無い */
  | "closed_no_merged_pr"
  /** `main`との比較を取得できなかった。次の巡回で再判定する */
  | "closed_compare_unavailable"
  /** developへは入っているが、まだ`main`の祖先になっていない（次のリリース待ち） */
  | "closed_not_in_main_yet";

export type ClosedStrandedDecision =
  /** `done`を報告する。Issueは既にcloseされているため`close`は行わない */
  | { action: "advance_done"; pullRequestUrl: string }
  /** 変更の一部だけが`main`にある。進めずに`00.check-user`＋`01.check-blocked`で人へ渡す（#5141） */
  | { action: "notify_partial"; pullRequestUrl: string; pullRequestHeadSha: string }
  | { action: "skip"; reason: ClosedStrandedSkipReason };

/**
 * closedなIssueを`done`へ進めてよいか判定する（#2690）。
 *
 * 見るのは「`issue-<番号>`ブランチの直近マージ済みPRのheadが`main`の祖先になっているか」
 * だけ。`GET /repos/{repo}/compare/main...{head}`は`aheadBy`（headにあってmainに無い
 * コミット数）が0なら`identical`か`behind`——つまりheadの内容は既にmainに取り込み済みという
 * 意味になる。developへのマージは常にマージコミット方式（`gh pr merge --merge`）を使うため、
 * PRのhead SHA自体がdevelopのマージコミットの親であり、develop→mainも同じ方式なので
 * このSHAがmainの祖先かどうかで「本番へ出たか」を正確に判定できる。
 *
 * **例外はリリース候補（`release-rc/<番号>`）へ取り込まれた修正PR**（#5133）。候補の修正Issueの
 * PRはdevelopへマージされたあと、候補ブランチへ別コミット（`cherry-pick`）として当てられて
 * mainへ出る。中身は同じでもdevelop側のheadはmainの祖先にならないため、`aheadBy !== 0`でも
 * 「そのPRを取り込んだ候補のrevisionがmainの祖先か」（`importedCandidateInMain`）で本番反映を認める。
 */
export function decideClosedStrandedIssue(facts: ClosedStrandedFacts): ClosedStrandedDecision {
  const merged = facts.mergedPullRequest;
  if (!merged) return { action: "skip", reason: "closed_no_merged_pr" };

  const compare = facts.compareWithMain;
  if (!compare) return { action: "skip", reason: "closed_compare_unavailable" };

  if (compare.aheadBy !== 0 && !facts.importedCandidateInMain) {
    if (facts.contentInMain === "all") {
      return { action: "advance_done", pullRequestUrl: merged.url };
    }
    if (facts.contentInMain === "partial" && facts.candidateImportRecorded !== false) {
      return {
        action: "notify_partial",
        pullRequestUrl: merged.url,
        pullRequestHeadSha: merged.headSha,
      };
    }
    return { action: "skip", reason: "closed_not_in_main_yet" };
  }

  return { action: "advance_done", pullRequestUrl: merged.url };
}

/** 1つのPRについて確かめる、取り込んだ候補revisionのheadの上限（#5133）。比較のRESTを増やしすぎない */
export const MAX_IMPORTING_REVISION_HEADS = 3;

/**
 * リリース候補の適用済みrevisionのうち、指定したPRを取り込んだもののheadを返す（#5133）。
 *
 * `revisions`は新しい順に渡す。`importedPrs`は`[{ number, title, mergeSha, related }]`のJSON。
 * 同じheadは1回だけ・最大`MAX_IMPORTING_REVISION_HEADS`件に絞る（候補を作り直して後継が
 * 取り込み直した場合も、新しいものから確かめれば足りる）。
 */
export function importingRevisionHeads(
  revisions: readonly { headSha: string | null; importedPrs: unknown }[],
  prNumber: number,
): string[] {
  const heads: string[] = [];
  for (const revision of revisions) {
    if (!revision.headSha || heads.includes(revision.headSha)) continue;
    const imported = Array.isArray(revision.importedPrs) ? revision.importedPrs : [];
    const hit = imported.some(
      (pr) => (pr as { number?: unknown } | null)?.number === prNumber,
    );
    if (!hit) continue;
    heads.push(revision.headSha);
    if (heads.length >= MAX_IMPORTING_REVISION_HEADS) break;
  }
  return heads;
}

/** closedなIssueの取り残しをdoneへ回収したことを伝えるコメント本文（#2690） */
export function buildClosedStrandedRecoveredComment(pullRequestUrl: string): string {
  return [
    `✅ 本番（\`main\`）への反映を確認し、進捗を Done へ進めました: ${pullRequestUrl}`,
    "",
    "close済みのまま`Develop`・`Release`に取り残されていたため、定期巡回が回収しました。",
    "",
    COMMENT_SOURCE_MARKER,
  ].join("\n");
}

/**
 * 本番（`main`）へ出たのにopenのまま残っているIssueの判定に使う事実（#2715）。
 *
 * `Done`のままopenなIssueが13件、`Develop`のままだが実物は既に`main`へ入っているIssueが
 * 10件、2026-09-01時点でフリート全体に残っていた。closeするのは
 * `reusable-issue-labels.yml`の`main-pr-merged`だけで、**対象を1件も特定できないまま
 * 成功して終わる経路がある**——リリースPR本文の`## 対象issue`が
 * 「issue-deckへ問い合わせできず…」の注記になり、フォールバックの
 * `GET /api/progress`も同じ不通に巻き込まれる形（#2689のパターン3）。v4.73.0（PR #2713）が
 * まさにこれで、issue-deck#2700・#2703・#2704・#2705がopenのまま残った。
 *
 * #2690で入れた`decideClosedStrandedIssue`はcloseされたIssueしか見ないため、この形は
 * どの経路にも拾われない。ここが最後の受け皿になる。
 */
export type MergedOpenFacts = {
  /**
   * ProjectのStatus。`done`は「本番反映済み」の定義そのものなので、それ以上確かめずに
   * closeしてよい（GitHubへの問い合わせが1回も要らない）。`develop`・`release`は
   * 「次のリリース待ち」と見分けが付かないため、`main`との比較で確かめる。
   */
  status: "develop" | "release" | "done";
  /**
   * `issue-<番号>`→developの直近マージ済みPR。無ければ`null`。`status`が`done`なら参照しない。
   * `body`は途中PRかどうか（`parsePullRequestRole`）を読むためのPR本文（#5756）
   */
  mergedPullRequest: { url: string; headSha: string; body: string | null } | null;
  /** `main...headSha`の二点比較。取得できなければ`null`。`status`が`done`なら参照しない */
  compareWithMain: { aheadBy: number } | null;
  /** `ClosedStrandedFacts["importedCandidateInMain"]`と同じ（#5133）。省略時は`false` */
  importedCandidateInMain?: boolean;
  /** `ClosedStrandedFacts["contentInMain"]`と同じ（#5141） */
  contentInMain?: ContentInMain;
  /** `ClosedStrandedFacts["candidateImportRecorded"]`と同じ（#6067） */
  candidateImportRecorded?: boolean;
};

export type MergedOpenSkipReason =
  /** `issue-<番号>`からdevelopへのマージ済みPRが無い（`Develop`へ手で動かしたIssueなど） */
  | "open_no_merged_pr"
  /**
   * 直近のマージ済みPRが途中PR（`issue-deck-pr-role:interim`）。本番へ出てもIssueは完了して
   * いないので閉じない（#5756）
   */
  | "open_interim_pull_request"
  /** 途中PRが本番へ反映済み。閉じずに「公開済み・残作業」として記録する（#6257） */
  | "open_interim_released"
  /** `main`との比較を取得できなかった。次の巡回で再判定する */
  | "open_compare_unavailable"
  /** developへは入っているが、まだ`main`の祖先になっていない（次のリリース待ち＝正常） */
  | "open_not_in_main_yet"
  /**
   * 一度closeされた後に人がreopenしている。**IO側が決める**（判定の直前に1回だけ引くため）。
   * 追加対応のために開け直したIssueを巡回が閉じ直さないための歯止め。
   */
  | "open_reopened"
  /** reopenの有無を確かめられなかった。**IO側が決める**。確かめられないものは閉じない */
  | "open_reopen_unknown"
  /**
   * そのIssueのローカルセッションが今も生きている。**IO側が決める**（issue-deckのDBを引く）。
   * `Done`のままopenなIssueから追加対応を始めることがあり、作業中に閉じると驚かせるため。
   */
  | "open_session_alive";

export type MergedOpenDecision =
  /** closeしてよい。`reportDone`なら`done`の報告を先に行う */
  | { action: "close"; pullRequestUrl: string | null; reportDone: boolean }
  /** 変更の一部だけが`main`にある。進めずに人へ渡す（#5141） */
  | { action: "notify_partial"; pullRequestUrl: string; pullRequestHeadSha: string }
  | { action: "skip"; reason: MergedOpenSkipReason };

/**
 * openなIssueをcloseしてよいか判定する（#2715）。
 *
 * **直近のマージ済みPRが途中PRなら、本番へ出ていても閉じない**（#5756。#5716が棚卸しの文書だけの
 * 途中PRで閉じられ、その`closed`を待っていた後続Issueの再開条件が成立した）。進捗も動かさない。
 * 後続の最終PR（またはマーカーの無いPR）がマージされれば、そちらが直近になって通常どおり判定する。
 * 途中PRでも本番へ出たかは最終PRと同じ3経路（祖先・候補経由の取り込み・内容一致）で確かめ、
 * 出ていれば`open_interim_released`にする（#6257）。
 *
 * `develop`・`release`の判定は`decideClosedStrandedIssue`と同じ
 * 「`issue-<番号>`ブランチの直近マージ済みPRのheadが`main`の祖先か」
 * （`GET /repos/{repo}/compare/main...{head}`の`aheadBy === 0`）。developへのマージは常に
 * マージコミット方式なので、PRのhead SHA自体がdevelopのマージコミットの親であり、
 * develop→mainも同じ方式なので祖先関係で「本番へ出たか」を正確に判定できる。
 *
 * **reopenの確認はここでは行わない。** GitHubへの問い合わせが1回増えるため、
 * `notify_stranded`が`hasStrandedNotice`をIO側で確かめるのと同じく、**closeすると決めてから**
 * IOが確かめる。見送るだけの巡回でイベント一覧を引かないため。
 */
export function decideMergedOpenIssue(facts: MergedOpenFacts): MergedOpenDecision {
  if (facts.status === "done") {
    // `Done`は`main-pr-merged`・`main-direct-merged`・この巡回しか付けない
    // （画面のセレクトで人が付けることもできるが、その場合も意味は「本番反映済み」）。
    // close漏れだけが残っている状態なので、`done`の再報告は要らない。
    return {
      action: "close",
      pullRequestUrl: facts.mergedPullRequest?.url ?? null,
      reportDone: false,
    };
  }

  const merged = facts.mergedPullRequest;
  if (!merged) return { action: "skip", reason: "open_no_merged_pr" };
  const compare = facts.compareWithMain;
  if (!compare) return { action: "skip", reason: "open_compare_unavailable" };

  if (parsePullRequestRole(merged.body) === "interim") {
    const released =
      compare.aheadBy === 0 || facts.importedCandidateInMain === true || facts.contentInMain === "all";
    return { action: "skip", reason: released ? "open_interim_released" : "open_interim_pull_request" };
  }

  if (compare.aheadBy !== 0 && !facts.importedCandidateInMain) {
    if (facts.contentInMain === "all") {
      return { action: "close", pullRequestUrl: merged.url, reportDone: true };
    }
    if (facts.contentInMain === "partial" && facts.candidateImportRecorded !== false) {
      return {
        action: "notify_partial",
        pullRequestUrl: merged.url,
        pullRequestHeadSha: merged.headSha,
      };
    }
    return { action: "skip", reason: "open_not_in_main_yet" };
  }

  return { action: "close", pullRequestUrl: merged.url, reportDone: true };
}

/**
 * closeしなかったIssueに、「公開済み・残作業」の理由（`Issue.releaseLeftover`）として何を
 * 記録するかを決める（#6257）。`null`は記録を消す（本番反映待ちへ戻す）、`undefined`は
 * 前の値を保つ（確かめられなかった・一部だけ一致した）。
 *
 * 再openされたIssueの`reopened`は、IO側がreopenを確かめたところで記録する。途中PRかつ再openは
 * `interim`を優先する（途中PRは先に`skip`で抜けるので、reopenを問い合わせない）。
 */
export function releaseLeftoverForSkip(
  reason: MergedOpenSkipReason,
  contentInMain: ContentInMain | undefined,
): ReleaseLeftover | null | undefined {
  const uncertain = contentInMain === "partial" || contentInMain === "unknown";
  switch (reason) {
    case "open_interim_released":
      return "interim";
    case "open_interim_pull_request":
    case "open_not_in_main_yet":
      return uncertain ? undefined : null;
    case "open_no_merged_pr":
      return null;
    default:
      return undefined;
  }
}

/** 本番反映済みのIssueをcloseしたことを伝えるコメント本文（#2715） */
export function buildMergedOpenClosedComment(params: {
  pullRequestUrl: string | null;
  reportedDone: boolean;
}): string {
  const head = params.reportedDone
    ? "✅ 本番（`main`）への反映を確認し、進捗を Done へ進めてIssueをcloseしました。"
    : "✅ 進捗が Done（本番反映済み）のままopenで残っていたため、Issueをcloseしました。";
  return [
    params.pullRequestUrl ? `${head} ${params.pullRequestUrl}` : head,
    "",
    "リリース時のcloseが行われないまま残っていたため、定期巡回が回収しました。",
    "",
    COMMENT_SOURCE_MARKER,
  ].join("\n");
}

/**
 * PRの変更が、別コミットとして`main`に入っているか（#5141）。
 *
 * - `all` … PRが変えたすべてのファイルで、`main`の内容がPR先端と一致する（入っている）
 * - `partial` … 一部のファイルだけ一致する。自信が持てないので人へ渡す（ただし候補を経由した
 *   形跡が無いと確かめられたときは未反映として静かに待つ。#6067）
 * - `none` … 1つも一致しない（正しく反映待ち。developにしかないIssueはこの形）
 * - `unknown` … 確かめられなかった。次の巡回で再判定する
 */
export type ContentInMain = "all" | "partial" | "none" | "unknown";

/**
 * リリース候補の修正PRは候補ブランチへ別コミットとして当てられるため、developのheadが`main`の
 * 祖先にならない（work-relay#322・asset-manager#799・aide#732）。祖先で判定できないので、
 * **PRが変えたファイルごとに、PR先端のblobと`main`先端のblobが一致するか**で見る。
 *
 * @param files PRの変更ファイル（`fetchPullRequestFiles`）。取得できなければ`null`
 * @param headBlobs PR先端での各パスのblob SHA（無ければ`null`）。取得できなければ`null`
 * @param mainBlobs `main`先端での各パスのblob SHA。取得できなければ`null`
 */
export function decideContentInMain(
  files: readonly { filename: string; status: string; previous_filename?: string }[] | null,
  headBlobs: ReadonlyMap<string, string | null> | null,
  mainBlobs: ReadonlyMap<string, string | null> | null,
): ContentInMain {
  if (!files || files.length === 0 || !headBlobs || !mainBlobs) return "unknown";
  let matched = 0;
  for (const file of files) {
    if (!headBlobs.has(file.filename) || !mainBlobs.has(file.filename)) return "unknown";
    const head = headBlobs.get(file.filename) ?? null;
    const main = mainBlobs.get(file.filename) ?? null;
    let same = head === main;
    if (same && file.status === "renamed" && file.previous_filename) {
      if (!mainBlobs.has(file.previous_filename)) return "unknown";
      same = (mainBlobs.get(file.previous_filename) ?? null) === null;
    }
    if (same) matched += 1;
  }
  if (matched === files.length) return "all";
  return matched === 0 ? "none" : "partial";
}

/** `decideContentInMain`のためにPR先端・`main`で引くパス（リネーム元を含む） */
export function contentLookupPaths(
  files: readonly { filename: string; previous_filename?: string }[],
): string[] {
  const paths = new Set<string>();
  for (const file of files) {
    paths.add(file.filename);
    if (file.previous_filename) paths.add(file.previous_filename);
  }
  return [...paths];
}

/** 一部だけ`main`にあるIssueの通知を、同じ先端について繰り返さないためのマーカー（#5141） */
export function partialInMainMarker(issueNumber: number, pullRequestHeadSha: string): string {
  return `<!-- issue-deck-progress-sweep:partial-in-main issue=${issueNumber} head=${pullRequestHeadSha} -->`;
}

export function hasPartialInMainNotice(
  commentBodies: readonly string[],
  issueNumber: number,
  pullRequestHeadSha: string,
): boolean {
  const marker = partialInMainMarker(issueNumber, pullRequestHeadSha);
  return commentBodies.some((body) => body.includes(marker));
}

export function buildPartialInMainComment(params: {
  issueNumber: number;
  pullRequestUrl: string;
  pullRequestHeadSha: string;
}): string {
  return [
    "⚠️ 本番（`main`）への反映を判定できませんでした。進捗は動かしていません。",
    "",
    `${params.pullRequestUrl} が変更したファイルのうち、一部だけが\`main\`に同じ内容で入っています（残りは\`main\`と内容が異なります）。リリース候補の修正として別コミットで入った可能性がありますが、一部が未反映の可能性も残るため、定期巡回では判断しませんでした。`,
    "",
    "反映済みなら進捗を Done へ進めてcloseし、未反映なら次のリリースを待ってください。",
    "",
    COMMENT_SOURCE_MARKER,
    partialInMainMarker(params.issueNumber, params.pullRequestHeadSha),
  ].join("\n");
}
