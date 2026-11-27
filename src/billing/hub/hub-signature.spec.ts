import { createHmac } from 'crypto';
import { isValidHubSignature } from './hub-signature';

const SECRET = 'whsec_abc';
const BODY = Buffer.from('{"event_id":"e1","type":"payment.completed"}');
const HEX = createHmac('sha256', SECRET).update(BODY).digest('hex');

describe('isValidHubSignature', () => {
  it('accepte v1=<hmac du corps brut avec le secret entier>', () => {
    expect(isValidHubSignature(BODY, `v1=${HEX}`, SECRET)).toBe(true);
    expect(isValidHubSignature(BODY, `v1=${HEX.toUpperCase()}`, SECRET)).toBe(
      true,
    );
  });

  it.each([
    ['absente', undefined],
    ['vide', ''],
    ['sans préfixe', HEX],
    ['autre préfixe', `v2=${HEX}`],
    ['tronquée', `v1=${HEX.slice(0, 62)}`],
    ['trop longue', `v1=${HEX}0`],
    ['non hexadécimale', `v1=${'z'.repeat(64)}`],
    ['fausse', `v1=${'0'.repeat(64)}`],
  ])('refuse une signature %s', (_label, header) => {
    expect(isValidHubSignature(BODY, header, SECRET)).toBe(false);
  });

  it('refuse la signature d’un autre secret, ou d’un secret tronqué', () => {
    const withPrefixOnly = createHmac('sha256', 'abc')
      .update(BODY)
      .digest('hex');
    expect(isValidHubSignature(BODY, `v1=${withPrefixOnly}`, SECRET)).toBe(
      false,
    );
  });
});
