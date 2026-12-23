/**
 * 実行状況の「本番リリース」の表示（#5830）。**純関数だけ**を置き、DBの読み出しは
 * `active-releases.ts`が持つ。
 *
 * ホストカードの行は**未完了のリリースのジョブを起点**に作る。公開が中止・完了した後に動く
 * ジョブ（修正の拾い戻し）や、公開の記録を持たないPRの検証もあるため、進行中の公開と
 * 突き合わせた行だけを出すと、ホストが動いているのに何も見えなくなる。
 */

import { CLAUDE_MODEL_SHORT_LABELS, type ClaudeModel } from "@/lib/app-settings";
import {
  describeDispatchAgent,
  dispatchJobAgentModel,
  type DispatchAgent,
  type DispatchJobKind,
  type DispatchJobView,
} from "@/lib/dispatch/dispatch-job";
import { PUBLISH_STEP_LABELS, type PublishStatus, type PublishStep } from "@/lib/publish-flow/types";
import { AUTO_PUBLISH_STEPS } from "@/lib/release-autopilot-view";
import { isReleaseCompletionActive } from "@/lib/release-completion";
import { describePublishProgress, type PublishApprovalStatus } from "@/lib/release-publish-approval";
import { RC_STATUS_LABEL, type RcPhase } from "@/lib/release-rc";
import type { ReleaseStalledFix } from "@/lib/release-stalled-fix";
import { sessionUsageModelLabel } from "@/lib/session-usage-view";

/** 進行中の本番リリース1件（新方式の公開か、旧RC方式の候補） */
export type ActiveReleaseView = {
  id: string;
  repositoryFullName: string;
  /** `v1.2.3`／`公開 #12`／`候補 #12（旧方式）` */
  label: string;
  /** `publication`（新方式）だけが工程を持つ */
  source: "publication" | "candidate";
  status: PublishStatus;
  statusLabel: string;
  step: PublishStep | null;
  /** あなたの番の理由など、状態の下に出す1行 */
  note: string | null;
  pullRequestNumber: number | null;
  /** 点検の途中経過（`CI 合格`など） */
  checks: string[];
};

/** 旧RC方式は検証結果まで引かず、記録している段階だけを出す */
const CANDIDATE_PHASE_LABELS: Readonly<Record<RcPhase, string>> = {
  creating: RC_STATUS_LABEL.creating,
  review: "検証・修正中",
  preparing: RC_STATUS_LABEL.preparing,
  awaiting_approval: RC_STATUS_LABEL.awaiting_approval,
  deploying: RC_STATUS_LABEL.deploying,
  verifying_production: RC_STATUS_LABEL.verifying_production,
  completed: RC_STATUS_LABEL.completed,
  cancelled: RC_STATUS_LABEL.cancelled,
};

/** mainへのマージ前の段階と、自動公開の工程名（公開画面の進捗カードと同じ語）の位置 */
const PRE_MERGE_STEP: Partial<Record<RcPhase, number>> = {
  creating: 0,
  review: 1,
  preparing: 2,
  awaiting_approval: 3,
};

export type CandidateActivityInput = {
  phase: RcPhase;
  productionStopped: boolean;
  /** 全自動の対象でなければnull */
  autoPublish: { stoppedAt: Date | null; stopReason: string | null } | null;
  /** 全自動が動いたまま、待っても進まない修正 */
  stalledFix: ReleaseStalledFix | null;
  /** 有効（`active`・`merging`）な公開承認と、その自動公開の系列の状態。無ければnull */
  approval: { status: PublishApprovalStatus; approvedAt: Date; runStatus: string | null } | null;
};

export type CandidateActivity = Pick<ActiveReleaseView, "status" | "statusLabel" | "note">;

const running = (statusLabel: string): CandidateActivity => ({ status: "running", statusLabel, note: null });
const yourTurn = (statusLabel: string, note: string | null = null): CandidateActivity => ({
  status: "your_turn",
  statusLabel,
  note,
});

/**
 * 旧RC方式の候補の状態（#5839）。段階だけでは自動公開の停止と進行が分からないので、
 * 全自動の記録・止まった修正・公開承認を重ねて、人の番かどうかを決める。
 * mainへのマージ後は全自動の停止ではなく稼働確認の停止で表す（公開画面の`describeAutoPublishView`と同じ）
 */
export function describeCandidateActivity(input: CandidateActivityInput): CandidateActivity {
  const { phase, autoPublish, approval } = input;
  if (input.productionStopped) return yourTurn(RC_STATUS_LABEL.production_stopped);
  const step = PRE_MERGE_STEP[phase];
  if (step === undefined) return running(CANDIDATE_PHASE_LABELS[phase]);

  // 全自動が止まった後に出し直した公開承認は、その承認の系列が公開を進める
  const stoppedAt = autoPublish?.stoppedAt ?? null;
  const reapproved = approval !== null && stoppedAt !== null && approval.approvedAt > stoppedAt;
  if (autoPublish && !reapproved) {
    if (stoppedAt !== null) return yourTurn("自動公開が停止", autoPublish.stopReason);
    if (input.stalledFix) {
      const { reason, issueNumber } = input.stalledFix;
      return yourTurn("修正が止まっています", [reason, `修正Issue #${issueNumber} を確認してください`].filter(Boolean).join(" "));
    }
    return running(`自動実行中（${AUTO_PUBLISH_STEPS[step]}）`);
  }

  // 手動の公開承認（「本番公開へ進む」）も、承認後は自動で公開まで進む
  if (approval && (phase === "preparing" || phase === "awaiting_approval")) {
    const run = approval.runStatus
      ? { status: approval.runStatus, active: isReleaseCompletionActive(approval.runStatus) }
      : null;
    const progress = describePublishProgress({ phase, approval, run });
    if (progress === "stopped") return yourTurn("自動公開が停止");
    if (progress === "deploying") return running("本番マージ中");
    return running(progress === "auto_publish" ? "自動公開待ち" : "最終検証中");
  }

  return phase === "awaiting_approval"
    ? yourTurn(CANDIDATE_PHASE_LABELS[phase])
    : running(CANDIDATE_PHASE_LABELS[phase]);
}

/** 公開の自動修正ジョブの中身（`PublicationFix`）。ジョブIDで引く */
export type ReleaseFixJobInfo = { mode: string; releaseLabel: string };

export type DispatchReleaseState = {
  active: ActiveReleaseView[];
  fixJobs: Record<string, ReleaseFixJobInfo>;
};

export const EMPTY_DISPATCH_RELEASE_STATE: DispatchReleaseState = { active: [], fixJobs: {} };

const RELEASE_JOB_KINDS: readonly DispatchJobKind[] = ["RELEASE_VERIFY", "RELEASE_REVIEW", "RELEASE_FIX"];

/** AIを使う修正の種類。ほかの`drop`・`reapply`・`salvage`はgitの操作だけ（`run-release-fix.sh`） */
const AI_FIX_MODES: readonly string[] = ["fix", "merge", "sync"];

const FIX_MODE_LABELS: Readonly<Record<string, string>> = {
  fix: "自動修正",
  merge: "mainの取り込み",
  sync: "developへの同期",
  drop: "変更を外す",
  reapply: "外した変更を戻す",
  salvage: "修正をdevelopへ戻す",
};

export type ReleaseJobRow = {
  jobId: string;
  repositoryFullName: string;
  /** 取りに来たホスト。まだなら宛先 */
  host: string;
  queued: boolean;
  /** `issue-deck 公開 #31` */
  title: string;
  /** `統合ビルド`・`全体レビュー`・`自動修正`など */
  stage: string;
  /** AIを使わない工程は`null` */
  agent: DispatchAgent | null;
  model: string | null;
  /** `Claude Opus 5.5`／`AIなし` */
  assignee: string;
  /** 起動待ちは積んだ時刻、実行中は始めた時刻 */
  since: string;
  prNumber: number | null;
};

/** `Claude Opus 5.5`のような担当の文字表示。モデルが分からなければエージェント名だけ */
export function describeAgentModelText(agent: DispatchAgent, model: string | null): string {
  if (!model || model === "auto") return describeDispatchAgent(agent);
  const label = CLAUDE_MODEL_SHORT_LABELS[model as ClaudeModel] ?? sessionUsageModelLabel(model);
  return `${agent === "claude" ? "Claude" : "Codex"} ${label}`;
}

function repositoryName(fullName: string): string {
  return fullName.split("/")[1] ?? fullName;
}

/** 未完了のリリースのジョブを、実行状況の行にする */
export function selectReleaseJobRows(
  jobs: readonly DispatchJobView[],
  releases: DispatchReleaseState,
): ReleaseJobRow[] {
  return jobs
    .filter(
      (job) =>
        RELEASE_JOB_KINDS.includes(job.kind) &&
        (job.status === "QUEUED" || job.status === "CLAIMED" || job.status === "RUNNING"),
    )
    .map((job) => {
      const fix = releases.fixJobs[job.id] ?? null;
      const prNumber = job.prNumber ?? null;
      const publication = releases.active.find(
        (release) =>
          release.repositoryFullName === job.repositoryFullName &&
          prNumber !== null &&
          release.pullRequestNumber === prNumber,
      );
      const releaseLabel =
        fix?.releaseLabel ?? publication?.label ?? (prNumber === null ? "" : `PR #${prNumber}`);
      // 統合ビルドはコマンドの実行で、ジョブの`agent`は埋め草
      const usesAi =
        job.kind === "RELEASE_REVIEW" ||
        (job.kind === "RELEASE_FIX" && (fix === null || AI_FIX_MODES.includes(fix.mode)));
      let model = usesAi ? dispatchJobAgentModel(job) : null;
      // 修正のランナーは対象外の指定を`opus`へ置き換える（`run-release-fix.sh`）
      if (usesAi && job.kind === "RELEASE_FIX" && model !== null && !["fable", "opus", "sonnet"].includes(model)) {
        model = "opus";
      }
      return {
        jobId: job.id,
        repositoryFullName: job.repositoryFullName,
        host: job.claimedByHost ?? job.targetHost,
        queued: job.status === "QUEUED",
        title: `${repositoryName(job.repositoryFullName)} ${releaseLabel}`.trim(),
        stage:
          job.kind === "RELEASE_VERIFY"
            ? "統合ビルド"
            : job.kind === "RELEASE_REVIEW"
              ? "全体レビュー"
              : (FIX_MODE_LABELS[fix?.mode ?? "fix"] ?? FIX_MODE_LABELS.fix),
        agent: usesAi ? job.agent : null,
        model,
        assignee: usesAi ? describeAgentModelText(job.agent, model) : "AIなし",
        since: job.startedAt ?? job.claimedAt ?? job.createdAt,
        prNumber,
      };
    });
}

/** その公開に属するジョブの行 */
export function selectRowsForRelease(
  release: ActiveReleaseView,
  rows: readonly ReleaseJobRow[],
): ReleaseJobRow[] {
  return rows.filter(
    (row) =>
      row.repositoryFullName === release.repositoryFullName &&
      // 旧方式の候補は記録にPR番号を持たないので、同じリポジトリのジョブを載せる
      (release.source === "candidate" ||
        (row.prNumber !== null && row.prNumber === release.pullRequestNumber) ||
        row.title === `${repositoryName(release.repositoryFullName)} ${release.label}`),
  );
}

/** ホスト上で動くジョブが無い間も、どこが進めているのかを出す（版上げと本番反映はActions） */
export function describeReleaseActionsStage(release: ActiveReleaseView): string | null {
  if (release.source !== "publication" || release.status !== "running") return null;
  if (release.step === "version") return "版上げ中";
  if (release.step === "release") return "本番反映中";
  return null;
}

/**
 * ホストの枠だけでは伝わらないリリース（#5934）。ジョブが無いものに加え、**人の番はジョブの有無に
 * 関係なく残す**——旧方式の候補には同じリポジトリの別のジョブが紐づくため、ジョブの有無だけで
 * 抜くと「あなたの番・停止中」がどこにも出なくなる。
 */
export function selectOffHostReleases(
  releases: readonly ActiveReleaseView[],
  rows: readonly ReleaseJobRow[],
): ActiveReleaseView[] {
  return releases.filter(
    (release) => release.status !== "running" || selectRowsForRelease(release, rows).length === 0,
  );
}

/** ホスト以外の欄の2行。1行目は何のリリースか、2行目は何をしているか */
export function describeOffHostRelease(release: ActiveReleaseView): { title: string; detail: string } {
  const title = `${repositoryName(release.repositoryFullName)} ${release.label}`;
  if (release.status !== "running") {
    const state = release.status === "your_turn" ? "あなたの番" : null;
    const parts = [state, release.statusLabel === state ? null : release.statusLabel, release.note];
    return { title, detail: parts.filter(Boolean).join("、") };
  }
  const actionsStage = describeReleaseActionsStage(release);
  if (actionsStage) return { title: `${title}　${actionsStage}`, detail: "GitHub Actions・AIなし" };
  const step = PUBLISH_STEP_LABELS.find((item) => item.key === release.step);
  const parts = [step ? `${step.label}中` : release.statusLabel, release.note];
  return { title, detail: parts.filter(Boolean).join("、") };
}
