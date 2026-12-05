import { describe, expect, it } from "vitest";

import type { DispatchJobView } from "@/lib/dispatch/dispatch-job";
import {
  describeAgentModelText,
  describeOffHostRelease,
  describeReleaseActionsStage,
  selectOffHostReleases,
  selectReleaseJobRows,
  selectRowsForRelease,
  type ActiveReleaseView,
  type DispatchReleaseState,
} from "@/lib/dispatch/release-activity-rows";

function job(overrides: Partial<DispatchJobView>): DispatchJobView {
  return {
    id: "job-1",
    repositoryFullName: "guchi-apps/issue-deck",
    kind: "RELEASE_REVIEW",
    status: "RUNNING",
    agent: "claude",
    claudeModel: "opus",
    targetHost: "subpc",
    prNumber: 5831,
    createdAt: "2026-12-02T00:00:00.000Z",
    claimedAt: null,
    startedAt: "2026-12-02T00:01:00.000Z",
    ...overrides,
  } as DispatchJobView;
}

const publication: ActiveReleaseView = {
  id: "pub-1",
  repositoryFullName: "guchi-apps/issue-deck",
  label: "公開 #31",
  source: "publication",
  status: "running",
  statusLabel: "進行中",
  step: "check",
  note: null,
  pullRequestNumber: 5831,
  checks: [],
};

const releases: DispatchReleaseState = { active: [publication], fixJobs: {} };

describe("selectReleaseJobRows", () => {
  it("全体レビューは担当のモデルを文字で出し、公開の呼び名を添える", () => {
    const [row] = selectReleaseJobRows([job({})], releases);
    expect(row).toMatchObject({
      title: "issue-deck 公開 #31",
      stage: "全体レビュー",
      agent: "claude",
      assignee: "Claude Opus 5.5",
      host: "subpc",
      since: "2026-12-02T00:01:00.000Z",
    });
    expect(selectRowsForRelease(publication, [row])).toHaveLength(1);
  });

  it("統合ビルドはAIなし", () => {
    const [row] = selectReleaseJobRows([job({ kind: "RELEASE_VERIFY" })], releases);
    expect(row).toMatchObject({ stage: "統合ビルド", agent: null, assignee: "AIなし" });
  });

  it.each(["drop", "reapply", "salvage"])("gitだけの修正（%s）はAIなし", (mode) => {
    const [row] = selectReleaseJobRows([job({ kind: "RELEASE_FIX", claudeModel: "sonnet" })], {
      active: [],
      fixJobs: { "job-1": { mode, releaseLabel: "公開 #30" } },
    });
    expect(row).toMatchObject({ agent: null, assignee: "AIなし", title: "issue-deck 公開 #30" });
  });

  it("AIを使う修正は、ランナーと同じく対象外の指定をopusとして出す", () => {
    const [row] = selectReleaseJobRows([job({ kind: "RELEASE_FIX", claudeModel: "haiku" })], {
      active: [],
      fixJobs: { "job-1": { mode: "merge", releaseLabel: "公開 #31" } },
    });
    expect(row).toMatchObject({ stage: "mainの取り込み", assignee: "Claude Opus 5.5" });
  });

  it("公開の記録が引けないジョブもPR番号で出す", () => {
    const [row] = selectReleaseJobRows([job({ prNumber: 42, status: "QUEUED" })], releases);
    expect(row).toMatchObject({ title: "issue-deck PR #42", queued: true });
  });

  it("旧方式の候補には同じリポジトリのジョブを載せる", () => {
    const rows = selectReleaseJobRows([job({})], { active: [], fixJobs: {} });
    const candidate: ActiveReleaseView = {
      ...publication,
      source: "candidate",
      step: null,
      pullRequestNumber: null,
    };
    expect(selectRowsForRelease(candidate, rows)).toHaveLength(1);
  });

  it("終わったジョブと、ほかの種別は出さない", () => {
    expect(
      selectReleaseJobRows([job({ status: "SUCCEEDED" }), job({ kind: "PR_REVIEW" })], releases),
    ).toEqual([]);
  });
});

describe("describeAgentModelText", () => {
  it("転記のモデルIDも短い呼び名にする", () => {
    expect(describeAgentModelText("claude", "claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
  });

  it("指定が無ければエージェント名だけ", () => {
    expect(describeAgentModelText("claude", null)).toBe("Claude Code");
  });
});

describe("公開の工程", () => {
  it("版上げと本番反映はGitHub Actionsの工程として出す", () => {
    expect(describeReleaseActionsStage({ ...publication, step: "release" })).toBe("本番反映中");
    expect(describeReleaseActionsStage(publication)).toBeNull();
  });
});

describe("ホスト以外の本番リリース", () => {
  const rows = selectReleaseJobRows([job({})], { active: [], fixJobs: {} });
  const candidate: ActiveReleaseView = {
    ...publication,
    source: "candidate",
    step: null,
    pullRequestNumber: null,
  };

  it("ホストのジョブで伝わる進行中は出さない", () => {
    expect(selectOffHostReleases([candidate], rows)).toEqual([]);
    expect(selectOffHostReleases([candidate], [])).toEqual([candidate]);
  });

  // 旧方式の候補には同じリポジトリの別のジョブが紐づく（#5934）
  it("あなたの番はジョブがあっても残し、理由を出す", () => {
    const waiting: ActiveReleaseView = {
      ...candidate,
      status: "your_turn",
      statusLabel: "自動公開が停止",
      note: "CIが失敗しました",
    };
    expect(selectOffHostReleases([waiting], rows)).toEqual([waiting]);
    expect(describeOffHostRelease(waiting).detail).toBe(
      "あなたの番・自動公開が停止・CIが失敗しました",
    );
  });

  it("本番反映はGitHub Actions、ほかの工程は工程名を出す", () => {
    expect(describeOffHostRelease({ ...publication, step: "release" })).toEqual({
      title: `issue-deck ${publication.label}　本番反映中`,
      detail: "GitHub Actions・AIなし",
    });
    expect(describeOffHostRelease({ ...publication, step: "check", note: null }).detail).toBe(
      "点検中",
    );
  });
});
