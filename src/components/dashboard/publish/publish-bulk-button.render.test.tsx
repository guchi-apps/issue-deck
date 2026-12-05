// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PublishBulkButton } from "@/components/dashboard/publish/publish-bulk-button";
import type { BranchFlowRepository } from "@/types/branch-flow";

// 行ごとの公開の状態と未公開件数をテストから差し替える
const statuses = new Map<string, string>();
// 旧方式のまま（新方式へ切り替えていない）リポジトリ
const legacy = new Set<string>();
const startPublications = vi.fn(async (targets: { repositoryFullName: string }[]) => {
  void targets;
  return [];
});

vi.mock("@/hooks/use-publish-flow", () => ({
  usePublishFlow: (name: string) => {
    const status = statuses.get(name);
    if (legacy.has(name)) return { hidesLegacy: false, loadState: "ready", view: { enabled: false, publication: null } };
    return { hidesLegacy: true, loadState: "ready", view: { publication: status ? { status } : null } };
  },
  startPublications: (targets: { repositoryFullName: string }[]) => startPublications(targets),
}));
vi.mock("@/lib/publish-flow/branch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/publish-flow/branch")>()),
  supportsPublishFlow: () => true,
}));
vi.mock("@/lib/publish-flow/pending", () => ({
  publishPendingChanges: () => [{ number: 1, title: "変更" }],
}));

afterEach(() => {
  cleanup();
  statuses.clear();
  legacy.clear();
  startPublications.mockClear();
  vi.restoreAllMocks();
});

const repository = (name: string) => ({ repositoryFullName: name, deviceBuild: null, branchesLoaded: true }) as unknown as BranchFlowRepository;
const checkbox = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name: `${name}を公開する` });

function openWithBothSelected() {
  const repositories = [repository("o/a"), repository("o/b")];
  const view = render(<PublishBulkButton repositories={repositories} />);
  fireEvent.click(screen.getByRole("button", { name: "まとめて公開" }));
  fireEvent.click(checkbox("o/a"));
  fireEvent.click(checkbox("o/b"));
  return { ...view, repositories };
}

function confirmPublish() {
  const dialog = screen.getByRole("alertdialog", { name: "1件を公開しますか？" });
  fireEvent.click(within(dialog).getByRole("button", { name: "公開する" }));
}

describe("PublishBulkButton（#5743）", () => {
  it("選択後に選べなくなった行は送信対象から外し、選べる状態に戻っても未選択のまま", () => {
    const { rerender, repositories } = openWithBothSelected();

    statuses.set("o/a", "running");
    rerender(<PublishBulkButton repositories={[...repositories]} />);
    expect(checkbox("o/a").checked).toBe(false);
    expect(screen.getByRole("button", { name: "選んだ1件を公開する" })).toBeTruthy();

    statuses.delete("o/a");
    rerender(<PublishBulkButton repositories={[...repositories]} />);
    expect(checkbox("o/a").checked).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "選んだ1件を公開する" }));
    confirmPublish();
    expect(startPublications).toHaveBeenCalledWith([{ repositoryFullName: "o/b", bump: null }]);
  });

  it("確認モーダルでキャンセルすると送信せず、選択を残す（#5908）", () => {
    openWithBothSelected();
    fireEvent.click(screen.getByRole("button", { name: "選んだ2件を公開する" }));
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(startPublications).not.toHaveBeenCalled();
    expect(checkbox("o/a").checked).toBe(true);
  });

  it("確認モーダルを開いている間に外れた行は送らない（#5908）", () => {
    const { rerender, repositories } = openWithBothSelected();
    fireEvent.click(screen.getByRole("button", { name: "選んだ2件を公開する" }));

    statuses.set("o/a", "running");
    rerender(<PublishBulkButton repositories={[...repositories]} />);
    confirmPublish();
    expect(startPublications).toHaveBeenCalledWith([{ repositoryFullName: "o/b", bump: null }]);
  });

  it("一覧から消えたリポジトリは送信しない", () => {
    const { rerender, repositories } = openWithBothSelected();

    rerender(<PublishBulkButton repositories={[repositories[1]]} />);

    fireEvent.click(screen.getByRole("button", { name: "選んだ1件を公開する" }));
    confirmPublish();
    expect(startPublications).toHaveBeenCalledWith([{ repositoryFullName: "o/b", bump: null }]);
  });

  it("旧方式のままのリポジトリも行を消さず、選べない理由と切り替え先を出す（#5856）", () => {
    legacy.add("o/a");
    render(<PublishBulkButton repositories={[repository("o/a")]} />);
    fireEvent.click(screen.getByRole("button", { name: "まとめて公開" }));

    expect(checkbox("o/a").disabled).toBe(true);
    expect(screen.getByText("未公開 1件")).toBeTruthy();
    expect(screen.getByText(/旧方式のリリースを使っているため選べません/)).toBeTruthy();
    const link = screen.getByRole<HTMLAnchorElement>("link", { name: "aの公開画面" });
    expect(link.getAttribute("href")).toContain("flowrepo=o%2Fa");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "選んだ0件を公開する" }).disabled).toBe(true);
  });
});
