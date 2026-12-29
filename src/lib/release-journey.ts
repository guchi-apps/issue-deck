import { releaseMergeTargetLabel, type ReleaseMergeTarget } from "@/lib/github/release-button-status";
import { isReleaseCandidateHeadRef, legacyReleaseVersionOf } from "@/lib/release-branch";
import { resolveReleaseStageBadges, type ReleaseStageBadge } from "@/lib/release-stage-badges";
import {
  JOURNEY_STATE_TEXT,
  type JourneyAttention,
  type JourneyOwner,
  type JourneyState,
  type JourneyTone,
} from "@/lib/release-step-state";
import type { BranchFlowDeployState } from "@/types/branch-flow";
import type { PullRequestSummary } from "@/types/pull-request";

/**
 * 「公開する」（`publish-flow/`）を使わないリポジトリの、本番リリースの工程（#5076・#6550）。
 * develop→mainのPRを人がマージする経路だけを扱い、ブランチ画面が読む
 * （本番マージ待ちのPushは`notifications/release-merge-push.ts`が`isWaitingUserMerge`で別に判定する）。
 * 「公開する」の進み具合は公開の記録（`Publication`）が持つので、ここでは扱わない。
 *
 * 区切りは固定の4つ: 作成→検証（CI）→mainマージ→本番反映。
 * **根拠が取れない区切りは推測で済みにしない。** CIを読めなかった区切りは「取得不能」にし、済みに数えない。
 */
export type JourneyStepKey = "create" | "verify" | "merge" | "deploy";

export type { JourneyAttention, JourneyOwner, JourneyState, JourneyTone };
export { JOURNEY_STATE_TEXT };

export type JourneyStep = {
  key: JourneyStepKey;
  label: string;
  state: JourneyState;
  /** 動いている・止まっているときの文言（「CI実行中」など）。済み・まだ・対象外ではnull */
  status: string | null;
  /** ホバー・読み上げ用の補足 */
  title: string | null;
};

export type ReleaseJourney = {
  /** PRの版（過去の`release-main/v1.17.13`なら`v1.17.13`）。分からなければnull */
  candidateLabel: string | null;
  /** 公開した版（`v`なし。#5788）。mainマージ後は「次のリリース」の束が無いのでここを読む。分からなければnull */
  version: string | null;
  steps: JourneyStep[];
  /** 済みの区切りの数（取得不能・対象外は数えない） */
  done: number;
  /** 対象外を除いた区切りの数 */
  total: number;
  /** いまの工程の1つ。失敗＞人の番＞取得不能＞実行中＞自動処理待ちの順で選ぶ。全て済み・まだならnull */
  headline: { key: JourneyStepKey; label: string; tone: JourneyTone; title: string | null } | null;
  /** いまの担当。人の番・失敗は`user`、自動で進むものは`auto`、取得不能・何も動いていないときは`none` */
  owner: JourneyOwner;
  /** 見出しが人の番（`user`）のときの内訳。それ以外はnull */
  attention: JourneyAttention | null;
  /** 見出しに選ばれなかった、動いている・止まっている工程の文言（並行して進むものを隠さない） */
  others: string[];
};

export const JOURNEY_STEP_LABEL: Record<JourneyStepKey, string> = {
  create: "作成",
  verify: "検証",
  merge: "mainマージ",
  deploy: "本番反映",
};

const ORDER: JourneyStepKey[] = ["create", "verify", "merge", "deploy"];

const TONE_RANK: Record<JourneyTone, number> = { failed: 0, user: 1, fixing: 2, unknown: 3, running: 4, waiting: 5 };

type JourneyPullRequest = Pick<
  PullRequestSummary,
  "state" | "merged" | "baseRef" | "headRef" | "ciState" | "ciChecks" | "mergeJudgement"
> & { draft?: boolean };

type Draft = { state: JourneyState; status: string | null; title: string | null };

const draft = (state: JourneyState, status: string | null = null, title: string | null = null): Draft => ({ state, status, title });

function deployDraft(deploy: BranchFlowDeployState): Draft {
  switch (deploy.kind) {
    case "success":
      return draft("done");
    case "running":
      return draft("running", deploy.autoRetried ? "自動で再デプロイ中" : "本番反映中");
    case "waiting":
      return draft("waiting", "デプロイ待ち");
    case "failure":
      return draft("failed", deploy.autoRetried ? "再デプロイも失敗" : "デプロイ失敗");
  }
}

/** 検証の区切り（CIと、自動マージ可否の判定） */
function verifyDraft(candidate: JourneyPullRequest): Draft {
  if (candidate.ciState === "failure") return draft("failed", "CIが失敗");
  if (candidate.ciState === "unknown") {
    // draftのPRはチェックを読まない（#4916）。未取得を「取得不能」にせず対象外として出す
    return candidate.draft === true
      ? draft("skipped", null, "ドラフトの間はCIの結果を読みません")
      : draft("unknown", "CIの状態を取得できません");
  }
  // 動いている検証の文言は工程バッジ（#4602）に揃える。CIが済んでいても、自動マージ可否の判定が走っている間は
  // 判定中として出す（#2326）
  const badges = resolveReleaseStageBadges({
    bumpPullRequest: null,
    candidatePullRequest: { ...candidate, state: "open" },
  }).filter((badge) => badge.key === "candidate-ci" || badge.key === "candidate-judgement");
  const badge = badges.find((b) => b.running) ?? badges[0];
  if (badge) return badgeDraft(badge);
  return candidate.ciState === "success" ? draft("done") : draft("running", "CI実行中");
}

function badgeDraft(badge: ReleaseStageBadge): Draft {
  return draft(badge.running ? "running" : "waiting", badge.label, badge.title);
}

/** バンプPR（版上げのPR）の区切り */
function bumpDraft(bump: JourneyPullRequest, mergeTarget: ReleaseMergeTarget | null): Draft {
  if (bump.ciState === "failure") return draft("failed", "版番号更新のCI失敗");
  if (mergeTarget === "develop") return draft("user", releaseMergeTargetLabel("develop"));
  const badge = resolveReleaseStageBadges({ bumpPullRequest: { ...bump, state: "open" }, candidatePullRequest: null })[0];
  return badge ? badgeDraft(badge) : draft("running", "版番号を更新中");
}

/**
 * 工程を組み立てる。リリースが動いていない（開いたバンプPR・develop→mainのPR・進行中のデプロイが無い）ときはnull。
 */
export function resolveReleaseJourney({
  bumpPullRequest,
  candidatePullRequest,
  mergeTarget,
  deploy,
}: {
  bumpPullRequest: JourneyPullRequest | null;
  candidatePullRequest: JourneyPullRequest | null;
  /** 人のマージ待ち（`resolveReleaseMergeTarget`の結果） */
  mergeTarget: ReleaseMergeTarget | null;
  /** いちばん新しくmainへ入ったリリースのデプロイ状態 */
  deploy: BranchFlowDeployState | null;
}): ReleaseJourney | null {
  const bump = bumpPullRequest?.state === "open" ? bumpPullRequest : null;
  const candidate = candidatePullRequest?.state === "open" ? candidatePullRequest : null;
  const liveDeploy = deploy && !deploy.manual ? deploy : null;

  const d: Record<JourneyStepKey, Draft> = {
    create: draft("todo"),
    verify: draft("todo"),
    merge: draft("todo"),
    deploy: draft("todo"),
  };
  if (bump || candidate) {
    d.create = bump ? bumpDraft(bump, mergeTarget) : draft("done");
    if (candidate) d.verify = verifyDraft(candidate);
    if (candidate?.merged) d.merge = draft("done");
    else if (mergeTarget === "main") d.merge = draft("user", releaseMergeTargetLabel("main"));
    // 旧方式のリリースPRはマージAPIが拒む（`legacy_release_pr`）ので、マージではなく閉じる操作を案内する
    else if (candidate && isReleaseCandidateHeadRef(candidate.headRef)) {
      d.merge = draft("user", "旧方式のPRを閉じてください", "旧方式のリリースPRはマージできません。PRを閉じて、公開の画面の「公開する」から公開してください");
    }
  } else if (liveDeploy && liveDeploy.kind !== "success") {
    // マージ済みでデプロイだけが残っている版。mainへ入った版はそこまでの工程を通っている
    for (const key of ["create", "verify", "merge"] as const) d[key] = draft("done");
    d.deploy = deployDraft(liveDeploy);
  } else {
    return null;
  }

  const steps: JourneyStep[] = ORDER.map((key) => ({ key, label: JOURNEY_STEP_LABEL[key], ...d[key] }));
  const active = steps
    .filter((step): step is JourneyStep & { state: JourneyTone; status: string } => step.status !== null && step.state in TONE_RANK)
    // 同じ重さなら工程の順を保つ（sortは安定）
    .sort((a, b) => TONE_RANK[a.state] - TONE_RANK[b.state]);
  const [first, ...rest] = active;
  const headline = first ? { key: first.key, label: first.status, tone: first.state, title: first.title } : null;
  return {
    candidateLabel: candidate ? legacyReleaseVersionOf(candidate.headRef) : null,
    version: null,
    steps,
    done: steps.filter((step) => step.state === "done").length,
    total: steps.filter((step) => step.state !== "skipped").length,
    headline,
    owner: ownerOf(headline?.tone ?? null),
    attention: headline?.tone === "user" ? "approval" : null,
    others: rest.map((step) => step.status),
  };
}

function ownerOf(tone: JourneyTone | null): JourneyOwner {
  if (tone === "user" || tone === "failed") return "user";
  if (tone === "running" || tone === "waiting" || tone === "fixing") return "auto";
  return "none";
}

/** 工程がmainマージまで済んでいるか（本番反映中。#5788） */
export function isReleaseJourneyMerged(journey: ReleaseJourney): boolean {
  return journey.steps.some((step) => step.key === "merge" && step.state === "done");
}

/** 要対応件数（ヘッダー・タブ・通知）に数えるか。工程の担当が人のときだけ */
export function isReleaseJourneyNeedingUser(journey: ReleaseJourney | null): boolean {
  return journey?.owner === "user";
}
