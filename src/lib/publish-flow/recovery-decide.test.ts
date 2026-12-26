import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { getExternalDeploy } from "@/lib/publish-flow/external-deploy";
import { decideAnswerEffect } from "@/lib/publish-flow/fix-decide";
import {
  decideRollback,
  decideRollbackStep,
  deployFailedQuestion,
  hotfixInstruction,
  isRollbackCapableWorkflow,
  verifyProductionQuestion,
} from "@/lib/publish-flow/recovery-decide";

const WORKFLOW = `name: Deploy
run-name: \${{ inputs.rollback_request }}
on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      rollback_ref:
        description: "x"
        type: string
      rollback_request:
        type: string
concurrency:
  group: d
`;

describe("isRollbackCapableWorkflow（#5715）", () => {
  it("入力rollback_ref・rollback_requestと実行名を持つdeploy.ymlだけを戻せるとみなす", () => {
    expect(isRollbackCapableWorkflow(WORKFLOW)).toBe(true);
    expect(isRollbackCapableWorkflow(WORKFLOW.replace("rollback_request:", "other:"))).toBe(false);
    expect(isRollbackCapableWorkflow(WORKFLOW.replace("run-name:", "x-name:"))).toBe(false);
    expect(isRollbackCapableWorkflow(readFileSync(".github/workflows/deploy.yml", "utf-8"))).toBe(true);
    expect(isRollbackCapableWorkflow("on:\n  workflow_dispatch:\nconcurrency:\n  group: d\n")).toBe(false);
    expect(isRollbackCapableWorkflow(null)).toBe(false);
  });
});

describe("decideRollback（#5715）", () => {
  const base = { capable: true, previousVersion: "1.4.2", previousTagExists: true, changedFiles: ["src/a.ts"] };
  it("前の版のタグがあり、DBの変更を含まなければ戻せる", () => {
    expect(decideRollback(base)).toEqual({ ok: true, tag: "v1.4.2", version: "1.4.2" });
  });
  it("マイグレーションを含む版・タグが無い・対応していないworkflowは戻せない", () => {
    expect(decideRollback({ ...base, changedFiles: ["prisma/migrations/2026_x/migration.sql"] }).ok).toBe(false);
    expect(decideRollback({ ...base, previousTagExists: false }).ok).toBe(false);
    expect(decideRollback({ ...base, capable: false }).ok).toBe(false);
    expect(decideRollback({ ...base, changedFiles: null }).ok).toBe(false);
  });
  it("稼働版を照合しないdeploy.ymlは、戻した版を確かめられないので戻さない（#6416）", () => {
    expect(decideRollback({ ...base, versionChecked: false })).toEqual({
      ok: false,
      reason: "このアプリのdeploy.ymlは稼働版を照合しないため、戻した版を確かめられません",
    });
    expect(decideRollback({ ...base, versionChecked: true }).ok).toBe(true);
  });
});

describe("本番の稼働確認（#6416）", () => {
  const question = verifyProductionQuestion({ runUrl: "https://example.test/run/2" });
  it("「確認した」と「動いていない: 再公開」だけを出し、前の版へ戻すは出さない", () => {
    expect(question.kind).toBe("verify_production");
    expect(question.options.map((o) => o.key)).toEqual(["confirmed", "republish"]);
    expect(question.detail).toContain("https://example.test/run/2");
  });
  it("「確認した」は完了、「動いていない」は症状を必須にして出し直す", () => {
    expect(decideAnswerEffect(question, { choice: "confirmed", text: null })).toEqual({ kind: "production_confirmed" });
    expect(decideAnswerEffect(question, { choice: "republish", text: "トップが500になる" })).toEqual({
      kind: "republish",
      text: "トップが500になる",
      reported: true,
    });
    expect(decideAnswerEffect(question, { choice: "republish", text: " " }).kind).toBe("invalid");
  });
  it("自由記述だけの回答は受け付けない（「動いていました」で出し直しを始めない）", () => {
    expect(decideAnswerEffect(question, { choice: null, text: "動いていました" }).kind).toBe("invalid");
  });
});

describe("deployFailedQuestion（#5715）", () => {
  it("戻せるときは「自動で直して再公開」と「前の版へ戻す」を並べ、直す方をおすすめにする", () => {
    const q = deployFailedQuestion({ reason: "本番デプロイが失敗しました", rollback: { ok: true, tag: "v1.4.2", version: "1.4.2" } });
    expect(q.kind).toBe("deploy_failed");
    expect(q.options.map((o) => o.key)).toEqual(["republish", "rollback"]);
    expect(q.recommendation).toBe("republish");
  });
  it("戻せないときは理由を添えて「前の版へ戻す」を出さない", () => {
    const q = deployFailedQuestion({ reason: "失敗", rollback: { ok: false, reason: "DBの変更を含む" } });
    expect(q.options.map((o) => o.key)).toEqual(["republish"]);
    expect(q.detail).toContain("DBの変更を含む");
  });
});

describe("deploy.ymlの外での配備（#6501）", () => {
  const deploy = getExternalDeploy("guchi-apps/clip-hive")!;
  it("失敗の質問は配備し直すコマンドとログの場所を出し、Actionsの再実行を勧めない", () => {
    const q = deployFailedQuestion({ reason: "失敗", rollback: { ok: false, reason: "対応していません" }, external: { deploy, tag: "v1.0.1" } });
    expect(q.detail).toContain("--retry v1.0.1");
    expect(q.detail).toContain("journalctl");
    expect(q.detail).toContain("対応していません");
    expect(q.reason).not.toContain("再実行");
  });
  it("結果が届かないときの質問は、デプロイ成功と書かない", () => {
    const q = verifyProductionQuestion({ runUrl: null, external: deploy });
    expect(q.question).toContain("届いていません");
    expect(q.detail).not.toContain("稼働版を照合しない");
  });
});

describe("デプロイ失敗への回答（#5715）", () => {
  const question = deployFailedQuestion({ reason: "失敗", rollback: { ok: true, tag: "v1.0.0", version: "1.0.0" } });
  it("選択肢と自由記述を、出し直し・戻すへ読み替える", () => {
    expect(decideAnswerEffect(question, { choice: "rollback", text: null })).toEqual({ kind: "rollback" });
    expect(decideAnswerEffect(question, { choice: "republish", text: "設定だけ直して" })).toEqual({
      kind: "republish",
      text: "設定だけ直して",
    });
    expect(decideAnswerEffect(question, { choice: null, text: "ログを見て直して" })).toEqual({
      kind: "republish",
      text: "ログを見て直して",
    });
  });
});

describe("hotfixInstruction", () => {
  it("失敗の状況・ジョブ・ログ・利用者の指示を1つの指示にまとめる", () => {
    const text = hotfixInstruction({
      reason: "本番デプロイが失敗しました",
      runUrl: "https://example.test/run/1",
      failedJobs: ["build"],
      logExcerpt: "Error: x",
      userText: "依存だけ直して",
    });
    expect(text).toContain("失敗したジョブ: build");
    expect(text).toContain("Error: x");
    expect(text).toContain("利用者の指示: 依存だけ直して");
  });
  it("利用者の報告からの出し直しは、成功したデプロイと報告された症状で書き出す（#6416）", () => {
    const text = hotfixInstruction({
      reason: "本番で正しく動いていません",
      runUrl: null,
      failedJobs: [],
      logExcerpt: null,
      userText: "ログイン後に白い画面になる",
      reported: true,
    });
    expect(text).toContain("本番デプロイは成功しましたが、利用者が本番で正しく動いていないと報告しました");
    expect(text).toContain("利用者が報告した症状: ログイン後に白い画面になる");
    expect(text).not.toContain("失敗しました。原因を直してください");
  });
});

describe("decideRollbackStep（#5715）", () => {
  const requestedAt = new Date("2026-11-29T10:00:00Z");
  const run = (createdAt: string, status: string, conclusion: string | null) => ({ createdAt, status, conclusion, htmlUrl: `u-${createdAt}` });
  it("起動より前の実行（失敗した元のデプロイ）は見ない", () => {
    expect(decideRollbackStep({ runs: [run("2026-11-29T09:00:00Z", "completed", "failure")], requestedAt, now: requestedAt }).kind).toBe("wait");
  });
  it("起動後の実行の結果で、待つ・失敗・照合へ分ける", () => {
    const now = new Date("2026-11-29T10:05:00Z");
    expect(decideRollbackStep({ runs: [run("2026-11-29T10:00:05Z", "in_progress", null)], requestedAt, now }).kind).toBe("wait");
    expect(decideRollbackStep({ runs: [run("2026-11-29T10:00:05Z", "completed", "failure")], requestedAt, now }).kind).toBe("failed");
    expect(decideRollbackStep({ runs: [run("2026-11-29T10:00:05Z", "completed", "success")], requestedAt, now }).kind).toBe("verify");
  });
  it("15分経っても実行が現れなければ知らせる", () => {
    expect(decideRollbackStep({ runs: [], requestedAt, now: new Date("2026-11-29T10:20:00Z") }).kind).toBe("missing");
  });
});
