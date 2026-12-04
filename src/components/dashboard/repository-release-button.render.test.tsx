// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RepositoryReleaseButton } from "@/components/dashboard/repository-release-button";

const requestRelease = vi.fn(async (...args: unknown[]) => (void args, { kind: "legacy" as const }));
let startMode: { mode: string; label?: string; block?: unknown; lastCreationFailure?: string } | null = { mode: "legacy", label: "未対応" };
vi.mock("@/lib/release-request", () => ({
  requestReleaseStart: (repo: string, options: { bumpKind?: unknown; allowFailedDeploy?: boolean }) =>
    requestRelease(repo, options.bumpKind, options.allowFailedDeploy ?? false),
  newRequestKey: () => "rc-test-key-1234",
}));
vi.mock("@/hooks/use-release-start-mode", () => ({ useReleaseStartMode: () => startMode }));

afterEach(() => {
  cleanup();
  requestRelease.mockClear();
  startMode = { mode: "legacy", label: "未対応" };
});

describe("本番デプロイ失敗中の修正リリース", () => {
  it("確認チェック後だけ明示的な上書きで起動できる", async () => {
    render(
      <RepositoryReleaseButton
        repositoryFullName="guchi-apps/issue-deck"
        isPending={false}
        blockedReason="deploy-failed"
        onTriggered={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "修正リリース" }));
    // 例外操作の説明文は残し、ダイアログの説明として関連付ける（#5855）
    expect(screen.getByRole("alertdialog").getAttribute("aria-describedby")).toBeTruthy();
    const action = screen.getByRole("button", { name: "起動する" });
    expect(action.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(action.hasAttribute("disabled")).toBe(false);
    fireEvent.click(action);
    expect(requestRelease).toHaveBeenCalledWith("guchi-apps/issue-deck", undefined, true);
  });
});

describe("リリース準備の状態（#4421）", () => {
  it("準備中は灰色の「リリース準備中」で案内を出すが、確認チェック後は起動できる", () => {
    startMode = { mode: "candidate" };
    render(
      <RepositoryReleaseButton
        repositoryFullName="o/r"
        isPending={false}
        blockedReason="release-preparing"
        onTriggered={() => {}}
      />,
    );
    expect(screen.getByText(/操作せずお待ちください/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "リリース準備中" }));
    const action = screen.getByRole("button", { name: "本番公開を開始する" });
    expect(action.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(action);
    expect(requestRelease).toHaveBeenCalledWith("o/r", undefined, false);
  });

  it("準備失敗のときは待機中と案内せず、帯からの再開へ誘導する", () => {
    render(
      <RepositoryReleaseButton
        repositoryFullName="o/r"
        isPending={false}
        blockedReason="preparation-failed"
        onTriggered={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "準備に失敗" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("お待ちください");
    expect(screen.getByText(/「再開」してください/)).toBeTruthy();
  });
});

describe("開始方式（#4604）", () => {
  const base = { repositoryFullName: "o/r", isPending: false, onTriggered: () => {} };

  it("取得中は操作できず、取得後に新方式の説明で確認する", () => {
    startMode = null;
    const { rerender } = render(<RepositoryReleaseButton {...base} />);
    const button = screen.getByRole("button", { name: "開始方式を確認中" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(screen.queryByText("修正リリースを起動しますか？")).toBeNull();
    expect(requestRelease).not.toHaveBeenCalled();
    startMode = { mode: "candidate" };
    rerender(<RepositoryReleaseButton {...base} />);
    fireEvent.click(screen.getByRole("button", { name: "本番公開を開始" }));
    expect(screen.getByText("本番公開を開始しますか？")).toBeTruthy();
  });

  it("新方式に対応したrepoでは「本番公開を開始」と出し、上げ幅の選択を出さない", () => {
    startMode = { mode: "candidate" };
    render(<RepositoryReleaseButton {...base} />);
    fireEvent.click(screen.getByRole("button", { name: /本番公開を開始/ }));
    expect(screen.getByText("本番公開を開始しますか？")).toBeTruthy();
    expect(screen.queryByText(/上げ幅/)).toBeNull();
    // 通常の本番公開には説明文を出さない（#5855）
    expect(screen.getByRole("alertdialog").hasAttribute("aria-describedby")).toBe(false);
    expect(screen.queryByText(/公開承認になります/)).toBeNull();
  });

  it("判定できないrepoでは押せず、理由を出す", () => {
    startMode = { mode: "unknown", label: "判定できません" };
    render(<RepositoryReleaseButton {...base} />);
    expect((screen.getByRole("button", { name: /本番公開を開始/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("判定できません")).toBeTruthy();
  });

  it("未対応repoは旧方式へ落とさず、押せずに更新手順を出す（#4623）", () => {
    startMode = { mode: "legacy", label: "callerを更新してください" };
    render(<RepositoryReleaseButton {...base} />);
    expect((screen.getByRole("button", { name: /本番公開を開始/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("callerを更新してください")).toBeTruthy();
    expect(requestRelease).not.toHaveBeenCalled();
  });
});

describe("送信中でも閉じられる（#5514）", () => {
  it("候補作成の送信中に「閉じる」でモーダルを閉じられ、処理は続く", async () => {
    startMode = { mode: "candidate" };
    requestRelease.mockImplementationOnce(() => new Promise(() => {}));
    render(<RepositoryReleaseButton repositoryFullName="o/r" isPending={false} onTriggered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "本番公開を開始" }));
    fireEvent.click(screen.getByRole("button", { name: "本番公開を開始する" }));
    expect(await screen.findByTestId("release-start-pending")).toBeTruthy();
    const close = screen.getByRole("button", { name: "閉じる" });
    expect(close.hasAttribute("disabled")).toBe(false);
    fireEvent.click(close);
    expect(screen.queryByTestId("release-start-pending")).toBeNull();
    expect(screen.getByRole("button", { name: "起動中..." }).hasAttribute("disabled")).toBe(true);
  });
});

describe("進捗カードとの重複を出さない（#5782）", () => {
  const base = { repositoryFullName: "o/r", onTriggered: () => {}, progressCandidateLabel: "RC-102" };
  const block = (kind: string, label = "RC-102") => ({
    mode: "blocked",
    block: { candidateId: "c1", label, sequence: 102, prNumber: null, phase: "creating", statusLabel: "作成中", kind, reason: "理由", facts: [], unconfirmed: [], cancellable: true },
  });

  it("同じ候補が順調に進んでいる間は、ボタンも黄色い枠も出さない", () => {
    startMode = block("in_progress");
    const { container } = render(<RepositoryReleaseButton {...base} isPending />);
    expect(container.textContent).toBe("");
  });

  it("起動直後の「リリース起動中…」と、一括の「リリース中」も重ねない", () => {
    startMode = { mode: "candidate" };
    expect(render(<RepositoryReleaseButton {...base} isPending />).container.textContent).toBe("");
    cleanup();
    expect(render(<RepositoryReleaseButton {...base} isPending={false} blockedReason="release-in-progress" />).container.textContent).toBe("");
  });

  it.each([
    ["inconsistent", "RC-102"],
    ["production_stopped", "RC-102"],
    ["in_progress", "RC-101"],
  ])("%s（%s）は従来どおり理由を出す", (kind, label) => {
    startMode = block(kind, label);
    render(<RepositoryReleaseButton {...base} isPending={false} />);
    expect(screen.getByTestId("release-block-notice")).toBeTruthy();
  });

  it("前回の作成失敗と、進捗カードが出ない画面は従来どおり出す", () => {
    startMode = { mode: "candidate", lastCreationFailure: "候補の作成に失敗しました" };
    render(<RepositoryReleaseButton {...base} isPending />);
    expect(screen.getByTestId("release-creation-failure")).toBeTruthy();
    cleanup();
    startMode = block("in_progress");
    render(<RepositoryReleaseButton {...base} progressCandidateLabel={null} isPending={false} />);
    expect(screen.getByTestId("release-block-notice")).toBeTruthy();
  });
});
