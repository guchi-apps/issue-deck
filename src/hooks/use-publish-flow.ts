"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { clientErrorMessage } from "@/lib/client-error-message";
import { supportsPublishFlow } from "@/lib/publish-flow/branch";
import type { PublishFlowView } from "@/lib/publish-flow/types";
import type { BumpKind } from "@/lib/semver-bump";

const ACTIVE_INTERVAL_MS = 10_000;
const IDLE_INTERVAL_MS = 60_000;

export type PublishFlowAction = "start" | "cancel" | "confirm" | "answer" | "hotfix";

/** 公開の外のデプロイ失敗を直すときの指示（#5715） */
export type PublishHotfixOptions = { text: string | null };

export type PublishAnswer = { questionId: string; choice: string | null; text: string | null };

/** 「公開する」に添える版の上げ方（#5715）。`null`は版上げworkflowの自動判定 */
/** `reviewModel`はその公開の全体レビューのAI（`<agent>:<model>`。省略は設定に従う。#6788） */
export type PublishStartOptions = { bump: BumpKind | null; reviewModel?: string };

export type PublishFlow = {
  /** 公開画面で公開するリポジトリか。falseは対象外（設定の反映リポジトリなど。人がmainへマージする） */
  supported: boolean;
  /** 公開の状態の取得状態（#5774）。`ready`以外は公開の操作を出さない。対象外のリポジトリは取得せず`ready` */
  loadState: "loading" | "failed" | "ready";
  /** 判定の取得に失敗したときの取り直し */
  retry: () => void;
  view: PublishFlowView | null;
  busy: boolean;
  error: string | null;
  run: (action: PublishFlowAction, extra?: PublishAnswer | PublishStartOptions | PublishHotfixOptions) => Promise<void>;
};

/*
 * リポジトリごとの状態はモジュールで1つだけ持つ（#5715）。公開画面ではリポジトリの行・
 * 右ペインの画面・まとめて公開のダイアログが同じリポジトリを読むので、呼び出しごとに取りに行くと
 * 同じ取得が3本並んで回る。購読が1つでも残っている間だけ取りに行く。
 */
const views = new Map<string, PublishFlowView>();
/** 一度も取得できておらず、直近の取得が失敗したリポジトリ */
const failures = new Set<string>();
const listeners = new Map<string, Set<() => void>>();
const pollers = new Map<string, { timer: ReturnType<typeof setInterval>; intervalMs: number }>();

function isActive(view: PublishFlowView | undefined): boolean {
  const status = view?.publication?.status;
  return status === "running" || status === "your_turn";
}

function notify(repo: string) {
  listeners.get(repo)?.forEach((listener) => listener());
}

function publish(repo: string, view: PublishFlowView) {
  views.set(repo, view);
  failures.delete(repo);
  notify(repo);
  schedule(repo);
}

async function reload(repo: string): Promise<void> {
  try {
    const res = await fetch(`/api/repositories/publish-flow?repo=${encodeURIComponent(repo)}`);
    if (res.ok) {
      publish(repo, (await res.json()) as PublishFlowView);
      return;
    }
  } catch {
    // 下で失敗として扱う
  }
  // 取れなければ前回の表示のまま。一度も取れていないときだけ失敗を出す
  if (!views.has(repo)) {
    failures.add(repo);
    notify(repo);
  }
}

/** 購読の有無と進行中かどうかに合わせて、取り直しの間隔を張り替える */
function schedule(repo: string) {
  const subscribed = (listeners.get(repo)?.size ?? 0) > 0;
  const intervalMs = isActive(views.get(repo)) ? ACTIVE_INTERVAL_MS : IDLE_INTERVAL_MS;
  const current = pollers.get(repo);
  if (current && (!subscribed || current.intervalMs !== intervalMs)) {
    clearInterval(current.timer);
    pollers.delete(repo);
  }
  if (subscribed && !pollers.has(repo)) {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void reload(repo);
    }, intervalMs);
    pollers.set(repo, { timer, intervalMs });
  }
}

function subscribe(repo: string, listener: () => void): () => void {
  let set = listeners.get(repo);
  if (!set) listeners.set(repo, (set = new Set()));
  const first = set.size === 0;
  set.add(listener);
  if (first) {
    void reload(repo);
    schedule(repo);
  }
  return () => {
    set.delete(listener);
    schedule(repo);
  };
}

const noop = () => () => {};

/** POSTして結果を共有の状態へ反映する。失敗はメッセージを投げる */
async function post(repo: string, body: Record<string, unknown>): Promise<void> {
  try {
    const res = await fetch("/api/repositories/publish-flow", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo, ...body }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(json?.message ?? `操作できませんでした (${res.status})`);
    publish(repo, json as PublishFlowView);
  } catch (cause) {
    void reload(repo);
    throw cause;
  }
}

/** まとめて公開（#5715）。1件ずつ「公開する」を送り、失敗したリポジトリと理由を返す */
export async function startPublications(
  targets: ({ repositoryFullName: string } & PublishStartOptions)[],
): Promise<{ repositoryFullName: string; message: string }[]> {
  const failures: { repositoryFullName: string; message: string }[] = [];
  for (const target of targets) {
    try {
      const { repositoryFullName, ...options } = target;
      await post(repositoryFullName, { action: "start", ...options });
    } catch (cause) {
      failures.push({ repositoryFullName: target.repositoryFullName, message: clientErrorMessage(cause) });
    }
  }
  return failures;
}

/** 公開フロー（#5713）の状態と操作。対象外のリポジトリでは何も取得しない */
export function usePublishFlow(repositoryFullName: string, enabled = true): PublishFlow {
  const supported = enabled && supportsPublishFlow(repositoryFullName);
  // 購読関数は同じものを渡す（描画のたびに変わると購読し直し、そのたびに取り直しが走る）
  const subscribeRepo = useCallback(
    (listener: () => void) => (supported ? subscribe(repositoryFullName, listener) : noop()),
    [supported, repositoryFullName],
  );
  const view = useSyncExternalStore(
    subscribeRepo,
    () => (supported ? (views.get(repositoryFullName) ?? null) : null),
    () => null,
  );
  const failed = useSyncExternalStore(
    subscribeRepo,
    () => supported && failures.has(repositoryFullName),
    () => false,
  );
  const retry = useCallback(() => {
    failures.delete(repositoryFullName);
    notify(repositoryFullName);
    void reload(repositoryFullName);
  }, [repositoryFullName]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const publicationId = view?.publication?.id;

  // リポジトリが変わったら前のエラーを持ち越さない
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 表示対象の切り替えに伴う初期化
    setError(null);
  }, [repositoryFullName]);

  const run = useCallback(
    async (action: PublishFlowAction, extra?: PublishAnswer | PublishStartOptions | PublishHotfixOptions) => {
      setBusy(true);
      setError(null);
      try {
        await post(repositoryFullName, { action, publicationId, ...extra });
      } catch (cause) {
        setError(clientErrorMessage(cause));
      } finally {
        setBusy(false);
      }
    },
    [repositoryFullName, publicationId],
  );

  const loadState = !supported || view !== null ? "ready" : failed ? "failed" : "loading";
  return { supported, loadState, retry, view, busy, error, run };
}
