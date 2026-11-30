"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { usePersistedState } from "@/hooks/use-persisted-state";
import { useReleaseUncheckedCount } from "@/hooks/use-release-unchecked-count";
import { useRepositoryReleaseStatuses } from "@/hooks/use-repository-release-statuses";
import {
  buildNotifications,
  countBadgeNotifications,
  describeNotificationCount,
  groupNotifications,
  hasErrorNotification,
  type NotificationGroup,
  type NotificationItem,
} from "@/lib/notifications";
import {
  addDismissal,
  parseDismissals,
  pruneDismissals,
  removeDismissal,
  splitDismissedNotifications,
  type NotificationDismissal,
} from "@/lib/notification-dismissals";
import {
  countReleaseActivity,
  selectVisibleReleaseStatuses,
  type ReleaseActivityCounts,
} from "@/lib/release-activity";
import { countReleaseNeedsUser, type ReleaseNeedsUserCounts } from "@/lib/release-needs-user";
import {
  countReleaseMergePending,
  type ReleaseMergePendingCounts,
} from "@/lib/release-merge-pending";
import type { SnoozeMap } from "@/lib/snooze";
import type { Issue } from "@/types/issue";
import type { PullRequestSummary } from "@/types/pull-request";
import type { ConnectedRepository } from "@/types/repository";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";

/**
 * ベルを開いている間の再取得間隔（#1909）。
 *
 * **開いている間だけ**で、閉じれば止まる。閉じている間のバックグラウンド再取得は従来どおり
 * 5分間隔（`use-repository-release-statuses.ts`）で、こちらは「開いて見ている人が、放って
 * おいても変化に気づける」ための間隔。実行キュー（5秒／20秒。叩き先はDBのみ）より長いのは、
 * 1巡でリリース状況（リポジトリ横断）とPull Request一覧を取り直すため。
 */
const POLL_INTERVAL_MS = 30_000;

/**
 * 取得中の表示（アイコンの回転）を保つ下限（#1773と同じ理由）。素直に「取得している間だけ」に
 * すると、速く返ったときに回転が1周もせず点滅にしか見えない。
 */
const MIN_FETCHING_MS = 500;

/**
 * ×で伏せた通知の保存先（#4857）。**ブラウザごと**で、PCとスマホでは別々に伏せる。
 * 端末をまたいで揃えるにはDBへ置く必要があり、そこまでの重さは要らないと判断した
 */
const DISMISSALS_STORAGE_KEY = "issue-deck:notification-dismissals";

type NotificationState = {
  /** 表示する通知。×で伏せたもの（`dismissedItems`）は含まない */
  items: NotificationItem[];
  /** ×で伏せている通知（#4857）。状態が変わったものは自動で`items`へ戻る */
  dismissedItems: NotificationItem[];
  /** 通知を伏せる（#4857）。一覧からもバッジの件数からも外れる */
  dismiss: (item: NotificationItem) => void;
  /** 伏せた通知を戻す（「元に戻す」「戻す」） */
  restore: (id: string) => void;
  groups: { group: NotificationGroup; items: NotificationItem[] }[];
  /**
   * ベルに重ねる件数バッジの数字（#1936）。**手作業待ちを含まない**ので`items.length`とは
   * 一致しないことがある。理由は`lib/notifications.ts`の`BADGE_EXCLUDED_GROUPS`を参照。
   */
  badgeCount: number;
  /**
   * 開いたときの見出しに出す件数の文言（#1936）。バッジに数えていない手作業待ちがあるときは
   * `4件・手作業待ち1件`のように内訳が付き、バッジとの差がその場で読める。
   */
  countLabel: string;
  /** 1件でも失敗が混ざっているか（バッジを赤にする条件） */
  hasError: boolean;
  /**
   * developへ・mainへの反映待ちの本数（#2055）。スマホのフッターの「ブランチ」タブが
   * 合計をバッジに出す。**まだ取れていない間はnull**（0件と区別する）。
   *
   * ベルの`badgeCount`とは母集団が違う——あちらは確認待ち・PR・リリースを合わせた
   * 「対応が必要なもの」全体で、こちらはリリース系のマージ待ちだけ。
   */
  releaseMergePending: ReleaseMergePendingCounts | null;
  /**
   * リリース・デプロイが片付いていないリポジトリ数と、その内訳（#2167）。
   * PCの左メニューとスマホのホームの「ブランチ」行が件数とオレンジの丸に使う。
   * **まだ取れていない間はnull**（0件と区別する）。
   *
   * `releaseMergePending`とは数える単位が違う——あちらは人が押す番になったPRの**本数**で、
   * こちらは片付いていない**リポジトリ数**（マージ待ちに限らず、実行中・失敗も含む）。
   * **左メニューで非表示にしたリポジトリは除く**（押して開くブランチ画面と母集団を揃える）。
   */
  releaseActivity: ReleaseActivityCounts | null;
  /**
   * 人が動く番のリポジトリ数（#5423）。ブランチ画面ヘッダーの「手が要るもの」と同じ基準で、
   * PCの左メニューとスマホのフッターの「ブランチ」のバッジに使う。**未取得はnull**。
   * 左メニューで非表示にしたリポジトリは除く。
   */
  releaseNeedsUser: ReleaseNeedsUserCounts | null;
  /** リリース状況の初回取得の状態（#5774）。`ready`以外の間は件数が無くても「動きなし」ではない */
  releaseStatusState: "loading" | "failed" | "ready";
  /**
   * 「確認を追う対象」に選んだリポジトリの、未確認のリリース件数（#2951・#2930）。
   * 左メニュー「リリース履歴」行とスマホのフッター「リリース」タブのバッジに使う。
   * **まだ取れていない間はnull**（0件と区別する）。
   */
  releaseUncheckedCount: number | null;
  /**
   * ベルの材料（リリース状況・Issue一覧・Pull Request一覧）をまとめて取り直す（#1909）。
   * 開いている間の自動更新と、右上の更新ボタンの両方がこれを呼ぶ。
   */
  refresh: () => void;
  /** 取得が飛んでいる間。自動更新でも真になる（更新アイコンを回すため） */
  isFetching: boolean;
  /** 最後に取得できた時刻（epoch ms）。まだ一度も取れていなければnull */
  fetchedAt: number | null;
  /** 開いている間の自動更新の間隔。文言（「30秒ごと」）と古さの判定にも使う */
  pollIntervalMs: number;
  /**
   * 通知の材料そのもの。スマホのベルが遷移に使う`useMobileScreen`が要求するため配る
   * （現在地の解決に一覧が要る）。表示には使わない。
   */
  issues: Issue[];
  repositories: ConnectedRepository[];
};

const EMPTY_STATE: NotificationState = {
  items: [],
  dismissedItems: [],
  dismiss: () => {},
  restore: () => {},
  groups: [],
  badgeCount: 0,
  countLabel: "0件",
  hasError: false,
  releaseMergePending: null,
  releaseActivity: null,
  releaseNeedsUser: null,
  releaseStatusState: "ready",
  releaseUncheckedCount: null,
  refresh: () => {},
  isFetching: false,
  fetchedAt: null,
  pollIntervalMs: POLL_INTERVAL_MS,
  issues: [],
  repositories: [],
};

const NotificationStateContext = createContext<NotificationState>(EMPTY_STATE);

/**
 * 通知ベル（#1614）が読む材料を1か所で用意して配る（#1772）。
 *
 * **ベルを置く場所がPCのトップバー1か所ではなくなったため、フックの呼び出しをここへ引き上げた。**
 * スマホのヘッダーは画面ごとに別物で、そこへ置くベルが自分で
 * `useRepositoryReleaseStatuses`を呼ぶと、`/api/repositories/release-pending-merges`の
 * ポーリングが2本走る——PCのトップバーは`hidden md:flex`でCSSで隠れているだけで、スマホでも
 * mountされたままだからで、どちらのレイアウトを見ているかはJS側からは判別できない
 * （`use-reference-navigation.ts`と同じ事情）。
 *
 * **取り直しもここが持つ**（#1909）。ベルの中身は3つの取得口（リリース状況・Issue一覧・
 * Pull Request一覧）から組み立てているので、「対応が必要なものを取り直す」を1つの操作として
 * 出すには、3つをまとめて呼べる場所が要る。開いている間の自動更新も右上の更新ボタンも
 * これを呼ぶ。
 *
 * **開いていない間は何も増やさない。** 自動更新を回すのはベルの中身の側
 * （`notification-refresh-button.tsx`）で、ポップオーバー・シートは閉じている間そもそも
 * 描かれない。
 *
 * **Providerの外では0件を返す。** ベルを置いたスマホの各画面は画面単体でテストしており、
 * Providerを必須にすると、ベルを足した画面のテストがすべてProviderのラップを要求される。
 */
export function NotificationProvider({
  repositories,
  issues,
  pullRequests,
  checkUserRunningIssueIds,
  sessions = [],
  snoozes,
  now = null,
  onRefreshIssues,
  onRefreshPullRequests,
  isRefreshingPullRequests = false,
  releaseHistoryUncheckedCountOverride = null,
  children,
}: {
  repositories: ConnectedRepository[];
  issues: Issue[];
  /** リポジトリ横断のPR。TopBarの絞り込みは適用しない（#1750） */
  pullRequests: PullRequestSummary[];
  /**
   * 確認待ちのうち、まだエージェントが動いていて押せる操作が無いIssueのid（#2174）。
   * 左メニューの件数と同じ集合を受け取り、その行をベルの確認待ちから外す（#3787）。
   */
  checkUserRunningIssueIds?: ReadonlySet<string>;
  /** 応答終了したCodexセッションをアクション通知へ載せるための状態 */
  sessions?: readonly DispatchSessionView[];
  /** ユーザーが「いまは実施しない」として伏せた項目（#2398）。渡すとベルからも外れる */
  snoozes?: SnoozeMap;
  /** 保留の期限判定に使う現在時刻(epoch ms)。未取得(null)なら実時刻を使う */
  now?: number | null;
  /**
   * Issue一覧の取り直し（#1909）。取得できたかを返す——失敗を成功として数えると、
   * 取れていないのに「たった今更新」と出てしまう。渡さない場合はIssueを取り直さない
   * （10秒ごとのポーリングに任せる）。
   */
  onRefreshIssues?: () => Promise<boolean>;
  /**
   * Pull Request一覧の取り直し（#1909）。**これだけは投げっぱなし**で、取得の完了は
   * `isRefreshingPullRequests`で見る（`usePullRequests`が待てる形を返していないため）。
   *
   * 渡すのは自動更新と同じ扱いの`refreshInBackground`。`refresh`だと後ろに開いているPR一覧が
   * 30秒ごとに「読み込み中...」へ戻る。
   */
  onRefreshPullRequests?: () => void;
  isRefreshingPullRequests?: boolean;
  /**
   * 「リリース履歴」画面（#2726）を開いているあいだ、そこが取得済みの未確認件数（#2951）。
   * **渡された間はこちらを優先し、Providerの常時ポーリング（`useReleaseUncheckedCount`）より
   * 正確・即時な値を使う**——画面で「確認済みにする」を押した直後、Providerのポーリングは
   * 最大5分先まで走らないため、渡さないと左メニュー・フッタータブのバッジが古いまま残る
   * （計画レビューの指摘）。画面を開いていない・まだ取得できていない間は`null`。
   */
  releaseHistoryUncheckedCountOverride?: number | null;
  children: ReactNode;
}) {
  // 連携しているリポジトリが1件でもあれば取りに行く（スマホのリポジトリ一覧と同じ条件）。
  // **`hasClaudeWorkflow`では絞らない**（#1727）。あれは`claude-issue-dispatch.yml`の有無で
  // 「リリースworkflow導入済み」を代用していたもので、無人実行を入れずにリリースフローだけを
  // 載せたリポジトリ（`subpc`・`vps`）が通知から丸ごと抜け落ちる。実際にどのリポジトリを
  // 対象にするかはAPI側が`release-develop-to-main.yml`の実在で決める。
  const hasConnectedRepository = repositories.length > 0;
  const {
    data: releaseStatuses,
    error: releaseStatusError,
    refetch,
  } = useRepositoryReleaseStatuses(hasConnectedRepository);
  const releaseStatusState =
    !hasConnectedRepository || releaseStatuses !== null ? "ready" : releaseStatusError ? "failed" : "loading";
  // 「確認を追う対象」に選んだリポジトリは`ConnectedRepository.releaseCheckSince`として
  // クライアントがすでに持っているため、対象0件ならAPIへ一切問い合わせない（#2951の計画
  // レビュー指摘。対象があるリポジトリぶん、5分ごとに最大5ページのGitHub API呼び出しが
  // 発生するため、無駄打ちを避ける）
  const hasReleaseCheckTargets = repositories.some((repo) => repo.releaseCheckSince !== null);
  const { count: polledReleaseUncheckedCount, refetch: refetchReleaseUncheckedCount } =
    useReleaseUncheckedCount(hasReleaseCheckTargets);
  const releaseUncheckedCount = releaseHistoryUncheckedCountOverride ?? polledReleaseUncheckedCount;

  const [isSelfFetching, setIsSelfFetching] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  // 前の取得が飛んでいる間は次を投げない（遅い応答が重なるとGitHub APIを無駄に消費する）
  const inFlightRef = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setIsSelfFetching(true);
    const startedAt = Date.now();
    try {
      const [releaseOk, issuesOk] = await Promise.all([
        // 連携リポジトリが無ければそもそも取りに行っていないので、取れた扱いにする
        hasConnectedRepository ? refetch().then((data) => data !== null) : Promise.resolve(true),
        onRefreshIssues ? onRefreshIssues() : Promise.resolve(true),
      ]);
      onRefreshPullRequests?.();
      // **これも投げっぱなし**（`onRefreshPullRequests`と同じ）。ベルの「対応が必要なもの」の
      // 一部ではなく左メニュー・フッタータブだけが読む別の数字なので、取得の成否を
      // `fetchedAt`の判定に混ぜない（#2951）
      void refetchReleaseUncheckedCount();
      // **取れなかった周は`fetchedAt`を進めない**（#1773と同じ）。進めると、取れていないのに
      // 「たった今更新」と出て、古いまま固まっていることに気づけない
      if (releaseOk && issuesOk) setFetchedAt(Date.now());
      const elapsed = Date.now() - startedAt;
      if (elapsed < MIN_FETCHING_MS) {
        await new Promise((resolve) => setTimeout(resolve, MIN_FETCHING_MS - elapsed));
      }
    } finally {
      inFlightRef.current = false;
      setIsSelfFetching(false);
    }
  }, [
    hasConnectedRepository,
    refetch,
    refetchReleaseUncheckedCount,
    onRefreshIssues,
    onRefreshPullRequests,
  ]);

  const [storedDismissals, setDismissals] = usePersistedState<NotificationDismissal[]>(
    DISMISSALS_STORAGE_KEY,
    [],
  );
  // 保存値は古い版・手で壊された値でも落ちないよう検めてから使う
  const dismissals = useMemo(() => parseDismissals(storedDismissals), [storedDismissals]);
  const dismiss = useCallback(
    (item: NotificationItem) =>
      setDismissals((current) => addDismissal(parseDismissals(current), item, Date.now())),
    [setDismissals],
  );
  const restore = useCallback(
    (id: string) => setDismissals((current) => removeDismissal(parseDismissals(current), id)),
    [setDismissals],
  );

  // 左メニューで非表示にしたリポジトリは、通知ベルの項目からも件数からも外す（#2279）。
  // **絞るのはここ1か所**——項目だけ非表示ぶんを含んでいた（#2167は「取りこぼしを防ぐ
  // 場所」として意図的に残していた）が、非表示にした以上は開いた先に何も無い。
  // APIの母集団は絞らない（スマホのリポジトリ画面が同じ結果でバッジを出しており、
  // あちらは「すべて表示する」で非表示のリポジトリも並べる）
  const visibleReleaseStatuses = useMemo(
    () => selectVisibleReleaseStatuses(releaseStatuses, repositories),
    [releaseStatuses, repositories],
  );
  const allItems = useMemo(
    () =>
      buildNotifications({
        issues,
        pullRequests,
        releaseStatuses: visibleReleaseStatuses,
        checkUserRunningIssueIds,
        sessions,
        // 保留中は件数からも一覧からも外してあるので、ベルからも外す（#2398）
        snoozes,
        now,
      }),
    [issues, pullRequests, visibleReleaseStatuses, checkUserRunningIssueIds, sessions, snoozes, now],
  );

  // もう効かない伏せた記録を片付ける（#4857）。対象が一覧から消えた記録まで消してよいのは、
  // 取り直しが済んで材料がそろっているときだけ（`pruneDismissals`）
  const settled = fetchedAt !== null && !isSelfFetching && !isRefreshingPullRequests;
  useEffect(() => {
    const next = pruneDismissals(dismissals, allItems, settled);
    if (next !== dismissals) setDismissals([...next]);
  }, [dismissals, allItems, settled, setDismissals]);

  const value = useMemo<NotificationState>(() => {
    // ×で伏せたもの（#4857）は一覧からもバッジの件数からも外し、見出しの内訳にだけ数を出す
    const { visible: items, dismissed: dismissedItems } = splitDismissedNotifications(
      allItems,
      dismissals,
    );
    const countLabel = describeNotificationCount(items);
    return {
      items,
      dismissedItems,
      dismiss,
      restore,
      groups: groupNotifications(items),
      badgeCount: countBadgeNotifications(items),
      countLabel:
        dismissedItems.length > 0
          ? `${countLabel}・消した通知${dismissedItems.length}件`
          : countLabel,
      hasError: hasErrorNotification(items),
      releaseMergePending: countReleaseMergePending(visibleReleaseStatuses),
      releaseActivity: countReleaseActivity(visibleReleaseStatuses),
      releaseNeedsUser: countReleaseNeedsUser(visibleReleaseStatuses),
      releaseStatusState,
      releaseUncheckedCount,
      refresh: () => void refresh(),
      // PR一覧の取得は投げっぱなしなので、回転が止まる条件にこちらも入れる
      isFetching: isSelfFetching || isRefreshingPullRequests,
      fetchedAt,
      pollIntervalMs: POLL_INTERVAL_MS,
      issues,
      repositories,
    };
  }, [
    allItems,
    dismissals,
    dismiss,
    restore,
    visibleReleaseStatuses,
    releaseStatusState,
    issues,
    repositories,
    releaseUncheckedCount,
    refresh,
    isSelfFetching,
    isRefreshingPullRequests,
    fetchedAt,
  ]);

  return (
    <NotificationStateContext.Provider value={value}>{children}</NotificationStateContext.Provider>
  );
}

export function useNotificationState(): NotificationState {
  return useContext(NotificationStateContext);
}
