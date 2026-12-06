#!/bin/sh
# With a bucket configured, restore the database from it on a fresh disk, then run the server under Litestream,
# which streams every change to the bucket. Without one, just run the server.
set -e
export DB_PATH="${DB_PATH:-$DATA_DIR/callnotes.db}"
if [ "$1" = "cli" ]; then shift; exec bun src/cli.ts "$@"; fi
if [ -n "$S3_BUCKET" ] && [ "${LITESTREAM:-on}" != "off" ]; then
  litestream restore -config litestream.yml -if-db-not-exists -if-replica-exists "$DB_PATH"
  exec litestream replicate -config litestream.yml -exec "bun src/index.ts"
fi
exec bun src/index.ts
