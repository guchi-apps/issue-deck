import { beforeEach, describe, expect, it, vi } from "vitest";

const { upsert, githubFetch } = vi.hoisted(() => ({ upsert: vi.fn(), githubFetch: vi.fn() }));

vi.mock("@/lib/db", () => ({
  db: {
    sharedToken: { findUnique: vi.fn().mockResolvedValue({ id: "t1", name: "EXAMPLE_TOKEN" }) },
    sharedTokenInspection: { upsert },
    repository: {
      findFirst: vi.fn().mockResolvedValue({ installation: { installationId: 1 } }),
      findMany: vi.fn().mockResolvedValue([{ fullName: "guchi-apps/old-app" }]),
    },
  },
}));
vi.mock("@/lib/github/app-auth", () => ({ getInstallationToken: vi.fn().mockResolvedValue("installation-token") }));
vi.mock("@/lib/github/request", () => ({ GITHUB_API: "https://api.github.com", githubFetch }));
vi.mock("@/lib/claude/shared-token-purpose", () => ({ suggestSharedTokenPurpose: vi.fn().mockResolvedValue(null) }));

import { checkSharedTokenUsage, classifyReference, redactSecretLikeText } from "@/lib/shared-token-usage-check";

function item(repository: string, path: string, isPrivate = false) {
  return {
    path,
    html_url: `https://github.com/${repository}/blob/main/${path}`,
    repository: { full_name: repository, private: isPrivate },
    text_matches: [{ fragment: "const key = process.env.EXAMPLE_TOKEN;" }],
  };
}

function searchResponse(items: unknown[]) {
  return Response.json({ total_count: items.length, incomplete_results: false, items });
}

beforeEach(() => {
  vi.clearAllMocks();
  // 検索の間隔と、到達確認のキャッシュを持ち越さない
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1_000 });
  vi.setSystemTime(Date.now() + 60 * 60 * 1000);
});

async function run(canaryPrivate: boolean) {
  githubFetch.mockImplementation(async (url: string) =>
    decodeURIComponent(url).includes("SHARED_TOKEN_API_SECRET")
      ? searchResponse([item("guchi-apps/some-app", "src/a.ts", canaryPrivate)])
      : searchResponse([item("guchi-apps/old-app", "src/a.ts")]),
  );
  const promise = checkSharedTokenUsage("t1");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await promise).toBe(true);
  return upsert.mock.calls[0][0].create;
}

describe("checkSharedTokenUsage", () => {
  it("非公開リポジトリに届いていれば調べ切れたとし、アーカイブ済みの参照は数えない", async () => {
    expect(await run(true)).toMatchObject({ references: [], incompleteReason: null });
  });

  it("非公開の結果が出なければ、参照0件でも調べ切れていないことにする", async () => {
    expect((await run(false)).incompleteReason).toContain("非公開リポジトリ");
  });
});

describe("classifyReference", () => {
  it("コード・文書・語が近いだけを分ける", () => {
    const hit = ["EXAMPLE_TOKEN=..."];
    expect(classifyReference("guchi-apps/a", "src/x.ts", hit, "EXAMPLE_TOKEN")).toBe("code");
    expect(classifyReference("guchi-apps/a", "docs/x.tsv", hit, "EXAMPLE_TOKEN")).toBe("doc");
    expect(classifyReference("guchi-apps/a", "README.md", hit, "EXAMPLE_TOKEN")).toBe("doc");
    expect(classifyReference("guchi-apps/a", "src/x.ts", ["example token"], "EXAMPLE_TOKEN")).toBe("loose");
  });
});

describe("redactSecretLikeText", () => {
  it("鍵らしい文字列は伏せ、定数名とパスは残す", () => {
    expect(redactSecretLikeText('EXAMPLE_SHARED_TOKEN_NAME="aB3dE6gH9jK2mN5pQ8sT1vW4"')).toBe(
      'EXAMPLE_SHARED_TOKEN_NAME="[伏せ字]"',
    );
    expect(redactSecretLikeText("src/lib/shared-token-reader.ts")).toBe("src/lib/shared-token-reader.ts");
  });
});
