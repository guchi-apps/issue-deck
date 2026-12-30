import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

import { decideAccess, toAccessSubject } from "@/lib/access/client";
import { getRequestOrigin } from "@/lib/request-origin";
import {
  isSessionCutOff,
  sessionStartedAt,
  shouldAutoStartSso,
  SSO_SIGNED_OUT_COOKIE,
  SSO_SIGNED_OUT_MAX_AGE,
} from "@/lib/sso/flow";
import { signOutThisApp } from "@/lib/supabase/sign-out";

/**
 * ログインと利用許可の判定。**公開するのはここに挙げたパスだけで、それ以外は許可された利用者
 * にしか返さない**（`/api/*` も含む）。機器連携などを足すときは、ルート側で認証したうえで足す。
 * `/api/app-version` はデプロイのヘルスチェックが未ログインで叩く。
 */
const PUBLIC_PATHS = ["/login", "/auth/signin", "/auth/sso", "/auth/signout", "/api/app-version"];

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

export async function updateSession(request: NextRequest) {
  const refreshedCookies: { name: string; value: string; options: CookieOptions }[] = [];

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          refreshedCookies.push(...cookiesToSet);
        },
      },
    },
  );

  // getUser() は Supabase 側でトークンを検証させる
  const {
    data: { user: authenticatedUser },
    error,
  } = await supabase.auth.getUser();

  // 通信不達・5xx・レート制限は「今は確認できない」。通さないが、ログアウトもさせない
  const authUnreachable =
    !!error && (error.name === "AuthRetryableFetchError" || error.status === 429);

  const decision =
    authenticatedUser && !authUnreachable ? await decideAccess(toAccessSubject(authenticatedUser)) : null;
  let allowed = decision?.allowed === true;

  // 全アプリからのログアウト以前に作ったセッションは破棄する
  let cutOff = false;
  if (allowed && decision?.sessionsInvalidBefore != null) {
    const { data } = await supabase.auth.getSession();
    const startedAt = sessionStartedAt(data.session?.access_token ?? "");
    if (isSessionCutOff(startedAt, decision.sessionsInvalidBefore)) {
      await signOutThisApp(supabase);
      allowed = false;
      cutOff = true;
    }
  }

  function withCookies<T extends NextResponse>(response: T): T {
    refreshedCookies.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
    // ログアウトさせた端末を、操作なしで入り直させない
    if (cutOff) {
      response.cookies.set(SSO_SIGNED_OUT_COOKIE, "1", {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: SSO_SIGNED_OUT_MAX_AGE,
      });
    }
    return response;
  }

  const { pathname, search } = request.nextUrl;
  const origin = getRequestOrigin(request);

  if (allowed || isPublicPath(pathname)) {
    return withCookies(NextResponse.next({ request }));
  }

  if (authUnreachable) {
    return withCookies(
      new NextResponse("ログイン状態を確認できませんでした。時間をおいて再読み込みしてください。", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "5", "cache-control": "no-store" },
      }),
    );
  }

  if (pathname.startsWith("/api/")) {
    return withCookies(NextResponse.json({ error: "unauthorized" }, { status: 401 }));
  }

  // このアプリのセッションが無いときだけ、操作なしで共通ログインへ送る。
  // セッションはあるのに許可が無い場合は送らない（往復させず、ログイン画面で止める）
  if (
    !authenticatedUser &&
    shouldAutoStartSso({
      method: request.method,
      accept: request.headers.get("accept"),
      signedOut: request.cookies.has(SSO_SIGNED_OUT_COOKIE),
    })
  ) {
    const startUrl = new URL("/auth/signin", origin);
    startUrl.searchParams.set("next", `${pathname}${search}`);
    return withCookies(NextResponse.redirect(startUrl));
  }

  const loginUrl = new URL("/login", origin);
  loginUrl.searchParams.set("callbackUrl", pathname);
  if (authenticatedUser) loginUrl.searchParams.set("error", "not_allowed");
  return withCookies(NextResponse.redirect(loginUrl));
}
