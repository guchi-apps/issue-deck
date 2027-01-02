#!/usr/bin/env bash
# 起動するセッションのシステムプロンプトへ足す共通の指示。出力言語（#1395）・公開リポジトリへ
# 書かない情報（#6215）・PR作成の明示指示（#3752）。
#
# scripts/run-issue-session.sh・start-reviewer.sh・start-remote-session.sh から source する。
# このファイル自体は実行せず、source して使う。
#
# ## なぜ起動フラグで渡すか
#
# 「日本語で書く」という指示は、これまでコミットメッセージ・PR・Issueコメントといった**成果物**に
# ついてしかプロンプトへ書かれていなかった。エージェントの応答本文・提示する計画・TODO・ツール
# 実行時の説明といった「画面に出る文章」を日本語にしていたのは、個人設定（`~/.claude/CLAUDE.md`。
# 実体は guchi-apps/claude-config のsymlink）の1行だけで、次の穴があった。
#
# - メインPC・サブPCで同期が遅れていると効かない（lib/personal-config-sync.sh は警告するだけ）
# - リポジトリ側の規約として保証が無く、対象リポジトリのCLAUDE.md次第になる
#
# サブPCのローカルセッションは、対象リポジトリを問わず run-issue-session.sh を通る（契約マーカーを
# 宣言しているリポジトリ以外は generic-start-issue.sh 経由で同じスクリプトを共有する。
# docs/multi-agent/generic-launcher.md）。ここでシステムプロンプトへ足せば、個人設定の同期状態にも
# 対象リポジトリにも依存せず効く。
#
# `--settings`（フックの注入）と同じく、**このスクリプトから起こしたセッションにだけ適用される**。
# 手元の対話セッションの挙動は変わらない。
#
# ## 止めないこと
#
# `--append-system-prompt` を解釈しないClaude Codeへ渡すと起動ごと失敗するため、`--help` に
# フラグがあるときだけ付ける。無ければ情報行を出して素通りする（プロンプト本文側にも同じ趣旨の
# 「## 出力言語」の節があり、そちらで受ける）。

# 出力言語の指示文。**プロンプト本文（scripts/prompts/・.github/prompts/ の「## 出力言語」）と
# 同じ内容を保つ。** 片方だけ変えると、経路によって指示が食い違う。
AGENT_LANGUAGE_SYSTEM_PROMPT="出力言語は日本語です。ユーザーの目に触れる文章はすべて日本語で書いてください。応答本文・作業の要約・TODO・提示する計画・ツール実行時の説明・コミットメッセージ・PRのタイトルと本文・Issueコメントを含みます。コード・識別子・ファイルパス・コマンド・設定値・ログやエラーメッセージの引用は原文（英語）のままで構いません。"

# 公開リポジトリへ書き手の勤務先・業務の情報を書かせないための指示文（#6215）。
# 検知（docs/privacy-guard.md）は投稿後になるため、書く前に止める。**伏せたい語そのものは書かず、
# 種類で示す**（このファイルは公開される）。出力言語と同じく、プロンプト本文の
# 「## 公開リポジトリへ書かない情報」と同じ内容を保つ（scripts/agent-system-prompt.test.mjs）。
AGENT_PRIVACY_SYSTEM_PROMPT="公開リポジトリへ出る文章には、書き手の勤務先・業務内容・扱う商品やサービス・取引先・勤務地・職種など、書き手の仕事や個人を推測できる情報を書かないでください。対象はIssue・コメント・PRのタイトルと本文・コミットメッセージ・コード・テストデータ・docs/・知見メモです。会話・Issue本文・メモリ・連携サービスで知った内容も同じです。必要なら一般的な言い方に置き換え、例やテストデータは架空のものにします。公開かどうか分からないときは公開として扱います。差分やPR本文をレビューしていて見つけた場合は指摘し、指摘でも該当の語は引用せず、場所と種類だけを書きます。"

# PR作成が起動プロンプトで明示指示済みであることの指示文（#3752）。
#
# 個人設定（`~/.claude/CLAUDE.md`）の「明示的な指示があるまでPRを作らない」が、プロンプトの
# 「PRを作成する」より優先され、PR未作成のまま止まって盤面に出なくなる事象があった。
# 言語指示とは違い**全ての役に付けてよい文面ではない**（レビュー・統合エージェントのマージ、
# PRを人の指示で作るリポジトリ、PRを作らない横断質問・手作業）ため、専用の関数に分け、
# 実装セッション（run-issue-session.sh）が条件を満たすときだけ呼ぶ。
# 自分のPRを直すための担当ブランチへの`origin/develop`取り込みだけは`agent-own-branch.sh merge-develop`
# 経由で許可し（#6893）、それ以外の`git pull`・`main`/`develop`への直接マージ・`gh pr merge`は対象外のまま。
AGENT_PR_SYSTEM_PROMPT="このセッションの起動プロンプトが、コミット・push・\`gh pr create\`によるPull Requestの作成についての明示的な指示です。個人設定の「明示的な指示があるまでPRを作らない」より優先し、確認を待たずにPR作成まで進めてください。自分のPRを直すための、担当ブランチへの\`origin/develop\`の取り込みも、指示を待たずに決まった入口（起動プロンプトに記載の\`agent-own-branch.sh merge-develop\`）から実行できます（競合したときは自動で中止して元に戻るため、今までどおりの扱いにします）。それ以外の\`git pull\`・素の\`git merge\`・\`main\`や\`develop\`への直接マージ・\`gh pr merge\`によるPRのマージは対象外で、従来どおり指示があるまで実行しません。PRの本文は\`gh pr create … --body-file - <<'EOF'\`のヒアドキュメントで渡してください（\`--body\`への直書きは行頭\`#\`の見出しのせいで許可規則が当たらず、拒否されやすいため）。"

# 呼び出し側の CLAUDE_EXTRA_ARGS 配列の `--append-system-prompt` へ文面を足す。
# **フラグは1本にまとめる。** 2回渡すと後勝ちで、先に渡した指示が消える（#6215。2.1.346で確認）。
append_system_prompt_text() {
  local text="$1" i
  for ((i = 0; i < ${#CLAUDE_EXTRA_ARGS[@]}; i++)); do
    if [[ "${CLAUDE_EXTRA_ARGS[$i]}" == "--append-system-prompt" ]]; then
      CLAUDE_EXTRA_ARGS[i + 1]+=$'\n\n'"$text"
      return 0
    fi
  done
  CLAUDE_EXTRA_ARGS+=(--append-system-prompt "$text")
}

# 呼び出し側の CLAUDE_EXTRA_ARGS 配列へ PR作成の指示を追記する。未対応時は素通りする
# （起動プロンプト本文の「責務」節にも同じ趣旨を置いている）。戻り値は常に0。
append_pr_system_prompt() {
  local log_prefix="${1:-}"

  if ! claude --help 2>/dev/null | grep -q -- "--append-system-prompt"; then
    echo "${log_prefix}情報: このClaude Codeは --append-system-prompt に未対応のため、PR作成の指示はプロンプト本文のみで行います。" >&2
    return 0
  fi

  append_system_prompt_text "$AGENT_PR_SYSTEM_PROMPT"
  return 0
}

# 呼び出し側の CLAUDE_EXTRA_ARGS 配列へ出力言語の指示を追記する。
# 第1引数はログの接頭辞（例: "#123: "）。省略可。戻り値は常に0（`set -e` で呼び出し側を落とさない）。
append_language_system_prompt() {
  local log_prefix="${1:-}"

  if ! claude --help 2>/dev/null | grep -q -- "--append-system-prompt"; then
    echo "${log_prefix}情報: このClaude Codeは --append-system-prompt に未対応のため、出力言語の指定はプロンプト本文のみで行います。" >&2
    return 0
  fi

  append_system_prompt_text "$AGENT_LANGUAGE_SYSTEM_PROMPT"
  return 0
}

# 公開情報の指示（#6215）を追記する。引数と戻り値は append_language_system_prompt と同じ。
append_privacy_system_prompt() {
  local log_prefix="${1:-}"

  if ! claude --help 2>/dev/null | grep -q -- "--append-system-prompt"; then
    echo "${log_prefix}情報: このClaude Codeは --append-system-prompt に未対応のため、公開情報の指示はプロンプト本文のみで行います。" >&2
    return 0
  fi

  append_system_prompt_text "$AGENT_PRIVACY_SYSTEM_PROMPT"
  return 0
}
