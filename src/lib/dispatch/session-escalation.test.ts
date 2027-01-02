import { describe, expect, it } from "vitest";

import {
  buildSessionInterruptedCommentBody,
  buildSessionNotStartedCommentBody,
} from "@/lib/dispatch/session-escalation";

/**
 * #1465・#1838。フォルダの信頼確認で止まったときにIssueへ出す案内。
 *
 * **「答えられるのは端末だけ」だけでは足りない**（#1838）。次に新しいリポジトリを起こしたときに
 * また同じ足止めに遭うため、恒久的な直し方（リポジトリにつき1回だけ答えておく）まで書く。
 */
describe("buildSessionNotStartedCommentBody", () => {
  const body = buildSessionNotStartedCommentBody({
    hostName: "subpc",
    tmuxSessionName: "car-care-issue-27",
  });

  it("端末から答える手順を出す（Remote Controlは繋がっていない）", () => {
    expect(body).toContain("tmux attach -t car-care-issue-27");
    expect(body).toContain("Remote Controlから答えられません");
  });

  it("リポジトリにつき1回で済むことと、先に答えておく手順を出す", () => {
    expect(body).toContain("**リポジトリにつき1回**");
    expect(body).toContain("claude");
  });

  it("答えてもプロンプトが失われることがある点に触れる", () => {
    expect(body).toContain("答えても何も始まらない場合");
  });

  // #6876。Geminiのセッションにも「Claude Codeの起動確認」と出ていた
  it.each([
    ["gemini", "Geminiの起動確認", "Do you trust the contents of this project?", "&& agy"],
    ["codex", "Codexの起動確認", "Do you trust the contents of this directory?", "Issueごとに1回"],
  ] as const)("%sでは実際のエージェント名と、そのCLIの信頼確認を出す", (agent, title, prompt, prevention) => {
    const other = buildSessionNotStartedCommentBody({ hostName: "subpc", tmuxSessionName: "a-issue-1", agent });
    expect(other).toContain(title);
    expect(other).toContain(prompt);
    expect(other).toContain(prevention);
    expect(other).not.toMatch(/Claude|Remote Control/);
  });
});

/**
 * #1971・#2280。APIエラーで中断したまま止まったときにIssueへ出す案内。
 *
 * **かつてはSignalyへの通知だけが宛先で、Issueには何も残らなかった。** webhookを消したので、
 * 異常終了・起動確認での足止めと同じくコメントとして残す。載せてよいのはpollerが持つ固定の
 * 文言（`detail`）までで、セッションの画面も応答テキストも載せない。
 */
describe("buildSessionInterruptedCommentBody", () => {
  const body = buildSessionInterruptedCommentBody({
    hostName: "subpc",
    tmuxSessionName: "issue-deck-issue-2280",
    detail: "3回試しましたが復帰しませんでした",
    remoteControlUrl: "https://claude.ai/code/session_01ABC",
  });

  it("続きを人が引き取るための出口を両方出す", () => {
    expect(body).toContain("tmux attach -t issue-deck-issue-2280");
    expect(body).toContain("https://claude.ai/code/session_01ABC");
  });

  it("pollerが渡した状況を載せる", () => {
    expect(body).toContain("3回試しましたが復帰しませんでした");
  });

  // 中断は「答えれば済む」ものではないので、`Stop`で勝手に外れない旨まで書く
  it("00.check-userが自動では外れないことを書く", () => {
    expect(body).toContain("セッションが動き出せばこの`00.check-user`は自動で");
  });

  it("省略できる項目が無くても本文が壊れない", () => {
    const minimal = buildSessionInterruptedCommentBody({
      hostName: "subpc",
      tmuxSessionName: "issue-deck-issue-2280",
      detail: null,
      remoteControlUrl: null,
    });
    expect(minimal).toContain("tmux attach -t issue-deck-issue-2280");
    expect(minimal).not.toContain("- 状況:");
    expect(minimal).not.toContain("Remote Controlから続けてください");
  });

  it("reasonを省略するとAPIエラーの文言になる（#1971からの後方互換）", () => {
    expect(body).toContain("APIエラーで中断したまま止まっています");
  });

  // PR詳細の「止まった原因」が文言に頼らず種別を読むためのマーカー（#5080）
  it("原因の種別をマーカーとして残す", () => {
    expect(body).toContain("<!-- issue-deck:stall-reason:api_error -->");
    const blocked = buildSessionInterruptedCommentBody({
      hostName: "subpc",
      tmuxSessionName: "issue-deck-issue-2280",
      detail: null,
      remoteControlUrl: null,
      reason: "classifier_blocked",
    });
    expect(blocked).toContain("<!-- supervisor:session-interrupted -->\n<!-- issue-deck:stall-reason:classifier_blocked -->");
  });
});

/**
 * #2655。「ツールを呼び出したつもりでテキストに書いただけで、実際には呼ばれていない」まま
 * 停滞したときにIssueへ出す案内。文言だけが`api_error`と違い、出口の構造（tmux attach・
 * Remote Control・00.check-userが自動で外れない旨）は共通にする。
 */
describe("buildSessionInterruptedCommentBody（reason: tool_call_stall）", () => {
  const body = buildSessionInterruptedCommentBody({
    hostName: "subpc",
    tmuxSessionName: "research-desk-issue-41",
    detail: "直前の応答でツールを呼び出そうとした形跡がありますが、実際には呼び出されていません。",
    remoteControlUrl: "https://claude.ai/code/session_01XYZ",
    reason: "tool_call_stall",
  });

  it("APIエラーではなく、テキストとして書かれただけという原因を説明する", () => {
    expect(body).toContain("実際には");
    expect(body).toContain("呼び出されないまま停滞しています");
    expect(body).not.toContain("APIエラーで中断したまま止まっています");
  });

  // #2896で自動再送を入れた。**引き上げが届いた時点で自動再送は使い切っている**ので、
  // 「まだ何も試していない」と読める文面に戻してはいけない（人が同じ1行を1回送って終わる）。
  it("自動で送り直したうえで復帰しなかったことに触れる", () => {
    expect(body).toContain("上限回数まで自動で送りました");
    expect(body).not.toContain("自動では再送信していません");
  });

  it("曖昧な継続指示を避け、事実を明言した具体的な文言を提示する（#2675）", () => {
    expect(body).toContain("「進めて」のような曖昧な継続指示は避けてください");
    expect(body).toContain("実際にはツールは呼ばれていません");
  });

  it("続きを人が引き取るための出口は共通のまま出す", () => {
    expect(body).toContain("tmux attach -t research-desk-issue-41");
    expect(body).toContain("https://claude.ai/code/session_01XYZ");
    expect(body).toContain("セッションが動き出せばこの`00.check-user`は自動で");
  });
});

/**
 * #2844。auto modeのクラシファイアにコマンドを拒否されたまま応答を終えたときにIssueへ出す案内。
 *
 * **この形は`Notification`が飛ばず`Stop`だけが飛ぶ**ので、案内が無いと画面からは「正常に応答
 * した」ようにしか見えない（guchi-apps/aide#253で`gh pr create`が拒否され、無音のまま放置された）。
 * 守るのは「原因の説明」と「続け方の選択肢」の2つで、出口の構造は他の理由と共通にする。
 */
describe("buildSessionInterruptedCommentBody（reason: classifier_blocked）", () => {
  const body = buildSessionInterruptedCommentBody({
    hostName: "subpc",
    tmuxSessionName: "aide-issue-253",
    detail: "auto modeのクラシファイアがコマンドを拒否したまま応答が終わりました。",
    remoteControlUrl: "https://claude.ai/code/session_01ABC",
    reason: "classifier_blocked",
  });

  it("クラシファイアの拒否で終わったという原因を説明する", () => {
    expect(body).toContain("auto modeのクラシファイアにコマンドを拒否されたまま");
    expect(body).not.toContain("APIエラーで中断したまま止まっています");
    expect(body).not.toContain("呼び出されないまま停滞しています");
  });

  it("Notificationが飛ばないため画面からは応答済みに見えることに触れる", () => {
    expect(body).toContain("`Notification`フックは飛ばず");
  });

  it("継続指示だけでは解除されないことと、続け方の選択肢を出す", () => {
    expect(body).toContain("継続指示だけでは解除されません");
    expect(body).toContain("承認プロンプトで許可する");
    expect(body).toContain("人が代わりに実行");
  });

  it("続きを人が引き取るための出口は共通のまま出す", () => {
    expect(body).toContain("tmux attach -t aide-issue-253");
    expect(body).toContain("https://claude.ai/code/session_01ABC");
    expect(body).toContain("セッションが動き出せばこの`00.check-user`は自動で");
  });
});

describe("buildSessionInterruptedCommentBody（reason: question_asked・#3447）", () => {
  const body = buildSessionInterruptedCommentBody({
    hostName: "subpc",
    tmuxSessionName: "issue-deck-issue-3447",
    detail: "応答が文章での問いかけで終わりました。",
    remoteControlUrl: null,
    reason: "question_asked",
  });

  it("文章での問いかけで終わったという原因を説明する", () => {
    expect(body).toContain("文章での問いかけで応答を終えています");
    expect(body).toContain("`AskUserQuestion`");
    expect(body).not.toContain("APIエラーで中断したまま止まっています");
  });

  it("出口の構造は共通のまま出す", () => {
    expect(body).toContain("tmux attach -t issue-deck-issue-3447");
  });
});

describe("buildSessionInterruptedCommentBody（reason: turn_stall・#3174）", () => {
  const body = buildSessionInterruptedCommentBody({
    hostName: "subpc",
    tmuxSessionName: "issue-deck-issue-3174",
    detail: "直前のターンが完了しないまま止まっています。",
    remoteControlUrl: null,
    reason: "turn_stall",
  });

  it("Codexのターンが閉じていないという原因を説明する", () => {
    expect(body).toContain("ターンを完了しないまま止まっています");
    expect(body).toContain("`task_started`");
    expect(body).not.toContain("APIエラーで中断したまま止まっています");
    expect(body).not.toContain("呼び出されないまま停滞しています");
  });

  it("画面からは実行中にしか見えないことに触れる", () => {
    expect(body).toContain("「実行中」にしか見えません");
  });

  it("pollerが自動で送った文面をそのまま載せる（人が写して送れる）", () => {
    expect(body).toContain("codex queue");
    expect(body).toContain(
      "直前のターンが完了しないまま中断しています。中断したところから作業を続けてください。",
    );
  });

  it("続きを人が引き取るための出口は共通のまま出す", () => {
    expect(body).toContain("tmux attach -t issue-deck-issue-3174");
    expect(body).toContain("セッションが動き出せばこの`00.check-user`は自動で");
  });
});
