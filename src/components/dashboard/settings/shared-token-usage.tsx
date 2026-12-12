import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDateTimeFull } from "@/lib/format-date-time";
import { judgeSharedToken, SHARED_TOKEN_RECENT_DAYS, type SharedTokenVerdict } from "@/lib/shared-tokens";
import type { SharedToken, SharedTokenReference } from "@/types/shared-token";

/** 共有トークンの使用状況の表示（#6294）。判定は`judgeSharedToken`が持つ */

const VERDICTS: Record<SharedTokenVerdict, { label: string; className: string }> = {
  in_use: { label: "使用中", className: "border-transparent bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300" },
  review: { label: "要確認", className: "border-transparent bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300" },
  unused_candidate: { label: "削除候補", className: "border-transparent bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300" },
};

const REFERENCE_LIMIT = 8;
const KIND_ORDER = { code: 0, doc: 1, loose: 2 } as const;
const KIND_NOTES: Record<SharedTokenReference["kind"], string> = { code: "", doc: "（文書）", loose: "（語が近いだけ）" };

export function SharedTokenVerdictBadge({ token }: { token: SharedToken }) {
  const verdict = judgeSharedToken(token);
  if (!verdict) return null;
  return (
    <Badge variant="outline" className={VERDICTS[verdict].className}>
      {VERDICTS[verdict].label}
    </Badge>
  );
}

/** 判定の根拠。詳細と削除の確認で同じ内容を出す */
export function sharedTokenEvidence(token: SharedToken): string[] {
  const verdict = judgeSharedToken(token);
  const lines = [`判定: ${verdict ? VERDICTS[verdict].label : "未チェック"}`];
  lines.push(
    token.lastReadAt
      ? `APIでの取得: 最後は${formatDateTimeFull(token.lastReadAt)}`
      : "APIでの取得の記録: なし（過去180日）",
  );
  if (!token.inspection) {
    lines.push("コード内の参照: 未チェック");
    return lines;
  }
  const { references, checkedAt, incompleteReason } = token.inspection;
  const code = references.filter((ref) => ref.kind === "code").length;
  lines.push(
    references.length === 0
      ? `コード内の参照: なし（${formatDateTimeFull(checkedAt)}に確認）`
      : `コード内の参照: コード${code}件・その他${references.length - code}件（${formatDateTimeFull(checkedAt)}に確認）`,
  );
  if (incompleteReason) lines.push(`調べ切れていません: ${incompleteReason}`);
  if (verdict === "unused_candidate") lines.push("実機の設定に値を直接書いた利用や、名前を組み立てる利用は検出できません");
  return lines;
}

export function SharedTokenUsagePanel({
  token,
  busy,
  disabled,
  onCheck,
  onUsePurpose,
}: {
  token: SharedToken;
  busy: boolean;
  disabled: boolean;
  onCheck: () => void;
  onUsePurpose: (purpose: string) => void;
}) {
  const references = [...(token.inspection?.references ?? [])].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  const purpose = token.inspection?.purpose;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">使用状況</span>
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onCheck}>
          {busy ? "チェック中…" : "このトークンをチェック"}
        </Button>
      </div>
      <ul className="text-muted-foreground">
        {sharedTokenEvidence(token).map((line) => <li key={line}>{line}</li>)}
      </ul>
      {references.length > 0 && (
        <ul className="flex flex-col gap-0.5">
          {references.slice(0, REFERENCE_LIMIT).map((ref) => (
            <li key={`${ref.repository}/${ref.path}`} className="break-all">
              <a href={ref.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                {ref.repository.split("/").at(-1)}: {ref.path}
              </a>
              <span className="text-muted-foreground">{KIND_NOTES[ref.kind]}</span>
            </li>
          ))}
          {references.length > REFERENCE_LIMIT && (
            <li className="text-muted-foreground">ほか{references.length - REFERENCE_LIMIT}件</li>
          )}
        </ul>
      )}
      {purpose && (
        <div className="flex flex-col items-start gap-1 rounded-md border border-dashed bg-background p-2">
          <span className="text-muted-foreground">AIが推定した用途</span>
          <span className="break-words">{purpose}</span>
          {token.description !== purpose && (
            <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onUsePurpose(purpose)}>
              この説明を使う
            </Button>
          )}
        </div>
      )}
      <p className="text-muted-foreground">
        {SHARED_TOKEN_RECENT_DAYS}日以内の取得か、コードに参照があれば「使用中」と判定します。
      </p>
    </div>
  );
}
