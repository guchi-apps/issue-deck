"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useAutoRefresh } from "@/hooks/use-auto-refresh";
import { fetchWithTimeout, SLOW_FETCH_TIMEOUT_MS } from "@/lib/fetch-with-timeout";
import { shorterAutoRefreshInterval, type AutoRefreshIntervalMs } from "@/lib/auto-refresh";
import { isRepositoryStream, readRepositoryStream } from "@/lib/repository-stream";
import type {
  PullRequestListResponse,
  PullRequestListScope,
  PullRequestListStreamChunk,
  PullRequestListStreamDone,
  PullRequestSummary,
} from "@/types/pull-request";

import { clientErrorMessage } from "@/lib/client-error-message";
/**
 * `all`の取得の途中で、先に届いたリポジトリのぶん（#6700）。
 *
 * **`pullRequests`・`fetchedAt`・`loadedScope`には混ぜない。** 件数・通知の後始末などは
 * 「一覧に無い＝存在しない」と読むため、途中の一覧を渡すと誤る。使うのは公開画面だけ。
 */
export type PullRequestListProgress = {
  loadedRepositories: ReadonlySet<string>;
  pullRequests: PullRequestSummary[];
  failedRepositories: string[];
};

type UsePullRequestsResult = {
  /** `all`がまだ一度も揃っていない間の途中経過。それ以外はnull */
  progress: PullRequestListProgress | null;
  pullRequests: PullRequestSummary[];
  /** 取得に失敗したリポジトリのfullName（部分的な欠落を画面に出すため） */
  failedRepositories: string[];
  /** 最終取得時刻（ISO8601）。未取得はnull */
  fetchedAt: string | null;
  /**
   * 手元にある取得結果の母集団（#1711）。未取得はnull。
   *
   * **`scope`に`all`を要求しても、実際にクローズ済みまで届くのは次の取得が終わってから。**
   * それまでは`open`のときの結果が残るため、要求した`scope`を見て「クローズ済みも揃っている」
   * と判断すると、まだ入っていないものを「無い」と読んでしまう（ブランチ画面がリリース済みの
   * バージョンを1件も出せなくなっていた）。
   */
  loadedScope: PullRequestListScope | null;
  isLoading: boolean;
  /**
   * 取得が飛んでいる間は自動更新でも真になる（#1767）。読み込み表示（更新ボタンの無効化・
   * 「読み込み中...」）は`isLoading`のまま据え置き、**更新アイコンの回転だけ**をこちらで
   * 出すため。自動更新でも回るようにしないと、画面は勝手に変わるのに何も起きていないように
   * 見える。
   */
  isRefreshing: boolean;
  error: string | null;
  refresh: () => void;
  /**
   * 自動更新と同じ扱いでの取り直し（#1909）。読み込み表示を出さず、失敗も画面に出さない。
   *
   * **まとめての取り直し（`NotificationProvider`の`refresh`）はこちらを使う。** `refresh`は取得effectを
   * 張り直すため`isLoading`が立ち、後ろに開いているPR一覧が30秒ごとに「読み込み中...」へ
   * 戻ってしまう。
   */
  refreshInBackground: () => void;
  /**
   * ユーザーの操作（一覧を下へ引っ張る）による取り直し（#1947）。
   *
   * `refreshInBackground`との違いは2つで、どちらも**更新ボタンを外した以上、
   * 引っ張った結果が嘘にならないため**に要る。
   *
   * - **取得が飛んでいる最中は、その取得の完了を待って返す。** 何もせず返すと、自動更新と
   *   重なったときに「更新中…」が最短表示時間ぶん回っただけで終わり、取り直していないのに
   *   取り直したように見える。
   * - **失敗を`error`に出す。** 自動更新の失敗は次の周期で回復するので黙るが、ユーザーが
   *   自分で引っ張った取得は、レート制限やトークン失効で落ちても画面に何も出ないと
   *   「引っ張っても何も起きない」としか見えない。
   */
  refreshFromPull: () => Promise<void>;
  /**
   * 自動更新が有効か（#1797）。呼び出し側が渡した`autoRefreshIntervalMs`をそのまま映す。
   * Issue一覧（`use-issue-polling.ts`）・ブランチ状況と返り値の形をそろえ、画面が
   * 「取得の状態」を1か所（このフック）から受け取れるようにするため。
   */
  autoRefresh: boolean;
  /** 自動更新の間隔（#1797）。`null`＝自動更新しない。画面に出す間隔もこの値を使う */
  pollIntervalMs: AutoRefreshIntervalMs;
};

/**
 * Pull Requestをリポジトリ横断で取得する。
 *
 * `scope`が`open`ならマージ待ちのPRだけ、`all`ならクローズ済み（マージ済み・却下）も直近ぶんだけ
 * 含める（#1312）。**再取得が走るのは母集団が広がったときだけ**で、「処理中」「完了」の
 * ビュー切り替えは同じ取得結果をクライアント側で絞るだけなのでGitHub APIを叩き直さない。
 *
 * **一度`all`まで広げた母集団は狭めない。** `open`は`all`の部分集合なので、PRペインを離れて
 * 要求が`open`へ戻るたびに取り直すと、ペインを出入りするだけでGitHub APIを消費してしまう（#1389）。
 *
 * **ダッシュボードを開いている間は常に有効。** 左メニューの件数表示（#1389）のため、PRペインを
 * 開いていなくてもマウント時に1回だけ取得する。
 *
 * **自動更新は`autoRefreshIntervalMs`が渡されている間だけ**（#1531・#1767・#1947。呼び出し側で
 * PR画面の表示中（ビューによらず10秒）と、ブランチ画面でユーザーが間隔を選んだ場合に
 * 限っている）。1回の取得で「リポジトリ数（＋CI状態をinstallationごとに数回。#1962）」ぶん
 * GitHub APIを呼ぶため
 * （[/api/pull-requests](../app/api/pull-requests/route.ts)）、常時ポーリングするとインストール
 * 当たりの上限（5,000回/時）を超える。10秒間隔で回せるのは、取得側がETagの条件付きGETを
 * 通していて変化が無い間は304＝レート制限を消費しないため
 * （[lib/github/conditional-request.ts](../lib/github/conditional-request.ts)）。
 *
 * **`conflictAutoRefreshIntervalMs`は、コンフリクトしているPRがある間だけ足される要求**
 * （#2915）。「コンフリクトあり」はこの一覧の`mergeable`だけを見て描いており（Issue一覧の
 * 行の添え字・確認待ちのマージ待ちカード・Issueから重ねて開くPR詳細も同じ材料）、
 * 取り直さないと解消された後も残る。**条件を2つに割っている**のは、画面を開いているか
 * （呼び出し側にしか分からない）とコンフリクトが残っているか（取得結果にしか無い）を
 * 1か所で決められないため。どちらかが欠ければ従来どおり回さない。
 */
export function usePullRequests(
  scope: PullRequestListScope,
  autoRefreshIntervalMs: AutoRefreshIntervalMs = null,
  conflictAutoRefreshIntervalMs: AutoRefreshIntervalMs = null,
): UsePullRequestsResult {
  const [pullRequests, setPullRequests] = useState<PullRequestSummary[]>([]);
  const [failedRepositories, setFailedRepositories] = useState<string[]>([]);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [loadedScope, setLoadedScope] = useState<PullRequestListScope | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 先に届いたリポジトリのぶん（#6700）。キーはリポジトリのfullName
  const [received, setReceived] = useState<ReadonlyMap<string, PullRequestListStreamChunk>>(
    () => new Map(),
  );
  // `all`が一度でも揃ったか。揃う前だけ、取れたリポジトリから順に出す
  const completedAllRef = useRef(false);
  // refreshで再取得させるためのキー。増やすと下のeffectが再実行される。
  const [reloadKey, setReloadKey] = useState(0);
  // 実際に取得する母集団。要求が狭まっても`all`のまま据え置く（#1389）。effectで追従させると
  // 狭い方の取得が1回走ってから広げ直すことになるため、レンダー中に調整する
  // （Reactの「propsの変化に合わせてstateを調整する」パターン）。
  const [fetchScope, setFetchScope] = useState<PullRequestListScope>(scope);
  if (scope === "all" && fetchScope === "open") setFetchScope("all");

  // 自動更新から呼ぶ取得処理。取得effectの中で作った関数をここへ預け、ポーリングのeffectが
  // 取得effectを再実行させずに（＝`isLoading`を立て直さずに）呼べるようにする。
  const backgroundLoadRef = useRef<(() => Promise<void>) | null>(null);
  // ユーザーの操作（引っ張って更新）から呼ぶ取得処理。失敗を`error`へ出す点だけが違う（#1947）
  const pullLoadRef = useRef<(() => Promise<void>) | null>(null);
  /**
   * 飛んでいる取得。**真偽値ではなくPromiseで持つ**（#1947）。
   *
   * 遅い応答が重なるとGitHub APIを無駄に消費するので次を投げないのは従来どおりだが、
   * 引っ張って更新は「いま飛んでいる取得の完了」を待てないと空振りになる。
   */
  const inFlightRef = useRef<Promise<void> | null>(null);

  const refresh = useCallback(() => setReloadKey((prev) => prev + 1), []);
  const refreshInBackground = useCallback(() => void backgroundLoadRef.current?.(), []);
  const refreshFromPull = useCallback(
    () => pullLoadRef.current?.() ?? Promise.resolve(),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    /**
     * 取得のきっかけ（#1531・#1947）。読み込み表示（`isLoading`＝「読み込み中...」）を出すのは
     * 画面を開いた・母集団が変わったときだけで、10秒ごとに点滅させない。失敗を`error`へ出すのは
     * 「ユーザーがそれを待っている」ときだけで、自動更新の瞬断は次の周期で回復するため黙る。
     *
     * | kind | isLoading | 失敗を画面に出す |
     * | --- | --- | --- |
     * | `initial` | 出す | 出す |
     * | `background`（自動更新・まとめての取り直し） | 出さない | 出さない |
     * | `pull`（引っ張って更新） | 出さない | 出す |
     */
    async function runLoad(kind: "initial" | "background" | "pull") {
      // 更新アイコンの回転は自動更新でも出す（#1767）
      setIsRefreshing(true);
      if (kind === "initial") {
        setIsLoading(true);
        setError(null);
      }
      try {
        const streamed = fetchScope === "all" && !completedAllRef.current;
        const url = `/api/pull-requests?scope=${fetchScope}${streamed ? "&stream=1" : ""}`;
        const res = await fetchWithTimeout(url, {
          signal: controller.signal,
          // 応答が返らないまま決着しないと、飛んでいる取得の記録が残り続けて以後の自動更新が
          // 全部見送られる（#3387）。打ち切って失敗にし、次の周期で取り直させる
          timeoutMs: SLOW_FETCH_TIMEOUT_MS,
        });
        if (!res.ok) {
          const data: { error?: string; message?: string } = await res.json().catch(() => ({}));
          throw new Error(
            data.error === "github_api_error" && data.message
              ? data.message
              : `リクエストに失敗しました (${res.status})`,
          );
        }
        const data: PullRequestListResponse = isRepositoryStream(res)
          ? await readStreamed(res)
          : await res.json();
        if (cancelled) return;
        if (fetchScope === "all") {
          completedAllRef.current = true;
          setReceived(new Map());
        }
        setPullRequests(data.pullRequests);
        setFailedRepositories(data.failedRepositories);
        setFetchedAt(data.fetchedAt);
        // 実際に取れた母集団を残す。要求した`scope`ではなく「手元にある結果が何か」を返す（#1711）
        setLoadedScope(fetchScope);
        setError(null);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (cancelled || kind === "background") return;
        setError(clientErrorMessage(err));
      } finally {
        if (!cancelled) {
          setIsRefreshing(false);
          if (kind === "initial") setIsLoading(false);
        }
      }
    }

    /** 届いたリポジトリから途中経過へ足し、全部揃ったら一括取得と同じ形にして返す */
    async function readStreamed(res: Response): Promise<PullRequestListResponse> {
      const chunks = new Map<number, PullRequestSummary[]>();
      const done = await readRepositoryStream<PullRequestListStreamChunk, PullRequestListStreamDone>(
        res,
        (chunk) => {
          if (cancelled) return;
          chunks.set(chunk.index, chunk.pullRequests);
          setReceived((prev) => new Map(prev).set(chunk.repositoryFullName, chunk));
        },
      );
      return {
        pullRequests: [...chunks].sort(([a], [b]) => a - b).flatMap(([, list]) => list),
        fetchedAt: done.fetchedAt,
        failedRepositories: done.failedRepositories,
      };
    }

    /**
     * 取得の入口。**飛んでいる取得があれば、それの完了を待って返す**（#1947）。
     * 投げ直さないのは従来どおり（重なるとGitHub APIを無駄に消費する）だが、
     * 待てるようにしないと引っ張って更新が空振りになる。
     */
    function load(kind: "initial" | "background" | "pull"): Promise<void> {
      const inFlight = inFlightRef.current;
      if (inFlight) return inFlight;
      const started = runLoad(kind).finally(() => {
        inFlightRef.current = null;
      });
      inFlightRef.current = started;
      return started;
    }

    backgroundLoadRef.current = () => load("background");
    pullLoadRef.current = () => load("pull");
    void load("initial");

    return () => {
      cancelled = true;
      controller.abort();
      backgroundLoadRef.current = null;
      pullLoadRef.current = null;
      // **effectを張り直すときは飛んでいる取得の記録も捨てる。** 残すと、`refresh`で
      // 母集団を取り直したいのに、中断済みの取得を待って何も取らずに返ってしまう。
      inFlightRef.current = null;
    };
  }, [fetchScope, reloadKey]);

  // コンフリクトしているPRが手元にあるか（#2915）。openなPRだけを見る——マージ済み・
  // クローズ済みのPRにはコンフリクトの表示を出さないため、取り直す理由にもならない
  const hasConflictingPullRequest = pullRequests.some(
    (pullRequest) =>
      pullRequest.state === "open" && !pullRequest.merged && pullRequest.mergeable === false,
  );
  // 呼び出し側の要求と、コンフリクトが残っている間だけの要求の短い方を採る（#1767と同じ形）
  const effectiveAutoRefreshIntervalMs = shorterAutoRefreshInterval(
    autoRefreshIntervalMs,
    hasConflictingPullRequest ? conflictAutoRefreshIntervalMs : null,
  );

  // 裏に回っているタブでは取りに行かない・有効になった直後に1回取る、といった扱いは
  // ブランチ状況（`use-branch-flow.ts`）と共通なので`useAutoRefresh`が持つ（#1767）。
  useAutoRefresh(effectiveAutoRefreshIntervalMs, backgroundLoadRef);

  const progress = useMemo<PullRequestListProgress | null>(() => {
    if (received.size === 0) return null;
    const chunks = [...received.values()];
    return {
      loadedRepositories: new Set(received.keys()),
      pullRequests: chunks.flatMap((chunk) => chunk.pullRequests),
      failedRepositories: chunks.filter((chunk) => chunk.failed).map((chunk) => chunk.repositoryFullName),
    };
  }, [received]);

  return {
    progress,
    pullRequests,
    failedRepositories,
    fetchedAt,
    loadedScope,
    isLoading,
    isRefreshing,
    error,
    refresh,
    refreshInBackground,
    refreshFromPull,
    // 画面に出すのは実際に回している間隔（#2915）。要求した値をそのまま返すと、
    // コンフリクトのために回っている間もヘッダーが「手動更新のみ」と言ってしまう
    autoRefresh: effectiveAutoRefreshIntervalMs !== null,
    pollIntervalMs: effectiveAutoRefreshIntervalMs,
  };
}
