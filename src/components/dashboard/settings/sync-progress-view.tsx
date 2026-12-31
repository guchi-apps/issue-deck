"use client";

import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import type { SyncState } from "@/hooks/sync-store";
import { syncPercent } from "@/lib/sync-progress";

const PHASE_LABEL = {
  listing: "対象を確認しています",
  syncing: "取り込み中",
  linking: "Project連携中",
} as const;

/** 再同期ボタンの下に出す、割合と件数（#6680）。 */
export function SyncProgressView({ state, label }: { state: SyncState; label: string }) {
  if (state.status === "idle") return null;

  if (state.status === "disconnected" || state.status === "failed") {
    return (
      <p role="alert" className="text-xs break-words text-destructive">
        {state.status === "failed"
          ? state.message
          : "進捗の受信が切れました。再同期はサーバー側で続いています。少し待ってから画面を更新してください。"}
      </p>
    );
  }

  if (state.status === "done") {
    const hasError = state.errors.length > 0;
    return (
      <div className="flex flex-col gap-1">
        <Heading
          main="100%"
          sub={
            hasError
              ? `成功 ${state.synced}・失敗 ${state.errors.length}`
              : `${state.synced} / ${state.total} リポジトリ完了`
          }
        />
        <Progress
          value={100}
          aria-label={`${label}の進捗`}
          className="h-1.5"
          indicatorClassName={hasError ? undefined : "bg-green-600"}
        />
        {state.issueCount !== undefined && (
          <Note>Issue {state.issueCount.toLocaleString()}件を取り込みました。</Note>
        )}
        {hasError ? (
          <div role="alert" className="flex flex-col gap-1 text-xs break-words text-destructive">
            <p>{state.summary}</p>
            <ul>
              {state.errors.map((error, index) => (
                <li key={index}>
                  {error.label}: {error.message}
                </li>
              ))}
            </ul>
            <Button
              variant="outline"
              size="sm"
              className="self-start text-foreground"
              onClick={() => window.location.reload()}
            >
              画面を更新
            </Button>
          </div>
        ) : (
          <Note>まもなく画面を更新します</Note>
        )}
      </div>
    );
  }

  const percent = syncPercent(state);
  const count = `${state.done} / ${state.total} リポジトリ`;
  return (
    <div className="flex flex-col gap-1">
      <Heading
        main={percent === null ? PHASE_LABEL[state.phase] : `${percent}%`}
        sub={state.phase === "listing" ? "" : `${count}完了`}
      />
      {percent === null ? (
        // 件数が基準にならない工程は、往復するバーで動いていることだけを示す
        <div className="relative h-1.5 overflow-hidden rounded-full bg-muted">
          <div className="loading-bar-slide absolute inset-y-0 left-0 w-2/5 rounded-full bg-primary" />
        </div>
      ) : (
        <Progress value={percent} aria-label={`${label}の進捗`} className="h-1.5" />
      )}
      {state.issueCount !== undefined && (
        <Note>取り込んだIssue {state.issueCount.toLocaleString()}件</Note>
      )}
      {state.current && state.phase === "syncing" && <Note>直前に完了: {state.current}</Note>}
    </div>
  );
}

function Heading({ main, sub }: { main: string; sub: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 tabular-nums">
      <span className="text-sm font-semibold">{main}</span>
      <span className="text-xs">{sub}</span>
    </div>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="text-xs break-words text-muted-foreground">{children}</p>;
}
