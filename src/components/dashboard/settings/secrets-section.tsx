"use client";

import { useContext, useEffect, useRef } from "react";

import { SecretInputPanel } from "@/components/dashboard/secret-input-panel";
import { SecretSettingsContext } from "@/components/dashboard/secret-input-link";
import { Button } from "@/components/ui/button";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import { groupSecretInputRequests } from "@/lib/dispatch/secret-input";

/**
 * 設定の「秘密値」区分（#6500）。依頼中の秘密値をIssueごとの枠で並べる。
 *
 * **入力中の値は区分を離れると捨てる**（各フォームのstateにだけ置く。#6452）。
 */
export function SecretsSection({ dispatch }: { dispatch: DispatchStateHandle }) {
  const navigation = useContext(SecretSettingsContext);
  const focus = navigation?.focus ?? null;
  const focusKey = focus ? `${focus.repositoryFullName}#${focus.issueNumber}` : null;
  const focusRef = useRef<HTMLDivElement>(null);
  const scrolled = useRef(false);
  const groups = groupSecretInputRequests(dispatch.secretInputs);
  const hasFocusGroup = groups.some((group) => group.key === focusKey);

  // 枠は取得の後に描画されるので、現れてから1回だけ移る
  useEffect(() => {
    if (!hasFocusGroup || scrolled.current) return;
    scrolled.current = true;
    focusRef.current?.scrollIntoView?.({ block: "start" });
  }, [hasFocusGroup]);

  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs text-muted-foreground">
        エージェントが依頼した秘密値を登録します。値は暗号化してDeskMiniへ渡し、登録後に消します。Issueやコメントには残りません。
      </p>
      {!dispatch.isLoaded ? (
        <p className="text-sm text-muted-foreground">読み込み中...</p>
      ) : // 取得に失敗しても`isLoaded`は立つ。一度も取れていなければ「依頼は無い」と言えない（#6509）
      dispatch.fetchedAt === null ? (
        <div role="alert" className="flex flex-col items-center gap-2 rounded-md border p-6 text-center">
          <p className="text-sm text-muted-foreground">依頼の状態を取得できませんでした。</p>
          <Button variant="outline" size="sm" disabled={dispatch.isFetching} onClick={dispatch.refresh}>
            再読み込み
          </Button>
        </div>
      ) : (
        groups.length === 0 && (
          <p className="rounded-md border p-6 text-center text-sm text-muted-foreground">依頼中の秘密値はありません。</p>
        )
      )}
      {groups.map((group) => (
        <div key={group.key} ref={group.key === focusKey ? focusRef : undefined}>
          <SecretInputPanel
            repositoryFullName={group.repositoryFullName}
            issueNumber={group.issueNumber}
            dispatch={dispatch}
            onOpenIssue={navigation ? () => navigation.openIssue(group) : undefined}
          />
        </div>
      ))}
    </div>
  );
}
