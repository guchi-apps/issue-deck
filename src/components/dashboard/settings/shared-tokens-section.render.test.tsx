// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SharedTokensSection } from "@/components/dashboard/settings/shared-tokens-section";
import type { SharedToken } from "@/types/shared-token";

const deleteSharedToken = vi.fn().mockResolvedValue(true);
const mutations = {
  createSharedToken: vi.fn().mockResolvedValue({ generatedValue: "generated-once" }),
  revealSharedToken: vi.fn().mockResolvedValue(null),
  updateSharedToken: vi.fn().mockResolvedValue(true),
  checkUsage: vi.fn().mockResolvedValue(true),
  checkingId: null,
  deleteSharedToken,
  isSubmitting: false,
  error: null,
};

vi.mock("@/hooks/use-shared-tokens", () => ({
  useSharedTokenMutations: () => mutations,
}));

const token: SharedToken = {
  id: "t1",
  name: "EXTERNAL_API_TOKEN",
  description: null,
  sourceReference: null,
  expectedConsumers: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  lastUsedAt: null,
  consumers: [],
  lastReadAt: null,
  inspection: null,
};

const inspected = {
  checkedAt: "2026-12-01T00:00:00.000Z",
  references: [],
  incompleteReason: null,
  purpose: "app-aがapp-bを呼ぶ鍵",
};

function renderSection(data: SharedToken[] = [token], onChanged = vi.fn()) {
  const result = render(<SharedTokensSection data={data} isLoading={false} error={null} onChanged={onChanged} />);
  // 一覧・登録フォームは「管理」で開くモーダルの中にある（#6272）
  fireEvent.click(screen.getByRole("button", { name: "管理" }));
  return result;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SharedTokensSection", () => {
  it("削除アイコンを押しても確認前は削除せず、確認ダイアログを出す", () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "EXTERNAL_API_TOKENを削除" }));
    expect(screen.getByText("トークンを削除しますか？")).toBeTruthy();
    expect(deleteSharedToken).not.toHaveBeenCalled();
  });

  it("キャンセルでは削除しない", async () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "EXTERNAL_API_TOKENを削除" }));
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    await waitFor(() => expect(screen.queryByText("トークンを削除しますか？")).toBeNull());
    expect(deleteSharedToken).not.toHaveBeenCalled();
  });

  it("「削除する」で初めて削除する", async () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "EXTERNAL_API_TOKENを削除" }));
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await waitFor(() => expect(deleteSharedToken).toHaveBeenCalledWith("t1"));
  });

  it("値を空欄のまま登録すると値なしで送り、生成された値を1回表示する", async () => {
    renderSection();
    fireEvent.change(screen.getByLabelText("トークン名"), { target: { value: "NEW_TOKEN" } });
    fireEvent.click(screen.getByRole("button", { name: "登録（値を自動生成）" }));
    await waitFor(() =>
      expect(mutations.createSharedToken).toHaveBeenCalledWith({
        name: "NEW_TOKEN",
        value: null,
        description: null,
        sourceReference: null,
      }),
    );
    expect((await screen.findByLabelText("自動生成した値") as HTMLInputElement).value).toBe("generated-once");
    fireEvent.click(screen.getAllByRole("button", { name: "閉じる" }).at(-1)!);
    expect(screen.queryByLabelText("自動生成した値")).toBeNull();
  });

  it("想定される利用元に無い利用元を「想定外」と表示する（#4998）", () => {
    renderSection([{ ...token, consumers: ["aide", "hermes-agent"], expectedConsumers: ["aide", "myroom"] }]);
    expect(screen.getByText("想定外: hermes-agent")).toBeTruthy();
    expect(screen.queryByText("想定外: aide")).toBeNull();
  });

  it("説明・参照先・想定される利用元を編集して保存する（#6294）", async () => {
    const onChanged = vi.fn();
    renderSection([token], onChanged);
    // 編集は行を押して開く詳細にある
    fireEvent.click(screen.getByRole("button", { name: /EXTERNAL_API_TOKEN/, expanded: false }));
    expect(screen.getByText("未設定（想定外の取得を通知しません）")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "EXTERNAL_API_TOKENを編集" }));
    fireEvent.change(screen.getByLabelText("説明"), { target: { value: " 外部APIの鍵 " } });
    fireEvent.change(screen.getByLabelText(/想定される利用元（カンマ区切り/), { target: { value: "Aide, myroom" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(mutations.updateSharedToken).toHaveBeenCalledWith("t1", {
        description: "外部APIの鍵",
        sourceReference: null,
        expectedConsumers: ["aide", "myroom"],
      }),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("参照も取得も無いトークンを削除候補にし、削除の確認に根拠を出す（#6294）", () => {
    renderSection([{ ...token, inspection: inspected }]);
    expect(screen.getByText("削除候補", { selector: "[data-slot=badge]" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "EXTERNAL_API_TOKENを削除" }));
    expect(screen.getByText("判定: 削除候補")).toBeTruthy();
    expect(screen.getByText(/コード内の参照: なし/)).toBeTruthy();
  });

  it("説明が空ならAIの推定を印付きで出し、押すと説明へ保存する（#6294）", async () => {
    renderSection([{ ...token, inspection: inspected }]);
    expect(screen.getByText("AI推定")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /EXTERNAL_API_TOKEN/, expanded: false }));
    fireEvent.click(screen.getByRole("button", { name: "この説明を使う" }));
    await waitFor(() =>
      expect(mutations.updateSharedToken).toHaveBeenCalledWith("t1", { description: inspected.purpose }),
    );
  });

  it("「使用状況をチェック」で全件のチェックを始める（#6294）", async () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "使用状況をチェック" }));
    await waitFor(() => expect(mutations.checkUsage).toHaveBeenCalledWith(undefined));
  });

  it("行に件数と想定外の取得の件数を出す（#6272）", () => {
    render(
      <SharedTokensSection
        data={[token, { ...token, id: "t2", name: "OTHER", consumers: ["x"], expectedConsumers: ["y"] }]}
        isLoading={false}
        error={null}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByText(/2件/)).toBeTruthy();
    expect(screen.getByText(/想定外の取得 1件/)).toBeTruthy();
  });

  it("利用元のチップと検索で一覧を絞り込む（#6272）", () => {
    renderSection([
      { ...token, id: "a", name: "APP_ONE_TOKEN", consumers: ["app-one"], lastUsedAt: "2026-12-01T00:00:00.000Z" },
      { ...token, id: "b", name: "APP_TWO_TOKEN", consumers: ["app-two"], lastUsedAt: "2026-12-01T00:00:00.000Z" },
      { ...token, id: "c", name: "UNUSED_TOKEN" },
    ]);
    const group = screen.getByRole("group", { name: "利用元で絞り込む" });
    fireEvent.click(within(group).getByRole("button", { name: /app-two/ }));
    expect(screen.queryByText("APP_ONE_TOKEN")).toBeNull();
    expect(screen.getByText("APP_TWO_TOKEN")).toBeTruthy();
    fireEvent.click(within(group).getByRole("button", { name: /未使用/ }));
    expect(screen.getByText("UNUSED_TOKEN")).toBeTruthy();
    expect(screen.queryByText("APP_TWO_TOKEN")).toBeNull();
    fireEvent.click(within(group).getByRole("button", { name: /すべて/ }));
    fireEvent.change(screen.getByLabelText("トークンを検索"), { target: { value: "one" } });
    expect(screen.getByText("APP_ONE_TOKEN")).toBeTruthy();
    expect(screen.queryByText("UNUSED_TOKEN")).toBeNull();
  });

  it("閉じたら表示中の値と自動生成した値を消す（#6272）", async () => {
    mutations.revealSharedToken.mockResolvedValueOnce("plain-value");
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "トークンを表示" }));
    expect(((await screen.findByLabelText("EXTERNAL_API_TOKENの値")) as HTMLInputElement).value).toBe("plain-value");
    fireEvent.click(screen.getAllByRole("button", { name: "閉じる" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "管理" }));
    expect(screen.queryByLabelText("EXTERNAL_API_TOKENの値")).toBeNull();
  });
});
