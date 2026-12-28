import { describe, expect, it } from "vitest";

import { isVerificationOnlyIssue, resolveLeftoverViewReason } from "@/lib/verification-only-issue";

const issue = (title: string, body = "", names = ["71.manual-step"]) => ({
  title,
  body,
  labels: names.map((name) => ({ name, color: "000000", description: null })),
});

describe("isVerificationOnlyIssue（#6538）", () => {
  it.each([
    "[手作業] iPhone: 録音中に小窓へ替わっても録音が続くかを確かめる",
    "[手作業] Mac mini / iPhone: 変換がキーボードのメモリに収まるかを測る",
    "実機で確かめる: 録音した後、背面のまま待機へ戻れるか",
    "iPhoneで、標準のキーボードを外すと先に出るかを確かめる",
    "実AIの呼び出しと、代理登録を本番で一度確かめる",
    "[手作業] 通知の表示を実機で確認する (#12)",
    "通知の設定について実機で確認する",
    "管理者として画面を確認する",
    "旧版に対して互換性を確かめる",
    "通知に関して実機で確認する",
  ])("確認だけ: %s", (title) => {
    expect(isVerificationOnlyIssue(issue(title))).toBe(true);
  });

  it.each([
    "[手作業] ブラウザ: 鍵を作り、1Passwordに登録する",
    "[手作業] 指示文をサーバーへ反映して実機で確認する",
    "[手作業] 接続を復旧し、ビルドを確認する",
    "[手作業] App IDを登録・確認する",
    "APIキーを作って疎通を確認する",
    "値を入れて動くか確かめる",
    "秘密値を設定し動作を確認する",
    "鍵を登録し動作を確認する",
    "電源を落として動作を確認する",
    "[手作業] 会場の下見とリハーサル",
    "再ログインを翌日に1回試し、結果に応じて再開するか見直す（#12の続き）",
  ])("作業を含む: %s", (title) => {
    expect(isVerificationOnlyIssue(issue(title))).toBe(false);
  });

  it("ラベル・不具合・公開が待っている目印を見る", () => {
    const title = "動くかを確かめる";
    expect(isVerificationOnlyIssue(issue(title, "", []))).toBe(false);
    expect(isVerificationOnlyIssue(issue(title, "", ["71.manual-step", "30.bug"]))).toBe(false);
    expect(isVerificationOnlyIssue(issue(title, "<!-- issue-deck:publication-manual:reused -->"))).toBe(false);
    // 本文を外した版では目印の有無が分からない
    expect(isVerificationOnlyIssue({ ...issue(title), bodyOmitted: true })).toBe(false);
  });

  it("理由はopenのものだけに付き、公開済みの記録を優先する", () => {
    const base = { ...issue("動くかを確かめる"), state: "open" as const, projectStatus: null };
    expect(resolveLeftoverViewReason(base)).toBe("verification");
    expect(resolveLeftoverViewReason({ ...base, state: "closed" })).toBeNull();
    expect(resolveLeftoverViewReason({ ...base, projectStatus: "Develop", releaseLeftover: "interim" })).toBe("interim");
  });
});
