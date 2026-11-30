import { spawn } from 'node:child_process';
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
} from '@livekit/rtc-node';
import { ApiError } from './backspace.js';
import { explainYtdlpError } from './sources/ytdlp.js';
import { UserError, durationTag, log, sleep } from './log.js';

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const FRAME_SAMPLES = 960; // 20 ms
// ffmpeg sort du PCM flottant 32 bits : le volume est appliqué avant la conversion en 16 bits,
// ce qui évite la saturation des morceaux très compressés (fréquent sur YouTube).
const BYTES_PER_SAMPLE = 4;
const FRAME_BYTES = FRAME_SAMPLES * CHANNELS * BYTES_PER_SAMPLE;
const FRAME_SECONDS = FRAME_SAMPLES / SAMPLE_RATE;
const SOURCE_QUEUE_MS = 600; // tampon côté LiveKit (latence de pause / skip)

// Normalisation du volume. L'appli Backspace ajoute +3 dB puis un limiteur à −1 dB chez chaque
// auditeur : on garde les crêtes sous −4,5 dB pour que ce limiteur ne déforme jamais la musique.
const TARGET_LUFS = -16;
const PEAK_CEILING_DBTP = -4.5;
const DYNAMIC_LOUDNORM = `loudnorm=I=${TARGET_LUFS}:TP=${PEAK_CEILING_DBTP}:LRA=11`;

/** Gain fixe (dB) qui amène le morceau à TARGET_LUFS sans dépasser PEAK_CEILING_DBTP. */
function normalizationGainDb({ integrated, truePeak }) {
  const gain = Math.min(TARGET_LUFS - integrated, PEAK_CEILING_DBTP - truePeak);
  return Math.max(-30, Math.min(12, gain));
}

/**
 * Lecteur unique : Backspace n'autorise qu'un salon vocal à la fois par compte,
 * donc le bot joue dans un seul salon à la fois.
 */
export class Player {
  constructor(client, config) {
    this.client = client;
    this.config = config;
    this.queue = [];
    this.current = null;
    this.voiceChannelId = null;
    this.textChannelId = null;
    this.room = null;
    this.source = null;
    this.ffmpeg = null;
    this.abort = null;
    this.connecting = null;
    this.playing = false;
    this.leaving = false;
    this.paused = false;
    this.resumeWaiters = [];
    this.skipRequested = false;
    this.positionSec = 0;
    this.loop = 'off'; // off | track | queue
    this.trackGain = 1; // gain de normalisation du titre en cours
    this.normalization = 'désactivée'; // description pour !son
    this.idleTimer = null;
    this.aloneTimer = null;
    this.setVolume(config.defaultVolume);
  }

  say(text) {
    if (this.textChannelId) this.client.sendMessage(this.textChannelId, text);
  }

  // ─── Connexion au vocal ─────────────────────────────────────────────────

  /** Rejoint (ou change de) salon vocal. */
  async join(channelId) {
    if (this.voiceChannelId === channelId && this.room) return;
    if (this.connecting) {
      await this.connecting.catch(() => {});
      if (this.voiceChannelId === channelId && this.room) return;
    }
    const wasConnected = Boolean(this.room);
    this.connecting = this.connectRoom(channelId);
    try {
      await this.connecting;
    } catch (err) {
      if (!wasConnected) this.client.leaveVoice();
      if (err instanceof ApiError && err.code === 'voice_connect_forbidden') {
        throw new UserError('je n’ai pas la permission de rejoindre ce salon vocal.');
      }
      if (err instanceof ApiError && err.code === 'voice_disabled') {
        throw new UserError('le vocal est désactivé sur ce serveur Backspace.');
      }
      if (err instanceof UserError) throw err;
      log.error('Connexion au vocal impossible :', err);
      throw new UserError(`connexion au vocal impossible (${String(err.message).slice(0, 150)}).`);
    } finally {
      this.connecting = null;
    }
    this.checkAlone();
  }

  async connectRoom(channelId) {
    const { token, url } = await this.client.joinVoice(channelId);
    if (!url) throw new UserError('le serveur Backspace n’a pas de vocal (LiveKit) configuré.');

    const room = new Room();
    await room.connect(url, token, { autoSubscribe: false, dynacast: false });
    const source = new AudioSource(SAMPLE_RATE, CHANNELS, SOURCE_QUEUE_MS);
    const track = LocalAudioTrack.createAudioTrack('musique', source);
    // Backspace n'autorise que les sources "micro" / "caméra" / "partage d'écran" : la musique passe par le micro.
    // Sans audioEncoding, LiveKit utilise un débit prévu pour la voix : trop faible pour de la musique.
    const options = new TrackPublishOptions({
      source: TrackSource.SOURCE_MICROPHONE,
      dtx: false, // pas de coupure pendant les passages calmes
      red: false,
      audioEncoding: { maxBitrate: BigInt(this.config.audioBitrateKbps * 1000) },
    });
    await room.localParticipant.publishTrack(track, options);
    room.on(RoomEvent.Disconnected, (reason) => this.onRoomDisconnected(room, reason));

    const oldRoom = this.room;
    const oldSource = this.source;
    this.room = room;
    this.source = source;
    this.voiceChannelId = channelId;
    if (oldRoom) await oldRoom.disconnect().catch(() => {});
    if (oldSource) await oldSource.close().catch(() => {});
    log.info(`Connecté au salon vocal ${this.client.channels.get(channelId)?.name ?? channelId}.`);
  }

  async onRoomDisconnected(room, reason) {
    if (room !== this.room || this.leaving || !this.voiceChannelId) return;
    log.warn('Connexion LiveKit perdue, reconnexion…', reason);
    const channelId = this.voiceChannelId;
    this.room = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await sleep(2000 * attempt);
      if (this.voiceChannelId !== channelId || this.room) return;
      try {
        await this.connectRoom(channelId);
        log.info('Reconnecté au vocal.');
        return;
      } catch (err) {
        log.warn(`Reconnexion au vocal ratée (essai ${attempt}/3) :`, err.message);
      }
    }
    await this.leave({ message: '🔌 J’ai perdu la connexion au vocal, désolé !' });
  }

  /** À appeler quand le WebSocket Backspace se reconnecte : on reprend notre place dans le salon. */
  onClientReady() {
    if (this.voiceChannelId) this.client.send({ type: 'voice_join', channelId: this.voiceChannelId });
    this.checkAlone();
  }

  async onMoved(newChannelId) {
    if (!this.voiceChannelId || newChannelId === this.voiceChannelId) return;
    try {
      await this.join(newChannelId);
    } catch (err) {
      await this.leave({ message: `🔌 On m’a déplacé mais je n’arrive pas à suivre : ${err.message}` });
    }
  }

  async onKicked(reason) {
    if (!this.voiceChannelId) return;
    log.warn('Le serveur a retiré le bot du vocal :', reason ?? '(sans raison)');
    await this.leave({ message: '🔌 On m’a déconnecté du vocal.', notifyServer: false });
  }

  // ─── File d'attente ─────────────────────────────────────────────────────

  get isBusy() {
    return Boolean(this.current) || this.queue.length > 0;
  }

  enqueue(tracks, textChannelId) {
    this.textChannelId = textChannelId;
    const free = this.config.maxQueueSize - this.queue.length;
    const accepted = tracks.slice(0, Math.max(0, free));
    this.queue.push(...accepted);
    if (accepted.length) {
      this.clearIdleTimer();
      if (!this.playing) this.runLoop();
      else this.prefetchNext();
    }
    return accepted.length;
  }

  /** Prépare le titre suivant pendant la lecture : téléchargement + mesure du volume. */
  prefetchNext() {
    const next = this.queue[0];
    if (!next || next.preparing) return;
    next
      .prepare()
      .then(() => {
        if (this.config.normalizeVolume) next.analyzeLoudness(this.config.ffmpegPath);
      })
      .catch(() => {});
  }

  async runLoop() {
    if (this.playing) return;
    this.playing = true;
    try {
      while (this.queue.length > 0 && this.voiceChannelId) {
        const track = this.queue.shift();
        this.current = track;
        this.positionSec = 0;
        this.skipRequested = false;
        this.paused = false;
        const abort = new AbortController();
        this.abort = abort;
        let failed = false;
        try {
          this.say(`▶️ **${track.label}**${durationTag(track.durationSec)} · demandé par ${track.requestedBy}`);
          await track.prepare();
          if (abort.signal.aborted) continue;
          if (!track.download) await track.prepare(); // a été annulé entre-temps : on relance
          this.prefetchNext();
          await this.stream(track, abort.signal);
        } catch (err) {
          failed = true;
          if (!(err instanceof UserError)) log.error(`Lecture de « ${track.label} » impossible :`, err);
          if (this.voiceChannelId) {
            const why = err instanceof UserError ? err.message : 'erreur interne (voir la console du bot).';
            this.say(`⚠️ Impossible de lire **${track.label}** : ${why} Je passe au suivant.`);
          }
        } finally {
          track.dispose();
          this.current = null;
        }
        if (!this.voiceChannelId || failed) continue;
        if (this.loop === 'track' && !this.skipRequested) this.queue.unshift(track.clone());
        else if (this.loop === 'queue') this.queue.push(track.clone());
      }
    } finally {
      this.playing = false;
      this.current = null;
      if (this.voiceChannelId && !this.leaving) {
        this.say(`✅ File terminée. Ajoute d’autres titres avec \`${this.config.prefix}play\`.`);
        this.startIdleTimer();
      }
    }
  }

  async stream(track, signal) {
    const download = track.download;

    // Normalisation : gain fixe si le volume du titre a été mesuré pendant le titre précédent
    // (transparent), sinon normalisation dynamique de ffmpeg (premier titre, titre passé trop vite).
    let filters = [];
    this.trackGain = 1;
    this.normalization = 'désactivée';
    if (this.config.normalizeVolume) {
      if (download.complete && track.analysis) await Promise.race([track.analysis, sleep(3000)]);
      if (track.loudness) {
        const gainDb = normalizationGainDb(track.loudness);
        this.trackGain = 10 ** (gainDb / 20);
        this.normalization = `gain fixe ${gainDb >= 0 ? '+' : ''}${gainDb.toFixed(1)} dB (titre mesuré à ${track.loudness.integrated.toFixed(1)} LUFS)`;
      } else {
        filters = ['-af', DYNAMIC_LOUDNORM];
        this.normalization = 'dynamique (titre pas encore mesuré)';
      }
    }
    if (signal.aborted) return;

    const ffmpeg = spawn(
      this.config.ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error',
        '-i', 'pipe:0', '-vn',
        ...filters,
        '-f', 'f32le', '-ar', String(SAMPLE_RATE), '-ac', String(CHANNELS), 'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    this.ffmpeg = ffmpeg;
    let ffmpegStderr = '';
    let ffmpegSpawnError = null;
    ffmpeg.on('error', (err) => {
      ffmpegSpawnError = err;
    });
    ffmpeg.stderr.on('data', (chunk) => {
      ffmpegStderr = (ffmpegStderr + chunk).slice(-2000);
    });
    ffmpeg.stdin.on('error', () => {});
    const reader = track.createReader();
    reader.on('error', () => {});
    reader.pipe(ffmpeg.stdin);

    let frames = 0;
    let pending = null;
    try {
      for await (const chunk of ffmpeg.stdout) {
        if (signal.aborted) break;
        const buf = pending ? Buffer.concat([pending, chunk]) : chunk;
        let offset = 0;
        while (buf.length - offset >= FRAME_BYTES) {
          if (this.paused) await this.waitForResume(signal);
          if (signal.aborted) break;
          await this.pushFrame(buf, offset);
          offset += FRAME_BYTES;
          frames++;
          this.positionSec = frames * FRAME_SECONDS;
        }
        if (signal.aborted) break;
        pending = offset < buf.length ? buf.subarray(offset) : null;
      }
    } finally {
      reader.unpipe(ffmpeg.stdin);
      reader.destroy();
      if (ffmpeg.exitCode === null) ffmpeg.kill();
      if (this.ffmpeg === ffmpeg) this.ffmpeg = null;
    }

    if (signal.aborted) {
      this.source?.clearQueue();
      return;
    }
    if (ffmpegSpawnError) {
      throw new Error(`ffmpeg introuvable ("${this.config.ffmpegPath}") : ${ffmpegSpawnError.message}`);
    }
    if (frames === 0) {
      await Promise.race([download.done, sleep(5000)]);
      if (download.spawnError) throw new Error(`yt-dlp introuvable : ${download.spawnError.message}`);
      if (download.stderr.trim()) throw new UserError(explainYtdlpError(download.stderr));
      throw new UserError(`son illisible${ffmpegStderr ? ` (${ffmpegStderr.trim().split('\n').pop()})` : ''}.`);
    }
    // Laisse le tampon LiveKit se vider si c'était le dernier morceau.
    if (this.queue.length === 0) await this.source?.waitForPlayout().catch(() => {});
  }

  async pushFrame(buf, offset) {
    const data = new Int16Array(FRAME_SAMPLES * CHANNELS);
    const scale = this.gain * this.trackGain * 32767;
    for (let i = 0; i < data.length; i++) {
      const v = Math.round(buf.readFloatLE(offset + i * BYTES_PER_SAMPLE) * scale);
      data[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
    }
    const source = this.source;
    if (!source) {
      await sleep(FRAME_SECONDS * 1000); // reconnexion en cours : on garde le rythme
      return;
    }
    try {
      await source.captureFrame(new AudioFrame(data, SAMPLE_RATE, CHANNELS, FRAME_SAMPLES));
    } catch (err) {
      if (source === this.source) throw err; // sinon : la source vient d'être remplacée (changement de salon)
    }
  }

  waitForResume(signal) {
    return new Promise((resolve) => {
      this.resumeWaiters.push(resolve);
      signal.addEventListener('abort', resolve, { once: true });
    });
  }

  /** Mesure réelle du son envoyé (statistiques WebRTC sur 2 secondes). */
  async audioStats() {
    const room = this.room;
    if (!room) return null;
    const sample = async () => {
      const { publisherStats = [] } = await room.getRtcStats();
      const all = publisherStats.map((s) => s.stats).filter(Boolean);
      const outbound = all.find((s) => s.case === 'outboundRtp' && s.value.stream?.kind === 'audio');
      return { all, outbound, at: Date.now() };
    };
    const first = await sample();
    await sleep(2000);
    const second = await sample();
    const out = second.outbound?.value;
    if (!out) return null;
    const bytes = Number(out.sent?.bytesSent ?? 0n) - Number(first.outbound?.value.sent?.bytesSent ?? 0n);
    const codec = second.all.find((s) => s.case === 'codec' && s.value.rtc?.id === out.stream?.codecId)?.value.codec;
    const remote = second.all.find((s) => s.case === 'remoteInboundRtp' && s.value.stream?.kind === 'audio')?.value;
    const fmtp = codec?.sdpFmtpLine ?? '';
    return {
      kbps: (bytes * 8) / (second.at - first.at),
      targetKbps: out.outbound?.targetBitrate ? out.outbound.targetBitrate / 1000 : null,
      codec: codec?.mimeType?.replace(/^audio\//i, '') ?? '?',
      stereo: /(^|;)\s*stereo=1/.test(fmtp),
      fmtp,
      lossPct: remote?.remoteInbound?.fractionLost != null ? remote.remoteInbound.fractionLost * 100 : null,
      rttMs: remote?.remoteInbound?.roundTripTime != null ? remote.remoteInbound.roundTripTime * 1000 : null,
      jitterMs: remote?.received?.jitter != null ? remote.received.jitter * 1000 : null,
    };
  }

  // ─── Commandes ──────────────────────────────────────────────────────────

  skip() {
    if (!this.current) return false;
    this.skipRequested = true;
    this.paused = false;
    this.abort?.abort();
    this.ffmpeg?.kill();
    for (const resolve of this.resumeWaiters.splice(0)) resolve();
    return true;
  }

  pause() {
    if (!this.current || this.paused) return false;
    this.paused = true;
    return true;
  }

  resume() {
    if (!this.paused) return false;
    this.paused = false;
    for (const resolve of this.resumeWaiters.splice(0)) resolve();
    return true;
  }

  setVolume(volume) {
    this.volume = Math.min(100, Math.max(0, Math.round(volume)));
    this.gain = this.volume / 100;
  }

  shuffle() {
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
    // Le morceau pré-chargé n'est peut-être plus le prochain : on libère les autres.
    this.queue.slice(1).forEach((t) => t.dispose());
    this.prefetchNext();
  }

  remove(position) {
    const [removed] = this.queue.splice(position - 1, 1);
    removed?.dispose();
    if (position === 1) this.prefetchNext();
    return removed ?? null;
  }

  clearQueue() {
    const removed = this.queue.splice(0);
    removed.forEach((t) => t.dispose());
    return removed.length;
  }

  async leave({ message = null, notifyServer = true } = {}) {
    if (this.leaving) return;
    this.leaving = true;
    try {
      this.clearIdleTimer();
      this.clearAloneTimer();
      this.clearQueue();
      this.loop = 'off';
      this.skip();
      const { room, source, voiceChannelId } = this;
      this.room = null;
      this.source = null;
      this.voiceChannelId = null;
      if (message) this.say(message);
      if (room) await room.disconnect().catch(() => {});
      if (source) await source.close().catch(() => {});
      if (notifyServer && voiceChannelId) this.client.leaveVoice();
      if (voiceChannelId) log.info('Salon vocal quitté.');
    } finally {
      this.leaving = false;
    }
  }

  // ─── Départ automatique ─────────────────────────────────────────────────

  startIdleTimer() {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.isBusy && this.voiceChannelId) this.leave({ message: '👋 Plus rien à jouer, je quitte le vocal.' });
    }, this.config.idleLeaveSeconds * 1000);
  }

  clearIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  checkAlone() {
    if (!this.voiceChannelId) return this.clearAloneTimer();
    const alone = this.client.humansIn(this.voiceChannelId) === 0;
    if (alone && !this.aloneTimer) {
      this.aloneTimer = setTimeout(() => {
        this.aloneTimer = null;
        if (this.voiceChannelId && this.client.humansIn(this.voiceChannelId) === 0) {
          this.leave({ message: '👋 Plus personne dans le salon vocal, je m’en vais.' });
        }
      }, this.config.aloneLeaveSeconds * 1000);
    } else if (!alone) {
      this.clearAloneTimer();
    }
  }

  clearAloneTimer() {
    if (this.aloneTimer) clearTimeout(this.aloneTimer);
    this.aloneTimer = null;
  }
}
