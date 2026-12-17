'use strict';
// >>> BLOCK header type=module
// @why: [2026-12-13] 決済（QR）とは別に「予約用のQR」を出したい、という要件のため、
//   依存を増やさずに QR を自前で作る（端末に優しい＝印刷して紙で渡せる・画面を撮って共有できる）。
//   外部のQR生成サービスにURLを送ると、そのURL（＝入場トークン）が第三者のログに残る。自前で作る理由はこれ。
//   実装は ISO/IEC 18004 のバイトモード・誤り訂正 M・version 1〜10・マスク8種の自動選択。
//   正しさは生成行列をリファレンス実装と突き合わせて担保する（test/qr.test.js）。
// @tags: SPEC, QR, BOOKING, SECURITY
// <<< /BLOCK header

// >>> BLOCK tables type=const
// 総コードワード数（version 1..15）
const TOTAL_CODEWORDS = [null, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655];
// 誤り訂正レベル M のブロック構成 [ecPerBlock, blocksGroup1, blocksGroup2]
const EC_BLOCKS_M = [null, [10, 1, 0], [16, 1, 0], [26, 1, 0], [18, 2, 0], [24, 2, 0],
  [16, 4, 0], [18, 4, 0], [22, 2, 2], [22, 3, 2], [26, 4, 1],
  [30, 1, 4], [22, 6, 2], [22, 8, 1], [24, 4, 5], [24, 5, 5]];
// 位置検出パターンの中心（version >= 2）
const ALIGN_CENTERS = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70]];
// <<< /BLOCK tables

// >>> BLOCK gf type=function
// GF(256) の指数・対数表（原始多項式 x^8+x^4+x^3+x^2+1 = 0x11d）
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

/** 誤り訂正の生成多項式（次数 ec の係数列、先頭は 1） */
function rsGenerator(ec) {
  let poly = [1];
  for (let i = 0; i < ec; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** データ1ブロックに対する誤り訂正コードワード */
function rsEncode(data, ec) {
  const gen = rsGenerator(ec);
  const out = new Array(ec).fill(0);
  for (const d of data) {
    const factor = d ^ out[0];
    out.shift();
    out.push(0);
    if (factor !== 0) {
      for (let i = 0; i < ec; i++) out[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return out;
}
// <<< /BLOCK gf

// >>> BLOCK encode type=function
/** 収容できる最小の version（1..10）を返す。収まらなければ null */
function chooseVersion(len) {
  for (let v = 1; v < TOTAL_CODEWORDS.length; v++) {
    const [ec, g1, g2] = EC_BLOCKS_M[v];
    const dataCw = TOTAL_CODEWORDS[v] - ec * (g1 + g2);
    // バイトモードのヘッダは version 1..9 で 4+8 ビット、10 で 4+16 ビット
    const headerBits = 4 + (v >= 10 ? 16 : 8);
    if (len * 8 + headerBits <= dataCw * 8) return v;
  }
  return null;
}

/** データコードワード列（パディング込み） */
function dataCodewords(bytes, version) {
  const [ec, g1, g2] = EC_BLOCKS_M[version];
  const dataCw = TOTAL_CODEWORDS[version] - ec * (g1 + g2);
  const bits = [];
  const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  push(0b0100, 4); // バイトモード
  push(bytes.length, version >= 10 ? 16 : 8);
  for (const b of bytes) push(b, 8);
  // 終端（最大4ビット）
  const cap = dataCw * 8;
  for (let i = 0; i < 4 && bits.length < cap; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out.push(v);
  }
  // パディング（0xEC から始めて 0xEC / 0x11 の交互）。
  // @why: 開始の判定に「現在の長さの偶奇」を使うと、パディング開始位置が奇数のときに 0x11 から始まって
  //   以後の全コードワードがずれる（実測で v1/v2 の行列がリファレンスと全一致しなかった原因）。
  let pad = 0;
  while (out.length < dataCw) { out.push(pad % 2 === 0 ? 0xEC : 0x11); pad += 1; }
  return out;
}

/** ブロック分割 → EC 付与 → インターリーブ（仕様 8.6） */
function withErrorCorrection(data, version) {
  const [ec, g1, g2] = EC_BLOCKS_M[version];
  const blocks = [];
  let pos = 0;
  const total = g1 + g2;
  // グループ1とグループ2のデータ長は後ろが1バイト長い
  const shortLen = Math.floor(data.length / total);
  for (let i = 0; i < total; i++) {
    const len = i < g1 ? shortLen : shortLen + 1;
    const d = data.slice(pos, pos + len);
    pos += len;
    blocks.push({ data: d, ec: rsEncode(d, ec) });
  }
  const out = [];
  const maxData = Math.max(...blocks.map((b) => b.data.length));
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) if (i < b.data.length) out.push(b.data[i]);
  }
  for (let i = 0; i < ec; i++) {
    for (const b of blocks) out.push(b.ec[i]);
  }
  return out;
}
// <<< /BLOCK encode

// >>> BLOCK matrix type=function
/** 機能パターン（位置検出・タイミング・位置合わせ・予約領域）を配置した下地 */
function baseMatrix(size) {
  const m = Array.from({ length: size }, () => new Array(size).fill(null)); // null=空き, 'F'=機能
  const setF = (x, y, v) => { if (x >= 0 && y >= 0 && x < size && y < size) { m[y][x] = v ? 1 : 0; func[y][x] = true; } };
  const func = Array.from({ length: size }, () => new Array(size).fill(false));

  // 位置検出パターン（3隅）＋分離パターン
  for (const [ox, oy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const x = ox + dx, y = oy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const inRing = (dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6)
          && (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
        setF(x, y, inRing ? 1 : 0);
      }
    }
  }
  // タイミングパターン
  for (let i = 8; i < size - 8; i++) {
    setF(i, 6, i % 2 === 0 ? 1 : 0);
    setF(6, i, i % 2 === 0 ? 1 : 0);
  }
  // 位置合わせパターン
  const centers = ALIGN_CENTERS[(size - 17) / 4] || [];
  for (const cy of centers) {
    for (const cx of centers) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const ring = Math.max(Math.abs(dx), Math.abs(dy));
          setF(cx + dx, cy + dy, ring === 1 ? 0 : 1);
        }
      }
    }
  }
  // 予約領域（フォーマット情報・バージョン情報・暗モジュール）
  const reserve = (x, y) => { if (m[y][x] === null) { m[y][x] = 0; func[y][x] = true; } };
  for (let i = 0; i <= 8; i++) { reserve(i, 8); reserve(8, i); }
  for (let i = 0; i < 8; i++) { reserve(size - 1 - i, 8); reserve(8, size - 1 - i); }
  reserve(8, size - 8); // 暗モジュール
  if (size >= 45) {
    for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) { reserve(i, size - 11 + j); reserve(size - 11 + j, i); }
  }
  return { m, func };
}

/** データ配置（右下から2列ずつ、上→下→上…のジグザグ） */
function placeData(m, func, cw) {
  const size = m.length;
  const bits = [];
  for (const b of cw) for (let i = 7; i >= 0; i--) bits.push((b >> i) & 1);
  let idx = 0, up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5; // タイミング列を飛ばす
    for (let i = 0; i < size; i++) {
      const y = up ? size - 1 - i : i;
      for (const dx of [0, 1]) {
        const x = right - dx;
        if (func[y][x]) continue;
        m[y][x] = idx < bits.length ? bits[idx++] : 0;
      }
    }
    up = !up;
  }
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** 適用マスク（機能モジュール以外を反転） */
function applyMask(m, func, mask) {
  const size = m.length;
  const out = m.map((row) => row.slice());
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (func[y][x]) continue;
      if (MASKS[mask](x, y)) out[y][x] ^= 1;
    }
  }
  return out;
}

/** フォーマット情報（誤り訂正レベル M = 00）＋マスク番号を BCH で符号化して配置 */
function placeFormat(m, mask) {
  const size = m.length;
  const data = (0b00 << 3) | mask; // M=00
  let rem = data << 10;
  // 生成多項式は 0x537（BCH(15,5)）。マスク 0x5412 と取り違えると全滅する
  for (let i = 14; i >= 10; i--) if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  const bits = ((data << 10) | (rem & 0x3ff)) ^ 0b101010000010010;
  const bit = (i) => (bits >> i) & 1;
  // 左上（縦横）と右上・左下のコピー（仕様 8.9）。x,y の取り違えは実測で全マス不一致になるため厳密に。
  for (let i = 0; i <= 5; i++) m[i][8] = bit(i);
  m[7][8] = bit(6); m[8][8] = bit(7); m[8][7] = bit(8);
  for (let i = 9; i <= 14; i++) m[8][14 - i] = bit(i);
  for (let i = 0; i <= 7; i++) m[8][size - 1 - i] = bit(i);
  for (let i = 8; i <= 14; i++) m[size - 15 + i][8] = bit(i);
  m[size - 8][8] = 1; // 暗モジュール（x=8, y=size-8）
}

/** バージョン情報（version >= 7） */
function placeVersion(m, version) {
  if (version < 7) return;
  const size = m.length;
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) if ((rem >> i) & 1) rem ^= 0b1111100100101 << (i - 12);
  const bits = (version << 12) | (rem & 0xfff);
  for (let i = 0; i < 18; i++) {
    const b = (bits >> i) & 1;
    const a = size - 11 + (i % 3), c = Math.floor(i / 3);
    m[c][a] = b;
    m[a][c] = b;
  }
}

/** マスク評価（仕様 8.8.2 の4規則。小さいほど良い） */
function penalty(m) {
  const size = m.length;
  let score = 0;
  const runs = (get) => {
    for (let a = 0; a < size; a++) {
      let run = 1;
      for (let b = 1; b < size; b++) {
        if (get(a, b) === get(a, b - 1)) { run++; } else { if (run >= 5) score += run - 2; run = 1; }
      }
      if (run >= 5) score += run - 2;
    }
  };
  runs((a, b) => m[a][b]);
  runs((a, b) => m[b][a]);
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const v = m[y][x];
      if (v === m[y][x + 1] && v === m[y + 1][x] && v === m[y + 1][x + 1]) score += 3;
    }
  }
  const pattern = [1, 0, 1, 1, 1, 0, 1];
  const matches = (arr) => {
    for (let i = 0; i + 6 < arr.length; i++) {
      let ok = true;
      for (let j = 0; j < 7; j++) if (arr[i + j] !== pattern[j]) { ok = false; break; }
      if (!ok) continue;
      const before = arr.slice(Math.max(0, i - 4), i);
      const after = arr.slice(i + 7, i + 11);
      if (before.every((v) => v === 0) || after.every((v) => v === 0)) score += 40;
    }
  };
  for (let y = 0; y < size; y++) matches(m[y]);
  for (let x = 0; x < size; x++) matches(m.map((row) => row[x]));
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  const ratio = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(ratio - 50) / 5) * 10;
  return score;
}

/**
 * 文字列 → QR モジュール行列（0/1 の二次元配列）。
 * @returns {{matrix:number[][], version:number, mask:number, size:number}}
 */
function encode(text, { mask: forceMask } = {}) {
  const bytes = Buffer.from(String(text), 'utf8');
  const version = chooseVersion(bytes.length);
  if (!version) throw new Error('QR の容量を超えている（version 15 / EC M まで）');
  const data = dataCodewords(bytes, version);
  const cw = withErrorCorrection(data, version);
  const size = 17 + version * 4;
  const { m, func } = baseMatrix(size);
  placeData(m, func, cw);
  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    if (forceMask !== undefined && mask !== forceMask) continue;
    const cand = applyMask(m, func, mask);
    placeFormat(cand, mask);
    placeVersion(cand, version);
    const p = penalty(cand);
    if (!best || p < best.p) best = { p, matrix: cand, mask };
  }
  return { matrix: best.matrix, version, mask: best.mask, size };
}

/**
 * 塗る矩形（run 単位）。SVG の rect を1マスずつ並べると 70KB を超え、先生画面の初回表示が重い。
 * @why: 横に連続する暗モジュールを1本にまとめる（行列と等価であることはテストで照合する）。
 */
function darkRuns(matrix) {
  const size = matrix.length;
  const runs = [];
  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (!matrix[y][x]) { x += 1; continue; }
      const start = x;
      while (x < size && matrix[y][x]) x += 1;
      runs.push({ x: start, y, w: x - start, h: 1 });
    }
  }
  return runs;
}

/** SVG（拡大しても粗くならない。印刷・画面のどちらでも使える） */
function toSvg(text, { scale = 8, margin = 4, dark = '#000', light = '#fff' } = {}) {
  const { matrix, size, version, mask } = encode(text);
  const dim = (size + margin * 2) * scale;
  const runs = darkRuns(matrix);
  const d = runs.map((r) => `M${(r.x + margin) * scale} ${(r.y + margin) * scale}h${r.w * scale}v${scale}h${-r.w * scale}z`).join('');
  // @why: 余白（margin）は規格上 4 モジュール以上必要。0 にすると読み取り機が境界を認識できない。
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" role="img" aria-label="QR（version ${version}）">`
    + `<rect width="${dim}" height="${dim}" fill="${light}"/><path d="${d}" fill="${dark}"/></svg>`;
}
// <<< /BLOCK matrix

module.exports = { encode, toSvg, darkRuns };
// テスト用の内部足場（外部から使う前提ではない）
module.exports._internal = { chooseVersion, dataCodewords, withErrorCorrection, baseMatrix, placeData, applyMask, EC_BLOCKS_M, TOTAL_CODEWORDS, rsEncode };
