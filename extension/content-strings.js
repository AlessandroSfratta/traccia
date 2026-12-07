// Classic content script: YouTube overlays follow the extension's interface language.
(() => {
  if (globalThis.tracciaContentLocale) return;
  const messages = {
    it: [
      'Attiva la voce',
      'Doppiaggio Traccia. Riga superiore verde chiaro: testo tradotto. Riga inferiore verde scuro: voce generata. Gli spazi vuoti indicano tratti non elaborati.',
    ],
    en: [
      'Enable voice',
      'Traccia dubbing. Light green on top shows translated text. Dark green below shows generated audio. Gaps are unprocessed sections.',
    ],
    es: [
      'Activar la voz',
      'Doblaje de Traccia. La línea superior en verde claro indica texto traducido. La inferior, en verde oscuro, indica audio generado. Los huecos son tramos sin procesar.',
    ],
    fr: [
      'Activer la voix',
      'Doublage Traccia. En haut, le vert clair indique le texte traduit. En bas, le vert foncé indique la voix générée. Les espaces vides correspondent aux passages non traités.',
    ],
    de: [
      'Stimme aktivieren',
      'Traccia-Synchronisation. Oben zeigt Hellgrün den übersetzten Text. Unten zeigt Dunkelgrün die erzeugte Sprachausgabe. Lücken sind noch unbearbeitete Abschnitte.',
    ],
    ja: [
      '音声を有効にする',
      'Tracciaの吹き替え。上段の薄緑は翻訳済みの箇所、下段の濃い緑は音声が生成された箇所です。空白部分は未処理です。',
    ],
    zh: [
      '启用配音',
      'Traccia 配音进度。上方浅绿色表示文本已翻译，下方深绿色表示配音已生成，空白表示尚未处理。',
    ],
    pt: [
      'Ativar a voz',
      'Dobragem do Traccia. A linha superior em verde-claro indica o texto traduzido. A inferior, em verde-escuro, indica a voz gerada. Os espaços em branco são intervalos ainda não processados.',
    ],
  };
  let locale = 'it';
  let version = 0;
  // One overlay of each kind per tab. Weak references let removed DOM nodes be collected.
  const nodes = new Map();
  function render(node, kind) {
    if (kind === 'activate') node.textContent = messages[locale][0];
    if (kind === 'legend') node.setAttribute('aria-label', messages[locale][1]);
  }
  function change(code) {
    locale = Object.hasOwn(messages, code) ? code : 'it';
    for (const [kind, ref] of nodes) {
      const node = ref.deref();
      if (node) render(node, kind);
    }
  }
  const storage = globalThis.chrome?.storage;
  storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.uiLanguage) {
      version++;
      change(changes.uiLanguage.newValue);
    }
  });
  storage?.local
    ?.get('uiLanguage')
    .then((value) => {
      if (!version) change(value.uiLanguage);
    })
    .catch(() => {});
  globalThis.tracciaContentLocale = {
    bind(node, kind) {
      nodes.set(kind, new WeakRef(node));
      render(node, kind);
    },
  };
})();
