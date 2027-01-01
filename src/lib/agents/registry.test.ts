import { execFileSync } from "node:child_process";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  AGENT_DEFINITIONS,
  AGENT_IDS,
  DEFAULT_AGENT_ID,
  agentToolLabel,
  alternativeAgentId,
  otherAgentIds,
  parseAgentId,
  readAgentId,
} from "@/lib/agents/registry";

const agentCliLib = path.resolve(__dirname, "../../../scripts/lib/agent-cli.sh");

/** `agent-cli.sh`をsourceして`script`の標準出力を返す */
function runAgentCli(script: string): string {
  return execFileSync("bash", ["-c", `source ${JSON.stringify(agentCliLib)}\n${script}`], {
    encoding: "utf8",
  });
}

describe("エージェントの登録表", () => {
  it("既定は登録順の先頭で、どの種別も定義を持つ", () => {
    expect(DEFAULT_AGENT_ID).toBe(AGENT_IDS[0]);
    for (const agent of AGENT_IDS) expect(AGENT_DEFINITIONS[agent]).toBeDefined();
    expect(Object.keys(AGENT_DEFINITIONS).sort()).toEqual([...AGENT_IDS].sort());
  });

  it("未知の値は読み取りでは弾き、DBの値は既定へ落とす", () => {
    expect(parseAgentId("codex")).toBe("codex");
    expect(parseAgentId("unknown-agent")).toBeNull();
    expect(parseAgentId(1)).toBeNull();
    expect(readAgentId("unknown-agent")).toBe(DEFAULT_AGENT_ID);
    expect(readAgentId(null)).toBe(DEFAULT_AGENT_ID);
  });

  it("別のエージェントは自分以外から登録順で選ぶ", () => {
    for (const agent of AGENT_IDS) {
      expect(otherAgentIds(agent)).not.toContain(agent);
      expect(otherAgentIds(agent)).toHaveLength(AGENT_IDS.length - 1);
      expect(alternativeAgentId(agent)).toBe(otherAgentIds(agent)[0] ?? agent);
    }
    expect(alternativeAgentId("claude")).toBe("codex");
    expect(alternativeAgentId("codex")).toBe("claude");
  });

  // ローカルセッションは`ISSUE_DECK_AGENT`でこの語をそのままシェルへ渡す。片方だけに
  // 種別を足すと、画面で選べるのに起動で「対応していないエージェント」と断られる（または逆）
  it("シェル側（scripts/lib/agent-cli.sh）の種別・表示名と一致する", () => {
    const kinds = runAgentCli('printf "%s\\n" "${AGENT_CLI_KINDS[@]}"').trim().split("\n");
    expect(kinds).toEqual([...AGENT_IDS]);
    for (const agent of AGENT_IDS) {
      expect(runAgentCli(`agent_cli_display_name ${agent}`)).toBe(agentToolLabel(agent));
    }
  });
});
