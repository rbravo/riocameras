'use strict';
/**
 * Operações da Lei Seca (RJ) para o mapa.
 *
 * FONTE
 *   O perfil @leisecarj_ (Instagram) posta todo dia o "#ResumoBOLS" como
 *   imagem. O site do mesmo perfil (leisecarj.rio.br) publica o MESMO resumo
 *   em texto: um post por mês, atualizado todo dia com o dia mais recente no
 *   topo. Lemos esse texto, então não precisa de OCR nem de login no Instagram.
 *     feed: https://www.leisecarj.rio.br/blog-feed.xml  (acha o post do mês)
 *     post: https://www.leisecarj.rio.br/single-post/resumobols-dezembro-2026
 *
 * LOCALIZAÇÃO (sem LLM e sem chave de API)
 *   Cada linha segue um padrão fixo:
 *     "04- Botafogo – Rua São Clemente esquina da Rua Real Grandeza em frente
 *      ao antigo 2º BPM, sentido Humaitá."
 *   O parser separa local / via principal / transversais / referências /
 *   sentido. Depois, com dados abertos do OpenStreetMap:
 *     1. Nominatim: o bairro ou município -> caixa (bbox) onde procurar
 *     2. Overpass: as ruas dentro da caixa (nome aproximado, sem acento)
 *        -> cruzamento da via principal com a transversal (nó em comum)
 *     3. Nominatim: a referência ("Shopping Barra World") perto da via
 *        -> projeta o ponto na via
 *     4. sem cruzamento/referência: ponto da via mais perto do centro do bairro
 *     5. sem via: centro do bairro/município (marcado como aproximado)
 *   O resultado de cada linha fica em cache: a mesma blitz se repete muito.
 *
 * ESTADO (data/leiseca.json)
 *   Guarda o que já foi lido (cada dia do resumo com um hash do texto, para
 *   reprocessar só se o texto mudar, ex.: "CANCELADA"), as operações e as
 *   coordenadas já calculadas.
 *
 * VALIDADE
 *   A operação do dia D fica no mapa até D+1 às 07:00 (horário de Brasília):
 *   muitas acontecem à noite e entram madrugada adentro.
 *
 * Uso:
 *   require('./leiseca').start()          // no server.js: checa agora e a cada 30 min
 *   node leiseca.js                        // roda uma checagem e mostra o resultado
 *   node leiseca.js --date 2026-12-11      // também localiza as de um dia passado (teste)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SITE = 'https://www.leisecarj.rio.br';
const FEED_URL = SITE + '/blog-feed.xml';
const SOURCE_PAGE = SITE + '/resumobols-1';
const NOMINATIM = 'https://nominatim.openstreetmap.org';
// Servidores públicos do Overpass (um cai, tenta o próximo). LEISECA_OVERPASS troca a lista.
const OVERPASS = (process.env.LEISECA_OVERPASS || [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter'
].join(',')).split(',').map(s => s.trim()).filter(Boolean);
// Nominatim e Overpass pedem um User-Agent que identifique a aplicação (de
// preferência com um contato). Configure LEISECA_UA no servidor, ex.:
//   LEISECA_UA="meusite-leiseca/1.0 (contato@exemplo.com)"
const UA = process.env.LEISECA_UA || 'leiseca-map/1.0 (Node.js)';

const DEFAULT_FILE = path.join(__dirname, 'data', 'leiseca.json');
const CHECK_EVERY_MS = 30 * 60 * 1000;
const TZ = '-03:00';          // America/Sao_Paulo (sem horário de verão desde 2019)
const EXPIRES_NEXT_DAY_AT = 7; // até D+1 às 07:00
const KEEP_DAYS = 45;          // dias guardados no JSON
const GEO_RETRY_MS = 6 * 3600e3; // linha que não deu para localizar: tenta de novo depois de 6h
// Caixa do estado do RJ (para não achar homônimos em outros estados)
const RJ_BOX = { s: -23.40, w: -44.95, n: -20.70, e: -40.90 };

const MONTHS = { JAN: 1, FEV: 2, MAR: 3, ABR: 4, MAI: 5, JUN: 6, JUL: 7, AGO: 8, SET: 9, OUT: 10, NOV: 11, DEZ: 12 };
const MONTH_SLUGS = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

// ============================================================
//  Datas
// ============================================================
function dayWindow(date) {
    const start = new Date(`${date}T00:00:00${TZ}`).getTime();
    return { start, end: start + (24 + EXPIRES_NEXT_DAY_AT) * 3600e3 };
}

// "Hoje" em Brasília, no formato YYYY-MM-DD
function todayBR(now = Date.now()) {
    return new Date(now - 3 * 3600e3).toISOString().slice(0, 10);
}

// ============================================================
//  HTTP
// ============================================================
async function httpGet(url, { timeout = 30000, headers = {} } = {}) {
    const r = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'pt-BR,pt;q=0.9', ...headers },
        signal: AbortSignal.timeout(timeout)
    });
    if (!r.ok) {
        const err = new Error(`HTTP ${r.status} em ${url.split('?')[0]}`);
        err.status = r.status;
        throw err;
    }
    return r;
}

// O Nominatim aceita no máximo 1 requisição por segundo.
let nominatimNext = 0;
async function nominatim(params) {
    const wait = nominatimNext - Date.now();
    if (wait > 0) await sleep(wait);
    nominatimNext = Date.now() + 1100;
    const qs = new URLSearchParams({ format: 'jsonv2', countrycodes: 'br', 'accept-language': 'pt-BR', ...params });
    const r = await httpGet(`${NOMINATIM}/search?${qs}`, { timeout: 20000 });
    return r.json();
}

// Overpass: tenta cada servidor uma vez. Os públicos vivem lotados ("at
// capacity", 502/504) ou com erro interno; quem chama cai para o Nominatim.
async function overpass(query) {
    let lastErr;
    for (const url of OVERPASS) {
        try {
            const r = await fetch(url, {
                method: 'POST',
                headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
                body: 'data=' + encodeURIComponent(query),
                signal: AbortSignal.timeout(30000)
            });
            const text = await r.text();
            // Servidor ocupado/erro de execução vem em XML/HTML mesmo pedindo JSON
            if (!r.ok || !text.startsWith('{')) {
                const why = (text.match(/<remark>\s*([\s\S]*?)\s*<\/remark>/) || text.match(/<strong[^>]*>Error<\/strong>:?\s*([^<]+)/) || [])[1];
                throw new Error(`Overpass HTTP ${r.status}${why ? ': ' + why.trim().slice(0, 160) : ''}`);
            }
            const j = JSON.parse(text);
            if (j.remark && /error/i.test(j.remark)) throw new Error('Overpass: ' + j.remark.slice(0, 160));
            return j.elements || [];
        } catch (e) {
            lastErr = e;
        }
    }
    throw lastErr;
}

// ============================================================
//  Leitura do site
// ============================================================
function decodeEntities(s) {
    return s
        .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(+d))
        .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function htmlToLines(html) {
    let t = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
    t = t.replace(/<\/(p|div|li|h[1-6])>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
    return decodeEntities(t).split('\n').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// Posts do feed (o mais recente primeiro). Pegamos os 2 últimos: a operação
// do último dia do mês fica no post anterior e vale até 07h do dia 1º.
async function discoverPosts() {
    try {
        const xml = await (await httpGet(FEED_URL)).text();
        const cdata = (s) => (s || '').replace(/^<!\[CDATA\[|\]\]>$/g, '').trim();
        const posts = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => {
            const it = m[1];
            const get = (tag) => cdata((it.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) || [])[1]);
            return { title: get('title'), url: get('link'), pubDate: Date.parse(get('pubDate')) || 0 };
        }).filter(p => p.url && /resumobols/i.test(p.title + ' ' + p.url));
        posts.sort((a, b) => b.pubDate - a.pubDate);
        if (posts.length) return posts.slice(0, 2);
    } catch (e) {
        console.warn('[leiseca] feed indisponível, usando o endereço padrão do mês:', e.message);
    }
    // Sem feed: monta o endereço pelo padrão dos posts ("resumobols-dezembro-2026")
    const [y, m] = todayBR().split('-').map(Number);
    const prev = m === 1 ? [y - 1, 12] : [y, m - 1];
    return [[y, m], prev].map(([yy, mm]) => ({
        title: `#ResumoBOLS - ${MONTH_SLUGS[mm - 1]}/${yy}`,
        url: `${SITE}/single-post/resumobols-${MONTH_SLUGS[mm - 1]}-${yy}`
    }));
}

// ============================================================
//  Parser do texto do resumo
// ============================================================
const DAY_RE = /#ResumoBOLS\s*[-–—]\s*([A-Za-zÀ-ÿ]+(?:-[A-Za-zÀ-ÿ]+)?)\s*[-–—]\s*(\d{1,2})\s*\/\s*([A-Za-zÀ-ÿ]{3})[A-Za-zÀ-ÿ]*\s*\/\s*(\d{4})/i;
const ITEM_RE = /^(?:(CANCELAD[AO])\s*[-–—:]?\s*)?(\d{1,2})\s*[-–—]\s*(.+)$/i;
// Linhas grudadas: "...sentidos. 02- Petrópolis - ..."
const ITEM_SPLIT = /(?<=[.!]\s+)(?=(?:CANCELAD[AO]\s*[-–—]\s*)?\d{1,2}\s*[-–—]\s)/i;
// Rodapé de cada dia ("Acesse Nossas Redes Sociais", links das redes etc.)
const NOISE_RE = /^(acesse|instagram|whatsapp|facebook|twitter|tiktok|baixe|google play|siga|compartilh)/i;

/** Texto do post -> [{ date, weekday, items: [{ n, raw, canceled }] }] */
function parseDays(lines) {
    const days = [];
    let day = null, item = null;
    const handle = (text) => {
        for (const chunk of text.split(ITEM_SPLIT)) {
            const c = chunk.trim();
            if (!c) continue;
            const m = c.match(ITEM_RE);
            if (m) {
                item = { n: +m[2], raw: m[3].trim(), canceled: !!m[1] };
                day.items.push(item);
            } else if (NOISE_RE.test(c)) {
                item = null;
            } else if (item && !/[.!]$/.test(item.raw) && c.length < 300) {
                item.raw += ' ' + c; // continuação de uma linha quebrada
            }
        }
    };
    for (const line of lines) {
        const h = line.match(DAY_RE);
        if (h) {
            const mon = MONTHS[norm(h[3]).toUpperCase()];
            if (!mon) { day = null; continue; }
            const date = `${h[4]}-${String(mon).padStart(2, '0')}-${String(h[2]).padStart(2, '0')}`;
            // O mesmo dia pode aparecer de novo (ex.: lista de posts no rodapé): vale o 1º
            day = days.some(d => d.date === date) ? null : { date, weekday: h[1], items: [] };
            if (day) days.push(day);
            item = null;
            const rest = line.slice(h.index + h[0].length).trim();
            if (day && rest) handle(rest);
            continue;
        }
        if (day) handle(line);
    }
    for (const d of days) {
        // Trecho de resumo ("...") não é a linha inteira: descarta
        d.items = d.items.filter(it => !/(\.\.\.|…)$/.test(it.raw));
        for (const it of d.items) {
            if (/\bCANCELAD[AO]\b/i.test(it.raw)) {
                it.canceled = true;
                it.raw = it.raw.replace(/\s*[-–—(]*\s*\bCANCELAD[AO]\b\s*[)\-–—:]*\s*/gi, ' ').trim();
            }
        }
    }
    return days.filter(d => d.items.length);
}

// --- Vias, referências e sentido -------------------------------------------
// Tipos de logradouro (no início da referência a uma via)
const TYPE_ALIASES = {
    rua: 'rua', r: 'rua', avenida: 'avenida', av: 'avenida', avda: 'avenida',
    estrada: 'estrada', estr: 'estrada', est: 'estrada', rodovia: 'rodovia', rod: 'rodovia',
    praca: 'praca', pca: 'praca', praia: 'praia', largo: 'largo', lgo: 'largo',
    travessa: 'travessa', tv: 'travessa', trav: 'travessa', alameda: 'alameda', al: 'alameda',
    autoestrada: 'autoestrada', ladeira: 'ladeira', viaduto: 'viaduto', ponte: 'ponte',
    tunel: 'tunel', elevado: 'elevado', boulevard: 'boulevard', linha: 'linha', via: 'via',
    caminho: 'caminho', beco: 'beco', arco: 'arco', orla: 'orla'
};
// Abreviações comuns nos nomes (para comparar com o nome por extenso no OSM)
const ABBR = {
    dr: 'doutor', dra: 'doutora', prof: 'professor', profa: 'professora', eng: 'engenheiro',
    gov: 'governador', pres: 'presidente', sen: 'senador', ver: 'vereador', mal: 'marechal',
    gen: 'general', gal: 'general', cel: 'coronel', cap: 'capitao', ten: 'tenente',
    sta: 'santa', sto: 'santo', sra: 'senhora', pe: 'padre', dep: 'deputado', min: 'ministro',
    alm: 'almirante', brig: 'brigadeiro', cmte: 'comandante', des: 'desembargador', maj: 'major',
    mons: 'monsenhor', arq: 'arquiteto', jorn: 'jornalista', pref: 'prefeito',
    comend: 'comendador', visc: 'visconde', cons: 'conselheiro', jr: 'junior'
};
const STOPWORDS = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'd']);
const LINKS = /^(de|da|do|das|dos|e|d'|del)$/i;
// Palavras que encerram o nome de uma via ou referência
const isCap = (w) => /^[A-ZÀ-Ý0-9]/.test(w) || /^\d/.test(w);

function tokenize(text) {
    // Tira o ponto das abreviações ("Dr." -> "Dr") para não confundir com fim de frase
    const t = text.replace(/\b(Av|Dr|Dra|Prof|Profa|Eng|Gov|Pres|Sen|Ver|Mal|Gen|Gal|Cel|Cap|Ten|Sta|Sto|Sra|Pe|Dep|Min|Alm|Brig|Cmte|Des|Maj|Mons|Jorn|Pref|Est|Estr|Rod|Pça|Pca|Tv|Trav|Al|Lgo|R|N|Jr|S)\./g, '$1');
    return t.split(/\s+/).filter(Boolean).map(w => {
        const m = w.match(/^(.*?)([,.;:!?)]*)$/);
        return { w: m[1].replace(/^[("“]+/, ''), stop: /[,.;:!?]/.test(m[2]) };
    }).filter(x => x.w);
}

const isTypeWord = (w) => Object.prototype.hasOwnProperty.call(TYPE_ALIASES, norm(w)) && /^[A-ZÀ-Ý]/.test(w);
const isRoadRef = (w) => /^(BR|RJ)-?\d{2,3}$/i.test(w);

// Lê um nome próprio a partir de toks[i]: "Real Grandeza", "das Américas", "Vinte e Quatro de Maio"
function readName(toks, i) {
    const out = [];
    while (i < toks.length) {
        const { w, stop } = toks[i];
        if (isCap(w) || /^[IVX]+$/.test(w)) {
            out.push(w); i++;
            if (stop) break;
            continue;
        }
        if (LINKS.test(w) && i + 1 < toks.length && isCap(toks[i + 1].w) && !stop) { out.push(w); i++; continue; }
        break;
    }
    while (out.length && LINKS.test(out[out.length - 1])) out.pop();
    return { name: out.join(' '), next: i };
}

/**
 * "Rua São Clemente esquina da Rua Real Grandeza em frente ao antigo 2º BPM, sentido Humaitá."
 *  -> { streets: [{name:'Rua São Clemente', conn:''}, {name:'Rua Real Grandeza', conn:'esquina'}],
 *       landmarks: ['2º BPM'], direction: 'sentido Humaitá' }
 */
function parseDescription(desc) {
    const out = { streets: [], landmarks: [], direction: '' };
    const dir = desc.match(/sentido\s+([^,.;]+(?:\s+e\s+[^,.;]+)?)/i);
    if (dir) out.direction = 'sentido ' + dir[1].trim();
    else if (/(n[oa]s?\s+(2|duas|dois|ambos)\s+(sentidos|vias|pistas|lados))/i.test(desc)) out.direction = 'nos 2 sentidos';

    const toks = tokenize(desc.replace(/\s*[-–—]\s*$/, '').replace(/\bAuto[\s-]+Estrada\b/g, 'Autoestrada'));
    let conn = ''; // conector antes da palavra atual ("esquina", "entre", "após"...)
    for (let i = 0; i < toks.length;) {
        const { w } = toks[i];
        const lw = norm(w);
        if (isTypeWord(w) || isRoadRef(w)) {
            const isRef = isRoadRef(w);
            const { name, next } = isRef ? { name: '', next: i + 1 } : readName(toks, i + 1);
            if (isRef || name) {
                // "sentido Av Brasil" é só a direção, não um cruzamento
                if (conn !== 'sentido') out.streets.push({ name: isRef ? w.toUpperCase().replace(/^(BR|RJ)-?/, '$1-') : `${w} ${name}`, conn, ref: isRef });
                i = next;
                if (toks[next - 1] && toks[next - 1].stop) conn = '';
                continue;
            }
        }
        if (/^(esquina|entre|apos|antes|depois|altura|subida|descida|saida|entrada|acesso|lateral|frente|atras|lado|proximo|perto|junto|no|na|nos|nas|ao|aos|a|as|o|os|e|com|da|do|das|dos|de|em|sentido|parando)$/.test(lw)) {
            if (/^(esquina|entre|apos|antes|depois|altura|frente|atras|lado|proximo|perto|junto|sentido)$/.test(lw)) conn = lw;
            else if (/^(no|na|nos|nas)$/.test(lw) && conn !== 'entre') conn = conn === 'sentido' ? conn : 'na';
            // Referência (não é via): "em frente ao Posto Ipiranga", "no Posto 10", "entre o Atacadão e o ..."
            const nx = toks[i + 1];
            if (conn !== 'sentido' && nx && isCap(nx.w) && !isTypeWord(nx.w) && !isRoadRef(nx.w)
                && /^(ao|aos|a|as|o|os|na|no|nos|nas|da|do|das|dos|e)$/.test(lw)) {
                const { name, next } = readName(toks, i + 1);
                if (name && name.length >= 3 && !/^\d+$/.test(name)) out.landmarks.push(name);
                i = next;
                continue;
            }
            i++;
            continue;
        }
        if (/^(antigo|antiga|novo|nova|atual)$/.test(lw)) { i++; continue; }
        if (toks[i].stop) conn = conn === 'entre' ? conn : '';
        i++;
    }
    return out;
}

/** "Botafogo – Rua São Clemente ..." -> { place, desc } */
function splitItem(raw) {
    // "Bacaxá-Saquarema – Rodovia ...": o hífen do local não tem espaços; o
    // separador tem (às vezes só de um lado: "Lagoa- Av Epitácio Pessoa")
    const m = raw.match(/^(.+?)\s+[-–—]\s+(.+)$/) || raw.match(/^(.+?)\s*[-–—]\s+(.+)$/) || raw.match(/^(.+?)\s+[-–—]\s*(.+)$/);
    if (!m) return { place: '', desc: raw };
    return { place: m[1].trim(), desc: m[2].trim() };
}

// ============================================================
//  Comparação de nomes de rua
// ============================================================
function phon(w) {
    return w.replace(/th/g, 't').replace(/ph/g, 'f').replace(/y/g, 'i').replace(/z/g, 's').replace(/w/g, 'v')
        .replace(/k/g, 'c').replace(/ss/g, 's').replace(/ll/g, 'l').replace(/(.)\1/g, '$1');
}

function nameTokens(name) {
    const words = norm(name).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
    let type = null;
    if (words.length && TYPE_ALIASES[words[0]]) type = TYPE_ALIASES[words.shift()];
    const t = words.map(w => ABBR[w] || w).filter(w => !STOPWORDS.has(w)).map(phon);
    return { type, words: t };
}

function lev(a, b) {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
    }
    return prev[n];
}

function tokEq(a, b) {
    if (a === b) return true;
    const L = Math.max(a.length, b.length);
    if (Math.min(a.length, b.length) < 5) return false;
    return lev(a, b) <= (L >= 9 ? 2 : 1);
}

// 0..1: quanto o nome do OSM (cand) bate com o do texto (target)
function nameScore(target, cand) {
    const A = target.words, B = cand.words.slice();
    if (!A.length || !B.length) return 0;
    let hit = 0;
    for (const a of A) {
        const j = B.findIndex(b => tokEq(a, b));
        if (j >= 0) { hit++; B.splice(j, 1); }
    }
    let s = hit / Math.max(A.length, cand.words.length);
    // Nome do texto sem um título que o OSM tem ("Rua Getúlio Vargas" x "Rua Doutor Getúlio Vargas")
    if (hit === A.length && A.length >= 2) s = Math.max(s, 0.75);
    if (target.type && cand.type && target.type !== cand.type) s *= 0.85;
    return s;
}

// Regex (sintaxe do Overpass) que aceita a palavra com ou sem acento
const ACCENTS = { a: 'aáàâãAÁÀÂÃ', e: 'eéêEÉÊ', i: 'iíIÍyY', o: 'oóôõOÓÔÕ', u: 'uúüUÚÜ', c: 'cçCÇ', s: 'szSZ', z: 'zsZS' };
function wordRegex(w) {
    return [...w].map(ch => ACCENTS[ch] ? `(${[...ACCENTS[ch]].join('|')})` : ch.replace(/[^a-z0-9]/g, '.')).join('');
}
const GENERIC = new Set(['santa', 'santo', 'sao', 'nossa', 'senhora', 'rio', 'janeiro', 'avenida', 'rua', 'estrada', 'doutor', 'presidente', 'governador', 'general', 'marechal', 'professor', 'coronel', 'padre', 'engenheiro', 'vereador', 'prefeito', 'brasil', 'joao', 'jose', 'maria']);

// ============================================================
//  Geometria (metros, aproximação plana: distâncias curtas)
// ============================================================
const M_LAT = 110540;
const mLon = (lat) => 111320 * Math.cos(lat * Math.PI / 180);
function dist(a, b) {
    const dy = (a.lat - b.lat) * M_LAT, dx = (a.lon - b.lon) * mLon((a.lat + b.lat) / 2);
    return Math.hypot(dx, dy);
}
function nearestOnSegment(p, a, b) {
    const k = mLon(p.lat);
    const ax = (a.lon - p.lon) * k, ay = (a.lat - p.lat) * M_LAT;
    const bx = (b.lon - p.lon) * k, by = (b.lat - p.lat) * M_LAT;
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy;
    let t = L2 ? -(ax * dx + ay * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    const x = ax + t * dx, y = ay + t * dy;
    return { lat: p.lat + y / M_LAT, lon: p.lon + x / k, d: Math.hypot(x, y) };
}
function nearestOnWays(p, ways) {
    let best = null;
    for (const w of ways) {
        const g = w.geometry || [];
        for (let i = 0; i + 1 < g.length; i++) {
            const q = nearestOnSegment(p, g[i], g[i + 1]);
            if (!best || q.d < best.d) best = q;
        }
        if (g.length === 1) { const d = dist(p, g[0]); if (!best || d < best.d) best = { ...g[0], d }; }
    }
    return best;
}
function midpoint(a, b) { return { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 }; }
function centroid(pts) {
    return { lat: pts.reduce((s, p) => s + p.lat, 0) / pts.length, lon: pts.reduce((s, p) => s + p.lon, 0) / pts.length };
}
const round6 = (x) => Math.round(x * 1e6) / 1e6;

// ============================================================
//  Geocodificação
// ============================================================
let BAIRROS = [];
try { BAIRROS = require('./bairros-rj.json').map(b => ({ nome: b.nome, key: norm(b.nome) })); } catch (e) { /* opcional */ }

// "Freguesia-Jacarepaguá" -> consultas ao Nominatim, da mais específica para a mais genérica
function areaQueries(place) {
    const parts = place.split(/\s*[-–]\s*/).map(s => s.trim()).filter(Boolean);
    const qs = [];
    const bairro = (s) => BAIRROS.find(b => b.key === norm(s));
    const rio = (nome) => `${nome}, Rio de Janeiro, RJ, Brasil`;
    if (parts.length === 2) {
        const b = bairro(`${parts[0]} (${parts[1]})`);
        if (b) qs.push(rio(b.nome));
    }
    if (bairro(place)) qs.push(rio(bairro(place).nome));
    if (parts.length > 1) qs.push(`${parts.join(', ')}, RJ, Brasil`);
    for (const p of parts) qs.push(bairro(p) ? rio(bairro(p).nome) : `${p}, RJ, Brasil`);
    return [...new Set(qs)];
}

const AREA_TYPES = /^(suburb|neighbourhood|quarter|city_district|borough|city|town|village|hamlet|municipality|administrative|island|locality|district)$/;

async function resolveArea(place, cache) {
    const key = norm(place);
    if (cache[key] !== undefined) return cache[key];
    let area = null;
    for (const q of areaQueries(place)) {
        const res = await nominatim({ q, limit: '5', viewbox: `${RJ_BOX.w},${RJ_BOX.n},${RJ_BOX.e},${RJ_BOX.s}`, bounded: '1' });
        const hit = res.find(r => AREA_TYPES.test(r.type) || r.category === 'boundary' || r.category === 'place');
        if (hit) {
            const [s, n, w, e] = hit.boundingbox.map(Number);
            area = { q, name: hit.display_name.split(',').slice(0, 2).join(','), lat: +hit.lat, lon: +hit.lon, bbox: { s, w, n, e } };
            break;
        }
    }
    if (area) cache[key] = area; // não achou: tenta de novo numa próxima vez
    return area;
}

// Aumenta a caixa (blitz em rua de divisa, bbox do bairro apertada etc.)
function grow(b, minPad = 0.008) {
    const py = Math.max((b.n - b.s) * 0.15, minPad), px = Math.max((b.e - b.w) * 0.15, minPad);
    return { s: b.s - py, n: b.n + py, w: b.w - px, e: b.e + px };
}

// Trechos das vias citadas, dentro da caixa. Overpass primeiro (acha nomes
// com grafia diferente: "Luiz"/"Luís", "Balthazar"/"Baltazar"); se estiver
// fora do ar, o Nominatim (nome quase exato, mas sempre disponível).
let overpassDownUntil = 0;
async function fetchStreets(streets, box) {
    if (Date.now() >= overpassDownUntil) {
        try { return { ways: await fetchStreetsOverpass(streets, box), provider: 'overpass' }; }
        catch (e) {
            overpassDownUntil = Date.now() + 15 * 60e3;
            console.warn('[leiseca] Overpass indisponível, usando o Nominatim por 15 min:', e.message);
        }
    }
    return { ways: await fetchStreetsNominatim(streets, box), provider: 'nominatim' };
}

async function fetchStreetsNominatim(streets, box) {
    const ways = [];
    for (const s of streets.slice(0, 3)) {
        const p = { viewbox: `${box.w},${box.n},${box.e},${box.s}`, bounded: '1', polygon_geojson: '1', dedupe: '0', limit: '40', namedetails: '1' };
        // Busca estruturada (street=): na busca livre "Praia do Flamengo" vira a praia, não a rua
        let res = await nominatim({ ...p, street: s.name });
        if (!res.some(r => r.category === 'highway')) res = await nominatim({ ...p, q: s.name });
        for (const r of res) {
            if (r.category !== 'highway' || !r.geojson) continue;
            const g = r.geojson;
            const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
            const nd = r.namedetails || {};
            for (const ln of lines) {
                ways.push({
                    type: 'way', id: r.osm_id,
                    tags: { name: nd.name || r.name, ref: nd.ref, highway: r.type },
                    geometry: ln.map(([lon, lat]) => ({ lat, lon }))
                });
            }
        }
    }
    return ways;
}

async function fetchStreetsOverpass(streets, box) {
    const words = new Set(), refs = [];
    for (const s of streets) {
        if (s.ref) { refs.push(s.name); continue; }
        const t = nameTokens(s.name).words.filter(w => w.length >= 3);
        const specific = t.filter(w => !GENERIC.has(w));
        (specific.length ? specific : t).sort((a, b) => b.length - a.length).slice(0, 2).forEach(w => words.add(w));
    }
    if (!words.size && !refs.length) return [];
    const bb = `(${box.s.toFixed(5)},${box.w.toFixed(5)},${box.n.toFixed(5)},${box.e.toFixed(5)})`;
    const hw = '["highway"]["highway"!~"^(footway|path|cycleway|steps|corridor|platform|proposed|construction|bridleway|track|elevator)$"]';
    const parts = [];
    // A regex é aplicada sem "^"/"$": acha a palavra em qualquer parte do nome
    if (words.size) parts.push(`way${hw}["name"~"(${[...words].map(wordRegex).join('|')})",i]${bb};`);
    for (const r of refs) parts.push(`way${hw}["ref"~"${r.replace(/-/, '-? ?')}",i]${bb};`);
    const q = `[out:json][timeout:25];(${parts.join('')});out geom;`;
    return (await overpass(q)).filter(e => e.type === 'way' && e.geometry);
}

// Vias do OSM com o nome mais parecido com o do texto (todos os trechos dela)
function matchStreet(street, ways, exclude = new Set()) {
    if (street.ref) {
        const want = street.name.replace(/[^A-Z0-9]/gi, '').toUpperCase();
        const hit = ways.filter(w => (w.tags.ref || '').toUpperCase().replace(/[^A-Z0-9;]/g, '').split(';').includes(want));
        return hit.length ? { name: street.name, ways: hit, score: 1 } : null;
    }
    const target = nameTokens(street.name);
    const byName = new Map();
    for (const w of ways) {
        const nm = w.tags && w.tags.name;
        if (!nm || exclude.has(nm)) continue;
        if (!byName.has(nm)) byName.set(nm, []);
        byName.get(nm).push(w);
    }
    let best = null;
    for (const [nm, ws] of byName) {
        const score = nameScore(target, nameTokens(nm));
        if (score >= 0.6 && (!best || score > best.score)) best = { name: nm, ways: ws, score };
    }
    return best;
}

function intersect(waysA, waysB) {
    // Nó em comum: pelo id (Overpass) ou pela coordenada idêntica (Nominatim)
    const keyOf = (w, i) => w.nodes ? 'n' + w.nodes[i] : 'c' + w.geometry[i].lat.toFixed(7) + ',' + w.geometry[i].lon.toFixed(7);
    const pos = new Map();
    for (const w of waysA) w.geometry.forEach((g, i) => pos.set(keyOf(w, i), g));
    const pts = [];
    for (const w of waysB) w.geometry.forEach((g, i) => { if (pos.has(keyOf(w, i))) pts.push(g); });
    if (pts.length) return pts;
    // Sem nó em comum (ex.: pista dupla): pontos que quase se tocam
    let best = null;
    for (const w of waysB) for (const g of w.geometry) {
        const q = nearestOnWays(g, waysA);
        if (q && (!best || q.d < best.d)) best = { ...midpoint(q, g), d: q.d };
    }
    return best && best.d <= 60 ? [best] : [];
}

// Escolhe, entre vários pontos, o mais perto de "ref" (ou junta os vizinhos)
function pick(points, ref) {
    if (!points.length) return null;
    const p = points.slice().sort((a, b) => dist(a, ref) - dist(b, ref))[0];
    const near = points.filter(q => dist(q, p) <= 120);
    return centroid(near);
}

async function findLandmark(name, box, mainWays) {
    const q = name.replace(/^(o|a|os|as)\s+/i, '');
    if (q.length < 3) return null;
    const res = await nominatim({ q, limit: '5', viewbox: `${box.w},${box.n},${box.e},${box.s}`, bounded: '1' });
    for (const r of res) {
        const p = { lat: +r.lat, lon: +r.lon };
        if (!mainWays) return p;
        const on = nearestOnWays(p, mainWays);
        if (on && on.d <= 300) return { lat: on.lat, lon: on.lon };
    }
    return null;
}

/**
 * Localiza uma operação. Retorna { lat, lon, precision, note } onde precision é:
 *   'cruzamento' | 'referencia' -> ponto bom
 *   'via'                       -> em algum ponto da via, dentro do bairro
 *   'bairro'                    -> só o centro do bairro/município
 *   null                        -> nada encontrado
 */
async function geocode(place, desc, areaCache) {
    const info = parseDescription(desc);
    const area = place ? await resolveArea(place, areaCache) : null;
    if (!area) return { lat: null, lon: null, precision: null, note: `área "${place}" não encontrada` };
    const box = grow(area.bbox);
    const center = { lat: area.lat, lon: area.lon };
    const streets = info.streets.filter(s => s.name);
    const { ways, provider } = streets.length ? await fetchStreets(streets, box) : { ways: [], provider: null };
    const base = { area: area.name, provider };
    const main = streets.length ? matchStreet(streets[0], ways) : null;

    if (main) {
        // 1. Cruzamento com transversal(is)
        const crossPts = [];
        for (const s of streets.slice(1)) {
            const c = matchStreet(s, ways, new Set([main.name]));
            if (!c) continue;
            const pts = intersect(main.ways, c.ways);
            if (pts.length) crossPts.push({ conn: s.conn, name: c.name, pts });
        }
        // 2. Referências (só as que ficam perto da via)
        let lm = null;
        if (!crossPts.length || crossPts.every(c => c.pts.length > 2)) {
            const lmBox = (() => {
                const all = main.ways.flatMap(w => w.geometry);
                const b = { s: Math.min(...all.map(p => p.lat)), n: Math.max(...all.map(p => p.lat)), w: Math.min(...all.map(p => p.lon)), e: Math.max(...all.map(p => p.lon)) };
                return { s: Math.max(b.s, box.s) - 0.003, n: Math.min(b.n, box.n) + 0.003, w: Math.max(b.w, box.w) - 0.003, e: Math.min(b.e, box.e) + 0.003 };
            })();
            const found = [];
            for (const name of info.landmarks.slice(0, 3)) {
                const p = await findLandmark(name, lmBox, main.ways);
                if (p) found.push({ name, p });
                if (found.length >= 2) break;
            }
            if (found.length) lm = { names: found.map(f => f.name), p: found.length > 1 && dist(found[0].p, found[1].p) < 800 ? midpoint(found[0].p, found[1].p) : found[0].p };
        }
        const refPt = lm ? lm.p : center;
        if (crossPts.length) {
            // "entre a Av X e a Rua Y": meio do caminho entre os dois cruzamentos
            const between = crossPts.filter(c => c.conn === 'entre');
            if (between.length >= 2) {
                const a = pick(between[0].pts, refPt), b = pick(between[1].pts, a);
                if (dist(a, b) < 2000) {
                    const m = nearestOnWays(midpoint(a, b), main.ways) || midpoint(a, b);
                    return { ...base, lat: round6(m.lat), lon: round6(m.lon), precision: 'cruzamento', note: `${main.name}, entre ${between[0].name} e ${between[1].name}` };
                }
            }
            const c = crossPts[0];
            const p = pick(c.pts, refPt);
            return { ...base, lat: round6(p.lat), lon: round6(p.lon), precision: 'cruzamento', note: `${main.name} x ${c.name}` };
        }
        if (lm) return { ...base, lat: round6(lm.p.lat), lon: round6(lm.p.lon), precision: 'referencia', note: `${main.name}, perto de ${lm.names.join(' / ')}` };
        // 3. Ponto da via mais perto do centro do bairro
        const p = nearestOnWays(center, main.ways);
        return { ...base, lat: round6(p.lat), lon: round6(p.lon), precision: 'via', note: `${main.name} (ponto aproximado na via)` };
    }

    // Via não encontrada: tenta as referências na área toda
    for (const name of info.landmarks.slice(0, 2)) {
        const p = await findLandmark(name, box, null);
        if (p) return { ...base, lat: round6(p.lat), lon: round6(p.lon), precision: 'referencia', note: `perto de ${name} (via não encontrada)` };
    }
    return { ...base, lat: round6(area.lat), lon: round6(area.lon), precision: 'bairro', note: `centro de ${area.name} (via não encontrada)` };
}

// ============================================================
//  Estado (arquivo JSON) e ciclo de atualização
// ============================================================
let FILE = DEFAULT_FILE;
let state = null;
let running = null;
let timer = null;

function emptyState() {
    return { version: 1, updatedAt: null, lastCheck: null, posts: {}, days: {}, areas: {}, geo: {} };
}

function load() {
    try { state = { ...emptyState(), ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
    catch (e) { state = emptyState(); }
    return state;
}

function save() {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
    fs.renameSync(tmp, FILE);
}

const itemKey = (place, desc) => sha1(norm(place + '|' + desc).replace(/[^a-z0-9|]+/g, ' ').trim());

/** Lê o site, atualiza os dias que mudaram e localiza as operações em vigor. */
async function refresh({ dates = [], verbose = false } = {}) {
    if (running) return running;
    running = (async () => {
        if (!state) load();
        const now = Date.now();
        const log = (...a) => { if (verbose) console.log(...a); };
        const check = { at: new Date(now).toISOString(), ok: true, error: null, posts: [], newDays: [], changedDays: [] };
        try {
            const posts = await discoverPosts();
            const seen = new Set(); // o mesmo dia em dois posts: vale o mais novo
            for (const post of posts) {
                let html;
                try { html = await (await httpGet(post.url)).text(); }
                catch (e) { if (e.status === 404) continue; throw e; }
                const days = parseDays(htmlToLines(html));
                check.posts.push({ url: post.url, days: days.length });
                state.posts[post.url] = { title: post.title, lastReadAt: check.at, days: days.map(d => d.date) };
                for (const d of days) {
                    if (seen.has(d.date)) continue;
                    seen.add(d.date);
                    const hash = sha1(d.items.map(i => `${i.canceled ? 'X' : ''}${i.n} ${i.raw}`).join('\n'));
                    const prev = state.days[d.date];
                    if (prev && prev.hash === hash) continue;
                    (prev ? check.changedDays : check.newDays).push(d.date);
                    state.days[d.date] = {
                        weekday: d.weekday,
                        hash,
                        source: post.url,
                        firstSeenAt: prev ? prev.firstSeenAt : check.at,
                        updatedAt: check.at,
                        items: d.items.map(it => {
                            const { place, desc } = splitItem(it.raw);
                            const info = parseDescription(desc);
                            return {
                                id: `${d.date}#${String(it.n).padStart(2, '0')}`,
                                n: it.n,
                                place,
                                text: desc,
                                direction: info.direction,
                                canceled: it.canceled,
                                key: itemKey(place, desc)
                            };
                        })
                    };
                }
            }
            if (!check.posts.length) throw new Error('nenhum post do #ResumoBOLS encontrado');
        } catch (e) {
            check.ok = false;
            check.error = String(e.message || e);
            console.warn('[leiseca] erro ao ler o site:', check.error);
        }

        // Localiza as operações em vigor (e as dos dias pedidos em "dates")
        // (as mais recentes primeiro: são as que estão valendo agora)
        const want = Object.keys(state.days).filter(date => dates.includes(date) || now < dayWindow(date).end);
        let failures = 0;
        geocoding:
        for (const date of want.sort().reverse()) {
            for (const it of state.days[date].items) {
                if (it.canceled) continue;
                const cached = state.geo[it.key];
                // Feito com o Nominatim (Overpass fora do ar) e impreciso: tenta melhorar depois de 1h
                const improvable = cached && cached.provider === 'nominatim' && (cached.precision === 'via' || cached.precision === 'bairro');
                const age = cached ? now - Date.parse(cached.at) : Infinity;
                if (cached && ((cached.lat != null && !improvable) || age < (improvable ? 3600e3 : GEO_RETRY_MS))) { cached.usedAt = check.at; continue; }
                try {
                    const g = await geocode(it.place, it.text, state.areas);
                    if (g.lat != null || !cached || cached.lat == null) state.geo[it.key] = { ...g, at: new Date().toISOString(), usedAt: check.at };
                    else Object.assign(cached, { at: new Date().toISOString(), usedAt: check.at }); // piorou: fica o anterior
                    log(`  ${it.id} ${(g.precision || 'falhou').padEnd(10)} ${it.place} — ${g.note}`);
                    save();
                } catch (e) {
                    // Falha de rede/serviço: fica sem cache e tenta de novo na próxima checagem
                    console.warn(`[leiseca] não deu para localizar ${it.id}:`, e.message);
                    check.ok = false;
                    check.error = check.error || `geocodificação: ${e.message}`;
                    if (++failures >= 3) break geocoding; // serviço fora do ar: para por aqui
                }
            }
        }

        // Limpeza: dias antigos e coordenadas sem uso
        const cutoff = now - KEEP_DAYS * 86400e3;
        for (const date of Object.keys(state.days)) if (dayWindow(date).end < cutoff) delete state.days[date];
        for (const k of Object.keys(state.geo)) if (Date.parse(state.geo[k].usedAt || state.geo[k].at) < cutoff) delete state.geo[k];

        state.lastCheck = check;
        if (check.newDays.length || check.changedDays.length) state.updatedAt = check.at;
        save();
        return getActive(now);
    })().finally(() => { running = null; });
    return running;
}

function opView(date, day, it, geo) {
    return {
        id: it.id,
        date,
        weekday: day.weekday,
        n: it.n,
        place: it.place,
        text: it.text,
        direction: it.direction,
        lat: geo ? geo.lat : null,
        lon: geo ? geo.lon : null,
        precision: geo ? geo.precision : null,
        expiresAt: new Date(dayWindow(date).end).toISOString()
    };
}

/** Operações em vigor agora (com coordenadas), para o mapa. */
function getActive(now = Date.now()) {
    if (!state) load();
    const operations = [];
    let pending = 0;
    for (const [date, day] of Object.entries(state.days)) {
        const { start, end } = dayWindow(date);
        if (now >= end || now < start - 12 * 3600e3) continue;
        for (const it of day.items) {
            if (it.canceled) continue;
            const g = state.geo[it.key];
            if (!g || g.lat == null) { pending++; continue; }
            operations.push(opView(date, day, it, g));
        }
    }
    operations.sort((a, b) => a.date.localeCompare(b.date) || a.n - b.n);
    return {
        updatedAt: state.updatedAt,
        checkedAt: state.lastCheck ? state.lastCheck.at : null,
        ok: state.lastCheck ? state.lastCheck.ok : null,
        source: SOURCE_PAGE,
        pending,
        operations
    };
}

/** Diagnóstico: os últimos dias lidos, com a nota da geocodificação de cada linha. */
function getDebug(daysBack = 7) {
    if (!state) load();
    const dates = Object.keys(state.days).sort().reverse().slice(0, daysBack);
    return {
        lastCheck: state.lastCheck,
        posts: state.posts,
        days: dates.map(date => ({
            date,
            weekday: state.days[date].weekday,
            updatedAt: state.days[date].updatedAt,
            items: state.days[date].items.map(it => ({ ...opView(date, state.days[date], it, state.geo[it.key]), canceled: it.canceled, note: (state.geo[it.key] || {}).note || null }))
        }))
    };
}

/** Liga a checagem periódica (padrão: agora e a cada 30 min). */
function start({ file = DEFAULT_FILE, intervalMs = CHECK_EVERY_MS } = {}) {
    FILE = file;
    load();
    const run = () => refresh().then(r => {
        console.log(`[leiseca] ${r.operations.length} operação(ões) em vigor` + (r.pending ? `, ${r.pending} sem local` : ''));
    }).catch(e => console.warn('[leiseca] falha na checagem:', e.message));
    setTimeout(run, 2000);
    if (timer) clearInterval(timer);
    timer = setInterval(run, intervalMs);
    return { refresh, getActive, getDebug };
}

module.exports = { start, refresh, getActive, getDebug, parseDays, parseDescription, splitItem, htmlToLines, geocode, dayWindow };

// ---- CLI: node leiseca.js [--date YYYY-MM-DD ...] [--file caminho] ----------
if (require.main === module) {
    const args = process.argv.slice(2);
    const dates = [];
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--date') dates.push(args[++i]);
        else if (args[i] === '--file') FILE = path.resolve(args[++i]);
    }
    load();
    refresh({ dates, verbose: true }).then(() => {
        const dbg = getDebug(14);
        console.log(`\nÚltima checagem: ${dbg.lastCheck.at} ${dbg.lastCheck.ok ? 'OK' : 'ERRO: ' + dbg.lastCheck.error}`);
        const show = new Set([...dates, ...Object.keys(state.days).filter(d => Date.now() < dayWindow(d).end)]);
        for (const d of dbg.days.filter(x => show.has(x.date))) {
            console.log(`\n== ${d.weekday} ${d.date} (até ${new Date(dayWindow(d.date).end).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })})`);
            for (const it of d.items) {
                const where = it.lat != null ? `${it.lat.toFixed(5)},${it.lon.toFixed(5)}` : '—';
                console.log(`${String(it.n).padStart(2, '0')} ${it.canceled ? '[CANCELADA] ' : ''}${(it.precision || '-').padEnd(10)} ${where.padEnd(20)} ${it.place} — ${it.note || ''}`);
            }
        }
        console.log(`\nArquivo: ${FILE}`);
    }).catch(e => { console.error(e); process.exit(1); });
}
