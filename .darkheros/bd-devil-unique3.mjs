import { projectBooking, freeCancelDeadline } from '/home/aoyama/music-lesson-studio/src/projections/booking.js';
// A8: 締切後の変更申請を Z 表記で出すと「締切前」と判定されるか
const lesson='2025-06-10T10:00:00+09:00';
const dl=freeCancelDeadline(lesson); // 2025-06-08T17:00:00+09:00
const lateJST='2025-06-08T18:00:00+09:00';   // 締切後1時間
const lateZ='2025-06-08T09:00:00Z';          // 同一瞬間のZ表記
console.log('A8 JST締切後:', lateJST <= dl);
console.log('A8 Z表記(同一瞬間)は締切後?', lateZ <= dl);
