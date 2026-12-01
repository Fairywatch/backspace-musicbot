// npm run check : vérifie l'installation et la configuration sans lancer le bot.
import { spawnSync } from 'node:child_process';
import { loadConfig } from './config.js';
import { BackspaceClient } from './backspace.js';
import { configureYtdlp, ytdlpVersion } from './sources/ytdlp.js';
import { resolveSpotify } from './sources/spotify.js';

let failures = 0;
const ok = (msg) => console.log(`  ✅ ${msg}`);
const ko = (msg) => {
  failures++;
  console.log(`  ❌ ${msg}`);
};

console.log('\n1. Configuration (.env)');
let config;
try {
  config = loadConfig();
  ok(`Serveur : ${config.backspaceUrl} · compte du bot : ${config.username} · préfixe : ${config.prefix}`);
} catch (err) {
  ko(err.message);
  process.exit(1);
}

console.log('\n2. Outils');
const cookies = configureYtdlp(config.ytdlpPath, config.ytdlpExtraArgs, config.cookiesFile);
if (cookies?.ok) ok(cookies.message);
else if (cookies) ko(cookies.message);
try {
  ok(`yt-dlp ${await ytdlpVersion()}`);
} catch (err) {
  ko(err.message);
}
const ff = spawnSync(config.ffmpegPath, ['-version'], { encoding: 'utf8', windowsHide: true });
if (ff.error) ko(`ffmpeg introuvable ("${config.ffmpegPath}")`);
else ok(ff.stdout.split('\n')[0].trim());

console.log('\n3. Spotify (lecture des liens publics)');
try {
  const r = await resolveSpotify('https://open.spotify.com/track/0DiWol3AO6WpXZgp0goxAV', 1);
  ok(`Lien de test lu : ${r.tracks[0].artist} – ${r.tracks[0].title}`);
} catch (err) {
  ko(`Spotify : ${err.message}`);
}

console.log('\n4. Compte Backspace');
const client = new BackspaceClient(config);
try {
  const user = await client.login();
  ok(`Connecté en tant que « ${user.username} »`);
  const spaces = await client.listSpaces();
  if (spaces.length === 0) ko('Le bot n’est membre d’aucun espace : invite-le dans ton espace Backspace.');
  let voiceChannelId = null;
  for (const space of spaces) {
    await client.refreshSpace(space.id);
    const channels = [...client.channels.values()].filter((c) => c.spaceId === space.id);
    const voice = channels.filter((c) => c.type === 'voice');
    const text = channels.filter((c) => c.type === 'text');
    ok(`Espace « ${space.name} » : ${text.length} salon(s) texte, ${voice.length} salon(s) vocal(aux) (${voice.map((c) => c.name).join(', ') || 'aucun'})`);
    voiceChannelId ??= voice[0]?.id ?? null;
  }

  console.log('\n5. Vocal (LiveKit)');
  if (!voiceChannelId) {
    ko('Aucun salon vocal visible par le bot.');
  } else {
    const { url } = await client.api('POST', '/livekit/token', { channelId: voiceChannelId });
    if (!url) {
      ko('Le serveur ne renvoie pas d’adresse LiveKit : le vocal n’est pas configuré.');
    } else {
      const httpUrl = url.replace(/^ws/i, 'http');
      const res = await fetch(httpUrl, { signal: AbortSignal.timeout(10_000) }).catch((err) => err);
      if (res instanceof Error) ko(`Serveur LiveKit ${url} injoignable : ${res.message}`);
      else ok(`Serveur LiveKit joignable : ${url}`);
    }
  }
} catch (err) {
  ko(err.message);
}

console.log(failures ? `\n${failures} problème(s) à corriger.\n` : '\nTout est bon : lance le bot avec « npm start ».\n');
process.exitCode = failures ? 1 : 0;
