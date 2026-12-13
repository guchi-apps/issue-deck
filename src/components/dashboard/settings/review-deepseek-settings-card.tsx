"use client";

import { useEffect, useState } from "react";
import { Globe } from "lucide-react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ScopeChip, SettingField, SettingsCard } from "@/components/dashboard/settings/ai-model-layout";
import { clientErrorMessage } from "@/lib/client-error-message";
import type { DeepSeekBalanceResult } from "@/lib/claude/deepseek";
import {
  REVIEW_DEEPSEEK_MODEL_OPTIONS,
  REVIEW_DEEPSEEK_OFF,
  REVIEW_DEEPSEEK_TARGET_OPTIONS,
  type ReviewDeepSeekModelSetting,
  type ReviewDeepSeekSetting,
  type ReviewDeepSeekTarget,
} from "@/lib/review-deepseek";

type Values = {
  model: ReviewDeepSeekModelSetting;
  targets: ReviewDeepSeekTarget[];
  balance: DeepSeekBalanceResult;
};

const ENDPOINT = "/api/settings/review-deepseek";

/**
 * 公開リポジトリのレビューをDeepSeekで実行する設定（#6290。`docs/deepseek.md`）。
 * 本番レビューのカードと同じく、専用APIで読み書きし、変えた時点で保存する（区分下部の保存バーには載らない）。
 */
export function ReviewDeepSeekSettingsCard({
  onLoaded,
}: {
  /** 読み込み・保存のたびに現在の値を知らせる（区分の「いまの実行内容」へ出すため） */
  onLoaded?: (setting: ReviewDeepSeekSetting) => void;
} = {}) {
  const [values, setValues] = useState<Values | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (values) onLoaded?.({ model: values.model, targets: values.targets });
  }, [values, onLoaded]);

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

  async function save(patch: Partial<Pick<Values, "model" | "targets">>) {
    if (!values) return;
    const previous = values;
    setValues({ ...values, ...patch });
    setError(null);
    setSaving(true);
    try {
      const res = await fetch(ENDPOINT, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(`リクエストに失敗しました (${res.status})`);
      setValues((await res.json()) as Values);
    } catch (err) {
      setValues(previous);
      setError(clientErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const off = values?.model === REVIEW_DEEPSEEK_OFF;

  return (
    <SettingsCard
      id="review-deepseek-settings"
      step="2"
      icon={Globe}
      iconClassName="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
      title="公開リポジトリのレビュー"
      scope={<ScopeChip tone="green">DeepSeek API・従量課金</ScopeChip>}
      description="公開リポジトリの計画レビュー・コードレビュー・全体レビューを、DeskMiniのClaude CodeからDeepSeekのモデルで実行します。非公開リポジトリは、それぞれのレビューの設定どおりに実行します。全リポジトリ共通で、変えた時点で保存されます。"
    >
      {values === null ? (
        <p className="text-xs text-muted-foreground">{error ?? "読み込み中…"}</p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <SettingField
              id="review-deepseek-model"
              label="モデル"
              help={off ? "「使わない」の間は、右のチェックを変更できません。" : "公開と確かめられたリポジトリのレビューだけに使います。"}
            >
              <Select
                value={values.model}
                disabled={saving}
                onValueChange={(value) => save({ model: value as ReviewDeepSeekModelSetting })}
              >
                <SelectTrigger id="review-deepseek-model" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {REVIEW_DEEPSEEK_MODEL_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </SettingField>

            <fieldset className="flex flex-col gap-1.5" disabled={saving || off}>
              <legend className="mb-1 text-sm font-semibold">DeepSeekで実行するレビュー</legend>
              {REVIEW_DEEPSEEK_TARGET_OPTIONS.map((option) => {
                const checked = values.targets.includes(option.value);
                return (
                  <label key={option.value} className="flex items-start gap-2 text-sm aria-disabled:opacity-60" aria-disabled={off || undefined}>
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={checked}
                      onChange={() =>
                        save({
                          targets: checked
                            ? values.targets.filter((target) => target !== option.value)
                            : [...values.targets, option.value],
                        })
                      }
                    />
                    <span>
                      {option.label}
                      <span className="block text-xs text-muted-foreground">{option.help}</span>
                    </span>
                  </label>
                );
              })}
            </fieldset>
          </div>

          <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            <div className="rounded-md border px-3 py-2">
              <p className="mb-1 font-semibold">DeepSeekへ送るもの</p>
              <ul className="list-disc pl-4 text-muted-foreground">
                <li>公開リポジトリのコード・Issue・PR</li>
                <li>レビュー用の指示文と、対象リポジトリのCLAUDE.md</li>
                <li>統合検証の結果（機密を伏せたもの。全体レビューのみ）</li>
              </ul>
            </div>
            <div className="rounded-md border px-3 py-2">
              <p className="mb-1 font-semibold">送らないもの</p>
              <ul className="list-disc pl-4 text-muted-foreground">
                <li>個人設定・メモリ・共有知識（~/apps/_docs）</li>
                <li>Issueに貼られた画像</li>
                <li>作業フォルダの外のファイル・他のリポジトリ（全体レビューで非公開の連携資料・Secrets名がある回はClaudeで実行）</li>
              </ul>
            </div>
          </div>

          <BalanceLine balance={values.balance} />
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
      )}
    </SettingsCard>
  );
}

function BalanceLine({ balance }: { balance: DeepSeekBalanceResult }) {
  if (!balance.keyRegistered) {
    return (
      <p className="flex flex-wrap items-center gap-1.5 border-t pt-2 text-xs">
        APIキー <ScopeChip tone="amber">未登録</ScopeChip>
        <span className="text-muted-foreground">
          共有トークン画面で DEEPSEEK_API_KEY を登録してください。未登録のまま選ぶと、公開リポジトリのレビューは失敗として報告されます。
        </span>
      </p>
    );
  }
  return (
    <p className="flex flex-wrap items-center gap-1.5 border-t pt-2 text-xs">
      APIキー <ScopeChip tone="green">登録済み</ScopeChip>
      {balance.balances.map((item) => (
        <span key={item.currency} className="flex items-center gap-1.5">
          残高 <ScopeChip tone="muted">{`${item.total.toFixed(2)} ${item.currency}`}</ScopeChip>
        </span>
      ))}
      {balance.isAvailable === false && <ScopeChip tone="rose">残高不足</ScopeChip>}
      {balance.isAvailable === null && <span className="text-muted-foreground">残高を取得できませんでした</span>}
    </p>
  );
}
