import { describe, expect, it } from "vitest";

import { evaluateExternalDeploy, getExternalDeploy } from "@/lib/publish-flow/external-deploy";

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));
const status = (state: "success" | "pending" | "failure" | "error", minutes: number) => ({
  state,
  description: state === "failure" ? "ビルド で失敗しました" : null,
  createdAt: at(minutes).toISOString(),
});
const evaluate = (s: ReturnType<typeof status> | null, now: number) =>
  evaluateExternalDeploy({ status: s, runCreatedAt: at(0).toISOString(), place: "サブPC", now: at(now) });

describe("evaluateExternalDeploy（#6501）", () => {
  it("配備の成功だけを確認済みにし、遅れて届いた成功も受け付ける", () => {
    expect(evaluate(status("success", 5), 6)).toEqual({ kind: "verified" });
    expect(evaluate(status("success", 90), 91)).toEqual({ kind: "verified" });
  });
  it("失敗は理由を添えて返す", () => {
    expect(evaluate(status("failure", 5), 6)).toEqual({ kind: "failed", reason: "サブPCへの本番の配備が失敗しました（ビルド で失敗しました）" });
    expect(evaluate(status("error", 5), 6)).toEqual({ kind: "failed", reason: "サブPCへの本番の配備が失敗しました" });
  });
  it("結果が無ければ実行の時刻から35分待ち、過ぎたら期限切れ", () => {
    expect(evaluate(null, 35)).toEqual({ kind: "wait" });
    expect(evaluate(null, 36)).toEqual({ kind: "expired" });
  });
  it("配備中は最新のstatusの時刻から数える（期限後のやり直しをすぐ期限切れにしない）", () => {
    expect(evaluate(status("pending", 100), 110)).toEqual({ kind: "wait" });
    expect(evaluate(status("pending", 100), 136)).toEqual({ kind: "expired" });
  });
  it("登録の無いリポジトリはnull", () => {
    expect(getExternalDeploy("guchi-apps/clip-hive")?.context).toBe("clip-hive/subpc-deploy");
    expect(getExternalDeploy("guchi-apps/issue-deck")).toBeNull();
  });
});
