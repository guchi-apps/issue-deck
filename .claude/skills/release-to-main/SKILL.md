---
name: release-to-main
description: issue-deckでdevelopの内容をmainへ公開する手順。通常は公開画面の「公開する」を使う。手で行う場合のバージョン番号の更新（package.json）、developブランチ保護（CI必須のためフィーチャーブランチ+PR経由が必要）、squash mergeによる祖先切れの回避（マージコミット必須）、develop→mainのPRがCLAUDE.mdの自動マージ不可カテゴリに該当する運用を定める。「developをmainへリリースして」「develop→mainのPRを作って」「バージョンを上げてmainに反映して」といったタスクでは必ず参照する。
---

# develop→mainの公開（issue-deck）

**通常はissue-deckの画面の「公開する」を押す**（版上げ・main向けPR・マージ・本番反映の確認まで進む。
[docs/multi-agent/release.md](../../../docs/multi-agent/release.md)「公開フロー」）。エージェントが
代わりに押したり、リリースPRを手で作ったりしない。

以下は公開フローが使えない障害のときに、ユーザーから明示的に頼まれた場合だけの手順。

## 手で公開する場合

1. `package.json`の`version`を上げる変更を、フィーチャーブランチからdevelop向けPRで反映する
   （developへは直接pushできない。自己マージしない）
2. 反映後のdevelopのSHAから固定ブランチ`release-main/vX.Y.Z`を作り、main向けPRを作る。
   **headを`develop`にしない**（PR作成後のdevelopへの変更まで一緒にmainへ出るため。#2117）
3. PR本文の`## 対象issue`へ`- #<番号> <タイトル>`を列挙する（マージ時にissueを`Done`にする材料）
4. **develop→mainのマージは自動マージ不可カテゴリ。** ユーザーに**GitHubの画面で**マージしてもらう
   （`release-main/*`はIssueDeckの画面のマージ操作が旧方式として409で拒み、PRを閉じるよう返す）

## マージ方式は「マージコミット」を使う（squash mergeは厳禁）

**重要**: develop→mainのPRを**squash mergeでマージすると、developとmainの祖先のつながりが切れる**。

### 何が起きるか

squash mergeすると、mainの新しいコミットはdevelopのどのコミットとも親子関係を持たない単独コミットになる。次にdevelop→mainのPRを作ると、gitが計算する共通祖先（merge-base）が実際より大きく過去に遡ってしまい、**両ブランチで内容が同一のファイルでも3-way mergeが見かけ上コンフリクトする**。

この問題は実際に2回発生している。

- PR #56（v0.4.0, squash merge）→ PR #86（v0.5.0）でコンフリクト発生 → PR #87で祖先を修復
- PR #86（v0.5.0, squash merge）→ PR #90（v0.5.1）でコンフリクト再発 → PR #91で再修復

### 対処法（祖先の再修復）

もし見かけ上のコンフリクトが発生したら、以下の手順で内容を変えずに祖先のつながりだけを修復する。

```bash
git checkout -b sync-main-ancestry-N origin/develop
git merge -s ours origin/main -m "mainの履歴をdevelopに合流させ、祖先のつながりを修復する。"
git push -u origin sync-main-ancestry-N
gh pr create --base develop --head sync-main-ancestry-N --title "mainとdevelopの祖先のつながりを修復する"
```

- マージ前に`git diff origin/main origin/develop`で実質差分がないこと（＝mainに独自変更がないこと）を必ず確認する
- このPR自体はファイル差分ゼロになるはずなので、diffがあれば別途調査する
- **このPRも含め、developへのマージ・develop→mainのマージは常にマージコミット方式で行う**（GitHubのマージボタンで「Create a merge commit」を選ぶ。「Squash and merge」は選ばない）
