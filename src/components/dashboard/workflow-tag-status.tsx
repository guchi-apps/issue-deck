"use client";

import { useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  ExternalLink,
  FileCode2,
  GitPullRequestArrow,
  Loader2,
  RefreshCw,
  Tag,
  Wrench,
} from "lucide-react";

import { InfoHint } from "@/components/ui/info-hint";
import { FleetRepositoryRow } from "@/components/dashboard/fleet-repository-row";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { useWorkflowTags } from "@/hooks/use-workflow-tags";
import {
  propagationTargets,
  repairPropagationTargets,
  repairPropagationWorkflows,
  repairWorkflowLabel,
  sharedFilePropagationLabel,
  sharedFilePropagationTargets,
  sharedFilePropagationWork,
  shortWorkflowTag,
  workflowTagGroup,
  type WorkflowTagStatus as Status,
} from "@/lib/workflow-tags";

import { clientErrorMessage } from "@/lib/client-error-message";
/**
 * 各リポジトリが参照している共有ワークフローのタグを一覧し、更新を起こす（#985・#1173）。
 *
 * **なぜ画面に出すか。** 共有ワークフローは`uses:`のタグ固定で配っており、issue-deck側を
 * 直しても各リポジトリのcallerを上げるまで反映されない。**上げ忘れても何も起きないため
 * 気づけない。** 実際`workflows/v10`はcar-careだけに配られ、他9リポジトリは`v9`のまま
 * だった（#1147の修正が届いていない状態）。
 *
 * **一覧は状態でグループ分けする**（#1602）。14リポジトリが同じ文言（「`v18`」「`v19`へ未更新」）
 * を繰り返すだけの一覧は、何件が未更新なのかを数えないと分からなかった。状態は見出しへ、
 * タグは`v18 → v19`の1表現へ寄せ、最新のものは既定でたたむ。
 */

/** 参照しているタグ。同じタグに揃っていれば1つ、混在していれば全部を出す */
function summarizeTags(status: Status): string {
  return [...new Set(status.refs.map((ref) => shortWorkflowTag(ref.uses)))].join("、");
}

/** 件数のチップ。0件のものは出さない（並ぶだけで読み取る手間が増える） */
function CountChip({
  count,
  label,
  tone,
}: {
  count: number;
  label: string;
  tone: "warn" | "pending" | "ok";
}) {
  if (count === 0) return null;

  const toneClass =
    tone === "warn"
      ? "border-amber-500/40 text-amber-600 dark:text-amber-500"
      : tone === "pending"
        ? "border-border text-muted-foreground"
        : "border-border text-muted-foreground";

  return (
    <span
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] ${toneClass}`}
    >
      {label} {count}
    </span>
  );
}

/**
 * 一覧の1行。アイコン・リポジトリ名・タグ・（あれば）補足を`FleetRepositoryRow`へ載せる。
 *
 * **不一致の警告は結果と同じ段に置かない**（#1952）。以前は結果側を`ml-auto shrink-0`で
 * 右端に固定していたため、`uses と prompts-ref が不一致`が入るとスマホ幅で画面の外へ出て、
 * 先にリポジトリ名（`truncate`）が欠けていた。
 */
function RepositoryRow({
  status,
  latest,
  running,
}: {
  status: Status;
  latest: string | null;
  running: boolean;
}) {
  const group = workflowTagGroup(status);
  const to = latest ? shortWorkflowTag(latest) : null;

  return (
    <FleetRepositoryRow
      fullName={status.fullName}
      icon={
        group === "latest" ? (
          <Check className="size-3.5 text-muted-foreground" />
        ) : group === "pull-request" ? (
          <GitPullRequestArrow className="size-3.5 text-muted-foreground" />
        ) : running ? (
          <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
        ) : (
          <AlertTriangle
            className={`size-3.5 ${status.mismatched ? "text-destructive" : "text-amber-500"}`}
          />
        )
      }
      result={
        <span className="flex flex-wrap items-baseline gap-x-1.5 text-muted-foreground tabular-nums">
          <span>{summarizeTags(status)}</span>
          {group !== "latest" && to && (
            <>
              <span>→</span>
              <span className="font-medium text-amber-600 dark:text-amber-500">{to}</span>
            </>
          )}
          {status.updatePullRequest && (
            <a
              className="inline-flex items-center gap-0.5 underline underline-offset-2"
              href={status.updatePullRequest.url}
              target="_blank"
              rel="noreferrer"
            >
              PR #{status.updatePullRequest.number}
              <ExternalLink className="size-3" />
            </a>
          )}
        </span>
      }
      detail={status.mismatched ? "uses と prompts-ref が不一致" : null}
    />
  );
}

/** グループの見出し。右へ細い罫線を伸ばして区切りにする */
function GroupLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
      <span className="shrink-0">{children}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

/**
 * callerが不足している・壊れているリポジトリの1行（#1948・#1475・#2330）。
 *
 * 何が不足しているかまで出す。**リポジトリによって不足するものが違う**（リリースフローを
 * 持たないリポジトリには`claude-pr-repair.yml`を配らない）ため、件数だけでは何が配られるのか
 * 分からない。
 *
 * **壊れているものは「（壊れています）」を添えて区別する**（#2330）。不足は「まだ動いて
 * いない」だけだが、壊れているcallerは**pushのたびに失敗して通知を飛ばし続ける**ので、
 * 同じ一覧に混ぜたまま見分けが付かないと後回しにされる。
 */
function RepairRow({ status, running }: { status: Status; running: boolean }) {
  const labels = [
    ...status.missingRepairWorkflows.map(repairWorkflowLabel),
    ...status.brokenRepairWorkflows.map((file) => `${repairWorkflowLabel(file)}（壊れています）`),
  ];
  return (
    <FleetRepositoryRow
      fullName={status.fullName}
      icon={
        status.repairPullRequest ? (
          <GitPullRequestArrow className="size-3.5 text-muted-foreground" />
        ) : running ? (
          <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
        ) : status.brokenRepairWorkflows.length > 0 ? (
          <Wrench className="size-3.5 text-destructive" />
        ) : (
          <Wrench className="size-3.5 text-amber-500" />
        )
      }
      result={
        // 不足しているワークフロー名は3件つながると長い。折り返して全文を出す（#1952）
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 break-words text-muted-foreground">
          <span>{labels.join("、")}</span>
          {status.repairPullRequest && (
            <a
              className="inline-flex items-center gap-0.5 underline underline-offset-2"
              href={status.repairPullRequest.url}
              target="_blank"
              rel="noreferrer"
            >
              PR #{status.repairPullRequest.number}
              <ExternalLink className="size-3" />
            </a>
          )}
        </span>
      }
    />
  );
}

/**
 * 写し元が無く配れないリポジトリの1行（#6578）。導入Issueを作るボタンか、作成済みのIssueを出す。
 */
function InitialSetupRow({ status }: { status: Status }) {
  const [issue, setIssue] = useState(status.initialSetupIssue);
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = issue ?? status.initialSetupIssue;

  async function handleCreate() {
    setIsCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/workflow-tags/initial-setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repository: status.fullName }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.message ?? `起票に失敗しました (${res.status})`);
      setIssue({ number: result.number, url: result.url });
    } catch (err) {
      setError(clientErrorMessage(err));
    } finally {
      setIsCreating(false);
    }
  }

  return (
    <FleetRepositoryRow
      fullName={status.fullName}
      icon={<AlertTriangle className="size-3.5 text-amber-500" />}
      result={
        <span className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground">
          <span>初回設定が必要</span>
          {current ? (
            <a
              className="inline-flex items-center gap-0.5 underline underline-offset-2"
              href={current.url}
              target="_blank"
              rel="noreferrer"
            >
              導入Issue #{current.number}
              <ExternalLink className="size-3" />
            </a>
          ) : (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleCreate()}
              disabled={isCreating}
            >
              {isCreating && <Loader2 className="animate-spin" />}
              導入Issueを作る
            </Button>
          )}
        </span>
      }
      detail={error}
    />
  );
}

/**
 * 配布物（ワークフロー以外）が古いリポジトリの1行（#2240）。
 *
 * **独自の変更があるものは目印を出す。** 配布は中身をそのまま上書きするため、配布先の
 * コピーにしか無い記述は消える。実際`guchi-apps/subpc`のコピーには、そのリポジトリだけの
 * `NOTIFY_NOTE`が入っている。**対象からは外さない**——独自の変更があるリポジトリこそ修正が
 * 届いていないので、消える記述をPR本文へ書き出したうえで人が読む形にする。
 */
function SharedFileRow({ status, running }: { status: Status; running: boolean }) {
  const customized = status.customizedSharedFiles.length > 0;

  return (
    <FleetRepositoryRow
      fullName={status.fullName}
      icon={
        status.sharedFilePullRequest ? (
          <GitPullRequestArrow className="size-3.5 text-muted-foreground" />
        ) : running ? (
          <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
        ) : (
          <FileCode2 className={`size-3.5 ${customized ? "text-destructive" : "text-amber-500"}`} />
        )
      }
      result={
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 break-words text-muted-foreground">
          <span>{sharedFilePropagationWork(status).map(sharedFilePropagationLabel).join("、")}</span>
          {status.sharedFilePullRequest && (
            <a
              className="inline-flex items-center gap-0.5 underline underline-offset-2"
              href={status.sharedFilePullRequest.url}
              target="_blank"
              rel="noreferrer"
            >
              PR #{status.sharedFilePullRequest.number}
              <ExternalLink className="size-3" />
            </a>
          )}
        </span>
      }
      detail={customized ? "独自の変更あり（上書きで消える記述がある）" : null}
    />
  );
}

export type WorkflowTagsState = ReturnType<typeof useWorkflowTags>;

/** 取得も自分で行う版。設定の見出しバッジと詳細で取得を共有したい場合は`View`へ状態を渡す（#4016） */
export function WorkflowTagStatusSection({ open }: { open: boolean }) {
  return <WorkflowTagStatusView tags={useWorkflowTags(open)} />;
}

export function WorkflowTagStatusView({ tags }: { tags: WorkflowTagsState }) {
  const {
    overview,
    isLoading,
    error,
    isRunning,
    isRepairRunning,
    isSharedFileRunning,
    reload,
    markDispatched,
  } = tags;
  const [autoMerge, setAutoMerge] = useState(true);
  const [isDispatching, setIsDispatching] = useState(false);
  const [propagateMessage, setPropagateMessage] = useState<string | null>(null);
  const [propagateError, setPropagateError] = useState<string | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const [isRepairDispatching, setIsRepairDispatching] = useState(false);
  const [repairMessage, setRepairMessage] = useState<string | null>(null);
  const [repairError, setRepairError] = useState<string | null>(null);
  const [isSharedFileDispatching, setIsSharedFileDispatching] = useState(false);
  const [sharedFileMessage, setSharedFileMessage] = useState<string | null>(null);
  const [sharedFileError, setSharedFileError] = useState<string | null>(null);

  const repositories = overview?.repositories ?? [];
  const targets = propagationTargets(repositories);
  const pending = repositories.filter((status) => workflowTagGroup(status) === "pull-request");
  const upToDate = repositories.filter((status) => workflowTagGroup(status) === "latest");
  const latestLabel = overview?.latest ? shortWorkflowTag(overview.latest) : null;
  const run = overview?.propagation ?? null;
  // 配布元（`main`）が最新タグからどれだけ進んでいるか（#2476）。取れなければ出さない
  const sourceAhead = overview?.sourceAhead ?? null;
  // 配布物の中身が最新タグと同じと判定できた場合だけボタンを無効化する（#2941）。
  // 分からない場合（null）は無効化しない
  const blockedByNoDiff = sourceAhead?.hasContentDiff === false;
  /**
   * 「新しいタグを切って配る」を出してよいか（#2476）。
   *
   * **未更新の件数では出し分けない。** 全リポジトリが最新タグに揃っている＝配布が一巡した
   * 状態こそ、次のタグを切る場面である。条件にするのは、切ったタグを配る先があること
   * （リポジトリが1件以上）と、次の版数を決められること（最新タグが読めている）の2つだけ。
   */
  const canReleaseTag = repositories.length > 0 && overview?.latest != null;
  const repairRun = overview?.repairPropagation ?? null;
  // 不足しているリポジトリ。配布PRが既に出ているものは対象から外し、下に分けて出す（#1948）
  const repairTargets = repairPropagationTargets(repositories);
  const repairPending = repositories.filter(
    (status) => repairPropagationWorkflows(status).length > 0 && status.repairPullRequest !== null,
  );
  // 写し元が無く配れないリポジトリ（#6578）
  const setupRepositories = repositories.filter((status) => status.needsInitialSetup);
  const sharedFileRun = overview?.sharedFilePropagation ?? null;
  // 配布物が古いリポジトリ。更新PRが既に出ているものは対象から外し、下に分けて出す（#2240）
  const sharedFileTargets = sharedFilePropagationTargets(repositories);
  const sharedFilePending = repositories.filter(
    (status) => sharedFilePropagationWork(status).length > 0 && status.sharedFilePullRequest !== null,
  );

  /**
   * 配布を起動する（#1173）。`withNewTag`が真なら**次の版数を`main`に切ってから**配る（#1876）。
   *
   * タグを切る操作だけが手作業Issueとして残っていた（v20・v21・v22で毎回起票された）ため、
   * 同じボタンの並びから通せるようにしている。
   */
  async function handlePropagate(withNewTag = false) {
    setIsDispatching(true);
    setPropagateMessage(null);
    setPropagateError(null);
    try {
      const endpoint = withNewTag ? "/api/workflow-tags/release" : "/api/workflow-tags/propagate";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoMerge }),
      });
      const payload = await res.json().catch(() => ({}));
      // `/release`は`{ tag, propagation }`、`/propagate`は配布の結果をそのまま返す
      const result: {
        dispatched: boolean;
        tag: string | null;
        repositories: string[];
        message?: string;
      } = withNewTag
        ? ((payload as { propagation?: unknown }).propagation ?? {
            dispatched: false,
            tag: (payload as { tag?: { tag?: string | null } }).tag?.tag ?? null,
            repositories: [],
            message: (payload as { tag?: { message?: string } }).tag?.message,
          })
        : payload;

      if (!res.ok) throw new Error(result.message ?? `起動に失敗しました (${res.status})`);

      if (result.dispatched) {
        // runが見えるまでのあいだも実行中として扱わせる（この間に押せると二重起動になる）
        markDispatched();
        setPropagateMessage(
          autoMerge
            ? `${result.repositories.length}件のリポジトリへ ${result.tag} のPRを作成しています。CIが通り次第、自動でマージされます。`
            : `${result.repositories.length}件のリポジトリへ ${result.tag} のPRを作成しています。GitHub Actionsの完了後、各リポジトリでPRを確認してください。`,
        );
      } else {
        setPropagateMessage(result.message ?? "更新が必要なリポジトリはありません。");
        reload();
      }
    } catch (err) {
      setPropagateError(clientErrorMessage(err));
    } finally {
      setIsDispatching(false);
    }
  }

  /**
   * 不足している自動修復のcallerを配る（#1948）。
   *
   * **自動マージの選択は無い。** 配るのは新しいワークフローファイルそのもので、
   * `@workflows/vN`の置換（#1602で自動マージの例外にしたもの）とは別物のため、
   * 配布先のPRは人が確認してマージする。
   */
  async function handleRepairPropagate() {
    setIsRepairDispatching(true);
    setRepairMessage(null);
    setRepairError(null);
    try {
      const res = await fetch("/api/workflow-tags/propagate-repair", { method: "POST" });
      const result: {
        dispatched: boolean;
        targets: { repository: string; workflows: string[] }[];
        message?: string;
      } = await res.json().catch(() => ({ dispatched: false, targets: [] }));

      if (!res.ok) throw new Error(result.message ?? `起動に失敗しました (${res.status})`);

      if (result.dispatched) {
        // runが見えるまでのあいだも実行中として扱わせる（この間に押せると二重起動になる）
        markDispatched();
        setRepairMessage(
          `${result.targets.length}件のリポジトリへ不足しているワークフローを追加するPRを作成しています。GitHub Actionsの完了後、各リポジトリでPRを確認してマージしてください。`,
        );
      } else {
        setRepairMessage(result.message ?? "不足しているリポジトリはありません。");
        reload();
      }
    } catch (err) {
      setRepairError(clientErrorMessage(err));
    } finally {
      setIsRepairDispatching(false);
    }
  }

  /**
   * 配布物（ワークフロー以外）を最新版へ更新する（#2240）。
   *
   * **自動マージの選択は無い。** 中身をそのまま上書きするため配布先の独自の変更を消しうる
   * （実際`subpc`のコピーには`NOTIFY_NOTE`がある）。配布先のPRは人が確認してマージする。
   */
  async function handleSharedFilePropagate() {
    setIsSharedFileDispatching(true);
    setSharedFileMessage(null);
    setSharedFileError(null);
    try {
      const res = await fetch("/api/workflow-tags/propagate-shared", { method: "POST" });
      const result: {
        dispatched: boolean;
        targets: { repository: string; files: string[] }[];
        message?: string;
      } = await res.json().catch(() => ({ dispatched: false, targets: [] }));

      if (!res.ok) throw new Error(result.message ?? `起動に失敗しました (${res.status})`);

      if (result.dispatched) {
        // runが見えるまでのあいだも実行中として扱わせる（この間に押せると二重起動になる）
        markDispatched();
        setSharedFileMessage(
          `${result.targets.length}件のリポジトリへ共有スクリプトを更新するPRを作成しています。GitHub Actionsの完了後、各リポジトリでPRを確認してマージしてください。`,
        );
      } else {
        setSharedFileMessage(result.message ?? "更新が必要なリポジトリはありません。");
        reload();
      }
    } catch (err) {
      setSharedFileError(clientErrorMessage(err));
    } finally {
      setIsSharedFileDispatching(false);
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-start justify-between gap-2">
        <span className="text-sm font-medium">共有ワークフローのバージョン</span>
        <div className="flex shrink-0 items-center gap-1.5">
          {latestLabel && (
            <span className="whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] tabular-nums">
              最新 {latestLabel}
            </span>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={reload}
            disabled={isLoading}
            aria-label="再取得"
          >
            <RefreshCw className={isLoading ? "animate-spin" : undefined} />
          </Button>
        </div>
      </div>

      {error && <p className="text-sm text-destructive">{error}</p>}
      {propagateError && <p className="text-sm text-destructive">{propagateError}</p>}

      {!error && isLoading && !overview && (
        <div className="flex flex-col gap-1.5" role="status" aria-label="読み込み中">
          <div className="flex gap-1.5">
            <Skeleton className="h-5 w-16" />
            <Skeleton className="h-5 w-20" />
            <Skeleton className="h-5 w-14" />
          </div>
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-9 w-full" />
          ))}
        </div>
      )}

      {overview && !overview.latest && (
        <p className="text-xs text-muted-foreground">
          issue-deck側の最新タグを取得できませんでした。
        </p>
      )}

      {overview && repositories.length === 0 && (
        <p className="text-xs text-muted-foreground">
          共有ワークフローを参照しているリポジトリはありません。
        </p>
      )}

      {repositories.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <CountChip count={targets.length} label="未更新" tone="warn" />
            <CountChip count={pending.length} label="更新PR待ち" tone="pending" />
            <CountChip count={upToDate.length} label="最新" tone="ok" />
          </div>

          {targets.length > 0 && (
            <>
              <GroupLabel>更新が必要（{targets.length}）</GroupLabel>
              <ul className="flex flex-col">
                {targets.map((status) => (
                  <RepositoryRow
                    key={status.fullName}
                    status={status}
                    latest={overview?.latest ?? null}
                    running={isRunning}
                  />
                ))}
              </ul>
            </>
          )}

          {pending.length > 0 && (
            <>
              <GroupLabel>更新PRの確認待ち（{pending.length}）</GroupLabel>
              <ul className="flex flex-col">
                {pending.map((status) => (
                  <RepositoryRow
                    key={status.fullName}
                    status={status}
                    latest={overview?.latest ?? null}
                    running={false}
                  />
                ))}
              </ul>
            </>
          )}

          {upToDate.length > 0 && (
            <Collapsible open={showLatest} onOpenChange={setShowLatest}>
              <GroupLabel>
                <CollapsibleTrigger className="inline-flex items-center gap-0.5 hover:underline">
                  <ChevronRight
                    className={`size-3 transition-transform ${showLatest ? "rotate-90" : ""}`}
                  />
                  最新（{upToDate.length}）
                </CollapsibleTrigger>
              </GroupLabel>
              <CollapsibleContent>
                <ul className="flex flex-col">
                  {upToDate.map((status) => (
                    <RepositoryRow
                      key={status.fullName}
                      status={status}
                      latest={overview?.latest ?? null}
                      running={false}
                    />
                  ))}
                </ul>
              </CollapsibleContent>
            </Collapsible>
          )}
        </>
      )}

      {targets.length > 0 && (
        <Button
          variant="default"
          size="sm"
          className="mt-1 w-full"
          onClick={() => void handlePropagate(false)}
          disabled={isDispatching || isRunning}
        >
          {isDispatching || isRunning ? (
            <Loader2 className="animate-spin" />
          ) : (
            <GitPullRequestArrow />
          )}
          {isRunning
            ? "更新を実行中..."
            : `${targets.length}件を ${latestLabel ?? "最新"} へ更新する`}
        </Button>
      )}

      {/* **配るタグを切るのも同じ並びに置く**（#1876）。切る操作だけが手作業Issueとして
          残っていた。`main`に対して切るので、developの内容は配られない。

          **こちらは未更新が0件でも出す**（#2476）。既存タグを配るボタンは配る先が無ければ
          押す意味が無いが、タグを切るのは逆で、**全リポジトリが揃った＝配布が一巡した状態
          こそ次のタグを切る場面**である。同じ条件に入れていたため、その状態でだけ導線が
          消え、#1876で画面へ統合した手作業が元の行き止まりに戻っていた */}
      {canReleaseTag && (
        <>
          <Button
            variant="outline"
            size="sm"
            className={targets.length > 0 ? "w-full" : "mt-1 w-full"}
            onClick={() => void handlePropagate(true)}
            disabled={isDispatching || isRunning || blockedByNoDiff}
          >
            {isDispatching || isRunning ? <Loader2 className="animate-spin" /> : <Tag />}
            新しいタグを切って配る
          </Button>

          {/* 押す前の判断材料（#2476）。**判定はタグで固定される配布物（reusable-*.yml・
              .github/prompts・summarize-claude-usage.sh・fleet-status.sh）の内容が同じ
              かどうかで行う**（#2941、詳細は src/lib/github/workflow-tags.ts の
              fetchSourceAhead）。コミット数（aheadBy）は無関係な変更でも増えるため判定には
              使わず、補助情報としてのみ添える。hasContentDiffがfalse（同じ内容）と判定
              できたときだけボタンを無効化し、分からない場合（null）はこれまでどおり押せる */}
          {sourceAhead && (
            <>
              <p className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
                {sourceAhead.hasContentDiff === false ? (
                  <span>
                    main は {shortWorkflowTag(sourceAhead.tag)}{" "}
                    と同じ内容です。配布できる差分が無いため、タグを切れません。
                  </span>
                ) : sourceAhead.hasContentDiff === true || sourceAhead.aheadBy > 0 ? (
                  <>
                    <span className="tabular-nums">
                      {sourceAhead.hasContentDiff === true && (
                        <strong className="font-medium text-foreground">配布が必要です。 </strong>
                      )}
                      main は {shortWorkflowTag(sourceAhead.tag)} より {sourceAhead.aheadBy}{" "}
                      コミット進んでいます
                    </span>
                    <a
                      className="inline-flex items-center gap-0.5 underline underline-offset-2"
                      href={sourceAhead.compareUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      差分を見る
                      <ExternalLink className="size-3" />
                    </a>
                  </>
                ) : (
                  <span>
                    main は {shortWorkflowTag(sourceAhead.tag)}{" "}
                    と同じ内容です。切っても配る中身は変わりません。
                  </span>
                )}
              </p>

              {/* 判定根拠（#3344）。「配布が必要です」の真偽値だけでは、なぜ必要と判定
                  されたのかを確認できなかった。実際に内容が変わったファイル名を出すことで、
                  「特定のPRが入った場合にのみ必要」という前提をその場で検証できるようにする */}
              {sourceAhead.hasContentDiff === true && sourceAhead.changedFiles.length > 0 && (
                <>
                  <p className="text-[11px] text-muted-foreground">
                    次のファイルが {shortWorkflowTag(sourceAhead.tag)}{" "}
                    から変わっています。
                  </p>
                  <ul className="flex flex-col gap-1.5 text-[11px] text-muted-foreground">
                    {sourceAhead.changedFiles.map((file) => {
                      const reason = sourceAhead.changeReasons?.find((item) => item.file === file);
                      return (
                        <li key={file} className="pl-3">
                          <code className="break-all">{file}</code>
                          {reason && (
                            <ul className="mt-0.5 flex flex-col gap-0.5 pl-3">
                              {reason.commits.map((commit, index) => (
                                <li key={`${commit.number ?? "none"}-${index}`}>
                                  なぜ: {commit.title}
                                </li>
                              ))}
                            </ul>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </>
          )}
        </>
      )}

      {(targets.length > 0 || canReleaseTag) && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox
            checked={autoMerge}
            onCheckedChange={(checked) => setAutoMerge(checked === true)}
            disabled={isDispatching || isRunning}
          />
          作成したPRを自動でマージする
        </label>
      )}

      {isRunning && run && (
        <p className="text-xs text-muted-foreground">
          各リポジトリへPRを作成しています。{" "}
          <a
            className="inline-flex items-center gap-0.5 underline underline-offset-2"
            href={run.htmlUrl}
            target="_blank"
            rel="noreferrer"
          >
            実行を見る
            <ExternalLink className="size-3" />
          </a>
        </p>
      )}

      {propagateMessage && <p className="text-xs text-muted-foreground">{propagateMessage}</p>}

      {(repairTargets.length > 0 || repairPending.length > 0) && (
        <div className="mt-2 flex flex-col gap-1.5 border-t pt-2">
          <span className="text-sm font-medium">不足・破損しているワークフロー</span>

          {repairError && <p className="text-sm text-destructive">{repairError}</p>}

          {repairTargets.length > 0 && (
            <>
              <GroupLabel>未配布・要作り直し（{repairTargets.length}）</GroupLabel>
              <ul className="flex flex-col">
                {repairTargets.map((status) => (
                  <RepairRow key={status.fullName} status={status} running={isRepairRunning} />
                ))}
              </ul>
            </>
          )}

          {repairPending.length > 0 && (
            <>
              <GroupLabel>配布PRの確認待ち（{repairPending.length}）</GroupLabel>
              <ul className="flex flex-col">
                {repairPending.map((status) => (
                  <RepairRow key={status.fullName} status={status} running={false} />
                ))}
              </ul>
            </>
          )}

          {repairTargets.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              className="mt-1 w-full"
              onClick={() => void handleRepairPropagate()}
              disabled={isRepairDispatching || isRunning}
            >
              {isRepairDispatching || isRepairRunning ? <Loader2 className="animate-spin" /> : <Wrench />}
              {isRepairRunning
                ? "配布を実行中..."
                : `${repairTargets.length}件へ不足・破損しているワークフローを配る`}
            </Button>
          )}

          {isRepairRunning && repairRun && (
            <p className="text-xs text-muted-foreground">
              各リポジトリへPRを作成しています。{" "}
              <a
                className="inline-flex items-center gap-0.5 underline underline-offset-2"
                href={repairRun.htmlUrl}
                target="_blank"
                rel="noreferrer"
              >
                実行を見る
                <ExternalLink className="size-3" />
              </a>
            </p>
          )}

          {repairMessage && <p className="text-xs text-muted-foreground">{repairMessage}</p>}

          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            配布のしかた
            <InfoHint label="ワークフロー配布のしかた">
            画面の「コンフリクトを自動解消」「CI失敗を自動修正」は各リポジトリのワークフローを
            起動します。<strong>置かれていないリポジトリでは押しても起動しません。</strong>
            配布は各リポジトリへPRを作る形で行い、
            <strong>自動マージはしません</strong>（内容を確認してマージしてください）。
            </InfoHint>
          </div>
        </div>
      )}

      {setupRepositories.length > 0 && (
        <div className="mt-2 flex flex-col gap-1.5 border-t pt-2">
          <span className="text-sm font-medium">初回設定が必要（{setupRepositories.length}）</span>
          <p className="text-xs text-muted-foreground">
            写し元になるワークフローが無いため、画面からは配れません。リポジトリごとの判断が要るので、
            導入Issueを作って実装します。
          </p>
          <ul className="flex flex-col">
            {setupRepositories.map((status) => (
              <InitialSetupRow key={status.fullName} status={status} />
            ))}
          </ul>
        </div>
      )}

      {(sharedFileTargets.length > 0 || sharedFilePending.length > 0) && (
        <div className="mt-2 flex flex-col gap-1.5 border-t pt-2">
          <span className="text-sm font-medium">共有スクリプト</span>

          {sharedFileError && <p className="text-sm text-destructive">{sharedFileError}</p>}

          {sharedFileTargets.length > 0 && (
            <>
              <GroupLabel>未更新（{sharedFileTargets.length}）</GroupLabel>
              <ul className="flex flex-col">
                {sharedFileTargets.map((status) => (
                  <SharedFileRow
                    key={status.fullName}
                    status={status}
                    running={isSharedFileRunning}
                  />
                ))}
              </ul>
            </>
          )}

          {sharedFilePending.length > 0 && (
            <>
              <GroupLabel>更新PRの確認待ち（{sharedFilePending.length}）</GroupLabel>
              <ul className="flex flex-col">
                {sharedFilePending.map((status) => (
                  <SharedFileRow key={status.fullName} status={status} running={false} />
                ))}
              </ul>
            </>
          )}

          {sharedFileTargets.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              className="mt-1 w-full"
              onClick={() => void handleSharedFilePropagate()}
              disabled={isSharedFileDispatching || isRunning}
            >
              {isSharedFileDispatching || isSharedFileRunning ? (
                <Loader2 className="animate-spin" />
              ) : (
                <FileCode2 />
              )}
              {isSharedFileRunning
                ? "更新を実行中..."
                : `${sharedFileTargets.length}件の共有スクリプトを更新する`}
            </Button>
          )}

          {isSharedFileRunning && sharedFileRun && (
            <p className="text-xs text-muted-foreground">
              各リポジトリへPRを作成しています。{" "}
              <a
                className="inline-flex items-center gap-0.5 underline underline-offset-2"
                href={sharedFileRun.htmlUrl}
                target="_blank"
                rel="noreferrer"
              >
                実行を見る
                <ExternalLink className="size-3" />
              </a>
            </p>
          )}

          {sharedFileMessage && <p className="text-xs text-muted-foreground">{sharedFileMessage}</p>}

          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            配布のしかた（上書き注意）
            <InfoHint label="スクリプト配布のしかた">
            <code>.github/scripts/</code>へコピーして使っているスクリプトです。
            <strong>コピー運用のため、issue-deck側を直しても自動では行き渡りません。</strong>
            更新は各リポジトリへPRを作る形で行い、<strong>自動マージはしません</strong>
            （中身をそのまま上書きするため、
            <strong>配布先のコピーにしか無い記述は消えます</strong>
            。消える記述はPR本文に書き出されます）。
            </InfoHint>
          </div>
        </div>
      )}

      <Collapsible>
        <CollapsibleTrigger className="mt-1 border-t pt-1.5 text-left text-xs text-muted-foreground hover:underline">
          この操作について
        </CollapsibleTrigger>
        <CollapsibleContent>
          <p className="mt-1 text-xs text-muted-foreground">
            各リポジトリの<code>.github/workflows/</code>が参照しているタグです。issue-deck側の改善は、
            参照タグを上げるまで反映されません。<strong>uses と prompts-ref が食い違うと、新しい
            ワークフローで古いプロンプトが使われます。</strong>
            更新は各リポジトリへPRを作る形で行います。<strong>自動マージを外すと、PRの作成までで
            止まります</strong>（その場合は各リポジトリでPRを確認してマージしてください）。
          </p>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
