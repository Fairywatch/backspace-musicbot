// npm run setup -- <lien(s) d'invitation>
//   • lien d'invitation du SERVEUR (…/register?invite=XXXX) → crée le compte du bot (BOT_USERNAME / BOT_PASSWORD)
//   • lien d'invitation d'un ESPACE (…/join/XXXX)          → fait rejoindre cet espace au bot
import { loadConfig } from './config.js';
import { ApiError, BackspaceClient } from './backspace.js';

const links = process.argv.slice(2);
if (links.length === 0) {
  console.log(`
Utilisation :
  npm run setup -- "<lien d'invitation du serveur>"   (crée le compte du bot)
  npm run setup -- "<lien d'invitation de l'espace>"  (le bot rejoint l'espace)
Tu peux donner les deux liens d'un coup.
`);
  process.exit(1);
}

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`❌ ${err.message}`);
  process.exit(1);
}
const client = new BackspaceClient(config);

async function register(inviteToken) {
  if (!/^[a-z0-9_]{3,32}$/.test(config.username)) {
    throw new Error('BOT_USERNAME doit faire 3 à 32 caractères : lettres minuscules, chiffres ou _.');
  }
  if (config.password.length < 8) throw new Error('BOT_PASSWORD doit faire au moins 8 caractères.');
  const res = await fetch(`${config.backspaceUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: config.username,
      password: config.password,
      displayName: process.env.BOT_DISPLAY_NAME?.trim() || 'Bot musique',
      inviteToken,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`création du compte refusée (${res.status}) : ${data?.error ?? res.statusText}`);
  console.log(`✅ Compte « ${data.user.username} » créé sur ${config.backspaceUrl}.`);
}

async function joinSpace(inviteCode) {
  if (!client.token) await client.login();
  try {
    const data = await client.api('POST', '/spaces/join', { inviteCode });
    const name = data?.space?.name ?? data?.name;
    console.log(`✅ Le bot a rejoint l’espace${name ? ` « ${name} »` : ''}.`);
    return;
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    if (err.code === 'already_member') {
      console.log('✅ Le bot est déjà membre de cet espace.');
      return;
    }
    if (err.code === 'join_request_pending') {
      console.log('⏳ Le bot a déjà demandé à rejoindre cet espace : accepte sa demande dans Backspace (gestion de l’espace → demandes d’adhésion).');
      return;
    }
    if (err.code === 'join_request_required' && err.details?.spaceId) {
      await client.api('POST', `/spaces/${err.details.spaceId}/request-join`, { message: 'Bot musique (!play)' });
      console.log('📨 Cet espace fonctionne sur demande : le bot a envoyé une demande d’adhésion.');
      console.log('   → Avec ton compte, accepte la demande de « ' + config.username + ' » dans Backspace (gestion de l’espace → demandes d’adhésion),');
      console.log('     puis relance « npm run check ».');
      return;
    }
    if (err.code === 'invite_not_found') {
      throw new Error('lien d’invitation invalide ou expiré. As-tu bien collé le vrai lien (et pas « xxxx ») ? Sinon, recrée une invitation.');
    }
    if (err.code === 'user_banned') throw new Error('le compte du bot est banni de cet espace : un admin doit le débannir.');
    throw err;
  }
}

let failed = false;
for (const link of links) {
  try {
    const invite = link.match(/[?&]invite=([A-Za-z0-9_-]{22})/);
    const join = link.match(/\/join\/([^/?#@\s]+)/);
    if (invite) await register(invite[1]);
    else if (join) await joinSpace(decodeURIComponent(join[1]));
    else if (/^[A-Za-z0-9_-]+$/.test(link)) await joinSpace(link);
    else throw new Error(`lien non reconnu : ${link}`);
  } catch (err) {
    failed = true;
    console.error(`❌ ${err.message}`);
  }
}
process.exitCode = failed ? 1 : 0;
