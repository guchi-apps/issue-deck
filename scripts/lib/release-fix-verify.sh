# shellcheck shell=bash
# 公開の自動修正を取り込む前の、テストと型チェック（#6715）。`scripts/run-release-fix.sh`が読む。
#
# **実行するのは、外部の文章を読んだエージェントが書き換えたコード。** そのためコミットの中身だけを
# 別の場所へ展開し、`bwrap`で隔離して動かす（ネットワーク・ホーム・環境変数を渡さない。クローンの
# `node_modules`は読み取り専用）。隔離できないホストでは実行せず、従来どおりCIに任せる。
#
# 失敗は修正前のコミットと突き合わせ、**修正で増えたぶんだけ**を返す。隔離環境や`node_modules`の
# 古さが原因の失敗は両方で起きるので残らない。

RELEASE_FIX_VERIFY_TIMEOUT_SECONDS="${ISSUE_DECK_RELEASE_FIX_VERIFY_TIMEOUT_SECONDS:-900}"
_RELEASE_FIX_VERIFY_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# release_fix_sandbox <展開先> <node_modules> <コマンド...>: 隔離してコマンドを実行する
release_fix_sandbox() {
  local dir="$1" modules="$2" node node_root etc client cache
  shift 2
  node="$(node -p process.execPath)" || return 125
  node_root="$(dirname "$(dirname "$node")")"
  local args=(--die-with-parent --new-session --unshare-all --clearenv
    --ro-bind /usr /usr --ro-bind-try /bin /bin --ro-bind-try /sbin /sbin
    --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64
    --dev /dev --proc /proc --tmpfs /tmp --tmpfs "$HOME")
  for etc in passwd group nsswitch.conf alternatives ssl ld.so.cache; do
    args+=(--ro-bind-try "/etc/$etc" "/etc/$etc")
  done
  # nodeが`/usr`の外（版管理ツールの置き場など）にあるときだけ足す
  [[ "$node_root" == /usr* ]] || args+=(--ro-bind "$node_root" "$node_root")
  args+=(--bind "$dir" "$dir" --ro-bind "$modules" "$dir/node_modules")
  # viteは設定の一時ファイルと結果の控えを`node_modules`へ書く。読み取り専用のままだとESM形式の設定が
  # 起動に失敗するので、書き込み先だけを使い捨てにする（結び付け先は先に作っておく。#6727）
  for cache in .vite .vite-temp; do
    mkdir -p "$modules/$cache" 2>/dev/null || true
    [[ -d "$modules/$cache" ]] && args+=(--tmpfs "$dir/node_modules/$cache")
  done
  # Prismaのクライアントはクローンのものが古いことがあるので、展開先ごとの置き場へ生成して重ねる
  for client in "$modules"/.prisma "$modules"/.pnpm/@prisma+client*/node_modules/.prisma; do
    [[ -d "$client" && -d "$dir.prisma" ]] && args+=(--bind "$dir.prisma" "$dir/node_modules/${client#"$modules"/}")
  done
  args+=(--chdir "$dir" --setenv CHECKPOINT_DISABLE 1
    --setenv PATH "$(dirname "$node"):/usr/bin:/bin" --setenv HOME "$HOME" --setenv CI true)
  bash "$_RELEASE_FIX_VERIFY_LIB/heavy-command.sh" \
    timeout -k 30 "$RELEASE_FIX_VERIFY_TIMEOUT_SECONDS" bwrap "${args[@]}" -- "$@"
}

# release_fix_export <worktree> <コミット> <展開先>: 元のリポジトリから切り離して展開する
release_fix_export() {
  mkdir -p "$3" &&
    git -C "$1" archive "$2" | tar -x -C "$3" &&
    # リポジトリ内であることを前提にするテストのために、展開先だけのgitを作る
    git -C "$3" init --quiet &&
    git -C "$3" -c core.hooksPath=/dev/null add -A &&
    git -C "$3" -c core.hooksPath=/dev/null -c user.name=verify -c user.email=verify@example.com commit --quiet -m verify
}

# release_fix_prepare <展開先> <node_modules>: 実行の前に要る生成物を作る
release_fix_prepare() {
  [[ -x "$2/.bin/prisma" && -f "$1/prisma/schema.prisma" ]] || return 0
  if ! mkdir -p "$1.prisma" || ! release_fix_sandbox "$1" "$2" "$1/node_modules/.bin/prisma" generate >"$1.prisma.log" 2>&1; then
    touch "$1.prisma-failed"
    echo "warning: Prisma Clientの生成に失敗しました（詳細: $1.prisma.log）" >&2
  fi
}

# release_fix_failures <展開先> <node_modules> <出力先> [テストファイル...]
# 失敗を1行1件（`test <ファイル> > <テスト名>`・`type <エラー>`）で出力先へ書き、詳細は`<出力先>.log`へ残す。
# テストファイルを指定したときはそのテストだけを実行する。どちらも実行できなければ1。
# 流すはずなのに実行できなかったものは`RELEASE_FIX_MISSED`（`type`・`test`）に残す
release_fix_failures() {
  local dir="$1" modules="$2" out="$3" ran=0 rc report done_kind=""
  shift 3
  RELEASE_FIX_MISSED=""
  : >"$out"
  : >"$out.log"
  if (($# == 0)) && [[ -x "$modules/.bin/tsc" && -f "$dir/tsconfig.json" ]]; then
    rc=125
    if [[ ! -f "$dir.prisma-failed" ]]; then
      rc=0
      release_fix_sandbox "$dir" "$modules" "$dir/node_modules/.bin/tsc" --noEmit --pretty false >"$out.tsc" 2>&1 || rc=$?
    fi
    # 0＝型エラーなし、1・2＝型エラーあり。それ以外（打ち切り・起動失敗）は判定に使わない
    if ((rc <= 2)) && { ((rc == 0)) || grep -q 'error TS' "$out.tsc"; }; then
      ran=1
      done_kind+=" type"
      # 行番号は修正で動くので、突き合わせから外す
      sed -n 's/^\(.*\)([0-9]*,[0-9]*): \(error TS.*\)$/type \1: \2/p' "$out.tsc" | awk -v dir="$dir" '{ while ((i = index($0, dir)) > 0) $0 = substr($0, 1, i-1) "<展開先>" substr($0, i+length(dir)); print }' >>"$out"
      cat "$out.tsc" >>"$out.log"
    fi
    [[ "$done_kind" == *type* ]] || RELEASE_FIX_MISSED+=" type"
  fi
  if [[ -x "$modules/.bin/vitest" ]]; then
    report="$dir/.release-fix-vitest.json"
    rm -f "$report"
    rc=0
    release_fix_sandbox "$dir" "$modules" "$dir/node_modules/.bin/vitest" run \
      --reporter=json --outputFile="$report" "$@" >"$out.vitest" 2>&1 || rc=$?
    # 報告は隔離した側が書く。リンクや壊れた内容は読まない
    if ((rc <= 1)) && [[ -f "$report" && ! -L "$report" ]] &&
      jq -r --arg dir "$dir/" '.testResults[]
        | (.name | ltrimstr($dir)) as $file
        | [.assertionResults[] | select(.status == "failed")] as $failed
        | if ($failed | length) > 0 then $failed[] | "test \($file) > \(.fullName)"
          elif .status == "failed" then "test \($file) > (読み込みに失敗)"
          else empty end' "$report" >>"$out" 2>/dev/null; then
      ran=1
      done_kind+=" test"
      jq -r '.testResults[] | .name as $f | (.message // empty), (.assertionResults[] | select(.status == "failed")
        | "\($f): \(.fullName)\n\(.failureMessages | join("\n"))")' "$report" >>"$out.log" 2>/dev/null || true
    fi
    [[ "$done_kind" == *test* ]] || RELEASE_FIX_MISSED+=" test"
  fi
  sort -u -o "$out" "$out"
  ((ran))
}

# release_fix_skipped <種類...>: 実行できなかったものの呼び名
release_fix_skipped() {
  case "$*" in
    *type*test* | *test*type*) echo "テストと型チェック" ;;
    *type*) echo "型チェック" ;;
    *test*) echo "テスト" ;;
  esac
}

# release_fix_verify <worktree> <修正前のコミット> <クローン> <作業ディレクトリ> [取り込んだコミット]
# 0＝増えた失敗なし（流すものが無いときを含む）、1＝増えた（`<作業ディレクトリ>/verify/new.txt`と`head.txt.log`）、
# 2＝増えた失敗は無いが、実行できなかったものがある（`RELEASE_FIX_SKIPPED`に呼び名）。
# 競合の解消では取り込んだ側も「修正前」に数える（そちらに元からある失敗は、修正で増えたものではない）
release_fix_verify() {
  local worktree="$1" base="$2" modules="$3/node_modules" work="$4/verify" other="${5:-}" missed commit name kind
  RELEASE_FIX_SKIPPED=""
  [[ -x "$modules/.bin/vitest" || -x "$modules/.bin/tsc" ]] || return 0
  RELEASE_FIX_SKIPPED="テストと型チェック"
  command -v bwrap >/dev/null 2>&1 || return 2
  rm -rf "$work"
  mkdir -p "$work"
  release_fix_export "$worktree" HEAD "$work/head" || return 2
  release_fix_prepare "$work/head" "$modules"
  if ! release_fix_failures "$work/head" "$modules" "$work/head.txt"; then
    [[ ! -f "$work/head.prisma-failed" ]] || RELEASE_FIX_SKIPPED="型チェック（Prisma Clientの生成に失敗）"
    return 2
  fi
  missed="$RELEASE_FIX_MISSED"
  cp "$work/head.txt" "$work/new.txt"
  for commit in "$base" $other; do
    [[ -s "$work/new.txt" ]] || break
    name="base-${commit:0:12}"
    release_fix_export "$worktree" "$commit" "$work/$name" || return 2
    release_fix_prepare "$work/$name" "$modules"
    if ! release_fix_failures "$work/$name" "$modules" "$work/$name.txt"; then
      [[ ! -f "$work/$name.prisma-failed" ]] || RELEASE_FIX_SKIPPED="型チェック（Prisma Clientの生成に失敗）"
      return 2
    fi
    comm -23 "$work/new.txt" "$work/$name.txt" >"$work/rest.txt"
    # 修正前で実行できなかった種類は突き合わせられないので、数えずに「実行できていない」扱いにする
    for kind in $RELEASE_FIX_MISSED; do
      sed -i.bak "/^$kind /d" "$work/rest.txt"
      missed+=" $kind"
    done
    mv "$work/rest.txt" "$work/new.txt"
  done
  RELEASE_FIX_SKIPPED="$(release_fix_skipped "$missed")"
  if [[ "$missed" == *type* ]] && compgen -G "$work/*.prisma-failed" >/dev/null; then
    RELEASE_FIX_SKIPPED+="（Prisma Clientの生成に失敗）"
  fi
  if [[ ! -s "$work/new.txt" ]]; then
    [[ -z "$RELEASE_FIX_SKIPPED" ]] || return 2
    return 0
  fi

  # たまたま落ちただけのテストを外すため、失敗したファイルをもう一度流して再現したものだけを残す
  local files=() file
  while IFS= read -r file; do files+=("$file"); done < <(sed -n 's/^test \(.*\) > .*$/\1/p' "$work/new.txt" | sort -u)
  if ((${#files[@]})) && release_fix_failures "$work/head" "$modules" "$work/again.txt" "${files[@]}"; then
    {
      grep '^type ' "$work/new.txt" || true
      comm -12 <(grep '^test ' "$work/new.txt" || true) "$work/again.txt"
    } >"$work/confirmed.txt"
    mv "$work/confirmed.txt" "$work/new.txt"
  fi
  [[ -s "$work/new.txt" ]] && return 1
  [[ -z "$RELEASE_FIX_SKIPPED" ]] || return 2
}
