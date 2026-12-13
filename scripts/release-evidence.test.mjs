import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

const lib = path.resolve(import.meta.dirname, "lib/release-evidence.sh");
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

function sh(script, root) {
  return execFileSync("bash", ["-c", `source "${lib}"; ${script}`], {
    env: { ...process.env, ISSUE_DECK_RELEASE_EVIDENCE_ROOT: root },
    encoding: "utf8",
  });
}

test("失敗の種別を区別する", () => {
  const root = mkdtempSync(path.join(tmpdir(), "evidence-"));
  const kind = (cmd, code) => sh(`evidence_classify_step '${cmd}' ${code}`, root);
  expect(kind("pnpm install --frozen-lockfile", 1)).toBe("dependency_install_failed");
  expect(kind("npm ci", 1)).toBe("dependency_install_failed");
  expect(kind("pnpm test", 1)).toBe("test_failed");
  expect(kind("pnpm test", 124)).toBe("timeout");
  expect(kind("pnpm test", 127)).toBe("setup_missing");
  expect(kind("pnpm run build:ci", 2)).toBe("test_failed");
});

test("失敗出力が接続不達・コマンド無しなら、test_failedでなくsetup_missingに分類する（#5561）", () => {
  const root = mkdtempSync(path.join(tmpdir(), "evidence-"));
  const out = path.join(root, "out.txt");
  const kind = (text, cmd = "npm run verify:build") => {
    writeFileSync(out, text);
    return sh(`evidence_classify_step '${cmd}' 1 '${out}'`, root);
  };
  expect(kind("Error: P1001: Can't reach database server at `127.0.0.1:3306`")).toBe("setup_missing");
  expect(kind("connect ECONNREFUSED 127.0.0.1:3306")).toBe("setup_missing");
  expect(kind("bash: mysqld: command not found")).toBe("setup_missing");
  expect(kind("AssertionError: expected 1 to be 2")).toBe("test_failed");
  expect(kind("npm ERR! network", "npm ci")).toBe("dependency_install_failed");
});

test("証跡が無い・SHAが違うときは未実施として渡し、不合格にしない", () => {
  const root = mkdtempSync(path.join(tmpdir(), "evidence-"));
  const none = sh(`evidence_prompt_text o/r 1 ${BASE} ${HEAD}`, root);
  expect(none).toMatch(/まだありません/);
  expect(none).toMatch(/コードに不具合がある」でもありません/);
  // 旧headの証跡は新しいheadに再利用されない
  sh(`evidence_init o/r 1 ${BASE} ${HEAD}; evidence_finish "$(evidence_file o/r 1 ${BASE} ${HEAD})" passed`, root);
  const newHead = "c".repeat(40);
  expect(sh(`evidence_prompt_text o/r 1 ${BASE} ${newHead}`, root)).toMatch(/まだありません/);
});

test("一致する証跡はコマンド・種別・統合状態つきで渡す", () => {
  const root = mkdtempSync(path.join(tmpdir(), "evidence-"));
  const out = sh(
    `evidence_init o/r 1 ${BASE} ${HEAD}; f="$(evidence_file o/r 1 ${BASE} ${HEAD})";
     evidence_add_step "$f" 'pnpm install' passed 0 '' '';
     evidence_add_step "$f" 'pnpm test' failed 1 test_failed /dev/null;
     evidence_finish "$f" failed test_failed '失敗したコマンド: pnpm test';
     evidence_prompt_text o/r 1 ${BASE} ${HEAD}`,
    root,
  );
  expect(out).toMatch(/統合状態/);
  expect(out).toMatch(/`pnpm install` → passed/);
  expect(out).toMatch(/`pnpm test` → failed.*test_failed/);
  expect(out).toMatch(/head単体: 未実施/);
  expect(out).toMatch(/結果: \*\*failed\*\*（種別: test_failed）/);
});

test("失敗ログの機密は証跡にもプロンプトにも出ない（#4629）", () => {
  const root = mkdtempSync(path.join(tmpdir(), "evidence-"));
  const log = path.join(root, "fail.log");
  writeFileSync(
    log,
    [
      "DATABASE_URL=postgres://user:pw123@db.example.com/app",
      "Authorization: Bearer abcdefghijklmnop1234",
      "token ghp_abcdefghijklmnopqrstuvwx",
      "FOO_SECRET=hunter2hunter2",
      "plain failure line",
    ].join("\n"),
  );
  const out = sh(
    `evidence_init o/r 1 ${BASE} ${HEAD}; f="$(evidence_file o/r 1 ${BASE} ${HEAD})";
     evidence_add_step "$f" 'pnpm test' failed 1 test_failed '${log}';
     cat "$f"; evidence_prompt_text o/r 1 ${BASE} ${HEAD}`,
    root,
  );
  for (const secret of ["pw123", "abcdefghijklmnop1234", "ghp_abcdefgh", "hunter2hunter2"]) {
    expect(out).not.toContain(secret);
  }
  expect(out).toContain("plain failure line");
});

test("構造で伏せる: X-API-Key・JSON・引用符/空白つき値・未知ベンダー・CLI引数・秘密鍵（#4629）", () => {
  const root = mkdtempSync(path.join(tmpdir(), "evidence-"));
  const input = path.join(root, "in.txt");
  writeFileSync(
    input,
    [
      "X-API-Key: abcdefghijklmnop",
      "x-acme-thing: vendorsecret0001",
      '{"password":"hunter2 with space","next":1}',
      '{"apiKey": "my secret pw", "ok": true}',
      "acme_api-key = Zq9xPlainValue",
      "--password cliSecret99 --verbose",
      "Authorization: Basic dXNlcjpwYXNz",
      "curl https://x/y?token=qs123456&id=5",
      "SOMEVENDOR_CREDS=abcdefghijklmnopqrst",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "-----END RSA PRIVATE KEY-----",
      '{"tokens":["arrAAA1","arrBBB2"]}',
      "Cookie: sid=cook1e1; other=cook2e2",
      "Set-Cookie: sid=cook3e3; Path=/",
      "DB_PASS=dbpass99x",
      "PASSPHRASE=phrase77",
      "session_id: sess5555",
      '{"password":"esc\\"aped tail"}',
      "Zk3Fq9Lm2Xa8Pw7Vb4Nc6Rt1Yh5Ud0Se9Jg",
      "at src/lib/auth.test.ts:12:5",
      "Tests: 3 passed, 1 failed",
      "0123456789abcdef0123456789abcdef01234567",
    ].join("\n"),
  );
  const out = sh(`evidence_redact < '${input}'`, root);
  for (const secret of [
    "abcdefghijklmnop",
    "vendorsecret0001",
    "hunter2",
    "my secret pw",
    "Zq9xPlainValue",
    "cliSecret99",
    "dXNlcjpwYXNz",
    "qs123456",
    "MIIEow",
    "arrBBB2",
    "cook2e2",
    "cook3e3",
    "dbpass99x",
    "phrase77",
    "sess5555",
    "aped tail",
    "Zk3Fq9Lm2Xa8",
  ]) {
    expect(out).not.toContain(secret);
  }
  // 診断に要る情報は残る
  expect(out).toContain("auth.test.ts:12:5");
  expect(out).toContain("3 passed, 1 failed");
  expect(out).toContain("0123456789abcdef0123456789abcdef01234567"); // コミットSHAは残す
  // 二重に通しても同じ
  expect(sh(`evidence_redact < '${input}' | evidence_redact`, root)).toBe(out);
});

test("秘密鍵の除去は、1行の鍵やBEGINだけの出力で後続の行を消さない（#6330）", () => {
  const root = mkdtempSync(path.join(tmpdir(), "evidence-"));
  const input = path.join(root, "in.txt");
  const begin = "-----BEGIN PRIVATE KEY-----";
  const end = "-----END PRIVATE KEY-----";
  const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
  writeFileSync(
    input,
    [
      `value="${begin}\\nMIIoneLine\\n${end}\\n" trailing-text`,
      "after one-line key",
      `expected header ${begin}`,
      "Tests: 2 failed",
      `${begin}`,
      body,
      "AssertionError: truncated output",
      `stdout | ${begin}`,
      `stdout | ${body}`,
      `stdout | ${end}`,
      "after terminated block",
    ].join("\n"),
  );
  const out = sh(`evidence_redact < '${input}'`, root);
  expect(out).not.toContain("MIIoneLine");
  expect(out).not.toContain("MIIEvQ");
  for (const kept of ["trailing-text", "after one-line key", "Tests: 2 failed", "AssertionError: truncated output", "after terminated block"]) {
    expect(out).toContain(kept);
  }
  expect(sh(`evidence_redact < '${input}' | evidence_redact`, root)).toBe(out);
});

test("pollerは伏せ処理を持たない古いチェックアウトへ統合検証・全体レビューを配らない（#4629）", async () => {
  const { readFileSync } = await import("node:fs");
  const poller = readFileSync(path.resolve(import.meta.dirname, "subpc-dispatch-poller.sh"), "utf8");
  expect(poller).toMatch(/release_verify_capable\(\) \{\s+[^}]*release_evidence_redacts/);
  expect(poller).toMatch(/release_review_capable\(\) \{\s+[^}]*release_evidence_redacts/);
  expect(readFileSync(lib, "utf8")).toContain("evidence_redact_v2");
  // サーバーは別名のキーだけを読む。旧pollerが送る`releaseVerify`・`releaseReview`は読まない（再申告でnull＝非対応になる）
  expect(poller).toContain("releaseVerifyRedact: $releaseVerify");
  expect(poller).not.toMatch(/\breleaseVerify: \$releaseVerify/);
  const route = readFileSync(
    path.resolve(import.meta.dirname, "../src/app/api/dispatch/hosts/route.ts"),
    "utf8",
  );
  expect(route).toContain("payload?.releaseVerifyRedact");
  expect(route).toContain("payload?.releaseReviewRedact");
  expect(route).not.toMatch(/payload\?\.releaseVerify[^R]/);
  expect(route).not.toMatch(/payload\?\.releaseReview[^R]/);
});
