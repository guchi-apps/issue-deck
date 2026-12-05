import { describe, expect, it } from "vitest";

import { isPublishPullRequest, parsePublishVersionCaller } from "@/lib/publish-flow/branch";

describe("parsePublishVersionCaller（#5886）", () => {
  it("同じリポジトリの本体を呼ぶcaller（issue-deck自身）", () => {
    expect(parsePublishVersionCaller("jobs:\n  bump:\n    uses: ./.github/workflows/reusable-release-flow-version.yml\n")).toEqual({ kind: "local" });
  });

  it("タグ参照のcallerは、参照先のリポジトリとrefを返す", () => {
    const text = "jobs:\n  bump:\n    uses: guchi-apps/issue-deck/.github/workflows/reusable-release-flow-version.yml@workflows/v57 # 共有\n";
    expect(parsePublishVersionCaller(text)).toEqual({ kind: "remote", repository: "guchi-apps/issue-deck", ref: "workflows/v57" });
  });

  it("本体を呼んでいない・コメントに書いただけのものは呼んでいない扱い", () => {
    expect(parsePublishVersionCaller("# uses: ./.github/workflows/reusable-release-flow-version.yml\njobs:\n  bump:\n    uses: ./.github/workflows/other.yml\n")).toEqual({ kind: "none" });
  });
});

describe("isPublishPullRequest（#5922）", () => {
  const pr = (repositoryFullName: string) => ({ repositoryFullName, baseRef: "main", headRef: "release/5" });

  it("新方式の対象でないリポジトリの release/<番号> は公開PRにしない", () => {
    expect(isPublishPullRequest(pr("guchi-apps/issue-deck"))).toBe(true);
    expect(isPublishPullRequest(pr("guchi-apps/other"))).toBe(false);
  });
});
