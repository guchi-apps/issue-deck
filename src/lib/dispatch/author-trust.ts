import { LAUNCH_ONLY_CLAUDE_MODEL, parseClaudeModel } from "@/lib/app-settings";
import { db } from "@/lib/db";
import { stripApiCreditPrefix } from "@/lib/ai-model-pricing";

/**
 * develop向けPRを実装したモデルを、サーバー側の記録だけで判定する（#6782）。PR本文・ブランチ名の
 * 自己申告は根拠にしない。
 *
 * **許可リスト方式。** ここに無いエージェント・モデルはすべて`untrusted`になるので、モデルや
 * 提供元を増やしても、足し忘れは「厳しく確認する」側へ倒れる。
 */
export type AuthorTrust = { trust: "trusted" | "untrusted"; reason: string };

const TRUSTED_AGENTS: ReadonlySet<string> = new Set(["claude", "codex", "gemini"]);
/** 転記に残る実際のモデルID（`SessionUsage.models`）で信頼するもの */
const TRUSTED_USED_MODEL = /^(claude-|gpt-|o\d|codex-|gemini-)/;
/** 記録の無いPRを疑う期間。この間に信頼しないモデルの起動があるリポジトリが対象 */
const UNIDENTIFIED_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

type Job = { agent: string; claudeModel: string | null; codexModel: string | null };

/** ジョブの指定が信頼しないモデルなら、その名前を返す */
export function untrustedJobModel({ agent, claudeModel, codexModel }: Job): string | null {
  if (!TRUSTED_AGENTS.has(agent)) return agent;
  // nullは「設定の既定に従う」。既定に選べるのはClaude・Codexのモデルだけ
  if (agent === "claude" && claudeModel !== null) {
    return parseClaudeModel(claudeModel) || claudeModel === LAUNCH_ONLY_CLAUDE_MODEL ? null : claudeModel;
  }
  if (agent === "codex" && codexModel !== null) {
    return TRUSTED_USED_MODEL.test(codexModel) ? null : codexModel;
  }
  return null;
}

/** `SessionUsage.models`（JSON配列）から、信頼しないモデルを返す。読めない値も信頼しない */
export function untrustedUsedModel(raw: string): string | null {
  let models: unknown;
  try {
    models = JSON.parse(raw);
  } catch {
    return "（読み取れないモデル記録）";
  }
  if (!Array.isArray(models)) return "（読み取れないモデル記録）";
  for (const value of models) {
    const model = stripApiCreditPrefix(String(value));
    // `<synthetic>`はCLIが差し込む行でモデルではない
    if (model && model !== "<synthetic>" && !TRUSTED_USED_MODEL.test(model)) return model;
  }
  return null;
}

/** 使用量の記録から実際のモデルを1つでも確認できるか。空の配列や`<synthetic>`だけでは分からない */
function namesUsedModel(raw: string): boolean {
  const models: unknown = JSON.parse(raw);
  return (
    Array.isArray(models) &&
    models.some((value) => {
      const model = stripApiCreditPrefix(String(value));
      return model !== "" && model !== "<synthetic>";
    })
  );
}

const untrusted = (reason: string): AuthorTrust => ({ trust: "untrusted", reason });

/**
 * このリポジトリのものと言える使用量の記録。`SessionUsage.repository`はownerを持たないため、
 * 同名のリポジトリがほかにある（ownerを確定できない）ときは、根拠にも応答にも使わない
 */
async function findOwnUsages(repositoryFullName: string, issueNumber: number): Promise<{ models: string }[]> {
  const name = repositoryFullName.split("/")[1];
  const usages = await db.sessionUsage.findMany({
    where: { repository: name, issueNumber, kind: "implementation" },
    select: { models: true },
  });
  if (usages.length === 0) return usages;
  const sameName = await db.repository.findMany({
    where: { fullName: { endsWith: `/${name}` } },
    select: { fullName: true },
  });
  const target = repositoryFullName.toLowerCase();
  const owned = sameName.length > 0 && sameName.every((r) => r.fullName.toLowerCase() === target);
  return owned ? usages : [];
}

export async function resolveAuthorTrust(
  repositoryFullName: string,
  issueNumber: number | null,
  now = new Date(),
): Promise<AuthorTrust> {
  if (issueNumber !== null) {
    // 払い出されていないジョブ（取り消し等）はセッションが立っていない。
    // レビュー・制御ジョブは実装者ではないので、実装の起動だけを見る
    const jobs = await db.dispatchJob.findMany({
      where: { repositoryFullName, issueNumber, kind: "LAUNCH", claimedAt: { not: null } },
      select: { agent: true, claudeModel: true, codexModel: true },
    });
    // 起動の指定と違うモデルで動いた分（手元からの起動・切り替え）は使用量の記録で拾う
    const usages = await findOwnUsages(repositoryFullName, issueNumber);
    const model =
      jobs.map(untrustedJobModel).find(Boolean) ?? usages.map((u) => untrustedUsedModel(u.models)).find(Boolean);
    if (model) return untrusted(`Issue #${issueNumber} の実装に ${model} が使われた記録があります`);

    // 実装の実行記録・セッション記録は、あっても使用モデルを確認できないので「記録あり」にしない。
    // 実行記録のエージェントが許可リスト外のときだけ疑う
    const runs = await db.implementationRun.findMany({
      where: { repositoryFullName, issueNumber },
      select: { agent: true },
    });
    const runAgent = runs.map((r) => r.agent).find((a) => !TRUSTED_AGENTS.has(a));
    if (runAgent) return untrusted(`Issue #${issueNumber} の実装に ${runAgent} が使われた記録があります`);

    // ここまで来た使用量の記録は、読めて信頼しないモデルも無い（上で確認済み）
    const known = jobs.length > 0 || usages.some((u) => namesUsedModel(u.models));
    if (known) return { trust: "trusted", reason: "実装の記録に信頼しないモデルはありません" };
  }

  // 実装者を特定できないPRは、最近このリポジトリで信頼しないモデルを起動していれば疑う
  const recent = await db.dispatchJob.findMany({
    where: {
      repositoryFullName,
      kind: "LAUNCH",
      claimedAt: { gte: new Date(now.getTime() - UNIDENTIFIED_WINDOW_MS) },
    },
    select: { agent: true, claudeModel: true, codexModel: true },
  });
  const model = recent.map(untrustedJobModel).find(Boolean);
  return model
    ? untrusted(`実装者の記録が無いPRで、このリポジトリでは直近に ${model} を起動しています`)
    : { trust: "trusted", reason: "このリポジトリに信頼しないモデルの直近の起動はありません" };
}
