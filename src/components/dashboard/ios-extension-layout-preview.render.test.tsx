// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { IosExtensionLayoutPreview } from "@/components/dashboard/ios-extension-layout-preview";
import { detectExtensions, groupIosExtensionFeatures } from "@/lib/ios-extensions";

const SOURCE = `struct UsageWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "u") {}
      .configurationDisplayName("サブスク枠")
      .supportedFamilies([.systemSmall, .accessoryRectangular])
  }
}`;
const feature = groupIosExtensionFeatures(detectExtensions([{ path: "W/UsageWidget.swift", source: SOURCE }]))[0];

afterEach(cleanup);

describe("IosExtensionLayoutPreview", () => {
  it("図が無いときは置ける画面ごとに名前とサイズの枠を描く", () => {
    render(<IosExtensionLayoutPreview feature={feature} preview={null} />);
    expect(screen.getByText("ホーム画面（小）")).toBeTruthy();
    expect(screen.getByText("ロック画面（横長）")).toBeTruthy();
    expect(screen.getAllByText("サブスク枠")).toHaveLength(2);
  });

  it("図があれば部品と、形ごとの説明文を出す", () => {
    render(
      <IosExtensionLayoutPreview
        feature={feature}
        preview={{
          summary: "",
          surfaces: [
            { surface: "systemSmall", text: "週の使用率", blocks: [{ type: "row", label: "Claude", value: "38%", percent: null }] },
          ],
        }}
      />,
    );
    expect(screen.getByText("38%")).toBeTruthy();
    expect(screen.getByText(/週の使用率/)).toBeTruthy();
  });

  it("タップ先は3状態で出し分け、Watch向けはウォッチの画面として描く（#6057）", () => {
    const surfaces = [{ surface: "systemSmall" as const, text: "", blocks: [{ type: "text" as const, label: "x", value: "", percent: null }] }];
    const { rerender } = render(<IosExtensionLayoutPreview feature={feature} preview={{ summary: "", surfaces }} />);
    expect(screen.getByText(/「作り直す」で表示されます/)).toBeTruthy();
    expect(screen.queryByText("タップ先: 未検出")).toBeNull();

    rerender(<IosExtensionLayoutPreview feature={feature} preview={{ summary: "", surfaces, tap: null }} />);
    expect(screen.getByText("タップ先: 未検出")).toBeTruthy();

    const tap = { screen: "AI使用量", url: "", blocks: [{ type: "row" as const, label: "週間", value: "38%", percent: null }] };
    rerender(<IosExtensionLayoutPreview feature={feature} preview={{ summary: "", surfaces, tap }} />);
    expect(screen.getByTestId("tap-destination").textContent).toContain("38%");
    expect(screen.getByText(/アプリの画面（AIによる推定/)).toBeTruthy();

    const watch = groupIosExtensionFeatures(detectExtensions([{ path: "Watch/Comp.swift", source: SOURCE }]))[0];
    rerender(<IosExtensionLayoutPreview feature={watch} preview={{ summary: "", surfaces, tap }} />);
    expect(screen.getByText(/ウォッチアプリの画面/)).toBeTruthy();
  });

  it("Macで描画した画像があるサイズは実物の比で画像を置き、無いサイズは従来の図にする（#6025）", () => {
    render(
      <IosExtensionLayoutPreview
        feature={feature}
        preview={null}
        snapshots={{
          images: { systemSmall: { url: "/api/repositories/ios-extensions/snapshots/abc", width: 474, height: 474 } },
          commitSha: "a".repeat(40),
          capturedAt: "2026-12-06T00:00:00.000Z",
          stale: false,
        }}
      />,
    );
    const image = screen.getByRole("img", { name: "サブスク枠（小）の実際の表示" }) as HTMLImageElement;
    expect(image.getAttribute("src")).toBe("/api/repositories/ios-extensions/snapshots/abc");
    // 158pt × (256px / 393pt) ≒ 103px
    expect(image.style.width).toBe("103px");
    // ロック画面（横長）は画像が無いので名前の枠のまま
    expect(screen.getAllByText("サブスク枠")).toHaveLength(1);
  });
});
