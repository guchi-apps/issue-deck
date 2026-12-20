import {
  fetchCheckRollup,
  fetchPullRequestRollup,
  fetchPullRequestRollups,
  type CheckRollup,
  MERGE_JUDGEMENT_UNKNOWN,
  type MergeJudgement,
  type PullRequestRollupOptions,
  type PullRequestRollupTarget,
  type RollupCiCheck,
} from "@/lib/github/check-rollup";
import type { IosPrecheckSummary } from "@/lib/github/ios-precheck";
import { githubFetchJsonWithEtag } from "@/lib/github/conditional-request";
import { ImmutableMemo, isCommitSha } from "@/lib/github/immutable-memo";
import { classifyGithubForbidden, describeGithubStatus } from "@/lib/github/forbidden-cause";
import { GithubApiError } from "@/lib/github/github-api-error";
import { GITHUB_API, githubFetch } from "@/lib/github/request";
import { isRollbackDeployRunTitle } from "@/lib/deploy-rollback-run";
import {
  buildRebuildCandidate,
  isReleaseBranch,
  type CompareCommit,
  type ReleaseRebuildCandidate,
} from "@/lib/release-rebuild";
import type { CarriedRelease, ReleaseNotesSnapshot, UnreleasedDeployState } from "@/lib/release-recovery";
import type { BumpKind } from "@/lib/semver-bump";

/** 「develop→mainのリリースフロー」を自動化するworkflowのファイル名（release-develop-to-main.yml） */
export const RELEASE_WORKFLOW_FILE = "release-develop-to-main.yml";

/** mainへのマージを受けて本番デプロイを行うworkflowのファイル名（deploy.yml） */
export const DEPLOY_WORKFLOW_FILE = "deploy.yml";

/**
 * リポジトリに指定した名前のworkflowが置かれているかどうか。
 *
 * `workflow_dispatch`の受け口はファイルの実在で決まるため、**ファイル名だけで**
 * 「画面のボタンから起動できるか」を判定できる（`missingRepairWorkflows`と同じ考え方）。
 * リリースフローの有無（#1538）と自動修復ワークフローの配布状況（#1960）が共有する。
 */
export async function fetchWorkflowExists(
  owner: string,
  repo: string,
  workflowFile: string,
  token: string,
): Promise<boolean> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${workflowFile}`;
  const res = await githubFetch(url, token);
  if (res.status === 404) return false;
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  return true;
}

/** リポジトリに`release-develop-to-main.yml`と同名のworkflowが存在するかどうか */
export function fetchReleaseWorkflowExists(
  owner: string,
  repo: string,
  token: string,
): Promise<boolean> {
  return fetchWorkflowExists(owner, repo, RELEASE_WORKFLOW_FILE, token);
}

/**
 * 指定ブランチの`package.json`の`version`フィールドを取得する。ファイルが無ければnull。
 *
 * **ETagの条件付きGETで取る**（#5373）。リリース進捗（スマホの10〜60秒ポーリング）が
 * main・developの2本を毎回引いており、版が変わらない間も枠を消費していた。304は計上されない。
 */
export async function fetchPackageVersion(
  owner: string,
  repo: string,
  ref: string,
  token: string,
): Promise<string | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/contents/package.json?ref=${encodeURIComponent(ref)}`;
  const result = await githubFetchJsonWithEtag<{ content: string; encoding: string }>(url, token);
  if (!result.ok) {
    if (result.status === 404) return null;
    throw new GithubApiError(result.status, `GitHub API request failed: ${result.status} ${url} ${result.detail}`);
  }
  const data = result.data;
  const raw = Buffer.from(data.content, data.encoding === "base64" ? "base64" : "utf-8").toString("utf-8");
  const parsed: { version?: string } = JSON.parse(raw);
  return parsed.version ?? null;
}

/**
 * リリース通知の本文を持つファイル（#2725）。
 *
 * `reusable-release-develop-to-main.yml`がバージョンbumpのたびに書き出すファイル。**更新履歴画面を
 * 持たないアプリでも変更内容が載る唯一の置き場**なので、Push通知もここを読む（#2391）。
 */
export const RELEASE_NOTES_FILE = ".github/release-notes.md";

/** GitHub Releaseのうち、リリース通知に使う項目だけ（#2725） */
export type LatestRelease = {
  /** `v4.74.0`。**「どのリリースまで鳴らしたか」の鍵**になる */
  tagName: string;
  /** リリース名。`softprops/action-gh-release`はタグ名と同じものを入れる */
  name: string | null;
  htmlUrl: string;
  /** 公開時刻（ISO8601）。古いリリースを鳴らし直さないための判定に使う */
  publishedAt: string | null;
};

/**
 * そのリポジトリの最新リリースを1件取得する。1件も無ければnull。
 *
 * **`releases/latest`はdraftとprereleaseを除く。** リリース通知で鳴らしたいのは本番へ出た版
 * だけなので、この絞り込みがそのまま欲しい条件になる（`deploy.yml`はタグに`-`が入るときだけ
 * prereleaseとして作る）。
 *
 * **ETagの条件付きGETを通す**（`fetchLatestWorkflowRun`と同じ）。リリースは月に数回しか
 * 増えないため、巡回の大半は304になり**レート制限を消費しない**。
 */
export async function fetchLatestRelease(
  owner: string,
  repo: string,
  token: string,
): Promise<LatestRelease | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/releases/latest`;
  const result = await githubFetchJsonWithEtag<{
    tag_name?: string;
    name?: string | null;
    html_url?: string;
    published_at?: string | null;
  }>(url, token);
  if (!result.ok) {
    // 404はリリースが1件も無いリポジトリ（`vps`・`subpc`のように`tag`ジョブを持たないもの）。
    if (result.status === 404) return null;
    throw new GithubApiError(
      result.status,
      `GitHub API request failed: ${result.status} ${url} ${result.detail}`,
    );
  }
  const tagName = result.data.tag_name;
  if (!tagName) return null;
  return {
    tagName,
    name: result.data.name ?? null,
    htmlUrl: result.data.html_url ?? `https://github.com/${owner}/${repo}/releases/tag/${tagName}`,
    publishedAt: result.data.published_at ?? null,
  };
}

/**
 * リポジトリの`homepage`（アプリ本体のURL）。未設定・http(s)以外はnull。
 * リリースカードの「アプリを開く」ボタン用（#4791）。
 */
export async function fetchRepositoryHomepage(owner: string, repo: string, token: string): Promise<string | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}`;
  const result = await githubFetchJsonWithEtag<{ homepage?: string | null }>(url, token);
  if (!result.ok) {
    throw new GithubApiError(result.status, `GitHub API request failed: ${result.status} ${url} ${result.detail}`);
  }
  const homepage = result.data.homepage?.trim();
  return homepage && /^https?:\/\//.test(homepage) ? homepage : null;
}

/** リリース履歴（#2726）の1件ぶん */
export type ReleaseHistoryItem = {
  repoFullName: string;
  /** `v4.75.0` */
  tagName: string;
  name: string | null;
  htmlUrl: string;
  /** 公開時刻（ISO8601）。取れないもの（draftの取りこぼれ等）は呼び出し側で除く */
  publishedAt: string | null;
  /**
   * リリース本文。`deploy.yml`が`generate_release_notes: true`で作るため、GitHubが
   * 自動生成した「マージ済みPRタイトルの箇条書き＋Full Changelogリンク」が入る
   * （issue-deckの`更新履歴`画面が持つような日本語の要約ではない）。
   */
  body: string | null;
  /** TestFlightへ配布済みのビルド番号（#3800）。配布対象リポジトリで、配布済みのときだけ入る */
  iosDeliveredBuild?: number;
  /** iOS配布が失敗した段階（#3867）。`null`は段階を特定できなかった失敗、未定義は失敗なし */
  iosFailureStage?: string | null;
  /** iOS対応のリポジトリで、この版にTestFlightの配布済みタグが無く、失敗もしていない（配布が実行中のときは付けない） */
  iosNotDistributed?: boolean;
  /** iOS配布のワークフローが実行中で、この版の配布とみなせる（#6052。推定。配布済み・失敗の状況が無い最新の版） */
  iosDistributing?: boolean;
  /**
   * GitHub Releaseが無い版（タグから補った版。#4003）の本番デプロイの状態。
   * **未定義はReleaseのある通常の版。** 定義されている版は本番反映済みとして扱わない
   * （動作確認の対象外。`resolveReleaseCheckStatus`）。
   */
  deployState?: UnreleasedDeployState;
  /** Releaseが無い版の利用者向けの説明（その版の`.github/release-notes.md`。#4003） */
  releaseNotes?: ReleaseNotesSnapshot;
  /** Releaseが無い版で、関連PRの一覧（`body`）を取れなかった理由（#4003） */
  bodyUnavailableReason?: string;
  /** この失敗版の変更を本番へ届けた後の版（#4003） */
  recoveredBy?: string;
  /** 前の失敗版から引き継いで本番へ届けた変更（#4003）。この版自身の変更は`body` */
  carriedOver?: CarriedRelease[];
  /** この版を公開した候補（RC-n）。新方式で公開した版だけ入る（#4597）。`prNumber`は候補の物理PR（revisionをまたいで同じ） */
  releaseCandidate?: { sequence: number; revision: number; prNumber: number | null };
};

/**
 * タグ名の前方一致で参照（タグ名とそのコミット）を取る（#3800）。ページングされず1回で全件返る。
 * 失敗したときは空配列（履歴の表示を巻き込まない）。
 */
export async function fetchTagRefs(
  owner: string,
  repo: string,
  token: string,
  prefix: string,
): Promise<{ ref: string; sha: string }[]> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/git/matching-refs/tags/${prefix}`;
  const result = await githubFetchJsonWithEtag<Array<{ ref: string; object?: { sha?: string } }>>(url, token);
  if (!result.ok) return [];
  return result.data.map((item) => ({ ref: item.ref, sha: item.object?.sha ?? "" }));
}

/**
 * そのリポジトリの直近のGitHub Releaseを新しい順に最大`perPage`件取得する（#2726）。
 *
 * **`releases/latest`（`fetchLatestRelease`）と違い、draft・prereleaseも含めて返す。**
 * 呼び出し側（`selectVisibleReleaseHistory`等）でフィルタする。
 *
 * **ETagの条件付きGETを通す**（`fetchLatestRelease`と同じ）。リリースは月に数回しか増えない
 * ため、巡回の大半は304になりレート制限を消費しない。
 *
 * `page`は動作確認のフラグ（#2930）が使う。**リリースの多いリポジトリでは1ページ（20件）が
 * 数日ぶんにしかならない**（issue-deckは直近7日で22件）。対象リポジトリだけ、確認の基準時刻へ
 * 届くまでページを足して遡る（`api/repositories/release-history`）。
 */
export async function fetchRecentReleases(
  owner: string,
  repo: string,
  token: string,
  perPage = 20,
  page = 1,
): Promise<ReleaseHistoryItem[]> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/releases?per_page=${perPage}&page=${page}`;
  const result = await githubFetchJsonWithEtag<
    Array<{
      tag_name?: string;
      name?: string | null;
      html_url?: string;
      published_at?: string | null;
      draft?: boolean;
      body?: string | null;
    }>
  >(url, token);
  if (!result.ok) {
    // 404はリリースが1件も無いリポジトリ（`vps`・`subpc`のように`tag`ジョブを持たないもの）。
    if (result.status === 404) return [];
    throw new GithubApiError(
      result.status,
      `GitHub API request failed: ${result.status} ${url} ${result.detail}`,
    );
  }
  return result.data
    .filter((release) => !release.draft && release.tag_name)
    .map((release) => ({
      repoFullName: `${owner}/${repo}`,
      tagName: release.tag_name as string,
      name: release.name ?? null,
      htmlUrl: release.html_url ?? `https://github.com/${owner}/${repo}/releases/tag/${release.tag_name}`,
      publishedAt: release.published_at ?? null,
      body: release.body ?? null,
    }));
}

/** リポジトリ1件あたりの取得件数（#2726）。フリート全体でも数百件程度に収まる想定 */
export const RELEASE_HISTORY_PER_REPOSITORY_LIMIT = 20;

/**
 * 動作確認の対象リポジトリで、基準時刻（`ReleaseCheckTarget.createdAt`）へ届くまで
 * 遡ってよいページ数の上限（#2930）。
 *
 * **1ページ（20件）は、リリースの多いリポジトリでは数日ぶりにしかならない。** issue-deck自身は
 * 直近7日で22件リリースしており、1ページだと約6日ぶんしか見えない。確認を1週間サボると、
 * 未確認のカードが一覧から静かに落ち、「未確認 N件」からも消える——いちばん漏れやすい
 * ケース（放置したリリース）で機能しなくなる。
 *
 * 遡るのは対象リポジトリだけで、しかも**基準時刻より古いリリースが1件出た時点で止める**ので、
 * 対象に加えた直後は1ページで済む。ページが伸びるのは確認を溜めているあいだだけ。
 * この上限（5ページ＝100件）はissue-deckの実測で約1か月ぶんにあたる。
 */
export const RELEASE_HISTORY_MAX_PAGES_FOR_CHECK_TARGET = 5;

/**
 * 1リポジトリぶんのリリースを取る。`sinceMs`（動作確認の基準時刻）が渡されたときだけ、
 * それより古いリリースへ届くまでページを足す（上限`RELEASE_HISTORY_MAX_PAGES_FOR_CHECK_TARGET`）。
 *
 * **対象でないリポジトリは従来どおり1ページ。** 未確認のフラグが付かないので、遡っても
 * GitHub APIを余計に叩くだけになる。
 *
 * `api/repositories/release-history`（全リポジトリ横断の一覧）と
 * `api/repositories/release-history/unchecked-count`（左メニュー・フッタータブ向けの件数だけ、
 * #2951）の両方から使う共通ロジック。
 */
export async function fetchReleasesBackTo(
  owner: string,
  repo: string,
  token: string,
  sinceMs: number | undefined,
  hasReachedSince: (entries: readonly ReleaseHistoryItem[], sinceMs: number) => boolean,
): Promise<ReleaseHistoryItem[]> {
  const first = await fetchRecentReleases(owner, repo, token, RELEASE_HISTORY_PER_REPOSITORY_LIMIT);
  if (sinceMs === undefined || first.length < RELEASE_HISTORY_PER_REPOSITORY_LIMIT) return first;

  const collected = [...first];
  if (hasReachedSince(collected, sinceMs)) return collected;

  // 残りのページは並列に取る（#5214）。順に取ると1ページ約0.5秒が積み上がり、確認対象の
  // リポジトリが一覧全体を待たせる。余分に取ったページもETagで次回からは消費しない。
  const pages = await Promise.all(
    Array.from({ length: RELEASE_HISTORY_MAX_PAGES_FOR_CHECK_TARGET - 1 }, (_, index) =>
      fetchRecentReleases(owner, repo, token, RELEASE_HISTORY_PER_REPOSITORY_LIMIT, index + 2),
    ),
  );
  // 結果は順に取ったときと同じにする。一覧は公開日時の新しい順なので、基準へ届いたページで打ち切る
  for (const next of pages) {
    if (next.length === 0) break;
    collected.push(...next);
    if (next.length < RELEASE_HISTORY_PER_REPOSITORY_LIMIT || hasReachedSince(collected, sinceMs)) break;
  }
  return collected;
}

/**
 * 指定したref時点の`.github/release-notes.md`をそのまま読む。無ければnull（#2725）。
 *
 * **リリースのタグを`ref`に渡す。** そのリリースで出た版の文面が要るので、`main`の先端を
 * 読むと次のバージョンの文面を混ぜてしまう。
 */
export async function fetchReleaseNotesFile(
  owner: string,
  repo: string,
  ref: string,
  token: string,
): Promise<string | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/contents/${RELEASE_NOTES_FILE}?ref=${encodeURIComponent(ref)}`;
  const res = await githubFetch(url, token);
  if (res.status === 404) return null;
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  const data: { content?: string; encoding?: string } = await res.json();
  if (!data.content) return null;
  return Buffer.from(data.content, data.encoding === "base64" ? "base64" : "utf-8").toString("utf-8");
}

export type GithubApiPullRequest = {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  head: { ref: string; sha: string };
  /** GitHubの一覧応答は常に返す。検証記録の対象（mainの先端）の照合に使う（#4238） */
  base?: { ref: string; sha: string };
  /**
   * ドラフトか。GitHubの一覧応答は常に返す。draftのPRはPR一覧（ブランチ画面）がチェックを読まないため、
   * 通知側もそれに揃えるのに使う（#4916）
   */
  draft?: boolean;
  /** GraphQLのNode ID。同期PRのAuto-mergeの有効化・解除（#5146）に使う */
  node_id?: string;
  /** Auto-mergeが有効ならオブジェクト、無効ならnull（#5146）。誰が有効にしたかを`enabled_by`で見る */
  auto_merge?: { enabled_by?: { login?: string; type?: string } | null } | null;
  /** 最後に更新された時刻。一覧応答は常に返す（自動公開が止まった作業PRを作業中から外すのに使う。#6252） */
  updated_at?: string;
};

/**
 * リリースPRのheadより後にdevelopへ入った変更（#3014）。作り直しボタンの可否と、確認
 * ダイアログの「新たに含まれる変更」に使う。compareは1回で、リリースPRが開いている間だけ呼ぶ。
 */
export async function fetchReleaseRebuildCandidate(
  owner: string,
  repo: string,
  releaseHeadSha: string,
  token: string,
  /** 比較の終点。既定は`develop`の先端。候補の作成（#4495）は固定したSHAを渡し、作成中に入った変更を混ぜない */
  target = "develop",
): Promise<ReleaseRebuildCandidate> {
  // compareは1ページ最大250件で、リリースPRが長く開いていると超える（#4422。351件の実例）。
  // 全ページを読む。途中のページが失敗したら例外にし、欠けた一覧を「候補なし」と見せない
  const commits: CompareCommit[] = [];
  let complete = false;
  for (let page = 1; page <= REBUILD_COMPARE_MAX_PAGES; page++) {
    const url = `${GITHUB_API}/repos/${owner}/${repo}/compare/${releaseHeadSha}...${target}?per_page=100&page=${page}`;
    const res = await githubFetch(url, token);
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
    }
    const data: { commits?: CompareCommit[]; total_commits?: number } = await res.json();
    const batch = data.commits ?? [];
    commits.push(...batch);
    if (batch.length === 0 || (typeof data.total_commits === "number" ? commits.length >= data.total_commits : batch.length < 100)) {
      complete = true;
      break;
    }
  }
  const candidate = buildRebuildCandidate(commits, complete);
  // 件名の名前だけでは旧形式のリリースPRを見分けきれないので、実際のbaseがdevelopのPRに絞る
  const verified: ReleaseRebuildCandidate["pullRequests"] = [];
  const queue = [...candidate.pullRequests];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let pr = queue.shift(); pr; pr = queue.shift()) {
        const actual = await fetchPullRequestForRebuild(owner, repo, pr.number, token);
        if (actual && actual.base.ref === "develop" && !isReleaseBranch(actual.head.ref)) verified.push(pr);
      }
    }),
  );
  return { ...candidate, pullRequests: verified.sort((a, b) => a.number - b.number) };
}

const REBUILD_COMPARE_MAX_PAGES = 100;

/**
 * ブランチを削除する（#3014。作り直しで閉じたリリースPRの凍結ブランチ）。
 * 既に無い（422/404）ときは成功として扱う——消したい状態には既になっている。
 */
export async function deleteBranch(
  owner: string,
  repo: string,
  branch: string,
  token: string,
): Promise<void> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/git/refs/heads/${branch}`;
  const res = await githubFetch(url, token, { method: "DELETE" });
  if (!res.ok && res.status !== 404 && res.status !== 422) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
}

/**
 * 指定ブランチをbaseとするopenなPull Requestの一覧を取得する。
 *
 * **ETagの条件付きGETで取る**（#5373）。リリース状況の一括確認（全リポジトリ×develop・main）・
 * リリース進捗・本番マージ待ちの巡回が繰り返し引くため、PRが動かない間は304で枠を消費しない。
 * **返す配列はキャッシュと同じ実体なので、呼び出し側で書き換えない**（`githubFetchJsonWithEtag`）。
 */
export async function fetchOpenPullRequestsForBase(
  owner: string,
  repo: string,
  base: string,
  token: string,
): Promise<GithubApiPullRequest[]> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/pulls?base=${encodeURIComponent(base)}&state=open&per_page=30`;
  const result = await githubFetchJsonWithEtag<GithubApiPullRequest[]>(url, token);
  if (!result.ok) {
    throw new GithubApiError(result.status, `GitHub API request failed: ${result.status} ${url} ${result.detail}`);
  }
  return result.data;
}

/** 指定ブランチをbaseとする閉じたPull Requestを、更新の新しい順に最大30件（#4641。マージ済みの同期PRを探す） */
export async function fetchRecentClosedPullRequestsForBase(
  owner: string,
  repo: string,
  base: string,
  token: string,
): Promise<(GithubApiPullRequest & { merged_at: string | null })[]> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/pulls?base=${encodeURIComponent(base)}&state=closed&sort=updated&direction=desc&per_page=30`;
  const res = await githubFetch(url, token);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  return res.json();
}

/**
 * ブランチを作る（#4641。mainの先端から切る同期PRのhead）。書き方は本番復旧PRのブランチ作成
 * （`deploy-recovery-api.ts`）に揃える。**同名のブランチが既にあれば作らず`exists`を返す**（巡回の重複で増やさない）
 */
export async function createBranchRef(owner: string, repo: string, branch: string, sha: string, token: string): Promise<"created" | "exists"> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/git/refs`;
  const res = await githubFetch(url, token, { method: "POST", body: { ref: `refs/heads/${branch}`, sha } });
  if (res.ok) return "created";
  const detail = await res.text().catch(() => "");
  if (res.status === 422 && /already exists/i.test(detail)) return "exists";
  throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
}

/**
 * リリースworkflowのcallerが、PRを選んだ作り直し（`rebuild_selection` input。#4335）を受け付けるか。
 * **developにあるcallerの定義を読んで決める。** 配布先は参照タグとcallerを更新するまで受け付けず、
 * 受け付けないcallerへinputを送ると422で落ちる。読めなければ受け付けないものとして扱う（従来の作り直しになる）
 */
export async function releaseCallerSupportsSelection(owner: string, repo: string, token: string): Promise<boolean> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/contents/.github/workflows/${RELEASE_WORKFLOW_FILE}?ref=develop`;
  const res = await githubFetch(url, token);
  if (!res.ok) return false;
  const data: { content?: string; encoding?: string } = await res.json().catch(() => ({}));
  if (!data.content) return false;
  const text = Buffer.from(data.content, data.encoding === "base64" ? "base64" : "utf-8").toString("utf-8");
  return /^\s+rebuild_selection:/m.test(text) && text.includes("rebuild-selection:");
}

export type ReleaseCallerFetch =
  | { kind: "found"; text: string }
  /** developにcallerのファイルが無い（404）。権限や通信の失敗とは区別する（#5250） */
  | { kind: "missing" }
  | { kind: "error"; status: number | null; /** 403・429の原因（#5366） */ cause?: string };

/** developにあるリリースworkflowのcallerの取得結果。「無い」と「読めなかった」を分ける（#5250） */
export function fetchReleaseCaller(owner: string, repo: string, token: string): Promise<ReleaseCallerFetch> {
  return fetchRepositoryFileText(owner, repo, `.github/workflows/${RELEASE_WORKFLOW_FILE}`, "develop", token);
}

/** 指定refにあるファイルの本文。「無い」（404）と「読めなかった」を分ける */
export async function fetchRepositoryFileText(owner: string, repo: string, path: string, ref: string, token: string): Promise<ReleaseCallerFetch> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`;
  let res: Response;
  try {
    res = await githubFetch(url, token);
  } catch {
    return { kind: "error", status: null };
  }
  if (res.status === 404) return { kind: "missing" };
  if (!res.ok) {
    if (res.status !== 403 && res.status !== 429) return { kind: "error", status: res.status };
    const body = await res.text().catch(() => "");
    const cause = classifyGithubForbidden(body, {
      rateLimitRemaining: res.headers.get("x-ratelimit-remaining"),
      rateLimitReset: res.headers.get("x-ratelimit-reset"),
      retryAfter: res.headers.get("retry-after"),
    });
    return { kind: "error", status: res.status, cause: describeGithubStatus(res.status, cause) };
  }
  const data: { content?: string; encoding?: string } = await res.json().catch(() => ({}));
  if (!data.content) return { kind: "error", status: res.status };
  return { kind: "found", text: Buffer.from(data.content, data.encoding === "base64" ? "base64" : "utf-8").toString("utf-8") };
}

/** developにあるリリースworkflowのcallerの本文（#4495の対応判定用）。読めなければnull */
export async function fetchReleaseCallerText(owner: string, repo: string, token: string): Promise<string | null> {
  const result = await fetchReleaseCaller(owner, repo, token);
  return result.kind === "found" ? result.text : null;
}

/** ブランチの先端SHA。無ければnull */
export async function fetchBranchHeadSha(owner: string, repo: string, branch: string, token: string): Promise<string | null> {
  // ETagの条件付きGET（#5382）。developとmainの同期確認が全リポジトリを数分おきに確かめるため、
  // 先端が動かない間は304で枠を消費しない
  const result = await githubFetchJsonWithEtag<{ object?: { sha?: string } } | null>(
    `${GITHUB_API}/repos/${owner}/${repo}/git/ref/heads/${branch}`,
    token,
  );
  if (!result.ok) {
    if (result.status === 404) return null;
    throw new GithubApiError(result.status, `GitHub API request failed: ${result.status} ${branch} ${result.detail}`);
  }
  return result.data?.object?.sha ?? null;
}

/** コミットのメッセージと親（#4495。旧方式の候補の先端が版上げのコミットかを確かめる） */
export async function fetchCommitSummary(
  owner: string,
  repo: string,
  sha: string,
  token: string,
): Promise<{ message: string; parents: string[] }> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/git/commits/${sha}`;
  const res = await githubFetch(url, token);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  const data: { message?: string; parents?: { sha: string }[] } = await res.json();
  return { message: data.message ?? "", parents: (data.parents ?? []).map((p) => p.sha) };
}

/** コミットを誰が作ったか（作者・コミッターのGitHubログインと署名の検証結果）と親（#6434） */
export async function fetchCommitProvenance(
  owner: string,
  repo: string,
  sha: string,
  token: string,
): Promise<{ parents: string[]; authorLogin: string | null; committerLogin: string | null; verified: boolean }> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/commits/${sha}?per_page=1`;
  const res = await githubFetch(url, token);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  const data: {
    parents?: { sha: string }[];
    author?: { login?: string } | null;
    committer?: { login?: string } | null;
    commit?: { verification?: { verified?: boolean } };
  } = await res.json();
  return {
    parents: (data.parents ?? []).map((p) => p.sha),
    authorLogin: data.author?.login ?? null,
    committerLogin: data.committer?.login ?? null,
    verified: data.commit?.verification?.verified === true,
  };
}

/**
 * リリースworkflowを候補管理（#4495）の要求で起動する。`candidate_request`だけを送り、版の上げ幅などは送らない
 * （候補の作成・更新では正式版を上げない）。対応していないcallerへ送ると422になるので、呼び出し側は
 * `parseRcCallerSupport`で確かめてから呼ぶ
 */
export async function dispatchReleaseCandidateWorkflow(owner: string, repo: string, token: string, candidateRequest: string): Promise<void> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${RELEASE_WORKFLOW_FILE}/dispatches`;
  const res = await githubFetch(url, token, {
    method: "POST",
    body: { ref: "develop", inputs: { candidate_request: candidateRequest } },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
}

/** PRを選んだ作り直しで、選んだPRを検証するための取得結果（#4335） */
export type GithubApiMergedPullRequest = {
  number: number;
  title: string;
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
  merge_commit_sha: string | null;
  base: { ref: string };
  head: { ref: string; sha: string };
};

/** PR1件を取る。無ければnull */
export async function fetchPullRequestForRebuild(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<GithubApiMergedPullRequest | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/pulls/${number}`;
  // ETagの条件付きGET（#5382）。修正系列の巡回が候補内の全PRを毎回確かめるため、変化の無いPR（大半はマージ済み）は304で枠を消費しない
  const result = await githubFetchJsonWithEtag<GithubApiMergedPullRequest>(url, token);
  if (!result.ok) {
    if (result.status === 404) return null;
    throw new GithubApiError(result.status, `GitHub API request failed: ${result.status} ${url} ${result.detail}`);
  }
  // 本文はキャッシュと同じ実体なので、呼び出し側が書き換えても残らないよう写す
  return structuredClone(result.data);
}

/** `ancestor`が`descendant`の祖先（または同一）か。compareの`status`で判定する */
export async function isAncestorCommit(
  owner: string,
  repo: string,
  ancestor: string,
  descendant: string,
  token: string,
): Promise<boolean> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/compare/${ancestor}...${descendant}?per_page=1`;
  // SHA同士の祖先関係は変わらない（#5382。修正系列の巡回が同じ組を毎回確かめていた）
  const memoizable = isCommitSha(ancestor) && isCommitSha(descendant);
  const memoized = memoizable ? ancestryMemo.get(url) : undefined;
  if (memoized !== undefined) return memoized;
  const res = await githubFetch(url, token);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  const data: { status?: string } = await res.json();
  const isAncestor = data.status === "ahead" || data.status === "identical";
  if (memoizable) ancestryMemo.set(url, isAncestor);
  return isAncestor;
}

const ancestryMemo = new ImmutableMemo<boolean>(500);

/** テスト用: SHA同士の祖先関係のメモを空にする */
export function clearAncestryMemoForTest(): void {
  ancestryMemo.clear();
}

/** 修正PR（develop向け）の取得結果。マージ・クローズの判定に使う（#4317） */
export type GithubApiPullRequestByHead = GithubApiPullRequest & {
  state: "open" | "closed";
  merged_at: string | null;
  merge_commit_sha?: string | null;
  base: { ref: string; sha: string };
};

/**
 * ブランチ名（`issue-<番号>`）をheadに持つ、baseへのPRを新しい順に返す（#4317）。
 * 修正Issueのブランチ名からPRを引くのに使う。
 */
export async function fetchPullRequestsByHead(
  owner: string,
  repo: string,
  branch: string,
  base: string,
  token: string,
): Promise<GithubApiPullRequestByHead[]> {
  const head = encodeURIComponent(`${owner}:${branch}`);
  const url = `${GITHUB_API}/repos/${owner}/${repo}/pulls?head=${head}&base=${encodeURIComponent(base)}&state=all&per_page=10`;
  const res = await githubFetch(url, token);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  return res.json();
}

export type ReleaseWorkflowRun = {
  /**
   * runのid（#2236）。**同じ失敗で二重にIssueを起票しないための鍵**として使う。
   * `deploy-retry.yml`の再実行は新しいrunを作らずattemptを増やすだけなので、
   * 「1回の失敗」をこの値で数えられる。
   */
  id: number;
  /** queued | in_progress | completed など */
  status: string;
  /** success | failure | cancelled | null（未完了時） */
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
  /**
   * この実行を起こしたイベント（`push` | `workflow_dispatch` など。#2020）。
   *
   * **`deploy.yml`の実行が「リリースの本番反映」なのか「手動の出し直し」なのかは、これでしか
   * 区別できない。** mainへのpushで走ったものだけがその版を本番へ出した実行で、
   * `workflow_dispatch`は既に出ている版を出し直しているだけ。混ぜると、出し直しが走っている間や
   * 失敗したときに、すでに本番へ出ている版まで「まだ本番に出ていない」表示に戻る。
   */
  event: string;
  /**
   * この実行が何回目の試行か（初回は1。#2134）。
   *
   * `deploy-retry.yml`は失敗を1回だけ自動で再実行するが、**再実行は新しいrunを作らず同じrunの
   * attemptを増やす**ため、`createdAt`も`event`も初回のまま変わらない。「自動で再実行された」
   * ことを画面で言える材料はこれだけになる。上限が1回であることの根拠も同じ値
   * （`reusable-deploy-retry.yml`は`run_attempt == 1`のときしか再実行しない）。
   */
  runAttempt: number;
  /**
   * この実行が最後に動いた時刻（ISO8601。#2236）。
   *
   * **失敗してからどれだけ経ったかは、これでしか分からない。** `createdAt`は最初に
   * キューされた時刻なので、`deploy-retry.yml`が再実行したぶんの経過時間が入らない。
   * デプロイ失敗の自動起票は「失敗のまま一定時間が過ぎたか」で判定するため、この値を見る。
   */
  updatedAt: string;
};

/**
 * 最新の実行を1件だけ取る。**ETagの条件付きGETを通す**（#1579）。
 *
 * この取得はリリース進捗のポーリング（`/api/repositories/release`・`release-pending-merges`）と、
 * 「ブランチとPRの流れ」画面のデプロイ状況（`/api/branch-flow/deploy`）から繰り返し呼ばれる。
 * 実行が進んでいない間は304が返り、その分は**GitHubのレート制限を消費しない**（`conditional-request.ts`）。
 *
 * 共有ワークフローの配布（`src/lib/github/workflow-tags.ts`）も同じ理由でここを使う。
 * リリースとは無関係だが、「最新のrunを1件だけ、条件付きGETで取る」という形が同じため
 * 実装を分けない（#1602）。
 */
export async function fetchLatestWorkflowRun(
  owner: string,
  repo: string,
  workflowFile: string,
  token: string,
  query?: string,
): Promise<ReleaseWorkflowRun | null> {
  const qs = query ? `&${query}` : "";
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${workflowFile}/runs?per_page=1${qs}`;
  const result = await githubFetchJsonWithEtag<{
    workflow_runs?: Array<{
      id?: number;
      status: string;
      conclusion: string | null;
      html_url: string;
      created_at: string;
      updated_at?: string;
      event: string;
      run_attempt?: number;
    }>;
  }>(url, token);
  if (!result.ok) {
    if (result.status === 404) return null;
    throw new GithubApiError(
      result.status,
      `GitHub API request failed: ${result.status} ${url} ${result.detail}`,
    );
  }
  const run = result.data.workflow_runs?.[0];
  if (!run) return null;
  return {
    id: run.id ?? 0,
    status: run.status,
    conclusion: run.conclusion ?? null,
    htmlUrl: run.html_url,
    createdAt: run.created_at,
    // 取れなかったときは`created_at`で代用する。**「まだ新しい」側へ倒す**——古い側へ
    // 倒すと、経過時間で判定するデプロイ失敗の起票（#2236）が実際より早く走ってしまう。
    updatedAt: run.updated_at ?? run.created_at,
    event: run.event,
    // 取れなかったときは初回（1）として扱う。**「自動で再実行された」と言い切れるのは
    // 2以上を実際に見たときだけ**で、欠けている値から推測して印を付けない（#2134）。
    runAttempt: run.run_attempt ?? 1,
  };
}

/** `release-develop-to-main.yml`の最新の実行（run）を1件取得する。無ければnull */
export async function fetchLatestReleaseWorkflowRun(
  owner: string,
  repo: string,
  token: string,
): Promise<ReleaseWorkflowRun | null> {
  return fetchLatestWorkflowRun(owner, repo, RELEASE_WORKFLOW_FILE, token);
}

/**
 * リリースworkflowが今まさに動いている（受付済み・キュー待ち・実行中）かを、GitHubの実状態で返す（#4599）。
 * 開始操作の二重起動を、画面ではなくAPIの手前で止めるための材料。**時刻からは推定しない。**
 * 取得できないときは例外を投げる（呼び出し側が「状態不明」として扱う）。
 */
export async function fetchReleaseWorkflowActive(owner: string, repo: string, token: string): Promise<boolean> {
  for (const status of ["queued", "in_progress"]) {
    const run = await fetchLatestWorkflowRun(owner, repo, RELEASE_WORKFLOW_FILE, token, `status=${status}`);
    if (run !== null) return true;
  }
  return false;
}

/**
 * リリースworkflowの`workflow_dispatch`で起動されたrunを、`since`以降に作られたものについて新しい順に返す（#5330）。
 * 候補の作成・取り込みのdispatchが起動失敗・キュー滞留していないかを観測するための取得。取得できなければ例外
 */
export async function fetchReleaseDispatchRuns(
  owner: string,
  repo: string,
  token: string,
  since: Date,
): Promise<{ id: number; status: string; conclusion: string | null; htmlUrl: string; createdAt: string; displayTitle: string | null }[]> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${RELEASE_WORKFLOW_FILE}/runs?event=workflow_dispatch&per_page=20`;
  const res = await githubFetch(url, token);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  const data: { workflow_runs?: Array<{ id: number; status: string; conclusion: string | null; html_url: string; created_at: string; display_title?: string | null }> } = await res.json();
  return (data.workflow_runs ?? [])
    .filter((r) => Date.parse(r.created_at) >= since.getTime() - 60_000)
    .map((r) => ({ id: r.id, status: r.status, conclusion: r.conclusion ?? null, htmlUrl: r.html_url, createdAt: r.created_at, displayTitle: r.display_title ?? null }));
}

/**
 * mainブランチ上の`deploy.yml`（本番デプロイ）の最新の実行（run）を1件取得する。無ければnull。
 * mainへのマージ後にこのrunを追うことで、デプロイまで成功したかを見届けられるようにする(#392)。
 */
export async function fetchLatestDeployWorkflowRun(
  owner: string,
  repo: string,
  token: string,
): Promise<ReleaseWorkflowRun | null> {
  return fetchLatestWorkflowRun(owner, repo, DEPLOY_WORKFLOW_FILE, token, "branch=main");
}

/**
 * `deploy.yml`の直近の実行を、どのコミットに対して走ったのかまで含めて取得する（#2703）。
 *
 * **`fetchLatestWorkflowRun`では足りない。** あちらは「最新1件が成功したか」を見るための
 * 取得で、`head_sha`も`head_branch`も落としている。こちらが答えたいのは
 * **「このマージコミットに対する実行が作られたか」**——GitHubがマージのイベントを配送し損ね、
 * 実行が1件も作られなかったことを検知するため（myroom#315）。
 *
 * **ETagの条件付きGETは通さない。** 見たいのは「増えたかどうか」そのもので、304で
 * 「変わっていない」と返ってくるのは待っている間ずっと続く（それが検知したい状態）。
 * 呼ぶのはマージ直後の見張りが残っている間だけなので、消費するのはその数回に限られる。
 *
 * `branch`で絞らないのは、手動デプロイがmain以外のrefから起動されていることがあるため。
 * どのrefで走ったかは`headBranch`で呼び出し側が判定する。
 */
export type DeployWorkflowRunRef = {
  id: number;
  htmlUrl: string;
  createdAt: string;
  /** push | workflow_dispatch など */
  event: string;
  /** この実行が対象にしたコミットのSHA */
  headSha: string;
  /** この実行が走ったブランチ。取れなければnull */
  headBranch: string | null;
  /**
   * `headSha`のコミットが指すtreeのSHA。取れなければnull。
   *
   * **別のrefから起動された手動デプロイは`headSha`が一致しない**（マージコミットではなく
   * そのrefの先端を指すため）が、中身が同じならtreeは一致する。SHAだけで照合すると、
   * 既に同じ内容が出ているのに起動し直すことになる。
   */
  headTreeSha: string | null;
};

export async function fetchRecentDeployWorkflowRuns(
  owner: string,
  repo: string,
  token: string,
  perPage = 10,
): Promise<DeployWorkflowRunRef[]> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${DEPLOY_WORKFLOW_FILE}/runs?per_page=${perPage}`;
  const res = await githubFetch(url, token);
  // ワークフローそのものが無いリポジトリは「実行が1件も無い」ではなく呼び出し側で
  // 対象外にするが、ここまで来てしまったら空で返す（起動し直しの判断は別途行う）。
  if (res.status === 404) return [];
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  const data: {
    workflow_runs?: Array<{
      id?: number;
      html_url?: string;
      created_at?: string;
      event?: string;
      head_sha?: string;
      head_branch?: string | null;
      head_commit?: { tree_id?: string | null } | null;
    }>;
  } = await res.json().catch(() => ({}));
  return (data.workflow_runs ?? []).map((run) => ({
    id: run.id ?? 0,
    htmlUrl: run.html_url ?? "",
    createdAt: run.created_at ?? "",
    event: run.event ?? "",
    headSha: run.head_sha ?? "",
    headBranch: run.head_branch ?? null,
    headTreeSha: run.head_commit?.tree_id ?? null,
  }));
}

/**
 * コミットが指すtreeのSHAを返す。取れなければnull（#2703）。
 *
 * 起動し直す直前の最後の照合にしか使わない。**「実行が作られていない」と判断してから
 * 1回だけ**呼ぶので、平常時はまったく消費しない。
 */
export async function fetchCommitTreeSha(
  owner: string,
  repo: string,
  sha: string,
  token: string,
): Promise<string | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}`;
  const res = await githubFetch(url, token);
  if (!res.ok) return null;
  const data: { commit?: { tree?: { sha?: string } } } = await res.json().catch(() => ({}));
  return data.commit?.tree?.sha ?? null;
}

/**
 * 1つのrunで失敗したジョブの名前を返す（#2236）。
 *
 * デプロイ失敗のIssueに「どこで落ちたか」を書くためだけに使う。**起票する直前にしか
 * 呼ばない**——巡回のたびに呼ぶと、失敗が続いている間ずっとレート制限を消費し続けるため。
 *
 * 取れなかったとき（権限不足・`startup_failure`でジョブが1件も無い）は空配列を返す。
 * その場合はIssueの本文からジョブ名の行が消えるだけで、起票そのものは止めない
 * （**失敗を知らせることの方が、内訳より優先する**）。
 */
export async function fetchFailedJobNames(
  owner: string,
  repo: string,
  runId: number,
  token: string,
): Promise<string[]> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100&filter=latest`;
  const res = await githubFetch(url, token);
  if (!res.ok) return [];
  const data: { jobs?: Array<{ name?: unknown; conclusion?: unknown }> } = await res
    .json()
    .catch(() => ({}));
  return (data.jobs ?? [])
    .filter((job) => job.conclusion === "failure" || job.conclusion === "timed_out")
    .map((job) => job.name)
    .filter((name): name is string => typeof name === "string");
}

/** CIの集約状態。`unknown`は権限不足やチェック未検出で判定できないことを表す */
export type CiState = "pending" | "success" | "failure" | "unknown";

type CheckRun = { status: string; conclusion: string | null };

/** チェックとして「通った」とみなすconclusion */
const PASSABLE_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/**
 * check-runsの集合からCI状態を決める。**未完了が1つでもあれば`pending`が最優先**で、
 * 失敗より先に判定する（実行中に落ちているものがあっても、まだ確定していないため）。
 */
export function resolveCiStateFromCheckRuns(runs: CheckRun[]): CiState {
  if (runs.length === 0) return "unknown";
  if (runs.some((r) => r.status !== "completed")) return "pending";
  if (runs.some((r) => !r.conclusion || !PASSABLE_CONCLUSIONS.has(r.conclusion))) return "failure";
  return "success";
}

/**
 * GitHub自身の集約結果（`statusCheckRollup.state`）を`CiState`へ写す。チェックが100件を
 * 超えていて1件ずつ見られなかったときだけ使う。
 */
function ciStateFromRollupState(state: string | null): CiState {
  if (state === "success") return "success";
  if (state === "pending" || state === "expected") return "pending";
  if (state === "failure" || state === "error") return "failure";
  return "unknown";
}

/**
 * 指定ref（ブランチ名/SHA）のチェックを集約したCI状態を返す。
 * `Checks: read`権限が無い等で取得に失敗した場合は例外を投げず`unknown`を返す（進捗表示は
 * あくまで補助情報のため、CI状態が取れなくてもマージ用URL自体は表示できるようにする）。
 *
 * **GitHubがそのコミットのChecksとして数えるものだけを見る**（`lib/github/check-rollup.ts`）。
 * RESTの`/commits/{sha}/check-runs`はSHAに紐づくジョブを分け隔てなく返すため、無人実行の
 * ワークフロー（`issues`・`issue_comment`・`workflow_dispatch`・`workflow_run`・`schedule`起動）
 * まで混ざり、GitHubの画面ではCI成功・マージ可能なのにissue-deckだけ「CI失敗」「CI実行中」に
 * なっていた（#1578）。
 */
export async function fetchRefCiState(
  owner: string,
  repo: string,
  ref: string,
  token: string,
): Promise<CiState> {
  return (await fetchRefCheckState(owner, repo, ref, token)).ciState;
}

/** ref1件ぶんのCI状態と、自動マージ可否の判定の進み具合（#1968） */
export type RefCheckState = {
  ciState: CiState;
  mergeJudgement: MergeJudgement;
};

/**
 * 指定refのCI状態と、自動マージ可否の判定の進み具合を**同じ1回のクエリで**返す（#1968）。
 *
 * 判定の進み具合（`claude-review-develop.yml`のcheck-run）はCI状態の集約から外れている
 * （#1799）ため、CI状態だけを見ていると「判定が走っている最中でもCI通過」に見える。
 * 同じ`statusCheckRollup`から取り出せるので、これを足してもGitHub APIの消費は増えない。
 */
export async function fetchRefCheckState(
  owner: string,
  repo: string,
  ref: string,
  token: string,
): Promise<RefCheckState> {
  const rollup = await fetchCheckRollup(owner, repo, ref, token);
  return {
    ciState: toCiState(rollup),
    mergeJudgement: rollup?.mergeJudgement ?? MERGE_JUDGEMENT_UNKNOWN,
  };
}

/**
 * draftのリリース候補・バンプPRに使うチェック状態（#4916）。**draftのPRのチェックは読まない。**
 *
 * PR一覧（ブランチ画面の「mainへマージ待ち」もここから決まる）はdraftのチェックを取りに行かず
 * `unknown`のまま扱う（`pull-request-list-fetch.ts`の`fetchCiStates`）。通知ベル・Push通知だけが
 * ブランチ名で直接チェックを引くと、正式バンプ前の新方式候補（`release-rc/<番号>`）で想定どおりに
 * 落ちる`version-tag-check`（版がまだmainと同じ）を拾い、ブランチ画面が「mainへマージ待ち」の
 * ときに通知だけが赤の「チェック失敗」になっていた。取得経路の違いで判定が割れないよう、こちらも
 * 読まない側へ揃える。
 */
export const DRAFT_PULL_REQUEST_CHECK_STATE: RefCheckState = {
  ciState: "unknown",
  mergeJudgement: MERGE_JUDGEMENT_UNKNOWN,
};

/** チェック集約から`CiState`を決める。取得できていなければ`unknown` */
function toCiState(rollup: CheckRollup | null): CiState {
  if (!rollup) return "unknown";
  // 100件を超えるrefでは1件ずつ見られないため、GitHubの集約値をそのまま使う。
  if (!rollup.checks) return ciStateFromRollupState(rollup.state);
  return resolveCiStateFromCheckRuns(rollup.checks);
}

/** PR1件ぶんのCI状態とコンフリクト有無（#1742） */
export type PullRequestCiState = {
  ciState: CiState;
  /** `true`＝マージ可能・`false`＝コンフリクトあり・`null`＝GitHubが判定中または取得できず */
  mergeable: boolean | null;
  /** 自動マージ可否の判定（`claude-review-develop.yml`）の進み具合（#1968） */
  mergeJudgement: MergeJudgement;
  /** CIの内訳を開くためのrun id（#2777）。読めなければnull */
  ciRunId: number | null;
  /** CIの内訳に並べるチェック一覧（#2777）。CI状態と同じ母集団 */
  ciChecks: RollupCiCheck[];
  /**
   * iOS事前検証の要約（#4140）。`includeIosPrecheck`で引いたときだけ入りうる。
   * 引いていない・対象外ならnullか未定義
   */
  iosPrecheck?: IosPrecheckSummary | null;
};

/**
 * マージ待ちPRのCI状態とコンフリクト有無を**1回のGraphQL**で取得する（#1742）。
 *
 * `mergeable`はGitHub側が非同期に計算するため、判定が終わるまでは`null`が返る。
 * 「判定前イコールコンフリクトなし」ではないので、呼び出し側は`false`のときだけ
 * コンフリクトとして扱う（`repairKindsFor`）。
 *
 * PR番号が手元にある経路（PR一覧・リリース進捗）はこちらを使い、番号を持たない経路
 * （developブランチそのもののCI状態など）は`fetchRefCiState`を使う。
 */
export async function fetchPullRequestCiState(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<PullRequestCiState> {
  const { rollup, mergeable } = await fetchPullRequestRollup(owner, repo, number, token);
  return {
    ciState: toCiState(rollup),
    mergeable,
    mergeJudgement: rollup?.mergeJudgement ?? MERGE_JUDGEMENT_UNKNOWN,
    ciRunId: rollup?.ciRunId ?? null,
    ciChecks: rollup?.ciChecks ?? [],
  };
}

/** 取得できなかったPRの値。CI状態・判定の進み具合は`unknown`、コンフリクトは判定できずnull */
export const UNKNOWN_PULL_REQUEST_CI_STATE: PullRequestCiState = {
  ciState: "unknown",
  mergeable: null,
  mergeJudgement: MERGE_JUDGEMENT_UNKNOWN,
  ciRunId: null,
  ciChecks: [],
};

/**
 * 複数PRのCI状態とコンフリクト有無を、**PR件数によらず少ない回数の**GraphQLで取得する（#1962）。
 *
 * PR一覧のように対象が何件になるか分からない経路はこちらを使う。1件ずつ`fetchPullRequestCiState`を
 * 呼ぶと消費がPR件数に比例し、10秒間隔の自動更新と合わせるとレート制限に触れる。
 *
 * 返すのは`pullRequestRollupKey()`をキーにしたMapで、**取得できなかったPRはキーごと落とす**。
 * 呼び出し側は`?? UNKNOWN_PULL_REQUEST_CI_STATE`で未取得へ縮退させる。
 *
 * トークンはinstallation単位なので、渡してよいのは同じinstallationのPRだけ。
 */
export async function fetchPullRequestCiStates(
  targets: PullRequestRollupTarget[],
  token: string,
  options: PullRequestRollupOptions = {},
): Promise<Map<string, PullRequestCiState>> {
  const rollups = await fetchPullRequestRollups(targets, token, options);
  return new Map(
    [...rollups].map(([key, { rollup, mergeable, iosPrecheck }]) => [
      key,
      {
        ciState: toCiState(rollup),
        mergeable,
        mergeJudgement: rollup?.mergeJudgement ?? MERGE_JUDGEMENT_UNKNOWN,
        ciRunId: rollup?.ciRunId ?? null,
        ciChecks: rollup?.ciChecks ?? [],
        iosPrecheck,
      },
    ]),
  );
}

/**
 * 「Release develop to main」workflowをdevelopブランチを対象に手動起動する。
 *
 * `bumpKind`を渡すとバージョンの上げ幅を`bump_kind` inputとして指定する（#1548）。
 * **未指定のときはinputそのものを送らない。** `bump_kind`を持たない世代のcallerを置いている
 * リポジトリでも、従来どおり（自動判定での起動）動き続ける必要があるため。指定した場合に
 * そうしたリポジトリを叩くとGitHubが422（`Unexpected inputs provided`）を返し、
 * 呼び出し側がそれを`bump_kind_unsupported`として画面へ伝える。
 * `allowFailedDeploy`は失敗した本番デプロイを確認した手動起動だけに送る（#3912）。
 */
export async function dispatchReleaseWorkflow(
  owner: string,
  repo: string,
  token: string,
  bumpKind?: BumpKind,
  allowFailedDeploy = false,
  /**
   * 「修正を入れて作り直す」で元の候補へ足すPRの指定（#4335。`rebuild_selection` input）。
   * 対応していないcallerへ送ると422になるので、呼び出し側は`releaseCallerSupportsSelection`で確かめてから渡す
   */
  rebuildSelection?: string,
): Promise<void> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${RELEASE_WORKFLOW_FILE}/dispatches`;
  const res = await githubFetch(url, token, {
    method: "POST",
    body: {
      ref: "develop",
      ...(bumpKind || allowFailedDeploy || rebuildSelection
        ? {
            inputs: {
              ...(bumpKind ? { bump_kind: bumpKind } : {}),
              ...(allowFailedDeploy ? { allow_failed_deploy: "true" } : {}),
              ...(rebuildSelection ? { rebuild_selection: rebuildSelection } : {}),
            },
          }
        : {}),
    },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
}

/**
 * リリースworkflowを公開準備（#4496）の要求で起動する。`finalize_request`だけを送る。
 * 対応していないcallerへ送ると422になるので、呼び出し側は`parseFinalizeCallerSupport`で確かめてから呼ぶ
 */
export async function dispatchReleaseFinalizeWorkflow(owner: string, repo: string, token: string, finalizeRequest: string): Promise<void> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${RELEASE_WORKFLOW_FILE}/dispatches`;
  const res = await githubFetch(url, token, {
    method: "POST",
    body: { ref: "develop", inputs: { finalize_request: finalizeRequest } },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
}

/**
 * 本番デプロイworkflow（`deploy.yml`）をmainブランチに対して手動起動する（#2020）。
 *
 * **inputは送らない。** 各リポジトリの`deploy.yml`は`workflow_dispatch:`をinput無しで
 * 書いており、送るとGitHubが422（`Unexpected inputs provided`）で落とす。
 * `main`をそのまま出し直すだけの操作なので、指定するものも無い。
 *
 * `workflow_dispatch`そのものを書いていないリポジトリでも422になる（`guchi-apps/portfolio`）。
 * ファイルの有無からは区別できないため、呼び出し側が422を専用の文言へ振り分ける。
 */
export async function dispatchDeployWorkflow(
  owner: string,
  repo: string,
  token: string,
): Promise<void> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${DEPLOY_WORKFLOW_FILE}/dispatches`;
  const res = await githubFetch(url, token, { method: "POST", body: { ref: "main" } });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
}

/** kurashioのiOS TestFlight配布workflow（#3644）。ワークフロー名は`ios-testflight-status.ts`の定数と同じ */
const IOS_TESTFLIGHT_WORKFLOW = "ios-testflight.yml";

/**
 * `ios-testflight.yml`を対象コミット付きでmainに対して手動起動する（#3644）。
 * 対象は`inputs.sha`で渡す。runの`head_sha`は`--ref main`の先端になり、対象コミットとは限らない。
 * `force`が真なら`inputs.force`も渡し、更新不要の判定を飛ばして配布させる（#3840）。
 */
export async function dispatchIosTestflightWorkflow(
  owner: string,
  repo: string,
  token: string,
  sha: string,
  force = false,
): Promise<void> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${IOS_TESTFLIGHT_WORKFLOW}/dispatches`;
  // `force`は更新不要の判定を飛ばして配布する手動配布（#3840）。ワークフロー側に`force`入力が無いと422になる
  const inputs = force ? { sha, force: "true" } : { sha };
  const res = await githubFetch(url, token, { method: "POST", body: { ref: "main", inputs } });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
}

/** mainブランチの先端のコミットSHA。取れなければnull（#3644） */
export async function fetchMainHeadSha(owner: string, repo: string, token: string): Promise<string | null> {
  // ETagの条件付きGET（#5382）。`fetchBranchHeadSha`と同じURLなのでキャッシュも共有する
  const result = await githubFetchJsonWithEtag<{ object?: { sha?: string } } | null>(
    `${GITHUB_API}/repos/${owner}/${repo}/git/ref/heads/main`,
    token,
  );
  if (!result.ok) return null;
  return result.data?.object?.sha ?? null;
}

/** PRのマージ状態とmergeコミットのSHA。取れなければnull（#3644） */
export async function fetchPullMergeInfo(
  owner: string,
  repo: string,
  token: string,
  pullNumber: number,
): Promise<{ merged: boolean; mergeCommitSha: string | null; baseRef: string } | null> {
  // ETagの条件付きGET（#5382）。作り直し履歴の巡回がマージ済みのリリースPRを毎回確かめるため、304で枠を消費しない
  const result = await githubFetchJsonWithEtag<{ merged?: boolean; merge_commit_sha?: string | null; base?: { ref?: string } } | null>(
    `${GITHUB_API}/repos/${owner}/${repo}/pulls/${pullNumber}`,
    token,
  );
  if (!result.ok) return null;
  const data = result.data ?? {};
  return {
    merged: data.merged === true,
    mergeCommitSha: data.merge_commit_sha ?? null,
    baseRef: data.base?.ref ?? "",
  };
}

/**
 * 指定コミットに対するmainの`deploy.yml`の最新run（#3644）。
 * iOS配布の前提（そのコミットのWeb本番デプロイが済んでいること）を確かめる専用の取得で、
 * ETag付きの共有取得（`fetchLatestDeployWorkflowRun`）は`head_sha`を返さないため使わない。
 * runがまだ無い・取れないときはnull。
 *
 * **成功したrunだけを覚える**（#5438）。iOS配布結果の画面が数十秒おきに同じコミットを確かめ直すため。
 * そのコミットのWebデプロイが一度成功した事実は後から変わらない。失敗・実行中は再実行で変わるので覚えない。
 */
export async function fetchDeployRunForSha(
  owner: string,
  repo: string,
  token: string,
  sha: string,
): Promise<{ status: string; conclusion: string | null } | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${DEPLOY_WORKFLOW_FILE}/runs?branch=main&head_sha=${encodeURIComponent(sha)}&per_page=10`;
  if (succeededDeployRunMemo.get(url)) return { status: "completed", conclusion: "success" };
  const run = await fetchDeployRunForShaUncached(url, token);
  if (run?.status === "completed" && run.conclusion === "success") succeededDeployRunMemo.set(url, true);
  return run;
}

/** 成功を確かめた`fetchDeployRunForSha`のURL */
const succeededDeployRunMemo = new ImmutableMemo<true>(200);

/** テスト用 */
export function clearSucceededDeployRunMemoForTest(): void {
  succeededDeployRunMemo.clear();
}

async function fetchDeployRunForShaUncached(
  url: string,
  token: string,
): Promise<{ status: string; conclusion: string | null } | null> {
  const res = await githubFetch(url, token);
  if (!res.ok) return null;
  const data: { workflow_runs?: Array<{ status?: string; conclusion?: string | null; display_title?: string }> } = await res
    .json()
    .catch(() => ({}));
  // 前の版へ戻すデプロイは同じSHAで走るが、この版の本番反映ではない（#5748）。新しい順なので先頭が最新
  const run = data.workflow_runs?.find((r) => !isRollbackDeployRunTitle(r.display_title));
  return run?.status ? { status: run.status, conclusion: run.conclusion ?? null } : null;
}

/** 2つのコミットの間で変わったファイルのパス（#4496。バンプの差分が版・更新履歴だけかを確かめる）。最大3000件 */
export async function fetchCompareChangedFiles(
  owner: string,
  repo: string,
  base: string,
  head: string,
  token: string,
): Promise<string[]> {
  const paths: string[] = [];
  for (let page = 1; page <= 30; page++) {
    const url = `${GITHUB_API}/repos/${owner}/${repo}/compare/${base}...${head}?per_page=100&page=${page}`;
    const res = await githubFetch(url, token);
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
    }
    const data: { files?: { filename: string }[] } = await res.json();
    const files = data.files ?? [];
    paths.push(...files.map((f) => f.filename));
    if (files.length < 100) break;
  }
  return paths;
}

/** compareが返すファイル一覧の上限（比較全体で300件・1ページ目だけ）。これ以上は切れている可能性がある */
const COMPARE_FILES_LIMIT = 300;

/**
 * mainが`from`から`to`へ進んだ間に変わったファイル（改名前のパスを含む。#4766。採否判断の有効性に使う）。
 * compareのファイル一覧は**1ページ目にだけ、比較全体で最大300件**返る（`page`はコミットのページ送りにしか効かない）。
 * `to`が`from`の子孫でない（mainの書き換え）・一覧が上限に達したなど、**全件を確かめられないときはnull**
 */
export async function fetchBaseAdvanceChangedFiles(
  owner: string,
  repo: string,
  from: string,
  to: string,
  token: string,
): Promise<string[] | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/compare/${from}...${to}?per_page=1`;
  const res = await githubFetch(url, token);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  const data: { status?: string; files?: { filename: string; previous_filename?: string }[] } = await res.json();
  if (data.status !== "ahead" && data.status !== "identical") return null;
  const files = data.files ?? [];
  if (files.length >= COMPARE_FILES_LIMIT) return null;
  const paths = new Set<string>();
  for (const f of files) {
    paths.add(f.filename);
    if (f.previous_filename) paths.add(f.previous_filename);
  }
  return [...paths];
}

/** 2つのコミットの間で変わったファイルのpatch（#4753）。patchが無い（巨大・バイナリ）ファイルは含めない */
export async function fetchComparePatches(owner: string, repo: string, base: string, head: string, token: string): Promise<Record<string, string>> {
  const patches: Record<string, string> = {};
  for (let page = 1; page <= 30; page++) {
    const url = `${GITHUB_API}/repos/${owner}/${repo}/compare/${base}...${head}?per_page=100&page=${page}`;
    const res = await githubFetch(url, token);
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
    }
    const data: { files?: { filename: string; patch?: string }[] } = await res.json();
    const files = data.files ?? [];
    for (const f of files) if (typeof f.patch === "string") patches[f.filename] = f.patch;
    if (files.length < 100) break;
  }
  return patches;
}

/** 指定したref時点のファイルをテキストで読む。無ければnull（#4496。版ファイルの内容の照合に使う） */
export async function fetchFileTextAtRef(
  owner: string,
  repo: string,
  path: string,
  ref: string,
  token: string,
): Promise<string | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`;
  const res = await githubFetch(url, token);
  if (res.status === 404) return null;
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  const data: { content?: string; encoding?: string } = await res.json();
  if (!data.content) return null;
  return Buffer.from(data.content, data.encoding === "base64" ? "base64" : "utf-8").toString("utf-8");
}

/** PRを作る（#4496・#4641。公開後にmainの内容をdevelopへ同期するPR）。同じhead→baseのPRが既にあるときは422になる */
export async function createPullRequest(
  owner: string,
  repo: string,
  token: string,
  input: { title: string; body: string; head: string; base: string },
): Promise<{ number: number; html_url: string }> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/pulls`;
  const res = await githubFetch(url, token, { method: "POST", body: input });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  return res.json();
}
