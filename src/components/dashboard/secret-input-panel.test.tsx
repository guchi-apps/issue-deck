// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { SecretInputPanel } from "@/components/dashboard/secret-input-panel";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import { SECRET_CANCELED_INSTRUCTION, SECRET_REGISTERED_INSTRUCTION, type SecretInputRequestView } from "@/lib/dispatch/secret-input";

function view(overrides: Partial<SecretInputRequestView> = {}): SecretInputRequestView {
  return {
    id: "req1",
    repositoryFullName: "guchi-apps/sample",
    issueNumber: 5,
    key: "SAMPLE_API_KEY",
    purpose: "サンプルAPIの呼び出し",
    opReference: "op://apps/sample/api-key",
    githubName: "SAMPLE_API_KEY",
    status: "waiting",
    failureMessage: null,
    canReplace: false,
    notify: "none",
    notifyFailure: null,
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function setup(
  request: SecretInputRequestView | SecretInputRequestView[],
  control = vi.fn().mockResolvedValue({ ok: true }),
) {
  const dispatch = { isSubmitting: false, secretInputs: [request].flat(), controlSecretInput: control } as unknown as DispatchStateHandle;
  render(<SecretInputPanel repositoryFullName="guchi-apps/sample" issueNumber={5} dispatch={dispatch} />);
  return control;
}

// jsdomに無い（Radixのチェックボックスが使う）
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

afterEach(cleanup);

it("縦並びのスクロール領域で潰れないよう、枠を縮ませない", () => {
  setup(view());
  expect(screen.getByTestId("secret-input-panel").classList.contains("shrink-0")).toBe(true);
});

it("登録先と送る1行を先に見せ、伏せ字で受け、置き換えに備えて値を残す", async () => {
  const control = setup(view());
  expect(screen.getByText("op://apps/sample/api-key")).toBeTruthy();
  expect(screen.getByTestId("secret-input-panel").textContent).toContain(SECRET_REGISTERED_INSTRUCTION);
  const input = screen.getByLabelText("SAMPLE_API_KEY") as HTMLInputElement;
  expect(input.type).toBe("password");
  fireEvent.change(input, { target: { value: "dummy-value" } });
  fireEvent.click(screen.getByRole("button", { name: "登録する" }));
  await waitFor(() =>
    expect(control).toHaveBeenCalledWith({ id: "req1", action: "submit", value: "dummy-value", replace: false }),
  );
  expect(input.value).toBe("dummy-value");
});

it("既に値があって止まったときだけ、置き換えを選べる", async () => {
  const control = setup(view({ status: "failed", failureMessage: "既に別の値が登録されています", canReplace: true }));
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.change(screen.getByLabelText("SAMPLE_API_KEY"), { target: { value: "dummy-value" } });
  fireEvent.click(screen.getByRole("button", { name: "登録する" }));
  await waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({ replace: true })));
});

it("登録中は入力欄を出さない", () => {
  setup(view({ status: "submitted" }));
  expect(screen.queryByLabelText("SAMPLE_API_KEY")).toBeNull();
});

it("連絡が見送られたら、値なしで送り直せる", async () => {
  const control = setup(view({ status: "registered", notify: "failed", notifyFailure: "セッションが作業中です" }));
  fireEvent.click(screen.getByRole("button", { name: "もう一度知らせる" }));
  await waitFor(() => expect(control).toHaveBeenCalledWith({ id: "req1", action: "notify" }));
});

it("別のIssueの依頼は出さない", () => {
  setup(view({ issueNumber: 6 }));
  expect(screen.queryByTestId("secret-input-panel")).toBeNull();
});

it("取り消しを知らせられなかったときは、送る1行を見せて送り直せる", async () => {
  const control = setup(view({ status: "canceled", notify: "failed", notifyFailure: "セッションが作業中です" }));
  expect(screen.queryByLabelText("SAMPLE_API_KEY")).toBeNull();
  expect(screen.getByTestId("secret-input-panel").textContent).toContain(SECRET_CANCELED_INSTRUCTION);
  fireEvent.click(screen.getByRole("button", { name: "もう一度知らせる" }));
  await waitFor(() => expect(control).toHaveBeenCalledWith({ id: "req1", action: "notify" }));
});

it("連絡済みの登録は、取り消しを知らせる文面と見出しに数えない", () => {
  setup([
    view({ id: "req1", status: "registered", notify: "sent" }),
    view({ id: "req2", key: "OTHER_KEY", status: "canceled", notify: "failed" }),
  ]);
  const text = screen.getByTestId("secret-input-panel").textContent;
  expect(text).toContain(SECRET_CANCELED_INSTRUCTION);
  expect(text).not.toContain(SECRET_REGISTERED_INSTRUCTION);
  expect(screen.getByRole("heading").textContent).toBe("秘密値の入力の依頼を取り消しました");
  expect(text).toContain("取り消しましたが、");
});

it("連絡済みの登録があっても、残り1件を取り消すと送る1行を見せる", () => {
  setup([view({ id: "req1", status: "registered", notify: "sent" }), view({ id: "req2", key: "OTHER_KEY" })]);
  expect(screen.getByTestId("secret-input-panel").textContent).toContain(SECRET_CANCELED_INSTRUCTION);
});
