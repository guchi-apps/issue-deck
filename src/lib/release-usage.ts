import {
  createUsageIssue,
  type SessionUsageEntry,
  type UsageIssue,
  type UsageReleaseIssue,
} from "@/lib/session-usage-view";

/**
 * 公開（本番リリース）の作業の使用量を、公開PRの行へ結び付ける（#6334）。
 *
 * 全体レビュー・自動修正のセッションは対象Issueを持たないため、そのままでは「Issue・PR別」に出ない。
 * 自動修正は`owner/repo`と公開の番号を行に保存し（`releaseRepository`・`releaseSequence`）、両方が
 * 一致する公開にだけ結び付ける。保存の無い旧い行と全体レビューは、作業フォルダ名から番号を読む
 * （Claude Codeの転記パスは作業フォルダを含む）。
 *
 * - 全体レビュー: `<作業場>/issue-deck-release-review/<repo>-<PR番号>-<SHA>`
 * - 自動修正: `<作業場>/issue-deck-release-fix/<repo>-release-<公開の番号>.XXXXXX/repo`
 *
 * 転記パスでは英数字以外が`-`に置き換わる。Codexの転記パスには作業フォルダが入らないため、
 * 全体レビューのPR番号はサブPCが`pr`として報告する（`SessionUsage.prNumber`）。
 */

const REVIEW_TRANSCRIPT = /-issue-deck-release-review-([A-Za-z0-9-]+?)-([1-9]\d*)-[0-9a-f]{7,40}\//;
const FIX_TRANSCRIPT = /-issue-deck-release-fix-([A-Za-z0-9-]+?)-release-([1-9]\d*)-[A-Za-z0-9]{6}-repo\//;

export type ReleaseTranscript =
  | { kind: "review"; repositorySlug: string; prNumber: number }
  | { kind: "fix"; repositorySlug: string; sequence: number };

export function parseReleaseTranscript(transcript: string): ReleaseTranscript | null {
  const review = REVIEW_TRANSCRIPT.exec(transcript);
  if (review) return { kind: "review", repositorySlug: review[1], prNumber: Number(review[2]) };
  const fix = FIX_TRANSCRIPT.exec(transcript);
  if (fix) return { kind: "fix", repositorySlug: fix[1], sequence: Number(fix[2]) };
  return null;
}

/** `Publication`の行のうち、使用量の表示に使う列 */
export type ReleaseRecord = {
  repositoryFullName: string;
  sequence: number;
  pullRequestNumber: number | null;
  version: string | null;
  branch: string;
  status: string;
  contents: unknown;
  createdAt: Date;
  finishedAt: Date | null;
};

function shortName(repositoryFullName: string): string {
  return repositoryFullName.split("/").at(-1) ?? repositoryFullName;
}

function slug(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, "-");
}

/** `SessionUsage`の行のうち、公開への結び付けに使う列 */
export type ReleaseSource = {
  transcript: string;
  releaseRepository?: string | null;
  releaseSequence?: number | null;
};

/** 帰属先の特定に使う公開の列。**利用者の閲覧範囲で絞らずに渡す**（旧い行の一意性を判定するため） */
export type ReleaseIdentity = Pick<ReleaseRecord, "repositoryFullName" | "sequence" | "pullRequestNumber">;

/** 自動修正の行が対象にした公開。一意に特定できなければnull */
function findFixedPublication(
  source: ReleaseSource,
  identities: readonly ReleaseIdentity[],
): ReleaseIdentity | null {
  if (source.releaseRepository && source.releaseSequence) {
    return (
      identities.find(
        (candidate) =>
          candidate.repositoryFullName === source.releaseRepository &&
          candidate.sequence === source.releaseSequence,
      ) ?? null
    );
  }
  const parsed = parseReleaseTranscript(source.transcript);
  if (parsed?.kind !== "fix") return null;
  const candidates = identities.filter(
    (candidate) =>
      candidate.sequence === parsed.sequence &&
      slug(shortName(candidate.repositoryFullName)) === parsed.repositorySlug,
  );
  return new Set(candidates.map((candidate) => candidate.repositoryFullName)).size === 1 ? candidates[0] : null;
}

/**
 * 自動修正の行へ、公開PRの番号とリポジトリ名を補う。全体レビューの行はPR番号だけを補う。
 * **帰属先を特定できない自動修正の行はnull**（呼び出し側が集計から外す）。
 * **集計より前に呼ぶ**（リポジトリ別の内訳にも入れるため）。
 *
 * `label`は`owner/repo`を行に載せる名前へ変える。同じ短い名前が複数ある場合にownerを残すためのもの。
 */
export function attributeReleaseEntry(
  entry: SessionUsageEntry,
  source: ReleaseSource,
  identities: readonly ReleaseIdentity[],
  label: (repositoryFullName: string) => string = shortName,
): SessionUsageEntry | null {
  if (entry.kind === "release-review") {
    const parsed = parseReleaseTranscript(source.transcript);
    return parsed?.kind === "review" && entry.prNumber === null ? { ...entry, prNumber: parsed.prNumber } : entry;
  }
  if (entry.kind !== "release-fix") return entry;
  const publication = findFixedPublication(source, identities);
  if (!publication) return null;
  return {
    ...entry,
    repository: label(publication.repositoryFullName),
    prNumber: publication.pullRequestNumber,
  };
}

function includedIssueNumbers(contents: unknown): number[] {
  const issues = (contents as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(issues)) return [];
  return [...new Set(issues.filter((n): n is number => Number.isSafeInteger(n) && (n as number) > 0))];
}

export function releaseTitle(record: Pick<ReleaseRecord, "version" | "branch">): string {
  return record.version ? `v${record.version} の公開（${record.branch}）` : `公開（${record.branch}）`;
}

/**
 * 「Issue・PR別」の行のうち公開PRのものへ公開の情報を付け、作業の記録が無い公開の行も足す。
 *
 * **足す行は期間内に公開した（または公開中の）ものだけ。** 中止した公開は、作業の記録があるときだけ
 * 行になる。含まれるIssueの金額はここでは決めず、`applyIncludedIssueCosts`が詰める。
 */
export function mergeReleaseRows(
  issues: UsageIssue[],
  records: readonly ReleaseRecord[],
  periodStartMs: number,
  label: (repositoryFullName: string) => string = shortName,
): UsageIssue[] {
  const rows = [...issues];
  const rowByKey = new Map(
    rows
      .filter((row) => row.issueNumber === null && row.prNumber !== null)
      .map((row) => [`${row.repository}#${row.prNumber}`, row]),
  );
  const seen = new Set<string>();
  // 同じPRを複数の公開が指す場合は、呼び出し側の並び（新しい順）の先頭を使う
  for (const record of records) {
    if (record.pullRequestNumber === null) continue;
    const repository = label(record.repositoryFullName);
    const key = `${repository}#${record.pullRequestNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let row = rowByKey.get(key);
    if (!row) {
      const at = record.finishedAt ?? record.createdAt;
      if (record.status === "cancelled" || at.getTime() < periodStartMs) continue;
      row = createUsageIssue({
        repository,
        issueNumber: null,
        prNumber: record.pullRequestNumber,
        latestStartedAt: record.createdAt.toISOString(),
      });
      rows.push(row);
    }
    row.title = releaseTitle(record);
    row.release = {
      sequence: record.sequence,
      includedIssues: includedIssueNumbers(record.contents).map((issueNumber) => ({
        issueNumber,
        title: null,
        costUsd: null,
      })),
      includedCostUsd: 0,
    };
  }
  return rows.sort((a, b) => b.latestStartedAt.localeCompare(a.latestStartedAt));
}

/**
 * 含まれるIssueの金額を詰める。`costs`のキーは`<repo>#<Issue番号>`。
 * **記録が無いIssueは`null`のまま**にする（$0を「使っていない」と読ませない）。
 */
export function applyIncludedIssueCosts(rows: UsageIssue[], costs: ReadonlyMap<string, number>): void {
  for (const row of rows) {
    if (!row.release) continue;
    const included: UsageReleaseIssue[] = row.release.includedIssues.map((issue) => ({
      ...issue,
      costUsd: costs.get(`${row.repository}#${issue.issueNumber}`) ?? null,
    }));
    included.sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || a.issueNumber - b.issueNumber);
    row.release.includedIssues = included;
    row.release.includedCostUsd = included.reduce((sum, issue) => sum + (issue.costUsd ?? 0), 0);
  }
}
