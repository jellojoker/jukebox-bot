import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT_DIR, 'bin');
const CACHE_DIR = path.join(ROOT_DIR, 'data', 'cache');
const YTDLP_PATH = path.join(BIN_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const YTDLP_RELEASE_URL =
  process.platform === 'win32'
    ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
    : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';
const JS_RUNTIME_ARG = `node:${process.execPath}`;
const MAX_CACHE_FILES = 6;

let readyPromise = null;

export function getYtDlpPath() {
  return YTDLP_PATH;
}

function getCacheFilePath(url) {
  const hash = crypto.createHash('sha1').update(url).digest('hex');
  return path.join(CACHE_DIR, `${hash}.audio`);
}

function pruneCache() {
  try {
    if (!fs.existsSync(CACHE_DIR)) return;
    const files = fs
      .readdirSync(CACHE_DIR)
      .filter((f) => f.endsWith('.audio'))
      .map((f) => {
        const full = path.join(CACHE_DIR, f);
        const stat = fs.statSync(full);
        return { full, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(MAX_CACHE_FILES)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {}
    }
  } catch {}
}

export async function ensureYtDlp() {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    fs.mkdirSync(BIN_DIR, { recursive: true });
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    if (!fs.existsSync(YTDLP_PATH)) {
      console.log('Downloading yt-dlp...');
      const res = await fetch(YTDLP_RELEASE_URL, { redirect: 'follow' });
      if (!res.ok) {
        throw new Error(`Failed to download yt-dlp (${res.status})`);
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(YTDLP_PATH, buffer);
      if (process.platform !== 'win32') {
        fs.chmodSync(YTDLP_PATH, 0o755);
      }
      console.log('yt-dlp downloaded.');
    } else {
      const updater = spawn(YTDLP_PATH, ['-U'], { stdio: 'ignore', windowsHide: true });
      updater.on('error', () => {});
    }
    return YTDLP_PATH;
  })();
  try {
    return await readyPromise;
  } catch (err) {
    readyPromise = null;
    throw err;
  }
}

function runYtDlpJson(args, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const child = spawn(YTDLP_PATH, ['--js-runtimes', JS_RUNTIME_ARG, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('yt-dlp request timed out'));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const items = [];
      for (const line of lines) {
        try {
          items.push(JSON.parse(line));
        } catch {}
      }
      if (items.length > 0) {
        resolve(items);
      } else if (code !== 0) {
        reject(new Error(stderr.trim() || `yt-dlp exited with code ${code}`));
      } else {
        resolve([]);
      }
    });
  });
}

function normalizeYtDlpEntry(raw) {
  const id = raw.id || '';
  const isYoutube =
    (raw.ie_key && raw.ie_key.toLowerCase().includes('youtube')) ||
    (raw.webpage_url && raw.webpage_url.includes('youtu')) ||
    (raw.url && !raw.url.startsWith('http') && id.length === 11);

  const webpageUrl =
    raw.webpage_url ||
    (raw.url && raw.url.startsWith('http')
      ? raw.url
      : isYoutube && id
        ? `https://www.youtube.com/watch?v=${id}`
        : raw.url || '');

  let thumbnail = raw.thumbnail || '';
  if (!thumbnail && Array.isArray(raw.thumbnails) && raw.thumbnails.length > 0) {
    const sorted = [...raw.thumbnails].sort((a, b) => (b.width || 0) - (a.width || 0));
    thumbnail = sorted[0]?.url || '';
  }
  if (!thumbnail && isYoutube && id) {
    thumbnail = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  }

  return {
    title: raw.title || 'Unknown Title',
    artist: raw.artist || raw.uploader || raw.channel || 'Unknown Artist',
    duration: Number.isFinite(raw.duration) ? Math.round(raw.duration) : 0,
    thumbnail,
    url: webpageUrl,
    source: isYoutube ? 'youtube' : raw.extractor_key || 'web',
  };
}

export async function searchTracks(query, limit = 8) {
  await ensureYtDlp();
  const clean = query.trim();
  if (!clean) return [];
  const items = await runYtDlpJson([
    '--dump-json',
    '--flat-playlist',
    '--no-warnings',
    '--skip-download',
    `ytsearch${limit}:${clean}`,
  ]);
  return items.map(normalizeYtDlpEntry).filter((t) => t.url);
}

function isUrl(str) {
  try {
    const u = new URL(str);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function parseSpotifyUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.includes('spotify.com')) return null;
    const parts = u.pathname.split('/').filter(Boolean);
    const filtered = parts[0] && parts[0].startsWith('intl-') ? parts.slice(1) : parts;
    const type = filtered[0];
    const id = filtered[1];
    if (['track', 'playlist', 'album'].includes(type) && id) {
      return { type, id };
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveSpotify(spotifyInfo, rawUrl) {
  const embedUrl = `https://open.spotify.com/embed/${spotifyInfo.type}/${spotifyInfo.id}`;
  const res = await fetch(embedUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    },
  });
  if (res.ok) {
    const html = await res.text();
    const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (match) {
      try {
        const data = JSON.parse(match[1]);
        const entity = data?.props?.pageProps?.state?.data?.entity;
        if (entity) {
          const cover =
            entity.visualIdentity?.image?.[0]?.url ||
            entity.coverArt?.sources?.[0]?.url ||
            '';
          if (spotifyInfo.type === 'track') {
            const title = entity.name || entity.title || 'Spotify Track';
            const artists = Array.isArray(entity.artists)
              ? entity.artists.map((a) => a.name).join(', ')
              : entity.subtitle || '';
            const duration = entity.duration ? Math.round(entity.duration / 1000) : 0;
            return [
              {
                title,
                artist: artists || 'Spotify',
                duration,
                thumbnail: cover,
                url: '',
                searchQuery: `${title} ${artists} audio`.trim(),
                source: 'spotify',
              },
            ];
          }
          if (Array.isArray(entity.trackList) && entity.trackList.length > 0) {
            return entity.trackList.slice(0, 50).map((item) => {
              const title = item.title || 'Spotify Track';
              const artist = item.subtitle || 'Spotify';
              return {
                title,
                artist,
                duration: item.duration ? Math.round(item.duration / 1000) : 0,
                thumbnail: cover,
                url: '',
                searchQuery: `${title} ${artist} audio`.trim(),
                source: 'spotify',
              };
            });
          }
        }
      } catch {}
    }
  }

  const oembedRes = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(rawUrl)}`);
  if (oembedRes.ok) {
    const oembed = await oembedRes.json();
    const title = oembed.title || 'Spotify Track';
    return [
      {
        title,
        artist: 'Spotify',
        duration: 0,
        thumbnail: oembed.thumbnail_url || '',
        url: '',
        searchQuery: `${title} audio`,
        source: 'spotify',
      },
    ];
  }

  throw new Error('Could not read that Spotify link');
}

export async function resolveInput(input) {
  await ensureYtDlp();
  const clean = input.trim();
  if (!clean) return [];

  if (!isUrl(clean)) {
    const found = await searchTracks(clean, 1);
    return found;
  }

  const spotify = parseSpotifyUrl(clean);
  if (spotify) {
    return await resolveSpotify(spotify, clean);
  }

  const items = await runYtDlpJson([
    '--dump-json',
    '--flat-playlist',
    '--playlist-end',
    '50',
    '--no-warnings',
    '--skip-download',
    clean,
  ]);
  return items.map(normalizeYtDlpEntry).filter((t) => t.url);
}

export async function ensurePlayableUrl(track) {
  if (track.url) return track;
  if (!track.searchQuery) {
    throw new Error('Track has no playable URL or search query');
  }
  const results = await searchTracks(track.searchQuery, 1);
  if (!results.length) {
    throw new Error(`Could not find playable audio for "${track.title}"`);
  }
  const match = results[0];
  track.url = match.url;
  if (!track.duration && match.duration) track.duration = match.duration;
  if (!track.thumbnail && match.thumbnail) track.thumbnail = match.thumbnail;
  return track;
}

export async function createAudioPipeline(track, startSeconds = 0) {
  await ensureYtDlp();
  await ensurePlayableUrl(track);
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  const seekSec = Math.max(0, Math.floor(startSeconds || 0));
  const cachePath = getCacheFilePath(track.url);

  if (fs.existsSync(cachePath)) {
    const ffArgs = ['-loglevel', 'error'];
    if (seekSec > 0) {
      ffArgs.push('-ss', String(seekSec));
    }
    ffArgs.push('-i', cachePath, '-vn', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1');

    const ff = spawn(ffmpegPath, ffArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    ff.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) console.error('[ffmpeg-cache]', text);
    });

    return {
      stream: ff.stdout,
      cleanup: () => {
        try {
          ff.kill('SIGKILL');
        } catch {}
      },
      onError: (cb) => {
        ff.on('error', cb);
      },
    };
  }

  const yt = spawn(
    YTDLP_PATH,
    [
      '--js-runtimes',
      JS_RUNTIME_ARG,
      '-f',
      'bestaudio/best',
      '-o',
      '-',
      '--no-playlist',
      '--no-warnings',
      '--quiet',
      track.url,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );

  const ffArgs = ['-loglevel', 'error', '-i', 'pipe:0'];
  if (seekSec > 0) {
    ffArgs.push('-ss', String(seekSec));
  }
  ffArgs.push('-vn', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1');

  const ff = spawn(ffmpegPath, ffArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const partPath = `${cachePath}.${crypto.randomBytes(4).toString('hex')}.part`;
  let partStream = null;
  let aborted = false;
  let totalBytes = 0;

  try {
    partStream = fs.createWriteStream(partPath);
    partStream.on('error', () => {
      partStream = null;
    });
  } catch {
    partStream = null;
  }

  yt.stdout.on('data', (chunk) => {
    totalBytes += chunk.length;
    if (partStream && !aborted) {
      partStream.write(chunk);
    }
  });
  yt.stdout.pipe(ff.stdin);
  ff.stdin.on('error', () => {});

  yt.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8').trim();
    if (text) console.error('[yt-dlp]', text);
  });
  ff.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8').trim();
    if (text) console.error('[ffmpeg]', text);
  });

  yt.on('close', (code) => {
    if (!partStream) return;
    const streamRef = partStream;
    partStream = null;
    streamRef.end(() => {
      if (!aborted && code === 0 && totalBytes > 4096) {
        try {
          if (!fs.existsSync(cachePath)) {
            fs.renameSync(partPath, cachePath);
            pruneCache();
          } else {
            fs.unlinkSync(partPath);
          }
        } catch {
          try {
            fs.unlinkSync(partPath);
          } catch {}
        }
      } else {
        try {
          fs.unlinkSync(partPath);
        } catch {}
      }
    });
  });

  return {
    stream: ff.stdout,
    cleanup: () => {
      aborted = true;
      try {
        yt.kill('SIGKILL');
      } catch {}
      try {
        ff.kill('SIGKILL');
      } catch {}
      if (partStream) {
        const streamRef = partStream;
        partStream = null;
        try {
          streamRef.destroy();
        } catch {}
      }
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {}
    },
    onError: (cb) => {
      yt.on('error', cb);
      ff.on('error', cb);
    },
  };
}
