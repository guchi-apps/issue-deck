// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { WorkflowStatusSteps } from "@/components/dashboard/workflow-status-steps";
import type { IssueLabel } from "@/types/issue";

function labels(...names: string[]): IssueLabel[] {
  return names.map((name) => ({ name, color: "64748b", description: null }));
}

describe("WorkflowStatusSteps", () => {
  afterEach(() => {
    cleanup();
  });

  it("Project Statusが無い場合は何も表示しない", () => {
    const { container } = render(<WorkflowStatusSteps labels={labels("bug")} />);
    expect(container.firstChild).toBeNull();
  });

  it("現在ステップの名称と番号をスマホ向けキャプションに表示する", () => {
    render(<WorkflowStatusSteps labels={labels()} projectStatus="Implementation" />);
    expect(screen.getByText("実装（2/5）")).not.toBeNull();
  });

  // 確認待ちの文言はIssue詳細のタイトル欄のバッジが言う（#6021）
  it("確認待ちの文言は出さず、現在ステップの琥珀色で示す", () => {
    render(
      <WorkflowStatusSteps
        labels={labels("00.check-user", "01.check-merge")}
        projectStatus="Develop PR"
      />,
    );
    expect(screen.queryByText(/ユーザー確認待ち/)).toBeNull();
    expect(screen.getByText("レビュー（3/5）").className).toContain("amber");
  });

  it("計画の承認待ちでは「計画承認待ち」を言い直さない（#6021）", () => {
    render(
      <WorkflowStatusSteps
        labels={labels("00.check-user", "01.check-plan")}
        projectStatus="Planning"
      />,
    );
    expect(screen.queryByText(/計画承認待ち/)).toBeNull();
    expect(screen.queryByText(/計画を作成中/)).toBeNull();
  });

  it("showExecutionTarget=falseなら「DeskMiniで実行中」を出さない（#2057）", () => {
    render(
      <WorkflowStatusSteps
        labels={labels()}
        projectStatus="Implementation"
        executionTarget={{ host: "subpc", expectsActionsRun: false }}
        showExecutionTarget={false}
      />,
    );
    expect(screen.queryByText(/で実行中/)).toBeNull();
    expect(screen.getByText("実装（2/5）")).not.toBeNull();
  });

  it("既定では実行先を出す", () => {
    render(
      <WorkflowStatusSteps
        labels={labels()}
        projectStatus="Implementation"
        executionTarget={{ host: "subpc", expectsActionsRun: false }}
      />,
    );
    expect(screen.getAllByText(/で実行中/).length).toBeGreaterThan(0);
  });

  it("各ステップの円にaria-currentが付き、完了済みステップと現在ステップが判別できる", () => {
    render(<WorkflowStatusSteps labels={labels()} projectStatus="Develop PR" />);
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(5);
    expect(items[2].getAttribute("aria-current")).toBe("step");
    expect(items[0].getAttribute("aria-current")).toBeNull();
    expect(items[0].title).toBe("Planning");
  });

  /**
   * #2069。計画フェーズを通らずに実装へ入ったIssueで、1段目に済みのチェックを出すと、
   * 計画を立てて承認まで通したIssueと見分けが付かない。
   */
  it("planningSkipped=trueなら1段目をスキップとして描く（#2069）", () => {
    render(
      <WorkflowStatusSteps labels={labels()} projectStatus="Implementation" planningSkipped />,
    );
    const items = screen.getAllByRole("listitem");
    // 塗りつぶし（済み）にせず、破線の輪郭にする
    expect(items[0].className).toContain("border-dashed");
    expect(items[0].className).not.toContain("bg-primary");
    expect(items[0].getAttribute("aria-label")).toBe("計画スキップ");
    expect(items[0].title).toContain("計画フェーズを通らずに実装へ入りました");
    // PCの段のラベルと、段のラベルが出ないスマホ向けのキャプションの両方で言う
    expect(screen.getAllByText("計画スキップ")).toHaveLength(2);
    expect(screen.getByText("実装（2/5）")).not.toBeNull();
  });

  it("planningSkippedを渡さなければ従来どおり済みのチェックを出す（#2069）", () => {
    render(<WorkflowStatusSteps labels={labels()} projectStatus="Implementation" />);
    const items = screen.getAllByRole("listitem");
    expect(items[0].className).toContain("bg-primary");
    expect(items[0].className).not.toContain("border-dashed");
    expect(screen.queryByText("計画スキップ")).toBeNull();
  });

  it("まだ計画中（Planning）のIssueはスキップ表示にしない（#2069）", () => {
    render(<WorkflowStatusSteps labels={labels()} projectStatus="Planning" planningSkipped />);
    const items = screen.getAllByRole("listitem");
    expect(items[0].className).not.toContain("border-dashed");
    expect(screen.queryByText("計画スキップ")).toBeNull();
    expect(screen.getByText("計画（1/5）")).not.toBeNull();
  });

  it("スキップと実行先はキャプションで並べて出す（#2069）", () => {
    render(
      <WorkflowStatusSteps
        labels={labels()}
        projectStatus="Implementation"
        executionTarget={{ host: "subpc", expectsActionsRun: false }}
        planningSkipped
      />,
    );
    expect(screen.getByText("計画スキップ・DeskMiniで実行中")).not.toBeNull();
  });

  it("上段は5フェーズだけで、developへマージ・本番へマージは独立フェーズにならない（#4128）", () => {
    render(<WorkflowStatusSteps labels={labels()} projectStatus="Develop PR" />);
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    expect(screen.queryByText("developへマージ")).toBeNull();
    expect(screen.queryByText("本番へマージ")).toBeNull();
    expect(screen.getAllByText("レビュー").length).toBeGreaterThan(0);
  });

  it("DevelopとReleaseは「本番反映待ち」へ集約し、詳細状態で区別する（#4128）", () => {
    const { unmount } = render(<WorkflowStatusSteps labels={labels()} projectStatus="Develop" />);
    expect(screen.getByText("本番反映待ち（4/5）")).not.toBeNull();
    expect(screen.getByText("develop反映済み・本番リリース待ち")).not.toBeNull();
    unmount();
    render(<WorkflowStatusSteps labels={labels()} projectStatus="Release" />);
    expect(screen.getByText("本番反映待ち（4/5）")).not.toBeNull();
    expect(screen.getByText("本番リリース準備中")).not.toBeNull();
  });

  it("Doneは本番反映済みで「本番反映完了」を出す（#4128）", () => {
    render(<WorkflowStatusSteps labels={labels()} projectStatus="Done" />);
    expect(screen.getByText("本番反映済み（5/5）")).not.toBeNull();
    expect(screen.getByText("本番反映完了")).not.toBeNull();
  });

  it("Ready・Closedは本流ステップを出さない（#4128）", () => {
    expect(render(<WorkflowStatusSteps labels={labels()} projectStatus="Ready" />).container.firstChild).toBeNull();
    cleanup();
    expect(render(<WorkflowStatusSteps labels={labels()} projectStatus="Closed" />).container.firstChild).toBeNull();
  });
});

describe("公開済み・残作業（#6257）", () => {
  it("進捗がDevelopでも本番反映済みの段を指し、理由を出す", () => {
    render(<WorkflowStatusSteps labels={[]} projectStatus="Develop" releaseLeftover="interim" />);

    expect(screen.getByTestId("phase-detail").textContent).toBe(
      "本番反映済み：公開済み・残作業あり（途中PRのみ反映）",
    );
  });
});
