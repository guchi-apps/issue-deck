import { describe, expect, it } from "vitest";

import { categorizeChangedFile, isIosVersionLinesOnlyPatch, readVersionFromText } from "@/lib/release-version-files";

const RULES = { versionFile: "package.json" };

describe("差分の分類", () => {
  it("版・ロック・更新履歴・iOS・依存関係を分ける", () => {
    expect(categorizeChangedFile("package.json", RULES)).toBe("version");
    expect(categorizeChangedFile("package-lock.json", RULES)).toBe("version");
    expect(categorizeChangedFile(".github/release-notes.md", RULES)).toBe("changelog");
    expect(categorizeChangedFile("src/data/changelog.ts", RULES)).toBe("changelog");
    expect(categorizeChangedFile("ios/App/Info.plist", RULES)).toBe("ios_version");
    expect(categorizeChangedFile("pnpm-lock.yaml", RULES)).toBe("dependency");
    expect(categorizeChangedFile("src/index.ts", RULES)).toBe("other");
  });

  it("サブディレクトリの版ファイルでは、その階層のロックだけを版として扱う", () => {
    const rules = { versionFile: "frontend/package.json" };
    expect(categorizeChangedFile("frontend/package-lock.json", rules)).toBe("version");
    expect(categorizeChangedFile("package-lock.json", rules)).toBe("other");
  });
});

describe("版の読み取り", () => {
  it("jsonの版を単純な経路で読み、読めなければnull", () => {
    expect(readVersionFromText('{"version":"2.14.0"}', ".version")).toBe("2.14.0");
    expect(readVersionFromText('{"app":{"version":"v1.2.3"}}', ".app.version")).toBe("1.2.3");
    expect(readVersionFromText('{"version":"x"}', ".version")).toBeNull();
    expect(readVersionFromText("not json", ".version")).toBeNull();
    expect(readVersionFromText('{"version":"1.0.0"}', ".version | tostring")).toBeNull();
    expect(readVersionFromText(null, ".version")).toBeNull();
  });
});

describe("isIosVersionLinesOnlyPatch", () => {
  const line = (sign: "+" | "-" | " ", v: string) => `${sign}\t\t\t\tMARKETING_VERSION = ${v};`;
  const patch = (extra: string[] = []) =>
    ["@@ -10,4 +10,4 @@", " \t\t\t\tFOO = bar;", line("-", "8.66.0"), line("+", "8.67.0"), ...extra, "@@ -50,3 +50,3 @@", line("-", "8.66.0"), line("+", "8.67.0")].join("\n");

  it("予約済みの版へのMARKETING_VERSIONの書き換えだけなら真（#4744と同じ差分）", () => {
    expect(isIosVersionLinesOnlyPatch(patch(), "8.67.0")).toBe(true);
  });
  it("別の版への書き換えは偽", () => {
    expect(isIosVersionLinesOnlyPatch(patch(), "8.68.0")).toBe(false);
  });
  it("他の行も変わっていれば偽", () => {
    expect(isIosVersionLinesOnlyPatch(patch(["-\t\t\t\tFOO = bar;", "+\t\t\t\tFOO = baz;"]), "8.67.0")).toBe(false);
  });
  it("patchが無ければ偽", () => {
    expect(isIosVersionLinesOnlyPatch(undefined, "8.67.0")).toBe(false);
  });
});
