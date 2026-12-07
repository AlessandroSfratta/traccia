// Gemini 3.8 Flash Lite uses the same multilingual studio voices across these output languages.
const names = [
  ['Charon', 'maschile'],
  ['Puck', 'maschile'],
  ['Kore', 'femminile'],
  ['Zephyr', 'femminile'],
  ['Fenrir', 'maschile'],
  ['Leda', 'femminile'],
  ['Orus', 'maschile'],
  ['Aoede', 'femminile'],
  ['Callirrhoe', 'femminile'],
  ['Autonoe', 'femminile'],
  ['Enceladus', 'maschile'],
  ['Iapetus', 'maschile'],
  ['Umbriel', 'maschile'],
  ['Algieba', 'maschile'],
  ['Despina', 'femminile'],
  ['Erinome', 'femminile'],
  ['Algenib', 'maschile'],
  ['Rasalgethi', 'maschile'],
  ['Laomedeia', 'femminile'],
  ['Achernar', 'femminile'],
  ['Alnilam', 'maschile'],
  ['Schedar', 'maschile'],
  ['Gacrux', 'femminile'],
  ['Pulcherrima', 'femminile'],
  ['Achird', 'maschile'],
  ['Zubenelgenubi', 'maschile'],
  ['Vindemiatrix', 'femminile'],
  ['Sadachbia', 'maschile'],
  ['Sadaltager', 'maschile'],
  ['Sulafat', 'femminile'],
];
const voices = names.map(([id, gender]) => ({ id, label: id + ' · ' + gender }));
export const targets = [
  ['it', 'Italiano'],
  ['en', 'Inglese'],
  ['es', 'Spagnolo'],
  ['fr', 'Francese'],
  ['de', 'Tedesco'],
  ['pt', 'Portoghese brasiliano'],
  ['hi', 'Hindi'],
  ['ja', 'Giapponese'],
  ['zh', 'Cinese mandarino'],
].map(([code, label]) => ({ code, label, voices }));
export function getTarget(code = 'it') {
  const target = targets.find((item) => item.code === code);
  if (!target) throw new Error('Lingua di ascolto non supportata.');
  return target;
}
export function resolveVoice(targetLanguage = 'it', voice) {
  const target = getTarget(targetLanguage);
  const selected = voice === undefined ? target.voices[0] : target.voices.find((item) => item.id === voice);
  if (!selected) throw new Error('Questa voce non è disponibile per la lingua di ascolto scelta.');
  return { targetLanguage, voice: selected.id };
}
