import { describe, expect, it } from "vitest";

import { checkIssueLabelsCallerTag, isPublishPullRequest, parsePublishVersionCaller, parsePublishVersionSettings, supportsPublishFlow } from "@/lib/publish-flow/branch";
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
    expect(isPublishPullRequest(pr("guchi-apps/vps"))).toBe(false);
  });
});

describe("parsePublishVersionSettings（#5919）", () => {
  it("callerの`with:`から版ファイルと読み方を読む", () => {
    const text = "    with:\n      branch: x\n      version-file: frontend/package.json\n      version-query: \".version\"\n";
    expect(parsePublishVersionSettings(text)).toEqual({ versionFile: "frontend/package.json", versionQuery: ".version" });
  });

  it("書かれていない・読めないときは既定値", () => {
    expect(parsePublishVersionSettings("    with:\n      branch: x\n")).toEqual({ versionFile: "package.json", versionQuery: ".version" });
    expect(parsePublishVersionSettings(null)).toEqual({ versionFile: "package.json", versionQuery: ".version" });
  });
});

describe("checkIssueLabelsCallerTag（#5919）", () => {
  const caller = (ref: string) => `jobs:\n  labels:\n    uses: guchi-apps/issue-deck/.github/workflows/reusable-issue-labels.yml@${ref}\n`;

  it("v57より古いタグは理由を返す", () => {
    expect(checkIssueLabelsCallerTag(caller("workflows/v56"))).toContain("workflows/v56");
  });

  it("v57以上・タグ以外の参照・ローカル参照・callerが無いときは判定しない", () => {
    expect(checkIssueLabelsCallerTag(caller("workflows/v57"))).toBeNull();
    expect(checkIssueLabelsCallerTag(caller("workflows/v120"))).toBeNull();
    expect(checkIssueLabelsCallerTag(caller("main"))).toBeNull();
    expect(checkIssueLabelsCallerTag("    uses: ./.github/workflows/reusable-issue-labels.yml\n")).toBeNull();
    expect(checkIssueLabelsCallerTag(null)).toBeNull();
  });
});

describe("supportsPublishFlow（#6427）", () => {
  it("一覧へ足さなくても、新しく立ち上げたリポジトリは対象", () => {
    expect(supportsPublishFlow("guchi-apps/brand-new-app")).toBe(true);
  });

  it("リリース経路の無いもの・稼働確認できないもの・公開停止中・他のownerは対象外", () => {
    for (const name of ["guchi-apps/vps", "guchi-apps/docs", "guchi-apps/kakitori", "guchi-apps/pi0w", "guchi-apps/solitaire", "someone/app"]) {
      expect(supportsPublishFlow(name)).toBe(false);
    }
  });
});
