# UIデザインの静的検出：リポジトリ全体の走査結果（#5465）

`node scripts/check-ui-design.mjs --report src` の結果（このリポジトリの`src/`。**変更はしていない**）。
検出の仕組みと除外の書き方は [ui-design-lint.md](ui-design-lint.md)。右端の「仕分け」は、
後続の是正Issue（#5464の子）で人が「装飾」か「意味あり」かを埋める欄で、ここでは空欄にしてある。

仕分けの目安は共有知識`standards/ui-design.md`の「意味を伝えている使い方は許容する」。
一覧を見た範囲では、`src/components/ui/`の影（メニュー・ダイアログ・トースト）は浮き上がる要素なので意味あり、
`notification-settings-section.tsx`の左線は状態の一件を示す通知に見えるが（#5509で装飾と判断して是正）、
全件を装飾か意味ありかに決めるのは是正Issueで行う。

#5509で通知設定画面の左端の色付き6件を仕分けた（6件とも装飾。左線を外して全周の枠に揃えた）。
#5508で`dashboard`配下の左端の色付き・グラデーション8件を仕分けた（下の一覧の仕分け列）。装飾は是正済みで、
意味ありは`design-ok`で検出から外した。件数は#5508の前の走査時点のもので、是正した行は現在の検出には出ない。

#5510で絵文字2件と大きな影10件を仕分けた。絵文字2件と、小さな操作部品の影（読み込みピル・未読コメントへ移動・FAB2つ）は装飾として是正し、
浮き上がる要素（更新通知・注釈の確認パネル・`ui/`のメニュー・ダイアログ・シート・トースト）は意味ありとして`design-ok`で除外した。

`emoji-icon`は#5507で対象を画面を描くコード（`.tsx`・`.jsx`・`.css`・`.html`）に絞った。
最初の走査の73件のうち71件は`src/lib/**/*.ts`のGitHubコメント・Slack返信の文面と判定マーカーで、
画面の問題ではないため外れ、画面にある2件だけが残っている。

## ルール別の件数

| ルール | 件数 |
|---|---|
| side-border | 10（是正・除外後は0） |
| gradient | 4（是正・除外後は0） |
| emoji-icon | 2（是正後は0） |
| heavy-shadow | 10（是正・除外後は0） |
| 除外済み（design-ok） | 0（#5508の後は4、#5510の後は10） |

## 一覧

| ファイル:行 | ルール | 該当行 | 仕分け（装飾／意味あり） |
|---|---|---|---|
| `src/app/globals.css:263` | gradient | `background-image: linear-gradient(` | 意味あり（いま進行中の区間を流れる動きで示す）。`design-ok`で除外（#5508） |
| `src/components/app-update-checker.tsx:84` | heavy-shadow | `<div className="fixed inset-x-4 bottom-4 z-50 flex items-center justify-between gap-3 rounded-lg border bg-foreground px` | 意味あり（画面下に浮かぶ通知。トーストと同じ浮き上がる要素）。`design-ok`で除外（#5510） |
| `src/components/dashboard/dependency-wait-panel.tsx:141` | emoji-icon | `<span aria-hidden>{r.satisfied === true ? "✅" : r.satisfied === false ? "⏳" : "❓"}</span>` | 装飾。lucideのCheckCircle2・Hourglass・CircleHelpへ置き換え（#5510） |
| `src/components/dashboard/fleet-repository-row.tsx:59` | side-border | `<p className="basis-full border-l-2 border-destructive/40 pl-1.5 break-words text-destructive">` | 装飾。失敗文は赤文字で伝わるため左線を外した（#5508） |
| `src/components/dashboard/image-annotation-dialog.tsx:842` | heavy-shadow | `className="absolute inset-x-3 top-16 mx-auto flex max-w-md flex-col gap-3 rounded-xl border border-white/15 bg-neutral-9` | 意味あり（暗いキャンバスに重なる確認パネル）。`design-ok`で除外（#5510） |
| `src/components/dashboard/mention-textarea.tsx:562` | gradient | `<span className="absolute inset-x-0 bottom-0 truncate bg-linear-to-t from-black/80 to-transparent px-1 pt-2 pb-0.5 text-` | 意味あり（画像上のファイル名の可読性）。`design-ok`で除外（#5508） |
| `src/components/dashboard/nightly-run-panel.tsx:311` | side-border | `className="inline-block h-2 w-3.5 shrink-0 border-l-2 border-amber-500"` | 意味あり（下限の境界線の凡例）。`design-ok`で除外（#5508） |
| `src/components/dashboard/nightly-run-panel.tsx:427` | side-border | `className="absolute inset-y-0 right-0 border-l-2 border-amber-500"` | 意味あり（下限の位置を示す境界線）。`design-ok`で除外（#5508） |
| `src/components/dashboard/plan-approval-panel.tsx:290` | gradient | `<div className="absolute inset-x-0 bottom-0 flex justify-center bg-gradient-to-b from-transparent to-muted pt-8 pb-2">` | 装飾。グラデーションを単色＋上罫線へ（#5508） |
| `src/components/dashboard/pull-request-merge-review.tsx:92` | emoji-icon | `✅ 記録済み{acknowledgement.recordedBy ? '（記録: ${acknowledgement.recordedBy}）' : ""}` | 装飾。CheckCircle2へ置き換え（#5510） |
| `src/components/dashboard/question-answer-panel.tsx:339` | gradient | `<div className="absolute inset-x-0 bottom-0 flex justify-center bg-gradient-to-b from-transparent to-muted pt-8 pb-2">` | 装飾。グラデーションを単色＋上罫線へ（#5508） |
| `src/components/dashboard/release-history-panel.tsx:938` | side-border | `<section className="mt-2 rounded border-l-2 border-red-500/40 pl-2">` | 装飾。赤い左線を上罫線へ（#5508） |
| `src/components/dashboard/scroll-to-latest-comment-button.tsx:67` | heavy-shadow | `className={cn("absolute z-10 rounded-full shadow-lg", className)}` | 装飾。`shadow-sm`へ（#5510） |
| `src/components/dashboard/settings/notification-settings-section.tsx:125` | side-border | `<p className="rounded-md border border-l-2 border-amber-300 border-l-amber-500 bg-amber-50 p-3 text-xs leading-relaxed t` | 装飾。枠・背景色・文字色・太字の見出し文で警告・エラーは伝わるため左線を外し、6件とも全周の枠に揃えた（#5509） |
| `src/components/dashboard/settings/notification-settings-section.tsx:145` | side-border | `<p className="rounded-md border border-l-2 border-amber-300 border-l-amber-500 bg-amber-50 p-3 text-xs leading-relaxed t` | 装飾。枠・背景色・文字色・太字の見出し文で警告・エラーは伝わるため左線を外し、6件とも全周の枠に揃えた（#5509） |
| `src/components/dashboard/settings/notification-settings-section.tsx:161` | side-border | `<p className="rounded-md border border-l-2 border-destructive/40 border-l-destructive bg-destructive/5 p-3 text-xs leadi` | 装飾。枠・背景色・文字色・太字の見出し文で警告・エラーは伝わるため左線を外し、6件とも全周の枠に揃えた（#5509） |
| `src/components/dashboard/settings/notification-settings-section.tsx:169` | side-border | `<p className="rounded-md border border-l-2 border-amber-300 border-l-amber-500 bg-amber-50 p-3 text-xs leading-relaxed t` | 装飾。枠・背景色・文字色・太字の見出し文で警告・エラーは伝わるため左線を外し、6件とも全周の枠に揃えた（#5509） |
| `src/components/dashboard/settings/notification-settings-section.tsx:326` | side-border | `<p className="rounded-md border border-l-2 border-destructive/40 border-l-destructive bg-destructive/5 p-3 text-xs leadi` | 装飾。枠・背景色・文字色・太字の見出し文で警告・エラーは伝わるため左線を外し、6件とも全周の枠に揃えた（#5509） |
| `src/components/dashboard/settings/notification-settings-section.tsx:338` | side-border | `<p className="rounded-md border border-l-2 border-amber-300 border-l-amber-500 bg-amber-50 p-3 text-xs leading-relaxed t` | 装飾。枠・背景色・文字色・太字の見出し文で警告・エラーは伝わるため左線を外し、6件とも全周の枠に揃えた（#5509） |
| `src/components/loading-screen.tsx:104` | heavy-shadow | `<div className="pointer-events-auto flex items-center gap-2 rounded-full border bg-background px-3 py-1.5 text-xs shadow` | 装飾。`shadow-sm`へ（枠線があり境界は保たれる。#5510） |
| `src/components/ui/alert-dialog.tsx:57` | heavy-shadow | `"fixed top-1/2 left-1/2 z-50 grid max-h-[calc(100%-2rem)] w-full max-w-sm -translate-x-1/2 -translate-y-1/2 gap-4 overfl` | 意味あり（内容の上に浮き上がる要素）。`design-ok`で除外（#5510） |
| `src/components/ui/dropdown-menu.tsx:247` | heavy-shadow | `className={cn("z-50 min-w-[96px] origin-(--radix-dropdown-menu-content-transform-origin) overflow-hidden rounded-lg bg-p` | 意味あり（内容の上に浮き上がる要素）。`design-ok`で除外（#5510） |
| `src/components/ui/sheet.tsx:65` | heavy-shadow | `"fixed z-50 flex flex-col gap-4 bg-popover bg-clip-padding text-sm text-popover-foreground shadow-lg transition duration` | 意味あり（内容の上に浮き上がる要素）。`design-ok`で除外（#5510） |
| `src/components/ui/toast.tsx:39` | heavy-shadow | `"pointer-events-auto relative flex w-full items-start gap-2 rounded-xl bg-popover p-3 text-sm text-popover-foreground ri` | 意味あり（内容の上に浮き上がる要素）。`design-ok`で除外（#5510） |

## 左の色付き線・Sparkles・グラデーション・点滅の見直し（#6483）

基準の改定（guchi-apps/docs#361。引用の左線は例外。guchi-apps/docs#363）に合わせた対応。
静的検出が拾わない灰色の線・内側の影・`animate-pulse`・Sparklesも対象にした。

| 対象 | 対応 |
|---|---|
| Issue一覧・PR一覧・ブランチ画面の選択中の左線 | 外して行全体の背景にする |
| 使用量の実行中・入力待ちの行（内側の影） | 外して背景と、アイコン＋文字のピルにする |
| 手作業の状況カード・知見の判定の左線 | 外す。状況のピルはアイコン＋文字 |
| 前の工程・前回の実行・同期の内訳・配布の判定根拠・通知設定の灰色の線 | 字下げだけにする |
| 予約実行の下限の境界線 | 外す（つまみと斜線が同じ位置を示す） |
| Sparkles（AI検索・原因をAIに聞く・アプリ内AIの設定・おまかせ） | 操作に合うアイコンにするか、文字だけにする |
| 点・バー・ロケットの点滅、進捗バーの流れる光 | 止めて、回転アイコン＋文字で示す |
| Markdownの引用の左線 | 残す（引用は例外） |
| 公開画面の出来事・履歴・知見の階層などの細い線、ブランチグラフの系統線 | 残す（区切り線・ツリー線） |
| 工程の斜線・点線、下限の範囲の斜線 | 残す（状態や範囲の塗り分け） |
| 添付画像のファイル名の下地のグラデーション | 残す（画像の上の文字の可読性） |
| iOSアクセサリの角の図 | 残す（部品の形を描いた図） |
| 読み込みのスケルトン・読み込みバー・ボタン外周をなぞる実行中表示 | 残す（読み込み・実行中の表示で、装飾の点滅ではない） |
| 移動先を示す1回のリング・長押しのリング | 残す（操作への反応） |
