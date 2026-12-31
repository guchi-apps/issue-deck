/**
 * 新方式の公開フロー（#5713）の「次の1手」。**IOを持たない純関数だけを置く。** 観測と実行は`advance.ts`。
 *
 * 迷ったら公開しない: 分からない値（CI状態・mergeable・版）は待ち、失敗と確定したものは理由を付けて止める。
 */
import { categorizeChangedFile, isIosVersionLinesOnlyPatch } from "@/lib/release-version-files";
import { isReleaseHeadRef } from "@/lib/publish-flow/branch";
import type { ExternalDeployResult } from "@/lib/publish-flow/external-deploy";
import { type PublishCheckKind, type PublishCheckState, VERSION_TAG_CHECK_NAME } from "@/lib/publish-flow/types";
import type { ReleaseVerificationView } from "@/lib/release-merge-gate";
import { compareVersions } from "@/lib/semver-bump";

export type CheckResult = {
  kind: PublishCheckKind;
  state: PublishCheckState;
  message: string | null;
  /** 失敗の出力。画面の点検結果には出さず、自動修正の指示と質問の本文にだけ添える（#6306） */
  detail?: string;
  /** 失敗の指摘の識別子。前の自動修正が対象にしたものと同じかを見分ける（#6705） */
  keys?: string[];
};

const passed = (kind: PublishCheckKind): CheckResult => ({ kind, state: "passed", message: null });
const waiting = (kind: PublishCheckKind, message: string | null = null): CheckResult => ({ kind, state: "waiting", message });
const failed = (kind: PublishCheckKind, message: string): CheckResult => ({ kind, state: "failed", message });

export function judgeConflict(mergeable: boolean | null): CheckResult {
  if (mergeable === null) return waiting("conflict", "GitHubが判定中です");
  return mergeable ? passed("conflict") : failed("conflict", "mainとコンフリクトしています");
}

export type CiCheckObservation = { name: string; status: string; conclusion: string | null };

export function judgeCi(
  checks: readonly CiCheckObservation[],
  options: {
    beforeVersionBump: boolean;
    /** mainの必須チェックのうち、このheadでまだ成功していない名前。取得できなければnull */
    unmetRequired: readonly string[] | null;
  },
): CheckResult {
  const targets = checks.filter((c) => !(options.beforeVersionBump && c.name === VERSION_TAG_CHECK_NAME));
  if (targets.length === 0) return waiting("ci", "CIの開始を待っています");
  const bad = targets.filter((c) => c.status === "completed" && !["success", "skipped", "neutral"].includes(c.conclusion ?? ""));
  if (bad.length > 0) {
    const names = [...new Set(bad.map((c) => c.name))];
    return { ...failed("ci", `CIが失敗しています: ${names.join("、")}`), keys: names.map((n) => `ci:${n}`) };
  }
  if (targets.some((c) => c.status !== "completed")) return waiting("ci");
  // 現れたチェックだけを見ると、まだ作られていないチェックを成功と読み違える
  const unmet = options.unmetRequired?.filter((name) => !(options.beforeVersionBump && name === VERSION_TAG_CHECK_NAME));
  if (unmet === undefined) return waiting("ci", "必須チェックを確認できません");
  return unmet.length > 0 ? waiting("ci", `必須チェックを待っています: ${unmet.join("、")}`) : passed("ci");
}

/**
 * 統合検証・全体レビューの記録を点検結果へ読み替える。`stalled`はジョブが終わったのに記録が待ちのままの状態
 * （期限切れなど）で、待ち続けずに止める。要確認（止める指摘・未確認範囲）は指摘ありとして止める。
 * `output`は失敗の出力で、`message`（失敗したコマンド名）だけでは直せないので`detail`に残す（#6306）
 */
export function judgeVerification(
  kind: "integration" | "ai_review",
  view: ReleaseVerificationView | undefined,
  input: { message: string | null; stalled: boolean; output?: string | null },
): CheckResult {
  const label = kind === "integration" ? "統合ビルド" : "全体レビュー";
  const withOutput = (result: CheckResult): CheckResult => {
    // 統合ビルドは失敗の1行目（失敗したコマンド名）で見分ける。全体レビューは指摘ごとに呼び出し側が付ける
    const keyed = kind === "integration" ? { ...result, keys: [`integration:${(result.message ?? "").split("\n")[0]}`] } : result;
    return input.output && input.output !== result.message ? { ...keyed, detail: clipOutput(input.output) } : keyed;
  };
  switch (view?.state) {
    case "passed":
    case "not_applicable":
      return passed(kind);
    case "failed":
      return withOutput(failed(kind, input.message ?? `${label}が失敗しました`));
    case "needs_check":
      return withOutput(failed(kind, view.reason ?? input.message ?? `${label}に指摘があります`));
    default:
      return input.stalled ? failed(kind, `${label}の結果が届きませんでした（ジョブが終了しています）`) : waiting(kind);
  }
}

/** DBの`TEXT`列（64KiB）に収まるよう中ほどを省く。失敗は先頭（失敗テスト）と末尾に出るので両端を残す */
function clipOutput(output: string): string {
  return output.length <= 8000 ? output : `${output.slice(0, 5000)}\n…（中略）…\n${output.slice(-3000)}`;
}

export function judgePrerequisites(reasons: readonly string[]): CheckResult {
  return reasons.length === 0 ? passed("prerequisites") : failed("prerequisites", reasons.join("\n"));
}

export type Verdict = { kind: "pass" } | { kind: "wait" } | { kind: "stop"; reason: string };

/** 点検全体の結論。**1つでも失敗したら、他の完了を待たずに止める** */
export function summarizeChecks(results: readonly CheckResult[]): Verdict {
  const bad = results.filter((r) => r.state === "failed");
  if (bad.length > 0) return { kind: "stop", reason: bad.map((r) => r.message).join("\n") };
  return results.some((r) => r.state === "waiting") ? { kind: "wait" } : { kind: "pass" };
}

/** 版上げ後に許す差分は、版ファイル・更新履歴と、iOS設定の版番号行の書き換えだけ */
export function isVersionOnlyDiff(
  files: readonly string[],
  patches: Readonly<Record<string, string>>,
  version: string,
  versionFile = "package.json",
): boolean {
  if (!files.includes(versionFile)) return false;
  return files.every((path) => {
    const category = categorizeChangedFile(path, { versionFile });
    if (category === "version" || category === "changelog") return true;
    return category === "ios_version" && isIosVersionLinesOnlyPatch(patches[path], version);
  });
}

export type VersionRun = { status: string; conclusion: string | null } | null;

export type VersionStepInput = {
  headVersion: string | null;
  mainVersion: string | null;
  /** mainに版ファイル自体が無い（初回公開。#6427）。あるのに読めない場合はfalse */
  mainVersionFileMissing: boolean;
  /** `headVersion`のタグが既にあるか */
  headTagExists: boolean;
  /** このheadに対して版上げを起動した時刻。未起動はnull */
  requestedAt: Date | null;
  run: VersionRun;
  now: Date;
};

export type VersionStep =
  | { kind: "already_bumped"; version: string }
  | { kind: "dispatch" }
  | { kind: "wait" }
  | { kind: "stop"; reason: string };

/** workflowの起動が一覧に現れる・pushが反映されるまで待つ時間 */
export const VERSION_RUN_GRACE_MS = 10 * 60_000;

export function decideVersionStep(input: VersionStepInput): VersionStep {
  const { headVersion, mainVersion } = input;
  if (!headVersion) return { kind: "stop", reason: "developの版を読めません。版ファイルにx.y.z形式の版を入れてから公開し直してください" };
  if (!mainVersion) {
    // mainに版ファイルが無いのは初回公開だけ。developの版をそのまま最初の版にする（版上げworkflowはmainの版が要る。#6424）
    if (input.mainVersionFileMissing && !input.headTagExists) return { kind: "already_bumped", version: headVersion };
    return { kind: "stop", reason: "mainの版を読めません。版ファイルの版をx.y.z形式にしてから公開し直してください" };
  }
  // mainの版より新しく未公開の版なら、そのまま使う（mainを取り込んで点検し直した後など）
  if ((compareVersions(headVersion, mainVersion) ?? 0) > 0 && !input.headTagExists) return { kind: "already_bumped", version: headVersion };
  if (!input.requestedAt) return { kind: "dispatch" };
  const expired = input.now.getTime() - input.requestedAt.getTime() > VERSION_RUN_GRACE_MS;
  if (!input.run) return expired ? { kind: "stop", reason: "版上げのworkflowが起動していません" } : { kind: "wait" };
  if (input.run.status !== "completed") return { kind: "wait" };
  if (input.run.conclusion !== "success") return { kind: "stop", reason: "版上げのworkflowが失敗しました。GitHub Actionsの実行ログを確認してください" };
  return expired ? { kind: "stop", reason: "版上げは成功しましたが、リリースブランチに版のコミットがありません" } : { kind: "wait" };
}

export type FinalStep = { kind: "merge" } | { kind: "wait" } | { kind: "stop"; reason: string };

/** 最終確認はコンフリクトとCIだけ（#5712） */
export function decideFinalStep(input: { results: readonly CheckResult[] }): FinalStep {
  const verdict = summarizeChecks(input.results);
  if (verdict.kind !== "pass") return verdict;
  return { kind: "merge" };
}

export type ReleaseStep =
  | { kind: "verified" }
  | { kind: "wait" }
  | { kind: "stop"; reason: string }
  /** デプロイか稼働確認が失敗した。直すか前の版へ戻すかを聞く（#5715） */
  | { kind: "failed"; reason: string }
  /** デプロイは成功したが、deploy.ymlに稼働版の照合が無い。本番で動いているかを利用者に聞く（#6416） */
  | { kind: "ask_verify" };

/**
 * 稼働確認はdeploy.ymlの版照合ステップの成功で行う。照合を持たないworkflowは確認済みにせず、デプロイの
 * 成功を見届けてから、登録した配備の結果（#6501）か利用者の回答で確かめる（#6416。以前は理由だけを出して止まり、画面から次へ進めなかった）。
 * deploy.ymlが無いアプリは、登録した確かめ方（`manual-release.ts`。#6426）に従う
 */
export function decideDeployStep(input: {
  hasDeployWorkflow: boolean;
  hasVersionCheckWorkflow: boolean;
  run: { status: string; conclusion: string | null } | null;
  versionCheckPassed: boolean;
  /** deploy.ymlの外で配備するアプリの結果（`external-deploy.ts`。#6501）。登録が無ければnull */
  external?: ExternalDeployResult | null;
  /** deploy.ymlが無いアプリの確かめ方。登録が無ければnull */
  noDeploy?: { failedReason: string } | null;
  /** deploy.ymlが無いアプリの観測。`run`は登録した`workflow`の実行を渡す */
  releasePublished?: boolean;
}): ReleaseStep {
  if (!input.hasDeployWorkflow) {
    if (!input.noDeploy) return { kind: "stop", reason: "deploy.ymlが無いため、稼働確認ができません" };
    if (!input.run || input.run.status !== "completed") return { kind: "wait" };
    if (input.run.conclusion !== "success") return { kind: "failed", reason: input.noDeploy.failedReason };
    return input.releasePublished ? { kind: "verified" } : { kind: "failed", reason: "実行は成功しましたが、この版のReleaseの公開を確認できませんでした" };
  }
  if (!input.run || input.run.status !== "completed") return { kind: "wait" };
  if (input.run.conclusion !== "success") return { kind: "failed", reason: "本番デプロイが失敗しました" };
  if (!input.hasVersionCheckWorkflow) {
    // 配備の結果が届かないときだけ利用者に聞く
    return !input.external || input.external.kind === "expired" ? { kind: "ask_verify" } : input.external;
  }
  return input.versionCheckPassed ? { kind: "verified" } : { kind: "failed", reason: "デプロイは成功しましたが、稼働版の照合を確認できませんでした" };
}

const MERGE_SUBJECT = /^Merge pull request #(\d+) from [^/\s]+\/(\S+)/;

/** 公開に含まれるが、画面の「公開するPR」には出さないリリース用ブランチのPR番号（#5904） */
export function parseSystemPullRequests(messages: readonly string[]): number[] {
  const numbers = messages.flatMap((message) => {
    const merge = MERGE_SUBJECT.exec(message);
    return merge && isReleaseHeadRef(merge[2]) ? [Number(merge[1])] : [];
  });
  return [...new Set(numbers)].sort((a, b) => a - b);
}

/**
 * 公開の「公開するPR」に出る作業PR（#6229）。`parsePublishContents`の`pullRequests`から
 * `parseSystemPullRequests`を除いたものと同じ集合で、自動公開の件数もこれで数える（画面と発火の数を揃える）。
 * `mergedAt`はマージコミットの時刻（取れなければnull）
 */
export function publishWorkPullRequests(
  commits: readonly { message: string; committedAt: string | null }[],
): { number: number; mergedAt: string | null; issueNumber: number | null }[] {
  const messages = commits.map((commit) => commit.message);
  const system = new Set(parseSystemPullRequests(messages));
  const work = new Set(parsePublishContents(messages).pullRequests.filter((number) => !system.has(number)));
  const mergedAt = new Map<number, string | null>();
  const issueNumber = new Map<number, number>();
  for (const commit of commits) {
    const merge = MERGE_SUBJECT.exec(commit.message);
    if (!merge) continue;
    const number = Number(merge[1]);
    if (work.has(number) && !mergedAt.has(number)) mergedAt.set(number, commit.committedAt);
    // 作業Issueはブランチ名`issue-<番号>`から読む（自動公開の「公開を進める」判定のラベル引き。#6252）
    const issue = /^issue-(\d+)$/.exec(merge[2]);
    if (work.has(number) && issue && !issueNumber.has(number)) issueNumber.set(number, Number(issue[1]));
  }
  return [...work]
    .sort((a, b) => a - b)
    .map((number) => ({ number, mergedAt: mergedAt.get(number) ?? null, issueNumber: issueNumber.get(number) ?? null }));
}

/** 公開に含む変更を、mainに無いコミットの件名から拾う。作業Issueはブランチ名`issue-<番号>`から読む */
export function parsePublishContents(messages: readonly string[]): { pullRequests: number[]; issues: number[] } {
  const pullRequests = new Set<number>();
  const issues = new Set<number>();
  for (const message of messages) {
    const merge = MERGE_SUBJECT.exec(message);
    if (!merge) continue;
    pullRequests.add(Number(merge[1]));
    const issue = /^issue-(\d+)$/.exec(merge[2]);
    if (issue) issues.add(Number(issue[1]));
  }
  const ascending = (a: number, b: number) => a - b;
  return { pullRequests: [...pullRequests].sort(ascending), issues: [...issues].sort(ascending) };
}
