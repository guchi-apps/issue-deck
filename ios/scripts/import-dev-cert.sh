#!/usr/bin/env bash
# 固定の開発用証明書（.p12・秘密鍵つき）を一時キーチェーンへ取り込む（#6192）。
# ios-testflight.yml の署名の前に呼ぶ。Xcodeが取り込んだ証明書を使うので、配布のたびの
# 「Created via API」証明書の作成・失効が要らなくなる。
#
# 必要な環境変数: IOS_DEV_CERT_P12（.p12をbase64した1行）・IOS_DEV_CERT_PASSWORD・RUNNER_TEMP
# 未登録のときは何もせず終了コード0（従来のクラウド署名にフォールバックする）。
# 出力（GITHUB_OUTPUT）: imported=true|false
# 期限が EXPIRY_WARN_DAYS（既定30）日以内、または期限を読み取れないときは ::warning:: を出し、expiring=true を出力する。
set -euo pipefail

out() { if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1" >> "$GITHUB_OUTPUT"; fi; }

if [ -z "${IOS_DEV_CERT_P12:-}" ] || [ -z "${IOS_DEV_CERT_PASSWORD:-}" ]; then
  echo "::warning::IOS_DEV_CERT_P12 / IOS_DEV_CERT_PASSWORD が未登録です。従来どおり配布のたびに証明書を作成します（失効メールが届きます）"
  out "imported=false"
  exit 0
fi

DIR="$RUNNER_TEMP/devcert"; mkdir -p "$DIR"
P12="$DIR/dev.p12"
printf '%s' "$IOS_DEV_CERT_P12" | base64 --decode > "$P12"

# 有効期限の確認（取り込む前に。期限切れでも配布は止めない）
if END=$(openssl pkcs12 -in "$P12" -passin env:IOS_DEV_CERT_PASSWORD -nokeys -clcerts -legacy 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null \
  || openssl pkcs12 -in "$P12" -passin env:IOS_DEV_CERT_PASSWORD -nokeys -clcerts 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null); then
  END="${END#notAfter=}"
  if openssl pkcs12 -in "$P12" -passin env:IOS_DEV_CERT_PASSWORD -nokeys -clcerts -legacy 2>/dev/null | openssl x509 -noout -checkend $(( ${EXPIRY_WARN_DAYS:-30} * 86400 )) >/dev/null 2>&1 \
    || openssl pkcs12 -in "$P12" -passin env:IOS_DEV_CERT_PASSWORD -nokeys -clcerts 2>/dev/null | openssl x509 -noout -checkend $(( ${EXPIRY_WARN_DAYS:-30} * 86400 )) >/dev/null 2>&1; then
    echo "開発用証明書の有効期限: ${END}"
    out "expiring=false"
  else
    echo "::warning::開発用証明書の有効期限が ${EXPIRY_WARN_DAYS:-30} 日以内です（${END}）。更新してください（ios/README.md「開発用証明書の年次更新」）"
    out "expiring=true"
  fi
  out "expires=${END}"
else
  # 読めないまま黙ると期限切れに気づけないので、期限が近い場合と同じく通知（Issue起票）へ回す
  echo "::warning::開発用証明書の有効期限を読み取れませんでした。.p12とパスワードを確認してください（ios/README.md「開発用証明書の年次更新」）"
  out "expiring=true"
  out "expires=不明（読み取れませんでした）"
fi

KC="$RUNNER_TEMP/ios-signing.keychain-db"
KC_PASS="$(uuidgen)"
# 取り込みに失敗（パスワード誤り・.p12破損など）しても配布は止めず、従来のクラウド署名へフォールバックする
import_cert() {
  security create-keychain -p "$KC_PASS" "$KC"
  security set-keychain-settings -lut 21600 "$KC"
  security unlock-keychain -p "$KC_PASS" "$KC"
  security import "$P12" -k "$KC" -P "$IOS_DEV_CERT_PASSWORD" -A -t cert -f pkcs12
  # codesign がパスワード入力なしで鍵を使えるようにする
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PASS" "$KC" >/dev/null
  # 既存の検索リストの先頭へ足す
  local existing
  existing=$(security list-keychains -d user | sed 's/"//g' | tr -d '\n')
  # shellcheck disable=SC2086
  security list-keychains -d user -s "$KC" $existing
  security find-identity -v -p codesigning "$KC" | sed 's/^/  /'
}
if import_cert; then
  out "imported=true"
else
  echo "::warning::開発用証明書の取り込みに失敗しました（パスワードや.p12を確認してください）。従来どおり配布のたびに証明書を作成します"
  security delete-keychain "$KC" 2>/dev/null || true
  out "imported=false"
fi
rm -f "$P12"
