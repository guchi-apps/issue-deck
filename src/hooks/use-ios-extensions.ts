"use client";

import { useCallback, useEffect, useState } from "react";

import type { StoredIosWidgetPreview } from "@/lib/ios-extension-layout";
import type { IosWidgetSnapshotRun, StoredIosWidgetSnapshots } from "@/lib/ios-widget-snapshots";
import type { NavCountValue } from "@/lib/nav-count-value";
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
  /** Macで実際に描画した画像。キーは機能（#6025） */
  snapshots?: Record<string, StoredIosWidgetSnapshots>;
  /** 書き出しスクリプトを持ち、実描画を取り込めるか（#6025） */
  snapshotSupported?: boolean;
  /** 直近の実描画の取り込み（#6025） */
  snapshotRun?: IosWidgetSnapshotRun | null;
};

/** 実描画の取り込み中に一覧を読み直す間隔（#6025）。走査は5分キャッシュされ、画像と状態はDBから読む */
const SNAPSHOT_POLL_MS = 15_000;

const isSnapshotActive = (repository: IosExtensionRepository) =>
  repository.snapshotRun?.status === "queued" || repository.snapshotRun?.status === "running";

type IosExtensionsResponse = { repositories?: IosExtensionRepository[] } | null;

/**
 * ホームのカード・左メニューに出す合計件数（#6015）。マウント時に1回取る。取得中は`"loading"`、
 * 取得失敗は`"failed"`で、0件と区別する。iOS拡張画面が取り直したぶんは`update`で反映する。
 */
export function useIosExtensionsCount() {
  const [count, setCount] = useState<NavCountValue>("loading");

  const update = useCallback((repositories: IosExtensionRepository[]) => {
    // 走査の失敗はHTTP 200でも件数が`null`になる
    setCount(countIosExtensions(repositories) ?? "failed");
  }, []);

  useEffect(() => {
    const load = async () => {
      try {
        const response = await fetch("/api/repositories/ios-extensions?summary=1");
        const json = (await response.json().catch(() => null)) as IosExtensionsResponse;
        if (response.ok && json?.repositories) update(json.repositories);
        else setCount("failed");
      } catch {
        setCount("failed");
      }
    };
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [update]);

  return { count, update };
}

/** iOS拡張の一覧（#3708）。`active`のときだけ取得する（画面を開いたときだけGitHubを呼ぶ） */
export function useIosExtensions(active = true, onLoaded?: (repositories: IosExtensionRepository[]) => void) {
  const [repositories, setRepositories] = useState<IosExtensionRepository[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (force = false, silent = false) => {
    if (!silent) setIsLoading(true);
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
      if (!silent) setIsLoading(false);
    }
  }, [onLoaded]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [active, refresh]);

  // 実描画を取り込んでいる間だけ、終わるまで静かに読み直す
  const snapshotActive = repositories.some(isSnapshotActive);
  useEffect(() => {
    if (!active || !snapshotActive) return;
    const timer = window.setInterval(() => void refresh(false, true), SNAPSHOT_POLL_MS);
    return () => window.clearInterval(timer);
  }, [active, snapshotActive, refresh]);

  /** 1つのアプリのウィジェットをMacで実際に描画して取り込む（#6025）。失敗は理由を投げる */
  const requestSnapshot = useCallback(async (fullName: string) => {
    const response = await fetch("/api/repositories/ios-extensions/snapshots", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryFullName: fullName }),
    });
    const json = (await response.json().catch(() => null)) as { run?: IosWidgetSnapshotRun; message?: string } | null;
    if (!response.ok || !json?.run) {
      throw new Error(json?.message ?? `描画を依頼できませんでした (${response.status})`);
    }
    const run = json.run;
    setRepositories((current) =>
      current.map((repository) => (repository.fullName === fullName ? { ...repository, snapshotRun: run } : repository)),
    );
  }, []);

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

  return { repositories, isLoading, error, refresh, generatePreview, requestSnapshot };
}
