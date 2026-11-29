import { describe, expect, it } from "vitest";

import {
  RELEASE_REVIEW_CONTINUATION_LIMIT,
  decideReleaseReviewContinuation,
  readContinuation,
} from "./release-review-continuation";

const NOW = new Date("2026-11-29T00:00:00Z");
const prev = (count: number, pendingBatches: number) => ({ count, pendingBatches, host: "subpc", requestedAt: NOW.toISOString() });

describe("decideReleaseReviewContinuation（#5702）", () => {
  it("残りがあり今回進んだら、1回目の続きを積む", () => {
    const d = decideReleaseReviewContinuation({ coverage: { pendingBatches: 2, rerunBatches: 8 }, previous: null, host: "subpc", now: NOW });
    expect(d).toEqual({ continue: true, marker: { count: 1, pendingBatches: 2, host: "subpc", requestedAt: NOW.toISOString() } });
  });

  it("残りが減った続きは回数を進める", () => {
    const d = decideReleaseReviewContinuation({ coverage: { pendingBatches: 1, rerunBatches: 8 }, previous: prev(2, 5), host: "subpc", now: NOW });
    expect(d).toMatchObject({ continue: true, marker: { count: 3, pendingBatches: 1 } });
  });

  it.each([
    ["残りが無い", { pendingBatches: 0, rerunBatches: 3 }, null, "subpc", "complete"],
    ["確認範囲が無い（旧ランナー）", null, null, "subpc", "complete"],
    ["ホスト不明", { pendingBatches: 2, rerunBatches: 8 }, null, null, "no_host"],
    ["今回1バッチも確認していない", { pendingBatches: 2, rerunBatches: 0 }, null, "subpc", "no_progress"],
    ["直前の続きから残りが減っていない", { pendingBatches: 3, rerunBatches: 8 }, prev(1, 3), "subpc", "no_progress"],
    ["上限回数に達した", { pendingBatches: 1, rerunBatches: 8 }, prev(RELEASE_REVIEW_CONTINUATION_LIMIT, 2), "subpc", "limit"],
  ] as const)("%s → 積まない", (_label, coverage, previous, host, reason) => {
    expect(decideReleaseReviewContinuation({ coverage, previous, host, now: NOW })).toEqual({ continue: false, reason });
  });
});

describe("readContinuation", () => {
  it("形の正しい印だけを読む", () => {
    expect(readContinuation({ continuation: prev(1, 2) })).toEqual(prev(1, 2));
    expect(readContinuation({ continuation: { count: "1", pendingBatches: 2, host: "x", requestedAt: "t" } })).toBeNull();
    expect(readContinuation(null)).toBeNull();
  });
});
