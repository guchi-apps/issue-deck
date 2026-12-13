// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useMobileScreen } from "@/hooks/use-mobile-screen";
import { recordHistoryPush, resetHistoryStack } from "@/lib/history-stack";
import type { Issue } from "@/types/issue";
import type { ConnectedRepository } from "@/types/repository";

const back = vi.fn();
let currentSearchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back }),
  usePathname: () => "/dashboard",
  useSearchParams: () => currentSearchParams,
}));

// URLの更新はネイティブのHistory APIで行う（#1597。router.pushだとサーバーを往復する）
const push = vi.spyOn(window.history, "pushState").mockImplementation(() => {});
const replace = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});

/** pushState/replaceStateの第3引数（URL） */
function urlOf(call: unknown[]): string {
  return String(call[2]);
}

const issues = [{ id: "1001" }, { id: "1002" }] as unknown as Issue[];
const repositories = [] as ConnectedRepository[];

function renderMobileScreen(query = "") {
  currentSearchParams = new URLSearchParams(query);
  return renderHook(() => useMobileScreen(issues, repositories));
}

describe("useMobileScreen の履歴の積み方（#1396）", () => {
  beforeEach(() => {
    push.mockClear();
    replace.mockClear();
    back.mockClear();
    resetHistoryStack();
  });

  it("画面遷移（Issue詳細を開く）は履歴を積み、PC側の選択中Issueも同じ1回で揃える", () => {
    const { result } = renderMobileScreen("mscreen=issues");

    act(() => result.current.selectIssue(issues[0]));

    expect(push).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    const url = urlOf(push.mock.calls[0]);
    expect(url).toContain("mscreen=issue-detail");
    expect(url).toContain("missue=1001");
    expect(url).toContain("issue=1001");
  });

  it("Issueを移動した直後は、移動先の詳細へ履歴を積まずに置き換えて開く（#3145）", () => {
    const { result } = renderMobileScreen("mscreen=issue-detail&missue=1001&issue=1001");

    act(() => result.current.selectIssue(issues[1], { history: "replace" }));

    // 積むと「戻る」が、移動で消えて解決できなくなった移動元のURLへ着く
    expect(push).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledTimes(1);
    const url = urlOf(replace.mock.calls[0]);
    expect(url).toContain("mscreen=issue-detail");
    expect(url).toContain("missue=1002");
    expect(url).toContain("issue=1002");
  });

  it("一覧へ戻る遷移ではPC側の選択中Issueを畳む", () => {
    const { result } = renderMobileScreen("mscreen=issue-detail&missue=1001&issue=1001");

    act(() => result.current.selectRepos());

    expect(urlOf(push.mock.calls[0])).not.toContain("issue=1001");
  });

  // 重ね表示（`prmodal`）は下の画面を残したまま出るので、画面が変わったのに残ると閉じた先が
  // 押したときの画面ではなくなる（#2149）。
  it("画面遷移では、重ねて開いていたPR詳細も畳む", () => {
    const { result } = renderMobileScreen("mscreen=issues&prmodal=owner%2Frepo%2312");

    act(() => result.current.selectIssue(issues[0]));

    expect(urlOf(push.mock.calls[0])).not.toContain("prmodal=");
  });

  // リモートセッション画面のリポジトリ指定（`rsrepo`）が残ると、後でメニューやフッターの長押しから
  // 開いたリモートセッション画面で詳細シートが勝手に開く（#5399）。
  it("画面遷移では、リモートセッション画面のリポジトリ指定も落とす", () => {
    const { result } = renderMobileScreen(
      "mscreen=remote-sessions&pane=remote-sessions&rsrepo=owner%2Frepo",
    );

    act(() => result.current.selectRemoteSessions());

    expect(urlOf(push.mock.calls[0])).not.toContain("rsrepo=");
  });

  it("絞り込みシート内の操作（silent）は履歴を積まない", () => {
    const { result } = renderMobileScreen("mscreen=issues");

    act(() => result.current.updateListFilters({ state: "closed" }));

    expect(replace).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("一覧から設定を開いて戻ると元の履歴に戻る", () => {
    const { result } = renderMobileScreen("mscreen=issues&mview=all&mstate=closed");

    act(() => result.current.selectSettings());
    expect(urlOf(push.mock.calls[0])).toContain("mscreen=issues");
    expect(urlOf(push.mock.calls[0])).toContain("msettings=1");
    expect(urlOf(push.mock.calls[0])).toContain("mstate=closed");
    act(() => result.current.goBack());
    expect(back).toHaveBeenCalledTimes(1);
  });

  it("設定を重ねてもIssue詳細とその選択を維持し、直接開いたURLも閉じられる", () => {
    const { result } = renderMobileScreen("mscreen=issue-detail&missue=1001&issue=1001&msettings=1");
    expect(result.current.isSettingsOpen).toBe(true);
    expect(result.current.mobileScreen.kind).toBe("issue-detail");
    act(() => result.current.goBack());
    const url = urlOf(replace.mock.calls[0]);
    expect(url).toContain("missue=1001");
    expect(url).not.toContain("msettings=");
  });

  it("PR詳細の選択を保ったまま設定を開く", () => {
    const { result } = renderMobileScreen("mscreen=pull-requests&pr=123&prview=all");
    act(() => result.current.selectSettings());
    const url = urlOf(push.mock.calls[0]);
    expect(url).toContain("mscreen=pull-requests");
    expect(url).toContain("pr=123");
    expect(url).toContain("msettings=1");
  });

  it("旧設定URLも設定画面として扱う", () => {
    const { result } = renderMobileScreen("mscreen=settings");
    expect(result.current.isSettingsOpen).toBe(true);
  });

  it("戻る操作は、自分が積んだ履歴があれば巻き戻す", () => {
    const { result } = renderMobileScreen("mscreen=issue-detail&missue=1001");
    recordHistoryPush();

    act(() => result.current.goBack());

    expect(back).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("共有URLで詳細を直接開いた場合は、履歴を増やさずに戻り先の一覧へ遷移する", () => {
    const { result } = renderMobileScreen("mscreen=issue-detail&missue=1001");

    act(() => result.current.goBack());

    expect(back).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledTimes(1);
    const url = urlOf(replace.mock.calls[0]);
    expect(url).toContain("mscreen=issues");
    expect(url).toContain("missue=1001");
  });
});

// フッターの「PR」タブは#2724で外し、開くのはホームの「Pull Request」の節だけになった。
// 押した行のビューでそのまま開く（タブが持っていた既定ビューは無くなった）。
describe("ホームから開くPR一覧（#2176・#2724）", () => {
  beforeEach(() => {
    push.mockClear();
    replace.mockClear();
    back.mockClear();
    resetHistoryStack();
  });

  it("押した行のビューで開く", () => {
    const { result } = renderMobileScreen("mscreen=home");

    act(() => result.current.selectPullRequests("completed"));

    const url = urlOf(push.mock.calls[0]);
    expect(url).toContain("mscreen=pull-requests");
    expect(url).toContain("prview=completed");
  });

  it("別のビューを見ている最中でも、押した行のビューへ切り替える", () => {
    const { result } = renderMobileScreen("mscreen=pull-requests&prview=in-progress");

    act(() => result.current.selectPullRequests("completed"));

    expect(urlOf(push.mock.calls[0])).toContain("prview=completed");
  });
});

// フッターの「Issue」タブ（リポジトリ一覧）も#2724で外し、ホームのメニューの「リポジトリ」の
// 行が入口になった。
describe("ホームから開くリポジトリ一覧（#2724）", () => {
  beforeEach(() => {
    push.mockClear();
    replace.mockClear();
    back.mockClear();
    resetHistoryStack();
  });

  it("mscreen=reposへ遷移する", () => {
    const { result } = renderMobileScreen("mscreen=home");

    act(() => result.current.selectRepos());

    expect(urlOf(push.mock.calls[0])).toContain("mscreen=repos");
  });
});

// PR一覧と詳細は同じ`mscreen=pull-requests`を共有し、どちらを出すかは`pr`クエリだけが決める
// （#1087）。畳み忘れると入口が直前に見たPRの詳細を開き続け、一覧へ辿り着けない（#2700。
// #2724で「PR」タブを外したため、入口はホームの「Pull Request」の節だけになった）。
describe("画面遷移で選択中のPRを畳む（#2700）", () => {
  beforeEach(() => {
    push.mockClear();
    replace.mockClear();
    back.mockClear();
    resetHistoryStack();
  });

  it("PR詳細から他のタブへ移ると、URLに選択中PRが残らない", () => {
    const { result } = renderMobileScreen("mscreen=pull-requests&pr=owner%2Frepo%2312");

    act(() => result.current.selectTab("home"));

    expect(urlOf(push.mock.calls[0])).not.toContain("pr=");
  });

  it("ホームの「Pull Request」から開く一覧にも、前に見たPRの詳細を持ち込まない", () => {
    const { result } = renderMobileScreen("mscreen=pull-requests&pr=owner%2Frepo%2312");

    act(() => result.current.selectPullRequests("in-progress"));

    const url = urlOf(push.mock.calls[0]);
    expect(url).toContain("prview=in-progress");
    expect(url).not.toContain("pr=owner");
  });
});


describe("設定を重ねたときの入力", () => {
  afterEach(cleanup);

  it("Issue詳細の入力は設定を開いて閉じても残る", () => {
    function IssueDetail() {
      const [draft, setDraft] = useState("");
      return <textarea aria-label="コメント" value={draft} onChange={(event) => setDraft(event.target.value)} />;
    }
    function Screen() {
      const { mobileScreen, isSettingsOpen } = useMobileScreen(issues, repositories);
      return <>{mobileScreen.kind === "issue-detail" && <IssueDetail />}{isSettingsOpen && <div>設定画面</div>}</>;
    }

    currentSearchParams = new URLSearchParams("mscreen=issue-detail&missue=1001&issue=1001");
    const view = render(<Screen />);
    fireEvent.change(screen.getByRole("textbox", { name: "コメント" }), { target: { value: "入力途中" } });
    currentSearchParams = new URLSearchParams("mscreen=issue-detail&missue=1001&issue=1001&msettings=1");
    view.rerender(<Screen />);
    expect(screen.getByText("設定画面")).toBeTruthy();
    currentSearchParams = new URLSearchParams("mscreen=issue-detail&missue=1001&issue=1001");
    view.rerender(<Screen />);
    expect((screen.getByRole("textbox", { name: "コメント" }) as HTMLTextAreaElement).value).toBe("入力途中");
  });
});
