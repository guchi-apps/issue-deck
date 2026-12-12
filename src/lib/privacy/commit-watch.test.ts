import { beforeEach, describe, expect, it, vi } from "vitest";

import { parseGitLogPatch } from "@/lib/privacy/git-log";

const appSettingUpdateMany = vi.fn();
const repositoryFindMany = vi.fn();
const watchFindMany = vi.fn();
const watchCreateMany = vi.fn();
const watchDeleteMany = vi.fn();
const watchUpsert = vi.fn();
const scannedFindMany = vi.fn();
const scannedUpsert = vi.fn();
const scannedDeleteMany = vi.fn();
const githubFetch = vi.fn();
const inspectCommitPatch = vi.fn();
const notifyCommitFinding = vi.fn();
const loadPrivacyTermValues = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    appSetting: { updateMany: (...args: unknown[]) => appSettingUpdateMany(...args) },
    repository: { findMany: (...args: unknown[]) => repositoryFindMany(...args) },
    privacyCommitWatch: {
      findMany: (...args: unknown[]) => watchFindMany(...args),
      createMany: (...args: unknown[]) => watchCreateMany(...args),
      deleteMany: (...args: unknown[]) => watchDeleteMany(...args),
      upsert: (...args: unknown[]) => watchUpsert(...args),
    },
    privacyScannedCommit: {
      findMany: (...args: unknown[]) => scannedFindMany(...args),
      upsert: (...args: unknown[]) => scannedUpsert(...args),
      deleteMany: (...args: unknown[]) => scannedDeleteMany(...args),
    },
  },
}));

vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: async () => "token" }));
vi.mock("@/lib/github/request", () => ({
  GITHUB_API: "https://api.github.com",
  githubFetch: (...args: unknown[]) => githubFetch(...args),
}));
vi.mock("@/lib/privacy/check", () => ({ loadPrivacyTermValues: () => loadPrivacyTermValues() }));
vi.mock("@/lib/privacy/commit-scan", () => ({
  inspectCommitPatch: (...args: unknown[]) => inspectCommitPatch(...args),
  notifyCommitFinding: (...args: unknown[]) => notifyCommitFinding(...args),
}));

import { buildCommitPatch, runPrivacyCommitWatch, WATCH_INTERVAL_MS } from "@/lib/privacy/commit-watch";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const NOW = new Date("2026-12-12T00:00:00Z");

function json(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** URLの一部に当たった応答を返す。当たらなければ404 */
function routeGithub(routes: Record<string, unknown>) {
  githubFetch.mockImplementation(async (url: string) => {
    for (const [fragment, body] of Object.entries(routes)) {
      if (url.includes(fragment)) return body === 404 ? json({}, 404) : json(body);
    }
    return json({}, 404);
  });
}

function compareBody(commits: { sha: string; message?: string; parents?: number }[]) {
  return {
    total_commits: commits.length,
    commits: commits.map((commit) => ({
      sha: commit.sha,
      parents: Array.from({ length: commit.parents ?? 1 }, () => ({})),
      commit: { message: commit.message ?? `commit ${commit.sha.slice(0, 4)}` },
    })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  appSettingUpdateMany.mockResolvedValue({ count: 1 });
  loadPrivacyTermValues.mockResolvedValue([{ id: "t1", value: "例示商事", category: "employer" }]);
  repositoryFindMany.mockResolvedValue([
    { fullName: "o/r", defaultBranch: "develop", installationId: "i1", installation: { installationId: 7 } },
  ]);
  watchFindMany.mockResolvedValue([]);
  scannedFindMany.mockResolvedValue([]);
  inspectCommitPatch.mockResolvedValue({ hits: [], opened: 0, scannedLines: 0 });
});

describe("buildCommitPatch", () => {
  it("GitHub APIのコミットをgit log -pの形へ組み直し、追加行と行番号を取り出せる", () => {
    const raw = buildCommitPatch(A, "件名\n\n本文", [
      { filename: "src/a.ts", patch: "@@ -1,2 +1,3 @@\n keep\n+added\n-removed\n keep2" },
      { filename: "big.bin" },
    ]);
    const lines = parseGitLogPatch(raw);
    expect(lines).toEqual([
      { commit: A, location: "message", line: 1, text: "件名" },
      { commit: A, location: "message", line: 3, text: "本文" },
      { commit: A, location: "src/a.ts", line: 2, text: "added" },
    ]);
  });
});

describe("runPrivacyCommitWatch", () => {
  it("間隔が来ていなければ何もしない（条件付き更新で1台だけが取る）", async () => {
    appSettingUpdateMany.mockResolvedValue({ count: 0 });
    expect(await runPrivacyCommitWatch(NOW)).toBeNull();
    const where = appSettingUpdateMany.mock.calls[0][0].where;
    expect(where.OR[1].privacyCommitWatchRanAt.lt).toEqual(new Date(NOW.getTime() - WATCH_INTERVAL_MS));
    expect(repositoryFindMany).not.toHaveBeenCalled();
  });

  it("語が無ければリポジトリを見に行かない", async () => {
    loadPrivacyTermValues.mockResolvedValue([]);
    await runPrivacyCommitWatch(NOW);
    expect(repositoryFindMany).not.toHaveBeenCalled();
  });

  it("初めて見るリポジトリは先端を記録するだけで照合しない", async () => {
    routeGithub({ "/branches": [{ name: "develop", commit: { sha: A } }, { name: "main", commit: { sha: B } }] });
    await runPrivacyCommitWatch(NOW);
    expect(watchCreateMany).toHaveBeenCalledWith({
      data: [
        { repositoryFullName: "o/r", branch: "develop", sha: A },
        { repositoryFullName: "o/r", branch: "main", sha: B },
      ],
      skipDuplicates: true,
    });
    expect(inspectCommitPatch).not.toHaveBeenCalled();
  });

  it("進んだブランチの新着コミットを照合し、要確認が出たらリポジトリ単位で1回知らせる", async () => {
    watchFindMany.mockResolvedValue([{ branch: "develop", sha: A }]);
    routeGithub({
      "/branches": [{ name: "develop", commit: { sha: C } }],
      [`/compare/${A}...${C}`]: compareBody([{ sha: B }, { sha: C }]),
      [`/commits/${B}`]: { files: [{ filename: "a.txt", patch: "@@ -0,0 +1 @@\n+x" }] },
      [`/commits/${C}`]: { files: [] },
    });
    inspectCommitPatch.mockResolvedValueOnce({ hits: [], opened: 1, scannedLines: 2 });
    inspectCommitPatch.mockResolvedValueOnce({ hits: [], opened: 1, scannedLines: 1 });

    const summary = await runPrivacyCommitWatch(NOW);

    expect(summary).toEqual({ repositories: 1, scannedCommits: 2, opened: 2 });
    expect(inspectCommitPatch).toHaveBeenCalledTimes(2);
    expect(inspectCommitPatch.mock.calls[0][2]).toBe("watch");
    expect(notifyCommitFinding).toHaveBeenCalledTimes(1);
    expect(notifyCommitFinding.mock.calls[0][1]).toBe(2);
    expect(notifyCommitFinding.mock.calls[0][2]).toBe("watch");
    expect(scannedUpsert).toHaveBeenCalledTimes(2);
    expect(watchUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { sha: C }, create: { repositoryFullName: "o/r", branch: "develop", sha: C } }),
    );
  });

  it("developで照合済みのコミットがmainへ届いても取得・照合し直さない", async () => {
    watchFindMany.mockResolvedValue([
      { branch: "develop", sha: B },
      { branch: "main", sha: A },
    ]);
    scannedFindMany.mockResolvedValue([{ sha: B }]);
    routeGithub({
      "/branches": [
        { name: "develop", commit: { sha: B } },
        { name: "main", commit: { sha: C } },
      ],
      [`/compare/${A}...${C}`]: compareBody([{ sha: B }, { sha: C, parents: 2, message: "Merge release" }]),
    });

    await runPrivacyCommitWatch(NOW);

    // Bは照合済み、Cはマージなのでメッセージだけ（単一コミットAPIを呼ばない）
    expect(githubFetch.mock.calls.some(([url]) => String(url).includes("/commits/"))).toBe(false);
    expect(inspectCommitPatch).toHaveBeenCalledTimes(1);
    expect(inspectCommitPatch.mock.calls[0][1]).toBe(`\x01${C}\nMerge release\x02\n`);
    expect(notifyCommitFinding).not.toHaveBeenCalled();
  });

  it("新しいブランチは既定ブランチとの差だけを見る", async () => {
    watchFindMany.mockResolvedValue([{ branch: "develop", sha: A }]);
    routeGithub({
      "/branches": [
        { name: "develop", commit: { sha: A } },
        { name: "release-fix/1", commit: { sha: B } },
      ],
      [`/compare/${A}...${B}`]: compareBody([{ sha: B }]),
      [`/commits/${B}`]: { files: [] },
    });
    await runPrivacyCommitWatch(NOW);
    expect(inspectCommitPatch).toHaveBeenCalledTimes(1);
    expect(watchUpsert).toHaveBeenCalledWith(expect.objectContaining({ update: { sha: B } }));
  });

  it("force pushで前回の先端が消えたら（404）、既定ブランチとの比較に落とす", async () => {
    watchFindMany.mockResolvedValue([
      { branch: "develop", sha: A },
      { branch: "feature", sha: D },
    ]);
    routeGithub({
      "/branches": [
        { name: "develop", commit: { sha: A } },
        { name: "feature", commit: { sha: C } },
      ],
      [`/compare/${D}...${C}`]: 404,
      [`/compare/${A}...${C}`]: compareBody([{ sha: C }]),
      [`/commits/${C}`]: { files: [] },
    });
    await runPrivacyCommitWatch(NOW);
    expect(inspectCommitPatch).toHaveBeenCalledTimes(1);
    expect(watchUpsert).toHaveBeenCalledWith(expect.objectContaining({ update: { sha: C } }));
  });

  it("compareのページを追い切れないときは先端を進めない", async () => {
    watchFindMany.mockResolvedValue([{ branch: "develop", sha: A }]);
    const page = {
      total_commits: 5000,
      commits: Array.from({ length: 100 }, () => ({ sha: B, parents: [{}, {}], commit: { message: "m" } })),
    };
    routeGithub({ "/branches": [{ name: "develop", commit: { sha: C } }], [`/compare/${A}...${C}`]: page });
    await runPrivacyCommitWatch(NOW);
    expect(watchUpsert).not.toHaveBeenCalled();
  });

  it("消えたブランチの記録を片付け、1リポジトリの失敗は他を止めない", async () => {
    repositoryFindMany.mockResolvedValue([
      { fullName: "o/broken", defaultBranch: "main", installationId: "i1", installation: { installationId: 7 } },
      { fullName: "o/r", defaultBranch: "develop", installationId: "i1", installation: { installationId: 7 } },
    ]);
    watchFindMany.mockResolvedValue([
      { branch: "develop", sha: A },
      { branch: "old", sha: B },
    ]);
    githubFetch.mockImplementation(async (url: string) => {
      if (url.includes("o/broken")) return json({}, 500);
      if (url.includes("/branches")) return json([{ name: "develop", commit: { sha: A } }]);
      return json({}, 404);
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const summary = await runPrivacyCommitWatch(NOW);
    error.mockRestore();
    expect(summary?.repositories).toBe(1);
    expect(watchDeleteMany).toHaveBeenCalledWith({ where: { repositoryFullName: "o/r", branch: { in: ["old"] } } });
  });
});
