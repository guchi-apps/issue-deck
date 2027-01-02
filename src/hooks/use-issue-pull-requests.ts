"use client";

import { useCallback, useEffect, useState } from "react";

import { fetchWithTimeout, isAbortError } from "@/lib/fetch-with-timeout";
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
   *
   * コメントや対応PRの番号を解決している途中（`linksPending`）で、番号がまだ1件も無いときも
   * trueにする（#6701）。
   */
  isLoadingDetails: boolean;
  /**
   * 直近の取得が失敗したか（#6701）。以前の画面で見た状態では埋めないので、画面は取得できなかった
   * ことを表示する。次の取得が成功すればfalseへ戻る
   */
  loadFailed: boolean;
  /** マージ直後など、GitHub側の状態が変わったときに取り直す */
  refresh: () => void;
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
  const [fresh, setFresh] = useState<IssuePullRequest[] | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  // 初回の取得が終わった対象を覚えておく。取得中かどうかは「いま見ている対象と一致するか」で決める
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const [owner, repo] = repositoryFullName ? repositoryFullName.split("/") : [null, null];
  const issueKey = owner && repo && issueNumber ? `${owner}/${repo}#${issueNumber}` : null;

  // Issueを切り替えたら取得結果を捨てる。PCの詳細はマウントされたままなので、残すと
  // 開き直したときに前回の状態が今の値として出る（#6701）
  const [viewKey, setViewKey] = useState(issueKey);
  if (viewKey !== issueKey) {
    setViewKey(issueKey);
    setFresh(null);
    setLoadedKey(null);
    setLoadFailed(false);
  }
  // 配列は毎レンダー新しい参照になるため、依存配列にはクエリ文字列そのものを使う
  const numbersKey = links.map((link) => link.number).join(",");
  // 取得の対象を一意に表すキー。Issueを切り替えたら別物として扱う
  const loadKey =
    owner && repo && issueNumber && numbersKey !== ""
      ? `${owner}/${repo}#${issueNumber}:${numbersKey}`
      : null;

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
      if (next !== null) intervalId = setInterval(() => void load(true), next);
    }

    async function load(fromPolling: boolean) {
      // 裏に回っているタブのために取り続けない。初回だけは表示に必要なので取りに行く
      if (fromPolling && document.hidden) return;
      try {
        const res = await fetchWithTimeout(
          `/api/issues/pull-requests?owner=${owner}&repo=${repo}&numbers=${numbersKey}`,
          { signal: controller.signal },
        );
        if (!res.ok) {
          if (!cancelled) setLoadFailed(true);
          return;
        }
        const data: IssuePullRequestListResponse = await res.json();
        if (cancelled) return;
        const selected = selectIssuePullRequests(data.pullRequests, targetIssueNumber);
        setFresh(selected);
        setLoadFailed(false);
        // 取り直しを続けるか・どの間隔でかを、取得結果から毎回決め直す（#2915）。
        // 「止めるだけ」だと、`pollWhileCiRunning`が偽のIssueでコンフリクトを見つけても
        // 取り直しが始まらない
        applyPolling(issuePullRequestPollIntervalMs(selected));
      } catch (err) {
        if (isAbortError(err)) return;
        if (!cancelled) setLoadFailed(true);
      } finally {
        // 失敗しても「取得は終わった」として記録する（#2352）。取得中のまま据え置くと、
        // 取れなかっただけのPRでマージボタンが永久に押せなくなる
        if (!cancelled) setLoadedKey(loadKey);
      }
    }

    load(false).catch(console.error);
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

  return {
    pullRequests: numbersKey === "" ? EMPTY : (fresh ?? EMPTY),
    isLoadingDetails: loadKey === null ? linksPending : loadedKey !== loadKey,
    loadFailed: loadKey !== null && loadFailed,
    refresh,
  };
}
