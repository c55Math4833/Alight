// Binary screencast frame: [uint32 BE header length][header JSON][JPEG bytes]
export function parseFrame(buffer) {
  const view = new DataView(buffer);
  const headerLen = view.getUint32(0);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLen)));
  return { header, jpeg: new Uint8Array(buffer, 4 + headerLen) };
}
