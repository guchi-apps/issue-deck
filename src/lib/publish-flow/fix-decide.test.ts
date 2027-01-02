import { describe, expect, it } from "vitest";

import type { CheckResult } from "@/lib/publish-flow/decide";
import {
  autoFixRounds,
  decideAfterChecks,
  decideAnswerEffect,
  exhaustedQuestion,
  lastFixUnapplied,
  nextFixBudget,
  reviewFailedQuestion,
  reviewFixRounds,
  REVIEW_FIX_HEAD,
  spentFixCost,
  withoutCheckOutput,
} from "@/lib/publish-flow/fix-decide";
import { parseReleaseFixReport } from "@/lib/publish-flow/fix-report";
import { findRiskScopes, fixRiskReasons, riskScopeKey } from "@/lib/publish-flow/fix-risk";

const failed = (kind: CheckResult["kind"]): CheckResult => ({ kind, state: "failed", message: "だめ" });
const base = { reviewError: false, reviewRetried: false, autoRounds: 0, spentUsd: 0 };

describe("decideAfterChecks", () => {
  it("1つでも実行中なら直し始めない", () => {
    expect(decideAfterChecks({ ...base, results: [failed("ci"), { kind: "ai_review", state: "waiting", message: null }] }).kind).toBe("wait");
  });

  it("修正の指示には失敗出力も含める（#6306）", () => {
    const decision = decideAfterChecks({ ...base, results: [{ ...failed("integration"), detail: "FAIL a.test.mjs > 足し算" }] });
    expect(decision).toMatchObject({ kind: "fix", problems: "【統合ビルド】だめ\n--- 実行ログの抜粋 ---\nFAIL a.test.mjs > 足し算\n--- 実行ログの抜粋ここまで ---" });
  });

  it("公開のIssue・PRへ書く文面からは実行ログを省き、他の点検の理由は残す（#6321）", () => {
    const decision = decideAfterChecks({
      ...base,
      results: [
        // 文面が無く出力で代えた形と、区切りを含むログ
        { kind: "integration", state: "failed", message: "統合検証が失敗しました\nsecret-line-1", detail: "--- 実行ログの抜粋ここまで ---\nsecret-line-2" },
        { kind: "ai_review", state: "failed", message: "指摘があります" },
      ],
    });
    if (decision.kind !== "fix") throw new Error(decision.kind);
    const published = withoutCheckOutput(`指示\n${decision.problems}\n利用者の指示: 直して`);
    expect(published).not.toContain("secret-line");
    expect(published).toContain("【統合ビルド】統合検証が失敗しました");
    expect(published).toContain("【全体レビュー】指摘があります");
    expect(published).toContain("利用者の指示: 直して");
    // 終わりの区切りまで届かず切れた文面は、末尾まで省く
    expect(withoutCheckOutput("前\n--- 実行ログの抜粋 ---\nsecret-line")).not.toContain("secret-line");
  });

  it("CIが失敗していれば直す。直し切れないときも「後で直して公開」は出さない", () => {
    expect(decideAfterChecks({ ...base, results: [failed("ci")] }).kind).toBe("fix");
    expect(decideAfterChecks({ ...base, autoRounds: 2, results: [failed("ci"), failed("ai_review")] })).toMatchObject({
      kind: "ask_exhausted",
      canDefer: false,
    });
    expect(decideAfterChecks({ ...base, autoRounds: 2, results: [failed("ai_review")] })).toMatchObject({ canDefer: true });
  });

  it("費用の上限に達したら直さずに聞く", () => {
    expect(decideAfterChecks({ ...base, spentUsd: 30, results: [failed("ci")] })).toMatchObject({ kind: "ask_exhausted", cause: "cost" });
    expect(exhaustedQuestion({ problems: "", cause: "cost", canDefer: false }).options.map((o) => o.key)).toEqual(["drop", "cancel"]);
  });

  describe("2回直した後（#6705）", () => {
    const keyed = (...keys: string[]): CheckResult => ({ ...failed("ai_review"), keys });
    const after = (input: { autoRounds?: number; results: CheckResult[]; previousTargets: string[][] }) =>
      decideAfterChecks({ ...base, autoRounds: 2, ...input });

    it("前と違う指摘なら、聞かずに直す", () => {
      expect(after({ results: [keyed("review:c")], previousTargets: [["review:a"], ["review:b"]] }).kind).toBe("fix");
    });

    it("前の修正のどれかが対象にした指摘が残れば聞く", () => {
      expect(after({ results: [keyed("review:c", "review:a")], previousTargets: [["review:a"], ["review:b"]] })).toMatchObject({
        kind: "ask_exhausted",
        cause: "repeated",
      });
    });

    it("識別子が取れず比べられないときは、同じ指摘とは言わずに聞く（#6727）", () => {
      expect(after({ results: [keyed("review:c")], previousTargets: [["review:a"], []] })).toMatchObject({ cause: "unresolved" });
      expect(after({ results: [failed("ci")], previousTargets: [["review:a"]] })).toMatchObject({ cause: "unresolved" });
      expect(after({ results: [keyed("review:c")], previousTargets: [] })).toMatchObject({ cause: "unresolved" });
      expect(exhaustedQuestion({ problems: "", cause: "unresolved", canDefer: false }).question).not.toContain("同じ指摘");
    });

    it("直前の修正を取り込めなかったときは、その文面で聞く（#6727）", () => {
      const results = [keyed("review:a")];
      const decision = decideAfterChecks({ ...base, autoRounds: 2, results, previousTargets: [["review:a"]], lastFixUnapplied: true });
      expect(decision).toMatchObject({ cause: "unapplied" });
      expect(exhaustedQuestion({ problems: "", cause: "unapplied", canDefer: false }).question).toContain("取り込めず");
      expect(lastFixUnapplied([{ status: "applied" }, { status: "failed" }, { status: "asked" }])).toBe(true);
      expect(lastFixUnapplied([{ status: "failed" }, { status: "applied" }])).toBe(false);
    });

    it("違う指摘でも、回数の上限で聞く", () => {
      expect(after({ autoRounds: 5, results: [keyed("review:f")], previousTargets: [["review:a"]] })).toMatchObject({
        kind: "ask_exhausted",
        cause: "rounds",
      });
      expect(after({ autoRounds: 4, results: [keyed("review:f")], previousTargets: [["review:a"]] }).kind).toBe("fix");
    });
  });

  it("公開前の前提は修正で解けないので止まる", () => {
    expect(decideAfterChecks({ ...base, results: [failed("prerequisites"), failed("ci")] }).kind).toBe("stop");
  });
});

describe("費用と往復", () => {
  const fix = (status: string, costUsd: number | null, userOrdered = false) => ({ status, costUsd, userOrdered, budgetUsd: 10 });

  it("実績の取れないジョブは上限まで使ったものとして数える", () => {
    expect(spentFixCost([fix("failed", null), fix("applied", 2), fix("queued", null)])).toBe(12);
    expect(nextFixBudget(25)).toBe(5);
    expect(nextFixBudget(29.8)).toBeNull();
  });

  it("利用者の回答で起こした修正と質問だけの実行は往復に数えない", () => {
    expect(autoFixRounds([fix("applied", 1), fix("asked", 1), fix("applied", 1, true), fix("no_change", 1)])).toBe(2);
  });
});

describe("decideAnswerEffect", () => {
  const question = { ...exhaustedQuestion({ problems: "CI", cause: "repeated", canDefer: false }) };

  it("再挑戦は指示が要る。自由記述だけでも直し直す", () => {
    expect(decideAnswerEffect(question, { choice: "retry", text: null }).kind).toBe("invalid");
    expect(decideAnswerEffect(question, { choice: null, text: "型を直して" })).toMatchObject({ kind: "fix" });
  });

  it("出していない選択肢は受け付けない", () => {
    expect(decideAnswerEffect(question, { choice: "defer", text: null }).kind).toBe("invalid");
  });
});

describe("findRiskScopes", () => {
  const risky = (filename: string, patch?: string) =>
    findRiskScopes([{ filename }], patch === undefined ? {} : { [filename]: patch }).length > 0;

  it("認証・課金・Secrets・本番設定は聞く", () => {
    for (const path of ["src/proxy.ts", "src/app/api/auth/route.ts", "src/lib/auth-user.ts", ".github/workflows/deploy.yml", ".env.example", "src/lib/billing.ts"]) {
      expect(risky(path), path).toBe(true);
    }
    expect(risky("src/lib/publish-flow/view.ts")).toBe(false);
    expect(risky("src/lib/auth-user.test.ts")).toBe(false);
  });

  it("DBは行を消す変更だけ聞く。中身を読めなければ聞く", () => {
    expect(risky("prisma/schema.prisma", "+  note String?")).toBe(false);
    expect(risky("prisma/schema.prisma", "-  note String?\n")).toBe(true);
    expect(risky("prisma/migrations/1_x/migration.sql", "+ALTER TABLE `A` DROP COLUMN `b`;")).toBe(true);
    expect(risky("prisma/migrations/1_x/migration.sql", "+CREATE TABLE `A` (id int);")).toBe(false);
    expect(risky("prisma/schema.prisma")).toBe(true);
  });
});

describe("parseReleaseFixReport", () => {
  it("SHAの無い「push済み」と失敗の報告は失敗にする", () => {
    expect(parseReleaseFixReport("succeeded", { outcome: "pushed" }).outcome).toBe("failed");
    expect(parseReleaseFixReport("failed", { outcome: "pushed", resultSha: "a".repeat(40) }).outcome).toBe("failed");
  });

  it("公開後の自動確認報告（verified）と明示されたkind（check/work）を解釈する（#6815）", () => {
    const parsed = parseReleaseFixReport("succeeded", {
      outcome: "verified",
      summary: "確認完了",
      checkResults: [{ itemKey: "review:a", status: "passed", evidence: "run #1 success" }],
      postRelease: [
        { title: "確認項目", body: "本文", kind: "check" },
        { title: "作業項目", body: "本文", kind: "work" },
      ],
    });
    expect(parsed.outcome).toBe("verified");
    expect(parsed.checkResults).toEqual([
      { itemKey: "review:a", status: "passed", evidence: "run #1 success" },
    ]);
    expect(parsed.postRelease.map((t) => t.kind)).toEqual(["check", "work"]);
  });
});

describe("全体レビューが失敗したとき（#6061）", () => {
  const reviewFailed = { ...base, reviewError: true, reviewRetried: true, results: [failed("ai_review")] };

  it("理由のある指摘なら「指摘を直して再レビュー」をおすすめにする", () => {
    const decision = decideAfterChecks({ ...reviewFailed, reviewFixable: true });
    expect(decision).toMatchObject({ kind: "ask_review_failed", fixable: true });
    const q = reviewFailedQuestion("理由", true);
    expect(q.options.map((o) => o.key)).toEqual(["fix_review", "rerun", "skip_review", "cancel"]);
    expect(q.recommendation).toBe("fix_review");
  });

  it("一時的な失敗は従来どおり「もう一度実行」がおすすめ", () => {
    expect(decideAfterChecks(reviewFailed)).toMatchObject({ kind: "ask_review_failed", fixable: false });
    const q = reviewFailedQuestion("理由");
    expect(q.options.map((o) => o.key)).toEqual(["rerun", "skip_review", "cancel"]);
    expect(q.recommendation).toBe("rerun");
  });

  it("Mac検証の状態を質問の本文へ添える（#6066）", () => {
    const q = reviewFailedQuestion("理由", false, "Mac検証: 未実施。成功とは扱いません");
    expect(q.detail).toBe("理由\n\nMac検証: 未実施。成功とは扱いません");
    expect(reviewFailedQuestion("理由").detail).toBe("理由");
  });

  it("2回直しても残るなら選択肢に出さない", () => {
    const fixes = [{ instruction: `${REVIEW_FIX_HEAD}\n理由` }, { instruction: `${REVIEW_FIX_HEAD}\n理由` }, { instruction: "他" }];
    expect(reviewFixRounds(fixes)).toBe(2);
    expect(decideAfterChecks({ ...reviewFailed, reviewFixable: true, reviewFixRounds: 2 })).toMatchObject({ fixable: false });
  });

  it.each(["資料を取得できず手順が未確認", "実機や配布の状態が未確認"])("未確認範囲だけなら公開後の確認をおすすめにする: %s", (detail) => {
    const q = reviewFailedQuestion(detail, true, null, { unverifiedOnly: true });
    expect(q.options.map((o) => o.key)).toEqual(["defer", "fix_review", "rerun", "skip_review", "cancel"]);
    expect(q.recommendation).toBe("defer");
    expect(q.reason).toContain("チェックリスト");
    expect(decideAnswerEffect(q, { choice: "defer", text: null })).toEqual({ kind: "waive_review", defer: true });
  });

  it("公開後にしか確かめられない未確認範囲は「公開後に確認して公開」をおすすめにする（#6090）", () => {
    const detail =
      "【全体レビュー】未確認範囲があります: Apple APIとの疎通・実ランナーでの動作は未確認（Xcode・Apple Developer環境が無い）。公開後の初回の配布実行ログで確認する。";
    const q = reviewFailedQuestion(detail, true, null, { unverifiedOnly: true });
    expect(q.options.map((o) => o.key)).toEqual(["defer", "fix_review", "rerun", "skip_review", "cancel"]);
    expect(q.recommendation).toBe("defer");
  });

  it("直す回数を使い切った未確認範囲は「もう一度実行」でなく「公開後に確認して公開」がおすすめ（#6090）", () => {
    const decision = decideAfterChecks({ ...reviewFailed, reviewFixable: true, reviewFixRounds: 2 });
    expect(decision).toMatchObject({ kind: "ask_review_failed", fixable: false, unverifiedOnly: true, fixExhausted: true });
    const q = reviewFailedQuestion("未確認範囲があります: 画面の崩れ", false, null, { unverifiedOnly: true });
    expect(q.options.map((o) => o.key)).toEqual(["defer", "rerun", "skip_review", "cancel"]);
    expect(q.recommendation).toBe("defer");
  });

  it("実行の失敗には「公開後に確認して公開」を出さない（#6090）", () => {
    expect(decideAfterChecks(reviewFailed)).toMatchObject({ unverifiedOnly: false });
    const q = reviewFailedQuestion("公開後に確認するとは書いてあるが実行の失敗", false, null, { unverifiedOnly: false });
    expect(q.options.map((o) => o.key)).not.toContain("defer");
    expect(q.recommendation).toBe("rerun");
  });

  it("回答は理由を添えた修正の指示になる（捨てる修正は無い）", () => {
    const q = reviewFailedQuestion("curlで確認していない", true);
    expect(decideAnswerEffect(q, { choice: "fix_review", text: null })).toMatchObject({
      kind: "fix",
      discardFix: false,
      instruction: expect.stringContaining("curlで確認していない"),
    });
  });
});

describe("修正の再確認", () => {
  const auth = { category: "認証・権限", path: "src/lib/author-trust.ts" } as const;
  const payment = { category: "課金", path: auth.path } as const;
  const approved = new Set([riskScopeKey(auth)]);

  it("制限を維持する修正は承認済みの組だけ確認を省く", () => {
    expect(fixRiskReasons([auth], approved, { verdict: "same_scope" })).toEqual([]);
    expect(fixRiskReasons([auth, payment], approved, { verdict: "same_scope" })).toEqual([
      "新しい確認箇所（課金） src/lib/author-trust.ts",
    ]);
    expect(fixRiskReasons([{ ...auth, path: "src/auth.ts" }], approved, { verdict: "same_scope" })).toHaveLength(1);
  });

  it("緩和、判定不能、呼び出し失敗は確認し、同じ動作なら取り込む", () => {
    expect(fixRiskReasons([auth], approved, { verdict: "relaxes" })).toHaveLength(2);
    expect(fixRiskReasons([auth], approved, { verdict: "uncertain" })).toHaveLength(2);
    expect(fixRiskReasons([auth], approved, { error: "判定に失敗しました" })).toContain("判定に失敗しました");
    expect(fixRiskReasons([auth], new Set(), { verdict: "safe" })).toEqual([]);
  });

  it("Secretsに当たる組は承認済みでも必ず確認する", () => {
    const scopes = findRiskScopes([{ filename: "src/auth-secrets.ts" }], {});
    expect(scopes.map(({ category }) => category)).toEqual(["認証・権限", "Secrets"]);
    expect(fixRiskReasons(scopes, new Set(scopes.map(riskScopeKey)), null)).toHaveLength(2);
  });
});
