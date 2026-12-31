"use client";

import { useEffect, useState } from "react";

import { DelayedLoadingNote } from "@/components/loading-screen";
import { InfoHint } from "@/components/ui/info-hint";
import { Label } from "@/components/ui/label";
import { clientErrorMessage } from "@/lib/client-error-message";

const ENDPOINT = "/api/settings/manual-step-auto-start";

/** 手作業を自動で始める設定（#6678）。変えた時点で保存する */
export function ManualStepAutoStartField() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(ENDPOINT)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data) => {
        if (!cancelled) setEnabled(data.manualStepAutoStartEnabled);
      })
      .catch(() => {
        if (!cancelled) setError("現在の値を取得できませんでした");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function save(next: boolean) {
    const previous = enabled;
    setEnabled(next);
    setError(null);
    try {
      const res = await fetch(ENDPOINT, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manualStepAutoStartEnabled: next }),
      });
      if (!res.ok) throw new Error(`リクエストに失敗しました (${res.status})`);
    } catch (err) {
      setEnabled(previous);
      setError(clientErrorMessage(err));
    }
  }

  return (
    <div className="flex flex-col gap-3 border-t pt-4">
      <div className="flex items-center gap-1.5">
        <Label htmlFor="manual-step-auto-start-enabled">手作業を自動で始める</Label>
        <InfoHint label="手作業の自動開始">
          前提がそろった手作業のセッションを、1件ずつ自動で起動します。本番の設定・秘密値・データベース・
          再起動・削除など、安全と確かめられない操作の前には止まり、コマンドを見せて許可を求めます。
          OFFにしても、画面から起動した手作業には同じ確認が掛かります。
        </InfoHint>
      </div>
      <label className="flex items-center gap-2 text-sm" htmlFor="manual-step-auto-start-enabled">
        <input
          id="manual-step-auto-start-enabled"
          type="checkbox"
          checked={enabled ?? false}
          disabled={enabled === null}
          onChange={(event) => void save(event.target.checked)}
        />
        自動で始める
      </label>
      <DelayedLoadingNote loading={enabled === null && !error} label="設定を読み込み中" />
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
