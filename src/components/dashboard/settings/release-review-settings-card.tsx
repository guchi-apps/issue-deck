"use client";

import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";

import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ScopeChip, SettingField, SettingsCard } from "@/components/dashboard/settings/ai-model-layout";
import {
  BULK_RESERVE_MODEL_GROUPS,
  describeBulkReserveModel,
  type ClaudeLocalModel,
  type CodexLocalModel,
} from "@/lib/app-settings";
import type { DispatchAgent } from "@/lib/dispatch/dispatch-job";
import { clientErrorMessage } from "@/lib/client-error-message";
import {
  RELEASE_REVIEW_AGENT_OPTIONS,
  RELEASE_REVIEW_HOST_AUTO,
  RELEASE_REVIEW_MODEL_INHERIT,
  describeReleaseReviewEffectiveHosts,
  releaseReviewModelPatch,
  releaseReviewModelValue,
  type ReleaseReviewAgentSetting,
  type ReleaseReviewHostStatus,
} from "@/lib/release-review-execution";
import { cn } from "@/lib/utils";

type Values = {
  agent: ReleaseReviewAgentSetting;
  claudeModel: ClaudeLocalModel;
  codexModel: CodexLocalModel;
  host: string;
  hostFallback: boolean;
  inheritedAssignee: string;
  effectiveAssignee: string;
  effectiveAgent: DispatchAgent;
  hosts: ReleaseReviewHostStatus[];
};

const ENDPOINT = "/api/settings/release-review-execution";

/**
 * 本番レビュー（リリース候補の統合検証・全体レビュー）のモデルと実行ホスト（#5721・#5754）。
 * モデルの選択が担当（Claude Code／Codex）も決めるので、欄は1つにする。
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
  const modelValue = values ? releaseReviewModelValue(values) : RELEASE_REVIEW_MODEL_INHERIT;
  const inheritLabel = RELEASE_REVIEW_AGENT_OPTIONS[0].label;

  return (
    <SettingsCard
      id="release-review-settings"
      step="2"
      icon={ShieldCheck}
      iconClassName="bg-rose-500/15 text-rose-700 dark:text-rose-300"
      title="本番レビュー"
      scope={<ScopeChip tone="rose">リリース候補の統合検証・全体レビュー</ScopeChip>}
      description="developからmainへ出すリリース候補の検証です。全体レビューに使うAIのモデルと、実行するホストを選びます。iOSのビルド確認など、Macで動かしたい検証があるときはMac miniを選べます。全リポジトリ共通で、変えた時点で保存されます。"
    >
      {values === null ? (
        <p className="text-xs text-muted-foreground">{error ?? "読み込み中…"}</p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-3">
              <SettingField
                id="release-review-model"
                label="全体レビューのモデル"
                badge={values.agent === "inherit" ? <ScopeChip tone="primary">追従</ScopeChip> : <ScopeChip tone="amber">個別設定</ScopeChip>}
                help={values.agent === "inherit" ? `今: ${values.inheritedAssignee}（アプリ内AI「原因診断・新規アプリ相談」の設定で決まります）。モデルを直接選ぶこともできます。` : "差分全体を1回で見る重い判断です。統合検証はAIを使わないため、モデルの影響を受けません。"}
              >
                <Select
                  value={modelValue}
                  disabled={saving}
                  onValueChange={(value) => {
                    const patch = releaseReviewModelPatch(value);
                    if (patch) save(patch);
                  }}
                >
                  <SelectTrigger id="release-review-model" className="w-full">
                    <SelectValue>{modelValue === RELEASE_REVIEW_MODEL_INHERIT ? inheritLabel : describeBulkReserveModel(modelValue)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={RELEASE_REVIEW_MODEL_INHERIT}>{inheritLabel}</SelectItem>
                    {BULK_RESERVE_MODEL_GROUPS.map((group) => (
                      <SelectGroup key={group.label}>
                        <SelectSeparator />
                        <SelectLabel>{group.label}</SelectLabel>
                        {group.options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                      </SelectGroup>
                    ))}
                  </SelectContent>
                </Select>
              </SettingField>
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
            （リポジトリの登録状況や、リポジトリごとの統合検証ホストの指定によって変わります）
          </p>
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
      )}
    </SettingsCard>
  );
}

function describeEffective(values: Values | null, hosts: ReleaseReviewHostStatus[]): string {
  if (!values) return "";
  const { verify, review } = describeReleaseReviewEffectiveHosts({ hosts, setting: values, agent: values.effectiveAgent });
  return `統合検証 → ${verify}／全体レビュー → ${review}／全体レビューのモデル ${values.effectiveAssignee}`;
}
