import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { generateIosWidgetPreview } from "@/lib/claude/ios-widget-preview";
import { getAppAiToken } from "@/lib/claude/request";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { iosFeatureSlots } from "@/lib/ios-extension-layout";
import {
  appEntryPointEntries,
  selectAppSources,
  fetchRepositoryTree,
  fetchSources,
  iosPreviewFeatureHash,
  iosPreviewSourceHash,
  selectPreviewSources,
  siblingSwiftEntries,
} from "@/lib/ios-extension-sources";
import {
  detectExtensionsInSource,
  groupIosExtensionFeatures,
  IOS_EXTENSION_REPOSITORY_NAMES,
  iosFeatureKey,
} from "@/lib/ios-extensions";

/** 図の元に取るファイル数の上限 */
const MAX_FILES = 40;

/** 1機能ぶんの中身の見本図をAIで作って保存する（#6014）。画面のボタンを押したときだけ呼ぶ */
export function POST(request: NextRequest) {
  return withGithubApiFeature("ios_extensions", () => handlePOST(request));
}

async function handlePOST(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const repositoryFullName: unknown = payload?.repositoryFullName;
  const path: unknown = payload?.path;
  const name: unknown = payload?.name;
  if (typeof repositoryFullName !== "string" || typeof path !== "string" || typeof name !== "string") {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const repository = (IOS_EXTENSION_REPOSITORY_NAMES as readonly string[]).includes(repositoryFullName)
    ? await db.repository.findFirst({
        where: {
          fullName: repositoryFullName,
          archived: false,
          installation: { userInstallations: { some: { userId } } },
        },
        include: { installation: true },
      })
    : null;
  if (!repository) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const aiToken = await getAppAiToken("ios_widget_preview");
  if (!aiToken) {
    return NextResponse.json({ error: "not_configured", message: "アプリ内AIが設定されていません" }, { status: 501 });
  }

  try {
    const token = await getInstallationToken(repository.installation.installationId);
    const tree = await fetchRepositoryTree(token, repository.fullName, repository.defaultBranch);
    if (!tree) throw new Error("ツリーを取得できませんでした");

    const siblings = siblingSwiftEntries(tree.tree, path);
    const widgetEntry = siblings.find((entry) => entry.path === path);
    if (!widgetEntry) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const entries = [widgetEntry, ...siblings.filter((entry) => entry !== widgetEntry)].slice(0, MAX_FILES);
    const files = await fetchSources(token, repository.fullName, entries);

    const widgetSource = files.find((file) => file.path === path)?.source;
    const feature = groupIosExtensionFeatures(detectExtensionsInSource(path, widgetSource ?? "")).find(
      (candidate) => candidate.key === iosFeatureKey(path, name),
    );
    if (!feature) return NextResponse.json({ error: "not_found" }, { status: 404 });

    // タップ先を受けるアプリ側のファイルは、ウィジェット側とは別枠で足す（#6057）
    const appFiles = selectAppSources(await fetchSources(token, repository.fullName, appEntryPointEntries(tree.tree, path)));

    const preview = await generateIosWidgetPreview(aiToken, {
      widgetName: feature.name,
      surfaces: [...new Set(iosFeatureSlots(feature).slots.map((slot) => slot.surface))],
      files: selectPreviewSources(files, path),
      appFiles,
    });

    const featureHash = iosPreviewFeatureHash(path, name);
    const data = { sourceHash: iosPreviewSourceHash(tree.tree, path), preview, generatedAt: new Date() };
    await db.iosWidgetPreview.upsert({
      where: { repositoryId_featureHash: { repositoryId: repository.id, featureHash } },
      create: { repositoryId: repository.id, featureHash, ...data },
      update: data,
    });

    return NextResponse.json({ preview, generatedAt: data.generatedAt.toISOString(), stale: false });
  } catch (error) {
    console.error(`[POST /api/repositories/ios-extensions/preview] ${repositoryFullName} ${path}:`, error);
    return NextResponse.json(
      { error: "preview_generation_failed", message: error instanceof Error ? error.message : String(error) },
      { status: 502 },
    );
  }
}
