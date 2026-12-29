FROM postgres:17-bookworm
COPY --chmod=0644 docker/init.sql /docker-entrypoint-initdb.d/10-digest.sql
