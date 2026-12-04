FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv \
    && rm -rf /var/lib/apt/lists/*
COPY --chown=node:node *.mjs ./
COPY --chown=node:node strategies ./strategies
COPY --chown=node:node public ./public
RUN python3 -m venv /app/strategies/metacap/.venv \
    && /app/strategies/metacap/.venv/bin/python3 -m pip install --no-cache-dir -r strategies/metacap/requirements.txt \
    && mkdir /data && chown node:node /data
ENV HOST=0.0.0.0 PORT=8787 ARENA_DATA=/data
USER node
EXPOSE 8787
CMD ["node","server.mjs"]

