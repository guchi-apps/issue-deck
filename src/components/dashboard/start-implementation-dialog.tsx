"use client";

import {
  Asterisk,
  ClipboardCopy,
  Diamond,
  Hourglass,
  Server,
  SquareTerminal,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useProgressStatusMutation } from "@/hooks/use-progress-status-mutation";
import { alternativeAgentId, assertNeverAgent } from "@/lib/agents/registry";

import {
  CLAUDE_MODEL_FIT_LABELS,
  CODEX_LOCAL_MODEL_VALUES,
  CODEX_MODEL_FIT_LABELS,
  DEEPSEEK_LOCAL_MODEL_FIT_LABELS,
  DEEPSEEK_LOCAL_MODEL_VALUES,
  LAUNCH_ONLY_CLAUDE_MODEL,
  describeClaudeModel,
  describeCodexModel,
  describeLaunchClaudeModel,
  MODEL_PICK_SETTING,
  isDeepSeekLocalModel,
  parseLaunchClaudeModel,
  parseCodexLocalModel,
  resolveCodexInitialModel,
  isDispatchUsageAtOrAboveThreshold,
  type ClaudeLocalModel,
  type ClaudeLocalModelSetting,
  type CodexLocalModel,
  type CodexModelSetting,
  type DeepSeekLocalModel,
  type DefaultDispatchAgent,
  type LaunchClaudeModel,
  GEMINI_MODEL_VALUES,
  describeGeminiModel,
  type GeminiModel,
} from "@/lib/app-settings";
import { ApiErrorMessage } from "@/components/dashboard/api-error-message";
import {
  AgentChip,
  ModelChip,
  CodexLimitationsNotice,
  ModelPickNotice,
} from "@/components/dashboard/agent-model-chips";
import {
  StartOptionChip,
  START_OPTION_ICONS,
} from "@/components/dashboard/start-option-chip";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useDispatchState, type DispatchStateHandle } from "@/hooks/use-dispatch-state";
import { useIssueRepoMeta } from "@/hooks/use-issue-repo-meta";
import { useIssueMutations } from "@/hooks/use-issue-mutations";
import { useModelPick } from "@/hooks/use-model-pick";
import { buildModelPickRecord } from "@/lib/claude/model-pick-record";
import { useNightlyRunSettings } from "@/hooks/use-nightly-run";
import { useClaudeUsage } from "@/hooks/use-claude-usage";
import { useCodexUsage } from "@/hooks/use-codex-usage";
import {
  DEFAULT_DISPATCH_AGENT,
  describeDispatchAgent,
  describeDispatchEnqueueRejection,
  findBlockingSession,
  findDispatchJobForIssue,
  isActiveDispatchJobStatus,
  isDispatchAgentSelectable,
  hostSupportsAgent,
  resolveDefaultDispatchHost,
  resolveDispatchTargetRejection,
  type DispatchAgent,
  type DispatchEnqueueRejection,
} from "@/lib/dispatch/dispatch-job";
import { formatDispatchHostName } from "@/lib/dispatch/host-label";
import { findLatestPlanCommentBody } from "@/lib/github/planning-phase";
import { labelNamesWithLocal } from "@/lib/github/project-status-dispatch";
import {
  SCHEDULED_RUN_KIND_NAMES,
  resolveNightlyRunLabelRejection,
  type ScheduledRunKind,
  type ScheduledRunSettings,
} from "@/lib/nightly-run";
import { buildImplementationPrompt } from "@/lib/prompts/build-implementation-prompt";
import {
  ARTIFACT_REQUIRED_LABEL,
  artifactRequiredDefaultForLabels,
  START_IMPLEMENTATION_DEFAULT_OPTIONS,
  startImplementationLabelsToAdd,
  startImplementationLabelsToRemove,
  startImplementationOptionsFromLabels,
  START_IMPLEMENTATION_OPTIONS,
  type StartImplementationOptionKey,
} from "@/lib/github/start-implementation";
import { cn } from "@/lib/utils";
import type { Issue, IssueComment, SubIssueRelations } from "@/types/issue";

import { clientErrorMessage } from "@/lib/client-error-message";
/**
 * 実行先（#1263）。**起動する2つと、貼り付けるための2つがある。**
 *
 * 「このPC」（`issuedeck://`）を廃止したので、手元で作業する場合の出口はコピーになる。
 * 起動と同じ場所に並べるのは、**利用者にとってはどれも「このIssueの実装をどこで始めるか」の
 * 選択で、オプション（21〜24）の選び方も共通**のため。
 */
export type StartTarget =
  | { kind: "host"; host: string }
  | { kind: "copy-prompt" }
  | { kind: "copy-command" }
  /** 次の5時間枠（#2995）。いまは起動せず、`host`で起動する予定に積む。起動はClaudeのプラン枠の終わり際 */
  | { kind: "next-window"; host: string };

/** 同じ実行先を指しているか（選択中の判定に使う） */
function isSameTarget(a: StartTarget, b: StartTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "host" && b.kind === "host") return a.host === b.host;
  if (a.kind === "next-window" && b.kind === "next-window") return a.host === b.host;
  return true;
}

/**
 * 「次の5時間枠」タイルの説明（#2995）。**具体的な時刻は出さない**——枠のリセット時刻を知るには
 * Anthropic APIへ問い合わせる必要があり、その問い合わせ自体が5時間枠を開始してしまう
 * （`next-window-run-db.ts`）。ダイアログを開くたびに枠を起こさないよう、設定だけで書ける文言にする。
 */
function describeNextWindowTarget(
  settings: ScheduledRunSettings | null,
  hostName: string | null,
): string {
  const nextWindow = settings?.nextWindow ?? null;
  const lead = nextWindow ? `${nextWindow.leadMinutes}分` : "設定した時間";
  const where = hostName ? formatDispatchHostName(hostName) : "DeskMini";
  const tail =
    nextWindow && !nextWindow.enabled
      ? "次枠実行はOFFなので、「予約実行」画面でONにするまで起動しません"
      : "枠をまたいで走るので、次の5時間枠のカウントがそこから始まります";
  return `いまの5時間枠の残りが${lead}を切ってから${where}で起動します（いまは起動しません）。${tail}`;
}

/** 予約実行では選べないオプション（承認・確認を待つ人がいない）。判定の正は`NIGHTLY_RUN_BLOCKING_LABELS` */
const NIGHTLY_UNAVAILABLE_OPTION_KEYS: readonly StartImplementationOptionKey[] = [
  "artifactRequired",
];

/**
 * 実行先1件ぶんの表示材料（#1623）。**タイルには短い名前しか出さない。**
 * 4つ横並びにすると1枚あたり80px弱（iPhone 15でダイアログが361pxのとき約78px）しかなく、
 * 「実装プロンプトをコピー」のような正式名称は入らない。正式名称は`aria-label`と`title`に持たせ、
 * 説明と選べない理由はグリッドの下に出す。
 */
type StartTargetEntry = {
  key: string;
  target: StartTarget;
  icon: LucideIcon;
  /** 正式名称（読み上げ・グリッド下の見出し） */
  name: string;
  /** タイルに出す短い名前 */
  shortName: string;
  description: string;
  /** 選べない理由。`null`なら選べる */
  rejection: string | null;
};

/**
 * エージェントの選択肢（#2505）。**並びは既定（Claude Code）が先。**
 *
 * アイコンは実行先タイルと重ならないものを選ぶ。`Terminal`は「起動コマンドをコピー」が
 * 使っているため、Codexには`SquareTerminal`を当てている。
 */
export const AGENT_ENTRIES: readonly { agent: DispatchAgent; icon: LucideIcon }[] = [
  { agent: "claude", icon: Asterisk },
  { agent: "codex", icon: SquareTerminal },
];

/**
 * 「Issueの内容から選ぶ」を表す値（#2723）。**`ClaudeModel`ではない。**
 *
 * これを選んだ状態のまま積むことはなく、判定が終わった時点で具体的なモデル名へ解決する
 * （`effectiveModel`）。APIへ送る値の集合は#2717のときから変えていない。
 * 設定（`AppSetting.claudeLocalModel`）の「おまかせ」と同じ文字列（`MODEL_PICK_SETTING`）。
 */
export const AUTO_PICK = MODEL_PICK_SETTING;

/**
 * 選んでいるモデル。**`null`は無い**（#3106）。以前は「設定に従う」を`null`で表していたが、
 * どのモデルで立つのか画面から分からないため選択肢ごと削除した。開いた時点の選択は
 * 設定（設定 ＞ 実行）の値で、選ぶものは常に4つのどれか。
 */
type ModelChoice = ClaudeLocalModelSetting | typeof LAUNCH_ONLY_CLAUDE_MODEL;

/** Codexで選んでいるモデル（#3192）。Claude Codeの`ModelChoice`と同じく`null`は無い */
type CodexModelChoice = CodexLocalModel | typeof AUTO_PICK;

/** チップ1枚ぶん。エージェントごとの選択肢（`MODEL_ENTRIES`・`CODEX_MODEL_ENTRIES`）の共通の形 */
export type ModelEntry<M extends string = ClaudeLocalModel | CodexLocalModel> = {
  model: M;
  label: string;
  fit: string;
};

/**
 * 「自分で決める」モデルの選択肢（#2717・#2723・#2776・#3106）。重い順。
 *
 * 「おまかせ」（`AUTO_PICK`）はここに入れない——**全幅のチップとしてグリッドの上に置く**ので、
 * 並びの都合が違う。ここに並ぶ3つは**3列**で、スマホでは1枚110px前後になり2行目は折り返す。
 *
 * **チップには短い名前と向いている作業を出す**（#2723で金額を外した）。
 *
 * **`auto`（CLIの既定。`--model`を付けない起動）は選択肢に含めない**（#2776）。
 * 「どのモデルで動くか分からないまま起動できる方式」自体が不要というIssueの要求により、
 * `CLAUDE_LOCAL_MODEL_OPTIONS`（`src/lib/app-settings.ts`）からも同時に外した。
 * 「設定に従う」（#2717）も#3106で削除した——設定の値は、この欄の最初の選択になった。
 *
 * **`haiku`はここに入れない**（#6315）。復旧・引き継ぎのメニューもこの一覧を使うため、
 * 「実装を開始」だけに`HAIKU_MODEL_ENTRY`を後ろへ足す。
 */
export const MODEL_ENTRIES: readonly ModelEntry[] = (["fable", "opus", "sonnet"] as const).map(
  (model) => ({
    model,
    label: describeClaudeModel(model),
    fit: CLAUDE_MODEL_FIT_LABELS[model],
  }),
);

/** Haikuの選択肢（#6315）。文言・文書・設定の修正向けで、「おまかせ」の候補には入れない */
export const HAIKU_MODEL_ENTRY: ModelEntry<typeof LAUNCH_ONLY_CLAUDE_MODEL> = {
  model: LAUNCH_ONLY_CLAUDE_MODEL,
  label: describeClaudeModel(LAUNCH_ONLY_CLAUDE_MODEL),
  fit: CLAUDE_MODEL_FIT_LABELS[LAUNCH_ONLY_CLAUDE_MODEL],
};

/**
 * DeepSeekの選択肢（#6289。`docs/deepseek.md`）。**公開リポジトリのIssueでだけ出す。** 「実装を開始」では
 * エージェント欄の「DeepSeek」を選ぶとモデル欄に並ぶ（#6353。内部の起動はClaude Code＋このモデル）。
 * 「おまかせ」は無い。起動APIと払い出しでも公開かどうかを確かめ直すので、ここは出し分けだけ
 */
export const DEEPSEEK_MODEL_ENTRIES: readonly ModelEntry<DeepSeekLocalModel>[] = DEEPSEEK_LOCAL_MODEL_VALUES.map((model) => ({
  model,
  label: describeLaunchClaudeModel(model),
  fit: DEEPSEEK_LOCAL_MODEL_FIT_LABELS[model],
}));

/**
 * Codexの選択肢（#3192）。**Claude Codeと同じ形・同じ並び順（重い順）で、選ぶ3つだけ。**
 * `auto`（`-m`を付けない起動）と`pick`は入れない——理由は`CODEX_LOCAL_MODEL_VALUES`。
 */
export const CODEX_MODEL_ENTRIES: readonly ModelEntry[] = CODEX_LOCAL_MODEL_VALUES.map((model) => ({
  model,
  label: describeCodexModel(model),
  fit: CODEX_MODEL_FIT_LABELS[model],
}));

type StartImplementationDialogProps = {
  issue: Issue;
  onIssueUpdated: (issue: Issue) => void;
  onCommentCreated: (comment: IssueComment) => void;
  /**
   * 「次の5時間枠」へ積めたときに親へ知らせる（#2866）。
   *
   * 積んでもラベル・ジョブ・セッションは付かないため、この合図が無いと画面の目印
   * （一覧のチップ・詳細の注釈）は`useNightlyRun`の次の取り直しまで出ない。押したのに
   * 何も変わらないように見えるので、積んだ端末だけは即時に取り直す。省略可。
   */
  onNightlyRunQueued?: () => void;
  /** トリガーボタンを自前で描画したい場合に指定する（Issue詳細画面での利用を想定） */
  renderTrigger?: (isSubmitting: boolean) => ReactNode;
  /** 呼び出し側で開閉状態を制御したい場合に指定する（Issue作成画面での利用を想定） */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 開いたときに選択済みにする実行先ホスト名（分割ボタンの▼から選んだ場合。#5569）。省略時は既定 */
  presetHost?: string | null;
  /** ホスト・次枠・コピーの実行先を選ぶ欄を表示する（既定true）。 */
  includeDispatchTargets?: boolean;
  /**
   * 親が既に取得しているディスパッチ状態（#1262）。渡すとこのダイアログは自前で取得しない。
   * **同じ画面に取得口を増やさないため**、Issue詳細では親で1回だけ取得して配る。
   */
  dispatch?: DispatchStateHandle;
  /** 「実装プロンプトをコピー」に載せるコメント。省略時はコメントなしとして組み立てる */
  comments?: readonly IssueComment[];
  /**
   * 親子Issue（#1267）。**子Issueを渡された側で親の背景が丸ごと落ちる**のを防ぐため、
   * 分かっていれば文面へ載せる。省略時は「取得していません」と出す
   */
  subIssueRelations?: SubIssueRelations;
  /**
   * 「ローカル起動コマンドをコピー」で渡すコマンド（`buildLocalSessionCommand`の結果）。
   * `null`・省略ならその選択肢を出さない（ローカル起動プロトコルに適合していないリポジトリ・#1073）。
   */
  localSessionCommand?: string | null;
  /**
   * アプリ設定「サブPC（Claude）：計画・実装」の現在値（#2776・#3106）。**開いたときに
   * 最初から選ばれるモデル**で、「おまかせ」（`MODEL_PICK_SETTING`）なら開いた直後に判定を走らせる。
   * `issue-deck-shell.tsx`がトップレベルで保持している値をそのまま渡す（設定の保存にあわせて
   * 更新される）——ダイアログ自身は取りに行かない。子が各自取得するとポーリング・取得口が
   * 画面あたり何本も増えるのを避ける、という既存の判断（`dispatch`propと同じ理由）に揃えた。
   */
  claudeLocalModel: ClaudeLocalModelSetting;
  /**
   * アプリ設定「Codex：サブPCでの計画・実装」の現在値（#3192）。`claudeLocalModel`のCodex版で、
   * Codex CLIを選んだときの最初のモデルになる。**「おまかせ」なら、Codexを選んだ時点で判定を走らせる。**
   * 選べる3つ以外（`auto`・旧世代）は、初期選択がTerraになる（`resolveCodexInitialModel`）。
   */
  codexModel: CodexModelSetting;
  defaultDispatchAgent?: DefaultDispatchAgent;
  dispatchFailoverEnabled?: boolean;
  dispatchFailoverThresholdPercent?: number;
};

/**
 * 種別ごとの使用量から、指定した種別のものを選ぶ（#5720）。取得の仕組みは種別ごとに別なので、
 * 種別を足したら取得と`case`を足す（`default`へ黙って落とさない）
 */
function pickAgentUsage<T>(agent: DispatchAgent, usage: Record<DispatchAgent, T>): T {
  switch (agent) {
    case "claude":
    case "gemini":
    case "codex":
      return usage[agent];
    default:
      return assertNeverAgent(agent);
  }
}

/** ホストへの起動依頼、次枠の予約、手元で使うプロンプト・コマンドのコピーを選ぶ。 */
export function StartImplementationDialog({
  issue,
  onIssueUpdated,
  onNightlyRunQueued,
  renderTrigger,
  open: openProp,
  onOpenChange: onOpenChangeProp,
  presetHost = null,
  includeDispatchTargets = true,
  dispatch: injectedDispatch,
  comments = [],
  localSessionCommand = null,
  subIssueRelations,
  claudeLocalModel,
  codexModel: codexModelSetting,
  defaultDispatchAgent = "claude",
  dispatchFailoverEnabled = true,
  dispatchFailoverThresholdPercent = 90,
}: StartImplementationDialogProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = openProp ?? internalOpen;
  const [options, setOptions] = useState(START_IMPLEMENTATION_DEFAULT_OPTIONS);
  /**
   * 選んだ実行先。`undefined`は**まだ選んでいない**（既定に従う）。
   *
   * 既定を実体で持たないのは、**開いた時点ではホストの一覧がまだ届いていない**ことがあるため。
   * 「未選択」を別の値にしておけば、届いた時点で既定がサブPCへ寄る（#1262）。
   */
  const [target, setTarget] = useState<StartTarget | undefined>(undefined);
  /**
   * このダイアログから起動した実行先（#1318）。**押してから閉じ切るまでの間だけ入る。**
   *
   * 押した結果で選択欄が書き変わらないようにするために持つ。サブPCへ積んだ直後は、
   * 自分が積んだジョブのせいでそのホストが`already_queued`で塞がり、既定の実行先が
   * GitHub Actionsへ移る。閉じるまでの一瞬でも「サブPCの選択肢が消えてGitHub Actionsが
   * 既定として光った開始画面」が見えてしまい、どちらで起動したのか分からなくなる。
   */
  const [startedTarget, setStartedTarget] = useState<StartTarget | null>(null);
  /**
   * 起こすエージェントCLI（#2505）。**既定はClaude Codeで、選び直しはこのダイアログを
   * 開いている間だけ持つ**（実行先と同じく、次に開いたときは既定へ戻す）。
   *
   * 選択欄を出すのは実行先がサブPCで、そのホストがCodexに対応していると申告しているときだけ。
   * それ以外の実行先を選んだ状態のままでも値は残るが、**積むときに既定へ落とす**
   * （`effectiveAgent`）ので、GitHub Actionsの起動へ漏れることはない。
   */
  const [agent, setAgent] = useState<DispatchAgent>(defaultDispatchAgent);
  /**
   * エージェント欄で「DeepSeek」を選んでいるか（#6353）。**画面だけの選択肢で、`DispatchAgent`は増やさない**
   * ——積むときはClaude Code（`claude`）＋DeepSeekのモデルになる（`docs/deepseek.md`）。
   */
  const [isDeepSeekSelected, setIsDeepSeekSelected] = useState(false);
  const [deepSeekModel, setDeepSeekModel] = useState<DeepSeekLocalModel>(DEEPSEEK_LOCAL_MODEL_VALUES[0]);
  /**
   * このIssueだけに使うモデル（#2717）。**最初は設定（設定 ＞ 実行）の値**（#3106）。
   *
   * エージェントと同じく、このダイアログを開いている間だけ持つ（次に開いたときは設定の値へ戻す）。
   * **1回きりの選択で、Issueにも設定にも残さない**——ラベルにすると14リポジトリへの配布が要り、
   * 設定に残すと次のIssueまで高いモデルのままになる。
   */
  const [model, setModel] = useState<ModelChoice>(claudeLocalModel);
  /** Geminiで使うモデル（#6826）。`auto`はCLIの既定で、開くたびにここへ戻す */
  const [geminiModel, setGeminiModel] = useState<"auto" | GeminiModel>("auto");
  /**
   * Codexで使うモデル（#3192）。**Claude Codeの`model`とは別に持つ**——エージェントを切り替えても
   * それぞれの選択が残り、積むときは今のエージェントの方だけを見る（`effectiveModel`）。
   */
  const [codexModel, setCodexModel] = useState<CodexModelChoice>(() =>
    resolveCodexInitialModel(codexModelSetting),
  );
  // 開くたびの初期化effectから最新の設定値を読むためのref（設定の保存で値が変わっても、
  // 開いている間の選択を巻き戻さないよう、effectの依存配列には含めない）
  const claudeLocalModelRef = useRef(claudeLocalModel);
  const codexModelSettingRef = useRef(codexModelSetting);
  /** 初期値が「おまかせ」のときの自動判定を、この開いている間にもう走らせたか（#3106。#3192でエージェント別） */
  const autoPickedRef = useRef<Record<DispatchAgent, boolean>>({ claude: false, codex: false, gemini: false });
  /**
   * 「おまかせ」の判定（#2723）。**押したとき、または初期値が「おまかせ」でモデル欄が出たときに
   * 走り、結果は開いている間だけ持つ。** 走っている間は「開始する」を押させない——決まる前に
   * 押すと、選んだつもりのないモデルで立ってしまう。
   */
  const claudeModelPick = useModelPick("claude");
  /** Codexの「おまかせ」の判定（#3192）。Claude Codeとは候補が違うので別のインスタンス */
  const codexModelPick = useModelPick("codex");
  const { reset: resetClaudeModelPick } = claudeModelPick;
  const { reset: resetCodexModelPick } = codexModelPick;
  /** コピーした直後だけ文言を変え、押したことが分かるようにする */
  const [copied, setCopied] = useState(false);
  const { setProgressStatus } = useProgressStatusMutation();
  const { updateIssue, isSubmitting: isUpdatingIssue, error: labelMutationError } = useIssueMutations();
  // 既定側の使用量でだけ、Codex対応ホストの初期選択を切り替える。
  // ダイアログを閉じている間や、ローカル実行を選べない経路では探りリクエストを送らない。
  const claudeUsage = useClaudeUsage(open && includeDispatchTargets === true);
  const codexUsage = useCodexUsage(open && includeDispatchTargets === true);
  // 開いている間だけ取得する。閉じているダイアログのためにポーリングを増やさない。
  // 親から渡されている場合はそちらを使い、自前の取得は止める（#1262）
  const ownDispatch = useDispatchState(
    injectedDispatch === undefined && includeDispatchTargets === true && open,
  );
  const dispatch = injectedDispatch ?? ownDispatch;
  /** 次枠実行の設定（#2995）。タイルの説明にON/OFFを出すためだけに、開いている間取る */
  const nightlySettings = useNightlyRunSettings(open && includeDispatchTargets === true);
  const [nightlyError, setNightlyError] = useState<string | null>(null);
  const [isQueuingNightly, setIsQueuingNightly] = useState(false);
  /**
   * そのリポジトリに**定義されている**ラベル名（#1956）。アーティファクトの既定を当ててよいかの
   * 判定にだけ使う。開いている間だけ取りに行く（閉じているダイアログのために取得を増やさない）。
   */
  const { labels: repositoryLabels, isLoading: isRepoMetaLoading, isLoaded: isRepoMetaLoaded } = useIssueRepoMeta(open ? issue.repositoryFullName : null);
  const repositoryLabelNames = repositoryLabels.map((label) => label.name);
  /**
   * 「計画を立案」と「デザインを提示」の既定は、ラベル一覧が届いてからでないと確定しない（#5448）。
   * 届くまでに片方だけONに見えて後からもう片方が追いかけてONになるのを避け、両方を「判定中…」で
   * 出して、届いた時点で同時に確定させる。取得の完了前は開始も押させない。
   */
  const isOptionDefaultsPending = open && (isRepoMetaLoading || isRepoMetaLoaded === false);
  const hasArtifactLabelDefinition = repositoryLabelNames.includes(ARTIFACT_REQUIRED_LABEL);
  const isSubmitting =
    isUpdatingIssue || dispatch.isSubmitting || isQueuingNightly;
  const error = labelMutationError ?? dispatch.error ?? nightlyError;
  // 開いている間にissue（ポーリングによる更新等）が差し替わっても選択中のオプションを
  // 巻き戻さないよう、下のuseEffectの依存配列には含めずrefで最新値だけ参照する。
  const issueLabelsRef = useRef(issue.labels);
  // リポジトリのラベル一覧も同じ理由でrefから読む（届くたびに選択状態を巻き戻さないため・#1956）
  const repositoryLabelNamesRef = useRef(repositoryLabelNames);
  useEffect(() => {
    issueLabelsRef.current = issue.labels;
    repositoryLabelNamesRef.current = repositoryLabelNames;
    claudeLocalModelRef.current = claudeLocalModel;
    codexModelSettingRef.current = codexModelSetting;
  });
  /**
   * 「デザインを提示」を**ユーザー自身が触ったか**（#2884計画レビューG1の指摘2）。
   *
   * 下の既定再適用effectはリポジトリのラベル一覧が遅れて届いた時点でもう一度走るため、
   * 触っていなければOFF→ONへ寄せてよいが、**ユーザーが自分でOFFにした後だと巻き戻ってしまう**。
   * チェックを外すと実ラベルも外れる仕様（#2884）になった今、この巻き戻りは
   * 「外したのに削除が効かない」という実害になるため、一度でも触ったら以後は再適用しない。
   */
  const artifactRequiredTouchedRef = useRef(false);
  /** 開く瞬間の`presetHost`だけを読む（開いている間の変化で選択をやり直さない） */
  const presetHostRef = useRef(presetHost);
  useEffect(() => {
    presetHostRef.current = presetHost;
  }, [presetHost]);
  /** 使用者がエージェントを選び直したら、非同期の使用量取得で既定を上書きしない。 */
  const agentTouchedRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    // ダイアログを開くたびに、issueの最新ラベルを元に選択状態を同期する。openプロパティが
    // 呼び出し側から直接trueにされるケース（Issue作成直後の自動オープン）ではhandleOpenChange
    // を経由しないため、この効果で同期する。open自体の変化にのみ紐づく一度きりの処理であり、
    // ループや連鎖的な再レンダリングは発生しない。
    setOptions(startImplementationOptionsFromLabels(issueLabelsRef.current, repositoryLabelNamesRef.current));
    // 「触った」フラグも開くたびにリセットする（前回開いたときの操作を持ち越さない）
    artifactRequiredTouchedRef.current = false;
    // 実行先は前回の選択を持ち越さない。未選択に戻し、既定（サブPC）から選び直させる
    setTarget(presetHostRef.current ? { kind: "host", host: presetHostRef.current } : undefined);
    setStartedTarget(null);
    agentTouchedRef.current = false;
    setAgent(defaultDispatchAgent);
    setIsDeepSeekSelected(false);
    setDeepSeekModel(DEEPSEEK_LOCAL_MODEL_VALUES[0]);
    setModel(claudeLocalModelRef.current);
    setCodexModel(resolveCodexInitialModel(codexModelSettingRef.current));
    setGeminiModel("auto");
    autoPickedRef.current = { claude: false, codex: false, gemini: false };
    // 前に開いたときの判定結果は持ち越さない。Issueの内容もラベルも変わっているかもしれない
    resetClaudeModelPick();
    resetCodexModelPick();
    setCopied(false);
    setNightlyError(null);
  }, [open, resetClaudeModelPick, resetCodexModelPick, defaultDispatchAgent]);

  /**
   * リポジトリのラベル一覧は非同期で届くため、開いた直後の同期では間に合わないことがある（#1956）。
   * 届いた時点でアーティファクトの既定をもう一度当てる。
   *
   * **ユーザーがまだ一度も触っていないときだけ当てる**（#2884計画レビューG1の指摘2）。
   * 「初期値がOFFなので、この間にユーザーができるのはONにする操作だけ」という以前の前提は、
   * 実ラベルが既に付いている（初期値がON）Issueでは成り立たない。そこでユーザーがOFFへ
   * 押し戻した場合、この再適用がそれをまたONへ巻き戻し、チェックを外しても実ラベルの削除に
   * 到達できなくなる。上の同期のように`setOptions`ごと置き換えないのは変わらず、
   * 他のチップの選択まで巻き戻さないため。
   */
  useEffect(() => {
    if (!open) return;
    if (artifactRequiredTouchedRef.current) return;
    const shouldTurnOn = artifactRequiredDefaultForLabels({
      issueLabelNames: issueLabelsRef.current.map((label) => label.name),
      repositoryLabelNames: repositoryLabelNamesRef.current,
    });
    if (!shouldTurnOn) return;
    setOptions((prev) => (prev.artifactRequired ? prev : { ...prev, artifactRequired: true }));
  }, [open, hasArtifactLabelDefinition]);

  const job = findDispatchJobForIssue(dispatch.jobs, issue.repositoryFullName, issue.number);
  const hasActiveJob = job !== null && isActiveDispatchJobStatus(job.status);
  // 起動済み（セッション生存中）のIssueは積ませない（#1311）
  const blockingSession = findBlockingSession({
    sessions: dispatch.sessions,
    hosts: dispatch.hosts,
    repositoryFullName: issue.repositoryFullName,
    issueNumber: issue.number,
  });
  const showTargets = includeDispatchTargets === true;
  /** ホスト一覧の取得中は、押そうとした実行先が入れ替わらないよう待つ。 */
  const isTargetPending = showTargets && !dispatch.isLoaded;
  /**
   * 未完了ジョブを理由に選択肢を塞ぐか（#1318）。**このダイアログから積んだ直後は塞がない。**
   *
   * 自分が押した結果で自分の選択肢が消えても、利用者には何の情報にもならない。閉じ切るまでの
   * 間だけの話で、開き直せば通常どおり「実行中または待機中のジョブが既にあります」として塞がる。
   */
  const blocksByActiveJob = hasActiveJob && startedTarget === null;
  /**
   * 既定の実行先（#1262）。**ホストが既定で、不在時は実装プロンプトをコピーする。**
   * 選べないホスト（応答していない・そのリポジトリを実行できない・未完了ジョブがある・
   * 既にセッションが動いている）は飛ばす。
   */
  const defaultTargetHost = showTargets
    ? resolveDefaultDispatchHost({
        hosts: dispatch.hosts,
        repositoryFullName: issue.repositoryFullName,
        hasActiveJob: blocksByActiveJob,
        blockingSession,
      })
    : null;
  const defaultTarget: StartTarget = defaultTargetHost
    ? { kind: "host", host: defaultTargetHost }
    : { kind: "copy-prompt" };
  // 押した実行先を最優先にする。ホストの一覧が遅れて届いても、積んだジョブで既定が動いても、
  // 押した後の表示が別の実行先へ移らない（#1318）
  const effectiveTarget = startedTarget ?? target ?? defaultTarget;
  const isCopyTarget = effectiveTarget.kind === "copy-prompt" || effectiveTarget.kind === "copy-command";
  const isNextWindowTarget = effectiveTarget.kind === "next-window";
  /** 積むだけの実行先（#2995）。塞ぐラベル・選べないオプション・押せる条件を共有する */
  const isScheduledTarget = isNextWindowTarget;
  const scheduledKind: ScheduledRunKind = "NEXT_WINDOW";
  const scheduledKindName = SCHEDULED_RUN_KIND_NAMES[scheduledKind];

  /**
   * 次枠実行（#2995）の起動先。**いま応答しているか・未完了ジョブがあるかは見ない**——積むのは
   * いまで起動は後なので、いまの状態で塞ぐ意味が無い。そのリポジトリをcloneしているホストの先頭
   */
  const nightlyHost =
    dispatch.hosts.find((host) => host.repositories.includes(issue.repositoryFullName))?.name ?? null;
  /**
   * 次枠実行へ積めない理由。**Issueの実ラベルで判定する**（G1の指摘1）。
   * `25.artifact-required`は承認・確認を待つ人がいないと進まないので、付いているうちは積ませない。
   *
   * ただし**チェックを外して外れる予定のラベルは、外れた後の状態で判定する**
   * （#2884計画レビューG1の指摘1）。`applyOptionLabels`はこのボタンを押した時点で実ラベルを
   * 実際に外すが、それより前の判定がここで生の`issue.labels`を見ていると、チェックを外しても
   * ボタンが`disabled`のままになり`applyOptionLabels`へ到達できず、外す手段が無くなってしまう。
   */
  const nightlyProjectedLabelNames = new Set(startImplementationLabelsToRemove(options));
  const nightlyRejection =
    nightlyHost === null
      ? "このリポジトリを実行できるDeskMiniが登録されていません"
      : resolveNightlyRunLabelRejection(
          issue.labels.filter((label) => !nightlyProjectedLabelNames.has(label.name)),
          scheduledKind,
        );
  /** 同じ理由で、ダイアログでONにしたままでも積めない（積む前にラベルとして付くため） */
  const nightlyOptionRejection =
    isScheduledTarget && NIGHTLY_UNAVAILABLE_OPTION_KEYS.some((key) => options[key])
      ? `「デザインを提示」をONにしたままでは${scheduledKindName}に積めません（承認・確認を待つ人がいない）`
      : null;

  const targetHostName =
    effectiveTarget.kind === "host" || effectiveTarget.kind === "next-window"
      ? effectiveTarget.host
      : null;
  const selectedHost =
    targetHostName !== null
      ? (dispatch.hosts.find((host) => host.name === targetHostName) ?? null)
      : null;
  // DeepSeekは公開リポジトリだけ（#6289）。一時停止などの判定では、起こすCLIであるClaude Codeとして扱う
  const canUseDeepSeek = !issue.repositoryPrivate;
  const usesDeepSeek = isDeepSeekSelected && canUseDeepSeek;
  const chosenAgent: DispatchAgent = usesDeepSeek ? "claude" : agent;
  const selectedRejection: DispatchEnqueueRejection | null =
    effectiveTarget.kind === "host"
      ? resolveDispatchTargetRejection({
          host: selectedHost,
          repositoryFullName: issue.repositoryFullName,
          hasActiveJob: blocksByActiveJob,
          blockingSession,
          // 選択欄を出していないホストでは既定へ落とす（`effectiveAgent`と同じ扱い。#2994）
          agentPauseReason:
            dispatch.agentPause[
              isDispatchAgentSelectable(selectedHost) ? chosenAgent : DEFAULT_DISPATCH_AGENT
            ],
        })
      : null;
  // GitHub Actionsを選んでいて、そもそも起動しないリポジトリの場合（#976）。
  // **トリガーではなくここで止める**（#1262）
  /**
   * エージェントを選ばせるか（#2505）。**サブPCを選んでいて、そのホストが対応を申告して
   * いるときだけ。** 申告していないホスト（`codex`が未導入・pollerが古い）で選ばせると、
   * 積んでから`agent_not_capable`で断られるか、古いpollerでは`agent`ごと無視されて
   * Claude Codeが黙って立つ。
   */
  const showAgents =
    (effectiveTarget.kind === "host" || isScheduledTarget) && isDispatchAgentSelectable(selectedHost);

  /**
   * 既定側の使用量がしきい値に達したときの初期選択。取得が古い・失敗した・未取得なら設定値を保つ。
   * Codexを選べない実行先では変更しないため、GitHub Actionsや非対応ホストへは影響しない。
   */
  const defaultUsage = pickAgentUsage<typeof claudeUsage.data | typeof codexUsage.data>(defaultDispatchAgent, {
    claude: claudeUsage.data,
    codex: codexUsage.data,
    gemini: null,
  });
  useEffect(() => {
    if (!open || !showAgents || agentTouchedRef.current) return;
    const atThreshold =
      dispatchFailoverEnabled &&
      defaultUsage !== null &&
      !defaultUsage.stale &&
      isDispatchUsageAtOrAboveThreshold(defaultUsage.windows, dispatchFailoverThresholdPercent);
    setAgent(atThreshold ? alternativeAgentId(defaultDispatchAgent) : defaultDispatchAgent);
  }, [
    open,
    showAgents,
    defaultUsage,
    defaultDispatchAgent,
    dispatchFailoverEnabled,
    dispatchFailoverThresholdPercent,
  ]);
  /**
   * 実際に積むエージェント。**選択欄を出していない実行先では既定へ落とす。**
   * サブPCでCodexを選んだ後にGitHub Actionsへ切り替えても、選択が残ったまま付いていかない。
   */
  const effectiveAgent: DispatchAgent = showAgents && hostSupportsAgent(selectedHost, chosenAgent) ? chosenAgent : DEFAULT_DISPATCH_AGENT;
  /**
   * モデルを選ばせるか（#2717・#3192）。**サブPCを選んでいるとき。** どのエージェントでも出し、
   * 欄の中身（候補・「おまかせ」の判定）だけがエージェントで変わる。Geminiは「おまかせ」が
   * 無く、下の`modelSlots`を使わず`GEMINI_MODEL_ENTRIES`を出す（#6826）。
   *
   * GitHub Actionsは設定を全体で読む別経路（`reusable-issue-dispatch.yml`）で、ジョブに
   * 積んだ値は届かない。「コピー」の2つは起動そのものを人が行うため、選ばせても反映しようがない。
   */
  const showModels = effectiveTarget.kind === "host" || isScheduledTarget;
  const isGemini = effectiveAgent === "gemini";
  // Codexを選べないホストでも、DeepSeekを選べるならエージェント欄を出す（#6353）
  const showAgentRow = showAgents || (showModels && canUseDeepSeek);
  const agentEntries = showAgents
    ? [...AGENT_ENTRIES, { agent: "gemini" as const, icon: SquareTerminal }].filter(({ agent }) =>
        hostSupportsAgent(selectedHost, agent),
      )
    : AGENT_ENTRIES.filter((entry) => entry.agent === DEFAULT_DISPATCH_AGENT);
  const isCompactAgentRow = canUseDeepSeek && agentEntries.length === 2;
  // 種別ごとのモデル選択（#5720）。**種別を足したら1件足す**（`Record`なので漏れは型エラーになる）
  const modelSlots: Record<
    Exclude<DispatchAgent, "gemini">,
    {
      pick: typeof claudeModelPick;
      choice: ModelChoice | CodexModelChoice;
      /** 設定の既定が「おまかせ」で、まだ別のモデルへ選び直していない */
      isInitialAutoPick: boolean;
      entries: readonly ModelEntry<ClaudeLocalModel | typeof LAUNCH_ONLY_CLAUDE_MODEL | CodexLocalModel>[];
      parse: (value: unknown) => LaunchClaudeModel | CodexLocalModel | null;
      setChoice: (next: ModelChoice | CodexModelChoice) => void;
    }
  > = {
    claude: {
      pick: claudeModelPick,
      choice: model,
      isInitialAutoPick: claudeLocalModel === AUTO_PICK && model === AUTO_PICK,
      entries: [...MODEL_ENTRIES, HAIKU_MODEL_ENTRY],
      // 「おまかせ」はhaikuも選ぶ（#6360）。DeepSeekは「おまかせ」の候補外
      parse: (value) => {
        const parsed = parseLaunchClaudeModel(value);
        return parsed && !isDeepSeekLocalModel(parsed) ? parsed : null;
      },
      setChoice: (next) => setModel(next as ModelChoice),
    },
    codex: {
      pick: codexModelPick,
      choice: codexModel,
      isInitialAutoPick: codexModelSetting === AUTO_PICK && codexModel === AUTO_PICK,
      entries: CODEX_MODEL_ENTRIES,
      parse: parseCodexLocalModel,
      setChoice: (next) => setCodexModel(next as CodexModelChoice),
    },
  };
  const modelSlot = modelSlots[effectiveAgent === "gemini" ? "claude" : effectiveAgent];
  const runModelPick = modelSlot.pick.pick;
  const isInitialAutoPick = modelSlot.isInitialAutoPick;
  /**
   * 実際に積むモデル。**選択欄を出していないときは指定なし（`null`）へ落とす。**
   * サブPCでFableを選んだ後にCodexやGitHub Actionsへ切り替えても、選択が付いていかない。
   *
   * 「おまかせ」（#2723）は**判定結果の具体的なモデル名へ解決する。** 決まっていなければ
   * 指定なしで、その状態では開始そのものを押させない（`isPickPending`）。
   */
  //
  // **今のエージェントの選択・判定だけを見る**（#3192）。判定結果は`parse*`で今のエージェントの
  // 候補に照らし直す——別のエージェントの結果が紛れ込んでも、積む値にはならない。
  const modelPick = modelSlot.pick;
  const modelChoice: ModelChoice | CodexModelChoice = modelSlot.choice;
  const modelEntries = modelSlot.entries;
  const pickedModel: LaunchClaudeModel | CodexLocalModel | null = modelSlot.parse(modelPick.result?.model);
  const effectiveModel: LaunchClaudeModel | CodexLocalModel | GeminiModel | null = !showModels
    ? null
    : isGemini
      ? geminiModel === "auto"
        ? null
        : geminiModel
      : usesDeepSeek
      ? deepSeekModel
      : modelChoice === AUTO_PICK
        ? pickedModel
        : modelChoice;
  /** 「おまかせ」を選んだのに、まだ何で立つか決まっていない状態 */
  const isPickPending =
    showModels && !isGemini && !usesDeepSeek && modelChoice === AUTO_PICK && pickedModel === null;
  /**
   * 起動ジョブへ一緒に残す判定の記録（#4853）。判定が出ていれば、別のチップへ切り替えた後も
   * その判定（経路・判定が出したモデル・Jevの確率）を残し、出ていなければ人が選んだ（`manual`）とする
   */
  const modelPickRecord = buildModelPickRecord({
    result: modelPick.result,
    pickedModel,
    isAutoPick: !usesDeepSeek && modelChoice === AUTO_PICK,
    effectiveModel,
  });
  /**
   * 実行先のタイル（#1623）。**選べない理由の判定と文言は従来どおりAPI側と同じものを使う。**
   * 出す場所がタイルの中からグリッドの下へ移っただけで、内容は変えていない。
   */
  const targetEntries: StartTargetEntry[] = showTargets
    ? [
        ...dispatch.hosts.map((host): StartTargetEntry => {
          const rejection = resolveDispatchTargetRejection({
            host,
            repositoryFullName: issue.repositoryFullName,
            hasActiveJob: blocksByActiveJob,
            blockingSession,
            agentPauseReason:
              dispatch.agentPause[isDispatchAgentSelectable(host) ? chosenAgent : DEFAULT_DISPATCH_AGENT],
          });
          const name = formatDispatchHostName(host.name);
          return {
            key: `host:${host.name}`,
            target: { kind: "host", host: host.name },
            icon: Server,
            name,
            shortName: name,
            description: `ジョブを積みます。${name}が取りに来た時点で起動します`,
            rejection: rejection
              ? describeDispatchEnqueueRejection(rejection, {
                  hostName: host.name,
                  repositoryFullName: issue.repositoryFullName,
                  session: blockingSession,
                  agentPauseReason:
                    dispatch.agentPause[
                      isDispatchAgentSelectable(host) ? chosenAgent : DEFAULT_DISPATCH_AGENT
                    ],
                })
              : null,
          };
        }),
        // 次の5時間枠（#2995）。サブPCの隣に置く（起動する場所は同じで、窓の決まり方だけが違う）
        {
          key: "next-window",
          target: { kind: "next-window", host: nightlyHost ?? "" },
          icon: Hourglass,
          name: "次の5時間枠",
          shortName: "次枠",
          description: describeNextWindowTarget(nightlySettings, nightlyHost),
          rejection: nightlyRejection,
        },
        // 手元で作業する場合の出口。「このPC」（issuedeck://）の置き換え（#1263）
        {
          key: "copy-prompt",
          target: { kind: "copy-prompt" },
          icon: ClipboardCopy,
          name: "実装プロンプトをコピー",
          shortName: "プロンプト",
          description: "開いているClaude Codeセッションへ貼ります。11.localの付与と進捗の報告も行います",
          rejection: null,
        },
        ...(localSessionCommand
          ? [
              {
                key: "copy-command",
                target: { kind: "copy-command" } as StartTarget,
                icon: Terminal,
                name: "起動コマンドをコピー",
                shortName: "コマンド",
                description:
                  "ターミナルへ貼ると、worktreeの作成から新しいセッションの起動までを行います",
                rejection: null,
              },
            ]
          : []),
      ]
    : [];
  const selectedEntry = targetEntries.find((entry) => isSameTarget(entry.target, effectiveTarget)) ?? null;
  const blockedEntries = targetEntries.filter((entry) => entry.rejection !== null);
  /**
   * オプションのグリッドの下に出す説明。**予約実行で選べないオプションの理由だけ出す**（#2995）。
   *
   * 各オプションの説明は出さない（#3046。スマホでダイアログが縦に伸びて開始ボタンが遠くなるため。
   * 説明は各チップの`title`に残している）。予約実行の理由だけ残すのは、これが無いと
   * 「なぜ押せない（積めない）のか」が画面から読めなくなるため。ONのままなら積めない理由、
   * OFFなら選べない理由を出す。
   */
  const optionHints = isScheduledTarget
    ? START_IMPLEMENTATION_OPTIONS
        .filter((option) => NIGHTLY_UNAVAILABLE_OPTION_KEYS.includes(option.key))
        .map((option) => ({
          key: option.key,
          label: option.label,
          text: options[option.key]
            ? `ONのままでは${scheduledKindName}に積めません（承認・確認を待つ人がいない）。OFFにしてください`
            : `${scheduledKindName}では選べません（承認・確認を待つ人がいない）`,
        }))
    : [];

  function handleOpenChange(nextOpen: boolean) {
    if (onOpenChangeProp) {
      onOpenChangeProp(nextOpen);
    } else {
      setInternalOpen(nextOpen);
    }
  }

  /**
   * 実行先を選び直す。**押した実行先のピン留めも解く**（#1318）。
   * コピーの後はダイアログが開いたまま残るため、続けて別の出口を選べる必要がある。
   */
  function selectTarget(next: StartTarget) {
    setStartedTarget(null);
    setTarget(next);
    // 直前のコピーの結果を、選び直した先の結果として見せない
    setCopied(false);
  }

  function toggleOption(key: StartImplementationOptionKey) {
    if (key === "artifactRequired") artifactRequiredTouchedRef.current = true;
    setOptions((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  /**
   * モデルを選ぶ（#2723）。**「おまかせ」を押したときだけ、その場で判定を走らせる。**
   *
   * 承認済みの計画は**既に取得してあるコメントからだけ**拾う（取りに行かない）。押した人を
   * 待たせないためで、計画が無ければタイトル・本文・ラベルだけで判定する。
   */
  function selectModel(next: ModelChoice | CodexModelChoice) {
    modelSlot.setChoice(next);
    if (next !== AUTO_PICK) return;
    void runModelPick({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      planComment: findLatestPlanCommentBody(comments),
    });
  }

  /**
   * 初期値が「おまかせ」のときの自動判定（#3106）。**きっかけは「開いたとき」ではなく
   * 「モデル欄が出たとき」。** 実行先のホスト一覧は開いた後に届くため、開いた瞬間に決めると、
   * 欄が出た後も判定が走らず「開始する」が押せないままになる。実行先をActionsへ切り替えて
   * サブPCへ戻した場合も同じ条件で扱え、**1回開いたあたり1回だけ**走る（失敗しても
   * 繰り返さない。やり直すときは「おまかせ」を押し直す）。
   */
  useEffect(() => {
    if (!open || !showModels || isGemini || usesDeepSeek || autoPickedRef.current[effectiveAgent]) return;
    // Codexも同じ（#3192）。設定が「おまかせ」で、まだ別のモデルへ選び直していないときだけ
    if (!isInitialAutoPick) return;
    autoPickedRef.current[effectiveAgent] = true;
    void runModelPick({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      planComment: findLatestPlanCommentBody(comments),
    });
  }, [
    open,
    showModels,
    isGemini,
    usesDeepSeek,
    effectiveAgent,
    isInitialAutoPick,
    runModelPick,
    issue.repositoryFullName,
    issue.number,
    comments,
  ]);

  /**
   * 選択されたオプションに対応するラベルを付け、チェックを外したオプションのラベルは
   * 外す（#2884）。**どちらの実行先でも先に行う**（`21.plan-required`等はサブPCの
   * ランチャーも読むため、起動前に付いている必要がある）。変化が無ければ何もせず、
   * そのままのissueを返す。失敗時は`null`。
   */
  async function applyOptionLabels(): Promise<Issue | null> {
    const labelsToAdd = startImplementationLabelsToAdd(options);
    const labelsToRemove = new Set(startImplementationLabelsToRemove(options));

    const currentNames = issue.labels.map((label) => label.name);
    const nextNames = [
      ...new Set([...currentNames.filter((name) => !labelsToRemove.has(name)), ...labelsToAdd]),
    ];
    // 追加も除去も無いなら書き込まない。Issue作成画面から来た場合（#1323）は作成時に
    // 付与済みで毎回ここに当たるため、変化の無いPATCHを投げないようにする
    const currentSet = new Set(currentNames);
    const unchanged =
      nextNames.length === currentNames.length && nextNames.every((name) => currentSet.has(name));
    if (unchanged) return issue;
    const updated = await updateIssue({
      repositoryFullName: issue.repositoryFullName,
      number: issue.number,
      labels: nextNames,
    });
    if (!updated) return null;
    onIssueUpdated(updated);
    return updated;
  }

  /**
   * サブPCへジョブを積む（#1179）。**進捗の報告はここでは行わない。**
   * 起動したランチャーが`11.local`の付与と合わせて報告する（#1096・#1236）。
   */
  async function startOnHost(currentIssue: Issue, hostName: string) {
    const enqueued = await dispatch.enqueue({
      repositoryFullName: issue.repositoryFullName,
      issueNumber: issue.number,
      hostName,
      agent: effectiveAgent,
      model: effectiveModel,
      modelPick: isGemini ? null : modelPickRecord,
    });
    // 拒否された理由は`dispatch.error`に入る。ダイアログは閉じない（選び直せるように）。
    // ピン留めも解き、拒否された時点の状態で選択欄を出し直す（#1318）
    if (!enqueued) {
      setStartedTarget(null);
      return;
    }

    // **積めた時点で閉じる**（#1318）。この後の`11.local`の付与はGitHubへの往復で、
    // 開いたまま待つと、その間ずっと「もう積んである」前提の選択欄が見えることになる。
    handleOpenChange(false);

    // `11.local`は**積めたときだけ**付ける。拒否されたのにラベルだけ残ると、
    // 無人実行（claude-issue-dispatch.yml）までそのIssueに触れなくなる。
    // 付与に失敗しても起動自体は妨げない（起動できないより、ラベルが遅れる方が軽い）。
    const nextNames = labelNamesWithLocal(currentIssue.labels);
    if (nextNames) {
      const updated = await updateIssue({
        repositoryFullName: issue.repositoryFullName,
        number: issue.number,
        labels: nextNames,
      });
      if (updated) onIssueUpdated(updated);
    }
  }

  /**
   * 手元のセッションへ貼るための文面をクリップボードへ渡す（#1263）。
   *
   * **`11.local`の付与と進捗の報告はここで行う。** 貼り付け先のセッションを起動するのは人間で、
   * ランチャーを通らないため、これをやらないと無人実行と二重に走りうるうえ盤面も動かない。
   * 起動コマンドのコピーでは行わない（そちらは`start-local-session.sh`が同じことをする）。
   */
  async function copyForLocalSession(currentIssue: Issue, kind: "copy-prompt" | "copy-command") {
    const text =
      kind === "copy-command"
        ? localSessionCommand
        : buildImplementationPrompt({
            repositoryFullName: issue.repositoryFullName,
            issueNumber: issue.number,
            title: issue.title,
            body: issue.body,
            labels: currentIssue.labels,
            comments,
            relations: subIssueRelations
              ? [
                  ...(subIssueRelations.parent
                    ? [{ ...subIssueRelations.parent, relation: "parent" as const }]
                    : []),
                  ...subIssueRelations.children.map((child) => ({
                    ...child,
                    relation: "sub" as const,
                  })),
                ]
              : undefined,
          });
    if (!text) return;

    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // クリップボードが使えない環境（権限拒否・非セキュアコンテキスト）では、ラベルや進捗を
      // 動かさずに終える。コピーできていないのに着手済みの状態になる方が困る
      return;
    }
    setCopied(true);

    if (kind === "copy-prompt") {
      const nextNames = labelNamesWithLocal(currentIssue.labels);
      if (nextNames) {
        const updated = await updateIssue({
          repositoryFullName: issue.repositoryFullName,
          number: issue.number,
          labels: nextNames,
        });
        if (updated) onIssueUpdated(updated);
      }
      await setProgressStatus({
        repositoryFullName: issue.repositoryFullName,
        number: issue.number,
        status: options.planRequired ? "planning" : "implementation",
      });
    }
  }

  /**
   * 次の5時間枠に積む（#2995）。**いまは起動しない。** オプションのラベルは上の
   * `applyOptionLabels`で先に付けてあり、`11.local`は起動できたときにサーバーが付ける
   * （`nightly-run-launch.ts`）。ここで付けると、起動していないのに無人実行まで止めてしまう。
   */
  async function startOnNightly(hostName: string, kind: "next-window") {
    setIsQueuingNightly(true);
    setNightlyError(null);
    try {
      const res = await fetch("/api/nightly-run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repository: issue.repositoryFullName,
          issue: issue.number,
          host: hostName,
          kind,
          agent: effectiveAgent,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveModel && modelPickRecord && !isGemini ? { modelPick: modelPickRecord } : {}),
          optionLabels: startImplementationLabelsToAdd(options),
        }),
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { message?: string };
        setNightlyError(json.message ?? `予約実行に積めませんでした (${res.status})`);
        setStartedTarget(null);
        return;
      }
      onNightlyRunQueued?.();
      handleOpenChange(false);
    } catch (err) {
      setNightlyError(clientErrorMessage(err));
      setStartedTarget(null);
    } finally {
      setIsQueuingNightly(false);
    }
  }

  async function handleStart() {
    // 押した時点の実行先を固定する（#1318）。以降の再描画（オプションのラベル付与・
    // ジョブの追加・ポーリングでのホストの入れ替わり）で選択が動かないようにする
    setStartedTarget(effectiveTarget);

    const currentIssue = await applyOptionLabels();
    if (!currentIssue) {
      setStartedTarget(null);
      return;
    }

    if (effectiveTarget.kind === "host") {
      await startOnHost(currentIssue, effectiveTarget.host);
      return;
    }
    if (effectiveTarget.kind === "next-window") {
      await startOnNightly(effectiveTarget.host, effectiveTarget.kind);
      return;
    }
    if (effectiveTarget.kind === "copy-prompt" || effectiveTarget.kind === "copy-command") {
      await copyForLocalSession(currentIssue, effectiveTarget.kind);
      return;
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {renderTrigger && <DialogTrigger asChild>{renderTrigger(isSubmitting)}</DialogTrigger>}
      {/* 1画面に収める（#3119）。**ヘッダー・本文・フッターを縦に積み、本文だけがスクロールする。**
          フッター（キャンセル・開始）は本文の外に置いて常に見せる——以前は全体が1つのスクロール領域で、
          スマホでは開始ボタンが画面の外へ出ていた。`overflow-y-auto`と`gap-4`は打ち消して自前で持つ
          （やり方は`manual-step-guide-dialog.tsx`と同じ。段数を数える`grid-rows-*`は使わない。#2402）。
          本文の`-mx-1 px-1`は、端のタイルの選択リング（`ring-1`）がスクロール領域で切れないための余白 */}
      <DialogContent className="flex flex-col gap-0 overflow-hidden">
        <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-1 pb-4 sm:gap-4">
          <DialogHeader>
            <DialogTitle>実装を開始</DialogTitle>
            {/* 見た目には出さない。ダイアログの説明として読み上げには残す（Radixが説明の欠落を警告するため） */}
            <DialogDescription className="sr-only">
              実行する場所と必要なオプションを選んでから開始してください。
            </DialogDescription>
          </DialogHeader>
          {/* 実行先が確定するまでは、選択肢の代わりに骨組みだけを出す（#1666） */}
          {isTargetPending && <StartChoicesSkeleton />}
          {/* 実行先を先に選ばせる（#1623）。実行先によって出るオプションが変わる（撮影は
              GitHub Actionsのときだけ・アーティファクトはそれ以外）ため、選ぶ順序としても素直になる */}
          {showTargets && !isTargetPending && (
            <div className="flex flex-col gap-2">
              <p className="text-sm font-medium">実行先</p>
              <div role="radiogroup" aria-label="実行先" className="grid auto-cols-fr grid-flow-col gap-1.5">
                {targetEntries.map((entry) => (
                  <StartTargetTile
                    key={entry.key}
                    entry={entry}
                    selected={isSameTarget(entry.target, effectiveTarget)}
                    onSelect={() => selectTarget(entry.target)}
                  />
                ))}
              </div>
              {/* 選択中の説明。選べない実行先の理由は下でまとめて出すので、ここでは重ねない */}
              {selectedEntry && selectedEntry.rejection === null && (
                <p className="text-xs text-muted-foreground">{selectedEntry.description}</p>
              )}
              {blockedEntries.map((entry) => (
                <p key={entry.key} className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{entry.name}</span>: {entry.rejection}
                </p>
              ))}
              {nightlyOptionRejection && (
                <p className="text-xs text-destructive">{nightlyOptionRejection}</p>
              )}
            </div>
          )}
          {/* エージェント（#2505）。**実行先とオプションの間に置く。** どのCLIで立てるかは
              実行先（DeskMini）の性質で、オプション（Issueにラベルとして残る選択）とは別の軸。
              対応を申告していないホストでは欄ごと出さない */}
          {!isTargetPending && showAgentRow && (
            <div className="flex flex-col gap-2">
              <p className="text-sm font-medium">エージェント</p>
              <div
                role="radiogroup"
                aria-label="エージェント"
                className={cn("grid gap-2", isCompactAgentRow ? "grid-cols-3" : "grid-cols-2")}
              >
                {agentEntries.map((entry) => (
                  <AgentChip
                    key={entry.agent}
                    icon={entry.icon}
                    label={describeDispatchAgent(entry.agent)}
                    isDefault={entry.agent === DEFAULT_DISPATCH_AGENT}
                    compact={isCompactAgentRow}
                    selected={!usesDeepSeek && effectiveAgent === entry.agent}
                    onSelect={() => {
                      agentTouchedRef.current = true;
                      setIsDeepSeekSelected(false);
                      setAgent(entry.agent);
                    }}
                  />
                ))}
                {canUseDeepSeek && (
                  <AgentChip
                    icon={Diamond}
                    label="DeepSeek"
                    isDefault={false}
                    compact={isCompactAgentRow}
                    selected={usesDeepSeek}
                    onSelect={() => {
                      agentTouchedRef.current = true;
                      setIsDeepSeekSelected(true);
                    }}
                  />
                )}
              </div>
              {/* **選んだ時点で出す**（#2505）。Codexでは入力待ちの通知・質問への回答・
                  Remote Controlが動かない（#2509で停止の通知、#2545で計画の承認パネルは動く
                  ようになった）。起動してから気づくと、届かない通知を待ち続けるか不具合として
                  報告することになる。文面の
                  正は`CODEX_LIMITATIONS`。配色は確認待ちの表示（`CheckUserReasonNotice`）に
                  合わせてamberで揃える。**Claude Codeでは何も出さない**（#3119。通知・承認・
                  Remote Controlが使えるのは既定の動作で、毎回読ませる文ではない） */}
                {effectiveAgent === "gemini" && <p className="text-xs text-muted-foreground">許可済みでない操作は端末で確認が必要で、その待ちは画面に出ません。会話の再開・追加指示・引き継ぎ・使用量表示は未対応です。</p>}
              {effectiveAgent === "codex" && <CodexLimitationsNotice />}
            </div>
          )}
          {/* モデル（#2717）。**エージェントとオプションの間に置く。** どのモデルで立てるかは
              エージェントの下位の選択（Claude Codeで立てるときだけ意味がある）で、
              オプション（Issueにラベルとして残る選択）とは別の軸。
              **最初の選択は設定（設定 ＞ 実行）の値**（#3106）。重いIssueだけ上げる欄なので、
              設定はSonnetのままにしておき、必要なときだけここで上げる使い方を想定している */}
          {!isTargetPending && showModels && (
            <div className="flex flex-col gap-2">
              <p className="text-sm font-medium">モデル</p>
              <div role="radiogroup" aria-label="モデル" className="flex flex-col gap-2">
                {isGemini ? (
                  <>
                    <ModelChip
                      label="既定"
                      fit="Antigravity CLIの設定に従う"
                      selected={geminiModel === "auto"}
                      onSelect={() => setGeminiModel("auto")}
                    />
                    <div className="grid grid-cols-2 gap-2">
                      {GEMINI_MODEL_VALUES.map((value) => (
                        <ModelChip
                          key={value}
                          label={describeGeminiModel(value)}
                          fit="エフォートは標準"
                          selected={geminiModel === value}
                          onSelect={() => setGeminiModel(value)}
                        />
                      ))}
                    </div>
                  </>
                ) : (
                  <>
                    {/* 「おまかせ」は全幅（#2723）。**issue-deckが選ぶ唯一の選択肢**で、他の
                        （自分で決める）とは性質が違う。並びの都合としても外に出す。DeepSeekには無い */}
                    {!usesDeepSeek && (
                      <ModelChip
                        label="おまかせ"
                        fit="Issueの内容から選ぶ"
                        selected={modelChoice === AUTO_PICK}
                        onSelect={() => selectModel(AUTO_PICK)}
                      />
                    )}
                    {/* どの画面幅でも2列（#6353）。Claude Code・Codexの4件は横2×縦2、DeepSeekの2件は1行 */}
                    <div className="grid grid-cols-2 gap-2">
                      {usesDeepSeek
                        ? DEEPSEEK_MODEL_ENTRIES.map((entry) => (
                            <ModelChip
                              key={entry.model}
                              label={entry.label}
                              fit={entry.fit}
                              selected={deepSeekModel === entry.model}
                              onSelect={() => setDeepSeekModel(entry.model)}
                            />
                          ))
                        : modelEntries.map((entry) => (
                            <ModelChip
                              key={entry.model}
                              label={entry.label}
                              fit={entry.fit}
                              selected={modelChoice === entry.model}
                              picked={modelChoice === AUTO_PICK && pickedModel === entry.model}
                              probability={
                                modelChoice === AUTO_PICK && modelPick.result?.source === "jev"
                                  ? modelPick.result.probabilities?.[entry.model]
                                  : undefined
                              }
                              onSelect={() => selectModel(entry.model)}
                            />
                          ))}
                    </div>
                  </>
                )}
              </div>
              {/* 「おまかせ」のときは判定の結果（と理由）を出す。**理由を必ず添える**——
                  当たり外れのある判定なので、納得できなければ別のチップを押せることが前提 */}
              {/* 手動で選んだときの説明は出さない（#3119。チップの2行目と重複する） */}
              {!isGemini && !usesDeepSeek && modelChoice === AUTO_PICK && (
                <ModelPickNotice
                  agent={effectiveAgent}
                  isPicking={modelPick.isPicking}
                  result={modelPick.result}
                  error={modelPick.error}
                />
              )}
            </div>
          )}
          {/* オプションは実行先で出し分ける（#1317）ので、実行先が確定するまで出さない（#1666） */}
          {!isTargetPending && (
            <div className="flex flex-col gap-2">
              <p className="text-sm font-medium">オプション</p>
              <div className="grid grid-cols-2 gap-2">
                {START_IMPLEMENTATION_OPTIONS.map((option) => {
                  // 予約実行では承認・確認を待つ人がいないものを選ばせない（#2995）。
                  // **既に付いているものは外せるよう、チェック済みなら塞がない**
                  const nightlyUnavailable =
                    isScheduledTarget && NIGHTLY_UNAVAILABLE_OPTION_KEYS.includes(option.key);
                  return (
                    <StartOptionChip
                      key={option.key}
                      icon={START_OPTION_ICONS[option.key]}
                      label={option.label}
                      description={
                        nightlyUnavailable
                          ? `${scheduledKindName}では選べません（承認・確認を待つ人がいない）`
                          : option.description
                      }
                      checked={options[option.key]}
                      pending={
                        isOptionDefaultsPending &&
                        (option.key === "planRequired" || option.key === "artifactRequired")
                      }
                      disabled={nightlyUnavailable && !options[option.key]}
                      onToggle={() => toggleOption(option.key)}
                    />
                  );
                })}
              </div>
              {optionHints.length > 0 && (
                <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {optionHints.map((hint) => (
                    <li key={hint.key}>
                      <span className="font-medium text-foreground">{hint.label}</span>: {hint.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <ApiErrorMessage message={error} />
          {/* 実行先の一覧を出しているときは、理由はGitHub Actionsの選択肢の説明として既に見えている。
              一覧を出さない呼び出し（Issue作成直後の自動オープン等）でだけ、ここに出す */}

        </div>
        {/* スマホでも縦に積まず横並びにする（#3119。積むとフッターだけで約110px取られる）。
            幅が足りる`sm`以上は従来どおり右寄せで、ボタンは内容の幅 */}
        <DialogFooter className="flex-row justify-end">
          <DialogClose asChild>
            <Button variant="outline" className="flex-1 sm:flex-none" disabled={isSubmitting}>
              キャンセル
            </Button>
          </DialogClose>
          {/* 実行先が確定するまでは押させない（#1666）。押せてしまうと、選ばせていない既定
              （ホストの一覧が空なのでGitHub Actions）で起動することになる */}
          <Button
            className="flex-1 sm:flex-none"
            onClick={handleStart}
            disabled={
              isSubmitting ||
              isTargetPending ||
              isOptionDefaultsPending ||
              // 「おまかせ」の判定が終わるまで押させない（#2723）。決まる前に押すと、
              // 選んだつもりのないモデルで立つ
              isPickPending ||
              selectedRejection !== null ||
              // 予約実行に積めない理由があるうちは押させない（#2995）
              (isScheduledTarget && (nightlyRejection !== null || nightlyOptionRejection !== null))
            }
          >
            {isCopyTarget
              ? copied
                ? "コピーしました"
                : "コピーする"
              : isNextWindowTarget
                ? "次の5時間枠に積む"
                : "実装を開始する"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 実行先が確定するまでの骨組み（#1666）。**選択肢を1つも出さず、場所だけ確保する。**
 *
 * 見出しと枚数を本番と同じにしているのは、確定した瞬間にダイアログの高さが変わらないようにするため。
 * 枚数（実行先5・オプション4）は最も多い場合に合わせてあり、確定後に減ることはあっても増えない。
 */
function StartChoicesSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-busy="true">
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium">実行先</p>
        <div className="grid auto-cols-fr grid-flow-col gap-1.5">
          {[0, 1, 2, 3, 4].map((index) => (
            <Skeleton key={index} className="min-h-[68px] rounded-lg" />
          ))}
        </div>
        <p className="text-xs text-muted-foreground">実行できる場所を確認しています…</p>
      </div>
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium">オプション</p>
        <div className="grid grid-cols-2 gap-2">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="min-h-[46px] rounded-full" />
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * 実行先の選択肢1件（#1623）。**アイコンを主役にした正方形のタイルで、枚数に関わらず1行に並べる**
 * （#3046。以前は4列固定で、5枚目がスマホで2行目に落ちていた）。
 *
 * 読み上げ・hoverには正式名称と説明（選べない場合は理由）を残す。タイルの中に説明を置かないのは、
 * 幅が60px強しか無く（iPhone 15でダイアログが361pxのとき5枚で1枚約61px）、置いても読めないため。
 * 短い名前が入り切らない場合は省略表示にする。**選べない場合に押せなくする扱いは従来どおり**
 * （#1180）で、理由の判定と文言もAPI側（`enqueueDispatchJob`）と同じものを使っている。
 */
function StartTargetTile({
  entry,
  selected,
  onSelect,
}: {
  entry: StartTargetEntry;
  selected: boolean;
  onSelect: () => void;
}) {
  const Icon = entry.icon;
  const disabled = entry.rejection !== null;

  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={entry.name}
      title={entry.rejection ?? entry.description}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        "flex min-h-[68px] min-w-0 flex-col items-center justify-center gap-1.5 rounded-lg border px-1 py-2 text-center",
        selected
          ? "border-primary bg-accent text-foreground ring-1 ring-primary"
          : "text-muted-foreground hover:bg-accent",
        disabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
      )}
    >
      <Icon className="size-5" />
      <span className="max-w-full truncate text-[10px] leading-tight font-medium">{entry.shortName}</span>
    </button>
  );
}
