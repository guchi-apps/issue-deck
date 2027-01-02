// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GeminiUsageCard } from "@/components/dashboard/gemini-usage-card";

vi.mock("@/hooks/use-now", () => ({ useNow: () => Date.parse("2027-01-01T18:15:00Z") }));

afterEach(cleanup);

describe("GeminiUsageCard", () => {
  it("週間枠の下に5時間枠を表示する", () => {
    render(
      <GeminiUsageCard
        data={{
          host: "subpc",
          fetchedAt: Date.parse("2027-01-01T18:10:00Z"),
          stale: false,
          windows: [
            {
              key: "primary",
              label: "5時間",
              usedPercent: 28,
              remainingPercent: 72,
              resetsAt: Math.floor(Date.parse("2027-01-01T21:49:20Z") / 1000),
              durationMs: 18_000_000,
              expired: false,
            },
            {
              key: "secondary",
              label: "週間",
              usedPercent: 7,
              remainingPercent: 93,
              resetsAt: Math.floor(Date.parse("2027-01-08T16:49:20Z") / 1000),
              durationMs: 604_800_000,
              expired: false,
            },
          ],
        }}
        isLoading={false}
        error={null}
        notConfigured={false}
      />,
    );
    expect(screen.getAllByRole("meter").map((meter) => meter.getAttribute("aria-label"))).toEqual([
      "週間の使用量",
      "5時間の使用量",
    ]);
    expect(screen.queryByText(/最終観測/)).toBeNull();
  });

  it("staleなら最終観測時刻を注記する", () => {
    render(
      <GeminiUsageCard
        data={{
          host: "subpc",
          fetchedAt: Date.parse("2027-01-01T08:40:00Z"),
          stale: true,
          windows: [
            {
              key: "secondary",
              label: "週間",
              usedPercent: 7,
              remainingPercent: 93,
              resetsAt: null,
              durationMs: 604_800_000,
              expired: false,
            },
          ],
        }}
        isLoading={false}
        error={null}
        notConfigured={false}
      />,
    );
    expect(screen.getByText("最終観測 1/1 17:40 の値です")).toBeTruthy();
  });

  it("リセット済みの枠は推定値を出さず、取得できていないと書く", () => {
    render(
      <GeminiUsageCard
        data={{
          host: "subpc",
          fetchedAt: Date.parse("2027-01-01T10:00:00Z"),
          stale: true,
          windows: [
            {
              key: "secondary",
              label: "週間",
              usedPercent: 70,
              remainingPercent: 30,
              resetsAt: Math.floor(Date.parse("2027-01-01T12:00:00Z") / 1000),
              durationMs: 604_800_000,
              expired: true,
            },
          ],
        }}
        isLoading={false}
        error={null}
        notConfigured={false}
      />,
    );
    expect(screen.getByText("リセット後の使用量はまだ取得できていません")).toBeTruthy();
    expect(screen.queryByRole("meter")).toBeNull();
  });

  it("未報告を説明する", () => {
    render(<GeminiUsageCard data={null} isLoading={false} error={null} notConfigured />);
    expect(screen.getByText("Gemini使用量の報告がまだありません")).toBeTruthy();
  });
});
