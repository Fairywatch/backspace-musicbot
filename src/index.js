import { spawnSync } from 'node:child_process';
import { dispose } from '@livekit/rtc-node';
import { loadConfig } from './config.js';
import { ApiError, BackspaceClient } from './backspace.js';
import { Player } from './player.js';
import { Commands } from './commands.js';
import { configureYtdlp, ytdlpVersion } from './sources/ytdlp.js';
import { log, sleep } from './log.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  log.error(err.message);
  process.exit(1);
}

// ─── Vérification des outils ───────────────────────────────────────────────
const cookies = configureYtdlp(config.ytdlpPath, config.ytdlpExtraArgs, config.cookiesFile);
if (cookies?.ok) log.info(cookies.message);
else if (cookies) log.warn(cookies.message);
try {
  log.info(`yt-dlp ${await ytdlpVersion()}`);
} catch (err) {
  log.error(err.message);
  process.exit(1);
}
const ffmpegCheck = spawnSync(config.ffmpegPath, ['-version'], { encoding: 'utf8', windowsHide: true });
if (ffmpegCheck.error) {
  log.error(`ffmpeg introuvable ("${config.ffmpegPath}"). Installe-le ou règle FFMPEG_PATH dans .env.`);
  process.exit(1);
}
log.info(ffmpegCheck.stdout.split('\n')[0].trim());

// ─── Bot ───────────────────────────────────────────────────────────────────
const client = new BackspaceClient(config);
const player = new Player(client, config);
const commands = new Commands(client, player, config);

client.on('ready', () => {
  const spaces = [...client.spaces.values()].map((s) => s.name);
  log.info(`Connecté à ${config.backspaceUrl} en tant que « ${client.user?.username} ».`);
  log.info(`Espaces : ${spaces.join(', ') || '(aucun : invite le bot dans ton espace !)'}`);
  log.info(`Prêt ! Tape ${config.prefix}help dans un salon texte.`);
  player.onClientReady();
});
client.on('message', (message) => commands.handle(message).catch((err) => log.error(err)));
client.on('voiceStateUpdate', () => player.checkAlone());
client.on('selfVoiceDisconnected', (event) => player.onKicked(event.reason));
client.on('selfVoiceMoved', (event) => player.onMoved(event.newChannelId));

for (let attempt = 1; ; attempt++) {
  try {
    await client.start();
    break;
  } catch (err) {
    if (err instanceof ApiError && [400, 401, 403].includes(err.status)) {
      log.error(`${err.message}\n  → Vérifie BOT_USERNAME et BOT_PASSWORD dans .env.`);
      process.exit(1);
    }
    const delay = Math.min(60, 5 * attempt);
    log.warn(`${config.backspaceUrl} : ${err.message}. Nouvel essai dans ${delay} s…`);
    await sleep(delay * 1000);
  }
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info(`Arrêt du bot (${signal})…`);
  await player.leave().catch(() => {});
  client.stop();
  await dispose().catch(() => {});
  setTimeout(() => process.exit(0), 200);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => log.error('Promesse rejetée non gérée :', err));
process.on('uncaughtException', (err) => log.error('Exception non gérée :', err));
