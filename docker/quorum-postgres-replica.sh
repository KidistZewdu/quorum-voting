#!/bin/sh
set -eu
umask 077

volume_root=/var/lib/postgresql/data
passfile="$volume_root/.quorum-replication.pgpass"
install -d -m 0700 -o postgres -g postgres "$volume_root"
printf 'db-primary:5432:replication:quorum_replication:%s\n' "$QUORUM_REPLICATION_PASSWORD" \
    | gosu postgres sh -c 'cat > "$1"' sh "$passfile"

if [ ! -s "$PGDATA/PG_VERSION" ]; then
    if [ -e "$PGDATA" ]; then
        printf 'The replica data directory exists without PG_VERSION. Check its volume before restarting.\n' >&2
        exit 1
    fi
    staging=$(gosu postgres mktemp -d "$volume_root/.bootstrap.XXXXXXXX")
    cleanup() {
        case "$staging" in
            "$volume_root"/.bootstrap.*) rm -rf -- "$staging" ;;
        esac
    }
    trap cleanup EXIT
    trap 'exit 1' HUP INT TERM

    gosu postgres pg_basebackup --no-password --checkpoint=fast --wal-method=stream \
        --dbname="host=db-primary port=5432 user=quorum_replication passfile=$passfile application_name=quorum_replica" \
        --pgdata="$staging" --slot=quorum_standby --write-recovery-conf
    mv "$staging" "$PGDATA"
    trap - EXIT HUP INT TERM
fi

if [ ! -f "$PGDATA/standby.signal" ]; then
    printf 'standby.signal is missing. Refusing to start the replica as a writable server.\n' >&2
    exit 1
fi

exec docker-entrypoint.sh postgres -c hot_standby=on
