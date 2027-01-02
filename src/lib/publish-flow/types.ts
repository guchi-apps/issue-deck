/** 新方式の公開フロー（#5713）の状態と、画面へ渡す形。クライアントからも読む */
import type { AutoPublishResult } from "@/lib/publish-flow/auto-start";
import type { PostReleaseChecklistSummary } from "@/lib/publish-flow/post-release-check";
import type { PublishTaskState } from "@/lib/publish-flow/task-state";
import type { ReleaseMacSection } from "@/lib/release-mac-verification";


/** 利用者から見た状態は4つ（進行中・あなたの番・完了・中止。#5712） */
export type PublishStatus = "running" | "your_turn" | "done" | "cancelled";

export type PublishStep = "check" | "fix" | "version" | "final" | "release";

/** 画面に出す5工程 */
export const PUBLISH_STEP_LABELS: readonly { key: PublishStep; label: string }[] = [
  { key: "check", label: "点検" },
  { key: "fix", label: "自動修正" },
  { key: "version", label: "版上げ" },
  { key: "final", label: "最終確認" },
  { key: "release", label: "本番反映" },
];

/** 版の上げ方の呼び名（#5715）。`semver-bump.ts`の`BumpKind`と同じ3つ */
export const PUBLISH_BUMP_LABELS = { major: "メジャー", minor: "マイナー", patch: "パッチ" } as const;

export type PublishCheckKind = "conflict" | "ci" | "integration" | "ai_review" | "prerequisites";
export type PublishCheckState = "passed" | "waiting" | "failed";

export const PUBLISH_CHECK_LABELS: Record<PublishCheckKind, string> = {
  conflict: "コンフリクト",
  ci: "CI",
  integration: "統合ビルド",
  ai_review: "全体レビュー",
  prerequisites: "公開前の前提",
};

/** 版上げ前のheadは、公開済みの版タグが既にあるため版タグ検査が必ず失敗する。版上げ後の最終確認では外さない */
export const VERSION_TAG_CHECK_NAME = "version-tag-check";

/** Mac検証のチップのラベル（点検の5項目とは別。#6066） */
export const PUBLISH_MAC_LABEL = "Mac検証";

export type PublishQuestionKind = "choice" | "risky" | "exhausted" | "review_failed" | "manual" | "deploy_failed" | "verify_production";
export type PublishQuestionOption = { key: string; label: string; description: string | null };

/** 回答を待っている質問（#5714） */
export type PublishQuestionView = {
  id: string;
  kind: PublishQuestionKind;
  question: string;
  detail: string | null;
  options: PublishQuestionOption[];
  recommendation: string | null;
  reason: string | null;
};

export type PublicationView = {
  id: string;
  sequence: number;
  status: PublishStatus;
  step: PublishStep;
  branch: string;
  pullRequestNumber: number | null;
  version: string | null;
  reason: string | null;
  /** 確認ボタンを出すか（自動公開の失効で止まっている） */
  needsConfirm: boolean;
  /** 止まっている原因が解消すれば、操作なしで続くか（#5878） */
  autoResume: boolean;
  /** mainへマージ済み（中止できない） */
  merged: boolean;
  question: PublishQuestionView | null;
  /** 自動修正の往復回数と、修正に使った費用（#5714） */
  fix: { rounds: number; maxRounds: number; costUsd: number; costLimitUsd: number };
  /**
   * この公開のために起票した作業。`state`はIssueのいまの状態（質問待ちなど。#6100）で、
   * 読めなかった・言うことが無いときはnull
   */
  tasks: { kind: "manual" | "post_release"; issueNumber: number; title: string; state: PublishTaskState | null }[];
  /** この公開（引き継ぎ元を含む）の確認チェックリスト（#6815）。項目が無ければnull */
  checkList?: PostReleaseChecklistSummary | null;
  /** Mac検証の状態（#6066）。表示専用で、点検の合否・ゲートには入らない。PRが無ければnull */
  mac: ReleaseMacSection | null;
  /** 全体レビューの結果を使わずに公開する（利用者の回答） */
  waivedReview: boolean;
  /** `release`（developの公開）／`hotfix`（デプロイ失敗をmainから直すだけの公開。#5715） */
  kind: "release" | "hotfix";
  /** 前の版へ戻している・戻したタグ（#5715） */
  rollbackTag: string | null;
  /**
   * 戻すデプロイの起動を依頼したが、始まったかをまだ確かめられていない（「デプロイ失敗」の質問が開いたまま。
   * #5748）。この間は「見届けています」と出さない
   */
  rollbackUnconfirmed: boolean;
  /** 利用者が選んだ版の上げ方。nullは自動判定（#5715） */
  bumpKind: keyof typeof PUBLISH_BUMP_LABELS | null;
  /** 公開に含む変更（PR・Issueの番号。#5715の完了画面で出す） */
  contents: { pullRequests: number[]; issues: number[] };
  /** `contents`のうちリリース用ブランチ（同期など）のPR。一覧と件数に出さない（#5904） */
  systemPullRequests: number[];
  /** 利用者の回答で公開から外したPR（取り込み済みのもの。#5904） */
  droppedPullRequests: number[];
  startedAt: string;
  finishedAt: string | null;
  checks: { kind: PublishCheckKind; state: PublishCheckState; message: string | null }[];
  events: { message: string; createdAt: string }[];
  /** 工程ごとの完了時刻（#5867）。記録が無い工程は持たない */
  stepTimes: Partial<Record<PublishStep, string>>;
  /** この公開のブランチへ取り込んだ修正があるか（#5867の工程表示） */
  fixApplied: boolean;
};

export type PublishFlowView = {
  /** 切り替えの対象リポジトリか */
  available: boolean;
  /** 公開を始められない理由（版上げcallerが無いなど）。始められるならnull */
  blocked: string | null;
  publication: PublicationView | null;
  /** 自動公開（#6229）の直近の判定。自動公開がOFF・このリポジトリが新方式でない・まだ判定していないときは出さない */
  autoPublish?: AutoPublishResult | null;
};
