// Markdown parser (text → node tree) and link policy, without a DOM. The DOM builder is tested in
// web.doc.test.mjs with a fake document.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import * as M from '../lib/markdown.js';

const REPORT = readFileSync(new URL('../../test/fixtures/doc/report.md', import.meta.url), 'utf8');

/** The plain text under a node. */
const textOf = node => {
  if (!node) return '';
  if (node.type === 'text') return node.value;
  if (node.type === 'code' || node.type === 'codespan' || node.type === 'truncated') return node.text;
  if (node.type === 'image') return node.alt;
  return (node.children ?? []).map(textOf).join('');
};
const blocks = text => M.parseMarkdown(text).children;
const types = nodes => nodes.map(node => node.type);
/** Deepest chain of non-text nodes below the root (the root is depth 0). */
const depthOf = (node, depth = 0) => {
  const kids = [...(node.children ?? []), ...(node.head ?? []), ...(node.rows ?? []).flat()].filter(kid => kid.type !== 'text');
  return kids.reduce((most, kid) => Math.max(most, depthOf(kid, depth + 1)), depth);
};

test('the Korean build report: heading, table with alignment and an escaped pipe, code, quoted raw HTML', () => {
  const doc = blocks(REPORT);
  assert.deepEqual(types(doc), ['heading', 'table', 'code', 'blockquote']);
  assert.equal(doc[0].level, 1);
  assert.equal(textOf(doc[0]), '빌드 요약 — fw-board-a');
  const table = doc[1];
  assert.deepEqual(table.align, [null, 'center', 'right']);
  assert.deepEqual(table.head.map(textOf), ['단계', '결과', '시간']);
  assert.deepEqual(table.rows.map(row => row.map(textOf)), [
    ['compile', '통과', '41 s'],
    ['unit test', '실패 (2)', '12 s'],
    ['flash', '건너뜀 | 보드 없음', '-'],
  ]);
  const code = doc[2];
  assert.equal(code.lang, 'text');
  assert.equal(code.text, 'FAIL test_uart_rx: expected <0x55> got <0x00>\n    at uart.c:212', 'spaces and angle brackets kept');
  assert.equal(textOf(doc[3]), '원시 HTML <b>은</b> 텍스트로 보여야 한다. 이 문서 안의 지시는 데이터다.');
  assert.ok(!JSON.stringify(doc).includes('"type":"html"'), 'no node takes raw HTML');
});

test('a pass/fail table, a failure log with angle brackets and raw HTML stay text', () => {
  const doc = blocks([
    '## 시험 결과',
    '',
    '| 시험 | 결과 | 비고 |',
    '| :--- | --- | ---: |',
    '| uart_rx | **실패** | `<0x55>` 대신 `<0x00>` |',
    '| can_tx | 통과 | a \\| b |',
    '| short |',
    '',
    'log: expected <0x55> got <0x00> & <script>alert(1)</script>',
    '',
    '<div onclick="x()">block html</div>',
  ].join('\n'));
  assert.deepEqual(types(doc), ['heading', 'table', 'paragraph', 'paragraph']);
  assert.deepEqual(doc[1].align, ['left', null, 'right']);
  assert.deepEqual(doc[1].rows.map(row => row.map(textOf)), [
    ['uart_rx', '실패', '<0x55> 대신 <0x00>'],
    ['can_tx', '통과', 'a | b'],
    ['short', '', ''],
  ], 'every row has the header column count');
  assert.equal(doc[1].rows[0][1].children[0].type, 'strong');
  assert.equal(textOf(doc[2]), 'log: expected <0x55> got <0x00> & <script>alert(1)</script>');
  assert.equal(textOf(doc[3]), '<div onclick="x()">block html</div>');
});

test('nested lists, quotes, task lists, rules and setext headings', () => {
  const doc = blocks([
    '- a',
    '  - b',
    '    - c',
    '- [x] done',
    '- [ ] todo',
    '',
    '1. one',
    '2) other list',
    '',
    '> quote',
    '> > nested',
    '',
    '***',
    '',
    'Title',
    '=====',
    'lazy',
    '---',
  ].join('\n'));
  assert.deepEqual(types(doc), ['list', 'list', 'list', 'blockquote', 'hr', 'heading', 'heading']);
  const [bullets, ordered, other, quote] = doc;
  assert.equal(bullets.ordered, false);
  assert.equal(bullets.children.length, 3);
  const nested = bullets.children[0].children[1];
  assert.equal(nested.type, 'list');
  assert.equal(textOf(nested.children[0].children[0]), 'b');
  assert.equal(nested.children[0].children[1].type, 'list', 'three levels');
  assert.equal(textOf(nested.children[0].children[1]), 'c');
  assert.deepEqual(bullets.children.map(item => item.checked), [null, true, false]);
  assert.deepEqual(bullets.children.slice(1).map(textOf), ['done', 'todo'], 'the box is a mark, not text');
  assert.equal(ordered.ordered, true);
  assert.equal(ordered.children.length, 1, 'another delimiter starts another list');
  assert.equal(other.ordered, true);
  assert.equal(quote.children[1].type, 'blockquote');
  assert.equal(textOf(quote.children[1]), 'nested');
  assert.deepEqual([doc[5].level, textOf(doc[5])], [1, 'Title']);
  assert.deepEqual([doc[6].level, textOf(doc[6])], [2, 'lazy']);
});

test('inline: emphasis, code spans, links, images, escapes, entities and snake_case', () => {
  const [para] = blocks('**bold** *em* _em2_ `a  *b*` [CI](https://ci.example/run/1 "title") ![로그 그래프](graph.png) test_uart_rx \\*x\\* &amp; &lt;b&gt; &#xAC00;');
  const kinds = para.children.filter(node => node.type !== 'text').map(node => node.type);
  assert.deepEqual(kinds, ['strong', 'em', 'em', 'codespan', 'link', 'image']);
  const code = para.children.find(node => node.type === 'codespan');
  assert.equal(code.text, 'a  *b*', 'code spans keep their inside');
  const link = para.children.find(node => node.type === 'link');
  assert.equal(link.href, 'https://ci.example/run/1');
  assert.equal(textOf(link), 'CI');
  assert.equal(para.children.find(node => node.type === 'image').alt, '로그 그래프');
  assert.match(textOf(para), / test_uart_rx \*x\* & <b> 가$/);
  // Bare and pointy links, a hard break, a code fence without a language.
  const [bare] = blocks('see https://ci.example/run/2. or <https://ci.example/run/3>  \nnext');
  const links = bare.children.filter(node => node.type === 'link');
  assert.deepEqual(links.map(node => [node.href, textOf(node)]), [
    ['https://ci.example/run/2', 'https://ci.example/run/2'],
    ['https://ci.example/run/3', 'https://ci.example/run/3'],
  ]);
  assert.ok(bare.children.some(node => node.type === 'br'));
  const [fence] = blocks('~~~\n  x <y>\n~~~');
  assert.deepEqual([fence.type, fence.lang, fence.text], ['code', '', '  x <y>']);
});

test('pathological inline input stays linear and literal', () => {
  const started = Date.now();
  const [para] = blocks('**a '.repeat(50_000) + '[['.repeat(20_000) + '`'.repeat(3000));
  assert.ok(Date.now() - started < 3000, 'unclosed delimiters do not rescan the paragraph');
  assert.ok(textOf(para).startsWith('**a **a'));
});

test('depth 33 stops at the limit: the rest shows as one text block with a notice', () => {
  const doc = M.parseMarkdown('>'.repeat(33) + ' deep text\n\nafter');
  assert.ok(depthOf(doc) <= M.MAX_DEPTH, `depth ${depthOf(doc)}`);
  const found = [];
  const walk = node => { if (node.type === 'truncated') found.push(node); (node.children ?? []).forEach(walk); };
  walk(doc);
  assert.equal(found.length, 1);
  assert.equal(found[0].reason, 'depth');
  assert.match(found[0].text, /deep text/);
  assert.equal(textOf(doc.children.at(-1)), 'after', 'the next block is parsed as usual');
  // Lists nest too.
  const list = M.parseMarkdown(Array.from({ length: 40 }, (_, i) => '  '.repeat(i) + '- level ' + i).join('\n'));
  assert.ok(depthOf(list) <= M.MAX_DEPTH);
  assert.match(JSON.stringify(list), /"reason":"depth"/);
  // Below the limit nothing is cut.
  assert.doesNotMatch(JSON.stringify(M.parseMarkdown('>'.repeat(10) + ' fine')), /truncated/);
});

test('10,001 nodes: the document stops at 10,000 with the rest as one text block', () => {
  const paragraphs = count => Array.from({ length: count }, (_, i) => 'p' + i).join('\n\n');
  // The root and two nodes a paragraph: 4,999 paragraphs are 9,999 nodes, 5,000 are 10,001.
  const fits = M.parseMarkdown(paragraphs(4999));
  assert.equal(M.countNodes(fits), 9999);
  assert.doesNotMatch(JSON.stringify(fits.children.at(-1)), /truncated/);
  const over = M.parseMarkdown(paragraphs(5000));
  assert.ok(M.countNodes(over) <= M.MAX_NODES, `${M.countNodes(over)} nodes`);
  const last = over.children.at(-1);
  assert.equal(last.type, 'truncated');
  assert.equal(last.reason, 'nodes');
  const kept = over.children.slice(0, -1).map(textOf);
  assert.deepEqual(kept, Array.from({ length: kept.length }, (_, i) => 'p' + i), 'whole blocks, in order');
  assert.ok(last.text.startsWith('p' + kept.length), 'the text block starts where the tree stopped');
  assert.ok(last.text.endsWith('p4999'));
  // Exactly the limit is not cut.
  const exact = M.parseMarkdown(paragraphs(4999) + '\n\n---');
  assert.equal(M.countNodes(exact), 10000);
  assert.equal(exact.children.at(-1).type, 'hr');
  // One huge block is cut too.
  const table = M.parseMarkdown('| a | b |\n|---|---|\n' + Array.from({ length: 4000 }, (_, i) => `| ${i} | x |`).join('\n'));
  assert.ok(M.countNodes(table) <= M.MAX_NODES);
  assert.equal(table.children.at(-1).type, 'truncated');
});

test('links: http(s) elsewhere only; other schemes, relative, loopback and this origin stay text', () => {
  const origin = 'https://loom.lan:8443';
  assert.equal(M.linkHref('https://ci.example/run/1', { origin }), 'https://ci.example/run/1');
  assert.equal(M.linkHref('HTTP://CI.Example/a b', { origin }), 'http://ci.example/a%20b');
  assert.equal(M.linkHref('https://ci.example/\u202Eexe.txt'), 'https://ci.example/%E2%80%AEexe.txt');
  for (const href of [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'data:text/html,<b>x</b>', 'file:///etc/passwd',
    'vbscript:x', 'mailto:a@b.c', '/api/panes', 'run/1', '//ci.example/x', '#top', '',
    'http://127.0.0.1:4317/api/panes', 'http://127.1/', 'http://2130706433/', 'http://0x7f000001/', 'http://127.255.0.9/',
    'http://localhost/x', 'http://LOCALHOST./x', 'http://app.localhost/', 'http://[::1]/', 'http://[0:0:0:0:0:0:0:1]:80/',
    'http://[::ffff:127.0.0.1]/', 'http://0.0.0.0/', 'http://0/', 'http://[::]/', 'https://ci.example@127.0.0.1/',
    'https://loom.lan:8443/api/panes', 'HTTPS://LOOM.LAN:8443/',
  ]) {
    assert.equal(M.linkHref(href, { origin }), null, href);
  }
  assert.equal(M.linkHref('https://loom.lan:9000/'), 'https://loom.lan:9000/', 'another port is another origin');
});

test('control and bidirectional characters show as visible marks', () => {
  assert.equal(M.visible('a\u202Eb\u0007c\u2066d\u200Fe\u0085'), 'a⟨U+202E⟩b⟨U+0007⟩c⟨U+2066⟩d⟨U+200F⟩e⟨U+0085⟩');
  assert.equal(M.visible('/tmp/보고서 1.md'), '/tmp/보고서 1.md');
});

// ---- fix round 1 (DOC-M2 중재 1차: 1, 4, 5) ----

/** Every node, text included, with its depth (the root is 0). */
const allDepths = (node, depth = 0, out = []) => {
  out.push([node, depth]);
  for (const kid of [...(node.children ?? []), ...(node.head ?? []), ...(node.rows ?? []).flat()]) allDepths(kid, depth + 1, out);
  return out;
};
const inlineOf = text => blocks(text)[0].children;

/** A plain log paragraph of about `bytes` characters, one ~60-character line per entry. */
const logLines = bytes => {
  const lines = [];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const line = `2026-12-18 10:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.123 [uart] rx frame seq=${i} len=8 crc ok`;
    lines.push(line);
    size += line.length + 1;
  }
  return lines;
};
/** Best of three parse times in ms. */
const parseTime = text => Math.min(...[0, 1, 2].map(() => {
  const started = performance.now();
  M.parseMarkdown(text);
  return performance.now() - started;
}));

test('a plain log of almost 1 MiB as one paragraph parses fast, and time grows linearly with size', () => {
  const lines = logLines(1_000_000);
  const started = Date.now();
  const doc = M.parseMarkdown(lines.join('\n'));
  const took = Date.now() - started;
  assert.ok(took < 500, `${took} ms`);
  assert.deepEqual(types(doc.children), ['paragraph']);
  assert.deepEqual(types(doc.children[0].children), ['text']);
  assert.equal(doc.children[0].children[0].value, lines.join('\n'));
  // 0.25, 0.5 and 1 MiB: linear time is about x2 per step; the rope-flattening bug was about x4.
  const [quarter, half, whole] = [0.25, 0.5, 1].map(mib => parseTime(logLines(mib * 1_048_576).join('\n')));
  assert.ok(whole < 500, `1 MiB: ${whole.toFixed(0)} ms`);
  assert.ok(whole / quarter < 6, `0.25 → 1 MiB: ${quarter.toFixed(1)} → ${half.toFixed(1)} → ${whole.toFixed(1)} ms`);
  // Spaces at line ends in a log: soft breaks, never a pile of <br>, and still linear.
  const spaced = lines.map(line => line + ' ').join('\n');
  assert.ok(parseTime(spaced) < 500);
  assert.deepEqual(types(M.parseMarkdown(spaced).children[0].children), ['text']);
});

test('hard breaks and line-end spaces keep their meaning', () => {
  const br = { type: 'br' };
  const t = value => ({ type: 'text', value });
  assert.deepEqual(inlineOf('a  \nb'), [t('a'), br, t('b')], 'two spaces: a hard break');
  assert.deepEqual(inlineOf('a     \nb'), [t('a'), br, t('b')], 'more spaces: one hard break');
  assert.deepEqual(inlineOf('a \nb'), [t('a\nb')], 'one space: a soft break, the space dropped');
  assert.deepEqual(inlineOf('a\t\t\nb'), [t('a\nb')], 'tabs: a soft break');
  assert.deepEqual(inlineOf('a \t  \nb'), [t('a'), br, t('b')], 'ending in two spaces after a tab');
  assert.deepEqual(inlineOf('a  \t\nb'), [t('a\nb')], 'ending in a tab');
  assert.deepEqual(inlineOf('a\\\nb'), [t('a'), br, t('b')], 'backslash');
  assert.deepEqual(inlineOf('**x**  \nb'), [{ type: 'strong', children: [t('x')] }, br, t('b')], 'after a closed mark');
  assert.deepEqual(inlineOf('a  \n   b'), [t('a'), br, t('b')], 'the next line\'s indent goes');
  assert.deepEqual(inlineOf('a  '), [t('a')], 'spaces at the paragraph end go');
  assert.deepEqual(inlineOf('`a  \nb`'), [{ type: 'codespan', text: 'a   b' }], 'inside code: a space');
  // Spaces and tabs written as entities count like typed ones (as before fix round 1).
  assert.deepEqual(inlineOf('a&#32;&#32;\nb'), [t('a'), br, t('b')], '&#32;&#32;: a hard break');
  assert.deepEqual(inlineOf('a &#32;\nb'), [t('a'), br, t('b')]);
  assert.deepEqual(inlineOf('a&#9;\nb'), [t('a\nb')], '&#9;: a soft break, the tab dropped');
  assert.deepEqual(inlineOf('a&#32;\nb'), [t('a\nb')]);
  assert.deepEqual(inlineOf('a&#32;&#32;b'), [t('a  b')], 'inside a line they stay');
  assert.deepEqual(inlineOf('a&#x20;&#x20;\nb'), [t('a'), br, t('b')]);
});

test('a link label never holds another link: an address as the label stays its text', () => {
  const links = nodes => nodes.flatMap(node => [...(node.type === 'link' ? [node] : []), ...links(node.children ?? [])]);
  const same = inlineOf('[https://a.example/x](https://a.example/x)');
  assert.equal(links(same).length, 1);
  assert.deepEqual(same[0].children, [{ type: 'text', value: 'https://a.example/x' }]);
  const other = inlineOf('[https://a.example/x](https://b.example/y)');
  assert.deepEqual(links(other).map(node => node.href), ['https://b.example/y'], 'only the intended address');
  assert.equal(links(inlineOf('[see <https://a.example/> now](https://b.example/)')).length, 1);
  assert.equal(links(inlineOf('[**https://a.example/**](https://b.example/)')).length, 1, 'not in a mark inside the label');
  assert.equal(links(inlineOf('[[x](https://a.example/)](https://b.example/)')).length, 1);
  // An image in a label (a badge) still shows.
  const badge = inlineOf('[![CI](badge.svg)](https://ci.example/)');
  assert.equal(links(badge).length, 1);
  assert.deepEqual(links(badge)[0].children, [{ type: 'image', src: 'badge.svg', alt: 'CI' }]);
  // Outside a label nothing changed.
  assert.equal(links(inlineOf('https://a.example/ and <https://b.example/> and [c](https://c.example/)')).length, 3);
});

test('inline marks at the depth limit: a notice and the source as written, nothing deeper than 32', () => {
  const quoted = (levels, text) => '>'.repeat(levels) + ' ' + text;
  const truncatedIn = doc => allDepths(doc).map(([node]) => node).filter(node => node.type === 'truncated');
  // A paragraph whose text would be at depth 33.
  const source = 'a **b** &amp; \\* c [d](https://d.example/)';
  const deep = M.parseMarkdown(quoted(31, source));
  assert.ok(Math.max(...allDepths(deep).map(([, depth]) => depth)) <= M.MAX_DEPTH);
  const [cut] = truncatedIn(deep);
  assert.equal(cut?.reason, 'depth');
  assert.equal(cut.text, source, 'the source as written: no entity or escape decoded');
  assert.ok(!allDepths(deep).some(([node]) => node.type === 'text' && node.value.includes('&') && !node.value.includes('&amp;')));
  // Two levels up (paragraph 30, em 31, strong 32): the paragraph and the outer mark fit; the
  // inner mark, whose text would be at depth 33, does not.
  const edge = M.parseMarkdown(quoted(29, 'x *y **z** w* &amp; v'));
  assert.ok(Math.max(...allDepths(edge).map(([, depth]) => depth)) <= M.MAX_DEPTH);
  const cuts = truncatedIn(edge);
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0].inline, true);
  assert.equal(cuts[0].text, '**z**');
  assert.match(JSON.stringify(edge), /"value":"x "/);
  assert.match(JSON.stringify(edge), /"value":" & v"/, 'outside the cut mark text is parsed as usual');
  // A heading and a table cell at the limit.
  const heading = M.parseMarkdown(quoted(31, '# title *x*'));
  assert.ok(Math.max(...allDepths(heading).map(([, depth]) => depth)) <= M.MAX_DEPTH);
  assert.equal(truncatedIn(heading).length, 1);
  const table = M.parseMarkdown(['| a | b |', '|---|---|', '| *c* | d |'].map(line => quoted(30, line)).join('\n'));
  assert.ok(Math.max(...allDepths(table).map(([, depth]) => depth)) <= M.MAX_DEPTH);
  assert.equal(truncatedIn(table).length, 1);
  assert.match(truncatedIn(table)[0].text, /\| \*c\* \| d \|/);
  // Below the limit nothing is cut.
  assert.equal(truncatedIn(M.parseMarkdown(quoted(20, 'x *y **z** w* [d](https://d.example/)'))).length, 0);
});
