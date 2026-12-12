/**
 * 公開リポジトリへ載せたくない語の照合（#6212）。**純関数だけ**を置く（DB・外部APIは`check.ts`）。
 *
 * 照合は「書き手が登録した語」と本文の完全一致を、表記ゆれを畳んだうえで行う。
 * 畳むもの: NFKC（全角英数・半角カナ）、大文字小文字、カタカナ→ひらがな、空白と区切り記号。
 * 英数字だけの語は前後が英数字でないこと（単語の境界）も条件にする——「ACME」が
 * 「acmes」や変数名の一部に当たって誤検知が積み上がると、一覧が読まれなくなるため。
 */

export const PRIVACY_TERM_CATEGORIES = [
  { key: "employer", label: "勤務先" },
  { key: "product", label: "扱う商品・サービス" },
  { key: "client", label: "取引先・顧客" },
  { key: "place", label: "勤務地・地名" },
  { key: "person", label: "人名" },
  { key: "other", label: "その他" },
] as const;

export type PrivacyTermCategory = (typeof PRIVACY_TERM_CATEGORIES)[number]["key"];

export function isPrivacyTermCategory(value: unknown): value is PrivacyTermCategory {
  return typeof value === "string" && PRIVACY_TERM_CATEGORIES.some((category) => category.key === value);
}

export function privacyTermCategoryLabel(key: string): string {
  return PRIVACY_TERM_CATEGORIES.find((category) => category.key === key)?.label ?? key;
}

/** 照合に使う語（復号済み）。値はサーバーの外へ出さない */
export type PrivacyTermValue = {
  id: string;
  value: string;
  category: string;
};

/** 該当した語。**語そのものは持たない**（画面・DBへは語のIDと本文の抜粋だけを渡す） */
export type PrivacyTermMatch = {
  termId: string;
  category: string;
  /** 本文から切り出した前後の文。書き手自身の文章なので、本人の画面に出すのは差し支えない */
  excerpt: string;
  count: number;
};

/** 照合で読み飛ばす文字（空白・区切り記号）。語の側も同じく読み飛ばす */
const SKIP_CHARS = /[\s　・･\-‐‑–—_.,、。/／|｜()（）「」『』"'`]/u;

const EXCERPT_RADIUS = 20;

type Normalized = {
  text: string;
  /** 正規化後の1文字ごとの、元の文字列での開始位置 */
  starts: number[];
  /** 同じく終了位置（その文字の直後） */
  ends: number[];
};

function normalizeChar(cluster: string): string {
  const folded = cluster.normalize("NFKC").toLowerCase();
  let out = "";
  for (const c of folded) {
    const code = c.codePointAt(0) ?? 0;
    // カタカナ（ァ〜ヶ）→ひらがな
    out += code >= 0x30a1 && code <= 0x30f6 ? String.fromCodePoint(code - 0x60) : c;
  }
  return out;
}

/**
 * 直前の文字とまとめて正規化するもの（半角の濁点・半濁点と結合文字）。
 * 1文字ずつNFKCをかけると「ｸﾞ」が「く」＋結合濁点の2文字になり、全角の「ぐ」に当たらない
 */
const TRAILING_MARK = /[\p{M}ﾞﾟ]/u;

function normalizeWithMap(text: string): Normalized {
  const result: Normalized = { text: "", starts: [], ends: [] };
  const chars = [...text];
  let index = 0;
  for (let i = 0; i < chars.length; i++) {
    const start = index;
    let cluster = chars[i];
    index += cluster.length;
    if (SKIP_CHARS.test(cluster)) continue;
    while (i + 1 < chars.length && TRAILING_MARK.test(chars[i + 1])) {
      cluster += chars[++i];
      index += chars[i].length;
    }
    for (const c of normalizeChar(cluster)) {
      if (SKIP_CHARS.test(c)) continue;
      result.text += c;
      result.starts.push(start);
      result.ends.push(index);
    }
  }
  return result;
}

/** 語を照合の形へ畳む（登録時の重複判定にも使う） */
export function normalizePrivacyTerm(value: string): string {
  return normalizeWithMap(value).text;
}

const ASCII_ALNUM = /^[a-z0-9]+$/;

function isAsciiAlnum(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9]/.test(char);
}

function excerptAround(text: string, start: number, end: number): string {
  const from = Math.max(0, start - EXCERPT_RADIUS);
  const to = Math.min(text.length, end + EXCERPT_RADIUS);
  const body = text.slice(from, to).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "…" : ""}${body}${to < text.length ? "…" : ""}`;
}

/** 本文に含まれる語を探す。語ごとに最初の出現の抜粋と件数を返す */
export function findPrivacyTermMatches(
  text: string,
  terms: readonly PrivacyTermValue[],
): PrivacyTermMatch[] {
  if (!text || terms.length === 0) return [];
  const haystack = normalizeWithMap(text);
  const matches: PrivacyTermMatch[] = [];

  for (const term of terms) {
    const needle = normalizePrivacyTerm(term.value);
    // 1文字の語は何にでも当たるので照合しない（登録時にも弾く）
    if (needle.length < 2) continue;
    const requireBoundary = ASCII_ALNUM.test(needle);

    let first: { start: number; end: number } | null = null;
    let count = 0;
    let from = 0;
    while (from <= haystack.text.length - needle.length) {
      const found = haystack.text.indexOf(needle, from);
      if (found < 0) break;
      const start = haystack.starts[found];
      const end = haystack.ends[found + needle.length - 1];
      from = found + 1;
      if (requireBoundary && (isAsciiAlnum(text[start - 1]) || isAsciiAlnum(text[end]))) continue;
      count += 1;
      if (!first) first = { start, end };
    }
    if (first) {
      matches.push({
        termId: term.id,
        category: term.category,
        excerpt: excerptAround(text, first.start, first.end),
        count,
      });
    }
  }
  return matches;
}

/**
 * 語を伏せ字にする（先頭1文字＋●）。一覧は復号せずにこれを出す。
 * 文字数は最大8個の●で頭打ちにして、長さから語を推し量りにくくする
 */
export function maskPrivacyTerm(value: string): string {
  const chars = [...value.trim()];
  if (chars.length === 0) return "";
  return `${chars[0]}${"●".repeat(Math.min(8, Math.max(1, chars.length - 1)))}`;
}

/**
 * 勤務・業務に触れていそうな手掛かり語。**AI（Jev）へ送る本文を絞るためだけに使う**
 * （一括点検で全文を送ると回数が膨らむため）。ここで当たらなくても語の照合は行う。
 */
const WORK_HINT =
  /勤務|勤め|職場|会社|社内|社員|弊社|当社|本業|仕事|業務|出社|出勤|上司|同僚|部署|取引先|客先|顧客|クライアント|商品|製品|店舗|現場|employer|my (?:company|job|work|office|boss)|at work|coworker|colleague/i;

export function hasWorkHint(text: string): boolean {
  return WORK_HINT.test(text);
}

/** AIの判定を「該当」とみなす確率の下限 */
export const PRIVACY_AI_THRESHOLD = 0.7;
