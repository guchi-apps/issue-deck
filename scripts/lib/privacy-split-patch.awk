# 1コミットぶんの`git log -p`の出力（形式は`src/lib/privacy/git-log.ts`）を、照合の受け口の
# 上限に収まるようファイルの区切りで分ける（#6218）。
#
#   LC_ALL=C awk -v dir=<出力先> -v max=<1区切りの目安バイト数> -f このファイル <patch>
#
# 出力は<dir>/00000から。コミットメッセージは最初の区切りにだけ入れる（2つ目以降にも入れると
# 同じ該当を重ねて数える）。1ファイルの差分だけでmaxを超える場合は、そのファイル単独の区切りになる。
function flush() {
  if (section == "") return
  if (size > 0 && size + length(section) > max) { close(out); part++; size = 0 }
  out = sprintf("%s/%05d", dir, part)
  if (size == 0) {
    if (part == 0) printf "%s", header > out
    else printf "\001%s\n\002\n", sha > out
  }
  printf "%s", section > out
  size += length(section)
  section = ""
}
/^diff --/ { flush(); in_diff = 1 }
{
  if (in_diff) {
    section = section $0 "\n"
  } else {
    header = header $0 "\n"
    if (sha == "") sha = substr($0, 2)
  }
}
END { flush() }
