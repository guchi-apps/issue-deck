"use client";

import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { BodyCleanupButton } from "@/components/dashboard/body-cleanup-button";
import { ImageExtractButton } from "@/components/dashboard/image-extract-button";
import { getRepoIssueSuggestions, MentionTextarea } from "@/components/dashboard/mention-textarea";
import { StartImplementationDialog } from "@/components/dashboard/start-implementation-dialog";
import type { ClaudeLocalModelSetting, CodexModelSetting, DefaultDispatchAgent } from "@/lib/app-settings";
import { buildLocalSessionCommand, canStartLocalSession } from "@/lib/local-session";
import type { Issue } from "@/types/issue";
import type { ConnectedRepository } from "@/types/repository";
import {
  buildIosExtensionIssue,
  DEFAULT_IOS_WIDGET_SIZES,
  DEFAULT_WATCH_COMPLICATION_SHAPES,
  IOS_EXTENSION_KINDS,
  IOS_EXTENSION_KIND_LABELS,
  IOS_WIDGET_SIZES,
  iosExtensionIssueLabels,
  iosPlacementLabel,
  WATCH_COMPLICATION_SHAPES,
  WATCH_EXTENSION_KINDS,
  type IosExtensionFeature,
  type IosExtensionKind,
  type IosExtensionPlatform,
  type IosWidgetSizeFamily,
  type WatchComplicationFamily,
  type WatchExtensionKind,
} from "@/lib/ios-extensions";
import { cn } from "@/lib/utils";

export type IosExtensionIssueTarget = {
  repositoryFullName: string;
  /** 編集・削除依頼のときだけ。追加のときはnull */
  feature: IosExtensionFeature | null;
  /** 削除依頼（#6056）。未指定は、featureがあれば編集・無ければ追加 */
  mode?: "delete";
};

/** 起票後の「実装を開始」（`StartImplementationDialog`）に渡す値。作成フォームと同じもの */
export type IosExtensionStartProps = {
  repositories: ConnectedRepository[];
  /** `#123`のIssue補完の候補 */
  issues: Issue[];
  /**
   * 実装開始で届く更新（`11.local`の付与など）の反映先。**画面を移さず一覧へ入れるだけのものを渡す**
   * （詳細を開く`onCreated`をつなぐと、実行先を選んだ直後に画面が切り替わる。#1434）。
   * 詳細へ移るのは実装開始ダイアログを閉じたときで、このダイアログ側が`onCreated`を呼ぶ（#4172）
   */
  onIssueUpdated: (issue: Issue) => void;
  onNightlyRunQueued?: () => void;
  claudeLocalModel: ClaudeLocalModelSetting;
  codexModel: CodexModelSetting;
  defaultDispatchAgent?: DefaultDispatchAgent;
  dispatchFailoverEnabled?: boolean;
  dispatchFailoverThresholdPercent?: number;
};

/**
 * iOS拡張の追加・編集依頼（#3708）。種類別テンプレートでIssueを起票するだけで、Swiftは生成しない。
 * 起票は通常のIssue作成API（`POST /api/issues`）で、実装は通常の実装エージェント経路に任せる。
 *
 * 通常のIssue起案と同じく「作成」と「作成+実装開始」を選べる（#4171）。どちらも起票後は
 * ダイアログを閉じて拡張の一覧へ戻り、「作成+実装開始」だけ実行先を選ぶ「実装を開始」を開く。
 * 実装開始ダイアログはフォームを閉じても残るよう、フォームの外（この関数）が持つ。
 */
export function IosExtensionIssueDialog({
  target,
  repositories,
  start,
  onClose,
  onCreated,
}: {
  target: IosExtensionIssueTarget | null;
  repositories: string[];
  start: IosExtensionStartProps;
  onClose: () => void;
  /** 実装開始ダイアログを閉じたときにIssue詳細を開く（計画の承認パネルは詳細にしか出ない。#4172） */
  onCreated: (issue: Issue) => void;
}) {
  // 「作成+実装開始」で起票したIssue。一覧は反映済みで、表示用に最新の更新を持つ
  const [startTarget, setStartTarget] = useState<Issue | null>(null);
  const startRepository = startTarget
    ? start.repositories.find((repo) => repo.fullName === startTarget.repositoryFullName)
    : undefined;

  return (
    <>
      <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
        {/* 既定では先頭のリポジトリ欄へ自動でフォーカスが当たり、iOSがその選択肢を開いてしまうため、
            開いた直後のフォーカスはダイアログの枠へ置く（#6013） */}
        <DialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
        >
          {target && (
            <DialogForm
              key={`${target.repositoryFullName}:${target.feature?.key}:${target.mode ?? ""}`}
              target={target}
              repositories={repositories}
              start={start}
              onClose={onClose}
              onCreatedAndStart={setStartTarget}
            />
          )}
        </DialogContent>
      </Dialog>

      {startTarget && (
        <StartImplementationDialog
          issue={startTarget}
          open
          onOpenChange={(nextOpen) => {
            if (nextOpen) return;
            // 計画の承認パネル・計画コメントはIssue詳細にしか出ないため、実行先を選び終えたら
            // （キャンセルでも）詳細へ移る。通常の作成フォームと同じ挙動にする
            const target = startTarget;
            setStartTarget(null);
            if (target) onCreated(target);
          }}
          onIssueUpdated={(updated) => {
            // 閉じた後に届いた更新で開き直さない（#1434）
            setStartTarget((prev) => (prev ? updated : prev));
            start.onIssueUpdated(updated);
          }}
          onCommentCreated={() => {}}
          onNightlyRunQueued={start.onNightlyRunQueued}
          includeDispatchTargets
          localSessionCommand={
            canStartLocalSession(startRepository?.hasLocalStartScript)
              ? buildLocalSessionCommand(startTarget.repositoryFullName, startTarget.number)
              : null
          }
          subIssueRelations={{ parent: null, children: [], childCount: 0 }}
          claudeLocalModel={start.claudeLocalModel}
          codexModel={start.codexModel}
          defaultDispatchAgent={start.defaultDispatchAgent}
          dispatchFailoverEnabled={start.dispatchFailoverEnabled}
          dispatchFailoverThresholdPercent={start.dispatchFailoverThresholdPercent}
        />
      )}
    </>
  );
}

/** サイズの形の絵。縦横の比を実際のマスの比（2×2・2×4・4×4・4×6・4×8）に合わせる */
const SIZE_SHAPES: Record<IosWidgetSizeFamily, string> = {
  systemSmall: "h-3.5 w-3.5",
  systemMedium: "h-3.5 w-[30px]",
  systemLarge: "size-[26px]",
  systemExtraLargePortrait: "h-[34px] w-[22px]",
  systemExtraLarge: "h-6 w-12",
};

/** Apple Watchの種類の絵。腕時計の枠の中に、その表示方法の形を置く（#6043） */
const WATCH_GLYPHS: Record<WatchExtensionKind, string[]> = {
  complication: ["left-[3px] top-[3px] size-1.5 rounded-full", "left-[3px] bottom-[3px] h-[5px] w-3.5"],
  "smart-stack": ["left-[3px] top-1 h-2 w-3.5", "left-[3px] top-3.5 h-[5px] w-3.5 opacity-50"],
  "live-activity": ["left-[3px] top-1 h-2.5 w-3.5 rounded-[4px]"],
  control: ["left-[3px] top-1 size-1.5 rounded-full", "left-[11px] top-1 size-1.5 rounded-full", "left-[3px] top-3 size-1.5 rounded-full"],
  app: ["left-[5px] top-[5px] size-1 rounded-full", "left-[11px] top-[5px] size-1 rounded-full", "left-[5px] top-3 size-1 rounded-full", "left-[11px] top-3 size-1 rounded-full"],
  notification: ["left-[3px] top-1.5 h-[3px] w-3.5", "left-[3px] top-[11px] h-[3px] w-2.5"],
};

/** 文字盤の形の絵 */
const WATCH_SHAPE_GLYPHS: Record<WatchComplicationFamily, string> = {
  accessoryCircular: "size-[18px] rounded-full bg-current",
  // design-ok: ロック画面の角に置く部品の形そのものを描いた図で、装飾の左線ではない
  accessoryCorner: "size-[18px] rounded-tl-[18px] border-t-4 border-l-4 border-current",
  accessoryRectangular: "h-3.5 w-[30px] rounded-[3px] bg-current",
  accessoryInline: "h-1 w-[30px] rounded-sm bg-current",
};

/** 選択カード（チェックボックス・ラジオを隠してカード全体で選ぶ）の枠 */
function choiceCardClass(checked: boolean) {
  return cn(
    "relative flex cursor-pointer flex-col items-center gap-0.5 rounded-lg border px-1 py-1.5 text-center leading-tight has-focus-visible:ring-2 has-focus-visible:ring-ring",
    checked ? "border-foreground bg-muted ring-1 ring-foreground" : "hover:bg-muted/50",
  );
}

function DialogForm({
  target,
  repositories,
  start,
  onClose,
  onCreatedAndStart,
}: {
  target: IosExtensionIssueTarget;
  repositories: string[];
  start: IosExtensionStartProps;
  onClose: () => void;
  onCreatedAndStart: (issue: Issue) => void;
}) {
  const isDelete = target.mode === "delete" && target.feature !== null;
  // 削除も既存の機能を対象にするため、置き場所の選択などは編集と同じ形で扱う
  const isEdit = target.feature !== null;
  const [repositoryFullName, setRepositoryFullName] = useState(target.repositoryFullName);
  // 追加は1つを選ぶ。編集はその機能の置き場所を複数選べる（#6014。初期状態は全選択）
  const placementKinds = [...new Set(target.feature?.placements.map((placement) => placement.kind) ?? [])];
  const [kinds, setKinds] = useState<IosExtensionKind[]>(isEdit ? placementKinds : ["widget"]);
  // 追加でウィジェットを選んだときだけ出るサイズ欄（#6036）。複数選べて、初期は小・中・大
  const [sizes, setSizes] = useState<IosWidgetSizeFamily[]>(DEFAULT_IOS_WIDGET_SIZES);
  // 追加の対象（#6043）。編集は検出した置き場所を選ぶだけなので切り替えを出さない
  const [platform, setPlatform] = useState<IosExtensionPlatform>("iphone");
  const isWatch = !isEdit && platform === "watch";
  const [watchKind, setWatchKind] = useState<WatchExtensionKind>("complication");
  const [watchShapes, setWatchShapes] = useState<WatchComplicationFamily[]>(DEFAULT_WATCH_COMPLICATION_SHAPES);
  const showWatchShapes = isWatch && watchKind === "complication";
  const showSizes = !isEdit && !isWatch && kinds.includes("widget");
  const [description, setDescription] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isImageUploading, setIsImageUploading] = useState(false);
  const issueSuggestions = useMemo(
    () => getRepoIssueSuggestions(start.issues, repositoryFullName),
    [start.issues, repositoryFullName],
  );

  const mode = isDelete ? "delete" : isEdit ? "edit" : "add";
  const draft = buildIosExtensionIssue({
    mode,
    repositoryFullName,
    kinds,
    target: target.feature ?? undefined,
    description,
    sizes,
    platform: isEdit ? undefined : platform,
    watchKind,
    watchShapes,
  });

  async function submit(startAfter: boolean) {
    setIsSubmitting(true);
    setError(null);
    try {
      const response = await fetch("/api/issues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repositoryFullName, title: draft.title, body: draft.body, labels: iosExtensionIssueLabels(mode) }),
      });
      const json = (await response.json().catch(() => null)) as { issue?: Issue } | null;
      if (!response.ok || !json?.issue) throw new Error(`Issueを起票できませんでした (${response.status})`);
      start.onIssueUpdated(json.issue);
      onClose();
      if (startAfter) onCreatedAndStart(json.issue);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Issueを起票できませんでした");
      setIsSubmitting(false);
    }
  }

  const submitDisabled =
    isSubmitting ||
    isImageUploading ||
    (isWatch ? showWatchShapes && watchShapes.length === 0 : kinds.length === 0 || (showSizes && sizes.length === 0));

  return (
    <>
      <DialogHeader>
        <DialogTitle>{isDelete ? "拡張の削除を依頼" : isEdit ? "拡張の編集を依頼" : "拡張を追加"}（Issue起票）</DialogTitle>
        <DialogDescription>
          {isDelete
            ? "削除依頼のIssueを作成します。この場でファイルは消さず、実装は通常のIssueと同じ経路で進みます。"
            : "種類別のテンプレートでIssueを作成します。実装は通常のIssueと同じ経路で進みます。"}
        </DialogDescription>
      </DialogHeader>

        <div className="space-y-3 text-sm">
          {!isEdit && (
            <label className="block space-y-1">
              <span className="text-xs text-muted-foreground">リポジトリ</span>
              <select className="w-full rounded-lg border bg-transparent px-2 py-1.5" value={repositoryFullName} onChange={(event) => setRepositoryFullName(event.target.value)}>
                {repositories.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
          )}
          {target.feature && (
            <p className="text-xs break-all text-muted-foreground">
              {target.feature.displayName ?? target.feature.name}（<span className="font-mono">{target.feature.path}</span>）
            </p>
          )}
          {!isEdit && (
            <fieldset className="space-y-1">
              <legend className="text-xs text-muted-foreground">対象</legend>
              <div className="grid grid-cols-2 gap-1 rounded-lg border p-0.5">
                {(
                  [
                    ["iphone", "iPhone・iPad"],
                    ["watch", "Apple Watch"],
                  ] as const
                ).map(([value, label]) => (
                  <label
                    key={value}
                    className={cn(
                      "cursor-pointer rounded-md py-1 text-center text-xs has-focus-visible:ring-2 has-focus-visible:ring-ring",
                      platform === value ? "bg-foreground font-semibold text-background" : "hover:bg-muted/50",
                    )}
                  >
                    <input
                      type="radio"
                      className="sr-only"
                      name="ios-extension-platform"
                      checked={platform === value}
                      onChange={() => setPlatform(value)}
                    />
                    {label}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {isWatch && (
            <fieldset className="space-y-1">
              <legend className="text-xs text-muted-foreground">種類</legend>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                {WATCH_EXTENSION_KINDS.map((item) => {
                  const checked = watchKind === item.kind;
                  return (
                    <label key={item.kind} className={choiceCardClass(checked)}>
                      <input
                        type="radio"
                        className="sr-only"
                        name="ios-extension-watch-kind"
                        checked={checked}
                        onChange={() => setWatchKind(item.kind)}
                      />
                      {checked && <span aria-hidden className="absolute top-0.5 right-1.5 text-[11px] font-bold">✓</span>}
                      <span aria-hidden className="flex h-9 items-center">
                        <span
                          className={cn(
                            "relative block h-[29px] w-6 rounded-[7px] border-2",
                            checked ? "border-foreground text-foreground/80" : "border-muted-foreground/50 text-muted-foreground/50",
                          )}
                        >
                          {WATCH_GLYPHS[item.kind].map((glyph) => (
                            <i key={glyph} className={cn("absolute rounded-[2px] bg-current", glyph)} />
                          ))}
                        </span>
                      </span>
                      <span className="text-xs font-semibold">{item.label}</span>
                      <span className="min-h-3 text-[10px] text-muted-foreground">{item.note}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}
          {showWatchShapes && (
            <fieldset className="space-y-1">
              <legend className="text-xs text-muted-foreground">形（複数選べます）</legend>
              <div className="grid grid-cols-4 gap-1.5">
                {WATCH_COMPLICATION_SHAPES.map((shape) => {
                  const checked = watchShapes.includes(shape.family);
                  return (
                    <label key={shape.family} className={choiceCardClass(checked)}>
                      <input
                        type="checkbox"
                        className="sr-only"
                        checked={checked}
                        onChange={() =>
                          // 並びは定義の順を保つ（起票する本文の並びがぶれないように）
                          setWatchShapes((current) =>
                            WATCH_COMPLICATION_SHAPES.map((item) => item.family).filter((family) =>
                              family === shape.family ? !current.includes(family) : current.includes(family),
                            ),
                          )
                        }
                      />
                      {checked && <span aria-hidden className="absolute top-0.5 right-1.5 text-[11px] font-bold">✓</span>}
                      <span aria-hidden className={cn("flex h-9 items-center", checked ? "text-foreground/80" : "text-muted-foreground/30")}>
                        <i className={cn("block", WATCH_SHAPE_GLYPHS[shape.family])} />
                      </span>
                      <span className="text-xs font-semibold">{shape.label}</span>
                      <span className="text-[10px] text-muted-foreground">{shape.english}</span>
                    </label>
                  );
                })}
              </div>
              {watchShapes.length === 0 ? (
                <p role="alert" className="text-xs text-destructive">形を1つ以上選んでください</p>
              ) : (
                <p className="text-[11px] text-muted-foreground">文字盤ごとに置ける形が違います。選んだ形はIssue本文に書かれます。</p>
              )}
            </fieldset>
          )}
          {!isWatch && (
            <fieldset className="space-y-1">
              <legend className="text-xs text-muted-foreground">{isDelete ? "削除する置き場所（複数選べます）" : isEdit ? "対象の置き場所（複数選べます）" : "種類"}</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {(isEdit ? placementKinds : IOS_EXTENSION_KINDS).map((value) => (
                  <label key={value} className="flex items-center gap-1.5">
                    <input
                      type={isEdit ? "checkbox" : "radio"}
                      name="ios-extension-kind"
                      checked={kinds.includes(value)}
                      onChange={() =>
                        setKinds((current) => {
                          if (!isEdit) return [value];
                          // 並びは置き場所の順を保つ（起票するタイトルの並びがぶれないように）
                          return placementKinds.filter((kind) => (kind === value ? !current.includes(kind) : current.includes(kind)));
                        })
                      }
                    />
                    {isEdit ? iosPlacementLabel(value, target.feature?.path) : IOS_EXTENSION_KIND_LABELS[value]}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {isDelete && (
            <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-xs">
              全ての置き場所を選ぶと、この機能を丸ごと削除します。一部だけ選ぶと、その置き場所だけを外します。
            </p>
          )}
          {showSizes && (
            <fieldset className="space-y-1">
              <legend className="text-xs text-muted-foreground">サイズ（複数選べます・縦×横）</legend>
              <div className="grid grid-cols-3 gap-1.5">
                {IOS_WIDGET_SIZES.map((size) => {
                  const checked = sizes.includes(size.family);
                  return (
                    <label key={size.family} className={choiceCardClass(checked)}>
                      <input
                        type="checkbox"
                        className="sr-only"
                        checked={checked}
                        onChange={() =>
                          // 並びは定義の順を保つ（起票する本文の並びがぶれないように）
                          setSizes((current) =>
                            IOS_WIDGET_SIZES.map((item) => item.family).filter((family) =>
                              family === size.family ? !current.includes(family) : current.includes(family),
                            ),
                          )
                        }
                      />
                      {checked && <span aria-hidden className="absolute top-0.5 right-1.5 text-[11px] font-bold">✓</span>}
                      <span aria-hidden className="flex h-9 items-center">
                        <i className={cn("block rounded-[3px]", checked ? "bg-foreground/80" : "bg-muted-foreground/30", SIZE_SHAPES[size.family])} />
                      </span>
                      <span className="text-xs font-semibold">{size.label} {size.grid}</span>
                      <span className="min-h-3 text-[10px] text-muted-foreground">{size.note}</span>
                    </label>
                  );
                })}
              </div>
              {sizes.length === 0 && <p role="alert" className="text-xs text-destructive">サイズを1つ以上選んでください</p>}
            </fieldset>
          )}
          <div className="space-y-1">
            <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
              <label htmlFor="ios-extension-description" className="flex h-6 items-center text-xs text-muted-foreground">
                {isDelete ? "削除したい理由（任意）" : isEdit ? "変えたい内容" : "表示したい内容"}
              </label>
              <BodyCleanupButton value={description} onCleaned={setDescription} disabled={isSubmitting} repository={repositoryFullName} />
              <ImageExtractButton value={description} onChange={setDescription} disabled={isSubmitting} />
            </div>
            <MentionTextarea
              id="ios-extension-description"
              value={description}
              onChange={setDescription}
              issueSuggestions={issueSuggestions}
              onUploadingChange={setIsImageUploading}
              repositoryFullName={repositoryFullName}
              placeholder={isDelete ? "例: 使わなくなったため" : "例: 今日の予定を3件表示する（画像は貼り付け・ドラッグ&ドロップで添付できます）"}
              className="h-36 max-h-36 min-h-0 field-sizing-fixed leading-snug md:text-sm md:leading-normal"
              showPreviewToggle={false}
            />
          </div>
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">起票されるIssueのプレビュー</summary>
            <p className="mt-2 font-semibold text-foreground">{draft.title}</p>
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-muted/30 p-2">{draft.body}</pre>
          </details>
          {mode === "add" && (
            <p className="text-xs text-muted-foreground">
              このIssueは「デザインを提示」付きで作成します。実装前に見た目のアーティファクトを確認します。
            </p>
          )}
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </div>

      <DialogFooter>
        <Button variant="outline" onClick={onClose}>キャンセル</Button>
        <Button variant="secondary" onClick={() => void submit(false)} disabled={submitDisabled}>{isSubmitting ? "作成中…" : "作成"}</Button>
        <Button variant={isDelete ? "destructive" : "default"} onClick={() => void submit(true)} disabled={submitDisabled}>{isSubmitting ? "作成中…" : "作成+実装開始"}</Button>
      </DialogFooter>
    </>
  );
}
