import { getAgentDefinition, type AgentId } from "@/lib/agents/registry";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import { formatRelativeDate } from "@/lib/format-relative-date";
import type {
  DispatchSessionReapReason,
  DispatchSessionStep,
  DispatchSessionView,
} from "@/lib/dispatch/session-state";
import { LOCAL_LABEL_NAME } from "@/lib/github/project-status-dispatch";

/**
 * あるIssueに紐づくセッションを1件選び、画面へ出す形にする（#1264）。
 *
 * `DispatchJob`の寿命は「tmuxセッションが立った」ところで終わっているため、**起動したあとに
 * 何が起きているかは`DispatchSession`しか知らない**。APIは以前から返していたが画面に出して
 * いなかった（`docs/multi-agent/session-notify.md`が「実運用で必要になったら設計する」と
 * 留保していた箇所）。
 *
 * Prismaに触れないため、クライアントコンポーネントからimportできる。
 */

/** 画面に出すセッションの様子。状態（tmux）と様子（フック）を1つに畳んだもの */
export type IssueSessionTone = "running" | "waiting" | "done" | "error";

/** Issueの実装に使われたローカルエージェント。種別の正は`@/lib/agents/registry`（#5720） */
export type IssueImplementationAgent = AgentId;

/**
 * セッションの申告から実装エージェントを判定する（#2581）。
 *
 * `codexThreadKnown`はスレッドIDが取れたかを表す値だが、`false`も「Codexを起動したが、
 * まだスレッドIDを取得できていない」という明示的な申告である。`null`だけがClaude Code
 * （またはCodex対応前のpoller）なので、truthy判定にはしない。
 */
export function resolveIssueImplementationAgent(
  // 旧pollerではcodexThreadKnownから判定する。 送り先の判定（#2919）のように、セッションの一部しか
  // 持たない値からも同じ判定を使えるようにしておく
  session: Pick<DispatchSessionView, "codexThreadKnown" | "agent">,
): IssueImplementationAgent {
  if (session.agent === "gemini" || session.agent === "claude" || session.agent === "codex") return session.agent;
  return session.codexThreadKnown === null ? "claude" : "codex";
}

export type IssueSessionSummary = {
  session: DispatchSessionView;
  tone: IssueSessionTone;
  /** 見出しの文言 */
  label: string;
  /**
   * ホスト名を含まない短い言い方（#1567）。**`label`と同じ分岐で作る。**
   *
   * ホストのセッション一覧（`dispatch-host-panel.tsx`）のように、既にホスト名が見出しに
   * 出ている場所で使う。別の関数として持つと、状態が増えたときに片方だけ更新されて
   * 同じ状態が2通りの言い方で出る。
   */
  shortLabel: string;
  /**
   * 見出しに添える時刻（ISO文字列）。**その文言が何時のことなのかを指す**（#1353）。
   *
   * 入力待ち・応答終了はフックが報告してきた時刻（`activityAt`）で、それ以外はpollerが
   * 最後に見た時刻（`lastReportedAt`）。pollerは1巡ごとに`lastReportedAt`を更新するので、
   * こちらを入力待ちに添えると**何時間前の入力待ちでも「たった今」と出る**。
   */
  at: string;
  /** 補足（終了コード等）。無ければnull */
  detail: string | null;
  /** スマホから答えるための出口。取れていなければnull */
  remoteControlUrl: string | null;
  /** tailnetへ出した開発サーバー（#1265）。**生きているセッションでだけ出す** */
  previewUrl: string | null;
};

/**
 * そのIssueのセッションを1件選ぶ。**生きているものを最優先**し、無ければ直近に報告のあったもの。
 * 終わったセッションも出すのは、「さっきまで動いていたものが終わった」ことを画面から分かる
 * ようにするため（`DispatchJob`の終了済みジョブを出しているのと同じ理由）。
 */
export function findSessionForIssue(
  sessions: readonly DispatchSessionView[],
  repositoryFullName: string,
  issueNumber: number,
): DispatchSessionView | null {
  const mine = sessions.filter(
    (session) =>
      session.repositoryFullName === repositoryFullName && session.issueNumber === issueNumber,
  );
  if (mine.length === 0) return null;
  const alive = mine.find((session) => session.state === "ALIVE");
  if (alive) return alive;
  return [...mine].sort((a, b) => b.lastReportedAt.localeCompare(a.lastReportedAt))[0];
}

/** ステップコード（`session-step.sh`が決めた値）から、画面の言い方へ（#2705） */
const SESSION_STEP_TEXT: Record<DispatchSessionStep, string> = {
  PLANNING: "計画作成中",
  EXPLORING: "調査中",
  EDITING: "実装中",
  LINTING: "Lintチェック中",
  TYPECHECKING: "型チェック中",
  TESTING: "テスト中",
  BUILDING: "ビルド中",
  IOS_VERIFYING: "iOS検証中",
  COMMITTING: "コミット中",
  PUSHING: "push中",
  PR: "PRを作成中",
  ISSUE: "Issueへ記録中",
  ARTIFACT: "アーティファクト公開中",
  RUNNING: "コマンド実行中",
};

/**
 * ステップごとの「その時点で何をしているか」の1行（#4124）。
 *
 * **コマンドの原文はサーバーへ運ばない**（`SESSION_STEPS`の注記）ため、個々の対象までは
 * 書けない。分類の中身（何をしていると「調査中」になるのか）を言葉にして、`EXPLORING`・
 * `RUNNING`のコードだけが並んでいた作業ログを読めるようにする。AIへの問い合わせは要らない。
 */
const SESSION_STEP_DESCRIPTION: Record<DispatchSessionStep, string> = {
  PLANNING: "実装の計画をまとめています",
  EXPLORING: "ファイル・コード・履歴を読んで調べています",
  EDITING: "ファイルを書き換えています",
  LINTING: "Lintでコードの書き方を確認しています",
  TYPECHECKING: "型の整合を確認しています",
  TESTING: "テストを実行しています",
  BUILDING: "ビルドが通るか確認しています",
  IOS_VERIFYING: "Mac miniでiOSのビルド・テストを待っています",
  COMMITTING: "変更をコミットしています",
  PUSHING: "ブランチをpushしています",
  PR: "Pull Requestを作成・更新しています",
  ISSUE: "Issueへコメントを記録しています",
  ARTIFACT: "見た目の確認用ページを公開しています",
  RUNNING: "調査・確認のためのコマンドを実行しています",
};

/** 作業ログの「作業」行の接頭辞。サーバーはステップのコードだけを`作業: <コード>`で残す */
const TIMELINE_STEP_TITLE_PREFIX = "作業: ";

/** 作業ログへ残す「作業」行の題。**文言でなくコードを残す**（表示側で言い換える。#4124） */
export function buildTimelineStepTitle(step: string): string {
  return `${TIMELINE_STEP_TITLE_PREFIX}${step}`;
}

/**
 * 作業ログの「作業」行を画面の言い方へ（#4124）。
 *
 * 保存済みの行は`作業: EXPLORING`のようにコードのまま残っているため、表示のたびに言い換える
 * （過去の行も新しい語彙も同じ経路で日本語になる）。**知らないコードを英語のまま出さない**——
 * pollerはissue-deck本体より新しいことがあり、語彙が先に増えうる（`parseSessionStep`と同じ立場）。
 */
export function describeTimelineStep(title: string): { label: string; description: string | null } | null {
  if (!title.startsWith(TIMELINE_STEP_TITLE_PREFIX)) return null;
  const code = title.slice(TIMELINE_STEP_TITLE_PREFIX.length).trim();
  if (Object.hasOwn(SESSION_STEP_TEXT, code)) {
    const step = code as DispatchSessionStep;
    return { label: SESSION_STEP_TEXT[step], description: SESSION_STEP_DESCRIPTION[step] };
  }
  return { label: "作業中", description: null };
}

/**
 * ステップの申告が「いまも走っている」ことを表しているか（#2705）。
 *
 * **判定は`stepSeenAt`と`activityAt`の前後だけ。** `activity`は`Stop`のたびに`RESPONDED`へ戻る
 * 一方、次のturnが始まったことを知らせるフックは無い（`WORKING`は承認に答えた直後しか飛ばない）。
 * そのため「最後のフックのあとにツールが走ったか」が、走っているかどうかの唯一の手掛かりになる。
 *
 * **人を待っている間は出さない。** 入力待ち・未開始のときに直前の作業を並べると、次に何を
 * すればよいのかが読み取れなくなる（`summarizeIssueSession`が`state`を優先するのと同じ立場）。
 */
export function isSessionStepFresh(session: DispatchSessionView): boolean {
  if (session.state !== "ALIVE") return false;
  if (session.step === null || session.stepSeenAt === null) return false;
  if (session.activity === "WAITING_INPUT" || session.activity === "NOT_STARTED") return false;
  if (session.activityAt === null) return true;
  const seen = new Date(session.stepSeenAt).getTime();
  const activity = new Date(session.activityAt).getTime();
  if (Number.isNaN(seen) || Number.isNaN(activity)) return false;
  return seen >= activity;
}

/** 画面に出すステップ（#2705） */
export type SessionStepNotice = {
  step: DispatchSessionStep;
  /** ピル・一覧行に出す言い方。例:「実装中」 */
  label: string;
  /** そのステップに入ってからの経過。例:「2分」。1分未満はnull（0分と出さない） */
  since: string | null;
};

/**
 * 経過時間を出す上限（ミリ秒）。これを超えたら経過を添えない。
 *
 * 長く同じステップに留まること自体はあり得る（`pnpm build`の待ちなど）が、**時・日の単位で
 * 動かないのは、フックが飛ばなくなった側を疑う場面**で、そこに「12時間」と出しても
 * 読む人の助けにならない。ステップそのものは出したまま、経過だけ黙る。
 */
const STEP_SINCE_MAX_MS = 60 * 60 * 1000;

export function describeSessionStep(
  session: DispatchSessionView,
  now: Date = new Date(),
): SessionStepNotice | null {
  if (!isSessionStepFresh(session) || session.step === null) return null;
  const label = SESSION_STEP_TEXT[session.step];

  let since: string | null = null;
  if (session.stepAt) {
    const enteredAt = new Date(session.stepAt).getTime();
    if (!Number.isNaN(enteredAt)) {
      const elapsedMs = now.getTime() - enteredAt;
      // 切り捨て。まだ1分経っていないものを「1分」と出さない
      const minutes = Math.floor(elapsedMs / 60_000);
      if (minutes >= 1 && elapsedMs <= STEP_SINCE_MAX_MS) since = `${minutes}分`;
    }
  }

  return { step: session.step, label, since };
}

/**
 * 状態（poller＝tmuxのメタデータ）と様子（フック）を1つの表示へ畳む。
 *
 * **`WAITING_INPUT`が意味を持つのは`ALIVE`の間だけ。** セッションが落ちれば入力を待つ相手が
 * いないので、状態の方を優先する。これが「古い入力待ちが残り続けない」ことの担保になっている
 * （残りの担保は`PostToolUse`フックによる`WORKING`への遷移＝#1357と、`Stop`フックによる
 * `RESPONDED`への遷移）。
 */
export function summarizeIssueSession(session: DispatchSessionView): IssueSessionSummary {
  const { remoteControl } = getAgentDefinition(resolveIssueImplementationAgent(session)).capabilities;
  const base = {
    session,
    at: session.lastReportedAt,
    // Remote Controlを持たないCLI（Codex）はURLを出さない。古い値が残っていても表示しない
    remoteControlUrl: remoteControl ? session.remoteControlUrl : null,
    // セッションが終われば`tailscale serve`も撤去されている（cleanupとpollerの回収）。
    // 開いても繋がらないURLを残さない
    previewUrl: session.state === "ALIVE" ? session.previewUrl : null,
  };

  if (session.state === "FAILED") {
    return {
      ...base,
      tone: "error",
      label: `${formatDispatchHostName(session.host)}のセッションが異常終了しました`,
      shortLabel: "異常終了",
      detail: session.exitStatus === null ? null : `終了コード ${session.exitStatus}`,
      // 落ちたセッションのRemote Controlは開いても意味が無い
      remoteControlUrl: null,
      previewUrl: null,
    };
  }
  if (session.state === "EXITED" || session.state === "GONE") {
    // **回答を待ったまま消えた場合だけは別の言い方をする**（#1830）。どちらも「終了しました」と
    // 出すと、役目を終えて自動で畳まれたのか（次に押すものは無い）、こちらの回答を待ったまま
    // 消えたのか（復旧して答える必要がある）を区別できない。
    //
    // **`state`を優先するという方針は変えていない。** `WAITING_INPUT`をここで「今も待っている」
    // 意味には使わず（待つ相手はもういない）、**終わり方の記録**としてだけ読む。答えた後に
    // 作業が進めば`WORKING`／`RESPONDED`へ移るため、終了時点で`WAITING_INPUT`のまま残るのは
    // 実際に答えないうちに消えた場合に限られる。
    const endedWhileWaiting = session.activity === "WAITING_INPUT";
    return {
      ...base,
      tone: endedWhileWaiting ? "waiting" : "done",
      label: endedWhileWaiting
        ? `${formatDispatchHostName(session.host)}のセッションは回答を待っている間に終了しました`
        : `${formatDispatchHostName(session.host)}のセッションは終了しました`,
      shortLabel: endedWhileWaiting ? "回答前に終了" : "終了",
      // 復旧すると会話の続きから始まることは、押す場所（`SessionRecoveryButton`）の側に添える。
      // 両方で言うと同じ案内が2行並ぶ
      detail: endedWhileWaiting ? "あなたの回答を待っている間にセッションが終了しました" : null,
      remoteControlUrl: null,
      previewUrl: null,
    };
  }

  // Claude Code本体がまだ開始していない（#1465）。**`WAITING_INPUT`と混ぜない。**
  // 混ぜると「Remote Controlから答えてください」と出るが、セッションが始まっていない以上
  // Remote Controlは繋がっておらず、画面から辿れる出口がその1つだけになる。
  if (session.activity === "NOT_STARTED") {
    return {
      ...base,
      at: session.activityAt ?? session.lastReportedAt,
      tone: "waiting",
      label: `${formatDispatchHostName(session.host)}のセッションがまだ開始していません`,
      shortLabel: "まだ開始していません",
      detail: `フォルダの信頼確認（Is this a project you created or one you trust?）などで止まっている可能性があります。\`tmux attach -t ${session.tmuxSessionName}\`で答えてください（この確認はリポジトリにつき1回です）`,
      // 繋がっていないURLを出さない（起動時に取れた値が残っていることがある）
      remoteControlUrl: null,
    };
  }
  if (session.activity === "WAITING_INPUT") {
    // 承認ダイアログで許可を求めているとき（#2971）。**質問・計画の待ちと言い分ける**——
    // 「入力を待っています」だけだと、開いた先で何を押せばよいのか（選択肢を選ぶのか、
    // アクセスを許可するのか）が分からない。何の許可かは`describeSessionPermission`が出す
    if (describeSessionPermission(session)) {
      return {
        ...base,
        at: session.activityAt ?? session.lastReportedAt,
        tone: "waiting",
        label: `${formatDispatchHostName(session.host)}のセッションがアクセスの許可を待っています`,
        shortLabel: "許可を待っています",
        detail:
          "許可するか拒否するかをClaude Codeアプリで選んでください。選ぶと確認待ちは自動で外れます",
      };
    }
    return {
      ...base,
      at: session.activityAt ?? session.lastReportedAt,
      tone: "waiting",
      label: `${formatDispatchHostName(session.host)}のセッションが入力を待っています`,
      shortLabel: "入力を待っています",
      detail: remoteControl
        ? "承認プロンプトか質問で止まっています。Remote Controlから答えてください"
        : "承認プロンプトか質問で止まっています。端末から答えてください",
    };
  }
  // 承認プロンプトに答えて作業へ戻った直後（#1357）。**`RESPONDED`と混ぜない。**
  // 混ぜると「応答を終えています」と出て、実際には走っているセッションを終わったように見せる。
  if (session.activity === "WORKING") {
    return {
      ...base,
      at: session.activityAt ?? session.lastReportedAt,
      tone: "running",
      label: `${formatDispatchHostName(session.host)}のセッションが作業中です`,
      shortLabel: "作業中",
      detail: "直前の入力に答えたあと、作業を続けています",
    };
  }
  if (session.activity === "RESPONDED") {
    // **最後の`Stop`のあとにツールが走っていれば、それは新しいturnが始まっている**（#2705）。
    // 次のturnの開始を知らせるフックは無いため、これが無いと走っている最中のセッションが
    // ずっと「応答を終えています」と出る（実際にそう見えていた）。何をしているかはステップの
    // ピルが別に出すので、ここでは`WORKING`と同じ言い方に揃える
    if (isSessionStepFresh(session)) {
      return {
        ...base,
        at: session.stepSeenAt ?? session.lastReportedAt,
        tone: "running",
        label: `${formatDispatchHostName(session.host)}のセッションが作業中です`,
        shortLabel: "作業中",
        detail: null,
      };
    }
    return {
      ...base,
      at: session.activityAt ?? session.lastReportedAt,
      tone: "running",
      label: `${formatDispatchHostName(session.host)}のセッションは応答を終えています`,
      shortLabel: "応答を終えています",
      detail: "作業が終わっている場合と、次の指示を待っている場合があります",
    };
  }
  return {
    ...base,
    tone: "running",
    label: `${formatDispatchHostName(session.host)}で実行中`,
    shortLabel: "実行中",
    detail: null,
  };
}

/**
 * いま作業中（busy）か（#4881）。「セッション終了」の確認ダイアログが、途中の作業を
 * 打ち切ることになると知らせるためにだけ使う。
 *
 * **`summarizeIssueSession`が「作業中」「実行中」と出す状態と揃える。** 入力待ち・起動確認で
 * 止まっている・応答を終えて次の指示を待っている（その後ツールが走っていない）セッションは
 * 作業中にしない。生きていないセッションも同じ。
 */
export function isSessionBusy(session: DispatchSessionView): boolean {
  if (session.state !== "ALIVE") return false;
  if (session.activity === null || session.activity === "WORKING") return true;
  if (session.activity === "RESPONDED") return isSessionStepFresh(session);
  return false;
}

/** 許可を求めているツールの説明（#2971）。名前は画面でもそのまま出し、何をするツールかを添える */
const PERMISSION_TOOL_TEXT: Record<string, string> = {
  Read: "ファイルの読み取り",
  Write: "ファイルの作成",
  Edit: "ファイルの編集",
  MultiEdit: "ファイルの編集",
  NotebookEdit: "ノートブックの編集",
  Glob: "ファイルの検索",
  Grep: "ファイルの検索",
  Bash: "コマンドの実行",
  WebFetch: "Webページの取得",
  WebSearch: "Web検索",
};

export type SessionPermissionNotice = {
  /** 例: `Read（ファイルの読み取り）`・`create_issue（MCP: github）` */
  toolLabel: string;
  /**
   * 何に対する操作か（ファイルのパス・ホスト名）。**コマンドは運ばれてこない**ので、
   * `Bash`では常に`null`（`toolLabel`の「コマンドの実行」だけを出す）
   */
  target: string | null;
};

/**
 * 承認ダイアログで何の許可を待っているか（#2971）。**生きていて入力待ちのセッションでだけ返る。**
 *
 * `Notification / permission_prompt`は「ダイアログが出た」ことしか言わないため、サブPC側が
 * 直前の`PermissionRequest`フックで控えたツール名と対象を、入力待ちの報告に添えて運んでくる。
 * 届いていなければ（質問の待ち・古いサブPC）`null`で、従来どおり「入力を待っています」と出す。
 */
export function describeSessionPermission(
  session: DispatchSessionView,
): SessionPermissionNotice | null {
  if (session.state !== "ALIVE" || session.activity !== "WAITING_INPUT") return null;
  const tool = session.waitingTool;
  if (!tool) return null;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  const toolLabel = mcp
    ? `${mcp[2]}（MCP: ${mcp[1]}）`
    : PERMISSION_TOOL_TEXT[tool]
      ? `${tool}（${PERMISSION_TOOL_TEXT[tool]}）`
      : tool;
  return { toolLabel, target: session.waitingTarget };
}

/**
 * そのセッションが今まさに人の入力を待って止まっているか（#1417）。
 *
 * 承認欄のボタンを引っ込めてRemote Controlへ寄せる判断に使う。**`ALIVE`でなければfalse**。
 * 落ちたセッションの`WAITING_INPUT`は待つ相手がいない古い値で、そのときまでボタンを消すと
 * 画面から`00.check-user`を外す手段が無くなる（`summarizeIssueSession`が状態を優先するのと同じ理由）。
 */
export function isSessionWaitingInput(session: DispatchSessionView | null): boolean {
  if (!session) return false;
  return session.state === "ALIVE" && session.activity === "WAITING_INPUT";
}

/**
 * 1行に畳んだセッション行の文言（#1676）。例:「サブPC・まだ開始していません」。
 *
 * **`summarizeIssueSession`の`shortLabel`にホスト名を添えるだけ**で、状態の分岐をここに増やさない。
 * 別々に分岐を持つと、状態が増えたときに片方だけ更新されて同じ状態が2通りの言い方で出る
 * （`shortLabel`を`label`と同じ分岐で作っているのと同じ理由）。
 *
 * 使う場所は、起動ジョブの行（「サブPCで起動しました」）をこの行へ畳んだとき。畳む前は
 * 同じ「サブPCで動いている」ことを2行で言っていた。
 */
export function compactIssueSessionLabel(session: DispatchSessionView): string {
  const summary = summarizeIssueSession(session);
  return `${formatDispatchHostName(session.host)}　${summary.shortLabel}`;
}

/**
 * 自動終了までの残り時間の表示（#1817）。
 *
 * サブPCの`scripts/reap-sessions.sh`は、条件をすべて満たしたセッションを猶予（既定5分）の後に
 * `tmux kill-session`で畳む。**その猶予を待っている間、画面には「応答を終えています」としか
 * 出ておらず、このまま消えるのか残るのかが読み取れなかった。**
 *
 * **判定はここでやり直さない。** 畳む条件にはworktreeがcleanか・コミットがpush済みかという
 * サブPCのファイルシステムにしか無い事実が含まれ、画面側では同じ判定を組み立てられない。
 * 組み立てようとすると必ずずれ、**終わらないセッションに終了予告が出る**。ここは運ばれてきた
 * 予定（`reapAt`・`reapReason`）を言い方に直すだけ。
 */
export type SessionReapNotice = {
  /**
   * ピル・一覧行に出す短い言い方。例:「あと3分」
   *
   * **「で自動終了」は付けない**（#2473）。なぜ終わるのか・畳まれた後どうなるかは`detail`が
   * 「このまま操作が無ければ自動で終了します。」まで含めて持っており、短い方でも繰り返すと
   * 同じことを2度言うことになる。1分を切ったときの「まもなく」も同じ理由で揃えてある
   * （片方だけ「まもなく自動終了」にすると、同じピルが残り時間によって長さの違う言い方になる）。
   */
  label: string;
  /** なぜ終わるのか・畳まれた後どうなるか。1行で添える */
  detail: string;
  /** 期限まで1分を切っている（次の巡で畳まれる）か */
  imminent: boolean;
};

/** 理由コード（`reap-sessions.sh`が判定した経路）から、画面の言い方へ */
const REAP_REASON_TEXT: Record<DispatchSessionReapReason, string> = {
  ISSUE_CLOSED: "Issueがcloseされているため",
  PR_MERGED: "PRがマージ済みのため",
  HANDOFF_PR_OPEN: "PRを作成しレビューへ引き渡し済みのため",
  HANDOFF_NO_PR: "PRを作らずにローカル作業を終えているため",
  LOCAL_PR_OPEN: "PRを作り終えて待機しているため",
  QUESTION_CLOSED: "対象の手作業Issueがcloseされているため",
  QUESTION_IDLE: "手作業セッションが放置されているため",
  WORKTREE_GONE: "worktreeが削除されているため",
};

/**
 * `QUESTION_CLOSED`・`QUESTION_IDLE`は、いまは手作業セッション（#2771）だけが使う理由コード。
 * 名前は横断質問セッション（#1454・#5051で撤去）の名残で、稼働中のpollerとの互換のために変えていない。
 * 手作業セッションは`--continue`では戻れない（cwdがIssue間で共有される）ため、**実装セッションと
 * 同じ案内を出さない。** 放置で畳まれた場合は終了した行の「作業を再開」（Issueごとに控えた
 * sessionIdで`--resume`。#4231）で同じ会話へ戻れるが、Issueが閉じられている場合は復旧の入口が出ない。
 */

/**
 * 期限を過ぎた予定を出し続けない上限（ミリ秒）。
 *
 * 期限が来れば次の巡（既定30秒）で畳まれるが、回収を止めている（`SESSION_IDLE_MINUTES=0`）・
 * pollerが古い・落ちている場合は畳まれないまま予定だけが残る。**そのときに「まもなく」を
 * 出し続けると、いつまでも終わらない終了予告になる**ので、少し過ぎたら黙る。
 */
const REAP_NOTICE_STALE_MS = 2 * 60 * 1000;

export function describeSessionReap(
  session: DispatchSessionView,
  now: Date = new Date(),
): SessionReapNotice | null {
  // 終わったセッションに終了予告を出さない（`summarizeIssueSession`が状態を優先するのと同じ理由）
  if (session.state !== "ALIVE") return null;
  // **時刻と理由が揃っているときだけ出す。** 理由の無い終了予告は、勝手に消されるとしか読めない
  if (!session.reapAt || !session.reapReason) return null;

  const deadline = new Date(session.reapAt).getTime();
  if (Number.isNaN(deadline)) return null;
  const remainingMs = deadline - now.getTime();
  if (remainingMs < -REAP_NOTICE_STALE_MS) return null;

  // 切り捨て。残り3分10秒を「あと4分」と出すより、早めに言う方が実際の畳まれ方に近い
  // （pollerの巡は最大30秒遅れるため、期限ちょうどには畳まれない）
  const minutes = Math.floor(remainingMs / 60_000);
  const imminent = minutes < 1;
  const head = "、このまま操作が無ければ自動で終了します。";
  let suffix: string;
  if (session.reapReason === "WORKTREE_GONE") {
    suffix = `${head}次に起動するとworktreeを作り直すため、前回の会話は引き継ぎません。`;
  } else if (session.reapReason === "QUESTION_IDLE") {
    suffix = `${head}畳まれた後は、終了した行の「作業を再開」で会話の続きへ戻れます。`;
  } else if (session.reapReason === "QUESTION_CLOSED") {
    suffix = head;
  } else {
    suffix = `${head}worktreeは残るので、次に起動すると前回の続きから再開します。`;
  }

  return {
    label: imminent ? "まもなく" : `あと${minutes}分`,
    detail: `${REAP_REASON_TEXT[session.reapReason]}${suffix}`,
    imminent,
  };
}

/**
 * 終了したセッションを画面から復旧できるか（#1830）。
 *
 * **復旧の実体は「同じIssueで起動ジョブをもう一度積む」だけ。** worktreeを消していなければ
 * ランチャーが`claude --continue`を渡し、前回の会話の続きから再開する（#1541。
 * `scripts/run-issue-session.sh`）。issue-deck側はsession idもホストの内部状態も持たない。
 *
 * ここが返すのは**押せる相手がいるかどうか**（＝セッションがもう動いていないか）だけで、
 * 「サブPCが申告しているか」「未処理のジョブがあるか」は起動ジョブと同じ判定
 * （`resolveDispatchTargetRejection`）に任せる。判定を二重に持つと、押せる条件が場所によって
 * ずれる。
 */
export type SessionRecoveryNotice = {
  /** 主導線（塗りつぶし）で出すか。回答を待ったまま終わったときだけ真 */
  primary: boolean;
  /** ボタンに常に添える1行。押すと何が起きるかを、押す前に読ませる */
  detail: string;
};

export function describeSessionRecovery(
  session: DispatchSessionView,
  options: { isManualStep?: boolean } = {},
): SessionRecoveryNotice | null {
  // 動いているセッションには復旧する相手がいない（止めたい・送りたいは既存の操作の担当）
  if (session.state === "ALIVE") return null;
  // 手作業セッション（#4231）。worktreeもラベルも無く、戻れるかはホストが控えたsessionId次第
  if (options.isManualStep) {
    return {
      primary: session.activity === "WAITING_INPUT",
      detail: `${formatDispatchHostName(session.host)}で前回の会話の続きから再開します（会話の記録が残っていない場合は、本文のチェック状況を読み直した新しい会話で始まります）`,
    };
  }
  const host = formatDispatchHostName(session.host);
  // DeepSeekで動かしたセッション（#6311）。モデルを指定しない復旧は設定の既定のClaudeで立ち、
  // 同じworktreeの会話（DeepSeekでのもの）を`--continue`する。DeepSeekのまま続くと思わせないように言う
  if (ranOnlyOnDeepSeek(session.models)) {
    return {
      primary: session.activity === "WAITING_INPUT",
      detail: `${host}で、DeepSeekでの会話の続きから設定の既定のClaudeで再開します（worktreeはそのまま・${LOCAL_LABEL_NAME}を付け直します）。DeepSeekで続けるには▼から選んでください（新しい会話になります）`,
    };
  }
  // Geminiは会話の再開に未対応（`docs/multi-agent/antigravity.md`）
  if (resolveIssueImplementationAgent(session) === "gemini") {
    return {
      primary: session.activity === "WAITING_INPUT",
      detail: `${host}で新しい会話として再開します（Geminiは会話の再開に未対応。worktreeはそのまま・${LOCAL_LABEL_NAME}を付け直します）`,
    };
  }
  return {
    primary: session.activity === "WAITING_INPUT",
    detail: `${host}で前回の会話の続きから再開します（worktreeはそのまま・${LOCAL_LABEL_NAME}を付け直します）`,
  };
}

/** 転記の集計にDeepSeekだけが載っている（Claudeへ切り替えて続けた会話は両方が並ぶ） */
function ranOnlyOnDeepSeek(models: readonly string[]): boolean {
  return (
    models.some((model) => model.startsWith("deepseek-")) &&
    !models.some((model) => model.startsWith("claude-"))
  );
}

/**
 * 一覧のバッジなど、1語で出したい場所向けの短い表現。
 *
 * **実行中は、分かっていればいま何をしているかを出す**（#2705）。それまでは実行中のセッションで
 * nullを返しており、一覧の行には「サブPC」としか出ていなかった——動いているのは分かるが、
 * テストで詰まっているのかまだ調べているだけなのかが、Issueを開いても分からなかった。
 * 申告が無い（古いpoller・フックがまだ飛んでいない）ときは従来どおりnull。
 *
 * **`now`を渡すと、活動中は`調査中(2分)`のように経過時間を添える**（#2782で#2705の判断を
 * 覆した。元は「一覧の行は狭く、`since`まで並べるとステップ名が折り返す」だったが、呼び出し側
 * （`WorkflowStepBadge`）がこの短い表現だけを見せ、進捗Status・実行先の表記を削る形に変えた
 * ことで、活動＋経過だけなら幅に収まるようになった）。`now`を渡さない（省略・null）ときは
 * 経過を出さず活動名だけ返す——ラベル自体は`now`に依存しないので、マウント前でも短い表記を
 * 出せる。
 */
export function shortIssueSessionLabel(
  session: DispatchSessionView,
  now: Date | null = null,
): string | null {
  if (session.state === "FAILED") return "異常終了";
  // 終了の言い分けは`summarizeIssueSession`と同じ分岐にする（#1830）。片方だけ増やすと、
  // 同じ状態が一覧とIssue詳細で2通りの言い方になる
  if (session.state === "EXITED" || session.state === "GONE") {
    return session.activity === "WAITING_INPUT" ? "回答前に終了" : "終了";
  }
  if (session.activity === "WAITING_INPUT") return "入力待ち";
  // 人が端末で答えるまで進まない点は入力待ちと同じなので、一覧にも出す（#1465）
  if (session.activity === "NOT_STARTED") return "未開始";
  const notice = describeSessionStep(session, now ?? undefined);
  if (!notice) return null;
  return now && notice.since ? `${notice.label}(${notice.since})` : notice.label;
}

/**
 * 実装（`Implementation`）の中でセッションがどこまで来ているか（#2867）。一覧の進捗バーの
 * 調査／実装／検証・仕上げの3マスを、サブPCのフックが報告する作業（`step`。#2705）から決める。
 *
 * **鮮度（`isSessionStepFresh`）は見ない。** 入力待ちで止まっていても、終了していても、
 * 最後に報告した作業がそのセッションの到達点。**「いまの作業」の位置なので、テスト後に
 * 直しへ戻れば1マス戻る**——最高到達点はDBに無く、記録するにはマイグレーションが要るため
 * 今回は持たない（添える字「実装中(3分)」も同じ性質）。
 *
 * 分け方は、ファイルを書き換えていれば「実装」、Lint・型チェック・テスト・ビルド・コミット・
 * push・PR作成なら「検証・仕上げ」、それ以外（読んでいる・計画を書いている・Issueへ記録して
 * いる・アーティファクトを公開している・分類できないコマンド）は「調査」。
 */
export type ImplementationPosition = "exploring" | "editing" | "verifying";

export function resolveImplementationPosition(
  session: Pick<DispatchSessionView, "step"> | null,
): ImplementationPosition {
  switch (session?.step) {
    case "EDITING":
      return "editing";
    case "LINTING":
    case "TYPECHECKING":
    case "TESTING":
    case "BUILDING":
    case "IOS_VERIFYING":
    case "COMMITTING":
    case "PUSHING":
    case "PR":
      return "verifying";
    default:
      return "exploring";
  }
}

/** 「実行中」「作業中」で時刻を省いてよい、最終報告の新しさ（pollerの報告は約30秒間隔） */
const REPORT_FRESH_MS = 3 * 60 * 1000;

/**
 * Issue詳細の状態の行に添える時刻（#6031）。**走っていて報告が届いている間はnull**（作業の経過
 * 時間だけを出す）。ただし報告が止まると`ALIVE`のまま残るため、古ければ最終報告の時刻を出して
 * 途絶に気づけるようにする。それ以外の状態は`summary.at`の時刻をそのまま出す。
 */
export function describeSessionTime(
  session: DispatchSessionView,
  now: Date = new Date(),
): string | null {
  const summary = summarizeIssueSession(session);
  if (summary.shortLabel !== "実行中" && summary.shortLabel !== "作業中") {
    return formatRelativeDate(summary.at);
  }
  const reportedAt = new Date(session.lastReportedAt).getTime();
  if (now.getTime() - reportedAt <= REPORT_FRESH_MS) return null;
  return `最終報告 ${formatRelativeDate(session.lastReportedAt)}`;
}
