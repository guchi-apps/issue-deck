import { describe, expect, it, vi } from "vitest";

import { withDeepSeekReviewer } from "@/lib/dispatch/release-review-jobs";
import {
  parseReviewDeepSeekModel,
  parseReviewDeepSeekTargets,
  readReviewDeepSeekSetting,
  reviewDeepSeekModelFor,
  serializeReviewDeepSeekTargets,
} from "@/lib/review-deepseek";
import { resolveReviewDeepSeekModel } from "@/lib/review-deepseek-server";

vi.mock("@/lib/db", () => ({ db: {} }));

describe("公開リポジトリのレビューの設定（#6290）", () => {
  it("知っているモデルだけを通し、「使わない」はDeepSeekを使わない", () => {
    expect(parseReviewDeepSeekModel("deepseek-v4-pro")).toBe("deepseek-v4-pro");
    expect(parseReviewDeepSeekModel("deepseek-flash")).toBe("deepseek-flash");
    expect(parseReviewDeepSeekModel("off")).toBeNull();
    expect(parseReviewDeepSeekModel("opus")).toBeNull();
    expect(parseReviewDeepSeekModel(null)).toBeNull();
  });

  it("対象は配列・カンマ区切りのどちらでも読み、選択肢の順に揃え、知らない語は拒む", () => {
    expect(parseReviewDeepSeekTargets("release_review,plan_review")).toEqual(["plan_review", "release_review"]);
    expect(parseReviewDeepSeekTargets(["code_review", "code_review"])).toEqual(["code_review"]);
    expect(parseReviewDeepSeekTargets("")).toEqual([]);
    expect(parseReviewDeepSeekTargets(["plan_review", "implementation"])).toBeNull();
    expect(serializeReviewDeepSeekTargets(["plan_review", "release_review"])).toBe("plan_review,release_review");
  });

  it("行が無い・壊れた値は「使わない」として読む", () => {
    expect(readReviewDeepSeekSetting(null).model).toBe("off");
    expect(readReviewDeepSeekSetting({ reviewDeepSeekModel: "bogus", reviewDeepSeekTargets: "x" })).toEqual({
      model: "off",
      targets: ["plan_review", "code_review"],
    });
  });

  it("対象に選んだレビューだけDeepSeekのモデルを返す", () => {
    const setting = { model: "deepseek-flash" as const, targets: ["plan_review" as const] };
    expect(reviewDeepSeekModelFor(setting, "plan_review")).toBe("deepseek-flash");
    expect(reviewDeepSeekModelFor(setting, "code_review")).toBeNull();
    expect(reviewDeepSeekModelFor({ model: "off", targets: ["plan_review"] }, "plan_review")).toBeNull();
  });
});

describe("resolveReviewDeepSeekModel", () => {
  const on = async () => ({ model: "deepseek-v4-pro" as const, targets: ["plan_review" as const] });

  it("公開リポジトリならモデル、非公開ならnull", async () => {
    expect(await resolveReviewDeepSeekModel("plan_review", "o/a", { readSetting: on, isPublic: async () => true })).toBe(
      "deepseek-v4-pro",
    );
    expect(
      await resolveReviewDeepSeekModel("plan_review", "o/a", { readSetting: on, isPublic: async () => false }),
    ).toBeNull();
  });

  it("対象外のレビュー・設定を読めないときは公開の確認もしない", async () => {
    const isPublic = vi.fn(async () => true);
    expect(await resolveReviewDeepSeekModel("code_review", "o/a", { readSetting: on, isPublic })).toBeNull();
    expect(
      await resolveReviewDeepSeekModel("plan_review", "o/a", {
        readSetting: async () => {
          throw new Error("db down");
        },
        isPublic,
      }),
    ).toBeNull();
    expect(isPublic).not.toHaveBeenCalled();
  });
});

describe("withDeepSeekReviewer（全体レビュー）", () => {
  const codex = { agent: "codex" as const, appModel: "gpt-6.2-sol" as never, claudeModel: null, codexModel: "gpt-6.2-sol" as never };

  it("DeepSeekの回は担当をClaude Codeにし、戻し先のCodexのモデルを残す", () => {
    expect(withDeepSeekReviewer(codex, "deepseek-flash")).toMatchObject({
      agent: "claude",
      claudeModel: "sonnet",
      codexModel: "gpt-6.2-sol",
    });
  });

  it("Claudeの担当・DeepSeekを使わない回はそのまま", () => {
    const claude = { ...codex, agent: "claude" as const, claudeModel: "opus" as const, codexModel: null };
    expect(withDeepSeekReviewer(claude, "deepseek-flash")).toBe(claude);
    expect(withDeepSeekReviewer(codex, null)).toBe(codex);
  });
});
