/**
 * 秘密値の入力の依頼（#6452）の検証・状態・文言。Prismaに触れないため、画面からもimportできる。
 *
 * 流れ: エージェントが`scripts/request-secret-input.sh`でキー名と用途を送る → 設定画面の「秘密値」に入力欄が出る
 * （Issue詳細はそこへ移るカードだけ。#6500） → 人が値を送る → `SECRET_PROVISION`ジョブを受けたDeskMiniが値を1回だけ受け取り、
 * `scripts/provision-secret.sh`で1Passwordへ登録してGitHubのsecretへ同期する → 固定の1行でセッションへ知らせる。
 *
 * **値はここにも、画面へ返す形（`SecretInputRequestView`）にも載せない。**
 */
import type { DispatchJobStatus } from "@/lib/dispatch/dispatch-job";

export const SECRET_MANIFEST_PATH = ".github/secrets-manifest.tsv";
export const SECRET_PURPOSE_MAX_LENGTH = 200;
export const SECRET_VALUE_MAX_LENGTH = 16_384;
/** 暗号化した値を持つ時間の上限。取りに来られないジョブが失効する時間（5分）と揃える */
export const SECRET_VALUE_TTL_MS = 5 * 60 * 1000;

/**
 * 登録後にセッションへ送る1行。**送るのはこの固定文面だけ**で、入力の前に画面へ全文を出す
 * （CLAUDE.md「画面が用意した固定文面を1クリックで送る」）。
 */
export const SECRET_REGISTERED_INSTRUCTION =
  "issue-deckの画面から、依頼された秘密値が登録されました。Issueの最新のコメントで登録されたキー名を確認し、作業を続けてください。";

/** 依頼がすべて取り消され、登録済みのぶんも無いときに送る1行。扱いは上と同じ */
export const SECRET_CANCELED_INSTRUCTION =
  "issue-deckの画面で、秘密値の入力の依頼が取り消されました。値は登録されていません。Issueの最新のコメントを確認してください。";

export type SecretInputStatus = "waiting" | "submitted" | "registered" | "failed" | "canceled";

/** 値を入力できる状態（失敗したら入れ直せる） */
export const SECRET_INPUT_ENTERABLE: SecretInputStatus[] = ["waiting", "failed"];
/** まだ終わっていない状態。1件でもあれば、セッションへはまだ知らせない */
export const SECRET_INPUT_OPEN: SecretInputStatus[] = ["waiting", "submitted", "failed"];

/**
 * 登録に失敗した理由。**`scripts/run-secret-provision.sh`はこの語だけを報告し**、スクリプトの出力は送らない
 * （1PasswordやGitHubのエラー文に値が混ざっても、画面・DBへ届かない）。
 */
const FAILURE_MESSAGES = {
  exists: "1PasswordかGitHubに、既に別の値が登録されています。何も変更していません。",
  read_failed: "1Passwordの既存の値を確認できませんでした。上書きを防ぐため、何も変更していません。",
  github_check_failed: "GitHubのsecretの有無を確認できませんでした。上書きを防ぐため、何も変更していません。",
  write_failed: "1Passwordへ登録できませんでした。",
  sync_failed: "1Passwordへは登録しましたが、GitHubへ同期できませんでした。同じ値を入力し直すと、同期からやり直します。",
  handover_failed: "DeskMiniが値を受け取れませんでした。",
  not_processed: "DeskMiniで処理されないまま終わりました。",
  unknown: "登録できませんでした。",
} as const;

export type SecretInputFailureKind = keyof typeof FAILURE_MESSAGES;

export function parseSecretInputFailure(value: unknown): SecretInputFailureKind {
  return typeof value === "string" && Object.hasOwn(FAILURE_MESSAGES, value)
    ? (value as SecretInputFailureKind)
    : "unknown";
}

export function describeSecretInputFailure(kind: string | null): string {
  return FAILURE_MESSAGES[parseSecretInputFailure(kind)];
}

export type SecretInputRequestView = {
  id: string;
  repositoryFullName: string;
  issueNumber: number;
  key: string;
  purpose: string;
  opReference: string;
  githubName: string;
  status: SecretInputStatus;
  failureMessage: string | null;
  /** 既存の値を置き換える選択肢を出すか（既に値があって止まったときだけ） */
  canReplace: boolean;
  /** セッションへの1行。`none`は未送信、`sending`は送信待ち */
  notify: "none" | "sending" | "sent" | "failed";
  notifyFailure: string | null;
  createdAt: string;
};

export function parseSecretKey(value: unknown): string | null {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,99}$/.test(value) ? value : null;
}

export function parseSecretPurpose(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > SECRET_PURPOSE_MAX_LENGTH) return null;
  return /[\u0000-\u001f\u007f]/.test(text) ? null : text;
}

export function parseSecretRef(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(value) && !value.includes("..")
    ? value
    : null;
}

/** 入力された値の検証。通らなければ理由を返す（**理由に値を含めない**） */
export function validateSecretValue(value: unknown): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof value !== "string" || value === "") return { ok: false, message: "値を入力してください。" };
  if (value.length > SECRET_VALUE_MAX_LENGTH) return { ok: false, message: "値が長すぎます。" };
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, message: "改行や制御文字を含む値は、ここからは登録できません。" };
  }
  if (value !== value.trim()) return { ok: false, message: "値の前後に空白が入っています。" };
  return { ok: true, value };
}

export type SecretManifestEntry = { opReference: string; githubName: string };

type ManifestRow = { key: string; scope: string; kind: string; githubName: string; source: string };

function parseManifest(text: string): ManifestRow[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !line.startsWith("#"))
    .map((line) => {
      const [key = "", scope = "", kind = "", githubName = "", source = ""] = line.split("\t");
      return { key, scope, kind, githubName, source: source.trim() };
    });
}

/** 大文字小文字の違いと、`?attribute=`などの変換指定を除いた参照先 */
function normalizeOpReference(source: string): string {
  return source.split("?")[0].toLowerCase();
}

/**
 * マニフェストから登録先を引く。**表示した登録先へ、そのキーの値だけが入る**と言えない行は断る。
 */
export function resolveSecretManifestEntry(
  manifest: string,
  key: string,
): { ok: true; entry: SecretManifestEntry } | { ok: false; message: string } {
  const reject = (message: string) => ({ ok: false as const, message });
  const rows = parseManifest(manifest);
  const own = rows.filter((row) => row.key === key);
  if (own.length === 0) {
    return reject(
      `${SECRET_MANIFEST_PATH} に ${key} の行がありません。作業ブランチへ行を足してpushし、--ref でそのブランチを指定してください。`,
    );
  }
  if (own.length > 1) return reject(`${SECRET_MANIFEST_PATH} に ${key} の行が複数あります。`);
  const [row] = own;
  if (row.scope !== "repo" || row.kind !== "secret") {
    return reject(`${key} は対象外です（SCOPEが repo、KINDが secret の行だけを登録できます）。`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(row.githubName) || /^GITHUB_/i.test(row.githubName)) {
    return reject(`${key} のGH_NAMEが不正です。`);
  }
  if (row.source.length > 500 || !/^op:\/\/[^/?]+\/[^/?]+\/[^/?]+$/.test(row.source)) {
    return reject(`${key} のSOURCEが op://vault/item/field の形ではありません。`);
  }
  const shared = rows.find(
    (other) =>
      other !== row &&
      (normalizeOpReference(other.source) === normalizeOpReference(row.source) ||
        other.githubName.toUpperCase() === row.githubName.toUpperCase()),
  );
  if (shared) return reject(`${key} の登録先は ${shared.key} と共有されているため、ここからは登録できません。`);
  return { ok: true, entry: { opReference: row.source, githubName: row.githubName } };
}

/** 1Passwordの項目が、そのリポジトリ自身のものか（`op://apps/<リポジトリ名>/…`） */
export function isOwnSecretItem(opReference: string, repositoryFullName: string): boolean {
  const item = opReference.replace(/^op:\/\//, "").split("/")[1] ?? "";
  return item.toLowerCase() === (repositoryFullName.split("/")[1] ?? "").toLowerCase();
}

export function manifestReferences(manifest: string, opReference: string): boolean {
  const target = normalizeOpReference(opReference);
  return parseManifest(manifest).some((row) => normalizeOpReference(row.source) === target);
}

export function buildSecretInputActiveKey(repositoryFullName: string, issueNumber: number, key: string): string {
  return `${repositoryFullName}#${issueNumber}:${key}`;
}

/** 登録のジョブが終わっているか（終わっていれば依頼も結末へ進める） */
export function isFinishedJobStatus(status: DispatchJobStatus): boolean {
  return status !== "QUEUED" && status !== "CLAIMED" && status !== "RUNNING";
}

export function selectSecretInputRequests(
  requests: readonly SecretInputRequestView[] | undefined,
  repositoryFullName: string,
  issueNumber: number,
): SecretInputRequestView[] {
  return (requests ?? []).filter(
    (request) => request.repositoryFullName === repositoryFullName && request.issueNumber === issueNumber,
  );
}

/**
 * 1つのIssueの依頼をまとめた状態。設定の枠・Issue詳細のカード・区分の⚠が同じ分け方を読む。
 */
export function summarizeSecretRequests(requests: readonly SecretInputRequestView[]) {
  const registered = requests.filter((request) => request.status === "registered");
  // 取り消しの行は、セッションへの連絡が要る間だけ返ってくる
  const canceled = requests.filter((request) => request.status === "canceled");
  const open = requests.filter((request) => request.status !== "registered" && request.status !== "canceled");
  const unsent =
    open.length === 0 ? [...registered, ...canceled].filter((r) => r.notify === "failed" || r.notify === "none") : [];
  // 連絡済みの登録は、次に送る1行を選ぶときに数えない（`notifySecretRegistered`と同じ分け方）
  const unnotified = registered.filter((request) => request.notify !== "sent");
  const canceledOnly = unnotified.length === 0 && canceled.length > 0;
  const instruction = open.length === 0 && unnotified.length === 0 ? SECRET_CANCELED_INSTRUCTION : SECRET_REGISTERED_INSTRUCTION;
  /** 利用者の操作が要るか（登録中・連絡中は含めない） */
  const attention = open.some((r) => r.status !== "submitted") || unsent.length > 0;
  return { registered, canceled, open, unsent, unnotified, canceledOnly, instruction, attention };
}

/** 依頼をIssueごとにまとめる（並びは依頼が古い順のまま） */
export function groupSecretInputRequests(requests: readonly SecretInputRequestView[]) {
  const groups = new Map<string, { repositoryFullName: string; issueNumber: number; requests: SecretInputRequestView[] }>();
  for (const request of requests) {
    const key = `${request.repositoryFullName}#${request.issueNumber}`;
    const group = groups.get(key);
    if (group) group.requests.push(request);
    else {
      groups.set(key, {
        repositoryFullName: request.repositoryFullName,
        issueNumber: request.issueNumber,
        requests: [request],
      });
    }
  }
  return [...groups.entries()].map(([key, group]) => ({ key, ...group }));
}
