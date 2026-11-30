"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { fetchWithTimeout, SLOW_FETCH_TIMEOUT_MS } from "@/lib/fetch-with-timeout";
import type { CiState } from "@/lib/github/release-api";
import type {
  ReleaseButtonStatus,
  ReleaseMergeTarget,
} from "@/lib/github/release-button-status";
import type { ReleaseVerificationBadgeInfo } from "@/lib/release-candidate-status";

import { clientErrorMessage } from "@/lib/client-error-message";
export type { ReleaseMergeTarget };

export type ReleasePendingMerge = {
  mergeTarget: ReleaseMergeTarget;
  pullRequestNumber: number;
  pullRequestUrl: string;
  pullRequestTitle: string;
  /** マージ対象PRのCI状態。`failure`は「マージ待ち」ではなく修正が要ることを示す（#1059） */
  ciState: CiState;
  /**
   * 新方式の候補で人に求める操作の文言（#5076。工程の見出し。「公開承認待ち」「公開承認が失効」など）。
   * 「mainへマージ待ち」の代わりに出す。旧方式・古い応答では省略
   */
  actionLabel?: string | null;
};

/** `/api/repositories/release-pending-merges`が返すリポジトリ1件ぶんのリリース状況（#1117） */
export type RepositoryReleaseStatus = {
  repoFullName: string;
  status: ReleaseButtonStatus;
  /** `error`のとき、どちらの実行が失敗しているか */
  failedWorkflow: "deploy" | "release" | null;
  /** 人のマージ操作を待っているPR。待っていなければnull */
  pendingMerge: ReleasePendingMerge | null;
  /**
   * ブランチ画面ヘッダーの「手が要るもの」と同じ基準で、人が動く番か（#5423）。新方式の候補の
   * 承認・判断待ち、旧方式のマージ待ち、デプロイ失敗。古い応答では省略される
   */
  needsUser?: boolean;
  /**
   * リリース候補の統合検証・全体レビューの進行・問題（#4390）。あれば`pendingMerge`はnullで、
   * バッジはこちらの文言（「リリース検証中」「検証失敗」など）を出す。古い応答では省略される
   */
  verification?: ReleaseVerificationBadgeInfo | null;
};

/**
 * ヘッダーの常時表示アイコンでのバックグラウンド再取得間隔（#979）。`useReleaseStatus`のような
 * 常時ポーリングはリポジトリ数分のAPI消費が積み重なるため、短くしすぎない。
 */
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;

type Options = {
  /** 動いているリポジトリが1つも無いときの再取得間隔 */
  intervalMs?: number;
  /**
   * 動いているリポジトリ（＝APIが1件でも返した状態）があるときの再取得間隔。
   * 渡さない場合は`intervalMs`のまま短くしない。進捗を見に来ている画面だけが渡す（#1117）。
   */
  activeIntervalMs?: number;
};

/**
 * 全リポジトリ分のリリース状況（実行中・マージ待ち・失敗）を取得する。`idle`のリポジトリは
 * APIが返さないため、配列が空＝動いているものが無い、として扱える。
 * `enabled`の間は表示直後に1回取得し、以後は上記の間隔でバックグラウンド再取得する。
 * `refetch`はポップオーバーを開いたときなどの即時再取得に使う。
 */
export function useRepositoryReleaseStatuses(enabled: boolean, options: Options = {}) {
  const { intervalMs = DEFAULT_INTERVAL_MS, activeIntervalMs } = options;
  const [data, setData] = useState<RepositoryReleaseStatus[] | null>(null);
  const [failedRepositories, setFailedRepositories] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async (): Promise<RepositoryReleaseStatus[] | null> => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetchWithTimeout("/api/repositories/release-pending-merges", {
        timeoutMs: SLOW_FETCH_TIMEOUT_MS,
      });
      if (!res.ok) throw new Error(`取得に失敗しました (${res.status})`);
      const json = (await res.json()) as { releaseStatuses: RepositoryReleaseStatus[]; failedRepositories?: string[] };
      if (mountedRef.current) {
        setData(json.releaseStatuses);
        setFailedRepositories(json.failedRepositories ?? []);
      }
      return json.releaseStatuses;
    } catch (err) {
      if (mountedRef.current) setError(clientErrorMessage(err));
      return null;
    } finally {
      if (mountedRef.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    /** 直近の取得結果。次の再取得までの間隔の決定に使う */
    let lastStatuses: RepositoryReleaseStatus[] | null = null;

    function schedule() {
      if (cancelled) return;
      // 取得に失敗した場合は直前の状態を保ったまま間隔を決める（失敗を理由に間隔を変えない）。
      const active = activeIntervalMs != null && (lastStatuses?.length ?? 0) > 0;
      timerId = setTimeout(tick, active ? activeIntervalMs : intervalMs);
    }

    async function runOnce() {
      lastStatuses = (await load()) ?? lastStatuses;
      schedule();
    }

    function tick() {
      // バックグラウンドタブでは取得しない（復帰後の次の周期で取得される）
      if (document.hidden) {
        timerId = setTimeout(tick, intervalMs);
        return;
      }
      void runOnce();
    }

    void runOnce();

    return () => {
      cancelled = true;
      clearTimeout(timerId);
    };
  }, [enabled, intervalMs, activeIntervalMs, load]);

  return { data, failedRepositories, isLoading, error, refetch: load };
}
