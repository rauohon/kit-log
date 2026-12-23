// Read the data part of a share file: a .kitlog.json, or a .kitlog.zip whose first entry is share.json
// (server/sharezip.js). Only that part is read, not the manual behind it.
export async function readShareFile(file) {
  const bad = () => new Error('Kitlog 공유 파일이 아닙니다');
  const head = new DataView(await file.slice(0, 30).arrayBuffer());
  const zip = head.byteLength === 30 && head.getUint32(0, true) === 0x04034b50;
  let part = file;
  if (zip) {
    const start = 30 + head.getUint16(26, true) + head.getUint16(28, true);
    const name = await file.slice(30, 30 + head.getUint16(26, true)).text();
    if (name !== 'share.json' || head.getUint16(8, true) !== 0) throw bad();
    part = file.slice(start, start + head.getUint32(18, true));
  }
  if (part.size > 20 * 1024 * 1024) throw bad();
  let share;
  try { share = JSON.parse(await part.text()); } catch { throw bad(); }
  if (share?.format !== 'kitlog-share' || !Array.isArray(share.documents)) throw bad();
  return { share, zip };
}
