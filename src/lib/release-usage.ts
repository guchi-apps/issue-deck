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
 * **番号は作業フォルダ名に入っている**（Claude Codeの転記パスは作業フォルダを含む）ので、DBの列を
 * 足さずに読み出す。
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

/**
 * 自動修正の行へ、公開PRの番号とリポジトリ名を補う。全体レビューの行はPR番号だけを補う。
 * **集計より前に呼ぶ**（リポジトリ別の内訳にも入れるため）。
 */
export function attributeReleaseEntry(
  entry: SessionUsageEntry,
  transcript: string,
  records: readonly ReleaseRecord[],
): SessionUsageEntry {
  if (entry.kind !== "release-review" && entry.kind !== "release-fix") return entry;
  const parsed = parseReleaseTranscript(transcript);
  if (!parsed) return entry;
  if (parsed.kind === "review") {
    return entry.prNumber === null ? { ...entry, prNumber: parsed.prNumber } : entry;
  }
  const record = records.find(
    (candidate) =>
      candidate.sequence === parsed.sequence &&
      slug(shortName(candidate.repositoryFullName)) === parsed.repositorySlug,
  );
  if (!record) return entry;
  return { ...entry, repository: shortName(record.repositoryFullName), prNumber: record.pullRequestNumber };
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
    const repository = shortName(record.repositoryFullName);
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
