/**
 * 新方式の公開フロー（#5713）の名前と対象。画面・サーバーの両方から読むので、依存は定数だけのモジュールに限る。
 *
 * リリースブランチは`release/<番号>`。バンプPRの`release/vX.Y.Z`・旧候補の`release-rc/<番号>`・
 * `release-main/v*`とは重ならない（旧方式の判定・巡回に拾わせないため）。
 */

import { RELEASE_PRODUCTION_SUSPENSIONS, RELEASE_VERIFICATION_EXCLUSIONS } from "@/lib/release-verification-config";

/**
 * 公開の対象外にするリポジトリ（#6427）。**対象は列挙せず、対象外だけを持つ**——新しく立ち上げた
 * リポジトリは一覧へ足さなくても公開できる。公開には版上げcaller（`release-flow-version.yml`）と
 * 参照タグが要り、揃っていなければ開始を拒む（`checkPublishReadiness`）。
 *
 * リリース経路の無いリポジトリはリリース検証の台帳の除外（`RELEASE_VERIFICATION_EXCLUSIONS`）、公開を停止した
 * リポジトリは公開停止の台帳（`RELEASE_PRODUCTION_SUSPENSIONS`）をそのまま使う
 */
const PUBLISH_FLOW_UNSUPPORTED_REPOSITORIES: readonly string[] = [
  ...Object.keys(RELEASE_VERIFICATION_EXCLUSIONS),
  ...Object.keys(RELEASE_PRODUCTION_SUSPENSIONS),
];

export function supportsPublishFlow(repositoryFullName: string): boolean {
  return repositoryFullName.startsWith("guchi-apps/") && !PUBLISH_FLOW_UNSUPPORTED_REPOSITORIES.includes(repositoryFullName);
}

/**
 * 公開画面で1件を開く一度きりの指定（#5970）。画面が読んだらURLから消す。
 *
 * 左メニューの絞り込み（`repos`）は使わない。`repos`に入ったリポジトリは一覧の先頭へ寄り（#1750）、
 * URLに残る間は並びが変わったままになるため、リンクから来ただけで名前順が崩れていた
 */
export const PUBLISH_SCREEN_FOCUS_PARAM = "flowrepo";

/**
 * 公開画面（#5715。旧「ブランチ」画面）でこのリポジトリを開くURL。PCは`pane`、スマホは`mscreen`で
 * 同じ画面を開き、`flowrepo`でそのリポジトリを開いた状態にする（並び順・絞り込みは変えない）。通知の遷移先にも使う
 */
export function publishScreenHref(repositoryFullName: string): string {
  return `/dashboard?pane=flow&mscreen=flow&${PUBLISH_SCREEN_FOCUS_PARAM}=${encodeURIComponent(repositoryFullName)}`;
}

export function publishBranchName(sequence: number): string {
  return `release/${sequence}`;
}

export function isPublishBranch(headRef: string): boolean {
  return /^release\/\d+$/.test(headRef);
}

/** 版上げ・同期・旧候補などリリース用のブランチ。利用者の「変更」には数えない（#5904） */
export function isReleaseHeadRef(headRef: string): boolean {
  return /^release(-main|-rc|-sync)?\//.test(headRef);
}

/** 公開PR（`release/<番号>`→main）のタイトルの接頭辞。通常公開とhotfix（#5715）で分ける */
export const PUBLISH_PULL_REQUEST_TITLE_PREFIX = "リリース: ";
export const HOTFIX_PUBLISH_PULL_REQUEST_TITLE_PREFIX = "本番の修正: ";

export function publishPullRequestTitle(kind: "hotfix" | string, branch: string): string {
  return `${kind === "hotfix" ? HOTFIX_PUBLISH_PULL_REQUEST_TITLE_PREFIX : PUBLISH_PULL_REQUEST_TITLE_PREFIX}${branch}`;
}

/**
 * 新方式の公開PR（`release/<番号>`→main）か。通常公開・hotfixの両方。
 * 対象外のリポジトリの`release/<数字>`は公開の工程が見ないので、公開PRとして扱わない（#5922）
 */
export function isPublishPullRequest(pullRequest: { repositoryFullName: string; baseRef: string; headRef: string }): boolean {
  return supportsPublishFlow(pullRequest.repositoryFullName) && pullRequest.baseRef === "main" && isPublishBranch(pullRequest.headRef);
}

/**
 * 修正だけの公開（hotfix）のPRか。hotfixはmainの先端から切るのでdevelopの作業を運ばない（#5901）。
 * 判定はissue-deckが付けるタイトルの接頭辞（`publishPullRequestTitle`）で行う
 */
export function isHotfixPublishPullRequest(pullRequest: {
  repositoryFullName: string;
  baseRef: string;
  headRef: string;
  title: string;
}): boolean {
  return isPublishPullRequest(pullRequest) && pullRequest.title.startsWith(HOTFIX_PUBLISH_PULL_REQUEST_TITLE_PREFIX);
}

/** 公開で外した変更をdevelopへ戻すPRのタイトル（`fix.ts`が作る）。戻った時点を引くのにも使う */
export function publishReapplyTitle(branch: string): string {
  return `公開で外した変更をdevelopへ戻す（${branch}）`;
}

/** 取り込み済みの「変更を外す」修正の指示文（`fix.ts`が`#番号`で並べる）から、外したPRを読む */
export function readDroppedPullRequests(fixes: readonly { mode: string; status: string; instruction: string }[]): number[] {
  const dropped = fixes.filter((f) => f.mode === "drop" && f.status === "applied");
  return [...new Set(dropped.flatMap((f) => Array.from(f.instruction.matchAll(/#(\d+)/g), (m) => Number(m[1]))))];
}

/**
 * developへ`mergedAt`に入った作業を本番へ運んだリリースを探す。凍結がその作業より後の最初のリリースが運ぶが、
 * 「公開から外した」リリースは運び手にしない（#5922）。外した変更はdevelopへ戻すPRがマージされてから
 * 凍結したリリースが運ぶ。
 *
 * @param releases mainへマージ済みのリリース。マージが古い順
 * @returns 運び手が無ければ`release: null`。`dropped`は外されたまま運ばれていないこと
 */
export function findCarryingRelease<T extends { pullRequestNumber: number; headRef: string; frozenAt: number }>({
  releases,
  workNumber,
  mergedAt,
  droppedByReleasePr,
  reappliedAt,
}: {
  releases: readonly T[];
  workNumber: number;
  mergedAt: number;
  /** 公開PR番号→その公開から外したPR番号 */
  droppedByReleasePr?: Record<number, number[]> | null;
  /** そのリリースブランチで外した変更がdevelopへ戻った時刻。戻っていなければnull */
  reappliedAt: (branch: string) => number | null;
}): { release: T; dropped: false } | { release: null; dropped: boolean; laterReleases: boolean } {
  let since = mergedAt;
  for (const [index, release] of releases.entries()) {
    if (release.frozenAt <= since) continue;
    if (!droppedByReleasePr?.[release.pullRequestNumber]?.includes(workNumber)) return { release, dropped: false };
    const back = reappliedAt(release.headRef);
    if (back === null) return { release: null, dropped: true, laterReleases: index < releases.length - 1 };
    since = back;
  }
  return { release: null, dropped: since !== mergedAt, laterReleases: false };
}

/** 版上げを行うworkflow。run名は対象のブランチと前提のSHAを含み、起動した実行をここから引く */
export const PUBLISH_VERSION_WORKFLOW = "release-flow-version.yml";

export function publishVersionRunTitle(branch: string, sha: string): string {
  return `release-flow-version ${branch} ${sha}`;
}

/** 版上げの本体（共有workflow。#5881） */
export const PUBLISH_VERSION_REUSABLE_PATH = ".github/workflows/reusable-release-flow-version.yml";

/**
 * 版上げcallerが本体をどこから呼ぶか（#5886）。対象であっても、callerが無い・参照タグが本体を
 * 含まないうちは版上げを起動できないので、切り替えの前にこれで確かめる。
 * - `local`: 同じリポジトリの本体（issue-deck自身）
 * - `remote`: `owner/repo/...@ref`の本体。refに本体があるかは別に確かめる
 * - `none`: 本体を呼んでいない
 */
export type PublishVersionCallerTarget = { kind: "local" } | { kind: "remote"; repository: string; ref: string } | { kind: "none" };

export function parsePublishVersionCaller(text: string): PublishVersionCallerTarget {
  const escaped = PUBLISH_VERSION_REUSABLE_PATH.replaceAll(".", "\\.");
  for (const line of text.split("\n")) {
    const uses = /^\s*(?:-\s*)?uses:\s*["']?([^"'\s#]+)/.exec(line)?.[1];
    if (!uses) continue;
    if (new RegExp(`^\\./${escaped}$`).test(uses)) return { kind: "local" };
    const remote = new RegExp(`^([\\w.-]+/[\\w.-]+)/${escaped}@(.+)$`).exec(uses);
    if (remote) return { kind: "remote", repository: remote[1], ref: remote[2] };
  }
  return { kind: "none" };
}

/** 版ファイルの場所と版の読み方。版上げcallerの`with:`の`version-file`・`version-query`（無ければ共有workflowの既定値） */
export type PublishVersionSettings = { versionFile: string; versionQuery: string };

export const DEFAULT_PUBLISH_VERSION_SETTINGS: PublishVersionSettings = { versionFile: "package.json", versionQuery: ".version" };

function readWithInput(text: string, name: string): string | null {
  const match = new RegExp(`^\\s*${name}:\\s*(.+?)\\s*$`, "m").exec(text);
  if (!match) return null;
  return match[1].replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim() || null;
}

/**
 * 版上げcallerから版ファイルの設定を読む（#5919）。kurashioは`frontend/package.json`のように、
 * 版ファイルがルートの`package.json`でないアプリがある。callerを読めなければ既定値
 */
export function parsePublishVersionSettings(text: string | null): PublishVersionSettings {
  if (text === null) return DEFAULT_PUBLISH_VERSION_SETTINGS;
  return {
    versionFile: readWithInput(text, "version-file") ?? DEFAULT_PUBLISH_VERSION_SETTINGS.versionFile,
    versionQuery: readWithInput(text, "version-query") ?? DEFAULT_PUBLISH_VERSION_SETTINGS.versionQuery,
  };
}

/** 公開PR（`release/<番号>`）の進捗連携に対応した`reusable-issue-labels.yml`が入った最初の参照タグ（#5744） */
export const PUBLISH_FLOW_MIN_LABELS_TAG = 57;

export const ISSUE_LABELS_CALLER_PATH = ".github/workflows/issue-labels.yml";

/**
 * `issue-labels.yml`の参照タグが公開PRに対応しているか（#5919）。古いタグのままだと、公開PRのマージで
 * Issueが`Release`・`Done`へ進まない。問題が無ければnull、あれば利用者向けの理由。
 * callerが無い・ローカル参照・タグ以外の参照は判定しない（null）
 */
export function checkIssueLabelsCallerTag(text: string | null): string | null {
  if (text === null) return null;
  const match = /^\s*(?:-\s*)?uses:\s*["']?[\w.-]+\/[\w.-]+\/\.github\/workflows\/reusable-issue-labels\.yml@workflows\/v(\d+)/m.exec(text);
  if (!match) return null;
  const version = Number(match[1]);
  if (version >= PUBLISH_FLOW_MIN_LABELS_TAG) return null;
  return `${ISSUE_LABELS_CALLER_PATH}がworkflows/v${version}を参照しています。公開PRの進捗連携はworkflows/v${PUBLISH_FLOW_MIN_LABELS_TAG}以上が必要です。設定＞フリート運用から参照タグを配ってから公開してください（docs/publish-flow-rollout.md）`;
}

export const PUBLISH_CALLER_MISSING_MESSAGE =
  `版上げのcaller（.github/workflows/${PUBLISH_VERSION_WORKFLOW}）がdevelopにありません。設定＞フリート運用の「不足・破損しているワークフローを配る」で配り、そのPRをマージしてから公開してください（docs/publish-flow-rollout.md）`;
export const PUBLISH_CALLER_NO_REUSABLE_MESSAGE =
  `版上げのcaller（.github/workflows/${PUBLISH_VERSION_WORKFLOW}）が共有の版上げworkflowを呼んでいません。docs/publish-flow-rollout.mdの「版上げのcaller」に揃えてから公開してください`;

export function publishCallerRefMissingMessage(target: { repository: string; ref: string }): string {
  return `版上げのcallerが参照する ${target.repository}@${target.ref} に共有の版上げworkflowがありません。参照タグを配ってから公開してください（docs/publish-flow-rollout.md）`;
}

export const PUBLISH_CALLER_LOCAL_MISSING_MESSAGE = `版上げのcallerが参照する共有の版上げworkflow（${PUBLISH_VERSION_REUSABLE_PATH}）がdevelopにありません。docs/publish-flow-rollout.mdの「版上げのcaller」に揃えてから公開してください`;

export const PUBLISH_FLOW_UNSUPPORTED_MESSAGE = "このリポジトリは公開の対象外です";
