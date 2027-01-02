import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

/** 架空の会話記録を作って、報告の本文（1行ぶん）まで通す */
function report(conversations) {
  const dir = mkdtempSync(path.join(tmpdir(), "gemini-session-"));
  try {
    for (const { id, records } of conversations) {
      const logs = path.join(dir, "brain", id, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      const body = records.map((record) => JSON.stringify(record)).join("\n");
      writeFileSync(path.join(logs, "transcript_full.jsonl"), body);
      // 同じ置き場の短い版は数えない
      writeFileSync(path.join(logs, "transcript.jsonl"), body);
    }
    execFileSync("python3", [
      "-c",
      `import json,sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.execute("create table conversation_summaries (conversation_id text, workspace_uris text, parent_conversation_id text)")
for i in json.loads(sys.argv[2]):
    uris=["file:///work/demo-worktrees/issue-12","file:///work/demo-worktrees/.agy-hooks/demo-12"]
    c.execute("insert into conversation_summaries values (?,?,?)",(i,json.dumps(uris),""))
c.commit()`,
      path.join(dir, "conversation_summaries.db"),
      JSON.stringify(conversations.map((conversation) => conversation.id)),
    ]);
    const stdout = execFileSync(
      "bash",
      [
        "-c",
        'source scripts/lib/session-usage.sh; source scripts/lib/gemini-session-usage.sh; gemini_session_usage_transcripts "$1" 0 | gemini_session_usage_aggregate "$1" | session_usage_report_payload host 200 gemini',
        "bash",
        dir,
      ],
      { cwd: root, encoding: "utf8" },
    );
    return JSON.parse(stdout.trim()).sessions;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function response(id, model, extra = {}) {
  return {
    type: "PLANNER_RESPONSE",
    created_at: "2027-01-02T00:00:00Z",
    model,
    input_tokens: 1000,
    cache_read_tokens: 100000,
    output_tokens: 2000,
    response_id: id,
    ...extra,
  };
}

test("会話ごとに別の行になり、キャッシュ読み出しは入力から差し引かない", () => {
  const sessions = report([
    { id: "aaaa", records: [response("r1", "gemini-4-neon-high"), response("r1", "gemini-4-neon-high")] },
    { id: "bbbb", records: [response("r2", "gemini-helium-medium")] },
  ]);
  assert.deepEqual(sessions.map((session) => session.sessionId).sort(), ["aaaa", "bbbb"]);
  const neon = sessions.find((session) => session.sessionId === "aaaa");
  assert.equal(neon.agent, "gemini");
  assert.equal(neon.issue, 12);
  assert.equal(neon.repository, "demo");
  assert.equal(neon.kind, "implementation");
  assert.equal(neon.responses, 1);
  assert.equal(neon.input, 1000);
  assert.equal(neon.cacheRead, 100000);
  assert.deepEqual(neon.models, ["gemini-4-neon"]);
  assert.equal(neon.effort, "high");
  // (1000×3 + 100000×0.15 + 2000×15) / 1,000,000
  assert.equal(neon.costUsd, 0.048);
});

test("単価の分からないモデルはトークンだけ数える", () => {
  const [session] = report([{ id: "cccc", records: [response("r3", "gemini-pro-orchestrator")] }]);
  assert.equal(session.output, 2000);
  assert.equal(session.costUsd, 0);
});

test("コミットの前後で実装と仕上げを分ける", () => {
  const call = (CommandLine) => ({ tool_calls: [{ name: "run_command", args: { CommandLine } }] });
  const [session] = report([
    {
      id: "dddd",
      records: [
        response("p1", "gemini-helium-high", { created_at: "2027-01-02T00:00:01Z" }),
        response("p2", "gemini-helium-high", {
          created_at: "2027-01-02T00:00:02Z",
          tool_calls: [{ name: "edit_file", args: { Path: "/work/demo-worktrees/issue-12/a.ts" } }],
        }),
        response("p3", "gemini-helium-high", { created_at: "2027-01-02T00:00:03Z", ...call("git commit -m x") }),
      ],
    },
  ]);
  assert.ok(session.researchCostUsd > 0);
  assert.ok(session.codingCostUsd > 0);
  assert.ok(session.wrapupCostUsd > 0);
  assert.equal(session.planCostUsd, null);
});
