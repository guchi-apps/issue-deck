"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { fetchWithTimeout, SLOW_FETCH_TIMEOUT_MS } from "@/lib/fetch-with-timeout";
import { readTriggeredAt } from "@/hooks/use-trigger-pending";
import type { AutoRefreshIntervalMs } from "@/lib/auto-refresh";
import { resolveDeployState } from "@/lib/branch-flow";
import { DEPLOY_TRIGGER_PENDING_MS, isTriggerPending } from "@/lib/trigger-pending-guard";
import type { BranchFlowDeployResponse, RepositoryDeployStatus } from "@/types/branch-flow";

type UseDeployStatusResult = {
  deployStatuses: RepositoryDeployStatus[];
  /** 最終取得時刻（ISO8601）。未取得はnull */
  fetchedAt: string | null;
  /** 直近の取得で状態を取れなかったリポジトリ（#5774） */
  failedRepositories: string[];
  /** 直近の取得そのものが失敗したか。前回の取得結果は`deployStatuses`に残る */
  hasFailed: boolean;
  /**
   * いま自動更新が回っているか（#1797）。**この取得だけは「デプロイが動いている間」しか
   * 回らない**ので、他の一覧と違って画面を開いている間ずっと真にはならない。
   *
   * ブランチ画面は既定が「自動更新しない」なので、これを出さないと、デプロイの表示が
   * 勝手に進んでいるのに画面には「手動更新のみ」としか書かれていない状態になる。
   */
  autoRefresh: boolean;
  /** 自動更新の間隔（#1797）。回っていない間も、回るときの間隔として返す */
  pollIntervalMs: AutoRefreshIntervalMs;
  refresh: () => void;
};

/** デプロイが動いている間の再取得間隔（ミリ秒） */
const ACTIVE_POLL_INTERVAL_MS = 30_000;

/** まだ本番へ出ていない（＝追いかける意味がある）リポジトリがあるか */
function hasPendingDeploy(
  statuses: RepositoryDeployStatus[],
  releaseMergedAtByRepository: Map<string, string>,
): boolean {
  const now = Date.now();
  return statuses.some((status) => {
    const state = resolveDeployState({
      deployRun: status.deployRun,
      releaseMergedAt: releaseMergedAtByRepository.get(status.repositoryFullName) ?? null,
      now,
    });
    return state !== null && state.kind !== "success";
  });
}

/**
 * 画面から本番デプロイを起こしたのに、その実行がまだ取得できていないリポジトリがあるか（#2020）。
 *
 * **押した直後は「まだ本番へ出ていない」材料が応答の側に何も無い。** 直近のリリースはとっくに
 * デプロイ成功で、新しい実行はまだGitHubに現れていないため、`hasPendingDeploy`だけを見ていると
 * 押した直後にポーリングが止まり、実行が現れても画面が「デプロイ成功」のまま動かない。
 * 押した記録（端末のlocalStorage）を見て、実行が現れるまでのあいだだけ取り直しを続ける。
 */
function hasUnseenDeployTrigger(statuses: RepositoryDeployStatus[], now: number): boolean {
  return statuses.some((status) => {
    const triggeredAt = readTriggeredAt("deploy", status.repositoryFullName);
    if (!isTriggerPending(triggeredAt, now, DEPLOY_TRIGGER_PENDING_MS)) return false;
    const runAt = status.deployRun ? new Date(status.deployRun.createdAt).getTime() : 0;
    return runAt < new Date(triggeredAt as string).getTime();
  });
}

/**
 * リポジトリ横断の本番デプロイ状況を取得する（#1579）。
 *
 * 「ブランチとPRの流れ」画面はもともと自動更新を持たない（開いたときと「更新」ボタンのときだけ）。
 * **例外として、デプロイが動いている間だけこの取得を30秒ごとに回す。** マージ直後の
 * 「本番へデプロイ中」が押さないと「デプロイ成功」へ変わらないのでは、この画面を見て
 * 「マージが完了してデプロイされたのか」を判断できないため（Issue #1579）。
 *
 * 回すのは**この取得だけ**で、ブランチ状況（`/api/branch-flow`）とPR一覧は従来どおり手動更新のまま。
 * こちらの消費はリポジトリあたりREST 1回で、しかもETagの条件付きGETを通すため、実行が進んで
 * いない間はGitHubのレート制限を消費しない。
 *
 * **本番へ出たと分かった時点でポーリングを止める。** 次のデプロイは新しいリリースのマージから
 * 始まり、そのきっかけ（この画面のマージボタン・「更新」）は必ず`refresh()`を通るため、
 * 止めたまま取り残されることはない。
 *
 * 取得に失敗しても前回の結果は残す。一度も取れていないリポジトリは、呼び出し側が
 * `failedRepositories`・`hasFailed`で「取得できず」を出し、「本番反映」と言い切らない（#5774）。
 */
export function useDeployStatus(
  enabled: boolean,
  /** リポジトリごとの直近のリリースのマージ時刻（`latestReleaseMergedAtByRepository`） */
  releaseMergedAtByRepository: Map<string, string>,
): UseDeployStatusResult {
  const [deployStatuses, setDeployStatuses] = useState<RepositoryDeployStatus[]>([]);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [failedRepositories, setFailedRepositories] = useState<string[]>([]);
  const [hasFailed, setHasFailed] = useState(false);
  // 次の周回を予約したかどうか（#1797）。画面に「デプロイ中は30秒間隔で確認」と出すために持つ
  const [autoRefresh, setAutoRefresh] = useState(false);
  // refreshで再取得させるためのキー。増やすと下のeffectが再実行される。
  const [reloadKey, setReloadKey] = useState(0);
  // ポーリングを続けるかの判定にだけ使う。PR一覧が更新されるたびにポーリングを
  // 貼り直さないよう、依存配列ではなくrefで受け渡す。
  const releaseMergedAtRef = useRef(releaseMergedAtByRepository);

  useEffect(() => {
    releaseMergedAtRef.current = releaseMergedAtByRepository;
  }, [releaseMergedAtByRepository]);

  const refresh = useCallback(() => setReloadKey((prev) => prev + 1), []);

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    /** 取得中かどうか。タブ復帰時の即時取得が二重に走るのを防ぐ */
    let inFlight = false;
    /** 直近の取得結果。次のポーリングを行うかの判断に使う */
    let lastStatuses: RepositoryDeployStatus[] = [];
    const controller = new AbortController();

    async function load() {
      inFlight = true;
      try {
        const res = await fetchWithTimeout("/api/branch-flow/deploy", {
          signal: controller.signal,
          timeoutMs: SLOW_FETCH_TIMEOUT_MS,
        });
        if (!res.ok) {
          if (!cancelled) setHasFailed(true);
          return;
        }
        const data: BranchFlowDeployResponse = await res.json();
        if (cancelled) return;
        lastStatuses = data.repositories;
        setDeployStatuses(data.repositories);
        setFetchedAt(data.fetchedAt);
        setFailedRepositories(data.failedRepositories ?? []);
        setHasFailed(false);
      } catch {
        // 前回の取得結果を保ったままにする（失敗を理由に表示を消さない）
        if (!cancelled) setHasFailed(true);
      } finally {
        inFlight = false;
      }
    }

    function shouldKeepPolling(): boolean {
      const now = Date.now();
      return (
        hasPendingDeploy(lastStatuses, releaseMergedAtRef.current) ||
        hasUnseenDeployTrigger(lastStatuses, now)
      );
    }

    function schedule() {
      const keepPolling = !cancelled && shouldKeepPolling();
      setAutoRefresh(keepPolling);
      if (!keepPolling) return;
      timerId = setTimeout(() => void poll(), ACTIVE_POLL_INTERVAL_MS);
    }

    async function poll() {
      // バックグラウンドタブでは取得せず次の周期だけ進める（復帰時にvisibilitychangeで即時取得する）
      if (!document.hidden) await load();
      schedule();
    }

    function handleVisibilityChange() {
      if (document.hidden || inFlight) return;
      if (!shouldKeepPolling()) return;
      clearTimeout(timerId);
      void poll();
    }

    void load().then(schedule);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      clearTimeout(timerId);
      controller.abort();
      setAutoRefresh(false);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [enabled, reloadKey]);

  return {
    deployStatuses,
    fetchedAt,
    failedRepositories,
    hasFailed,
    autoRefresh,
    pollIntervalMs: ACTIVE_POLL_INTERVAL_MS,
    refresh,
  };
}
