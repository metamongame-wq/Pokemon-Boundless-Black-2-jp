"use strict";
// 重い処理（ROMの確認と日本語化）を、画面とは別の「作業係」で行う。
// iPhone などメモリの少ない端末でも動くように、ROMは丸ごと読まずに少しずつ読み、
// できたROMはメモリに置かずに、このサイト用の保存場所（OPFS）へ少しずつ書く。
// 保存場所が使えないとき（プライベートブラウズ、古いブラウザ）は、メモリに置く。
// 本編のページの worker.js との違い：1回に当てるパッチは1つ。日本語化 → 3D背景 の2段のときは、
// 画面の側が作業係を作り直して、1段めでできたROM（保存場所のファイル）を元にして2段めを頼む（メモリを2段ぶん抱えないため）。
importScripts("patcher.js");

const FULL = 536870912;          // 512MB：元のROMの大きさ
const fr = new FileReaderSync();
let rom = null;                  // 元にするROM（File か Blob）

// ROM の a〜b バイト目。トリム済みROMの足りない部分は 0xFF で埋める
function readRom(a, b) {
  const u = new Uint8Array(b - a);
  if (a < rom.size) u.set(new Uint8Array(fr.readAsArrayBuffer(rom.slice(a, Math.min(b, rom.size)))));
  if (b > rom.size) u.fill(0xFF, Math.max(0, rom.size - a));
  return u;
}

// 保存場所の中を消す。keep と同じ名前のファイルだけは残す（2段めの元にするROM）
async function clearOpfs(root, keep) {
  try { const names = []; for await (const k of root.keys()) if (k !== keep) names.push(k); for (const k of names) await root.removeEntry(k); } catch (e) {}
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

// src に patch を当てる。outCrc は、できあがるはずのROMの CRC32。step は何段めか（保存場所でのファイル名に使う）
async function patchRom(src, patch, outCrc, outSize, step, last) {
  rom = src;
  const keep = src instanceof File ? src.name : null;   // 1段めでできたROMを元にするときは、それを消さない
  const name = `rom-out${step}.nds`;
  const full = "端末の空き容量が足りません。" + (last && step > 0 ? "\n「3D戦闘背景を細かくする」のチェックを外すと、必要な空きが半分になります（3D背景はあとからでも足せます）。" : "");
  let root = null, handle = null, fileHandle = null;
  try {
    root = await navigator.storage.getDirectory();
    await clearOpfs(root, keep);             // 前回の残りを消して空きを作る
    fileHandle = await root.getFileHandle(name, { create: true });
    handle = await fileHandle.createSyncAccessHandle();
    await handle.truncate(0);
  } catch (e) { handle = null; fileHandle = null; }
  const chunks = [];
  let crc = 0, pos = 0, len;
  const sink = t => {
    crc = crc32Update(crc, t);
    if (handle) {
      let w;
      try { w = handle.write(t, { at: pos }); } catch (e) { throw new Error(full); }
      if (w !== t.length) throw new Error(full);
    } else chunks.push(t);
    pos += t.length;
  };
  const fail = async e => {
    if (handle) { try { await handle.close(); } catch (e2) {} }
    if (root) await clearOpfs(root);
    throw e;
  };
  const source = cachedSource(Math.max(rom.size, FULL), readRom);
  try {
    len = applyVcdiff(source, patch, sink, f => postMessage({ type: "progress", f }));
    if (handle) await handle.flush();
  } catch (e) {
    // パッチが途中で切れている・こわれているときは、JavaScript の細かい言葉ではなく、分かる言葉で返す
    if (e instanceof TypeError || (e instanceof RangeError && !/memory|allocation/i.test(String(e.message))) || /VCDIFF|対応していません|Adler|checksum|チェックサム/i.test(String(e.message)))
      e = new Error("パッチファイルがこわれているか、途中までしか読み込めていません。ページを読み込み直して、もう一度試してください。");
    await fail(e);
  }
  if (len !== outSize || hex8(crc) !== outCrc)
    await fail(new Error(`できあがったROMの確認に失敗しました（CRC32 ${hex8(crc)}）。ページを読み込み直して、もう一度試してください。`));
  let file;
  if (handle) {
    await handle.close();
    file = await fileHandle.getFile(); // 端末の保存場所にあるファイル（メモリには載らない）
    if (file.size !== len) await fail(new Error("できあがったROMの保存に失敗しました。"));
  } else {
    file = new Blob(chunks, { type: "application/octet-stream" });
  }
  if (root && keep && last) { try { await root.removeEntry(keep); } catch (e) {} } // 1段めのROMはもういらない
  postMessage({ type: "done", file, crc: hex8(crc), opfs: !!handle });
}

onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === "identify") await identify(m.file);
    else if (m.type === "patch") await patchRom(m.src, new Uint8Array(m.patch), m.outCrc, m.outSize, m.step, m.last);
  } catch (err) {
    const mem = (err instanceof RangeError && /memory|allocation|Array buffer/i.test(String(err.message))) || /out of memory/i.test(String(err && err.message));
    postMessage({ type: "error", message: mem ? "この端末ではメモリが足りませんでした。パソコンで試してください。" : String(err && err.message || err) });
  }
};
