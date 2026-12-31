/**
 * 手作業セッションの承認判定（#6678）で使う、シェルの字句解析。
 *
 * **bashの全文法は扱わない。** 読めたと言い切れる形だけを返し、少しでも迷う構文（変数展開・
 * コマンド置換・グロブ・サブシェル・制御構文・代入・バックグラウンド実行など）は理由付きで
 * `null`にする。呼び出し側はそれを「承認が要る」に倒すので、対応を増やさなくても危険にはならない。
 * ただし引用符の外の`*`だけは語に`glob`の印を付けて返し、通してよいコマンドかは呼び出し側が決める（#6716）。
 *
 * 空白は**ASCIIの空白・タブ・改行だけ**を区切りにする（全角空白などでbashは語を区切らない）。
 *
 * コメントと引用符は**bashと同じ順で先頭から**読む。行ごと・正規表現で先に取り除くと、
 * `"echo ok # '\nrm -rf …\n# '"`のように、コメントの中の引用符で次の行を隠せる。
 */

export type ShellWord = {
  value: string;
  /** `$?`を含む。値が実行時に決まるので、表示するだけのコマンド以外では使わせない */
  dynamic: boolean;
  /** `$MANUAL_STEP_VPS_SSH_TARGET`そのもの */
  vpsTarget: boolean;
  /** 引用符の外の`*`を含む。実行時にファイル名へ展開される */
  glob: boolean;
};

export type ShellRedirect = {
  kind: "write" | "read" | "heredoc";
  /** `write`・`read`の相手のパス。`heredoc`では空 */
  path: string;
};

export type ShellCommand = {
  words: ShellWord[];
  redirects: ShellRedirect[];
  /** 直後の演算子。`;`は改行・末尾を含む */
  next: ShellOperator;
};

export type ShellOperator = "&&" | "||" | "|" | ";";

export type ShellParseResult = { commands: ShellCommand[] } | { error: string };

/** コマンドの位置に来たら読むのをやめる語（制御構文・関数・否定） */
const RESERVED_WORDS = new Set([
  "if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done", "case", "esac",
  "select", "function", "time", "coproc", "in", "!", "{", "}", "[[", "]]",
]);

/** 使ってよい変数。それ以外の展開はすべて読めない扱いにする */
const VPS_TARGET_VARIABLE = "MANUAL_STEP_VPS_SSH_TARGET";

class UnsupportedShell extends Error {}

function fail(reason: string): never {
  throw new UnsupportedShell(reason);
}

export function parseShell(source: string, options: { home: string }): ShellParseResult {
  try {
    return { commands: new Parser(source, options.home).parse() };
  } catch (error) {
    if (error instanceof UnsupportedShell) return { error: error.message };
    throw error;
  }
}

class Parser {
  private pos = 0;
  private readonly commands: ShellCommand[] = [];
  private current: ShellCommand = { words: [], redirects: [], next: ";" };
  private pendingHeredocs: { delimiter: string; quoted: boolean; stripTabs: boolean }[] = [];
  /** 直前の演算子が、後ろにコマンドを必要とするか（`&&`・`||`・`|`） */
  private needsCommand = false;

  constructor(
    private readonly source: string,
    private readonly home: string,
  ) {}

  parse(): ShellCommand[] {
    // 改行・タブ以外の制御文字は、画面の見え方と実行される内容を食い違わせられる
    if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(this.source)) fail("制御文字が含まれています");

    while (this.pos < this.source.length) this.step();
    if (this.pendingHeredocs.length > 0) fail("ヒアドキュメントが閉じていません");
    this.endCommand(";");
    if (this.needsCommand) fail("コマンドが途中で終わっています");
    return this.commands;
  }

  private step(): void {
    const { source } = this;
    const char = source[this.pos];
    if (char === " " || char === "\t") {
      this.pos += 1;
      return;
    }
    if (char === "\\" && source[this.pos + 1] === "\n") {
      this.pos += 2;
      return;
    }
    if (char === "#") {
      const end = source.indexOf("\n", this.pos);
      this.pos = end === -1 ? source.length : end;
      return;
    }
    if (char === "\n") {
      this.pos += 1;
      this.endCommand(";");
      this.readHeredocBodies();
      return;
    }
    if (source.startsWith("&&", this.pos) || source.startsWith("||", this.pos)) {
      this.pos += 2;
      this.endCommand(char === "&" ? "&&" : "||");
      return;
    }
    if (source.startsWith("&>", this.pos)) {
      this.pos += source.startsWith("&>>", this.pos) ? 3 : 2;
      this.current.redirects.push({ kind: "write", path: this.readRedirectTarget() });
      return;
    }
    if (char === "|") {
      if (source[this.pos + 1] === "&") fail("`|&`は読み取れません");
      this.pos += 1;
      this.endCommand("|");
      return;
    }
    if (char === ";") {
      if (source[this.pos + 1] === ";") fail("制御構文は読み取れません");
      this.pos += 1;
      if (this.current.words.length === 0) fail("コマンドが途中で終わっています");
      this.endCommand(";");
      return;
    }
    if (char === "&") fail("バックグラウンド実行は読み取れません");
    if (char === "(" || char === ")") fail("サブシェル・関数は読み取れません");

    const redirect = /^(\d*)(<<<|<<-?|<>|<&|<|>>|>&|>\||>)/.exec(source.slice(this.pos, this.pos + 16));
    if (redirect) {
      this.readRedirect(redirect[0], redirect[2]);
      return;
    }
    this.pushWord();
  }

  private pushWord(): void {
    const start = this.pos;
    const word = this.readWord();
    const raw = this.source.slice(start, this.pos);
    if (this.current.words.length === 0) {
      if (RESERVED_WORDS.has(raw)) fail("制御構文は読み取れません");
      if (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(raw)) fail("変数の代入を含みます");
    }
    this.current.words.push(word);
  }

  private endCommand(operator: ShellOperator): void {
    const { words, redirects } = this.current;
    if (words.length === 0) {
      if (redirects.length > 0) fail("リダイレクトだけの行は読み取れません");
      if (operator !== ";") fail("コマンドが途中で終わっています");
      return;
    }
    this.commands.push({ ...this.current, next: operator });
    this.current = { words: [], redirects: [], next: ";" };
    this.needsCommand = operator !== ";";
  }

  private readRedirect(whole: string, operator: string): void {
    this.pos += whole.length;
    if (operator === "<<" || operator === "<<-") {
      this.skipBlanks();
      const start = this.pos;
      const word = this.readWord();
      const raw = this.source.slice(start, this.pos);
      const quoted = /['"\\]/.test(raw);
      if (word.value === "" || word.dynamic || word.vpsTarget || word.glob) fail("ヒアドキュメントの終端が読み取れません");
      this.pendingHeredocs.push({ delimiter: word.value, quoted, stripTabs: operator === "<<-" });
      this.current.redirects.push({ kind: "heredoc", path: "" });
      return;
    }
    if (operator === ">&") {
      // `2>&1`のような番号どうしの付け替えだけ
      const fd = /^[12](?=[ \t\n;|&)]|$)/.exec(this.source.slice(this.pos, this.pos + 2));
      if (!fd) fail("リダイレクトの形が読み取れません");
      this.pos += 1;
      return;
    }
    if (operator === "<") {
      this.current.redirects.push({ kind: "read", path: this.readRedirectTarget() });
      return;
    }
    if (operator === ">" || operator === ">>") {
      this.current.redirects.push({ kind: "write", path: this.readRedirectTarget() });
      return;
    }
    fail("リダイレクトの形が読み取れません");
  }

  private readRedirectTarget(): string {
    this.skipBlanks();
    const word = this.readWord();
    if (word.value === "" || word.dynamic || word.vpsTarget || word.glob) fail("リダイレクトの相手が読み取れません");
    return word.value;
  }

  private readHeredocBodies(): void {
    for (const heredoc of this.pendingHeredocs) {
      let closed = false;
      while (this.pos < this.source.length) {
        const newline = this.source.indexOf("\n", this.pos);
        const end = newline === -1 ? this.source.length : newline;
        const line = this.source.slice(this.pos, end);
        this.pos = newline === -1 ? end : end + 1;
        if ((heredoc.stripTabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) {
          closed = true;
          break;
        }
        if (!heredoc.quoted && /[$`\\]/.test(line)) fail("ヒアドキュメントの中に展開があります");
      }
      if (!closed) fail("ヒアドキュメントが閉じていません");
    }
    this.pendingHeredocs = [];
  }

  private skipBlanks(): void {
    while (this.source[this.pos] === " " || this.source[this.pos] === "\t") this.pos += 1;
  }

  /** 1語を読む。空白・演算子で終わる */
  private readWord(): ShellWord {
    const word: ShellWord = { value: "", dynamic: false, vpsTarget: false, glob: false };
    const start = this.pos;
    while (this.pos < this.source.length) {
      const char = this.source[this.pos];
      if (/[ \t\n;&|<>()]/.test(char)) break;
      if (char === "'") {
        const end = this.source.indexOf("'", this.pos + 1);
        if (end === -1) fail("引用符が閉じていません");
        word.value += this.source.slice(this.pos + 1, end);
        this.pos = end + 1;
      } else if (char === '"') {
        this.pos += 1;
        this.readDoubleQuoted(word);
      } else if (char === "\\") {
        const next = this.source[this.pos + 1];
        if (next === undefined) fail("行末の`\\`が読み取れません");
        if (next !== "\n") word.value += next;
        this.pos += 2;
      } else if (char === "$") {
        // `$'…'`・`$"…"`は`readVariable`が弾く
        this.readVariable(word);
      } else if (char === "`") {
        fail("コマンド置換を含みます");
      } else if (char === "*") {
        word.glob = true;
        word.value += char;
        this.pos += 1;
      } else if (char === "?") {
        fail("ワイルドカードを含みます");
      } else if (char === "[" || char === "]") {
        // `[`コマンドと、その閉じだけ
        const alone = this.pos === start && /^[[\]](?=[ \t\n;&|]|$)/.test(this.source.slice(this.pos, this.pos + 2));
        if (!alone) fail("ワイルドカードを含みます");
        word.value += char;
        this.pos += 1;
      } else if (char === "{" || char === "}") {
        fail("波括弧の展開を含みます");
      } else if (char === "~" && this.pos === start) {
        if (!/^~(?=[/ \t\n;&|<>)]|$)/.test(this.source.slice(this.pos, this.pos + 2))) {
          fail("`~`の展開が読み取れません");
        }
        word.value += this.home;
        this.pos += 1;
      } else {
        word.value += char;
        this.pos += 1;
      }
    }
    if (word.vpsTarget && word.value !== "") fail("接続先の変数に文字が連結されています");
    return word;
  }

  private readDoubleQuoted(word: ShellWord): void {
    while (this.pos < this.source.length) {
      const char = this.source[this.pos];
      if (char === '"') {
        this.pos += 1;
        return;
      }
      if (char === "`") fail("コマンド置換を含みます");
      if (char === "$" && /[A-Za-z_0-9({[?!@*#$'"-]/.test(this.source[this.pos + 1] ?? "")) {
        // `"…$"`の`$`は文字のまま
        if (this.source[this.pos + 1] === '"' || this.source[this.pos + 1] === "'") {
          word.value += char;
          this.pos += 1;
          continue;
        }
        this.readVariable(word);
        continue;
      }
      if (char === "\\") {
        const next = this.source[this.pos + 1];
        if (next === undefined) fail("引用符が閉じていません");
        if (next === "\n") {
          this.pos += 2;
          continue;
        }
        word.value += /[$`"\\]/.test(next) ? next : `\\${next}`;
        this.pos += 2;
        continue;
      }
      word.value += char;
      this.pos += 1;
    }
    fail("引用符が閉じていません");
  }

  private readVariable(word: ShellWord): void {
    const rest = this.source.slice(this.pos);
    if (rest.startsWith("$?")) {
      word.dynamic = true;
      word.value += "$?";
      this.pos += 2;
      return;
    }
    const match = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/.exec(rest);
    const name = match?.[1] ?? match?.[2];
    if (!match || !name) fail("変数の展開・コマンド置換を含みます");
    if (name === "HOME") {
      word.value += this.home;
    } else if (name === VPS_TARGET_VARIABLE && word.value === "" && !word.vpsTarget) {
      word.vpsTarget = true;
    } else {
      fail(`変数（$${name}）の展開を含みます`);
    }
    this.pos += match[0].length;
  }
}
