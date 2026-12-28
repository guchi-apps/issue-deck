import { CHECK_USER_LABEL, isCheckUserReasonLabel } from "@/lib/github/approval-labels";
import { LOCAL_LABEL_NAME } from "@/lib/github/project-status-dispatch";

// **このファイルはサーバー・クライアントの両方から読む。** クローズのメニュー
// （`issue-detail.tsx`）が`CLOSE_REASON_LABELS`を使うため、GitHubを叩くコードを
// ここへ置いてはいけない——`issues-api.ts`は`node:async_hooks`まで連れてきて、
// クライアントのチャンク生成がその場で落ちる。実際に外す処理は
// `issue-close-cleanup.ts`（サーバー専用）にある。

/**
 * クローズしたIssueに残ると害になるラベルかどうか（#2178）。
 *
 * **一覧をここへベタ書きしない。** 理由ラベル（`01.check-*`と旧名`00.qa-answered`）の判定は
 * `isCheckUserReasonLabel`が持っており、名前を写すと移行中のリネームで片方だけ取り残される。
 *
 * 対象は2種類。
 *
 * - **`00.check-user`と理由ラベル。** 「人の確認待ち」はopenなIssueにしか意味が無い。今も
 *   `reusable-issue-labels.yml`の`cleanup-on-close`が外しているが、あちらは配布先リポジトリの
 *   `workflows/vN`タグが上がるまで効かず、理由ラベルまで外すようになったのはv18より後の
 *   コミット（`docs/supported-repositories.md`「v18では理由ラベル`01.check-*`は外れない」）。
 * - **`11.local`。** 誰も外さないまま残る。closeで走っているセッションは畳まれる（#1518）が、
 *   ラベルはそのままなので、盤面では「ローカルで対応中」（`isIssueExecutionStarted`）のまま
 *   になり、KILLが届かなかったホストや`ALIVE`でないセッションは
 *   `scripts/reap-sessions.sh`のholdでCLOSED経路へ進めず、tmuxセッションの本数上限（#1361）を
 *   埋め続ける。再オープンしたときに無人実行の停止フラグが古いまま残るのも同じ理由。
 *
 * **`21.plan-required`などの実装オプションは外さない。** そのIssueが計画提示を要することは
 * closeしても変わらず、再オープンしたときに選び直させる理由が無い。
 */
export function isLabelClearedOnClose(name: string): boolean {
  if (name === CHECK_USER_LABEL) return true;
  if (name === LOCAL_LABEL_NAME) return true;
  return isCheckUserReasonLabel(name);
}

/**
 * クローズ理由ラベルの名前（`90.`〜`97.`の`Close: *`）。正本は`.github/labels.json`で、
 * 名前が一致していることは`src/lib/labels-manifest.test.ts`が確かめる（#3237）。
 */
export const CLOSE_REASON_LABEL_NAMES = {
  another: "90.Close: another",
  duplicate: "91.Close: duplicate",
  invalid: "92.Close: invalid",
  cannotReproduce: "93.Close: cannot-reproduce",
  wontfix: "94.Close: wontfix",
  obsolete: "95.Close: obsolete",
  completed: "96.Close: completed",
  wrongRepository: "97.Close: wrong-repository",
  unverified: "98.Close: unverified",
} as const;

/** クローズの分類。`done`＝完了、`skipped`＝確認しない、`declined`＝対応しない、`elsewhere`＝別で対応 */
export type CloseCategoryId = "done" | "skipped" | "declined" | "elsewhere";

export type CloseReason = {
  /** GitHub上のラベル名 */
  name: string;
  /** 画面に出す短い名前（バッジにも使う） */
  label: string;
  description: string;
};

export type CloseCategory = {
  id: CloseCategoryId;
  label: string;
  description: string;
  stateReason: "completed" | "not_planned";
  /** 内訳。空なら内訳を選ばずにクローズできる */
  reasons: readonly CloseReason[];
  /** 内訳を持たない分類が、分類そのものとして付けるラベル */
  labelName?: string;
  /** 手作業Issue（`71.manual-step`）でだけ出す */
  manualStepOnly?: boolean;
};

/**
 * 画面の「クローズする」で選ぶ分類と内訳（#6524）。
 *
 * **完了以外の`state_reason`はどれも`not_planned`で送る。** GitHubには`duplicate`もあるが、
 * Prismaの`IssueStateReason`に無いため使わず、「対応しない」と「別で対応」は理由ラベルで見分ける。
 * `96.Close: completed`は並べない（完了は`state_reason`だけで分かる）。
 *
 * **`another`と`wrongRepository`の境目**: 前者は別のIssue・PRで対応したもの（リポジトリは
 * 問わない）、後者は起票先のリポジトリを間違えたもの。
 */
export const CLOSE_CATEGORIES: readonly CloseCategory[] = [
  {
    id: "done",
    label: "完了",
    description: "やることが終わった",
    stateReason: "completed",
    reasons: [],
  },
  {
    // 確認の手作業を「もう確認しない」と決めて閉じる（#6571）。確認はしていないので`not_planned`
    id: "skipped",
    label: "確認しない",
    description: "確認せずに閉じる",
    stateReason: "not_planned",
    reasons: [],
    labelName: CLOSE_REASON_LABEL_NAMES.unverified,
    manualStepOnly: true,
  },
  {
    id: "declined",
    label: "対応しない",
    description: "このIssueは実施しない",
    stateReason: "not_planned",
    reasons: [
      {
        name: CLOSE_REASON_LABEL_NAMES.obsolete,
        label: "不要になった",
        description: "状況や仕様が変わり、必要がなくなった",
      },
      {
        name: CLOSE_REASON_LABEL_NAMES.wontfix,
        label: "見送る",
        description: "内容は正しいが、対応しないと決めた",
      },
      {
        name: CLOSE_REASON_LABEL_NAMES.invalid,
        label: "前提・内容が誤り",
        description: "書かれている前提や内容が正しくない",
      },
      {
        name: CLOSE_REASON_LABEL_NAMES.cannotReproduce,
        label: "再現できない",
        description: "確かめたが、同じ現象が起きない",
      },
    ],
  },
  {
    id: "elsewhere",
    label: "別で対応",
    description: "対応する場所がこのIssueではない",
    stateReason: "not_planned",
    reasons: [
      {
        name: CLOSE_REASON_LABEL_NAMES.another,
        label: "別のIssue・PRで対応",
        description: "ほかのIssueやPRで実装した・実装する",
      },
      {
        name: CLOSE_REASON_LABEL_NAMES.duplicate,
        label: "重複している",
        description: "同じ内容のIssueが既にある",
      },
      {
        name: CLOSE_REASON_LABEL_NAMES.wrongRepository,
        label: "リポジトリが違う",
        description: "起票先を間違えた。正しい場所で対応する",
      },
    ],
  },
];

/** 画面から受け取った文字列が、付けてよいクローズ理由ラベルか（APIの入力検証用） */
export function isCloseReasonLabelName(name: string): boolean {
  return CLOSE_CATEGORIES.some(
    (category) =>
      category.labelName === name || category.reasons.some((reason) => reason.name === name),
  );
}

/** 閉じ直すときに外す対象か。選択肢に無い`96.Close: completed`も含む */
export function isAnyCloseReasonLabel(name: string): boolean {
  return Object.values<string>(CLOSE_REASON_LABEL_NAMES).includes(name);
}
