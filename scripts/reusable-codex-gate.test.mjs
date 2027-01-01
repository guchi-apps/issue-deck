// `.github/workflows/reusable-claude-review-develop.yml`のCodexレビューまわり（#3990）を、
// GitHub CLIとcurlをスタブに差し替えて実行する。
//
// - 「CodexレビューをサブPCへ依頼する」: 依頼を積んで終わる（結果を待たない）。積めなければ即失敗
// - 「Codexレビューの状態を取得する」: DispatchJobの状態をその場で読み、結果待ち・古いHEAD・
//   失敗・判定ありのどれかを`result`として返す
// - 「マージ保留の判定を反映する」: 結果待ち・古いHEADでは何も反映せず保留し、失敗では
//   自動マージせず人へ渡す（`01.check-blocked`）
//
// **ここが壊れても赤くならない**（判定が保留側・人へ渡す側に倒れるか、最悪は自動マージが通る）ため、
// 分岐ごとに実行して確かめる。

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowYaml = readFileSync(
  path.join(repoRoot, ".github/workflows/reusable-claude-review-develop.yml"),
  "utf8",
);

function extractRunScript(stepName) {
  const lines = workflowYaml.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  if (start < 0) throw new Error(`ステップが見つかりません: ${stepName}`);
  const runIndex = lines.findIndex((line, index) => index > start && line.trim() === "run: |");
  const body = [];
  const indent = lines[runIndex].search(/\S/) + 2;
  for (const line of lines.slice(runIndex + 1)) {
    if (line.trim() !== "" && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return `${workflowEnvExports()}\n${body.join("\n")}`;
}

/** ブロック形式の`env:`値（MARK_WRITERS_SH・REVIEW_HOLD_SH）を取り出す（#6607・#6630） */
function envScript(yaml, key) {
  const match = yaml.match(new RegExp(`^  ${key}: \\|\\n((?:    .*\\n|\\n)+)`, "m"));
  if (!match) throw new Error(`${key}が見つかりません`);
  return match[1].replace(/^    /gm, "").trimEnd();
}

/** ワークフロー直下の`env:`（CODEX_TRUSTED_COMMENTS_JQなど）を、ステップのシェルへ引き継ぐ（#5004） */
function workflowEnvExports() {
  const match = workflowYaml.match(/^env:\n((?:[ ]+.*\n|\n)+)/m);
  if (!match) return "";
  return match[1]
    .split("\n")
    .map((line) => line.match(/^\s+([A-Z_]+): '(.*)'\s*$/))
    .filter(Boolean)
    .map(([, key, value]) => `export ${key}='${value}'`)
    .concat(
      ["MARK_WRITERS_SH", "REVIEW_HOLD_SH"].map(
        (key) => `export ${key}='${envScript(workflowYaml, key).replaceAll("'", `'\\''`)}'`,
      ),
    )
    .join("\n");
}

const HEAD = "a".repeat(40);

// \`gh api --paginate .../comments --jq <式>\`は、STUB_COMMENTS_JSON（コメントの配列）へ式を当てて返す。
// 投稿者で絞る式（author_association・user.type）がそのまま効くかを確かめるため（#4969）
const STUB_GH = `#!/usr/bin/env bash
set -u
all="$*"
# 書き込み権限があるのは owner だけ
if [ "$1" = "api" ] && [[ "$2" == */permission ]]; then
  if [[ "$2" == */collaborators/owner/permission ]]; then echo admin; else echo read; fi
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "--paginate" ]; then
  case "$3" in
    */comments)
      expr="."
      while [ $# -gt 0 ]; do [ "$1" = "--jq" ] && expr="$2"; shift; done
      printf '%s' "\${STUB_COMMENTS_JSON:-[]}" | jq -r "$expr"
      exit 0 ;;
  esac
fi
case "$1 $2" in
  "api repos/guchi-apps/issue-deck/pulls/3990") printf '%s' "\${STUB_CURRENT_HEAD:-}"; exit 0 ;;
  "api repos/guchi-apps/issue-deck/actions/runs/"*) printf '%s' "\${STUB_RUN_STARTED_AT:-2026-01-01T00:00:00Z}"; exit 0 ;;
  "pr view") printf '%s' "\${STUB_PR_COMMENTS:-}"; exit 0 ;;
  "issue view")
    case "$all" in
      *"--json comments"*) printf '%s' "\${STUB_ISSUE_COMMENTS:-}" ;;
      *"--json labels"*) printf '%s' "\${STUB_LABELS:-}" ;;
    esac
    exit 0 ;;
  "label list") printf '00.check-user\\n01.check-merge\\n01.check-blocked\\n'; exit 0 ;;
  "issue edit") echo "EDIT $all" >> "$STUB_LOG"; exit 0 ;;
  "issue comment") echo "COMMENT $all" >> "$STUB_LOG"; exit 0 ;;
esac
exit 0
`;

// -o <file>へ応答を書き、-wの出力（HTTPステータス）を標準出力へ返す。送った本文は記録する
const STUB_CURL = `#!/usr/bin/env bash
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2" ;;
    -d) printf '%s\\n' "$2" >> "$STUB_CURL_BODIES" ;;
  esac
  shift
done
[ -z "$out" ] || printf '%s' "\${STUB_API_RESPONSE:-}" > "$out"
printf '%s' "\${STUB_API_CODE:-200}"
`;

let workDir;

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "codex-gate-"));
  for (const [name, body] of [
    ["gh", STUB_GH],
    ["curl", STUB_CURL],
  ]) {
    writeFileSync(path.join(workDir, name), body);
    chmodSync(path.join(workDir, name), 0o755);
  }
});

afterEach(() => rmSync(workDir, { recursive: true, force: true }));

function baseEnv(extra) {
  const outputPath = path.join(workDir, "output");
  writeFileSync(outputPath, "");
  return {
    outputPath,
    env: {
      ...process.env,
      PATH: `${workDir}:${process.env.PATH}`,
      GITHUB_OUTPUT: outputPath,
      GH_TOKEN: "dummy",
      GH_REPO: "guchi-apps/issue-deck",
      PR_NUMBER: "3990",
      RUN_ID: "123456",
      HEAD_SHA: HEAD,
      STUB_LOG: path.join(workDir, "gh.log"),
      STUB_CURL_BODIES: path.join(workDir, "curl-bodies"),
      ...extra,
    },
  };
}

function parseOutputs(text) {
  return Object.fromEntries(
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

function status(extra = {}) {
  const { env, outputPath } = baseEnv({
    CODEX_JOB_RESULT: "success",
    APP_BASE_URL: "https://deck.example.com",
    PROGRESS_REPORT_SECRET: "s",
    STUB_CURRENT_HEAD: HEAD,
    ...extra,
  });
  execFileSync("bash", ["-e", "-c", extractRunScript("Codexレビューの状態を取得する")], { env, encoding: "utf8" });
  return parseOutputs(readFileSync(outputPath, "utf8"));
}

/** PRコメントの配列（GitHub REST APIの形）。既定はサブPCがユーザー本人のトークンで投稿したもの */
function prComments(...items) {
  return {
    STUB_COMMENTS_JSON: JSON.stringify(
      items.map((item) => ({ user: { type: "User", login: "owner" }, created_at: "2026-06-01T00:00:00Z", ...(typeof item === "string" ? { body: item } : item) })),
    ),
  };
}

function api(state) {
  return { STUB_API_RESPONSE: JSON.stringify(state) };
}

describe("Codexレビューの状態を取得する", () => {
  it("Codexレビューを要求していないrunは skipped", () => {
    expect(status({ CODEX_JOB_RESULT: "skipped" }).result).toBe("skipped");
  });

  it("キュー待ち・実行中は pending（結果を待たずに判定を保留できる）", () => {
    const out = status(api({ state: "pending", message: "DeskMiniの受け取り待ちです。" }));
    expect(out.result).toBe("pending");
    expect(out.reason).toContain("受け取り待ち");
  });

  it("完了していれば success と判定を返す", () => {
    const out = status(api({ state: "done", verdict: "changes-requested" }));
    expect(out).toMatchObject({ result: "success", verdict: "changes-requested" });
  });

  it("失敗・時間切れは failed と理由を返す（自動マージしない側）", () => {
    const out = status(api({ state: "failed", reason: "DeskMiniからの応答が途絶えたためタイムアウトしました。" }));
    expect(out.result).toBe("failed");
    expect(out.reason).toContain("タイムアウト");
  });

  it("PRのHEADが進んでいれば、古い結果として stale にする", () => {
    expect(status({ ...api({ state: "done", verdict: "lgtm" }), STUB_CURRENT_HEAD: "b".repeat(40) }).result).toBe("stale");
  });

  it("取り消された（古いHEADの）ジョブは stale", () => {
    expect(status(api({ state: "stale" })).result).toBe("stale");
  });

  it("IssueDeckへ届かなければ failed（結果待ちのまま放置しない）", () => {
    const out = status({ STUB_API_CODE: "503" });
    expect(out.result).toBe("failed");
    expect(out.reason).toContain("HTTP 503");
  });

  it("ジョブが無くても、移行前の実装が残した判定印があればそれを使う（二重に実行しない）", () => {
    const out = status({
      ...api({ state: "missing" }),
      ...prComments(`<!-- issue-deck-codex-review-verdict:lgtm sha=${HEAD} -->`),
    });
    expect(out).toMatchObject({ result: "success", verdict: "lgtm", source: "marker" });
  });

  it("書き込み権限の無い投稿者の判定印は使わない（偽のLGTMで通さない。#4969）", () => {
    for (const author_association of ["NONE", "CONTRIBUTOR", "MEMBER"]) {
      const out = status({
        ...api({ state: "missing" }),
        ...prComments({ body: `<!-- issue-deck-codex-review-verdict:lgtm sha=${HEAD} -->`, author_association, user: { type: "User", login: "stranger" } }),
      });
      expect(out.result).toBe("failed");
    }
  });

  it("DispatchJobの完了結果は source=job として返す", () => {
    expect(status(api({ state: "done", verdict: "lgtm" }))).toMatchObject({ verdict: "lgtm", source: "job" });
  });

  it("ジョブも判定印も無ければ failed", () => {
    expect(status(api({ state: "missing" })).result).toBe("failed");
  });

  it("状態を問い合わせるだけで、レビューを積み直さない", () => {
    status(api({ state: "pending" }));
    const sent = JSON.parse(readFileSync(path.join(workDir, "curl-bodies"), "utf8").trim());
    expect(sent.action).toBe("status");
  });
});

describe("CodexレビューをDeskMiniへ依頼する", () => {
  function request(extra = {}) {
    const { env, outputPath } = baseEnv({
      BASE_SHA: "c".repeat(40),
      RUN_ID: "123456",
      APP_BASE_URL: "https://deck.example.com",
      PROGRESS_REPORT_SECRET: "s",
      ...api({ state: "pending", message: "DeskMiniの受け取り待ちです。" }),
      ...extra,
    });
    let exitCode = 0;
    try {
      execFileSync("bash", ["-e", "-c", extractRunScript("CodexレビューをDeskMiniへ依頼する（結果は待たない）")], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      exitCode = error.status;
    }
    return { exitCode, outputs: parseOutputs(readFileSync(outputPath, "utf8")) };
  }

  it("依頼を積んだら、結果を待たずに成功で終わる", () => {
    const { exitCode } = request();
    expect(exitCode).toBe(0);
    const sent = JSON.parse(readFileSync(path.join(workDir, "curl-bodies"), "utf8").trim());
    expect(sent).toMatchObject({ action: "request", pullRequest: 3990, headSha: HEAD, agent: "codex", runId: "123456" });
  });

  it("実行できるDeskMiniが無ければ、その場で理由つきで失敗する（30分待たない）", () => {
    const { exitCode, outputs } = request({
      STUB_API_CODE: "409",
      ...api({ message: "PRレビューを実行できるDeskMiniがありません" }),
    });
    expect(exitCode).toBe(1);
    expect(outputs.reason).toContain("DeskMiniがありません");
  });

  it("移行前の実装が判定済みなら、依頼しない", () => {
    const { exitCode } = request(prComments(`<!-- issue-deck-codex-review-verdict:lgtm sha=${HEAD} -->`));
    expect(exitCode).toBe(0);
    expect(existsSync(path.join(workDir, "curl-bodies"))).toBe(false);
  });

  it("外部ユーザーが書いた判定印では依頼を省かない（#4969）", () => {
    const { exitCode } = request(
      prComments({ body: `<!-- issue-deck-codex-review-verdict:lgtm sha=${HEAD} -->`, user: { type: "User", login: "stranger" } }),
    );
    expect(exitCode).toBe(0);
    const sent = JSON.parse(readFileSync(path.join(workDir, "curl-bodies"), "utf8").trim());
    expect(sent.action).toBe("request");
  });

  it("結果を待つループを持たない", () => {
    const script = extractRunScript("CodexレビューをDeskMiniへ依頼する（結果は待たない）");
    expect(script).not.toMatch(/sleep|seq 1/);
  });
});

describe("マージ保留の判定を反映する（Codexの結果）", () => {
  function hold(codexResult, extra = {}) {
    const { env, outputPath } = baseEnv({
      ISSUE_NUMBER: "3990",
      RISKY: "false",
      REASONS: "",
      ALREADY_CHECK_USER: "false",
      REVIEW_RESULT: "skipped",
      CODEX_REVIEW_RESULT: codexResult,
      REVIEW_AUTO_FIX: "true",
      ...extra,
    });
    execFileSync("bash", ["-e", "-c", extractRunScript("マージ保留の判定を反映する")], { env, encoding: "utf8" });
    const logPath = path.join(workDir, "gh.log");
    return {
      outputs: parseOutputs(readFileSync(outputPath, "utf8")),
      log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
    };
  }

  it("結果待ち・古いHEADでは何も反映せず、待機中の印だけを残す", () => {
    for (const result of ["pending", "stale"]) {
      const { outputs, log } = hold(result, { RISKY: "true", REASONS: "- x" });
      expect(outputs.waiting).toBe("true");
      expect(log).toBe("");
    }
  });

  it("失敗は自動マージせず、01.check-blockedで人へ渡す", () => {
    const { outputs, log } = hold("failed", { CODEX_FAILURE_REASON: "DeskMiniからの応答が途絶えたためタイムアウトしました。" });
    expect(outputs.waiting).toBeUndefined();
    expect(log).toContain("--add-label 00.check-user");
    expect(log).toContain("--add-label 01.check-blocked");
    expect(log).toContain("完了できなかった");
    expect(log).toContain("タイムアウト");
  });

  it("要修正の判定は01.check-mergeで人へ渡す", () => {
    const { log } = hold("success", { CODEX_VERDICT_INPUT: "changes-requested" });
    expect(log).toContain("--add-label 01.check-merge");
    expect(log).toContain("changes-requested");
  });

  it("問題なしなら何も付けない", () => {
    expect(hold("success", { CODEX_VERDICT_INPUT: "lgtm" }).log).toBe("");
  });
});

// Claudeを実行できなかったワークフロー変更PRに、代わりにCodexレビューを付ける（#4149）。
// 依頼できない・判定が得られないときは#4144と同じく01.check-mergeで人へ回す。
describe("ワークフロー変更PRの代替Codexレビュー（#4149）", () => {
  it("Claude担当でも、Claudeが走らなかったワークフロー変更PRなら依頼する条件になっている", () => {
    const job = workflowYaml.split("\n  codex-review:\n")[1].split("\n    runs-on:")[0];
    expect(job).toContain("needs: [identify-issue, risk-check, review-provider, claude-review]");
    expect(job).toContain("!cancelled()");
    expect(job).toContain("needs.review-provider.outputs.provider == 'codex'");
    expect(job).toContain("inputs.workflow-change-policy == 'confirm'");
    expect(job).toContain("needs.risk-check.outputs.workflow-changed == 'true'");
    expect(job).toContain("needs.claude-review.outputs.executed != 'true'");
  });

  function request(extra = {}) {
    const { env, outputPath } = baseEnv({
      BASE_SHA: "c".repeat(40),
      RUN_ID: "123456",
      APP_BASE_URL: "https://deck.example.com",
      PROGRESS_REPORT_SECRET: "s",
      MODE: "workflow-change",
      ...extra,
    });
    let exitCode = 0;
    try {
      execFileSync("bash", ["-e", "-c", extractRunScript("CodexレビューをDeskMiniへ依頼する（結果は待たない）")], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      exitCode = error.status;
    }
    return { exitCode, outputs: parseOutputs(readFileSync(outputPath, "utf8")) };
  }

  it("依頼を積めたら requested=true", () => {
    const { exitCode, outputs } = request(api({ state: "pending" }));
    expect(exitCode).toBe(0);
    expect(outputs.requested).toBe("true");
  });

  it("DeskMiniへ届かなくても失敗させず、requested=false と理由を返す", () => {
    const { exitCode, outputs } = request({ STUB_API_CODE: "409", ...api({ message: "PRレビューを実行できるDeskMiniがありません" }) });
    expect(exitCode).toBe(0);
    expect(outputs.requested).toBe("false");
    expect(outputs.reason).toContain("DeskMiniがありません");
  });

  it("接続設定の無い配布先でも失敗させない", () => {
    const { exitCode, outputs } = request({ APP_BASE_URL: "" });
    expect(exitCode).toBe(0);
    expect(outputs.requested).toBe("false");
  });

  it("Codex担当（primary）の依頼失敗は従来どおり失敗させる", () => {
    const { exitCode } = request({ MODE: "primary", STUB_API_CODE: "409" });
    expect(exitCode).toBe(1);
  });

  it("依頼できなかったrunの状態は、理由つきの skipped", () => {
    const out = status({ CODEX_REQUESTED: "false", CODEX_REQUEST_REASON: "接続できません" });
    expect(out).toMatchObject({ result: "skipped", reason: "接続できません" });
    expect(existsSync(path.join(workDir, "curl-bodies"))).toBe(false);
  });

  function hold(codexResult, extra = {}) {
    const { env, outputPath } = baseEnv({
      ISSUE_NUMBER: "4149",
      RISKY: "false",
      REASONS: "",
      ALREADY_CHECK_USER: "false",
      REVIEW_RESULT: "success",
      REVIEW_EXECUTED: "false",
      WORKFLOW_CHANGED: "true",
      WORKFLOW_CHANGE_POLICY: "confirm",
      CODEX_REVIEW_RESULT: codexResult,
      REVIEW_AUTO_FIX: "true",
      ...extra,
    });
    execFileSync("bash", ["-e", "-c", extractRunScript("マージ保留の判定を反映する")], { env, encoding: "utf8" });
    const logPath = path.join(workDir, "gh.log");
    return {
      outputs: parseOutputs(readFileSync(outputPath, "utf8")),
      log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
    };
  }

  it("CodexがLGTMなら止めない", () => {
    expect(hold("success", { CODEX_VERDICT_INPUT: "lgtm" }).log).toBe("");
  });

  it("Codexの判定待ちは保留する", () => {
    const { outputs, log } = hold("pending");
    expect(outputs.waiting).toBe("true");
    expect(log).toBe("");
  });

  it("Codexの要確認は人へ回す", () => {
    const { log } = hold("success", { CODEX_VERDICT_INPUT: "needs-check" });
    expect(log).toContain("--add-label 00.check-user");
    expect(log).toContain("needs-check");
  });

  it("Codexが完了できなかったときは01.check-blockedではなく01.check-mergeで、理由を添える", () => {
    const { log } = hold("failed", { CODEX_FAILURE_REASON: "タイムアウトしました" });
    expect(log).toContain("--add-label 01.check-merge");
    expect(log).not.toContain("--add-label 01.check-blocked");
    expect(log).toContain("ワークフローの変更");
    expect(log).toContain("タイムアウトしました");
  });

  it("依頼できなかったときも01.check-mergeで人へ回す", () => {
    const { log } = hold("skipped", { CODEX_FAILURE_REASON: "接続できません" });
    expect(log).toContain("--add-label 01.check-merge");
    expect(log).toContain("接続できません");
  });

  it("allow では依頼の有無にかかわらず止めない", () => {
    expect(hold("skipped", { WORKFLOW_CHANGE_POLICY: "allow" }).log).toBe("");
  });
});

// 対応Issueを持たないPRは、レビューの「問題なし」を自動マージの条件にしている（#4952）。
// CodexのLGTMはDispatchJobの完了結果だけを数え、PRコメントの判定印から補ったものでは通さない（#4969）
describe("対応Issueを持たないPRのCodex LGTM（#4969）", () => {
  function hold(extra = {}) {
    const { env, outputPath } = baseEnv({
      ISSUE_NUMBER: "",
      HEAD_REF: "feature/no-issue",
      RISKY: "false",
      REASONS: "",
      ALREADY_CHECK_USER: "false",
      REVIEW_RESULT: "skipped",
      CODEX_REVIEW_RESULT: "success",
      CODEX_VERDICT_INPUT: "lgtm",
      REVIEW_AUTO_FIX: "true",
      ...extra,
    });
    execFileSync("bash", ["-e", "-c", extractRunScript("マージ保留の判定を反映する")], { env, encoding: "utf8" });
    return parseOutputs(readFileSync(outputPath, "utf8"));
  }

  it("DispatchJobの完了結果のLGTMなら止めない", () => {
    expect(hold({ CODEX_VERDICT_SOURCE: "job" }).blocked).toBeUndefined();
  });

  it("PRコメントの判定印から補ったLGTMでは自動マージしない", () => {
    expect(hold({ CODEX_VERDICT_SOURCE: "marker" }).blocked).toBe("true");
  });

  it("出所の無い（判定印をPRコメントから補った）LGTMでも自動マージしない", () => {
    expect(hold({ CODEX_VERDICT_INPUT: "", CODEX_VERDICT_SOURCE: "", ...prComments({ body: `<!-- issue-deck-codex-review-verdict:lgtm sha=${HEAD} -->` }) }).blocked).toBe("true");
  });

  it("外部ユーザーの偽の判定印は、状態取得から保留判定まで通しても自動マージに届かない", () => {
    const out = status({
      ...api({ state: "missing" }),
      ...prComments({ body: `<!-- issue-deck-codex-review-verdict:lgtm sha=${HEAD} -->`, user: { type: "User", login: "stranger" } }),
    });
    expect(hold({ CODEX_REVIEW_RESULT: out.result, CODEX_VERDICT_INPUT: out.verdict, CODEX_VERDICT_SOURCE: out.source, CODEX_FAILURE_REASON: out.reason }).blocked).toBe("true");
  });

  it("対応Issueのあるrunでは、判定印由来のLGTMも従来どおり止めない", () => {
    expect(hold({ ISSUE_NUMBER: "3990", CODEX_VERDICT_SOURCE: "marker" }).blocked).toBeUndefined();
  });
});

describe("追加確認が必要なモデルのPRの自動マージ（#6782）", () => {
  function hold(verdict, extra = {}, runId = "123456") {
    const { env, outputPath } = baseEnv({
      ISSUE_NUMBER: "3990",
      RISKY: "false",
      REASONS: "",
      ALREADY_CHECK_USER: "false",
      REVIEW_RESULT: "success",
      REVIEW_EXECUTED: "true",
      CODEX_REVIEW_RESULT: "skipped",
      REVIEW_AUTO_FIX: "true",
      AUTHOR_TRUST: "untrusted",
      ...(verdict
        ? prComments({
            user: { type: "Bot", login: "github-actions[bot]" },
            body: `<!-- issue-deck-review-verdict:${verdict} sha=${HEAD} -->\n<!-- issue-deck-review-run id=${runId} -->`,
          })
        : {}),
      ...extra,
    });
    execFileSync("bash", ["-e", "-c", extractRunScript("マージ保留の判定を反映する")], { env, encoding: "utf8" });
    return parseOutputs(readFileSync(outputPath, "utf8"));
  }

  it("Claudeの「問題なし」があれば止めない", () => {
    expect(hold("lgtm").blocked).toBeUndefined();
  });

  it.each([
    ["claude[bot]", undefined],
    ["other-app[bot]", "true"],
  ])("%sの投稿した判定の扱い（Claude本体はclaude[bot]で投稿する）", (login, blocked) => {
    const out = hold(
      null,
      prComments({
        user: { type: "Bot", login },
        body: `<!-- issue-deck-review-verdict:lgtm sha=${HEAD} -->\n<!-- issue-deck-review-run id=123456 -->`,
      }),
    );
    expect(out.blocked).toBe(blocked);
  });

  it("今回の実行より前に投稿されたBotの「問題なし」は数えない", () => {
    const out = hold("lgtm", { STUB_RUN_STARTED_AT: "2026-07-01T00:00:00Z" });
    expect(out.blocked).toBe("true");
  });

  it("同じHEADで重なった別の実行が投稿した「問題なし」は数えない", () => {
    const out = hold("lgtm", {}, "999999");
    expect(out.blocked).toBe("true");
  });

  it("「問題なし」以外・判定なし・レビュー未実行は止め、自動修正へも渡さない", () => {
    for (const out of [
      hold("changes-requested"),
      hold("needs-check"),
      hold(null),
      hold("lgtm", { REVIEW_EXECUTED: "false" }),
    ]) {
      expect(out.blocked).toBe("true");
      expect(out.handoff).toBeUndefined();
    }
  });

  it("利用者の名義で書いた「問題なし」は数えない", () => {
    const out = hold(null, prComments(`<!-- issue-deck-review-verdict:lgtm sha=${HEAD} -->`));
    expect(out.blocked).toBe("true");
  });
});

describe("追加確認が必要なPRは、必須チェックを読み取りで確かめてから直接マージする（#6782）", () => {
  function merge(ruleChecks, classicChecks) {
    const { env } = baseEnv({
      ISSUE_NUMBER: "",
      HEAD_REF: "feature/x",
      BASE_REF: "develop",
      AUTHOR_TRUST: "untrusted",
      RULE_CHECKS_STUB: String(ruleChecks),
      CLASSIC_CHECKS_STUB: String(classicChecks),
    });
    const stub = `gh() {
      echo "$*" >> "$GH_CALLS"
      case "$*" in
        *rules/branches*) echo "$RULE_CHECKS_STUB" ;;
        *"/branches/"*) echo "$CLASSIC_CHECKS_STUB" ;;
        *actions/runs*) echo success ;;
      esac
    }
    `;
    const calls = path.join(workDir, "merge-calls.log");
    rmSync(calls, { force: true });
    let failed = false;
    try {
      execFileSync("bash", ["-e", "-c", stub + extractRunScript("自動マージ可否を判定して実行する")], {
        env: { ...env, GH_CALLS: calls },
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch {
      failed = true;
    }
    return { failed, log: readFileSync(calls, "utf8") };
  }

  it("必須チェックが無ければ、予約もマージもせず失敗にする", () => {
    const { failed, log } = merge(0, 0);
    expect(failed).toBe(true);
    expect(log).not.toMatch(/pr merge .*(--auto |--merge)/);
  });

  it.each([
    [1, 0],
    [0, 1],
  ])("ルールセット%i件・従来の保護%i件なら、予約せず今のHEADを直接マージする", (rules, classic) => {
    const { failed, log } = merge(rules, classic);
    expect(failed).toBe(false);
    expect(log).toContain("--merge --match-head-commit");
    expect(log).not.toMatch(/--auto /);
  });
});
