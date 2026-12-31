"use client";

import { CheckContextCard } from "@/components/dashboard/check-flow/check-context-card";
import { PublishScreenLink } from "@/components/dashboard/publish-screen-link";
import { ActivePublication } from "@/components/dashboard/publish/publish-repository-screen";
import { usePublishFlow } from "@/hooks/use-publish-flow";

/** 全画面の確認待ちの公開「あなたの番」（#6677）。中身は公開画面と同じ部品 */
export function CheckFlowPublication({ repositoryFullName }: { repositoryFullName: string }) {
  const flow = usePublishFlow(repositoryFullName);
  const publication = flow.view?.publication;

  if (flow.loadState === "failed") {
    return <p className="text-sm text-destructive">公開の状態を取得できませんでした。</p>;
  }
  if (flow.loadState === "loading") {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        公開の状態を読み込み中...
      </p>
    );
  }

  const active = publication && (publication.status === "running" || publication.status === "your_turn");
  return (
    <div className="flex flex-col gap-3 text-xs">
      <div>
        <p className="text-xs text-muted-foreground">公開の判断</p>
        <h2 className="text-base font-semibold break-words">{repositoryFullName}の公開</h2>
      </div>
      {active ? (
        <>
          <CheckContextCard
            context={null}
            defaultEffect="選んだ操作のとおりに公開を続けます。"
            fallbackComment={publication.question?.detail ?? publication.reason}
          />
          {flow.error && <p className="text-destructive">{flow.error}</p>}
          <ActivePublication
            publication={publication}
            flow={flow}
            repositoryFullName={repositoryFullName}
            titleOf={() => null}
          />
        </>
      ) : (
        <p className="text-sm text-muted-foreground">この公開に、あなたの対応はもうありません。</p>
      )}
      <PublishScreenLink repositoryFullName={repositoryFullName} className="text-sm text-primary underline-offset-2 hover:underline">
        公開画面を開く
      </PublishScreenLink>
    </div>
  );
}
