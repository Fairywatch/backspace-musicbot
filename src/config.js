import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Sous Windows, retrouve yt-dlp installé par winget même si le PATH du terminal n'est pas à jour. */
function findWingetYtdlp() {
  const base = process.platform === 'win32' && process.env.LOCALAPPDATA;
  if (!base) return null;
  const link = join(base, 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe');
  if (existsSync(link)) return link;
  const packages = join(base, 'Microsoft', 'WinGet', 'Packages');
  try {
    for (const dir of readdirSync(packages)) {
      const exe = join(packages, dir, 'yt-dlp.exe');
      if (dir.startsWith('yt-dlp.yt-dlp_') && existsSync(exe)) return exe;
    }
  } catch {
    /* pas de dossier winget */
  }
  return null;
}

/** Cookies YouTube : COOKIES_FILE, sinon un cookies.txt posé à côté du bot (/app/cookies.txt avec Docker). */
function findCookiesFile() {
  const configured = process.env.COOKIES_FILE?.trim();
  if (configured) return resolve(configured);
  return existsSync('cookies.txt') ? resolve('cookies.txt') : null;
}

function int(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} doit être un nombre (valeur actuelle : "${raw}")`);
  return Math.min(max, Math.max(min, n));
}

function list(name) {
  return (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim().replace(/^#/, '').toLowerCase())
    .filter(Boolean);
}

export function loadConfig() {
  const missing = ['BACKSPACE_URL', 'BOT_USERNAME', 'BOT_PASSWORD'].filter((k) => !process.env[k]?.trim());
  if (missing.length) {
    const hint = existsSync('.env')
      ? '  → Ouvre le fichier .env et remplis ces lignes (voir README.md).'
      : '  → Copie ".env.example" en ".env" puis remplis-le (voir README.md).';
    throw new Error(`Il manque ${missing.join(', ')} dans le fichier .env.\n${hint}`);
  }

  let backspaceUrl = process.env.BACKSPACE_URL.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(backspaceUrl)) backspaceUrl = `https://${backspaceUrl}`;

  return {
    backspaceUrl,
    username: process.env.BOT_USERNAME.trim().toLowerCase(),
    password: process.env.BOT_PASSWORD,
    prefix: process.env.COMMAND_PREFIX?.trim() || '!',
    defaultVolume: int('DEFAULT_VOLUME', 50, 0, 100),
    audioBitrateKbps: int('AUDIO_BITRATE_KBPS', 192, 32, 320),
    normalizeVolume: !/^(0|false|non|no|off)$/i.test(process.env.NORMALIZE_VOLUME?.trim() ?? ''),
    maxPlaylistTracks: int('MAX_PLAYLIST_TRACKS', 100, 1, 500),
    maxQueueSize: int('MAX_QUEUE_SIZE', 500, 1, 5000),
    idleLeaveSeconds: int('IDLE_LEAVE_SECONDS', 180, 10, 86400),
    aloneLeaveSeconds: int('ALONE_LEAVE_SECONDS', 60, 5, 86400),
    commandChannels: list('COMMAND_CHANNELS'),
    ytdlpPath: process.env.YTDLP_PATH?.trim() || findWingetYtdlp() || 'yt-dlp',
    ytdlpExtraArgs: (process.env.YTDLP_EXTRA_ARGS ?? '').split(/\s+/).filter(Boolean),
    cookiesFile: findCookiesFile(),
    ffmpegPath: process.env.FFMPEG_PATH?.trim() || 'ffmpeg',
  };
}
