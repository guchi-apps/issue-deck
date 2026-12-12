/**
 * 未公開の作業PRごとの「本番公開の扱い」（#6252）。自動公開（`auto-start.ts`）が、件数を待たずに公開を
 * 始めてよいPR（`now`＝公開を進める）と、他とまとめて公開すればよいPR（`batch`）を分けるのに使う。
 *
 * 材料は上から順に見る。
 * 1. PR本文の印`<!-- issue-deck-publish:now -->`／`<!-- issue-deck-publish:batch -->`（実装エージェントが
 *    PR作成時に書く。人が本文を書き換えれば直せる）
 * 2. 対応Issueの種別ラベル。利用者が使える機能・使い勝手に関わるもの（と、早く出すべきセキュリティ修正）は`now`
 * 3. どちらも無ければ`batch`（従来の件数・待ち時間の条件で公開される）
 */

export type PublishIntent = "now" | "batch";
export type PublishIntentSource = "marker" | "label" | "default";

const INTENT_MARKER_PATTERN = /<!--\s*issue-deck-publish:(now|batch)\s*-->/;

/** 公開を進める種別ラベル（正は`.github/labels.json`） */
export const PUBLISH_NOW_LABELS: readonly string[] = [
  "50.feature",
  "51.improvement",
  "52.performance",
  "53.accessibility",
  "31.security",
];

export function parsePublishIntentMarker(body: string | null | undefined): PublishIntent | null {
  if (!body) return null;
  const matched = INTENT_MARKER_PATTERN.exec(body);
  return matched ? (matched[1] as PublishIntent) : null;
}

export function decidePublishIntent(input: {
  body: string | null | undefined;
  issueLabels: readonly string[];
}): { intent: PublishIntent; source: PublishIntentSource } {
  const marker = parsePublishIntentMarker(input.body);
  if (marker) return { intent: marker, source: "marker" };
  if (input.issueLabels.some((label) => PUBLISH_NOW_LABELS.includes(label))) return { intent: "now", source: "label" };
  return { intent: "batch", source: "default" };
}
