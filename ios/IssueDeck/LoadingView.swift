import SwiftUI

/// 画面の読み込みが長引いたときにWeb画面の上へ重ねる画面（#5846）。
///
/// Webの読み込み画面（`src/components/loading-screen.tsx`）はサーバーの最初の応答が届くまで
/// 描けないため、その間をアプリ側が受け持つ。並び・文言・しきい値はWeb側と揃える
struct LoadingView: View {
    /// これより早く終わる読み込みでは何も出さない
    static let appearDelay: Duration = .seconds(1)
    /// これを超えたら文言を強めて、自分で読み込み直せるようにする（`SLOW_LOADING_THRESHOLD_MS`）
    static let slowDelay: Duration = .seconds(8)

    let isSlow: Bool
    let reload: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            AppGlyph()
            Text("IssueDeck")
                .font(.headline)
            LoadingBar()
            Text(isSlow ? "時間がかかっています" : "読み込み中")
                .font(.subheadline.weight(isSlow ? .medium : .regular))
                .foregroundStyle(isSlow ? .primary : .secondary)
            if isSlow {
                Text("通信の状況を確かめるか、読み込み直してください。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                Button("再読み込み", action: reload)
                    .buttonStyle(.bordered)
            }
        }
        .padding(.horizontal, 36)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color("HeaderBand"))
        .accessibilityElement(children: .contain)
    }
}

/// Webの`AppIconGlyph`（`src/lib/app-icon-glyph.tsx`）と同じ図形。24×24の座標で描く
private struct AppGlyph: View {
    private static let blocks = [
        CGRect(x: 3, y: 3, width: 7, height: 9),
        CGRect(x: 14, y: 3, width: 7, height: 5),
        CGRect(x: 14, y: 12, width: 7, height: 9),
        CGRect(x: 3, y: 16, width: 7, height: 5),
    ]

    var body: some View {
        Canvas { context, size in
            let scale = size.width / 24
            for block in Self.blocks {
                let rect = block.applying(CGAffineTransform(scaleX: scale, y: scale))
                context.fill(
                    Path(roundedRect: rect, cornerRadius: 1.5 * scale),
                    with: .color(Color("HeaderBand"))
                )
            }
        }
        .frame(width: 30, height: 30)
        .frame(width: 56, height: 56)
        .background(Color.primary, in: RoundedRectangle(cornerRadius: 16))
        .accessibilityHidden(true)
    }
}

/// 往復するバー。進み具合は分からないので割合は出さない。視差効果を減らす設定では止めて置く
private struct LoadingBar: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var moved = false

    private let width: CGFloat = 224

    var body: some View {
        Capsule()
            .fill(Color.primary.opacity(0.12))
            .frame(width: width, height: 4)
            .overlay(alignment: .leading) {
                Capsule()
                    .fill(Color.primary)
                    .frame(width: width * (reduceMotion ? 0.6 : 0.4))
                    .offset(x: reduceMotion ? 0 : (moved ? width * 1.02 : -width * 0.42))
            }
            .clipShape(Capsule())
            .accessibilityHidden(true)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.timingCurve(0.55, 0.1, 0.35, 0.9, duration: 1.4).repeatForever(autoreverses: false)) {
                    moved = true
                }
            }
    }
}

#Preview("読み込み中") {
    LoadingView(isSlow: false, reload: {})
}

#Preview("長引いたとき") {
    LoadingView(isSlow: true, reload: {})
}
