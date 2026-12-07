const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = 3000;

// Origem da API oficial do COR.Rio
const COR = 'https://appcor.cor-rio.work';
const COR_API = COR + '/api/cameras/';
const PLAYER = COR + '/api/camera/player';
// Header que faz o COR aceitar a sinalização (same-origin). Sem ele: 403.
// Desde 24/10/2026 a LISTA também exige (responde 403 "Acesso não permitido.").
const COR_HEADERS = { Origin: COR, Referer: COR + '/' };

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// A API do COR alterna entre a lista completa (com cameraId, ~7k) e uma versão
// "lite" (só coords). Buscamos até vir a completa.
async function fetchPreferFull(url, tries = 14) {
    let last = [];
    for (let i = 0; i < tries; i++) {
        try {
            const r = await fetch(url, { headers: { ...COR_HEADERS, Accept: 'application/json' } });
            if (r.ok) {
                const j = await r.json();
                const a = Array.isArray(j) ? j : (j.cameras || []);
                if (a.length >= last.length) last = a;
                if (a.some(c => c && c.cameraId)) return a;
            }
        } catch (e) { /* tenta de novo */ }
        await sleep(300);
    }
    return last; // só veio lite
}

// Cache em memória (cachear alguns minutos alivia a origem).
const cache = {};
async function cachedFull(url, ttlMs) {
    const hit = cache[url];
    if (hit && Date.now() - hit.at < ttlMs) return hit.data;
    const data = await fetchPreferFull(url);
    if (data.some(c => c && c.cameraId) || !hit) cache[url] = { at: Date.now(), data };
    return (cache[url] || { data }).data;
}

function cors(res) {
    res.set('Access-Control-Allow-Origin', '*');
}

// Encaminha a sinalização de vídeo ao COR com o header Origin e devolve com CORS.
// Expõe o header Link (ICE servers/TURN) para o browser poder lê-lo.
async function proxySignal(target, contentType, body, res, extraHeaders = {}) {
    try {
        const r = await fetch(target, {
            method: 'POST',
            headers: { ...COR_HEADERS, 'Content-Type': contentType, ...extraHeaders },
            body
        });
        const text = await r.text();
        cors(res);
        res.set('Access-Control-Expose-Headers', 'Link');
        res.set('Content-Type', r.headers.get('content-type') || 'text/plain');
        const link = r.headers.get('link');
        if (link) res.set('Link', link);
        res.status(r.status).send(text);
    } catch (e) {
        cors(res);
        res.status(502).json({ error: 'proxy_error', detail: String(e) });
    }
}

// Corpo cru para as rotas de sinalização (SDP é text/plain-ish; JSON idem).
const rawBody = express.text({ type: () => true, limit: '2mb' });

// ---- Status colaborativo em memória + disco (TTL 24h, zero peso no load) ----
const LIVE_STATUS_FILE = process.env.LIVE_STATUS_FILE || path.join(__dirname, 'data', 'live-status.json');
const LIVE_STATUS_TTL_MS = 24 * 60 * 60 * 1000;
const liveStatus = new Map(); // cameraId (6 dígitos) -> { status: "online"|"offline", at: ms }
const reportRate = new Map(); // ip -> { count, resetAt }
let saveStatusTimer = null;

function loadLiveStatus() {
    try {
        if (!fs.existsSync(LIVE_STATUS_FILE)) return;
        const raw = JSON.parse(fs.readFileSync(LIVE_STATUS_FILE, 'utf8'));
        const now = Date.now();
        for (const [id, entry] of Object.entries(raw || {})) {
            if (/^\d{6}$/.test(id) && (entry.status === 'online' || entry.status === 'offline') && typeof entry.at === 'number' && now - entry.at < LIVE_STATUS_TTL_MS) {
                liveStatus.set(id, { status: entry.status, at: entry.at });
            }
        }
    } catch (e) { console.warn('Falha ao carregar live-status.json:', e.message); }
}

function scheduleSaveLiveStatus() {
    if (saveStatusTimer) return;
    saveStatusTimer = setTimeout(() => {
        saveStatusTimer = null;
        try {
            const now = Date.now();
            const obj = {};
            for (const [id, entry] of liveStatus.entries()) {
                if (now - entry.at < LIVE_STATUS_TTL_MS) obj[id] = entry;
                else liveStatus.delete(id);
            }
            fs.mkdirSync(path.dirname(LIVE_STATUS_FILE), { recursive: true });
            const tmp = LIVE_STATUS_FILE + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(obj));
            fs.renameSync(tmp, LIVE_STATUS_FILE);
        } catch (e) { console.warn('Falha ao salvar live-status.json:', e.message); }
    }, 1500);
}

loadLiveStatus();

let baseStatusCache = null;
function getBaseStatus() {
    if (baseStatusCache) return baseStatusCache;
    try {
        baseStatusCache = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'status.json'), 'utf8'));
    } catch (e) {
        baseStatusCache = { generatedAt: null, online: [], offline: [] };
    }
    return baseStatusCache;
}

// Serve o status.json mesclando o arquivo estático base com as confirmações
// recentes reportadas pelo player durante o uso real (sem chamadas extras ao COR).
app.get('/status.json', (req, res) => {
    const base = getBaseStatus();
    const onlineSet = new Set(base.online || []);
    const offlineSet = new Set(base.offline || []);
    const now = Date.now();
    let latestAt = base.generatedAt ? Date.parse(base.generatedAt) || 0 : 0;
    for (const [id, entry] of liveStatus.entries()) {
        if (now - entry.at >= LIVE_STATUS_TTL_MS) { liveStatus.delete(id); continue; }
        if (entry.status === 'online') { onlineSet.add(id); offlineSet.delete(id); }
        else { offlineSet.add(id); onlineSet.delete(id); }
        if (entry.at > latestAt) latestAt = entry.at;
    }
    const online = [...onlineSet];
    const offline = [...offlineSet];
    res.set('Cache-Control', 'no-store');
    res.json({
        generatedAt: latestAt ? new Date(latestAt).toISOString() : base.generatedAt,
        total: online.length + offline.length,
        onlineCount: online.length,
        offlineCount: offline.length,
        online,
        offline
    });
});

// Recebe confirmações passivas do player (online/offline) com validação estrita e rate limit.
app.post('/api/status-report', express.json({ limit: '1kb' }), (req, res) => {
    const ip = req.headers['cf-connecting-ip'] || req.ip || 'local';
    const now = Date.now();
    let rl = reportRate.get(ip);
    if (!rl || now > rl.resetAt) { rl = { count: 0, resetAt: now + 60000 }; reportRate.set(ip, rl); }
    if (++rl.count > 120) return res.status(429).end();
    const rawId = req.body && req.body.id != null ? String(req.body.id).trim() : '';
    const status = req.body && req.body.status;
    if (!/^\d{1,8}$/.test(rawId) || (status !== 'online' && status !== 'offline')) {
        return res.status(400).end();
    }
    const id = rawId.padStart(6, '0');
    if (liveStatus.size > 10000 && !liveStatus.has(id)) return res.status(204).end();
    liveStatus.set(id, { status, at: now });
    scheduleSaveLiveStatus();
    res.status(204).end();
});

// Servir arquivos estáticos da pasta public
app.use(express.static('public'));

// ---- Câmeras 24h complementares do YouTube (auto-resolvidas em background) ----
const EXTRA_YT_CAMERAS = [
    { apiId: 'YT0001', nome: 'PRAIA DE COPACABANA - POSTO 3 (ORLA)', lat: -22.9688, lon: -43.1782, channelId: 'UChWGYkK0I8U83C0FxAxWy4w', match: /posto\s*3/i, fallbackVideoId: 'mWJXvFSirAc' },
    { apiId: 'YT0002', nome: 'PRAIA DE COPACABANA - POSTO 6 (ORLA)', lat: -22.9842, lon: -43.1892, channelId: 'UChWGYkK0I8U83C0FxAxWy4w', match: /^(?!.*panorama).*posto\s*6/i, fallbackVideoId: 'A9Ztonz1Lgs' },
    { apiId: 'YT0003', nome: 'PRAIA DE COPACABANA - POSTO 6 (PANORAMA)', lat: -22.9830, lon: -43.1899, channelId: 'UChWGYkK0I8U83C0FxAxWy4w', match: /panorama.*posto\s*6/i, fallbackVideoId: 'Bz9Hkrk1NcY' },
    { apiId: 'YT0004', nome: 'AEROPORTO SANTOS DUMONT (SDU)', lat: -22.9105, lon: -43.1631, channelId: 'UCNKQAsFBh59t4IixJDJYz-Q', match: /santos\s*dumont|\bsdu\b/i, fallbackVideoId: 'midlOgNUlmw' },
    { apiId: 'YT0005', nome: 'AEROPORTO INTERNACIONAL DO GALEÃO (GIG)', lat: -22.8099, lon: -43.2506, channelId: 'UCNKQAsFBh59t4IixJDJYz-Q', match: /gale[aã]o|\bgig\b/i, fallbackVideoId: 'Uo_D_8HeORI' }
];
const ytResolved = new Map(); // apiId -> { videoId, online }
EXTRA_YT_CAMERAS.forEach(c => ytResolved.set(c.apiId, { videoId: c.fallbackVideoId, online: true }));

async function refreshYouTubeStreams() {
    const channels = [...new Set(EXTRA_YT_CAMERAS.map(c => c.channelId))];
    for (const cid of channels) {
        try {
            const r = await fetch(`https://www.youtube.com/channel/${cid}/streams`, {
                headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'pt-BR,pt;q=0.9' },
                signal: AbortSignal.timeout(7000)
            });
            if (!r.ok) continue;
            const html = await r.text();
            const m = html.match(/var ytInitialData = (\{[\s\S]*?\});<\/script>/);
            if (!m) continue;
            const data = JSON.parse(m[1]);
            const liveList = [];
            const walk = (node) => {
                if (!node || typeof node !== 'object') return;
                const vr = node.videoRenderer || node.gridVideoRenderer;
                if (vr && vr.videoId) {
                    const title = (vr.title && vr.title.runs ? vr.title.runs.map(x => x.text).join('') : (vr.title && vr.title.simpleText)) || '';
                    const txt = JSON.stringify(vr.badges || []) + JSON.stringify(vr.thumbnailOverlays || []);
                    if (txt.includes('"style":"LIVE"') || txt.includes('"LIVE"')) liveList.push({ videoId: vr.videoId, title });
                }
                for (const v of Object.values(node)) walk(v);
            };
            walk(data);
            for (const cam of EXTRA_YT_CAMERAS.filter(c => c.channelId === cid)) {
                const found = liveList.find(v => cam.match.test(v.title));
                if (found) ytResolved.set(cam.apiId, { videoId: found.videoId, online: true });
                else if (liveList.length > 0) ytResolved.set(cam.apiId, { videoId: (ytResolved.get(cam.apiId) || {}).videoId || cam.fallbackVideoId, online: false });
            }
        } catch (e) { /* mantém cache anterior */ }
    }
}
refreshYouTubeStreams();
setInterval(refreshYouTubeStreams, 30 * 60 * 1000);

function getExtraYouTubeCameras() {
    return EXTRA_YT_CAMERAS.map(c => {
        const st = ytResolved.get(c.apiId) || { videoId: c.fallbackVideoId, online: true };
        return { apiId: c.apiId, cameraId: c.apiId, nome: c.nome, lat: c.lat, lon: c.lon, source: 'youtube', youtubeVideoId: st.videoId, ytOnline: st.online };
    });
}

// Proxy da LISTA (adiciona CORS). Em dev, o site aponta CAMERAS_LIST aqui.
app.get('/api/cameras-live', async (req, res) => {
    try {
        const data = await cachedFull(COR_API + '?limit=0', 120000);
        cors(res);
        res.set('Cache-Control', 'public, max-age=120');
        res.json([...(Array.isArray(data) ? data : []), ...getExtraYouTubeCameras()]);
    } catch (e) {
        res.status(502).json({ error: 'Falha ao buscar câmeras na origem', detail: String(e) });
    }
});

// ---- Sinalização de vídeo (mesmas rotas do Cloudflare Worker) --------------
app.options(['/session/start/:apiId', '/whep/:sessionId', '/heartbeat', '/stop'], (req, res) => {
    cors(res);
    res.set('Access-Control-Allow-Methods', 'POST,OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.status(204).end();
});
app.post('/session/start/:apiId', rawBody, (req, res) =>
    proxySignal(`${PLAYER}/session/start/${encodeURIComponent(req.params.apiId)}/`, 'application/json', '{}', res));
// Desde dez/2026 o COR não aceita mais /whep/{sessionId}/ (404): a sessão vai
// no header X-Camera-Session, como no player oficial.
app.post('/whep/:sessionId', rawBody, (req, res) =>
    proxySignal(`${PLAYER}/whep/`, 'application/sdp', req.body || '', res,
        { 'X-Camera-Session': req.params.sessionId }));
app.post('/heartbeat', rawBody, (req, res) =>
    proxySignal(`${PLAYER}/session/heartbeat/`, 'application/json', req.body || '{}', res));
app.post('/stop', rawBody, (req, res) =>
    proxySignal(`${PLAYER}/session/stop/`, 'application/json', req.body || '{}', res));

// Rota legada (arquivo local antigo do feed cocr; não é mais usada pelo site)
app.get('/api/cameras', (req, res) => {
    try {
        const data = fs.readFileSync('camera_api_json.json', 'utf8');
        res.json(JSON.parse(data));
    } catch (error) {
        res.status(500).json({ error: 'Erro ao carregar dados das câmeras' });
    }
});

// Rota para obter os dados dos bairros
app.get('/api/bairros', (req, res) => {
    try {
        const data = fs.readFileSync('bairros-rj.json', 'utf8');
        res.json(JSON.parse(data));
    } catch (error) {
        res.status(500).json({ error: 'Erro ao carregar dados dos bairros' });
    }
});

// Rota principal
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
    console.log(`Servidor rodando em http://localhost:${PORT}`);
    console.log(`  Lista (proxy):  http://localhost:${PORT}/api/cameras-live`);
    console.log(`  Sinalização:    POST /session/start/:apiId, /whep/:sessionId, /heartbeat, /stop`);
});
