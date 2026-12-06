/**
 * iOSウィジェットをMacで実際に描画した画像（#6025）の取り決め。画面からも読む純関数だけを置く。
 *
 * 各アプリの`ios/scripts/render-widget-snapshots.sh <出力先>`が、置き場所・サイズごとのPNGと
 * `manifest.json`を書き出す（issue-deckの実装は`ios/SnapshotTests/WidgetSnapshotWriter.swift`）。
 * pollerの`scripts/run-ios-widget-snapshot.sh`がそれを`POST /api/dispatch/ios-widget-snapshots`へ送り、
 * サーバーが機能（`パス#構造体名`）×サイズごとに保存する。画面は画像があるサイズだけ実画像で描き、
 * 無いサイズ（Dynamic Island・コントロールなど）は#6014のAIの図のまま描く。
 */
import { IOS_PREVIEW_SURFACES, type IosPreviewSurface } from "@/lib/ios-extension-layout";
import { iosFeatureKey } from "@/lib/ios-extensions";

/** 1回の書き出しで受け取る画像の上限（1アプリのウィジェット×サイズの数としては十分な余裕） */
export const IOS_WIDGET_SNAPSHOT_MAX_IMAGES = 60;
/** 画像1枚の上限。3倍で描いた大サイズのウィジェットでも数百KB */
export const IOS_WIDGET_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;
/** 画素の一辺の上限（iPadの特大を3倍で描いても収まる値） */
const MAX_PIXELS = 4096;

/** Issueに紐づかないジョブなので`issueNumber`は0（`PREVIEW_ISSUE_NUMBER`などと同じ作法） */
export const IOS_WIDGET_SNAPSHOT_ISSUE_NUMBER = 0;

/** リポジトリごとに未完了を1件へ絞る */
export function buildIosWidgetSnapshotActiveKey(repositoryFullName: string): string {
  return `ios_widget_snapshot:${repositoryFullName}`;
}

export type IosWidgetSnapshotManifestEntry = {
  /** リポジトリのルートからのSwiftファイルのパス */
  path: string;
  /** `Widget`に準拠した構造体名 */
  widget: string;
  surface: IosPreviewSurface;
  /** 出力先ディレクトリ内のファイル名 */
  file: string;
  width: number;
  height: number;
};

const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.png$/;
const SWIFT_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,120}$/;

/** リポジトリ内の相対パス。`..`・絶対パス・制御文字を含むものは弾く */
function isSafeRepositoryPath(path: string): boolean {
  if (path.length === 0 || path.length > 300 || !path.endsWith(".swift")) return false;
  if (path.startsWith("/") || /[\u0000-\u001f\\]/.test(path)) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_PIXELS ? value : null;
}

/**
 * `manifest.json`を検証する。形が合わない項目は捨て、同じ機能・サイズが重なれば先を採る。
 * 使える項目が1つも無ければ、何が悪かったかを`error`で返す
 */
export function parseIosWidgetSnapshotManifest(
  value: unknown,
): { ok: true; entries: IosWidgetSnapshotManifestEntry[] } | { ok: false; error: string } {
  if (!value || typeof value !== "object") return { ok: false, error: "manifest.json の形が不正です" };
  const raw = value as { version?: unknown; snapshots?: unknown };
  if (raw.version !== 1) return { ok: false, error: "manifest.json の version が 1 ではありません" };
  if (!Array.isArray(raw.snapshots)) return { ok: false, error: "manifest.json に snapshots がありません" };
  if (raw.snapshots.length > IOS_WIDGET_SNAPSHOT_MAX_IMAGES) {
    return { ok: false, error: `画像が多すぎます（上限${IOS_WIDGET_SNAPSHOT_MAX_IMAGES}枚）` };
  }

  const entries: IosWidgetSnapshotManifestEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw.snapshots as Record<string, unknown>[]) {
    if (!item || typeof item !== "object") continue;
    const { path, widget, file } = item;
    const surface = IOS_PREVIEW_SURFACES.find((candidate) => candidate === item.surface);
    const width = positiveInt(item.width);
    const height = positiveInt(item.height);
    if (typeof path !== "string" || !isSafeRepositoryPath(path)) continue;
    if (typeof widget !== "string" || !SWIFT_IDENTIFIER.test(widget)) continue;
    if (typeof file !== "string" || !SAFE_FILE.test(file)) continue;
    if (!surface || width === null || height === null) continue;
    const key = `${iosFeatureKey(path, widget)} ${surface}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ path, widget, surface, file, width, height });
  }
  if (entries.length === 0) return { ok: false, error: "manifest.json に使える画像がありません" };
  return { ok: true, entries };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** PNGの先頭8バイトと、IHDRに書かれた画素数（読めなければnull） */
export function readPngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // 8バイトのシグネチャ→長さ(4)→"IHDR"(4)→幅(4)→高さ(4)
  if (String.fromCharCode(...bytes.slice(12, 16)) !== "IHDR") return null;
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** 1つのサイズの画像。`url`は認証付きで配信するAPIのパス */
export type IosWidgetSnapshotImage = { url: string; width: number; height: number };

/** 1つの機能ぶんの実描画。画面の`IosExtensionLayoutPreview`が読む */
export type StoredIosWidgetSnapshots = {
  images: Partial<Record<IosPreviewSurface, IosWidgetSnapshotImage>>;
  commitSha: string;
  capturedAt: string;
  /** 描画した後にソースが変わったか */
  stale: boolean;
};

/** リポジトリごとの、直近の書き出しの状態（画面のボタンの横に出す） */
export type IosWidgetSnapshotRun = {
  status: "queued" | "running" | "succeeded" | "failed";
  message: string | null;
  finishedAt: string | null;
};
