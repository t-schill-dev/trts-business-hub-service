#!/usr/bin/env bash
# Manual export of one Supabase project (Free plan has no automatic backups you can rely on).
# Read-only on the database. Writes an encrypted file in the current folder. No secrets are printed.
#
#   SUPABASE_DB_URL='postgresql://...'  (Supabase dashboard > Connect > Session pooler; keep it out of chat and git)
#   BACKUP_PASSPHRASE='...'             (from your password manager)
#   ./scripts/manual-export.sh uat      (the label goes in the file name: uat or prod)
set -euo pipefail
label="${1:?Give a label: uat or prod}"
: "${SUPABASE_DB_URL:?Set SUPABASE_DB_URL}"
: "${BACKUP_PASSPHRASE:?Set BACKUP_PASSPHRASE}"
out="export-${label}-$(date -u +%Y-%m-%d).sql.gpg"
# Same schemas as the nightly backup workflow: the portal data and the sign-in users.
pg_dump "$SUPABASE_DB_URL" --schema=portal --schema=auth --no-owner --no-privileges \
  | gpg --batch --yes --pinentry-mode loopback --passphrase "$BACKUP_PASSPHRASE" --symmetric --cipher-algo AES256 -o "$out"
test -s "$out"
echo "Wrote $out ($(wc -c < "$out" | tr -d ' ') bytes). Store it off this computer, then delete the local copy."
