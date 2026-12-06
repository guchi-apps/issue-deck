import { describe, expect, it } from "vitest";

import { appEntryPointEntries, iosPreviewSourceHash, isIosPreviewStale, selectPreviewSources } from "./ios-extension-sources";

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

describe("isIosPreviewStale", () => {
  const row = { sourceHash: "new", generatedAt: new Date(2000) };

  it("走査より前に作った図は版が違えば古い", () => {
    expect(isIosPreviewStale(row, { sourceHash: "changed", startedAt: 3000 })).toBe(true);
    expect(isIosPreviewStale(row, { sourceHash: "new", startedAt: 3000 })).toBe(false);
  });

  it("走査より後に作った図は、キャッシュした版と違っても古いとしない", () => {
    expect(isIosPreviewStale(row, { sourceHash: "old", startedAt: 1000 })).toBe(false);
  });
});

describe("appEntryPointEntries（#6057）", () => {
  const blob = (path: string) => ({ path, type: "blob", sha: path });
  it("ウィジェットと別ディレクトリのApp受け口だけを、Watch／非Watchを揃えて選ぶ", () => {
    const tree = [
      blob("App/IssueDeckApp.swift"),
      blob("Watch/WatchApp.swift"),
      blob("Watch/Comp/Comp.swift"),
      blob("Tests/FooApp.swift"),
    ];
    expect(appEntryPointEntries(tree, "Watch/Comp/Comp.swift").map((e) => e.path)).toEqual(["Watch/WatchApp.swift"]);
    expect(appEntryPointEntries(tree, "W/Usage.swift").map((e) => e.path)).toEqual(["App/IssueDeckApp.swift"]);
  });
});
