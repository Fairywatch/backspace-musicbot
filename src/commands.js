import { resolveQuery } from './resolve.js';
import { UserError, durationTag, formatDuration, log } from './log.js';

// nom tapé → méthode
const ALIASES = {
  play: 'play', p: 'play', jouer: 'play', joue: 'play',
  skip: 'skip', s: 'skip', next: 'skip', suivant: 'skip', passer: 'skip',
  stop: 'stop', leave: 'stop', quitter: 'stop', deco: 'stop', dc: 'stop',
  pause: 'pause',
  resume: 'resume', reprendre: 'resume', unpause: 'resume',
  queue: 'queue', q: 'queue', file: 'queue', liste: 'queue',
  np: 'nowPlaying', nowplaying: 'nowPlaying', now: 'nowPlaying', encours: 'nowPlaying',
  volume: 'volume', vol: 'volume', v: 'volume',
  shuffle: 'shuffle', melanger: 'shuffle', mélanger: 'shuffle', aleatoire: 'shuffle',
  loop: 'loop', boucle: 'loop', repeat: 'loop', repeter: 'loop',
  remove: 'remove', rm: 'remove', retirer: 'remove', supprimer: 'remove',
  clear: 'clear', vider: 'clear',
  son: 'sound', stats: 'sound', qualite: 'sound', qualité: 'sound', audio: 'sound',
  help: 'help', aide: 'help', h: 'help', commandes: 'help',
};

const LOOP_NAMES = { off: 'désactivée', track: 'titre en cours', queue: 'toute la file' };
const LOOP_INPUT = {
  off: 'off', non: 'off', aucun: 'off', desactiver: 'off', désactiver: 'off', '0': 'off',
  track: 'track', titre: 'track', morceau: 'track', song: 'track', un: 'track', '1': 'track',
  queue: 'queue', file: 'queue', tout: 'queue', all: 'queue', playlist: 'queue',
};

export class Commands {
  constructor(client, player, config) {
    this.client = client;
    this.player = player;
    this.config = config;
  }

  async handle(message) {
    if (!message?.content || message.type === 'system') return;
    const authorId = message.userId ?? message.user?.id;
    if (!authorId || authorId === this.client.user?.id) return;

    const { prefix } = this.config;
    const content = message.content.trim();
    if (!content.startsWith(prefix)) return;
    const body = content.slice(prefix.length).trim();
    const name = body.split(/\s+/, 1)[0] ?? '';
    if (!Object.hasOwn(ALIASES, name.toLowerCase())) return;
    const method = ALIASES[name.toLowerCase()];
    const args = body.slice(name.length).trim();

    const channel = await this.client.getChannel(message.channelId);
    if (!channel) return;
    const allowed = this.config.commandChannels;
    if (allowed.length && !allowed.includes(channel.name.toLowerCase()) && !allowed.includes(channel.id.toLowerCase())) {
      return;
    }

    const ctx = {
      message,
      authorId,
      author: message.user?.displayName || message.user?.username || 'quelqu’un',
      reply: (text) => this.client.sendMessage(message.channelId, text),
    };
    log.info(`${ctx.author} → ${prefix}${name} ${args}`.trim());
    try {
      await this[method](ctx, args);
    } catch (err) {
      if (err instanceof UserError) {
        ctx.reply(`⚠️ ${err.message.charAt(0).toUpperCase()}${err.message.slice(1)}`);
      } else {
        log.error(`Erreur sur la commande ${name} :`, err);
        ctx.reply('⚠️ Oups, une erreur interne est survenue (détails dans la console du bot).');
      }
    }
  }

  /** Les commandes de contrôle exigent d'être dans le même salon vocal que le bot. */
  requireSameVoice(ctx) {
    if (!this.player.voiceChannelId) throw new UserError('je ne suis dans aucun salon vocal.');
    if (this.client.userVoiceChannel(ctx.authorId) !== this.player.voiceChannelId) {
      throw new UserError(`rejoins le salon vocal **${this.voiceName()}** pour contrôler la musique.`);
    }
  }

  voiceName() {
    return this.client.channels.get(this.player.voiceChannelId)?.name ?? 'du bot';
  }

  // ─── Commandes ──────────────────────────────────────────────────────────

  async play(ctx, args) {
    const p = this.config.prefix;
    if (!args) throw new UserError(`utilise \`${p}play <lien Spotify / YouTube ou recherche>\`.`);

    const voiceChannelId = this.client.userVoiceChannel(ctx.authorId);
    if (!voiceChannelId) throw new UserError('rejoins d’abord un salon vocal, puis relance la commande.');
    if (this.player.voiceChannelId && this.player.voiceChannelId !== voiceChannelId && this.player.isBusy) {
      throw new UserError(`je joue déjà dans **${this.voiceName()}**. Rejoins-moi là-bas, ou fais \`${p}stop\` d’abord.`);
    }

    const result = await resolveQuery(args, ctx.author, this.config.maxPlaylistTracks);
    await this.player.join(voiceChannelId);

    const free = this.config.maxQueueSize - this.player.queue.length;
    const count = Math.min(free, result.tracks.length);
    if (count <= 0) throw new UserError(`la file d’attente est pleine (${this.config.maxQueueSize} titres maximum).`);

    // On répond avant d'ajouter à la file, pour que ce message passe avant l'annonce « ▶️ » du lecteur.
    if (result.playlistName || result.tracks.length > 1) {
      let text = `📃 **${result.playlistName ?? 'Playlist'}** (${result.source}) : ${count} titre${count > 1 ? 's' : ''} ajouté${count > 1 ? 's' : ''} à la file.`;
      if (result.total > count) text += ` (${result.total - count} non ajouté${result.total - count > 1 ? 's' : ''} : limite atteinte)`;
      if (result.truncatedBySpotify) text += '\nℹ️ Spotify ne donne que les 100 premiers titres d’une playlist.';
      ctx.reply(text);
    } else if (this.player.isBusy) {
      const t = result.tracks[0];
      ctx.reply(`➕ Ajouté en position ${this.player.queue.length + 1} : **${t.label}**${durationTag(t.durationSec)}`);
    }
    // Sinon le lecteur annonce lui-même « ▶️ … » au démarrage.
    this.player.enqueue(result.tracks, ctx.message.channelId);
  }

  async skip(ctx) {
    this.requireSameVoice(ctx);
    const current = this.player.current;
    if (!current || !this.player.skip()) throw new UserError('rien n’est en cours de lecture.');
    ctx.reply(`⏭️ **${current.label}** passé.`);
  }

  async stop(ctx) {
    this.requireSameVoice(ctx);
    await this.player.leave({ message: '⏹️ Musique arrêtée et file vidée. À plus !' });
  }

  async pause(ctx) {
    this.requireSameVoice(ctx);
    if (!this.player.pause()) throw new UserError('rien à mettre en pause.');
    ctx.reply(`⏸️ En pause. \`${this.config.prefix}resume\` pour reprendre.`);
  }

  async resume(ctx) {
    this.requireSameVoice(ctx);
    if (!this.player.resume()) throw new UserError('la musique n’est pas en pause.');
    ctx.reply('▶️ C’est reparti !');
  }

  async queue(ctx, args) {
    const { current, queue } = this.player;
    if (!current && queue.length === 0) {
      ctx.reply(`📭 La file est vide. Lance un titre avec \`${this.config.prefix}play\`.`);
      return;
    }
    const perPage = 10;
    const pages = Math.max(1, Math.ceil(queue.length / perPage));
    const page = Math.min(pages, Math.max(1, Number.parseInt(args, 10) || 1));
    const lines = [];
    if (current) lines.push(`🎶 **En cours :** ${this.describeCurrent()}`);
    if (queue.length) {
      lines.push('', `**File d’attente** (${queue.length} titre${queue.length > 1 ? 's' : ''}) :`);
      queue.slice((page - 1) * perPage, page * perPage).forEach((t, i) => {
        lines.push(`${(page - 1) * perPage + i + 1}. ${t.label}${durationTag(t.durationSec)} · ${t.requestedBy}`);
      });
      if (pages > 1) lines.push(`Page ${page}/${pages} · \`${this.config.prefix}queue ${page < pages ? page + 1 : 1}\``);
    }
    lines.push('', `🔁 Boucle : ${LOOP_NAMES[this.player.loop]} · 🔊 Volume : ${this.player.volume} %`);
    ctx.reply(lines.join('\n'));
  }

  describeCurrent() {
    const { current, positionSec, paused } = this.player;
    const time = current.durationSec
      ? `${formatDuration(positionSec)} / ${formatDuration(current.durationSec)}`
      : formatDuration(positionSec);
    return `**${current.label}** \`${time}\`${paused ? ' ⏸️' : ''} · ${current.requestedBy}`;
  }

  async nowPlaying(ctx) {
    if (!this.player.current) throw new UserError('rien n’est en cours de lecture.');
    ctx.reply(`🎶 ${this.describeCurrent()}`);
  }

  async volume(ctx, args) {
    if (!args) {
      ctx.reply(`🔊 Volume : ${this.player.volume} %`);
      return;
    }
    this.requireSameVoice(ctx);
    const value = Number.parseInt(args.replace('%', ''), 10);
    if (!Number.isFinite(value) || value < 0 || value > 100) throw new UserError('le volume doit être entre 0 et 100.');
    this.player.setVolume(value);
    ctx.reply(`🔊 Volume réglé à ${this.player.volume} %`);
  }

  async shuffle(ctx) {
    this.requireSameVoice(ctx);
    if (this.player.queue.length < 2) throw new UserError('il faut au moins 2 titres dans la file pour mélanger.');
    this.player.shuffle();
    ctx.reply(`🔀 File mélangée (${this.player.queue.length} titres).`);
  }

  async loop(ctx, args) {
    this.requireSameVoice(ctx);
    let mode;
    if (args) {
      if (!Object.hasOwn(LOOP_INPUT, args.toLowerCase())) throw new UserError('choisis `off`, `titre` ou `file`.');
      mode = LOOP_INPUT[args.toLowerCase()];
    } else {
      mode = { off: 'track', track: 'queue', queue: 'off' }[this.player.loop];
    }
    this.player.loop = mode;
    ctx.reply(`🔁 Boucle : ${LOOP_NAMES[mode]}.`);
  }

  async remove(ctx, args) {
    this.requireSameVoice(ctx);
    const position = Number.parseInt(args, 10);
    if (!Number.isFinite(position) || position < 1 || position > this.player.queue.length) {
      throw new UserError(`donne un numéro entre 1 et ${this.player.queue.length} (voir \`${this.config.prefix}queue\`).`);
    }
    const removed = this.player.remove(position);
    ctx.reply(`🗑️ Retiré : **${removed.label}**`);
  }

  async clear(ctx) {
    this.requireSameVoice(ctx);
    const count = this.player.clearQueue();
    ctx.reply(count ? `🧹 File vidée (${count} titre${count > 1 ? 's' : ''} retiré${count > 1 ? 's' : ''}).` : '📭 La file était déjà vide.');
  }

  async sound(ctx) {
    if (!this.player.room) throw new UserError('je ne suis dans aucun salon vocal.');
    if (!this.player.current || this.player.paused) throw new UserError('lance un titre (sans pause) pour que je puisse mesurer le son.');
    const s = await this.player.audioStats();
    if (!s) throw new UserError('mesure impossible pour le moment, réessaie dans quelques secondes.');
    const fmt = (n, digits = 0) => (n == null ? '?' : n.toFixed(digits).replace('.', ','));
    ctx.reply(
      [
        '🔊 **Qualité du son envoyé**',
        `Codec : ${s.codec} · ${s.stereo ? 'stéréo ✅' : 'mono'}`,
        `Débit réel : ${fmt(s.kbps)} kbps (cible ${fmt(s.targetKbps)} kbps · max réglé ${this.config.audioBitrateKbps} kbps)`,
        `Réseau : pertes ${fmt(s.lossPct, 1)} % · latence ${fmt(s.rttMs)} ms · gigue ${fmt(s.jitterMs)} ms`,
        `Normalisation : ${this.player.normalization} · volume ${this.player.volume} %`,
        s.fmtp ? `\`${s.fmtp}\`` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  async help(ctx) {
    const p = this.config.prefix;
    ctx.reply(
      [
        '🎵 **Bot musique — commandes**',
        `\`${p}play <lien ou recherche>\` — joue un titre, un album ou une playlist (Spotify, YouTube, SoundCloud…) ou cherche sur YouTube`,
        `\`${p}skip\` — passe au titre suivant`,
        `\`${p}pause\` / \`${p}resume\` — pause / reprise`,
        `\`${p}queue\` — file d’attente · \`${p}np\` — titre en cours`,
        `\`${p}volume <0-100>\` — règle le volume`,
        `\`${p}shuffle\` — mélange la file`,
        `\`${p}loop [off|titre|file]\` — répète le titre ou toute la file`,
        `\`${p}remove <n°>\` — retire un titre · \`${p}clear\` — vide la file`,
        `\`${p}stop\` — arrête tout et quitte le vocal`,
        `\`${p}son\` — mesure la qualité du son envoyé`,
        '',
        'Il faut être dans un salon vocal pour lancer de la musique.',
      ].join('\n'),
    );
  }
}
