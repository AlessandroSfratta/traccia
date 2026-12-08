export const defaultExportModels = {
  enhancement: 'google/gemma-4-26b-a4b-it',
  translation: 'qwen/qwen4-35b-a3b',
  validation: 'google/gemma-4-26b-a4b-it',
  tts: 'fish-audio/drama-3',
};

export function exportConfig(value = {}) {
  const models = {};
  for (const [stage, fallback] of Object.entries(defaultExportModels)) {
    const model = value.models?.[stage] ?? fallback;
    if (typeof model !== 'string' || model.length > 160 || !/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:-]+$/.test(model)) {
      throw new Error('Inserisci un ID modello nel formato autore/modello.');
    }
    models[stage] = model;
  }
  return { ttsBackend: 'openrouter', models };
}
