"use client";

import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

import type { Issue, IssueComment } from "@/types/issue";

import { clientErrorMessage } from "@/lib/client-error-message";
type UseIssueCommentsResult = {
  comments: IssueComment[];
  isLoading: boolean;
  error: string | null;
  /** 保存した写しを出していて、GitHubからの取り直しに失敗した（#6669） */
  isStale?: boolean;
  setComments: Dispatch<SetStateAction<IssueComment[]>>;
  /** `isLoading`を立てずに取り直す。失敗しても画面へは出さない（#3521） */
  refresh: () => void;
};

export function useIssueComments(issue: Issue | null): UseIssueCommentsResult {
  const [comments, setCommentsState] = useState<IssueComment[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isStale, setIsStale] = useState(false);
  // 画面側で投稿・編集・削除した回数。取り直しの最中に変わったら、その応答は古い
  const localChangeRef = useRef(0);
  const issueId = issue?.id ?? null;
  const repositoryFullName = issue?.repositoryFullName ?? null;
  const issueNumber = issue?.number ?? null;
  const qaAnswerPendingAt = issue?.qaAnswerPendingAt ?? null;

  const setComments = useCallback<Dispatch<SetStateAction<IssueComment[]>>>((value) => {
    localChangeRef.current += 1;
    setCommentsState(value);
  }, []);

  useEffect(() => {
    // 選択中のIssue（外部から渡されるprop）が切り替わるたびに、対応するコメントを
    // 外部システム（GitHub API）から取得し直す。issueオブジェクト自体ではなくid等の
    // 識別子に依存させることで、ポーリングによる同一Issueの再取得（オブジェクト参照の
    // 更新）ではエフェクトが再実行されず、表示中のコメントが定期的に読み込み中表示へ
    // 差し替わるのを防ぐ。
    // 前のIssueのコメントを、次のIssueのもの（対応PRの番号の抽出元）として扱わない
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCommentsState([]);
    setError(null);
    setIsStale(false);
    if (!issueId || !repositoryFullName || issueNumber === null) return;

    const [owner, repo] = repositoryFullName.split("/");
    const url = `/api/issues/comments?owner=${owner}&repo=${repo}&number=${issueNumber}`;
    const controller = new AbortController();
    let freshDone = false;
    let showingCached = false;

    setIsLoading(true);

    // 保存した写し（#6669）。GitHubの応答より先に届いたときだけ出す
    fetch(`${url}&cached=1`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return;
        const data: { comments: IssueComment[] | null } = await res.json();
        if (freshDone || controller.signal.aborted || !data.comments) return;
        showingCached = true;
        setCommentsState(data.comments);
        setIsLoading(false);
      })
      .catch(() => {});

    async function load(retry: boolean): Promise<void> {
      const seen = localChangeRef.current;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        const data: { message?: string } = await res.json().catch(() => ({}));
        throw new Error(data.message ?? `コメントの取得に失敗しました (${res.status})`);
      }
      const data: { comments: IssueComment[] } = await res.json();
      // 写しを見ながら投稿した直後は、投稿前に始めた応答で消さないように取り直す
      if (retry && seen !== localChangeRef.current) return load(false);
      freshDone = true;
      setCommentsState(data.comments);
    }

    load(true)
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        // 写しを出せているなら中身は残し、古いことだけを伝える
        if (showingCached) setIsStale(true);
        else setError(clientErrorMessage(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsLoading(false);
      });

    return () => controller.abort();
  }, [issueId, repositoryFullName, issueNumber]);

  /**
   * Claudeの回答が届いた瞬間だけ、コメントを取り直す（#2309）。
   *
   * この画面はコメントを定期的に取り直していないため、開いたまま待っていると回答が届いても
   * 何も変わらず、コメント欄の「回答待ち」（`CommentThread`の待ちの吹き出し）が残り続ける。
   *
   * **合図に使うのは`qaAnswerPendingAt`が立ち→消えへ変わったこと。** この列は回答コメントの
   * 到着をGitHubのWebhookで受けて更新され（`updateQaAnswerPendingState`）、Issue一覧の
   * ポーリング（10秒ごと・DBのみでGitHub APIを消費しない）に乗ってここまで届く。
   * **待っているあいだ定期的に取りに行く作りにはしない**——待ち時間が数分に及ぶことがあり、
   * この取得はGitHub APIを消費するため。走るのは回答1件につき1回。
   *
   * `isLoading`は立てない。立てると、届いた瞬間に読んでいたコメントが読み込み中の骨組みへ
   * 差し替わる。
   */
  const prevQaRef = useRef<{ issueId: string | null; pendingAt: string | null }>({
    issueId,
    pendingAt: qaAnswerPendingAt,
  });
  useEffect(() => {
    const prev = prevQaRef.current;
    prevQaRef.current = { issueId, pendingAt: qaAnswerPendingAt };
    // Issueを選び直した直後は上の取得effectが取り直しているので、ここでは何もしない
    if (prev.issueId !== issueId) return;
    if (prev.pendingAt === null || qaAnswerPendingAt !== null) return;
    if (!issueId || !repositoryFullName || issueNumber === null) return;

    const [owner, repo] = repositoryFullName.split("/");
    const controller = new AbortController();

    fetch(`/api/issues/comments?owner=${owner}&repo=${repo}&number=${issueNumber}`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const data: { comments: IssueComment[] } = await res.json();
        setCommentsState(data.comments);
      })
      // 取り直しは補助的な更新なので、失敗しても画面へエラーを出さない（元の内容が残る）
      .catch(() => {});

    return () => controller.abort();
  }, [qaAnswerPendingAt, issueId, repositoryFullName, issueNumber]);

  const refresh = useCallback(() => {
    if (!repositoryFullName || issueNumber === null) return;
    const [owner, repo] = repositoryFullName.split("/");
    fetch(`/api/issues/comments?owner=${owner}&repo=${repo}&number=${issueNumber}`)
      .then(async (res) => {
        if (!res.ok) return;
        const data: { comments: IssueComment[] } = await res.json();
        setCommentsState(data.comments);
      })
      .catch(() => {});
  }, [repositoryFullName, issueNumber]);

  return { comments, isLoading, error, isStale, setComments, refresh };
}
