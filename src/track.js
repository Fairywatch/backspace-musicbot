import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { searchYoutubeMusic, spawnDownload } from './sources/ytdlp.js';
import { UserError, log } from './log.js';

// Au-delà, on met le téléchargement en pause en attendant la lecture (mixes de plusieurs heures).
const MAX_UNREAD_BYTES = 64 * 1024 * 1024;

export class Track {
  /**
   * @param {object} init
   * @param {string} init.title
   * @param {string} [init.artist]
   * @param {string} [init.url] lien lisible par yt-dlp (sinon on cherche `query` sur YouTube Music)
   * @param {string} [init.query]
   * @param {number|null} [init.durationSec]
   * @param {string} init.requestedBy nom de la personne qui l'a demandé
   * @param {{integrated: number, truePeak: number}|null} [init.loudness] mesure déjà faite (boucle)
   */
  constructor({ title, artist = '', url = null, query = null, durationSec = null, requestedBy, loudness = null }) {
    this.title = title;
    this.artist = artist;
    this.url = url;
    this.query = query;
    this.durationSec = durationSec;
    this.requestedBy = requestedBy;
    this.loudness = loudness;
    this.analysis = null;
    this.download = null;
    this.preparing = null;
    this.generation = 0; // incrémenté à chaque dispose() pour ignorer une préparation devenue inutile
  }

  get label() {
    return this.artist ? `${this.artist} – ${this.title}` : this.title;
  }

  clone() {
    return new Track(this);
  }

  /** Trouve le lien (si besoin) et commence à télécharger le son. Appelable plusieurs fois. */
  prepare() {
    if (!this.preparing) {
      const generation = this.generation;
      this.preparing = (async () => {
        if (!this.url) {
          const hit = await searchYoutubeMusic(this.query);
          if (!hit) throw new UserError(`aucun résultat pour « ${this.query} ».`);
          this.url = hit.url;
          this.durationSec ??= hit.durationSec;
        }
        if (generation === this.generation) this.startDownload();
      })();
    }
    return this.preparing;
  }

  /** Télécharge le son en mémoire (les morceaux sont libérés au fur et à mesure de la lecture). */
  startDownload() {
    if (this.download) return;
    const proc = spawnDownload(this.url);
    const state = {
      proc,
      chunks: [],
      bytes: 0,
      readBytes: 0,
      reading: false,
      ended: false,
      complete: false,
      stderr: '',
      exitCode: null,
      spawnError: null,
      waiters: [],
    };
    const wake = () => {
      for (const resolve of state.waiters.splice(0)) resolve();
    };
    state.wake = wake;
    proc.stdout.on('data', (chunk) => {
      state.chunks.push(chunk);
      state.bytes += chunk.length;
      wake();
      if (state.bytes - state.readBytes > MAX_UNREAD_BYTES) proc.stdout.pause();
    });
    proc.stderr.on('data', (chunk) => {
      state.stderr = (state.stderr + chunk).slice(-4000);
    });
    state.done = new Promise((resolve) => {
      const finish = (code) => {
        if (state.ended) return;
        state.ended = true;
        state.exitCode = code;
        state.complete = code === 0;
        wake();
        resolve(code);
      };
      proc.on('error', (err) => {
        state.spawnError = err;
        finish(null);
      });
      proc.on('close', (code) => finish(code));
    });
    this.download = state;
    log.debug('Téléchargement lancé :', this.label, this.url);
  }

  /** Flux du son téléchargé, pour ffmpeg. Une seule lecture possible. */
  createReader() {
    const state = this.download;
    state.reading = true;
    let index = 0;
    return Readable.from(
      (async function* read() {
        for (;;) {
          if (index < state.chunks.length) {
            const chunk = state.chunks[index];
            state.chunks[index] = null; // libère la mémoire
            index++;
            state.readBytes += chunk.length;
            if (state.proc.stdout.isPaused() && state.bytes - state.readBytes < MAX_UNREAD_BYTES / 2) {
              state.proc.stdout.resume();
            }
            yield chunk;
          } else if (state.ended) {
            return;
          } else {
            await new Promise((resolve) => state.waiters.push(resolve));
          }
        }
      })(),
    );
  }

  /**
   * Mesure le volume (EBU R128) du morceau entièrement téléchargé, avant sa lecture.
   * Sert à appliquer un gain fixe, parfaitement transparent, au lieu d'une normalisation dynamique.
   */
  analyzeLoudness(ffmpegPath) {
    if (this.loudness || this.analysis) return this.analysis;
    this.analysis = (async () => {
      const state = this.download;
      if (!state) return;
      await state.done;
      if (!state.complete || state.reading || this.download !== state) return;
      const audio = Buffer.concat(state.chunks);
      const stderr = await new Promise((resolve) => {
        const ff = spawn(
          ffmpegPath,
          ['-hide_banner', '-nostats', '-i', 'pipe:0', '-vn', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'],
          { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true },
        );
        let out = '';
        ff.stderr.on('data', (d) => {
          out = (out + d).slice(-8000);
        });
        ff.on('error', () => resolve(''));
        ff.on('close', () => resolve(out));
        ff.stdin.on('error', () => {});
        ff.stdin.end(audio);
      });
      const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
      const integrated = Number.parseFloat(summary.match(/I:\s+(-?[\d.]+|-inf) LUFS/)?.[1]);
      const truePeak = Number.parseFloat(summary.match(/Peak:\s+(-?[\d.]+|-inf) dBFS/)?.[1]);
      if (Number.isFinite(integrated)) {
        this.loudness = { integrated, truePeak: Number.isFinite(truePeak) ? truePeak : 0 };
        log.debug(`Volume mesuré pour « ${this.label} » : ${integrated} LUFS, crête ${truePeak} dBTP`);
      }
    })().catch((err) => log.debug('Analyse du volume impossible :', err.message));
    return this.analysis;
  }

  dispose() {
    this.generation++;
    this.preparing = null;
    this.analysis = null;
    const state = this.download;
    if (!state) return;
    this.download = null;
    if (state.proc.exitCode === null && !state.proc.killed) state.proc.kill();
    state.chunks = [];
    state.ended = true;
    state.wake();
  }
}
