# syntax=docker/dockerfile:1
# Imagen de Ayame: Node 22 + ffmpeg + yt-dlp actual, sin root.
FROM node:22-slim

# ffmpeg para el audio y python3 para yt-dlp (se usa la versión zipapp, que
# vale para cualquier arquitectura y se puede actualizar sola con -U).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

# yt-dlp en la carpeta del bot (el bot lo busca ahí primero) y del usuario
# node, para que la actualización automática (yt-dlp -U) pueda reemplazarlo.
ADD --chown=node:node --chmod=755 https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp /app/yt-dlp

# YouTube necesita un motor de JavaScript para algunos formatos: se usa el
# Node de la imagen en lugar de Deno.
RUN printf '%s\n' '--js-runtimes node' > /etc/yt-dlp.conf \
 && mkdir -p /app/data /app/logs \
 && chown node:node /app /app/data /app/logs

# La API del launcher solo escucha en 127.0.0.1 dentro del contenedor: no sirve
# desde fuera, así que viene apagada (se puede encender con -e API_ENABLED=true).
ENV NODE_ENV=production \
    API_ENABLED=false

USER node

CMD ["npm", "start"]
