"use client";

import { Check, CircleAlert, Clock, ExternalLink, GitPullRequest, Loader2 } from "lucide-react";

import { GithubReferenceLink } from "@/components/dashboard/github-reference-link";
import {
  CiStateBadge,
  ConflictBadge,
  RepairRunBadge,
} from "@/components/dashboard/pull-request-badges";
import { PullRequestRepairButtons } from "@/components/dashboard/pull-request-repair-buttons";
import { parseGithubReferenceUrl } from "@/lib/github-reference";
import {
  repairKindsFor,
  type RepairKind,
  type RepairWorkflowAvailability,
} from "@/lib/github/pull-request-repair";
import type { PullRequestRepairRunSummary } from "@/lib/github/pull-request-repair-run";
import { cn } from "@/lib/utils";
import type { CiState, ReleaseStatus, ReleaseWorkflowRun } from "@/hooks/use-release-status";

type AvailableReleaseStatus = Extract<ReleaseStatus, { available: true }>;

/**
 * リンク先がどこかを示すアイコン。リリース進捗のリンクにはPR（アプリ内で開く）と
 * GitHub Actionsの実行ログ（アプリ内に対応する画面が無く別タブで開く）が混在するため、
 * 行き先を取り違えないよう出し分ける（#1260）。
 */
function LinkDestinationIcon({ href }: { href: string }) {
  return parseGithubReferenceUrl(href) ? (
    <GitPullRequest className="size-3.5" />
  ) : (
    <ExternalLink className="size-3.5" />
  );
}

/**
 * 「本番デプロイ」段がstate: "done"（デプロイ成功）で表示される条件と同じかどうかを判定する。
 * デプロイ後の反映確認チェックリスト（#534）の表示条件に使う。
 */
export function isProductionDeployComplete(status: AvailableReleaseStatus): boolean {
  const runActive = status.workflowRun != null && status.workflowRun.status !== "completed";
  if (status.phase !== "none" || runActive) return false;
  const deployRun = status.deployWorkflowRun;
  return deployRun?.status === "completed" && deployRun.conclusion === "success";
}

type StepState =
  | "done" // 完了
  | "active" // 進行中（自動で進む。人の操作は不要）
  | "action" // 要操作（人がマージする。マージ用URLを添付する）
  | "error" // 失敗（デプロイ失敗など。人が内容を確認する）
  | "todo"; // 未着手（待ち）

type Step = {
  label: string;
  state: StepState;
  /** 補足文（次に起きることの説明など。CI状態はciStateのバッジで表す） */
  note?: string;
  /** noteより長い補足文（バージョンバンプの判断根拠など、複数行になりうるもの） */
  detail?: string;
  /** バンプPR本文の「## 更新履歴（生成された利用者向け文言）」セクションから抜き出した更新履歴 */
  changelog?: string;
  /**
   * バンプPR本文の「## 使い方（生成された利用者向け文言）」セクションから抜き出した操作手順（#1729）。
   * 更新履歴が「何が変わったか」であるのに対し、こちらは「どう使うか」。**画面で使える変化が
   * 無いリリースでは生成されない**ため、更新履歴があっても無いことがある。
   */
  usage?: string;
  /** マージ待ちPRの最新コミットのCI状態。バッジとして表示する */
  ciState?: CiState | null;
  /** マージ待ちPRがbaseとコンフリクトしているか。判定中・取得できない場合はnull */
  mergeable?: boolean | null;
  /** この段のマージ待ちPRで、いま走っている自動修復（#2072）。走っていなければnull */
  repairRun?: PullRequestRepairRunSummary | null;
  /**
   * この段のマージ待ちPRを直すボタンの対象（#1293）。CI失敗・コンフリクトで止まっている段に、
   * その場で自動修復を起動する導線を添えるために持つ。
   */
  repair?: {
    pullRequestNumber: number;
    kinds: RepairKind[];
    /** 起動先ワークフローの配布状況（#1960）。未配布の種類はボタンを押せなくする */
    availability: RepairWorkflowAvailability;
    /** いま走っている修復の種類（#2072）。その種類のボタンは押せなくする */
    runningKind: RepairKind | null;
  };
  /** 要操作・要確認段で表示するリンク（マージ用URL、デプロイ失敗時のrun URLなど） */
  action?: { href: string; label: string };
  /** 参考リンク（要操作ではない。実行中・完了段でrun詳細への導線として添える） */
  link?: { href: string; label: string; pending?: boolean };
};

/**
 * 段に紐づくマージ待ちPRから、自動修復ボタンの対象を組み立てる（#1293）。
 * 出す種類が無ければ`undefined`を返し、段に何も添えない。
 */
function repairForPullRequest(pullRequest: {
  number: number;
  ciState: CiState | null;
  mergeable: boolean | null;
  repairWorkflowAvailability: RepairWorkflowAvailability;
  repairRun?: PullRequestRepairRunSummary | null;
}): Step["repair"] {
  const kinds = repairKindsFor(
    { state: "open", draft: false, ciState: pullRequest.ciState },
    pullRequest.mergeable,
  );
  return kinds.length > 0
    ? {
        pullRequestNumber: pullRequest.number,
        kinds,
        availability: pullRequest.repairWorkflowAvailability,
        runningKind: pullRequest.repairRun?.kind ?? null,
      }
    : undefined;
}

/**
 * リリースの論理段階（4ステップ）を、版数・オープン中PR・実行中runから組み立てる。
 * 人の操作（マージ）が必要な段には、その場でマージできるPRのURLを`action`として添える。
 * mainの本番デプロイ（deploy.yml）のrunが取得できれば、5段目として末尾に追加する。ただし
 * phaseが"none"（今回の一連の反映が完了、または対象なし）かつワークフロー実行中でない場合
 * のみ追加する。バンプPR作成〜mainへマージが進行中の間にdeploy.ymlの最新runを出すと、まだ
 * 今回のmainへのマージが完了していないにもかかわらず前回リリース時のデプロイ成功が残り
 * 続けて見えてしまうため(#470)。バンプPRがまだ現れていない起動直後（phaseは"none"のまま）も
 * ワークフロー実行中である以上は同様に隠す必要がある(#545)。
 *
 * `workflowRun`（`release-develop-to-main.yml`自体の最新実行）が失敗している場合、進行中の
 * はずの段が実際には止まっていることを明示するため、該当段を"error"にしてrunへのリンクを
 * 添える（それまでは`phase`が変わらないまま"PR作成中"等の表示が残り続け、失敗に気づきにくかった。#727）。
 */
function buildSteps(status: AvailableReleaseStatus, isDeviceBuild: boolean): Step[] {
  const { phase, bumpPullRequest: bump, releasePullRequest: release, workflowRun, developVersion } = status;
  const runActive = workflowRun != null && workflowRun.status !== "completed";
  const failedRun =
    workflowRun && workflowRun.status === "completed" && workflowRun.conclusion !== "success" ? workflowRun : null;

  const steps: Step[] = [
    { label: "版番号更新PR作成", state: "todo" },
    { label: "develop反映（版番号更新PRのマージ）", state: "todo" },
    { label: "develop→main PR作成", state: "todo" },
    { label: "mainへマージ", state: "todo" },
  ];

  if (phase === "bump_pr_open" && bump) {
    steps[0].state = "done";
    steps[0].note = bump.version ? `次バージョン: v${bump.version}` : undefined;
    steps[0].detail = bump.reason ?? undefined;
    steps[0].changelog = bump.changelog ?? undefined;
    steps[0].usage = bump.usage ?? undefined;
    // CIが実行中の間は自動マージ待ちの「進行中」、それ以外はスマホから1タップでマージできる「要操作」。
    const waitingCi = bump.ciState === "pending";
    steps[1].state = waitingCi ? "active" : "action";
    steps[1].ciState = bump.ciState;
    steps[1].mergeable = bump.mergeable;
    steps[1].repairRun = bump.repairRun ?? null;
    steps[1].repair = repairForPullRequest(bump);
    if (!waitingCi) {
      steps[1].action = {
        href: bump.url,
        label: `版番号更新PR #${bump.number} をタップしてマージ`,
      };
    }
  } else if (phase === "release_pending") {
    steps[0].state = "done";
    steps[0].note = developVersion ? `次バージョン: v${developVersion}` : undefined;
    steps[1].state = "done";
    if (failedRun) {
      steps[2].state = "error";
      steps[2].note = "develop→main PRの自動作成に失敗しました";
      steps[2].action = { href: failedRun.htmlUrl, label: "GitHub Actionsで確認して対処" };
    } else if (isDeviceBuild) {
      // aide-iosのようなdeviceBuild対象repoでは、developへのバンプ反映後は
      // develop→mainのPRが自動作成されない（Macの`xcode-release.sh`が実機確認後に
      // 作成とマージを一度に行う）。この段は自動では進まないので、「作成中」の
      // スピナーではなく次に人が行うことを出す（#3579）。
      steps[2].state = "action";
      steps[2].note = "Macでのビルド待ち（実機確認後、xcode-release.shがリリースPRの作成からmainへのマージまで行います）";
    } else {
      steps[2].state = "active";
      steps[2].note = "PR作成中";
    }
  } else if (phase === "release_pr_open" && release) {
    steps[0].state = "done";
    steps[0].note = developVersion ? `次バージョン: v${developVersion}` : undefined;
    steps[1].state = "done";
    steps[2].state = "done";
    steps[3].ciState = release.ciState;
    steps[3].mergeable = release.mergeable;
    steps[3].repairRun = release.repairRun ?? null;
    steps[3].repair = repairForPullRequest(release);
    if (isDeviceBuild) {
      // mainへのマージはMacの`xcode-release.sh`だけが行う（`--match-head-commit`）。
      // 画面からは参照リンクだけを出し、「タップしてマージ」の導線は出さない（#3579）。
      steps[3].state = "action";
      steps[3].note = "Macでの実機確認後、xcode-release.shがこのPRをmainへマージします。";
      steps[3].link = { href: release.url, label: `develop→main PR #${release.number} を確認` };
    } else {
      // CIが実行中の間はまだマージできないため「進行中」に留め、オレンジのマージ導線を出さない
      // （#1433。バンプPRの段と同じ基準）。PRの中身は確認しに行けるよう参考リンクだけ添える。
      const waitingCi = release.ciState === "pending";
      steps[3].state = waitingCi ? "active" : "action";
      if (waitingCi) {
        steps[3].link = {
          href: release.url,
          label: `develop→main PR #${release.number} を確認`,
          pending: true,
        };
      } else {
        steps[3].note = "内容を確認して「merge commit」でマージしてください。";
        steps[3].action = {
          href: release.url,
          label: `develop→main PR #${release.number} をタップしてmainへマージ`,
        };
      }
    }
  } else if (runActive) {
    // まだPRが現れていないが実行中（起動直後）。最初の段を進行中にする。
    steps[0].state = "active";
    steps[0].note = "ワークフロー実行中...";
  } else if (failedRun && phase === "none") {
    // バージョン判定・バンプPR作成のいずれかで失敗し、PRが1つも作られなかったケース。
    steps[0].state = "error";
    steps[0].note = "バージョン判定・版番号更新PR作成に失敗しました";
    steps[0].action = { href: failedRun.htmlUrl, label: "GitHub Actionsで確認して対処" };
  }

  if (phase === "none" && !runActive) {
    const deployStep = buildDeployStep(status.deployWorkflowRun);
    if (deployStep) steps.push(deployStep);
  }

  return steps;
}

/**
 * mainブランチの現在のHEADに対するdeploy.ymlの最新runから「本番デプロイ」段を組み立てる。
 * mainへマージした後、実際に本番デプロイまで成功したかを見届けられるようにする段(#392)。
 * runが1件も取得できない（workflowが存在しない等）場合は段自体を出さない。
 */
function buildDeployStep(deployRun: ReleaseWorkflowRun | null): Step | null {
  if (!deployRun) return null;

  if (deployRun.status !== "completed") {
    return {
      label: "本番デプロイ",
      state: "active",
      note: "デプロイ実行中",
      link: { href: deployRun.htmlUrl, label: "GitHub Actionsで確認", pending: true },
    };
  }

  if (deployRun.conclusion === "success") {
    return {
      label: "本番デプロイ",
      state: "done",
      note: "デプロイ成功",
      link: { href: deployRun.htmlUrl, label: "GitHub Actionsで確認" },
    };
  }

  return {
    label: "本番デプロイ",
    state: "error",
    note: `デプロイに失敗しました（${deployRun.conclusion ?? deployRun.status}）`,
    action: { href: deployRun.htmlUrl, label: "GitHub Actionsで確認して対処" },
  };
}

function StepIcon({ state, compact }: { state: StepState; compact: boolean }) {
  const size = compact ? "size-3.5" : "size-4";
  switch (state) {
    case "done":
      return <Check className={cn(size, "text-green-600 dark:text-green-500")} />;
    case "active":
      return <Loader2 className={cn(size, "animate-spin text-primary")} />;
    case "action":
      return <CircleAlert className={cn(size, "text-amber-600 dark:text-amber-500")} />;
    case "error":
      return <CircleAlert className={cn(size, "text-red-600 dark:text-red-500")} />;
    default:
      return <Clock className={cn(size, "text-muted-foreground/60")} />;
  }
}

export function ReleaseProgress({
  status,
  compact = false,
  repoFullName = null,
  isDeviceBuild = false,
}: {
  status: AvailableReleaseStatus;
  compact?: boolean;
  /**
   * 表示中のリリース対象リポジトリ（`owner/repo`）。自動修復ボタンの起動先を決めるのに使う。
   * 渡さない場合はボタンを出さない（進捗表示そのものはリポジトリ名なしでも成立するため）。
   */
  repoFullName?: string | null;
  /**
   * Xcodeで実機へ反映するリポジトリか（`lib/device-build-repos.ts`。#3579）。
   * develop→mainのPR作成・マージをMacのスクリプトが行うため、その2段の表示・導線を変える。
   */
  isDeviceBuild?: boolean;
}) {
  const steps = buildSteps(status, isDeviceBuild);
  const { workflowRun } = status;
  const text = compact ? "text-xs" : "text-sm";
  const nothingToDo = status.phase === "none" && !(workflowRun && workflowRun.status !== "completed");

  return (
    <div className="flex flex-col gap-2">
      <ol className="flex flex-col gap-1.5">
        {steps.map((step, i) => (
          <li key={i} className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <StepIcon state={step.state} compact={compact} />
              <span
                className={cn(
                  text,
                  step.state === "todo" && "text-muted-foreground",
                  step.state === "action" && "font-medium text-amber-700 dark:text-amber-400",
                  step.state === "error" && "font-medium text-red-700 dark:text-red-400",
                )}
              >
                {step.label}
              </span>
              <CiStateBadge ciState={step.ciState} />
              <ConflictBadge mergeable={step.mergeable} />
              {/* 失敗の赤の隣に「いま自動で直しにいっている」を出す（#2072）。 */}
              <RepairRunBadge run={step.repairRun} compact />
              {step.note && step.state !== "action" && (
                <span className={cn("text-xs text-muted-foreground")}>{step.note}</span>
              )}
            </div>
            {/* CI失敗・コンフリクトで止まっている段には、その場で自動修復を起動する
                ボタンを添える（#1293）。本番へのリリースPRもここに現れる。 */}
            {step.repair && repoFullName && (
              <PullRequestRepairButtons
                repositoryFullName={repoFullName}
                pullRequestNumber={step.repair.pullRequestNumber}
                kinds={step.repair.kinds}
                availability={step.repair.availability}
                runningKind={step.repair.runningKind}
                className="ml-6"
              />
            )}
            {step.detail && (
              <div className="ml-6 flex flex-col gap-0.5">
                <span className="text-xs font-medium text-muted-foreground">判断根拠</span>
                <p className="max-h-32 overflow-y-auto rounded-md border bg-muted/30 p-2 text-xs whitespace-pre-line text-muted-foreground">
                  {step.detail}
                </p>
              </div>
            )}
            {step.changelog && (
              <div className="ml-6 flex flex-col gap-0.5">
                <span className="text-xs font-medium text-muted-foreground">更新履歴（利用者向け）</span>
                <p className="max-h-32 overflow-y-auto rounded-md border bg-muted/30 p-2 text-xs whitespace-pre-line text-muted-foreground">
                  {step.changelog}
                </p>
              </div>
            )}
            {/* 「何が変わったか」（更新履歴）のすぐ下に「どう使うか」を置く（#1729）。
                判断根拠・更新履歴と違い読み手がそのまま操作に使う文章なので、色と本文の
                濃さで一段強くする。emeraldは実装ボット・オープンPRと同じ「進んだ」側の色 */}
            {step.usage && (
              <div className="ml-6 flex flex-col gap-0.5">
                <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                  使い方（利用者向け）
                </span>
                <p className="max-h-32 overflow-y-auto rounded-md border border-emerald-500/40 bg-emerald-500/5 p-2 text-xs whitespace-pre-line">
                  {step.usage}
                </p>
              </div>
            )}
            {step.action && (
              <GithubReferenceLink
                href={step.action.href}
                className={cn(
                  "ml-6 inline-flex items-center gap-1 rounded-md border px-2 py-1 font-medium",
                  step.state === "error"
                    ? "border-red-500/50 bg-red-50 text-red-700 hover:bg-red-100 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/70"
                    : "border-amber-500/50 bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-950/40 dark:text-amber-300 dark:hover:bg-amber-950/70",
                  text,
                )}
              >
                <LinkDestinationIcon href={step.action.href} />
                {step.action.label}
              </GithubReferenceLink>
            )}
            {step.link && (
              <GithubReferenceLink
                href={step.link.href}
                className={cn("ml-6 inline-flex items-center gap-1 text-primary hover:underline", "text-xs")}
              >
                {step.link.pending ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <LinkDestinationIcon href={step.link.href} />
                )}
                {step.link.label}
              </GithubReferenceLink>
            )}
            {step.note && step.state === "action" && (
              <span className="ml-6 text-xs text-muted-foreground">{step.note}</span>
            )}
          </li>
        ))}
      </ol>

      {nothingToDo && (
        <p className="text-xs text-muted-foreground">
          現在リリース対象の変更はありません（起動すると開始します）。
        </p>
      )}

      {workflowRun && (
        <a
          href={workflowRun.htmlUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={cn("inline-flex items-center gap-1 text-primary hover:underline", "text-xs")}
        >
          {workflowRun.status !== "completed" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <ExternalLink className="size-3.5" />
          )}
          {workflowRun.status !== "completed"
            ? "GitHub Actions 実行中"
            : workflowRun.conclusion === "success"
              ? "直近の実行: 成功"
              : workflowRun.conclusion === "failure"
                ? "直近の実行: 失敗"
                : `直近の実行: ${workflowRun.conclusion ?? workflowRun.status}`}
        </a>
      )}
    </div>
  );
}
