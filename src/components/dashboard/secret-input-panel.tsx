"use client";

import { useId, useState } from "react";
import { CheckCircle2, Eye, EyeOff, KeyRound, Loader2, Send, TriangleAlert, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import {
  SECRET_CANCELED_INSTRUCTION,
  SECRET_REGISTERED_INSTRUCTION,
  selectSecretInputRequests,
  validateSecretValue,
  type SecretInputRequestView,
} from "@/lib/dispatch/secret-input";

/**
 * エージェントが依頼した秘密値の入力欄（#6452）。
 *
 * **入力した値はこのコンポーネントのstateにだけ置き、送った時点で消す**（下書き・localStorage・URLには残さない）。
 * 失敗したときも値は戻さず、入れ直してもらう。
 */
export function SecretInputPanel({
  repositoryFullName,
  issueNumber,
  dispatch,
}: {
  repositoryFullName: string;
  issueNumber: number;
  dispatch: DispatchStateHandle;
}) {
  const requests = selectSecretInputRequests(dispatch.secretInputs, repositoryFullName, issueNumber);
  const [notifyError, setNotifyError] = useState<string | null>(null);
  if (requests.length === 0) return null;

  const registered = requests.filter((request) => request.status === "registered");
  // 取り消しの行は、セッションへの連絡が要る間だけ返ってくる
  const canceled = requests.filter((request) => request.status === "canceled");
  const open = requests.filter((request) => request.status !== "registered" && request.status !== "canceled");
  const unsent =
    open.length === 0 ? [...registered, ...canceled].filter((r) => r.notify === "failed" || r.notify === "none") : [];
  // 連絡済みの登録は、次に送る1行を選ぶときに数えない（`notifySecretRegistered`と同じ分け方）
  const unnotified = registered.filter((request) => request.notify !== "sent");
  const canceledOnly = unnotified.length === 0 && canceled.length > 0;
  const instruction = open.length === 0 && unnotified.length === 0 ? SECRET_CANCELED_INSTRUCTION : SECRET_REGISTERED_INSTRUCTION;
  const attention = open.some((r) => r.status !== "submitted") || unsent.length > 0;

  async function resend(id: string) {
    setNotifyError(null);
    const result = await dispatch.controlSecretInput({ id, action: "notify" });
    if (!result.ok) setNotifyError(result.message);
  }

  return (
    <section
      data-testid="secret-input-panel"
      // `shrink-0`が無いと、Issue詳細の縦並びのスクロール領域で高さ0まで潰れて枠線だけになる（`overflow-hidden`のため）
      className={`shrink-0 overflow-hidden rounded-md border bg-card ${attention ? "border-amber-500/50" : ""}`}
    >
      <header className={`flex items-start gap-2.5 border-b p-3 ${attention ? "border-amber-500/50 bg-amber-500/10" : ""}`}>
        <KeyRound className="mt-0.5 size-4 shrink-0" aria-hidden />
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{open.length > 0
              ? "秘密値の入力"
              : canceledOnly
                ? "秘密値の入力の依頼を取り消しました"
                : "秘密値を登録しました"}</h3>
          <p className="text-xs text-muted-foreground">
            値は暗号化してDeskMiniへ渡し、登録後に消します。Issueやコメントには残りません。
          </p>
        </div>
      </header>

      <div className="flex flex-col divide-y">
        {/* 依頼し直されて登録先が変わったら作り直し、入力中の値を持ち越さない */}
        {open.map((request) => (
          <SecretInputForm
            key={`${request.id}:${request.opReference}:${request.githubName}`}
            request={request}
            dispatch={dispatch}
          />
        ))}
        {registered.map((request) => (
          <p key={request.id} className="flex items-center gap-1.5 p-3 text-xs">
            <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
            <span className="min-w-0 break-all">
              <span className="font-mono">{request.key}</span> を登録しました
              {request.notify === "sending" && "（セッションへ連絡中）"}
              {request.notify === "sent" && "（セッションへ連絡済み）"}
            </span>
          </p>
        ))}
        {canceled.map((request) => (
          <p key={request.id} className="break-all p-3 text-xs">
            <span className="font-mono">{request.key}</span> の依頼を取り消しました
            {request.notify === "sending" && "（セッションへ連絡中）"}
          </p>
        ))}
      </div>

      {unsent.length > 0 && (
        <div className="flex flex-col gap-2 border-t p-3 text-xs">
          <p className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>
              {canceledOnly ? "取り消しましたが、" : "登録は済みましたが、"}セッションへまだ知らせていません。
              {unsent[0].notifyFailure && `（${unsent[0].notifyFailure}）`}
            </span>
          </p>
          <Button
            size="sm"
            className="self-start"
            disabled={dispatch.isSubmitting}
            onClick={() => void resend(unsent[0].id)}
          >
            {dispatch.isSubmitting ? <Loader2 className="animate-spin" /> : <Send />}
            もう一度知らせる
          </Button>
          {notifyError && <p className="text-destructive">{notifyError}</p>}
        </div>
      )}

      {(open.length > 0 || unsent.length > 0) && (
        <p className="border-t p-3 text-[11px] leading-relaxed text-muted-foreground">
          {open.length > 1 ? "すべて登録すると" : "登録すると"}、セッションへ次の1行を送ります:「
          {instruction}」
          {open.length === 1 && unnotified.length === 0 && (
            <>
              <br />
              依頼を取り消すと、次の1行を送ります:「{SECRET_CANCELED_INSTRUCTION}」
            </>
          )}
        </p>
      )}
    </section>
  );
}

function SecretInputForm({ request, dispatch }: { request: SecretInputRequestView; dispatch: DispatchStateHandle }) {
  const inputId = useId();
  const [value, setValue] = useState("");
  const [visible, setVisible] = useState(false);
  const [replace, setReplace] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = request.status === "submitted";

  async function submit() {
    const checked = validateSecretValue(value);
    if (!checked.ok) {
      setError(checked.message);
      return;
    }
    setError(null);
    setValue("");
    setVisible(false);
    const result = await dispatch.controlSecretInput({
      id: request.id,
      action: "submit",
      value: checked.value,
      replace: request.canReplace && replace,
    });
    setReplace(false);
    if (!result.ok) setError(result.message);
  }

  async function cancel() {
    setValue("");
    setError(null);
    const result = await dispatch.controlSecretInput({ id: request.id, action: "cancel" });
    if (!result.ok) setError(result.message);
  }

  return (
    <form
      className="flex flex-col gap-2 p-3"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Label htmlFor={inputId} className="break-all font-mono text-sm font-semibold">
        {request.key}
      </Label>
      <p className="text-sm">{request.purpose}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
        <dt>1Password</dt>
        <dd className="break-all font-mono">{request.opReference}</dd>
        <dt>GitHub secret</dt>
        <dd className="break-all font-mono">
          {request.githubName}（{request.repositoryFullName}）
        </dd>
      </dl>

      {submitting ? (
        <p className="flex items-center gap-1.5 text-xs">
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
          DeskMiniで登録しています
        </p>
      ) : (
        <>
          {request.failureMessage && (
            <p className="flex items-start gap-1.5 text-xs text-destructive">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              {request.failureMessage}
            </p>
          )}
          <div className="flex gap-2">
            <Input
              id={inputId}
              type={visible ? "text" : "password"}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              // ブラウザ・パスワードマネージャーに保存させない
              autoComplete="new-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
              placeholder="値を貼り付け"
              className="font-mono"
              disabled={dispatch.isSubmitting}
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={visible ? "値を隠す" : "値を表示"}
              onClick={() => setVisible((prev) => !prev)}
            >
              {visible ? <EyeOff /> : <Eye />}
            </Button>
          </div>
          {request.canReplace && (
            <Label className="flex items-center gap-2 text-xs font-normal">
              <Checkbox checked={replace} onCheckedChange={(checked) => setReplace(checked === true)} />
              登録済みの値を、入力した値で置き換える
            </Label>
          )}
          {error && <p className="text-xs text-destructive">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={value === "" || dispatch.isSubmitting}>
              {dispatch.isSubmitting ? <Loader2 className="animate-spin" /> : <KeyRound />}
              登録する
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={dispatch.isSubmitting} onClick={() => void cancel()}>
              <X />
              依頼を取り消す
            </Button>
          </div>
        </>
      )}
    </form>
  );
}
