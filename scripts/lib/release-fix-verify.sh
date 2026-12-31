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
  local dir="$1" modules="$2" node node_root etc client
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
  # Prismaのクライアントはクローンのものが古いことがあるので、展開先ごとの置き場へ生成して重ねる
  for client in "$modules"/.pnpm/@prisma+client*/node_modules/.prisma; do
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

# release_fix_prepare <展開先> <node_modules>: 実行の前に要る生成物を作る。失敗しても続ける（両方で同じ形になる）
release_fix_prepare() {
  [[ -x "$2/.bin/prisma" && -f "$1/prisma/schema.prisma" ]] || return 0
  mkdir -p "$1.prisma"
  release_fix_sandbox "$1" "$2" "$1/node_modules/.bin/prisma" generate >/dev/null 2>&1 || true
}

# release_fix_failures <展開先> <node_modules> <出力先> [テストファイル...]
# 失敗を1行1件（`test <ファイル> > <テスト名>`・`type <エラー>`）で出力先へ書き、詳細は`<出力先>.log`へ残す。
# テストファイルを指定したときはそのテストだけを実行する。どちらも実行できなければ1
release_fix_failures() {
  local dir="$1" modules="$2" out="$3" ran=0 rc report
  shift 3
  : >"$out"
  : >"$out.log"
  if (($# == 0)) && [[ -x "$modules/.bin/tsc" && -f "$dir/tsconfig.json" ]]; then
    rc=0
    release_fix_sandbox "$dir" "$modules" "$dir/node_modules/.bin/tsc" --noEmit --pretty false >"$out.tsc" 2>&1 || rc=$?
    # 0＝型エラーなし、1・2＝型エラーあり。それ以外（打ち切り・起動失敗）は判定に使わない
    if ((rc <= 2)) && { ((rc == 0)) || grep -q 'error TS' "$out.tsc"; }; then
      ran=1
      # 行番号は修正で動くので、突き合わせから外す
      sed -n 's/^\(.*\)([0-9]*,[0-9]*): \(error TS.*\)$/type \1: \2/p' "$out.tsc" >>"$out"
      cat "$out.tsc" >>"$out.log"
    fi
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
      jq -r '.testResults[] | .name as $f | (.message // empty), (.assertionResults[] | select(.status == "failed")
        | "\($f): \(.fullName)\n\(.failureMessages | join("\n"))")' "$report" >>"$out.log" 2>/dev/null || true
    fi
  fi
  sort -u -o "$out" "$out"
  ((ran))
}

# release_fix_verify <worktree> <修正前のコミット> <クローン> <作業ディレクトリ>
# 0＝増えた失敗なし（流すものが無いときを含む）、1＝増えた（`<作業ディレクトリ>/verify/new.txt`と`head.txt.log`）、2＝実行できなかった
release_fix_verify() {
  local worktree="$1" base="$2" modules="$3/node_modules" work="$4/verify"
  [[ -x "$modules/.bin/vitest" || -x "$modules/.bin/tsc" ]] || return 0
  command -v bwrap >/dev/null 2>&1 || return 2
  rm -rf "$work"
  mkdir -p "$work"
  release_fix_export "$worktree" HEAD "$work/head" || return 2
  release_fix_prepare "$work/head" "$modules"
  release_fix_failures "$work/head" "$modules" "$work/head.txt" || return 2
  [[ -s "$work/head.txt" ]] || return 0
  release_fix_export "$worktree" "$base" "$work/base" || return 2
  release_fix_prepare "$work/base" "$modules"
  release_fix_failures "$work/base" "$modules" "$work/base.txt" || return 2
  comm -23 "$work/head.txt" "$work/base.txt" >"$work/new.txt"
  [[ -s "$work/new.txt" ]] || return 0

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
  [[ ! -s "$work/new.txt" ]]
}
