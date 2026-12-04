/**
 * App Module
 * UI wiring, settings management, state, and diff coordination.
 */

const App = (() => {
  // === State ===
  let settings = {
    ignoreParenComments: false,
    ignoreSemiComments: true,
    ignoreWhitespace: true,
    ignoreCase: true,
    normalizeGMCodes: true,
    ignoreLineNumbers: true,
    ignoreBlockDelete: false,
    decimalPointMatters: false, // ON: X1 (no decimal) is not the same as X1.
    minorThreshold: 0.001,
    majorThreshold: 0.01,
    syncScroll: true,
    showVarValues: true // show worked-out #variable values after macro lines
  };

  // Factory defaults, used to warn when the saved settings differ
  const DEFAULT_SETTINGS = { ...settings };
  // Settings that change what the compare shows (display-only ones left out)
  const SETTING_LABELS = {
    ignoreParenComments: 'Ignore comments ( )',
    ignoreSemiComments: 'Ignore comments ;',
    ignoreWhitespace: 'Ignore whitespace',
    ignoreCase: 'Ignore case',
    normalizeGMCodes: 'Normalize G/M codes',
    ignoreLineNumbers: 'Ignore N-numbers',
    ignoreBlockDelete: 'Ignore block delete /',
    decimalPointMatters: 'No decimal: X1 \u2260 X1.',
    minorThreshold: 'Minor threshold',
    majorThreshold: 'Major threshold'
  };
  // Lines with a word written without a decimal point: [{ side, line }]
  let noDecimalLines = [];
  let noDecimalIdx = -1;

  let currentDiff = [];
  let diffPositions = []; // indices into currentDiff that are actual diffs
  let currentDiffIndex = -1;
  let currentToolpaths = { left: [], right: [] };
  let currentTpMatches = []; // toolpath match pairs from diff engine
  let summaryByTp = new Map(); // toolpath -> DiffEngine.summarizeChanges entry
  let lastSummaries = [];
  let lastDiffResult = null; // full engine result (parsed lines, toolpaths) for Feeds & Speeds
  let disabledToolpathIds = new Set(); // toolpath IDs (from left side) that are disabled
  let toleranceOffIds = new Set(); // toolpath IDs with tolerance filtering turned OFF (default: empty = all ON)
  // Diff categories switched off from the legend: no gutter mark, skipped by F7, line shown plain.
  // Critical is never in here (always shown).
  const HIDEABLE_CATS = ['workoffset', 'bigmove', 'minor', 'added', 'removed'];
  let hiddenCats = new Set();
  // "Test this IF as true / false" choices: line -> { raw, value } per side
  let assumptions = { left: new Map(), right: new Map() };
  // Accepted changes: acceptKey -> label ("G54 -> G56"). Whole file, exact match,
  // not saved between sessions. showAccepted shows them in their old colors.
  // Built-in accepts (known post differences, e.g. clamp-line comments) start on;
  // New / Swap turn them back on, Clear all turns them off too.
  const BUILT_IN_ACCEPTS = DiffEngine.builtInAccepts();
  let accepts = new Map(BUILT_IN_ACCEPTS);
  let showAccepted = false;

  // === Example data ===
  const EXAMPLE_LEFT = `O1000 (PART PROGRAM - KNOWN GOOD)
N10 G90 G54 G17
N20 G00 X0. Y0. Z1.0 (RAPID TO START)
N30 T01 M06 (TOOL CHANGE)
N40 S8000 M03
N50 G01 X1.0000 Y2.0000 Z-0.5000 F50.0
N60 G01 X3.0000 Y2.0000 Z-0.5000
N70 G02 X4.0000 Y3.0000 I1.0000 J0.0000
N80 G01 X5.0000 Y3.0000
N90 G01 X5.0000 Y5.0000 Z-0.5000
N100 G00 Z1.0 M05
N110 G28 G91 Z0
N120 M30`;

  const EXAMPLE_RIGHT = `O1000 (PART PROGRAM - CAM REPOST V2)
N10 G90 G54 G17
N20 G0 X0. Y0. Z1.0 (RAPID MOVE TO START POSITION)
N30 T1 M6 (TOOL CHANGE)
N40 S8000 M3
N50 G1 X1.0001 Y2.0000 Z-0.5000 F50.0
N60 G1 X3.0005 Y2.0000 Z-0.5000
N70 G02 X4.0000 Y3.0000 I1.0000 J0.0000
N80 G1 X5.0000 Y3.0000
N85 G1 X5.0000 Y4.0000 Z-0.2500
N90 G1 X5.0000 Y5.0000 Z-0.5100
N100 G0 Z1.0 M5
N110 G28 G91 Z0
N120 M30`;

  // === Init ===
  function init() {
    loadSettings();
    applySettingsToUI();
    initLegendToggles();

    Editor.init(
      document.getElementById('left-editor'),
      document.getElementById('right-editor'),
      runDiff
    );

    // Wire inline toolpath separator callbacks
    // A toolpath and its match on the other side share both checkboxes
    const pairedIds = (tpId) => {
      const isRight = tpId.startsWith('R');
      const id = parseInt(isRight ? tpId.slice(1) : tpId, 10);
      const m = currentTpMatches.find(x => (isRight ? x.right : x.left) && (isRight ? x.right : x.left).id === id);
      const ids = [tpId];
      if (m && m.left) ids.push(String(m.left.id));
      if (m && m.right) ids.push('R' + m.right.id);
      return [...new Set(ids)];
    };
    const sepToggle = (tpId, checked) => {
      for (const id of pairedIds(tpId)) {
        if (checked) disabledToolpathIds.delete(id);
        else disabledToolpathIds.add(id);
      }
      applyDecorations();
    };
    const sepClick = (tpId) => {
      // Find the toolpath and scroll to it (use anchorLine for visible position)
      const scrollLine = (tp) => (tp.anchorLine >= 0) ? tp.anchorLine : tp.startLine;
      const isRight = tpId.startsWith('R');
      const id = parseInt(isRight ? tpId.slice(1) : tpId, 10);
      const m = currentTpMatches.find(x => { const t = isRight ? x.right : x.left; return t && t.id === id; });
      const ltp = m ? m.left : (isRight ? null : currentToolpaths.left.find(t => t.id === id));
      const rtp = m ? m.right : (isRight ? currentToolpaths.right.find(t => t.id === id) : null);
      if (ltp) Editor.scrollToLine('left', scrollLine(ltp));
      if (rtp) Editor.scrollToLine('right', scrollLine(rtp));
    };
    const tolToggle = (tpId, checked) => {
      for (const id of pairedIds(tpId)) {
        if (checked) toleranceOffIds.delete(id);
        else toleranceOffIds.add(id);
      }
      applyDecorations();
    };
    const tolToggleAll = (checked) => {
      if (checked) {
        toleranceOffIds.clear();
      } else {
        for (const tp of currentToolpaths.left) toleranceOffIds.add(String(tp.id));
        for (const tp of currentToolpaths.right) toleranceOffIds.add('R' + tp.id);
      }
      Editor.setTolAllActive(checked);
      applyDecorations();
    };
    // Linked dropdown: opening one side opens the other
    const dropdownToggle = (open) => {
      Editor.setDropdownState('left', open);
      Editor.setDropdownState('right', open);
    };
    const cbs = { onClick: sepClick, onToggle: sepToggle, onToleranceToggle: tolToggle, onToleranceToggleAll: tolToggleAll, onDropdownToggle: dropdownToggle };
    Editor.setSeparatorCallbacks('left', cbs);
    Editor.setSeparatorCallbacks('right', cbs);

    bindButtons();
    bindSettings();
    bindKeyboard();
    bindJumpUi();
    // Panes change size when the window or the info panel changes
    window.addEventListener('resize', () => { Editor.refresh(); updateDiffMarkers(); });

    // Restore filenames
    let lf = null, rf = null;
    try {
      lf = localStorage.getItem('gcode-compare-left-filename');
      rf = localStorage.getItem('gcode-compare-right-filename');
    } catch (e) { /* storage blocked */ }
    if (lf) Editor.setFilename('left', lf);
    if (rf) Editor.setFilename('right', rf);
  }

  // === Settings persistence ===
  const SETTINGS_VERSION = 6; // bump when defaults change

  function loadSettings() {
    try {
      const ver = parseInt(localStorage.getItem('gcode-compare-settings-version') || '0');
      if (ver < SETTINGS_VERSION) {
        localStorage.removeItem('gcode-compare-settings');
        localStorage.setItem('gcode-compare-settings-version', String(SETTINGS_VERSION));
        return;
      }
      const saved = localStorage.getItem('gcode-compare-settings');
      if (saved) {
        const parsed = JSON.parse(saved);
        Object.assign(settings, parsed);
      }
    } catch (e) { /* use defaults */ }
  }

  function saveSettings() {
    try {
      localStorage.setItem('gcode-compare-settings-version', String(SETTINGS_VERSION));
      localStorage.setItem('gcode-compare-settings', JSON.stringify(settings));
    } catch (e) { /* storage blocked */ }
  }

  function applySettingsToUI() {
    document.getElementById('opt-ignore-paren-comments').checked = settings.ignoreParenComments;
    document.getElementById('opt-ignore-semi-comments').checked = settings.ignoreSemiComments;
    document.getElementById('opt-ignore-whitespace').checked = settings.ignoreWhitespace;
    document.getElementById('opt-ignore-case').checked = settings.ignoreCase;
    document.getElementById('opt-normalize-gm').checked = settings.normalizeGMCodes;
    document.getElementById('opt-ignore-line-numbers').checked = settings.ignoreLineNumbers;
    document.getElementById('opt-ignore-block-delete').checked = settings.ignoreBlockDelete;
    document.getElementById('opt-decimal-point-matters').checked = settings.decimalPointMatters;
    document.getElementById('minor-threshold-value').textContent = settings.minorThreshold;
    document.getElementById('major-threshold-value').textContent = settings.majorThreshold;
    document.getElementById('opt-sync-scroll').checked = settings.syncScroll;
    document.getElementById('opt-show-var-values').checked = settings.showVarValues;
  }

  // === Button bindings ===
  function bindButtons() {
    document.getElementById('btn-new').addEventListener('click', startNew);

    document.getElementById('btn-open-left').addEventListener('click', () => {
      document.getElementById('file-input-left').click();
    });
    document.getElementById('btn-open-right').addEventListener('click', () => {
      document.getElementById('file-input-right').click();
    });

    document.getElementById('file-input-left').addEventListener('change', (e) => {
      if (e.target.files[0]) Editor.loadFileInto(e.target.files[0], 'left');
      e.target.value = '';
    });
    document.getElementById('file-input-right').addEventListener('change', (e) => {
      if (e.target.files[0]) Editor.loadFileInto(e.target.files[0], 'right');
      e.target.value = '';
    });

    document.getElementById('btn-swap').addEventListener('click', swapPanes);
    document.getElementById('btn-save-left').addEventListener('click', () => saveFile('left'));
    document.getElementById('btn-save-right').addEventListener('click', () => saveFile('right'));
    document.getElementById('btn-example').addEventListener('click', loadExample);

    document.getElementById('btn-prev-diff').addEventListener('click', () => navigateDiff(-1));
    document.getElementById('btn-next-diff').addEventListener('click', () => navigateDiff(1));

    document.getElementById('settings-toggle').addEventListener('click', toggleSettings);
    document.getElementById('stat-settings').addEventListener('click', toggleSettings);
    document.getElementById('stat-decimal').addEventListener('click', nextNoDecimal);

    // Clickable diff gutter — jump both editors to the diff nearest the click
    document.getElementById('diff-markers').addEventListener('click', (e) => {
      if (diffPositions.length === 0) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const fraction = (e.clientY - rect.top) / rect.height;
      const targetRow = fraction * Math.max(1, Editor.getTotalRows('left'));
      let best = null, bestDist = Infinity;
      for (const i of diffPositions) {
        const dist = Math.abs(opRow(currentDiff[i]) - targetRow);
        if (dist < bestDist) { bestDist = dist; best = currentDiff[i]; }
      }
      if (!best) return;
      if (best.leftIdx !== undefined) Editor.scrollToLine('left', best.leftIdx);
      if (best.rightIdx !== undefined) Editor.scrollToLine('right', best.rightIdx);
    });
  }

  // === Settings bindings ===
  function bindSettings() {
    const checkboxMap = {
      'opt-ignore-paren-comments': 'ignoreParenComments',
      'opt-ignore-semi-comments': 'ignoreSemiComments',
      'opt-ignore-whitespace': 'ignoreWhitespace',
      'opt-ignore-case': 'ignoreCase',
      'opt-normalize-gm': 'normalizeGMCodes',
      'opt-ignore-line-numbers': 'ignoreLineNumbers',
      'opt-ignore-block-delete': 'ignoreBlockDelete',
      'opt-decimal-point-matters': 'decimalPointMatters',
      'opt-sync-scroll': 'syncScroll',
      'opt-show-var-values': 'showVarValues'
    };

    for (const [id, key] of Object.entries(checkboxMap)) {
      document.getElementById(id).addEventListener('change', (e) => {
        settings[key] = e.target.checked;
        saveSettings();
        if (key === 'syncScroll') {
          Editor.setSyncScroll(e.target.checked);
        } else if (key === 'showVarValues') {
          applyAnnotations();
        } else {
          runDiff();
        }
      });
    }

    // Stepper buttons for thresholds
    document.querySelectorAll('.stepper-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.target;
        const dir = parseInt(btn.dataset.dir);

        if (target === 'minor-tol') {
          const steps = [0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1];
          let idx = steps.indexOf(settings.minorThreshold);
          if (idx < 0) idx = 2;
          idx = Math.max(0, Math.min(steps.length - 1, idx + dir));
          settings.minorThreshold = steps[idx];
          document.getElementById('minor-threshold-value').textContent = settings.minorThreshold;
        } else if (target === 'major-tol') {
          const steps = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1.0];
          let idx = steps.indexOf(settings.majorThreshold);
          if (idx < 0) idx = 2;
          idx = Math.max(0, Math.min(steps.length - 1, idx + dir));
          settings.majorThreshold = steps[idx];
          document.getElementById('major-threshold-value').textContent = settings.majorThreshold;
        }

        saveSettings();
        runDiff();
      });
    });
  }

  // === Keyboard shortcuts ===
  function bindKeyboard() {
    document.addEventListener('keydown', (e) => {
      if (e.key === 'F7' && !e.shiftKey) {
        e.preventDefault();
        navigateDiff(1);
      } else if (e.key === 'F7' && e.shiftKey) {
        e.preventDefault();
        navigateDiff(-1);
      }
    });
  }

  // === Helpers ===
  function decoType(opType) {
    switch (opType) {
      case 'critical': return 'major';
      case 'workoffset': return 'workoffset';
      case 'bigmove': return 'bigmove';
      case 'minor': return 'minor';
      case 'added': return 'added';
      case 'removed': return 'removed';
      case 'tolerance': return 'tolerance';
      // Anything unexpected is shown red rather than hidden
      default: return 'major';
    }
  }

  // === Toolpath helpers ===
  function buildTpLabelParts(tp) {
    const tags = (summaryByTp.get(tp) || {}).tags || [];
    if (tp.type === 'preamble') return { nNumber: '', tool: '', desc: 'Program Header', status: tags };
    if (tp.type === 'program_end') return { nNumber: '', tool: '', desc: 'Program End', status: tags };
    const nNumber = tp.nNumber || '';
    const tool = tp.toolNumber !== null ? 'T' + tp.toolNumber : '';
    const descParts = [];
    if (tp.name) descParts.push(tp.name);
    if (tp.opType) descParts.push(tp.opType);
    const desc = descParts.join(' | ') || 'Section ' + tp.id;
    const sum = summaryByTp.get(tp);
    return { nNumber, tool, desc, note: movedNote(tp), status: sum ? sum.tags : [] };
  }

  /** "moved: op 2 → op 1 · same code" for a toolpath whose order changed. */
  function movedNote(tp) {
    if (!tp.movedPeer) return '';
    const pos = (t, list) => list.filter(x => x.type === 'toolpath').indexOf(t) + 1;
    const inLeft = currentToolpaths.left.includes(tp);
    const l = inLeft ? tp : tp.movedPeer, r = inLeft ? tp.movedPeer : tp;
    const n = tp.movedDiffs || 0;
    return `\u2195 moved: op ${pos(l, currentToolpaths.left)} \u2192 op ${pos(r, currentToolpaths.right)} \u00B7 ` +
      (n ? `${n} line${n === 1 ? '' : 's'} differ` : 'same code');
  }

  function buildTpLabel(tp) {
    const p = buildTpLabelParts(tp);
    const parts = [];
    if (p.nNumber) parts.push(p.nNumber);
    if (p.tool) parts.push(p.tool);
    if (p.desc) parts.push(p.desc);
    return parts.join(' - ') || 'Section ' + tp.id;
  }

  // === Toolpath section filtering ===
  function getToolpathForLine(lineIdx, toolpaths) {
    for (let s = toolpaths.length - 1; s >= 0; s--) {
      if (lineIdx >= toolpaths[s].startLine) return toolpaths[s];
    }
    return toolpaths[0] || null;
  }

  /**
   * Effective op type for display, considering the toolpath's TOL checkbox.
   * TOL on (default): within-tolerance diffs stay 'tolerance' (faint, not counted).
   * TOL off: within-tolerance diffs are shown as 'minor' so every change is visible.
   * Severity rules themselves live in diff-engine.js (classifyTokens).
   */
  function effectiveType(op) {
    if (op.type === 'accepted') return showAccepted ? op.acceptedType : 'tolerance';
    if (op.type !== 'tolerance') return op.type;
    return isToleranceOff(op) ? 'minor' : 'tolerance';
  }

  function isToleranceOff(op) {
    if (toleranceOffIds.size === 0) return false;
    if (op.leftIdx !== undefined) {
      const tp = getToolpathForLine(op.leftIdx, currentToolpaths.left);
      return !!tp && toleranceOffIds.has(String(tp.id));
    }
    if (op.rightIdx !== undefined) {
      const tp = getToolpathForLine(op.rightIdx, currentToolpaths.right);
      return !!tp && toleranceOffIds.has('R' + tp.id);
    }
    return false;
  }

  function findCorrespondingLine(unmatchedEntry, targetSide, matches, lineCount) {
    const unmatchedIdx = matches.indexOf(unmatchedEntry);
    for (let i = unmatchedIdx + 1; i < matches.length; i++) {
      if (matches[i][targetSide]) return matches[i][targetSide].startLine;
    }
    return lineCount;
  }

  function isOpDisabled(op) {
    if (disabledToolpathIds.size === 0) return false;
    if (op.leftIdx !== undefined) {
      const tp = getToolpathForLine(op.leftIdx, currentToolpaths.left);
      if (tp && disabledToolpathIds.has(String(tp.id))) return true;
    }
    if (op.rightIdx !== undefined && op.leftIdx === undefined) {
      const tp = getToolpathForLine(op.rightIdx, currentToolpaths.right);
      if (tp && disabledToolpathIds.has('R' + tp.id)) return true;
    }
    return false;
  }

  // === Remembering per-toolpath choices across re-compares ===
  // A toolpath is identified by side + name/op/tool + how many times that
  // label appeared before it, so choices survive edits and re-posts.
  function toolpathKeys(toolpaths, prefix) {
    const seen = {};
    const map = new Map(); // id string -> key
    for (const tp of toolpaths) {
      const label = tp.type + '|' + (tp.name || '') + '|' + (tp.opType || '') + '|' + tp.toolNumber;
      seen[label] = (seen[label] || 0) + 1;
      map.set(prefix + tp.id, prefix + label + '#' + seen[label]);
    }
    return map;
  }

  function allKeys(toolpaths) {
    const m = toolpathKeys(toolpaths.left, '');
    for (const [k, v] of toolpathKeys(toolpaths.right, 'R')) m.set(k, v);
    return m;
  }

  function idsToKeys(ids, toolpaths) {
    const m = allKeys(toolpaths);
    const out = new Set();
    for (const id of ids) if (m.has(id)) out.add(m.get(id));
    return out;
  }

  function keysToIds(keys, toolpaths) {
    const out = new Set();
    for (const [id, key] of allKeys(toolpaths)) if (keys.has(key)) out.add(id);
    return out;
  }

  // === Core diff execution ===
  function runDiff() {
    const leftText = Editor.getValue('left');
    const rightText = Editor.getValue('right');

    if (!leftText && !rightText) {
      currentDiff = [];
      lastDiffResult = null;
      updateAcceptBanner();
      clearDecorations();
      applyAnnotations();
      if (typeof HoverHelp !== 'undefined') HoverHelp.refresh();
      updateStatusBar({ workoffset: 0, critical: 0, minor: 0, added: 0, removed: 0 }, 0, 0);
      return;
    }

    const leftLines = leftText.split('\n');
    const rightLines = rightText.split('\n');

    // Drop IF tests whose line was edited or moved
    let pruned = false;
    for (const [side, lines] of [['left', leftLines], ['right', rightLines]]) {
      for (const [line, a] of assumptions[side]) {
        if (lines[line] !== a.raw) { assumptions[side].delete(line); pruned = true; }
      }
    }
    if (pruned) updateTestBanner();

    // Run semantic diff engine
    const diffResult = DiffEngine.computeSemanticDiff(leftLines, rightLines, {
      assumeLeft: assumptions.left,
      assumeRight: assumptions.right,
      accepts: new Set(accepts.keys()),
      rules: settings,
      minorThreshold: settings.minorThreshold,
      majorThreshold: settings.majorThreshold
    });
    currentDiff = diffResult.ops;
    lastDiffResult = diffResult;
    updateAcceptBanner(); // built-in accepts show only when they match these files
    const prevToolpaths = currentToolpaths;
    currentToolpaths = { left: diffResult.leftToolpaths, right: diffResult.rightToolpaths };
    currentTpMatches = diffResult.tpMatches || [];
    // Grouped change summary; a uniform shift must be at least the minor threshold
    lastSummaries = DiffEngine.summarizeChanges(diffResult, { minShift: settings.minorThreshold });
    summaryByTp = new Map();
    for (const s of lastSummaries) {
      if (s.left) summaryByTp.set(s.left, s);
      if (s.right) summaryByTp.set(s.right, s);
    }

    // Carry hide/TOL choices over to the new toolpath list (matched by name)
    const prevDisabled = idsToKeys(disabledToolpathIds, prevToolpaths);
    const prevTolOff = idsToKeys(toleranceOffIds, prevToolpaths);
    disabledToolpathIds = keysToIds(prevDisabled, currentToolpaths);
    toleranceOffIds = keysToIds(prevTolOff, currentToolpaths);
    Editor.setTolAllActive(toleranceOffIds.size === 0);

    // Apply decorations and update UI
    applyDecorations();
    applyAnnotations();
    if (typeof HoverHelp !== 'undefined') HoverHelp.refresh();
  }

  // === Variable values shown after macro lines ===
  function fmtValue(v) {
    if (v === null) return 'empty';
    if (typeof v !== 'number') return '?';
    return String(+v.toFixed(4));
  }

  /** "→ X1.5 Y?" after a line that uses #variables; "= 4" after an assignment. */
  function lineNote(p) {
    if (p.macroSkipped) return '  \u21b7 skipped by GOTO';
    const parts = [];
    if (p.cond) {
      parts.push(p.cond.assumed ? (p.cond.value ? 'TRUE (testing)' : 'FALSE (testing)')
        : p.cond.value === 1 ? 'true' : p.cond.value === 0 ? 'false' : '?');
    }
    if (p.resolved) {
      for (const L of Object.keys(p.resolved)) parts.push(L + fmtValue(p.resolved[L]));
    }
    if (p.assigned) {
      // Plain "#101=1.5" needs no note; "#102=#101*2" does
      const rhs = p.raw.replace(/\([^)]*\)?/g, '').replace(/;.*$/, '').split('=').slice(1).join('=').trim();
      const plain = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(rhs) && p.assigned.index !== undefined;
      if (!plain) parts.push((p.assigned.index !== undefined ? '#' + p.assigned.index : '#?') + ' = ' + fmtValue(p.assigned.value));
    }
    let note = parts.length ? '  \u2192 ' + parts.join(' ') : '';
    if (p.alarmStop) note += p.alarmStop === true ? '  \u26d4 alarm stops the program here'
      : '  \u26d4 alarm stops the program here (if this / line runs)';
    return note;
  }

  function annotationsFor(parsed) {
    const out = {};
    if (!parsed) return out;
    for (let i = 0; i < parsed.length; i++) {
      const p = parsed[i];
      if (!p.resolved && !p.assigned && !p.macroSkipped && !p.cond && !p.alarmStop) continue;
      const note = lineNote(p);
      if (note) out[i] = note;
    }
    return out;
  }

  // === Accepted changes ("find and accept") ===
  /** Token diffs to highlight: accepted ones are left plain unless shown. */
  function shownTokenDiffs(op) {
    if (showAccepted || !op.tokenDiffs) return op.tokenDiffs;
    return op.tokenDiffs.filter(d => !d.accepted);
  }

  /** Changes under column col of a line that can be accepted: [{ key, label, accepted }]. */
  function acceptOptions(side, line, col) {
    const idxKey = side === 'left' ? 'leftIdx' : 'rightIdx';
    const tokKey = side === 'left' ? 'leftTokens' : 'rightTokens';
    const op = currentDiff.find(o => o[idxKey] === line && o.tokenDiffs &&
      o.leftIdx !== undefined && o.rightIdx !== undefined);
    if (!op) return [];
    const out = [];
    for (const d of op.tokenDiffs) {
      if (!d.accepted && (op.type === 'tolerance' || op.type === 'equal')) continue;
      const toks = d[tokKey] || [];
      if (!toks.some(t => col >= t.start && col < t.end)) continue;
      const key = DiffEngine.acceptKey(d);
      if (!key || out.some(o => o.key === key)) continue;
      out.push({ key, label: accepts.get(key) || DiffEngine.acceptLabel(d), accepted: accepts.has(key) });
    }
    return out;
  }

  function toggleAccept(key, label) {
    if (accepts.has(key)) accepts.delete(key);
    else accepts.set(key, label);
    runDiff();
    updateAcceptBanner();
  }

  /** keepBuiltIn: New / Swap keep the built-in accepts; Clear all removes them too. */
  function clearAccepts(rerun, keepBuiltIn = true) {
    const had = accepts.size > 0;
    accepts = keepBuiltIn ? new Map(BUILT_IN_ACCEPTS) : new Map();
    showAccepted = false;
    updateAcceptBanner();
    if (had && rerun) runDiff();
  }

  /** Lines each accept rule matched in the last compare. */
  function acceptCounts() {
    const n = new Map();
    for (const op of currentDiff) {
      if (!op.tokenDiffs) continue;
      const seen = new Set();
      for (const d of op.tokenDiffs) {
        if (!d.accepted) continue;
        const k = DiffEngine.acceptKey(d);
        if (seen.has(k)) continue;
        seen.add(k);
        n.set(k, (n.get(k) || 0) + 1);
      }
    }
    return n;
  }

  function updateAcceptBanner() {
    const el = document.getElementById('accept-banner');
    if (!el) return;
    const counts = acceptCounts();
    // Built-in accepts are listed only when they matched something in these files
    const shown = [...accepts].filter(([key]) => !BUILT_IN_ACCEPTS.has(key) || counts.get(key));
    if (!shown.length) { el.hidden = true; el.innerHTML = ''; return; }
    const items = shown.map(([key, label]) => {
      const auto = BUILT_IN_ACCEPTS.has(key);
      return `<button data-key="${escAttr(key)}" title="${auto ? 'Accepted automatically (known post difference). ' : ''}Stop accepting this change">` +
        `${auto ? 'auto: ' : ''}${escHtml(label)} (${counts.get(key) || 0}) \u2715</button>`;
    });
    el.hidden = false;
    el.innerHTML = `<span title="Exact old \u2192 new changes you accepted. Whole file. Not saved.">Accepted:</span>${items.join('')}` +
      `<button data-show="1" title="Show accepted changes in their normal colors">${showAccepted ? 'Hide' : 'Show'}</button>` +
      `<button data-clear-all="1">Clear all</button>`;
  }

  function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escAttr(s) { return escHtml(s).replace(/"/g, '&quot;'); }

  // === IF tests ("what if this condition is true / false") ===
  function setAssumption(side, line, value) {
    const lines = Editor.getValue(side).split('\n');
    if (line < 0 || line >= lines.length) return;
    if (value === null) assumptions[side].delete(line);
    else assumptions[side].set(line, { raw: lines[line], value: !!value });
    runDiff();
    updateTestBanner();
  }

  function clearAssumptions(rerun) {
    const had = assumptions.left.size + assumptions.right.size > 0;
    assumptions = { left: new Map(), right: new Map() };
    updateTestBanner();
    if (had && rerun) runDiff();
  }

  function updateTestBanner() {
    const el = document.getElementById('test-banner');
    if (!el) return;
    const items = [];
    for (const side of ['left', 'right']) {
      for (const [line, a] of [...assumptions[side].entries()].sort((x, y) => x[0] - y[0])) {
        items.push(`<button data-side="${side}" data-line="${line}" title="Clear this test">` +
          `${side === 'left' ? 'L' : 'R'}${line + 1} = ${a.value ? 'TRUE' : 'FALSE'} \u2715</button>`);
      }
    }
    if (!items.length) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = `<span title="Values below these lines follow your choice">Testing IF:</span>${items.join('')}` +
      `<button data-clear-all="1">Clear all</button>`;
  }

  // === Jumping (GOTO / M99 P targets) ===
  let backTimer = null;
  function jumpTo(side, line, fromLine) {
    Editor.scrollToLine(side, line);
    Editor.flashLine(side, line);
    const btn = document.getElementById('jump-back');
    if (!btn) return;
    clearTimeout(backTimer);
    if (fromLine === undefined || fromLine === null || fromLine === line) { btn.hidden = true; return; }
    btn.textContent = `\u2190 Back to line ${fromLine + 1}`;
    btn.dataset.side = side;
    btn.dataset.line = fromLine;
    btn.hidden = false;
    backTimer = setTimeout(() => { btn.hidden = true; }, 15000);
  }

  function bindJumpUi() {
    const back = document.getElementById('jump-back');
    if (back) back.addEventListener('click', () => {
      back.hidden = true;
      jumpTo(back.dataset.side, parseInt(back.dataset.line, 10));
    });
    const banner = document.getElementById('test-banner');
    if (banner) banner.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.clearAll) clearAssumptions(true);
      else setAssumption(b.dataset.side, parseInt(b.dataset.line, 10), null);
    });
    const acc = document.getElementById('accept-banner');
    if (acc) acc.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.clearAll) { clearAccepts(true, false); return; }
      if (b.dataset.show) { showAccepted = !showAccepted; applyDecorations(); updateAcceptBanner(); return; }
      if (b.dataset.key) toggleAccept(b.dataset.key);
    });
  }

  function applyAnnotations() {
    const on = settings.showVarValues && lastDiffResult;
    const left = on ? annotationsFor(lastDiffResult.leftParsed) : {};
    const right = on ? annotationsFor(lastDiffResult.rightParsed) : {};
    // Diff notes (arc R vs I/J/K, rotary one turn apart) always show
    const add = (out, line, note) => { out[line] = out[line] ? out[line] + '   ' + note : note; };
    for (const op of (lastDiffResult ? lastDiffResult.ops : [])) {
      if (!op.tokenDiffs) continue;
      for (const d of op.tokenDiffs) {
        if (!d.note) continue;
        const text = '  \u26A0 ' + d.note;
        if (op.leftIdx !== undefined) add(left, op.leftIdx, text);
        if (op.rightIdx !== undefined) add(right, op.rightIdx, text);
      }
    }
    Editor.setAnnotations('left', left);
    Editor.setAnnotations('right', right);
  }

  /** 'in' / 'mm' from the first G20 / G21 in a file, or '' if none. */
  function unitsOf(parsed) {
    if (!parsed) return '';
    for (const p of parsed) {
      for (const g of p.gCodes) {
        const n = parseFloat(g.substring(1));
        if (n === 20) return 'in';
        if (n === 21) return 'mm';
      }
    }
    return '';
  }

  /**
   * Build decorations from currentDiff, applying toolpath filtering.
   * Called from runDiff() and when toolpath toggles change.
   */
  function applyDecorations() {
    const leftText = Editor.getValue('left');
    const rightText = Editor.getValue('right');
    const leftLineCount = leftText ? leftText.split('\n').length : 0;
    const rightLineCount = rightText ? rightText.split('\n').length : 0;

    // Build disabled line sets for editor dimming
    const leftDisabled = new Set();
    const rightDisabled = new Set();
    for (const tp of currentToolpaths.left) {
      if (disabledToolpathIds.has(String(tp.id))) {
        for (let l = tp.startLine; l <= tp.endLine && l < leftLineCount; l++) leftDisabled.add(l);
      }
    }
    for (const tp of currentToolpaths.right) {
      if (disabledToolpathIds.has('R' + tp.id)) {
        for (let l = tp.startLine; l <= tp.endLine && l < rightLineCount; l++) rightDisabled.add(l);
      }
    }

    // Un-disable lines with must-surface diffs — they show through hidden toolpaths
    for (const op of currentDiff) {
      if (!op.alwaysShow) continue;
      if (op.leftIdx !== undefined) leftDisabled.delete(op.leftIdx);
      if (op.rightIdx !== undefined) rightDisabled.delete(op.rightIdx);
    }

    const leftDecos = [];
    const rightDecos = [];
    diffPositions = [];

    // Stats count only what is actually shown
    const stats = { workoffset: 0, critical: 0, bigmove: 0, minor: 0, added: 0, removed: 0 };

    for (let i = 0; i < currentDiff.length; i++) {
      const op = currentDiff[i];
      const disabled = isOpDisabled(op);

      // Resolve effective type considering per-toolpath tolerance setting
      const etype = effectiveType(op);

      // One-sided ops: optionally skip decoration
      if (etype === 'added') {
        if (disabled && !op.alwaysShow) continue;
        const cat = op.workOffset ? 'workoffset' : 'added';
        if (op.workOffset) stats.workoffset++; else stats.added++;
        if (hiddenCats.has(cat)) { rightDecos.push({ line: op.rightIdx, type: 'tolerance' }); continue; }
        rightDecos.push({ line: op.rightIdx, type: cat });
        diffPositions.push(i);
        continue;
      }
      if (etype === 'removed') {
        if (disabled && !op.alwaysShow) continue;
        const cat = op.workOffset ? 'workoffset' : 'removed';
        if (op.workOffset) stats.workoffset++; else stats.removed++;
        if (hiddenCats.has(cat)) { leftDecos.push({ line: op.leftIdx, type: 'tolerance' }); continue; }
        leftDecos.push({ line: op.leftIdx, type: cat });
        diffPositions.push(i);
        continue;
      }

      // Header / label comment on one side only: faint mark, not counted or navigated
      if (etype === 'ignored') {
        if (disabled) continue;
        if (op.leftIdx !== undefined) leftDecos.push({ line: op.leftIdx, type: 'ignored' });
        else rightDecos.push({ line: op.rightIdx, type: 'ignored' });
        continue;
      }

      // Both-sides ops: skip entirely if disabled
      if (disabled && !op.alwaysShow) continue;

      const hasBothSides = op.leftIdx !== undefined && op.rightIdx !== undefined;
      if (etype === 'equal' || hasBothSides) {
        if (etype !== 'equal') {
          const dt = decoType(etype);
          // A category switched off in the legend looks like a within-tolerance line
          const hidden = hiddenCats.has(dt);
          const shownType = hidden ? 'tolerance' : dt;
          const tds = shownTokenDiffs(op);
          leftDecos.push({ line: op.leftIdx, type: shownType, tokenDiffs: tds });
          rightDecos.push({ line: op.rightIdx, type: shownType, tokenDiffs: tds });
          // Tolerance diffs get decoration but NOT navigation/stats.
          // Hidden categories still count, but get no gutter mark or F7 stop.
          if (etype !== 'tolerance') {
            if (!hidden) diffPositions.push(i);
            if (dt === 'workoffset') stats.workoffset++;
            else if (dt === 'minor') stats.minor++;
            else if (dt === 'bigmove') stats.bigmove++;
            else stats.critical++;
          }
        }
      }
    }

    // Build toolpath separator data for inline display
    // Use anchorLine (comment/G100 line) not startLine (expanded preamble)
    // Match index for each toolpath: lets the two dropdown lists line up
    const pairOf = new Map();
    currentTpMatches.forEach((m, k) => { if (m.left) pairOf.set(m.left, k); if (m.right) pairOf.set(m.right, k); });
    const leftSeparators = {};
    for (const tp of currentToolpaths.left) {
      const sepLine = (tp.anchorLine >= 0) ? tp.anchorLine : tp.startLine;
      leftSeparators[sepLine] = {
        id: String(tp.id),
        pairKey: pairOf.get(tp),
        label: buildTpLabel(tp),
        labelParts: buildTpLabelParts(tp),
        disabled: disabledToolpathIds.has(String(tp.id)),
        toleranceEnabled: !toleranceOffIds.has(String(tp.id))
      };
    }
    const rightSeparators = {};
    for (const tp of currentToolpaths.right) {
      const sepLine = (tp.anchorLine >= 0) ? tp.anchorLine : tp.startLine;
      rightSeparators[sepLine] = {
        id: 'R' + tp.id,
        pairKey: pairOf.get(tp),
        label: buildTpLabel(tp),
        labelParts: buildTpLabelParts(tp),
        disabled: disabledToolpathIds.has('R' + tp.id),
        toleranceEnabled: !toleranceOffIds.has('R' + tp.id)
      };
    }

    // Add placeholder separators for unmatched toolpaths on the opposite side.
    // IDs match the real toolpath convention so isOpDisabled() works without changes.
    // Each header pair is also a sync point so the bars sit side by side.
    const sepLineOf = tp => (tp.anchorLine >= 0) ? tp.anchorLine : tp.startLine;
    const headerPoints = [];
    for (const match of currentTpMatches) {
      if (match.left && !match.right) {
        let rightLine = findCorrespondingLine(match, 'right', currentTpMatches, rightLineCount);
        while (rightLine > 0 && rightSeparators[rightLine]) rightLine--;
        if (!rightSeparators[rightLine]) {
          headerPoints.push([sepLineOf(match.left), rightLine]);
          rightSeparators[rightLine] = {
            id: String(match.left.id),
            label: buildTpLabel(match.left) + ' (not in file)',
            labelParts: buildTpLabelParts(match.left),
            disabled: disabledToolpathIds.has(String(match.left.id)),
            toleranceEnabled: !toleranceOffIds.has(String(match.left.id)),
            placeholder: true
          };
        }
      } else if (!match.left && match.right) {
        let leftLine = findCorrespondingLine(match, 'left', currentTpMatches, leftLineCount);
        while (leftLine > 0 && leftSeparators[leftLine]) leftLine--;
        if (!leftSeparators[leftLine]) {
          headerPoints.push([leftLine, sepLineOf(match.right)]);
          leftSeparators[leftLine] = {
            id: 'R' + match.right.id,
            label: buildTpLabel(match.right) + ' (not in file)',
            labelParts: buildTpLabelParts(match.right),
            disabled: disabledToolpathIds.has('R' + match.right.id),
            toleranceEnabled: !toleranceOffIds.has('R' + match.right.id),
            placeholder: true
          };
        }
      }
    }

    for (const match of currentTpMatches) {
      if (match.left && match.right) headerPoints.push([sepLineOf(match.left), sepLineOf(match.right)]);
    }

    // Padding rows so matched lines and header bars share a screen row
    const pad = DiffEngine.alignRows(currentDiff, leftLineCount, rightLineCount,
      leftSeparators, rightSeparators, headerPoints);
    Editor.setDecorations('left', leftDecos, pad.left, leftDisabled, leftSeparators, pad.leftBelowSep);
    Editor.setDecorations('right', rightDecos, pad.right, rightDisabled, rightSeparators, pad.rightBelowSep);

    // Update diff markers in center gutter
    updateDiffMarkers();

    updateStatusBar(stats, leftLineCount, rightLineCount);

    // Reset diff navigation
    currentDiffIndex = -1;
  }

  function clearDecorations() {
    Editor.setDecorations('left', [], {});
    Editor.setDecorations('right', [], {});
    document.getElementById('diff-markers').innerHTML = '';
  }

  /** Display row of an op (both panes have the same row count). */
  function opRow(op) {
    return op.leftIdx !== undefined ? Editor.getDisplayRow('left', op.leftIdx)
                                    : Editor.getDisplayRow('right', op.rightIdx);
  }

  // === Legend: click a category to hide / show it ===
  function initLegendToggles() {
    try {
      const saved = JSON.parse(localStorage.getItem('gcode-compare-hidden-cats') || '[]');
      hiddenCats = new Set(saved.filter(c => HIDEABLE_CATS.includes(c)));
    } catch (e) { hiddenCats = new Set(); }
    document.querySelectorAll('#color-legend .legend-item[data-cat]').forEach(el => {
      const cat = el.dataset.cat;
      el.classList.add('legend-toggle');
      el.setAttribute('role', 'button');
      el.tabIndex = 0;
      const sync = () => {
        const off = hiddenCats.has(cat);
        el.classList.toggle('legend-off', off);
        el.setAttribute('aria-pressed', String(!off));
        el.title = off ? 'Hidden: no gutter mark, skipped by F7. Click to show.'
                       : 'Click to hide: no gutter mark, skipped by F7.';
      };
      const flip = () => {
        if (hiddenCats.has(cat)) hiddenCats.delete(cat); else hiddenCats.add(cat);
        try { localStorage.setItem('gcode-compare-hidden-cats', JSON.stringify([...hiddenCats])); } catch (e) {}
        sync();
        applyDecorations();
      };
      el.addEventListener('click', flip);
      el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } });
      sync();
    });
  }

  function updateDiffMarkers() {
    const container = document.getElementById('diff-markers');
    const height = container.clientHeight || 400;
    const totalRows = Editor.getTotalRows('left');
    if (diffPositions.length === 0 || totalRows === 0) { container.innerHTML = ''; return; }

    let html = '';
    const seen = new Set();

    // Same set of diffs as F7 navigation, placed by their real position
    for (const i of diffPositions) {
      const op = currentDiff[i];
      const etype = effectiveType(op);
      const dt = op.workOffset ? 'workoffset' : decoType(etype);
      const top = Math.round((opRow(op) / totalRows) * height);
      const key = `${top}-${dt}`;
      if (seen.has(key)) continue;
      seen.add(key);
      html += `<div class="diff-marker ${dt}" style="top:${top}px"></div>`;
    }

    container.innerHTML = html;
  }

  function updateStatusBar(stats, leftLines, rightLines) {
    document.getElementById('stat-workoffset').textContent = stats.workoffset || 0;
    document.getElementById('stat-major').textContent = stats.critical;
    document.getElementById('stat-bigmove').textContent = stats.bigmove;
    document.getElementById('stat-minor-count').textContent = stats.minor;
    document.getElementById('stat-lines-left').textContent = leftLines;
    document.getElementById('stat-lines-right').textContent = rightLines;

    // Toolpath counts (only real toolpaths, not preamble/end)
    const leftTpCount = currentToolpaths.left.filter(t => t.type === 'toolpath').length;
    const rightTpCount = currentToolpaths.right.filter(t => t.type === 'toolpath').length;
    const tpLeftEl = document.getElementById('stat-toolpaths-left');
    const tpRightEl = document.getElementById('stat-toolpaths-right');
    if (tpLeftEl) tpLeftEl.textContent = leftTpCount;
    if (tpRightEl) tpRightEl.textContent = rightTpCount;

    // Units (G20 inch / G21 mm) per file
    const uEl = document.getElementById('stat-units');
    if (uEl) {
      const uL = leftLines ? unitsOf(lastDiffResult && lastDiffResult.leftParsed) : '';
      const uR = rightLines ? unitsOf(lastDiffResult && lastDiffResult.rightParsed) : '';
      const differ = uL && uR && uL !== uR;
      uEl.textContent = (uL || uR) ? (uL || 'not set') + ' / ' + (uR || 'not set') :
        (leftLines || rightLines) ? 'not in file' : '–';
      uEl.classList.toggle('status-units-differ', !!differ);
      uEl.title = differ ? 'Units differ: one file is inch (G20), the other metric (G21)'
        : (uL || uR) ? 'Units from G20 (inch) / G21 (mm): left / right'
        : 'No G20 / G21 in the files: the machine uses its own default units';
    }

    updateSettingsIndicator();
    updateDecimalIndicator(leftLines, rightLines);
    updateLayoutIndicator(leftLines, rightLines);

    // Warnings: line count, toolpath order
    const center = document.getElementById('status-center');
    const warn = [];
    const unsplit = (side, n) => n > 0 ? `\u26A0 ${side}: ${n} tool call${n > 1 ? 's' : ''} not split into toolpaths \u2014 post layout not recognized` : '';
    if (lastDiffResult && leftLines > 0) warn.push(unsplit('Left', (lastDiffResult.leftLayout || {}).unsplit || 0));
    if (lastDiffResult && rightLines > 0) warn.push(unsplit('Right', (lastDiffResult.rightLayout || {}).unsplit || 0));
    if (leftLines > 0 && rightLines > 0) {
      const ratio = Math.abs(leftLines - rightLines) / Math.max(leftLines, rightLines);
      if (ratio > 0.1) warn.push('\u26A0 Line count differs significantly \u2014 verify correct files are loaded');
      const moved = currentToolpaths.left.filter(t => t.movedPeer).length;
      if (moved) warn.push(`\u26A0 Toolpath order changed (${moved} moved)`);
    }
    center.textContent = warn.filter(Boolean).join('   ');
  }

  /** Status bar: which post layout each file was read with (see segmentIntoToolpaths). */
  const LAYOUT_NAMES = {
    'divider': 'divider',
    'blank-comments': 'old',
    'name-first': 'v7.2',
    'single-comment': 'stock',
    'g100-only': 'G100 only',
    'sections': 'comments only'
  };
  const LAYOUT_HINTS = {
    'divider': 'divider: (----------) starts each toolpath (APW M v8.8.1+, R v2.1+)',
    'blank-comments': 'old (APW M post v5.1 and older): blank line, (job - tool), (op name)',
    'name-first': 'v7.2: blank line, (op name), setup lines, (job - tool), (strategy)',
    'single-comment': 'stock (Speedio M / R650 modified-header posts): blank line, (op name), setup lines, G100. Not yet checked on a real file: check toolpath labels',
    'g100-only': 'G100 only: no toolpath name comments found, split at tool calls',
    'sections': 'comments only: no tool calls found, split at long comments'
  };
  function updateLayoutIndicator(leftLines, rightLines) {
    const el = document.getElementById('stat-layout');
    if (!el) return;
    const r = lastDiffResult;
    const one = (info, n) => !n ? '–' : (info && info.layout ? (LAYOUT_NAMES[info.layout] || info.layout) : 'none');
    const L = r && r.leftLayout, R = r && r.rightLayout;
    el.textContent = one(L, leftLines) + ' / ' + one(R, rightLines);
    const hint = (side, info, n) => n && info && info.layout ? `${side}: ${LAYOUT_HINTS[info.layout] || info.layout}` +
      (info.unsplit ? ` \u2014 ${info.unsplit} of ${info.toolCalls} tool calls not split` : '') : '';
    el.title = ['How each file was split into toolpaths', hint('Left', L, leftLines), hint('Right', R, rightLines)]
      .filter(Boolean).join('\n');
    el.classList.toggle('status-warn', !!((L && L.unsplit && leftLines) || (R && R.unsplit && rightLines)));
  }

  /** Status bar: shows when any compare setting is not the factory default. */
  function updateSettingsIndicator() {
    const el = document.getElementById('stat-settings');
    if (!el) return;
    const fmt = v => typeof v === 'boolean' ? (v ? 'ON' : 'OFF') : String(v);
    const changed = Object.keys(SETTING_LABELS).filter(k => settings[k] !== DEFAULT_SETTINGS[k]);
    el.classList.toggle('status-warn', changed.length > 0);
    el.textContent = changed.length ? `\u26A0 Settings changed (${changed.length})` : 'Settings: default';
    el.title = changed.length
      ? 'Not the default settings:\n' + changed.map(k =>
          `\u2022 ${SETTING_LABELS[k]}: ${fmt(settings[k])} (default ${fmt(DEFAULT_SETTINGS[k])})`).join('\n') +
        '\nClick to open settings.'
      : 'All compare settings are at their defaults. Click to open settings.';
  }

  /**
   * Status bar: is the no-decimal check on, and how many lines have a word
   * like X1 (no decimal point). Counted either way; the compare is unchanged.
   */
  function updateDecimalIndicator(leftLines, rightLines) {
    const el = document.getElementById('stat-decimal');
    if (!el) return;
    noDecimalLines = [];
    const words = { left: new Set(), right: new Set() };
    if (lastDiffResult) {
      for (const side of ['left', 'right']) {
        const parsed = side === 'left' ? lastDiffResult.leftParsed : lastDiffResult.rightParsed;
        if (!(side === 'left' ? leftLines : rightLines) || !parsed) continue;
        parsed.forEach((p, line) => {
          const w = DiffEngine.noDecimalWords(p);
          if (w.length) { noDecimalLines.push({ side, line }); w.forEach(t => words[side].add(t.text.trim())); }
        });
      }
    }
    noDecimalIdx = -1;
    const on = settings.decimalPointMatters;
    const n = noDecimalLines.length;
    el.textContent = `No-decimal check: ${on ? 'ON' : 'OFF'}` + (n ? ` \u00B7 ${n} line${n === 1 ? '' : 's'}` : '');
    el.classList.toggle('status-warn', n > 0 && !on);
    const nL = noDecimalLines.filter(x => x.side === 'left').length;
    const sample = side => [...words[side]].slice(0, 6).join(' ');
    el.title = (on
      ? 'ON: X1 vs X1. is flagged critical (the control may read X1 as 0.0001" / 0.001 mm).'
      : 'OFF: X1 and X1. compare as the same number. Turn on in settings if your control reads X1 as 0.0001" / 0.001 mm.') +
      (n ? `\nLines with a word without a decimal point: left ${nL}, right ${n - nL}.` +
           (words.left.size ? `\nLeft: ${sample('left')}` : '') +
           (words.right.size ? `\nRight: ${sample('right')}` : '') +
           '\nClick to step through them.'
         : '\nNo words without a decimal point found (zero is not counted).');
  }

  function nextNoDecimal() {
    if (!noDecimalLines.length) { toggleSettings(); return; }
    noDecimalIdx = (noDecimalIdx + 1) % noDecimalLines.length;
    const { side, line } = noDecimalLines[noDecimalIdx];
    jumpTo(side, line);
  }

  // === Navigation ===
  function navigateDiff(direction) {
    if (diffPositions.length === 0) return;

    currentDiffIndex += direction;
    if (currentDiffIndex >= diffPositions.length) currentDiffIndex = 0;
    if (currentDiffIndex < 0) currentDiffIndex = diffPositions.length - 1;

    const op = currentDiff[diffPositions[currentDiffIndex]];
    if (op.leftIdx !== undefined) Editor.scrollToLine('left', op.leftIdx);
    if (op.rightIdx !== undefined) Editor.scrollToLine('right', op.rightIdx);
  }

  // === Actions ===
  function startNew() {
    Editor.setValue('left', '');
    Editor.setValue('right', '');
    Editor.setFilename('left', 'untitled');
    Editor.setFilename('right', 'untitled');
    currentDiff = [];
    diffPositions = [];
    currentDiffIndex = -1;
    currentToolpaths = { left: [], right: [] };
    currentTpMatches = [];
    disabledToolpathIds.clear();
    toleranceOffIds.clear();
    Editor.setTolAllActive(true);
    clearAssumptions(false);
    clearAccepts(false);
    lastDiffResult = null;
    clearDecorations();
    applyAnnotations();
    if (typeof HoverHelp !== 'undefined') HoverHelp.refresh();
    updateStatusBar({ workoffset: 0, critical: 0, minor: 0, added: 0, removed: 0 }, 0, 0);
  }

  function swapPanes() {
    const leftText = Editor.getValue('left');
    const rightText = Editor.getValue('right');
    const leftName = Editor.getFilename('left');
    const rightName = Editor.getFilename('right');
    const leftEol = Editor.getEol('left');
    const rightEol = Editor.getEol('right');

    // Sides flip, so per-toolpath choices, IF tests and accepts no longer apply
    clearAssumptions(false);
    clearAccepts(false);
    disabledToolpathIds.clear();
    toleranceOffIds.clear();
    currentToolpaths = { left: [], right: [] };

    Editor.setValue('left', rightText, rightEol);
    Editor.setValue('right', leftText, leftEol);
    Editor.setFilename('left', rightName);
    Editor.setFilename('right', leftName);

    runDiff();
  }

  function saveFile(side) {
    // Write the file's own line endings back (Windows CRLF stays CRLF)
    const content = Editor.getValue(side).replace(/\r?\n/g, Editor.getEol(side));
    const filename = Editor.getFilename(side);
    const name = (filename && filename !== 'untitled') ? filename : 'untitled.nc';

    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function loadExample() {
    Editor.setValue('left', EXAMPLE_LEFT);
    Editor.setValue('right', EXAMPLE_RIGHT);
    Editor.setFilename('left', 'machine-file.nc');
    Editor.setFilename('right', 'cam-repost-v2.nc');
    runDiff();
  }

  function toggleSettings() {
    document.getElementById('settings-panel').classList.toggle('open');
  }

  // === Page-level drag and drop ===
  function setupGlobalDragDrop() {
    document.body.addEventListener('dragover', (e) => {
      e.preventDefault();
    });

    document.body.addEventListener('drop', (e) => {
      if (e.target.closest('.editor-container')) return;
      e.preventDefault();
      const files = e.dataTransfer.files;
      if (files.length >= 2) {
        Editor.loadFileInto(files[0], 'left');
        Editor.loadFileInto(files[1], 'right');
      } else if (files.length === 1) {
        Editor.loadFileInto(files[0], 'left');
      }
    });
  }

  // === Boot ===
  document.addEventListener('DOMContentLoaded', () => {
    init();
    setupGlobalDragDrop();
  });

  /** Parsed lines and toolpaths from the last compare (used by the Feeds & Speeds popup). */
  function getDiffContext() {
    if (!lastDiffResult || (!Editor.getValue('left') && !Editor.getValue('right'))) return null;
    return lastDiffResult;
  }

  /** Grouped change summary from the last compare (used by the Changes popup). */
  function getSummaries() { return lastSummaries; }

  return { runDiff, loadExample, getDiffContext, getSummaries, setAssumption, jumpTo, acceptOptions, toggleAccept };
})();
