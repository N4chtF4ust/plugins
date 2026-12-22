/** Reanime catalog and native-media provider for mla. */
var BASE_URL = 'https://reanime.cz';
var TMDB_PROXY_URL = 'https://db.wecollege.net/3';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function headersFor(page) {
    return { 'User-Agent': USER_AGENT, 'Referer': page || BASE_URL + '/' };
}

async function request(url, headers) {
    var timer;
    try {
        return await Promise.race([
            fetch(url, { headers: headers || headersFor(), redirect: 'follow' }),
            new Promise(function(_, reject) {
                timer = setTimeout(function() { reject(new Error('Request timeout')); }, 8000);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function jsonAt(url) {
    var response = await request(url);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response.json();
}

function normalizeTitle(value) {
    return String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function titlesOf(anime) {
    return Object.values(anime.title || {}).concat(anime.synonyms || []).map(normalizeTitle);
}

// SvelteKit serializes each route node as a table of indexed values.
function routeData(payload) {
    var nodes = payload.nodes || [];
    var node = nodes.find(function(item) {
        return item && Array.isArray(item.data) && item.data[0] && 'anime' in item.data[0];
    });
    if (!node) return null;
    var table = node.data;
    var cache = new Map();
    function unpack(index) {
        if (!Number.isInteger(index) || index < 0 || index >= table.length) return null;
        if (cache.has(index)) return cache.get(index);
        var value = table[index];
        if (!value || typeof value !== 'object') return value;
        var result = Array.isArray(value) ? [] : {};
        cache.set(index, result);
        Object.keys(value).forEach(function(key) {
            if (key !== '__proto__') result[key] = unpack(value[key]);
        });
        return result;
    }
    return unpack(0);
}

async function findEpisode(meta, tmdbId, movie, season, episode) {
    var queries = Array.from(new Set([meta.title, meta.originalTitle].filter(Boolean)));
    var search = await Promise.allSettled(queries.map(function(title) {
        return jsonAt(BASE_URL + '/api/v1/search?limit=20&typeahead=1&q=' + encodeURIComponent(title));
    }));
    var candidates = new Map();
    var wanted = queries.map(normalizeTitle);
    search.forEach(function(result) {
        if (result.status !== 'fulfilled') return;
        (result.value.results || result.value.hits || []).forEach(function(item) {
            if (!/^[a-z0-9-]+$/i.test(item.anime_id || '')) return;
            if (movie !== (item.format === 'MOVIE')) return;
            if (!titlesOf(item).some(function(title) { return wanted.includes(title); }) &&
                !(meta.anilistId && Number(item.anilist_id) === Number(meta.anilistId))) return;
            candidates.set(item.anime_id, item);
        });
    });
    var pages = await Promise.allSettled(Array.from(candidates.values()).map(async function(item) {
        var page = BASE_URL + '/watch/' + item.anime_id;
        var data = routeData(await jsonAt(page + '/__data.json?ep=' + episode + '&x-appkit-invalidated=001'));
        if (!data || !data.anime || Number(data.currentEpisode) !== episode) return null;
        var anime = data.anime;
        var sameAniList = meta.anilistId && Number(anime.anilist_id) === Number(meta.anilistId);
        var sameTmdb = Number(tmdbId) > 0 && Number(anime.themoviedb_id) === Number(tmdbId);
        var mappedSeason = Number(anime.external_seasons && anime.external_seasons.tmdb);
        if (meta.anilistId && !sameAniList) return null;
        if (!sameAniList && !sameTmdb && meta.year && String(anime.season_year) !== meta.year) return null;
        if (!movie && season > 1 && !sameAniList && !(sameTmdb && mappedSeason === season)) return null;
        if (!movie && sameTmdb && mappedSeason > 0 && mappedSeason !== season && !sameAniList) return null;
        var entry = (data.episodes || []).find(function(item) {
            return Number(item.episode_number || item.number) === episode && item.playable;
        });
        if (!entry) return null;
        return { anime: anime, page: page + '?ep=' + episode, preferred: Boolean(sameAniList || sameTmdb) };
    }));
    var matches = pages.filter(function(result) {
        return result.status === 'fulfilled' && result.value;
    }).map(function(result) { return result.value; });
    var preferred = matches.filter(function(item) { return item.preferred; });
    if (preferred.length) matches = preferred;
    return matches.length === 1 ? matches[0] : null;
}

function serverListUrl(anime, episode) {
    var anilistId = Number(anime.anilist_id) || 0;
    var malId = Number(anime.mal_id) || 0;
    var tmdbId = Number(anime.themoviedb_id) || 0;
    if (!anilistId && !malId && !tmdbId) return '';
    var query = new URLSearchParams();
    if (malId) query.set('mal', String(malId));
    if (!anilistId && tmdbId) {
        query.set('tmdb', String(tmdbId));
        query.set('season', String(Number(anime.external_seasons && anime.external_seasons.tmdb) || 1));
    }
    return BASE_URL + '/api/flix/' + anilistId + '/' + episode + (query.toString() ? '?' + query.toString() : '');
}

function httpUrl(value, base) {
    try {
        var url = new URL(String(value || '').replace(/&amp;/gi, '&'), base);
        return /^https?:$/.test(url.protocol) ? url.href : '';
    } catch (_) { return ''; }
}

function mediaType(url) {
    var path = new URL(url).pathname;
    if (/\.m3u8$/i.test(path)) return 'm3u8';
    if (/\.mp4$/i.test(path)) return 'mp4';
    return '';
}

function mediaLinks(html, page) {
    var links = [];
    var tags = html.match(/<(?:video|source)\b[^>]*>/gi) || [];
    tags.forEach(function(tag) {
        var src = tag.match(/\bsrc\s*=\s*(["'])(.*?)\1/i);
        var url = src && httpUrl(src[2], page);
        if (url && mediaType(url)) links.push(url);
    });
    return Array.from(new Set(links));
}

async function checkMedia(url, headers, depth) {
    var type = mediaType(url);
    if (!type) return null;
    var response = await request(url, type === 'mp4' ? Object.assign({}, headers, { Range: 'bytes=0-1023' }) : headers);
    if (type === 'mp4') {
        var mime = response.headers.get('content-type') || '';
        return response.status === 206 && /^video\/mp4\b/i.test(mime) ? { quality: 'Auto', language: '' } : null;
    }
    if (!response.ok) return null;
    var playlist = await response.text();
    if (!/^\s*#EXTM3U\b/.test(playlist)) return null;
    var base = response.url || url;
    var variants = Array.from(playlist.matchAll(/#EXT-X-STREAM-INF:[^\r\n]*\r?\n([^#\r\n]+)/g));
    if (variants.length && depth < 2) {
        var valid = await Promise.allSettled(variants.map(function(match) {
            var variant = httpUrl(match[1].trim(), base);
            return variant ? checkMedia(variant, headers, depth + 1) : null;
        }));
        if (!valid.every(function(item) { return item.status === 'fulfilled' && item.value; })) return null;
    } else {
        var segment = playlist.match(/#EXTINF:[^\r\n]*\r?\n([^#\r\n]+)/);
        if (!segment) return null;
        var segmentUrl = httpUrl(segment[1].trim(), base);
        if (!segmentUrl) return null;
        var probe = await request(segmentUrl, Object.assign({}, headers, { Range: 'bytes=0-1023' }));
        if (!probe.ok || !/^(?:video\/|audio\/|application\/octet-stream)/i.test(probe.headers.get('content-type') || '')) return null;
    }
    var heights = new Set(Array.from(playlist.matchAll(/RESOLUTION=\d+x(\d+)/gi), function(m) { return Number(m[1]); }));
    var height = heights.size === 1 ? Array.from(heights)[0] : 0;
    var languages = new Set(Array.from(playlist.matchAll(/#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO[^\r\n]*LANGUAGE="([^"]+)"/gi), function(m) { return m[1].toLowerCase(); }));
    return { quality: height === 2160 ? '4K 2160p' : height ? height + 'p' : 'Auto', language: languages.size > 1 ? 'multi' : Array.from(languages)[0] || '' };
}

async function resolveServer(server, page, meta, prefix) {
    var url = httpUrl(server.dataLink, page);
    if (!url) return [];
    var headers = headersFor(page);
    var links = [url];
    if (!mediaType(url)) {
        var response = await request(url, headers);
        if (!response.ok) return [];
        var player = response.url || url;
        var html = await response.text();
        // FlixCloud currently returns encrypted manifests that need its browser player.
        links = mediaLinks(html, player);
        var origin = new URL(player).origin;
        headers = Object.assign(headersFor(origin + '/'), { Origin: origin });
    }
    var results = await Promise.allSettled(links.map(async function(link) {
        var media = await checkMedia(link, headers, 0);
        if (!media) return null;
        var lang = media.language || (server.dataType === 'sub' ? meta.originalLanguage : '') || 'unknown';
        var language = { ja: 'jpn', en: 'eng', zh: 'zho', ko: 'kor', jp: 'jpn' }[lang] || lang;
        var label = server.serverName || 'Server';
        var audio = language.toUpperCase();
        return {
            name: 'Reanime | ' + label + ' [' + audio + '] (' + media.quality + ')',
            title: prefix + ' [' + audio + '] - Reanime ' + label + ' [' + media.quality + ']',
            url: link, quality: media.quality, type: mediaType(link), provider: 'reanime',
            language: language, headers: headers, subtitles: []
        };
    }));
    return results.filter(function(item) { return item.status === 'fulfilled' && item.value; }).map(function(item) { return item.value; });
}

async function getStreams(tmdbId, mediaTypeName, season, episode, extraArgs) {
    try {
        var args = Object.assign({}, globalThis.__CALL_ARGS__ || {}, extraArgs || {});
        var movie = mediaTypeName === 'movie';
        if (!movie && mediaTypeName !== 'anime' && mediaTypeName !== 'tv') return [];
        var s = Number(season || args.season || 1);
        var e = movie ? 1 : Number(episode || args.episode || 1);
        if (!Number.isInteger(s) || s < 1 || !Number.isInteger(e) || e < 1) return [];
        var meta = {
            title: args.title || args.name || '',
            originalTitle: args.originalTitle || args.original_name || args.original_title || '',
            year: String(args.year || args.releaseDate || args.firstAirDate || '').slice(0, 4),
            originalLanguage: args.originalLanguage || args.original_language || '',
            anilistId: args.anilistId || args.anilist_id
        };
        if (!meta.title && /^\d+$/.test(String(tmdbId))) {
            var info = await jsonAt(TMDB_PROXY_URL + '/' + (movie ? 'movie' : 'tv') + '/' + tmdbId);
            meta.title = info.title || info.name || '';
            meta.originalTitle = info.original_title || info.original_name || '';
            meta.year = String(info.release_date || info.first_air_date || '').slice(0, 4);
            meta.originalLanguage = info.original_language || meta.originalLanguage;
        }
        if (!meta.title) return [];
        var match = await findEpisode(meta, tmdbId, movie, s, e);
        if (!match) return [];
        var year = meta.year || match.anime.season_year;
        if (movie && !year) return [];
        var prefix = meta.title + (movie ? ' (' + year + ')' : ' S' + String(s).padStart(2, '0') + 'E' + String(e).padStart(2, '0'));
        var endpoint = serverListUrl(match.anime, e);
        if (!endpoint) return [];
        var data = await jsonAt(endpoint);
        if (!data.success || !Array.isArray(data.servers)) return [];
        var uniqueServers = new Map();
        data.servers.forEach(function(server) {
            if (!server.dataLink) return;
            var existing = uniqueServers.get(server.dataLink);
            if (!existing) uniqueServers.set(server.dataLink, Object.assign({}, server));
            else if (existing.dataType !== server.dataType) existing.dataType = 'multi';
        });
        var servers = await Promise.allSettled(Array.from(uniqueServers.values()).map(function(server) {
            return resolveServer(server, match.page, meta, prefix);
        }));
        var streams = new Map();
        servers.forEach(function(result) {
            if (result.status === 'fulfilled') result.value.forEach(function(stream) {
                streams.set(stream.url + '|' + stream.quality, stream);
            });
        });
        // mla Desktop accepts externalUrl and opens it with the system browser.
        // Use the matched episode page when FlixCloud requires its own player.
        if (!streams.size && uniqueServers.size) {
            return [{
                name: 'Reanime | Browser',
                title: prefix + ' - Reanime (Browser)',
                externalUrl: match.page,
                provider: 'reanime',
                subtitles: []
            }];
        }
        return Array.from(streams.values());
    } catch (_) { return []; }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams };
if (typeof globalThis !== 'undefined') globalThis.getStreams = getStreams;
