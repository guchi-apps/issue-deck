import { describe, expect, it } from "vitest";

import {
  buildNumberFromTag,
  checkIosDispatchable,
  deliveredBuildForSha,
  describeIosDistributionHeadline,
  iosDeliveryForReleases,
  iosFailuresForReleases,
  findActiveIosRun,
  isIosDistributionJudging,
  isIosDistributionFailed,
  isIosDistributionPending,
  isIosDistributionRunning,
  judgeIosReleasePanel,
  toWebDeployState,
  judgeIosRun,
  latestDeliveredBuild,
  latestDeliveredBuildWithVersion,
  summarizeIosStages,
  toStageState,
  type IosReleasePanelInput,
  type IosStageStatus,
} from "@/lib/ios-testflight-status";

const job = (name: string, conclusion: string | null, steps: { name: string; conclusion: string | null }[] = []) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  steps: steps.map((s) => ({ ...s, status: s.conclusion === null ? "in_progress" : "completed" })),
});

describe("toStageState", () => {
  it("完了・未完了・結論を状態へ寄せる", () => {
    expect(toStageState("completed", "success")).toBe("success");
    expect(toStageState("completed", "skipped")).toBe("skipped");
    expect(toStageState("completed", "cancelled")).toBe("failure");
    expect(toStageState("in_progress", null)).toBe("running");
    expect(toStageState("queued", null)).toBe("pending");
  });
});

describe("summarizeIosStages / judgeIosRun", () => {
  it("すべて成功なら配布済み", () => {
    const stages = summarizeIosStages([
      job("detect", "success"),
      job("testflight", "success", [
        { name: "Import signing certificate", conclusion: "success" },
        { name: "Archive build", conclusion: "success" },
        { name: "Upload to App Store Connect", conclusion: "success" },
        { name: "Wait for processing", conclusion: "success" },
        { name: "Add to internal group", conclusion: "success" },
      ]),
    ]);
    expect(stages.map((s) => s.state)).toEqual(["success", "success", "success", "success", "success", "success"]);
    expect(judgeIosRun({ status: "completed", conclusion: "success" }, stages)).toEqual({ kind: "delivered" });
  });

  it("Uploadはビルドではなくアップロード段階に数える", () => {
    const stages = summarizeIosStages([job("x", "failure", [{ name: "Upload build", conclusion: "failure" }])]);
    expect(stages.find((s) => s.key === "upload")?.state).toBe("failure");
    expect(stages.find((s) => s.key === "build")?.state).toBe("unknown");
  });

  it("更新不要の判定はスキップとして失敗と区別する", () => {
    const stages = summarizeIosStages([job("detect", "success"), job("testflight", "skipped")]);
    expect(judgeIosRun({ status: "completed", conclusion: "success" }, stages)).toEqual({ kind: "skipped" });
  });

  it("失敗した段階名を返す", () => {
    const stages = summarizeIosStages([
      job("detect", "success"),
      job("testflight", "failure", [
        { name: "Archive", conclusion: "success" },
        { name: "Upload", conclusion: "failure" },
      ]),
    ]);
    expect(judgeIosRun({ status: "completed", conclusion: "failure" }, stages)).toEqual({
      kind: "failed",
      failedStage: "アップロード",
    });
  });

  it("実行中は実行中", () => {
    expect(judgeIosRun({ status: "in_progress", conclusion: null }, [])).toEqual({ kind: "running" });
  });
});

describe("タグ", () => {
  it("ビルド番号を取り出す", () => {
    expect(buildNumberFromTag("ios-testflight/42")).toBe(42);
    expect(buildNumberFromTag("ios-testflight/x")).toBeNull();
    expect(buildNumberFromTag("v1.0.0")).toBeNull();
  });
  it("最大のビルド番号を返す（文字列順ではなく数値順）", () => {
    expect(latestDeliveredBuild(["refs/tags/ios-testflight/9", "refs/tags/ios-testflight/10"])).toEqual({
      tag: "ios-testflight/10",
      buildNumber: 10,
    });
    expect(latestDeliveredBuild([])).toBeNull();
  });
});

describe("deliveredBuildForSha（タグが指すコミットから配布済みを引く）", () => {
  const refs = [
    { ref: "refs/tags/ios-testflight/201", sha: "aaa" },
    { ref: "refs/tags/ios-testflight/305", sha: "bbb" },
    { ref: "refs/tags/ios-testflight/306", sha: "aaa" },
    { ref: "refs/tags/ios-testflight/x", sha: "aaa" },
  ];
  it("一致するコミットの最大のビルド番号を返す", () => {
    expect(deliveredBuildForSha(refs, "aaa")).toBe(306);
    expect(deliveredBuildForSha(refs, "bbb")).toBe(305);
  });
  it("タグが無いコミットはnull", () => {
    expect(deliveredBuildForSha(refs, "ccc")).toBeNull();
  });
});

describe("judgeIosReleasePanel", () => {
  const base = { webDeploy: "success", isMainTip: true, deliveredBuild: null, runs: [], sha: "aaa" } as const;
  const run = (over: Partial<IosReleasePanelInput["runs"][number]>): IosReleasePanelInput["runs"][number] => ({
    status: "completed",
    headSha: "aaa",
    verdict: { kind: "unknown" },
    stages: [],
    ...over,
  });

  it("配布済みはタグで決まり、古い束でも出る", () => {
    expect(judgeIosReleasePanel({ ...base, isMainTip: false, deliveredBuild: 12 })).toEqual({
      kind: "delivered",
      buildNumber: 12,
    });
  });
  it("Webのデプロイが済むまでは操作できない（失敗はfailed=true）", () => {
    expect(judgeIosReleasePanel({ ...base, webDeploy: "pending" })).toEqual({ kind: "awaiting-web", failed: false });
    expect(judgeIosReleasePanel({ ...base, webDeploy: "failed" })).toEqual({ kind: "awaiting-web", failed: true });
  });
  it("mainの先端でない束は操作できない", () => {
    expect(judgeIosReleasePanel({ ...base, isMainTip: false })).toEqual({ kind: "stale" });
  });
  it("実行中のrunがあれば配布中", () => {
    const state = judgeIosReleasePanel({
      ...base,
      runs: [run({ status: "in_progress", verdict: { kind: "running" } })],
    });
    expect(state.kind).toBe("running");
  });
  it("更新不要は失敗ではない", () => {
    expect(judgeIosReleasePanel({ ...base, runs: [run({ verdict: { kind: "skipped" } })] })).toEqual({
      kind: "not-needed",
    });
  });
  it("この版が更新不要と判定済みなら、Webのデプロイ待ちより優先する（#5788）", () => {
    const skipped = run({ verdict: { kind: "skipped" } });
    expect(judgeIosReleasePanel({ ...base, webDeploy: "pending", runs: [skipped] })).toEqual({ kind: "not-needed" });
    // 前の版の更新不要は持ち込まない
    expect(judgeIosReleasePanel({ ...base, webDeploy: "pending", runs: [{ ...skipped, headSha: "zzz" }] })).toEqual({
      kind: "awaiting-web",
      failed: false,
    });
  });
  it("失敗は失敗段階つき。別コミットのrunは対象外", () => {
    expect(
      judgeIosReleasePanel({ ...base, runs: [run({ verdict: { kind: "failed", failedStage: "署名" } })] }),
    ).toEqual({ kind: "failed", failedStage: "署名" });
    expect(
      judgeIosReleasePanel({ ...base, runs: [run({ headSha: "zzz", verdict: { kind: "failed", failedStage: "署名" } })] }),
    ).toEqual({ kind: "ready" });
  });
  it("runが無ければ未配布（起動できる）", () => {
    expect(judgeIosReleasePanel(base)).toEqual({ kind: "ready" });
  });
});

describe("toWebDeployState / checkIosDispatchable", () => {
  it("デプロイのrunを3値へ寄せる", () => {
    expect(toWebDeployState(null)).toBe("pending");
    expect(toWebDeployState({ status: "in_progress", conclusion: null })).toBe("pending");
    expect(toWebDeployState({ status: "completed", conclusion: "success" })).toBe("success");
    expect(toWebDeployState({ status: "completed", conclusion: "failure" })).toBe("failed");
  });
  const ok = { merged: true, isMainTip: true, webDeploy: "success", deliveredBuild: null, hasActiveRun: false } as const;
  it("すべて満たせば起動できる", () => {
    expect(checkIosDispatchable(ok)).toBeNull();
  });
  it("満たさない条件ごとに理由を返す", () => {
    expect(checkIosDispatchable({ ...ok, merged: false })).toBe("not_merged");
    expect(checkIosDispatchable({ ...ok, isMainTip: false })).toBe("not_main_tip");
    expect(checkIosDispatchable({ ...ok, webDeploy: "pending" })).toBe("deploy_not_succeeded");
    expect(checkIosDispatchable({ ...ok, deliveredBuild: 3 })).toBe("already_delivered");
    expect(checkIosDispatchable({ ...ok, hasActiveRun: true })).toBe("run_in_progress");
  });
});

describe("summarizeIosStages の時刻", () => {
  it("同じ段階のジョブ・ステップは最も早い開始と最も遅い終了へ畳む", () => {
    const stages = summarizeIosStages([
      {
        name: "build",
        status: "completed",
        conclusion: "success",
        started_at: "2026-09-30T14:00:00Z",
        completed_at: "2026-09-30T14:04:00Z",
      },
    ]);
    const build = stages.find((s) => s.key === "build");
    expect(build?.startedAt).toBe("2026-09-30T14:00:00Z");
    expect(build?.completedAt).toBe("2026-09-30T14:04:00Z");
    expect(stages.find((s) => s.key === "sign")?.startedAt).toBeNull();
  });
});

describe("iosDeliveryForReleases（#3800）", () => {
  it("リリースタグのコミットへ配布済みタグがあるリリースだけ、ビルド番号を返す", () => {
    const versionRefs = [
      { ref: "refs/tags/v1.0.0", sha: "aaa" },
      { ref: "refs/tags/v1.1.0", sha: "bbb" },
    ];
    const delivered = [
      { ref: "refs/tags/ios-testflight/7", sha: "aaa" },
      { ref: "refs/tags/ios-testflight/9", sha: "aaa" },
    ];
    const result = iosDeliveryForReleases(["v1.1.0", "v1.0.0", "v0.9.0"], versionRefs, delivered);
    expect(result.get("v1.0.0")).toBe(9);
    expect(result.has("v1.1.0")).toBe(false);
    expect(result.has("v0.9.0")).toBe(false);
  });
});

describe("iosFailuresForReleases（#3867）", () => {
  const versionRefs = [
    { ref: "refs/tags/v1.0.0", sha: "aaa" },
    { ref: "refs/tags/v1.1.0", sha: "bbb" },
  ];

  it("対応する最新の完了runが失敗したリリースだけ、失敗段階を返す", () => {
    const result = iosFailuresForReleases(["v1.0.0", "v1.1.0"], versionRefs, [
      { headSha: "aaa", status: "completed", conclusion: "failure", failedStage: "アップロード" },
      { headSha: "bbb", status: "completed", conclusion: "success", failedStage: null },
    ]);
    expect(result.get("v1.0.0")).toBe("アップロード");
    expect(result.has("v1.1.0")).toBe(false);
  });

  it("新しい成功runがあるときは、古い失敗runを表示しない", () => {
    const result = iosFailuresForReleases(["v1.0.0"], versionRefs, [
      { headSha: "aaa", status: "completed", conclusion: "success", failedStage: null },
      { headSha: "aaa", status: "completed", conclusion: "failure", failedStage: "署名" },
    ]);
    expect(result.has("v1.0.0")).toBe(false);
  });

  it("段階を特定できない失敗も返す", () => {
    const result = iosFailuresForReleases(["v1.0.0"], versionRefs, [
      { headSha: "aaa", status: "completed", conclusion: "cancelled", failedStage: null },
    ]);
    expect(result.get("v1.0.0")).toBeNull();
  });
});

describe("isIosDistributionPending", () => {
  it("配布が済んでいない状態だけ斜線の対象にする", () => {
    expect(isIosDistributionPending({ kind: "ready" })).toBe(true);
    expect(isIosDistributionPending({ kind: "failed", failedStage: null })).toBe(true);
    expect(isIosDistributionPending({ kind: "awaiting-web", failed: false })).toBe(true);
    expect(isIosDistributionPending({ kind: "running", stages: [] })).toBe(true);
  });

  it("配布済み・更新不要・判定できない版・読み込み前は対象にしない", () => {
    expect(isIosDistributionPending({ kind: "delivered", buildNumber: 3 })).toBe(false);
    expect(isIosDistributionPending({ kind: "not-needed" })).toBe(false);
    expect(isIosDistributionPending({ kind: "stale" })).toBe(false);
    expect(isIosDistributionPending(null)).toBe(false);
  });
});

describe("isIosDistributionRunning", () => {
  it("実行中だけtrue", () => {
    expect(isIosDistributionRunning({ kind: "running", stages: [] })).toBe(true);
  });
  it("実行中以外と読み込み前はfalse", () => {
    expect(isIosDistributionRunning({ kind: "ready" })).toBe(false);
    expect(isIosDistributionRunning({ kind: "failed", failedStage: null })).toBe(false);
    expect(isIosDistributionRunning({ kind: "awaiting-web", failed: false })).toBe(false);
    expect(isIosDistributionRunning({ kind: "delivered", buildNumber: 3 })).toBe(false);
    expect(isIosDistributionRunning(null)).toBe(false);
  });
});

describe("配布するかの判定中（#5980）", () => {
  const stages = (states: Partial<Record<IosStageStatus["key"], IosStageStatus["state"]>>): IosStageStatus[] =>
    (["detect", "sign", "build", "upload", "processing", "distribute"] as const).map((key) => ({
      key,
      label: key,
      state: states[key] ?? "unknown",
      startedAt: null,
      completedAt: null,
    }));

  it("後の段階が動き出すまでは判定中（順番待ち・判定中・更新不要で終わる直前）", () => {
    expect(isIosDistributionJudging(stages({}))).toBe(true);
    expect(isIosDistributionJudging(stages({ detect: "running" }))).toBe(true);
    expect(isIosDistributionJudging(stages({ detect: "success", upload: "skipped", distribute: "skipped" }))).toBe(true);
  });

  it("後の段階が待ちに入ったら配布中", () => {
    expect(isIosDistributionJudging(stages({ detect: "success", upload: "pending" }))).toBe(false);
  });

  it("判定中の見出しは灰色にする", () => {
    const headline = describeIosDistributionHeadline({ kind: "running", stages: stages({ detect: "running" }) }, null);
    expect(headline).toMatchObject({ tone: "idle", text: "更新の要否を判定中" });
  });

  it("順番待ちの新しいrunより、配布まで進んでいるrunを選ぶ", () => {
    const queued = { status: "queued", stages: stages({}) };
    const distributing = { status: "in_progress", stages: stages({ detect: "success", build: "running" }) };
    expect(findActiveIosRun([queued, distributing])).toBe(distributing);
    expect(findActiveIosRun([queued])).toBe(queued);
    expect(findActiveIosRun([{ status: "completed", stages: stages({}) }])).toBeUndefined();
  });
});

describe("describeIosDistributionHeadline（#4907）", () => {
  const stage = (key: IosStageStatus["key"], label: string, state: IosStageStatus["state"]): IosStageStatus => ({
    key,
    label,
    state,
    startedAt: null,
    completedAt: null,
  });

  it("失敗は止まった段階を見出しにし、実行の段階をそのままバーへ出す", () => {
    const stages = [stage("detect", "変更判定", "success"), stage("build", "ビルド", "failure")];
    const headline = describeIosDistributionHeadline({ kind: "failed", failedStage: "ビルド" }, stages);
    expect(headline).toEqual({ tone: "bad", text: "失敗：ビルドで停止", stages });
    expect(describeIosDistributionHeadline({ kind: "failed", failedStage: null }, null).text).toBe("iOS配布に失敗");
  });

  it("配布中は進んでいる段階と何段目かを出す", () => {
    const stages = [
      stage("detect", "変更判定", "success"),
      stage("sign", "署名", "success"),
      stage("build", "ビルド", "running"),
      stage("upload", "アップロード", "pending"),
    ];
    const headline = describeIosDistributionHeadline({ kind: "running", stages }, null);
    expect(headline.tone).toBe("run");
    expect(headline.text).toBe("配布中：ビルド（3/4）");
  });

  it("配布済み・更新不要は結果から段階を組み立てる", () => {
    const delivered = describeIosDistributionHeadline({ kind: "delivered", buildNumber: 142 }, null);
    expect(delivered.text).toBe("配布済み #142");
    expect(delivered.stages?.every((s) => s.state === "success")).toBe(true);
    const notNeeded = describeIosDistributionHeadline({ kind: "not-needed" }, null);
    expect(notNeeded.stages?.map((s) => s.state)).toEqual(["success", "skipped", "skipped", "skipped", "skipped", "skipped"]);
    expect(notNeeded.text).toBe("配布なし");
    expect(notNeeded.notDistributed).toBe(true);
    expect(delivered.notDistributed).toBeUndefined();
  });

  it("未配布・Web待ちはバーを出さない", () => {
    expect(describeIosDistributionHeadline({ kind: "ready" }, null)).toEqual({ tone: "idle", text: "iOS未配布", stages: null });
    expect(describeIosDistributionHeadline({ kind: "awaiting-web", failed: false }, null).stages).toBeNull();
  });

  it("行のアイコンを赤くするのは失敗のときだけ", () => {
    expect(isIosDistributionFailed({ kind: "failed", failedStage: null })).toBe(true);
    expect(isIosDistributionFailed({ kind: "running", stages: [] })).toBe(false);
    expect(isIosDistributionFailed(null)).toBe(false);
  });
});

describe("latestDeliveredBuildWithVersion", () => {
  const delivered = [
    { ref: "refs/tags/ios-testflight/57", sha: "aaa" },
    { ref: "refs/tags/ios-testflight/58", sha: "bbb" },
  ];

  it("最新の配布ビルドと同じコミットの版タグを返す", () => {
    const versions = [
      { ref: "refs/tags/v1.3.1", sha: "aaa" },
      { ref: "refs/tags/v1.3.2", sha: "bbb" },
    ];
    expect(latestDeliveredBuildWithVersion(delivered, versions)).toEqual({
      tag: "ios-testflight/58",
      buildNumber: 58,
      version: "v1.3.2",
    });
  });

  it("版タグが引けなければversionはnull、配布履歴が無ければnull", () => {
    expect(latestDeliveredBuildWithVersion(delivered, [])?.version).toBeNull();
    expect(latestDeliveredBuildWithVersion([], [])).toBeNull();
  });
});
