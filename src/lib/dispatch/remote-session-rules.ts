import { extractUploadedImageFilenames } from "@/lib/uploaded-images";

/**
 * リモートセッション（#4743）の判定と表示。**DBに触らない側**で、画面とAPIが同じ関数を使う。
 *
 * リモートセッションは、リポジトリだけを指定してサブPCに立てるClaude Codeのセッション
 * （`claude --remote-control`付き）。会話はClaude Codeアプリ側で行い、issue-deckは
 * 起動・一覧・終了だけを持つ。設計は docs/remote-session.md。
 */

/** 状態。`starting`（起動ジョブ待ち）→`running`→`ended`、または`failed` */
export const REMOTE_SESSION_STATUSES = ["starting", "running", "ended", "failed"] as const;

export type RemoteSessionStatus = (typeof REMOTE_SESSION_STATUSES)[number];

/** 終わっていない状態。一覧に出し、上限の計上に使う */
export const ACTIVE_REMOTE_SESSION_STATUSES: readonly RemoteSessionStatus[] = ["starting", "running"];

export function parseRemoteSessionStatus(value: unknown): RemoteSessionStatus {
  return (REMOTE_SESSION_STATUSES as readonly unknown[]).includes(value)
    ? (value as RemoteSessionStatus)
    : "failed";
}

/**
 * 1ホストで同時に動かせるリモートセッションの本数。**pollerの`REMOTE_SESSION_MAX`と揃える**
 * （最終的な判定はtmuxを見られるpoller側。ここは押す前に断るための写し）。
 */
export const REMOTE_SESSION_MAX_PER_HOST = 3;

/** `DispatchJob.issueNumber`の埋め草。リモートセッションはIssueに紐づかない */
export const REMOTE_SESSION_ISSUE_NUMBER = 0;

/**
 * リモートセッション画面を開くときに、選んでおくリポジトリを渡すクエリ（#5047）。
 * Issue詳細の「リモートセッションで聞く」が付け、画面は開いた時点の値だけを読む
 */
export const REMOTE_SESSION_REPOSITORY_PARAM = "rsrepo";

/**
 * tmuxのセッション名。**`<リポジトリ名>-remote-<8文字>`**で、実装セッションの`-issue-<番号>`の
 * 規約から外す（外さないと引き上げ・停滞検知・自動再開の対象に混ざる）。pollerの
 * `REMOTE_SESSION_NAME_PATTERN`と同じ形。
 */
export const REMOTE_SESSION_NAME_PATTERN = /^[A-Za-z0-9_-]+-remote-[a-z0-9]{8}$/;

const SUFFIX_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function buildRemoteSessionName(
  repositoryFullName: string,
  random: () => number = Math.random,
): string {
  // tmuxはセッション名の`.`・`:`を受け付けないため、他のランチャーの`SAFE_REPO`と同じく置き換える
  const repo = (repositoryFullName.split("/")[1] ?? repositoryFullName).replace(/[^A-Za-z0-9_-]/g, "-");
  let suffix = "";
  for (let i = 0; i < 8; i++) {
    suffix += SUFFIX_ALPHABET[Math.floor(random() * SUFFIX_ALPHABET.length) % SUFFIX_ALPHABET.length];
  }
  return `${repo}-remote-${suffix}`;
}

/** 起動を断る理由。**画面にそのまま出す前提**で`describeRemoteSessionRejection`が文言を持つ */
export type RemoteSessionRejection =
  | "no_host"
  | "host_offline"
  | "unsupported"
  | "repository_not_runnable"
  | "limit_reached"
  /** 再開（#4874）に対応していないpoller。起動の判定（`resolveRemoteSessionRejection`）では返さない */
  | "resume_unsupported"
  /** 最初の指示（#5405）に対応していないpoller。指示つきの起動のときだけ、呼び出し側が判定する */
  | "initial_prompt_unsupported";

/** 判定に要るホストの情報 */
export type RemoteSessionHostInfo = {
  name: string;
  online: boolean;
  remoteSessionCapable: boolean;
  repositories: string[];
  activeCount: number;
  /** 終了したセッションを会話ごと再開できるpollerか（#4874。`supportsRemoteSessionResume`） */
  resumeCapable: boolean;
  /** 起動時の最初の指示を渡せるpollerか（#5405。`supportsRemoteSessionInitialPrompt`） */
  initialPromptCapable: boolean;
};

/**
 * そのホストでそのリポジトリのセッションを起動できるか。起動できるなら`null`。
 *
 * 順序は「押した人が次に何をすればよいか」が分かる順（オフライン→pollerが古い→未登録→上限）。
 */
export function resolveRemoteSessionRejection(
  host: RemoteSessionHostInfo | null,
  repositoryFullName: string,
): RemoteSessionRejection | null {
  if (!host) return "no_host";
  if (!host.online) return "host_offline";
  if (!host.remoteSessionCapable) return "unsupported";
  if (!host.repositories.includes(repositoryFullName)) return "repository_not_runnable";
  if (host.activeCount >= REMOTE_SESSION_MAX_PER_HOST) return "limit_reached";
  return null;
}

export function describeRemoteSessionRejection(rejection: RemoteSessionRejection): string {
  switch (rejection) {
    case "no_host":
      return "起動できるホストがありません。DeskMiniの常駐プログラムが動いているか確認してください。";
    case "host_offline":
      return "DeskMiniがオフラインです。";
    case "unsupported":
      return "DeskMiniの常駐プログラムがリモートセッションに対応していません。設定の実行環境から「更新して再起動」を押してください。";
    case "repository_not_runnable":
      return "このリポジトリはDeskMiniに登録されていません。";
    case "limit_reached":
      return `同時に動かせるリモートセッションは${REMOTE_SESSION_MAX_PER_HOST}本までです。使っていないセッションを終了してください。`;
    case "resume_unsupported":
      return "DeskMiniの常駐プログラムがセッションの再開に対応していません。設定の実行環境から「更新して再起動」を押してください。";
    case "initial_prompt_unsupported":
      return "DeskMiniの常駐プログラムが最初の指示の事前入力に対応していません。設定の実行環境から「更新して再起動」を押すか、指示を空にして起動してください。";
  }
}

/**
 * 再開（#4874）に対応したpollerの版数。**この版数からランチャーが同じworktreeパスの転記を見つけて
 * `claude --continue`で起こす**。古いpollerへ配ると、同じ名前で新しい会話を始めてしまう
 * （会話は消えないが「再開」にならない）ため、申告された版数で配り分ける。
 */
export const REMOTE_SESSION_RESUME_MIN_AGENT_VERSION = 41;

/** ホスト申告の`agentVersion`（pollerの版数。文字列）が再開に対応しているか */
export function supportsRemoteSessionResume(agentVersion: string | null | undefined): boolean {
  if (!agentVersion || !/^\d+$/.test(agentVersion)) return false;
  return Number(agentVersion) >= REMOTE_SESSION_RESUME_MIN_AGENT_VERSION;
}

/**
 * 起動時の最初の指示（#5405）に対応したpollerの版数。古いpollerは`initialPrompt`を黙って無視し、
 * 指示が渡らないまま起動してしまうため、指示つきの起動だけ申告された版数で配り分ける。
 */
export const REMOTE_SESSION_INITIAL_PROMPT_MIN_AGENT_VERSION = 43;

/** 最初の指示の上限文字数（#5405）。環境変数で渡すため、`execve`の上限（128KiB）に十分収まる大きさにする */
export const REMOTE_SESSION_INITIAL_PROMPT_MAX_LENGTH = 20_000;

/** 最初の指示へ添付できる画像の枚数（#5637） */
export const REMOTE_SESSION_INITIAL_PROMPT_MAX_IMAGES = 5;

/** 最初の指示に含まれる、アップロード済み画像のファイル名の数（同じ画像は1枚と数える） */
export function countRemoteSessionPromptImages(prompt: string): number {
  return extractUploadedImageFilenames(prompt).length;
}

/** ホスト申告の`agentVersion`が最初の指示に対応しているか */
export function supportsRemoteSessionInitialPrompt(agentVersion: string | null | undefined): boolean {
  if (!agentVersion || !/^\d+$/.test(agentVersion)) return false;
  return Number(agentVersion) >= REMOTE_SESSION_INITIAL_PROMPT_MIN_AGENT_VERSION;
}

/**
 * 画面・APIから届いた最初の指示を正規化する（#5405）。前後の空白を除き、空なら`null`（指示なし）。
 * 文字列でない・上限超過は`"invalid"`。
 */
export function normalizeRemoteSessionInitialPrompt(value: unknown): string | null | "invalid" {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return "invalid";
  // NULは環境変数に載らず、tmuxへ渡す文字列も壊すため弾く
  if (value.includes("\0")) return "invalid";
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.length > REMOTE_SESSION_INITIAL_PROMPT_MAX_LENGTH) return "invalid";
  if (countRemoteSessionPromptImages(trimmed) > REMOTE_SESSION_INITIAL_PROMPT_MAX_IMAGES) return "invalid";
  return trimmed;
}

/**
 * 新規Issueの書きかけ（タイトル・本文）から、リモートセッションの最初の指示を組み立てる（#5628）。
 * どちらも空なら`null`（転記しない）。上限を超える分は末尾を切り詰める。
 */
export function buildRemoteSessionPromptFromDraft(title: string, body: string): string | null {
  const text = [title.trim(), body.trim()].filter(Boolean).join("\n\n").replaceAll("\0", "");
  if (text === "") return null;
  return text.slice(0, REMOTE_SESSION_INITIAL_PROMPT_MAX_LENGTH);
}

/**
 * 終了したセッションを会話ごと再開できるか（#4874）。
 *
 * **一度でも動いた（`lastSeenAt`がある）`ended`・`failed`だけ**を対象にする。起動に失敗したまま
 * 一度も動かなかったものには続ける会話が無い。`failed`を含めるのは、再開の起動が失敗した行を
 * もう一度再開できるようにするため（行は再開のたびに使い回すので、`lastSeenAt`は前回の稼働から残る）。
 */
export function isRemoteSessionResumable(session: Pick<RemoteSessionView, "status" | "lastSeenAt">): boolean {
  return (session.status === "ended" || session.status === "failed") && session.lastSeenAt !== null;
}

/**
 * 起動先のホストを選ぶ。**そのリポジトリを起動できるホストを優先**し、無ければ断る理由が
 * 一番先に進んでいるホスト（＝押した人にいちばん役立つ理由が出るホスト）を返す。
 */
export function pickRemoteSessionHost(
  hosts: readonly RemoteSessionHostInfo[],
  repositoryFullName: string,
): RemoteSessionHostInfo | null {
  const order: (RemoteSessionRejection | null)[] = [
    null,
    "limit_reached",
    "repository_not_runnable",
    "unsupported",
    "host_offline",
  ];
  let best: RemoteSessionHostInfo | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const host of hosts) {
    const rank = order.indexOf(resolveRemoteSessionRejection(host, repositoryFullName));
    if (rank !== -1 && rank < bestRank) {
      best = host;
      bestRank = rank;
    }
  }
  return best;
}

/** 画面へ返すリモートセッション */
export type RemoteSessionView = {
  id: string;
  repositoryFullName: string;
  host: string;
  tmuxSessionName: string;
  status: RemoteSessionStatus;
  remoteControlUrl: string | null;
  failureMessage: string | null;
  /** 終了ジョブを積んで結果を待っている */
  stopping: boolean;
  createdAt: string;
  lastSeenAt: string | null;
};

/**
 * 実行状況のホストカード（#4836）に並べる、そのホストのリモートセッション。
 * 終わったもの（`ended`・`failed`）は除き、起動の古い順に並べる。
 */
export function selectHostRemoteSessions(
  sessions: readonly RemoteSessionView[],
  hostName: string,
): RemoteSessionView[] {
  return sessions
    .filter(
      (session) => session.host === hostName && ACTIVE_REMOTE_SESSION_STATUSES.includes(session.status),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * 左メニュー・ホームのタイルに出す起動数（#4948）。終わっていないもの（起動中＋稼働中）を全ホスト
 * 合計で数え、URLを待っている`starting`が1本でもあれば`starting`を立てる（回転アイコン）。
 * 終了を押して結果を待っている（`stopping`）ものは、押した時点で減ったように見せるため数えない。
 * 状態をまだ取得できていないときは`count`をnullにして数字を出さない（0と区別する）。
 */
export function summarizeRemoteSessionNav(
  sessions: readonly Pick<RemoteSessionView, "status" | "stopping">[],
  loaded: boolean,
): { count: number | null; starting: boolean } {
  if (!loaded) return { count: null, starting: false };
  const active = sessions.filter(
    (session) => !session.stopping && ACTIVE_REMOTE_SESSION_STATUSES.includes(session.status),
  );
  return { count: active.length, starting: active.some((session) => session.status === "starting") };
}

/** `GET /api/remote-sessions`の応答 */
export type RemoteSessionState = {
  sessions: RemoteSessionView[];
  hosts: RemoteSessionHostInfo[];
  maxPerHost: number;
};

/** pollerがホスト申告で送ってくる、生きているリモートセッション */
export type ReportedRemoteSession = {
  tmuxSessionName: string;
  remoteControlUrl: string | null;
};

const MAX_REPORTED_REMOTE_SESSIONS = 20;

/**
 * ホスト申告の`remoteSessions`を検証する。**配列でなければ`null`（未申告＝古いpoller）**で、
 * そのときは突き合わせをしない（空配列と取り違えると、全部を終了扱いにしてしまう）。
 */
export function parseReportedRemoteSessions(
  value: unknown,
  parseUrl: (value: unknown) => string | null,
): ReportedRemoteSession[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const sessions: ReportedRemoteSession[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { tmuxSessionName, remoteControlUrl } = item as Record<string, unknown>;
    if (typeof tmuxSessionName !== "string" || !REMOTE_SESSION_NAME_PATTERN.test(tmuxSessionName)) continue;
    if (seen.has(tmuxSessionName)) continue;
    seen.add(tmuxSessionName);
    sessions.push({ tmuxSessionName, remoteControlUrl: parseUrl(remoteControlUrl) });
    if (sessions.length === MAX_REPORTED_REMOTE_SESSIONS) break;
  }
  return sessions;
}

/** 無操作でpollerが自動終了したセッションに残す理由（#4871） */
export const REMOTE_SESSION_IDLE_ENDED_MESSAGE = "一定時間操作が無かったため、自動で終了しました。";

/**
 * ホスト申告の`remoteSessionsIdleEnded`（直近に無操作で自動終了したセッション名）を検証する。
 * **配列でなければ`null`（未申告＝古いpoller）**。形の合わない名前は捨てる。
 */
export function parseIdleEndedRemoteSessions(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !REMOTE_SESSION_NAME_PATTERN.test(item)) continue;
    names.add(item);
    if (names.size === MAX_REPORTED_REMOTE_SESSIONS) break;
  }
  return [...names];
}

/** 状態の表示名 */
export function describeRemoteSessionStatus(status: RemoteSessionStatus): string {
  switch (status) {
    case "starting":
      return "起動中";
    case "running":
      return "稼働中";
    case "ended":
      return "終了";
    case "failed":
      return "起動失敗";
  }
}
