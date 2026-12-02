# Jamendo source for SUB/WAVE

A [SUB/WAVE](https://github.com/perminder-klair/subwave) music-source plugin that streams **Creative Commons** music from [Jamendo](https://www.jamendo.com). Your station gets a real library with artists, albums, genres, years, cover art and similar tracks, and you don't need a music server.

A radio station *rebroadcasts* the music it plays. Creative Commons licences allow that; most "royalty-free" libraries only cover background music in your own videos. So this plugin plays only the CC licences you allow, and checks each track's licence itself instead of trusting a search filter.

## What it plays

Jamendo has more than 600,000 tracks. The station walks its whole library and analyses every track, so the plugin keeps a **catalogue**: up to *Catalogue size* tracks that match your tags and licences, filled in the order you pick (all-time popularity by default).

- **Membership is sticky.** A refresh (daily by default) keeps every track already in the catalogue while Jamendo still serves it under an allowed licence, and fills only the free room with new matches. A track your station has tagged and analysed doesn't drop out because its popularity rank moved.
- **Changing tags, order or licences starts a new catalogue.** Track ids are Jamendo's own, so a track that stays in keeps its tags, likes and analysis.
- **Similar tracks come only from inside the catalogue,** so nothing outside your licence filter is ever played.
- Audio comes from Jamendo's file endpoint on each play, so a stored link never goes stale. It's VBR MP3 by default; Ogg and FLAC are options.

## Install

You need a free Jamendo **client ID**: register an app at <https://devportal.jamendo.com>.

With the SUB/WAVE CLI (compose installs):

```bash
subwave source add https://github.com/getsubwave/source-jamendo
```

By hand, copy `subwave-source.json` and `index.mjs` into `state/router/plugins/jamendo/` as root, then press **Rescan plugins** in Admin → Music source (Source tab → *Don't see your server?*). The [plugin guide](https://github.com/perminder-klair/subwave/blob/main/docs/music-source-plugins.md) has the folder for each kind of install.

Then pick the **Jamendo** card, fill in the settings and press **Switch to Jamendo…**. The station tests the source before switching.

## Settings

| Setting | Default | |
| --- | --- | --- |
| Client ID | | Required. `JAMENDO_CLIENT_ID` in the router's environment overrides it. |
| Tags (all must match) | | Jamendo genre, instrument or mood tags, e.g. `electronic chillout`. |
| Tags (any may match) | | e.g. `ambient downtempo lounge`. Leave both blank for the whole catalogue. |
| Fill the catalogue by | All-time popularity | Also: popular this month, most listened, most downloaded, newest. |
| Catalogue size | 1000 | Up to 10,000. Every track gets analysed, so start small. |
| Licences to play | `ccby,ccbysa,ccbync,ccbyncnd` | Also `ccbyncsa`, `ccbynd`, `cc0`. |
| Stream format | MP3 VBR | MP3 96 kbps, Ogg Vorbis, FLAC. |
| Refresh every | 24 hours | Minimum 1. |

The **NC** (non-commercial) licences are fine only for a station that makes no money. Drop them if yours does.

## Attribution

Nearly every CC licence asks you to credit the artist. The station names the artist and title on air and in the player. The plugin also writes `credits.csv` (track, artist, album, licence URL) into its data folder, `state/router/data/jamendo/`, on every refresh, ready for a credits page.

## API use

The plugin calls the Jamendo API to build and refresh the catalogue (about one call per 200 tracks), once each time a track plays, for similar tracks and artist bios, and for a health check every 10 minutes. Everything else is answered from the catalogue saved in `state/router/data/jamendo/catalogue.json`.

## Development

```bash
npm install
npm test          # the plugin and the SUB/WAVE conformance kit, against a fake Jamendo
npm run lint      # type-checks index.mjs against @subwave/source-sdk
npm run conformance -- --config clientId=YOUR_ID   # against the real API
```

The plugin is a single ES module that uses only Node built-ins, so nothing gets installed inside the router.

## License

MIT. The music belongs to its artists, under each track's own Creative Commons licence.
