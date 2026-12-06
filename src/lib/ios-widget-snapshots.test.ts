import { describe, expect, it } from "vitest";

import {
  buildIosWidgetSnapshotActiveKey,
  IOS_WIDGET_SNAPSHOT_MAX_IMAGES,
  parseIosWidgetSnapshotManifest,
  readPngSize,
} from "@/lib/ios-widget-snapshots";

const entry = (overrides: Record<string, unknown> = {}) => ({
  path: "ios/UsageWidget/UsageWidget.swift",
  widget: "SubscriptionUsageWidget",
  surface: "systemSmall",
  file: "SubscriptionUsageWidget-systemSmall.png",
  width: 474,
  height: 474,
  ...overrides,
});

/** 幅・高さだけを持つ最小のPNGの頭（シグネチャ＋IHDR） */
function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

describe("parseIosWidgetSnapshotManifest", () => {
  it("取り決めどおりの項目を読む", () => {
    const result = parseIosWidgetSnapshotManifest({ version: 1, snapshots: [entry(), entry({ surface: "accessoryRectangular", file: "a.png" })] });
    expect(result).toEqual({
      ok: true,
      entries: [
        entry(),
        entry({ surface: "accessoryRectangular", file: "a.png" }),
      ],
    });
  });

  it("リポジトリの外を指すパス・出力先の外を指すファイル名・知らないサイズ・Swiftでない名前は捨てる", () => {
    const result = parseIosWidgetSnapshotManifest({
      version: 1,
      snapshots: [
        entry({ path: "../etc/passwd.swift" }),
        entry({ path: "/abs/Widget.swift" }),
        entry({ path: "ios/Widget.m" }),
        entry({ file: "../x.png" }),
        entry({ file: "x.jpg" }),
        entry({ surface: "systemHuge" }),
        entry({ widget: "Foo Bar" }),
        entry({ width: 0 }),
        entry({ height: 99999 }),
        entry({ surface: "systemMedium", file: "ok.png" }),
      ],
    });
    expect(result.ok && result.entries.map((item) => item.file)).toEqual(["ok.png"]);
  });

  it("同じ機能・サイズが重なれば先を採る", () => {
    const result = parseIosWidgetSnapshotManifest({ version: 1, snapshots: [entry(), entry({ file: "second.png" })] });
    expect(result.ok && result.entries.map((item) => item.file)).toEqual(["SubscriptionUsageWidget-systemSmall.png"]);
  });

  it("版・形が違う、使える項目が無い、多すぎるときは理由を返す", () => {
    expect(parseIosWidgetSnapshotManifest(null).ok).toBe(false);
    expect(parseIosWidgetSnapshotManifest({ version: 2, snapshots: [entry()] })).toMatchObject({ ok: false, error: expect.stringContaining("version") });
    expect(parseIosWidgetSnapshotManifest({ version: 1, snapshots: [entry({ surface: "x" })] })).toMatchObject({ ok: false });
    const many = Array.from({ length: IOS_WIDGET_SNAPSHOT_MAX_IMAGES + 1 }, (_, i) => entry({ file: `f${i}.png` }));
    expect(parseIosWidgetSnapshotManifest({ version: 1, snapshots: many })).toMatchObject({ ok: false, error: expect.stringContaining("多すぎ") });
  });
});

describe("readPngSize", () => {
  it("IHDRの幅・高さを読む", () => {
    expect(readPngSize(pngHeader(1014, 474))).toEqual({ width: 1014, height: 474 });
  });

  it("PNGでなければnull", () => {
    expect(readPngSize(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBeNull();
    expect(readPngSize(new Uint8Array(4))).toBeNull();
  });
});

describe("buildIosWidgetSnapshotActiveKey", () => {
  it("リポジトリごとに1件へ絞る鍵", () => {
    expect(buildIosWidgetSnapshotActiveKey("guchi-apps/issue-deck")).toBe("ios_widget_snapshot:guchi-apps/issue-deck");
  });
});
