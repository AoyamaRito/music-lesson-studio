import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const api = require('../src/api.js');
const { EVENT_TYPES } = require('../src/events/schema.js');
const ev=(t,p,a='2026-03-01T00:00:00Z')=>({eventId:'e'+Math.random(),type:t,occurredAt:a,payload:p});
function mk(){ const store={_e:[],allEvents(){return this._e;},append(e){this._e.push(e);}};
 store._e.push(ev(EVENT_TYPES.GRANT,{grantId:'g1',studentId:'s1',minutes:60}));
 store._e.push(ev(EVENT_TYPES.RESERVATION_CONFIRMED,{reservationId:'r1',studentId:'s1',minutes:60,datetime:'2026-03-10T18:00:00+09:00',grantId:'g1'}));
 return store; }
// 締切 JST 3/8 17:00 = UTC 3/8 08:00
for (const [label, at] of [
  ['UTC 3/8 08:00:00Z（=JST17:00ちょうど）','2026-03-08T08:00:00Z'],
  ['UTC 3/8 08:00:01Z（=JST17:00:01, 締切超→有料のはず）','2026-03-08T08:00:01Z'],
  ['UTC 3/7 23:00:00Z（=JST3/8 08:00, 締切前→無料のはず）','2026-03-07T23:00:00Z'],
]) {
  const r = api.cancelReservation(mk(),{studentId:'s1',reservationId:'r1'},{at});
  console.log(label, '→', r.events[0].type);
}
