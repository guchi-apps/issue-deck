"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  useEffect,
} from "react";

import { useReleaseUncheckedCount } from "@/hooks/use-release-unchecked-count";
import { useRepositoryReleaseStatuses } from "@/hooks/use-repository-release-statuses";
import {
  countReleaseActivity,
  selectVisibleReleaseStatuses,
  type ReleaseActivityCounts,
} from "@/lib/release-activity";
import {
  countReleaseNeedsUser,
  selectReleaseNeeds,
  type ReleaseNeedsUserCounts,
} from "@/lib/release-needs-user";
import type { ReleaseNeed } from "@/lib/your-turn";
import {
  countReleaseMergePending,
  type ReleaseMergePendingCounts,
} from "@/lib/release-merge-pending";
import type { ConnectedRepository } from "@/types/repository";

/**
 * 取得中の表示（アイコンの回転）を保つ下限（#1773と同じ理由）。素直に「取得している間だけ」に
 * すると、速く返ったときに回転が1周もせず点滅にしか見えない。
 */
const MIN_FETCHING_MS = 500;

type NotificationState = {
  /**
   * developへ・mainへの反映待ちの本数（#2055）。スマホのフッターの「ブランチ」タブが
   * 合計をバッジに出す。**まだ取れていない間はnull**（0件と区別する）。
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
  /** リリース状況・Issue一覧・Pull Request一覧をまとめて取り直す（#1909。スマホのホームの引っ張って更新） */
  refresh: () => void;
  /** 取得が飛んでいる間 */
  isFetching: boolean;
};

const EMPTY_STATE: NotificationState = {
  releaseMergePending: null,
  releaseActivity: null,
  releaseNeedsUser: null,
  releaseStatusState: "ready",
  releaseUncheckedCount: null,
  refresh: () => {},
  isFetching: false,
};

const NotificationStateContext = createContext<NotificationState>(EMPTY_STATE);

/**
 * リリース状況の件数（アプリアイコン・左メニュー・下のナビ）と、まとめての取り直し
 * （スマホのホーム）を1か所で用意して配る（#1772）。
 *
 * **フックの呼び出しをここに置く。** 使う側がそれぞれ`useRepositoryReleaseStatuses`を呼ぶと、
 * `/api/repositories/release-pending-merges`のポーリングが複数走る。
 *
 * **Providerの外では0件を返す。** 各画面は画面単体でテストしており、Providerを必須にすると
 * すべてのテストがProviderのラップを要求される。
 */
export function NotificationProvider({
  repositories,
  onRefreshIssues,
  onRefreshPullRequests,
  isRefreshingPullRequests = false,
  releaseHistoryUncheckedCountOverride = null,
  onReleaseNeedsChange,
  children,
}: {
  repositories: ConnectedRepository[];
  /** Issue一覧の取り直し（#1909）。渡さない場合はIssueを取り直さない */
  onRefreshIssues?: () => Promise<boolean>;
  /**
   * Pull Request一覧の取り直し（#1909）。**これだけは投げっぱなし**で、取得の完了は
   * `isRefreshingPullRequests`で見る（`usePullRequests`が待てる形を返していないため）。
   *
   * 渡すのは`refreshInBackground`。`refresh`だと後ろに開いているPR一覧が「読み込み中...」へ戻る。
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
  /**
   * 公開の要対応リポジトリ（#6679）を、Providerを描いている親へ返す。「あなたの番」は親が
   * まとめて数えるため。取得前は`null`、取得に失敗したら空と`failed`（0件と分けるため）。
   * **安定した関数を渡すこと**
   */
  onReleaseNeedsChange?: (needs: ReleaseNeed[] | null, failed: boolean) => void;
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
  // 前の取得が飛んでいる間は次を投げない（遅い応答が重なるとGitHub APIを無駄に消費する）
  const inFlightRef = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setIsSelfFetching(true);
    const startedAt = Date.now();
    try {
      // 連携リポジトリが無ければリリース状況はそもそも取りに行っていない
      await Promise.all([
        hasConnectedRepository ? refetch() : Promise.resolve(),
        onRefreshIssues ? onRefreshIssues() : Promise.resolve(),
      ]);
      onRefreshPullRequests?.();
      // **これも投げっぱなし**（`onRefreshPullRequests`と同じ。#2951）
      void refetchReleaseUncheckedCount();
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

  // 左メニューで非表示にしたリポジトリは件数から外す（#2279）。
  // APIの母集団は絞らない（スマホのリポジトリ画面が同じ結果でバッジを出しており、
  // あちらは「すべて表示する」で非表示のリポジトリも並べる）
  const visibleReleaseStatuses = useMemo(
    () => selectVisibleReleaseStatuses(releaseStatuses, repositories),
    [releaseStatuses, repositories],
  );

  const releaseNeeds = useMemo(
    () => selectReleaseNeeds(visibleReleaseStatuses) ?? (releaseStatusState === "loading" ? null : []),
    [visibleReleaseStatuses, releaseStatusState],
  );
  useEffect(() => {
    onReleaseNeedsChange?.(releaseNeeds, releaseStatusState === "failed");
  }, [releaseNeeds, releaseStatusState, onReleaseNeedsChange]);

  const value = useMemo<NotificationState>(
    () => ({
      releaseMergePending: countReleaseMergePending(visibleReleaseStatuses),
      releaseActivity: countReleaseActivity(visibleReleaseStatuses),
      releaseNeedsUser: countReleaseNeedsUser(visibleReleaseStatuses),
      releaseStatusState,
      releaseUncheckedCount,
      refresh: () => void refresh(),
      // PR一覧の取得は投げっぱなしなので、回転が止まる条件にこちらも入れる
      isFetching: isSelfFetching || isRefreshingPullRequests,
    }),
    [
      visibleReleaseStatuses,
      releaseStatusState,
      releaseUncheckedCount,
      refresh,
      isSelfFetching,
      isRefreshingPullRequests,
    ],
  );

  return (
    <NotificationStateContext.Provider value={value}>{children}</NotificationStateContext.Provider>
  );
}

export function useNotificationState(): NotificationState {
  return useContext(NotificationStateContext);
}
