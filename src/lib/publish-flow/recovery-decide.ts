/**
 * 新方式の公開の本番復旧（#5715）の判定。**IOを持たない純関数だけを置く。** 実行は`recovery.ts`と`advance.ts`。
 *
 * デプロイか稼働確認が失敗したら、「自動で直して再公開」と「前の版へ戻す」（戻せるアプリのみ）を並べて聞く
 * （#5712「利用者に聞くのは次の場合だけ」）。直すときは、mainを起点にした修正だけの公開として同じ5工程を通す。
 */
import type { ExternalDeploy } from "@/lib/publish-flow/external-deploy";
import type { QuestionDraft } from "@/lib/publish-flow/fix-decide";

/**
 * 前の版へ戻せる`deploy.yml`か。手動起動の入力`rollback_ref`（戻す先のタグ）と`rollback_request`
 * （依頼の識別子）を持ち、識別子を実行名（`run-name`）へ入れるものだけ
 */
export function isRollbackCapableWorkflow(deployWorkflowText: string | null): boolean {
  if (!deployWorkflowText) return false;
  const dispatch = /^\s*workflow_dispatch:\s*\n([\s\S]*?)^\S/m.exec(`${deployWorkflowText}\nEND`);
  return (
    dispatch !== null &&
    /^\s+rollback_ref:\s*$/m.test(dispatch[1]) &&
    /^\s+rollback_request:\s*$/m.test(dispatch[1]) &&
    /^run-name:.*inputs\.rollback_request/m.test(deployWorkflowText)
  );
}

export type RollbackPlan = { ok: true; tag: string; version: string } | { ok: false; reason: string };

/**
 * 前の版へ戻せるか。**DBの変更を含む版は戻さない**（古いコードが新しいスキーマで動く保証が無く、
 * マイグレーションは逆向きに当てられないため）
 */
export function decideRollback(input: {
  capable: boolean;
  /**
   * deploy.ymlが稼働版を照合するか。照合しないと戻した版も確かめられず、戻した後に止まるため戻さない（#6416）。
   * 省略時は照合する扱い
   */
  versionChecked?: boolean;
  previousVersion: string | null;
  previousTagExists: boolean;
  /** 前の版のタグから今回のマージまでに変わったファイル。取れなければnull */
  changedFiles: readonly string[] | null;
  /** deploy.ymlが無い（デプロイし直して戻す手段が無い。#6426） */
  noDeployWorkflow?: boolean;
}): RollbackPlan {
  if (input.noDeployWorkflow) return { ok: false, reason: "このアプリには前の版へデプロイし直す手段がありません" };
  if (!input.capable) return { ok: false, reason: "このアプリのdeploy.ymlは前の版へのデプロイに対応していません" };
  if (input.versionChecked === false) return { ok: false, reason: "このアプリのdeploy.ymlは稼働版を照合しないため、戻した版を確かめられません" };
  if (!input.previousVersion) return { ok: false, reason: "前の版を特定できません" };
  const tag = `v${input.previousVersion}`;
  if (!input.previousTagExists) return { ok: false, reason: `前の版のタグ${tag}が見つかりません` };
  if (input.changedFiles === null) return { ok: false, reason: "前の版からの変更を確認できません" };
  if (input.changedFiles.some((file) => file.startsWith("prisma/migrations/"))) {
    return { ok: false, reason: "今回の公開にDBの変更（マイグレーション）が含まれるため、前の版へは戻せません" };
  }
  return { ok: true, tag, version: input.previousVersion };
}

export const REPUBLISH_OPTION_KEY = "republish";
export const ROLLBACK_OPTION_KEY = "rollback";

/** 外部の配備（#6501）の失敗。`tag`は配備し直す版 */
export type ExternalDeployFailure = { deploy: ExternalDeploy; tag: string };

/** デプロイか稼働確認が失敗したときの質問。戻せないときは理由を添えて選択肢から外す */
export function deployFailedQuestion(input: { reason: string; rollback: RollbackPlan; external?: ExternalDeployFailure | null }): QuestionDraft {
  const { rollback, external } = input;
  return {
    kind: "deploy_failed",
    question: input.reason,
    detail:
      [
        // 失敗した版は自動では配備し直されず、Actionsを再実行しても変わらない
        external
          ? `コードを直さずやり直すときは、${external.deploy.place}で次を実行してください。成功すると自動で先へ進みます。\n${external.deploy.retryCommand(external.tag)}\nログ: ${external.deploy.logCommand}`
          : "",
        rollback.ok ? "" : `前の版へは戻せません: ${rollback.reason}`,
      ]
        .filter(Boolean)
        .join("\n") || null,
    options: [
      {
        key: REPUBLISH_OPTION_KEY,
        label: "自動で直して再公開",
        description: external
          ? "失敗した工程を渡して修正だけの公開を作り、点検から本番反映まで同じ流れで出し直します"
          : "失敗したジョブのログを渡して修正だけの公開を作り、点検から本番反映まで同じ流れで出し直します",
      },
      ...(rollback.ok
        ? [
            {
              key: ROLLBACK_OPTION_KEY,
              label: `前の版へ戻す（v${rollback.version}）`,
              description: "前の版のタグを本番へデプロイし直します。今回の変更はmain・developに残り、次の公開で改めて出します",
            },
          ]
        : []),
    ],
    recommendation: REPUBLISH_OPTION_KEY,
    reason: external
      ? "失敗の多くはコードか設定の修正で直り、今回の変更を出し直せるため"
      : "失敗の多くはコードか設定の修正で直り、今回の変更を出し直せるため。再実行して成功した場合も自動で先へ進みます",
  };
}

export const CONFIRMED_OPTION_KEY = "confirmed";

/**
 * deploy.ymlに稼働版の照合が無いrepoで、デプロイの成功後に本番で動いているかを聞く質問（#6416）。
 * 照合が無いと戻した版も確かめられないため、「前の版へ戻す」は出さない（`decideRollback`）
 */
export function verifyProductionQuestion(input: { runUrl: string | null; external?: ExternalDeploy | null }): QuestionDraft {
  const external = input.external;
  return {
    kind: "verify_production",
    question: external
      ? `${external.place}から本番の配備結果が届いていません。本番で新しい版が動いているかを確認してください`
      : "本番デプロイは成功しました。本番で新しい版が動いているかを確認してください",
    detail: [
      external
        ? `${external.place}が止まっているか、配備が途中で終わった可能性があります。結果が届くと、この質問は自動で閉じます。\nログ: ${external.logCommand}`
        : "このアプリのdeploy.ymlは稼働版を照合しないため、自動では確認できません。",
      input.runUrl ? `デプロイの実行: ${input.runUrl}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    options: [
      {
        key: CONFIRMED_OPTION_KEY,
        label: "確認した",
        description: "本番で新しい版が動いていることを確かめました。developへ戻して公開を完了します",
      },
      {
        key: REPUBLISH_OPTION_KEY,
        label: "動いていない: 自動で直して再公開",
        description: "どう動いていないかを入力してください。その症状を渡して修正だけの公開を作り、点検から本番反映まで出し直します",
      },
    ],
    recommendation: null,
    reason: null,
  };
}

/** 修正だけの公開に渡す指示。ログは修正セッションがネットワークを使えないため、ここで渡す */
export function hotfixInstruction(input: {
  reason: string;
  runUrl: string | null;
  failedJobs: readonly string[];
  logExcerpt: string | null;
  userText?: string | null;
  /** デプロイは成功したが、利用者が本番で動いていないと報告した（#6416）。失敗ログは無い */
  reported?: boolean;
  /** deploy.ymlの無いアプリ（#6426） */
  noDeploy?: boolean;
  /** deploy.ymlの外での配備が失敗した（#6501） */
  external?: ExternalDeploy | null;
}): string {
  return [
    input.reported && input.noDeploy
      ? "mainへマージした版を利用者が確かめたところ、正しく動いていないと報告しました。このアプリに本番デプロイはありません。報告された症状の原因を直してください。直すのは原因だけにし、他の変更は入れないでください。"
      : input.reported
      ? "本番デプロイは成功しましたが、利用者が本番で正しく動いていないと報告しました。報告された症状の原因を直してください。直すのは原因だけにし、他の変更は入れないでください。"
      : input.noDeploy
        ? "mainへのマージ後の配布（またはReleaseの公開）が失敗しました。このアプリに本番デプロイはありません。原因を直してください。直すのは失敗の原因だけにし、他の変更は入れないでください。"
        : input.external
          ? `${input.external.place}での本番の配備が失敗しました。GitHub Actionsの実行は成功しているため、失敗ログはありません。下の状況にある工程から原因を調べて直してください。直すのは失敗の原因だけにし、他の変更は入れないでください。`
          : "本番デプロイ（または稼働確認）が失敗しました。原因を直してください。直すのは失敗の原因だけにし、他の変更は入れないでください。",
    `状況: ${input.reason}`,
    input.runUrl ? `失敗した実行: ${input.runUrl}` : "",
    input.failedJobs.length > 0 ? `失敗したジョブ: ${input.failedJobs.join("・")}` : "",
    input.logExcerpt ? `ログの末尾（秘密値は伏せてあります）:\n${input.logExcerpt}` : "",
    input.userText ? `${input.reported ? "利用者が報告した症状" : "利用者の指示"}: ${input.userText}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export type RollbackRunObservation = { createdAt: string; status: string; conclusion: string | null; htmlUrl: string };

export type RollbackStep =
  | { kind: "wait" }
  | { kind: "failed"; reason: string }
  | { kind: "verify"; run: RollbackRunObservation }
  /** 起動から時間が経っても実行が現れない */
  | { kind: "missing" };

/** 戻すデプロイの進み具合。起動した時刻より後に作られた実行だけを見る */
export function decideRollbackStep(input: {
  runs: readonly RollbackRunObservation[];
  requestedAt: Date;
  now: Date;
}): RollbackStep {
  const after = input.runs
    .filter((run) => run.createdAt !== "" && new Date(run.createdAt).getTime() >= input.requestedAt.getTime() - 60_000)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const run = after[0];
  if (!run) return input.now.getTime() - input.requestedAt.getTime() > 15 * 60_000 ? { kind: "missing" } : { kind: "wait" };
  if (run.status !== "completed") return { kind: "wait" };
  if (run.conclusion !== "success") return { kind: "failed", reason: `前の版へのデプロイが失敗しました（${run.htmlUrl}）` };
  return { kind: "verify", run };
}
