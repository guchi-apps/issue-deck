// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PublishScreenLink } from "@/components/dashboard/publish-screen-link";
import { publishScreenHref } from "@/lib/publish-flow/branch";

function clickLink(init?: MouseEventInit) {
  render(<PublishScreenLink repositoryFullName="owner/repo">公開画面で見る</PublishScreenLink>);
  // 戻り値がfalseなら`preventDefault`されている（ページの読み直しが起きない）
  return fireEvent.click(screen.getByRole("link"), init);
}

describe("PublishScreenLink", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("ダッシュボードではページを読み直さず、URLだけを公開画面へ切り替える（#6703）", () => {
    window.history.replaceState(null, "", "/dashboard?pane=pull-requests&prmodal=1");

    expect(clickLink()).toBe(false);
    expect(window.location.pathname + window.location.search).toBe(publishScreenHref("owner/repo"));
  });

  it("修飾キーを押したクリックは通常のリンクのまま扱う", () => {
    window.history.replaceState(null, "", "/dashboard");
    const push = vi.spyOn(window.history, "pushState");

    expect(clickLink({ metaKey: true })).toBe(true);
    expect(push).not.toHaveBeenCalled();
  });

  it("ダッシュボード以外の画面では通常のリンクのまま扱う", () => {
    window.history.replaceState(null, "", "/issues/owner/repo/1");
    const push = vi.spyOn(window.history, "pushState");

    expect(clickLink()).toBe(true);
    expect(push).not.toHaveBeenCalled();
  });
});
