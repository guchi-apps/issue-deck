/** 新方式の公開フロー（#5713）の状態と、画面へ渡す形。クライアントからも読む */

/** 利用者から見た状態は4つ（進行中・あなたの番・完了・中止。#5712） */
export type PublishStatus = "running" | "your_turn" | "done" | "cancelled";

export type PublishStep = "check" | "version" | "final" | "release";

/** 画面に出す5工程。`fix`（自動修正）は#5714で加えるまで通らない */
export const PUBLISH_STEP_LABELS: readonly { key: PublishStep | "fix"; label: string }[] = [
  { key: "check", label: "点検" },
  { key: "fix", label: "自動修正" },
  { key: "version", label: "版上げ" },
  { key: "final", label: "最終確認" },
  { key: "release", label: "本番反映" },
];

export type PublishCheckKind = "conflict" | "ci" | "integration" | "ai_review" | "prerequisites";
export type PublishCheckState = "passed" | "waiting" | "failed";

export const PUBLISH_CHECK_LABELS: Record<PublishCheckKind, string> = {
  conflict: "コンフリクト",
  ci: "CI",
  integration: "統合ビルド",
  ai_review: "全体レビュー",
  prerequisites: "公開前の前提",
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
  /** 確認ボタンを出すか（`22.merge-confirm-required`の変更を含む） */
  needsConfirm: boolean;
  /** mainへマージ済み（中止できない） */
  merged: boolean;
  startedAt: string;
  finishedAt: string | null;
  checks: { kind: PublishCheckKind; state: PublishCheckState; message: string | null }[];
  events: { message: string; createdAt: string }[];
};

export type PublishFlowView = {
  /** 切り替えの対象リポジトリか */
  available: boolean;
  enabled: boolean;
  publication: PublicationView | null;
};
