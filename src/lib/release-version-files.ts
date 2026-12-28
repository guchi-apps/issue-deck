/** 版ファイルの読み取りと、版上げで変わったファイルの分類（公開フローが使う） */

export type ChangedFileCategory = "version" | "changelog" | "ios_version" | "dependency" | "other";

export type VersionPathRules = {
  /** `version-file`（既定package.json）。その階層のロックファイルも版の書き換えとして扱う */
  versionFile: string;
};

const CHANGELOG_PATTERN = /(^|\/)(changelog|release-notes|updates?-history)[^/]*$|^\.github\/release-notes\.md$/i;
const IOS_VERSION_PATTERN = /(^|\/)(Info\.plist|project\.pbxproj|[^/]*\.xcconfig)$/;
const DEPENDENCY_PATTERN = /(^|\/)(pnpm-lock\.yaml|yarn\.lock|Podfile\.lock|Package\.resolved|Gemfile\.lock|poetry\.lock|requirements[^/]*\.txt)$/;

/** バンプで変わったファイル1件を分類する。分類できないものは`other` */
export function categorizeChangedFile(path: string, rules: VersionPathRules): ChangedFileCategory {
  const versionDir = rules.versionFile.includes("/") ? rules.versionFile.slice(0, rules.versionFile.lastIndexOf("/") + 1) : "";
  if (path === rules.versionFile || path === `${versionDir}package-lock.json` || path === `${versionDir}npm-shrinkwrap.json`) return "version";
  if (DEPENDENCY_PATTERN.test(path)) return "dependency";
  if (IOS_VERSION_PATTERN.test(path)) return "ios_version";
  if (CHANGELOG_PATTERN.test(path)) return "changelog";
  return "other";
}

const IOS_VERSION_LINE = /^\s*(MARKETING_VERSION|CURRENT_PROJECT_VERSION)\s*=\s*"?([^";\s]+)"?\s*;?\s*$/;

/**
 * iOS設定ファイルのpatchが、版番号の行（`MARKETING_VERSION`・`CURRENT_PROJECT_VERSION`）の書き換えだけか（#4753）。
 * 削除行と追加行が同じキーの並びで対になり、追加後の`MARKETING_VERSION`が予約済みの正式版と一致するときだけtrue。
 * patchが無い（巨大差分）・他の行が変わる場合はfalse
 */
export function isIosVersionLinesOnlyPatch(patch: string | null | undefined, expectedVersion: string): boolean {
  if (!patch) return false;
  const removed: [string, string][] = [];
  const added: [string, string][] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@") || line.startsWith("\\") || line === "") continue;
    const sign = line[0];
    if (sign !== "+" && sign !== "-") continue;
    const m = IOS_VERSION_LINE.exec(line.slice(1));
    if (!m) return false;
    (sign === "-" ? removed : added).push([m[1], m[2]]);
  }
  if (removed.length === 0 || removed.length !== added.length) return false;
  return added.every(([key, value], i) => {
    if (removed[i][0] !== key) return false;
    return key === "MARKETING_VERSION" ? value === expectedVersion : /^\d+$/.test(value);
  });
}

/**
 * ファイルの内容から、`version-query`（`.version`・`.a.b`のような単純な経路）で版を読む。
 * 読めない式・JSONでないファイルはnull（呼び出し側は「バンプ済み」と判定しない）
 */
export function readVersionFromText(text: string | null, versionQuery: string): string | null {
  if (text === null || !/^\.[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/.test(versionQuery)) return null;
  try {
    let value: unknown = JSON.parse(text);
    for (const key of versionQuery.slice(1).split(".")) {
      if (typeof value !== "object" || value === null) return null;
      value = (value as Record<string, unknown>)[key];
    }
    return typeof value === "string" && /^v?\d+\.\d+\.\d+/.test(value) ? value.replace(/^v/, "") : null;
  } catch {
    return null;
  }
}
