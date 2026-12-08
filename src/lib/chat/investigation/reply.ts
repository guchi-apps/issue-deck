import {
  runInvestigation,
  type CallModel,
  type InvestigationResult,
  type ModelMessage,
  type RunSession,
} from "@/lib/chat/investigation/agent";
import { parseEpicDraft, validateEpicDraft } from "@/lib/epic-draft/decompose";
import { callInvestigationModel } from "@/lib/chat/investigation/model";
import {
  linkedIssueNumber,
  runTool,
  searchTerms,
  type ToolResult,
} from "@/lib/chat/investigation/tools";
import { latestFixRequest, loadFixProgress } from "@/lib/chat/fix-progress-loader";
import type {
  ChatCard,
  ChatConfirmCard,
  ChatContext,
  ChatInvestigation,
  ChatTarget,
} from "@/lib/chat/types";
import { db } from "@/lib/db";
import { findRepositoryByFullName } from "@/lib/github/issue-create-service";
import { getInstallationToken } from "@/lib/github/app-auth";
import { REVIEW_FIX_NOTE_MAX_LENGTH } from "@/lib/dispatch/review-fix-session";
import { fetchPullRequest } from "@/lib/github/pull-requests-api";

/**
 * 調査エージェントの結果を、チャットの返信（本文・カード・次の会話コンテキスト）へ組み立てる（#4045）。
 *
 * **ここは書き込みをしない。** Issue案・修正依頼は確認カードとして返し、実行は確認APIだけが行う。
 * 調査のみの依頼は、モデルが提案を出しても`allowProposal`が偽なら捨てる。
 */

export type InvestigationDeps = {
  callModel?: CallModel;
  /** 1回の実行で調査から回答まで進める実行（Codex。#4199）。指定すると`callModel`は使わない */
  session?: RunSession;
  /** 時間の上限の差し替え（Codex CLI経由。#4109） */
  limits?: { maxDurationMs?: number; stepTimeoutMs?: number };
  tool?: (
    ctx: Parameters<typeof runTool>[0],
    name: string,
    args: Record<string, unknown>,
  ) => Promise<ToolResult>;
};

export type InvestigationReply = {
  text: string;
  cards: ChatCard[];
  needsConfirm: boolean;
  nextContext: ChatContext;
  /** AIが使えず調査に入れなかったか（呼び出し側が従来の定型応答へ戻す判断に使う） */
  unavailable: boolean;
};

/** AIを呼べなかった理由の種別と、利用者が次にすること（機密値は含まない固定文面だけ） */
export function describeUnavailable(stopReason: string): { kind: string; label: string; next: string } {
  // サブPCのCodex CLI経由（#4109）。種別は`codex-model.ts`が理由の先頭に付ける
  const codex = /Codex\((\w+)\)/.exec(stopReason)?.[1];
  if (codex) return describeCodexUnavailable(codex);
  if (/認証情報が設定/.test(stopReason)) {
    return { kind: "auth_missing", label: "AIの認証情報が未設定です", next: "設定のAI項目で認証情報を登録してから、再試行してください。" };
  }
  if (/HTTP (401|403)/.test(stopReason)) {
    return { kind: "auth_rejected", label: "AIの認証が拒否されました", next: "設定のAI項目で認証情報の有効期限・権限を確認してから、再試行してください。" };
  }
  // APIの残高切れは、待っても回復しない（#4109）。通常のレート制限と同じ案内にしない
  if (/credit_balance_exhausted|insufficient_quota|billing/.test(stopReason)) {
    return {
      kind: "api_credit_exhausted",
      label: "AI APIの残高（従量課金のクレジット）が尽きています",
      next: "待っても回復しません。API残高を補充するか、設定のAI実行プロバイダーをCodex（DeskMiniのサブスク枠）またはClaudeへ切り替えてから再試行してください。",
    };
  }
  if (/HTTP 429/.test(stopReason)) {
    return { kind: "rate_limited", label: "AIの利用上限に達しています", next: "しばらく待ってから再試行してください。" };
  }
  if (/HTTP 5\d\d|通信に失敗|時間切れ|時間の上限/.test(stopReason)) {
    return { kind: "network", label: "AIとの通信に失敗しました（通信エラーまたは時間切れ）", next: "少し待って再試行してください。続く場合はAIサービスの状況を確認します。" };
  }
  if (/読み取れませんでした|空でした|長すぎて/.test(stopReason)) {
    return { kind: "bad_response", label: "AIの応答を読み取れませんでした", next: "もう一度試してください。続けて失敗する場合は、質問を短く分けて送ってください。" };
  }
  return { kind: "other", label: "AIの調査を始められませんでした", next: "再試行してください。続く場合は設定のAI項目を確認してください。" };
}

/** 理由の先頭に付けた機械向けの種別（`Codex(usage_limit)`）を、画面に出す文面から外す */
function displayReason(reason: string): string {
  return reason.replace(/Codex\(\w+\)\s*/g, "");
}

function describeCodexUnavailable(code: string): { kind: string; label: string; next: string } {
  const kind = `codex_${code}`;
  switch (code) {
    case "offline":
    case "not_claimed":
      return { kind, label: "DeskMiniに接続できません（Codexの実行先が応答しません）", next: "DeskMiniとpollerが動いているかを実行状況パネルで確認してから、再試行してください。" };
    case "unsupported":
      return { kind, label: "DeskMiniのpollerがチャットのCodex実行に未対応です", next: "設定のフリート運用から「更新して再起動」でDeskMiniのpollerを更新してから、再試行してください。" };
    case "not_logged_in":
      return { kind, label: "DeskMiniのCodex CLIが未ログインです", next: "DeskMiniで `codex login`（ChatGPTアカウント）を済ませてから、再試行してください。" };
    case "api_key_auth":
      return { kind, label: "DeskMiniのCodex CLIがAPIキーでログインしています", next: "従量課金を避けるため使いません。DeskMiniで `codex logout` → `codex login`（ChatGPTアカウント）を行ってから、再試行してください。" };
    case "usage_limit":
      return { kind, label: "Codex（ChatGPTサブスク）の利用枠の上限に達しています", next: "枠がリセットされてから再試行するか、設定のAI実行プロバイダーをClaudeへ切り替えてください。" };
    case "timeout":
      return { kind, label: "Codexの応答が時間切れになりました", next: "少し待って再試行してください。続く場合は質問を短く分けて送ってください。" };
    case "bad_output":
      return { kind, label: "Codexの応答を読み取れませんでした", next: "もう一度試してください。続けて失敗する場合は、質問を短く分けて送ってください。" };
    case "unsupported_model":
      return { kind, label: "選択中のモデルはCodex実行に未対応です", next: "設定のAI項目で、調査用モデルをGPT系（Sol・Terra・Luna）にしてから再試行してください。" };
    case "provider_changed":
      return { kind, label: "AI実行プロバイダーが切り替わりました", next: "同じ内容をもう一度送ってください。" };
    default:
      return { kind: "codex_error", label: "DeskMiniでのCodex実行に失敗しました", next: "再試行してください。続く場合はDeskMiniの実行ログを確認してください。" };
  }
}

const ISSUE_ASK = /(issue|起案|起票)/i;
const FIX_ASK = /(直して|修正して|対応して|fix)/i;

/** 発言が書き込み系の提案を求めているか（調査だけの依頼から書き込みを始めないための関門） */
export function allowedProposals(text: string, prior: ChatInvestigation | null | undefined): {
  issue: boolean;
  fix: boolean;
} {
  const priorAgreed = (prior?.agreements.length ?? 0) > 0;
  const proceed = /(その方針|この方針|それで|お願い|進めて|続けて)/.test(text);
  return {
    issue: ISSUE_ASK.test(text),
    fix: FIX_ASK.test(text) || (proceed && priorAgreed && /(直|修正|対応)/.test(prior?.summary ?? "")),
  };
}

function mergeUnique(prior: string[], next: string[], max = 10): string[] {
  return [...new Set([...prior, ...next])].slice(-max);
}

function guessKind(result: InvestigationResult, number: number, fallback: "pr" | "issue"): "pr" | "issue" {
  for (const call of result.toolCalls) {
    if (call.args.number !== number) continue;
    if (/^get_(pull_request|pr_|ci_)/.test(call.name)) return "pr";
    if (call.name === "get_issue") return "issue";
  }
  return fallback;
}

/** 停止理由ごとの次の行動。取得失敗が無いのに権限・接続の確認を案内しない（#4198） */
function nextAction(result: InvestigationResult): string {
  const failed = result.toolCalls.filter((c) => !c.ok).length;
  const reason = result.stopReason ?? "";
  if (/取得の失敗が続/.test(reason) && failed > 0) return "次の行動: 取得に失敗した範囲があります。権限・接続を確認してから、もう一度聞いてください。";
  if (/繰り返/.test(reason)) return "次の行動: 取得済みの内容で足りるなら「それで進めて」と返してください。別の観点が必要なら、見てほしい範囲を普通の言葉で補足してください。";
  if (/上限/.test(reason)) return "次の行動: 「続けて」と返すと、未確認の部分から調べ直します。範囲を絞って聞き直しても構いません。";
  return "次の行動: もう一度送るか、聞きたい範囲を絞って送ってください。";
}

function fallbackText(result: InvestigationResult): string {
  const lines: string[] = [];
  if (result.facts.length) lines.push(`確認できたこと:\n${result.facts.map((f) => `- ${f}`).join("\n")}`);
  const failed = result.toolCalls.filter((c) => !c.ok).length;
  lines.push(`調べた回数: ${result.toolCalls.length}回（うち取得失敗${failed}回）`);
  if (result.unconfirmed.length) lines.push(`未確認:\n${result.unconfirmed.map((f) => `- ${f}`).join("\n")}`);
  if (result.stopReason) lines.push(`止まった理由: ${displayReason(result.stopReason)}`);
  lines.push(nextAction(result));
  return lines.join("\n");
}

async function findDuplicates(repositoryId: string, title: string) {
  const terms = searchTerms(title);
  if (terms.length === 0) return [];
  const rows = await db.issue.findMany({
    where: {
      repositoryId,
      state: "OPEN",
      OR: terms.flatMap((term) => [{ title: { contains: term } }]),
    },
    orderBy: { githubUpdatedAt: "desc" },
    take: 5,
    select: { number: true, title: true, htmlUrl: true, state: true },
  });
  return rows.map((r) => ({ number: r.number, title: r.title, htmlUrl: r.htmlUrl, state: String(r.state) }));
}

export async function replyWithInvestigation(params: {
  user: { id: string };
  context: ChatContext;
  text: string;
  target: { repo: string; number: number } | null;
  candidates: ChatTarget[];
  history: ModelMessage[];
  /** 既存の自動修正の対象外だったときの理由。調査の材料として渡す */
  note?: string;
  deps?: InvestigationDeps;
}): Promise<InvestigationReply> {
  const { user, context } = params;
  const defaultRepo = params.target?.repo ?? context.investigation?.target?.repo ?? context.repo;
  const known = params.target
    ? context.targets.find((t) => t.number === params.target?.number) ??
      (context.investigation?.target?.number === params.target.number ? context.investigation.target : null)
    : null;

  // 依頼済みの修正があれば、その進み具合を先に導いて材料にも使う（CI／レビュー待ちは完了にしない）
  const cards: ChatCard[] = [];
  let progressNote = "";
  if (params.target) {
    const action = latestFixRequest(context.actions, params.target.repo, params.target.number);
    if (action) {
      const progress = await loadFixProgress(user.id, action);
      if (progress) {
        cards.push(progress);
        progressNote = `\n\n[この会話で渡した修正依頼の進み具合（取得 ${progress.fetchedAt}）]\n${progress.phaseLabel}\n${progress.steps.map((s) => `${s.done ? "済" : "未"} ${s.label}${s.note ? `（${s.note}）` : ""}`).join("\n")}`;
      } else {
        progressNote = "\n\n[この会話で渡した修正依頼の進み具合は取得できませんでした。完了とは言えません（未確認）]";
      }
    }
  }

  const userText = [
    params.text,
    params.target ? `\n(対象: ${params.target.repo}#${params.target.number})` : "",
    params.candidates.length
      ? `\n(直前に見せた対象が複数: ${params.candidates.map((c) => `${c.repo}#${c.number}「${c.title}」`).join("、")}。依頼からどれか決められなければ、final の open_questions で具体的に聞き返す)`
      : "",
    params.note ? `\n(補足: ${params.note})` : "",
    progressNote,
  ].join("");

  const result = await runInvestigation({
    ctx: { user, defaultRepo, now: () => new Date() },
    callModel: params.deps?.callModel ?? callInvestigationModel,
    tool: params.deps?.tool,
    limits: params.deps?.limits,
    session: params.deps?.session,
    userText,
    history: params.history,
    investigation: context.investigation,
    targetHint: params.target ? `${params.target.repo}#${params.target.number}` : null,
  });

  const unavailable = result.steps === 0 && result.stopReason !== null && !result.reply;
  if (unavailable) {
    const failure = describeUnavailable(result.stopReason ?? "");
    // 相談内容は保存済み。同じ発言をそのまま送り直せる再試行を出す（操作案内で上書きしない）
    cards.push({
      type: "choice",
      question: "同じ内容でもう一度送れます。",
      options: [{ label: "同じ内容で再試行", send: params.text }],
    });
    return {
      text: `回答できませんでした：${failure.label}（${displayReason(result.stopReason ?? "")}）。${failure.next}\n相談内容は会話に残っています。定型の確認（「#番号どうなってる？」）は引き続き使えます。`,
      cards,
      needsConfirm: false,
      nextContext: context,
      unavailable: true,
    };
  }

  const allowed = allowedProposals(params.text, context.investigation);
  let text = result.reply || fallbackText(result);
  if (result.stopReason) {
    text = `${text}\n\n⚠️ 調査を途中で止めました: ${displayReason(result.stopReason)}。上の内容は、ここまでに確認できた範囲です。`;
    // 実行先の都合で止まった場合（Codexの利用枠・サブPC接続・API残高など。#4109）は、原因に合った
    // 次の行動と、同じ内容での再試行を出す
    const failure = describeUnavailable(result.stopReason);
    if (failure.kind.startsWith("codex_") || failure.kind === "api_credit_exhausted") {
      text += `\n${failure.label}。${failure.next}`;
      cards.push({
        type: "choice",
        question: "同じ内容でもう一度送れます。",
        options: [{ label: "同じ内容で再試行", send: params.text }],
      });
    }
  }

  if (result.evidence.length || result.facts.length || result.inferences.length || result.unconfirmed.length || result.stopReason) {
    cards.push({
      type: "investigation",
      evidence: result.evidence,
      facts: result.facts,
      inferences: result.inferences,
      unconfirmed: result.unconfirmed,
      stopReason: result.stopReason,
    });
  }

  // 提案 → 確認カード（書き込みは確認APIを通るまで走らない）
  let needsConfirm = false;
  const proposal = result.proposal;
  const proposalRepo = proposal.repo || defaultRepo || "";
  if (proposal.kind === "issue" && allowed.issue && proposal.title && proposal.body) {
    const repository = proposalRepo ? await findRepositoryByFullName(user.id, proposalRepo) : null;
    if (!repository) {
      text += `\n\n${proposalRepo || "リポジトリ"} へのアクセス権を確認できないため、Issue案は作りませんでした。`;
    } else {
      const duplicates = await findDuplicates(repository.id, proposal.title);
      const evidenceLines = result.evidence
        .filter((e) => e.url)
        .slice(0, 8)
        .map((e) => `- [${e.label}](${e.url})${e.ref ? `（${e.ref}、取得 ${e.fetchedAt}）` : ""}`);
      const body = [proposal.body, evidenceLines.length ? `## 根拠\n${evidenceLines.join("\n")}` : ""]
        .filter(Boolean)
        .join("\n\n");
      const card: ChatConfirmCard = {
        type: "confirm_issue",
        repo: proposalRepo,
        title: proposal.title,
        body,
        duplicates,
      };
      cards.push(card);
      needsConfirm = true;
      text += duplicates.length
        ? `\n\nIssue案を作りました。似た既存Issueが${duplicates.length}件あります。重複でないか確認してから作成してください。`
        : "\n\nIssue案を作りました。既存Issueに重複は見つかりませんでした（同期済みの範囲）。内容を確認して作成してください。";
    }
  } else if (proposal.kind === "epic" && allowed.issue) {
    // 親子Issue案（#4537）。読めない・権限外・循環・上限超過のときは作らず、理由を返す（定型のEpicは作らない）
    const draft = parseEpicDraft(proposal.epic);
    if (!draft) {
      text += "\n\n親子Issueの案を読み取れなかったため、作りませんでした。もう一度依頼してください。";
    } else {
      const repos = [...new Set([draft.parent.repo, ...draft.children.map((c) => c.repo)].filter(Boolean))];
      const found = new Map<string, Awaited<ReturnType<typeof findRepositoryByFullName>>>();
      for (const repo of repos) found.set(repo, await findRepositoryByFullName(user.id, repo));
      const errors = validateEpicDraft(draft, (repo) => !!found.get(repo));
      if (errors.length > 0) {
        text += `\n\n親子Issueの案を作れませんでした（作成していません）:\n${errors.map((e) => `- ${e}`).join("\n")}`;
      } else {
        const duplicates: Record<string, Awaited<ReturnType<typeof findDuplicates>>> = {};
        for (const child of draft.children) {
          if (child.existing) continue;
          const repository = found.get(child.repo);
          const dups = repository ? await findDuplicates(repository.id, child.title) : [];
          if (dups.length) duplicates[child.key] = dups;
        }
        cards.push({ type: "confirm_epic", repo: draft.parent.repo, draft, duplicates });
        needsConfirm = true;
        text += Object.keys(duplicates).length
          ? `\n\n親子Issueの案（親1件＋子${draft.children.length}件）を作りました。似た既存Issueがある子があります。重複でないか確認してから作成してください。`
          : `\n\n親子Issueの案（親1件＋子${draft.children.length}件）を作りました。内容と実行順序を確認して作成してください。作成しても子の実装は始まりません。`;
      }
    }
  } else if (proposal.kind === "fix_request" && allowed.fix) {
    const number = proposal.number ?? params.target?.number ?? null;
    const repoFull = proposalRepo;
    const repository = repoFull ? await findRepositoryByFullName(user.id, repoFull) : null;
    if (!number || !repository) {
      text += "\n\n修正依頼の対象PRまたはアクセス権を確認できないため、依頼カードは作りませんでした。";
    } else {
      try {
        const [owner, repo] = repoFull.split("/");
        const token = await getInstallationToken(repository.installation.installationId);
        const pr = await fetchPullRequest(owner, repo, number, token);
        const issueNumber = linkedIssueNumber(pr.head.ref);
        const investigatedHead = result.evidence
          .map((e) => /^HEAD ([0-9a-f]{7})/.exec(e.ref ?? "")?.[1])
          .find((sha) => sha);
        if (pr.state !== "open" || pr.merged) {
          text += "\n\nこのPRはクローズ・マージ済みのため、修正依頼は作りませんでした。";
        } else if (!issueNumber) {
          text += `\n\n${pr.head.ref} は issue-<番号> ブランチではなく、依頼を渡すIssueがありません。PR詳細から直接ご依頼ください。`;
        } else if (investigatedHead && !pr.head.sha.startsWith(investigatedHead)) {
          text += `\n\n調査後にHEADが進みました（調査 ${investigatedHead} → 現在 ${pr.head.sha.slice(0, 7)}）。古い前提で直さないよう、もう一度調べ直してから依頼してください。`;
        } else {
          // 過去のターンで合意した方針も依頼へ載せる（引き継いだ合意を落とさない）
          const agreed = mergeUnique(context.investigation?.agreements ?? [], result.agreements);
          const instruction = [
            proposal.body,
            agreed.length ? `## 合意済みの方針\n${agreed.map((a) => `- ${a}`).join("\n")}` : "",
            result.unconfirmed.length ? `## 確認できていない点\n${result.unconfirmed.map((a) => `- ${a}`).join("\n")}` : "",
          ]
            .filter(Boolean)
            .join("\n\n");
          // チャットからは依頼しない（#6127）。Actions経由の修正を#4680で廃止してから、確認カードの
          // 実行先（`requestPullRequestFix`）は常に失敗を返す。依頼はPR詳細の「Issueのセッションで直す」
          // （`/api/pull-requests/review-fix-session`）に一本化し、ここでは依頼文の下書きと案内だけ返す
          text += `\n\n${fixRequestGuidance({ number, headSha: pr.head.sha, issueNumber, instruction })}`;
        }
      } catch {
        text += "\n\nPRの最新状態を取得できなかったため、修正依頼カードは作りませんでした（未確認）。";
      }
    }
  }

  const targetNumber = params.target?.number ?? context.investigation?.target?.number ?? null;
  const targetRepo = params.target?.repo ?? context.investigation?.target?.repo ?? null;
  let target: ChatTarget | null = context.investigation?.target ?? null;
  if (targetNumber !== null && targetRepo) {
    target = {
      repo: targetRepo,
      number: targetNumber,
      kind: guessKind(result, targetNumber, known?.kind ?? "pr"),
      title: known?.title ?? context.investigation?.target?.title ?? "",
    };
  }
  const prior = context.investigation;
  const nextInvestigation: ChatInvestigation = {
    target,
    summary: [result.reply, ...result.facts].filter(Boolean).join(" / ").slice(0, 1200) || prior?.summary || "",
    evidence: result.evidence.length ? result.evidence : (prior?.evidence ?? []),
    agreements: mergeUnique(prior?.agreements ?? [], result.agreements),
    openQuestions: result.openQuestions,
    unconfirmed: result.unconfirmed,
    updatedAt: new Date().toISOString(),
  };
  return {
    text,
    cards,
    needsConfirm,
    nextContext: {
      ...context,
      repo: target?.repo ?? context.repo,
      // 番号なしの純粋な相談（候補も無い）は、以前の対象を持ち越さない
      targets: target ? [target] : params.candidates.length === 0 ? [] : context.targets,
      investigation: nextInvestigation,
    },
    unavailable: false,
  };
}

/**
 * 修正依頼の案内（#6127）。チャットからは依頼せず、PR詳細の「Issueのセッションで直す」へ案内する。
 * 合意した依頼内容は、そのボタンの方針メモ（上限`REVIEW_FIX_NOTE_MAX_LENGTH`字）へ貼れる形で添える。
 */
export function fixRequestGuidance(params: { number: number; headSha: string; issueNumber: number; instruction: string }): string {
  const note =
    params.instruction.length > REVIEW_FIX_NOTE_MAX_LENGTH
      ? `${params.instruction.slice(0, REVIEW_FIX_NOTE_MAX_LENGTH - 1)}…`
      : params.instruction;
  return [
    `PR #${params.number}（HEAD ${params.headSha.slice(0, 7)}）の修正は、チャットからは依頼できません。PR詳細（またはIssue #${params.issueNumber} の詳細）の「Issueのセッションで直す」から依頼してください。Issue #${params.issueNumber} のセッションへ渡り、同じPRのブランチで修正されます。このボタンはいまのコミットのレビューが要修正・要確認のときに出ます。出ていなければ、Issue #${params.issueNumber} の詳細の「追加指示」（セッションが動いているとき）か「実装を開始」から依頼してください。`,
    note ? `依頼の方針メモには、次の内容を貼れます。\n\n${note.split("\n").map((line) => `> ${line}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
