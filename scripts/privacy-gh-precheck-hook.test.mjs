import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// リモートセッションの起票前の点検（#6225）。curlを差し替え、送った内容とフックの出力を検証する
let dir;
let bin;
let requestLog;
let responseFile;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'privacy-gh-precheck-hook-test-'));
  bin = join(dir, 'bin');
  mkdirSync(bin);
  requestLog = join(dir, 'request.json');
  responseFile = join(dir, 'response.json');
  // 標準入力（--data-binary @-）を記録し、用意した応答を返す
  writeFileSync(join(bin, 'curl'), `#!/bin/bash\ncat > "${requestLog}"\ncat "${responseFile}"\n`);
  chmodSync(join(bin, 'curl'), 0o755);
  writeFileSync(join(dir, 'dispatch.env'), 'APP_BASE_URL=http://deck.invalid\nDISPATCH_SECRET=s3cret\n');
  writeFileSync(responseFile, JSON.stringify({ checked: true, hit: false, termMatches: [], aiProbability: null }));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(command, { cwd = dir, env = {}, toolName = 'Bash' } = {}) {
  const r = spawnSync('bash', ['scripts/privacy-gh-precheck-hook.sh'], {
    encoding: 'utf8',
    input: JSON.stringify({ tool_name: toolName, tool_input: { command }, cwd }),
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, ISSUE_DECK_DISPATCH_ENV: join(dir, 'dispatch.env'), ...env },
  });
  const sent = existsSync(requestLog) ? JSON.parse(readFileSync(requestLog, 'utf8')) : null;
  return { status: r.status, stdout: r.stdout, sent };
}

describe('privacy-gh-precheck-hook.sh', () => {
  it('対象外のコマンドは問い合わせない', () => {
    for (const command of ['ls -la', 'gh issue view 1', 'gh pr list', 'git push -u origin x']) {
      const r = run(command);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
      expect(r.sent).toBeNull();
    }
  });

  it('Bash以外のツールは見ない', () => {
    const r = run('gh issue create --repo o/r --title t --body b', { toolName: 'Edit' });
    expect(r.sent).toBeNull();
  });

  it('--repoのリポジトリとコマンド文字列（ヒアドキュメントの本文込み）を送り、非該当なら何も出さない', () => {
    const command = "gh issue create --repo o/r --title 't' --body-file - <<'EOF'\n## 目的\n本文\nEOF";
    const r = run(command);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.sent).toEqual({ repositoryFullName: 'o/r', text: command });
  });

  it('--repoが無ければ作業ディレクトリのoriginから引く', () => {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    spawnSync('git', ['init', '-q'], { cwd: repo });
    spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:acme-dev/sample.git'], { cwd: repo });
    const r = run('gh pr comment 3 --body x', { cwd: repo });
    expect(r.sent?.repositoryFullName).toBe('acme-dev/sample');
  });

  it('--body-fileのファイルの中身も送る', () => {
    writeFileSync(join(dir, 'body.md'), 'ファイルの本文');
    const r = run('gh issue comment 5 -R o/r --body-file body.md');
    expect(r.sent?.text).toContain('ファイルの本文');
  });

  it('該当すれば承認を求め、理由には分類・件数・確率だけを出す', () => {
    writeFileSync(
      responseFile,
      JSON.stringify({
        checked: true,
        hit: true,
        termMatches: [{ category: 'employer', categoryLabel: '勤務先', count: 2 }],
        aiProbability: 0.85,
      }),
    );
    const r = run('gh issue create --repo o/r --title t --body b');
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('o/r は公開リポジトリです');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('登録した語（勤務先）2件');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('AIの判定 85%');
  });

  it('問い合わせに失敗したら通す', () => {
    writeFileSync(join(bin, 'curl'), '#!/bin/bash\ncat >/dev/null\nexit 22\n');
    const r = run('gh issue create --repo o/r --title t --body b');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('ISSUE_DECK_PRIVACY_HOOK=offなら点検しない', () => {
    const r = run('gh issue create --repo o/r --title t --body b', { env: { ISSUE_DECK_PRIVACY_HOOK: 'off' } });
    expect(r.sent).toBeNull();
  });
});
