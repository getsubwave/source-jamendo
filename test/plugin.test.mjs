// The plugin against a fake Jamendo: the catalogue, licence filter, sticky
// membership, ids and the health probe. Run: npm test

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import make, { allowedLicenses, decodeEntities, licenseSlug, mergeCatalogue, sizedImage, tagParam } from '../index.mjs';
import { CLIENT_ID, defaultTracks, startFakeJamendo } from './fake-jamendo.mjs';

const quiet = { info() {}, warn() {}, error() {} };
let fake;
const dirs = [];

before(async () => {
  fake = await startFakeJamendo();
});
after(async () => {
  await fake.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function plugin(config = {}, dataDir) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'jamendo-test-'));
  if (!dataDir) dirs.push(dir);
  const p = make({ config: { clientId: CLIENT_ID, apiUrl: fake.api, ...config }, fetch, log: quiet, dataDir: dir });
  return { p, dir };
}

test('licence and tag helpers', () => {
  assert.equal(licenseSlug('http://creativecommons.org/licenses/by-nc-nd/3.0/'), 'by-nc-nd');
  assert.equal(licenseSlug('https://creativecommons.org/publicdomain/zero/1.0/'), 'zero');
  assert.equal(licenseSlug('http://example.com/all-rights-reserved'), null);
  assert.deepEqual([...allowedLicenses('ccby, CCBYSA,bogus')].sort(), ['by', 'by-sa']);
  assert.equal(tagParam(' Electronic, chillout  ambient '), 'electronic chillout ambient');
  assert.equal(decodeEntities('AC&#39;s Crew &amp; Caf&eacute; &#x263A; &bogus;'), "AC's Crew & Café ☺ &bogus;");
  assert.equal(sizedImage('https://usercontent.jamendo.com/?type=album&id=1&width=300', 450), 'https://usercontent.jamendo.com/?type=album&id=1&width=500');
  assert.equal(sizedImage('https://usercontent.jamendo.com/?type=album&id=1', 450), 'https://usercontent.jamendo.com/?type=album&id=1');
});

test('mergeCatalogue keeps old members first, drops the gone ones, fills to max', () => {
  const t = (id) => ({ id });
  const served = new Map([['1', t('1')], ['3', t('3')]]);
  const out = mergeCatalogue(['1', '2', '3'], served, [t('3'), t('4'), t('5'), t('6')], 4);
  assert.deepEqual(out.map((x) => x.id), ['1', '3', '4', '5']);
  assert.deepEqual(mergeCatalogue(['1', '3'], served, [t('4')], 1).map((x) => x.id), ['1']);
});

test('the catalogue: licence filter, typed ids, decoded names, singles', async () => {
  const { p, dir } = plugin();
  const stats = await p.stats();
  // 18 album tracks + 3 by-nc singles; the by-nc-sa single is refused by default.
  assert.equal(stats.songs, 21);
  assert.equal(stats.artists, 3);
  assert.equal(stats.albums, 7); // 4 albums + 3 artists' singles
  const albums = await p.albumList('alphabeticalByName', 50, 0);
  assert.ok(albums.some((a) => a.name === "Captain Glouglou's Incredible Week"));
  assert.ok(albums.every((a) => /^(al|sg)\d+$/.test(a.id)));
  const singles = await p.album('sg13');
  assert.equal(singles.album.name, 'Singles');
  assert.deepEqual(singles.songs.map((s) => s.title), ['Kai Engel single']);
  const song = (await p.album('al504')).songs[0];
  assert.match(song.id, /^t\d+$/);
  assert.equal(song.artistId, 'ar13');
  assert.equal(song.year, 2015);
  assert.deepEqual(song.genres, ['ambient', 'classical']);
  assert.equal(song.contentType, 'audio/mpeg');
  assert.ok(song.duration > 0);
  assert.equal(await p.song('t999999'), undefined);
  assert.equal(await p.song('al504'), undefined, 'an album id is not a song id');
  const credits = readFileSync(join(dir, 'credits.csv'), 'utf8');
  assert.match(credits, /^jamendo_id,track,artist,album,license_url\n/);
  assert.equal(credits.trim().split('\n').length, 22);
});

test('a wider licence setting lets the refused track in', async () => {
  const { p } = plugin({ licenses: 'ccby,ccbysa,ccbync,ccbyncsa' });
  assert.equal((await p.stats()).songs, 22);
});

test('a licence setting with nothing known refuses to build', () => {
  assert.throws(() => plugin({ licenses: 'all-rights-reserved' }), /no known licence/);
});

test('tags narrow the catalogue; maxTracks caps it', async () => {
  assert.equal((await plugin({ tags: 'folk, country' }).p.stats()).songs, 8);
  assert.equal((await plugin({ fuzzytags: 'ambient videogame' }).p.stats()).songs, 13);
  assert.equal((await plugin({ maxTracks: 5 }).p.stats()).songs, 5);
});

test('genres, songsByGenre, randomSongs filters, search, topSongs', async () => {
  const { p } = plugin();
  const genres = await p.genres();
  assert.ok(genres.some((g) => g.name === 'ambient' && g.songCount === 7));
  assert.ok((await p.songsByGenre('Ambient', 50, 0)).every((s) => s.genres.includes('ambient')));
  assert.equal((await p.randomSongs(50, { genre: 'folk' })).length, 8);
  assert.equal((await p.randomSongs(50, { fromYear: 2016 })).length, 0);
  const found = await p.search('satin part 2', { artistCount: 5, albumCount: 5, songCount: 5 });
  assert.deepEqual(found.songs.map((s) => s.title), ['Satin part 2']);
  const top = await p.topSongs('kai engel', 3);
  assert.equal(top.length, 3);
});

test('stream points at the file endpoint, never for an unknown id', async () => {
  const { p } = plugin({ audioFormat: 'ogg' });
  const song = (await p.album('al501')).songs[0];
  const s = await p.stream(song.id, {});
  const u = new URL(s.url);
  assert.equal(u.pathname, '/v3.0/tracks/file/');
  assert.equal(u.searchParams.get('id'), song.id.slice(1));
  assert.equal(u.searchParams.get('audioformat'), 'ogg');
  assert.equal(u.searchParams.get('action'), 'stream');
  assert.equal(song.contentType, 'audio/ogg');
  assert.equal(await p.stream('t424242', {}), undefined);
});

test('similarSongs answers only from inside the catalogue', async () => {
  const { p } = plugin({ tags: 'ambient' });
  const song = (await p.album('al504')).songs[0];
  const similar = await p.similarSongs(song.id, 50);
  assert.ok(similar.length > 0);
  // The fake suggests the by-nc-sa track and Komiku's videogame tracks too; neither is in this catalogue.
  for (const s of similar) assert.ok(await p.song(s.id), `${s.id} is in the catalogue`);
  assert.ok(similar.every((s) => s.id !== song.id));
  assert.deepEqual(await p.similarSongs('ar13', 5), []);
});

test('artistInfo strips the bio to text', async () => {
  const { p } = plugin();
  const info = await p.artistInfo('ar12');
  assert.equal(info.biography, 'Lobo Loco makes music & more.');
  assert.deepEqual(info.tags, ['calm']);
  assert.equal(await p.artistInfo('ar99'), undefined);
});

test('membership is sticky across a refresh, and a track Jamendo drops leaves', async () => {
  const { p, dir } = plugin({ maxTracks: 10 });
  const first = (await p.randomSongs(100, {})).map((s) => s.id).sort();
  assert.equal(first.length, 10);

  // Jamendo's ranking changes completely and one member disappears.
  const gone = first[0].slice(1);
  fake.state.tracks = defaultTracks().reverse().filter((t) => t.id !== gone);
  try {
    // Age the saved catalogue past its refresh interval.
    const file = join(dir, 'catalogue.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), builtAt: 0 }));
    const again = plugin({ maxTracks: 10 }, dir).p;
    await again.stats(); // loads the saved catalogue, starts a refresh
    await new Promise((r) => setTimeout(r, 300));
    const now = (await again.randomSongs(100, {})).map((s) => s.id);
    assert.equal(now.length, 10);
    assert.ok(!now.includes(first[0]), 'the dropped track left');
    for (const id of first.slice(1)) assert.ok(now.includes(id), `${id} stayed`);
  } finally {
    fake.state.tracks = defaultTracks();
  }
});

test('a changed query starts a new catalogue', async () => {
  const { dir } = plugin();
  const a = plugin({ tags: 'folk' }, dir).p;
  assert.equal((await a.stats()).songs, 8);
  const b = plugin({ tags: 'ambient' }, dir).p;
  assert.ok((await b.randomSongs(100, {})).every((s) => s.genres.includes('ambient')));
});

test('a wrong client id is unhealthy, even with a catalogue on disk', async () => {
  const { p, dir } = plugin();
  await p.stats();
  const bad = make({ config: { clientId: 'wrong', apiUrl: fake.api }, fetch, log: quiet, dataDir: dir });
  await assert.rejects(bad.stats(), (err) => {
    assert.match(err.message, /not authorized/);
    assert.doesNotMatch(err.message, /wrong|client_id/, 'the error never carries the key');
    return true;
  });
});
