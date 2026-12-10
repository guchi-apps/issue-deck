import Foundation

/// 「確認待ち」ウィジェット（#6151）が描く一覧。`GET /api/share/check-user` の応答の形
/// （`src/lib/widget-check-user.ts` の `WidgetCheckUserResponse`）
struct CheckUserSnapshot: Codable, Equatable {
    var total: Int
    /// 上位の数件だけ。件数は`total`を使う
    var items: [CheckUserItem]
    /// falseならPRを取得できておらず、`total`は下限
    var pullRequestsAvailable: Bool
    /// epoch ms
    var generatedAt: Double

    /// この時間より古い値は薄く出す
    static let staleAfter: TimeInterval = 2 * 60 * 60

    func isStale(at now: Date) -> Bool {
        now.timeIntervalSince1970 * 1000 - generatedAt > Self.staleAfter * 1000
    }
}

struct CheckUserItem: Codable, Equatable {
    /// `release`・`merge`・`plan`・`input`・`blocked`・`answered`・`other`。知らない値は`other`として扱う
    var kind: String
    var label: String
    var repository: String
    var number: Int
    var title: String
}

/// 最後に取れた値。通信できなかったときに出すためApp Groupへ置く。
/// **別のアカウントの値を出さないよう、取得したときの利用者を添える**
enum CheckUserSnapshotCache {
    private static let key = "checkUserWidgetSnapshot"

    private struct Stored: Codable {
        var userId: String
        var snapshot: CheckUserSnapshot
    }

    static func load(userId: String) -> CheckUserSnapshot? {
        guard let data = UserDefaults(suiteName: ShareConfig.appGroupID)?.data(forKey: key),
              let stored = try? JSONDecoder().decode(Stored.self, from: data),
              stored.userId == userId
        else { return nil }
        return stored.snapshot
    }

    static func save(_ snapshot: CheckUserSnapshot, userId: String) {
        guard let data = try? JSONEncoder().encode(Stored(userId: userId, snapshot: snapshot)) else { return }
        UserDefaults(suiteName: ShareConfig.appGroupID)?.set(data, forKey: key)
    }

    static func clear() {
        UserDefaults(suiteName: ShareConfig.appGroupID)?.removeObject(forKey: key)
    }
}

enum CheckUserAPI {
    static func fetch(token: String) async throws -> CheckUserSnapshot {
        var request = URLRequest(url: ShareConfig.serverBaseURL.appendingPathComponent("api/share/check-user"))
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        // サーバーはPRの取得を10秒で打ち切る。それより長く待つ
        request.timeoutInterval = 25
        let (data, response): (Data, URLResponse)
        do { (data, response) = try await URLSession.shared.data(for: request) }
        catch { throw ShareAPIError.network }
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200:
            guard let snapshot = try? JSONDecoder().decode(CheckUserSnapshot.self, from: data) else {
                throw ShareAPIError.rejected("確認待ちを読み取れませんでした")
            }
            return snapshot
        case 401: throw ShareAPIError.unauthorized
        default: throw ShareAPIError.rejected("確認待ちを取得できませんでした")
        }
    }
}
