/**
 * G-Code Semantic Diff Engine
 * Token-aware parsing, segmented LCS, modal state fingerprints, and tolerance classification.
 */

const DiffEngine = (() => {

  // =====================================================
  // Token Parser
  // =====================================================

  function parseGCodeLine(line) {
    const result = {
      gCodes: [],
      mCodes: [],
      axes: {},
      arcParams: {},
      rotary: {},
      feed: null,
      spindle: null,
      tool: null,
      hOffset: null,
      dOffset: null,
      comment: null,
      parenComments: [],
      semiComments: [],
      macros: [],
      programNumber: null,
      exprs: {},          // letter -> expression text, e.g. X[#101+1] or X#101
      unparsed: '',       // characters that are not a word, comment or macro (e.g. *, a lone X)
      isMacroStatement: false, // IF/GOTO/WHILE/#1=SIN[..] style line
      lineNumber: null,
      blockDelete: false,
      isBlank: false,
      isCommentOnly: false,
      raw: line,
      tokens: []
    };

    const trimmed = line.trim();
    if (!trimmed) {
      result.isBlank = true;
      return result;
    }

    let pos = 0;
    const src = line;
    const len = src.length;

    // Characters the parser cannot read are kept, so a stray or mistyped
    // character is still compared instead of silently dropped.
    function addUnparsed(at) {
      result.unparsed += src[at].toUpperCase();
      const last = result.tokens[result.tokens.length - 1];
      if (last && last.type === 'unparsed' && last.end === at) {
        last.text += src[at]; last.end = at + 1;
      } else {
        result.tokens.push({ type: 'unparsed', text: src[at], start: at, end: at + 1 });
      }
    }

    // Two letters in a row outside comments means a macro statement
    // (IF, GOTO, WHILE, DO, END, SIN, ...). Normal G-code words are always
    // a single letter followed by a number.
    const codeOnly = src.replace(/\([^)]*\)?/g, ' ').replace(/;.*$/, '');
    const macroMode = /[A-Za-z]{2,}/.test(codeOnly);

    // Block delete may follow leading whitespace
    while (pos < len && /\s/.test(src[pos])) pos++;
    if (src[pos] === '/') {
      result.blockDelete = true;
      result.tokens.push({ type: 'blockDelete', text: '/', start: pos, end: pos + 1 });
      pos++;
    }

    while (pos < len) {
      if (/\s/.test(src[pos])) { pos++; continue; }

      if (src[pos] === '(') {
        // Find the matching ')' (handles nested brackets inside a comment)
        let depth = 0, closePos = len;
        for (let q = pos; q < len; q++) {
          if (src[q] === '(') depth++;
          else if (src[q] === ')' && --depth === 0) { closePos = q + 1; break; }
        }
        const text = src.substring(pos, closePos);
        const inner = text.replace(/^\(/, '').replace(/\)$/, '').trim();
        result.comment = result.comment ? result.comment + ' ' + inner : inner;
        result.parenComments.push(inner);
        result.tokens.push({ type: 'comment', kind: 'paren', text, start: pos, end: closePos });
        pos = closePos;
        continue;
      }

      if (src[pos] === ';') {
        const text = src.substring(pos);
        const inner = text.substring(1).trim();
        result.comment = result.comment ? result.comment + ' ' + inner : inner;
        result.semiComments.push(inner);
        result.tokens.push({ type: 'comment', kind: 'semi', text, start: pos, end: len });
        pos = len;
        continue;
      }

      // Macro statement: after an optional N-number, the rest of the code
      // (up to a comment) is one macro token, compared as text.
      if (macroMode && !(/[nN]/.test(src[pos]) && /\d/.test(src[pos + 1] || '') &&
          !result.tokens.some(t => t.type !== 'blockDelete'))) {
        let q = pos;
        while (q < len && src[q] !== '(' && src[q] !== ';') q++;
        const text = src.substring(pos, q).trimEnd();
        result.isMacroStatement = true;
        result.macros.push(text);
        result.tokens.push({ type: 'macro', text, start: pos, end: pos + text.length });
        pos = q;
        continue;
      }

      // Word with an expression value: X[#101+1], X#101, Z-[#5]
      const exprMatch = src.substring(pos).match(/^([a-zA-Z])\s*(-?\[|-?#\d+)/);
      if (exprMatch && !/[oO]/.test(src[pos])) {
        const letter = exprMatch[1].toUpperCase();
        let q = pos + exprMatch[0].length;
        if (exprMatch[2].endsWith('[')) {
          let depth = 1;
          while (q < len && depth > 0) {
            if (src[q] === '[') depth++;
            else if (src[q] === ']') depth--;
            q++;
          }
        }
        const text = src.substring(pos, q);
        result.exprs[letter] = text.substring(1).replace(/\s+/g, '').toUpperCase();
        result.tokens.push({ type: 'expr', text, param: letter, start: pos, end: q });
        pos = q;
        continue;
      }

      if (src[pos] === '#') {
        const macroMatch = src.substring(pos).match(/^#\d+\s*=?\s*[^A-Z(;]*/i);
        if (macroMatch) {
          const text = macroMatch[0].trimEnd();
          result.macros.push(text);
          result.tokens.push({ type: 'macro', text, start: pos, end: pos + text.length });
          pos += text.length;
          continue;
        }
        const refMatch = src.substring(pos).match(/^#\d+/);
        if (refMatch) {
          result.macros.push(refMatch[0]);
          result.tokens.push({ type: 'macro', text: refMatch[0], start: pos, end: pos + refMatch[0].length });
          pos += refMatch[0].length;
          continue;
        }
        addUnparsed(pos);
        pos++;
        continue;
      }

      if ((src[pos] === 'O' || src[pos] === 'o') && /\d/.test(src[pos + 1] || '')) {
        const m = src.substring(pos).match(/^[oO]\d+/);
        if (m) {
          result.programNumber = parseInt(m[0].substring(1), 10);
          result.tokens.push({ type: 'program', text: m[0], start: pos, end: pos + m[0].length });
          pos += m[0].length;
          continue;
        }
      }

      // Letter + number. Accepts .5  -.25  +1.  and a space after the letter (X 1.)
      const tokenMatch = src.substring(pos).match(/^([a-zA-Z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/);
      if (tokenMatch) {
        const letter = tokenMatch[1].toUpperCase();
        const numStr = tokenMatch[2];
        const num = parseFloat(numStr);
        const text = tokenMatch[0];
        const tStart = pos;
        const tEnd = pos + text.length;
        const noDecimal = !numStr.includes('.');

        switch (letter) {
          case 'N':
            result.lineNumber = text;
            result.tokens.push({ type: 'lineNumber', text, value: num, start: tStart, end: tEnd });
            break;
          case 'G':
            result.gCodes.push(text.toUpperCase());
            result.tokens.push({ type: 'gCode', text, value: num, start: tStart, end: tEnd });
            break;
          case 'M':
            result.mCodes.push(text.toUpperCase());
            result.tokens.push({ type: 'mCode', text, value: num, start: tStart, end: tEnd });
            break;
          case 'X': case 'Y': case 'Z':
            result.axes[letter] = num;
            result.tokens.push({ type: 'axis', text, value: num, axis: letter, start: tStart, end: tEnd, noDecimal });
            break;
          case 'A': case 'B': case 'C':
            result.rotary[letter] = num;
            result.tokens.push({ type: 'rotary', text, value: num, axis: letter, start: tStart, end: tEnd, noDecimal });
            break;
          case 'I': case 'J': case 'K':
            result.arcParams[letter] = num;
            result.tokens.push({ type: 'arcParam', text, value: num, axis: letter, start: tStart, end: tEnd, noDecimal });
            break;
          case 'F':
            result.feed = num;
            result.tokens.push({ type: 'feed', text, value: num, start: tStart, end: tEnd });
            break;
          case 'S':
            result.spindle = num;
            result.tokens.push({ type: 'spindle', text, value: num, start: tStart, end: tEnd });
            break;
          case 'T':
            result.tool = num;
            result.tokens.push({ type: 'tool', text, value: num, start: tStart, end: tEnd });
            break;
          case 'H':
            result.hOffset = num;
            result.tokens.push({ type: 'hOffset', text, value: num, start: tStart, end: tEnd });
            break;
          case 'D':
            result.dOffset = num;
            result.tokens.push({ type: 'dOffset', text, value: num, start: tStart, end: tEnd });
            break;
          case 'R': case 'P': case 'Q': case 'L':
            result.tokens.push({ type: 'param', text, value: num, param: letter, start: tStart, end: tEnd, noDecimal });
            break;
          default:
            result.tokens.push({ type: 'other', text, value: num, param: letter, start: tStart, end: tEnd });
        }
        pos = tEnd;
        continue;
      }

      addUnparsed(pos);
      pos++;
    }

    const nonCommentTokens = result.tokens.filter(t => t.type !== 'comment' && t.type !== 'lineNumber' && t.type !== 'blockDelete');
    result.isCommentOnly = nonCommentTokens.length === 0 && result.comment !== null;

    return result;
  }

  // =====================================================
  // Modal G-Code State Tracking
  // =====================================================

  // Group 1 motion codes: rapid, feed, arcs, and canned cycles (G80 cancels).
  // A bare coordinate line moves according to whichever of these is active.
  const MODAL_MOTION_CODES = new Set([0, 1, 2, 3, 73, 74, 76, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89]);

  /**
   * Track modal G-code state across a file.
   * Returns array of modal G-code strings per line (e.g. "G1").
   */
  function trackModalState(parsedLines) {
    const modalStates = [];
    let currentModal = null;

    for (let i = 0; i < parsedLines.length; i++) {
      const p = parsedLines[i];
      for (const g of p.gCodes) {
        const num = parseFloat(g.replace(/^G/i, ''));
        if (MODAL_MOTION_CODES.has(num)) {
          currentModal = 'G' + num;
        }
      }
      modalStates.push(currentModal);
    }

    return modalStates;
  }

  const POS_LETTERS = ['X', 'Y', 'Z', 'A', 'B', 'C'];
  // After these codes the written value no longer tells where the machine is
  // (homing, machine coords, tool change, offset/rotation change, macro calls).
  const POSITION_RESET_G = new Set([10, 28, 30, 43, 44, 49, 52, 53, 53.1, 65, 66, 68, 68.2, 69, 92, 100]);
  const CANNED_CODES = new Set([73, 74, 76, 81, 82, 83, 84, 85, 86, 87, 88, 89]);

  /**
   * Per-line machine context, taken BEFORE each line runs:
   *   inc[i]  1 when the line moves in incremental mode (G91), else 0
   *   pos[L]  last absolute value written for X/Y/Z/A/B/C (NaN = unknown)
   *   feed    active modal F (NaN = unknown)
   * Used to spot redundant words (same value as already active) and
   * incremental lines (where small errors add up).
   */
  function trackContext(parsedLines, modalStates) {
    const n = parsedLines.length;
    const inc = new Uint8Array(n);
    const pos = {};
    for (const L of POS_LETTERS) pos[L] = new Float64Array(n);
    const feed = new Float64Array(n);
    const plane = new Uint8Array(n);
    let curPlane = 17;
    const cur = {};
    for (const L of POS_LETTERS) cur[L] = NaN;
    let curF = NaN, incremental = false, inverseTime = false;

    for (let i = 0; i < n; i++) {
      const p = parsedLines[i];
      for (const L of POS_LETTERS) pos[L][i] = cur[L];
      feed[i] = curF;

      const nums = p.gCodes.map(codeNum);
      for (const g of nums) if (g === 17 || g === 18 || g === 19) curPlane = g;
      plane[i] = curPlane;
      if (nums.includes(91)) incremental = true;
      if (nums.includes(90)) incremental = false;
      if (nums.includes(93)) inverseTime = true;
      if (nums.includes(94) || nums.includes(95)) inverseTime = false;
      inc[i] = incremental ? 1 : 0;

      const reset = incremental || p.isMacroStatement ||
        nums.some(g => POSITION_RESET_G.has(g) || CANNED_CODES.has(g) || (g >= 54 && g < 60)) ||
        CANNED_CODES.has(codeNum(modalStates[i] || '')) ||
        p.mCodes.some(m => { const v = codeNum(m); return v === 6 || v === 98 || v === 99; });
      for (const L of POS_LETTERS) {
        const v = p.axes[L] ?? p.rotary[L];
        if (reset || p.exprs[L] !== undefined) cur[L] = NaN;
        else if (v !== undefined) cur[L] = v;
      }

      // Feed mode change (G93/G94/G95) changes what F means. In G93 every move needs its own F.
      if (nums.some(g => g === 93 || g === 94 || g === 95)) curF = NaN;
      if (inverseTime || p.exprs.F !== undefined) curF = NaN;
      else if (p.feed !== null) curF = p.feed;
    }
    return { inc, pos, feed, plane };
  }

  /** Context object for one line, as classifyTokens expects it. */
  function lineContext(track, i) {
    if (!track) return null;
    const prev = {};
    for (const L of POS_LETTERS) prev[L] = track.pos[L][i];
    prev.F = track.feed[i];
    return { inc: track.inc[i] === 1, prev, plane: track.plane ? track.plane[i] : 17 };
  }

  // =====================================================
  // Comment roles
  // =====================================================
  //   code   — a commented-out code line, e.g. (G0 Z1.)        -> critical
  //   tool   — tool description line (T33 - ID=... HLDR...)     -> critical
  //   note   — any other comment, incl. comments on code lines -> critical
  //   label  — divider and toolpath label comments             -> ignored
  //   header — comment block at the top of the file (name, date, machine) -> ignored
  //   (label / header lines on one side only become op type 'ignored')
  //   fixture — (FIXTURE = ...) line: critical only when BOTH files have one and they differ
  // Labels and header are covered elsewhere (toolpath name, T words, tool lines).

  const TOOL_COMMENT_RE = /^T\d+\s*-/i;
  const FIXTURE_COMMENT_RE = /^FIXTURE\s*=/i;

  function isFixtureComment(p) {
    return p.isCommentOnly && FIXTURE_COMMENT_RE.test((p.comment || '').trim());
  }
  const STRONG_CODE_TYPES = new Set(['gCode', 'mCode', 'axis', 'rotary', 'tool', 'spindle', 'feed', 'expr']);

  /**
   * If a comment-only line holds G-code, return that code parsed (cached).
   * Respects the ignore-comment rules: an ignored comment is never code.
   */
  function commentedCode(p, rules) {
    if (!p.isCommentOnly) return null;
    const ct = p.tokens.filter(t => t.type === 'comment');
    if (ct.length !== 1) return null;
    if ((ct[0].kind === 'paren' && rules && rules.ignoreParenComments) ||
        (ct[0].kind === 'semi' && rules && rules.ignoreSemiComments)) return null;
    if (p._cc === undefined) {
      const inner = ct[0].kind === 'paren' ? (p.parenComments[0] || '') : (p.semiComments[0] || '');
      const q = parseGCodeLine(inner);
      const words = q.tokens.filter(t => t.type !== 'comment' && t.type !== 'lineNumber' && t.type !== 'blockDelete');
      const macroCode = q.isMacroStatement && /[#\[]/.test(inner);
      const ok = words.length > 0 && !q.unparsed && (q.isMacroStatement ? macroCode :
        words.some(t => STRONG_CODE_TYPES.has(t.type) || (t.type === 'macro' && t.text.startsWith('#'))));
      p._cc = ok ? q : null;
    }
    return p._cc;
  }

  /** Tool number of a tool list comment like "(T02 - 1/8 CHAMFER ...)", else null. */
  function toolCommentNum(p) {
    if (!p.isCommentOnly) return null;
    const m = (p.comment || '').trim().match(/^T(\d+)\s*-/i);
    return m ? parseInt(m[1], 10) : null;
  }

  function commentRole(p, rules) {
    if (!p.isCommentOnly) return 'note';
    if (commentedCode(p, rules)) return 'code';
    if (TOOL_COMMENT_RE.test((p.comment || '').trim())) return 'tool';
    if (isFixtureComment(p)) return 'fixture';
    if (isDivider(p)) return 'label';
    return p.commentRole || 'note';
  }

  /** Set commentRole 'header' / 'label' on comment-only lines. */
  function markCommentRoles(parsedLines, toolpaths) {
    for (let i = 0; i < parsedLines.length; i++) {
      const p = parsedLines[i];
      if (p.isBlank || p.isCommentOnly) { if (p.isCommentOnly) p.commentRole = 'header'; continue; }
      break;
    }
    for (const tp of toolpaths) {
      if (tp.type !== 'toolpath' || tp.anchorLine < 0) continue;
      for (let i = tp.anchorLine; i <= tp.endLine && i < parsedLines.length; i++) {
        const p = parsedLines[i];
        if (p.isBlank) continue;
        if (p.isCommentOnly) { p.commentRole = 'label'; continue; }
        if (isLabelOrMacroOnly(p)) continue; // tool length check block
        break;
      }
      // Header comments that sit below setup lines (name-first layout)
      for (const i of tp.labelLines || []) {
        if (parsedLines[i] && parsedLines[i].isCommentOnly) parsedLines[i].commentRole = 'label';
      }
    }
  }

  /**
   * Mark N-number labels that a GOTO (or M99 Pn) jumps to. These are not
   * just sequence numbers, so they are compared even when N-numbers are ignored.
   */
  function markJumpTargets(parsedLines) {
    const targets = new Set();
    for (const p of parsedLines) {
      for (const m of p.macros) {
        for (const g of m.matchAll(/GOTO\s*(\d+)/gi)) targets.add(parseInt(g[1], 10));
      }
      if (p.mCodes.some(m => codeNum(m) === 99)) {
        const pt = p.tokens.find(t => t.type === 'param' && t.param === 'P');
        if (pt) targets.add(Math.round(pt.value));
      }
    }
    if (targets.size === 0) return;
    for (const p of parsedLines) {
      const nt = p.tokens.find(t => t.type === 'lineNumber');
      if (nt && targets.has(Math.round(nt.value))) p.jumpTarget = true;
    }
  }

  // =====================================================
  // Section Segmentation (comment-based fallback)
  // =====================================================

  function segmentIntoSections(lines, parsedLines) {
    const sections = [];
    let currentSection = null;

    for (let i = 0; i < parsedLines.length; i++) {
      const p = parsedLines[i];
      if (p.isCommentOnly && p.comment && p.comment.length >= 10) {
        if (currentSection) {
          currentSection.endLine = i - 1;
          sections.push(currentSection);
        }
        currentSection = {
          headerText: p.comment,
          headerLine: i,
          startLine: i,
          endLine: lines.length - 1
        };
      }
    }

    if (currentSection) {
      currentSection.endLine = lines.length - 1;
      sections.push(currentSection);
    }

    if (sections.length === 0) {
      sections.push({
        headerText: '',
        headerLine: 0,
        startLine: 0,
        endLine: lines.length - 1
      });
    }

    return sections;
  }

  // =====================================================
  // Toolpath Segmentation (anchor-based, Brother Speedio)
  // =====================================================

  /**
   * Detect toolpath boundaries using comment-pair anchors and G100 lines.
   *
   * Universal pattern (Fusion 360 + Brother Speedio):
   *   blank_line → comment_only_line → comment_only_line
   * This appears for ALL toolpaths (both tool changes and same-tool re-calls).
   *
   * G100 anchors (tool changes only) are associated with the nearest comment-pair.
   * Same-tool re-calls have no G100 — the comment pair is the only marker.
   *
   * Falls back to comment-based segmentation if no comment-pairs found.
   */
  /**
   * Split a file into toolpaths. Several post layouts are known; each has its
   * own detector. Each file is read on its own, so the two files may use
   * different layouts.
   *   divider        — APW M post v8.8.1+, R post v2.1+: (----------) starts each toolpath
   *   blank-comments — older posts: blank, (job - tool), (op name)
   *   name-first     — APW M post v7.2: blank, (op name), setup lines,
   *                    (job - tool), (strategy), G100
   *   single-comment — stock-style posts (Speedio M / R650 "modified header"):
   *                    blank, (op name), setup lines, G100. NOT YET CONFIRMED
   *                    on a real file; only replaces the G100-only fallback.
   * Divider wins when present. Otherwise the layout that starts a toolpath
   * before the most G100 tool calls wins; on a tie the older reading is kept.
   * To add a layout: write a detector that returns toolpath objects (see
   * segmentNameFirst), add it below, and add a real file test.
   */
  function segmentIntoToolpaths(lines, parsedLines) {
    const g100Anchors = findG100Anchors(parsedLines);
    const headerEndLine = findHeaderEnd(parsedLines);

    // Divider layout is unambiguous: use it when found
    const byDivider = segmentByDividers(lines, parsedLines, g100Anchors);
    if (byDivider) return finishToolpaths(byDivider, lines, parsedLines);

    const legacy = segmentLegacy(lines, parsedLines, g100Anchors, headerEndLine);
    const nameFirst = segmentNameFirst(lines, parsedLines, g100Anchors, headerEndLine);
    if (nameFirst) {
      const covL = toolCallCoverage(legacy, g100Anchors).covered;
      const covN = toolCallCoverage(nameFirst, g100Anchors).covered;
      const legacyNamed = legacy.some(t => t.layout === 'blank-comments');
      if (covN > 0 && (legacyNamed ? covN > covL : covN >= covL)) {
        return finishToolpaths(nameFirst, lines, parsedLines);
      }
    }
    // Single-comment layout: only in place of the G100-only fallback, and only
    // when it still starts a toolpath before every tool call.
    if (legacy.some(t => t.layout === 'g100-only')) {
      const single = segmentSingleComment(lines, parsedLines, g100Anchors, headerEndLine);
      if (single && toolCallCoverage(single, g100Anchors).covered >= toolCallCoverage(legacy, g100Anchors).covered) {
        return finishToolpaths(single, lines, parsedLines);
      }
    }
    return legacy;
  }

  /** First line that is not a comment or blank: the end of the file's top comment block. */
  function findHeaderEnd(parsedLines) {
    for (let i = 0; i < parsedLines.length; i++) {
      const p = parsedLines[i];
      if (!p.isBlank && !p.isCommentOnly) return i;
    }
    return 0;
  }

  /** G100 tool call lines (G100 with T and X/Y, S or M03/M04). */
  function findG100Anchors(parsedLines) {
    const g100Anchors = [];
    for (let i = 0; i < parsedLines.length; i++) {
      const p = parsedLines[i];
      if (p.tool === null || !p.gCodes.some(g => codeNum(g) === 100)) continue;
      const hasXY = p.axes.X !== undefined || p.axes.Y !== undefined;
      const hasSpin = p.spindle !== null;
      const hasM03M04 = p.mCodes.some(m => { const n = codeNum(m); return n === 3 || n === 4; });
      if (hasXY || hasSpin || hasM03M04) {
        g100Anchors.push({ lineIndex: i, toolNumber: p.tool, nNumber: p.lineNumber, spindleSpeed: p.spindle });
      }
    }
    return g100Anchors;
  }

  /**
   * How many G100 tool calls have a toolpath start between them and the
   * previous tool call. A layout that misses toolpath starts scores low.
   */
  function toolCallCoverage(toolpaths, g100Anchors) {
    const starts = toolpaths.filter(t => t.type === 'toolpath')
      .map(t => (t.anchorLine >= 0 ? t.anchorLine : t.startLine)).sort((a, b) => a - b);
    let covered = 0, prev = -1, k = 0;
    for (const g of g100Anchors) {
      while (k < starts.length && starts[k] <= prev) k++;
      if (k < starts.length && starts[k] <= g.lineIndex) covered++;
      prev = g.lineIndex;
    }
    return { covered, total: g100Anchors.length, unsplit: g100Anchors.length - covered };
  }

  /** Which layout a toolpath list was read with, and how many tool calls it missed. */
  function layoutInfo(toolpaths, parsedLines) {
    const tp = toolpaths.find(t => t.type === 'toolpath');
    const cov = toolCallCoverage(toolpaths, findG100Anchors(parsedLines));
    return { layout: tp ? (tp.layout || '') : '', unsplit: cov.unsplit, toolCalls: cov.total };
  }

  // Lines that may sit above a toolpath header and still belong to it
  const PREAMBLE_CODES = new Set(['G28', 'G53', 'G90', 'G49', 'G69', 'G54', 'G55', 'G56', 'G57', 'G58', 'G59', 'G53.1', 'G68.2']);
  const PREAMBLE_MCODES = new Set(['M5', 'M9', 'M298', 'M442', 'M443', 'M444', 'M445', 'M495', 'M1', 'M141']);

  /**
   * Walk back from a toolpath's blank line over setup lines (M09 M05 G28 ...),
   * down to maxBack. Stops at cutting moves. Returns the new start line.
   */
  function expandPreamble(parsedLines, blankLine, maxBack) {
    const CUTTING_GCODES = new Set([1, 2, 3]);
    let preambleStart = blankLine;
    for (let i = blankLine - 1; i >= maxBack; i--) {
      const p = parsedLines[i];

      // Stop at cutting moves (G01/G02/G03 with axis values)
      if (p.gCodes.length > 0) {
        const hasCutting = p.gCodes.some(g => {
          const num = parseFloat(g.replace(/^G/i, ''));
          return CUTTING_GCODES.has(num);
        });
        if (hasCutting && Object.keys(p.axes).length > 0) break;
      }

      // Bare coordinate lines under modal cutting = cutting content
      if (p.gCodes.length === 0 && p.mCodes.length === 0 &&
          Object.keys(p.axes).length > 0 && !p.isCommentOnly && !p.isBlank) {
        break;
      }

      // Accept preamble-type lines
      const isPreambleG = p.gCodes.some(g => PREAMBLE_CODES.has(normCode(g)));
      const isPreambleM = p.mCodes.some(m => PREAMBLE_MCODES.has(normCode(m)));
      const isRapid = p.gCodes.some(g => parseFloat(g.replace(/^G/i, '')) === 0);

      if (p.isBlank || p.isCommentOnly || isPreambleG || isPreambleM || isRapid ||
          (p.gCodes.length === 0 && p.mCodes.length === 0 && Object.keys(p.axes).length === 0 && !p.isBlank)) {
        preambleStart = i;
      } else {
        break;
      }
    }
    return preambleStart;
  }

  // ---------- Comment kinds used to read toolpath headers ----------

  const headerText = s => (s || '').toUpperCase().replace(/\s+/g, ' ').trim();

  /** Tool descriptions from the header tool list: "(T14 - 0.75 ROUGH EM - HLDR=...)" -> "0.75 ROUGH EM". */
  function headerToolDescs(parsedLines, headerEndLine) {
    const descs = [];
    for (let i = 0; i < headerEndLine; i++) {
      const p = parsedLines[i];
      if (!p.isCommentOnly) continue;
      const m = (p.comment || '').trim().match(/^T\d+\s*-\s*(.*?)(\s+-\s+|$)/i);
      if (m && m[1].trim().length >= 3) descs.push(headerText(m[1]));
    }
    return descs;
  }

  /**
   * A "(job - tool description)" comment, e.g. "(A SIDE  G55 - 0.75 ROUGH EM)".
   * Found by: ends with " - " + a tool description from the header tool list,
   * or a work offset (G54-G59) before the " - ".
   */
  function isJobToolComment(text, toolDescs) {
    const t = headerText(text);
    if (!/\s-\s/.test(t)) return false;
    if (/\bG5[4-9](\.1)?\b.*\s-\s/.test(t)) return true;
    return toolDescs.some(d => t.endsWith(' - ' + d));
  }

  /** XYZ motion: ends the search for a toolpath's header comments. */
  function isXYZMotion(p) {
    if (p.axes.X === undefined && p.axes.Y === undefined && p.axes.Z === undefined) return false;
    if (p.gCodes.length === 0) return true; // bare move under a modal motion code
    return p.gCodes.some(g => { const n = codeNum(g); return (n >= 0 && n <= 3) || (n >= 73 && n <= 89); });
  }

  /**
   * Name-first layout (APW M post v7.2):
   *   (blank)
   *   (op name)                  <- toolpath header (anchorLine)
   *   G55 / M442 / G00 A0. C0. / G68.2 ... / M443   <- setup, may be absent
   *   (job - tool description)   <- label
   *   (strategy, e.g. CONTOUR2D) <- label
   *   M01 / G100 ...             <- or straight to moves for a same-tool toolpath
   * A start is only accepted when a job/tool comment follows before any XYZ
   * move, G100 or blank line. Returns null when the file does not use this layout.
   */
  function segmentNameFirst(lines, parsedLines, g100Anchors, headerEndLine) {
    const toolDescs = headerToolDescs(parsedLines, headerEndLine);
    const g100Lines = new Set(g100Anchors.map(g => g.lineIndex));
    const found = [];

    for (let i = headerEndLine; i < parsedLines.length - 1; i++) {
      if (!parsedLines[i].isBlank) continue;
      const c = i + 1;
      const p = parsedLines[c];
      if (!p.isCommentOnly || isDivider(p) || isJobToolComment(p.comment, toolDescs)) continue;

      let jt = -1;
      for (let j = c + 1; j < Math.min(parsedLines.length, c + 40); j++) {
        const q = parsedLines[j];
        if (q.isBlank || g100Lines.has(j)) break;
        if (q.isCommentOnly) {
          if (isJobToolComment(q.comment, toolDescs)) { jt = j; break; }
          continue;
        }
        if (isXYZMotion(q)) break;
      }
      if (jt < 0) continue;

      const s = jt + 1;
      const hasStrategy = s < parsedLines.length && parsedLines[s].isCommentOnly &&
        !isDivider(parsedLines[s]) && !isJobToolComment(parsedLines[s].comment, toolDescs);
      found.push({
        blankLine: i, anchorLine: c, name: p.comment || '',
        jobToolLine: jt, jobTool: parsedLines[jt].comment || '',
        strategyLine: hasStrategy ? s : -1, opType: hasStrategy ? (parsedLines[s].comment || '') : ''
      });
      i = hasStrategy ? s : jt;
    }
    if (found.length === 0) return null;

    const toolpaths = [];
    let prevToolNumber = null;
    for (let k = 0; k < found.length; k++) {
      const f = found[k];
      const next = k + 1 < found.length ? found[k + 1].anchorLine : parsedLines.length;
      const g100 = g100Anchors.find(g => g.lineIndex > f.anchorLine && g.lineIndex < next) || null;
      const toolNumber = g100 ? g100.toolNumber : prevToolNumber;
      prevToolNumber = toolNumber;

      const prevEnd = k > 0 ? Math.max(found[k - 1].jobToolLine, found[k - 1].strategyLine) + 1 : headerEndLine;
      const startLine = expandPreamble(parsedLines, f.blankLine, Math.max(prevEnd, f.blankLine - 40));

      toolpaths.push({
        id: toolpaths.length,
        type: 'toolpath',
        name: f.name,
        opType: f.opType,
        jobTool: f.jobTool,
        layout: 'name-first',
        toolNumber,
        nNumber: g100 ? g100.nNumber : null,
        spindleSpeed: g100 ? g100.spindleSpeed : null,
        startLine,
        anchorLine: f.anchorLine,
        g100Line: g100 ? g100.lineIndex : -1,
        // Header comments below the setup lines: not compared (like the name)
        labelLines: f.strategyLine >= 0 ? [f.jobToolLine, f.strategyLine] : [f.jobToolLine],
        endLine: lines.length - 1
      });
    }
    return toolpaths;
  }

  /**
   * Single-comment layout (stock-style Fusion posts, e.g. "Brother Speedio M
   * Series" / "Brother Speedio" R650 with a modified header):
   *   (blank)
   *   (op name)                 <- toolpath header (anchorLine)
   *   G54 / G68.2 / M01 ...     <- setup, may be absent
   *   G100 ...                  <- or straight to moves for a same-tool toolpath
   * A start needs: a blank line, then one comment that is not a tool line,
   * divider, job/tool or commented-out code, then an XYZ move or G100 before
   * the next start. Built from the post code, not yet checked on a real file.
   * Returns null when nothing fits.
   */
  function segmentSingleComment(lines, parsedLines, g100Anchors, headerEndLine) {
    const toolDescs = headerToolDescs(parsedLines, headerEndLine);
    const g100Lines = new Set(g100Anchors.map(g => g.lineIndex));
    const cands = [];
    for (let i = headerEndLine; i < parsedLines.length - 1; i++) {
      if (!parsedLines[i].isBlank) continue;
      const p = parsedLines[i + 1];
      if (!p.isCommentOnly || isDivider(p) || toolCommentNum(p) !== null) continue;
      if (isJobToolComment(p.comment, toolDescs) || commentedCode(p, null)) continue;
      cands.push(i);
    }
    // Keep a start only if moves follow it before the next start
    const found = [];
    for (let k = 0; k < cands.length; k++) {
      const stop = k + 1 < cands.length ? cands[k + 1] : parsedLines.length;
      let moves = false;
      for (let j = cands[k] + 2; j < stop && !moves; j++) {
        moves = g100Lines.has(j) || isXYZMotion(parsedLines[j]);
      }
      if (moves) found.push(cands[k]);
    }
    if (found.length === 0) return null;

    const toolpaths = [];
    let prevToolNumber = null;
    for (let k = 0; k < found.length; k++) {
      const blank = found[k], c = blank + 1;
      const next = k + 1 < found.length ? found[k + 1] : parsedLines.length;
      const g100 = g100Anchors.find(g => g.lineIndex > c && g.lineIndex < next) || null;
      const toolNumber = g100 ? g100.toolNumber : prevToolNumber;
      prevToolNumber = toolNumber;
      const prevEnd = k > 0 ? found[k - 1] + 2 : headerEndLine;
      toolpaths.push({
        id: toolpaths.length,
        type: 'toolpath',
        name: parsedLines[c].comment || '',
        opType: '',
        jobTool: '',
        layout: 'single-comment',
        toolNumber,
        nNumber: g100 ? g100.nNumber : null,
        spindleSpeed: g100 ? g100.spindleSpeed : null,
        startLine: expandPreamble(parsedLines, blank, Math.max(prevEnd, blank - 40)),
        anchorLine: c,
        g100Line: g100 ? g100.lineIndex : -1,
        endLine: lines.length - 1
      });
    }
    return toolpaths;
  }

  /**
   * Older layouts (no divider): blank + 2 comments, else G100 only, else
   * comment sections. Same reading as before the name-first layout was added.
   */
  function segmentLegacy(lines, parsedLines, g100Anchors, headerEndLine) {
    // --- Pass 1: Find comment-pair anchors ---
    // Pattern: blank line followed by 2+ consecutive comment-only lines
    // Skip pairs that are in the program header (before any G/M code)

    const commentAnchors = [];
    for (let i = headerEndLine; i < parsedLines.length - 1; i++) {
      const p = parsedLines[i];
      if (!p.isBlank) continue;

      // Found a blank line — check if next 2+ lines are comment-only
      const nextIdx = i + 1;
      if (nextIdx >= parsedLines.length) continue;
      if (!parsedLines[nextIdx].isCommentOnly) continue;
      if (nextIdx + 1 >= parsedLines.length) continue;
      if (!parsedLines[nextIdx + 1].isCommentOnly) continue;

      // Found: blank → comment → comment. Collect all consecutive comments.
      const comments = [];
      let j = nextIdx;
      while (j < parsedLines.length && parsedLines[j].isCommentOnly) {
        comments.push(parsedLines[j].comment || '');
        j++;
      }

      commentAnchors.push({
        blankLine: i,
        commentStart: nextIdx,
        commentEnd: nextIdx + comments.length - 1,
        comments
      });

      // Skip past this block so we don't double-detect
      i = nextIdx + comments.length - 1;
    }

    // --- No comment-pair anchors found — fall back ---
    if (commentAnchors.length === 0) {
      // If we have G100 anchors but no comment-pairs, use G100-only detection
      if (g100Anchors.length > 0) {
        return buildFromG100Only(lines, parsedLines, g100Anchors);
      }
      // No anchors at all — fall back to comment-based sections
      const sections = segmentIntoSections(lines, parsedLines);
      return sections.map((s, idx) => ({
        id: idx,
        type: 'toolpath',
        name: s.headerText || '',
        opType: '',
        layout: 'sections',
        toolNumber: null,
        nNumber: null,
        spindleSpeed: null,
        startLine: s.startLine,
        anchorLine: -1,
        endLine: s.endLine
      }));
    }

    // --- Pass 3: Associate G100 anchors with comment-pairs ---
    // For each comment-pair, look forward up to 20 lines for a G100 anchor
    const g100Used = new Set();
    const commentG100Map = new Map(); // commentAnchor index → g100Anchor

    for (let c = 0; c < commentAnchors.length; c++) {
      const ca = commentAnchors[c];
      for (const g of g100Anchors) {
        if (g100Used.has(g)) continue;
        if (g.lineIndex > ca.commentEnd && g.lineIndex <= ca.commentEnd + 20) {
          commentG100Map.set(c, g);
          g100Used.add(g);
          break;
        }
      }
    }

    // --- Pass 4: Build toolpath objects ---
    const toolpaths = [];
    let prevToolNumber = null;

    for (let c = 0; c < commentAnchors.length; c++) {
      const ca = commentAnchors[c];
      const g100 = commentG100Map.get(c) || null;

      // Expand backward from the blank line before the comment pair
      const prevEnd = c > 0 ? commentAnchors[c - 1].commentEnd + 1 : headerEndLine;
      const maxBack = Math.max(prevEnd, ca.blankLine - 40);
      const preambleStart = expandPreamble(parsedLines, ca.blankLine, maxBack);

      // Extract metadata
      // Old layout: (job - tool description) (operation name) [more comments]
      const jobTool = ca.comments.length > 1 ? ca.comments[0] : '';
      const name = ca.comments.length > 1 ? ca.comments[1] : (ca.comments[0] || '');
      const opType = ca.comments.length > 2 ? ca.comments[2] : '';
      const toolNumber = g100 ? g100.toolNumber : prevToolNumber;
      const nNumber = g100 ? g100.nNumber : null;
      const spindleSpeed = g100 ? g100.spindleSpeed : null;
      // Separator sits on the visible comment line (toolpath name)
      const anchorLine = ca.commentStart;
      const g100Line = g100 ? g100.lineIndex : -1;

      prevToolNumber = toolNumber;

      toolpaths.push({
        id: toolpaths.length,
        type: 'toolpath',
        name,
        opType,
        jobTool,
        layout: 'blank-comments',
        toolNumber,
        nNumber,
        spindleSpeed,
        startLine: preambleStart,
        anchorLine,
        g100Line,
        endLine: lines.length - 1
      });
    }

    return finishToolpaths(toolpaths, lines, parsedLines);
  }

  function isDivider(p) {
    return p.isCommentOnly && /^-{10,}$/.test((p.comment || '').trim());
  }

  function isMotionLine(p) {
    const hasAxes = Object.keys(p.axes).length + Object.keys(p.rotary).length > 0;
    return p.gCodes.some(g => codeNum(g) === 100) ||
      (hasAxes && p.gCodes.some(g => { const n = codeNum(g); return n >= 0 && n <= 3; }));
  }

  /** Only labels, macro statements, or comments (e.g. the tool length check block). */
  function isLabelOrMacroOnly(p) {
    return p.gCodes.length === 0 && p.mCodes.length === 0 &&
      Object.keys(p.axes).length === 0 && p.tool === null && p.spindle === null;
  }

  /**
   * New layout: every toolpath starts with a divider comment (-----).
   *   (----------)
   *   [tool length check: IF/GOTO lines]
   *   (job - tool description)   <- optional
   *   (operation name)
   *   (strategy, e.g. ADAPTIVE)
   *   G54 / M01 / G100 ...       <- or straight to moves for a same-tool toolpath
   * Dividers in the header tool list and the tool-setting block are skipped:
   * they have an M06 or no motion before the next divider.
   * Returns null when the file does not use this layout.
   */
  function segmentByDividers(lines, parsedLines, g100Anchors) {
    const dividers = [];
    for (let i = 0; i < parsedLines.length; i++) if (isDivider(parsedLines[i])) dividers.push(i);
    if (dividers.length === 0) return null;

    const valid = [];
    for (let k = 0; k < dividers.length; k++) {
      const d = dividers[k];
      const stop = k + 1 < dividers.length ? dividers[k + 1] : parsedLines.length;
      let hasM06 = false, hasMotion = false;
      for (let i = d + 1; i < stop; i++) {
        const p = parsedLines[i];
        if (p.mCodes.some(m => codeNum(m) === 6)) { hasM06 = true; break; }
        if (isMotionLine(p)) hasMotion = true;
      }
      if (!hasM06 && hasMotion) valid.push(d);
    }
    if (valid.length === 0) return null;

    const toolpaths = [];
    let prevToolNumber = null;
    for (let k = 0; k < valid.length; k++) {
      const d = valid[k];
      const next = k + 1 < valid.length ? valid[k + 1] : parsedLines.length;

      // First real code line after the divider (skips the length check block)
      let r = -1;
      for (let i = d + 1; i < next; i++) {
        const p = parsedLines[i];
        if (p.isBlank || p.isCommentOnly || isLabelOrMacroOnly(p)) continue;
        r = i; break;
      }
      // Comment group directly above it
      const group = [];
      for (let i = (r >= 0 ? r : next) - 1; i > d; i--) {
        const p = parsedLines[i];
        if (!p.isCommentOnly || isDivider(p)) break;
        group.unshift(p.comment || '');
      }
      const strategy = group.length >= 2 ? group[group.length - 1] : '';
      const name = group.length >= 2 ? group[group.length - 2] : (group[0] || '');
      const jobTool = group.length >= 3 ? group[group.length - 3] : '';

      const g100 = g100Anchors.find(g => g.lineIndex > d && g.lineIndex < next) || null;
      const toolNumber = g100 ? g100.toolNumber : prevToolNumber;
      prevToolNumber = toolNumber;

      toolpaths.push({
        id: toolpaths.length,
        type: 'toolpath',
        name,
        opType: strategy,
        jobTool,
        layout: 'divider',
        toolNumber,
        nNumber: g100 ? g100.nNumber : null,
        spindleSpeed: g100 ? g100.spindleSpeed : null,
        startLine: d,
        anchorLine: d,
        g100Line: g100 ? g100.lineIndex : -1,
        endLine: lines.length - 1
      });
    }
    return toolpaths;
  }

  /**
   * Shared last step: set end lines, add Program Header and Program End.
   */
  function finishToolpaths(toolpaths, lines, parsedLines) {
    // Adjust endLines
    for (let i = 0; i < toolpaths.length - 1; i++) {
      toolpaths[i].endLine = toolpaths[i + 1].startLine - 1;
    }
    if (toolpaths.length > 0) {
      toolpaths[toolpaths.length - 1].endLine = lines.length - 1;
    }

    // Add program header if first toolpath doesn't start at line 0
    const result = [];
    if (toolpaths.length > 0 && toolpaths[0].startLine > 0) {
      result.push({
        id: 0,
        type: 'preamble',
        name: 'Program Header',
        opType: '',
        toolNumber: null,
        nNumber: null,
        spindleSpeed: null,
        startLine: 0,
        anchorLine: -1,
        endLine: toolpaths[0].startLine - 1
      });
    }

    // Re-number IDs
    for (const tp of toolpaths) {
      tp.id = result.length;
      result.push(tp);
    }

    // Check for program end (M30)
    if (result.length > 0) {
      const lastTp = result[result.length - 1];
      const searchStart = lastTp.anchorLine >= 0 ? lastTp.anchorLine + 1 : lastTp.startLine;
      for (let i = lastTp.endLine; i >= searchStart; i--) {
        const p = parsedLines[i];
        if (p.mCodes.some(m => parseFloat(m.replace(/^M/i, '')) === 30)) {
          let endStart = i;
          for (let j = i - 1; j > searchStart; j--) {
            const pj = parsedLines[j];
            if (pj.isBlank || pj.mCodes.length > 0 ||
                pj.gCodes.some(g => parseFloat(g.replace(/^G/i, '')) === 28 || parseFloat(g.replace(/^G/i, '')) === 53) ||
                (pj.gCodes.some(g => parseFloat(g.replace(/^G/i, '')) === 100) && pj.lineNumber === null) ||
                pj.gCodes.some(g => parseFloat(g.replace(/^G/i, '')) === 90 || parseFloat(g.replace(/^G/i, '')) === 49)) {
              endStart = j;
            } else {
              break;
            }
          }
          lastTp.endLine = endStart - 1;
          result.push({
            id: result.length,
            type: 'program_end',
            name: 'Program End',
            opType: '',
            toolNumber: null,
            nNumber: null,
            spindleSpeed: null,
            startLine: endStart,
            anchorLine: -1,
            endLine: lines.length - 1
          });
          break;
        }
      }
    }

    return result;
  }

  /**
   * Fallback: build toolpath list from G100 anchors only (no comment-pairs found).
   */
  function buildFromG100Only(lines, parsedLines, g100Anchors) {
    const PREAMBLE_CODES = new Set(['G28', 'G53', 'G90', 'G49', 'G69', 'G54', 'G55', 'G56', 'G57', 'G58', 'G59', 'G53.1', 'G68.2']);
    const PREAMBLE_MCODES = new Set(['M5', 'M9', 'M298', 'M442', 'M443', 'M444', 'M445', 'M495', 'M1', 'M141']);
    const CUTTING_GCODES = new Set([1, 2, 3]);
    const toolpaths = [];

    for (let a = 0; a < g100Anchors.length; a++) {
      const anchor = g100Anchors[a];
      let preambleStart = anchor.lineIndex;
      const minLine = a > 0 ? g100Anchors[a - 1].lineIndex + 1 : 0;
      const maxBack = Math.max(minLine, anchor.lineIndex - 40);

      for (let i = anchor.lineIndex - 1; i >= maxBack; i--) {
        const p = parsedLines[i];
        if (p.gCodes.length > 0) {
          const hasCutting = p.gCodes.some(g => CUTTING_GCODES.has(parseFloat(g.replace(/^G/i, ''))));
          if (hasCutting && Object.keys(p.axes).length > 0) break;
        }
        if (p.gCodes.length === 0 && p.mCodes.length === 0 &&
            Object.keys(p.axes).length > 0 && !p.isCommentOnly && !p.isBlank) break;

        const isPreambleG = p.gCodes.some(g => PREAMBLE_CODES.has(normCode(g)));
        const isPreambleM = p.mCodes.some(m => PREAMBLE_MCODES.has(normCode(m)));
        const isRapid = p.gCodes.some(g => parseFloat(g.replace(/^G/i, '')) === 0);

        if (p.isBlank || p.isCommentOnly || isPreambleG || isPreambleM || isRapid ||
            (p.gCodes.length === 0 && p.mCodes.length === 0 && Object.keys(p.axes).length === 0 && !p.isBlank)) {
          preambleStart = i;
        } else break;
      }

      let name = '', opType = '', nameFound = false;
      for (let i = preambleStart; i < anchor.lineIndex; i++) {
        if (parsedLines[i].isCommentOnly && parsedLines[i].comment) {
          if (!nameFound) { name = parsedLines[i].comment; nameFound = true; }
          else if (!opType) { opType = parsedLines[i].comment; }
        }
      }

      toolpaths.push({
        id: toolpaths.length, type: 'toolpath', name, opType, layout: 'g100-only',
        toolNumber: anchor.toolNumber, nNumber: anchor.nNumber,
        spindleSpeed: anchor.spindleSpeed, startLine: preambleStart,
        anchorLine: anchor.lineIndex, endLine: lines.length - 1
      });
    }

    for (let i = 0; i < toolpaths.length - 1; i++) {
      toolpaths[i].endLine = toolpaths[i + 1].startLine - 1;
    }

    const result = [];
    if (toolpaths.length > 0 && toolpaths[0].startLine > 0) {
      result.push({
        id: 0, type: 'preamble', name: 'Program Header', opType: '',
        toolNumber: null, nNumber: null, spindleSpeed: null,
        startLine: 0, anchorLine: -1, endLine: toolpaths[0].startLine - 1
      });
    }
    for (const tp of toolpaths) { tp.id = result.length; result.push(tp); }
    return result;
  }

  // =====================================================
  // Structural Fingerprints for LCS
  // =====================================================

  /**
   * Create a structural fingerprint for LCS matching.
   * Includes modal G-code state and binned coordinate values for bare coordinate lines.
   */
  function fingerprint(parsed, rules, modalG) {
    if (parsed.isBlank) return '__BLANK__';

    const parts = [];

    // G/M codes are always normalized here (G01 == G1) so equivalent lines
    // still pair up. Format-only differences are reported by classifyTokens.
    for (const g of parsed.gCodes) parts.push(normCode(g));
    for (const m of parsed.mCodes) parts.push(normCode(m));

    const hasGM = parsed.gCodes.length > 0 || parsed.mCodes.length > 0;

    // Axis letters present (sorted)
    const axisLetters = Object.keys(parsed.axes).sort().join('');
    const arcLetters = Object.keys(parsed.arcParams).sort().join('');
    const rotaryLetters = Object.keys(parsed.rotary).sort().join('');
    const hasCoords = axisLetters || arcLetters || rotaryLetters;

    // For bare coordinate lines (no G/M codes), prepend modal G-code
    if (!hasGM && hasCoords && modalG) {
      parts.push(modalG);
    }

    if (axisLetters) parts.push(axisLetters);
    if (arcLetters) parts.push(arcLetters);
    if (rotaryLetters) parts.push(rotaryLetters);

    // F/S/T/H/D presence
    if (parsed.feed !== null) parts.push('F');
    if (parsed.spindle !== null) parts.push('S');
    if (parsed.tool !== null) parts.push('T');
    if (parsed.hOffset !== null) parts.push('H');
    if (parsed.dOffset !== null) parts.push('D');
    // Macros and expression words
    if (parsed.macros.length > 0) parts.push('#MACRO');
    const exprLetters = Object.keys(parsed.exprs).sort().join('');
    if (exprLetters) parts.push('[' + exprLetters + ']');
    // Comment-only lines get their (rule-normalized) text for precise matching.
    // Ignored comment types contribute nothing.
    if (parsed.isCommentOnly) {
      const ct = commentText(parsed, rules);
      if (ct) parts.push('(' + ct + ')');
    }

    return parts.join(' ') || '__EMPTY__';
  }

  // =====================================================
  // Token-Level Classification
  // =====================================================

  const FP_EPS = 1e-10;

  /** Strip leading zeros and uppercase: G01 -> G1, m03 -> M3, T05 -> T5. */
  function normCode(c) {
    return c.replace(/^([A-Z])0+(\d)/i, '$1$2').toUpperCase();
  }

  function codeNum(c) {
    return parseFloat(c.replace(/^[A-Z]/i, ''));
  }

  function isMotionCode(c) {
    return MODAL_MOTION_CODES.has(codeNum(c));
  }

  /** Work offsets G54-G59 (G54.1 extended form included). */
  function isWorkOffsetCode(c) {
    const n = codeNum(c);
    return n >= 54 && n < 60;
  }

  function normText(text, rules) {
    let t = text;
    if (rules.ignoreWhitespace) t = t.replace(/\s+/g, '');
    if (rules.ignoreCase) t = t.toLowerCase();
    return t;
  }

  /** Comment text that takes part in comparison, after applying ignore rules. */
  function commentText(parsed, rules) {
    const parts = [];
    if (!rules.ignoreParenComments) parts.push(...parsed.parenComments);
    if (!rules.ignoreSemiComments) parts.push(...parsed.semiComments);
    return normText(parts.join(' '), rules);
  }

  function comparedCommentTokens(parsed, rules) {
    return parsed.tokens.filter(t => t.type === 'comment' &&
      !(t.kind === 'paren' && rules.ignoreParenComments) &&
      !(t.kind === 'semi' && rules.ignoreSemiComments));
  }

  /** Line text with all comments removed (used for case/whitespace format checks). */
  function codePart(parsed) {
    let s = parsed.raw || '';
    const comments = parsed.tokens.filter(t => t.type === 'comment').sort((a, b) => b.start - a.start);
    for (const c of comments) s = s.slice(0, c.start) + s.slice(c.end);
    return s.trim();
  }

  /**
   * ALL rules that decide how serious a line difference is live here.
   * Severities per token diff:
   *   workoffset — G54-G59 change (highest tier, always surfaces)
   *   critical   — anything that can change what the machine does
   *   minor      — format-only differences (shown amber)
   *   coordinate / coordinate-z — numeric value change, graded later by tolerance
   *
   * modalA / modalB are the active motion modes (G0/G1/G2/G3/canned) for each line.
   */
  function classifyTokens(parsedA, parsedB, rules, modalA, modalB, ctxA, ctxB) {
    rules = rules || {};
    const tokenDiffs = [];

    // --- Commented-out code: (G0 Z1.) on one side, live G0 Z1. on the other ---
    const isLive = p => !p.isBlank && !p.isCommentOnly && p.tokens.length > 0;
    const ccA = commentedCode(parsedA, rules), ccB = commentedCode(parsedB, rules);
    if ((ccA && isLive(parsedB)) || (ccB && isLive(parsedA))) {
      const sub = ccA ? classifyTokens(ccA, parsedB, rules) : classifyTokens(parsedA, ccB, rules);
      const cTok = p => p.tokens.filter(t => t.type === 'comment');
      tokenDiffs.push({ field: 'commentedOut', severity: 'critical',
        leftVal: parsedA.raw, rightVal: parsedB.raw,
        leftTokens: ccA ? cTok(parsedA) : [], rightTokens: ccB ? cTok(parsedB) : [] });
      // Also list what differs in the code itself (highlight only on the live side)
      for (const d of sub.tokenDiffs) {
        tokenDiffs.push({ ...d, leftTokens: ccA ? [] : d.leftTokens, rightTokens: ccB ? [] : d.rightTokens });
      }
      return { severity: 'critical', tokenDiffs };
    }
    // Lines that write or shift offsets: values here are offset data, not moves
    const offsetLine = isOffsetSetLine(parsedA) || isOffsetSetLine(parsedB);
    // Incremental (G91): small errors add up line after line, so no tolerance
    const incremental = !!((ctxA && ctxA.inc) || (ctxB && ctxB.inc));
    // A missing word is only "redundant" on a plain move line in absolute mode
    const plainMoves = !offsetLine && !incremental && isPlainMoveLine(parsedA, modalA) && isPlainMoveLine(parsedB, modalB);
    const gTokA = parsedA.tokens.filter(t => t.type === 'gCode');
    const gTokB = parsedB.tokens.filter(t => t.type === 'gCode');

    // --- Motion mode (G0/G1/G2/G3/canned cycles), using modal state ---
    // Rapid vs feed is a crash risk, so any change is critical.
    const movesA = Object.keys(parsedA.axes).length + Object.keys(parsedA.rotary).length + Object.keys(parsedA.arcParams).length > 0;
    const movesB = Object.keys(parsedB.axes).length + Object.keys(parsedB.rotary).length + Object.keys(parsedB.arcParams).length > 0;
    const explicitMotionA = parsedA.gCodes.filter(isMotionCode).map(normCode).join(',');
    const explicitMotionB = parsedB.gCodes.filter(isMotionCode).map(normCode).join(',');
    // Brother G100 does its own positioning: the mode carried in from the line
    // before does not apply, so two G100 lines compare only their own G-codes.
    const g100Both = isG100(parsedA) && isG100(parsedB);
    const motionA = modalA !== undefined && !g100Both ? (modalA || '') : explicitMotionA;
    const motionB = modalB !== undefined && !g100Both ? (modalB || '') : explicitMotionB;
    // Only matters when a line moves or sets the mode itself.
    if ((movesA || movesB || explicitMotionA || explicitMotionB) && motionA !== motionB) {
      tokenDiffs.push({ field: 'motion', severity: 'critical', leftVal: motionA, rightVal: motionB,
        leftTokens: gTokA.filter(t => isMotionCode(t.text)),
        rightTokens: gTokB.filter(t => isMotionCode(t.text)) });
    }

    // --- Non-motion G-codes (set compare) ---
    const nonMotionA = parsedA.gCodes.filter(g => !isMotionCode(g)).map(normCode);
    const nonMotionB = parsedB.gCodes.filter(g => !isMotionCode(g)).map(normCode);
    const setA = new Set(nonMotionA), setB = new Set(nonMotionB);
    const changed = [...setA].filter(g => !setB.has(g)).concat([...setB].filter(g => !setA.has(g)));
    if (changed.length > 0) {
      const changedSet = new Set(changed);
      const woChanged = changed.some(isWorkOffsetCode) ||
        (offsetLine && changed.some(g => OFFSET_SET_CODES.has(codeNum(g))));
      tokenDiffs.push({ field: woChanged ? 'workOffset' : 'gCode',
        severity: woChanged ? 'workoffset' : 'critical',
        leftVal: [...setA].sort().join(','), rightVal: [...setB].sort().join(','),
        leftTokens: gTokA.filter(t => changedSet.has(normCode(t.text))),
        rightTokens: gTokB.filter(t => changedSet.has(normCode(t.text))) });
    }

    // --- M-codes ---
    const mA = parsedA.mCodes.map(normCode).sort().join(',');
    const mB = parsedB.mCodes.map(normCode).sort().join(',');
    if (mA !== mB) {
      tokenDiffs.push({ field: 'mCode', severity: 'critical', leftVal: mA, rightVal: mB,
        leftTokens: parsedA.tokens.filter(t => t.type === 'mCode'),
        rightTokens: parsedB.tokens.filter(t => t.type === 'mCode') });
    }

    // Letters written as an expression (X#101, X[#1+2]) on either side are
    // compared once, in the expression section below, using resolved values.
    const exprLetters = new Set([...Object.keys(parsedA.exprs), ...Object.keys(parsedB.exprs)]);

    // --- Tool, offsets, spindle, feed ---
    if (!exprLetters.has('T')) compareField(parsedA, parsedB, 'tool', 'critical', tokenDiffs);
    if (!exprLetters.has('H')) compareField(parsedA, parsedB, 'hOffset', 'critical', tokenDiffs);
    if (!exprLetters.has('D')) compareField(parsedA, parsedB, 'dOffset', 'critical', tokenDiffs);
    if (!exprLetters.has('S')) compareField(parsedA, parsedB, 'spindle', 'critical', tokenDiffs);
    if (exprLetters.has('F')) {
      // handled with expressions
    } else if (parsedA.feed === null && parsedB.feed !== null && sameAsActive(ctxA, 'F', parsedB.feed)) {
      tokenDiffs.push(redundantDiff('F', 'feed', parsedA, parsedB));
    } else if (parsedB.feed === null && parsedA.feed !== null && sameAsActive(ctxB, 'F', parsedA.feed)) {
      tokenDiffs.push(redundantDiff('F', 'feed', parsedA, parsedB));
    } else {
      compareField(parsedA, parsedB, 'feed', 'critical', tokenDiffs);
    }

    // --- Same arc written as R on one side and I/J/K on the other ---
    const arcFmt = (!offsetLine && !incremental) ? arcFormatDiff(parsedA, parsedB, motionA, motionB, ctxA, ctxB) : null;
    if (arcFmt) tokenDiffs.push(arcFmt);

    // --- Axes. Value change -> graded by tolerance. Missing on one side -> critical. ---
    for (const axis of ['X', 'Y', 'Z', 'A', 'B', 'C']) {
      if (exprLetters.has(axis)) continue;
      const va = parsedA.axes[axis] ?? parsedA.rotary[axis] ?? null;
      const vb = parsedB.axes[axis] ?? parsedB.rotary[axis] ?? null;
      if (va === null && vb === null) continue;
      if (va === null || vb === null || Math.abs(va - vb) > FP_EPS) {
        const missing = va === null || vb === null;
        const tType = (axis === 'A' || axis === 'B' || axis === 'C') ? 'rotary' : 'axis';
        // Word written on one side only, but equal to the value already active on the other
        if (missing && plainMoves &&
            ((va === null && sameAsActive(ctxA, axis, vb)) || (vb === null && sameAsActive(ctxB, axis, va)))) {
          tokenDiffs.push(redundantDiff(axis, tType, parsedA, parsedB));
          continue;
        }
        let sev = missing ? 'critical' : (axis === 'Z' ? 'coordinate-z' : 'coordinate');
        if (offsetLine) sev = 'workoffset';
        else if (incremental) sev = 'critical';
        const delta = missing ? null : Math.abs(va - vb);
        // Rotary: same angle one full turn apart (A359.999 vs A-0.001). Still red:
        // with rollover off the table turns the long way, but say why.
        let note;
        if (!missing && tType === 'rotary' && !offsetLine) {
          const wrap = Math.abs(((va - vb) % 360 + 540) % 360 - 180);
          if (delta >= 180 && wrap < 0.01) {
            sev = 'critical';
            note = axis + ' same angle \u00B1360\u00B0: check rollover / turn direction';
          }
        }
        tokenDiffs.push({ field: note ? 'rotaryWrap-' + axis : 'axis-' + axis, severity: sev, note,
          leftVal: va, rightVal: vb, delta, incremental: incremental && !offsetLine && !missing,
          leftTokens: parsedA.tokens.filter(t => (t.type === tType) && t.axis === axis),
          rightTokens: parsedB.tokens.filter(t => (t.type === tType) && t.axis === axis) });
      }
    }

    // --- Arc params ---
    for (const p of ['I', 'J', 'K']) {
      if (exprLetters.has(p) || arcFmt) continue;
      const va = parsedA.arcParams[p] ?? null;
      const vb = parsedB.arcParams[p] ?? null;
      if (va === null && vb === null) continue;
      if (va === null || vb === null || Math.abs(va - vb) > FP_EPS) {
        const missing = va === null || vb === null;
        const delta = missing ? null : Math.abs(va - vb);
        tokenDiffs.push({ field: 'arc-' + p, severity: missing ? 'critical' : 'coordinate',
          leftVal: va, rightVal: vb, delta,
          leftTokens: parsedA.tokens.filter(t => t.type === 'arcParam' && t.axis === p),
          rightTokens: parsedB.tokens.filter(t => t.type === 'arcParam' && t.axis === p) });
      }
    }

    // --- Comments (respecting ignore rules) ---
    const cA = commentText(parsedA, rules);
    const cB = commentText(parsedB, rules);
    // Only sides that have a compared comment decide the role
    const roles = [];
    if (cA) roles.push(commentRole(parsedA, rules));
    if (cB) roles.push(commentRole(parsedB, rules));
    // A fixture line counts only against another fixture line (older files have none)
    const fixtureBoth = roles.length === 2 && roles[0] === 'fixture' && roles[1] === 'fixture';
    const ignorable = roles.length > 0 && !fixtureBoth &&
      roles.every(r => r === 'label' || r === 'header' || r === 'fixture');
    if (cA !== cB && !ignorable) {
      const field = roles.includes('code') ? 'commentedCode' : roles.includes('tool') ? 'toolComment' :
        fixtureBoth ? 'fixture' : 'comment';
      tokenDiffs.push({ field, severity: 'critical',
        leftVal: parsedA.comment, rightVal: parsedB.comment,
        leftTokens: comparedCommentTokens(parsedA, rules),
        rightTokens: comparedCommentTokens(parsedB, rules) });
    }

    // --- Macros ---
    // Numbers inside macros are compared as numbers: #100=5. equals #100=5.0
    const macroA = normText(normMacroNumbers(parsedA.macros.join('|')), { ...rules, ignoreCase: true });
    const macroB = normText(normMacroNumbers(parsedB.macros.join('|')), { ...rules, ignoreCase: true });
    if (macroA !== macroB) {
      tokenDiffs.push({ field: 'macro', severity: 'critical',
        leftVal: parsedA.macros.join('|'), rightVal: parsedB.macros.join('|'),
        leftTokens: parsedA.tokens.filter(t => t.type === 'macro'),
        rightTokens: parsedB.tokens.filter(t => t.type === 'macro') });
    }

    // G54.1 Pn: the P word picks the work offset. On G10/G52/G92 lines, P/L/R are offset data.
    const extWO = parsedA.gCodes.some(g => codeNum(g) === 54.1) || parsedB.gCodes.some(g => codeNum(g) === 54.1);
    // R on an arc (G2/G3 both sides) is geometry, graded by tolerance like I/J/K.
    // R in a canned cycle (G73-G89 both sides) is the retract plane height,
    // graded by tolerance like Z. R written on one side only stays critical.
    const ARC = new Set(['G2', 'G3']);
    const arcBoth = ARC.has(normCode(motionA || '')) && ARC.has(normCode(motionB || ''));
    const isCycle = m => { const n = codeNum(m || ''); return n >= 73 && n <= 89 && n !== 80; };
    const cycleBoth = isCycle(motionA) && isCycle(motionB);

    // --- Params (R, P, Q, L) and unrecognized words (U, V, W, E ...) ---
    for (const ttype of ['param', 'other']) {
      const tA = parsedA.tokens.filter(t => t.type === ttype);
      const tB = parsedB.tokens.filter(t => t.type === ttype);
      const mapA = {}, mapB = {};
      for (const t of tA) mapA[t.param] = t.value;
      for (const t of tB) mapB[t.param] = t.value;
      const keys = new Set([...Object.keys(mapA), ...Object.keys(mapB)]);
      for (const k of keys) {
        if (exprLetters.has(k)) continue;
        if (arcFmt && k === 'R') continue;
        const va = mapA[k], vb = mapB[k];
        if (va === undefined || vb === undefined || Math.abs(va - vb) > FP_EPS) {
          const wo = (extWO && k === 'P') || (offsetLine && ttype === 'param');
          const arcR = !wo && arcBoth && ttype === 'param' && k === 'R' && va !== undefined && vb !== undefined;
          const cycleR = !wo && cycleBoth && ttype === 'param' && k === 'R' && va !== undefined && vb !== undefined;
          tokenDiffs.push({ field: wo ? 'workOffset' : ttype + '-' + k,
            severity: wo ? 'workoffset' : (arcR || cycleR ? 'coordinate' : 'critical'),
            leftVal: va, rightVal: vb, delta: arcR || cycleR ? Math.abs(va - vb) : undefined,
            leftTokens: tA.filter(t => t.param === k),
            rightTokens: tB.filter(t => t.param === k) });
        }
      }
    }

    // --- Expression words: X[#101+1], X#101 ---
    // Compared as text, plus the value worked out from the #variables
    // (MacroEval). Same text but a different value -> critical. Different
    // text but the same known value (X#101 vs X1.5 with #101 = 1.5) -> minor.
    for (const k of exprLetters) {
      const wo = extWO && k === 'P'; // G54.1 P#153 (pallet work offset)
      const tokA = wordTokens(parsedA, k), tokB = wordTokens(parsedB, k);
      const va = wordValue(parsedA, k), vb = wordValue(parsedB, k);
      const known = typeof va === 'number' && typeof vb === 'number';
      if (parsedA.exprs[k] === parsedB.exprs[k]) {
        if (known && Math.abs(va - vb) > FP_EPS) {
          tokenDiffs.push({ field: wo ? 'workOffset' : 'exprValue-' + k, severity: wo ? 'workoffset' : 'critical',
            leftVal: va, rightVal: vb, leftTokens: tokA, rightTokens: tokB });
        }
        continue;
      }
      const same = known && Math.abs(va - vb) <= FP_EPS;
      tokenDiffs.push({ field: wo ? 'workOffset' : (same ? 'exprSame-' : 'expr-') + k,
        severity: wo ? 'workoffset' : (same ? 'minor' : 'critical'),
        leftVal: parsedA.exprs[k] ?? (tokA[0] && tokA[0].text), rightVal: parsedB.exprs[k] ?? (tokB[0] && tokB[0].text),
        leftValue: va, rightValue: vb, leftTokens: tokA, rightTokens: tokB });
    }

    // --- Characters the parser could not read (stray or mistyped) ---
    if (parsedA.unparsed !== parsedB.unparsed) {
      tokenDiffs.push({ field: 'unparsed', severity: 'critical',
        leftVal: parsedA.unparsed, rightVal: parsedB.unparsed,
        leftTokens: parsedA.tokens.filter(t => t.type === 'unparsed'),
        rightTokens: parsedB.tokens.filter(t => t.type === 'unparsed') });
    }

    // --- No decimal point (setting): on many controls X1 = 0.0001", X1. = 1" ---
    if (rules.decimalPointMatters) {
      for (const L of DECIMAL_LETTERS) {
        const ta = parsedA.tokens.find(t => t.noDecimal !== undefined && (t.axis === L || t.param === L));
        const tb = parsedB.tokens.find(t => t.noDecimal !== undefined && (t.axis === L || t.param === L));
        if (!ta || !tb || ta.noDecimal === tb.noDecimal) continue;
        if (ta.value === 0 && tb.value === 0) continue; // X0 = X0. on every control
        tokenDiffs.push({ field: 'decimal-' + L, severity: 'critical',
          leftVal: ta.text, rightVal: tb.text, leftTokens: [ta], rightTokens: [tb] });
      }
    }

    // --- Block delete: a "/" switches the whole line on/off at the control ---
    if (!rules.ignoreBlockDelete && parsedA.blockDelete !== parsedB.blockDelete) {
      tokenDiffs.push({ field: 'blockDelete', severity: 'critical',
        leftVal: parsedA.blockDelete, rightVal: parsedB.blockDelete,
        leftTokens: parsedA.tokens.filter(t => t.type === 'blockDelete'),
        rightTokens: parsedB.tokens.filter(t => t.type === 'blockDelete') });
    }

    // --- GOTO / M99 P jump labels: always compared, a wrong label breaks the jump ---
    const jump = parsedA.jumpTarget || parsedB.jumpTarget;
    const nVal = p => { const t = p.tokens.find(x => x.type === 'lineNumber'); return t ? Math.round(t.value) : null; };
    if (jump && nVal(parsedA) !== nVal(parsedB)) {
      tokenDiffs.push({ field: 'jumpLabel', severity: 'critical',
        leftVal: parsedA.lineNumber, rightVal: parsedB.lineNumber,
        leftTokens: parsedA.tokens.filter(t => t.type === 'lineNumber'),
        rightTokens: parsedB.tokens.filter(t => t.type === 'lineNumber') });
    }
    // --- N-numbers (format only) ---
    else if (!rules.ignoreLineNumbers && (parsedA.lineNumber || '').toUpperCase() !== (parsedB.lineNumber || '').toUpperCase()) {
      tokenDiffs.push({ field: 'lineNumber', severity: 'minor',
        leftVal: parsedA.lineNumber, rightVal: parsedB.lineNumber,
        leftTokens: parsedA.tokens.filter(t => t.type === 'lineNumber'),
        rightTokens: parsedB.tokens.filter(t => t.type === 'lineNumber') });
    }

    // --- Program number (O-number) ---
    if (parsedA.programNumber !== parsedB.programNumber) {
      tokenDiffs.push({ field: 'program', severity: 'minor',
        leftVal: parsedA.programNumber, rightVal: parsedB.programNumber,
        leftTokens: parsedA.tokens.filter(t => t.type === 'program'),
        rightTokens: parsedB.tokens.filter(t => t.type === 'program') });
    }

    // --- Format-only differences (only checked when nothing else differs) ---
    if (tokenDiffs.length === 0) {
      const codeA = codePart(parsedA), codeB = codePart(parsedB);
      if (codeA !== codeB) {
        const strip = s => s.replace(/\s+/g, '');
        let fmt = null;
        if (!rules.normalizeGMCodes) {
          const rawGM = p => p.tokens.filter(t => t.type === 'gCode' || t.type === 'mCode').map(t => t.text.toUpperCase()).sort().join(',');
          if (rawGM(parsedA) !== rawGM(parsedB)) fmt = 'gmFormat';
        }
        if (!fmt && !rules.ignoreCase && strip(codeA) !== strip(codeB) && strip(codeA).toUpperCase() === strip(codeB).toUpperCase()) fmt = 'case';
        if (!fmt && !rules.ignoreWhitespace && strip(codeA) === strip(codeB)) fmt = 'whitespace';
        if (fmt) {
          tokenDiffs.push({ field: fmt, severity: 'minor', leftVal: codeA, rightVal: codeB,
            leftTokens: [], rightTokens: [] });
        }
      }
    }

    return { severity: lineSeverity(tokenDiffs), tokenDiffs };
  }

  /** Overall line severity: workoffset > critical > coordinate-z > coordinate > minor. */
  function lineSeverity(tokenDiffs) {
    if (tokenDiffs.length === 0) return 'equal';
    const has = sev => tokenDiffs.some(d => d.severity === sev);
    if (has('workoffset')) return 'workoffset';
    if (has('critical')) return 'critical';
    if (has('coordinate-z')) return 'coordinate-z';
    if (has('coordinate')) return 'coordinate';
    return 'minor';
  }

  // =====================================================
  // Accepted changes ("find and accept")
  // =====================================================

  /** A word as compared: letter + number in one form (Z.245 = Z0.2450, G01 = G1). */
  function acceptWord(t) {
    const txt = String(t.text).replace(/\s+/g, '').toUpperCase();
    const m = /^([A-Z])([+-]?(?:\d+\.?\d*|\.\d+))$/.exec(txt);
    return m ? m[1] + String(parseFloat(m[2])) : txt;
  }

  /**
   * Exact old -> new key for one token diff, e.g. "workOffset|G54>G56" or
   * "axis-Z|Z0.245>Z0.345". null when the diff has no words to match on.
   */
  function acceptKey(d) {
    const L = (d.leftTokens || []).map(acceptWord);
    const R = (d.rightTokens || []).map(acceptWord);
    if (!L.length && !R.length) return null;
    return d.field + '|' + L.join(' ') + '>' + R.join(' ');
  }

  /**
   * Built-in accepts: known post differences that are not worth flagging.
   * APW M post v7.2 drops the comments on the A/C clamp lines
   * ("M442 (UNCLAMP A-AXIS)" -> "M442"). Only that comment, added or removed,
   * is accepted; the M-code is still compared. Returns acceptKey -> label.
   */
  const BUILT_IN_ACCEPT_COMMENTS = ['UNCLAMP A-AXIS', 'UNCLAMP C-AXIS', 'CLAMP A-AXIS', 'CLAMP C-AXIS'];
  function builtInAccepts() {
    const m = new Map();
    for (const c of BUILT_IN_ACCEPT_COMMENTS) {
      const w = ('(' + c + ')').replace(/\s+/g, '').toUpperCase();
      m.set('comment|' + w + '>', '(' + c + ') \u2192 (none)');
      m.set('comment|>' + w, '(none) \u2192 (' + c + ')');
    }
    return m;
  }

  /** Readable label for an accept rule, as written in the files: "G54 -> G56". */
  function acceptLabel(d) {
    const w = toks => (toks && toks.length) ? toks.map(t => String(t.text).trim()).join(' ') : '(none)';
    return w(d.leftTokens) + ' \u2192 ' + w(d.rightTokens);
  }

  /**
   * Mark token diffs the user accepted (exact old -> new match, whole file)
   * and re-grade each line from what is left. A line with nothing left becomes
   * 'accepted' (acceptedType keeps what it was). Only paired lines; added /
   * removed lines are never accepted.
   */
  function applyAccepts(ops, accepts, minorThreshold, majorThreshold) {
    if (!accepts || !accepts.size) return;
    const GRADED = new Set(['workoffset', 'critical', 'bigmove', 'minor', 'tolerance']);
    for (const op of ops) {
      if (!op.tokenDiffs || !GRADED.has(op.type)) continue;
      let hit = false;
      for (const d of op.tokenDiffs) {
        const k = acceptKey(d);
        if (k && accepts.has(k)) { d.accepted = true; hit = true; }
      }
      if (!hit) continue;
      const rest = op.tokenDiffs.filter(d => !d.accepted);
      const sev = lineSeverity(rest);
      if (sev === 'equal') {
        op.acceptedType = op.type;
        op.type = 'accepted';
        continue;
      }
      op.type = sev;
      delete op.overMajor;
      applyToleranceClassification([op], minorThreshold, majorThreshold);
    }
  }

  /**
   * Rule for one-sided lines (added/removed): does the line carry content that
   * must surface even inside a hidden toolpath? Same rule set as classifyTokens,
   * applied against an empty line.
   */
  function hasCriticalContent(parsed, rules) {
    if (parsed.isBlank) return false;
    const empty = parseGCodeLine('');
    const { tokenDiffs } = classifyTokens(parsed, empty, rules);
    // Plain motion (axes, arcs, motion mode) does not count: hiding a toolpath
    // should still hide its re-posted moves.
    return tokenDiffs.some(d => (d.severity === 'critical' || d.severity === 'workoffset') &&
      d.field !== 'motion' && !d.field.startsWith('axis-') && !d.field.startsWith('arc-'));
  }

  // Arc plane: [first axis, second axis, first offset, second offset].
  // Order keeps CW / CCW right when looking down the third axis.
  const ARC_PLANES = { 17: ['X', 'Y', 'I', 'J'], 18: ['Z', 'X', 'K', 'I'], 19: ['Y', 'Z', 'J', 'K'] };

  /**
   * One line is an arc with R, the other the same arc with I/J/K (post setting
   * change). Compares the radius (graded by tolerance) and that R's sign picks
   * the same side (R- = more than 180 deg). Returns a token diff or null when
   * this is not an R vs I/J/K pair.
   */
  function arcFormatDiff(pA, pB, motionA, motionB, ctxA, ctxB) {
    const ARC = new Set(['G2', 'G3']);
    const mA = normCode(motionA || ''), mB = normCode(motionB || '');
    if (!ARC.has(mA) || mA !== mB) return null;
    const rOf = p => { const t = p.tokens.find(x => x.type === 'param' && x.param === 'R'); return t ? t.value : null; };
    const hasIJK = p => Object.keys(p.arcParams).length > 0;
    if (Object.keys(pA.exprs).length || Object.keys(pB.exprs).length) return null;
    let rSide, kSide, ctx;
    if (rOf(pA) !== null && !hasIJK(pA) && rOf(pB) === null && hasIJK(pB)) { rSide = pA; kSide = pB; ctx = ctxB; }
    else if (rOf(pB) !== null && !hasIJK(pB) && rOf(pA) === null && hasIJK(pA)) { rSide = pB; kSide = pA; ctx = ctxA; }
    else return null;
    const planeNo = ctx && ctx.plane ? ctx.plane : 17;
    if (ctxA && ctxB && ctxA.plane !== ctxB.plane) return null;
    const [u, v, ou, ov] = ARC_PLANES[planeNo] || ARC_PLANES[17];
    const offU = kSide.arcParams[ou] || 0, offV = kSide.arcParams[ov] || 0;
    const R = rOf(rSide);
    const radius = Math.hypot(offU, offV);
    const delta = Math.abs(radius - Math.abs(R));
    const toks = p => p.tokens.filter(t => (t.type === 'arcParam') || (t.type === 'param' && t.param === 'R'));
    const base = { leftVal: pA === rSide ? 'R' + R : 'IJK r' + radius.toFixed(4),
      rightVal: pB === rSide ? 'R' + R : 'IJK r' + radius.toFixed(4),
      leftTokens: toks(pA), rightTokens: toks(pB) };
    // Which side of 180 deg does the I/J/K arc take? Needs the start point.
    const su = ctx && ctx.prev ? ctx.prev[u] : NaN, sv = ctx && ctx.prev ? ctx.prev[v] : NaN;
    if (Number.isNaN(su) || Number.isNaN(sv) || su === undefined || sv === undefined) {
      return { field: 'arcFormat', severity: 'critical', ...base,
        note: 'arc R vs I/J/K: start point unknown, cannot confirm same arc' };
    }
    const eu = kSide.axes[u] ?? su, ev = kSide.axes[v] ?? sv;
    const cu = su + offU, cv = sv + offV;
    const as = Math.atan2(sv - cv, su - cu), ae = Math.atan2(ev - cv, eu - cu);
    const TAU = 2 * Math.PI;
    let sweep = mA === 'G3' ? (ae - as) : (as - ae);
    sweep = ((sweep % TAU) + TAU) % TAU;
    const full = sweep < 1e-9;
    const big = sweep > Math.PI + 1e-6, small = sweep < Math.PI - 1e-6;
    if (full || (R < 0 && small) || (R > 0 && big)) {
      return { field: 'arcFormat', severity: 'critical', ...base,
        note: full ? 'arc R vs I/J/K: I/J/K is a full circle, R cannot do that'
          : 'arc R vs I/J/K: R sign picks the other side of 180\u00B0 (different arc)' };
    }
    return { field: 'arcFormat', severity: 'coordinate', delta, ...base,
      note: 'arc written as R vs I/J/K: same arc' + (delta >= 0.00005 ? ' (radius \u0394' + delta.toFixed(4) + ')' : '') };
  }

  function isG100(p) {
    return p.gCodes.some(g => codeNum(g) === 100);
  }

  /** Words written without a decimal point (X1, not X1.) that the control may read as 0.0001" / 0.001 mm. Zero is exempt. */
  function noDecimalWords(p) {
    return p.tokens.filter(t => t.noDecimal === true && t.value !== 0 &&
      DECIMAL_LETTERS.includes(t.axis || t.param));
  }

  function hasWorkOffset(parsed) {
    return parsed.gCodes.some(isWorkOffsetCode) || isOffsetSetLine(parsed);
  }

  // Letters where a missing decimal point can change the value (setting decimalPointMatters)
  const DECIMAL_LETTERS = ['X', 'Y', 'Z', 'A', 'B', 'C', 'I', 'J', 'K', 'R', 'Q'];
  // G10 (write offset), G52 (local shift), G92 (preset; only with axis words —
  // on Brother turning G92 S.. Q.. is a spindle clamp)
  const OFFSET_SET_CODES = new Set([10, 52, 92]);

  function isOffsetSetLine(p) {
    return p.gCodes.some(g => {
      const n = codeNum(g);
      if (n === 10 || n === 52) return true;
      return n === 92 && Object.keys(p.axes).length + Object.keys(p.rotary).length > 0;
    });
  }

  /** A line where an axis/F word means "go here": no homing, cycles, offsets or macros. */
  function isPlainMoveLine(p, modal) {
    if (p.isMacroStatement) return false;
    if (CANNED_CODES.has(codeNum(modal || ''))) return false;
    return !p.gCodes.some(g => { const n = codeNum(g); return POSITION_RESET_G.has(n) || CANNED_CODES.has(n); });
  }

  /** True when value v equals the value already active before this line. */
  function sameAsActive(ctx, letter, v) {
    if (!ctx || !ctx.prev) return false;
    const a = ctx.prev[letter];
    return !Number.isNaN(a) && a !== undefined && Math.abs(a - v) <= FP_EPS;
  }

  function redundantDiff(letter, tType, parsedA, parsedB) {
    const pick = p => p.tokens.filter(t => t.type === tType && (tType === 'feed' || t.axis === letter));
    return { field: 'redundant-' + letter, severity: 'minor',
      leftVal: null, rightVal: null, leftTokens: pick(parsedA), rightTokens: pick(parsedB) };
  }

  /** 5. / 5.0 / 05 -> 5 inside macro text, so number format does not count as a change. */
  function normMacroNumbers(text) {
    return text.replace(/\d+\.\d*|\.\d+|\d+/g, m => String(parseFloat(m)));
  }

  /** Tokens that carry word letter k (plain number or expression). */
  function wordTokens(p, k) {
    return p.tokens.filter(t => t.type === 'expr' ? t.param === k :
      t.value !== undefined && t.type !== 'lineNumber' && t.type !== 'program' &&
      t.text.trim()[0].toUpperCase() === k);
  }

  /** Value of word letter k: number, undefined (unknown / vacant) or 'absent'. */
  function wordValue(p, k) {
    if (p.exprs[k] !== undefined) {
      const v = p.resolved ? p.resolved[k] : undefined;
      return typeof v === 'number' ? v : undefined;
    }
    const t = wordTokens(p, k)[0];
    return t ? t.value : 'absent';
  }

  function compareField(parsedA, parsedB, field, severity, tokenDiffs) {
    const va = parsedA[field];
    const vb = parsedB[field];
    if (va === null && vb === null) return;
    if (va === null || vb === null || Math.abs(va - vb) > FP_EPS) {
      tokenDiffs.push({ field, severity, leftVal: va, rightVal: vb,
        leftTokens: parsedA.tokens.filter(t => t.type === field),
        rightTokens: parsedB.tokens.filter(t => t.type === field) });
    }
  }

  // =====================================================
  // Tolerance Classification
  // =====================================================

  /**
   * Grade coordinate diffs using tolerance thresholds (max delta on the line):
   * - <= minorThreshold -> 'tolerance' (hidden while the toolpath's TOL is on;
   *                        shown as minor when TOL is off)
   * - <= majorThreshold -> 'minor' (amber)
   * - >  majorThreshold -> 'bigmove' (orange; hides with its toolpath)
   * Lines that already have a critical/work-offset diff are never downgraded.
   * Missing-axis diffs are already critical in classifyTokens.
   */
  function applyToleranceClassification(ops, minorThreshold, majorThreshold) {
    for (const op of ops) {
      if (op.type !== 'coordinate' && op.type !== 'coordinate-z') continue;

      let maxDelta = 0;
      for (const cd of op.tokenDiffs) {
        if (cd.accepted) continue;
        if ((cd.severity === 'coordinate' || cd.severity === 'coordinate-z') && cd.delta > maxDelta) {
          maxDelta = cd.delta;
        }
      }
      op.maxDelta = maxDelta;
      const hasMinorDiff = op.tokenDiffs.some(d => d.severity === 'minor' && !d.accepted);

      if (maxDelta > majorThreshold + FP_EPS) {
        op.type = 'bigmove';
        op.overMajor = true;
      } else if (maxDelta > minorThreshold + FP_EPS || hasMinorDiff) {
        op.type = 'minor';
      } else {
        op.type = 'tolerance';
      }
    }
  }

  // =====================================================
  // LCS Infrastructure
  // =====================================================

  // Above this many DP cells (left x right lines), use Myers diff instead
  // of the full table, so huge toolpaths don't freeze or crash the browser.
  const MAX_DP_CELLS = 4000000;
  const MAX_MYERS_D = 2000;

  /** Plain LCS table (used for small lists like toolpath keys). */
  function buildLCSTable(leftArr, rightArr, n, m) {
    const dp = new Array(n + 1);
    for (let i = 0; i <= n; i++) dp[i] = new Int32Array(m + 1);
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        if (leftArr[i - 1] === rightArr[j - 1]) dp[i][j] = dp[i - 1][j - 1] + 1;
        else dp[i][j] = dp[i - 1][j] > dp[i][j - 1] ? dp[i - 1][j] : dp[i][j - 1];
      }
    }
    return dp;
  }

  function backtrackLCS(leftArr, rightArr, dp, n, m) {
    const ops = [];
    let i = n, j = m;
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && leftArr[i - 1] === rightArr[j - 1]) {
        ops.push({ type: 'equal', leftIdx: i - 1, rightIdx: j - 1 });
        i--; j--;
      } else if (i > 0 && (j === 0 || dp[i - 1][j] >= dp[i][j - 1])) {
        ops.push({ type: 'removed', leftIdx: i - 1 });
        i--;
      } else {
        ops.push({ type: 'added', rightIdx: j - 1 });
        j--;
      }
    }
    return ops.reverse();
  }

  /**
   * Weighted LCS: lines with identical text score 2, lines with the same
   * structure (fingerprint) score 1. Prefers exact matches, so an inserted
   * move lines up correctly instead of shifting the pairing by one.
   */
  function weightedAlign(fpA, fpB, keyA, keyB) {
    const n = fpA.length, m = fpB.length, W = m + 1;
    const dp = new Int32Array((n + 1) * (m + 1));
    const w = (i, j) => keyA[i] === keyB[j] ? 2 : (fpA[i] === fpB[j] ? 1 : 0);
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        const up = dp[(i - 1) * W + j], left = dp[i * W + j - 1];
        let best = up > left ? up : left;
        const ww = w(i - 1, j - 1);
        if (ww > 0) {
          const diag = dp[(i - 1) * W + j - 1] + ww;
          if (diag > best) best = diag;
        }
        dp[i * W + j] = best;
      }
    }
    const ops = [];
    let i = n, j = m;
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0) {
        const ww = w(i - 1, j - 1);
        if (ww > 0 && dp[i * W + j] === dp[(i - 1) * W + j - 1] + ww) {
          ops.push({ type: 'equal', leftIdx: i - 1, rightIdx: j - 1 });
          i--; j--; continue;
        }
      }
      if (i > 0 && (j === 0 || dp[(i - 1) * W + j] >= dp[i * W + j - 1])) {
        ops.push({ type: 'removed', leftIdx: i - 1 }); i--;
      } else {
        ops.push({ type: 'added', rightIdx: j - 1 }); j--;
      }
    }
    return ops.reverse();
  }

  /**
   * Myers O(ND) diff. Fast when the two lists are mostly the same.
   * Returns null if more than maxD edits are needed.
   */
  function myersAlign(a, b, maxD) {
    const N = a.length, M = b.length;
    const off = maxD + 1;
    const V = new Int32Array(2 * maxD + 3);
    const trace = [];
    let found = -1;
    for (let d = 0; d <= maxD && found < 0; d++) {
      for (let k = -d; k <= d; k += 2) {
        let x = (k === -d || (k !== d && V[off + k - 1] < V[off + k + 1])) ? V[off + k + 1] : V[off + k - 1] + 1;
        let y = x - k;
        while (x < N && y < M && a[x] === b[y]) { x++; y++; }
        V[off + k] = x;
        if (x >= N && y >= M) { found = d; break; }
      }
      trace.push(V.slice(off - d, off + d + 1)); // values for k = -d..d
    }
    if (found < 0) return null;

    const ops = [];
    let x = N, y = M;
    for (let d = found; d > 0; d--) {
      const prev = trace[d - 1]; // k = -(d-1)..(d-1), index k + d - 1
      const get = k => prev[k + d - 1];
      const k = x - y;
      const prevK = (k === -d || (k !== d && get(k - 1) < get(k + 1))) ? k + 1 : k - 1;
      const prevX = get(prevK), prevY = prevX - prevK;
      while (x > prevX && y > prevY) { ops.push({ type: 'equal', leftIdx: x - 1, rightIdx: y - 1 }); x--; y--; }
      if (prevK === k + 1) ops.push({ type: 'added', rightIdx: prevY });
      else ops.push({ type: 'removed', leftIdx: prevX });
      x = prevX; y = prevY;
    }
    while (x > 0 && y > 0) { ops.push({ type: 'equal', leftIdx: x - 1, rightIdx: y - 1 }); x--; y--; }
    return ops.reverse();
  }

  /**
   * Line up two segments. Steps:
   * 1. Identical lines at the start and end are matched directly.
   * 2. The middle uses weighted LCS when small enough.
   * 3. Otherwise Myers on exact text, then Myers on structure.
   * 4. Last resort: pair lines in order (every line still gets compared).
   */
  function alignLines(fpA, fpB, keyA, keyB) {
    const n = fpA.length, m = fpB.length;
    let pre = 0;
    while (pre < n && pre < m && keyA[pre] === keyB[pre]) pre++;
    let suf = 0;
    while (suf < n - pre && suf < m - pre && keyA[n - 1 - suf] === keyB[m - 1 - suf]) suf++;

    const ops = [];
    for (let i = 0; i < pre; i++) ops.push({ type: 'equal', leftIdx: i, rightIdx: i });

    const fa = fpA.slice(pre, n - suf), fb = fpB.slice(pre, m - suf);
    const ka = keyA.slice(pre, n - suf), kb = keyB.slice(pre, m - suf);
    let mid;
    if (fa.length * fb.length <= MAX_DP_CELLS) mid = weightedAlign(fa, fb, ka, kb);
    else mid = myersAlign(ka, kb, MAX_MYERS_D) || myersAlign(fa, fb, MAX_MYERS_D);
    if (!mid) {
      mid = [];
      const common = Math.min(fa.length, fb.length);
      for (let i = 0; i < common; i++) mid.push({ type: 'equal', leftIdx: i, rightIdx: i });
      for (let i = common; i < fa.length; i++) mid.push({ type: 'removed', leftIdx: i });
      for (let j = common; j < fb.length; j++) mid.push({ type: 'added', rightIdx: j });
    }
    for (const op of mid) {
      if (op.leftIdx !== undefined) op.leftIdx += pre;
      if (op.rightIdx !== undefined) op.rightIdx += pre;
      ops.push(op);
    }
    for (let i = suf; i > 0; i--) ops.push({ type: 'equal', leftIdx: n - i, rightIdx: m - i });
    return ops;
  }

  /** Exact-text key for a line (whitespace removed, uppercased). */
  function lineKey(parsed) {
    return (parsed.raw || '').replace(/\s+/g, '').toUpperCase();
  }

  // =====================================================
  // Toolpath Matching
  // =====================================================

  function tpKey(tp) {
    if (tp.type === 'preamble') return 'PREAMBLE';
    if (tp.type === 'program_end') return 'PROGRAM_END';
    // Operation name + tool, so old-layout and new-layout files of the same job match
    return (tp.name || '').toUpperCase() + '|T' + tp.toolNumber;
  }

  /**
   * Compute content similarity (0–1) between two toolpath sections
   * using LCS on line fingerprints.
   */
  function computeToolpathSimilarity(leftTP, rightTP, leftParsed, rightParsed, rules) {
    const leftFP = [];
    for (let i = leftTP.startLine; i <= leftTP.endLine; i++) {
      if (leftParsed[i].isBlank) continue;
      leftFP.push(fingerprint(leftParsed[i], rules, null));
    }
    const rightFP = [];
    for (let i = rightTP.startLine; i <= rightTP.endLine; i++) {
      if (rightParsed[i].isBlank) continue;
      rightFP.push(fingerprint(rightParsed[i], rules, null));
    }

    if (leftFP.length === 0 && rightFP.length === 0) return 1.0;
    if (leftFP.length === 0 || rightFP.length === 0) return 0.0;
    const maxLen = Math.max(leftFP.length, rightFP.length);

    if (leftFP.length * rightFP.length > MAX_DP_CELLS) {
      // Large toolpaths: count shared line shapes instead of full LCS
      const counts = new Map();
      for (const f of leftFP) counts.set(f, (counts.get(f) || 0) + 1);
      let shared = 0;
      for (const f of rightFP) {
        const c = counts.get(f);
        if (c) { shared++; counts.set(f, c - 1); }
      }
      return shared / maxLen;
    }

    const dp = buildLCSTable(leftFP, rightFP, leftFP.length, rightFP.length);
    return dp[leftFP.length][rightFP.length] / maxLen;
  }

  /** Indices (into arr) of one longest strictly increasing subsequence. */
  function longestIncreasing(arr) {
    const n = arr.length;
    const len = new Array(n).fill(1), prev = new Array(n).fill(-1);
    let best = -1;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < i; j++) {
        if (arr[j] < arr[i] && len[j] + 1 > len[i]) { len[i] = len[j] + 1; prev[i] = j; }
      }
      if (best < 0 || len[i] > len[best]) best = i;
    }
    const out = new Set();
    for (let i = best; i >= 0; i = prev[i]) out.add(i);
    return out;
  }

  function matchToolpaths(leftTPs, rightTPs, leftParsed, rightParsed, rules) {
    const SIMILARITY_THRESHOLD = 0.5;

    // --- Pass 1: Key-based LCS matching ---
    const leftKeys = leftTPs.map(tp => tpKey(tp));
    const rightKeys = rightTPs.map(tp => tpKey(tp));

    const dp = buildLCSTable(leftKeys, rightKeys, leftKeys.length, rightKeys.length);
    const tpOps = backtrackLCS(leftKeys, rightKeys, dp, leftKeys.length, rightKeys.length);

    const keyMatched = [];
    const leftMatched = new Set();
    const rightMatched = new Set();

    for (const op of tpOps) {
      if (op.type === 'equal') {
        keyMatched.push({ left: leftTPs[op.leftIdx], right: rightTPs[op.rightIdx] });
        leftMatched.add(op.leftIdx);
        rightMatched.add(op.rightIdx);
      }
    }

    const unmatchedLeft = new Set();
    const unmatchedRight = new Set();
    for (let i = 0; i < leftTPs.length; i++) {
      if (!leftMatched.has(i)) unmatchedLeft.add(i);
    }
    for (let i = 0; i < rightTPs.length; i++) {
      if (!rightMatched.has(i)) unmatchedRight.add(i);
    }

    // --- Pass 1b: Refine duplicate-key matches by content similarity ---
    // When multiple right TPs share the same key, LCS may pick the wrong one.
    // Check each key-matched pair: if unmatched right TPs have the same key,
    // compare content similarity and swap to the best match.
    for (let k = 0; k < keyMatched.length; k++) {
      const match = keyMatched[k];
      const matchKey = tpKey(match.left);
      // Find unmatched right TPs with the same key
      const sameKeyCandidates = [];
      for (const ri of unmatchedRight) {
        if (tpKey(rightTPs[ri]) === matchKey) sameKeyCandidates.push(ri);
      }
      if (sameKeyCandidates.length === 0) continue;

      const currentRightIdx = rightTPs.indexOf(match.right);
      const currentScore = computeToolpathSimilarity(
        match.left, match.right, leftParsed, rightParsed, rules);

      let bestScore = currentScore;
      let bestRi = -1;
      for (const ri of sameKeyCandidates) {
        const score = computeToolpathSimilarity(
          match.left, rightTPs[ri], leftParsed, rightParsed, rules);
        if (score > bestScore) { bestScore = score; bestRi = ri; }
      }

      if (bestRi >= 0) {
        // Swap: unmatch current right, match the better candidate
        unmatchedRight.add(currentRightIdx);
        rightMatched.delete(currentRightIdx);
        unmatchedRight.delete(bestRi);
        rightMatched.add(bestRi);
        keyMatched[k] = { left: match.left, right: rightTPs[bestRi] };
      }
    }

    // --- Pass 2: Content similarity fallback ---
    const simMatched = [];

    if (unmatchedLeft.size > 0 && unmatchedRight.size > 0) {
      const pairs = [];
      for (const li of unmatchedLeft) {
        for (const ri of unmatchedRight) {
          let score = computeToolpathSimilarity(
            leftTPs[li], rightTPs[ri], leftParsed, rightParsed, rules
          );
          // Tool number boost
          if (leftTPs[li].toolNumber !== null && leftTPs[li].toolNumber === rightTPs[ri].toolNumber) {
            score = Math.min(1.0, score + 0.1);
          }
          if (score >= SIMILARITY_THRESHOLD) {
            pairs.push({ li, ri, score });
          }
        }
      }

      // Greedy match: highest score first
      pairs.sort((a, b) => b.score - a.score);
      const usedLeft = new Set();
      const usedRight = new Set();
      for (const p of pairs) {
        if (usedLeft.has(p.li) || usedRight.has(p.ri)) continue;
        simMatched.push({ left: leftTPs[p.li], right: rightTPs[p.ri] });
        usedLeft.add(p.li);
        usedRight.add(p.ri);
        unmatchedLeft.delete(p.li);
        unmatchedRight.delete(p.ri);
      }
    }

    // --- Merge in file order ---
    // Pairs must not cross (left order and right order must agree), otherwise
    // the two panes cannot line up. Keep the largest non-crossing set
    // (longest increasing run of right indices); crossed pairs become unmatched.
    const leftIndex = new Map(leftTPs.map((tp, i) => [tp, i]));
    const rightIndex = new Map(rightTPs.map((tp, i) => [tp, i]));
    const pairs = keyMatched.concat(simMatched)
      .map(m => ({ li: leftIndex.get(m.left), ri: rightIndex.get(m.right), m }))
      .sort((a, b) => a.li - b.li);

    const keep = longestIncreasing(pairs.map(p => p.ri));
    const kept = [];
    for (const tp of leftTPs) delete tp.movedPeer;
    for (const tp of rightTPs) delete tp.movedPeer;
    pairs.forEach((p, idx) => {
      if (keep.has(idx)) kept.push(p);
      else {
        // Order changed: shown as removed + added, but remember the pair
        unmatchedLeft.add(p.li); unmatchedRight.add(p.ri);
        p.m.left.movedPeer = p.m.right;
        p.m.right.movedPeer = p.m.left;
      }
    });

    // Walk both files together; unmatched toolpaths go just before the next
    // matched pair that follows them in their own file.
    const allEntries = [];
    const ul = [...unmatchedLeft].sort((a, b) => a - b);
    const ur = [...unmatchedRight].sort((a, b) => a - b);
    let a = 0, b = 0;
    for (const p of kept) {
      while (a < ul.length && ul[a] < p.li) allEntries.push({ left: leftTPs[ul[a++]], right: null });
      while (b < ur.length && ur[b] < p.ri) allEntries.push({ left: null, right: rightTPs[ur[b++]] });
      allEntries.push(p.m);
    }
    while (a < ul.length) allEntries.push({ left: leftTPs[ul[a++]], right: null });
    while (b < ur.length) allEntries.push({ left: null, right: rightTPs[ur[b++]] });

    return allEntries;
  }

  // =====================================================
  // Main Semantic Diff — Anchor-Based Segmented LCS
  // =====================================================

  function computeSemanticDiff(leftLines, rightLines, opts) {
    const rules = opts.rules || {};
    const minorThreshold = opts.minorThreshold || 0.001;
    const majorThreshold = opts.majorThreshold || 0.01;

    // Parse all lines
    const leftParsed = leftLines.map(l => parseGCodeLine(l));
    const rightParsed = rightLines.map(l => parseGCodeLine(l));

    // Track modal G-code state per file
    const leftModal = trackModalState(leftParsed);
    const rightModal = trackModalState(rightParsed);
    // G90/G91, last position and modal F per line; GOTO jump labels
    const leftTrack = trackContext(leftParsed, leftModal);
    const rightTrack = trackContext(rightParsed, rightModal);
    markJumpTargets(leftParsed);
    markJumpTargets(rightParsed);
    // Work out #variable values so X#101 can be compared as a number
    if (typeof MacroEval !== 'undefined') {
      MacroEval.resolveFile(leftParsed, { assume: opts.assumeLeft });
      MacroEval.resolveFile(rightParsed, { assume: opts.assumeRight });
    }

    // Segment into toolpaths
    const leftToolpaths = segmentIntoToolpaths(leftLines, leftParsed);
    const rightToolpaths = segmentIntoToolpaths(rightLines, rightParsed);

    // Comment roles (header / toolpath label lines are not compared)
    markCommentRoles(leftParsed, leftToolpaths);
    markCommentRoles(rightParsed, rightToolpaths);

    // Match toolpaths between files (two-tier: key-based then content similarity)
    const tpMatches = matchToolpaths(leftToolpaths, rightToolpaths, leftParsed, rightParsed, rules);

    const allOps = [];

    // Diff ranges run from header to header (anchor line), not from the
    // expanded preamble start. Posts put setup lines on different sides of
    // the header, so this keeps the same lines in the same compared range.
    const setRanges = (tps, count) => {
      const starts = tps.map(t => (t.anchorLine >= 0 ? t.anchorLine : t.startLine));
      for (let k = 0; k < tps.length; k++) {
        const s = k === 0 ? tps[0].startLine : starts[k];
        let e = k + 1 < tps.length ? starts[k + 1] - 1 : count - 1;
        tps[k].diffStart = s;
        tps[k].diffEnd = Math.max(s - 1, e);
      }
    };
    setRanges(leftToolpaths, leftLines.length);
    setRanges(rightToolpaths, rightLines.length);

    const diffPair = (match) => {
        // Build fingerprints for this segment only
        const segLeftFP = [], segLeftKey = [], segLeftIdxMap = [];
        for (let i = match.left.diffStart; i <= match.left.diffEnd; i++) {
          if (leftParsed[i].isBlank) continue;
          segLeftFP.push(fingerprint(leftParsed[i], rules, leftModal[i]));
          segLeftKey.push(lineKey(leftParsed[i]));
          segLeftIdxMap.push(i);
        }
        const segRightFP = [], segRightKey = [], segRightIdxMap = [];
        for (let i = match.right.diffStart; i <= match.right.diffEnd; i++) {
          if (rightParsed[i].isBlank) continue;
          segRightFP.push(fingerprint(rightParsed[i], rules, rightModal[i]));
          segRightKey.push(lineKey(rightParsed[i]));
          segRightIdxMap.push(i);
        }

        if (segLeftFP.length === 0 && segRightFP.length === 0) return [];

        const rawOps = alignLines(segLeftFP, segRightFP, segLeftKey, segRightKey);

        // classifyOps — index maps already point to real line indices
        return classifyOps(rawOps, leftLines, leftParsed, rightLines, rightParsed,
                                    segLeftIdxMap, segRightIdxMap, rules, leftModal, rightModal,
                                    leftTrack, rightTrack);
    };

    // Toolpaths whose order changed: compare their code too (info for the label)
    for (const tp of leftToolpaths) {
      if (!tp.movedPeer) continue;
      const ops = diffPair({ left: tp, right: tp.movedPeer });
      applyToleranceClassification(ops, minorThreshold, majorThreshold);
      const n = ops.filter(o => o.type !== 'equal' && o.type !== 'tolerance').length;
      tp.movedDiffs = n; tp.movedPeer.movedDiffs = n;
    }

    for (const match of tpMatches) {
      match.opStart = allOps.length;
      if (match.left && match.right) {
        allOps.push(...diffPair(match));
      } else if (match.left) {
        // Entire toolpath removed
        for (let i = match.left.diffStart; i <= match.left.diffEnd; i++) {
          if (leftParsed[i].isBlank) continue;
          allOps.push(oneSidedOp('removed', i, leftLines, leftParsed, rules));
        }
      } else {
        // Entire toolpath added
        for (let i = match.right.diffStart; i <= match.right.diffEnd; i++) {
          if (rightParsed[i].isBlank) continue;
          allOps.push(oneSidedOp('added', i, rightLines, rightParsed, rules));
        }
      }
      match.opEnd = allOps.length;
    }

    // Grade coordinate diffs by tolerance
    applyToleranceClassification(allOps, minorThreshold, majorThreshold);

    // Changes the user accepted (opts.accepts: Set of acceptKey) drop out
    applyAccepts(allOps, opts.accepts, minorThreshold, majorThreshold);

    // alwaysShow: the diff must surface even inside a hidden toolpath.
    // Critical always means critical. Big moves (bigmove) hide with their toolpath.
    for (const op of allOps) {
      if (op.type === 'critical' || op.type === 'workoffset') op.alwaysShow = true;
    }

    return {
      ops: allOps, leftToolpaths, rightToolpaths, tpMatches, leftParsed, rightParsed,
      leftLayout: layoutInfo(leftToolpaths, leftParsed),
      rightLayout: layoutInfo(rightToolpaths, rightParsed)
    };
  }

  /** Word letters used on a line, e.g. "G1 X1. F10." -> {G, X, F}. */
  function wordLetters(parsed) {
    const set = new Set();
    for (const t of parsed.tokens) {
      if (t.type === 'comment' || t.type === 'lineNumber' || t.type === 'blockDelete') continue;
      if (t.type === 'macro') set.add('#');
      else set.add(t.text[0].toUpperCase());
    }
    return set;
  }

  /** Two lines are the same kind if they share at least half their word letters. */
  function sameKind(pa, pb, rules) {
    // A commented-out line pairs with the live code it came from
    const ca = commentedCode(pa, rules), cb = commentedCode(pb, rules);
    if (ca && !pb.isCommentOnly) return sameKind(ca, pb, rules);
    if (cb && !pa.isCommentOnly) return sameKind(pa, cb, rules);
    // A fixture line only pairs with a fixture line
    if (isFixtureComment(pa) !== isFixtureComment(pb)) return false;
    // A tool list line only pairs with the same tool (T02 with T02)
    const ta = toolCommentNum(pa), tb = toolCommentNum(pb);
    if (ta !== null || tb !== null) return ta === tb;
    // A (-----) divider only pairs with a divider
    if (isDivider(pa) !== isDivider(pb)) return false;
    if (pa.isCommentOnly && pb.isCommentOnly) return true;
    const a = wordLetters(pa), b = wordLetters(pb);
    if (a.size === 0 || b.size === 0) return false;
    let shared = 0;
    for (const x of a) if (b.has(x)) shared++;
    return shared / Math.max(a.size, b.size) >= 0.5;
  }

  /**
   * modal is passed only for lines inside a matched toolpath: there any added
   * or removed move (rapid, feed, arc, cycle position) always shows, even when
   * the toolpath is hidden. Whole added / removed toolpaths are not forced.
   */
  function oneSidedOp(type, idx, lines, parsed, rules, modal) {
    const op = type === 'added'
      ? { type, rightIdx: idx, rightLine: lines[idx] }
      : { type, leftIdx: idx, leftLine: lines[idx] };
    // File header and toolpath label comments are found by where they sit
    // (above the first code line), not by their text. On one side only they
    // are post layout, not a change: keep the line but don't flag it.
    const role = parsed[idx].isCommentOnly ? commentRole(parsed[idx], rules) : null;
    if (role === 'label' || role === 'header') {
      op.oneSided = type;
      op.type = 'ignored';
      return op;
    }
    if (hasCriticalContent(parsed[idx], rules)) op.alwaysShow = true;
    const p = parsed[idx];
    const moves = Object.keys(p.axes).length + Object.keys(p.rotary).length + Object.keys(p.arcParams).length > 0;
    if (modal && moves) {
      op.alwaysShow = true;
      if (modal[idx] === 'G0') op.rapid = true;
      else op.move = true;
    }
    if (hasWorkOffset(parsed[idx])) op.workOffset = true;
    return op;
  }

  function classifyOps(rawOps, leftLines, leftParsed, rightLines, rightParsed, leftIdxMap, rightIdxMap, rules, leftModal, rightModal, leftTrack, rightTrack) {
    const result = [];
    let i = 0;

    while (i < rawOps.length) {
      if (rawOps[i].type === 'equal') {
        const li = leftIdxMap[rawOps[i].leftIdx];
        const ri = rightIdxMap[rawOps[i].rightIdx];
        const classification = classifyTokens(leftParsed[li], rightParsed[ri], rules, leftModal[li], rightModal[ri],
          lineContext(leftTrack, li), lineContext(rightTrack, ri));
        if (classification.severity === 'equal') {
          result.push({ type: 'equal', leftIdx: li, rightIdx: ri,
                        leftLine: leftLines[li], rightLine: rightLines[ri] });
        } else {
          result.push({
            type: classification.severity,
            leftIdx: li, rightIdx: ri,
            leftLine: leftLines[li], rightLine: rightLines[ri],
            tokenDiffs: classification.tokenDiffs
          });
        }
        i++;
        continue;
      }

      // Collect contiguous removes/adds
      const removes = [];
      const adds = [];
      while (i < rawOps.length && rawOps[i].type !== 'equal') {
        if (rawOps[i].type === 'removed') removes.push(rawOps[i]);
        else adds.push(rawOps[i]);
        i++;
      }

      // Pair removed lines with added lines only when they are the same kind
      // of line (share most word letters). Unrelated lines stay as plain
      // removed / added instead of being compared against each other.
      let ai = 0, ri = 0;
      const emitRemoved = upTo => { for (; ri < upTo; ri++) { const li = leftIdxMap[removes[ri].leftIdx]; result.push(oneSidedOp('removed', li, leftLines, leftParsed, rules, leftModal)); } };
      const emitAdded = upTo => { for (; ai < upTo; ai++) { const rj = rightIdxMap[adds[ai].rightIdx]; result.push(oneSidedOp('added', rj, rightLines, rightParsed, rules, rightModal)); } };
      let searchFrom = 0;
      for (let r = 0; r < removes.length; r++) {
        const li = leftIdxMap[removes[r].leftIdx];
        let match = -1;
        for (let a = searchFrom; a < adds.length; a++) {
          if (sameKind(leftParsed[li], rightParsed[rightIdxMap[adds[a].rightIdx]], rules)) { match = a; break; }
        }
        if (match < 0) continue;
        emitRemoved(r);
        emitAdded(match);
        const rj = rightIdxMap[adds[match].rightIdx];
        const classification = classifyTokens(leftParsed[li], rightParsed[rj], rules, leftModal[li], rightModal[rj],
          lineContext(leftTrack, li), lineContext(rightTrack, rj));
        result.push({
          type: classification.severity,
          leftIdx: li, rightIdx: rj,
          leftLine: leftLines[li], rightLine: rightLines[rj],
          tokenDiffs: classification.tokenDiffs
        });
        ri = r + 1; ai = match + 1; searchFrom = match + 1;
      }
      emitRemoved(removes.length);
      emitAdded(adds.length);
    }

    return result;
  }

  // =====================================================
  // Stats
  // =====================================================

  function countStats(diffResult) {
    let critical = 0, added = 0, removed = 0, minor = 0, bigmove = 0;
    for (const op of diffResult) {
      if (op.type === 'critical' || op.type === 'workoffset') critical++;
      else if (op.type === 'bigmove') bigmove++;
      else if (op.type === 'minor') minor++;
      else if (op.type === 'added') added++;
      else if (op.type === 'removed') removed++;
    }
    return { critical, bigmove, minor, added, removed };
  }

  // =====================================================
  // Change summary (per matched toolpath)
  // =====================================================

  const FLAGGED_TYPES = new Set(['critical', 'bigmove', 'minor', 'workoffset', 'added', 'removed']);
  const round4 = v => Math.round(v * 10000) / 10000;

  /** Vertical-plane move: G18/G19 on the line, or a K arc word (XZ / YZ arc). */
  function isVerticalArc(p) {
    if (!p) return false;
    if (p.gCodes.some(g => { const n = codeNum(g); return n === 18 || n === 19; })) return true;
    return p.arcParams.K !== undefined;
  }

  /**
   * Group a diff result into one summary per toolpath pair, so repeated
   * changes read as one decision:
   *   feeds   — every F change, grouped by from -> to, with % change
   *   shifts  — one axis moved by the same amount on many lines
   *   leadIn  — arc swapped for a line (or plane change) on a vertical-plane move
   *   recalculated — a large share of the motion lines exist on one side only
   *   other   — flagged lines none of the above explain
   * opts.minShift: smallest uniform shift worth calling out (inch/mm).
   */
  function summarizeChanges(result, opts = {}) {
    const minShift = opts.minShift || 0.001;
    const { ops, tpMatches, leftParsed, rightParsed } = result;
    const summaries = [];

    for (const match of tpMatches) {
      const list = ops.slice(match.opStart || 0, match.opEnd || 0);
      const sum = {
        left: match.left || null, right: match.right || null,
        flagged: 0, feeds: [], shifts: [], leadIn: null, recalculated: false, other: 0,
        otherFirst: -1, tags: []
      };
      const base = match.opStart || 0;
      const feedMap = new Map();
      const axisDeltas = { X: new Map(), Y: new Map(), Z: new Map() };
      const axisTotal = { X: 0, Y: 0, Z: 0 };
      let motionLines = 0, oneSidedMotion = 0, leadCount = 0, leadFirst = -1;

      list.forEach((op, k) => {
        const at = base + k;
        const pl = op.leftIdx !== undefined ? leftParsed[op.leftIdx] : null;
        const pr = op.rightIdx !== undefined ? rightParsed[op.rightIdx] : null;
        const moves = p => p && (Object.keys(p.axes).length + Object.keys(p.arcParams).length) > 0;
        if (moves(pl) || moves(pr)) motionLines++;
        if (pl && pr) {
          // Accepted changes are not part of any shift
          const acc = new Set((op.tokenDiffs || []).filter(d => d.accepted).map(d => d.field));
          for (const a of ['X', 'Y', 'Z']) {
            if (acc.has('axis-' + a)) continue;
            const lv = pl.axes[a], rv = pr.axes[a];
            if (typeof lv !== 'number' || typeof rv !== 'number') continue;
            axisTotal[a]++;
            const dv = round4(rv - lv);
            const g = axisDeltas[a].get(dv) || { count: 0, first: at };
            g.count++;
            axisDeltas[a].set(dv, g);
          }
        }
        if (!FLAGGED_TYPES.has(op.type)) return;
        sum.flagged++;
        for (const t of op.tokenDiffs || []) {
          if (t.field !== 'feed' || t.severity === 'equal' || t.accepted) continue;
          const key = t.leftVal + '>' + t.rightVal;
          const g = feedMap.get(key) || { from: t.leftVal, to: t.rightVal, count: 0, first: at };
          g.count++;
          feedMap.set(key, g);
        }
      });

      // Uniform shifts: a delta shared by many lines on one axis
      for (const a of ['X', 'Y', 'Z']) {
        for (const [delta, g] of axisDeltas[a]) {
          if (Math.abs(delta) < minShift - 1e-9 || g.count < 3) continue;
          sum.shifts.push({ axis: a, delta, count: g.count, total: axisTotal[a], first: g.first,
            most: g.count >= axisTotal[a] / 2 });
        }
      }
      sum.shifts.sort((x, y) => y.count - x.count);
      const shiftKey = new Set(sum.shifts.map(sh => sh.axis + sh.delta));

      // Lead-in changes: arc <-> line or plane change on a vertical-plane move
      const isLead = list.map(op => {
        if (!FLAGGED_TYPES.has(op.type)) return false;
        const pl = op.leftIdx !== undefined ? leftParsed[op.leftIdx] : null;
        const pr = op.rightIdx !== undefined ? rightParsed[op.rightIdx] : null;
        if (!(pl && pr)) return isVerticalArc(pl || pr);
        const shapeChange = (op.tokenDiffs || []).some(t => t.severity !== 'equal' && (t.field === 'motion' ||
          (t.field === 'gCode' && [t.leftVal, t.rightVal].some(v => /^G0?1[789]$/i.test(String(v || ''))))));
        return shapeChange && (isVerticalArc(pl) || isVerticalArc(pr));
      });
      // Added / removed lines right next to a lead-in change are its new or old moves
      const nearLead = k => { for (let j = Math.max(0, k - 3); j <= Math.min(list.length - 1, k + 3); j++) if (isLead[j]) return true; return false; };

      // Explain each flagged line: feed only, uniform shift, lead-in, or other
      list.forEach((op, k) => {
        if (!FLAGGED_TYPES.has(op.type)) return;
        const at = base + k;
        const pl = op.leftIdx !== undefined ? leftParsed[op.leftIdx] : null;
        const pr = op.rightIdx !== undefined ? rightParsed[op.rightIdx] : null;
        const diffs = (op.tokenDiffs || []).filter(t => t.severity !== 'equal' && !t.accepted);
        const oneSided = !(pl && pr);
        if (isLead[k] || (oneSided && nearLead(k))) { leadCount++; if (leadFirst < 0) leadFirst = at; return; }
        if (oneSided) {
          const p = pl || pr;
          if (Object.keys(p.axes).length + Object.keys(p.arcParams).length > 0) oneSidedMotion++;
          sum.other++; if (sum.otherFirst < 0) sum.otherFirst = at; return;
        }
        const explained = diffs.every(t => {
          if (t.field === 'feed' || /^redundant/.test(t.field)) return true;
          const m = /^axis-([XYZ])$/.exec(t.field);
          return m && typeof t.leftVal === 'number' && typeof t.rightVal === 'number' &&
            shiftKey.has(m[1] + round4(t.rightVal - t.leftVal));
        });
        if (!explained) { sum.other++; if (sum.otherFirst < 0) sum.otherFirst = at; }
      });

      sum.feeds = [...feedMap.values()].map(g => ({
        ...g, pct: (typeof g.from === 'number' && typeof g.to === 'number' && g.from !== 0)
          ? (g.to - g.from) / g.from * 100 : null
      })).sort((x, y) => Math.abs(y.pct ?? 1e9) - Math.abs(x.pct ?? 1e9));
      if (leadCount) sum.leadIn = { count: leadCount, first: leadFirst };
      sum.recalculated = motionLines >= 20 && oneSidedMotion >= Math.max(20, motionLines * 0.1);

      if (!match.left) sum.tags.push('only in right');
      else if (!match.right) sum.tags.push('only in left');
      else if (sum.flagged === 0) sum.tags.push('no change');
      else {
        if (sum.feeds.length) sum.tags.push('feeds');
        const major = sum.shifts.filter(sh => sh.most);
        if (major.length) sum.tags.push('shifted ' + [...new Set(major.map(sh => sh.axis))].join(''));
        if (sum.leadIn) sum.tags.push('lead-in');
        if (sum.recalculated) sum.tags.push('recalculated');
        if (sum.other) sum.tags.push(sum.other + ' other');
      }
      summaries.push(sum);
    }
    return summaries;
  }

  // =====================================================
  // Side-by-side row alignment
  // =====================================================

  /**
   * Work out the blank padding rows each pane needs so matched lines sit on
   * the same screen row. Rows are measured, not counted from ops, so blank
   * lines and toolpath header bars are included.
   *
   * Sync points are [leftLine, rightLine] pairs that should share a row.
   * Header points (toolpath header bars) win first; then every op with both
   * sides is used if it fits between them. A point that goes backwards on
   * either side, or crosses a header, is skipped.
   *
   * A line pair may share its line with a header just lined up (e.g. the
   * old post's first label line vs the new post's line after its divider);
   * then the gap goes just below that header bar.
   *
   * Returns { left, right, leftBelowSep, rightBelowSep } as {line: rows}.
   * left/right padding is drawn above the line's header bar (key lineCount =
   * trailing padding); *BelowSep padding is drawn just below it.
   */
  function alignRows(ops, leftCount, rightCount, leftSeps, rightSeps, headerPoints) {
    const byLeft = (a, b) => a[0] - b[0] || a[1] - b[1];
    const inRange = p => p[0] >= 0 && p[1] >= 0 && p[0] < leftCount && p[1] < rightCount;

    // Headers: keep the ones that run forward on both sides
    const headers = [];
    for (const h of (headerPoints || []).filter(inRange).sort(byLeft)) {
      const last = headers[headers.length - 1];
      if (!last || (h[0] > last[0] && h[1] > last[1])) headers.push(h);
    }

    const pairs = [];
    for (const op of ops) {
      if (op.leftIdx !== undefined && op.rightIdx !== undefined) pairs.push([op.leftIdx, op.rightIdx]);
    }
    pairs.sort(byLeft);

    // Merge: line pairs must sit strictly between the headers around them
    const points = [];
    let last = [-1, -1];
    let lastIsHeader = false;
    let hi = 0;
    for (const p of pairs) {
      if (!inRange(p)) continue;
      while (hi < headers.length && headers[hi][0] <= p[0]) {
        points.push(headers[hi]);
        last = headers[hi++];
        lastIsHeader = true;
      }
      const next = headers[hi];
      const forward = (p[0] > last[0] && p[1] > last[1]) ||
        (lastIsHeader && ((p[0] === last[0] && p[1] > last[1]) || (p[1] === last[1] && p[0] > last[0])));
      if (forward && (!next || (p[0] < next[0] && p[1] < next[1]))) {
        points.push(p);
        last = p;
        lastIsHeader = false;
      }
    }
    while (hi < headers.length) points.push(headers[hi++]);

    const side = (count, seps) => ({ count, seps: seps || {}, pad: {}, below: {}, cur: 0, row: 0, headerAt: -1 });
    const L = side(leftCount, leftSeps);
    const R = side(rightCount, rightSeps);

    // Rows used by lines before `upto` (each line: padding + header bar + itself)
    const advance = (s, upto) => {
      while (s.cur < upto) {
        s.row += (s.pad[s.cur] || 0) + (s.seps[s.cur] ? 1 : 0) + (s.below[s.cur] || 0) + 1;
        s.cur++;
      }
    };
    // Rows above line i's text (cursor must already be at i)
    const rowOf = (s, i) => s.row + (s.pad[i] || 0) + (s.seps[i] ? 1 : 0) + (s.below[i] || 0);
    // Add rows above line i, or below its header bar if that bar is already lined up
    const addPad = (s, i, n) => {
      const map = s.headerAt === i ? s.below : s.pad;
      map[i] = (map[i] || 0) + n;
    };

    const headerSet = new Set(headers);
    for (const pt of points) {
      const [li, ri] = pt;
      advance(L, li);
      advance(R, ri);
      const diff = rowOf(L, li) - rowOf(R, ri);
      if (diff < 0) addPad(L, li, -diff);
      else if (diff > 0) addPad(R, ri, diff);
      if (headerSet.has(pt)) { L.headerAt = li; R.headerAt = ri; }
    }

    // Trailing padding so both panes end on the same row
    advance(L, leftCount);
    advance(R, rightCount);
    if (L.row < R.row) L.pad[leftCount] = R.row - L.row;
    else if (R.row < L.row) R.pad[rightCount] = L.row - R.row;

    return { left: L.pad, right: R.pad, leftBelowSep: L.below, rightBelowSep: R.below };
  }

  // =====================================================
  // Exports
  // =====================================================

  return {
    parseGCodeLine,
    fingerprint,
    classifyTokens,
    hasCriticalContent,
    noDecimalWords,
    segmentIntoSections,
    segmentIntoToolpaths,
    layoutInfo,
    trackModalState,
    trackContext,
    commentRole,
    computeSemanticDiff,
    acceptKey,
    acceptLabel,
    builtInAccepts,
    alignRows,
    summarizeChanges,
    countStats
  };
})();
