import { excerpt, type CheckContext } from "@/lib/check-flow/context";

/**
 * 「ここまで何をしたか／なぜ確認が必要か／押すとどうなるか」の枠（#6677）。
 * AIが書いていなければ、本文と直近のコメントの抜粋を代わりに出す。
 */
export function CheckContextCard({
  context,
  defaultEffect,
  fallbackBody,
  fallbackComment,
}: {
  context: CheckContext | null;
  /** AIが「押すと」を書いていないときに使う、画面側の説明 */
  defaultEffect?: string | null;
  fallbackBody?: string | null;
  fallbackComment?: string | null;
}) {
  const rows: Array<[string, string]> = [];
  if (context?.done) rows.push(["ここまで", context.done]);
  if (context?.why) rows.push(["確認の理由", context.why]);
  const effect = context?.effect ?? defaultEffect;
  if (effect) rows.push(["押すと", effect]);
  const body = !context && fallbackBody ? excerpt(fallbackBody) : "";
  const comment = !context && fallbackComment ? excerpt(fallbackComment) : "";
  if (rows.length === 0 && !body && !comment) return null;

  return (
    <section
      aria-label="確認の背景"
      data-testid="check-context"
      className="flex flex-col gap-2 rounded-lg bg-muted px-3 py-2.5 text-[13px]"
    >
      {rows.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="whitespace-nowrap text-muted-foreground">{label}</dt>
              <dd className="min-w-0 break-words">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {body && (
        <div>
          <p className="text-xs text-muted-foreground">本文</p>
          <p className="line-clamp-4 whitespace-pre-line break-words">{body}</p>
        </div>
      )}
      {comment && (
        <div>
          <p className="text-xs text-muted-foreground">直近のコメント</p>
          <p className="line-clamp-4 whitespace-pre-line break-words">{comment}</p>
        </div>
      )}
    </section>
  );
}
