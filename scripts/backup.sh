#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")/.."
destination=${1:?Pass an absolute backup directory outside the data volumes}
case "$destination" in /*) ;; *) echo 'An absolute path is required' >&2; exit 2;; esac
mkdir -p "$destination"
destination=$(cd "$destination" && pwd -P)
evidence=${EVIDENCE_DIR:-./data/evidence}
jobs=${JOBS_DIR:-./data/jobs}
retention=${BACKUP_RETENTION_DAYS:-30}
case "$retention" in ''|0*|*[!0-9]*) echo 'Choose a positive retention period in days' >&2; exit 2;; esac
test "$retention" -le 36500
for src in "$evidence" "$jobs"; do
  if test -d "$src"; then
    case "$destination/" in "$(cd "$src" && pwd -P)/"*) echo 'Choose a separate backup volume' >&2; exit 2;; esac
    case "$(cd "$src" && pwd -P)/" in "$destination/"*) echo 'Keep live data outside the backup root' >&2; exit 2;; esac
  fi
done
batch="$(date -u +%Y%m%dT%H%M%SZ)-$$"
target="$destination/$batch"
test ! -e "$target"
mkdir "$target.partial"
printf '{"format":2,"batch":"%s","generated_at":"%s","retention_days":%s,"state":"generated"}\n' \
  "$batch" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$retention" >"$target.partial/manifest.json"
if test -n "${BACKUP_SOURCES_FILE:-}"; then
  test -f "$BACKUP_SOURCES_FILE"
  cat "$BACKUP_SOURCES_FILE" >"$target.partial/external.json"
fi
dump="$target.partial/linker.dump"
# Capture PostgreSQL first. The evidence store is append-only.
case "${BACKUP_MODE:-compose}" in
  compose)
    docker compose exec -T postgres pg_dump --format=custom --no-owner -U linker linker >"$dump"
    docker compose exec -T postgres pg_restore --list <"$dump" >/dev/null ;;
  native)
    pg_dump --format=custom --no-owner >"$dump"
    pg_restore --list "$dump" >/dev/null ;;
  *) echo 'Choose compose or native' >&2; exit 2;;
esac
test -s "$dump"
mkdir "$target.partial/evidence"
if test -d "$evidence"; then
  rsync -rpt --exclude='.*' "$evidence/" "$target.partial/evidence/"
fi
if test -d "$jobs"; then
  rsync -rpt --include='*/' --include='identity.json' --include='exit.json' --include='stop' --exclude='*' "$jobs/" "$target.partial/jobs/"
fi
(
  cd "$target.partial"
  if command -v sha256sum >/dev/null; then
    find . -type f ! -path ./SHA256SUMS -exec sha256sum {} + >SHA256SUMS
    sha256sum -c SHA256SUMS >/dev/null
  else
    find . -type f ! -path ./SHA256SUMS -exec shasum -a 256 {} + >SHA256SUMS
    shasum -a 256 -c SHA256SUMS >/dev/null
  fi
)
mv "$target.partial" "$target"
printf '%s\n' "$target"
