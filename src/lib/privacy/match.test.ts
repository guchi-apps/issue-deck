import { describe, expect, it } from "vitest";

import {
  findPrivacyTermMatches,
  hasWorkHint,
  maskPrivacyTerm,
  normalizePrivacyTerm,
} from "@/lib/privacy/match";

const term = (id: string, value: string, category = "employer") => ({ id, value, category });

describe("findPrivacyTermMatches", () => {
  it("表記ゆれ（全角・大小文字・カタカナ/ひらがな・空白）を畳んで当てる", () => {
    const terms = [term("t1", "Example Foods"), term("t2", "サンプル商事")];
    const text = "昨日はＥＸＡＭＰＬＥ　ｆｏｏｄｓの件で、さんぷる 商事へ行った";
    const matches = findPrivacyTermMatches(text, terms);
    expect(matches.map((m) => m.termId)).toEqual(["t1", "t2"]);
    expect(matches[0].excerpt).toContain("ＥＸＡＭＰＬＥ");
  });

  it("半角カナの濁点・半濁点と、分解された濁点を全角の表記に当てる", () => {
    const terms = [term("t1", "グループ"), term("t2", "ﾊﾟﾝ工房")];
    const matches = findPrivacyTermMatches("ｸﾞﾙｰﾌﾟの近くのパン工房", terms);
    expect(matches.map((m) => m.termId)).toEqual(["t1", "t2"]);
    expect(matches[0].excerpt).toContain("ｸﾞﾙｰﾌﾟ");
    expect(findPrivacyTermMatches("グループ".normalize("NFD"), terms)).toHaveLength(1);
  });

  it("英数字だけの語は単語の境界でだけ当てる", () => {
    const terms = [term("t1", "acme")];
    expect(findPrivacyTermMatches("const acmeCount = 1", terms)).toEqual([]);
    expect(findPrivacyTermMatches("ACME の案件", terms)).toHaveLength(1);
    expect(findPrivacyTermMatches("at acme.", terms)).toHaveLength(1);
  });

  it("出現回数を数え、抜粋は最初の出現の前後にする", () => {
    const [match] = findPrivacyTermMatches("a 例社 b 例社 c", [term("t1", "例社")]);
    expect(match.count).toBe(2);
    expect(match.excerpt).toBe("a 例社 b 例社 c");
  });

  it("長い本文の抜粋は前後を省略記号で切る", () => {
    const text = `${"あ".repeat(50)}例社${"い".repeat(50)}`;
    const [match] = findPrivacyTermMatches(text, [term("t1", "例社")]);
    expect(match.excerpt.startsWith("…")).toBe(true);
    expect(match.excerpt.endsWith("…")).toBe(true);
  });

  it("1文字の語は照合しない", () => {
    expect(findPrivacyTermMatches("あいう", [term("t1", "あ")])).toEqual([]);
  });

  it("語が無ければ何も返さない", () => {
    expect(findPrivacyTermMatches("本文", [])).toEqual([]);
  });
});

describe("normalizePrivacyTerm", () => {
  it("区切り記号と空白を除き、カタカナをひらがなへ寄せる", () => {
    expect(normalizePrivacyTerm("サンプル・商事")).toBe(normalizePrivacyTerm("さんぷる商事"));
    expect(normalizePrivacyTerm("Ａ-Ｂ")).toBe("ab");
  });
});

describe("maskPrivacyTerm", () => {
  it("先頭1文字だけを残し、●は8個までにする", () => {
    expect(maskPrivacyTerm("例社")).toBe("例●");
    expect(maskPrivacyTerm("abcdefghijklmn")).toBe("a●●●●●●●●");
  });
});

describe("hasWorkHint", () => {
  it("勤務・業務に触れる語を拾う", () => {
    expect(hasWorkHint("職場で使っている在庫表を")).toBe(true);
    expect(hasWorkHint("ボタンの色を変える")).toBe(false);
  });
});
