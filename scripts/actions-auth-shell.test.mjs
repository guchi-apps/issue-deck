// 共有ワークフローの短期の値への切り替え（`ISSUE_DECK_AUTH_SH`・#6622）を、curlを差し替えて実行する。
// 同じ本文を各ワークフローが持つので、ずれていないことと、呼び出し側の権限が揃っていることも固定する。

import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const dir = path.join(process.cwd(), ".github/workflows");
const read = (name) => readFileSync(path.join(dir, name), "utf8");

function authBlock(yaml) {
  const lines = yaml.split("\n");
  const start = lines.indexOf("  ISSUE_DECK_AUTH_SH: |");
  if (start < 0) return null;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && !line.startsWith("    ")) break;
    body.push(line.slice(4));
  }
  return body.join("\n").trim();
}

const users = readdirSync(dir).filter((name) => /\$\{?PROGRESS_REPORT_SECRET/.test(read(name)) && name.startsWith("reusable-"));
const script = authBlock(read("reusable-issue-labels.yml"));

let workspace = null;
afterEach(() => {
  if (workspace) rmSync(workspace, { recursive: true, force: true });
  workspace = null;
});

function run(env) {
  workspace = mkdtempSync(path.join(tmpdir(), "actions-auth-"));
  const curl = path.join(workspace, "curl");
  writeFileSync(curl, '#!/usr/bin/env bash\ncase "$*" in *audience=issue-deck*) echo \'{"value":"short"}\';; *) printf %s "$PROBE_CODE";; esac\n');
  chmodSync(curl, 0o755);
  const out = execFileSync("bash", ["-euo", "pipefail", "-c", `${script}\necho "RESULT=$PROGRESS_REPORT_SECRET"`], {
    encoding: "utf8",
    env: { PATH: `${workspace}:${process.env.PATH}`, PROGRESS_REPORT_SECRET: "fixed", APP_BASE_URL: "https://example.test", ...env },
  });
  return out.match(/RESULT=(.*)/)[1];
}

const OIDC = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.test/?v=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t" };

describe("ISSUE_DECK_AUTH_SH", () => {
  it("受け口が受け付ければ短期の値を使う", () => {
    expect(run({ ...OIDC, PROBE_CODE: "200" })).toBe("short");
  });

  it.each(["401", "404", "000"])("受け口が%sなら固定の値のまま", (code) => {
    expect(run({ ...OIDC, PROBE_CODE: code })).toBe("fixed");
  });

  it("id-tokenの権限が無い実行は固定の値のまま", () => {
    expect(run({})).toBe("fixed");
  });

  it("固定の値を使うワークフローはすべて同じ本文を持ち、使う前に読み込む", () => {
    expect(users.length).toBeGreaterThan(5);
    for (const name of users) {
      expect(authBlock(read(name)), name).toBe(script);
      expect(read(name), name).toContain('eval "${ISSUE_DECK_AUTH_SH:-}"');
    }
  });

  it.each(["issue-labels.yml", "sync-secrets.yml"])("%sのcallerは発行の権限を付与する", (name) => {
    expect(read(name)).toContain("id-token: write");
  });
});
