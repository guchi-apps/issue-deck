// `scripts/run-release-review.sh`のバッチ分割・再開・実績の報告を、一時のgitリポジトリと偽の`claude`で確かめる（#4615）。
//
// 確かめるのは「入力へ載せた数を確認実績にしない」「容量を超えた差分を黙って除外しない」「中断から続きで再開する」
// の3点。AIの判断そのものは偽物なので、レビューの質ではなく、ランナーが実績を正しく組み立てるかだけを固定する。

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHECK_IDS = ["pr_interaction", "auth_boundary", "host_compat", "config_migration", "state_consistency", "ui_truthfulness"];

let dir;
let base;
let head;

const git = (...args) => execFileSync("git", args, { cwd: path.join(dir, "repo"), encoding: "utf8" }).trim();

const FAKE_CLAUDE = `#!/usr/bin/env bash
p="$(cat)"
[[ -n "\${ARGS_LOG:-}" ]] && echo "$*" >>"$ARGS_LOG"
# ROLE_ARGS_LOG: 呼び出しの種類（batch・sup・int）と引数を記録する（#5957）
role_args() { [[ -n "\${ROLE_ARGS_LOG:-}" ]] && echo "$1 $2" >>"$ROLE_ARGS_LOG"; return 0; }
# UNCONF: 全バッチを未確認にする／UNCONF_FILE: そのファイルを含むバッチ（と全ファイルを並べる相互作用の確認）だけを未確認にする。
# 根拠はUNCONF_TEXT（既定は証跡待ち）。NA_FILE: そのファイルを含むバッチは非該当と報告する（#4768）
checks() {
  local s="\${UNCONF:+unconfirmed}"
  [[ -n "\${UNCONF_FILE:-}" && "$2" == *"\${UNCONF_FILE}"* ]] && s=unconfirmed
  [[ -z "$s" && -n "\${NA_FILE:-}" && "$2" == *"\${NA_FILE}"* ]] && s=not_applicable
  jq -nc --arg e "$1" --arg s "$s" --arg u "\${UNCONF_TEXT:-統合検証の結果待ち}" '[${JSON.stringify(CHECK_IDS)}[] | {id: ., status: (if $s == "" then "confirmed" else $s end), evidence: (if $s == "unconfirmed" then $u else $e end)}]'
}
if grep -q "バッチをまたぐ相互作用の確認" <<<"$p"; then
  [[ -n "\${FAIL_INT:-}" ]] && exit 3
  [[ -n "\${INT_LOG:-}" ]] && echo call >>"$INT_LOG"
  role_args int "$*"
  [[ -n "\${INT_PROMPT:-}" ]] && printf '%s' "$p" >"$INT_PROMPT"
  c="$(checks 統合で確認 "$p")"
  # INT_OMIT: 相互作用の確認が確認項目を報告しない／INT_CONFIRM: バッチの結果にかかわらず確認済みと報告する
  [[ -n "\${INT_OMIT:-}" ]] && c='[]'
  [[ -n "\${INT_CONFIRM:-}" ]] && c="$(UNCONF= UNCONF_FILE= checks 統合で確認)"
  echo '\`\`\`json'
  # INT_SCOPE: 相互作用の確認が報告する未確認範囲（#4799）
  # INT_CROSS: 相互作用の確認が報告する他リポジトリの未確認（#5378。JSONの配列）
  jq -nc --argjson c "$c" --arg u "\${INT_SCOPE:-}" --argjson cr "\${INT_CROSS:-null}" '{state: "passed", summary: "統合", checklistVersion: 1, checks: $c, fileReviews: []} + (if $u == "" then {} else {unverifiedScope: $u} end) + (if $cr == null then {} else {crossRepoUnverified: $cr} end)'
  echo '\`\`\`'
  exit 0
fi
# 実績の補完（#4768）。聞き直されたファイルを根拠つきで確認済みと報告する（SUP_FAILなら失敗）
if grep -q "ファイル別の確認実績の補完です" <<<"$p"; then
  [[ -n "\${SUP_LOG:-}" ]] && echo call >>"$SUP_LOG"
  role_args sup "$*"
  [[ -n "\${SUP_FAIL:-}" ]] && exit 3
  files="$(sed -n '/取りこぼした断片だけ）:/,/^$/p' <<<"$p" | grep -E '^- ' | sed -E 's/^- //')"
  # SUP_LIMIT: 1回の補完で先頭のN件しか報告しない（補完の繰り返しを確かめる。#5597）
  [[ -n "\${SUP_LIMIT:-}" ]] && files="$(head -n "$SUP_LIMIT" <<<"$files")"
  # SUP_EXTRA: 聞き直されていないファイルも確認済みと報告する／SUP_EMPTY_EV: 根拠を空で報告する
  # SUP_UNREADABLE_ROUNDS: 補完のN回目まで、聞き直されたファイルを取得不能と報告する（SUP_LOGの行数で数える。#5690）
  st=reviewed
  [[ -n "\${SUP_UNREADABLE_ROUNDS:-}" && "$(wc -l <"$SUP_LOG")" -le "$SUP_UNREADABLE_ROUNDS" ]] && st=unreadable
  echo '\`\`\`json'
  jq -nc --argjson f "$(printf '%s\\n' $files \${SUP_EXTRA:-} | jq -Rsc 'split("\\n") | map(select(. != ""))')" --arg ev "\${SUP_EMPTY_EV:+ }" --arg st "$st" \\
    '{state: "passed", summary: "補完", checklistVersion: 1, checks: [], fileReviews: ($f | map({file: ("/" + .), status: $st, evidence: (if $st == "unreadable" then "差分取得結果が途中で省略されました" elif $ev == "" then "補完で読んだ" else "" end)})), findings: []}'
  echo '\`\`\`'
  exit 0
fi
[[ -n "\${CALL_LOG:-}" ]] && echo call >>"$CALL_LOG"
role_args batch "$*"
batch="$(sed -nE 's/.*これはバッチ([0-9]+)\\/.*/\\1/p' <<<"$p" | head -n 1)"
# FAIL_BATCH: そのバッチだけ失敗する／TURN_LIMIT_BATCH: そのバッチだけターン数の上限で終わる（claudeと同じく標準出力へ書いて1で終わる）
[[ -n "\${FAIL_BATCH:-}" && "$batch" == "$FAIL_BATCH" ]] && exit 3
# TURN_LIMIT_ONCE: 初回の呼び出しだけ上限に達する（上限を上げたやり直しでは成功する）。QUOTED_TURNS: 本文に文字列を引用して別の理由で1で終わる
if [[ -n "\${QUOTED_TURNS:-}" && "$batch" == "$QUOTED_TURNS" ]]; then printf 'docsには "Error: Reached max turns (150)" と書かれている\\nその後の説明\\n'; exit 1; fi
if [[ -n "\${TURN_LIMIT_BATCH:-}" && "$batch" == "$TURN_LIMIT_BATCH" ]]; then
  if [[ -n "\${TURN_LIMIT_ONCE:-}" && "$*" == *"--max-turns 500"* ]]; then :; else echo "Error: Reached max turns (150)"; exit 1; fi
fi
# TIMEOUT_BATCH: そのバッチだけ時間切れ（124）で終わる。TIMEOUT_ONCE（印のファイル）: 初回だけ時間切れにし、やり直しでは成功する（#5709）
if [[ -n "\${TIMEOUT_BATCH:-}" && "$batch" == "$TIMEOUT_BATCH" ]]; then
  if [[ -n "\${TIMEOUT_ONCE:-}" && -e "$TIMEOUT_ONCE" ]]; then :; else [[ -n "\${TIMEOUT_ONCE:-}" ]] && : >"$TIMEOUT_ONCE"; echo "stalled" >&2; exit 124; fi
fi
# CONC_LOG: 起動と終了を記録し、同時に走った本数を数えられるようにする（SLOWの秒数だけ待つ）
[[ -n "\${CONC_LOG:-}" ]] && echo "start $batch" >>"$CONC_LOG"
[[ -n "\${SLOW:-}" ]] && sleep "$SLOW"
[[ -n "\${CONC_LOG:-}" ]] && echo "end $batch" >>"$CONC_LOG"
# FAKE_FINDINGS（JSONの配列の配列）が与えられたら、バッチ番号の順にバッチごとの指摘として返す（並列でも決まる）
findings='[]'
if [[ -n "\${FAKE_FINDINGS:-}" ]]; then
  findings="$(jq -c --argjson n "$batch" '.[($n - 1) % length]' <<<"$FAKE_FINDINGS")"
fi
# LIGHT_FINDINGS（JSONの配列）: 軽量バッチ（#5958）だけがこの指摘を返す。LIGHT_PROMPT: 軽量バッチのプロンプトを保存する
if grep -q "このバッチは「軽量バッチ」です" <<<"$p"; then
  [[ -n "\${LIGHT_FINDINGS:-}" ]] && findings="$LIGHT_FINDINGS"
  [[ -n "\${LIGHT_PROMPT:-}" ]] && printf '%s' "$p" >>"$LIGHT_PROMPT"
fi
files="$(sed -n '/次のファイルの差分をこのバッチへ載せました/,/^$/p' <<<"$p" | grep -E '^- ' | sed -E 's/^- //; s/（分割.*//')"
# OMIT_FILE: そのファイルの実績を報告しない／EMPTY_EV_FILE: 根拠を空で報告する／DOT_PATHS: パスを「./」付きで報告する
# UNREADABLE_FILE: そのファイルを取得不能と報告する（#5690）
echo '\`\`\`json'
jq -nc --argjson c "$(checks バッチで確認 "$files")" --argjson f "$(printf '%s\\n' $files | jq -Rsc 'split("\\n") | map(select(. != ""))')" \\
  --arg unr "\${UNREADABLE_FILE:-}" --arg omit "\${OMIT_FILE:-}" --arg omitre "\${OMIT_RE:-}" --arg empty "\${EMPTY_EV_FILE:-}" --arg dot "\${DOT_PATHS:-}" --argjson fd "$findings" \\
  --arg scope "\${BATCH_SCOPE:-}" --argjson cr "\${BATCH_CROSS:-[]}" \\
  '{state: "passed", summary: "batch", checklistVersion: 1, checks: $c, findings: $fd, crossRepoUnverified: $cr,
    fileReviews: ($f | map(select(. != $omit and ($omitre == "" or (test($omitre) | not))) | {file: ((if $dot == "" then "" else "./" end) + .), status: (if . == $unr then "unreadable" else "reviewed" end), evidence: (if . == $unr then "差分表示が途中で省略されました" elif . == $empty then "" else "読んだ" end)}))}
    + (if $scope == "" then {} else {unverifiedScope: $scope} end)'
echo '\`\`\`'
`;

function runReview(
  env = {},
  { agent = "claude", claudeModel = "opus", codexModel = "x", deepSeekModel = "", codexFallback = "" } = {},
) {
  const script = `
set -euo pipefail
source "${repoRoot}/scripts/run-release-review.sh"
local_repo_resolve_path() { echo "${dir}/repo"; }
agent_cli_codex_command() { echo "${dir}/bin/fake-codex"; }
review_report() { if [[ "$1" == running ]]; then echo "$2 $(release_progress_json)" >> "${dir}/running"; else echo "$1" > "${dir}/status"; echo "\${3:-}" > "${dir}/result.json"; fi; }
main o r 7 ${base} ${head} 1 ${agent} '${claudeModel}' '${codexModel}' '${deepSeekModel}' '${codexFallback}'
`;
  spawnSync("bash", ["-c", script], {
    env: {
      ...process.env,
      PATH: `${dir}/bin:${process.env.PATH}`,
      ISSUE_DECK_RELEASE_REVIEW_ROOT: path.join(dir, "work"),
      ISSUE_DECK_RELEASE_REVIEW_DIFF_BUDGET_BYTES: "20000",
      RELEASE_REVIEW_RETRY_DELAY: "0",
      ...env,
    },
    encoding: "utf8",
  });
  const status = readFileSync(path.join(dir, "status"), "utf8").trim();
  const result = JSON.parse(readFileSync(path.join(dir, "result.json"), "utf8") || "{}");
  return { status, result };
}

const batchDirs = () => readdirSync(path.join(dir, "work")).filter((n) => n.endsWith(".batches"));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "release-review-test-"));
  mkdirSync(path.join(dir, "repo"));
  mkdirSync(path.join(dir, "bin"));
  mkdirSync(path.join(dir, "work"));
  writeFileSync(path.join(dir, "bin", "claude"), FAKE_CLAUDE);
  chmodSync(path.join(dir, "bin", "claude"), 0o755);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(path.join(dir, "repo", "base.txt"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
  for (let i = 1; i <= 12; i += 1) {
    writeFileSync(path.join(dir, "repo", `file${i}.txt`), Array.from({ length: 200 }, (_, n) => `f${i} line ${n}`).join("\n") + "\n");
  }
  // 1バッチの上限（20000文字）を超える巨大ファイル
  writeFileSync(path.join(dir, "repo", "huge.txt"), Array.from({ length: 4000 }, (_, n) => `huge line number ${n}`).join("\n") + "\n");
  git("add", ".");
  git("commit", "-qm", "head");
  head = git("rev-parse", "HEAD");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// git・bash・Python・jqを複数回起動する結合テスト。並行検証中のホストでも
// プロセス起動の待ち時間を許容する。アサーションと本番の制限は変更しない（#4693）。
describe("run-release-review.sh（#4615）", { timeout: 30_000 }, () => {
  it("入力上限を超える差分は複数バッチと相互作用の確認へ分け、巨大ファイルも含めて全ファイルの実績を報告する", () => {
    const { status, result } = runReview();
    expect(status).toBe("succeeded");
    expect(result.totalFiles).toBe(13);
    expect(result.batches).toBeGreaterThan(2);
    expect(result.pendingBatches).toBe(0);
    expect(result.targetFiles).toHaveLength(13);
    expect(result.fileReviews.filter((r) => r.status === "reviewed")).toHaveLength(13);
    expect(result.fileReviews.find((r) => r.file === "huge.txt")).toBeTruthy();
    // 入力に載せた数は別に報告し、確認済みの件数は申告しない（サーバーが実績から数える）
    expect(result.inputFiles).toBe(13);
    expect(result).not.toHaveProperty("reviewedFiles");
    expect(result.checks.every((c) => c.status === "confirmed")).toBe(true);
    expect(result.checks[0].evidence).toContain("統合で確認");
    // 完走後も保存を残す（#4767）
    expect(batchDirs()).toHaveLength(1);
    expect(result.reusedBatches).toBe(0);
    expect(result.rerunBatches).toBe(result.batches);
    expect(result.integrationReused).toBe(false);
  });

  it("バッチ間の同じ指摘は、題の表記揺れ・行の違いに依らず1件にまとめ、止める指摘を残す（#4766）", () => {
    const fakeFindings = [
      [{ severity: "medium", title: "設定漏れ", file: "a.ts", line: 3, blocking: false }],
      [{ severity: "high", title: "設定 漏れ。", file: "a.ts", line: 9 }],
      [{ severity: "high", title: "設定漏れ", file: "b.ts", line: 3 }],
    ];
    const { result } = runReview({ FAKE_FINDINGS: JSON.stringify(fakeFindings) });
    expect(result.findings).toHaveLength(2);
    expect(result.findings.find((f) => f.file === "a.ts")).toMatchObject({ line: 9 });
    expect(result.findings.find((f) => f.file === "a.ts").blocking).not.toBe(false);
  });

  it("実行予算で残ったバッチは保存し、再実行が続きから確認する。残りがある間は項目を確認済みにしない", () => {
    const first = runReview({ ISSUE_DECK_RELEASE_REVIEW_MAX_BATCHES_PER_RUN: "2" });
    expect(first.status).toBe("succeeded");
    expect(first.result.pendingBatches).toBeGreaterThan(0);
    expect(first.result.fileReviews.length).toBeLessThan(13);
    expect(first.result.checks.every((c) => c.status === "unconfirmed")).toBe(true);
    expect(batchDirs()).toHaveLength(1);

    const second = runReview();
    expect(second.result.pendingBatches).toBe(0);
    expect(second.result.fileReviews.filter((r) => r.status === "reviewed")).toHaveLength(13);
    expect(second.result.reusedBatches).toBe(2);
    expect(batchDirs()).toHaveLength(1);
  });

  it("相互作用の確認が失敗したら失敗として報告し、バッチごとの結果は残して再実行で続きから確認する", () => {
    const failed = runReview({ FAIL_INT: "1" });
    expect(failed.status).toBe("failed");
    expect(batchDirs()).toHaveLength(1);
    const rerun = runReview();
    expect(rerun.status).toBe("succeeded");
    expect(rerun.result.pendingBatches).toBe(0);
  });

  it("クローンを変更する操作はクローン単位のロックで直列化され、同時に走らない（#5349）", () => {
    const script = `
      source "${path.join(process.cwd(), "scripts/lib/clone-lock.sh")}"
      out="${path.join(dir, "lock-order")}"; : > "$out"
      op() { echo "start $1" >>"$out"; sleep 0.5; echo "end $1" >>"$out"; }
      clone_lock_run "${path.join(dir, "repo")}" op a & clone_lock_run "${path.join(dir, "repo")}" op b & wait
    `;
    execFileSync("bash", ["-c", script]);
    const lines = readFileSync(path.join(dir, "lock-order"), "utf8").trim().split("\n");
    expect(lines[0].replace("start", "end")).toBe(lines[1]);
    expect(lines[2].replace("start", "end")).toBe(lines[3]);
  });

  describe("差分の取得（#5311）", () => {
    // 実のgitを包み、`diff --name-only`だけを失敗（GIT_DIFF_FAIL）または空の成功（GIT_DIFF_EMPTY）にする
    const wrapGit = () => {
      const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      writeFileSync(
        path.join(dir, "bin", "git"),
        `#!/usr/bin/env bash
# 1回目だけ失敗させる指定（*_ONCE）。印のファイルが無いときだけ失敗し、印を残す
once() { [[ -n "\${!1:-}" && ! -e "\${!1}.done" ]] && { : >"\${!1}.done"; return 0; }; return 1; }
if [[ " $* " == *" worktree add "* && -n "\${GIT_WORKTREE_ADD_FAIL:-}" ]]; then
  echo "fatal: simulated worktree add failure" >&2; exit 128
fi
if [[ " $* " == *" diff --name-only "* ]]; then
  if [[ -n "\${GIT_DIFF_FAIL_ONCE:-}" && ! -e "\$GIT_DIFF_FAIL_ONCE" ]]; then
    : > "\$GIT_DIFF_FAIL_ONCE"; echo "fatal: transient" >&2; exit 128
  fi
  [[ -n "\${GIT_DIFF_FAIL:-}" ]] && { echo "fatal: simulated diff failure" >&2; exit 128; }
  [[ -n "\${GIT_DIFF_EMPTY:-}" ]] && exit 0
fi
exec "${realGit}" "$@"
`,
      );
      chmodSync(path.join(dir, "bin", "git"), 0o755);
    };

    it("差分の取得に失敗したら、差分なしの合格にせず対象を取得できなかった失敗として報告する", () => {
      wrapGit();
      const { status, result } = runReview({ GIT_DIFF_FAIL: "1" });
      expect(status).toBe("failed");
      expect(result.diagnostic).toMatchObject({ cause: "target_missing", stage: "diff" });
      expect(result.diagnostic.excerpt).toContain("simulated diff failure");
      expect(result).not.toHaveProperty("totalFiles");
    });

    it("worktree作成に失敗したら、差分の失敗と区別して準備工程の失敗とし、stderrの抜粋を診断へ載せる（#5349）", () => {
      wrapGit();
      const { status, result } = runReview({ GIT_WORKTREE_ADD_FAIL: "1", GIT_RETRY_SLEEP_SECONDS: "0" });
      expect(status).toBe("failed");
      expect(result.diagnostic).toMatchObject({ cause: "target_missing", stage: "prepare" });
      expect(result.diagnostic.excerpt).toContain("simulated worktree add failure");
      expect(result).not.toHaveProperty("totalFiles");
    });

    it("差分取得が一過性で失敗しても、再試行で成功すれば続行する（#5349）", () => {
      wrapGit();
      const { status } = runReview({ GIT_DIFF_FAIL_ONCE: path.join(dir, "diff-once"), GIT_RETRY_SLEEP_SECONDS: "0" });
      expect(status).toBe("succeeded");
    });

    it("コミットがファイルを変更しているのに差分が0件なら、合格にせず失敗として報告する", () => {
      wrapGit();
      const { status, result } = runReview({ GIT_DIFF_EMPTY: "1" });
      expect(status).toBe("failed");
      expect(result.diagnostic).toMatchObject({ cause: "target_missing", stage: "diff" });
      expect(result).not.toHaveProperty("totalFiles");
    });

    it("差分の取得が1回だけ失敗しても、やり直して完走する（#5350）", () => {
      wrapGit();
      const { status } = runReview({ GIT_DIFF_FAIL_ONCE: path.join(dir, "once-diff") });
      expect(status).toBe("succeeded");
    });

    it("差分が1回だけ0件に見えても、やり直して完走する（#5350）", () => {
      wrapGit();
      const { status, result } = runReview({ GIT_DIFF_EMPTY_ONCE: path.join(dir, "once-empty") });
      expect(status).toBe("succeeded");
      expect(result.totalFiles).toBeGreaterThan(0);
    });

    it("作業ツリーの作成が1回だけ失敗しても、やり直して完走する（#5350）", () => {
      wrapGit();
      const { status } = runReview({ GIT_WT_FAIL_ONCE: path.join(dir, "once-wt") });
      expect(status).toBe("succeeded");
    });

    it("差分の取得が全回失敗したら、やり直した回数をexcerptへ残して失敗にする（#5350）", () => {
      wrapGit();
      const { status, result } = runReview({ GIT_DIFF_FAIL: "1" });
      expect(status).toBe("failed");
      expect(result.diagnostic.excerpt).toContain("[retry 1/3]");
      expect(result.diagnostic.excerpt).toContain("[retry 3/3]");
    });

    it("本当に差分が無いときだけ、従来どおり差分なしとして報告する", () => {
      head = base;
      const { status, result } = runReview();
      expect(status).toBe("succeeded");
      expect(result).toMatchObject({ state: "passed", totalFiles: 0 });
    });
  });

  it("候補のSHAが変わったら、旧SHAの保存済みの結果は使わない", () => {
    runReview({ ISSUE_DECK_RELEASE_REVIEW_MAX_BATCHES_PER_RUN: "2" });
    const oldDir = batchDirs()[0];
    writeFileSync(path.join(dir, "repo", "file1.txt"), "changed\n");
    git("commit", "-qam", "next");
    head = git("rev-parse", "HEAD");
    const next = runReview({ ISSUE_DECK_RELEASE_REVIEW_MAX_BATCHES_PER_RUN: "2" });
    expect(next.status).toBe("succeeded");
    expect(batchDirs()).toHaveLength(2);
    expect(existsSync(path.join(dir, "work", oldDir, "r1.json"))).toBe(true);
    expect(batchDirs().some((n) => n !== oldDir && n.includes(head.slice(0, 12)))).toBe(true);
  });

  it("証跡が更新されたら、証跡に依存する保存済みの結果だけ再評価し、同じ状態の証跡では再利用する（#4632）", () => {
    const evidenceRoot = path.join(dir, "evidence");
    mkdirSync(evidenceRoot);
    const writeEvidence = (state, finishedAt) =>
      writeFileSync(
        path.join(evidenceRoot, `o_r-7-${base.slice(0, 12)}-${head.slice(0, 12)}.json`),
        JSON.stringify({ repository: "o/r", prNumber: 7, baseSha: base, headSha: head, steps: [], outcome: { state }, ...(finishedAt ? { finishedAt } : {}) }),
      );
    const calls = path.join(dir, "calls");
    const env = { ISSUE_DECK_RELEASE_EVIDENCE_ROOT: evidenceRoot, CALL_LOG: calls };
    const countCalls = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).length : 0);

    // 統合検証の実行中に確認し、証跡に依存する「未確認」の結果が保存される（相互作用の確認の失敗で保存を残す）
    writeEvidence("running");
    const first = runReview({ ...env, UNCONF: "1", FAIL_INT: "1" });
    expect(first.status).toBe("failed");
    const batches = countCalls();
    expect(batches).toBeGreaterThan(2);

    // 証跡が同じ状態のままなら、保存済みの結果を使い回し、AIを呼ばない
    runReview({ ...env, FAIL_INT: "1" });
    expect(countCalls()).toBe(batches);

    // 証跡がpassedへ更新されたら、未確認のバッチを新しい証跡で再評価する
    writeEvidence("passed", "2026-10-13T10:51:00Z");
    const rerun = runReview(env);
    expect(rerun.status).toBe("succeeded");
    expect(countCalls()).toBeGreaterThanOrEqual(batches * 2);
    expect(rerun.result.checks.every((c) => c.status === "confirmed")).toBe(true);
  });

  it("運用（poller更新）の未確認は、ホストの事実が変わったら再利用せず、変わらなければ再利用する（#4799）", () => {
    const calls = path.join(dir, "calls");
    const env = {
      CALL_LOG: calls,
      ISSUE_DECK_RELEASE_EVIDENCE_ROOT: path.join(dir, "no-evidence"),
      UNCONF: "1",
      UNCONF_TEXT: "実機pollerの起動時コミットが候補headを含むか確認できない",
      FAIL_INT: "1",
    };
    const count = () => readFileSync(calls, "utf8").trim().split("\n").length;
    runReview({ ...env, POLLER_STARTED_COMMIT: "aaaaaaa" });
    const before = count();
    // ホストの事実が同じなら保存済みの結果を使い回す
    runReview({ ...env, POLLER_STARTED_COMMIT: "aaaaaaa" });
    expect(count()).toBe(before);
    // pollerの起動時コミットが変わったら、運用の未確認はもう一度AIで見直す
    runReview({ ...env, POLLER_STARTED_COMMIT: "bbbbbbb" });
    expect(count()).toBeGreaterThanOrEqual(before * 2);
  });

  it("証跡を取得できないときは、証跡に依存する保存済みの結果を再利用せず再評価する（#4632）", () => {
    const calls = path.join(dir, "calls");
    const env = { ISSUE_DECK_RELEASE_EVIDENCE_ROOT: path.join(dir, "no-evidence"), CALL_LOG: calls };
    runReview({ ...env, UNCONF: "1", FAIL_INT: "1" });
    const before = readFileSync(calls, "utf8").trim().split("\n").length;
    runReview({ ...env, FAIL_INT: "1" });
    expect(readFileSync(calls, "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(before * 2);
  });

  it("確認済みだけの保存済みの結果は、証跡が更新されても再利用する（#4632）", () => {
    const evidenceRoot = path.join(dir, "evidence");
    mkdirSync(evidenceRoot);
    const calls = path.join(dir, "calls");
    const env = { ISSUE_DECK_RELEASE_EVIDENCE_ROOT: evidenceRoot, CALL_LOG: calls };
    runReview({ ...env, FAIL_INT: "1" });
    const before = readFileSync(calls, "utf8").trim().split("\n").length;
    writeFileSync(
      path.join(evidenceRoot, `o_r-7-${base.slice(0, 12)}-${head.slice(0, 12)}.json`),
      JSON.stringify({ baseSha: base, headSha: head, steps: [], outcome: { state: "passed" }, finishedAt: "x" }),
    );
    runReview(env);
    expect(readFileSync(calls, "utf8").trim().split("\n").length).toBe(before);
  });
  describe("実績の取りこぼしの補完と項目の集計（#4768）", () => {
    const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length : 0);
    const reviewed = (result) => result.fileReviews.filter((r) => r.status === "reviewed").map((r) => r.file);

    it("「./」付きのパスで報告されても、差分のパスへ揃えて確認済みに数える（補完は呼ばない）", () => {
      const sup = path.join(dir, "sup");
      const { status, result } = runReview({ DOT_PATHS: "1", SUP_LOG: sup });
      expect(status).toBe("succeeded");
      expect(reviewed(result)).toHaveLength(13);
      expect(lines(sup)).toBe(0);
      expect(result.supplementedFiles).toBe(0);
    });

    it("報告の無いファイル・根拠が空のファイルだけを1回だけ聞き直し、補完で確認済みにする。同じ対象の再実行では聞き直さない", () => {
      const sup = path.join(dir, "sup");
      const env = { OMIT_FILE: "file3.txt", EMPTY_EV_FILE: "file4.txt", SUP_LOG: sup };
      const first = runReview(env);
      expect(first.status).toBe("succeeded");
      expect(lines(sup)).toBe(1);
      expect(reviewed(first.result)).toHaveLength(13);
      expect(first.result.fileReviews.find((r) => r.file === "file3.txt").evidence).toContain("補完で確認");
      expect(first.result.supplementedFiles).toBe(2);

      const rerun = runReview(env);
      expect(lines(sup)).toBe(1);
      expect(reviewed(rerun.result)).toHaveLength(13);
    });

    it("補完が失敗しても全体レビューは完走し、取りこぼしたファイルだけを未確認に残す", () => {
      const sup = path.join(dir, "sup");
      const { status, result } = runReview({ OMIT_FILE: "file3.txt", SUP_FAIL: "1", SUP_LOG: sup });
      expect(status).toBe("succeeded");
      expect(lines(sup)).toBe(1);
      expect(reviewed(result)).toHaveLength(12);
      expect(reviewed(result)).not.toContain("file3.txt");
    });

    it("補完が聞き直していないファイル・根拠の空な確認済みを返しても、確認済みに数えない（#4769）", () => {
      // file3.txtとfile4.txtが取りこぼし、補完は件数の上限で先頭の1ファイルだけを聞き直す。応答は聞いていないfile4.txtも確認済みと返す
      const extra = runReview({
        OMIT_FILE: "file3.txt",
        EMPTY_EV_FILE: "file4.txt",
        SUP_EXTRA: "file4.txt",
        ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_MAX_FILES: "1",
      });
      expect(reviewed(extra.result)).toContain("file3.txt");
      expect(reviewed(extra.result)).not.toContain("file4.txt");
      expect(extra.result.supplementedFiles).toBe(1);
      rmSync(path.join(dir, "work"), { recursive: true, force: true });
      mkdirSync(path.join(dir, "work"));
      const empty = runReview({ OMIT_FILE: "file3.txt", SUP_EMPTY_EV: "1" });
      expect(reviewed(empty.result)).not.toContain("file3.txt");
      expect(empty.result.supplementedFiles).toBe(0);
    });

    it("差分の上限・件数の上限に入らないファイルは聞き直さず、未確認に残す", () => {
      const sup = path.join(dir, "sup");
      // 巨大ファイルの全断片は1回の補完の上限（差分の予算）を超える
      const huge = runReview({ OMIT_FILE: "huge.txt", SUP_LOG: sup });
      expect(lines(sup)).toBe(0);
      expect(reviewed(huge.result)).not.toContain("huge.txt");
      rmSync(path.join(dir, "work"), { recursive: true, force: true });
      mkdirSync(path.join(dir, "work"));
      const capped = runReview({ OMIT_FILE: "file3.txt", SUP_LOG: sup, ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_MAX_FILES: "0" });
      expect(lines(sup)).toBe(0);
      expect(reviewed(capped.result)).not.toContain("file3.txt");
    });

    it("1バッチのファイル数が上限を超えないよう、バイト数に加えてファイル数でも区切る（#5597）", () => {
      const { status, result } = runReview({ ISSUE_DECK_RELEASE_REVIEW_MAX_FILES_PER_BATCH: "3", ISSUE_DECK_RELEASE_REVIEW_DIFF_BUDGET_BYTES: "1000000" });
      expect(status).toBe("succeeded");
      // 巨大ファイル以外の12ファイル＋巨大ファイル（予算内なので1ファイル）= 13ファイルを3件ずつ
      expect(result.batches).toBe(5);
      const counts = readdirSync(path.join(dir, "work", batchDirs()[0]))
        .filter((n) => /^b\d+\.files$/.test(n))
        .map((n) => lines(path.join(dir, "work", batchDirs()[0], n)));
      expect(Math.max(...counts)).toBeLessThanOrEqual(3);
      expect(counts.reduce((a, b) => a + b, 0)).toBe(13);
      expect(reviewed(result)).toHaveLength(13);
    });

    it("補完は、取りこぼしが解消するまで繰り返す（#5597）", () => {
      const sup = path.join(dir, "sup");
      const { status, result } = runReview({ OMIT_RE: "^file[3-6]\\.txt$", SUP_LIMIT: "2", SUP_LOG: sup });
      expect(status).toBe("succeeded");
      expect(lines(sup)).toBe(2);
      expect(reviewed(result)).toHaveLength(13);
      expect(result.supplementedFiles).toBe(4);
    });

    it("補完の繰り返しは上限回数で止め、残ったファイルは未確認として報告する（#5597）", () => {
      const sup = path.join(dir, "sup");
      const { result } = runReview({
        OMIT_RE: "^file[3-6]\\.txt$",
        SUP_LIMIT: "1",
        SUP_LOG: sup,
        ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_MAX_ROUNDS: "3",
      });
      expect(lines(sup)).toBe(3);
      expect(reviewed(result)).toHaveLength(12);
      expect(reviewed(result)).not.toContain("file6.txt");
    });

    it("バッチが取得不能と返したファイルも補完で聞き直し、確認できれば確認済みにする（#5690）", () => {
      const sup = path.join(dir, "sup");
      const { status, result } = runReview({ UNREADABLE_FILE: "file3.txt", SUP_LOG: sup });
      expect(status).toBe("succeeded");
      expect(lines(sup)).toBe(1);
      expect(reviewed(result)).toHaveLength(13);
      expect(result.fileReviews.find((r) => r.file === "file3.txt").evidence).toContain("補完で確認");
      expect(result.supplementedFiles).toBe(1);
    });

    it("補完が取得不能と返したファイルは解決扱いにせず、次の回で聞き直す（#5690）", () => {
      const sup = path.join(dir, "sup");
      const { status, result } = runReview({ OMIT_RE: "^file[3-4]\\.txt$", SUP_LOG: sup, SUP_UNREADABLE_ROUNDS: "1" });
      expect(status).toBe("succeeded");
      expect(lines(sup)).toBe(2);
      expect(reviewed(result)).toHaveLength(13);
      expect(result.supplementedFiles).toBe(2);
    });

    it("取得不能が続くファイルは上限回数で止め、取得不能として報告する（#5690）", () => {
      const sup = path.join(dir, "sup");
      const { result } = runReview({
        UNREADABLE_FILE: "file3.txt",
        SUP_LOG: sup,
        SUP_UNREADABLE_ROUNDS: "99",
        ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_MAX_ROUNDS: "3",
      });
      expect(lines(sup)).toBe(3);
      expect(reviewed(result)).toHaveLength(12);
      expect(result.fileReviews.find((r) => r.file === "file3.txt").status).toBe("unreadable");
    });

    it("相互作用の確認が根拠つきで報告した項目は、バッチの未確認より優先する", () => {
      const { result } = runReview({ UNCONF_FILE: "file5.txt", INT_CONFIRM: "1" });
      expect(result.checks.every((c) => c.status === "confirmed")).toBe(true);
      expect(result.checks[0].evidence).toContain("[相互作用の確認]");
      // 上書きしたバッチ側の未確認の根拠も併記する（#4769）
      expect(result.checks[0].evidence).toMatch(/／バッチ側の未確認: バッチ\d+: 統合検証の結果待ち/);
    });

    it("相互作用の確認が報告しない項目は、バッチごとの非該当と確認済みの混在を確認済みとして扱う", () => {
      const { result } = runReview({ NA_FILE: "file5.txt", INT_OMIT: "1" });
      expect(result.checks).toHaveLength(6);
      expect(result.checks.every((c) => c.status === "confirmed")).toBe(true);
    });

    it("相互作用の確認が報告せず、未確認と報告したバッチがあれば、そのバッチを示して未確認にする", () => {
      const { result } = runReview({ UNCONF_FILE: "file5.txt", INT_OMIT: "1" });
      expect(result.checks.every((c) => c.status === "unconfirmed")).toBe(true);
      expect(result.checks[0].evidence).toMatch(/^バッチ\d+: 統合検証の結果待ち$/);
    });
  });

  describe("バッチの並列実行とターン数の上限（#4769）", () => {
    const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []);
    // 起動・終了の記録から、同時に走っていた本数の最大を数える
    const maxConcurrency = (file) => {
      let cur = 0;
      let max = 0;
      for (const l of lines(file)) {
        cur += l.startsWith("start") ? 1 : -1;
        max = Math.max(max, cur);
      }
      return max;
    };
    const savedResults = () => readdirSync(path.join(dir, "work", batchDirs()[0])).filter((n) => /^r\d+\.json$/.test(n));

    it("上限の本数まで同時に確認し、結果は1本ずつのときと同じに組み立てる", () => {
      const conc = path.join(dir, "conc");
      const { status, result } = runReview({ SLOW: "1", CONC_LOG: conc, ISSUE_DECK_RELEASE_REVIEW_PARALLEL: "3" });
      expect(status).toBe("succeeded");
      expect(maxConcurrency(conc)).toBe(3);
      expect(result.fileReviews.filter((r) => r.status === "reviewed")).toHaveLength(13);
      expect(result.rerunBatches).toBe(result.batches);
      expect(result.checks.every((c) => c.status === "confirmed")).toBe(true);

      rmSync(path.join(dir, "work"), { recursive: true, force: true });
      mkdirSync(path.join(dir, "work"));
      rmSync(conc);
      runReview({ CONC_LOG: conc, ISSUE_DECK_RELEASE_REVIEW_PARALLEL: "1" });
      expect(maxConcurrency(conc)).toBe(1);
    });

    it("1本が失敗したら新しいバッチは起動せず、実行中の結果は保存して失敗を報告し、再実行は失敗したバッチから続ける", () => {
      const calls = path.join(dir, "calls");
      const failed = runReview({ FAIL_BATCH: "2", SLOW: "1", CALL_LOG: calls, ISSUE_DECK_RELEASE_REVIEW_PARALLEL: "3" });
      expect(failed.status).toBe("failed");
      expect(failed.result.diagnostic).toMatchObject({ cause: "unknown", exitCode: 3, stage: "review" });
      // 同時に起動したバッチ1・3は保存し、4以降は起動しない（SLOWで1・3の終了を遅らせ、2の失敗が先に観測される順序にする）
      expect(savedResults().sort()).toEqual(["r1.json", "r3.json"]);
      const before = lines(calls).length;

      const rerun = runReview({ CALL_LOG: calls });
      expect(rerun.status).toBe("succeeded");
      expect(rerun.result.reusedBatches).toBe(2);
      expect(rerun.result.rerunBatches).toBe(rerun.result.batches - 2);
      expect(lines(calls).length - before).toBe(rerun.result.batches - 2);
    });

    it("未実施のバッチの理由は、実際のバッチ番号で示す（途中のバッチが欠けても番号がずれない）", () => {
      runReview({ FAIL_BATCH: "2", SLOW: "1", ISSUE_DECK_RELEASE_REVIEW_PARALLEL: "3" });
      const { result } = runReview({ ISSUE_DECK_RELEASE_REVIEW_MAX_BATCHES_PER_RUN: "0" });
      expect(result.pendingBatches).toBe(result.batches - 2);
      const evidence = result.checks[0].evidence;
      expect(evidence).toContain("バッチ2: 報告がありません");
      expect(evidence).not.toContain("バッチ1:");
      expect(evidence).not.toContain("バッチ3:");
      expect(evidence).toContain(`バッチ${result.batches}: 報告がありません`);
    });

    it("claudeへターン数の上限を渡し、上限に達した失敗を診断で区別する", () => {
      const args = path.join(dir, "args");
      const { status, result } = runReview({ TURN_LIMIT_BATCH: "1", ARGS_LOG: args });
      expect(status).toBe("failed");
      expect(result.diagnostic).toMatchObject({ cause: "turn_limit", exitCode: 1 });
      expect(result.diagnostic.excerpt).toContain("Reached max turns");
      expect(lines(args).every((l) => l.includes("--max-turns 300") || l.includes("--max-turns 500"))).toBe(true);

      rmSync(args);
      runReview({ ARGS_LOG: args, ISSUE_DECK_RELEASE_REVIEW_MAX_TURNS: "0" });
      expect(lines(args).some((l) => l.includes("--max-turns"))).toBe(false);
    });

    it("ターン数の上限で失敗したバッチだけ、上限（ターン数・時間）を上げて1回やり直す（#4785）", () => {
      const args = path.join(dir, "args");
      const { status, result } = runReview({ TURN_LIMIT_BATCH: "1", TURN_LIMIT_ONCE: "1", ARGS_LOG: args });
      expect(status).toBe("succeeded");
      const l = lines(args);
      expect(l.filter((x) => x.includes("--max-turns 500"))).toHaveLength(1);
      expect(l.filter((x) => x.includes("--max-turns 300")).length).toBeGreaterThan(1);
      expect(result.pendingBatches).toBe(0);
    });

    it("やり直しても上限に達したら失敗として報告し、診断に再試行済みと適用した上限を残す（#4785）", () => {
      const args = path.join(dir, "args");
      const { status, result } = runReview({ TURN_LIMIT_BATCH: "1", ARGS_LOG: args });
      expect(status).toBe("failed");
      expect(result.diagnostic).toMatchObject({ cause: "turn_limit", turnLimitRetried: true, maxTurns: 500 });
      expect(lines(args).filter((x) => x.includes("--max-turns 500"))).toHaveLength(1);
    });

    it("時間切れのバッチは1回だけやり直し、時間切れの回のログを保存へ残す（#5709）", () => {
      const calls = path.join(dir, "calls");
      const once = path.join(dir, "timeout-once");
      const { status, result } = runReview({ TIMEOUT_BATCH: "1", TIMEOUT_ONCE: once, CALL_LOG: calls });
      expect(status).toBe("succeeded");
      expect(result.pendingBatches).toBe(0);
      // バッチ数＋やり直しの1回
      expect(lines(calls)).toHaveLength(result.batches + 1);
      const saved = path.join(dir, "work", batchDirs()[0], "b1.timeout.log");
      expect(readFileSync(saved, "utf8")).toContain("stalled");
    });

    it("やり直しても時間切れなら失敗として報告し、診断にやり直し済みを残す。0ならやり直さない（#5709）", () => {
      const calls = path.join(dir, "calls");
      const failed = runReview({ TIMEOUT_BATCH: "1", CALL_LOG: calls, ISSUE_DECK_RELEASE_REVIEW_PARALLEL: "1" });
      expect(failed.status).toBe("failed");
      expect(failed.result.diagnostic).toMatchObject({ cause: "timeout", exitCode: 124, timeoutRetried: true });
      expect(lines(calls)).toHaveLength(2);
      expect(existsSync(path.join(dir, "work", batchDirs()[0], "b1.failed.log"))).toBe(true);

      rmSync(path.join(dir, "work"), { recursive: true, force: true });
      mkdirSync(path.join(dir, "work"));
      rmSync(calls);
      const noRetry = runReview({ TIMEOUT_BATCH: "1", CALL_LOG: calls, ISSUE_DECK_RELEASE_REVIEW_PARALLEL: "1", ISSUE_DECK_RELEASE_REVIEW_TIMEOUT_RETRY: "0" });
      expect(noRetry.status).toBe("failed");
      expect(noRetry.result.diagnostic.timeoutRetried).toBeUndefined();
      expect(lines(calls)).toHaveLength(1);
    });

    it("本文に引用された「Reached max turns」では turn_limit にせず、やり直しもしない（#4785）", () => {
      const args = path.join(dir, "args");
      const { status, result } = runReview({ QUOTED_TURNS: "1", ARGS_LOG: args });
      expect(status).toBe("failed");
      expect(result.diagnostic.cause).toBe("unknown");
      expect(lines(args).some((x) => x.includes("--max-turns 500"))).toBe(false);
    });

    it("最終応答（標準出力）へ出た認証切れは auth_failed にし、本文の引用では判定しない（#6436）", () => {
      const run = (outText) => {
        const o = path.join(dir, "auth-out");
        writeFileSync(o, outText);
        return execFileSync(
          "bash",
          ["-c", `source "${repoRoot}/scripts/run-release-review.sh"; diag_ai_cause 1 /nonexistent "${o}"`],
          { encoding: "utf8" },
        );
      };
      expect(run("Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login`\n")).toBe("auth_failed");
      expect(run("レビュー本文\nFailed to authenticate は引用\nまとめ\n")).toBe("unknown");
    });

    it("進捗の分母は全バッチ数に揃え、失敗後は実行中の完了を待っている旨を出す（#4785）", () => {
      const out = execFileSync(
        "bash",
        [
          "-c",
          `source "${repoRoot}/scripts/run-release-review.sh"; batch_count=5
batch_progress_message 全体確認 claude opus 1 1 0 13 3 4; echo
batch_progress_message 全体確認 claude opus 1 0 1 13 4 5; echo`,
        ],
        { encoding: "utf8" },
      );
      const [running, waiting] = out.trim().split("\n");
      expect(running).toContain("バッチ3・4/5を並列で確認中");
      expect(running).toContain("完了2/5（再利用1）");
      expect(waiting).toContain("失敗したバッチがあり、実行中の2本の完了を待っています");
      expect(waiting).toContain("完了1/5");
    });

    it("進捗の文面は、実行中のバッチが複数なら並べて示す", () => {
      const out = execFileSync(
        "bash",
        ["-c", `source "${repoRoot}/scripts/run-release-review.sh"; batch_count=5; batch_running_label 2; echo; batch_running_label 2 3 4`],
        { encoding: "utf8" },
      );
      expect(out.split("\n")).toEqual(["バッチ2/5", "バッチ2・3・4/5を並列で確認中"]);
    });
  });

  describe("完走後の再利用（#4767）", () => {
    const evidenceFile = () => path.join(dir, "evidence", `o_r-7-${base.slice(0, 12)}-${head.slice(0, 12)}.json`);
    const writeEvidence = (state, finishedAt) =>
      writeFileSync(
        evidenceFile(),
        JSON.stringify({ repository: "o/r", prNumber: 7, baseSha: base, headSha: head, steps: [], outcome: { state }, ...(finishedAt ? { finishedAt } : {}) }),
      );
    const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length : 0);
    const setup = () => {
      mkdirSync(path.join(dir, "evidence"));
      const calls = path.join(dir, "calls");
      const ints = path.join(dir, "ints");
      return { calls, ints, env: { ISSUE_DECK_RELEASE_EVIDENCE_ROOT: path.join(dir, "evidence"), CALL_LOG: calls, INT_LOG: ints } };
    };

    it("同じSHA・同じ証跡で再実行したら、バッチも相互作用の確認もAIを呼ばずに再利用する", () => {
      const { calls, ints, env } = setup();
      writeEvidence("passed", "2026-10-18T10:00:00Z");
      const first = runReview(env);
      expect(first.status).toBe("succeeded");
      const batches = lines(calls);
      expect(batches).toBe(first.result.batches);
      expect(lines(ints)).toBe(1);

      const rerun = runReview(env);
      expect(rerun.status).toBe("succeeded");
      expect(lines(calls)).toBe(batches);
      expect(lines(ints)).toBe(1);
      expect(rerun.result).toMatchObject({ reusedBatches: batches, rerunBatches: 0, integrationReused: true });
      expect(rerun.result.checks.every((c) => c.status === "confirmed")).toBe(true);
    });

    it("モデルを変えて同じ対象を再実行したら最初から確認し、元のモデルへ戻しても前の結果は引き継がない（#5762）", () => {
      const { calls, ints, env } = setup();
      writeEvidence("passed", "2026-10-18T10:00:00Z");
      const first = runReview(env);
      const batches = first.result.batches;

      const changed = runReview(env, { claudeModel: "sonnet" });
      expect(changed.result).toMatchObject({ reusedBatches: 0, rerunBatches: batches, integrationReused: false });
      expect(lines(calls)).toBe(batches * 2);
      expect(lines(ints)).toBe(2);

      // 同じ担当・モデルなら再利用する。使わない側（Codex）のモデルだけが変わっても影響しない
      const same = runReview(env, { claudeModel: "sonnet", codexModel: "y" });
      expect(same.result).toMatchObject({ reusedBatches: batches, rerunBatches: 0, integrationReused: true });

      const back = runReview(env);
      expect(back.result).toMatchObject({ reusedBatches: 0, rerunBatches: batches });
    });

    it("担当を変えて同じ対象を再実行したら最初から確認する（#5762）", () => {
      const { env } = setup();
      writeEvidence("passed", "2026-10-18T10:00:00Z");
      const first = runReview({ ...env, ISSUE_DECK_RELEASE_REVIEW_MAX_BATCHES_PER_RUN: "2" });
      expect(first.result.pendingBatches).toBeGreaterThan(0);
      const [name] = batchDirs();
      const marker = path.join(dir, "work", name, "assignee");
      // 軽量バッチ（#5958）の設定も記録に含む
      expect(readFileSync(marker, "utf8")).toBe("claude:opus:light=claude:sonnet:default");
      // 偽のCodexは用意せず、保存の持ち主がCodexだった状態からClaudeで再実行して確かめる
      writeFileSync(marker, "codex:opus");
      const rerun = runReview(env);
      expect(rerun.result).toMatchObject({ reusedBatches: 0, rerunBatches: rerun.result.batches });
      expect(readFileSync(marker, "utf8")).toBe("claude:opus:light=claude:sonnet:default");
    });

    it("証跡が更新されたら、証跡に依存して未確認になったバッチと相互作用の確認だけをやり直す", () => {
      const { calls, ints, env } = setup();
      writeEvidence("running");
      const first = runReview({ ...env, UNCONF_FILE: "file5.txt" });
      expect(first.status).toBe("succeeded");
      const batches = lines(calls);
      expect(batches).toBeGreaterThan(2);
      expect(first.result.checks.every((c) => c.status === "unconfirmed")).toBe(true);

      writeEvidence("passed", "2026-10-18T10:00:00Z");
      const rerun = runReview(env);
      expect(rerun.status).toBe("succeeded");
      // file5.txtを含む1バッチだけをやり直し、残りは再利用する。相互作用の確認はやり直す
      expect(lines(calls)).toBe(batches + 1);
      expect(lines(ints)).toBe(2);
      expect(rerun.result).toMatchObject({ reusedBatches: batches - 1, rerunBatches: 1, integrationReused: false });
      expect(rerun.result.checks.every((c) => c.status === "confirmed")).toBe(true);
    });

    it("証跡を指さない未確認（運用作業など）は、証跡が更新されても再利用する", () => {
      const { calls, env } = setup();
      writeEvidence("running");
      runReview({ ...env, UNCONF_FILE: "file5.txt", UNCONF_TEXT: "DeskMiniのpollerを更新・再起動する必要があります" });
      const batches = lines(calls);
      writeEvidence("passed", "2026-10-18T10:00:00Z");
      const rerun = runReview(env);
      expect(lines(calls)).toBe(batches);
      expect(rerun.result.reusedBatches).toBe(batches);
    });

    it("全体の未確認範囲は相互作用の確認の値にし、バッチの時点の未確認範囲を持ち越さない（#4799）", () => {
      const { env } = setup();
      writeEvidence("passed", "2026-10-18T10:00:00Z");
      const prompt = path.join(dir, "int-prompt");
      const cleared = runReview({ ...env, BATCH_SCOPE: "バッチ2/3・3/3の差分は未確認", INT_PROMPT: prompt });
      expect(cleared.status).toBe("succeeded");
      expect(cleared.result.unverifiedScope).toBeUndefined();
      // 相互作用の確認は、バッチの未確認範囲を読んだうえで判断する
      expect(readFileSync(prompt, "utf8")).toContain("未確認範囲: バッチ2/3・3/3の差分は未確認");
    });

    it("相互作用の確認が残した未確認範囲は、そのまま全体の値になる（#4799）", () => {
      const { env } = setup();
      writeEvidence("passed", "2026-10-18T10:00:00Z");
      const kept = runReview({ ...env, BATCH_SCOPE: "バッチ1の未確認", INT_SCOPE: "外部APIの実応答は未確認" });
      expect(kept.result.unverifiedScope).toBe("外部APIの実応答は未確認");
    });

    it("他リポジトリの未確認は相互作用の確認の判断を正にし、無ければバッチの記載を重複なく集約する（#5378）", () => {
      const { env } = setup();
      writeEvidence("passed", "2026-10-18T10:00:00Z");
      const item = { repository: "guchi-apps/aide", checkId: "pr_interaction", usage: "MCPが読む", reason: "削除の影響" };
      const bad = { repository: "not a repo", checkId: null, usage: "", reason: "" };
      const cleared = runReview({ ...env, BATCH_CROSS: JSON.stringify([item]), INT_CROSS: "[]" });
      expect(cleared.result.crossRepoUnverified).toEqual([]);
      // 相互作用の確認が項目自体を報告しない（schemaの無い実行）なら、バッチの記載を集約する。対象を変えて再利用を避ける
      writeFileSync(path.join(dir, "repo", "file1.txt"), "changed\n");
      git("commit", "-qam", "next");
      head = git("rev-parse", "HEAD");
      const batchOnly = runReview({ ...env, BATCH_CROSS: JSON.stringify([item, item, bad]) });
      expect(batchOnly.result.crossRepoUnverified).toEqual([item]);
    });

    it("保存は件数の上限を超えた古いものから消す", () => {
      runReview();
      writeFileSync(path.join(dir, "repo", "file1.txt"), "changed\n");
      git("commit", "-qam", "next");
      head = git("rev-parse", "HEAD");
      runReview({ ISSUE_DECK_RELEASE_REVIEW_KEEP_BATCH_DIRS: "1" });
      expect(batchDirs()).toHaveLength(1);
      expect(batchDirs()[0]).toContain(head.slice(0, 12));
    });
  });
});

// 完了報告の再送と保存（#5475）。偽のcurlが指定回数だけ失敗（000）または指定コードを返す
describe("DeepSeekへ回せない回の戻し先（#6305）", { timeout: 30_000 }, () => {
  it("担当がCodexのジョブは、Claudeではなく戻し先のCodexで確認する", () => {
    // Codexは呼ばれたことだけを記録して失敗する（結果の中身は他のテストが見る）
    writeFileSync(path.join(dir, "bin", "fake-codex"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >>"${dir}/codex-args"\nexit 3\n`);
    chmodSync(path.join(dir, "bin", "fake-codex"), 0o755);
    const callLog = path.join(dir, "claude-calls");
    // `gh`は公開と確かめられない（失敗する）ので、DeepSeekを使わず戻し先になる
    writeFileSync(path.join(dir, "bin", "gh"), "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(path.join(dir, "bin", "gh"), 0o755);
    const { result } = runReview(
      { CALL_LOG: callLog },
      { claudeModel: "sonnet", deepSeekModel: "deepseek-flash", codexFallback: "gpt-6.1-terra" },
    );
    expect(readFileSync(path.join(dir, "codex-args"), "utf8")).toContain("gpt-6.1-terra");
    // 実行中の報告も戻し先の担当とモデルを出す（#6321）
    const sent = readFileSync(path.join(dir, "running"), "utf8");
    expect(sent).toContain('"executedAgent":"codex"');
    expect(sent).toContain("codex・gpt-6.1-terra");
    expect(sent).not.toContain("codex・sonnet");
    expect(existsSync(callLog)).toBe(false);
    expect(result.executedAgent).toBe("codex");
  });
});

describe("完了報告の再送", () => {
  const callReport = (failTimes, failCode = "000") => {
    const calls = path.join(dir, "curl-calls");
    const fake = `#!/usr/bin/env bash
n=$(( $(cat "${dir}/curl-count" 2>/dev/null || echo 0) + 1 )); echo $n >"${dir}/curl-count"
cat >/dev/null
echo "$@" >>"${calls}"
if (( n <= ${failTimes} )); then printf '${failCode}'; exit 28; fi
printf 200
`;
    writeFileSync(path.join(dir, "bin", "curl"), fake);
    chmodSync(path.join(dir, "bin", "curl"), 0o755);
    const script = `
set -euo pipefail
source "${repoRoot}/scripts/run-release-review.sh"
JOB_ID=job1
review_report succeeded "ok" '{"state":"passed"}'
`;
    spawnSync("bash", ["-c", script], {
      env: {
        ...process.env,
        PATH: `${dir}/bin:${process.env.PATH}`,
        ISSUE_DECK_RELEASE_REVIEW_ROOT: path.join(dir, "work"),
        ISSUE_DECK_RELEASE_REVIEW_REPORT_INTERVAL: "0",
        APP_BASE_URL: "http://example.invalid",
        DISPATCH_SECRET: "s",
        RELEASE_PROGRESS_FILE: path.join(dir, "none"),
      },
      encoding: "utf8",
    });
    const count = Number(readFileSync(path.join(dir, "curl-count"), "utf8"));
    const pending = path.join(dir, "work", "pending-reports", "job1.json");
    return { count, pending };
  };

  it("1回失敗しても再送で届き、保存は残らない", () => {
    const r = callReport(1);
    expect(r.count).toBe(2);
    expect(existsSync(r.pending)).toBe(false);
  });

  it("再送しても届かなければ結果を保存する", () => {
    const r = callReport(99);
    expect(r.count).toBe(3);
    expect(JSON.parse(readFileSync(r.pending, "utf8")).releaseReview.state).toBe("passed");
  });

  it("4xxは再送も保存もしない", () => {
    const r = callReport(99, "401");
    expect(r.count).toBe(1);
    expect(existsSync(r.pending)).toBe(false);
  });
});

// 読み切れずに未確認で止まるのを減らす（#5702）。既定の上限と、Codexへ推論の深さを渡すこと
describe("run-release-review.sh の既定値とCodexの推論の深さ（#5702）", { timeout: 30_000 }, () => {
  const cleanEnv = () => {
    const env = { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` };
    for (const key of Object.keys(env)) if (key.startsWith("ISSUE_DECK_RELEASE_REVIEW_")) delete env[key];
    return env;
  };

  it("1バッチの既定は15ファイル・100,000文字", () => {
    const out = execFileSync(
      "bash",
      ["-c", `source "${repoRoot}/scripts/run-release-review.sh"; echo "$MAX_FILES_PER_BATCH $DIFF_BUDGET_BYTES $MAX_BATCHES_PER_RUN"`],
      { env: cleanEnv(), encoding: "utf8" },
    ).trim();
    expect(out).toBe("15 100000 8");
  });

  const codexArgs = (effort) => {
    writeFileSync(path.join(dir, "bin", "fake-codex"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >"${dir}/codex-args"\n`);
    chmodSync(path.join(dir, "bin", "fake-codex"), 0o755);
    writeFileSync(path.join(dir, "prompt"), "p");
    const env = cleanEnv();
    if (effort !== undefined) env.ISSUE_DECK_RELEASE_REVIEW_CODEX_REASONING_EFFORT = effort;
    execFileSync(
      "bash",
      [
        "-c",
        `source "${repoRoot}/scripts/run-release-review.sh"; WORKTREE="${dir}/repo"; agent=codex; codex_model=m; codex_command="${dir}/bin/fake-codex"; run_agent "${dir}/prompt" "${dir}/out" "${dir}/log"`,
      ],
      { env, encoding: "utf8" },
    );
    return readFileSync(path.join(dir, "codex-args"), "utf8").trim().split("\n");
  };

  it("既定ではCodexへ推論の深さhighを渡す", () => {
    const args = codexArgs(undefined);
    expect(args).toContain("-m");
    expect(args[args.indexOf("-c") + 1]).toBe('model_reasoning_effort="high"');
  });

  it("指定した深さを渡し、defaultでは渡さず、不正な値はhighへ倒す", () => {
    const xhigh = codexArgs("xhigh");
    expect(xhigh[xhigh.indexOf("-c") + 1]).toBe('model_reasoning_effort="xhigh"');
    expect(codexArgs("default").some((a) => a.includes("model_reasoning_effort"))).toBe(false);
    const bad = codexArgs("max");
    expect(bad[bad.indexOf("-c") + 1]).toBe('model_reasoning_effort="high"');
  });

  it("時間切れのやり直しでは推論の深さを1段下げて渡す（#5709）", () => {
    const out = execFileSync(
      "bash",
      ["-c", `source "${repoRoot}/scripts/run-release-review.sh"; for e in xhigh high medium low default; do printf '%s ' "$(lower_reasoning_effort "$e")"; done`],
      { env: cleanEnv(), encoding: "utf8" },
    ).trim();
    expect(out).toBe("high medium low low default");
    writeFileSync(path.join(dir, "bin", "fake-codex"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >"${dir}/codex-args"\n`);
    chmodSync(path.join(dir, "bin", "fake-codex"), 0o755);
    writeFileSync(path.join(dir, "prompt"), "p");
    execFileSync(
      "bash",
      [
        "-c",
        `source "${repoRoot}/scripts/run-release-review.sh"; WORKTREE="${dir}/repo"; agent=codex; codex_model=m; codex_command="${dir}/bin/fake-codex"; run_agent "${dir}/prompt" "${dir}/out" "${dir}/log" 10 0 medium`,
      ],
      { env: cleanEnv(), encoding: "utf8" },
    );
    const args = readFileSync(path.join(dir, "codex-args"), "utf8").trim().split("\n");
    expect(args[args.indexOf("-c") + 1]).toBe('model_reasoning_effort="medium"');
  });

  it("新しい既定のファイル数で分割する（16ファイルなら2バッチ）", () => {
    for (let i = 13; i <= 16; i += 1) writeFileSync(path.join(dir, "repo", `file${i}.txt`), `f${i}\n`);
    rmSync(path.join(dir, "repo", "huge.txt"));
    git("add", "-A");
    git("commit", "-qm", "more");
    head = git("rev-parse", "HEAD");
    const env = { ISSUE_DECK_RELEASE_REVIEW_DIFF_BUDGET_BYTES: "100000" };
    const { status, result } = runReview(env);
    expect(status).toBe("succeeded");
    expect(result.totalFiles).toBe(16);
    expect(result.batches).toBe(2);
  });
});

// 前回から差分が変わっていないファイルの確認を、headをまたいで引き継ぐ（#5954）
describe("前回の確認の引き継ぎ（#5954）", { timeout: 60_000 }, () => {
  const CARRY_PREFIX = "前回の確認を引き継ぎ（差分同一・";
  const countLines = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length : 0);
  // file1.txtだけを変えた次のheadを作る（他の12ファイルの差分は前回と同一）
  const nextHead = (content = "changed\n") => {
    const prev = head;
    writeFileSync(path.join(dir, "repo", "file1.txt"), content);
    git("commit", "-qam", "next");
    head = git("rev-parse", "HEAD");
    return prev;
  };

  it("差分が同一のファイルはAIへ渡さず、固定の接頭辞の根拠で引き継ぎ、残り1バッチでも相互作用の確認で統合する", () => {
    const first = runReview();
    expect(first.status).toBe("succeeded");
    expect(first.result.carriedFiles).toBeUndefined();
    const prev = nextHead();
    const calls = path.join(dir, "calls");
    const ints = path.join(dir, "ints");
    const intPrompt = path.join(dir, "int-prompt");
    const second = runReview({ CALL_LOG: calls, INT_LOG: ints, INT_PROMPT: intPrompt });
    expect(second.status).toBe("succeeded");
    expect(second.result.carriedFiles).toBe(12);
    // AIへ渡したのは変わったfile1.txtだけ（1バッチ）。引き継ぎ分は入力数に数えない
    expect(second.result.inputFiles).toBe(1);
    expect(second.result.batches).toBe(1);
    expect(countLines(calls)).toBe(1);
    expect(second.result.fileReviews.filter((r) => r.status === "reviewed")).toHaveLength(13);
    const carried = second.result.fileReviews.filter((r) => r.evidence.startsWith(CARRY_PREFIX));
    expect(carried).toHaveLength(12);
    expect(carried.every((r) => r.evidence.startsWith(`${CARRY_PREFIX}${prev.slice(0, 7)}）：読んだ`))).toBe(true);
    expect(carried.some((r) => r.file === "file1.txt")).toBe(false);
    // 残り1バッチでも相互作用の確認が走り、前回の確認項目と引き継いだファイルを渡す
    expect(countLines(ints)).toBe(1);
    const prompt = readFileSync(intPrompt, "utf8");
    expect(prompt).toContain("前回の確認を引き継いだファイル");
    expect(prompt).toContain("- file2.txt");
    expect(prompt).toContain("前回の確認項目の結果");
    expect(second.result.checks.every((c) => c.status === "confirmed" && c.evidence.includes("統合で確認"))).toBe(true);
    expect(second.result.summary).toContain(`[引き継ぎ] 12ファイルは前回（${prev.slice(0, 7)}）の確認を引き継ぎました`);

    // 引き継いだ確認をさらに次のheadへ引き継いでも、接頭辞は積み上がらない
    nextHead("changed again\n");
    const third = runReview();
    expect(third.result.carriedFiles).toBe(12);
    const ev = third.result.fileReviews.find((r) => r.file === "file2.txt").evidence;
    expect(ev.split(CARRY_PREFIX)).toHaveLength(2);
  });

  it("相互作用の確認が項目を報告しなければ、変更分だけの確認で確認済みにせず未確認にする", () => {
    runReview();
    nextHead();
    const { result } = runReview({ INT_OMIT: "1" });
    expect(result.carriedFiles).toBe(12);
    expect(result.checks.length).toBeGreaterThan(0);
    expect(result.checks.every((c) => c.status === "unconfirmed" && c.evidence.includes("引き継いだファイル分の確認が統合されていません"))).toBe(true);
  });

  it("前回指摘のあったファイルは読み直し、担当のモデルが違う記録からは引き継がない", () => {
    runReview({ FAKE_FINDINGS: JSON.stringify([[{ severity: "high", title: "要確認", file: "file2.txt", line: 1 }]]) });
    nextHead();
    const second = runReview();
    expect(second.result.carriedFiles).toBe(11);
    expect(second.result.inputFiles).toBe(2);
    expect(second.result.fileReviews.find((r) => r.file === "file2.txt").evidence.startsWith(CARRY_PREFIX)).toBe(false);

    nextHead("changed by sonnet\n");
    const other = runReview({}, { claudeModel: "sonnet" });
    expect(other.result.carriedFiles).toBeUndefined();
    expect(other.result.inputFiles).toBe(13);
  });

  it("全ファイルの差分が前回と同一なら引き継がず、全体を確認する", () => {
    runReview();
    git("commit", "-q", "--allow-empty", "-m", "empty");
    head = git("rev-parse", "HEAD");
    const { status, result } = runReview();
    expect(status).toBe("succeeded");
    expect(result.carriedFiles).toBeUndefined();
    expect(result.inputFiles).toBe(13);
  });

  it("ISSUE_DECK_RELEASE_REVIEW_CARRY_FILES=0なら引き継がない", () => {
    runReview();
    nextHead();
    const { result } = runReview({ ISSUE_DECK_RELEASE_REVIEW_CARRY_FILES: "0" });
    expect(result.carriedFiles).toBeUndefined();
    expect(result.inputFiles).toBe(13);
  });

  it("途中まで確認した保存は、後から引き継ぎ元ができても割り振りを変えない", () => {
    nextHead("a\n");
    const pendingHead = head;
    // まだ記録の無い状態で、実行予算により途中で止まる
    const partial = runReview({ ISSUE_DECK_RELEASE_REVIEW_MAX_BATCHES_PER_RUN: "1" });
    expect(partial.result.pendingBatches).toBeGreaterThan(0);
    // 別のheadが完走して記録ができる
    nextHead("b\n");
    runReview();
    // 途中のheadへ戻って続きを確認しても、引き継ぎを足さず保存済みの続きから全ファイルを確認する
    head = pendingHead;
    const resumed = runReview();
    expect(resumed.result.carriedFiles).toBeUndefined();
    expect(resumed.result.pendingBatches).toBe(0);
    expect(resumed.result.reusedBatches).toBe(1);
    expect(resumed.result.fileReviews.filter((r) => r.status === "reviewed")).toHaveLength(13);
  });
});

// 取りこぼしの補完・相互作用の確認だけを、本体と別のモデル・推論の深さで走らせる（#5957）
describe("補完・相互作用の確認のモデル（#5957）", { timeout: 60_000 }, () => {
  const roleArgs = (file) =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => ({ role: line.split(" ")[0], args: line.slice(line.indexOf(" ") + 1) }))
      : [];
  const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length : 0);
  const modelOf = (args) => args.match(/--model (\S+)/)?.[1];
  const effortOf = (args) => args.match(/--effort (\S+)/)?.[1];

  it("既定では補完・相互作用の確認も本体と同じモデルで、推論の深さを渡さない", () => {
    const log = path.join(dir, "roles");
    const { status } = runReview({ OMIT_FILE: "file3.txt", ROLE_ARGS_LOG: log });
    expect(status).toBe("succeeded");
    const calls = roleArgs(log);
    expect(new Set(calls.map((c) => c.role))).toEqual(new Set(["batch", "sup", "int"]));
    for (const c of calls) {
      expect(modelOf(c.args)).toBe("opus");
      expect(effortOf(c.args)).toBeUndefined();
    }
  });

  it("補完だけを別のモデル・推論の深さにでき、本体・相互作用の確認は変わらない", () => {
    const log = path.join(dir, "roles");
    const { status, result } = runReview({
      OMIT_FILE: "file3.txt",
      ROLE_ARGS_LOG: log,
      ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_CLAUDE_MODEL: "sonnet",
      ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_EFFORT: "low",
    });
    expect(status).toBe("succeeded");
    expect(result.supplementedFiles).toBe(1);
    const calls = roleArgs(log);
    const sup = calls.filter((c) => c.role === "sup");
    expect(sup).toHaveLength(1);
    expect(modelOf(sup[0].args)).toBe("sonnet");
    expect(effortOf(sup[0].args)).toBe("low");
    for (const c of calls.filter((c) => c.role !== "sup")) {
      expect(modelOf(c.args)).toBe("opus");
      expect(effortOf(c.args)).toBeUndefined();
    }
  });

  it("相互作用の確認を別のモデルにでき、本体の推論の深さはバッチにだけ効く", () => {
    const log = path.join(dir, "roles");
    runReview({
      ROLE_ARGS_LOG: log,
      ISSUE_DECK_RELEASE_REVIEW_CLAUDE_EFFORT: "high",
      ISSUE_DECK_RELEASE_REVIEW_INTEGRATION_CLAUDE_MODEL: "sonnet",
      ISSUE_DECK_RELEASE_REVIEW_INTEGRATION_EFFORT: "medium",
    });
    const calls = roleArgs(log);
    const int = calls.filter((c) => c.role === "int");
    expect(int).toHaveLength(1);
    expect(modelOf(int[0].args)).toBe("sonnet");
    expect(effortOf(int[0].args)).toBe("medium");
    for (const c of calls.filter((c) => c.role === "batch")) {
      expect(modelOf(c.args)).toBe("opus");
      expect(effortOf(c.args)).toBe("high");
    }
  });

  it("不正な指定は本体と同じにし、レビューは止めない", () => {
    const log = path.join(dir, "roles");
    const { status } = runReview({
      OMIT_FILE: "file3.txt",
      ROLE_ARGS_LOG: log,
      ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_CLAUDE_MODEL: "gpt; rm -rf /",
      ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_EFFORT: "turbo",
    });
    expect(status).toBe("succeeded");
    const sup = roleArgs(log).filter((c) => c.role === "sup");
    expect(modelOf(sup[0].args)).toBe("opus");
    expect(effortOf(sup[0].args)).toBeUndefined();
  });

  it("補完の設定を変えた再実行は、バッチの結果を再利用し、補完・相互作用の保存だけを作り直す", () => {
    const calls = path.join(dir, "calls");
    const sup = path.join(dir, "sup");
    const int = path.join(dir, "int");
    const env = { OMIT_FILE: "file3.txt", CALL_LOG: calls, SUP_LOG: sup, INT_LOG: int };
    runReview(env);
    const batchCalls = lines(calls);
    expect(lines(sup)).toBe(1);
    expect(lines(int)).toBe(1);
    // 同じ設定の再実行は全部を再利用する
    runReview(env);
    expect([lines(calls), lines(sup), lines(int)]).toEqual([batchCalls, 1, 1]);
    // 補完だけ変えた再実行は、補完だけを聞き直す（相互作用の保存は本体の設定のまま使える）
    runReview({ ...env, ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_CLAUDE_MODEL: "sonnet" });
    expect([lines(calls), lines(sup), lines(int)]).toEqual([batchCalls, 2, 1]);
    // 相互作用の確認を変えた再実行は、相互作用だけをやり直す
    runReview({
      ...env,
      ISSUE_DECK_RELEASE_REVIEW_SUPPLEMENT_CLAUDE_MODEL: "sonnet",
      ISSUE_DECK_RELEASE_REVIEW_INTEGRATION_CLAUDE_MODEL: "sonnet",
    });
    expect([lines(calls), lines(sup), lines(int)]).toEqual([batchCalls, 2, 2]);
  });
});

// 中身の軽いファイルを、パスと差分の形で軽量バッチへ分け、軽いモデルで確認する（#5958）
describe("軽量バッチ（#5958）", { timeout: 60_000 }, () => {
  const roleCalls = (file) =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => ({ role: line.split(" ")[0], args: line.slice(line.indexOf(" ") + 1) }))
      : [];
  const modelOf = (args) => args.match(/--model (\S+)/)?.[1];
  const write = (rel, text) => {
    const full = path.join(dir, "repo", rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  };
  const lightKinds = () => {
    const [name] = batchDirs();
    const tsv = path.join(dir, "work", name, "light.tsv");
    return Object.fromEntries(
      readFileSync(tsv, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t")),
    );
  };

  // baseに版ファイル・本体を置き、headで軽いファイルと重いファイルを混ぜて変える
  beforeEach(() => {
    git("reset", "-q", "--hard", base);
    write("package.json", '{\n  "name": "x",\n  "version": "1.0.0",\n  "dependencies": {}\n}\n');
    write("app.json", '{\n  "version": "1.0.0",\n  "deps": []\n}\n');
    write("src/a.ts", "export const a = 1;\n");
    write("src/b.ts", "export const b = 1;\n");
    write("app/c.py", "c = 1\n");
    write("src/d.ts", "export const d = 1;\n");
    write("src/e.ts", "export const e = 1;\n");
    write("src/f/index.ts", "export const f = 1;\n");
    write("src/g.ts", "export const g = 1;\n");
    git("add", ".");
    git("commit", "-qm", "base2");
    base = git("rev-parse", "HEAD");
    write("docs/guide.md", "# 手順\n");
    write("README.md", "# x\n");
    write("CHANGELOG.md", "## 1.0.1\n");
    write("scripts/prompts/agent.md", "# 指示\n");
    write("CLAUDE.md", "# ルール\n");
    write("package.json", '{\n  "name": "x",\n  "version": "1.0.1",\n  "dependencies": {}\n}\n');
    write("app.json", '{\n  "version": "1.0.1",\n  "deps": ["y"]\n}\n');
    write("src/a.ts", "export const a = 2;\n");
    write("src/a.test.ts", "expect(a).toBe(2);\n");
    write("src/b.test.ts", "expect(b).toBe(1);\n");
    write("tests/test_c.py", "def test_c(): pass\n");
    git("add", ".");
    git("commit", "-qm", "head2");
    head = git("rev-parse", "HEAD");
  });

  it("パスと差分の形で振り分け、軽量バッチだけを軽いモデルで確認し、結果は他のバッチと同じ形で集約する", () => {
    const log = path.join(dir, "roles");
    const lightPrompt = path.join(dir, "light-prompt");
    const { status, result } = runReview({ ROLE_ARGS_LOG: log, LIGHT_PROMPT: lightPrompt });
    expect(status).toBe("succeeded");
    expect(lightKinds()).toEqual({
      "docs/guide.md": "docs",
      "README.md": "docs",
      "CHANGELOG.md": "changelog",
      "package.json": "version",
      "src/b.test.ts": "test",
      "tests/test_c.py": "test",
    });
    // 本体と一緒に変わったテスト・エージェントへの指示・依存の混ざった版ファイルは本体のバッチ
    expect(result.lightFiles).toBe(6);
    expect(result.lightBatches).toHaveLength(1);
    expect(result.inputFiles).toBe(11);
    expect(result.fileReviews.filter((r) => r.status === "reviewed")).toHaveLength(11);
    const calls = roleCalls(log).filter((c) => c.role === "batch");
    expect(calls.map((c) => modelOf(c.args)).sort()).toEqual(["opus", "sonnet"]);
    // 本体1バッチ＋軽量1バッチなので相互作用の確認が走り、本体のモデルで確認する
    expect(roleCalls(log).filter((c) => c.role === "int").map((c) => modelOf(c.args))).toEqual(["opus"]);
    expect(result.summary).toContain(`[バッチ${result.lightBatches[0]}（軽量）]`);
    const prompt = readFileSync(lightPrompt, "utf8");
    expect(prompt).toContain("種類: changelog・docs・test・version");
    const listed = prompt.split("次のファイルの差分をこのバッチへ載せました:\n")[1].split("\n\n")[0].split("\n");
    expect(listed.map((l) => l.replace(/^- /, "")).sort()).toEqual(Object.keys(lightKinds()).sort());
  });

  // テストと本体の名前が一致しない構成でも、本体が変わったテストは本体のバッチで読む（#5981）
  it("対の本体が変わっていないと確かめられないテストは、軽量バッチへ回さない", () => {
    write("src/f/index.ts", "export const f = 2;\n");
    write("src/d.test.ts", 'import { a } from "./a";\n');
    write("src/e.test.ts", 'run("bash scripts/../src/a.ts --check");\n');
    write("src/g.test.ts", 'import { f } from "@/f";\n');
    write("tests/test_b.py", "from app import a\n");
    write("src/a-behavior.test.ts", "expect(1).toBe(1);\n");
    git("add", ".");
    git("commit", "-qm", "head3");
    head = git("rev-parse", "HEAD");
    const { status } = runReview();
    expect(status).toBe("succeeded");
    expect(Object.entries(lightKinds()).filter(([, kind]) => kind === "test").map(([file]) => file).sort()).toEqual([
      "src/b.test.ts",
      "tests/test_c.py",
    ]);
  });

  // 先頭が`.`のファイルは名前が空になり、連想配列の添字で異常終了していた（#5996）
  it("先頭が`.`のファイル（.gitignoreなど）を含むリリースでも完走する", () => {
    write(".gitignore", "node_modules/\n");
    write(".eslintrc.js", "module.exports = {};\n");
    write("src/.setup.test.ts", "expect(1).toBe(1);\n");
    git("add", ".");
    git("commit", "-qm", "head-dotfiles");
    head = git("rev-parse", "HEAD");
    const { status, result } = runReview();
    expect(status).toBe("succeeded");
    expect(result.fileReviews.map((r) => r.file)).toEqual(
      expect.arrayContaining([".gitignore", ".eslintrc.js", "src/.setup.test.ts"]),
    );
    // 本体の名前の一覧に空行を作らない（`path_stem`と同じ名前にそろえる）
    const stems = readFileSync(path.join(dir, "work", batchDirs()[0], "repo.stems"), "utf8").split("\n");
    expect(stems).toContain(".eslintrc.js");
    expect(stems.slice(0, -1)).not.toContain("");
  });

  it("軽量バッチの指摘も他のバッチと同じく集約し、止める指摘なら要確認にする", () => {
    const finding = { severity: "high", title: "手順のコマンドが実在しない", file: "docs/guide.md", line: 1, blocking: true };
    const { status, result } = runReview({ LIGHT_FINDINGS: JSON.stringify([finding]) });
    expect(status).toBe("succeeded");
    expect(result.findings).toEqual([expect.objectContaining({ title: finding.title, file: "docs/guide.md" })]);
    expect(result.state).toBe("needs_check");
  });

  it("軽量バッチのモデルを指定でき、0にすると従来どおり全ファイルを本体のモデルで確認する", () => {
    const log = path.join(dir, "roles");
    runReview({ ROLE_ARGS_LOG: log, ISSUE_DECK_RELEASE_REVIEW_LIGHT_CLAUDE_MODEL: "haiku" });
    expect(new Set(roleCalls(log).filter((c) => c.role === "batch").map((c) => modelOf(c.args)))).toEqual(new Set(["opus", "haiku"]));

    rmSync(log, { force: true });
    rmSync(path.join(dir, "work"), { recursive: true, force: true });
    mkdirSync(path.join(dir, "work"));
    const { result } = runReview({ ROLE_ARGS_LOG: log, ISSUE_DECK_RELEASE_REVIEW_LIGHT_FILES: "0" });
    expect(result).not.toHaveProperty("lightFiles");
    expect(result.fileReviews.filter((r) => r.status === "reviewed")).toHaveLength(11);
    expect(new Set(roleCalls(log).map((c) => modelOf(c.args)))).toEqual(new Set(["opus"]));
  });

  it("軽量バッチの設定を変えた再実行は、保存を使わず最初から確認する", () => {
    const calls = path.join(dir, "calls");
    runReview({ CALL_LOG: calls });
    const first = readFileSync(calls, "utf8").trim().split("\n").length;
    runReview({ CALL_LOG: calls });
    expect(readFileSync(calls, "utf8").trim().split("\n").length).toBe(first);
    const { result } = runReview({ CALL_LOG: calls, ISSUE_DECK_RELEASE_REVIEW_LIGHT_CLAUDE_MODEL: "haiku" });
    expect(result.reusedBatches).toBe(0);
    expect(readFileSync(calls, "utf8").trim().split("\n").length).toBe(first * 2);
  });
});
