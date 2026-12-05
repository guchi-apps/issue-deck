import { describe, expect, it } from "vitest";

import { publishScreenHref } from "@/lib/publish-flow/branch";
import { publishPendingChanges, pullRequestTitleLookup } from "@/lib/publish-flow/pending";
import { buildPublishPushPayload } from "@/lib/publish-flow/push";
import type { BranchFlowRepository } from "@/types/branch-flow";

type Pr = { number: number; title: string; merged: boolean; baseRef: string; headRef: string };

function lane(pullRequests: Pr[]) {
  return { pullRequests } as unknown as BranchFlowRepository["activeLanes"][number];
}

function repository(groups: { key: string; mergedAt: string | null; lanes: Pr[][] }[], active: Pr[][] = []) {
  return {
    activeLanes: active.map(lane),
    releaseGroups: groups.map((group) => ({ ...group, lanes: group.lanes.map(lane) })),
  } as unknown as BranchFlowRepository;
}

const pr = (number: number, extra: Partial<Pr> = {}): Pr => ({
  number,
  title: `PR ${number}`,
  merged: true,
  baseRef: "develop",
  headRef: `issue-${number}`,
  ...extra,
});

describe("publishPendingChanges（#5715）", () => {
  it("mainへ届いていない束の、developへマージ済みの作業PRだけを新しい順に拾う", () => {
    const repo = repository([
      { key: "next", mergedAt: null, lanes: [[pr(10)], [pr(12)], [pr(11, { merged: false })]] },
      { key: "release-3", mergedAt: "2026-11-01T00:00:00Z", lanes: [[pr(5)]] },
    ]);
    expect(publishPendingChanges(repo)).toEqual([
      { number: 12, title: "PR 12" },
      { number: 10, title: "PR 10" },
    ]);
  });

  it("版上げ・リリース・mainへ直接入った束は数えない", () => {
    const repo = repository([
      {
        key: "next",
        mergedAt: null,
        lanes: [[pr(20, { headRef: "release/v1.2.0" })], [pr(21, { baseRef: "main", headRef: "release/3" })], [pr(22)]],
      },
      { key: "merged-to-main", mergedAt: null, lanes: [[pr(30)]] },
    ]);
    expect(publishPendingChanges(repo).map((c) => c.number)).toEqual([22]);
  });

  it("同じPRが2つのレーンに出ても1件にする", () => {
    const repo = repository([{ key: "next", mergedAt: null, lanes: [[pr(7)], [pr(7)]] }]);
    expect(publishPendingChanges(repo)).toHaveLength(1);
  });
});

describe("pullRequestTitleLookup", () => {
  it("作業中と束の両方からタイトルを引き、無ければnull", () => {
    const lookup = pullRequestTitleLookup(repository([{ key: "a", mergedAt: "x", lanes: [[pr(3)]] }], [[pr(4)]]));
    expect(lookup(3)).toBe("PR 3");
    expect(lookup(4)).toBe("PR 4");
    expect(lookup(99)).toBeNull();
  });
});

describe("公開画面への遷移（#5715）", () => {
  it("PC・スマホの両方で公開画面を開き、そのリポジトリを開いた状態にする", () => {
    expect(publishScreenHref("guchi-apps/issue-deck")).toBe(
      "/dashboard?pane=flow&mscreen=flow&flowrepo=guchi-apps%2Fissue-deck",
    );
  });

  it("通知はそのリポジトリの公開画面へ飛ぶ", () => {
    const payload = buildPublishPushPayload({
      repositoryFullName: "guchi-apps/issue-deck",
      publicationId: "p1",
      kind: "your_turn",
      version: "1.2.0",
      reason: "質問があります\n詳細",
    });
    expect(payload.url).toBe(publishScreenHref("guchi-apps/issue-deck"));
    expect(payload.body).toBe("質問があります");
  });
});
