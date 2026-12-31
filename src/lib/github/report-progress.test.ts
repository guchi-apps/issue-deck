import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
const findUnique = vi.fn();
const updateMany = vi.fn();
const importIssueByNumber = vi.fn();
const dispatchKnowledgePromotion = vi.fn();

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
      get updateMany() {
        return updateMany;
      },
    },
  },
}));

vi.mock("@/lib/github/issue-import", () => ({
  get importIssueByNumber() {
    return importIssueByNumber;
  },
}));

vi.mock("@/lib/github/knowledge-promotion-dispatch", () => ({
  get dispatchKnowledgePromotion() {
    return dispatchKnowledgePromotion;
  },
  isPromotionTriggerStatus: (status: string) => status === "develop",
}));

import { reportProgressStatus } from "@/lib/github/report-progress";
import { CLOSE_TERMINAL_SOURCE_STATUSES, type ProgressStatusKey } from "@/lib/issue-progress";

const REPOSITORY = {
  id: "repo-1",
  ownerLogin: "guchi-apps",
  name: "issue-deck",
  fullName: "guchi-apps/issue-deck",
  installation: { installationId: 42 },
};

function row(projectStatus: string | null, state: "OPEN" | "CLOSED" = "OPEN") {
  return { id: "issue-1", state, projectStatus };
}

function report(status: ProgressStatusKey = "implementation", onlyFrom?: readonly ProgressStatusKey[]) {
  return reportProgressStatus({
    repositoryFullName: "guchi-apps/issue-deck",
    issueNumber: 1007,
    status,
    onlyFrom,
  });
}

beforeEach(() => {
  findFirst.mockReset().mockResolvedValue(REPOSITORY);
  findUnique.mockReset();
  updateMany.mockReset().mockResolvedValue({ count: 1 });
  importIssueByNumber.mockReset().mockResolvedValue(BigInt(1));
  dispatchKnowledgePromotion.mockReset().mockResolvedValue(undefined);
});

describe("reportProgressStatus", () => {
  it("判定に使った値を条件に含めて進捗を書き換える", async () => {
    findUnique.mockResolvedValue(row("Ready"));

    await expect(report()).resolves.toEqual({ applied: true, from: "Ready", to: "Implementation" });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "issue-1", state: "OPEN", projectStatus: "Ready" },
      data: { projectStatus: "Implementation" },
    });
    expect(importIssueByNumber).not.toHaveBeenCalled();
  });

  it("進捗が未設定のIssueにも書ける", async () => {
    findUnique.mockResolvedValue(row(null));

    await expect(report()).resolves.toEqual({ applied: true, from: null, to: "Implementation" });
  });

  it("接続していないリポジトリならunknown_repositoryを返す", async () => {
    findFirst.mockResolvedValue(null);

    await expect(report()).resolves.toEqual({ applied: false, reason: "unknown_repository" });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("行が無ければGitHubから取り込んでから書く（起票直後の報告を落とさない）", async () => {
    findUnique.mockResolvedValueOnce(null).mockResolvedValue(row(null));

    await expect(report()).resolves.toMatchObject({ applied: true });
    expect(importIssueByNumber).toHaveBeenCalledWith(REPOSITORY, 1007);
  });

  it("取り込めない番号（削除・移動済み・PR）には書かない", async () => {
    findUnique.mockResolvedValue(null);
    importIssueByNumber.mockResolvedValue(null);

    await expect(report()).resolves.toEqual({ applied: false, reason: "not_in_project" });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("既に同じ進捗なら書き込まない", async () => {
    findUnique.mockResolvedValue(row("Implementation"));

    await expect(report()).resolves.toEqual({ applied: false, reason: "unchanged" });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("closedなIssueを`Done`より手前へ戻す報告は書き込まない（#1348）", async () => {
    findUnique.mockResolvedValue(row("Done", "CLOSED"));

    await expect(report("develop")).resolves.toEqual({ applied: false, reason: "issue_closed" });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("closedなIssueでも`done`の報告は書き込む（closeが先に走るため）", async () => {
    findUnique.mockResolvedValue(row("Release", "CLOSED"));

    await expect(report("done")).resolves.toEqual({ applied: true, from: "Release", to: "Done" });
  });

  it("closedなIssueでも`closed`（対応終了）の報告は書き込む（#1856）", async () => {
    findUnique.mockResolvedValue(row("Implementation", "CLOSED"));

    await expect(report("closed", CLOSE_TERMINAL_SOURCE_STATUSES)).resolves.toEqual({
      applied: true,
      from: "Implementation",
      to: "Closed",
    });
  });

  it.each(["Develop", "Done", null])(
    "onlyFromに一致しない進捗（%s）には書き込まない（#1856）",
    async (status) => {
      findUnique.mockResolvedValue(row(status, "CLOSED"));

      await expect(report("closed", CLOSE_TERMINAL_SOURCE_STATUSES)).resolves.toEqual({
        applied: false,
        reason: "status_mismatch",
      });
      expect(updateMany).not.toHaveBeenCalled();
    },
  );

  it("onlyFrom指定時、行が無いIssueは取り込まずに終わる", async () => {
    findUnique.mockResolvedValue(null);

    await expect(report("closed", CLOSE_TERMINAL_SOURCE_STATUSES)).resolves.toEqual({
      applied: false,
      reason: "status_mismatch",
    });
    expect(importIssueByNumber).not.toHaveBeenCalled();
  });

  it("書く直前にcloseされたら、読み直して差し戻しを拒む", async () => {
    findUnique.mockResolvedValueOnce(row("Develop PR")).mockResolvedValue(row("Develop PR", "CLOSED"));
    updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(report("develop")).resolves.toEqual({ applied: false, reason: "issue_closed" });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(dispatchKnowledgePromotion).not.toHaveBeenCalled();
  });

  it("競合し続けたら成功扱いにせず投げる（呼び出し側の再試行に任せる）", async () => {
    findUnique.mockResolvedValue(row("Ready"));
    updateMany.mockResolvedValue({ count: 0 });

    await expect(report()).rejects.toThrow("競合");
  });
});
