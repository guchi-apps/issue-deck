"use client";

import { useState } from "react";
import { Pencil } from "lucide-react";

import { PLAN_CHANGE_CLASS } from "@/components/dashboard/plan-change-class";
import { Textarea } from "@/components/ui/textarea";
import { PLAN_OUTLINE_LABEL, type PlanOutlineItem, type PlanOutlineSection } from "@/lib/check-flow/plan-outline";
import { cn } from "@/lib/utils";

const TONE: Record<PlanOutlineSection, string> = {
  purpose: "text-foreground",
  add: "text-emerald-700 dark:text-emerald-400",
  change: "text-blue-700 dark:text-blue-300",
  remove: "text-destructive",
  concern: "text-amber-700 dark:text-amber-400",
};

/** 計画の要点。項目をタップすると、その項目への指示を書ける（#6677） */
export function PlanOutline({
  items,
  notes,
  onChangeNote,
  disabled = false,
  changedIds,
}: {
  items: readonly PlanOutlineItem[];
  notes: Readonly<Record<string, string>>;
  onChangeNote: (id: string, value: string) => void;
  disabled?: boolean;
  /** 前回の計画から追加・変更された項目。本文を赤字にする（#6732） */
  changedIds?: ReadonlySet<string>;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <ul aria-label="計画の要点" className="divide-y rounded-md border">
      {items.map((item) => {
        const note = notes[item.id] ?? "";
        const open = openId === item.id;
        return (
          <li key={item.id} className="px-3 py-2">
            <button
              type="button"
              className="flex w-full items-start gap-2 text-left text-sm"
              aria-expanded={open}
              disabled={disabled}
              onClick={() => setOpenId(open ? null : item.id)}
            >
              <span className={cn("w-8 shrink-0 text-xs font-semibold leading-5", TONE[item.section])}>
                {PLAN_OUTLINE_LABEL[item.section]}
              </span>
              <span className="min-w-0 flex-1 break-words">
                {changedIds?.has(item.id) ? (
                  <ins className={PLAN_CHANGE_CLASS}>{item.text}</ins>
                ) : (
                  item.text
                )}
              </span>
              <Pencil className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            </button>
            {open ? (
              <Textarea
                aria-label={`${PLAN_OUTLINE_LABEL[item.section]}「${item.text}」への指示`}
                className="mt-2"
                rows={2}
                value={note}
                disabled={disabled}
                autoFocus
                onChange={(event) => onChangeNote(item.id, event.target.value)}
              />
            ) : (
              note.trim() && (
                <p className="mt-1 ml-10 border-l-2 border-amber-500/60 bg-amber-500/10 px-2 text-xs">
                  指示: {note}
                </p>
              )
            )}
          </li>
        );
      })}
    </ul>
  );
}
