"use client";

import { useMemo, useState } from "react";
import { ChevronDown, Eye, EyeOff, KeyRound, Plus, RefreshCw, Search, Trash2 } from "lucide-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { CopyValueField } from "@/components/dashboard/settings/copy-value-field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  SharedTokenUsagePanel,
  SharedTokenVerdictBadge,
  sharedTokenEvidence,
} from "@/components/dashboard/settings/shared-token-usage";
import { SharedTokenClientsPanel } from "@/components/dashboard/settings/shared-token-clients-panel";
import { useSharedTokenMutations } from "@/hooks/use-shared-tokens";
import { formatDateTimeFull } from "@/lib/format-date-time";
import {
  filterSharedTokens,
  hasUnexpectedConsumer,
  isUnexpectedConsumer,
  judgeSharedToken,
  parseExpectedConsumers,
  SHARED_TOKEN_DESCRIPTION_MAX_LENGTH,
  SHARED_TOKEN_NAME_MAX_LENGTH,
  SHARED_TOKEN_SOURCE_REFERENCE_MAX_LENGTH,
  summarizeSharedTokenConsumers,
  type SharedTokenFilter,
} from "@/lib/shared-tokens";
import type { SharedToken, SharedTokenCheckProgress } from "@/types/shared-token";

type SharedTokensSectionProps = {
  data: SharedToken[] | null;
  isLoading: boolean;
  error: string | null;
  onChanged: () => void;
  check?: SharedTokenCheckProgress | null;
};

/** 絞り込みのチップ。同じ種類・同じ利用元なら同じ選択とみなす */
function sameFilter(a: SharedTokenFilter, b: SharedTokenFilter): boolean {
  if (a.kind === "consumer" && b.kind === "consumer") return a.consumer === b.consumer;
  if (a.kind === "verdict" && b.kind === "verdict") return a.verdict === b.verdict;
  return a.kind === b.kind;
}

/**
 * 設定＞フリート運用の「アプリ間共有トークン」（#3540）。
 *
 * **件数が増えるとその場で展開する区画では扱いにくいため、専用のモーダルで開く**（#6272）。
 * 他の区画はその場で展開する`LazyFleetPanel`のままで、ここだけが例外。登録フォームは一覧の上に
 * 置き、一覧が長くてもスクロールせずに登録できるようにする。一覧は利用元（アプリ名）と
 * 検索で絞り込める。トークンはリポジトリに紐付いていないので、取得した利用元と想定される利用元を
 * リポジトリ別の代わりに使う。データは外側が先読みしているので、行の件数表示に追加の取得は要らない。
 */
export function SharedTokensSection({
  data,
  isLoading,
  error,
  onChanged,
  check = null,
}: SharedTokensSectionProps) {
  const {
    createSharedToken,
    revealSharedToken,
    updateSharedToken,
    checkUsage,
    checkingId,
    deleteSharedToken,
    isSubmitting,
    error: mutationError,
  } = useSharedTokenMutations();
  const [open, setOpen] = useState(false);
  // スマホでは登録フォームを畳んでおき、一覧の表示領域を確保する（PC・iPadは常に出す）
  const [formOpen, setFormOpen] = useState(false);
  const [filter, setFilter] = useState<SharedTokenFilter>({ kind: "all" });
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [description, setDescription] = useState("");
  const [sourceReference, setSourceReference] = useState("");
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [valueVisible, setValueVisible] = useState(false);
  // 自動生成した値は作成直後の1回だけ表示する（#4121）。
  const [created, setCreated] = useState<{ name: string; value: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SharedToken | null>(null);
  // 説明・1Password参照先・想定される利用元の編集中の入力（#4998・#6294）
  const [editing, setEditing] = useState<{ id: string; description: string; sourceReference: string; consumers: string } | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  const tokens = useMemo(() => data ?? [], [data]);
  const consumerOptions = useMemo(() => summarizeSharedTokenConsumers(tokens), [tokens]);
  const unexpectedCount = useMemo(() => tokens.filter(hasUnexpectedConsumer).length, [tokens]);
  const unusedCount = useMemo(() => tokens.filter((token) => token.lastUsedAt === null).length, [tokens]);
  const verdictCounts = useMemo(() => {
    const counts = { unused_candidate: 0, review: 0 };
    for (const token of tokens) {
      const verdict = judgeSharedToken(token);
      if (verdict === "unused_candidate" || verdict === "review") counts[verdict] += 1;
    }
    return counts;
  }, [tokens]);
  const lastCheckedAt = useMemo(
    () => tokens.flatMap((token) => (token.inspection ? [token.inspection.checkedAt] : [])).sort().at(-1) ?? null,
    [tokens],
  );
  const checkRunning = check?.running === true || checkingId === "all";
  const visibleTokens = useMemo(() => filterSharedTokens(tokens, filter, query), [tokens, filter, query]);

  function handleOpenChange(next: boolean) {
    setOpen(next);
    // 絞り込みは保存しない。開き直したら「すべて」から見る。
    // 閉じても部品はマウントされたままなので、平文の値（表示中の値・自動生成した値）はここで消す。
    // どちらも👁で再表示でき、利用側はAPIから取得するため、消しても失うものは無い
    if (!next) {
      setRevealed({});
      setCreated(null);
      setFilter({ kind: "all" });
      setQuery("");
      setExpandedId(null);
      setFormOpen(false);
      setEditing(null);
    }
  }

  async function handleAdd() {
    const trimmedName = name.trim();
    // 値が空欄ならissue-deckがランダム値を生成する
    const result = await createSharedToken({
      name: trimmedName,
      value: value || null,
      description: description.trim() || null,
      sourceReference: sourceReference.trim() || null,
    });
    if (!result) return;
    setCreated(result.generatedValue ? { name: trimmedName, value: result.generatedValue } : null);
    setName("");
    setValue("");
    setDescription("");
    setSourceReference("");
    setValueVisible(false);
    onChanged();
  }

  async function handleReveal(id: string) {
    if (revealed[id] !== undefined) {
      setRevealed((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      return;
    }
    const tokenValue = await revealSharedToken(id);
    if (tokenValue !== null) setRevealed((current) => ({ ...current, [id]: tokenValue }));
  }

  function startEditing(token: SharedToken) {
    setEditError(null);
    setEditing({
      id: token.id,
      description: token.description ?? "",
      sourceReference: token.sourceReference ?? "",
      consumers: token.expectedConsumers.join(", "),
    });
  }

  async function handleSaveDetails() {
    if (!editing) return;
    const expectedConsumers = parseExpectedConsumers(editing.consumers);
    if (!expectedConsumers) {
      setEditError("利用元の数か名前の長さが上限を超えています");
      return;
    }
    const ok = await updateSharedToken(editing.id, {
      description: editing.description.trim() || null,
      sourceReference: editing.sourceReference.trim() || null,
      expectedConsumers,
    });
    if (!ok) return;
    setEditError(null);
    setEditing(null);
    onChanged();
  }

  async function handleCheck(id?: string) {
    if (await checkUsage(id)) onChanged();
  }

  async function handleUsePurpose(id: string, purpose: string) {
    if (await updateSharedToken(id, { description: purpose })) onChanged();
  }

  async function handleDelete(id: string) {
    const ok = await deleteSharedToken(id);
    if (!ok) return;
    setRevealed((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setDeleteTarget(null);
    onChanged();
  }

  const filterChips: { key: string; label: string; count: number; filter: SharedTokenFilter; warn?: boolean }[] = [
    { key: "all", label: "すべて", count: tokens.length, filter: { kind: "all" } },
    ...(verdictCounts.unused_candidate > 0
      ? [{ key: "candidate", label: "削除候補", count: verdictCounts.unused_candidate, filter: { kind: "verdict", verdict: "unused_candidate" } as SharedTokenFilter, warn: true }]
      : []),
    ...(verdictCounts.review > 0
      ? [{ key: "review", label: "要確認", count: verdictCounts.review, filter: { kind: "verdict", verdict: "review" } as SharedTokenFilter, warn: true }]
      : []),
    ...consumerOptions.map(({ consumer, count }) => ({
      key: `consumer:${consumer}`,
      label: consumer,
      count,
      filter: { kind: "consumer", consumer } as SharedTokenFilter,
    })),
    ...(unexpectedCount > 0
      ? [{ key: "unexpected", label: "想定外あり", count: unexpectedCount, filter: { kind: "unexpected" } as SharedTokenFilter, warn: true }]
      : []),
    ...(unusedCount > 0 ? [{ key: "unused", label: "未使用", count: unusedCount, filter: { kind: "unused" } as SharedTokenFilter }] : []),
  ];

  return (
    <section className="border-b last:border-b-0">
      <div className="flex items-start gap-2 py-3">
        <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm font-medium">アプリ間共有トークン</span>
          <span className="text-xs text-muted-foreground">1Passwordから移した認証値と利用状況を管理</span>
          {isLoading && !data && <span className="text-xs text-muted-foreground">読み込み中...</span>}
          {error && <span className="text-xs text-destructive">{error}</span>}
          {data && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {tokens.length}件
              {unexpectedCount > 0 && <span className="text-destructive"><span className="ml-3">想定外の取得 {unexpectedCount}件</span></span>}
            </span>
          )}
        </div>
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
          className="flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-accent"
        >
          管理
        </button>
      </div>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          showCloseButton={false}
          className="flex h-[min(52rem,calc(100%-4rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-full md:max-w-4xl max-md:inset-0 max-md:top-0 max-md:left-0 max-md:h-dvh max-md:max-h-none max-md:max-w-full max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none"
        >
          <div className="flex items-center gap-2 border-b px-4 py-3 md:px-5">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <DialogTitle>アプリ間共有トークン</DialogTitle>
              <DialogDescription className="text-xs">
                値は暗号化して保存され、一覧・利用履歴・エラーには表示されません
              </DialogDescription>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0 md:hidden"
              aria-expanded={formOpen}
              onClick={() => setFormOpen((current) => !current)}
            >
              <Plus className="size-4" />
              新規登録
            </Button>
            <Button type="button" variant="ghost" size="sm" className="shrink-0" onClick={() => handleOpenChange(false)}>
              閉じる
            </Button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <div className={`${formOpen ? "flex" : "hidden"} flex-col gap-2 border-b bg-muted/30 px-4 py-3 md:flex md:px-5`}>
              <p className="text-xs font-medium">新規登録</p>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="shared-token-name" className="text-xs">トークン名</Label>
                  <Input id="shared-token-name" placeholder="例: EXTERNAL_API_TOKEN" maxLength={SHARED_TOKEN_NAME_MAX_LENGTH} value={name} onChange={(event) => setName(event.target.value)} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="shared-token-value" className="text-xs">トークン値（既存の値を移すときだけ）</Label>
                  <div className="flex gap-2">
                    <Input id="shared-token-value" type={valueVisible ? "text" : "password"} autoComplete="off" placeholder="空欄ならランダムな値を自動生成" value={value} onChange={(event) => setValue(event.target.value)} />
                    <Button type="button" variant="outline" className="shrink-0" onClick={() => setValueVisible((visible) => !visible)}>
                      {valueVisible ? "隠す" : "表示"}
                    </Button>
                  </div>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="shared-token-description" className="text-xs">説明（任意）</Label>
                  <Input id="shared-token-description" maxLength={SHARED_TOKEN_DESCRIPTION_MAX_LENGTH} value={description} onChange={(event) => setDescription(event.target.value)} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="shared-token-source" className="text-xs">1Password参照先（任意）</Label>
                  <Input id="shared-token-source" placeholder="op://apps/..." maxLength={SHARED_TOKEN_SOURCE_REFERENCE_MAX_LENGTH} value={sourceReference} onChange={(event) => setSourceReference(event.target.value)} />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <Button className="max-sm:w-full" onClick={() => void handleAdd()} disabled={isSubmitting || !name.trim()}>
                  {isSubmitting ? "登録中..." : value ? "移行して登録" : "登録（値を自動生成）"}
                </Button>
                <p className="text-xs text-muted-foreground">
                  値は空欄なら自動生成します。1Passwordなど外部で決まった値を移すときだけ入力してください。
                </p>
              </div>
            </div>

            <SharedTokenClientsPanel tokens={tokens} />

            {(created || (mutationError && !deleteTarget && !editing)) && (
              <div className="flex flex-col gap-1.5 border-b px-4 py-3 md:px-5">
                {mutationError && !deleteTarget && !editing && <p className="text-sm text-destructive">{mutationError}</p>}
                {created && (
                  <>
                    <p className="text-xs text-muted-foreground">
                      「{created.name}」の値を自動生成しました。この値が画面に出るのは今回だけです。利用側はAPIから取得するので、控えは不要です。
                    </p>
                    <CopyValueField value={created.value} label="自動生成した値" />
                    <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setCreated(null)}>閉じる</Button>
                  </>
                )}
              </div>
            )}

            <div className="sticky top-0 z-10 flex flex-col gap-2 border-b bg-popover px-4 py-2.5 md:px-5">
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    aria-label="トークンを検索"
                    placeholder="トークン名・説明で検索"
                    className="pl-8"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </div>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {visibleTokens.length === tokens.length ? `${tokens.length}件` : `${tokens.length}件中 ${visibleTokens.length}件`}
                </span>
              </div>
              {tokens.length > 0 && (
                <div role="group" aria-label="利用元で絞り込む" className="flex gap-1.5 overflow-x-auto pb-0.5 md:flex-wrap">
                  {filterChips.map((chip) => {
                    const active = sameFilter(chip.filter, filter);
                    return (
                      <button
                        key={chip.key}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setFilter(chip.filter)}
                        className={`shrink-0 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap ${
                          active
                            ? "border-primary bg-primary text-primary-foreground"
                            : chip.warn
                              ? "border-destructive/50 text-destructive hover:bg-accent"
                              : "hover:bg-accent"
                        }`}
                      >
                        {chip.label}
                        <span className={`ml-1 tabular-nums ${active ? "opacity-70" : "text-muted-foreground"}`}>{chip.count}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              {tokens.length > 0 && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <Button type="button" variant="outline" size="sm" disabled={checkRunning || checkingId !== null} onClick={() => void handleCheck()}>
                    <RefreshCw className={`size-3.5 ${checkRunning ? "animate-spin" : ""}`} />
                    使用状況をチェック
                  </Button>
                  {check?.running ? (
                    <span role="status" className="flex items-center gap-2 tabular-nums">
                      チェック中 {check.done} / {check.total || tokens.length}
                      <progress aria-label="チェックの進み具合" className="h-1.5 w-32" value={check.done} max={check.total || tokens.length} />
                    </span>
                  ) : (
                    <span>
                      {lastCheckedAt ? `前回: ${formatDateTimeFull(lastCheckedAt)}` : "未チェック"}
                      {check?.error && <span className="ml-3 text-destructive">{check.error}</span>}
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="px-4 md:px-5">
              {isLoading && !data && <p className="py-3 text-xs text-muted-foreground">読み込み中...</p>}
              {error && <p className="py-3 text-xs text-destructive">{error}</p>}
              {data && data.length === 0 && (
                <p className="py-3 text-xs text-muted-foreground">移行済みの共有トークンはありません</p>
              )}
              {data && data.length > 0 && visibleTokens.length === 0 && (
                <p className="py-3 text-xs text-muted-foreground">条件に合うトークンはありません</p>
              )}
              {visibleTokens.length > 0 && (
                <ul className="flex flex-col">
                  {visibleTokens.map((token) => {
                    const expanded = expandedId === token.id;
                    const detailId = `shared-token-detail-${token.id}`;
                    return (
                      <li key={token.id} className="flex flex-col gap-2 border-b py-2.5 last:border-b-0">
                        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] md:items-center">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            aria-controls={detailId}
                            onClick={() => setExpandedId(expanded ? null : token.id)}
                            className="flex min-w-0 flex-col items-start text-left"
                          >
                            <span className="flex max-w-full items-center gap-1 text-sm font-medium">
                              <span className="truncate">{token.name}</span>
                              <ChevronDown className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${expanded ? "rotate-180" : ""}`} />
                            </span>
                            {(token.description || token.inspection?.purpose) && (
                              <span className={`max-w-full text-xs text-muted-foreground ${expanded ? "" : "truncate"}`}>
                                {!token.description && <span className="mr-1 rounded border px-1">AI推定</span>}
                                {token.description ?? token.inspection?.purpose}
                              </span>
                            )}
                          </button>
                          <div className="col-span-2 row-start-2 flex flex-wrap items-center gap-1 text-xs md:col-span-1 md:row-start-auto">
                            <SharedTokenVerdictBadge token={token} />
                            <Badge variant={token.lastUsedAt ? "secondary" : "outline"}>
                              {token.lastUsedAt ? `最終利用: ${formatDateTimeFull(token.lastUsedAt)}` : "未使用"}
                            </Badge>
                            {token.consumers.map((consumer) =>
                              isUnexpectedConsumer(token.expectedConsumers, consumer) ? (
                                <Badge key={consumer} variant="destructive" title="想定される利用元に含まれていません">
                                  想定外: {consumer}
                                </Badge>
                              ) : (
                                <Badge key={consumer} variant="outline">{consumer}</Badge>
                              ),
                            )}
                          </div>
                          <div className="col-start-2 row-start-1 flex shrink-0 items-center gap-1 md:col-start-auto md:row-start-auto">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-7"
                              aria-label={revealed[token.id] !== undefined ? "トークンを隠す" : "トークンを表示"}
                              onClick={() => void handleReveal(token.id)}
                            >
                              {revealed[token.id] !== undefined ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-7"
                              disabled={isSubmitting}
                              aria-label={`${token.name}を削除`}
                              onClick={() => setDeleteTarget(token)}
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </div>
                        </div>
                        {revealed[token.id] !== undefined && (
                          <CopyValueField value={revealed[token.id]} label={`${token.name}の値`} />
                        )}
                        {expanded && (
                          <div id={detailId} className="grid gap-4 rounded-md bg-muted/40 px-3 py-2 md:grid-cols-2">
                            {editing?.id === token.id ? (
                              <div className="flex min-w-0 flex-col gap-1.5">
                                <Label htmlFor={`shared-token-edit-description-${token.id}`} className="text-xs">説明</Label>
                                <Textarea
                                  id={`shared-token-edit-description-${token.id}`}
                                  maxLength={SHARED_TOKEN_DESCRIPTION_MAX_LENGTH}
                                  value={editing.description}
                                  onChange={(event) => setEditing({ ...editing, description: event.target.value })}
                                />
                                <Label htmlFor={`shared-token-edit-source-${token.id}`} className="text-xs">1Password参照先（空欄で消す）</Label>
                                <Input
                                  id={`shared-token-edit-source-${token.id}`}
                                  placeholder="op://apps/..."
                                  maxLength={SHARED_TOKEN_SOURCE_REFERENCE_MAX_LENGTH}
                                  value={editing.sourceReference}
                                  onChange={(event) => setEditing({ ...editing, sourceReference: event.target.value })}
                                />
                                <Label htmlFor={`shared-token-expected-${token.id}`} className="text-xs">
                                  想定される利用元（カンマ区切り。空欄で未設定に戻す）
                                </Label>
                                <Input
                                  id={`shared-token-expected-${token.id}`}
                                  placeholder="例: aide, myroom"
                                  value={editing.consumers}
                                  onChange={(event) => setEditing({ ...editing, consumers: event.target.value })}
                                />
                                {(editError || mutationError) && <p className="text-xs text-destructive">{editError ?? mutationError}</p>}
                                <div className="flex gap-2">
                                  <Button type="button" size="sm" disabled={isSubmitting} onClick={() => void handleSaveDetails()}>保存</Button>
                                  <Button type="button" variant="outline" size="sm" disabled={isSubmitting} onClick={() => { setEditing(null); setEditError(null); }}>取消</Button>
                                </div>
                                <p className="text-xs text-muted-foreground">トークン名と値は、アプリが名前で取得するため変更できません。</p>
                              </div>
                            ) : (
                              <div className="flex min-w-0 flex-col gap-1 text-xs">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-medium">登録内容</span>
                                  <Button type="button" variant="outline" size="sm" aria-label={`${token.name}を編集`} onClick={() => startEditing(token)}>編集</Button>
                                </div>
                                <span className="text-muted-foreground">説明</span>
                                <span className="break-words">{token.description ?? "（未入力）"}</span>
                                <span className="text-muted-foreground">1Password参照先</span>
                                <span className="break-all">{token.sourceReference ?? "（未入力）"}</span>
                                <span className="text-muted-foreground">想定される利用元</span>
                                <span className="flex flex-wrap gap-1">
                                  {token.expectedConsumers.length > 0 ? (
                                    token.expectedConsumers.map((consumer) => (
                                      <Badge key={consumer} variant="secondary">{consumer}</Badge>
                                    ))
                                  ) : (
                                    "未設定（想定外の取得を通知しません）"
                                  )}
                                </span>
                              </div>
                            )}
                            <SharedTokenUsagePanel
                              token={token}
                              busy={checkingId === token.id}
                              disabled={checkRunning || checkingId !== null || isSubmitting}
                              onCheck={() => void handleCheck(token.id)}
                              onUsePurpose={(purpose) => void handleUsePurpose(token.id, purpose)}
                            />
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              <p className="py-3 text-xs text-muted-foreground">
                想定される利用元を設定したトークンは、それ以外の利用元が取得するとプッシュ通知で知らせます（同じ組は24時間に1回）。共通の鍵では利用元は自己申告のため、取得を止める仕組みではありません（利用元ごとの鍵は登録した名前だけを許します）。
              </p>
            </div>
          </div>

          <AlertDialog open={deleteTarget !== null} onOpenChange={(next) => !next && !isSubmitting && setDeleteTarget(null)}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>トークンを削除しますか？</AlertDialogTitle>
                <AlertDialogDescription>
                  「{deleteTarget?.name}」を削除します。このトークンを使っているアプリは、次の取得から認証に失敗します。元に戻せません。
                </AlertDialogDescription>
              </AlertDialogHeader>
              {deleteTarget && (
                <ul className="rounded-md bg-muted px-3 py-2 text-xs">
                  {sharedTokenEvidence(deleteTarget).map((line) => <li key={line}>{line}</li>)}
                </ul>
              )}
              {mutationError && <p className="text-sm text-destructive">{mutationError}</p>}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={isSubmitting}>キャンセル</AlertDialogCancel>
                <AlertDialogAction
                  className="bg-destructive text-white hover:bg-destructive/90"
                  disabled={isSubmitting}
                  onClick={(event) => {
                    event.preventDefault();
                    if (deleteTarget) void handleDelete(deleteTarget.id);
                  }}
                >
                  {isSubmitting ? "削除中…" : "削除する"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </DialogContent>
      </Dialog>
    </section>
  );
}
