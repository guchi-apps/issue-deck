/**
 * 公開リポジトリへの個人情報の混入を点検する本体（#6212）。
 *
 * 2つの判定を重ねる。
 * 1. **登録した語との照合**（`match.ts`）。勤務先・商品名のような固有名は、書き手が登録した語でしか
 *    確実に見分けられない。語はDBに暗号化して置き、照合はサーバー内で行う
 * 2. **Jevの判定**（はい/いいえの確率）。「職場で使っている〜」のように固有名を書かずに勤務先を
 *    連想させる記述を拾う。**送るのは本文だけで、登録した語は送らない。** 回数を抑えるため、
 *    勤務・業務に触れる手掛かり語（`hasWorkHint`）を含む本文か、語に当たった本文だけを送る
 *
 * 見つけた結果はissue-deckのDB（`PrivacyFinding`）とPush通知にだけ出す。**GitHubへは何も書かない**
 * ——公開リポジトリへ「この語が個人情報です」と書けば、それ自体が漏えいになる。
 */

import { createHash } from "node:crypto";

import { decryptSecret } from "@/lib/crypto/secret-cipher";
import { db } from "@/lib/db";
import { issueLinkPath } from "@/lib/issue-link";
import { isPushConfigured, sendPushNotification } from "@/lib/notifications/push";
import { notMutedWhere } from "@/lib/notifications/push-kinds";
import {
  findPrivacyTermMatches,
  hasWorkHint,
  PRIVACY_AI_THRESHOLD,
  type PrivacyTermMatch,
  type PrivacyTermValue,
} from "@/lib/privacy/match";
import { askSystemOne, readNoulAnswer } from "@/lib/typesafe/system-one";

/** Jevへ渡す本文の上限（長い本文は先頭だけで判断させる） */
const MAX_AI_TEXT_LENGTH = 6000;

/** 復号した語の一時保持。Webhookが続けて届いても毎回復号しない */
const TERMS_CACHE_MS = 60_000;
let termsCache: { at: number; terms: PrivacyTermValue[] } | null = null;

export function clearPrivacyTermsCache(): void {
  termsCache = null;
}

/** 登録した語を復号して返す。**戻り値をサーバーの外へ出さない** */
export async function loadPrivacyTermValues(now = Date.now()): Promise<PrivacyTermValue[]> {
  if (termsCache && now - termsCache.at < TERMS_CACHE_MS) return termsCache.terms;
  const rows = await db.privacyTerm.findMany({ select: { id: true, encryptedValue: true, category: true } });
  const terms: PrivacyTermValue[] = [];
  for (const row of rows) {
    try {
      terms.push({ id: row.id, value: decryptSecret(row.encryptedValue), category: row.category });
    } catch {
      // 鍵を替えた等で読めない行は照合から外す（語そのものはログへ出さない）
      console.error(`[privacy] 語を復号できませんでした: ${row.id}`);
    }
  }
  termsCache = { at: now, terms };
  return terms;
}

/**
 * Jevに「書き手の勤務先・業務・個人を特定できる記述か」を聞く。使えない・失敗したらnull
 */
export async function judgePrivacyByAi(text: string): Promise<number | null> {
  const response = await askSystemOne({
    feature: "privacy_check",
    state: { 本文: text.slice(0, MAX_AI_TEXT_LENGTH) },
    questions: {
      personal: {
        type: "noul",
        instructions:
          "この文章は公開リポジトリのIssueに載ります。書き手の勤務先（会社名・業種・部署）、職場で扱っている商品やサービス、取引先、勤務地、書き手や同僚を特定できる情報が書かれているか、それらを推測できる記述を含みますか。個人開発のアプリの機能や技術の話だけなら「いいえ」にしてください。",
      },
    },
  });
  if (!response) return null;
  return readNoulAnswer(response.answers?.personal)?.noul ?? null;
}

export type PrivacyInspection = {
  termMatches: PrivacyTermMatch[];
  /** Jevの判定（判定しなかった・使えなかったらnull） */
  aiProbability: number | null;
  /** Jevに聞いたが判定が得られなかった（非該当とは区別する） */
  aiFailed?: boolean;
};

/** 該当とみなすか（語に当たった、またはJevが下限以上の確率で「はい」と言った） */
export function isPrivacyHit(inspection: PrivacyInspection): boolean {
  return (
    inspection.termMatches.length > 0 ||
    (inspection.aiProbability !== null && inspection.aiProbability >= PRIVACY_AI_THRESHOLD)
  );
}

/**
 * 本文を点検する。`ai`が`"hint"`なら、語に当たったか手掛かり語を含む本文だけをJevへ送る。
 */
export async function inspectPrivacy(
  text: string,
  options: { ai: "hint" | "never"; terms?: PrivacyTermValue[] } = { ai: "hint" },
): Promise<PrivacyInspection> {
  const terms = options.terms ?? (await loadPrivacyTermValues());
  const termMatches = findPrivacyTermMatches(text, terms);
  const askAi = options.ai === "hint" && text.trim() !== "" && (termMatches.length > 0 || hasWorkHint(text));
  const aiProbability = askAi ? await judgePrivacyByAi(text) : null;
  return { termMatches, aiProbability, ...(askAi && aiProbability === null ? { aiFailed: true } : {}) };
}

export type PrivacyTarget = {
  repositoryFullName: string;
  issueNumber: number;
  /** コメントならGitHubのコメントID。Issue本文（タイトル含む）ならnull */
  commentId: string | null;
  htmlUrl: string;
};

export function privacyContentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type RecordOutcome = "opened" | "updated" | "unchanged" | "resolved" | "none";

/**
 * 点検の結果を`PrivacyFinding`へ書く。**同じ本文（ハッシュ）なら何も変えない**——
 * Webhookの再送・一括点検のやり直しで行が増えたり、「問題なし」にした行が開き直したりしないように。
 * 該当しなくなった（本文から消した）行は`resolved`へ送る。ただし`resolved`の行がまた該当したら、
 * 同じ本文でも要確認へ戻す。Jevの判定に失敗したときは、Jevが該当とした行を`resolved`にしない。
 */
export async function recordPrivacyFinding(
  target: PrivacyTarget,
  text: string,
  inspection: PrivacyInspection,
  source: "webhook" | "scan",
  now = new Date(),
): Promise<RecordOutcome> {
  const key = {
    repositoryFullName: target.repositoryFullName,
    issueNumber: target.issueNumber,
    commentId: target.commentId ?? "",
  };
  const existing = await db.privacyFinding.findUnique({
    where: { repositoryFullName_issueNumber_commentId: key },
  });
  const hash = privacyContentHash(text);

  if (!isPrivacyHit(inspection)) {
    if (existing && existing.status === "open") {
      const openedByAi = existing.aiProbability !== null && existing.aiProbability >= PRIVACY_AI_THRESHOLD;
      if (inspection.aiFailed && openedByAi) return "unchanged";
      await db.privacyFinding.update({ where: { id: existing.id }, data: { status: "resolved", contentHash: hash } });
      return "resolved";
    }
    return "none";
  }

  // 判定に失敗したときは、前に得たJevの確率を消さない（`undefined`の列は更新されない）
  const aiProbability = inspection.aiFailed ? undefined : inspection.aiProbability;

  if (existing && existing.contentHash === hash && existing.status !== "resolved") {
    // 一括点検は語を足した後にやり直すことがあるので、該当の中身だけは新しくする（状態は変えない）
    if (source === "scan") {
      await db.privacyFinding.update({
        where: { id: existing.id },
        data: { termMatches: inspection.termMatches, aiProbability },
      });
    }
    return "unchanged";
  }

  const data = {
    htmlUrl: target.htmlUrl,
    contentHash: hash,
    termMatches: inspection.termMatches,
    aiProbability,
    source,
    status: "open",
    dismissedAt: null,
  };
  if (!existing) {
    await db.privacyFinding.create({ data: { ...key, ...data, detectedAt: now } });
    return "opened";
  }
  const reopened = existing.status !== "open";
  await db.privacyFinding.update({
    where: { id: existing.id },
    data: { ...data, ...(reopened ? { detectedAt: now } : {}) },
  });
  return reopened ? "opened" : "updated";
}

/**
 * 新しく見つかったことをPushで知らせる。**通知の本文には語も抜粋も入れない**
 * （ロック画面に出るため）。どこで見つかったかだけを書く。
 */
export async function notifyPrivacyFinding(target: PrivacyTarget): Promise<void> {
  try {
    if (!isPushConfigured()) return;
    const repository = await db.repository.findFirst({
      where: { fullName: target.repositoryFullName },
      select: { id: true, installationId: true },
    });
    if (!repository) return;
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
    const [owner, repo] = target.repositoryFullName.split("/");
    await sendPushNotification(targets, {
      title: "公開リポジトリに伏せたい情報があるかもしれません",
      body: `${target.repositoryFullName}#${target.issueNumber}の${target.commentId ? "コメント" : "本文"}。設定＞公開情報の点検で確認してください`,
      url: issueLinkPath({ owner, repo, number: target.issueNumber }),
      tag: `privacy:${target.repositoryFullName}#${target.issueNumber}`,
    });
  } catch (error) {
    console.error("[privacy] Push通知に失敗しました", target.repositoryFullName, target.issueNumber, error);
  }
}

/**
 * Webhookで届いた本文を点検する（#6212）。**公開リポジトリだけ**が対象で、例外は投げない
 * （呼び出し元はWebhookの応答を返した後に走らせる）。
 */
export async function inspectWebhookContent(
  repository: { fullName: string; private: boolean },
  target: Omit<PrivacyTarget, "repositoryFullName">,
  text: string,
): Promise<void> {
  if (repository.private) return;
  try {
    const fullTarget = { ...target, repositoryFullName: repository.fullName };
    const inspection = await inspectPrivacy(text);
    const outcome = await recordPrivacyFinding(fullTarget, text, inspection, "webhook");
    if (outcome === "opened") await notifyPrivacyFinding(fullTarget);
  } catch (error) {
    console.error("[privacy] Webhookの本文を点検できませんでした", repository.fullName, target.issueNumber, error);
  }
}

/** 削除されたIssue・コメントの該当を「解消」にする（一覧に残し続けない） */
export async function resolveDeletedPrivacyTarget(target: Omit<PrivacyTarget, "htmlUrl">): Promise<void> {
  try {
    await db.privacyFinding.updateMany({
      where: {
        repositoryFullName: target.repositoryFullName,
        issueNumber: target.issueNumber,
        // Issueごと消えたときはコメントの行もまとめて閉じる
        ...(target.commentId === null ? {} : { commentId: target.commentId }),
        status: "open",
      },
      data: { status: "resolved" },
    });
  } catch (error) {
    console.error("[privacy] 削除された対象の該当を閉じられませんでした", target.repositoryFullName, error);
  }
}

/** Issueの点検対象の文（タイトル＋本文） */
export function issuePrivacyText(issue: { title: string; body: string | null }): string {
  return [issue.title, issue.body ?? ""].filter(Boolean).join("\n\n");
}
