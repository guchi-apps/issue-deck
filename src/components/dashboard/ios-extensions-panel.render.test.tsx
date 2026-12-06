// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { IosExtensionsPanel } from "@/components/dashboard/ios-extensions-panel";
import { detectExtensions } from "@/lib/ios-extensions";

const SOURCE = `struct UsageWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "u") {}
      .configurationDisplayName("サブスク枠")
      .description("週間枠を表示します")
      .supportedFamilies([.systemSmall, .accessoryRectangular])
  }
}`;

const start = { repositories: [], issues: [], onIssueUpdated: () => {} } as unknown as Parameters<
  typeof IosExtensionsPanel
>[0]["start"];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("IosExtensionsPanel（#6014）", () => {
  it("置き場所を1つの機能にまとめ、図の生成と置き場所の複数選択ができる", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/preview")) {
        return Response.json({
          preview: {
            summary: "",
            surfaces: [{ surface: "systemSmall", text: "使用率", blocks: [{ type: "text", label: "38%", value: "", percent: null }] }],
          },
          generatedAt: "2026-12-06T00:00:00.000Z",
          stale: false,
        });
      }
      return Response.json({
        repositories: [
          {
            fullName: "guchi-apps/issue-deck",
            htmlUrl: "https://github.com/guchi-apps/issue-deck",
            extensions: detectExtensions([{ path: "ios/UsageWidget/UsageWidget.swift", source: SOURCE }]),
            scannedFiles: 1,
            truncated: false,
            error: null,
            incomplete: false,
          },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<IosExtensionsPanel onIssueCreated={() => {}} start={start} />);

    expect(await screen.findByText("拡張 1件を検出")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "編集を依頼" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /guchi-apps\/issue-deck/ }));
    expect(screen.getByText("週間枠を表示します")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "編集を依頼" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "中身の図を作る" }));
    await waitFor(() => expect(screen.getByText("38%")).toBeTruthy());
    expect(screen.getByRole("button", { name: "作り直す" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "編集を依頼" }));
    const boxes = await screen.findAllByRole("checkbox");
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);
  });

  it("「削除を依頼」で削除用のダイアログが開き、削除のIssueを起票する（#6056）", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/issues") return Response.json({ issue: { number: 7, repositoryFullName: "guchi-apps/issue-deck" } });
      return Response.json({
        repositories: [
          {
            fullName: "guchi-apps/issue-deck",
            htmlUrl: "https://github.com/guchi-apps/issue-deck",
            extensions: detectExtensions([{ path: "ios/UsageWidget/UsageWidget.swift", source: SOURCE }]),
            scannedFiles: 1,
            truncated: false,
            error: null,
            incomplete: false,
          },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<IosExtensionsPanel onIssueCreated={() => {}} start={start} />);
    fireEvent.click(await screen.findByRole("button", { name: /guchi-apps\/issue-deck/ }));
    fireEvent.click(await screen.findByRole("button", { name: "削除を依頼" }));
    expect(await screen.findByText(/拡張の削除を依頼/)).toBeTruthy();
    expect(screen.getByText("削除する置き場所（複数選べます）")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "作成" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === "/api/issues")).toBe(true));
    const call = fetchMock.mock.calls.find(([url]) => url === "/api/issues")!;
    const body = JSON.parse(((call as unknown[])[1] as RequestInit).body as string);
    expect(body.title).toBe("iOSウィジェット・ロック画面「サブスク枠」を削除する");
  });

  it("取得失敗のリポジトリは初期から開き、エラーが見える（#6077）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      repositories: [{ fullName: "guchi-apps/x", htmlUrl: "https://github.com/guchi-apps/x", extensions: [], scannedFiles: 0, truncated: false, error: "取得に失敗", incomplete: false }],
    })));
    render(<IosExtensionsPanel onIssueCreated={() => {}} start={start} />);
    expect(await screen.findByText("取得に失敗")).toBeTruthy();
  });
});
