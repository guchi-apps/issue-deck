import type { MobileBottomNavTab } from "@/components/dashboard/mobile-bottom-nav";
import type { MobileScreen } from "@/hooks/use-mobile-screen";

// ドリルダウン先の画面（リポジトリ別Issue一覧・Issue詳細）でも、どのタブから辿ってきたかを
// ボトムナビでハイライトする。以前は一律で「ホーム」を点灯させており、リポジトリタブから
// 開いたのにホームが選択中に見える不整合があった（#414）。**#2724でそのリポジトリタブ自体を
// 外したため、Issue・PR系の画面は再び「ホーム」の枝に戻っている**（辿り方が変わったのであって、
// #414の「開いたタブと点灯が食い違う」状態に戻したわけではない）。
//
// **`null`はどのタブも点灯させない**（#1638）。フッターに対応するタブが無い画面（設定）がある。
export function resolveBottomNavTab(screen: MobileScreen): MobileBottomNavTab | null {
  switch (screen.kind) {
    case "home":
      return screen.kind;
    // Issue・Pull Requestに関わる画面は、#2724でフッターのタブ（「Issue」＝リポジトリ一覧・
    // 「PR」）を外したため、どれもホームのメニューからのドリルダウンになった。全リポジトリ
    // 横断のIssue一覧が#1436からそう扱われているのと同じで、辿ってきた導線に合わせて
    // 「ホーム」を点灯させる。**`null`（どのタブも点灯させない）にはしない**——設定・確認環境と
    // 揃うが、いま自分がどの枝にいるのかが画面から消える。
    case "repos":
    case "repo-detail":
    case "pull-requests":
    case "issues":
    case "approval":
    case "work":
      return "home";
    // AI使用量は#6249でフッターのタブを「リモート」に譲り、ヘッダーの使用量メーターから開く
    // ドリルダウンになった
    case "usage":
      return "home";
    // 「ブランチ」画面は#1455ではホームからのドリルダウンだったが、#1638でタブになった
    case "flow":
      return "flow";
    // リモートセッションは#6249でフッターの4枠目を持った
    case "remote-sessions":
      return screen.kind;
    // リリース履歴は#2726ではホームのメニューからのドリルダウンだったが、#2811でフッターの
    // 3枠目（「リリース」）を持つようになった
    case "release-history":
      return screen.kind;
    // 設定はフッターから外し、ホームのヘッダー右上から開く画面になった（#1638）。
    // 確認環境（#2444）も同じくホームのメニューからのドリルダウンで、タブを持たない。
    // どちらも対応するタブが無いので点灯させない。予約実行（#2995）も同じ。
    case "settings":
    case "preview":
    case "nightly-run":
    case "ideas":
    case "ios-extensions":
      return null;
    case "issue-detail":
      return resolveBottomNavTab(screen.back);
  }
}
