import { describe, expect, it } from "vitest";
import { applyPublicationCiDisplay } from "@/lib/pull-request-publication";
import type { PullRequestSummary } from "@/types/pull-request";

const check = (name: string, conclusion: string | null, status = "completed") => ({
  name, status, conclusion, startedAt: null, completedAt: null, htmlUrl: null, runId: null,
});
const tag = check("version-tag-check", "failure");
const make = (checks: ReturnType<typeof check>[], beforeVersionBump = true) => ({
  ciState: "failure", ciChecks: checks,
  publication: { status: "running", reason: null, reasonKind: null, beforeVersionBump },
}) as PullRequestSummary;

describe("公開PRのCI表示", () => {
  it("版上げ前の版タグ検査だけを除いて集約し、内訳を残す", () => {
    const pr = make([tag, check("build", "success")]);
    applyPublicationCiDisplay(pr);
    expect(pr.ciState).toBe("success");
    expect(pr.ciChecks).toHaveLength(2);
  });
  it("版上げ後と他の検査の失敗は失敗のまま", () => {
    const after = make([tag, check("build", "success")], false);
    const other = make([tag, check("build", "failure")]);
    applyPublicationCiDisplay(after);
    applyPublicationCiDisplay(other);
    expect(after.ciState).toBe("failure");
    expect(other.ciState).toBe("failure");
  });
  it("実行中と検査の不足を成功とみなさない", () => {
    const pending = make([tag, check("build", null, "in_progress")]);
    const alone = make([tag]);
    applyPublicationCiDisplay(pending);
    applyPublicationCiDisplay(alone);
    expect(pending.ciState).toBe("pending");
    expect(alone.ciState).toBe("unknown");
  });
  it("内訳を取得できなければ元の状態を維持する", () => {
    const pr = make([]);
    applyPublicationCiDisplay(pr);
    expect(pr.ciState).toBe("failure");
  });
});
