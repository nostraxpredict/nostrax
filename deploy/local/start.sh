#!/bin/sh
# Starts the database inside the container, then the server. All data is in /state.
set -e
PG=$(ls -d /usr/lib/postgresql/*/bin | head -1)
mkdir -p /state/db /state/nostrax
chown postgres:postgres /state/db && chmod 700 /state/db
chown -R node:node /state/nostrax
as() { u=$1; shift; setpriv --reuid="$u" --regid="$u" --init-groups "$@"; }
[ -s /state/db/PG_VERSION ] || as postgres "$PG/initdb" -D /state/db -A trust -U nostrax -E UTF8 --locale=C.UTF-8 > /dev/null
rm -f /state/db/postmaster.pid # left behind when the container was stopped; nothing else uses this folder
as postgres "$PG/pg_ctl" -D /state/db -w -t 120 -l /state/db/server.log -o "-c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp" start > /dev/null
as postgres "$PG/psql" -h 127.0.0.1 -U nostrax -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='nostrax'" | grep -q 1 || as postgres "$PG/createdb" -h 127.0.0.1 -U nostrax nostrax
export DATABASE_URL=postgres://nostrax@127.0.0.1:5432/nostrax HOME=/home/node
exec setpriv --reuid=node --regid=node --init-groups node --import tsx scripts/local-start.ts
