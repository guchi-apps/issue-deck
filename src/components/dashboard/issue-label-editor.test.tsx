// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { IssueLabelEditor } from "@/components/dashboard/issue-label-editor";
import type { Issue, IssueLabel } from "@/types/issue";

const updateIssue = vi.fn();

vi.mock("@/hooks/use-issue-mutations", () => ({
  useIssueMutations: () => ({ updateIssue, isSubmitting: false, error: null, setError: vi.fn() }),
}));

const label = (name: string): IssueLabel => ({ name, color: "#888888", description: null });
const repoLabels = ["00.check-user", "11.local", "50.feature", "62.design"].map(label);

function buildIssue(names: string[]) {
  return {
    id: "1",
    number: 5924,
    repositoryFullName: "guchi-apps/issue-deck",
    labels: names.map(label),
  } as Issue;
}

function renderEditor(names: string[]) {
  const onIssueUpdated = vi.fn();
  const element = (current: string[]) => (
    <IssueLabelEditor
      issue={buildIssue(current)}
      repoLabels={repoLabels}
      isLoading={false}
      onIssueUpdated={onIssueUpdated}
    />
  );
  const { rerender } = render(element(names));
  fireEvent.click(screen.getByRole("button", { name: "ラベルを変更" }));
  return { onIssueUpdated, setLabels: (next: string[]) => rerender(element(next)) };
}

const row = (name: string) => screen.getByRole("checkbox", { name });
const submitButton = () => screen.queryByRole("button", { name: "変更する" });

describe("IssueLabelEditor（#5924）", () => {
  afterEach(() => {
    cleanup();
    updateIssue.mockReset();
  });

  it("付いているラベルにチェックが付き、変更がある間だけ「変更する」を出す", () => {
    renderEditor(["11.local"]);
    expect(row("11.local").getAttribute("aria-checked")).toBe("true");
    expect(row("50.feature").getAttribute("aria-checked")).toBe("false");
    expect(submitButton()).toBeNull();

    fireEvent.click(row("50.feature"));
    expect(submitButton()).not.toBeNull();
    fireEvent.click(row("50.feature"));
    expect(submitButton()).toBeNull();
    expect(updateIssue).not.toHaveBeenCalled();
  });

  it("複数の付け外しを1回の更新で反映し、開いている間に増えたラベルは残す", async () => {
    const updated = buildIssue([]);
    updateIssue.mockResolvedValue(updated);
    const { onIssueUpdated, setLabels } = renderEditor(["00.check-user", "11.local"]);

    fireEvent.click(row("00.check-user"));
    fireEvent.click(row("50.feature"));
    setLabels(["00.check-user", "11.local", "62.design"]);
    fireEvent.click(submitButton()!);

    expect(updateIssue).toHaveBeenCalledTimes(1);
    expect(updateIssue.mock.calls[0][0].labels).toEqual(["11.local", "62.design", "50.feature"]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onIssueUpdated).toHaveBeenCalledWith(updated);
  });

  it.each(["キャンセル", "閉じる"])("「%s」は反映せずに閉じ、開き直すと元の状態", (name) => {
    renderEditor(["11.local"]);
    fireEvent.click(row("11.local"));
    fireEvent.click(screen.getByRole("button", { name }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(updateIssue).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "ラベルを変更" }));
    expect(row("11.local").getAttribute("aria-checked")).toBe("true");
  });

  it("保存に失敗したら閉じずに選択を残す", async () => {
    updateIssue.mockResolvedValue(null);
    renderEditor([]);
    fireEvent.click(row("50.feature"));
    fireEvent.click(submitButton()!);
    await waitFor(() => expect(updateIssue).toHaveBeenCalled());
    expect(row("50.feature").getAttribute("aria-checked")).toBe("true");
  });
});
