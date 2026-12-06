import type { IosExtensionFeature } from "@/lib/ios-extensions";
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
import { cn } from "@/lib/utils";

/**
 * iOS拡張の配置イメージ図（#6014）。端末の画面を模した絵なので、色はテーマに追従させず固定する。
 * 中身の図が無いときは、置ける形の枠に名前とサイズだけを描く。
 */
export function IosExtensionLayoutPreview({ feature, preview }: { feature: IosExtensionFeature; preview: IosWidgetPreview | null }) {
  const { slots, estimated } = iosFeatureSlots(feature);
  const title = feature.displayName ?? feature.name;
  const contentOf = (surface: IosPreviewSurface) => preview?.surfaces.find((entry) => entry.surface === surface);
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
          const slotFor = (surface: IosPreviewSurface) => (
            <Slot key={surface} surface={surface} title={title} blocks={contentOf(surface)?.blocks} />
          );
          // ロック画面の日付の行は時計より上に出る
          const aboveClock: IosPreviewSurface[] = screen === "lock" ? surfaces.filter((surface) => surface === "accessoryInline") : [];
          return (
            <figure key={screen} className="w-40 shrink-0">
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
      {estimated && <p className="text-[11px] text-muted-foreground">対応サイズをソースから読めないため、代表の形で描いています。</p>}
    </div>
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
