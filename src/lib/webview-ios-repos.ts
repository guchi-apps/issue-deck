/**
 * WebViewでネイティブアプリを包む形のiOSアプリを持つリポジトリ（#3579）。
 *
 * `guchi-apps/aide-ios`（`device-build-repos.ts`）と違い、`main`へのマージ（Web側の変更）は
 * 通常どおり`deploy.yml`が本番へ反映する。**`ios/`やアプリアイコンを変えたときだけ**、Mac mini
 * でXcodeを開いて実機へ入れ直す必要がある。
 *
 * Web側の変更か`ios/`側の変更かは自動判定しない（`ReleaseStatus`に変更ファイルの情報が無く、
 * 判定にはGitHub compare APIの追加呼び出しが要るため）。両方の手順を並べて示し、
 * どちらに当たるかは利用者が判断する。
 *
 * **リポジトリ名の固定リストで持つ。** `Repository`に種別の列は無い（`device-build-repos.ts`と
 * 同じ判断）。単に`ios/`フォルダがあるだけの対象外リポジトリを誤って拾わないため。
 */
export type WebviewIosRepository = {
  /** 画面に出すアプリ名（「kurashio」） */
  appLabel: string;
  /** Xcodeで開くプロジェクトファイルの相対パス */
  xcodeProjectPath: string;
  /** Macで実行するコマンド。画面にそのままコピーできる形で出す */
  command: string;
  /** 初回セットアップの手順が書かれたIssue・READMEへのリンク */
  setupReferences: { label: string; url: string }[];
  /**
   * リリース通知の「アプリを開く」に出すURL（#5049）。アプリのUniversal Link（AASA）の対象パス上に置き、
   * iOSではインストール済みのアプリで、それ以外（アプリ未導入・AASA未配信）ではブラウザで開く。
   * GitHubの`homepage`より優先する。無ければ`homepage`へ戻る。**アプリ側でAASAの対象パスを変えたらここも揃える。**
   */
  launchUrl?: string;
};

/**
 * `guchi-apps/myroom`は`guchi-apps/kurashio`へリネームされた（#3594）。issue-deckの`Repository`の
 * 名前は再同期されるまで旧名のままなので、**旧名も同じ内容で引けるようにしてある**。
 * 旧名の行は再同期の完了を確かめてから消してよい。
 *
 * コマンドの`cd ~/apps/myroom`はMac mini側のチェックアウト先。ディレクトリ名はリネームで
 * 自動では変わらないため、Mac側で`~/apps/kurashio`へ移したときにここも揃える。
 */
const KURASHIO: WebviewIosRepository = {
  appLabel: "kurashio",
  xcodeProjectPath: "ios/Kurashio.xcodeproj",
  command:
    "cd ~/apps/myroom &&\ngit status --short &&\ngit switch develop &&\ngit pull --ff-only origin develop &&\nopen ios/Kurashio.xcodeproj",
  setupReferences: [
    { label: "kurashio#528（初回セットアップ）", url: "https://github.com/guchi-apps/kurashio/issues/528" },
    {
      label: "ios/README.md",
      url: "https://github.com/guchi-apps/kurashio/blob/develop/ios/README.md",
    },
  ],
  // AASAは未配信（kurashio#843）。配信されるまではブラウザで開く
  launchUrl: "https://myroom.gucchii.com/",
};

/** yoteiflow（旧DaySpan）。kurashioと同じ契約のTestFlight自動配信を持つ（#3737） */
const YOTEIFLOW: WebviewIosRepository = {
  appLabel: "yoteiflow",
  xcodeProjectPath: "ios/YoteiFlow.xcodeproj",
  command:
    "cd ~/apps/yoteiflow &&\ngit status --short &&\ngit switch develop &&\ngit pull --ff-only origin develop &&\nopen ios/YoteiFlow.xcodeproj",
  setupReferences: [
    { label: "yoteiflow#961（TestFlight自動配信）", url: "https://github.com/guchi-apps/yoteiflow/issues/961" },
    {
      label: "ios/README.md",
      url: "https://github.com/guchi-apps/yoteiflow/blob/develop/ios/README.md",
    },
  ],
  // AASAの対象は`/calendar`だけ（yoteiflowの`src/lib/universal-links.ts`）
  launchUrl: "https://dayspan.gucchii.com/calendar",
};

/** aide。ios/配下のAIDEiosをTestFlightへ自動配信する（#3834）。Mac miniのチェックアウトは`~/apps/aide` */
const AIDE: WebviewIosRepository = {
  appLabel: "aide",
  xcodeProjectPath: "ios/AIDEios.xcodeproj",
  command:
    "cd ~/apps/aide &&\ngit status --short &&\ngit switch develop &&\ngit pull --ff-only origin develop &&\nopen ios/AIDEios.xcodeproj",
  setupReferences: [
    {
      label: "ios/README.md",
      url: "https://github.com/guchi-apps/aide/blob/develop/ios/README.md",
    },
  ],
  // AASAは`/*`が対象（aideの`src/web/aasa.ts`）。本番ではTeam ID未設定で404のまま（aide#701）
  launchUrl: "https://aide.gucchii.com/",
};

/** morrow。ios/配下のMorrowをTestFlightへ自動配信する（#3834）。Mac miniのチェックアウトは`~/apps/morrow` */
const MORROW: WebviewIosRepository = {
  appLabel: "morrow",
  xcodeProjectPath: "ios/Morrow.xcodeproj",
  command:
    "cd ~/apps/morrow &&\ngit status --short &&\ngit switch develop &&\ngit pull --ff-only origin develop &&\nopen ios/Morrow.xcodeproj",
  setupReferences: [
    {
      label: "ios/README.md",
      url: "https://github.com/guchi-apps/morrow/blob/develop/ios/README.md",
    },
  ],
  // AASAは未配信（morrow#619）。配信されるまではブラウザで開く
  launchUrl: "https://aide-bot.gucchii.com/",
};

/** issue-deck自身。ios/配下のIssueDeckをTestFlightへ自動配信する（#3846）。Mac miniのチェックアウトは`~/apps/issue-deck` */
const ISSUE_DECK: WebviewIosRepository = {
  appLabel: "issue-deck",
  xcodeProjectPath: "ios/IssueDeck.xcodeproj",
  command:
    "cd ~/apps/issue-deck &&\ngit status --short &&\ngit switch develop &&\ngit pull --ff-only origin develop &&\nopen ios/IssueDeck.xcodeproj",
  setupReferences: [
    {
      label: "ios/README.md",
      url: "https://github.com/guchi-apps/issue-deck/blob/develop/ios/README.md",
    },
  ],
  // リリース通知の「アプリを開く」でトップページを開く（#5063）
  launchUrl: "https://issuedeck.gucchii.com/",
};

/** work-relay（ワークリレー）。ios/配下のWorkRelayをsubpc→Mac経由でTestFlightへ配布する（#5140）。Mac miniのチェックアウトは`~/apps/work-relay` */
const WORK_RELAY: WebviewIosRepository = {
  appLabel: "work-relay",
  xcodeProjectPath: "ios/WorkRelay.xcodeproj",
  command:
    "cd ~/apps/work-relay &&\ngit status --short &&\ngit switch develop &&\ngit pull --ff-only origin develop &&\nopen ios/WorkRelay.xcodeproj",
  setupReferences: [
    { label: "work-relay#317（iOSアプリ化）", url: "https://github.com/guchi-apps/work-relay/issues/317" },
    {
      label: "ios/README.md",
      url: "https://github.com/guchi-apps/work-relay/blob/develop/ios/README.md",
    },
  ],
  // Associated Domains（AASA）は使わない（ios/README.md）。ブラウザで開く
  launchUrl: "https://research-desk.gucchii.com/",
};

/** asset-manager。ios/配下のAssetManagerをTestFlightへ自動配信する（asset-manager#1106・#1115）。Mac miniのチェックアウトは`~/apps/asset-manager` */
const ASSET_MANAGER: WebviewIosRepository = {
  appLabel: "asset-manager",
  xcodeProjectPath: "ios/AssetManager.xcodeproj",
  command:
    "cd ~/apps/asset-manager &&\ngit status --short &&\ngit switch develop &&\ngit pull --ff-only origin develop &&\nopen ios/AssetManager.xcodeproj",
  setupReferences: [
    {
      label: "ios/README.md",
      url: "https://github.com/guchi-apps/asset-manager/blob/develop/ios/README.md",
    },
  ],
  // Associated Domains（AASA）は使わない（ios/README.md）。ブラウザで開く
  launchUrl: "https://asset.gucchii.com/",
};

/** car-care。ios/配下のCarCareをTestFlightへ自動配信する（car-care#294）。Mac miniのチェックアウトは`~/apps/car-care` */
const CAR_CARE: WebviewIosRepository = {
  appLabel: "car-care",
  xcodeProjectPath: "ios/CarCare.xcodeproj",
  command:
    "cd ~/apps/car-care &&\ngit status --short &&\ngit switch develop &&\ngit pull --ff-only origin develop &&\nopen ios/CarCare.xcodeproj",
  setupReferences: [
    { label: "car-care#296（初期設定と実機確認）", url: "https://github.com/guchi-apps/car-care/issues/296" },
    {
      label: "ios/README.md",
      url: "https://github.com/guchi-apps/car-care/blob/develop/ios/README.md",
    },
  ],
  // Associated Domains（AASA）は使わない（ログインの戻りは`carcare://`の独自スキーム）。ブラウザで開く
  launchUrl: "https://car.gucchii.com/",
};

/** status-hub。ios/配下のStatusHubをTestFlightへ自動配信する（status-hub#764・#772）。Mac miniのチェックアウトは`~/apps/status-hub` */
const STATUS_HUB: WebviewIosRepository = {
  appLabel: "status-hub",
  xcodeProjectPath: "ios/StatusHub.xcodeproj",
  command:
    "cd ~/apps/status-hub &&\ngit status --short &&\ngit switch develop &&\ngit pull --ff-only origin develop &&\nopen ios/StatusHub.xcodeproj",
  setupReferences: [
    {
      label: "ios/README.md",
      url: "https://github.com/guchi-apps/status-hub/blob/develop/ios/README.md",
    },
  ],
  // Associated Domains（AASA）は使わない（ios/README.md）。ブラウザで開く
  launchUrl: "https://admin.gucchii.com/",
};

const WEBVIEW_IOS_REPOSITORIES: Readonly<Record<string, WebviewIosRepository>> = {
  "guchi-apps/status-hub": STATUS_HUB,
  "guchi-apps/work-relay": WORK_RELAY,
  "guchi-apps/kurashio": KURASHIO,
  "guchi-apps/myroom": KURASHIO,
  "guchi-apps/yoteiflow": YOTEIFLOW,
  "guchi-apps/aide": AIDE,
  "guchi-apps/morrow": MORROW,
  "guchi-apps/issue-deck": ISSUE_DECK,
  "guchi-apps/asset-manager": ASSET_MANAGER,
  "guchi-apps/car-care": CAR_CARE,
};

export function getWebviewIosRepository(repositoryFullName: string): WebviewIosRepository | null {
  return WEBVIEW_IOS_REPOSITORIES[repositoryFullName] ?? null;
}
