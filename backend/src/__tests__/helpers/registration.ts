/** Fixtures for 4G controller registration tests (no real devices, no credentials). */
import crypto from 'crypto';

export const TEST_PROJECT = 'Alpha Project';

let seq = 0;
/** A unique 15-digit IMEI with a valid Luhn check digit. */
export function validImei(): string {
  const body = `35${String(Date.now() % 1e8).padStart(8, '0')}${String(++seq % 10000).padStart(4, '0')}`;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let d = Number(body[i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return body + String((10 - (sum % 10)) % 10);
}

/** A valid registration body; override any field. */
export const regBody = (over: Record<string, unknown> = {}) => ({
  name: 'Pump House',
  assetId: `PH-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
  model: 'io-4di4do-2ai2ao',
  communicationType: '4G',
  imei: validImei(),
  project: TEST_PROJECT,
  siteName: 'Village A',
  ...over,
});
