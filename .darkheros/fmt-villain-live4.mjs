import { EventStore } from '../src/events/store.js';
import { validateEvent } from '../src/events/schema.js';
const show = (t, f) => { try { const r = f(); console.log(`[REJECTED?] ${t}: ACCEPTED`, JSON.stringify(r)); } catch (e) { console.log(`[ok/REJECT] ${t}: ${e.message}`); } };
const ev = (p) => ({ eventId: 'E1', type: 'GRANT', occurredAt: '2026-01-01T00:00:00+09:00', actor: 'teacher', reason: 'r', payload: p });
// A1: 非実在日時がISO正規表現を通る
show('A1 occurredAt=2026-13-45T99:99:99Z', () => { const e = ev({studentId:'s1',minutes:60,amount:1}); e.occurredAt='2026-13-45T99:99:99Z'; validateEvent(e); });
// A2: 不正オフセット
show('A2 offset +99:99', () => { const e = ev({studentId:'s1',minutes:60,amount:1}); e.occurredAt='2026-01-01T00:00:00+99:99'; validateEvent(e); });
// A3: PIIキー空白いじり
show('A3 payload key "full_name" (space)', () => validateEvent(ev({studentId:'s1',minutes:60,amount:1,' full_name':'山田'})));
show('A3b payload key "ＦullName" 全角F', () => validateEvent(ev({studentId:'s1',minutes:60,amount:1,'ｆullname':'山田'})));
show('A3c payload key "氏名"', () => validateEvent(ev({studentId:'s1',minutes:60,amount:1,'氏名':'山田'})));
// A4: reason 制御文字/空白のみ
show('A4 reason=" " 空白1文字', () => { const e=ev({studentId:'s1',minutes:60,amount:1}); e.reason=' '; validateEvent(e); });
show('A4b reason="\\u0000"', () => { const e=ev({studentId:'s1',minutes:60,amount:1}); e.reason='\u0000'; validateEvent(e); });
// A5: 空白のみ studentId は api.reqStr を通るか
const space = ' ';
show('A5 studentId=" " reqStr相当', () => { if (typeof space!=='string'||!space) throw new Error('reject'); return 'ACCEPT'; });
// 冪等キーの見た目同じ別バイト
const s = new EventStore('/tmp/fmtvillain-a.jsonl');
try { s.append({eventId:'X1',type:'GRANT',occurredAt:'2026-01-01T00:00:00+09:00',actor:'t',reason:'r',idempotencyKey:'tx1',payload:{studentId:'s',minutes:60,amount:1}}); console.log('X1 ok'); } catch(e){console.log('X1',e.message);}
try { s.append({eventId:'X2',type:'GRANT',occurredAt:'2026-01-01T00:00:00+09:00',actor:'t',reason:'r',idempotencyKey:' tx1',payload:{studentId:'s',minutes:60,amount:1}}); console.log('[ATTACK] " tx1" は別キーとして二重付与成功'); } catch(e){console.log('X2',e.message);}
// NFKC: 絵文字/ZWSP 入りの eventId
try { s.append({eventId:'E\u200b1',type:'GRANT',occurredAt:'2026-01-01T00:00:00+09:00',actor:'t',reason:'r',payload:{studentId:'s',minutes:60,amount:1}}); console.log('[ATTACK] ZWSP eventId 受理'); } catch(e){console.log('ZWSP',e.message);}
