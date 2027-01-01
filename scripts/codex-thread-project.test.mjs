import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const script = path.resolve("scripts/lib/codex-thread-project.py");

describe("Codexのプロジェクト分類", () => {
  it("リポジトリ単位のプロジェクトへスレッドを割り当てる", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "codex-project-"));
    try {
      const fake = path.join(dir, "codex");
      const log = path.join(dir, "requests");
      writeFileSync(fake, `#!/usr/bin/env python3\nimport json, os, sys\nfor line in sys.stdin:\n r=json.loads(line)\n with open(os.environ['TEST_LOG'], 'a') as f: f.write(line)\n if 'id' not in r: continue\n result={'project': {'id': 'project-1'}} if r['method']=='project/create' else {}\n print(json.dumps({'id':r['id'],'result':result}), flush=True)\n`, { mode: 0o755 });
      const result = spawnSync("python3", [script, "thread-1", "example/repo"], {
        env: { ...process.env, ISSUE_DECK_CODEX_COMMAND: fake, ISSUE_DECK_CODEX_APP_SERVER_SOCKET: path.join(dir, "absent"), TEST_LOG: log }, encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const requests = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
      expect(requests[0].params.capabilities.experimentalApi).toBe(true);
      expect(requests[2]).toMatchObject({ method: "project/create", params: { idempotencyKey: "issue-deck-repo:example/repo", name: "example/repo", roots: [] } });
      expect(requests[3]).toMatchObject({ method: "thread/metadata/update", params: { threadId: "thread-1", projectId: "project-1" } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
