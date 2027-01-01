"use client";

import { useEffect, useState } from "react";

import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  BULK_RESERVE_MODEL_GROUPS,
  describeBulkReserveModel,
  parseBulkReserveModelChoice,
} from "@/lib/app-settings";
import type { PublicationReviewOptions } from "@/lib/dispatch/publication-review-options";

/** 「設定のまま」の選択値。Selectは空文字を値にできないため、`BULK_RESERVE_MODEL_DEFAULT`は使わない */
export const PUBLISH_REVIEW_AI_SETTING = "setting";

/** 開始の指定へ直す。「設定のまま」は送らない */
export function publishReviewModelOption(value: string): string | undefined {
  return value === PUBLISH_REVIEW_AI_SETTING ? undefined : value;
}

/** 公開の確認の「全体レビューのAI」（#6788） */
export function PublishReviewAiSelect({
  repositoryFullNames,
  value,
  onChange,
}: {
  repositoryFullNames: string[];
  value: string;
  onChange: (value: string) => void;
}) {
  const [options, setOptions] = useState<PublicationReviewOptions | null>(null);
  const query = repositoryFullNames.map((name) => `repo=${encodeURIComponent(name)}`).join("&");

  useEffect(() => {
    let active = true;
    // 取れなくても選択と公開はできる（注意と「設定のまま」の中身が出ないだけ）
    fetch(`/api/repositories/publish-flow/review-ai?${query}`)
      .then(async (res) => (res.ok ? ((await res.json()) as PublicationReviewOptions) : null))
      .then((next) => {
        if (active) setOptions(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [query]);

  const settingLabel = options?.settingLabel ? `設定のまま（${options.settingLabel}）` : "設定のまま";
  const choice = parseBulkReserveModelChoice(value);
  const blocked = options?.unavailable?.[choice?.agent ?? "default"] ?? [];
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-left">
      <label htmlFor="publish-review-ai" className="text-xs font-semibold">
        全体レビューのAI{repositoryFullNames.length > 1 ? "（全件共通）" : ""}
      </label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id="publish-review-ai" className="w-full min-w-0">
          <SelectValue>{choice ? describeBulkReserveModel(value) : settingLabel}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={PUBLISH_REVIEW_AI_SETTING}>{settingLabel}</SelectItem>
          {BULK_RESERVE_MODEL_GROUPS.map((group) => (
            <SelectGroup key={group.label}>
              <SelectSeparator />
              <SelectLabel>{group.label}</SelectLabel>
              {group.options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">
        この公開だけに効き、差分の本体の確認に使います（軽いファイルは軽いモデル）。
        {choice?.agent === "codex" ? "自動修正と版上げ・更新履歴はClaudeで行います。" : "版上げと更新履歴はClaudeで作ります。"}
      </p>
      {blocked.length > 0 && (
        <p role="alert" className="text-xs break-words text-amber-700 dark:text-amber-300">
          {blocked.map((name) => name.split("/").at(-1)).join("、")}
          の全体レビューを実行できるホストがいまありません。このまま公開すると点検で止まります。
        </p>
      )}
    </div>
  );
}
