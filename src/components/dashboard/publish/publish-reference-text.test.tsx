// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GithubReferenceNavigationProvider } from "@/components/dashboard/github-reference-navigation";
import { ReferenceLines, ReferenceText } from "@/components/dashboard/publish/publish-reference-text";

afterEach(cleanup);

describe("ReferenceLines", () => {
  it("手作業の行は、題を押してもそのIssueが開く", () => {
    const openReference = vi.fn();
    render(
      <GithubReferenceNavigationProvider openReference={openReference}>
        <ReferenceLines text={"- #12 設定を足す\n- #13 鍵を登録する"} repositoryFullName="o/a" />
      </GithubReferenceNavigationProvider>,
    );
    fireEvent.click(screen.getByText("鍵を登録する"));
    expect(openReference).toHaveBeenCalledWith({ repositoryFullName: "o/a", number: 13, kind: "issue" });
  });

  it("修飾キー付きのクリックはブラウザに任せる", () => {
    const openReference = vi.fn();
    render(
      <GithubReferenceNavigationProvider openReference={openReference}>
        <ReferenceText text="#12 を確認" repositoryFullName="o/a" />
      </GithubReferenceNavigationProvider>,
    );
    const link = screen.getByRole("link", { name: "#12" });
    expect(link.getAttribute("href")).toBe("https://github.com/o/a/issues/12");
    fireEvent.click(link, { ctrlKey: true });
    expect(openReference).not.toHaveBeenCalled();
  });

  it("別リポジトリの番号はそのリポジトリへ向け、URLの断片は拾わない", () => {
    render(<ReferenceText text="o/b#3 と https://example.test/page#4" repositoryFullName="o/a" />);
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "https://github.com/o/b/issues/3",
    ]);
  });
});
