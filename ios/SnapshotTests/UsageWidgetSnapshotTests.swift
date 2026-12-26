import SwiftUI
import WidgetKit
import XCTest

/// issue-deck自身のウィジェット（`ios/UsageWidget`）を見本データで画像へ書き出す（#6025）。
/// 対応サイズは`SubscriptionUsageWidget`の`.supportedFamilies`と揃える
final class UsageWidgetSnapshotTests: XCTestCase {
    private static let path = "ios/UsageWidget/UsageWidget.swift"
    private static let widget = "SubscriptionUsageWidget"

    @MainActor
    func testWriteWidgetSnapshots() throws {
        guard var writer = try WidgetSnapshotWriter.fromEnvironment() else {
            throw XCTSkip("SNAPSHOT_OUT が無いため書き出しません")
        }
        let entry = UsageEntry(date: Date(), state: .loaded(.sample()))
        let families: [(WidgetFamily, WidgetSnapshotSurface)] = [
            (.systemSmall, .systemSmall),
            (.systemMedium, .systemMedium),
            (.systemLarge, .systemLarge),
            (.accessoryRectangular, .accessoryRectangular),
        ]
        for (family, surface) in families {
            try writer.write(path: Self.path, widget: Self.widget, surface: surface) {
                UsageWidgetView(entry: entry, family: family)
            }
        }
        // 確認待ちウィジェット（#6151）。`manifest.json`は1回で書くため、同じwriterへ続けて書き出す
        let checkUser = CheckUserEntry(date: Date(), state: .loaded(.sample()))
        for (family, surface) in families where family != .accessoryRectangular {
            try writer.write(path: "ios/UsageWidget/CheckUserWidget.swift", widget: "CheckUserWidget", surface: surface) {
                CheckUserWidgetView(entry: checkUser, family: family)
            }
        }
        try writer.finish()
    }
}
