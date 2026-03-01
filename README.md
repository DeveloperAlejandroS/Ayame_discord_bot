# 🎵 Discord Music Bot v2

Clean, modular Discord music bot using the latest stable packages — no deprecated dependencies.

## Stack
| Package | Purpose |
|---|---|
| `discord.js` v14 | Discord client & embeds |
| `@discordjs/voice` v0.17 | Voice connections & audio player |
| `@discordjs/opus` v0.9 | Opus audio encoding |
| `play-dl` v1.9 | YouTube streaming & search (no ytdl-core) |
| `tweetnacl` v1 | Encryption for voice (replaces libsodium-wrappers) |

## Project Structure
```
discord-music-bot/
├── src/
│   ├── index.js       ← entry point & command router
│   ├── commands.js    ← all command handlers
│   ├── MusicQueue.js  ← queue & player logic per guild
│   ├── resolver.js    ← YouTube search & URL resolver
│   └── embeds.js      ← embed helpers
├── package.json
└── .env               ← DISCORD_TOKEN=your_token (you already have this)
```

## Setup
```bash
npm install
npm start
```

## Commands
| Command | Description |
|---|---|
| `!play <song/url>` | Play or queue a song |
| `!skip` | Skip current track |
| `!stop` | Stop & clear queue |
| `!pause` | Pause playback |
| `!resume` | Resume playback |
| `!queue` | Show current queue |
| `!loop` | Toggle loop for current track |
| `!np` | Show now playing |
| `!help` | Show all commands |
