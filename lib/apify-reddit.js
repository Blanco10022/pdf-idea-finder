// Optional: real Reddit posts (questions + upvotes) via Apify's keyword search
// scraper (clearpath/reddit-search-scraper). Needs APIFY_TOKEN. This is a paid
// actor (~$0.015/search), so it only runs under the opt-in "Deep (Apify)"
// toggle, cached per topic-set.
const ACTOR = 'clearpath~reddit-search-scraper';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map();

export function apifyRedditEnabled() {
  return Boolean(process.env.APIFY_TOKEN);
}

export async function apifyRedditSignals(seeds) {
  const key = [...seeds].sort().join('|');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const token = process.env.APIFY_TOKEN;
  const input = {
    queries: seeds,
    maxResults: Math.min(30, seeds.length * 12),
    contentType: 'posts',
    sort: 'relevance',
    requireQueryTerms: true, // keep results on-topic
    timeFilter: 'year',
  };
  const res = await fetch(`https://api.apify.com/v2/acts/${ACTOR}/run-sync-get-dataset-items?token=${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(55000),
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`Apify Reddit ${res.status}`);
  const items = await res.json();
  const posts = (Array.isArray(items) ? items : [])
    .filter((p) => p && p.title && !p.isNsfw)
    .map((p) => ({
      text: String(p.title).toLowerCase().trim(),
      score: Number(p.score || 0),
      comments: Number(p.commentCount || 0),
      subreddit: p.subreddit || '',
    }));
  cache.set(key, { at: Date.now(), value: posts });
  return posts;
}
