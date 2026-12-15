# Ayame en Docker: Node 22 + ffmpeg + yt-dlp.
#
#   docker build -t ayame .
#   docker run -d --name ayame --env-file .env \
#     -v ayame-data:/app/data -v ayame-logs:/app/logs ayame
#
# La API local del launcher escucha en 127.0.0.1 DENTRO del contenedor, así que
# el launcher no puede llegar a ella desde fuera (a propósito: no se expone).

FROM node:22-slim

# ffmpeg del sistema; yt-dlp como zipapp (necesita python3) para que
# `yt-dlp -U` pueda actualizarlo solo; deno es el motor de JavaScript que
# yt-dlp usa para YouTube.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 ca-certificates curl fonts-dejavu-core \
 && curl -fsSL -o /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
 && chmod 755 /usr/local/bin/yt-dlp \
 && chown node:node /usr/local/bin/yt-dlp \
 && apt-get purge -y curl && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

WORKDIR /app
ENV NODE_ENV=production \
    YTDLP_PATH=/usr/local/bin/yt-dlp \
    DATA_DIR=/app/data \
    LOG_DIR=/app/logs

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node src ./src
RUN mkdir -p /app/data /app/logs && chown -R node:node /app

USER node
VOLUME ["/app/data", "/app/logs"]

CMD ["node", "src/index.js"]
