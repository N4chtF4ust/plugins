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

function decodeBase64(value) {
    return Uint8Array.from(atob(value), function(char) { return char.charCodeAt(0); });
}

function hex(bytes) {
    return Array.from(bytes, function(byte) { return byte.toString(16).padStart(2, '0'); }).join('');
}

async function sha256(text) {
    return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

function stringField(html, name) {
    var pattern = new RegExp('(?:^|[,{])\\s*(?:"' + name + '"|' + name + ')\\s*:\\s*("(?:\\\\.|[^"\\\\])*")');
    var match = html.match(pattern);
    return match ? JSON.parse(match[1]) : '';
}

// The embed emits a small WebAssembly module containing a per-response byte
// transform and playlist decoding data. QuickJS does not execute WebAssembly.
// Read the specific generated format and evaluate only its integer operations.
function readWasmPayload(encoded) {
    var bytes = decodeBase64(encoded);
    var cursor = 8;
    function leb(signed) {
        var value = 0;
        var shift = 0;
        var byte;
        do {
            if (cursor >= bytes.length || shift >= 35) throw new Error('Invalid WebAssembly integer');
            byte = bytes[cursor++];
            value |= (byte & 127) << shift;
            shift += 7;
        } while (byte & 128);
        if (signed && shift < 32 && (byte & 64)) value |= -1 << shift;
        return value;
    }
    function expect(expected) {
        for (var i = 0; i < expected.length; i++) {
            if (bytes[cursor++] !== parseInt(expected[i], 16)) throw new Error('Unexpected WebAssembly layout');
        }
    }
    function expectHex(value) { expect(value.match(/../g)); }
    if (hex(bytes.slice(0, 8)) !== '0061736d01000000') throw new Error('Invalid WebAssembly module');
    var operations = [];
    var multiplier;
    var playlistKey;
    while (cursor < bytes.length) {
        var section = bytes[cursor++];
        var sectionLength = leb(false);
        var end = cursor + sectionLength;
        if (sectionLength < 0 || end > bytes.length) throw new Error('Invalid WebAssembly section');
        if (section === 10) {
            if (leb(false) !== 3) throw new Error('Unexpected WebAssembly functions');
            var setterLength = leb(false);
            var setterEnd = cursor + setterLength;
            expectHex('00200024000b');
            if (cursor !== setterEnd) throw new Error('Unexpected WebAssembly setter');
            var functionLength = leb(false);
            var functionEnd = cursor + functionLength;
            expectHex('01037f4100210503400240200520044f0d00200020056a2d0000200120056a2d000073200220056a2d0000732106');
            while (cursor < functionEnd && !(bytes[cursor] === 0x20 && bytes[cursor + 1] === 5)) {
                var opcode = bytes[cursor++];
                if (opcode === 0x20 || opcode === 0x21) {
                    if (leb(false) !== 6) throw new Error('Unexpected WebAssembly local');
                    operations.push([opcode, 6]);
                } else if (opcode === 0x41) {
                    operations.push([opcode, leb(true)]);
                } else if ([0x6a, 0x6b, 0x6c, 0x71, 0x72, 0x73, 0x74, 0x76].includes(opcode)) {
                    operations.push([opcode]);
                } else throw new Error('Unexpected WebAssembly operation');
            }
            expectHex('200541');
            multiplier = leb(true);
            expectHex('6c23006a41ff0171210720062007732106200320056a20063a0000200541016a21050c010b0b0b');
            if (cursor !== functionEnd) throw new Error('Unexpected WebAssembly transform');
            var keyFunctionLength = leb(false);
            var keyFunctionEnd = cursor + keyFunctionLength;
            expectHex('01017f4100210003400240200041204f0d0041901020006a41d00f20006a2d000041f00f20006a2d0000733a0000200041016a21000c010b0b4190100b');
            if (cursor !== keyFunctionEnd || cursor !== end) throw new Error('Unexpected WebAssembly key function');
        } else if (section === 11) {
            if (leb(false) !== 1) throw new Error('Unexpected WebAssembly data segments');
            expectHex('0041d00f0b');
            if (leb(false) !== 64 || cursor + 64 !== end) throw new Error('Unexpected playlist data');
            playlistKey = bytes.slice(cursor, cursor + 32).map(function(byte, i) { return byte ^ bytes[cursor + 32 + i]; });
        }
        cursor = end;
    }
    if (!playlistKey || multiplier === undefined || !operations.length) throw new Error('Missing playback payload');
    return {
        playlistKey: playlistKey,
        combine: function(first, second, third, seed) {
            if (first.length !== second.length || first.length !== third.length) throw new Error('Invalid token fragments');
            return first.map(function(byte, index) {
                var value = byte ^ second[index] ^ third[index];
                var stack = [];
                operations.forEach(function(op) {
                    if (op[0] === 0x20) stack.push(value);
                    else if (op[0] === 0x21) value = stack.pop();
                    else if (op[0] === 0x41) stack.push(op[1]);
                    else {
                        var b = stack.pop();
                        var a = stack.pop();
                        switch (op[0]) {
                            case 0x6a: stack.push((a + b) | 0); break;
                            case 0x6b: stack.push((a - b) | 0); break;
                            case 0x6c: stack.push(Math.imul(a, b)); break;
                            case 0x71: stack.push(a & b); break;
                            case 0x72: stack.push(a | b); break;
                            case 0x73: stack.push(a ^ b); break;
                            case 0x74: stack.push(a << b); break;
                            case 0x76: stack.push(a >>> b); break;
                        }
                    }
                });
                if (stack.length || value === undefined) throw new Error('Invalid playback transform');
                return value ^ ((index * multiplier + seed) & 255);
            });
        }
    };
}

async function flixCloudManifest(html, player, headers) {
    var seed = stringField(html, 'obfuscation_seed');
    var encoded = stringField(html, 'w_payload');
    if (!/^[a-f0-9]{16}$/i.test(seed) || !encoded) return null;
    var payload = readWasmPayload(encoded);
    var field = seed;
    for (var i = 0; i < 3; i++) field = await sha256(field + i);
    var secondField = field;
    for (var j = 0; j < 3; j++) secondField = await sha256(secondField + j);
    var token = stringField(html, field.slice(48, 64) + '_' + field.slice(56, 64));
    var first = stringField(html, 'kf_' + field.slice(8, 16));
    var second = stringField(html, secondField.slice(0, 16) + '_' + secondField.slice(16, 24));
    var iv = stringField(html, 'ivf_' + field.slice(16, 24));
    if (!token || !first || !second || !iv) return null;
    var tokenResponse = await request(new URL('/api/m3u8/' + encodeURIComponent(token), player).href, headers);
    if (!tokenResponse.ok) return null;
    var values = await tokenResponse.json();
    var third = values[(await sha256(token + 'key')).slice(0, 10)];
    var encrypted = values[(await sha256(token + 'vid')).slice(0, 10)];
    if (!third || !encrypted) return null;
    var combined = payload.combine(decodeBase64(first), decodeBase64(second), decodeBase64(third), parseInt(seed.slice(0, 8), 16));
    var password = await crypto.subtle.importKey('raw', combined, { name: 'PBKDF2' }, false, ['deriveBits']);
    var keyBytes = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: new TextEncoder().encode(seed), iterations: 1000, hash: 'SHA-256' }, password, 256));
    for (var k = 0; k < keyBytes.length; k++) keyBytes[k] ^= seed.charCodeAt(k % seed.length);
    var aes = await crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', keyBytes), { name: 'AES-CBC' }, false, ['decrypt']);
    var plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: decodeBase64(iv) }, aes, decodeBase64(encrypted));
    var url = httpUrl(new TextDecoder().decode(plain), player);
    return url && mediaType(url) === 'm3u8' ? { url: url, key: payload.playlistKey } : null;
}

function decodePlaylist(text, key) {
    if (/^\s*#EXTM3U\b/.test(text)) return text;
    var bytes = decodeBase64(text.trim());
    var decoded = new TextDecoder().decode(bytes.map(function(byte, i) { return byte ^ key[i % key.length]; }));
    return /^\s*#EXTM3U\b/.test(decoded) ? decoded : '';
}

async function verifyFlixCloud(manifest, headers) {
    var response = await request(manifest.url, headers);
    if (!response.ok) return null;
    var playlist = decodePlaylist(await response.text(), manifest.key);
    if (!playlist) return null;
    var base = response.url || manifest.url;
    var variant = playlist.match(/#EXT-X-STREAM-INF:[^\r\n]*\r?\n([^#\r\n]+)/);
    var children = variant ? [httpUrl(variant[1].trim(), base)] : [];
    var audioTracks = playlist.match(/#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO[^\r\n]*/gi) || [];
    if (audioTracks.length) {
        var defaultAudio = audioTracks.find(function(track) { return /\bDEFAULT=YES\b/i.test(track); }) || audioTracks[0];
        var uri = defaultAudio.match(/\bURI="([^"]+)"/i);
        if (uri) children.push(httpUrl(uri[1], base));
    }
    async function verifyMedia(mediaUrl, media) {
        if (!mediaUrl) return false;
        if (!media) {
            var child = await request(mediaUrl, headers);
            if (!child.ok) return false;
            mediaUrl = child.url || mediaUrl;
            media = decodePlaylist(await child.text(), manifest.key);
        }
        var segment = media.match(/#EXTINF:[^\r\n]*\r?\n([^#\r\n]+)/);
        if (!segment) return false;
        var segmentUrl = httpUrl(segment[1].trim(), mediaUrl);
        if (!segmentUrl) return false;
        var keyTag = media.match(/#EXT-X-KEY:METHOD=AES-128,[^\r\n]*URI="([^"]+)"/i);
        var mediaKey;
        if (keyTag) {
            var keyUrl = httpUrl(keyTag[1], mediaUrl);
            if (!keyUrl) return false;
            mediaKey = await request(keyUrl, headers);
            if (!mediaKey.ok || (await mediaKey.arrayBuffer()).byteLength !== 16) return false;
        }
        var probe = await request(segmentUrl, Object.assign({}, headers, { Range: 'bytes=0-1023' }));
        if (!probe.ok) return false;
        var mime = probe.headers.get('content-type') || '';
        return /^(?:video\/|audio\/|application\/octet-stream)/i.test(mime) || Boolean(mediaKey && /^image\//i.test(mime));
    }
    if (children.length) {
        var checked = await Promise.allSettled(Array.from(new Set(children)).map(function(url) { return verifyMedia(url); }));
        if (!checked.every(function(result) { return result.status === 'fulfilled' && result.value; })) return null;
    } else if (!await verifyMedia(base, playlist)) return null;
    var heights = new Set(Array.from(playlist.matchAll(/RESOLUTION=\d+x(\d+)/gi), function(m) { return Number(m[1]); }));
    var languages = new Set(Array.from(playlist.matchAll(/#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO[^\r\n]*LANGUAGE="([^"]+)"/gi), function(m) { return m[1].toLowerCase(); }));
    return {
        quality: heights.size > 1 ? 'Auto' : (heights.size ? (Array.from(heights)[0] === 2160 ? '4K 2160p' : Array.from(heights)[0] + 'p') : 'Auto'),
        languages: Array.from(languages),
        adaptive: heights.size > 1,
        playlist: playlist
    };
}

function flixCloudSubtitles(html, player, headers) {
    var match = html.match(/\bsubtitles\s*:\s*\[([^\]]*)\]/);
    if (!match) return [];
    return (match[1].match(/\{[^{}]*\}/g) || []).map(function(entry) {
        var url = httpUrl(stringField(entry, 'url'), player);
        var language = stringField(entry, 'language');
        var format = stringField(entry, 'format');
        if (!url || !language || !/^(?:ass|ssa|srt|vtt)$/i.test(format)) return null;
        return { url: url, lang: language, language: language, name: language, headers: headers };
    }).filter(Boolean);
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
        links = mediaLinks(html, player);
        var origin = new URL(player).origin;
        headers = Object.assign(headersFor(origin + '/'), { Origin: origin });
        if (!links.length && globalThis.__MLA_HLS_XOR__ === true && stringField(html, 'w_payload')) {
            var manifest = await flixCloudManifest(html, player, headersFor(player));
            if (!manifest) return [];
            var verified = await verifyFlixCloud(manifest, headers);
            if (!verified) return [];
            var language = verified.languages.length > 1 ? 'multi' : verified.languages[0] || meta.originalLanguage || 'unknown';
            language = { ja: 'jpn', en: 'eng', zh: 'zho', ko: 'kor' }[language] || language;
            var label = server.serverName || 'Server';
            var audio = verified.languages.length > 1 ? 'MULTI · ' + verified.languages.join(' · ').toUpperCase() : language.toUpperCase();
            return [{
                name: 'Reanime | ' + label + ' [' + audio + '] (' + verified.quality + ')',
                title: prefix + ' [' + audio + '] - Reanime ' + label + ' [' + verified.quality + ']',
                url: manifest.url.split('#')[0] + '#mla-hls-xor=' + hex(manifest.key),
                quality: verified.quality, type: 'm3u8', provider: 'reanime',
                language: language, server: label, streamType: verified.adaptive ? 'Adaptive HLS' : 'HLS',
                isAdaptive: verified.adaptive, manifestContent: verified.playlist,
                headers: headers, subtitles: flixCloudSubtitles(html, player, headers)
            }];
        }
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
        if (!streams.size && uniqueServers.size && typeof __native_fetch === 'undefined' && globalThis.__MLA_HLS_XOR__ !== true) {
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
