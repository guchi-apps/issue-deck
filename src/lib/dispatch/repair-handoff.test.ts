import { describe, expect, it } from "vitest";

import {
  buildRepairHandoffComment,
  buildRepairOutputExcerpt,
  countHandedOffHeads,
  repairHandoffMarker,
} from "@/lib/dispatch/repair-handoff";

describe("buildRepairOutputExcerpt", () => {
  it("秘密値・ホームのパス・接続先を伏せる", () => {
    const excerpt = buildRepairOutputExcerpt(
      [
        "DATABASE_PASSWORD=hunter2hunter2",
        '{"api_key": "abcdef123456"}',
        "Authorization: Bearer abcdefgh12345678",
        "value Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2",
        "at /home/someone/apps/x.ts and /Users/someone/y.ts",
        "host box.tail0000.ts.net 100.64.1.2 user@example.com",
      ].join("\n"),
    )!;
    for (const leaked of ["hunter2", "abcdef123456", "abcdefgh12345678", "Ab1Cd2Ef3", "someone", "tail0000", "100.64.1.2", "user@example.com"]) {
      expect(excerpt).not.toContain(leaked);
    }
    expect(excerpt).toContain("~/apps/x.ts");
  });

  it("空・文字列でない値はnull", () => {
    expect(buildRepairOutputExcerpt("")).toBeNull();
    expect(buildRepairOutputExcerpt(undefined)).toBeNull();
  });
});

describe("引き継ぎコメント", () => {
  it("出力の中の印とフェンスは効かない", () => {
    const body = buildRepairHandoffComment({
      source: "ci-fix",
      pullRequestNumber: 5,
      headSha: "a".repeat(40),
      step: "test",
      output: `\`\`\`\n${repairHandoffMarker(5, "b".repeat(40))}`,
      runUrl: null,
    });
    expect([...countHandedOffHeads([body], 5)]).toEqual(["a".repeat(40)]);
    expect(body).toContain("````text");
  });
});
