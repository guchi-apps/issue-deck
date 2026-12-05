/**
 * 設定画面を画面いっぱいに出すための`DialogContent`のクラス（#5889）。PCとスマホで共有する。
 *
 * 中央寄せ・角丸・最大幅の既定をすべて打ち消す。下端は、`viewport`に`viewportFit: "cover"`が無く
 * `env(safe-area-inset-bottom)`が0になり得るため、固定の余白との大きい方を取る
 * （iOSアプリはWebViewを下端の安全領域まで広げている）。
 */
export const FULL_SCREEN_SETTINGS_CLASS =
  "top-0 left-0 flex h-dvh max-h-none w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none p-0 pt-[env(safe-area-inset-top)] pb-[max(1.25rem,env(safe-area-inset-bottom))] ring-0 sm:max-w-none";
