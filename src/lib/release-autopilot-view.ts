/**
 * 本番公開の全自動の画面表示（#公開の全自動）。**状態・文言・出してよい操作をここ1か所で決める**
 * （本番PR詳細とスマホのリリースシートが同じ結果を使う。部品ごとに条件を書くと手動操作が漏れて出る）。
 */
import {
  CANDIDATE_IMPORTING_RESUME_BLOCK,
  CANDIDATE_UNREADABLE_RESUME_BLOCK,
  CANDIDATE_UNRECORDED_RESUME_BLOCK,
  effectiveAutopilotStopCode,
  MAIN_ADVANCED_RESUME_BLOCK,
  resumeRepeatsWaiverStop,
  reviewBlockOf,
  reviewDecisionBlockOf,
  type AutopilotStopReason,
  type CandidateUpdateState,
} from "@/lib/release-autopilot";
import { describeAutoPublishDetails, isDeployStop, type AutoPublishDetail, type AutoPublishRevision } from "@/lib/release-autopilot-details";
import type { RcFinalizationOverview } from "@/lib/release-finalize-run";
import type { ProductionStopReason } from "@/lib/release-production-stop";
import type { ReleaseVerificationSummary } from "@/lib/release-verification-summary";

export type AutoPublishViewInput = {
  phase: string;
  autoPublish:
    | {
        active: boolean;
        stopCode: string | null;
        stopReason: string | null;
        awaitsAutoResume?: boolean;
        /** 候補の更新で止まったときの照合結果（#5866） */
        candidateUpdate?: CandidateUpdateState | null;
      }
    | null
    | undefined;
  /** 有効な公開承認が残っているか（公開準備より後の再開に要る） */
  publishApproved: boolean;
  /** 修正の取り込みなど、未完了の更新要求がある */
  importing: boolean;
  /** 候補の修正が待っても進まず止まっている（#5773） */
  stalledFix?: { issueNumber: number; reason: string | null } | null;
  /** 承知で公開へ進むボタンを出せる契約があるか（#5864）。falseならそのボタンを案内しない。省略時は従来どおり */
  waiverAvailable?: boolean;
  /** 本番の稼働確認が止まっている */
  productionStopped: boolean;
  /** 稼働確認が止まった理由。内訳に出す */
  productionStopReason?: ProductionStopReason | null;
  verification: ReleaseVerificationSummary | null;
  /** 現在時刻。全体レビューが進まないことの判定（#5695）に使う。nullなら判定しない */
  nowMs?: number | null;
  /** 工程の内訳（#5759）に使う記録。省略した項目は内訳に出さない */
  revisions?: AutoPublishRevision[];
  candidateCreatedAt?: string | null;
  finalization?: RcFinalizationOverview | null;
  /** 本番PR詳細が4つの枠の代わりに内訳へ出す行（コンフリクト・iOSのビルド確認。#5782） */
  pullRequestDetails?: AutoPublishDetail[];
};

export type AutoPublishStepState = "done" | "current" | "failed" | "todo";

export type AutoPublishView = {
  mode: "running" | "stopped" | "completed";
  headline: string;
  note: string;
  steps: {
    label: string;
    state: AutoPublishStepState;
    details: AutoPublishDetail[];
    /** 内訳の記録を読み込み中 */
    loading: boolean;
    elapsed: string | null;
  }[];
  /** 手動の操作を画面に出さないか（mainマージ前に自動で動いている間） */
  hideManual: boolean;
  canStop: boolean;
  /** 停止中の再開。できなければnull。`rerun`は再開の前にやり直す検証 */
  resume: { label: string; rerun: "integration" | "review" | null } | null;
};

export const AUTO_PUBLISH_STEPS = ["候補を作成", "検証と修正", "最終検証", "mainマージ", "本番反映", "稼働確認"] as const;

/** 全自動が動いている段階（mainマージ前）。`needs_fix`・`ready_to_prepare`でも巡回が先へ進めるので画面は取り直す（#5759） */
const AUTO_PUBLISH_PHASES = new Set(["creating", "review", "preparing", "awaiting_approval"]);

export function isAutoPublishRunning(candidate: { phase: string; autoPublish?: { active: boolean } | null } | null | undefined): boolean {
  return candidate?.autoPublish?.active === true && AUTO_PUBLISH_PHASES.has(candidate.phase);
}

const STEP_OF_PHASE: Record<string, number> = {
  creating: 0,
  review: 1,
  preparing: 2,
  awaiting_approval: 3,
  deploying: 4,
  verifying_production: 5,
  completed: AUTO_PUBLISH_STEPS.length,
};

const STOP_HEADLINE: Record<AutopilotStopReason, string> = {
  expired: "24時間以内に公開できませんでした",
  run_stopped: "自動の修正・公開が止まりました",
  approval_ended: "公開承認が失効しました",
  human_check_label: "人の確認が必要です",
  integration_environment: "統合検証を実行できませんでした",
  review_unverified: "全体レビューで確認できない範囲が残りました",
  review_stalled: "全体レビューを最後まで行えませんでした",
  review_waiver_required: "指摘をすべて修正しない判断にしました",
  recommendations_unavailable: "判断できない指摘があります",
  approval_failed: "公開へ進めませんでした",
  main_advanced: "mainが先に進みました",
  candidate_changed: "候補が更新されました",
  stopped_by_user: "自動公開を止めました",
  final_ci_failed: "版を上げた後のCIが失敗しました",
};

/** 今の段階で再開できない理由。再開できればnull（`resumeReleaseAutopilot`が受け付ける条件と揃える） */
function resumeBlockOf(phase: string, publishApproved: boolean): string | null {
  if (phase === "creating") return "候補の作成が終わると、自動公開を再開できます。";
  if (phase !== "review" && !publishApproved) {
    return "公開承認が残っていないため自動公開は再開できません。下の公開準備の欄で改めて公開承認するか、候補を取り消して作り直してください。";
  }
  return null;
}

/**
 * 候補の更新で止まった停止の見出し・案内（#5866）。再開できるのは、候補が適用済みの最新revisionのままで
 * mainも進んでいないときだけ（サーバーの再開も同じ照合で受け付ける）
 */
function describeCandidateChange(
  state: CandidateUpdateState | null,
): { headline: string; resumable: true; note: string } | { headline: string; resumable: false; block: string } {
  switch (state?.kind) {
    case "recorded": {
      const prs = state.importedPrNumbers.length > 0 ? `（${state.importedPrNumbers.map((n) => `#${n}`).join("、")}を取り込み）` : "";
      return {
        headline: "候補が更新されました",
        resumable: true,
        note: `自動公開を開始した後に、候補の内容が変わった（更新${state.revision}${prs}）ため止めました。mainは進んでいません。再開すると、更新${state.revision}の検証に合格したあと、追加された変更も含めて本番へ公開します。`,
      };
    }
    case "importing":
      return { headline: "候補を更新しています", resumable: false, block: CANDIDATE_IMPORTING_RESUME_BLOCK };
    case "main_advanced":
      return { headline: "mainが先に進みました", resumable: false, block: MAIN_ADVANCED_RESUME_BLOCK };
    case "unrecorded":
      return { headline: "記録に無い変更で候補が更新されました", resumable: false, block: CANDIDATE_UNRECORDED_RESUME_BLOCK };
    default:
      return { headline: "候補が更新されました", resumable: false, block: CANDIDATE_UNREADABLE_RESUME_BLOCK };
  }
}

function resumeOf(code: string | null, integrationPassed: boolean): AutoPublishView["resume"] {
  if (code === "main_advanced") return null;
  // 合格済みの統合検証は再実行を受け付けない（`integration-rerun`）ので、そのまま再開する（#5784）
  if (code === "integration_environment" && !integrationPassed) return { label: "再実行して自動公開を再開する", rerun: "integration" };
  if (code === "review_unverified" || code === "review_stalled") return { label: "再実行して自動公開を再開する", rerun: "review" };
  // 失敗した検査の再実行はサーバーの再開が行う（#5797）
  if (code === "final_ci_failed") return { label: "失敗した検査を再実行して公開を続ける", rerun: null };
  return { label: "自動公開を再開する", rerun: null };
}

/**
 * 全体レビューで止まったときに添える、承知で進む道（#5709）。全体レビューは公開の必須条件ではなく（#4807）、
 * 統合検証が合格していれば公開準備の欄から結果を承知のまま公開へ進める。進めるかどうかの判定はサーバーが持つ
 */
const REVIEW_WAIVER_NOTE = "全体レビューは公開の必須条件ではないため、下の公開準備の欄で結果を承知のまま公開へ進むこともできます。";

function reviewWaiverNote(code: string | null, phase: string, verification: ReleaseVerificationSummary | null): string | null {
  if (code !== "review_unverified" && code !== "review_stalled" && code !== "review_waiver_required") return null;
  if (phase !== "review") return null;
  const integration = verification?.integration.state;
  return integration === "passed" || integration === "not_applicable" ? REVIEW_WAIVER_NOTE : null;
}

/** 全件見送りの停止で、再開しても止まり直す間は再開を出さず、先へ進める操作を案内する（#5837） */
const WAIVER_REPEAT_NOTE =
  "指摘の扱いを変えないまま再開しても同じ理由で止まるため、再開ボタンは出していません。公開するには、下の公開準備の欄の「全体レビューの結果を承知で本番公開へ進む（公開承認）」を押してください。指摘を直してから公開する場合は、扱いを「今回直す」に変えると自動公開を再開できます。";

/** 上と同じ停止で、承知で進むボタンが出せない間（#5864）。画面に無いボタンを案内しない */
const WAIVER_REPEAT_BLOCKED_NOTE =
  "指摘の扱いを変えないまま再開しても同じ理由で止まるため、再開ボタンは出していません。指摘を直してから公開する場合は、扱いを「今回直す」に変えると自動公開を再開できます。";

/** 実行先の問題の停止は合格すると自動で公開まで進む（#5784）ので、停止中でも予告して止められるようにする（#5809） */
const AUTO_RESUME_NOTE =
  "統合検証が合格すると、自動で再開して本番へ公開します（全体レビューの指摘が残る場合などは再開しません）。公開しない場合は「自動公開を止める」を押してください。";

/** 統合検証の結果待ちの間は、再実行の受け口（`review-rerun`・`integration-rerun`）が受け付けない（#5695） */
const INTEGRATION_PENDING_NOTE = "統合検証の完了後に、再実行して再開できます。";

function integrationPending(verification: ReleaseVerificationSummary | null): boolean {
  const state = verification?.integration.state;
  return state === "waiting" || state === "running";
}

/** 全自動の対象でない候補・取り消した候補はnull（従来の表示を使う） */
export function describeAutoPublishView(input: AutoPublishViewInput): AutoPublishView | null {
  const auto = input.autoPublish;
  const index = STEP_OF_PHASE[input.phase];
  if (!auto || index === undefined) return null;
  const preMerge = index <= 3;
  const completed = input.phase === "completed";
  // mainへ入った後は、全自動の停止ではなく本番反映の記録（稼働確認の停止）で表す
  const stopped = !completed && ((preMerge && !auto.active) || input.productionStopped);
  // 自動公開は動いたままでも、修正が止まっていれば人の番。「操作は不要です」と出さず手動の操作も隠さない（#5773）
  const stalledFix = !stopped && preMerge ? (input.stalledFix ?? null) : null;
  const current = describeAutoPublishDetails({
    phase: input.phase,
    running: !completed && !stopped && !stalledFix,
    importing: input.importing,
    revisions: input.revisions,
    candidateCreatedAt: input.candidateCreatedAt,
    verification: input.verification,
    finalization: input.finalization,
    productionStopReason: input.productionStopReason,
    nowMs: input.nowMs,
  });
  // 稼働確認が止まった工程は段階ではなく理由で決める（段階は`verifying_production`から戻らないため、デプロイの再実行の失敗がずれる）
  const deployStopped = isDeployStop(input.productionStopReason);
  const shown = !completed && input.productionStopped && input.productionStopReason ? (deployStopped ? 4 : 5) : index;
  const steps = AUTO_PUBLISH_STEPS.map((label, i) => ({
    label,
    state: (i < shown ? "done" : i === shown ? (stopped || stalledFix ? "failed" : "current") : "todo") as AutoPublishStepState,
    details: i === shown ? current.details : [],
    loading: i === shown && current.loading,
    elapsed: i === shown ? current.elapsed : null,
  }));
  if (completed) {
    return { mode: "completed", headline: "本番公開が完了しました", note: "本番の稼働を確かめました。", steps, hideManual: false, canStop: false, resume: null };
  }
  if (stopped) {
    const code = preMerge ? effectiveAutopilotStopCode(auto.stopCode, auto.stopReason) : null;
    // 候補の更新で止まった停止は、今の候補を記録済みのrevisionと照合して見出しと続け方を決める（#5866）
    const change = code === "candidate_changed" ? describeCandidateChange(auto.candidateUpdate ?? null) : null;
    // mainが進んだ停止・再開できない候補の更新は、段階に関係なく作り直しだけが選べる
    const fixedBlock = code === "main_advanced" ? MAIN_ADVANCED_RESUME_BLOCK : change && !change.resumable ? change.block : null;
    const block = !preMerge ? null : (fixedBlock ?? resumeBlockOf(input.phase, input.publishApproved));
    const resume = preMerge && block === null ? resumeOf(code, input.verification?.integration.state === "passed") : null;
    // 再実行を伴う再開は、統合検証の結果待ちの間は押しても受け付けられない。押せる時点まで出さない
    const rerunBlocked = resume?.rerun != null && integrationPending(input.verification);
    // 全件見送りの停止は、判断か検証が変わるまで再開できない（#5837）。検証を読むまでは分からないので出さない
    const waiverStop = code === "review_waiver_required" && input.phase === "review";
    const waiverRepeats = waiverStop && resumeRepeatsWaiverStop(input.verification);
    const waiverHidden = waiverRepeats || (waiverStop && input.verification === null);
    // 公開準備より後は、有効な公開承認が残っていなければ再開しない（`decideAutoResume`と揃える）
    const awaitsResume = code === "integration_environment" && auto.awaitsAutoResume === true && block === null;
    return {
      mode: "stopped",
      headline: preMerge
        ? (change?.headline ?? STOP_HEADLINE[code as AutopilotStopReason] ?? "自動公開を停止しました")
        : deployStopped || (!input.productionStopReason && input.phase === "deploying")
          ? "本番反映が止まっています"
          : "稼働確認が止まっています",
      note: preMerge
        ? [
            // 記録済みのrevisionへの更新は、系列の停止文（「承認した内容と違うため、自動では進めません」）より案内を優先する
            change?.resumable ? change.note : auto.stopReason,
            block,
            rerunBlocked ? INTEGRATION_PENDING_NOTE : null,
            waiverRepeats
              ? input.waiverAvailable === false
                ? WAIVER_REPEAT_BLOCKED_NOTE
                : WAIVER_REPEAT_NOTE
              : input.waiverAvailable === false
                ? null
                : reviewWaiverNote(code, input.phase, input.verification),
            awaitsResume ? AUTO_RESUME_NOTE : null,
          ]
            .filter(Boolean)
            .join(" ")
        : "下の公開準備の欄で原因を確かめて、確認をやり直してください。",
      steps,
      hideManual: false,
      canStop: awaitsResume,
      resume: rerunBlocked || waiverHidden ? null : resume,
    };
  }
  if (stalledFix) {
    return {
      mode: "stopped",
      headline: "修正が止まっています",
      note: [stalledFix.reason, `修正Issue #${stalledFix.issueNumber} か、修正の欄で確認してください。`].filter(Boolean).join(" "),
      steps,
      hideManual: false,
      canStop: true,
      resume: null,
    };
  }
  const findings = input.verification?.aiReview.state === "needs_check" ? input.verification.aiReview.findings.length : 0;
  const counts = input.verification?.aiReview.decisions?.counts ?? null;
  // 全体レビューが自動では先へ進めない状態（#5695）。巡回が次の判定（1分程度）で止めて再開の操作を出すので、
  // その間に「操作は不要です」と出し続けない。実行の失敗は修正系列が1回だけ自動で再実行するので、ここでは出さない
  const reviewBlock =
    input.phase === "review" && !input.importing && input.nowMs != null && input.verification?.aiReview.state !== "failed"
      ? reviewBlockOf(input.verification, new Date(input.nowMs))
      : null;
  // 指摘を判断し終えても進めない状態（#5828）。修正は動いていないので「修正しています」と出さない
  const decisionBlock = input.phase === "review" && !input.importing && reviewBlock === null ? reviewDecisionBlockOf(input.verification) : null;
  const [headline, note] =
    input.phase === "creating"
      ? ["候補を作成しています", "操作は不要です。作成できると検証が始まります。"]
      : input.phase === "review"
        ? input.importing
          ? ["修正を候補へ取り込んでいます", "操作は不要です。取り込むと再検証します。"]
          : reviewBlock === "review_stalled"
            ? ["全体レビューが止まっています", "結果を出さないまま止まっています。まもなく自動公開を止めて「再実行して自動公開を再開する」を出します。"]
            : reviewBlock === "review_unverified"
              ? ["全体レビューに未確認の範囲が残っています", "自動では解消できないため、まもなく自動公開を止めて「再実行して自動公開を再開する」を出します。"]
              : decisionBlock === "review_waiver_required"
                ? ["指摘をすべて修正しない判断にしました", "全体レビューの結果を承知で公開するかは人が決めます。まもなく自動公開を止めて、公開承認の案内を出します。"]
                : decisionBlock === "review_unverified"
                  ? ["全体レビューに未確認の範囲が残っています", "自動では解消できないため、まもなく自動公開を止めて「再実行して自動公開を再開する」を出します。"]
                  : findings > 0 && (counts?.undecidedBlocking ?? 0) > 0
                    ? [`指摘${findings}件の扱いを判断しています`, "操作は不要です。AIの推奨で扱いを決め、直すものがあれば修正します。"]
                    : findings > 0
                      ? [`指摘${findings}件を修正しています`, "操作は不要です。再検証に合格すると、そのまま本番へ公開します。"]
                      : ["候補を検証しています", "操作は不要です。合格すると、そのまま本番へ公開します。"]
        : input.phase === "preparing"
          ? ["最終検証をしています", "操作は不要です。合格するとmainへマージします。"]
          : input.phase === "awaiting_approval"
            ? ["mainへマージします", "操作は不要です。条件が揃うとマージします。"]
            : input.phase === "deploying"
              ? ["本番へ反映しています", "操作は不要です。反映後に稼働を確かめます。"]
              : ["本番の稼働を確認しています", "操作は不要です。"];
  // 候補ができた後からmainマージ前は、今の工程の内訳へ添える（内訳は今の工程にしか出ない。#5782）
  const extra = preMerge && index >= 1 ? (input.pullRequestDetails ?? []) : [];
  const withExtra = extra.length > 0 ? steps.map((step, i) => (i === index ? { ...step, details: [...step.details, ...extra] } : step)) : steps;
  return { mode: "running", headline, note, steps: withExtra, hideManual: preMerge, canStop: preMerge, resume: null };
}
