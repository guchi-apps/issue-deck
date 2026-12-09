/**
 * iOSアプリの拡張（ウィジェット・ロック画面・ライブアクティビティ・コントロール。#3708）。
 *
 * 一覧は**Swiftソースの宣言から推定した結果**で、Xcodeプロジェクトの正確な解析ではない。
 * 命名や書き方によっては漏れるため、画面にも「検出結果」と明記する。
 * 追加・編集は画面からSwiftを生成せず、種類別テンプレートでIssueを起票して通常の実装経路に渡す。
 * 画面は同じ`Widget`構造体の置き場所を1つの機能にまとめて出す（#6014）。
 */
import { ARTIFACT_REQUIRED_LABEL } from "@/lib/github/start-implementation";
import { splitAttachments } from "@/lib/markdown-attachments";

export const IOS_EXTENSION_KINDS = ["widget", "lock-screen", "live-activity", "control"] as const;
export type IosExtensionKind = (typeof IOS_EXTENSION_KINDS)[number];

export const IOS_EXTENSION_KIND_LABELS: Record<IosExtensionKind, string> = {
  widget: "ウィジェット",
  "lock-screen": "ロック画面",
  "live-activity": "ライブアクティビティ",
  control: "コントロール",
};

export function isIosExtensionKind(value: unknown): value is IosExtensionKind {
  return typeof value === "string" && (IOS_EXTENSION_KINDS as readonly string[]).includes(value);
}

export type IosExtension = {
  kind: IosExtensionKind;
  /** Swiftの構造体名（`configurationDisplayName`があればそちらを`displayName`に持つ） */
  name: string;
  displayName: string | null;
  path: string;
  /** `.supportedFamilies(...)`に直書きされたファミリのうち、この置き場所のもの。読めなければ空（#6014） */
  families: string[];
  /** `.description("...")`の文面 */
  description: string | null;
};

/** 1つの`Widget`構造体＝1つの機能。置き場所（`placements`）が複数あっても1行で扱う（#6014） */
export type IosExtensionFeature = {
  /** `path#構造体名`。リポジトリ内で一意 */
  key: string;
  name: string;
  displayName: string | null;
  description: string | null;
  path: string;
  placements: IosExtension[];
};

export function iosFeatureKey(path: string, name: string): string {
  return `${path}#${name}`;
}

/** 検出結果を機能ごとにまとめる。順は検出結果の並び（種類順→名前順）で最初に現れた順 */
export function groupIosExtensionFeatures(extensions: IosExtension[]): IosExtensionFeature[] {
  const features = new Map<string, IosExtensionFeature>();
  for (const extension of extensions) {
    const key = iosFeatureKey(extension.path, extension.name);
    const feature = features.get(key);
    if (feature) {
      feature.placements.push(extension);
      continue;
    }
    const { name, displayName, description, path } = extension;
    features.set(key, { key, name, displayName, description, path, placements: [extension] });
  }
  return [...features.values()];
}

const WATCH_WORDS = new Set(["watch", "watchos", "applewatch"]);
/** `Watch`の直前・直後に付くと腕時計向けではなくなる単語（`StopWatch`・`WatchList`・`WatchDog`など。#6042） */
const NON_WATCH_PREV_WORDS = new Set(["stop"]);
const NON_WATCH_NEXT_WORDS = new Set(["list", "dog", "man", "tower", "word", "out"]);

/**
 * Apple Watch向けかどうか。ソースからは確かめられないため、パスの`Watch`で推定する（#6014）。
 * 部分一致だと`Stopwatch`・`Watchlist`まで拾うので、キャメルケースと記号で区切った単語で見る（#6033）
 */
export function isWatchExtensionPath(path: string): boolean {
  const words = (path.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? []).map((word) => word.toLowerCase());
  // `StopWatch`・`WatchList`・`WatchDog`のような複合語は腕時計向けではない
  return words.some(
    (word, index) =>
      WATCH_WORDS.has(word) && !NON_WATCH_PREV_WORDS.has(words[index - 1] ?? "") && !NON_WATCH_NEXT_WORDS.has(words[index + 1] ?? ""),
  );
}

/** 置き場所の表示名。Watchのコンプリケーションは`accessory*`なのでロック画面と区別する */
export function iosPlacementLabel(kind: IosExtensionKind, path?: string): string {
  if (path && isWatchExtensionPath(path) && (kind === "lock-screen" || kind === "widget")) return "Apple Watch";
  return IOS_EXTENSION_KIND_LABELS[kind];
}

/**
 * issue-deckが扱うiOSアプリのリポジトリ。判定は`webview-ios-repos.ts`・`device-build-repos.ts`の
 * 固定リストと同じ判断（`Repository`に種別の列は無い）で、ここは走査の候補を並べるだけ。
 * `guchi-apps/myroom`は`kurashio`の旧名（再同期されるまで旧名で残る）。
 * 定数なので、足したリポジトリが本番の画面に出るのはmainへのリリース後（#4887）。
 */
export const IOS_EXTENSION_REPOSITORY_NAMES = [
  "guchi-apps/aide-ios",
  "guchi-apps/kurashio",
  "guchi-apps/myroom",
  "guchi-apps/yoteiflow",
  "guchi-apps/aide",
  "guchi-apps/morrow",
  "guchi-apps/issue-deck",
  "guchi-apps/work-relay",
  "guchi-apps/asset-manager",
  "guchi-apps/car-care",
  "guchi-apps/status-hub",
] as const;

/** 走査するSwiftファイルのパス。拡張が置かれる名前だけに絞り、取得するBlobの数を抑える */
export function isExtensionCandidatePath(path: string): boolean {
  return path.endsWith(".swift") && /widget|activity|control|extension/i.test(path);
}

const ACCESSORY_FAMILY = /\.accessory(Circular|Rectangular|Inline|Corner)\b/;
// `ExtraLargePortrait`（iOS 27の4×6）は`ExtraLarge`の後ろに文字が続くので、別に並べる（#6036）
const HOME_FAMILY = /\.system(Small|Medium|Large|ExtraLargePortrait|ExtraLarge)\b/;
const ANY_FAMILY =
  /\.(accessory(?:Circular|Rectangular|Inline|Corner)|system(?:Small|Medium|Large|ExtraLargePortrait|ExtraLarge))\b/g;
const STRUCT_DECLARATION = /^\s*(?:public\s+|private\s+|fileprivate\s+)?struct\s+(\w+)\s*:\s*([^{]*)\{/gm;

/**
 * `.supportedFamilies(`の括弧の中身。指定が無ければnull。
 * 構造体の切り出しは次の`struct`まで続くため、`#Preview`などの指定を拾わないよう括弧内に絞る
 */
function supportedFamiliesArgument(body: string): string | null {
  const marker = ".supportedFamilies(";
  const start = body.indexOf(marker);
  if (start < 0) return null;
  let depth = 1;
  for (let i = start + marker.length; i < body.length; i += 1) {
    if (body[i] === "(") depth += 1;
    else if (body[i] === ")" && --depth === 0) return body.slice(start + marker.length, i);
  }
  return body.slice(start + marker.length);
}

/** 1つのSwiftファイルから拡張を検出する */
export function detectExtensionsInSource(path: string, source: string): IosExtension[] {
  const declarations = [...source.matchAll(STRUCT_DECLARATION)];
  const found: IosExtension[] = [];

  declarations.forEach((match, index) => {
    const conformances = match[2];
    const isControl = /\bControlWidget\b/.test(conformances);
    const isWidget = /(^|[\s,])Widget\b/.test(conformances);
    if (!isControl && !isWidget) return;

    const start = match.index ?? 0;
    const end = declarations[index + 1]?.index ?? source.length;
    const body = source.slice(start, end);
    const name = match[1];
    const displayName = body.match(/configurationDisplayName\(\s*"([^"]+)"/)?.[1] ?? body.match(/\.?displayName(?:\(|:)\s*"([^"]+)"/)?.[1] ?? null;
    const description = body.match(/\.description\(\s*"((?:[^"\\]|\\.)+)"/)?.[1] ?? null;
    const entry = (kind: IosExtensionKind, families: string[] = []): IosExtension => ({
      kind,
      name,
      displayName,
      path,
      families,
      description,
    });

    if (isControl) {
      found.push(entry("control"));
      return;
    }
    if (/\bActivityConfiguration\b/.test(body)) {
      found.push(entry("live-activity"));
      return;
    }
    const argument = supportedFamiliesArgument(body);
    const families = [...new Set([...(argument ?? "").matchAll(ANY_FAMILY)].map((family) => family[1]))];
    // 変数で渡していて読めないときだけ本体全体を見る。指定そのものが無ければ既定（ホーム画面向け）
    const scope = argument === null ? "" : families.length > 0 ? argument : body;
    const hasAccessory = ACCESSORY_FAMILY.test(scope);
    if (hasAccessory) found.push(entry("lock-screen", families.filter((family) => family.startsWith("accessory"))));
    if (!hasAccessory || HOME_FAMILY.test(scope)) {
      found.push(entry("widget", families.filter((family) => family.startsWith("system"))));
    }
  });

  return found;
}

export function detectExtensions(files: { path: string; source: string }[]): IosExtension[] {
  return files
    .flatMap((file) => detectExtensionsInSource(file.path, file.source))
    .sort((a, b) => IOS_EXTENSION_KINDS.indexOf(a.kind) - IOS_EXTENSION_KINDS.indexOf(b.kind) || a.name.localeCompare(b.name));
}

/**
 * ホームのカード・左メニューに出す合計件数（#6015）。一覧の行数の合計。
 * 取得に失敗した（欠けがある）リポジトリが1つでもあれば、少ない数を出さず`null`にする。
 */
export function countIosExtensions(
  repositories: { extensions: IosExtension[]; error: string | null; incomplete: boolean }[],
): number | null {
  if (repositories.some((repository) => repository.error !== null || repository.incomplete)) return null;
  // 画面の行と同じく、機能の数を数える（#6014）
  return repositories.reduce((total, repository) => total + groupIosExtensionFeatures(repository.extensions).length, 0);
}

/**
 * ウィジェットを追加するときに選べるサイズ（#6036）。`grid`はホーム画面のマス（縦×横。「2×2・2×4・4×4・4×6」の呼び方）。
 * `systemExtraLarge`はiPad向け、`systemExtraLargePortrait`はiOS 27以降（iPhoneの1ページ分の縦長）
 */
export const IOS_WIDGET_SIZES = [
  { family: "systemSmall", label: "小", grid: "2×2", note: null },
  { family: "systemMedium", label: "中", grid: "2×4", note: null },
  { family: "systemLarge", label: "大", grid: "4×4", note: null },
  { family: "systemExtraLargePortrait", label: "特大・縦", grid: "4×6", note: "iOS 27以降" },
  { family: "systemExtraLarge", label: "特大・横", grid: "4×8", note: "iPad" },
] as const;
export type IosWidgetSizeFamily = (typeof IOS_WIDGET_SIZES)[number]["family"];

/** 追加ダイアログの初期選択。従来のテンプレートが書いていた小・中・大 */
export const DEFAULT_IOS_WIDGET_SIZES: IosWidgetSizeFamily[] = ["systemSmall", "systemMedium", "systemLarge"];

const WIDGET_SIZE_GUIDE_DEFAULT = "対応サイズ（systemSmall / systemMedium / systemLarge）と各サイズの表示内容を決める";

function widgetSizeGuide(sizes: IosWidgetSizeFamily[]): string[] {
  const selected = IOS_WIDGET_SIZES.filter((size) => sizes.includes(size.family));
  const guides = [`対応サイズ（${selected.map((size) => size.family).join(" / ")}）と各サイズの表示内容を決める`];
  if (selected.some((size) => size.family === "systemExtraLargePortrait")) {
    guides.push(
      "`systemExtraLargePortrait`はiOS 27以降で、Xcode 27のSDKが要る。`#available(iOS 27.0, *)`で分け、それより前のOSでは`supportedFamilies`に入れない。Xcode 26でもビルドする経路があれば`#if compiler(>=6.4)`でも囲み、CIのXcodeの版を確認する",
    );
  }
  if (selected.some((size) => size.family === "systemExtraLarge")) {
    guides.push("`systemExtraLarge`はiPad向け。iPhoneでは表示されない");
  }
  return guides;
}

const KIND_GUIDES: Record<IosExtensionKind, string[]> = {
  widget: [
    "WidgetKitのWidget Extensionに`Widget`を追加する（Extensionが無ければターゲットから作る）",
    WIDGET_SIZE_GUIDE_DEFAULT,
    "データはApp Groupの共有コンテナ経由で本体アプリと受け渡し、`TimelineProvider`の更新間隔を決める",
  ],
  "lock-screen": [
    "WidgetKitの`Widget`に`accessoryCircular` / `accessoryRectangular` / `accessoryInline`のファミリを指定する",
    "ロック画面は単色（vibrant）描画になるため、色に頼らない表示にする",
    "データはApp Groupの共有コンテナ経由で本体アプリと受け渡す",
  ],
  "live-activity": [
    "ActivityKitの`ActivityAttributes`（固定値とContentState）を定義し、Widget Extensionに`ActivityConfiguration`を追加する",
    "ロック画面・Dynamic Islandの各表示（compact / expanded / minimal）を決める",
    "開始・更新・終了のタイミングと、プッシュ更新を使うかどうかを決める（Info.plistの`NSSupportsLiveActivities`も確認する）",
  ],
  control: [
    "iOS 18のControl Widget（`ControlWidget`）を追加する。ボタン（`ControlWidgetButton`）かトグル（`ControlWidgetToggle`）かを決める",
    "実行する処理は`AppIntent`で実装し、本体アプリ側の処理との受け渡し方を決める",
    "コントロールセンター・ロック画面・アクションボタンに置けることを確認する",
  ],
};

const WATCH_GUIDES = [
  "watchOSのWidget Extensionの`Widget`で、`accessoryCircular` / `accessoryRectangular` / `accessoryInline` / `accessoryCorner`のファミリを指定する",
  "文字盤の色に合わせて描かれるため、色に頼らない表示にする",
];

/**
 * 追加ダイアログの「対象」（#6043）。Apple Watchの種類は検出側の`IosExtensionKind`とは別に持つ
 * （検出・一覧・件数・配置図は従来どおり`IosExtensionKind`とパスの推定で扱う）
 */
export type IosExtensionPlatform = "iphone" | "watch";

/**
 * Apple Watchの表示方法（#6043。watchOS 26/27時点の調査）。
 * `label`は画面のカード、`issueLabel`は起票するタイトル・本文の呼び方、`note`はカードの注記
 */
export const WATCH_EXTENSION_KINDS = [
  { kind: "complication", label: "文字盤", note: "コンプリケーション", issueLabel: "文字盤（コンプリケーション）" },
  { kind: "smart-stack", label: "スマートスタック", note: "watchOS 10以降", issueLabel: "スマートスタックのウィジェット" },
  { kind: "live-activity", label: "ライブアクティビティ", note: "iPhoneから表示", issueLabel: "ライブアクティビティ" },
  { kind: "control", label: "コントロール", note: "watchOS 26以降", issueLabel: "コントロール" },
  { kind: "app", label: "Watchアプリ", note: "アプリ本体", issueLabel: "アプリ" },
  { kind: "notification", label: "通知", note: "カスタム通知画面", issueLabel: "通知" },
] as const;
export type WatchExtensionKind = (typeof WATCH_EXTENSION_KINDS)[number]["kind"];

/** 文字盤（コンプリケーション）の形。文字盤ごとに置ける形が違うため複数選ばせる */
export const WATCH_COMPLICATION_SHAPES = [
  { family: "accessoryCircular", label: "丸型", english: "Circular" },
  { family: "accessoryCorner", label: "角", english: "Corner" },
  { family: "accessoryRectangular", label: "横長", english: "Rectangular" },
  { family: "accessoryInline", label: "1行", english: "Inline" },
] as const;
export type WatchComplicationFamily = (typeof WATCH_COMPLICATION_SHAPES)[number]["family"];

export const DEFAULT_WATCH_COMPLICATION_SHAPES: WatchComplicationFamily[] = [
  "accessoryCircular",
  "accessoryCorner",
  "accessoryRectangular",
];

// iPhoneのApp Groupの共有コンテナはApple Watchから読めない
const WATCH_DATA_GUIDE =
  "データの受け渡し方を決める（iPhoneのApp GroupはApple Watchと共有されない。WatchConnectivityでiPhoneから受け取るか、Watchから直接サーバーへ問い合わせる）";

const WATCH_KIND_GUIDES: Record<WatchExtensionKind, string[]> = {
  complication: [
    "Watchアプリのターゲットに属するwatchOSのWidget Extensionへ`Widget`を追加し、選んだ形のファミリを`supportedFamilies`に指定する（Watchアプリが無ければ先にターゲットを作る）",
    "文字盤の色に合わせて単色で描かれることがあるため、色に頼らない表示にする（`widgetRenderingMode`で分岐できる）",
    WATCH_DATA_GUIDE,
    "更新回数には予算があるため、`TimelineProvider`の更新間隔を決める",
  ],
  "smart-stack": [
    "watchOSのWidget Extensionに`accessoryRectangular`の`Widget`を追加する（スマートスタックはこの形で並ぶ）",
    "時刻・場所などに応じて上へ出したい場合は、watchOS 26以降の`RelevanceConfiguration`（またはエントリの`relevance`）を使う",
    WATCH_DATA_GUIDE,
  ],
  "live-activity": [
    "iPhoneのライブアクティビティは、watchOS 11以降ペアリングしたApple Watchのスマートスタックへ自動で表示される（iOS側にActivityKitの実装が要る。無ければ先にiOSのライブアクティビティを作る）",
    "Watch向けに描き分けるときは`ActivityConfiguration`に`.supplementalActivityFamilies([.small])`を付け、`activityFamily`で分岐する",
    "更新の通知（alert）は本当に知らせるべき変化だけに絞る",
  ],
  control: [
    "watchOS 26以降のControl Widget（`ControlWidget`）をwatchOSのWidget Extensionに追加する。ボタン（`ControlWidgetButton`）かトグル（`ControlWidgetToggle`）かを決める",
    "実行する処理は`AppIntent`で実装し、Watch上で完結させるかアプリを開くかを決める",
    "コントロールセンター・スマートスタック・アクションボタン（Apple Watch Ultra）に置けることを確認する",
  ],
  app: [
    "XcodeでWatchアプリのターゲットを追加する（SwiftUI。単体で動くか、iPhoneのアプリに依存するかを決める）",
    "ログイン状態の引き継ぎとデータの取得方法を決める（WatchConnectivityでiPhoneから受け取るか、Watchから直接サーバーへ問い合わせる）",
    "WatchアプリはiOSアプリに同梱して配布される。Bundle ID・署名・TestFlight配布の設定を確認する",
  ],
  notification: [
    "iPhoneの通知は何もしなくてもApple Watchへ転送される。Watchで追加で見せたい内容・操作を決める",
    "Watchアプリがある場合は、通知カテゴリごとのカスタム通知画面（`WKUserNotificationHostingController`）や操作ボタン（`UNNotificationAction`）を付けられる",
    "Watchアプリが無い場合は、iPhone側の通知の文面・操作ボタンの見直しで足りるかを先に確かめる",
  ],
};

export type IosExtensionIssueDraft = {
  mode: "add" | "edit" | "delete";
  repositoryFullName: string;
  /** 追加は1つ。編集は同じ機能の置き場所を複数選べる（#6014） */
  kinds: IosExtensionKind[];
  /** 追加の対象（#6043）。未指定はiPhone・iPad。`watch`のときは`kinds`・`sizes`を使わない */
  platform?: IosExtensionPlatform;
  /** 追加でApple Watchを選んだときの種類 */
  watchKind?: WatchExtensionKind;
  /** 文字盤（コンプリケーション）の形。未指定は丸型・角・横長 */
  watchShapes?: WatchComplicationFamily[];
  /** 編集時の対象（検出した機能） */
  target?: Pick<IosExtension, "name" | "displayName" | "path">;
  /** 利用者が書いた、表示したい内容・変えたい内容 */
  description: string;
  /** 追加するウィジェットの対応サイズ（#6036）。追加でウィジェットを選んだときだけ使う。未指定は従来の小・中・大 */
  sizes?: IosWidgetSizeFamily[];
};

// 実装セッションの共通指示はPC・iPad・スマホの3画面前提なので、拡張で見たい枠を本文で指定する（#6150）
const ARTIFACT_FRAME_GUIDE =
  "- 見た目案は、「対象」に書いた置き場所や形の枠で出す（PC画面など該当しないものは、理由を書いて省いてよい）";

/**
 * 依頼の種類ごとの起票ラベル。追加は新しい画面を作るので「デザインを提示」を必須にする（#6150）。
 * 実装開始ダイアログの既定に任せず起票時に付け、後から実装を始めてもONになるようにする
 */
export function iosExtensionIssueLabels(mode: IosExtensionIssueDraft["mode"]): string[] {
  return mode === "add" ? ["50.feature", ARTIFACT_REQUIRED_LABEL] : ["50.feature"];
}

/** 種類別テンプレートからIssueのタイトルと本文を組み立てる */
export function buildIosExtensionIssue(draft: IosExtensionIssueDraft): { title: string; body: string } {
  if (draft.mode === "add" && draft.platform === "watch") return buildWatchExtensionIssue(draft);
  if (draft.mode === "delete") return buildDeleteExtensionIssue(draft);
  const path = draft.target?.path;
  const kindLabel = [...new Set(draft.kinds.map((kind) => iosPlacementLabel(kind, path)))].join("・");
  const targetLabel = draft.target ? (draft.target.displayName ?? draft.target.name) : null;
  const description = draft.description.trim();
  // タイトルには文章だけを使う。画像だけを添付すると本文の1行目が画像記法になるため、
  // 添付（末尾の画像記法の行）を除いてから1行目を取る
  const titleSource = splitAttachments(description).body.trim();
  const title =
    draft.mode === "edit" && targetLabel
      ? `iOS${kindLabel}「${targetLabel}」を変更する`
      : `iOS${kindLabel}を追加する${titleSource ? `: ${firstLine(titleSource, 40)}` : ""}`;

  const lines = [
    "<!-- ios-extension-request -->",
    `## ${draft.mode === "edit" ? "変更したい内容" : "表示したい内容"}`,
    "",
    description || "（未記入。実装前に内容を決める）",
    "",
    "## 対象",
    "",
    `- 種類: ${kindLabel}`,
    `- リポジトリ: ${draft.repositoryFullName}`,
  ];
  if (draft.target) {
    lines.push(`- 既存の拡張: \`${draft.target.name}\`（\`${draft.target.path}\`）`);
  }
  // サイズを選べるのは、追加でウィジェットを選んだときだけ（編集・ロック画面などは変えない）
  const sizes =
    draft.mode === "add" && draft.kinds.includes("widget")
      ? IOS_WIDGET_SIZES.filter((size) => (draft.sizes ?? DEFAULT_IOS_WIDGET_SIZES).includes(size.family))
      : [];
  if (sizes.length > 0) {
    lines.push(`- サイズ: ${sizes.map((size) => `${size.label} ${size.grid}（${size.family}）`).join("、")}`);
  }
  const guides = draft.kinds.flatMap((kind) => {
    if (iosPlacementLabel(kind, path) === "Apple Watch") return WATCH_GUIDES;
    if (kind === "widget" && sizes.length > 0) {
      return KIND_GUIDES.widget.flatMap((guide) =>
        guide === WIDGET_SIZE_GUIDE_DEFAULT ? widgetSizeGuide(sizes.map((size) => size.family)) : [guide],
      );
    }
    return KIND_GUIDES[kind];
  });
  lines.push("", "## 実装の目安", "", ...[...new Set(guides)].map((guide) => `- ${guide}`));
  lines.push(
    "",
    "## 確認",
    "",
    "- 実機（またはシミュレータ）でホーム画面・ロック画面に追加して表示を確認する",
    "- Xcodeでの実機反映が要る場合は、反映後の確認手順をPR本文に書く",
  );
  if (draft.mode === "add") lines.push(ARTIFACT_FRAME_GUIDE);
  return { title, body: lines.join("\n") };
}

/** 不要になった拡張を削除するIssue（#6056）。選んだ置き場所だけなら一部の削除、全部なら丸ごと削除 */
function buildDeleteExtensionIssue(draft: IosExtensionIssueDraft): { title: string; body: string } {
  const path = draft.target?.path;
  const kindLabel = [...new Set(draft.kinds.map((kind) => iosPlacementLabel(kind, path)))].join("・");
  const targetLabel = draft.target ? (draft.target.displayName ?? draft.target.name) : "";
  const reason = draft.description.trim();
  const lines = [
    "<!-- ios-extension-request -->",
    "## 削除したい理由",
    "",
    reason || "（未記入。使わなくなったため削除する）",
    "",
    "## 対象",
    "",
    `- 削除する置き場所: ${kindLabel}`,
    `- リポジトリ: ${draft.repositoryFullName}`,
  ];
  if (draft.target) lines.push(`- 既存の拡張: \`${draft.target.name}\`（\`${draft.target.path}\`）`);
  lines.push(
    "",
    "## 実装の目安",
    "",
    "- 対象の構造体（`Widget`・`ActivityConfiguration`など）と、そこからだけ使われているビュー・見本データ・テストを削除する",
    "- `WidgetBundle`の登録から外す。置き場所の一部だけを削除する場合は、`supportedFamilies`などから該当の置き場所だけを外し、機能自体は残す",
    "- 他から参照されていないことを確かめる（`grep`で構造体名・`kind`の文字列を探す）。使われている共通部分は消さない",
    "- ファイルを消したら、`project.pbxproj`の参照・`membershipExceptions`・スナップショットのテスト（`ios/SnapshotTests/`）に残りが無いか確認する",
    "",
    "## 確認",
    "",
    "- 配布済みのアプリでは、次の版を入れるとホーム画面・ロック画面からこの表示が消える（利用者が置いていた場合は置き直しになる）。この影響を許容できるか、PR本文に書く",
    "- ビルドが通ること（`ios/scripts/remote-build-check.sh`）。iOS拡張の画面の一覧から消えることは、マージ後の「更新」で確かめる",
  );
  return {
    title: `iOS${kindLabel}${targetLabel ? `「${targetLabel}」` : ""}を削除する`,
    body: lines.join("\n"),
  };
}

/** Apple Watchの種類を追加するIssue（#6043） */
function buildWatchExtensionIssue(draft: IosExtensionIssueDraft): { title: string; body: string } {
  const kind = WATCH_EXTENSION_KINDS.find((item) => item.kind === draft.watchKind) ?? WATCH_EXTENSION_KINDS[0];
  const description = draft.description.trim();
  const titleSource = splitAttachments(description).body.trim();
  const title = `Apple Watchの${kind.issueLabel}を追加する${titleSource ? `: ${firstLine(titleSource, 40)}` : ""}`;

  const lines = [
    "<!-- ios-extension-request -->",
    "## 表示したい内容",
    "",
    description || "（未記入。実装前に内容を決める）",
    "",
    "## 対象",
    "",
    `- 種類: Apple Watchの${kind.issueLabel}`,
    `- リポジトリ: ${draft.repositoryFullName}`,
  ];
  if (kind.kind === "complication") {
    const shapes = WATCH_COMPLICATION_SHAPES.filter((shape) =>
      (draft.watchShapes ?? DEFAULT_WATCH_COMPLICATION_SHAPES).includes(shape.family),
    );
    if (shapes.length > 0) lines.push(`- 形: ${shapes.map((shape) => `${shape.label}（${shape.family}）`).join("、")}`);
  }
  lines.push(
    "",
    "## 実装の目安",
    "",
    ...WATCH_KIND_GUIDES[kind.kind].map((guide) => `- ${guide}`),
    "- 対応するwatchOSの版は実装時にAppleのドキュメントで確かめる（この目安はwatchOS 26/27時点の情報）",
    "",
    "## 確認",
    "",
    "- Apple Watch実機（またはwatchOSのシミュレータ）で、文字盤・スマートスタックなど該当する場所に出して表示を確認する",
    "- Xcodeでの実機反映が要る場合は、反映後の確認手順をPR本文に書く",
    ARTIFACT_FRAME_GUIDE,
  );
  return { title, body: lines.join("\n") };
}

function firstLine(text: string, max: number): string {
  const line = text.split(/\r?\n/)[0];
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
