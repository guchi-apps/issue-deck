#!/usr/bin/env bash
# DeepSeekのレビューに使わせる、読み取り専用のgit（#6290。docs/deepseek.md）。
#
#   bash deepseek-read-git.sh grep [-i|-F|-w|-l] <パターン> [-- <パス>...]
#   bash deepseek-read-git.sh ls-files [-- <パス>...]
#   bash deepseek-read-git.sh log|show [-p|--stat|--oneline|--name-only|--name-status|-n <件数>] [<rev>...] [-- <パス>...]
#
# **`Bash(git grep:*)`のような前方一致の許可は使わない。** 後ろのオプションを制限できず、
# `git grep -O<コマンド>`は任意のコマンドを実行し、`git log`・`git show`の`--output`はファイルを書ける。
# ここに挙げたオプションだけを通し、それ以外の`-`始まりは断る。追跡ファイル以外は読めない。
set -euo pipefail

die() {
  echo "Error: $*" >&2
  exit 2
}

sub="${1:-}"
[[ $# -gt 0 ]] && shift
opts=()
values=()
paths=()

case "$sub" in
  grep)
    pattern=""
    have_pattern=0
    regex=-E
    while [[ $# -gt 0 ]]; do
      case "$1" in
        -i | -w | -l | -n) opts+=("$1"); shift ;;
        -E) shift ;;
        -F) regex=-F; shift ;;
        -e)
          [[ $# -ge 2 && "$have_pattern" -eq 0 ]] || die "-e の指定が不正です"
          pattern="$2"; have_pattern=1; shift 2
          ;;
        --) shift; paths+=("$@"); break ;;
        -*) die "使えないオプションです: $1" ;;
        *)
          if [[ "$have_pattern" -eq 0 ]]; then
            pattern="$1"; have_pattern=1
          else
            paths+=("$1")
          fi
          shift
          ;;
      esac
    done
    [[ "$have_pattern" -eq 1 ]] || die "パターンがありません"
    exec git --no-pager grep -n -I "$regex" ${opts[@]+"${opts[@]}"} -e "$pattern" -- ${paths[@]+"${paths[@]}"}
    ;;
  ls-files)
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --) shift; paths+=("$@"); break ;;
        -*) die "使えないオプションです: $1" ;;
        *) paths+=("$1"); shift ;;
      esac
    done
    exec git --no-pager ls-files -- ${paths[@]+"${paths[@]}"}
    ;;
  log | show)
    while [[ $# -gt 0 ]]; do
      case "$1" in
        -p | --patch | --stat | --oneline | --name-only | --name-status) opts+=("$1"); shift ;;
        -n)
          [[ $# -ge 2 && "$2" =~ ^[0-9]+$ ]] || die "-n の指定が不正です"
          opts+=(-n "$2"); shift 2
          ;;
        --) shift; paths+=("$@"); break ;;
        -*)
          [[ "$1" =~ ^(-|-n|--max-count=)[0-9]+$ ]] || die "使えないオプションです: $1"
          opts+=("$1"); shift
          ;;
        *) values+=("$1"); shift ;;
      esac
    done
    exec git --no-pager "$sub" --no-ext-diff --no-textconv ${opts[@]+"${opts[@]}"} \
      ${values[@]+"${values[@]}"} -- ${paths[@]+"${paths[@]}"}
    ;;
  *) die "使えるのは grep・ls-files・log・show だけです" ;;
esac
