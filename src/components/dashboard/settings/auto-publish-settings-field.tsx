"use client";

import { useEffect, useState } from "react";

import { InfoHint } from "@/components/dashboard/settings/info-hint";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { clientErrorMessage } from "@/lib/client-error-message";
import { formatMonthDayTime } from "@/lib/format-date-time";
import { AUTO_PUBLISH_LIMITS, clampAutoPublishNumber } from "@/lib/publish-flow/auto-start";

type Values = {
  enabled: boolean;
  minPending: number;
  maxWaitHours: number;
  idleHours: number;
  requireNoWork: boolean;
  enabledBy: string | null;
  enabledAt: string | null;
};

type NumberKey = "minPending" | "maxWaitHours" | "idleHours";

const ENDPOINT = "/api/settings/auto-publish";

const NUMBER_FIELDS: { key: NumberKey; prefix: string; suffix: string; hint: string }[] = [
  { key: "minPending", prefix: "未公開の作業PRが", suffix: "件以上", hint: "" },
  { key: "maxWaitHours", prefix: "または最古の未公開から", suffix: "時間", hint: "0で使わない" },
  { key: "idleHours", prefix: "かつ最後の作業から", suffix: "時間", hint: "0で待たない" },
];

function formatEnabledAt(iso: string | null): string {
  return iso ? formatMonthDayTime(iso) : "";
}

/**
 * 条件付きの自動公開（#6229）。全リポジトリ共通の条件で、新方式の公開フローへ切り替えたリポジトリを
 * 巡回が自動で公開する。ONにした人がその後の自動公開の承認者になるため、ONにする操作だけは確認を挟む。
 */
export function AutoPublishSettingsField() {
  const [values, setValues] = useState<Values | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<NumberKey, string>>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(ENDPOINT)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data: Values) => {
        if (!cancelled) setValues(data);
      })
      .catch(() => {
        if (!cancelled) setError("現在の値を取得できませんでした");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function save(patch: Partial<Values>) {
    if (!values) return;
    const previous = values;
    setValues({ ...values, ...patch });
    setError(null);
    try {
      const res = await fetch(ENDPOINT, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(`リクエストに失敗しました (${res.status})`);
      setValues(await res.json());
    } catch (err) {
      setValues(previous);
      setError(clientErrorMessage(err));
    }
  }

  function commitNumber(key: NumberKey) {
    const draft = drafts[key];
    if (draft === undefined || !values) return;
    const value = clampAutoPublishNumber(key, Number(draft));
    setDrafts(({ [key]: _, ...rest }) => rest);
    if (value === null) {
      const { min, max } = AUTO_PUBLISH_LIMITS[key];
      setError(`${min}〜${max}の整数で入力してください`);
      return;
    }
    if (value !== values[key]) void save({ [key]: value });
  }

  return (
    <div className="flex flex-col gap-3 border-t pt-4" data-testid="auto-publish-settings">
      <div className="flex items-center gap-1.5">
        <Label htmlFor="auto-publish-enabled">本番反映待ちのPRを、条件を満たしたら自動で公開する</Label>
        <InfoHint label="自動公開">
          新方式の公開フローへ切り替えた全リポジトリが対象です。条件を満たすと、「公開する」を押したのと同じ流れで
          公開します。点検・最終確認・マージ前の確認ラベルの関門は手動の公開と同じです。ONにした人の名義で開始し、
          OFFにすると、自動で始めた公開はmainへのマージ前に止まって確認を待ちます。中止・停止した公開と同じ内容では
          開始し直しません。
        </InfoHint>
      </div>
      <label className="flex items-center gap-2 text-sm" htmlFor="auto-publish-enabled">
        <input
          id="auto-publish-enabled"
          type="checkbox"
          checked={values?.enabled ?? false}
          disabled={values === null}
          onChange={(event) => {
            const enabled = event.target.checked;
            if (
              enabled &&
              !window.confirm(
                "自動公開をONにしますか？条件を満たしたリポジトリは、あなたの名義で本番へ公開されます（「公開する」を押したのと同じ扱い）。",
              )
            ) {
              return;
            }
            void save({ enabled });
          }}
        />
        自動で公開する
      </label>
      {values?.enabled && values.enabledBy && (
        <p className="text-xs text-muted-foreground">
          ONにした人: {values.enabledBy}（{formatEnabledAt(values.enabledAt)}）。この人の名義で公開を開始します。
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        {NUMBER_FIELDS.map((field) => (
          <label key={field.key} className="flex flex-wrap items-center gap-1.5 text-sm" htmlFor={`auto-publish-${field.key}`}>
            {field.prefix}
            <Input
              id={`auto-publish-${field.key}`}
              type="number"
              inputMode="numeric"
              min={AUTO_PUBLISH_LIMITS[field.key].min}
              max={AUTO_PUBLISH_LIMITS[field.key].max}
              value={drafts[field.key] ?? (values ? String(values[field.key]) : "")}
              disabled={values === null}
              onChange={(event) => setDrafts((current) => ({ ...current, [field.key]: event.target.value }))}
              onBlur={() => commitNumber(field.key)}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitNumber(field.key);
              }}
              className="h-8 w-20"
            />
            {field.suffix}
            {field.hint && <span className="text-xs text-muted-foreground">（{field.hint}）</span>}
          </label>
        ))}
        <label className="flex items-center gap-2 text-sm" htmlFor="auto-publish-require-no-work">
          <input
            id="auto-publish-require-no-work"
            type="checkbox"
            checked={values?.requireNoWork ?? true}
            disabled={values === null}
            onChange={(event) => void save({ requireNoWork: event.target.checked })}
          />
          かつ作業中のPR・セッションが無い
        </label>
      </div>
      <p className="text-xs text-muted-foreground">
        「作業中」はdevelop向けのopenなPRと動いているセッション、「最後の作業」はdevelopへの最新のコミット・実装の開始・
        セッションの最後の報告のうち最も新しい時刻です。判定は約10分ごとで、各リポジトリの公開画面に直近の判定が出ます。
      </p>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
