"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DependencyScheduleAction } from "@/lib/dispatch/dependency-wait";
import { startOfJstDayMs, toJstParts } from "@/lib/format-date-time";

const PRESETS = [
  { days: 1, label: "明日" },
  { days: 3, label: "3日後" },
  { days: 7, label: "1週間後" },
] as const;

const ACTIONS: { value: DependencyScheduleAction; label: string; description: string }[] = [
  { value: "resume", label: "自動で再開する", description: "セッションを起こし、待っていた内容を確かめてから作業を続けます" },
  { value: "confirm", label: "確認待ちに戻す", description: "その日時に、もう一度あなたの確認を求めます" },
  { value: "ready", label: "未着手に戻す", description: "待機を解除して「未着手」に表示します。自動では始めません" },
];

/** n日後の9:00（日本時間）を`datetime-local`の値にする */
function presetValue(days: number): string {
  const ms = startOfJstDayMs(new Date(), days);
  const parts = ms === null ? null : toJstParts(ms);
  if (!parts) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T09:00`;
}

/** 依存待ちの「日時を決めて待つ」（#6730）。入力の日時は日本時間として送る */
export function DependencyScheduleForm({
  busy,
  onSubmit,
  onCancel,
  allowResume = true,
}: {
  busy: boolean;
  onSubmit: (until: string, then: DependencyScheduleAction) => Promise<void>;
  onCancel: () => void;
  /** 依存先を持たない日付待ち（#6742）では「自動で再開」を出さない */
  allowResume?: boolean;
}) {
  const actions = allowResume ? ACTIONS : ACTIONS.filter((item) => item.value !== "resume");
  const [value, setValue] = useState(() => presetValue(7));
  const [action, setAction] = useState<DependencyScheduleAction>(allowResume ? "resume" : "confirm");

  return (
    <div data-testid="dependency-schedule-form" className="flex flex-col gap-2 border-t border-dashed pt-2">
      <p className="text-xs text-muted-foreground">いつまで待つか（日本時間）</p>
      <div className="flex flex-wrap gap-2">
        {PRESETS.map((preset) => (
          <Button
            key={preset.days}
            type="button"
            size="sm"
            variant={value === presetValue(preset.days) ? "secondary" : "outline"}
            aria-pressed={value === presetValue(preset.days)}
            onClick={() => setValue(presetValue(preset.days))}
          >
            {preset.label}
          </Button>
        ))}
        <Input
          type="datetime-local"
          aria-label="待つ日時"
          className="w-auto"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </div>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1 text-xs text-muted-foreground">その日時になったら</legend>
        {actions.map((item) => (
          <label
            key={item.value}
            className="flex cursor-pointer items-start gap-2 rounded-md border p-2 has-[:checked]:border-primary has-[:checked]:bg-primary/5"
          >
            <input
              type="radio"
              name="dependency-schedule-action"
              className="mt-1"
              checked={action === item.value}
              onChange={() => setAction(item.value)}
            />
            <span className="flex flex-col">
              <span className="font-medium">{item.label}</span>
              <span className="text-xs text-muted-foreground">{item.description}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={busy || !value} onClick={() => void onSubmit(value.replace("T", " "), action)}>
          この内容で待つ
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>
          やめる
        </Button>
      </div>
    </div>
  );
}
