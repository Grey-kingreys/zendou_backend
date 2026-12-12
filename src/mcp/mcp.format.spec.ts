import { formatDomain } from './mcp.format';
import { INSTRUCTIONS } from './mcp.server';

const ZONE = 'kingreys.fr';
const dkim = [1, 2, 3].map((i) => ({
  type: 'CNAME',
  name: `tok${i}._domainkey.demo.${ZONE}`,
  value: `tok${i}.dkim.amazonses.com`,
}));

const sample = (over: Record<string, unknown> = {}) => ({
  id: 'd1',
  name: `demo.${ZONE}`,
  status: 'PENDING',
  mailFromDomain: `bounce.demo.${ZONE}`,
  mailFromStatus: 'PENDING',
  dkimRecords: dkim,
  recommendedRecords: [
    {
      type: 'TXT',
      name: `_dmarc.demo.${ZONE}`,
      value: 'v=DMARC1; p=none',
      purpose: 'DMARC',
      note: 'Optionnel',
    },
    {
      type: 'MX',
      name: `bounce.demo.${ZONE}`,
      value: 'feedback-smtp.eu-west-1.amazonses.com',
      priority: 10,
      purpose: 'MX',
      note: 'Pour MAIL FROM',
    },
    {
      type: 'TXT',
      name: `bounce.demo.${ZONE}`,
      value: 'v=spf1 include:amazonses.com ~all',
      purpose: 'SPF',
    },
  ],
  ...over,
});

/** Contenus des blocs de code (chaque clôture seule sur sa ligne). */
function blocks(text: string): string[][] {
  const out: string[][] = [];
  let cur: string[] | null = null;
  for (const line of text.split('\n')) {
    if (line === '```') {
      if (cur) {
        out.push(cur);
        cur = null;
      } else cur = [];
    } else if (cur) cur.push(line);
  }
  return out;
}

describe('formatDomain (rendu DNS)', () => {
  const text = formatDomain(sample());

  it('ajoute la ligne de zone supposée', () => {
    expect(text).toContain(`Zone DNS supposée : ${ZONE} (les noms`);
  });

  it('nom relatif dans le bloc et nom complet en texte', () => {
    expect(text).toContain(
      'Nom (nom complet : tok1._domainkey.demo.kingreys.fr) :\n```\ntok1._domainkey.demo\n```',
    );
  });

  it('numérotation : DKIM 1-3 puis MX 4, SPF 5, DMARC 6', () => {
    const idx = [
      'Enregistrement 1 : CNAME',
      'Enregistrement 3 : CNAME',
      'Enregistrement 4 : MX, priorité 10',
      'Enregistrement 5 : TXT',
      'Enregistrement 6 : TXT',
    ].map((s) => text.indexOf(s));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    const rec = text.split('Enregistrement 5')[1].split('Enregistrement 6')[0];
    expect(rec).toContain('Rôle : SPF');
    expect(text.split('Enregistrement 6')[1]).toContain('Rôle : DMARC');
  });

  it('bounce.demo et _dmarc.demo en blocs', () => {
    expect(text).toContain('```\nbounce.demo\n```');
    expect(text).toContain('```\n_dmarc.demo\n```');
  });

  it('chaque valeur seule dans son bloc', () => {
    const all = blocks(text);
    expect(all).toHaveLength(12);
    for (const b of all) expect(b).toHaveLength(1);
    expect(all.map((b) => b[0])).toContain('v=spf1 include:amazonses.com ~all');
  });

  it('priorité uniquement sur le MX', () => {
    expect(text.match(/priorité/g)).toHaveLength(1);
    expect(text).toContain('MX, priorité 10');
  });

  it('Rôle et Note après le bloc Valeur', () => {
    expect(text).toContain(
      'Valeur :\n```\nfeedback-smtp.eu-west-1.amazonses.com\n```\nRôle : MX\nNote : Pour MAIL FROM',
    );
  });

  it('aucun tableau', () => {
    expect(text).not.toContain('|');
  });

  it('titres de section', () => {
    expect(text).toContain('Enregistrements DNS requis (DKIM) :');
    expect(text).toContain(
      'Enregistrements DNS recommandés (MAIL FROM MX et SPF, DMARC) :',
    );
  });

  it('sections vides', () => {
    const t = formatDomain(sample({ dkimRecords: [], recommendedRecords: [] }));
    expect(t).toContain('Enregistrements DNS requis (DKIM) : aucun.');
    expect(t).toContain(
      'Enregistrements DNS recommandés (MAIL FROM MX et SPF, DMARC) : aucun.',
    );
  });

  it('apex : nom égal à la zone -> @', () => {
    const t = formatDomain(
      sample({
        name: ZONE,
        dkimRecords: [],
        recommendedRecords: [
          {
            type: 'TXT',
            name: `${ZONE}.`,
            value: 'v=spf1 ~all',
            purpose: 'SPF',
          },
        ],
      }),
    );
    expect(t).toContain(`Nom (nom complet : ${ZONE}) :\n\`\`\`\n@\n\`\`\``);
  });

  it('sans zone (localhost, IP) : nom complet, pas de ligne de zone', () => {
    for (const name of ['localhost', '192.168.1.10']) {
      const t = formatDomain(
        sample({
          name,
          dkimRecords: [
            { type: 'CNAME', name: `tok1._domainkey.${name}`, value: 'v' },
          ],
          recommendedRecords: [],
        }),
      );
      expect(t).not.toContain('Zone DNS supposée');
      expect(t).toContain(`\`\`\`\ntok1._domainkey.${name}\n\`\`\``);
    }
  });

  it('purposes inconnus à la fin, ordre d’origine conservé', () => {
    const t = formatDomain(
      sample({
        dkimRecords: [],
        recommendedRecords: [
          { type: 'TXT', name: `x1.${ZONE}`, value: 'a', purpose: 'ZZ' },
          { type: 'TXT', name: `x2.${ZONE}`, value: 'b', purpose: 'YY' },
          { type: 'TXT', name: `_dmarc.${ZONE}`, value: 'c', purpose: 'DMARC' },
        ],
      }),
    );
    expect(blocks(t).map((b) => b[0])).toEqual([
      '_dmarc',
      'c',
      'x1',
      'a',
      'x2',
      'b',
    ]);
  });
});

describe('INSTRUCTIONS', () => {
  it('contient le paragraphe sur la présentation des enregistrements DNS', () => {
    expect(INSTRUCTIONS).toContain(
      'Quand tu affiches des enregistrements DNS, présente chaque enregistrement séparément',
    );
    expect(INSTRUCTIONS).toContain('DNS only (nuage gris)');
  });
});
