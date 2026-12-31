"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";

import { useIosTestflight } from "@/hooks/use-ios-testflight";
import {
  isIosDistributionFailed,
  isIosDistributionJudging,
  isIosDistributionPending,
  isIosDistributionRunning,
  judgeIosReleasePanel,
} from "@/lib/ios-testflight-status";
import { cn } from "@/lib/utils";

const PENDING_REFRESH_MS = 60_000;
/** 判定は数十秒で終わるので、判定中は短い間隔で取り直して表示が残らないようにする（#5980） */
const JUDGING_REFRESH_MS = 10_000;

/**
 * 畳んだ行のiOS配布の状態（#3759・#3799・#3806）。最新のマージ済みリリース（`prNumber`）が
 * TestFlightへ配布できていないか（`pending`）、配布のworkflowが走っているか（`running`）を返す。
 * 取得は行コンポーネントのここで1回だけ行う。
 * 取得は画面表示時に1回で、未配布の間だけ60秒おき（判定中は10秒おき）に取り直す。`enabled`がfalseなら取得しない。
 * `judging`は実行中のうち、まだiOS更新の要否を判定している段階（#5980）。
 */
export function useIosDistributionState(
  owner: string,
  repo: string,
  prNumber: number | null,
  enabled: boolean,
): { pending: boolean; running: boolean; judging: boolean; failed: boolean } {
  // 未配布の間だけ長めの間隔で取り直す（束の「配布する」で配布が済んだら状態が追いつく）。
  // 裏のタブでは`useIosTestflight`が取りに行かない
  const [watching, setWatching] = useState(false);
  const [judgingKnown, setJudgingKnown] = useState(false);
  const { data } = useIosTestflight(owner, repo, enabled && prNumber !== null, prNumber ?? undefined, {
    pollIntervalMs: judgingKnown ? JUDGING_REFRESH_MS : PENDING_REFRESH_MS,
    pollWhileActive: watching,
  });
  const release = data?.available ? data.release : undefined;
  const state =
    data?.available === true && release !== undefined && release.merged && release.sha !== null
      ? judgeIosReleasePanel({
          webDeploy: release.webDeploy,
          isMainTip: release.isMainTip,
          deliveredBuild: release.deliveredBuild,
          runs: data.runs,
          sha: release.sha,
        })
      : null;
  const pending = isIosDistributionPending(state);
  const judging = state?.kind === "running" && isIosDistributionJudging(state.stages);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setWatching(pending);
    setJudgingKnown(judging);
  }, [pending, judging]);
  return { pending, running: isIosDistributionRunning(state), judging, failed: isIosDistributionFailed(state) };
}

/**
 * TestFlightへの配布workflowが実行中の間だけ出すピル（#3806）。「デプロイ中」と同じ形で、色は配布カードと
 * 同じ青（紫＝リリース・デプロイと重ねない）。配布するか判定している間は、まだ配布すると決まっていないので
 * 灰色の「iOS判定中」にする（#5980）。畳んだ行は`<button>`なのでリンクにはしない。
 */
export function IosDistributingBadge({ judging = false }: { judging?: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs ring-1 ring-inset",
        judging
          ? "bg-muted text-muted-foreground ring-muted-foreground/40"
          : "bg-blue-500/15 text-blue-700 ring-blue-500 dark:text-blue-300",
      )}
      aria-label={judging ? "iOS判定中（iOS更新の要否を判定しています）" : "iOS配布中（TestFlightへ配布しています）"}
    >
      <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
      {judging ? "iOS判定中" : "iOS配布中"}
    </span>
  );
}
