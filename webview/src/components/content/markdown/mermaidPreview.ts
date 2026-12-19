import { computed, onMounted, ref, watch } from 'vue';

const MAX_TEXT_SIZE = 32_000;
const SVG_NS = 'http://www.w3.org/2000/svg';
const STATIC_ELEMENTS = new Set([
  'svg', 'g', 'defs', 'style', 'title', 'desc', 'path', 'rect', 'circle', 'ellipse', 'line',
  'polyline', 'polygon', 'text', 'tspan', 'textPath', 'marker', 'clipPath', 'mask', 'pattern',
  'linearGradient', 'radialGradient', 'stop', 'symbol', 'use'
]);

// Mermaid measures nodes in the live document before returning SVG. In particular, image
// shapes and sequence actor properties can fetch an image even in strict mode.
export function canPreviewMermaid(code: string): boolean {
  return code.length <= MAX_TEXT_SIZE && !!code.trim()
    && !/^\s*---|%%\s*\{/.test(code)
    && !/@\s*\{(?!\s*(?:shape|type)\s*:\s*[\w-]+\s*\})/i.test(code)
    && !/(?:^|[;\n])\s*(?:click|links?|properties|callback)\s/i.test(code)
    && !/<\s*(?:img|image|svg|script|style|iframe|object|foreignObject)\b|!\[|(?:https?|file|javascript|vscode):|@import|(?:url|image-set|src)\s*\(/i.test(code);
}

// Keep local paint servers and arrow markers, never external CSS resource references.
function unsafeStyle(value: string): boolean {
  const css = value.replace(/\/\*[\s\S]*?\*\//g, '').replace(/url\(\s*['"]?#[\w.:-]+['"]?\s*\)/gi, '');
  return /\\|@import|(?:url|image|image-set|src|expression)\s*\(/i.test(css);
}

// No v-html, SVG event bindings or interactive document. Only static SVG shapes make it
// into the image data URL; even its scoped stylesheet lives outside the Webview DOM.
function staticImage(svg: string): string {
  const doc = new DOMParser().parseFromString(svg.replace(/&nbsp;/g, '&#160;'), 'image/svg+xml');
  const root = doc.documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== SVG_NS) throw new Error('Invalid SVG');
  for (const element of doc.querySelectorAll('*')) {
    if (element.namespaceURI !== SVG_NS || !STATIC_ELEMENTS.has(element.localName)
      || (element.localName === 'style' && unsafeStyle(element.textContent ?? ''))) {
      element.remove();
      continue;
    }
    for (const attr of Array.from(element.attributes)) {
      if (/^(?:on|src$|base$|target$)/i.test(attr.localName)
        || (attr.localName === 'href' && !/^#[\w.:-]+$/.test(attr.value))
        || unsafeStyle(attr.value)) element.removeAttributeNode(attr);
    }
  }
  const box = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (box?.length === 4 && box[2] > 0 && box[3] > 0) {
    root.setAttribute('width', String(box[2]));
    root.setAttribute('height', String(box[3]));
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(root))}`;
}

let nextId = 0;
let queue = Promise.resolve();

// initialize() changes Mermaid's global configuration. Serialize it together with render
// so a theme switch cannot recolor an in-flight diagram or leave a failed queue stuck.
export function renderMermaidPreview(code: string, dark: boolean, signal: AbortSignal): Promise<string> {
  const result = queue.then(async () => {
    signal.throwIfAborted();
    if (!canPreviewMermaid(code)) throw new Error('Unsupported Mermaid input');
    const { default: mermaid } = await import('mermaid');
    signal.throwIfAborted();
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, logLevel: 'fatal',
      maxTextSize: MAX_TEXT_SIZE, maxEdges: 400, htmlLabels: false, theme: dark ? 'dark' : 'neutral',
      journey: { textPlacement: 'tspan' },
      dompurifyConfig: { ALLOWED_TAGS: ['br'], ALLOWED_ATTR: [] }
    });
    const container = document.createElement('div');
    container.style.cssText = 'position:fixed;inset:0;visibility:hidden;pointer-events:none;overflow:hidden';
    container.inert = true;
    document.body.append(container);
    try {
      const { svg } = await mermaid.render(`lc-mermaid-${++nextId}`, code, container);
      signal.throwIfAborted();
      return staticImage(svg);
    } finally {
      container.remove();
    }
  });
  queue = result.then(() => {}, () => {});
  return result;
}

function darkTheme(): boolean {
  const { classList, dataset } = document.body;
  if (classList.contains('vscode-light') || classList.contains('vscode-high-contrast-light')) return false;
  if (classList.contains('vscode-dark') || classList.contains('vscode-high-contrast')) return true;
  return dataset.vscodeThemeKind ? !dataset.vscodeThemeKind.endsWith('light') : window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function useMermaidPreview(source: () => string | undefined) {
  const image = ref('');
  const failed = ref(false);
  const showSource = ref(false);
  const visible = computed(() => !!image.value && !showSource.value);
  function fail(): void {
    image.value = '';
    failed.value = true;
  }

  onMounted(() => watch(source, (code, _, onCleanup) => {
    image.value = '';
    failed.value = false;
    showSource.value = false;
    if (!code) return;
    let dark: boolean | undefined;
    let pending: AbortController | undefined;
    function update(): void {
      const next = darkTheme();
      if (next === dark) return;
      dark = next;
      pending?.abort();
      pending = new AbortController();
      const { signal } = pending;
      void renderMermaidPreview(code!, next, signal).then(url => {
        if (signal.aborted) return;
        image.value = url;
        failed.value = false;
      }, () => { if (!signal.aborted) fail(); });
    }
    const observer = new MutationObserver(update);
    observer.observe(document.body, { attributeFilter: ['class', 'data-vscode-theme-kind'] });
    onCleanup(() => { observer.disconnect(); pending?.abort(); });
    update();
  }, { immediate: true }));

  return { image, failed, showSource, visible, fail };
}
