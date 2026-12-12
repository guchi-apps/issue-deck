import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
const createMany = vi.fn();
const update = vi.fn();
const termFindMany = vi.fn();
const sendPushNotification = vi.fn();
const subscriptionFindMany = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    privacyCommitFinding: {
      get findMany() {
        return findMany;
      },
      get createMany() {
        return createMany;
      },
      get update() {
        return update;
      },
    },
    privacyTerm: {
      get findMany() {
        return termFindMany;
      },
    },
    pushSubscription: {
      get findMany() {
        return subscriptionFindMany;
      },
    },
  },
}));

vi.mock("@/lib/notifications/push", () => ({
  isPushConfigured: () => true,
  get sendPushNotification() {
    return sendPushNotification;
  },
}));

import { commitFindingKey, findCommitTermHits, inspectCommitPatch } from "@/lib/privacy/commit-scan";

const SHA = "a".repeat(40);
const terms = [{ id: "t1", value: "例示商事", category: "employer" }];
const repository = { fullName: "o/r", installationId: "i1" };

function patch(message: string, added: string[]): string {
  return [
    `\x01${SHA}\n${message}\x02`,
    "diff --git a/src/x.ts b/src/x.ts",
    "--- a/src/x.ts",
    "+++ b/src/x.ts",
    "@@ -10,0 +11,2 @@",
    ...added.map((line) => `+${line}`),
  ].join("\n");
}

beforeEach(() => {
  vi.clearAllMocks();
  findMany.mockResolvedValue([]);
  createMany.mockResolvedValue({ count: 1 });
  termFindMany.mockResolvedValue([{ id: "t1", maskedValue: "例●●●" }]);
  subscriptionFindMany.mockResolvedValue([{ id: "s" }]);
});

describe("findCommitTermHits", () => {
  it("行ごとに照合し、表記ゆれも当てる", () => {
    const hits = findCommitTermHits(
      [{ commit: SHA, location: "src/x.ts", line: 12, text: "// 例示 商事の件" }],
      terms,
    );
    expect(hits).toEqual([expect.objectContaining({ location: "src/x.ts", line: 12, termId: "t1" })]);
  });

  it("キーにSHAを含めない（作り直したコミットでも同じキー）", () => {
    const line = { location: "src/x.ts", line: 3, text: "例示商事" };
    const [a] = findCommitTermHits([{ ...line, commit: SHA }], terms);
    const [b] = findCommitTermHits([{ ...line, commit: "b".repeat(40), line: 9 }], terms);
    expect(a.key).toBe(b.key);
    expect(a.key).toBe(commitFindingKey("src/x.ts", "t1", "例示商事"));
  });

  it("語が無ければ何も返さない", () => {
    expect(findCommitTermHits([{ commit: SHA, location: "message", line: 1, text: "例示商事" }], [])).toEqual([]);
  });
});

describe("inspectCommitPatch", () => {
  it("pushで該当があれば記録して通知し、ホストへは伏せ字だけを返す", async () => {
    const result = await inspectCommitPatch(repository, patch("修正", ["const a = 1;", "例示商事向け"]), "push", {
      terms,
    });
    expect(result.hits).toEqual([
      { commit: SHA, location: "src/x.ts", line: 12, category: "employer", maskedTerm: "例●●●", dismissed: false },
    ]);
    expect(JSON.stringify(result)).not.toContain("例示商事");
    expect(result.opened).toBe(1);
    expect(createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ repositoryFullName: "o/r", source: "push", status: "open", line: 12 })],
      skipDuplicates: true,
    });
    expect(sendPushNotification).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sendPushNotification.mock.calls[0][1])).not.toContain("例示商事");
  });

  it("「問題なし」にした該当はpushを止めず、通知もしない", async () => {
    const key = commitFindingKey("message", "t1", "例示商事の件");
    findMany.mockResolvedValue([{ id: "f1", findingKey: key, status: "dismissed" }]);
    const result = await inspectCommitPatch(repository, `\x01${SHA}\n例示商事の件\x02`, "push", { terms });
    expect(result.hits).toEqual([expect.objectContaining({ location: "message", dismissed: true })]);
    expect(createMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("直した（resolved）該当がまた入ってきたら要確認へ戻す", async () => {
    const key = commitFindingKey("src/x.ts", "t1", "例示商事向け");
    findMany.mockResolvedValue([{ id: "f1", findingKey: key, status: "resolved" }]);
    const result = await inspectCommitPatch(repository, patch("修正", ["例示商事向け"]), "history", { terms });
    expect(result.opened).toBe(1);
    expect(update).toHaveBeenCalledWith({ where: { id: "f1" }, data: expect.objectContaining({ status: "open" }) });
    // 履歴の点検は通知しない
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  // #6219: pre-pushで止めた行が、--no-verifyなどで実際に公開された
  it("watchでは、pre-pushで止めた要確認の行が公開済みのコミットで見つかったら数え、sourceをwatchへ移す", async () => {
    const key = commitFindingKey("src/x.ts", "t1", "例示商事向け");
    findMany.mockResolvedValue([{ id: "f1", findingKey: key, status: "open", source: "push", commitSha: SHA }]);
    const result = await inspectCommitPatch(repository, patch("修正", ["例示商事向け"]), "watch", { terms });
    expect(result.opened).toBe(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: "f1" },
      data: expect.objectContaining({ status: "open", source: "watch" }),
    });
    // watchの通知は呼び出し側がまとめて送る
    expect(sendPushNotification).not.toHaveBeenCalled();
  });

  it("watchでは、既にwatchで要確認の行は数え直さない（通知は1回だけ）", async () => {
    const key = commitFindingKey("src/x.ts", "t1", "例示商事向け");
    findMany.mockResolvedValue([{ id: "f1", findingKey: key, status: "open", source: "watch", commitSha: SHA }]);
    const result = await inspectCommitPatch(repository, patch("修正", ["例示商事向け"]), "watch", { terms });
    expect(result.opened).toBe(0);
  });

  it("watchでは、直した（resolved）行を同じコミットで開き直さない", async () => {
    const key = commitFindingKey("src/x.ts", "t1", "例示商事向け");
    findMany.mockResolvedValue([{ id: "f1", findingKey: key, status: "resolved", source: "watch", commitSha: SHA }]);
    const result = await inspectCommitPatch(repository, patch("修正", ["例示商事向け"]), "watch", { terms });
    expect(result.opened).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  it("watchでも、直した行が別のコミットでまた入ってきたら要確認へ戻す", async () => {
    const key = commitFindingKey("src/x.ts", "t1", "例示商事向け");
    findMany.mockResolvedValue([
      { id: "f1", findingKey: key, status: "resolved", source: "watch", commitSha: "b".repeat(40) },
    ]);
    const result = await inspectCommitPatch(repository, patch("修正", ["例示商事向け"]), "watch", { terms });
    expect(result.opened).toBe(1);
  });

  it("別の点検が先に同じ該当を登録していても失敗せず、pushは止める", async () => {
    createMany.mockResolvedValue({ count: 0 });
    const result = await inspectCommitPatch(repository, patch("修正", ["例示商事向け"]), "push", { terms });
    expect(result.opened).toBe(0);
    expect(result.hits).toEqual([expect.objectContaining({ dismissed: false })]);
    expect(sendPushNotification).toHaveBeenCalledTimes(1);
  });

  it("列の上限を超えるパスは、末尾を残して切り詰めて記録する", async () => {
    const path = `${"d/".repeat(600)}x.ts`;
    const result = await inspectCommitPatch(
      repository,
      patch("修正", ["例示商事向け"]).replaceAll("src/x.ts", path),
      "history",
      { terms },
    );
    const { location, findingKey } = createMany.mock.calls[0][0].data[0];
    expect(Array.from(location)).toHaveLength(1000);
    expect(location.startsWith("…")).toBe(true);
    expect(location.endsWith("/x.ts")).toBe(true);
    // キーとホストへ返す場所は、切り詰める前のパス
    expect(findingKey).toBe(commitFindingKey(path, "t1", "例示商事向け"));
    expect(result.hits[0].location).toBe(path);
  });

  it("該当が無ければ何も書かない", async () => {
    const result = await inspectCommitPatch(repository, patch("修正", ["const a = 1;"]), "push", { terms });
    expect(result).toEqual({ hits: [], opened: 0, scannedLines: 2 });
    expect(findMany).not.toHaveBeenCalled();
  });
});
