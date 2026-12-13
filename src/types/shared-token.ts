export type SharedToken = {
  id: string;
  name: string;
  description: string | null;
  sourceReference: string | null;
  /** 想定される利用元（小文字）。空なら想定外の利用元の検知を行わない（#4998） */
  expectedConsumers: string[];
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  consumers: string[];
  /** 値を取得された最後の日時。登録・上書きの記録は含めない（#6294） */
  lastReadAt: string | null;
  /** 使用状況チェックの結果。未チェックは null */
  inspection: SharedTokenInspection | null;
};

/** `code`はコードでの参照、`doc`は文書だけ、`loose`は名前そのままではない（語が近いだけ）一致 */
export type SharedTokenReferenceKind = "code" | "doc" | "loose";

export type SharedTokenReference = {
  repository: string;
  path: string;
  url: string;
  kind: SharedTokenReferenceKind;
};

export type SharedTokenInspection = {
  checkedAt: string;
  references: SharedTokenReference[];
  incompleteReason: string | null;
  purpose: string | null;
};

/** 全件チェックの進み具合 */
export type SharedTokenCheckProgress = {
  running: boolean;
  total: number;
  done: number;
  error: string | null;
};

export type SharedTokenInput = {
  name: string;
  /** null は「値を指定しない」。登録時はissue-deckがランダム値を生成する。 */
  value: string | null;
  description: string | null;
  sourceReference: string | null;
};
