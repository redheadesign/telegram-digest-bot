FROM python:3.12-slim-bookworm AS cli
COPY docker/fetch_cli.py /tmp/fetch_cli.py
RUN python -I /tmp/fetch_cli.py

FROM python:3.12-slim-bookworm
WORKDIR /app/worker
COPY docker/requirements.txt ./
RUN python -I -m pip install --no-cache-dir --disable-pip-version-check --only-binary=:all: --no-deps --require-hashes -r requirements.txt \
    && groupadd -g 10001 bot && useradd --create-home -u 10001 -g bot bot \
    && install -d -o bot -g bot -m 0700 /home/bot/.codex
COPY --from=cli /opt/codex/ /opt/codex/
COPY worker/*.py ./
RUN chmod -R a+rX /app/worker
ENV HOME=/home/bot CODEX_HOME=/home/bot/.codex CODEX_SQLITE_HOME=/tmp/codex-db \
    XDG_CACHE_HOME=/tmp/cache XDG_STATE_HOME=/tmp/state XDG_CONFIG_HOME=/tmp/config TMPDIR=/tmp \
    PATH=/opt/codex/bin:/usr/local/bin:/usr/bin:/bin
USER bot
RUN python -B -c "import main, PIL.Image" && codex --version | grep -Fx 'codex-cli 0.179.0'
CMD ["python", "-B", "-u", "/app/worker/main.py"]
