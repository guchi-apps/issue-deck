import { NextResponse, type NextRequest } from "next/server";

import { getRequestOrigin } from "@/lib/request-origin";
import { SSO_SIGNED_OUT_COOKIE, SSO_SIGNED_OUT_MAX_AGE } from "@/lib/sso/flow";
import { createClient } from "@/lib/supabase/server";
import { signOutThisApp } from "@/lib/supabase/sign-out";

/** このアプリだけをログアウトする。先読みで実行されないよう POST で受ける */
export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { error } = await signOutThisApp(supabase);
  if (error) console.error("ログアウトに失敗:", error.message);

  const response = NextResponse.redirect(new URL("/login", getRequestOrigin(request)), 303);
  // 共通ログインが残っていても、直後に自動で入り直さずログイン画面で止める
  response.cookies.set(SSO_SIGNED_OUT_COOKIE, "1", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: SSO_SIGNED_OUT_MAX_AGE,
  });
  return response;
}
