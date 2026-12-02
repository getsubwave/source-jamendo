// SUB/WAVE music-source plugin: Creative Commons music from Jamendo.
//
// The station needs a library it can walk to the end, and Jamendo has
// 600,000+ tracks, so the plugin keeps a CATALOGUE: up to `maxTracks` tracks
// matching the operator's tags and licences, filled in the chosen order.
// Every read answers from that catalogue; only the catalogue build, the
// health probe, similar tracks, artist bios and the audio itself call the API.
//
// Three rules shape it:
//
//   - Membership is sticky. A refresh keeps every track already in the
//     catalogue that Jamendo still serves under an allowed licence, and only
//     fills the free room with new matches. Ranking by popularity drifts
//     daily; letting it reshuffle the catalogue would prune tracks the station
//     has already tagged and analysed, then add strangers in their place.
//   - The licence filter runs here, on `license_ccurl`, never trusting a
//     server-side parameter: nothing outside the allowed licences enters the
//     catalogue, and similar tracks are answered only from inside it.
//   - Ids are Jamendo's own, typed by a letter so a song, an album and an
//     artist with the same number never share an id: t<track>, al<album>,
//     ar<artist>, and sg<artist> for an artist's singles (Jamendo singles have
//     no album).
//
// One ES module, Node built-ins only. See README.md.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const PAGE = 200; // Jamendo's max page size.
const MAX_TRACKS = 10_000;
const KEY_CHECK_MS = 10 * 60_000;
const CATALOGUE_VERSION = 1;

/** Licence aliases → the slug in a Creative Commons URL. */
export const LICENSE_SLUGS = {
  ccby: 'by',
  ccbysa: 'by-sa',
  ccbync: 'by-nc',
  ccbyncsa: 'by-nc-sa',
  ccbyncnd: 'by-nc-nd',
  ccbynd: 'by-nd',
  cc0: 'zero',
};

const FORMATS = {
  mp31: { contentType: 'audio/mpeg', suffix: 'mp3', bitRate: 96 },
  mp32: { contentType: 'audio/mpeg', suffix: 'mp3' },
  ogg: { contentType: 'audio/ogg', suffix: 'ogg' },
  flac: { contentType: 'audio/flac', suffix: 'flac' },
};

/** Image widths Jamendo serves. */
const IMAGE_SIZES = [25, 35, 50, 55, 60, 65, 70, 75, 85, 100, 130, 150, 200, 300, 400, 500, 600];

/** `http://creativecommons.org/licenses/by-nc-nd/3.0/` → `by-nc-nd`; publicdomain/zero → `zero`. */
export function licenseSlug(url) {
  const m = /creativecommons\.org\/(?:licenses|publicdomain)\/([a-z-]+)\//i.exec(String(url ?? ''));
  return m ? m[1].toLowerCase() : null;
}

/** The allowed slugs for a `licenses` setting; unknown aliases are ignored. */
export function allowedLicenses(setting) {
  return new Set(
    String(setting ?? '')
      .split(/[\s,]+/)
      .map((s) => LICENSE_SLUGS[s.trim().toLowerCase()])
      .filter(Boolean),
  );
}

/** A tag setting as Jamendo wants it: space separated. */
export function tagParam(setting) {
  return String(setting ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .join(' ');
}

// Jamendo returns HTML-encoded text ("AC&#39;s Crew").
const NAMED = { amp: 38, lt: 60, gt: 62, quot: 34, apos: 39, nbsp: 160, ndash: 8211, mdash: 8212, lsquo: 8216, rsquo: 8217, ldquo: 8220, rdquo: 8221, hellip: 8230, eacute: 233, egrave: 232, aacute: 225, agrave: 224, oacute: 243, uacute: 250, iacute: 237, ntilde: 241, ccedil: 231, ouml: 246, uuml: 252, auml: 228, szlig: 223, Eacute: 201, Ouml: 214, Uuml: 220, Auml: 196 };
export function decodeEntities(s) {
  if (s == null) return '';
  return String(s).replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED[e] != null ? String.fromCodePoint(NAMED[e]) : m;
  });
}

const stripHtml = (s) => decodeEntities(String(s ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')).trim();
const lower = (s) => String(s ?? '').toLowerCase();
const shuffle = (xs) => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const yearOf = (date) => {
  const y = Number(String(date ?? '').slice(0, 4));
  return y > 1900 && y < 3000 ? y : undefined;
};
const isoOf = (date) => (/^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? `${date}T00:00:00.000Z` : undefined);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The fields the catalogue keeps of one API track, decoded. Exported for the
 * tests; `null` for a track the licence filter refuses or that lacks an id.
 */
export function keepTrack(t, allowed) {
  if (!t || t.id == null || !/^\d+$/.test(String(t.id))) return null;
  const slug = licenseSlug(t.license_ccurl);
  if (!slug || !allowed.has(slug)) return null;
  const tags = t.musicinfo?.tags ?? {};
  const albumId = String(t.album_id ?? '');
  return {
    id: String(t.id),
    name: decodeEntities(t.name) || `Track ${t.id}`,
    duration: Number(t.duration) > 0 ? Number(t.duration) : undefined,
    artistId: String(t.artist_id ?? ''),
    artist: decodeEntities(t.artist_name) || 'Unknown Artist',
    albumId: /^\d+$/.test(albumId) && albumId !== '0' ? albumId : '',
    album: decodeEntities(t.album_name),
    position: Number(t.position) > 0 ? Number(t.position) : undefined,
    releasedate: String(t.releasedate ?? ''),
    image: String(t.album_image || t.image || ''),
    license: String(t.license_ccurl),
    genres: [...new Set((tags.genres ?? []).map((g) => decodeEntities(g).toLowerCase()).filter(Boolean))],
    vocal: t.musicinfo?.vocalinstrumental || undefined,
  };
}

/**
 * Sticky catalogue membership: the previous members Jamendo still returned
 * (`stillServed`), in their old order, then the query's new matches, up to
 * `max`. Pure, for the tests.
 */
export function mergeCatalogue(previousIds, stillServed, matches, max) {
  const out = [];
  const seen = new Set();
  for (const id of previousIds) {
    if (out.length >= max) break;
    const t = stillServed.get(id);
    if (t && !seen.has(id)) {
      out.push(t);
      seen.add(id);
    }
  }
  for (const t of matches) {
    if (out.length >= max) break;
    if (!seen.has(t.id)) {
      out.push(t);
      seen.add(t.id);
    }
  }
  return out;
}

/** Jamendo image URLs carry a `width`; ask for the smallest served size ≥ what was asked. */
export function sizedImage(url, size) {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (!u.searchParams.has('width') || !(size > 0)) return url;
    const w = IMAGE_SIZES.find((s) => s >= size) ?? IMAGE_SIZES[IMAGE_SIZES.length - 1];
    u.searchParams.set('width', String(w));
    return u.toString();
  } catch {
    return url;
  }
}

/** @type {import('@subwave/source-sdk').SourceFactory} */
export default (ctx) => {
  const clientId = String(ctx.config.clientId ?? '');
  const api = String(ctx.config.apiUrl || 'https://api.jamendo.com/v3.0').replace(/\/+$/, '');
  const tags = tagParam(ctx.config.tags);
  const fuzzytags = tagParam(ctx.config.fuzzytags);
  const order = String(ctx.config.order || 'popularity_total');
  const maxTracks = Math.min(MAX_TRACKS, Math.max(1, Math.floor(Number(ctx.config.maxTracks) || 1000)));
  const licensesSetting = String(ctx.config.licenses || 'ccby,ccbysa,ccbync,ccbyncnd');
  const allowed = allowedLicenses(licensesSetting);
  const format = FORMATS[String(ctx.config.audioFormat)] ? String(ctx.config.audioFormat) : 'mp32';
  const refreshMs = Math.max(1, Number(ctx.config.refreshHours) || 24) * 3_600_000;
  // What the catalogue was built FOR. A different query starts a new
  // catalogue rather than keeping members the operator filtered out.
  const queryKey = JSON.stringify({ tags, fuzzytags, order, licenses: [...allowed].sort() });
  const file = join(ctx.dataDir, 'catalogue.json');

  if (!allowed.size) throw new Error(`no known licence in "${licensesSetting}" (use ${Object.keys(LICENSE_SLUGS).join(', ')})`);

  // --- the API ---------------------------------------------------------------

  /** One GET. A 429/5xx is retried once, briefly: the op timeout is 25s. */
  async function call(path, params) {
    const u = new URL(`${api}/${path}/`);
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('format', 'json');
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      const res = await ctx.fetch(u);
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        await res.body?.cancel().catch(() => {});
        const after = Number(res.headers.get('retry-after'));
        await sleep(Math.min(5_000, after > 0 ? after * 1000 : 1_500));
        continue;
      }
      // Never put the URL in an error: it carries the client id.
      if (!res.ok) throw new Error(`Jamendo ${path} answered HTTP ${res.status}`);
      const body = await res.json();
      if (body?.headers?.status !== 'success') {
        throw new Error(`Jamendo ${path}: ${body?.headers?.error_message || `error ${body?.headers?.code ?? 'unknown'}`}`);
      }
      return Array.isArray(body.results) ? body.results : [];
    }
  }

  const trackParams = { audioformat: format, imagesize: 600, include: 'musicinfo' };

  /** The previous members Jamendo still serves under an allowed licence. */
  async function stillServed(ids) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += PAGE) {
      const batch = ids.slice(i, i + PAGE);
      const rows = await call('tracks', { ...trackParams, id: batch.join(' '), type: 'single albumtrack', limit: PAGE });
      for (const r of rows) {
        const t = keepTrack(r, allowed);
        if (t) out.set(t.id, t);
      }
    }
    return out;
  }

  /** The query's matches in order, enough to fill `room` after the licence filter. */
  async function matches(room, skip) {
    const out = [];
    // Bounded: a filter that refuses most of what Jamendo returns must not page forever.
    const maxPages = Math.ceil(room / PAGE) * 4 + 2;
    for (let page = 0; page < maxPages && out.length < room; page++) {
      const rows = await call('tracks', { ...trackParams, order, tags, fuzzytags, type: 'single albumtrack', limit: PAGE, offset: page * PAGE });
      for (const r of rows) {
        const t = keepTrack(r, allowed);
        if (t && !skip.has(t.id)) out.push(t);
      }
      if (rows.length < PAGE) break;
    }
    return out;
  }

  // --- the catalogue ----------------------------------------------------------

  let saved = null; // { version, queryKey, builtAt, tracks: [...] } as on disk
  let library = null; // the index built from `saved`
  let loading = null;
  let refreshing = null;
  let keyCheckedAt = 0;

  async function readSaved() {
    try {
      const s = JSON.parse(await readFile(file, 'utf8'));
      return s?.version === CATALOGUE_VERSION && Array.isArray(s.tracks) ? s : null;
    } catch {
      return null;
    }
  }

  async function build(previous) {
    const prevIds = previous?.queryKey === queryKey ? previous.tracks.map((t) => t.id) : [];
    const served = prevIds.length ? await stillServed(prevIds) : new Map();
    const kept = prevIds.filter((id) => served.has(id)).slice(0, maxTracks);
    const fresh = kept.length < maxTracks ? await matches(maxTracks - kept.length, new Set(kept)) : [];
    const tracks = mergeCatalogue(prevIds, served, fresh, maxTracks);
    if (!tracks.length) throw new Error('Jamendo returned no tracks for these tags and licences');
    const next = { version: CATALOGUE_VERSION, queryKey, builtAt: Date.now(), tracks };
    await persist(next);
    const dropped = prevIds.length - kept.length;
    ctx.log.info(`catalogue: ${tracks.length} tracks (${kept.length} kept${dropped ? `, ${dropped} gone from Jamendo` : ''}, ${tracks.length - kept.length} new)`);
    keyCheckedAt = Date.now();
    return next;
  }

  async function persist(next) {
    try {
      await mkdir(ctx.dataDir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(tmp, JSON.stringify(next));
      await rename(tmp, file);
      await writeFile(join(ctx.dataDir, 'credits.csv'), creditsCsv(next.tracks));
    } catch (err) {
      // The catalogue still serves from memory; it is rebuilt after a restart.
      ctx.log.warn(`could not save the catalogue: ${err.message}`);
    }
  }

  function use(s) {
    saved = s;
    library = indexOf(s.tracks);
    return library;
  }

  /** Stale-while-revalidate: a due refresh runs in the background and a failed one keeps the old catalogue. */
  function refreshInBackground() {
    if (refreshing) return;
    refreshing = build(saved)
      .then(use)
      .catch((err) => ctx.log.warn(`catalogue refresh failed, keeping ${saved.tracks.length} tracks: ${err.message}`))
      .finally(() => {
        refreshing = null;
      });
  }

  async function index() {
    if (!library) {
      loading ??= (async () => {
        const disk = await readSaved();
        if (disk?.queryKey === queryKey && disk.tracks.length) {
          use(disk);
          if (disk.tracks.length < maxTracks || Date.now() - disk.builtAt > refreshMs) refreshInBackground();
          return library;
        }
        return use(await build(disk));
      })().finally(() => {
        loading = null;
      });
      return loading;
    }
    if (Date.now() - saved.builtAt > refreshMs) refreshInBackground();
    return library;
  }

  /** A wrong client id must read as unhealthy, even with a catalogue on disk. */
  async function checkKey() {
    if (Date.now() - keyCheckedAt < KEY_CHECK_MS) return;
    await call('tracks', { limit: 1 });
    keyCheckedAt = Date.now();
  }

  // --- shapes -------------------------------------------------------------------

  function indexOf(tracks) {
    const songs = new Map();
    const albums = new Map();
    const artists = new Map();
    const genres = new Map();
    tracks.forEach((t, rank) => {
      const artistId = t.artistId ? `ar${t.artistId}` : 'ar0';
      const albumId = t.albumId ? `al${t.albumId}` : `sg${t.artistId || 0}`;
      const song = {
        id: `t${t.id}`,
        title: t.name,
        album: t.albumId ? t.album || t.name : 'Singles',
        albumId,
        artist: t.artist,
        artistId,
        track: t.position,
        year: yearOf(t.releasedate),
        genres: t.genres,
        coverArt: t.albumId ? albumId : `t${t.id}`,
        duration: t.duration,
        contentType: FORMATS[format].contentType,
        suffix: FORMATS[format].suffix,
        bitRate: FORMATS[format].bitRate,
        created: isoOf(t.releasedate),
      };
      songs.set(song.id, { song, image: t.image, rank, license: t.license });
      let al = albums.get(albumId);
      if (!al) {
        al = { album: { id: albumId, name: song.album, artist: t.artist, artistId, coverArt: albumId, year: song.year, created: song.created }, songs: [], image: t.image, rank };
        albums.set(albumId, al);
      }
      al.songs.push(song);
      if (!al.image && t.image) al.image = t.image;
      let ar = artists.get(artistId);
      if (!ar) {
        ar = { artist: { id: artistId, name: t.artist }, albums: [], rank };
        artists.set(artistId, ar);
      }
      if (!ar.albums.includes(al)) ar.albums.push(al);
      for (const g of t.genres) genres.set(g, (genres.get(g) ?? 0) + 1);
    });
    for (const al of albums.values()) {
      al.songs.sort((a, b) => (a.track ?? 0) - (b.track ?? 0) || a.title.localeCompare(b.title));
      al.album.songCount = al.songs.length;
      al.album.duration = al.songs.reduce((s, x) => s + (x.duration ?? 0), 0) || undefined;
      al.album.genres = [...new Set(al.songs.flatMap((s) => s.genres))];
    }
    const genreAlbums = new Map();
    for (const al of albums.values()) for (const g of al.album.genres) genreAlbums.set(g, (genreAlbums.get(g) ?? 0) + 1);
    return {
      songs,
      albums,
      artists,
      genres: [...genres].map(([name, songCount]) => ({ name, songCount, albumCount: genreAlbums.get(name) ?? 0 })).sort((a, b) => b.songCount - a.songCount),
    };
  }

  const artistOut = (ar) => ({ ...ar.artist, albumCount: ar.albums.length, coverArt: ar.albums[0]?.album.coverArt });
  const byGenre = (genre) => {
    const g = lower(genre);
    return (s) => s.genres.includes(g);
  };
  const native = (id, letter) => (id.startsWith(letter) && /^\d+$/.test(id.slice(letter.length)) ? id.slice(letter.length) : null);

  // --- ops ------------------------------------------------------------------------

  return {
    async song(id) {
      return (await index()).songs.get(id)?.song;
    },

    async album(id) {
      const al = (await index()).albums.get(id);
      return al && { album: al.album, songs: al.songs };
    },

    async artist(id) {
      const ar = (await index()).artists.get(id);
      return ar && { artist: artistOut(ar), albums: ar.albums.map((al) => al.album) };
    },

    async artists() {
      return [...(await index()).artists.values()].map(artistOut);
    },

    async genres() {
      return (await index()).genres;
    },

    async songsByGenre(genre, count, offset) {
      return [...(await index()).songs.values()].map((x) => x.song).filter(byGenre(genre)).slice(offset, offset + count);
    },

    async albumList(type, size, offset) {
      const all = [...(await index()).albums.values()];
      if (type === 'random') return shuffle(all).slice(0, size).map((al) => al.album);
      const sorted =
        type === 'newest'
          ? all.sort((a, b) => (b.album.created ?? '').localeCompare(a.album.created ?? '') || a.album.id.localeCompare(b.album.id))
          : type === 'frequent'
            ? all.sort((a, b) => a.rank - b.rank)
            : all.sort((a, b) => lower(a.album.name).localeCompare(lower(b.album.name)) || a.album.id.localeCompare(b.album.id));
      return sorted.slice(offset, offset + size).map((al) => al.album);
    },

    async randomSongs(size, filter) {
      let list = [...(await index()).songs.values()].map((x) => x.song);
      if (filter?.genre) list = list.filter(byGenre(filter.genre));
      if (filter?.fromYear) list = list.filter((s) => (s.year ?? 0) >= filter.fromYear);
      if (filter?.toYear) list = list.filter((s) => s.year !== undefined && s.year <= filter.toYear);
      return shuffle(list).slice(0, size);
    },

    async search(query, limits) {
      const lib = await index();
      const words = lower(query).split(/\s+/).filter(Boolean);
      const has = (...fields) => {
        const text = lower(fields.join(' '));
        return words.every((w) => text.includes(w));
      };
      return {
        artists: [...lib.artists.values()].filter((ar) => has(ar.artist.name)).slice(0, limits.artistCount).map(artistOut),
        albums: [...lib.albums.values()].filter((al) => has(al.album.name, al.album.artist)).slice(0, limits.albumCount).map((al) => al.album),
        songs: [...lib.songs.values()].map((x) => x.song).filter((s) => has(s.title, s.artist, s.album)).slice(0, limits.songCount),
      };
    },

    // Jamendo's file endpoint redirects to the audio; the router follows it
    // and forwards Range. Asked per play, so a stored URL never goes stale.
    async stream(id) {
      if (!(await index()).songs.has(id)) return undefined;
      const u = new URL(`${api}/tracks/file/`);
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('id', native(id, 't'));
      u.searchParams.set('audioformat', format);
      u.searchParams.set('action', 'stream');
      return { url: u.toString() };
    },

    // Asked with a song id or an album id.
    async coverArt(id, size) {
      const lib = await index();
      const image = lib.songs.get(id)?.image || lib.albums.get(id)?.image;
      return image ? { url: sizedImage(image, size) } : undefined;
    },

    // Answered only from inside the catalogue: everything the station plays
    // passes the same licence filter and is in its library.
    async similarSongs(id, count) {
      const lib = await index();
      const trackId = native(id, 't');
      if (!trackId || !lib.songs.has(id)) return [];
      const rows = await call('tracks/similar', { id: trackId, limit: PAGE });
      const out = [];
      for (const r of rows) {
        const hit = lib.songs.get(`t${r.id}`);
        if (hit && hit.song.id !== id) out.push(hit.song);
        if (out.length >= count) break;
      }
      return out;
    },

    async topSongs(artistName, count) {
      const name = lower(artistName);
      return [...(await index()).songs.values()]
        .filter((x) => lower(x.song.artist) === name)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, count)
        .map((x) => x.song);
    },

    async artistInfo(id) {
      const lib = await index();
      const ar = lib.artists.get(id);
      const artistId = native(id, 'ar');
      if (!ar || !artistId) return undefined;
      const [row] = await call('artists/musicinfo', { id: artistId });
      const bio = stripHtml(row?.musicinfo?.description?.en);
      return {
        ...(bio ? { biography: bio } : {}),
        tags: (row?.musicinfo?.tags ?? []).map((t) => decodeEntities(t)).filter(Boolean),
        similarArtists: [],
      };
    },

    // The catalogue is always whole once built: a refresh swaps in a complete
    // one, never a half-filled list a library walk could prune against.
    async scanStatus() {
      return { scanning: false, count: (await index()).songs.size };
    },

    async stats() {
      await checkKey();
      const lib = await index();
      return { artists: lib.artists.size, albums: lib.albums.size, songs: lib.songs.size, genres: lib.genres.length };
    },
  };
};

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Attribution for every track in the catalogue (CC BY asks for it). */
export function creditsCsv(tracks) {
  const rows = ['jamendo_id,track,artist,album,license_url'];
  for (const t of tracks) rows.push([t.id, t.name, t.artist, t.album, t.license].map(csvCell).join(','));
  return `${rows.join('\n')}\n`;
}
