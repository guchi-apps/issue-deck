/**
 * 新方式の公開画面（#5867）の工程表示。**表示だけの純関数**で、公開の進め方（`decide.ts`・`advance.ts`）は変えない。
 * 色と形の約束は本番リリース工程と同じ（`release-step-state.ts`）。
 *
 * 工程の済み・未済は`step`の並び順だけでは決めない。修正だけの公開は自動修正から始まり、mainマージ後の
 * develop戻しの競合解消でも`step`が自動修正へ戻るため、並び順で決めると通っていない工程が済みになる。
 */
import { MAC_STATE_DISPLAY } from "@/lib/release-mac-display";
import type { ReleaseMacSection } from "@/lib/release-mac-verification";
import { PUBLISH_CHECK_LABELS, PUBLISH_MAC_LABEL, PUBLISH_STEP_LABELS, type PublicationView, type PublishCheckKind, type PublishStep } from "@/lib/publish-flow/types";
import type { JourneyAttention, JourneyOwner, JourneyState, JourneyTone } from "@/lib/release-step-state";

export type PublishJourneyStep = {
  key: PublishStep;
  label: string;
  state: JourneyState;
  attention: JourneyAttention | null;
  status: string | null;
  at: string | null;
  title: string | null;
};

export type PublishJourney = {
  steps: PublishJourneyStep[];
  /** いまの工程。完了・中止はnull */
  headline: { label: string; tone: JourneyTone } | null;
  note: string | null;
  owner: JourneyOwner;
  attention: JourneyAttention | null;
  next: string | null;
  checks: { key: PublishCheckKind | "mac"; label: string; state: JourneyState; status: string | null; title: string | null }[];
};

/** 工程の完了を示す出来事の種類。`advance.ts`の`moveTo`が移った先の工程名で残す */
const COMPLETED_BY: Partial<Record<PublishStep, string>> = { check: "version", version: "final", final: "release" };
/** 点検し直しの出来事。これより前の完了は、前の回の記録 */
const RECHECK_EVENT = "check";
export const STEP_EVENT_TYPES = [RECHECK_EVENT, ...Object.values(COMPLETED_BY)];

/** 工程ごとの完了時刻。記録が無い工程は入れない（推測しない） */
export function resolveStepTimes(input: {
  events: readonly { type: string; createdAt: Date }[];
  fixFinishedAt: readonly (Date | null)[];
  finishedAt: Date | null;
}): Partial<Record<PublishStep, string>> {
  const latest = (dates: readonly (Date | null)[]) =>
    dates.reduce<Date | null>((max, d) => (d && (!max || d > max) ? d : max), null);
  const of = (type: string) => latest(input.events.filter((e) => e.type === type).map((e) => e.createdAt));
  const rechecked = of(RECHECK_EVENT);
  const times: Partial<Record<PublishStep, string>> = {};
  for (const [step, type] of Object.entries(COMPLETED_BY) as [PublishStep, string][]) {
    const at = of(type);
    if (at && (!rechecked || at >= rechecked)) times[step] = at.toISOString();
  }
  const fixed = latest(input.fixFinishedAt);
  if (fixed) times.fix = fixed.toISOString();
  if (input.finishedAt) times.release = input.finishedAt.toISOString();
  return times;
}

const labelOf = (step: PublishStep) => PUBLISH_STEP_LABELS.find((s) => s.key === step)!.label;

/** 修正だけの公開は、実行順（自動修正→点検）で並べる */
function orderOf(publication: PublicationView): PublishStep[] {
  const keys = PUBLISH_STEP_LABELS.map((s) => s.key);
  return publication.kind === "hotfix" ? ["fix", "check", ...keys.filter((k) => k !== "fix" && k !== "check")] : keys;
}

type Current = {
  step: PublishStep;
  state: JourneyState;
  attention: JourneyAttention | null;
  owner: JourneyOwner;
  label: string;
  short: string;
  next: string;
};

function currentOf(p: PublicationView): Current | null {
  if (p.status === "done" || p.status === "cancelled") return null;
  // 「デプロイ失敗」の質問が開いたまま進行中なのは、デプロイの再実行中（また失敗すれば「あなたの番」へ戻る）。
  // 戻すデプロイの起動を確かめられていない間は、失敗のまま出す
  const redeploying = p.question?.kind === "deploy_failed" && p.status === "running" && !p.rollbackUnconfirmed;
  if (redeploying) {
    return {
      step: "release",
      state: "running",
      attention: null,
      owner: "auto",
      label: "本番反映を再実行中",
      short: "再実行中",
      next: "成功を確認すると先へ進みます。また失敗した場合は、どうするかの回答を待ちます",
    };
  }
  if (p.question?.kind === "deploy_failed") {
    return {
      step: "release",
      state: "failed",
      attention: null,
      owner: "user",
      label: "本番反映が失敗",
      short: "失敗",
      next: "回答すると、その内容で続けます",
    };
  }
  // 照合の無いrepoで、本番の稼働を利用者に確かめてもらう（#6416）
  if (p.question?.kind === "verify_production" && p.status === "your_turn") {
    return {
      step: "release",
      state: "user",
      attention: "decision",
      owner: "user",
      label: "本番の稼働確認待ち",
      short: "確認待ち",
      next: "本番で動いていると回答すると、公開を完了します",
    };
  }
  const step: PublishStep = p.merged ? "release" : p.step;
  const syncing = p.merged && p.step === "fix";

  if (p.status === "running") {
    const base = { step, attention: null, owner: "auto" as const };
    if (p.question?.kind === "manual") {
      return { ...base, state: "running", label: "公開前の確認を実行中", short: "確認中", next: "終わりしだい公開を続けます" };
    }
    if (syncing) return { ...base, state: "fixing", label: "developへ戻すコンフリクトを解消中", short: "解消中", next: "解消したら公開が完了します" };
    if (p.rollbackTag) {
      return { ...base, state: "running", label: "前の版へ戻しています", short: "戻し中", next: "戻せたことを確認すると、この公開は中止になります" };
    }
    if (step === "fix") {
      const rounds = p.fix.rounds > 0 ? `${p.fix.rounds}/${p.fix.maxRounds}回` : null;
      return {
        ...base,
        state: "fixing",
        label: `自動修正中${rounds ? `（${rounds}）` : ""}`,
        short: rounds ?? "修正中",
        next: "直したら点検し直し、合格すれば版上げへ進みます",
      };
    }
    const running = {
      check: ["点検中", "点検に合格すると版上げへ進みます"],
      version: ["版上げ中", "版が上がると最終確認へ進みます"],
      final: ["最終確認中", "確認が通るとmainへマージし、本番反映へ進みます"],
      release: ["本番反映中", "本番反映を確認すると完了です"],
    }[step];
    return { ...base, state: "running", label: running[0], short: "実行中", next: running[1] };
  }

  const base = { step, owner: "user" as const };
  if (p.needsConfirm) {
    return {
      ...base,
      state: "user",
      attention: "approval",
      label: "マージ前の確認待ち",
      short: "確認待ち",
      next: "確認すると、mainへマージして本番反映へ進みます",
    };
  }
  if (p.question) {
    const manual = p.question.kind === "manual";
    return {
      ...base,
      state: "user",
      attention: "decision",
      label: manual ? "あなたの操作が必要" : `${labelOf(step)}で判断待ち`,
      short: manual ? "操作待ち" : "判断待ち",
      next: manual ? "作業が終わると公開を続けます" : "回答すると公開を続けます",
    };
  }
  return {
    ...base,
    state: "failed",
    attention: null,
    label: `${labelOf(step)}で止まっています`,
    short: "停止",
    next: stoppedNext(p),
  };
}

function stoppedNext(p: PublicationView): string {
  if (p.autoResume) return p.merged ? "原因が解消すると自動で続きます" : "原因が解消すると自動で続きます。続けない場合は中止できます";
  return p.merged ? "自動では続きません。理由を確認して対応してください" : "自動では続きません。理由を確認して対応するか、中止してください";
}

function noteOf(p: PublicationView): string | null {
  if (p.rollbackTag && p.rollbackUnconfirmed) {
    return `前の版${p.rollbackTag}へ戻すデプロイの起動を確認しています。起動していなければ数分後にもう一度選べます`;
  }
  if (p.rollbackTag && p.status === "running") return `前の版${p.rollbackTag}へ戻すデプロイを見届けています`;
  // 手作業は、何の操作がなぜ必要かを理由に持つ（#6838）
  if (p.question?.kind === "manual") return p.status === "running" || p.reason === p.question.question ? null : p.reason;
  // 質問の本文は質問フォームが出す
  return p.question ? null : p.reason;
}

const STEP_ORDER_AFTER_CHECK: readonly PublishStep[] = ["version", "final", "release"];

function pastState(p: PublicationView, step: PublishStep): JourneyState {
  const finished = p.status === "done";
  const checked = finished || p.merged || STEP_ORDER_AFTER_CHECK.includes(p.step);
  switch (step) {
    case "check":
      return checked ? "done" : "todo";
    case "fix":
      return p.fixApplied ? "done" : checked ? "skipped" : "todo";
    case "version":
      return finished || p.merged || p.step === "final" || p.step === "release" ? "done" : "todo";
    case "final":
      return finished || p.merged || p.step === "release" ? "done" : "todo";
    case "release":
      return finished ? "done" : "todo";
  }
}

const CHECK_ORDER = Object.keys(PUBLISH_CHECK_LABELS) as PublishCheckKind[];

function checkChips(p: PublicationView, current: Current | null): PublishJourney["checks"] {
  if (!current || p.merged) return [];
  const fixing = current.state === "fixing";
  const chips = [...p.checks]
    .sort((a, b) => CHECK_ORDER.indexOf(a.kind) - CHECK_ORDER.indexOf(b.kind))
    .map((c) => {
      const label = PUBLISH_CHECK_LABELS[c.kind];
      const [state, status]: [JourneyState, string | null] =
        c.state === "passed"
          ? ["done", null]
          : c.state === "waiting"
            ? ["waiting", `${label} 実行中`]
            : fixing
              ? ["fixing", `${label} 修正中`]
              : ["failed", `${label}が失敗`];
      return { key: c.kind, label, state, status, title: c.message };
    });
  return p.mac ? [...chips, macChip(p.mac)] : chips;
}

const MAC_JOURNEY_STATE: Record<ReleaseMacSection["state"], JourneyState> = {
  passed: "done",
  failed: "failed",
  running: "running",
  not_applicable: "skipped",
  // 成功・対象外に見せない（#6066）
  needs_setup: "unknown",
  not_recorded: "unknown",
  invalidated: "unknown",
};

/** Mac検証のチップ。表示専用で、点検の合否には入らない */
function macChip(mac: ReleaseMacSection): PublishJourney["checks"][number] {
  const state = MAC_JOURNEY_STATE[mac.state];
  const text = MAC_STATE_DISPLAY[mac.state].state;
  const title = [text, mac.reason].filter(Boolean).join("：");
  return { key: "mac", label: PUBLISH_MAC_LABEL, state, status: `${PUBLISH_MAC_LABEL} ${text}`, title };
}

export function buildPublishJourney(p: PublicationView): PublishJourney {
  const current = currentOf(p);
  const steps = orderOf(p).map((key): PublishJourneyStep => {
    const isCurrent = current?.step === key;
    const state = isCurrent ? current.state : pastState(p, key);
    return {
      key,
      label: labelOf(key),
      state,
      attention: isCurrent ? current.attention : null,
      status: isCurrent ? current.short : null,
      at: state === "done" ? (p.stepTimes[key] ?? null) : null,
      title: null,
    };
  });
  return {
    steps,
    headline: current ? { label: current.label, tone: current.state as JourneyTone } : null,
    note: current ? noteOf(p) : null,
    owner: current?.owner ?? "none",
    attention: current?.attention ?? null,
    next: current?.next ?? null,
    checks: checkChips(p, current),
  };
}
