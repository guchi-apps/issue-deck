import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authorizeActionsCall, type ActionsOperation } from "./actions-auth";
import { resetActionsOidcKeyCache } from "./actions-oidc";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key-1" }] };

const TAGGED = "guchi-apps/issue-deck/.github/workflows/reusable-issue-labels.yml@refs/tags/workflows/v63";

function token(claims: Record<string, unknown> = {}, key: KeyObject = privateKey, alg = "RS256") {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg, kid: "key-1" })}.${encode({
    iss: "https://token.actions.githubusercontent.com",
    aud: "issue-deck",
    iat: now,
    exp: now + 300,
    repository: "guchi-apps/sample-app",
    repository_owner: "guchi-apps",
    job_workflow_ref: TAGGED,
    ...claims,
  })}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}

const call = (value: string, operation: ActionsOperation = "progress.report") =>
  authorizeActionsCall(`Bearer ${value}`, operation);

describe("authorizeActionsCall", () => {
  beforeEach(() => {
    resetActionsOidcKeyCache();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(jwks))));
    vi.stubEnv("PROGRESS_REPORT_SECRET", "fixed-secret");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("許可した共有ワークフローを、実行元のリポジトリに限って通す", async () => {
    const result = await call(token());
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.shortLived).toBe(true);
    expect(result.permits("guchi-apps/sample-app")).toBe(true);
    expect(result.permits("guchi-apps/other-app")).toBe(false);
  });

  it("固定の値が未設定でも短期の値は通る", async () => {
    vi.stubEnv("PROGRESS_REPORT_SECRET", "");
    expect((await call(token())).status).toBe("ok");
  });

  it("issue-deck自身は、ブランチを指す呼び出しも通す", async () => {
    const ref = TAGGED.replace("refs/tags/workflows/v63", "refs/pull/1/merge");
    expect((await call(token({ repository: "guchi-apps/issue-deck", job_workflow_ref: ref }))).status).toBe("ok");
  });

  it.each([
    ["その操作を許していないワークフロー", { job_workflow_ref: TAGGED.replace("issue-labels", "sync-secrets") }],
    ["共有ワークフローではない呼び出し", { job_workflow_ref: "guchi-apps/sample-app/.github/workflows/ci.yml@refs/heads/main" }],
    ["同名のファイルを別リポジトリに置いた呼び出し", { job_workflow_ref: TAGGED.replace("issue-deck/", "sample-app/") }],
    ["配布先が開発中のブランチを指す呼び出し", { job_workflow_ref: TAGGED.replace("refs/tags/workflows/v63", "refs/heads/issue-1") }],
    ["別の持ち主のリポジトリ", { repository: "someone/sample-app", repository_owner: "someone" }],
  ])("%sは拒否する", async (_label, claims) => {
    expect((await call(token(claims))).status).toBe("forbidden");
  });

  it.each([
    ["署名が違う", () => token({}, otherKey)],
    ["期限切れ", () => token({ exp: Math.floor(Date.now() / 1000) - 3600 })],
    ["宛先が違う", () => token({ aud: "https://github.com/guchi-apps" })],
    ["発行元が違う", () => token({ iss: "https://example.test" })],
    ["署名方式が違う", () => token({}, privateKey, "none")],
  ])("%sトークンは認証しない", async (_label, make) => {
    expect((await call(make())).status).toBe("unauthorized");
  });

  it("固定の値は従来どおり通し、対象を限定しない", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const result = await call("fixed-secret");
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.shortLived).toBe(false);
    expect(result.permits("guchi-apps/other-app")).toBe(true);
  });

  it("違う固定の値は拒否し、未設定なら区別して返す", async () => {
    expect((await call("wrong")).status).toBe("unauthorized");
    vi.stubEnv("PROGRESS_REPORT_SECRET", "");
    expect((await call("wrong")).status).toBe("not_configured");
  });
});
