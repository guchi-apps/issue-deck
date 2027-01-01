import { NextResponse, type NextRequest } from "next/server";

import { authorizeDispatch, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchHostName, parseDispatchTarget } from "@/lib/dispatch/dispatch-job";
import { escalateInterruptedSession } from "@/lib/dispatch/session-escalation";
import {
  parseDispatchSessionName,
  parseRemoteControlUrl,
  parseSessionInterruptedReason,
} from "@/lib/dispatch/session-state";
import {
  markInterruptionEscalationPending,
  recordDispatchSessionInterruption,
} from "@/lib/dispatch/sessions";

/** コメントに載せる`detail`の上限。pollerが持つ固定の文言しか来ないので短くてよい */
const MAX_DETAIL_LENGTH = 200;

/**
 * 中断・停滞したまま止まっているセッションの引き上げ（#1971・#2280・#2655・#2844・#3174）。
 *
 * 送るのは`scripts/session-notify.sh`で、入口はpollerが合成する`SessionInterrupted`。原因は
 * `reason`で6種類ある。
 *   - `api_error`: Claude CodeがAPIの一時エラーを再試行しきるとturnが打ち切られ、
 *     **`Stop`フックが飛ばない**ため、フックだけを待っていると誰にも伝わらない。pollerが
 *     自動再開を上限まで試したあとに叩く
 *   - `tool_call_stall`: ツールを呼び出したつもりでテキストに書いただけで実際には呼ばれず、
 *     `Stop`は正常に発火するが実質何も進んでいないセッション。pollerが自動での再送信を
 *     上限まで試したあとに叩く（#2896）
 *   - `turn_stall`（#3174）: Codexのセッションが、ターンの開始（`task_started`）だけを転記へ
 *     書いたまま完了も中断も書かずに止まった形。tmuxの中では生きているため画面からは
 *     「実行中」にしか見えない。pollerが`codex queue`で上限まで送ったあとに叩く
 *   - `question_asked`（#3447）: `AskUserQuestion`を使わず文章での問いかけで応答を終えたセッション。
 *     `Notification`が飛ばず`Stop`だけが届くため、`Stop`フックが末尾の問いかけを検知して叩く
 *   - `plan_not_presented`（#4562）: 計画ファイルを書いたまま`ExitPlanMode`を呼ばずに応答を終え、
 *     `Stop`フックの差し戻し（1回）でも提示しなかったセッション。`Stop`フックが叩く（印は
 *     ホスト側の`plan-not-presented/`）
 *   - `classifier_blocked`（#2844）: auto modeのクラシファイアがコマンドを拒否し、拒否された
 *     エージェントが説明のテキストだけを出してターンを終えたセッション。**拒否には承認
 *     プロンプトが伴わないので`Notification`が飛ばず**、`Stop`は正常に発火するため画面からは
 *     「応答が終わった」ようにしか見えない。**入口だけpollerではなく`Stop`フック**で、
 *     判定材料がその時点で転記に揃っているぶん待たずに引き上げる
 * どれも**1回の停止につき1回**だけ叩く（送ったかどうかの記録はホスト側の`.resume`・
 * `.tool-call-stall`・`.codex-turn-stall`・`.classifier-block`が持つ）。
 *
 * **#2280より前はSignalyへ通知するだけだった。** webhookを消したので、異常終了（#1217）・
 * 起動確認での足止め（#1465）と同じ形——Issueコメント＋`00.check-user`＋`01.check-blocked`——へ
 * 寄せた。理由が`01.check-input`ではなく`01.check-blocked`なのは、ユーザーがやることが
 * 「回答」ではなく**続け方の指示**だから。
 *
 * **`../activity`へは流せない。** あちらは「今このセッションが何をしているか」を書く受け口で、
 * 中断はそれを言えない（`working`のまま止まっている、が最後に分かっている事実）。ラベルだけを
 * 立てて通すこともできるが、それだと**何が起きたのかがIssueに残らず、理由ラベルも`input`に
 * なる**。
 *
 * 認証は`/claim`・`/report`・`/hosts`・`/sessions`と同じ共有シークレット（`DISPATCH_SECRET`）。
 *
 * **失敗しても呼び出し側は実装を止めない。** `session-notify.sh`は何が起きても`exit 0`で返す。
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (auth === "unauthorized") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const target = parseDispatchTarget(payload?.repository, payload?.issue);
  const hostName = parseDispatchHostName(payload?.hostName);
  const tmuxSessionName = parseDispatchSessionName(payload?.tmuxSessionName);
  if (!target || !hostName || !tmuxSessionName) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const foreign = await rejectForeignDispatchHost(request.headers.get("authorization"), hostName);
  if (foreign) return foreign;

  // 形が想定外なら**載せずに通す**（`../activity`のURLと同じ扱い）。付帯情報が1つ欠けることより、
  // 止まっていること自体が伝わらないことの方が損失が大きい
  const detail =
    typeof payload?.detail === "string" && payload.detail.trim()
      ? payload.detail.trim().slice(0, MAX_DETAIL_LENGTH)
      : null;
  const remoteControlUrl = parseRemoteControlUrl(payload?.remoteControlUrl);
  // 未知の値・省略時は`api_error`（#1971からの後方互換）。**受け入れる値の一覧は
  // `SESSION_INTERRUPTED_REASONS`だけが持つ**（#3174。ここで名前を数え上げ直していたため、
  // 原因を足しても受け口が落とし、画面の停滞パネルが出ないという食い違いが起きうる形だった）。
  // 原因ごとの文言分岐は`session-escalation.ts`が持つ。
  const reason = parseSessionInterruptedReason(payload?.reason) ?? "api_error";

  // **画面が停滞を知るための記録**（#2886）。引き上げがIssueコメントとラベルにしか残らないと、
  // 復旧文面はコメント本文の中のコードブロックのままで、送るには`tmux attach`かRemote Controlを
  // 開くしかない。ここに残しておくとIssue詳細が停滞パネルを出し、固定文面を1クリックで送れる。
  // **引き上げより先に書く**（コメントの投稿はGitHubのAPI越しで、失敗しても記録は残したい）
  await recordDispatchSessionInterruption({ hostName, tmuxSessionName, reason, detail });

  const escalated = await escalateInterruptedSession({
    repositoryFullName: target.repositoryFullName,
    issueNumber: target.issueNumber,
    hostName,
    tmuxSessionName,
    detail,
    remoteControlUrl,
    reason,
  });

  // pollerは一度しか送らないので、失敗ぶんは次のセッション報告でサーバー側がやり直す（#6836）
  if (!escalated) await markInterruptionEscalationPending({ hostName, tmuxSessionName });

  // 引き上げられなくても200で返す。呼び出し側（フック）に再送の判断をさせる相手はいない
  return NextResponse.json({ ok: true, escalated }, { headers: { "Cache-Control": "no-store" } });
}
