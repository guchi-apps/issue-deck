import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { buildInitIssueBody, buildNewAppPlan, buildSubpcManualIssueBody } from "@/lib/new-app/plan";
import { buildScaffoldFiles, scaffoldCopies } from "@/lib/new-app/scaffold";
import {
  SHARED_LOGIN_FILES,
  sharedLoginCopies,
  sharedLoginRegistration,
} from "@/lib/new-app/shared-login";
import { emptyNewAppSpec, usesSharedLogin, validateNewAppSpec, type NewAppSpec } from "@/lib/new-app/spec";
import { safeNextPath } from "../../../templates/shared-login/src/lib/request-origin";
import {
  isSessionCutOff,
  shouldAutoStartSso,
  stalePendingCookieNames,
} from "../../../templates/shared-login/src/lib/sso/flow";

function spec(overrides: Partial<NewAppSpec> = {}): NewAppSpec {
  return {
    ...emptyNewAppSpec(),
    displayName: "サンプル",
    repositoryName: "sample-app",
    subdomain: "sample",
    port: 3140,
    databaseName: "app_sample_app",
    auth: "supabase-google",
    ...overrides,
  };
}

const REFS = { parent: "guchi-apps/issue-deck#1", vps: null, subpc: null, localPortBase: 5000, portBandPullRequest: null };

const paths = (target: NewAppSpec) =>
  [...buildScaffoldFiles(target, { workflowTag: "workflows/v1" }), ...scaffoldCopies(target, { workflowTag: "workflows/v1" })].map(
    (file) => file.path,
  );

function file(target: NewAppSpec, path: string): string {
  return buildScaffoldFiles(target, { workflowTag: "workflows/v1" }).find((entry) => entry.path === path)!.content;
}

describe("共通ログインの対象", () => {
  it("VPSのNext.js＋Supabase＋サブドメインだけ", () => {
    expect(usesSharedLogin(spec())).toBe(true);
    for (const other of [
      spec({ auth: "none" }),
      spec({ auth: "fastapi-google" }),
      spec({ kind: "fastapi" }),
      spec({ urlMode: "path" }),
      spec({ target: "cloudflare" }),
    ]) {
      expect(usesSharedLogin(other)).toBe(false);
      expect(paths(other)).not.toContain("src/proxy.ts");
    }
  });

  it("StatusHubが受け付けないアプリIDは、立ち上げる前に止める", () => {
    expect(validateNewAppSpec(spec({ repositoryName: "sample--app" }))).toContain("shared_login_app_id_invalid");
    expect(validateNewAppSpec(spec())).toEqual([]);
  });

  it("登録内容は、戻り先が公開URLの下のコールバックになる", () => {
    expect(sharedLoginRegistration(spec())).toEqual({
      id: "sample-app",
      name: "サンプル",
      permissions: ["member"],
      redirectUris: ["https://sample.gucchii.com/auth/sso/callback"],
    });
  });
});

describe("雛形", () => {
  it("接続と判定のファイルを配り、置き換え残しが無い", () => {
    expect(paths(spec())).toEqual(expect.arrayContaining(SHARED_LOGIN_FILES));
    for (const copy of sharedLoginCopies(spec({ displayName: 'a"b' }))) {
      const content = copy.transform!(readFileSync(copy.source, "utf8"));
      expect(content).not.toMatch(/__APP_[A-Z_]+__/);
    }
    const client = sharedLoginCopies(spec()).find((copy) => copy.path === "src/lib/access/client.ts")!;
    expect(client.transform!(readFileSync(client.source, "utf8"))).toContain('"SAMPLE_APP_ACCESS_APP_TOKEN"');
  });

  it("許可メールの写しを持たず、トークンを読む値を配る", () => {
    for (const path of [".github/secrets-manifest.tsv", ".env.example", ".github/workflows/deploy.yml"]) {
      const content = file(spec(), path);
      expect(content).not.toContain("ALLOWED_GOOGLE_EMAILS");
      expect(content).toContain("SHARED_TOKEN_API_SECRET");
    }
  });

  it("初期化Issueは、雛形が揃わなければ取り込むまで本番へ出さないと書く", () => {
    const complete = buildInitIssueBody(spec(), REFS, { paths: SHARED_LOGIN_FILES, workflowTag: null });
    expect(complete).toContain("作り直さない");
    expect(buildInitIssueBody(spec(), REFS, null)).toContain("これが済むまで本番へ出さない");
  });
});

describe("手作業Issueと計画", () => {
  it("許可メールを写さない", () => {
    const body = buildSubpcManualIssueBody(spec(), REFS);
    expect(body).not.toContain("--copy-allowed-emails");
    expect(body).not.toContain("register-shared-login.sh");
    expect(body).toContain("--only SHARED_TOKEN_API_SECRET");
  });

  it("登録に失敗したときだけ、再実行の手順を足す", () => {
    const body = buildSubpcManualIssueBody(spec(), { ...REFS, sharedLoginFailed: true });
    expect(body).toContain("register-shared-login.sh");
    expect(body).toContain("--redirect-uri https://sample.gucchii.com/auth/sso/callback");
  });

  it("確認ステップに登録を出す", () => {
    expect(buildNewAppPlan(spec()).map((artifact) => artifact.kind)).toContain("shared-login");
    expect(buildNewAppPlan(spec({ auth: "none" })).map((artifact) => artifact.kind)).not.toContain("shared-login");
  });
});

describe("雛形の判定ロジック", () => {
  it("別ホストへ抜ける戻り先を使わない", () => {
    expect(safeNextPath("/a?b=1")).toBe("/a?b=1");
    for (const value of ["//evil.example", "/\\evil.example", "https://evil.example", null]) {
      expect(safeNextPath(value)).toBe("/");
    }
  });

  it("画面を開くGET以外と、ログアウト直後は自動で送らない", () => {
    const base = { method: "GET", accept: "text/html", signedOut: false };
    expect(shouldAutoStartSso(base)).toBe(true);
    expect(shouldAutoStartSso({ ...base, method: "POST" })).toBe(false);
    expect(shouldAutoStartSso({ ...base, signedOut: true })).toBe(false);
  });

  it("全ログアウト以前のセッションと、時刻が読めないセッションは破棄する", () => {
    expect(isSessionCutOff(100, 100)).toBe(true);
    expect(isSessionCutOff(101, 100)).toBe(false);
    expect(isSessionCutOff(null, 100)).toBe(true);
    expect(isSessionCutOff(null, null)).toBe(false);
  });

  it("開始の途中の値は上限まで残す", () => {
    const names = Array.from({ length: 6 }, (_, i) => `__APP_ID__-sso-pending.${i}`);
    expect(stalePendingCookieNames(names)).toHaveLength(2);
  });
});
