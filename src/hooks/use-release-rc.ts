"use client";

import type { ReleaseRcFacts } from "@/types/pull-request";
import { useCallback, useEffect, useState } from "react";

import { isAutoPublishRunning } from "@/lib/release-autopilot-view";
import type { DevelopSyncStatus } from "@/lib/release-develop-sync";
import type { RcFinalizationOverview } from "@/lib/release-finalize-run";
import type { RcOverview } from "@/lib/release-rc-run";

import { clientErrorMessage } from "@/lib/client-error-message";
/**
 * 候補の状況に、公開準備（#4496）の状況と、本番反映以降のdevelop同期（#4641）の状況を足したもの。
 * どちらも無い応答（旧い応答）でも読める
 */
export type RcOverviewWithFinalization = RcOverview & {
  finalization?: RcFinalizationOverview | null;
  developSync?: DevelopSyncStatus | null;
  /** 工程の表示（#5076）の入力。PR一覧の`releaseChecks.rc`と同じ記録。古い応答には無い */
  journeyFacts?: ReleaseRcFacts | null;
  /** 上の記録を読めなかった */
  journeyFactsUnavailable?: boolean;
};

const ACTIVE_POLL_MS = 10_000;
const RETRY_POLL_MS = 30_000;

/** 作成・更新・検証が動いている状態。この間だけ短い間隔で取り直す */
const ACTIVE_STATUSES = new Set([
  "creating",
  "fixing",
  "awaiting_verification",
  "verifying",
  "preparing",
  "awaiting_approval",
  "deploying",
  "verifying_production",
]);

/**
 * リリース候補（#4495）の状況。本番PR詳細から、そのPRに対応する候補（過去のものも含む）と、
 * 旧方式の候補・callerの対応状況を読む。PR番号がnullなら進行中の候補を読む（mainマージ後のスマホ。#5765）。
 * **取得に失敗しても止めず、間隔を空けて取り直す。**
 * 失敗は`error`に残し、「候補なし」とは区別する
 */
export function useReleaseRc(
  repositoryFullName: string,
  pullRequestNumber: number | null,
  enabled: boolean,
  reloadToken = 0,
): { overview: RcOverviewWithFinalization | null; error: string | null; reload: () => void; settledToken: number } {
  const key = `${repositoryFullName}#${pullRequestNumber}`;
  const [loaded, setLoaded] = useState<{ key: string; overview: RcOverviewWithFinalization } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  // 取得を終えた（成功・失敗とも）最新の`reloadToken`。画面の「状態を取り直す」が完了を知るために使う（#5478）
  const [settledToken, setSettledToken] = useState(-1);
  const [localReload, setLocalReload] = useState(0);
  const reload = useCallback(() => setLocalReload((n) => n + 1), []);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const [owner, repo] = repositoryFullName.split("/");
    const params = new URLSearchParams({ owner, repo });
    if (pullRequestNumber !== null) params.set("pullRequest", String(pullRequestNumber));

    const load = async () => {
      let delay: number | null = null;
      try {
        const res = await fetch(`/api/repositories/release/rc?${params.toString()}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`リリース候補の状況を取得できませんでした (${res.status})`);
        const body: RcOverviewWithFinalization = await res.json();
        setLoaded({ key, overview: body });
        setFailure(null);
        setSettledToken(reloadToken);
        if (body.candidate && (ACTIVE_STATUSES.has(body.candidate.status.status) || isAutoPublishRunning(body.candidate))) delay = ACTIVE_POLL_MS;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setFailure({ key, message: clientErrorMessage(err) });
        setSettledToken(reloadToken);
        delay = RETRY_POLL_MS;
      }
      if (delay !== null && !controller.signal.aborted) timer = setTimeout(load, delay);
    };
    void load();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [enabled, key, repositoryFullName, pullRequestNumber, reloadToken, localReload]);

  // 進行中の候補からPR番号指定へ読み替える間は、同じ候補の記録を出し続ける
  const sameCandidate =
    loaded !== null && pullRequestNumber !== null && loaded.key.startsWith(`${repositoryFullName}#`) && loaded.overview.candidate?.prNumber === pullRequestNumber;
  return {
    overview: loaded && (loaded.key === key || sameCandidate) ? loaded.overview : null,
    error: failure?.key === key ? failure.message : null,
    reload,
    settledToken,
  };
}
