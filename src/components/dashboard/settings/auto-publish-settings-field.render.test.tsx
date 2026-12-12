// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AutoPublishSettingsField } from "@/components/dashboard/settings/auto-publish-settings-field";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const values = {
  enabled: true,
  minPending: 5,
  maxWaitHours: 24,
  idleMinutes: 180,
  requireNoWork: true,
  featureTrigger: true,
  stallMinutes: 60,
  maxFiveHourUsagePercent: 80,
  maxWeeklyUsagePercent: 90,
  enabledBy: "someone",
  enabledAt: "2026-12-01T00:00:00Z",
};

describe("AutoPublishSettingsField（#6252）", () => {
  it("公開を進めるPRの切り替えと、動きの無い作業を数えない時間を保存する", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const patch = init?.body ? JSON.parse(String(init.body)) : {};
      return new Response(JSON.stringify({ ...values, ...patch }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AutoPublishSettingsField />);

    const feature = await screen.findByLabelText("「公開を進める」PRがあれば、件数を待たずに公開する");
    await waitFor(() => expect((feature as HTMLInputElement).checked).toBe(true));
    fireEvent.click(feature);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/settings/auto-publish", expect.objectContaining({ method: "PATCH" })));
    expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ featureTrigger: false });

    const stall = screen.getByLabelText(/分以上動きの無いものは作業中に数えない/);
    fireEvent.change(stall, { target: { value: "15" } });
    fireEvent.blur(stall);
    await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ stallMinutes: 15 }));

    const usage = screen.getByLabelText(/AIの5時間枠の使用率が/);
    fireEvent.change(usage, { target: { value: "70" } });
    fireEvent.blur(usage);
    await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ maxFiveHourUsagePercent: 70 }));
  });
});
