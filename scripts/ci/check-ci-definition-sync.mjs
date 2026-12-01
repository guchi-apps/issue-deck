#!/usr/bin/env node
// 必須検査の正本（ci/required-checks.json）と、それを実行するci.ymlがずれていないかを検査する（#4065）。
//
// - .github/workflows/ci.yml: 定義の各グループに同名のジョブがあり、そのジョブが
//   `run-required-checks.mjs --group <グループ名>` を呼んでいること。定義に無いジョブは
//   通知・情報提供だけのもの（INFORMATIONAL_JOBS）に限ること（必須検査を定義の外へ書くと、
//   定義に基づく検査から漏れるため）
// - `aggregates`のまとめ役ジョブ（#5786）が、挙げたグループをすべて`needs`に持ち、`if: always()`で
//   動いて結果を確かめること（skippedは必須チェックを通ってしまうため）
// - 分割実行（`VITEST_SHARD`を読む検査）のジョブが、1からの連番のmatrixと`strategy.job-total`で
//   分割すること（数が食い違うと、実行されないテストが黙って出るため）
// - 各検査の `run` が参照するスクリプトが実在すること
//
// 使い方: node scripts/ci/check-ci-definition-sync.mjs

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** 必須検査ではない（CIの合否に影響させない）ことが分かっているジョブ */
export const INFORMATIONAL_JOBS = ["workflow-drift-notice", "ui-design-notice", "notify"];

/** `jobs:`直下（インデント2）のジョブ名と、その本文を取り出す */
export function extractJobs(yaml) {
  const jobs = new Map();
  let inJobs = false;
  let current = null;
  for (const line of yaml.replace(/\r/g, "").split("\n")) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    if (/^\S/.test(line)) {
      inJobs = false;
      current = null;
      continue;
    }
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      current = m[1];
      jobs.set(current, "");
      continue;
    }
    if (current) jobs.set(current, `${jobs.get(current)}${line}\n`);
  }
  return jobs;
}

/** 検査コマンドが参照するリポジトリ内のスクリプト（`scripts/...`）を拾う */
export function referencedScripts(run) {
  return [...run.matchAll(/(?:^|\s)((?:scripts|\.github)\/[\w./-]+\.(?:sh|mjs|js))/g)].map((m) => m[1]);
}

/** まとめ役ジョブが、挙げたグループの結果をすべて確かめる形になっているか */
function checkAggregate(name, members, groups, body) {
  if (body == null) return [`ci.yml にまとめ役のジョブ ${name} がありません`];
  const errors = [];
  for (const member of members) {
    if (!groups.includes(member)) errors.push(`まとめ役 ${name} の ${member} が groups にありません`);
  }
  const needs = (/^ {4}needs:\s*\[([^\]]*)\]\s*$/m.exec(body)?.[1] ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  if (needs.slice().sort().join() !== members.slice().sort().join()) {
    errors.push(`まとめ役 ${name} の needs は [${members.join(", ")}] にしてください`);
  }
  if (!/^ {4}if:\s*always\(\)\s*$/m.test(body)) {
    errors.push(`まとめ役 ${name} に if: always() がありません（skippedは必須チェックを通ります）`);
  }
  if (!body.includes("toJSON(needs)")) errors.push(`まとめ役 ${name} が needs の結果を確かめていません`);
  return errors;
}

/** 分割実行のジョブが、全テストを漏れなく割り当てる形になっているか */
function checkShard(group, checks, body) {
  const sharded = checks.some((check) => check.run?.includes("VITEST_SHARD"));
  const matrix = /^ {6}matrix:\s*\n((?: {8}.*\n)+)/m.exec(body)?.[1];
  if (!sharded && matrix == null) return [];
  if (!sharded) return [`ジョブ ${group} は matrix を持ちますが、検査が VITEST_SHARD を読んでいません`];
  const values = /^ {8}shard:\s*\[([^\]]*)\]\s*\n$/.exec(matrix ?? "")?.[1].split(",").map((v) => v.trim());
  const errors = [];
  if (!values || values.some((value, index) => value !== String(index + 1))) {
    errors.push(`ジョブ ${group} の matrix は shard: [1, 2, …] の連番だけにしてください`);
  }
  if (!/VITEST_SHARD:\s*\$\{\{\s*matrix\.shard\s*\}\}\/\$\{\{\s*strategy\.job-total\s*\}\}/.test(body)) {
    errors.push(`ジョブ ${group} は VITEST_SHARD に matrix.shard/strategy.job-total を渡してください`);
  }
  return errors;
}

export function checkSync({ manifest, ciYaml, exists }) {
  const errors = [];
  const groups = Object.keys(manifest.groups ?? {});
  if (groups.length === 0) errors.push("required-checks.json にグループがありません");

  const jobs = extractJobs(ciYaml);
  for (const group of groups) {
    const body = jobs.get(group);
    if (body == null) {
      errors.push(`ci.yml にジョブ ${group} がありません（定義のグループ名とジョブ名を揃えてください）`);
      continue;
    }
    const pattern = new RegExp(`run-required-checks\\.mjs\\s+--group\\s+${group}(\\s|$)`);
    if (!pattern.test(body)) {
      errors.push(`ci.yml のジョブ ${group} が run-required-checks.mjs --group ${group} を呼んでいません`);
    }
    errors.push(...checkShard(group, manifest.groups[group].checks ?? [], body));
  }
  const aggregates = manifest.aggregates ?? {};
  for (const [name, members] of Object.entries(aggregates)) {
    errors.push(...checkAggregate(name, members, groups, jobs.get(name)));
  }
  for (const job of jobs.keys()) {
    if (!groups.includes(job) && !Object.hasOwn(aggregates, job) && !INFORMATIONAL_JOBS.includes(job)) {
      errors.push(
        `ci.yml のジョブ ${job} が必須検査の定義にありません。検査なら ci/required-checks.json へ、通知だけなら INFORMATIONAL_JOBS へ足してください`,
      );
    }
  }

  for (const group of groups) {
    for (const check of manifest.groups[group].checks ?? []) {
      for (const script of referencedScripts(check.run ?? "")) {
        if (!exists(script)) errors.push(`検査 ${check.id} が参照する ${script} がありません`);
      }
    }
  }
  return errors;
}

function main() {
  const read = (p) => (existsSync(path.join(ROOT, p)) ? readFileSync(path.join(ROOT, p), "utf8") : null);
  const errors = checkSync({
    manifest: JSON.parse(read("ci/required-checks.json") ?? "{}"),
    ciYaml: read(".github/workflows/ci.yml") ?? "",
    exists: (p) => existsSync(path.join(ROOT, p)),
  });
  if (errors.length > 0) {
    for (const error of errors) console.error(`NG: ${error}`);
    return 1;
  }
  console.log("OK: ci.yml が必須検査の定義と一致しています");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
