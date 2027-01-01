"use client";

import { useRef, useState, type ReactNode } from "react";
import { CircleCheckBig, X } from "lucide-react";

import { FlowFooterProvider } from "@/components/dashboard/check-flow/flow-actions";
import { Button } from "@/components/ui/button";
import { useLockBodyScroll } from "@/hooks/use-check-flow";
import { useScrollToTop } from "@/hooks/use-scroll-to-top";
import { parseCheckFlowKey, type CheckFlowKey } from "@/lib/check-flow/queue";

/**
 * 確認待ちの1件を処理するモーダル（#6677・#6789。スマホのみ）。IssueやPRの詳細の上に重ね、
 * 閉じると下の画面が残る。主操作は各パネルが`FlowActions`で下端へ差し込む。
 */
export function CheckFlowOverlay({
  value,
  liveKeys,
  ready,
  renderItem,
  onClose,
}: {
  /** URLの`checkflow`（項目のキー） */
  value: string;
  /** いま確認待ちの項目。ここに無くなったら処理済み */
  liveKeys: readonly CheckFlowKey[];
  /** 対象の取得が出そろったか。そろう前に処理済みと言わない */
  ready: boolean;
  renderItem: (key: CheckFlowKey) => ReactNode;
  onClose: () => void;
}) {
  useLockBodyScroll(true);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const current: CheckFlowKey | null = parseCheckFlowKey(value) ? (value as CheckFlowKey) : null;

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  useScrollToTop(scrollContainerRef, current ?? undefined);

  const resolved = current !== null && ready && !liveKeys.includes(current);

  return (
    <div
      className="fixed inset-0 z-[45] flex flex-col bg-black/60 px-2 pt-[calc(env(safe-area-inset-top)+3.5rem)] pb-[max(0.5rem,env(safe-area-inset-bottom))] md:hidden"
      data-check-flow-backdrop=""
      onClick={(event) => {
        // 暗幕を押したときだけ閉じる（中身の操作は伝播してきても無視する）
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="確認待ち"
        data-check-flow=""
        className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border bg-background shadow-xl"
      >
        <header className="flex items-center justify-between border-b py-1.5 pr-2 pl-4">
          <span className="text-sm font-semibold">確認待ち</span>
          <Button variant="ghost" size="sm" onClick={onClose}>
            <X />
            閉じる
          </Button>
        </header>

        <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <FlowFooterProvider value={footer}>
            {current ? (
              <div key={current}>{renderItem(current)}</div>
            ) : (
              <div className="flex flex-col items-center gap-2 py-16 text-center">
                <CircleCheckBig className="size-8 text-emerald-600" aria-hidden />
                <p className="text-sm font-semibold">確認待ちはありません</p>
              </div>
            )}
          </FlowFooterProvider>
        </div>

        <footer className="flex items-stretch gap-2 border-t bg-card px-3 py-2 has-[>div:empty:only-child]:hidden">
          <div
            ref={setFooter}
            data-testid="check-flow-actions"
            className="flex min-w-0 flex-1 flex-wrap items-stretch gap-2 empty:hidden [&>*]:min-h-11 [&>*]:flex-1"
          />
          {resolved && (
            <Button className="min-h-11 flex-1" onClick={onClose}>
              閉じる
            </Button>
          )}
        </footer>
      </div>
    </div>
  );
}
