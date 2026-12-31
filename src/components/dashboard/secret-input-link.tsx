"use client";

import { createContext, useContext } from "react";
import { ArrowRight, KeyRound } from "lucide-react";

import { FlowActions } from "@/components/dashboard/check-flow/flow-actions";
import { Button } from "@/components/ui/button";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import { selectSecretInputRequests, summarizeSecretRequests } from "@/lib/dispatch/secret-input";

export type SecretSettingsTarget = { repositoryFullName: string; issueNumber: number };

/**
 * Issue詳細と設定画面「秘密値」を行き来する導線（#6500）。画面の切り替えはシェルが持つ。
 */
export const SecretSettingsContext = createContext<{
  /** 開いたときに見せる枠 */
  focus: SecretSettingsTarget | null;
  openSecretSettings: (target: SecretSettingsTarget) => void;
  openIssue: (target: SecretSettingsTarget) => void;
} | null>(null);

/** Issue詳細の案内カード。**入力欄は置かず、設定画面の該当の枠へ移る**（#6500） */
export function SecretInputLink({
  repositoryFullName,
  issueNumber,
  dispatch,
}: SecretSettingsTarget & { dispatch: DispatchStateHandle }) {
  const navigation = useContext(SecretSettingsContext);
  const requests = selectSecretInputRequests(dispatch.secretInputs, repositoryFullName, issueNumber);
  if (requests.length === 0) return null;

  const { open, unsent, canceledOnly, attention } = summarizeSecretRequests(requests);
  const [title, action] =
    open.length > 0
      ? attention
        ? [`秘密値の入力が必要です（${open.length}件）`, "設定で登録する"]
        : ["秘密値を登録しています", "設定で確認する"]
      : unsent.length > 0
        ? [`秘密値の${canceledOnly ? "依頼の取り消し" : "登録"}をセッションへ知らせていません`, "設定を開く"]
        : [canceledOnly ? "秘密値の入力の依頼を取り消しました" : "秘密値を登録しました", "設定で確認する"];
  const keys = (open.length > 0 ? open : requests).map((request) => request.key).join("、");

  return (
    <section
      data-testid="secret-input-link"
      className={`flex flex-col gap-2 rounded-md border bg-card p-3 ${attention ? "border-amber-500/50 bg-amber-500/10" : ""}`}
    >
      <div className="flex items-start gap-2.5">
        <KeyRound className="mt-0.5 size-4 shrink-0" aria-hidden />
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{title}</h3>
          <p className="break-all font-mono text-xs text-muted-foreground">{keys}</p>
        </div>
      </div>
      <FlowActions>
<Button
        size="sm"
        variant={attention ? "default" : "outline"}
        className="self-start"
        onClick={() => navigation?.openSecretSettings({ repositoryFullName, issueNumber })}
      >
        {action}
        <ArrowRight />
      </Button>
</FlowActions>
    </section>
  );
}
