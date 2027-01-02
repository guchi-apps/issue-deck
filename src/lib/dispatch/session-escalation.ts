import { agentToolLabel, DEFAULT_AGENT_ID, getAgentDefinition, type AgentId } from "@/lib/agents/registry";
import {
  addCheckUserWithReason,
  removeCheckUserWithReason,
} from "@/lib/dispatch/check-user-labels";
import { resolveInstallationToken } from "@/lib/dispatch/installation-token";
import { createComment, fetchCommentsForIssue } from "@/lib/github/issues-api";
import { tryRerunAutoMergeForIssue } from "@/lib/github/pull-request-auto-merge-rerun-for-issue";
import { parseRepositoryFullName } from "@/lib/local-session";
import type { SessionInterruptedReason } from "@/lib/dispatch/session-state";

/**
 * 実装セッションの異常終了を人へ引き上げる（#1217）。
 *
 * 経路は`report-progress.ts`と同じで、対象リポジトリのインストールトークンを取ってから
 * IssueへコメントとラベルをGitHub Appの名義で書く。サブPCにGitHubの認証を持たせないための
 * 一本化（[docs/progress-status-architecture.md](../../../docs/progress-status-architecture.md)）と
 * 同じ考え方。
 *
 * **画面（`capture-pane`）の内容は載せない。** 実装中のコード・環境変数が映りうるため、
 * そもそも取得していない。代わりに`tmux attach`の案内を出して、見に行ける状態にする。
 */

/** 引き上げたことを示すマーカー。同じ内容の重複投稿を人が見分けられるようにする */
const SESSION_FAILED_MARKER = "<!-- supervisor:session-failed -->";

/** エージェントが開始しないまま止まっていることを知らせたマーカー（#1465） */
const SESSION_NOT_STARTED_MARKER = "<!-- supervisor:session-not-started -->";

/** APIエラーで中断したまま止まっていることを知らせたマーカー（#1971） */
const SESSION_INTERRUPTED_MARKER = "<!-- supervisor:session-interrupted -->";

/** 同じ本文の引き上げコメントを、やり直しとみなして重ねない期間 */
const ESCALATION_RETRY_WINDOW_MS = 60 * 60 * 1000;

/** サーバーとGitHubの時計のずれを見込む余裕 */
const ESCALATION_CLOCK_SKEW_MS = 60 * 1000;

/**
 * 引き上げのコメントを投稿する。コメントだけ成功してラベル付与に失敗した回をやり直しても
 * 重ねないよう、直近に同じ本文があれば投稿しない。読めないときは投稿を優先する。
 *
 * `retry`はやり直しの回（#6836）。本文は最初の回と変わりうるので`marker`と`since`で見分け、
 * 読めないときは投稿せずに投げる（次の報告でまたやり直せるため、重複を避ける）。
 */
async function postEscalationComment(
  owner: string,
  repo: string,
  issueNumber: number,
  token: string,
  body: string,
  retry?: { marker: string; since: Date },
): Promise<void> {
  try {
    const since = retry
      ? retry.since.getTime() - ESCALATION_CLOCK_SKEW_MS
      : Date.now() - ESCALATION_RETRY_WINDOW_MS;
    const posted = (await fetchCommentsForIssue(owner, repo, issueNumber, token)).some(
      (comment) =>
        comment.user?.type === "Bot" &&
        (retry ? (comment.body ?? "").includes(retry.marker) : comment.body === body) &&
        Date.parse(comment.created_at) >= since,
    );
    if (posted) return;
  } catch (error) {
    if (retry) throw error;
    console.error(`[dispatch] 引き上げ済みかを確かめられませんでした（${owner}/${repo}#${issueNumber}）`, error);
  }
  await createComment(owner, repo, issueNumber, token, { body });
}

/**
 * `since`以降に、その原因の引き上げコメントがあるか。途中で失敗した引き上げを見分けるために使う。
 * `null`は確かめられなかった
 */
export async function hasStallEscalationComment(params: {
  repositoryFullName: string;
  issueNumber: number;
  reason: SessionInterruptedReason;
  since: Date;
}): Promise<boolean | null> {
  const parsed = parseRepositoryFullName(params.repositoryFullName);
  if (!parsed) return null;
  try {
    const token = await resolveInstallationToken(params.repositoryFullName);
    if (!token) return null;
    const marker = sessionStallReasonMarker(params.reason);
    return (await fetchCommentsForIssue(parsed.owner, parsed.repo, params.issueNumber, token)).some(
      (comment) =>
        comment.user?.type === "Bot" &&
        (comment.body ?? "").includes(marker) &&
        Date.parse(comment.created_at) >= params.since.getTime(),
    );
  } catch (error) {
    console.error(
      `[dispatch] 引き上げ済みかを確かめられませんでした（${params.repositoryFullName}#${params.issueNumber}）`,
      error,
    );
    return null;
  }
}

/**
 * 引き上げの原因の種別を、本文の文言に頼らず読めるようにするマーカー（#5080）。PR詳細の
 * 「止まった原因」が読む（`pull-request-stop-cause.ts`）。`SESSION_INTERRUPTED_MARKER`とは
 * 別の行に置き、そちらの完全一致で判定している既存の読み手（`comment-source.ts`）を崩さない。
 */
export function sessionStallReasonMarker(reason: SessionInterruptedReason): string {
  return `<!-- issue-deck:stall-reason:${reason} -->`;
}

export function buildSessionFailedCommentBody(params: {
  hostName: string;
  tmuxSessionName: string;
  exitStatus: number | null;
}): string {
  const exit =
    params.exitStatus === null ? "不明" : `${params.exitStatus}`;
  return [
    "⚠️ このIssueの実装セッションが異常終了しました。",
    "",
    `- ホスト: \`${params.hostName}\``,
    `- tmuxセッション: \`${params.tmuxSessionName}\``,
    `- 終了コード: \`${exit}\``,
    "",
    "最後の出力はセッションのペインに残っています。次のコマンドで確認してください。",
    "",
    "```bash",
    `tmux attach -t ${params.tmuxSessionName}`,
    "```",
    "",
    "作業を再開する場合は、worktreeを作り直さずに `scripts/start-issue.sh <番号>` で再開できます。",
    "",
    SESSION_FAILED_MARKER,
  ].join("\n");
}

/** 起動直後の信頼確認は、文言も記録のされ方もCLIごとに違う（#6876） */
const TRUST_PROMPT_GUIDES: Record<AgentId, { when: string; prompt: string; prevention: string[] }> = {
  claude: {
    when: "初めてクローンしたリポジトリでは、起動直後にフォルダの信頼確認",
    prompt: "Is this a project you created or one you trust?",
    prevention: [
      "信頼確認は**リポジトリにつき1回**です。答えた記録は本体チェックアウトのパスに残り、そのリポジトリのworktreeでは以後聞かれません。",
      "新しいリポジトリを対象に加えたときは、セッションを起こす前に端末で一度だけ答えておけば、この足止めは起きません。",
      "",
      "```bash",
      "cd <本体チェックアウトのパス> && claude   # 「Yes, I trust this folder」を選び、/exit で抜ける",
      "```",
    ],
  },
  codex: {
    when: "Codexでは、起動直後にディレクトリの信頼確認",
    prompt: "Do you trust the contents of this directory?",
    prevention: ["Codexの信頼はworktreeのパスごとに記録されるため、**Issueごとに1回**聞かれます。"],
  },
  gemini: {
    when: "信頼の記録が無いリポジトリでは、起動直後にフォルダの信頼確認",
    prompt: "Do you trust the contents of this project?",
    prevention: [
      "本体チェックアウトを端末で一度だけ信頼しておくと、以後のIssueのセッションには自動で引き継がれます。",
      "",
      "```bash",
      "cd <本体チェックアウトのパス> && agy   # 「Yes, I trust this folder」を選び、/exit で抜ける",
      "```",
      "",
      "信頼確認ではなく配色や利用規約の画面が出ている場合は、そのホストでの初回設定が済んでいません。",
    ],
  },
};

export function buildSessionNotStartedCommentBody(params: {
  hostName: string;
  tmuxSessionName: string;
  agent?: AgentId | null;
}): string {
  const agent = params.agent ?? DEFAULT_AGENT_ID;
  const name = agentToolLabel(agent);
  const guide = TRUST_PROMPT_GUIDES[agent];
  return [
    `⏳ このIssueの実装セッションが、${name}の起動確認で止まっている可能性があります。`,
    "",
    `- ホスト: \`${params.hostName}\``,
    `- tmuxセッション: \`${params.tmuxSessionName}\``,
    "",
    `tmuxセッションは立っているのに、${name}のセッション開始（\`SessionStart\`フック）がまだ届いていません。`,
    guide.when,
    `（\`${guide.prompt}\`）が出て、答えるまで先へ進みません。`,
    "",
    getAgentDefinition(agent).capabilities.remoteControl
      ? "**この確認にはRemote Controlから答えられません**（セッション自体がまだ始まっていないため接続もされていません）。端末から答えてください。"
      : "**この確認には画面から答えられません。** 端末から答えてください。",
    "",
    "```bash",
    `tmux attach -t ${params.tmuxSessionName}`,
    "```",
    "",
    "答えるとセッションはそのまま実装を始め、この`00.check-user`は自動で外れます。",
    "**答えても何も始まらない場合**は、同じペインの上の方に出ている「セッションへ次の文面を渡します」の文面を貼り付けてください（信頼確認の承認で、起動時に渡したプロンプトが失われることがあります）。",
    "",
    "### 次から出ないようにする",
    "",
    ...guide.prevention,
    "",
    SESSION_NOT_STARTED_MARKER,
  ].join("\n");
}

/**
 * エージェントが開始しないまま止まっていることをIssueへ知らせ、`00.check-user`と理由ラベル
 * `01.check-blocked`を付ける（#1465・#1490）。
 *
 * **`escalateFailedSession`と同じく、失敗しても例外を投げない。** 呼び出し元
 * （`reportDispatchSessions`）は状態を保存し終えており、ここで落としてもpollerにできることは無い。
 * 失敗（`false`）は呼び出し元が覚えておき、`retrySince`（起動確認で止まった時刻）を付けて
 * 次の報告でやり直す（#6836）。
 */
export async function escalateNotStartedSession(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  tmuxSessionName: string;
  agent?: AgentId | null;
  retrySince?: Date;
}): Promise<boolean> {
  const parsed = parseRepositoryFullName(params.repositoryFullName);
  if (!parsed) return false;

  try {
    const token = await resolveInstallationToken(params.repositoryFullName);
    if (!token) return false;

    await postEscalationComment(
      parsed.owner,
      parsed.repo,
      params.issueNumber,
      token,
      buildSessionNotStartedCommentBody({
        hostName: params.hostName,
        tmuxSessionName: params.tmuxSessionName,
        agent: params.agent,
      }),
      params.retrySince && { marker: SESSION_NOT_STARTED_MARKER, since: params.retrySince },
    );

    await addCheckUserWithReason(parsed.owner, parsed.repo, params.issueNumber, token, "blocked");
    return true;
  } catch (error) {
    console.error(
      `[dispatch] セッションが開始していないことをIssueへ引き上げられませんでした（${params.repositoryFullName}#${params.issueNumber}）`,
      error,
    );
    return false;
  }
}

/**
 * 起動確認に人が答えてClaude Codeが始まったので、上で付けた`00.check-user`を理由ラベルごと
 * 外す（#1465・#1490）。
 *
 * **外すのは自分で付けたときだけ**という約束（`session-plan.ts`）はここでも同じで、
 * 呼び出し元は`NOT_STARTED`から出る遷移でだけ呼ぶ。`NOT_STARTED`を立てたのはこの経路しか
 * 無いので、「自分で付けた」はDBの直前の値で確かめられる。
 *
 * ホスト側の印（`.check-user`）は使えない。あれはフックが置くもので、フックが1つも飛んで
 * いない状態を扱うこの経路には存在しない。
 *
 * 実際に外れたときは、先に作られていたPRの自動マージの判定をやり直す（#6665）。
 */
export async function resolveNotStartedSession(params: {
  repositoryFullName: string;
  issueNumber: number;
}): Promise<boolean> {
  const parsed = parseRepositoryFullName(params.repositoryFullName);
  if (!parsed) return false;

  try {
    const token = await resolveInstallationToken(params.repositoryFullName);
    if (!token) return false;

    // 人が画面の承認ボタンで先に外していることもあるが、`removeIssueLabel`は404を成功として扱う
    const removed = await removeCheckUserWithReason(parsed.owner, parsed.repo, params.issueNumber, token);
    if (removed) {
      await tryRerunAutoMergeForIssue({ ...parsed, issueNumber: params.issueNumber, token });
    }
    return true;
  } catch (error) {
    console.error(
      `[dispatch] 起動確認の00.check-userを外せませんでした（${params.repositoryFullName}#${params.issueNumber}）`,
      error,
    );
    return false;
  }
}

/**
 * 異常終了をIssueへ知らせ、`00.check-user`と理由ラベル`01.check-blocked`を付ける（#1490）。
 *
 * **失敗しても例外を投げない。** 呼び出し元（`reportDispatchSessions`）は既に状態を保存し終えており、
 * ここで落としてもpollerにできることは何も無い。成否を真偽値で返して記録だけ残す。
 */
export async function escalateFailedSession(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  tmuxSessionName: string;
  exitStatus: number | null;
}): Promise<boolean> {
  const parsed = parseRepositoryFullName(params.repositoryFullName);
  if (!parsed) return false;

  try {
    // issue-deckが接続していないリポジトリではnullが返る。ホスト側では実行できても、
    // こちらから書く手段が無い
    const token = await resolveInstallationToken(params.repositoryFullName);
    if (!token) return false;

    await postEscalationComment(
      parsed.owner,
      parsed.repo,
      params.issueNumber,
      token,
      buildSessionFailedCommentBody({
        hostName: params.hostName,
        tmuxSessionName: params.tmuxSessionName,
        exitStatus: params.exitStatus,
      }),
    );

    // ラベルは**追加**する。`updateIssue`の`labels`は全置換で、既に付いている
    // `21.plan-required`・`11.local`を巻き込んで落としてしまう
    await addCheckUserWithReason(parsed.owner, parsed.repo, params.issueNumber, token, "blocked");
    return true;
  } catch (error) {
    console.error(
      `[dispatch] セッションの異常終了をIssueへ引き上げられませんでした（${params.repositoryFullName}#${params.issueNumber}）`,
      error,
    );
    return false;
  }
}

/**
 * 引き上げの原因（#1971・#2655・#2844）。`api_error`はAPIエラーでturnが打ち切られたまま
 * `Stop`が飛ばない形、`tool_call_stall`はツール呼び出し風のテキストを出しただけで止まった形、
 * `classifier_blocked`はauto modeのクラシファイアにコマンドを拒否されたまま応答を終えた形。
 *
 * **定義は`session-state.ts`へ移した**（#2886）。このモジュールはPrismaとGitHub APIを
 * 読み込むサーバー専用で、画面（停滞パネル）から同じ語彙を参照できなかった。
 */
export type { SessionInterruptedReason };

/**
 * セッションが中断・停滞して止まっていることをIssueへ知らせる本文（#1971・#2280・#2655・#2844）。
 *
 * **`detail`は呼び出し側が組み立てた固定の文言だけ**（何回試して諦めたか、など）。セッションの
 * 画面も応答テキストも載せない——`escalateFailedSession`と同じ約束で、見に行く経路は
 * `tmux attach`とRemote Controlのリンクにする。
 *
 * `reason`は引き上げの原因（省略時`"api_error"`）。原因ごとに何が起きたかの説明と続け方だけを
 * 出し分け、ホスト・tmuxセッション・状況・出口の構造は共通にする。
 */
export function buildSessionInterruptedCommentBody(params: {
  hostName: string;
  tmuxSessionName: string;
  detail: string | null;
  /** 伏せ字済みの最後の返事の末尾（`turn_end_unattended`だけ。#6809） */
  excerpt?: string | null;
  remoteControlUrl: string | null;
  reason?: SessionInterruptedReason;
}): string {
  const reason = params.reason ?? "api_error";
  const lines =
    reason === "tool_call_stall"
      ? [
          "⚠️ このIssueの実装セッションが、ツールを呼び出そうとした形跡はあるものの、実際には",
          "呼び出されないまま停滞しています。",
        ]
      : reason === "plan_not_presented"
        ? [
            "⚠️ このIssueの実装セッションが、計画ファイルを書いたまま計画を提示せずに応答を終えています。",
            "**計画はまだ提示されておらず、承認できる状態ではありません。**",
          ]
      : reason === "turn_end_unattended"
        ? [
            "⚠️ このIssueの実装セッションは、人に頼む手段を使わずに返事が終わっています。",
          ]
      : reason === "question_asked"
        ? [
            "⚠️ このIssueの実装セッションが、文章での問いかけで応答を終えています（`AskUserQuestion`は",
            "使われていません）。",
          ]
      : reason === "classifier_blocked"
        ? [
            "⚠️ このIssueの実装セッションが、auto modeのクラシファイアにコマンドを拒否されたまま",
            "応答を終えています。",
          ]
        : reason === "turn_stall"
          ? [
              "⚠️ このIssueのCodexセッションが、ターンを完了しないまま止まっています。",
            ]
          : reason === "login_expired"
            ? [
                "🔑 DeskMiniのClaude Codeのログインが切れています（`Login reached its time limit · Please run /login`）。",
                "このIssueの実装セッションがその影響で止まっています。",
              ]
            : ["⚠️ このIssueの実装セッションが、APIエラーで中断したまま止まっています。"];
  lines.push(
    "",
    `- ホスト: \`${params.hostName}\``,
    `- tmuxセッション: \`${params.tmuxSessionName}\``,
  );
  if (params.detail) lines.push(`- 状況: ${params.detail}`);
  lines.push("");
  if (reason === "tool_call_stall") {
    lines.push(
      "Claude Codeが直前の応答でツール（`Agent`など）を呼び出すつもりで、実際にはtool_useとして",
      "呼び出さずコード風の**テキスト**を出力するだけでターンを終える、という誤動作が起きた",
      "可能性があります。この場合`Stop`フックは正常に発火するため、issue-deckの画面からは",
      "「正常に応答した」ように見えます。pollerが下の固定文面を上限回数まで自動で送りましたが、",
      "復帰しませんでした（#2896。`scripts/lib/session-tool-call-stall.sh`）。",
      "",
      "**「進めて」のような曖昧な継続指示は避けてください。** モデルが直前の自分の発言を",
      "「既にツールを呼び出した」という事実だと誤認したまま、`ListAgents`で確認しても見つから",
      "ないのに「まだバックグラウンドで動いている」と誤答して再び止まることを確認しています。",
      "呼ばれていないことを事実として明言し、実際に呼び出し直すよう指示してください。",
      "",
      "```text",
      "直前の応答はツール呼び出し風のテキストを出力しただけで、実際にはツールは呼ばれていません。",
      "バックグラウンドで動いているものは何もありません。もう一度、実際にツールを呼び出して",
      "進めてください。",
      "```",
    );
  } else if (reason === "plan_not_presented") {
    lines.push(
      "計画モードで計画ファイルを書いたあと、`ExitPlanMode`を呼ばずに「次の応答で承認を依頼します」",
      "のような文章だけで応答を終えた形です（#4562）。この場合`Stop`しか飛ばず、計画の承認待ちも",
      "`00.check-user`も作られません。`Stop`フックが固定文面で1回差し戻しましたが、それでも",
      "提示されませんでした。",
      "",
      "セッションへ次の1行を送ると、計画が通常の経路（`ExitPlanMode`）で提示され、この画面で",
      "内容を読んで承認・修正できるようになります。承認は自動では行いません。",
      "",
      "```text",
      "書き終えた計画をExitPlanModeで提示してください。ほかのツールを並べず、文章だけで応答を終えないでください。",
      "```",
    );
  } else if (reason === "turn_end_unattended") {
    lines.push(
      "PRも登録済みの待ち（質問・計画・依存先など）も無いまま返事が終わり、猶予（10分）を過ぎても",
      "動いていません（#6809）。最後の返事を読んで、依頼があれば対応してから続けるよう送ってください。",
      "セッションが終了している場合は「作業を再開」から呼び戻してください。",
    );
    if (params.excerpt) {
      lines.push("", "最後の返事の末尾:", "", "````text", params.excerpt.replace(/`{4,}/g, "```"), "````");
    }
  } else if (reason === "question_asked") {
    lines.push(
      "選択肢を本文の文章で並べて応答を終えると、`Notification`フックが飛ばず`Stop`だけが届くため、",
      "画面からは「正常に応答した」ようにしか見えません（#3444）。応答の末尾が問いかけで終わって",
      "いることから、人の判断を待っている可能性があるとして引き上げました（#3447）。",
      "",
      "セッションの末尾の問いかけを端末かRemote Controlで確認し、回答を送ってください。",
      "問いかけではなかった場合は、そのまま続けるよう指示してください。",
    );
  } else if (reason === "classifier_blocked") {
    lines.push(
      "`--permission-mode auto`のクラシファイアは、承認プロンプトを出さずにコマンドを拒否する",
      "ことがあります（`gh pr create`のような書き込み・外部へ出る操作は、意図してクラシファイアの",
      "判断に委ねています）。**このとき`Notification`フックは飛ばず、`Stop`だけが正常に発火する**",
      "ため、画面からは「正常に応答した」ようにしか見えません。",
      "",
      "続け方は次のどれかです。**「進めて」のような継続指示だけでは解除されません**（同じコマンドが",
      "もう一度拒否されるだけです）。",
      "",
      "- 端末の承認プロンプトで許可する（3回連続で拒否されると承認プロンプトへ昇格します）",
      "- 拒否されたコマンドを人が代わりに実行し、結果をセッションへ伝える",
      "- 別の手段で進めるよう指示する",
    );
  } else if (reason === "login_expired") {
    lines.push(
      "転記の末尾が`authentication_failed`で、**DeskMiniのログイン（OAuth）が期限切れ**です。同じホストの",
      "セッションは全部同じ理由で止まるため、**この通知はホストごとに1回だけ**送っています",
      "（#5320。`scripts/lib/login-expiry.sh`）。ログインが切れている間、pollerは新しいセッションの",
      "起動を見送ります（見送った起動は消えず、ログインが直れば流れます）。固定文面の自動再開は",
      "送りません（送っても直らないため）。",
      "",
      "1. DeskMiniのtmuxで`claude`を開き、`/login`を実行してブラウザで認証する（人の操作が必要です）",
      "2. 止まっているセッションへ続けるよう送る（画面の停滞パネルのボタン、または端末）",
    );
  } else if (reason === "turn_stall") {
    lines.push(
      "Codexの転記は、ターンの開始で`task_started`、終了で`task_complete`、Ctrl-Cでの中断で",
      "`turn_aborted`を書きます。**開始だけが書かれて、どれも来ないまま更新が止まった**状態です。",
      "セッションはtmuxの中で生きているため、画面からは「実行中」にしか見えません。",
      "pollerが下の固定文面を`codex queue`で上限回数まで自動で送りましたが、復帰しませんでした",
      "（#3174。`scripts/lib/session-codex-turn-stall.sh`）。",
      "",
      "```text",
      "直前のターンが完了しないまま中断しています。中断したところから作業を続けてください。",
      "```",
      "",
      "送っても変わらない場合、Codex自体が応答しなくなっている可能性があります",
      "（`codex queue`が`No active session found`で失敗します）。その場合は起こし直してください。",
    );
  } else {
    lines.push(
      "Claude CodeがAPIの一時エラー（529 Overloaded など）を再試行しきるとturnが打ち切られ、",
      "**`Stop`フックが飛ばないまま**セッションが入力欄で止まります。pollerが固定の1行を送って",
      "自動再開を試みましたが、上限回数まで復帰しませんでした（`scripts/lib/session-resume.sh`）。",
    );
  }
  lines.push(
    "",
    "**続きはIssue Duckの画面から送れます**（#2886）。Issue詳細の「セッションが停滞しています」",
    "パネルに、この原因用の固定文面を送るボタンが出ています。押すと`00.check-user`も外れます。",
    "",
    "画面から解けない場合は端末から続けるか、",
    "",
    "```bash",
    `tmux attach -t ${params.tmuxSessionName}`,
    "```",
  );
  if (params.remoteControlUrl) {
    lines.push("", `Remote Controlから続けてください: ${params.remoteControlUrl}`);
  }
  lines.push(
    "",
    "端末・Remote Controlから続けた場合も、セッションが動き出せばこの`00.check-user`は自動で",
    "外れます（#5326）。動き出す前にPRが作られていた場合は、そのPRの自動マージの判定もやり直します。",
    "",
    SESSION_INTERRUPTED_MARKER,
    sessionStallReasonMarker(reason),
  );
  return lines.join("\n");
}

/**
 * 画面から復旧文面を送ったことをIssueへ残す本文（#2886）。
 *
 * **押した内容が残らないと、後から「なぜ動き出したのか」を辿れない。** 引き上げのコメントと
 * 対になる記録で、`plan-decision`が承認・修正を残しているのと同じ立場。
 *
 * `posterMarker`を末尾に置くのも同じ理由（画面から押したのは人なので、その人の投稿として
 * 表示させる）。**送った本文をそのまま載せる**——固定文面とはいえ、原因ごとに違うものが
 * 送られるので、どれを送ったかが分からないと届いたかどうかも確かめられない。
 */
export function buildSessionRecoveryCommentBody(params: {
  body: string;
  posterMarker: string;
}): string {
  return [
    "▶️ 停滞していたセッションへ、画面から復旧の文面を送りました。",
    "",
    "```text",
    params.body,
    "```",
    "",
    "届くまで最大1分ほどかかります。承認プロンプト・選択フォームが出ている間は送らずに見送られるため、",
    "動き出さない場合はもう一度押すか、`tmux attach`・Remote Controlから続けてください。",
    "",
    params.posterMarker,
  ].join("\n");
}

/**
 * 画面から送った固定文面が**実際に届いた**ので、`00.check-user`を理由ラベルごと外す
 * （#2886・#2919）。
 *
 * **押したこと自体が「人が続け方を決めた」合図**なので、セッションが動き出すのを待たずに
 * ここで外す（動き出した時点でも`resolveInterruptedSession`が外す。#5326）。
 * 画面から答えた回は承認プロンプトが出ずフックの合図が飛ばないため、外さないと押したのに
 * 「確認が必要です」の印が居座る（`resolveSessionPlanCheckUser`と同じ理由。#2341）。
 *
 * **どの理由まで外してよいかは呼び出し側が決める**（#2919）。停滞からの復旧が外すのは
 * 引き上げが付けた`blocked`で、同じIssueにマージ待ちの札が乗っていても落としてはいけない。
 * マージ待ちの「修正を依頼する」だけは`merge`まで外す——**押したのがまさにその札の持ち主
 * （人）で、「マージせずに直させる」と決めた合図**だから。既定は#1905のガードそのまま。
 *
 * 実際に外れたときは、先に作られていたPRの自動マージの判定をやり直す（#6665）。
 * **`allowMergeReason`が真の回はやり直さない。** 修正はこれからで、直す前のHEADを判定し直すと
 * 外したマージ待ちの札がそのまま付き直す。判定はpush後の新しいrunが行う。
 *
 * **失敗しても例外を投げない。** 指示はもうキューに入っておりセッションへ届くので、
 * ここで失敗を返すと「効かなかった」と誤解して押し直すことになる。
 */
export async function resolveFixedInstructionCheckUser(params: {
  repositoryFullName: string;
  issueNumber: number;
  /** `01.check-merge`も外してよいか（マージ待ちの修正依頼だけ真） */
  allowMergeReason?: boolean;
}): Promise<boolean> {
  const parsed = parseRepositoryFullName(params.repositoryFullName);
  if (!parsed) return false;

  try {
    const token = await resolveInstallationToken(params.repositoryFullName);
    if (!token) return false;

    const removed = await removeCheckUserWithReason(parsed.owner, parsed.repo, params.issueNumber, token, {
      allowMergeReason: params.allowMergeReason,
    });
    if (removed && !params.allowMergeReason) {
      await tryRerunAutoMergeForIssue({ ...parsed, issueNumber: params.issueNumber, token });
    }
    return true;
  } catch (error) {
    console.error(
      `[dispatch] 送った固定文面の確認待ちを解けませんでした（${params.repositoryFullName}#${params.issueNumber}）`,
      error,
    );
    return false;
  }
}

/**
 * APIエラーで中断したセッションをIssueへ引き上げ、`00.check-user`と理由ラベル
 * `01.check-blocked`を付ける（#1971・#2280）。
 *
 * **#2280より前はSignalyへ通知するだけだった。** webhookを消したので、`escalateFailedSession`と
 * 同じ形（Issueコメント＋`01.check-blocked`）へ寄せた。理由が`input`ではなく`blocked`なのは、
 * ユーザーがやることが「回答」ではなく**続け方の指示**だから（CLAUDE.mdの理由ラベルの定義）。
 *
 * 呼ぶのはサブPCのpollerが合成する`SessionInterrupted`を受けた
 * `POST /api/dispatch/sessions/interrupted`で、**1セッションにつき1回**
 * （送ったかどうかの記録はホスト側の`.resume`・`.tool-call-stall`が持つ）。
 *
 * `reason`は引き上げの原因（省略時`"api_error"`。#2655で`"tool_call_stall"`、#2844で
 * `"classifier_blocked"`を追加）。
 *
 * **失敗しても例外を投げない**（`escalateFailedSession`と同じ）。失敗（`false`）は呼び出し元が
 * 覚えておき、`retrySince`（中断を記録した時刻）を付けて次の報告でやり直す（#6836）。
 */
export async function escalateInterruptedSession(params: {
  repositoryFullName: string;
  issueNumber: number;
  hostName: string;
  tmuxSessionName: string;
  detail: string | null;
  excerpt?: string | null;
  remoteControlUrl: string | null;
  reason?: SessionInterruptedReason;
  retrySince?: Date;
}): Promise<boolean> {
  const parsed = parseRepositoryFullName(params.repositoryFullName);
  if (!parsed) return false;

  try {
    const token = await resolveInstallationToken(params.repositoryFullName);
    if (!token) return false;

    await postEscalationComment(
      parsed.owner,
      parsed.repo,
      params.issueNumber,
      token,
      buildSessionInterruptedCommentBody({
        hostName: params.hostName,
        tmuxSessionName: params.tmuxSessionName,
        detail: params.detail,
        excerpt: params.excerpt,
        remoteControlUrl: params.remoteControlUrl,
        reason: params.reason,
      }),
      params.retrySince && {
        marker: sessionStallReasonMarker(params.reason ?? "api_error"),
        since: params.retrySince,
      },
    );

    await addCheckUserWithReason(parsed.owner, parsed.repo, params.issueNumber, token, "blocked");
    return true;
  } catch (error) {
    console.error(
      `[dispatch] セッションの中断をIssueへ引き上げられませんでした（${params.repositoryFullName}#${params.issueNumber}）`,
      error,
    );
    return false;
  }
}

/**
 * 停滞の引き上げを受けたセッションが動き出したので、引き上げが付けた`00.check-user`＋
 * `01.check-blocked`を外す（#5326）。呼ぶのは`hasSessionLeftStall`が真になった報告だけ。
 *
 * **これまでは端末・Remote Controlから続けても外れなかった。** セッションはそのまま実装を
 * 終えてPRを作り、`auto-merge`が対応Issueの`00.check-user`を見て自動マージを見送るため、
 * 人がマージするかdevelopへ入るまで止まっていた（#5322・#5324・#5263）。動き出したこと
 * 自体が「人が続け方を決めた」合図で、`resolveNotStartedSession`（#1465）と同じ立場になる。
 *
 * - **外すのは理由が`blocked`のときだけ**（`onlyReasons`）。動き出した報告と同じ回に計画・質問の
 *   `00.check-user`が付くことがあり、`01.check-merge`はレビュー経路の札なので触らない
 * - 外したときに`issue-<番号>`のopenなdevelop向けPRがあれば、現在のHEADのレビューrunの
 *   `auto-merge`ジョブだけを再実行する。PRが先に作られていると、`auto-merge`は「確認待ち」で
 *   見送ったまま終わっており、ラベルを外しても走り直す契機が無い（計画レビュー G1-1）
 *
 * **失敗しても例外を投げない**（`resolveNotStartedSession`と同じ）。
 */
export async function resolveInterruptedSession(params: {
  repositoryFullName: string;
  issueNumber: number;
}): Promise<{ removed: boolean; rerunPullRequest: number | null }> {
  const none = { removed: false, rerunPullRequest: null };
  const parsed = parseRepositoryFullName(params.repositoryFullName);
  if (!parsed) return none;

  let token: string | null;
  let removed: boolean;
  try {
    token = await resolveInstallationToken(params.repositoryFullName);
    if (!token) return none;
    removed = await removeCheckUserWithReason(parsed.owner, parsed.repo, params.issueNumber, token, {
      onlyReasons: ["blocked"],
    });
  } catch (error) {
    console.error(
      `[dispatch] 停滞の引き上げの00.check-userを外せませんでした（${params.repositoryFullName}#${params.issueNumber}）`,
      error,
    );
    return none;
  }
  if (!removed) return none;

  const rerunPullRequest = await tryRerunAutoMergeForIssue({
    ...parsed,
    issueNumber: params.issueNumber,
    token,
  });
  return { removed, rerunPullRequest };
}
