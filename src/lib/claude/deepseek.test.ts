import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getClaudeApiUsageSummary, resetClaudeApiUsage } from "@/lib/claude/api-usage";
import { resetApiCreditState } from "@/lib/claude/credit";
import { areAllRepositoriesPublic, clearDeepSeekPublicCache, readDeepSeekBalance } from "@/lib/claude/deepseek";
import { callClaudeMessages } from "@/lib/claude/request";

const { findUnique, findFirst, readSharedTokenValue } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findFirst: vi.fn(),
  readSharedTokenValue: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: { appSetting: { findUnique }, repository: { findFirst } } }));
vi.mock("@/lib/shared-token-reader", () => ({ readSharedTokenValue }));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn().mockResolvedValue("gh-token") }));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** GitHubへの公開確認には`private`を、それ以外にはモデルの応答を返す */
function stubFetch(privateRepos: string[] = []) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.startsWith("https://api.github.com/repos/")) {
      return jsonResponse({ private: privateRepos.includes(url.replace("https://api.github.com/repos/", "")) });
    }
    return jsonResponse({ model: "DeepSeek-V4.1-Flash", usage: { input_tokens: 10, output_tokens: 5 } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function sentTo(fetchMock: ReturnType<typeof stubFetch>) {
  return fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/v1/messages"));
}

const call = (repositories?: string[], content: unknown = "本文") =>
  callClaudeMessages({
    feature: "comment_summary",
    token: "oauth",
    repositories,
    body: { max_tokens: 10, messages: [{ role: "user", content }] },
  });

beforeEach(() => {
  findUnique.mockResolvedValue({ appAiModel: "deepseek-flash", appAiModelReasoning: "deepseek-flash" });
  findFirst.mockResolvedValue({ private: false, installation: { installationId: "1" } });
  readSharedTokenValue.mockImplementation(async (name: string) => (name === "DEEPSEEK_API_KEY" ? "sk-ds" : null));
  clearDeepSeekPublicCache();
  resetClaudeApiUsage();
  resetApiCreditState();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DeepSeekへの振り分け（callClaudeMessages）", () => {
  it("公開リポジトリが対象ならDeepSeekへ思考を切って送り、指定のモデル名で記録する", async () => {
    const fetchMock = stubFetch();
    await call(["example/public"]);

    const [url, init] = sentTo(fetchMock)[0];
    expect(url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    expect((init?.headers as Record<string, string>)["x-api-key"]).toBe("sk-ds");
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "deepseek-flash", thinking: { type: "disabled" } });
    const models = getClaudeApiUsageSummary().features.flatMap((feature) => feature.models);
    expect(models.map((entry) => entry.model)).toEqual(["deepseek-flash"]);
  });

  it.each([
    ["対象リポジトリが無い", undefined, "本文"],
    ["非公開が混じる", ["example/public", "example/secret"], "本文"],
    ["画像を含む", ["example/public"], [{ type: "image", source: {} }]],
  ])("%sときはClaudeの既定モデルで送る", async (_label, repositories, content) => {
    const fetchMock = stubFetch(["example/secret"]);
    await call(repositories as string[] | undefined, content);

    const [url, init] = sentTo(fetchMock)[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(String(init?.body)).model).toBe("claude-haiku-5-5");
  });

  it("全体レビューの判断の推奨は公開リポジトリが対象でもDeepSeekへ送らない（#6298）", async () => {
    const fetchMock = stubFetch();
    await callClaudeMessages({
      feature: "release_review_recommend",
      token: "oauth",
      repositories: ["example/public"],
      body: { max_tokens: 10, messages: [{ role: "user", content: "本文" }] },
    });

    const [url, init] = sentTo(fetchMock)[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(String(init?.body)).model).toBe("claude-sonnet-5-6");
  });

  it("キーが未登録ならClaudeへ戻さず失敗する", async () => {
    readSharedTokenValue.mockResolvedValue(null);
    const fetchMock = stubFetch();

    await expect(call(["example/public"])).rejects.toThrow("DEEPSEEK_API_KEY");
    expect(sentTo(fetchMock)).toHaveLength(0);
  });
});

describe("areAllRepositoriesPublic", () => {
  it("DBで非公開・未登録なら公開と扱わない", async () => {
    stubFetch();
    findFirst.mockResolvedValue({ private: true, installation: { installationId: "1" } });
    expect(await areAllRepositoriesPublic(["example/secret"])).toBe(false);
    findFirst.mockResolvedValue(null);
    expect(await areAllRepositoriesPublic(["example/unknown"])).toBe(false);
  });

  it("DBが公開でもGitHubが非公開と答えたら公開と扱わない", async () => {
    stubFetch(["example/turned-private"]);
    expect(await areAllRepositoriesPublic(["example/turned-private"])).toBe(false);
  });
});

describe("readDeepSeekBalance", () => {
  it("残高の文字列を数値にする", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          is_available: true,
          balance_infos: [{ currency: "USD", total_balance: "12.50", granted_balance: "0.00", topped_up_balance: "12.50" }],
        }),
      ),
    );
    expect(await readDeepSeekBalance()).toEqual({
      keyRegistered: true,
      isAvailable: true,
      balances: [{ currency: "USD", total: 12.5, granted: 0, toppedUp: 12.5 }],
    });
  });

  it("キーが未登録なら問い合わせない", async () => {
    readSharedTokenValue.mockResolvedValue(null);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await readDeepSeekBalance()).toEqual({ keyRegistered: false, isAvailable: null, balances: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
