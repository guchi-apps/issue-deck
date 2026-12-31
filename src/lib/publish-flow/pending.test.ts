import { describe, expect, it } from "vitest";

import { publishScreenHref } from "@/lib/publish-flow/branch";
import {
  describeLiveVersion,
  publishPendingChanges,
  publishWaitingChanges,
  pullRequestTitleLookup,
  splitLiveReleaseGroups,
} from "@/lib/publish-flow/pending";
import { buildPublishPushPayload } from "@/lib/publish-flow/push";
import type { BranchFlowReleaseGroup, BranchFlowRepository } from "@/types/branch-flow";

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
      expect.objectContaining({ number: 12, title: "PR 12" }),
      expect.objectContaining({ number: 10, title: "PR 10" }),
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

describe("publishWaitingChanges（#6160）", () => {
  const change = (number: number, mergedAt: string) => ({ number, title: `PR ${number}`, mergedAt });
  const pending = [change(3, "2026-12-10T11:00:00Z"), change(2, "2026-12-10T09:00:00Z"), change(1, "2026-12-10T08:00:00Z")];
  const publication = {
    status: "running" as const,
    kind: "release" as const,
    startedAt: "2026-12-10T10:00:00Z",
    contents: { pullRequests: [1, 2], issues: [] },
    droppedPullRequests: [] as number[],
  };
  const numbers = (value: Parameters<typeof publishWaitingChanges>[1]) =>
    publishWaitingChanges(pending, value).map((c) => c.number);

  it("開始後にマージされ、対象に無いPRを出す", () => {
    expect(numbers(publication)).toEqual([3]);
    // 対象一覧ができる前でも、開始前にマージされたPRは今回の公開に入る
    expect(numbers({ ...publication, contents: { pullRequests: [], issues: [] } })).toEqual([3]);
  });

  it("公開から外したPRも出す", () => {
    expect(numbers({ ...publication, droppedPullRequests: [1] })).toEqual([3, 1]);
  });

  it("修正だけの公開はmainから作るので全件", () => {
    expect(numbers({ ...publication, kind: "hotfix", contents: { pullRequests: [], issues: [] } })).toEqual([3, 2, 1]);
  });

  it("公開作業中でなければ出さない", () => {
    expect(numbers(null)).toEqual([]);
    expect(numbers({ ...publication, status: "done" })).toEqual([]);
  });
});

describe("splitLiveReleaseGroups（#6160）", () => {
  const group = (key: string, version: string | null, mergedAt: string | null) =>
    ({ key, version, mergedAt, pullRequest: mergedAt ? { merged: true } : null }) as unknown as BranchFlowReleaseGroup;
  const groups = [group("next", null, null), group("b", "1.1.0", "2026-12-02"), group("a", "1.0.0", "2026-12-01")];

  it("いちばん新しい版を公開中にし、残りを過去にする", () => {
    const split = splitLiveReleaseGroups(groups, "1.1.0");
    expect(split.live?.key).toBe("b");
    expect(split.past.map((g) => g.key)).toEqual(["a"]);
  });

  it("本番の版が束より新しければ、束はすべて過去にする", () => {
    const split = splitLiveReleaseGroups(groups, "1.1.1");
    expect(split.live).toBeNull();
    expect(split.noWork).toBe(true);
    expect(split.past.map((g) => g.key)).toEqual(["b", "a"]);
  });
});

describe("describeLiveVersion（#6160）", () => {
  const publication = { status: "running" as const, merged: true, version: "1.1.0", rollbackTag: null };

  it("反映の確認中は注記する", () => {
    expect(describeLiveVersion({ version: "1.1.0", publication, deployFailed: false }).note).toBe("本番反映を確認中");
  });

  it("デプロイ失敗・切り戻しのときは公開中と言わない", () => {
    expect(describeLiveVersion({ version: "1.1.0", publication: null, deployFailed: true }).title).toBe("最新のバージョン");
    const rolledBack = { ...publication, rollbackTag: "v1.0.0" };
    expect(describeLiveVersion({ version: "1.1.0", publication: rolledBack, deployFailed: false }).note).toContain("v1.0.0");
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
    expect(payload.url).toBe(
      `${publishScreenHref("guchi-apps/issue-deck")}&checkflow=publish%3Aguchi-apps%2Fissue-deck`,
    );
    expect(payload.body).toBe("質問があります");
  });
});
