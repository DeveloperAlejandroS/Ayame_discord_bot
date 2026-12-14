# 🌸 Ayame — bot de música para Discord

Bot de música con comandos `!`, controles con botones y avisos de juegos gratis y ofertas.
Se puede usar solo o con [Ayame Launcher](https://github.com/DeveloperAlejandroS/Ayame-discord-bot-launcher).

## Requisitos

- **Node.js 22.12 o superior** (lo exige `@discordjs/voice` 0.19)
- **ffmpeg** en el PATH (`sudo apt install ffmpeg`; en Windows, `winget install yt-dlp.FFmpeg`)
- **yt-dlp** actualizado. Cualquiera de estas opciones:
  - del sistema: `pipx install yt-dlp` (o `pip install -U yt-dlp`; en Windows, `winget install yt-dlp.yt-dlp`), o
  - en la carpeta del bot: `npm run download-ytdlp`, o
  - una ruta propia con `YTDLP_PATH` en `.env`

  YouTube cambia a menudo, así que el bot ejecuta `yt-dlp -U` al arrancar y cada 24 h (se
  desactiva con `YTDLP_AUTO_UPDATE=false`). Si instalaste yt-dlp con pip/pipx, ese comando no
  funciona y el log te lo avisa: actualízalo con `pipx upgrade yt-dlp`.

## Instalación

```bash
npm install
cp .env.example .env   # y pon tu DISCORD_TOKEN
npm start
```

En el Developer Portal activa el intent privilegiado **Message Content**.

Todas las opciones (prefijo, logs, yt-dlp, API) están comentadas en `.env.example`.

## Tests

```bash
npm test
```

GitHub Actions los ejecuta en cada push y PR, en Linux y Windows.

## Comandos

| Comando | Qué hace |
|---|---|
| `!play <canción / URL / playlist>` | Reproduce o añade a la cola |
| `!play <playlist> shuffle` | Carga una playlist mezclada |
| `!skip` | Salta la canción actual |
| `!stop` | Para, vacía la cola y sale del canal |
| `!pause` / `!resume` | Pausa / reanuda |
| `!queue` | Muestra la cola |
| `!shuffle` | Mezcla la cola |
| `!loop` | Repite la canción actual |
| `!np` | Canción actual con botones |
| `!freegames` | Juegos gratis (Epic, Steam y más) |
| `!deals` | Las 10 mejores ofertas (CheapShark) |
| `!help` | Ayuda |

Para controlar la música hay que estar en el mismo canal de voz que el bot.
Si nadie añade canciones en 3 minutos, el bot sale del canal.

## Estructura

```
src/
├── index.js       ← arranque, router de comandos y peticiones del launcher
├── config.js      ← configuración central (lee .env, con valores por defecto)
├── logger.js      ← logs con niveles y copia diaria en logs/
├── store.js       ← ajustes por servidor en data/guilds.json
├── api.js         ← API local para el launcher (127.0.0.1 + token)
├── bus.js         ← eventos internos (pista, cola, pausa...) que la API reenvía
├── ytdlpUpdater.js← actualización automática de yt-dlp
├── commands.js    ← comandos de música y botones
├── MusicQueue.js  ← cola y reproductor por servidor (yt-dlp → ffmpeg → Discord)
├── resolver.js    ← búsqueda y playlists con yt-dlp
├── ytdlp.js       ← localiza el ejecutable de yt-dlp
├── games.js       ← !freegames y !deals
├── ui.js          ← embeds y botones
└── personality.js ← textos y estados de Ayame
```

## Integración con el launcher

### API local (nueva)

Al conectarse, el bot abre una API en `http://127.0.0.1:47823` (solo accesible desde el mismo PC)
y escribe el puerto y un token nuevo en `.ayame-api.json`, en la carpeta del bot. Todas las rutas
piden la cabecera `Authorization: Bearer <token>`.

| Ruta | Qué hace |
|---|---|
| `GET /health` | Versión, sesión, servidores, versión de yt-dlp |
| `GET /status` | Colas por servidor (canción actual, pausa, loop, siguientes 50) |
| `POST /play` | `{ "query": "...", "guildId"?: "..." }` reproduce o añade a la cola |
| `POST /control` | `{ "action": "skip" \| "stop" \| "pause" \| "resume", "guildId"?: "..." }` |
| `GET /events` | Eventos en vivo (Server-Sent Events): `hello`, `track`, `queue`, `idle`, `skip`, `state`, `log`. Acepta `?token=` |

Ejemplo en PowerShell:

```powershell
$api = Get-Content .ayame-api.json | ConvertFrom-Json
Invoke-RestMethod "http://127.0.0.1:$($api.port)/status" -Headers @{ Authorization = "Bearer $($api.token)" }
```

### Método anterior (se mantiene)

El launcher escribe la búsqueda en `.play-trigger` dentro de la carpeta del bot y lee los
logs del proceso. El bot imprime líneas `[AYAME:TRACK]`, `[AYAME:QUEUE]`, `[AYAME:IDLE]` y
`[AYAME:SKIP]` (JSON) para que el launcher muestre la canción actual, la cola y las estadísticas.
Al pulsar Stop, el bot sale de los canales de voz antes de cerrar: en Linux el launcher envía
`SIGTERM` y en Windows escribe `shutdown` en la entrada estándar (solo con `AYAME_LAUNCHER=1`).
