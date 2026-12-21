/**
 * 1HD provider for mla.
 * Discovers catalog entries, episode pages, and server links from 1HD HTML.
 */
var BASE_URL = 'https://1hd.one';
var TMDB_PROXY_URL = 'https://db.wecollege.net/3';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function headersFor(referer) {
    return { 'User-Agent': USER_AGENT, 'Referer': referer || BASE_URL + '/' };
}

function playbackHeaders(referer) {
    var origin = new URL(referer).origin + '/';
    return Object.assign(headersFor(origin), { Origin: origin });
}

async function request(url, headers, options) {
    options = options || {};
    headers = Object.assign({}, headers || headersFor());
    if (options.range) headers.Range = 'bytes=0-1023';
    var timer;
    try {
        return await Promise.race([
            fetch(url, { headers: headers, redirect: options.redirect || 'follow' }),
            new Promise(function(_, reject) {
                timer = setTimeout(function() { reject(new Error('Request timeout')); }, 8000);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function htmlAt(url, referer) {
    var response = await request(url, headersFor(referer));
    if (!response.ok) return '';
    return response.text();
}

function decodeHtml(text) {
    var entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
    return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function(entity, key) {
        if (key.charAt(0) !== '#') return entities[key.toLowerCase()] || entity;
        var code = key.charAt(1).toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    });
}

function attribute(tag, name) {
    var match = tag.match(new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(["\\\'])([\\s\\S]*?)\\1', 'i'));
    return match ? decodeHtml(match[2]) : '';
}

function httpUrl(value, base) {
    if (!value) return '';
    try {
        var url = new URL(decodeHtml(value).replace(/\\\//g, '/'), base);
        return /^https?:$/.test(url.protocol) ? url.href : '';
    } catch (_) {
        return '';
    }
}

function siteUrl(value, base) {
    var url = httpUrl(value, base || BASE_URL);
    return url && new URL(url).origin === new URL(BASE_URL).origin ? url : '';
}

function normalizeTitle(text) {
    return decodeHtml(text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function searchResults(html, movie, title) {
    var results = [];
    var wanted = normalizeTitle(title);
    var pattern = /(<a\b[^>]*>)([\s\S]*?)<\/a>/gi;
    var match;
    while ((match = pattern.exec(html))) {
        var url = siteUrl(attribute(match[1], 'href'));
        if (!url) continue;
        var route = new URL(url).pathname;
        if (movie ? !/^\/movie\/[^/]+\/$/.test(route) : !/^\/series\/[^/]+\/$/.test(route)) continue;
        var heading = match[2].match(/<h3\b[^>]*class=["'][^"']*film-name[^"']*["'][^>]*>([\s\S]*?)<\/h3>/i);
        if (!heading || normalizeTitle(heading[1].replace(/<[^>]*>/g, '')) !== wanted) continue;
        results.push(url);
    }
    return Array.from(new Set(results));
}

function pageYear(html) {
    var match = html.match(/<title>[^<]*\((\d{4})\)[^<]*<\/title>/i);
    return match ? match[1] : '';
}

function pageVariable(html, name, page) {
    var match = html.match(new RegExp('(?:const|let|var)\\s+' + name + '\\s*=\\s*(["\\\'])(.*?)\\1'));
    return match ? siteUrl(match[2], page) : '';
}

function matchesEpisode(html, season, episode) {
    var tags = html.match(/<[a-z][^>]*\bdata-season\s*=[^>]*>/gi) || [];
    return tags.some(function(tag) {
        return attribute(tag, 'data-season') === String(season) &&
            attribute(tag, 'data-episode') === String(episode);
    });
}

async function matchPage(meta, movie) {
    var titles = Array.from(new Set([meta.title, meta.alternateTitle].filter(Boolean)));
    for (var i = 0; i < titles.length; i++) {
        var search = BASE_URL + '/livesearch?q=' + encodeURIComponent(titles[i]);
        var links = searchResults(await htmlAt(search, BASE_URL + '/'), movie, titles[i]);
        var pages = await Promise.allSettled(links.map(async function(url) {
            var html = await htmlAt(url, BASE_URL + '/');
            var year = pageYear(html);
            return html && (!meta.year || meta.year === year) ? { url: url, html: html, year: year } : null;
        }));
        var matches = pages.filter(function(result) {
            return result.status === 'fulfilled' && result.value;
        }).map(function(result) { return result.value; });
        if (matches.length === 1) return matches[0];
    }
    return null;
}

async function episodePage(page, season, episode) {
    if (matchesEpisode(page.html, season, episode)) return page;

    var listUrl = pageVariable(page.html, 'current_url', page.url);
    if (season !== 1) {
        var tags = page.html.match(/<a\b[^>]*>/gi) || [];
        var seasonTag = tags.find(function(tag) {
            return attribute(tag, 'data-ss') === String(season) &&
                /\bss-item\b/.test(attribute(tag, 'class'));
        });
        var token = seasonTag && attribute(seasonTag, 'data-id');
        if (!token || !listUrl) return null;
        var seasonUrl = new URL(listUrl);
        seasonUrl.search = '?episode=' + encodeURIComponent(token);
        listUrl = seasonUrl.href;
    }
    if (!listUrl) return null;
    var episodeList = await htmlAt(listUrl, page.url);
    var links = episodeList.match(/<a\b[^>]*>/gi) || [];
    var suffix = '/' + season + '-' + episode + '/';
    for (var i = 0; i < links.length; i++) {
        var url = siteUrl(attribute(links[i], 'href'), page.url);
        if (url && new URL(url).pathname === new URL(page.url).pathname + suffix.slice(1)) {
            var html = await htmlAt(url, page.url);
            if (matchesEpisode(html, season, episode) && pageVariable(html, 'pl_url', url)) {
                return { url: url, html: html, year: page.year };
            }
        }
    }
    return null;
}

function findServers(html, page) {
    var tags = html.match(/<a\b[^>]*>/gi) || [];
    return tags.filter(function(tag) {
        return /\bsv-item\b/.test(attribute(tag, 'class'));
    }).map(function(tag) {
        return { name: attribute(tag, 'data-srv'), url: httpUrl(attribute(tag, 'data-id'), page) };
    }).filter(function(server) {
        return server.name && server.url;
    });
}

function mediaType(url) {
    if (/\.m3u8$/i.test(new URL(url).pathname)) return 'm3u8';
    if (/\.mp4$/i.test(new URL(url).pathname)) return 'mp4';
    return '';
}

function publicSources(html, page) {
    var urls = new Set();
    function add(value) {
        var url = httpUrl(value, page);
        if (url && mediaType(url)) urls.add(url);
    }

    var tags = html.match(/<(?:video|source)\b[^>]*>/gi) || [];
    tags.forEach(function(tag) { add(attribute(tag, 'src')); });
    var pattern = /(?:["']?\bfile["']?\s*:\s*)(["'])(.*?)\1/gi;
    var match;
    while ((match = pattern.exec(html))) add(match[2]);
    return Array.from(urls);
}

function vidmolyPlayer(html, page) {
    var setup = html.match(/\bplayer\.setup\s*\(\s*\{([\s\S]*?)\}\s*\);/i);
    if (!setup) return null;
    var sources = setup[1].match(/\bsources\s*:\s*\[([\s\S]*?)\]/i);
    if (!sources) return null;
    var urls = publicSources(sources[1], page);
    var label = setup[1].match(/\blabel\s*:\s*["'](\d{3,4})p\b/i);
    var tracks = html.match(/\bvar\s+baseTracks\s*=\s*\[([\s\S]*?)\]\s*;/i);
    var subtitles = [];
    if (tracks) {
        var entries = tracks[1].match(/\{[^}]*\}/g) || [];
        entries.forEach(function(entry) {
            if (!/\bkind\s*:\s*["'](?:captions|subtitles)["']/i.test(entry)) return;
            var file = entry.match(/\bfile\s*:\s*(["'])(.*?)\1/i);
            var name = entry.match(/\blabel\s*:\s*(["'])(.*?)\1/i);
            var url = file && httpUrl(file[2], page);
            if (!url || !name || !/\.vtt$/i.test(new URL(url).pathname)) return;
            var language = decodeHtml(name[2]);
            subtitles.push({ url: url, lang: language, language: language, name: language, headers: playbackHeaders(page) });
        });
    }
    return { urls: urls, quality: label ? qualityFromHeight(Number(label[1])) : 'Auto', subtitles: subtitles };
}

async function followPlayer(url, referer) {
    var headers = headersFor(new URL(referer).origin + '/');
    for (var i = 0; i < 5; i++) {
        var response = await request(url, headers, { redirect: 'manual' });
        if (response.status >= 300 && response.status < 400) {
            var location = httpUrl(response.headers.get('location') || response.headers.get('Location'), url);
            if (!location) return null;
            url = location;
            continue;
        }
        if (!response.ok) return null;
        return { response: response, url: response.url || url };
    }
    return null;
}

function qualityFromHeight(height) {
    if (height >= 2000) return '4K 2160p';
    if (height >= 1300) return '1440p';
    if (height >= 950) return '1080p';
    if (height >= 650) return '720p';
    if (height >= 450) return '480p';
    return height > 0 ? height + 'p' : 'Auto';
}

function playlistLinks(playlist, marker, base) {
    var lines = playlist.split(/\r?\n/);
    var urls = [];
    for (var i = 0; i < lines.length; i++) {
        if (lines[i].indexOf(marker) !== 0) continue;
        for (var j = i + 1; j < lines.length; j++) {
            var line = lines[j].trim();
            if (!line || line.charAt(0) === '#') continue;
            var url = httpUrl(line, base);
            if (url) urls.push(url);
            break;
        }
    }
    return urls;
}

async function verifySegments(playlist, url, headers, depth) {
    var variants = playlistLinks(playlist, '#EXT-X-STREAM-INF:', url);
    if (variants.length && depth < 2) {
        var checked = await Promise.allSettled(variants.slice(0, 2).map(async function(variant) {
            var response = await request(variant, headers);
            if (!response.ok) return false;
            var text = await response.text();
            return /^\s*#EXTM3U\b/.test(text) && verifySegments(text, response.url || variant, headers, depth + 1);
        }));
        return checked.some(function(result) { return result.status === 'fulfilled' && result.value; });
    }
    var segments = playlistLinks(playlist, '#EXTINF:', url);
    if (!segments.length) return false;
    var response = await request(segments[0], headers, { range: true });
    var contentType = response.headers.get('content-type') || '';
    try {
        if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
    } catch (_) {}
    return (response.status === 200 || response.status === 206) &&
        /^(?:video\/|audio\/|application\/octet-stream)/i.test(contentType);
}

async function probe(url, headers, fallbackQuality) {
    var type = mediaType(url);
    if (!type) return null;
    var response = await request(url, headers, { range: type === 'mp4' });
    if (type === 'mp4') {
        var contentType = response.headers.get('content-type') || '';
        try {
            if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
        } catch (_) {}
        if (response.status !== 206 || !/^video\/mp4\b/i.test(contentType)) return null;
        return { url: url, type: type, quality: 'Auto', language: 'unknown' };
    }
    if (!response.ok) return null;
    var playlist = await response.text();
    if (!/^\s*#EXTM3U\b/.test(playlist)) return null;
    var heights = Array.from(playlist.matchAll(/RESOLUTION=\d+x(\d+)/gi), function(match) {
        return Number(match[1]);
    });
    if (!/#EXTINF:|#EXT-X-STREAM-INF:/i.test(playlist)) return null;
    if (!await verifySegments(playlist, response.url || url, headers, 0)) return null;
    var languageTags = Array.from(playlist.matchAll(/#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO[^\r\n]*LANGUAGE="([^"]+)"/gi), function(match) {
        return match[1].toLowerCase();
    });
    var languages = Array.from(new Set(languageTags));
    return {
        url: url,
        type: type,
        quality: new Set(heights).size > 1 ? 'Auto' :
            (heights.length ? qualityFromHeight(heights[0]) : fallbackQuality || 'Auto'),
        language: languages.length > 1 ? 'multi' : languages[0] || 'unknown'
    };
}

async function resolveServer(server, page) {
    var urls;
    var headers = headersFor(page);
    var quality = 'Auto';
    var subtitles = [];
    if (mediaType(server.url)) {
        urls = [server.url];
    } else {
        var player = await followPlayer(server.url, page);
        if (!player) return [];
        if (mediaType(player.url)) {
            urls = [player.url];
        } else {
            var html = await player.response.text();
            var vidmoly = server.name.toLowerCase() === 'vidmoly' && vidmolyPlayer(html, player.url);
            if (vidmoly) {
                urls = vidmoly.urls;
                quality = vidmoly.quality;
                subtitles = vidmoly.subtitles;
                headers = playbackHeaders(player.url);
            } else {
                urls = publicSources(html, player.url);
                headers = headersFor(player.url);
            }
        }
    }
    var results = await Promise.allSettled(urls.map(function(url) { return probe(url, headers, quality); }));
    return results.filter(function(result) {
        return result.status === 'fulfilled' && result.value;
    }).map(function(result) {
        return Object.assign(result.value, { server: server.name, headers: headers, subtitles: subtitles });
    });
}

async function getStreams(tmdbId, mediaTypeName, season, episode, extraArgs) {
    try {
        var args = Object.assign({}, globalThis.__CALL_ARGS__ || {}, extraArgs || {});
        var movie = mediaTypeName === 'movie';
        if (!movie && mediaTypeName !== 'tv' && mediaTypeName !== 'anime') return [];
        var title = args.title || args.name || '';
        var year = String(args.year || args.releaseDate || args.firstAirDate || '').slice(0, 4);
        var alternateTitle = args.originalTitle || args.originalName || '';
        if (!title && /^\d+$/.test(String(tmdbId))) {
            var response = await request(TMDB_PROXY_URL + '/' + (movie ? 'movie' : 'tv') + '/' + tmdbId);
            if (!response.ok) return [];
            var info = await response.json();
            title = info.title || info.name || '';
            alternateTitle = info.original_title || info.original_name || '';
            year = String(info.release_date || info.first_air_date || '').slice(0, 4);
        }
        if (!title) return [];

        var page = await matchPage({ title: title, year: year, alternateTitle: alternateTitle }, movie);
        if (!page) return [];
        var seasonNumber = Number(season || args.season || 1);
        var episodeNumber = Number(episode || args.episode || 1);
        if (!movie) {
            if (!Number.isInteger(seasonNumber) || seasonNumber < 1 || !Number.isInteger(episodeNumber) || episodeNumber < 1) return [];
            page = await episodePage(page, seasonNumber, episodeNumber);
            if (!page) return [];
        }
        if (movie && !(year || page.year)) return [];
        var serverListUrl = pageVariable(page.html, 'pl_url', page.url);
        if (!serverListUrl) return [];
        var servers = findServers(await htmlAt(serverListUrl, page.url), page.url);
        var resolved = await Promise.allSettled(servers.map(function(server) {
            return resolveServer(server, page.url);
        }));
        var seen = new Set();
        var streams = [];
        var titlePrefix = movie ? title + ' (' + (year || page.year) + ')' :
            title + ' S' + String(seasonNumber).padStart(2, '0') + 'E' + String(episodeNumber).padStart(2, '0');
        resolved.forEach(function(result) {
            if (result.status !== 'fulfilled') return;
            result.value.forEach(function(stream) {
                if (seen.has(stream.url)) return;
                seen.add(stream.url);
                streams.push({
                    name: '1HD | ' + stream.server + ' (' + stream.quality + ')',
                    title: titlePrefix + ' - 1HD ' + stream.server + ' [' + stream.quality + ']',
                    url: stream.url,
                    quality: stream.quality,
                    type: stream.type,
                    provider: '1hd',
                    language: stream.language,
                    headers: stream.headers,
                    subtitles: stream.subtitles
                });
            });
        });
        return streams;
    } catch (_) {
        return [];
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { getStreams: getStreams };
}
if (typeof globalThis !== 'undefined') {
    globalThis.getStreams = getStreams;
}
