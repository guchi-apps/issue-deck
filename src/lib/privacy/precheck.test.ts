import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
const inspectPrivacy = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    repository: {
      get findFirst() {
        return findFirst;
      },
    },
  },
}));

vi.mock("@/lib/privacy/check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/privacy/check")>()),
  get inspectPrivacy() {
    return inspectPrivacy;
  },
}));

import {
  parsePrivacyPrecheckPayload,
  precheckPrivacyForUser,
  PRIVACY_PRECHECK_MAX_TEXT_LENGTH,
} from "@/lib/privacy/precheck";

describe("parsePrivacyPrecheckPayload", () => {
  it("リポジトリ名と本文を読む", () => {
    expect(parsePrivacyPrecheckPayload({ repositoryFullName: "o/r", text: "本文" })).toEqual({
      repositoryFullName: "o/r",
      text: "本文",
    });
  });

  it("形が合わない・長すぎる本文はnull", () => {
    expect(parsePrivacyPrecheckPayload(null)).toBeNull();
    expect(parsePrivacyPrecheckPayload({ repositoryFullName: "o/r" })).toBeNull();
    expect(parsePrivacyPrecheckPayload({ repositoryFullName: 1, text: "x" })).toBeNull();
    expect(
      parsePrivacyPrecheckPayload({ repositoryFullName: "o/r", text: "x".repeat(PRIVACY_PRECHECK_MAX_TEXT_LENGTH + 1) }),
    ).toBeNull();
  });
});

describe("precheckPrivacyForUser", () => {
  beforeEach(() => {
    findFirst.mockReset();
    inspectPrivacy.mockReset();
  });

  it("利用者の連携リポジトリに限って探す。見つからなければnull", async () => {
    findFirst.mockResolvedValue(null);
    expect(await precheckPrivacyForUser("u1", "o/r", "本文")).toBeNull();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { fullName: "o/r", installation: { userInstallations: { some: { userId: "u1" } } } },
      }),
    );
    expect(inspectPrivacy).not.toHaveBeenCalled();
  });

  it("非公開リポジトリは点検しない", async () => {
    findFirst.mockResolvedValue({ private: true });
    expect(await precheckPrivacyForUser("u1", "o/r", "本文")).toEqual({
      isPublic: false,
      hit: false,
      termMatches: [],
      aiProbability: null,
    });
    expect(inspectPrivacy).not.toHaveBeenCalled();
  });

  it("公開リポジトリは点検し、語に当たれば該当にする", async () => {
    findFirst.mockResolvedValue({ private: false });
    const termMatches = [{ termId: "t1", category: "employer", excerpt: "…例社…", count: 1 }];
    inspectPrivacy.mockResolvedValue({ termMatches, aiProbability: null });
    expect(await precheckPrivacyForUser("u1", "o/r", "例社の件")).toEqual({
      isPublic: true,
      hit: true,
      termMatches,
      aiProbability: null,
    });
  });

  it("AIの判定が下限未満なら該当にしない", async () => {
    findFirst.mockResolvedValue({ private: false });
    inspectPrivacy.mockResolvedValue({ termMatches: [], aiProbability: 0.3 });
    expect(await precheckPrivacyForUser("u1", "o/r", "職場の話")).toMatchObject({ isPublic: true, hit: false });
  });
});
