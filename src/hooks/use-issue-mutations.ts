"use client";

import { useRef, useState } from "react";

import { GITHUB_REAUTH_REQUIRED_MESSAGE } from "@/lib/github/reauth-message";
import type { Issue } from "@/types/issue";

import { clientErrorMessage, retryOnNetworkFailure } from "@/lib/client-error-message";
export type CreateIssueInput = {
  repositoryFullName: string;
  title: string;
  body: string;
  labels: string[];
  assignee: string | null;
};

export type UpdateIssueInput = {
  repositoryFullName: string;
  number: number;
  title?: string;
  body?: string;
  state?: "open" | "closed";
  stateReason?: "completed" | "not_planned";
  labels?: string[];
  assignee?: string | null;
  /**
   * クローズと同時に付けるクローズ理由ラベル（`9x.Close: *`。#2178）。
   * `state: "closed"`のときだけ効き、リポジトリに定義が無ければ付与を諦めてクローズだけ行う。
   */
  closeReasonLabel?: string;
};

export type DeleteIssueInput = {
  repositoryFullName: string;
  number: number;
};

export type TransferIssueInput = {
  repositoryFullName: string;
  number: number;
  newRepositoryFullName: string;
};

/** 同じ冪等キーの作成がサーバーで処理中（結果がまだ無い）。待って送り直せば結果を受け取れる。 */
class CreateInProgressError extends Error {}

function errorMessageForResponse(status: number, data: { error?: string; message?: string }): string {
  if (data.error === "create_in_progress") {
    return "作成の結果を確認中です。同じ内容を二重に作らないよう、少し待ってから、一覧に作成されていないことを確かめて再度お試しください";
  }
  if (data.error === "github_reauth_required") {
    return GITHUB_REAUTH_REQUIRED_MESSAGE;
  }
  if (data.error === "not_found") {
    return "このリポジトリにはIssueを作成できません（リポジトリが見つからないか、アクセス権がありません）";
  }
  return data.error === "github_api_error" && data.message
    ? data.message
    : `リクエストに失敗しました (${status})`;
}

async function postJson(url: string, method: "POST" | "PATCH", input: unknown): Promise<Issue> {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const data: { error?: string; message?: string } = await res.json().catch(() => ({}));
    const message = errorMessageForResponse(res.status, data);
    throw data.error === "create_in_progress" ? new CreateInProgressError(message) : new Error(message);
  }
  const data: { issue: Issue } = await res.json();
  return data.issue;
}

function newIdempotencyKey(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function useIssueMutations() {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isReconnecting, setIsReconnecting] = useState(false);
  /**
   * 作成の冪等キー（#3847）。**成功するまで同じ内容の再送には同じキーを使う**ので、連打や
   * 応答不明からの再試行でサーバーが同じIssueを二重に作らない。内容が変わったら別の作成として新しいキー。
   */
  const createAttemptRef = useRef<{ fingerprint: string; key: string } | null>(null);

  async function createIssue(
    input: CreateIssueInput,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<Issue | null> {
    setIsSubmitting(true);
    setError(null);
    try {
      const fingerprint = JSON.stringify(input);
      if (createAttemptRef.current?.fingerprint !== fingerprint) {
        createAttemptRef.current = { fingerprint, key: newIdempotencyKey() };
      }
      const body = { ...input, idempotencyKey: createAttemptRef.current.key };
      // 冪等キーが同じなので、通信失敗（応答不明）から送り直しても二重作成にならない。
      // 待ってから送り直すのは打ち切れる呼び出し元だけ。打ち切れないまま待つと、キャンセル後に
      // 作成され、続くジョブ投入（コードレビューの依頼など）まで進んでしまう
      const issue = await retryOnNetworkFailure(
        () => postJson("/api/issues", "POST", body),
        signal
          ? {
              signal,
              onRetry: () => setIsReconnecting(true),
              isRetryable: (err) => err instanceof CreateInProgressError,
            }
          : { delaysMs: [0], recoveryWaitMs: 0 },
      );
      createAttemptRef.current = null;
      return issue;
    } catch (err) {
      // 打ち切ったときは、閉じた画面にエラーを残さない
      if (!signal?.aborted) setError(clientErrorMessage(err));
      return null;
    } finally {
      setIsReconnecting(false);
      setIsSubmitting(false);
    }
  }

  async function updateIssue(input: UpdateIssueInput): Promise<Issue | null> {
    setIsSubmitting(true);
    setError(null);
    try {
      return await postJson("/api/issues", "PATCH", input);
    } catch (err) {
      setError(clientErrorMessage(err));
      return null;
    } finally {
      setIsSubmitting(false);
    }
  }

  async function transferIssue(input: TransferIssueInput): Promise<Issue | null> {
    setIsSubmitting(true);
    setError(null);
    try {
      return await postJson("/api/issues/transfer", "POST", input);
    } catch (err) {
      setError(clientErrorMessage(err));
      return null;
    } finally {
      setIsSubmitting(false);
    }
  }

  async function deleteIssue(input: DeleteIssueInput): Promise<boolean> {
    setIsSubmitting(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        repositoryFullName: input.repositoryFullName,
        number: String(input.number),
      });
      const res = await fetch(`/api/issues?${params.toString()}`, { method: "DELETE" });
      if (!res.ok) {
        const data: { error?: string; message?: string } = await res.json().catch(() => ({}));
        throw new Error(errorMessageForResponse(res.status, data));
      }
      return true;
    } catch (err) {
      setError(clientErrorMessage(err));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  }

  return { createIssue, updateIssue, transferIssue, deleteIssue, isSubmitting, isReconnecting, error, setError };
}
