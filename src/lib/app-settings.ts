import {
  AGENT_IDS,
  DEFAULT_AGENT_ID,
  agentAssigneeLabel,
  agentToolLabel,
  alternativeAgentId,
  assertNeverAgent,
  type AgentId,
} from "@/lib/agents/registry";

export const AUTO_RETRY_LIMIT_MIN = 0;
export const AUTO_RETRY_LIMIT_MAX = 10;

/** サブPCの「実装を開始」で最初に選ぶエージェント（#3531）。 */
// 選択肢は登録表（`@/lib/agents/registry`）から作る（#5720）。種別を足すとここにも並ぶ
export const DISPATCH_AGENT_OPTIONS: readonly { value: AgentId; label: string }[] = AGENT_IDS.filter((id) => id !== "gemini").map(
  (value) => ({ value, label: agentToolLabel(value) }),
);
export const DEFAULT_DISPATCH_AGENT_SETTING = DEFAULT_AGENT_ID;
export type DefaultDispatchAgent = AgentId;

/** IssueDeck 全体で新規に開始する AI 処理の既定プロバイダー。 */
export type AiExecutionProvider = DefaultDispatchAgent;
export const AI_EXECUTION_PROVIDER_DEFAULT: AiExecutionProvider = DEFAULT_AGENT_ID;

export function parseAiExecutionProvider(value: unknown): AiExecutionProvider | null {
  return parseDefaultDispatchAgent(value);
}

/**
 * 機能別設定をグローバル既定値へ戻すためにDBへ保存する値。
 * 既存の文字列カラムを維持して移行を小さくしつつ、未指定を明確に表現する。
 */
export const AI_PROVIDER_INHERIT = "inherit" as const;

export function resolveAiExecutionAgent(
  override: unknown,
  provider: unknown,
): DefaultDispatchAgent {
  return parseDefaultDispatchAgent(override) ?? parseAiExecutionProvider(provider) ?? AI_EXECUTION_PROVIDER_DEFAULT;
}

/** GitHub Actionsの無人実行に使うCLI。サブPCの既定CLIとは別設定。 */
export const GITHUB_ACTIONS_AGENT_DEFAULT = "claude" as const;
export type GithubActionsAgent = DefaultDispatchAgent;

export function parseGithubActionsAgent(value: unknown): GithubActionsAgent | null {
  return parseDefaultDispatchAgent(value);
}

// 計画を投稿したCLIごとに、続く自動計画レビューで使うCLIを選ぶ。
export type PlanReviewAgent = DefaultDispatchAgent;

/**
 * 計画を立てたのと別のエージェント。2種類なら反対側（claude⇄codex）で、3種類以上なら
 * 登録順で自分以外の最初のもの（`alternativeAgentId`。#5720）。
 */
export function oppositeDispatchAgent(agent: DefaultDispatchAgent): DefaultDispatchAgent {
  return alternativeAgentId(agent);
}

/**
 * 計画レビューの担当を解決する（#5648）。優先順位は ①開始元ごとの個別固定 → ②開始元の反対側。
 * **全体プロバイダー（`aiExecutionProvider`）は使わない**（使うとClaude→Claudeのまま変わらない）。
 * 実行時・設定API・設定画面・実行経路表示のすべてがこの関数を通る。
 */
export function resolvePlanReviewAgent(
  fixed: unknown,
  sourceAgent: DefaultDispatchAgent,
): PlanReviewAgent {
  return parseDefaultDispatchAgent(fixed) ?? oppositeDispatchAgent(sourceAgent);
}

export function parseDefaultDispatchAgent(value: unknown): DefaultDispatchAgent | null {
  return isKnownAgent(value) ? value : null;
}

function isKnownAgent(value: unknown): value is AgentId {
  return value !== "gemini" && typeof value === "string" && (AGENT_IDS as readonly string[]).includes(value);
}

export function parsePlanReviewAgent(value: unknown): PlanReviewAgent | null {
  return parseDefaultDispatchAgent(value);
}

/**
 * 計画レビューの担当AIとして保存してよい値。`inherit`は個別固定を解いて全体設定へ戻す（#4139）。
 * 画面へ返す値は解決済みなので、`inherit`を送れないと一度固定した値を戻せなかった。
 */
export type PlanReviewAgentSetting = PlanReviewAgent | typeof AI_PROVIDER_INHERIT;

export function parsePlanReviewAgentSetting(value: unknown): PlanReviewAgentSetting | null {
  return value === AI_PROVIDER_INHERIT ? AI_PROVIDER_INHERIT : parsePlanReviewAgent(value);
}

// 100%では制限到達まで切り替わらない。0%は常に切り替わり既定の意味を失うため選ばせない。
export const DISPATCH_FAILOVER_THRESHOLD_PERCENT_MIN = 1;
export const DISPATCH_FAILOVER_THRESHOLD_PERCENT_MAX = 100;
export const DISPATCH_FAILOVER_THRESHOLD_PERCENT_DEFAULT = 90;

export function parseDispatchFailoverThresholdPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value >= DISPATCH_FAILOVER_THRESHOLD_PERCENT_MIN &&
    value <= DISPATCH_FAILOVER_THRESHOLD_PERCENT_MAX
    ? value
    : null;
}

// 計画レビューの自動反映（#3648）。上限は人の修正を挟まずに連続して自動反映する回数。
export const PLAN_REVIEW_AUTO_REFLECT_MAX_ROUNDS_MIN = 1;
export const PLAN_REVIEW_AUTO_REFLECT_MAX_ROUNDS_MAX = 10;
export const PLAN_REVIEW_AUTO_REFLECT_MAX_ROUNDS_DEFAULT = 5;

export function parsePlanReviewAutoReflectMaxRounds(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value >= PLAN_REVIEW_AUTO_REFLECT_MAX_ROUNDS_MIN &&
    value <= PLAN_REVIEW_AUTO_REFLECT_MAX_ROUNDS_MAX
    ? value
    : null;
}

/** 取得できた有効な使用量枠のどれかがしきい値に達したか。期限切れの観測値は使わない。 */
export function isDispatchUsageAtOrAboveThreshold(
  windows: readonly { usedPercent: number; expired?: boolean }[],
  thresholdPercent: number,
): boolean {
  return windows.some(
    (window) => window.expired !== true && Number.isFinite(window.usedPercent) && window.usedPercent >= thresholdPercent,
  );
}

// APIリクエストのボディ（JSON.parse直後のunknown値）を検証し、DB保存用の値へ変換する。
// 不正な値は例外を投げず null にフォールバックし、呼び出し側でバリデーションエラーとして扱う。
export function parseAutoRetryLimit(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < AUTO_RETRY_LIMIT_MIN || value > AUTO_RETRY_LIMIT_MAX) return null;
  return value;
}

// サブPCへディスパッチしたジョブの同時実行数の上限（#1179）。**定数で埋め込まない**という
// 決めごと（#1176）があるためAppSettingに持つ。CPUの載せ替えで適正値が変わる。
//
// 既定の3は**Ryzen 5 PRO 4650G（6C/12T）での実測**（guchi-apps/subpc#19・#1812）による。
// 3本の同時ビルドでピーク8.36GiB・swap 0、CPUの合計使用率は753%で12スレッド（1200%）に対して
// まだ頭打ちしていない。4本目は10.61GiBでswapへ3.0GiB落ち、ビルド所要が39.0秒→85.6秒（2.2倍）
// に伸びるため、上限は3本。**先に尽きるのはCPUではなくメモリ**（13Gi・載せ替えでは変わらず）。
//
// 旧既定の2は**Athlon 200GE（2C/4T）だった頃の実測**（#1177）で、`next build`単体が4スレッド中
// 2.6を使い切るCPU律速を避けるための値だった。載せ替えでその律速が消えたため3へ上げた（#1812）。
// 上限の8は、載せ替えを見込んで先に取ってあった余裕（載せ替え後も据え置き）。
export const DISPATCH_CONCURRENCY_MIN = 1;
export const DISPATCH_CONCURRENCY_MAX = 8;
export const DISPATCH_CONCURRENCY_DEFAULT = 3;

// APIリクエストのボディ（JSON.parse直後のunknown値）を検証し、DB保存用の値へ変換する。
export function parseDispatchConcurrency(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < DISPATCH_CONCURRENCY_MIN || value > DISPATCH_CONCURRENCY_MAX) return null;
  return value;
}

// 参照されていない添付画像を自動でゴミ箱へ移すまでの日数（#2475）。
//
// 既定の30日は**下書きの猶予**として決めている。投稿前の下書きはブラウザのlocalStorageに
// しか無く（`use-issue-draft.ts`）、サーバーからは「参照されていない画像」と区別が付かない。
// 短くすると、書きかけのIssueに貼った画像が投稿前に消える。
//
// 選べる値を絞っているのは、ここが**取り消しの効かない処理の唯一のつまみ**だから。
// 自由入力にして1日などを入れられるようにする必要が無い。
export const IMAGE_RETENTION_DAYS_OPTIONS = [7, 30, 90, 180] as const;
export const IMAGE_RETENTION_DAYS_DEFAULT = 30;

export function parseImageRetentionDays(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return (IMAGE_RETENTION_DAYS_OPTIONS as readonly number[]).includes(value) ? value : null;
}

// 次枠実行（#2995）で起動を始める「5時間枠の残り時間」（分）。**枠の終わり際に寄せる値だけ**を
// 並べる——2時間より手前を選べるようにすると「いまの枠で実行する」のと変わらなくなり、枠を
// またいで次の枠を起こすという目的から外れる。
export const NEXT_WINDOW_RUN_LEAD_MINUTES_OPTIONS = [30, 45, 60, 90, 120] as const;
export const NEXT_WINDOW_RUN_LEAD_MINUTES_DEFAULT = 60;

export function parseNextWindowRunLeadMinutes(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return (NEXT_WINDOW_RUN_LEAD_MINUTES_OPTIONS as readonly number[]).includes(value) ? value : null;
}

// 1件起動してから次を起動するまで空ける時間（分）。**0を残してある**のは、1件しか積まない
// 使い方で待たされないようにするため。既定の10分は、枠が開いてから60分のあいだに6件まで
// という見当。
export const NEXT_WINDOW_RUN_INTERVAL_MINUTES_OPTIONS = [0, 5, 10, 15, 30] as const;
export const NEXT_WINDOW_RUN_INTERVAL_MINUTES_DEFAULT = 10;

export function parseNextWindowRunIntervalMinutes(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return (NEXT_WINDOW_RUN_INTERVAL_MINUTES_OPTIONS as readonly number[]).includes(value)
    ? value
    : null;
}

// 次枠実行で起動しない「残り枠の下限」（%・#3100）。**残りがこの値を下回っている間は起動を見送る**。
// 0は制限しない（既定。従来と同じ動き）。自由入力にしないのは、100のような値で無人実行が
// 永久に止まるのを避けるため（上限は半分に留める）。5時間枠・週間枠で同じ選択肢を使う。刻みは5%（#3837）。
export const NEXT_WINDOW_RUN_FLOOR_PERCENT_OPTIONS = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50] as const;
export const NEXT_WINDOW_RUN_FLOOR_PERCENT_DEFAULT = 0;

export function parseNextWindowRunFloorPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return (NEXT_WINDOW_RUN_FLOOR_PERCENT_OPTIONS as readonly number[]).includes(value)
    ? value
    : null;
}

// 5時間枠を開けておく（#3032）時間帯の開始・終了（日本時間の時）。既定は7:00〜23:00——夜間は
// 開けない（寝ている間の枠は次枠実行で使うほうが得なため）。
export const CLAUDE_WINDOW_KEEPALIVE_START_HOUR_DEFAULT = 7;
export const CLAUDE_WINDOW_KEEPALIVE_END_HOUR_DEFAULT = 23;

export function parseClaudeWindowKeepAliveHour(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value >= 0 && value <= 23 ? value : null;
}

// claude-issue-dispatch.ymlがclaude-code-action起動時に付与する--modelの候補値（#622）。
// "auto"は--modelを付与しない特別な値。それ以外はClaude Code CLIが解釈するモデルエイリアス
// （最新のOpus/Sonnet/Haikuに解決される）で、特定のスナップショット日付は含めない
// （固定すると将来のモデル更新を自動で受けられなくなるため）。
//
// **ラベルのバージョン番号（例:「Opus 5.6」）は`CLAUDE_ALIAS_MODEL_IDS`が指す現行モデルの表記**
// （#3374。エイリアスでどのバージョンが動くか画面から分からないというレビュー指摘を受けて追加）。
// エイリアスの指す世代が変わったら、`CLAUDE_ALIAS_MODEL_IDS`とここ・`CLAUDE_MODEL_SHORT_LABELS`の
// バージョン番号をあわせて直す。
export const CLAUDE_MODEL_OPTIONS = [
  { value: "auto", label: "Claude Codeに任せる" },
  { value: "fable", label: "Claude Fable 5.2（最高精度）" },
  { value: "opus", label: "Claude Opus 5.6（高精度）" },
  { value: "sonnet", label: "Claude Sonnet 5.6（標準）" },
  { value: "haiku", label: "Claude Haiku 5.5（高速）" },
] as const;

export const CLAUDE_MODEL_VALUES = CLAUDE_MODEL_OPTIONS.map((option) => option.value);
export const CLAUDE_LOCAL_MODEL_DEFAULT = "sonnet" as const;

export type ClaudeModel = (typeof CLAUDE_MODEL_VALUES)[number];

/**
 * エイリアス（`fable`・`opus`・`sonnet`・`haiku`）が現在指す具体的なモデルID（#3374）。
 *
 * エイリアスはClaude Code CLIが起動時に自動で最新版へ解決するため、issue-deck側は実際に
 * どのスナップショットが動くかを知らない。ここは**表示・料金換算・重さの色分け専用の推定**で、
 * `src/lib/ai-model-pricing.ts`の`MODEL_RATES`にある現行世代を当てる。エイリアスの指す世代が
 * 実際に変わったら（CLI側の既定が更新されたら）ここを直し、`CLAUDE_MODEL_OPTIONS`・
 * `CLAUDE_MODEL_SHORT_LABELS`のバージョン表記もあわせて直す。
 */
export const CLAUDE_ALIAS_MODEL_IDS: Readonly<Record<Exclude<ClaudeModel, "auto">, string>> = {
  fable: "claude-fable-5-2",
  opus: "claude-opus-5-6",
  sonnet: "claude-sonnet-5-6",
  haiku: "claude-haiku-5-5",
};

/**
 * 狭い場所（起動ダイアログのチップ・実行キューの印）に出す短い名前（#2717）。
 * `CLAUDE_MODEL_OPTIONS`のラベルはセレクト向けで、3列に並べると入らない。
 *
 * **`auto`は「おまかせ」ではなく「CLIの既定」**（#2723）。実体は`--model`を付けないことで、
 * どのモデルで立つかはClaude Code側の設定・アカウントの既定で決まる——**作業の内容に応じて
 * 選ばれるわけではない**のに「おまかせ」は賢く選ぶように読める。受付コメント
 * （`lib/dispatch/session-start.ts`）が先に使っていた呼び方へ揃えた。「おまかせ」の名前は、
 * issue-deckがIssueを読んで選ぶ起動ダイアログの選択肢（`lib/claude/model-pick.ts`）が引き継ぐ。
 *
 * バージョン番号は`CLAUDE_ALIAS_MODEL_IDS`と同じ表記にする（#3374）。
 */
export const CLAUDE_MODEL_SHORT_LABELS: Readonly<Record<ClaudeModel, string>> = {
  auto: "CLIの既定",
  fable: "Fable 5.2",
  opus: "Opus 5.6",
  sonnet: "Sonnet 5.6",
  haiku: "Haiku 5.5",
};

export function describeClaudeModel(model: ClaudeModel): string {
  return CLAUDE_MODEL_SHORT_LABELS[model];
}

/**
 * モデルごとの「向いている作業」（#2723）。**起動ダイアログのチップの2行目に出す。**
 *
 * 以前はここに1件あたりの目安金額を出していたが、1回ぶんなのか実費なのかが画面から決まらず、
 * しかも費用の6割強がキャッシュ読み出しのため FableとOpusがほぼ並び、見比べても選べなかった。
 * **選ぶ基準は作業の重さ**なので、そちらを持たせる。実績の金額は「AI使用量」の画面で見る。
 *
 * 短いのはチップの幅が3列で110px前後しかないため。選んだあとの説明文は出さない（#3119。
 * ダイアログを1画面に収めるためで、この2行目と重複していた）。
 */
export const CLAUDE_MODEL_FIT_LABELS: Readonly<Record<ClaudeModel, string>> = {
  auto: "Claude Codeに任せる",
  fable: "難しい調査・設計から",
  opus: "調査・設計判断あり",
  sonnet: "仕様が決まった実装",
  haiku: "文言・文書・設定の修正",
};

// APIリクエストのボディ（JSON.parse直後のunknown値）を検証し、DB保存用の値へ変換する。
// 不正な値は例外を投げず null にフォールバックし、呼び出し側でバリデーションエラーとして扱う。
export function parseClaudeModel(value: unknown): ClaudeModel | null {
  if (typeof value !== "string") return null;
  return (CLAUDE_MODEL_VALUES as readonly string[]).includes(value) ? (value as ClaudeModel) : null;
}

/**
 * ローカルセッション（サブPCで新しく起動するClaude Codeセッション）で使えるモデルの候補（#2756・#2776）。
 * **`haiku`と`auto`を含まない。**
 *
 * - `haiku`: Haiku 5.5はauto modeで動くが、用途を文言・文書・設定の修正に絞るため、
 *   この共用の許可リストには入れない（#6315）。**「実装を開始」と予約で明示指定したときだけ**使える
 *   （`parseLaunchClaudeModel`）。既定モデル・「おまかせ」・計画レビュー・全体レビューには出ない。
 * - `auto`（CLIの既定。`--model`を付けずClaude Code側の設定・アカウントの既定に委ねる）は
 *   #2776で選択肢から外した。「どのモデルで動くか分からない」まま起動できる方式自体が不要
 *   というIssueの要求に加え、`auto`を選べる状態を残すと、`scripts/run-issue-session.sh`の
 *   受付コメント用フォールバック（`ISSUE_DECK_CLAUDE_MODEL`が空のときだけGitHub Actions向け
 *   設定`claudeModel`を代わりに読む処理）との食い違いが表に出やすかった。**この関数の戻り値が
 *   常にfable/opus/sonnetのいずれかになったことで、その食い違いも実質発生しなくなる**
 *   （その処理自体は今回変更していない）。
 *
 * GitHub Actions向け（`claudeModel`・`claudeModelAssist`）は`--allowedTools`での許可制で
 * 対象外——`CLAUDE_MODEL_OPTIONS`のまま`auto`・`haiku`を選べる。
 */
export const CLAUDE_LOCAL_MODEL_OPTIONS = CLAUDE_MODEL_OPTIONS.filter(
  (option) => option.value !== "haiku" && option.value !== "auto",
);

export const CLAUDE_LOCAL_MODEL_VALUES = CLAUDE_LOCAL_MODEL_OPTIONS.map((option) => option.value);

export type ClaudeLocalModel = (typeof CLAUDE_LOCAL_MODEL_VALUES)[number];

// 自動計画レビューに使うClaude Codeの既定。設定追加前はローカル実行モデルの既定（Sonnet）で
// 起動していたため、既存利用者の動作を変えない。
export const PLAN_REVIEW_CLAUDE_MODEL_DEFAULT = CLAUDE_LOCAL_MODEL_DEFAULT;

// APIリクエストのボディ（JSON.parse直後のunknown値）を検証し、DB保存用の値へ変換する。
// `claudeLocalModel`設定や、起動専用の指定を受けない経路のバリデーションに使う。
// `haiku`はここで弾かれ、設定にHaikuが保存されていてもnullへ落ちて
// 呼び出し側の既定（`CLAUDE_LOCAL_MODEL_DEFAULT`）へフォールバックする。
export function parseClaudeLocalModel(value: unknown): ClaudeLocalModel | null {
  if (typeof value !== "string") return null;
  return (CLAUDE_LOCAL_MODEL_VALUES as readonly string[]).includes(value)
    ? (value as ClaudeLocalModel)
    : null;
}

/**
 * 「おまかせ」（Issueの内容からissue-deckがモデルを選ぶ）を表す設定値（#3106）。
 * 「実装を開始」ダイアログの`AUTO_PICK`と同じ文字列で、**`ClaudeModel`ではない**。
 *
 * `AppSetting.claudeLocalModel`にだけ入り、ジョブ（`DispatchJob.claudeModel`）・APIの`model`・
 * pollerへ渡る値には入らない（判定が終わった具体的なモデル名へ解決してから積む）。
 * そのため`parseClaudeLocalModel`はこの値を弾いたままにしてある。
 */
export const MODEL_PICK_SETTING = "pick" as const;

/**
 * 設定「サブPC（Claude）：計画・実装」の候補（#3106）。先頭に「おまかせ」を足した4つで、
 * 「実装を開始」ダイアログの最初の選択になる。
 */
export const CLAUDE_LOCAL_MODEL_SETTING_OPTIONS = [
  { value: MODEL_PICK_SETTING, label: "おまかせ（Issueの内容から選ぶ）" },
  ...CLAUDE_LOCAL_MODEL_OPTIONS,
] as const;

export type ClaudeLocalModelSetting = ClaudeLocalModel | typeof MODEL_PICK_SETTING;

// `claudeLocalModel`設定の検証（設定の読み書き・画面へ渡す値）。ジョブ・APIの`model`には
// `parseClaudeLocalModel`を使う——そちらは`pick`を通さない。
export function parseClaudeLocalModelSetting(value: unknown): ClaudeLocalModelSetting | null {
  return value === MODEL_PICK_SETTING ? MODEL_PICK_SETTING : parseClaudeLocalModel(value);
}

/**
 * ローカルの実装セッションで使えるDeepSeekのモデル（#6289。`docs/deepseek.md`）。Claude Codeの
 * 接続先を`https://api.deepseek.com/anthropic`へ切り替えて動かす（`scripts/run-issue-session.sh`）。
 *
 * **`CLAUDE_LOCAL_MODEL_VALUES`（共用の許可リスト）には入れない。** あちらは既定モデルの設定・計画レビュー・
 * 全体レビュー・一括予約・手作業セッションも読んでおり、足すとそこでもDeepSeekを選べてしまう。
 * 既定モデルがDeepSeekになれば、モデル指定の無いジョブ（非公開リポジトリを含む）にも載る。
 * 受け付けるのは「実装を開始」と予約の明示指定だけで、`parseLaunchClaudeModel`が読む。
 */
export const DEEPSEEK_LOCAL_MODEL_OPTIONS = [
  { value: "deepseek-v4-pro", label: "DeepSeek V4 Pro（公開リポジトリのみ）" },
  { value: "deepseek-flash", label: "DeepSeek Flash（公開リポジトリのみ）" },
] as const;

export const DEEPSEEK_LOCAL_MODEL_VALUES = DEEPSEEK_LOCAL_MODEL_OPTIONS.map((option) => option.value);

export type DeepSeekLocalModel = (typeof DEEPSEEK_LOCAL_MODEL_VALUES)[number];

/** 「実装を開始」・予約の明示指定だけで使えるClaudeのモデル（#6315）。共用の許可リストには入れない */
export const LAUNCH_ONLY_CLAUDE_MODEL = "haiku" as const;

/** 「実装を開始」・予約で明示指定できるClaude Codeのモデル（Claude系＋Haiku＋DeepSeek） */
export type LaunchClaudeModel = ClaudeLocalModel | typeof LAUNCH_ONLY_CLAUDE_MODEL | DeepSeekLocalModel;

export const DEEPSEEK_LOCAL_MODEL_SHORT_LABELS: Readonly<Record<DeepSeekLocalModel, string>> = {
  "deepseek-v4-pro": "DeepSeek V4 Pro",
  "deepseek-flash": "DeepSeek Flash",
};

export const DEEPSEEK_LOCAL_MODEL_FIT_LABELS: Readonly<Record<DeepSeekLocalModel, string>> = {
  "deepseek-v4-pro": "調査・設計判断あり",
  "deepseek-flash": "文言・定型作業",
};

export function isDeepSeekLocalModel(value: unknown): value is DeepSeekLocalModel {
  return typeof value === "string" && (DEEPSEEK_LOCAL_MODEL_VALUES as readonly string[]).includes(value);
}

/** 起動・予約の明示指定（とジョブに記録した値）を読む。共用の`parseClaudeLocalModel`は変えない */
export function parseLaunchClaudeModel(value: unknown): LaunchClaudeModel | null {
  if (isDeepSeekLocalModel(value) || value === LAUNCH_ONLY_CLAUDE_MODEL) return value;
  return parseClaudeLocalModel(value);
}

/** ジョブ（`DispatchJob.claudeModel`）に載りうるモデル。従来のClaude系に、明示指定のDeepSeekを足したもの */
export type JobClaudeModel = ClaudeModel | DeepSeekLocalModel;

/** ジョブの列を読む。既知の語だけを通し、それ以外は`null`（設定の既定に従う） */
export function parseJobClaudeModel(value: unknown): JobClaudeModel | null {
  return isDeepSeekLocalModel(value) ? value : parseClaudeModel(value);
}

export function describeLaunchClaudeModel(model: JobClaudeModel): string {
  return isDeepSeekLocalModel(model) ? DEEPSEEK_LOCAL_MODEL_SHORT_LABELS[model] : describeClaudeModel(model);
}

// Codex CLI起動時の`-m`へ渡す候補（#2550）。"auto"は`-m`を付与しない特別な値。
export const CODEX_MODEL_OPTIONS = [
  { value: "auto", label: "Codexに任せる" },
  { value: "gpt-6.2-astra", label: "GPT-6.2 Astra（最高精度）" },
  { value: "gpt-6.2-sol", label: "GPT-6.2 Sol（高精度）" },
  { value: "gpt-6.1-terra", label: "GPT-6.1 Terra（標準）" },
  { value: "gpt-6-luna", label: "GPT-6 Luna（高速）" },
] as const;

export const CODEX_MODEL_DEFAULT = "gpt-6.1-terra" as const;
export const GITHUB_ACTIONS_CODEX_MODEL_DEFAULT = CODEX_MODEL_DEFAULT;

/** PRレビューと修復workflowが個別指定を持たないときに使う値。 */
export const WORKFLOW_CLAUDE_MODEL_DEFAULT = "auto" as const;
export const WORKFLOW_CODEX_MODEL_DEFAULT = "auto" as const;
export const CODEX_REASONING_EFFORT_OPTIONS = [
  { value: "default", label: "Codex Actionの既定" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
] as const;
export type CodexReasoningEffort = (typeof CODEX_REASONING_EFFORT_OPTIONS)[number]["value"];
export const CODEX_REASONING_EFFORT_DEFAULT = "default" as const;

export function parseCodexReasoningEffort(value: unknown): CodexReasoningEffort | null {
  if (typeof value !== "string") return null;
  return (CODEX_REASONING_EFFORT_OPTIONS as readonly { value: string }[]).some((option) => option.value === value)
    ? (value as CodexReasoningEffort)
    : null;
}

/**
 * 「実装を開始」で指定する推論の強さ（#6863）。Claude Codeは`--effort`、Codexは
 * `model_reasoning_effort`、GeminiはモデルIDの末尾へ同じ語を渡す
 */
export const LAUNCH_EFFORT_VALUES = ["low", "medium", "high", "xhigh"] as const;
export type LaunchEffort = (typeof LAUNCH_EFFORT_VALUES)[number];
export const LAUNCH_EFFORT_DEFAULT: LaunchEffort = "medium";
export const LAUNCH_EFFORT_LABELS: Readonly<Record<LaunchEffort, string>> = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "最高",
};

export function parseLaunchEffort(value: unknown): LaunchEffort | null {
  return LAUNCH_EFFORT_VALUES.find((effort) => effort === value) ?? null;
}

export const CODEX_MODEL_VALUES = CODEX_MODEL_OPTIONS.map((option) => option.value);
export type CodexModel = (typeof CODEX_MODEL_VALUES)[number];

export function parseCodexModel(value: unknown): CodexModel | null {
  if (typeof value !== "string") return null;
  return (CODEX_MODEL_VALUES as readonly string[]).includes(value) ? (value as CodexModel) : null;
}

/**
 * 「実装を開始」ダイアログで選べるCodexのモデル（#3192）。**重い順。**
 * 「おまかせ」の判定候補（`lib/claude/model-pick.ts`）も同じ4つ（Astra・Sol・Terra・Luna）。
 *
 * `auto`（`-m`を付けない起動）は入れない。どのモデルで立つか分からない
 * 方式は、Claude側で選択肢から外したのと同じ理由（#2776）で選ばせない。設定
 * （`AppSetting.codexModel`）には従来どおり残り、ダイアログを経由しない起動が読む。
 * 値は`CODEX_MODEL_OPTIONS`の部分集合なので、選んだものはそのまま`-m`へ渡せる。
 */
export const CODEX_LOCAL_MODEL_VALUES = [
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-terra",
  "gpt-6-luna",
] as const;

export const CODEX_LOCAL_MODEL_OPTIONS = CODEX_MODEL_OPTIONS.filter((option) =>
  (CODEX_LOCAL_MODEL_VALUES as readonly string[]).includes(option.value),
);

export type CodexLocalModel = (typeof CODEX_LOCAL_MODEL_VALUES)[number];

// 自動計画レビューに使うCodex CLIの既定。設定追加前と同じTerraにする。
export const PLAN_REVIEW_CODEX_MODEL_DEFAULT = CODEX_MODEL_DEFAULT;

// ジョブ・APIの`model`の検証（`parseClaudeLocalModel`のCodex版）。`pick`（おまかせ）は通さない。
export function parseCodexLocalModel(value: unknown): CodexLocalModel | null {
  if (typeof value !== "string") return null;
  return (CODEX_LOCAL_MODEL_VALUES as readonly string[]).includes(value)
    ? (value as CodexLocalModel)
    : null;
}

/**
 * 新世代のID（#5668）を知らないpollerへ払い出すときの同格の旧世代ID（#5674）。`gpt-6-luna`は世代が
 * 変わっていないので対象外。
 *
 * 旧pollerは許可リストに無いIDのジョブを`failed`にし、旧ランチャー（`start-plan-review.sh`）も
 * 起動を断る。サーバーの公開はホストの更新より先に起こりうるので、順序を手順で守らせず、
 * pollerが`gpt61CodexModels: true`を申告しない間はここで読み替える。
 */
const PRE_GPT61_CODEX_MODELS: Readonly<Record<string, string>> = {
  "gpt-6.2-astra": "gpt-6-astra",
  "gpt-6.2-sol": "gpt-6-sol",
  "gpt-6.1-terra": "gpt-5.6-terra",
};

export function toPreGpt61CodexModel(model: string): string {
  return PRE_GPT61_CODEX_MODELS[model] ?? model;
}

/** 狭い場所（起動ダイアログのチップ・実行キューの印）に出す短い名前 */
export const CODEX_MODEL_SHORT_LABELS: Readonly<Record<CodexModel, string>> = {
  auto: "CLIの既定",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6-luna": "GPT-6 Luna",
};

export function describeCodexModel(model: CodexModel): string {
  return CODEX_MODEL_SHORT_LABELS[model];
}

/** モデルごとの「向いている作業」（`CLAUDE_MODEL_FIT_LABELS`と同じ位置づけ。チップの2行目） */
export const CODEX_MODEL_FIT_LABELS: Readonly<Record<CodexLocalModel, string>> = {
  "gpt-6.2-astra": "未知の調査・設計から",
  "gpt-6.2-sol": "難しい調査・実装",
  "gpt-6.1-terra": "仕様が決まった実装",
  "gpt-6-luna": "文言修正・定型作業",
};

/**
 * 設定「Codex：サブPCでの計画・実装」の候補（#3192）。先頭に「おまかせ」を足したもので、
 * 「実装を開始」ダイアログの最初の選択になる（`CLAUDE_LOCAL_MODEL_SETTING_OPTIONS`のCodex版）。
 */
export const CODEX_MODEL_SETTING_OPTIONS = [
  { value: MODEL_PICK_SETTING, label: "おまかせ（Issueの内容から選ぶ）" },
  ...CODEX_MODEL_OPTIONS,
] as const;

export type CodexModelSetting = CodexModel | typeof MODEL_PICK_SETTING;

// `codexModel`設定の検証（設定の読み書き・画面へ渡す値）。ジョブ・APIの`model`には
// `parseCodexLocalModel`を使い、`pick`は通さない。払い出し（claim）も同じく`parseCodexModel`が
// `pick`を弾いて既定（Terra）へ落とす——判定はダイアログだけが行う。
export function parseCodexModelSetting(value: unknown): CodexModelSetting | null {
  return value === MODEL_PICK_SETTING ? MODEL_PICK_SETTING : parseCodexModel(value);
}

/**
 * ダイアログを開いたときのCodexモデルの初期選択。設定が「おまかせ」ならそれ、選べる3つのどれかなら
 * その値、それ以外（`auto`）は既定（Terra）。`auto`はダイアログの候補に無く、
 * 選択なしのまま開くとどれで立つのかが分からなくなるため。
 */
export function resolveCodexInitialModel(
  setting: CodexModelSetting,
): CodexLocalModel | typeof MODEL_PICK_SETTING {
  if (setting === MODEL_PICK_SETTING) return MODEL_PICK_SETTING;
  return parseCodexLocalModel(setting) ?? CODEX_MODEL_DEFAULT;
}

// アプリ内の要約・検索・文章整理などで使うモデル（#2562）。
// スナップショット日付を固定せず、同じモデル系列の更新を自動で受けられるエイリアスを使う。
// **選択肢名に実際の実行先を出す**（#5067）。Claude系はAnthropic API、GPT系はサブPCのCodex CLI
// （ChatGPTサブスク枠）で動き、OpenAI API（従量課金）は使わない。DeepSeek系はDeepSeek API（従量課金）で
// 動くが、公開リポジトリが対象の呼び出しだけ（#6283。`docs/deepseek.md`）。`request.ts`の`routeAppAi`が正。
export const APP_AI_MODEL_OPTIONS = [
  { value: "claude-haiku-5-5", label: "Claude Haiku 5.5（高速）・Anthropic API" },
  { value: "claude-sonnet-5-6", label: "Claude Sonnet 5.6（標準）・Anthropic API" },
  { value: "claude-opus-5-6", label: "Claude Opus 5.6（高精度）・Anthropic API" },
  // Fable 5.2は単価がSonnet 5.6の4倍（入力$8 / 出力$40）。**1往復で終わる要約・検索では
  // キャッシュが効かず倍率がそのまま効く**ので、選ぶのは判断力が要る用途（原因診断・
  // 新規アプリの相談）に限る想定（#2717）
  { value: "claude-fable-5-2", label: "Claude Fable 5.2（最高精度）・Anthropic API" },
  { value: "gpt-6.2-sol", label: "GPT-6.2 Sol（最高精度）・DeskMiniのCodex" },
  { value: "gpt-6.1-terra", label: "GPT-6.1 Terra（標準）・DeskMiniのCodex" },
  { value: "gpt-6-luna", label: "GPT-6 Luna（高速）・DeskMiniのCodex" },
  { value: "deepseek-flash", label: "DeepSeek Flash（公開リポジトリのみ）・DeepSeek API" },
  { value: "deepseek-v4-pro", label: "DeepSeek V4 Pro（公開リポジトリのみ）・DeepSeek API" },
] as const;

export const APP_AI_MODEL_DEFAULT = APP_AI_MODEL_OPTIONS[0].value;
export const APP_AI_MODEL_REASONING_DEFAULT = "claude-sonnet-5-6" as const;
export const APP_AI_MODEL_CODEX_DEFAULT = "gpt-6.1-terra" as const;
export const APP_AI_MODEL_VALUES = APP_AI_MODEL_OPTIONS.map((option) => option.value);
export type AppAiModel = (typeof APP_AI_MODEL_VALUES)[number];
export type AppAiProvider = "anthropic" | "openai" | "deepseek";

/** 提供元の世代交代で候補から外したID → 後継。保存済みの値を黙って「主系に従う」へ落とさない */
const LEGACY_APP_AI_MODELS: Readonly<Record<string, AppAiModel>> = {
  "claude-haiku-4-5": "claude-haiku-5-5",
  "claude-sonnet-5": "claude-sonnet-5-6",
  "claude-sonnet-5-5": "claude-sonnet-5-6",
  "claude-opus-5-5": "claude-opus-5-6",
  "claude-fable-5-1": "claude-fable-5-2",
  "gpt-6-sol": "gpt-6.2-sol",
  "gpt-5.6-terra": "gpt-6.1-terra",
};

export function appAiProvider(model: AppAiModel): AppAiProvider {
  if (model.startsWith("gpt-")) return "openai";
  return model.startsWith("deepseek-") ? "deepseek" : "anthropic";
}

export function parseAppAiModel(value: unknown): AppAiModel | null {
  if (typeof value !== "string") return null;
  const current = LEGACY_APP_AI_MODELS[value] ?? value;
  return (APP_AI_MODEL_VALUES as readonly string[]).includes(current)
    ? (current as AppAiModel)
    : null;
}

/** 個別モデルを固定しないアプリ内AIは、主系プロバイダーに対応するモデルを使う。 */
export function resolveAppAiModel(
  override: unknown,
  provider: unknown,
  reasoning = false,
): AppAiModel {
  const configured = parseAppAiModel(override);
  if (configured) return configured;
  const agent = parseAiExecutionProvider(provider) ?? AI_EXECUTION_PROVIDER_DEFAULT;
  switch (agent) {
    case "claude":
      return reasoning ? APP_AI_MODEL_REASONING_DEFAULT : APP_AI_MODEL_DEFAULT;
    case "codex":
      return APP_AI_MODEL_CODEX_DEFAULT;
    case "gemini":
      return APP_AI_MODEL_DEFAULT;
    default:
      return assertNeverAgent(agent);
  }
}

/**
 * 判定に使うAI（#3189・#3245）。「おまかせ」（モデルの自動選択）と、Issue作成の
 * 「タイトル自動」で付くラベルの判定の両方に効く（列名は`modelPickEngine`のまま）。
 *
 * **モデルを選ぶ側のAIであって、選ばれる側ではない。** 選ばれるのは今までどおり
 * `MODEL_PICK_CANDIDATES`（haiku・sonnet・opus・fable）で、ここはその判定を誰にさせるかの設定。
 * ラベル付与ではタイトルと種別は常にアプリ内AIで、ラベルだけがこの設定に従う。
 *
 * `jev`はTypeSafeのSystem Oneモデルで、**文章を書かず候補から1つと確率だけを返す**。
 * 候補外の答えが構造上返らないぶん、応答を読めずにルールへ倒れることが無くなる。
 * ただし`TYPESAFE_API_KEY`が要るため、**未設定・呼び出し失敗のときは`app-ai`と同じ経路へ倒す**。
 */
export const MODEL_PICK_ENGINE_OPTIONS = [
  { value: "app-ai", label: "アプリ内AIのモデルに従う" },
  { value: "jev", label: "Jev（TypeSafe・判定専用／高速・低コスト）" },
] as const;

export const MODEL_PICK_ENGINE_DEFAULT = MODEL_PICK_ENGINE_OPTIONS[0].value;
export const MODEL_PICK_ENGINE_VALUES = MODEL_PICK_ENGINE_OPTIONS.map((option) => option.value);
export type ModelPickEngine = (typeof MODEL_PICK_ENGINE_VALUES)[number];

export function parseModelPickEngine(value: unknown): ModelPickEngine | null {
  if (typeof value !== "string") return null;
  return (MODEL_PICK_ENGINE_VALUES as readonly string[]).includes(value)
    ? (value as ModelPickEngine)
    : null;
}

/**
 * 予約実行の一括予約（#3438）で使うモデルの選択。**エージェントとモデルの組**を1つの文字列
 * `<agent>:<model>`（例: `claude:sonnet`・`codex:gpt-6.2-sol`）で持つ。空文字は「設定に従う」
 * （`claudeLocalModel`・`codexModel`の設定値へ委ねる。`POST /api/nightly-run`が`model`を省略した扱い）。
 *
 * `AppSetting.nextWindowRunBulkModel`の値と、一括予約バーの選択値で共通。
 */
export const BULK_RESERVE_MODEL_DEFAULT = "";

/**
 * Gemini（Antigravity CLI）で選べるモデル（#6826）。値は`agy models`（1.6.7）のIDで、
 * **エフォートはIDの末尾に含まれる**。エフォートは他のエージェントと同じく選ばせないので、
 * 標準の`-medium`だけを持つ。CLI側で名前が変わったら、ここと`subpc-dispatch-poller.sh`の
 * 許可リストを直す。
 */
export const GEMINI_MODEL_VALUES = ["gemini-helium-medium", "gemini-4-hydrogen-medium"] as const;
export type GeminiModel = (typeof GEMINI_MODEL_VALUES)[number];

export function parseGeminiModel(value: unknown): GeminiModel | null {
  return GEMINI_MODEL_VALUES.find((model) => model === value) ?? null;
}

export function describeGeminiModel(model: "auto" | GeminiModel): string {
  if (model === "gemini-helium-medium") return "Gemini Helium";
  if (model === "gemini-4-hydrogen-medium") return "Gemini Hydrogen";
  return "Antigravity の既定モデル";
}

/**
 * エージェントごとのローカルセッション用モデル（#5720）。**種別を足したらここへ1行足す**
 * （`satisfies`で漏れが型エラーになる）。モデルの選択肢・読み取り・表示名は下の
 * `AGENT_LOCAL_MODEL_CATALOG`が持つ。
 */
type AgentLocalModelMapDefinition = {
  gemini: "auto" | GeminiModel;
  claude: ClaudeLocalModel;
  codex: CodexLocalModel;
};
// 登録表の種別で引き直す。定義に無い種別があると、ここが型エラーになる
export type AgentLocalModelMap = { [A in AgentId]: AgentLocalModelMapDefinition[A] };

export type AgentLocalModel = AgentLocalModelMap[AgentId];

type AgentLocalModelCatalog<A extends AgentId> = {
  /** 一括予約などのプルダウンでのグループ名 */
  groupLabel: string;
  values: readonly AgentLocalModelMap[A][];
  /** 選ばなかったときに使うモデル */
  defaultModel: AgentLocalModelMap[A];
  parse: (value: unknown) => AgentLocalModelMap[A] | null;
  describe: (model: AgentLocalModelMap[A]) => string;
};

export const AGENT_LOCAL_MODEL_CATALOG: { [A in AgentId]: AgentLocalModelCatalog<A> } = {
  gemini: {
    groupLabel: "Gemini",
    values: ["auto", ...GEMINI_MODEL_VALUES],
    defaultModel: "auto",
    parse: (value) => (value === "auto" ? "auto" : parseGeminiModel(value)),
    describe: describeGeminiModel,
  },
  claude: {
    groupLabel: "Claude Code",
    values: CLAUDE_LOCAL_MODEL_VALUES,
    defaultModel: CLAUDE_LOCAL_MODEL_DEFAULT,
    parse: parseClaudeLocalModel,
    describe: describeClaudeModel,
  },
  codex: {
    groupLabel: "Codex（ChatGPT）",
    values: CODEX_LOCAL_MODEL_VALUES,
    defaultModel: CODEX_MODEL_DEFAULT,
    parse: parseCodexLocalModel,
    describe: describeCodexModel,
  },
};

/** そのエージェントのローカルモデルとして読めるか。読めなければ`null` */
export function parseAgentLocalModel<A extends AgentId>(
  agent: A,
  value: unknown,
): AgentLocalModelMap[A] | null {
  return (AGENT_LOCAL_MODEL_CATALOG[agent] as AgentLocalModelCatalog<A>).parse(value);
}

export function describeAgentLocalModel<A extends AgentId>(agent: A, model: AgentLocalModelMap[A]): string {
  return (AGENT_LOCAL_MODEL_CATALOG[agent] as AgentLocalModelCatalog<A>).describe(model);
}

/** ジョブ・予定に載せるモデルの列。列は種別ごとに分かれている（`claudeModel`・`codexModel`・`geminiModel`） */
export type AgentModelColumns = {
  claudeModel: ClaudeLocalModel | null;
  codexModel: CodexLocalModel | null;
  geminiModel: GeminiModel | null;
};

/**
 * エージェントとモデルの語から、載せる列を決める（#3192・#5720）。**`model`の語は`agent`で決まり**、
 * 別のエージェントの語（Codexへ`opus`等）は`null`（呼び出し側が400で断る）。
 * 種別を足したら列とここの`case`を足す。
 */
export function agentModelColumns(agent: AgentId, model: unknown): AgentModelColumns | null {
  switch (agent) {
    case "gemini": {
      const none = { claudeModel: null, codexModel: null, geminiModel: null };
      if (model == null || model === "auto") return none;
      const geminiModel = parseGeminiModel(model);
      return geminiModel ? { ...none, geminiModel } : null;
    }
    case "claude": {
      const claudeModel = parseClaudeLocalModel(model);
      return claudeModel ? { claudeModel, codexModel: null, geminiModel: null } : null;
    }
    case "codex": {
      const codexModel = parseCodexLocalModel(model);
      return codexModel ? { claudeModel: null, codexModel, geminiModel: null } : null;
    }
    default:
      return assertNeverAgent(agent);
  }
}

/** `launchModelColumns`の戻り値。Claudeの列にDeepSeekのモデルも入りうる */
export type LaunchModelColumns = {
  claudeModel: LaunchClaudeModel | null;
  codexModel: CodexLocalModel | null;
  geminiModel: GeminiModel | null;
};

/**
 * `agentModelColumns`に、Claude Codeの起動専用モデル（DeepSeek #6289・Haiku #6315）を受け付ける分を足したもの。
 * **「実装を開始」（`POST /api/dispatch`のLAUNCH）と予約（`POST /api/nightly-run`）だけが使う。**
 * 公開リポジトリかどうかは呼び出し側が`areAllRepositoriesPublic`で確かめる。
 */
export function launchModelColumns(agent: AgentId, model: unknown): LaunchModelColumns | null {
  if (agent === "claude" && (isDeepSeekLocalModel(model) || model === LAUNCH_ONLY_CLAUDE_MODEL)) {
    return { claudeModel: model, codexModel: null, geminiModel: null };
  }
  return agentModelColumns(agent, model);
}

// Geminiはレビューを実行しないので、一括予約などのプルダウンでは選べない（#6768）
type ModelChoosableAgentId = Exclude<AgentId, "gemini">;
export type BulkReserveModelChoice = {
  [A in ModelChoosableAgentId]: { agent: A; model: AgentLocalModelMap[A] };
}[ModelChoosableAgentId];

export function encodeBulkReserveModel(choice: BulkReserveModelChoice | null): string {
  return choice ? `${choice.agent}:${choice.model}` : BULK_RESERVE_MODEL_DEFAULT;
}

/** 不正な値は`undefined`（保存APIは400で断り、読み出しは「設定に従う」へ落とす） */
export function parseBulkReserveModelChoice(value: unknown): BulkReserveModelChoice | null | undefined {
  if (value === BULK_RESERVE_MODEL_DEFAULT) return null;
  if (typeof value !== "string") return undefined;
  const [agent, model] = value.split(":");
  if (!isKnownAgent(agent) || agent === "gemini") return undefined;
  const parsed = parseAgentLocalModel(agent, model);
  return parsed ? ({ agent, model: parsed } as BulkReserveModelChoice) : undefined;
}

/** プルダウンのグループ。「設定に従う」は`BULK_RESERVE_MODEL_DEFAULT`の空文字 */
export const BULK_RESERVE_MODEL_GROUPS: readonly {
  label: string;
  options: readonly { value: string; label: string }[];
}[] = AGENT_IDS.filter((id) => id !== "gemini").map((agent) => {
  const catalog = AGENT_LOCAL_MODEL_CATALOG[agent] as AgentLocalModelCatalog<AgentId>;
  return {
    label: catalog.groupLabel,
    options: catalog.values.map((model) => ({
      value: `${agent}:${model}`,
      label: catalog.describe(model),
    })),
  };
});

/** 選択値の表示名（保存値が不正・空なら「設定に従う」） */
export function describeBulkReserveModel(value: string): string {
  const choice = parseBulkReserveModelChoice(value);
  if (!choice) return "設定に従う";
  const group = agentAssigneeLabel(choice.agent);
  const name = describeAgentLocalModel(choice.agent, choice.model);
  return `${group} ・ ${name}`;
}

// コードレビューの提案条件（#3685）。「コードレビュー」ビューで、未実施でなくても再レビューを
// 提案する基準。前回から経過日数が既定の30日以上、または前回以降に入ったマージ済みPRが既定の
// 100件以上で提案する。
export const CODE_REVIEW_RECOMMEND_DAYS_MIN = 1;
export const CODE_REVIEW_RECOMMEND_DAYS_MAX = 365;
export const CODE_REVIEW_RECOMMEND_DAYS_DEFAULT = 30;
export const CODE_REVIEW_RECOMMEND_PR_COUNT_MIN = 1;
export const CODE_REVIEW_RECOMMEND_PR_COUNT_MAX = 1000;
export const CODE_REVIEW_RECOMMEND_PR_COUNT_DEFAULT = 100;

export function parseCodeReviewRecommendDays(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < CODE_REVIEW_RECOMMEND_DAYS_MIN || value > CODE_REVIEW_RECOMMEND_DAYS_MAX) return null;
  return value;
}

export function parseCodeReviewRecommendPrCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < CODE_REVIEW_RECOMMEND_PR_COUNT_MIN || value > CODE_REVIEW_RECOMMEND_PR_COUNT_MAX) {
    return null;
  }
  return value;
}
