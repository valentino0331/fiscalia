import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  extractNormQueries,
  lookupCongresoLaw,
  searchSpijWeb,
  searchGobPeNorms,
  fetchElPeruanoLatestNorms,
  getOfficialSourcesGrounding,
  clearOfficialSourcesCache,
} from '../lib/officialSourcesConnector';
import { auditStatutoryReferencesAsync } from '../ai/statutoryGroundingAudit';
import { StreamingCitationFilter } from '../ai/streamingCitationFilter';

describe('Official Peruvian Sources Connector & Anti-Hallucination Shields', () => {
  beforeEach(() => {
    clearOfficialSourcesCache();
    vi.restoreAllMocks();
    delete process.env.OFFICIAL_PORTALS_ENABLED;
  });

  it('extractNormQueries identifies laws, decrees, TC dossiers, El Peruano, and CEJ requests', () => {
    const res = extractNormQueries(
      'Analiza la Ley N° 32069, el D.Leg. 1585, el D.S. 006-2026-JUS, el Exp. N° 01234-2024-PA/TC, lo publicado hoy en El Peruano y revisa mi expediente en el CEJ.'
    );

    expect(res.laws).toContain('32069');
    expect(res.decrees).toContain('Decreto Legislativo 1585');
    expect(res.decrees).toContain('Decreto Supremo 006-2026-JUS');
    expect(res.tcCases).toContain('01234-2024-PA/TC');
    expect(res.asksLatestElPeruano).toBe(true);
    expect(res.mentionsCejExpediente).toBe(true);
  });

  it('lookupCongresoLaw parses official Congreso title & publication date and returns null on 404', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      text: async () => `
        <html><body>
          DETALLE DE LA NORMA LEY 32069 LEY GENERAL DE CONTRATACIONES PÚBLICAS
          Emisión de autografa: 31/05/2024 Promulgación: 21/06/2024 Publicación: 24/06/2024
        </body></html>
      `,
    } as any);

    const hit = await lookupCongresoLaw('32069');
    expect(hit).not.toBeNull();
    expect(hit?.referenceNumber).toBe('Ley N° 32069');
    expect(hit?.title).toContain('LEY GENERAL DE CONTRATACIONES PÚBLICAS');
    expect(hit?.publishedDate).toBe('24/06/2024');
    expect(hit?.sourceDomain).toBe('leyes.congreso.gob.pe');

    // Nonexistent law returns 404 -> null
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 404 } as any);
    const missing = await lookupCongresoLaw('99999');
    expect(missing).toBeNull();
  });

  it('searchSpijWeb filters non-official spam titles and sanitizes HTML', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => [
        {
          title: { rendered: 'LEY N° 32069' },
          excerpt: { rendered: '<p>Ley General de Contrataciones Públicas.</p><script>alert(1)</script>' },
          content: { rendered: '<a href="https://spijweb.minjus.gob.pe/wp-content/uploads/2024/06/L-32069.pdf">PDF</a>' },
          link: 'https://spijweb.minjus.gob.pe/ley-n-32069/',
          date: '2024-06-24T10:00:00',
        },
        {
          title: { rendered: 'Promo spam sin carácter normativo' },
          excerpt: { rendered: '<p>Publicidad</p>' },
          content: { rendered: '' },
          link: 'https://example.com/spam',
        },
      ],
    } as any);

    const hits = await searchSpijWeb('32069', 4);
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toBe('LEY N° 32069');
    expect(hits[0].summary).toBe('Ley General de Contrataciones Públicas.');
    expect(hits[0].summary).not.toContain('<script>');
    expect(hits[0].pdfUrl).toBe('https://spijweb.minjus.gob.pe/wp-content/uploads/2024/06/L-32069.pdf');
  });

  it('searchGobPeNorms parses gob.pe JSON results safely', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          attributes: {
            results: [
              {
                document_type: 'norma',
                searchable_type: 'Rule',
                publication: '24 de junio de 2024',
                subject: 'Ley General de Contrataciones Públicas - Ley N° 32069',
                url: '<a href="/institucion/ositran/normas-legales/8408091-32069">Ley N.° 32069</a>',
                content_sub_title_card: 'OSITRAN',
                action_url: 'https://cdn.www.gob.pe/uploads/document/file/9652390/7901277-32069-txm.pdf',
              },
            ],
          },
        },
      }),
    } as any);

    const hits = await searchGobPeNorms('Ley 32069');
    expect(hits).toHaveLength(1);
    expect(hits[0].sourceDomain).toBe('gob.pe');
    expect(hits[0].url).toBe('https://www.gob.pe/institucion/ositran/normas-legales/8408091-32069');
    expect(hits[0].pdfUrl).toContain('.pdf');
  });

  it('fetchElPeruanoLatestNorms parses daily Normas Legales HTML', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      text: async () => `
        <article class="edicionesoficiales_articulos">
          <div class="ediciones_texto">
            <h4>ECONOM&#205;A Y FINANZAS</h4>
            <h5><a href="https://busquedas.elperuano.pe/dispositivo/EX/2579740-1">RESOLUCI&#211;N MINISTERIAL N&#176; 539-2026-EF/52</a></h5>
            <p>Aprueban documento de gestión financiera</p>
          </div>
        </article>
      `,
    } as any);

    const hits = await fetchElPeruanoLatestNorms(undefined, 5);
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toBe('RESOLUCIÓN MINISTERIAL N° 539-2026-EF/52');
    expect(hits[0].url).toBe('https://busquedas.elperuano.pe/dispositivo/EX/2579740-1');
  });

  it('getOfficialSourcesGrounding includes CEJ anti-fabrication notice when expediente CEJ is mentioned', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 404 } as any);

    const res = await getOfficialSourcesGrounding('Necesito saber qué pasó en mi expediente en el CEJ');
    expect(res.mentionsCejExpediente).toBe(true);
    expect(res.formattedBlock).toContain('cej.pj.gob.pe/cej/forms/busquedaform.html');
    expect(res.formattedBlock).toContain('TERMINANTEMENTE PROHIBIDO inventar resoluciones');
  });

  it('auditStatutoryReferencesAsync promotes live-verified laws and keeps unverified laws flagged', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.includes('xNumero=32199')) {
        return {
          ok: true,
          text: async () =>
            'DETALLE DE LA NORMA LEY 32199 LEY DE PRUEBA VERIFICADA EN CONGRESO Publicación: 15/01/2025',
        } as any;
      }
      return { ok: false, status: 404, json: async () => ({}) } as any;
    });

    const report = await auditStatutoryReferencesAsync(
      'Conforme a la Ley N° 32199 y a la supuesta Ley N° 31999 de prueba.'
    );

    expect(report.verifiedLive?.some((r) => r.raw.includes('32199'))).toBe(true);
    expect(report.uncontrasted.some((r) => r.raw.includes('31999'))).toBe(true);
    expect(report.note).toContain('Normas contrastadas en vivo');
    expect(report.note).toContain('Ley N° 31999');
  });

  it('StreamingCitationFilter blocks unverified Tribunal Constitucional STC citations in real time', () => {
    const chunks: string[] = [];
    const filter = new StreamingCitationFilter((c) => chunks.push(c));
    filter.processChunk('Según la STC N° 99999-2025-PA/TC del Tribunal Constitucional.');
    filter.flush();

    const output = chunks.join('');
    const bodyBeforeNote = output.split('NOTA DE RIGOR Y AUDITORÍA PROCESAL')[0];
    expect(bodyBeforeNote).not.toContain('99999-2025-PA/TC');
    expect(bodyBeforeNote).toContain('sentencia TC pendiente de verificación documental');
    expect(filter.getUnverifiedCitations()).toContain('STC N° 99999-2025-PA/TC');
  });
});
