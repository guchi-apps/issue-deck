/**
 * 確認待ちの順送り（#6677）の対象と順序。純関数だけを置く。
 *
 * 項目は「Issue／PR／公開」の3種で、URLの`checkflow`には項目のキー（`issue:<id>`など）か、
 * 先頭から始める`1`を入れる。IssueのIDに依存しないので、Issueの無いPRや公開でも直接開ける。
 */

export const CHECK_FLOW_PARAM = "checkflow";
/** 対象を指定せず、先頭から始める */
export const CHECK_FLOW_START = "1";

export type CheckFlowKind = "issue" | "pr" | "publish";

export type CheckFlowKey = `${CheckFlowKind}:${string}`;

export function checkFlowKey(kind: CheckFlowKind, id: string): CheckFlowKey {
  return `${kind}:${id}`;
}

export function parseCheckFlowKey(value: string): { kind: CheckFlowKind; id: string } | null {
  const match = value.match(/^(issue|pr|publish):(.+)$/);
  return match ? { kind: match[1] as CheckFlowKind, id: match[2] } : null;
}

/** 通知などの遷移先URLへ`checkflow`を足す（相対パス前提） */
export function withCheckFlow(path: string, key: CheckFlowKey): string {
  return `${path}${path.includes("?") ? "&" : "?"}${CHECK_FLOW_PARAM}=${encodeURIComponent(key)}`;
}

/** 順送りの並び。公開（本番が止まる）→マージ待ちPR→Issue（確認待ちビューと同じ順） */
export function buildCheckFlowKeys({
  publicationRepositories,
  pullRequestIds,
  issueIds,
}: {
  publicationRepositories: readonly string[];
  pullRequestIds: readonly string[];
  issueIds: readonly string[];
}): CheckFlowKey[] {
  return [
    ...publicationRepositories.map((repo) => checkFlowKey("publish", repo)),
    ...pullRequestIds.map((id) => checkFlowKey("pr", id)),
    ...issueIds.map((id) => checkFlowKey("issue", id)),
  ];
}

/**
 * 開いている間の並びを更新する。**片付いた項目は残し**（「3 / 7」の分母が縮まないように）、
 * 新しく増えた項目は末尾へ足す。
 */
export function mergeCheckFlowOrder(
  previous: readonly CheckFlowKey[],
  live: readonly CheckFlowKey[],
): CheckFlowKey[] {
  const known = new Set(previous);
  const added = live.filter((key) => !known.has(key));
  return added.length === 0 ? (previous as CheckFlowKey[]) : [...previous, ...added];
}

/** 次に開く項目。いまの位置より後ろから、まだ確認待ちのものを探し、無ければ先頭へ回る */
export function nextCheckFlowKey(
  order: readonly CheckFlowKey[],
  current: CheckFlowKey,
  live: readonly CheckFlowKey[],
): CheckFlowKey | null {
  const pending = new Set(live);
  const start = order.indexOf(current);
  for (let step = 1; step <= order.length; step += 1) {
    const key = order[(start + step) % order.length];
    if (key !== current && pending.has(key)) return key;
  }
  return null;
}

/** 「あとで」。いまの項目を末尾へ回す（画面を開いている間だけで、保存しない） */
export function postponeCheckFlowKey(
  order: readonly CheckFlowKey[],
  current: CheckFlowKey,
): CheckFlowKey[] {
  return [...order.filter((key) => key !== current), current];
}
