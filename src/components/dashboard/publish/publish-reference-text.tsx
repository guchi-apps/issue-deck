"use client";

import { ChevronRight } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { GithubReferenceLink } from "@/components/dashboard/github-reference-link";

// `#12`と`owner/repo#12`。URLの断片（`…/page#12`）は拾わない
const REFERENCE_PATTERN = /(?<![\w./:&#-])([A-Za-z0-9][\w.-]*\/[\w.-]+)?#(\d+)(?!\w)/g;
/** 行全体が1件を指している行（手作業の質問の`- #12 題`。`manualQuestion`） */
const REFERENCE_LINE_PATTERN = /^- #(\d+) (.*)$/;

function referenceProps(repositoryFullName: string, number: number) {
  return {
    // PRの番号でも`/issues/`はGitHubがPRへ送り、アプリ内もPRとして開き直す（`openReference`）
    href: `https://github.com/${repositoryFullName}/issues/${number}`,
    reference: { repositoryFullName, number, kind: "issue" as const },
  };
}

/** 文中の`#番号`をアプリ内の詳細へ開くリンクにする（#6839） */
export function ReferenceText({ text, repositoryFullName }: { text: string; repositoryFullName: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(REFERENCE_PATTERN)) {
    parts.push(text.slice(last, match.index));
    parts.push(
      <GithubReferenceLink
        key={match.index}
        {...referenceProps(match[1] ?? repositoryFullName, Number(match[2]))}
        className="text-primary underline underline-offset-2"
      >
        {match[0]}
      </GithubReferenceLink>,
    );
    last = match.index + match[0].length;
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}

/** 複数行の本文。1件を指すだけの行は、番号と題を含む行全体を押せる形にする */
export function ReferenceLines({ text, repositoryFullName }: { text: string; repositoryFullName: string }) {
  const lines = text.split("\n");
  return (
    <>
      {lines.map((line, index) => {
        const match = REFERENCE_LINE_PATTERN.exec(line);
        if (match) {
          return (
            <GithubReferenceLink
              key={index}
              {...referenceProps(repositoryFullName, Number(match[1]))}
              className="my-0.5 flex min-h-11 min-w-0 items-center gap-2 rounded-md border bg-card px-2 py-1.5 text-foreground hover:bg-muted/60"
            >
              <span className="shrink-0 tabular-nums text-muted-foreground">#{match[1]}</span>
              <span className="min-w-0 flex-1 break-words">{match[2]}</span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </GithubReferenceLink>
          );
        }
        return (
          <Fragment key={index}>
            <ReferenceText text={line} repositoryFullName={repositoryFullName} />
            {index < lines.length - 1 && !REFERENCE_LINE_PATTERN.test(lines[index + 1]) && "\n"}
          </Fragment>
        );
      })}
    </>
  );
}
