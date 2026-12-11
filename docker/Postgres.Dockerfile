FROM postgres:17-bookworm

COPY docker/quorum-postgres-init.sh /docker-entrypoint-initdb.d/010-quorum.sh
COPY docker/quorum-postgres-replica.sh /usr/local/bin/quorum-postgres-replica.sh
RUN sed -i 's/\r$//' /docker-entrypoint-initdb.d/010-quorum.sh /usr/local/bin/quorum-postgres-replica.sh \
    && chmod 755 /docker-entrypoint-initdb.d/010-quorum.sh /usr/local/bin/quorum-postgres-replica.sh
