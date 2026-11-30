import { isSpotify, resolveSpotify } from './sources/spotify.js';
import { inspectUrl, searchYoutube } from './sources/ytdlp.js';
import { Track } from './track.js';
import { UserError } from './log.js';

const YOUTUBE_VIDEO_RE =
  /^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?(?:\S*&)?v=|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i;

/** Titre d'une vidéo YouTube via oEmbed (instantané, contrairement à yt-dlp). */
async function youtubeTitle(url) {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    return (await res.json())?.title ?? null;
  } catch {
    return null;
  }
}

/**
 * Transforme ce qu'a tapé l'utilisateur en morceaux à mettre dans la file.
 * - lien Spotify (titre, album, playlist, artiste) → titre + artiste, son cherché sur YouTube Music
 * - lien YouTube / SoundCloud / autre site géré par yt-dlp → lu directement
 * - texte libre → première vidéo trouvée sur YouTube
 * @returns {Promise<{ tracks: Track[], playlistName: string|null, total: number, source: string }>}
 */
export async function resolveQuery(input, requestedBy, maxTracks) {
  const query = input.trim().replace(/^<(.+)>$/, '$1');
  if (!query) throw new UserError('Donne un lien ou des mots-clés après la commande.');

  if (isSpotify(query)) {
    const result = await resolveSpotify(query, maxTracks);
    const tracks = result.tracks.map(
      (t) =>
        new Track({
          title: t.title,
          artist: t.artist,
          durationSec: t.durationSec,
          query: `${t.artist} ${t.title}`,
          requestedBy,
        }),
    );
    return {
      tracks,
      playlistName: result.kind === 'track' ? null : result.name,
      total: result.total,
      source: 'Spotify',
      truncatedBySpotify: Boolean(result.truncatedBySpotify),
    };
  }

  const video = query.match(YOUTUBE_VIDEO_RE);
  if (video) {
    const url = `https://www.youtube.com/watch?v=${video[1]}`;
    const title = await youtubeTitle(url);
    if (title) return { tracks: [new Track({ title, url, requestedBy })], playlistName: null, total: 1, source: 'YouTube' };
    // sinon (vidéo privée, oEmbed indisponible…) : yt-dlp ci-dessous donnera l'explication
  }

  if (/^https?:\/\//i.test(query)) {
    const info = await inspectUrl(query, maxTracks);
    const tracks = info.entries.map(
      (e) => new Track({ title: e.title ?? e.url, url: e.url, durationSec: e.durationSec, requestedBy }),
    );
    return {
      tracks,
      playlistName: info.isPlaylist ? info.name ?? 'Playlist' : null,
      total: tracks.length,
      source: 'lien',
    };
  }

  const hit = await searchYoutube(query);
  if (!hit) throw new UserError(`Aucun résultat pour « ${query} ».`);
  return {
    tracks: [new Track({ title: hit.title ?? query, url: hit.url, durationSec: hit.durationSec, requestedBy })],
    playlistName: null,
    total: 1,
    source: 'YouTube',
  };
}
