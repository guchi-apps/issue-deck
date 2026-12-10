/**
 * 配置先がCloudflare Workersのときの雛形（#6155）。実績のある`guchi-apps/quiz-live`の
 * 構成から、アプリ固有の値（Secret・Durable Objectsのクラス名）を除いたもの。
 *
 * アプリ本体（`package.json`・`src/index.ts`・`public/index.html`）は初期化Issueが作る。
 * 共通ファイル（`CLAUDE.md`・`.gitignore`など）は`scaffold.ts`が配置先で出し分ける。
 *
 * このファイルは純粋関数だけにする。`${{ ... }}`は`\${{ ... }}`と書く
 * （`scaffold-workflows.ts`と同じ）。
 */

import { SCAFFOLD_CI_WORKFLOW_NAME, SCAFFOLD_NODE_VERSION } from "@/lib/new-app/scaffold-workflows";
import type { NewAppSpec } from "@/lib/new-app/spec";

/** データを保存する場合の、Durable Objectsのクラス名とbinding名の初期値。 */
export const CLOUDFLARE_DURABLE_OBJECT_CLASS = "AppState";
export const CLOUDFLARE_DURABLE_OBJECT_BINDING = "APP_STATE";

/**
 * `compatibility_date`。テストが使うworkerdが対応する日付より後にできないため、
 * 立ち上げた日ではなく、動作を確かめた日付を固定で入れる。
 */
const COMPATIBILITY_DATE = "2026-12-01";

/** `wrangler.jsonc` */
export function wranglerConfig(spec: NewAppSpec): string {
  const binding = `{ "name": "${CLOUDFLARE_DURABLE_OBJECT_BINDING}", "class_name": "${CLOUDFLARE_DURABLE_OBJECT_CLASS}" }`;
  const durableObjects = spec.durableObjects
    ? `,
  // クラス名とbinding名は初回デプロイの前なら変えてよい（previewsも揃える）
  "durable_objects": {
    "bindings": [${binding}]
  },
  // 無料プランで使えるのはSQLite版だけ。適用済みのタグは書き換えず、追記する
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["${CLOUDFLARE_DURABLE_OBJECT_CLASS}"] }],
  // PRごとのプレビューは本番の設定を引き継がないため、bindingを書き直す
  "previews": {
    "durable_objects": {
      "bindings": [${binding}]
    }
  }`
    : `,
  // PRごとのプレビュー（wrangler preview）。bindingを足したらここにも書く
  "previews": {}`;

  return `{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "${spec.repositoryName}",
  "main": "src/index.ts",
  // テストが同梱するworkerdが対応する日付より後にしないこと
  "compatibility_date": "${COMPATIBILITY_DATE}",
  "workers_dev": true,
  "send_metrics": false,
  "observability": { "enabled": true },
  // 静的ファイルの配信はWorkerを起動せず、無料枠のリクエスト数にも数えられない。
  // Workerを先に通すのは /api/* だけにする
  "assets": {
    "directory": "./public",
    "run_worker_first": ["/api/*"]
  }${durableObjects}
}
`;
}

function setupSteps(): string {
  return `      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "${SCAFFOLD_NODE_VERSION}"
          cache: npm

      - name: Install dependencies
        run: npm ci

      - name: Typecheck
        run: npm run typecheck

      - name: Test
        run: npm test`;
}

function discordStep(spec: NewAppSpec, kind: string, status: string): string {
  return `      - name: Discord に異常を通知
        # 失敗・異常だけ送る（成功・キャンセルはスクリプトが送らない。guchi-apps/issue-deck#5057）。
        continue-on-error: true
        env:
          DISCORD_ALERT_WEBHOOK_URL: \${{ secrets.DISCORD_ALERT_WEBHOOK_URL }}
          NOTIFY_APP: ${spec.repositoryName}
          NOTIFY_KIND: ${kind}
          NOTIFY_STATUS: ${status}
        run: bash .github/scripts/discord-alert.sh`;
}

/** `.github/workflows/ci.yml` */
export function cloudflareCiWorkflow(spec: NewAppSpec): string {
  return `name: ${SCAFFOLD_CI_WORKFLOW_NAME}

# ワークフロー名（${SCAFFOLD_CI_WORKFLOW_NAME}）と\`push: branches: [develop]\`は変えないこと。claude-conflict-resolve.ymlが
# このrunを「developへのpush」の代理通知として購読する（guchi-apps/issue-deck#1330）。
# 検証コマンドを増やしたら、このジョブとdeploy.ymlの両方に足す。
#
# **このファイルはissue-deckの画面の「新規アプリを立ち上げる」が置いた雛形である**
# （guchi-apps/issue-deck#6155）。

on:
  pull_request:
    branches:
      - main
      - develop
  push:
    branches:
      - develop

permissions:
  contents: read

concurrency:
  group: ci-\${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  lint-and-build:
    runs-on: ubuntu-latest

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

${setupSteps()}

      - name: Build
        run: npm run build:ci

  notify:
    needs: [lint-and-build]
    if: always()
    runs-on: ubuntu-latest

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

${discordStep(spec, "CI", "${{ needs.lint-and-build.result }}")}
`;
}

/**
 * `.github/workflows/deploy.yml`。公開URLの`/api/app-version`がデプロイしたコミットを返すことまで
 * 確かめる（`lib/deploy-version-check.ts`が「照合付き」と判定する形）。
 */
export function cloudflareDeployWorkflow(spec: NewAppSpec): string {
  return `name: Deploy to Production

# 戻すデプロイは依頼の識別子を実行名に入れ、issue-deckが他のデプロイと区別する。通常は空で既定の名前
run-name: \${{ inputs.rollback_request && format('rollback {0} {1}', inputs.rollback_ref, inputs.rollback_request) || '' }}

# mainへのpushでCloudflare Workersへ配る。
# 前の版へ戻すときは、issue-deckの公開画面が戻す先のタグを指定して手動起動する。
# **入力名・run-nameはissue-deckとの対応なので変えない**（戻せるかをこの形で判定している）。
#
# **このファイルはissue-deckの画面の「新規アプリを立ち上げる」が置いた雛形である**
# （guchi-apps/issue-deck#6155）。WorkerのSecretを足すときは、マニフェストとここのenvへ行を足し、
# \`wrangler deploy --secrets-file\`（JSON）で渡す。値はargvに載せない。
on:
  push:
    branches:
      - main
  workflow_dispatch:
    inputs:
      rollback_ref:
        description: "前の版へ戻すときのタグ（例: v1.2.3）。空ならmainの先端"
        required: false
        default: ""
        type: string
      rollback_request:
        description: "戻すデプロイの依頼を区別する識別子（issue-deckが指定する）"
        required: false
        default: ""
        type: string

permissions:
  contents: read

concurrency:
  group: deploy-${spec.repositoryName}-production
  cancel-in-progress: false

jobs:
  tag:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    outputs:
      tag: \${{ steps.version.outputs.tag }}

    steps:
      - name: Checkout code
        uses: actions/checkout@v4
        with:
          ref: \${{ inputs.rollback_ref || github.sha }}
          fetch-depth: 0

      # タグ以外（ブランチ名・SHA）は戻す先にしない
      - name: Validate rollback ref
        if: \${{ inputs.rollback_ref != '' }}
        env:
          ROLLBACK_REF: \${{ inputs.rollback_ref }}
        run: |
          if ! printf '%s' "$ROLLBACK_REF" | grep -Eq '^v[0-9]+\\.[0-9]+\\.[0-9]+$' ||
            ! git rev-parse -q --verify "refs/tags/\${ROLLBACK_REF}" >/dev/null; then
            echo "::error::rollback_ref は既存の v<版> タグ（例: v1.2.3）で指定してください"
            exit 1
          fi

      - name: Resolve release version
        id: version
        run: echo "tag=v$(node -p "require('./package.json').version")" >> "$GITHUB_OUTPUT"

      - name: Create Git tag
        env:
          TAG: \${{ steps.version.outputs.tag }}
        run: |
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

  deploy:
    runs-on: ubuntu-latest
    needs: tag

    # このブロックは scripts/generate-workflow-env-block.sh で生成する。
    env:
      CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: \${{ secrets.CLOUDFLARE_ACCOUNT_ID }}

    steps:
      - name: Checkout code
        uses: actions/checkout@v4
        with:
          ref: \${{ inputs.rollback_ref || github.sha }}
          # 戻すときは、現在のmainの設定と見比べる
          fetch-depth: 0

      # 稼働版の照合に使うSHA。戻すときはmainの先端（GITHUB_SHA）ではなく、取り出した版のSHAになる
      - name: Resolve deployed commit
        id: commit
        run: echo "sha=$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"

      - name: 必要な値がそろっているか確認する
        run: |
          for name in CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID; do
            if [ -z "\${!name}" ]; then
              echo "::error::\${name} がGitHubのsecretに登録されていません"
              exit 1
            fi
          done

${setupSteps()}

      # Durable Objectsのmigrationsは逆向きに適用できない。issue-deckの戻し判定は
      # wrangler.jsoncを見ないため、ここで止める
      - name: 戻せる版か確認する
        if: \${{ inputs.rollback_ref != '' }}
        env:
          CURRENT_CONFIG: \${{ runner.temp }}/current-wrangler.jsonc
        run: |
          git show "\${GITHUB_SHA}:wrangler.jsonc" > "$CURRENT_CONFIG"
          node <<'JS'
          const fs = require("node:fs");
          const ts = require("typescript");
          const migrations = (path) => {
            const { config, error } = ts.parseConfigFileTextToJson(path, fs.readFileSync(path, "utf8"));
            if (error) throw new Error(\`\${path} を読めません\`);
            return JSON.stringify(config.migrations ?? []);
          };
          if (migrations(process.env.CURRENT_CONFIG) !== migrations("wrangler.jsonc")) {
            console.log("::error::Durable Objectsのmigrationsが現在のmainと違うため、この版へは戻せません");
            process.exit(1);
          }
          JS

      - name: Deploy
        env:
          WRANGLER_OUTPUT_FILE_PATH: \${{ runner.temp }}/wrangler-output.ndjson
          DEPLOYED_SHA: \${{ steps.commit.outputs.sha }}
        run: npx wrangler deploy --var "APP_COMMIT_SHA:\${DEPLOYED_SHA}"

      # 公開URLが今回のコミットを返すことまで確かめる
      - name: 稼働中の版を確認する
        env:
          OUTPUT_FILE: \${{ runner.temp }}/wrangler-output.ndjson
          DEPLOYED_SHA: \${{ steps.commit.outputs.sha }}
        run: |
          URL=$(jq -rs '[.[] | select(.type == "deploy") | .targets[]? | select(startswith("https://"))][0] // empty' "$OUTPUT_FILE")
          if [ -z "$URL" ]; then
            echo "::error::デプロイ先のURLを取得できませんでした"
            exit 1
          fi
          # 初回はworkers.devの反映に時間がかかる
          for _ in $(seq 1 30); do
            SHA=$(curl -fsS --max-time 10 "$URL/api/app-version" | jq -r .sha) || SHA=""
            if [ "$SHA" = "$DEPLOYED_SHA" ]; then
              echo "稼働中の版が配ったコミットと一致しました"
              exit 0
            fi
            sleep 10
          done
          echo "::error::稼働中の版が配ったコミットと一致しません（応答: \${SHA:-なし}）"
          exit 1

  release:
    runs-on: ubuntu-latest
    needs: [tag, deploy]
    # 戻すデプロイではReleaseを作り直さない
    if: \${{ inputs.rollback_ref == '' }}
    permissions:
      contents: write

    steps:
      - name: Checkout code
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Create GitHub Release
        uses: softprops/action-gh-release@v2
        with:
          tag_name: \${{ needs.tag.outputs.tag }}
          generate_release_notes: true
          prerelease: \${{ contains(needs.tag.outputs.tag, '-') }}
          skip_if_release_exists: true

      - name: Convert release notes to task list
        env:
          GH_TOKEN: \${{ github.token }}
          TAG: \${{ needs.tag.outputs.tag }}
        run: |
          # 項目ごとの確認をGitHub Release本文と連動させるため、箇条書きをタスクリストにする（#4374）。
          gh release view "$TAG" --json body --jq .body | sed -E 's/^\\* /- [ ] /' > release-body.md
          gh release edit "$TAG" --notes-file release-body.md

  notify:
    runs-on: ubuntu-latest
    needs: [tag, deploy]
    if: always()

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

${discordStep(spec, "デプロイ", "${{ (needs.tag.result == 'failure' || needs.deploy.result == 'failure') && 'failure' || needs.deploy.result }}")}
`;
}

/** `.github/workflows/preview.yml`（PRごとのプレビュー）。 */
export function cloudflarePreviewWorkflow(): string {
  return `name: Preview

# PRごとのプレビュー（Worker Previews）。Durable ObjectsのあるWorkerではバージョンの
# preview URLが発行されないため、\`wrangler preview\`を使う。プレビューは本番と別の保存先を持ち、
# PRを閉じると消える。
#
# **プレビューのURLは誰でも開ける。** WorkerのSecretが要るようになったら、本番と別の値を
# \`--secrets-file\`で渡す。フォークからのPRとDependabotのPRはsecretを読めないため対象外。
#
# **このファイルはissue-deckの画面の「新規アプリを立ち上げる」が置いた雛形である**
# （guchi-apps/issue-deck#6155）。

on:
  pull_request:
    types: [opened, synchronize, reopened, closed]
    branches:
      - develop

permissions:
  contents: read

concurrency:
  group: preview-\${{ github.event.pull_request.number }}
  cancel-in-progress: false

jobs:
  preview:
    if: github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write

    env:
      CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: \${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      PREVIEW_NAME: pr-\${{ github.event.pull_request.number }}

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "${SCAFFOLD_NODE_VERSION}"
          cache: npm

      - name: Install dependencies
        run: npm ci

      - name: プレビューを作成する
        if: github.event.action != 'closed'
        env:
          GH_TOKEN: \${{ github.token }}
          PR_URL: \${{ github.event.pull_request.html_url }}
          HEAD_SHA: \${{ github.event.pull_request.head.sha }}
        run: |
          OUTPUT=$(npx wrangler preview --name "$PREVIEW_NAME" --var "APP_COMMIT_SHA:\${HEAD_SHA}" --json)
          # --json でもJSONの前に案内の行が出ることがあるため、"{" で始まる行以降を読む
          if ! URL=$(printf '%s\\n' "$OUTPUT" | sed -n '/^{/,$p' | jq -er '.preview.urls[0]'); then
            printf '%s\\n' "$OUTPUT"
            echo "::error::プレビューのURLを読み取れませんでした"
            exit 1
          fi
          BODY="プレビュー: \${URL} （\${HEAD_SHA:0:7}）"
          echo "$BODY" >> "$GITHUB_STEP_SUMMARY"
          gh pr comment "$PR_URL" --edit-last --create-if-none --body "$BODY"

      - name: プレビューを削除する
        if: github.event.action == 'closed'
        # 作成に失敗したPRには消す対象が無い
        continue-on-error: true
        run: npx wrangler preview delete --name "$PREVIEW_NAME" --skip-confirmation
`;
}
