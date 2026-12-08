export const defaultExportModels = {
  enhancement: 'openai/gpt-5.4-mini',
  translation: 'openai/gpt-5.4-mini',
  validation: 'openai/gpt-5.4-mini',
  tts: 'google/gemini-3.8-flash-lite-tts',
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

// The previous settings form saved every default, including Fish, on any edit.
export function storedExportConfig(value) {
  const config = exportConfig(value);
  if (value?.voiceConfigVersion === undefined && config.models.tts === 'fish-audio/drama-3')
    config.models.tts = defaultExportModels.tts;
  if (!value?.contextualTextDefaults) {
    const previous = {enhancement:'google/gemma-4-26b-a4b-it', translation:'qwen/qwen4-35b-a3b', validation:'google/gemma-4-26b-a4b-it'};
    for (const [stage, oldDefault] of Object.entries(previous))
      if (config.models[stage] === oldDefault) config.models[stage] = defaultExportModels[stage];
  }
  return config;
}
