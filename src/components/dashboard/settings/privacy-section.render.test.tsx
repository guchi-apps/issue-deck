// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PrivacySection } from "@/components/dashboard/settings/privacy-section";
import type { ConnectedRepository } from "@/types/repository";

const repository = (fullName: string) =>
  ({ fullName, private: false, archived: false }) as ConnectedRepository;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PrivacySection の一括点検", () => {
  it("通信例外が起きても点検中のまま残らず、次のリポジトリへ進む", async () => {
    let scans = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/privacy/scan") {
          scans += 1;
          if (scans === 1) throw new TypeError("Failed to fetch");
          return Response.json({ scannedIssues: 1, scannedComments: 0, opened: 0, next: null });
        }
        if (url.startsWith("/api/privacy/terms")) return Response.json({ terms: [] });
        return Response.json({ findings: [], counts: {} });
      }),
    );
    render(<PrivacySection repositories={[repository("o/a"), repository("o/b")]} />);

    fireEvent.click(screen.getByRole("button", { name: "点検を始める" }));

    expect(await screen.findByText(/点検が終わりました。.*1件のリポジトリは読み込めませんでした/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "点検を始める" })).toBeTruthy();
    expect(scans).toBe(2);
  });
});
