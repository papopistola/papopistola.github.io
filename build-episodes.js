#!/usr/bin/env node
/*
 * build-episodes.js
 *
 * Builds episodes.json for the Dulce Compañía page and (optionally) embeds it in index.html.
 *
 *   node build-episodes.js                       -> writes episodes.json
 *   node build-episodes.js --inject index.html   -> also embeds the data in index.html
 *
 * Needs Node 18+ (built-in fetch). No npm dependencies.
 *
 * Environment variables (all optional):
 *   FEED_URL    RSS feed of the podcast. If empty, it is looked up from the Apple Podcasts id below.
 *   YT_API_KEY  YouTube Data API v3 key. Without it, episodes are built without matched videos.
 *
 * Output shape:
 *   { meta: { generated, channels: { dulce: { url, uploads } } },
 *     episodes: [ { num, title, bareTitle, summary, date, image, link, video: {id,title}|null, channel } ] }
 */
'use strict';
const fs = require('fs');

/* ================= CONFIG ================= */
const APPLE_ID = '943693249';                       // Dulce Compañía con Angel Gonzalez on Apple Podcasts
const FEED_URL = process.env.FEED_URL || '';
const YT_API_KEY = process.env.YT_API_KEY || '';
// YouTube channels searched for episode videos, with the episode numbers each one covers
const CHANNELS = [
  { key: 'papopistola', handle: '@PapoPistola', min: 52, max: 214 },
  { key: 'dulce', handle: '@DulcePodcast', min: 215 },
];
const NO_VIDEO_MAX = 51;                            // episodes 1-51 are audio only
const SUMMARY_MAX = 400;                            // max characters kept from the first line of each description
const OUT = 'episodes.json';

const args = process.argv.slice(2);
const injectAt = args.indexOf('--inject');
const INJECT_FILE = injectAt >= 0 ? args[injectAt + 1] : null;

/* ================= Helpers ================= */
async function getText(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'build-episodes/1.0' } });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url.replace(/key=[^&]+/, 'key=***'));
  return res.text();
}
const getJson = async (url) => JSON.parse(await getText(url));

const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&amp;/g, '&');
const unwrap = (s) => { const m = s.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/); return m ? m[1] : decode(s); };
const tag = (xml, name) => {
  const m = xml.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? unwrap(m[1]).trim() : '';
};
const attr = (xml, name, a) => {
  const m = xml.match(new RegExp('<' + name + '\\s[^>]*?' + a + '="([^"]*)"', 'i'));
  return m ? decode(m[1]) : '';
};
const stripHtml = (s) => decode(s.replace(/<\/(p|div|li)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' '))
  .split(/\r?\n/).map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim()).filter(Boolean).join('\n');
const firstLine = (s) => stripHtml(s).split('\n')[0] || '';
const norm = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').trim();

/* ================= Podcast feed ================= */
async function resolveFeed() {
  if (FEED_URL) return FEED_URL;
  const data = await getJson('https://itunes.apple.com/lookup?id=' + APPLE_ID);
  const feed = data.results && data.results[0] && data.results[0].feedUrl;
  if (!feed) throw new Error('Could not find the feed URL for Apple Podcasts id ' + APPLE_ID + '. Set FEED_URL.');
  return feed;
}

function parseFeed(xml) {
  const head = xml.split(/<item[\s>]/i)[0];
  const channelImage = attr(head, 'itunes:image', 'href') || tag(head.match(/<image>[\s\S]*?<\/image>/i)?.[0] || '', 'url');
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  const eps = items.map((it) => ({
    rawTitle: tag(it, 'title'),
    summary: firstLine(tag(it, 'description') || tag(it, 'itunes:summary')),
    date: new Date(tag(it, 'pubDate')),
    image: attr(it, 'itunes:image', 'href') || channelImage || '',
    link: tag(it, 'link'),
    epnum: parseInt(tag(it, 'itunes:episode'), 10) || null,
  })).filter((e) => e.rawTitle && !isNaN(e.date));
  eps.sort((a, b) => b.date - a.date);                       // newest first
  return eps.map((e, i) => {
    const prefix = e.rawTitle.match(/^\s*(\d{1,4})\s*[:.\-\u2013|]\s*/);
    const num = e.epnum || (prefix ? +prefix[1] : eps.length - i);
    const bareTitle = e.rawTitle.replace(/^\s*\d{1,4}\s*[:.\-\u2013|]\s*/, '').trim() || e.rawTitle;
    return {
      num, title: num + ': ' + bareTitle, bareTitle,
      summary: e.summary.length > SUMMARY_MAX ? e.summary.slice(0, SUMMARY_MAX - 1).trimEnd() + '\u2026' : e.summary,
      date: e.date.toISOString(), image: e.image, link: e.link, video: null, channel: null,
    };
  });
}

/* ================= YouTube ================= */
async function channelVideos(ch) {
  const api = 'https://www.googleapis.com/youtube/v3';
  const c = await getJson(api + '/channels?part=contentDetails&forHandle=' + encodeURIComponent(ch.handle) + '&key=' + YT_API_KEY);
  const uploads = c.items && c.items[0] && c.items[0].contentDetails.relatedPlaylists.uploads;
  if (!uploads) throw new Error('YouTube channel not found: ' + ch.handle);
  const videos = [];
  let page = '';
  do {
    const d = await getJson(api + '/playlistItems?part=snippet&maxResults=50&playlistId=' + uploads +
      (page ? '&pageToken=' + page : '') + '&key=' + YT_API_KEY);
    for (const it of d.items || []) {
      const s = it.snippet;
      if (!s || /^(Private|Deleted) video$/.test(s.title)) continue;
      videos.push({ id: s.resourceId.videoId, title: s.title });
    }
    page = d.nextPageToken || '';
  } while (page);
  return { uploads, videos };
}

function matchVideos(episodes, ch, videos) {
  const used = new Set();
  const nv = videos.map((v) => ({ ...v, n: norm(v.title) }));
  let matched = 0;
  for (const ep of episodes) {
    if (ep.video || ep.num <= NO_VIDEO_MAX) continue;
    if (ep.num < (ch.min || 0) || ep.num > (ch.max || Infinity)) continue;   // outside this channel's episodes
    const bt = norm(ep.bareTitle);
    const numRe = new RegExp('(^|\\D)' + ep.num + '(\\D|$)');
    const hit =
      nv.find((v) => !used.has(v.id) && v.n.length > 3 && bt.length > 3 && (v.n.includes(bt) || bt.includes(v.n))) ||
      nv.find((v) => !used.has(v.id) && numRe.test(v.title));
    if (hit) { used.add(hit.id); ep.video = { id: hit.id, title: hit.title }; ep.channel = ch.key; matched++; }
  }
  return matched;
}

/* ================= Main ================= */
(async () => {
  const feed = await resolveFeed();
  console.log('Feed:', feed);
  const episodes = parseFeed(await getText(feed));
  if (!episodes.length) throw new Error('The feed has no episodes.');
  console.log('Episodes in feed:', episodes.length);

  const meta = { generated: new Date().toISOString(), channels: {} };
  if (YT_API_KEY) {
    for (const ch of CHANNELS) {
      try {
        const { uploads, videos } = await channelVideos(ch);
        meta.channels[ch.key] = { url: 'https://www.youtube.com/' + ch.handle + '/videos', uploads };
        console.log(ch.handle + ': ' + videos.length + ' videos, ' + matchVideos(episodes, ch, videos) + ' matched');
      } catch (e) { console.warn('YouTube skipped for ' + ch.handle + ':', e.message); }
    }
  } else {
    console.warn('YT_API_KEY not set: building without matched videos.');
  }

  try {                                              // nothing changed? keep the old timestamp so git sees no diff
    const prev = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (same(prev.episodes, episodes) && same(prev.meta.channels, meta.channels)) meta.generated = prev.meta.generated;
  } catch (e) { /* first run */ }
  const data = { meta, episodes };
  fs.writeFileSync(OUT, JSON.stringify(data, null, 1));
  console.log('Wrote ' + OUT);

  if (INJECT_FILE) {
    const html = fs.readFileSync(INJECT_FILE, 'utf8');
    const re = /(<script type="application\/json" id="ep-data">)[\s\S]*?(<\/script>)/;
    if (!re.test(html)) throw new Error('No <script type="application/json" id="ep-data"> found in ' + INJECT_FILE);
    const json = JSON.stringify(data).replace(/</g, '\\u003c');
    fs.writeFileSync(INJECT_FILE, html.replace(re, (_, a, b) => a + json + b));
    console.log('Embedded the data in ' + INJECT_FILE);
  }
})().catch((e) => { console.error('Build failed:', e.message); process.exit(1); });
