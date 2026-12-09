"use strict";
// 重い処理（ROMの確認と日本語化）を、画面とは別の「作業係」で行う。
// iPhone などメモリの少ない端末でも動くように、ROMは丸ごと読まずに少しずつ読み、
// できたROMはメモリに置かずに、このサイト用の保存場所（OPFS）へ少しずつ書く。
// 保存場所が使えないとき（プライベートブラウズ、古いブラウザ）は、これまでどおりメモリに置く。
importScripts("patcher.js");

const FULL = 536870912;          // 512MB：元のROMの大きさ
const OUT_TMP = "rom-tmp.nds";   // 書き出し中の一時ファイル名
const fr = new FileReaderSync();
let rom = null;                  // 選ばれたROM（File）

// ROM の a〜b バイト目。トリム済みROMの足りない部分は 0xFF で埋める
function readRom(a, b) {
  const u = new Uint8Array(b - a);
  if (a < rom.size) u.set(new Uint8Array(fr.readAsArrayBuffer(rom.slice(a, Math.min(b, rom.size)))));
  if (b > rom.size) u.fill(0xFF, Math.max(0, rom.size - a));
  return u;
}

async function clearOpfs(root) {
  try { const names = []; for await (const k of root.keys()) names.push(k); for (const k of names) await root.removeEntry(k); } catch (e) {}
}

async function identify(file) {
  rom = file;
  try { await clearOpfs(await navigator.storage.getDirectory()); } catch (e) {} // 前に作ったROMの残りを消す
  const total = Math.max(file.size, FULL), step = 8 << 20;
  let crc = 0;
  for (let p = 0; p < total; p += step) {
    crc = crc32Update(crc, readRom(p, Math.min(p + step, total)));
    postMessage({ type: "progress", f: Math.min(1, (p + step) / total) });
  }
  const head = readRom(0x210, 0x214);
  const twlEnd = (head[0] | (head[1] << 8) | (head[2] << 16) | (head[3] << 24)) >>> 0;
  postMessage({ type: "identified", crc: hex8(crc), size: total, padded: file.size < FULL, twlEnd });
}

async function patchRom(patch, outCrc, outSize) {
  const src = cachedSource(Math.max(rom.size, FULL), readRom);
  // 書き出し先：まず OPFS を試し、だめならメモリ
  let handle = null, fileHandle = null, root = null;
  try {
    root = await navigator.storage.getDirectory();
    await clearOpfs(root); // 前回の残りを消して空きを作る
    fileHandle = await root.getFileHandle(OUT_TMP, { create: true });
    handle = await fileHandle.createSyncAccessHandle();
    handle.truncate(0);
  } catch (e) { handle = null; }
  const chunks = [];
  let crc = 0, pos = 0;
  const sink = t => {
    crc = crc32Update(crc, t);
    if (handle) {
      if (handle.write(t, { at: pos }) !== t.length) throw new Error("端末の空き容量が足りません。");
    } else chunks.push(t);
    pos += t.length;
  };
  let len;
  try {
    len = applyVcdiff(src, patch, sink, f => postMessage({ type: "progress", f }));
    if (handle) { handle.flush(); handle.close(); handle = null; }
  } catch (e) {
    if (handle) { try { handle.close(); } catch (e2) {} }
    if (root) await clearOpfs(root);
    throw e;
  }
  if (len !== outSize || hex8(crc) !== outCrc) {
    if (root) await clearOpfs(root);
    throw new Error(`できあがったROMの確認に失敗しました（CRC32 ${hex8(crc)}）。`);
  }
  let file;
  if (fileHandle && !chunks.length) {
    file = await fileHandle.getFile(); // 端末の保存場所にあるファイル（メモリには載らない）
    if (file.size !== len) throw new Error("できあがったROMの保存に失敗しました。");
  } else {
    file = new Blob(chunks, { type: "application/octet-stream" });
  }
  postMessage({ type: "done", file, crc: hex8(crc), opfs: !chunks.length });
}

onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === "identify") await identify(m.file);
    else if (m.type === "patch") await patchRom(new Uint8Array(m.patch), m.outCrc, m.outSize);
  } catch (err) {
    const mem = err instanceof RangeError || /memory|allocation/i.test(String(err && err.message));
    postMessage({ type: "error", message: mem ? "この端末ではメモリが足りませんでした。パソコンで試してください。" : String(err && err.message || err) });
  }
};
