import { db } from "@/lib/db";

/**
 * 利用者が、そのリポジトリのGitHub App連携（`UserInstallation`）を持っているか（#6019）。
 *
 * ログインしているだけでは足りない。アクセス判定で複数の利用者を許可していると、他人の
 * リポジトリの計画承認・質問回答・固定文面の送信が通ってしまうため、人が押す操作を受ける
 * ルートはここで先に確かめ、引けなければ404を返す（存在そのものを伝えない）。
 */
export async function canAccessRepository(userId: string, fullName: string): Promise<boolean> {
  const repo = await db.repository.findFirst({
    where: { fullName, installation: { userInstallations: { some: { userId } } } },
    select: { id: true },
  });
  return repo !== null;
}

/** 計画要求の行のリポジトリへ連携があるか。**行が無いときは`true`**（呼び出し側の既存の「見つからない」処理に任せる） */
export async function canAccessPlanRequest(userId: string, id: string): Promise<boolean> {
  const row = await db.sessionPlanRequest.findUnique({
    where: { id },
    select: { repositoryFullName: true },
  });
  return row ? canAccessRepository(userId, row.repositoryFullName) : true;
}

/** 質問要求の行のリポジトリへ連携があるか。**行が無いときは`true`**（同上） */
export async function canAccessQuestionRequest(userId: string, id: string): Promise<boolean> {
  const row = await db.sessionQuestionRequest.findUnique({
    where: { id },
    select: { repositoryFullName: true },
  });
  return row ? canAccessRepository(userId, row.repositoryFullName) : true;
}

/** ホスト＋tmuxセッション名で引いたセッションのリポジトリへ連携があるか。**行が無いときは`true`**（同上） */
export async function canAccessDispatchSession(
  userId: string,
  host: string,
  tmuxSessionName: string,
): Promise<boolean> {
  const row = await db.dispatchSession.findUnique({
    where: { host_tmuxSessionName: { host, tmuxSessionName } },
    select: { repositoryFullName: true },
  });
  return row ? canAccessRepository(userId, row.repositoryFullName) : true;
}
