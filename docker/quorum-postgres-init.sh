#!/bin/sh
set -eu

require_hex_password() {
    name=$1
    password=$2
    case "$password" in
        *[!0-9a-fA-F]* | '')
            printf '%s must contain only hexadecimal characters.\n' "$name" >&2
            exit 1
            ;;
    esac
    if [ "${#password}" -lt 32 ]; then
        printf '%s must contain at least 32 hexadecimal characters.\n' "$name" >&2
        exit 1
    fi
}

require_hex_password QUORUM_DB_PASSWORD "$QUORUM_DB_PASSWORD"
require_hex_password QUORUM_REPLICATION_PASSWORD "$QUORUM_REPLICATION_PASSWORD"

psql -X -w --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=ON_ERROR_STOP=1 <<'SQL'
\getenv app_password QUORUM_DB_PASSWORD
\getenv replication_password QUORUM_REPLICATION_PASSWORD
BEGIN;
CREATE ROLE quorum_app LOGIN PASSWORD :'app_password';
CREATE ROLE quorum_replication LOGIN REPLICATION PASSWORD :'replication_password';
REVOKE CONNECT ON DATABASE quorum FROM PUBLIC;
GRANT CONNECT ON DATABASE quorum TO quorum_app;
GRANT USAGE, CREATE ON SCHEMA public TO quorum_app;
COMMIT;
SELECT pg_create_physical_replication_slot('quorum_standby', true);
SQL

printf '\nhost replication quorum_replication all scram-sha-256\n' >> "$PGDATA/pg_hba.conf"
