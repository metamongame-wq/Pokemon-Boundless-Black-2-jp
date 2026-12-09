"use strict";
// 日本語化パッチの中身（CRC32 と VCDIFF の当て方）。worker.js と動作確認用のテストから使う。
// メモリを節約するため、ROMは「読む係」(src) から少しずつ読み、できたROMは「書く係」(sink) に少しずつ渡す。

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32Update(crc, u8) { let c = crc ^ 0xFFFFFFFF; for (let i = 0, n = u8.length; i < n; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
const hex8 = v => v.toString(16).toUpperCase().padStart(8, "0");
function adler32(u8) { let a = 1, b = 0; const MOD = 65521; for (let i = 0, n = u8.length; i < n;) { const end = Math.min(i + 3800, n); for (; i < end; i++) { a += u8[i]; b += a; } a %= MOD; b %= MOD; } return ((b << 16) | a) >>> 0; }

// ROMを 16KB ずつ読んで、最近使った 4096 個（64MB）だけ覚えておく「読む係」
// readAt(a, b) は ROM の a〜b バイト目を Uint8Array で返す関数
function cachedSource(size, readAt) {
  const BLK = 1 << 14, MAX = 4096, cache = new Map();
  const block = k => {
    let blk = cache.get(k);
    if (blk) cache.delete(k);
    else {
      blk = readAt(k * BLK, Math.min(size, (k + 1) * BLK));
      if (cache.size >= MAX) cache.delete(cache.keys().next().value);
    }
    cache.set(k, blk);
    return blk;
  };
  return {
    length: size,
    // ROM の a〜b バイト目を out の pos から書き込む
    copyTo(a, b, out, pos) {
      if (b - a > BLK * 16) { out.set(readAt(a, b), pos); return; } // 長いとき（256KB超）はまとめて直接読む
      while (a < b) {
        const k = Math.floor(a / BLK), blk = block(k), s = a - k * BLK, n = Math.min(b - a, blk.length - s);
        out.set(blk.subarray(s, s + n), pos); a += n; pos += n;
      }
    },
  };
}

// ---- VCDIFF (RFC 3284) デコーダ。xdelta3 の拡張（アプリヘッダ・Adler32）にも対応 -------
function buildCodeTable() {
  // 各要素: [type1,size1,mode1,type2,size2,mode2]  type: 0=NOOP 1=ADD 2=RUN 3=COPY
  const t = [];
  t.push([2, 0, 0, 0, 0, 0]);
  for (let s = 0; s <= 17; s++) t.push([1, s, 0, 0, 0, 0]);
  for (let m = 0; m <= 8; m++) { t.push([3, 0, m, 0, 0, 0]); for (let s = 4; s <= 18; s++) t.push([3, s, m, 0, 0, 0]); }
  for (let m = 0; m <= 5; m++) for (let a = 1; a <= 4; a++) for (let c = 4; c <= 6; c++) t.push([1, a, 0, 3, c, m]);
  for (let m = 6; m <= 8; m++) for (let a = 1; a <= 4; a++) t.push([1, a, 0, 3, 4, m]);
  for (let m = 0; m <= 8; m++) t.push([3, 4, m, 1, 1, 0]);
  if (t.length !== 256) throw new Error("code table");
  return t;
}
const CODE_TABLE = buildCodeTable();

class Reader {
  constructor(u8, pos = 0, end = u8.length) { this.u8 = u8; this.pos = pos; this.end = end; }
  byte() { if (this.pos >= this.end) throw new Error("パッチファイルが途中で切れています"); return this.u8[this.pos++]; }
  varint() { let v = 0, b; do { b = this.byte(); v = v * 128 + (b & 0x7F); } while (b & 0x80); return v; }
}

// src: cachedSource（length と copyTo を持つもの）
// sink(t): できた部分（ウィンドウ1つ分、最大8MB）を順番に受け取る関数
// 戻り値: できたROMの長さ
function applyVcdiff(src, patch, sink, onProgress, opts = {}) {
  const r = new Reader(patch);
  if (r.byte() !== 0xD6 || r.byte() !== 0xC3 || r.byte() !== 0xC4) throw new Error("VCDIFF（xdelta）形式のパッチではありません");
  r.byte(); // version
  const hdr = r.byte();
  if (hdr & 1) throw new Error("二次圧縮つきのパッチには対応していません");
  if (hdr & 2) throw new Error("独自コード表つきのパッチには対応していません");
  if (hdr & 4) { const n = r.varint(); r.pos += n; } // xdelta3 アプリヘッダ（ファイル名）
  let outLen = 0, win = 0;
  while (r.pos < patch.length) {
    const wi = r.byte();
    let segLen = 0, segPos = 0;
    if (wi & 1) { segLen = r.varint(); segPos = r.varint(); }
    if (wi & 2) throw new Error("このパッチ形式（VCD_TARGET）には対応していません");
    r.varint(); // delta encoding length
    const tlen = r.varint();
    const di = r.byte(); if (di) throw new Error("圧縮されたセクションには対応していません");
    const dlen = r.varint(), ilen = r.varint(), alen = r.varint();
    let cksum = null;
    if (wi & 4) { cksum = ((r.byte() << 24) | (r.byte() << 16) | (r.byte() << 8) | r.byte()) >>> 0; }
    const data = new Reader(patch, r.pos, r.pos + dlen); r.pos += dlen;
    const inst = new Reader(patch, r.pos, r.pos + ilen); r.pos += ilen;
    const addr = new Reader(patch, r.pos, r.pos + alen); r.pos += alen;
    if (segPos + segLen > src.length) throw new Error("ROMのサイズが足りません");
    const t = new Uint8Array(tlen); let tp = 0;
    const near = [0, 0, 0, 0]; let nextNear = 0; const same = new Array(768).fill(0);
    const doInst = (type, size, mode) => {
      if (type === 0) return;
      if (size === 0) size = inst.varint();
      if (tp + size > tlen) throw new Error("パッチのデータが不正です");
      if (type === 1) { // ADD
        t.set(patch.subarray(data.pos, data.pos + size), tp); data.pos += size; tp += size;
      } else if (type === 2) { // RUN
        t.fill(data.byte(), tp, tp + size); tp += size;
      } else { // COPY
        const here = segLen + tp; let a;
        if (mode === 0) a = addr.varint();
        else if (mode === 1) a = here - addr.varint();
        else if (mode < 6) a = near[mode - 2] + addr.varint();
        else a = same[(mode - 6) * 256 + addr.byte()];
        near[nextNear] = a; nextNear = (nextNear + 1) & 3; same[a % 768] = a;
        if (a + size <= segLen) { src.copyTo(segPos + a, segPos + a + size, t, tp); tp += size; }
        else {
          // ROM側の部分と、このウィンドウで作った部分にまたがるコピー
          if (a < segLen) { src.copyTo(segPos + a, segPos + segLen, t, tp); const n = segLen - a; tp += n; a += n; size -= n; }
          for (let i = 0; i < size; i++) t[tp++] = t[a + i - segLen];
        }
      }
    };
    while (inst.pos < inst.end) {
      const e = CODE_TABLE[inst.byte()];
      doInst(e[0], e[1], e[2]); doInst(e[3], e[4], e[5]);
    }
    if (tp !== tlen) throw new Error("パッチのデータが不正です（長さ不一致）");
    if (!opts.skipChecksum && cksum !== null && adler32(t) !== cksum) throw new Error("ROMがパッチと合っていません（チェックサム不一致）");
    sink(t); outLen += tlen; win++;
    if (onProgress) onProgress(r.pos / patch.length);
  }
  return outLen;
}

if (typeof module !== "undefined") module.exports = { crc32Update, hex8, adler32, cachedSource, applyVcdiff };
