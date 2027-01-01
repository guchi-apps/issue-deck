import { describe, expect, it } from "vitest";

import { isCheckUserNoticeShownInStatus, isGenericBlockedGuidance, resolveCheckUserGuidance } from "@/lib/github/check-user-guidance";

describe("resolveCheckUserGuidance", () => {
  it("理由ラベルが読めなければnull（従来どおりの表示へ戻す）", () => {
    expect(resolveCheckUserGuidance({ reason: null, placement: "status" })).toBeNull();
  });

  it("計画の承認は、上部からは承認欄への移動を出す", () => {
    const guidance = resolveCheckUserGuidance({ reason: "plan", placement: "status" });
    expect(guidance?.heading).toBe("計画の承認が必要です");
    expect(guidance?.action).toEqual({ kind: "scroll", target: "approval", direction: "down" });
    expect(guidance?.buttons).toContain("コメント欄の「承認」");
    expect(guidance?.agentState).toBe("待機中");
  });

  it("承認カードの中では移動ボタンを出さず、押すボタン名だけを添える", () => {
    const guidance = resolveCheckUserGuidance({ reason: "plan", placement: "approval" });
    expect(guidance?.action).toBeNull();
    expect(guidance?.buttons).toContain("下の「承認」");
  });

  /**
   * #2061: 計画の承認・修正を画面から送れるようになったので、行き先はRemote Controlではなく
   * 同じ画面の計画パネル。ここを直さないと、アプリで承認できることが画面から読み取れない。
   */
  it("計画への返事を画面から送れるなら、計画パネルへ送る", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "plan",
      placement: "status",
      sessionWaitingInput: true,
      localSession: true,
      sessionAlive: true,
      remoteControlUrl: "https://claude.ai/remote/abc",
      planDecisionPending: true,
    });
    expect(guidance?.action).toEqual({ kind: "scroll", target: "plan", direction: "down" });
    expect(guidance?.buttons).toContain("承認して実装へ進む");
    expect(guidance?.description).not.toContain("Remote Control");
  });

  /** コメント欄の承認カードから見ても、目的地は上部のパネル（同じ場所ではない） */
  it("承認カードの中からでも、計画パネルへの移動ボタンを出す", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "plan",
      placement: "approval",
      planDecisionPending: true,
    });
    expect(guidance?.action).toEqual({ kind: "scroll", target: "plan", direction: "up" });
  });

  /** マージは待っているものが別（GitHub側の操作）。計画パネルへ送ってはいけない */
  it("マージ待ちは、計画の返事待ちがあっても対応PRへ送る", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "merge",
      placement: "status",
      planDecisionPending: true,
    });
    expect(guidance?.action).toEqual({ kind: "scroll", target: "pull-requests", direction: "down" });
  });

  it("マージは対応PRのセクションへ送る", () => {
    const guidance = resolveCheckUserGuidance({ reason: "merge", placement: "status" });
    expect(guidance?.action).toEqual({ kind: "scroll", target: "pull-requests", direction: "down" });
    // 移動先の対応PRの行にあるボタン名をそのまま書く（#3333。マージはPR詳細で行う）
    expect(guidance?.buttons).toContain("「PR詳細でマージ・修正依頼」");
  });

  /**
   * #2914。マージ待ちの操作一式（マージボタン・レビュー本文・修正依頼欄）を対応PRの
   * セクションへ寄せたので、**コメント欄の承認カードは目的地ではなくなった。**
   */
  it("承認カードの中からでも、マージは対応PRへ送る（#2914）", () => {
    const guidance = resolveCheckUserGuidance({ reason: "merge", placement: "approval" });
    expect(guidance?.action).toEqual({
      kind: "scroll",
      target: "pull-requests",
      direction: "up",
    });
  });

  /**
   * 対応PRの行が無いIssueだけは、従来どおり承認カード自身が目的地になる。
   *
   * **そこでは画面のどこにもマージボタンが無い**（`IssuePullRequestList`は行が0件だと
   * `null`を返す）ので、「下の『マージ』を押します」と案内してはいけない（PR #2918のレビュー）。
   */
  it("対応PRのセクションが無ければ、承認カードの中では移動ボタンを出さない（#2914）", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "merge",
      placement: "approval",
      hasPullRequestSection: false,
    });
    expect(guidance?.action).toBeNull();
    expect(guidance?.buttons).toContain("GitHub上で");
    expect(guidance?.buttons).not.toContain("下の「マージ」");
  });

  it("対応PRが無ければ、マージが必要とは言わず自動マージを止めていると案内する（#6414）", () => {
    for (const placement of ["status", "approval"] as const) {
      const guidance = resolveCheckUserGuidance({ reason: "merge", placement, hasPullRequestSection: false });
      expect(guidance?.heading).toBe("developへの自動マージを止めています");
      expect(guidance?.badgeText).toBe("自動マージ停止中");
    }
    expect(resolveCheckUserGuidance({ reason: "merge", placement: "status" })?.badgeText).toBeUndefined();
  });

  it("対応PRのセクションが無いときは、押しても何も起きない移動先を出さない", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "merge",
      placement: "status",
      hasPullRequestSection: false,
    });
    expect(guidance?.action).toEqual({ kind: "scroll", target: "approval", direction: "down" });
  });

  it("セッションが入力待ちのときはRemote Controlへ寄せる", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "input",
      placement: "status",
      sessionWaitingInput: true,
      remoteControlUrl: "https://claude.ai/code/session_abc",
    });
    expect(guidance?.action).toEqual({
      kind: "remote-control",
      url: "https://claude.ai/code/session_abc",
    });
    expect(guidance?.description).toContain("Remote Control");
  });

  it("入力待ちでもRemote ControlのURLが無ければ、案内のある承認欄へ送る", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "input",
      placement: "status",
      sessionWaitingInput: true,
      remoteControlUrl: null,
    });
    expect(guidance?.action).toEqual({ kind: "scroll", target: "approval", direction: "down" });
  });

  it("Codexの入力待ちは端末から答える案内にする", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "input",
      placement: "status",
      sessionWaitingInput: true,
      implementationAgent: "codex",
    });
    expect(guidance?.description).toContain("端末から答えてください");
    expect(guidance?.description).not.toContain("Remote Control");
    expect(guidance?.buttons).not.toContain("Remote Control");
    expect(guidance?.action).toBeNull();
  });

  // マージはGitHub側の操作なので、`11.local`のセッションが入力待ちでも画面から実行できる
  it("入力待ちでもマージだけはRemote Controlへ寄せない", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "merge",
      placement: "status",
      sessionWaitingInput: true,
      remoteControlUrl: "https://claude.ai/code/session_abc",
    });
    expect(guidance?.action).toEqual({ kind: "scroll", target: "pull-requests", direction: "down" });
  });

  // #1810。取得前の`sessions`は`[]`で、`sessionWaitingInput`は必ずfalseになる。そのまま
  // 描くと承認欄へ送る案内を出してからRemote Controlの案内へ書き換わる
  it("セッションの状態が届いていない間は、どちらの案内も出さない", () => {
    expect(
      resolveCheckUserGuidance({
        reason: "input",
        placement: "status",
        sessionWaitingInput: false,
        sessionStatePending: true,
      }),
    ).toBeNull();
  });

  it("セッションの状態が届けば、入力待ちの案内へ切り替わる", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "input",
      placement: "status",
      sessionWaitingInput: true,
      remoteControlUrl: "https://claude.ai/code/session_abc",
      sessionStatePending: false,
    });
    expect(guidance?.action).toEqual({
      kind: "remote-control",
      url: "https://claude.ai/code/session_abc",
    });
  });

  it("停止・回答済みは、待機中と区別できる状態を出す", () => {
    expect(resolveCheckUserGuidance({ reason: "blocked", placement: "status" })?.agentState).toBe(
      "停止中",
    );
    expect(
      resolveCheckUserGuidance({ reason: "answered", placement: "status" })?.agentState,
    ).toBe("待っていません");
  });

  /**
   * #1903。ローカルセッションが担当しているIssueでは、入力待ちで止まっていなくても
   * コメント欄はセッションへ届かない。「内容がエージェントへ渡ります」と言わせない。
   */
  it("ローカルが担当しているときは、エージェントへ渡ると案内しない", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "input",
      placement: "status",
      localSession: true,
      sessionAlive: true,
      remoteControlUrl: "https://claude.ai/code/session_abc",
    });
    expect(guidance?.buttons).not.toContain("エージェントへ渡ります");
    expect(guidance?.buttons).toContain("セッションには届かず");
    expect(guidance?.action).toEqual({
      kind: "remote-control",
      url: "https://claude.ai/code/session_abc",
    });
  });

  it("セッションが動いていなければ、起こし直しを促し承認欄へ送る", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "plan",
      placement: "status",
      localSession: true,
      sessionAlive: false,
      remoteControlUrl: null,
    });
    expect(guidance?.buttons).toContain("動いていません");
    expect(guidance?.action).toEqual({ kind: "scroll", target: "approval", direction: "down" });
  });

  it("ローカルでも、回答済みは「確認待ちを外す」を押すことだけを言う", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "answered",
      placement: "approval",
      localSession: true,
      sessionAlive: true,
    });
    expect(guidance?.buttons).toContain("「確認待ちを外す」");
    expect(guidance?.action).toBeNull();
  });

  // マージはGitHub側の操作なので、ローカルが担当していても画面から実行できる
  it("ローカルが担当していてもマージだけは従来どおり対応PRへ送る", () => {
    const guidance = resolveCheckUserGuidance({
      reason: "merge",
      placement: "status",
      localSession: true,
      sessionAlive: true,
    });
    expect(guidance?.action).toEqual({ kind: "scroll", target: "pull-requests", direction: "down" });
    expect(guidance?.buttons).toContain("「PR詳細でマージ・修正依頼」");
  });

  /**
   * #3144: 停止パネルが「続け方の指示が必要です」としか言わず、PRのCIが落ちていることが読み取れな
   * かった。差し替えるのは`blocked`だけで、リンクは`action`ではなく`cause`に持たせる
   * （`action`を対応PRへ向けると`IssueStatusCard`がパネルごと隠す・#2924）。
   */
  describe("止まっているPRが原因のとき（#3144）", () => {
    const stop = {
      number: 148,
      kind: "ci" as const,
      htmlUrl: "https://github.com/o/r/pull/148",
    };

    it("blockedの見出しと説明を、原因を名指しした文言に差し替える", () => {
      const guidance = resolveCheckUserGuidance({
        reason: "blocked",
        placement: "status",
        pullRequestStop: stop,
      });
      expect(guidance?.heading).toBe("PR #148 のCIが失敗して止まっています");
      expect(guidance?.description).toContain("CIが通らないため");
      expect(guidance?.agentState).toBe("停止中");
      expect(guidance?.cause).toMatchObject({
        kind: "ci",
        linkLabel: "CIの実行結果を開く",
        linkHref: "https://github.com/o/r/pull/148/checks",
        canJumpToPullRequest: true,
        jumpDirection: "down",
      });
    });

    it("行き先（action）は従来のまま承認欄で、対応PRへ向けない", () => {
      const guidance = resolveCheckUserGuidance({
        reason: "blocked",
        placement: "status",
        pullRequestStop: stop,
      });
      expect(guidance?.action).toEqual({ kind: "scroll", target: "approval", direction: "down" });
    });

    it("ローカルセッションが担当していても差し替える（Remote Controlの案内は残す）", () => {
      const guidance = resolveCheckUserGuidance({
        reason: "blocked",
        placement: "status",
        localSession: true,
        sessionAlive: true,
        remoteControlUrl: "https://claude.ai/code/session_abc",
        pullRequestStop: stop,
      });
      expect(guidance?.heading).toBe("PR #148 のCIが失敗して止まっています");
      expect(guidance?.action).toEqual({
        kind: "remote-control",
        url: "https://claude.ai/code/session_abc",
      });
    });

    it("コンフリクト・レビュー失敗も、それぞれの見出しとリンク先になる", () => {
      const conflict = resolveCheckUserGuidance({
        reason: "blocked",
        placement: "status",
        pullRequestStop: { ...stop, kind: "conflict" },
      });
      expect(conflict?.heading).toBe("PR #148 がコンフリクトして止まっています");
      expect(conflict?.cause?.linkHref).toBe("https://github.com/o/r/pull/148");

      const review = resolveCheckUserGuidance({
        reason: "blocked",
        placement: "status",
        pullRequestStop: { ...stop, kind: "review" },
      });
      expect(review?.heading).toBe("PR #148 のClaudeレビューが失敗して止まっています");
      expect(review?.cause?.linkHref).toBe("https://github.com/o/r/pull/148/checks");
    });

    it("対応PRの行が描かれていなければ移動ボタンは出さず、承認カードからは上向きにする", () => {
      const noSection = resolveCheckUserGuidance({
        reason: "blocked",
        placement: "status",
        hasPullRequestSection: false,
        pullRequestStop: stop,
      });
      expect(noSection?.cause?.canJumpToPullRequest).toBe(false);

      const fromApproval = resolveCheckUserGuidance({
        reason: "blocked",
        placement: "approval",
        pullRequestStop: stop,
      });
      expect(fromApproval?.cause?.jumpDirection).toBe("up");
    });

    it("PRのURLを持たない材料ではリンクを出さない", () => {
      const guidance = resolveCheckUserGuidance({
        reason: "blocked",
        placement: "status",
        pullRequestStop: { ...stop, htmlUrl: null },
      });
      expect(guidance?.cause?.linkHref).toBeNull();
    });

    it("blocked以外の理由と、生きているプロンプトへの案内は差し替えない", () => {
      for (const reason of ["merge", "plan", "input", "answered"] as const) {
        const guidance = resolveCheckUserGuidance({
          reason,
          placement: "status",
          pullRequestStop: stop,
        });
        expect(guidance?.cause).toBeNull();
        expect(guidance?.heading).not.toContain("PR #148");
      }
      const waiting = resolveCheckUserGuidance({
        reason: "blocked",
        placement: "status",
        sessionWaitingInput: true,
        pullRequestStop: stop,
      });
      expect(waiting?.cause).toBeNull();
      expect(waiting?.heading).toBe("続け方の指示が必要です");
    });

    it("止まっているPRが無ければ従来の文言のまま", () => {
      const guidance = resolveCheckUserGuidance({
        reason: "blocked",
        placement: "status",
        pullRequestStop: null,
      });
      expect(guidance?.heading).toBe("続け方の指示が必要です");
      expect(guidance?.cause).toBeNull();
    });
  });
});

describe("原因の分からない停止の案内は出さない（#6829）", () => {
  it("blockedの汎用の案内は隠し、コマンドの許可待ちは隠さない", () => {
    const generic = resolveCheckUserGuidance({ reason: "blocked", placement: "status" })!;
    expect(isGenericBlockedGuidance(generic)).toBe(true);
    expect(isCheckUserNoticeShownInStatus(generic)).toBe(false);
    const command = resolveCheckUserGuidance({ reason: "blocked", placement: "status", commandApprovalPending: true })!;
    expect(isGenericBlockedGuidance(command)).toBe(false);
  });
});
