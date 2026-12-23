// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NewAppDialog } from "@/components/dashboard/new-app-dialog";

/**
 * 新規アプリ立ち上げのウィザード（#2188）。
 *
 * 確かめるのは**画面が「どこまでが自動か」を実行前に見せること**と、
 * **相談で決まった値が設定へ引き渡されること**の2つ。
 */

type FetchCall = { url: string; body: unknown };

const calls: FetchCall[] = [];

function mockFetch(handlers: Record<string, ((body: unknown) => unknown) | undefined>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(init.body as string) : null;
      calls.push({ url, body });
      const handler = handlers[url];
      return {
        ok: Boolean(handler),
        status: handler ? 200 : 404,
        json: async () => (handler ? handler(body) : { error: "not_found" }),
      } as Response;
    }),
  );
}

const PREFLIGHT_OK = {
  repository: { name: "kakei-report", taken: false },
  hostname: { value: "kakei-report.gucchii.com", taken: false },
  port: { suggested: 3112, note: "使用中: 3101・3111", used: [3101, 3111] },
  localPortBand: {
    base: 25000,
    alreadyListed: false,
    note: "ベース値 25000 を確保します（開発サーバーは 25000 + Issue番号）",
  },
  githubApp: { repositorySelection: "all", needsRepositoryAdd: false },
  vpsRead: true,
};

/** 構想メモ1件を読んだ結果（#2432。解析そのものは`idea-doc.test.ts`で見る）。 */
const IDEA_IMPORT = {
  path: "ideas/kakei-report/README.md",
  title: "家計レポート",
  state: "検討中",
  hasSpecTable: true,
  values: {
    displayName: "家計レポート",
    repositoryName: "kakei-report",
    summary: "家計の月次推移",
    kind: "next-db",
  },
  filled: [
    { key: "displayName", label: "アプリ名", display: "家計レポート" },
    { key: "repositoryName", label: "リポジトリ名", display: "kakei-report" },
    { key: "summary", label: "概要", display: "家計の月次推移" },
    { key: "kind", label: "種別", display: "Next.js + DB" },
  ],
  undecided: ["本番ポート"],
  unreadable: [],
};

beforeEach(() => {
  calls.length = 0;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 相談 → 基本 → 配置 と進めて、配置ステップまで到達させる。 */
async function advanceToPlacement() {
  render(<NewAppDialog open onOpenChange={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "設定に進む" }));

  fireEvent.change(screen.getByLabelText("アプリ名"), { target: { value: "家計レポート" } });
  fireEvent.change(screen.getByLabelText("リポジトリ"), { target: { value: "kakei-report" } });
  fireEvent.blur(screen.getByLabelText("リポジトリ"));
  await waitFor(() => expect(screen.getByText("この名前は空いています")).toBeTruthy());

  fireEvent.click(screen.getByRole("button", { name: /次へ/ }));
  await waitFor(() => expect(screen.getByText("種別")).toBeTruthy());
}

describe("NewAppDialog", () => {
  it("開いた直後は相談ステップで、こちらから話しかける（呼ぶのは構想の一覧だけ）", () => {
    mockFetch({});
    render(<NewAppDialog open onOpenChange={() => {}} />);

    expect(screen.getByText("どんなアプリを作りたいですか。ざっくりで大丈夫です。")).toBeTruthy();
    // 相談（Claude）も空き確認も、押されるまで呼ばない（#2432で構想の一覧だけが増えた）
    expect(calls.map((call) => call.url)).toEqual(["/api/new-app/ideas"]);
  });

  it("構想メモから読み込んだ値を設定ステップの初期値にし、どの項目を読んだかを出す", async () => {
    mockFetch({
      "/api/new-app/ideas": () => ({
        available: true,
        ideas: [{ name: "kakei-report", path: "ideas/kakei-report/README.md" }],
      }),
      [`/api/new-app/ideas?path=${encodeURIComponent("ideas/kakei-report/README.md")}`]: () => ({
        available: true,
        idea: IDEA_IMPORT,
      }),
      "/api/new-app/preflight": () => PREFLIGHT_OK,
    });
    render(<NewAppDialog open onOpenChange={() => {}} />);

    await waitFor(() => expect(screen.getByRole("option", { name: "kakei-report" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "読み込む" }));

    // 読み取れた項目と、未決のまま残った項目の両方を押す前に出す
    await waitFor(() => expect(screen.getByText("Next.js + DB")).toBeTruthy());
    expect(screen.getByText(/未決のまま（設定ステップで埋めます）: 本番ポート/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /この内容で設定へ進む/ }));

    await waitFor(() =>
      expect((screen.getByLabelText("アプリ名") as HTMLInputElement).value).toBe("家計レポート"),
    );
    expect((screen.getByLabelText("リポジトリ") as HTMLInputElement).value).toBe("kakei-report");
    expect(screen.getByText("アプリ名、リポジトリ名、概要")).toBeTruthy();
  });

  it("相談で決まった値を設定ステップの初期値にする", async () => {
    mockFetch({
      "/api/new-app/consult": () => ({
        reply: "DBが要りますね。",
        ready: true,
        draft: {
          displayName: "家計レポート",
          repositoryName: "kakei-report",
          summary: "家計の月次推移",
          kind: "next-db",
          subdomain: "kakei-report",
          auth: "supabase-google",
          usesDatabase: true,
        },
      }),
      "/api/new-app/preflight": () => PREFLIGHT_OK,
    });
    render(<NewAppDialog open onOpenChange={() => {}} />);

    fireEvent.change(screen.getByPlaceholderText("続けて相談する…"), {
      target: { value: "家計の月次推移を見たい" },
    });
    fireEvent.click(screen.getByRole("button", { name: "メッセージを送る" }));
    await waitFor(() => expect(screen.getByText("DBが要りますね。")).toBeTruthy());
    expect(screen.getByText("仕様案（設定ステップで直せます）")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "設定に進む" }));

    expect((screen.getByLabelText("アプリ名") as HTMLInputElement).value).toBe("家計レポート");
    expect((screen.getByLabelText("リポジトリ") as HTMLInputElement).value).toBe("kakei-report");
  });

  it("リポジトリ名の空きを確かめ、使われていれば先へ進ませない", async () => {
    mockFetch({
      "/api/new-app/preflight": () => ({
        ...PREFLIGHT_OK,
        repository: { name: "kakei-report", taken: true },
      }),
    });
    render(<NewAppDialog open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "設定に進む" }));

    fireEvent.change(screen.getByLabelText("リポジトリ"), { target: { value: "kakei-report" } });
    fireEvent.blur(screen.getByLabelText("リポジトリ"));

    await waitFor(() =>
      expect(screen.getByText("すでに使われています。別の名前にしてください")).toBeTruthy(),
    );
    expect((screen.getByRole("button", { name: /次へ/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("空きポートの提案を初期値にし、その根拠も出す", async () => {
    mockFetch({ "/api/new-app/preflight": () => PREFLIGHT_OK });
    await advanceToPlacement();

    expect((screen.getByLabelText("本番ポート") as HTMLInputElement).value).toBe("3112");
    expect(screen.getByText("使用中: 3101・3111")).toBeTruthy();
  });

  it("vpsを読めなかったときは自動採番せず、手で決めるよう伝える", async () => {
    mockFetch({
      "/api/new-app/preflight": () => ({
        repository: { name: "kakei-report", taken: false },
        hostname: { value: "", taken: null },
        port: { suggested: null, note: null },
        localPortBand: { base: null, alreadyListed: false, note: "読めませんでした" },
        githubApp: { repositorySelection: "all", needsRepositoryAdd: false },
        vpsRead: false,
      }),
    });
    await advanceToPlacement();

    expect((screen.getByLabelText("本番ポート") as HTMLInputElement).value).toBe("");
    expect(
      screen.getByText(/guchi-apps\/vps を読めなかったため、空き番号を提案できません/),
    ).toBeTruthy();
  });

  it("確認ステップで8件と、自動・代行・手作業の内訳を出す", async () => {
    mockFetch({ "/api/new-app/preflight": () => PREFLIGHT_OK });
    await advanceToPlacement();

    fireEvent.click(screen.getByRole("button", { name: /次へ/ }));
    await waitFor(() => expect(screen.getByText("8件を作成します")).toBeTruthy());

    expect(screen.getAllByText("guchi-apps/kakei-report").length).toBeGreaterThan(0);
    // 払い出す予定のポート帯も押す前に読み取れる（#2225）
    expect(screen.getByText(/ローカルセッションのポート帯: ベース値 25000 を確保します/)).toBeTruthy();
    expect(screen.getByText(/ローカルセッションの開発サーバーのポート帯 25000 を確保する/)).toBeTruthy();
    // 残る手作業がすべて代行実行できることが、押す前に読み取れる（#2246）。
    // 凡例にも1つずつ並ぶので、作成物ぶんはそこからの差で数える
    expect(screen.getAllByText("あなたが実行")).toHaveLength(1);
    expect(screen.getAllByText("代行できる")).toHaveLength(3);
  });

  it("体裁と運用は畳んだまま次へ進める（既定値が1行で読める。#2254）", async () => {
    mockFetch({ "/api/new-app/preflight": () => PREFLIGHT_OK });
    await advanceToPlacement();

    expect(screen.getByText("体裁と運用")).toBeTruthy();
    expect(screen.getByText("標準どおり")).toBeTruthy();
    expect(screen.getByText(/表示名「家計レポート」／.*PWA対応・オフラインなし／更新履歴あり/)).toBeTruthy();
    // 畳んだままでは入力欄を出さない
    expect(screen.queryByLabelText("表示名")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /次へ/ }));
    await waitFor(() => expect(screen.getByText("8件を作成します")).toBeTruthy());
    expect(screen.getByText(/体裁と運用: 表示名「家計レポート」/)).toBeTruthy();
  });

  it("開いて標準から外すと「標準どおり」が消え、要約もそれに追従する（#2254）", async () => {
    mockFetch({ "/api/new-app/preflight": () => PREFLIGHT_OK });
    await advanceToPlacement();

    fireEvent.click(screen.getByRole("button", { name: "変更する" }));
    fireEvent.change(screen.getByLabelText("表示名"), { target: { value: "家計" } });
    fireEvent.click(screen.getByLabelText(/更新履歴（changelog）を持つ/));

    expect(screen.queryByText("標準どおり")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    expect(screen.getByText(/表示名「家計」／.*更新履歴なし/)).toBeTruthy();
  });

  it("認証が無いアプリでは開発用ログインの項目を出さない（#2254・#2883）", async () => {
    mockFetch({ "/api/new-app/preflight": () => PREFLIGHT_OK });
    await advanceToPlacement();

    // このウィザードの認証の既定は「なし」で、そのときは迂回するものが無い
    fireEvent.click(screen.getByRole("button", { name: "変更する" }));
    expect(screen.queryByLabelText(/開発用ログインを用意する/)).toBeNull();

    fireEvent.change(screen.getByLabelText("認証"), { target: { value: "supabase-google" } });
    expect(screen.getByLabelText(/開発用ログインを用意する/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("認証"), { target: { value: "none" } });
    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    expect(screen.getByText(/開発用ログインは不要（認証なし）/)).toBeTruthy();
  });

  it("vpsに同じ対象のIssueが開いていれば、押す前に知らせる", async () => {
    mockFetch({
      "/api/new-app/preflight": () => ({
        ...PREFLIGHT_OK,
        existingVpsIssue: {
          number: 121,
          title: "kakei-report.gucchii.com のVirtualHostを追加する",
          url: "https://github.com/guchi-apps/vps/issues/121",
          reference: "guchi-apps/vps#121",
          reason: "hostname",
        },
      }),
    });
    await advanceToPlacement();

    fireEvent.click(screen.getByRole("button", { name: /次へ/ }));
    await waitFor(() => expect(screen.getByText("8件を作成します")).toBeTruthy());

    expect(screen.getByText("guchi-apps/vps#121")).toBeTruthy();
    expect(screen.getByText(/新しく作らず、このIssueへ書き足します/)).toBeTruthy();
  });

  it("立ち上げが途中で失敗しても、作られたものをリンクとして出す", async () => {
    mockFetch({
      "/api/new-app/preflight": () => PREFLIGHT_OK,
      "/api/new-app": () => ({
        error: "launch_failed",
        message: "GitHub API request failed: 500",
        created: [
          {
            kind: "repository",
            title: "guchi-apps/kakei-report",
            reference: "guchi-apps/kakei-report",
            url: "https://github.com/guchi-apps/kakei-report",
          },
        ],
      }),
    });
    // 失敗を返させるため、ハンドラのok判定を上書きする
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(init.body as string) : null;
        calls.push({ url, body });
        if (url === "/api/new-app/preflight") {
          return { ok: true, status: 200, json: async () => PREFLIGHT_OK } as Response;
        }
        return {
          ok: false,
          status: 409,
          json: async () => ({
            error: "launch_failed",
            message: "GitHub API request failed: 500",
            created: [
              {
                kind: "repository",
                title: "guchi-apps/kakei-report",
                reference: "guchi-apps/kakei-report",
                url: "https://github.com/guchi-apps/kakei-report",
              },
            ],
          }),
        } as Response;
      }),
    );

    await advanceToPlacement();
    fireEvent.click(screen.getByRole("button", { name: /次へ/ }));
    await waitFor(() => expect(screen.getByText("8件を作成します")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /立ち上げを開始/ }));

    await waitFor(() =>
      expect(screen.getByText("家計レポートの立ち上げは途中で止まりました")).toBeTruthy(),
    );
    const [link] = screen.getAllByRole("link", { name: /guchi-apps\/kakei-report/ });
    expect(link.getAttribute("href")).toBe("https://github.com/guchi-apps/kakei-report");
  });
});

describe("NewAppDialog の配置先（#6155）", () => {
  it("Cloudflare Workersを選ぶとVPSの欄が消え、VPSの2件を作らないまま確認へ進める", async () => {
    mockFetch({ "/api/new-app/preflight": () => PREFLIGHT_OK });
    await advanceToPlacement();

    fireEvent.click(screen.getByRole("button", { name: /Cloudflare Workers/ }));

    expect(screen.queryByText("種別")).toBeNull();
    expect(screen.queryByText("本番ポート")).toBeNull();
    expect(screen.getByText("https://kakei-report.guchi-apps.workers.dev/")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Durable Objects/ })).toBeTruthy();
    await waitFor(() =>
      expect(calls.at(-1)).toMatchObject({
        url: "/api/new-app/preflight",
        body: { target: "cloudflare", hostname: "" },
      }),
    );

    await waitFor(() =>
      expect((screen.getByRole("button", { name: /次へ/ }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: /次へ/ }));

    await waitFor(() => expect(screen.getByText(/ローカル準備とシークレット投入/)).toBeTruthy());
    expect(screen.queryByText(/VirtualHost/)).toBeNull();
  });
});
