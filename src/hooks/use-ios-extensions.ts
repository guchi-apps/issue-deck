"use client";

import { useCallback, useEffect, useState } from "react";

import type { StoredIosWidgetPreview } from "@/lib/ios-extension-layout";
import { countIosExtensions, type IosExtension, type IosExtensionFeature } from "@/lib/ios-extensions";

export type IosExtensionRepository = {
  fullName: string;
  htmlUrl: string;
  extensions: IosExtension[];
  scannedFiles: number;
  truncated: boolean;
  error: string | null;
  incomplete: boolean;
  /** 保存済みの中身の図。キーは機能（`iosFeatureKey`。#6014） */
  previews?: Record<string, StoredIosWidgetPreview>;
};

type IosExtensionsResponse = { repositories?: IosExtensionRepository[] } | null;

/**
 * ホームのカード・左メニューに出す合計件数（#6015）。マウント時に1回取る。取得中・取得失敗は
 * `null`で、0件と区別する。iOS拡張画面が取り直したぶんは`update`で反映する。
 */
export function useIosExtensionsCount() {
  const [count, setCount] = useState<number | null>(null);

  const update = useCallback((repositories: IosExtensionRepository[]) => {
    setCount(countIosExtensions(repositories));
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch("/api/repositories/ios-extensions?summary=1");
        const json = (await response.json().catch(() => null)) as IosExtensionsResponse;
        if (response.ok && json?.repositories) update(json.repositories);
      } catch {
        // 件数が出ないだけにする
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [update]);

  return { count, update };
}

/** iOS拡張の一覧（#3708）。`active`のときだけ取得する（画面を開いたときだけGitHubを呼ぶ） */
export function useIosExtensions(active = true, onLoaded?: (repositories: IosExtensionRepository[]) => void) {
  const [repositories, setRepositories] = useState<IosExtensionRepository[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (force = false) => {
    setIsLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/repositories/ios-extensions${force ? "?refresh=1" : ""}`);
      const json = (await response.json().catch(() => null)) as IosExtensionsResponse;
      if (!response.ok) throw new Error(`iOS拡張を取得できませんでした (${response.status})`);
      setRepositories(json?.repositories ?? []);
      if (json?.repositories) onLoaded?.(json.repositories);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "iOS拡張を取得できませんでした");
    } finally {
      setIsLoading(false);
    }
  }, [onLoaded]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [active, refresh]);

  /** 1機能ぶんの中身の図をAIで作り、一覧へ反映する。失敗は理由を投げる */
  const generatePreview = useCallback(async (fullName: string, feature: IosExtensionFeature) => {
    const response = await fetch("/api/repositories/ios-extensions/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryFullName: fullName, path: feature.path, name: feature.name }),
    });
    const json = (await response.json().catch(() => null)) as (StoredIosWidgetPreview & { message?: string }) | null;
    if (!response.ok || !json?.preview) {
      throw new Error(json?.message ?? `中身の図を作れませんでした (${response.status})`);
    }
    setRepositories((current) =>
      current.map((repository) =>
        repository.fullName === fullName
          ? { ...repository, previews: { ...repository.previews, [feature.key]: json } }
          : repository,
      ),
    );
  }, []);

  return { repositories, isLoading, error, refresh, generatePreview };
}
