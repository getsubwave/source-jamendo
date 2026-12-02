// A small stand-in for the Jamendo v3 API: the endpoints the plugin calls,
// with the response envelope, paging, licence URLs and HTML-encoded names the
// real one has. `tracks` is mutable so a test can change what "Jamendo" serves.

import { createServer } from 'node:http';

export const CLIENT_ID = 'test-client';

const CC = (slug) => `http://creativecommons.org/licenses/${slug}/3.0/`;

/** A track row in the API's shape. */
function row(id, name, artistId, artistName, albumId, albumName, position, license, genres, date = '2015-03-0' + ((id % 9) + 1)) {
  return {
    id: String(id),
    name,
    duration: 180 + (id % 60),
    artist_id: String(artistId),
    artist_name: artistName,
    album_id: albumId ? String(albumId) : '',
    album_name: albumName,
    position: String(position),
    releasedate: date,
    album_image: albumId ? `IMG?type=album&id=${albumId}&width=300` : '',
    image: `IMG?type=track&id=${id}&width=300`,
    license_ccurl: license,
    musicinfo: { vocalinstrumental: id % 2 ? 'instrumental' : 'vocal', tags: { genres, instruments: [], vartags: [] } },
  };
}

export function defaultTracks() {
  const t = [];
  let id = 1000;
  for (const [artistId, artist, albums, genres] of [
    [11, 'Komiku', [[501, 'Captain Glouglou&#39;s Incredible Week', 5]], ['electronic', 'videogame']],
    [12, 'Lobo Loco', [[502, 'Pastoral', 4], [503, 'Spike Driver', 3]], ['folk', 'country']],
    [13, 'Kai Engel', [[504, 'Satin', 6]], ['ambient', 'classical']],
  ]) {
    for (const [albumId, album, n] of albums) {
      for (let p = 1; p <= n; p++) t.push(row(++id, `${album.split(' ')[0]} part ${p}`, artistId, artist, albumId, album, p, CC(p === n ? 'by-sa' : 'by'), genres));
    }
    t.push(row(++id, `${artist} single`, artistId, artist, 0, '', 1, CC('by-nc'), genres));
  }
  // Refused by the default licence setting.
  t.push(row(++id, 'Share-alike non-commercial', 13, 'Kai Engel', 0, '', 1, CC('by-nc-sa'), ['ambient']));
  return t;
}

const MP3_FRAME_HEADER = Buffer.from([0xff, 0xfb, 0x90, 0x64]);
function fakeMp3(id) {
  const data = Buffer.alloc(64 * 1024, id % 251);
  for (let i = 0; i < data.length; i += 417) MP3_FRAME_HEADER.copy(data, i);
  return data;
}
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);

export async function startFakeJamendo() {
  const state = { tracks: defaultTracks(), calls: [] };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname.replace(/\/+$/, '');
    const q = url.searchParams;
    state.calls.push(path);
    const send = (results, status = 'success', error = '') => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ headers: { status, code: status === 'success' ? 0 : 5, error_message: error, warnings: '', results_count: results.length }, results }));
    };
    const fixImages = (t) => ({ ...t, album_image: t.album_image.replace('IMG', `${base}/img`), image: t.image.replace('IMG', `${base}/img`) });

    if (path === '/img') {
      res.setHeader('content-type', 'image/jpeg');
      return res.end(JPEG);
    }
    if (path.startsWith('/audio/')) {
      const body = fakeMp3(Number(path.split('/')[2]));
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      res.setHeader('content-type', 'audio/mpeg');
      res.setHeader('accept-ranges', 'bytes');
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
        res.statusCode = 206;
        res.setHeader('content-range', `bytes ${start}-${end}/${body.length}`);
        res.setHeader('content-length', String(end - start + 1));
        return res.end(body.subarray(start, end + 1));
      }
      res.setHeader('content-length', String(body.length));
      return res.end(body);
    }
    if (!path.startsWith('/v3.0/')) {
      res.statusCode = 404;
      return res.end();
    }
    if (q.get('client_id') !== CLIENT_ID) return send([], 'failed', 'Your credential is not authorized.');

    const endpoint = path.slice('/v3.0/'.length);
    if (endpoint === 'tracks/file') {
      const t = state.tracks.find((x) => x.id === q.get('id'));
      if (!t) {
        res.statusCode = 404;
        return res.end();
      }
      res.statusCode = 302;
      res.setHeader('location', `${base}/audio/${t.id}`);
      return res.end();
    }
    if (endpoint === 'tracks') {
      let list = state.tracks;
      if (q.get('id')) {
        const ids = new Set(q.get('id').split(/[\s+]+/));
        list = list.filter((t) => ids.has(t.id));
      }
      if (q.get('tags')) {
        const want = q.get('tags').split(/[\s+]+/);
        list = list.filter((t) => want.every((w) => t.musicinfo.tags.genres.includes(w)));
      }
      if (q.get('fuzzytags')) {
        const want = q.get('fuzzytags').split(/[\s+]+/);
        list = list.filter((t) => want.some((w) => t.musicinfo.tags.genres.includes(w)));
      }
      const offset = Number(q.get('offset') ?? 0);
      const limit = Math.min(200, Number(q.get('limit') ?? 10));
      return send(list.slice(offset, offset + limit).map(fixImages));
    }
    if (endpoint === 'tracks/similar') {
      const t = state.tracks.find((x) => x.id === q.get('id'));
      const list = t ? state.tracks.filter((x) => x.id !== t.id && x.musicinfo.tags.genres.some((g) => t.musicinfo.tags.genres.includes(g))) : [];
      return send(list.map(fixImages));
    }
    if (endpoint === 'artists/musicinfo') {
      const t = state.tracks.find((x) => x.artist_id === q.get('id'));
      return send(t ? [{ id: t.artist_id, name: t.artist_name, musicinfo: { tags: ['calm'], description: { en: `<p>${t.artist_name} makes music &amp; more.</p>`, fr: '' } } }] : []);
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, api: `${base}/v3.0`, state, close: () => new Promise((r) => server.close(r)) };
}
