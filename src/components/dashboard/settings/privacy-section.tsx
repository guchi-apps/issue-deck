"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, X } from "lucide-react";

import { InfoHint } from "@/components/ui/info-hint";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatDateTime } from "@/lib/format-date-time";
import {
  PRIVACY_TERM_CATEGORIES,
  privacyTermCategoryLabel,
  type PrivacyTermCategory,
  type PrivacyTermMatch,
} from "@/lib/privacy/match";
import { cn } from "@/lib/utils";
import type { ConnectedRepository } from "@/types/repository";

type Term = { id: string; maskedValue: string; category: string; createdAt: string };

type FindingStatus = "open" | "dismissed" | "resolved";

type Finding = {
  id: string;
  repositoryFullName: string;
  issueNumber: number;
  commentId: string;
  htmlUrl: string;
  termMatches: PrivacyTermMatch[];
  aiProbability: number | null;
  status: FindingStatus;
  source: string;
  detectedAt: string;
};

/** コミットで見つかった該当（#6213） */
type CommitFinding = {
  id: string;
  repositoryFullName: string;
  commitSha: string;
  location: string;
  line: number;
  category: string;
  excerpt: string;
  status: FindingStatus;
  source: string;
  detectedAt: string;
};

const COMMIT_MESSAGE_LOCATION = "message";

const STATUS_TABS: { key: FindingStatus; label: string }[] = [
  { key: "open", label: "要確認" },
  { key: "dismissed", label: "問題なし" },
  { key: "resolved", label: "解消" },
];

const TERM_ERRORS: Record<string, string> = {
  duplicate: "同じ語がすでに登録されています",
  too_short: "2文字以上で入力してください",
  invalid_request: "入力を確かめてください（100文字まで）",
};

/**
 * 設定の「公開情報の点検」区分（#6212）。
 *
 * - **伏せたい語**: 勤務先・扱う商品・取引先などを登録する。サーバーは暗号化して保存し、
 *   一覧には伏せ字（先頭1文字＋●）だけを返す
 * - **一括点検**: 公開リポジトリの既存のIssue・コメントを、リポジトリごとに区切りながら点検する
 * - **見つかったもの**: Webhook（新規・編集）と一括点検で見つかった該当。GitHubへは何も書かない
 * - **コミット**: ホストのpre-pushフックで止めたものと、履歴の一括点検（ホストのスクリプト）で
 *   見つかったもの（#6213）。「問題なし」にすると、作り直したコミットでもpushを止めなくなる
 */
export function PrivacySection({
  repositories,
  compact = false,
}: {
  repositories: ConnectedRepository[];
  compact?: boolean;
}) {
  const [terms, setTerms] = useState<Term[] | null>(null);
  const [category, setCategory] = useState<PrivacyTermCategory>("employer");
  const [value, setValue] = useState("");
  const [termError, setTermError] = useState<string | null>(null);
  const [isAdding, setIsAdding] = useState(false);

  const [tab, setTab] = useState<FindingStatus>("open");
  const [findings, setFindings] = useState<Finding[] | null>(null);
  const [commitFindings, setCommitFindings] = useState<CommitFinding[]>([]);
  const [counts, setCounts] = useState<Partial<Record<FindingStatus, number>>>({});
  const [error, setError] = useState<string | null>(null);

  const [scan, setScan] = useState<{ index: number; total: number; repository: string; issues: number; comments: number } | null>(null);
  const [scanMessage, setScanMessage] = useState<string | null>(null);
  const cancelScanRef = useRef(false);

  const publicRepositories = repositories.filter((repository) => !repository.private && !repository.archived);

  const loadTerms = useCallback(async () => {
    const res = await fetch("/api/privacy/terms", { cache: "no-store" });
    if (res.ok) setTerms(((await res.json()) as { terms: Term[] }).terms);
  }, []);

  const loadFindings = useCallback(async (status: FindingStatus) => {
    const res = await fetch(`/api/privacy/findings?status=${status}`, { cache: "no-store" });
    if (!res.ok) {
      setError("一覧を読み込めませんでした");
      return;
    }
    const data = (await res.json()) as {
      findings: Finding[];
      commitFindings?: CommitFinding[];
      counts: Partial<Record<FindingStatus, number>>;
    };
    setFindings(data.findings);
    setCommitFindings(data.commitFindings ?? []);
    setCounts(data.counts);
    setError(null);
  }, []);

  useEffect(() => {
    // 区分を開いたときに読む（親が区分ごとに描画を切り替える）
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadTerms();
  }, [loadTerms]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadFindings(tab);
  }, [loadFindings, tab]);

  async function addTerm() {
    setIsAdding(true);
    setTermError(null);
    try {
      const res = await fetch("/api/privacy/terms", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value, category }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setTermError(TERM_ERRORS[data.error ?? ""] ?? "登録できませんでした");
        return;
      }
      setValue("");
      await loadTerms();
    } finally {
      setIsAdding(false);
    }
  }

  async function deleteTerm(id: string) {
    const res = await fetch(`/api/privacy/terms?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (res.ok) await loadTerms();
  }

  async function setFindingStatus(id: string, status: FindingStatus, kind?: "commit") {
    const res = await fetch("/api/privacy/findings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, status, kind }),
    });
    if (res.ok) await loadFindings(tab);
  }

  async function runScan() {
    cancelScanRef.current = false;
    setScanMessage(null);
    let opened = 0;
    let failed = 0;
    for (const [index, repository] of publicRepositories.entries()) {
      let cursor: unknown = undefined;
      let issues = 0;
      let comments = 0;
      setScan({ index, total: publicRepositories.length, repository: repository.fullName, issues, comments });
      // 通信例外・壊れた応答でも抜けないと、点検中の表示が戻らなくなる（#6222）
      try {
        while (!cancelScanRef.current) {
          const res = await fetch("/api/privacy/scan", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ repositoryFullName: repository.fullName, cursor }),
          });
          if (!res.ok) {
            failed += 1;
            break;
          }
          const step = (await res.json()) as {
            scannedIssues: number;
            scannedComments: number;
            opened: number;
            next: unknown;
          };
          issues += step.scannedIssues;
          comments += step.scannedComments;
          opened += step.opened;
          setScan({ index, total: publicRepositories.length, repository: repository.fullName, issues, comments });
          if (!step.next) break;
          cursor = step.next;
        }
      } catch {
        failed += 1;
      }
      if (cancelScanRef.current) break;
    }
    const stopped = cancelScanRef.current;
    setScan(null);
    setScanMessage(
      `${stopped ? "点検を中止しました。" : "点検が終わりました。"}新しく要確認になったもの: ${opened}件` +
        (failed > 0 ? `（${failed}件のリポジトリは読み込めませんでした）` : ""),
    );
    setTab("open");
    await loadFindings("open");
  }

  return (
    <div className="flex flex-col gap-5">

      <section className="flex flex-col gap-2.5 border-b pb-4">
        <h3 className="flex items-center gap-1 text-[13px] font-semibold">
          伏せたい語
          <InfoHint label="伏せたい語">
        登録した語はサーバーに暗号化して保存し、この画面には伏せ字だけを出します。点検した結果はこの画面と
        Push通知にだけ出し、GitHubへは何も書きません。Issueの作成画面でも、公開リポジトリへ作るときに同じ点検の結果を表示します。
          </InfoHint>
        </h3>
        <p className="text-xs text-muted-foreground">
          勤務先の名前・扱う商品やサービス・取引先・勤務地など。略称や英語表記があれば別の語として登録してください（全角・半角、大文字・小文字、カタカナ・ひらがなの違いは同じとみなします）。
        </p>
        <div className={cn("flex gap-2", compact ? "flex-col" : "items-center")}>
          <Select value={category} onValueChange={(next) => setCategory(next as PrivacyTermCategory)}>
            <SelectTrigger className={cn(compact ? "w-full" : "w-44")} aria-label="語の種類">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PRIVACY_TERM_CATEGORIES.map((item) => (
                <SelectItem key={item.key} value={item.key}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && value.trim() && !isAdding) void addTerm();
            }}
            placeholder="例: 会社名"
            aria-label="伏せたい語"
            // 入力中の語がブラウザの入力履歴に残らないようにする
            autoComplete="off"
            className="min-w-0 flex-1"
          />
          <Button onClick={() => void addTerm()} disabled={!value.trim() || isAdding}>
            追加
          </Button>
        </div>
        {termError && <p className="text-xs text-destructive">{termError}</p>}
        {terms !== null && terms.length === 0 && (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            まだ登録がありません。登録するまでは、AIによる判定（勤務・業務に触れた本文だけ）しか働きません。
          </p>
        )}
        {terms !== null && terms.length > 0 && (
          <ul className="flex flex-wrap gap-1.5">
            {terms.map((term) => (
              <li key={term.id} className="flex items-center gap-1 rounded-md border px-2 py-1 text-xs">
                <span className="text-muted-foreground">{privacyTermCategoryLabel(term.category)}</span>
                <span className="font-medium">{term.maskedValue}</span>
                <button
                  type="button"
                  onClick={() => void deleteTerm(term.id)}
                  className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  aria-label={`${privacyTermCategoryLabel(term.category)}の語を削除`}
                >
                  <X className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-2.5 border-b pb-4">
        <h3 className="text-[13px] font-semibold">既存のIssue・コメントの一括点検</h3>
        <p className="text-xs text-muted-foreground">
          公開リポジトリ{publicRepositories.length}件の、これまでのIssue（タイトル・本文）とコメント（PRの会話を含む）を点検します。件数が多いリポジトリは数分かかります。
        </p>
        <div className="flex items-center gap-2">
          {scan ? (
            <Button variant="outline" onClick={() => (cancelScanRef.current = true)}>
              中止
            </Button>
          ) : (
            <Button onClick={() => void runScan()} disabled={publicRepositories.length === 0}>
              点検を始める
            </Button>
          )}
          {scan && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {scan.index + 1}/{scan.total} {scan.repository}（Issue {scan.issues}件、コメント {scan.comments}件）
            </span>
          )}
        </div>
        {scanMessage && <p className="text-xs">{scanMessage}</p>}
      </section>

      <section className="flex flex-col gap-2.5">
        <h3 className="flex items-center gap-1 text-[13px] font-semibold">
          見つかったもの
          <InfoHint label="見つかったコミット">
          コミットは、ホストのpushの前の点検（止めたもの）と履歴の一括点検で見つかったものです。pushしていないコミットは作り直せば公開されません。公開済みのコミットは追いコミットでは消えません。誤検知は「問題なし」にすると、次からpushを止めません。
          </InfoHint>
        </h3>
        <p className="text-xs text-muted-foreground">
          GitHubは編集前の本文を「編集履歴」として公開し続けます。本文を直したあとは、GitHubのIssueで「edited」から該当の版を削除するか、Issueごと削除してください。
        </p>
        <div className="flex gap-1" role="tablist">
          {STATUS_TABS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={tab === item.key}
              onClick={() => setTab(item.key)}
              className={cn(
                "rounded-md px-2.5 py-1 text-xs",
                tab === item.key ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60",
              )}
            >
              {item.label}
              <span className="ml-1 tabular-nums">{counts[item.key] ?? 0}</span>
            </button>
          ))}
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
        {findings !== null && findings.length === 0 && commitFindings.length === 0 && (
          <p className="text-xs text-muted-foreground">ありません</p>
        )}
        <ul className="flex flex-col gap-2">
          {findings?.map((finding) => (
            <li key={finding.id} className="flex flex-col gap-1.5 rounded-md border p-2.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <a
                  href={finding.htmlUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium hover:underline"
                >
                  {finding.repositoryFullName}#{finding.issueNumber}
                  <ExternalLink className="size-3" />
                </a>
                <span className="text-muted-foreground">{finding.commentId ? "コメント" : "本文"}</span>
                <span className="text-muted-foreground">
                  {formatDateTime(finding.detectedAt)}<span className="mr-3" />{finding.source === "scan" ? "一括点検" : "投稿時"}
                </span>
              </div>
              {finding.termMatches.map((match) => (
                <p key={match.termId} className="text-xs break-all">
                  <span className="mr-1.5 rounded bg-amber-100 px-1 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
                    {privacyTermCategoryLabel(match.category)}
                    {match.count > 1 ? ` ×${match.count}` : ""}
                  </span>
                  {match.excerpt}
                </p>
              ))}
              {finding.aiProbability !== null && (
                <p className="text-xs text-muted-foreground">
                  AIの判定: 勤務先・個人を推測できる記述の可能性 {Math.round(finding.aiProbability * 100)}%
                </p>
              )}
              <div className="flex gap-2">
                {finding.status === "open" ? (
                  <Button size="sm" variant="outline" onClick={() => void setFindingStatus(finding.id, "dismissed")}>
                    問題なし
                  </Button>
                ) : (
                  finding.status === "dismissed" && (
                    <Button size="sm" variant="outline" onClick={() => void setFindingStatus(finding.id, "open")}>
                      要確認へ戻す
                    </Button>
                  )
                )}
              </div>
            </li>
          ))}
          {commitFindings.map((finding) => (
            <li key={finding.id} className="flex flex-col gap-1.5 rounded-md border p-2.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <a
                  href={`https://github.com/${finding.repositoryFullName}/commit/${finding.commitSha}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium hover:underline"
                >
                  {finding.repositoryFullName}@{finding.commitSha.slice(0, 7)}
                  <ExternalLink className="size-3" />
                </a>
                <span className="break-all text-muted-foreground">
                  {finding.location === COMMIT_MESSAGE_LOCATION
                    ? `コミットメッセージ ${finding.line}行目`
                    : `${finding.location}:${finding.line}`}
                </span>
                <span className="text-muted-foreground">
                  {formatDateTime(finding.detectedAt)}<span className="mr-3" />{finding.source === "push" ? "pushを止めた" : finding.source === "watch" ? "新着の点検" : "履歴の点検"}
                </span>
              </div>
              <p className="text-xs break-all">
                <span className="mr-1.5 rounded bg-amber-100 px-1 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
                  {privacyTermCategoryLabel(finding.category)}
                </span>
                {finding.excerpt}
              </p>
              <div className="flex gap-2">
                {finding.status === "open" ? (
                  <>
                    <Button size="sm" variant="outline" onClick={() => void setFindingStatus(finding.id, "dismissed", "commit")}>
                      問題なし
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void setFindingStatus(finding.id, "resolved", "commit")}>
                      直した
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="outline" onClick={() => void setFindingStatus(finding.id, "open", "commit")}>
                    要確認へ戻す
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
