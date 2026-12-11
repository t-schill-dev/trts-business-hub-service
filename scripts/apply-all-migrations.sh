#!/usr/bin/env bash
# Applies every migration to ONE EMPTY Supabase project, in the repository's own order. Use it once, to set up a
# new project (for example production). It refuses to run on a project that already has the portal schema.
# (`supabase db push` cannot be used here: two files share the number 0042 and the CLI keys on that number.)
#
#   export SUPABASE_DB_URL='postgresql://postgres.<ref>:<password>@...pooler.supabase.com:5432/postgres'
#       (Supabase dashboard > Connect > Session pooler; keep it out of chat and git)
#   ./scripts/apply-all-migrations.sh <project-ref> --dry-run     lists the files in order, touches nothing
#   ./scripts/apply-all-migrations.sh <project-ref>               applies them
#
# The project ref is the part of the project URL before .supabase.co. The script stops unless SUPABASE_DB_URL
# contains that exact ref, so the wrong project cannot be hit by a stale variable. Each file runs in one
# transaction with ON_ERROR_STOP, so a failing file leaves nothing half applied, and the script stops there.
# The order comes from test/pgDb.ts (MIGRATIONS), the same list the tests use. No secrets are printed.
# Needs psql (macOS: brew install libpq, then brew link --force libpq).
set -euo pipefail
ref="${1:?Give the project ref (the part of the project URL before .supabase.co)}"
mode="${2:-}"
here="$(cd "$(dirname "$0")/.." && pwd)"
files=()
while IFS= read -r f; do files+=("$f"); done < <(grep -o "'[0-9]\{4\}_[A-Za-z0-9_]*\.sql'" "$here/test/pgDb.ts" | tr -d "'")
[ "${#files[@]}" -gt 50 ] || { echo "Could not read the migration list from test/pgDb.ts"; exit 1; }

# The list must be exactly the files on disk (same check the test suite makes).
disk="$(cd "$here/supabase/migrations" && ls *.sql | sort)"
listed="$(printf '%s\n' "${files[@]}" | sort)"
[ "$disk" = "$listed" ] || { echo "test/pgDb.ts and supabase/migrations differ. Fix that first."; exit 1; }

if [ "$mode" = "--dry-run" ]; then
  printf '%s\n' "${files[@]}"
  echo "${#files[@]} files, nothing applied."
  exit 0
fi

: "${SUPABASE_DB_URL:?Set SUPABASE_DB_URL}"
case "$SUPABASE_DB_URL" in *"$ref"*) ;; *) echo "SUPABASE_DB_URL does not contain the project ref $ref. Stopping."; exit 1;; esac
command -v psql >/dev/null || { echo "psql is not installed (macOS: brew install libpq, then brew link --force libpq)."; exit 1; }

has_portal="$(psql "$SUPABASE_DB_URL" -Atqc "select to_regnamespace('portal') is not null")"
[ "$has_portal" = "f" ] || { echo "This project already has the portal schema. This script is for an empty project only. Stopping."; exit 1; }

echo "Applying ${#files[@]} migrations to project $ref ..."
: > "applied-$ref.txt"
for f in "${files[@]}"; do
  psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -1 -q -f "$here/supabase/migrations/$f" >/dev/null
  echo "${f%.sql}" >> "applied-$ref.txt"
  echo "  applied $f"
done
echo "Done. The list of applied files is in applied-$ref.txt. Check it with:"
echo "  node scripts/migration-status.mjs --applied applied-$ref.txt"
