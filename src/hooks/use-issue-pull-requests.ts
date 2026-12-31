"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { fetchWithTimeout } from "@/lib/fetch-with-timeout";
import type { PullRequestLink } from "@/lib/github/pull-request-link";
import {
  ISSUE_PULL_REQUEST_POLL_INTERVAL_MS,
  issuePullRequestPollIntervalMs,
  selectIssuePullRequests,
} from "@/lib/issue-pull-requests";
import type { IssuePullRequest, IssuePullRequestListResponse } from "@/types/pull-request";

const EMPTY: IssuePullRequest[] = [];

type UseIssuePullRequestsResult = {
  pullRequests: IssuePullRequest[];
  /**
   * いま表示している対応PRについて、**まだ一度も取得が終わっていない**か（#2352）。
   *
   * `pullRequests`が空なだけでは「取得前」と「取得したが詳細が取れなかった」を区別できず、
   * 画面はどちらも「詳細の無い行」として描くしかない。マージボタンは取得前だけ押せなく
   * したい（取得失敗でマージ不能にはしない。#1339）ので、その区別をここで持つ。
   *
   * 取得が**失敗しても**falseになる。ポーリングでの取り直し・`refresh`ではtrueに戻さない
   * （一度出した状態が消えて、押せていたボタンが押せなくなるのを避けるため）。
   */
  isLoadingDetails: boolean;
  /** マージ直後など、GitHub側の状態が変わったときに取り直す */
  refresh: () => void;
  /** 対応PRのリンク。`links`が空で解決の途中なら、保存した状態の番号を使う（#6669） */
  links: PullRequestLink[];
};

/**
 * Issueの対応PRのタイトル・状態・CI状態を取得する（#1339。旧`usePullRequestCiStatus`）。
 *
 * 取得は対応PRの番号が変わったときの1回だけで、そのあとポーリングするのは
 * `pollWhileCiRunning`（＝マージ待ち）の間に**まだ状態が動きうるPR**が残っているときに限る
 * （`isIssuePullRequestSettling`）。状態が確定したら自分でポーリングを止める。マージ待ちでない
 * Issueを開いているだけの間はGitHub APIを繰り返し消費しない。
 *
 * **止める条件はCI実行中だけではない**（#2145）。コンフリクトの自動解消はCIが通過したまま
 * 走るため、CIだけを見て止めると解消が終わってもバッジが「自動解消中」のまま固まる。
 *
 * **動きうるPRを見つけたら、`pollWhileCiRunning`が偽でも取り直しを始める**（#2915）。
 * この引数はIssueの進捗（`Develop PR`・`Release`）とマージ待ちから決まるため、進捗の報告が
 * 届かず`Implementation`に取り残されたIssueでは1回取って終わりになる。コンフリクトのように
 * 「待っていれば消えるが、消えたことは取り直さないと分からない」表示がそこで固まるので、
 * 取得結果そのものを見て判断できるようにする（止め方は従来どおり自分で止める）。
 *
 * **間隔は取得結果から決める**（`issuePullRequestPollIntervalMs`）。コンフリクトだけが
 * 理由のときは1分へ落とし、コンフリクトが残っているあいだ20秒で叩き続けないようにする。
 */
export function useIssuePullRequests(
  repositoryFullName: string | null,
  issueNumber: number | null,
  links: PullRequestLink[],
  pollWhileCiRunning: boolean,
  /** コメントや対応PRの番号を解決している途中か（#6669） */
  linksPending = false,
): UseIssuePullRequestsResult {
  // どのIssueの結果かを持ち、切り替えた直後に前のIssueのPRを出さない
  const [fresh, setFresh] = useState<{ key: string; pullRequests: IssuePullRequest[] } | null>(null);
  const [saved, setSaved] = useState<{ key: string; pullRequests: IssuePullRequest[] } | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  // 初回の取得が終わった対象を覚えておく。取得中かどうかは「いま見ている対象と一致するか」で決める
  const [loadedKey, setLoadedKey] = useState<string | null>(null);

  const [owner, repo] = repositoryFullName ? repositoryFullName.split("/") : [null, null];
  const issueKey = owner && repo && issueNumber ? `${owner}/${repo}#${issueNumber}` : null;
  // 配列は毎レンダー新しい参照になるため、依存配列にはクエリ文字列そのものを使う
  const numbersKey = links.map((link) => link.number).join(",");
  // 取得の対象を一意に表すキー。Issueを切り替えたら別物として扱う
  const loadKey =
    owner && repo && issueNumber && numbersKey !== ""
      ? `${owner}/${repo}#${issueNumber}:${numbersKey}`
      : null;

  // 最後に見た状態（#6669）。GitHubへは問い合わせず、取り直しが終わるまで代わりに出す
  useEffect(() => {
    if (!owner || !repo || !issueNumber) return;
    const key = `${owner}/${repo}#${issueNumber}`;
    const controller = new AbortController();
    fetch(`/api/issues/pull-requests?owner=${owner}&repo=${repo}&issue=${issueNumber}&cached=1`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const data: { pullRequests: IssuePullRequest[] | null } = await res.json();
        if (controller.signal.aborted || !data.pullRequests) return;
        setSaved({ key, pullRequests: selectIssuePullRequests(data.pullRequests, issueNumber) });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [owner, repo, issueNumber]);

  useEffect(() => {
    if (!owner || !repo || !issueNumber || numbersKey === "") return;

    // 効果の中で絞り込みに使うため、ガードで確定した値を取り出しておく
    const targetIssueNumber = issueNumber;
    let cancelled = false;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    const controller = new AbortController();

    // いま回している間隔（ms）。nullは回していない状態
    let intervalMs: number | null = null;

    /**
     * 取り直しの間隔を`next`に合わせる。同じ値なら何もしない——毎回張り直すと、
     * 取得のたびに次の発火が先延ばしされて事実上いつまでも回らない。
     */
    function applyPolling(next: number | null) {
      if (next === intervalMs) return;
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
      intervalMs = next;
      if (next !== null) intervalId = setInterval(() => load(true), next);
    }

    async function load(fromPolling: boolean) {
      // 裏に回っているタブのために取り続けない。初回だけは表示に必要なので取りに行く
      if (fromPolling && document.hidden) return;
      try {
        const res = await fetchWithTimeout(
          `/api/issues/pull-requests?owner=${owner}&repo=${repo}&numbers=${numbersKey}&issue=${targetIssueNumber}`,
          { signal: controller.signal },
        );
        if (!res.ok) return;
        const data: IssuePullRequestListResponse = await res.json();
        if (cancelled) return;
        const selected = selectIssuePullRequests(data.pullRequests, targetIssueNumber);
        setFresh({ key: `${owner}/${repo}#${targetIssueNumber}`, pullRequests: selected });
        // 取り直しを続けるか・どの間隔でかを、取得結果から毎回決め直す（#2915）。
        // 「止めるだけ」だと、`pollWhileCiRunning`が偽のIssueでコンフリクトを見つけても
        // 取り直しが始まらない
        applyPolling(issuePullRequestPollIntervalMs(selected));
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
      } finally {
        // 失敗しても「取得は終わった」として記録する（#2352）。取得中のまま据え置くと、
        // 取れなかっただけのPRでマージボタンが永久に押せなくなる
        if (!cancelled) setLoadedKey(loadKey);
      }
    }

    load(false);
    // マージ待ち・PR待ちのIssueでは、まだ何も取れていない時点から回し始める。CIが始まる前
    // （動きうるPRがまだ無い状態）を初回の取得だけで見切らないため
    if (pollWhileCiRunning) applyPolling(ISSUE_PULL_REQUEST_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      controller.abort();
      applyPolling(null);
    };
  }, [owner, repo, issueNumber, numbersKey, pollWhileCiRunning, reloadToken, loadKey]);

  const refresh = useCallback(() => setReloadToken((token) => token + 1), []);

  const savedPullRequests = saved && saved.key === issueKey ? saved.pullRequests : null;
  const savedLinks = useMemo(
    () => (savedPullRequests ?? EMPTY).map((pr) => ({ number: pr.number, url: pr.htmlUrl })),
    [savedPullRequests],
  );
  const useSaved = links.length === 0 && linksPending;
  const pullRequests =
    numbersKey === "" && !useSaved
      ? EMPTY
      : fresh && fresh.key === issueKey
        ? fresh.pullRequests
        : (savedPullRequests ?? EMPTY);

  return {
    pullRequests,
    links: useSaved ? savedLinks : links,
    isLoadingDetails: useSaved || (loadKey !== null && loadedKey !== loadKey),
    refresh,
  };
}
