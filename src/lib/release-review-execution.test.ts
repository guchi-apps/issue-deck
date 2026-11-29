import { describe, expect, it } from "vitest";

import { pickReleaseReviewTargetHost, readReleaseReviewTarget } from "./release-review-execution";
import { resolveReleaseReviewAssignee } from "./release-review-assignee";

describe("readReleaseReviewTarget", () => {
  it("未設定・不正値は従来どおりの既定へ倒す", () => {
    expect(readReleaseReviewTarget(null)).toEqual({
      agent: "inherit",
      claudeModel: "sonnet",
      codexModel: "gpt-6.1-terra",
      host: "auto",
      hostFallback: true,
    });
    expect(readReleaseReviewTarget({ releaseReviewAgent: "x", releaseReviewHost: "a b", releaseReviewClaudeModel: "haiku" })).toMatchObject({
      agent: "inherit",
      host: "auto",
      claudeModel: "sonnet",
    });
  });
});

describe("pickReleaseReviewTargetHost", () => {
  const eligible = ["subpc", "macmini"];

  it("自動なら表示順の先頭", () => {
    expect(pickReleaseReviewTargetHost({ eligibleHosts: eligible, setting: { host: "auto", hostFallback: true } })).toEqual({ host: "subpc" });
  });

  it("設定のホストが適格ならそれを選ぶ", () => {
    expect(pickReleaseReviewTargetHost({ eligibleHosts: eligible, setting: { host: "macmini", hostFallback: true } })).toEqual({ host: "macmini" });
  });

  it("統合検証の実行ホスト（証跡のある場所）を設定より優先する", () => {
    expect(
      pickReleaseReviewTargetHost({ eligibleHosts: eligible, setting: { host: "macmini", hostFallback: true }, preferredHost: "subpc" }),
    ).toEqual({ host: "subpc" });
  });

  it("設定のホストが不適格なら、フォールバックありは先頭・なしは理由付きnull", () => {
    expect(pickReleaseReviewTargetHost({ eligibleHosts: ["subpc"], setting: { host: "macmini", hostFallback: true } })).toEqual({ host: "subpc" });
    const picked = pickReleaseReviewTargetHost({ eligibleHosts: ["subpc"], setting: { host: "macmini", hostFallback: false } });
    expect(picked.host).toBeNull();
    expect("reason" in picked && picked.reason).toContain("Mac mini");
  });

  it("適格なホストが無ければ理由なしのnull（従来の文言を使う）", () => {
    expect(pickReleaseReviewTargetHost({ eligibleHosts: [], setting: { host: "auto", hostFallback: true } })).toEqual({ host: null, reason: "" });
  });
});

describe("resolveReleaseReviewAssignee（本番レビューの担当設定 #5721）", () => {
  it("担当を明示したら、アプリ内AIの設定より優先する", () => {
    expect(
      resolveReleaseReviewAssignee({ appAiModelReasoning: "claude-opus-5-5", releaseReviewAgent: "codex", releaseReviewCodexModel: "gpt-6.2-sol" }),
    ).toMatchObject({ agent: "codex", codexModel: "gpt-6.2-sol", claudeModel: null });
    expect(
      resolveReleaseReviewAssignee({ appAiModelReasoning: "gpt-6.2-sol", releaseReviewAgent: "claude", releaseReviewClaudeModel: "opus" }),
    ).toMatchObject({ agent: "claude", claudeModel: "opus", codexModel: null });
  });

  it("inheritなら従来どおりアプリ内AI（推論）に従う", () => {
    expect(resolveReleaseReviewAssignee({ appAiModelReasoning: "gpt-6.2-sol", releaseReviewAgent: "inherit" }).agent).toBe("codex");
  });
});
