// Draws Mermaid diagrams for a document pane, inside diagram-frame.html only. That page is sandboxed
// with scripts and nothing else (the iframe in lib/diagram.js and the header in src/app.mjs both
// say so): its origin is opaque, so it has no access to the window around it, its storage or the
// API, and its policy lets it load these two scripts and nothing more.
//
// The window hands over one MessagePort, once. A request on it is { id, source }; the answer is
// { id, svg, width, height } with the picture as text, or { id, error } with a fixed word: 'type'
// (no such diagram here), 'syntax', 'size' or 'failed'. Nothing else leaves the frame.

(() => {
  const SVG_MAX = 2 * 1024 * 1024;
  const { mermaid } = globalThis;

  mermaid?.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    maxTextSize: 20_000,
    maxEdges: 200,
    theme: 'dark',
    fontFamily: 'system-ui, sans-serif',
    // Labels as SVG text: the picture is shown by an <img>, where HTML labels are not dependable.
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    class: { htmlLabels: false },
    // A diagram cannot set any of these for itself (lib/diagram.js refuses such settings before this).
    secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges',
      'theme', 'themeCSS', 'themeVariables', 'fontFamily', 'htmlLabels', 'flowchart', 'class'],
  });

  /** The picture as well-formed XML with a size of its own, parsed without running or loading anything. */
  function sized(text) {
    const svg = new DOMParser().parseFromString(text, 'text/html').querySelector('svg');
    const [, , width, height] = (svg?.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
    if (!(width > 0 && height > 0)) return { error: 'failed' };
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.style.removeProperty('max-width');
    return { svg: new XMLSerializer().serializeToString(svg), width, height };
  }

  async function draw(id, source) {
    if (!mermaid) return { error: 'failed' };
    try {
      const picture = sized((await mermaid.render(`diagram-${id}`, source)).svg);
      return picture.svg?.length > SVG_MAX ? { error: 'size' } : picture;
    } catch (error) {
      return { error: error?.name === 'UnknownDiagramError' ? 'type' : 'syntax' };
    } finally {
      document.body.replaceChildren();
    }
  }

  function connect(event) {
    // The address of this page has the window's origin, although the page itself has none.
    if (parent === window || event.source !== parent || event.origin !== location.origin) return;
    if (event.data !== 'loom-diagrams' || event.ports.length !== 1) return;
    removeEventListener('message', connect);
    const [port] = event.ports;
    port.onmessage = async ({ data }) => {
      if (!Number.isSafeInteger(data?.id) || typeof data.source !== 'string') return;
      port.postMessage({ id: data.id, ...await draw(data.id, data.source) });
    };
  }
  addEventListener('message', connect);
})();
