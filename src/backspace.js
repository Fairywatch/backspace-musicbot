import { EventEmitter } from 'node:events';
import { log, sleep } from './log.js';

const MAX_MESSAGE_LENGTH = 4000; // limite du serveur Backspace
const MESSAGE_SPACING_MS = 1100; // le serveur accepte 5 messages / 5 s

export class ApiError extends Error {
  constructor(message, status, code, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Client minimal pour une instance Backspace (https://github.com/TheZwiss/backspace).
 * Backspace n'a pas de "comptes bot" : le bot se connecte comme un utilisateur normal
 * (REST /api + WebSocket /ws), exactement comme l'application web.
 *
 * Événements émis : ready, message, voiceStateUpdate, selfVoiceDisconnected, selfVoiceMoved, disconnected
 */
export class BackspaceClient extends EventEmitter {
  constructor(config) {
    super();
    this.baseUrl = config.backspaceUrl;
    this.username = config.username;
    this.password = config.password;
    this.token = null;
    this.user = null;
    this.ws = null;
    this.stopped = false;
    this.reconnectDelay = 2000;
    this.channels = new Map(); // channelId -> { id, name, type, spaceId }
    this.spaces = new Map(); // spaceId -> { id, name }
    this.voiceStates = new Map(); // channelId -> Set<userId>
    this.lastSpaceRefresh = 0;
    this.messageChain = Promise.resolve();
    this.lastMessageAt = 0;
  }

  // ─── REST ─────────────────────────────────────────────────────────────────

  /** fetch() avec un message clair quand le serveur est injoignable. */
  async request(url, options) {
    try {
      return await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
    } catch (err) {
      const cause = err.cause?.code ?? err.cause?.message ?? err.name;
      const hint =
        cause === 'ENOTFOUND' ? 'adresse introuvable, vérifie BACKSPACE_URL'
        : cause === 'ECONNREFUSED' ? 'connexion refusée, le serveur est-il allumé ?'
        : cause === 'TimeoutError' ? 'le serveur ne répond pas'
        : cause;
      throw new Error(`serveur Backspace injoignable (${hint})`);
    }
  }

  async login() {
    const res = await this.request(`${this.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: this.username, password: this.password }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new ApiError(
        `Connexion refusée par Backspace (${res.status}) : ${data?.error ?? res.statusText}`,
        res.status,
        data?.code,
      );
    }
    this.token = data.token;
    this.user = data.user;
    return this.user;
  }

  async api(method, path, body, retryOn401 = true) {
    const res = await this.request(`${this.baseUrl}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && retryOn401) {
      await this.login();
      return this.api(method, path, body, false);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      throw new ApiError(
        `${method} ${path} → ${res.status} ${data?.code ?? ''} ${data?.error ?? text.slice(0, 200)}`.trim(),
        res.status,
        data?.code,
        data?.details,
      );
    }
    return data;
  }

  /** Envoie un message dans un salon texte (file d'envoi pour respecter la limite du serveur). */
  sendMessage(channelId, content) {
    const text = content.length > MAX_MESSAGE_LENGTH ? `${content.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : content;
    const job = this.messageChain.then(async () => {
      const wait = this.lastMessageAt + MESSAGE_SPACING_MS - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastMessageAt = Date.now();
      return this.api('POST', `/channels/${channelId}/messages`, { content: text });
    });
    this.messageChain = job.catch(() => {});
    return job.catch((err) => log.warn(`Message non envoyé dans ${channelId} :`, err.message));
  }

  // ─── WebSocket ────────────────────────────────────────────────────────────

  async start() {
    await this.login();
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.ws?.close();
  }

  connect() {
    const wsUrl = `${this.baseUrl.replace(/^http/i, 'ws')}/ws`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'auth', token: this.token }));
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      } catch {
        return;
      }
      try {
        this.handleEvent(msg);
      } catch (err) {
        log.error('Erreur en traitant un événement', msg?.type, err);
      }
    });
    ws.addEventListener('error', () => {
      /* l'événement close suit toujours */
    });
    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.emit('disconnected');
      if (this.stopped) return;
      const delay = this.reconnectDelay;
      this.reconnectDelay = Math.min(delay * 2, 60_000);
      log.warn(`Connexion WebSocket fermée (code ${event.code}). Nouvelle tentative dans ${delay / 1000} s.`);
      setTimeout(() => this.reconnect(), delay);
    });
  }

  async reconnect() {
    if (this.stopped) return;
    try {
      // Vérifie (et renouvelle si besoin) le jeton avant de rouvrir le WebSocket.
      await this.api('GET', '/users/@me');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        log.error('Le mot de passe du bot a été refusé. Vérifie BOT_PASSWORD dans .env.');
      } else {
        log.warn('Serveur Backspace injoignable :', err.message);
      }
      const delay = this.reconnectDelay;
      this.reconnectDelay = Math.min(delay * 2, 60_000);
      setTimeout(() => this.reconnect(), delay);
      return;
    }
    this.connect();
  }

  send(payload) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  handleEvent(msg) {
    switch (msg.type) {
      case 'ready':
        this.reconnectDelay = 2000;
        this.user = msg.user ?? this.user;
        this.channels.clear();
        this.spaces.clear();
        this.voiceStates.clear();
        for (const space of msg.spaces ?? []) this.loadSpace(space);
        for (const [channelId, userIds] of Object.entries(msg.voiceStates ?? {})) {
          this.voiceStates.set(channelId, new Set(userIds));
        }
        this.emit('ready');
        break;

      case 'message_created':
        if (msg.message) this.emit('message', msg.message);
        break;

      case 'voice_state_update': {
        if (msg.action === 'join') {
          for (const users of this.voiceStates.values()) users.delete(msg.userId);
          if (!this.voiceStates.has(msg.channelId)) this.voiceStates.set(msg.channelId, new Set());
          this.voiceStates.get(msg.channelId).add(msg.userId);
        } else {
          this.voiceStates.get(msg.channelId)?.delete(msg.userId);
        }
        this.emit('voiceStateUpdate', msg);
        break;
      }

      case 'space_voice_state':
        for (const channel of this.channels.values()) {
          if (channel.spaceId === msg.spaceId) this.voiceStates.delete(channel.id);
        }
        for (const [channelId, userIds] of Object.entries(msg.voiceStates ?? {})) {
          this.voiceStates.set(channelId, new Set(userIds));
        }
        this.emit('voiceStateUpdate', msg);
        break;

      case 'voice_disconnected':
        if (msg.userId === this.user?.id) this.emit('selfVoiceDisconnected', msg);
        break;

      case 'voice_moved':
        if (msg.userId === this.user?.id) this.emit('selfVoiceMoved', msg);
        break;

      case 'channel_created':
      case 'channel_updated':
        if (msg.channel) this.rememberChannel(msg.channel, msg.spaceId);
        break;

      case 'channel_deleted':
        this.channels.delete(msg.channelId);
        this.voiceStates.delete(msg.channelId);
        break;

      case 'channel_layout_updated':
        for (const channel of msg.channels ?? []) this.rememberChannel(channel, msg.spaceId);
        break;

      case 'space_updated':
        if (msg.space) this.spaces.set(msg.space.id, { id: msg.space.id, name: msg.space.name });
        break;

      case 'space_access_changed':
        this.refreshSpace(msg.spaceId).catch((err) => log.debug('refreshSpace', err.message));
        break;

      case 'error':
        log.warn(`Backspace a signalé une erreur : ${msg.message}${msg.code ? ` (${msg.code})` : ''}`);
        this.emit('serverError', msg);
        break;

      default:
        break;
    }
  }

  loadSpace(space) {
    this.spaces.set(space.id, { id: space.id, name: space.name });
    for (const channel of space.channels ?? []) this.rememberChannel(channel, space.id);
  }

  rememberChannel(channel, spaceId) {
    this.channels.set(channel.id, {
      id: channel.id,
      name: channel.name,
      type: channel.type,
      spaceId: channel.spaceId ?? spaceId,
    });
  }

  /** GET /spaces/:id renvoie l'espace "à plat" (avec channels) ; anciennes versions : { space, channels }. */
  async refreshSpace(spaceId) {
    const data = await this.api('GET', `/spaces/${spaceId}`);
    const space = data?.space ? { ...data.space, channels: data.channels ?? [] } : data;
    if (space?.id) this.loadSpace(space);
  }

  async listSpaces() {
    const data = await this.api('GET', '/spaces');
    return Array.isArray(data) ? data : data?.spaces ?? [];
  }

  /** Retrouve un salon ; recharge la liste des espaces si on ne le connaît pas encore. */
  async getChannel(channelId) {
    if (this.channels.has(channelId)) return this.channels.get(channelId);
    if (Date.now() - this.lastSpaceRefresh > 30_000) {
      this.lastSpaceRefresh = Date.now();
      try {
        for (const space of await this.listSpaces()) await this.refreshSpace(space.id);
      } catch (err) {
        log.debug('Rechargement des espaces impossible', err.message);
      }
    }
    return this.channels.get(channelId) ?? null;
  }

  // ─── Vocal ────────────────────────────────────────────────────────────────

  /** Salon vocal où se trouve un utilisateur, ou null. */
  userVoiceChannel(userId) {
    for (const [channelId, users] of this.voiceStates) {
      if (users.has(userId)) return channelId;
    }
    return null;
  }

  /** Nombre de personnes (hors bot) dans un salon vocal. */
  humansIn(channelId) {
    const users = this.voiceStates.get(channelId);
    if (!users) return 0;
    return [...users].filter((id) => id !== this.user?.id).length;
  }

  /**
   * Rejoint un salon vocal côté Backspace puis demande un jeton LiveKit.
   * @returns {Promise<{ token: string, url: string }>}
   */
  async joinVoice(channelId) {
    this.send({ type: 'voice_join', channelId });
    return this.api('POST', '/livekit/token', { channelId });
  }

  leaveVoice() {
    this.send({ type: 'voice_leave' });
  }
}
