import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

// ホストの鍵で別のホストを対象にする呼び出しを、ホストを受け取る受け口がすべて拒否することを確かめる（#6621）。
// 拒否はどの処理よりも先なので、DBは鍵の照合と対象の読み出しだけを用意する
vi.mock("@/lib/db", () => ({
  db: {
    dispatchHostKey: {
      findUnique: async () => ({ id: "1", host: "alpha", lastUsedAt: new Date() }),
      update: async () => ({}),
    },
    dispatchJob: {
      findUnique: async () => ({ kind: "RELEASE_REVIEW", prNumber: 1, baseSha: "a", headSha: "b", claimedByHost: "beta" }),
    },
    publicationFix: { findFirst: async () => ({ mode: "salvage", publication: { status: "done" } }) },
    sessionPlanRequest: { findUnique: async () => ({ hostName: "beta" }) },
    sessionQuestionRequest: { findUnique: async () => ({ hostName: "beta" }) },
  },
}));
vi.mock("@/lib/preview-mode", () => ({ previewModeGuard: () => null }));
// 一部の受け口は読み込み時にGitHub Appの設定を読む
vi.stubEnv("GITHUB_APP_ID", "1");
vi.stubEnv("GITHUB_APP_PRIVATE_KEY_BASE64", "ZHVtbXk=");

type Handler = (request: NextRequest) => Promise<Response>;

const window = () => ({ usedPercent: 1, windowMinutes: 300, resetsAt: new Date().toISOString() });
const repo = { repository: "example/app", issue: 1 };
const job = { jobId: "abcdefgh12345678", host: "beta" };
const CASES: [string, string, "GET" | "POST", Record<string, unknown>][] = [
  ["claim", "./claim/route", "POST", { host: "beta" }],
  ["hosts", "./hosts/route", "POST", { host: "beta", repositories: [] }],
  ["report", "./report/route", "POST", { ...job, status: "succeeded" }],
  ["sessions", "./sessions/route", "POST", { host: "beta", sessions: [] }],
  ["ended", "./sessions/ended/route", "POST", { host: "beta", tmuxSessionName: "app-issue-1" }],
  ["started", "./sessions/started/route", "POST", { ...repo, host: "beta", tmuxSessionName: "app-issue-1" }],
  ["interrupted", "./sessions/interrupted/route", "POST", { ...repo, hostName: "beta", tmuxSessionName: "app-issue-1" }],
  ["secret take", "./sessions/secret-input/route", "POST", { ...job, action: "take" }],
  ["timeline", "./sessions/timeline/route", "POST", { host: "beta", sessionId: "s", events: [] }],
  ["plan", "./sessions/plan/route", "POST", { ...repo, plan: "計画", hostName: "beta" }],
  [
    "question",
    "./sessions/question/route",
    "POST",
    { ...repo, hostName: "beta", questions: [{ question: "どれ？", header: "h", options: [{ label: "a" }, { label: "b" }] }] },
  ],
  ["artifact", "./sessions/artifact/route", "POST", { ...repo, hostName: "beta", html: "<p>a</p>", sourcePath: "/tmp/a.html" }],
  ["chat-turn", "./chat-turn/route", "POST", { ...job, status: "succeeded" }],
  ["chat-turn get", `./chat-turn/route`, "GET", {}],
  ["input-stash", "./input-stash/route", "POST", { ...job, content: "a", tmuxSessionName: "app-issue-1" }],
  ["ios snapshots", "./ios-widget-snapshots/route", "POST", { ...job, commitSha: "a".repeat(40), images: {} }],
  ["review-fix", "./review-fix/route", "POST", { ...job, action: "validate" }],
  ["release-review", "./release-review-context/route", "GET", {}],
  ["release-fix", "./release-fix-context/route", "GET", {}],
  ["plan decision", "./sessions/plan/decision/route", "GET", {}],
  ["plan release", "./sessions/plan/decision/route", "POST", { id: "x" }],
  ["plan delivery", "./sessions/plan/delivery/route", "POST", { id: "x", status: "PROCESSED", exitCode: 0 }],
  ["question decision", "./sessions/question/decision/route", "GET", {}],
  ["question release", "./sessions/question/decision/route", "POST", { id: "x" }],
  ["session-usage", "./session-usage/route", "POST", { host: "beta", reportedAt: new Date().toISOString(), sessions: [] }],
  ["review-usage", "./review-usage/route", "POST", { host: "beta", reports: [] }],
  ["codex-usage", "./codex-usage/route", "POST", { host: "beta", observedAt: new Date().toISOString(), primary: window(), secondary: window() }],
  ["gemini-usage", "./gemini-usage/route", "POST", { host: "beta", observedAt: new Date().toISOString(), primary: window(), secondary: window() }],
  ["dependency-wait suspend", "./dependency-wait/suspend/route", "POST", { id: "x", host: "beta", session: "app-issue-1", phase: "done" }],
  ["dependency-wait sweep", "./dependency-wait/sweep/route", "POST", { host: "beta" }],
  ["recovery sweep","../repositories/deploy-recovery-series/sweep/route", "POST", { host: "beta" }],
];

describe("ホストの鍵と対象ホストの照合", () => {
  it.each(CASES)("%sは別のホストを対象にできない", async (_label, path, method, body) => {
    const route = (await import(/* @vite-ignore */ path)) as Record<"GET" | "POST", Handler>;
    const query = `jobId=${job.jobId}&host=beta&id=x`;
    const request = new NextRequest(`http://localhost/api?${query}`, {
      method,
      headers: { authorization: "Bearer dsk_alpha", "content-type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    });
    const res = await route[method](request);
    expect(res.status).toBe(403);
  });
});
