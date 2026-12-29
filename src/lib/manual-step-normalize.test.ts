import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/dispatch/installation-token", () => ({ resolveInstallationToken: vi.fn() }));
vi.mock("@/lib/github/sync-issues", () => ({ upsertIssueAndGetDisplay: vi.fn() }));
vi.mock("@/lib/claude/request", () => ({ getAppAiToken: vi.fn(), callClaudeMessages: vi.fn() }));

import { hasBlockingFindings, isSafeNormalization } from "@/lib/manual-step-normalize";

function templateBody(): string {
  const lines = readFileSync(
    join(process.cwd(), "docs/multi-agent/manual-step-body-template.md"),
    "utf8",
  ).split("\n");
  const start = lines.findIndex((line) => line.startsWith("````markdown"));
  const end = lines.findIndex((line, index) => index > start && line === "````");
  return lines.slice(start + 1, end).join("\n");
}

const fence = "```";
const messy = `手順

- DeskMiniで実行
  ${fence}bash
  echo hello
  ${fence}
`;

describe("hasBlockingFindings", () => {
  it("雛形は通り、崩れた本文は指摘される", () => {
    expect(hasBlockingFindings(templateBody(), "guchi-apps/x")).toBe(false);
    expect(hasBlockingFindings(messy, "guchi-apps/x")).toBe(true);
  });

  // 事前記載の不足（#4521）はwarningなので、本文の自動書き換えを起動しない
  it("前提条件のデバイス行が無いだけの本文は書き換え対象にしない", () => {
    const body = templateBody().replace(/- 実行するデバイス: .*\n/, "");
    expect(hasBlockingFindings(body, "guchi-apps/x")).toBe(false);
  });
});

describe("isSafeNormalization", () => {
  const before = (command: string, device = "DeskMini") => `## やること

- [ ] （${device}）手順
  ${fence}bash
  ${command}
  ${fence}
`;

  it("元に無かった「前提はなし」が増える整形は拒否する（#6600）", () => {
    const none = "## 前提条件\n\n- 先に完了している必要があるIssue・PR: なし\n\n";
    const unknown = "## 前提条件\n\n- 先に完了している必要があるIssue・PR: 未記載\n\n";
    expect(isSafeNormalization(before("echo a"), none + before("echo a"))).toBe(false);
    expect(isSafeNormalization(before("echo a"), unknown + before("echo a"))).toBe(true);
    expect(isSafeNormalization(none + before("echo a"), none + before("echo a"))).toBe(true);
  });

  it("コマンドが同じなら通る", () => {
    expect(isSafeNormalization(before("echo a"), before("echo a"))).toBe(true);
  });

  it("コマンドが書き換わったら拒否する", () => {
    expect(isSafeNormalization(before("echo a"), before("echo b"))).toBe(false);
  });

  it("コマンドが増えたら拒否する", () => {
    expect(isSafeNormalization(before("echo a"), `${before("echo a")}\n${before("rm -rf x")}`)).toBe(
      false,
    );
  });

  it("読めていた手順の端末が付け替わったら拒否する", () => {
    expect(isSafeNormalization(before("echo a", "VPS"), before("echo a", "DeskMini"))).toBe(false);
  });

  it("端末が読めなかった手順に端末が付くのは許す", () => {
    const unreadable = `- [ ] 手順\n  ${fence}bash\n  echo a\n  ${fence}\n`;
    expect(isSafeNormalization(unreadable, before("echo a"))).toBe(true);
  });
});
