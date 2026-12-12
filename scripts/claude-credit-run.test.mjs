// scripts/claude-credit-run.sh（#5932）。偽の`claude`をPATHに置き、キーの渡し方と切替を確かめる。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "claude-credit-run.sh");

let dir;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "claude-credit-"));
  mkdirSync(path.join(dir, "bin"));
  const fake = path.join(dir, "bin", "claude");
  writeFileSync(
    fake,
    `#!/usr/bin/env bash
input="$(cat)"
printf '%s|%s|%s\\n' "\${ANTHROPIC_API_KEY:-sub}" "$input" "$*" >>"${dir}/calls"
# 途中まで進んだ転記を残す（#6277）
if [[ -n "\${FAKE_TRANSCRIPT:-}" && "$1" == "--session-id" ]]; then
  mkdir -p "${dir}/.claude/projects/-work"
  printf '%s\\n' "$FAKE_TRANSCRIPT" >"${dir}/.claude/projects/-work/$2.jsonl"
fi
if [[ -n "\${ANTHROPIC_API_KEY:-}" && -n "\${FAKE_COST:-}" ]]; then
  printf '{"total_cost_usd":%s,"result":"Credit balance is too low"}\\n' "$FAKE_COST"; exit 1
fi
if [[ -n "\${ANTHROPIC_API_KEY:-}" && -n "\${FAKE_ERROR:-}" ]]; then
  echo "$FAKE_ERROR"; [[ -z "\${FAKE_WARNING:-}" ]] || echo "$FAKE_WARNING" >&2; exit 1
fi
echo ok
`,
  );
  chmodSync(fake, 0o755);
  // 使いどころの問い合わせ（#6011）。`FAKE_POLICY`があればそれを返し、無ければ届かない扱い
  const curl = path.join(dir, "bin", "curl");
  writeFileSync(
    curl,
    `#!/usr/bin/env bash
header="$(cat)"
printf '%s|%s\n' "$header" "\${@: -1}" >>"${dir}/curl-calls"
[[ -n "\${FAKE_POLICY:-}" ]] || exit 7
printf '%s' "$FAKE_POLICY"
`,
  );
  chmodSync(curl, 0o755);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(env = {}, args = []) {
  return spawnSync("bash", [SCRIPT, "-p", ...args], {
    input: "prompt",
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      HOME: dir,
      ISSUE_DECK_CLAUDE_CREDIT_ENV: path.join(dir, "key.env"),
      ISSUE_DECK_CLAUDE_CREDIT_STATE_DIR: path.join(dir, "state"),
      ...env,
    },
  });
}

const calls = () => readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
const setKey = () => writeFileSync(path.join(dir, "key.env"), "CLAUDE_CREDIT_API_KEY=sk-test\n");

describe("claude-credit-run.sh", () => {
  it("キーが無ければそのままclaudeを呼ぶ", () => {
    expect(run().stdout).toBe("ok\n");
    expect(calls()).toEqual(["sub|prompt|-p"]);
    expect(existsSync(path.join(dir, "state"))).toBe(false);
  });

  it("キーがあればクレジットで実行し、セッションIDを残す", () => {
    setKey();
    expect(run().stdout).toBe("ok\n");
    const id = readFileSync(path.join(dir, "state", "sessions"), "utf8").trim();
    expect(calls()).toEqual([`sk-test|prompt|--session-id ${id} -p`]);
  });

  it("残高切れは同じ入力でサブスク枠へ戻し、次からしばらくクレジットを使わない", () => {
    setKey();
    const result = run({ FAKE_ERROR: "Credit balance is too low" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ok\n");
    expect(calls()[1]).toBe("sub|prompt|-p");
    run();
    expect(calls()[2]).toBe("sub|prompt|-p");
  });

  // `claude`は残高切れを標準出力へ、接続機能の警告を標準エラーへ出す。パイプで`grep -q`へ渡すと
  // `pipefail`でほぼ毎回見落とした（#6293）
  it("標準出力にエラー文、標準エラーに警告があっても残高切れを検知する", () => {
    setKey();
    const result = run({ FAKE_ERROR: "Credit balance is too low", FAKE_WARNING: "warning: connectors disabled" });
    expect(result.status).toBe(0);
    expect(calls()[1]).toBe("sub|prompt|-p");
  });

  it("再実行の条件が通らなければ、1回目の失敗を返す", () => {
    setKey();
    const result = run({ FAKE_ERROR: "Credit balance is too low", CLAUDE_CREDIT_BEFORE_RETRY: "false" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("Credit balance is too low\n");
    expect(calls()).toHaveLength(1);
  });

  it("やり直しの予算は1回目の費用を引き、費用をファイルへ残す", () => {
    setKey();
    const spent = path.join(dir, "spent");
    const result = run({ FAKE_COST: "1.5", CLAUDE_CREDIT_SPENT_FILE: spent }, ["--max-budget-usd", "10"]);
    expect(result.status).toBe(0);
    expect(calls()[1]).toBe("sub|prompt|-p --max-budget-usd 8.5000");
    expect(readFileSync(spent, "utf8")).toBe("1.5\n");
  });

  it("予算を使い切っていたら実行し直さない", () => {
    setKey();
    const result = run({ FAKE_COST: "10" }, ["--max-budget-usd", "10"]);
    expect(result.status).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  it("クレジットが原因でない失敗は実行し直さない", () => {
    setKey();
    expect(run({ FAKE_ERROR: "boom" }).status).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  describe("途中まで進んだセッションの再開（#6277）", () => {
    const progressed = '{"type":"assistant","message":{"id":"msg_1"}}';
    const sessionLines = () => readFileSync(path.join(dir, "state", "sessions"), "utf8").trim().split("\n");

    it("残高切れでも転記に応答があれば、同じセッションをサブスク枠で続きから実行する", () => {
      setKey();
      const result = run({ FAKE_ERROR: "Credit balance is too low", FAKE_TRANSCRIPT: progressed });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("ok\n");
      const [id, switched] = sessionLines();
      expect(switched).toMatch(new RegExp(`^${id} [0-9]+$`));
      const [, resumed] = calls();
      expect(resumed).toMatch(new RegExp(`^sub\\|APIクレジットの残高が尽きたため.*\\|--resume ${id} -p$`));
    });

    it("再開の条件が通らなければ、最初からやり直さず1回目の失敗を返す", () => {
      setKey();
      const result = run({
        FAKE_ERROR: "Credit balance is too low",
        FAKE_TRANSCRIPT: progressed,
        CLAUDE_CREDIT_BEFORE_RESUME: "false",
      });
      expect(result.status).toBe(1);
      expect(calls()).toHaveLength(1);
    });

    it("再開では作業ツリーを戻すCLAUDE_CREDIT_BEFORE_RETRYを呼ばない", () => {
      setKey();
      const result = run({
        FAKE_ERROR: "Credit balance is too low",
        FAKE_TRANSCRIPT: progressed,
        CLAUDE_CREDIT_BEFORE_RETRY: `touch ${path.join(dir, "restored")}`,
      });
      expect(result.status).toBe(0);
      expect(existsSync(path.join(dir, "restored"))).toBe(false);
    });

    it("応答が1つも無い転記なら従来どおり最初からやり直す", () => {
      setKey();
      run({ FAKE_ERROR: "Credit balance is too low", FAKE_TRANSCRIPT: '{"type":"user"}' });
      expect(calls()[1]).toBe("sub|prompt|-p");
      expect(sessionLines()).toHaveLength(1);
    });

    it("再開の予算は1回目の費用を引き、累計に含まれる費用はファイルへ残さない", () => {
      setKey();
      const spent = path.join(dir, "spent");
      const result = run(
        { FAKE_COST: "1.5", FAKE_TRANSCRIPT: progressed, CLAUDE_CREDIT_SPENT_FILE: spent },
        ["--max-budget-usd", "10"],
      );
      expect(result.status).toBe(0);
      expect(calls()[1]).toMatch(/--resume \S+ -p --max-budget-usd 8\.5000$/);
      expect(existsSync(spent)).toBe(false);
    });

    it("APIエラーの行しか無い転記は、進捗が無いので最初からやり直す", () => {
      setKey();
      run({
        FAKE_ERROR: "Credit balance is too low",
        FAKE_TRANSCRIPT: '{"type":"assistant","isApiErrorMessage":true,"message":{"model":"<synthetic>"}}',
      });
      expect(calls()[1]).toBe("sub|prompt|-p");
    });
  });

  describe("使いどころ（#6011）", () => {
    const server = { APP_BASE_URL: "https://deck.example/", DISPATCH_SECRET: "s3cret" };
    const policy = (use, mode) => JSON.stringify({ use, mode, reason: "理由" });

    it("issue-deckがuse: falseを返せばキーを渡さず実行し、モードを残す", () => {
      setKey();
      const result = run({ ...server, FAKE_POLICY: policy(false, "auto") });
      expect(result.stdout).toBe("ok\n");
      expect(calls()).toEqual(["sub|prompt|-p"]);
      expect(result.stderr).toContain("理由");
      expect(readFileSync(path.join(dir, "state", "mode"), "utf8")).toBe("auto\n");
      // 鍵は引数ではなく標準入力のヘッダで渡す
      expect(readFileSync(path.join(dir, "curl-calls"), "utf8")).toBe(
        "Authorization: Bearer s3cret|https://deck.example/api/dispatch/api-credit\n",
      );
    });

    it("use: trueならクレジットで実行する", () => {
      setKey();
      run({ ...server, FAKE_POLICY: policy(true, "always") });
      expect(calls()[0]).toMatch(/^sk-test\|/);
    });

    it("dispatch.envから宛先と鍵を読む", () => {
      setKey();
      const envFile = path.join(dir, "dispatch.env");
      writeFileSync(envFile, "APP_BASE_URL=https://deck.example\nDISPATCH_SECRET=s3cret\n");
      run({ ISSUE_DECK_DISPATCH_ENV: envFile, FAKE_POLICY: policy(false, "never") });
      expect(calls()).toEqual(["sub|prompt|-p"]);
    });

    it("届かないときは最後に聞いたモードに従う", () => {
      setKey();
      run({ ...server, FAKE_POLICY: policy(false, "never") });
      run(server);
      expect(calls()[1]).toBe("sub|prompt|-p");

      run({ ...server, FAKE_POLICY: policy(true, "auto") });
      run(server);
      expect(calls()[3]).toMatch(/^sk-test\|/);
    });

    it("記録が無く届かないときは従来どおりクレジットで実行する", () => {
      setKey();
      run(server);
      expect(calls()[0]).toMatch(/^sk-test\|/);
    });
  });
});
