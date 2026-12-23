"use client";

import { MobileSettingsButton } from "@/components/dashboard/mobile/mobile-settings-button";

import { Camera, ChevronRight, ExternalLink, Plus, RefreshCw, Smartphone } from "lucide-react";
import { useState } from "react";

import {
  IosExtensionIssueDialog,
  type IosExtensionStartProps,
  type IosExtensionIssueTarget,
} from "@/components/dashboard/ios-extension-issue-dialog";
import { IosExtensionLayoutPreview } from "@/components/dashboard/ios-extension-layout-preview";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useIosExtensions, type IosExtensionRepository } from "@/hooks/use-ios-extensions";
import { formatMonthDayTime } from "@/lib/format-date-time";
import type { StoredIosWidgetPreview } from "@/lib/ios-extension-layout";
import type { IosWidgetSnapshotRun, StoredIosWidgetSnapshots } from "@/lib/ios-widget-snapshots";
import { groupIosExtensionFeatures, iosPlacementLabel, type IosExtensionFeature } from "@/lib/ios-extensions";
import type { Issue } from "@/types/issue";

/**
 * iOS拡張一覧（#3708）。リポジトリのSwiftソースから検出したウィジェット・ロック画面・ライブアクティビティ・コントロール。
 * 同じ機能の置き場所は1行にまとめ、配置イメージ図を添える（#6014）。書き出しスクリプトを持つアプリは、
 * Macで実際に描画した画像を図に使える（#6025）
 */
export function IosExtensionsPanel({ active = true, onBack, onIssueCreated, onLoaded, start }: { active?: boolean; onBack?: () => void; onIssueCreated: (issue: Issue) => void; onLoaded?: (repositories: IosExtensionRepository[]) => void; start: IosExtensionStartProps }) {
  const { repositories, isLoading, error, refresh, generatePreview, requestSnapshot } = useIosExtensions(active, onLoaded);
  const [target, setTarget] = useState<IosExtensionIssueTarget | null>(null);
  const names = repositories.map((repository) => repository.fullName);

  return (
    <section className="flex min-h-full flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          {onBack && <Button variant="ghost" size="sm" className="-ml-2 mb-1" onClick={onBack}>← 戻る</Button>}
          <h2 className="flex items-center gap-1.5 text-sm font-bold">
            <Smartphone className="size-4" aria-hidden />
            iOS拡張
          </h2>
          <p className="text-[11px] text-muted-foreground">ソースから検出したウィジェット・ロック画面・ライブアクティビティ・コントロール（検出結果のため漏れることがあります）</p>
        </div>
        <div className="flex gap-2">
          <MobileSettingsButton />
          <Button variant="outline" size="sm" onClick={() => void refresh(true)} disabled={isLoading}>
            <RefreshCw className={isLoading ? "animate-spin" : ""} />更新
          </Button>
          <Button size="sm" disabled={names.length === 0} onClick={() => setTarget({ repositoryFullName: names[0], feature: null })}>
            <Plus />拡張を追加
          </Button>
        </div>
      </header>

      {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      {isLoading && repositories.length === 0 ? (
        <div role="status" aria-busy="true" aria-label="iOS拡張を読み込んでいます" className="space-y-3">
          {[0, 1].map((i) => (
            <div key={i} className="rounded-xl border bg-card shadow-sm">
              <div className="flex items-center justify-between gap-2 border-b px-4 py-2.5">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-7 w-28" />
              </div>
              <div className="divide-y">
                {[0, 1].map((j) => (
                  <div key={j} className="flex items-center justify-between gap-2 px-4 py-2.5">
                    <div className="flex-1 space-y-1.5"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-3 w-2/3" /></div>
                    <Skeleton className="h-7 w-20" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : repositories.length === 0 && !error ? (
        <div className="rounded-xl border border-dashed p-10 text-center text-sm text-muted-foreground">iOSアプリのリポジトリが接続されていません。</div>
      ) : (
        <div className="space-y-3">
          {repositories.map((repository) => (
            <RepositoryCard
              key={repository.fullName}
              repository={repository}
              onAdd={() => setTarget({ repositoryFullName: repository.fullName, feature: null })}
              onEdit={(feature) => setTarget({ repositoryFullName: repository.fullName, feature })}
              onDelete={(feature) => setTarget({ repositoryFullName: repository.fullName, feature, mode: "delete" })}
              onGenerate={(feature) => generatePreview(repository.fullName, feature)}
              onRequestSnapshot={() => requestSnapshot(repository.fullName)}
            />
          ))}
        </div>
      )}

      <IosExtensionIssueDialog target={target} repositories={names} start={start} onClose={() => setTarget(null)} onCreated={onIssueCreated} />
    </section>
  );
}

/** リポジトリごとのアコーディオン（#6077）。初期は閉じ、取得失敗のカードだけは気付けるよう開いておく */
function RepositoryCard({
  repository,
  onAdd,
  onEdit,
  onDelete,
  onGenerate,
  onRequestSnapshot,
}: {
  repository: IosExtensionRepository;
  onAdd: () => void;
  onEdit: (feature: IosExtensionFeature) => void;
  onDelete: (feature: IosExtensionFeature) => void;
  onGenerate: (feature: IosExtensionFeature) => Promise<void>;
  onRequestSnapshot: () => Promise<void>;
}) {
  const [open, setOpen] = useState(Boolean(repository.error));
  const features = groupIosExtensionFeatures(repository.extensions);
  const bodyId = `ios-repo-${repository.fullName.replace(/[^a-zA-Z0-9_-]/g, "-")}`;

  return (
    <article className="min-w-0 rounded-xl border bg-card shadow-sm">
      <div className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 ${open ? "border-b" : ""}`}>
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={() => setOpen((value) => !value)}
            className="inline-flex min-w-0 items-center gap-1 text-left text-[13px] font-semibold hover:underline"
          >
            <ChevronRight className={`size-4 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
            <span className="break-all">{repository.fullName}</span>
          </button>
          <a href={repository.htmlUrl} target="_blank" rel="noreferrer" aria-label={`${repository.fullName}をGitHubで開く`} className="text-muted-foreground hover:text-foreground">
            <ExternalLink className="size-3" />
          </a>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="secondary">{repository.error ? "取得失敗" : features.length > 0 ? `拡張 ${features.length}件を検出` : "拡張なし"}</Badge>
          <Button variant="outline" size="sm" onClick={onAdd}><Plus />追加</Button>
        </div>
      </div>
      {open && (
        <div id={bodyId}>
          {repository.error ? (
            <p className="px-4 py-3 text-sm text-destructive">{repository.error}</p>
          ) : features.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Swiftソースから拡張を検出できませんでした（{repository.scannedFiles}ファイルを走査）。</p>
          ) : (
            <ul className="divide-y">
              {features.map((feature) => (
                <FeatureRow
                  key={feature.key}
                  feature={feature}
                  stored={repository.previews?.[feature.key] ?? null}
                  snapshots={repository.snapshots?.[feature.key] ?? null}
                  onEdit={() => onEdit(feature)}
                  onDelete={() => onDelete(feature)}
                  onGenerate={() => onGenerate(feature)}
                />
              ))}
            </ul>
          )}
          {(repository.snapshotSupported || repository.snapshotRun) && !repository.error && (
            <SnapshotControl supported={repository.snapshotSupported === true} run={repository.snapshotRun ?? null} onRequest={onRequestSnapshot} />
          )}
          {repository.truncated && <p className="border-t px-4 py-2 text-xs text-muted-foreground">候補が多いため一部のファイルだけを走査しました。</p>}
        </div>
      )}
    </article>
  );
}

const SNAPSHOT_RUN_LABELS: Record<IosWidgetSnapshotRun["status"], string> = {
  queued: "Macでの描画を待っています…",
  running: "Macで描画しています…（数分かかります）",
  succeeded: "Macで描画した画像を取り込みました",
  failed: "描画できませんでした",
};

/** アプリごとの「Macで実際の描画を取り込む」（#6025）。描画と保存はpoller側で、ここは依頼と状態の表示だけ */
function SnapshotControl({ supported, run, onRequest }: { supported: boolean; run: IosWidgetSnapshotRun | null; onRequest: () => Promise<void> }) {
  const [isRequesting, setIsRequesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = isRequesting || run?.status === "queued" || run?.status === "running";

  async function request() {
    setIsRequesting(true);
    setError(null);
    try {
      await onRequest();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "描画を依頼できませんでした");
    } finally {
      setIsRequesting(false);
    }
  }

  return (
    <div className="space-y-1 border-t px-4 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground">
          {run ? SNAPSHOT_RUN_LABELS[run.status] : "Macで実際に描画した画像を図に使えます"}
          {run?.status === "failed" && run.message ? `: ${run.message}` : ""}
        </p>
        {supported && (
          <Button variant="outline" size="sm" onClick={() => void request()} disabled={busy}>
            {busy ? <RefreshCw className="animate-spin" /> : <Camera />}
            {busy ? "描画中…" : "Macで実際の描画を取り込む"}
          </Button>
        )}
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  );
}

function FeatureRow({
  feature,
  stored,
  snapshots,
  onEdit,
  onDelete,
  onGenerate,
}: {
  feature: IosExtensionFeature;
  stored: StoredIosWidgetPreview | null;
  snapshots: StoredIosWidgetSnapshots | null;
  onEdit: () => void;
  onDelete: () => void;
  onGenerate: () => Promise<void>;
}) {
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labels = [...new Set(feature.placements.map((placement) => iosPlacementLabel(placement.kind, placement.path)))];
  const summary = stored?.preview.summary;

  async function generate() {
    setIsGenerating(true);
    setError(null);
    try {
      await onGenerate();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "中身の図を作れませんでした");
    } finally {
      setIsGenerating(false);
    }
  }

  return (
    <li className="space-y-2 px-4 py-3 text-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <p className="font-medium break-words">{feature.displayName ?? feature.name}</p>
          <p className="flex flex-wrap gap-1">{labels.map((label) => <Badge key={label} variant="outline">{label}</Badge>)}</p>
        </div>
        <div className="flex shrink-0 gap-1.5">
          <Button variant="outline" size="sm" onClick={onEdit}>編集を依頼</Button>
          <Button variant="outline" size="sm" className="border-destructive/50 text-destructive hover:text-destructive" onClick={onDelete}>削除を依頼</Button>
        </div>
      </div>
      {feature.description ? (
        <p className="text-[13px]">{feature.description}</p>
      ) : summary ? (
        <p className="text-[13px]">{summary}（AIの要約）</p>
      ) : null}
      <p className="truncate font-mono text-xs text-muted-foreground">{feature.path}</p>
      <IosExtensionLayoutPreview feature={feature} preview={stored?.preview ?? null} snapshots={snapshots} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] text-muted-foreground">
          {snapshots ? (
            <>
              {snapshots.stale ? "描画した後にソースが変わっています（古い描画）" : "Macで実際に描画した表示です（値は見本）"}
              {<span className="ml-3">{formatMonthDayTime(snapshots.capturedAt)}</span>}
              {<span className="ml-3 font-mono">{snapshots.commitSha.slice(0, 7)}</span>}
              {stored ? "。画像の無いサイズはAIによる推定" : ""}
            </>
          ) : !stored ? (
            "中身の図はまだありません"
          ) : stored.stale ? (
            "図を作った後にソースが変わっています"
          ) : (
            "中身の図はAIによる推定です（値は見本）"
          )}
        </p>
        <Button variant={stored?.stale ? "default" : "outline"} size="sm" onClick={() => void generate()} disabled={isGenerating}>
          <RefreshCw className={isGenerating ? "animate-spin" : "hidden"} />
          {isGenerating ? "作成中…" : stored ? "作り直す" : "中身の図を作る"}
        </Button>
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </li>
  );
}
