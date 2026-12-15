// Run from app/: node scripts/check-xray-ai.mjs
// X-Ray's AI pass (src/xrayAi.ts) and the text it is fed (src/xrayIndex.ts):
// chunks that never span a chapter, passages that hold both people of a pair,
// labels kept only when their quote is in their own passages, AI types.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import ts from 'typescript';

// Both modules, with xrayAi.ts importing xrayIndex.ts.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-ai-'));
for (const name of ['xrayIndex', 'xrayAi', 'graphLayout']) {
  let js = ts.transpileModule(fs.readFileSync(`src/${name}.ts`, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  js = js.replace(/from "\.\/(\w+)"/g, 'from "./$1.mjs"');
  fs.writeFileSync(path.join(dir, `${name}.mjs`), js);
}
const url = (n) => 'file:///' + path.join(dir, `${n}.mjs`).replace(/\\/g, '/');
const X = await import(url('xrayIndex'));
const A = await import(url('xrayAi'));

// ---- Chunks: a chapter set as one block with line breaks is still cut into a few paragraphs each.
const para = 'Một câu khá dài để làm đoạn văn, có Raip và Hamđi ở đây. '.repeat(4);
const text = Array.from({ length: 40 }, () => para).join('\n');
const paras = [0];
for (let i = 0; i < text.length; i++) if (text[i] === '\n') paras.push(i + 1);
const spans = X.chunkSpans(text, paras);
assert.ok(spans.length > 10, 'many chunks');
assert.ok(spans.every((c) => c.end - c.start <= 2000), 'none longer than MAX_CHUNK');
assert.equal(spans[0].start, 0);
assert.equal(spans.at(-1).end, text.length);
for (let i = 1; i < spans.length; i++) assert.equal(spans[i].start, spans[i - 1].end, 'no gaps');
// No paragraph break at all: cut at sentence ends.
const wall = 'Câu này là một câu. '.repeat(400);
const cut = X.chunkSpans(wall, [0]);
assert.ok(cut.length > 3 && cut.every((c) => c.end - c.start <= 2000));
assert.ok(cut.slice(0, -1).every((c) => /\.\s$/.test(wall.slice(c.start, c.end))), 'cut after a sentence');

// ---- The passage of a pair holds both of them.
const chunk = 'Mở đầu. ' + 'x '.repeat(500) + 'Hamđi là phó giám đốc. Raip-êphenđi làm phiên dịch ở công ty của Hamđi. ' + 'y '.repeat(500) + 'Hết.';
const at = (s, from = 0) => [chunk.indexOf(s, from), s.length];
const w = A.pairWindow(chunk, [at('Raip-êphenđi')], [at('Hamđi'), at('Hamđi', chunk.indexOf('công ty'))]);
assert.ok(w.includes('Raip-êphenđi') && w.includes('Hamđi'), w);
assert.ok(w.length < 1000);
assert.ok(w.startsWith('…') && w.endsWith('…'));
// Far apart: one piece around each, joined.
const far = 'Raip đến. ' + 'z '.repeat(1500) + 'Hamđi đi.';
const w2 = A.pairWindow(far, [[0, 4]], [[far.indexOf('Hamđi'), 5]]);
assert.ok(w2.includes('Raip') && w2.includes('Hamđi') && w2.includes(' … ') && w2.length < 1100, w2);

// ---- An answer stands only on its own passages.
const item = { id: 'r1', a: 'Raip-êphenđi', b: 'Hamđi', passages: ['…giám đốc công ty và Hamđi như muốn nói với Raip-êphenđi: “Chúng tôi không thải hồi ông đâu”.…'] };
const ok = { id: 'r1', a: 'Raip-êphenđi', b: 'Hamđi', kind: 'work', label: 'nhân viên – cấp trên', detail: '', evidence: 'Hamđi như muốn nói với Raip-êphenđi: "Chúng tôi không thải hồi ông đâu"' };
assert.equal(A.checkPair(item, ok), 'ok', 'quotes and dashes may differ');
assert.equal(A.checkPair(item, { ...ok, a: 'Hamđi', b: 'Raip-êphenđi' }), 'ok', 'either order');
assert.equal(A.checkPair(item, { ...ok, a: 'Raip', b: 'Hamđi' }), 'ok', 'a short form of the name');
assert.equal(A.checkPair(item, { ...ok, a: 'Nurétđin', b: 'Raip-êphenđi' }), 'names', 'an answer about another pair');
assert.equal(A.checkPair(item, { ...ok, evidence: 'Nurétđin tìm mọi cách làm vừa lòng Raip-êphenđi' }), 'evidence', 'a quote from elsewhere');
assert.equal(A.checkPair(item, { ...ok, evidence: 'Hamđi' }), 'evidence', 'too short to prove anything');
assert.equal(A.checkPair(item, { ...ok, evidence: 'giám đốc công ty và Hamđi … không thải hồi ông đâu' }), 'ok', 'words left out with …');
assert.equal(A.checkPair(item, { ...ok, kind: 'unclear', label: '' }), 'empty');
const narr = { ...item, a: 'Tôi (người kể)' };
assert.equal(A.checkPair(narr, { ...ok, a: 'Tôi (người kể)' }), 'ok', 'the narrator');

// ---- Batches: one kind of item per request, small.
const many = (p, n) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i + 1}`, name: 'x', a: 'a', b: 'b', aliases: [], passages: ['t'] }));
const job = { title: 'T', lang: 'vi', names: many('n', 31), voices: many('v', 3), people: many('p', 9), pairs: many('r', 13), roster: [] };
const bs = A.batches(job);
assert.equal(bs.length, 2 + 1 + 2 + 3);
assert.ok(bs.every((b) => [b.names.length, b.voices.length, b.people.length, b.pairs.length].filter(Boolean).length === 1), 'one kind per request');
assert.ok(bs.every((b) => b.pairs.length <= 6 && b.people.length <= 8 && b.names.length <= 30));
assert.deepEqual(A.halves({ ...job, names: [], voices: [], people: [], pairs: many('r', 5) }).map((j) => j.pairs.length), [3, 2]);

// ---- What comes back is kept under the entity and pair keys.
let ai = { ...X.EMPTY_AI, labels: { 'A\u0001B': { label: 'chị – em dâu', detail: 'sai', upTo: 0.1 } } };
ai = A.applyUpdate(ai, {
  types: { Chelsea: 'person' },
  people: [{ key: 'A', description: 'Người phiên dịch.', role: 'supporting', caption: 'người phiên dịch', group: '' }],
  labels: [{ key: 'A\u0001C', label: 'đồng nghiệp', detail: 'Cùng phòng.', kind: 'work', evidence: 'cùng phòng' }],
  drop: ['A\u0001B'],
}, 0.2, 'vi', 'deepseek');
assert.equal(ai.types.Chelsea.type, 'person');
assert.equal(ai.descriptions.A.text, 'Người phiên dịch.');
assert.equal(ai.captions.A.text, 'người phiên dịch');
assert.equal(ai.groups.A, undefined);
assert.deepEqual([ai.labels['A\u0001C'].kind, ai.labels['A\u0001C'].v], ['work', A.AI_VERSION]);
assert.equal(ai.labels['A\u0001B'], undefined, 'a label that did not stand up goes');
assert.equal(ai.upTo, 0.2);
assert.equal(A.relKindOf('work'), 'social');
assert.equal(A.relKindOf('same_person'), 'same');
assert.equal(A.relKindOf('unclear'), undefined);

// ---- Types: the AI's over the rules, the reader's over the AI's; a merge takes the type most of it has.
const m = (n) => Array.from({ length: n }, (_, i) => [0, i * 10, 5, 0, 0.1]);
const index = {
  version: X.INDEX_VERSION, terms: [], chunks: [{ sec: 0, start: 0, end: 100, fraction: 0 }],
  forms: [
    { form: 'Chelsea', type: 'term', mentions: m(40) },
    { form: 'Aaron', type: 'person', mentions: m(33) },
    { form: 'Aaron Moore', type: 'org', mentions: m(6) },
    { form: 'Walgreens', type: 'person', mentions: m(20) },
  ],
};
const ents = (edits, types) => new Map(X.entities(index, { ...X.EMPTY_EDITS, ...edits }, types).map((e) => [e.key, e]));
assert.equal(ents({}, {}).get('Chelsea').type, 'term');
assert.equal(ents({}, { Chelsea: 'person' }).get('Chelsea').type, 'person');
assert.equal(ents({ types: { Chelsea: 'place' } }, { Chelsea: 'person' }).get('Chelsea').type, 'place', 'the reader wins');
assert.ok(ents({}, {}).has('Aaron'), 'no automatic merge across types');
const merged = ents({}, { 'Aaron Moore': 'person' });
assert.equal(merged.get('Aaron Moore').forms.length, 2, 'same type: merged');
assert.equal(merged.get('Aaron Moore').type, 'person');
const byHand = ents({ merges: { Aaron: 'Aaron Moore' } }, {});
assert.equal(byHand.get('Aaron Moore').type, 'person', 'most appearances are of a person');
assert.equal(ents({}, { Walgreens: 'org' }).get('Walgreens').type, 'org');

// ---- The rules on a few sentences: people the words around them show, and bodies.
const scan = new X.Scanner([]);
const book = [
  'Elizabeth và Chelsea gặp nhau. Chelsea thấy cô rất thông minh. Sau đó Chelsea kể với Elizabeth rằng cô muốn đi.',
  'Chelsea chơi thân với Elizabeth. Elizabeth nói với Chelsea. Chelsea đã đi. Chelsea đến gặp cô.',
  'Công ty Theranos lớn lên. Cô gia nhập Theranos. Nhân viên Theranos nghỉ. Theranos là công ty. Theranos đã thắng, công ty đó giàu.',
  'Họ dùng máy Edison. Chiếc máy Edison hỏng. Máy Edison chạy. Edison chậm.',
].join('\n');
scan.add(0, book, [{ start: 0, end: book.length }], 0, 1);
const typed = new Map(scan.finish().forms.map((f) => [f.form, f.type]));
assert.equal(typed.get('Chelsea'), 'person');
assert.equal(typed.get('Theranos'), 'org');
assert.equal(typed.get('Edison'), 'term');

// ---- A bare name several people share goes to the full name just before it.
{
  const s = new X.Scanner([]);
  const pad = ' Câu đệm cho dài. '.repeat(200); // ~3600 characters: out of reach
  const text = [
    'Hôm ấy John Fuisz đến, rồi John Fuisz ngồi. Sau đó John nói với bố, và John cười.',
    pad,
    'Ở kho, John Fanzio làm việc, rồi John Fanzio đi. Hôm ấy John bực mình, rồi John về.',
    pad,
    'Hôm sau John đi một mình, rồi John lại đi, và John vẫn đi.',
    // The main character: far more often alone than in full.
    'Hôm ấy Elizabeth Holmes nói, rồi Elizabeth Dietz nghe, và Elizabeth Dietz cười. ' + 'Rồi Elizabeth nói. Rồi Elizabeth cười. Rồi Elizabeth đi. '.repeat(10),
  ].join('\n');
  s.add(0, text, [{ start: 0, end: text.length }], 0, 1);
  const f = new Map(s.finish().forms.map((x) => [x.form, x.mentions.length]));
  assert.equal(f.get('John Fuisz'), 4, 'two of its own and the two "John" after it');
  assert.equal(f.get('John Fanzio'), 4);
  assert.equal(f.get('John'), 3, 'no full name near: stays');
  assert.equal(f.get('Elizabeth'), 30, 'a main character keeps her bare name');
}

// ---- Parts of a first-person book, and "tôi" in a part a character tells.
{
  const chunks = [];
  let frac = 0;
  for (let sec = 0; sec < 3; sec++) for (let i = 0; i < 30; i++) chunks.push({ sec, start: i * 1000, end: (i + 1) * 1000, fraction: (frac += 1 / 90) - 1 / 90 });
  const index = { version: X.INDEX_VERSION, terms: [], chunks, forms: [], narration: { words: 10000, first: 500 } };
  const parts = A.bookParts(index);
  assert.ok(parts.length >= 6 && parts.every((p) => chunks[p.first].sec === chunks[p.last].sec), 'never across sections');
  assert.ok(parts.every((p, i) => i === 0 || p.from === parts[i - 1].to), 'end to end');
  // The narrator, and a diarist in the last section.
  const me = Array.from({ length: 90 }, (_, c) => [chunks[c].sec, chunks[c].start, 3, c, chunks[c].fraction]);
  index.forms = [
    { form: 'Tôi (người kể)', type: 'person', role: 'narrator', mentions: me },
    { form: 'Raip', type: 'person', mentions: [[0, 10, 4, 0, 0], [1, 10, 4, 30, chunks[30].fraction], [0, 20, 4, 1, chunks[1].fraction]] },
  ];
  const last = parts.filter((p) => chunks[p.first].sec === 2);
  const voices = last.map((p) => ({ from: p.from, to: p.to, speaker: 'Raip', upTo: 1 }));
  const ents = new Map(X.entities(index, X.EMPTY_EDITS, {}, voices).map((e) => [e.key, e]));
  assert.equal(ents.get('Tôi (người kể)').mentions.length, 60, 'the narrator keeps the first two sections');
  assert.equal(ents.get('Raip').mentions.length, 33, 'the diarist gets the "tôi" of the third');
  assert.ok(ents.get('Raip').tells && !ents.get('Tôi (người kể)').tells);
  // Saved under the part's start; "narrator" parts move nothing.
  const ai = A.applyUpdate(X.EMPTY_AI, { voices: [{ from: last[0].from, to: last[0].to, speaker: 'Raip' }, { from: parts[0].from, to: parts[0].to, speaker: 'narrator' }] }, 1, 'vi');
  assert.equal(Object.keys(ai.voices).length, 2);
  assert.deepEqual(X.aiVoiceList(ai).map((v) => v.speaker), ['Raip']);
}

console.log('xray ai: ok');
