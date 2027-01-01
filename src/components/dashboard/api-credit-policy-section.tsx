"use client";

import { InfoHint } from "@/components/ui/info-hint";
import { useCallback, useEffect, useState } from "react";

import type { ApiCreditPolicy } from "@/lib/claude/credit";
import {
  API_CREDIT_MIN_AHEAD_POINTS,
  API_CREDIT_MIN_USED_PERCENT,
  API_CREDIT_MODES,
  type ApiCreditMode,
  type ApiCreditWindowPace,
  describeApiCreditMode,
  meetsApiCreditThreshold,
} from "@/lib/claude/credit-policy";
import { cn } from "@/lib/utils";

/**
 * 実行状況のClaude Code詳細ダイアログの下段に出す、APIクレジットの使いどころ（#6011）。
 *
 * 3択（常に使う／枠の進みで判断／使わない）と、いまの判定、5時間枠・週間枠の使用率（棒）と
 * 時間の経過率（縦線）を出す。判定の正はサーバーの`decideApiCreditUse`で、ここは表示だけ。
 * ダイアログを開いたときに読み、切り替えたら応答の判定で描き直す。
 */
export function ApiCreditPolicySection({ nowMs }: { nowMs?: number } = {}) {
  const [policy, setPolicy] = useState<ApiCreditPolicy | null>(null);
  // 残り時間を出す基準。描画中に`Date.now()`を呼ばず、応答を受け取った時刻を使う
  const [receivedAt, setReceivedAt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const receive = useCallback((next: ApiCreditPolicy) => {
    setPolicy(next);
    setReceivedAt(Date.now());
  }, []);

  useEffect(() => {
    let canceled = false;
    fetch("/api/api-credit/policy", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const next = (await response.json()) as ApiCreditPolicy;
        if (!canceled) receive(next);
      })
      .catch(() => {
        if (!canceled) setError("APIクレジットの設定を読み込めませんでした");
      });
    return () => {
      canceled = true;
    };
  }, [receive]);

  async function choose(mode: ApiCreditMode) {
    if (!policy || mode === policy.mode) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch("/api/api-credit/policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      if (!response.ok) throw new Error(String(response.status));
      receive((await response.json()) as ApiCreditPolicy);
    } catch {
      setError("切り替えられませんでした");
    } finally {
      setSaving(false);
    }
  }

  const now = nowMs ?? receivedAt;

  return (
    <section aria-label="APIクレジットの使いどころ" className="border-t pt-3">
      <div className="flex items-baseline gap-2">
        <h3 className="text-sm font-semibold">APIクレジットの使いどころ</h3>
        <span className="ml-auto text-[11px] text-muted-foreground">claude -p・アプリ内AI</span>
      </div>

      <div role="radiogroup" aria-label="APIクレジットの使いどころ" className="mt-2 grid grid-cols-3 rounded-lg bg-muted p-[3px]">
        {API_CREDIT_MODES.map((mode) => {
          const selected = policy?.mode === mode;
          return (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={!policy || saving}
              onClick={() => void choose(mode)}
              className={cn(
                "rounded-md px-1 py-1 text-xs whitespace-nowrap disabled:opacity-60",
                selected ? "bg-background font-semibold text-foreground shadow-sm" : "text-muted-foreground",
              )}
            >
              {describeApiCreditMode(mode)}
            </button>
          );
        })}
      </div>

      {policy && (
        <>
          {policy.keyRegistered ? (
            <p
              className={cn(
                "mt-2 rounded-md px-2.5 py-1.5 text-xs",
                policy.decision.use
                  ? "bg-violet-500/10 text-violet-700 dark:text-violet-300"
                  : "bg-emerald-600/10 text-emerald-700 dark:text-emerald-300",
              )}
            >
              いまは<b>{policy.decision.use ? "APIクレジット" : "サブスク枠"}</b>で実行します（{policy.decision.reason}）
            </p>
          ) : (
            <p className="mt-2 rounded-md bg-muted px-2.5 py-1.5 text-xs text-muted-foreground">
              共有トークン画面にキーが登録されていないため、アプリ内AIはどれを選んでもサブスク枠で動きます
              （サブPC・Mac miniの<code>claude -p</code>は各ホストのキーファイルがあれば、この設定に従います）
            </p>
          )}

          {policy.decision.windows.map((pace) => (
            <WindowPaceMeter key={pace.key} pace={pace} nowMs={now} />
          ))}
          {policy.decision.windows.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <span aria-hidden className="h-1.5 w-2.5 rounded-full bg-muted-foreground/50" />
                使用率
              </span>
              <span className="inline-flex items-center gap-1">
                <span aria-hidden className="h-2.5 w-0.5 bg-foreground" />
                時間の経過
              </span>
              <span className="inline-flex items-center gap-1">
                <span aria-hidden className="h-2.5 w-0.5 bg-[repeating-linear-gradient(to_bottom,var(--color-amber-500)_0_2px,transparent_2px_4px)]" />
                50%（切り替えの下限）
              </span>
              <span className="inline-flex items-center gap-1">
                <span aria-hidden className="h-1.5 w-2.5 rounded-full bg-violet-500" />
                先行している枠
              </span>
            </div>
          )}
          <div className="flex items-center gap-1 text-[11px] text-muted-foreground mt-2">
            「枠の進みで判断」の条件
            <InfoHint label="「枠の進みで判断」の条件">
            「枠の進みで判断」は、使用率が{API_CREDIT_MIN_USED_PERCENT}%を超え、かつ時間の経過を
            {API_CREDIT_MIN_AHEAD_POINTS}%以上先行した枠があるとクレジットへ切り替えます。
            対話型の実装セッションは対象外です。
            </InfoHint>
          </div>
        </>
      )}
      {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
    </section>
  );
}

function formatRemaining(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  if (days > 0) return `${days}日${hours}時間`;
  if (hours > 0) return `${hours}時間${minutes % 60}分`;
  return `${minutes}分`;
}

function WindowPaceMeter({ pace, nowMs }: { pace: ApiCreditWindowPace; nowMs: number }) {
  const ahead = meetsApiCreditThreshold(pace);
  return (
    <div className="mt-2.5 text-xs">
      <div className="flex flex-wrap justify-between gap-x-2 text-muted-foreground">
        <span>{pace.label}枠</span>
        {pace.reset ? (
          <span>リセット済み</span>
        ) : (
          <span>
            使用 <b className="font-semibold text-foreground">{Math.round(pace.usedPercent)}%</b><span className="ml-3">経過</span>{" "}
            {Math.round(pace.elapsedPercent)}%（あと{formatRemaining(pace.resetsAt - nowMs)}）
          </span>
        )}
      </div>
      <div
        role="img"
        aria-label={`${pace.label}枠 使用${Math.round(pace.usedPercent)}% 経過${Math.round(pace.elapsedPercent)}%`}
        className="relative mt-1 h-2 rounded-full bg-muted"
      >
        <span
          className={cn("absolute inset-y-0 left-0 rounded-full", ahead ? "bg-violet-500" : "bg-muted-foreground/50")}
          style={{ width: `${pace.usedPercent}%` }}
        />
        {!pace.reset && (
          <span
            aria-hidden
            className="absolute -top-[3px] h-3.5 w-0.5 bg-foreground"
            style={{ left: `${pace.elapsedPercent}%` }}
          />
        )}
        {!pace.reset && (
          <span
            aria-hidden
            className="absolute top-0 h-2 w-0.5 bg-[repeating-linear-gradient(to_bottom,var(--color-amber-500)_0_2px,transparent_2px_4px)]"
            style={{ left: `${API_CREDIT_MIN_USED_PERCENT}%` }}
          />
        )}
      </div>
    </div>
  );
}
