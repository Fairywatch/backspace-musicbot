import { execFile, spawn } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UserError } from '../log.js';

// yt-dlp sert à chercher sur YouTube et à télécharger le son (YouTube, SoundCloud, etc.).
// --js-runtimes node : YouTube exige un moteur JavaScript, on réutilise Node.
// player_client=default,-tv_samsung : ce client impose d'« attendre la pub » (~6 s) avant de
// servir le son ; sans lui le premier son arrive ~6 s plus tôt. YTDLP_EXTRA_ARGS peut le remplacer.

let settings = { path: 'yt-dlp', extraArgs: [], cookies: null };
let cookieSeq = 0;
const COOKIE_PREFIX = 'musicbot-cookies-';

/**
 * Règle yt-dlp. cookiesFile : fichier cookies.txt (format Netscape) pour YouTube, ou null.
 * Retourne null sans cookies, sinon { ok, message } à afficher au démarrage.
 */
export function configureYtdlp(path, extraArgs = [], cookiesFile = null) {
  settings = { path, extraArgs, cookies: null };
  removeOldCookieCopies();
  if (!cookiesFile) return null;
  try {
    const content = readFileSync(cookiesFile, 'utf8').replace(/^﻿/, '');
    if (!/#( Netscape)? HTTP Cookie File/.test(content.split(/\r?\n/, 1)[0])) {
      return { ok: false, message: `${cookiesFile} n'est pas un fichier cookies.txt au format Netscape : cookies ignorés.` };
    }
    settings.cookies = content;
    return { ok: true, message: `Cookies YouTube utilisés : ${cookiesFile}` };
  } catch (err) {
    const why =
      err.code === 'EISDIR'
        ? "c'est un dossier et pas un fichier (vérifie le chemin du volume Docker)"
        : (err.code ?? err.message);
    return { ok: false, message: `Impossible de lire ${cookiesFile} : ${why}. Cookies ignorés.` };
  }
}

/**
 * Copie privée des cookies pour un appel de yt-dlp. yt-dlp réécrit le fichier de cookies en quittant :
 * il plante si le fichier est en lecture seule (volume Docker « :ro ») et deux appels simultanés
 * se marcheraient dessus. Chaque appel a donc sa copie, supprimée à la fin.
 */
function cookieArgs() {
  const none = { args: [], cleanup: () => {} };
  if (!settings.cookies) return none;
  const file = join(tmpdir(), `${COOKIE_PREFIX}${process.pid}-${++cookieSeq}.txt`);
  try {
    writeFileSync(file, settings.cookies, { mode: 0o600 });
  } catch {
    return none;
  }
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      rmSync(file, { force: true });
    } catch {
      /* déjà supprimé ou verrouillé : removeOldCookieCopies s'en chargera au prochain démarrage */
    }
  };
  return { args: ['--cookies', file], cleanup };
}

/** Supprime les copies de cookies laissées par une exécution précédente du bot (arrêt brutal). */
function removeOldCookieCopies() {
  try {
    for (const name of readdirSync(tmpdir())) {
      if (name.startsWith(COOKIE_PREFIX) && !name.startsWith(`${COOKIE_PREFIX}${process.pid}-`)) {
        rmSync(join(tmpdir(), name), { force: true });
      }
    }
  } catch {
    /* rien de grave */
  }
}

const env = () => ({ ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
const baseArgs = () => [
  '--encoding', 'utf-8',
  '--no-warnings',
  '--js-runtimes', 'node',
  '--extractor-args', 'youtube:player_client=default,-tv_samsung',
  ...settings.extraArgs,
];

/** Dernière ligne utile de la sortie d'erreur de yt-dlp, en français quand on la reconnaît. */
export function explainYtdlpError(stderr) {
  const line =
    stderr
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .reverse()
      .find((l) => l.startsWith('ERROR')) ?? stderr.trim().split(/\r?\n/).pop() ?? '';
  if (/Sign in to confirm/i.test(line)) {
    return settings.cookies
      ? 'YouTube demande une vérification anti-bot malgré les cookies : ils ont sans doute expiré, il faut les réexporter (voir README).'
      : 'YouTube demande une vérification anti-bot : il faut donner des cookies YouTube au bot (voir README).';
  }
  if (/age/i.test(line) && /confirm|restricted/i.test(line)) return 'vidéo soumise à une limite d’âge.';
  if (/unavailable|not available|removed|private|HTTP Error 404/i.test(line)) {
    return 'titre indisponible (supprimé, privé ou bloqué dans ce pays).';
  }
  if (/Unsupported URL/i.test(line)) return 'ce lien n’est pas pris en charge.';
  return line.replace(/^ERROR:\s*/, '').slice(0, 200) || 'erreur inconnue de yt-dlp.';
}

function run(args, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const cookies = cookieArgs();
    execFile(
      settings.path,
      [...baseArgs(), ...cookies.args, ...args],
      { env: env(), timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (err, stdout, stderr) => {
        cookies.cleanup();
        if (err) {
          if (err.code === 'ENOENT') {
            reject(new Error(`yt-dlp introuvable ("${settings.path}"). Installe-le ou règle YTDLP_PATH dans .env.`));
          } else if (err.killed) {
            reject(new UserError('YouTube met trop de temps à répondre, réessaie.'));
          } else if (err.signal) {
            reject(new Error(`yt-dlp a été interrompu (${err.signal}).`));
          } else {
            reject(new UserError(explainYtdlpError(stderr || err.message)));
          }
          return;
        }
        resolve(stdout);
      },
    );
  });
}

const toSeconds = (v) => {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};

function parseLines(stdout) {
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [url, title, duration, playlistTitle] = line.split('\t');
      return {
        url,
        title: title && title !== 'NA' ? title : null,
        durationSec: toSeconds(duration),
        playlistTitle: playlistTitle && playlistTitle !== 'NA' ? playlistTitle : null,
      };
    })
    .filter((e) => /^https?:\/\//.test(e.url));
}

const PRINT = '%(webpage_url,url)s\t%(title)s\t%(duration)s\t%(playlist_title)s';

/** Recherche sur YouTube (vidéos) : pour les recherches tapées à la main. */
export async function searchYoutube(query) {
  const out = await run(['--flat-playlist', '--playlist-end', '1', '--print', PRINT, `ytsearch1:${query}`]);
  return parseLines(out)[0] ?? null;
}

/** Recherche sur YouTube Music (titres "audio officiel") : pour les morceaux venus de Spotify. */
export async function searchYoutubeMusic(query) {
  const url = `https://music.youtube.com/search?q=${encodeURIComponent(query)}#songs`;
  try {
    const out = await run(['--flat-playlist', '--playlist-end', '1', '--print', PRINT, url]);
    const hit = parseLines(out)[0];
    if (hit) return hit;
  } catch {
    /* on retombe sur YouTube classique */
  }
  return searchYoutube(query);
}

/** Infos d'un lien (vidéo seule ou playlist). */
export async function inspectUrl(url, maxEntries) {
  const isPlaylist = /[?&]list=/.test(url) && !/[?&]v=/.test(url) && !/youtu\.be\//.test(url);
  const args = ['--flat-playlist', '--playlist-end', String(maxEntries), '--print', PRINT];
  if (!isPlaylist) args.push('--no-playlist');
  const entries = parseLines(await run([...args, url], 120_000));
  if (entries.length === 0) throw new UserError('Rien à lire à cette adresse.');
  return { isPlaylist: isPlaylist && entries.length > 1, name: entries[0].playlistTitle, entries };
}

/** Lance le téléchargement du son ; les données arrivent sur stdout. */
export function spawnDownload(url) {
  const cookies = cookieArgs();
  const proc = spawn(
    settings.path,
    [...baseArgs(), ...cookies.args, '-f', 'bestaudio/best', '--no-playlist', '--quiet', '-o', '-', url],
    { env: env(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  proc.once('close', cookies.cleanup);
  proc.once('error', cookies.cleanup);
  return proc;
}

export async function ytdlpVersion() {
  return (await run(['--version'], 20_000)).trim();
}
