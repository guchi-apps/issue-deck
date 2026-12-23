// 不適切なデザインの静的検出（scripts/check-ui-design.mjs）の振る舞いを固定する（#5465）。

import { describe, expect, it } from "vitest";

import { scanText } from "./check-ui-design.mjs";

const rules = (text) => scanText(text).filter((f) => !f.excluded).map((f) => f.rule);

describe("check-ui-design", () => {
  it("左端の色付きボーダーを検出する", () => {
    expect(rules('<div className="border-l-4 border-blue-500 p-2">')).toEqual(["side-border"]);
    expect(rules('<div className="border-l-2 border-destructive/40">')).toEqual(["side-border"]);
  });

  it("色の無い左ボーダーや通常の枠は検出しない", () => {
    expect(rules('<div className="border-l pl-2">')).toEqual([]);
    expect(rules('<div className="border border-border">')).toEqual([]);
  });

  it("グラデーションを検出し、繰り返しパターンは見ない", () => {
    expect(rules('<div className="bg-gradient-to-r from-blue-500">')).toEqual(["gradient"]);
    expect(rules("background: linear-gradient(red, blue)")).toEqual(["gradient"]);
    expect(rules('"bg-[repeating-linear-gradient(90deg,red_0_3px,transparent_3px_6px)]"')).toEqual([]);
  });

  it("絵文字を検出し、✓や×のようなテキスト記号とコメント行は見ない", () => {
    expect(rules("<button>🚀 開始</button>")).toEqual(["emoji-icon"]);
    expect(rules('{ok ? "✅" : "❌"}')).toEqual(["emoji-icon"]);
    expect(rules('{ok ? "✓" : "×"}')).toEqual([]);
    expect(rules("// 🚀 ここはコメント")).toEqual([]);
  });

  it("絵文字の対象は画面を描くコードだけで、.ts の文面・マーカーは見ない", () => {
    const active = (text, file) => scanText(text, file).filter((f) => !f.excluded).map((f) => f.rule);
    expect(active("<span>✅ 記録済み</span>", "src/components/a.tsx")).toEqual(["emoji-icon"]);
    expect(active('lines.push("⚠️ **終了しました**");', "src/lib/dispatch/session-wrapup.ts")).toEqual([]);
    expect(active('["🔍", "planner"],', "src/lib/github/comment-source.ts")).toEqual([]);
    // 絵文字以外のルールは .ts でも見る
    expect(active('"shadow-lg"', "src/lib/x.ts")).toEqual(["heavy-shadow"]);
  });

  it("大きな影を検出する", () => {
    expect(rules('<div className="shadow-lg">')).toEqual(["heavy-shadow"]);
    expect(rules('<div className="shadow-sm">')).toEqual([]);
  });

  it("design-ok: <理由> を同じ行・直前の行に書くと除外される", () => {
    const same = scanText('<div className="shadow-lg"> {/* design-ok: 浮き上がるメニュー */}');
    expect(same[0].excluded).toBe(true);
    expect(same[0].reason).toBe("浮き上がるメニュー");
    const prev = scanText('// design-ok: 浮き上がるトースト\n<div className="shadow-xl">');
    expect(prev[0].excluded).toBe(true);
  });

  it("理由の無い design-ok では除外されない", () => {
    expect(scanText('<div className="shadow-lg"> // design-ok:')[0].excluded).toBe(false);
  });

  it("左右の色付き線は design-ok があっても除外しない", () => {
    expect(rules('// design-ok: 引用の左線\n<blockquote className="border-l-2 border-primary">')).toEqual([
      "side-border",
    ]);
  });

  // session-usage-panel.tsx の実行中・待機中の行（修正前の状態。#6486）
  it("内側の影で描いた左線を検出する", () => {
    const running =
      'liveSession?.statusTone === "running" && "bg-emerald-600/[0.08] shadow-[inset_3px_0_0_0] shadow-emerald-600 dark:bg-emerald-400/10 dark:shadow-emerald-400",';
    const waiting =
      'liveSession?.statusTone === "waiting" && "bg-amber-600/[0.08] shadow-[inset_3px_0_0_0] shadow-amber-600 dark:bg-amber-400/10 dark:shadow-amber-400",';
    expect(rules(`${running}\n${waiting}`)).toEqual(["side-border", "side-border"]);
    expect(rules('<div className="shadow-[inset_-2px_0_0_var(--primary)]">')).toEqual(["side-border"]);
    expect(rules("box-shadow: inset 4px 0 0 0 red;")).toEqual(["side-border"]);
  });

  it("上下の線・1pxの区切り線・ぼかしのある影は左線にしない", () => {
    expect(rules('<div className="shadow-[inset_0_-2px_0_0]">')).toEqual([]);
    expect(rules('<div className="shadow-[inset_1px_0_0_0]">')).toEqual([]);
    expect(rules("box-shadow: inset 3px 0 8px black;")).toEqual([]);
    expect(rules('<div className="shadow-[inset_3px_3px_0_0]">')).toEqual([]);
  });

  it("Sparklesアイコンの使用箇所を検出し、import行は数えない", () => {
    expect(rules('<Sparkles className="size-3" />')).toEqual(["sparkles-icon"]);
    expect(rules("icon={Sparkles}")).toEqual(["sparkles-icon"]);
    expect(rules("{ icon: Sparkles }")).toEqual(["sparkles-icon"]);
    expect(rules('import { Loader2, Sparkles, Wrench } from "lucide-react";\n  Sparkles,')).toEqual([]);
  });

  it("全大文字の指定を検出し、toUpperCase とコメント行は見ない", () => {
    expect(rules('<p className="text-xs uppercase tracking-wide">')).toEqual(["uppercase"]);
    expect(rules('<p className="sm:uppercase">')).toEqual(["uppercase"]);
    expect(rules("text-transform: uppercase;")).toEqual(["uppercase"]);
    expect(rules("login.slice(0, 2).toUpperCase()")).toEqual([]);
    expect(rules("// uppercase にはしない")).toEqual([]);
  });
});
