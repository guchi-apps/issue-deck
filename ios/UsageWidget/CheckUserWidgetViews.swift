import SwiftUI
import WidgetKit

// 「確認待ち」ウィジェット（#6151）の表示部分。画像の書き出し（`ios/SnapshotTests`・#6025）からもコンパイルする

struct CheckUserEntry: TimelineEntry {
    enum State: Equatable {
        case loaded(CheckUserSnapshot)
        /// 共有トークンが無い・失効した。アプリを開けば発行し直される
        case needsLogin
        /// 一度も取れておらず、いまも取れない
        case unavailable
    }

    var date: Date
    var state: State
}

/// 見本データ。ウィジェットギャラリーのプレースホルダーと画像書き出しで使う
extension CheckUserSnapshot {
    static func sample(now: Date = Date()) -> CheckUserSnapshot {
        CheckUserSnapshot(
            total: 12,
            items: [
                CheckUserItem(kind: "release", label: "本番公開", repository: "issue-deck", number: 100, title: "v8.140.0の公開があなたの番"),
                CheckUserItem(kind: "merge", label: "マージ待ち", repository: "morrow", number: 1531, title: "通知の送信条件を見直す"),
                CheckUserItem(kind: "plan", label: "計画の承認", repository: "aide", number: 880, title: "週次レポートの集計を追加する"),
                CheckUserItem(kind: "input", label: "質問への回答", repository: "car-care", number: 212, title: "点検の間隔をどう数えるか"),
                CheckUserItem(kind: "blocked", label: "続け方の指示", repository: "myroom", number: 340, title: "センサーの値が取れない"),
                CheckUserItem(kind: "plan", label: "計画の承認", repository: "asset-manager", number: 415, title: "月次の推移グラフを追加する"),
                CheckUserItem(kind: "merge", label: "マージ待ち", repository: "issue-deck", number: 101, title: "設定画面の並びを整える"),
                CheckUserItem(kind: "answered", label: "回答の確認", repository: "status-hub", number: 58, title: "監視の間隔を変える"),
            ],
            pullRequestsAvailable: true,
            generatedAt: now.timeIntervalSince1970 * 1000
        )
    }
}

struct CheckUserWidgetView: View {
    /// タップでアプリのホームを開く（`ios/IssueDeck/IssueDeckApp.swift`の`onOpenURL`が受ける）。
    /// 小サイズはタップ先が1つなので、確認待ち・マージ待ち・本番リリースがそろう画面にする
    static let openURL = URL(string: "\(ShareConfig.appURLScheme)://home")!

    let entry: CheckUserEntry
    /// 表示するサイズ。環境値（`widgetFamily`）は外から差し替えられないので、Macでの画像書き出し（#6025）でも
    /// 同じビューを描けるよう引数で受ける
    let family: WidgetFamily

    var body: some View {
        switch entry.state {
        case .loaded(let snapshot):
            if family == .systemLarge {
                // 大サイズの高さは端末の画面で変わるため、収まる件数を上から選ぶ
                ViewThatFits(in: .vertical) {
                    list(snapshot, limit: 8)
                    list(snapshot, limit: 7)
                    list(snapshot, limit: 6)
                }
            } else {
                list(snapshot, limit: 3)
            }
        case .needsLogin:
            message("IssueDeckを開くと表示されます")
        case .unavailable:
            message("確認待ちを取得できません")
        }
    }

    private func list(_ snapshot: CheckUserSnapshot, limit: Int) -> some View {
        let stale = snapshot.isStale(at: entry.date)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text("確認待ち").font(.system(size: 13, weight: .semibold))
                Spacer(minLength: 0)
                if snapshot.total > 0 {
                    Text("\(snapshot.total)")
                        .font(.system(size: 20, weight: .bold)).monospacedDigit()
                        .foregroundStyle(.orange)
                }
            }
            if snapshot.total == 0 {
                VStack(spacing: 4) {
                    if snapshot.pullRequestsAvailable {
                        Image(systemName: "checkmark").font(.system(size: 24, weight: .semibold)).foregroundStyle(.green)
                    }
                    Text(snapshot.pullRequestsAvailable ? "確認待ちはありません" : "Issueの確認待ちはありません")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ForEach(Array(snapshot.items.prefix(limit).enumerated()), id: \.offset) { _, item in
                    CheckUserRow(item: item)
                }
                .opacity(stale ? 0.5 : 1)
                Spacer(minLength: 0)
            }
            if let footer = footer(snapshot, limit: limit, stale: stale) {
                Text(footer).font(.system(size: 9)).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func footer(_ snapshot: CheckUserSnapshot, limit: Int, stale: Bool) -> String? {
        var parts: [String] = []
        let rest = snapshot.total - min(snapshot.items.count, limit)
        if rest > 0 { parts.append("ほか\(rest)件") }
        if stale {
            parts.append("2時間以上前の内容")
        } else if !snapshot.pullRequestsAvailable {
            parts.append("PRは未取得")
        }
        return parts.isEmpty ? nil : parts.joined(separator: "・")
    }

    private func message(_ text: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("確認待ち").font(.system(size: 13, weight: .semibold))
            Text(text).font(.system(size: 11)).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

private struct CheckUserRow: View {
    let item: CheckUserItem

    private var color: Color {
        switch item.kind {
        case "release": .pink
        case "merge": .purple
        case "plan": .blue
        case "input": .orange
        case "blocked": .red
        default: .gray
        }
    }

    /// 本番公開はリポジトリ名だけで足りる（PR番号は判断に使わない）
    private var target: String {
        item.kind == "release" ? item.repository : "\(item.repository) #\(item.number)"
    }

    var body: some View {
        HStack(spacing: 6) {
            RoundedRectangle(cornerRadius: 1.5).fill(color).frame(width: 3)
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 4) {
                    Text(item.label).font(.system(size: 9, weight: .bold)).foregroundStyle(color).fixedSize()
                    Text(target).font(.system(size: 9)).foregroundStyle(.secondary)
                }
                Text(item.title).font(.system(size: 11))
            }
            .lineLimit(1)
            Spacer(minLength: 0)
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(item.label) \(target) \(item.title)")
    }
}
