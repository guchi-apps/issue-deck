/**
 * 共通ログイン（StatusHubのSSO。#6616）で作るアプリの、登録内容と雛形の宣言。
 * 仕様の正は`guchi-apps/status-hub`の`docs/sso-gateway.md`・`docs/access-control.md`。
 *
 * このファイルは純粋関数だけにする（`spec.ts`と同じ理由）。
 */

import type { ScaffoldCopy } from "@/lib/new-app/scaffold";
import { appTitleFor, publicUrlFor, type NewAppSpec } from "@/lib/new-app/spec";

/** 配布元。issue-deck自身のこのディレクトリを`main`から読んで配る */
const TEMPLATE_DIR = "templates/shared-login";

export const SHARED_LOGIN_FILES = [
  "src/proxy.ts",
  "src/app/login/page.tsx",
  "src/app/auth/signin/route.ts",
  "src/app/auth/signout/route.ts",
  "src/app/auth/sso/callback/route.ts",
  "src/lib/access/client.ts",
  "src/lib/access/decision.ts",
  "src/lib/request-origin.ts",
  "src/lib/shared-token.ts",
  "src/lib/sso/exchange.ts",
  "src/lib/sso/flow.ts",
  "src/lib/supabase/proxy-session.ts",
  "src/lib/supabase/server.ts",
  "src/lib/supabase/sign-out.ts",
];

/** StatusHubが登録時にアプリ別トークンを書き込む、共有トークンの名前（StatusHubと同じ式） */
export function accessAppTokenName(appId: string): string {
  return `${appId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_ACCESS_APP_TOKEN`;
}

export type SharedLoginRegistration = {
  id: string;
  name: string;
  permissions: string[];
  redirectUris: string[];
};

/**
 * 登録APIへ送る内容。**再実行は同じ内容でないと409になる**ので、決めごとだけから組み立てる
 * （再実行用の`scripts/register-shared-login.sh`にも同じ値を渡す）。
 */
export function sharedLoginRegistration(spec: NewAppSpec): SharedLoginRegistration {
  return {
    id: spec.repositoryName,
    name: spec.displayName.trim().slice(0, 60).trim(),
    permissions: ["member"],
    redirectUris: [`${publicUrlFor(spec)}auth/sso/callback`],
  };
}

export function sharedLoginCopies(spec: NewAppSpec): ScaffoldCopy[] {
  const replacements: [string, string][] = [
    ["__APP_ID__", spec.repositoryName],
    ["__APP_TOKEN_NAME__", accessAppTokenName(spec.repositoryName)],
    // 文字列リテラルごと置き換える。表示名の引用符で構文が壊れない
    ['"__APP_TITLE__"', JSON.stringify(appTitleFor(spec))],
  ];
  return SHARED_LOGIN_FILES.map((path) => ({
    source: `${TEMPLATE_DIR}/${path}`,
    path,
    transform: (content: string) =>
      replacements.reduce((text, [from, to]) => text.split(from).join(to), content),
  }));
}
