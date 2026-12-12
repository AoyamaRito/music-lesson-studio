// >>> BLOCK header type=header
import { validateEvent, EVENT_TYPES } from '../src/events/schema.js';
// <<< /BLOCK header
// >>> BLOCK iso type=function
const iso = (s) => typeof s === 'string' && !Number.isNaN(Date.parse(s));
// <<< /BLOCK iso
// >>> BLOCK log type=function
const log = (...a) => console.log(...a);
// <<< /BLOCK log
// >>> BLOCK footer type=footer

log('iso("2026"):', iso('2026'));
log('iso("March 5, 2026"):', iso('March 5, 2026'));
log('iso("2026-99-99T99:99:99Z"):', iso('2026-99-99T99:99:99Z'));
log('iso(" 2026-01-01T00:00:00Z "):', iso(' 2026-01-01T00:00:00Z '));

const base = { eventId: 'E1', type: EVENT_TYPES.RESERVATION_SUBMITTED, occurredAt: '2026-01-01T00:00:00Z', actor: 'a', reason: 'r',
  payload: { studentId: 'S1', submissionId: 'X', candidateDatetimes: ['2026'], hopeCount: 1 } };
base.payload['\uFF45\uFF4D\uFF41\uFF49\uFF4C'] = 'hoge@example.com'; // fullwidth "email"
base.payload['EMAIL'] = 'x@y.z';
try { validateEvent(base); log('fullwidth/upper PII key: ACCEPTED (BAD)'); } catch (e) { log('PII check:', e.message); }

try { validateEvent({ ...base, occurredAt: '2026-99-99T99:99:99Z', payload: { ...base.payload } }); log('occurredAt 99:99:99: ACCEPTED (BAD)'); } catch (e) { log('occurredAt 99:', e.message); }

log("Number('  500 '):", Number('  500 '));

// hopeCount vs dedupe
const cands = ['2026-01-01T10:00:00+09:00', '2026-01-01T10:00:00+09:00'];
log('dup+hopeCount=2 passes iso&count check:', cands.every(iso), cands.length >= 2);

// cookie decode attack
try { decodeURIComponent('%'); } catch (e) { log('cookie % throws:', e.message); }

// <<< /BLOCK footer