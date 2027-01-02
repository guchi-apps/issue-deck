import { NextResponse, type NextRequest } from "next/server";

import { readAgentId } from "@/lib/agents/registry";
import { requireUserId } from "@/lib/auth-user";
import { fetchClaudeUsage, peekClaudeUsageWindows, type ClaudeUsageWindow } from "@/lib/claude/usage";
import { db } from "@/lib/db";
import { getCodexUsage } from "@/lib/dispatch/codex-usage";
import { getGeminiUsage } from "@/lib/dispatch/gemini-usage";
import {
  describeSessionStep,
  isSessionStepFresh,
  resolveIssueImplementationAgent,
  summarizeIssueSession,
} from "@/lib/dispatch/issue-session";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { listDispatchSessions } from "@/lib/dispatch/sessions";
import {
  applyIncludedIssueCosts,
  attributeReleaseEntry,
  mergeReleaseRows,
  parseReleaseTranscript,
  type ReleaseIdentity,
  type ReleaseRecord,
} from "@/lib/release-usage";
import { loadRepositoryNameResolver } from "@/lib/repository-alias";
import { getInstallationToken } from "@/lib/github/app-auth";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";
import {
  buildIssueQuotaPercents,
  buildCurrentSessionUsage,
  buildQuotaEstimate,
  buildSessionUsageSummary,
  sessionUsageIssueKey,
  sessionUsagePeriodStartMs,
  summarizeProductionReleases,
  type CurrentSessionInput,
  type CurrentSessionUsage,
  type QuotaEstimate,
  type SessionUsageEntry,
  type UsageIssue,
} from "@/lib/session-usage-view";
import { loadUsageRepositoryScope, type UsageRepositoryScope } from "@/lib/usage-repository-scope";

/**
 * 「AI使用量」画面（#2504）が読む集計。
 *
 * **materialはサブPCのpollerが押し込んだ`SessionUsage`の行だけ**で、ここから転記を読みには
 * 行かない（本番のissue-deckは転記を持たない）。
 *
 * **プラン枠のメーターは`?plan=1`で別に返す**（#3304）。取得が遅く、期間の集計をそれに
 * 待たせないため。画面が`/api/claude/usage`を別に叩くと取得が2本走るので、こちらを使う。
 * 取得は`lib/claude/usage.ts`が5分キャッシュしているので、設定画面と同時に開いても
 * プラン枠を余分に消費しない。
 */

/** 画面に出す期間の選択肢（日）。今日を含む */
const ALLOWED_DAYS = [1, 7, 30] as const;
const DEFAULT_DAYS = 7;

function parseDays(value: string | null): number {
  const parsed = Number(value);
  return (ALLOWED_DAYS as readonly number[]).includes(parsed) ? parsed : DEFAULT_DAYS;
}

/** `toEntry`が読む列。期間の集計と実行中のセッション（#3084）の両方で同じ形に揃える */
const SESSION_USAGE_SELECT = {
  sessionId: true,
  agent: true,
  source: true,
  host: true,
  kind: true,
  repository: true,
  repositoryFullName: true,
  issueNumber: true,
  prNumber: true,
  responses: true,
  inputTokens: true,
  cacheCreate5mTokens: true,
  cacheCreate1hTokens: true,
  cacheReadTokens: true,
  outputTokens: true,
  costUsd: true,
  inputCostUsd: true,
  outputCostUsd: true,
  apiCreditCostUsd: true,
  planCostUsd: true,
  implementationCostUsd: true,
  models: true,
  startedAt: true,
  endedAt: true,
  workflowName: true,
  transcript: true,
  releaseRepository: true,
  releaseSequence: true,
  researchCostUsd: true,
  codingCostUsd: true,
  verifyCostUsd: true,
  wrapupCostUsd: true,
  runUrl: true,
  reportedAt: true,
} as const;

/** モデルの配列は報告時にJSONで入れている。壊れていても行ごと落とさず空扱いにする */
function parseModels(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/** DBの行（BigInt）を、そのままJSONにできる形へ落とす */
function toEntry(row: {
  agent: string;
  source: string;
  sessionId: string;
  host: string;
  kind: string;
  repository: string | null;
  issueNumber: number | null;
  prNumber: number | null;
  responses: number;
  inputTokens: bigint;
  cacheCreate5mTokens: bigint;
  cacheCreate1hTokens: bigint;
  cacheReadTokens: bigint;
  outputTokens: bigint;
  costUsd: number;
  inputCostUsd: number | null;
  outputCostUsd: number | null;
  apiCreditCostUsd: number | null;
  planCostUsd: number | null;
  implementationCostUsd: number | null;
  researchCostUsd: number | null;
  codingCostUsd: number | null;
  verifyCostUsd: number | null;
  wrapupCostUsd: number | null;
  models: string;
  startedAt: Date;
  endedAt: Date;
  workflowName: string | null;
  runUrl: string | null;
}): SessionUsageEntry {
  const inputTokens = Number(row.inputTokens);
  const cacheCreateTokens = Number(row.cacheCreate5mTokens) + Number(row.cacheCreate1hTokens);
  const cacheReadTokens = Number(row.cacheReadTokens);

  const models = parseModels(row.models);

  const hasPhaseCosts =
    row.researchCostUsd !== null && row.codingCostUsd !== null && row.wrapupCostUsd !== null;

  return {
    agent: readAgentId(row.agent),
    source: row.source === "github-actions" ? "github-actions" : "local",
    sessionId: row.sessionId,
    host: row.host,
    kind: row.kind,
    repository: row.repository,
    issueNumber: row.issueNumber,
    prNumber: row.prNumber,
    responses: row.responses,
    inputTokens,
    cacheCreateTokens,
    cacheReadTokens,
    outputTokens: Number(row.outputTokens),
    contextTokens: inputTokens + cacheCreateTokens + cacheReadTokens,
    costUsd: row.costUsd,
    // 内訳は集計側が単価から割ったものをそのまま渡す（#2626）。片方だけの行は内訳なしとして扱う。
    inputCostUsd: row.inputCostUsd !== null && row.outputCostUsd !== null ? row.inputCostUsd : null,
    outputCostUsd: row.inputCostUsd !== null && row.outputCostUsd !== null ? row.outputCostUsd : null,
    apiCreditCostUsd: row.apiCreditCostUsd,
    // 計画/実装の内訳（#2646）。片方だけの行は区分なしとして扱う。
    planCostUsd:
      row.planCostUsd !== null && row.implementationCostUsd !== null ? row.planCostUsd : null,
    implementationCostUsd:
      row.planCostUsd !== null && row.implementationCostUsd !== null
        ? row.implementationCostUsd
        : null,
    // 実装の中の4区分（#2779）。**3つ揃っている行だけ**を内訳ありとして渡す。
    researchCostUsd: hasPhaseCosts ? row.researchCostUsd : null,
    codingCostUsd: hasPhaseCosts ? row.codingCostUsd : null,
    wrapupCostUsd: hasPhaseCosts ? row.wrapupCostUsd : null,
    // 検証（#3064）。この列より前の行はnullで、画面は0として扱う（実装・仕上げに含まれたまま）。
    verifyCostUsd: hasPhaseCosts ? row.verifyCostUsd : null,
    models,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt.toISOString(),
    workflowName: row.workflowName,
    runUrl: row.runUrl,
  };
}

/**
 * 「Issue・PR別」一覧のタイトル解決（#2686）。**この関数だけがDBの`Issue`テーブル・GitHub APIを
 * 読む**——`buildSessionUsageSummary`はDBを読まない純粋関数のままにするため、集計後にここで
 * `issue.title`を詰め直す。
 *
 * issueNumberを持つ行はDBの`Issue`テーブル（Issue一覧画面向けに既に同期済み）から引くだけで、
 * 追加のAPI消費が無い。**issueNumberを持たないPR単体の行（developへのPRレビュー等）だけ**
 * GitHub APIへ都度問い合わせる——期間の集計は自動更新を持たず手動更新のみ（`use-session-usage.ts`）
 * なので、都度取得でもレート制限への影響は小さい。20秒おきに取り直す実行中のセッション（#3135）は
 * 必ずissueNumberを持つため、この経路でGitHub APIを呼ばない。
 *
 * **題名を引くのは、短い名前からownerまで一意に決まり、利用者がアクセスできるリポジトリだけ**
 * （`usage-repository-scope.ts`）。取得できなかった行は`title`をnullのままにし、画面は番号のみの
 * 表示にフォールバックする。
 */
async function resolveIssueTitles(
  issues: Pick<UsageIssue, "repository" | "issueNumber" | "prNumber" | "title">[],
  scope: UsageRepositoryScope,
): Promise<void> {
  const { repositoryByName } = scope;
  const repositoryIds = [
    ...new Set(
      issues.flatMap((issue) => {
        const repository = issue.repository ? repositoryByName.get(issue.repository) : undefined;
        return repository ? [repository.id] : [];
      }),
    ),
  ];
  if (repositoryIds.length === 0) return;

  // issueNumberを持つ行はDBの同期済みIssueテーブルから引く（追加のAPI消費なし）。
  const issueNumbers = issues.flatMap((issue) => (issue.issueNumber !== null ? [issue.issueNumber] : []));
  const dbIssues =
    repositoryIds.length > 0 && issueNumbers.length > 0
      ? await db.issue.findMany({
          where: { repositoryId: { in: repositoryIds }, number: { in: issueNumbers } },
          select: { repositoryId: true, number: true, title: true },
        })
      : [];
  const titleByRepoIdAndNumber = new Map(
    dbIssues.map((row) => [`${row.repositoryId}#${row.number}`, row.title]),
  );

  for (const issue of issues) {
    if (issue.issueNumber === null || !issue.repository) continue;
    const repository = repositoryByName.get(issue.repository);
    if (!repository) continue;
    issue.title = titleByRepoIdAndNumber.get(`${repository.id}#${issue.issueNumber}`) ?? null;
  }

  // issueNumberを持たないPR単体の行だけ、GitHub APIへ都度問い合わせる。
  // 同一installationのリポジトリ間でトークン取得を使い回す（`conflict-sweep-run.ts`と同じ）。
  const tokenPromises = new Map<number, Promise<string>>();
  function tokenFor(installationId: number): Promise<string> {
    let token = tokenPromises.get(installationId);
    if (!token) {
      token = getInstallationToken(installationId);
      tokenPromises.set(installationId, token);
    }
    return token;
  }

  const prIssues = issues.filter(
    // 公開PRの行は版の題名を付けてあるので問い合わせない（#6334）
    (issue) =>
      issue.issueNumber === null && issue.prNumber !== null && issue.repository && issue.title === null,
  );
  await Promise.all(
    prIssues.map(async (issue) => {
      const repository = repositoryByName.get(issue.repository as string);
      if (!repository) return;
      try {
        const token = await tokenFor(repository.installation.installationId);
        const pullRequest = await fetchPullRequest(
          repository.ownerLogin,
          repository.name,
          issue.prNumber as number,
          token,
        );
        issue.title = pullRequest.title;
      } catch (error) {
        // タイトルが無くても使用量本体（金額・トークン）の表示は止めない（#2686）。
        console.error(
          `[session-usage] PRタイトルの取得に失敗: ${issue.repository}#${issue.prNumber}`,
          error,
        );
      }
    }),
  );
}

/** 状態のピルの色分け。文言は実行状況パネルと同じ`summarizeIssueSession`から作る */
function toCurrentSessionInput(session: DispatchSessionView, now: Date): CurrentSessionInput {
  const summary = summarizeIssueSession(session);
  const step = describeSessionStep(session, now);
  const statusTone =
    summary.tone === "waiting"
      ? "waiting"
      : session.activity === "RESPONDED" && !isSessionStepFresh(session)
        ? "idle"
        : "running";
  return {
    host: session.host,
    tmuxSessionName: session.tmuxSessionName,
    repositoryFullName: session.repositoryFullName,
    issueNumber: session.issueNumber,
    firstSeenAt: session.firstSeenAt,
    agent: resolveIssueImplementationAgent(session),
    statusLabel: step
      ? `${summary.shortLabel}　${step.label}${step.since ? ` ${step.since}` : ""}`
      : summary.shortLabel,
    statusTone,
    models: session.models,
  };
}

/**
 * 「実行中のセッション」欄（#3084）。**いまサブPCで生きているセッション（実行状況パネルと同じ
 * `DispatchSession`のALIVE）ごとに、始まってからの使用量を返す。**
 *
 * 期間（`days`）には連動しない。セッションが期間の開始より前に立っていることがあるため、
 * 期間の集計とは別に、生きているセッションに当たる行だけをもう1度引く。
 *
 * **失敗しても画面の残りは出す**（空配列を返す）。本体は期間の集計で、ここは添え物。
 */
async function listCurrentSessionUsage(
  now: Date,
  quota: QuotaEstimate | null,
  scope: UsageRepositoryScope,
): Promise<CurrentSessionUsage[]> {
  try {
    const alive = (await listDispatchSessions(now)).filter(
      (session) => session.state === "ALIVE" && scope.accessible.has(session.repositoryFullName),
    );
    if (alive.length === 0) return [];

    const earliest = alive.reduce(
      (oldest, session) => (session.firstSeenAt < oldest ? session.firstSeenAt : oldest),
      alive[0].firstSeenAt,
    );
    const rows = await db.sessionUsage.findMany({
      where: {
        source: "local",
        kind: "implementation",
        endedAt: { gte: new Date(earliest) },
        OR: alive.map((session) => ({
          host: session.host,
          // ownerまで一致する行だけを引く。同名の別リポジトリのぶんを混ぜない
          repositoryFullName: session.repositoryFullName,
          issueNumber: session.issueNumber,
        })),
      },
      select: SESSION_USAGE_SELECT,
    });

    const current = buildCurrentSessionUsage({
      sessions: alive.map((session) => toCurrentSessionInput(session, now)),
      // ownerを特定できない行は、同名の別リポジトリのぶんを混ぜないため使わない
      entries: rows.map(toEntry).filter((entry) => {
        const fullName = scope.identify(entry);
        return fullName !== null && scope.accessible.has(fullName);
      }),
      quota,
    });
    await resolveIssueTitles(current, scope);
    return current;
  } catch (error) {
    console.error("[session-usage] 実行中のセッションの集計に失敗", error);
    return [];
  }
}

/**
 * 5時間枠の実測換算（#2988）。`entries`はウィンドウの開始以降のClaudeの行を含んでいること。
 * 期間の集計と実行中のセッションだけの取得（#3135）の両方が使う。
 */
function quotaEstimateOf(
  fiveHourWindow: ClaudeUsageWindow | null,
  entries: Pick<SessionUsageEntry, "agent" | "costUsd" | "apiCreditCostUsd" | "endedAt" | "models">[],
): QuotaEstimate | null {
  return fiveHourWindow
    ? buildQuotaEstimate({
        entries,
        usedPercent: fiveHourWindow.usedPercent,
        resetsAt: fiveHourWindow.resetsAt,
        windowDurationMs: fiveHourWindow.durationMs,
      })
    : null;
}

/**
 * 5時間枠の実測換算を作る（#2988）。ウィンドウ開始以降のClaudeの行だけを1本引く。
 * 「実行中のセッションだけ」（#3135）と「プラン枠だけ」（#3304）が使う。期間の集計は、
 * 期間ぶんの行を引くついでに`quotaEstimateOf`へ渡すので、こちらは通らない。
 */
async function estimateQuota(fiveHourWindow: ClaudeUsageWindow | null): Promise<QuotaEstimate | null> {
  if (fiveHourWindow?.resetsAt == null) return null;
  const windowStartMs = fiveHourWindow.resetsAt * 1000 - fiveHourWindow.durationMs;
  const windowRows = await db.sessionUsage.findMany({
    where: { agent: "claude", endedAt: { gte: new Date(windowStartMs) } },
    select: { agent: true, costUsd: true, apiCreditCostUsd: true, endedAt: true, models: true },
  });
  return quotaEstimateOf(
    fiveHourWindow,
    windowRows.map((row) => ({
      agent: readAgentId(row.agent),
      costUsd: row.costUsd,
      apiCreditCostUsd: row.apiCreditCostUsd,
      endedAt: row.endedAt.toISOString(),
      models: parseModels(row.models),
    })),
  );
}

/**
 * 実行中のセッションだけを返す（`?current=1`。#3135）。画面は「AI使用量」を開いている間、
 * これを20秒おきに呼んで「実行中のセッション」欄だけを新しくする。
 *
 * **プラン枠は取得しない。** 取得は最小の推論リクエストで、送信そのものが枠を消費・開始する
 * （`lib/claude/usage.ts`）。5時間枠の換算には、画面を開いたときの取得が残したキャッシュを
 * 読むだけにする（無ければ換算なし＝割合を出さない）。期間の集計・Issue別の一覧も作らない。
 */
async function getCurrentOnly(userId: string): Promise<NextResponse> {
  const now = new Date();
  const fiveHourWindow = peekClaudeUsageWindows()?.find((w) => w.key === "5h") ?? null;
  const quotaEstimate = await estimateQuota(fiveHourWindow);
  const scope = await loadUsageRepositoryScope(userId);
  const currentSessions = await listCurrentSessionUsage(now, quotaEstimate, scope);
  return NextResponse.json({ currentSessions }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * プラン枠のメーターと5時間枠の実測換算だけを返す（`?plan=1`。#3304）。
 *
 * **画面の残りをこれに待たせないために分けてある。** プラン枠の取得は、Claudeの最小の推論
 * リクエスト（最大10秒）とCodexのops-dashboardへの問い合わせ（最大5秒）で、期間の集計や実行中の
 * セッション（どちらもDBだけ）より桁違いに遅い。かつては同じ応答に載っていたため、画面を開いて
 * から何も出ない時間がこの取得の長さだけ続いていた。画面は集計を先に出し、こちらは届き次第
 * プラン枠の欄へ差し替える。
 *
 * **取得の消費とキャッシュ（5分）は変わらない。** 呼ぶのは画面を開いたときと更新ボタンのときだけで、
 * ここで温まったキャッシュを、集計（`?days=`）の5時間枠換算が`peekClaudeUsageWindows`で読む。
 */
async function getPlanOnly(): Promise<NextResponse> {
  // **取得に失敗しても画面は出す。** 非公開のヘッダに依存しているので、取れない日があっても
  // 「メーターが出ないだけ」で済ませる（設定画面と同じ扱い）。
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const [claudePlanUsage, codexPlanUsage, geminiPlanUsage] = await Promise.all([
    token ? fetchClaudeUsage(token).catch(() => null) : Promise.resolve(null),
    getCodexUsage().catch(() => null),
    getGeminiUsage().catch(() => null),
  ]);
  const fiveHourWindow = claudePlanUsage?.windows.find((w) => w.key === "5h") ?? null;
  const quotaEstimate = await estimateQuota(fiveHourWindow);

  return NextResponse.json(
    {
      planUsage: { claude: claudePlanUsage, codex: codexPlanUsage, gemini: geminiPlanUsage },
      planNotConfigured: { claude: !token, codex: !codexPlanUsage, gemini: !geminiPlanUsage },
      quotaEstimate,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * 公開PRの行に使う公開の記録（#6334）。新しい順。失敗しても集計は返す。
 * **利用者がアクセスできるリポジトリの公開だけを返す。**
 */
async function loadReleaseRecords(scope: UsageRepositoryScope): Promise<ReleaseRecord[]> {
  try {
    return await db.publication.findMany({
      where: { repositoryFullName: { in: [...scope.accessible] } },
      orderBy: { createdAt: "desc" },
      take: 500,
      select: {
        repositoryFullName: true,
        sequence: true,
        pullRequestNumber: true,
        version: true,
        branch: true,
        status: true,
        contents: true,
        createdAt: true,
        finishedAt: true,
      },
    });
  } catch (error) {
    console.error("[session-usage] release records failed", error);
    return [];
  }
}

/**
 * 自動修正の帰属先を特定するための公開の列。**閲覧範囲で絞らない**——旧い行は、見えない
 * リポジトリも含めて候補が1つのときだけ結び付ける。見せるかどうかは呼び出し側が`canView`で決める。
 */
async function loadReleaseIdentities(
  rows: { kind: string; transcript: string; releaseSequence: number | null }[],
): Promise<ReleaseIdentity[]> {
  const sequences = new Set<number>();
  for (const row of rows) {
    if (row.kind !== "release-fix") continue;
    const parsed = parseReleaseTranscript(row.transcript ?? "");
    const sequence = row.releaseSequence ?? (parsed?.kind === "fix" ? parsed.sequence : null);
    if (sequence !== null) sequences.add(sequence);
  }
  if (sequences.size === 0) return [];
  try {
    return await db.publication.findMany({
      where: { sequence: { in: [...sequences] } },
      select: { repositoryFullName: true, sequence: true, pullRequestNumber: true },
    });
  } catch (error) {
    console.error("[session-usage] release identities failed", error);
    return [];
  }
}

/**
 * 公開PRの行へ、含まれるIssueの実装の使用量と題名を詰める（#6334）。
 * **期間で切らない**——実装は公開より前で、期間の外にあることが多い。
 */
async function fillReleaseIssues(
  rows: UsageIssue[],
  resolveRepositoryName: ((name: string) => string) | null,
  scope: UsageRepositoryScope,
): Promise<void> {
  const releaseRows = rows.filter((row) => row.release);
  const numbers = [
    ...new Set(releaseRows.flatMap((row) => row.release?.includedIssues.map((i) => i.issueNumber) ?? [])),
  ];
  if (numbers.length === 0) return;

  const sums = await db.sessionUsage.groupBy({
    // Actionsの行はownerが実行URLにしか無いので、URLごとに分けて受け取る
    by: ["repository", "repositoryFullName", "issueNumber", "runUrl"],
    where: { issueNumber: { in: numbers }, kind: { notIn: ["release-review", "release-fix"] } },
    _sum: { costUsd: true },
  });
  const costs = new Map<string, number>();
  for (const sum of sums) {
    if (!sum.repository || scope.isOthers(sum.repositoryFullName)) continue;
    const name = resolveRepositoryName ? resolveRepositoryName(sum.repository) : sum.repository;
    // ownerまで特定できる記録だけを足す。キーは公開行と同じ名前（同名の登録があればowner付き）
    const fullName = scope.identify({ repository: name, runUrl: sum.runUrl });
    if (!fullName || !scope.accessible.has(fullName)) continue;
    const key = `${scope.label(fullName)}#${sum.issueNumber}`;
    costs.set(key, (costs.get(key) ?? 0) + (sum._sum.costUsd ?? 0));
  }
  applyIncludedIssueCosts(releaseRows, costs);

  const targets = releaseRows.flatMap((row) =>
    (row.release?.includedIssues ?? []).map((included) => ({
      repository: row.repository,
      issueNumber: included.issueNumber,
      prNumber: null,
      title: null as string | null,
      included,
    })),
  );
  await resolveIssueTitles(targets, scope);
  for (const target of targets) target.included.title = target.title;
}

/** 期間内の本番公開（#6073）。記録の取得に失敗しても集計は返す */
async function loadProductionReleases(since: string, until: string) {
  try {
    const [rows, oldest] = await Promise.all([
      db.productionRelease.findMany({
        where: { publishedAt: { gte: new Date(since), lte: new Date(until) } },
        select: { repositoryFullName: true, publishedAt: true },
      }),
      db.productionRelease.aggregate({ _min: { recordedAt: true } }),
    ]);
    return summarizeProductionReleases(
      rows.map((row) => ({ repositoryFullName: row.repositoryFullName, publishedAt: row.publishedAt.toISOString() })),
      since,
      until,
      oldest._min.recordedAt?.toISOString() ?? null,
    );
  } catch (error) {
    console.error("[session-usage] production release summary failed", error);
    return null;
  }
}

export async function GET(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  if (request.nextUrl.searchParams.get("current") === "1") {
    return getCurrentOnly(userId);
  }
  if (request.nextUrl.searchParams.get("plan") === "1") {
    return getPlanOnly();
  }

  const days = parseDays(request.nextUrl.searchParams.get("days"));
  const nowMs = Date.now();
  const periodStartMs = sessionUsagePeriodStartMs(nowMs, days);

  // **プラン枠の取得は待たない**（#3304。取得は`?plan=1`へ分けた）。5時間枠の換算には、その取得が
  // 残したキャッシュを読むだけにする（`?current=1`と同じ）。キャッシュが冷えていれば換算なしで返し、
  // 画面はプラン枠が届いたあとで集計を取り直して埋める（`use-session-usage.ts`）。
  // 5時間枠のウィンドウ開始（`resetsAt - durationMs`）が期間の開始（`periodStartMs`）より前へ
  // はみ出すことがあり（「1日」は日本時間0:00始まりなので、深夜〜早朝に開くとウィンドウの前半が
  // 前日にかかる）、そのぶんも取得範囲へ含める必要がある（#2988）。
  const fiveHourWindow = peekClaudeUsageWindows()?.find((w) => w.key === "5h") ?? null;
  const quotaWindowStartMs =
    fiveHourWindow?.resetsAt !== null && fiveHourWindow?.resetsAt !== undefined
      ? fiveHourWindow.resetsAt * 1000 - fiveHourWindow.durationMs
      : null;
  const fetchStartMs =
    quotaWindowStartMs !== null ? Math.min(periodStartMs, quotaWindowStartMs) : periodStartMs;

  const rows = await db.sessionUsage.findMany({
    where: { endedAt: { gte: new Date(fetchStartMs) } },
    orderBy: { endedAt: "desc" },
    select: SESSION_USAGE_SELECT,
  });

  // 改名前の行を現在の名前へ寄せる（#3613）。失敗しても集計は旧名のまま出す。
  const resolveRepositoryName = await loadRepositoryNameResolver().catch(() => null);
  const scope = await loadUsageRepositoryScope(userId, resolveRepositoryName);
  const releaseRecords = await loadReleaseRecords(scope);
  const releaseIdentities = await loadReleaseIdentities(rows);
  const resolved = (entry: SessionUsageEntry) =>
    resolveRepositoryName && entry.repository
      ? { ...entry, repository: resolveRepositoryName(entry.repository) }
      : entry;
  const attributed = rows.map((row) => {
    const raw = toEntry(row);
    const entry = attributeReleaseEntry(raw, row, releaseIdentities, scope.label);
    return { raw: resolved(raw), entry: entry && resolved(entry) };
  });
  // 換算レート用。帰属先を特定できない行も、プラン枠を消費した分には含める
  const allEntries = attributed.map(({ raw, entry }) => entry ?? raw);
  // 集計・一覧に出すのは、利用者がアクセスできるリポジトリの行だけ。特定できない自動修正は外す
  const entries = attributed.flatMap(({ entry }, index) =>
    entry && !scope.isOthers(rows[index].repositoryFullName) && scope.canView(entry) ? [entry] : [],
  );
  // **「いちばん新しい報告」は期間内の行だけで見る。** `rows`は5時間枠のウィンドウぶん
  // 期間の外まで広げて取得しているため、そのまま最大値を取ると期間の意味とずれる。
  const reportedAt = rows.reduce<Date | null>((latest, row) => {
    if (row.endedAt.getTime() < periodStartMs) return latest;
    return latest === null || row.reportedAt > latest ? row.reportedAt : latest;
  }, null);

  const summary = buildSessionUsageSummary({
    entries,
    nowMs,
    days,
    reportedAt: reportedAt?.toISOString() ?? null,
  });

  summary.byIssue = mergeReleaseRows(summary.byIssue, releaseRecords, periodStartMs, scope.label);
  await resolveIssueTitles(summary.byIssue, scope);
  await fillReleaseIssues(summary.byIssue, resolveRepositoryName, scope);

  // 5時間枠の実測換算（#2988）。`entries`は取得範囲を広げてあるぶん、期間の外（だがウィンドウ内）
  // の行も含む——`buildQuotaEstimate`・`buildIssueQuotaPercents`はどちらもそれを前提にしている。
  // 換算レートはプラン枠全体の消費から出すので、絞り込む前の行を使う
  const quotaEstimate = quotaEstimateOf(fiveHourWindow, allEntries);
  const quotaPercentByIssueKey = buildIssueQuotaPercents(entries, quotaEstimate);
  for (const issue of summary.byIssue) {
    issue.quotaPercent = quotaPercentByIssueKey.get(sessionUsageIssueKey(issue)) ?? null;
  }

  const currentSessions = await listCurrentSessionUsage(new Date(nowMs), quotaEstimate, scope);
  const productionReleases = await loadProductionReleases(summary.since, summary.until);

  return NextResponse.json(
    {
      ...summary,
      quotaEstimate,
      currentSessions,
      productionReleases,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
