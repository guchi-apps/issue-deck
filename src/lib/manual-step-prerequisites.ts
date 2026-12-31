import { extractManualStepOrigin } from "@/lib/branch-flow";
import { isManualStepIssue } from "@/lib/github/approval-labels";
import { resolveProgressStatus, resolveReleaseLeftover } from "@/lib/issue-progress";
import { parseNewAppMarker } from "@/lib/new-app/launch-marker";
import type { Issue } from "@/types/issue";
import type { IssuePullRequest } from "@/types/pull-request";

/**
 * Issueが待っている相手（先に完了している必要があるIssue・PR）を本文から拾い、いまどこまで
 * 進んだかを解決する（#1705。#2003で手作業Issue以外へ広げた）。
 *
 * 手作業Issueのテンプレート（CLAUDE.md「ユーザーの手作業が残る場合は新規Issueとして起票する」）は
 * `## 前提条件`に「先に完了している必要があるIssue・PR」を、`## 関連`に起点Issueを書く決まりに
 * なっている。**書いてはあるが、それが今どうなっているかは書いた時点の話**で、実行する人は
 * 番号を1つずつ開いて「developには入ったのか」「本番へ出たのか」を確かめるしかなかった。
 *
 * 判定の材料は画面がすでに持っているIssueのキャッシュ（Project Statusの進捗）で、
 * **Issueの参照を解決するのにGitHub APIを1回も使わない**。Issueとして見つからなかった番号だけを
 * PRの可能性として呼び出し側が引く（`hooks/use-manual-step-prerequisites.ts`）。
 *
 * **状態を取れなかった参照は「待ち」に数えない。** 別リポジトリ・取得範囲外というだけで
 * 実行できる手作業を止めてしまわないため。左メニューの「ユーザーの作業待ち」の数え方
 * （`manual-step-attention.ts`）と同じ向きに倒している。
 *
 * **実施順序を書く場所はここ1つに寄せている**（#2003）。`guchi-apps/subpc`の#38/#39/#40の
 * ように順序が決まっている組み合わせは、これまでPR本文の散文にしか無く画面へ出ていなかった。
 * 手作業Issueのテンプレートにすでにある`## 前提条件`をどのIssueでも読むことにして、新しい
 * ラベルもスキーマ変更（`sub_issues`のWebhook購読）も足さずに順序を表せるようにしている。
 */

/** 本文から拾った参照1件 */
export type ManualStepReference = {
  /**
   * 参照先のリポジトリ。`owner/repo#123`形式で書かれていればそのリポジトリ、
   * 単なる`#123`ならIssue自身のリポジトリ。
   */
  repositoryFullName: string;
  number: number;
  /** `## 関連`に書かれた起点Issueか（画面では「起点」と添える） */
  origin: boolean;
  /**
   * `## 前提条件`に**書かれている**か（#2003）。起点から補った参照と区別する。
   * 明示された前提は取り消さないが、起点から補っただけの前提は、相手が自分を前提として
   * 挙げていれば取り消す（`collectPrerequisiteReferences`）。
   */
  explicit: boolean;
  /**
   * `develop`なら、参照先がdevelopまで進んだ時点で満たした扱いにする（#6370）。前提の行に
   * 「developへマージ済み」と書かれた参照と、公開が待っている手作業の参照に付く。
   * 無ければ従来どおりmainへの反映まで待つ（#4223）。
   */
  readyAt?: "develop";
  /**
   * 参照先がこのIssueの親で、親の実装が本番へ公開済み（#6702）。親がopenのままでも待ちに数えない。
   * 残りを子へ分けた親は子の完了を待つので、子が親のcloseを待つと両方が進まなくなる。
   */
  parentPublished?: true;
};

/**
 * 公開前の手作業Issueの本文に入る目印の先頭（`publish-flow/tasks.ts`）。公開はこのIssueのcloseを
 * 待つため、このIssueが同じ公開で運ばれるIssueのmain反映を待つと輪になる（#6370）。
 */
export const PUBLICATION_MANUAL_TASK_MARKER_PREFIX = "<!-- issue-deck:publication-manual:";
/** 公開が既存の手作業Issueを使い回すときに足す目印（`publish-flow/tasks.ts`）。起票元の印ではない */
export const PUBLICATION_MANUAL_TASK_REUSED_MARKER = `${PUBLICATION_MANUAL_TASK_MARKER_PREFIX}reused -->`;

/**
 * 参照先がどこまで進んだか。
 *
 * Issueは進捗（Project Status）で3段階（実装 → develop → main）に丸め、PRは
 * **マージ先を持っていないため段階に載せない**（`IssuePullRequest`にbaseブランチは無く、
 * マージ済みPRがdevelopまでなのかmainまで届いたのかはPR単体からは言えない）。
 */
export type ManualStepPrerequisiteStage =
  /** Issue: 進捗がDone＝mainへ反映済み */
  | "done-main"
  /** Issue: 進捗がDevelop・Release＝developへは入ったが本番未反映 */
  | "develop"
  /** Issue: 実装中（Planning〜Develop PR） */
  | "in-progress"
  /** Issue: 未着手 */
  | "not-started"
  /** Issue・PR: クローズ済み（PRは未マージのまま終わったもの） */
  | "closed"
  /** PR: マージ済み */
  | "merged"
  /** PR: マージ待ち */
  | "open"
  /** 手作業Issue（`71.manual-step`）: まだ実施されていない（#2003） */
  | "manual-pending"
  /** 手作業Issue: 実施してクローズ済み（#2003） */
  | "manual-done"
  /** キャッシュにも取得結果にも無く、状態が分からない */
  | "unknown";

export type ManualStepPrerequisite = ManualStepReference & {
  kind: "issue" | "pull-request" | "unknown";
  /** 分かっていればタイトル。分からなければnull（番号だけ出す） */
  title: string | null;
  htmlUrl: string | null;
  stage: ManualStepPrerequisiteStage;
  /** 画面に出す状態の短い日本語 */
  label: string;
  /**
   * 手作業の実行を妨げないか。`unknown`とクローズ済みは**妨げない側**に倒す
   * （もう進みようが無い参照で手作業を止めても、待つ先が無い）。
   */
  satisfied: boolean;
  /**
   * 3段階（実装 → develop → main）のうち現在地。段階に載らないもの（PR・手作業Issue・
   * クローズ済み・状態不明）はnullで、画面はドットを出さない。
   */
  stepIndex: 0 | 1 | 2 | null;
  /**
   * 参照先が手作業Issue（`71.manual-step`）か（#2003）。**手作業はdevelopもmainも通らない**ので
   * 3段階には載せず、実施したかどうかだけを出す。
   */
  manualStep: boolean;
};

export type ManualStepPrerequisiteSummary = {
  total: number;
  /** 実行を妨げない状態まで進んだ件数 */
  satisfiedCount: number;
  /** まだ待っている参照 */
  blocking: ManualStepPrerequisite[];
  /** 先頭に出す1行。待つ相手がいなければ実行できる旨 */
  message: string;
};

/** `owner/repo#123`または`#123` */
const REFERENCE_PATTERN = /(?:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+))?#(\d+)/g;
const PREREQUISITE_HEADING_PATTERN = /^#{2,3}\s*前提条件\s*$/;
const HEADING_PATTERN = /^#{2,3}\s/;
const FENCE_PATTERN = /^\s*(`{3,}|~{3,})/;
/** 2つの参照の間がこれだけなら、後ろの参照に書かれた条件を共有する（`#12、#13 がdevelopへマージ済み`） */
const REFERENCE_SEPARATOR_PATTERN = /^[\s、,，・と&＆/]*$/;
const DEVELOP_READY_PATTERN = /develop\s*(?:ブランチ)?\s*(?:へ|に)の?(?:マージ|入っ|取り込)/;
const MAIN_NOT_WAITED_PATTERN = /(?:main|本番)[^、。（）()]*待たな[^、。（）()]*/g;
const MAIN_WAIT_PATTERN = /main|本番/;
/** 条件を読む前に外す装飾。「`develop`へマージ」「**develop**へマージ」も同じ意味に読む（#6378） */
const INLINE_MARKUP_PATTERN = /[`*]/g;

/**
 * 1行の中の参照ごとに、「developへマージ済みで足りる」と書かれているかを返す（#6370）。
 * 条件は参照の後ろから次の参照までに書かれたものだけを読み、mainか本番にも触れていれば
 * （「待たない」と書かれている場合を除き）mainまで待つ側に倒す。
 */
function developReadyFlags(line: string, matches: RegExpExecArray[]): boolean[] {
  const flags: boolean[] = new Array(matches.length).fill(false);
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const next = matches[index + 1];
    const text = line
      .slice(matches[index].index + matches[index][0].length, next?.index)
      .replace(INLINE_MARKUP_PATTERN, "");
    flags[index] =
      next !== undefined && REFERENCE_SEPARATOR_PATTERN.test(text)
        ? flags[index + 1]
        : DEVELOP_READY_PATTERN.test(text) &&
          !MAIN_WAIT_PATTERN.test(text.replace(MAIN_NOT_WAITED_PATTERN, ""));
  }
  return flags;
}

/** 参照ごとに、前提の行でmainか本番の反映を待つと書かれているかを返す（#6378） */
function mainWaitFlags(line: string, matches: RegExpExecArray[]): boolean[] {
  const flags: boolean[] = new Array(matches.length).fill(false);
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const next = matches[index + 1];
    const text = line.slice(matches[index].index + matches[index][0].length, next?.index);
    flags[index] =
      next !== undefined && REFERENCE_SEPARATOR_PATTERN.test(text)
        ? flags[index + 1]
        : MAIN_WAIT_PATTERN.test(text.replace(MAIN_NOT_WAITED_PATTERN, ""));
  }
  return flags;
}

/** 前提の節でmainか本番の反映を待つと明記された参照（`owner/repo#123`） */
function explicitMainWaitKeys(body: string | null, repositoryFullName: string): Set<string> {
  const keys = new Set<string>();
  for (const line of prerequisiteSectionLines(body)) {
    const matches = [...line.matchAll(REFERENCE_PATTERN)];
    const mainWait = mainWaitFlags(line, matches);
    matches.forEach((match, index) => {
      if (mainWait[index]) keys.add(`${match[1] ?? repositoryFullName}#${match[2]}`);
    });
  }
  return keys;
}

/**
 * 本文の`## 前提条件`と`## 関連`から参照を拾う。
 *
 * `## 前提条件`の中は行を選ばずに`#番号`を拾う。テンプレートは「先に完了している必要がある
 * Issue・PR」の行にだけ番号を書くが、書式は人が書き足すため揺れる。**前提条件の節に書かれた
 * 番号は待つ相手**と読んで差し支えなく、行の見出しに依存させると拾い漏れる方が痛い。
 * コードブロックの中（コピペ用のコマンド）は拾わない。
 *
 * `## 関連`の起点を前提として補うのは**手作業Issueのときだけ**（`includeOrigin`）。一般のIssueの
 * `## 関連`は単に関わりのある番号を並べる欄で、待つ相手とは限らない（#2003）。
 *
 * @param body Issueの本文
 * @param repositoryFullName Issue自身のリポジトリ。`#123`形式の参照先になる
 * @param selfNumber Issue自身の番号。自分への参照は除く
 * @param options `includeOrigin`は`## 関連`の起点を前提として補うか（既定はtrue）
 */
export function extractManualStepReferences(
  body: string | null,
  repositoryFullName: string,
  selfNumber: number,
  options: { includeOrigin?: boolean } = {},
): ManualStepReference[] {
  const { includeOrigin = true } = options;
  const references: ManualStepReference[] = [];
  const seen = new Set<string>();

  function add(reference: ManualStepReference) {
    if (reference.repositoryFullName === repositoryFullName && reference.number === selfNumber) {
      return;
    }
    const key = `${reference.repositoryFullName}#${reference.number}`;
    if (seen.has(key)) {
      // 同じ番号が複数回書かれ、どれかがmainまで待つ書き方なら、待つ側に倒す
      if (reference.readyAt === undefined) {
        const existing = references.find(
          (candidate) => `${candidate.repositoryFullName}#${candidate.number}` === key,
        );
        if (existing) delete existing.readyAt;
      }
      return;
    }
    seen.add(key);
    references.push(reference);
  }

  for (const line of prerequisiteSectionLines(body)) {
    const matches = [...line.matchAll(REFERENCE_PATTERN)];
    const developReady = developReadyFlags(line, matches);
    matches.forEach((match, index) => {
      add({
        repositoryFullName: match[1] ?? repositoryFullName,
        number: Number(match[2]),
        origin: false,
        explicit: true,
        ...(developReady[index] ? { readyAt: "develop" as const } : {}),
      });
    });
  }

  // 起点Issue（`## 関連`）も待つ相手として扱う。多くの手作業は起点の変更が本番へ出た後で
  // なければ実行できない（`manual-step-attention.ts`）。ただし前提が「なし」と明記されていれば
  // 補わない（#6600。公開が待つ手作業は除く）
  const originNumber = includeOrigin ? extractManualStepOrigin(body) : null;
  if (originNumber !== null) {
    const key = `${repositoryFullName}#${originNumber}`;
    const existing = references.find(
      (reference) => `${reference.repositoryFullName}#${reference.number}` === key,
    );
    if (existing) {
      existing.origin = true;
    } else if (
      !declaresNoPrerequisite(body) ||
      // 公開が待つ手作業の扱いは変えない（起点を補い、developまでで足りる。#6370）
      body?.includes(PUBLICATION_MANUAL_TASK_MARKER_PREFIX)
    ) {
      add({ repositoryFullName, number: originNumber, origin: true, explicit: false });
    }
  }

  return references;
}

/**
 * Issue1件が待っている相手を決める（#2003）。画面（Issue詳細・一覧・左メニュー）は
 * **必ずここを通す**ので、どこから見ても同じ相手・同じ向きになる。
 *
 * `extractManualStepReferences`との違いは2つ。
 *
 * 1. **起点を前提として補うのは手作業Issueだけ。** 一般のIssueの`## 関連`は待つ相手ではない。
 *    手作業Issueでも、前提が「なし」と明記されていれば補わない（#6600）
 * 2. **起点から補っただけの前提は、相手が明示的に自分を待っていれば取り消す。** 手作業Issueは
 *    起点Issueへ紐付けて起票する決まり（CLAUDE.md）なので、順序が逆の組み合わせ——起点の側が
 *    手作業の完了を待つ——では、放っておくと両者が互いを待ち、画面には**逆向きの待ち**だけが
 *    出る。実例が`guchi-apps/subpc`の#38（起点）と#39（手作業）で、#39には「#38が完了して
 *    mainへ反映されるのを待ってください」と出ていた。**明示された前提が、補った前提に勝つ。**
 *
 * 手作業Issueは、**自分の完了を待つ親**（`waitingParentKeys`）を、明記されていても待たない（#6600）。
 *
 * **親の実装が本番へ公開済み**なら、子の親への待ちは手作業かどうかに関わらず満たした扱いにする
 * （`parentPublished`。#6702）。
 *
 * @param issue 判定するIssue
 * @param issues 相手の本文を読むための母集団（絞り込み前の全Issueでよい）
 */
export function collectPrerequisiteReferences(issue: Issue, issues: Issue[]): ManualStepReference[] {
  const includeOrigin = isManualStepIssue(issue.labels);
  const references = extractManualStepReferences(
    issue.body,
    issue.repositoryFullName,
    issue.number,
    { includeOrigin },
  );
  if (!includeOrigin) return markPublishedParent(issue, issues, references);

  // 公開が待っている手作業は、何も書かれていなくてもdevelopまでで足りる（#6370）。ただし
  // この公開で運ばれない別リポジトリの参照は上書きしない。使い回した既存のIssueは、人がmain・本番を
  // 待つと書いた参照も上書きしない。公開が起票したものは、mainを待つと公開と待ち合うので上書きする（#6378）
  const publicationWaits = issue.body?.includes(PUBLICATION_MANUAL_TASK_MARKER_PREFIX) ?? false;
  const mainWaits = issue.body?.includes(PUBLICATION_MANUAL_TASK_REUSED_MARKER)
    ? explicitMainWaitKeys(issue.body, issue.repositoryFullName)
    : new Set<string>();
  const resolved = publicationWaits
    ? references.map((reference) =>
        reference.repositoryFullName === issue.repositoryFullName &&
        !mainWaits.has(`${reference.repositoryFullName}#${reference.number}`)
          ? { ...reference, readyAt: "develop" as const }
          : reference,
      )
    : references;

  const waitingParents = waitingParentKeys(issue, issues);
  return markPublishedParent(issue, issues, resolved).filter((reference) => {
    if (waitingParents.has(`${reference.repositoryFullName}#${reference.number}`)) return false;
    if (reference.explicit) return true;
    const other = issues.find(
      (candidate) =>
        candidate.repositoryFullName === reference.repositoryFullName &&
        candidate.number === reference.number,
    );
    if (!other) return true;
    return !declaresPrerequisite(other, issue);
  });
}

/** GitHub上の親Issue。親が無いか、母集団に載っていなければundefined */
function findParentIssue(issue: Issue, issues: Issue[]): Issue | undefined {
  const parent = issue.hierarchy?.parent;
  if (!parent) return undefined;
  return issues.find(
    (candidate) =>
      candidate.repositoryFullName === parent.repositoryFullName &&
      candidate.number === parent.number,
  );
}

/**
 * 親の実装が本番へ公開済みなら、親への参照に`parentPublished`を付ける（#6702）。
 * 公開済みの材料は進捗の巡回が記録する「公開済み・残作業」（`resolveReleaseLeftover`）で、
 * GitHub APIは使わない。closeされた親と`Done`の親は、参照先の状態だけで満たした扱いになる。
 */
function markPublishedParent(
  issue: Issue,
  issues: Issue[],
  references: ManualStepReference[],
): ManualStepReference[] {
  const parent = findParentIssue(issue, issues);
  if (!parent || resolveReleaseLeftover(parent) === null) return references;
  return references.map((reference) =>
    reference.repositoryFullName === parent.repositoryFullName && reference.number === parent.number
      ? { ...reference, parentPublished: true as const }
      : reference,
  );
}

/**
 * 手作業Issueの親のうち、この手作業の完了を待っている側（`owner/repo#123`。#6600）。
 * 待ち合うと両方が進まないので、こちら側の待ちを外す。
 *
 * - 新規アプリの立ち上げの印（`new-app-launch`の`parent`）が指すIssue。立ち上げの親は子の
 *   完了で終わるIssueで、本文に子の番号を書かない
 * - GitHub上の親Issueで、その`## 前提条件`がこの手作業を挙げているもの
 *
 * **親子というだけでは外さない。** 手作業は起点の子にするのが通例で、起点の本番反映を
 * 本当に待つ手作業まで外れる。
 */
function waitingParentKeys(issue: Issue, issues: Issue[]): Set<string> {
  const keys = new Set<string>();
  const launchParent = parseNewAppMarker(issue.body)?.parent;
  if (launchParent) keys.add(launchParent);

  const parent = findParentIssue(issue, issues);
  if (parent && declaresPrerequisite(parent, issue)) {
    keys.add(`${parent.repositoryFullName}#${parent.number}`);
  }
  return keys;
}

/**
 * 本文の`## 前提条件`に**書かれている**前提だけを拾う（起点からの補いは含めない。#2003）。
 * 「自分を待っている相手」（`issue-dependents.ts`）は、書かれたものだけを辿る。
 */
export function extractExplicitPrerequisites(issue: Issue): ManualStepReference[] {
  return extractManualStepReferences(issue.body, issue.repositoryFullName, issue.number, {
    includeOrigin: false,
  });
}

/** `issue`の`## 前提条件`に`target`が書かれているか（#2003） */
function declaresPrerequisite(issue: Issue, target: Issue): boolean {
  return extractExplicitPrerequisites(issue).some(
    (reference) =>
      reference.repositoryFullName === target.repositoryFullName &&
      reference.number === target.number,
  );
}

/**
 * `## 前提条件`の「先に完了している必要があるIssue・PR」が「なし」と書かれているか（#6600）。
 * 行が無い・番号の無い別の書き方・空欄は「なし」と読まない。
 */
export function declaresNoPrerequisite(body: string | null): boolean {
  return prerequisiteSectionLines(body).some((line) => {
    if (!PREREQUISITE_ITEM_PATTERN.test(line)) return false;
    const value = line.replace(INLINE_MARKUP_PATTERN, "").replace(/^[^:：]*[:：]/, "");
    return PREREQUISITE_NONE_VALUE_PATTERN.test(value.trim());
  });
}

/** `## 前提条件`の節の行（コードフェンスの中を除く） */
function prerequisiteSectionLines(body: string | null): string[] {
  if (!body) return [];
  const lines = body.split("\n");
  const headingIndex = lines.findIndex((line) => PREREQUISITE_HEADING_PATTERN.test(line.trim()));
  if (headingIndex === -1) return [];

  const rest = lines.slice(headingIndex + 1);
  const nextHeading = rest.findIndex((line) => HEADING_PATTERN.test(line));
  const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);

  const result: string[] = [];
  let openFence: string | null = null;
  for (const line of section) {
    const fence = FENCE_PATTERN.exec(line);
    if (fence) {
      const marker = fence[1][0];
      if (openFence === null) openFence = marker;
      else if (marker === openFence) openFence = null;
      continue;
    }
    if (openFence !== null) continue;
    result.push(line);
  }
  return result;
}

/**
 * 参照をIssueキャッシュ・取得したPRと突き合わせて状態を解決する。
 *
 * @param references `extractManualStepReferences`の結果
 * @param issues 画面が持っているIssue一覧（open/closedとも）。リポジトリを跨いだ参照もここから引く
 * @param pullRequests Issueとして見つからなかった番号をPRとして引いた結果。手作業Issue自身の
 *   リポジトリのぶんだけを渡す
 * @param repositoryFullName 手作業Issue自身のリポジトリ
 */
export function resolveManualStepPrerequisites(
  references: ManualStepReference[],
  issues: Issue[],
  pullRequests: IssuePullRequest[],
  repositoryFullName: string,
): ManualStepPrerequisite[] {
  const issueByKey = new Map<string, Issue>();
  for (const issue of issues) {
    issueByKey.set(`${issue.repositoryFullName}#${issue.number}`, issue);
  }
  const pullRequestByNumber = new Map<number, IssuePullRequest>();
  for (const pullRequest of pullRequests) {
    pullRequestByNumber.set(pullRequest.number, pullRequest);
  }

  return references.map((reference) => {
    const issue = issueByKey.get(`${reference.repositoryFullName}#${reference.number}`);
    if (issue) return fromIssue(reference, issue);

    const pullRequest =
      reference.repositoryFullName === repositoryFullName
        ? pullRequestByNumber.get(reference.number)
        : undefined;
    if (pullRequest) {
      const linkedIssue =
        pullRequest.linkedIssueNumber !== null
          ? issueByKey.get(`${repositoryFullName}#${pullRequest.linkedIssueNumber}`)
          : undefined;
      return fromPullRequest(reference, pullRequest, linkedIssue);
    }

    return {
      ...reference,
      kind: "unknown",
      title: null,
      htmlUrl: null,
      stage: "unknown",
      label: "状態を取得できませんでした",
      satisfied: true,
      stepIndex: null,
      manualStep: false,
    };
  });
}

/**
 * Issue1件の「どこまで進んだか」。前提条件（待つ側）と、待たれている側（`issue-dependents.ts`）の
 * どちらもここを通すので、同じIssueが2つの画面で違う状態に見えない（#2003）。
 */
export function describeIssueStage(
  issue: Issue,
): Pick<ManualStepPrerequisite, "stage" | "label" | "satisfied" | "stepIndex" | "manualStep"> {
  // 手作業Issueはdevelopもmainも通らず、進捗Statusは`Ready`のまま実行者がcloseする
  // （CLAUDE.md「ユーザーの手作業が残る場合は新規Issueとして起票する」）。3段階に載せると、
  // 通っていない道を通ったかのように見えるため、実施したかどうかだけを出す
  if (isManualStepIssue(issue.labels)) {
    if (issue.state === "closed") {
      return {
        stage: issue.stateReason === "not_planned" ? "closed" : "manual-done",
        label: issue.stateReason === "not_planned" ? "実施せず終了" : "実施済み",
        satisfied: true,
        stepIndex: null,
        manualStep: true,
      };
    }
    return {
      stage: "manual-pending",
      label: "手作業・未実施",
      satisfied: false,
      stepIndex: null,
      manualStep: true,
    };
  }

  const status = resolveProgressStatus(issue);

  // Doneはmainへマージ完了（CLAUDE.md「Issueの進捗の状態遷移」）。closeより先に判定するのは、
  // Doneに達したIssueはcloseされるため——closedを先に見ると全部「クローズ済み」になる
  if (status === "done") {
    return {
      stage: "done-main",
      label: "mainへ反映済み",
      satisfied: true,
      stepIndex: 2,
      manualStep: false,
    };
  }
  if (issue.state === "closed") {
    // Doneまで行かずに閉じられたIssue。もう進まないので待っても仕方がない
    return {
      stage: "closed",
      label: "クローズ済み",
      satisfied: true,
      stepIndex: null,
      manualStep: false,
    };
  }
  if (status === "develop" || status === "release") {
    return {
      stage: "develop",
      label: "developへマージ済み・本番未反映",
      satisfied: false,
      stepIndex: 1,
      manualStep: false,
    };
  }
  if (status === "ready") {
    return {
      stage: "not-started",
      label: "未着手",
      satisfied: false,
      stepIndex: 0,
      manualStep: false,
    };
  }
  return { stage: "in-progress", label: "実装中", satisfied: false, stepIndex: 0, manualStep: false };
}

function fromIssue(reference: ManualStepReference, issue: Issue): ManualStepPrerequisite {
  const described = reference.parentPublished
    ? {
        stage: "done-main" as const,
        label: "親の実装は本番へ公開済み",
        satisfied: true,
        stepIndex: 2 as const,
        manualStep: false,
      }
    : describeIssueStage(issue);
  return {
    ...reference,
    kind: "issue" as const,
    title: issue.title,
    htmlUrl: issue.htmlUrl,
    ...described,
    satisfied: described.satisfied || (reference.readyAt === "develop" && described.stage === "develop"),
  };
}

function fromPullRequest(
  reference: ManualStepReference,
  pullRequest: IssuePullRequest,
  linkedIssue?: Issue,
): ManualStepPrerequisite {
  const base = {
    ...reference,
    kind: "pull-request" as const,
    title: pullRequest.title,
    htmlUrl: pullRequest.htmlUrl,
    // PRはマージ先を持っていないため、実装→develop→mainの段階には載せない
    stepIndex: null,
    manualStep: false,
  };
  if (pullRequest.merged) {
    // developへマージしただけでは本番へ出ていない（#4223）。PRのマージコミットがmainに入っているか
    // （`inProduction`。#6702）、対応Issueがmainへ反映済み（Done）と分かる場合だけ満たされたと
    // みなし、分からないうちは待ちに数える。途中PRは対応IssueがDoneにならないので前者で判定する
    if (pullRequest.baseRef === "develop") {
      const released =
        pullRequest.inProduction === true ||
        (linkedIssue !== undefined && resolveProgressStatus(linkedIssue) === "done");
      if (!released) {
        return {
          ...base,
          stage: "develop",
          label: "developへマージ済み・本番未反映",
          satisfied: reference.readyAt === "develop",
        };
      }
    }
    return { ...base, stage: "merged", label: "マージ済み", satisfied: true };
  }
  if (pullRequest.state === "closed") {
    return {
      ...base,
      stage: "closed",
      label: "未マージのままクローズ",
      satisfied: true,
    };
  }
  return { ...base, stage: "open", label: "マージ待ち", satisfied: false };
}

/** 参照の表示名（`#123`。別リポジトリなら`owner/repo#123`） */
export function formatManualStepReference(
  reference: ManualStepReference,
  repositoryFullName: string,
): string {
  const prefix =
    reference.repositoryFullName === repositoryFullName ? "" : reference.repositoryFullName;
  return `${prefix}#${reference.number}`;
}

/**
 * 先頭に出す1行を組み立てる。**待っている相手が何をするのを待っているのかまで書く**
 * （「まだ実行できません」だけでは、番号を開き直すことになって元の状態と変わらない）。
 *
 * 文頭は手作業Issueかどうかで変える（#2003）。手作業Issueは「いま手を動かしてよいか」を
 * 答える画面なので「まだ実行できません」でよいが、一般のIssueはエージェントが実装を進めること
 * 自体は止まらない（止まるのは多くの場合マージ）。断定を弱め、残っている件数を先に出す。
 *
 * @param options `manualStep`は手作業Issueの画面か（既定はtrue＝従来の文面）
 */
export function summarizeManualStepPrerequisites(
  prerequisites: ManualStepPrerequisite[],
  repositoryFullName: string,
  options: { manualStep?: boolean } = {},
): ManualStepPrerequisiteSummary {
  const { manualStep = true } = options;
  const blocking = prerequisites.filter((prerequisite) => !prerequisite.satisfied);
  const satisfiedCount = prerequisites.length - blocking.length;

  if (blocking.length === 0) {
    return {
      total: prerequisites.length,
      satisfiedCount,
      blocking,
      message: manualStep
        ? "前提はすべて満たされています。いま実行できます。"
        : "前提はすべて満たされています。",
    };
  }

  const head = blocking[0];
  const reference = formatManualStepReference(head, repositoryFullName);
  const rest = blocking.length > 1 ? `（ほか${blocking.length - 1}件）` : "";
  const lead = manualStep ? "まだ実行できません。" : `前提が${blocking.length}件残っています。`;
  return {
    total: prerequisites.length,
    satisfiedCount,
    blocking,
    message: `${lead}${reference} ${waitingFor(head)}のを待ってください${rest}。`,
  };
}

function waitingFor(prerequisite: ManualStepPrerequisite): string {
  switch (prerequisite.stage) {
    case "develop":
      return "がmainへ反映される";
    case "open":
      return "がマージされる";
    case "manual-pending":
      return "の手作業が実施される";
    default:
      return "が完了してmainへ反映される";
  }
}

/** `- 先に完了している必要があるIssue・PR: ...` の行（表記の揺れを吸収する） */
const PREREQUISITE_ITEM_PATTERN = /^\s*[-*]\s*(?:\*\*)?先に完了している必要がある/;
/** 「なし」だけが書かれている状態。参照を足すときは置き換える */
const PREREQUISITE_NONE_PATTERN = /(なし|無し)\s*[。.]?\s*$/;
/** 項目の値が「なし」で始まる（`なし（補足）`を含む。#6600） */
const PREREQUISITE_NONE_VALUE_PATTERN = /^(?:特に)?(?:なし|無し)(?=$|[\s。.、,（(])/;
const TODO_HEADING_PATTERN = /^#{2,3}\s*やること\s*$/;

/**
 * 本文の`## 前提条件`へ、待つ相手の参照（`owner/repo#123`）を書き足す（#2021）。
 *
 * 実機の設定変更を`guchi-apps/vps`・`guchi-apps/subpc`のIssueへ切り出したとき、手作業Issueは
 * **そのPRがマージされるまで実行できない**。その順序を画面（実施順序）とエージェントの両方へ
 * 伝える場所は`## 前提条件`だけなので、切り出しと同時にここへ書き足す。
 *
 * **書式の知識をこのファイルの外へ持ち出さない。** 読む側（`extractManualStepReferences`）と
 * 同じ節・同じ行を見て足すので、足したものが必ず読み返される。
 *
 * すでに同じ参照が節の中にあれば本文を変えない（押し直しで行が増えない）。
 */
export function appendPrerequisiteReference(body: string | null, reference: string): string {
  const source = body ?? "";
  if (prerequisiteSectionLines(source).some((line) => line.includes(reference))) return source;

  const lines = source.split("\n");
  const headingIndex = lines.findIndex((line) => PREREQUISITE_HEADING_PATTERN.test(line.trim()));

  if (headingIndex === -1) {
    // 節が無ければ作る。**`## やること`の前**に置く——テンプレートの並び（できるように
    // なること → 前提条件 → やること）から外れると、順番に読む人が前提を読み飛ばす
    const section = ["## 前提条件", "", `- 先に完了している必要があるIssue・PR: ${reference}`, ""];
    const todoIndex = lines.findIndex((line) => TODO_HEADING_PATTERN.test(line.trim()));
    if (todoIndex === -1) {
      const trimmed = source.replace(/\s*$/, "");
      return `${trimmed}\n\n${section.slice(0, 3).join("\n")}\n`;
    }
    return [...lines.slice(0, todoIndex), ...section, ...lines.slice(todoIndex)].join("\n");
  }

  const rest = lines.slice(headingIndex + 1);
  const nextHeadingOffset = rest.findIndex((line) => HEADING_PATTERN.test(line));
  const sectionEnd = nextHeadingOffset === -1 ? lines.length : headingIndex + 1 + nextHeadingOffset;

  for (let index = headingIndex + 1; index < sectionEnd; index += 1) {
    if (!PREREQUISITE_ITEM_PATTERN.test(lines[index])) continue;
    lines[index] = PREREQUISITE_NONE_PATTERN.test(lines[index])
      ? lines[index].replace(PREREQUISITE_NONE_PATTERN, reference)
      : `${lines[index].replace(/\s*$/, "")}、${reference}`;
    return lines.join("\n");
  }

  // 節はあるが行が無い場合は、節の末尾（最後の中身のある行の直後）へ足す
  let insertAt = sectionEnd;
  while (insertAt > headingIndex + 1 && lines[insertAt - 1].trim() === "") insertAt -= 1;
  lines.splice(insertAt, 0, `- 先に完了している必要があるIssue・PR: ${reference}`);
  return lines.join("\n");
}
