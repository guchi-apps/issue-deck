import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
const create = vi.fn();
const update = vi.fn();
const askSystemOne = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    privacyFinding: {
      get findUnique() {
        return findUnique;
      },
      get create() {
        return create;
      },
      get update() {
        return update;
      },
    },
  },
}));

vi.mock("@/lib/typesafe/system-one", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/typesafe/system-one")>()),
  get askSystemOne() {
    return askSystemOne;
  },
}));

import {
  inspectPrivacy,
  privacyContentHash,
  recordPrivacyFinding,
  type PrivacyInspection,
} from "@/lib/privacy/check";

const target = { repositoryFullName: "o/r", issueNumber: 7, commentId: null, htmlUrl: "u" };
const hit: PrivacyInspection = {
  termMatches: [{ termId: "t1", category: "employer", excerpt: "…例社…", count: 1 }],
  aiProbability: null,
};
const miss: PrivacyInspection = { termMatches: [], aiProbability: 0.1 };

beforeEach(() => {
  findUnique.mockReset();
  create.mockReset().mockResolvedValue({});
  update.mockReset().mockResolvedValue({});
  askSystemOne.mockReset();
});

describe("recordPrivacyFinding", () => {
  it("初めて該当したら要確認として作る", async () => {
    findUnique.mockResolvedValue(null);
    expect(await recordPrivacyFinding(target, "本文", hit, "webhook")).toBe("opened");
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ repositoryFullName: "o/r", issueNumber: 7, commentId: "", status: "open" }),
    });
  });

  it("同じ本文の再送では何も変えない（問題なしにした行を開き直さない）", async () => {
    findUnique.mockResolvedValue({ id: "f1", status: "dismissed", contentHash: privacyContentHash("本文") });
    expect(await recordPrivacyFinding(target, "本文", hit, "webhook")).toBe("unchanged");
    expect(update).not.toHaveBeenCalled();
  });

  it("問題なしにした後に本文が変わって該当したら、要確認へ戻す", async () => {
    findUnique.mockResolvedValue({ id: "f1", status: "dismissed", contentHash: privacyContentHash("前") });
    expect(await recordPrivacyFinding(target, "後", hit, "webhook")).toBe("opened");
    expect(update).toHaveBeenCalledWith({
      where: { id: "f1" },
      data: expect.objectContaining({ status: "open", dismissedAt: null }),
    });
  });

  it("本文から消えたら解消にする", async () => {
    findUnique.mockResolvedValue({ id: "f1", status: "open", contentHash: privacyContentHash("前") });
    expect(await recordPrivacyFinding(target, "後", miss, "webhook")).toBe("resolved");
    expect(update).toHaveBeenCalledWith({ where: { id: "f1" }, data: expect.objectContaining({ status: "resolved" }) });
  });

  it("解消した行は、同じ本文で再び該当したら要確認へ戻す", async () => {
    findUnique.mockResolvedValue({ id: "f1", status: "resolved", contentHash: privacyContentHash("本文") });
    expect(await recordPrivacyFinding(target, "本文", hit, "webhook")).toBe("opened");
    expect(update).toHaveBeenCalledWith({
      where: { id: "f1" },
      data: expect.objectContaining({ status: "open", detectedAt: expect.any(Date) }),
    });
  });

  it("Jevの判定に失敗したら、Jevが該当とした行は解消にしない", async () => {
    findUnique.mockResolvedValue({ id: "f1", status: "open", contentHash: privacyContentHash("前"), aiProbability: 0.9 });
    const failed: PrivacyInspection = { termMatches: [], aiProbability: null, aiFailed: true };
    expect(await recordPrivacyFinding(target, "後", failed, "webhook")).toBe("unchanged");
    expect(update).not.toHaveBeenCalled();
  });

  it("Jevの判定に失敗しても、語だけで該当した行は語が消えれば解消にする", async () => {
    findUnique.mockResolvedValue({ id: "f1", status: "open", contentHash: privacyContentHash("前"), aiProbability: null });
    const failed: PrivacyInspection = { termMatches: [], aiProbability: null, aiFailed: true };
    expect(await recordPrivacyFinding(target, "後", failed, "webhook")).toBe("resolved");
  });

  it("Jevの判定に失敗した一括点検では、前の確率を消さない", async () => {
    findUnique.mockResolvedValue({ id: "f1", status: "open", contentHash: privacyContentHash("本文"), aiProbability: 0.9 });
    await recordPrivacyFinding(target, "本文", { ...hit, aiFailed: true }, "scan");
    expect(update).toHaveBeenCalledWith({
      where: { id: "f1" },
      data: { termMatches: hit.termMatches, aiProbability: undefined },
    });
  });

  it("該当せず行も無ければ何もしない", async () => {
    findUnique.mockResolvedValue(null);
    expect(await recordPrivacyFinding(target, "本文", miss, "webhook")).toBe("none");
    expect(create).not.toHaveBeenCalled();
  });

  it("Jevの確率が下限以上なら語に当たらなくても該当にする", async () => {
    findUnique.mockResolvedValue(null);
    expect(
      await recordPrivacyFinding(target, "本文", { termMatches: [], aiProbability: 0.9 }, "scan"),
    ).toBe("opened");
  });
});

describe("inspectPrivacy", () => {
  const noulResponse = (noul: number) => ({
    answers: { personal: { type: "noul", noul, confidence: 1, probabilities: {} } },
  });

  it("手掛かり語も語の該当も無い本文はJevへ送らない", async () => {
    const result = await inspectPrivacy("ボタンの色を変える", { ai: "hint", terms: [] });
    expect(askSystemOne).not.toHaveBeenCalled();
    expect(result).toEqual({ termMatches: [], aiProbability: null });
  });

  it("手掛かり語を含む本文はJevの確率を添える。登録した語は送らない", async () => {
    askSystemOne.mockResolvedValue(noulResponse(0.8));
    const result = await inspectPrivacy("職場の在庫表を作りたい", {
      ai: "hint",
      terms: [{ id: "t1", value: "秘密の社名", category: "employer" }],
    });
    expect(result.aiProbability).toBe(0.8);
    expect(JSON.stringify(askSystemOne.mock.calls[0][0])).not.toContain("秘密の社名");
  });

  it("Jevの判定が得られなければ、非該当ではなく判定失敗にする", async () => {
    askSystemOne.mockResolvedValue(null);
    const result = await inspectPrivacy("職場の在庫表", { ai: "hint", terms: [] });
    expect(result).toEqual({ termMatches: [], aiProbability: null, aiFailed: true });
  });

  it("ai: neverなら送らない", async () => {
    await inspectPrivacy("職場の在庫表", { ai: "never", terms: [] });
    expect(askSystemOne).not.toHaveBeenCalled();
  });
});
