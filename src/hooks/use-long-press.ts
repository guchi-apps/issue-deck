"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** この時間押し続けたら長押し（#5990）。リングの一周もこの長さに合わせる */
export const LONG_PRESS_MS = 500;
/** これ以上指が動いたら、スクロールや取り消しとみなして長押しをやめる */
const MOVE_TOLERANCE_PX = 10;

/**
 * 短く押すと`onPress`、押し続けると`onLongPress`を呼ぶボタン用のハンドラ。
 *
 * 長押しが成立したあとに届く`click`は捨てる。**`click`が届かない端末もある**
 * （iOSは長く押すと合成しない）ので、フラグは次の`pointerdown`でも必ず下ろす
 * ——下ろさないと次の短押しが1回無視される。キーボード操作は`click`だけが来るので短押しになる。
 */
export function useLongPress({ onPress, onLongPress }: { onPress?: () => void; onLongPress?: () => void }) {
  const [pressing, setPressing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);

  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setPressing(false);
  }, []);

  useEffect(() => cancel, [cancel]);

  return {
    pressing,
    handlers: {
      onPointerDown: (event: React.PointerEvent) => {
        if (event.button !== 0) return;
        cancel();
        fired.current = false;
        origin.current = { x: event.clientX, y: event.clientY };
        setPressing(true);
        timer.current = setTimeout(() => {
          fired.current = true;
          cancel();
          onLongPress?.();
        }, LONG_PRESS_MS);
      },
      onPointerMove: (event: React.PointerEvent) => {
        const start = origin.current;
        if (!timer.current || !start) return;
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > MOVE_TOLERANCE_PX) cancel();
      },
      onPointerUp: cancel,
      onPointerLeave: cancel,
      onPointerCancel: cancel,
      onClick: () => {
        if (fired.current) {
          fired.current = false;
          return;
        }
        onPress?.();
      },
      // 長押しで出るブラウザのメニューを止める
      onContextMenu: (event: React.MouseEvent) => event.preventDefault(),
    },
  };
}
