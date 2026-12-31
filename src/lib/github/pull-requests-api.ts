import { githubFetchJsonWithEtag } from "@/lib/github/conditional-request";
import { GithubApiError } from "@/lib/github/github-api-error";
import { fetchAllPages } from "@/lib/github/pagination";
import { GITHUB_API, githubFetch } from "@/lib/github/request";

/**
 * `GET /repos/{owner}/{repo}/pulls` のレスポンスのうち、PR一覧で使うフィールド。
 *
 * `release-api.ts`の`GithubApiPullRequest`はリリースフロー判定に必要な最小限（番号・タイトル・
 * head.ref）だけを持つ別物で、こちらは一覧表示に必要なdraft・base・作者・Auto-merge・
 * head.shaまで含む。用途が異なるため型を分けている。
 */
export type GithubApiOpenPullRequest = {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  draft: boolean;
  /** `open` / `closed` */
  state: string;
  created_at: string;
  updated_at: string;
  /**
   * マージされた時刻。マージされていなければnull。
   * 一覧取得のレスポンスには単体取得の`merged`が無いため、closedなPRのマージ済み判定はこれを使う。
   */
  merged_at: string | null;
  user: { login: string } | null;
  /** `sha`はリリースPRの検証記録（#4349）を現在の対象と突き合わせるために使う */
  base: { ref: string; sha?: string };
  head: { ref: string; sha: string; repo?: { full_name: string } | null };
  labels?: { name: string }[];
  /** Auto-mergeが有効なPRのみオブジェクトが入る。無効ならnull */
  auto_merge: unknown | null;
};

/** 1リポジトリあたりに取得するオープンPRの上限。これを超えるPRが滞留する運用は想定していない */
const PER_PAGE = 50;

/**
 * 1リポジトリあたりに取得するクローズ済みPRの上限（#1312）。
 *
 * 「全てのPR」ビューが求めているのは直近の完了分を振り返れることで、履歴の全件表示ではない。
 * ページングすると1リポジトリで何十回もAPIを消費しうるため、更新が新しい順の1ページで打ち切る。
 */
const CLOSED_PER_PAGE = 30;

/**
 * 指定リポジトリのオープンなPull Requestを取得する。baseブランチでは絞り込まない
 * （`release-api.ts`の`fetchOpenPullRequestsForBase`はリリースフロー判定用にbase固定で取る）。
 */
export async function fetchOpenPullRequests(
  owner: string,
  repo: string,
  token: string,
): Promise<GithubApiOpenPullRequest[]> {
  return fetchPullRequestPage(
    `${GITHUB_API}/repos/${owner}/${repo}/pulls?state=open&sort=created&direction=asc&per_page=${PER_PAGE}`,
    token,
  );
}

/**
 * 指定リポジトリのクローズ済み（マージ済み・却下）Pull Requestを、更新が新しい順に取得する（#1312）。
 *
 * openと分けて取っているのは、`state=all`の1回で済ませると`per_page`の枠を古いclosedが埋めて
 * openを取りこぼすため（このエンドポイントは作成順ソートしか安定して効かない）。
 * ページングはせず`CLOSED_PER_PAGE`件で打ち切る。
 */
export async function fetchClosedPullRequests(
  owner: string,
  repo: string,
  token: string,
): Promise<GithubApiOpenPullRequest[]> {
  return fetchPullRequestPage(
    `${GITHUB_API}/repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${CLOSED_PER_PAGE}`,
    token,
  );
}

/**
 * 指定ブランチをbaseとするクローズ済みPull Requestを、更新が新しい順に取得する（#1814）。
 *
 * PR詳細の本番デプロイ表示が「どのリリースがこの変更を運んだか」を決めるのに使う
 * （`base=main`で呼ぶ）。`fetchClosedPullRequests`との違いはbaseで絞ることだけで、
 * 件数の打ち切りとETagの条件付きGETは同じ。**ページングはしない**ため、`CLOSED_PER_PAGE`件より
 * 古いリリースしか関係しないPRは「判定できない」として扱われる
 * （`lib/pull-request-deploy.ts`）。
 */
export async function fetchClosedPullRequestsForBase(
  owner: string,
  repo: string,
  base: string,
  token: string,
): Promise<GithubApiOpenPullRequest[]> {
  return fetchPullRequestPage(
    `${GITHUB_API}/repos/${owner}/${repo}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=${CLOSED_PER_PAGE}`,
    token,
  );
}

/**
 * 指定ブランチをbaseとするクローズ済みPull Requestを、**作成が新しい順（＝番号の降順）**に1ページ取得する（#4474）。
 *
 * `fetchClosedPullRequestsForBase`の30件では、作り直しで閉じたリリース候補が枠を埋めて
 * 古い完了リリースへ届かないことがある。必要な所まで呼び出し側がページを進めるための版で、
 * 番号の降順なので「ここより古い番号は要らない」所で打ち切れる。
 */
export async function fetchClosedPullRequestsForBasePage(
  owner: string,
  repo: string,
  base: string,
  token: string,
  page: number,
): Promise<GithubApiOpenPullRequest[]> {
  return fetchPullRequestPage(
    `${GITHUB_API}/repos/${owner}/${repo}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=created&direction=desc&per_page=${CLOSED_PAGED_PER_PAGE}&page=${page}`,
    token,
  );
}

/** `fetchClosedPullRequestsForBasePage`の1ページの件数（APIの上限） */
export const CLOSED_PAGED_PER_PAGE = 100;

/**
 * PR一覧の1ページ分を取得する。**ETagによる条件付きGET**を通すため、変化が無い間は
 * レート制限を消費しない（#1531。PR画面の10秒ポーリングの前提）。
 */
async function fetchPullRequestPage(
  url: string,
  token: string,
): Promise<GithubApiOpenPullRequest[]> {
  const result = await githubFetchJsonWithEtag<GithubApiOpenPullRequest[]>(url, token);
  if (!result.ok) {
    throw new GithubApiError(
      result.status,
      `GitHub API request failed: ${result.status} ${url} ${result.detail}`,
    );
  }
  return result.data;
}

/**
 * `GET /repos/{owner}/{repo}/pulls/{number}` のレスポンスのうち、PR詳細で使うフィールド。
 *
 * 一覧取得（`fetchOpenPullRequests`）では返らない差分統計・マージ可否を含む。逆に言えば
 * これらが要らない一覧側で単体取得を回す必要はない（PR1件につき1回APIを消費するため）。
 */
export type GithubApiPullRequestDetail = GithubApiOpenPullRequest & {
  /** マージ済みならマージコミット。`main`に入ったかの確認に使う（#6702） */
  merge_commit_sha?: string | null;
  /** GraphQLのNode ID。ドラフト解除（`markPullRequestReadyForReview`）の対象指定に使う（#4453） */
  node_id?: string;
  additions: number;
  deletions: number;
  changed_files: number;
  commits: number;
  /** マージ済みか。一覧取得のレスポンスには含まれず、単体取得でのみ返る */
  merged: boolean;
  /** マージ可否。GitHub側が判定中の間はnullが返る */
  mergeable: boolean | null;
  /** `clean` / `dirty`（コンフリクト）/ `blocked` / `unstable` / `behind` / `draft` / `unknown` */
  mergeable_state: string;
};

export async function fetchPullRequest(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<GithubApiPullRequestDetail> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/pulls/${number}`;
  const res = await githubFetch(url, token);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  return res.json();
}

/**
 * openなPRの`mergeable`が未判定（null）の間だけ、短い間隔で取り直す（#5178）。
 *
 * GitHubは単体取得を契機に非同期でマージ可否を計算するため、headが変わった直後の初回応答は
 * nullになりやすい。PR詳細は自動ポーリングしないので、そのまま返すと「競合: 確認中」が
 * 再読み込みまで残る。判定済み・closed・マージ済みなら取り直さない（API消費は増えない）。
 * 取り直しても判定が出なければ、最後の応答（null）をそのまま返す。成功とは推測しない。
 */
export async function settlePullRequestMergeable<T extends { state: string; merged?: boolean; mergeable: boolean | null }>(
  first: T,
  refetch: () => Promise<T>,
  options: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const attempts = options.attempts ?? 2;
  const delayMs = options.delayMs ?? 1_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let current = first;
  for (let i = 0; i < attempts; i++) {
    if (current.state !== "open" || current.merged === true || current.mergeable !== null) return current;
    await sleep(delayMs);
    current = await refetch();
  }
  return current;
}

/**
 * レビュー（Approve・変更要求・コメントの送信単位）。issue-deckの無人実行は`gh pr comment`で
 * 会話コメントを投稿するため大半のPRでは空配列になるが、人手のレビューを取りこぼさないよう取得する。
 */
export type GithubApiPullRequestReview = {
  id: number;
  user: { login: string } | null;
  body: string | null;
  /** `APPROVED` / `CHANGES_REQUESTED` / `COMMENTED` / `DISMISSED` / `PENDING` */
  state: string;
  /** 下書き（PENDING）のレビューはnull */
  submitted_at: string | null;
};

export async function fetchPullRequestReviews(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<GithubApiPullRequestReview[]> {
  return fetchAllPages<GithubApiPullRequestReview>(
    `${GITHUB_API}/repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100`,
    token,
  );
}

/** 差分の行に紐づくレビューコメント。会話コメント（issueコメント）とはエンドポイントが別 */
export type GithubApiPullRequestReviewComment = {
  id: number;
  user: { login: string } | null;
  body: string | null;
  created_at: string;
  path: string;
  /** 差分が古くなり現在の行を特定できない場合はnull */
  line: number | null;
};

export async function fetchPullRequestReviewComments(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<GithubApiPullRequestReviewComment[]> {
  return fetchAllPages<GithubApiPullRequestReviewComment>(
    `${GITHUB_API}/repos/${owner}/${repo}/pulls/${number}/comments?per_page=100`,
    token,
  );
}

/**
 * `GET /repos/{owner}/{repo}/pulls/{number}/files` のレスポンスのうち、変更ファイル一覧で使う
 * フィールド（#1987）。
 *
 * `patch`（差分そのもの）は`GithubApiPullRequestFile`の型には含めているが、一覧表示
 * （`toPullRequestFiles`）では読まない。1ファイルあたり数十KBになりうるため、一覧を開いた
 * だけで全ファイルぶんを画面へ渡すことはせず、個別の「差分を表示」を押したときだけ
 * `findPullRequestFilePatch`（`fetchPullRequestFiles`と同じレスポンスから該当ファイルの
 * patchだけ抽出する。`lib/pull-request-files.ts`）経由で使う（#3383）。GitHubには1ファイル
 * 単体のdiffを返す専用APIが無いため、取得自体はこのエンドポイントを再度叩く形になるが、
 * URLが同じなのでETag（`githubFetchJsonWithEtag`）が効き、一覧取得後に差分を連続で開いても
 * GitHub API消費は増えない。
 */
export type GithubApiPullRequestFile = {
  filename: string;
  /** `added` / `modified` / `removed` / `renamed` / `copied` / `changed` / `unchanged` */
  status: string;
  additions: number;
  deletions: number;
  /** そのコミット時点のファイルを開くURL。削除されたファイルでも（削除前の内容として）返る */
  blob_url: string;
  /** `renamed`のときのみ、変更前のパス */
  previous_filename?: string;
  /**
   * unified diff形式の差分本文（#3383）。バイナリファイルや差分が大きすぎる場合はGitHub側が
   * 省略し、フィールド自体が返らない。
   */
  patch?: string;
};

/**
 * 1回のリクエストで取得する変更ファイルの上限（GitHubの`per_page`の最大値）。
 *
 * **ページングはしない。** 1つのPRで100ファイルを超えるのは巨大な依存更新やリネームの一括適用
 * くらいで、そこまで並べても画面では読めない。ページングすると1PRを開くだけで何十リクエストも
 * 消費するため、超えたぶんは「GitHubで見る」へ誘導する（`fetchClosedPullRequests`と同じ方針）。
 */
export const PULL_REQUEST_FILES_PER_PAGE = 100;

/**
 * PRの変更ファイル一覧を1ページぶん取得する（#1987）。
 *
 * PR詳細の「変更ファイル」を**開いたときだけ**呼ぶ。畳んでいる間は呼ばないので、畳んだまま
 * PRを見て回るぶんにはGitHub APIの消費は増えない。ただし開閉はセクション単位で覚えるため、
 * 開いたままにしていれば別のPRを開くたびに1回消費する（PR一覧と同じくETagの条件付きGETを
 * 通すので、**同じPRを開き直すぶんは304になりレート制限を消費しない**）。
 *
 * **返り値はETagキャッシュと同じ実体になりうるので、呼び出し側で書き換えない**
 * （`toPullRequestFiles`は新しい配列・新しいオブジェクトを作る）。
 */
export async function fetchPullRequestFiles(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<GithubApiPullRequestFile[]> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/pulls/${number}/files?per_page=${PULL_REQUEST_FILES_PER_PAGE}`;
  const result = await githubFetchJsonWithEtag<GithubApiPullRequestFile[]>(url, token);
  if (!result.ok) {
    throw new GithubApiError(
      result.status,
      `GitHub API request failed: ${result.status} ${url} ${result.detail}`,
    );
  }
  return result.data;
}

/**
 * PRに含まれるコミット1件（#2080）。マージ確認ダイアログの「含まれる変更」を組み立てるのに
 * 使うのは件名（`commit.message`の1行目）だけなので、差分もツリーも受け取らない。
 */
export type GithubApiPullRequestCommit = {
  sha: string;
  commit: { message: string };
  /** GitHubの応答は常に返す。cherry-pickされたマージ（親1つ）と元のマージ（親2つ）の区別に使う（#5469） */
  parents?: { sha: string }[];
};

/**
 * 1回のリクエストで取得するコミットの上限（GitHubの`per_page`の最大値）。
 *
 * **ページングはしない**（`PULL_REQUEST_FILES_PER_PAGE`と同じ方針）。develop→mainのリリースPRで
 * 100コミットを超えるのは数週間ぶんを溜めた場合くらいで、そこまで並べてもダイアログでは読めない。
 * 超えたぶんは打ち切ったことだけを画面に出してGitHubへ誘導する。
 */
export const PULL_REQUEST_COMMITS_PER_PAGE = 100;

/**
 * PRのコミットを1ページぶん取得する（#2080）。マージ確認ダイアログを**開いたときだけ**呼ぶ。
 *
 * **返り値はETagキャッシュと同じ実体になりうるので、呼び出し側で書き換えない**
 * （`toPullRequestChanges`は新しい配列・新しいオブジェクトを作る）。同じPRのダイアログを
 * 開き直すぶんは304になり、レート制限を消費しない。
 */
export async function fetchPullRequestCommits(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<GithubApiPullRequestCommit[]> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/pulls/${number}/commits?per_page=${PULL_REQUEST_COMMITS_PER_PAGE}`;
  const result = await githubFetchJsonWithEtag<GithubApiPullRequestCommit[]>(url, token);
  if (!result.ok) {
    throw new GithubApiError(
      result.status,
      `GitHub API request failed: ${result.status} ${url} ${result.detail}`,
    );
  }
  return result.data;
}

/**
 * 特定のheadブランチからbaseブランチへのPull Requestを取る（#2294）。
 *
 * 進捗の取り残し巡回（`progress-sweep-run.ts`）が「`issue-<番号>`→developのPRが既に
 * マージ済みか」「いま開いているPRがあるか」を確かめるのに使う。
 * `develop-merge-sweep`ジョブだった頃の`gh pr list --state <state> --base develop --head issue-<番号>`
 * にあたる。
 *
 * **リポジトリ単位の一覧で代用しない。** 取り残しは日をまたいで残るため、
 * `fetchClosedPullRequestsForBase`の「更新が新しい順に30件」からは落ちる。
 * headで名指しすれば件数に関係なく引けて、**ETagの条件付きGETが効く**ので、
 * 状況が変わらない間（＝大多数の巡回）はレート制限を消費しない。
 *
 * `base`に`null`を渡すと絞り込まない。滞留した`01.check-merge`の巡回（#2335）は
 * `develop`宛と`main`宛のどちらのPRも対象になる（`develop`を持たないリポジトリでは
 * `issue-<番号>`→`main`が唯一のPRになる）ため、`state="all"`とあわせて1回で引く。
 */
export async function fetchPullRequestsForHead(
  owner: string,
  repo: string,
  base: string | null,
  headRef: string,
  state: "open" | "closed" | "all",
  token: string,
): Promise<GithubApiOpenPullRequest[]> {
  const head = encodeURIComponent(`${owner}:${headRef}`);
  const baseParam = base === null ? "" : `&base=${encodeURIComponent(base)}`;
  return fetchPullRequestPage(
    `${GITHUB_API}/repos/${owner}/${repo}/pulls?state=${state}${baseParam}&head=${head}&per_page=20`,
    token,
  );
}

/** `compare`の応答のうち、リリース差分のPR対応付けに使う部分（#4201） */
type GithubApiCompareCommits = {
  total_commits?: number;
  commits?: GithubApiPullRequestCommit[];
};

/**
 * 2つのrefの差分（`base...head`）に含まれるコミットを1ページぶん取得する（#4201）。
 *
 * 起動確認ダイアログの「今回反映する内容」を、**実際にmainへ入る差分**から求めるのに使う。
 * ページングはしない（`PULL_REQUEST_COMMITS_PER_PAGE`と同じ方針）。`totalCommits`が取得数より
 * 多ければ打ち切りになるので、呼び出し側は`truncated`として画面へ伝える。
 * 応答に`commits`が無いときは空配列ではなくエラーにする（失敗を「変更0件」と誤認させない）。
 */
export async function fetchCompareCommits(
  owner: string,
  repo: string,
  base: string,
  head: string,
  token: string,
): Promise<{ commits: GithubApiPullRequestCommit[]; totalCommits: number }> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=${PULL_REQUEST_COMMITS_PER_PAGE}`;
  const result = await githubFetchJsonWithEtag<GithubApiCompareCommits>(url, token);
  if (!result.ok) {
    throw new GithubApiError(
      result.status,
      `GitHub API request failed: ${result.status} ${url} ${result.detail}`,
    );
  }
  if (!Array.isArray(result.data.commits)) {
    throw new GithubApiError(502, `GitHub API response has no commits: ${url}`);
  }
  return {
    commits: result.data.commits,
    totalCommits: result.data.total_commits ?? result.data.commits.length,
  };
}
