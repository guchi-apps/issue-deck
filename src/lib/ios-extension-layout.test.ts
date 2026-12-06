import { describe, expect, it } from "vitest";

import { iosFeatureSlots, parseIosWidgetPreview } from "./ios-extension-layout";
import { detectExtensions, groupIosExtensionFeatures } from "./ios-extensions";

function feature(path: string, families: string) {
  const source = `struct W: Widget {\n var body: some WidgetConfiguration { StaticConfiguration(kind: "w") {}\n ${families} }\n}`;
  return groupIosExtensionFeatures(detectExtensions([{ path, source }]))[0];
}

describe("iosFeatureSlots", () => {
  it("systemはホーム画面、accessoryはロック画面に置く", () => {
    const { slots, estimated } = iosFeatureSlots(
      feature("W/W.swift", ".supportedFamilies([.accessoryRectangular, .systemMedium, .systemSmall])"),
    );
    expect(slots.map((slot) => `${slot.screen}:${slot.surface}`)).toEqual([
      "home:systemSmall",
      "home:systemMedium",
      "lock:accessoryRectangular",
    ]);
    expect(estimated).toBe(false);
  });

  it("WatchのパスはロックではなくApple Watchの図へ回す", () => {
    const { slots } = iosFeatureSlots(feature("ios/AppWatchWidget/W.swift", ".supportedFamilies([.accessoryCircular])"));
    expect(slots).toEqual([{ screen: "watch", surface: "accessoryCircular" }]);
  });

  it("Watchで対応サイズの指定が無ければaccessoryで描く", () => {
    const { slots, estimated } = iosFeatureSlots(feature("ios/AppWatchWidget/W.swift", ""));
    expect(slots).toEqual([{ screen: "watch", surface: "accessoryRectangular" }]);
    expect(estimated).toBe(true);
  });

  it("対応サイズの指定が無ければ代表の形で描き、推定とする", () => {
    const { slots, estimated } = iosFeatureSlots(feature("W.swift", ""));
    expect(slots.map((slot) => slot.surface)).toEqual(["systemSmall", "systemMedium", "systemLarge"]);
    expect(estimated).toBe(true);
  });
});

describe("parseIosWidgetPreview", () => {
  it("知らない形・部品を捨てて、塗りを0〜100に収める", () => {
    const preview = parseIosWidgetPreview({
      summary: "残量",
      surfaces: [
        { surface: "systemSmall", text: "残量", blocks: [{ type: "bar", percent: 140 }, { type: "html" }] },
        { surface: "unknown", blocks: [{ type: "text" }] },
      ],
    });
    expect(preview?.surfaces).toHaveLength(1);
    expect(preview?.surfaces[0].blocks).toEqual([{ type: "bar", label: "", value: "", percent: 100 }]);
  });

  it("tapは未生成（キー無し）・検出なし（null）・ありの3状態を区別する（#6057）", () => {
    const base = { surfaces: [{ surface: "systemSmall", text: "", blocks: [{ type: "text", label: "a" }] }] };
    expect("tap" in parseIosWidgetPreview(base)!).toBe(false);
    expect(parseIosWidgetPreview({ ...base, tap: null })?.tap).toBeNull();
    // 画面名・部品が無ければ使えないので検出なし扱い
    expect(parseIosWidgetPreview({ ...base, tap: { screen: "", url: "", blocks: [] } })?.tap).toBeNull();
    expect(
      parseIosWidgetPreview({ ...base, tap: { screen: "AI使用量", url: "issuedeck://usage", blocks: [{ type: "bar", percent: 50 }] } })?.tap,
    ).toEqual({ screen: "AI使用量", url: "issuedeck://usage", blocks: [{ type: "bar", label: "", value: "", percent: 50 }] });
  });

  it("使える図が無ければnull", () => {
    expect(parseIosWidgetPreview({ surfaces: [] })).toBeNull();
    expect(parseIosWidgetPreview("x")).toBeNull();
  });
});
