"use client";

import type { ReactNode } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

/**
 * 「公開する」の確認（#5908）。`window.confirm`はiPhoneではOS標準のモーダルになるため、
 * 公開の確認は自作のモーダルで出す。公開画面と「まとめて公開」で共用する
 */
export function PublishConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  rows,
  disabled = false,
  onConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  /** 押す前に確かめる内容 */
  rows: { label: string; value: ReactNode }[];
  disabled?: boolean;
  onConfirm: () => void;
  /** 確認内容の下に置く指定欄（全体レビューのAI・#6788） */
  children?: ReactNode;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <dl className="flex min-w-0 flex-col gap-1.5 rounded-md border p-2 text-xs">
          {rows.map((row) => (
            <div key={row.label} className="flex min-w-0 gap-2">
              <dt className="w-24 shrink-0 text-muted-foreground">{row.label}</dt>
              <dd className="min-w-0 break-words">{row.value}</dd>
            </div>
          ))}
        </dl>
        {children}
        <AlertDialogFooter>
          <AlertDialogCancel>キャンセル</AlertDialogCancel>
          <AlertDialogAction variant="default" disabled={disabled} onClick={onConfirm}>
            公開する
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
