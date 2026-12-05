import { describe, expect, it } from "vitest";

import {
  isPendingPullRequestDeployStatus,
  resolvePullRequestDeployStatus,
  type DeployTargetPullRequest,
  type MainMergedPullRequest,
} from "@/lib/pull-request-deploy";
import type { BranchFlowDeployRun } from "@/types/branch-flow";

const NOW = new Date("2026-08-16T12:00:00Z").getTime();

function target(overrides: Partial<DeployTargetPullRequest> = {}): DeployTargetPullRequest {
  return {
    number: 42,
    title: "PR詳細に本番デプロイ状況を表示する",
    baseRef: "develop",
    merged: true,
    mergedAt: "2026-08-16T10:00:00Z",
    ...overrides,
  };
}

function release(overrides: Partial<MainMergedPullRequest> = {}): MainMergedPullRequest {
  const mergedAt = overrides.mergedAt ?? "2026-08-16T11:00:00Z";
  return {
    number: 100,
    title: "v4.1.0をmainへリリースする",
    headRef: "release-main/v4.1.0",
    // 既定は凍結時刻＝マージ時刻。「開いている間にdevelopへ入った作業」を扱うテストだけ
    // `createdAt`を明示して窓を作る（#2489）
    createdAt: mergedAt,
    mergedAt,
    ...overrides,
  };
}

function deployRun(overrides: Partial<BranchFlowDeployRun> = {}): BranchFlowDeployRun {
  return {
    id: 1,
    status: "completed",
    conclusion: "success",
    runAttempt: 1,
    htmlUrl: "https://github.com/guchi-apps/issue-deck/actions/runs/1",
    createdAt: "2026-08-16T11:01:00Z",
    event: "push",
    ...overrides,
  };
}

describe("resolvePullRequestDeployStatus", () => {
  it("未マージのPRは判定しない（nullを返す）", () => {
    expect(
      resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
        pullRequest: target({ merged: false, mergedAt: null }),
        releases: [release()],
        deployRun: deployRun(),
        now: NOW,
      }),
    ).toBeNull();
  });

  it("developへマージ済みで、まだ運んだリリースが無ければdevelop-only", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target({ mergedAt: "2026-08-16T11:30:00Z" }),
      releases: [release()],
      deployRun: deployRun(),
      now: NOW,
    });
    expect(status).toEqual({
      kind: "develop-only",
      version: null,
      releasePullRequestNumber: null,
      deployRunUrl: null,
    });
  });

  // #2704。back-merge（`main`の内容へ`develop`を揃え直すPR）は、コミットがdevelopにしか
  // 無いのに中身はすべてmainにある。運び手が見つからないだけで「本番未反映」と言わない
  it("developの中身がmainに入りきっていれば、運び手が無くてもdeployed（版は出さない）", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target({ mergedAt: "2026-08-16T11:30:00Z" }),
      releases: [release()],
      deployRun: deployRun(),
      developContentInMain: true,
      now: NOW,
    });
    expect(status).toEqual({
      kind: "deployed",
      version: null,
      releasePullRequestNumber: null,
      deployRunUrl: null,
    });
  });

  it("マージ後の最初のリリースが運び、そのデプロイが成功していればdeployed（版とログURL付き）", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target(),
      releases: [
        release({ number: 90, title: "v4.0.0をmainへリリースする", mergedAt: "2026-08-16T09:00:00Z" }),
        release(),
      ],
      deployRun: deployRun(),
      now: NOW,
    });
    expect(status).toEqual({
      kind: "deployed",
      version: "4.1.0",
      releasePullRequestNumber: 100,
      deployRunUrl: "https://github.com/guchi-apps/issue-deck/actions/runs/1",
    });
  });

  // #2489。リリースPRは作成時点で内容を凍結している（#2117）ので、開いている間にdevelopへ
  // 入った作業はその版には乗らない。マージ時刻で比べていたころは「本番反映」と出ていた
  it("リリースPRが開いている間にdevelopへ入ったPRは、その版で運ばれたと判定しない", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target({ mergedAt: "2026-08-16T10:30:00Z" }),
      releases: [
        release({ createdAt: "2026-08-16T10:00:00Z", mergedAt: "2026-08-16T11:00:00Z" }),
      ],
      deployRun: deployRun(),
      now: NOW,
    });
    expect(status).toMatchObject({ kind: "develop-only", version: null });
  });

  it("headがdevelopのリリースPRは、従来どおりマージ時刻で運び手を決める", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target({ mergedAt: "2026-08-16T10:30:00Z" }),
      releases: [
        release({
          headRef: "develop",
          createdAt: "2026-08-16T10:00:00Z",
          mergedAt: "2026-08-16T11:00:00Z",
        }),
      ],
      deployRun: deployRun(),
      now: NOW,
    });
    expect(status).toMatchObject({ kind: "deployed", version: "4.1.0" });
  });

  it("デプロイが実行中ならrunning", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target(),
      releases: [release()],
      deployRun: deployRun({ status: "in_progress", conclusion: null }),
      now: NOW,
    });
    expect(status?.kind).toBe("running");
    expect(status?.version).toBe("4.1.0");
  });

  it("デプロイが失敗していればfailed（mainには入っているが本番には出ていない）", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target(),
      releases: [release()],
      deployRun: deployRun({ conclusion: "failure" }),
      now: NOW,
    });
    expect(status?.kind).toBe("failed");
  });

  it("リリースのマージより後の実行がまだ現れていなければwaiting", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target(),
      releases: [release({ mergedAt: "2026-08-16T11:55:00Z" })],
      deployRun: deployRun({ createdAt: "2026-08-16T09:00:00Z" }),
      now: NOW,
    });
    expect(status).toEqual({
      kind: "waiting",
      version: "4.1.0",
      releasePullRequestNumber: 100,
      deployRunUrl: null,
    });
  });

  it("待ち続けて15分を過ぎたら判定を諦める（deploy.ymlがpushで走らないリポジトリ）", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target(),
      releases: [release({ mergedAt: "2026-08-16T11:00:00Z" })],
      deployRun: deployRun({ createdAt: "2026-08-16T09:00:00Z" }),
      now: NOW,
    });
    expect(status).toBeNull();
  });

  it("後続のリリースが既に出ている古いPRは、最新の実行を見ずにdeployedとする", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target({ mergedAt: "2026-08-15T10:00:00Z" }),
      releases: [
        release({ number: 90, title: "v4.0.0をmainへリリースする", mergedAt: "2026-08-15T12:00:00Z" }),
        release(),
      ],
      // 最新の実行は失敗しているが、このPRはその前の版で本番へ出ている
      deployRun: deployRun({ conclusion: "failure" }),
      now: NOW,
    });
    expect(status).toEqual({
      kind: "deployed",
      version: "4.0.0",
      releasePullRequestNumber: 90,
      deployRunUrl: null,
    });
  });

  it("mainをbaseとするPR（リリースPR自身）は、自分のマージをmain到達として扱う", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target({
        number: 100,
        title: "v4.1.0をmainへリリースする",
        baseRef: "main",
        mergedAt: "2026-08-16T11:00:00Z",
      }),
      releases: [release()],
      deployRun: deployRun(),
      now: NOW,
    });
    expect(status).toEqual({
      kind: "deployed",
      version: "4.1.0",
      releasePullRequestNumber: 100,
      deployRunUrl: "https://github.com/guchi-apps/issue-deck/actions/runs/1",
    });
  });

  it("deploy.ymlの実行を1件も取れないリポジトリでは判定しない", () => {
    expect(
      resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
        pullRequest: target(),
        releases: [release()],
        deployRun: null,
        now: NOW,
      }),
    ).toBeNull();
  });

  it("mainへのマージを1件も取れていない場合は、develop止まりと言い切らない", () => {
    expect(
      resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
        pullRequest: target(),
        releases: [],
        deployRun: deployRun(),
        now: NOW,
      }),
    ).toBeNull();
  });

  it("バージョンを読み取れないタイトルのリリースでも状態は返す", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target(),
      releases: [release({ title: "本番へ反映する" })],
      deployRun: deployRun(),
      now: NOW,
    });
    expect(status?.kind).toBe("deployed");
    expect(status?.version).toBeNull();
  });
});

describe("isPendingPullRequestDeployStatus", () => {
  it("デプロイ待ち・デプロイ中だけ追いかける", () => {
    const base = { version: null, releasePullRequestNumber: null, deployRunUrl: null };
    expect(isPendingPullRequestDeployStatus({ kind: "waiting", ...base })).toBe(true);
    expect(isPendingPullRequestDeployStatus({ kind: "running", ...base })).toBe(true);
    expect(isPendingPullRequestDeployStatus({ kind: "deployed", ...base })).toBe(false);
    expect(isPendingPullRequestDeployStatus({ kind: "failed", ...base })).toBe(false);
    expect(isPendingPullRequestDeployStatus({ kind: "develop-only", ...base })).toBe(false);
    expect(isPendingPullRequestDeployStatus(null)).toBe(false);
  });
});

describe("新方式の公開PRを運び手として扱う（#5901）", () => {
  it("通常公開は作成時刻で凍結し、それより後にdevelopへ入った作業は運ばない", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target({ mergedAt: "2026-08-16T10:50:00Z" }),
      releases: [
        release({ title: "リリース: release/5", headRef: "release/5", createdAt: "2026-08-16T10:30:00Z", mergedAt: "2026-08-16T11:00:00Z" }),
      ],
      deployRun: deployRun(),
      now: NOW,
    });
    expect(status?.kind).toBe("develop-only");
  });

  it("hotfixの公開はdevelopの作業の運び手にしない", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target({ mergedAt: "2026-08-16T10:00:00Z" }),
      releases: [
        release({ title: "本番の修正: release/6", headRef: "release/6", createdAt: "2026-08-16T10:30:00Z", mergedAt: "2026-08-16T11:00:00Z" }),
      ],
      deployRun: deployRun(),
      now: NOW,
    });
    expect(status?.kind).toBe("develop-only");
  });

  it("通常公開の作成前にdevelopへ入った作業は、その公開が運ぶ", () => {
    const status = resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target({ mergedAt: "2026-08-16T10:00:00Z" }),
      releases: [
        release({ number: 200, title: "リリース: release/5", headRef: "release/5", createdAt: "2026-08-16T10:30:00Z", mergedAt: "2026-08-16T11:00:00Z" }),
      ],
      deployRun: deployRun(),
      now: NOW,
    });
    expect(status).toMatchObject({ kind: "deployed", releasePullRequestNumber: 200 });
  });
});

describe("新方式の公開の版と、公開から外した変更（#5922）", () => {
  const publish = release({ number: 200, title: "リリース: release/5", headRef: "release/5", createdAt: "2026-08-16T10:30:00Z", mergedAt: "2026-08-16T11:00:00Z" });
  const next = release({ number: 201, title: "リリース: release/6", headRef: "release/6", createdAt: "2026-08-16T11:30:00Z", mergedAt: "2026-08-16T11:40:00Z" });
  const publications = [
    { pullRequestNumber: 200, version: "4.2.0", droppedPullRequests: [42] },
    { pullRequestNumber: 201, version: "4.3.0", droppedPullRequests: [] },
  ];
  const resolve = (input: Partial<Parameters<typeof resolvePullRequestDeployStatus>[0]>) =>
    resolvePullRequestDeployStatus({
      repositoryFullName: "guchi-apps/issue-deck",
      pullRequest: target(),
      releases: [publish],
      publications,
      deployRun: deployRun(),
      now: NOW,
      ...input,
    });

  it("タイトルに版が無い公開PRは、公開の記録の版を出す", () => {
    expect(resolve({ pullRequest: target({ number: 43 }) })).toMatchObject({ kind: "deployed", version: "4.2.0" });
  });

  it("公開から外した変更は、中身がmainに揃っていても本番反映にしない", () => {
    expect(resolve({ developContentInMain: true })?.kind).toBe("develop-only");
  });

  it("developへ戻した後に凍結した公開が運ぶ", () => {
    const developPullRequests = [{ title: "公開で外した変更をdevelopへ戻す（release/5）", mergedAt: "2026-08-16T11:10:00Z" }];
    expect(resolve({ releases: [publish, next], developPullRequests, deployRun: deployRun({ createdAt: "2026-08-16T11:41:00Z" }) })).toMatchObject({ version: "4.3.0", releasePullRequestNumber: 201 });
  });

  it("戻した記録が無いまま次の公開が出ていれば、どちらとも言わない", () => {
    expect(resolve({ releases: [publish, next] })).toBeNull();
  });
});
