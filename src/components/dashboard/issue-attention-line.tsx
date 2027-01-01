import {
  AlertTriangle,
  CalendarClock,
  CircleCheck,
  CircleDashed,
  Hourglass,
  Keyboard,
  Link2,
  Loader2,
  Lock,
  OctagonPause,
  MessageCircleQuestion,
  GitMerge,
  ScrollText,
  ShieldAlert,
  User,
} from "lucide-react";

import { cn } from "@/lib/utils";
import type {
  IssueAttention,
  IssueAttentionKind,
  IssueAttentionTone,
} from "@/lib/issue-attention-state";

/**
 * Issueの代表状態と次の行動を1行で見せる共通部品（#4425）。
 *
 * Issue一覧の行・Issue詳細（PC・スマホ）が同じ部品を使い、状態・理由・操作可否を一致させる。
 * 判定は`resolveIssueAttention`にあり、ここは描くだけ。色だけで状態を伝えないよう、
 * アイコンと日本語を併用する。#4426〜#4428の画面でも再利用する。
 */
export const ATTENTION_ICONS: Record<IssueAttentionKind, typeof Lock> = {
  permission: Lock,
  input: Keyboard,
  command: ShieldAlert,
  question: MessageCircleQuestion,
  plan: ScrollText,
  merge: GitMerge,
  "plan-review-creating": Loader2,
  "plan-review-queued": Hourglass,
  error: AlertTriangle,
  stalled: OctagonPause,
  responded: CircleCheck,
  dependency: Link2,
  reserved: CalendarClock,
  running: Loader2,
  queued: Hourglass,
  manual: User,
  "not-started": CircleDashed,
};

export const ATTENTION_TONE_CLASS: Record<IssueAttentionTone, string> = {
  "needs-user": "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  blocked: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  error: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  running: "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300",
  idle: "bg-muted text-muted-foreground",
};

export function IssueAttentionLine({
  attention,
  className,
  compact = false,
  trailing,
  afterPill,
}: {
  attention: IssueAttention;
  className?: string;
  /** 一覧の行など、説明文を出さず状態バッジだけにしたいとき（#5581） */
  compact?: boolean;
  /** compactのとき、説明文の代わりに右側へ出すもの（モデル・実行ホスト） */
  trailing?: React.ReactNode;
  /** 状態バッジの直後に同じ行で並べるもの（本番リリース由来の目印など。#5844）。行の高さを増やさない */
  afterPill?: React.ReactNode;
}) {
  const Icon = ATTENTION_ICONS[attention.kind];
  return (
    <div
      data-attention-kind={attention.kind}
      className={cn("flex min-w-0 items-start gap-2 text-xs", className)}
    >
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-semibold",
          ATTENTION_TONE_CLASS[attention.tone],
        )}
      >
        <Icon
          className={cn(
            "size-3.5",
            (attention.kind === "running" || attention.kind === "plan-review-creating") &&
              "animate-spin motion-reduce:animate-none",
          )}
          aria-hidden
        />
        {attention.label}
      </span>
      {afterPill}
      {compact ? (
        trailing && <span className="ml-auto flex min-w-0 items-center">{trailing}</span>
      ) : (
        <span
          className={cn(
            "min-w-0 text-foreground",
            // 操作が要らないときは1行に収める（#6829）
            attention.needsUser || attention.kind === "responded" ? "break-words" : "truncate",
          )}
          title={attention.nextAction}
        >
          {attention.nextAction}
        </span>
      )}
    </div>
  );
}
