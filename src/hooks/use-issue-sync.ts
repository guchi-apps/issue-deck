"use client";

import { useState } from "react";

import { clientErrorMessage } from "@/lib/client-error-message";
// POST /api/sync/issues の失敗（#1141）。kindで由来が違う。
type SyncError = {
  kind: "repository" | "progress";
  repo: string;
  message: string;
};

// リポジトリ単位の失敗は「どのリポジトリか」が意味を持つが、進捗の整理の失敗は
// リポジトリ横断なので、リポジトリ名を出しても意味がない。
function describe(error: SyncError): string {
  if (error.kind === "progress") {
    return `進捗の整理: ${error.message}`;
  }
  return `${error.repo}: ${error.message}`;
}

function summarize(errors: SyncError[]): string {
  const hasRepository = errors.some((error) => error.kind === "repository");
  const hasProgress = errors.some((error) => error.kind === "progress");

  if (hasRepository && hasProgress) {
    return "一部のリポジトリの再同期と、進捗の整理に失敗しました。";
  }
  if (hasProgress) {
    // Issueの取り込み自体は成功しているため、そう分かる文面にする
    return "Issueの再同期は完了しましたが、進捗の整理に失敗しました。";
  }
  return "一部のリポジトリの再同期に失敗しました。";
}

export function useIssueSync() {
  const [isSyncing, setIsSyncing] = useState(false);

  async function handleSync() {
    setIsSyncing(true);
    try {
      const res = await fetch("/api/sync/issues", { method: "POST" });
      if (!res.ok) {
        throw new Error(`再同期に失敗しました (${res.status})`);
      }
      const data: { synced: number; errors: SyncError[] } = await res.json();
      if (data.errors.length > 0) {
        alert(`${summarize(data.errors)}\n${data.errors.map(describe).join("\n")}`);
      }
      window.location.reload();
    } catch (err) {
      alert(clientErrorMessage(err));
      setIsSyncing(false);
    }
  }

  return { isSyncing, handleSync };
}
