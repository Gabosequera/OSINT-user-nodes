(function() {
    'use strict';

    window.__igCapture = window.__igCapture || {
        usuarios: {},            // nodos únicos por ig_id (pk inmutable)
        relaciones: [],          // aristas (from_username)->(to_username), dedupeadas por par
        relacionesSeen: new Set(), // dedupe edges: clave "from->to"
        perfiles: {},        // stats consolidados por username (output final)
        xhrProfiles: {},     // stats crudos del backend GraphQL (fuente autoritativa)
        currentTarget: null,
        // === Enrichment activo (productor/consumidor) ===
        enrichQueue: [],            // FIFO de usernames pendientes
        enrichSeen: new Set(),      // dedupe: usernames ya encolados/procesados (lowercase)
        enrichEnabled: false,       // toggle UI — default OFF (usuario decide ir activo)
        enrichRunning: false,       // flag del worker (single-flight)
        enrichStopped: false,       // kill switch por 429/checkpoint
        enrichStats: { ok: 0, fail: 0 },
        igAppId: '936619743392459'  // sniffeable de cualquier request, default conocido
    };
    const state = window.__igCapture;
    // Migración por si la versión vieja del script ya estaba corriendo en la pestaña
    if (!state.xhrProfiles)  state.xhrProfiles = {};
    if (!state.usuarios)     state.usuarios = {};
    if (!state.relaciones)   state.relaciones = [];
    if (!state.relacionesSeen) state.relacionesSeen = new Set();
    if (!state.enrichQueue)  state.enrichQueue = [];
    if (!state.enrichSeen)   state.enrichSeen = new Set();
    if (!state.enrichStats)  state.enrichStats = { ok: 0, fail: 0 };
    if (typeof state.enrichEnabled !== 'boolean') state.enrichEnabled = false;
    if (typeof state.enrichRunning !== 'boolean') state.enrichRunning = false;
    if (typeof state.enrichStopped !== 'boolean') state.enrichStopped = false;
    if (!state.igAppId) state.igAppId = '936619743392459';

    // === PARSER DEL META TAG ===
    function parseProfileStats() {
        const result = {
            ig_id: null,
            followers: null,
            following: null,
            posts: null,
            full_name: null,
            is_verified: null,
            is_private: null,
            source_meta: null,
            source_dom: null,
            source_xhr: null
        };

        // === MÉTODO 0: XHR (autoritativo, viene del backend GraphQL de IG) ===
        // Lo poblamos desde los interceptors fetch/XHR cuando IG hace su request de perfil.
        // Es la única fuente que NO se desincroniza en navegación SPA.
        const targetLower = (state.currentTarget || '').toLowerCase();
        const xhrEntry = state.xhrProfiles[targetLower];
        if (xhrEntry) {
            result.source_xhr = {
                ig_id:       xhrEntry.ig_id       ?? null,
                followers:   xhrEntry.followers   ?? null,
                following:   xhrEntry.following   ?? null,
                posts:       xhrEntry.posts       ?? null,
                is_verified: xhrEntry.is_verified ?? null,
                is_private:  xhrEntry.is_private  ?? null,
            };
            if (xhrEntry.ig_id)                result.ig_id       = xhrEntry.ig_id;
            if (xhrEntry.full_name)            result.full_name   = xhrEntry.full_name;
            if (xhrEntry.is_verified !== null) result.is_verified = xhrEntry.is_verified;
            if (xhrEntry.is_private  !== null) result.is_private  = xhrEntry.is_private;
        }

        // === MÉTODO 1: og:description (rápido pero puede estar cacheado/desfasado) ===
        // OJO: en navegación SPA, el meta queda PEGADO al perfil anterior.
        // Validamos que el @username del meta coincida con el target actual.
        const currentTarget = state.currentTarget;
        const meta = document.querySelector('meta[property="og:description"]');
        if (meta) {
            const content = meta.getAttribute('content') || '';
            const userMatch = content.match(/\(@([\w._]+)\)/);
            const metaUser = userMatch ? userMatch[1].toLowerCase() : null;
            const metaMatchesTarget = currentTarget && metaUser === currentTarget.toLowerCase();

            if (metaMatchesTarget) {
                const numMatch = content.match(/([\d,\.]+)\s*(?:seguidores|followers)[,\s]+([\d,\.]+)\s*(?:seguidos|following)[,\s]+([\d,\.]+)\s*(?:publicaciones|posts)/i);
                if (numMatch) {
                    const toInt = s => parseInt(s.replace(/[.,]/g, ''), 10);
                    result.source_meta = {
                        followers: toInt(numMatch[1]),
                        following: toInt(numMatch[2]),
                        posts: toInt(numMatch[3])
                    };
                }
                const nameMatch = content.match(/de Instagram de (.+?)\s*\(@/i)
                               || content.match(/Instagram from (.+?)\s*\(@/i);
                if (nameMatch) result.full_name = nameMatch[1].trim();
            } else if (metaUser && currentTarget) {
                console.log(`[igCapture] meta desactualizado: meta=@${metaUser} vs target=@${currentTarget} — descartado`);
            }
        }

        // Fallback full_name desde document.title (se actualiza más rápido que el meta en SPA)
        // Formato típico: "Nombre Apellido (@usuario) • Instagram fotos y videos"
        if (!result.full_name && currentTarget) {
            const titleMatch = document.title.match(/^(.+?)\s*\(@([\w._]+)\)/);
            if (titleMatch && titleMatch[2].toLowerCase() === currentTarget.toLowerCase()) {
                result.full_name = titleMatch[1].trim();
                console.log(`[igCapture] full_name desde document.title: "${result.full_name}"`);
            }
        }

        // === MÉTODO 2: DOM live (más actualizado que el meta) ===
        // IG ahora usa href="#" + JS pushState, así que NO podemos anclar por href.
        // Estrategia: buscar por TEXTO VISIBLE ("seguidores"/"seguidos"/"publicaciones")
        // y extraer el número del span[title=NUM] hijo (valor exacto, sin abreviar).
        const RX = {
            followers: /seguidores|followers/i,
            following: /seguidos|seguidas|following/i,
            posts:     /publicacion|publicaciones|posts?/i,
        };

        // Convierte "1.234" / "1,234" / "1,2 mil" / "1.2K" / "1.5M" → int
        const parseCount = (raw) => {
            if (raw == null) return null;
            const s = String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
            const abbr = s.match(/^([\d.,]+)\s*(mil|k|m|b)$/i);
            if (abbr) {
                const num = parseFloat(abbr[1].replace(',', '.'));
                const mult = { mil: 1e3, k: 1e3, m: 1e6, b: 1e9 }[abbr[2].toLowerCase()];
                return Math.round(num * mult);
            }
            const digits = s.replace(/[^\d]/g, '');
            return digits ? parseInt(digits, 10) : null;
        };

        // Dado un nodo, extraer el número: prefiere span[title="NUM"], si no usa textContent
        const extractFromNode = (node) => {
            if (!node) return null;
            const titled = [...node.querySelectorAll('span[title]')]
                .find(s => /^[\d.,]+$/.test(s.getAttribute('title') || ''));
            if (titled) return parseCount(titled.getAttribute('title'));
            const txt = (node.textContent || '').trim();
            const m = txt.match(/([\d.,]+\s*(?:mil|k|m|b)?)/i);
            return m ? parseCount(m[1]) : null;
        };

        const methods = { followers: null, following: null, posts: null };
        let followersNum = null, followingNum = null, postsNum = null;

        // Estrategia A: anclar por texto visible
        const candidates = [...document.querySelectorAll(
            'header a, header div[role="link"], header button, header li, ' +
            'main a, main div[role="link"], main button, main li'
        )];

        // Preferimos el nodo MÁS CHICO que matchee (evita wrappers con varios números)
        const findBy = (rx) => {
            const matches = candidates.filter(el => {
                const txt = el.textContent || '';
                return rx.test(txt) && /\d/.test(txt);
            });
            matches.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length);
            return matches[0] || null;
        };

        const fNode = findBy(RX.followers);
        if (fNode) { const v = extractFromNode(fNode); if (v != null) { followersNum = v; methods.followers = 'text-anchor+title'; } }

        const gNode = findBy(RX.following);
        if (gNode) { const v = extractFromNode(gNode); if (v != null) { followingNum = v; methods.following = 'text-anchor+title'; } }

        const pNode = findBy(RX.posts);
        if (pNode) { const v = extractFromNode(pNode); if (v != null) { postsNum = v; methods.posts = 'text-anchor+title'; } }

        // Estrategia B (fallback): primeros 3 span[title=numérico] del header
        // Orden canónico en perfiles IG: publicaciones, seguidores, seguidos
        if (followersNum == null || followingNum == null || postsNum == null) {
            const header = document.querySelector('header') || document.querySelector('main');
            if (header) {
                const titled = [...header.querySelectorAll('span[title]')]
                    .filter(s => /^[\d.,]+$/.test(s.getAttribute('title') || ''))
                    .map(s => parseCount(s.getAttribute('title')));
                if (titled.length >= 3) {
                    if (postsNum     == null) { postsNum     = titled[0]; methods.posts     = 'header-order-fallback'; }
                    if (followersNum == null) { followersNum = titled[1]; methods.followers = 'header-order-fallback'; }
                    if (followingNum == null) { followingNum = titled[2]; methods.following = 'header-order-fallback'; }
                }
            }
        }

        if (followersNum != null || followingNum != null || postsNum != null) {
            result.source_dom = {
                followers: followersNum,
                following: followingNum,
                posts: postsNum,
                _methods: methods,
            };
            console.log('[igCapture] source_dom:', result.source_dom);
        } else {
            console.warn('[igCapture] source_dom falló — IG cambió el DOM. Revisar selectores.');
        }

        // === RESOLUCIÓN: prioridad xhr (backend) > dom (live) > meta (puede estar pegado) ===
        const xhr  = result.source_xhr  || {};
        const dom  = result.source_dom  || {};
        const meta_= result.source_meta || {};
        result.followers = xhr.followers ?? dom.followers ?? meta_.followers;
        result.following = xhr.following ?? dom.following ?? meta_.following;
        result.posts     = xhr.posts     ?? dom.posts     ?? meta_.posts;

        // Si ninguno funcionó, devuelve null
        if (result.followers === null && result.following === null && result.posts === null) {
            return null;
        }

        return result;
    }

//------------------------------------------------------------------------------------------------------------------------------------------

    // Guarda stats del perfil actual
    function captureCurrentProfile() {
        if (!state.currentTarget) return;
        const stats = parseProfileStats();
        if (!stats) return;

        // Preservar case original del username si lo tenemos por XHR (ej: JdGrateroly vs jdgrateroly de la URL)
        const xhrEntry = state.xhrProfiles[state.currentTarget.toLowerCase()];
        const canonicalUsername = (xhrEntry && xhrEntry.username) || state.currentTarget;

        const prev = state.perfiles[state.currentTarget] || {};
        // ig_id como PRIMER campo del objeto (identidad inmutable del perfil).
        // Si esta pasada no lo trajo pero lo teníamos antes, lo preservamos.
        const ig_id = stats.ig_id ?? prev.ig_id ?? null;
        const { ig_id: _drop, ...statsRest } = stats;
        state.perfiles[state.currentTarget] = {
            ig_id,
            username: canonicalUsername,
            ...statsRest,
            captured_at: new Date().toISOString()
        };

        // Solo loguea si cambió algo o es nuevo
        if (JSON.stringify(prev) !== JSON.stringify(state.perfiles[state.currentTarget])) {
            console.log(`[IG Capture] Perfil ${state.currentTarget}:`, stats);
            updateCounter();
        }
    }

    // === EXTRACCIÓN DE STATS DESDE RESPUESTAS DEL BACKEND (XHR/fetch) ===
    // Walker recursivo: busca objetos que tengan `username` + algún contador de perfil.
    // IG usa dos shapes según el endpoint:
    //   - Web GraphQL: { username, full_name, edge_followed_by:{count}, edge_follow:{count}, edge_owner_to_timeline_media:{count} }
    //   - API v1:      { username, full_name, follower_count, following_count, media_count }
    // Indexa en state.xhrProfiles[username_lower] = { followers, following, posts, full_name }
    function extractProfileStats(node, depth) {
        if (!node || typeof node !== 'object' || depth > 14) return false;
        let foundChange = false;
        if (Array.isArray(node)) {
            for (const item of node) {
                if (extractProfileStats(item, depth + 1)) foundChange = true;
            }
            return foundChange;
        }
        const username = node.username;
        if (typeof username === 'string' && username.length > 0 && username.length < 40) {
            const followers = node?.edge_followed_by?.count ?? node.follower_count ?? null;
            const following = node?.edge_follow?.count     ?? node.following_count ?? null;
            const posts     = node?.edge_owner_to_timeline_media?.count ?? node.media_count ?? null;
            const full_name = typeof node.full_name === 'string' ? node.full_name : null;
            // is_verified / is_private vienen como booleanos en ambos shapes (web GraphQL y API v1)
            const is_verified = typeof node.is_verified === 'boolean' ? node.is_verified : null;
            const is_private  = typeof node.is_private  === 'boolean' ? node.is_private  : null;
            // IG pk: inmutable, identifica al perfil para siempre.
            // Web GraphQL → node.id (string numérico). API v1 → node.pk (number) o node.pk_id (string).
            const rawId = node.pk ?? node.pk_id ?? node.id ?? null;
            const ig_id = (rawId != null && /^\d+$/.test(String(rawId))) ? String(rawId) : null;
            if (followers != null || following != null || posts != null || full_name != null
                || is_verified != null || is_private != null || ig_id != null) {
                const key = username.toLowerCase();
                const prev = state.xhrProfiles[key] || {};
                const merged = {
                    ig_id:    ig_id    ?? prev.ig_id    ?? null,
                    username,
                    followers: followers ?? prev.followers ?? null,
                    following: following ?? prev.following ?? null,
                    posts:     posts     ?? prev.posts     ?? null,
                    full_name: full_name ?? prev.full_name ?? null,
                    is_verified: is_verified ?? prev.is_verified ?? null,
                    is_private:  is_private  ?? prev.is_private  ?? null,
                    captured_at: new Date().toISOString()
                };
                const changed = prev.followers   !== merged.followers
                             || prev.following   !== merged.following
                             || prev.posts       !== merged.posts
                             || prev.full_name   !== merged.full_name
                             || prev.is_verified !== merged.is_verified
                             || prev.is_private  !== merged.is_private
                             || prev.ig_id       !== merged.ig_id;
                if (changed) {
                    state.xhrProfiles[key] = merged;
                    foundChange = true;
                    if (followers != null || following != null || posts != null) {
                        console.log(`[igCapture] xhr stats @${username}:`, {
                            followers: merged.followers, following: merged.following,
                            posts: merged.posts, full_name: merged.full_name,
                            is_verified: merged.is_verified, is_private: merged.is_private
                        });
                    }
                }
                // Productor del enrichment: si el merged sigue sin counts, encolar.
                // (maybeEnqueueEnrich dedupea contra enrichSeen y chequea xhrProfiles otra vez)
                if (merged.followers == null && merged.following == null) {
                    maybeEnqueueEnrich(username);
                }
            }
        }
        for (const k in node) {
            if (Object.prototype.hasOwnProperty.call(node, k)) {
                if (extractProfileStats(node[k], depth + 1)) foundChange = true;
            }
        }
        return foundChange;
    }

    function processProfileResponse(url, jsonText) {
        let data;
        try { data = JSON.parse(jsonText); } catch (e) { return; }
        const changed = extractProfileStats(data, 0);
        // Si la data nueva afecta al perfil que estamos viendo, refrescamos el snapshot.
        if (changed && state.currentTarget && state.xhrProfiles[state.currentTarget.toLowerCase()]) {
            captureCurrentProfile();
        }
    }

    // === ENRICHMENT WORKER (productor/consumidor) ===
    // Productor: el walker, después de mergear cada user, llama maybeEnqueueEnrich()
    // si el merged sigue sin counts. Consumidor: enrichWorker() pulla con jitter
    // y dispara fetch al endpoint web_profile_info. La respuesta entra sola por
    // el interceptor → walker → xhrProfiles. Así no bloquea la captura pasiva.

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    function maybeEnqueueEnrich(username) {
        if (!username || typeof username !== 'string') return;
        if (state.enrichStopped) return;
        const key = username.toLowerCase();
        if (state.enrichSeen.has(key)) return;
        const existing = state.xhrProfiles[key];
        // Si ya tenemos counts (visita o hover previo), no hace falta enriquecer
        if (existing && (existing.followers != null || existing.following != null)) return;
        state.enrichSeen.add(key);
        state.enrichQueue.push(username);
        // Dispara worker si está habilitado y no corriendo
        if (state.enrichEnabled && !state.enrichRunning && !state.enrichStopped) {
            startEnrichWorker();
        }
        updateCounter();
    }

    async function enrichOnce(username) {
        const url = `/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`;
        const resp = await window.fetch(url, {
            method: 'GET',
            credentials: 'include',
            headers: {
                'x-ig-app-id': state.igAppId,
                'x-requested-with': 'XMLHttpRequest',
                'accept': '*/*'
            }
        });
        // 429 (rate limit) o 401/403 (sesión/checkpoint) → freno duro
        if (resp.status === 429 || resp.status === 401 || resp.status === 403) {
            return { stop: true, reason: `HTTP ${resp.status}` };
        }
        // El body lo procesa el interceptor de fetch (porque web_profile_info matchea isProfileURL).
        // Igual peeked para detectar checkpoints que vienen con 200 pero body de challenge.
        try {
            const txt = await resp.clone().text();
            if (/checkpoint_required|challenge_required|"spam":\s*true/i.test(txt)) {
                return { stop: true, reason: 'checkpoint/challenge en body' };
            }
        } catch (e) {}
        return { stop: false };
    }

    async function startEnrichWorker() {
        if (state.enrichRunning) return;
        if (state.enrichStopped) return;
        if (!state.enrichEnabled) return;
        state.enrichRunning = true;
        try {
            while (state.enrichEnabled && !state.enrichStopped && state.enrichQueue.length > 0) {
                const username = state.enrichQueue.shift();
                const delay = 1500 + Math.floor(Math.random() * 2500); // 1.5–4s jitter
                await sleep(delay);
                if (!state.enrichEnabled || state.enrichStopped) {
                    // Devolvemos a la cola por si se reanuda
                    state.enrichQueue.unshift(username);
                    break;
                }
                try {
                    const r = await enrichOnce(username);
                    if (r.stop) {
                        state.enrichStopped = true;
                        state.enrichEnabled = false;
                        state.enrichQueue.unshift(username);
                        console.error(`[igCapture] enrichment DETENIDO en @${username}: ${r.reason}. Esperá 30+ min antes de reintentar.`);
                        try { alert(`IG Capture: enrichment detenido (${r.reason}). Sesión rate-limitada o requiere checkpoint. Esperá 30+ min.`); } catch (_) {}
                        break;
                    }
                    state.enrichStats.ok++;
                } catch (e) {
                    state.enrichStats.fail++;
                    console.warn(`[igCapture] enrich falló @${username}:`, e && e.message);
                }
                updateCounter();
            }
        } finally {
            state.enrichRunning = false;
            updateCounter();
        }
    }

    // URLs donde IG manda data de perfil. Mantenelo amplio: el walker filtra por shape.
    function isProfileURL(url) {
        if (typeof url !== 'string') return false;
        return /web_profile_info|\/graphql\/|\/api\/graphql|\/api\/v1\/users\/|PolarisProfile|ProfilePage/i.test(url);
    }

    // === PROCESAMIENTO DE FRIENDSHIPS ===
    // Modelo: nodos únicos en state.usuarios (por ig_id), aristas en state.relaciones
    // (dedupeadas por par from_username->to_username). Mapea 1:1 a Neo4j (User)-[:FOLLOWS]->(User).
    function processFriendshipsResponse(url, jsonText) {
        try {
            const data = JSON.parse(jsonText);
            const users = data.users || [];
            const target = state.currentTarget;
            // Determinar dirección de la arista según endpoint:
            //   /followers → cada user del array SIGUE a target  → (user)-[:FOLLOWS]->(target)
            //   /following → target SIGUE a cada user del array  → (target)-[:FOLLOWS]->(user)
            const isFollowers = /\/followers/.test(url);
            const isFollowing = /\/following/.test(url);
            const now = new Date().toISOString();
            let nuevosNodos = 0, nuevasAristas = 0;

            users.forEach(u => {
                const uid = u.pk || u.id;
                if (!uid) return;
                const idStr = String(uid);

                // 1) Upsert del NODO usuario
                const prev = state.usuarios[idStr];
                state.usuarios[idStr] = {
                    ig_id: idStr,
                    username: u.username,
                    full_name: u.full_name || (prev && prev.full_name) || '',
                    is_private:  typeof u.is_private  === 'boolean' ? u.is_private  : (prev ? prev.is_private  : null),
                    is_verified: typeof u.is_verified === 'boolean' ? u.is_verified : (prev ? prev.is_verified : null),
                    first_seen_at: prev ? prev.first_seen_at : now,
                    last_seen_at:  now
                };
                if (!prev) nuevosNodos++;

                // 2) Append de la ARISTA (si sabemos a quién estamos scrappeando)
                if (target && (isFollowers || isFollowing)) {
                    const from = isFollowers ? u.username : target;
                    const to   = isFollowers ? target     : u.username;
                    const key  = `${from}->${to}`;
                    if (!state.relacionesSeen.has(key)) {
                        state.relacionesSeen.add(key);
                        state.relaciones.push({
                            from_username: from,
                            to_username:   to,
                            type: 'FOLLOWS',
                            source: isFollowers ? 'followers_endpoint' : 'following_endpoint',
                            captured_at: now
                        });
                        nuevasAristas++;
                    }
                }
            });

            if (nuevosNodos > 0 || nuevasAristas > 0) {
                console.log(`[IG Capture] +${nuevosNodos} nodos, +${nuevasAristas} aristas (total: ${Object.keys(state.usuarios).length} nodos / ${state.relaciones.length} aristas)`);
                updateCounter();
            }
        } catch (e) {
            console.log('[IG Capture] error parseando friendships:', e);
        }
    }

    function isFriendshipsURL(url) {
        return typeof url === 'string'
            && url.includes('/friendships/')
            && (url.includes('/following') || url.includes('/followers'));
    }

    // === SNIFFER de x-ig-app-id (lo guardamos para nuestras requests de enrichment) ===
    function sniffAppId(headersLike) {
        if (!headersLike) return;
        try {
            if (typeof headersLike.get === 'function') {
                const v = headersLike.get('x-ig-app-id');
                if (v) state.igAppId = v;
            } else if (typeof headersLike === 'object') {
                for (const k in headersLike) {
                    if (k.toLowerCase() === 'x-ig-app-id' && headersLike[k]) {
                        state.igAppId = String(headersLike[k]);
                    }
                }
            }
        } catch (e) {}
    }

    // === INTERCEPTOR FETCH ===
    const origFetch = window.fetch;
    window.fetch = async function(...args) {
        // Sniff app id de cualquier request real de IG antes de mandarla
        if (args[0] instanceof Request) sniffAppId(args[0].headers);
        else if (args[1] && args[1].headers) sniffAppId(args[1].headers);

        const response = await origFetch.apply(this, args);
        const url = args[0] instanceof Request ? args[0].url : args[0];
        const isFriendships = isFriendshipsURL(url);
        const isProfile     = isProfileURL(url);
        if (isFriendships || isProfile) {
            // Una sola lectura del body, despachamos a ambos procesadores
            response.clone().text().then(txt => {
                if (isFriendships) processFriendshipsResponse(url, txt);
                if (isProfile || isFriendships) processProfileResponse(url, txt);
            }).catch(() => {});
        }
        return response;
    };

    // === INTERCEPTOR XHR ===
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
        this.__url = url;
        return origOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
        if (typeof name === 'string' && name.toLowerCase() === 'x-ig-app-id' && value) {
            state.igAppId = String(value);
        }
        return origSetHeader.call(this, name, value);
    };

    XMLHttpRequest.prototype.send = function(...args) {
        const url = this.__url;
        const isFriendships = isFriendshipsURL(url);
        const isProfile     = isProfileURL(url);
        if (isFriendships || isProfile) {
            this.addEventListener('load', function() {
                if (this.status >= 200 && this.status < 300) {
                    if (isFriendships) processFriendshipsResponse(url, this.responseText);
                    if (isProfile || isFriendships) processProfileResponse(url, this.responseText);
                }
            });
        }
        return origSend.apply(this, args);
    };

    // === DETECCIÓN DE NAVEGACIÓN ===
    function detectCurrentTarget() {
        const match = window.location.pathname.match(/^\/([^\/]+)\/?/);
        if (match && !['p', 'reel', 'explore', 'direct', 'accounts', 'stories'].includes(match[1])) {
            if (state.currentTarget !== match[1]) {
                state.currentTarget = match[1];
                updateCounter();
                // Cuando cambia el target, intenta capturar el perfil (con delay para que cargue el meta)
                setTimeout(captureCurrentProfile, 800);
                setTimeout(captureCurrentProfile, 2000);  // retry por si carga lento
            }
        }
    }

    setInterval(detectCurrentTarget, 1000);
    // También observa cambios en el <head> para capturar cuando se actualiza el meta
    const observer = new MutationObserver(() => captureCurrentProfile());
    if (document.head) {
        observer.observe(document.head, { childList: true, subtree: true, attributes: true });
    } else {
        document.addEventListener('DOMContentLoaded', () => {
            observer.observe(document.head, { childList: true, subtree: true, attributes: true });
        });
    }

    // === UI ===
    function makeUI() {
        if (document.getElementById('ig-capture-ui')) return;

        const container = document.createElement('div');
        container.id = 'ig-capture-ui';
        container.style.cssText = `
            position: fixed;
            bottom: 20px;
            right: 20px;
            z-index: 999999;
            display: flex;
            flex-direction: column;
            gap: 8px;
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
        `;

        const counter = document.createElement('div');
        counter.id = 'ig-capture-counter';
        counter.style.cssText = `
            background: #1a1a1a;
            color: #fff;
            padding: 10px 12px;
            border-radius: 8px;
            font-size: 12px;
            border: 1px solid #333;
            min-width: 180px;
        `;
        counter.textContent = 'Capturados: 0';

        const exportBtn = document.createElement('button');
        exportBtn.textContent = '⬇ Export JSON';
        exportBtn.style.cssText = btnStyle('#0095f6');
        exportBtn.onclick = exportData;

        const enrichBtn = document.createElement('button');
        enrichBtn.id = 'ig-capture-enrich-btn';
        enrichBtn.style.cssText = btnStyle('#262626');
        enrichBtn.onclick = () => {
            if (state.enrichStopped) {
                if (!confirm('El enrichment fue detenido por rate-limit/checkpoint. ¿Reanudar igual? (recomendado: esperá 30+ min)')) return;
                state.enrichStopped = false;
            }
            state.enrichEnabled = !state.enrichEnabled;
            if (state.enrichEnabled) {
                console.log(`[igCapture] enrichment ON — cola: ${state.enrichQueue.length}`);
                startEnrichWorker();
            } else {
                console.log('[igCapture] enrichment OFF (pausado)');
            }
            updateCounter();
        };

        const resetBtn = document.createElement('button');
        resetBtn.textContent = '🗑 Reset';
        resetBtn.style.cssText = btnStyle('#262626');
        resetBtn.onclick = () => {
            if (confirm('¿Borrar todos los capturados?')) {
                state.usuarios = {};
                state.relaciones = [];
                state.relacionesSeen = new Set();
                state.perfiles = {};
                state.xhrProfiles = {};
                state.enrichQueue = [];
                state.enrichSeen = new Set();
                state.enrichStats = { ok: 0, fail: 0 };
                state.enrichStopped = false;
                state.enrichEnabled = false;
                updateCounter();
            }
        };

        container.appendChild(counter);
        container.appendChild(exportBtn);
        container.appendChild(enrichBtn);
        container.appendChild(resetBtn);
        document.body.appendChild(container);
    }

    function btnStyle(bg) {
        return `padding: 8px 12px; background: ${bg}; color: white;
                border: none; border-radius: 8px; cursor: pointer;
                font-size: 12px; font-weight: 600;`;
    }

    function updateCounter() {
        const c = document.getElementById('ig-capture-counter');
        if (!c) return;

        const target = state.currentTarget || '—';
        const stats = state.perfiles[target];
        const perfilesCount = Object.keys(state.perfiles).length;
        const xhrCount = Object.keys(state.xhrProfiles).length;

        const usuariosCount = Object.keys(state.usuarios).length;
        const relacionesCount = state.relaciones.length;
        let html = `<b>Usuarios (nodos):</b> ${usuariosCount}<br>
                    <b>Relaciones (aristas):</b> ${relacionesCount}<br>
                    <b>Perfiles visitados:</b> ${perfilesCount}<br>
                    <b>Perfiles XHR (incl. hover):</b> ${xhrCount}<br>
                    <span style="font-size:10px;opacity:0.7">target: ${target}</span>`;

        // Estado del enrichment
        const enrichStatus = state.enrichStopped ? '⛔ detenido (rate-limit)'
                           : state.enrichEnabled ? (state.enrichRunning ? '🟢 corriendo' : '🟡 esperando cola')
                           : '⚪ apagado';
        html += `<br><span style="font-size:10px;opacity:0.8">
                 enrich: ${enrichStatus}<br>
                 cola: ${state.enrichQueue.length} · ok: ${state.enrichStats.ok} · fail: ${state.enrichStats.fail}
                 </span>`;

        if (stats) {
            const fname = stats.full_name ? ` — <i>${stats.full_name}</i>` : '';
            const badges = [
                stats.is_verified === true ? '✓ verificado' : null,
                stats.is_private  === true ? '🔒 privado'  : null
            ].filter(Boolean).join(' · ');
            html += `<br><span style="font-size:10px;opacity:0.8">
                     @${stats.username}${fname}<br>
                     ${stats.followers} followers · ${stats.following} following · ${stats.posts} posts
                     ${badges ? `<br>${badges}` : ''}
                     </span>`;
        }

        c.innerHTML = html;

        // Sync texto del botón de enrich
        const eb = document.getElementById('ig-capture-enrich-btn');
        if (eb) {
            if (state.enrichStopped)      eb.textContent = '⛔ Enrich (detenido)';
            else if (state.enrichEnabled) eb.textContent = `⏸ Enrich ON (${state.enrichQueue.length})`;
            else                          eb.textContent = `▶ Enrich OFF (${state.enrichQueue.length})`;
        }
    }

    function exportData() {
        const hasData = Object.keys(state.usuarios).length > 0
                     || Object.keys(state.perfiles).length > 0
                     || Object.keys(state.xhrProfiles).length > 0;
        if (!hasData) {
            alert('No hay datos capturados aún');
            return;
        }

        // Backfill full_name desde xhrProfiles (a veces friendships no lo trae)
        const usuariosArr = Object.values(state.usuarios).map(u => {
            if (u.full_name && u.full_name.trim()) return u;
            const xhr = u.username && state.xhrProfiles[u.username.toLowerCase()];
            if (xhr && xhr.full_name) {
                return { ...u, full_name: xhr.full_name, full_name_source: 'xhr_backfill' };
            }
            return u;
        });

        const payload = {
            exported_at: new Date().toISOString(),
            schema_version: 3,
            usuarios:    usuariosArr,            // NODOS únicos por ig_id, listos para MERGE en Neo4j
            relaciones:  state.relaciones,       // ARISTAS (FOLLOWS) dedupeadas por par from->to
            perfiles:    state.perfiles,         // perfiles que el usuario visitó (con resolución xhr/dom/meta + sources)
            xhr_profiles: state.xhrProfiles      // TODOS los perfiles vistos por XHR (hovers, friendships, etc.)
        };

        const blob = new Blob([JSON.stringify(payload, null, 2)],
                              { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ig_capture_${state.currentTarget || 'export'}_${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(url);
    }

    if (document.body) {
        makeUI();
        detectCurrentTarget();
    } else {
        document.addEventListener('DOMContentLoaded', () => {
            makeUI();
            detectCurrentTarget();
        });
    }

    console.log('[IG Capture v1.8] Modelo grafo: usuarios (nodos) + relaciones (aristas FOLLOWS) para Neo4j.');
})();