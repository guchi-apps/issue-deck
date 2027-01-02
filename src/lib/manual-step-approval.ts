import path from "node:path";

import { parseShell, type ShellCommand, type ShellWord } from "@/lib/manual-step-shell";
import { NEW_APP_BASE_DOMAIN, NEW_APP_WORKERS_DOMAIN } from "@/lib/new-app/spec";

/**
 * 手作業セッションのツール呼び出しを、「そのまま実行してよい」か「利用者の承認が要る」かに分ける（#6678）。
 *
 * **安全と確かめられたものだけを通し、それ以外はすべて承認へ回す。** 危険な操作を列挙する方式は、
 * 書き方を変えるだけで漏れる。コマンドごとに使ってよいオプションまで列挙し、知らないオプションが
 * 1つでもあれば承認へ回す（`sort -o`・`git diff --output`・`curl -K`のように、読み取りのコマンドでも
 * 書き込めるため）。
 *
 * `manual-step-verification.ts`の`isReadOnlyVerificationCommand`は**流用しない**。あちらはコマンド名しか
 * 見ておらず、`cat .env`・`printenv`・`uniq 入力 出力`などを読み取りとして通す。
 *
 * 呼ぶのは`POST /api/dispatch/sessions/command-approval`（送るのは`scripts/manual-step-approval-hook.py`）。
 */

export type ManualStepToolContext = {
  /** ツールを呼んだ時点の作業ディレクトリ */
  cwd: string;
  home: string;
  /** セッションの作業ディレクトリ（本体チェックアウト）。無ければ`null` */
  sessionDir: string | null;
  /** このセッション専用の一時ディレクトリ。**書いてよいのはここだけ** */
  tmpDir: string | null;
  /** VPSの接続先（`MANUAL_STEP_VPS_SSH_TARGET`）。未設定なら`null` */
  vpsTarget: string | null;
  repositoryFullName: string;
  issueNumber: number;
};

export type ManualStepCommandTarget = "local" | "vps" | "external";

export type ManualStepToolDecision =
  /** そのまま実行してよい（フックは何も返さず、通常の許可判定に任せる） */
  | { kind: "pass" }
  /** 実行も承認の依頼もしない。`reason`はエージェントへ返す */
  | { kind: "deny"; reason: string }
  /** 利用者の承認が要る */
  | { kind: "approval"; command: string; target: ManualStepCommandTarget; impact: string[] };

/** 承認画面へ全文を出せる長さ。超えるものは依頼せず、分けて書き直させる */
export const MANUAL_STEP_COMMAND_MAX_LENGTH = 20_000;

// ── ツール ─────────────────────────────────────────────────────

/** 手元の状態を変えないか、変える中身が別のツール呼び出しとして必ずこの判定を通るもの */
const PASS_TOOLS = new Set([
  "AskUserQuestion",
  "ExitPlanMode",
  "EnterPlanMode",
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  "TaskOutput",
  "BashOutput",
  "TaskStop",
  "KillShell",
  "KillBash",
  "ToolSearch",
  "Skill",
  // サブエージェントが結果を親へ返すだけ
  "SubagentHandback",
]);

/**
 * 読み取り専用で、個人の情報を返さないMCPツール（#6716）。**完全一致で名指ししたものだけ**を通す。
 * `get_`などの前方一致にすると、残高・位置・メール・予定を読むツールや、後から増えたツールまで通る。
 */
const READ_ONLY_MCP_TOOLS = new Set(
  [
    "ping",
    "get_connection_permissions",
    "get_host_status",
    "get_vps_memory",
    "get_service_quotas",
    "get_worker_assignment",
    "list_uptime_monitors",
    "get_dev_status",
    "get_repo_status",
    "list_repo_labels",
    "get_issue_deck_summary",
    "list_issue_deck_items",
    "get_printer_status",
    "list_data_sources",
  ].map((name) => `mcp__claude_ai_AIDE__${name}`),
);

const COMMAND_TOOLS = new Set(["Bash", "Monitor"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

export function classifyManualStepToolCall(
  toolName: string,
  input: Record<string, unknown>,
  context: ManualStepToolContext,
): ManualStepToolDecision {
  if (PASS_TOOLS.has(toolName) || READ_ONLY_MCP_TOOLS.has(toolName)) return { kind: "pass" };
  // 手元のサブエージェントの操作は1つずつこの判定を通る。別の環境で動くものは通らない
  if ((toolName === "Agent" || toolName === "Task") && input.isolation === undefined) {
    return { kind: "pass" };
  }

  if (COMMAND_TOOLS.has(toolName) && typeof input.command === "string") {
    return classifyCommand(input.command, context);
  }

  if (toolName === "Read" && typeof input.file_path === "string") {
    if (isReadablePath(input.file_path, localScope(context))) return { kind: "pass" };
    return approval(`${toolName}: ${input.file_path}`, "local", [
      "ファイルの中身を読みます（秘密値が含まれないと確かめられない場所です）",
    ]);
  }

  // 公開されているページの閲覧と検索は読み取りとして通す（#6838）。手元・社内向けの宛先は承認へ回す
  if (toolName === "WebSearch") return { kind: "pass" };
  if (toolName === "WebFetch") {
    if (typeof input.url === "string" && isPublicPageUrl(input.url)) return { kind: "pass" };
    return approval(render(toolName, input), "external", ["外部へ送信します"]);
  }

  // ファイル名しか出さない
  if (toolName === "Glob" || toolName === "LS") return { kind: "pass" };
  if (toolName === "Grep") {
    // 隠しファイルも対象にするツールなので、中身を出すのは無視ファイルの指定が効くチェックアウトの中だけ
    const target = typeof input.path === "string" ? input.path : context.cwd;
    const glob = typeof input.glob === "string" ? input.glob : null;
    const inCheckout =
      context.sessionDir !== null &&
      resolveAll(target, localScope(context)).every((resolved) => isInside(resolved, context.sessionDir as string)) &&
      isReadablePath(target, localScope(context));
    if (input.output_mode !== "content" || (inCheckout && (glob === null || isSafeGlob(glob)))) {
      return { kind: "pass" };
    }
    return approval(render(toolName, input), "local", ["ファイルの中身を検索して表示します"]);
  }

  if (WRITE_TOOLS.has(toolName)) {
    const target = input.file_path ?? input.notebook_path;
    if (typeof target === "string" && isTemporaryPath(target, localScope(context))) {
      return { kind: "pass" };
    }
    return approval(render(toolName, input), "local", [
      "ファイルを書き換えます",
      ...impactOf(String(target ?? "")),
    ]);
  }

  // 知らないツール（MCP・スケジュール登録など）はすべて承認へ回す
  return approval(render(toolName, input), "external", [
    "IssueDeckが安全と確かめられないツールです。外部のサービスやデータを変更することがあります",
  ]);
}

/** 承認画面に出す全文。文字列はエスケープせずそのまま見せる */
function render(toolName: string, input: Record<string, unknown>): string {
  const lines = Object.entries(input).map(([key, value]) =>
    typeof value === "string" && value.includes("\n")
      ? `${key}:\n${value}`
      : `${key}: ${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`,
  );
  return [toolName, ...lines].join("\n");
}

function approval(
  command: string,
  target: ManualStepCommandTarget,
  impact: string[],
): ManualStepToolDecision {
  if (command.length > MANUAL_STEP_COMMAND_MAX_LENGTH) {
    return {
      kind: "deny",
      reason: `内容が長すぎて、承認画面に全文を出せません（${MANUAL_STEP_COMMAND_MAX_LENGTH}文字まで）。短く分けて実行してください。`,
    };
  }
  return { kind: "approval", command, target, impact: [...new Set(impact)] };
}

// ── コマンド ───────────────────────────────────────────────────

/** 判定の足場。VPSの中のコマンドは、読んでよい場所も使ってよいコマンドも手元と違う */
type Scope = {
  kind: "local" | "vps" | "host";
  home: string;
  /** ありうる作業ディレクトリ。`cd`の成否で変わるので**すべて**で成り立つときだけ通す */
  cwds: string[];
  context: ManualStepToolContext;
};

function localScope(context: ManualStepToolContext): Scope {
  return { kind: "local", home: context.home, cwds: [context.cwd], context };
}

type Verdict = { ok: true } | { ok: false; reason: string };
const OK: Verdict = { ok: true };
const no = (reason: string): Verdict => ({ ok: false, reason });

function classifyCommand(command: string, context: ManualStepToolContext): ManualStepToolDecision {
  const verdict = checkScript(command, localScope(context));
  if (verdict.ok) return { kind: "pass" };
  if (usesVpsAlias(command, context)) {
    return {
      kind: "deny",
      reason:
        '差し戻し: VPSへの接続は、別名（`ssh vps`など）やホスト名の直書きを使わず、`ssh "$MANUAL_STEP_VPS_SSH_TARGET" \'<コマンド>\'`の形に書き直してください。登録済みの接続先のユーザーで実行されるため、対象の所有者と実行ユーザーを確かめてから使ってください。',
    };
  }
  if (usesTemporaryFile(command, context)) {
    return {
      kind: "deny",
      reason:
        "承認が要る操作で一時ファイルを使っています。中身が承認画面に出ないため受け付けません。実行・送信する内容を、ヒアドキュメントなどでコマンドに直接書いてください。",
    };
  }
  const impact = impactOf(command);
  // 影響の表に当たらないことは、安全の根拠にならない（`crontab -r`・`chmod -R`なども当たらない）
  if (impact.length === 0) impact.push("影響を確かめられない操作です");
  return approval(command, commandTarget(command), [...impact, verdict.reason]);
}

/** このホストの`~/.ssh/config`で使っている、VPSの別名 */
const VPS_HOST_ALIASES = ["vps"];

/**
 * 登録済みのVPSを、接続先の変数を使わずに指している`ssh`があるか（#6716）。
 * `-J`・`-p`などのオプション付きや、登録と違うユーザーは別の接続なので、ここでは拾わず承認へ回す。
 */
function usesVpsAlias(command: string, context: ManualStepToolContext): boolean {
  const { vpsTarget } = context;
  if (vpsTarget === null) return false;
  const parsed = parseShell(command, { home: context.home });
  if ("error" in parsed) return false;
  const [targetHost, targetUser] = vpsTarget.split("@").reverse();
  const names = new Set([...VPS_HOST_ALIASES, targetHost]);
  // IPアドレスは先頭の区切りを短い名前にできない
  if (!/^[\d.]+$|:/.test(targetHost)) names.add(targetHost.split(".")[0]);
  return parsed.commands.some(({ words: [program, ...words] }) => {
    if (program.value !== "ssh") return false;
    const index = sshHostIndex(words);
    const host = index === null ? undefined : words[index];
    if (!host || host.vpsTarget || host.dynamic || host.value === vpsTarget) return false;
    const [name, user] = host.value.split("@").reverse();
    return names.has(name) && (user === undefined || user === targetUser);
  });
}

/**
 * 一時ファイルを**入力に**使っているか。出力の置き場にするだけなら、見えない内容は実行されない。
 */
function usesTemporaryFile(command: string, context: ManualStepToolContext): boolean {
  const { tmpDir } = context;
  if (tmpDir === null) return false;
  if (isInside(context.cwd, tmpDir)) return true;
  const parsed = parseShell(command, { home: context.home });
  if ("error" in parsed) return command.includes(tmpDir);
  return parsed.commands.some(
    ({ words, redirects }) =>
      words.some((word) => word.value.includes(tmpDir) || isTemporaryPath(word.value, localScope(context))) ||
      redirects.some((redirect) => redirect.kind === "read" && isTemporaryPath(redirect.path, localScope(context))),
  );
}

function checkScript(source: string, scope: Scope): Verdict {
  const parsed = parseShell(source, { home: scope.home });
  if ("error" in parsed) {
    return no(`IssueDeckが中身を読み切れない書き方です（${parsed.error}）`);
  }
  if (parsed.commands.length === 0) return no("実行する内容が読み取れません");
  // `cd 先 && …`の続きは必ず移動先で動く。`;`・`||`で切れたら、移動に失敗して元の場所に残った
  // 可能性を戻す。パイプの中の`cd`はサブシェルなので、どちらの場所もありうる
  let previous: ShellCommand["next"] = "&&";
  let fallback: string[] = [];
  for (const command of parsed.commands) {
    const before = scope.cwds;
    const verdict = checkCommand(command, scope);
    if (!verdict.ok) return verdict;
    if (command.words[0].value === "cd") {
      const certain = command.next === "&&" && (previous === "&&" || previous === ";");
      if (certain) fallback = [...fallback, ...before];
      else scope.cwds = [...before, ...scope.cwds];
    }
    if (command.next === ";" || command.next === "||") {
      scope.cwds = [...new Set([...scope.cwds, ...fallback])];
      fallback = [];
    }
    previous = command.next;
  }
  return OK;
}

function checkCommand(command: ShellCommand, scope: Scope): Verdict {
  for (const redirect of command.redirects) {
    if (redirect.kind === "write" && redirect.path !== "/dev/null" && !isTemporaryPath(redirect.path, scope)) {
      return no(`ファイル（${redirect.path}）へ書き込みます`);
    }
    if (redirect.kind === "read" && redirect.path !== "/dev/null" && !isReadablePath(redirect.path, scope)) {
      return no(`ファイル（${redirect.path}）の中身を読みます`);
    }
  }

  const [program, ...words] = command.words;
  if (program.dynamic || program.vpsTarget || program.glob) return no("実行するコマンドが読み取れません");
  const name = program.value;
  const args = words.map((word) => word.value);

  if (words.some((word) => word.glob && !allowsGlob(name, word.value))) {
    return no("ワイルドカードを含みます");
  }
  if (name === "ssh") return checkSsh(words, scope);
  if (words.some((word) => word.vpsTarget)) return no("接続先の変数を`ssh`以外で使っています");
  if (words.some((word) => word.dynamic) && name !== "echo") return no("実行時に決まる値を引数に使っています");

  if (name === "cd") return checkCd(args, scope);
  if (args.length === 1 && ["--version", "-v"].includes(args[0]) && VERSION_PROGRAMS.has(name)) return OK;

  const rule = Object.hasOwn(RULES, name) ? RULES[name] : undefined;
  if (!rule) return no(`\`${name}\`は、自動で実行する操作に入っていません`);
  return rule(args, scope);
}

/**
 * `*`を展開してよいのは、名前や大きさしか出さないコマンドだけ（#6716）。中身を読むコマンドは、
 * 展開先に何が含まれるか分からないので通さない。`du`は`--files0-from`でファイルを読めるため、
 * 展開結果が`-`で始まらないよう、`*`より前にディレクトリを書いた語に限る。
 */
function allowsGlob(program: string, word: string): boolean {
  if (program === "ls" || program === "stat") return true;
  // 検索は、ソースコード・文書の拡張子に展開を絞った指定なら通す（#6838）
  if ((program === "rg" || program === "grep") && SOURCE_GLOB.test(word)) return true;
  return program === "du" && /^[^-*][^*]*\/|^\/\*/.test(word);
}

const SOURCE_GLOB = /^[^-*][^*]*\/[\w.-]*\*[\w.-]*\.(ts|tsx|js|mjs|cjs|md|sh|py|css|html|prisma)$/;

const VERSION_PROGRAMS = new Set(["node", "npm", "pnpm", "claude", "codex", "agy"]);

function checkCd(args: string[], scope: Scope): Verdict {
  if (args.length !== 1 || args[0].startsWith("-")) return no("移動先が読み取れません");
  scope.cwds = resolveAll(args[0], scope);
  return OK;
}

// ── オプションの照合 ───────────────────────────────────────────

type OptionSpec = {
  /** 値を取らないオプション */
  flags?: readonly string[];
  /** 次の語（または`=`の後ろ）を値に取るオプションと、値の条件 */
  values?: Readonly<Record<string, RegExp | ((value: string, scope: Scope) => boolean)>>;
  /** `-rn`のように束ねてよい1文字のオプション */
  bundle?: string;
};

const ANY = /^[\s\S]*$/;
const NUMBER = /^[+-]?\d+[a-zA-Z]?$/;
const WORD = /^[\w.,:/@+-]*$/;

/** 列挙したオプションだけで書かれていれば、残りの引数を返す。1つでも外れれば`null` */
function readOperands(args: string[], spec: OptionSpec, scope: Scope): string[] | null {
  const operands: string[] = [];
  let optionsEnded = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (optionsEnded || arg === "-" || !arg.startsWith("-")) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (spec.flags?.includes(arg)) continue;

    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const option = equals === -1 ? arg : arg.slice(0, equals);
    const condition =
      spec.values && Object.hasOwn(spec.values, option) ? spec.values[option] : undefined;
    if (condition) {
      if (equals === -1) i += 1;
      const value = equals === -1 ? args[i] : arg.slice(equals + 1);
      if (value === undefined) return null;
      if (!(typeof condition === "function" ? condition(value, scope) : condition.test(value))) return null;
      continue;
    }
    if (spec.bundle && /^-[A-Za-z0-9]+$/.test(arg) && [...arg.slice(1)].every((c) => spec.bundle?.includes(c))) {
      continue;
    }
    return null;
  }
  return operands;
}

type Rule = (args: string[], scope: Scope) => Verdict;

const BAD_OPTION = no("自動で実行してよいか確かめられない引数があります");

/** 引数がファイルではないコマンド */
function plain(spec: OptionSpec, operandOk: (operand: string) => boolean = () => true): Rule {
  return (args, scope) => {
    const operands = readOperands(args, spec, scope);
    return operands && operands.every(operandOk) ? OK : BAD_OPTION;
  };
}

/** 引数のファイルの中身が画面に出るコマンド。`skip`は先頭から除く引数（検索語など）の数 */
function reader(spec: OptionSpec, options: { skip?: number; max?: number } = {}): Rule {
  return (args, scope) => {
    const operands = readOperands(args, spec, scope);
    if (!operands) return BAD_OPTION;
    const files = operands.slice(options.skip ?? 0);
    if (options.max !== undefined && files.length > options.max) return BAD_OPTION;
    return checkReadable(files, scope);
  };
}

function checkReadable(files: string[], scope: Scope): Verdict {
  const blocked = files.find((file) => file !== "-" && !isReadablePath(file, scope));
  return blocked === undefined
    ? OK
    : no(`\`${blocked}\`は、秘密値が含まれないと確かめられない場所です`);
}

/** jqの式。環境変数（`env`・`$ENV`）とファイルの読み込みを使わせない */
const isSafeJqFilter = (value: string) => !/env|import|include|input_filename|\$__/i.test(value);

const RULES: Record<string, Rule> = {
  true: plain({}),
  false: plain({}),
  pwd: plain({}),
  echo: () => OK,
  printf: (args) => (args[0]?.startsWith("-") ? BAD_OPTION : OK),
  whoami: plain({}, () => false),
  id: plain({ bundle: "ugnG" }, (operand) => WORD.test(operand)),
  // 引数があるとホスト名を変える
  hostname: plain({ bundle: "sf" }, () => false),
  uname: plain({ bundle: "asnrmo" }, () => false),
  uptime: plain({ bundle: "ps" }, () => false),
  // `+書式`以外の引数は時刻の変更になりうる
  date: plain({ flags: ["-u", "-Iseconds", "-R"] }, (operand) => operand.startsWith("+")),
  sleep: plain({}, (operand) => /^\d+[sm]?$/.test(operand)),
  seq: plain({}, (operand) => /^\d+$/.test(operand)),
  basename: plain({}),
  dirname: plain({}),
  which: plain({ bundle: "a" }),
  command: (args) => (args[0] === "-v" && args.length === 2 && WORD.test(args[1]) ? OK : BAD_OPTION),
  type: plain({ bundle: "apt" }),
  df: plain({ bundle: "hTi" }),
  du: plain({ bundle: "shc", values: { "-d": NUMBER, "--max-depth": NUMBER } }),
  free: plain({ bundle: "hmgb" }, () => false),
  test: checkTest,
  "[": (args) => (args.at(-1) === "]" ? checkTest(args.slice(0, -1)) : BAD_OPTION),

  // 名前や属性しか出さないもの
  ls: plain({ bundle: "alhtrR1dFSp", flags: ["--color=never"] }),
  stat: plain({ values: { "-c": ANY, "--format": ANY }, bundle: "L" }),
  realpath: plain({ bundle: "em" }),
  readlink: plain({ bundle: "fem" }),
  find: checkFind,

  cat: reader({ bundle: "nAbsvET" }),
  head: reader({ values: { "-n": NUMBER, "-c": NUMBER, "--lines": NUMBER }, bundle: "0123456789q" }),
  tail: reader({ values: { "-n": NUMBER, "-c": NUMBER, "--lines": NUMBER }, bundle: "0123456789q" }),
  wc: reader({ bundle: "lwcm" }),
  nl: reader({ bundle: "a" }),
  md5sum: reader({}),
  sha256sum: reader({}),
  file: reader({ bundle: "bi" }),
  cmp: reader({ bundle: "s" }),
  // `-r`は、ディレクトリの中の`.env`まで出すので入れない
  diff: reader({ bundle: "uqwbB", flags: ["--brief"] }),
  base64: reader({ bundle: "d", flags: ["--decode"] }),
  sort: reader({ bundle: "nrufVh", values: { "-k": /^[\d.,nrbfV]+$/, "-t": ANY } }),
  // 2つ目の引数は書き込み先になる
  uniq: reader({ bundle: "cdui" }, { max: 1 }),
  cut: reader({ values: { "-d": ANY, "-f": /^[\d,-]+$/, "-c": /^[\d,-]+$/ } }),
  tr: plain({ bundle: "dsc" }),
  sed: checkSed,
  jq: checkJq,
  grep: checkGrep,
  rg: checkRipgrep,

  mkdir: checkMkdir,
  touch: temporaryWriter({}),
  rm: temporaryWriter({ bundle: "f" }),

  git: checkGit,
  gh: checkGh,
  curl: checkCurl,
  pnpm: checkPnpm,

  // 名前解決も宛先へ文字列を送るので、`curl`と同じく自分の公開ホストだけ
  dig: plain({}, (operand) => /^(\+short|A|AAAA|CNAME|MX|NS|TXT)$/.test(operand) || isOwnHost(operand)),
  host: plain({}, (operand) => isOwnHost(operand)),
  tailscale: (args) => (args.length === 1 && args[0] === "status" ? OK : BAD_OPTION),
  // 引数なしの`list`はラベルとPIDだけ
  launchctl: (args) => (args.length === 1 && args[0] === "list" ? OK : BAD_OPTION),
  ping: plain({ values: { "-c": /^\d{1,2}$/, "-W": NUMBER } }, (operand) => isOwnHost(operand)),
  ss: plain({ bundle: "ltnua" }, () => false),
  ps: checkPs,
  docker: (args, scope) =>
    args[0] === "ps" ? plain({ bundle: "aq" }, () => false)(args.slice(1), scope) : BAD_OPTION,
  systemctl: checkSystemctl,
  journalctl: checkJournalctl,
  pm2: (args, scope) =>
    // `jlist`・`show`・`env`・`logs`は環境変数やログの中身を出す
    scope.kind === "vps" && args.length === 1 && ["list", "ls", "status"].includes(args[0])
      ? OK
      : BAD_OPTION,
};

function checkTest(args: string[]): Verdict {
  const allowed = /^(-[defrswxzn]|=|!=|-eq|-ne|-gt|-ge|-lt|-le|!)$/;
  return args.every((arg) => !arg.startsWith("-") || allowed.test(arg)) ? OK : BAD_OPTION;
}

function checkFind(args: string[]): Verdict {
  const withValue = new Set(["-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-mtime", "-mmin", "-newer", "-size", "-user"]);
  const flags = new Set(["-not", "!", "-o", "-a", "-print", "(", ")", "-prune", "-empty"]);
  for (let i = 0; i < args.length; i += 1) {
    if (withValue.has(args[i])) i += 1;
    else if (args[i].startsWith("-") && !flags.has(args[i])) return BAD_OPTION;
  }
  return OK;
}

/** `sed -n '10,20p' ファイル`だけ。`w`・`e`・`-i`は書き込みや実行になる */
function checkSed(args: string[], scope: Scope): Verdict {
  if (args[0] !== "-n" || !/^\d+(,(\d+|\$))?p$/.test(args[1] ?? "")) return BAD_OPTION;
  const files = args.slice(2);
  return files.some((file) => file.startsWith("-")) ? BAD_OPTION : checkReadable(files, scope);
}

function checkJq(args: string[], scope: Scope): Verdict {
  const operands = readOperands(args, { bundle: "rceMsS", flags: ["--raw-output", "--exit-status"] }, scope);
  if (!operands || operands.length === 0 || !isSafeJqFilter(operands[0])) return BAD_OPTION;
  return checkReadable(operands.slice(1), scope);
}

const SEARCH_VALUES = {
  "-e": ANY, "-A": NUMBER, "-B": NUMBER, "-C": NUMBER, "-m": NUMBER,
} as const;

/** 検索語を`-e`で渡したときは、残りの引数がすべてファイルになる */
const patternCount = (args: string[]) => (args.includes("-e") ? 0 : 1);

function checkGrep(args: string[], scope: Scope): Verdict {
  // 再帰（`-r`）は、除外されないまま`.env`の中身まで出す
  return reader({ bundle: "nicvoqEFwlHhsx", values: SEARCH_VALUES }, { skip: patternCount(args) })(args, scope);
}

function checkRipgrep(args: string[], scope: Scope): Verdict {
  // VPSの配置先はgitの管理下ではなく、無視ファイルの指定が効かない
  if (scope.kind !== "local") return BAD_OPTION;
  // 隠しファイル・無視ファイルを対象にするオプションは入れない（既定では`.env`を読まない）
  const spec: OptionSpec = {
    bundle: "nicvoqFwlHNSs",
    flags: ["--files", "--no-heading", "--files-with-matches"],
    values: { ...SEARCH_VALUES, "-t": WORD, "--type": WORD, "-g": isSafeGlob, "--glob": isSafeGlob },
  };
  const skip = args.includes("--files") ? 0 : patternCount(args);
  const verdict = reader(spec, { skip })(args, scope);
  if (!verdict.ok) return verdict;
  // 場所を書かないと作業ディレクトリが対象になる
  return checkReadable(scope.cwds, scope);
}

/**
 * `-g`で名指しすると、隠しファイル・無視ファイルも対象に戻る（`*env*`・`*.local`・`*.json`など）。
 * 除外の指定と、ソースコード・文書の拡張子だけを通す。
 */
const isSafeGlob = (value: string) =>
  value.startsWith("!") || /^[\w./*-]*\*\.(ts|tsx|js|mjs|cjs|md|sh|py|css|html|prisma)$/.test(value);

function temporaryWriter(spec: OptionSpec): Rule {
  return (args, scope) => {
    const operands = readOperands(args, spec, scope);
    if (!operands || operands.length === 0) return BAD_OPTION;
    const outside = operands.find((operand) => !isTemporaryPath(operand, scope));
    return outside === undefined ? OK : no(`一時ディレクトリの外（${outside}）を変更します`);
  };
}

/** フォルダを作るだけ。一時ディレクトリと、秘密値を持ちうる名前を除いた`~/apps`の下（#6760） */
function checkMkdir(args: string[], scope: Scope): Verdict {
  const operands = readOperands(args, { bundle: "p" }, scope);
  if (!operands || operands.length === 0) return BAD_OPTION;
  const apps = path.posix.join(scope.home, "apps");
  const allowed = (operand: string) =>
    isTemporaryPath(operand, scope) ||
    (scope.kind !== "vps" &&
      resolveAll(operand, scope).every(
        (resolved) => isInside(resolved, apps) && !isSensitivePath(path.posix.relative(apps, resolved)),
      ));
  const outside = operands.find((operand) => !allowed(operand));
  return outside === undefined ? OK : no(`決まった場所の外（${outside}）にフォルダを作ります`);
}

function checkPs(args: string[]): Verdict {
  // `e`・`aux`・`args`は、環境変数やコマンドの引数（秘密値を含みうる）を出す
  const columns = /^(pid|ppid|user|comm|etime|stat|lstart|rss|pcpu|pmem)=?(,(pid|ppid|user|comm|etime|stat|lstart|rss|pcpu|pmem)=?)*$/;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "-p" && /^\d+(,\d+)*$/.test(args[i + 1] ?? "")) i += 1;
    else if (args[i] === "-o" && columns.test(args[i + 1] ?? "")) i += 1;
    else if (args[i] !== "-e") return BAD_OPTION;
  }
  return OK;
}

/** `systemctl show`で出してよい項目。`Environment`・`ExecStart`などは秘密値を含みうる */
const UNIT_PROPERTIES =
  /^(Id|ConditionResult|DropInPaths|NRestarts|ActiveState|SubState|LoadState|UnitFileState|Result|MainPID|ExecMainStatus|ExecMainCode|ActiveEnterTimestamp|InactiveEnterTimestamp|ExecMainStartTimestamp|ExecMainExitTimestamp)(,(Id|ConditionResult|DropInPaths|NRestarts|ActiveState|SubState|LoadState|UnitFileState|Result|MainPID|ExecMainStatus|ExecMainCode|ActiveEnterTimestamp|InactiveEnterTimestamp|ExecMainStartTimestamp|ExecMainExitTimestamp))*$/;

function checkSystemctl(args: string[], scope: Scope): Verdict {
  const operands = readOperands(
    args,
    {
      flags: ["--user", "--no-pager", "--all", "--failed", "--quiet", "-q", "-l", "--full", "--value"],
      values: { "-n": NUMBER, "--lines": NUMBER, "-p": UNIT_PROPERTIES, "--property": UNIT_PROPERTIES },
    },
    scope,
  );
  if (!operands) return BAD_OPTION;
  // `show`は項目を絞らないと環境変数まで、`cat`は設定の全文を出す
  if (operands[0] === "show") {
    return args.some((arg) => arg === "-p" || arg === "--property" || arg.startsWith("--property=")) ? OK : BAD_OPTION;
  }
  // `status`はプロセスの一覧を引数つきで出すので、サービスを名指ししたものだけ（#6777）
  if (operands[0] === "status") {
    return operands.length > 1 && operands.slice(1).every(isNamedUnit) ? OK : BAD_OPTION;
  }
  return ["is-active", "is-enabled", "is-failed", "list-timers", "list-units"].includes(operands[0])
    ? OK
    : BAD_OPTION;
}

/** 多数のプロセスをまとめて指さないユニット名。パターン・PID・スライス・利用者全体を除く */
const isNamedUnit = (unit: string) =>
  /^[\w@.:-]+$/.test(unit) && !/^\d+$|^user@|\.(slice|scope)$/.test(unit);

/** 名指ししたサービスのログの表示だけ（#6760）。`--vacuum-*`・`--rotate`などはログを消す */
function checkJournalctl(args: string[], scope: Scope): Verdict {
  const operands = readOperands(
    args,
    {
      flags: ["--user", "--no-pager", "--quiet", "-q", "--reverse", "-r", "-b"],
      values: {
        "-u": WORD, "--unit": WORD, "--user-unit": WORD, "-n": NUMBER, "--lines": NUMBER,
        "--since": ANY, "--until": ANY, "-S": ANY, "-U": ANY, "-p": WORD, "--priority": WORD, "-o": WORD, "--output": WORD,
      },
    },
    scope,
  );
  const named = args.some((arg) => /^(-u|--unit|--user-unit)(=|$)/.test(arg));
  return operands?.length === 0 && named ? OK : BAD_OPTION;
}

/** 本体チェックアウトでの、引数なしのlint・test・buildだけ（#6678） */
function checkPnpm(args: string[], scope: Scope): Verdict {
  const { sessionDir } = scope.context;
  const script = args[0] === "run" ? args.slice(1) : args;
  const inCheckout = sessionDir !== null && scope.cwds.every((cwd) => cwd === sessionDir);
  return scope.kind === "local" && inCheckout && script.length === 1 && ["lint", "test", "build"].includes(script[0])
    ? OK
    : no("`pnpm`は、本体チェックアウトでの引数なしの`lint`・`test`・`build`だけを自動で実行します");
}

// ── git ────────────────────────────────────────────────────────

const GIT_LOG_OPTIONS: OptionSpec = {
  flags: [
    "--oneline", "--stat", "--shortstat", "--name-only", "--name-status", "--no-merges", "--merges", "--all",
    "--graph", "--decorate", "--cached", "--staged", "--quiet", "--exit-code", "--first-parent", "--no-color",
    "--no-patch", "--follow", "--reverse", "--abbrev-commit", "--check",
  ],
  values: {
    "-n": NUMBER, "--max-count": NUMBER, "--format": ANY, "--pretty": ANY, "--since": ANY, "--until": ANY,
    "--author": ANY, "--grep": ANY, "-S": ANY, "-G": ANY, "--diff-filter": WORD, "--date": WORD, "-U": NUMBER,
  },
  bundle: "psw0123456789",
};

const GIT_RULES: Record<string, OptionSpec> = {
  status: { flags: ["--short", "--branch", "--porcelain", "--porcelain=v1", "--porcelain=v2", "--ignored"], bundle: "sb" },
  log: GIT_LOG_OPTIONS,
  show: GIT_LOG_OPTIONS,
  diff: GIT_LOG_OPTIONS,
  "rev-parse": { flags: ["--abbrev-ref", "--short", "--verify", "--show-toplevel", "--is-inside-work-tree", "--git-dir"] },
  "rev-list": { flags: ["--count", "--all"], values: { "-n": NUMBER, "--max-count": NUMBER } },
  "merge-base": { flags: ["--is-ancestor"] },
  "ls-files": { flags: ["--error-unmatch"], bundle: "mo" },
  "ls-tree": { flags: ["--name-only"], bundle: "r" },
  blame: { values: { "-L": /^[\d,+]+$/ } },
  describe: { flags: ["--tags", "--always", "--dirty"] },
  // `-O`は一致したファイルを別のプログラムで開くので入れない
  grep: { bundle: "nilwEFIcvhoqHLP", values: SEARCH_VALUES },
};

function checkGit(args: string[], scope: Scope): Verdict {
  let rest = args;
  // `-c`・`--exec-path`などは、別のプログラムを起動させられる
  let cwds = scope.cwds;
  while (rest[0] === "--no-pager" || rest[0] === "-C") {
    if (rest[0] === "-C") {
      if (!rest[1]) return BAD_OPTION;
      // 重ねた`-C`は、直前の`-C`の先を起点にする
      cwds = resolveAll(rest[1], { ...scope, cwds });
      rest = rest.slice(2);
    } else {
      rest = rest.slice(1);
    }
  }
  const [sub, ...subArgs] = rest;
  // 対象の設定・フックを信頼できるのは、管理しているチェックアウトの中だけ。一時ディレクトリは承認なしに
  // 書けるので、そこに置いた設定（`core.fsmonitor`など）で任意のコマンドが動く
  if (!cwds.every((cwd) => isReadablePath(cwd, scope) && !isTemporaryPath(cwd, scope))) {
    return no("管理しているチェックアウトの外です");
  }

  if (sub === "branch") {
    return subArgs.every((arg) => ["-a", "-r", "-v", "-vv", "--list", "--show-current", "--all"].includes(arg))
      ? OK
      : BAD_OPTION;
  }
  if (sub === "worktree" || sub === "tag") {
    const ok = sub === "worktree" ? ["list"] : ["-l", "--list"];
    return subArgs.length === 1 && ok.includes(subArgs[0]) ? OK : BAD_OPTION;
  }
  if (sub === "fetch") {
    const operands = readOperands(subArgs, { flags: ["--quiet", "-q", "--prune", "--tags"] }, scope);
    // `src:dst`はローカルの参照を書き換えるので通さない
    return operands && (operands[0] ?? "origin") === "origin" &&
      operands.slice(1).every((ref) => /^[\w./-]+$/.test(ref))
      ? OK
      : BAD_OPTION;
  }
  const spec = sub !== undefined && Object.hasOwn(GIT_RULES, sub) ? GIT_RULES[sub] : undefined;
  if (!spec) return no(`\`git ${sub ?? ""}\`は、自動で実行する操作に入っていません`);
  const operands = readOperands(subArgs, spec, scope);
  if (!operands) return BAD_OPTION;
  // チェックアウトの外では、2つのパスの比較（ディレクトリごと）として動く
  if (sub === "diff" && operands.length > 1 && !comparesRefs(subArgs, operands)) return BAD_OPTION;
  const targets = sub === "grep" ? operands.slice(patternCount(subArgs)) : operands;
  // `git diff <外のファイル> <外のファイル>`は、チェックアウトの外でも中身を出す
  return targets.every(
    (target) =>
      !target.startsWith("/") && !target.split("/").includes("..") && !isSensitiveTracked(target),
  )
    ? OK
    : no("チェックアウトの外か、秘密値を含みうるファイルを読みます");
}

/** 参照の名前・コミットだと読める語。手元のパスの比較になる書き方を除くために絞る */
const GIT_REF =
  /^(HEAD|main|develop|origin\/[\w./-]+?|release\/\d[\w.]*|issue-\d+|[0-9a-f]{7,40})([~^]\d*)*(\.\.\.?[\w./~^-]*)?$/;

/**
 * 2語以上の`git diff`が、参照どうしの比較か（#6838）。`--`があればその前が、無ければすべてが参照であること。
 * `git diff -- a b`はチェックアウトの外でディレクトリの比較になるので、参照が1つも無ければ通さない。
 */
function comparesRefs(args: string[], operands: string[]): boolean {
  const end = args.indexOf("--");
  const paths = end === -1 ? 0 : args.length - end - 1;
  const refs = operands.slice(0, operands.length - paths);
  return refs.length > 0 && refs.every((ref) => GIT_REF.test(ref));
}

/** gitが追跡しているソースコード・文書は、名前に`token`などが入っていても秘密値ではない */
function isSensitiveTracked(target: string): boolean {
  const file = target.replace(/:/g, "/");
  const name = path.posix.basename(file);
  if (/\.(ts|tsx|js|mjs|cjs|md|sh|py|css|html|prisma)$/.test(name) && !name.startsWith(".")) {
    return isSensitivePath(path.posix.dirname(file));
  }
  return isSensitivePath(file);
}

// ── gh ─────────────────────────────────────────────────────────

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

const GH_READ_OPTIONS: OptionSpec = {
  flags: ["--comments", "-c", "--log", "--log-failed", "--name-only", "--patch", "--required", "--watch", "--exit-status", "--paginate", "--slurp", "-v", "--verbose", "--no-archived", "--archived"],
  values: {
    "-R": REPOSITORY, "--repo": REPOSITORY, "--json": /^[\w,]+$/,
    "-q": isSafeJqFilter, "--jq": isSafeJqFilter,
    "-s": WORD, "--state": WORD, "-L": NUMBER, "--limit": NUMBER, "-S": ANY, "--search": ANY,
    "-l": ANY, "--label": ANY, "-A": WORD, "--author": WORD, "-a": WORD, "--assignee": WORD,
    "-j": NUMBER, "--job": NUMBER, "-b": WORD, "--branch": WORD, "--workflow": ANY,
    "-H": WORD, "--head": WORD, "-B": WORD, "--base": WORD, "-e": WORD, "--event": WORD,
    "--commit": WORD, "--attempt": NUMBER, "-i": NUMBER, "--interval": NUMBER,
    "--owner": WORD, "--match": WORD, "--updated": /^[<>=.\d:T+-]+$/, "--created": /^[<>=.\d:T+-]+$/,
    "--visibility": WORD,
  },
};

const GH_READ_COMMANDS = new Set([
  "issue view", "issue list", "issue status",
  "pr view", "pr list", "pr checks", "pr diff", "pr status",
  "run view", "run list", "run watch",
  "release view", "release list",
  "repo view", "repo list",
  "workflow view", "workflow list",
  "label list",
  // 名前と更新日時だけが出る（秘密値は返らない）
  "secret list", "variable list",
  "search issues", "search prs", "search code", "search repos",
]);

function checkGh(args: string[], scope: Scope): Verdict {
  // VPS・別ホストのghは、どの権限で動くか分からない
  if (scope.kind !== "local") return BAD_OPTION;
  const [group, action, ...rest] = args;
  if (group === "auth" && action === "status") return rest.length === 0 ? OK : BAD_OPTION;
  if (group === "api") return checkGhApi(args.slice(1), scope);
  if (GH_READ_COMMANDS.has(`${group} ${action}`)) {
    const operands = readOperands(rest, GH_READ_OPTIONS, scope);
    if (!operands) return BAD_OPTION;
    // URLや`ホスト/owner/repo`を引数にすると、`gh`はそのホストへ接続する。`search`の引数は検索語
    return group === "search" || operands.every((operand) => !operand.includes("://") && operand.split("/").length < 3)
      ? OK
      : no("GitHub以外のホストへ接続する可能性があります");
  }
  if (group === "issue" && action !== undefined && Object.hasOwn(GH_OWN_ISSUE_OPTIONS, action)) {
    return checkGhOwnIssue(rest, GH_OWN_ISSUE_OPTIONS[action], scope);
  }
  return no(`\`gh ${[group, action].filter(Boolean).join(" ")}\`は、GitHubの状態を変えることがあります`);
}

/**
 * GETだけ。値を付けると既定がPOSTに変わるので、`-f`は`-X GET`を明記したときだけ通す。
 * `-F`・`--input`はファイルを送れるので入れない。ヘッダは形式の指定（`Accept`）だけ。
 */
function checkGhApi(args: string[], scope: Scope): Verdict {
  const explicitGet = args.some(
    (arg, i) => arg === "--method=GET" || ((arg === "-X" || arg === "--method") && args[i + 1] === "GET"),
  );
  const isAccept = (value: string) => /^accept: [\w.+/-]+$/i.test(value);
  const operands = readOperands(
    args,
    {
      flags: ["--paginate", "--slurp", "-i", "--include"],
      values: {
        "-X": /^GET$/, "--method": /^GET$/, "-q": isSafeJqFilter, "--jq": isSafeJqFilter,
        "-H": isAccept, "--header": isAccept,
        ...(explicitGet && { "-f": /^[\w.]+=[\s\S]*$/ }),
      },
    },
    scope,
  );
  return operands?.length === 1 && /^\/?(repos|orgs|users|user|search|rate_limit)(\/|\?|$)/.test(operands[0])
    ? OK
    : no("GitHub APIの読み取りだと確かめられません");
}

/** Issueへ書くファイル。標準入力か、このセッションの一時ディレクトリだけ */
const isPostableFile = (value: string, scope: Scope) => value === "-" || isTemporaryPath(value, scope);

const GH_OWN_ISSUE_OPTIONS: Record<string, OptionSpec["values"]> = {
  comment: { "-b": ANY, "--body": ANY, "-F": isPostableFile, "--body-file": isPostableFile },
  edit: {
    "-b": ANY, "--body": ANY, "-F": isPostableFile, "--body-file": isPostableFile,
    "--add-label": ANY, "--remove-label": ANY,
  },
  close: { "-r": /^(completed|not planned)$/, "--reason": /^(completed|not planned)$/, "-c": ANY, "--comment": ANY },
};

/** 担当Issueの更新だけ。リポジトリの明記を求める（省略すると作業ディレクトリのものになる） */
function checkGhOwnIssue(args: string[], values: OptionSpec["values"], scope: Scope): Verdict {
  const { repositoryFullName, issueNumber } = scope.context;
  const isOwn = (value: string) => value.toLowerCase() === repositoryFullName.toLowerCase();
  const operands = readOperands(args, { values: { ...values, "-R": isOwn, "--repo": isOwn } }, scope);
  const named = args.some((arg) => arg === "-R" || arg === "--repo" || arg.startsWith("--repo="));
  return operands?.length === 1 && operands[0] === String(issueNumber) && named
    ? OK
    : no("担当Issue以外を変更するか、対象のリポジトリが明記されていません");
}

// ── curl・ssh ──────────────────────────────────────────────────

function checkCurl(args: string[], scope: Scope): Verdict {
  const seconds = /^\d+(\.\d+)?$/;
  const isOutput = (value: string) => value === "/dev/null" || isTemporaryPath(value, scope);
  const isHeader = (value: string) => /^(accept|accept-language|user-agent|cache-control): /i.test(value);
  const operands = readOperands(
    args,
    {
      bundle: "fsSLIi46",
      flags: ["--include", "--fail", "--silent", "--show-error", "--location", "--head", "--compressed", "--fail-with-body"],
      values: {
        "-o": isOutput, "--output": isOutput,
        // `@ファイル`は読み込み、`%output{…}`は書き込みになる
        "-w": (value) => !value.startsWith("@") && !/%\{?(output|header_json)/i.test(value),
        "--write-out": (value) => !value.startsWith("@") && !/%\{?(output|header_json)/i.test(value),
        "-m": seconds, "--max-time": seconds, "--connect-timeout": seconds,
        "--retry": /^\d$/, "--retry-delay": /^\d{1,2}$/,
        "-X": /^(GET|HEAD)$/, "--request": /^(GET|HEAD)$/, "-H": isHeader, "--header": isHeader,
      },
    },
    scope,
  );
  return operands && operands.length > 0 && operands.every(isReadableUrl)
    ? OK
    : no("外部への送信か、読み取りだと確かめられない通信です");
}

/**
 * 承認なしで読んでよいのは、自分の公開URLだけ。GETでも状態が変わる受け口があり、任意の宛先やクエリは
 * 読んだ内容を外へ送る手段になるため、localhost・他のホスト・クエリ付きは承認へ回す。
 * ホストの直後は`/`か末尾に限る（認証情報・ポートの指定も通らない）。
 * `[1-9]`・`{a,b}`はcurlが複数のURLへ展開するので通さない。
 */
const OWN_DOMAINS = [NEW_APP_BASE_DOMAIN, NEW_APP_WORKERS_DOMAIN].map((domain) => domain.replaceAll(".", "\\."));
const READABLE_URL = new RegExp(
  `^https?://([a-z0-9-]+\\.)*(${OWN_DOMAINS.join("|")})(/[^\\s\\[\\]{}\\\\?#]*)?$`,
  "i",
);

const isReadableUrl = (value: string) => READABLE_URL.test(value);

/** 名前だけで手元・社内向けと分かる宛先と、任意のアドレスへ解決できる宛先 */
const PRIVATE_SUFFIX = /\.(local|localhost|internal|lan|home|arpa|test|invalid|ts\.net|sslip\.io|nip\.io)$/;

/**
 * `WebFetch`で承認なしに開いてよいURL（#6838）。**ドットを含む公開のドメイン名だけ**を通し、IPアドレス・
 * 認証情報・ポート指定・社内向けの名前は承認へ回す。自分の公開ドメインはGETで状態が変わる受け口が
 * あるので、`curl`と同じくクエリ無しに限る。
 */
function isPublicPageUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return false;
  // 末尾が英字の区切りだけ（IPv4・IPv6・数値表記を除く）
  if (!/^([a-z0-9-]+\.)+[a-z][a-z0-9-]+$/.test(host) || PRIVATE_SUFFIX.test(host)) return false;
  return isOwnHost(host) ? isReadableUrl(value) : true;
}

const OWN_HOST = new RegExp(`^([a-z0-9-]+\\.)*(${OWN_DOMAINS.join("|")})$`, "i");
const isOwnHost = (value: string) => OWN_HOST.test(value);

/** 接続先を書いた語の位置。経由や鍵の指定など、許していないオプションがあれば`null` */
function sshHostIndex(words: ShellWord[]): number | null {
  let i = 0;
  while (i < words.length && words[i].value.startsWith("-")) {
    const next = words[i + 1]?.value ?? "";
    if (words[i].value !== "-o" || !/^(BatchMode=yes|ConnectTimeout=\d{1,3})$/.test(next)) return null;
    i += 2;
  }
  return i;
}

/**
 * 常時起動しているローカルのホスト（#6760）。ユーザー名や接続の指定を足したものは別の接続として扱う。
 * ホームの場所はOSで変わる。
 */
const LOCAL_HOSTS: Readonly<Record<string, string>> = { subpc: "/home", macmini: "/Users" };

/** 登録済みのVPSと、ローカルのホストへの接続だけ。中身も同じ基準で判定する */
function checkSsh(words: ShellWord[], scope: Scope): Verdict {
  if (scope.kind !== "local") return no("接続先からさらに別のホストへ接続します");
  const i = sshHostIndex(words);
  if (i === null) return no("SSHで別のホストを操作します");
  const host = words[i];
  const { vpsTarget } = scope.context;
  const homeRoot =
    host && !host.dynamic && Object.hasOwn(LOCAL_HOSTS, host.value) ? LOCAL_HOSTS[host.value] : undefined;
  const isVps = Boolean(host && vpsTarget && (host.vpsTarget || host.value === vpsTarget));
  if (!isVps && homeRoot === undefined) return no("SSHで別のホストを操作します");
  const place = isVps ? "VPS" : host.value;
  const remote = words.slice(i + 1);
  if (remote.length === 0 || remote[0].value.startsWith("-") || remote.some((word) => word.dynamic || word.vpsTarget)) {
    return no(`${place}で実行する内容が読み取れません`);
  }
  // 接続先のシェルは、引数を空白でつないだ1本の文字列を読み直す
  const home = isVps
    ? `/home/${vpsTarget?.includes("@") ? vpsTarget.split("@")[0] : "remote"}`
    : `${homeRoot}/${path.posix.basename(scope.home)}`;
  const verdict = checkScript(remote.map((word) => word.value).join(" "), {
    kind: isVps ? "vps" : "host",
    home,
    cwds: [home],
    context: scope.context,
  });
  return verdict.ok ? OK : no(`${place}で実行します。${verdict.reason}`);
}

// ── 場所 ───────────────────────────────────────────────────────

function resolveAll(target: string, scope: Scope): string[] {
  const expanded = target === "~" || target.startsWith("~/") ? scope.home + target.slice(1) : target;
  return scope.cwds.map((cwd) => path.posix.resolve(cwd, expanded));
}

const isInside = (target: string, root: string) => target === root || target.startsWith(`${root}/`);

/** 秘密値を持ちうる名前。1つの階層でも当たれば読まない */
const SENSITIVE_NAME =
  /^\.env|\.env$|secret|credential|token|passw|private|api[-_]?key|\.(pem|key|p12|pfx|keystore|jks|sql|dump|sqlite3?|db)$|^id_[a-z0-9]+$|^\.(ssh|aws|gnupg|npmrc|netrc|pgpass|my\.cnf|git-credentials|docker|config|claude|codex|pm2|kube)$|_history$|cookie/i;
const EXAMPLE_NAME = /^\.env(\.[\w-]+)?\.example$|\.env\.(example|tpl)$/;

export function isSensitivePath(target: string): boolean {
  return target.split("/").some((name) => SENSITIVE_NAME.test(name) && !EXAMPLE_NAME.test(name));
}

const READABLE_FILES = new Set(["/etc/os-release", "/etc/hostname", "/etc/hosts", "/etc/timezone"]);

function isReadablePath(target: string, scope: Scope): boolean {
  return resolveAll(target, scope).every((resolved) => {
    if (READABLE_FILES.has(resolved)) return true;
    const { tmpDir, sessionDir } = scope.context;
    if (scope.kind === "vps") {
      return ["/apps", "/etc/apache2/sites-enabled", "/etc/apache2/sites-available"].some((root) =>
        isInside(resolved, root),
      ) && !isSensitivePath(resolved);
    }
    // 一時ディレクトリ・本体チェックアウトの場所は、このホストの中でだけ意味を持つ
    if (scope.kind === "local" && tmpDir !== null && isInside(resolved, tmpDir)) return true;
    if (scope.kind === "local" && sessionDir !== null && isInside(resolved, sessionDir)) {
      return !isSensitivePath(path.posix.relative(sessionDir, resolved));
    }
    const apps = path.posix.join(scope.home, "apps");
    return isInside(resolved, apps) && !isSensitivePath(path.posix.relative(apps, resolved));
  });
}

function isTemporaryPath(target: string, scope: Scope): boolean {
  const { tmpDir } = scope.context;
  if (scope.kind !== "local" || tmpDir === null) return false;
  return resolveAll(target, scope).every((resolved) => isInside(resolved, tmpDir));
}

// ── 承認画面の説明 ─────────────────────────────────────────────

const IMPACTS: readonly [RegExp, string][] = [
  [/\bsudo\b/, "管理者権限で実行します"],
  [/\.env\b|\benv\b|printenv/, "環境変数・`.env`に触れます（秘密値が出ることがあります）"],
  [/secret|credential|token|passw|\bop (read|item|run|inject)\b/i, "秘密値に触れます"],
  [/\b(mysql|mysqldump|psql|sqlite3|prisma|redis-cli|mongosh?)\b|\b(DROP|DELETE FROM|UPDATE|INSERT INTO|ALTER|TRUNCATE)\b/, "データベースを操作します"],
  [/\bpm2\s+(restart|reload|stop|delete|start|kill)|\bsystemctl\b[^\n]*\b(restart|stop|start|reload|enable|disable)|\b(reboot|shutdown)\b|\bdocker\b|\blaunchctl\b/, "サーバー・常駐プログラムを止めるか、起動し直します"],
  [/\brm\b|\bunlink\b|\bdelete\b|--delete|\bprune\b|\bgit\s+(clean|reset)\b/i, "削除・取り消しを含みます（元に戻せないことがあります）"],
  [/\bgit\s+(push|commit|merge|rebase)\b|\bgh\s+pr\b/, "リポジトリへ変更を反映します"],
  [/\b(apt|apt-get|brew|npm|pnpm|yarn|pip3?)\s+(install|add|i|update|upgrade|remove)\b/, "パッケージを追加・更新します"],
  [/\/etc\//, "システムの設定に触れます"],
];

function impactOf(command: string): string[] {
  return IMPACTS.filter(([pattern]) => pattern.test(command)).map(([, label]) => label);
}

function commandTarget(command: string): ManualStepCommandTarget {
  if (/\b(ssh|scp|rsync|sftp)\b/.test(command)) return "vps";
  return /\b(gh|curl|wget)\b|\bgit\s+push\b/.test(command) ? "external" : "local";
}
