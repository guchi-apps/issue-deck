/**
 * リポジトリごとの、リリース検証（#4212）の導入台帳（#4365）。
 *
 * **宣言（検証コマンド・前提・対象外理由）はここ（コード）が正で、導入状態は宣言と既存の
 * `ReleaseVerification`・`DispatchHost`から導出する**（`release-rollout.ts`）。状態の保存先は増やさない。
 *
 * **`enforced`を立てるまで、マージAPIは従来どおり検証結果を見ない。** 検証を実行する経路
 * （統合検証・全体レビュー）が配布されていないリポジトリで強制すると、結果が永遠に「未実施」の
 * ままマージできなくなる。未配布を導入済みと扱わないため、配布と運用検証が済んだものだけ`true`にする。
 * `setupGaps`・iOS検証の前提不足があるリポジトリは`true`にできない（`release-verification-config.test.ts`が守る）。
 */
export type ReleaseVerificationRepoConfig = {
  /** 検証と全体レビューを通常マージの必須条件にするか */
  enforced: boolean;
  /**
   * 統合検証を**真に不要**とする根拠。あれば`integration`は`not_applicable`で記録する。
   * 設定が足りないだけの理由をここへ書かない（それは`setupGaps`。対象外はゲートを通過してしまう）
   */
  integrationNotApplicableReason?: string;
  /**
   * 統合検証で順に実行するコマンド（#4237）。**統合したチェックアウトのルートで`bash -c`に渡す。**
   * 各コマンドは単独の`bash -c`で動くので、ディレクトリ移動や仮想環境は1つの文字列の中で完結させる。
   * **他リポジトリへ`pnpm`前提のコマンドを流用して誤った成功を出さない**（実際のCIに合わせる）
   */
  integrationCommands?: readonly string[];
  /** `ios/`配下の差分があるときにMacでのビルド確認（`ios/scripts/remote-build-check.sh`）を行うか */
  macBuildCheck?: boolean;
  /** `ios/scripts/remote-build-check.sh`を対象リポジトリへ配布済みか。`macBuildCheck`のとき`true`が要る */
  macScriptDistributed?: boolean;
  /** 技術構成の短い説明（一覧の表示用） */
  stack?: string;
  /**
   * 検証コマンドを完走させるのに足りない前提（DB・環境変数・配布物など）。
   * **1件でもあれば設定不足**として扱い、統合検証は`failed`（理由付き）で記録して成功にしない
   */
  setupGaps?: readonly string[];
  /**
   * 統合検証を**実行してよいホスト名**（`DISPATCH_HOST_NAME`。#5561）。MySQLのように特定のホストにしか無い
   * 前提を要るコマンドを、無いホストへ振らないために使う。未指定なら申告のある全ホストが対象
   */
  requiredHosts?: readonly string[];
  /**
   * 統合検証の実行ホストに**無ければ環境不足として止める**コマンド名（`command -v`で確かめる。#5561）。
   * コマンドを流してから`P1001`などで気付くのでなく、最初の工程で`setup_missing`にする
   */
  requiredTools?: readonly string[];
};

/** 本番リリースが無い・アーカイブ済みなどで、検証の対象にしないリポジトリと根拠 */
export const RELEASE_VERIFICATION_EXCLUSIONS: Readonly<Record<string, string>> = {
  "guchi-apps/aide-ios": "アーカイブ済み（運用終了）",
  "guchi-apps/subscription-lists": "アーカイブ済み（運用終了）",
  "guchi-apps/trainroute": "アーカイブ済み（運用終了）",
  "guchi-apps/shopping-list": "アーカイブ済み（運用終了）",
  "guchi-apps/portfolio": "アーカイブ済み（運用終了）",
  "guchi-apps/docs": "共有知識リポジトリ。main直接運用でdevelop→mainの本番公開が無い",
  "guchi-apps/question": "メモ用リポジトリ。ビルド・本番公開が無い",
  "guchi-apps/ideas": "メモ用リポジトリ。ビルド・本番公開が無い",
  "guchi-apps/claude-config": "設定配布用リポジトリ。develop→mainの本番公開経路が無い",
  "guchi-apps/vps": "インフラ設定リポジトリ。mainへのマージで`deploy.yml`が実機へ反映する方式で、リリースPRを持たない（配布方式が異なるため別Issueで扱う）",
  "guchi-apps/subpc": "インフラ設定リポジトリ。mainへのマージで`deploy.yml`が実機へ反映する方式で、リリースPRを持たない（配布方式が異なるため別Issueで扱う）",
  "guchi-apps/pi0w_260719": "ハードウェア用リポジトリ。GitHub Actionsのリリース経路が無い",
  "guchi-apps/gucchii-os": "リリースワークフローが無い（本番公開経路が無い）",
  "guchi-apps/uptime-kuma": "外部ソフトの設定置き場。本番公開経路が無い",
  "guchi-apps/sensor_260531": "ハードウェア用リポジトリ。リリース経路が無い",
  "guchi-apps/sensor_260218": "ハードウェア用リポジトリ。リリース経路が無い",
  "guchi-apps/wifi-speed": "個人用スクリプト。リリース経路が無い",
};

/**
 * 公開を停止したリポジトリと根拠（#5353）。**本番（稼働中のアプリ）が存在しない**ことの宣言。
 *
 * - 候補の稼働確認は`publication_suspended`（対象外）で完了する。deployの成否は問わない（実機が無い）
 * - 未リリース件数・まとめてリリース・手が要る件数から外し、リリースを開始させない（出す先が無い）
 * - 統合検証・全体レビューの対象からは外さない（`RELEASE_VERIFICATION_EXCLUSIONS`とは別。コードは残っている）
 *
 * **再公開するときはここから行を消す。** 消した後の候補からは従来どおり稼働確認を求める
 */
export const RELEASE_PRODUCTION_SUSPENSIONS: Readonly<Record<string, string>> = {
  "guchi-apps/solitaire": "公開停止中（guchi-apps/solitaire#214）。VPSの配置を撤去済み（guchi-apps/vps#337・#339）",
  "guchi-apps/stockly": "運用終了（guchi-apps/stockly#158）。本番デプロイを止めてリポジトリをアーカイブ済み",
};

/** 公開停止中ならその理由。公開中なら`null` */
export function describeProductionSuspension(repoFullName: string): string | null {
  return RELEASE_PRODUCTION_SUSPENSIONS[repoFullName] ?? null;
}

const NPM_CI = "npm ci";
const PYTHON_VENV = "python3 -m venv .venv && . .venv/bin/activate && python -m pip install --upgrade pip";

export const RELEASE_VERIFICATION_REPOS: Readonly<Record<string, ReleaseVerificationRepoConfig>> = {
  // 検証ジョブ・全体レビュー・画面は揃っている。運用検証（実リリース候補での実走）が済むまで強制しない
  "guchi-apps/issue-deck": {
    enforced: false,
    stack: "Next.js（pnpm）＋iOS",
    integrationCommands: ["pnpm install --frozen-lockfile", "pnpm test", "pnpm run build:ci"],
    macBuildCheck: true,
    macScriptDistributed: true,
  },
  "guchi-apps/aide": {
    enforced: false,
    stack: "Node（npm）＋iOS",
    integrationCommands: [
      NPM_CI,
      "npm run typecheck",
      "npm test",
      "node ios/scripts/check-consistency.mjs",
      "node --test ios/scripts/*.test.mjs",
    ],
    macBuildCheck: true,
    macScriptDistributed: true,
  },
  "guchi-apps/kurashio": {
    enforced: false,
    stack: "Python（pytest）＋frontend（npm）＋iOS",
    integrationCommands: [
      `${PYTHON_VENV} && pip install -r requirements-dev.txt && pytest tests/ -q`,
      "cd frontend && npm ci && npm run typecheck && npm run test",
      "node ios/scripts/check-consistency.mjs",
      "node --test ios/scripts/*.test.mjs",
    ],
    macBuildCheck: true,
    macScriptDistributed: true,
  },
  "guchi-apps/asset-manager": {
    enforced: false,
    stack: "Node（npm）＋Prisma",
    integrationCommands: [NPM_CI, "npm run lint", "npm test", "npm run verify:build"],
    // `verify:build`は使い捨てのMySQLを自分で起動する。`mysqld`のあるホストならsubpc・macminiのどちらでも通る（#5564）
    requiredTools: ["mysqld"],
  },
  "guchi-apps/yoteiflow": {
    enforced: false,
    stack: "Next.js（pnpm）＋iOS",
    integrationCommands: [
      "pnpm install --frozen-lockfile",
      "pnpm lint",
      "pnpm typecheck",
      "pnpm test:unit",
      "node --test ios/scripts/*.test.mjs",
      "pnpm build:ci",
    ],
    macBuildCheck: true,
    macScriptDistributed: true,
  },
  "guchi-apps/morrow": {
    enforced: false,
    stack: "Next.js（pnpm）＋iOS",
    integrationCommands: [
      "pnpm install --frozen-lockfile",
      "pnpm lint",
      "pnpm typecheck",
      "pnpm test:unit",
      "pnpm build:ci",
    ],
    macBuildCheck: true,
    macScriptDistributed: true,
  },
  "guchi-apps/status-hub": {
    enforced: false,
    stack: "Node（npm）",
    integrationCommands: [NPM_CI, "npm run lint", "npx tsc --noEmit", "npm test", "npm run build"],
  },
  "guchi-apps/pi0w": {
    enforced: false,
    stack: "Python（オフライン検証。ARMv6実機確認は別途）",
    integrationCommands: [
      "python3 -m venv .venv && . .venv/bin/activate && python -m pip install -r requirements-ci.txt && bash scripts/verify.sh",
    ],
  },
  "guchi-apps/signaly": {
    enforced: false,
    stack: "Python（unittest）",
    integrationCommands: [
      `${PYTHON_VENV} && pip install -r backend/requirements.txt && python -m unittest discover -s backend -p 'test_*.py' -v`,
    ],
  },
  "guchi-apps/work-relay": {
    enforced: false,
    stack: "Next.js（pnpm）",
    integrationCommands: [
      "pnpm install --frozen-lockfile",
      "pnpm lint",
      "pnpm typecheck",
      "pnpm test",
      "pnpm build:ci",
    ],
  },
  // 新規アプリの立ち上げ直後（guchi-apps/issue-deck#6541）。雛形の`ci.yml`に合わせる。
  // 初期化（guchi-apps/sekiso#1）で構成が変わったら直す
  "guchi-apps/sekiso": {
    enforced: false,
    stack: "Next.js（pnpm）＋Prisma",
    integrationCommands: [
      "pnpm install --frozen-lockfile",
      "pnpm lint",
      "pnpm typecheck",
      // ビルドは外部サービスへ接続しない。値は`ci.yml`と同じCI専用のプレースホルダー
      "NODE_ENV=production DATABASE_URL=mysql://placeholder:placeholder@127.0.0.1:3306/app_sekiso NEXT_PUBLIC_SUPABASE_URL=https://ci-placeholder.supabase.co NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=ci-placeholder pnpm build:ci",
    ],
  },
  "guchi-apps/clip-hive": {
    enforced: false,
    stack: "Node（npm）",
    integrationCommands: [NPM_CI, "npm run lint", "npm run typecheck", "npm run build:ci"],
  },
  "guchi-apps/db-console": {
    enforced: false,
    stack: "Node（npm）＋Prisma",
    integrationCommands: [NPM_CI, "npm run lint", "npx tsc --noEmit", "npm test", "bash scripts/verify-build.sh"],
    // `verify-build.sh`は使い捨てのMySQL（`mysqld`）を起動して実行する。subpc・macminiのどちらでも通る（#5564）
    requiredTools: ["mysqld"],
  },
  "guchi-apps/stockly": {
    enforced: false,
    stack: "Next.js（pnpm）＋Prisma",
    integrationCommands: [
      "pnpm install --frozen-lockfile",
      "pnpm lint",
      "pnpm typecheck",
      "pnpm test:unit",
      "pnpm build:ci",
      "bash scripts/check-dev-login-disabled.sh",
    ],
  },
  "guchi-apps/meisai-lab": {
    enforced: false,
    stack: "Node（npm）",
    integrationCommands: [NPM_CI, "npm run lint", "npm run typecheck", "npm run build:ci"],
  },
  "guchi-apps/car-care": {
    enforced: false,
    stack: "Node（npm）＋iOS",
    integrationCommands: [NPM_CI, "npm run lint", "npm run build:ci"],
    macBuildCheck: true,
    macScriptDistributed: true,
  },
  "guchi-apps/solitaire": {
    enforced: false,
    stack: "Node（npm・lockfileなし）",
    integrationCommands: ["npm test", "npm run build"],
  },
  // iOS専用（#6426で対象外から移した）。Linuxでできる検査だけで、Swiftのビルドは確かめない
  "guchi-apps/kakitori": {
    enforced: false,
    stack: "iOS（XcodeGen）",
    integrationCommands: [
      `${PYTHON_VENV} && pip install pyyaml && python ios/scripts/check-project.py`,
      "for f in ios/scripts/*.sh; do bash -n \"$f\" || exit 1; done",
      "jq -e '.version | test(\"^[0-9]+\\\\.[0-9]+\\\\.[0-9]+$\")' version.json",
    ],
  },
  "guchi-apps/quiz-live": {
    enforced: false,
    stack: "Cloudflare Workers（npm）",
    integrationCommands: [NPM_CI, "npm run typecheck", "npm test", "npm run build:ci"],
  },
  // Windowsデスクトップアプリ（#6532）。インストールから更新までの確認はWindowsが要るので、agent-tobanの
  // `ci.yml`（windowsランナー）が持つ。ここはLinuxで動く単体テストだけ
  "guchi-apps/agent-toban": {
    enforced: false,
    stack: "Electron（npm）",
    integrationCommands: [NPM_CI, "npm test"],
  },
};

/**
 * iOS検証の前提不足（`ios/scripts/remote-build-check.sh`が未配布）。Linuxの統合検証は止めないが、
 * 導入状態は設定不足になり、`enforced`にもできない（実行時は未確認範囲つきの要確認になる）
 */
export function describeMacSetupGap(repoFullName: string): string | null {
  const config = RELEASE_VERIFICATION_REPOS[repoFullName];
  if (!config?.macBuildCheck || config.macScriptDistributed === true) return null;
  return "iOS検証の`ios/scripts/remote-build-check.sh`が未配布";
}

/** 台帳にも対象外にも載っていない（導入漏れ）。設定が無いだけで検証済みや対象外にしない */
export function isRegisteredForReleaseVerification(repoFullName: string): boolean {
  return repoFullName in RELEASE_VERIFICATION_REPOS || repoFullName in RELEASE_VERIFICATION_EXCLUSIONS;
}

export function getReleaseVerificationConfig(repoFullName: string): ReleaseVerificationRepoConfig {
  return RELEASE_VERIFICATION_REPOS[repoFullName] ?? { enforced: false };
}

/** 統合検証を**真に不要**とする根拠。無ければ`null`（根拠のない対象外を作らない） */
export function describeIntegrationNotApplicable(repoFullName: string): string | null {
  const exclusion = RELEASE_VERIFICATION_EXCLUSIONS[repoFullName];
  if (exclusion) return exclusion;
  return getReleaseVerificationConfig(repoFullName).integrationNotApplicableReason ?? null;
}

/**
 * 統合検証を実行できない**設定不足**の理由。実行できるなら`null`。
 * `not_applicable`にせず失敗として記録し、ゲートを通過させない（#4365）
 */
export function describeIntegrationSetupGap(repoFullName: string): string | null {
  if (describeIntegrationNotApplicable(repoFullName) !== null) return null;
  const config = RELEASE_VERIFICATION_REPOS[repoFullName];
  if (!config) return "このリポジトリはリリース検証の導入台帳に登録されていません（未導入）";
  if (!config.integrationCommands || config.integrationCommands.length === 0) {
    return "このリポジトリには統合検証のコマンドが設定されていません";
  }
  if (config.setupGaps && config.setupGaps.length > 0) {
    return `検証の前提が未整備です: ${config.setupGaps.join("／")}`;
  }
  return null;
}

/** 統合検証の実行ホストを絞る台帳の指定。無ければ`null`（どのホストでもよい） */
export function getRequiredVerifyHosts(repoFullName: string): readonly string[] | null {
  const hosts = getReleaseVerificationConfig(repoFullName).requiredHosts;
  return hosts && hosts.length > 0 ? hosts : null;
}

/**
 * pollerへ渡す統合検証のコマンド列。`requiredTools`があれば、先頭に前提の確認工程を足す（#5561）。
 * 無いツールは終了コード127で落とすので、`evidence_classify_step`が`setup_missing`へ分類する
 */
export function buildIntegrationCommands(repoFullName: string): string[] {
  const config = getReleaseVerificationConfig(repoFullName);
  const commands = [...(config.integrationCommands ?? [])];
  const tools = (config.requiredTools ?? []).filter((tool) => /^[A-Za-z0-9._+-]+$/.test(tool));
  if (commands.length === 0 || tools.length === 0) return commands;
  const check = `for t in ${tools.join(" ")}; do command -v "$t" >/dev/null 2>&1 || { echo "環境の不足: このホストに $t がありません（command not found）" >&2; exit 127; }; done`;
  return [check, ...commands];
}
