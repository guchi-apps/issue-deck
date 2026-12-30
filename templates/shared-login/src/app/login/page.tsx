import { safeNextPath } from "@/lib/request-origin";

const errorMessages: Record<string, string> = {
  not_allowed: "このアカウントには利用の許可がありません。",
  auth_failed: "ログインに失敗しました。もう一度お試しください。",
  sso_unavailable: "共通ログインに接続できません。時間をおいてもう一度お試しください。",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const next = safeNextPath(typeof params.callbackUrl === "string" ? params.callbackUrl : null);
  const error = typeof params.error === "string" ? (errorMessages[params.error] ?? errorMessages.auth_failed) : null;

  return (
    <main style={{ display: "grid", placeItems: "center", minHeight: "100dvh", textAlign: "center", padding: 24 }}>
      <div style={{ display: "grid", gap: 16 }}>
        <h1>{"__APP_TITLE__"}</h1>
        {error ? <p role="alert">{error}</p> : null}
        <a href={`/auth/signin?next=${encodeURIComponent(next)}`}>ログイン</a>
        {error ? (
          <form method="post" action="/auth/signout">
            <button type="submit">ログアウトする</button>
          </form>
        ) : null}
      </div>
    </main>
  );
}
