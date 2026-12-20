// Diagrams in a document pane (lib/diagram.js), on a fake page with a fake frame, channel and
// clock: when a frame is loaded and let go, what is sent and taken, and what the block shows. What
// a browser enforces (the sandbox, the policies, the drawing itself) is checked in real ones.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { DIAGRAM_LIMITS, NOT_DRAWN, sourceProblem } from '../lib/diagram.js';
import { DocView } from '../lib/docview.js';
import { FakeElement, settle, withGlobals } from './support.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const FLOW = 'flowchart LR\n  A["UART \\"rx\\""] --> B';
const SEQUENCE = 'sequenceDiagram\n  Host->>Board: flash';
const block = (source, lang = 'mermaid') => `\`\`\`${lang}\n${source}\n\`\`\`\n\n`;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';

function harness(t, { visible = true } = {}) {
  const state = { visible, version: 0, decode: async () => ({ width: 300, height: 100 }) };
  const frames = [];
  const channels = [];
  const timers = [];
  const doc = { activeElement: null, createTextNode: text => text, createElement(tag) {
    const node = new FakeElement(doc, tag);
    if (tag === 'iframe') {
      node.posts = [];
      node.contentWindow = { postMessage: (data, origin, ports) => node.posts.push({ data, origin, ports }) };
      frames.push(node);
    }
    return node;
  } };
  doc.body = new FakeElement(doc, 'body');
  t.after(withGlobals({ window: { getSelection: () => null } }));
  const replies = [];
  const info = () => ({ id: 4, run: 'run-4', kind: 'doc', createdBy: 'human', doc: { path: '/w/r.md', fileName: 'r.md', version: state.version } });
  const view = new DocView(info(), {
    document: doc, origin: 'http://127.0.0.1:5000', isVisible: () => state.visible,
    api: { doc: () => new Promise(resolve => replies.push(resolve)), docImage: () => new Promise(() => {}) },
    diagrams: {
      toDataUrl: async (data, type) => `data:${type};base64,${data.length}`, decode: src => state.decode(src),
      later: (run, ms) => { const timer = { run, ms, live: true }; timers.push(timer); return timer; },
      forget: timer => { timer.live = false; },
      channel: () => {
        const port = () => ({ sent: [], closed: false, onmessage: null, postMessage(data) { this.sent.push(data); }, close() { this.closed = true; } });
        const made = { port1: port(), port2: port() };
        channels.push(made);
        return made;
      },
    },
  });
  doc.body.append(view.root);
  const h = {
    view, state, frames, channels, timers,
    attached: () => frames.filter(frame => frame.isConnected),
    load: (frame = frames.at(-1)) => frame.dispatch('load'),
    sent: () => channels.flatMap(each => each.port1.sent),
    /** Answer the last request, or `data` in full, on the newest port or a given one. */
    async answer(data, port = channels.at(-1).port1) { port.onmessage({ data: { id: port.sent.at(-1)?.id, ...data } }); await settle(); },
    draw: () => h.answer({ svg: SVG, width: 300.4, height: 99.2 }),
    async show(text, extra = {}) {
      state.version++;
      view.update(info());
      replies.at(-1)({ run: 'run-4', version: state.version, format: 'markdown', state: 'ok', stale: false, readAt: 1, text, ...extra });
      await settle();
    },
    /** Each code block: 'picture', its line and 'code', or just 'code'. */
    blocks: () => view.body.querySelectorAll('.md-code').map(el => {
      const [img, note] = [el.querySelector('img'), el.querySelector('.md-diagram-note')];
      assert.equal(el.querySelector('code').hidden, !!img, 'the code shows exactly when there is no picture');
      return img ? 'picture' : note?.textContent ?? 'code';
    }),
  };
  return h;
}

test('no diagram, a hidden pane or an HTML report: no frame', async t => {
  const h = harness(t);
  await h.show('# a\n\n' + block('int x;', 'c') + block('graph TD', 'mermaidx') + '`mermaid`');
  await h.show(block(FLOW), { format: 'html' });
  await h.show(block(FLOW), { state: 'missing', stale: true });
  assert.deepEqual(h.frames.map(frame => [frame.className, frame.getAttribute('sandbox')]), [['doc-frame', '']], 'the report\'s own frame, with no permission');
  const hidden = harness(t, { visible: false });
  hidden.view.update({ id: 4, run: 'run-4', kind: 'doc', doc: { version: 1 } });
  assert.equal(hidden.frames.length, 0);
});

test('two diagrams: one sandboxed frame, one after the other, then the frame goes', async t => {
  const h = harness(t);
  await h.show(block(FLOW) + block(SEQUENCE, 'Mermaid'));
  assert.equal(h.frames.length, 1);
  const [frame] = h.frames;
  assert.deepEqual(['sandbox', 'src', 'aria-hidden', 'tabindex', 'referrerpolicy'].map(name => frame.getAttribute(name)),
    ['allow-scripts', '/diagram-frame.html', 'true', '-1', 'no-referrer']);
  assert.ok(!h.view.body.contains(frame), 'outside the document');
  assert.deepEqual(h.blocks(), ['code', 'code'], 'the code until there is a picture');
  h.load();
  assert.deepEqual(frame.posts, [{ data: 'loom-diagrams', origin: '*', ports: [h.channels[0].port2] }], 'nothing but the port');
  assert.deepEqual(h.sent(), [{ id: 1, source: FLOW }]);
  await h.draw();
  assert.deepEqual(h.blocks(), ['picture', 'code']);
  assert.deepEqual(h.sent().slice(1), [{ id: 2, source: SEQUENCE }]);
  await h.draw();
  assert.deepEqual(h.blocks(), ['picture', 'picture']);
  assert.equal(h.frames.length, 1);
  assert.deepEqual([h.attached().length, h.channels[0].port1.closed, h.timers.some(timer => timer.live)], [0, true, false]);
  const img = h.view.body.querySelector('img');
  assert.deepEqual(Object.fromEntries(img.attrs), { alt: 'Diagram: flowchart LR A["UART \\"rx\\""] --> B', width: '301', height: '100', src: `data:image/svg+xml;base64,${SVG.length}` });
  // The whole source is what the menu copies, from the picture as from code.
  assert.equal(h.view.menuAbout(img).code, FLOW);
});

test('a change elsewhere keeps the pictures; a new source is the only one drawn', async t => {
  const h = harness(t);
  await h.show(block(FLOW) + block(FLOW));
  h.load();
  await h.draw();
  assert.deepEqual([h.blocks(), h.sent().length], [['picture', 'picture'], 1], 'the same source once');
  let atLayout;
  h.view.layout = () => { atLayout ??= h.blocks(); };
  await h.show('new text\n\n' + block(FLOW));
  assert.deepEqual([atLayout, h.frames.length], [['picture'], 1], 'in the page from the start');
  await h.show(block(FLOW) + block(SEQUENCE));
  assert.deepEqual([h.blocks(), h.frames.length], [['picture', 'code'], 2]);
  h.load();
  assert.equal(h.sent().at(-1).source, SEQUENCE);
  await h.show('none');
  assert.deepEqual([h.attached().length, h.view.diagrams.items.size], [0, 0]);
});

test('what is not drawn stays code under one line that says why, and the next one is drawn', async t => {
  const h = harness(t);
  const long = 'flowchart LR\n' + 'A-->B;'.repeat(3400);
  await h.show(block('%%{init: {"theme": "forest"}}%%\n' + FLOW) + block('---\nconfig:\n  theme: forest\n---\n' + FLOW) + block(long) + block('mindmap\n  a') + block('flowchart LR\n A --> -->') + block(FLOW));
  h.load();
  assert.deepEqual(h.sent().map(each => each.source), ['mindmap\n  a'], 'settings and long sources are never sent');
  await h.answer({ error: 'type' });
  await h.answer({ error: 'syntax' });
  await h.draw();
  assert.deepEqual(h.blocks(), [NOT_DRAWN.settings, NOT_DRAWN.settings, NOT_DRAWN.source, NOT_DRAWN.type, NOT_DRAWN.syntax, 'picture']);
  assert.equal(h.view.menuAbout(h.view.body.querySelectorAll('code')[4]).code, 'flowchart LR\n A --> -->', 'the line is no part of the code');
  assert.deepEqual([sourceProblem('x'.repeat(20_000)), sourceProblem('x'.repeat(20_001))], [null, 'source']);
  for (const source of ['graph TD\n%% {init: {}}%%', 'graph TD\n  %%{ wrap }%%', '\n\n  ---\ntitle: x\n---\ngraph TD']) assert.equal(sourceProblem(source), 'settings');
  for (const source of ['graph TD\n%% a comment\nA --- B', 'graph TD\nA{{x}}']) assert.equal(sourceProblem(source), null);
});

test('limits: twenty places, 2 MiB for a picture, 8 MiB for all, and a size in px', async t => {
  const h = harness(t);
  await h.show(Array.from({ length: 21 }, (_, at) => block(`graph TD\n A${at}`)).join(''));
  h.load();
  assert.equal(h.blocks()[20], NOT_DRAWN.count);
  const { picture, total, side } = DIAGRAM_LIMITS;
  const big = 'x'.repeat(picture);
  for (const answer of [
    { svg: big + 'x', width: 1, height: 1 }, { svg: '한'.repeat(picture / 2), width: 1, height: 1 }, { svg: SVG, width: side + 1, height: 1 }, { svg: SVG, width: 1, height: 0 },
    { svg: SVG, width: NaN, height: 1 }, { svg: SVG, width: '100%', height: 1 }, { svg: SVG }, { error: 'size' },
  ]) await h.answer(answer);
  assert.ok(h.blocks().slice(0, 8).every(line => line === NOT_DRAWN.size), h.blocks().join('\n'));
  assert.equal(total / picture, 4);
  for (let at = 0; at < 5; at++) await h.answer({ svg: big, width: side, height: side });
  assert.deepEqual(h.blocks().slice(8, 13), ['picture', 'picture', 'picture', 'picture', NOT_DRAWN.total]);
  for (const answer of [{ svg: 5, width: 1, height: 1 }, {}, { error: { toString: () => 'x' } }, { error: 'constructor' }]) await h.answer(answer);
  assert.ok(h.blocks().slice(13, 17).every(line => line === NOT_DRAWN.failed));
  h.state.decode = async () => { throw new Error('no picture'); };
  await h.show(block('graph TD\n C'));
  h.load();
  await h.answer({ svg: '<p>', width: 1, height: 1 });
  assert.deepEqual(h.blocks(), [NOT_DRAWN.failed]);
  // In the next document the one that had no room is tried again, and one that is too large is not.
  h.state.decode = async () => ({});
  await h.show(Array.from({ length: 13 }, (_, at) => block(`graph TD\n D${at}`)).join(''));
  h.load();
  for (let at = 0; at < 12; at++) await h.answer(at < 4 ? { svg: big, width: 1, height: 1 } : { error: 'type' });
  await h.draw();
  assert.equal(h.blocks()[12], NOT_DRAWN.total);
  await h.show(block('graph TD\n D12'));
  h.load();
  await h.draw();
  assert.deepEqual(h.blocks(), ['picture']);
  await h.show(block('graph TD\n B'));
  h.load();
  await h.answer({ error: 'size' });
  await h.show('more\n\n' + block('graph TD\n B'));
  assert.deepEqual([h.blocks(), h.attached().length], [[NOT_DRAWN.size], 0]);
});

test('no answer within five seconds: the port and the frame go, and the next one gets a new frame', async t => {
  const h = harness(t);
  await h.show(block(FLOW) + block(SEQUENCE));
  h.load();
  assert.deepEqual(h.timers.map(({ ms, live }) => [ms, live]), [[5000, true]]);
  h.timers[0].run();
  assert.deepEqual([h.channels[0].port1.closed, h.frames[0].isConnected, h.attached().length], [true, false, 1]);
  assert.deepEqual(h.blocks(), [NOT_DRAWN.time, 'code']);
  h.load();
  // Late, on the old port; then a wrong id, no id and the old id on the new one: all nothing.
  await h.answer({ id: 1, svg: SVG, width: 1, height: 1 }, h.channels[0].port1);
  for (const id of [1, 99, undefined, '2']) await h.answer({ id, svg: SVG, width: 1, height: 1 });
  assert.deepEqual(h.blocks(), [NOT_DRAWN.time, 'code']);
  await h.draw();
  assert.deepEqual(h.blocks(), [NOT_DRAWN.time, 'picture']);
  // A frame that never loads ends the same way, and so does a picture that never decodes.
  const stuck = harness(t);
  stuck.state.decode = () => new Promise(() => {});
  await stuck.show(block(FLOW) + block(SEQUENCE));
  stuck.timers[0].run();
  stuck.load();
  await stuck.draw();
  stuck.timers[1].run();
  assert.deepEqual([stuck.blocks(), stuck.attached().length], [[NOT_DRAWN.time, NOT_DRAWN.time], 0]);
});

test('hiding, another version, a stale document and the end let go at once; late answers change nothing', async t => {
  const leave = {
    hide: h => { h.state.visible = false; h.view.hide(); },
    version: h => h.show('other'),
    stale: h => h.show(block(FLOW), { state: 'missing', stale: true }),
    stop: h => h.view.stop(),
    dispose: h => h.view.dispose(),
  };
  for (const [how, go] of Object.entries(leave)) {
    for (const decoding of [false, true]) {
      const h = harness(t);
      let decoded;
      h.state.decode = () => new Promise(resolve => { decoded = resolve; });
      await h.show(block(FLOW));
      h.load();
      const answer = () => h.answer({ svg: SVG, width: 1, height: 1 });
      if (decoding) await answer();
      await go(h);
      if (decoding) decoded({}); else await answer();
      await settle();
      assert.deepEqual([h.attached().length, h.channels[0].port1.closed, h.timers.some(timer => timer.live)], [0, true, false], how);
      assert.equal(h.view.body.querySelector('img'), null, how);
    }
  }
});

test('shown again: what is left is drawn, and the renderer gets another chance; a syntax error does not', async t => {
  const h = harness(t);
  await h.show(block(FLOW) + block(SEQUENCE) + block('graph TD'));
  h.load();
  await h.answer({ error: 'failed' });
  await h.answer({ error: 'syntax' });
  h.state.visible = false;
  h.view.tick();
  assert.equal(h.attached().length, 0);
  h.state.visible = true;
  h.view.tick();
  await h.show(block(FLOW) + block(SEQUENCE) + block('graph TD'));
  h.load();
  await h.draw();
  await h.draw();
  assert.deepEqual([h.blocks(), h.sent().map(each => each.source)],
    [['picture', NOT_DRAWN.syntax, 'picture'], [FLOW, SEQUENCE, 'graph TD', FLOW, 'graph TD']]);
});

test('a frame that loads again (its pane moved) gets a new port and the same request', async t => {
  const h = harness(t);
  await h.show(block(FLOW));
  h.load();
  h.load();
  assert.deepEqual([h.channels.length, h.channels[0].port1.closed, h.channels[1].port1.sent], [2, true, [{ id: 1, source: FLOW }]]);
  await h.draw();
  assert.deepEqual(h.blocks(), ['picture']);
});

test('the frame page has two scripts of its own and no way for a document into it', () => {
  const html = read('../diagram-frame.html');
  assert.deepEqual([...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(found => found[1]), ['/vendor/mermaid.js', '/diagram-frame.js']);
  assert.equal(html.match(/<script/g).length, 2);
  const script = read('../diagram-frame.js');
  for (const setting of ["securityLevel: 'strict'", 'startOnLoad: false', 'htmlLabels: false', 'maxTextSize: 20_000', 'maxEdges: 200']) assert.ok(script.includes(setting), setting);
  assert.doesNotMatch(script, /innerHTML|bindFunctions|fetch\(|XMLHttpRequest|import\(|localStorage|sessionStorage/);
  assert.doesNotMatch(read('../lib/diagram.js'), /innerHTML|outerHTML|insertAdjacentHTML|contentDocument|DOMParser|bindFunctions|srcdoc/);
});
