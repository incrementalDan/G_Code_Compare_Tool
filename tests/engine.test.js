// Diff engine tests. No npm needed — run with:  node tests/engine.test.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'macro-eval.js'), 'utf8') + '\n' +
  fs.readFileSync(path.join(__dirname, '..', 'js', 'diff-engine.js'), 'utf8');
const ctx = {};
const feedsSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'feeds.js'), 'utf8');
const toolsSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'tools.js'), 'utf8');
vm.runInNewContext(src + '\n' + feedsSrc + '\n' + toolsSrc + '\nthis.DiffEngine = DiffEngine; this.MacroEval = MacroEval; this.Feeds = Feeds; this.Tools = Tools;', ctx);
const DE = ctx.DiffEngine;
const TL = ctx.Tools;
const FD = ctx.Feeds;

const DEFAULT_RULES = {
  ignoreParenComments: false, ignoreSemiComments: true, ignoreWhitespace: true,
  ignoreCase: true, normalizeGMCodes: true, ignoreLineNumbers: true, ignoreBlockDelete: false
};

function diff(left, right, rules = {}) {
  return DE.computeSemanticDiff(left, right, {
    rules: { ...DEFAULT_RULES, ...rules }, minorThreshold: 0.001, majorThreshold: 0.01
  });
}
function types(left, right, rules) {
  return diff(left, right, rules).ops.map(o => o.type).join(',');
}

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
function eq(actual, expected) {
  if (actual !== expected) throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

console.log('Severity rules');
test('G0 vs G1 is critical', () => eq(types(['G0 X1. Y1.'], ['G1 X1. Y1.']), 'critical'));
test('G1 vs G2 is critical', () => eq(types(['G1 X1. Y1. I1.'], ['G2 X1. Y1. I1.']), 'critical'));
test('modal: bare move under G0 vs G1 is critical', () =>
  eq(types(['G0 X0.', 'X1.'], ['G1 X0. F10.', 'X1.']).split(',')[1], 'critical'));
test('explicit G1 vs modal G1 is equal', () => eq(types(['G1 X0. F10.', 'G1 X1.'], ['G1 X0. F10.', 'X1.']), 'equal,equal'));
test('G01 vs G1 equal when normalized', () => eq(types(['G01 X1.'], ['G1 X1.']), 'equal'));
test('G01 vs G1 minor when not normalized', () => eq(types(['G01 X1.'], ['G1 X1.'], { normalizeGMCodes: false }), 'minor'));
test('work offset G54 vs G55', () => eq(types(['G90 G54'], ['G90 G55']), 'workoffset'));
test('missing axis is critical', () => eq(types(['G1 X1. Y1.'], ['G1 X1.']), 'critical'));
test('feed change is critical', () => eq(types(['G1 X1. F10.'], ['G1 X1. F20.']), 'critical'));
test('unknown word (U) change is critical', () => eq(types(['G1 X1. U1.'], ['G1 X1. U2.']), 'critical'));

console.log('Tolerance');
test('within minor -> tolerance', () => eq(types(['G1 X1.0000'], ['G1 X1.0005']), 'tolerance'));
test('between minor and major -> minor', () => eq(types(['G1 X1.000'], ['G1 X1.005']), 'minor'));
test('beyond major -> bigmove, hides with its toolpath', () => {
  const op = diff(['G1 X1.'], ['G1 X1.5']).ops[0];
  eq(op.type, 'bigmove'); eq(!!op.alwaysShow, false);
});
test('beyond major plus feed change still shows through', () => {
  const op = diff(['G1 X1. F10.'], ['G1 X1.5 F20.']).ops[0];
  eq(op.type, 'critical'); eq(op.alwaysShow, true);
});
test('G91 axis change still shows through', () => {
  const op = diff(['G91 G1 X1.'], ['G91 G1 X1.5']).ops[0];
  eq(op.type, 'critical'); eq(op.alwaysShow, true);
});
test('no "coordinate" type reaches the UI', () => {
  const t = types(['G1 X1. Y1. Z1.'], ['G1 X1.0002 Y1.003 Z1.2']);
  eq(/coordinate/.test(t), false);
});

console.log('Comparison rule settings');
test('block delete flagged when not ignored', () => eq(types(['G1 X1.'], ['/G1 X1.']), 'critical'));
test('block delete ignored when set', () => eq(types(['G1 X1.'], ['/G1 X1.'], { ignoreBlockDelete: true }), 'equal'));
test('paren comment change critical by default', () => eq(types(['G0 X1. (A)'], ['G0 X1. (B)']), 'critical'));
test('paren comment ignored when set', () => eq(types(['G0 X1. (A)'], ['G0 X1. (B)'], { ignoreParenComments: true }), 'equal'));
test('semicolon comment ignored by default', () => eq(types(['G0 X1. ;A'], ['G0 X1. ;B']), 'equal'));
test('semicolon comment flagged when not ignored', () => eq(types(['G0 X1. ;A'], ['G0 X1. ;B'], { ignoreSemiComments: false }), 'critical'));
test('comment case ignored by default', () => eq(types(['G0 X1. (abc)'], ['G0 X1. (ABC)']), 'equal'));
test('comment case flagged when not ignored', () => eq(types(['G0 X1. (abc)'], ['G0 X1. (ABC)'], { ignoreCase: false }), 'critical'));
test('comment whitespace ignored by default', () => eq(types(['G0 X1. (A  B)'], ['G0 X1. (A B)']), 'equal'));
test('code whitespace flagged when not ignored', () => eq(types(['G0X1.'], ['G0 X1.'], { ignoreWhitespace: false }), 'minor'));
test('N-number ignored by default', () => eq(types(['N10 G0 X1.'], ['N20 G0 X1.']), 'equal'));
test('N-number minor when not ignored', () => eq(types(['N10 G0 X1.'], ['N20 G0 X1.'], { ignoreLineNumbers: false }), 'minor'));

console.log('One-sided lines (added/removed)');
test('added M-code line must show through', () => {
  const op = diff(['G0 X1.'], ['G0 X1.', 'M0']).ops.find(o => o.type === 'added');
  eq(op.alwaysShow, true);
});
test('added plain move forces show-through', () => {
  const op = diff(['G1 X1. F10.'], ['G1 X1. F10.', 'X2.']).ops.find(o => o.type === 'added');
  eq(!!op.alwaysShow, true);
});
test('added work offset line flagged', () => {
  const op = diff(['G0 X1.'], ['G0 X1.', 'G55']).ops.find(o => o.type === 'added');
  eq(op.workOffset, true);
});

console.log('Toolpath matching and order');
function program(tps) {
  const out = ['%', 'O1000', '(HEADER)', 'G90 G54'];
  for (const tp of tps) {
    out.push('', '(' + tp.name + ')', '(' + tp.op + ')', 'G100 T' + tp.t + ' X0. Y0. S1000 M3');
    for (let i = 0; i < 4; i++) out.push(`G1 X${tp.t}.${i} Y${i}. F100.`);
    out.push('G0 Z1.');
  }
  out.push('M30', '%');
  return out;
}
const A = { name: 'FACE', op: 'FACE1', t: 1 };
const B = { name: 'DRILL', op: 'DRILL1', t: 2 };
const C = { name: 'POCKET', op: 'POCKET1', t: 3 };
const D = { name: 'CHAMFER', op: 'CHAMFER1', t: 4 };

test('extra toolpath on right stays in order', () => {
  const r = diff(program([A, B, D]), program([A, B, C, D]));
  const order = r.tpMatches.map(m => (m.left ? m.left.name : '-') + '/' + (m.right ? m.right.name : '-')).join(' ');
  eq(order, 'FACE1/FACE1 DRILL1/DRILL1 -/POCKET1 CHAMFER1/CHAMFER1 Program End/Program End');
});
test('separator anchors on the comment line', () => {
  const lines = program([A]);
  const tp = DE.segmentIntoToolpaths(lines, lines.map(DE.parseGCodeLine)).find(t => t.type === 'toolpath');
  eq(lines[tp.anchorLine], '(FACE)');
});
test('identical files have no diffs', () => {
  const p = program([A, B, C]);
  eq(diff(p, p).ops.every(o => o.type === 'equal'), true);
});

console.log('Number formats');
test('X.5 vs X.6 is caught', () => eq(types(['G1 X.5'], ['G1 X.6']), 'bigmove'));
test('X-.25 vs X-.35 is caught', () => eq(types(['G1 X-.25'], ['G1 X-.35']), 'bigmove'));
test('F.5 vs F.6 is caught', () => eq(types(['G1 X1. F.5'], ['G1 X1. F.6']), 'critical'));
test('X 1. (space) vs X 2. is caught', () => eq(types(['G1 X 1.'], ['G1 X 2.']), 'bigmove'));
test('X0.5 equals X.5', () => eq(types(['G1 X0.5'], ['G1 X.5']), 'equal'));
test('X+1. equals X1.', () => eq(types(['G1 X+1.'], ['G1 X1.']), 'equal'));

console.log('Macros and expressions');
test('GOTO target change is critical', () => eq(types(['IF [#1 GT 2] GOTO10'], ['IF [#1 GT 2] GOTO20']), 'critical'));
test('GOTO is not read as a program number', () =>
  eq(DE.parseGCodeLine('IF [#1 GT 2] GOTO10').programNumber, null));
test('X[#101+1] vs X[#101+2] is critical', () => eq(types(['G1 X[#101+1]'], ['G1 X[#101+2]']), 'critical'));
test('#101=SIN[30] vs SIN[45] is critical', () => eq(types(['#101=SIN[30]'], ['#101=SIN[45]']), 'critical'));
test('nested bracket comment compared in full', () => eq(types(['G0 X0.', '(A(B)C)'], ['G0 X0.', '(A(B)D)']), 'equal,critical'));

console.log('Line pairing');
test('inserted move lines up exactly', () =>
  eq(types(['G1 X1. F10.', 'X2.', 'X3.'], ['G1 X1. F10.', 'X2.', 'X2.5', 'X3.']), 'equal,equal,added,equal'));
test('unrelated lines are not paired', () =>
  eq(types(['G0 X0.', 'M8', 'G1 X1.'], ['G0 X0.', 'T2', 'G1 X1.']), 'equal,removed,added,equal'));
test('same-kind changed line is paired', () =>
  eq(types(['G0 X0.', 'M8', 'G1 X1.'], ['G0 X0.', 'M9', 'G1 X1.']), 'equal,critical,equal'));

console.log('Big files');
function bigToolpath(n) {
  const L = ['%', 'O1', '', '(SURF)', '(SCALLOP)', 'G100 T1 X0. Y0. S1000 M3', 'G1 Z0. F100.'];
  for (let i = 0; i < n; i++) L.push(`X${(i * 0.01).toFixed(4)} Y${(i % 100 * 0.1).toFixed(4)} Z-.01`);
  L.push('M30', '%');
  return L;
}
test('70,000-line toolpath with one change: fast and found', () => {
  const L = bigToolpath(70000), R = L.slice();
  R[35000] = 'X9.9 Y9.9 Z-1.';
  const t = Date.now();
  const ops = diff(L, R).ops.filter(o => o.type !== 'equal');
  eq(ops.length, 1);
  eq(ops[0].type, 'bigmove');
  if (Date.now() - t > 10000) throw new Error('too slow: ' + (Date.now() - t) + ' ms');
});
test('70,000-line re-post with tiny changes everywhere: all within tolerance', () => {
  const L = bigToolpath(70000);
  const R = L.map(l => l.replace(/^X(\d+\.\d{3})\d/, (m, a) => 'X' + a + '7'));
  const ops = diff(L, R).ops;
  eq(ops.filter(o => o.type !== 'equal' && o.type !== 'tolerance').length, 0);
});

console.log('Toolpath layouts (real files)');
function loadFile(name) {
  const L = fs.readFileSync(path.join(__dirname, '..', 'Examples', name), 'utf8').split(/\r?\n/);
  const P = L.map(DE.parseGCodeLine);
  return { L, P, T: DE.segmentIntoToolpaths(L, P) };
}
const o1268 = loadFile('O1268.NC');
const o1158 = loadFile('O1158.NC.txt');
const tpOnly = f => f.T.filter(t => t.type === 'toolpath');
test('new layout: 13 toolpaths in O1268', () => eq(tpOnly(o1268).length, 13));
test('new layout: names, strategies, tools', () => {
  const t = tpOnly(o1268);
  eq(t[0].name + '|' + t[0].opType + '|T' + t[0].toolNumber, '3D ADAPTIVE ROUGHING1 2|ADAPTIVE|T62');
  eq(t[2].name + '|T' + t[2].toolNumber, '2D CONTOUR5|T76'); // same tool, no G100
  eq(t[7].name + '|' + t[7].opType, 'DRILL3|DRILL');
});
test('new layout: header tool list / tool-setting dividers skipped', () => eq(o1268.T[0].type + ':' + o1268.T[1].startLine, 'preamble:136'));
test('new layout: program end found', () => eq(o1268.T[o1268.T.length - 1].type, 'program_end'));
test('old layout: 6 toolpaths in O1158, op name from 2nd comment', () => {
  const t = tpOnly(o1158);
  eq(t.length, 6);
  eq(t[0].name + '|T' + t[0].toolNumber, 'ROUGH OFF TOP|T51');
});
test('old-layout file matches new-layout file by op name + tool', () => {
  const oldL = ['%', 'O1', 'G90 G54', '', '(JOB - TOOL)', '(FACE)', 'G100 T1 X0. Y0. S1000 M3', 'G1 Z0. F10.', 'G1 X1.', 'M30'];
  const newL = ['%', 'O1', 'G90 G54', '', '(--------------------)', '(JOB - TOOL)', '(FACE)', '(FACE)',
    'G100 T1 X0. Y0. S1000 M3', 'G1 Z0. F10.', 'G1 X1.', 'M30'];
  const r = diff(oldL, newL);
  eq(r.tpMatches.filter(m => m.left && m.right && m.left.type === 'toolpath').length, 1);
});
// v7.2 (name-first) layout: (op name) on its own, then setup lines, then (job - tool) (strategy)
const o1095old = loadFile('O1095_old_post.NC');
const o1095v72 = loadFile('O1095_v7.2_post.NC');
test('old layout still read as before: O1095 old post', () => {
  const t = tpOnly(o1095old);
  eq(t.length + '|' + t[0].layout + '|' + t[0].name + '|T' + t[0].toolNumber, '84|blank-comments|ROUGH 1ST|T14');
});
test('v7.2 layout: 84 toolpaths in O1095 v7.2 post', () => {
  const t = tpOnly(o1095v72);
  eq(t.length + '|' + t[0].layout, '84|name-first');
});
test('v7.2 layout: name, strategy, tool, job/tool', () => {
  const t = tpOnly(o1095v72);
  eq(t[0].name + '|' + t[0].opType + '|T' + t[0].toolNumber, 'ROUGH 1ST|ADAPTIVE|T14');
  eq(t[1].name + '|' + t[1].jobTool, 'FINISH OUTER MOST SIDES|A SIDE  G55 - 0.75 EM 3FL 2.5LOC AL');
  eq(t[5].name + '|T' + t[5].toolNumber + '|' + t[5].g100Line, 'SPOT DRILL OUT BIGGERSIDE HOLES|T5|-1'); // same tool, no G100
});
test('v7.2 layout: same names and tools as the old post, in order', () => {
  const a = tpOnly(o1095old).map(t => t.name + '|T' + t.toolNumber).join(';');
  const b = tpOnly(o1095v72).map(t => t.name + '|T' + t.toolNumber).join(';');
  eq(b, a);
});
test('v7.2 layout: every tool call split, layout reported', () => {
  const i = DE.layoutInfo(o1095v72.T, o1095v72.P);
  eq(i.layout + '|' + i.unsplit + '|' + i.toolCalls, 'name-first|0|39');
});
test('old post vs v7.2 post: every toolpath pairs up, moved header comments not flagged', () => {
  const r = diff(o1095old.L, o1095v72.L);
  eq(r.tpMatches.filter(m => !m.left || !m.right).length, 0);
  const flagged = r.ops.filter(o => o.type !== 'equal' && o.type !== 'ignored' && o.type !== 'tolerance');
  const labelHits = flagged.filter(o => {
    const t = (o.leftIdx >= 0 ? o1095old.L[o.leftIdx] : '') + (o.rightIdx >= 0 ? o1095v72.L[o.rightIdx] : '');
    return /^\((A SIDE|ADAPTIVE|CONTOUR2D|DRILL|FACE)/.test(t.trim());
  });
  eq(labelHits.length, 0);
});
const nf = ['%', 'O1', '(T1 - 1/2 EM - HLDR=X)', '(T2 - 1/4 DRILL - HLDR=Y)', 'G90', '',
  '(POCKET A)', 'G55', 'M442', 'G00 A0. C0.', '(JOB G55 - 1/2 EM)', '(POCKET2D)', 'M01',
  'N10 G100 T1 X0. Y0. Z1. S1000 M3', 'G1 Z-.1 F10.', 'G0 Z1.', '',
  '(DRILL B)', 'G55', '(JOB G55 - 1/4 DRILL)', '(DRILL)', 'N20 G100 T2 X1. Y1. Z1. S2000 M3', 'G81 Z-.5 R.1 F5.', 'G80', 'M30'];
test('v7.2 layout: small file, two toolpaths', () => {
  const P = nf.map(DE.parseGCodeLine);
  const t = DE.segmentIntoToolpaths(nf, P).filter(x => x.type === 'toolpath');
  eq(t.map(x => x.name + '|' + x.opType + '|T' + x.toolNumber).join(';'), 'POCKET A|POCKET2D|T1;DRILL B|DRILL|T2');
});
test('v7.2 layout: lone comment with no (job - tool) after it does not start a toolpath', () => {
  const L = nf.slice(0, 15).concat(['', '(JUST A NOTE)', 'G1 X2.', 'G0 Z1.']).concat(nf.slice(16));
  const P = L.map(DE.parseGCodeLine);
  const t = DE.segmentIntoToolpaths(L, P).filter(x => x.type === 'toolpath');
  eq(t.map(x => x.name).join(';'), 'POCKET A;DRILL B');
});
test('unrecognized layout: tool calls not split are counted', () => {
  const L = ['%', 'O1', 'G90', '', '(JOB - 1/2 EM)', '(POCKET A)', 'N10 G100 T1 X0. Y0. Z1. S1000 M3', 'G1 Z-.1 F10.',
    'G0 Z1.', 'N20 G100 T2 X1. Y1. Z1. S2000 M3', 'G1 Z-.5 F5.', 'M30'];
  const P = L.map(DE.parseGCodeLine);
  eq(DE.layoutInfo(DE.segmentIntoToolpaths(L, P), P).unsplit, 1);
});
test('built-in accepts: clamp-line comment dropped (v7.2) is accepted, M-code still compared', () => {
  const acc = new Set(DE.builtInAccepts().keys());
  const run = (a, b) => DE.computeSemanticDiff(a, b, {
    rules: DEFAULT_RULES, minorThreshold: 0.001, majorThreshold: 0.01, accepts: acc }).ops.map(o => o.type).join(',');
  eq(run(['M442 (UNCLAMP A-AXIS)', 'M445 (CLAMP C-AXIS)'], ['M442', 'M445']), 'accepted,accepted');
  eq(run(['M442'], ['M442 (UNCLAMP A-AXIS)']), 'accepted');
  eq(run(['M442 (UNCLAMP A-AXIS)'], ['M443']), 'critical');
  eq(run(['M442 (UNCLAMP A-AXIS)'], ['M442 (UNCLAMP B-AXIS)']), 'critical');
  eq(run(['M00 (CHECK PART)'], ['M00']), 'critical');
});
test('built-in accepts: O1095 old vs v7.2 leaves no clamp comment flagged', () => {
  const r = DE.computeSemanticDiff(o1095old.L, o1095v72.L, {
    rules: DEFAULT_RULES, minorThreshold: 0.001, majorThreshold: 0.01, accepts: new Set(DE.builtInAccepts().keys()) });
  eq(r.ops.filter(o => o.type === 'critical' && /CLAMP/.test(o1095old.L[o.leftIdx] || '')).length, 0);
  eq(r.ops.filter(o => o.type === 'accepted').length, 228);
});
// Single-comment layout (stock-style posts, modified header). Made-up file from the post code:
// blank, (op name), WCS / workplane / M01, G100. Same-tool toolpath: blank, (op name), moves.
const sc = ['%', 'O1001 (PART)', '(T1 D=0.5 CR=0. - ZMIN=-0.5 - FLAT END MILL)', '(T2 D=0.25 - DRILL)', 'G90 G94 G17 G49 G40 G80',
  'G20', '', '(FACE1)', 'G54', 'G100 T1 X0. Y0. Z1. S5000 M3', 'G1 Z0. F20.', 'X2.', 'G0 Z1.', '',
  '(CONTOUR1)', 'S6000 M3', 'G0 X3. Y0.', 'Z1.', 'G1 Z-.25 F30.', 'Y2.', 'G0 Z1.', 'M9', 'M5', 'G91 G28 Z0.', 'G90', '',
  '(DRILL1)', 'G54', 'M1', 'G100 T2 X1. Y1. Z1. S3000 M3', 'G81 Z-.5 R.1 F10.', 'G80', 'M9', 'M5', 'G91 G28 Z0.', 'M30'];
test('single-comment layout: same-tool toolpath gets its own split and name', () => {
  const P = sc.map(DE.parseGCodeLine);
  const T = DE.segmentIntoToolpaths(sc, P);
  const t = T.filter(x => x.type === 'toolpath');
  eq(t.map(x => x.name + '|T' + x.toolNumber).join(';'), 'FACE1|T1;CONTOUR1|T1;DRILL1|T2');
  eq(t[0].layout + '|' + DE.layoutInfo(T, P).unsplit, 'single-comment|0');
});
test('single-comment layout: lone comment with no moves after it is not a toolpath', () => {
  const L = sc.slice(0, 25).concat(['', '(JUST A NOTE)', 'M0']).concat(sc.slice(25));
  const t = DE.segmentIntoToolpaths(L, L.map(DE.parseGCodeLine)).filter(x => x.type === 'toolpath');
  eq(t.map(x => x.name).join(';'), 'FACE1;CONTOUR1;DRILL1');
});
test('single-comment file pairs with a v7.2 file of the same job by name + tool', () => {
  const v72 = ['%', 'O1001', '(T1 - 1/2 EM - HLDR=X)', '(T2 - 1/4 DRILL - HLDR=Y)', 'G90 G94 G17 G49 G40 G80', 'G20', '',
    '(FACE1)', 'G54', '(JOB G54 - 1/2 EM)', '(FACE)', 'G100 T1 X0. Y0. Z1. S5000 M3', 'G1 Z0. F20.', 'X2.', 'G0 Z1.', '',
    '(CONTOUR1)', '(JOB G54 - 1/2 EM)', '(CONTOUR2D)', 'S6000 M3', 'G0 X3. Y0.', 'Z1.', 'G1 Z-.25 F30.', 'Y2.', 'G0 Z1.',
    'M9', 'M5', 'G91 G28 Z0.', 'G90', '', '(DRILL1)', 'G54', '(JOB G54 - 1/4 DRILL)', '(DRILL)', 'M1',
    'G100 T2 X1. Y1. Z1. S3000 M3', 'G81 Z-.5 R.1 F10.', 'G80', 'M9', 'M5', 'G91 G28 Z0.', 'M30'];
  const r = diff(sc, v72);
  eq(r.leftLayout.layout + '|' + r.rightLayout.layout, 'single-comment|name-first');
  eq(r.tpMatches.filter(m => m.left && m.right && m.left.type === 'toolpath').length, 3);
});
test('canned cycle R graded by tolerance like X/Y/Z', () => {
  eq(types(['G83 X1. Y1. Z-.75 R1.0358 Q.2 F20.'], ['G83 X1. Y1. Z-.75 R1.0359 Q.2 F20.']), 'tolerance');
  eq(types(['G81 X1. Z-.5 R.1 F10.'], ['G81 X1. Z-.5 R.105 F10.']), 'minor');
  eq(types(['G81 X1. Z-.5 R.1 F10.'], ['G81 X1. Z-.5 R.2 F10.']), 'bigmove');
});
test('canned cycle R missing, Q / P change, and G68 R stay critical', () => {
  eq(types(['G81 X1. Z-.5 R.1 F10.'], ['G81 X1. Z-.5 F10.']), 'critical');
  eq(types(['G83 X1. Z-.5 R.1 Q.2 F10.'], ['G83 X1. Z-.5 R.1 Q.2001 F10.']), 'critical');
  eq(types(['G82 X1. Z-.5 R.1 P500 F10.'], ['G82 X1. Z-.5 R.1 P501 F10.']), 'critical');
  eq(types(['G68 X0. Y0. R45.'], ['G68 X0. Y0. R45.0001']), 'critical');
});
test('G54.1 P2 vs P3 is a work offset change',() => eq(types(['G54.1 P2'], ['G54.1 P3']), 'workoffset'));

console.log('Feeds & Speeds');
const feeds1268 = FD.analyzeFile(o1268.P, o1268.T);
const top = (tp, key) => {
  const m = feeds1268.get(tp.id)[key];
  return [...m.entries()].sort((x, y) => y[1] - x[1]).map(e => e[0]).join('/');
};
const t1268 = tpOnly(o1268);
test('RPM from G100', () => eq(top(t1268[1], 'rpm'), '7600'));
test('RPM inherited by same-tool toolpath', () => eq(top(t1268[2], 'rpm'), '7600'));
test('contour: plunge 40, lead-in 12, cut 8.4', () =>
  eq([top(t1268[2], 'plunge'), top(t1268[2], 'leadIn'), top(t1268[2], 'cut')].join(' '), '40 12 8.4'));
test('flat: ramp 12', () => eq(top(t1268[1], 'ramp'), '12'));
test('drill: cycle feed 11.1', () => eq(top(t1268[7], 'cycle'), '11.1'));
test('G41 lead-in / G40 lead-out', () => eq(top(t1268[11], 'leadIn') + ' ' + top(t1268[11], 'cut'), '15.5 10.9'));
function feedsOf(lines) {
  const P = lines.map(DE.parseGCodeLine), T = DE.segmentIntoToolpaths(lines, P);
  const tp = T.find(t => t.type === 'toolpath');
  const r = FD.analyzeFile(P, T).get(tp.id);
  const out = {};
  for (const k of Object.keys(r)) out[k] = [...r[k].keys()].join('/');
  return out;
}
const base = ['%', '', '(----------)', '(J)', '(OP)', '(POCKET)', 'G100 T1 X0. Y0. Z1. S10000 M3'];
test('ramp RPM from lone S line', () => {
  const f = feedsOf(base.concat(['S8000', 'G1 Z-.1 F20.', 'G1 X1. F50.', 'S10000', 'G0 Z1.', 'M30']));
  eq(f.rpm + ' ' + f.rampRpm, '10000 8000');
});
test('helical ramp then cut', () => {
  const f = feedsOf(base.concat(['G0 Z.1', 'G3 X.1 Y0. Z-.05 I.05 F15.', 'G1 X2. F60.', 'G1 Y1.', 'G0 Z1.', 'M30']));
  eq(f.ramp + ' ' + f.cut, '15 60');
});
test('high feed link and retract', () => {
  const f = feedsOf(base.concat(['G0 Z.1', 'G1 Z-.1 F20.', 'G1 X2. F60.', 'G1 X3. Y3. F200.', 'G1 X4. F60.', 'G1 Z.5 F100.', 'G0 Z1.', 'M30']));
  eq(f.plunge + ' ' + f.cut + ' ' + f.highFeed + ' ' + f.retract, '20 60 200 100');
});
test('feed comparison flags a changed cut feed', () => {
  const L = base.concat(['G0 Z.1', 'G1 Z-.1 F20.', 'G1 X2. F60.', 'G0 Z1.', 'M30']);
  const R = L.map(l => l.replace('F60.', 'F65.'));
  const r = diff(L, R);
  const rows = FD.compare({ leftParsed: r.leftParsed, rightParsed: r.rightParsed,
    leftToolpaths: r.leftToolpaths, rightToolpaths: r.rightToolpaths, tpMatches: r.tpMatches });
  eq(rows[0].cells.cut.changed + ' ' + rows[0].cells.plunge.changed, 'true false');
});


console.log('\nAudit fixes');
// Type of the op for a given left line index
function opAt(left, right, leftIdx, rules) {
  const op = diff(left, right, rules).ops.find(o => o.leftIdx === leftIdx);
  return op ? op.type : 'none';
}
function fieldsAt(left, right, leftIdx, rules) {
  const op = diff(left, right, rules).ops.find(o => o.leftIdx === leftIdx);
  return op && op.tokenDiffs ? op.tokenDiffs.map(d => d.field).join(',') : '';
}
test('no decimal: X1 = X1. by default', () => eq(opAt(['G1 X1 Y2.'], ['G1 X1. Y2.'], 0), 'equal'));
test('no decimal: X1 vs X1. critical when setting on', () =>
  eq(opAt(['G1 X1 Y2.'], ['G1 X1. Y2.'], 0, { decimalPointMatters: true }), 'critical'));
test('no decimal: X0 vs X0. never flagged', () =>
  eq(opAt(['G1 X0 Y2.'], ['G1 X0. Y2.'], 0, { decimalPointMatters: true }), 'equal'));
test('no decimal: R in canned cycle checked too', () =>
  eq(fieldsAt(['G81 Z-1. R1 F10.'], ['G81 Z-1. R1. F10.'], 0, { decimalPointMatters: true }), 'decimal-R'));
test('stray character is critical', () => eq(opAt(['G1 X1. Y2.'], ['G1 X1. Y2. *'], 0), 'critical'));
test('mistyped number (X1..5) is critical', () => eq(opAt(['G1 X1.5'], ['G1 X1..5'], 0), 'critical'));
test('same stray % on both sides is equal', () => eq(opAt(['%'], ['%'], 0), 'equal'));
test('G10 offset value change is work offset, no tolerance', () =>
  eq(opAt(['G10 L2 P1 X-10.0005'], ['G10 L2 P1 X-10.'], 0), 'workoffset'));
test('G52 shift change is work offset', () => eq(opAt(['G52 X1.0005'], ['G52 X1.'], 0), 'workoffset'));
test('G92 with axes is work offset', () => eq(opAt(['G92 X0. Y0.'], ['G92 X0. Y.0002'], 0), 'workoffset'));
test('G92 S Q (spindle clamp) is not work offset', () => eq(opAt(['G92 S3000 Q100'], ['G92 S3500 Q100'], 0), 'critical'));
test('added G52 line is marked work offset', () => {
  const op = diff(['G0 X0.', 'G0 X1.'], ['G0 X0.', 'G52 X1.', 'G0 X1.']).ops.find(o => o.type === 'added');
  eq(!!op.workOffset, true);
});
test('incremental G91 move: tiny change is critical', () =>
  eq(opAt(['G91 G1 X.0009 F10.', 'G1 X.0009'], ['G91 G1 X.0009 F10.', 'G1 X0.'], 1), 'critical'));
test('absolute move: tiny change still within tolerance', () =>
  eq(opAt(['G90 G1 X1.0004 F10.'], ['G90 G1 X1. F10.'], 0), 'tolerance'));
test('GOTO label change is critical even with N ignored', () => {
  const L = ['IF[#1 GT 1] GOTO 100', 'G1 X1. F10.', 'N100 M1'];
  const R = ['IF[#1 GT 1] GOTO 100', 'G1 X1. F10.', 'N101 M1'];
  eq(opAt(L, R, 2), 'critical');
});
test('plain N change still ignored', () => eq(opAt(['N10 G1 X1. F10.'], ['N20 G1 X1. F10.'], 0), 'equal'));
test('arc R small change graded by tolerance', () =>
  eq(opAt(['G1 X0. Y0. F10.', 'G2 X1. Y1. R.5'], ['G1 X0. Y0. F10.', 'G2 X1. Y1. R.5004'], 1), 'tolerance'));
test('arc R big change is a big move', () =>
  eq(opAt(['G1 X0. Y0. F10.', 'G2 X1. Y1. R.5'], ['G1 X0. Y0. F10.', 'G2 X1. Y1. R.6'], 1), 'bigmove'));
test('canned cycle R change graded by tolerance (was critical)', () =>
  eq(opAt(['G81 Z-1. R.1 F10.'], ['G81 Z-1. R.1004 F10.'], 0), 'tolerance'));
test('macro number format: #100=5. equals #100=5.0', () => eq(opAt(['#100=5.'], ['#100=5.0'], 0), 'equal'));
test('macro value change still critical', () => eq(opAt(['#100=5.'], ['#100=6.'], 0), 'critical'));
test('redundant Z (same as active) is minor', () =>
  eq(opAt(['G1 Z-.5 F10.', 'G1 X1. Y2.'], ['G1 Z-.5 F10.', 'G1 X1. Y2. Z-.5'], 1), 'minor'));
test('extra Z with different value stays critical', () =>
  eq(opAt(['G1 Z-.5 F10.', 'G1 X1. Y2.'], ['G1 Z-.5 F10.', 'G1 X1. Y2. Z-.6'], 1), 'critical'));
test('redundant F (same as active) is minor', () =>
  eq(opAt(['G1 X0. F10.', 'G1 X1.'], ['G1 X0. F10.', 'G1 X1. F10.'], 1), 'minor'));
test('extra F with new value stays critical', () =>
  eq(opAt(['G1 X0. F10.', 'G1 X1.'], ['G1 X0. F10.', 'G1 X1. F12.'], 1), 'critical'));
test('redundant word after G28 is not trusted', () =>
  eq(opAt(['G0 Z1.', 'G28 G91 Z0.', 'G90 G0 X1.'], ['G0 Z1.', 'G28 G91 Z0.', 'G90 G0 X1. Z1.'], 2), 'critical'));
test('added rapid always shows', () => {
  const op = diff(['G1 X0. F10.', 'G1 X1.'], ['G1 X0. F10.', 'G0 Z-1.', 'G1 X1.']).ops.find(o => o.type === 'added');
  eq(!!op.alwaysShow, true);
});
test('added feed move always shows', () => {
  const op = diff(['G1 X0. F10.', 'G1 X2.'], ['G1 X0. F10.', 'G1 X1.', 'G1 X2.']).ops.find(o => o.type === 'added');
  eq(!!op.alwaysShow, true);
});
test('removed feed move always shows', () => {
  const op = diff(['G1 Z-.5 F20.', 'G1 X1.', 'G1 X2.', 'G1 X3.'], ['G1 Z-.5 F20.', 'G1 X1.', 'G1 X3.']).ops.find(o => o.type === 'removed');
  eq(!!op.alwaysShow, true);
});
test('removed arc always shows', () => {
  const op = diff(['G1 X0. F10.', 'G2 X1. Y1. I1. J0.', 'G1 X2.'], ['G1 X0. F10.', 'G1 X2.']).ops.find(o => o.type === 'removed');
  eq(!!op.alwaysShow, true);
});
test('whole added toolpath moves are not forced to show', () => {
  const tp = (n, t) => ['', '(----------)', '(J - T' + t + ')', '(' + n + ')', '(POCKET)', 'G100 T' + t + ' X0. Y0. Z1. S1000 M3', 'G1 Z-.1 F10.', 'G1 X1.', 'G0 Z1.'];
  const L = ['%', 'O1'].concat(tp('A', 1), ['M30']);
  const R = ['%', 'O1'].concat(tp('A', 1), tp('B', 2), ['M30']);
  const op = diff(L, R).ops.find(o => o.type === 'added' && o.rightLine === 'G1 X1.');
  eq(!!op.alwaysShow, false);
});

console.log('\nArc R vs I/J/K, rotary rollover, moved toolpaths');
const fieldOf = (L, R, i) => { const o = diff(L, R).ops.find(x => x.leftIdx === i); return o.type + ':' + (o.tokenDiffs || []).map(d => d.field).join(','); };
test('same small arc as R vs IJ = within tolerance', () =>
  eq(fieldOf(['G1 X0. Y0. F10.', 'G2 X1. Y1. I1. J0.'], ['G1 X0. Y0. F10.', 'G2 X1. Y1. R1.'], 1), 'tolerance:arcFormat'));
test('R sign picks other side = critical', () =>
  eq(fieldOf(['G1 X0. Y0. F10.', 'G2 X1. Y1. I1. J0.'], ['G1 X0. Y0. F10.', 'G2 X1. Y1. R-1.'], 1), 'critical:arcFormat'));
test('big arc (>180) with R- = within tolerance', () =>
  // G3 CCW from (0,0) to (1,1) around (1,0): 270 deg
  eq(fieldOf(['G1 X0. Y0. F10.', 'G3 X1. Y1. I1. J0.'], ['G1 X0. Y0. F10.', 'G3 X1. Y1. R-1.'], 1), 'tolerance:arcFormat'));
test('radius off by .02 = big move', () =>
  eq(fieldOf(['G1 X0. Y0. F10.', 'G2 X1. Y1. I1. J0.'], ['G1 X0. Y0. F10.', 'G2 X1. Y1. R1.02'], 1), 'bigmove:arcFormat'));
test('unknown start point = critical', () =>
  eq(fieldOf(['G2 X1. Y1. I1. J0. F10.'], ['G2 X1. Y1. R1. F10.'], 0), 'critical:arcFormat'));
test('G18 arc uses X/Z with I/K', () =>
  eq(fieldOf(['G18', 'G1 X0. Z0. F10.', 'G2 X1. Z1. I1. K0.'], ['G18', 'G1 X0. Z0. F10.', 'G2 X1. Z1. R1.'], 2).split(':')[1], 'arcFormat'));
test('arc note says same arc', () => {
  const o = diff(['G1 X0. Y0. F10.', 'G2 X1. Y1. I1. J0.'], ['G1 X0. Y0. F10.', 'G2 X1. Y1. R1.']).ops[1];
  eq(/same arc/.test(o.tokenDiffs[0].note), true);
});
test('rotary one turn apart = critical with note', () => {
  const o = diff(['G0 A359.999'], ['G0 A-0.001']).ops[0];
  eq(o.type + ':' + o.tokenDiffs[0].field + ':' + /rollover/.test(o.tokenDiffs[0].note), 'critical:rotaryWrap-A:true');
});
test('rotary normal change has no rollover note', () => {
  const o = diff(['G0 A10.'], ['G0 A20.']).ops[0];
  eq(o.tokenDiffs[0].field, 'axis-A');
});
const mtp = (n, t, cut) => ['', '(----------)', '(J - T' + t + ')', '(' + n + ')', '(POCKET)', 'G100 T' + t + ' X0. Y0. Z1. S1000 M3', 'G1 Z' + cut + ' F10.', 'G1 X1.', 'G0 Z1.'];
test('swapped toolpaths are tagged as moved, same code', () => {
  const r = diff(['%', 'O1'].concat(mtp('A', 1, '-.1'), mtp('B', 2, '-.2'), ['M30']), ['%', 'O1'].concat(mtp('B', 2, '-.2'), mtp('A', 1, '-.1'), ['M30']));
  const moved = r.leftToolpaths.filter(t => t.movedPeer);
  eq(moved.length + ':' + moved[0].movedDiffs, '1:0');
});
test('moved toolpath with changed code counts the diffs', () => {
  const r = diff(['%', 'O1'].concat(mtp('A', 1, '-.1'), mtp('B', 2, '-.2'), ['M30']), ['%', 'O1'].concat(mtp('B', 2, '-.4'), mtp('A', 1, '-.3'), ['M30']));
  const moved = r.leftToolpaths.find(t => t.movedPeer);
  eq(moved.movedDiffs, 1);
});

console.log('\nG100 and no-decimal');
test('identical G100 after different motion mode = equal', () => {
  const tp = (n, t, last) => ['', '(----------)', '(J - T' + t + ')', '(' + n + ')', '(POCKET)', 'G100 T' + t + ' X0. Y0. Z1. S1000 M3', 'G1 Z-.1 F10.', last];
  const a = tp('A', 1, 'G0 Z1.'), b = tp('B', 2, 'G81 Z-1. R.1 F10.'), c = tp('C', 3, 'G0 Z1.');
  const ops = diff(['%', 'O1'].concat(a, c, ['M30']), ['%', 'O1'].concat(b, c, ['M30'])).ops;
  const g = ops.find(o => o.leftLine === 'G100 T3 X0. Y0. Z1. S1000 M3');
  eq(g.type, 'equal');
});
test('G100 with different explicit motion still critical', () =>
  eq(opAt(['G1 X1. F10.', 'G100 T1 X0. Y0. S1000 M3'], ['G1 X1. F10.', 'G100 T1 G0 X0. Y0. S1000 M3'], 1), 'critical'));
test('G43 Z under G1 vs G0 still critical', () =>
  eq(opAt(['G0 X0.', 'G43 H1 Z1.'], ['G1 X0. F10.', 'G43 H1 Z1.'], 1), 'critical'));
test('no-decimal finder: X1 found, X1. and X0 not', () => {
  const w = p => DE.noDecimalWords(DE.parseGCodeLine(p)).map(t => t.text).join(',');
  eq(w('G1 X1 Y2. Z0 F50'), 'X1');
});
test('X1 vs X1. still equal with setting off (unchanged)', () =>
  eq(opAt(['G1 X1 F10.'], ['G1 X1. F10.'], 0), 'equal'));
test('M05 / M09 lines join the next toolpath (old layout)', () => {
  const lines = ['%', 'O1000', 'G90', '', '(J - T1)', '(OP1)', 'G100 T1 X0. Y0. S1000 M3', 'G1 X1. F10.',
    'M09', 'M05', '', '(J - T2)', '(OP2)', 'G100 T2 X0. Y0. S1000 M3', 'G1 X2. F10.', 'M30'];
  const T = DE.segmentIntoToolpaths(lines, lines.map(DE.parseGCodeLine)).filter(t => t.type === 'toolpath');
  eq(T[1].startLine, 8);
});

console.log('\nComments');
const BODY = ['G0 X0. Y0.', 'G1 Z-.1 F10.'];
test('note in code changed = critical', () => eq(opAt(BODY.concat(['(CHK A)']), BODY.concat(['(CHK B)']), 2), 'critical'));
test('added note always shows', () => {
  const op = diff(BODY.concat(['G1 X1.']), BODY.concat(['(CHANGE FEED HERE)', 'G1 X1.'])).ops.find(o => o.type === 'added');
  eq(!!op.alwaysShow, true);
});
test('inline comment on code line = critical', () => eq(opAt(['G0 X0. (A)'], ['G0 X0. (B)'], 0), 'critical'));
test('top-of-file header comment ignored', () =>
  eq(opAt(['(POSTED 1.1.2026)', 'G0 X0.'], ['(POSTED 2.2.2026)', 'G0 X0.'], 0), 'equal'));
test('header tool line change = critical', () =>
  eq(fieldsAt(['(T1 - ID=A-1 - OOH=0.75)', 'G0 X0.'], ['(T1 - ID=A-1 - OOH=1.0)', 'G0 X0.'], 0), 'toolComment'));
test('tool ID change = critical', () =>
  eq(opAt(['(T1 - ID=A-1 - OOH=0.75)', 'G0 X0.'], ['(T1 - ID=A-2 - OOH=0.75)', 'G0 X0.'], 0), 'critical'));
test('commented-out code paired with live line', () =>
  eq(types(BODY.concat(['G0 Z1.']), BODY.concat(['(G0 Z1.)'])), 'equal,equal,critical'));
test('commented-out code shows field commentedOut', () =>
  eq(fieldsAt(BODY.concat(['G0 Z1.']), BODY.concat(['(G0 Z1.)']), 2), 'commentedOut'));
test('commented-out code with changed value lists the change', () =>
  eq(fieldsAt(BODY.concat(['G0 Z1.']), BODY.concat(['(G0 Z2.)']), 2), 'commentedOut,axis-Z'));
test('added commented-out code always shows', () => {
  const op = diff(BODY.concat(['G1 X1.']), BODY.concat(['(M00)', 'G1 X1.'])).ops.find(o => o.type === 'added');
  eq(!!op.alwaysShow, true);
});
test('plain words are not code: (ADAPTIVE) (CLEAR TLO)', () => {
  const p = DE.parseGCodeLine('(CLEAR TLO)');
  eq(types(BODY.concat(['(ADAPTIVE)']), BODY.concat(['(CLEAR TLO)'])), 'equal,equal,critical');
});
// Divider layout: label comments under the divider are not compared
const tpL = ['%', 'O1000', '(T1 - ID=A-1)', 'G90', '', '(----------)', '(JOB - 1/4 EM)', '(POCKET1)', '(POCKET)',
  'G100 T1 X0. Y0. Z1. S1000 M3', 'G1 Z-.1 F10.', 'G0 Z1.', 'M30'];
test('toolpath label comment change ignored', () => {
  const R = tpL.map(l => l === '(JOB - 1/4 EM)' ? '(JOB - 1/4 EM NEW DESC)' : l);
  eq(opAt(tpL, R, 6), 'equal');
});
test('ignore ( ) setting still turns all off', () =>
  eq(opAt(BODY.concat(['G0 Z1.']), BODY.concat(['(G0 Z1.)']), 2, { ignoreParenComments: true }), 'removed'));
test('real file: O1268 header tool OOH change caught', () => {
  const L = fs.readFileSync(path.join(__dirname, '..', 'Examples', 'O1268.NC'), 'utf8').split(/\r?\n/);
  const R = L.slice(); R[10] = R[10].replace('OOH=0.75', 'OOH=0.80');
  const ops = diff(L, R).ops.filter(o => o.type !== 'equal');
  eq(ops.map(o => o.type + ':' + o.leftIdx).join(','), 'critical:10');
});

console.log('\nFixture and Tool Table');
test('fixture change caught when both files have one', () =>
  eq(opAt(['(PART)', '(FIXTURE = F57)', 'G0 X0.'], ['(PART)', '(FIXTURE = F58)', 'G0 X0.'], 1), 'critical'));
test('fixture missing in one file is not flagged', () => {
  const ops = diff(['(PART)', '(FIXTURE = F57)', '(MACHINE)', 'G0 X0.'], ['(PART)', '(MACHINE)', 'G0 X0.']).ops;
  eq(ops.filter(o => o.alwaysShow).length, 0);
});
test('fixture does not pair with another header comment', () => {
  const ops = diff(['(PART A)', '(FIXTURE = F57)', 'G0 X0.'], ['(PART B)', '(POSTED 1.1)', 'G0 X0.']).ops;
  eq(ops.filter(o => o.alwaysShow).length, 0);
});
test('parse new-layout tool line', () => {
  const t = TL.parseToolComment('T33 - ID=A-176 = 1/8 ENDMILL 3FL .4375LOC UNCOATED - OOH=0.75 - HLDR=NBT30-SK13-90 ER16 EX 2.35OOH 12MM -LC-');
  eq([t.tool, t.id, t.desc, t.ooh, t.holder, t.lc].join('|'), '33|A-176|1/8 ENDMILL 3FL .4375LOC UNCOATED|0.75|NBT30-SK13-90 ER16 EX 2.35OOH 12MM|');
});
test('parse old-layout tool line (PRODID)', () => {
  const t = TL.parseToolComment('T51 - 3/8 ROUGHER EM 7FL 1.0LOC - HLDR=NBT30-SK13C-90 85MM - OOH=1.2 - PRODID=A-61 -LC-72');
  eq([t.tool, t.id, t.desc, t.ooh, t.holder, t.lc].join('|'), '51|A-61|3/8 ROUGHER EM 7FL 1.0LOC|1.2|NBT30-SK13C-90 85MM|72');
});
test('parse multi-part description', () =>
  eq(TL.parseToolComment('T62 - ID=A-182 = 3/8 AXFPS BULL - ROUGHER - OOH=1.28 - HLDR=X -LC-176').desc, '3/8 AXFPS BULL - ROUGHER'));
const o1268L = o1268.L;
function toolRows(L, R) { return TL.compare(diff(L, R)); }
test('O1268 tool table: 6 tools, no changes against itself', () => {
  const t = toolRows(o1268L, o1268L);
  eq(t.rows.length + ' ' + t.rows.filter(r => r.changed).length + ' ' + t.fixture.left, '6 0 F57 100MM RISER - 45487');
});
test('O1268 gauge and usage read', () => {
  const r = toolRows(o1268L, o1268L).rows.find(x => x.tool === 62);
  eq(r.cells.gauge.left + ' ' + (+r.cells.used.left > 0), '5.8865 true');
});
test('OOH change shows in tool table', () => {
  const R = o1268L.slice(); R[10] = R[10].replace('OOH=0.75', 'OOH=0.80');
  const r = toolRows(o1268L, R).rows.find(x => x.tool === 33);
  eq(r.cells.ooh.changed + ' ' + r.cells.id.changed, 'true false');
});
test('OOH 2 = 2.0 not flagged', () => {
  const R = o1268L.slice(); R[9] = R[9].replace('OOH=2 ', 'OOH=2.0 ');
  eq(toolRows(o1268L, R).rows.find(x => x.tool === 32).cells.ooh.changed, false);
});
test('fixture change in tool table', () => {
  const R = o1268L.map(l => l.replace('F57 100MM', 'F58 100MM'));
  eq(toolRows(o1268L, R).fixture.changed, true);
});
const mini = h => ['%', 'O1000'].concat(h, ['G90', '', '(----------)', '(J)', '(OP1)', '(POCKET)',
  'G100 T1 X0. Y0. Z1. G43 H1 D2 S1000 M3', 'G1 Z-.1 F10.', 'G0 Z1.', 'M30']);
test('H/D mismatch, not-listed, never-used warnings', () => {
  const t = toolRows(mini(['(T5 - ID=X)']), mini(['(T5 - ID=X)']));
  const w = t.rows.map(r => 'T' + r.tool + ':' + r.warnings.left.join('/')).join(' ');
  eq(w, 'T1:D2 ≠ T1/not in header list T5:listed, never used');
});
test('value in one file only is not red', () => {
  const t = toolRows(mini(['(T1 - ID=X - OOH=1)']), mini(['(T1 - ID=X)']));
  eq(t.rows[0].cells.ooh.changed + ' ' + t.rows[0].cells.ooh.oneSided, 'false true');
});

console.log('\nMacro variables');
function resolve(lines) {
  const P = lines.map(l => DE.parseGCodeLine(l));
  ctx.MacroEval.resolveFile(P);
  return P;
}
const rv = (lines, i, k) => { const r = resolve(lines)[i].resolved; return r ? r[k] : 'none'; };
test('simple assignment', () => eq(rv(['#101=1.5', 'G1 X#101'], 1, 'X'), 1.5));
test('math and brackets', () => eq(rv(['#1=2.', '#2=[#1*3]+1', 'G1 Z-[#2/2]'], 2, 'Z'), -3.5));
test('functions in degrees', () => eq(rv(['G1 X[SIN[30]*10]'], 0, 'X'), 5));
test('ATAN[a]/[b]', () => eq(rv(['#5=ATAN[1]/[-1]', 'G0 C#5'], 1, 'C'), 135));
test('machine variable is unknown', () => eq(rv(['G1 X#5221'], 0, 'X'), undefined));
test('indirect assignment', () => eq(rv(['#[100+1]=3', 'G0 X#101'], 1, 'X'), 3));
test('loop variable is unknown after the loop', () =>
  eq(rv(['#1=0', 'WHILE[#1LT3]DO1', '#1=#1+1', 'END1', 'G1 X#1'], 4, 'X'), undefined));
test('known GOTO skips lines', () =>
  eq(rv(['#1=1', '#2=1', 'IF[#1EQ1]GOTO10', '#2=5', 'N10 G1 X#2'], 4, 'X'), 1));
test('unknown GOTO makes jumped values unknown', () =>
  eq(rv(['#2=1', 'IF[#9GT1]GOTO10', '#2=5', 'N10 G1 X#2'], 3, 'X'), undefined));
test('block delete assignment is unknown', () => eq(rv(['#2=1', '/ #2=3', 'G1 X#2'], 2, 'X'), undefined));
test('G65 clears common vars, keeps locals', () => {
  const P = resolve(['#1=1', '#100=2', 'G65 P9000', 'G1 X#1 Y#100']);
  eq(P[3].resolved.X + ' ' + P[3].resolved.Y, '1 undefined');
});
test('X#101 vs X1.5 with same value is minor', () =>
  eq(types(['#101=1.5', 'G1 X#101'], ['#101=1.5', 'G1 X1.5']), 'equal,minor'));
test('X#101 vs X1.6 is critical', () =>
  eq(types(['#101=1.5', 'G1 X#101'], ['#101=1.5', 'G1 X1.6']), 'equal,critical'));
test('same text, different value is critical on the move line', () => {
  const d = diff(['#101=1.5', 'G1 X#101'], ['#101=2.5', 'G1 X#101']);
  eq(d.ops.map(o => o.type).join(','), 'critical,critical');
});
test('unknown value vs number stays critical', () =>
  eq(types(['G1 X#5221'], ['G1 X1.5']), 'critical'));

console.log('\nJumps and IF tests');
function resolveA(lines, assume) {
  const P = lines.map(l => DE.parseGCodeLine(l));
  ctx.MacroEval.resolveFile(P, { assume });
  return P;
}
const tl = ['#1=1', 'IF[#11032LT7.3]GOTO20', '#2=5', 'G1 X#2', 'N20 #3000=32', 'G1 Y#1'];
test('GOTO records its target line', () => {
  const P = resolveA(tl);
  eq(P[1].jump.targetLine + ' ' + P[1].jump.conditional + ' ' + P[4].jumpSources.join(','), '4 true 1');
});
test('unknown condition is reported', () => eq(resolveA(tl)[1].cond.value, undefined));
test('test as TRUE: jumped lines skipped, alarm stops', () => {
  const P = resolveA(tl, new Map([[1, { raw: tl[1], value: true }]]));
  eq([P[1].cond.assumed, !!P[2].macroSkipped, !!P[3].macroSkipped, P[4].alarmStop].join(','), 'true,true,true,true');
});
test('test as FALSE: next line runs, value known', () => {
  const P = resolveA(tl, new Map([[1, { raw: tl[1], value: false }]]));
  eq(P[3].resolved.X, 5);
});
test('test ignored when the line text changed', () => {
  const P = resolveA(tl, new Map([[1, { raw: 'something else', value: true }]]));
  eq(P[1].cond.assumed, false);
});
test('no alarm note on a / line without a test', () => {
  const L = ['/ IF[#11032LT7.3]GOTO20', '/ GOTO 30', '/ N20 #3000=32', '/ N30'];
  eq(resolveA(L)[2].alarmStop, undefined);
});
test('line skipped by one GOTO but reached by another is not marked skipped', () => {
  const P = resolveA(['#1=1', 'GOTO 20', 'N10 #1=2', 'N20 G1 X#1', 'GOTO 10']);
  eq(!!P[2].macroSkipped, false);
});
test('plain forward GOTO still skips', () => {
  const P = resolveA(['#1=1', 'GOTO 20', '#1=2', 'N20 G1 X#1']);
  eq(!!P[2].macroSkipped + ' ' + P[3].resolved.X, 'true 1');
});
test('M99 P records its jump', () => {
  const P = resolveA(['N10 G0 X0.', 'M99 P10']);
  eq(P[1].jump.targetLine + ' ' + P[1].jump.kind, '0 m99');
});
test('IF THEN can be tested', () => {
  const L = ['#2=1', 'IF[#5221GT0]THEN#2=7', 'G0 X#2'];
  eq(resolveA(L, new Map([[1, { raw: L[1], value: true }]]))[2].resolved.X, 7);
});

console.log('\nSide-by-side alignment');
// Display row of each line, built the same way the editor draws it
function rowsOf(count, pad, seps, below = {}) {
  const rows = []; let r = 0;
  for (let i = 0; i < count; i++) { r += (pad[i] || 0) + (seps[i] ? 1 + (below[i] || 0) : 0); rows.push(r++); }
  return { rows, total: r + (pad[count] || 0) };
}
function checkAligned(left, right, lseps = {}, rseps = {}, headers = []) {
  const d = diff(left, right);
  const pad = DE.alignRows(d.ops, left.length, right.length, lseps, rseps, headers);
  const L = rowsOf(left.length, pad.left, lseps, pad.leftBelowSep), R = rowsOf(right.length, pad.right, rseps, pad.rightBelowSep);
  for (const o of d.ops) {
    if (o.leftIdx === undefined || o.rightIdx === undefined) continue;
    if (L.rows[o.leftIdx] !== R.rows[o.rightIdx]) throw new Error(`L${o.leftIdx + 1} row ${L.rows[o.leftIdx]} vs R${o.rightIdx + 1} row ${R.rows[o.rightIdx]}`);
  }
  eq(L.total, R.total);
  return { L, R };
}
test('blank lines on one side keep lines aligned', () =>
  checkAligned(['G0 X1.', 'G0 Y1.', 'G0 Z1.'], ['G0 X1.', '', '', '', 'G0 Y1.', '', 'G0 Z1.']));
test('added and removed lines keep lines aligned', () =>
  checkAligned(['G0 X1.', 'M08', 'G0 Y1.', 'G0 Z1.'], ['G0 X1.', 'G0 Y1.', 'M09', 'M05', 'G0 Z1.']));
test('header bar on one side only keeps lines aligned', () =>
  checkAligned(['G0 X1.', 'G0 Y1.'], ['G0 X1.', 'G0 Y1.'], { 1: {} }, {}));
test('header bars line up side by side', () => {
  const { L, R } = checkAligned(['G0 X1.', '', 'M08', 'G0 Y1.'], ['G0 X1.', 'G0 Y1.'], { 3: {} }, { 1: {} }, [[3, 1]]);
  eq(L.rows[3], R.rows[1]);
});
test('header beats a line pair that crosses it', () => {
  const pad = DE.alignRows([{ leftIdx: 0, rightIdx: 3 }], 4, 4, { 2: {} }, { 1: {} }, [[2, 1]]);
  const L = rowsOf(4, pad.left, { 2: {} }), R = rowsOf(4, pad.right, { 1: {} });
  eq(L.rows[2], R.rows[1]);
});
test('gap goes below the header bar when a header line pairs past the other header', () => {
  // Left: header bar on line 0. Right: header bar on line 0 (a divider), then line 1 pairs with left 0.
  const pad = DE.alignRows([{ leftIdx: 0, rightIdx: 1 }, { leftIdx: 1, rightIdx: 2 }], 2, 3, { 0: {} }, { 0: {} }, [[0, 0]]);
  const L = rowsOf(2, pad.left, { 0: {} }, pad.leftBelowSep), R = rowsOf(3, pad.right, { 0: {} }, pad.rightBelowSep);
  eq([L.rows[0], L.rows[1]].join(',') + ' / ' + [R.rows[1], R.rows[2]].join(','), '2,3 / 2,3');
  eq(pad.leftBelowSep[0], 1);
});

console.log('\nOld post vs new post');
// Old post: blank line + comment pair starts a toolpath; setup lines sit above it.
// New post: a (-----) divider starts each toolpath.
const OLD_POST = [
  '(O1 TEST)', '(T25 - FACE MILL - OOH=1.3)', '(T08 - FACE MILL - OOH=1.3)',
  'G90', 'IF [#5024 GT -90.] GOTO 2000', '#153 = 7', 'GOTO3000', 'N2000', '#153 = 8', 'N3000', 'G28 G91 Z0', 'G90',
  '', '(OP61 FACE MILL)', '(ROUGH FACE)', 'G54.1 P#153', 'N10 G100 T25 X1. Y1. G43 Z5. H25 S764 M03',
  'G00 Z1.', 'G01 Y-4. F20.', 'G00 Z5.', 'M09', 'M05', 'G28 G91 Z0', 'G90',
  '', '(OP61 FACE MILL)', '(FINISH FACE)', 'G54.1 P#153', 'N15 G100 T8 X1. Y1. G43 Z5. H8 S900 M03',
  'G00 Z1.', 'G01 Y-4. F15.', 'G00 Z5.', 'M09', 'M05', 'G28 G91 Z0', 'G90', 'M30'
];
const NEW_POST = [
  '(O1 TEST)', '(-----------------------)', '(T25 - FACE MILL - OOH=1.3)', '(T08 - FACE MILL - OOH=1.3)', '(-----------------------)',
  'G90', 'IF [#5024 GT -90.] GOTO 2000', '#153 = 7', 'GOTO3000', 'N2000', '#153 = 8', 'N3000', 'G28 G91 Z0', 'G90', '', '',
  '(-----------------------)', '(OP62 FACE MILL)', '(ROUGH FACE)', '(FACE)', 'G54.1 P#153', 'N10 G100 T25 X1. Y1. G43 Z5. H25 S764 M03',
  'G00 Z1.', 'G01 Y-4. F20.', 'G00 Z5.', 'M09', 'M05', 'G28 G91 Z0', 'G90', '',
  '(-----------------------)', '(OP62 FACE MILL)', '(FINISH FACE)', '(FACE)', 'G54.1 P#153', 'N15 G100 T8 X1. Y1. G43 Z5. H8 S900 M03',
  'G00 Z1.', 'G01 Y-4. F15.', 'G00 Z5.', 'M09', 'M05', 'G28 G91 Z0', 'G90', 'M30'
];
test('layouts are detected as old and new', () => {
  const d = diff(OLD_POST, NEW_POST);
  eq(d.leftToolpaths.find(t => t.type === 'toolpath').layout + ' ' + d.rightToolpaths.find(t => t.type === 'toolpath').layout, 'blank-comments divider');
});
test('setup block above first toolpath matches across posts', () => {
  const d = diff(OLD_POST, NEW_POST);
  const op = d.ops.find(o => o.leftIdx === 4);
  eq(op && op.type + ' ' + op.rightIdx, 'equal 6');
});
test('tool change ending lines match across posts', () => {
  const d = diff(OLD_POST, NEW_POST);
  const bad = d.ops.filter(o => (o.type === 'added' || o.type === 'removed') &&
    /^(M09|M05|G28 G91 Z0)$/.test(o.leftLine || o.rightLine));
  eq(bad.length, 0);
});
test('tool list lines pair by tool number', () => {
  const d = diff(OLD_POST, NEW_POST.map(l => l.replace('OOH=1.3', 'OOH=1.4')));
  const pairs = d.ops.filter(o => o.leftIdx === 1 || o.leftIdx === 2).map(o => o.leftIdx + '-' + o.rightIdx);
  eq(pairs.join(','), '1-2,2-3');
});

test('label comments on one side only are ignored', () => {
  const d = diff(OLD_POST, NEW_POST);
  const flagged = d.ops.filter(o => o.type === 'added' && /^\(/.test(o.rightLine)).map(o => o.rightLine);
  eq(flagged.join(','), '');
  eq(d.ops.filter(o => o.type === 'ignored').length > 0, true);
});
test('note added inside code still shows', () => {
  const d = diff(OLD_POST, NEW_POST.map(l => l === 'G01 Y-4. F20.' ? '(CHANGE FEED HERE)\nG01 Y-4. F20.' : l).join('\n').split('\n'));
  eq(d.ops.some(o => o.type === 'added' && o.rightLine === '(CHANGE FEED HERE)'), true);
});

console.log('\nChange summary');
const sumOf = (L, R, minShift = 0.001) => DE.summarizeChanges(diff(L, R), { minShift });
const tpSum = (L, R) => sumOf(L, R).find(s => s.left && s.left.type === 'toolpath');
const swap = (from, to) => OLD_POST.map(l => l === from ? to : l);
test('unchanged toolpath says no change', () => eq(tpSum(OLD_POST, NEW_POST).tags.join(','), 'no change'));
test('feed change grouped with % change', () => {
  const s = tpSum(OLD_POST, swap('G01 Y-4. F20.', 'G01 Y-4. F40.'));
  eq(s.tags.join(',') + ' ' + s.feeds[0].from + '>' + s.feeds[0].to + ' ' + Math.round(s.feeds[0].pct), 'feeds 20>40 100');
});
test('uniform Z shift is called out once', () => {
  const R = OLD_POST.map(l => l.replace(/Z(\d+\.?\d*)/, (m, v) => 'Z' + (+v - 0.002).toFixed(4)));
  const s = tpSum(OLD_POST, R);
  eq(s.tags.includes('shifted Z') && s.shifts[0].delta === -0.002, true);
  eq(s.other, 0);
});
test('shift below the limit is not a shift', () => {
  const R = OLD_POST.map(l => l.replace(/Z(\d+\.?\d*)/, (m, v) => 'Z' + (+v - 0.0005).toFixed(4)));
  eq(tpSum(OLD_POST, R).shifts.length, 0);
});
test('vertical arc lead-in swapped for a line is tagged lead-in', () => {
  const L = swap('G00 Z1.', 'G00 Z1.\nG19 G03 Y1. Z0.5 K0.01 F20.').join('\n').split('\n');
  const R = swap('G00 Z1.', 'G00 Z1.\nG01 Y1. Z0.49 F20.').join('\n').split('\n');
  eq(tpSum(L, R).tags.includes('lead-in'), true);
});

console.log('\nAccepted changes');
const keysOf = (L, R) => {
  const ks = [];
  for (const o of diff(L, R).ops) for (const d of (o.tokenDiffs || [])) { const k = DE.acceptKey(d); if (k) ks.push(k); }
  return ks;
};
const diffAcc = (L, R, keys) => DE.computeSemanticDiff(L, R, {
  rules: DEFAULT_RULES, minorThreshold: 0.001, majorThreshold: 0.01, accepts: new Set(keys)
});
test('accept key ignores number format (Z.245 = Z0.2450)', () =>
  eq(keysOf(['G0 Z.245'], ['G0 Z.345'])[0], keysOf(['G0 Z0.2450'], ['G0 Z0.3450'])[0]));
test('accepted G54 -> G56 drops out everywhere', () => {
  const L = ['G90 G54 G0 X1.', 'G0 Z1.', 'G90 G54 G0 X2.'], R = ['G90 G56 G0 X1.', 'G0 Z1.', 'G90 G56 G0 X2.'];
  const r = diffAcc(L, R, keysOf(['G54'], ['G56']));
  eq(r.ops.map(o => o.type).join(','), 'accepted,equal,accepted');
  eq(r.ops[0].acceptedType, 'workoffset');
  eq(!!r.ops[0].alwaysShow, false);
});
test('accept is exact: G54 -> G57 still flagged', () =>
  eq(diffAcc(['G54'], ['G57'], keysOf(['G54'], ['G56'])).ops[0].type, 'workoffset'));
test('accept is exact: Z.245 -> Z.346 still flagged', () =>
  eq(diffAcc(['G0 Z.245'], ['G0 Z.346'], keysOf(['G0 Z.245'], ['G0 Z.345'])).ops[0].type, 'bigmove'));
test('accepted Z leaves the feed change on the line critical', () => {
  const op = diffAcc(['G1 Z.245 F10.'], ['G1 Z.345 F20.'], keysOf(['G0 Z.245'], ['G0 Z.345'])).ops[0];
  eq(op.type, 'critical'); eq(op.alwaysShow, true);
});
test('accepted Z with a small X change re-grades by tolerance', () =>
  eq(diffAcc(['G0 X1. Z.245'], ['G0 X1.005 Z.345'], keysOf(['G0 Z.245'], ['G0 Z.345'])).ops[0].type, 'minor'));
test('accept label shows words as written', () =>
  eq(DE.acceptLabel(diff(['G0 Z.245'], ['G0 Z.345']).ops[0].tokenDiffs[0]), 'Z.245 → Z.345'));
test('accepted Z change is not tagged as a shift', () => {
  const L = ['G0 X1. Z.245', 'G0 X2. Z.245', 'G0 X3. Z.245'], R = ['G0 X1. Z.345', 'G0 X2. Z.345', 'G0 X3. Z.345'];
  const r = diffAcc(L, R, keysOf(['G0 Z.245'], ['G0 Z.345']));
  eq(DE.summarizeChanges(r).some(s => s.shifts.length), false);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
