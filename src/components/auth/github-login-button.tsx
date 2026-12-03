"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Loader2, LogIn } from "lucide-react";

import { Button } from "@/components/ui/button";
import { SLOW_LOADING_THRESHOLD_MS } from "@/lib/loading-screen-message";
import { NATIVE_AUTH_CANCELLED_EVENT } from "@/lib/native-push";
import { startGithubOAuth } from "@/lib/supabase/github-oauth";

export function GithubLoginButton({ disabled = false }: { disabled?: boolean }) {
  const searchParams = useSearchParams();
  const [pending, setPending] = useState(false);

  // GitHubへの移動はサーバーの応答を待つ間この画面が残るので、押したことが分かる表示にして
  // 二度押しを防ぐ（#5846）。**移動しないまま終わる経路があるので必ず戻す**——戻る操作（bfcache）、
  // iOSアプリの認証シートのキャンセル、そしてどちらの合図も来ない場合（合図を持たない古いビルド・
  // 通信の中断）に備えた時間切れ
  useEffect(() => {
    if (!pending) return;
    const release = () => setPending(false);
    const timerId = window.setTimeout(release, SLOW_LOADING_THRESHOLD_MS);
    window.addEventListener("pageshow", release);
    window.addEventListener(NATIVE_AUTH_CANCELLED_EVENT, release);
    return () => {
      window.clearTimeout(timerId);
      window.removeEventListener("pageshow", release);
      window.removeEventListener(NATIVE_AUTH_CANCELLED_EVENT, release);
    };
  }, [pending]);

  async function handleLogin() {
    const next = searchParams.get("callbackUrl") ?? "/dashboard";
    setPending(true);
    try {
      await startGithubOAuth(next);
    } catch (error) {
      setPending(false);
      throw error;
    }
  }

  return (
    <Button className="w-full" onClick={handleLogin} disabled={disabled || pending} aria-busy={pending}>
      {pending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <LogIn />}
      {pending ? "GitHubへ移動しています" : "GitHubで始める"}
    </Button>
  );
}
