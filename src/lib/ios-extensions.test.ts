import { describe, expect, it } from "vitest";

import {
  buildIosExtensionIssue,
  iosExtensionIssueLabels,
  detectExtensions,
  detectExtensionsInSource,
  groupIosExtensionFeatures,
  iosPlacementLabel,
  isWatchExtensionPath,
  IOS_EXTENSION_REPOSITORY_NAMES,
  isExtensionCandidatePath, countIosExtensions
} from "./ios-extensions";

const WIDGET = `
struct TodayWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "today", provider: Provider()) { _ in Text("x") }
      .configurationDisplayName("今日の予定")
      .supportedFamilies([.systemSmall, .accessoryRectangular])
  }
}
`;

describe("detectExtensionsInSource", () => {
  it("ホーム向けとロック画面向けのファミリを両方持つウィジェットは2種類で出す", () => {
    const result = detectExtensionsInSource("W/TodayWidget.swift", WIDGET);
    expect(result.map((e) => e.kind)).toEqual(["lock-screen", "widget"]);
    expect(result[0]).toMatchObject({ name: "TodayWidget", displayName: "今日の予定" });
  });

  it("ActivityConfigurationはライブアクティビティ、ControlWidgetはコントロール", () => {
    const source = `
struct BuildActivity: Widget {
  var body: some WidgetConfiguration { ActivityConfiguration(for: A.self) { _ in Text("") } }
}
struct AirconControl: ControlWidget {
  var body: some ControlWidgetConfiguration { StaticControlConfiguration(kind: "a") { } }
}
struct Bundle: WidgetBundle { var body: some Widget { TodayWidget() } }
`;
    expect(detectExtensionsInSource("A.swift", source).map((e) => [e.kind, e.name])).toEqual([
      ["live-activity", "BuildActivity"],
      ["control", "AirconControl"],
    ]);
  });

  it("ファミリ指定の無いウィジェットはホーム画面向け", () => {
    const source = "struct Plain: Widget {\n var body: some WidgetConfiguration { EmptyWidgetConfiguration() }\n}";
    expect(detectExtensionsInSource("P.swift", source).map((e) => e.kind)).toEqual(["widget"]);
  });
});

describe("対応サイズと機能ごとのまとめ（#6014）", () => {
  it("置き場所ごとのファミリだけを持ち、説明文を読む", () => {
    const source = WIDGET.replace(".supportedFamilies", '.description("予定を出します")\n      .supportedFamilies');
    const result = detectExtensionsInSource("W/TodayWidget.swift", source);
    expect(result.map((e) => [e.kind, e.families])).toEqual([
      ["lock-screen", ["accessoryRectangular"]],
      ["widget", ["systemSmall"]],
    ]);
    expect(result[0].description).toBe("予定を出します");
  });

  it("supportedFamiliesの外（#Previewなど）の指定は数えない", () => {
    const source = `${WIDGET}\n#Preview(as: .systemLarge) { TodayWidget() }\n#Preview(as: .accessoryCircular) { TodayWidget() }\n`;
    expect(detectExtensionsInSource("W.swift", source).flatMap((e) => e.families)).toEqual([
      "accessoryRectangular",
      "systemSmall",
    ]);
  });

  it("同じ構造体は1つの機能にまとめ、別の構造体は分ける", () => {
    const other = "struct Other: Widget {\n var body: some WidgetConfiguration { EmptyWidgetConfiguration() }\n}";
    const features = groupIosExtensionFeatures(
      detectExtensions([
        { path: "W.swift", source: WIDGET },
        { path: "O.swift", source: other },
      ]),
    );
    expect(features.map((f) => [f.name, f.placements.map((p) => p.kind)])).toEqual([
      ["Other", ["widget"]],
      ["TodayWidget", ["widget", "lock-screen"]],
    ]);
  });

  it("Watchは単語として含むパスだけをApple Watch向けとする", () => {
    for (const path of ["ios/KurashioWatchWidget/C.swift", "watchOS/Widget.swift", "ios/watch-widget/C.swift"]) {
      expect(isWatchExtensionPath(path), path).toBe(true);
    }
    for (const path of ["StopwatchWidget/C.swift", "StopWatchWidget/C.swift", "Widgets/WatchlistWidget.swift", "WatchListWidget.swift", "WatchDogWidget.swift", "Widgets/WatchTowerWidget.swift"]) {
      expect(isWatchExtensionPath(path), path).toBe(false);
    }
  });

  it("WatchのパスはApple Watchと呼び、起票は選んだ置き場所をまとめる", () => {
    expect(iosPlacementLabel("lock-screen", "ios/AppWatchWidget/C.swift")).toBe("Apple Watch");
    const { title, body } = buildIosExtensionIssue({
      mode: "edit",
      repositoryFullName: "guchi-apps/aide-ios",
      kinds: ["widget", "lock-screen"],
      target: { name: "TodayWidget", displayName: "今日の予定", path: "W/TodayWidget.swift" },
      description: "3件表示にする",
    });
    expect(title).toBe("iOSウィジェット・ロック画面「今日の予定」を変更する");
    expect(body).toContain("systemSmall");
    expect(body).toContain("accessoryCircular");
  });
});

describe("detectExtensions / isExtensionCandidatePath", () => {
  it("種類の順に並べる", () => {
    const result = detectExtensions([{ path: "W.swift", source: WIDGET }]);
    expect(result.map((e) => e.kind)).toEqual(["widget", "lock-screen"]);
  });

  it("走査対象は拡張らしい名前のSwiftファイルだけ", () => {
    expect(isExtensionCandidatePath("AideWidget/TodayWidget.swift")).toBe(true);
    expect(isExtensionCandidatePath("App/Views/Home.swift")).toBe(false);
    expect(isExtensionCandidatePath("AideWidget/Info.plist")).toBe(false);
  });
});

describe("buildIosExtensionIssue（削除 #6056）", () => {
  it("削除は対象・置き場所・参照確認と配布済みへの影響を含む", () => {
    const { title, body } = buildIosExtensionIssue({
      mode: "delete",
      repositoryFullName: "guchi-apps/aide-ios",
      kinds: ["lock-screen"],
      target: { name: "TodayWidget", displayName: "今日の予定", path: "W/TodayWidget.swift" },
      description: "使わなくなった",
    });
    expect(title).toBe("iOSロック画面「今日の予定」を削除する");
    expect(body).toContain("使わなくなった");
    expect(body).toContain("`W/TodayWidget.swift`");
    expect(body).toContain("参照されていない");
    expect(body).toContain("配布済み");
  });
});

describe("buildIosExtensionIssue", () => {
  it("追加は種類別の目安を含む本文を作る", () => {
    const { title, body } = buildIosExtensionIssue({
      mode: "add",
      repositoryFullName: "guchi-apps/aide-ios",
      kinds: ["live-activity"],
      description: "ビルド進捗を出す",
    });
    expect(title).toBe("iOSライブアクティビティを追加する: ビルド進捗を出す");
    expect(body).toContain("ActivityConfiguration");
    expect(body).toContain("ios-extension-request");
  });

  it("追加のウィジェットは選んだサイズを本文と実装の目安へ書く（#6036）", () => {
    const { body } = buildIosExtensionIssue({
      mode: "add",
      repositoryFullName: "guchi-apps/morrow",
      kinds: ["widget"],
      description: "天気を出す",
      sizes: ["systemSmall", "systemExtraLargePortrait"],
    });
    expect(body).toContain("- サイズ: 小 2×2（systemSmall）、特大・縦 4×6（systemExtraLargePortrait）");
    expect(body).toContain("対応サイズ（systemSmall / systemExtraLargePortrait）");
    expect(body).toContain("iOS 27以降");
    expect(body).not.toContain("systemMedium");
  });

  it("サイズ未指定の追加は従来の小・中・大、編集とロック画面にはサイズを書かない（#6036）", () => {
    const add = buildIosExtensionIssue({ mode: "add", repositoryFullName: "a/b", kinds: ["widget"], description: "" });
    expect(add.body).toContain("対応サイズ（systemSmall / systemMedium / systemLarge）");
    expect(add.body).toContain("- サイズ: 小 2×2（systemSmall）、中 2×4（systemMedium）、大 4×4（systemLarge）");
    const lock = buildIosExtensionIssue({ mode: "add", repositoryFullName: "a/b", kinds: ["lock-screen"], description: "", sizes: ["systemSmall"] });
    expect(lock.body).not.toContain("- サイズ:");
    const edit = buildIosExtensionIssue({
      mode: "edit",
      repositoryFullName: "a/b",
      kinds: ["widget"],
      target: { name: "W", displayName: null, path: "W.swift" },
      description: "",
      sizes: ["systemSmall"],
    });
    expect(edit.body).not.toContain("- サイズ:");
  });

  it("systemExtraLargePortrait（4×6）も対応サイズとして検出する（#6036）", () => {
    const source =
      "struct Tall: Widget {\n var body: some WidgetConfiguration {\n  StaticConfiguration(kind: \"T\", provider: P()) { _ in V() }\n   .supportedFamilies([.systemExtraLargePortrait, .systemExtraLarge])\n }\n}";
    const result = detectExtensionsInSource("W/Tall.swift", source);
    expect(result.map((e) => [e.kind, e.families])).toEqual([["widget", ["systemExtraLargePortrait", "systemExtraLarge"]]]);
  });

  it("ロック画面向けと4×6の併記は、両方の置き場所を検出する（#6036）", () => {
    const source =
      "struct Mixed: Widget {\n var body: some WidgetConfiguration {\n  StaticConfiguration(kind: \"M\", provider: P()) { _ in V() }\n   .supportedFamilies([.accessoryRectangular, .systemExtraLargePortrait])\n }\n}";
    expect(detectExtensionsInSource("W/Mixed.swift", source).map((e) => [e.kind, e.families])).toEqual([
      ["lock-screen", ["accessoryRectangular"]],
      ["widget", ["systemExtraLargePortrait"]],
    ]);
  });

  it("編集は既存の拡張のパスを本文へ残す", () => {
    const { title, body } = buildIosExtensionIssue({
      mode: "edit",
      repositoryFullName: "guchi-apps/aide-ios",
      kinds: ["widget"],
      target: { name: "TodayWidget", displayName: "今日の予定", path: "W/TodayWidget.swift" },
      description: "3件表示にする",
    });
    expect(title).toBe("iOSウィジェット「今日の予定」を変更する");
    expect(body).toContain("`W/TodayWidget.swift`");
  });

  it("画像だけを添付したときはタイトルへ画像記法を入れない", () => {
    const image = "![image.png](https://example.com/api/issues/images/a.png)";
    const only = buildIosExtensionIssue({ mode: "add", repositoryFullName: "guchi-apps/aide-ios", kinds: ["widget"], description: image });
    expect(only.title).toBe("iOSウィジェットを追加する");
    expect(only.body).toContain(image);
    const withText = buildIosExtensionIssue({ mode: "add", repositoryFullName: "guchi-apps/aide-ios", kinds: ["widget"], description: `天気を出す\n\n${image}` });
    expect(withText.title).toBe("iOSウィジェットを追加する: 天気を出す");
  });
});

describe("Apple Watchの種類（#6043）", () => {
  const base = { mode: "add" as const, repositoryFullName: "guchi-apps/kurashio", kinds: [], description: "今日の予定" };

  it("文字盤は選んだ形を定義の順で本文へ書き、Watchの目安を出す", () => {
    const { title, body } = buildIosExtensionIssue({
      ...base,
      platform: "watch",
      watchKind: "complication",
      watchShapes: ["accessoryRectangular", "accessoryCircular"],
    });
    expect(title).toBe("Apple Watchの文字盤（コンプリケーション）を追加する: 今日の予定");
    expect(body).toContain("- 種類: Apple Watchの文字盤（コンプリケーション）");
    expect(body).toContain("- 形: 丸型（accessoryCircular）、横長（accessoryRectangular）");
    expect(body).toContain("App GroupはApple Watchと共有されない");
    expect(body).toContain("Apple Watch実機");
    expect(body).not.toContain("サイズ");
  });

  it("形を指定しない文字盤は丸型・角・横長", () => {
    const { body } = buildIosExtensionIssue({ ...base, platform: "watch", watchKind: "complication" });
    expect(body).toContain("- 形: 丸型（accessoryCircular）、角（accessoryCorner）、横長（accessoryRectangular）");
  });

  it("文字盤以外は形を書かず、種類ごとの目安を出す", () => {
    const cases = [
      ["smart-stack", "RelevanceConfiguration"],
      ["live-activity", "supplementalActivityFamilies"],
      ["control", "watchOS 26以降のControl Widget"],
      ["app", "Watchアプリのターゲットを追加する"],
      ["notification", "WKUserNotificationHostingController"],
    ] as const;
    for (const [watchKind, guide] of cases) {
      const { body } = buildIosExtensionIssue({ ...base, platform: "watch", watchKind, watchShapes: ["accessoryInline"] });
      expect(body).toContain(guide);
      expect(body).not.toContain("- 形:");
    }
  });

  it("対象がiPhone・iPadなら従来と同じ本文", () => {
    const draft = { ...base, kinds: ["widget" as const] };
    expect(buildIosExtensionIssue({ ...draft, platform: "iphone", watchKind: "app" })).toEqual(buildIosExtensionIssue(draft));
  });

  it("編集ではplatformを見ない", () => {
    const draft = {
      ...base,
      mode: "edit" as const,
      kinds: ["lock-screen" as const],
      target: { name: "W", displayName: null, path: "WatchWidget/W.swift" },
    };
    expect(buildIosExtensionIssue({ ...draft, platform: "watch" })).toEqual(buildIosExtensionIssue(draft));
  });
});

describe("iosExtensionIssueLabels", () => {
  it("追加だけ「デザインを提示」を付ける（#6150）", () => {
    expect(iosExtensionIssueLabels("add")).toEqual(["50.feature", "25.artifact-required"]);
    expect(iosExtensionIssueLabels("edit")).toEqual(["50.feature"]);
    expect(iosExtensionIssueLabels("delete")).toEqual(["50.feature"]);
  });

  it("追加依頼の本文にだけ、見た目案の枠を指定する", () => {
    const base = { repositoryFullName: "guchi-apps/aide-ios", kinds: ["widget" as const], description: "" };
    expect(buildIosExtensionIssue({ ...base, mode: "add" }).body).toContain("見た目案は");
    expect(buildIosExtensionIssue({ ...base, mode: "add", platform: "watch" }).body).toContain("見た目案は");
    expect(buildIosExtensionIssue({ ...base, mode: "edit" }).body).not.toContain("見た目案は");
    expect(buildIosExtensionIssue({ ...base, mode: "delete" }).body).not.toContain("見た目案は");
  });
});

describe("IOS_EXTENSION_REPOSITORY_NAMES", () => {
  it("issue-deck自身のiOSアプリも走査の対象に含める（#4887）", () => {
    expect(IOS_EXTENSION_REPOSITORY_NAMES).toContain("guchi-apps/issue-deck");
  });
});

describe("countIosExtensions", () => {
  const repository = (length: number, error: string | null = null, incomplete = false) => ({
    extensions: Array.from({ length }, (_, index) => ({
      kind: "widget" as const,
      name: `W${index}`,
      displayName: null,
      path: "W.swift",
      families: [],
      description: null,
    })),
    error,
    incomplete,
  });

  it("全リポジトリの行数を合計する", () => {
    expect(countIosExtensions([repository(3), repository(0), repository(2)])).toBe(5);
    expect(countIosExtensions([])).toBe(0);
  });

  it("失敗・欠けがあるリポジトリがあれば数を出さない", () => {
    expect(countIosExtensions([repository(3), repository(0, "失敗", true)])).toBeNull();
    expect(countIosExtensions([repository(3, null, true)])).toBeNull();
  });
});
