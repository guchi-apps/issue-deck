"use client";

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type ClipboardEvent,
  type ComponentProps,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { Eye, ImagePlus, Loader2, Pencil, X } from "lucide-react";
import dynamic from "next/dynamic";

import {
  ImagePreviewDialog,
  type ImagePreviewTarget,
} from "@/components/dashboard/image-preview-dialog";
import { MarkdownBody } from "@/components/dashboard/markdown-body";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  composeAttachments,
  splitAttachments,
  type ImageAttachment,
} from "@/lib/markdown-attachments";
import { registerOriginalImage } from "@/lib/annotation/original-images";
import { isSvgImageUrl } from "@/lib/uploaded-images";
import { cn } from "@/lib/utils";
import type { Issue } from "@/types/issue";

// canvasを使う注釈エディタは、画像を開いて「書き込む」を選んだときだけ必要になる。
// 初回表示では読み込まず、注釈を始める操作で初めて取得する（#3391）。
const ImageAnnotationDialog = dynamic(
  () => import("@/components/dashboard/image-annotation-dialog").then((module) => module.ImageAnnotationDialog),
  { ssr: false },
);

export type IssueSuggestion = {
  number: number;
  title: string;
};

export function getRepoIssueSuggestions(issues: Issue[], repositoryFullName: string): IssueSuggestion[] {
  return issues
    .filter((issue) => issue.repositoryFullName === repositoryFullName)
    .map((issue) => ({ number: issue.number, title: issue.title }));
}

// SVGサムネイルの地。透明な部分が見えるよう市松にする（#3286）
const SVG_CHECKER_STYLE = {
  backgroundImage: "repeating-conic-gradient(var(--muted) 0% 25%, var(--background) 0% 50%)",
  backgroundSize: "12px 12px",
};

const MENTION_SUGGESTIONS = ["claude"];
const MAX_ISSUE_SUGGESTIONS = 8;
const ACCEPTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"];
// タッチ端末では写真だけを受け付ける（#5274）。SVGのような写真でない形式が`accept`に
// 入っていると、iOSは「フォトライブラリ／写真を撮る／ファイルを選択」のシートを先に出す。
// 写真系に絞ると、アイコンを押してすぐライブラリから選べる。PCは従来どおりSVGも選べる
const TOUCH_ACCEPTED_IMAGE_TYPES = ACCEPTED_IMAGE_TYPES.filter((type) => type !== "image/svg+xml");

function getCoarsePointer(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}

function subscribeCoarsePointer(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => {};
  const mql = window.matchMedia("(pointer: coarse)");
  mql.addEventListener?.("change", onChange);
  return () => mql.removeEventListener?.("change", onChange);
}

type Trigger = {
  type: "mention" | "issue";
  start: number;
  query: string;
};

// 本文と添付の分解・合成は`lib/markdown-attachments.ts`が持つ（#2425でサーバー側からも
// 使うようになったため移した）。ここからの再エクスポートは既存のimport元を変えないため。
export { composeAttachments, splitAttachments };
export type { ImageAttachment };

const TRIGGER_PATTERN = /(^|[\s(（])([@#])([^\s@#]*)$/;

function detectTrigger(text: string, cursor: number): Trigger | null {
  const upToCursor = text.slice(0, cursor);
  const match = TRIGGER_PATTERN.exec(upToCursor);
  if (!match) return null;
  const [, prefix, symbol, query] = match;
  const start = match.index + prefix.length;
  return { type: symbol === "@" ? "mention" : "issue", start, query };
}

type MentionTextareaProps = Omit<ComponentProps<"textarea">, "value" | "onChange"> & {
  value: string;
  onChange: (value: string) => void;
  issueSuggestions?: IssueSuggestion[];
  /** trueの間、画像アップロード中であることを示す（呼び出し元は送信ボタンのdisabledに反映する） */
  onUploadingChange?: (uploading: boolean) => void;
  /** プレビュー時にIssue参照（#番号）をリンク化するためのリポジトリ */
  repositoryFullName?: string;
  /**
   * 入力とプレビューを切り替えるボタンを出すか（既定は出す・#1929）。
   * **Issue作成フォームだけ`false`にしている。** 貼った画像はサムネイルで見えており、
   * 書きかけを切り替えて確かめる場面が無いため、1行ぶんの高さの方が惜しい。
   * コメント投稿は書いたMarkdownを投稿前に確かめる意味が残るので既定のまま。
   */
  showPreviewToggle?: boolean;
};

export function MentionTextarea({
  value,
  onChange,
  issueSuggestions = [],
  onKeyDown,
  onBlur,
  className,
  onUploadingChange,
  repositoryFullName,
  showPreviewToggle = true,
  disabled,
  ...props
}: MentionTextareaProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // サーバー描画では従来の値にし、クライアントでタッチ端末なら絞る（ハイドレーション差異を避ける）
  const isCoarsePointer = useSyncExternalStore(subscribeCoarsePointer, getCoarsePointer, () => false);
  const acceptTypes = isCoarsePointer ? TOUCH_ACCEPTED_IMAGE_TYPES : ACCEPTED_IMAGE_TYPES;
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [uploads, setUploads] = useState<{ id: number; name: string }[]>([]);
  const isUploading = uploads.length > 0;
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isPreview, setIsPreview] = useState(false);

  // 呼び出し元へ渡す値（value）は「本文＋末尾の画像記法」のままにし、表示だけを分ける（#1819）。
  // 入力欄には本文だけを出し、末尾の画像記法はサムネイルとして下に並べる。
  const [{ body, attachments }, setContent] = useState(() => splitAttachments(value));
  // 複数画像を同時にアップロードすると、各アップロード完了時のonChangeがレンダー未反映の値を
  // 閉じ込めてしまい、後勝ちで他方の追加結果を消してしまう。更新のたびに同期更新するrefを
  // 正とすることで、完了順が前後しても両方の添付を保持できるようにする。
  const bodyRef = useRef(body);
  const attachmentsRef = useRef(attachments);
  const lastEmittedRef = useRef(value);
  const uploadIdRef = useRef(0);
  useEffect(() => {
    // onChange経由で自分が発行した値への追従（エコーバック）は無視し、送信後のクリアや
    // 下書きの復元など呼び出し元起因の外部変更のみを取り込む。
    if (value === lastEmittedRef.current) return;
    const next = splitAttachments(value);
    lastEmittedRef.current = value;
    bodyRef.current = next.body;
    attachmentsRef.current = next.attachments;
    setContent(next);
  }, [value]);

  function emitChange(nextBody: string, nextAttachments: ImageAttachment[]) {
    bodyRef.current = nextBody;
    attachmentsRef.current = nextAttachments;
    setContent({ body: nextBody, attachments: nextAttachments });
    const nextValue = composeAttachments(nextBody, nextAttachments);
    lastEmittedRef.current = nextValue;
    onChange(nextValue);
  }

  useEffect(() => {
    onUploadingChange?.(isUploading);
  }, [isUploading, onUploadingChange]);

  // 送信後などに呼び出し元が本文を空にした場合は、空のプレビューを表示し続けずに入力へ戻す。
  const showPreview = isPreview && value.trim() !== "";

  const mentionItems =
    trigger?.type === "mention"
      ? MENTION_SUGGESTIONS.filter((name) => name.startsWith(trigger.query.toLowerCase()))
      : [];
  const issueItems =
    trigger?.type === "issue"
      ? issueSuggestions
          .filter(
            (issue) =>
              trigger.query === "" ||
              String(issue.number).startsWith(trigger.query) ||
              issue.title.toLowerCase().includes(trigger.query.toLowerCase()),
          )
          .slice(0, MAX_ISSUE_SUGGESTIONS)
      : [];
  const itemCount = trigger?.type === "mention" ? mentionItems.length : issueItems.length;

  function applySuggestion(inserted: string) {
    if (!trigger) return;
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? body.length;
    const before = body.slice(0, trigger.start);
    const after = body.slice(cursor);
    const symbol = trigger.type === "mention" ? "@" : "#";
    const text = `${symbol}${inserted} `;
    emitChange(`${before}${text}${after}`, attachmentsRef.current);
    setTrigger(null);
    requestAnimationFrame(() => {
      if (!el) return;
      const pos = before.length + text.length;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  }

  function handleChange(e: ChangeEvent<HTMLTextAreaElement>) {
    // 空になってプレビューを抜けたあと、再入力で勝手にプレビューへ戻らないようにする。
    setIsPreview(false);
    emitChange(e.target.value, attachmentsRef.current);
    const cursor = e.target.selectionStart ?? e.target.value.length;
    setTrigger(detectTrigger(e.target.value, cursor));
    setActiveIndex(0);
  }

  function removeAttachment(index: number) {
    emitChange(
      bodyRef.current,
      attachmentsRef.current.filter((_, i) => i !== index),
    );
  }

  async function uploadImage(file: File) {
    setUploadError(null);
    uploadIdRef.current += 1;
    const uploadId = uploadIdRef.current;
    setUploads((prev) => [...prev, { id: uploadId, name: file.name }]);
    try {
      const url = await postImage(file);
      // カーソル位置は見ない。添付は常に末尾（サムネイル列の右端）へ足す（#1819）。
      emitChange(bodyRef.current, [...attachmentsRef.current, { name: file.name, url }]);
    } catch (error) {
      setUploadError(
        error instanceof Error && error.message === "invalid_svg"
          ? "SVGとして読み取れないファイルです"
          : "画像のアップロードに失敗しました",
      );
    } finally {
      setUploads((prev) => prev.filter((upload) => upload.id !== uploadId));
    }
  }

  /**
   * 書き込み済みの画像をアップロードし、元の添付と同じ位置で差し替える（#2972）。
   * 位置は添付のURLで探し直す——保存中に他の添付が消されると添字がずれるため。
   * 元の画像を消すのは未使用画像の整理に任せる。失敗は投げ返し、エディタ側に出す。
   */
  async function replaceAttachment(originalUrl: string, file: File): Promise<string> {
    const url = await postImage(file);
    registerOriginalImage(url, originalUrl);
    const current = attachmentsRef.current;
    const index = current.findIndex((attachment) => attachment.url === originalUrl);
    const next =
      index === -1
        ? [...current, { name: file.name, url }]
        : current.map((attachment, i) => (i === index ? { ...attachment, url } : attachment));
    emitChange(bodyRef.current, next);
    return url;
  }

  function uploadImageFiles(files: Iterable<File>) {
    for (const file of files) {
      if (ACCEPTED_IMAGE_TYPES.includes(file.type)) {
        uploadImage(file).catch(console.error);
      }
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.clipboardData?.items ?? [])
      .filter((item) => item.kind === "file" && ACCEPTED_IMAGE_TYPES.includes(item.type))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (files.length === 0) return;
    e.preventDefault();
    uploadImageFiles(files);
  }

  function handleDrop(e: DragEvent<HTMLTextAreaElement>) {
    setIsDraggingOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []).filter((file) =>
      ACCEPTED_IMAGE_TYPES.includes(file.type),
    );
    if (files.length === 0) return;
    e.preventDefault();
    uploadImageFiles(files);
  }

  function handleDragOver(e: DragEvent<HTMLTextAreaElement>) {
    if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
      e.preventDefault();
      setIsDraggingOver(true);
    }
  }

  function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
    if (e.target.files) uploadImageFiles(Array.from(e.target.files));
    e.target.value = "";
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (trigger && itemCount > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((i) => (i + 1) % itemCount);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((i) => (i - 1 + itemCount) % itemCount);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        // 候補選択中はEnterを確定操作として扱うため、祖先のCtrl+Enter送信ショートカットへ伝播させない。
        e.stopPropagation();
        if (trigger.type === "mention") {
          applySuggestion(mentionItems[activeIndex]);
        } else {
          applySuggestion(String(issueItems[activeIndex].number));
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setTrigger(null);
        return;
      }
    }
    onKeyDown?.(e);
  }

  if (showPreview) {
    return (
      <div className="flex flex-col gap-1">
        <div
          className={cn(
            "max-h-64 w-full overflow-y-auto rounded-lg border border-input px-2.5 py-2",
            className,
          )}
          data-slot="mention-textarea-preview"
        >
          <MarkdownBody content={value} repositoryFullName={repositoryFullName} />
        </div>
        <div className="flex items-center gap-2">
          <PreviewToggleButton isPreview onClick={() => setIsPreview(false)} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="relative">
        <Textarea
          ref={textareaRef}
          value={body}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onBlur={(e) => {
            setTrigger(null);
            onBlur?.(e);
          }}
          onPaste={handlePaste}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragLeave={() => setIsDraggingOver(false)}
          disabled={disabled}
          // iOS Safariはfont-sizeが16px未満の入力欄にフォーカスすると画面を自動拡大するため、
          // スマホでは16px（text-base）を下回らせない。md以上（PC）は従来どおり14px（#1442）。
          className={cn("text-base md:text-sm", isDraggingOver && "ring-3 ring-ring/50", className)}
          {...props}
        />
        {trigger && itemCount > 0 && (
          <ul
            role="listbox"
            className="absolute z-20 mt-1 max-h-48 w-72 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-md border bg-popover p-1 text-sm shadow-md"
          >
            {trigger.type === "mention"
              ? mentionItems.map((name, index) => (
                  <li key={name} role="option" aria-selected={index === activeIndex}>
                    <button
                      type="button"
                      className={cn(
                        "flex min-h-11 w-full items-center rounded-sm px-2 py-1 text-left hover:bg-accent md:min-h-0",
                        index === activeIndex && "bg-accent",
                      )}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applySuggestion(name);
                      }}
                    >
                      @{name}
                    </button>
                  </li>
                ))
              : issueItems.map((issue, index) => (
                  <li key={issue.number} role="option" aria-selected={index === activeIndex}>
                    <button
                      type="button"
                      className={cn(
                        "flex min-h-11 w-full items-baseline gap-1.5 rounded-sm px-2 py-2.5 text-left hover:bg-accent md:min-h-0 md:py-1",
                        index === activeIndex && "bg-accent",
                      )}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applySuggestion(String(issue.number));
                      }}
                    >
                      <span className="shrink-0 font-medium">#{issue.number}</span>
                      <span className="truncate text-muted-foreground">{issue.title}</span>
                    </button>
                  </li>
                ))}
          </ul>
        )}
      </div>
      {/* サムネイルの列と操作を同じ行に置く（#1929）。**添付があるときに2行使わない。**
          操作は最右のサムネイルのすぐ右に並べ（#3068）、サムネイルの列は行が詰まったときだけ
          縮んで横スクロールする。折り返さない操作は右端に残るので、スマホで押せなくなるのは
          サムネイル側ではなくボタン側になることはない */}
      <div className="flex items-center gap-2" data-slot="mention-toolbar">
        <input
          ref={fileInputRef}
          type="file"
          accept={acceptTypes.join(",")}
          multiple
          className="hidden"
          onChange={handleFileInputChange}
        />
        {(attachments.length > 0 || uploads.length > 0) && (
          <AttachmentStrip
            attachments={attachments}
            uploads={uploads}
            onRemove={removeAttachment}
            onAnnotated={replaceAttachment}
            disabled={disabled}
            className="min-w-0"
          />
        )}
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            // 文字を出さず、アイコンを点線の四角で囲む（#3074）。「ここに画像を置く枠」に
            // 見せて、押すと画像を添付できることを伝える。文字が無くなって同じ行のサムネイルの
            // 欄も広がる（#3054）。見えない文字の代わりに、読み上げ・ホバーの名前を
            // aria-label・titleで残す。高さは従来の48pxのまま（入力欄下の行を伸ばさない）。
            // mdの寸法（md:size-7）はsizeの側にあるので、md:size-12も足して打ち消す
            className="size-12 border-dashed border-muted-foreground/50 text-muted-foreground hover:border-foreground/60 hover:text-foreground md:size-12"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled || isUploading}
            aria-label={isUploading ? "アップロード中" : "画像を添付"}
            title={isUploading ? "アップロード中" : "画像を添付"}
          >
            {/* アップロード中もアイコンのまま薄く出す（disabledで薄くなる）。回るスピナーは
                サムネイル列の点線枠が持っており、ここにも出すと同じ行に点線＋スピナーが
                2種類並んで、どちらが添付の枠なのか見分けにくい */}
            <ImagePlus className="size-5" />
          </Button>
          {showPreviewToggle && (
            <PreviewToggleButton
              isPreview={false}
              onClick={() => setIsPreview(true)}
              disabled={value.trim() === ""}
            />
          )}
        </div>
      </div>
      {uploadError && <span className="text-xs text-destructive">{uploadError}</span>}
    </div>
  );
}

/**
 * 添付した画像を入力欄の下にサムネイルで横一列に並べる（#1819）。
 * 枚数が増えても高さを1段に保ちたいので、折り返さず横スクロールにする——折り返すと
 * スマホで送信ボタンが画面外へ押し出されるため。
 *
 * **枚数の文字はアップロード中だけ出す**（#1929）。同じ行に操作ボタンが並んだため、
 * サムネイルを見れば分かる枚数のために横幅を使うと、狭い画面でサムネイルが先に隠れる。
 */
function AttachmentStrip({
  attachments,
  uploads,
  onRemove,
  onAnnotated,
  disabled,
  className,
}: {
  attachments: ImageAttachment[];
  uploads: { id: number; name: string }[];
  onRemove: (index: number) => void;
  onAnnotated: (originalUrl: string, file: File) => Promise<string>;
  disabled?: boolean;
  className?: string;
}) {
  const [preview, setPreview] = useState<ImagePreviewTarget | null>(null);
  const [annotating, setAnnotating] = useState<ImagePreviewTarget | null>(null);
  const countLabel = uploads.length > 0 ? `${uploads.length}枚アップロード中` : null;

  return (
    <div
      className={cn("flex items-center gap-2 overflow-x-auto py-0.5", className)}
      data-slot="mention-attachments"
    >
      <ImagePreviewDialog
        image={preview}
        onClose={() => setPreview(null)}
        // プレビューは閉じずに上へ重ねる。閉じると、プレビューの履歴エントリを外す
        // history.back()が書き込み側の積んだエントリを外してしまい、開いた直後に閉じる。
        // 書き込みを閉じたときの戻る操作でプレビューも一緒に閉じる（use-history-dismiss.ts）
        // SVGは書き込みの対象外（書き込みはcanvasを介してPNGへ描き出すため。#3286）
        onAnnotate={disabled || isSvgImageUrl(preview?.src ?? "") ? undefined : () => setAnnotating(preview)}
        // 書き込み中は描画を外し、全画面の層を1枚にする（#2983）
        suspended={annotating !== null}
      />
      {annotating && (
        <ImageAnnotationDialog
          image={annotating}
          onClose={() => setAnnotating(null)}
          onSave={async (file) => {
            const url = await onAnnotated(annotating.src, file);
            // 開いたままのプレビューも差し替え後の画像へ向ける。元のsrcのままだと、書き込み画面を
            // 閉じて戻ったプレビューに書き込み前の画像が出る（#3424）
            setPreview((current) => (current?.src === annotating.src ? { ...current, src: url } : current));
          }}
        />
      )}
      {attachments.map((attachment, index) => {
        const isSvg = isSvgImageUrl(attachment.url);
        return (
          <div key={`${attachment.url}-${index}`} className="relative size-16 shrink-0 md:size-18">
            {/* サムネイルは小さく中身を確かめられないので、押すとアプリ内で原寸を開く（#2065） */}
            <button
              type="button"
              onClick={() => setPreview({ src: attachment.url, name: attachment.name })}
              title={`${attachment.name}（拡大する）`}
              className="block size-full cursor-zoom-in overflow-hidden rounded-md border"
            >
              {/* SVGは背景が透明なことが多いので市松の地に載せ、切り抜かず全体を出す（#3286） */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={attachment.url}
                alt={attachment.name}
                className={cn("size-full", isSvg ? "object-contain p-2 pb-3.5" : "object-cover")}
                style={isSvg ? SVG_CHECKER_STYLE : undefined}
              />
              {isSvg && (
                <span className="absolute top-0.5 left-0.5 rounded-sm bg-primary px-1 text-[9px] leading-[15px] font-bold tracking-wide text-primary-foreground">
                  SVG
                </span>
              )}
              {/* design-ok: 画像の上に載せるファイル名の可読性を保つ下地（画像の明るさに依らず読める） */}
              <span className="absolute inset-x-0 bottom-0 truncate bg-linear-to-t from-black/80 to-transparent px-1 pt-2 pb-0.5 text-[9px] leading-tight text-white">
                {attachment.name}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onRemove(index)}
              disabled={disabled}
              aria-label={`${attachment.name} の添付を取り消す`}
              className="absolute top-0.5 right-0.5 grid size-6 place-items-center rounded-full bg-black/60 text-white hover:bg-black/80 disabled:opacity-50"
            >
              <X className="size-3" />
            </button>
            {/* 添付を取り消すバツと対角に置き、押し間違えないようにする（#2972）。SVGには出さない */}
            {!isSvg && (
              <button
                type="button"
                onClick={() => setAnnotating({ src: attachment.url, name: attachment.name })}
                disabled={disabled}
                aria-label={`${attachment.name} に書き込む`}
                title="書き込む"
                className="absolute right-0.5 bottom-0.5 grid size-6 place-items-center rounded-full bg-red-500 text-white hover:bg-red-600 disabled:opacity-50"
              >
                <Pencil className="size-3" />
              </button>
            )}
          </div>
        );
      })}
      {uploads.map((upload) => (
        <div
          key={upload.id}
          title={`${upload.name} をアップロード中`}
          className="grid size-16 shrink-0 place-items-center rounded-md border border-dashed text-muted-foreground md:size-18"
        >
          <Loader2 className="size-4 animate-spin" />
        </div>
      ))}
      {countLabel && (
        <span className="shrink-0 text-[11px] text-muted-foreground">{countLabel}</span>
      )}
    </div>
  );
}

// 添付した画像やMarkdownの見た目を投稿前に確認するための、入力とプレビューの切り替えボタン（#384）。
function PreviewToggleButton({
  isPreview,
  onClick,
  disabled,
}: {
  isPreview: boolean;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-6 gap-1 px-1.5 text-xs text-muted-foreground"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={isPreview}
    >
      {isPreview ? <Pencil /> : <Eye />}
      {isPreview ? "入力に戻る" : "プレビュー"}
    </Button>
  );
}

async function postImage(file: File): Promise<string> {
  const formData = new FormData();
  formData.append("file", file);
  const res = await fetch("/api/issues/images", { method: "POST", body: formData });
  if (!res.ok) {
    const body: { error?: string } | null = await res.json().catch(() => null);
    throw new Error(body?.error === "invalid_svg" ? "invalid_svg" : "upload_failed");
  }
  const data: { url: string } = await res.json();
  return data.url;
}
