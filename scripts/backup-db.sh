#!/usr/bin/env bash
set -euo pipefail

# Encrypted PostgreSQL backup script (pg_dump -> gzip -> AES-256-CBC PBKDF2 + SHA-256 manifest)
# Required env: DATABASE_URL, BACKUP_PASSPHRASE
# Usage: ./scripts/backup-db.sh [output_dir]

if [ -z "${DATABASE_URL:-}" ]; then
  echo "ERROR: DATABASE_URL is required" >&2
  exit 1
fi
if [ -z "${BACKUP_PASSPHRASE:-}" ]; then
  echo "ERROR: BACKUP_PASSPHRASE is required" >&2
  exit 1
fi

OUT_DIR="${1:-./backups}"
mkdir -p "$OUT_DIR"
umask 077

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="${OUT_DIR}/payorch-${STAMP}.sql.gz.enc"
SUM_FILE="${OUT_FILE}.sha256"

PG_DUMP_BIN="${PG_DUMP_BIN:-pg_dump}"

"$PG_DUMP_BIN" --no-owner --no-privileges "$DATABASE_URL" \
  | gzip -c \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -out "$OUT_FILE"

chmod 600 "$OUT_FILE"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$OUT_FILE" > "$SUM_FILE"
else
  shasum -a 256 "$OUT_FILE" > "$SUM_FILE"
fi
chmod 600 "$SUM_FILE"

echo "Encrypted backup created: $OUT_FILE"
echo "Checksum file created: $SUM_FILE"
