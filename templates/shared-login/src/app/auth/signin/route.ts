import { NextResponse, type NextRequest } from "next/server";

import { accessApiBaseUrl, sendAccessHeartbeat } from "@/lib/access/client";
import { getRequestOrigin, safeNextPath } from "@/lib/request-origin";
import {
  buildAuthorizeUrl,
  createPendingLogin,
  SSO_CALLBACK_PATH,
  SSO_PENDING_COOKIE_PATH,
  SSO_SIGNED_OUT_COOKIE,
  ssoPendingCookieName,
  stalePendingCookieNames,
} from "@/lib/sso/flow";

/** 共通ログイン（StatusHub）を開始する。このアプリから直接 Google へは行かない */
export async function GET(request: NextRequest) {
  const origin = getRequestOrigin(request);
  const next = safeNextPath(request.nextUrl.searchParams.get("next"));

  // StatusHub へ届かない・アプリ別トークンが無いときは、送らずにログイン画面で止める
  if (!(await sendAccessHeartbeat())) {
    return NextResponse.redirect(`${origin}/login?error=sso_unavailable`);
  }

  const pending = createPendingLogin(next);
  const response = NextResponse.redirect(
    buildAuthorizeUrl({ baseUrl: accessApiBaseUrl(), redirectUri: `${origin}${SSO_CALLBACK_PATH}`, pending }),
  );
  for (const name of stalePendingCookieNames(request.cookies.getAll().map((cookie) => cookie.name))) {
    response.cookies.set(name, "", { path: SSO_PENDING_COOKIE_PATH, maxAge: 0 });
  }
  response.cookies.set(ssoPendingCookieName(pending.state), JSON.stringify(pending), {
    httpOnly: true,
    sameSite: "lax",
    secure: origin.startsWith("https:"),
    path: SSO_PENDING_COOKIE_PATH,
    maxAge: 600,
  });
  response.cookies.delete(SSO_SIGNED_OUT_COOKIE);
  return response;
}
