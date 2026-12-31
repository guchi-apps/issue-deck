// 秘密値の登録（#6452）を、偽の`op`・`gh`と実際のHTTPサーバーで通しで確かめる。
// 見るのは、値が出力・報告・コマンド引数（`op item edit`以外）に出ないことと、
// 既存の値を黙って上書きしないこと。
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VALUE = "dummy $value'with\"=chars";
const JOB = "job1234567890";

const OP_STUB = `#!/usr/bin/env bash
printf 'op %s %s %s\\n' "$1" "$2" "$3" >> "$STUB/calls"
item="$STUB/item"
case "$1 $2" in
  "item get")
    if [[ -n "\${STUB_OP_ERROR:-}" ]]; then echo "[ERROR] network error" >&2; exit 1; fi
    if [[ ! -f "$item" ]]; then echo "[ERROR] \\"sample\\" isn't an item in the \\"apps\\" vault." >&2; exit 1; fi
    jq -n --rawfile v "$item" '{fields: [{id: "notesPlain", label: "notesPlain"}, {id: "x1", label: "api-key", value: $v}]}' ;;
  "item edit"|"item create")
    [[ -n "\${STUB_WRITE_ERROR:-}" ]] && { echo "bad \${*: -1}" >&2; exit 1; }
    last="\${*: -1}"; printf '%s' "\${last#*=}" > "$item" ;;
  "read "*) [[ -f "$item" ]] && cat "$item" ;;
  *) exit 0 ;;
esac
`;
const GH_STUB = `#!/usr/bin/env bash
printf 'gh %s\\n' "$*" >> "$STUB/calls"
case "$*" in
  *contents/*) printf 'SAMPLE_API_KEY\\trepo\\tsecret\\tSAMPLE_API_KEY\\top://apps/sample/api-key\\n' ;;
  *actions/secrets/*)
    [[ -n "\${STUB_GH_ERROR:-}" ]] && { echo "gh: Server Error (HTTP 500)" >&2; exit 1; }
    [[ -f "$STUB/github" ]] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; } ;;
  "secret set"*)
    [[ -n "\${STUB_SYNC_ERROR:-}" ]] && { cat >/dev/null; echo "HTTP 403" >&2; exit 1; }
    cat > "$STUB/github" ;;
esac
`;

let stub, server, reports, taken, replace;

beforeEach(async () => {
  stub = fs.mkdtempSync(path.join(os.tmpdir(), "secret-provision-test-"));
  fs.mkdirSync(path.join(stub, "bin"));
  for (const [name, body] of [["op", OP_STUB], ["gh", GH_STUB]]) {
    fs.writeFileSync(path.join(stub, "bin", name), body, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(stub, "writer.env"), "OP_SERVICE_ACCOUNT_TOKEN=dummy\n");
  reports = [];
  taken = false;
  replace = false;
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const ok = req.headers.authorization === "Bearer dummy-dispatch";
      if (req.url.endsWith("/report")) {
        reports.push(JSON.parse(body));
        res.writeHead(ok ? 200 : 401).end("{}");
      } else if (ok && !taken) {
        taken = true;
        res.writeHead(200).end(
          JSON.stringify({ repository: "guchi-apps/sample", key: "SAMPLE_API_KEY", commitSha: "a".repeat(40), replace, value: VALUE }),
        );
      } else res.writeHead(409).end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(stub, { recursive: true, force: true });
});

function run(env = {}) {
  return new Promise((resolve) => {
    const child = spawn("bash", [path.join(root, "scripts/run-secret-provision.sh"), JOB, "subpc"], {
      env: {
        ...process.env,
        PATH: `${path.join(stub, "bin")}:${process.env.PATH}`,
        STUB: stub,
        OP_WRITER_ENV: path.join(stub, "writer.env"),
        APP_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        DISPATCH_SECRET: "dummy-dispatch",
        // このホストの設定ファイル（鍵はファイルが優先される）を読ませない
        ISSUE_DECK_DISPATCH_ENV: path.join(stub, "no-dispatch.env"),
        ...env,
      },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => {
      // どの結末でも、値は出力・報告・記録した引数に出ない
      const calls = fs.existsSync(path.join(stub, "calls")) ? fs.readFileSync(path.join(stub, "calls"), "utf8") : "";
      expect(output + JSON.stringify(reports) + calls).not.toContain("dummy $value");
      resolve({ code, calls, last: reports.at(-1) });
    });
  });
}
const read = (name) => (fs.existsSync(path.join(stub, name)) ? fs.readFileSync(path.join(stub, name), "utf8") : null);
const seed = (name, value) => fs.writeFileSync(path.join(stub, name), value);

it("1PasswordとGitHubへ登録し、デプロイは起こさない", async () => {
  const { code, calls, last } = await run();
  expect(code).toBe(0);
  expect(last).toEqual({ jobId: JOB, host: "subpc", status: "succeeded" });
  expect(read("item")).toBe(VALUE);
  expect(read("github")).toBe(VALUE);
  expect(calls).not.toContain("workflow run");
  expect(calls).toContain(`ref=${"a".repeat(40)}`);
});

it("別の値があれば何も変えずに止まり、置き換えを選んだときだけ上書きする", async () => {
  seed("item", "old");
  expect((await run()).last).toMatchObject({ status: "failed", secretFailure: "exists" });
  expect(read("item")).toBe("old");
  expect(read("github")).toBeNull();
  taken = false;
  replace = true;
  expect((await run()).last.status).toBe("succeeded");
  expect(read("item")).toBe(VALUE);
});

it("GitHubだけに値がある場合も止まる", async () => {
  seed("github", "old");
  expect((await run()).last).toMatchObject({ secretFailure: "exists" });
  expect(read("item")).toBeNull();
});

it("1Passwordの読み取りに失敗したら、置き換えでも書き込まない", async () => {
  seed("item", "old");
  replace = true;
  expect((await run({ STUB_OP_ERROR: "1" })).last).toMatchObject({ secretFailure: "read_failed" });
  expect(read("item")).toBe("old");
});

it("GitHubの有無を確かめられなければ書き込まない", async () => {
  expect((await run({ STUB_GH_ERROR: "1" })).last).toMatchObject({ secretFailure: "github_check_failed" });
  expect(read("item")).toBeNull();
});

it("書き込みの失敗を区別して報告する", async () => {
  expect((await run({ STUB_WRITE_ERROR: "1" })).last).toMatchObject({ secretFailure: "write_failed" });
});

it("同期で失敗しても、同じ値を入れ直せば置き換えなしで完了する", async () => {
  expect((await run({ STUB_SYNC_ERROR: "1" })).last).toMatchObject({ secretFailure: "sync_failed" });
  taken = false;
  const { last, calls } = await run();
  expect(last.status).toBe("succeeded");
  expect(read("github")).toBe(VALUE);
  expect(calls.match(/op item (create|edit)/g)).toHaveLength(1);
});

it("値を受け取れなければ、何もせず失敗を報告する", async () => {
  taken = true;
  const { last, calls } = await run();
  expect(last).toMatchObject({ secretFailure: "handover_failed" });
  expect(calls).toBe("");
});
