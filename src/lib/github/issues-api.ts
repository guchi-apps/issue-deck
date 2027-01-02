import { withWriterAssociation } from "@/lib/github/author-write-permission";
import { GithubApiError } from "@/lib/github/github-api-error";
import { fetchAllPages, fetchPagesUpTo } from "@/lib/github/pagination";
import { GITHUB_API, githubFetch } from "@/lib/github/request";

export { GithubApiError } from "@/lib/github/github-api-error";

export type GithubApiIssueStateReason =
  | "completed"
  | "not_planned"
  | "duplicate"
  | "reopened"
  | null;

export type GithubApiIssue = {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason?: GithubApiIssueStateReason;
  html_url: string;
  user: { login: string } | null;
  // 起票者がこのリポジトリに対してどんな関係か（OWNER/MEMBER/COLLABORATOR/CONTRIBUTOR/NONE等）。
  // 手作業Issueの確認コマンド定期巡回（#3365）が、起票者を信頼してよいかの判定に使う
  author_association?: string;
  assignee: { login: string } | null;
  labels: ({ id: number; name: string; color: string; description: string | null } | string)[];
  milestone: { title: string; open_issues: number; closed_issues: number } | null;
  comments: number;
  /** 子Issueの総数・完了数（#3469）。子を持たないIssueではtotalが0 */
  sub_issues_summary?: { total: number; completed: number; percent_completed?: number };
  /** 親Issueの`api.github.com/repos/<owner>/<repo>/issues/<番号>`（#3469） */
  parent_issue_url?: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  pull_request?: unknown;
};

export type GithubApiComment = {
  id: number;
  /** `type`は`Bot`か`User`。ack記録の投稿者判定（#3739）に使う */
  user: { login: string; type?: string } | null;
  // 投稿者がこのリポジトリに対してどんな関係か。計画レビューのマーカーを信じてよいかの判定に使う（#3716）
  author_association?: string;
  body: string | null;
  created_at: string;
  /** GitHub上でそのコメントを開くURL。「GitHubで読む」の行き先に使う（#2849） */
  html_url?: string;
  reactions?: { "+1"?: number };
};

/**
 * リポジトリの全Issueを取る。**作成順の昇順で固定する**。更新順だと、取得中に更新されたIssueが
 * 先頭へ動いて読み飛ばされる（#6688）。作成順なら更新では並びが変わらない。
 */
export async function fetchIssuesForRepo(
  owner: string,
  repo: string,
  token: string,
): Promise<GithubApiIssue[]> {
  const items = await fetchAllPages<GithubApiIssue>(
    `${GITHUB_API}/repos/${owner}/${repo}/issues?state=all&per_page=100&sort=created&direction=asc`,
    token,
  );
  return items.filter((item) => !item.pull_request);
}

/**
 * openなIssueだけを取る。**重複起票の判定に使う**（#2250）。
 *
 * 検索API（`/search/issues`）を使わないのは、作った直後のIssueが索引に載るまで数十秒かかり、
 * 「押した直後にもう一度押す」形の重複を取りこぼすため。openだけなら`guchi-apps/vps`でも
 * 1〜2ページで収まる。
 */
export async function fetchOpenIssuesForRepo(
  owner: string,
  repo: string,
  token: string,
): Promise<GithubApiIssue[]> {
  const items = await fetchAllPages<GithubApiIssue>(
    `${GITHUB_API}/repos/${owner}/${repo}/issues?state=open&per_page=100&sort=created&direction=asc`,
    token,
  );
  return items.filter((item) => !item.pull_request);
}

/** 本文に印（HTMLコメント）があるIssueを新しい順の3ページから探す。複数あれば最も若い番号を返す */
export async function findIssueByBodyMarker(
  owner: string,
  repo: string,
  token: string,
  marker: string,
): Promise<GithubApiIssue | null> {
  const { items } = await fetchPagesUpTo<GithubApiIssue>(
    `${GITHUB_API}/repos/${owner}/${repo}/issues?state=all&sort=created&direction=desc&per_page=100`,
    token,
    3,
  );
  const matches = items
    .filter((item) => !item.pull_request && (item.body ?? "").includes(marker))
    .sort((a, b) => a.number - b.number);
  return matches[0] ?? null;
}

/** リポジトリ単位のコメント一覧が返す1件（#2475） */
export type GithubApiRepositoryComment = {
  id: number;
  body: string | null;
  updated_at: string;
  /** `https://api.github.com/repos/<owner>/<repo>/issues/<number>` */
  issue_url: string;
  /** `.../issues/<n>#issuecomment-...` か `.../pull/<n>#issuecomment-...` */
  html_url: string;
};

/**
 * リポジトリの全Issueコメントを`since`で差分取得する（#2475）。
 *
 * **Issueを1件ずつ引かない。** 添付画像の参照を集めるにはリポジトリの全コメント本文が要り、
 * `/issues/{n}/comments`をIssueの数だけ叩くと数千リクエストになる。この受け口なら
 * 1リクエストで100件、しかも`since`で前回の続きから取れる。
 *
 * **`sort=updated&direction=asc`で固定する。** ページングの最中に更新が入っても、昇順なら
 * 更新された項目は末尾へ動くだけで、カーソル（読んだ最大の`updated_at`）が次の巡回で拾い直す。
 * `desc`にすると先頭へ動いた項目が読み飛ばされる。
 *
 * **PRのコメントも返る**（GitHubではPRもIssueの一種）。参照が増える方向なので安全側。
 * ただし差分（レビュー）コメントとレビュー本文は別の受け口で、ここには含まれない。
 */
export async function fetchRepositoryComments(
  owner: string,
  repo: string,
  token: string,
  options: { since: Date | null; maxPages: number },
): Promise<{ comments: GithubApiRepositoryComment[]; hasMore: boolean }> {
  const params = new URLSearchParams({
    per_page: "100",
    sort: "updated",
    direction: "asc",
  });
  if (options.since) params.set("since", options.since.toISOString());

  const { items, hasMore } = await fetchPagesUpTo<GithubApiRepositoryComment>(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/comments?${params.toString()}`,
    token,
    options.maxPages,
  );
  return { comments: items, hasMore };
}

export async function fetchCommentsForIssue(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<GithubApiComment[]> {
  const comments = await fetchAllPages<GithubApiComment>(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}/comments?per_page=100`,
    token,
  );
  // インストールトークンには本人が`CONTRIBUTOR`で返るリポジトリがある（#6608）
  return withWriterAssociation(`${owner}/${repo}`, comments, token);
}

/**
 * Issueのtimeline（コメント・ラベルの付け外しなどを古い順に並べたもの）を全件取得する。
 * コメントとラベル付与の前後関係を、同期した時刻ではなくGitHubが記録した並びで見たいときに使う（#4931）。
 */
export async function fetchIssueTimeline<T>(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<T[]> {
  return fetchAllPages<T>(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}/timeline?per_page=100`,
    token,
  );
}

/**
 * コメント1件だけを取得する。`fetchCommentsForIssue`（全件・ページネーション付き）は
 * コメント単位の要約生成のように1件だけ必要な場面では無駄なAPI消費になるため分けている。
 */
export async function fetchComment(
  owner: string,
  repo: string,
  commentId: number,
  token: string,
): Promise<GithubApiComment> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/comments/${commentId}`;
  const res = await githubFetch(url, token);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  return res.json();
}

export type GithubApiRepoLabel = { name: string; color: string; description: string | null };

export async function fetchRepoLabels(
  owner: string,
  repo: string,
  token: string,
): Promise<GithubApiRepoLabel[]> {
  return fetchAllPages<GithubApiRepoLabel>(
    `${GITHUB_API}/repos/${owner}/${repo}/labels?per_page=100`,
    token,
  );
}

export async function fetchRepoAssignees(
  owner: string,
  repo: string,
  token: string,
): Promise<{ login: string }[]> {
  return fetchAllPages<{ login: string }>(
    `${GITHUB_API}/repos/${owner}/${repo}/assignees?per_page=100`,
    token,
  );
}

async function requestJson(
  url: string,
  token: string,
  method: "POST" | "PATCH" | "DELETE",
  body?: unknown,
) {
  const res = await githubFetch(url, token, { method, body });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }
  if (res.status === 204) return undefined;
  return res.json();
}

export type CreateIssueInput = {
  title: string;
  body?: string;
  labels?: string[];
  assignees?: string[];
};

export async function createIssue(
  owner: string,
  repo: string,
  token: string,
  input: CreateIssueInput,
): Promise<GithubApiIssue> {
  return requestJson(`${GITHUB_API}/repos/${owner}/${repo}/issues`, token, "POST", input);
}

export type UpdateIssueInput = {
  title?: string;
  body?: string;
  state?: "open" | "closed";
  state_reason?: "completed" | "not_planned";
  labels?: string[];
  assignees?: string[];
};

export async function updateIssue(
  owner: string,
  repo: string,
  number: number,
  token: string,
  input: UpdateIssueInput,
): Promise<GithubApiIssue> {
  return requestJson(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}`,
    token,
    "PATCH",
    input,
  );
}

/**
 * Issueへラベルを**追加**する（#1217）。
 *
 * `updateIssue`の`labels`は**全置換**で、渡さなかったラベルが消える。既に付いている
 * `21.plan-required`・`11.local`などを巻き込んで落とすため、1つ足したいだけの用途には使えない。
 * GitHubの追加専用エンドポイントを使い、既に付いている場合も安全（重複しない）にする。
 *
 * **戻り値は追加後にIssueへ付いているラベル名。** GitHubがこのレスポンスで返してくれるので、
 * 「他に何が付いているか」を知るための追加のAPI呼び出しが要らない
 * （`src/lib/dispatch/check-user-labels.ts`が理由ラベルの付け替えに使う。#1490）。
 */
export async function addIssueLabels(
  owner: string,
  repo: string,
  number: number,
  token: string,
  labels: string[],
): Promise<string[]> {
  const after = (await requestJson(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}/labels`,
    token,
    "POST",
    { labels },
  )) as { name?: unknown }[] | undefined;
  if (!Array.isArray(after)) return [];
  return after.map((label) => label.name).filter((name): name is string => typeof name === "string");
}

/**
 * GitHubネイティブのサブIssueとして紐付ける（#2188）。
 *
 * 親は`owner`/`repo`/`number`で指し、子は**Issueの数値id**（`number`ではない）で指す。
 * サブIssueはリポジトリをまたげるので、`guchi-apps/vps`のIssueもissue-deckの親へ付けられる。
 *
 * **失敗しても呼び出し側は処理を止めない想定。** 紐付けが欠けても各Issueは独立して読めるため、
 * 立ち上げ全体をやり直させるほどの失敗ではない。
 */
export async function addSubIssue(
  owner: string,
  repo: string,
  number: number,
  token: string,
  subIssueId: number,
): Promise<void> {
  await requestJson(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}/sub_issues`,
    token,
    "POST",
    { sub_issue_id: subIssueId },
  );
}

/**
 * リポジトリに**定義されている**ラベル名の集合を返す（#1490）。
 *
 * ラベルの付与エンドポイント（`addIssueLabels`）は、リポジトリに存在しないラベル名を渡すと
 * **その場でラベルを作ってしまう**（色も説明も無いまま増える）。無人実行のワークフローが
 * `gh label list --json name | grep -qx`で存在を確かめてから付けているのと同じガードを、
 * issue-deck本体の経路にも置くためのもの。
 */
export async function fetchRepositoryLabelNames(
  owner: string,
  repo: string,
  token: string,
): Promise<Set<string>> {
  const labels = await fetchAllPages<{ name: string }>(
    `${GITHUB_API}/repos/${owner}/${repo}/labels?per_page=100`,
    token,
  );
  return new Set(labels.map((label) => label.name));
}

/**
 * Issue1件の状態（open / closed）を読む。**存在しなければnull。** 401のときだけ
 * `GithubApiError`を投げる（トークンの延長を呼び出し側に任せるため。#3148）。
 *
 * iOS配布失敗の追跡Issueが、DBに記録した行の実物を確かめるのに使う。
 */
export async function fetchIssueState(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<"open" | "closed" | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}`;
  const res = await githubFetch(url, token);
  // **401だけは投げる**（#3148）。`null`に畳むと`withUserGithubToken`が401を検知できず、
  // リフレッシュトークンによる延長が走らない。ユーザートークンは8時間で切れるため、
  // 画面を触らない時間帯に起動する予約実行がこの経路で必ず見送られていた
  if (res.status === 401) {
    throw new GithubApiError(401, `GitHub API request failed: 401 ${url}`);
  }
  if (!res.ok) return null;
  const issue: { state?: unknown } = await res.json().catch(() => ({}));
  return issue.state === "closed" ? "closed" : issue.state === "open" ? "open" : null;
}

/**
 * Issueを1件読む。**存在しない（404・410）なら`null`**、それ以外の失敗は`GithubApiError`を投げる。
 * 番号がPRのものでも返るので、呼び出し側で`pull_request`を確かめる。
 */
export async function fetchIssue(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<GithubApiIssue | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}`;
  const res = await githubFetch(url, token);
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url}`);
  return (await res.json()) as GithubApiIssue;
}

/**
 * `fetchIssueState`と違い、**「存在しない（404・410）」と「取得に失敗した」を区別する。**
 * 存在しなければ`null`、401を含むそれ以外の非成功応答（403・429・5xxなど）と、200でも本文が不正（JSONでない・
 * stateがopen/closedでない）な応答は`GithubApiError`を投げる（#4488）。
 * 取得失敗を「存在しない」と読んで新しいIssueを作る、といった誤判定を避けたい呼び出し側が使う。
 */
export async function fetchIssueStateOrThrow(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<"open" | "closed" | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}`;
  const res = await githubFetch(url, token);
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url}`);
  // 200でも本文が読めない・stateが想定外なら「存在しない」ではなく取得失敗として投げる（不存在と読むと新しいIssueを作る）
  const issue: { state?: unknown } | null = await res.json().catch(() => null);
  const state = issue && typeof issue === "object" ? issue.state : undefined;
  if (state === "open" || state === "closed") return state;
  throw new GithubApiError(res.status, `GitHub API returned an unreadable issue state: ${url}`);
}

/**
 * Issue本文の**現在の実物**を読む。取得できなければ`null`（401は`fetchIssueState`と同じく投げる）。
 *
 * 手作業Issueの自動整形（#4039）が、書き戻す直前に「整形に使った本文から変わっていないか」を
 * 確かめるのに使う。DBのキャッシュは同期の遅れがあり、無条件のPATCHは人の編集を上書きする。
 */
export async function fetchIssueBody(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<string | null> {
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}`;
  const res = await githubFetch(url, token);
  if (res.status === 401) {
    throw new GithubApiError(401, `GitHub API request failed: 401 ${url}`);
  }
  if (!res.ok) return null;
  const issue: { body?: unknown } = await res.json().catch(() => ({}));
  return typeof issue.body === "string" ? issue.body : issue.body === null ? "" : null;
}

/**
 * Issueが一度でもreopenされているか（#2715）。**取得できなければ`null`。**
 *
 * 本番反映済みのIssueを巡回がcloseする（`sweepMergedOpenIssue`）前の歯止め。進捗が`Done`の
 * ままopenなIssueには「closeし忘れ」と「closeした後に追加対応のため人が開け直した」の
 * 2通りがあり、Statusはどちらも`Done`のまま（closedなIssueは`Done`より手前へ戻さない運用。
 * #1348・`reopened`では何も戻さない）なので、Statusだけでは見分けられない。
 *
 * **`state_reason`ではなくイベントを見る。** openなIssueの`state_reason`は理屈のうえでは
 * `reopened`になるはずだが、実物のフリートに例が1件も無く裏を取れなかった。イベント一覧の
 * `reopened`は曖昧さが無い。**取得に失敗したら`null`を返してcloseを見送る**（確かめられない
 * ものを閉じない）。
 */
export async function hasReopenedEvent(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<boolean | null> {
  try {
    const events = await fetchAllPages<{ event?: unknown }>(
      `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}/events?per_page=100`,
      token,
    );
    return events.some((event) => event.event === "reopened");
  } catch (error) {
    if (error instanceof GithubApiError) return null;
    throw error;
  }
}

/**
 * Issueに**いま付いている**ラベル名を返す（#1905）。
 *
 * 使うのは「外してよいか」を外す前に確かめたいときだけ（`src/lib/dispatch/check-user-labels.ts`）。
 * `addIssueLabels`・`removeIssueLabel`は操作後の一覧を返すので、付け外しのついでに知りたい
 * だけならそちらで足りる。**操作せずに読むための口はここにしか無い。**
 */
export async function fetchIssueLabelNames(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<string[]> {
  const labels = await fetchAllPages<{ name: string }>(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}/labels?per_page=100`,
    token,
  );
  return labels.map((label) => label.name).filter((name) => typeof name === "string");
}

/**
 * Issueからラベルを**1つだけ**外す（#1342）。
 *
 * `addIssueLabels`と対になる。`updateIssue`の`labels`は全置換なので、外したい1つ以外を
 * すべて数え上げる必要があり、その間に他の経路が付けたラベルを落とす。
 *
 * **付いていないラベルを外そうとしたときの404は成功として扱う。** 呼び出し側（計画の承認待ちを
 * 解く経路）にとって「既に外れている」は望んだ結果そのもので、人が画面の承認ボタンで先に
 * 外した場合に必ず起きる。ラベル自体がリポジトリに存在しない場合も同じ404で返る。
 *
 * **戻り値は除去後にIssueへ残っているラベル名**（404のときはnull）。`addIssueLabels`と同じく
 * GitHubがレスポンスで返すため、続けて外すものを決めるための追加のAPI呼び出しが要らない。
 */
export async function removeIssueLabel(
  owner: string,
  repo: string,
  number: number,
  token: string,
  label: string,
): Promise<string[] | null> {
  try {
    const after = (await requestJson(
      `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`,
      token,
      "DELETE",
    )) as { name?: unknown }[] | undefined;
    if (!Array.isArray(after)) return [];
    return after
      .map((item) => item.name)
      .filter((name): name is string => typeof name === "string");
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 404) return null;
    throw error;
  }
}

export type CommentBodyInput = {
  body: string;
};

export async function createComment(
  owner: string,
  repo: string,
  number: number,
  token: string,
  input: CommentBodyInput,
): Promise<GithubApiComment> {
  return requestJson(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/${number}/comments`,
    token,
    "POST",
    input,
  );
}

export async function updateComment(
  owner: string,
  repo: string,
  commentId: number,
  token: string,
  input: CommentBodyInput,
): Promise<GithubApiComment> {
  const updated: GithubApiComment = await requestJson(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/comments/${commentId}`,
    token,
    "PATCH",
    input,
  );
  // 画面はこの応答でコメントを差し替えるので、一覧の取得と同じ扱いにする（#6608）
  const [resolved] = await withWriterAssociation(`${owner}/${repo}`, [updated], token);
  return resolved;
}

export async function deleteComment(
  owner: string,
  repo: string,
  commentId: number,
  token: string,
): Promise<void> {
  await requestJson(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/comments/${commentId}`,
    token,
    "DELETE",
  );
}

/**
 * IssueをGitHub上から完全に削除する。
 * REST APIにはIssue削除のエンドポイントが存在しないため、GraphQLの`deleteIssue`ミューテーションを使う。
 * このミューテーションはIssueのnode_id（GraphQL ID）を要求するが、REST APIのレスポンスにしか
 * 含まれないため、事前にREST APIでIssueを取得してnode_idを取得してから削除する。
 */
export async function deleteIssue(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<void> {
  const issueRes = await githubFetch(`${GITHUB_API}/repos/${owner}/${repo}/issues/${number}`, token);
  if (!issueRes.ok) {
    const detail = await issueRes.text().catch(() => "");
    throw new GithubApiError(
      issueRes.status,
      `GitHub API request failed: ${issueRes.status} ${detail}`,
    );
  }
  const { node_id: nodeId }: { node_id: string } = await issueRes.json();

  const graphqlRes = await githubFetch(`${GITHUB_API}/graphql`, token, {
    method: "POST",
    body: {
      query: `mutation($issueId: ID!) { deleteIssue(input: { issueId: $issueId }) { clientMutationId } }`,
      variables: { issueId: nodeId },
    },
  });
  if (!graphqlRes.ok) {
    const detail = await graphqlRes.text().catch(() => "");
    throw new GithubApiError(
      graphqlRes.status,
      `GitHub GraphQL request failed: ${graphqlRes.status} ${detail}`,
    );
  }
  const graphqlData: { errors?: { message: string }[] } = await graphqlRes.json();
  if (graphqlData.errors?.length) {
    throw new GithubApiError(
      403,
      `GitHub GraphQL deleteIssue failed: ${graphqlData.errors.map((e) => e.message).join("; ")}`,
    );
  }
}

/**
 * GraphQLの`transferIssue`ミューテーション成功直後は、書き込み直後の読み取り一貫性の遅延により
 * REST APIでの再取得が一時的に404になることがあるため、短いバックオフを挟んで数回リトライする。
 */
const NEW_ISSUE_REFETCH_ATTEMPTS = 4;
const NEW_ISSUE_REFETCH_BASE_DELAY_MS = 300;

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * `transferIssue()`がGraphQLミューテーション成功後に投げるエラー。GitHub上では既に移動が
 * 完了しているため、呼び出し側は移動元Issueをissue-deckのDB上に残さないよう、最低限の
 * クリーンアップ（移動元リポジトリの再同期等）を行うべきことを示す。
 */
export class IssueTransferPartialError extends Error {
  constructor(
    public readonly newNumber: number,
    cause: unknown,
  ) {
    super(
      `GitHub上でのIssue移動は成功したが（新番号: ${newNumber}）、移動後の情報再取得に失敗した: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = "IssueTransferPartialError";
    this.cause = cause;
  }
}

/**
 * 移動元に付いていたラベルのうち、移動先に同名の定義があるものを移動後のIssueへ付け直す（#6008）。
 *
 * GitHubも同名ラベルを引き継ぐが、移動直後の再取得にはまだ載っていないことがある。
 * 「ラベル無し」のまま画面へ返すと、次のラベル更新（全置換）で引き継がれたラベルが消える。
 * ここで明示的に付けてから取り直し、返す値を実際の状態に揃える。
 *
 * 移動先に無いラベルは付けない（付与APIに渡すと新しく作られる）。GitHubのラベル名は
 * 大文字小文字を区別しないため、突き合わせも区別しない。
 *
 * **失敗しても例外にしない。** 移動は取り消せず完了しているので、移動結果は必ず返す。
 */
async function restoreTransferredLabels(
  owner: string,
  repo: string,
  issue: GithubApiIssue,
  sourceLabelNames: string[],
  token: string,
): Promise<GithubApiIssue> {
  if (sourceLabelNames.length === 0) return issue;

  const issueUrl = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issue.number}`;
  try {
    const wanted = new Set(sourceLabelNames.map((name) => name.toLowerCase()));
    const repoLabels = await fetchAllPages<Exclude<GithubApiIssue["labels"][number], string>>(
      `${GITHUB_API}/repos/${owner}/${repo}/labels?per_page=100`,
      token,
    );
    const matched = repoLabels.filter((label) => wanted.has(label.name.toLowerCase()));
    if (matched.length === 0) return issue;

    await addIssueLabels(
      owner,
      repo,
      issue.number,
      token,
      matched.map((label) => label.name),
    );

    // `updated_at`も新しくなった値を取る。古いままDBへ書くと、後から届くラベル無しの
    // Webhookペイロードに上書きされうる
    const res = await githubFetch(issueUrl, token);
    if (res.ok) return await res.json();
    return { ...issue, labels: matched };
  } catch (error) {
    console.error(`[transferIssue] failed to restore labels: ${issueUrl}`, error);
    return issue;
  }
}

/**
 * IssueをGitHub上で別リポジトリへ移動する。
 * REST APIにはIssue移動のエンドポイントが存在しないため、GraphQLの`transferIssue`ミューテーションを使う。
 * このミューテーションは移動元Issue・移動先リポジトリ双方のnode_id（GraphQL ID）を要求するため、
 * 事前にREST APIで両方を取得してから移動する。移動後は新しいIssue番号でREST APIから
 * 完全なIssue情報を再取得して返す。移動元のラベルは、移動先に同名の定義があるものを付け直す
 * （`restoreTransferredLabels`。#6008）。
 */
export async function transferIssue(
  owner: string,
  repo: string,
  number: number,
  newOwner: string,
  newRepo: string,
  token: string,
): Promise<GithubApiIssue> {
  const issueRes = await githubFetch(`${GITHUB_API}/repos/${owner}/${repo}/issues/${number}`, token);
  if (!issueRes.ok) {
    const detail = await issueRes.text().catch(() => "");
    throw new GithubApiError(
      issueRes.status,
      `GitHub API request failed: ${issueRes.status} ${detail}`,
    );
  }
  const { node_id: issueNodeId, labels: sourceLabels }: GithubApiIssue & { node_id: string } =
    await issueRes.json();
  const sourceLabelNames = (sourceLabels ?? []).map((label) =>
    typeof label === "string" ? label : label.name,
  );

  const destinationRepoRes = await githubFetch(`${GITHUB_API}/repos/${newOwner}/${newRepo}`, token);
  if (!destinationRepoRes.ok) {
    const detail = await destinationRepoRes.text().catch(() => "");
    throw new GithubApiError(
      destinationRepoRes.status,
      `GitHub API request failed: ${destinationRepoRes.status} ${detail}`,
    );
  }
  const { node_id: destinationRepoNodeId }: { node_id: string } = await destinationRepoRes.json();

  const graphqlRes = await githubFetch(`${GITHUB_API}/graphql`, token, {
    method: "POST",
    body: {
      query: `mutation($issueId: ID!, $repositoryId: ID!) {
        transferIssue(input: { issueId: $issueId, repositoryId: $repositoryId }) {
          issue { number }
        }
      }`,
      variables: { issueId: issueNodeId, repositoryId: destinationRepoNodeId },
    },
  });
  if (!graphqlRes.ok) {
    const detail = await graphqlRes.text().catch(() => "");
    throw new GithubApiError(
      graphqlRes.status,
      `GitHub GraphQL request failed: ${graphqlRes.status} ${detail}`,
    );
  }
  const graphqlData: {
    data?: { transferIssue: { issue: { number: number } } };
    errors?: { message: string }[];
  } = await graphqlRes.json();
  if (graphqlData.errors?.length || !graphqlData.data) {
    const message = graphqlData.errors?.map((e) => e.message).join("; ") ?? "unknown error";
    const hint = message.includes("Resource not accessible by integration")
      ? " (IssueDeckのGitHub AppにAdministration権限が不足している可能性があります)"
      : "";
    throw new GithubApiError(403, `GitHub GraphQL transferIssue failed: ${message}${hint}`);
  }

  const newNumber = graphqlData.data.transferIssue.issue.number;
  let lastError: GithubApiError | null = null;
  for (let attempt = 0; attempt < NEW_ISSUE_REFETCH_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      await sleep(NEW_ISSUE_REFETCH_BASE_DELAY_MS * attempt);
    }
    const newIssueRes = await githubFetch(
      `${GITHUB_API}/repos/${newOwner}/${newRepo}/issues/${newNumber}`,
      token,
    );
    if (newIssueRes.ok) {
      const newIssue: GithubApiIssue = await newIssueRes.json();
      return restoreTransferredLabels(newOwner, newRepo, newIssue, sourceLabelNames, token);
    }
    const detail = await newIssueRes.text().catch(() => "");
    lastError = new GithubApiError(
      newIssueRes.status,
      `GitHub API request failed: ${newIssueRes.status} ${detail}`,
    );
  }
  throw new IssueTransferPartialError(newNumber, lastError);
}
