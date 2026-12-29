import { describe, expect, it } from "vitest";

import { ARTIFACT_TOKEN_TTL_SECONDS, issueArtifactToken, verifyArtifactToken } from "@/lib/dispatch/artifact-token";

const secret = "dispatch-secret";
const target = { repositoryFullName: "example/app", issueNumber: 1 };
const now = Date.UTC(2027, 0, 1);
const bearer = `Bearer ${issueArtifactToken(secret, target, now).token}`;

describe("成果物登録用の短期の値", () => {
  it("発行した対象を返す", () => {
    expect(verifyArtifactToken(bearer, secret, now)).toEqual(target);
  });

  it("対象を書き換えた値は通らない", () => {
    const [prefix, expiry, , repository, signature] = bearer.split(".");
    expect(verifyArtifactToken([prefix, expiry, 2, repository, signature].join("."), secret, now)).toBeNull();
    const other = Buffer.from("example/other").toString("base64url");
    expect(verifyArtifactToken([prefix, expiry, 1, other, signature].join("."), secret, now)).toBeNull();
  });

  it("期限切れ・改ざん・別の鍵・形の違う値は通らない", () => {
    expect(verifyArtifactToken(bearer, secret, now + ARTIFACT_TOKEN_TTL_SECONDS * 1000)).toBeNull();
    expect(verifyArtifactToken(`${bearer}x`, secret, now)).toBeNull();
    expect(verifyArtifactToken(bearer, "other", now)).toBeNull();
    expect(verifyArtifactToken(`Bearer ${secret}`, secret, now)).toBeNull();
    expect(verifyArtifactToken("Bearer art2.fake", secret, now)).toBeNull();
  });
});
