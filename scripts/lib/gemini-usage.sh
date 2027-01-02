#!/usr/bin/env bash
# Antigravity CLI（`agy usage --json`）から、Gemini Modelsの利用枠だけを抽出する（#6874）。
# 未導入・未ログイン・取得失敗・形式不正のときは何も出力せず成功する。

_gemini_usage_run_python() {
  local script="$1"
  shift
  python3 -c "$script" "$@"
}

# gemini_usage_latest [agy_bin]
# 読める利用枠が無ければ何も出力せず成功する。
gemini_usage_latest() {
  local agy_bin="${1:-${GEMINI_USAGE_AGY_BIN:-}}"
  if [[ -z "$agy_bin" ]]; then
    if declare -F agent_cli_agy_command >/dev/null 2>&1; then
      agy_bin="$(agent_cli_agy_command)"
    else
      agy_bin="agy"
    fi
  fi
  command -v "$agy_bin" >/dev/null 2>&1 || return 0
  command -v python3 >/dev/null 2>&1 || return 0

  local raw
  if command -v timeout >/dev/null 2>&1; then
    raw="$(timeout 15 "$agy_bin" usage --json </dev/null 2>/dev/null)" || return 0
  else
    raw="$("$agy_bin" usage --json </dev/null 2>/dev/null)" || return 0
  fi
  [[ -n "$raw" ]] || return 0

  local script
  script="$(
    cat <<'PY'
import json
import sys
from datetime import datetime, timezone

raw = sys.stdin.read()
try:
    data = json.loads(raw)
except ValueError:
    sys.exit(0)

if not isinstance(data, dict) or data.get("status") != "SUCCESS":
    sys.exit(0)

groups = (
    data.get("command", {}).get("data", {}).get("groups")
    if isinstance(data.get("command"), dict) and isinstance(data["command"].get("data"), dict)
    else None
)
if not isinstance(groups, list):
    sys.exit(0)

def parse_reset_time(value):
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")

def to_window(bucket, default_minutes):
    if not isinstance(bucket, dict):
        return None
    remaining = bucket.get("remaining_fraction")
    if not isinstance(remaining, (int, float)) or isinstance(remaining, bool):
        return None
    if not 0.0 <= remaining <= 1.0:
        return None
    used_percent = round((1.0 - float(remaining)) * 100.0, 4)
    return {
        "usedPercent": used_percent,
        "windowMinutes": default_minutes,
        "resetsAt": parse_reset_time(bucket.get("reset_time")),
    }

primary = None
secondary = None
for group in groups:
    if not isinstance(group, dict):
        continue
    buckets = group.get("buckets")
    if not isinstance(buckets, list):
        continue
    for bucket in buckets:
        if not isinstance(bucket, dict):
            continue
        bucket_id = bucket.get("id")
        if bucket_id == "gemini-5h":
            primary = to_window(bucket, 300)
        elif bucket_id == "gemini-weekly":
            secondary = to_window(bucket, 10080)

if primary is None or secondary is None:
    sys.exit(0)

observed_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
print(
    json.dumps(
        {
            "observedAt": observed_at,
            "primary": primary,
            "secondary": secondary,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )
)
PY
  )"
  printf '%s' "$raw" | _gemini_usage_run_python "$script"
}
