#!/usr/bin/env bash
set -euo pipefail

# Verified encrypted PostgreSQL restore script
# Required env: TARGET_DATABASE_URL, BACKUP_PASSPHRASE
# Usage: ./scripts/restore-db.sh <backup.sql.gz.enc> --confirm-restore

if [ $# -lt 2 ] || [ "$2" != "--confirm-restore" ]; then
  echo "Usage: TARGET_DATABASE_URL=... BACKUP_PASSPHRASE=... $0 <backup.sql.gz.enc> --confirm-restore" >&2
  exit 1
fi

BACKUP_FILE="$1"
SUM_FILE="${BACKUP_FILE}.sha256"

if [ -z "${TARGET_DATABASE_URL:-}" ]; then
  echo "ERROR: TARGET_DATABASE_URL is required" >&2
  exit 1
fi
if [ -z "${BACKUP_PASSPHRASE:-}" ]; then
  echo "ERROR: BACKUP_PASSPHRASE is required" >&2
  exit 1
fi
if [ ! -f "$BACKUP_FILE" ] || [ ! -f "$SUM_FILE" ]; then
  echo "ERROR: Backup file or checksum manifest missing" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c "$SUM_FILE"
else
  shasum -a 256 -c "$SUM_FILE"
fi

PSQL_BIN="${PSQL_BIN:-psql}"

openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$BACKUP_FILE" \
  | gunzip -c \
  | "$PSQL_BIN" --set ON_ERROR_STOP=1 "$TARGET_DATABASE_URL" >/dev/null

echo "Restore completed and verified cleanly into target database."
