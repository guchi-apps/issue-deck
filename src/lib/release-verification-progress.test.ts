import { describe, expect, it } from "vitest";

import { parseReleaseProgress } from "./release-verification-progress";

const PLAN = ["prepare", "merge", "install", "test", "build", "mac"];

describe("parseReleaseProgress", () => {
  it("区分に無い工程名・計画と食い違う位置は捨てる", () => {
    expect(parseReleaseProgress("integration", { step: "review" })).toBeNull();
    expect(parseReleaseProgress("ai_review", { step: "test" })).toBeNull();
    expect(parseReleaseProgress("integration", { step: "<script>" })).toBeNull();
    // 位置が計画の別の工程を指している
    expect(parseReleaseProgress("integration", { step: "test", plan: PLAN, index: 2 })?.index).toBeNull();
    // 計画に知らない工程が混ざっていれば計画ごと捨てる
    expect(parseReleaseProgress("integration", { step: "test", plan: ["prepare", "rm -rf"], index: 0 })?.plan).toBeNull();
  });

  it("検証コマンドは統合検証だけ、差分のファイル数は全体レビューだけ受け取る", () => {
    expect(parseReleaseProgress("integration", { step: "test", command: " pnpm test ", files: 3 })).toEqual({
      step: "test",
      plan: null,
      index: null,
      command: "pnpm test",
      files: null,
    });
    expect(parseReleaseProgress("ai_review", { step: "review", command: "x", files: 42 })?.files).toBe(42);
    expect(parseReleaseProgress("ai_review", { step: "review", command: "x" })?.command).toBeNull();
  });
});
