import { formatJstWeekday, toJstParts } from "@/lib/format-date-time";
import { buildPullRequestId, parseGithubReferenceUrl, parsePullRequestId } from "@/lib/github-reference";
import type { ReleaseHistoryItem } from "@/lib/github/release-api";
import { parseReleaseBodyTasks } from "@/lib/release-body-tasks";
import type { ConnectedRepository } from "@/types/repository";

/**
 * 全リポジトリ横断の「リリース履歴」画面（#2726）が扱うデータの組み立て。
 *
 * 元データは`fetchRecentReleases`（`lib/github/release-api.ts`）が返す、リポジトリ1件ぶんの
 * GitHub Release一覧。ここでは**複数リポジトリぶんを1本の時系列へ束ねる**ことだけを扱う。
 */

/**
 * 複数リポジトリぶんのリリース一覧を、公開日時の新しい順に1本へ束ねる。
 *
 * **公開時刻が取れないもの（`publishedAt`が`null`）は捨てる。** 時系列に置けない値を
 * 混ぜると、並び順の先頭・末尾どちらに出すべきか決められない（draftの取りこぼれ等、
 * 通常は起きない想定）。
 */
export function mergeReleaseHistory(
  perRepository: readonly (readonly ReleaseHistoryItem[])[],
): ReleaseHistoryItem[] {
  return perRepository
    .flat()
    .filter((entry): entry is ReleaseHistoryItem & { publishedAt: string } => entry.publishedAt !== null)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
}

/**
 * 左メニューで非表示にしたリポジトリぶんを取り除く（#2279。`release-activity.ts`の
 * `selectVisibleReleaseStatuses`と同じ考え方）。**APIの母集団は絞らない**——「すべて表示する」
 * に切り替えたときのために、サーバー側では非表示リポジトリぶんも含めて返す。
 */
export function selectVisibleReleaseHistory(
  entries: readonly ReleaseHistoryItem[],
  repositories: readonly Pick<ConnectedRepository, "fullName" | "hidden">[],
): ReleaseHistoryItem[] {
  const hiddenFullNames = new Set(
    repositories.filter((repo) => repo.hidden).map((repo) => repo.fullName),
  );
  if (hiddenFullNames.size === 0) return [...entries];
  return entries.filter((entry) => !hiddenFullNames.has(entry.repoFullName));
}

/**
 * 1リポジトリぶんのiOS配布の状況（#5214）。一覧より遅れて届くので、`entries`とは別に持って重ねる。
 * 版の判定は`lib/github/ios-release-status.ts`。
 */
export type IosReleaseStatus = {
  repoFullName: string;
  /** 版 → TestFlightへ配布済みのビルド番号 */
  delivered: Record<string, number>;
  /** 版 → 配布が失敗した段階（`null`は段階を特定できなかった失敗） */
  failed: Record<string, string | null>;
  /** 配布が実行中か。実行中は途中の版を「自動配布なし」と示さない */
  hasActiveRun: boolean;
  /** 実行中の配布runのhead_shaが版のコミットと一致し、配布中と確定している版のタグ */
  distributingTags?: string[];
  /**
   * どの版のコミットとも一致しない、再実行でない実行中runのうち最も新しい作成時刻（ISO8601）。
   * 版との対応は推定になる。取れなければ`null`・未定義
   */
  activeRunCreatedAt?: string | null;
  /**
   * この状況を作るときに調べた版のタグ（#6156）。含まれない版（状況を取った後に公開された版）には
   * 「自動配布なし」を付けない
   */
  judgedTags?: string[];
};

/** 配布runが版の公開より少し前に作られていても、その版の配布とみなす幅 */
const IOS_DISTRIBUTING_SLACK_MS = 60 * 60 * 1000;

/**
 * iOS配布の状況をリリース履歴へ重ねる。状況の届いていないリポジトリの版はそのまま返す。
 * 配布済みタグがある版は、過去の失敗runより成功を優先する。
 */
export function applyIosReleaseStatuses(
  entries: readonly ReleaseHistoryItem[],
  statuses: readonly IosReleaseStatus[],
): ReleaseHistoryItem[] {
  if (statuses.length === 0) return [...entries];
  const byRepository = new Map(statuses.map((status) => [status.repoFullName, status]));
  // head_shaが版のコミットと一致する実行中runは、その版の配布と確定する。
  // 一致するrunが無い場合に限り、一致しない初回試行のrunを「状況の無い最新の版」の配布と推定する（#6052）。
  // 古い手動実行などで誤って付かないよう、runが版の公開の1時間前以降に作られている場合に限る。
  const distributingKeys = new Set<string>();
  for (const status of statuses) {
    for (const tag of status.distributingTags ?? []) distributingKeys.add(`${status.repoFullName}\u0000${tag}`);
    if ((status.distributingTags?.length ?? 0) > 0) continue;
    const runMs = status.activeRunCreatedAt ? Date.parse(status.activeRunCreatedAt) : Number.NaN;
    if (!status.hasActiveRun || Number.isNaN(runMs)) continue;
    const latest = entries
      .filter(
        (entry) =>
          entry.repoFullName === status.repoFullName &&
          entry.publishedAt !== null &&
          status.delivered[entry.tagName] === undefined &&
          status.failed[entry.tagName] === undefined,
      )
      .sort((a, b) => Date.parse(b.publishedAt as string) - Date.parse(a.publishedAt as string))[0];
    if (latest && runMs >= Date.parse(latest.publishedAt as string) - IOS_DISTRIBUTING_SLACK_MS) {
      distributingKeys.add(`${latest.repoFullName}\u0000${latest.tagName}`);
    }
  }
  return entries.map((entry) => {
    const status = byRepository.get(entry.repoFullName);
    if (!status) return entry;
    if (distributingKeys.has(`${entry.repoFullName}\u0000${entry.tagName}`)) return { ...entry, iosDistributing: true };
    const build = status.delivered[entry.tagName];
    if (build !== undefined) return { ...entry, iosDeliveredBuild: build };
    const failedStage = status.failed[entry.tagName];
    if (failedStage !== undefined) return { ...entry, iosFailureStage: failedStage };
    // 取り直しの間は前回の状況が重なる。そこで調べていない版は未確定のままにする（#6156）
    const unjudged = status.judgedTags !== undefined && !status.judgedTags.includes(entry.tagName);
    return status.hasActiveRun || unjudged ? entry : { ...entry, iosNotDistributed: true };
  });
}

/** 公開直後は配布runがまだ作られていないことがあるので、この間は状況を取り直す（#6156） */
const IOS_STATUS_RECENT_RELEASE_MS = 30 * 60 * 1000;

/**
 * iOS配布の状況を定期的に取り直す必要があるか（#6156）。配布の実行中か、状況のあるリポジトリに
 * 公開直後で配布の成否が決まっていない版があるときだけ。
 */
export function needsIosStatusPolling(
  entries: readonly ReleaseHistoryItem[],
  statuses: readonly IosReleaseStatus[],
  nowMs: number,
): boolean {
  if (statuses.some((status) => status.hasActiveRun)) return true;
  const repositories = new Set(statuses.map((status) => status.repoFullName));
  return applyIosReleaseStatuses(entries, statuses).some(
    (entry) =>
      repositories.has(entry.repoFullName) &&
      entry.publishedAt !== null &&
      nowMs - Date.parse(entry.publishedAt) < IOS_STATUS_RECENT_RELEASE_MS &&
      entry.iosDeliveredBuild === undefined &&
      entry.iosFailureStage === undefined,
  );
}

/**
 * バージョンバンプだけを行うPRのタイトル。`reusable-release-develop-to-main.yml`が作る
 * 「v${NEW_VERSION}をリリースする」（release/vX.Y.Z→develop）と
 * 「v${DEV_VERSION}をmainへリリースする」（develop→main）の2パターンに一致する（#2807）。
 * develop→mainはマージコミット方式のため、これらのPRタイトルもWhat's Changedの箇条書きに
 * そのまま混ざるが、その回のリリースで何が変わったかを示す情報としては無価値なので、
 * ハイライトの抽出時点で取り除く。
 */
const VERSION_BUMP_TITLE = /^v\d+(?:\.\d+){2}を(?:mainへ)?リリースする$/;

/**
 * 公開した版をdevelopへ戻す同期PRのタイトル（`release-develop-sync-run.ts`の`createSyncPullRequest`。
 * 版を読めなかったときは`main <SHA>`だけになる）。mainの内容を戻すだけで、その回の変更ではない（#5214）。
 */
const DEVELOP_SYNC_TITLE = /^(?:v\S+（main [0-9a-f]+）|main [0-9a-f]+)の公開をdevelopへ同期する$/;

/** 新方式で版を上げて本番へ出すPRのタイトル（`リリース候補 RC-41`）。旧方式の「vX.Y.Zをmainへリリースする」にあたる（#5214） */
const RELEASE_CANDIDATE_TITLE = /^リリース候補 RC-\d+$/;

/**
 * 新方式の公開PR（`release/<番号>`→main）のタイトル。通常公開は`リリース: release/7`、本番の修正だけの
 * 公開（hotfix。#5715）は`本番の修正: release/8`（`publish-flow/branch.ts`の`publishPullRequestTitle`）。
 * 変更の中身は、それぞれ別のPRとして同じ本文に並ぶ（#5920）。
 */
const PUBLISH_TITLE = /^(?:リリース|本番の修正): release\/\d+$/;

/** 本番デプロイの失敗から作る復旧PR（`deploy-recovery-api.ts`。`本番デプロイを復旧する（#12, #13）`） */
const DEPLOY_RECOVERY_TITLE = /^本番デプロイを復旧する（#\d+(?:, #\d+)*）$/;

/**
 * リリースの仕組みが作ったPRのタイトル。利用者の変更ではないので行チェックの対象にせず、
 * 画面では「リリース作業のPR」として別に並べる（#5920。以前は版上げ・同期・RCを隠していた）。
 * **表示を分けるだけで、Release本文は書き換えない**（本文のタスクリストは行チェックの正。#4374）。
 */
const RELEASE_OPERATION_TITLES = [
  VERSION_BUMP_TITLE,
  DEVELOP_SYNC_TITLE,
  RELEASE_CANDIDATE_TITLE,
  PUBLISH_TITLE,
  DEPLOY_RECOVERY_TITLE,
];

/** PRタイトルがリリースの仕組みの作ったもの（版上げ・同期・公開・復旧など）か */
export function isReleaseOperationTitle(text: string): boolean {
  return RELEASE_OPERATION_TITLES.some((title) => title.test(text));
}

/** 抽出した箇条書き1行。`key`は#2982の行チェックが識別子として使う（下記コメント参照） */
export type ReleaseHighlightLine = {
  text: string;
  /**
   * 対応するPRの参照（`owner/repo#123`やPRのURL）。取り出せない手書きの行では
   * `text`自体をフォールバックに使う。
   *
   * **並び順の添字ではなくこちらを識別子にする。** `text`は`VERSION_BUMP_TITLE`のような
   * 絞り込みが後から増減しうる（#2807で実際に増えた）ため、絞り込みの前後で同じ行の
   * 添字がずれる。PRの参照は本文の並び替え・絞り込み条件の変更のどちらにも影響されない。
   */
  key: string;
};

/**
 * GitHubが自動生成したリリース本文（`generate_release_notes: true`）から、
 * 「マージ済みPRタイトルの箇条書き」だけを取り出す。
 *
 * 生の本文は`## What's Changed`の見出しと`**Full Changelog**: <compare URL>`を含み、
 * そのまま出すと「タイムラインで何がリリースされたか」を一目で追えない。**箇条書きの行
 * （`* タイトル by @user in owner/repo#123`）だけを拾い、`by @user in ...`を落として
 * タイトルだけに縮め、リリースの仕組みが作ったPR（版上げ・develop同期・公開・復旧など）は`operationLines`へ分ける。**
 *
 * `max`件を超えるぶんは`moreCount`に残す（画面側は「ほかN件」として出す）。
 */
export function extractReleaseHighlights(
  body: string | null,
  max = 3,
): { lines: ReleaseHighlightLine[]; moreCount: number; operationLines: ReleaseHighlightLine[] } {
  if (!body) return { lines: [], moreCount: 0, operationLines: [] };

  // 通常の箇条書き（`* `・`- `）とタスクリスト（`- [ ]`・`- [x]`。#4374）のどちらも拾う。
  // 引き継ぎ項目として書き足した行（目印付き）は、引き継ぎ元の節で別に出すのでここでは除く
  const allLines = parseReleaseBodyTasks(body)
    .filter((task) => !task.carried)
    .map((task) => ({ text: task.text, key: task.key }))
    // 同じPRが本文へ複数回載ることがある（#4287。8.47.0では同じ4件が2回並んだ）。
    // 先に出たものを残し、同じ`key`の行は捨てる
    .filter((item, index, all) => all.findIndex((other) => other.key === item.key) === index);
  const bulletLines = allLines.filter((item) => !isReleaseOperationTitle(item.text));

  return {
    lines: bulletLines.slice(0, max),
    moreCount: Math.max(0, bulletLines.length - max),
    operationLines: allLines.filter((item) => isReleaseOperationTitle(item.text)),
  };
}

/**
 * 箇条書き行の`key`（`ReleaseHighlightLine.key`）から、アプリ内でPR詳細を開くためのid
 * （`<owner>/<repo>#<番号>`）を取り出す。PRの参照でなければnull（手書きの行など）。
 *
 * **実際のリリース本文の参照は`in https://github.com/owner/repo/pull/123`形式**（GitHubの
 * 自動生成）で、`owner/repo#123`や`#123`は手書き・過去の書式のもの。3つとも受ける。
 * `#123`はリリースを持つリポジトリ（`repoFullName`）のPRとみなす。URLが`/issues/`を指す
 * 場合はPRと決められないのでnullにする。
 */
export function resolveReleasePullRequestId(key: string, repoFullName: string): string | null {
  const fromUrl = parseGithubReferenceUrl(key);
  if (fromUrl) {
    return fromUrl.kind === "pull" ? buildPullRequestId(fromUrl.repositoryFullName, fromUrl.number) : null;
  }
  if (parsePullRequestId(key)) return key;
  const bare = /^#(\d+)$/.exec(key);
  return bare ? buildPullRequestId(repoFullName, Number(bare[1])) : null;
}

/** 日付（日本時間）でグルーピングした1日ぶん */
export type ReleaseHistoryDateGroup = {
  /** `2026-09-02`。Reactのkeyにそのまま使える */
  dateKey: string;
  year: number;
  month: number;
  day: number;
  weekdayLabel: string;
  entries: ReleaseHistoryItem[];
};

/**
 * 日本時間の日付でグルーピングする。
 *
 * **入力は`mergeReleaseHistory`で公開日時の新しい順に並んでいる前提**——ここでは
 * 「直前と同じ日付かどうか」だけを見て新しい日付グループを起こすため、
 * 順不同の配列を渡すと同じ日が複数グループに割れる。
 */
export function groupReleaseHistoryByJstDate(
  entries: readonly ReleaseHistoryItem[],
): ReleaseHistoryDateGroup[] {
  const groups: ReleaseHistoryDateGroup[] = [];
  for (const entry of entries) {
    if (!entry.publishedAt) continue;
    const parts = toJstParts(entry.publishedAt);
    if (!parts) continue;
    const dateKey = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;

    const current = groups.at(-1);
    if (current && current.dateKey === dateKey) {
      current.entries.push(entry);
      continue;
    }
    groups.push({
      dateKey,
      year: parts.year,
      month: parts.month,
      day: parts.day,
      weekdayLabel: formatJstWeekday(entry.publishedAt),
      entries: [entry],
    });
  }
  return groups;
}
