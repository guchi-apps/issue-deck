import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const repositoryFindMany = vi.fn();
const getInstallationToken = vi.fn();
const githubFetch = vi.fn();

const repositoryFindFirst = vi.fn();

import { SHARED_FILE_SPECS, type SharedFileSpec } from "@/lib/workflow-tags";

/**
 * 現在、配布物は無い（`SHARED_FILE_SPECS`は空。#5180）ので、配布の仕組みを確かめるあいだだけ
 * テスト用の定義を足す。
 */
const TEST_SPEC: SharedFileSpec = { path: ".github/scripts/example.sh", label: "例のスクリプト" };
beforeAll(() => {
  (SHARED_FILE_SPECS as SharedFileSpec[]).push(TEST_SPEC);
});
afterAll(() => {
  (SHARED_FILE_SPECS as SharedFileSpec[]).splice(0);
});

vi.mock("@/lib/db", () => ({
  db: {
    repository: {
      get findMany() {
        return repositoryFindMany;
      },
      get findFirst() {
        return repositoryFindFirst;
      },
    },
  },
}));

vi.mock("@/lib/github/app-auth", () => ({
  get getInstallationToken() {
    return getInstallationToken;
  },
}));

vi.mock("@/lib/github/request", () => ({
  GITHUB_API: "https://api.github.com",
  get githubFetch() {
    return githubFetch;
  },
}));

import {
  collectWorkflowTags,
  createNextWorkflowTag,
  dispatchPropagation,
  dispatchSharedFilePropagation,
  fetchChangeReasons,
  extractCommitIssueNumber,
} from "@/lib/github/workflow-tags";

function repo(fullName: string, installationId = 42) {
  const [ownerLogin, name] = fullName.split("/");
  return {
    fullName,
    ownerLogin,
    name,
    defaultBranch: "develop",
    installation: { installationId },
  };
}

const CALLER = `jobs:
  dispatch:
    uses: guchi-apps/issue-deck/.github/workflows/reusable-ci-fix.yml@workflows/v11
    with:
      prompts-ref: workflows/v11
`;

/** GraphQLのTreeエントリ（ファイル1件ぶん） */
function blob(name: string, text: string | null = CALLER) {
  return { name, type: "blob", object: text === null ? null : { text } };
}

function ok(body: unknown) {
  // ETagの条件付きGET（配布ワークフローのrun取得）が`headers.get`を読むため付ける。
  // etagを返さなければプロセス内キャッシュには入らず、テスト間で持ち越さない
  return { ok: true, status: 200, json: async () => body, headers: new Headers() };
}

/** 配布ワークフローの実行（`propagate-workflow-tag.yml`の最新run） */
function run(status: string, conclusion: string | null = null) {
  return {
    status,
    conclusion,
    html_url: "https://github.com/guchi-apps/issue-deck/actions/runs/1",
    created_at: "2026-08-15T10:00:00.000Z",
  };
}

type GraphqlCall = { query: string; variables: Record<string, unknown> };

/** `githubFetch`へ渡されたGraphQLのクエリと変数を読む */
function graphqlCalls(): GraphqlCall[] {
  return githubFetch.mock.calls
    .filter((call) => String(call[0]).endsWith("/graphql"))
    .map((call) => (call[2] as { body: GraphqlCall }).body);
}

type RouteHandlers = {
  tags?: string[] | null;
  entries?: Record<string, unknown[]>;
  /** リポジトリごとのopenなPR（更新PRの検知に使う） */
  pullRequests?: Record<string, { number: number; title: string; url: string }[]>;
  /** 配布ワークフローの最新run。省略すると「1度も動いていない」 */
  latestRun?: ReturnType<typeof run> | null;
  /** 配布元（issue-deckの`main`）の共有ファイルの本文（#2240）。省略すると読めなかった扱い */
  sharedFileSource?: string | null;
  /** リポジトリごとの共有ファイルの本文（#2240）。省略すると置かれていない扱い */
  sharedFiles?: Record<string, string | null>;
  /** GitHub上でアーカイブ済みのリポジトリ（#5884） */
  archived?: string[];
  /**
   * `main`が最新タグより進んでいるコミット数（#2476）。省略すると取得できなかった扱い
   * （タグが無い・比較が返らない）
   */
  aheadBy?: number | null;
  /**
   * 配布物（`.github/workflows`・`.github/prompts`）の内容がタグと`main`で同じか（#2941）。
   * 省略するとtree OIDを返さない（取得できなかった扱い）
   */
  hasContentDiff?: boolean;
  /** `commits/main`が返すSHA（#1876）。`createNextWorkflowTag`のテストで使う */
  mainSha?: string;
};

/**
 * GitHubの応答を組み立てる簡易ルータ。
 *
 * 実装が投げるのは「最新タグ」「リポジトリごとのTreeとopen PR」のGraphQL 2種類と、
 * 配布ワークフローの最新runを取るRESTだけ。クエリ文字列とURLで見分ける。
 * Treeの応答はエイリアス（`r0`・`r1`…）に対応付けて返す。
 */
function route(handlers: RouteHandlers) {
  return (url: string, _token: string, options?: { body?: GraphqlCall }) => {
    if (String(url).includes("/actions/workflows/")) {
      const runs = handlers.latestRun ? [handlers.latestRun] : [];
      return Promise.resolve(ok({ workflow_runs: runs }));
    }
    // タグを`main`の先端へ切る2手順（#1876）。`createNextWorkflowTag`だけが呼ぶ
    if (String(url).endsWith("/commits/main")) {
      return Promise.resolve(ok({ sha: handlers.mainSha ?? "main-sha" }));
    }
    if (String(url).endsWith("/git/refs")) {
      return Promise.resolve(ok({}));
    }
    if (!String(url).endsWith("/graphql")) return Promise.resolve(ok({}));

    const body = options?.body;
    if (body?.query.includes("refPrefix")) {
      if (handlers.tags === null) return Promise.resolve(ok({ errors: [{ message: "boom" }] }));
      const nodes = (handlers.tags ?? []).map((name) => ({ name }));
      return Promise.resolve(ok({ data: { repository: { refs: { nodes } } } }));
    }

    // 配布元の進み具合（#2476）と配布物の内容比較（#2941）。タグを基点に`main`と比べる
    if (body?.query.includes("compare(headRef")) {
      const aheadBy = handlers.aheadBy ?? null;
      const repository: Record<string, unknown> = {
        ref: aheadBy === null ? null : { compare: { aheadBy } },
      };
      if (handlers.hasContentDiff !== undefined) {
        const mainOid = handlers.hasContentDiff ? "oid-main-changed" : "oid-same";
        // .github/workflows は reusable-*.yml だけをエントリに含める（自分用ファイルは
        // 比較対象に入らないことを、名前を混ぜたエントリで確かめるテストが別途ある）
        repository.tagWorkflows = {
          entries: [{ name: "reusable-issue-dispatch.yml", oid: "oid-same" }],
        };
        repository.mainWorkflows = {
          entries: [{ name: "reusable-issue-dispatch.yml", oid: mainOid }],
        };
        repository.tagBlob0 = { oid: "oid-same" };
        repository.mainBlob0 = { oid: "oid-same" };
        repository.tagBlob1 = { oid: "oid-same" };
        repository.mainBlob1 = { oid: "oid-same" };
        repository.tagTree0 = { entries: [{ name: "review-develop.md", oid: "oid-same" }] };
        repository.mainTree0 = { entries: [{ name: "review-develop.md", oid: "oid-same" }] };
      }
      return Promise.resolve(ok({ data: { repository } }));
    }

    // 配布する共有ファイルの本文（#2240）。配布元1リポジトリぶんなので、変数は添字なしの
    // `owner`・`name`になる（リポジトリごとの取得は`owner0`・`name0`…）
    if (body?.variables && "name" in body.variables) {
      const text = handlers.sharedFileSource ?? null;
      return Promise.resolve(
        ok({ data: { repository: { sf0: text === null ? null : { text } } } }),
      );
    }

    const data: Record<string, unknown> = {};
    const variables = body?.variables ?? {};
    for (const key of Object.keys(variables)) {
      const match = /^name(\d+)$/.exec(key);
      if (!match) continue;
      const index = match[1];
      const fullName = `${variables[`owner${index}`]}/${variables[`name${index}`]}`;
      const entries = handlers.entries?.[fullName] ?? [blob("claude-issue-dispatch.yml")];
      const nodes = handlers.pullRequests?.[fullName] ?? [];
      const sharedFile = handlers.sharedFiles?.[fullName] ?? null;
      data[`r${index}`] = {
        isArchived: handlers.archived?.includes(fullName) ?? false,
        object: { entries },
        sf0: sharedFile === null ? null : { text: sharedFile },
        pullRequests: { nodes },
      };
    }
    return Promise.resolve(ok({ data }));
  };
}

describe("collectWorkflowTags", () => {
  beforeEach(() => {
    repositoryFindMany.mockReset().mockResolvedValue([repo("guchi-apps/car-care")]);
    getInstallationToken.mockReset().mockResolvedValue("token");
    githubFetch.mockReset();
  });

  it("最新タグと各リポジトリの参照タグを返す", async () => {
    githubFetch.mockImplementation(
      route({ tags: ["workflows/v11", "workflows/v12", "v3.1.3"] }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.latest).toBe("workflows/v12");
    expect(overview.repositories).toHaveLength(1);
    expect(overview.repositories[0]).toMatchObject({
      fullName: "guchi-apps/car-care",
      outdated: true,
      mismatched: false,
    });
  });

  it("mainが最新タグより進んでいるコミット数を返す（#2476）", async () => {
    // 「新しいタグを切って配る」は未更新が0件でも押せるため、押す前の判断材料として出す
    githubFetch.mockImplementation(
      route({ tags: ["workflows/v12"], aheadBy: 48, hasContentDiff: true }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.sourceAhead).toEqual({
      tag: "workflows/v12",
      aheadBy: 48,
      compareUrl: "https://github.com/guchi-apps/issue-deck/compare/workflows/v12...main",
      hasContentDiff: true,
      changedFiles: [".github/workflows/reusable-issue-dispatch.yml"],
      changeReasons: [],
    });
    // 件数だけを取る。RESTの`/compare`は差分のコミットとファイルまで返す
    const compare = graphqlCalls().find((call) => call.query.includes("compare(headRef"));
    expect(compare?.variables).toMatchObject({ tag: "refs/tags/workflows/v12" });
  });

  it("進み具合を取得できなくても一覧は出す（#2476）", async () => {
    githubFetch.mockImplementation(route({ tags: ["workflows/v12"] }));

    const overview = await collectWorkflowTags("user-1");

    expect(overview.sourceAhead).toBeNull();
    expect(overview.repositories).toHaveLength(1);
  });

  it("コミット数が0でなくても配布物のtreeが同じなら hasContentDiff は false（#2941）", async () => {
    // workflows/v32→v33の実例: 40コミット差があったが .github/workflows・.github/prompts の
    // treeは完全に同一だった。aheadByだけでは判定できない
    githubFetch.mockImplementation(
      route({ tags: ["workflows/v12"], aheadBy: 40, hasContentDiff: false }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.sourceAhead).toMatchObject({ aheadBy: 40, hasContentDiff: false });
  });

  /** compare(headRef)の応答をカスタムのrepositoryオブジェクトへ差し替える（他のクエリは`route`のまま） */
  function withContentDiffRepository(repository: Record<string, unknown>) {
    const base = route({ tags: ["workflows/v12"], aheadBy: 2 });
    githubFetch.mockImplementation((url: string, token: string, options?: { body?: GraphqlCall }) => {
      const body = options?.body;
      if (body?.query.includes("compare(headRef")) {
        return Promise.resolve(ok({ data: { repository: { ref: { compare: { aheadBy: 2 } }, ...repository } } }));
      }
      return base(url, token, options);
    });
  }

  it(".github/workflowsの自分用ファイル（reusable-で始まらない）だけが変わっても hasContentDiff は false のまま（#2941）", async () => {
    // workflows/v30→v31の実例: deploy.yml等2件しか変わっていないのに配布先には何も届かない。
    // ディレクトリ全体で比較すると誤って「差分あり」になってしまう
    withContentDiffRepository({
      tagWorkflows: {
        entries: [
          { name: "reusable-issue-dispatch.yml", oid: "same" },
          { name: "deploy.yml", oid: "deploy-tag" },
        ],
      },
      mainWorkflows: {
        entries: [
          { name: "reusable-issue-dispatch.yml", oid: "same" },
          { name: "deploy.yml", oid: "deploy-main-changed" },
        ],
      },
      tagBlob0: { oid: "same" },
      mainBlob0: { oid: "same" },
      tagBlob1: { oid: "same" },
      mainBlob1: { oid: "same" },
      tagTree0: { entries: [{ name: "review-develop.md", oid: "same" }] },
      mainTree0: { entries: [{ name: "review-develop.md", oid: "same" }] },
    });

    const overview = await collectWorkflowTags("user-1");

    expect(overview.sourceAhead).toMatchObject({ hasContentDiff: false, changedFiles: [] });
  });

  it("reusable-*.ymlの内容が変わっていれば hasContentDiff は true で変更ファイル名を返す（#2941・#3344）", async () => {
    withContentDiffRepository({
      tagWorkflows: { entries: [{ name: "reusable-issue-dispatch.yml", oid: "tag-oid" }] },
      mainWorkflows: { entries: [{ name: "reusable-issue-dispatch.yml", oid: "main-oid" }] },
      tagBlob0: { oid: "same" },
      mainBlob0: { oid: "same" },
      tagBlob1: { oid: "same" },
      mainBlob1: { oid: "same" },
      tagTree0: { entries: [{ name: "review-develop.md", oid: "same" }] },
      mainTree0: { entries: [{ name: "review-develop.md", oid: "same" }] },
    });

    const overview = await collectWorkflowTags("user-1");

    expect(overview.sourceAhead).toMatchObject({
      hasContentDiff: true,
      changedFiles: [".github/workflows/reusable-issue-dispatch.yml"],
    });
  });

  it("summarize-claude-usage.shだけが変わっていても hasContentDiff は true で変更ファイル名を返す（#2941・#3344）", async () => {
    // reusable-claude-ci-fix.yml等が prompts-ref のcheckout（タグ）から読む、
    // プロンプト以外の配布物（workflows/v31→v32の実例）
    withContentDiffRepository({
      tagWorkflows: { entries: [{ name: "reusable-issue-dispatch.yml", oid: "same" }] },
      mainWorkflows: { entries: [{ name: "reusable-issue-dispatch.yml", oid: "same" }] },
      tagBlob0: { oid: "tag-usage-sh" },
      mainBlob0: { oid: "main-usage-sh" },
      tagBlob1: { oid: "same" },
      mainBlob1: { oid: "same" },
      tagTree0: { entries: [{ name: "review-develop.md", oid: "same" }] },
      mainTree0: { entries: [{ name: "review-develop.md", oid: "same" }] },
    });

    const overview = await collectWorkflowTags("user-1");

    expect(overview.sourceAhead).toMatchObject({
      hasContentDiff: true,
      changedFiles: [".github/scripts/summarize-claude-usage.sh"],
    });
  });

  it(".github/prompts配下で変わったファイル名を返す（#3344）", async () => {
    withContentDiffRepository({
      tagWorkflows: { entries: [{ name: "reusable-issue-dispatch.yml", oid: "same" }] },
      mainWorkflows: { entries: [{ name: "reusable-issue-dispatch.yml", oid: "same" }] },
      tagBlob0: { oid: "same" },
      mainBlob0: { oid: "same" },
      tagBlob1: { oid: "same" },
      mainBlob1: { oid: "same" },
      tagTree0: { entries: [{ name: "review-develop.md", oid: "tag-oid" }] },
      mainTree0: { entries: [{ name: "review-develop.md", oid: "main-oid" }] },
    });

    const overview = await collectWorkflowTags("user-1");

    expect(overview.sourceAhead).toMatchObject({
      hasContentDiff: true,
      changedFiles: [".github/prompts/review-develop.md"],
    });
  });

  it("tree OIDが一部でも取れなければ hasContentDiff は null（#2941）", async () => {
    // わからない場合はブロックしない方針。片方のtreeだけ読めた・読めなかったが起きても
    // 「差分なし」と誤判定してボタンを無効化しないようにする
    githubFetch.mockImplementation(route({ tags: ["workflows/v12"], aheadBy: 3 }));

    const overview = await collectWorkflowTags("user-1");

    expect(overview.sourceAhead).toMatchObject({ aheadBy: 3, hasContentDiff: null });
  });

  it("最新タグが分からなければ進み具合を問い合わせない（#2476）", async () => {
    githubFetch.mockImplementation(route({ tags: [] }));

    const overview = await collectWorkflowTags("user-1");

    expect(overview.sourceAhead).toBeNull();
    expect(graphqlCalls().some((call) => call.query.includes("compare(headRef"))).toBe(false);
  });

  it("アーカイブ済みでない連携リポジトリすべてを対象にする", async () => {
    githubFetch.mockImplementation(route({}));

    await collectWorkflowTags("user-1");

    const [call] = repositoryFindMany.mock.calls;
    expect(call?.[0].where).toEqual(
      expect.objectContaining({ archived: false }),
    );
    // #2303。`claude-issue-dispatch.yml`の有無（＝無人実行に対応しているか）で絞ると、
    // タグだけを参照している`vps`・`docs`・`subpc`・`claude-config`が永久に配布対象から外れる
    expect(call?.[0].where).not.toHaveProperty("hasClaudeWorkflow");
  });

  it("無人実行に対応していないリポジトリも、参照タグを持てば一覧に出す", async () => {
    // #2303。`vps`と同じ構成（`claude-issue-dispatch.yml`は無いが`issue-labels.yml`が
    // 共有ワークフローを参照している）
    repositoryFindMany.mockResolvedValue([repo("guchi-apps/vps")]);
    githubFetch.mockImplementation(
      route({
        tags: ["workflows/v12"],
        entries: {
          "guchi-apps/vps": [blob("ci.yml", null), blob("issue-labels.yml")],
        },
      }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories).toHaveLength(1);
    expect(overview.repositories[0]).toMatchObject({
      fullName: "guchi-apps/vps",
      outdated: true,
      // 無人実行のcallerが無いので、callerの配布の対象にはしない
      missingRepairWorkflows: [],
    brokenRepairWorkflows: [],
    });
  });

  it("DBが未更新でも、GitHubでアーカイブ済みのリポジトリは一覧から外す（#5884）", async () => {
    repositoryFindMany.mockResolvedValue([
      repo("guchi-apps/car-care"),
      repo("guchi-apps/meisai-lab"),
    ]);
    githubFetch.mockImplementation(
      route({ tags: ["workflows/v12"], archived: ["guchi-apps/meisai-lab"] }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories.map((status) => status.fullName)).toEqual([
      "guchi-apps/car-care",
    ]);
    // 読めなかったわけではないので、「確認できません」の扱いにはしない
    expect(overview.unverifiedRepositories).toEqual([]);
    const treeQuery = graphqlCalls().find((call) => call.query.includes("$owner0"));
    expect(treeQuery?.query).toContain("isArchived");
  });

  it("共有ワークフローを参照していないリポジトリは結果に含めない", async () => {
    // issue-deck自身はローカルパス参照（uses: ./...）でタグを持たないため、ここに該当する
    githubFetch.mockImplementation(
      route({
        tags: ["workflows/v12"],
        entries: {
          "guchi-apps/car-care": [
            blob("ci.yml", "jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n"),
          ],
        },
      }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories).toEqual([]);
  });

  it("ディレクトリと .yml 以外は読まない", async () => {
    githubFetch.mockImplementation(
      route({
        tags: ["workflows/v12"],
        entries: {
          "guchi-apps/car-care": [
            blob("claude-issue-dispatch.yml"),
            // 拡張子が違う・Blobでないものを読むと、無関係な `uses:` を拾ってしまう
            blob("README.md", CALLER),
            { name: "shared", type: "tree", object: null },
          ],
        },
      }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories[0]?.refs.map((ref) => ref.file)).toEqual([
      "claude-issue-dispatch.yml",
    ]);
  });

  it("不足しているcallerを、同じ取得結果から割り出す（#1948・#1475）", async () => {
    // 参照タグの解析と同じTreeのentriesを使うため、追加のGitHub API呼び出しは要らない
    githubFetch.mockImplementation(
      route({
        tags: ["workflows/v12"],
        entries: {
          "guchi-apps/car-care": [
            blob("claude-issue-dispatch.yml"),
            blob("release-develop-to-main.yml", CALLER),
            // 版上げcallerは参照タグがv57以上のリポジトリにだけ挙がる（#5945）
            blob("claude-ci-fix.yml", CALLER.replace(/workflows\/v\d+/g, "workflows/v57")),
          ],
        },
      }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories[0]?.missingRepairWorkflows).toEqual([
      "claude-conflict-resolve.yml",
      "claude-pr-repair.yml",
      "claude-review-develop.yml",
      // 旧方式のリリースcallerがあるので、新方式の版上げも不足に挙がる（#5919）
      "release-flow-version.yml",
    ]);
  });

  it("配布PRが既にあれば、それを結果に持たせる（#1948）", async () => {
    // 対象から外す判定に使う。除外しないと押すたびに2本目のPRが作られる
    githubFetch.mockImplementation(
      route({
        tags: ["workflows/v12"],
        pullRequests: {
          "guchi-apps/car-care": [
            {
              number: 12,
              title: "不足しているワークフローを追加する",
              url: "https://github.com/guchi-apps/car-care/pull/12",
            },
          ],
        },
      }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories[0]?.repairPullRequest?.number).toBe(12);
  });

  it("リポジトリ数ぶんの往復をしない（1クエリにまとめる）", async () => {
    // 元はリポジトリあたり 1 + ワークフロー数のRESTリクエストで、実測141回・42秒かかっていた（#1503）
    repositoryFindMany.mockResolvedValue([
      repo("guchi-apps/car-care"),
      repo("guchi-apps/solitaire"),
      repo("guchi-apps/dayspan"),
    ]);
    githubFetch.mockImplementation(route({ tags: ["workflows/v12"] }));

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories).toHaveLength(3);
    // 最新タグ用の1本、配布する共有ファイルの本文用の1本（#2240）、配布元の進み具合用の
    // 1本（#2476）、3リポジトリぶんをまとめた1本だけ。
    // **リポジトリが増えても増えるのは最後の1本の中身だけ**
    expect(graphqlCalls()).toHaveLength(4);
    // GraphQLの4本＋配布ワークフロー3種（タグ配布・不足callerの配布・共有ファイルの更新）の
    // 最新run（REST・ETagの条件付きGET）の3本
    expect(githubFetch.mock.calls).toHaveLength(7);
  });

  it("タグ取得に失敗しても結果を返し、latest は null になる", async () => {
    // ここで全リポジトリを「古い」と表示すると、誤って一斉配布を促してしまう
    githubFetch.mockImplementation(route({ tags: null }));

    const overview = await collectWorkflowTags("user-1");

    expect(overview.latest).toBeNull();
    expect(overview.repositories[0]?.outdated).toBe(false);
  });

  it("一部のリポジトリが読めなくても残りを返す", async () => {
    // 削除済みリポジトリがDBに残っている場合、GraphQLはそのエイリアスだけnullにして
    // data と errors を同時に返す。全体を失敗にするとパネルごと出なくなる
    repositoryFindMany.mockResolvedValue([repo("guchi-apps/car-care"), repo("guchi-apps/gone")]);
    githubFetch.mockImplementation((url: string, _token: string, options?: { body?: GraphqlCall }) => {
      if (options?.body?.query.includes("refPrefix")) {
        return Promise.resolve(ok({ data: { repository: { refs: { nodes: [{ name: "workflows/v11" }] } } } }));
      }
      return Promise.resolve(
        ok({
          data: { r0: { object: { entries: [blob("claude-issue-dispatch.yml")] } }, r1: null },
          errors: [{ message: "Could not resolve to a Repository" }],
        }),
      );
    });

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories.map((status) => status.fullName)).toEqual([
      "guchi-apps/car-care",
    ]);
  });

  it("同じインストールのトークンは取り直さない", async () => {
    repositoryFindMany.mockResolvedValue([
      repo("guchi-apps/car-care", 42),
      repo("guchi-apps/solitaire", 42),
    ]);
    githubFetch.mockImplementation(route({ tags: ["workflows/v12"] }));

    await collectWorkflowTags("user-1");

    expect(getInstallationToken).toHaveBeenCalledTimes(1);
  });

  it("インストールが違うリポジトリは同じクエリに混ぜない", async () => {
    // トークンはインストール単位。混ぜると片方が権限不足で落ちる
    repositoryFindMany.mockResolvedValue([
      repo("guchi-apps/car-care", 42),
      repo("other-org/app", 99),
    ]);
    getInstallationToken.mockImplementation(async (id: number) => `token-${id}`);
    githubFetch.mockImplementation(route({ tags: ["workflows/v11"] }));

    await collectWorkflowTags("user-1");

    const treeCalls = githubFetch.mock.calls.filter((call) => {
      // 配布ワークフローの最新runはRESTで、bodyを持たない。最新タグ（refPrefix）と
      // 配布する共有ファイルの本文（#2240。エイリアスが`sf`で始まる）は対象リポジトリを
      // 跨がないので数えない
      const body = (call[2] as { body?: GraphqlCall } | undefined)?.body;
      if (body === undefined) return false;
      return !body.query.includes("refPrefix") && body.query.includes("$owner0");
    });
    expect(treeCalls).toHaveLength(2);
    expect(treeCalls.map((call) => call[1])).toEqual(["token-42", "token-99"]);
  });

  it("対象リポジトリが無ければGitHubへ問い合わせない", async () => {
    repositoryFindMany.mockResolvedValue([]);

    const overview = await collectWorkflowTags("user-1");

    expect(overview).toEqual({
      latest: null,
      repositories: [],
      propagation: null,
      repairPropagation: null,
      sharedFilePropagation: null,
      sourceAhead: null,
      unverifiedRepositories: [],
    });
    expect(githubFetch).not.toHaveBeenCalled();
  });
});


describe("dispatchPropagation", () => {
  beforeEach(() => {
    repositoryFindMany.mockReset().mockResolvedValue([repo("guchi-apps/car-care")]);
    repositoryFindFirst
      .mockReset()
      .mockResolvedValue({ installation: { installationId: 42 } });
    getInstallationToken.mockReset().mockResolvedValue("token");
    githubFetch.mockReset();
  });

  /** 検知（GraphQL）は成功させ、dispatch（REST POST）だけを差し替える */
  function withDispatch(dispatchResponse: unknown, handlers: Parameters<typeof route>[0] = {}) {
    const detect = route({ tags: ["workflows/v12"], ...handlers });
    githubFetch.mockImplementation((url: string, token: string, options?: { method?: string; body?: GraphqlCall }) => {
      if (String(url).includes("/dispatches")) return Promise.resolve(dispatchResponse);
      return detect(url, token, options);
    });
  }

  it("古いリポジトリを対象にワークフローを起動する", async () => {
    withDispatch({ ok: true, status: 204 });

    const result = await dispatchPropagation("user-1", true);

    expect(result).toMatchObject({
      dispatched: true,
      tag: "workflows/v12",
      repositories: ["guchi-apps/car-care"],
    });

    const post = githubFetch.mock.calls.find((call) => String(call[0]).includes("/dispatches"));
    expect(String(post?.[0])).toContain("propagate-workflow-tag.yml/dispatches");
    // **対象は呼び出し側で決めて渡す。** ワークフロー側で再検知すると画面の表示とずれる
    expect((post?.[2] as { body: { inputs: Record<string, string> } }).body.inputs).toEqual({
      tag: "workflows/v12",
      repositories: '["guchi-apps/car-care"]',
      auto_merge: "true",
    });
  });

  it("アーカイブ済みのリポジトリは配布先に含めない（#5884）", async () => {
    repositoryFindMany.mockResolvedValue([
      repo("guchi-apps/car-care"),
      repo("guchi-apps/meisai-lab"),
    ]);
    withDispatch({ ok: true, status: 204 }, { archived: ["guchi-apps/meisai-lab"] });

    const result = await dispatchPropagation("user-1", true);

    expect(result.repositories).toEqual(["guchi-apps/car-care"]);
  });

  it("更新が必要なリポジトリが無ければ起動しない", async () => {
    // 何もしないrunが履歴に残ると紛らわしい
    githubFetch.mockImplementation(route({ tags: ["workflows/v11"] }));

    const result = await dispatchPropagation("user-1", true);

    expect(result.dispatched).toBe(false);
    const posts = githubFetch.mock.calls.filter((call) => String(call[0]).includes("/dispatches"));
    expect(posts).toHaveLength(0);
  });

  it("最新タグが分からなければ起動しない", async () => {
    // 全リポジトリを対象にしてしまうと、意図しない一斉配布になる
    githubFetch.mockImplementation(route({ tags: null }));

    const result = await dispatchPropagation("user-1", true);

    expect(result).toMatchObject({ dispatched: false, tag: null, repositories: [] });
  });

  it("uses と prompts-ref が不一致のリポジトリも対象にする", async () => {
    const mismatched = `jobs:
  dispatch:
    uses: guchi-apps/issue-deck/.github/workflows/reusable-ci-fix.yml@workflows/v12
    with:
      prompts-ref: workflows/v11
`;
    withDispatch(
      { ok: true, status: 204 },
      { entries: { "guchi-apps/car-care": [blob("claude-issue-dispatch.yml", mismatched)] } },
    );

    const result = await dispatchPropagation("user-1", true);

    // 最新タグと同じでも、prompts-ref がずれていれば配り直す必要がある
    expect(result.dispatched).toBe(true);
    expect(result.repositories).toEqual(["guchi-apps/car-care"]);
  });

  it("起動に失敗したら例外を投げる", async () => {
    withDispatch({ ok: false, status: 403, text: async () => "forbidden" });

    await expect(dispatchPropagation("user-1", true)).rejects.toThrow();
  });

  it("実行中なら起動しない（連続押下の防止）", async () => {
    // 起動は数秒で返るのにPRが出来上がるまでは数分かかる。画面のボタンを無効にするだけでは
    // リロード後・別のタブから押せてしまうため、サーバー側でも断る（#1602）
    withDispatch({ ok: true, status: 204 }, { latestRun: run("in_progress") });

    const result = await dispatchPropagation("user-1", true);

    expect(result).toMatchObject({ dispatched: false, reason: "running" });
    const posts = githubFetch.mock.calls.filter((call) => String(call[0]).includes("/dispatches"));
    expect(posts).toHaveLength(0);
  });

  it("直近の実行が完了していれば起動する", async () => {
    withDispatch({ ok: true, status: 204 }, { latestRun: run("completed", "success") });

    const result = await dispatchPropagation("user-1", true);

    expect(result.dispatched).toBe(true);
  });

  it("更新PRが既にopenのリポジトリは対象に含めない", async () => {
    // 含めると同じリポジトリへ2本目のIssueとPRが作られる
    withDispatch(
      { ok: true, status: 204 },
      {
        pullRequests: {
          "guchi-apps/car-care": [
            {
              number: 42,
              title: "共有ワークフローの参照をworkflows/v12へ上げる",
              url: "https://github.com/guchi-apps/car-care/pull/42",
            },
          ],
        },
      },
    );

    const result = await dispatchPropagation("user-1", true);

    expect(result).toMatchObject({ dispatched: false, reason: "no_targets" });
  });

  it("自動マージを外すとその指定で起動する", async () => {
    withDispatch({ ok: true, status: 204 });

    await dispatchPropagation("user-1", false);

    const post = githubFetch.mock.calls.find((call) => String(call[0]).includes("/dispatches"));
    expect((post?.[2] as { body: { inputs: Record<string, string> } }).body.inputs.auto_merge).toBe(
      "false",
    );
  });
});

describe("createNextWorkflowTag（#2941）", () => {
  beforeEach(() => {
    repositoryFindMany.mockReset().mockResolvedValue([repo("guchi-apps/car-care")]);
    repositoryFindFirst
      .mockReset()
      .mockResolvedValue({ installation: { installationId: 42 } });
    getInstallationToken.mockReset().mockResolvedValue("token");
    githubFetch.mockReset();
  });

  function withRelease(handlers: Parameters<typeof route>[0] = {}) {
    githubFetch.mockImplementation(route({ tags: ["workflows/v12"], ...handlers }));
  }

  it("配布物の内容が同じと判定できたときは切らない", async () => {
    // workflows/v32→v33の実例と同じ形: コミット数はあるが配る中身は同じ
    withRelease({ aheadBy: 40, hasContentDiff: false });

    const result = await createNextWorkflowTag("user-1");

    // まだ切っていないので、現在の最新タグをそのまま返す（次の版数は確定させない）
    expect(result).toMatchObject({
      created: false,
      tag: "workflows/v12",
      reason: "no_diff",
    });
    const refsPost = githubFetch.mock.calls.filter((call) => String(call[0]).endsWith("/git/refs"));
    expect(refsPost).toHaveLength(0);
  });

  it("配布物の内容に差分があれば次の版数を切る", async () => {
    withRelease({ aheadBy: 5, hasContentDiff: true });

    const result = await createNextWorkflowTag("user-1");

    expect(result).toMatchObject({ created: true, tag: "workflows/v13" });
    const refsPost = githubFetch.mock.calls.find((call) => String(call[0]).endsWith("/git/refs"));
    expect((refsPost?.[2] as { body: { ref: string } }).body.ref).toBe("refs/tags/workflows/v13");
  });

  it("内容差分が分からない場合はブロックしない", async () => {
    // tree OIDが取得できない場合。「わからない場合は制限しない」という既存の全体方針に揃える
    withRelease({ aheadBy: 5 });

    const result = await createNextWorkflowTag("user-1");

    expect(result).toMatchObject({ created: true, tag: "workflows/v13" });
  });
});

describe("共有ファイルの検知（#2240）", () => {
  beforeEach(() => {
    repositoryFindMany.mockReset().mockResolvedValue([repo("guchi-apps/car-care")]);
    getInstallationToken.mockReset().mockResolvedValue("token");
    githubFetch.mockReset();
  });

  it("配布元と内容が違えば配布対象にする", async () => {
    githubFetch.mockImplementation(
      route({
        tags: ["workflows/v11"],
        sharedFileSource: "new\n",
        sharedFiles: { "guchi-apps/car-care": "old\n" },
      }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories[0]?.outdatedSharedFiles).toEqual([
      ".github/scripts/example.sh",
    ]);
  });

  it("内容が同じならスキップする", async () => {
    githubFetch.mockImplementation(
      route({
        tags: ["workflows/v11"],
        sharedFileSource: "same\n",
        sharedFiles: { "guchi-apps/car-care": "same\n" },
      }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories[0]?.outdatedSharedFiles).toEqual([]);
  });

  it("置かれていないリポジトリは対象にしない", async () => {
    // 呼び出し側のステップが無いリポジトリへスクリプトだけ置いても誰も呼ばない
    githubFetch.mockImplementation(route({ tags: ["workflows/v11"], sharedFileSource: "new\n" }));

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories[0]?.outdatedSharedFiles).toEqual([]);
  });

  it("配布元を読めなければ対象にしない", async () => {
    // ここを緩めると、取得が失敗しただけで全リポジトリが配布対象になる
    githubFetch.mockImplementation(
      route({ tags: ["workflows/v11"], sharedFiles: { "guchi-apps/car-care": "old\n" } }),
    );

    const overview = await collectWorkflowTags("user-1");

    expect(overview.repositories[0]?.outdatedSharedFiles).toEqual([]);
  });

  it("配布元は main から読む", async () => {
    // 配布ワークフローは`ref: main`で起動するため、developを基準にすると
    // 画面の件数と配られる中身が食い違う
    githubFetch.mockImplementation(route({ tags: ["workflows/v11"], sharedFileSource: "new\n" }));

    await collectWorkflowTags("user-1");

    const sourceCall = graphqlCalls().find((call) => "shared0" in call.variables);
    expect(sourceCall?.variables.shared0).toBe("main:.github/scripts/example.sh");
  });

  it("配布先はデフォルトブランチから読む", async () => {
    githubFetch.mockImplementation(route({ tags: ["workflows/v11"], sharedFileSource: "new\n" }));

    await collectWorkflowTags("user-1");

    const treeCall = graphqlCalls().find((call) => "shared0_0" in call.variables);
    expect(treeCall?.variables.shared0_0).toBe("develop:.github/scripts/example.sh");
  });
});

describe("dispatchSharedFilePropagation", () => {
  beforeEach(() => {
    repositoryFindMany.mockReset().mockResolvedValue([repo("guchi-apps/car-care")]);
    repositoryFindFirst.mockReset().mockResolvedValue({ installation: { installationId: 42 } });
    getInstallationToken.mockReset().mockResolvedValue("token");
    githubFetch.mockReset();
  });

  /** 検知（GraphQL）は成功させ、dispatch（REST POST）だけを差し替える */
  function withDispatch(dispatchResponse: unknown, handlers: Parameters<typeof route>[0] = {}) {
    const detect = route({
      tags: ["workflows/v11"],
      sharedFileSource: "new\n",
      sharedFiles: { "guchi-apps/car-care": "old\n" },
      ...handlers,
    });
    githubFetch.mockImplementation(
      (url: string, token: string, options?: { method?: string; body?: GraphqlCall }) => {
        if (String(url).includes("/dispatches")) return Promise.resolve(dispatchResponse);
        return detect(url, token, options);
      },
    );
  }

  it("古い配布物を持つリポジトリを対象に起動する", async () => {
    withDispatch({ ok: true, status: 204 });

    const result = await dispatchSharedFilePropagation("user-1");

    expect(result).toMatchObject({
      dispatched: true,
      targets: [
        { repository: "guchi-apps/car-care", files: [".github/scripts/example.sh"] },
      ],
    });

    const post = githubFetch.mock.calls.find((call) => String(call[0]).includes("/dispatches"));
    expect(String(post?.[0])).toContain("propagate-shared-files.yml");
    // 配る中身も`main`のものを使う（画面が「古い」と判定した基準と揃える）
    expect((post?.[2] as { body: { ref: string } }).body.ref).toBe("main");
  });

  it("対象が無ければ起動しない", async () => {
    // 何もしないrunが履歴に残ると紛らわしい
    withDispatch({ ok: true, status: 204 }, { sharedFiles: { "guchi-apps/car-care": "new\n" } });

    const result = await dispatchSharedFilePropagation("user-1");

    expect(result).toMatchObject({ dispatched: false, reason: "no_targets" });
    expect(githubFetch.mock.calls.some((call) => String(call[0]).includes("/dispatches"))).toBe(
      false,
    );
  });

  it("実行中なら起動しない", async () => {
    // 起動は数秒で返るのにPRが出来上がるまでは数分かかる。画面のボタンを無効にするだけでは
    // リロード後・別のタブから押せてしまう
    withDispatch({ ok: true, status: 204 }, { latestRun: run("in_progress") });

    const result = await dispatchSharedFilePropagation("user-1");

    expect(result).toMatchObject({ dispatched: false, reason: "running" });
  });
});

describe("fetchChangeReasons（#3783）", () => {
  beforeEach(() => {
    githubFetch.mockReset();
  });

  const commit = (sha: string, message: string) => ({ sha, commit: { message } });

  it("mainにあってタグに無いコミットだけを、sha明示で取る（日付では絞らない）", async () => {
    githubFetch.mockImplementation(async (url: string) => {
      const sha = new URL(url).searchParams.get("sha");
      const body =
        sha === "main"
          ? [commit("b", "新しい変更 #3772\n\n本文"), commit("a", "既にタグにある変更 #1")]
          : [commit("a", "既にタグにある変更 #1")];
      return { ok: true, json: async () => body };
    });

    const reasons = await fetchChangeReasons("token", "workflows/v12", ["x.yml"]);

    expect(reasons).toEqual([
      { file: "x.yml", commits: [{ title: "新しい変更 #3772", number: 3772 }] },
    ]);
    const shas = githubFetch.mock.calls.map((call) => new URL(String(call[0])).searchParams.get("sha"));
    expect(shas.sort()).toEqual(["main", "workflows/v12"]);
  });

  it("取得に失敗したファイルは含めない", async () => {
    githubFetch.mockResolvedValue({ ok: false, json: async () => ({}) });

    expect(await fetchChangeReasons("token", "workflows/v12", ["x.yml"])).toEqual([]);
  });

  it("題名末尾の番号だけを拾う", () => {
    expect(extractCommitIssueNumber("修正 #12")).toBe(12);
    expect(extractCommitIssueNumber("#12 を修正")).toBeNull();
  });
});
