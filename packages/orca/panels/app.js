// Pure-Orca AGY-style interactive Web panel for Codex Micro / MADE90.
// @author zhongzhaorui
(() => {
  'use strict';

  const CODEX_ROWS_1_TO_3 = [
    { key: 'dial_press', kind: 'round', code: 'D', title: 'Dial Button (D)' },
    { key: 'agent_0', kind: 'agent', slot: 0, code: 'A1', title: 'Agent Key A1' },
    { key: 'agent_1', kind: 'agent', slot: 1, code: 'A2', title: 'Agent Key A2' },
    { key: 'stick_box', kind: 'stick', code: 'J', title: 'Joystick (JU / JD / JL / JR)' },

    { key: 'agent_2', kind: 'agent', slot: 2, code: 'A3', title: 'Agent Key A3' },
    { key: 'agent_3', kind: 'agent', slot: 3, code: 'A4', title: 'Agent Key A4' },
    { key: 'agent_4', kind: 'agent', slot: 4, code: 'A5', title: 'Agent Key A5' },
    { key: 'agent_5', kind: 'agent', slot: 5, code: 'A6', title: 'Agent Key A6' },

    { key: 'cmd_1', kind: 'cmd', code: 'C1', glyph: '⚡', title: 'Command Key C1' },
    { key: 'cmd_2', kind: 'cmd', code: 'C2', glyph: '✓', title: 'Command Key C2' },
    { key: 'cmd_3', kind: 'cmd', code: 'C3', glyph: '✕', title: 'Command Key C3' },
    { key: 'cmd_4', kind: 'cmd', code: 'C4', glyph: '⇄', title: 'Command Key C4' },
  ];

  const MADE90_KEYS = [
    { phys: 'num_lock', cap: 'Num', isNumSwitch: true },
    { phys: 'num_div', cap: '÷' },
    { phys: 'num_mul', cap: '×' },
    { phys: 'num_minus', cap: '-' },
    { phys: 'num_7', cap: '7' },
    { phys: 'num_8', cap: '8' },
    { phys: 'num_9', cap: '9' },
    { phys: 'num_plus', cap: '+', span2h: true },
    { phys: 'num_4', cap: '4' },
    { phys: 'num_5', cap: '5' },
    { phys: 'num_6', cap: '6' },
    { phys: 'num_1', cap: '1' },
    { phys: 'num_2', cap: '2' },
    { phys: 'num_3', cap: '3' },
    { phys: 'num_enter', cap: 'Enter', span2h: true, isEnter: true },
    { phys: 'num_0', cap: '0', span2w: true },
    { phys: 'num_dot', cap: '.' },
  ];

  const LOGICAL_ROLE_META = {
    agent_0: { label: 'A1 · Agent 1', badge: 'A1' },
    agent_1: { label: 'A2 · Agent 2', badge: 'A2' },
    agent_2: { label: 'A3 · Agent 3', badge: 'A3' },
    agent_3: { label: 'A4 · Agent 4', badge: 'A4' },
    agent_4: { label: 'A5 · Agent 5', badge: 'A5' },
    agent_5: { label: 'A6 · Agent 6', badge: 'A6' },
    cmd_1: { label: 'C1 · Command Key 1 (⚡)', badge: 'C1' },
    cmd_2: { label: 'C2 · Command Key 2 (✓)', badge: 'C2' },
    cmd_3: { label: 'C3 · Command Key 3 (✕)', badge: 'C3' },
    cmd_4: { label: 'C4 · Command Key 4 (⇄)', badge: 'C4' },
    mic_wide: { label: 'C5 · Command Key 5 / 🎤', badge: 'C5' },
    mic_left: { label: 'C5 · Mic Left Key', badge: 'C5' },
    mic_right: { label: 'C6 · Command Key 6', badge: 'C6' },
    cmd_agy: { label: 'C7 · Command Key 7 (Orca)', badge: 'C7' },
    dial_press: { label: 'D · Dial Press', badge: 'D' },
    stick_up: { label: 'JU · Stick Up', badge: 'JU' },
    stick_down: { label: 'JD · Stick Down', badge: 'JD' },
    stick_left: { label: 'JL · Stick Left', badge: 'JL' },
    stick_right: { label: 'JR · Stick Right', badge: 'JR' },
    top_left: { label: 'Function Dot', badge: 'Dot' },
  };

  let appState = null;
  let selectedLogical = null;
  let selectedPhysical = null;
  let selectedTitle = '';
  let brightnessTimer = null;
  let textPreviewTimer = null;
  let liveTimer = null;
  let lastSeenKeyAt = 0;
  let syncListen = null; // { physicalKey, startedAt, expiresAt }
  let isDraggingBrightness = false;
  let lastInspectorKeySig = '';
  let lastAgentListSig = '';

  const $ = (id) => document.getElementById(id);

  async function callWorker(name, input) {
    if (!window.orca?.plugin?.request) {
      throw new Error('Orca plugin bridge unavailable');
    }
    return window.orca.plugin.request(name, input);
  }

  function actionShort(logicalKey) {
    if (!logicalKey || logicalKey === 'none') return 'Unmapped';
    if (logicalKey.startsWith('agent_')) {
      const slot = appState?.slots?.[Number(logicalKey.slice(6))];
      if (!slot?.agentId) return 'Empty';
      return slot.phaseLabel;
    }
    const binding = appState?.config?.keyBindings?.[logicalKey];
    if (!binding || binding.action === 'none') return 'Unbound';
    if (binding.action === 'agent_slot') {
      const slot = appState?.slots?.[binding.slot ?? 0];
      if (!slot?.agentId) return 'Empty';
      return slot.phaseLabel;
    }
    if (binding.action === 'custom_text') {
      return (binding.text || '').trim() || 'Text';
    }
    if (binding.action === 'custom_shortcut') {
      return (binding.shortcut || '').trim() || 'Hotkey';
    }
    const item = appState?.actionCatalog?.find((a) => a.id === binding.action);
    return item ? item.short : binding.action;
  }

  function agentColorForLogical(logicalKey) {
    if (!logicalKey?.startsWith('agent_')) return null;
    const idx = Number(logicalKey.slice(6));
    const slot = appState?.slots?.[idx];
    return slot?.colorHex || '#6b7280';
  }

  function roleBadge(logicalKey) {
    if (!logicalKey || logicalKey === 'none') return 'None';
    if (logicalKey === 'mode_switch') return 'Mode';
    return LOGICAL_ROLE_META[logicalKey]?.badge || logicalKey;
  }

  function isLivePressed(logicalKey) {
    const ev = appState?.lastKeyEvent;
    if (!ev || !logicalKey) return false;
    return ev.logicalKey === logicalKey && (Date.now() - ev.at) < 1100;
  }

  function scheduleLiveExpiry(state) {
    const ev = state?.lastKeyEvent;
    if (ev?.at && ev.at !== lastSeenKeyAt && Date.now() - ev.at < 1500) {
      lastSeenKeyAt = ev.at;
      clearTimeout(liveTimer);
      liveTimer = setTimeout(() => {
        renderLayoutView();
      }, 1150);
    }
  }

  function isSafeGithubReleaseUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('https://github.com/')) return false;
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && parsed.hostname === 'github.com';
    } catch {
      return false;
    }
  }

  function renderBattery() {
    const icon = $('battery-icon');
    const txt = $('battery-text');
    const pct = appState?.batteryPct;
    icon.textContent = '';
    if (pct === null || pct === undefined) {
      txt.textContent = appState?.connected ? 'Reading…' : '—';
      return;
    }
    const fillW = Math.max(1, Math.round((Math.min(100, Math.max(0, pct)) / 100) * 16));
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 24 12');
    svg.setAttribute('fill', 'none');
    const outer = document.createElementNS(ns, 'rect');
    outer.setAttribute('x', '0.75');
    outer.setAttribute('y', '1');
    outer.setAttribute('width', '19.5');
    outer.setAttribute('height', '10');
    outer.setAttribute('rx', '2.2');
    outer.setAttribute('stroke', 'currentColor');
    outer.setAttribute('stroke-width', '1.2');
    const fill = document.createElementNS(ns, 'rect');
    fill.setAttribute('x', '2.5');
    fill.setAttribute('y', '2.75');
    fill.setAttribute('width', String(fillW));
    fill.setAttribute('height', '6.5');
    fill.setAttribute('rx', '1');
    fill.setAttribute('fill', 'currentColor');
    const tip = document.createElementNS(ns, 'rect');
    tip.setAttribute('x', '21');
    tip.setAttribute('y', '3.8');
    tip.setAttribute('width', '2');
    tip.setAttribute('height', '4.4');
    tip.setAttribute('rx', '0.8');
    tip.setAttribute('fill', 'currentColor');
    svg.append(outer, fill, tip);
    if (appState?.isCharging) {
      const bolt = document.createElementNS(ns, 'path');
      bolt.setAttribute('d', 'M12 2L9.5 7H12L10 11');
      bolt.setAttribute('stroke', '#22c55e');
      bolt.setAttribute('stroke-width', '1.3');
      bolt.setAttribute('fill', 'none');
      svg.appendChild(bolt);
    }
    icon.appendChild(svg);
    txt.textContent = `${pct}%${appState?.isCharging ? ' ⚡' : ''}`;
  }

  function renderTopSettings() {
    const conn = $('conn-badge');
    const sub = $('device-sub');
    if (appState?.connected) {
      const name = appState.deviceProduct || appState.deviceKind || 'Codex Micro';
      const fw = appState.firmwareVersion ? ` · v${appState.firmwareVersion}` : '';
      conn.textContent = `Connected (${name}${fw})`;
      conn.className = 'status-text connected';
      if (appState.liveKeymapSynced) {
        const modeTxt = appState.codexModeActive === true
          ? 'Codex Mode'
          : (appState.codexModeActive === false ? 'Standard Mode (press Fn+Num for Codex Mode)' : 'Keymap read');
        sub.textContent = `Live keymap synced · ${modeTxt}`;
      } else {
        sub.textContent = 'Device connected (click Refresh to sync MADE90 live keymap)';
      }
      if (appState.config?.layer2Only && appState.deviceKind !== 'made90') {
        sub.textContent = appState.hardwareLayer === 2
          ? 'Layer 2 · Orca controls the keys'
          : `Layer ${appState.hardwareLayer ?? 'unknown'} · Orca is off here (it only uses layer 2)`;
      } else if (appState.isHardwareOwner === false) {
        const holder = appState.hardwareOwner === 'codex' ? 'ChatGPT / Codex' : 'Antigravity';
        sub.textContent += ` · Standby (controlled by ${holder}; focus Orca to reclaim)`;
      } else if (appState.peerOnline || appState.codexOnline) {
        const others = [];
        if (appState.peerOnline) others.push('AGY');
        if (appState.codexOnline) others.push('ChatGPT');
        sub.textContent += ` · Hardware owner: Orca (${others.join(' / ')} on standby)`;
      }
    } else {
      conn.textContent = 'Disconnected';
      conn.className = 'status-text';
      sub.textContent = 'Waiting for device (supports MADE90 Codex Mode and Codex Micro)';
    }

    renderBattery();

    const perm = $('perm-badge');
    const permBtn = $('btn-privacy');
    if (appState?.inputMonitoring === 'granted') {
      perm.textContent = 'Granted';
      perm.className = 'perm-text granted';
      permBtn.hidden = true;
    } else {
      perm.textContent = appState?.inputMonitoring === 'denied' ? 'Not Granted' : 'Checking';
      perm.className = 'perm-text';
      permBtn.hidden = false;
    }

    const cfg = appState?.config || {};
    if (!isDraggingBrightness) {
      $('brightness-slider').value = cfg.brightness ?? 100;
      $('brightness-value').textContent = `${cfg.brightness ?? 100}%`;
    }
    if (document.activeElement !== $('led-saturation-select')) {
      $('led-saturation-select').value = cfg.ledSaturation || 'high';
    }
    if (document.activeElement !== $('autodim-select')) {
      $('autodim-select').value = String(cfg.autoDimMinutes ?? 3);
    }
    $('lock-dim-toggle').checked = Boolean(cfg.dimOnScreenLock);
    if (document.activeElement !== $('agent-mode-select')) {
      $('agent-mode-select').value = cfg.agentKeyMode === 'active_first' ? 'active_first' : 'recent';
    }
    if (document.activeElement !== $('dial-mode-select')) {
      $('dial-mode-select').value = cfg.dialMode || 'input_nav';
    }
    if (document.activeElement !== $('slash-mode-select')) {
      $('slash-mode-select').value = cfg.slashSubmitMode || 'enter';
    }
    $('split-mic-toggle').checked = Boolean(cfg.splitMicKey);
    $('single-focus-toggle').checked = Boolean(cfg.singlePressFocus);
    $('layer2-toggle').checked = Boolean(cfg.layer2Only);
    if (appState?.pluginVersion && $('plugin-version-tag')) {
      $('plugin-version-tag').textContent = `v${appState.pluginVersion}`;
    }
    const ambientOn = Boolean(cfg.ambientSync);
    const ambientMode = cfg.ambientSyncMode || 'smart_all';
    const isMade90View = (appState?.effectiveLayoutView || 'made90') === 'made90';
    const mirrorSlot = Number.isInteger(cfg.hiveMirrorSlot) ? cfg.hiveMirrorSlot : (cfg.mirrorAmbientToA1 === false ? -1 : 0);

    $('ambient-sync-toggle').checked = ambientOn;
    if (document.activeElement !== $('ambient-mode-select')) {
      $('ambient-mode-select').value = ambientMode;
    }
    $('ambient-mode-select').disabled = !ambientOn;
    $('ambient-mode-row').classList.toggle('is-disabled', !ambientOn);
    if ($('ambient-mode-title')) {
      $('ambient-mode-title').textContent = isMade90View ? 'Lightbox Sync Mode (MADE90)' : 'Ambient LED Sync Mode (Codex Micro)';
    }

    $('mirror-a1-row').hidden = !isMade90View;
    if (document.activeElement !== $('mirror-slot-select')) {
      $('mirror-slot-select').value = String(mirrorSlot);
    }
    $('mirror-slot-select').disabled = !ambientOn;
    $('mirror-a1-row').classList.toggle('is-disabled', !ambientOn);

    const amb = appState?.ambientTarget;
    if (!ambientOn) {
      $('ambient-target-hint').textContent = 'Lightbox / ambient LED sync is off';
    } else if (amb) {
      const mirroredSlot = Number.isInteger(amb.mirroredToSlot) ? amb.mirroredToSlot : (amb.mirroredToA1 ? 0 : null);
      const mirrorNote = mirroredSlot !== null ? ` · Mirrored to A${mirroredSlot + 1} lightbox` : '';
      $('ambient-target-hint').textContent = `Active lightbox target: ${amb.label} (${amb.phaseLabel}) · ${amb.title}${mirrorNote}`;
    } else {
      $('ambient-target-hint').textContent = 'Choose which slot (1–6) drives the lightbox / ambient LED';
    }

    if (!ambientOn) {
      $('mirror-a1-hint').textContent = 'Enable status sync above first';
    } else if (mirrorSlot < 0) {
      $('mirror-a1-hint').textContent = 'Mirroring is off; keys A1–A6 map strictly 1:1 to their slots';
    } else if (ambientMode === `slot_${mirrorSlot}`) {
      $('mirror-a1-hint').textContent = `Already following A${mirrorSlot + 1} directly; mirroring not needed`;
    } else {
      $('mirror-a1-hint').textContent = `Must match the slot bound in HIVE (A${mirrorSlot + 1}); A6 is recommended to keep A1–A5 LEDs free`;
    }
  }

  function renderCodexPad() {
    const host = $('pad-codex');
    host.textContent = '';

    for (const cell of CODEX_ROWS_1_TO_3) {
      if (cell.kind === 'stick') {
        const stickBox = document.createElement('div');
        stickBox.className = 'codex-stick-cell';
        const puck = document.createElement('span');
        puck.className = 'stick-puck';
        stickBox.appendChild(puck);
        for (const [dir, code] of [['up', 'JU'], ['left', 'JL'], ['right', 'JR'], ['down', 'JD']]) {
          const key = `stick_${dir}`;
          const name = dir[0].toUpperCase() + dir.slice(1);
          const zone = document.createElement('button');
          zone.type = 'button';
          zone.className = `codex-stick-zone ${dir}`;
          if (selectedLogical === key) zone.classList.add('selected');
          if (isLivePressed(key)) zone.classList.add('live-press');
          zone.textContent = code;
          zone.title = `Joystick ${name} · ${actionShort(key)}`;
          zone.setAttribute('aria-label', zone.title);
          zone.setAttribute('aria-pressed', String(selectedLogical === key));
          zone.addEventListener('click', () => selectKey(key, null, `Joystick · ${code} (${name})`));
          stickBox.appendChild(zone);
        }
        host.appendChild(stickBox);
        continue;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'keycap';
      if (cell.kind === 'round') btn.classList.add('round');
      if (selectedLogical === cell.key) btn.classList.add('selected');
      if (isLivePressed(cell.key)) btn.classList.add('live-press');

      if (cell.kind === 'agent') {
        const slot = appState.slots[cell.slot];
        if (slot?.focused) btn.classList.add('focused-slot');
        const dot = document.createElement('span');
        dot.className = 'led-dot';
        dot.style.backgroundColor = slot?.colorHex || '#1F2937';
        if (slot?.agentId && slot.phase !== 'idle') {
          dot.style.boxShadow = `0 0 8px ${slot.colorHex}`;
        }
        const mini = document.createElement('span');
        mini.className = 'key-mini';
        mini.textContent = `${cell.code} · ${slot?.phaseLabel || 'Empty'}`;
        btn.append(dot, mini);
        btn.title = slot?.agentId
          ? `${cell.code}: ${slot.title} (${slot.phaseLabel})`
          : `${cell.code}: Unassigned`;
      } else if (cell.kind === 'cmd') {
        const g = document.createElement('span');
        g.className = 'key-glyph';
        g.textContent = cell.glyph;
        const mini = document.createElement('span');
        mini.className = 'key-mini';
        mini.textContent = `${cell.code} · ${actionShort(cell.key)}`;
        btn.append(g, mini);
        btn.title = `${cell.code} · ${actionShort(cell.key)}`;
      } else {
        const g = document.createElement('span');
        g.className = 'key-glyph';
        g.textContent = cell.code;
        const mini = document.createElement('span');
        mini.className = 'key-mini';
        mini.textContent = actionShort(cell.key);
        btn.append(g, mini);
        btn.title = `${cell.title} · ${actionShort(cell.key)}`;
      }

      btn.addEventListener('click', () => selectKey(cell.key, null, cell.title));
      host.appendChild(btn);
    }

    const dotCell = document.createElement('div');
    dotCell.className = 'stick-cell';
    const dots = document.createElement('div');
    dots.className = 'stick-dots';
    for (const color of ['#eab308', '#3b82f6', '#22c55e']) {
      const s = document.createElement('span');
      s.style.backgroundColor = color;
      dots.appendChild(s);
    }
    const fnPuck = document.createElement('button');
    fnPuck.type = 'button';
    fnPuck.className = 'stick-puck';
    if (selectedLogical === 'top_left') fnPuck.classList.add('selected');
    fnPuck.title = `Layer / Function Dot · ${actionShort('top_left')}`;
    fnPuck.addEventListener('click', () => selectKey('top_left', null, 'Function Dot'));
    dotCell.append(dots, fnPuck);
    host.appendChild(dotCell);

    if (appState?.config?.splitMicKey) {
      for (const [k, code, title] of [['mic_left', 'C5', 'Command Key C5'], ['mic_right', 'C6', 'Command Key C6']]) {
        const m = document.createElement('button');
        m.type = 'button';
        m.className = 'keycap';
        if (selectedLogical === k) m.classList.add('selected');
        if (isLivePressed(k)) m.classList.add('live-press');
        const glyph = document.createElement('span');
        glyph.className = 'key-glyph';
        glyph.textContent = k === 'mic_left' ? '🎤' : '✦';
        const mini = document.createElement('span');
        mini.className = 'key-mini';
        mini.textContent = `${code} · ${actionShort(k)}`;
        m.append(glyph, mini);
        m.title = `${title} · ${actionShort(k)}`;
        m.addEventListener('click', () => selectKey(k, null, title));
        host.appendChild(m);
      }
    } else {
      const m = document.createElement('button');
      m.type = 'button';
      m.className = 'keycap span-2w';
      if (selectedLogical === 'mic_wide') m.classList.add('selected');
      if (isLivePressed('mic_wide')) m.classList.add('live-press');
      const glyph = document.createElement('span');
      glyph.className = 'key-glyph';
      glyph.textContent = '🎤';
      const mini = document.createElement('span');
      mini.className = 'key-mini';
      mini.textContent = `C5 · ${actionShort('mic_wide')}`;
      m.append(glyph, mini);
      m.title = `C5 · ${actionShort('mic_wide')}`;
      m.addEventListener('click', () => selectKey('mic_wide', null, 'Command Key C5 (🎤)'));
      host.appendChild(m);
    }

    const c7Btn = document.createElement('button');
    c7Btn.type = 'button';
    c7Btn.className = 'keycap';
    if (selectedLogical === 'cmd_agy') c7Btn.classList.add('selected');
    if (isLivePressed('cmd_agy')) c7Btn.classList.add('live-press');
    const c7Glyph = document.createElement('span');
    c7Glyph.className = 'key-glyph';
    c7Glyph.textContent = '❖';
    const c7Mini = document.createElement('span');
    c7Mini.className = 'key-mini';
    c7Mini.textContent = `C7 · ${actionShort('cmd_agy')}`;
    c7Btn.append(c7Glyph, c7Mini);
    c7Btn.title = `C7 · ${actionShort('cmd_agy')}`;
    c7Btn.addEventListener('click', () => selectKey('cmd_agy', null, 'Command Key C7 (Orca)'));
    host.appendChild(c7Btn);
  }

  function renderMade90Pad() {
    const host = $('pad-made90');
    host.textContent = '';

    const physMap = appState?.config?.made90PhysicalMap || {};
    const wrap = document.createElement('div');
    wrap.className = 'pad-made90-wrap';

    const dockRow = document.createElement('div');
    dockRow.className = 'made90-dock-row';

    for (const label of ['BUTTON A', 'BUTTON B']) {
      const item = document.createElement('div');
      item.className = 'dock-item';
      const cap = document.createElement('span');
      cap.className = 'dock-caption disabled';
      cap.textContent = label;
      const key = document.createElement('button');
      key.type = 'button';
      key.disabled = true;
      key.className = 'dock-key';
      key.title = `${label} (MADE90 driver key, not mapped in Codex Mode)`;
      const keyLed = document.createElement('span');
      keyLed.className = 'dock-key-led';
      const keyTxt = document.createElement('span');
      keyTxt.textContent = 'N/A';
      key.append(keyLed, keyTxt);
      item.append(cap, key);
      dockRow.appendChild(item);
    }

    {
      const item = document.createElement('div');
      item.className = 'dock-item';
      const cap = document.createElement('span');
      cap.className = 'dock-caption disabled';
      cap.textContent = 'OPTION I';
      const knob = document.createElement('button');
      knob.type = 'button';
      knob.disabled = true;
      knob.className = 'dock-knob disabled';
      knob.title = 'OPTION I (ambient light control knob, not mapped in Codex Mode)';
      const knobTxt = document.createElement('span');
      knobTxt.textContent = 'N/A';
      knob.appendChild(knobTxt);
      item.append(cap, knob);
      dockRow.appendChild(item);
    }

    {
      const knobLogical = physMap.knob || 'dial_press';
      const item = document.createElement('div');
      item.className = 'dock-item';
      const cap = document.createElement('span');
      cap.className = 'dock-caption';
      cap.textContent = 'OPTION II';
      const knob = document.createElement('button');
      knob.type = 'button';
      knob.className = 'dock-knob active';
      if (selectedPhysical === 'knob') knob.classList.add('selected');
      if (isLivePressed(knobLogical) || isLivePressed('dial_cw') || isLivePressed('dial_cc')) {
        knob.classList.add('live-press');
      }
      knob.title = `OPTION II → Codex [${roleBadge(knobLogical)}] (${actionShort(knobLogical)})`;
      const knobStrong = document.createElement('strong');
      knobStrong.textContent = roleBadge(knobLogical);
      const knobSub = document.createElement('span');
      knobSub.className = 'knob-sub';
      knobSub.textContent = actionShort(knobLogical);
      knob.append(knobStrong, knobSub);
      knob.addEventListener('click', () => selectKey(knobLogical, 'knob', 'MADE90 Top-Right Knob (OPTION II)'));
      item.append(cap, knob);
      dockRow.appendChild(item);
    }

    wrap.appendChild(dockRow);

    const grid = document.createElement('div');
    grid.className = 'pad-made90-grid';

    for (const item of MADE90_KEYS) {
      const logical = physMap[item.phys] || 'none';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'keycap m90-key';
      if (item.span2h) btn.classList.add('span-2h');
      if (item.span2w) btn.classList.add('span-2w');
      if (item.isEnter) btn.classList.add('m90-enter');

      if (item.isNumSwitch) {
        btn.disabled = true;
        btn.classList.add('m90-mode-switch');
        const modeTop = document.createElement('div');
        modeTop.className = 'm90-top';
        const numDot = document.createElement('span');
        numDot.className = 'm90-num-dot';
        numDot.textContent = '••';
        const modePill = document.createElement('span');
        modePill.className = 'm90-codex-pill';
        modePill.textContent = 'Mode';
        modeTop.append(numDot, modePill);
        const modeAct = document.createElement('span');
        modeAct.className = 'm90-action';
        modeAct.textContent = 'Fn+Num';
        btn.append(modeTop, modeAct);
        btn.title = 'Fn + Num Lock toggles Standard / Codex Mode (hardware fixed, not remappable)';
        grid.appendChild(btn);
        continue;
      }

      if (selectedPhysical === item.phys) btn.classList.add('selected');
      if (isLivePressed(logical)) btn.classList.add('live-press');
      if (logical.startsWith('agent_') && appState?.slots?.[Number(logical.slice(6))]?.focused) {
        btn.classList.add('focused-slot');
      }

      const topRow = document.createElement('div');
      topRow.className = 'm90-top';

      const cap = document.createElement('span');
      cap.className = 'm90-cap';
      cap.textContent = item.cap;
      topRow.appendChild(cap);

      const pill = document.createElement('span');
      pill.className = 'm90-codex-pill';
      const ledColor = agentColorForLogical(logical);
      if (ledColor) {
        const dot = document.createElement('span');
        dot.className = 'led-dot';
        dot.style.backgroundColor = ledColor;
        pill.appendChild(dot);
      }
      const badgeTxt = document.createElement('span');
      badgeTxt.textContent = roleBadge(logical);
      pill.appendChild(badgeTxt);
      topRow.appendChild(pill);

      const act = document.createElement('span');
      act.className = 'm90-action';
      act.textContent = actionShort(logical);

      btn.append(topRow, act);
      const roleDesc = LOGICAL_ROLE_META[logical]?.label || logical;
      btn.title = `Physical [${item.cap}] ↔ Codex [${roleDesc}] → Orca Action: ${actionShort(logical)}`;
      btn.addEventListener('click', () => selectKey(logical, item.phys, `MADE90 Numpad [${item.cap}]`));
      grid.appendChild(btn);
    }

    wrap.appendChild(grid);
    host.appendChild(wrap);
  }

  function renderLayoutView() {
    const view = appState?.effectiveLayoutView || 'made90';
    $('view-made90').classList.toggle('active', view === 'made90');
    $('view-codex').classList.toggle('active', view === 'codex_micro');
    $('pad-made90').hidden = view !== 'made90';
    $('pad-codex').hidden = view !== 'codex_micro';

    // The pad is rebuilt on every refresh; put keyboard focus back on the same key.
    const pad = $(view === 'made90' ? 'pad-made90' : 'pad-codex');
    const focusedIdx = [...pad.querySelectorAll('button')].indexOf(document.activeElement);
    if (view === 'made90') renderMade90Pad();
    else renderCodexPad();
    pad.querySelectorAll('button')[focusedIdx]?.focus({ preventScroll: true });

    const ev = appState?.lastKeyEvent;
    const banner = $('raw-learn-banner');
    if (ev && !ev.logicalKey && (Date.now() - ev.at) < 15000 && selectedLogical) {
      banner.hidden = false;
      $('raw-learn-text').textContent = `Detected unmapped hardware key "${ev.rawKey}"`;
    } else {
      banner.hidden = true;
    }
  }

  function renderInspector() {
    const box = $('key-inspector');
    if (!selectedLogical) {
      lastInspectorKeySig = '';
      lastAgentListSig = '';
      box.hidden = true;
      return;
    }
    box.hidden = false;
    $('insp-title').textContent = selectedTitle || selectedLogical;

    const sig = `${selectedLogical || ''}|${selectedPhysical || ''}|${appState?.effectiveLayoutView || ''}`;
    const keyChanged = sig !== lastInspectorKeySig;
    lastInspectorKeySig = sig;

    const actionSelect = $('insp-action');
    if (keyChanged) {
      actionSelect.textContent = '';
      if (selectedLogical.startsWith('agent_')) {
        const idx = Number(selectedLogical.slice(6));
        const opt = document.createElement('option');
        opt.value = 'agent_slot';
        opt.textContent = `Agent Slot A${idx + 1}`;
        actionSelect.appendChild(opt);
      }
      for (const item of appState?.actionCatalog || []) {
        const opt = document.createElement('option');
        opt.value = item.id;
        opt.textContent = item.label;
        actionSelect.appendChild(opt);
      }
    }

    const isMade90Phys = Boolean(selectedPhysical && appState?.effectiveLayoutView === 'made90');
    $('insp-physical-wrap').hidden = !isMade90Phys;
    const syncBtn = $('btn-sync-press');
    syncBtn.hidden = !isMade90Phys;
    if (syncListen && syncListen.physicalKey === selectedPhysical) {
      const rem = Math.max(1, Math.ceil((syncListen.expiresAt - Date.now()) / 1000));
      syncBtn.textContent = `Press hardware key… (${rem}s)`;
      syncBtn.classList.add('listening');
    } else {
      syncBtn.textContent = 'Sync by Hardware Key';
      syncBtn.classList.remove('listening');
    }

    const targetSel = $('insp-logical-target');
    if (isMade90Phys) {
      if (keyChanged) {
        targetSel.textContent = '';
        for (const [k, meta] of Object.entries(LOGICAL_ROLE_META)) {
          const opt = document.createElement('option');
          opt.value = k;
          opt.textContent = meta.label;
          targetSel.appendChild(opt);
        }
      }
      if (keyChanged || document.activeElement !== targetSel) {
        targetSel.value = appState.config.made90PhysicalMap[selectedPhysical] || selectedLogical;
      }
    }

    const isAgentSlot = selectedLogical.startsWith('agent_');
    const slotMeta = isAgentSlot ? appState?.slots?.[Number(selectedLogical.slice(6))] : null;
    $('insp-action-wrap').hidden = isAgentSlot;
    $('btn-focus-slot').hidden = !(isAgentSlot && slotMeta?.agentId);
    $('btn-test-action').hidden = selectedLogical === 'none' || selectedLogical === 'mode_switch';

    const binding = appState?.config?.keyBindings?.[selectedLogical] || { action: 'none' };
    if (keyChanged || document.activeElement !== actionSelect) {
      actionSelect.value = binding.action || (isAgentSlot ? 'agent_slot' : 'none');
    }
    const activeAction = actionSelect.value || binding.action || 'none';
    $('insp-text-wrap').hidden = isAgentSlot || activeAction !== 'custom_text';
    $('insp-shortcut-wrap').hidden = isAgentSlot || activeAction !== 'custom_shortcut';
    if (keyChanged || document.activeElement !== $('insp-text')) {
      $('insp-text').value = binding.text || '';
    }
    if (keyChanged || document.activeElement !== $('insp-submit')) {
      $('insp-submit').checked = Boolean(binding.submit);
    }
    if (keyChanged || document.activeElement !== $('insp-shortcut')) {
      $('insp-shortcut').value = binding.shortcut || '';
    }
    $('insp-shortcut-error').hidden = !appState?.unreadableShortcuts?.includes(selectedLogical);

    $('insp-slot-agent-wrap').hidden = !isAgentSlot;
    $('bot-legend').hidden = !slotMeta?.tasks;
    if (isAgentSlot) {
      const agentSel = $('insp-slot-agent');
      const avail = appState?.availableAgents || [];
      const pinnedId = slotMeta?.pinned ? (slotMeta.agentId || '') : '';
      const bots = appState?.bots || [];
      const agentSig = `${selectedLogical}|${pinnedId}|${JSON.stringify(bots)}|${avail.map((a) => `${a.id}:${a.title}:${a.phase}`).join('|')}`;
      if ((keyChanged || agentSig !== lastAgentListSig) && document.activeElement !== agentSel) {
        lastAgentListSig = agentSig;
        agentSel.textContent = '';
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = '(Auto-assign · fills dynamically by sort order)';
        agentSel.appendChild(emptyOpt);

        const seenIds = new Set();
        const addGroup = (label, items) => {
          if (!items.length) return;
          const group = document.createElement('optgroup');
          group.label = label;
          for (const { id, text } of items) {
            seenIds.add(id);
            const opt = document.createElement('option');
            opt.value = id;
            opt.textContent = text;
            group.appendChild(opt);
          }
          agentSel.appendChild(group);
        };
        addGroup('Project threads', avail.map((a) => ({
          id: a.id,
          text: `${a.workspaceName ? `[${a.workspaceName}] ` : ''}${a.title} · ${a.phaseLabel}`,
        })));
        addGroup('Bots (opens the current Home chat)', bots.map((b) => ({
          id: `bot:${b.id}`,
          text: b.server ? `${b.name} · on ${b.server}` : b.name,
        })));
        for (const b of bots) {
          addGroup(`Bot chats: ${b.name}`, b.chats.map((c) => ({ id: `botchat:${b.id}:${c.id}`, text: c.title })));
        }
        if (pinnedId && !seenIds.has(pinnedId)) {
          const fallbackOpt = document.createElement('option');
          fallbackOpt.value = pinnedId;
          fallbackOpt.textContent = slotMeta?.title || `Agent ${pinnedId.slice(0, 8)}`;
          agentSel.appendChild(fallbackOpt);
        }
        agentSel.value = pinnedId;
      }
    }

    const botError = isAgentSlot && appState?.botError?.slot === slotMeta?.slot ? appState.botError.message : '';
    $('insp-sub').textContent = botError
      ? `Could not open: ${botError}`
      : slotMeta?.agentId
      ? `Assigned: ${slotMeta.workspaceName ? `${slotMeta.workspaceName} / ` : ''}${slotMeta.title} (${slotMeta.tasks || slotMeta.phaseLabel}${slotMeta.pinned ? ' · Pinned' : ''})`
      : `Codex Micro Role: ${LOGICAL_ROLE_META[selectedLogical]?.label || selectedLogical}`;
  }

  function renderDiagnostics() {
    const pal = appState?.phasePalette;
    if (pal) {
      for (const dot of document.querySelectorAll('.led-legend .led-dot[data-phase]')) {
        const p = dot.getAttribute('data-phase');
        if (pal[p]?.hex) dot.style.backgroundColor = pal[p].hex;
      }
    }
    const slotsEl = $('slot-list');
    slotsEl.textContent = '';
    for (const s of appState?.slots || []) {
      const div = document.createElement('div');
      div.className = 'slot-chip';
      const titleText = s.workspaceName ? `${s.workspaceName} · ${s.title}` : (s.title || '');
      const dot = document.createElement('span');
      dot.className = 'led-dot';
      dot.style.backgroundColor = s.colorHex || '';
      const labelEl = document.createElement('strong');
      labelEl.textContent = s.label || '';
      const nameEl = document.createElement('span');
      nameEl.className = 'slot-name';
      nameEl.setAttribute('title', titleText);
      nameEl.textContent = titleText;
      const phaseEl = document.createElement('span');
      phaseEl.textContent = `${s.phaseLabel || ''}${s.pinned ? '📌' : ''}`;
      div.append(dot, labelEl, nameEl, phaseEl);
      if (s.agentId) {
        div.title = `Click to focus and open ${titleText}`;
        div.addEventListener('click', () => {
          callWorker('micro.focusSlot', { index: s.slot })
            .then((nextState) => {
              if (nextState) {
                appState = nextState;
                renderAll();
              }
            })
            .catch(() => {});
        });
      }
      slotsEl.appendChild(div);
    }

    const logs = appState?.rpcLogs || [];
    $('rpc-logs').textContent = logs.length
      ? logs.map((l) => `${new Date(l.at).toLocaleTimeString()} [${l.dir}] ${l.summary}`).join('\n')
      : 'No events yet';
  }

  async function processSyncListenIfReady() {
    if (!syncListen) return;
    const now = Date.now();
    if (now > syncListen.expiresAt) {
      syncListen = null;
      return;
    }
    const ev = appState?.lastKeyEvent;
    if (!ev || ev.at <= syncListen.startedAt) return;

    let target = ev.logicalKey;
    if (target === 'dial_cw' || target === 'dial_cc') {
      if (syncListen.physicalKey === 'knob') target = 'dial_press';
      else return;
    }
    if (!target) {
      $('diag-hint').textContent = `Received unmapped key "${ev.rawKey}": select its Codex role first, then click the bind banner`;
      syncListen = null;
      return;
    }

    const phys = syncListen.physicalKey;
    syncListen = null;
    selectedLogical = target;
    appState = await callWorker('micro.saveConfig', {
      patch: { made90PhysicalMap: { [phys]: target } },
    });
    $('diag-hint').textContent = `Synced: ${selectedTitle || phys} → ${roleBadge(target)}`;
  }

  function renderAll() {
    if (!appState) return;
    renderTopSettings();
    renderLayoutView();
    renderInspector();
    renderDiagnostics();
  }

  function selectKey(logicalKey, physicalKey, title) {
    syncListen = null;
    selectedLogical = logicalKey;
    selectedPhysical = physicalKey;
    selectedTitle = title || logicalKey;
    renderAll();
  }

  async function refreshState() {
    try {
      const next = await callWorker('micro.getState');
      if (next) {
        appState = next;
        scheduleLiveExpiry(next);
        await processSyncListenIfReady();
        renderAll();
      }
    } catch {}
  }

  async function updateConfig(patch) {
    try {
      const next = await callWorker('micro.saveConfig', { patch });
      if (next) {
        appState = next;
        renderAll();
      }
    } catch (err) {
      $('diag-hint').textContent = `Request failed: ${err.message}`;
    }
  }

  async function saveCurrentBinding() {
    if (!selectedLogical) return;
    try {
      const action = $('insp-action').value;
      const binding = {
        action,
        text: $('insp-text').value,
        submit: $('insp-submit').checked,
        shortcut: $('insp-shortcut').value,
      };
      if (selectedLogical.startsWith('agent_') && action === 'agent_slot') {
        binding.slot = Number(selectedLogical.slice(6));
      }
      const next = await callWorker('micro.saveConfig', {
        patch: { keyBindings: { [selectedLogical]: binding } },
      });
      if (next) {
        appState = next;
        renderAll();
      }
    } catch (err) {
      $('diag-hint').textContent = `Request failed: ${err.message}`;
    }
  }

  $('btn-refresh').addEventListener('click', async () => {
    try {
      const next = await callWorker('micro.refresh');
      if (next) {
        appState = next;
        renderAll();
      }
    } catch (err) {
      $('diag-hint').textContent = `Refresh failed: ${err.message}`;
    }
  });

  $('btn-privacy').addEventListener('click', () => {
    callWorker('micro.openPrivacy').catch((err) => {
      $('diag-hint').textContent = `Request failed: ${err.message}`;
    });
  });

  $('brightness-slider').addEventListener('pointerdown', () => { isDraggingBrightness = true; });
  $('brightness-slider').addEventListener('mousedown', () => { isDraggingBrightness = true; });
  $('brightness-slider').addEventListener('pointerup', () => { isDraggingBrightness = false; });
  $('brightness-slider').addEventListener('mouseup', () => { isDraggingBrightness = false; });
  $('brightness-slider').addEventListener('blur', () => { isDraggingBrightness = false; });
  $('brightness-slider').addEventListener('input', (e) => {
    $('brightness-value').textContent = `${e.target.value}%`;
    clearTimeout(brightnessTimer);
    brightnessTimer = setTimeout(() => updateConfig({ brightness: Number(e.target.value) }), 100);
  });
  $('brightness-slider').addEventListener('change', (e) => {
    isDraggingBrightness = false;
    clearTimeout(brightnessTimer);
    updateConfig({ brightness: Number(e.target.value) });
  });

  $('led-saturation-select').addEventListener('change', (e) => updateConfig({ ledSaturation: e.target.value }));
  $('autodim-select').addEventListener('change', (e) => updateConfig({ autoDimMinutes: Number(e.target.value) }));
  $('lock-dim-toggle').addEventListener('change', (e) => updateConfig({ dimOnScreenLock: e.target.checked }));
  $('agent-mode-select').addEventListener('change', (e) => updateConfig({ agentKeyMode: e.target.value }));
  $('dial-mode-select').addEventListener('change', (e) => updateConfig({ dialMode: e.target.value }));
  $('slash-mode-select').addEventListener('change', (e) => updateConfig({ slashSubmitMode: e.target.value }));
  $('split-mic-toggle').addEventListener('change', (e) => updateConfig({ splitMicKey: e.target.checked }));
  $('single-focus-toggle').addEventListener('change', (e) => updateConfig({ singlePressFocus: e.target.checked }));
  $('layer2-toggle').addEventListener('change', (e) => updateConfig({ layer2Only: e.target.checked }));
  $('ambient-sync-toggle').addEventListener('change', (e) => updateConfig({ ambientSync: e.target.checked }));
  $('ambient-mode-select').addEventListener('change', (e) => updateConfig({ ambientSyncMode: e.target.value }));
  $('mirror-slot-select').addEventListener('change', (e) => {
    const slot = Number(e.target.value);
    updateConfig({ hiveMirrorSlot: slot, mirrorAmbientToA1: slot >= 0 });
  });

  $('view-made90').addEventListener('click', () => updateConfig({ layoutView: 'made90' }));
  $('view-codex').addEventListener('click', () => updateConfig({ layoutView: 'codex_micro' }));
  $('btn-check-update')?.addEventListener('click', async () => {
    const btn = $('btn-check-update');
    const hint = $('update-status-hint');
    const link = $('update-release-link');
    if (btn) btn.disabled = true;
    if (hint) hint.textContent = 'Checking for updates…';
    if (link) link.hidden = true;
    try {
      const res = await callWorker('micro.checkUpdate');
      if (res?.ok) {
        if (res.hasUpdate) {
          if (hint) hint.textContent = `Update available: v${res.latestVersion} (current: v${res.currentVersion})`;
          if (link && isSafeGithubReleaseUrl(res.releaseUrl)) {
            link.href = res.releaseUrl;
            link.hidden = false;
          }
        } else {
          if (hint) hint.textContent = `Up to date (v${res.currentVersion})`;
        }
      } else {
        if (hint) hint.textContent = `Check failed: ${res?.error || 'Network error'}`;
      }
    } catch (err) {
      if (hint) hint.textContent = `Check failed: ${err?.message || 'Network error'}`;
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('btn-reset').addEventListener('click', async () => {
    try {
      syncListen = null;
      const next = await callWorker('micro.resetLayout');
      if (next) {
        appState = next;
        renderAll();
      }
    } catch (err) {
      $('diag-hint').textContent = `Reset failed: ${err.message}`;
    }
  });

  $('insp-action').addEventListener('change', saveCurrentBinding);
  $('insp-text').addEventListener('change', saveCurrentBinding);
  $('insp-text').addEventListener('input', () => {
    clearTimeout(textPreviewTimer);
    textPreviewTimer = setTimeout(saveCurrentBinding, 250);
  });
  $('insp-submit').addEventListener('change', saveCurrentBinding);
  $('insp-shortcut').addEventListener('change', saveCurrentBinding);
  $('insp-shortcut').addEventListener('input', () => {
    clearTimeout(textPreviewTimer);
    textPreviewTimer = setTimeout(saveCurrentBinding, 250);
  });

  $('insp-logical-target').addEventListener('change', async (e) => {
    if (!selectedPhysical) return;
    try {
      const target = e.target.value;
      selectedLogical = target;
      const next = await callWorker('micro.saveConfig', {
        patch: { made90PhysicalMap: { [selectedPhysical]: target } },
      });
      if (next) {
        appState = next;
        renderAll();
      }
    } catch (err) {
      $('diag-hint').textContent = `Update failed: ${err.message}`;
    }
  });

  $('insp-slot-agent').addEventListener('change', async (e) => {
    if (!selectedLogical?.startsWith('agent_')) return;
    const slotIdx = Number(selectedLogical.slice(6));
    try {
      const next = await callWorker('micro.setSlotPin', {
        index: slotIdx,
        agentId: e.target.value || null,
      });
      if (next) {
        appState = next;
        renderAll();
      }
    } catch (err) {
      $('diag-hint').textContent = `Failed to pin slot: ${err.message}`;
    }
  });

  $('btn-focus-slot').addEventListener('click', async () => {
    if (!selectedLogical?.startsWith('agent_')) return;
    const slotIdx = Number(selectedLogical.slice(6));
    try {
      const next = await callWorker('micro.focusSlot', { index: slotIdx });
      if (next) {
        appState = next;
        renderAll();
      }
    } catch {}
  });

  $('btn-sync-press').addEventListener('click', () => {
    if (!selectedPhysical) return;
    if (syncListen) {
      syncListen = null;
    } else {
      const now = Date.now();
      syncListen = { physicalKey: selectedPhysical, startedAt: now, expiresAt: now + 10_000 };
    }
    renderInspector();
  });

  $('btn-close-insp').addEventListener('click', () => {
    syncListen = null;
    selectedLogical = null;
    selectedPhysical = null;
    selectedTitle = '';
    renderAll();
  });

  $('btn-test-action').addEventListener('click', () => {
    if (selectedLogical) {
      callWorker('micro.simulateKey', { logicalKey: selectedLogical }).catch((err) => {
        $('diag-hint').textContent = `Test action failed: ${err.message}`;
      });
    }
  });

  $('btn-test-led').addEventListener('click', async () => {
    try {
      const next = await callWorker('micro.testLed');
      if (next) {
        appState = next;
        $('diag-hint').textContent = next.connected
          ? 'Sent A1–A6 rainbow & ambient LED test (restores in ~3s)'
          : 'No device connected';
        renderAll();
      }
    } catch (err) {
      $('diag-hint').textContent = `LED test failed: ${err.message}`;
    }
  });

  $('btn-bind-raw').addEventListener('click', async () => {
    const ev = appState?.lastKeyEvent;
    if (!ev?.rawKey || !selectedLogical) return;
    try {
      const next = await callWorker('micro.saveConfig', {
        patch: { rawKeyAliases: { [String(ev.rawKey).toUpperCase()]: selectedLogical } },
      });
      if (next) {
        appState = next;
        renderAll();
      }
    } catch (err) {
      $('diag-hint').textContent = `Bind failed: ${err.message}`;
    }
  });

  // The tab's file is only a placeholder; asking for it tells Orca the editor is ready.
  void window.orca?.document?.get();

  if (window.orca?.plugin?.on) {
    window.orca.plugin.on('micro.stateChanged', async (payload) => {
      const next = payload?.state;
      if (!next) return;
      appState = next;
      scheduleLiveExpiry(next);
      await processSyncListenIfReady();
      renderAll();
    });
  }

  refreshState();
  setInterval(() => {
    if (document.visibilityState !== 'hidden') {
      refreshState();
    }
  }, 2500);
})();
