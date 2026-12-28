import { db } from "@/lib/db";
import { getInstallationToken } from "@/lib/github/app-auth";
import { GithubApiError } from "@/lib/github/github-api-error";
import { githubGraphql } from "@/lib/github/graphql";
import { fetchLatestWorkflowRun } from "@/lib/github/release-api";
import { GITHUB_API, githubFetch } from "@/lib/github/request";
import {
  canStartPropagation,
  canStartRepairPropagation,
  canStartSharedFilePropagation,
  evaluateWorkflowTags,
  findRepairWorkflowPullRequest,
  findSharedFilePullRequest,
  extractWorkflowTagRef,
  findWorkflowTagPullRequest,
  latestWorkflowTag,
  parseWorkflowTagVersion,
  propagationTargets,
  repairPropagationTargets,
  repairPropagationWorkflows,
  sharedFilePropagationTargets,
  SHARED_FILE_SPECS,
  type PropagationRun,
  type ChangeReason,
  type SourceAhead,
  type WorkflowTagPullRequest,
  type WorkflowTagRef,
  type WorkflowTagStatus,
} from "@/lib/workflow-tags";
import { findInitialSetupIssue } from "@/lib/workflow-initial-setup";

/**
 * 各リポジトリが参照している共有ワークフローのタグを集めて、issue-deck 側の最新タグと
 * 突き合わせる（#985）。
 *
 * **なぜ要るか。** 共有ワークフローは `uses:` のタグ固定で配っており、issue-deck 側を
 * 直しても各リポジトリの caller を上げるまで反映されない。**上げ忘れても何も起きないので
 * 気づけない。** 実際 `workflows/v10` は car-care だけに配られ、他9リポジトリは v9 のまま
 * 数時間放置されていた（#1147 の修正が届いていない状態）。
 *
 * **取得はGraphQLでまとめて行う（#1503）。** 元はRESTで「`.github/workflows/`の一覧」＋
 * 「ファイルごとの内容」を順に読んでおり、リポジトリあたり 1 + ワークフロー数、実測で
 * 141リクエスト・42秒かかっていた。画面を開くたびにこれだけ待たされるうえ、その42秒の
 * どこかで1回でも失敗すればパネル全体が「取得に失敗しました」になる（本番では 503 になった）。
 * GraphQLはTreeのentriesからBlobの`text`まで1往復で取れるため、同じ情報が
 * **クエリ数本・数秒**で揃う。RESTのレート制限も消費しない（GraphQLは別枠）。
 */

/** 共有ワークフローのタグを探す先。issue-deck 自身のリポジトリ */
const SOURCE_REPOSITORY = "guchi-apps/issue-deck";

/** 1度に取るタグ数。`workflows/v*` は多くないため1ページで足りる想定 */
const TAG_PAGE_SIZE = 100;

/**
 * 1本のGraphQLクエリに載せるリポジトリ数。
 *
 * 1本にまとめるほど往復は減るが、クエリが長くなるほどGitHub側の実行時間も伸びる。
 * 15リポジトリを1本で投げても約3秒で返ることは確認済みで、余裕を見てこの値にしている。
 */
const REPOSITORIES_PER_QUERY = 10;

export type WorkflowTagOverview = {
  /** issue-deck 側の最新タグ。取得に失敗した場合は null */
  latest: string | null;
  repositories: WorkflowTagStatus[];
  /**
   * 配布ワークフロー（`propagate-workflow-tag.yml`）の最新の実行。1度も動いていなければ null。
   *
   * **押したあとの状態を画面へ残すために取る**（#1602）。実行中は更新ボタンを無効にし、
   * 画面を開き直しても・別のタブからでも同じ判断ができるようにする。
   */
  propagation: PropagationRun | null;
  /**
   * 不足しているcallerの配布（`propagate-repair-workflows.yml`）の最新の実行（#1948・#1475）。
   *
   * タグ配布とは別のrunなので分けて持つ。**同時に走っても互いを妨げない**——タグ配布は
   * 既存callerのsed置換、こちらは新しいcallerの追加で、触るファイルが重ならない。
   */
  repairPropagation: PropagationRun | null;
  /**
   * ワークフロー以外の配布物の更新（`propagate-shared-files.yml`）の最新の実行（#2240）。
   *
   * これも別のrun。触るのは`.github/scripts/`で、上の2つ（`.github/workflows/`）と重ならない。
   */
  sharedFilePropagation: PropagationRun | null;
  /**
   * 配布元（issue-deckの`main`）が最新タグからどれだけ進んでいるか（#2476）。
   *
   * 「新しいタグを切って配る」は未更新が0件でも押せるため、押す前の判断材料として出す。
   * 最新タグが分からない場合・取得に失敗した場合は null。
   */
  sourceAhead: SourceAhead | null;
  /**
   * GitHubから読めず、判定できなかったリポジトリ（#4016）。`allowPartialData`で個別の失敗は
   * 残りを返すため、**黙って一覧から落ちる**——「ワークフローを持たない正当な対象外」とは別物。
   * 設定の状態バッジが、読めなかった分を「最新」と誤表示しないために使う。
   */
  unverifiedRepositories: string[];
};

/** GraphQLで読む対象リポジトリ（DBから引いた行のうち、問い合わせに要る項目だけ） */
type TargetRepository = {
  fullName: string;
  ownerLogin: string;
  name: string;
  defaultBranch: string;
};

/** `.github/workflows/` 直下のエントリ（Treeのentries） */
type TreeEntry = {
  name: string;
  type: string;
  object: { text?: string | null } | null;
};

/** GraphQLで一緒に読むopenなPull Request（更新PRが既に有るかの判定に使う） */
type OpenPullRequest = { number: number; title: string; url: string };

/** Blobの本文。テキストでなければ `text` が null になる */
type BlobText = { text?: string | null } | null;

/**
 * エイリアス1つぶんの応答。ディレクトリが無ければ `object` が null になる。
 *
 * 配布物のBlob（`sf0`・`sf1`…）はファイル数ぶんの動的なエイリアスなので、
 * インデックスシグネチャで受けて`sharedFileAlias`で引く（#2240）。
 */
type RepositoryEntry =
  | ({
      object: { entries?: TreeEntry[] | null } | null;
      pullRequests?: { nodes?: (OpenPullRequest | null)[] | null } | null;
      issues?: { nodes?: (OpenPullRequest | null)[] | null } | null;
      isArchived?: boolean | null;
    } & Record<string, unknown>)
  | null;

/** 1リポジトリぶんの読み取り結果 */
type RepositoryRefs = {
  refs: WorkflowTagRef[];
  /**
   * `.github/workflows/`直下のファイル名一覧（#1948）。配布対象のcallerが置かれているかは
   * **中身ではなくファイルの実在**で決まるため、参照タグの解析と同じ応答から拾える。
   */
  files: string[];
  /**
   * 配布対象callerの本文（#2330）。ファイル名 → 本文。
   *
   * **置いてあるかだけでは足りない。** 雛形から機械的に作ったcallerは、置換の材料が
   * 汚れていると読めないYAMLのまま配られる（`brokenRepairWorkflows`）。同じ応答に
   * `text`まで載っているので、追加の往復なしで判定できる。
   */
  callerContents: Record<string, string>;
  /**
   * ワークフロー以外の配布物の本文（#2240）。パス → 本文。置かれていなければ`null`。
   *
   * **こちらは中身まで読む。** callerは「置いてあるか」で配るかが決まるが、配布物は
   * 既に全リポジトリに置いてあり、判定するのは「配布元と同じ内容か」だから。
   */
  sharedFiles: Record<string, string | null>;
  pullRequests: OpenPullRequest[];
  /** openなIssue（新しい順の一部）。初回設定の導入Issueが有るかの表示に使う（#6578） */
  issues: OpenPullRequest[];
  /** GitHub上でいまアーカイブ済みか（#5884） */
  archived: boolean;
  /** GraphQLの応答にリポジトリ自体が無かった（読めなかった）。ワークフローが無いだけなら偽 */
  unverified: boolean;
};

/** GraphQLのエイリアス名。配布物はリポジトリの選択セット内で `sf0`・`sf1`… とする */
function sharedFileAlias(fileIndex: number): string {
  return `sf${fileIndex}`;
}

/**
 * 1リポジトリから読むopenなPRの件数。
 *
 * 更新PRを見つけるのが目的で、タイトルで絞り込めないため一定件数を読んで突き合わせる。
 * フリートのリポジトリで同時に開いているPRはせいぜい数件のため、この数で足りる。
 */
const OPEN_PULL_REQUESTS_PER_REPOSITORY = 30;
/** 導入Issueを探す件数。作成時は全件を引き直すので、ここで漏れても二重にはならない */
const OPEN_ISSUES_PER_REPOSITORY = 50;

/**
 * issue-deck のタグ一覧から最新の `workflows/vN` を取る。
 *
 * **タグ名の昇順だと `workflows/v9` が `workflows/v10` より後ろに来る**ため、
 * 100件で切れたときに新しいタグを取りこぼさないようタグの日付降順で取る
 * （どれが最新かの判定自体は `latestWorkflowTag` が版数で行う）。
 *
 * 立ち上げの雛形（#2247）も、置くcallerの `uses:` と `prompts-ref` にこの値を入れる。
 * **読めなかったときは `null`**（呼び出し側は「タグが分からない」として扱う。誤ったタグを
 * 埋めたcallerを置くと、そのリポジトリでは全イベントが失敗し続ける）。
 */
export async function fetchLatestWorkflowTag(token: string): Promise<string | null> {
  const [owner, name] = SOURCE_REPOSITORY.split("/");
  const query = `query($owner: String!, $name: String!, $first: Int!) {
    repository(owner: $owner, name: $name) {
      refs(
        refPrefix: "refs/tags/"
        query: "workflows/"
        first: $first
        orderBy: { field: TAG_COMMIT_DATE, direction: DESC }
      ) {
        nodes { name }
      }
    }
  }`;

  type Data = { repository: { refs: { nodes: { name: string }[] } | null } | null };
  try {
    const data = await githubGraphql<Data>(
      token,
      query,
      { owner, name, first: TAG_PAGE_SIZE },
      "共有ワークフローの最新タグ取得",
    );
    return latestWorkflowTag((data.repository?.refs?.nodes ?? []).map((node) => node.name));
  } catch (error) {
    // 最新タグが分からなくても一覧自体は出す。latest が null なら「古い」判定を行わないため、
    // 誤って全リポジトリを更新対象として表示してしまうことはない
    console.warn(`[workflow-tags] 最新タグを取得できませんでした: ${String(error)}`);
    return null;
  }
}

/**
 * タグで固定される配布物のうち、ディレクトリ全体をtree比較してよいもの（#2941）。
 * `.github/workflows`は自分用ファイル（`ci.yml`・`deploy.yml`等）も混在するため、
 * こちらには含めず`REUSABLE_WORKFLOW_PREFIX`で個別に絞る。
 */
const CONTENT_DIFF_TREE_PATHS = [".github/prompts"] as const;

/**
 * タグで固定される配布物のうち、個別ファイルとしてblob OIDを比較するもの（#2941）。
 * 各`reusable-*.yml`が`prompts-ref`のcheckout（タグ）から`$ROOT/<このパス>`として読む
 * （`reusable-claude-ci-fix.yml:233`・`reusable-issue-dispatch.yml:862`）。
 * `workflows/v31→v32`では実際にこのうち1件だけが変わっている。
 */
const CONTENT_DIFF_BLOB_PATHS = [
  ".github/scripts/summarize-claude-usage.sh",
  "scripts/fleet-status.sh",
] as const;

/** `.github/workflows`直下でタグ配布の対象になるファイル名の接頭辞 */
const REUSABLE_WORKFLOW_PREFIX = "reusable-";

type TreeEntryRef = { name: string; oid: string };
type ContentDiffRepository = {
  ref: { compare: { aheadBy: number } | null } | null;
  tagWorkflows: { entries?: TreeEntryRef[] | null } | null;
  mainWorkflows: { entries?: TreeEntryRef[] | null } | null;
} & Record<string, unknown>;

/** Treeのentriesを`{ファイル名: oid}`へ変換。取れなければnull */
function treeEntryOids(
  tree: { entries?: TreeEntryRef[] | null } | null | undefined,
): Record<string, string> | null {
  if (!tree?.entries) return null;
  const result: Record<string, string> = {};
  for (const entry of tree.entries) result[entry.name] = entry.oid;
  return result;
}

/** Treeのentriesから`reusable-*.yml`だけを`{ファイル名: oid}`へ絞る。取れなければnull */
function reusableWorkflowOids(
  tree: { entries?: TreeEntryRef[] | null } | null,
): Record<string, string> | null {
  const all = treeEntryOids(tree);
  if (!all) return null;
  const result: Record<string, string> = {};
  for (const [name, oid] of Object.entries(all)) {
    if (name.startsWith(REUSABLE_WORKFLOW_PREFIX) && name.endsWith(".yml")) result[name] = oid;
  }
  return result;
}

/** 2つの{ファイル名: oid}マップを比較し、内容が異なるファイル名（パス接頭辞付き）を返す */
function changedEntryNames(
  tag: Record<string, string>,
  main: Record<string, string>,
  pathPrefix: string,
): string[] {
  const names = new Set([...Object.keys(tag), ...Object.keys(main)]);
  return [...names].filter((name) => tag[name] !== main[name]).map((name) => `${pathPrefix}${name}`);
}

/**
 * タグで固定される配布物の内容が`main`と同じかを判定する（#2941）。判定根拠として、
 * 差分のあったファイル名も返す（#3344）。
 *
 * **「配布が必要」の真偽値だけでは、なぜ必要と判定されたのかを画面から確認できなかった。**
 * 差分のあったファイル名を`changedFiles`へ集め、「特定のPRが入った場合にのみ必要」という
 * 前提を画面上で検証できるようにする。
 *
 * 1つでも差分が見つかれば即`hasContentDiff: true`（見つかった時点の`changedFiles`を返す。
 * 他のパスが取得できていなくても結論は変わらないため、取得エラーは待たない）。差分が1件も
 * 見つからなかった場合だけ、取得できなかったパスが無いかを確認し、あれば`null`
 * （わからない＝ブロックしない）、無ければ`false`（配布物すべてが完全一致）。
 */
function computeContentDiff(
  repository: ContentDiffRepository | null,
): { hasContentDiff: boolean | null; changedFiles: string[] } {
  if (!repository) return { hasContentDiff: null, changedFiles: [] };

  const tagReusable = reusableWorkflowOids(repository.tagWorkflows);
  const mainReusable = reusableWorkflowOids(repository.mainWorkflows);
  if (!tagReusable || !mainReusable) return { hasContentDiff: null, changedFiles: [] };

  const changedFiles = changedEntryNames(tagReusable, mainReusable, ".github/workflows/");

  CONTENT_DIFF_BLOB_PATHS.forEach((path, index) => {
    const tag = (repository[`tagBlob${index}`] as { oid: string } | null)?.oid;
    const main = (repository[`mainBlob${index}`] as { oid: string } | null)?.oid;
    if (tag && main && tag !== main) changedFiles.push(path);
  });

  CONTENT_DIFF_TREE_PATHS.forEach((path, index) => {
    const tag = treeEntryOids(
      repository[`tagTree${index}`] as { entries?: TreeEntryRef[] | null } | null,
    );
    const main = treeEntryOids(
      repository[`mainTree${index}`] as { entries?: TreeEntryRef[] | null } | null,
    );
    if (tag && main) changedFiles.push(...changedEntryNames(tag, main, `${path}/`));
  });

  if (changedFiles.length > 0) return { hasContentDiff: true, changedFiles };

  const blobUnknown = CONTENT_DIFF_BLOB_PATHS.some(
    (_path, index) =>
      !(repository[`tagBlob${index}`] as { oid: string } | null)?.oid ||
      !(repository[`mainBlob${index}`] as { oid: string } | null)?.oid,
  );
  const treeUnknown = CONTENT_DIFF_TREE_PATHS.some(
    (_path, index) =>
      !treeEntryOids(repository[`tagTree${index}`] as { entries?: TreeEntryRef[] | null } | null) ||
      !treeEntryOids(repository[`mainTree${index}`] as { entries?: TreeEntryRef[] | null } | null),
  );
  if (blobUnknown || treeUnknown) return { hasContentDiff: null, changedFiles: [] };

  return { hasContentDiff: false, changedFiles: [] };
}

/** 理由を取るファイル数の上限。1ファイルにつきREST 2回なので、画面を開くたびの負荷を抑える */
const CHANGE_REASON_FILE_LIMIT = 5;
/** 1ファイルあたり見るコミット数。タグ以降の変更がこれを超えることは通常無い */
const CHANGE_REASON_COMMIT_LIMIT = 30;

/** コミット題名の末尾（`#3772`）から番号を取る。無ければnull */
export function extractCommitIssueNumber(title: string): number | null {
  const match = title.match(/#(\d+)\s*$/);
  return match ? Number(match[1]) : null;
}

/** `sha`から辿れる、`path`に触れたコミットを返す。取れなければnull */
async function fetchPathCommits(
  token: string,
  sha: string,
  path: string,
): Promise<{ sha: string; title: string }[] | null> {
  const [owner, name] = SOURCE_REPOSITORY.split("/");
  const query = new URLSearchParams({
    sha,
    path,
    per_page: String(CHANGE_REASON_COMMIT_LIMIT),
  });
  const res = await githubFetch(`${GITHUB_API}/repos/${owner}/${name}/commits?${query}`, token);
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as
    | { sha: string; commit: { message: string } }[]
    | null;
  if (!Array.isArray(body)) return null;
  return body.map((item) => ({ sha: item.sha, title: item.commit.message.split("\n")[0] }));
}

/**
 * 変更ファイルごとに「なぜ変わったか」を取る（#3783）。
 *
 * **日付（`since`）ではなく到達可能性の差で絞る。** `main`の履歴から最新タグの履歴にあるSHAを
 * 引く。developで先に作られたコミットがタグ後のリリースで`main`へ入ると、作成日時はタグより
 * 古く、日付で絞ると取りこぼす（`workflows/v17..v18`で実際に起きた）。**`sha`は必ず明示する**
 * （既定ブランチは`develop`で、省くとまだ`main`に無い変更が理由として出る）。
 * 取得に失敗したファイルは返さず、画面は従来どおりファイル名だけを出す。
 */
export async function fetchChangeReasons(
  token: string,
  latest: string,
  files: string[],
): Promise<ChangeReason[]> {
  const results = await Promise.all(
    files.slice(0, CHANGE_REASON_FILE_LIMIT).map(async (file): Promise<ChangeReason | null> => {
      try {
        const [mainCommits, tagCommits] = await Promise.all([
          fetchPathCommits(token, "main", file),
          fetchPathCommits(token, latest, file),
        ]);
        if (!mainCommits || !tagCommits) return null;
        const inTag = new Set(tagCommits.map((commit) => commit.sha));
        const commits = mainCommits
          .filter((commit) => !inTag.has(commit.sha))
          .map((commit) => ({
            title: commit.title,
            number: extractCommitIssueNumber(commit.title),
          }));
        return commits.length > 0 ? { file, commits } : null;
      } catch {
        return null;
      }
    }),
  );
  return results.filter((reason): reason is ChangeReason => reason !== null);
}

/**
 * `main`の先端が最新タグからどれだけ進んでいるか・配布物の中身が変わっているかを取る（#2476・#2941）。
 *
 * **「新しいタグを切って配る」は未更新が0件でも押せる**（配布が一巡した状態こそ次のタグを
 * 切る場面）。ただしタグで固定される配布物の中身が最新タグと同じなら切っても配る内容は
 * 変わらないため、押す前に読める形にしておく。
 *
 * **判定は`aheadBy`（コミット数）ではなくtree/blob OID比較で行う**（#2941）。コミット数は
 * 無関係な変更でも増えるため「配布が要るか」の判定には使えない——実際`workflows/v32`→`v33`
 * は40コミット差があったが、配布物の中身は完全に同一だった。`aheadBy`は補助情報として残す。
 *
 * **`.github/workflows`はディレクトリ全体では比較しない。** 27ファイル中`reusable-*.yml`は
 * 10本だけで、残りはissue-deck自身のcaller・`ci.yml`・`deploy.yml`等。ディレクトリごと比較
 * すると、配布に無関係な自分用ファイルの変更だけで「差分あり」と誤判定する
 * （実際`workflows/v30`→`v31`は`deploy.yml`等2件しか変わっていないのに配布先には何も
 * 届かない）。`reusable-`で始まるファイルのoidだけを突き合わせる。
 *
 * **RESTの`/compare`は使わない。** あちらは差分のコミットとファイルまで返すため、画面を
 * 開くたび（配布の実行中は10秒ごと）に数百KBを運ぶことになる。GraphQLなら同じクエリへの
 * フィールド追加だけで済み、追加の往復は無い。
 */
async function fetchSourceAhead(token: string, latest: string | null): Promise<SourceAhead | null> {
  if (!latest) return null;

  const [owner, name] = SOURCE_REPOSITORY.split("/");

  const blobDeclarations = CONTENT_DIFF_BLOB_PATHS.map(
    (_path, index) => `$tagBlob${index}: String!, $mainBlob${index}: String!`,
  ).join(", ");
  const blobSelections = CONTENT_DIFF_BLOB_PATHS.map(
    (_path, index) =>
      `      tagBlob${index}: object(expression: $tagBlob${index}) { oid }
      mainBlob${index}: object(expression: $mainBlob${index}) { oid }`,
  ).join("\n");
  const treeDeclarations = CONTENT_DIFF_TREE_PATHS.map(
    (_path, index) => `$tagTree${index}: String!, $mainTree${index}: String!`,
  ).join(", ");
  const treeSelections = CONTENT_DIFF_TREE_PATHS.map(
    (_path, index) =>
      `      tagTree${index}: object(expression: $tagTree${index}) { ... on Tree { entries { name oid } } }
      mainTree${index}: object(expression: $mainTree${index}) { ... on Tree { entries { name oid } } }`,
  ).join("\n");

  const query = `query($owner: String!, $name: String!, $tag: String!, $tagWorkflows: String!, $mainWorkflows: String!, ${blobDeclarations}, ${treeDeclarations}) {
    repository(owner: $owner, name: $name) {
      ref(qualifiedName: $tag) {
        compare(headRef: "main") { aheadBy }
      }
      tagWorkflows: object(expression: $tagWorkflows) {
        ... on Tree { entries { name oid } }
      }
      mainWorkflows: object(expression: $mainWorkflows) {
        ... on Tree { entries { name oid } }
      }
${blobSelections}
${treeSelections}
    }
  }`;

  const variables: Record<string, unknown> = {
    owner,
    name,
    tag: `refs/tags/${latest}`,
    tagWorkflows: `${latest}:.github/workflows`,
    mainWorkflows: `main:.github/workflows`,
  };
  CONTENT_DIFF_BLOB_PATHS.forEach((path, index) => {
    variables[`tagBlob${index}`] = `${latest}:${path}`;
    variables[`mainBlob${index}`] = `main:${path}`;
  });
  CONTENT_DIFF_TREE_PATHS.forEach((path, index) => {
    variables[`tagTree${index}`] = `${latest}:${path}`;
    variables[`mainTree${index}`] = `main:${path}`;
  });

  type Data = { repository: ContentDiffRepository | null };
  try {
    const data = await githubGraphql<Data>(token, query, variables, "配布元の進み具合の取得");
    const aheadBy = data.repository?.ref?.compare?.aheadBy;
    if (typeof aheadBy !== "number") return null;

    const { hasContentDiff, changedFiles } = computeContentDiff(data.repository);
    const changeReasons = hasContentDiff
      ? await fetchChangeReasons(token, latest, changedFiles)
      : [];
    return {
      tag: latest,
      aheadBy,
      compareUrl: `https://github.com/${SOURCE_REPOSITORY}/compare/${latest}...main`,
      hasContentDiff,
      changedFiles,
      changeReasons,
    };
  } catch (error) {
    // 進み具合が分からなくてもタグは切れる。画面はこの行を出さないだけにする
    console.warn(`[workflow-tags] 配布元の進み具合を取得できませんでした: ${String(error)}`);
    return null;
  }
}

/**
 * 複数リポジトリの caller を1本のGraphQLクエリでまとめて読む。
 *
 * リポジトリごとにエイリアス（`r0`・`r1`…）を並べ、`.github/workflows` のTreeから
 * 各Blobの`text`まで一度に取る。**共有ワークフローを参照していないファイル
 * （`ci.yml`・`deploy.yml` 等）も本文を見ないと判別できない**が、GraphQLなら
 * 追加の往復無しでまとめて返るため、RESTのようにファイル数ぶん往復せずに済む。
 *
 * **openなPRも同じクエリで読む**（#1602）。更新PRが既に有るリポジトリを配布の対象から
 * 外すため。検索API（`search`）を使わないのは、**インデックスの反映が遅れて
 * 作ったばかりのPRを取りこぼす**ため——それでは連続押下の防止にならない。
 */
async function fetchRefsBatch(
  targets: TargetRepository[],
  token: string,
): Promise<Map<string, RepositoryRefs>> {
  const declarations = targets
    .map((_, index) =>
      [
        `$owner${index}: String!`,
        `$name${index}: String!`,
        `$expression${index}: String!`,
        // 配布物は1ファイル＝1変数。パスをクエリ本文へ埋め込まないのは、値を必ず変数で渡す
        // という他の箇所と同じ方針（`SHARED_FILE_SPECS`は固定値だが形を揃える）
        ...SHARED_FILE_SPECS.map((_spec, fileIndex) => `$shared${index}_${fileIndex}: String!`),
      ].join(", "),
    )
    .join(", ");
  const selections = targets
    .map(
      (_, index) => `  r${index}: repository(owner: $owner${index}, name: $name${index}) {
    isArchived
    object(expression: $expression${index}) {
      ... on Tree { entries { name type object { ... on Blob { text } } } }
    }
${SHARED_FILE_SPECS.map(
  (_spec, fileIndex) =>
    `    ${sharedFileAlias(fileIndex)}: object(expression: $shared${index}_${fileIndex}) { ... on Blob { text } }`,
).join("\n")}
    pullRequests(states: OPEN, first: ${OPEN_PULL_REQUESTS_PER_REPOSITORY}, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes { number title url }
    }
    issues(states: OPEN, first: ${OPEN_ISSUES_PER_REPOSITORY}, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes { number title url }
    }
  }`,
    )
    .join("\n");

  const variables: Record<string, unknown> = {};
  targets.forEach((target, index) => {
    variables[`owner${index}`] = target.ownerLogin;
    variables[`name${index}`] = target.name;
    variables[`expression${index}`] = `${target.defaultBranch}:.github/workflows`;
    SHARED_FILE_SPECS.forEach((spec, fileIndex) => {
      variables[`shared${index}_${fileIndex}`] = `${target.defaultBranch}:${spec.path}`;
    });
  });

  const data = await githubGraphql<Record<string, RepositoryEntry>>(
    token,
    `query(${declarations}) {\n${selections}\n}`,
    variables,
    "共有ワークフローの参照タグ取得",
    // 1リポジトリが読めなくても（DBに残っている削除済みリポジトリなど）残りは表示する
    { allowPartialData: true },
  );

  const refsByRepository = new Map<string, RepositoryRefs>();
  targets.forEach((target, index) => {
    const repository = data[`r${index}`];
    const entries = repository?.object?.entries ?? [];
    const refs: WorkflowTagRef[] = [];
    const files: string[] = [];
    const callerContents: Record<string, string> = {};
    for (const entry of entries) {
      if (entry.type !== "blob" || !entry.name.endsWith(".yml")) continue;
      files.push(entry.name);
      // バイナリや巨大ファイルでは text が null になる。ワークフローYAMLでは起こらない想定
      if (typeof entry.object?.text !== "string") continue;

      callerContents[entry.name] = entry.object.text;
      const ref = extractWorkflowTagRef(entry.name, entry.object.text);
      if (ref) refs.push(ref);
    }

    const sharedFiles: Record<string, string | null> = {};
    SHARED_FILE_SPECS.forEach((spec, fileIndex) => {
      const blob = repository?.[sharedFileAlias(fileIndex)] as BlobText | undefined;
      sharedFiles[spec.path] = typeof blob?.text === "string" ? blob.text : null;
    });

    const pullRequests = (repository?.pullRequests?.nodes ?? []).filter(
      (node): node is OpenPullRequest => node !== null,
    );
    refsByRepository.set(target.fullName, {
      refs,
      files,
      callerContents,
      sharedFiles,
      pullRequests,
      issues: (repository?.issues?.nodes ?? []).filter(
        (node): node is OpenPullRequest => node !== null,
      ),
      archived: repository?.isArchived === true,
      unverified: repository == null,
    });
  });
  return refsByRepository;
}

/**
 * 配布元（issue-deckの`main`）の配布物の本文を読む（#2240）。
 *
 * **`main`から読む。** 配布ワークフローは`ref: main`で起動し`actions/checkout`が`main`を
 * 取るため、実際に配られるのは`main`の内容。ここを`develop`にすると、まだ本番へ出ていない
 * 内容を基準に「古い」と判定してしまい、画面の件数と配られる中身が食い違う。
 *
 * **読めなければ空で返す。** `compareSharedFiles`は配布元が読めないファイルを対象にしないため、
 * 取得に失敗しても「全リポジトリが配布対象」にはならない（一覧自体は出す）。
 */
async function fetchSharedFileSources(token: string): Promise<Record<string, string | null>> {
  const [owner, name] = SOURCE_REPOSITORY.split("/");
  const declarations = SHARED_FILE_SPECS.map(
    (_spec, fileIndex) => `$shared${fileIndex}: String!`,
  ).join(", ");
  const selections = SHARED_FILE_SPECS.map(
    (_spec, fileIndex) =>
      `    ${sharedFileAlias(fileIndex)}: object(expression: $shared${fileIndex}) { ... on Blob { text } }`,
  ).join("\n");

  const variables: Record<string, unknown> = { owner, name };
  SHARED_FILE_SPECS.forEach((spec, fileIndex) => {
    variables[`shared${fileIndex}`] = `main:${spec.path}`;
  });

  try {
    const data = await githubGraphql<{ repository: Record<string, unknown> | null }>(
      token,
      `query($owner: String!, $name: String!, ${declarations}) {
  repository(owner: $owner, name: $name) {
${selections}
  }
}`,
      variables,
      "配布する共有ファイルの取得",
    );

    const sources: Record<string, string | null> = {};
    SHARED_FILE_SPECS.forEach((spec, fileIndex) => {
      const blob = data.repository?.[sharedFileAlias(fileIndex)] as BlobText | undefined;
      sources[spec.path] = typeof blob?.text === "string" ? blob.text : null;
    });
    return sources;
  } catch (error) {
    console.warn(`[workflow-tags] 配布する共有ファイルを取得できませんでした: ${String(error)}`);
    return {};
  }
}

/**
 * 対象リポジトリすべての参照状況を集める。
 *
 * 対象は**連携済みかつアーカイブ済みでない**リポジトリすべて。**アーカイブの判定はDBの値だけに
 * 頼らず、GitHubの現在の`isArchived`も見る**（#5884）。DBの`archived`はリポジトリの再同期などで
 * しか更新されないため、アーカイブした`meisai-lab`が配布対象に残り続けた。**共有ワークフローを参照して
 * いるかどうかだけで絞る**（参照が無いものは下のループで落とす）。issue-deck 自身は
 * ローカルパス参照（`uses: ./.github/workflows/...`）でタグを持たないため結果に現れない。
 *
 * **`hasClaudeWorkflow: true`で絞ってはいけない**（#2303）。あれは
 * `claude-issue-dispatch.yml`の有無、つまり**無人実行に対応しているか**の列であって、
 * 「共有ワークフローを参照しているか」とは別の軸。絞っていた間、タグだけを参照している
 * `vps`・`docs`・`subpc`・`claude-config`・`question`は配布対象から永久に外れており、
 * タグを配るたびに手作業が残っていた（`docs/supported-repositories.md`に既知の制約として
 * 書いてあった）。実害として、#2294で`schedule`ジョブを外した`workflows/v27`を配っても
 * **課金が発生している4リポジトリには1件もPRが作られず**、目的の従量課金停止が達成できて
 * いなかった。母集団の取り方は`/api/repositories/release-pending-merges`が#1727で同じ
 * 代用を取り除いたのと同じ形にしてある。
 */
export async function collectWorkflowTags(userId: string): Promise<WorkflowTagOverview> {
  const repositories = await db.repository.findMany({
    where: {
      archived: false,
      installation: { userInstallations: { some: { userId } } },
    },
    select: {
      fullName: true,
      ownerLogin: true,
      name: true,
      defaultBranch: true,
      installation: { select: { installationId: true } },
    },
    orderBy: { fullName: "asc" },
  });

  if (repositories.length === 0) {
    return {
      latest: null,
      repositories: [],
      propagation: null,
      repairPropagation: null,
      sharedFilePropagation: null,
      sourceAhead: null,
      unverifiedRepositories: [],
    };
  }

  // インストールごとにトークンを取り直す。1ユーザーが複数インストールを持つことがある
  const tokens = new Map<number, string>();
  const tokenFor = async (installationId: number): Promise<string> => {
    const cached = tokens.get(installationId);
    if (cached) return cached;
    const token = await getInstallationToken(installationId);
    tokens.set(installationId, token);
    return token;
  };

  const firstToken = await tokenFor(repositories[0]!.installation.installationId);
  const [latest, sharedFileSources] = await Promise.all([
    fetchLatestWorkflowTag(firstToken),
    fetchSharedFileSources(firstToken),
  ]);

  // トークンはインストール単位なので、1本のクエリに混ぜられるのは同じインストールのぶんだけ
  const byInstallation = new Map<number, TargetRepository[]>();
  for (const repository of repositories) {
    const installationId = repository.installation.installationId;
    const targets = byInstallation.get(installationId) ?? [];
    targets.push(repository);
    byInstallation.set(installationId, targets);
  }

  const refsByRepository = new Map<string, RepositoryRefs>();
  for (const [installationId, targets] of byInstallation) {
    const token = await tokenFor(installationId);
    for (let start = 0; start < targets.length; start += REPOSITORIES_PER_QUERY) {
      const chunk = targets.slice(start, start + REPOSITORIES_PER_QUERY);
      const refs = await fetchRefsBatch(chunk, token);
      for (const [fullName, value] of refs) refsByRepository.set(fullName, value);
    }
  }

  const statuses: WorkflowTagStatus[] = [];
  const unverifiedRepositories: string[] = [];
  for (const repository of repositories) {
    const result = refsByRepository.get(repository.fullName);
    if (!result || result.unverified) {
      unverifiedRepositories.push(repository.fullName);
      continue;
    }
    // アーカイブ済みは読み取り専用でPRを作れない。一覧・件数・3種の配布先のすべてから外す（#5884）
    if (result.archived) continue;
    // 共有ワークフローを参照していないリポジトリは表示しても意味がないため落とす
    if (!result || result.refs.length === 0) continue;

    const updatePullRequest: WorkflowTagPullRequest | null = findWorkflowTagPullRequest(
      result.pullRequests,
      latest,
    );
    statuses.push(
      evaluateWorkflowTags(
        repository.fullName,
        result.refs,
        latest,
        updatePullRequest,
        {
          files: result.files,
          contents: result.callerContents,
          pullRequest: findRepairWorkflowPullRequest(result.pullRequests),
          defaultBranch: repository.defaultBranch,
          initialSetupIssue: findInitialSetupIssue(result.issues),
        },
        {
          source: sharedFileSources,
          target: result.sharedFiles,
          pullRequest: findSharedFilePullRequest(result.pullRequests),
        },
      ),
    );
  }

  const [propagation, repairPropagation, sharedFilePropagation, sourceAhead] = await Promise.all([
    fetchPropagationRun(firstToken, PROPAGATE_WORKFLOW_FILE),
    fetchPropagationRun(firstToken, PROPAGATE_REPAIR_WORKFLOW_FILE),
    fetchPropagationRun(firstToken, PROPAGATE_SHARED_FILES_WORKFLOW_FILE),
    fetchSourceAhead(firstToken, latest),
  ]);

  return {
    latest,
    repositories: statuses,
    propagation,
    repairPropagation,
    sharedFilePropagation,
    sourceAhead,
    unverifiedRepositories,
  };
}

/**
 * 配布ワークフローの最新の実行を取る。**取れなくても一覧は出す**（実行状態が分からない
 * だけで、参照タグの状況は独立して読めるため）。
 */
async function fetchPropagationRun(
  token: string,
  workflowFile: string,
): Promise<PropagationRun | null> {
  const [owner, repo] = SOURCE_REPOSITORY.split("/");
  try {
    const run = await fetchLatestWorkflowRun(owner!, repo!, workflowFile, token);
    if (!run) return null;
    return {
      status: run.status,
      conclusion: run.conclusion,
      htmlUrl: run.htmlUrl,
      createdAt: run.createdAt,
    };
  } catch (error) {
    console.warn(`[workflow-tags] 配布ワークフローの実行を取得できませんでした: ${String(error)}`);
    return null;
  }
}

/** タグ更新PRを一括作成するワークフロー（issue-deck 側） */
const PROPAGATE_WORKFLOW_FILE = "propagate-workflow-tag.yml";

/** 不足している自動修復callerを配るワークフロー（issue-deck 側。#1948） */
const PROPAGATE_REPAIR_WORKFLOW_FILE = "propagate-repair-workflows.yml";

/** ワークフロー以外の配布物を更新するワークフロー（issue-deck 側。#2240） */
const PROPAGATE_SHARED_FILES_WORKFLOW_FILE = "propagate-shared-files.yml";

export type CreateWorkflowTagResult = {
  created: boolean;
  /** 切ったタグ。既に存在した場合もそのタグ名を返す */
  tag: string | null;
  /** タグが指すコミット（短縮なし） */
  sha: string | null;
  reason?: "no_latest" | "already_exists" | "not_synced" | "no_diff";
  message?: string;
};

/**
 * 次の版数のタグを `main` に切る（#1876）。
 *
 * **配布はここまで自動化されていて、残っていたのはこの1操作だけだった。** タグを切るためだけに
 * `71.manual-step` のIssueが v20・v21・v22 と毎回起票されていた（#1739・#1795・#1870）。
 *
 * **`main` に対して切る。** `develop` の内容を配ると、まだ本番へ出ていないワークフローが
 * 全リポジトリで走り出す。参照するのは `main` の先端で、`develop` は見ない。
 *
 * **人の確認点は残す。** 「配るタグは人の確認を通してから切る」という運用
 * （`.github/workflows/propagate-workflow-tag.yml` のコメント）は、画面のボタンを押す行為で
 * 満たされる。自動では切らない。
 */
export async function createNextWorkflowTag(userId: string): Promise<CreateWorkflowTagResult> {
  const overview = await collectWorkflowTags(userId);
  if (!overview.latest) {
    return {
      created: false,
      tag: null,
      sha: null,
      reason: "no_latest",
      message: "issue-deck側の最新タグを取得できませんでした。",
    };
  }

  const current = parseWorkflowTagVersion(overview.latest);
  if (current === null) {
    return {
      created: false,
      tag: overview.latest,
      sha: null,
      reason: "no_latest",
      message: `最新タグの版数を読めません（${overview.latest}）。`,
    };
  }

  // 配布物（.github/workflows・.github/prompts）の中身が最新タグと同じなら切らない（#2941）。
  // わからない場合（hasContentDiffがnull）はブロックしない
  if (overview.sourceAhead?.hasContentDiff === false) {
    return {
      created: false,
      tag: overview.latest,
      sha: null,
      reason: "no_diff",
      message: `main は ${overview.latest} と同じ内容です。配布できる差分がありません。`,
    };
  }

  const next = `workflows/v${current + 1}`;

  const [owner, repo] = SOURCE_REPOSITORY.split("/");
  const source = await db.repository.findFirst({
    where: { fullName: SOURCE_REPOSITORY },
    select: { installation: { select: { installationId: true } } },
  });
  if (!source) {
    return {
      created: false,
      tag: next,
      sha: null,
      reason: "not_synced",
      message: `${SOURCE_REPOSITORY} が同期されていません。`,
    };
  }

  const token = await getInstallationToken(source.installation.installationId);

  // **`main` の先端を取る。** ここを `develop` にすると、本番へ出ていない内容が配られる
  const headRes = await githubFetch(`${GITHUB_API}/repos/${owner}/${repo}/commits/main`, token);
  if (!headRes.ok) {
    const detail = await headRes.text().catch(() => "");
    throw new GithubApiError(
      headRes.status,
      `GitHub API request failed: ${headRes.status} commits/main ${detail}`,
    );
  }
  const head = (await headRes.json()) as { sha?: string };
  if (!head.sha) {
    return {
      created: false,
      tag: next,
      sha: null,
      reason: "not_synced",
      message: "mainの先端を取得できませんでした。",
    };
  }

  const res = await githubFetch(`${GITHUB_API}/repos/${owner}/${repo}/git/refs`, token, {
    method: "POST",
    body: { ref: `refs/tags/${next}`, sha: head.sha },
  });

  // 既に同じタグがある（二重クリック・別タブからの操作）。**エラーにはしない**——
  // 呼び出し側はこのあと配布へ進むので、狙った版数が存在していれば目的は果たせている
  if (res.status === 422) {
    return {
      created: false,
      tag: next,
      sha: head.sha,
      reason: "already_exists",
      message: `${next} は既に存在します。`,
    };
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(
      res.status,
      `GitHub API request failed: ${res.status} git/refs ${detail}`,
    );
  }

  return { created: true, tag: next, sha: head.sha };
}

export type DispatchPropagationResult = {
  dispatched: boolean;
  tag: string | null;
  repositories: string[];
  /** 起動しなかった理由。`running`のときだけ呼び出し側が409にする */
  reason?: "running" | "no_targets" | "no_tag";
  message?: string;
};

/**
 * 更新が必要なリポジトリへ、タグを上げるPRを作るワークフローを起動する（#1173）。
 *
 * **対象はここ（DBを持つissue-deck側）で決めて渡す。** ワークフロー側で再検知すると、
 * 画面に出ている一覧と実際の対象がずれる。
 *
 * 起動するだけで、PRの作成自体はActions側が行う。ローカルのチェックアウトに依存せず、
 * 同じ処理を手動起動でも使えるようにするため。
 *
 * **二重起動はここで止める**（#1602）。画面のボタンを無効にするだけでは、リロード後や
 * 別のタブからは押せてしまう。実行中かどうかの正はGitHub側のrunなので、それを見て断る。
 * 更新PRが既にopenのリポジトリを対象から外すのも同じ理由で、仮に起動が重なっても
 * 同じリポジトリへ2本目のPRは作られない。
 *
 * `autoMerge`が真のとき、配布先ではIssueを作らずPRだけを作り、CI通過後に自動マージする
 * （`.github/scripts/propagate-workflow-tag.sh`）。
 */
export async function dispatchPropagation(
  userId: string,
  autoMerge: boolean,
): Promise<DispatchPropagationResult> {
  const overview = await collectWorkflowTags(userId);
  if (!overview.latest) {
    return {
      dispatched: false,
      tag: null,
      repositories: [],
      reason: "no_tag",
      message: "issue-deck側の最新タグを取得できませんでした。",
    };
  }

  const decision = canStartPropagation(overview.propagation);
  if (!decision.allowed) {
    return {
      dispatched: false,
      tag: overview.latest,
      repositories: [],
      reason: decision.reason,
      message: decision.message,
    };
  }

  const targets = propagationTargets(overview.repositories).map((status) => status.fullName);

  // 対象が無いのに起動すると、何もしないrunが履歴に残って紛らわしい
  if (targets.length === 0) {
    return { dispatched: false, tag: overview.latest, repositories: [], reason: "no_targets" };
  }

  const [owner, repo] = SOURCE_REPOSITORY.split("/");
  const source = await db.repository.findFirst({
    where: { fullName: SOURCE_REPOSITORY },
    select: { installation: { select: { installationId: true } } },
  });
  if (!source) {
    throw new Error(`${SOURCE_REPOSITORY} が同期されていません`);
  }

  const token = await getInstallationToken(source.installation.installationId);
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${PROPAGATE_WORKFLOW_FILE}/dispatches`;
  const res = await githubFetch(url, token, {
    method: "POST",
    body: {
      ref: "main",
      inputs: {
        tag: overview.latest,
        repositories: JSON.stringify(targets),
        // workflow_dispatchのinputsは文字列で渡す（booleanのinputでも"true"/"false"）
        auto_merge: autoMerge ? "true" : "false",
      },
    },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(res.status, `GitHub API request failed: ${res.status} ${url} ${detail}`);
  }

  return { dispatched: true, tag: overview.latest, repositories: targets };
}

export type DispatchRepairPropagationResult = {
  dispatched: boolean;
  /** 配布先とファイルの組。画面の件数表示にそのまま使う */
  targets: { repository: string; workflows: string[] }[];
  /** 起動しなかった理由。`running`のときだけ呼び出し側が409にする */
  reason?: "running" | "no_targets";
  message?: string;
};

/**
 * 置かれていないcallerが有るリポジトリへ、それを追加するPRを作るワークフローを起動する（#1948・#1475）。
 *
 * **なぜ要るか。** 画面の「コンフリクトを自動解消」「CI失敗を自動修正」は
 * `workflow_dispatch`でcallerを起動するため、callerが無いリポジトリでは押しても
 * 404で何も起きない。実測ではフリートのうち3リポジトリしか持っていなかった。
 *
 * **対象はここ（DBを持つissue-deck側）で決めて渡す。** ワークフロー側で再検知すると、
 * 画面に出ている一覧と実際の対象がずれる（タグ配布と同じ方針）。
 *
 * **自動マージはしない。** 配るのは新しいワークフローファイルそのもので、
 * `@workflows/vN`の機械的な置換（#1602で自動マージの例外にしたもの）とは別物のため、
 * 各リポジトリのPRは人が確認してマージする。
 */
export async function dispatchRepairPropagation(
  userId: string,
): Promise<DispatchRepairPropagationResult> {
  const overview = await collectWorkflowTags(userId);

  const decision = canStartRepairPropagation(overview.repairPropagation);
  if (!decision.allowed) {
    return { dispatched: false, targets: [], reason: decision.reason, message: decision.message };
  }

  const targets = repairPropagationTargets(overview.repositories).map((status) => ({
    repository: status.fullName,
    // 不足しているものと壊れているものの両方を渡す（#2330）
    workflows: repairPropagationWorkflows(status),
  }));

  // 対象が無いのに起動すると、何もしないrunが履歴に残って紛らわしい
  if (targets.length === 0) {
    return { dispatched: false, targets: [], reason: "no_targets" };
  }

  const [owner, repo] = SOURCE_REPOSITORY.split("/");
  const source = await db.repository.findFirst({
    where: { fullName: SOURCE_REPOSITORY },
    select: { installation: { select: { installationId: true } } },
  });
  if (!source) {
    throw new Error(`${SOURCE_REPOSITORY} が同期されていません`);
  }

  const token = await getInstallationToken(source.installation.installationId);
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${PROPAGATE_REPAIR_WORKFLOW_FILE}/dispatches`;
  const res = await githubFetch(url, token, {
    method: "POST",
    // 配布処理・雛形は`main`のものを使う（配るワークフローはタグ配布と揃えて本番の内容にする）
    body: { ref: "main", inputs: { targets: JSON.stringify(targets) } },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(
      res.status,
      `GitHub API request failed: ${res.status} ${url} ${detail}`,
    );
  }

  return { dispatched: true, targets };
}

export type DispatchSharedFilePropagationResult = {
  dispatched: boolean;
  /** 配布先とファイルの組。画面の件数表示にそのまま使う */
  targets: { repository: string; files: string[] }[];
  /** 起動しなかった理由。`running`のときだけ呼び出し側が409にする */
  reason?: "running" | "no_targets";
  message?: string;
};

/**
 * 配布物（ワークフロー以外）が古いリポジトリへ、最新版へ更新するPRを作るワークフローを
 * 起動する（#2240）。
 *
 * **なぜ要るか。** 各リポジトリの`.github/scripts/`へコピーして使う運用のスクリプトは、
 * issue-deck側を直しても行き渡らない。既にある配布の仕組みへ載せることで、個別のIssueを
 * 立てずに済ませる。現在、配布物は無い（`SHARED_FILE_SPECS`は空。Signaly廃止。#5180）。
 *
 * **対象はここ（DBを持つissue-deck側）で決めて渡す。** ワークフロー側で再検知すると、
 * 画面に出ている一覧と実際の対象がずれる（タグ配布・caller配布と同じ方針）。
 *
 * **自動マージはしない。** caller配布と同じく、配布先でPRを確認してマージする。
 * 独自の変更が入っているリポジトリ（`customizedSharedFiles`）では上書きで消える行があるため、
 * 人が読む余地を必ず残す。
 */
export async function dispatchSharedFilePropagation(
  userId: string,
): Promise<DispatchSharedFilePropagationResult> {
  const overview = await collectWorkflowTags(userId);

  const decision = canStartSharedFilePropagation(overview.sharedFilePropagation);
  if (!decision.allowed) {
    return { dispatched: false, targets: [], reason: decision.reason, message: decision.message };
  }

  // **`files`は空になりうる**（#2421）。通知スクリプトは最新なのに、`deploy.yml`・
  // `release.yml`へのリリース通知envの追加だけが残っているリポジトリがある。配るファイルは
  // 無いが、その1行は同じPRが運ぶ（ワークフロー側の入力検証も空配列を通す）。
  const targets = sharedFilePropagationTargets(overview.repositories).map((status) => ({
    repository: status.fullName,
    files: status.outdatedSharedFiles,
  }));

  // 対象が無いのに起動すると、何もしないrunが履歴に残って紛らわしい
  if (targets.length === 0) {
    return { dispatched: false, targets: [], reason: "no_targets" };
  }

  const [owner, repo] = SOURCE_REPOSITORY.split("/");
  const source = await db.repository.findFirst({
    where: { fullName: SOURCE_REPOSITORY },
    select: { installation: { select: { installationId: true } } },
  });
  if (!source) {
    throw new Error(`${SOURCE_REPOSITORY} が同期されていません`);
  }

  const token = await getInstallationToken(source.installation.installationId);
  const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${PROPAGATE_SHARED_FILES_WORKFLOW_FILE}/dispatches`;
  const res = await githubFetch(url, token, {
    method: "POST",
    // 配る中身も`main`のものを使う（画面が「古い」と判定した基準と揃える）
    body: { ref: "main", inputs: { targets: JSON.stringify(targets) } },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new GithubApiError(
      res.status,
      `GitHub API request failed: ${res.status} ${url} ${detail}`,
    );
  }

  return { dispatched: true, targets };
}
