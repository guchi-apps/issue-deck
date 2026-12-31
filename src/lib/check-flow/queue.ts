/**
 * 確認待ちの1件を処理するモーダル（#6677・#6789）の対象。純関数だけを置く。
 *
 * 項目は「Issue／PR／公開」の3種で、URLの`checkflow`には項目のキー（`issue:<id>`など）を入れる。
 * IssueのIDに依存しないので、Issueの無いPRや公開でも直接開ける。
 */

export const CHECK_FLOW_PARAM = "checkflow";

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
