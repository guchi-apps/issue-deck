// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { SecretInputLink, SecretSettingsContext } from "@/components/dashboard/secret-input-link";
import { SecretsSection } from "@/components/dashboard/settings/secrets-section";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import type { SecretInputRequestView } from "@/lib/dispatch/secret-input";

const view = (overrides: Partial<SecretInputRequestView> = {}): SecretInputRequestView => ({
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
});

const handle = (secretInputs: SecretInputRequestView[], isLoaded = true) =>
  ({ isSubmitting: false, isLoaded, secretInputs, controlSecretInput: vi.fn() }) as unknown as DispatchStateHandle;

const navigation = { focus: null, openSecretSettings: vi.fn(), openIssue: vi.fn() };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("Issue詳細のカードは入力欄を置かず、設定の該当の枠を開く", () => {
  render(
    <SecretSettingsContext.Provider value={navigation}>
      <SecretInputLink repositoryFullName="guchi-apps/sample" issueNumber={5} dispatch={handle([view()])} />
    </SecretSettingsContext.Provider>,
  );
  expect(screen.queryByPlaceholderText("値を貼り付け")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "設定で登録する" }));
  expect(navigation.openSecretSettings).toHaveBeenCalledWith({
    repositoryFullName: "guchi-apps/sample",
    issueNumber: 5,
  });
});

it("設定の区分は依頼をIssueごとに並べ、枠からIssueを開ける", () => {
  render(
    <SecretSettingsContext.Provider value={navigation}>
      <SecretsSection dispatch={handle([view(), view({ id: "req2", issueNumber: 6, key: "OTHER_KEY" })])} />
    </SecretSettingsContext.Provider>,
  );
  expect(screen.getAllByTestId("secret-input-panel")).toHaveLength(2);
  fireEvent.click(screen.getAllByRole("button", { name: "Issueを開く" })[1]);
  expect(navigation.openIssue).toHaveBeenCalledWith(expect.objectContaining({ issueNumber: 6 }));
});

it("取得が終わるまで「依頼はありません」を出さない", () => {
  const { rerender } = render(<SecretsSection dispatch={handle([], false)} />);
  expect(screen.queryByText("依頼中の秘密値はありません。")).toBeNull();
  rerender(<SecretsSection dispatch={handle([])} />);
  expect(screen.getByText("依頼中の秘密値はありません。")).toBeTruthy();
});
