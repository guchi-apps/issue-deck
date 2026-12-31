/**
 * 計画の「## 要約」を、項目ごとに指示を書ける要点へ分ける（#6677）。
 * 書式が崩れていて分けられない計画は`null`を返し、画面は全文を出す。
 */

export type PlanOutlineSection = "purpose" | "add" | "change" | "remove" | "concern";

export type PlanOutlineItem = {
  id: string;
  section: PlanOutlineSection;
  text: string;
};

export const PLAN_OUTLINE_LABEL: Record<PlanOutlineSection, string> = {
  purpose: "目的",
  add: "追加",
  change: "変更",
  remove: "削除",
  concern: "懸念",
};

/** 見出し語 → 要点の区分。`null`は区切りにはなるが要点には出さない */
const LABELS: Record<string, PlanOutlineSection | null> = {
  概要: "purpose",
  目的: "purpose",
  追加: "add",
  変更: "change",
  削除: "remove",
  懸念点: "concern",
  懸念: "concern",
  影響範囲: null,
  他の案: null,
  タイトル: null,
};

const LABEL_LINE =
  /^\s*(?:#{3,4}\s*)?(?:\d+[.)]\s*)?(?:[-*]\s+)?(?:\*\*)?(概要|目的|追加|変更|削除|懸念点|懸念|影響範囲|他の案|タイトル)(?:\*\*)?\s*(?:(?:[:：—–]|-\s)\s*(.*))?$/;

export function parsePlanOutline(plan: string): PlanOutlineItem[] | null {
  const lines = plan.split("\n");
  const start = lines.findIndex((line) => /^##\s*要約\s*$/.test(line.trim()));
  if (start < 0) return null;

  const items: PlanOutlineItem[] = [];
  const seen = new Set<PlanOutlineSection>();
  let section: PlanOutlineSection | null = null;
  const push = (text: string) => {
    const cleaned = text.replace(/\*\*/g, "").trim();
    if (!section || !cleaned || /^(なし|無し)[。.]?$/.test(cleaned)) return;
    items.push({ id: `${section}-${items.length}`, section, text: cleaned });
  };

  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const label = line.match(LABEL_LINE);
    if (label) {
      section = LABELS[label[1]];
      if (section) seen.add(section);
      push(label[2] ?? "");
      continue;
    }
    // 見出し語でない番号付き・太字の行は、節の区切りとして扱う（「今回追加する…機能」など）
    if (/^\s*(?:\d+[.)]\s*)?\*\*.+\*\*\s*(?:[—–:：].*)?$/.test(line)) {
      section = null;
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    if (bullet) push(bullet[1]);
    else if (section && line.trim() && items.at(-1)?.section !== section) push(line);
  }

  const hasChanges = seen.has("add") || seen.has("change") || seen.has("remove");
  return seen.has("purpose") && hasChanges && items.length > 0 ? items : null;
}

/**
 * 前回の計画から追加・変更された項目のid（#6732）。同じ区分・同じ文面が前回の要点に無いものを返す。
 * 前回の計画が要点に分けられない書式なら、前回の本文に同じ文面があるかで判定する。
 */
export function findChangedPlanOutlineItems(
  previousPlan: string | null | undefined,
  items: readonly PlanOutlineItem[],
): Set<string> {
  if (!previousPlan?.trim()) return new Set();
  const normalize = (text: string) => text.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  const keyOf = (item: PlanOutlineItem) => `${item.section}:${normalize(item.text)}`;
  const previousItems = parsePlanOutline(previousPlan);

  if (!previousItems) {
    const previousText = normalize(previousPlan);
    return new Set(
      items.filter((item) => !previousText.includes(normalize(item.text))).map((item) => item.id),
    );
  }

  const known = new Map<string, number>();
  for (const item of previousItems) known.set(keyOf(item), (known.get(keyOf(item)) ?? 0) + 1);
  const changed = new Set<string>();
  for (const item of items) {
    const remaining = known.get(keyOf(item)) ?? 0;
    if (remaining > 0) known.set(keyOf(item), remaining - 1);
    else changed.add(item.id);
  }
  return changed;
}

/** 項目に書いた指示を、修正の本文へまとめる。指示が無ければ空文字 */
export function buildPlanOutlineInstructions(
  items: readonly PlanOutlineItem[],
  notes: Readonly<Record<string, string>>,
): string {
  const lines = items.flatMap((item) => {
    const note = notes[item.id]?.trim();
    return note ? [`- 【${PLAN_OUTLINE_LABEL[item.section]}】${item.text}\n  指示: ${note}`] : [];
  });
  return lines.length > 0 ? `計画の項目ごとの指示:\n${lines.join("\n")}` : "";
}
