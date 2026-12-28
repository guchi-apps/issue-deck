// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CloseIssueDialog, closeTargetCommentBody } from "@/components/dashboard/close-issue-dialog";
import type { Issue } from "@/types/issue";

const issue = {
  number: 128,
  title: "並び順を変える",
  repositoryFullName: "example/app",
  labels: [],
} as unknown as Issue;

const fetchMock = vi.fn();
const onOpenChange = vi.fn();

let rerender: (ui: React.ReactElement) => void;

const dialog = (open: boolean, target: Issue = issue) => (
  <CloseIssueDialog
    open={open}
    onOpenChange={onOpenChange}
    issue={target}
    onIssueUpdated={vi.fn()}
    onCommentCreated={vi.fn()}
  />
);

function requests() {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    body: JSON.parse(init.body),
  }));
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockImplementation(async () => Response.json({ issue, comment: { id: 1 } }));
  ({ rerender } = render(dialog(true)));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const submit = () => screen.getByRole("button", { name: "クローズする" }) as HTMLButtonElement;

it("開いた直後は完了が選ばれていて、そのまま閉じられる", async () => {
  fireEvent.click(submit());
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(requests()).toHaveLength(1);
  expect(requests()[0].body).toMatchObject({ state: "closed", stateReason: "completed" });
  expect(requests()[0].body.closeReasonLabel).toBeUndefined();
});

it("対応しないは内訳を選ぶまで押せない", async () => {
  fireEvent.click(screen.getByRole("radio", { name: /^対応しない/ }));
  expect(submit().disabled).toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: /^不要になった/ }));
  fireEvent.click(submit());
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(requests()[0].body).toMatchObject({
    stateReason: "not_planned",
    closeReasonLabel: "95.Close: obsolete",
  });
});

it("確認しないは手作業Issueだけに出て、内訳なしで理由ラベルを送る", async () => {
  expect(screen.queryByRole("radio", { name: /^確認しない/ })).toBeNull();
  rerender(dialog(true, { ...issue, labels: [{ name: "71.manual-step" }] } as unknown as Issue));
  fireEvent.click(screen.getByRole("radio", { name: /^確認しない/ }));
  fireEvent.click(submit());
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(requests()[0].body).toMatchObject({
    stateReason: "not_planned",
    closeReasonLabel: "98.Close: unverified",
  });
});

it("別で対応の対応先はコメントに残し、クローズに失敗して押し直しても二重に投稿しない", async () => {
  fireEvent.click(screen.getByRole("radio", { name: /^別で対応/ }));
  fireEvent.click(screen.getByRole("radio", { name: /^重複している/ }));
  fireEvent.change(screen.getByLabelText("対応先（任意）"), { target: { value: "123" } });
  let closeAttempts = 0;
  fetchMock.mockImplementation(async (_url, init) => {
    if (init.method === "PATCH" && ++closeAttempts === 1) {
      return Response.json({ error: "x" }, { status: 500 });
    }
    return Response.json({ issue, comment: { id: 1 } });
  });
  fireEvent.click(submit());
  await waitFor(() => expect(closeAttempts).toBe(1));
  await waitFor(() => expect(submit().disabled).toBe(false));
  expect(onOpenChange).not.toHaveBeenCalled();
  fireEvent.click(submit());
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  const comments = requests().filter((r) => r.url.includes("comments"));
  expect(comments).toHaveLength(1);
  expect(comments[0].body.body).toContain("対応先: #123");
});

it("クローズに失敗して開き直し、同じ対応先で送っても二重に投稿しない", async () => {
  let closeAttempts = 0;
  fetchMock.mockImplementation(async (_url, init) => {
    if (init.method === "PATCH" && ++closeAttempts === 1) {
      return Response.json({ error: "x" }, { status: 500 });
    }
    return Response.json({ issue, comment: { id: 1 } });
  });
  const fill = () => {
    fireEvent.click(screen.getByRole("radio", { name: /^別で対応/ }));
    fireEvent.click(screen.getByRole("radio", { name: /^重複している/ }));
    fireEvent.change(screen.getByLabelText("対応先（任意）"), { target: { value: "123" } });
  };
  const comments = () => requests().filter((r) => r.url.includes("comments"));
  fill();
  fireEvent.click(submit());
  await waitFor(() => expect(closeAttempts).toBe(1));
  await waitFor(() => expect(submit().disabled).toBe(false));

  rerender(dialog(false));
  rerender(dialog(true));
  fill();
  fireEvent.click(submit());
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(comments()).toHaveLength(1);

  // クローズできた後は忘れる（再openしてもう一度閉じるときは投稿する）
  rerender(dialog(false));
  rerender(dialog(true));
  fill();
  fireEvent.click(submit());
  await waitFor(() => expect(comments()).toHaveLength(2));
});

it("対応先が空ならコメントしない", () => {
  expect(closeTargetCommentBody("  ")).toBeNull();
  expect(closeTargetCommentBody("example/app#5")).toContain("対応先: example/app#5");
});
