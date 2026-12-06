import { isWatchExtensionPath, type IosExtensionFeature } from "@/lib/ios-extensions";
import {
  IOS_PREVIEW_SCREEN_LABELS,
  IOS_PREVIEW_SCREENS,
  IOS_PREVIEW_SURFACE_LABELS,
  iosFeatureSlots,
  type IosPreviewBlock,
  type IosPreviewScreen,
  type IosPreviewSurface,
  type IosWidgetPreview,
} from "@/lib/ios-extension-layout";
import type { IosWidgetSnapshotImage, StoredIosWidgetSnapshots } from "@/lib/ios-widget-snapshots";
import { cn } from "@/lib/utils";

/**
 * 実描画の画像（#6025）を置く画面の幅。書き出しは幅393ptの端末で描いているので、画面の絵の幅との比で縮める。
 * AIの図の端末（`w-40`）より広くとり、実物の文字が読める大きさにする
 */
const REAL_SCREEN_WIDTH_PX = 256;
const DEVICE_WIDTH_PT = 393;
/** 書き出しの倍率（`WidgetSnapshotWriter.scale`） */
const SNAPSHOT_SCALE = 3;

/**
 * iOS拡張の配置イメージ図（#6014）。端末の画面を模した絵なので、色はテーマに追従させず固定する。
 * Macで実際に描画した画像（#6025）があるサイズはその画像を実寸の比で置き、無いサイズはAIの図、
 * それも無ければ置ける形の枠に名前とサイズだけを描く。
 */
export function IosExtensionLayoutPreview({
  feature,
  preview,
  snapshots = null,
}: {
  feature: IosExtensionFeature;
  preview: IosWidgetPreview | null;
  snapshots?: StoredIosWidgetSnapshots | null;
}) {
  const { slots, estimated } = iosFeatureSlots(feature);
  const title = feature.displayName ?? feature.name;
  const contentOf = (surface: IosPreviewSurface) => preview?.surfaces.find((entry) => entry.surface === surface);
  const imageOf = (surface: IosPreviewSurface) => snapshots?.images[surface];
  const texts = [...new Set(slots.map((slot) => slot.surface))].flatMap((surface) => {
    const text = contentOf(surface)?.text;
    return text ? [{ surface, text }] : [];
  });

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-3 overflow-x-auto pb-1">
        {IOS_PREVIEW_SCREENS.map((screen) => {
          const surfaces = slots.filter((slot) => slot.screen === screen).map((slot) => slot.surface);
          if (surfaces.length === 0) return null;
          // 実描画が1つでもある画面は、実物の比で置けるよう広い端末で描く
          const real = surfaces.some((surface) => imageOf(surface));
          const slotFor = (surface: IosPreviewSurface) => {
            const image = imageOf(surface);
            return image ? (
              <SnapshotSlot key={surface} surface={surface} title={title} image={image} />
            ) : (
              <Slot key={surface} surface={surface} title={title} blocks={contentOf(surface)?.blocks} />
            );
          };
          // ロック画面の日付の行は時計より上に出る
          const aboveClock: IosPreviewSurface[] = screen === "lock" ? surfaces.filter((surface) => surface === "accessoryInline") : [];
          return (
            <figure key={screen} className={cn("shrink-0", real ? "w-64" : "w-40")}>
              <Screen screen={screen} aboveClock={aboveClock.map(slotFor)}>
                {surfaces.filter((surface) => !aboveClock.includes(surface)).map(slotFor)}
              </Screen>
              <figcaption className="mt-1 text-center text-[11px] text-muted-foreground">
                {IOS_PREVIEW_SCREEN_LABELS[screen]}（{surfaces.map((surface) => IOS_PREVIEW_SURFACE_LABELS[surface]).join("・")}）
              </figcaption>
            </figure>
          );
        })}
      </div>
      {texts.length > 0 && (
        <ul className="space-y-0.5 text-xs">
          {texts.map(({ surface, text }) => (
            <li key={surface}>
              <span className="font-medium">{IOS_PREVIEW_SURFACE_LABELS[surface]}</span>: {text}
            </li>
          ))}
        </ul>
      )}
      <TapDestination feature={feature} preview={preview} />
      {estimated && <p className="text-[11px] text-muted-foreground">対応サイズをソースから読めないため、代表の形で描いています。</p>}
    </div>
  );
}

/**
 * タップしたときに開くアプリ画面（#6057）。`tap`は3状態で、未生成（undefined）は作り直しを促し、
 * 検出なし（null）だけを「未検出」と表示する。Apple Watch向けはウォッチ型、それ以外は端末型で描く
 */
function TapDestination({ feature, preview }: { feature: IosExtensionFeature; preview: IosWidgetPreview | null }) {
  if (!preview) return null;
  const { tap } = preview;
  if (tap === undefined) {
    return <p className="text-[11px] text-muted-foreground">タップ先の画面は「作り直す」で表示されます。</p>;
  }
  if (tap === null) return <p className="text-[11px] text-muted-foreground">タップ先: 未検出</p>;
  const watch = isWatchExtensionPath(feature.path);
  return (
    <figure data-testid="tap-destination" className="flex items-center gap-3">
      <span aria-hidden className="text-xl text-blue-600">→</span>
      <div className="space-y-1">
        <div
          className={cn(
            "flex flex-col gap-1 overflow-hidden border-4 border-zinc-700 p-2 text-[8px] leading-snug",
            watch ? "min-h-40 w-36 rounded-[2.25rem] bg-black text-white" : "min-h-52 w-40 rounded-3xl bg-white text-zinc-900",
          )}
        >
          {tap.blocks.map((block, index) => <Block key={index} block={block} />)}
        </div>
        <figcaption className="text-[11px] text-muted-foreground">
          <span className="font-semibold text-blue-600">タップで開く</span>：{tap.screen}
          {tap.url ? <span className="font-mono">（{tap.url}）</span> : null}
          <br />
          {watch ? "ウォッチアプリの画面" : "アプリの画面"}（AIによる推定・値は見本）
        </figcaption>
      </div>
    </figure>
  );
}

function Screen({ screen, aboveClock, children }: { screen: IosPreviewScreen; aboveClock: React.ReactNode; children: React.ReactNode }) {
  if (screen === "watch") {
    return (
      <div className="mx-auto flex min-h-40 w-36 flex-col items-center justify-center gap-2 rounded-[2.25rem] border-4 border-zinc-700 bg-black p-2 text-white">
        {children}
      </div>
    );
  }
  const dark = screen === "lock" || screen === "control";
  return (
    <div
      className={cn(
        "relative flex min-h-80 flex-col items-center gap-1.5 overflow-hidden rounded-3xl border-[3px] border-zinc-700 px-2 pt-6 pb-2",
        dark ? "bg-zinc-700 text-white" : "bg-zinc-300 text-zinc-900",
      )}
    >
      <span aria-hidden className="absolute top-1.5 left-1/2 h-3 w-11 -translate-x-1/2 rounded-full bg-zinc-900" />
      {aboveClock}
      {screen === "lock" && <span aria-hidden className="text-4xl leading-tight font-semibold">9:41</span>}
      {children}
    </div>
  );
}

const SLOT_CLASSES: Record<IosPreviewSurface, string> = {
  systemSmall: "size-[66px] self-start rounded-xl bg-white p-1.5 text-zinc-900",
  systemMedium: "h-[66px] w-full rounded-xl bg-white p-1.5 text-zinc-900",
  systemLarge: "h-[138px] w-full rounded-xl bg-white p-1.5 text-zinc-900",
  systemExtraLargePortrait: "h-[210px] w-full rounded-xl bg-white p-1.5 text-zinc-900",
  systemExtraLarge: "h-[138px] w-full rounded-xl bg-white p-1.5 text-zinc-900",
  accessoryInline: "w-full rounded-md bg-white/20 px-1.5 text-center",
  accessoryCircular: "size-12 justify-center rounded-full bg-white/20 p-1 text-center",
  accessoryRectangular: "h-12 w-32 rounded-lg bg-white/20 px-1.5 py-0.5",
  accessoryCorner: "size-12 justify-center rounded-tl-3xl bg-white/20 p-1 text-center",
  liveActivity: "mt-auto w-full rounded-2xl bg-white/20 p-2",
  dynamicIsland: "w-full rounded-3xl bg-zinc-900 p-2.5 text-white",
  control: "mt-6 w-full items-center text-center",
};

function Slot({ surface, title, blocks }: { surface: IosPreviewSurface; title: string; blocks?: IosPreviewBlock[] }) {
  return (
    <div data-surface={surface} className={cn("flex shrink-0 flex-col gap-0.5 overflow-hidden text-[8px] leading-snug", SLOT_CLASSES[surface])}>
      {blocks ? (
        blocks.map((block, index) => <Block key={index} block={block} />)
      ) : (
        <>
          <span className="font-semibold">{title}</span>
          <span className="opacity-60">{IOS_PREVIEW_SURFACE_LABELS[surface]}</span>
        </>
      )}
    </div>
  );
}

/** 実描画の画像。書き出しの実寸（pt）を端末の絵の幅との比で縮めて置く */
function SnapshotSlot({ surface, title, image }: { surface: IosPreviewSurface; title: string; image: IosWidgetSnapshotImage }) {
  const ratio = REAL_SCREEN_WIDTH_PX / DEVICE_WIDTH_PT / SNAPSHOT_SCALE;
  const width = Math.round(image.width * ratio);
  const height = Math.round(image.height * ratio);
  const alignStart = surface === "systemSmall" || surface === "accessoryCircular";
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      data-surface={surface}
      src={image.url}
      width={width}
      height={height}
      alt={`${title}（${IOS_PREVIEW_SURFACE_LABELS[surface]}）の実際の表示`}
      loading="lazy"
      className={cn("shrink-0", alignStart && "self-start", surface === "liveActivity" && "mt-auto")}
      style={{ width, height }}
    />
  );
}

function Block({ block }: { block: IosPreviewBlock }) {
  switch (block.type) {
    case "title":
      return <span className="text-[9px] font-semibold">{block.label || block.value}</span>;
    case "value":
      return (
        <span>
          <span className="block text-sm leading-tight font-semibold tabular-nums">{block.value}</span>
          {block.label && <span className="opacity-60">{block.label}</span>}
        </span>
      );
    case "row":
      return (
        <span className="flex justify-between gap-1">
          <span className="truncate">{block.label}</span>
          <span className="shrink-0 font-semibold tabular-nums">{block.value}</span>
        </span>
      );
    case "bar":
      return (
        <span aria-hidden className="block h-1 shrink-0 overflow-hidden rounded-full bg-current/25">
          <span className="block h-full rounded-full bg-current" style={{ width: `${block.percent ?? 0}%` }} />
        </span>
      );
    case "button":
      return <span className="rounded-full border border-current/30 px-1.5 text-center">{block.label || block.value}</span>;
    case "divider":
      return <span aria-hidden className="block h-px shrink-0 bg-current/20" />;
    default:
      return <span>{[block.label, block.value].filter(Boolean).join(" ")}</span>;
  }
}
