/**
 * 新方式の公開フロー（#5713）の名前と対象。画面・サーバーの両方から読むので依存を持たない。
 *
 * リリースブランチは`release/<番号>`。バンプPRの`release/vX.Y.Z`・旧候補の`release-rc/<番号>`・
 * `release-main/v*`とは重ならない（旧方式の判定・巡回に拾わせないため）。
 */

/**
 * 新方式へ切り替えられるリポジトリ。まずissue-deckで通してから1件ずつ広げる（#5712 決定事項4）。
 * 足す前に、版上げcaller（`release-flow-version.yml`）と版上げ後の差分の分類を確かめる（`docs/publish-flow-rollout.md`）
 */
export const PUBLISH_FLOW_REPOSITORIES: readonly string[] = [
  "guchi-apps/issue-deck",
  "guchi-apps/morrow",
  // #5919。一覧へ足しても、版上げcallerと参照タグが揃うまで切り替えはサーバーが拒む（`setPublishFlowEnabled`）
  "guchi-apps/aide",
  "guchi-apps/asset-manager",
  "guchi-apps/car-care",
  "guchi-apps/clip-hive",
  "guchi-apps/db-console",
  "guchi-apps/kurashio",
  "guchi-apps/status-hub",
  "guchi-apps/work-relay",
  "guchi-apps/yoteiflow",
];

export function supportsPublishFlow(repositoryFullName: string): boolean {
  return PUBLISH_FLOW_REPOSITORIES.includes(repositoryFullName);
}

/**
 * 公開画面（#5715。旧「ブランチ」画面）でこのリポジトリを開くURL。PCは`pane`、スマホは`mscreen`で
 * 同じ画面を開き、`repos`でそのリポジトリを開いた状態にする。通知の遷移先にも使う
 */
export function publishScreenHref(repositoryFullName: string): string {
  return `/dashboard?pane=flow&mscreen=flow&repos=${encodeURIComponent(repositoryFullName)}`;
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

/** 新方式の公開PR（`release/<番号>`→main）か。通常公開・hotfixの両方 */
export function isPublishPullRequest(pullRequest: { baseRef: string; headRef: string }): boolean {
  return pullRequest.baseRef === "main" && isPublishBranch(pullRequest.headRef);
}

/**
 * 修正だけの公開（hotfix）のPRか。hotfixはmainの先端から切るのでdevelopの作業を運ばない（#5901）。
 * 判定はissue-deckが付けるタイトルの接頭辞（`publishPullRequestTitle`）で行う
 */
export function isHotfixPublishPullRequest(pullRequest: { baseRef: string; headRef: string; title: string }): boolean {
  return isPublishPullRequest(pullRequest) && pullRequest.title.startsWith(HOTFIX_PUBLISH_PULL_REQUEST_TITLE_PREFIX);
}

/** 版上げを行うworkflow。run名は対象のブランチと前提のSHAを含み、起動した実行をここから引く */
export const PUBLISH_VERSION_WORKFLOW = "release-flow-version.yml";

export function publishVersionRunTitle(branch: string, sha: string): string {
  return `release-flow-version ${branch} ${sha}`;
}

/** 版上げの本体（共有workflow。#5881） */
export const PUBLISH_VERSION_REUSABLE_PATH = ".github/workflows/reusable-release-flow-version.yml";

/**
 * 版上げcallerが本体をどこから呼ぶか（#5886）。一覧に載っていても、callerが無い・参照タグが本体を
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
  return `${ISSUE_LABELS_CALLER_PATH}がworkflows/v${version}を参照しています。公開PRの進捗連携はworkflows/v${PUBLISH_FLOW_MIN_LABELS_TAG}以上が必要です。設定＞フリート運用から参照タグを配ってから切り替えてください（docs/publish-flow-rollout.md）`;
}

export const PUBLISH_CALLER_MISSING_MESSAGE =
  `版上げのcaller（.github/workflows/${PUBLISH_VERSION_WORKFLOW}）がdevelopにありません。設定＞フリート運用の「不足・破損しているワークフローを配る」で配り、そのPRをマージしてから切り替えてください（docs/publish-flow-rollout.md）`;
export const PUBLISH_CALLER_NO_REUSABLE_MESSAGE =
  `版上げのcaller（.github/workflows/${PUBLISH_VERSION_WORKFLOW}）が共有の版上げworkflowを呼んでいません。docs/publish-flow-rollout.mdの「版上げのcaller」に揃えてから切り替えてください`;

export function publishCallerRefMissingMessage(target: { repository: string; ref: string }): string {
  return `版上げのcallerが参照する ${target.repository}@${target.ref} に共有の版上げworkflowがありません。参照タグを配ってから切り替えてください（docs/publish-flow-rollout.md）`;
}

export const PUBLISH_FLOW_ENABLED_MESSAGE =
  "このリポジトリは新方式の公開フローを使うため、旧方式のリリースは開始できません。公開画面の「公開する」を使うか、旧方式へ戻してから実行してください";

export const PUBLISH_FLOW_RECOVERY_MESSAGE =
  "このリポジトリは新方式の公開フローを使うため、本番デプロイの失敗は公開画面の「自動で直して公開」で直します";
