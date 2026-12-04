// Optional "market proof" validation layer: what offers are actively ADVERTISED
// on a topic (= someone is spending money, so it monetises). Separate from idea
// discovery on purpose — ad copy never enters the search/cluster pipeline.
// Uses public ad-library data via Apify. Opt-in (paid actors), cached per topic.
//   Meta (Facebook + Instagram): scrapesage/facebook-ad-library-scraper (keyword)
//   TikTok: lexis-solutions/tiktok-ads-scraper (keyword, quick search)
//   Google: excluded — its Ads Transparency Center is advertiser-based, not keyword.
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map();
const DAY = 86400000;

export function apifyAdsEnabled() {
  return Boolean(process.env.APIFY_TOKEN);
}

async function runActor(slug, input, timeoutMs) {
  const token = process.env.APIFY_TOKEN;
  const res = await fetch(`https://api.apify.com/v2/acts/${slug}/run-sync-get-dataset-items?token=${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`${slug} ${res.status}`);
  const items = await res.json();
  return Array.isArray(items) ? items : [];
}

const daysBetween = (from, to) => (from && to ? Math.max(0, Math.round((to - from) / DAY)) : null);
const parseDate = (v) => {
  if (!v) return null;
  const t = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
  return Number.isFinite(t) ? t : null;
};
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

async function metaAds(seed) {
  const items = await runActor(
    'scrapesage~facebook-ad-library-scraper',
    { searchTerms: [seed], country: 'US', adActiveStatus: 'ACTIVE', maxResults: 12 },
    55000,
  );
  const now = Date.now();
  return items
    .map((a) => {
      const start = parseDate(a.startDate);
      const days = a.totalActiveTimeSeconds ? Math.round(a.totalActiveTimeSeconds / 86400) : daysBetween(start, now);
      return { advertiser: clean(a.pageName), angle: clean(a.title || a.bodyText || a.caption), days, platform: 'Meta (FB+IG)' };
    })
    .filter((a) => a.advertiser);
}

async function tiktokAds(seed) {
  const items = await runActor(
    'lexis-solutions~tiktok-ads-scraper',
    { query: seed, country: 'all', maxPages: 1, quickSearch: true, adStatus: 'active' },
    55000,
  );
  const now = Date.now();
  return items
    .map((a) => {
      const start = parseDate(a.adStartDate);
      const end = parseDate(a.adEndDate) || now;
      return { advertiser: clean(a.adTitle), angle: clean(a.adText), days: daysBetween(start, end), platform: 'TikTok' };
    })
    .filter((a) => a.advertiser);
}

function summarise(ads) {
  // Top advertisers by how many ads they run.
  const byAdv = new Map();
  for (const a of ads) byAdv.set(a.advertiser, (byAdv.get(a.advertiser) || 0) + 1);
  const topAdvertisers = [...byAdv.entries()].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([name, count]) => ({ name, count }));

  // Longest-running ads = proven angles. Clean template junk and skip
  // placeholder-only / bare-domain / too-short text.
  const cleanAngle = (t) => t.replace(/\{\{[^}]*\}\}/g, '').replace(/\s+/g, ' ').trim();
  const usable = (t) => t.length > 14 && /[a-z]{3,}\s+[a-z]{2,}/i.test(t) && !/^\S+\.\w{2,5}$/.test(t);
  const provenAngles = ads
    .map((a) => ({ ...a, angle: cleanAngle(a.angle) }))
    .filter((a) => usable(a.angle))
    .sort((x, y) => (y.days || 0) - (x.days || 0))
    .slice(0, 4)
    .map((a) => ({ text: a.angle.slice(0, 160), advertiser: a.advertiser, platform: a.platform, days: a.days }));

  const platforms = ['Meta (FB+IG)', 'TikTok']
    .map((name) => ({ name, count: ads.filter((a) => a.platform === name).length }))
    .filter((p) => p.count > 0);

  return { totalAds: ads.length, platforms, topAdvertisers, provenAngles };
}

// Returns a market-proof summary for the primary seed, or null if nothing/failed.
export async function apifyAds(seeds) {
  const seed = seeds[0];
  const key = seed;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const [meta, tiktok] = await Promise.allSettled([metaAds(seed), tiktokAds(seed)]);
  const ads = [...(meta.status === 'fulfilled' ? meta.value : []), ...(tiktok.status === 'fulfilled' ? tiktok.value : [])];
  // Include the raw ads so idea discovery can match ads to each specific idea.
  const value = ads.length ? { ...summarise(ads), ads } : null;
  cache.set(key, { at: Date.now(), value });
  return value;
}
