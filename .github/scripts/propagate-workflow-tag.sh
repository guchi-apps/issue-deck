#!/usr/bin/env bash
# 1リポジトリぶんの「参照タグを上げるPR」を作る（#1173）。
#
# propagate-workflow-tag.yml から1リポジトリずつ呼ばれる。手作業でv11・v12を配ったときの
# 手順（clone → ブランチ作成 → sed → commit → push → PR作成）をそのまま移したもの。
#
# **このスクリプトは1リポジトリの失敗で全体を止めない前提で書かれている。** 呼び出し元が
# 戻り値を見て件数を数えるため、失敗時は非0で返すこと。
#
# **廃止した旧リリースcaller（`release-develop-to-main.yml`）は、タグを上げずに削除する**（#6551）。
# 呼び先の`reusable-release-develop-to-main.yml`は削除した（#6587）ので、消した後のタグへ上げると
# `startup_failure`になる。判定はファイル名ではなく`uses:`の参照先で行う。
#
# `AUTO_MERGE=true`（既定）のときはIssueを作らず、PRを作ってマージまで進める（#1602）。
# 書き換えるのは`@workflows/vN`と`prompts-ref`の置換と、callerへの`id-token: write`の追加（#6622）だけで、配るタグ自体は
# issue-deck側で人の確認を通してから切っているため、ここに人の操作を挟んでも判断材料は
# 増えない。**Issueを作らないのは、マージ後に人が閉じるだけのIssueが配布のたびに
# リポジトリ数ぶん残るため。**
set -uo pipefail

REPO="$1"          # owner/repo
TAG="$2"           # workflows/vN
SOURCE_REPO="$3"   # 共有ワークフローの提供元（guchi-apps/issue-deck）

# 呼び出し元（propagate-workflow-tag.yml）が環境変数で渡す。単体で叩いたときは自動マージしない
AUTO_MERGE="${AUTO_MERGE:-false}"

fail() {
  echo "  $1" >&2
  exit 1
}

DEFAULT_BRANCH="$(gh api "repos/$REPO" --jq .default_branch 2>/dev/null)" \
  || fail "リポジトリ情報を取得できません"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

git clone --quiet --depth 1 --branch "$DEFAULT_BRANCH" "https://x-access-token:${GH_TOKEN}@github.com/$REPO.git" "$WORK/repo" \
  || fail "cloneに失敗しました"

cd "$WORK/repo" || fail "作業ディレクトリへ移動できません"

# 既にすべて目的のタグを指しているなら何もしない。空のPRを作らないため
if ! grep -rlE '@workflows/v[0-9]+' .github/workflows/ >/dev/null 2>&1; then
  echo "  共有ワークフローを参照していません。スキップします"
  exit 0
fi
RETIRED_USES='^[[:space:]]*uses:.*/reusable-release-develop-to-main\.yml@'
if ! grep -rhoE "@workflows/v[0-9]+|prompts-ref: workflows/v[0-9]+" .github/workflows/ \
  | grep -qv "${TAG#workflows/}\$" \
  && ! grep -rqE "$RETIRED_USES" .github/workflows/; then
  echo "  既に $TAG です。スキップします"
  exit 0
fi

BEFORE="$(grep -rhoE '@workflows/v[0-9]+' .github/workflows/ | sort -u | tr '\n' ' ')"

# **uses: と prompts-ref を必ず同時に書き換える。** 片方だけ上げると、新しいワークフローで
# 古いプロンプトが使われる（#1158 で ${PACKAGE_MANAGER} を足した際に実際に問題になる形）。
for FILE in .github/workflows/*.yml; do
  if grep -qE '^[[:space:]]*uses:.*/reusable-release-develop-to-main\.yml@' "$FILE"; then
    rm -- "$FILE"
    continue
  fi
  grep -q '@workflows/v' "$FILE" || continue
  # 廃止済みの実装callerは旧タグのまま残す。撤去は各リポジトリの変更で行う。
  grep -q 'reusable-issue-dispatch.yml' "$FILE" && continue
  sed -i \
    -e "s|@workflows/v[0-9]\+|@$TAG|g" \
    -e "s|prompts-ref: workflows/v[0-9]\+|prompts-ref: $TAG|g" \
    "$FILE"
  # issue-labels・sync-secretsの呼び先は短期の値の発行に`id-token: write`を要求する（#6622）。
  # callerが付与しないと起動に失敗するため、タグと同じコミットで足す
  if grep -qE 'uses:.*/reusable-(issue-labels|sync-secrets)\.yml@' "$FILE"; then
    python3 -I - "$FILE" <<'PY' || fail "id-token: write を追加できません: $FILE"
import re, sys
path = sys.argv[1]
parts = re.split(r"(?m)^(?=  [A-Za-z0-9_-]+:[ \t]*$)", open(path).read())
for index, part in enumerate(parts):
    if not re.search(r"(?m)^    uses:.*/reusable-(issue-labels|sync-secrets)\.yml@", part):
        continue
    if re.search(r"(?m)^      id-token:[ \t]*write", part):
        continue
    # `id-token: none`など別の値が既にあるときは、キーを重複させず置き換える
    parts[index], count = re.subn(r"(?m)^      id-token:[^\n]*$", "      id-token: write", part, count=1)
    if count == 1:
        continue
    parts[index], count = re.subn(r"(?m)^    permissions:[ \t]*\n","    permissions:\n      id-token: write\n", part, count=1)
    if count != 1:
        sys.exit("permissionsがありません")
open(path, "w").write("".join(parts))
PY
  fi
done

if [ -z "$(git status --porcelain)" ]; then
  echo "  変更がありません。スキップします"
  exit 0
fi

CHANGED="$(git diff --name-only | sed 's|.github/workflows/||' | tr '\n' ' ')"

if [ "$AUTO_MERGE" = "true" ]; then
  # Issueを作らないぶん、ブランチ名にタグを入れて何のブランチかを分かるようにする。
  # `issue-*`ではないため、配布先の`issue-labels.yml`（push on issue-*）は動かない
  ISSUE_NUMBER=""
  BRANCH="workflow-tag/${TAG#workflows/}"
else
  ISSUE_BODY="$(cat <<EOF
共有ワークフローの参照タグを **\`$TAG\`** へ上げる。

issue-deck 側の改善は、**各リポジトリの参照タグを上げるまで反映されない。** 上げ忘れても
何も起きないため気づけない（実際 \`workflows/v10\` は1リポジトリにしか配られていなかった）。

## 変更対象

$CHANGED

現在の参照: $BEFORE

## 注意点

\`uses:\` と \`prompts-ref\` は必ず同じ値にする。片方だけ上げると、新しいワークフローで
古いプロンプトが使われる。

廃止した旧リリースcaller（\`release-develop-to-main.yml\`）がある場合は、削除する。
\`issue-labels\`・\`sync-secrets\`のcallerには、短期の値の発行に要る \`id-token: write\` を足す。

**GitHub Actions の変更のため、自動マージ不可カテゴリに該当する。**

---

$SOURCE_REPO の画面から一括作成されたIssueです。
EOF
)"

  ISSUE_URL="$(gh issue create --repo "$REPO" \
    --title "共有ワークフローの参照を$TAGへ上げる" \
    --body "$ISSUE_BODY" 2>/dev/null)" || fail "Issueの作成に失敗しました"

  ISSUE_NUMBER="${ISSUE_URL##*/}"
  BRANCH="issue-$ISSUE_NUMBER"
fi

git checkout --quiet -b "$BRANCH" || fail "ブランチを作成できません"
git add -A

if [ -n "$ISSUE_NUMBER" ]; then
  COMMIT_TRAILER="$(printf '\n#%s\n' "$ISSUE_NUMBER")"
else
  COMMIT_TRAILER=""
fi

COMMIT_MESSAGE="$(printf '共有ワークフローの参照を%sへ上げる\n\nissue-deck側の改善は、各リポジトリの参照タグを上げるまで反映されない。\nuses: と prompts-ref は必ず同じ値にする（片方だけ上げると新しいワークフローで\n古いプロンプトが使われる）。\n廃止した旧リリースcaller（release-develop-to-main.yml）は削除する。\n%s' "$TAG" "$COMMIT_TRAILER")"
git commit --quiet -m "$COMMIT_MESSAGE" || fail "コミットに失敗しました"

# 自動マージのブランチ名はタグごとに固定のため、前回マージされずに閉じたPRの残骸が
# 残っていることがある。**中身は毎回このスクリプトが作り直すもの**なので上書きしてよい。
#
# **上書きには期待値の明示が要る。** cloneは`--depth 1 --branch "$DEFAULT_BRANCH"`の
# 単一ブランチcloneで、このブランチの追跡refを持たない。素の`--force-with-lease`は
# 追跡refを比較対象にするため`stale info`で断られ、追跡refを手で作っても
# remoteのfetch refspecの対象外なので同じく断られる（実測）。いま見えているリモートの
# 値を期待値として渡すことで、「取得してから今までに動いていないこと」だけを担保して押す。
if ! git push --quiet -u origin "$BRANCH"; then
  git fetch --quiet --depth 1 origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" \
    || fail "pushに失敗しました（残っているブランチも取得できません）"

  REMOTE_SHA="$(git rev-parse "refs/remotes/origin/$BRANCH")" || fail "pushに失敗しました"
  git push --quiet --force-with-lease="$BRANCH:$REMOTE_SHA" -u origin "$BRANCH" \
    || fail "pushに失敗しました"
fi

if [ -n "$ISSUE_NUMBER" ]; then
  PR_BODY="$(printf '## 対応Issue\n\n#%s\n\n## 実装内容\n\n参照タグを **`%s`** へ上げた。**`uses:` と `prompts-ref` を同じ値にしてある。** 廃止した旧リリースcaller（`release-develop-to-main.yml`）があれば削除した。`issue-labels`・`sync-secrets`のcallerには`id-token: write`を足した。\n\n変更対象: %s\n変更前の参照: %s\n\n## 確認方法\n\nこのPRの Actions で `labels / wip-on-push` が成功すること。\n\n## 注意点\n\n**このPRは自動マージしない設定で作成された。** 内容を確認して手でマージする。\n\n---\n\n%s の画面から一括作成されたPRです。\n' "$ISSUE_NUMBER" "$TAG" "$CHANGED" "$BEFORE" "$SOURCE_REPO")"
else
  PR_BODY="$(printf '## 実装内容\n\n参照タグを **`%s`** へ上げた。**`uses:` と `prompts-ref` を同じ値にしてある。** 廃止した旧リリースcaller（`release-develop-to-main.yml`）があれば削除した。\n\n変更対象: %s\n変更前の参照: %s\n\n## 確認方法\n\nこのPRの Actions が成功すること。\n\n## 注意点\n\n**このPRはCIの通過後に自動マージされる。** 変更は `@workflows/vN` と `prompts-ref` の\n置換と、廃止した旧リリースcallerの削除、callerへの`id-token: write`の追加だけで、配るタグ自体は %s 側で確認済みのもの。\n\n---\n\n%s の画面から一括作成されたPRです（対応Issueは作成していない）。\n' "$TAG" "$CHANGED" "$BEFORE" "$SOURCE_REPO" "$SOURCE_REPO")"
fi

PR_URL="$(gh pr create --repo "$REPO" --base "$DEFAULT_BRANCH" --head "$BRANCH" \
  --title "共有ワークフローの参照を$TAGへ上げる" \
  --body "$PR_BODY" 2>/dev/null)" \
  || fail "PRの作成に失敗しました"

echo "  作成しました: $PR_URL"

if [ "$AUTO_MERGE" != "true" ]; then
  exit 0
fi

# **自動マージの予約を優先する。** 必須チェックを持つリポジトリではCIの成功後にマージされる。
# 予約にはリポジトリ側で auto-merge が有効になっている必要があるため、まず有効化を試みる
# （権限が無ければ黙って次へ進む）。
#
# **この有効化は現状ほぼ必ず失敗する（#1475）。** `WORKFLOW_PAT`は Administration を
# 持たないため`PATCH /repos/{repo}`が通らない。実測でも、この行を何度も通った
# リポジトリを含む12件が`allow_auto_merge=false`のままだった。**失敗が見えないまま
# 何週間も残っていた**ので、有効化は`scripts/setup-develop-auto-merge.sh`（org ownerの
# `gh`で一度だけ実行する）へ寄せた。ここは権限が付いたときに効くよう残してあるだけで、
# 通らなくても下の平マージへ落ちるため配布自体は成立する。
gh api -X PATCH "repos/$REPO" -F allow_auto_merge=true >/dev/null 2>&1 || true

if gh pr merge "$PR_URL" --squash --delete-branch --auto >/dev/null 2>&1; then
  echo "  自動マージを予約しました"
elif gh pr merge "$PR_URL" --squash --delete-branch >/dev/null 2>&1; then
  # 必須チェックが無いリポジトリでは予約が「既にマージ可能」として断られる。その場で通す
  echo "  マージしました"
else
  # ここで失敗してもPRは残っている。人がマージすれば従来と同じ結果になるため、
  # スクリプト自体は成功として返す（1件の失敗で残りの配布を止めない）
  echo "::warning::$REPO: 自動マージできませんでした。PRを残します: $PR_URL"
fi
