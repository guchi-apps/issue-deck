import { describe, expect, it } from "vitest";

import { decidePublishIntent, parsePublishIntentMarker } from "@/lib/publish-flow/publish-intent";

describe("decidePublishIntent（#6252）", () => {
  it("PR本文の印を最優先する", () => {
    expect(decidePublishIntent({ body: "本文\n<!-- issue-deck-publish:batch -->", issueLabels: ["50.feature"] })).toEqual({
      intent: "batch",
      source: "marker",
    });
    expect(decidePublishIntent({ body: "<!--issue-deck-publish:now-->", issueLabels: ["30.bug"] })).toEqual({
      intent: "now",
      source: "marker",
    });
  });

  it("印が無ければIssueの種別ラベルで決める", () => {
    for (const label of ["50.feature", "51.improvement", "52.performance", "53.accessibility", "31.security"]) {
      expect(decidePublishIntent({ body: "本文", issueLabels: [label] }).intent).toBe("now");
    }
    for (const label of ["30.bug", "65.docs", "63.refactor", "64.test", "66.dependencies"]) {
      expect(decidePublishIntent({ body: "本文", issueLabels: [label] }).intent).toBe("batch");
    }
  });

  it("材料が無ければまとめて公開", () => {
    expect(decidePublishIntent({ body: null, issueLabels: [] })).toEqual({ intent: "batch", source: "default" });
  });

  it("知らない値の印は読まない", () => {
    expect(parsePublishIntentMarker("<!-- issue-deck-publish:later -->")).toBeNull();
  });
});
