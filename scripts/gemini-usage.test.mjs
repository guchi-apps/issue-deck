import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

function runWithMockAgy(stdout, exitCode = 0) {
  const dir = mkdtempSync(path.join(tmpdir(), "gemini-usage-"));
  try {
    const bin = path.join(dir, "mock-agy");
    writeFileSync(
      bin,
      `#!/usr/bin/env bash\ncat <<'JSON'\n${stdout}\nJSON\nexit ${exitCode}\n`,
    );
    chmodSync(bin, 0o755);
    return execFileSync(
      "bash",
      ["-c", 'source scripts/lib/gemini-usage.sh; gemini_usage_latest "$1"', "bash", bin],
      { cwd: root, encoding: "utf8" },
    ).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("gemini-5hとgemini-weeklyのidで5時間枠・週間枠だけを抽出する", () => {
  const payload = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Renamed Group",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0.93,
                reset_time: "2027-01-08T16:49:20Z",
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0.72,
                reset_time: "2027-01-01T21:49:20Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", window: "5h", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });
  const result = JSON.parse(runWithMockAgy(payload));
  assert.equal(result.primary.usedPercent, 28);
  assert.equal(result.primary.windowMinutes, 300);
  assert.equal(result.primary.resetsAt, "2027-01-01T21:49:20Z");
  assert.equal(result.secondary.usedPercent, 7);
  assert.equal(result.secondary.windowMinutes, 10080);
  assert.equal(result.secondary.resetsAt, "2027-01-08T16:49:20Z");
  assert.ok(typeof result.observedAt === "string");
});

test("reset_timeが省略されている場合はnullで返す", () => {
  const payload = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 1 },
              { id: "gemini-5h", window: "5h", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });
  const result = JSON.parse(runWithMockAgy(payload));
  assert.equal(result.primary.usedPercent, 0);
  assert.equal(result.primary.resetsAt, null);
  assert.equal(result.secondary.usedPercent, 0);
  assert.equal(result.secondary.resetsAt, null);
});

test("失敗・不正JSON・対象バケット無しなら空で返す", () => {
  assert.equal(runWithMockAgy("not-json", 0), "");
  assert.equal(runWithMockAgy('{"status":"ERROR"}', 0), "");
  assert.equal(runWithMockAgy('{"status":"SUCCESS","command":{"data":{"groups":[]}}}', 0), "");
  assert.equal(runWithMockAgy('{"status":"SUCCESS"}', 1), "");
});
