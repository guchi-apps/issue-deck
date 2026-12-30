import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * このアプリのセッションだけを破棄する。Supabase は複数アプリで共有していて、`signOut()` の既定
 * （global）は他アプリ・他端末までログアウトさせるため、必ずこの関数を通す。
 */
export function signOutThisApp(supabase: { auth: Pick<SupabaseClient["auth"], "signOut"> }) {
  return supabase.auth.signOut({ scope: "local" });
}
