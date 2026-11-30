import { UserError } from '../log.js';

// Lit les infos publiques d'un lien Spotify via la page "embed" (le lecteur intégrable),
// sans clé API : marche pour les titres, albums, artistes et playlists publiques.
// Spotify ne fournit pas le son : on ne récupère que titre / artiste / durée.

const URL_RE =
  /^(?:https?:\/\/)?(?:open|play)\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(?:embed\/)?(track|album|playlist|artist)\/([A-Za-z0-9]{22})/i;
const URI_RE = /^spotify:(track|album|playlist|artist):([A-Za-z0-9]{22})$/i;
const SHORT_RE = /^(?:https?:\/\/)?(?:spotify\.link|spotify\.app\.link)\/\S+$/i;
const EMBED_MAX_TRACKS = 100;

const HEADERS = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36',
  'accept-language': 'fr-FR,fr;q=0.9,en;q=0.8',
};

export function isSpotify(input) {
  return URL_RE.test(input) || URI_RE.test(input) || SHORT_RE.test(input);
}

async function expandShortLink(input) {
  const url = /^https?:\/\//i.test(input) ? input : `https://${input}`;
  const res = await fetch(url, { headers: HEADERS, redirect: 'follow' });
  if (URL_RE.test(res.url)) return res.url;
  const html = await res.text();
  const found = html.match(/https:\/\/open\.spotify\.com\/(?:track|album|playlist|artist)\/[A-Za-z0-9]{22}/);
  if (!found) throw new UserError('Impossible d’ouvrir ce lien Spotify raccourci. Colle le lien complet (open.spotify.com/…).');
  return found[0];
}

async function fetchEntity(type, id) {
  const res = await fetch(`https://open.spotify.com/embed/${type}/${id}`, { headers: HEADERS });
  if (res.status === 404) throw new UserError('Contenu Spotify introuvable (playlist privée ou lien supprimé ?).');
  if (!res.ok) throw new Error(`Spotify a répondu ${res.status}`);
  const html = await res.text();
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!match) throw new Error('Format de page Spotify inattendu (Spotify a peut-être changé son site).');
  const entity = JSON.parse(match[1])?.props?.pageProps?.state?.data?.entity;
  if (!entity) throw new UserError('Contenu Spotify introuvable (playlist privée ou lien supprimé ?).');
  return entity;
}

const cleanArtists = (text) => (text ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

/**
 * @returns {Promise<{ kind: string, name: string|null, tracks: {title: string, artist: string, durationSec: number|null}[], total: number }>}
 */
export async function resolveSpotify(input, maxTracks) {
  let target = input.trim();
  if (SHORT_RE.test(target)) target = await expandShortLink(target);
  const match = target.match(URL_RE) ?? target.match(URI_RE);
  if (!match) throw new UserError('Lien Spotify non reconnu.');
  const kind = match[1].toLowerCase();
  const entity = await fetchEntity(kind, match[2]);

  if (kind === 'track') {
    return {
      kind,
      name: null,
      total: 1,
      tracks: [
        {
          title: entity.title ?? entity.name,
          artist: cleanArtists((entity.artists ?? []).map((a) => a.name).join(', ')),
          durationSec: entity.duration ? Math.round(entity.duration / 1000) : null,
        },
      ],
    };
  }

  const all = (entity.trackList ?? [])
    .filter((t) => t.title && (t.entityType ?? 'track') === 'track')
    .map((t) => ({
      title: t.title,
      artist: cleanArtists(t.subtitle),
      durationSec: t.duration ? Math.round(t.duration / 1000) : null,
    }));
  if (all.length === 0) throw new UserError('Cette playlist / cet album Spotify ne contient aucun titre lisible.');
  return {
    kind,
    name: entity.name ?? entity.title ?? null,
    total: all.length,
    tracks: all.slice(0, maxTracks),
    // La page "embed" de Spotify ne donne jamais plus de 100 titres : au-delà, la playlist est coupée.
    truncatedBySpotify: (entity.trackList ?? []).length >= EMBED_MAX_TRACKS,
  };
}
