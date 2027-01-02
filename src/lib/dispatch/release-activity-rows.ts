/**
 * 実行状況の「本番リリース」の表示（#5830）。**純関数だけ**を置き、DBの読み出しは
 * `active-releases.ts`が持つ。
 *
 * ホストカードの行は**未完了のリリースのジョブを起点**に作る。公開が中止・完了した後に動く
 * ジョブ（修正の拾い戻し）や、公開の記録を持たないPRの検証もあるため、進行中の公開と
 * 突き合わせた行だけを出すと、ホストが動いているのに何も見えなくなる。
 */

import { agentLabel } from "@/lib/agents/registry";
import {
  CLAUDE_MODEL_SHORT_LABELS,
  DEEPSEEK_LOCAL_MODEL_SHORT_LABELS,
  describeGeminiModel,
  isDeepSeekLocalModel,
  parseGeminiModel,
  type ClaudeModel,
} from "@/lib/app-settings";
import {
  describeDispatchAgent,
  dispatchJobAgentModel,
  type DispatchAgent,
  type DispatchJobKind,
  type DispatchJobView,
} from "@/lib/dispatch/dispatch-job";
import { PUBLISH_STEP_LABELS, type PublishStatus, type PublishStep } from "@/lib/publish-flow/types";
import { sessionUsageModelLabel } from "@/lib/session-usage-view";

/** 進行中の公開1件 */
export type ActiveReleaseView = {
  id: string;
  repositoryFullName: string;
  /** `v1.2.3`／`公開 #12` */
  label: string;
  status: PublishStatus;
  statusLabel: string;
  step: PublishStep | null;
  /** あなたの番の理由など、状態の下に出す1行 */
  note: string | null;
  pullRequestNumber: number | null;
  /** 点検の途中経過（`CI 合格`など） */
  checks: string[];
};

/** 公開の自動修正ジョブの中身（`PublicationFix`）。ジョブIDで引く */
export type ReleaseFixJobInfo = { mode: string; releaseLabel: string };

export type DispatchReleaseState = {
  active: ActiveReleaseView[];
  fixJobs: Record<string, ReleaseFixJobInfo>;
};

export const EMPTY_DISPATCH_RELEASE_STATE: DispatchReleaseState = { active: [], fixJobs: {} };

const RELEASE_JOB_KINDS: readonly DispatchJobKind[] = ["RELEASE_VERIFY", "RELEASE_REVIEW", "RELEASE_FIX"];

/** AIを使う修正の種類。ほかの`drop`・`reapply`・`salvage`はgitの操作だけ（`run-release-fix.sh`） */
const AI_FIX_MODES: readonly string[] = ["fix", "merge", "sync", "verify_post_release"];

const FIX_MODE_LABELS: Readonly<Record<string, string>> = {
  fix: "自動修正",
  merge: "mainの取り込み",
  sync: "developへの同期",
  drop: "変更を外す",
  reapply: "外した変更を戻す",
  salvage: "修正をdevelopへ戻す",
  verify_post_release: "公開後の自動確認",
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

/**
 * モデルのエイリアス・モデルIDを画面向けの短い呼び名へ変換する（#6864）。
 *
 * Issue一覧・実行状況パネル・セッション詳細の3画面で同じ変換を通し、Claude別名（`sonnet`等）・
 * DeepSeek・Gemini・転記モデルIDの表記を揃える。
 */
export function describeSessionModelLabel(model: string): string {
  if (Object.hasOwn(CLAUDE_MODEL_SHORT_LABELS, model)) {
    return CLAUDE_MODEL_SHORT_LABELS[model as ClaudeModel];
  }
  if (isDeepSeekLocalModel(model)) {
    return DEEPSEEK_LOCAL_MODEL_SHORT_LABELS[model];
  }
  const gemini = parseGeminiModel(model);
  if (gemini) return describeGeminiModel(gemini);
  return sessionUsageModelLabel(model);
}

/** `Claude Opus 5.5`のような担当の文字表示。モデルが分からなければエージェント名だけ */
export function describeAgentModelText(agent: DispatchAgent, model: string | null): string {
  if (!model || model === "auto") return describeDispatchAgent(agent);
  const label = describeSessionModelLabel(model);
  if (label.startsWith("DeepSeek") || label.startsWith("Gemini")) return label;
  return `${agentLabel(agent)} ${label}`;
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
      ((row.prNumber !== null && row.prNumber === release.pullRequestNumber) ||
        row.title === `${repositoryName(release.repositoryFullName)} ${release.label}`),
  );
}

/** ホスト上で動くジョブが無い間も、どこが進めているのかを出す（版上げと本番反映はActions） */
export function describeReleaseActionsStage(release: ActiveReleaseView): string | null {
  if (release.status !== "running") return null;
  if (release.step === "version") return "版上げ中";
  if (release.step === "release") return "本番反映中";
  return null;
}

/**
 * ホストの枠だけでは伝わらないリリース（#5934）。ジョブが無いものに加え、**人の番はジョブの有無に
 * 関係なく残す**——ジョブの有無だけで抜くと「あなたの番・停止中」がどこにも出なくなる。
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
