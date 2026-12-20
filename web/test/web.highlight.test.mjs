// Code colours (lib/highlight.js): each language's own comments, strings, numbers and words, the
// text kept to the character, the limits, and the contrast of the colours in style.css.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import * as H from '../lib/highlight.js';

const typed = (name, text) => {
  const pieces = H.highlight(name, text);
  assert.equal(pieces.map(piece => piece.text).join(''), text, `${name}: the whole text, in order`);
  for (const { type } of pieces) assert.ok(type === null || H.TYPES.includes(type), type);
  return pieces.filter(piece => piece.type).map(piece => `${piece.type} ${piece.text}`);
};

const SAMPLES = {
  c: ['#include <stdio.h>\n/* a "b" */ static uint8_t x = 0x1Fu; // end\nconst char *s = "a\\"b"; return NULL;',
    ['pre #include', 'str <stdio.h>', 'com /* a "b" */', 'kw static', 'kw uint8_t', 'num 0x1Fu', 'com // end', 'kw const', 'kw char', 'str "a\\"b"', 'kw return', 'lit NULL']],
  cpp: ['class A { int n = 1\'000; auto s = R"x(a)" b)x"; };', ['kw class', 'kw int', 'num 1\'000', 'kw auto', 'str "x(a)" b)x"']],
  python: ['@app.route("/x")\ndef f(a):  # c\n    """doc\n    # no"""\n    return 0x10 if True else None',
    ['pre @app.route', 'str "/x"', 'kw def', 'com # c', 'str """doc\n    # no"""', 'kw return', 'num 0x10', 'kw if', 'lit True', 'kw else', 'lit None']],
  shell: ['# c\nif [ "$X" = \'a b\' ]; then echo $1 ${Y:-1} a#b don\\\'t 115200; fi # t',
    ['com # c', 'kw if', 'str "$X"', "str 'a b'", 'kw then', 'var $1', 'var ${Y:-1}', 'num 115200', 'kw fi', 'com # t']],
  json: ['{"a": "b", "n" : -1.5e3, "t": [true, null]}', ['key "a"', 'str "b"', 'key "n"', 'num -1.5e3', 'key "t"', 'lit true', 'lit null']],
  js: ['const r = /a"[/]/g; let x = a / b / 2; return `x\n${y}`; // c',
    ['kw const', 'str /a"[/]/g', 'kw let', 'num 2', 'kw return', 'str `x\n${y}`', 'com // c']],
  rust: ["#[derive(Debug)]\nfn f<'a>(x: &'a str) -> u8 { let c = '\\n'; r#\"a\"b\"#; 0xFFu8 }",
    ['pre #[derive(Debug)]', 'kw fn', 'kw str', 'kw u8', 'kw let', "str '\\n'", 'str r#"a"b"#', 'num 0xFFu8']],
  yaml: ['---\n- name: "x"  # r\n  baud: 115200\n  on: true\n  url: http://a/b#c\n  ref: *anchor',
    ['meta ---', 'key name', 'str "x"', 'com # r', 'key baud', 'num 115200', 'key on', 'lit true', 'key url', 'key ref', 'var *anchor']],
  toml: ['; c\n[a.b]\nbaud=115200\nname="x" # c\nnote=don\'t', ['com ; c', 'pre [a.b]', 'key baud', 'num 115200', 'key name', 'str "x"', 'com # c', 'key note']],
  diff: ['--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same', ['meta --- a/x', 'meta +++ b/x', 'meta @@ -1 +1 @@', 'del -old', 'add +new']],
  make: ['CC := gcc\nall: $(OBJ) x.o # c\n\t$(CC) -o $@ "a"\nifeq ($(A),1)\nendif',
    ['key CC', 'key all', 'var $(OBJ)', 'com # c', 'var $(CC)', 'var $@', 'str "a"', 'kw ifeq', 'var $(A)', 'kw endif']],
  dts: ['/dts-v1/;\n#include "x.dtsi"\n&uart1 {\n\t#address-cells = <1>;\n\tstatus = "okay"; /* c */\n\treg = <0x40004400 0x400>;\n\tdma-coherent;\n};',
    ['kw /dts-v1/', 'pre #include', 'str "x.dtsi"', 'var &uart1', 'key #address-cells', 'num 1', 'key status', 'str "okay"', 'com /* c */', 'key reg', 'num 0x40004400',
      'num 0x400', 'key dma-coherent']],
};

test('each of the twelve language families marks its own comments, strings, numbers and words', () => {
  assert.equal(Object.keys(SAMPLES).length, 12, 'C and C++ are one family of the twelve; JS and TS another');
  for (const [name, [text, expected]] of Object.entries(SAMPLES)) assert.deepEqual(typed(name, text), expected, name);
});

test('a fence name in any case picks its language; another name, or none, gets no colour', () => {
  const names = {
    c: ['c', 'C', 'h'], cpp: ['cpp', 'c++', 'CC', 'cxx', 'hpp'], python: ['python', 'py', 'Python3'], shell: ['shell', 'sh', 'bash', 'zsh'], json: ['json', 'jsonc'],
    js: ['js', 'javascript', 'mjs', 'ts', 'TypeScript', 'tsx'], rust: ['rust', 'rs'], yaml: ['yaml', 'yml'], toml: ['toml', 'ini', 'cfg', 'conf'],
    diff: ['diff', 'patch'], make: ['make', 'Makefile', 'mk'], dts: ['dts', 'dtsi', 'devicetree'],
  };
  for (const [language, aliases] of Object.entries(names)) for (const name of aliases) assert.equal(H.languageOf(name), language, name);
  for (const name of ['', null, undefined, 'text', 'console', 'html', 'mermaid', 'foo', 'constructor', '__proto__', 'toString']) {
    assert.equal(H.languageOf(name), null, String(name));
    assert.equal(H.highlight(name, 'int x = 1; // c'), null);
  }
});

test('a quote or comment that never closes, and text of other scripts, keep every character', () => {
  assert.deepEqual(typed('c', 'int a; /* open\nint b;'), ['kw int', 'com /* open\nint b;'], 'a comment goes on to the end');
  assert.deepEqual(typed('c', 'it\'s "open\nint b;'), ['kw int'], 'an unclosed quote is plain');
  assert.deepEqual(typed('shell', 'echo it\'s\nif true'), ['kw if', 'lit true']);
  typed('python', '값 = "한글 😀" # 😀\n😀 = 1\r\n\t\u0000\u202e');
  typed('rust', "let c = '😀';");
  for (const name of ['c', 'yaml', 'diff', 'make']) for (const text of ['\n', '\n\n', ' ', '\r\n', '-', '+', '#', '"', "'", '\\', '$', '/', '<']) typed(name, text);
  assert.equal(H.highlight('c', ''), null);
});

test('the limits: 200,000 characters in a block, and the coloured pieces that are left', () => {
  const ones = '1 '.repeat(H.CODE_MAX / 2);
  assert.equal(ones.length, 200_000);
  assert.equal(H.highlight('c', ones, 100_000).length, 200_000);
  assert.equal(H.highlight('c', ones + ' ', 100_000), null, 'one character more');
  assert.equal(H.highlight('c', '1 2 3', 3).filter(piece => piece.type).length, 3);
  assert.equal(H.highlight('c', '1 2 3', 2), null, 'a block that does not fit has no colour at all');
  assert.equal(H.SPANS_MAX, 50_000);
  // A thousand lines of JSON fit, which 10,000 pieces would not hold.
  const json = JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ id: i, name: `n${i}`, ok: true })), null, 1);
  const pieces = H.highlight('json', json).filter(piece => piece.type).length;
  assert.ok(pieces > 10_000 && pieces < H.SPANS_MAX, String(pieces));
});

test('text made to look like many unclosed beginnings is still cut in one pass', () => {
  // Work, not time: each character may be looked at a bounded number of times. A quadratic rule
  // would need minutes here, so the test ends at all only when there is none.
  const hard = {
    c: '"'.repeat(199_999), js: '/['.repeat(100_000), cpp: 'R"('.repeat(66_000), shell: '\'"\\'.repeat(60_000), rust: 'r#"#['.repeat(39_000), yaml: 'a'.repeat(199_999),
    toml: 'a '.repeat(99_999), make: '$('.repeat(99_999), dts: '&{/'.repeat(66_000), json: ('"a"' + ' '.repeat(50)).repeat(3_700), python: "'''\"".repeat(49_999),
  };
  for (const [name, text] of Object.entries(hard)) {
    assert.ok(text.length <= H.CODE_MAX, name);
    assert.equal(H.highlight(name, text, 200_000).map(piece => piece.text).join(''), text, name);
  }
});

test('every type has a colour of at least 4.5:1 on the code background', () => {
  const css = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  const root = Object.fromEntries([...css.matchAll(/(--[\w-]+):\s*(#[\da-f]{6});/gi)].map(([, name, value]) => [name, value]));
  const luminance = hex => {
    const [r, g, b] = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255).map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const back = /\.md pre \{[^}]*background: (#[\da-f]{6})/.exec(css)[1];
  for (const type of H.TYPES) {
    const value = new RegExp(`\\.md-tok-${type}\\b[^{]*\\{ color: ([^;]+);`).exec(css)?.[1];
    assert.ok(value, `a colour for ${type}`);
    const color = value.startsWith('var(') ? root[value.slice(4, -1)] : value;
    const ratio = (luminance(color) + 0.05) / (luminance(back) + 0.05);
    assert.ok(ratio >= 4.5, `${type} ${color} on ${back}: ${ratio.toFixed(2)}`);
  }
});
