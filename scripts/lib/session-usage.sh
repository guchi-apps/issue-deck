#!/usr/bin/env bash
# ローカルセッションのトークン使用量を集計する処理（#2350）。
#
# 入口は `scripts/session-usage.sh` と、そこを呼ぶ `scripts/inspect-session.sh` の1行表示。
# このファイル自体は実行せず、source して使う。
#
# ## なぜ要るか
#
# **消費の9割が計測されていない**（`guchi-apps/question#34` の調査）。無人実行は #903 が
# Job Summaryへ出し、サブスクの消費率は ops-dashboard が出すが、**ローカルセッションだけ
# 「どのIssueがいくら使ったか」がどこにも出ない**。直近21日でOpus 5のAPI換算 約$6,556、
# 全体の約93%がここに集中している。効果を測れないまま削減策を入れても、安くなったのか
# 単に手を抜くようになったのかを区別できない。
#
# ## 作法
#
# **これは計器であって役ではない**（[docs/multi-agent/gates.md](../../docs/multi-agent/gates.md)）。
# LLMを使わず決定的に集計し、判断はしない。「使いすぎ」「やめろ」は言わず、事実（応答数・
# トークン・API換算）だけを出す。常駐せず、人が叩いたときに1回読んで終わる。
#
# **読むのは`message.usage`と時刻・作業ディレクトリだけで、やり取りの中身は読まない。**
# 例外は計画レビュー・コードレビュー・横断質問セッションのIssue番号で、これは転記の最初のユーザー発言に
# しか出てこない（`Issue #<番号>`の1箇所だけを正規表現で拾う）。**出力に本文は載せない。**
#
# **`fleet-status.sh`の相棒だが、こちらは外部の状態（転記ファイル）を読む。**
# あちらのlibが純粋関数だけを持つのに対し、ここは`session_usage_aggregate`がファイルを開く。
# 代わりに**入力は「転記のパスの一覧」（stdin）だけ**にしてあり、fixtureのディレクトリを
# 食わせればそのまま検証できる（`src/lib/session-usage.test.ts`）。
#
# **Claude Codeの内部仕様に依存している。** 転記の置き場所・JSONLの形・`message.usage`の
# フィールド名はいずれも公開仕様ではない。したがって**壊れたら黙って諦める**側へ倒し、
# 読めない行・パースできないファイルは黙って捨てる（`scripts/lib/session-transcript.sh`と
# 同じ扱い）。
#
# ## 集計の注意点（#2350の本題）
#
# **`message.usage`は同じ`message.id`を持つ全content行に重複して書かれる。**
# `message.id`で重複除去しないと、応答数もトークンも水増しされる（`question#34`の調査は
# 最初これを踏んで金額を約2.5倍に見積もった）。重複した行数は`totals.duplicateRows`へ
# 出しているので、除去が効いていることを出力から確かめられる。
#
# **キャッシュ書き込みの単価はTTLで違う**（5分で入力の1.25倍、1時間で2.0倍）。
# 転記は`usage.cache_creation.ephemeral_5m_input_tokens` /`ephemeral_1h_input_tokens`で
# 内訳を持っているので、それを使う。内訳が無いときだけ`cache_creation_input_tokens`を
# 全て5分ぶんとして扱う。ローカルセッションは1時間TTLが支配的なため、ここを一律1.25倍に
# すると2割ほど低く出る。

# python3のスクリプトをヒアドキュメントで組み立ててから `-c` へ渡す。
# `python3 - <<'PY'` の形にすると標準入力がスクリプトに奪われ、パイプで渡した本体を読めない
# （`scripts/lib/fleet-status.sh` と同じ理由）。
_session_usage_run_python() {
  local script="$1"
  shift
  python3 -c "$script" "$@"
}

# `find -printf`のOS差（BSDのfindには無い）を吸収する`os_compat_find_mtime`を使う（#5549）
# shellcheck source=scripts/lib/os-compat.sh
source "$(dirname "${BASH_SOURCE[0]}")/os-compat.sh"

# 転記の一覧を出す。第1引数は転記の置き場、第2引数は最終更新のしきい値（epoch秒。0で無制限）。
#
# **ここでの絞り込みは粗い前段でしかない。** ファイルの最終更新が新しくても中身は古い行を
# 含むため、期間の判定は`session_usage_aggregate`が各行の`timestamp`で行う。逆に、最終更新が
# しきい値より古いファイルは新しい行を持ちえないので、ここで落としてよい。
#
# **`*/*.jsonl` のグロブではなく `find` で列挙する。** 転記は1000ファイル近くあり、
# 展開した全パスを1コマンドの引数へ渡す形は、増え続けるといつか黙って壊れる。
# 深さを2に固定しているのは、転記が `<置き場>/<スラッグ>/<sessionId>.jsonl` の1階層だけに
# 置かれるため（その下の `tool-results/` にはツールの出力が入っており、集計の対象ではない）。
session_usage_transcripts() {
  local dir="$1" cutoff="${2:-0}"
  [[ -d "$dir" ]] || return 0
  os_compat_find_mtime "$dir" 2 2 |
    awk -F'\t' -v cutoff="$cutoff" '$1 >= cutoff' |
    sort -n |
    cut -f2-
}

# 動いているセッションの転記だけを出す（#3135。pollerの20秒おきの軽い報告が使う）。
#
#   session_usage_live_transcripts <置き場> <動いているとみなす最終更新のしきい値> <範囲のしきい値>
#
# 第2引数より後に更新された転記を「動いている」とみなし、**その転記と同じ置き場（スラッグの
# ディレクトリ＝作業ディレクトリ）にある転記も、第3引数（通常の報告と同じ範囲）以降のぶんを
# 一緒に出す。** 枝分かれ・`--continue`で写された転記は、写し元を同時に開かないと
# `message.id`の重複除去（先に現れたほうへ計上）が効かず、写しの側へ二重に計上される。
# 写しは同じ作業ディレクトリに置かれるため、置き場単位で開けば十分に足りる。
# 並びは`session_usage_transcripts`と同じ最終更新の古い順。
session_usage_live_transcripts() {
  local dir="$1" live_cutoff="${2:-0}" window_cutoff="${3:-0}"
  [[ -d "$dir" ]] || return 0
  local slug_dir
  # 「動いている」は第2引数より新しい（`-newermt`と同じ、含まない）。BSDのfindは`-newermt "@秒"`を解釈できない
  os_compat_find_mtime "$dir" 2 2 |
    awk -F'\t' -v live="$live_cutoff" '$1 > live { p = $2; sub(/\/[^\/]*$/, "", p); print p }' |
    sort -u |
    while IFS= read -r slug_dir; do
      os_compat_find_mtime "$slug_dir" 1 1
    done |
    awk -F'\t' -v cutoff="$window_cutoff" '$1 >= cutoff' |
    sort -n |
    cut -f2-
}

# Codex CLIの転記は年/月/日の3階層にある。Claude用とは置き場も深さも違うため入口を分ける。
codex_session_usage_transcripts() {
  local dir="$1" cutoff="${2:-0}"
  [[ -d "$dir" ]] || return 0
  os_compat_find_mtime "$dir" 4 4 |
    awk -F'\t' -v cutoff="$cutoff" '$1 >= cutoff' |
    sort -n |
    cut -f2-
}

# 転記のパスの一覧（stdin）を正規化JSONへ畳む。
#
#   session_usage_aggregate [しきい値(epoch秒)] [Issue番号] [リポジトリ名]
#
# 第1引数は集計に含める最古の時刻（0で無制限）、第2・第3引数は絞り込み（空で全件）。
#
# **入力の順序には意味がある。** 同じ`message.id`が複数の転記に現れることがある
# （セッションを枝分かれさせると、それまでのやり取りごと新しいファイルへ写される）ため、
# **先に現れたほうへ計上して後は捨てる**。`session_usage_transcripts`が最終更新の古い順で
# 出すので、写しではなく元のセッションへ付く。
session_usage_aggregate() {
  local script
  script="$(
    cat <<'PY'
import json
import os
import re
import sys
from datetime import datetime, timezone

# 1Mトークンあたりの単価（USD）。(入力, 出力, キャッシュ読み出し)。
# claude-apiスキルの料金表（2026-08時点）。
# **サブスクの実費ではなく、規模を掴むためのAPI換算の目安**であることを表示側で断る。
#
# **キャッシュ読み出しは倍率ではなく単価で持つ**（#2717）。多くのモデルは入力の0.1倍だが、
# **Claude Fable 5.1だけ$0.25/MTok（入力の0.025倍）**で、倍率で数えると4倍に膨らむ。
# 実装セッションは費用の6割がキャッシュ読み出しなので、1件$10.9が$21.1として記録されていた。
#
# 同じ単価表が`src/lib/ai-model-pricing.ts`（画面が読む側）にもある。**料金が変わったら両方直す。**
PRICES = {
    "claude-fable-5-2": (8.0, 40.0, 0.2),
    "claude-mythos-5-2": (8.0, 40.0, 0.2),
    "claude-fable-5-1": (10.0, 50.0, 0.25),
    "claude-mythos-5-1": (10.0, 50.0, 0.25),
    "claude-fable-5": (10.0, 50.0, 1.0),
    "claude-mythos-5": (10.0, 50.0, 1.0),
    "claude-opus-5-6": (4.0, 20.0, 0.2),
    "claude-opus-5-5": (4.0, 20.0, 0.2),
    "claude-opus-5": (5.0, 25.0, 0.5),
    "claude-opus-4-8": (5.0, 25.0, 0.5),
    "claude-opus-4-7": (5.0, 25.0, 0.5),
    "claude-opus-4-6": (5.0, 25.0, 0.5),
    "claude-sonnet-5-6": (2.0, 10.0, 0.1),
    "claude-sonnet-5-5": (2.0, 10.0, 0.1),
    "claude-sonnet-5": (2.0, 10.0, 0.2),
    "claude-sonnet-4-6": (3.0, 15.0, 0.3),
    "claude-sonnet-4-5": (3.0, 15.0, 0.3),
    "claude-haiku-5-5": (0.1, 0.5, 0.01),
    "claude-haiku-4-5": (1.0, 5.0, 0.1),
    # DeepSeek（#6289。ローカルの実装セッションをDeepSeekで動かしたとき）。ピーク時間帯は倍額だが、
    # `ai-model-pricing.ts`と同じく安い側で換算する（概算）
    "deepseek-v4-pro": (0.66, 1.98, 0.022),
    "deepseek-flash": (0.15, 0.6, 0.003),
}

# 入力（キャッシュ読み書きを含む）がしきい値を超えるリクエストの単価（#6315）。Haiku 5.5だけ
LONG_PROMPT_PRICES = {"claude-haiku-5-5": (100_000, (0.5, 2.5, 0.05))}

# キャッシュ書き込みの倍率（入力単価に対して）。TTLで違う（5分1.25倍・1時間2.0倍）。
CACHE_WRITE_5M = 1.25
CACHE_WRITE_1H = 2.0

# 月次APIクレジットで実行したセッション（`scripts/claude-credit-run.sh`が残す。#5932）。モデル名へ
# 接頭辞を付けて、画面がサブスクの利用枠の換算から除けるようにする
API_CREDIT_PREFIX = "api-credit/"


def credit_session_ids():
    """セッションID → サブスク枠へ切り替えた時刻（epoch秒。切り替えていなければNone）。

    `<id>`の行はクレジットで始めたセッション、`<id> <epoch>`の行は残高切れのあと同じセッションを
    サブスク枠で再開した時刻（#6277）。その時刻より後の応答はサブスク枠として数える。
    """
    state_dir = os.environ.get("ISSUE_DECK_CLAUDE_CREDIT_STATE_DIR") or os.path.expanduser(
        "~/.local/state/issue-deck/claude-credit"
    )
    sessions = {}
    try:
        with open(os.path.join(state_dir, "sessions"), "r", encoding="utf-8") as handle:
            for line in handle:
                parts = line.split()
                if not parts:
                    continue
                switched = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else None
                previous = sessions.get(parts[0])
                if switched is None:
                    sessions.setdefault(parts[0], None)
                elif previous is None or switched < previous:
                    sessions[parts[0]] = switched
    except OSError:
        pass
    return sessions


CREDIT_SESSIONS = credit_session_ids()

# 作業ディレクトリ → セッションの種別。**転記の中身ではなくパスで決める**。
WORKTREE = re.compile(r"/(?P<repo>[^/]+)-worktrees/issue-(?P<issue>[1-9][0-9]*)$")
PLAN_REVIEW = re.compile(r"/\.plan-reviews/_refs/(?P<target>[^/]+)$")
# コードレビュー（`scripts/start-code-review.sh`）は`.questions`の仕組みを流用しつつ、置き場だけ
# `.code-reviews`へ分けている。**ここに書き足さないと`other`へ落ち、`guchi-apps-<repo>`という
# ownerが付いたままの名前が、リポジトリ別の内訳に別リポジトリとして並ぶ**（#2832）。
CODE_REVIEW = re.compile(r"/\.code-reviews/_refs/(?P<target>[^/]+)$")
QUESTION_NUMBERED = re.compile(r"/\.questions/question-(?P<issue>[1-9][0-9]*)$")
QUESTION_SESSION = re.compile(r"/\.questions/_session-(?P<target>[^/]+)$")
QUESTION_REFS = re.compile(r"/\.questions/_refs/(?P<target>[^/]+)$")
# 計画レビュー・コードレビュー・横断質問の作業場は`<owner>-<repo>`の1階層で、機械的にはownerとrepoを割れない。
# このフリートのownerは1つなので、その前置きだけを落として実装セッションと同じ名前へ揃える
# （`scripts/fleet-status.sh`が`guchi-apps/issue-deck`を既定値に持っているのと同じ前提）。
OWNER_PREFIX = "guchi-apps-"
# 計画レビュー・コードレビュー・横断質問はパスにIssue番号を持たない（対象リポジトリごとの作業場を使い回す）。
# 番号は起動プロンプトの冒頭にしか出てこないので、そこだけを見る。
ISSUE_IN_PROMPT = re.compile(r"Issue #([1-9][0-9]*)")
# 「その他」から切り出した種別（#5941）。どれも起動するスクリプトが作業場所を決めているので、パスで分かる。
# リモートセッション（`scripts/start-remote-session.sh`）: `~/apps/<repo>-worktrees/remote-<8文字>`
REMOTE_SESSION = re.compile(r"/(?P<repo>[^/]+)-worktrees/remote-[a-z0-9]+$")
# リリースの全体レビュー（`scripts/run-release-review.sh`）: `<作業場>/issue-deck-release-review/<repo>-<PR番号>-<SHA>`
RELEASE_REVIEW = re.compile(r"/issue-deck-release-review/(?P<repo>[^/]+)-(?P<pr>[1-9][0-9]*)-[0-9a-f]+$")
# リリース修正（`scripts/run-release-fix.sh`）: `<作業場>/issue-deck-release-fix/job.XXXXXX/repo`。
# **パスにリポジトリ名が無い**ので、リポジトリは付けない（`repo`という名前が別リポジトリとして並ぶため）
RELEASE_FIX = re.compile(r"/issue-deck-release-fix/[^/]+/repo$")
# 手作業セッション（`scripts/start-manual-step-session.sh`）は、本体チェックアウトか
# `.manual-steps/_session-<repo>`で動く。本体チェックアウトはパスだけでは人が開いたセッションと
# 見分けられないので、`scripts/run-issue-session.sh`の起動プロンプトの定型文でも判定する
MANUAL_STEP_DIR = re.compile(r"/\.manual-steps/_session-(?P<repo>[^/]+)$")
MANUAL_STEP_PROMPT = re.compile(r"の手作業の実施を開始してください")
# 起動プロンプトのIssue番号を付けない種別（#5941）。リリース系はパスに番号を持たず、プロンプトに
# 出てくる`Issue #N`は対象と無関係な言及なので、付けると無関係なIssueへ金額が合算される
NO_PROMPT_ISSUE_KINDS = {"release-review", "release-fix"}
# 自動修正の帰属先。`scripts/run-release-fix.sh`がプロンプトの1行目に書く。
# **最初のユーザー発言の先頭だけを見る**（後ろの指摘文やCIログは、リポジトリの内容に由来するため）
RELEASE_ATTRIBUTION = re.compile(
    r"使用量の帰属: repository=([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+) publication=([1-9][0-9]*)\n"
)
# 種別の解決に使う行は転記の先頭に固まっている。全行を舐めないための上限。
META_SCAN_LINES = 200

# フェーズの境界に使うツール呼び出し（#2779）。「計画 → 調査 → 実装 → 仕上げ」の
# 3つの境目を、転記に残るtool_useの時刻から拾う。
#
# **ファイルを書き換えるツール**（調査 → 実装の境目）。
WRITE_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
# auto modeではファイルの編集がBash経由になる（`sed -i`・ヒアドキュメント・リダイレクト）。
# ツール名だけを見ると、その種のセッションが「調査だけで終わった」ことになってしまうため、
# Bashのコマンド文字列も見る。`>/dev/null`・`2>&1`のような読み取りだけの記法は除く。
BASH_WRITE = re.compile(
    r"(?:^|[\s;&|(])(?:sed\s+-i|tee\s|patch\s|git\s+apply|dd\s+if=)"
    r"|>>?\s*(?!/dev/null|&)[^\s;&|)]"
)
# **最初のコミット**（実装 → 仕上げの境目）。これ以降をPR作成・CI確認・完了報告とみなす。
# **`git`と`commit`のあいだは何が来てもよい**——このフリートのコミットは
# `git -c user.name="Claude Code" -c user.email=... commit` の形で、オプションの値に空白が
# 入るため「`-`で始まる語の繰り返し」では拾えない。区切り（改行・`;`・`&`・`|`）をまたがない
# ことだけを条件にして、ヒアドキュメントの本文中の「commit」を巻き込まないようにする。
BASH_COMMIT = re.compile(r"(?:^|[\s;&|(])git\s(?:[^\n;&|]*\s)?commit(?:\s|$)")
# **検証のコマンド**（#3064）。テスト・Lint・型チェック・ビルド・画面の疎通確認。
# 境界ではなく**応答ごとの印**で、実装・仕上げの窓の中でこれを呼んだ応答の金額を「検証」へ移す
# （テストと修正は交互に来るため、時刻の境目では切れない）。結果を読んで直す応答は実装に残る。
BASH_VERIFY = re.compile(
    r"(?:^|[\s;&|(])(?:"
    r"(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:test|test:unit|lint|typecheck|build|build:ci|check:workflows)\b"
    r"|(?:pnpm\s+(?:exec\s+)?|npx\s+|bunx\s+)?(?:vitest|tsc|eslint|playwright|jest)\b"
    r"|pytest\b|ruff\b|mypy\b|shellcheck\b|bash\s+-n\b|curl\s"
    r")"
)

KIND_LABELS = {
    "implementation": "実装",
    "plan-review": "計画レビュー",
    "code-review": "コードレビュー",
    "question": "横断質問",
    "release-review": "リリース全体レビュー",
    "release-fix": "リリース修正",
    "manual-step": "手作業セッション",
    "remote-session": "リモートセッション",
    "other": "その他",
}


def arg(index):
    return sys.argv[index] if len(sys.argv) > index else ""


def as_int(value, default=0):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


CUTOFF = as_int(arg(1), 0)
ISSUE_FILTER = as_int(arg(2), 0)
REPO_FILTER = arg(3)


def price_for(model):
    """モデルID → (入力単価, 出力単価, キャッシュ読み出し単価)。日付サフィックス付きは前方一致で拾う

    **区切りの`-`まで含めて一致を見る**（#2717）。`claude-fable-5-1`が`claude-fable-5`の
    行に当たると、キャッシュ読み出しの単価が4倍で数えられる（いちばん長い一致を採るので
    両方の行がある限り正しく引けるが、境界を見ないと似た名前のモデルが増えたときに再発する）。
    """
    if not model:
        return None
    if model in PRICES:
        return PRICES[model]
    best = None
    for known, price in PRICES.items():
        if model.startswith(known + "-") and (best is None or len(known) > len(best[0])):
            best = (known, price)
    return best[1] if best else None


def long_price_for(model, prompt_tokens):
    """長いリクエストの割増単価。当てはまらなければNone"""
    for known, (threshold, price) in LONG_PROMPT_PRICES.items():
        if (model == known or model.startswith(known + "-")) and prompt_tokens > threshold:
            return price
    return None


def strip_owner(target):
    return target[len(OWNER_PREFIX):] if target.startswith(OWNER_PREFIX) else target


def release_pr(cwd):
    """全体レビューの対象PR番号（#6334）。それ以外はNone"""
    matched = RELEASE_REVIEW.search(cwd or "")
    return int(matched.group("pr")) if matched else None


def repository_full_name(cwd):
    """実装worktreeの`owner/repo`。本体チェックアウトの`origin`で確かめられなければNone

    worktreeを消した後も読めるように、本体（`<base>-worktrees`の`<base>`）の設定を読む。
    Codex側と同じ処理。**片方だけ直さない。**
    """
    matched = re.match(r"^(?P<base>.+)-worktrees/issue-[1-9][0-9]*$", cwd or "")
    if not matched:
        return None
    try:
        with open(os.path.join(matched.group("base"), ".git", "config"), encoding="utf-8") as handle:
            config = handle.read()
    except (OSError, UnicodeDecodeError):
        return None
    url = re.search(
        r'\[remote "origin"\][^\[]*?\n\s*url\s*=\s*\S*github\.com[:/]+'
        r"([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?\s*(?:\n|$)",
        config,
    )
    return url.group(1) if url else None


def classify(cwd, manual_step=False):
    """作業ディレクトリ → (種別, 対象リポジトリ, Issue番号)

    `manual_step`は起動プロンプトが手作業セッションの定型文だったか（#5941）。
    """
    if not cwd:
        return ("other", None, None)
    matched = WORKTREE.search(cwd)
    if matched:
        return ("implementation", matched.group("repo"), int(matched.group("issue")))
    matched = PLAN_REVIEW.search(cwd)
    if matched:
        return ("plan-review", strip_owner(matched.group("target")), None)
    matched = CODE_REVIEW.search(cwd)
    if matched:
        return ("code-review", strip_owner(matched.group("target")), None)
    matched = QUESTION_NUMBERED.search(cwd)
    if matched:
        return ("question", "question", int(matched.group("issue")))
    for pattern in (QUESTION_SESSION, QUESTION_REFS):
        matched = pattern.search(cwd)
        if matched:
            return ("question", strip_owner(matched.group("target")), None)
    matched = REMOTE_SESSION.search(cwd)
    if matched:
        return ("remote-session", matched.group("repo"), None)
    matched = RELEASE_REVIEW.search(cwd)
    if matched:
        return ("release-review", matched.group("repo"), None)
    if RELEASE_FIX.search(cwd):
        return ("release-fix", None, None)
    matched = MANUAL_STEP_DIR.search(cwd)
    if matched:
        return ("manual-step", matched.group("repo"), None)
    if manual_step:
        return ("manual-step", os.path.basename(cwd) or None, None)
    return ("other", os.path.basename(cwd) or None, None)


def first_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                return block.get("text") or ""
    return ""


def local_date(stamp):
    """ISO8601（UTC）→ ローカルの日付。人は手元の日付で見るため、UTCのままにしない"""
    try:
        parsed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        return None, None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(), parsed.timestamp()


def blank_bucket():
    return {
        "responses": 0,
        "input": 0,
        "cacheCreate5m": 0,
        "cacheCreate1h": 0,
        "cacheRead": 0,
        "output": 0,
        "costUsd": 0.0,
        # 入力側（素の入力＋キャッシュ書き込み＋キャッシュ読み出し）と出力側の内訳（#2626）。
        # **表示側でトークン比から按分し直さないために、単価を持っているここで割っておく。**
        # キャッシュ読み出しは入力単価の0.1倍なので、トークン比で割ると出力側が桁で過小に出る。
        "inputCostUsd": 0.0,
        "outputCostUsd": 0.0,
    }


def add(bucket, delta):
    for key in ("responses", "input", "cacheCreate5m", "cacheCreate1h", "cacheRead", "output"):
        bucket[key] += delta[key]
    for key in ("costUsd", "inputCostUsd", "outputCostUsd"):
        bucket[key] += delta[key]


def finish(bucket):
    context = bucket["input"] + bucket["cacheCreate5m"] + bucket["cacheCreate1h"] + bucket["cacheRead"]
    bucket["cacheCreate"] = bucket["cacheCreate5m"] + bucket["cacheCreate1h"]
    bucket["contextTokens"] = context
    bucket["avgContext"] = round(context / bucket["responses"]) if bucket["responses"] else 0
    bucket["costUsd"] = round(bucket["costUsd"], 4)
    bucket["inputCostUsd"] = round(bucket["inputCostUsd"], 4)
    bucket["outputCostUsd"] = round(bucket["outputCostUsd"], 4)
    return bucket


seen_message_ids = set()
sessions = []
by_day = {}
by_model = {}
unknown_models = set()
totals = blank_bucket()
duplicate_rows = 0
read_files = 0
unreadable_files = 0

for raw_path in sys.stdin:
    path = raw_path.strip()
    if not path:
        continue

    session_id = os.path.splitext(os.path.basename(path))[0]
    credit_session = session_id in CREDIT_SESSIONS
    credit_switched_at = CREDIT_SESSIONS.get(session_id)
    cwd = None
    prompt_issue = None
    manual_step = False
    first_user_seen = False
    attribution = None
    meta_lines = 0
    bucket = blank_bucket()
    models = set()
    # 直近の応答の推論の深さ（#6845）。画面の「エフォート」に出す
    effort = None
    first_at = None
    last_at = None
    # `bucket`のうちAPIクレジットで実行した分（#6286）。残高切れのあとサブスク枠で再開した
    # セッションは両方が混ざるので、画面が金額を分けられるように別に数える
    api_credit_cost_usd = 0.0
    api_credit_responses = 0
    # 計画（Plan mode）と実装の境界（#2646）。**最後の`ExitPlanMode`呼び出しの時刻**を境に、
    # それ以前を「計画」、以降を「実装」とする。計画の修正で複数回呼ばれても、最後の1回だけを
    # 境に使う（それより前の往復はやり取りごと「計画」に含める）。1度も呼ばれていなければ
    # `None`のままで、画面は「区分なし」として扱う。
    plan_exit_ts = None
    # 調査 → 実装、実装 → 仕上げの境界（#2779）。**どちらも最初の1回**を境に使う。
    first_write_ts = None
    first_commit_ts = None
    # 検証のコマンドを呼んだ応答の`message.id`（#3064）。同じ応答の行がtool_useごとに分かれ、
    # usageを数える最初の1行にtool_useが載っているとは限らないため、idで持って最後に引き当てる。
    verify_message_ids = set()
    responses_log = []

    try:
        handle = open(path, "r", encoding="utf-8", errors="replace")
    except OSError:
        unreadable_files += 1
        continue

    with handle:
        read_files += 1
        for line in handle:
            # 転記の行の大半はツールのやり取りで、usageを持たない。
            # **JSONへ起こす前に文字列で振るう**（863MBを舐めるため、ここが効く）。
            if '"usage"' not in line:
                if cwd is not None and prompt_issue is not None:
                    continue
                if meta_lines >= META_SCAN_LINES:
                    continue
                meta_lines += 1
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if cwd is None and isinstance(record.get("cwd"), str):
                    cwd = record["cwd"]
                if prompt_issue is None and record.get("type") == "user":
                    message = record.get("message")
                    if isinstance(message, dict):
                        text = first_text(message.get("content"))
                        if not first_user_seen:
                            first_user_seen = True
                            attribution = RELEASE_ATTRIBUTION.match(text)
                        found = ISSUE_IN_PROMPT.search(text)
                        if found:
                            prompt_issue = int(found.group(1))
                            # 手作業セッションの起動プロンプトは番号と同じ1文に定型文を持つ（#5941）
                            manual_step = bool(MANUAL_STEP_PROMPT.search(text))
                continue

            try:
                record = json.loads(line)
            except ValueError:
                continue
            if cwd is None and isinstance(record.get("cwd"), str):
                cwd = record["cwd"]
            message = record.get("message")
            if not isinstance(message, dict):
                continue
            usage = message.get("usage")
            if not isinstance(usage, dict):
                continue

            if (record.get("type") == "assistant" and not record.get("isSidechain")
                    and isinstance(record.get("effort"), str)):
                effort = record["effort"]

            # フェーズの境界に使うtool_use呼び出し（#2646・#2779）。重複行でも同じ内容なので、
            # dedupより前で見ておく。
            if record.get("type") == "assistant":
                content = message.get("content")
                ts = record.get("timestamp")
                if isinstance(content, list) and isinstance(ts, str):
                    for block in content:
                        if not isinstance(block, dict) or block.get("type") != "tool_use":
                            continue
                        name = block.get("name")
                        if name == "ExitPlanMode":
                            # 計画の修正で複数回呼ばれても、**最後の1回**だけを境に使う。
                            if plan_exit_ts is None or ts > plan_exit_ts:
                                plan_exit_ts = ts
                            continue
                        if name in WRITE_TOOLS:
                            if first_write_ts is None or ts < first_write_ts:
                                first_write_ts = ts
                            continue
                        if name != "Bash":
                            continue
                        tool_input = block.get("input")
                        command = tool_input.get("command") if isinstance(tool_input, dict) else None
                        if not isinstance(command, str):
                            continue
                        if BASH_VERIFY.search(command) and isinstance(message.get("id"), str):
                            verify_message_ids.add(message["id"])
                        if BASH_COMMIT.search(command):
                            if first_commit_ts is None or ts < first_commit_ts:
                                first_commit_ts = ts
                        elif BASH_WRITE.search(command):
                            if first_write_ts is None or ts < first_write_ts:
                                first_write_ts = ts

            # **同じ`message.id`は同じ応答の重複行**。最初の1行だけを数える。
            message_id = message.get("id")
            if isinstance(message_id, str) and message_id:
                if message_id in seen_message_ids:
                    duplicate_rows += 1
                    continue
                seen_message_ids.add(message_id)

            stamp = record.get("timestamp")
            local, epoch = local_date(stamp) if isinstance(stamp, str) else (None, None)
            if CUTOFF and (epoch is None or epoch < CUTOFF):
                continue

            model = message.get("model") or ""
            price = price_for(model)
            # `<synthetic>`はClaude Codeが自分で差し込む行で、APIの課金対象ではない。
            if price is None and not model.startswith("<"):
                unknown_models.add(model or "(不明)")

            creation = usage.get("cache_creation")
            if isinstance(creation, dict):
                create_5m = as_int(creation.get("ephemeral_5m_input_tokens"))
                create_1h = as_int(creation.get("ephemeral_1h_input_tokens"))
            else:
                # 内訳が無い転記では全て5分TTL（安いほう）として扱う。低く出るほうへ倒す。
                create_5m = as_int(usage.get("cache_creation_input_tokens"))
                create_1h = 0

            delta = {
                "responses": 1,
                "input": as_int(usage.get("input_tokens")),
                "cacheCreate5m": create_5m,
                "cacheCreate1h": create_1h,
                "cacheRead": as_int(usage.get("cache_read_input_tokens")),
                "output": as_int(usage.get("output_tokens")),
                "costUsd": 0.0,
                "inputCostUsd": 0.0,
                "outputCostUsd": 0.0,
            }
            if price:
                prompt_tokens = delta["input"] + delta["cacheCreate5m"] + delta["cacheCreate1h"] + delta["cacheRead"]
                in_price, out_price, read_price = long_price_for(model, prompt_tokens) or price
                delta["inputCostUsd"] = (
                    delta["input"] * in_price
                    + delta["cacheCreate5m"] * in_price * CACHE_WRITE_5M
                    + delta["cacheCreate1h"] * in_price * CACHE_WRITE_1H
                    + delta["cacheRead"] * read_price
                ) / 1_000_000
                delta["outputCostUsd"] = delta["output"] * out_price / 1_000_000
                delta["costUsd"] = delta["inputCostUsd"] + delta["outputCostUsd"]

            add(bucket, delta)
            responses_log.append((stamp, message_id, delta))
            # 残高切れでサブスク枠へ切り替えたセッション（#6277）は、切替より前の応答だけがクレジット
            model_prefix = (
                API_CREDIT_PREFIX
                if credit_session
                and (credit_switched_at is None or (epoch is not None and epoch < credit_switched_at))
                else ""
            )
            if model_prefix:
                api_credit_cost_usd += delta["costUsd"]
                api_credit_responses += 1
            if model:
                # `<synthetic>`はCLIが差し込む行でモデルではない
                models.add(model if model.startswith("<") else model_prefix + model)
            if local is not None:
                key = local.strftime("%Y-%m-%d")
                add(by_day.setdefault(key, blank_bucket()), delta)
            model_key = model if not model or model.startswith("<") else model_prefix + model
            model_key = model_key or "(不明)"
            add(by_model.setdefault(model_key, blank_bucket()), delta)
            if stamp:
                if first_at is None or stamp < first_at:
                    first_at = stamp
                if last_at is None or stamp > last_at:
                    last_at = stamp

    if not bucket["responses"]:
        continue

    # フェーズ別のコスト内訳（#2646・#2779）。境界は転記のツール呼び出しで、
    # **時刻が前後しても「計画 → 調査 → 実装 → 仕上げ」の順になるよう後ろへ寄せる**
    # （ヒアドキュメントでの編集など、拾えなかった書き込みの後にコミットが来ることがある）。
    plan_end = plan_exit_ts
    research_end = first_write_ts
    if plan_end is not None and research_end is not None and research_end < plan_end:
        research_end = plan_end
    coding_end = first_commit_ts
    for boundary in (plan_end, research_end):
        if coding_end is not None and boundary is not None and coding_end < boundary:
            coding_end = boundary

    def phase_of(stamp):
        """応答1回の時刻 → フェーズ名。**境界がNoneのフェーズは前後のフェーズへ吸収される**"""
        value = stamp if isinstance(stamp, str) else ""
        if plan_end is not None and value <= plan_end:
            return "plan"
        if coding_end is not None and value >= coding_end:
            return "wrapup"
        if research_end is not None and value >= research_end:
            return "coding"
        return "research"

    phase_buckets = {key: blank_bucket() for key in ("plan", "research", "coding", "verify", "wrapup")}
    for response_stamp, response_id, response_delta in responses_log:
        phase = phase_of(response_stamp)
        # 実装・仕上げの窓の中の検証だけを分ける（#3064）。計画・調査の中のcurlやテストは
        # 調べ物の一部として、そのフェーズに残す。
        if phase in ("coding", "wrapup") and response_id in verify_message_ids:
            phase = "verify"
        add(phase_buckets[phase], response_delta)

    # 計画/実装の2区分（#2646）。`ExitPlanMode`が1度も無ければ区分不明としてnullのまま出す
    # （画面は「区分なし」として合算のみを見せる）。**意味は#2646のままで、実装＝計画以外の全部。**
    if plan_exit_ts is not None:
        plan_cost_usd = round(phase_buckets["plan"]["costUsd"], 4)
        implementation_cost_usd = round(
            sum(phase_buckets[key]["costUsd"] for key in ("research", "coding", "verify", "wrapup")), 4
        )
    else:
        plan_cost_usd = None
        implementation_cost_usd = None

    # 4区分（#2779）。**書き込みもコミットも1度も無いセッションは区分なしにする**——
    # 全額が「調査」に寄って、実際には実装していたセッションまで調査として数えてしまうため。
    if first_write_ts is None and first_commit_ts is None:
        research_cost_usd = None
        coding_cost_usd = None
        verify_cost_usd = None
        wrapup_cost_usd = None
    else:
        research_cost_usd = round(phase_buckets["research"]["costUsd"], 4)
        coding_cost_usd = round(phase_buckets["coding"]["costUsd"], 4)
        verify_cost_usd = round(phase_buckets["verify"]["costUsd"], 4)
        wrapup_cost_usd = round(phase_buckets["wrapup"]["costUsd"], 4)

    kind, repository, issue = classify(cwd, manual_step)
    if issue is None and kind not in NO_PROMPT_ISSUE_KINDS:
        issue = prompt_issue
    if ISSUE_FILTER and issue != ISSUE_FILTER:
        continue
    if REPO_FILTER and repository != REPO_FILTER:
        # 計画レビュー・コードレビュー・横断質問の作業場は`<owner>-<repo>`の形なので、末尾でも突き合わせる。
        if not (repository or "").endswith("-" + REPO_FILTER):
            continue

    add(totals, bucket)
    sessions.append(
        dict(
            finish(bucket),
            kind=kind,
            kindLabel=KIND_LABELS.get(kind, kind),
            repository=repository,
            repositoryFullName=repository_full_name(cwd),
            issue=issue,
            pr=release_pr(cwd),
            releaseRepository=attribution.group(1) if attribution and kind == "release-fix" else None,
            releaseSequence=int(attribution.group(2)) if attribution and kind == "release-fix" else None,
            cwd=cwd,
            transcript=path,
            models=sorted(models),
            effort=effort,
            apiCreditCostUsd=round(api_credit_cost_usd, 4),
            apiCreditResponses=api_credit_responses,
            firstAt=first_at,
            lastAt=last_at,
            planCostUsd=plan_cost_usd,
            implementationCostUsd=implementation_cost_usd,
            researchCostUsd=research_cost_usd,
            codingCostUsd=coding_cost_usd,
            verifyCostUsd=verify_cost_usd,
            wrapupCostUsd=wrapup_cost_usd,
        )
    )

sessions.sort(key=lambda row: (-row["costUsd"], row["transcript"]))
totals = finish(totals)
totals["sessions"] = len(sessions)
totals["duplicateRows"] = duplicate_rows
totals["transcripts"] = read_files
totals["unreadableTranscripts"] = unreadable_files

json.dump(
    {
        "sinceEpoch": CUTOFF or None,
        "filter": {"issue": ISSUE_FILTER or None, "repository": REPO_FILTER or None},
        "totals": totals,
        "sessions": sessions,
        "byDay": [dict(finish(v), date=k) for k, v in sorted(by_day.items())],
        "byModel": [dict(finish(v), model=k) for k, v in sorted(by_model.items())],
        "unknownModels": sorted(unknown_models),
    },
    sys.stdout,
    ensure_ascii=False,
    indent=2,
)
print()
PY
  )"
  _session_usage_run_python "$script" "${1:-0}" "${2:-}" "${3:-}"
}

# Codex CLIの転記をClaude側と同じ正規化JSONへ畳む（#2535・#3169）。
#
# **`token_count`は累積値**なので、前の値との差を1応答ぶんとして扱う。合計は最後の累積値と
# 必ず一致し、フェーズの内訳だけが応答ごとに分かれる（`last_token_usage`も同じ値を持つが、
# 欠けた行があっても合計がずれない差分のほうを使う）。
#
# **フェーズの境界の考え方はClaude側（`session_usage_aggregate`）と同じで、拾う場所だけが違う。**
# Codexのツール呼び出しは`exec`の1つだけで、中身はJavaScriptのソースとして`input`に入る。
#
#   計画 → 調査     `scripts/submit-plan.sh`の実行（#2545。Codexに`ExitPlanMode`は無い）
#   調査 → 実装     `tools.apply_patch(`か、`cmd`がBashでの書き込み
#   実装 → 仕上げ   `cmd`が最初の`git commit`
#   検証の印        `cmd`がテスト・Lint・型チェック・ビルド・疎通確認（応答ごとの印）
#
# **境界を1つも拾えなかったセッションは、従来どおり区分なし（`null`）で送る。** 画面は
# 「実装（フェーズ未集計）」の行として合算だけを見せる。Codexの転記も非公開仕様なので、
# 読めない行・知らない形は黙って捨てる側へ倒す（Claude側と同じ）。
codex_session_usage_aggregate() {
  local script
  script="$_CODEX_USAGE_PRICING_PY"$'\n'"$_SESSION_USAGE_SHARED_PY"$'\n'"$(cat <<'PY'
# `exec`の`input`（JavaScriptのソース）から、実際のシェルコマンドを取り出す。
# `{"cmd":"..."}`はJSONとして書かれているので、取り出した中身はJSONの文字列として解く。
CMD_IN_SOURCE=re.compile(r'"cmd"\s*:\s*"((?:[^"\\]|\\.)*)"')
# ファイルを書き換えるツール（調査 → 実装の境目）。Codexはこれが`exec`の中の呼び出しで来る。
APPLY_PATCH=re.compile(r"tools\.apply_patch\s*\(")


def commands(source):
    """`exec`のソースに含まれるシェルコマンドを全部出す。解けない断片は黙って捨てる。"""
    for matched in CMD_IN_SOURCE.finditer(source):
        try:
            yield json.loads('"' + matched.group(1) + '"')
        except ValueError:
            continue


# Codex PRレビュー（`scripts/start-codex-pr-review.sh`）の作業場（#3995）。**ここの転記は数えない。**
# 通常は`--ephemeral`で転記が残らないが、残った場合もレビュー側が`codex exec --json`のusageを
# 試行ごとに直接報告している（`/api/dispatch/review-usage`）ので、こちらでも数えると二重になる。
CODEX_PR_REVIEW_DIR = "/issue-deck-codex-pr-reviews/"

sessions = []
totals = {"responses": 0, "input": 0, "cacheCreate5m": 0, "cacheCreate1h": 0, "cacheRead": 0,
          "output": 0, "costUsd": 0.0, "inputCostUsd": 0.0, "outputCostUsd": 0.0}
unknown = set()
read_files = 0
unreadable = 0

for raw_path in sys.stdin:
    path = raw_path.strip()
    if not path:
        continue
    try:
        handle = open(path, encoding="utf-8", errors="replace")
    except OSError:
        unreadable += 1
        continue
    read_files += 1
    cwd = None
    model = ""
    effort = None
    first_at = None
    last_at = None
    latest = None
    previous = None
    responses = 0
    bucket = {"input": 0, "cacheRead": 0, "cacheCreate5m": 0, "output": 0,
              "inputCostUsd": 0.0, "outputCostUsd": 0.0}
    # (時刻, 入力側の金額, 出力側の金額, 検証か)
    responses_log = []
    pending_verify = False
    pending_plan = False
    pending_write = False
    pending_commit = False
    plan_submit_ts = None
    first_write_ts = None
    first_commit_ts = None
    prompt_issue = None
    manual_step = False
    with handle:
        for line in handle:
            if ('"token_count"' not in line and '"session_meta"' not in line
                    and '"turn_context"' not in line and '"custom_tool_call"' not in line
                    and '"role":"user"' not in line):
                continue
            try:
                record = json.loads(line)
            except ValueError:
                continue
            payload = record.get("payload") or {}
            if not isinstance(payload, dict):
                continue
            stamp = record.get("timestamp")
            if record.get("type") == "session_meta":
                cwd = payload.get("cwd") or cwd
            if record.get("type") == "turn_context":
                model = payload.get("model") or model
                effort = payload.get("effort") or effort
                cwd = payload.get("cwd") or cwd
            if record.get("type") == "response_item" and payload.get("type") == "message" and payload.get("role") == "user" and prompt_issue is None:
                content = payload.get("content")
                if isinstance(content, list):
                    for block in content:
                        text = block.get("text") if isinstance(block, dict) else None
                        matched = ISSUE_IN_PROMPT.search(text) if isinstance(text, str) else None
                        if matched:
                            prompt_issue = int(matched.group(1))
                            manual_step = bool(MANUAL_STEP_PROMPT.search(text))
                            break

            # フェーズの境界（#3169）。**印を次の応答へ持ち越す。**
            #
            # Codexのツール呼び出しは、その呼び出しを出した応答の`token_count`より**前**の行に
            # 出る（Claudeは同じ応答の中のtool_useなので時刻が並ぶ）。呼び出し自体の時刻を境に
            # 使うと、その応答が境の外へ落ちる。境は必ず「次に来た応答の時刻」にする。
            if payload.get("type") == "custom_tool_call":
                source = payload.get("input")
                if isinstance(source, str):
                    if PLAN_SUBMIT.search(source):
                        pending_plan = True
                    if APPLY_PATCH.search(source):
                        pending_write = True
                    for command in commands(source):
                        if BASH_VERIFY.search(command):
                            pending_verify = True
                        if BASH_COMMIT.search(command):
                            pending_commit = True
                        elif BASH_WRITE.search(command):
                            pending_write = True

            if payload.get("type") == "token_count":
                usage = (payload.get("info") or {}).get("total_token_usage")
                if isinstance(usage, dict):
                    latest = usage
                    responses += 1
                    # **累積値の差が1応答ぶん。**
                    #
                    # 累積値は1本の転記の中で巻き戻ることがある（圧縮・枝分かれの後は0から数え直す）。
                    # 以前のように最後の値だけを読むと、巻き戻りより前の消費がまるごと落ちていた
                    # （実測で1セッションぶんの金額が半分に出ていた）ので、下がった時点で基準を戻し、
                    # 差を積んだものを合計にする。**巻き戻りが無ければ最後の累積値と同じ値になる。**
                    current = (number(usage.get("input_tokens")), number(usage.get("cached_input_tokens")),
                               number(usage.get("cache_write_input_tokens")), number(usage.get("output_tokens")))
                    base = previous if previous and current[0] >= previous[0] else (0, 0, 0, 0)
                    delta = tuple(max(0, now - before) for now, before in zip(current, base))
                    previous = current
                    uncached = max(0, delta[0] - delta[1] - delta[2])
                    price = price_for(model)
                    in_cost, out_cost = cost_of(price, uncached, delta[1], delta[2], delta[3])
                    bucket["input"] += uncached
                    bucket["cacheRead"] += delta[1]
                    bucket["cacheCreate5m"] += delta[2]
                    bucket["output"] += delta[3]
                    bucket["inputCostUsd"] += in_cost
                    bucket["outputCostUsd"] += out_cost
                    response_stamp = stamp if isinstance(stamp, str) else ""
                    if pending_plan:
                        # 計画の出し直しで複数回呼ばれても、**最後の1回**だけを境に使う。
                        if plan_submit_ts is None or response_stamp > plan_submit_ts:
                            plan_submit_ts = response_stamp
                    if pending_write and (first_write_ts is None or response_stamp < first_write_ts):
                        first_write_ts = response_stamp
                    if pending_commit and (first_commit_ts is None or response_stamp < first_commit_ts):
                        first_commit_ts = response_stamp
                    responses_log.append((response_stamp, in_cost, out_cost, pending_verify))
                    pending_plan = pending_write = pending_commit = pending_verify = False
            if stamp:
                first_at = stamp if first_at is None or stamp < first_at else first_at
                last_at = stamp if last_at is None or stamp > last_at else last_at
    if not latest or not first_at or not last_at:
        continue
    if CODEX_PR_REVIEW_DIR in (cwd or ""):
        continue

    if price_for(model) is None and model:
        unknown.add(model)
    uncached = bucket["input"]
    cached = bucket["cacheRead"]
    created = bucket["cacheCreate5m"]
    output = bucket["output"]
    total_input = uncached + cached + created
    # 入力側・出力側の内訳も出す（#2626）。表示側でトークン比から按分し直させないため。
    in_cost = bucket["inputCostUsd"]
    out_cost = bucket["outputCostUsd"]
    cost = in_cost + out_cost

    # 境界の順序を「計画 → 調査 → 実装 → 仕上げ」へ寄せる（Claude側と同じ）。
    plan_end = plan_submit_ts
    research_end = first_write_ts
    if plan_end is not None and research_end is not None and research_end < plan_end:
        research_end = plan_end
    coding_end = first_commit_ts
    for boundary in (plan_end, research_end):
        if coding_end is not None and boundary is not None and coding_end < boundary:
            coding_end = boundary

    def phase_of(value, plan_end=plan_end, research_end=research_end, coding_end=coding_end):
        if plan_end is not None and value <= plan_end:
            return "plan"
        if coding_end is not None and value >= coding_end:
            return "wrapup"
        if research_end is not None and value >= research_end:
            return "coding"
        return "research"

    phases = {key: 0.0 for key in ("plan", "research", "coding", "verify", "wrapup")}
    for response_stamp, response_in, response_out, is_verify in responses_log:
        phase = phase_of(response_stamp)
        # 実装・仕上げの窓の中の検証だけを分ける（#3064）。調べ物の中のcurlはそのフェーズに残す。
        if phase in ("coding", "wrapup") and is_verify:
            phase = "verify"
        phases[phase] += response_in + response_out

    if plan_submit_ts is not None:
        plan_cost_usd = round(phases["plan"], 4)
        implementation_cost_usd = round(
            sum(phases[key] for key in ("research", "coding", "verify", "wrapup")), 4)
    else:
        plan_cost_usd = None
        implementation_cost_usd = None

    # **書き込みもコミットも1度も無いセッションは区分なし**（Claude側と同じ）。全額が「調査」に
    # 寄って、実際には実装していたセッションまで調査として数えてしまうため。
    if first_write_ts is None and first_commit_ts is None:
        research_cost_usd = coding_cost_usd = verify_cost_usd = wrapup_cost_usd = None
    else:
        research_cost_usd = round(phases["research"], 4)
        coding_cost_usd = round(phases["coding"], 4)
        verify_cost_usd = round(phases["verify"], 4)
        wrapup_cost_usd = round(phases["wrapup"], 4)

    kind, repo, issue = classify(cwd, manual_step)
    # 実装worktreeの番号を優先する。計画レビューなど、作業場に番号を持たない種別だけへ
    # 起動プロンプトから復元した対象Issue番号を入れる。リリース系は入れない（#5941）。
    if issue is None and kind not in NO_PROMPT_ISSUE_KINDS:
        issue = prompt_issue
    row = {"responses": responses, "input": uncached, "cacheCreate5m": created, "cacheCreate1h": 0,
           "cacheRead": cached, "output": output, "costUsd": round(cost, 4),
           "inputCostUsd": round(in_cost, 4), "outputCostUsd": round(out_cost, 4),
           "contextTokens": total_input, "avgContext": round(total_input / responses) if responses else 0,
           "kind": kind, "kindLabel": LABELS[kind], "repository": repo, "issue": issue, "cwd": cwd,
           "repositoryFullName": repository_full_name(cwd),
           "pr": release_pr(cwd),
           "transcript": path, "models": [model] if model else [], "effort": effort, "firstAt": first_at, "lastAt": last_at,
           "planCostUsd": plan_cost_usd, "implementationCostUsd": implementation_cost_usd,
           "researchCostUsd": research_cost_usd, "codingCostUsd": coding_cost_usd,
           "verifyCostUsd": verify_cost_usd, "wrapupCostUsd": wrapup_cost_usd}
    sessions.append(row)
    for key in ("responses", "input", "cacheCreate5m", "cacheCreate1h", "cacheRead", "output"):
        totals[key] += row[key]
    totals["costUsd"] += cost
    totals["inputCostUsd"] += in_cost
    totals["outputCostUsd"] += out_cost

sessions.sort(key=lambda row: (-row["costUsd"], row["transcript"]))
totals.update({"costUsd": round(totals["costUsd"], 4), "inputCostUsd": round(totals["inputCostUsd"], 4),
               "outputCostUsd": round(totals["outputCostUsd"], 4), "sessions": len(sessions),
               "transcripts": read_files, "unreadableTranscripts": unreadable, "duplicateRows": 0})
json.dump({"totals": totals, "sessions": sessions, "byDay": [], "byModel": [],
           "unknownModels": sorted(unknown)}, sys.stdout, ensure_ascii=False, separators=(",", ":"))
print()
PY
)"
  _session_usage_run_python "$script"
}

# CodexとGemini（`lib/gemini-session-usage.sh`）の集計が共有するPythonの断片。作業ディレクトリからの
# 分類と、フェーズの境界を拾う正規表現。Claude側（`session_usage_aggregate`）にも同じ分類がある。
_SESSION_USAGE_SHARED_PY="$(cat <<'PY'
import json, os, re, sys

WORKTREE=re.compile(r"/(?P<repo>[^/]+)-worktrees/issue-(?P<issue>[1-9][0-9]*)$")
LABELS={"implementation":"実装","plan-review":"計画レビュー","code-review":"コードレビュー","question":"横断質問",
        "release-review":"リリース全体レビュー","release-fix":"リリース修正","manual-step":"手作業セッション",
        "remote-session":"リモートセッション","other":"その他"}
# 「その他」から切り出した種別（#5941）。Claude側（`session_usage_aggregate`）と同じ正規表現。**片方だけ直さない。**
REMOTE_SESSION=re.compile(r"/(?P<repo>[^/]+)-worktrees/remote-[a-z0-9]+$")
RELEASE_REVIEW=re.compile(r"/issue-deck-release-review/(?P<repo>[^/]+)-(?P<pr>[1-9][0-9]*)-[0-9a-f]+$")
RELEASE_FIX=re.compile(r"/issue-deck-release-fix/[^/]+/repo$")
MANUAL_STEP_DIR=re.compile(r"/\.manual-steps/_session-(?P<repo>[^/]+)$")
MANUAL_STEP_PROMPT=re.compile(r"の手作業の実施を開始してください")
NO_PROMPT_ISSUE_KINDS={"release-review","release-fix"}

def release_pr(cwd):
    matched = RELEASE_REVIEW.search(cwd or "")
    return int(matched.group("pr")) if matched else None


def repository_full_name(cwd):
    # Claude側（`session_usage_aggregate`）と同じ処理。**片方だけ直さない。**
    matched = re.match(r"^(?P<base>.+)-worktrees/issue-[1-9][0-9]*$", cwd or "")
    if not matched:
        return None
    try:
        with open(os.path.join(matched.group("base"), ".git", "config"), encoding="utf-8") as handle:
            config = handle.read()
    except (OSError, UnicodeDecodeError):
        return None
    url = re.search(
        r'\[remote "origin"\][^\[]*?\n\s*url\s*=\s*\S*github\.com[:/]+'
        r"([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?\s*(?:\n|$)",
        config,
    )
    return url.group(1) if url else None


# 計画の提出（計画 → 調査の境目）。CodexはIssueDeckの受け口を叩く（#2545）。
PLAN_SUBMIT=re.compile(r"submit-plan\.sh(?:\s|\"|$)")
# 計画レビューの作業場はリポジトリごとに使い回すため、対象Issue番号は起動プロンプトだけにある。
# 最初に見つかった番号を使う。
ISSUE_IN_PROMPT=re.compile(r"Issue #([1-9][0-9]*)")
# 以下3つはClaude側（`session_usage_aggregate`）と同じ正規表現。**片方だけ直さない。**
BASH_WRITE=re.compile(
    r"(?:^|[\s;&|(])(?:sed\s+-i|tee\s|patch\s|git\s+apply|dd\s+if=)"
    r"|>>?\s*(?!/dev/null|&)[^\s;&|)]"
)
BASH_COMMIT=re.compile(r"(?:^|[\s;&|(])git\s(?:[^\n;&|]*\s)?commit(?:\s|$)")
BASH_VERIFY=re.compile(
    r"(?:^|[\s;&|(])(?:"
    r"(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:test|test:unit|lint|typecheck|build|build:ci|check:workflows)\b"
    r"|(?:pnpm\s+(?:exec\s+)?|npx\s+|bunx\s+)?(?:vitest|tsc|eslint|playwright|jest)\b"
    r"|pytest\b|ruff\b|mypy\b|shellcheck\b|bash\s+-n\b|curl\s"
    r")"
)


def number(value):
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


def classify(cwd, manual_step=False):
    matched = WORKTREE.search(cwd or "")
    if matched:
        return "implementation", matched.group("repo"), int(matched.group("issue"))
    if "/.plan-reviews/" in (cwd or ""):
        return "plan-review", os.path.basename(cwd).removeprefix("guchi-apps-"), None
    if "/.code-reviews/" in (cwd or ""):
        return "code-review", os.path.basename(cwd).removeprefix("guchi-apps-"), None
    if "/.questions/" in (cwd or ""):
        return "question", os.path.basename(cwd).removeprefix("guchi-apps-"), None
    matched = REMOTE_SESSION.search(cwd or "")
    if matched:
        return "remote-session", matched.group("repo"), None
    matched = RELEASE_REVIEW.search(cwd or "")
    if matched:
        return "release-review", matched.group("repo"), None
    if RELEASE_FIX.search(cwd or ""):
        return "release-fix", None, None
    matched = MANUAL_STEP_DIR.search(cwd or "")
    if matched:
        return "manual-step", matched.group("repo"), None
    if manual_step and cwd:
        return "manual-step", os.path.basename(cwd) or None, None
    return "other", os.path.basename(cwd or "") or None, None
PY
)"

# Codexの単価表と金額の計算（#3995で`codex_session_usage_aggregate`から切り出した）。
# 転記の集計と`codex exec --json`の集計（`codex_exec_usage_summary`）で**同じ表を使う**ため、
# Pythonの断片として持ち、各スクリプトの先頭へ連結する。単価は1M tokensあたりのUSDで
# (入力, キャッシュ読み出し, 出力)。
_CODEX_USAGE_PRICING_PY="$(cat <<'PY'
PRICES={"gpt-6.2-astra":(8,.4,40),"gpt-6.2-sol":(2,.1,10),"gpt-6.1-sol":(2,.1,10),"gpt-6.1-terra":(1,.05,5),"gpt-6-astra":(10,1,50),"gpt-6-sol":(2,.2,10),"gpt-6-luna":(.1,.01,.5),"gpt-5.6-sol":(4,.4,20),"gpt-5.6":(4,.4,20),"gpt-5.6-terra":(2,.2,12),"gpt-5.6-luna":(.2,.02,1.2),"gpt-5.5":(5,.5,30),"gpt-5.4":(2.5,.25,15)}
# キャッシュ書き込みの倍率。CodexはTTLの内訳を持たないので、Claude側の5分TTLと同じ1.25倍で数える。
CACHE_WRITE_5M=1.25


def price_for(model):
    matches = [(key, value) for key, value in PRICES.items() if model == key or model.startswith(key + "-")]
    return max(matches, key=lambda pair: len(pair[0]))[1] if matches else None


def cost_of(price, uncached, cached, created, output):
    """(入力側, 出力側)。単価が分からないモデルは両方0。"""
    if not price:
        return 0.0, 0.0
    return (
        (uncached * price[0] + cached * price[1] + created * price[0] * CACHE_WRITE_5M) / 1_000_000,
        output * price[2] / 1_000_000,
    )
PY
)"

# `codex exec --json`のイベント（stdin）から、使用量の数値だけを1行のJSONへ畳む（#3995）。
#
#   codex_exec_usage_summary [モデルID]
#
# `--ephemeral`で走らせると転記が残らないため、`turn.completed`の`usage`だけが計測の手がかり。
# **読むのは`thread.started`のIDと`turn.completed`の`usage`だけで、会話の本文は出力しない。**
# モデルはイベントに含まれないので呼び出し側が渡す（分からなければ空。金額はnull＝単価不明）。
#
# 出力: `{"threadId": "...", "usage": {...}}`。`turn.completed`が1つも無ければ（タイムアウト・
# 起動失敗）`usage`はnullで、**0にはしない**（画面は「使用量の記録なし」と出す）。
codex_exec_usage_summary() {
  local script
  script="$_CODEX_USAGE_PRICING_PY"$'\n'"$(cat <<'PY'
import json, sys

model = sys.argv[1] if len(sys.argv) > 1 else ""
thread_id = None
turns = 0
uncached = cached = created = output = 0


def number(value):
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


for line in sys.stdin:
    if '"thread.started"' not in line and '"turn.completed"' not in line:
        continue
    try:
        event = json.loads(line)
    except ValueError:
        continue
    if not isinstance(event, dict):
        continue
    if event.get("type") == "thread.started" and isinstance(event.get("thread_id"), str):
        thread_id = event["thread_id"][:64]
    if event.get("type") == "turn.completed" and isinstance(event.get("usage"), dict):
        usage = event["usage"]
        turns += 1
        total_input = number(usage.get("input_tokens"))
        turn_cached = number(usage.get("cached_input_tokens"))
        turn_created = number(usage.get("cache_write_input_tokens"))
        # `input_tokens`はキャッシュ分を含む合計（転記の`total_token_usage`と同じ）。
        uncached += max(0, total_input - turn_cached - turn_created)
        cached += turn_cached
        created += turn_created
        output += number(usage.get("output_tokens"))

summary = {"threadId": thread_id, "usage": None}
if turns:
    price = price_for(model) if model else None
    in_cost, out_cost = cost_of(price, uncached, cached, created, output)
    summary["usage"] = {
        "responses": turns, "inputTokens": uncached, "cacheCreateTokens": created,
        "cacheReadTokens": cached, "outputTokens": output,
        "costUsd": round(in_cost + out_cost, 6) if price else None,
        "inputCostUsd": round(in_cost, 6) if price else None,
        "outputCostUsd": round(out_cost, 6) if price else None,
    }
print(json.dumps(summary, separators=(",", ":")))
PY
)"
  _session_usage_run_python "$script" "${1:-}"
}

# 正規化JSON（stdin）を人が読む表にする。
#
#   session_usage_render_table [まとめ方] [表示件数]
#
# まとめ方は `session`（既定）・`kind`・`repo`・`day`・`model`と、合計だけを1行で出す `oneline`
# （`scripts/inspect-session.sh`の見出し用）。**単位の畳み方を2か所に持たない**ためにここへ置く。
#
# **桁は文字数ではなく表示幅で揃える**（全角は2桁ぶんの幅を取るため。`fleet-status.sh`と同じ）。
session_usage_render_table() {
  local script
  script="$(
    cat <<'PY'
import json
import sys
import unicodedata

BY = sys.argv[1] if len(sys.argv) > 1 else "session"
try:
    LIMIT = int(sys.argv[2])
except (IndexError, ValueError):
    LIMIT = 20


def width(text):
    return sum(2 if unicodedata.east_asian_width(c) in ("W", "F") else 1 for c in text)


def pad(text, target):
    return text + " " * max(0, target - width(text))


def tokens(value):
    """トークン数は桁が大きいので単位で畳む（7桁の数字を並べても読めない）"""
    value = value or 0
    if value >= 1_000_000_000:
        return "{:.1f}G".format(value / 1_000_000_000)
    if value >= 1_000_000:
        return "{:.1f}M".format(value / 1_000_000)
    if value >= 1_000:
        return "{:.0f}k".format(value / 1_000)
    return str(value)


def usd(value):
    value = value or 0.0
    if value >= 100:
        return "${:,.0f}".format(value)
    if value >= 1:
        return "${:.2f}".format(value)
    return "${:.3f}".format(value)


try:
    data = json.load(sys.stdin)
except Exception:
    print("使用量を集計できませんでした。")
    raise SystemExit(0)

totals = data.get("totals") or {}
sessions = data.get("sessions") or []

if BY == "oneline":
    if totals.get("responses"):
        print(
            "{}応答 / 出力 {} / キャッシュ読出 {} / API換算 {}".format(
                totals["responses"],
                tokens(totals.get("output")),
                tokens(totals.get("cacheRead")),
                usd(totals.get("costUsd")),
            )
        )
    raise SystemExit(0)


def session_label(row):
    repository = row.get("repository") or "?"
    issue = row.get("issue")
    return "{}#{}".format(repository, issue) if issue else repository


def group(rows, key_of, label_of):
    buckets = {}
    for row in rows:
        key = key_of(row)
        bucket = buckets.setdefault(
            key,
            {"label": label_of(row), "count": 0, "responses": 0, "output": 0, "cacheRead": 0, "contextTokens": 0, "costUsd": 0.0},
        )
        bucket["count"] += 1
        for field in ("responses", "output", "cacheRead", "contextTokens"):
            bucket[field] += row.get(field) or 0
        bucket["costUsd"] += row.get("costUsd") or 0.0
    return list(buckets.values())


if BY == "session":
    header = ["種別", "対象", "応答", "出力", "ｷｬｯｼｭ読出", "平均文脈", "API換算"]
    rows = [
        [
            row.get("kindLabel") or "?",
            session_label(row),
            str(row.get("responses") or 0),
            tokens(row.get("output")),
            tokens(row.get("cacheRead")),
            tokens(row.get("avgContext")),
            usd(row.get("costUsd")),
        ]
        for row in sessions
    ]
    caption = "セッション別（多い順）"
else:
    if BY == "kind":
        buckets = group(sessions, lambda r: r.get("kind"), lambda r: r.get("kindLabel") or "?")
        first = "種別"
    elif BY == "repo":
        buckets = group(sessions, lambda r: r.get("repository"), lambda r: r.get("repository") or "?")
        first = "リポジトリ"
    elif BY == "day":
        buckets = [
            {
                "label": row.get("date") or "?",
                "count": 0,
                "responses": row.get("responses") or 0,
                "output": row.get("output") or 0,
                "cacheRead": row.get("cacheRead") or 0,
                "contextTokens": row.get("contextTokens") or 0,
                "costUsd": row.get("costUsd") or 0.0,
            }
            for row in (data.get("byDay") or [])
        ]
        first = "日付"
    elif BY == "model":
        buckets = [
            {
                "label": row.get("model") or "?",
                "count": 0,
                "responses": row.get("responses") or 0,
                "output": row.get("output") or 0,
                "cacheRead": row.get("cacheRead") or 0,
                "contextTokens": row.get("contextTokens") or 0,
                "costUsd": row.get("costUsd") or 0.0,
            }
            for row in (data.get("byModel") or [])
        ]
        first = "モデル"
    else:
        print("不明なまとめ方です: {}".format(BY))
        raise SystemExit(0)

    # 日付だけは時系列で読むもので、多い順に並べ替えると意味が壊れる。
    if BY != "day":
        buckets.sort(key=lambda b: -b["costUsd"])
    header = [first, "セッション", "応答", "出力", "ｷｬｯｼｭ読出", "平均文脈", "API換算"]
    rows = [
        [
            bucket["label"],
            str(bucket["count"]) if bucket["count"] else "-",
            str(bucket["responses"]),
            tokens(bucket["output"]),
            tokens(bucket["cacheRead"]),
            tokens(round(bucket["contextTokens"] / bucket["responses"]) if bucket["responses"] else 0),
            usd(bucket["costUsd"]),
        ]
        for bucket in buckets
    ]
    caption = {"kind": "種別別", "repo": "リポジトリ別", "day": "日別", "model": "モデル別"}[BY]

out = []
hidden = 0
if LIMIT > 0 and len(rows) > LIMIT:
    hidden = len(rows) - LIMIT
    rows = rows[:LIMIT]

out.append("## {}（{}件）".format(caption, len(rows) + hidden))
if not rows:
    out.append("  （集計対象がありません）")
else:
    table = [header] + rows
    widths = [max(width(row[i]) for row in table) for i in range(len(header))]
    for row in table:
        out.append("  " + " ".join(pad(row[i], widths[i]) for i in range(len(header))).rstrip())
    if hidden:
        out.append("  …他{}件（--limit で増やせます）".format(hidden))

out.append("")
out.append(
    "合計: {}セッション / {}応答 / 出力 {} / キャッシュ読出 {} / API換算 {}".format(
        totals.get("sessions") or 0,
        totals.get("responses") or 0,
        tokens(totals.get("output")),
        tokens(totals.get("cacheRead")),
        usd(totals.get("costUsd")),
    )
)
out.append(
    "　（転記 {}件 / `message.id`で重複除去した行 {}件）".format(
        totals.get("transcripts") or 0, totals.get("duplicateRows") or 0
    )
)
unknown = data.get("unknownModels") or []
if unknown:
    out.append("　⚠ 単価表に無いモデルはAPI換算に含めていません: " + " / ".join(unknown))
out.append("")
out.append("※ API換算はサブスクの実費ではなく、規模を掴むための目安です。")

print("\n".join(out))
PY
  )"
  _session_usage_run_python "$script" "${1:-session}" "${2:-20}"
}

# 正規化JSON（stdin）を、issue-deckの受け口（`POST /api/dispatch/session-usage`）へ送る
# 本文に畳む。
#
#   session_usage_report_payload <ホスト名> [1本あたりの最大セッション数]
#
# **本文は1行1つのJSONとして出す**（NDJSON）。過去ぶんの埋め戻しでは1,000件を超えるため、
# 1回のPOSTへ全部載せるとVPS側で数十秒のupsertを1トランザクションで抱えることになる。
# 呼び出し側は行ごとに送る（受け口は「送られてきた行を上書きする」だけで、全件置換ではない）。
#
# **送るのは数値と分類だけ。** 転記のパスは手元で元ファイルを辿るために残すが、やり取りの
# 本文は集計の時点で読んでいない（このファイル冒頭の「作法」を参照）。
#
# **`sessionId`は転記のファイル名（Claude CodeのUUID。Geminiは行が持つ会話ID）。** issue-deck側はこれとホスト名で
# 一意にして上書きするため、走っている最中のセッションを何度送っても二重に積まれない。
#
# **期間で絞るのは呼び出し側の仕事**（`session_usage_transcripts`のしきい値）で、ここでは
# 渡された行をそのまま畳む。**転記単位の集計は常にその転記の全期間ぶんにしておくこと**——
# `session_usage_aggregate`へしきい値を渡すと行の中身が「期間内だけ」になり、上書きした
# 時点でそれ以前の消費が消える。
session_usage_report_payload() {
  local script
  script="$(
    cat <<'PY'
import json
import os
import sys
from datetime import datetime, timezone

HOST = sys.argv[1] if len(sys.argv) > 1 else ""
AGENT = sys.argv[3] if len(sys.argv) > 3 else "claude"
try:
    CHUNK = max(1, int(sys.argv[2]))
except (IndexError, ValueError):
    CHUNK = 200

data = json.load(sys.stdin)
sessions = []
for row in data.get("sessions") or []:
    transcript = row.get("transcript") or ""
    # Geminiはファイル名が全会話で同じなので、集計側が会話IDを`sessionId`で持たせる
    session_id = row.get("sessionId") or os.path.splitext(os.path.basename(transcript))[0]
    # 転記のパスからIDを取れないものは送らない（受け口が一意にできない）。
    if not session_id:
        continue
    # 時刻が1つも無いセッションは期間の絞り込みに載せられないので送らない。
    if not row.get("firstAt") or not row.get("lastAt"):
        continue
    # 自動修正の帰属先。持つ行だけに付ける
    attribution = {}
    if row.get("releaseRepository") and row.get("releaseSequence"):
        attribution = {
            "releaseRepository": row["releaseRepository"],
            "releaseSequence": row["releaseSequence"],
        }
    sessions.append(
        {
            **attribution,
            "sessionId": session_id,
            "agent": AGENT,
            "transcript": transcript,
            "kind": row.get("kind") or "other",
            "repository": row.get("repository"),
            "repositoryFullName": row.get("repositoryFullName"),
            "issue": row.get("issue"),
            "pr": row.get("pr"),
            "responses": row.get("responses") or 0,
            "input": row.get("input") or 0,
            "cacheCreate5m": row.get("cacheCreate5m") or 0,
            "cacheCreate1h": row.get("cacheCreate1h") or 0,
            "cacheRead": row.get("cacheRead") or 0,
            "output": row.get("output") or 0,
            "costUsd": row.get("costUsd") or 0.0,
            # 入力側・出力側の内訳（#2626）。**単価を知っているのはここだけ**なので、
            # 画面がトークン比で按分し直さずに済むよう金額のまま送る。
            "inputCostUsd": row.get("inputCostUsd"),
            "outputCostUsd": row.get("outputCostUsd"),
            # `costUsd`・`responses`のうちAPIクレジットの分（#6286）。Codexの行には無い
            "apiCreditCostUsd": row.get("apiCreditCostUsd"),
            "apiCreditResponses": row.get("apiCreditResponses"),
            # 計画/実装の内訳（#2646・#3169）。計画を1度も出していないセッションには無いので、
            # `.get`はNoneのまま送る（画面は「区分なし」として扱う）。
            "planCostUsd": row.get("planCostUsd"),
            "implementationCostUsd": row.get("implementationCostUsd"),
            # 実装の中の区分（#2779・#3064）。`調査 + 実装 + 検証 + 仕上げ = implementationCostUsd`で、
            # 境界を1つも拾えなかったセッションは4つともNone（画面は「フェーズ未集計」）。
            "researchCostUsd": row.get("researchCostUsd"),
            "codingCostUsd": row.get("codingCostUsd"),
            "verifyCostUsd": row.get("verifyCostUsd"),
            "wrapupCostUsd": row.get("wrapupCostUsd"),
            "models": row.get("models") or [],
            "effort": row.get("effort"),
            "startedAt": row.get("firstAt"),
            "endedAt": row.get("lastAt"),
        }
    )

# **チャンク化する前に終了時刻の新しい順へ並べ替える**（#2870）。呼び出し側
# （`report_session_usage`）はチャンクを先頭から順にPOSTし、途中の1件が失敗したら
# 残りを送らずに諦める（次の巡でまたやり直す設計）。転記を開く順（古い順・
# `session_usage_transcripts`）のままだと、埋め戻しのように送るチャンクが複数に
# 分かれる状況で、直近のセッションほど後ろのチャンクに回り、途中で詰まるたびに
# 一度も送られないまま取り残される。**この並べ替えは送信順だけの話で、集計側
# （`session_usage_aggregate`）が転記を読む順（重複除去の基準）はここでは変えない。**
#
# **#2870で実際に埋め戻しが完走しなかった主因は、この送信順ではなく
# `api_call`側で本文が長すぎて`curl`が起動できなかったこと（`E2BIG`）だった**
# （そちらは`scripts/subpc-dispatch-poller.sh`の`api_call`で直した）。この並べ替えは
# それとは独立に効く保険で、将来また何らかの理由でチャンクの途中が失敗しても、
# 新しいセッションだけは先に届くようにする。
sessions.sort(key=lambda s: s["endedAt"], reverse=True)

reported_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
# 送るものが無くても1行は出す。呼び出し側が「呼んだのに何も起きなかった」と
# 「送る対象が無かった」を区別できるようにするため。
for start in range(0, max(len(sessions), 1), CHUNK):
    json.dump(
        {
            "host": HOST,
            "reportedAt": reported_at,
            "sessions": sessions[start:start + CHUNK],
        },
        sys.stdout,
        ensure_ascii=False,
    )
    print()
PY
  )"
  _session_usage_run_python "$script" "${1:-}" "${2:-200}" "${3:-claude}"
}
