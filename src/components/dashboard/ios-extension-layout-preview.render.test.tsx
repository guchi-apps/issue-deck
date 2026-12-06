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
});
