import { normalizeFindingTitle } from "@/lib/release-fix-series";

/**
 * 「修正Issueを作成」の一覧で、言い換えの指摘をまとめる（#5864）。**表示と既定の選択だけに使う。**
 * 指摘の同一性（判断・結果の引き継ぎ）は従来どおり`reviewFindingKey`で、ここの似ている判定では変えない
 */

/** 同じファイルの指摘は題が半分ほど重なれば言い換えとみなし、別ファイルはほぼ同じ題だけをまとめる */
const SAME_FILE_THRESHOLD = 0.5;
const OTHER_FILE_THRESHOLD = 0.75;

function bigrams(title: string): Set<string> {
  const text = normalizeFindingTitle(title);
  return new Set(Array.from({ length: Math.max(text.length - 1, 0) }, (_, i) => text.slice(i, i + 2)));
}

function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

type Finding = { id?: string | null; title: string; file?: string | null };

/** 似ている指摘の添字のまとまり。各まとまりの先頭が最初に現れた指摘 */
export function groupSimilarFindings(findings: readonly Finding[]): number[][] {
  const grams = findings.map((f) => bigrams(f.title));
  const groups: number[][] = [];
  findings.forEach((finding, index) => {
    // 先頭とだけ比べる（連鎖で別の指摘までつながらないように）
    const group = groups.find(([head]) => {
      const sameFile = Boolean(finding.file) && finding.file === findings[head].file;
      return dice(grams[index], grams[head]) >= (sameFile ? SAME_FILE_THRESHOLD : OTHER_FILE_THRESHOLD);
    });
    if (group) group.push(index);
    else groups.push([index]);
  });
  return groups;
}

export type FixSelection = {
  /** 表示するまとまり。先頭が代表 */
  groups: number[][];
  /** 既定で選ぶ添字 */
  selected: number[];
  /** 「今回直す」と判断した指摘だけを既定で選んだか */
  onlyFixNow: boolean;
};

/**
 * 既定の選択：「今回直す」と判断した指摘があればそれだけ、無ければ修正しない判断を除く全部。
 * どちらも言い換えのまとまりからは代表の1件だけを選ぶ
 */
export function planFixSelection(input: {
  findings: readonly Finding[];
  isExcluded: (index: number) => boolean;
  fixNowIds?: readonly string[];
  /** この添字以降は改善提案。選べない提案は一覧に出さない */
  suggestionsFrom?: number;
}): FixSelection {
  const { findings, isExcluded, suggestionsFrom } = input;
  const hidden = (i: number) => suggestionsFrom !== undefined && i >= suggestionsFrom && isExcluded(i);
  const isFixNow = (i: number) => Boolean(findings[i].id && input.fixNowIds?.includes(findings[i].id as string));
  const onlyFixNow = findings.some((_, i) => !isExcluded(i) && isFixNow(i));
  const selectable = (i: number) => !isExcluded(i) && (!onlyFixNow || isFixNow(i));
  const groups = groupSimilarFindings(findings)
    .map((group) => {
      const visible = group.filter((i) => !hidden(i));
      const head = visible.find(selectable);
      return head === undefined ? visible : [head, ...visible.filter((i) => i !== head)];
    })
    .filter((group) => group.length > 0);
  return { groups, selected: groups.flatMap(([head]) => (selectable(head) ? [head] : [])).sort((a, b) => a - b), onlyFixNow };
}
