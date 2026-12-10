import SwiftUI
import WidgetKit

/// ロック画面ウィジェット（#4890）。ClaudeとChatGPT（Codex）の週間枠を、使用量の塗りと
/// 週の経過を示す縦の目盛りで並べる。Web版「AI使用量」のメーター（`usage-meter.tsx`）と同じ読み方で、
/// 塗りが目盛りを越えた分（時間より速く使っている分）は斜線で示す。
/// ロック画面は白の濃淡だけで描かれるため、色ではなく濃淡と斜線で区別する
@main
struct UsageWidgetBundle: WidgetBundle {
    var body: some Widget {
        SubscriptionUsageWidget()
        CheckUserWidget()
    }
}

struct SubscriptionUsageWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "SubscriptionUsage", provider: UsageProvider()) { entry in
            UsageWidgetRoot(entry: entry)
        }
        .configurationDisplayName("サブスク枠")
        .description("ClaudeとChatGPTの週間枠（Claudeは5時間枠も）が、経過に対してどこまで進んでいるかを表示します")
        .supportedFamilies([.accessoryRectangular, .systemSmall, .systemMedium, .systemLarge])
    }
}

struct UsageProvider: TimelineProvider {
    /// 次の取得を頼む間隔。実際の間隔はiOSが決める（目安）
    private static let refreshInterval: TimeInterval = 30 * 60
    /// 取得の間も目盛りを進めるため、この間隔でエントリを並べる
    private static let entryStep: TimeInterval = 10 * 60

    func placeholder(in context: Context) -> UsageEntry {
        UsageEntry(date: Date(), state: .loaded(.sample()))
    }

    func getSnapshot(in context: Context, completion: @escaping (UsageEntry) -> Void) {
        if context.isPreview {
            completion(placeholder(in: context))
            return
        }
        Task { completion(await Self.load(now: Date())) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<UsageEntry>) -> Void) {
        Task {
            let now = Date()
            let entry = await Self.load(now: now)
            let count = Int(Self.refreshInterval / Self.entryStep)
            let entries = (0..<count).map { step in
                UsageEntry(date: now.addingTimeInterval(Double(step) * Self.entryStep), state: entry.state)
            }
            completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(Self.refreshInterval))))
        }
    }

    static func load(now: Date) async -> UsageEntry {
        guard let session = ShareSessionStore.load() else {
            UsageSnapshotCache.clear()
            return UsageEntry(date: now, state: .needsLogin)
        }
        do {
            let snapshot = try await UsageAPI.fetch(token: session.token)
            UsageSnapshotCache.save(snapshot)
            return UsageEntry(date: now, state: .loaded(snapshot))
        } catch ShareAPIError.unauthorized {
            UsageSnapshotCache.clear()
            return UsageEntry(date: now, state: .needsLogin)
        } catch {
            // 通信できないときは前回の値を出す（古ければ行ごと薄くなる）
            if let cached = UsageSnapshotCache.load() { return UsageEntry(date: now, state: .loaded(cached)) }
            return UsageEntry(date: now, state: .unavailable)
        }
    }
}

/// ロック画面は透過、ホーム画面は端末の外観に合わせた背景
struct UsageWidgetRoot: View {
    let entry: UsageEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        UsageWidgetView(entry: entry, family: family)
            .containerBackground(for: .widget) {
                if family == .accessoryRectangular { Color.clear } else { Color(.systemBackground) }
            }
            .widgetURL(UsageWidgetView.openURL)
    }
}
