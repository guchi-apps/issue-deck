/**
 * 立ち上げで作るリポジトリへ最初にコミットするワークフローの雛形（#2247）。
 *
 * **雛形の正をissue-deck内に置く。** `uses:`のタグ（`workflows/vN`）と`prompts-ref`を
 * 揃え続ける必要があり、タグを切るのも配るのもissue-deck側だから
 * （`.github/templates/callers/`の既存の雛形と同じ理由）。
 *
 * **ただし`.github/templates/`には置けない。** 本番の配布物（`deploy.yml`の`tar`）に
 * `.github/`は入らないため、実行中のNext.jsサーバーからは読めない。ここをTypeScriptの
 * モジュールにしてあるのはそのためで、ビルド成果物へそのまま入る。
 *
 * **`${{ ... }}` はテンプレートリテラルの補間と衝突する。** YAMLへ出したいものは
 * `\${{ ... }}` と書く（`$` をエスケープする）。
 */

import { newAppKindProfile, publicUrlFor, type NewAppSpec } from "@/lib/new-app/spec";

/** callerが参照する共有ワークフローの提供元。 */
const SHARED_WORKFLOW_REPOSITORY = "guchi-apps/issue-deck";

/** Node系の雛形で使うNodeのメジャーバージョン。CIと実装ステップで同じ値を使う。 */
export const SCAFFOLD_NODE_VERSION = "24";

/** CIワークフローの`name:`。**変えないこと**（後述のcallerがこの名前で購読する）。 */
export const SCAFFOLD_CI_WORKFLOW_NAME = "CI";

function reusable(file: string, tag: string): string {
  return `${SHARED_WORKFLOW_REPOSITORY}/.github/workflows/${file}@${tag}`;
}

/** `.github/workflows/issue-labels.yml` */
export function issueLabelsCaller(spec: NewAppSpec, tag: string): string {
  return `name: Issue Labels

# Issueの進捗（Project Status）の状態遷移をイベント駆動で保証するワークフローの、
# ${spec.repositoryName}側のトリガー定義。
#
# ジョブ本体はguchi-apps/issue-deckのreusable-issue-labels.ymlにあり、ここでは\`uses:\`で参照する
# だけにしている。呼ばれる側でも\`github\`コンテキストは呼び出し元（このリポジトリ）のものになる
# ため、ジョブ定義側に${spec.repositoryName}固有の書き換えは不要。
#
# **このファイルはissue-deckの画面の「新規アプリを立ち上げる」が置いた雛形である**
# （guchi-apps/issue-deck#2247）。参照はタグ固定で、上げるときは
# 残るcallerの参照タグもあわせて確認する。
#
# 対象issueの番号はブランチ名 issue-<番号> から特定するため、この命名規約に従わない
# ブランチ・PRは全て対象外になる。
on:
  push:
    branches:
      - "issue-*"
  pull_request:
    types: [opened, synchronize, closed]
    branches:
      - develop
      - main
  issues:
    types: [opened, edited, closed]
  schedule:
    - cron: "*/15 * * * *"
  workflow_dispatch: {}

jobs:
  labels:
    uses: ${reusable("reusable-issue-labels.yml", tag)}
    # 呼ばれる側の権限はcallerの付与範囲を超えられない。cleanup-on-closeジョブが
    # contents: write を要求するため、あわせてここで付与する。
    permissions:
      issues: write
      pull-requests: write
      contents: write
    # 進捗をissue-deckの報告API（POST /api/progress）へ送るための共有シークレット。
    # organization secretとして解決される。secrets: inherit ではなく個別に渡し、
    # 呼ばれる側へ渡る秘密を最小限に保つ。未設定でも報告ステップがスキップされるだけ。
    secrets:
      PROGRESS_REPORT_SECRET: \${{ secrets.PROGRESS_REPORT_SECRET }}
`;
}

/**
 * `.github/workflows/release-develop-to-main.yml`
 *
 * 新方式で始める構成（`publishFlow`）は、pushではバンプPR（`release/vX.Y.Z`）のマージのときだけ動く。
 * mainに版ファイルが無いうちに初期化PRの`package.json`で起動すると、旧方式がmain向けPRを作り、
 * 初回公開を塞ぐ。pushトリガー自体は残すので、旧方式へ戻してもバンプPRのマージ後にmain向けPRができる（#6432）。
 */
export function releaseDevelopToMainCaller(
  spec: NewAppSpec,
  tag: string,
  { publishFlow = false }: { publishFlow?: boolean } = {},
): string {
  const pushNote = publishFlow
    ? `# このアプリは公開画面の「公開する」（新方式）で公開する。pushでジョブが動くのは、旧方式のバンプPR
# （release/vX.Y.Z）がdevelopへマージされたときだけ（旧方式へ戻すと develop→main のPRを自動作成する）。`
    : `# バンプPRはCI通過後にdevelopへ自動マージする。バンプPRがdevelopへマージされてバージョンが
# 変わると、push(develop, paths)で本ワークフローが再度起動し、develop→mainのPRを自動作成する。`;
  // 初期化PRなど、バンプPR以外の`package.json`の変更では起動しない
  const bumpMergeGuard = publishFlow
    ? `    if: >-
      github.event_name != 'push' ||
      (startsWith(github.event.head_commit.message, 'Merge pull request #') &&
      contains(github.event.head_commit.message, '/release/v'))
`
    : "";
  return `name: Release develop to main

# develop→mainのリリース（バージョンbump PR・develop→mainのPR作成）を行う。
# **本体は guchi-apps/issue-deck にあり、ここはトリガー定義だけの薄いcaller**
# （guchi-apps/issue-deck#1181）。issue-deckの画面のリリースボタンは、このファイルが
# 実在するリポジトリにだけ出る。
#
# **このファイルはissue-deckの画面の「新規アプリを立ち上げる」が置いた雛形である**
# （guchi-apps/issue-deck#2247）。
#
${pushNote}
# **develop→mainの実際のマージは自動マージ不可カテゴリに該当するため人間が手動で行う。**
#
# バンプPRの作成は人間の確認なしに走るため、scheduleでの自動起動はしない。
on:
  workflow_dispatch:
    inputs:
      bump_kind:
        description: "バージョンの上げ幅（autoならコード差分から自動判定）"
        required: false
        type: choice
        default: auto
        options: [auto, patch, minor, major]
      rebuild_selection:
        # 「修正を入れて作り直す」で元の候補へ足すPRの指定（guchi-apps/issue-deck#4335）。
        # issue-deckのサーバーが組み立てるJSONで、手で入力するものではない
        description: "作り直しで元の候補へ足すPR（issue-deckが指定する）"
        required: false
        type: string
        default: ""
      candidate_request:
        # リリース候補の作成・更新の要求（guchi-apps/issue-deck#4495）。issue-deckのサーバーが
        # 組み立てるJSONで、手で入力するものではない。画面の「候補を作成して検証」が使う
        description: "リリース候補の作成・更新の要求（issue-deckが指定する）"
        required: false
        type: string
        default: ""
      finalize_request:
        # 合格した候補の公開準備＝正式バンプの要求（guchi-apps/issue-deck#4496）。同上
        description: "リリース候補の公開準備（正式バンプ）の要求（issue-deckが指定する）"
        required: false
        type: string
        default: ""
  push:
    branches: [develop]
    paths:
      - package.json

concurrency:
  group: release-develop-to-main
  cancel-in-progress: false

jobs:
  release:
${bumpMergeGuard}    uses: ${reusable("reusable-release-develop-to-main.yml", tag)}
    # バージョンの読み書きに関する3つのinput（version-file・version-query・bump-command）は
    # すべて既定値でよい。ルートのpackage.jsonに version を持ち、\`preversion\`を持たないため。
    # **共有ワークフローはバージョンbumpのために依存関係をインストールしない**ので、
    # \`version\` lifecycleスクリプトはNode標準モジュールだけで書き、\`preversion\`に
    # テストを置かないこと（雛形の scripts/version-changelog.mjs はその条件を満たしている）。
    with:
      # pushトリガー（バンプPRのマージ）で起動したときは\`inputs\`自体が無いため空文字を渡す。
      bump-kind: \${{ github.event_name == 'workflow_dispatch' && inputs.bump_kind || '' }}
      rebuild-selection: \${{ github.event_name == 'workflow_dispatch' && inputs.rebuild_selection || '' }}
      candidate-request: \${{ github.event_name == 'workflow_dispatch' && inputs.candidate_request || '' }}
      finalize-request: \${{ github.event_name == 'workflow_dispatch' && inputs.finalize_request || '' }}
    secrets: inherit
    # **呼ばれる側の権限はcallerの付与範囲を超えられない。** issues が write なのは、
    # 呼ばれる側の notify-failure ジョブがリリース対象issueへ失敗を通知するため。
    permissions:
      contents: write
      pull-requests: write
      issues: write
      id-token: write
`;
}

/**
 * `.github/workflows/release-flow-version.yml`（新方式の公開の版上げ。#6427）。
 * 中身は配布用の雛形`.github/templates/callers/release-flow-version.yml`と揃える（テストで照合する）
 */
export function releaseFlowVersionCaller(_spec: NewAppSpec, tag: string): string {
  return `name: Release flow version

# 新方式の公開フロー（「公開する」の1回で本番反映まで）の版上げ。issue-deckのサーバーが点検に合格した
# リリースブランチ（release/<番号>）へ起動し、版ファイル・更新履歴・iOSの版番号だけの1コミットを積む。
# **本体は guchi-apps/issue-deck にあり、ここはトリガー定義だけの薄いcaller**。
#
# **このファイルはissue-deckの画面の「新規アプリを立ち上げる」が置いた雛形である**
# （guchi-apps/issue-deck#6427）。
#
# **次の4つはサーバーとの対応なので変えない**（issue-deckの docs/publish-flow-rollout.md「版上げのcaller」）。
#   - ファイル名（サーバーがこの名前を develop で起動する）
#   - run-name（起動した実行をこの名前で引く。呼ばれる側に書いても効かない）
#   - 入力 branch・expected_sha・bump_kind
#   - permissions と secrets: inherit
#
# **依存はインストールされない**ので、\`npm version\`が呼ぶ\`version\` lifecycleは
# Node標準モジュールだけで動く必要がある。
run-name: release-flow-version \${{ inputs.branch }} \${{ inputs.expected_sha }}

on:
  workflow_dispatch:
    inputs:
      branch:
        description: "対象のリリースブランチ（release/<番号>。issue-deckが指定する）"
        required: true
        type: string
      expected_sha:
        description: "点検に合格したブランチの先端（issue-deckが指定する）"
        required: true
        type: string
      bump_kind:
        description: "利用者が選んだ版の上げ方（major/minor/patch）。空なら差分から判定する"
        required: false
        default: ""
        type: string

concurrency:
  group: release-flow-version-\${{ inputs.branch }}
  cancel-in-progress: false

jobs:
  bump:
    uses: ${reusable("reusable-release-flow-version.yml", tag)}
    with:
      branch: \${{ inputs.branch }}
      expected-sha: \${{ inputs.expected_sha }}
      bump-kind: \${{ inputs.bump_kind }}
    secrets: inherit
    # 呼ばれる側の権限はcallerの付与範囲を超えられない（超えると startup_failure になる）
    permissions:
      contents: write
      id-token: write
`;
}

/** `.github/workflows/version-tag-check.yml` */
export function versionTagCheckCaller(_spec: NewAppSpec, tag: string): string {
  return `name: Version tag check

# バージョンを上げ忘れたままdevelop→mainをマージすると、mainへ入った後に deploy.yml の
# タグ作成が失敗して本番デプロイが止まる。それをmain宛PRのCIで先に落とす
# （guchi-apps/issue-deck#1367・#2135）。
# **本体は issue-deck の reusable-version-tag-check.yml にあり、ここはトリガー定義だけの
# 薄いcaller**。
#
# **このファイルはissue-deckの画面の「新規アプリを立ち上げる」が置いた雛形である**
# （guchi-apps/issue-deck#2247）。
#
# **トリガーをdevelopへ広げないこと。** featureブランチのバージョンは直前のリリースのままで、
# 対応するタグが必ず存在するため、developへの全PRが赤くなる。
on:
  pull_request:
    branches:
      - main

concurrency:
  group: version-tag-check-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  version-tag-check:
    uses: ${reusable("reusable-version-tag-check.yml", tag)}
    # ルートの package.json に version を持ち、リリースタグは \`vX.Y.Z\` 形式のため inputs は
    # 全て既定値でよい（version-file: package.json / version-query: .version / tag-prefix: v）。

    # **呼ばれる側の権限はcallerの付与範囲を超えられない。** タグの確認しかしないため
    # contents: read だけを渡す。
    permissions:
      contents: read
`;
}

/** `.github/workflows/sync-secrets.yml` */
export function syncSecretsCaller(spec: NewAppSpec, tag: string): string {
  return `name: Sync secrets

# 1Password（正）から、このリポジトリのGitHub secret / variable へ値を同期する
# （guchi-apps/issue-deck#1309）。
# **本体は issue-deck の reusable-sync-secrets.yml にあり、ここはトリガー定義だけの薄いcaller**。
#
# **このファイルはissue-deckの画面の「新規アプリを立ち上げる」が置いた雛形である**
# （guchi-apps/issue-deck#2247）。読む対応表は .github/secrets-manifest.tsv、実行するのは
# scripts/sync-github-secrets.sh で、どちらも同じ雛形で置かれている。
#
# 起動経路は2つ。どちらも同じものが動く。
#
# - issue-deckの画面（設定 → シークレットの同期）… \`POST /api/secrets-sync\` が
#   \`workflow_dispatch\` で起動する
# - GitHubのActionsタブから手で実行
#
# **1Passwordの日次枠（アカウント全体で1,000リクエスト/日）を消費する。** 全件だと
# マニフェストの項目数ぶん。値を変えた項目だけを \`only\` で指定する。ローカルの
# \`scripts/sync-github-secrets.sh\` を直接叩く場合は個人アカウントのセッションを使うため
# 枠を消費しない。
on:
  workflow_dispatch:
    inputs:
      only:
        description: "同期するKEYをカンマ区切りで絞る（空ならマニフェスト全件）"
        required: false
        type: string
        default: ""

concurrency:
  # 同じリポジトリへの同期が重なると、同じsecretへ二重に書きにいく
  group: sync-secrets-\${{ github.repository }}
  cancel-in-progress: false

jobs:
  sync-secrets:
    uses: ${reusable("reusable-sync-secrets.yml", tag)}
    with:
      only: \${{ inputs.only }}
    # **呼ばれる側の権限はcallerの付与範囲を超えられない。** 書き込みは
    # GITHUB_TOKEN ではなく WORKFLOW_PAT が行うため、ここは contents: read だけでよい。
    permissions:
      contents: read
    secrets: inherit
`;
}

/** CI・デプロイのビルド時に渡す環境変数（種別と認証で決まる）。 */
function buildEnvLines(spec: NewAppSpec, mode: "ci" | "deploy"): string[] {
  const profile = newAppKindProfile(spec.kind);
  const lines: string[] = [];
  if (profile.usesDatabase) {
    lines.push(
      mode === "ci"
        ? `          DATABASE_URL: mysql://placeholder:placeholder@127.0.0.1:3306/${spec.databaseName}`
        : "          DATABASE_URL: ${{ env.DATABASE_URL }}",
    );
  }
  if (spec.auth === "supabase-google") {
    if (mode === "ci") {
      lines.push("          NEXT_PUBLIC_SUPABASE_URL: https://ci-placeholder.supabase.co");
      lines.push("          NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: ci-placeholder");
    } else {
      lines.push("          # NEXT_PUBLIC_* はビルド時にバンドルへ埋め込まれるため、ここにも渡す。");
      lines.push("          NEXT_PUBLIC_SUPABASE_URL: ${{ env.NEXT_PUBLIC_SUPABASE_URL }}");
      lines.push(
        "          NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: ${{ env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY }}",
      );
    }
  }
  return lines;
}

/** `.github/workflows/ci.yml`（Next.js系のみ） */
export function ciWorkflow(spec: NewAppSpec): string {
  const buildEnv = buildEnvLines(spec, "ci");
  const buildEnvBlock =
    buildEnv.length === 0
      ? ""
      : `\n          # ビルドは外部サービスへ接続しないため、いずれもCI専用のプレースホルダーでよい。\n${buildEnv.join("\n")}`;

  return `name: ${SCAFFOLD_CI_WORKFLOW_NAME}

# 注意: claude-conflict-resolve.ymlが、このワークフローの\`workflow_run\`（CI / requested /
# develop）を「developへのpush」の代理通知として購読している（guchi-apps/issue-deck#1330。
# claude-code-actionがpushイベントに対応していないため直接pushで受けられない）。したがって
# - ワークフロー名（\`${SCAFFOLD_CI_WORKFLOW_NAME}\`）
# - \`push: branches: [develop]\`トリガー
# を変更・削除すると、コンフリクト自動解消の最速検知経路が無言で止まる（scheduleの15分
# おきの安全網だけが残る）。変更する場合はclaude-conflict-resolve.ymlも合わせて直す。
#
# **このファイルはissue-deckの画面の「新規アプリを立ち上げる」が置いた雛形である**
# （guchi-apps/issue-deck#2247）。検証コマンドを増やしたら、このジョブにも足すこと。

on:
  pull_request:
    branches:
      - main
      - develop
  push:
    branches:
      - develop

concurrency:
  group: ci-\${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  lint-and-build:
    runs-on: ubuntu-latest

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Setup pnpm
        uses: pnpm/action-setup@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "${SCAFFOLD_NODE_VERSION}"
          cache: pnpm

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Lint
        run: pnpm lint

      - name: Typecheck
        run: pnpm typecheck

      - name: Build
        run: pnpm build:ci
        env:
          NODE_ENV: production${buildEnvBlock}

  notify:
    needs: [lint-and-build]
    if: always()
    runs-on: ubuntu-latest

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Determine workflow status
        id: status
        run: |
          lint_and_build="\${{ needs.lint-and-build.result }}"
          if [ "$lint_and_build" = "success" ]; then
            result=success
          elif [ "$lint_and_build" = "cancelled" ]; then
            result=cancelled
          else
            result=failure
          fi
          echo "result=$result" >> "$GITHUB_OUTPUT"
          if [ "$lint_and_build" = "success" ]; then
            echo "jobs=lint-and-build" >> "$GITHUB_OUTPUT"
          else
            echo "jobs=lint-and-build: $lint_and_build" >> "$GITHUB_OUTPUT"
          fi
          # develop push: 失敗のみ通知。main宛PR: success・failure・cancelledを通知。
          if [ "$result" = "failure" ]; then
            echo "should_notify=true" >> "$GITHUB_OUTPUT"
          elif [ "\${{ github.event_name }}" = "pull_request" ] && [ "\${{ github.base_ref }}" = "main" ]; then
            echo "should_notify=true" >> "$GITHUB_OUTPUT"
          else
            echo "should_notify=false" >> "$GITHUB_OUTPUT"
          fi

      - name: Discord に異常を通知
        # 失敗・異常だけ送る（成功・キャンセルはスクリプトが送らない。guchi-apps/issue-deck#5057）。
        if: always()
        continue-on-error: true
        env:
          DISCORD_ALERT_WEBHOOK_URL: \${{ secrets.DISCORD_ALERT_WEBHOOK_URL }}
          NOTIFY_APP: ${spec.repositoryName}
          NOTIFY_KIND: CI
          NOTIFY_STATUS: \${{ steps.status.outputs.result }}
          NOTIFY_JOB: \${{ steps.status.outputs.jobs }}
        run: bash .github/scripts/discord-alert.sh
`;
}

/**
 * `.github/workflows/deploy.yml`（Next.js系のみ）。
 *
 * **待受ポートは`${{ vars.PORT }}`ではなく平文で持つ**（`guchi-apps/docs`の
 * `standards/ports.md`「ポート番号は1Passwordで管理しない」）。`aide-bot`はこの形に
 * なっていない古い雛形から始まり、`vars.PORT`が空のまま起動して直すことになった
 * （`guchi-apps/aide-bot#5`）。
 */
export function deployWorkflow(spec: NewAppSpec): string {
  const profile = newAppKindProfile(spec.kind);
  const usesDb = profile.usesDatabase;
  const supabase = spec.auth === "supabase-google";
  const port = spec.port ?? 3000;
  const publicUrl = publicUrlFor(spec);

  const secretsEnv = [
    "      SSH_PRIVATE_KEY: ${{ secrets.SSH_PRIVATE_KEY }}",
    "      HOST: ${{ secrets.SERVER_HOST }}",
    "      USERNAME: ${{ secrets.SERVER_USERNAME }}",
    "      SSH_PORT: ${{ secrets.SERVER_SSH_PORT }}",
    ...(usesDb
      ? [
          "      DB_HOST: ${{ secrets.SHARED_DB_HOST }}",
          "      DB_PORT: ${{ secrets.SHARED_DB_PORT }}",
          "      DB_USER: ${{ secrets.SHARED_DB_USER }}",
          "      DB_PASSWORD: ${{ secrets.SHARED_DB_PASSWORD }}",
          "      MIGRATE_DB_USER: ${{ secrets.SHARED_DB_MIGRATE_USER }}",
          "      MIGRATE_DB_PASSWORD: ${{ secrets.SHARED_DB_MIGRATE_PASSWORD }}",
          "      DB_NAME: ${{ secrets.DB_NAME }}",
        ]
      : []),
    ...(supabase
      ? [
          "      NEXT_PUBLIC_SUPABASE_URL: ${{ vars.SUPABASE_PROJECT_URL }}",
          "      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: ${{ vars.SUPABASE_PUBLISHABLE_KEY }}",
          "      ALLOWED_GOOGLE_EMAILS: ${{ secrets.ALLOWED_GOOGLE_EMAILS }}",
        ]
      : []),
  ].join("\n");

  const secretsEnvComment = `    # GitHub側の値をここで明示的に渡す。以前は実行のたびに1Passwordから読んで
    # いたが、サービスアカウントの日次レート制限を使い切ってフリート全体の
    # デプロイが止まった（guchi-apps/issue-deck#1302）。SERVER_*${usesDb ? "・SHARED_DB_*" : ""}${supabase ? "・SUPABASE_*" : ""}
    # はorganizationの共通値。SSH_PRIVATE_KEYだけはこのアプリ専用の鍵（guchi-apps/issue-deck#3348）。
    #
    # このブロックは scripts/generate-workflow-env-block.sh で生成する（guchi-apps/issue-deck#1307）。`;

  const constructDbStep = usesDb
    ? `
      - name: Construct DATABASE_URL
        run: bash scripts/construct-database-url.sh
`
    : "";

  const buildEnv = buildEnvLines(spec, "deploy");
  const buildEnvBlock = buildEnv.length === 0 ? "" : `\n${buildEnv.join("\n")}`;

  const archiveEntries = [
    "package.json",
    "pnpm-lock.yaml",
    "public",
    ".next",
    ...(usesDb ? ["prisma"] : []),
    "deploy",
    "next.config.mjs",
  ];
  const archive = archiveEntries.map((entry) => `            ${entry} \\`).join("\n").replace(/ \\$/, "");
  // gateへ標準入力で渡す変数（KEY=VALUE、1行1変数）。秘密の値をargvに載せないため。
  // PORTは平文で持つ（standards/ports.md）。NODE_ENVもここで渡す。
  const gateVars = [
    "NODE_ENV=production",
    `PORT=${port}`,
    ...(usesDb ? ["DATABASE_URL", "MIGRATE_DATABASE_URL"] : []),
    ...(supabase
      ? ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "ALLOWED_GOOGLE_EMAILS"]
      : []),
  ];
  const gateEnvEntries = gateVars.filter((entry) => !entry.includes("="));
  const gateEnvBlock = gateEnvEntries
    .map((name) => `          ${name}: \${{ env.${name} }}`)
    .join("\n");
  const gatePrintf = [
    `printf '%s\\n' "NODE_ENV=production" "PORT=${port}"`,
    `printf '%s\\n' "APP_COMMIT_SHA=\${APP_COMMIT_SHA}"`,
    ...gateEnvEntries.map((name) => `printf '%s\\n' "${name}=\${${name}}"`),
  ]
    .map((line) => `            ${line}`)
    .join("\n");

  return `name: Deploy to Production

# mainへのpushでVPSへ配る。**このファイルはissue-deckの画面の「新規アプリを立ち上げる」が
# 置いた雛形である**（guchi-apps/issue-deck#2247）。
on:
  push:
    branches:
      - main
  workflow_dispatch:

concurrency:
  group: deploy-${spec.repositoryName}-production
  cancel-in-progress: true

jobs:
  tag:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    outputs:
      version: \${{ steps.version.outputs.version }}
      tag: \${{ steps.version.outputs.tag }}

    steps:
      - name: Checkout code
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Resolve release version
        id: version
        run: |
          VERSION=$(node -p "require('./package.json').version")
          echo "version=\${VERSION}" >> "$GITHUB_OUTPUT"
          echo "tag=v\${VERSION}" >> "$GITHUB_OUTPUT"

      - name: Create Git tag
        run: |
          TAG="\${{ steps.version.outputs.tag }}"
          HEAD_SHA=$(git rev-parse HEAD)

          if git rev-parse "$TAG" >/dev/null 2>&1; then
            TAG_SHA=$(git rev-parse "$TAG")
            if [ "$TAG_SHA" = "$HEAD_SHA" ]; then
              echo "Tag \${TAG} already points to HEAD"
              exit 0
            fi
            echo "::error::Tag \${TAG} already exists on \${TAG_SHA}, but HEAD is \${HEAD_SHA}. Bump package.json version before merging."
            exit 1
          fi

          git config user.name "github-actions[bot]"
          git config user.email "github-actions[bot]@users.noreply.github.com"
          git tag "$TAG"
          git push origin "$TAG"

  release:
    runs-on: ubuntu-latest
    needs: [tag, deploy]
    permissions:
      contents: write

    steps:
      - name: Checkout code
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Detect prerelease
        id: meta
        run: |
          TAG="\${{ needs.tag.outputs.tag }}"
          if [[ "$TAG" == *-* ]]; then
            echo "prerelease=true" >> "$GITHUB_OUTPUT"
          else
            echo "prerelease=false" >> "$GITHUB_OUTPUT"
          fi

      - name: Create GitHub Release
        uses: softprops/action-gh-release@v2
        with:
          tag_name: \${{ needs.tag.outputs.tag }}
          generate_release_notes: true
          prerelease: \${{ steps.meta.outputs.prerelease == 'true' }}
          skip_if_release_exists: true

      - name: Convert release notes to task list
        env:
          GH_TOKEN: \${{ github.token }}
          TAG: \${{ needs.tag.outputs.tag }}
        run: |
          # 項目ごとの確認をGitHub Release本文と連動させるため、箇条書きをタスクリストにする（#4374）。
          # すでにタスクリストの行（- [ ] ・ - [x] ）は触らないので、再実行しても確認状態は変わらない。
          gh release view "$TAG" --json body --jq .body | sed -E 's/^\\* /- [ ] /' > release-body.md
          gh release edit "$TAG" --notes-file release-body.md

  build:
    runs-on: ubuntu-latest
    needs: tag

${secretsEnvComment}
    env:
${secretsEnv}

    steps:
      - name: Checkout code
        uses: actions/checkout@v4
${constructDbStep}
      - name: Setup pnpm
        uses: pnpm/action-setup@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "${SCAFFOLD_NODE_VERSION}"
          cache: pnpm

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Build
        run: pnpm build:ci
        env:
          NODE_ENV: production${buildEnvBlock}

      - name: Create archive
        run: |
          tar -czf deploy.tar.gz \\
${archive}

      - name: Upload artifact
        uses: actions/upload-artifact@v4
        with:
          name: build-artifact
          path: deploy.tar.gz
          if-no-files-found: error

  deploy:
    runs-on: ubuntu-latest
    needs: build

${secretsEnvComment}
    env:
${secretsEnv}

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Download artifact
        uses: actions/download-artifact@v4
        with:
          name: build-artifact
          path: ./
${constructDbStep}
      - name: Install SSH key
        uses: shimataro/ssh-key-action@v2
        with:
          key: \${{ env.SSH_PRIVATE_KEY }}
          known_hosts: placeholder
          if_key_exists: replace

      - name: Add known hosts
        run: ssh-keyscan -p "\${SSH_PORT}" -H "\${HOST}" >> ~/.ssh/known_hosts
        env:
          HOST: \${{ env.HOST }}
          SSH_PORT: \${{ env.SSH_PORT }}

      # **VPSのgate（/usr/local/sbin/app-deploy-gate。guchi-apps/vps#275）へ渡す。**
      # 鍵は「このアプリ専用」で、authorized_keysのcommand=が対象アプリを固定する。
      # 任意のシェルコマンドは実行できず、upload・env・deployの3語だけが通る。
      # 展開・.env更新・依存インストール・migrate・pm2・ヘルスチェックはgate側が行う。
      - name: Upload archive
        run: ssh -p "\${SSH_PORT}" "\${USERNAME}@\${HOST}" upload < deploy.tar.gz
        env:
          HOST: \${{ env.HOST }}
          USERNAME: \${{ env.USERNAME }}
          SSH_PORT: \${{ env.SSH_PORT }}

      - name: Send environment variables
        env:
          HOST: \${{ env.HOST }}
          USERNAME: \${{ env.USERNAME }}
          SSH_PORT: \${{ env.SSH_PORT }}
          # 稼働中の版の確認に使う（guchi-apps/issue-deck#4712・#4732）。gateが.envのAPP_COMMIT_SHAと
          # 稼働中の/api/app-versionのshaを照合する（guchi-apps/vps#298）。照合そのものはgate側が持つので、
          # このファイルに照合の手順は書かない。コミットのSHAは公開情報なのでそのまま渡してよい
          APP_COMMIT_SHA: \${{ github.sha }}
${gateEnvBlock}
        run: |
          {
${gatePrintf}
          } | ssh -p "\${SSH_PORT}" "\${USERNAME}@\${HOST}" env

      - name: Deploy and restart
        run: ssh -p "\${SSH_PORT}" "\${USERNAME}@\${HOST}" deploy
        env:
          HOST: \${{ env.HOST }}
          USERNAME: \${{ env.USERNAME }}
          SSH_PORT: \${{ env.SSH_PORT }}

      # **deployジョブの成功は公開できたことを保証しない**（guchi-apps/issue-deck#2252）。
      # 上のヘルスチェックが叩くのはVPS内の127.0.0.1で、ApacheのVirtualHostが無くても通る。
      # ここで公開URLを外から引き、DNS・Apache・TLSまで通っているかを確かめる。
      #
      # **失敗させない。** certbot前・DNS未反映の初回デプロイは必ず落ちるため、
      # 警告として出すだけにする（初回だけの分岐も持たない。2回目以降もApacheの設定や
      # プロセスが壊れていれば拾えるほうがよい）。
      - name: 公開URLの疎通を確認する（警告のみ）
        continue-on-error: true
        run: |
          URL="${publicUrl}"
          # 失敗時もcurl自身が %{http_code} に 000 を出す。パイプで 000 を足すと
          # 2行になって数値比較が壊れるので、終了コードだけを握りつぶす
          CODE=$(curl -sS -o /dev/null -w '%{http_code}' -I --max-time 20 "$URL") || true
          [ -n "$CODE" ] || CODE=000
          if [ "$CODE" -ge 200 ] && [ "$CODE" -lt 400 ]; then
            echo "$URL -> $CODE"
          else
            echo "::warning::$URL が開けませんでした（HTTP $CODE）。デプロイ自体は成功しています。DNSのAレコード・ApacheのVirtualHost・TLS証明書を確認してください。"
          fi

  notify:
    runs-on: ubuntu-latest
    needs: [tag, build, deploy]
    if: always()

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Determine workflow status
        id: status
        run: |
          tag="\${{ needs.tag.result }}"
          build="\${{ needs.build.result }}"
          deploy="\${{ needs.deploy.result }}"
          if [ "$tag" = "success" ] && [ "$build" = "success" ] && [ "$deploy" = "success" ]; then
            result=success
          elif [ "$tag" = "cancelled" ] || [ "$build" = "cancelled" ] || [ "$deploy" = "cancelled" ]; then
            result=cancelled
          else
            result=failure
          fi
          echo "result=$result" >> "$GITHUB_OUTPUT"

      - name: Discord に異常を通知
        # 失敗・異常だけ送る（成功・キャンセルはスクリプトが送らない。guchi-apps/issue-deck#5057）。
        if: always()
        continue-on-error: true
        env:
          DISCORD_ALERT_WEBHOOK_URL: \${{ secrets.DISCORD_ALERT_WEBHOOK_URL }}
          NOTIFY_APP: ${spec.repositoryName}
          NOTIFY_KIND: デプロイ
          NOTIFY_STATUS: \${{ steps.status.outputs.result }}
        run: bash .github/scripts/discord-alert.sh

  notify-release:
    runs-on: ubuntu-latest
    needs: [tag, deploy, release]
    if: always() && needs.release.result != 'skipped'

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Discord に異常を通知
        # 失敗・異常だけ送る（成功・キャンセルはスクリプトが送らない。guchi-apps/issue-deck#5057）。
        if: always()
        continue-on-error: true
        env:
          DISCORD_ALERT_WEBHOOK_URL: \${{ secrets.DISCORD_ALERT_WEBHOOK_URL }}
          NOTIFY_APP: ${spec.repositoryName}
          NOTIFY_KIND: リリース
          NOTIFY_STATUS: \${{ needs.release.result }}
          NOTIFY_VERSION: \${{ needs.tag.outputs.tag }}
        run: bash .github/scripts/discord-alert.sh
`;
}
