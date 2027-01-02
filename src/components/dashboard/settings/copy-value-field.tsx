"use client";

import { Check, Copy } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** 鍵や値を読み取り専用で出し、1回押すだけでコピーできるようにする欄 */
export function CopyValueField({ value, label }: { value: string; label: string }) {
  // コピーした値を覚える。値が入れ替われば「コピーしました」は自然に消える
  const [copied, setCopied] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  async function copy() {
    setFailed(false);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
    } catch {
      setFailed(true);
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-2">
        <Input value={value} readOnly aria-label={label} className="min-w-0 flex-1 font-mono" />
        <Button type="button" variant="outline" size="sm" className="h-9 shrink-0" onClick={() => void copy()}>
          {copied === value ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
          {copied === value ? "コピーしました" : "コピー"}
        </Button>
      </div>
      {failed && <p className="text-xs text-destructive">コピーできませんでした。欄を選んでコピーしてください。</p>}
    </div>
  );
}
