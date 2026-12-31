import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
const findUnique = vi.fn();
const findMany = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    repository: {
      get findFirst() {
        return findFirst;
      },
    },
    issue: {
      get findUnique() {
        return findUnique;
      },
      get findMany() {
        return findMany;
      },
    },
  },
}));

import {
  queryIssueProgressStatus,
  queryIssuesByProgressStatus,
} from "@/lib/github/query-progress";

const repositoryFullName = "guchi-apps/issue-deck";

beforeEach(() => {
  findFirst.mockReset().mockResolvedValue({ id: "repo-1" });
  findUnique.mockReset();
  findMany.mockReset();
});

describe("queryIssueProgressStatus", () => {
  it("DBの進捗をキーに直して返す", async () => {
    findUnique.mockResolvedValue({ projectStatus: "Develop PR" });

    await expect(
      queryIssueProgressStatus({ repositoryFullName, issueNumber: 12 }),
    ).resolves.toEqual({ available: true, status: "develop-pr" });
    expect(findUnique.mock.calls[0][0].where).toEqual({
      repositoryId_number: { repositoryId: "repo-1", number: 12 },
    });
  });

  it.each([null, { projectStatus: null }])("未取り込み・未設定ならstatusはnull", async (row) => {
    findUnique.mockResolvedValue(row);

    await expect(
      queryIssueProgressStatus({ repositoryFullName, issueNumber: 12 }),
    ).resolves.toEqual({ available: true, status: null });
  });

  it("接続していないリポジトリはunknown_repository", async () => {
    findFirst.mockResolvedValue(null);

    await expect(
      queryIssueProgressStatus({ repositoryFullName, issueNumber: 12 }),
    ).resolves.toEqual({ available: false, reason: "unknown_repository" });
  });
});

describe("queryIssuesByProgressStatus", () => {
  it("指定した進捗にいるopenなIssueだけを番号順に引く", async () => {
    findMany.mockResolvedValue([{ number: 12 }, { number: 34 }]);

    await expect(
      queryIssuesByProgressStatus({ repositoryFullName, statuses: ["develop", "release"] }),
    ).resolves.toEqual({ available: true, issues: [12, 34] });
    expect(findMany).toHaveBeenCalledWith({
      where: { repositoryId: "repo-1", state: "OPEN", projectStatus: { in: ["Develop", "Release"] } },
      select: { number: true },
      orderBy: { number: "asc" },
    });
  });

  it("接続していないリポジトリはunknown_repository", async () => {
    findFirst.mockResolvedValue(null);

    await expect(
      queryIssuesByProgressStatus({ repositoryFullName, statuses: ["develop"] }),
    ).resolves.toEqual({ available: false, reason: "unknown_repository" });
  });
});
