import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { ExternalLink } from "lucide-react";

import { Button } from "@/components/ui/button";
import { getCurrentUser } from "@/lib/auth-user";
import { issueDetailDashboardPath, issueLinkPath, parseIssueLink } from "@/lib/issue-link";
import { resolveIssueLink } from "@/lib/issue-link-resolve";

/**
 * リポジトリと番号だけでIssueの詳細を開く入口（#5733）。開ければダッシュボードへ転送し、
 * 開けないときだけこのページに理由を出す。URLの契約は`lib/issue-link.ts`。
 */
export const metadata: Metadata = { title: "Issueを開く | IssueDeck" };

export default async function IssueLinkPage({
  params,
}: {
  params: Promise<{ owner: string; repo: string; number: string }>;
}) {
  const target = parseIssueLink(await params);
  const currentUser = await getCurrentUser();
  // 未ログインはproxy（middleware）が/loginへ送るが、Cookieが無効な場合等の保険として塞ぐ
  if (!currentUser) {
    const callbackUrl = target ? issueLinkPath(target) : "/dashboard";
    redirect(`/login?callbackUrl=${encodeURIComponent(callbackUrl)}`);
  }

  if (!target) {
    return <IssueLinkMessage title="URLの形が正しくありません。" />;
  }

  const resolution = await resolveIssueLink(currentUser.id, target);
  if (resolution.kind === "found") redirect(issueDetailDashboardPath(resolution.githubIssueId));

  if (resolution.kind === "unmanaged") {
    return (
      <IssueLinkMessage
        title="このリポジトリはIssueDeckの管理対象ではありません。"
        description={`${target.owner}/${target.repo}`}
      />
    );
  }

  return (
    <IssueLinkMessage
      title="このIssueはまだ取り込まれていません。"
      description={`${target.owner}/${target.repo} #${target.number} をGitHubから取得できませんでした。起票した直後なら、少し待って再読み込みしてください。番号がPull Requestのものや、存在しない場合も開けません。`}
    >
      <Button asChild size="sm">
        {/* 取り込みをやり直すためにページごと読み直す */}
        <a href={issueLinkPath(target)}>再読み込み</a>
      </Button>
      <Button asChild variant="outline" size="sm">
        <a href={resolution.githubUrl} target="_blank" rel="noreferrer">
          GitHubで開く
          <ExternalLink data-icon="inline-end" />
        </a>
      </Button>
    </IssueLinkMessage>
  );
}

function IssueLinkMessage({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children?: React.ReactNode;
}) {
  return (
    <main className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-background p-6 text-center text-foreground">
      <h1 className="text-sm font-semibold">{title}</h1>
      {description && (
        <p className="max-w-prose text-xs break-words text-muted-foreground">{description}</p>
      )}
      <div className="flex flex-wrap items-center justify-center gap-2">
        {children}
        <Button asChild variant="outline" size="sm">
          <Link href="/dashboard">デッキへ戻る</Link>
        </Button>
      </div>
    </main>
  );
}
