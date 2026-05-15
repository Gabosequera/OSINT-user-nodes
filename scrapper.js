(function() {
    'use strict';

    window.__igCapture = window.__igCapture || {
        capturados: [],
        seen: new Set(),
        perfiles: {},        // stats consolidados por username (output final)
        xhrProfiles: {},     // stats crudos del backend GraphQL (fuente autoritativa)
        currentTarget: null
    };
    const state = window.__igCapture;
    // Migración por si la versión vieja del script ya estaba corriendo en la pestaña
    if (!state.xhrProfiles) state.xhrProfiles = {};

    // === PARSER DEL META TAG ===
    function parseProfileStats() {
        const result = {
            followers: null,
            following: null,
            posts: null,
            full_name: null,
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
                followers: xhrEntry.followers ?? null,
                following: xhrEntry.following ?? null,
                posts:     xhrEntry.posts     ?? null,
            };
            if (xhrEntry.full_name) result.full_name = xhrEntry.full_name;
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

        const prev = state.perfiles[state.currentTarget] || {};
        state.perfiles[state.currentTarget] = {
            username: state.currentTarget,
            ...stats,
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
            if (followers != null || following != null || posts != null || full_name != null) {
                const key = username.toLowerCase();
                const prev = state.xhrProfiles[key] || {};
                const merged = {
                    username,
                    followers: followers ?? prev.followers ?? null,
                    following: following ?? prev.following ?? null,
                    posts:     posts     ?? prev.posts     ?? null,
                    full_name: full_name ?? prev.full_name ?? null,
                    captured_at: new Date().toISOString()
                };
                const changed = prev.followers !== merged.followers
                             || prev.following !== merged.following
                             || prev.posts     !== merged.posts
                             || prev.full_name !== merged.full_name;
                if (changed) {
                    state.xhrProfiles[key] = merged;
                    foundChange = true;
                    if (followers != null || following != null || posts != null) {
                        console.log(`[igCapture] xhr stats @${username}:`, {
                            followers: merged.followers, following: merged.following,
                            posts: merged.posts, full_name: merged.full_name
                        });
                    }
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

    // URLs donde IG manda data de perfil. Mantenelo amplio: el walker filtra por shape.
    function isProfileURL(url) {
        if (typeof url !== 'string') return false;
        return /web_profile_info|\/graphql\/|\/api\/graphql|\/api\/v1\/users\/|PolarisProfile|ProfilePage/i.test(url);
    }

    // === PROCESAMIENTO DE FRIENDSHIPS ===
    function processFriendshipsResponse(url, jsonText) {
        try {
            const data = JSON.parse(jsonText);
            const users = data.users || [];
            let nuevos = 0;

            users.forEach(u => {
                const uid = u.pk || u.id;
                if (uid && !state.seen.has(uid)) {
                    state.seen.add(uid);
                    state.capturados.push({
                        id: uid,
                        username: u.username,
                        full_name: u.full_name || '',
                        is_private: u.is_private,
                        is_verified: u.is_verified,
                        captured_from: state.currentTarget || 'unknown'
                    });
                    nuevos++;
                }
            });

            if (nuevos > 0) {
                console.log(`[IG Capture] +${nuevos} (total: ${state.capturados.length})`);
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

    // === INTERCEPTOR FETCH ===
    const origFetch = window.fetch;
    window.fetch = async function(...args) {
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

    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
        this.__url = url;
        return origOpen.call(this, method, url, ...rest);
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

        const resetBtn = document.createElement('button');
        resetBtn.textContent = '🗑 Reset';
        resetBtn.style.cssText = btnStyle('#262626');
        resetBtn.onclick = () => {
            if (confirm('¿Borrar todos los capturados?')) {
                state.capturados = [];
                state.seen.clear();
                state.perfiles = {};
                updateCounter();
            }
        };

        container.appendChild(counter);
        container.appendChild(exportBtn);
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

        let html = `<b>Capturados:</b> ${state.capturados.length}<br>
                    <b>Perfiles:</b> ${perfilesCount}<br>
                    <span style="font-size:10px;opacity:0.7">target: ${target}</span>`;

        if (stats) {
            html += `<br><span style="font-size:10px;opacity:0.8">
                     ${stats.followers} followers · ${stats.following} following · ${stats.posts} posts
                     </span>`;
        }

        c.innerHTML = html;
    }

    function exportData() {
        if (state.capturados.length === 0 && Object.keys(state.perfiles).length === 0) {
            alert('No hay datos capturados aún');
            return;
        }

        const payload = {
            exported_at: new Date().toISOString(),
            perfiles: state.perfiles,
            capturados: state.capturados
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

    console.log('[IG Capture v1.3] Listo. Captura friendships + stats de perfil (xhr/dom/meta).');
})();