import { after, NextResponse, type NextRequest } from "next/server";

import { authorizeProtectedSharedTokenWrite } from "@/lib/shared-token-auth";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secret-cipher";
import { db } from "@/lib/db";
import { isUniqueConstraintError } from "@/lib/prisma-error";
import { notifyUnexpectedSharedTokenConsumer } from "@/lib/shared-token-consumer-alert";
import { generateSharedTokenValue } from "@/lib/shared-token-generate";
import {
  authenticateSharedTokenCaller,
  callerCanAccess,
  type SharedTokenCaller,
} from "@/lib/shared-token-clients";
import { canWriteSharedToken, parseSharedTokenInput } from "@/lib/shared-tokens";

async function authenticate(request: NextRequest): Promise<SharedTokenCaller | NextResponse> {
  const result = await authenticateSharedTokenCaller(
    request.headers.get("authorization"),
    request.headers.get("x-shared-token-consumer"),
  );
  return result.ok ? result.caller : NextResponse.json({ error: result.error }, { status: result.status });
}

/**
 * 鍵の登録漏れは、利用側が環境変数の値へ戻ると気付けないのでログに残す（#6620）。値は出さない。
 * 名前は呼び出し元の入力なので、JSON化して長さを切る。
 */
function forbiddenName(consumer: string, access: "read" | "write", name: string): NextResponse {
  console.warn(
    `[shared-token] 許可外の名前を拒否しました consumer=${consumer} access=${access} name=${JSON.stringify(name.slice(0, 100))}`,
  );
  return NextResponse.json({ error: "forbidden_name" }, { status: 403 });
}

function authorizeWrite(request: NextRequest, name: string): NextResponse | null {
  if (name !== "ISSUE_DECK_ACCESS_APP_TOKEN") return null;
  const result = authorizeProtectedSharedTokenWrite(request.headers.get("x-shared-token-write-authorization"));
  if (result === "ok") return null;
  return NextResponse.json(
    { error: result === "not_configured" ? "write_auth_not_configured" : "forbidden_write" },
    { status: result === "not_configured" ? 503 : 403 },
  );
}

export async function GET(request: NextRequest) {
  const caller = await authenticate(request);
  if (caller instanceof NextResponse) return caller;
  const { consumer } = caller;
  const viaClientKey = caller.kind === "client";
  const name = request.nextUrl.searchParams.get("name")?.trim();
  if (!name) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  // 許可外の名前は、登録の有無を返さないようDBを引く前に断る
  if (!callerCanAccess(caller, "read", name)) return forbiddenName(consumer, "read", name);

  const row = await db.sharedToken.findUnique({ where: { name } });
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });

  await db.sharedTokenUsage.create({ data: { sharedTokenId: row.id, consumer, action: "read", viaClientKey } });
  // 想定外の利用元ならPushで知らせる（#4998）。応答を遅らせず、失敗しても取得は成功させる
  after(() =>
    notifyUnexpectedSharedTokenConsumer(row, consumer).catch((error: unknown) =>
      console.warn("[shared-token-alert] 判定に失敗しました", error instanceof Error ? error.message : error),
    ),
  );
  return NextResponse.json({ name: row.name, value: decryptSecret(row.encryptedValue) });
}

export async function POST(request: NextRequest) {
  const caller = await authenticate(request);
  if (caller instanceof NextResponse) return caller;
  const { consumer } = caller;
  const viaClientKey = caller.kind === "client";
  const input = parseSharedTokenInput(await request.json().catch(() => null));
  if (!input) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  if (!callerCanAccess(caller, "write", input.name) || !canWriteSharedToken(input.name, consumer)) {
    return forbiddenName(consumer, "write", input.name);
  }
  const writeError = authorizeWrite(request, input.name);
  if (writeError) return writeError;

  // value省略時はissue-deckが生成する。生成した値は作成直後のこの応答でだけ返す（#4121）。
  const generatedValue = input.value === null ? generateSharedTokenValue() : null;
  const value = input.value ?? generatedValue!;

  try {
    const row = await db.sharedToken.create({
      data: {
        name: input.name,
        encryptedValue: encryptSecret(value),
        description: input.description,
        sourceReference: input.sourceReference,
        usages: { create: { consumer, action: "create", viaClientKey } },
      },
    });
    return NextResponse.json(
      { id: row.id, name: row.name, ...(generatedValue !== null ? { generatedValue } : {}) },
      { status: 201 },
    );
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return NextResponse.json({ error: "duplicate_name" }, { status: 409 });
    }
    throw error;
  }
}

// 既存の値を名前で上書きする（無ければ作る）。再発行で旧トークンが即失効するアプリ向け。
// 説明・移行元は指定があるときだけ更新し、省略時は既存の値を保つ。
export async function PUT(request: NextRequest) {
  const caller = await authenticate(request);
  if (caller instanceof NextResponse) return caller;
  const { consumer } = caller;
  const viaClientKey = caller.kind === "client";
  const input = parseSharedTokenInput(await request.json().catch(() => null));
  // 上書きは外部で決まった新しい値を差し替える経路なので、値の省略（自動生成）は受け付けない
  if (!input || input.value === null) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  if (!callerCanAccess(caller, "write", input.name) || !canWriteSharedToken(input.name, consumer)) {
    return forbiddenName(consumer, "write", input.name);
  }
  const writeError = authorizeWrite(request, input.name);
  if (writeError) return writeError;

  const encryptedValue = encryptSecret(input.value);
  const existing = await db.sharedToken.findUnique({ where: { name: input.name } });
  if (existing) {
    const row = await db.sharedToken.update({
      where: { id: existing.id },
      data: {
        encryptedValue,
        ...(input.description !== null ? { description: input.description } : {}),
        ...(input.sourceReference !== null ? { sourceReference: input.sourceReference } : {}),
        usages: { create: { consumer, action: "update", viaClientKey } },
      },
    });
    return NextResponse.json({ id: row.id, name: row.name }, { status: 200 });
  }

  try {
    const row = await db.sharedToken.create({
      data: {
        name: input.name,
        encryptedValue,
        description: input.description,
        sourceReference: input.sourceReference,
        usages: { create: { consumer, action: "create", viaClientKey } },
      },
    });
    return NextResponse.json({ id: row.id, name: row.name }, { status: 201 });
  } catch (error) {
    // 同時に別の書き込みが先に作成した場合は、409ではなく上書き側へ倒す
    if (isUniqueConstraintError(error)) {
      const row = await db.sharedToken.update({
        where: { name: input.name },
        data: { encryptedValue, usages: { create: { consumer, action: "update", viaClientKey } } },
      });
      return NextResponse.json({ id: row.id, name: row.name }, { status: 200 });
    }
    throw error;
  }
}
