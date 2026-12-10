import SwiftUI
import WidgetKit

/// ホーム画面の小ウィジェット「確認待ち」（#6151）。使用量ウィジェットと同じ拡張に同居し、
/// 同じ共有トークンで読む（拡張を増やすとApp IDの登録が要るため）
struct CheckUserWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "CheckUser", provider: CheckUserProvider()) { entry in
            CheckUserWidgetView(entry: entry)
                .containerBackground(for: .widget) { Color(.systemBackground) }
                .widgetURL(CheckUserWidgetView.openURL)
        }
        .configurationDisplayName("確認待ち")
        .description("本番公開・マージ待ち・Issueの確認など、あなたの対応を待っているものを表示します")
        .supportedFamilies([.systemSmall])
    }
}

struct CheckUserProvider: TimelineProvider {
    /// 次の取得を頼む間隔。実際の間隔はiOSが決める（目安）
    private static let refreshInterval: TimeInterval = 30 * 60

    func placeholder(in context: Context) -> CheckUserEntry {
        CheckUserEntry(date: Date(), state: .loaded(.sample()))
    }

    func getSnapshot(in context: Context, completion: @escaping (CheckUserEntry) -> Void) {
        if context.isPreview {
            completion(placeholder(in: context))
            return
        }
        Task { completion(await Self.load(now: Date())) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<CheckUserEntry>) -> Void) {
        Task {
            let now = Date()
            let entry = await Self.load(now: now)
            completion(Timeline(entries: [entry], policy: .after(now.addingTimeInterval(Self.refreshInterval))))
        }
    }

    static func load(now: Date) async -> CheckUserEntry {
        guard let session = ShareSessionStore.load() else {
            CheckUserSnapshotCache.clear()
            return CheckUserEntry(date: now, state: .needsLogin)
        }
        do {
            let snapshot = try await CheckUserAPI.fetch(token: session.token)
            CheckUserSnapshotCache.save(snapshot, userId: session.userId)
            return CheckUserEntry(date: now, state: .loaded(snapshot))
        } catch ShareAPIError.unauthorized {
            CheckUserSnapshotCache.clear()
            return CheckUserEntry(date: now, state: .needsLogin)
        } catch {
            if let cached = CheckUserSnapshotCache.load(userId: session.userId) {
                return CheckUserEntry(date: now, state: .loaded(cached))
            }
            return CheckUserEntry(date: now, state: .unavailable)
        }
    }
}
