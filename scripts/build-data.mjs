// Builds data.json from the podcast RSS feed and TMDB. Run by GitHub Actions.
import { writeFile } from 'node:fs/promises';

const TMDB_API_KEY = process.env.TMDB_API_KEY;
const RSS_FEED_URL = 'https://feeds.simplecast.com/Ao0C24M8';
const TMDB_BASE = 'https://api.themoviedb.org/3';
const CONCURRENCY = 8;
const MAX_ATTEMPTS = 5;

if (!TMDB_API_KEY) {
    console.error('TMDB_API_KEY is not set. Add it as a repository secret.');
    process.exit(1);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Fetch with retries for rate limits, server errors and network failures
async function request(url) {
    for (let attempt = 1; ; attempt++) {
        let response;
        let body;
        try {
            response = await fetch(url, { signal: AbortSignal.timeout(30000) });
            body = await response.text();
        } catch (err) {
            if (attempt >= MAX_ATTEMPTS) throw err;
            await sleep(attempt * 1000);
            continue;
        }

        if (response.ok) return body;
        if (response.status === 404) return null;

        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt >= MAX_ATTEMPTS) {
            // The URL is left out on purpose because it contains the API key
            throw new Error(`Request failed with HTTP ${response.status}`);
        }
        const retryAfter = Number(response.headers.get('retry-after'));
        await sleep((retryAfter || attempt) * 1000);
    }
}

// --- RSS parsing (Node has no DOMParser) ---

const escapeXml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const decodeXml = s => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, code) => {
    if (code[0] !== '#') return ENTITIES[code.toLowerCase()];
    const isHex = code[1].toLowerCase() === 'x';
    return String.fromCodePoint(parseInt(code.slice(isHex ? 2 : 1), isHex ? 16 : 10));
});

// Matches querySelector(name).textContent: the first element with that local name,
// with or without a namespace prefix (e.g. <title> or <itunes:title>)
function textOf(itemXml, name) {
    const pattern = new RegExp(
        `<((?:[\\w-]+:)?${name})(?=[\\s/>])[^>]*?(?:/>|>([\\s\\S]*?)</\\1>)`
    );
    const match = itemXml.match(pattern);
    return match ? decodeXml((match[2] || '').replace(/<[^>]*>/g, '')) : '';
}

async function parseRSSFeed() {
    const text = await request(RSS_FEED_URL);
    if (!text) throw new Error('RSS feed not found');

    // Unwrap CDATA and drop comments so that every remaining "<" is real markup
    const xml = text.replace(
        /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->/g,
        (match, cdata) => (cdata === undefined ? '' : escapeXml(cdata))
    );
    const items = xml.match(/<item[\s>][\s\S]*?<\/item>/g) || [];

    return items.map(item => {
        const title = textOf(item, 'title');
        const link = textOf(item, 'link');

        const numMatch = title.match(/^(\d+)/);
        const episodeNum = numMatch ? numMatch[1] : null;

        let movieTitle = title.replace(/^\d+\s*[-:]\s*/, '');
        movieTitle = movieTitle.replace(/\s*\(w\/.*?\)$/i, '');
        movieTitle = movieTitle.replace(/\s*w\/.*$/i, '');
        movieTitle = movieTitle.replace(/\s*LIVE!?$/i, '');
        movieTitle = movieTitle.trim();

        const guestMatch = title.match(/(?:w\/|with)\s+(.+?)(?:\s*\(|$)/i);
        const guest = guestMatch ? guestMatch[1].trim() : null;

        return { num: episodeNum, fullTitle: title, movieTitle, link, guest };
    });
}

// --- TMDB ---

async function tmdb(path, params) {
    const query = new URLSearchParams({ api_key: TMDB_API_KEY, ...params });
    const body = await request(`${TMDB_BASE}${path}?${query}`);
    return body ? JSON.parse(body) : null;
}

const providerNames = list => (list || []).map(p => ({ provider_name: p.provider_name }));

async function searchTMDB(movieTitle) {
    if (!movieTitle) return null;

    const searchData = await tmdb('/search/movie', { query: movieTitle });
    const movie = searchData?.results?.[0];
    if (!movie) return null;

    const details = await tmdb(`/movie/${movie.id}`, {
        append_to_response: 'credits,watch/providers'
    });
    if (!details) return null;

    const ukProviders = details['watch/providers']?.results?.GB || {};

    return {
        id: movie.id,
        title: movie.title,
        poster_path: movie.poster_path,
        directors: details.credits?.crew?.filter(c => c.job === 'Director').map(d => d.name) || [],
        cast: details.credits?.cast?.slice(0, 15).map(c => c.name) || [],
        streamingOptions: {
            flatrate: providerNames(ukProviders.flatrate),
            rent: providerNames(ukProviders.rent)
        }
    };
}

// --- Build ---

async function main() {
    const episodes = await parseRSSFeed();
    if (episodes.length === 0) throw new Error('No episodes found in the RSS feed');

    // One lookup per unique title, shared by every episode that uses it
    const titles = [...new Set(episodes.map(ep => ep.movieTitle))];
    const cache = new Map();
    console.log(`${episodes.length} episodes, ${titles.length} unique titles`);

    let next = 0;
    async function worker() {
        while (next < titles.length) {
            const title = titles[next++];
            cache.set(title, await searchTMDB(title));
        }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));

    for (const episode of episodes) {
        episode.movie = cache.get(episode.movieTitle);
    }

    const data = { generated: new Date().toISOString(), episodes };
    await writeFile(new URL('../data.json', import.meta.url), JSON.stringify(data));

    const missing = titles.filter(title => !cache.get(title));
    console.log(`Wrote data.json. ${missing.length} titles not found on TMDB:`);
    missing.forEach(title => console.log(`  - ${title}`));
}

main().catch(err => {
    console.error(err.message);
    process.exit(1);
});
