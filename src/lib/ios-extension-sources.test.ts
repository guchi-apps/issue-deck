import { describe, expect, it } from "vitest";

import { iosPreviewSourceHash, selectPreviewSources } from "./ios-extension-sources";

describe("selectPreviewSources", () => {
  const files = [
    { path: "W/Unrelated.swift", source: "struct Unrelated {}" },
    { path: "W/View.swift", source: "struct GarbageView {}" },
    { path: "W/Widget.swift", source: "struct G: Widget { GarbageView() }" },
  ];

  it("ウィジェットのファイル、参照している型のファイル、残りの順に選ぶ", () => {
    expect(selectPreviewSources(files, "W/Widget.swift").map((file) => file.path)).toEqual([
      "W/Widget.swift",
      "W/View.swift",
      "W/Unrelated.swift",
    ]);
  });

  it("上限で打ち切る", () => {
    expect(selectPreviewSources(files, "W/Widget.swift", 10)).toEqual([
      { path: "W/Widget.swift", source: "struct G: " },
    ]);
  });
});

describe("iosPreviewSourceHash", () => {
  it("同じディレクトリのSwiftが変わったときだけ変わる", () => {
    const tree = [
      { path: "W/a.swift", type: "blob", sha: "1" },
      { path: "Other/b.swift", type: "blob", sha: "2" },
    ];
    const base = iosPreviewSourceHash(tree, "W/a.swift");
    expect(iosPreviewSourceHash([tree[0], { ...tree[1], sha: "9" }], "W/a.swift")).toBe(base);
    expect(iosPreviewSourceHash([{ ...tree[0], sha: "9" }, tree[1]], "W/a.swift")).not.toBe(base);
  });
});
