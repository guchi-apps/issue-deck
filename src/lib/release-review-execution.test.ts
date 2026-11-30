import { describe, expect, it } from "vitest";

import {
  describeReleaseReviewEffectiveHosts,
  pickReleaseReviewTargetHost,
  readReleaseReviewTarget,
  releaseReviewModelPatch,
  releaseReviewModelValue,
} from "./release-review-execution";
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

describe("全体レビューのモデルの選択値（#5754）", () => {
  const models = { claudeModel: "opus", codexModel: "gpt-6.2-sol" } as const;

  it("担当に対応するモデルを1つの値にする", () => {
    expect(releaseReviewModelValue({ agent: "inherit", ...models })).toBe("inherit");
    expect(releaseReviewModelValue({ agent: "claude", ...models })).toBe("claude:opus");
    expect(releaseReviewModelValue({ agent: "codex", ...models })).toBe("codex:gpt-6.2-sol");
  });

  it("選んだ値から、担当と選んだ側のモデルだけを保存する", () => {
    expect(releaseReviewModelPatch("inherit")).toEqual({ agent: "inherit" });
    expect(releaseReviewModelPatch("claude:fable")).toEqual({ agent: "claude", claudeModel: "fable" });
    expect(releaseReviewModelPatch("codex:gpt-6-luna")).toEqual({ agent: "codex", codexModel: "gpt-6-luna" });
  });

  it("読めない値は保存しない", () => {
    expect(releaseReviewModelPatch("")).toBeNull();
    expect(releaseReviewModelPatch("claude:haiku")).toBeNull();
    expect(releaseReviewModelPatch("codex:opus")).toBeNull();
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

describe("describeReleaseReviewEffectiveHosts", () => {
  const subpc = { name: "subpc", label: "DeskMini", online: true, verify: true, review: true, codex: true };
  const mac = { name: "macmini", label: "Mac mini", online: true, verify: true, review: true, codex: true };
  const setting = { host: "macmini", hostFallback: true };

  it("指定ホストが適格ならそのまま出す", () => {
    expect(describeReleaseReviewEffectiveHosts({ hosts: [subpc, mac], setting, agent: "claude" })).toEqual({
      verify: "Mac mini",
      review: "Mac mini",
    });
  });

  it("オンラインでも担当に対応しないホストは実効にしない", () => {
    const result = describeReleaseReviewEffectiveHosts({
      hosts: [subpc, { ...mac, codex: false }],
      setting: { host: "macmini", hostFallback: false },
      agent: "codex",
    });
    expect(result.verify).toBe("Mac mini");
    expect(result.review).toBe("実行しない（Mac miniはCodexに未対応のため、失敗として記録）");
  });

  it("フォールバック先と理由を出し、全体レビューは統合検証のホストで続ける", () => {
    expect(
      describeReleaseReviewEffectiveHosts({ hosts: [subpc, { ...mac, verify: false }], setting, agent: "claude" }),
    ).toEqual({ verify: "DeskMini（Mac miniは統合検証に未対応のため）", review: "DeskMini（統合検証と同じホスト）" });
  });

  it("自動でも適格なホストが無ければ実行しないと出す", () => {
    const result = describeReleaseReviewEffectiveHosts({
      hosts: [{ ...subpc, review: false }],
      setting: { host: "auto", hostFallback: true },
      agent: "claude",
    });
    expect(result).toEqual({ verify: "DeskMini（自動）", review: "実行しない（実行できるホストがないため、失敗として記録）" });
  });
});
