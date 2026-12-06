// 証明書の掃除が実際の応答の形で対象を選べること、他アプリの掃除と競合しても配布を止めないことを固定する（#5208）。
import { describe, expect, it, vi } from "vitest";

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";

import { pickApiCreatedDevCertificates, revokeApiDevCerts, selectCertificatesToRevoke, serialsFromPem } from "./asc-api.mjs";

// 実際の応答の形: name は種別の接頭辞付き、displayName が素の名前
const cert = (id, displayName, certificateType, prefix = "Apple Development") => ({
  id,
  attributes: { name: `${prefix}: ${displayName}`, displayName, certificateType },
});

describe("pickApiCreatedDevCertificates", () => {
  it("API作成のDevelopment証明書だけを選ぶ（自分用・Distributionは残す）", () => {
    const picked = pickApiCreatedDevCertificates([
      cert("1", "Created via API", "DEVELOPMENT"),
      cert("2", "Created via API", "IOS_DEVELOPMENT", "iOS Development"),
      cert("3", "Mac User", "DEVELOPMENT"),
      cert("4", "Created via API", "DISTRIBUTION", "Apple Distribution"),
      cert("5", "Created via API", "IOS_DISTRIBUTION", "iPhone Distribution"),
    ]);
    expect(picked.map((c) => c.id)).toEqual(["1", "2"]);
  });

  it("接頭辞付きの name だけでは選ばない", () => {
    const picked = pickApiCreatedDevCertificates([
      { id: "6", attributes: { name: "Apple Development: Created via API", certificateType: "DEVELOPMENT" } },
    ]);
    expect(picked).toEqual([]);
  });
});

describe("revokeApiDevCerts", () => {
  const clientWith = (certs, onDelete = async () => ({})) => ({
    request: vi.fn(async (method, path) => {
      if (method === "GET") return { data: certs };
      return onDelete(path);
    }),
  });
  const deletedPaths = (client) =>
    client.request.mock.calls.filter(([method]) => method === "DELETE").map(([, path]) => path);

  it("対象だけを失効させる", async () => {
    const client = clientWith([cert("1", "Created via API", "DEVELOPMENT"), cert("2", "Mac User", "DEVELOPMENT")]);
    await revokeApiDevCerts(client, { dryRun: false });
    expect(deletedPaths(client)).toEqual(["/v1/certificates/1"]);
  });

  it("dry-runでは失効させない", async () => {
    const client = clientWith([cert("1", "Created via API", "DEVELOPMENT")]);
    await revokeApiDevCerts(client, { dryRun: true });
    expect(deletedPaths(client)).toEqual([]);
  });

  it("他アプリの掃除に先を越された証明書（404）は飛ばして続ける", async () => {
    const client = clientWith(
      [cert("1", "Created via API", "DEVELOPMENT"), cert("2", "Created via API", "DEVELOPMENT")],
      async (path) => {
        if (path.endsWith("/1")) throw new Error(`App Store Connect API DELETE ${path} が HTTP 404: not found`);
        return {};
      }
    );
    await revokeApiDevCerts(client, { dryRun: false });
    expect(deletedPaths(client)).toEqual(["/v1/certificates/1", "/v1/certificates/2"]);
  });

  it("404以外の失敗は握り潰さない", async () => {
    const client = clientWith([cert("1", "Created via API", "DEVELOPMENT")], async (path) => {
      throw new Error(`App Store Connect API DELETE ${path} が HTTP 500: error`);
    });
    await expect(revokeApiDevCerts(client, { dryRun: false })).rejects.toThrow("HTTP 500");
  });
});

// 実際の証明書（openssl で自己署名を作る）で発行日時・シリアルの判定を固定する（#6083）
function makePem(serial) {
  const dir = mkdtempSync(join(tmpdir(), "cert-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "10", "-subj", "/CN=t", "-set_serial", String(serial)], { stdio: "ignore" });
  return readFileSync(join(dir, "c.pem"), "utf8");
}
const withContent = (id, pem) => ({
  ...cert(id, "Created via API", "DEVELOPMENT"),
  attributes: {
    ...cert(id, "Created via API", "DEVELOPMENT").attributes,
    certificateContent: new X509Certificate(pem).raw.toString("base64"),
  },
});

describe("selectCertificatesToRevoke（#6083）", () => {
  const pemA = makePem(0x1a2b);
  const pemB = makePem(0x3c4d);
  const a = withContent("A", pemA);
  const b = withContent("B", pemB);
  const issued = new Date(new X509Certificate(pemA).validFrom).getTime();

  it("条件なしなら従来どおり全件", () => {
    expect(selectCertificatesToRevoke([a, b]).map((c) => c.id)).toEqual(["A", "B"]);
  });

  it("min-age: 発行から指定分たっていないものは選ばない", () => {
    expect(selectCertificatesToRevoke([a], { minAgeMinutes: 120, now: issued + 119 * 60_000 })).toEqual([]);
    expect(selectCertificatesToRevoke([a], { minAgeMinutes: 120, now: issued + 121 * 60_000 }).map((c) => c.id)).toEqual(["A"]);
  });

  it("min-age: certificateContent が読めないものは選ばない", () => {
    expect(selectCertificatesToRevoke([cert("1", "Created via API", "DEVELOPMENT")], { minAgeMinutes: 1, now: Date.now() })).toEqual([]);
  });

  it("keychain-pem: シリアルが一致するものだけ選ぶ", () => {
    const serials = serialsFromPem(pemA);
    expect(selectCertificatesToRevoke([a, b], { keychainSerials: serials }).map((c) => c.id)).toEqual(["A"]);
  });

  it("keychain-pem: PEMが空なら何も選ばない", () => {
    expect(selectCertificatesToRevoke([a, b], { keychainSerials: serialsFromPem("") })).toEqual([]);
  });

  it("API作成でない証明書は条件に合っても選ばない", () => {
    const other = { ...a, attributes: { ...a.attributes, displayName: "Mac User" } };
    expect(selectCertificatesToRevoke([other], { keychainSerials: serialsFromPem(pemA) })).toEqual([]);
  });

  it("revokeApiDevCerts は条件に合うものだけDELETEする", async () => {
    const client = { request: vi.fn(async (m) => (m === "GET" ? { data: [a, b] } : {})) };
    await revokeApiDevCerts(client, { dryRun: false, keychainSerials: serialsFromPem(pemB) });
    expect(client.request.mock.calls.filter(([m]) => m === "DELETE").map(([, p]) => p)).toEqual(["/v1/certificates/B"]);
  });
});
