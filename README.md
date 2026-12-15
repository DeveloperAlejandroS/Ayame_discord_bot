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

### Spotify y SoundCloud

- **SoundCloud**: los enlaces de canciones (`soundcloud.com/artista/cancion`) y de sets
  (`soundcloud.com/artista/sets/...`, hasta 100 canciones) van directos a yt-dlp.
- **Spotify**: Spotify no deja reproducir su audio, así que cada canción se busca en YouTube como
  «artista - título». Las canciones (`open.spotify.com/track/...` o `spotify:track:...`) funcionan
  sin configurar nada. Para **álbumes y playlists** (hasta 100 canciones) hacen falta
  `SPOTIFY_CLIENT_ID` y `SPOTIFY_CLIENT_SECRET` en `.env`: crea una app gratis en
  <https://developer.spotify.com/dashboard> y copia sus claves. La primera canción suena enseguida
  y el resto se va buscando y añadiendo a la cola en segundo plano. Las playlists creadas por el
  propio Spotify (Descubrimiento semanal, Top 50...) no se pueden leer con la API.

## Docker

```bash
docker build -t ayame .
docker run -d --name ayame --restart unless-stopped --env-file .env \
  -v ayame-data:/app/data -v ayame-logs:/app/logs ayame
```

La imagen (Node 22 slim) trae ffmpeg y yt-dlp, que se sigue actualizando solo. `DATA_DIR`
(`/app/data`) y `LOG_DIR` (`/app/logs`) son volúmenes para no perder ajustes, colas,
historial ni logs. `.env` no entra en la imagen: se pasa con `--env-file`.

La API local sigue escuchando solo en `127.0.0.1`, pero **dentro del contenedor**: desde fuera
no se puede llegar a ella, así que dentro de Docker el launcher no puede controlar el bot (solo
sirve para usar Ayame desde Discord).

## Tests

```bash
npm test
```

GitHub Actions los ejecuta en cada push y PR, en Linux y Windows.

## Comandos

El prefijo por defecto es `!` y cada servidor puede cambiarlo con `!prefix`. Todos los comandos
existen también con barra (`/play`, `/skip`, `/volume`...). `/play` sugiere canciones mientras
escribes, y `/remove` y `/move` sugieren las canciones de la cola. Los comandos con barra se
registran en cada servidor al arrancar el bot (se desactivan con `SLASH_COMMANDS=false`).
`!help` tiene botones para ir por categorías.

| Comando | Qué hace |
|---|---|
| `!play <canción / URL / playlist>` (`!p`) | Reproduce o añade a la cola. Acepta YouTube, SoundCloud y Spotify (ver abajo) |
| `!play <playlist> shuffle` | Carga una playlist mezclada |
| `!skip` (`!s`) | Salta la canción. Con 3 o más oyentes pide votos (la mitad) |
| `!forceskip` (`!fs`) | Salta sin votación (DJ) |
| `!stop` | Para, vacía la cola y sale del canal |
| `!pause` / `!resume` | Pausa / reanuda |
| `!volume [0-200]` (`!vol`) | Muestra o cambia el volumen (se guarda por servidor) |
| `!seek <1:30 \| 90 \| +15 \| -10>` | Salta a un punto de la canción |
| `!replay` | Vuelve a empezar la canción |
| `!queue` (`!q`) | Muestra la cola |
| `!remove <n>` (`!rm`) | Quita la canción n de la cola |
| `!move <de> <a>` (`!mv`) | Cambia una canción de posición |
| `!clear` | Vacía la cola (la actual sigue sonando) |
| `!shuffle` | Mezcla la cola |
| `!loop [song \| queue \| off]` | Repite la canción o la cola entera (el botón 🔁 va cambiando entre los tres) |
| `!back` (`!prev`) | Vuelve a la canción anterior (también el botón ⏮️) |
| `!search <canción>` | Enseña 5 resultados en un menú para elegir (evita covers y directos) |
| `!sleep <30m \| 1h \| 1h30m \| off>` | Para la música pasado ese tiempo |
| `!grab` (`!save`) | Te manda por privado la canción que suena (también el botón 💾) |
| `!247 [on \| off]` | Se queda en el canal de voz aunque no suene nada (DJ) |
| `!sponsorblock [on \| off]` | Salta intros, diálogos y partes sin música de los videoclips ([SponsorBlock](https://sponsor.ajay.app)). Activado por defecto |
| `!np` | Canción actual con botones |
| `!filter [nombre \| off]` | Filtros de audio: `bassboost`, `nightcore`, `vaporwave`, `8d`, `karaoke`, `treble`, `soft` |
| `!autoplay [on \| off]` | Al acabar la cola, sigue con canciones parecidas (Mix de YouTube). Se guarda por servidor |
| `!lyrics [canción]` | Letra de la canción actual o de otra ([LRCLIB](https://lrclib.net)) |
| `!restore` | Recupera la cola de antes de un reinicio (hasta 24 h) |
| `!playlist list \| show \| save \| add \| load \| remove \| delete` (`!pl`) | Playlists personales: son tuyas y sirven en cualquier servidor (máx. 25, de 500 canciones) |
| `!freegames` | Juegos gratis (Epic, Steam y más) |
| `!deals` | Las 10 mejores ofertas (CheapShark) |
| `!help` | Ayuda |

**Para el grupo:**

| Comando | Qué hace |
|---|---|
| `!trivia [rondas] [tema]` (`!adivina`) | Adivina la canción: suena un trozo y el primero que escribe el título gana 2 puntos (el artista, 1). Sin tema usa las canciones más escuchadas del servidor. `!trivia stop` para acabar |
| `!wrapped [month \| all]` | Resumen musical del servidor: canciones top, quién pone más música, horas escuchadas y hora favorita (por defecto, este año) |
| `!meetup <hora> <juego>` (`!quedada`) | Quedada para jugar: `!meetup 21:00 Valorant`, `!meetup 2h LoL`, `!meetup mañana 20:30 Minecraft`. Cada uno pulsa ✅ voy, ⏰ tarde o ❌ no voy; Ayame avisa 10 min antes y a la hora |
| `!remind <cuándo> <texto>` (`!recuerdame`) | Recordatorio: `!remind 2h sacar la ropa`, `!remind 21:30 llamar a mamá`. `!remind list`, `!remind delete <n>` |
| `!birthday set 25/12` (`!cumple`) | Guarda tu cumpleaños; Ayame felicita a las 9:00 en el canal de cumpleaños (`!birthday channel #canal`) o en el de avisos |
| `!poll Pregunta \| opción 1 \| opción 2` (`!encuesta`) | Encuesta de Discord (2 a 10 opciones; añade `2h` al final para cerrarla antes de 24 h) |
| `!tts <texto>` (`!say`) | Ayame lee el texto en el canal de voz (pausa la música mientras habla). `!tts channel #canal` lee todo lo que se escribe allí si estás en voz con ella |

Las horas son las del PC donde corre el bot; Discord las enseña a cada uno en su zona horaria.
Quedadas, recordatorios y cumpleaños se guardan en `data/social.json`, y las estadísticas del
Wrapped en `data/stats.json` (cuentan desde la versión 2.8.0).

**Cuando YouTube cambia algo:** yt-dlp va en el canal *nightly* (`YTDLP_CHANNEL`), que recibe los
arreglos en horas. Si una canción falla por un bloqueo de YouTube, el bot actualiza yt-dlp en ese
momento (como mucho cada 30 min) y la reintenta; antes guarda el yt-dlp anterior (`yt-dlp.prev.exe`)
y, si la versión nueva no puede con un vídeo de prueba y la vieja sí, vuelve a la vieja. Si aun así no
suena, busca la misma canción en SoundCloud (`SOUNDCLOUD_FALLBACK`). El launcher lo enseña en Salud.

**Ajustes del servidor** (requieren el permiso *Gestionar servidor*):

| Comando | Qué hace |
|---|---|
| `!prefix [nuevo]` | Muestra o cambia el prefijo (1 a 5 caracteres) |
| `!dj [@rol \| off]` | Rol DJ. Con rol, stop, volumen, seek, mover, borrar, loop, shuffle y pausa quedan para DJs y admins. Quien pidió una canción puede quitarla o hacer seek/replay en ella, y quien está solo con el bot puede usarlo todo |
| `!voteskip [on \| off]` | Activa o desactiva la votación para saltar (activada por defecto) |
| `!alerts` | Avisos automáticos en un canal: `channel #canal`, `off`, `freegames on\|off`, `deals on\|off`, `discount <50-95>`, `now` |

**Avisos de juegos:** con `!alerts channel #canal`, el bot revisa cada 3 horas (`ALERTS_EVERY_HOURS`)
los juegos gratis de Epic y, si activas `deals`, las ofertas de CheapShark con buena nota en Steam y
al menos el descuento elegido (75 % por defecto). Solo publica lo nuevo: lo ya avisado se recuerda
45 días en `data/alerts.json`.

Para controlar la música hay que estar en el mismo canal de voz que el bot.
Si nadie añade canciones en 3 minutos (`IDLE_TIMEOUT_MIN`), el bot sale del canal.
**Cola que se guarda:** la cola de cada servidor se guarda en `data/queues/`. Si el bot se reinicia
(Stop/Start del launcher, un cuelgue...) y hay gente en el canal de voz, retoma la canción donde
iba; si no hay nadie, queda para `!restore`. Un `!stop` a propósito borra la cola guardada.

El seek y los filtros vuelven a abrir la canción en el punto donde iba: la canción sigue sonando
unos segundos hasta que el punto nuevo está listo. El volumen cambia al instante. En vídeos muy largos, un seek lejano tarda más porque hay que descargar
hasta ese punto.

## Estructura

```
src/
├── index.js       ← arranque, router de comandos y peticiones del launcher
├── registry.js    ← lista única de comandos (prefijo y barra)
├── slash.js       ← comandos con barra: registro, ejecución y autocompletado
├── filters.js     ← filtros de audio (ffmpeg)
├── lyrics.js      ← letras con LRCLIB
├── queueStore.js  ← cola guardada en data/queues/
├── playlists.js   ← playlists personales en data/playlists.json
├── alerts.js      ← avisos automáticos de juegos gratis y ofertas
├── config.js      ← configuración central (lee .env, con valores por defecto)
├── logger.js      ← logs con niveles y copia diaria en logs/
├── store.js       ← ajustes por servidor en data/guilds.json
├── api.js         ← API local para el launcher (127.0.0.1 + token)
├── bus.js         ← eventos internos (pista, cola, pausa...) que la API reenvía
├── ytdlpUpdater.js← actualización automática de yt-dlp
├── settings.js    ← ajustes por servidor (prefijo, rol DJ, votación, volumen)
├── permissions.js ← rol DJ y votos para saltar
├── timeutil.js    ← tiempos para !seek y la barra de progreso
├── commands.js    ← comandos de música y botones
├── MusicQueue.js  ← cola y reproductor por servidor (URL directa o yt-dlp → ffmpeg → Discord)
├── resolver.js    ← búsqueda y playlists con yt-dlp (YouTube y SoundCloud)
├── spotify.js     ← enlaces de Spotify → búsquedas en YouTube
├── history.js     ← historial de canciones (data/history.json)
├── ffmpeg.js      ← versión de ffmpeg para /health
├── ytdlp.js       ← localiza el ejecutable de yt-dlp
├── streamUrl.js   ← URL directa del audio (caché con caducidad) y motivos de fallo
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
| `GET /health` | Versión, sesión, servidores, versión de yt-dlp y de ffmpeg (`ffmpeg`) |
| `GET /status` | Colas por servidor (canción actual, pausa, loop, siguientes 50) y `filters` (filtros disponibles) |
| `POST /play` | `{ "query": "...", "guildId"?: "..." }` reproduce o añade a la cola |
| `POST /control` | `{ "action": "skip" \| "stop" \| "pause" \| "resume" \| "replay" \| "clear", "guildId"?: "..." }`, y también `volume` (`value`), `seek` (`seconds`), `remove` (`index`), `move` (`from`, `to`), `filter` (`name` o `null`), `autoplay` (`enabled`) |
| `GET /events` | Eventos en vivo (Server-Sent Events): `hello`, `track`, `queue`, `idle`, `skip`, `state`, `log`. Acepta `?token=` |
| `POST /ytdlp/update` | Actualiza yt-dlp ahora: `{ ok, version, message }` (409 si ya se está actualizando) |
| `GET /history?limit=N` | Últimas canciones reproducidas (30 por defecto, máx. 100), la más reciente primero |
| `GET /alerts` | Avisos de juegos: lo que encontró la última revisión, cuándo toca la siguiente y los ajustes y canales de cada servidor |
| `POST /alerts/check` | Revisa las tiendas ahora y publica lo nuevo: `{ ok, free, deals }` (409 si ya hay una revisión) |
| `POST /alerts/config` | `{ guildId, enabled?, channelId?, minDiscount? }` cambia los avisos de un servidor |

La forma exacta de cada respuesta está en el comentario del principio de `src/api.js`.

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
