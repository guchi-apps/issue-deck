// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MobileBottomNav,
  MobileBottomNavView,
} from "@/components/dashboard/mobile-bottom-nav";

afterEach(() => {
  cleanup();
});

describe("MobileBottomNav（#1638でブランチと設定を入れ替え、#2631でAI使用量を足し、#2724でIssueとPRを外し、#2811でリリースを足し、#6249でAI使用量をリモートへ替えた）", () => {
  it("フッターはホーム・公開・リリース履歴・リモートの4つで、設定は出さない", () => {
    render(<MobileBottomNav active="home" onSelect={vi.fn()} />);

    const labels = screen.getAllByRole("button").map((button) => button.textContent);
    // 中央の空文字は「+」（#5990）
    expect(labels).toEqual(["ホーム", "公開", "", "リリース履歴", "リモート"]);
  });

  // ラベルは画面名（「リリース履歴」）ではなく「リリース」（#2811）。1枠98pxに6文字は
  // 収まらず、隣の枠と接する
  it("「リリース」タブを押すとリリース履歴画面のidを返す", () => {
    const onSelect = vi.fn();
    render(<MobileBottomNav active="home" onSelect={onSelect} />);

    screen.getByRole("button", { name: "リリース履歴" }).click();
    expect(onSelect).toHaveBeenCalledWith("release-history");
  });

  it("「リモート」タブを押すとリモートセッション画面のidを返す", () => {
    const onSelect = vi.fn();
    render(<MobileBottomNav active="home" onSelect={onSelect} />);

    screen.getByRole("button", { name: "リモート" }).click();
    expect(onSelect).toHaveBeenCalledWith("remote-sessions");
  });

  // 外した2つはホームのメニューから開く（`mobile-home-screen.tsx`）。ここへ戻すと、
  // 同じ画面への入口が2か所に増える
  it("「Issue」「PR」のタブは出さない（#2724）", () => {
    render(<MobileBottomNav active="home" onSelect={vi.fn()} />);

    expect(screen.queryByRole("button", { name: "Issue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "PR" })).toBeNull();
  });

  it("activeがnullのときはどのタブも点灯させない（設定画面）", () => {
    render(<MobileBottomNav active={null} onSelect={vi.fn()} />);

    for (const button of screen.getAllByRole("button")) {
      expect(button.className).not.toContain("text-foreground");
    }
  });

  it("押したタブのidを返す", () => {
    const onSelect = vi.fn();
    render(<MobileBottomNav active="home" onSelect={onSelect} />);

    screen.getByRole("button", { name: "公開" }).click();
    expect(onSelect).toHaveBeenCalledWith("flow");
  });

  it("Providerの外では反映待ち・未確認件数を出さない（未取得と同じ扱い）", () => {
    render(<MobileBottomNav active="home" onSelect={vi.fn()} />);

    expect(screen.getByRole("button", { name: "公開" }).textContent).toBe("公開");
    expect(screen.getByRole("button", { name: "リリース履歴" }).textContent).toBe("リリース履歴");
  });
});

describe("MobileBottomNavViewの手が要る件数バッジ（#5423）", () => {
  it("ブランチタブに件数を橙で出し、内訳はaria-labelで読める", () => {
    render(
      <MobileBottomNavView
        active="home"
        onSelect={vi.fn()}
        needsUser={{ total: 3, deployFailed: 1 }}
      />,
    );

    const branchTab = screen.getByRole("button", {
      name: "公開（手が要るもの: 承認・判断・マージ待ち2件、デプロイ失敗1件）",
    });
    expect(branchTab.textContent).toContain("3");
    expect(screen.getByText("3").className).toContain("bg-amber-500");
    // 他のタブには付けない
    expect(screen.getByRole("button", { name: "リモート" }).textContent).toBe("リモート");
  });

  it("未取得（null）・0件のときは数字を出さない", () => {
    const { rerender } = render(
      <MobileBottomNavView active="home" onSelect={vi.fn()} needsUser={null} />,
    );
    expect(screen.getByRole("button", { name: "公開" }).textContent).toBe("公開");

    rerender(
      <MobileBottomNavView
        active="home"
        onSelect={vi.fn()}
        needsUser={{ total: 0, deployFailed: 0 }}
      />,
    );
    expect(screen.getByRole("button", { name: "公開" }).textContent).toBe("公開");
  });
});

describe("MobileBottomNavViewの未確認リリースバッジ（#2951）", () => {
  it("リリースタブに未確認件数を出す", () => {
    render(<MobileBottomNavView active="home" onSelect={vi.fn()} releaseUncheckedCount={4} />);

    const releaseTab = screen.getByRole("button", {
      name: "リリース履歴（未確認のリリースが4件あります）",
    });
    expect(releaseTab.textContent).toContain("4");
    const badge = screen.getByText("4");
    expect(badge.className).toContain("bg-amber-500");
    // 他のタブには付けない
    expect(screen.getByRole("button", { name: "リモート" }).textContent).toBe("リモート");
  });

  it("未取得（null）・0件のときは数字を出さない", () => {
    const { rerender } = render(
      <MobileBottomNavView active="home" onSelect={vi.fn()} releaseUncheckedCount={null} />,
    );
    expect(screen.getByRole("button", { name: "リリース履歴" }).textContent).toBe("リリース履歴");

    rerender(<MobileBottomNavView active="home" onSelect={vi.fn()} releaseUncheckedCount={0} />);
    expect(screen.getByRole("button", { name: "リリース履歴" }).textContent).toBe("リリース履歴");
  });
});

describe("MobileBottomNavViewの確認待ちバッジ（#3080）", () => {
  it("ホームタブに確認待ち件数を出し、aria-labelで読める", () => {
    render(<MobileBottomNavView active="flow" onSelect={vi.fn()} checkUserCount={5} />);

    const homeTab = screen.getByRole("button", { name: "ホーム（あなたの番が5件あります）" });
    expect(homeTab.textContent).toContain("5");
    // 他のタブには付けない
    expect(screen.getByRole("button", { name: "公開" }).textContent).toBe("公開");
  });

  it("未取得（null）・0件のときは何も出さない", () => {
    const { rerender } = render(<MobileBottomNavView active="home" onSelect={vi.fn()} />);
    expect(screen.getByRole("button", { name: "ホーム" }).textContent).toBe("ホーム");

    rerender(<MobileBottomNavView active="home" onSelect={vi.fn()} checkUserCount={0} />);
    expect(screen.getByRole("button", { name: "ホーム" }).textContent).toBe("ホーム");
  });

  it("100件以上は99+に頭打ちにする", () => {
    render(<MobileBottomNavView active="home" onSelect={vi.fn()} checkUserCount={120} />);

    const homeTab = screen.getByRole("button", { name: "ホーム（あなたの番が120件あります）" });
    expect(homeTab.textContent).toContain("99+");
    expect(homeTab.textContent).not.toContain("120");
  });

  it("確認待ちバッジは橙（赤にしない）", () => {
    render(<MobileBottomNavView active="home" onSelect={vi.fn()} checkUserCount={2} />);

    expect(screen.getByText("2").className).toContain("bg-amber-500");
  });
});

describe("中央の「+」（#5990）", () => {
  const setup = (props: Partial<React.ComponentProps<typeof MobileBottomNavView>> = {}) => {
    const onCreateIssue = vi.fn();
    const onOpenRemoteSessions = vi.fn();
    render(
      <MobileBottomNavView onCreateIssue={onCreateIssue} onOpenRemoteSessions={onOpenRemoteSessions} {...props} />,
    );
    const button = screen.getByRole("button", { name: /新しいIssueを作成/ });
    return { button, onCreateIssue, onOpenRemoteSessions };
  };

  // jsdomには`PointerEvent`が無く、`fireEvent.pointerDown`の座標とボタンが落ちる
  const pointer = (target: Element, type: string, x = 0) =>
    fireEvent(target, new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 0 }));

  afterEach(() => {
    vi.useRealTimers();
  });

  it("短く押すとIssue作成だけを呼ぶ", () => {
    const { button, onCreateIssue, onOpenRemoteSessions } = setup();
    pointer(button, "pointerdown");
    pointer(button, "pointerup");
    fireEvent.click(button);
    expect(onCreateIssue).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSessions).not.toHaveBeenCalled();
  });

  it("長押しするとリモートセッションを開き、直後のclickではIssue作成しない", () => {
    vi.useFakeTimers();
    const { button, onCreateIssue, onOpenRemoteSessions } = setup();
    pointer(button, "pointerdown");
    act(() => vi.advanceTimersByTime(500));
    pointer(button, "pointerup");
    fireEvent.click(button);
    expect(onOpenRemoteSessions).toHaveBeenCalledTimes(1);
    expect(onCreateIssue).not.toHaveBeenCalled();
  });

  // iOSは長く押すと`click`を合成しない。次の短押しが無視されないこと
  it("長押しの後にclickが来なくても、次の短押しは効く", () => {
    vi.useFakeTimers();
    const { button, onCreateIssue } = setup();
    pointer(button, "pointerdown");
    act(() => vi.advanceTimersByTime(500));
    pointer(button, "pointerdown");
    pointer(button, "pointerup");
    fireEvent.click(button);
    expect(onCreateIssue).toHaveBeenCalledTimes(1);
  });

  it("指が動いたら長押しを取り消す", () => {
    vi.useFakeTimers();
    const { button, onOpenRemoteSessions } = setup();
    pointer(button, "pointerdown");
    pointer(button, "pointermove", 40);
    act(() => vi.advanceTimersByTime(500));
    expect(onOpenRemoteSessions).not.toHaveBeenCalled();
  });

  it("起動中の本数は「+」ではなく「リモート」タブに出す（#6249）", () => {
    const { button } = setup({ remoteSessionCount: 2 });
    expect(button.textContent).toBe("");
    const tab = screen.getByRole("button", { name: "リモート（起動中のリモートセッションが2件あります）" });
    expect(tab.textContent).toContain("2");
    expect(screen.getByText("2").className).toContain("bg-emerald-600");
  });

  it("createDisabledでは押せない", () => {
    const { button } = setup({ createDisabled: true });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});
