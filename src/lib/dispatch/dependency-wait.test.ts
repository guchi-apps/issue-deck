import { describe, expect, it } from "vitest";

import { parseSessionInstruction } from "@/lib/dispatch/dispatch-job";
import {
  buildDependencyResumeInstruction,
  decideDependencyWait,
  decideResumeRecovery,
  describeDependencyWait,
  detectLegacyHoldCandidate,
  evaluateConditions,
  isDateOnlyDependencyWait,
  parseDependencyWaitInput,
  type DependencyObservation,
  type DependencyRef,
  type DependencyWaitView,
  describeDependencySchedule,
  isScheduledSelfCheckResume,
  parseDependencySchedule,
  describeResumeNotStarted,
} from "@/lib/dispatch/dependency-wait";

const pr: DependencyRef = { repository: "guchi-apps/aide", number: 615, kind: "pr" };
const issue: DependencyRef = { repository: "guchi-apps/aide", number: 614, kind: "issue" };

const observed = (o: Partial<DependencyObservation>): DependencyObservation => ({
  state: "open",
  merged: null,
  baseRef: null,
  inProduction: null,
  ...o,
});

describe("parseDependencyWaitInput", () => {
  const ok = {
    dependency: { repository: "guchi-apps/aide", number: 614, kind: "issue" },
    conditions: ["closed", "closed", "released"],
    reason: "  aide#614の完了待ち \n",
  };
  it("正しい入力を正規化する", () => {
    expect(parseDependencyWaitInput(ok)).toEqual({
      dependency: ok.dependency,
      conditions: ["closed", "released"],
      reason: "aide#614の完了待ち",
    });
  });
  it.each([
    ["依存先が無い", { ...ok, dependency: null }],
    ["リポジトリ名が不正", { ...ok, dependency: { ...ok.dependency, repository: "a b/c" } }],
    ["条件が空", { ...ok, conditions: [] }],
    ["未知の条件", { ...ok, conditions: ["done"] }],
    ["理由が空", { ...ok, reason: "  " }],
  ])("拒む: %s", (_, payload) => {
    expect(parseDependencyWaitInput(payload)).toBeNull();
  });
});

describe("evaluateConditions と decideDependencyWait", () => {
  it("Issueがクローズされただけでは、本番反映・検証までは済んだとみなさない", () => {
    const results = evaluateConditions(["closed", "released", "verified"], issue, observed({ state: "closed" }));
    expect(results.map((r) => r.satisfied)).toEqual([true, null, null]);
    expect(decideDependencyWait(results)).toBe("needs_confirm");
  });

  it("developへマージ済みでもmain未反映なら待つ", () => {
    const results = evaluateConditions(
      ["merged", "released"],
      pr,
      observed({ state: "closed", merged: true, baseRef: "develop", inProduction: false, integrationBranch: "develop" }),
    );
    expect(results.map((r) => r.satisfied)).toEqual([true, false]);
    expect(decideDependencyWait(results)).toBe("wait");
  });

  it("mainまで入っていれば再開する", () => {
    const results = evaluateConditions(
      ["released"],
      pr,
      observed({ state: "closed", merged: true, baseRef: "develop", inProduction: true }),
    );
    expect(decideDependencyWait(results)).toBe("resume");
  });

  it("人の検証が要る条件は自動では成立しない", () => {
    const results = evaluateConditions(["verified"], pr, observed({ state: "closed", merged: true }));
    expect(decideDependencyWait(results)).toBe("needs_confirm");
  });

  it("未成立が1つでもあれば、判断不能が残っていても待つ", () => {
    const results = evaluateConditions(["closed", "verified"], issue, observed({ state: "open" }));
    expect(decideDependencyWait(results)).toBe("wait");
  });

  it("mainへの反映を確認できなければ成立とみなさない", () => {
    const results = evaluateConditions(["released"], pr, observed({ merged: true, inProduction: null }));
    expect(decideDependencyWait(results)).toBe("needs_confirm");
  });
});

describe("buildDependencyResumeInstruction", () => {
  it("追加指示として受け付けられる1行になる", () => {
    expect(parseSessionInstruction(buildDependencyResumeInstruction(pr))).not.toBeNull();
  });
});

describe("describeDependencyWait", () => {
  const base: DependencyWaitView = {
    id: "w1",
    repositoryFullName: "guchi-apps/asset-manager",
    issueNumber: 687,
    dependency: issue,
    dependencyUrl: "https://github.com/guchi-apps/aide/issues/614",
    conditions: ["closed", "released"],
    reason: "aide#614待ち",
    status: "WAITING",
    source: "session",
    results: evaluateConditions(["closed", "released"], issue, observed({ state: "closed" })),
    lastCheckedAt: null,
    lastError: null,
    failureReason: null,
    resumeRequestedAt: null,
    resumeSentAt: null,
    resumedAt: null,
  };
  it("待機中は操作不要で、残る条件を示す", () => {
    const notice = describeDependencyWait(base);
    expect(notice.shortLabel).toBe("依存待ち");
    expect(notice.tone).toBe("pending");
    expect(notice.nextStep).toContain("操作は不要");
    expect(notice.nextStep).toContain("本番反映待ち");
  });
  it("再開の要求・送信済み・失敗を区別する", () => {
    const labels = (["RESUME_REQUESTED", "RESUME_SENT", "RESUMED", "RESUME_FAILED"] as const).map(
      (status) => describeDependencyWait({ ...base, status, failureReason: "セッションが終了しています" }).label,
    );
    expect(new Set(labels).size).toBe(4);
  });
  it("失敗の後に回収した再開済みは、自動の再開が見送られたことを添える（#5758）", () => {
    const recovered = describeDependencyWait({ ...base, status: "RESUMED", failureReason: "セッションが終了しています" });
    expect(recovered.nextStep).toContain("その後このIssueの作業が進んだ");
    expect(describeDependencyWait({ ...base, status: "RESUMED" }).nextStep).toBe("依存待ちは解消しました。");
  });
});

describe("decideResumeRecovery（#5758）", () => {
  const failedAt = new Date("2026-11-29T15:36:00Z");
  const input = {
    failureReason: "実装セッションが終了しています",
    autoRetryCount: 0,
    resumeFailedAt: failedAt,
    satisfiedAt: new Date("2026-11-29T15:00:00Z"),
    issueState: "open" as const,
    implementationPrCreatedAt: [] as string[],
    sessionActivityTimes: [] as string[],
  };
  it("何も起きていなければ終えない", () => {
    expect(decideResumeRecovery(input).kind).toBe("none");
  });
  it("Issueのcloseは解除", () => {
    expect(decideResumeRecovery({ ...input, issueState: "closed" }).kind).toBe("closed");
  });
  it("条件成立後に作られた実装PRで再開済みにする", () => {
    expect(decideResumeRecovery({ ...input, implementationPrCreatedAt: ["2026-11-30T12:09:28Z"] })).toEqual({
      kind: "resumed",
      basis: "pr",
    });
    expect(decideResumeRecovery({ ...input, implementationPrCreatedAt: ["2026-11-29T14:00:00Z"] }).kind).toBe("none");
  });
  it("失敗後の活動で再開済みにする（失敗前の活動は根拠にしない）", () => {
    expect(decideResumeRecovery({ ...input, sessionActivityTimes: ["2026-11-30T12:00:00Z"] })).toEqual({
      kind: "resumed",
      basis: "activity",
    });
    expect(decideResumeRecovery({ ...input, sessionActivityTimes: ["2026-11-29T15:30:00Z"] }).kind).toBe("none");
  });
  it("作業中・承認待ちの見送り、再試行が残る行、失敗時刻の無い行は活動では終えない", () => {
    const later = ["2026-11-30T12:00:00Z"];
    for (const failureReason of [
      "再開の指示は見送られました: セッションが作業中です",
      "再開の指示は見送られました: 承認プロンプトまたは選択フォームの表示中です",
    ]) {
      expect(decideResumeRecovery({ ...input, failureReason, autoRetryCount: 3, sessionActivityTimes: later }).kind).toBe("none");
    }
    expect(
      decideResumeRecovery({
        ...input,
        failureReason: "再開の指示は見送られました: 入力欄に未送信の文字が残っています",
        autoRetryCount: 0,
        sessionActivityTimes: later,
      }).kind,
    ).toBe("none");
    expect(decideResumeRecovery({ ...input, resumeFailedAt: null, sessionActivityTimes: later }).kind).toBe("none");
  });
});

describe("detectLegacyHoldCandidate", () => {
  it("保留コメントから依存先の候補を拾う", () => {
    const candidate = detectLegacyHoldCandidate([
      "着手します",
      "保留します。guchi-apps/aide#614 の完了を待ちます。コード変更なし。",
    ]);
    expect(candidate?.dependency).toEqual({ repository: "guchi-apps/aide", number: 614, kind: "issue" });
  });
  it("URLがPRなら種別をprにする", () => {
    const candidate = detectLegacyHoldCandidate(["待機: https://github.com/guchi-apps/aide/pull/615"]);
    expect(candidate?.dependency.kind).toBe("pr");
  });
  it.each([
    ["承認待ちの話", "guchi-apps/aide#614の手作業で、読み取りのコマンドが承認待ちになった。"],
    ["別の段落にある番号", "## 待ちになる例\n\nguchi-apps/aide#614 を参照した"],
  ])("%sは拾わない（#6851）", (_name, body) => {
    expect(detectLegacyHoldCandidate([body])).toBeNull();
  });
  it("保留の語が無ければ拾わない", () => {
    expect(detectLegacyHoldCandidate(["guchi-apps/aide#614 を参照した"])).toBeNull();
  });
});

describe("Issue依存の実装PR解決（#4570）", () => {
  const prs = (list: { number: number; merged: boolean; baseRef: string; inProduction?: boolean | null }[]) =>
    list.map((p) => ({ inProduction: null, ...p }));
  const sat = (o: Partial<DependencyObservation>, condition: "merged" | "released" = "merged") =>
    evaluateConditions([condition], issue, observed({ integrationBranch: "develop", ...o }))[0].satisfied;

  it("Aがopenのまま実装PRがdevelopへマージ済みなら、mergedが成立する", () => {
    expect(sat({ implementationPrs: prs([{ number: 1, merged: true, baseRef: "develop" }]) })).toBe(true);
  });
  it("mainへのマージ・別ブランチへのマージはdevelopマージとみなさない", () => {
    expect(sat({ implementationPrs: prs([{ number: 1, merged: true, baseRef: "main" }]) })).toBe(false);
    expect(sat({ implementationPrs: prs([{ number: 1, merged: true, baseRef: "other" }]) })).toBe(false);
  });
  it("PR作成のみ（未マージ）では成立しない", () => {
    expect(sat({ implementationPrs: prs([{ number: 1, merged: false, baseRef: "develop" }]) })).toBe(false);
  });
  it("複数PRは全件マージ済みのときだけ成立する", () => {
    expect(
      sat({
        implementationPrs: prs([
          { number: 1, merged: true, baseRef: "develop" },
          { number: 2, merged: false, baseRef: "develop" },
        ]),
      }),
    ).toBe(false);
  });
  it("PRなしのクローズ（not planned等）・取得失敗・未解決は成立にしない", () => {
    expect(sat({ state: "closed", implementationPrs: [] })).toBeNull();
    expect(sat({ state: "open", implementationPrs: [] })).toBe(false);
    expect(sat({ implementationError: "HTTP 500" })).toBeNull();
    expect(sat({})).toBeNull();
  });
  it("releasedはdevelopマージだけでは成立しない", () => {
    const merged = prs([{ number: 1, merged: true, baseRef: "develop", inProduction: false }]);
    expect(sat({ implementationPrs: merged }, "released")).toBe(false);
    expect(sat({ implementationPrs: prs([{ number: 1, merged: true, baseRef: "develop", inProduction: true }]) }, "released")).toBe(true);
  });
  it("PR参照のmergedも統合ブランチ以外へのマージは成立しない", () => {
    const r = evaluateConditions(["merged"], pr, observed({ merged: true, baseRef: "main", integrationBranch: "develop" }));
    expect(r[0].satisfied).toBe(false);
  });
  it("統合ブランチを確認できない観測では、mergedを成立にせず人の確認へ回す（Issue・PRとも）", () => {
    const list = prs([{ number: 1, merged: true, baseRef: "main" }]);
    expect(sat({ implementationPrs: list, integrationBranch: null })).toBeNull();
    expect(sat({ implementationPrs: list, integrationBranch: undefined })).toBeNull();
    const r = evaluateConditions(["merged"], pr, observed({ merged: true, baseRef: "main", integrationBranch: null }));
    expect(r[0].satisfied).toBeNull();
  });
  it("統合ブランチ不明でも未マージPRは待ち、mergedだけが残れば人の確認になる", () => {
    const unmerged = prs([{ number: 1, merged: false, baseRef: "main" }]);
    expect(sat({ implementationPrs: unmerged, integrationBranch: null })).toBe(false);
    const merged = prs([{ number: 1, merged: true, baseRef: "main" }]);
    const results = evaluateConditions(["merged"], issue, observed({ implementationPrs: merged, integrationBranch: null }));
    expect(decideDependencyWait(results)).toBe("needs_confirm");
  });
});

describe("日時を決めて待つ（#6730）", () => {
  const now = new Date("2030-01-01T00:00:00Z");

  it("日付だけなら日本時間の9:00として読み、扱いの既定は呼び出し元で変わる", () => {
    const manual = parseDependencySchedule({ until: "2030-01-08" }, { now, allowResume: true });
    expect(manual).toEqual({ scheduledAt: new Date("2030-01-08T00:00:00Z"), scheduledAction: "resume" });
    const session = parseDependencySchedule({ until: "2030-01-08 18:30" }, { now, allowResume: false });
    expect(session).toEqual({ scheduledAt: new Date("2030-01-08T09:30:00Z"), scheduledAction: "confirm" });
  });

  it("指定が無ければnull、不正・過去・存在しない日付・セッションのresumeは拒む", () => {
    expect(parseDependencySchedule({}, { now, allowResume: false })).toBeNull();
    for (const payload of [
      { then: "ready" },
      { until: "あした" },
      { until: "2029-12-31" },
      { until: "2030-02-30" },
      { until: "2032-01-01" },
      { until: "2030-01-08", then: "resume" },
    ]) {
      expect(parseDependencySchedule(payload, { now, allowResume: false })).toBe("invalid");
    }
  });

  it("自己確認の文を足すのは、日時を過ぎた自動再開だけ", () => {
    const at = "2030-01-01T00:00:00Z";
    expect(isScheduledSelfCheckResume({ scheduledAt: at, scheduledAction: "resume" }, now)).toBe(true);
    expect(isScheduledSelfCheckResume({ scheduledAt: at, scheduledAction: "confirm" }, now)).toBe(false);
    expect(
      isScheduledSelfCheckResume({ scheduledAt: "2030-01-02T00:00:00Z", scheduledAction: "resume" }, now),
    ).toBe(false);
    const instruction = buildDependencyResumeInstruction(
      { repository: "a".repeat(100) + "/" + "b".repeat(100), number: 999999, kind: "issue" },
      { selfCheck: true },
    );
    expect(instruction.length).toBeLessThanOrEqual(500);
    expect(instruction).not.toContain("\n");
  });

  it("予定の表示は日時の前の待ちだけに出る", () => {
    const wait = { status: "WAITING", scheduledAt: "2030-01-08T00:00:00Z", scheduledAction: "ready" };
    expect(describeDependencySchedule(wait, now)?.short).toBe("1/8 9:00に未着手へ");
    expect(describeDependencySchedule({ ...wait, status: "NEEDS_CONFIRM" }, now)).toBeNull();
    expect(describeDependencySchedule(wait, new Date("2030-01-09T00:00:00Z"))).toBeNull();
  });
});

describe("依存先を持たない日付待ち（#6742）", () => {
  const now = new Date("2030-01-01T00:00:00Z");
  const dateOnly: DependencyWaitView = {
    id: "w-date",
    repositoryFullName: "guchi-apps/aide",
    issueNumber: 100,
    dependency: null,
    dependencyUrl: "",
    conditions: [],
    reason: "指定した日時まで確認待ちを外して待つ",
    status: "WAITING",
    source: "manual",
    results: [],
    lastCheckedAt: null,
    lastError: null,
    failureReason: null,
    resumeRequestedAt: null,
    resumeSentAt: null,
    resumedAt: null,
    scheduledAt: "2030-01-08T00:00:00Z",
    scheduledAction: "confirm",
  };

  it("依存先が無い待ちを日付待ちとみなす", () => {
    expect(isDateOnlyDependencyWait(dateOnly)).toBe(true);
    expect(isDateOnlyDependencyWait({ dependency: issue })).toBe(false);
  });

  it("日付待ちの表示は「日付待ち」で、確認待ちへ戻る予定を言う", () => {
    const notice = describeDependencyWait(dateOnly, now);
    expect(notice.label).toBe("日付待ち");
    expect(notice.shortLabel).toBe("1/8 9:00に確認待ちへ");
    expect(notice.nextStep).toContain("それまで確認待ちには出ません");
  });

  it("未着手へ戻す扱いも区別する", () => {
    const ready = describeDependencyWait({ ...dateOnly, scheduledAction: "ready" }, now);
    expect(ready.shortLabel).toBe("1/8 9:00に未着手へ");
    expect(ready.label).toBe("日付待ち");
  });
});

describe("describeResumeNotStarted", () => {
  const base = {
    dependency: { repository: "o/r", number: 1, kind: "issue" as const },
    lastError: null,
    results: [{ condition: "merged" as const, satisfied: false, detail: "実装PRがまだありません" }],
  };

  it("未成立の条件があれば理由を返し、再開へ進んでいれば何も返さない", () => {
    expect(describeResumeNotStarted({ ...base, status: "NEEDS_CONFIRM" })).toContain("実装PRがまだありません");
    expect(describeResumeNotStarted({ ...base, status: "RESUME_REQUESTED" })).toBeNull();
  });
});
