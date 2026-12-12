import { AsyncLocalStorage } from "node:async_hooks";

/**
 * GitHub APIの呼び出しを用途（機能）別に集計するためのプロセス内計測。
 *
 * GitHubは`/rate_limit`でもレスポンスヘッダでも「カテゴリ別の合計」しか返さず、どの機能が
 * どれだけ消費したかの内訳を得る手段が無い。そのため、アプリ側で自分の発信を数える。
 *
 * 直近24時間ぶんを5分バケットのリングバッファに保持する（プロセス内メモリが本体）。
 * バケットが繰り上がるたびに直前に閉じたバケットを`onBucketClosed()`のリスナーへ通知し、
 * 呼び出し元（`src/instrumentation.ts`）がDBへ永続化することで、再起動やデプロイをまたいでも
 * 直近24時間ぶんの集計を維持できる（起動時は`loadPersistedBuckets()`でDBの内容をメモリへ
 * 復元する）。DBへの反映は非同期・ベストエフォートであり、メモリ上の集計自体はDBの有無に
 * 依存せず単体でも動作する（既存の単体テストはDB非依存のまま成立する）。
 * 用途の指定は`withGithubApiFeature()`でリクエスト単位に文脈として持たせ、
 * GitHub APIを叩く各関数の引数を増やさずに済ませている。
 *
 * この計測はプロセス単位で、ユーザー・セッション・デバイスによるフィルタを持たない
 * （単一プロセスでデプロイされている前提に暗黙的に依存している。複数インスタンス構成に
 * なるとインスタンスごとに集計が分裂する。DB永続化後もこの制約は変わらない）。
 *
 * 7日・30日規模への集計拡張は本モジュールのスコープ外（別途永続化戦略の検討が必要）。
 */

export const GITHUB_API_FEATURES = [
  { key: "issue_list_workflow_running", label: "一覧の実行状況ポーリング" },
  { key: "issue_detail_workflow_run", label: "詳細の実行状況ポーリング" },
  // 元はCI状態だけを返していたが、#1339でタイトル・状態もあわせて返すようになった。
  // 消費するリクエスト数は変わっていないため、過去の集計と分断しないようキーは据え置く。
  { key: "pull_request_ci", label: "Issueの対応PRの取得" },
  { key: "pull_request_link_fallback", label: "PR紐付けのフォールバック検索" },
  { key: "release_status", label: "リリース進捗ポーリング" },
  // 元は「mainマージ待ち確認」だったが、#1117でリリース状況（実行中・失敗も含む）を返す
  // ようになった。過去の集計と分断しないようキーは据え置き、ラベルだけ実態に合わせている。
  { key: "release_pending_merges", label: "リリース状況の一括確認" },
  { key: "release_history", label: "リリース履歴の取得" },
  // リリース開始方式の判定（#5367）。ブランチ画面・スマホから複数リポジトリぶんを一斉に呼ぶため分けて数える
  { key: "release_start_mode", label: "リリース開始方式の判定" },
  // リリース画面のiOS（TestFlight）配布結果（#3626）。**リリース画面を開いている間だけ**、
  // runの一覧・jobs・判定ジョブの注釈・配布済みタグの4リクエストを消費する
  { key: "ios_testflight", label: "iOS配布結果の取得" },
  // ブランチ画面のリリース束からのiOS配布の起動（#3644）。押したときだけ数リクエストを消費する
  { key: "ios_testflight_dispatch", label: "iOS配布の起動" },
  { key: "shared_token_check", label: "共有トークンの使用状況チェック" },
  // iOS拡張一覧（#3708）。画面を開いたときと、件数表示のためアプリを開いたとき（キャッシュ1時間。#6015）に、1リポジトリにつきツリー1回＋拡張らしいSwiftファイルのBlob（最大40。SHAが同じなら取り直さない）を取る。画面の結果は5分キャッシュする
  { key: "ios_extensions", label: "iOS拡張一覧の取得" },
  // 左メニュー・スマホのフッタータブに出す未確認件数（#2951）。**常時5分間隔でポーリング**
  // するが、「確認を追う対象」に選んだリポジトリが無いユーザーはGitHub APIを呼ばない
  { key: "release_unchecked_count", label: "リリース未確認件数のポーリング" },
  // 共通知識画面（#2912）。**画面を開いたときだけ**消費し、結果は5分キャッシュする。
  // 1回につきGraphQLを最大4回（共有知識のファイル1回＋知見メモの検索3ページ）
  { key: "knowledge_board", label: "共通知識の取得" },
  // 共通知識の反映PRの自動マージ（#3645）。間隔（既定10分）ごとにREST 1回＋反映PR1件につき1回。
  { key: "knowledge_promotion_merge", label: "共通知識の反映PRの自動マージ" },
  { key: "pull_request_list", label: "PR一覧の取得" },
  { key: "branch_flow", label: "ブランチ状況の取得" },
  // ブランチ画面の「過去のリリース」で古い版を遡ったとき（#4844）。**押したときだけ**、
  // develop宛1ページ＋main宛0〜3ページを取る
  { key: "branch_flow_history", label: "過去のリリースの追加取得" },
  { key: "deploy_status", label: "本番デプロイ状況の取得" },
  // デプロイ・CIの実行の内訳（#2777）。**パネルを開いている間だけ**消費する。1回につき
  // run・jobsの2リクエストで、過去の実績は10分キャッシュされるため初回だけ2回増える。
  { key: "workflow_run_progress", label: "実行の内訳の取得" },
  { key: "pull_request_detail", label: "PR詳細（本文・コメント）の取得" },
  { key: "pull_request_files", label: "PR詳細の変更ファイル一覧の取得" },
  // 変更ファイル一覧を開いたときと同じエンドポイントを再度叩くが、「差分を表示」押下という
  // 別の操作から呼ばれるため、消費の内訳を分けて見られるようキーも分ける（#3383）。
  { key: "pull_request_file_diff", label: "PR詳細の変更ファイル差分の取得" },
  { key: "pull_request_changes", label: "マージ確認の変更点の取得" },
  { key: "release_changes", label: "リリース起動確認の反映内容の取得" },
  // マージ確認のレビュー指摘（#2849）。**PR詳細の「修正Issueを起案」「修正を依頼」を押したときだけ**
  // 消費する（対象PRの本体とコメントで2リクエスト。#3333でIssue詳細からは取らなくなった）
  { key: "pull_request_review_comment", label: "マージ確認のレビュー指摘の取得" },
  { key: "issue_comments", label: "コメント取得" },
  // 「コードレビュー」ビューの一覧に出す結果の要約（#2855）。**並んでいるレビューIssueの数
  // だけ**コメントを取る（ポーリングはしない）。結果が返った後の要約は動かないので、
  // コメント件数が変わらない間はプロセス内キャッシュで返し、GitHubへは行かない
  { key: "code_review_summary", label: "レビュー結果の一覧表示" },
  // 「コードレビュー」ビューのリポジトリ別の枠（#3092）。前回レビュー以降に入ったPRの件数を
  // 検索APIの`total_count`で取る。ビューを開いたときだけ引き、プロセス内キャッシュで返す
  { key: "code_review_merged_prs", label: "レビュー以降に入ったPRの件数" },
  { key: "sub_issues", label: "子Issueの取得" },
  { key: "repo_meta", label: "ラベル・担当者の取得" },
  { key: "issue_write", label: "Issueの作成・更新・削除・移動" },
  { key: "comment_write", label: "コメントの投稿・編集・削除" },
  { key: "workflow_cancel", label: "実行のキャンセル" },
  { key: "pull_request_merge", label: "PRのマージ" },
  // 「マージしない」（#2780）。マージせずにPRをクローズするときだけ消費する。
  { key: "pull_request_close", label: "PRのクローズ（マージしない）" },
  // PR詳細の「編集」（#3161）。タイトル・本文を保存したときだけ消費する。
  { key: "pull_request_update", label: "PRのタイトル・本文の更新" },
  // PR詳細の「レビュー可能にする」（#4453）。ドラフトを解除したときだけ消費する。
  { key: "pull_request_ready_for_review", label: "ドラフトPRのレビュー可能化" },
  // PR詳細の「最新のbaseを取り込む」「CIを再実行」（#4626）。押したときだけ消費する。
  { key: "pull_request_update_branch", label: "PRへの最新baseの取り込み" },
  { key: "pull_request_ci_rerun", label: "PRのCI再実行" },
  // PR詳細の「AIレビューを再実行」（#5158）。押したときだけ消費する。
  { key: "pull_request_review_rerun", label: "PRのAIレビュー再実行" },
  { key: "pull_request_review_ack", label: "レビュー指摘の確認済み記録" },
  { key: "pull_request_review_fix_session", label: "レビュー指摘をIssueのセッションで直す" },
  { key: "pull_request_repair", label: "PRの自動修復の起動" },
  // PR詳細の対応パネル（#4482）。レビュー指摘への修正を紐づくIssueへ依頼したときだけ消費する。
  { key: "pull_request_fix_request", label: "レビュー指摘の修正依頼" },
  // バックアップCI（#4065）の手動起動。PR・baseの検査定義の取得と共通チェックの発行
  // コンフリクトしたPRの巡回検知（#2116）。PR一覧のRESTはETagが効くので、実際に消費するのは
  // コンフリクトしているPRがあるときのGraphQLと起動だけ。
  { key: "conflict_sweep", label: "コンフリクトの巡回検知" },
  { key: "release_dispatch", label: "リリースの起動" },
  { key: "publish_flow", label: "新方式の公開フロー" },
  { key: "deploy_dispatch", label: "本番デプロイの起動" },
  // 本番デプロイ失敗の巡回検知（#2236）。最新runのRESTはETagが効くので、実際に消費するのは
  // 失敗しているリポジトリがあるときの起票・更新・クローズだけ。
  { key: "deploy_failure_sweep", label: "デプロイ失敗の巡回検知" },
  // iOS配布失敗の巡回検知（#3745）。対象は`webview-ios-repos.ts`のリポジトリだけで、最新runのRESTはETagが効く。
  { key: "ios_distribution_failure_sweep", label: "iOS配布失敗の巡回検知" },
  // 必須チェックのずれの巡回検知（#5313）。1時間に1回、REST数本。
  { key: "required_checks_drift_sweep", label: "必須チェックのずれの巡回検知" },
  // developへのマージ後に取り残された進捗の巡回回収（#2294）。GitHub Actionsの
  // `develop-merge-sweep`・`manual-step-label`をここへ移した。対象Issueの
  // PR一覧はETagが効くので、実際に消費するのは進める・通知するときだけ。
  { key: "progress_sweep", label: "進捗の取り残しの巡回回収" },
  // 本番へのマージ待ちの巡回通知（#2376）。リリースworkflowを持つリポジトリごとに
  // `main`宛のopen PR一覧をREST 1回。リリースPRがあるときだけCI状態のGraphQLが1回増える。
  { key: "release_merge_push", label: "本番マージ待ちの巡回通知" },
  // 実行機待ちで取り残された自動レビューの巡回検知（#5215）。develop向けのopen PRがあるリポジトリ
  // ごとにGraphQLが1回。やり直すときだけrunの取得・再実行などが増える。
  { key: "review_stall_rescue", label: "取り残された自動レビューの巡回検知" },
  // 以下はpollerが巡回ごとに叩くのに機能キーが無く、`other`へ混ざっていた経路（#5382）。
  // 本番の実測で`other`が全体の約半分を占め、どの巡回が出しているのかを切り分けられなかったため分けた
  { key: "release_fix_sweep", label: "リリース候補の修正系列の巡回" },
  { key: "deploy_recovery_sweep", label: "本番復旧系列の巡回" },
  { key: "release_completion_sweep", label: "リリース完了系列の巡回" },
  { key: "release_autopilot_sweep", label: "本番公開の全自動の巡回" },
  { key: "develop_sync_sweep", label: "本番公開後のdevelop同期の巡回" },
  { key: "rc_production_sweep", label: "リリース候補の稼働確認の巡回" },
  { key: "rebuild_history_sweep", label: "リリース作り直し履歴の掃除" },
  { key: "dependency_wait_sweep", label: "依存待ちの巡回" },
  { key: "parent_run_sweep", label: "親Issueの子の起動の巡回" },
  { key: "pr_review_resume_sweep", label: "PRレビュー後のマージ判定の再開" },
  // リリース画面の候補表示（10秒ポーリング）。画面を開いている間だけ消費する
  { key: "release_rc", label: "リリース候補の状況の取得" },
  // mainへマージしたのにデプロイが起動していないものの巡回検知と起動し直し（#2703）。
  // **見張っているマージがある間だけ**消費する（見張り1件につき直近runの一覧をREST 1回）。
  // 見張りはマージ後の猶予（既定90秒）で畳まれるので、mainへのマージ1回につき3〜4回で終わる。
  { key: "deploy_launch_sweep", label: "デプロイ起動漏れの巡回検知" },
  // リリース完了の巡回通知（#2725）。リポジトリごとに`releases/latest`をREST 1回。
  // **ETagが効くのでリリースが増えない間は消費しない**。新しいリリースを見つけたときだけ、
  // そのタグ時点の`.github/release-notes.md`の取得が1回増える。
  { key: "release_push", label: "リリース完了の巡回通知" },
  // 添付画像の参照の巡回収集（#2475）。リポジトリごとにIssueコメントの一覧を`since`で差分取得
  // する。**初回のバックログだけ重く**（1リポジトリ最大10ページ＝1,000件）、読み切った後は
  // 前回以降に更新されたコメントしか返らないので1リポジトリ1リクエストに落ち着く。
  { key: "image_cleanup_sweep", label: "添付画像の参照の巡回収集" },
  { key: "secrets_sync", label: "シークレット同期の起動" },
  // 公開情報の点検（#6212・#6219）。一括点検は設定から押したときだけ、公開リポジトリのIssueコメントを
  // 100件ずつ全ページ読む。新着コミットの点検はpollerの`claim`に相乗りして15分に1回、
  // リポジトリごとのブランチ一覧＋先端が進んだブランチの`compare`＋未照合のコミット1件ずつ
  { key: "privacy_scan", label: "公開情報の点検" },
  // 元は「Issueの再同期」(`sync`)として計上していたが、実態は共有ワークフローのタグ確認で、
  // 消費量も大きかったため#1503で分けた（同時にGraphQLへ寄せて消費自体を減らしている）
  { key: "workflow_tags", label: "共有ワークフローのタグ確認" },
  // Claudeレビューの実行条件（#2948）。設定＞フリート運用のカードを開いたときだけ、
  // インストールごとにGraphQLを「雛形1回＋リポジトリ5件ずつ」読む
  { key: "review_gates", label: "Claudeレビュー実行条件の確認" },
  { key: "progress_report", label: "進捗のProject反映" },
  { key: "sync", label: "Issueの再同期" },
  { key: "repo_sync", label: "リポジトリの再同期" },
  { key: "setup", label: "セットアップ・インストール" },
  // 新規アプリの立ち上げ（#2188）。空き確認（vpsのREADMEとvhostの読み取り）と、
  // リポジトリ作成・Issue一式の起票。年に数回の操作なので他とは分けて数える
  { key: "new_app_launch", label: "新規アプリの立ち上げ" },
  // Actionsの消費量（#2212）。設定の「状態」を開いている間だけ、organizationごとに1回読む。
  // ETagの条件付きGETに載っているため、内容が変わらない間は304になり計上されない
  { key: "actions_billing", label: "Actions消費量の取得" },
  { key: "other", label: "その他" },
] as const;

export type GithubApiFeature = (typeof GITHUB_API_FEATURES)[number]["key"];

const FEATURE_LABELS = new Map<string, string>(
  GITHUB_API_FEATURES.map((feature) => [feature.key, feature.label]),
);

/** 集計の時間分解能。直近1時間の集計を実際の1時間に近づけるため、1時間より細かく刻む */
const BUCKET_MS = 5 * 60_000;

/** 保持する期間 */
export const USAGE_WINDOW_MS = 24 * 60 * 60_000;

const HOUR_MS = 60 * 60_000;

type Bucket = {
  /** バケットの開始時刻（BUCKET_MSで切り捨てたepoch ms） */
  startedAt: number;
  /** `feature\tendpoint` -> 呼び出し回数 */
  counts: Map<string, number>;
};

export type ClosedGithubApiUsageBucketEntry = {
  feature: GithubApiFeature;
  endpoint: string;
  count: number;
};

export type ClosedGithubApiUsageBucket = {
  /** バケットの開始時刻（BUCKET_MSで切り捨てたepoch ms） */
  startedAt: number;
  entries: ClosedGithubApiUsageBucketEntry[];
};

type BucketClosedListener = (bucket: ClosedGithubApiUsageBucket) => void;

/**
 * 集計・リスナー・用途の文脈の置き場。**`globalThis`へ載せる**（#2360）。
 *
 * Next.jsは`instrumentation.ts`とRoute Handlerを別のバンドルへ入れるため、素朴に
 * モジュールスコープへ持つと**同じファイルの実体が2つでき、起動時に登録した永続化の
 * リスナーが記録側から見えない**（実測でリスナー0件のまま、`GithubApiUsageBucket`へ
 * 1行も書かれていなかった）。開発時のHMRでも実体が増える。`lib/db.ts`のPrismaClientと
 * 同じ形で1つに寄せる。`AsyncLocalStorage`も同じ理由で共有し、`withGithubApiFeature()`を
 * 呼んだ側と`recordGithubApiCall()`が別バンドルでも用途を引き継げるようにする。
 *
 * `buckets`は開始時刻の昇順に保つ。
 */
type GithubApiUsageState = {
  buckets: Bucket[];
  listeners: BucketClosedListener[];
  featureStore: AsyncLocalStorage<GithubApiFeature>;
};

const globalForUsage = globalThis as unknown as { githubApiUsage?: GithubApiUsageState };

const state: GithubApiUsageState = (globalForUsage.githubApiUsage ??= {
  buckets: [],
  listeners: [],
  featureStore: new AsyncLocalStorage<GithubApiFeature>(),
});

/**
 * バケットが繰り上がる（新しい5分バケットが作られる）たびに、直前に閉じたバケットを渡して
 * `listener`を呼ぶ。永続化（DB書き込み）など、集計ロジック自体とは独立した副作用の登録に使う。
 */
export function onBucketClosed(listener: BucketClosedListener): void {
  state.listeners.push(listener);
}

function notifyBucketClosed(bucket: Bucket): void {
  if (state.listeners.length === 0) return;
  const entries = [...bucket.counts].map(([key, count]) => {
    const [feature, endpoint] = key.split("\t");
    return { feature: feature as GithubApiFeature, endpoint, count };
  });
  for (const listener of state.listeners) listener({ startedAt: bucket.startedAt, entries });
}

/**
 * `fn`の実行中に発生したGitHub API呼び出しを`feature`として計上する。
 * ルートハンドラの本体を包んで使う。
 */
export function withGithubApiFeature<T>(feature: GithubApiFeature, fn: () => T): T {
  return state.featureStore.run(feature, fn);
}

/** 現在の用途。文脈が設定されていない場合は`other`として計上する */
export function currentGithubApiFeature(): GithubApiFeature {
  return state.featureStore.getStore() ?? "other";
}

/**
 * GitHub APIのURLを、集計しやすい形（可変部分をプレースホルダに置換したパス）へ正規化する。
 * 例: `https://api.github.com/repos/guchi-apps/issue-deck/issues/123/comments?per_page=100`
 *     -> `/repos/{owner}/{repo}/issues/{n}/comments`
 */
export function toEndpointLabel(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    // 相対URLや不正な値でも計測は落とさない
    pathname = url.split("?")[0];
  }

  const segments = pathname.split("/").filter((segment) => segment !== "");
  const normalized = segments.map((segment, index) => {
    if (segments[0] === "repos" && index === 1) return "{owner}";
    if (segments[0] === "repos" && index === 2) return "{repo}";
    if (/^\d+$/.test(segment)) return "{n}";
    if (/^[0-9a-f]{40}$/i.test(segment)) return "{sha}";
    // `compare/{base}...{head}`・`releases/tags/{tag}`は組・タグごとに別の行へ割れ、
    // 上位を見ても合計が分からなくなる（#5382の実測で同じ経路のcompareが十数行に散った）
    if (segments[index - 1] === "compare" && segment.includes("...")) return "{base}...{head}";
    if (segments[index - 2] === "releases" && segments[index - 1] === "tags") return "{tag}";
    return segment;
  });

  return `/${normalized.join("/")}`;
}

function bucketStartAt(now: number): number {
  return Math.floor(now / BUCKET_MS) * BUCKET_MS;
}

/** 正時（0分）を起点とした、現在の1時間ウィンドウの開始時刻を返す */
function currentHourStartAt(now: number): number {
  return Math.floor(now / HOUR_MS) * HOUR_MS;
}

function pruneBuckets(now: number): void {
  const oldest = now - USAGE_WINDOW_MS;
  state.buckets = state.buckets.filter((bucket) => bucket.startedAt >= oldest);
}

/** GitHub APIの呼び出しを1件計上する */
export function recordGithubApiCall(
  url: string,
  options: { feature?: GithubApiFeature; now?: number } = {},
): void {
  const now = options.now ?? Date.now();
  const feature = options.feature ?? currentGithubApiFeature();
  const key = `${feature}\t${toEndpointLabel(url)}`;

  pruneBuckets(now);

  const startedAt = bucketStartAt(now);
  let bucket = state.buckets.at(-1);
  if (!bucket || bucket.startedAt !== startedAt) {
    // 直前のバケットより後ろに進む場合のみ、そのバケットは書き込みを終えたとみなして通知する
    // （時刻が巻き戻った場合のバックデート挿入では、既存の最新バケットはまだ閉じていない）
    if (bucket && bucket.startedAt < startedAt) notifyBucketClosed(bucket);
    bucket = { startedAt, counts: new Map() };
    state.buckets.push(bucket);
    // 時刻が巻き戻った場合（NTP補正など）でも昇順を保つ
    state.buckets.sort((a, b) => a.startedAt - b.startedAt);
  }

  bucket.counts.set(key, (bucket.counts.get(key) ?? 0) + 1);
}

/**
 * DBなど外部から読み込んだバケットの内容をメモリへ流し込む。起動時に一度呼ぶ想定
 * （既存のメモリ上の集計へ加算するため、複数回呼んでも壊れないが通常は起動時の1回のみ）。
 */
export function loadPersistedBuckets(persisted: ClosedGithubApiUsageBucket[], now: number = Date.now()): void {
  for (const persistedBucket of persisted) {
    const startedAt = bucketStartAt(persistedBucket.startedAt);
    let bucket = state.buckets.find((candidate) => candidate.startedAt === startedAt);
    if (!bucket) {
      bucket = { startedAt, counts: new Map() };
      state.buckets.push(bucket);
    }
    for (const entry of persistedBucket.entries) {
      const key = `${entry.feature}\t${entry.endpoint}`;
      bucket.counts.set(key, (bucket.counts.get(key) ?? 0) + entry.count);
    }
  }
  state.buckets.sort((a, b) => a.startedAt - b.startedAt);
  pruneBuckets(now);
}

export type GithubApiUsageEndpoint = {
  endpoint: string;
  currentHour: number;
  /** 直近60分（ローリング）。バケットが5分刻みのため、5分未満の誤差を含む */
  last60min: number;
  last24h: number;
};

/**
 * GraphQL（`POST /graphql`）として計上した呼び出しのエンドポイント名（#5438）。
 *
 * `githubGraphql`も`githubFetch`を通るため同じ計測に載るが、GitHubのレート制限ではRESTの`core`とは
 * **別の枠**（`graphql`）に数えられる。混ぜたままだとREST枠の内訳が実消費より大きく見え（#5438の実測で
 * 計測6,706件に対しREST実消費は約4,134件）、`measuredInWindow`との突き合わせも狂うため分けて集計する。
 */
export const GRAPHQL_ENDPOINT = "/graphql";

/** 集計の3つの窓 */
export type GithubApiUsageCounts = { currentHour: number; last60min: number; last24h: number };

export type GithubApiUsageFeature = {
  key: GithubApiFeature;
  label: string;
  /** 以下3つはRESTだけの呼び出し数（GraphQLは`graphql`に分ける。#5438） */
  currentHour: number;
  last60min: number;
  last24h: number;
  /** GraphQLの呼び出し数（RESTとは別の枠。参考値） */
  graphql: GithubApiUsageCounts;
  /** RESTのエンドポイント。呼び出し数の多い順（`/graphql`は含めない） */
  endpoints: GithubApiUsageEndpoint[];
};

export type GithubApiUsageSummary = {
  /**
   * 計測を開始した時刻(epoch ms)。現在保持している最古バケットの開始時刻（DBから復元した分を
   * 含む）で、保持データが無ければ現在時刻になる。24時間より古いデータは持たないため、
   * 最大でも「現在時刻の24時間前」までしか遡らない。
   */
  measuringSince: number;
  /** 現在の1時間ウィンドウ（正時起点）の開始時刻(epoch ms) */
  currentHourStartedAt: number;
  /** 以下3つはRESTだけの合計（#5438） */
  totalCurrentHour: number;
  totalLast60min: number;
  totalLast24h: number;
  /** GraphQLの合計（RESTとは別の枠。参考値） */
  totalGraphql: GithubApiUsageCounts;
  /** RESTの直近60分の呼び出し数が多い順 */
  features: GithubApiUsageFeature[];
};

/** 用途別・エンドポイント別に集計した直近の消費状況を返す */
export function getGithubApiUsageSummary(now: number = Date.now()): GithubApiUsageSummary {
  pruneBuckets(now);

  const currentHourStartedAt = currentHourStartAt(now);
  const rollingStart = bucketStartAt(now - HOUR_MS);
  const totals = new Map<string, { currentHour: number; last60min: number; last24h: number }>();

  for (const bucket of state.buckets) {
    // バケットの開始時刻が現在の正時起点1時間ウィンドウ内なら数える（ローリング60分ではない）
    const withinCurrentHour = bucket.startedAt >= currentHourStartedAt;
    for (const [key, count] of bucket.counts) {
      const total = totals.get(key) ?? { currentHour: 0, last60min: 0, last24h: 0 };
      total.last24h += count;
      if (bucket.startedAt >= rollingStart) total.last60min += count;
      if (withinCurrentHour) total.currentHour += count;
      totals.set(key, total);
    }
  }

  const byFeature = new Map<GithubApiFeature, GithubApiUsageFeature>();
  for (const [key, total] of totals) {
    const [featureKey, endpoint] = key.split("\t");
    const feature = featureKey as GithubApiFeature;
    const entry = byFeature.get(feature) ?? {
      key: feature,
      label: FEATURE_LABELS.get(feature) ?? feature,
      currentHour: 0,
      last60min: 0,
      last24h: 0,
      graphql: { currentHour: 0, last60min: 0, last24h: 0 },
      endpoints: [],
    };
    if (endpoint === GRAPHQL_ENDPOINT) {
      entry.graphql.currentHour += total.currentHour;
      entry.graphql.last60min += total.last60min;
      entry.graphql.last24h += total.last24h;
    } else {
      entry.currentHour += total.currentHour;
      entry.last60min += total.last60min;
      entry.last24h += total.last24h;
      entry.endpoints.push({ endpoint, currentHour: total.currentHour, last60min: total.last60min, last24h: total.last24h });
    }
    byFeature.set(feature, entry);
  }

  const features = [...byFeature.values()]
    .map((feature) => ({
      ...feature,
      endpoints: feature.endpoints.sort((a, b) => b.last60min - a.last60min || b.last24h - a.last24h),
    }))
    .sort(
      (a, b) =>
        b.last60min - a.last60min ||
        b.last24h - a.last24h ||
        b.graphql.last60min - a.graphql.last60min ||
        b.graphql.last24h - a.graphql.last24h,
    );

  const sum = (pick: (feature: GithubApiUsageFeature) => number) =>
    features.reduce((total, feature) => total + pick(feature), 0);

  return {
    measuringSince: state.buckets[0]?.startedAt ?? now,
    currentHourStartedAt,
    totalCurrentHour: sum((feature) => feature.currentHour),
    totalLast60min: sum((feature) => feature.last60min),
    totalLast24h: sum((feature) => feature.last24h),
    totalGraphql: {
      currentHour: sum((feature) => feature.graphql.currentHour),
      last60min: sum((feature) => feature.graphql.last60min),
      last24h: sum((feature) => feature.graphql.last24h),
    },
    features,
  };
}

/**
 * `sinceMs`以降に計上した**REST**の呼び出しの合計（全用途。GraphQLは別の枠なので数えない。#5438）。GitHubのレート制限の窓（リセット時刻の1時間前から）と
 * 突き合わせるのに使う（#5373）。バケットが5分刻みのため、`sinceMs`を含むバケットは丸ごと数える
 * （最大5分ぶん多めに出る）。
 */
export function countGithubApiCallsSince(sinceMs: number, now: number = Date.now()): number {
  pruneBuckets(now);
  const from = bucketStartAt(sinceMs);
  let total = 0;
  for (const bucket of state.buckets) {
    if (bucket.startedAt < from) continue;
    for (const [key, count] of bucket.counts) {
      if (key.endsWith(`\t${GRAPHQL_ENDPOINT}`)) continue;
      total += count;
    }
  }
  return total;
}

/** テスト用に計測結果・`onBucketClosed`のリスナー登録を空にする */
export function resetGithubApiUsage(): void {
  state.buckets = [];
  state.listeners.length = 0;
}
