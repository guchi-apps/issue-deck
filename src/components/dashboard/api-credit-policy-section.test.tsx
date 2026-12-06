// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiCreditPolicySection } from "@/components/dashboard/api-credit-policy-section";
import type { ApiCreditPolicy } from "@/lib/claude/credit";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60_000;

function policy(overrides: Partial<ApiCreditPolicy> = {}): ApiCreditPolicy {
  return {
    mode: "auto",
    keyRegistered: true,
    usageFetchedAt: NOW,
    decision: {
      use: false,
      reason: "どの枠も時間に対して使い方に余裕があります",
      windows: [
        { key: "5h", label: "5時間", usedPercent: 32, elapsedPercent: 58, aheadPoints: -26, resetsAt: NOW + 2 * HOUR + 6 * 60_000, reset: false },
        { key: "7d", label: "週間", usedPercent: 78, elapsedPercent: 56, aheadPoints: 22, resetsAt: NOW + 74 * HOUR, reset: false },
      ],
    },
    ...overrides,
  };
}

function mockFetch(...responses: ApiCreditPolicy[]) {
  const fetchMock = vi.fn();
  for (const body of responses) {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }));
  }
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ApiCreditPolicySection", () => {
  it("選んだモード・いまの判定・枠ごとの使用率と経過を出す", async () => {
    mockFetch(policy());
    render(<ApiCreditPolicySection nowMs={NOW} />);

    expect((await screen.findByRole("radio", { name: "枠の進みで判断" })).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/どの枠も時間に対して使い方に余裕があります/)).toBeTruthy();
    expect(screen.getByText(/あと2時間6分/)).toBeTruthy();
    expect(screen.getByText(/あと3日2時間/)).toBeTruthy();
    expect(screen.getByRole("img", { name: "週間枠 使用78% 経過56%" })).toBeTruthy();
  });

  it("切り替えるとPUTし、応答の判定で描き直す", async () => {
    const fetchMock = mockFetch(
      policy(),
      policy({ mode: "never", decision: { ...policy().decision, reason: "「使わない」を選択中" } }),
    );
    render(<ApiCreditPolicySection nowMs={NOW} />);

    fireEvent.click(await screen.findByRole("radio", { name: "使わない" }));
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "使わない" }).getAttribute("aria-checked")).toBe("true"),
    );
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/api-credit/policy",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ mode: "never" }) }),
    );
    expect(screen.getByText(/「使わない」を選択中/)).toBeTruthy();
  });

  it("キーが未登録ならその旨を出す", async () => {
    mockFetch(policy({ keyRegistered: false }));
    render(<ApiCreditPolicySection nowMs={NOW} />);
    expect(await screen.findByText(/キーが登録されていないため/)).toBeTruthy();
  });

  it("読み込めなければエラーを出す", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 500 })));
    render(<ApiCreditPolicySection nowMs={NOW} />);
    expect(await screen.findByText("APIクレジットの設定を読み込めませんでした")).toBeTruthy();
  });
});
