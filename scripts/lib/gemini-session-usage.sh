#!/usr/bin/env bash
# Gemini（Antigravity CLI）のセッションのトークン使用量を集計する（#6918）。
#
# 自分では実行せず、`session-usage.sh`の後に source して使う（分類とフェーズの境界は
# そちらの`_SESSION_USAGE_SHARED_PY`を使う）。出力の形は`codex_session_usage_aggregate`と同じで、
# 違いは各行が`sessionId`（会話ID）を持つこと。**転記のファイル名は全会話で同じ**
# （`brain/<会話ID>/.system_generated/logs/transcript_full.jsonl`）なので、ファイル名からは引けない。
#
# 読むのは応答ごとのモデル名・トークン数・時刻・ツール呼び出しと、起動プロンプトのIssue番号だけで、
# 本文は出力しない。作業場所は`conversation_summaries.db`の`workspace_uris`から引く。
# **Antigravity CLIの記録形式は非公開仕様**なので、読めないものは黙って捨てる。
#
# `input_tokens`は**キャッシュ読み出しを含まない**（Codexと違い、差し引かない）。

# gemini_session_usage_transcripts <antigravity-cliのディレクトリ> [最終更新のしきい値(epoch秒)]
gemini_session_usage_transcripts() {
  local dir="$1/brain" cutoff="${2:-0}"
  [[ -d "$dir" ]] || return 0
  os_compat_find_mtime "$dir" 4 4 |
    awk -F'\t' -v cutoff="$cutoff" '$1 >= cutoff && $2 ~ /\/\.system_generated\/logs\/transcript_full\.jsonl$/' |
    sort -n |
    cut -f2-
}

# 転記のパスの一覧（stdin）を正規化JSONへ畳む。
#
#   gemini_session_usage_aggregate <antigravity-cliのディレクトリ>
gemini_session_usage_aggregate() {
  local script
  script="$_SESSION_USAGE_SHARED_PY"$'\n'"$(cat <<'PY'
import sqlite3
from urllib.parse import unquote

# 1Mトークンあたりの単価（USD）。(入力, キャッシュ読み出し, 出力)。
# Google公式の料金表（2027-01時点、Standard）。`src/lib/ai-model-pricing.ts`にも同じ表がある。
# **料金が変わったら両方直す。** 記録にキャッシュ書き込みの量が無いので、書き込みの割増は数えない。
# Claudeの行はAntigravityから使えるClaudeモデルのぶん。
PRICES = {
    "gemini-4-carbon": (4.0, 0.2, 20.0),
    "gemini-4-neon": (3.0, 0.15, 15.0),
    "gemini-helium": (1.5, 0.075, 7.5),
    "gemini-4-hydrogen": (1.5, 0.075, 7.5),
    "claude-opus-5-5": (4.0, 0.2, 20.0),
    "claude-sonnet-5-5": (2.0, 0.1, 10.0),
}
# モデル名の末尾の推論の深さ。モデルと分けて持つ（画面の「モデル」「エフォート」が別の欄のため）
EFFORT_SUFFIX = re.compile(r"^(?P<model>.+)-(?P<effort>none|low|medium|high|xhigh|max)$")
# ファイルを書き換えるツール（調査 → 実装の境目）。会話の作業メモ（`brain/`の中）は数えない
WRITE_TOOLS = {"write_file", "edit_file"}
ROOT = sys.argv[1] if len(sys.argv) > 1 else ""


def workspaces():
    """会話ID → (作業ディレクトリ, 親の会話ID)"""
    found = {}
    try:
        connection = sqlite3.connect(
            "file:" + os.path.join(ROOT, "conversation_summaries.db") + "?mode=ro", uri=True, timeout=5)
        try:
            rows = connection.execute(
                "select conversation_id, workspace_uris, parent_conversation_id from conversation_summaries"
            ).fetchall()
        finally:
            connection.close()
    except sqlite3.Error:
        return found
    for conversation_id, uris, parent in rows:
        cwd = None
        try:
            for uri in json.loads(uris or "[]"):
                # フックの置き場（`.agy-hooks`）は作業場所ではない
                if uri.startswith("file://") and "/.agy-hooks/" not in uri:
                    cwd = unquote(uri[len("file://"):])
                    break
        except (ValueError, TypeError, AttributeError):
            pass
        found[conversation_id] = (cwd, parent)
    return found


WORKSPACES = workspaces()


def cwd_of(conversation_id):
    """作業ディレクトリ。サブエージェントの会話は、持っていなければ親のものを使う"""
    seen = set()
    while conversation_id and conversation_id not in seen:
        seen.add(conversation_id)
        cwd, conversation_id = WORKSPACES.get(conversation_id, (None, None))
        if cwd:
            return cwd
    return None


sessions = []
totals = {"responses": 0, "input": 0, "cacheCreate5m": 0, "cacheCreate1h": 0, "cacheRead": 0,
          "output": 0, "costUsd": 0.0, "inputCostUsd": 0.0, "outputCostUsd": 0.0}
unknown = set()
seen_responses = set()
duplicate_rows = 0
read_files = 0
unreadable = 0

for raw_path in sys.stdin:
    path = raw_path.strip()
    if not path:
        continue
    parts = path.split("/")
    if len(parts) < 4:
        continue
    session_id = parts[-4]
    try:
        handle = open(path, encoding="utf-8", errors="replace")
    except OSError:
        unreadable += 1
        continue
    read_files += 1
    models = set()
    effort = None
    first_at = last_at = None
    prompt_issue = None
    manual_step = False
    responses = 0
    bucket = {"input": 0, "cacheRead": 0, "output": 0, "inputCostUsd": 0.0, "outputCostUsd": 0.0}
    # (時刻, 金額, 検証か)
    responses_log = []
    plan_submit_ts = first_write_ts = first_commit_ts = None
    with handle:
        for line in handle:
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if not isinstance(record, dict):
                continue
            stamp = record.get("created_at")
            stamp = stamp if isinstance(stamp, str) else ""
            if stamp:
                first_at = stamp if first_at is None or stamp < first_at else first_at
                last_at = stamp if last_at is None or stamp > last_at else last_at
            if record.get("type") == "USER_INPUT" and prompt_issue is None:
                text = record.get("content")
                matched = ISSUE_IN_PROMPT.search(text) if isinstance(text, str) else None
                if matched:
                    prompt_issue = int(matched.group(1))
                    manual_step = bool(MANUAL_STEP_PROMPT.search(text))
            verify = False
            for call in record.get("tool_calls") or []:
                if not isinstance(call, dict):
                    continue
                args = call.get("args") if isinstance(call.get("args"), dict) else {}
                if call.get("name") in WRITE_TOOLS:
                    if "/.gemini/" not in str(args.get("Path", "")):
                        first_write_ts = min(filter(None, (first_write_ts, stamp)), default=None)
                    continue
                command = args.get("CommandLine")
                if call.get("name") != "run_command" or not isinstance(command, str):
                    continue
                if PLAN_SUBMIT.search(command):
                    plan_submit_ts = max(filter(None, (plan_submit_ts, stamp)), default=None)
                verify = verify or bool(BASH_VERIFY.search(command))
                if BASH_COMMIT.search(command):
                    first_commit_ts = min(filter(None, (first_commit_ts, stamp)), default=None)
                elif BASH_WRITE.search(command):
                    first_write_ts = min(filter(None, (first_write_ts, stamp)), default=None)

            if "input_tokens" not in record and "output_tokens" not in record:
                continue
            response_id = record.get("response_id")
            if response_id:
                if response_id in seen_responses:
                    duplicate_rows += 1
                    continue
                seen_responses.add(response_id)
            model = record.get("model") if isinstance(record.get("model"), str) else ""
            matched = EFFORT_SUFFIX.match(model)
            if matched:
                model, effort = matched.group("model"), matched.group("effort")
            if model:
                models.add(model)
            uncached = number(record.get("input_tokens"))
            cached = number(record.get("cache_read_tokens"))
            output = number(record.get("output_tokens"))
            price = PRICES.get(model)
            if price is None and model:
                unknown.add(model)
            in_cost = (uncached * price[0] + cached * price[1]) / 1_000_000 if price else 0.0
            out_cost = output * price[2] / 1_000_000 if price else 0.0
            responses += 1
            bucket["input"] += uncached
            bucket["cacheRead"] += cached
            bucket["output"] += output
            bucket["inputCostUsd"] += in_cost
            bucket["outputCostUsd"] += out_cost
            responses_log.append((stamp, in_cost + out_cost, verify))

    if not responses or not first_at or not last_at:
        continue
    in_cost = bucket["inputCostUsd"]
    out_cost = bucket["outputCostUsd"]
    cost = in_cost + out_cost

    # 境界の順序を「計画 → 調査 → 実装 → 仕上げ」へ寄せる（Claude・Codexと同じ）
    plan_end = plan_submit_ts
    research_end = first_write_ts
    if plan_end is not None and research_end is not None and research_end < plan_end:
        research_end = plan_end
    coding_end = first_commit_ts
    for boundary in (plan_end, research_end):
        if coding_end is not None and boundary is not None and coding_end < boundary:
            coding_end = boundary
    phases = {key: 0.0 for key in ("plan", "research", "coding", "verify", "wrapup")}
    for stamp, response_cost, is_verify in responses_log:
        if plan_end is not None and stamp <= plan_end:
            phase = "plan"
        elif coding_end is not None and stamp >= coding_end:
            phase = "wrapup"
        elif research_end is not None and stamp >= research_end:
            phase = "coding"
        else:
            phase = "research"
        if phase in ("coding", "wrapup") and is_verify:
            phase = "verify"
        phases[phase] += response_cost

    planned = plan_submit_ts is not None
    phased = first_write_ts is not None or first_commit_ts is not None
    cwd = cwd_of(session_id)
    kind, repo, issue = classify(cwd, manual_step)
    if issue is None and kind not in NO_PROMPT_ISSUE_KINDS:
        issue = prompt_issue
    total_input = bucket["input"] + bucket["cacheRead"]
    row = {"responses": responses, "input": bucket["input"], "cacheCreate5m": 0, "cacheCreate1h": 0,
           "cacheRead": bucket["cacheRead"], "output": bucket["output"], "costUsd": round(cost, 4),
           "inputCostUsd": round(in_cost, 4), "outputCostUsd": round(out_cost, 4),
           "contextTokens": total_input, "avgContext": round(total_input / responses),
           "kind": kind, "kindLabel": LABELS[kind], "repository": repo, "issue": issue, "cwd": cwd,
           "repositoryFullName": repository_full_name(cwd), "pr": release_pr(cwd),
           "sessionId": session_id, "transcript": path, "models": sorted(models), "effort": effort,
           "firstAt": first_at, "lastAt": last_at,
           "planCostUsd": round(phases["plan"], 4) if planned else None,
           "implementationCostUsd": round(cost - phases["plan"], 4) if planned else None,
           "researchCostUsd": round(phases["research"], 4) if phased else None,
           "codingCostUsd": round(phases["coding"], 4) if phased else None,
           "verifyCostUsd": round(phases["verify"], 4) if phased else None,
           "wrapupCostUsd": round(phases["wrapup"], 4) if phased else None}
    sessions.append(row)
    for key in ("responses", "input", "cacheRead", "output"):
        totals[key] += row[key]
    totals["costUsd"] += cost
    totals["inputCostUsd"] += in_cost
    totals["outputCostUsd"] += out_cost

sessions.sort(key=lambda row: (-row["costUsd"], row["transcript"]))
for key in ("costUsd", "inputCostUsd", "outputCostUsd"):
    totals[key] = round(totals[key], 4)
totals.update({"sessions": len(sessions), "transcripts": read_files,
               "unreadableTranscripts": unreadable, "duplicateRows": duplicate_rows})
json.dump({"totals": totals, "sessions": sessions, "byDay": [], "byModel": [],
           "unknownModels": sorted(unknown)}, sys.stdout, ensure_ascii=False, separators=(",", ":"))
print()
PY
)"
  _session_usage_run_python "$script" "$1"
}
