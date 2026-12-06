/**
 * iOS拡張の配置イメージ図のデータ（#6014）。画面からも読む純関数だけを置く。
 *
 * 図の中身はAIがSwiftソースから推定した**決まった形の部品**（`IosPreviewBlock`）で受け取り、
 * 描画はこちらのコンポーネントが行う。AIの出力をHTMLとして画面へ入れない。
 */
import { isWatchExtensionPath, type IosExtensionFeature } from "@/lib/ios-extensions";

export const IOS_PREVIEW_SURFACES = [
  "systemSmall",
  "systemMedium",
  "systemLarge",
  "systemExtraLargePortrait",
  "systemExtraLarge",
  "accessoryInline",
  "accessoryCircular",
  "accessoryRectangular",
  "accessoryCorner",
  "liveActivity",
  "dynamicIsland",
  "control",
] as const;
export type IosPreviewSurface = (typeof IOS_PREVIEW_SURFACES)[number];

export const IOS_PREVIEW_SURFACE_LABELS: Record<IosPreviewSurface, string> = {
  systemSmall: "小",
  systemMedium: "中",
  systemLarge: "大",
  systemExtraLargePortrait: "特大（縦）",
  systemExtraLarge: "特大",
  accessoryInline: "日付の行",
  accessoryCircular: "丸型",
  accessoryRectangular: "横長",
  accessoryCorner: "角",
  liveActivity: "ライブアクティビティ",
  dynamicIsland: "Dynamic Island",
  control: "コントロール",
};

export const IOS_PREVIEW_SCREENS = ["home", "lock", "island", "control", "watch"] as const;
export type IosPreviewScreen = (typeof IOS_PREVIEW_SCREENS)[number];

export const IOS_PREVIEW_SCREEN_LABELS: Record<IosPreviewScreen, string> = {
  home: "ホーム画面",
  lock: "ロック画面",
  island: "Dynamic Island",
  control: "コントロールセンター",
  watch: "Apple Watch",
};

export type IosPreviewSlot = { screen: IosPreviewScreen; surface: IosPreviewSurface };

/**
 * 1つの機能が置ける場所と形。対応サイズが読めないものは代表の形で描き、`estimated`を立てる
 */
export function iosFeatureSlots(feature: IosExtensionFeature): { slots: IosPreviewSlot[]; estimated: boolean } {
  const watch = isWatchExtensionPath(feature.path);
  const slots: IosPreviewSlot[] = [];
  let estimated = false;
  const add = (screen: IosPreviewScreen, surface: IosPreviewSurface) => {
    if (!slots.some((slot) => slot.screen === screen && slot.surface === surface)) slots.push({ screen, surface });
  };

  for (const placement of feature.placements) {
    if (placement.kind === "control") add("control", "control");
    else if (placement.kind === "live-activity") {
      add("lock", "liveActivity");
      add("island", "dynamicIsland");
    } else {
      let families = IOS_PREVIEW_SURFACES.filter((surface) => placement.families.includes(surface));
      if (families.length === 0) {
        estimated = true;
        // Apple Watchには`system*`の形が無いので、種類に関係なくaccessoryで描く（#6033）
        families =
          placement.kind === "widget" && !watch ? ["systemSmall", "systemMedium", "systemLarge"] : ["accessoryRectangular"];
      }
      for (const family of families) {
        add(watch ? "watch" : family.startsWith("system") ? "home" : "lock", family);
      }
    }
  }

  slots.sort(
    (a, b) =>
      IOS_PREVIEW_SCREENS.indexOf(a.screen) - IOS_PREVIEW_SCREENS.indexOf(b.screen) ||
      IOS_PREVIEW_SURFACES.indexOf(a.surface) - IOS_PREVIEW_SURFACES.indexOf(b.surface),
  );
  return { slots, estimated };
}

export const IOS_PREVIEW_BLOCK_TYPES = ["title", "text", "value", "row", "bar", "button", "divider"] as const;
export type IosPreviewBlockType = (typeof IOS_PREVIEW_BLOCK_TYPES)[number];

export type IosPreviewBlock = {
  type: IosPreviewBlockType;
  label: string;
  value: string;
  /** `bar`の塗り（0〜100） */
  percent: number | null;
};

export type IosWidgetPreview = {
  /** 何を表示する機能かの短い説明 */
  summary: string;
  surfaces: { surface: IosPreviewSurface; text: string; blocks: IosPreviewBlock[] }[];
  /**
   * タップしたときに開くアプリ画面（#6057）。3状態:
   * `undefined`＝未生成（#6014以降の保存済みの図）／`null`＝調べたがタップ先が読めなかった／オブジェクト＝あり
   */
  tap?: IosPreviewTap | null;
};

export type IosPreviewTap = { screen: string; url: string; blocks: IosPreviewBlock[] };

/** 保存した図と、その後ソースが変わったか */
export type StoredIosWidgetPreview = { preview: IosWidgetPreview; generatedAt: string; stale: boolean };

const MAX_BLOCKS = 14;

function clip(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function parseBlock(value: unknown): IosPreviewBlock | null {
  if (!value || typeof value !== "object") return null;
  const block = value as Record<string, unknown>;
  const type = IOS_PREVIEW_BLOCK_TYPES.find((candidate) => candidate === block.type);
  if (!type) return null;
  const percent =
    typeof block.percent === "number" && Number.isFinite(block.percent)
      ? Math.min(100, Math.max(0, block.percent))
      : null;
  return { type, label: clip(block.label, 60), value: clip(block.value, 40), percent };
}

/** `tap`の検証。キーが無ければ未生成（undefined）、あっても使えなければ検出なし（null） */
function parseTap(raw: Record<string, unknown>): IosPreviewTap | null | undefined {
  if (!("tap" in raw) || raw.tap === undefined) return undefined;
  const value = raw.tap;
  if (!value || typeof value !== "object") return null;
  const tap = value as Record<string, unknown>;
  const blocks = (Array.isArray(tap.blocks) ? tap.blocks : [])
    .map(parseBlock)
    .filter((block): block is IosPreviewBlock => block !== null)
    .slice(0, MAX_BLOCKS);
  const screen = clip(tap.screen, 40);
  if (!screen || blocks.length === 0) return null;
  return { screen, url: clip(tap.url, 120), blocks };
}

/** AIの応答・保存値を検証して形を揃える。使える図が1つも無ければnull */
export function parseIosWidgetPreview(value: unknown): IosWidgetPreview | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { summary?: unknown; surfaces?: unknown; tap?: unknown };
  if (!Array.isArray(raw.surfaces)) return null;
  const surfaces: IosWidgetPreview["surfaces"] = [];
  for (const entry of raw.surfaces as Record<string, unknown>[]) {
    const surface = IOS_PREVIEW_SURFACES.find((candidate) => candidate === entry?.surface);
    if (!surface || surfaces.some((existing) => existing.surface === surface)) continue;
    const blocks = (Array.isArray(entry.blocks) ? entry.blocks : [])
      .map(parseBlock)
      .filter((block): block is IosPreviewBlock => block !== null)
      .slice(0, MAX_BLOCKS);
    if (blocks.length === 0) continue;
    surfaces.push({ surface, text: clip(entry.text, 160), blocks });
  }
  if (surfaces.length === 0) return null;
  const tap = parseTap(raw as Record<string, unknown>);
  return { summary: clip(raw.summary, 200), surfaces, ...(tap !== undefined && { tap }) };
}
