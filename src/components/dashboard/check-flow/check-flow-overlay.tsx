"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { CircleCheckBig, X } from "lucide-react";

import { FlowFooterProvider } from "@/components/dashboard/check-flow/flow-actions";
import { Button } from "@/components/ui/button";
import { useLockBodyScroll } from "@/hooks/use-check-flow";
import { useScrollToTop } from "@/hooks/use-scroll-to-top";
import {
  CHECK_FLOW_START,
  mergeCheckFlowOrder,
  nextCheckFlowKey,
  parseCheckFlowKey,
  postponeCheckFlowKey,
  type CheckFlowKey,
} from "@/lib/check-flow/queue";

/**
 * 確認待ちを順に処理する全画面（#6677。スマホのみ）。上に「閉じる」と「3 / 7」、
 * 下に「あとで」と主操作を固定する。主操作は各パネルが`FlowActions`で差し込む。
 */
export function CheckFlowOverlay({
  value,
  liveKeys,
  ready,
  renderItem,
  onShow,
  onClose,
}: {
  /** URLの`checkflow`（項目のキーか、先頭から始める`1`） */
  value: string;
  /** いま確認待ちの項目（並び順どおり） */
  liveKeys: readonly CheckFlowKey[];
  /** 対象の取得が出そろったか。そろう前に先頭を決めない */
  ready: boolean;
  renderItem: (key: CheckFlowKey) => ReactNode;
  onShow: (key: CheckFlowKey) => void;
  onClose: () => void;
}) {
  useLockBodyScroll(true);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const [order, setOrder] = useState<CheckFlowKey[]>([]);

  const parsed = parseCheckFlowKey(value);
  const current: CheckFlowKey | null = parsed
    ? (value as CheckFlowKey)
    : value === CHECK_FLOW_START && ready
      ? (liveKeys[0] ?? null)
      : null;

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  useScrollToTop(scrollContainerRef, current ?? undefined);

  // 描画中の状態更新（開いている間の並びを、新しく増えた項目で伸ばす）
  const merged = mergeCheckFlowOrder(order, liveKeys);
  const complete = current && !merged.includes(current) ? [current, ...merged] : merged;
  if (complete !== order) setOrder(complete);

  useEffect(() => {
    if (value === CHECK_FLOW_START && current) onShow(current);
  }, [value, current, onShow]);

  const next = current ? nextCheckFlowKey(complete, current, liveKeys) : null;
  const resolved = current !== null && ready && !liveKeys.includes(current);
  const position = current ? complete.indexOf(current) + 1 : 0;

  function postpone() {
    if (!current || !next) return onClose();
    setOrder(postponeCheckFlowKey(complete, current));
    onShow(next);
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="確認待ち"
      data-check-flow=""
      className="fixed inset-0 z-[45] flex flex-col bg-background md:hidden"
    >
      <header className="flex items-center gap-2 border-b px-2 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
        <Button variant="ghost" size="sm" onClick={onClose}>
          <X />
          閉じる
        </Button>
        <span className="ml-auto pr-2 text-sm font-semibold tabular-nums" data-testid="check-flow-position">
          {position > 0 && `${position} / ${complete.length}`}
        </span>
      </header>

      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <FlowFooterProvider value={footer}>
          {current ? (
            <div key={current}>{renderItem(current)}</div>
          ) : ready ? (
            <div className="flex flex-col items-center gap-2 py-16 text-center">
              <CircleCheckBig className="size-8 text-emerald-600" aria-hidden />
              <p className="text-sm font-semibold">確認待ちはありません</p>
            </div>
          ) : (
            <p className="py-16 text-center text-sm text-muted-foreground" role="status">
              確認待ちを読み込み中...
            </p>
          )}
        </FlowFooterProvider>
      </div>

      <footer className="flex items-stretch gap-2 border-t bg-card px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {current && !resolved && next && (
          <Button variant="outline" className="min-h-11" onClick={postpone}>
            あとで
          </Button>
        )}
        <div
          ref={setFooter}
          data-testid="check-flow-actions"
          className="flex min-w-0 flex-1 flex-wrap items-stretch gap-2 empty:hidden [&>*]:min-h-11 [&>*]:flex-1"
        />
        {resolved && (
          <Button className="min-h-11 flex-1" onClick={() => (next ? onShow(next) : onClose())}>
            {next ? "次へ" : "確認を終える"}
          </Button>
        )}
      </footer>
    </div>
  );
}
