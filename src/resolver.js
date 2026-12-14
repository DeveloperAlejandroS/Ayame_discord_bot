'use strict';

const playdl = require('play-dl');

(async () => {
  await playdl.getFreeClientID()
    .then(id => playdl.setToken({ soundcloud: { client_id: id } }))
    .catch(() => {});
})();

const YT_URL_REGEX   = /^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.be)\/.+/;
const PLAYLIST_REGEX = /[?&]list=([a-zA-Z0-9_-]+)/;

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatDuration(seconds) {
  if (!seconds || isNaN(seconds)) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function videoToTrack(v) {
  return {
    title:     v.title ?? 'Unknown',
    url:       `https://www.youtube.com/watch?v=${v.id}`,
    duration:  formatDuration(v.durationInSec),
    thumbnail: v.thumbnails?.at(-1)?.url ?? '',
  };
}

/** Fisher-Yates shuffle — in-place, O(n) */
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ── Single track ──────────────────────────────────────────────────────────────

async function resolveTrack(query) {
  if (YT_URL_REGEX.test(query) && !PLAYLIST_REGEX.test(query)) {
    const info = await playdl.video_info(query);
    const v    = info.video_details;
    const track = {
      title:     v.title ?? 'Unknown',
      url:       `https://www.youtube.com/watch?v=${v.id}`,
      duration:  formatDuration(v.durationInSec),
      thumbnail: v.thumbnails?.at(-1)?.url ?? '',
    };
    console.log('[Resolver] Direct URL:', track.title);
    return track;
  }

  const results = await playdl.search(query, { source: { youtube: 'video' }, limit: 1 });
  if (!results.length) throw new Error('No results found for that query.');
  const track = videoToTrack(results[0]);
  console.log('[Resolver] Found:', track.title);
  return track;
}

// ── Playlist (lazy) ───────────────────────────────────────────────────────────

/**
 * Fetches playlist info + first page of videos immediately.
 * Returns the first track right away, then streams the rest
 * into the queue in the background via the `onBatch` callback.
 *
 * @param {string}   url
 * @param {boolean}  shouldShuffle
 * @param {(tracks: object[]) => void} onBatch  — called with each batch of tracks as they load
 * @returns {Promise<{ firstTrack: object, title: string, totalEstimate: number }>}
 */
/**
 * Fetch playlist entries using yt-dlp (more reliable than play-dl for playlists).
 * Streams entries line by line via --print so we get them as they arrive.
 */
function fetchPlaylistWithYtdlp(url) {
  const { spawn } = require('child_process');
  const fs = require('fs');
  const path = require('path');

  const binaryName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const binaryPath = [
    path.join(process.cwd(), binaryName),
    path.join(__dirname, '..', binaryName),
  ].find(p => fs.existsSync(p));

  if (!binaryPath) throw new Error('yt-dlp binary not found.');

  return new Promise((resolve, reject) => {
    const proc = spawn(binaryPath, [
      url,
      '--flat-playlist',          // don't download, just list entries
      '--print', '%(id)s\t%(title)s\t%(duration)s\t%(thumbnail)s',
      '--no-warnings',
      '--playlist-end', '1000',   // safety cap
    ]);

    const entries = [];
    let title = 'Unknown Playlist';
    let buffer = '';

    proc.stdout.on('data', chunk => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep incomplete last line

      for (const line of lines) {
        if (!line.trim()) continue;
        const [id, t, dur, thumb] = line.split('\t');
        if (!id) continue;
        entries.push({
          title:     t ?? 'Unknown',
          url:       `https://www.youtube.com/watch?v=${id}`,
          duration:  formatDuration(parseInt(dur) || 0),
          thumbnail: thumb ?? '',
        });
      }
    });

    proc.stderr.on('data', d => {
      const msg = d.toString().trim();
      // Extract playlist title from yt-dlp stderr if available
      const m = msg.match(/\[download\] Downloading playlist: (.+)/);
      if (m) title = m[1];
      if (msg && !msg.startsWith('WARNING')) console.error('[yt-dlp playlist]', msg);
    });

    proc.on('close', () => resolve({ entries, title }));
    proc.on('error', reject);
  });
}

async function resolvePlaylistLazy(url, shouldShuffle, onBatch) {
  console.log('[Resolver] Fetching playlist with yt-dlp:', url);

  const { entries, title } = await fetchPlaylistWithYtdlp(url);

  if (!entries.length) throw new Error('Playlist appears to be empty or private.');

  if (shouldShuffle) shuffle(entries);

  const firstTrack = entries[0];
  const rest       = entries.slice(1);

  console.log(`[Resolver] Playlist: "${title}" — ${entries.length} tracks — first: ${firstTrack.title}`);

  // Queue remaining tracks in background in batches to avoid blocking
  if (rest.length > 0) {
    setImmediate(() => {
      const BATCH = 50;
      for (let i = 0; i < rest.length; i += BATCH) {
        onBatch(rest.slice(i, i + BATCH));
      }
      console.log('[Resolver] Playlist fully queued.');
    });
  }

  return { firstTrack, title, totalEstimate: entries.length };
}

// YouTube Radio/Mix playlists (RD..., RDMM, start_radio) are auto-generated
// and not supported by play-dl — detect and reject them early
const RADIO_PLAYLIST_REGEX = /[?&]list=(RD|RDMM|RDEM|FL)[a-zA-Z0-9_-]*/;

function isPlaylistUrl(query) {
  if (!YT_URL_REGEX.test(query)) return false;
  if (!PLAYLIST_REGEX.test(query)) return false;
  if (RADIO_PLAYLIST_REGEX.test(query)) return false; // reject radio/mix playlists
  return true;
}

function isRadioUrl(query) {
  return YT_URL_REGEX.test(query) && RADIO_PLAYLIST_REGEX.test(query);
}

/** Detect shuffle flag — accepts "!play <url> shuffle" or "!play shuffle <url>" */
function extractShuffleFlag(args) {
  const shuffleIdx = args.findIndex(a => a.toLowerCase() === 'shuffle');
  if (shuffleIdx === -1) return { query: args.join(' '), shouldShuffle: false };
  const filtered = args.filter((_, i) => i !== shuffleIdx);
  return { query: filtered.join(' '), shouldShuffle: true };
}

module.exports = {
  resolveTrack,
  resolvePlaylistLazy,
  isPlaylistUrl,
  isRadioUrl,
  extractShuffleFlag,
  formatDuration,
  shuffle,
};
