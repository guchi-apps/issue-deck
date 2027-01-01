"use client";

import { useCallback, useEffect, useState } from "react";

import { CopyValueField } from "@/components/dashboard/settings/copy-value-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { clientErrorMessage } from "@/lib/client-error-message";
import { formatDateTimeFull } from "@/lib/format-date-time";

type Host = { host: string; hasKey: boolean; keyLastUsedAt: string | null; legacyLastUsedAt: string | null };
type HostKeysData = { hosts: Host[]; legacyLastUsedAt: string | null };

const ENDPOINT = "/api/settings/dispatch-host-keys";

/** 常駐ホストごとの鍵の管理（#6621）。鍵の値は発行の直後に1回だけ表示する */
export function DispatchHostKeysSection() {
  const [data, setData] = useState<HostKeysData | null>(null);
  const [issued, setIssued] = useState<{ host: string; key: string } | null>(null);
  const [confirm, setConfirm] = useState<{ host: string; action: "rotate" | "delete" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [newHost, setNewHost] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(ENDPOINT);
      if (!res.ok) throw new Error(`取得に失敗しました (${res.status})`);
      setData((await res.json()) as HostKeysData);
    } catch (err) {
      setError(clientErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    // 区画を開いたときに1回だけ読み込む
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function run(host: string, action: "issue" | "rotate" | "delete") {
    setBusy(true);
    setError(null);
    try {
      const res =
        action === "delete"
          ? await fetch(`${ENDPOINT}?host=${encodeURIComponent(host)}`, { method: "DELETE" })
          : await fetch(ENDPOINT, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ host }),
            });
      if (!res.ok) throw new Error(`保存に失敗しました (${res.status})`);
      if (action !== "delete") setIssued({ host, key: ((await res.json()) as { key: string }).key });
      setConfirm(null);
      setNewHost("");
      await load();
    } catch (err) {
      setError(clientErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function issueForNewHost() {
    const host = newHost.trim();
    if (!host) return;
    // 鍵があるホストは作り直しになるので、一覧の行で確認してから行う
    if (data?.hosts.some((row) => row.host === host && row.hasKey)) {
      setConfirm({ host, action: "rotate" });
      return;
    }
    void run(host, "issue");
  }

  return (
    <div className="flex flex-col gap-2 px-4 py-3 md:px-5">
      {error && <p className="text-xs text-destructive">{error}</p>}
      {issued && (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs text-muted-foreground">
            「{issued.host}」の鍵です。表示は今回だけです。そのホストの dispatch.env の DISPATCH_SECRET
            をこの値へ差し替え、pollerと通知の受け手を再起動してください。
          </p>
          <CopyValueField value={issued.key} label="発行した鍵" />
          <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setIssued(null)}>
            閉じる
          </Button>
        </div>
      )}
      {!data && !error && <p className="text-xs text-muted-foreground">読み込み中...</p>}
      {data && (
        <>
          <p className="text-xs text-muted-foreground">
            {data.legacyLastUsedAt
              ? `共通の鍵の最終利用: ${formatDateTimeFull(data.legacyLastUsedAt)}`
              : "直近30日、共通の鍵での呼び出しはありません"}
          </p>
          <ul className="flex flex-col">
            {data.hosts.map((row) => (
              <li key={row.host} className="flex flex-col gap-1 border-b py-2 last:border-b-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 break-all text-sm font-medium">{row.host}</span>
                  {row.hasKey ? (
                    <>
                      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirm({ host: row.host, action: "rotate" })}>
                        作り直す
                      </Button>
                      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirm({ host: row.host, action: "delete" })}>
                        削除
                      </Button>
                    </>
                  ) : (
                    <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void run(row.host, "issue")}>
                      鍵を発行
                    </Button>
                  )}
                </div>
                <span className="text-xs text-muted-foreground">
                  {!row.hasKey
                    ? "鍵は未発行"
                    : row.keyLastUsedAt
                      ? `鍵の最終利用: ${formatDateTimeFull(row.keyLastUsedAt)}`
                      : "鍵は未使用"}
                  {row.legacyLastUsedAt && ` ／ 共通の鍵の最終利用: ${formatDateTimeFull(row.legacyLastUsedAt)}`}
                </span>
                {confirm?.host === row.host && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-destructive">
                      今の鍵はすぐに使えなくなります。{confirm.action === "rotate" ? "作り直しますか？" : "削除しますか？"}
                    </span>
                    <Button type="button" size="sm" disabled={busy} onClick={() => void run(row.host, confirm.action)}>
                      実行
                    </Button>
                    <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirm(null)}>
                      取消
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              issueForNewHost();
            }}
          >
            <Input
              value={newHost}
              onChange={(event) => setNewHost(event.target.value)}
              placeholder="一覧に無いホスト名"
              aria-label="鍵を発行するホスト名"
              className="min-w-0 flex-1"
            />
            <Button type="submit" variant="outline" size="sm" disabled={busy || !newHost.trim()}>
              鍵を発行
            </Button>
          </form>
        </>
      )}
    </div>
  );
}
