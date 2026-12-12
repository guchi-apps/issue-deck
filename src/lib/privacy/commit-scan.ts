/**
 * コミット（メッセージ・差分の追加行）に登録した語が入っていないかを点検する（#6213）。
 *
 * 呼ぶのはホストのpre-pushフックと履歴の一括点検で、どちらも`git log -p`の出力を
 * `POST /api/dispatch/privacy/inspect-commits`へ送ってくる（解析は`git-log.ts`）。
 * 公開後の新着の点検（#6219。`commit-watch.ts`）は、GitHub APIで取ったコミットを同じ形へ
 * 組み直してここへ通す（`mode=watch`）。
 *
 * **語はサーバーの外へ出さない。** ホストへ返すのは場所（コミット・パス・行）・分類・伏せ字だけで、
 * 該当行の抜粋はDB（本人の画面）にだけ置く——pre-pushの出力はClaude Codeの転記に残るため。
 *
 * 該当は`PrivacyCommitFinding`へ1件ずつ記録する。キーはリポジトリ×場所×語×該当行の中身
 * （`commitFindingKey`）で、**SHAを含めない**。コミットを作り直してもキーが変わらないので、
 * 「問題なし」にした誤検知はpushのたびに止まらず、同じ行が再び見つかっても行は増えない。
 */

import { createHash } from "node:crypto";

import { db } from "@/lib/db";
import { isPushConfigured, sendPushNotification } from "@/lib/notifications/push";
import { notMutedWhere } from "@/lib/notifications/push-kinds";
import { loadPrivacyTermValues } from "@/lib/privacy/check";
import { parseGitLogPatch, type GitLogLine } from "@/lib/privacy/git-log";
import { findPrivacyTermMatches, normalizePrivacyTerm, type PrivacyTermValue } from "@/lib/privacy/match";

export type CommitScanMode = "push" | "history" | "watch";

export type CommitTermHit = {
  commit: string;
  location: string;
  line: number;
  termId: string;
  category: string;
  excerpt: string;
  key: string;
};

/** 長い行（圧縮されたJS・ロックファイルなど）は先頭だけを照合する */
const MAX_LINE_LENGTH = 4000;

/** `PrivacyCommitFinding.location`列（VarChar(1000)）の上限 */
const MAX_LOCATION_LENGTH = 1000;

/** 列に収まらないパスは、ファイル名が残るように先頭を落とす。キーは切り詰める前のパスから作る */
function fitLocation(location: string): string {
  const chars = Array.from(location);
  return chars.length <= MAX_LOCATION_LENGTH ? location : `…${chars.slice(1 - MAX_LOCATION_LENGTH).join("")}`;
}

export function commitFindingKey(location: string, termId: string, text: string): string {
  return createHash("sha256")
    .update(`${location}\n${termId}\n${normalizePrivacyTerm(text)}`)
    .digest("hex");
}

/** 行ごとに語を照合する。同じキー（場所×語×行の中身）は最初の1件だけにまとめる */
export function findCommitTermHits(lines: readonly GitLogLine[], terms: readonly PrivacyTermValue[]): CommitTermHit[] {
  if (terms.length === 0) return [];
  const hits = new Map<string, CommitTermHit>();
  for (const line of lines) {
    const text = line.text.slice(0, MAX_LINE_LENGTH);
    for (const match of findPrivacyTermMatches(text, terms)) {
      const key = commitFindingKey(line.location, match.termId, text);
      if (hits.has(key)) continue;
      hits.set(key, {
        commit: line.commit,
        location: line.location,
        line: line.line,
        termId: match.termId,
        category: match.category,
        excerpt: match.excerpt,
        key,
      });
    }
  }
  return [...hits.values()];
}

/** ホストへ返す1件。**抜粋は入れない** */
export type CommitHitReport = {
  commit: string;
  location: string;
  line: number;
  category: string;
  maskedTerm: string;
  /** 「問題なし」にしてあるもの（pushを止めない） */
  dismissed: boolean;
};

export type CommitInspectionResult = {
  hits: CommitHitReport[];
  /**
   * 新しく要確認になった件数。`watch`では、pre-pushで止めた要確認の行（`source=push`）が
   * 公開済みのコミットで見つかったものも数える（止めた後に`--no-verify`などで公開された）
   */
  opened: number;
  scannedLines: number;
};

async function recordCommitHits(
  repositoryFullName: string,
  hits: readonly CommitTermHit[],
  mode: CommitScanMode,
  now: Date,
): Promise<{ dismissedKeys: Set<string>; opened: number }> {
  const dismissedKeys = new Set<string>();
  if (hits.length === 0) return { dismissedKeys, opened: 0 };
  const existing = await db.privacyCommitFinding.findMany({
    where: { repositoryFullName, findingKey: { in: hits.map((hit) => hit.key) } },
    select: { id: true, findingKey: true, status: true, source: true, commitSha: true },
  });
  const byKey = new Map(existing.map((row) => [row.findingKey, row]));
  let opened = 0;
  for (const hit of hits) {
    const row = byKey.get(hit.key);
    const data = {
      commitSha: hit.commit,
      location: fitLocation(hit.location),
      line: hit.line,
      termId: hit.termId,
      category: hit.category,
      excerpt: hit.excerpt,
      source: mode,
    };
    if (!row) {
      // 別のpush・点検が先に同じキーを登録していたら飛ばす（`create`だと一意制約違反で500になる）。
      // 件数は登録した側だけが数える
      const { count } = await db.privacyCommitFinding.createMany({
        data: [{ repositoryFullName, findingKey: hit.key, ...data, status: "open", detectedAt: now }],
        skipDuplicates: true,
      });
      opened += count;
      continue;
    }
    if (row.status === "dismissed") {
      dismissedKeys.add(hit.key);
      continue;
    }
    // 新着の点検では、「直した」にした行を同じコミットで開き直さない。公開済みのコミットは
    // 履歴を書き換えない限り残り、ブランチを流れるたびに同じ行が見つかるため
    if (mode === "watch" && row.status === "resolved" && row.commitSha === hit.commit) continue;
    // 解消済みにした行がまた入ってきたら要確認へ戻す
    const reopened = row.status !== "open";
    // pre-pushで止めた（未公開のはずの）行が公開済みのコミットで見つかった。`source`を`watch`へ
    // 書き換えるので、知らせるのは1回だけ
    const published = mode === "watch" && row.status === "open" && row.source === "push";
    await db.privacyCommitFinding.update({
      where: { id: row.id },
      data: { ...data, status: "open", ...(reopened ? { detectedAt: now } : {}) },
    });
    if (reopened || published) opened += 1;
  }
  return { dismissedKeys, opened };
}

/**
 * pushを止めたことを本人へ知らせる。pushするのはエージェントのことが多く、端末の表示は
 * 本人に届かないため。**本文に語も抜粋も入れない**（ロック画面に出るため）。
 */
export async function notifyCommitFinding(
  repository: { fullName: string; installationId: string },
  count: number,
  mode: "push" | "watch" = "push",
) {
  try {
    if (!isPushConfigured()) return;
    const targets = await db.pushSubscription.findMany({
      where: {
        user: {
          userInstallations: { some: { installationId: repository.installationId } },
          ...notMutedWhere("privacy"),
        },
      },
      select: { id: true, endpoint: true, p256dh: true, auth: true },
    });
    if (targets.length === 0) return;
    await sendPushNotification(
      targets,
      mode === "push"
        ? {
            title: "伏せたい語を含むpushを止めました",
            body: `${repository.fullName}へのコミットに${count}件。設定＞公開情報の点検で確認してください`,
            url: "/dashboard",
            tag: `privacy-commit:${repository.fullName}`,
          }
        : {
            title: "公開済みのコミットに伏せたい語が見つかりました",
            body: `${repository.fullName}の新しいコミットに${count}件。設定＞公開情報の点検で確認してください`,
            url: "/dashboard",
            tag: `privacy-commit-watch:${repository.fullName}`,
          },
    );
  } catch (error) {
    console.error("[privacy] コミットの点検のPush通知に失敗しました", repository.fullName, error);
  }
}

export async function inspectCommitPatch(
  repository: { fullName: string; installationId: string },
  raw: string,
  mode: CommitScanMode,
  options: { terms?: PrivacyTermValue[]; now?: Date } = {},
): Promise<CommitInspectionResult> {
  const lines = parseGitLogPatch(raw);
  const terms = options.terms ?? (await loadPrivacyTermValues());
  const hits = findCommitTermHits(lines, terms);
  const { dismissedKeys, opened } = await recordCommitHits(repository.fullName, hits, mode, options.now ?? new Date());

  const masks = new Map(
    (
      await db.privacyTerm.findMany({
        where: { id: { in: [...new Set(hits.map((hit) => hit.termId))] } },
        select: { id: true, maskedValue: true },
      })
    ).map((row) => [row.id, row.maskedValue]),
  );
  const reports = hits.map((hit) => ({
    commit: hit.commit,
    location: hit.location,
    line: hit.line,
    category: hit.category,
    maskedTerm: masks.get(hit.termId) ?? "●●",
    dismissed: dismissedKeys.has(hit.key),
  }));

  const blocking = reports.filter((report) => !report.dismissed).length;
  // `watch`の通知は呼び出し側がリポジトリ単位にまとめて送る（`opened`を足し合わせる）
  if (mode === "push" && blocking > 0) await notifyCommitFinding(repository, blocking);
  return { hits: reports, opened, scannedLines: lines.length };
}
