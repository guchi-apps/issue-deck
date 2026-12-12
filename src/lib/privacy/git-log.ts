/**
 * ホストが送ってくる`git log -p`の出力を、点検する行へ分ける（#6213）。**純関数だけ**を置く。
 *
 * ホスト側（`scripts/git-hooks/privacy-pre-push.sh`・`scripts/privacy-scan-git-history.sh`）は
 * 次の形で出力したものをそのまま送る。解析をサーバーへ寄せたのは、bashで行番号を数えると
 * 壊れやすく、ここならテストで押さえられるため。
 *
 * ```
 * git -c core.quotePath=false log -p --unified=0 --no-color --no-ext-diff \
 *   --diff-merges=dense-combined --format='format:%x01%H%n%B%x02' …
 * ```
 *
 * - コミットは`\x01<SHA>\n<メッセージ>\x02`で始まり、続く差分が次の`\x01`まで
 * - 点検するのは**メッセージの各行**と**差分の追加行**（削除行・文脈行は公開内容を増やさない）
 * - マージは`--diff-merges=dense-combined`の結合差分（`diff --cc`・`@@@`）で、
 *   いずれかの親に対して追加された行（列に`+`があり`-`が無い）を拾う。`git log -p`の既定は
 *   マージの差分を出さず、競合解消で入った行が漏れる
 */

export type GitLogLine = {
  commit: string;
  /** `message`（コミットメッセージ）か、ファイルのパス */
  location: string;
  /** メッセージなら何行目か、ファイルなら追加後のファイルでの行番号（1始まり） */
  line: number;
  text: string;
};

export const COMMIT_MESSAGE_LOCATION = "message";

const COMMIT_START = "\x01";
const MESSAGE_END = "\x02";

/** `+++ b/path`の`path`を取り出す。`/dev/null`（削除）はnull */
function parseNewPath(rest: string): string | null {
  let value = rest.trim();
  if (value === "/dev/null") return null;
  // `core.quotePath=false`でも`"`・`\`・制御文字を含むパスは引用される。中身だけを取り出す
  if (value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  return value.startsWith("b/") ? value.slice(2) : value;
}

/** 結合差分も含めたハンク見出しから、追加後のファイルでの開始行を取り出す */
function parseHunkStart(header: string): { start: number; parents: number } | null {
  const match = /^(@{2,}) (.*?) @{2,}/.exec(header);
  if (!match) return null;
  const parents = match[1].length - 1;
  const plus = /\+(\d+)(?:,\d+)?/.exec(match[2]);
  if (!plus) return null;
  return { start: Number(plus[1]), parents };
}

function parseCommitBlock(block: string, out: GitLogLine[]): void {
  const newline = block.indexOf("\n");
  const commit = (newline < 0 ? block : block.slice(0, newline)).trim();
  if (!/^[0-9a-f]{7,64}$/.test(commit)) return;
  const afterSha = newline < 0 ? "" : block.slice(newline + 1);
  const messageEnd = afterSha.indexOf(MESSAGE_END);
  const message = messageEnd < 0 ? afterSha : afterSha.slice(0, messageEnd);
  const diff = messageEnd < 0 ? "" : afterSha.slice(messageEnd + 1);

  message.split("\n").forEach((text, index) => {
    if (text.trim() !== "") out.push({ commit, location: COMMIT_MESSAGE_LOCATION, line: index + 1, text });
  });

  let path: string | null = null;
  let parents = 1;
  let nextLine = 0;
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ") || raw.startsWith("diff --cc ") || raw.startsWith("diff --combined ")) {
      path = null;
      inHunk = false;
      continue;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      path = parseNewPath(raw.slice(4));
      continue;
    }
    if (raw.startsWith("@@")) {
      const hunk = parseHunkStart(raw);
      inHunk = hunk !== null && path !== null;
      if (hunk) {
        nextLine = hunk.start;
        parents = hunk.parents;
      }
      continue;
    }
    if (!inHunk || path === null) continue;
    if (raw.startsWith("\\")) continue; // `\ No newline at end of file`
    const columns = raw.slice(0, parents);
    const text = raw.slice(parents);
    if (columns.includes("-")) continue; // 追加後のファイルに無い行
    if (columns.includes("+")) {
      out.push({ commit, location: path, line: nextLine, text });
    }
    nextLine += 1;
  }
}

export function parseGitLogPatch(raw: string): GitLogLine[] {
  const out: GitLogLine[] = [];
  for (const block of raw.split(COMMIT_START)) {
    if (block.trim() === "") continue;
    parseCommitBlock(block, out);
  }
  return out;
}
