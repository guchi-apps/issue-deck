#!/usr/bin/env bash
# 1リポジトリぶんの「不足しているcallerを追加するPR」を作る（#1948・#1475）。
#
# propagate-repair-workflows.yml から1リポジトリずつ呼ばれる。配るのは
# claude-conflict-resolve.yml / claude-ci-fix.yml / claude-pr-repair.yml の自動修復3種と、
# develop向けPRの自動マージ可否を判定する claude-review-develop.yml、その「要修正」を直す
# claude-review-fix.yml（#3363）、
# 本番デプロイの一時的な失敗を1回だけ再実行する deploy-retry.yml（#2134）、
# 新方式の公開の版上げ release-flow-version.yml（#5919）で、
# **どれを配るかは呼び出し元（issue-deckの画面）が決めて渡す**（ここで再検知すると画面の
# 表示と実際の対象がずれる。propagate-workflow-tag.sh と同じ方針）。
#
# **タグ配布（propagate-workflow-tag.sh）と違い、自動マージはしない。** 配るのは新しい
# ワークフローファイルそのもので、`@workflows/vN`の機械的な置換とは別物のため、
# 各リポジトリでPRを確認してマージする。
#
# **このスクリプトは1リポジトリの失敗で全体を止めない前提で書かれている。** 呼び出し元が
# 戻り値を見て件数を数えるため、失敗時は非0で返すこと。
set -uo pipefail

REPO="$1"        # owner/repo
WORKFLOWS="$2"   # 配るファイル名（空白区切り。例: "claude-ci-fix.yml claude-pr-repair.yml"）
SOURCE_REPO="$3" # 共有ワークフローの提供元（guchi-apps/issue-deck）

# 雛形はこのリポジトリ（issue-deck）のチェックアウトから読む
TEMPLATE_DIR="$(cd "$(dirname "$0")/../templates/callers" && pwd)"

# `with:` に写す入力。**写す先の再利用ワークフローが宣言している名前だけ**にする。
# 宣言されていない入力を渡すとワークフローの読み込み自体が失敗する。写すのは
# `__WITH_INPUTS__`を持つ雛形（自動修復3種）だけで、claude-review-develop.yml は
# これらの入力を宣言していないため写さない。
COPIED_INPUTS="runtime-setup|package-manager|node-version"

# 参照元。ここから uses: のタグと with: の値を写す
SOURCE_CALLER=""
# src/lib/workflow-tags.ts の REPAIR_WORKFLOW_SOURCES と同じ順序。
SOURCE_CANDIDATES="claude-issue-dispatch.yml claude-ci-fix.yml claude-conflict-resolve.yml claude-pr-repair.yml claude-review-fix.yml"

fail() {
  echo "  $1" >&2
  exit 1
}

# **`gh api`は失敗時もエラーJSONを標準出力へ出す。** `2>/dev/null`だけでは変数へJSONが入り、
# 「取得できた」と誤って扱う。終了コードを見て、失敗なら何も返さない。
api() {
  local out
  out="$(gh api "$@" 2>/dev/null)" || return 1
  printf '%s' "$out"
}

DEFAULT_BRANCH="$(gh api "repos/$REPO" --jq .default_branch 2>/dev/null)" \
  || fail "リポジトリ情報を取得できません"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

git clone --quiet --depth 1 --branch "$DEFAULT_BRANCH" "https://x-access-token:${GH_TOKEN}@github.com/$REPO.git" "$WORK/repo" \
  || fail "cloneに失敗しました"

cd "$WORK/repo" || fail "作業ディレクトリへ移動できません"

# **参照元が無ければ配らない。** タグも with: の値も写せず、既定値だけの caller を置くと
# ランタイムの用意が合わずに失敗する（例: pnpmのリポジトリへnpmの既定値を置く）。
for CANDIDATE in $SOURCE_CANDIDATES; do
  if [ -f ".github/workflows/$CANDIDATE" ]; then
    SOURCE_CALLER=".github/workflows/$CANDIDATE"
    break
  fi
done
[ -n "$SOURCE_CALLER" ] || fail "設定を引き継ぐ修復callerがありません。issue-deckの設定＞フリート運用の「初回設定が必要」から導入Issueを作ってください"

TAG="$(grep -oE '^\s*uses:.*@workflows/v[0-9]+' "$SOURCE_CALLER" | grep -oE 'workflows/v[0-9]+' | head -1)"
[ -n "$TAG" ] || fail "$SOURCE_CALLER が共有ワークフローのタグを参照していません"

# 版上げcaller（release-flow-version.yml）の参照タグ。**他のcallerと違い、参照元のタグをそのまま
# 使わない**（#5938）。本体の reusable-release-flow-version.yml は v57 で入ったため、それより古い
# タグを指すと、存在しない本体を呼ぶcallerになる。しかも参照元の先頭にある旧Issue caller
# （claude-issue-dispatch.yml）はタグ配布の対象外（propagate-workflow-tag.sh）で古いタグのまま
# 残るので、タグ配布が上げるcallerの中の最大の版を使う。
VERSION_MIN_TAG=57

version_caller_tag() {
  local file
  for file in .github/workflows/*.yml; do
    grep -q 'reusable-issue-dispatch\.yml' "$file" && continue
    grep -E '^\s*uses:.*@workflows/v[0-9]+' "$file"
  done | grep -oE '@workflows/v[0-9]+' | grep -oE '[0-9]+$' | sort -n | tail -1
  return 0 # 該当が無いときは空を返す
}

# CIのワークフローファイル。名前とジョブ名の両方をここから取る。
# **CRLFのリポジトリがある**（asset-manager）。`tr -d '\r'`で落とさないと、名前の末尾に
# CRが残ったまま雛形へ差し込まれ、購読先・必須チェック名として一致しなくなる。
CI_FILE=""
for CANDIDATE in .github/workflows/ci.yml .github/workflows/test.yml; do
  [ -f "$CANDIDATE" ] && { CI_FILE="$CANDIDATE"; break; }
done

# CIワークフローの名前。workflow_run は**ワークフローの名前**で購読するため、実物から取る
# （`CI`固定にすると、名前が違うリポジトリでは黙って発火しないまま残る）。
CI_WORKFLOW=""
if [ -n "$CI_FILE" ]; then
  CI_WORKFLOW="$(tr -d '\r' < "$CI_FILE" | grep -m1 -E '^name:' | sed -E 's/^name:[[:space:]]*//; s/^["'"'"']//; s/["'"'"']$//')"
fi
# 見つからない場合も配る（自動検知は効かないが、issue-deckの画面のボタンからは起動できる）
[ -n "$CI_WORKFLOW" ] || CI_WORKFLOW="CI"
case "$CI_WORKFLOW" in
  *'"'*) fail "CIワークフロー名に\"が含まれています: $CI_WORKFLOW" ;;
esac

# 参照元から写す with: の行（インデントごとそのまま使う）
WITH_INPUTS="$WORK/with-inputs.txt"
grep -E "^      ($COPIED_INPUTS):" "$SOURCE_CALLER" > "$WITH_INPUTS"

# 本番デプロイのワークフロー名。`deploy-retry.yml`の`workflow_run`の購読先に使う（#2134）。
# CIと同じく**ワークフローの名前**で購読するため、実物から取る。CRLFのリポジトリがあるので
# ここでも `tr -d '\r'` を通す。
DEPLOY_WORKFLOW=""
if [ -f .github/workflows/deploy.yml ]; then
  DEPLOY_WORKFLOW="$(tr -d '\r' < .github/workflows/deploy.yml | grep -m1 -E '^name:' | sed -E 's/^name:[[:space:]]*//; s/^["'"'"']//; s/["'"'"']$//')"
fi
case "$DEPLOY_WORKFLOW" in
  *'"'*) fail "デプロイワークフロー名に\"が含まれています: $DEPLOY_WORKFLOW" ;;
esac

# deploy-retry callerの`app-name`に渡すアプリ名。リポジトリ名をそのまま使う
APP_NAME="${REPO#*/}"

# 公開の版上げcaller（release-flow-version.yml。#5919）の版の設定。package.json があれば雛形の
# 既定値のまま、無くて version.json があればそれを指す
VERSION_INPUTS="$WORK/version-inputs.txt"
: > "$VERSION_INPUTS"
if [ ! -f package.json ] && [ -f version.json ]; then
  # package.json が無いと既定の npm version は使えないため、version.json を書き換えるコマンドも指す
  {
    echo "      version-file: version.json"
    echo "      bump-command: \"jq --arg v \\\"\$NEW_VERSION\\\" '.version = \$v' version.json > version.json.tmp && mv version.json.tmp version.json\""
  } > "$VERSION_INPUTS"
fi

# 壊れた版上げcallerに書かれた版の設定（version-file・version-query・bump-command）を取り出す。
# 作り直しで独自の値が既定値へ戻らないようにする。複数行の値は、深いインデントの続きの行も写す
existing_version_inputs() {
  tr -d '\r' < "$1" | awk '
    /^      (version-file|version-query|bump-command):/ { keep = 1; if ($0 !~ /__[A-Z0-9_]+__/) print; else keep = 0; next }
    keep && /^        / { print; next }
    { keep = 0 }
  '
}

# 雛形の marker を含む行を、ファイルの中身（インデント込みの行の並び）で置き換える。
# **中身が空なら marker の行を消すだけ**にする（写す値が無いリポジトリでも雛形を壊さない）。
# 以前の`awk 'FNR == NR …' 中身 雛形`は、中身が空だと雛形の側を中身として飲み込み、空ファイルを出していた
insert_block() {
  local marker="$1" block="$2" template="$3"
  awk -v marker="$marker" -v blockfile="$block" '
    BEGIN { while ((getline line < blockfile) > 0) text = text line "\n" }
    $0 ~ marker { printf "%s", text; next }
    { print }
  ' "$template"
}

# 生成したcallerに、雛形の置換し損ないが残っていないかを確かめる（#2330）。
#
# **配る前に落とす。** `guchi-apps/asset-manager`のCIワークフローはCRLFで、名前の抽出が
# `CI\r`を返した時期があった。それを`__CI_WORKFLOW__`へ差し込んだcallerは
# `workflows: - "CI\r"`という閉じないYAMLになり、GitHubがワークフローとして読めないまま
# 配られた。以後developへpushするたび即失敗するrunが作られ、30回連続で失敗通知だけが
# 飛んでいた（配布した側もされた側も気づく手掛かりが無かった）。
#
# 見るのは`brokenRepairWorkflows`（src/lib/workflow-tags.ts）と同じ2つ。**片方だけ直すと、
# 画面が「壊れている」と出し続けるのに配布は素通りする**ので、条件は必ず揃えること。
validate_generated() {
  local path="$1"

  if LC_ALL=C grep -q $'\r' "$path"; then
    return 1
  fi
  if LC_ALL=C grep -qE '__[A-Z0-9_]+__' "$path"; then
    return 1
  fi
  return 0
}

CREATED=""
REPAIRED=""
VERSION_TAG_USED=""
for FILE in $WORKFLOWS; do
  FILE_TAG="$TAG"
  case "$FILE" in
    claude-ci-fix.yml | claude-conflict-resolve.yml | claude-pr-repair.yml | claude-review-develop.yml | claude-review-fix.yml) ;;
    release-flow-version.yml)
      # 版ファイルが分からないリポジトリへ配ると、版上げで公開が止まる
      EXISTING_INPUTS=""
      if [ -f ".github/workflows/$FILE" ]; then
        EXISTING_INPUTS="$(existing_version_inputs ".github/workflows/$FILE")"
      fi
      if [ -n "$EXISTING_INPUTS" ]; then
        printf '%s\n' "$EXISTING_INPUTS" > "$VERSION_INPUTS"
      elif [ ! -f package.json ] && [ ! -f version.json ]; then
        echo "  版ファイル（package.json・version.json）がありません。スキップします"
        continue
      fi
      VERSION_NUMBER="$(version_caller_tag)"
      if [ -z "$VERSION_NUMBER" ] || [ "$VERSION_NUMBER" -lt "$VERSION_MIN_TAG" ]; then
        echo "  ::warning::$REPO: 参照タグが workflows/v$VERSION_MIN_TAG 未満のため $FILE は配れません。先に参照タグを配ってください"
        continue
      fi
      FILE_TAG="workflows/v$VERSION_NUMBER"
      ;;
    deploy-retry.yml)
      # **購読先の名前が取れないなら配らない。** 既定値で埋めると、名前の違うリポジトリで
      # 「置いてあるのに一度も発火しない」ワークフローが残り、そのことに誰も気づけない。
      if [ -z "$DEPLOY_WORKFLOW" ]; then
        echo "  deploy.yml のワークフロー名を取得できません。スキップします"
        continue
      fi
      ;;
    *)
      echo "  $FILE は配布対象外です。スキップします"
      continue
      ;;
  esac

  # 既にあるものは基本そのまま。**ただし壊れているなら作り直す**（#2330）。
  # 無条件にスキップしていたため、読めないYAMLのまま配られたcallerを直す経路が
  # どこにも無く、押しても直らない状態が続いていた。
  TARGET=".github/workflows/$FILE"
  REBUILD=false
  if [ -f "$TARGET" ]; then
    if validate_generated "$TARGET"; then
      echo "  $FILE は既にあります。スキップします"
      continue
    fi
    echo "  $FILE は壊れています。作り直します"
    REBUILD=true
  fi

  # 写す値が要る雛形のときだけ、参照元から取れているかを確かめる。
  # claude-review-develop.yml は写さないため、取れていなくても配れる。
  if grep -q '__WITH_INPUTS__' "$TEMPLATE_DIR/$FILE" && [ ! -s "$WITH_INPUTS" ]; then
    fail "$SOURCE_CALLER から写せる with: の値がありません"
  fi

  # 雛形の __WITH_INPUTS__・__VERSION_INPUTS__ の行を、写した with: の行へ置き換える（他の行はそのまま）
  insert_block '__WITH_INPUTS__' "$WITH_INPUTS" "$TEMPLATE_DIR/$FILE" > "$WORK/stage.yml" \
    || fail "$FILE の生成に失敗しました"
  insert_block '__VERSION_INPUTS__' "$VERSION_INPUTS" "$WORK/stage.yml" \
    | sed -e "s|__TAG__|$FILE_TAG|g" -e "s|__CI_WORKFLOW__|$CI_WORKFLOW|g" \
          -e "s|__DEPLOY_WORKFLOW__|$DEPLOY_WORKFLOW|g" -e "s|__APP_NAME__|$APP_NAME|g" > "$TARGET" \
    || fail "$FILE の生成に失敗しました"

  # **壊れたものを配らない。** ここで落としておかないと、直しに来た配布が
  # 同じ壊れ方のファイルを作り直して置くだけになる（#2330）。
  validate_generated "$TARGET" \
    || fail "$FILE の生成結果に制御文字か未展開のプレースホルダが残っています"

  if [ "$REBUILD" = "true" ]; then
    REPAIRED="$REPAIRED $FILE"
  else
    CREATED="$CREATED $FILE"
  fi
  if [ "$FILE" = "release-flow-version.yml" ]; then
    VERSION_TAG_USED="$FILE_TAG"
  fi
done

CREATED="${CREATED# }"
REPAIRED="${REPAIRED# }"

if [ -z "$(git status --porcelain)" ]; then
  echo "  追加するワークフローがありません。スキップします"
  exit 0
fi

# ---------------------------------------------------------------------------
# claude-review-develop.yml を配るときは、配布先の**前提が揃っているかを確かめる**（#1475）。
#
# **`develop`のブランチ保護（必須ステータスチェック）が無いと自動マージは成立しない。**
# 保護が無いPRは判定の時点で「既にマージ可能」なので`gh pr merge --auto`が断られ、
# auto-merge-fallbackが毎回`00.check-user`を付けるだけで終わる（実測で未配布12リポジトリ
# すべてに保護が無かった）。同じ保護は公開の版上げPRの`--auto`にも効く。
#
# **ここでは設定を変えない。** `WORKFLOW_PAT`は Contents / Issues / Pull requests / Actions /
# Workflows / Metadata だけで、**Administration を持たない**（docs/organization-migration.md）。
# `PATCH /repos/{repo}`（allow_auto_merge）もブランチ保護APIも Administration: write が要る。
# 実際、`propagate-workflow-tag.sh`は配布のたびに`allow_auto_merge=true`を`|| true`付きで
# 試しているが、タグ配布PRが何度もマージされたリポジトリを含む12件中8件が今も`false`のまま
# だった——**失敗が握り潰されて一度も表に出ていなかった。** 同じ形を増やさず、
# 揃っていなければ警告し、PR本文へ残す。設定はユーザーが`scripts/setup-develop-auto-merge.sh`
# で一度だけ行う。
#
# 保護の有無は`branches/develop`の`protected`で見る。`branches/develop/protection`は
# 必須チェック名まで返す代わりに Administration が要り、このトークンでは読めない。
# ---------------------------------------------------------------------------
PREREQ_NOTE=""
PREREQ_MISSING=false

add_note() {
  PREREQ_NOTE="${PREREQ_NOTE}${PREREQ_NOTE:+$'\n'}- $1"
}

check_auto_merge_prerequisites() {
  local allow protected

  allow="$(api "repos/$REPO" --jq '.allow_auto_merge')"
  if [ "$allow" = "true" ]; then
    add_note '`Allow auto-merge`: 有効'
  else
    PREREQ_MISSING=true
    echo "  ::warning::$REPO: Allow auto-merge が無効です。このままでは自動マージは効きません"
    add_note '`Allow auto-merge`: **無効**。有効にするまで自動マージは効かない'
  fi

  protected="$(api "repos/$REPO/branches/develop" --jq '.protected')"
  if [ "$protected" = "true" ]; then
    add_note '`develop`のブランチ保護: あり'
  else
    PREREQ_MISSING=true
    echo "  ::warning::$REPO: develop にブランチ保護がありません。このままでは自動マージは効きません"
    add_note '`develop`のブランチ保護: **なし**。必須ステータスチェックが無いPRは`gh pr merge --auto`が「既にマージ可能」として断られ、毎回`00.check-user`が付くだけになる'
  fi

  if [ "$PREREQ_MISSING" = "true" ]; then
    add_note "**このPRをマージする前に、$SOURCE_REPO の\`scripts/setup-develop-auto-merge.sh\`で前提を揃えること**（org ownerの権限が要るため、ワークフローからは実行できない）"
  fi
}

case " $CREATED $REPAIRED " in
  *" claude-review-develop.yml "*) check_auto_merge_prerequisites ;;
esac

[ -n "$PREREQ_NOTE" ] || PREREQ_NOTE="- （このPRに関係するリポジトリ設定はありません）"

# ブランチ名は固定。`issue-*`ではないため、配布先の issue-labels.yml（push on issue-*）は動かない
BRANCH="repair-workflows"

git checkout --quiet -b "$BRANCH" || fail "ブランチを作成できません"
git add -A

# 「追加」と「作り直し」は別の行にする。作り直しは**既にあるファイルを上書きする**ので、
# 何が置き換わったのかがコミットとPRから読めないと後から追えない（#2330）。
# **コマンド置換は末尾の改行を落とす。** 使う側（PR本文・コミットメッセージ）で改行を足すこと
CHANGE_LINES="$(printf '追加: %s\n作り直し: %s' "${CREATED:-（なし）}" "${REPAIRED:-（なし）}")"

COMMIT_MESSAGE="$(printf '不足しているワークフローを追加する\n\n自動修復（claude-ci-fix・claude-conflict-resolve・claude-pr-repair）はissue-deckの画面から\nworkflow_dispatchで起動するため、callerが無いリポジトリでは押しても起動しない。\nclaude-review-develop はdevelop向けPRの自動マージ可否を判定する唯一の経路で、\n無いリポジトリでは低リスクPRも含めて全て手動マージになる。\n参照タグとwith:の値は 既存の修復caller（旧Issue callerが残る場合はそちら）から写している。\n\n置かれてはいるがYAMLとして読めないcallerは作り直す（制御文字・未展開のプレースホルダ）。\n\n%s' "$CHANGE_LINES")"
git commit --quiet -m "$COMMIT_MESSAGE" || fail "コミットに失敗しました"

# ブランチ名が固定のため、前回マージされずに閉じたPRの残骸が残っていることがある。
# **中身は毎回このスクリプトが作り直すもの**なので上書きしてよい（propagate-workflow-tag.sh と
# 同じ理由・同じ手順。単一ブランチcloneでは素の --force-with-lease が使えない）。
if ! git push --quiet -u origin "$BRANCH"; then
  git fetch --quiet --depth 1 origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" \
    || fail "pushに失敗しました（残っているブランチも取得できません）"

  REMOTE_SHA="$(git rev-parse "refs/remotes/origin/$BRANCH")" || fail "pushに失敗しました"
  git push --quiet --force-with-lease="$BRANCH:$REMOTE_SHA" -u origin "$BRANCH" \
    || fail "pushに失敗しました"
fi

TAG_NOTE=""
if [ -n "$VERSION_TAG_USED" ]; then
  TAG_NOTE="（release-flow-version.yml は \`$VERSION_TAG_USED\`）"
fi

PR_BODY="$(printf '## 実装内容\n\nこのリポジトリに置かれていなかったワークフロー（caller）を追加し、置かれてはいるが\nYAMLとして読めなくなっていたものを雛形から作り直した。\n\n%s\n参照タグ: `%s`（既存callerから継承）%s\nCIワークフロー名: `%s`（`workflow_run` の購読先）\n\n`with:` の `runtime-setup`・`package-manager`・`node-version` は 既存caller\nから写している（自動修復の3種のみ。`claude-review-develop.yml` はこれらの入力を宣言して\nいないため写していない）。**`verify-commands`・`build-env` は入っていない**（リポジトリごとに\n違うため）。検証を強くしたい場合は、%s 本体の同名ファイルを参考に後から足す。\n\n### 自動マージの前提（`claude-review-develop.yml`を含む場合）\n\n%s\n\n## 確認方法\n\n- このPRのCIが成功すること\n- マージ後、Actionsの一覧に追加したワークフローが出ること\n- issue-deckの画面で、詰まっているPRの「PRを自動修正」が\n  エラーにならずに起動すること（`workflow_dispatch` の受け口はデフォルトブランチの定義から\n  解決されるため、**マージするまでは起動できない**）\n- `claude-review-develop.yml` を含む場合: マージ後の次のdevelop向けPRで `Claude Code Review`\n  が走り、低リスクPRなら `00.check-user` が付かずに自動マージされること\n\n## 注意点\n\n- **`workflow_run` はワークフローの名前で購読する。** このリポジトリのCIの名前が `%s` から\n  変わったら、このファイルも直す（黙って発火しなくなる）。`deploy-retry.yml` を含む場合は\n  本番デプロイの名前（`%s`）も同じ扱い\n- **`claude-review-fix.yml` は `claude-review-develop.yml` の名前（`Claude Code Review (develop向けPR)`）で\n  購読する。** レビューのワークフロー名を変えたら、こちらも直す\n- **`deploy-retry.yml` が再実行するのは `build`・`deploy` ジョブの失敗だけ。** このリポジトリの\n  `deploy.yml` のジョブ名が違う場合は、`with:` に `retryable-jobs` を足して合わせる\n  （合っていないジョブだけが失敗したときは、安全側に倒れて再実行しない）\n- **`claude-review-develop.yml` の自動マージには `develop` のブランチ保護が要る。** 保護が\n  無いと `gh pr merge --auto` が「既にマージ可能」として断られ、毎回 `00.check-user` が付く\n  だけで終わる（上の「自動マージの前提」を参照）\n- **`release-flow-version.yml` の `version-file`・`version-query`・`bump-command` を\n  確かめる。** 版上げは依存をインストールせずに動くので、`bump-command` が依存を読むスクリプトを\n  呼ぶ場合は、初めて公開するときに確かめる\n- **自動マージしない。** 新しいワークフローの追加はGitHub Actionsの変更にあたるため、\n  内容を確認して手でマージする\n- **作り直したファイルは中身が雛形へ戻る。** このリポジトリだけで足していた `verify-commands`・\n  `build-env` などがあれば、マージ前に差分を見て入れ直すこと\n\n---\n\n%s の画面から一括作成されたPRです（対応Issueは作成していない）。\n' "$CHANGE_LINES" "$TAG" "$TAG_NOTE" "$CI_WORKFLOW" "$SOURCE_REPO" "$PREREQ_NOTE" "$CI_WORKFLOW" "$DEPLOY_WORKFLOW" "$SOURCE_REPO")"

PR_URL="$(gh pr create --repo "$REPO" --base "$DEFAULT_BRANCH" --head "$BRANCH" \
  --title "不足しているワークフローを追加する" \
  --body "$PR_BODY" 2>/dev/null)" \
  || fail "PRの作成に失敗しました"

echo "  作成しました: $PR_URL"
