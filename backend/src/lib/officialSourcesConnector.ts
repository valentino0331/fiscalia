/**
 * Official Peruvian Legal Sources Connector — HARDMAN (Legal Truth Engine)
 *
 * Conecta en tiempo real con los portales oficiales del Estado Peruano para
 * verificar normas vigentes, leyes del Congreso, publicaciones del Diario Oficial
 * El Peruano y registros del SPIJ (MINJUSDH) / Gob.pe antes y después de la
 * generación de la IA:
 *
 * - Congreso de la República: https://www.leyes.congreso.gob.pe
 * - Diario Oficial El Peruano: https://diariooficial.elperuano.pe/Normas & https://busquedas.elperuano.pe
 * - SPIJ Web (MINJUSDH): https://spijweb.minjus.gob.pe
 * - Portal Único del Estado Peruano (Normas Legales): https://www.gob.pe
 * - Tribunal Constitucional (SEDETC): https://www.tc.gob.pe & https://jurisprudencia.sedetc.gob.pe
 * - Poder Judicial (Jurisprudencia & CEJ): https://jurisprudencia.pj.gob.pe & https://cej.pj.gob.pe
 *
 * Principios de seguridad y fidelidad:
 * 1. Timeouts cortos (3.5s) y caché TTL en memoria para no degradar latencia ni saturar portales.
 * 2. Nunca elude CAPTCHAs ni barreras anti-bot (p. ej. CEJ); informa con transparencia cuando
 *    una consulta requiere verificación manual en el portal judicial.
 * 3. Todo contenido externo se sanitiza (sin HTML/scripts) y se aísla como dato documental.
 */

export interface OfficialSourceHit {
  sourceName: string;
  sourceDomain: string;
  title: string;
  referenceNumber?: string;
  publishedDate?: string;
  summary: string;
  url: string;
  pdfUrl?: string;
  verifiedExists: boolean;
}

export interface OfficialGroundingResult {
  hits: OfficialSourceHit[];
  formattedBlock: string;
  mentionsCejExpediente: boolean;
  queriedNorms: string[];
}

export const OFFICIAL_PERUVIAN_PORTALS = {
  CONGRESO: 'https://www.leyes.congreso.gob.pe',
  EL_PERUANO: 'https://diariooficial.elperuano.pe/Normas',
  EL_PERUANO_BUSQUEDAS: 'https://busquedas.elperuano.pe',
  SPIJ: 'https://spijweb.minjus.gob.pe',
  TC: 'https://www.tc.gob.pe',
  TC_JURISPRUDENCIA: 'https://jurisprudencia.sedetc.gob.pe',
  PJ_JURISPRUDENCIA: 'https://jurisprudencia.pj.gob.pe/jurisprudenciaweb/faces/page/inicio.xhtml',
  CEJ: 'https://cej.pj.gob.pe/cej/forms/busquedaform.html',
  GOB_PE: 'https://www.gob.pe',
} as const;

const REQUEST_TIMEOUT_MS = 3500;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hora para consultas normativas
const DAILY_EDITION_CACHE_TTL_MS = 15 * 60 * 1000; // 15 min para edición diaria de El Peruano
const MAX_CACHE_ENTRIES = 500;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const queryCache = new Map<string, CacheEntry<any>>();

function getCached<T>(key: string): T | null {
  const entry = queryCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    queryCache.delete(key);
    return null;
  }
  return entry.value as T;
}

function setCached<T>(key: string, value: T, ttlMs: number = CACHE_TTL_MS): void {
  if (queryCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = queryCache.keys().next().value;
    if (firstKey) queryCache.delete(firstKey);
  }
  queryCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export function clearOfficialSourcesCache(): void {
  queryCache.clear();
}

function decodeHtmlEntities(input: string): string {
  if (!input) return '';
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    });
}

function sanitizeExternalText(raw: string, maxLen = 450): string {
  if (!raw) return '';
  const stripped = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(stripped)
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

const USER_AGENT = 'Mozilla/5.0 (compatible; HardmanLegalBot/2.0; +https://hardman.lat)';

async function fetchWithTimeout(url: string, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<Response> {
  return fetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'application/json, text/html;q=0.9, */*;q=0.8',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * 1. Consulta directa al Archivo Digital de la Legislación del Perú (Congreso de la República)
 * Verifica la existencia real de una Ley N° específica mediante DetLeyNume_1p.aspx.
 */
export async function lookupCongresoLaw(lawNumber: string): Promise<OfficialSourceHit | null> {
  const cleanNum = lawNumber.replace(/[^\d]/g, '');
  if (!cleanNum || cleanNum.length > 6) return null;

  const cacheKey = `congreso:ley:${cleanNum}`;
  const cached = getCached<OfficialSourceHit | null>(cacheKey);
  if (cached !== null) return cached;

  const url = `${OFFICIAL_PERUVIAN_PORTALS.CONGRESO}/DetLeyNume_1p.aspx?xNorma=6&xNumero=${cleanNum}&xTipoNorma=0`;
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) {
      setCached(cacheKey, null);
      return null;
    }
    const html = await res.text();
    const cleanText = sanitizeExternalText(html, 2000);

    // Extraer título oficial entre "LEY <num>" y "Emisión de autografa" / "Promulgación" / "Publicación"
    const titleMatch = cleanText.match(
      new RegExp(`LEY\\s+${cleanNum}\\s+([\\s\\S]{5,400}?)(?=Emisi[óo]n\\s+de\\s+autografa|Promulgaci[óo]n:|Publicaci[óo]n:|Observaciones:)`, 'i')
    );
    const pubMatch = cleanText.match(/Publicaci[óo]n:\s*(\d{2}\/\d{2}\/\d{4})/i);

    if (!titleMatch) {
      setCached(cacheKey, null);
      return null;
    }

    const hit: OfficialSourceHit = {
      sourceName: 'Congreso de la República — Archivo Digital de la Legislación',
      sourceDomain: 'leyes.congreso.gob.pe',
      title: `Ley N° ${cleanNum}: ${titleMatch[1].trim()}`,
      referenceNumber: `Ley N° ${cleanNum}`,
      publishedDate: pubMatch ? pubMatch[1] : undefined,
      summary: titleMatch[1].trim(),
      url,
      verifiedExists: true,
    };
    setCached(cacheKey, hit);
    return hit;
  } catch {
    return null;
  }
}

/**
 * 2. Consulta directa a SPIJ Web (Ministerio de Justicia y Derechos Humanos - MINJUSDH)
 * Utiliza la API REST pública de spijweb.minjus.gob.pe filtrando exclusivamente contenido normativo oficial.
 */
export async function searchSpijWeb(query: string, limit: number = 4): Promise<OfficialSourceHit[]> {
  const cleanQuery = query.trim().slice(0, 120);
  if (cleanQuery.length < 2) return [];

  const cacheKey = `spij:${cleanQuery.toLowerCase()}:${limit}`;
  const cached = getCached<OfficialSourceHit[]>(cacheKey);
  if (cached) return cached;

  const url = `${OFFICIAL_PERUVIAN_PORTALS.SPIJ}/wp-json/wp/v2/posts?search=${encodeURIComponent(cleanQuery)}&per_page=${limit}`;
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) return [];
    const posts = (await res.json()) as any[];
    if (!Array.isArray(posts)) return [];

    const OFFICIAL_TITLE_RE = /\b(?:ley|decreto|resoluci[óo]n|c[óo]digo|reglamento|jurisprudencia|pleno|acuerdo|constituci[óo]n|tupa|directiva|ordenanza|sentencia)\b/i;

    const hits: OfficialSourceHit[] = [];
    for (const p of posts) {
      const title = sanitizeExternalText(p?.title?.rendered || '', 220);
      if (!title || !OFFICIAL_TITLE_RE.test(title)) continue;
      const excerpt = sanitizeExternalText(p?.excerpt?.rendered || '', 300);
      const contentHtml = String(p?.content?.rendered || '');
      const pdfMatch = contentHtml.match(/href="(https:\/\/spijweb\.minjus\.gob\.pe\/[^"]+\.pdf)"/i);

      hits.push({
        sourceName: 'SPIJ Web — MINJUSDH',
        sourceDomain: 'spijweb.minjus.gob.pe',
        title,
        publishedDate: typeof p?.date === 'string' ? p.date.slice(0, 10) : undefined,
        summary: excerpt || title,
        url: typeof p?.link === 'string' ? p.link : OFFICIAL_PERUVIAN_PORTALS.SPIJ,
        pdfUrl: pdfMatch ? pdfMatch[1] : undefined,
        verifiedExists: true,
      });
    }

    setCached(cacheKey, hits);
    return hits;
  } catch {
    return [];
  }
}

/**
 * 3. Consulta directa al Portal Único del Estado Peruano (gob.pe)
 * Cubre normas publicadas por MINJUSDH, Congreso, PJ, MEF, SUNAFIL, INDECOPI, OECE, etc.
 */
export async function searchGobPeNorms(query: string, limit: number = 4): Promise<OfficialSourceHit[]> {
  const cleanQuery = query.trim().slice(0, 120);
  if (cleanQuery.length < 3) return [];

  const cacheKey = `gobpe:${cleanQuery.toLowerCase()}:${limit}`;
  const cached = getCached<OfficialSourceHit[]>(cacheKey);
  if (cached) return cached;

  const url = `${OFFICIAL_PERUVIAN_PORTALS.GOB_PE}/busquedas.json?term=${encodeURIComponent(cleanQuery)}`;
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) return [];
    const data = (await res.json()) as any;
    const rawResults = data?.data?.attributes?.results;
    if (!Array.isArray(rawResults)) return [];

    const hits: OfficialSourceHit[] = [];
    for (const r of rawResults) {
      if (hits.length >= limit) break;
      // Priorizar normas legales oficiales (Rule / norma) o publicaciones institucionales relevantes
      const isNorm = r?.document_type === 'norma' || r?.searchable_type === 'Rule';
      const titleHtml = String(r?.url || '');
      const hrefMatch = titleHtml.match(/href="([^"]+)"/i);
      const anchorText = sanitizeExternalText(titleHtml, 200);
      const subject = sanitizeExternalText(String(r?.subject || ''), 240);
      const content = sanitizeExternalText(String(r?.content || ''), 280);
      const institution = sanitizeExternalText(String(r?.content_sub_title_card || ''), 120);

      if (!isNorm && !subject && !content) continue;

      const resolvedUrl = hrefMatch
        ? (hrefMatch[1].startsWith('http') ? hrefMatch[1] : `${OFFICIAL_PERUVIAN_PORTALS.GOB_PE}${hrefMatch[1]}`)
        : OFFICIAL_PERUVIAN_PORTALS.GOB_PE;

      hits.push({
        sourceName: institution ? `Estado Peruano (${institution})` : 'Estado Peruano — gob.pe',
        sourceDomain: 'gob.pe',
        title: anchorText || subject || sanitizeExternalText(String(r?.name_with_parent || ''), 200),
        publishedDate: typeof r?.publication === 'string' && r.publication ? r.publication : undefined,
        summary: subject || content || anchorText,
        url: resolvedUrl,
        pdfUrl: typeof r?.action_url === 'string' && r.action_url.endsWith('.pdf') ? r.action_url : undefined,
        verifiedExists: true,
      });
    }

    setCached(cacheKey, hits);
    return hits;
  } catch {
    return [];
  }
}

/**
 * 4. Consulta directa a la Edición Oficial del Día en el Diario Oficial El Peruano
 * Obtiene normas publicadas hoy/recientemente en diariooficial.elperuano.pe/Normas/LoadNormasLegales.
 */
export async function fetchElPeruanoLatestNorms(filterKeyword?: string, limit: number = 5): Promise<OfficialSourceHit[]> {
  const cacheKey = 'elperuano:latest';
  let parsed = getCached<OfficialSourceHit[]>(cacheKey);

  if (!parsed) {
    const url = `${OFFICIAL_PERUVIAN_PORTALS.EL_PERUANO}/LoadNormasLegales`;
    try {
      const res = await fetchWithTimeout(url);
      if (!res.ok) return [];
      const html = await res.text();
      const articles = html.split(/<article\s+class="edicionesoficiales_articulos">/i).slice(1);
      const items: OfficialSourceHit[] = [];

      for (const art of articles.slice(0, 40)) {
        const entityMatch = art.match(/<h4>([\s\S]*?)<\/h4>/i);
        const linkMatch = art.match(/<h5>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h5>/i);
        const summaryMatch = art.match(/<p>([\s\S]*?)<\/p>/i);
        if (!linkMatch) continue;

        const entity = sanitizeExternalText(entityMatch ? entityMatch[1] : 'Normas Legales', 100);
        const title = sanitizeExternalText(linkMatch[2], 220);
        const normUrl = linkMatch[1].startsWith('http') ? linkMatch[1] : `${OFFICIAL_PERUVIAN_PORTALS.EL_PERUANO}${linkMatch[1]}`;
        const summary = sanitizeExternalText(summaryMatch ? summaryMatch[1] : title, 320);

        items.push({
          sourceName: `Diario Oficial El Peruano (${entity})`,
          sourceDomain: 'diariooficial.elperuano.pe',
          title,
          summary,
          url: normUrl,
          verifiedExists: true,
        });
      }

      parsed = items;
      setCached(cacheKey, parsed, DAILY_EDITION_CACHE_TTL_MS);
    } catch {
      return [];
    }
  }

  if (!filterKeyword || !filterKeyword.trim()) {
    return parsed.slice(0, limit);
  }

  const terms = filterKeyword
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/\s+/)
    .filter((w) => w.length > 2);

  if (terms.length === 0) return parsed.slice(0, limit);

  const matched = parsed.filter((item) => {
    const hay = `${item.title} ${item.summary} ${item.sourceName}`
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    return terms.some((t) => hay.includes(t));
  });

  return matched.slice(0, limit);
}

/**
 * Extrae números específicos de normas jurídicas mencionadas en una consulta o respuesta.
 */
export function extractNormQueries(text: string): {
  laws: string[];
  decrees: string[];
  tcCases: string[];
  asksLatestElPeruano: boolean;
  mentionsCejExpediente: boolean;
} {
  const clean = (text || '').slice(0, 6000);
  const laws = new Set<string>();
  const decrees = new Set<string>();
  const tcCases = new Set<string>();

  for (const m of clean.matchAll(/\bLey\s*(?:N[°º.]?\s*|Nro\.?\s*)?(\d{4,5})\b/gi)) {
    laws.add(m[1]);
  }
  for (const m of clean.matchAll(/\b(?:D\.?\s*Leg\.?|Decreto\s+Legislativo)\s*(?:N[°º.]?\s*|Nro\.?\s*)?(\d{3,4})\b/gi)) {
    decrees.add(`Decreto Legislativo ${m[1]}`);
  }
  for (const m of clean.matchAll(/\b(?:D\.?\s*S\.?|Decreto\s+Supremo)\s*(?:N[°º.]?\s*|Nro\.?\s*)?(\d{1,4}[-–]\d{4}[-–][A-Z]{2,8})\b/gi)) {
    decrees.add(`Decreto Supremo ${m[1].replace('–', '-')}`);
  }
  for (const m of clean.matchAll(/\b(?:Exp\.?|Expediente|STC)\s*(?:N[°º.]?\s*)?(\d{3,5}[-–]\d{4}[-–][A-Z]{2,5}\/TC)\b/gi)) {
    tcCases.add(m[1].replace('–', '-').toUpperCase());
  }

  const asksLatestElPeruano = /\b(?:el\s+peruano|normas?\s+legales?\s+(?:de\s+hoy|recientes?|publicad[ao]s)|hoy\s+en\s+el\s+peruano|sep(?:a|á)rata\s+especial|vigente\s+al?\s+d[íi]a\s+de\s+hoy|última(?:s)?\s+norma(?:s)?)\b/i.test(clean);
  const mentionsCejExpediente = /\b(?:cej|consulta\s+de\s+expedientes?\s+judiciales?|estado\s+de\s+mi\s+expediente|revisar\s+el\s+expediente\s+en\s+el\s+pj|seguimiento\s+del\s+expediente)\b/i.test(clean);

  return {
    laws: Array.from(laws).slice(0, 3),
    decrees: Array.from(decrees).slice(0, 3),
    tcCases: Array.from(tcCases).slice(0, 2),
    asksLatestElPeruano,
    mentionsCejExpediente,
  };
}

/**
 * Orquestador de consulta en vivo a los portales oficiales peruanos (Pre-Generación).
 * Ejecuta consultas en paralelo con tolerancia a fallos y devuelve un bloque documental
 * autorizado para inyectar en el System Prompt.
 */
export async function getOfficialSourcesGrounding(userQuery: string): Promise<OfficialGroundingResult> {
  if (process.env.OFFICIAL_PORTALS_ENABLED === 'false') {
    return { hits: [], formattedBlock: '', mentionsCejExpediente: false, queriedNorms: [] };
  }

  // Aislar la instrucción real del usuario si adjuntó un documento extenso
  let effectiveQuery = (userQuery || '').trim();
  if (effectiveQuery.includes('--- FIN DEL DOCUMENTO ---')) {
    const parts = effectiveQuery.split('--- FIN DEL DOCUMENTO ---');
    const tail = parts[parts.length - 1].trim();
    if (tail.length >= 8) effectiveQuery = tail;
  } else {
    effectiveQuery = effectiveQuery.slice(0, 1500);
  }

  const extracted = extractNormQueries(effectiveQuery);
  const queriedNorms: string[] = [
    ...extracted.laws.map((l) => `Ley N° ${l}`),
    ...extracted.decrees,
    ...extracted.tcCases,
  ];

  const tasks: Promise<OfficialSourceHit[]>[] = [];

  for (const lawNum of extracted.laws) {
    tasks.push(lookupCongresoLaw(lawNum).then((h) => (h ? [h] : [])));
    tasks.push(searchSpijWeb(`Ley ${lawNum}`, 2));
    tasks.push(searchGobPeNorms(`Ley ${lawNum}`, 2));
  }

  for (const dec of extracted.decrees) {
    tasks.push(searchGobPeNorms(dec, 2));
    tasks.push(searchSpijWeb(dec, 2));
  }

  for (const tc of extracted.tcCases) {
    tasks.push(searchGobPeNorms(tc, 2));
  }

  if (extracted.asksLatestElPeruano) {
    tasks.push(fetchElPeruanoLatestNorms(undefined, 5));
  } else if (extracted.laws.length === 0 && extracted.decrees.length === 0 && effectiveQuery.length >= 20) {
    // Búsqueda liviana en El Peruano hoy + Gob.pe para temas normativos recientes
    const keywords = effectiveQuery
      .replace(/[^\wáéíóúñÁÉÍÓÚÑ\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 4)
      .slice(0, 4)
      .join(' ');
    if (keywords.length >= 6) {
      tasks.push(fetchElPeruanoLatestNorms(keywords, 2));
      tasks.push(searchGobPeNorms(keywords, 2));
    }
  }

  const settled = await Promise.allSettled(tasks);
  const rawHits: OfficialSourceHit[] = [];
  for (const s of settled) {
    if (s.status === 'fulfilled' && Array.isArray(s.value)) {
      rawHits.push(...s.value);
    }
  }

  // Deduplicar por URL + Título
  const seen = new Set<string>();
  const hits: OfficialSourceHit[] = [];
  for (const h of rawHits) {
    const key = `${h.sourceDomain}|${h.title.toLowerCase().slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push(h);
  }

  let formattedBlock = '';
  if (hits.length > 0 || extracted.mentionsCejExpediente) {
    const lines: string[] = [
      '',
      '',
      '════════════════════════════════════════════════════════════════',
      'FUENTES OFICIALES DEL ESTADO PERUANO — CONSULTA EN VIVO',
      '(Datos recuperados directamente de leyes.congreso.gob.pe, diariooficial.elperuano.pe, spijweb.minjus.gob.pe y gob.pe)',
      '════════════════════════════════════════════════════════════════',
    ];

    if (hits.length > 0) {
      lines.push('<<<DOCUMENTOS_OFICIALES_VERIFICADOS>>>');
      for (const h of hits.slice(0, 8)) {
        lines.push(`- [${h.sourceName}] ${h.title}${h.publishedDate ? ` (Publicado: ${h.publishedDate})` : ''}`);
        if (h.summary && h.summary !== h.title) {
          lines.push(`  Resumen oficial: ${h.summary}`);
        }
        lines.push(`  Enlace oficial: ${h.url}${h.pdfUrl ? ` | PDF: ${h.pdfUrl}` : ''}`);
      }
      lines.push('<<<FIN_DOCUMENTOS_OFICIALES>>>');
      lines.push('REGLA DE USO: Cita exactamente la numeración y sumilla verificada arriba. Si un artículo específico no figura aquí ni en el corpus local, no lo inventes y marca [VERIFICAR TEXTO ÍNTEGRO EN PORTAL OFICIAL].');
    }

    if (extracted.mentionsCejExpediente) {
      lines.push('');
      lines.push('AVISO OBLIGATORIO SOBRE CEJ (PODER JUDICIAL):');
      lines.push(`El portal de Consulta de Expedientes Judiciales (${OFFICIAL_PERUVIAN_PORTALS.CEJ}) cuenta con validación CAPTCHA/anti-bot interactiva. Está TERMINANTEMENTE PROHIBIDO inventar resoluciones, fechas de audiencia o estados de un expediente judicial no adjunto. Indica al abogado que debe consultar su expediente directamente en ${OFFICIAL_PERUVIAN_PORTALS.CEJ} o adjuntar las resoluciones descargadas en este chat para auditarlas.`);
    }

    lines.push('════════════════════════════════════════════════════════════════');
    formattedBlock = lines.join('\n');
  }

  return {
    hits,
    formattedBlock,
    mentionsCejExpediente: extracted.mentionsCejExpediente,
    queriedNorms,
  };
}

/**
 * Verificación en vivo Post-Generación para una norma específica (Ley N°, D.Leg., D.S.)
 * citada por el modelo que no figuraba en el corpus local ni en el grounding inicial.
 */
export async function verifySingleNormLive(
  kind: 'ley' | 'dleg' | 'ds',
  rawRef: string
): Promise<OfficialSourceHit | null> {
  if (process.env.OFFICIAL_PORTALS_ENABLED === 'false') return null;

  if (kind === 'ley') {
    const numMatch = rawRef.match(/(\d{3,5})/);
    if (numMatch) {
      const congresoHit = await lookupCongresoLaw(numMatch[1]);
      if (congresoHit) return congresoHit;
      const spijHits = await searchSpijWeb(`Ley ${numMatch[1]}`, 1);
      if (spijHits.length > 0 && spijHits[0].title.includes(numMatch[1])) return spijHits[0];
    }
  }

  const gobHits = await searchGobPeNorms(rawRef, 2);
  const numToken = rawRef.match(/\d{2,5}(?:[-–]\d{4})?/)?.[0]?.replace('–', '-');
  if (numToken) {
    const exactGob = gobHits.find((h) => `${h.title} ${h.summary}`.includes(numToken));
    if (exactGob) return exactGob;
  }

  const spijHits = await searchSpijWeb(rawRef, 2);
  if (numToken) {
    const exactSpij = spijHits.find((h) => `${h.title} ${h.summary}`.includes(numToken));
    if (exactSpij) return exactSpij;
  }

  return null;
}
