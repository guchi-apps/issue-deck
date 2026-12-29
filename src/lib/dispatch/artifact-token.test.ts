import { describe, expect, it } from "vitest";

import { ARTIFACT_TOKEN_TTL_SECONDS, issueArtifactToken, verifyArtifactToken } from "@/lib/dispatch/artifact-token";

const secret = "dispatch-secret";
const target = { repositoryFullName: "example/app", issueNumber: 1 };
const now = Date.UTC(2027, 0, 1);
const bearer = `Bearer ${issueArtifactToken(secret, target, now).token}`;

describe("成果物登録用の短期の値", () => {
  it("発行した対象には通る", () => {
    expect(verifyArtifactToken(bearer, secret, target, now)).toBe(true);
  });

  it("別のIssue・リポジトリには通らない", () => {
    expect(verifyArtifactToken(bearer, secret, { ...target, issueNumber: 2 }, now)).toBe(false);
    expect(verifyArtifactToken(bearer, secret, { ...target, repositoryFullName: "example/other" }, now)).toBe(false);
  });

  it("期限切れ・改ざん・別の鍵は通らない", () => {
    expect(verifyArtifactToken(bearer, secret, target, now + ARTIFACT_TOKEN_TTL_SECONDS * 1000)).toBe(false);
    expect(verifyArtifactToken(`${bearer}x`, secret, target, now)).toBe(false);
    expect(verifyArtifactToken(bearer, "other", target, now)).toBe(false);
    expect(verifyArtifactToken(`Bearer ${secret}`, secret, target, now)).toBe(false);
  });
});
