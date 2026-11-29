"use client";

import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ScopeChip, SettingField, SettingsCard } from "@/components/dashboard/settings/ai-model-layout";
import {
  CLAUDE_LOCAL_MODEL_OPTIONS,
  CODEX_LOCAL_MODEL_OPTIONS,
  type ClaudeLocalModel,
  type CodexLocalModel,
} from "@/lib/app-settings";
import { clientErrorMessage } from "@/lib/client-error-message";
import {
  RELEASE_REVIEW_AGENT_OPTIONS,
  RELEASE_REVIEW_HOST_AUTO,
  type ReleaseReviewAgentSetting,
} from "@/lib/release-review-execution";
import { cn } from "@/lib/utils";

type HostRow = { name: string; label: string; online: boolean; verify: boolean; review: boolean; codex: boolean };

type Values = {
  agent: ReleaseReviewAgentSetting;
  claudeModel: ClaudeLocalModel;
  codexModel: CodexLocalModel;
  host: string;
  hostFallback: boolean;
  inheritedAssignee: string;
  effectiveAssignee: string;
  hosts: HostRow[];
};

const ENDPOINT = "/api/settings/release-review-execution";

/**
 * 本番レビュー（リリース候補の統合検証・全体レビュー）の担当と実行ホスト（#5721）。
 * 値の取得・保存とも専用APIで完結し、変えた時点で保存する（区分下部の保存バーには載らない）。
 */
export function ReleaseReviewSettingsCard() {
  const [values, setValues] = useState<Values | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(ENDPOINT)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data: Values) => {
        if (!cancelled) setValues(data);
      })
      .catch(() => {
        if (!cancelled) setError("現在の値を取得できませんでした");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function save(patch: Partial<Pick<Values, "agent" | "claudeModel" | "codexModel" | "host" | "hostFallback">>) {
    if (!values) return;
    const previous = values;
    setValues({ ...values, ...patch });
    setError(null);
    setSaving(true);
    try {
      const res = await fetch(ENDPOINT, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(`リクエストに失敗しました (${res.status})`);
      setValues((await res.json()) as Values);
    } catch (err) {
      setValues(previous);
      setError(clientErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const hosts = values?.hosts ?? [];
  // 保存済みのホストが一覧に無い（ホストの登録が消えた）ときも、選択中の値として出す
  const hostOptions =
    values && values.host !== RELEASE_REVIEW_HOST_AUTO && !hosts.some((host) => host.name === values.host)
      ? [...hosts, { name: values.host, label: values.host, online: false, verify: false, review: false, codex: false }]
      : hosts;
  const effective = describeEffective(values, hostOptions);

  return (
    <SettingsCard
      id="release-review-settings"
      step="2"
      icon={ShieldCheck}
      iconClassName="bg-rose-500/15 text-rose-700 dark:text-rose-300"
      title="本番レビュー"
      scope={<ScopeChip tone="rose">リリース候補の統合検証・全体レビュー</ScopeChip>}
      description="developからmainへ出すリリース候補の検証です。iOSのビルド確認など、Macで動かしたい検証があるときはMac miniを選べます。全リポジトリ共通で、変えた時点で保存されます。"
    >
      {values === null ? (
        <p className="text-xs text-muted-foreground">{error ?? "読み込み中…"}</p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-3">
              <SettingField
                id="release-review-agent"
                label="全体レビューの担当"
                badge={values.agent === "inherit" ? <ScopeChip tone="primary">追従</ScopeChip> : <ScopeChip tone="amber">個別設定</ScopeChip>}
                help={values.agent === "inherit" ? `今: ${values.inheritedAssignee}（アプリ内AI「原因診断・新規アプリ相談」のモデルで決まります）` : "差分全体を1回で見る重い判断です。統合検証はAIを使わないため、担当の影響を受けません。"}
              >
                <Select value={values.agent} disabled={saving} onValueChange={(value) => save({ agent: value as ReleaseReviewAgentSetting })}>
                  <SelectTrigger id="release-review-agent" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{RELEASE_REVIEW_AGENT_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
                </Select>
              </SettingField>
              {values.agent === "claude" && (
                <SettingField id="release-review-claude-model" label="モデル">
                  <Select value={values.claudeModel} disabled={saving} onValueChange={(value) => save({ claudeModel: value as ClaudeLocalModel })}>
                    <SelectTrigger id="release-review-claude-model" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>{CLAUDE_LOCAL_MODEL_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
                  </Select>
                </SettingField>
              )}
              {values.agent === "codex" && (
                <SettingField id="release-review-codex-model" label="モデル">
                  <Select value={values.codexModel} disabled={saving} onValueChange={(value) => save({ codexModel: value as CodexLocalModel })}>
                    <SelectTrigger id="release-review-codex-model" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>{CODEX_LOCAL_MODEL_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
                  </Select>
                </SettingField>
              )}
            </div>

            <div className="flex flex-col gap-3">
              <SettingField
                id="release-review-host"
                label="実行するホスト"
                help="統合検証をこのホストへ積み、全体レビューは統合検証を実行したホストで続けます（証跡をそのホストのファイルから読むため）。"
              >
                <Select value={values.host} disabled={saving} onValueChange={(value) => save({ host: value })}>
                  <SelectTrigger id="release-review-host" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={RELEASE_REVIEW_HOST_AUTO}>自動（DeskMini優先）</SelectItem>
                    {hostOptions.map((host) => <SelectItem key={host.name} value={host.name}>{host.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </SettingField>

              {hostOptions.length > 0 && (
                <ul className="flex flex-col gap-1.5" aria-label="本番レビューができるホスト">
                  {hostOptions.map((host) => (
                    <li key={host.name} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs">
                      <span className="flex items-center gap-1.5 font-semibold">
                        <span aria-hidden className={cn("inline-block size-2 rounded-full", host.online ? "bg-emerald-500" : "bg-muted-foreground/40")} />
                        {host.label}
                        {!host.online && <span className="font-normal text-muted-foreground">オフライン</span>}
                      </span>
                      <span className="flex flex-wrap gap-1">
                        <ScopeChip tone={host.verify ? "green" : "muted"}>統合検証{host.verify ? "" : "不可"}</ScopeChip>
                        <ScopeChip tone={host.review ? "green" : "muted"}>全体レビュー{host.review ? "" : "不可"}</ScopeChip>
                        <ScopeChip tone={host.codex ? "green" : "muted"}>Codex{host.codex ? "" : "不可"}</ScopeChip>
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              {values.host !== RELEASE_REVIEW_HOST_AUTO && (
                <fieldset className="flex flex-col gap-1.5" disabled={saving}>
                  <legend className="mb-1 text-xs font-semibold">指定したホストが使えないとき</legend>
                  <label className="flex items-start gap-2 text-sm">
                    <input type="radio" name="release-review-host-fallback" className="mt-1" checked={values.hostFallback} onChange={() => save({ hostFallback: true })} />
                    <span>
                      他のホストで実行する
                      <span className="block text-xs text-muted-foreground">オフライン・未対応・担当のCLIが無いときは、自動と同じ順で選び直します。</span>
                    </span>
                  </label>
                  <label className="flex items-start gap-2 text-sm">
                    <input type="radio" name="release-review-host-fallback" className="mt-1" checked={!values.hostFallback} onChange={() => save({ hostFallback: false })} />
                    <span>
                      実行しない（失敗として記録）
                      <span className="block text-xs text-muted-foreground">リリース候補に未実行の理由が出ます。ホストが戻ってから再実行してください。</span>
                    </span>
                  </label>
                </fieldset>
              )}
            </div>
          </div>

          <p className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground" data-testid="release-review-assignee">
            いまの実効: {effective}
            （リポジトリごとに統合検証のホストが決まっている場合は、そちらが優先です）
          </p>
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
      )}
    </SettingsCard>
  );
}

function describeEffective(values: Values | null, hosts: HostRow[]): string {
  if (!values) return "";
  const assignee = values.effectiveAssignee;
  if (values.host === RELEASE_REVIEW_HOST_AUTO) return `統合検証・全体レビュー → 自動（DeskMini優先）／全体レビューの担当 ${assignee}`;
  const host = hosts.find((row) => row.name === values.host);
  const label = host?.label ?? values.host;
  if (host?.online) return `統合検証・全体レビュー → ${label}／全体レビューの担当 ${assignee}`;
  return values.hostFallback
    ? `${label}がオフラインのため、いまは他のホストで実行します／全体レビューの担当 ${assignee}`
    : `${label}がオフラインのため、いまは実行しません（失敗として記録）／全体レビューの担当 ${assignee}`;
}
