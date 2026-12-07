// Gemini TTS on OpenRouter returns mono PCM16 at 24 kHz inside a RIFF/WAVE container.
// Count the samples in the data chunk. Metadata chunks and their padding do not contribute to playback time.
export function wavDuration(bytes) {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length < 44 ||
    bytes.toString('latin1', 0, 4) !== 'RIFF' ||
    bytes.toString('latin1', 8, 12) !== 'WAVE' ||
    bytes.readUInt32LE(4) !== bytes.length - 8
  )
    return null;
  let validFormat = false;
  let audioSize = 0;
  for (let offset = 12; offset < bytes.length; ) {
    if (offset + 8 > bytes.length) return null;
    const type = bytes.toString('latin1', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const data = offset + 8;
    offset = data + size + (size % 2);
    if (offset > bytes.length) return null;
    if (type === 'fmt ') {
      if (
        validFormat ||
        size < 16 ||
        bytes.readUInt16LE(data) !== 1 ||
        bytes.readUInt16LE(data + 2) !== 1 ||
        bytes.readUInt32LE(data + 4) !== 24_000 ||
        bytes.readUInt32LE(data + 8) !== 48_000 ||
        bytes.readUInt16LE(data + 12) !== 2 ||
        bytes.readUInt16LE(data + 14) !== 16
      )
        return null;
      validFormat = true;
    } else if (type === 'data') {
      if (!validFormat || audioSize || !size || size % 2) return null;
      audioSize = size;
    }
  }
  return audioSize ? audioSize / 48_000 : null;
}
