"use client";

import { useCallback, useEffect, useState } from "react";

import { CopyValueField } from "@/components/dashboard/settings/copy-value-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { clientErrorMessage } from "@/lib/client-error-message";
import { formatDateTimeFull } from "@/lib/format-date-time";
import type { SharedToken } from "@/types/shared-token";

type Client = {
  id: string;
  consumer: string;
  readableNames: string[];
  writableNames: string[];
  lastUsedAt: string | null;
};
type ConsumerUsage = { consumer: string; lastUsedAt: string };
type ClientsData = { clients: Client[]; legacyConsumers: ConsumerUsage[]; switchedConsumers: ConsumerUsage[] };
type Draft = { id: string | null; consumer: string; readable: string; writable: string };

const ENDPOINT = "/api/settings/shared-token-clients";
const splitNames = (value: string) => value.split(/[\s,、]+/).filter(Boolean);

/**
 * 利用元ごとの鍵の管理（#6617）。開いたときにだけ読み込む。
 * 鍵の値は発行・作り直しの直後に1回だけ表示する。
 */
export function SharedTokenClientsPanel({ tokens }: { tokens: SharedToken[] }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ClientsData | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [issued, setIssued] = useState<{ consumer: string; key: string } | null>(null);
  const [confirm, setConfirm] = useState<{ id: string; action: "rotate" | "delete" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(ENDPOINT);
      if (!res.ok) throw new Error(`取得に失敗しました (${res.status})`);
      setData((await res.json()) as ClientsData);
    } catch (err) {
      setError(clientErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    // 区画を開いたときに1回だけ読み込む
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (open) void load();
  }, [open, load]);

  /** 利用記録でこの利用元が使っているトークン名（入力の下書き） */
  const usedNames = (consumer: string) =>
    tokens.filter((t) => t.consumers.some((c) => c.toLowerCase() === consumer)).map((t) => t.name);

  async function send(url: string, method: string, body?: unknown): Promise<{ key?: string } | null> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method,
        ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
      if (res.status === 409) throw new Error("この利用元の鍵は既にあります");
      if (!res.ok) throw new Error(`保存に失敗しました (${res.status})`);
      return (await res.json()) as { key?: string };
    } catch (err) {
      setError(clientErrorMessage(err));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function handleSave() {
    if (!draft) return;
    const names = { readableNames: splitNames(draft.readable), writableNames: splitNames(draft.writable) };
    const result = draft.id
      ? await send(`${ENDPOINT}/${draft.id}`, "PATCH", names)
      : await send(ENDPOINT, "POST", { consumer: draft.consumer, ...names });
    if (!result) return;
    if (result.key) setIssued({ consumer: draft.consumer, key: result.key });
    setDraft(null);
    await load();
  }

  async function handleConfirm() {
    if (!confirm) return;
    const client = data?.clients.find((c) => c.id === confirm.id);
    const result = await send(`${ENDPOINT}/${confirm.id}`, confirm.action === "rotate" ? "POST" : "DELETE");
    if (!result) return;
    if (result.key && client) setIssued({ consumer: client.consumer, key: result.key });
    setConfirm(null);
    await load();
  }

  const keyedConsumers = new Set(data?.clients.map((c) => c.consumer));

  return (
    <div className="flex flex-col gap-2 border-b px-4 py-3 md:px-5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          <span className="text-xs font-medium">利用元ごとの鍵</span>
          <span className="text-xs text-muted-foreground">利用元ごとに、読み書きできるトークンを限った鍵を発行します</span>
        </div>
        <Button type="button" variant="outline" size="sm" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? "閉じる" : "開く"}
        </Button>
      </div>

      {open && (
        <>
          {error && <p className="text-xs text-destructive">{error}</p>}
          {issued && (
            <div className="flex flex-col gap-1.5">
              <p className="text-xs text-muted-foreground">
                「{issued.consumer}」の鍵です。表示は今回だけです。利用元の SHARED_TOKEN_API_SECRET をこの値へ差し替えてください。
              </p>
              <CopyValueField value={issued.key} label="発行した鍵" />
              <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setIssued(null)}>閉じる</Button>
            </div>
          )}
          {!data && !error && <p className="text-xs text-muted-foreground">読み込み中...</p>}
          {data && (
            <ul className="flex flex-col">
              {data.clients.map((client) => (
                <li key={client.id} className="flex flex-col gap-1 border-b py-2 last:border-b-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="flex-1 text-sm font-medium">{client.consumer}</span>
                    <span className="text-xs text-muted-foreground">
                      {client.lastUsedAt ? `最終利用: ${formatDateTimeFull(client.lastUsedAt)}` : "未使用"}
                    </span>
                    <Button type="button" variant="outline" size="sm" aria-label={`${client.consumer}の鍵を編集`} onClick={() => setDraft({ id: client.id, consumer: client.consumer, readable: client.readableNames.join(", "), writable: client.writableNames.join(", ") })}>編集</Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => setConfirm({ id: client.id, action: "rotate" })}>作り直す</Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => setConfirm({ id: client.id, action: "delete" })}>削除</Button>
                  </div>
                  <span className="break-all text-xs text-muted-foreground">読み取り: {client.readableNames.join(", ") || "なし"}</span>
                  <span className="break-all text-xs text-muted-foreground">書き込み: {client.writableNames.join(", ") || "なし"}</span>
                  {confirm?.id === client.id && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs text-destructive">
                        今の鍵はすぐに使えなくなります。{confirm.action === "rotate" ? "作り直しますか？" : "削除しますか？"}
                      </span>
                      <Button type="button" size="sm" disabled={busy} onClick={() => void handleConfirm()}>実行</Button>
                      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirm(null)}>取消</Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {data && data.legacyConsumers.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">直近30日に共通の鍵で呼んでいる利用元（押すと鍵の発行へ）</span>
              <div className="flex flex-wrap gap-1.5">
                {data.legacyConsumers.map(({ consumer }) => (
                  <Button
                    key={consumer}
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={keyedConsumers.has(consumer.toLowerCase())}
                    onClick={() => setDraft({ id: null, consumer: consumer.toLowerCase(), readable: usedNames(consumer.toLowerCase()).join(", "), writable: "" })}
                  >
                    {consumer}
                  </Button>
                ))}
              </div>
            </div>
          )}
          {data && data.switchedConsumers.length > 0 && (
            <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
              <span>切り替え済み（鍵で呼んだあと、共通の鍵の利用がない）</span>
              {data.switchedConsumers.map(({ consumer, lastUsedAt }) => (
                <span key={consumer}>
                  {consumer}: 共通の鍵の最終利用 {formatDateTimeFull(lastUsedAt)}
                </span>
              ))}
            </div>
          )}
          {draft ? (
            <div className="flex flex-col gap-1.5 rounded-md bg-muted/40 px-3 py-2">
              <Label htmlFor="shared-token-client-consumer" className="text-xs">利用元の名前</Label>
              <Input id="shared-token-client-consumer" value={draft.consumer} disabled={draft.id !== null} onChange={(e) => setDraft({ ...draft, consumer: e.target.value })} />
              <Label htmlFor="shared-token-client-readable" className="text-xs">読み取れるトークン名（カンマ区切り）</Label>
              <Input id="shared-token-client-readable" value={draft.readable} onChange={(e) => setDraft({ ...draft, readable: e.target.value })} />
              <Label htmlFor="shared-token-client-writable" className="text-xs">書き込めるトークン名（要るときだけ）</Label>
              <Input id="shared-token-client-writable" value={draft.writable} onChange={(e) => setDraft({ ...draft, writable: e.target.value })} />
              <p className="text-xs text-muted-foreground">書き込みは *_ACCESS_APP_TOKEN も指定できます（アプリ別トークン全部）。</p>
              <div className="flex gap-2">
                <Button type="button" size="sm" disabled={busy || !draft.consumer.trim()} onClick={() => void handleSave()}>
                  {draft.id ? "保存" : "鍵を発行"}
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setDraft(null)}>取消</Button>
              </div>
              {!draft.id && <p className="text-xs text-muted-foreground">読み取りの欄は利用記録から下書きします。発行の前に確かめてください。</p>}
            </div>
          ) : (
            <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setDraft({ id: null, consumer: "", readable: "", writable: "" })}>
              利用元を追加
            </Button>
          )}
        </>
      )}
    </div>
  );
}
