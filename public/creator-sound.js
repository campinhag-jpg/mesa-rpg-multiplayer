// Ambientação sonora sintetizada (WebAudio, sem arquivos nem música
// protegida) + criador de personagem guiado por versão/livro.
// Resumos originais e práticos — nenhum texto de livro copiado.
(function () {
  'use strict';
  const $ = (s, r) => (r || document).querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const mod = (v) => Math.floor((v - 10) / 2);
  const signed = (v) => (v >= 0 ? '+' : '') + v;

  // ================= SOM =================
  const soundSettings = (() => {
    const level = (value, fallback) => {
      const n = Number(value);
      return clamp(Number.isFinite(n) ? n : fallback, 0, 1);
    };
    try {
      const raw = JSON.parse(localStorage.getItem('mesaSound') || '{}');
      return { enabled: raw.enabled !== false,
        narration: level(raw.narration ?? 1, 1),
        ambience: level(raw.ambience ?? 0.35, 0.35),
        effects: level(raw.effects ?? 0.85, 0.85) };
    } catch { return { enabled: true, narration: 1, ambience: 0.35, effects: 0.85 }; }
  })();
  let actx = null, ambGain = null, fxGain = null, noiseBuffer = null;
  let ambienceKind = 'taverna', ambienceTimer = null, ducked = false, soundStarted = false;
  let musicTimer = null, musicStep = 0;
  const AMBIENCE_LABEL = { taverna: 'taverna (música e murmúrios)', floresta: 'floresta (vento e pássaros)',
    dungeon: 'dungeon/caverna (gotas e eco)', vila: 'vila (rua e sinos ao longe)',
    combate: 'combate (pulso tenso)', noite: 'noite (grilos e coruja)' };
  function saveSoundSettings() {
    try { localStorage.setItem('mesaSound', JSON.stringify(soundSettings)); } catch {}
    applySoundLevels();
    const en = $('#soundEnabled'), nv = $('#narrationVolume'), av = $('#ambienceVolume'), ev = $('#effectsVolume');
    if (en) en.checked = soundSettings.enabled;
    if (nv) nv.value = Math.round(soundSettings.narration * 100);
    if (av) av.value = Math.round(soundSettings.ambience * 100);
    if (ev) ev.value = Math.round(soundSettings.effects * 100);
    const nl = $('#narrationVolLabel'), al = $('#ambienceVolLabel'), el = $('#effectsVolLabel');
    if (nl) nl.textContent = `(${Math.round(soundSettings.narration * 100)}%)`;
    if (al) al.textContent = `(${Math.round(soundSettings.ambience * 100)}%)`;
    if (el) el.textContent = `(${Math.round(soundSettings.effects * 100)}%)`;
    // A voz do Mestre vive no app.js (áudio Azure + voz do aparelho):
    // avisa na hora para o volume valer já na narração em andamento.
    try { window.dispatchEvent(new CustomEvent('mesa-narration-volume', { detail: { volume: soundSettings.narration } })); } catch {}
    const st = $('#soundStatus');
    if (st) st.textContent = soundSettings.enabled
      ? `Ambiente atual: ${AMBIENCE_LABEL[ambienceKind] || ambienceKind}. O ambiente abaixa durante a narração do Mestre.`
      : 'Ambientação e efeitos desligados neste aparelho (a narração continua no volume dela).';
  }
  function ensureAudio() {
    if (!soundSettings.enabled) return null;
    try {
      if (!actx) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return null;
        actx = new Ctor();
        ambGain = actx.createGain(); ambGain.connect(actx.destination);
        fxGain = actx.createGain(); fxGain.connect(actx.destination);
        const len = actx.sampleRate * 2;
        noiseBuffer = actx.createBuffer(1, len, actx.sampleRate);
        const data = noiseBuffer.getChannelData(0);
        for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      }
      if (actx.state === 'suspended') actx.resume().catch(() => {});
      applySoundLevels();
      return actx;
    } catch { return null; }
  }
  function applySoundLevels() {
    if (!actx || !ambGain || !fxGain) return;
    const t = actx.currentTime;
    const amb = soundSettings.enabled ? soundSettings.ambience * 0.5 * (ducked ? 0.18 : 1) : 0;
    const fx = soundSettings.enabled ? soundSettings.effects * 0.9 : 0;
    ambGain.gain.cancelScheduledValues(t);
    ambGain.gain.linearRampToValueAtTime(amb, t + 0.35);
    fxGain.gain.cancelScheduledValues(t);
    fxGain.gain.linearRampToValueAtTime(fx, t + 0.1);
  }
  function tone({ freq = 440, freqEnd = null, type = 'sine', dur = 0.3, vol = 0.2, delay = 0, dest = null }) {
    const ctx = ensureAudio(); if (!ctx) return;
    const t = ctx.currentTime + delay;
    const osc = ctx.createOscillator(), g = ctx.createGain();
    osc.type = type; osc.frequency.setValueAtTime(freq, t);
    if (freqEnd) osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t + Math.min(0.04, dur / 3));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g); g.connect(dest || fxGain);
    osc.start(t); osc.stop(t + dur + 0.05);
  }
  function noise({ dur = 0.3, vol = 0.2, delay = 0, type = 'lowpass', freq = 800, freqEnd = null, q = 0.8, dest = null }) {
    const ctx = ensureAudio(); if (!ctx || !noiseBuffer) return;
    const t = ctx.currentTime + delay;
    const src = ctx.createBufferSource(); src.buffer = noiseBuffer; src.loop = true;
    const filter = ctx.createBiquadFilter(); filter.type = type; filter.frequency.setValueAtTime(freq, t); filter.Q.value = q;
    if (freqEnd) filter.frequency.exponentialRampToValueAtTime(Math.max(30, freqEnd), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t + Math.min(0.05, dur / 3));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter); filter.connect(g); g.connect(dest || fxGain);
    src.start(t); src.stop(t + dur + 0.05);
  }
  const NOTE = { C4: 261.63, D4: 293.66, E4: 329.63, F4: 349.23, G4: 392, A4: 440, B4: 493.88,
    C5: 523.25, D5: 587.33, E5: 659.25, G5: 783.99, A5: 880, C6: 1046.5 };
  function ambienceStep() {
    if (!soundSettings.enabled || !actx) return;
    const kind = ambienceKind, r = Math.random;
    if (kind === 'taverna') {
      // Alaúde dedilhado em escala maior + murmúrio de conversas + caneca.
      const scale = [NOTE.C4, NOTE.E4, NOTE.G4, NOTE.A4, NOTE.C5, NOTE.E5];
      let at = 0;
      for (let i = 0; i < 4; i++) {
        tone({ freq: scale[Math.floor(r() * scale.length)], type: 'triangle', dur: 0.55, vol: 0.10, delay: at, dest: ambGain });
        at += 0.28 + r() * 0.22;
      }
      noise({ dur: 2.6, vol: 0.055, type: 'bandpass', freq: 420 + r() * 260, q: 0.6, dest: ambGain });
      if (r() < 0.35) tone({ freq: 2100 + r() * 700, type: 'sine', dur: 0.12, vol: 0.035, delay: 0.8 + r(), dest: ambGain });
      if (r() < 0.25) noise({ dur: 0.5, vol: 0.05, type: 'lowpass', freq: 240, delay: r() * 1.5, dest: ambGain }); // lareira
    } else if (kind === 'floresta' || kind === 'noite') {
      noise({ dur: 3.2, vol: 0.07, type: 'lowpass', freq: 520, freqEnd: 300, dest: ambGain }); // vento nas folhas
      if (kind === 'floresta' && r() < 0.8) {
        const base = 2400 + r() * 1400;
        for (let i = 0; i < 3; i++) tone({ freq: base, freqEnd: base * (1.15 + r() * 0.25), dur: 0.11, vol: 0.035, delay: i * 0.16 + r() * 0.4, dest: ambGain });
      }
      if (kind === 'noite') {
        for (let i = 0; i < 6; i++) tone({ freq: 4200, dur: 0.05, vol: 0.018, delay: i * 0.22, dest: ambGain }); // grilos
        if (r() < 0.3) { tone({ freq: 392, freqEnd: 349, dur: 0.4, vol: 0.05, dest: ambGain }); tone({ freq: 349, freqEnd: 311, dur: 0.55, vol: 0.05, delay: 0.55, dest: ambGain }); } // coruja
      }
    } else if (kind === 'dungeon') {
      tone({ freq: 55, type: 'sine', dur: 3.4, vol: 0.16, dest: ambGain }); // zumbido grave da pedra
      noise({ dur: 3.2, vol: 0.035, type: 'lowpass', freq: 180, dest: ambGain });
      for (let i = 0; i < 3; i++) { // gotas com eco
        const d = r() * 2.4;
        tone({ freq: 1150 + r() * 500, freqEnd: 620, dur: 0.16, vol: 0.07, delay: d, dest: ambGain });
        tone({ freq: 900, freqEnd: 540, dur: 0.22, vol: 0.025, delay: d + 0.24, dest: ambGain });
      }
      if (r() < 0.22) noise({ dur: 0.7, vol: 0.05, type: 'bandpass', freq: 300, q: 2, delay: r(), dest: ambGain }); // pedra rolando
    } else if (kind === 'vila') {
      noise({ dur: 2.8, vol: 0.045, type: 'bandpass', freq: 600, q: 0.5, dest: ambGain });
      const scale = [NOTE.G4, NOTE.A4, NOTE.C5, NOTE.D5];
      tone({ freq: scale[Math.floor(r() * scale.length)], type: 'triangle', dur: 0.7, vol: 0.06, dest: ambGain });
      if (r() < 0.3) tone({ freq: 659, type: 'sine', dur: 1.4, vol: 0.045, delay: 0.6, dest: ambGain }); // sino
    } else if (kind === 'combate') {
      tone({ freq: 65, type: 'sine', dur: 0.28, vol: 0.22, dest: ambGain });
      tone({ freq: 65, type: 'sine', dur: 0.28, vol: 0.18, delay: 0.42, dest: ambGain });
      noise({ dur: 2.4, vol: 0.025, type: 'lowpass', freq: 260, dest: ambGain });
      if (r() < 0.4) tone({ freq: 110, freqEnd: 98, type: 'sawtooth', dur: 1.1, vol: 0.035, delay: 0.2, dest: ambGain });
    }
  }

  // Música retrô épica ORIGINAL da mesa (Beta 1.0.1): clima de aventura
  // antiga — harpa dedilhada em ré menor, baixo curto e sino raro — sem
  // copiar melodia de nenhum jogo. Toca baixo, no canal de ambiente, e
  // abaixa junto durante a narração (duck).
  // Clima de moinho/tempestade: arpejo circular em ré menor, notas
  // subindo e descendo como pás girando — composição ORIGINAL da mesa,
  // sem copiar melodia protegida de nenhum jogo.
  const EPIC_THEME = [293.66,349.23,440,587.33, 440,349.23,293.66,349.23,
    261.63,349.23,440,523.25, 440,349.23,261.63,349.23,
    233.08,293.66,349.23,466.16, 349.23,293.66,233.08,293.66,
    220,277.18,329.63,440, 329.63,277.18,220,277.18];
  const EPIC_BASS = [73.42,0,0,0, 87.31,0,0,0, 73.42,0,0,0, 98,0,87.31,0,
    87.31,0,0,0, 82.41,0,0,0, 98,0,0,0, 73.42,0,0,0];
  function epicMusicStep() {
    if (!soundSettings.enabled || !actx) return;
    const i = musicStep % EPIC_THEME.length; musicStep++;
    const lead = EPIC_THEME[i], bass = EPIC_BASS[i];
    const tense = ambienceKind === 'combate' || ambienceKind === 'dungeon';
    if (lead) tone({ freq: lead, type: 'triangle', dur: 0.5, vol: tense ? 0.055 : 0.075, dest: ambGain });
    if (bass) tone({ freq: bass, type: 'square', dur: 0.42, vol: 0.028, dest: ambGain });
    if (i % 16 === 0) tone({ freq: 1174.66, type: 'sine', dur: 1.1, vol: 0.022, dest: ambGain }); // sino distante
  }
  function startAmbience() {
    if (!ensureAudio()) return;
    soundStarted = true;
    if (ambienceTimer) return;
    ambienceStep();
    ambienceTimer = setInterval(ambienceStep, 2600);
    if (!musicTimer) { epicMusicStep(); musicTimer = setInterval(epicMusicStep, 360); }
  }
  function stopAmbience() {
    if (ambienceTimer) clearInterval(ambienceTimer);
    ambienceTimer = null;
    if (musicTimer) clearInterval(musicTimer);
    musicTimer = null;
  }
  function setAmbience(kind) {
    if (!AMBIENCE_LABEL[kind]) kind = 'taverna';
    const changed = kind !== ambienceKind;
    ambienceKind = kind;
    saveSoundSettings();
    if (soundStarted && changed && soundSettings.enabled) ambienceStep();
  }
  function sceneKind(state) {
    if (!state) return 'taverna';
    if (state.combat) return 'combate';
    const text = `${state.scene?.title || ''} ${state.scene?.description || ''} ${state.scene?.text || ''}`.toLowerCase();
    if (/taverna|javali dourado|balcão|balcao/.test(text)) return 'taverna';
    if (/dungeon|caverna|mina|cripta|túnel|tunel|subterr|masmorra|torre roxa|templo/.test(text)) return 'dungeon';
    if (/floresta|mata|trilha|árvore|arvore|bosque|colina/.test(text)) return 'floresta';
    if (/noite|lua|acampamento|descanso/.test(text)) return 'noite';
    if (/vila|cidade|rua|praça|praca|mercado|porto|aldeia/.test(text)) return 'vila';
    return ambienceKind;
  }
  // Sons de ATAQUE gravados reais (CC0 BigSoundBank, créditos em
  // sons/CREDITOS.md) — nada de síntese pixelada no golpe. Animais/pets
  // continuam exatamente como aprovados.
  const RECORDED_FX = {
    sword: '/sons/ataque-espada-acerto.mp3', cut: '/sons/ataque-espada-acerto.mp3',
    miss: '/sons/ataque-espada-clash.mp3', clash: '/sons/ataque-espada-clash.mp3',
    'sword-air': '/sons/ataque-espada-erro.mp3',
    arrow: '/sons/ataque-flecha.mp3',
    magic: '/sons/ataque-magia.mp3', arcane: '/sons/ataque-magia.mp3',
    radiant: '/sons/ataque-magia.mp3', divine: '/sons/ataque-magia.mp3', heal: '/sons/ataque-magia.mp3',
    hit: '/sons/ataque-soco.mp3', bone: '/sons/ataque-soco.mp3',
    'monstro-dragao': '/sons/monstro-dragao.mp3', dragon: '/sons/monstro-dragao.mp3',
    'monstro-basilisco': '/sons/monstro-basilisco.mp3', basilisk: '/sons/monstro-basilisco.mp3',
    'monstro-lobisomem': '/sons/monstro-lobisomem.mp3', werewolf: '/sons/monstro-lobisomem.mp3',
    'monstro-ogro': '/sons/monstro-ogro.mp3', ogre: '/sons/monstro-ogro.mp3',
    'monstro-morto-vivo': '/sons/monstro-morto-vivo.mp3', undead: '/sons/monstro-morto-vivo.mp3',
  };
  const recordedFxCache = new Map();
  function playRecordedFx(name) {
    const file = RECORDED_FX[name];
    if (!file || !soundSettings.enabled) return false;
    try {
      let audio = recordedFxCache.get(file);
      if (!audio) { audio = new Audio(file); audio.preload = 'auto'; recordedFxCache.set(file, audio); }
      audio.pause(); audio.currentTime = 0;
      audio.volume = clamp(soundSettings.effects * (ducked ? 0.55 : 0.95), 0, 1);
      const played = audio.play();
      if (played && played.catch) played.catch(() => {});
      return true;
    } catch { return false; }
  }
  function playEffect(name) {
    if (RECORDED_FX[name]) { playRecordedFx(name); if (name !== 'crit') return; }
    if (!ensureAudio()) return;
    const r = Math.random;
    switch (name) {
      case 'dice':
        for (let i = 0; i < 5; i++) noise({ dur: 0.05, vol: 0.10, type: 'highpass', freq: 1800, delay: i * 0.09 + r() * 0.03 });
        tone({ freq: 880, dur: 0.1, vol: 0.05, delay: 0.5 });
        break;
      case 'hit':
        noise({ dur: 0.16, vol: 0.32, type: 'lowpass', freq: 900, freqEnd: 180 });
        tone({ freq: 120, freqEnd: 55, type: 'sine', dur: 0.22, vol: 0.34 });
        break;
      case 'cut':
        noise({ dur: 0.22, vol: 0.26, type: 'bandpass', freq: 3400, freqEnd: 700, q: 1.4 });
        noise({ dur: 0.14, vol: 0.18, type: 'lowpass', freq: 700, freqEnd: 160, delay: 0.08 });
        break;
      case 'bone':
        for (let i = 0; i < 4; i++) noise({ dur: 0.045, vol: 0.30, type: 'bandpass', freq: 900 + r() * 900, q: 3, delay: i * 0.07 });
        tone({ freq: 90, freqEnd: 45, dur: 0.3, vol: 0.3, delay: 0.1 });
        break;
      case 'miss':
        noise({ dur: 0.3, vol: 0.16, type: 'bandpass', freq: 500, freqEnd: 1600, q: 1.2 });
        break;
      case 'crit':
        playRecordedFx('clash'); setTimeout(() => playRecordedFx('sword'), 140);
        [NOTE.C5, NOTE.E5, NOTE.G5, NOTE.C6].forEach((f, i) => tone({ freq: f, type: 'triangle', dur: 0.5, vol: 0.16, delay: 0.08 + i * 0.09 }));
        break;
      case 'fumble':
        tone({ freq: 320, freqEnd: 110, type: 'sawtooth', dur: 0.55, vol: 0.10 });
        noise({ dur: 0.25, vol: 0.18, type: 'lowpass', freq: 500, delay: 0.35 });
        break;
      case 'levelup':
        [NOTE.C4, NOTE.E4, NOTE.G4, NOTE.C5, NOTE.E5, NOTE.G5, NOTE.C6].forEach((f, i) =>
          tone({ freq: f, type: 'triangle', dur: 0.65, vol: 0.18, delay: i * 0.13 }));
        noise({ dur: 1.1, vol: 0.05, type: 'highpass', freq: 5000, delay: 0.2 });
        break;
      case 'death':
        tone({ freq: 392, freqEnd: 392, type: 'triangle', dur: 0.5, vol: 0.16 });
        tone({ freq: 370, type: 'triangle', dur: 0.5, vol: 0.16, delay: 0.5 });
        tone({ freq: 349, freqEnd: 311, type: 'triangle', dur: 1.1, vol: 0.18, delay: 1.0 });
        noise({ dur: 0.5, vol: 0.14, type: 'lowpass', freq: 300, delay: 0.1 });
        break;
      case 'fall':
        tone({ freq: 520, freqEnd: 130, type: 'sine', dur: 0.5, vol: 0.14 });
        noise({ dur: 0.3, vol: 0.26, type: 'lowpass', freq: 600, delay: 0.42 });
        break;
      case 'heal':
        [NOTE.E5, NOTE.G5, NOTE.C6].forEach((f, i) => tone({ freq: f, dur: 0.55, vol: 0.12, delay: i * 0.14 }));
        break;
      case 'wolf':
        tone({ freq: 520, freqEnd: 880, dur: 0.7, vol: 0.13 });
        tone({ freq: 880, freqEnd: 640, dur: 0.9, vol: 0.13, delay: 0.65 });
        break;
      case 'goblin':
        for (let i = 0; i < 5; i++) tone({ freq: 700 + r() * 500, freqEnd: 480, type: 'square', dur: 0.09, vol: 0.045, delay: i * 0.13 });
        break;
      case 'dragon':
        noise({ dur: 1.2, vol: 0.30, type: 'lowpass', freq: 500, freqEnd: 120 });
        tone({ freq: 82, freqEnd: 49, type: 'sawtooth', dur: 1.1, vol: 0.20 });
        break;
      case 'magic':
        tone({ freq: 660, freqEnd: 1320, type: 'sine', dur: 0.45, vol: 0.10 });
        noise({ dur: 0.5, vol: 0.06, type: 'highpass', freq: 4200 });
        break;
      case 'clock': // relógio astronômico: tique-taque de madeira e sino curto
        noise({ dur: 0.05, vol: 0.12, type: 'bandpass', freq: 1400, q: 4 });
        noise({ dur: 0.05, vol: 0.10, type: 'bandpass', freq: 1000, q: 4, delay: 0.22 });
        tone({ freq: 1318, type: 'sine', dur: 0.7, vol: 0.05, delay: 0.45 });
        break;
      case 'coin':
        tone({ freq: 1568, dur: 0.12, vol: 0.10 }); tone({ freq: 2093, dur: 0.2, vol: 0.10, delay: 0.09 });
        break;
      case 'door':
        noise({ dur: 0.8, vol: 0.14, type: 'bandpass', freq: 220, freqEnd: 140, q: 2.5 });
        tone({ freq: 70, freqEnd: 50, dur: 0.35, vol: 0.16, delay: 0.75 });
        break;
      // --- Efeitos por arma/elemento + reação de dor (volume de efeitos,
      // curtos e abaixo da narração; ambiente já abaixa com duck) ---
      case 'sword': // espada cortando o ar + tinido do aço
        noise({ dur: 0.18, vol: 0.22, type: 'bandpass', freq: 4200, freqEnd: 900, q: 2 });
        tone({ freq: 2637, type: 'triangle', dur: 0.28, vol: 0.07, delay: 0.1 });
        noise({ dur: 0.12, vol: 0.16, type: 'lowpass', freq: 700, freqEnd: 160, delay: 0.12 });
        break;
      case 'arrow': // flecha assobiando + impacto cravando
        noise({ dur: 0.32, vol: 0.15, type: 'bandpass', freq: 900, freqEnd: 3200, q: 3 });
        noise({ dur: 0.1, vol: 0.24, type: 'lowpass', freq: 650, freqEnd: 140, delay: 0.3 });
        tone({ freq: 140, freqEnd: 70, type: 'sine', dur: 0.16, vol: 0.22, delay: 0.3 });
        break;
      case 'fire':
        noise({ dur: 0.7, vol: 0.28, type: 'lowpass', freq: 1400, freqEnd: 300 });
        noise({ dur: 0.5, vol: 0.12, type: 'highpass', freq: 3000, delay: 0.08 });
        break;
      case 'water':
        noise({ dur: 0.65, vol: 0.24, type: 'bandpass', freq: 500, freqEnd: 1100, q: 0.8 });
        tone({ freq: 420, freqEnd: 180, type: 'sine', dur: 0.4, vol: 0.10, delay: 0.1 });
        break;
      case 'earth':
        tone({ freq: 58, freqEnd: 34, type: 'sine', dur: 0.7, vol: 0.36 });
        for (let i = 0; i < 5; i++) noise({ dur: 0.08, vol: 0.2, type: 'lowpass', freq: 420, delay: i * 0.09 });
        break;
      case 'air':
        noise({ dur: 0.6, vol: 0.2, type: 'bandpass', freq: 600, freqEnd: 2400, q: 1.1 });
        break;
      case 'lightning':
        noise({ dur: 0.14, vol: 0.34, type: 'highpass', freq: 2400 });
        tone({ freq: 1800, freqEnd: 180, type: 'sawtooth', dur: 0.35, vol: 0.13, delay: 0.03 });
        noise({ dur: 0.5, vol: 0.16, type: 'lowpass', freq: 500, freqEnd: 90, delay: 0.16 });
        break;
      case 'ice':
        for (let i = 0; i < 6; i++) tone({ freq: 2400 + r() * 1800, type: 'triangle', dur: 0.16, vol: 0.08, delay: i * 0.06 });
        noise({ dur: 0.4, vol: 0.1, type: 'highpass', freq: 5200 });
        break;
      case 'acid': case 'poison':
        for (let i = 0; i < 7; i++) tone({ freq: 300 + r() * 700, freqEnd: 900, type: 'sine', dur: 0.12, vol: 0.07, delay: i * 0.07 });
        noise({ dur: 0.55, vol: 0.13, type: 'highpass', freq: 3600 });
        break;
      case 'necrotic':
        tone({ freq: 220, freqEnd: 55, type: 'sawtooth', dur: 0.8, vol: 0.13 });
        tone({ freq: 233, freqEnd: 58, type: 'sawtooth', dur: 0.8, vol: 0.10 });
        break;
      case 'radiant': case 'divine': // luz/oração: sino + coro de harmônicos
        tone({ freq: 1318, type: 'sine', dur: 0.9, vol: 0.13 });
        [NOTE.C5, NOTE.E5, NOTE.G5, NOTE.C6].forEach((f, i) =>
          tone({ freq: f, type: 'triangle', dur: 0.8, vol: 0.10, delay: 0.08 + i * 0.1 }));
        break;
      case 'psychic':
        tone({ freq: 880, freqEnd: 1760, type: 'sine', dur: 0.5, vol: 0.10 });
        tone({ freq: 932, freqEnd: 1864, type: 'sine', dur: 0.5, vol: 0.08 });
        break;
      case 'thunder':
        noise({ dur: 0.9, vol: 0.34, type: 'lowpass', freq: 700, freqEnd: 60 });
        tone({ freq: 70, freqEnd: 32, type: 'sine', dur: 0.8, vol: 0.32 });
        break;
      case 'force': case 'arcane': // arcanismo: brilhos ascendentes
        [660, 880, 1100, 1320, 1760].forEach((f, i) =>
          tone({ freq: f, type: 'sine', dur: 0.35, vol: 0.09, delay: i * 0.07 }));
        noise({ dur: 0.45, vol: 0.06, type: 'highpass', freq: 4600 });
        break;
      case 'pain-goblin': // goblin tomando dano: gritinho fino de dor
        tone({ freq: 950, freqEnd: 520, type: 'square', dur: 0.22, vol: 0.075 });
        tone({ freq: 1150, freqEnd: 600, type: 'square', dur: 0.18, vol: 0.06, delay: 0.2 });
        break;
      case 'pain-monster': // monstro grande: rugido curto de dor
        tone({ freq: 180, freqEnd: 90, type: 'sawtooth', dur: 0.45, vol: 0.16 });
        noise({ dur: 0.4, vol: 0.14, type: 'lowpass', freq: 600, freqEnd: 150 });
        break;
      case 'pain-player': // personagem: resmungo/grito curto de dor
        tone({ freq: 340, freqEnd: 210, type: 'triangle', dur: 0.28, vol: 0.13 });
        noise({ dur: 0.16, vol: 0.08, type: 'bandpass', freq: 700, q: 1 });
        break;
      case 'death-scream': // morrendo e gritando (tom cai e some)
        tone({ freq: 880, freqEnd: 160, type: 'sawtooth', dur: 0.85, vol: 0.12 });
        noise({ dur: 0.7, vol: 0.12, type: 'lowpass', freq: 900, freqEnd: 120, delay: 0.08 });
        break;
      default: break;
    }
  }

  // --- Vozes dos pets: gravações reais cortadas (public/sons/*.mp3) ---
  // Gabriel pediu som realista pronto, nada de síntese pixelada: cada
  // espécie toca o arquivo real dela (fontes/licenças em sons/CREDITOS.md).
  // O evento muda volume e velocidade de reprodução do mesmo trecho limpo:
  // presença/ajuda suaves, aviso/ataque fortes, dano/queda mais graves e
  // lentos, despertar mais leve. Papagaio falando continua exceção: na
  // entrada/ajuda ele fala na fila de voz, sem guincho por cima.
  const PET_SOUND_PROFILES = {
    urso:        { label: 'rugido real de urso-pardo/grizzly', file: '/sons/urso.mp3', vol: 0.95 },
    lobo:        { label: 'uivo real de lobos', file: '/sons/lobo.mp3', vol: 0.8 },
    aguia:       { label: 'grito clássico de águia americana (gavião-de-cauda-vermelha)', file: '/sons/aguia.mp3', vol: 0.9 },
    gaviao:      { label: 'grito real de gavião', file: '/sons/gaviao.mp3', vol: 0.85 },
    cachorro:    { label: 'latido grave real de cão grande', file: '/sons/cachorro.mp3', vol: 0.9 },
    gato:        { label: 'miado real de gato', file: '/sons/gato.mp3', vol: 0.85 },
    coruja:      { label: 'piado real de coruja', file: '/sons/coruja.mp3', vol: 0.9 },
    corvo:       { label: 'grasnado real de corvo', file: '/sons/corvo.mp3', vol: 0.9 },
    papagaio:    { label: 'grito real de arara/papagaio', file: '/sons/papagaio.mp3', vol: 0.85 },
    cavalo:      { label: 'relincho real de cavalo', file: '/sons/cavalo.mp3', vol: 0.9 },
    raposa:      { label: 'latido real de raposa', file: '/sons/raposa.mp3', vol: 0.9 },
    serpente:    { label: 'sibilo real de serpente', file: '/sons/serpente.mp3', vol: 0.9 },
    sapo:        { label: 'coaxo grave real de sapo', file: '/sons/sapo.mp3', vol: 0.85 },
    morcego:     { label: 'guinchos reais de morcego', file: '/sons/morcego.mp3', vol: 1 },
    'mini-dragao': { label: 'rosnado real de jacaré grande (dragãozinho)', file: '/sons/mini-dragao.mp3', vol: 0.95 },
    javali:      { label: 'grunhido real de javali', file: '/sons/javali.mp3', vol: 0.85 },
    cervo:       { label: 'bramido real de cervo', file: '/sons/cervo.mp3', vol: 0.85 },
    tartaruga:   { label: 'grunhido real de jabuti (tartaruga)', file: '/sons/tartaruga.mp3', vol: 0.8 },
    aranha:      { label: 'sibilo real de artrópode (aranha)', file: '/sons/aranha.mp3', vol: 0.75 },
    texugo:      { label: 'rosnado real de texugo', file: '/sons/texugo.mp3', vol: 0.95 },
  };
  const PET_SOUND_EVENTS = ['enter', 'attack', 'special', 'help', 'hurt', 'down', 'wake'];
  const PET_EVENT_VOL = { enter: 0.75, attack: 0.95, special: 1, help: 0.6, hurt: 0.8, down: 0.7, wake: 0.55 };
  const PET_EVENT_RATE = { enter: 1, attack: 1.02, special: 1.05, help: 0.96, hurt: 0.88, down: 0.78, wake: 1.08 };
  const petSoundLastAt = new Map();
  const petAudioCache = new Map();
  let lastAnyPetSoundAt = 0;
  // Volume final do pet: efeitos do aparelho × evento × espécie, abaixando
  // sob a narração para nunca cobrir a voz do Mestre.
  function petSoundVolume(speciesId, event = 'enter') {
    const profile = PET_SOUND_PROFILES[speciesId];
    if (!profile || !soundSettings.enabled) return 0;
    const duckFactor = ducked ? 0.45 : 1;
    return clamp(soundSettings.effects * (PET_EVENT_VOL[event] ?? 0.75) * profile.vol * duckFactor, 0, 1);
  }
  function playPetSound(speciesId, event = 'enter', opts = {}) {
    const profile = PET_SOUND_PROFILES[speciesId];
    if (!profile || !PET_SOUND_EVENTS.includes(event) || !soundSettings.enabled) return false;
    const now = Date.now();
    const key = `${speciesId}:${event}`;
    // Sem loop irritante: mesmo som só repete depois de uma pausa, e dois
    // pets não gritam exatamente juntos (o segundo espera o próximo evento).
    if (!opts.force && (now - (petSoundLastAt.get(key) || 0) < 2600 || now - lastAnyPetSoundAt < 650)) return false;
    petSoundLastAt.set(key, now); lastAnyPetSoundAt = now;
    try {
      let audio = petAudioCache.get(speciesId);
      if (!audio) {
        audio = new Audio(profile.file);
        audio.preload = 'auto';
        // Arquivo faltando no servidor (pasta sons fora do lugar no
        // GitHub) avisa na tela em vez de falhar em silêncio.
        if (audio.addEventListener) audio.addEventListener('error', () => {
          petAudioCache.delete(speciesId);
          try { window.dispatchEvent(new CustomEvent('mesa-pet-sound-error',
            { detail: { speciesId, file: profile.file.replace(/^\//, '') } })); } catch {}
        });
        petAudioCache.set(speciesId, audio);
      }
      audio.pause();
      audio.currentTime = 0;
      audio.volume = petSoundVolume(speciesId, event);
      audio.playbackRate = PET_EVENT_RATE[event] ?? 1;
      if ('preservesPitch' in audio) audio.preservesPitch = false;
      const played = audio.play();
      if (played && played.catch) played.catch(() => {
        try { window.dispatchEvent(new CustomEvent('mesa-pet-sound-error',
          { detail: { speciesId, file: profile.file.replace(/^\//, '') } })); } catch {}
      });
      return true;
    } catch { return false; }
  }
  function petSnapshot(state) {
    const pets = {};
    for (const c of Object.values(state?.characters || {})) {
      if (!c?.present || !c.pet?.speciesId) continue;
      pets[c.id] = { speciesId: c.pet.speciesId, name: c.pet.name || '', hp: Number(c.pet.hp) || 0,
        specialUsed: !!c.pet.specialUsed };
    }
    const test = state?.pendingTest;
    const mentionedPets = [...(state?.scene?.portraits || []), ...(state?.scene?.npcs || [])]
      .filter((x) => (x.pet || x.kind === 'pet') && x.charId).map((x) => x.charId);
    return { pets, mentionedPets, clashAt: state?.combat?.lastClash?.at || 0,
      pendingKey: test?.petNote ? `${test.charId}|${test.skill}|${test.action || ''}|${test.petName || ''}` : '' };
  }
  // Diferença pura entre dois estados -> sons de pet devidos. Separada do
  // WebAudio para teste offline cobrir espécie e gatilho sem tocar som.
  function petSoundEvents(prev, state) {
    if (!prev || !state) return [];
    const next = petSnapshot(state), events = [];
    const add = (speciesId, event, ownerId) => {
      // Papagaio FALA na fila de voz ao entrar/ajudar: sem guincho por cima.
      if (speciesId === 'papagaio' && (event === 'enter' || event === 'help')) return;
      if (PET_SOUND_PROFILES[speciesId] && !events.some((e) => e.speciesId === speciesId && e.event === event && e.ownerId === ownerId))
        events.push({ speciesId, event, ownerId });
    };
    for (const [ownerId, pet] of Object.entries(next.pets)) {
      const before = prev.pets[ownerId];
      if (!before || before.speciesId !== pet.speciesId || before.name !== pet.name) add(pet.speciesId, 'enter', ownerId);
      else if (before.hp > 0 && pet.hp <= 0) add(pet.speciesId, 'down', ownerId);
      else if (before.hp <= 0 && pet.hp > 0) add(pet.speciesId, 'wake', ownerId);
      else if (pet.hp < before.hp) add(pet.speciesId, 'hurt', ownerId);
    }
    const clash = state.combat?.lastClash;
    if (clash?.at && clash.at !== prev.clashAt && Date.now() - clash.at < 15000) {
      if (clash.attackerKind === 'pet') {
        const ownerId = clash.ownerId || String(clash.attackerId || '').replace(/^pet-/, '');
        add(clash.petSpeciesId || next.pets[ownerId]?.speciesId,
          clash.petAction === 'special' ? 'special' : 'attack', ownerId);
      } else if (clash.targetKind === 'pet' && clash.hit) {
        const ownerId = clash.ownerId || String(clash.targetId || '').replace(/^pet-/, '');
        const pet = next.pets[ownerId];
        // Queda/despertar/dano já vêm da diferença de PV; aqui só cobre o
        // golpe interceptado quando o estado anterior ainda não tinha o pet.
        if (pet && !prev.pets[ownerId]) add(clash.petSpeciesId || pet.speciesId, pet.hp <= 0 ? 'down' : 'hurt', ownerId);
      }
    }
    // Interação social: pet citado/entrando no quadro da cena faz som curto
    // de presença (uma vez por entrada no quadro, sem loop).
    for (const ownerId of next.mentionedPets || []) {
      if (!(prev.mentionedPets || []).includes(ownerId) && next.pets[ownerId]
        && !events.some((e) => e.ownerId === ownerId))
        add(next.pets[ownerId].speciesId, 'enter', ownerId);
    }
    if (next.pendingKey && next.pendingKey !== prev.pendingKey) {
      const ownerId = state.pendingTest.charId;
      add(next.pets[ownerId]?.speciesId, 'help', ownerId);
    }
    const priority = { down: 0, wake: 1, hurt: 2, special: 3, attack: 4, help: 5, enter: 6 };
    return events.sort((a, b) => priority[a.event] - priority[b.event]).slice(0, 2);
  }
  let lastLogSeen = null;
  let lastPetSnapshot = null;
  let lastClashAt = 0;
  const FX_SOUND = { perfurante: 'arrow', cortante: 'sword', contundente: 'hit',
    fogo: 'fire', gelo: 'ice', raio: 'lightning', acido: 'acid', veneno: 'poison',
    necrotico: 'necrotic', radiante: 'radiant', psiquico: 'psychic',
    trovejante: 'thunder', forca: 'arcane', agua: 'water', terra: 'earth', ar: 'air' };
  function observeState(state) {
    if (!state) return;
    setAmbience(sceneKind(state));
    // Confronto novo na arena: som da arma/elemento + reação de dor de quem
    // apanhou (goblin fino, monstro grave, personagem humano), crítico e
    // morte com grito. Uma vez por confronto, volume de efeitos.
    // Pets: entrada/ajuda/dano/queda/despertar/ataque/especial pelo estado.
    const petEvents = petSoundEvents(lastPetSnapshot, state);
    lastPetSnapshot = petSnapshot(state);
    petEvents.forEach((e, i) => setTimeout(() => playPetSound(e.speciesId, e.event), i * 720));
    const clash = state.combat?.lastClash;
    if (clash?.at && clash.at !== lastClashAt && clash.effectType) {
      const first = lastClashAt === 0;
      lastClashAt = clash.at;
      if (!first && Date.now() - clash.at < 15000) {
        if (clash.healed && clash.attackerKind !== 'pet') playEffect('divine');
        else if (clash.hit) {
          if (clash.attackerKind !== 'pet') playEffect(FX_SOUND[clash.effectType] || 'hit');
          else if (['fogo','gelo','raio','acido','veneno','necrotico','radiante','psiquico','trovejante','forca','agua','ar'].includes(clash.effectType))
            setTimeout(() => playEffect(FX_SOUND[clash.effectType]), 560);
          const targetName = clash.targetKind === 'monster'
            ? (state.combat.monsters.find((m) => m.id === clash.targetId)?.name || clash.targetName || '')
            : (clash.targetName || '');
          const epicOf = (n) => /drag[aã]o|wyvern|hidra/i.test(n) ? 'monstro-dragao'
            : /basilisco|serpente|cobra/i.test(n) ? 'monstro-basilisco'
            : /lobisomem|lobo|hiena/i.test(n) ? 'monstro-lobisomem'
            : /ogro|troll|gigante|minotauro|urso/i.test(n) ? 'monstro-ogro'
            : /esqueleto|zumbi|vampiro|morto|lich|fantasma|m[uú]mia/i.test(n) ? 'monstro-morto-vivo' : null;
          const epicTarget = clash.targetKind === 'monster' ? epicOf(targetName) : null;
          if (epicTarget) setTimeout(() => playEffect(epicTarget), clash.attackerKind === 'pet' ? 580 : 260);
          else if (clash.targetKind !== 'pet') setTimeout(() => playEffect(clash.killed ? 'death-scream'
            : clash.targetKind === 'player' ? 'pain-player'
            : /goblin/i.test(targetName) ? 'pain-goblin' : 'pain-monster'),
            clash.attackerKind === 'pet' ? 580 : 260);
          if (clash.crit) setTimeout(() => playEffect('crit'), 520);
        } else playEffect('miss');
        if (clash.attackerKind === 'monster') {
          const epicAtk = /drag[aã]o|wyvern|hidra/i.test(clash.attackerName || '') ? 'monstro-dragao'
            : /basilisco|serpente|cobra/i.test(clash.attackerName || '') ? 'monstro-basilisco'
            : /lobisomem|lobo|hiena/i.test(clash.attackerName || '') ? 'monstro-lobisomem'
            : /ogro|troll|gigante|minotauro|urso/i.test(clash.attackerName || '') ? 'monstro-ogro'
            : /esqueleto|zumbi|vampiro|morto|lich|fantasma|m[uú]mia/i.test(clash.attackerName || '') ? 'monstro-morto-vivo' : null;
          if (epicAtk) setTimeout(() => playEffect(epicAtk), 120);
        }
      }
    }
    const lines = (state.log || []).map((l) => String(l.text || ''));
    if (lastLogSeen === null) { lastLogSeen = lines.length; return; } // não repete o passado ao entrar
    if (lines.length < lastLogSeen) lastLogSeen = 0; // mesa reiniciada
    const fresh = lines.slice(lastLogSeen);
    lastLogSeen = lines.length;
    for (const line of fresh.slice(-4)) {
      const t = line.toLowerCase();
      if (/subiu para o nível|subiu de nível|level up/.test(t)) playEffect('levelup');
      else if (/morreu|morto|morta/.test(t) && /💀|morreu depois|morreu\.|está morto|esta morto/.test(t)) playEffect('death');
      else if (/crítico|critico|20 natural/.test(t)) playEffect('crit');
      else if (/1 natural|falha crítica|falha critica/.test(t)) playEffect('fumble');
      else if (/ossos|fratura|costela|peito afunda|buraco nas costas/.test(t)) playEffect('bone');
      else if (/corta|cortou|lâmina|lamina|espada|foice|adaga|machado/.test(t) && /acertou|dano|feriu/.test(t)) playEffect('cut');
      else if (/acertou|causou \d+ de dano|dano/.test(t) && /ataca|golpe|soco|mordida|flecha/.test(t)) playEffect('hit');
      else if (/errou|não acertou|nao acertou|desviou/.test(t)) playEffect('miss');
      else if (/caiu|caído|caido|desmaiou|inconsciente/.test(t)) playEffect('fall');
      else if (/curou|recupera \d+ pv|levantou|reviveu|abriu os olhos/.test(t)) playEffect('heal');
      else if (/lobo|alcateia|uivo/.test(t) && !Object.values(lastPetSnapshot?.pets || {}).some((p) => p.speciesId === 'lobo' && t.includes(String(p.name).toLowerCase()))) playEffect('wolf');
      else if (/goblin/.test(t) && /grita|risada|gargalh|rosna/.test(t)) playEffect('goblin');
      else if (/dragão|dragao/.test(t) && !Object.values(lastPetSnapshot?.pets || {}).some((p) => p.speciesId === 'mini-dragao' && t.includes(String(p.name).toLowerCase()))) playEffect('dragon');
      else if (/conjura|magia|feitiço|feitico/.test(t)) playEffect('magic');
      else if (/moedas de ouro|peças de ouro|pecas de ouro|recompensa/.test(t)) playEffect('coin');
      else if (/porta.*abre|abriu a porta|portão|portao/.test(t)) playEffect('door');
    }
  }
  function bindSoundSettings() {
    const en = $('#soundEnabled'), nv = $('#narrationVolume'), av = $('#ambienceVolume'), ev = $('#effectsVolume');
    if (en) en.onchange = () => {
      soundSettings.enabled = en.checked; saveSoundSettings();
      if (en.checked) startAmbience(); else stopAmbience();
    };
    if (nv) nv.oninput = () => { soundSettings.narration = clamp(nv.value / 100, 0, 1); saveSoundSettings(); };
    if (av) av.oninput = () => { soundSettings.ambience = clamp(av.value / 100, 0, 1); saveSoundSettings(); };
    if (ev) ev.oninput = () => { soundSettings.effects = clamp(ev.value / 100, 0, 1); saveSoundSettings(); };
    const ta = $('#testAmbienceBtn'), te = $('#testEffectsBtn');
    const petSel = $('#petSoundTestSelect'), petBtn = $('#testPetSoundBtn');
    if (petSel && !petSel.options.length)
      petSel.innerHTML = Object.entries(PET_SOUND_PROFILES)
        .map(([id, pr]) => `<option value="${id}">${id} — ${pr.label}</option>`).join('');
    if (petBtn) petBtn.onclick = () => {
      startAmbience();
      playPetSound(petSel?.value || 'urso', 'enter', { force: true });
      setTimeout(() => playPetSound(petSel?.value || 'urso', 'attack', { force: true }), 900);
    };
    if (ta) ta.onclick = () => { startAmbience(); ambienceStep(); };
    if (te) te.onclick = () => { playEffect('dice'); setTimeout(() => playPetSound('urso', 'enter', { force: true }), 650); setTimeout(() => playEffect('levelup'), 1450); };
    saveSoundSettings();
  }
  document.addEventListener('pointerdown', () => { if (soundSettings.enabled) startAmbience(); }, { once: true });
  // Beta 1.0.9 (Gabriel): botão 🔊 do bestiário SEMPRE emite som ao clicar
  // — áudio novo a cada clique, volume garantido mesmo com efeitos baixos
  // ou som ambiente desligado (clique explícito = quer ouvir).
  const BESTIARY_SOUND_FILES = {
    ...Object.fromEntries(Object.entries(PET_SOUND_PROFILES).map(([id, pr]) => [id, pr.file])),
    cobra: '/sons/serpente.mp3', falcao: '/sons/gaviao.mp3',
    'monstro-dragao': '/sons/monstro-dragao.mp3',
    'monstro-basilisco': '/sons/monstro-basilisco.mp3',
    'monstro-lobisomem': '/sons/monstro-lobisomem.mp3',
    'monstro-ogro': '/sons/monstro-ogro.mp3',
    'monstro-morto-vivo': '/sons/monstro-morto-vivo.mp3',
    'pain-goblin': '/sons/monstro-ogro.mp3',
    baltazar: '/sons/ataque-magia.mp3',
  };
  function playBestiarySound(id) {
    const file = BESTIARY_SOUND_FILES[id] || '/sons/monstro-ogro.mp3';
    try {
      const audio = new Audio(file);
      audio.preload = 'auto';
      audio.volume = 0.95;
      const played = audio.play();
      if (played && played.catch) played.catch(() => {
        try { window.dispatchEvent(new CustomEvent('mesa-pet-sound-error',
          { detail: { speciesId: id, file: file.replace(/^\//, '') } })); } catch {}
      });
      return true;
    } catch { return false; }
  }
  window.MesaSound = {
    settings: soundSettings,
    narrationVolume: () => clamp(soundSettings.narration, 0, 1),
    start: startAmbience,
    stop: stopAmbience,
    setScene: (state) => setAmbience(sceneKind(state)),
    observeState,
    effect: playEffect,
    pet: playPetSound,
    bestiary: playBestiarySound,
    petSounds: PET_SOUND_PROFILES,
    duck: (on) => { ducked = !!on; applySoundLevels(); },
    bindSettings: bindSoundSettings,
    _test: { sceneKind, ambienceKind: () => ambienceKind, settings: soundSettings,
      petSoundProfiles: PET_SOUND_PROFILES, petSoundEvents, petSnapshot, petSoundVolume, playPetSound, epicTheme: EPIC_THEME, recordedFx: RECORDED_FX },
  };

  // ================= CRIADOR DE PERSONAGEM =================
  // Catálogos resumidos e originais. "Versões/livros" mudam o que está
  // disponível: 2024 (Livro do Jogador atual), 2014, expansões da 5e e um
  // modo clássico inspirado nas edições antigas.
  const EDITIONS = [
    { id: '2024', name: 'D&D 2024 (5.5e) — Livro do Jogador', desc: 'Regras atuais da mesa: espécies, classes e antecedentes do livro novo.' },
    { id: '2014', name: 'D&D 2014 (5e) — Livro do Jogador', desc: 'A quinta edição clássica, com meio-elfo e meio-orc.' },
    { id: 'expansoes', name: 'Expansões da 5e — mais povos e o Artífice', desc: 'Espécies de outros livros (kenku, tabaxi, fada, goblin…) e a classe Artífice.' },
    { id: 'classico', name: 'Clássico — espírito das edições antigas', desc: 'Opções enxutas e heroicas, com Cavaleiro e Psiônico como classes extras da casa.' },
    { id: 'xanathar', name: 'D&D 2024 + Livro de Xanathar (adaptado)', desc: 'Base do Livro do Jogador 2024 com as subclasses de Xanathar adaptadas às regras atuais: escolha seu caminho já na criação.' },
  ];
  const SP = (name, speed, trait, editions) => ({ name, speed, trait, editions });
  const SPECIES = [
    SP('Humano', 9, 'Versátil: um talento de origem extra e uma perícia a mais.', ['2024', '2014', 'expansoes', 'classico']),
    SP('Elfo', 9, 'Sentidos aguçados, visão no escuro e resistência a encanto; não dorme como os outros.', ['2024', '2014', 'expansoes', 'classico']),
    SP('Anão', 7.5, 'Resistente a veneno, enxerga no escuro e conhece pedra e metal como ninguém.', ['2024', '2014', 'expansoes', 'classico']),
    SP('Halfling', 7.5, 'Pequeno e sortudo: rerola 1 natural e passa entre pernas de gente grande.', ['2024', '2014', 'expansoes', 'classico']),
    SP('Dragonborn', 9, 'Sopro dracônico do seu ancestral e resistência ao mesmo elemento.', ['2024', '2014', 'expansoes']),
    SP('Gnomo', 7.5, 'Mente esperta contra magia mental e talento para ilusão e invenção.', ['2024', '2014', 'expansoes', 'classico']),
    SP('Orc', 9, 'Fúria de sobrevivência: levanta quando cairia e corre em direção ao perigo.', ['2024', 'expansoes']),
    SP('Tiefling', 9, 'Herança infernal: resistência a fogo e magia sombria de nascença.', ['2024', '2014', 'expansoes']),
    SP('Aasimar', 9, 'Luz celestial: cura pelas mãos e um brilho que afasta o mal.', ['2024', 'expansoes']),
    SP('Golias', 10.5, 'Gigante das montanhas: força de pedra e resistência de avalanche.', ['2024', 'expansoes']),
    SP('Meio-Elfo', 9, 'Entre dois mundos: carisma natural e duas perícias extras.', ['2014', 'classico']),
    SP('Meio-Orc', 9, 'Feroz: críticos mais brutais e recusa cair no primeiro golpe.', ['2014', 'classico']),
    SP('Genasi', 9, 'Filho dos elementos: magia e resistência ligadas a ar, terra, fogo ou água.', ['expansoes']),
    SP('Githyanki', 9, 'Guerreiro astral: mente blindada e saltos mágicos.', ['expansoes']),
    SP('Goblin', 9, 'Pequeno, rápido e escorregadio: some e desengaja com facilidade.', ['expansoes']),
    SP('Hobgoblin', 9, 'Disciplina marcial e ajuda tática aos aliados.', ['expansoes']),
    SP('Kenku', 9, 'Homem-corvo que imita sons e vozes com perfeição.', ['expansoes']),
    SP('Kobold', 9, 'Pequeno e astuto: grita para distrair e ajuda o grupo a acertar.', ['expansoes']),
    SP('Povo Lagarto', 9, 'Caçador de pântano: morde, nada e fabrica armas dos ossos da presa.', ['expansoes']),
    SP('Tabaxi', 9, 'Felino veloz: garras, escalada e arrancadas felinas.', ['expansoes']),
    SP('Tortle', 9, 'Casco natural que funciona como armadura e fôlego de mergulhador.', ['expansoes']),
    SP('Tritão', 9, 'Filho do mar: respira debaixo d’água e fala com criaturas marinhas.', ['expansoes']),
    SP('Yuan-ti', 9, 'Sangue de serpente: resistência a veneno e magia mental.', ['expansoes']),
    SP('Firbolg', 9, 'Gigante gentil da floresta: some da vista e fala com feras e plantas.', ['expansoes']),
    SP('Bugbear', 9, 'Braços longos, furtivo apesar do tamanho e golpe de surpresa.', ['expansoes']),
    SP('Centauro', 12, 'Meio cavalo: galopa, coiceia e carrega o grupo nas costas.', ['expansoes']),
    SP('Fada', 9, 'Pequena e alada: voa e conjura truques feéricos.', ['expansoes']),
    SP('Harengon', 9, 'Povo lebre: salta longe, ouve tudo e reage primeiro.', ['expansoes']),
    SP('Owlin', 9, 'Povo coruja: voa em silêncio e enxerga na noite.', ['expansoes']),
    SP('Sátiro', 10.5, 'Filho da festa e da mata: pula, dança e resiste a magia.', ['expansoes']),
    SP('Anão das Colinas', 7.5, 'PV extra e sabedoria das antigas colinas.', ['classico']),
    SP('Elfo da Floresta', 10.5, 'Passos leves na mata e sentidos de caçador.', ['classico']),
  ];
  const CL = (name, hitDie, primary, saves, skillCount, skills, icon, colors, desc, features, packages, spells, editions) =>
    ({ name, hitDie, primary, saves, skillCount, skills, icon, colors, desc, features, packages, spells: spells || [], editions: editions || ['2024', '2014', 'expansoes', 'classico'] });
  const PK = (name, items, armor, attack, gold) => ({ name, items, armor, attack, gold: gold ?? 15 });
  const CLASSES = [
    CL('Bárbaro', 12, 'FOR', ['FOR', 'CON'], 2, ['Atletismo', 'Intimidação', 'Lidar com Animais', 'Natureza', 'Percepção', 'Sobrevivência'], '🪓', ['#7a2e1d', '#c96a2c'],
      'Fúria bruta e corpo de ferro: entra no meio da luta e aguenta o que derrubaria qualquer um.',
      [['Fúria', 'Ação bônus: dano extra, resistência a dano físico e vantagem em Força por 1 minuto.'], ['Defesa sem Armadura', 'CA = 10 + DES + CON sem armadura.']],
      [PK('Machado grande', ['Machado grande', 'Machadinhas (2)', 'Mochila de explorador', 'Azagaias (4)'], 'sem', { name: 'Machado grande', dice: 12, ability: 'FOR' }),
       PK('Armas duplas', ['Machados de mão (2)', 'Mochila de explorador', 'Azagaias (4)'], 'sem', { name: 'Machado de mão', dice: 6, ability: 'FOR' })]),
    CL('Bardo', 8, 'CAR', ['DES', 'CAR'], 3, ['Acrobacia', 'Atuação', 'Enganação', 'Furtividade', 'História', 'Intuição', 'Intimidação', 'Investigação', 'Percepção', 'Persuasão', 'Prestidigitação'], '🎸', ['#5b2a6e', '#b45aa0'],
      'Música, lábia e magia: inspira os amigos e vira qualquer conversa a seu favor.',
      [['Inspiração Bardica', 'Ação bônus: aliado ganha d6 para somar a um teste que falhou.'], ['Conjuração', 'Magias com Carisma; instrumento como foco.']],
      [PK('Artista de estrada', ['Rapieira', 'Armadura de couro', 'Alaúde', 'Mochila de artista', 'Adaga'], 'couro', { name: 'Rapieira', dice: 8, ability: 'DES' }),
       PK('Cronista', ['Espada curta', 'Armadura de couro', 'Flauta', 'Mochila de diplomata', 'Adaga'], 'couro', { name: 'Espada curta', dice: 6, ability: 'DES' })],
      ['Luzes Dançantes (truque)', 'Zombaria Viciosa (truque)', 'Prestidigitação (truque)', 'Curar Ferimentos', 'Palavra Curativa', 'Enfeitiçar Pessoa', 'Sono', 'Dissonância Sussurrante', 'Heroísmo', 'Detectar Magia']),
    CL('Bruxo', 8, 'CAR', ['SAB', 'CAR'], 2, ['Arcanismo', 'Enganação', 'História', 'Intimidação', 'Intuição', 'Investigação', 'Natureza', 'Religião'], '🔮', ['#241a4d', '#6a3df0'],
      'Pacto com uma entidade poderosa: poucos espaços de magia, mas sempre no talo e voltando no descanso curto.',
      [['Invocações Místicas', 'Poderes permanentes do pacto (ex.: Explosão Mística no nível 2).'], ['Magia de Pacto', 'Espaços recuperam em descanso curto.']],
      [PK('Ocultista', ['Armadura de couro', 'Foice', 'Orbe arcano', 'Mochila de estudioso', 'Adagas (2)'], 'couro', { name: 'Foice', dice: 4, ability: 'DES' }),
       PK('Pactuado de lâmina', ['Armadura de couro', 'Espada curta', 'Varinha', 'Mochila de explorador'], 'couro', { name: 'Espada curta', dice: 6, ability: 'DES' })],
      ['Explosão Mística (truque)', 'Taumaturgia (truque)', 'Ilusão Menor (truque)', 'Orientação (truque)', 'Proteção contra o Bem e o Mal', 'Enfeitiçar Pessoa', 'Detectar Magia', 'Encontrar Familiar', 'Armadura de Agathys']),
    CL('Clérigo', 8, 'SAB', ['SAB', 'CAR'], 2, ['História', 'Intuição', 'Medicina', 'Persuasão', 'Religião'], '✨', ['#8a6d1f', '#e8c95a'],
      'Servo de um deus: cura, protege e fulmina os mortos-vivos com luz sagrada.',
      [['Conjuração', 'Magias divinas com Sabedoria; prepara a cada descanso longo.'], ['Ordem Divina', 'Protetor (armadura pesada) ou Taumaturgo (truque extra).']],
      [PK('Protetor do templo', ['Maça', 'Escudo', 'Cota de malha', 'Símbolo sagrado', 'Mochila de sacerdote'], 'cota+escudo', { name: 'Maça', dice: 6, ability: 'FOR' }),
       PK('Taumaturgo', ['Maça', 'Armadura de couro', 'Símbolo sagrado', 'Mochila de sacerdote', 'Besta leve'], 'couro', { name: 'Besta leve', dice: 8, ability: 'DES' })],
      ['Chama Sagrada (truque)', 'Orientação (truque)', 'Resistência (truque)', 'Curar Ferimentos', 'Palavra Curativa', 'Bênção', 'Escudo da Fé', 'Detectar Magia', 'Raio Guiado']),
    CL('Druida', 8, 'SAB', ['INT', 'SAB'], 2, ['Arcanismo', 'Intuição', 'Lidar com Animais', 'Medicina', 'Natureza', 'Percepção', 'Religião', 'Sobrevivência'], '🌿', ['#274d27', '#6fae4c'],
      'Guardião do equilíbrio natural: magia da terra e, logo, forma de fera.',
      [['Druídico', 'Língua secreta dos druidas.'], ['Conjuração', 'Magias com Sabedoria; Forma Selvagem no nível 2.']],
      [PK('Guardião da mata', ['Cajado', 'Armadura de couro', 'Foco druídico', 'Mochila de explorador'], 'couro', { name: 'Cajado', dice: 6, ability: 'SAB' }),
       PK('Ermitão verde', ['Cimitarra', 'Armadura de couro', 'Foco druídico', 'Mochila de herbalista'], 'couro', { name: 'Cimitarra', dice: 6, ability: 'DES' })],
      ['Elementalismo (truque)', 'Moldar Terra (truque)', 'Raio de Fogo (truque)', 'Curar Ferimentos', 'Palavra Curativa', 'Enredar', 'Fogo das Fadas', 'Onda Trovejante', 'Névoa Obscurecente']),
    CL('Feiticeiro', 6, 'CAR', ['CON', 'CAR'], 2, ['Arcanismo', 'Enganação', 'Intimidação', 'Intuição', 'Persuasão', 'Religião'], '🔥', ['#7a1d2e', '#e05a3a'],
      'Magia no sangue: nasce com o poder e dobra as regras da conjuração.',
      [['Conjuração', 'Magias com Carisma e muitos truques.'], ['Origem Mágica', 'Sua linhagem (dracônica, selvagem, sombria…) desperta.']],
      [PK('Herdeiro arcano', ['Adagas (2)', 'Foco arcano', 'Mochila de explorador'], 'sem', { name: 'Adaga', dice: 4, ability: 'DES' }),
       PK('Viajante místico', ['Bordão', 'Cristal arcano', 'Mochila de estudioso'], 'sem', { name: 'Bordão', dice: 6, ability: 'FOR' })],
      ['Raio de Fogo (truque)', 'Prestidigitação (truque)', 'Luz (truque)', 'Mãos Mágicas (truque)', 'Mísseis Mágicos', 'Escudo Arcano', 'Sono', 'Enfeitiçar Pessoa', 'Onda Trovejante']),
    CL('Guerreiro', 10, 'FOR', ['FOR', 'CON'], 2, ['Acrobacia', 'Atletismo', 'História', 'Intimidação', 'Intuição', 'Lidar com Animais', 'Percepção', 'Sobrevivência'], '⚔️', ['#33455e', '#8aa3c2'],
      'Mestre das armas e da armadura: o mais confiável em qualquer luta.',
      [['Estilo de Luta', 'Especialização com um jeito de lutar (defesa, arquearia, duelo…).'], ['Retomar o Fôlego', 'Ação bônus: recupera PV em plena luta.']],
      [PK('Cavaleiro de linha', ['Espada longa', 'Escudo', 'Cota de malha', 'Mochila de explorador'], 'cota+escudo', { name: 'Espada longa', dice: 8, ability: 'FOR' }),
       PK('Arqueiro', ['Arco longo', 'Armadura de couro', 'Espada curta', 'Aljava com 20 flechas'], 'couro', { name: 'Arco longo', dice: 8, ability: 'DES' }),
       PK('Espadão', ['Espadão', 'Cota de malha', 'Mochila de explorador'], 'cota', { name: 'Espadão', dice: 12, ability: 'FOR' })]),
    CL('Ladino', 8, 'DES', ['DES', 'INT'], 4, ['Acrobacia', 'Atletismo', 'Atuação', 'Enganação', 'Furtividade', 'Intimidação', 'Intuição', 'Investigação', 'Percepção', 'Persuasão', 'Prestidigitação'], '🗡️', ['#2b2b33', '#7a7a8c'],
      'Sombra e precisão: um golpe certeiro vale mais que dez espadadas.',
      [['Ataque Furtivo', 'Dano extra quando tem vantagem ou aliado colado no alvo.'], ['Especialização', 'Dobre a proficiência em duas perícias.'], ['Gíria de Ladrão', 'Código secreto do submundo.']],
      [PK('Assassino de beco', ['Rapieira', 'Arco curto', 'Armadura de couro', 'Ferramentas de ladrão', 'Mochila de assaltante'], 'couro', { name: 'Rapieira', dice: 8, ability: 'DES' }),
       PK('Batedor', ['Espada curta', 'Armadura de couro', 'Ferramentas de ladrão', 'Mochila de explorador', 'Adagas (2)'], 'couro', { name: 'Espada curta', dice: 6, ability: 'DES' })]),
    CL('Mago', 6, 'INT', ['INT', 'SAB'], 2, ['Arcanismo', 'História', 'Intuição', 'Investigação', 'Medicina', 'Religião'], '🧙', ['#1d3a61', '#4a7ab5'],
      'Estudioso do arcano: o grimório guarda a resposta para quase tudo.',
      [['Conjuração', 'Magias com Inteligência a partir do grimório.'], ['Recuperação Arcana', 'Recupera espaços de magia num descanso curto.']],
      [PK('Erudito', ['Bordão', 'Grimório', 'Foco arcano', 'Mochila de estudioso'], 'sem', { name: 'Bordão', dice: 6, ability: 'FOR' }),
       PK('Mago de estrada', ['Adaga', 'Grimório', 'Varinha', 'Mochila de explorador'], 'sem', { name: 'Adaga', dice: 4, ability: 'DES' })],
      ['Raio de Fogo (truque)', 'Mãos Mágicas (truque)', 'Prestidigitação (truque)', 'Luz (truque)', 'Mísseis Mágicos', 'Escudo Arcano', 'Sono', 'Detectar Magia', 'Armadura Arcana', 'Encontrar Familiar']),
    CL('Monge', 8, 'DES', ['FOR', 'DES'], 2, ['Acrobacia', 'Atletismo', 'Furtividade', 'História', 'Intuição', 'Religião'], '🥋', ['#6e4a1f', '#c9973f'],
      'Corpo e mente como arma: golpes em sequência e defesa sem armadura.',
      [['Artes Marciais', 'Golpe desarmado com dado próprio e golpe extra como ação bônus.'], ['Defesa sem Armadura', 'CA = 10 + DES + SAB.']],
      [PK('Discípulo do templo', ['Espada curta', 'Mochila de explorador', 'Dardos (10)'], 'monge', { name: 'Golpe desarmado', dice: 6, ability: 'DES' }),
       PK('Peregrino', ['Bordão', 'Mochila de explorador', 'Dardos (10)'], 'monge', { name: 'Bordão', dice: 6, ability: 'DES' })]),
    CL('Paladino', 10, 'FOR', ['SAB', 'CAR'], 2, ['Atletismo', 'Intimidação', 'Intuição', 'Medicina', 'Persuasão', 'Religião'], '🛡️', ['#5e5320', '#d9c25a'],
      'Juramento sagrado em forma de cavaleiro: cura, protege e pune o mal.',
      [['Mãos Consagradas', 'Reserva de cura pelas mãos.'], ['Sentido Divino', 'Sente celestiais, corruptores e mortos-vivos por perto.']],
      [PK('Cavaleiro jurado', ['Espada longa', 'Escudo', 'Cota de malha', 'Símbolo sagrado', 'Mochila de sacerdote'], 'cota+escudo', { name: 'Espada longa', dice: 8, ability: 'FOR' }),
       PK('Martelo da aurora', ['Martelo de guerra', 'Escudo', 'Cota de malha', 'Símbolo sagrado'], 'cota+escudo', { name: 'Martelo de guerra', dice: 8, ability: 'FOR' })],
      ['Bênção', 'Curar Ferimentos', 'Escudo da Fé', 'Detectar o Mal e o Bem', 'Heroísmo']),
    CL('Patrulheiro', 10, 'DES', ['FOR', 'DES'], 3, ['Atletismo', 'Furtividade', 'Intuição', 'Investigação', 'Lidar com Animais', 'Natureza', 'Percepção', 'Sobrevivência'], '🏹', ['#2e4d33', '#7fae4c'],
      'Caçador das fronteiras: rastreia, embosca e conhece o terreno como a palma da mão.',
      [['Inimigo Favorito', 'Marca do Caçador sempre pronta contra sua presa.'], ['Explorador Nato', 'Terreno difícil e navegação não te atrasam.']],
      [PK('Arqueiro da mata', ['Arco longo', 'Armadura de couro', 'Espadas curtas (2)', 'Mochila de explorador'], 'couro', { name: 'Arco longo', dice: 8, ability: 'DES' }),
       PK('Caçador de lâminas', ['Espadas curtas (2)', 'Armadura de couro', 'Arco curto', 'Mochila de explorador'], 'couro', { name: 'Espada curta', dice: 6, ability: 'DES' })],
      ['Marca do Caçador', 'Curar Ferimentos', 'Falar com Animais', 'Enredar', 'Névoa Obscurecente']),
    CL('Artífice', 8, 'INT', ['CON', 'INT'], 2, ['Arcanismo', 'História', 'Investigação', 'Medicina', 'Natureza', 'Percepção', 'Prestidigitação'], '⚙️', ['#5e3a1d', '#c98a3f'],
      'Inventor arcano: infunde magia em objetos e conserta o impossível.',
      [['Infusões', 'Encanta itens comuns com magia prática.'], ['Conjuração', 'Magias com Inteligência usando ferramentas.']],
      [PK('Ferreiro arcano', ['Maça', 'Armadura de couro', 'Ferramentas de ferreiro', 'Mochila de explorador'], 'couro', { name: 'Maça', dice: 6, ability: 'FOR' }),
       PK('Alquimista', ['Adaga', 'Armadura de couro', 'Suprimentos de alquimista', 'Mochila de estudioso'], 'couro', { name: 'Adaga', dice: 4, ability: 'DES' })],
      ['Prestidigitação (truque)', 'Orientação (truque)', 'Curar Ferimentos', 'Detectar Magia', 'Escudo Arcano', 'Identificar'],
      ['expansoes']),
    CL('Cavaleiro', 10, 'FOR', ['FOR', 'CAR'], 2, ['Atletismo', 'História', 'Intimidação', 'Intuição', 'Lidar com Animais', 'Persuasão'], '🐴', ['#4d2e4d', '#a05aa0'],
      'Classe da casa em espírito clássico: honra, montaria e lança em riste.',
      [['Investida Montada', 'Dano extra ao atacar após galopar.'], ['Código de Honra', 'Presença que impõe respeito (e obrigações).']],
      [PK('Lanceiro', ['Lança de montaria', 'Escudo', 'Cota de malha', 'Mochila de explorador'], 'cota+escudo', { name: 'Lança de montaria', dice: 12, ability: 'FOR' })],
      [], ['classico']),
    CL('Psiônico', 8, 'INT', ['INT', 'SAB'], 2, ['Arcanismo', 'Enganação', 'Intuição', 'Investigação', 'Percepção', 'Persuasão'], '🧠', ['#1d4d5e', '#3fa8c9'],
      'Classe da casa em espírito clássico: o poder da mente sobre matéria e vontade.',
      [['Telepatia Menor', 'Sussurra na mente de quem está perto.'], ['Empurrão Mental', 'Move objetos e empurra criaturas com a mente.']],
      [PK('Mente errante', ['Adaga', 'Armadura de couro', 'Mochila de estudioso'], 'couro', { name: 'Adaga', dice: 4, ability: 'DES' })],
      ['Mãos Mágicas (truque)', 'Ilusão Menor (truque)', 'Enfeitiçar Pessoa', 'Detectar Pensamentos (versão da casa)'],
      ['classico']),
  ];

  // Subclasses: resumos ORIGINAIS e práticos. As de Xanathar foram adaptadas
  // para o D&D 2024 (mesma progressão de subclasse do livro novo: poderes
  // entram nos níveis de subclasse da classe, sem copiar texto do livro).
  const SUB = (name, book, desc) => ({ name, book, desc });
  const SUBCLASSES = {
    'Bárbaro': [SUB('Caminho do Berserker', '2024', 'Fúria frenética: ataque extra e mente que não se dobra.'),
      SUB('Caminho do Coração Selvagem', '2024', 'Espíritos animais guiam sua fúria.'),
      SUB('Guardião Ancestral', 'Xanathar', 'Espíritos dos antepassados protegem seus aliados e punem quem os ataca.'),
      SUB('Arauto da Tempestade', 'Xanathar', 'Sua fúria vira clima: deserto, mar ou tundra ao seu redor.'),
      SUB('Fanático', 'Xanathar', 'Fé e fúria juntas: dano radiante/necrótico e difícil de manter morto.')],
    'Bardo': [SUB('Colégio do Conhecimento', '2024', 'Sabe de tudo um pouco e corta a palavra do inimigo.'),
      SUB('Colégio da Bravura', '2024', 'Bardo de guerra: inspira com armas e armadura.'),
      SUB('Colégio do Glamour', 'Xanathar', 'Beleza feérica que encanta e comanda a cena.'),
      SUB('Colégio das Espadas', 'Xanathar', 'Floreios de lâmina com a graça de um dançarino.'),
      SUB('Colégio dos Sussurros', 'Xanathar', 'Segredos, medo e identidades roubadas.')],
    'Bruxo': [SUB('O Ínfero', '2024', 'Fogo infernal e sorte sombria.'),
      SUB('O Grande Antigo', '2024', 'Mente, sussurros e loucura cósmica.'),
      SUB('A Fada', '2024', 'Encanto, medo e passos feéricos.'),
      SUB('O Celestial', 'Xanathar', 'Luz que cura e queima o mal.'),
      SUB('A Lâmina Maldita (Hexblade)', 'Xanathar', 'Arma amaldiçoada que luta com Carisma e marca a presa.')],
    'Clérigo': [SUB('Domínio da Vida', '2024', 'Cura máxima e proteção aos caídos.'),
      SUB('Domínio da Luz', '2024', 'Fogo e clarão contra a escuridão.'),
      SUB('Domínio da Guerra', '2024', 'Sacerdote de batalha, arma e escudo.'),
      SUB('Domínio da Forja', 'Xanathar', 'Bênção do ferreiro: armadura abençoada e resistência a fogo.'),
      SUB('Domínio da Sepultura', 'Xanathar', 'Guardião da fronteira entre vida e morte; pune quem foge dela.')],
    'Druida': [SUB('Círculo da Terra', '2024', 'Magia do terreno e recuperação de espaços.'),
      SUB('Círculo da Lua', '2024', 'Forma Selvagem de combate, feras fortes.'),
      SUB('Círculo dos Sonhos', 'Xanathar', 'Cura feérica e descanso protegido.'),
      SUB('Círculo do Pastor', 'Xanathar', 'Espíritos totêmicos que fortalecem suas invocações.')],
    'Feiticeiro': [SUB('Linhagem Dracônica', '2024', 'Escamas, resistência elemental e presença de dragão.'),
      SUB('Magia Selvagem', '2024', 'Surto caótico: a magia escapa do controle (para o bem e para o mal).'),
      SUB('Alma Divina', 'Xanathar', 'Sangue celestial: magias de clérigo e asas de luz.'),
      SUB('Magia das Sombras', 'Xanathar', 'Escuridão, cão de sombra e recusa em cair.'),
      SUB('Feitiçaria da Tempestade', 'Xanathar', 'Vento e raio correndo nas veias.')],
    'Guerreiro': [SUB('Campeão', '2024', 'Crítico mais fácil e corpo atlético.'),
      SUB('Mestre de Batalha', '2024', 'Manobras táticas com dados de superioridade.'),
      SUB('Cavaleiro Arcano', '2024', 'Espada e magia no mesmo turno.'),
      SUB('Arqueiro Arcano', 'Xanathar', 'Flechas mágicas com efeitos especiais.'),
      SUB('Cavaleiro', 'Xanathar', 'Defensor montado que marca e protege os aliados.'),
      SUB('Samurai', 'Xanathar', 'Espírito inquebrável: vantagem e PV temporários na hora certa.')],
    'Ladino': [SUB('Ladrão', '2024', 'Mãos rápidas, escalada e uso de itens mágicos.'),
      SUB('Assassino', '2024', 'Primeiro golpe devastador contra quem não te viu.'),
      SUB('Trapaceiro Arcano', '2024', 'Ilusão e encantamento de bolso.'),
      SUB('Inquisitivo', 'Xanathar', 'Olho que lê mentiras e pontos fracos.'),
      SUB('Mestre da Mente', 'Xanathar', 'Manipula pessoas e ajuda aliados de longe.'),
      SUB('Batedor', 'Xanathar', 'Explorador veloz, difícil de encurralar.'),
      SUB('Espadachim', 'Xanathar', 'Duelo elegante: furtivo sem precisar se esconder.')],
    'Mago': [SUB('Evocação', '2024', 'Explosões que poupam os amigos.'),
      SUB('Abjuração', '2024', 'Escudos e proteções arcanas.'),
      SUB('Ilusão', '2024', 'Realidade é sugestão.'),
      SUB('Necromancia', '2024', 'Comanda os mortos e rouba vida.'),
      SUB('Magia de Guerra', 'Xanathar', 'Mago de campo de batalha: defesa e iniciativa afiadas.')],
    'Monge': [SUB('Mão Aberta', '2024', 'Rajada que derruba, empurra e cala a reação.'),
      SUB('Guerreiro dos Elementos', '2024', 'Golpes elementais com alcance — terra, pedra e tremor.'),
      SUB('Sombra', '2024', 'Escuridão e teleporte entre sombras.'),
      SUB('Misericórdia', '2024', 'Cura e envenena com os punhos.'),
      SUB('Mestre Bêbado', 'Xanathar', 'Estilo cambaleante impossível de prever.'),
      SUB('Kensei', 'Xanathar', 'A arma como extensão do corpo e da meditação.'),
      SUB('Alma Solar', 'Xanathar', 'Raios de luz radiante saindo das mãos.')],
    'Paladino': [SUB('Juramento de Devoção', '2024', 'O cavaleiro clássico da luz.'),
      SUB('Juramento dos Anciões', '2024', 'Guardião da vida e da natureza.'),
      SUB('Juramento de Vingança', '2024', 'Caçador implacável do mal maior.'),
      SUB('Juramento de Conquista', 'Xanathar', 'Medo e domínio: o tirano de armadura brilhante.'),
      SUB('Juramento de Redenção', 'Xanathar', 'Paz primeiro; a espada só quando não há outro caminho.')],
    'Patrulheiro': [SUB('Caçador', '2024', 'Especialista em derrubar presas grandes e numerosas.'),
      SUB('Mestre das Feras', '2024', 'Companheiro animal que luta ao seu lado.'),
      SUB('Andarilho Feérico', '2024', 'Magia feérica e charme de outro mundo.'),
      SUB('Perseguidor Sombrio', 'Xanathar', 'Caçador da escuridão: invisível para visão no escuro.'),
      SUB('Andarilho do Horizonte', 'Xanathar', 'Teleporte curto e dano de força entre planos.'),
      SUB('Caçador de Monstros', 'Xanathar', 'Estuda a presa e anula os truques dela.')],
    'Artífice': [SUB('Alquimista', 'Expansões', 'Elixires experimentais para cada situação.'),
      SUB('Armeiro', 'Expansões', 'Armadura arcana que vira arma.'),
      SUB('Artilheiro', 'Expansões', 'Canhão arcano portátil.'),
      SUB('Ferreiro de Batalha', 'Expansões', 'Defensor de aço que luta ao seu lado.')],
  };
  const subclassesFor = (clsName, edition) => (SUBCLASSES[clsName] || [])
    .filter((s) => edition === 'xanathar' || edition === 'expansoes' || s.book !== 'Xanathar');
  const BG = (name, abilities, featName, featDesc, skills, tool, items, gold) =>
    ({ name, abilities, featName, featDesc, skills, tool, items, gold });
  const BACKGROUNDS = [
    BG('Acólito', ['INT', 'SAB', 'CAR'], 'Iniciado em Magia (Clérigo)', 'Dois truques de clérigo e Curar Ferimentos 1x por descanso longo.', ['Intuição', 'Religião'], 'Suprimentos de caligrafia', ['Símbolo sagrado', 'Livro de orações', 'Roupas de sacerdote'], 8),
    BG('Artesão', ['FOR', 'DES', 'INT'], 'Fabricante', 'Desconto e perícia ao fabricar itens com suas ferramentas.', ['Investigação', 'Persuasão'], 'Ferramentas de artesão', ['Ferramentas do ofício', 'Roupas de viagem'], 32),
    BG('Charlatão', ['DES', 'CON', 'CAR'], 'Habilidoso', 'Proficiência em três perícias ou ferramentas à escolha.', ['Enganação', 'Prestidigitação'], 'Kit de falsificação', ['Roupas finas', 'Disfarce simples'], 15),
    BG('Criminoso', ['DES', 'CON', 'INT'], 'Alerta', 'Iniciativa maior e difícil ser surpreendido.', ['Furtividade', 'Prestidigitação'], 'Ferramentas de ladrão', ['Pé de cabra', 'Roupas escuras com capuz'], 16),
    BG('Artista', ['FOR', 'DES', 'CAR'], 'Músico', 'Inspira aliados com uma canção nos descansos.', ['Acrobacia', 'Atuação'], 'Instrumento musical', ['Instrumento musical', 'Traje de palco'], 11),
    BG('Fazendeiro', ['FOR', 'CON', 'SAB'], 'Resistente', 'PV extra a cada nível e fôlego de quem trabalha a terra.', ['Lidar com Animais', 'Natureza'], 'Ferramentas de carpinteiro', ['Foice', 'Roupas de trabalho'], 30),
    BG('Guarda', ['FOR', 'INT', 'SAB'], 'Alerta', 'Iniciativa maior e difícil ser surpreendido.', ['Atletismo', 'Percepção'], 'Jogo de dados', ['Lança', 'Uniforme da guarda', 'Apito'], 10),
    BG('Guia', ['DES', 'CON', 'SAB'], 'Iniciado em Magia (Druida)', 'Dois truques de druida e uma magia de 1º círculo.', ['Furtividade', 'Sobrevivência'], 'Ferramentas de cartógrafo', ['Bordão', 'Roupas de viagem', 'Mapa da região'], 3),
    BG('Eremita', ['CON', 'SAB', 'CAR'], 'Curandeiro', 'Kit de cura mais eficiente e rerola 1 nos dados de cura.', ['Medicina', 'Religião'], 'Kit de herbalismo', ['Bordão', 'Kit de herbalismo', 'Roupas simples'], 16),
    BG('Mercador', ['CON', 'INT', 'CAR'], 'Sortudo', 'Pontos de sorte para rerolar dados decisivos.', ['Lidar com Animais', 'Persuasão'], 'Ferramentas de navegador', ['Balança de mercador', 'Roupas de viagem'], 22),
    BG('Nobre', ['FOR', 'INT', 'CAR'], 'Habilidoso', 'Proficiência em três perícias ou ferramentas à escolha.', ['História', 'Persuasão'], 'Jogo de xadrez', ['Roupas finas', 'Anel de sinete'], 29),
    BG('Sábio', ['CON', 'INT', 'SAB'], 'Iniciado em Magia (Mago)', 'Dois truques de mago e uma magia de 1º círculo.', ['Arcanismo', 'História'], 'Suprimentos de caligrafia', ['Livro de notas', 'Roupas de estudioso'], 8),
    BG('Marinheiro', ['FOR', 'DES', 'SAB'], 'Brigão de Taverna', 'Punhos que contam como arma e empurram no acerto.', ['Acrobacia', 'Percepção'], 'Ferramentas de navegador', ['Adaga', 'Corda de 15 m', 'Roupas de marinheiro'], 20),
    BG('Escriba', ['DES', 'INT', 'SAB'], 'Habilidoso', 'Proficiência em três perícias ou ferramentas à escolha.', ['Investigação', 'Percepção'], 'Suprimentos de caligrafia', ['Pergaminhos', 'Tinta e pena', 'Roupas de escriba'], 23),
    BG('Soldado', ['FOR', 'DES', 'CON'], 'Atacante Selvagem', 'Rerola o dano de arma uma vez por turno e fica com o maior.', ['Atletismo', 'Intimidação'], 'Jogo de dados', ['Lança', 'Uniforme', 'Insígnia da patente'], 14),
    BG('Andarilho', ['DES', 'SAB', 'CAR'], 'Sortudo', 'Pontos de sorte para rerolar dados decisivos.', ['Intuição', 'Furtividade'], 'Ferramentas de ladrão', ['Adaga', 'Roupas de viagem', 'Mapa gasto'], 16),
  ];
  const ATTRS = ['FOR', 'DES', 'CON', 'INT', 'SAB', 'CAR'];
  const STANDARD_ARRAY = [15, 14, 13, 12, 10, 8];
  const creator = { edition: '2024', species: 'Humano', cls: 'Guerreiro', background: 'Soldado',
    attrs: { FOR: 15, DES: 13, CON: 14, INT: 10, SAB: 12, CAR: 8 },
    bonus2: 'FOR', bonus1: 'CON', originBonus: '', skills: [], spells: [], pack: 0, alignment: 'Neutro e Bom', subclass: '', explain: true, appliedMsg: '',
    appearance: { age: '', height: '', weight: '', eyes: '', hair: '', skin: '', build: '', marks: '' },
    details: { faith: '', gender: '', traits: '', ideals: '', bonds: '', flaws: '',
      allies: '', notes: '', extraInventory: '', languages: '', heroicInspiration: true },
    pet: { speciesId: '', name: '', photo: '', photoFocus: { x: 50, y: 35 } } };
  // Catálogo de pets vem do servidor (/api/pets): uma fonte só, sem divergir
  // da ficha/combate. Carrega uma vez e redesenha preservando o formulário.
  let petCatalog = [];
  let petCatalogLoading = false;
  function loadPetCatalog() {
    if (petCatalog.length || petCatalogLoading || typeof fetch !== 'function') return;
    petCatalogLoading = true;
    fetch('/api/pets').then((r) => r.json()).then((data) => {
      if (Array.isArray(data?.pets)) { petCatalog = data.pets; if (!$('#creatorForm')?.hidden) renderCreator(); }
    }).catch(() => {}).finally(() => { petCatalogLoading = false; });
  }
  function petStepHtml(cls, stepNum) {
    loadPetCatalog();
    const selected = petCatalog.find((x) => x.id === creator.pet.speciesId) || null;
    const cards = petCatalog.map((pet) => `
      <button type="button" class="creator-card pet-card ${creator.pet.speciesId === pet.id ? 'selected' : ''}" data-cr-pet="${esc(pet.id)}">
        <strong>${esc(pet.icon)} ${esc(pet.name)}${pet.classes.includes(cls.name) ? ' ⭐' : ''}</strong>
        <span><b>${esc(pet.role)}.</b> ${esc(pet.benefit)}</span>
        <em>PV ${pet.level1.maxHp} · CA ${pet.level1.ac} · ${esc(pet.level1.attack.name)} +${pet.level1.attack.bonus} (1d${pet.level1.attack.dice}+${pet.level1.attack.dmgBonus}) · Especial nível ${pet.special.unlock}: ${esc(pet.special.name)}</em>
      </button>`).join('');
    const detail = selected ? `
      <div class="creator-detail pet-detail">
        <h4>${esc(selected.icon)} ${esc(selected.name)} — ${esc(selected.role)}</h4>
        <p>${esc(selected.benefit)}</p>
        ${prosCons(selected.pros, selected.cons)}
        <p><strong>Combina especialmente com:</strong> ${esc(selected.classes.join(', '))}. Qualquer classe pode ter qualquer pet — ⭐ é só sugestão.</p>
        <p><strong>Como funciona:</strong> o pet sobe de nível junto com você, age no seu turno em combate, pode ser alvo e, a 0 PV, fica inconsciente sem morrer de vez (descanso/cura traz de volta). A habilidade especial recarrega no descanso. Fora de combate, peça ajuda dele nos testes do papel dele. NPCs reagem ao pet junto de você — medo, admiração, risada e até cobrança por bagunça.</p>
        <h4>🌟 Habilidades nível a nível</h4>
        <ol class="pet-abilities">${selected.abilities.map((a) => `<li><strong>Nível ${a.level} · ${esc(a.name)}:</strong> ${esc(a.desc)}</li>`).join('')}</ol>
        <div class="grid2">
          <label>Nome do pet <input id="crPetName" value="${esc(creator.pet.name)}" maxlength="40" placeholder="Ex.: Bento, Fang, Aurora..."></label>
          <label>Foto do pet (opcional) <input id="crPetPhoto" type="file" accept="image/*"></label>
        </div>
        <p class="pet-name-preview" id="crPetNamePreview">🐾 Prévia do pet: <strong>${esc(creator.pet.name.trim() || selected.name)}</strong> (${esc(selected.name)}) — o nome aparece aqui e na prévia da ficha enquanto você digita.</p>
        ${creator.pet.photo ? `<p class="pet-photo-preview"><img src="${creator.pet.photo}" alt="Foto do pet" style="object-position:${creator.pet.photoFocus?.x ?? 50}% ${creator.pet.photoFocus?.y ?? 42}%"> <button type="button" id="crPetPhotoRemove">📷 Remover foto do pet</button></p>`
          : '<p class="muted small">Sem foto, a mesa gera uma imagem realista do animal no estilo da mesa quando ele aparecer em cena.</p>'}
      </div>` : '';
    return `<fieldset class="creator-step pet-step"><legend>${stepNum} · 🐾 Quer um pet?</legend>
      <p class="step-help">Opcional e divertido: um animal companheiro com nome, foto, PV próprios e habilidades que liberam <strong>nível a nível</strong> junto com você. Ele ajuda em combate e nos testes do papel dele, e o mundo reage a ele ao seu lado. ⭐ = sugestão para ${esc(cls.name)}.</p>
      <div class="creator-grid">
        <button type="button" class="creator-card pet-card ${!creator.pet.speciesId ? 'selected' : ''}" data-cr-pet="">
          <strong>Sem pet por agora</strong><span>Você pode adotar um depois, direto na ficha, sem recriar o personagem.</span>
        </button>
        ${cards || '<p class="muted">Carregando os animais...</p>'}
      </div>
      ${detail}
    </fieldset>`;
  }

  // ===== Guia para iniciantes (linguagem simples, resumos originais) =====
  const ATTR_INFO = {
    FOR: ['Força', 'Músculo e impacto.', 'Bater com armas pesadas, empurrar, escalar, nadar e carregar peso.', 'Você bate fraco com armas de força e sofre para empurrar ou escalar.'],
    DES: ['Destreza', 'Agilidade, reflexo e mira.', 'Acertar com arco/adaga/rapieira, desviar (ajuda na CA), furtividade e iniciativa.', 'Você reage devagar, acerta menos com armas leves e é mais fácil de acertar.'],
    CON: ['Constituição', 'Saúde e resistência do corpo.', 'Define quantos PV você tem e ajuda a aguentar veneno, frio e esforço.', 'Você cai rápido: poucos PV para qualquer classe. Quase ninguém deve deixar CON baixa.'],
    INT: ['Inteligência', 'Estudo, memória e raciocínio.', 'Magia de mago/artífice, investigar pistas, história e conhecimento arcano.', 'Você entende menos pistas e livros; para mago, suas magias ficam fracas.'],
    SAB: ['Sabedoria', 'Percepção, intuição e bom senso.', 'Notar emboscadas, ler pessoas, magia de clérigo/druida e resistir a encantos.', 'Você percebe menos perigo e cai mais fácil em truques mentais.'],
    CAR: ['Carisma', 'Presença, lábia e força de vontade.', 'Convencer, enganar, intimidar, atuar e magia de bardo/bruxo/feiticeiro.', 'Você convence menos na conversa; para conjuradores de CAR, a magia enfraquece.'],
  };
  const SKILL_INFO = {
    'Acrobacia':'Equilíbrio, cambalhota e escapar de agarrão.', 'Arcanismo':'Entender magia, runas e criaturas mágicas.',
    'Atletismo':'Escalar, nadar, saltar e forçar caminho.', 'Atuação':'Cantar, tocar, dançar e prender atenção.',
    'Enganação':'Mentir e blefar sem ser percebido.', 'Furtividade':'Andar escondido e sem fazer barulho.',
    'História':'Lembrar fatos, reinos, guerras e lendas.', 'Intimidação':'Assustar ou pressionar alguém.',
    'Intuição':'Perceber mentira, medo e intenção escondida.', 'Investigação':'Procurar pistas e deduzir o que aconteceu.',
    'Lidar com Animais':'Acalmar, montar e conduzir animais.', 'Medicina':'Estabilizar caído e tratar ferimentos.',
    'Natureza':'Plantas, animais, clima e terreno.', 'Percepção':'Ver, ouvir e notar perigo a tempo.',
    'Persuasão':'Convencer na conversa, sem ameaça.', 'Prestidigitação':'Mãos rápidas: furtar, esconder e truques.',
    'Religião':'Deuses, templos, rituais e mortos-vivos.', 'Sobrevivência':'Rastrear, caçar, não se perder e achar abrigo.',
  };
  const SPELL_INFO = {
    'Luzes Dançantes (truque)':'Luzinhas flutuantes para iluminar e distrair.', 'Zombaria Viciosa (truque)':'Insulto mágico que machuca e atrapalha o próximo ataque do alvo.',
    'Prestidigitação (truque)':'Truquezinho útil: limpar, acender vela, criar som ou cheiro.', 'Curar Ferimentos':'Cura boa tocando o aliado.',
    'Palavra Curativa':'Cura menor, mas de longe e rápida — ótima para levantar aliado caído.', 'Enfeitiçar Pessoa':'Deixa uma pessoa amigável por um tempo.',
    'Sono':'Faz criaturas fracas dormirem e saírem da luta.', 'Dissonância Sussurrante':'Dor mental que faz o alvo fugir.',
    'Heroísmo':'Aliado fica corajoso e ganha PV temporários.', 'Detectar Magia':'Sente onde há magia por perto.',
    'Explosão Mística (truque)':'O tiro mágico principal do bruxo, sem gastar espaço.', 'Taumaturgia (truque)':'Voz trovejante, tremor leve e efeitos de presença.',
    'Ilusão Menor (truque)':'Imagem ou som falso pequeno.', 'Orientação (truque)':'Ajuda um aliado com +1d4 num teste.',
    'Proteção contra o Bem e o Mal':'Protege contra criaturas sobrenaturais e possessão.', 'Encontrar Familiar':'Invoca um animalzinho ajudante que enxerga por você.',
    'Armadura de Agathys':'Gelo protetor que também machuca quem te bate.', 'Chama Sagrada (truque)':'Luz sagrada que queima um alvo.',
    'Resistência (truque)':'Ajuda aliado a resistir a um efeito.', 'Bênção':'Até 3 aliados ganham +1d4 em ataques e resistências.',
    'Escudo da Fé':'Uma barreira de fé aumenta a CA de um aliado.', 'Raio Guiado':'Raio de luz forte que ainda ajuda o próximo a acertar.',
    'Elementalismo (truque)':'Mexer com terra, ar, fogo e água em pequena escala.', 'Moldar Terra (truque)':'Escavar e moldar terra e pedra solta.',
    'Raio de Fogo (truque)':'Tiro de fogo à distância, sem gastar espaço.', 'Enredar':'Plantas prendem inimigos no lugar.',
    'Fogo das Fadas':'Marca inimigos com luz: ficam mais fáceis de acertar.', 'Onda Trovejante':'Explosão de som que empurra quem está perto.',
    'Névoa Obscurecente':'Névoa espessa para fugir ou se esconder.', 'Luz (truque)':'Um objeto vira lanterna mágica.',
    'Mãos Mágicas (truque)':'Mão invisível que pega e move objetos leves.', 'Mísseis Mágicos':'Dardos de força que acertam sempre.',
    'Escudo Arcano':'Reação que aumenta sua CA na hora do golpe.', 'Armadura Arcana':'Proteção mágica para quem não usa armadura.',
    'Marca do Caçador':'Marca a presa: seus acertos nela doem mais.', 'Falar com Animais':'Conversar com bichos e pedir informações.',
    'Identificar':'Descobrir o que um item mágico faz.', 'Detectar o Mal e o Bem':'Sente presença sobrenatural e lugares consagrados/profanados.',
    'Detectar Pensamentos (versão da casa)':'Ouvir pensamentos superficiais de quem está perto.',
  };
  // papel, dificuldade, vantagens, desvantagens, ordem de atributos,
  // antecedente, perícias, magias, pacote, caminho e dica de iniciante
  const CG = (role, diff, pros, cons, order, bg, skills, spells, pack, path, tip) =>
    ({ role, diff, pros, cons, order, bg, skills, spells, pack, path, tip });
  const CLASS_GUIDE = {
    'Bárbaro': CG('Linha de frente: fica na frente apanhando pelo grupo e batendo forte.', 'Fácil',
      ['Muitos PV: é quem mais aguenta porrada', 'Fúria deixa o dano e a resistência enormes', 'Pouca coisa para decorar no começo'],
      ['Quase nada para fazer fora de luta além de força', 'Sem armadura pesada: depende de DES e CON', 'Longe do inimigo, perde força'],
      ['FOR','CON','DES','SAB','CAR','INT'], 'Soldado', ['Atletismo','Percepção'], [], 0, 'Caminho do Berserker',
      'Entre em Fúria no primeiro turno de luta e fique colado no inimigo mais perigoso.'),
    'Bardo': CG('Suporte e conversa: inspira amigos, cura e resolve muita coisa falando.', 'Médio',
      ['Melhor conversador do grupo', 'Inspiração salva o teste que falhou', 'Cura, encanta e ainda luta um pouco'],
      ['Não é o mais forte nem o mais resistente', 'Precisa escolher bem quando gastar magia', 'Muitas opções podem confundir no início'],
      ['CAR','DES','CON','SAB','INT','FOR'], 'Artista', ['Persuasão','Enganação','Percepção'],
      ['Zombaria Viciosa (truque)','Luzes Dançantes (truque)','Palavra Curativa','Sono','Enfeitiçar Pessoa','Heroísmo'], 0, 'Colégio do Conhecimento',
      'Guarde Inspiração para quando um amigo falhar por pouco — é aí que ela brilha.'),
    'Bruxo': CG('Atirador mágico de pacto: tiro forte toda rodada e poucos truques poderosos.', 'Médio',
      ['Explosão Mística acerta forte sem gastar espaço', 'Magia volta já no descanso curto', 'Clima sombrio e poderes diferentes'],
      ['Pouquíssimos espaços de magia por luta', 'Se errar o posicionamento, cai rápido', 'O pacto pode cobrar favores na história'],
      ['CAR','CON','DES','SAB','INT','FOR'], 'Charlatão', ['Intimidação','Arcanismo'],
      ['Explosão Mística (truque)','Taumaturgia (truque)','Ilusão Menor (truque)','Armadura de Agathys','Enfeitiçar Pessoa','Detectar Magia'], 0, 'O Ínfero',
      'Fique atrás dos lutadores e atire toda rodada; guarde a magia grande para o momento certo.'),
    'Clérigo': CG('Curandeiro e escudo do grupo: mantém todo mundo de pé.', 'Fácil',
      ['Melhor cura do jogo', 'Armadura boa: não é frágil', 'Bênção ajuda o grupo inteiro de uma vez'],
      ['Dano direto menor que o de magos de ataque', 'Grupo espera que você gaste magia curando', 'Precisa preparar magias a cada dia'],
      ['SAB','CON','FOR','CAR','DES','INT'], 'Acólito', ['Medicina','Persuasão'],
      ['Orientação (truque)','Chama Sagrada (truque)','Resistência (truque)','Bênção','Curar Ferimentos','Palavra Curativa'], 0, 'Domínio da Vida',
      'Abra lutas difíceis com Bênção e cure quem cair — levantar aliado vale mais que bater.'),
    'Druida': CG('Guardião da natureza: controla o campo, cura e depois vira fera.', 'Médio',
      ['Enredar e Fogo das Fadas viram lutas', 'Cura e ainda causa dano', 'Forma Selvagem (nível 2) é muito divertida'],
      ['Armadura limitada, sem metal', 'Muitas magias para escolher', 'Na forma de fera você não conjura'],
      ['SAB','CON','DES','INT','CAR','FOR'], 'Guia', ['Percepção','Natureza'],
      ['Elementalismo (truque)','Moldar Terra (truque)','Raio de Fogo (truque)','Curar Ferimentos','Enredar','Fogo das Fadas'], 0, 'Círculo da Terra',
      'Prenda os inimigos com Enredar antes de curar: inimigo preso não bate nos amigos.'),
    'Feiticeiro': CG('Canhão de magia: muito dano arcano, pouca vida.', 'Médio',
      ['Muitos truques: sempre tem magia para usar', 'Dano alto desde o nível 1', 'Depois dobra as regras da conjuração'],
      ['PV baixíssimo: dois golpes e cai', 'Sem armadura: posição é tudo', 'Poucas perícias e pouca utilidade fora de luta'],
      ['CAR','CON','DES','SAB','INT','FOR'], 'Charlatão', ['Enganação','Persuasão'],
      ['Raio de Fogo (truque)','Luz (truque)','Prestidigitação (truque)','Mãos Mágicas (truque)','Escudo Arcano','Sono'], 0, 'Linhagem Dracônica',
      'Nunca fique na frente. Escudo Arcano é seu botão de emergência.'),
    'Guerreiro': CG('Lutador completo: arma, armadura e fôlego para qualquer luta.', 'Fácil',
      ['Acerta e aguenta muito bem', 'Retomar o Fôlego cura no meio da luta', 'Funciona com qualquer arma que encontrar'],
      ['Pouca magia e pouca conversa', 'Fora de combate, depende de perícias simples', 'Pode parecer “sem truques” no começo'],
      ['FOR','CON','DES','SAB','CAR','INT'], 'Soldado', ['Atletismo','Percepção'], [], 0, 'Campeão',
      'Fique entre os inimigos e os amigos frágeis. Simples e muito eficaz.'),
    'Ladino': CG('Especialista furtivo: abre fechadura, desarma armadilha e dá um golpe certeiro.', 'Médio',
      ['Ataque Furtivo causa dano enorme', 'Muitas perícias: resolve quase tudo fora de luta', 'Especialização deixa você mestre em 2 coisas'],
      ['Sozinho contra vários inimigos, sofre', 'Sem vantagem/aliado perto, o dano cai', 'PV médio: não é tanque'],
      ['DES','CON','SAB','CAR','INT','FOR'], 'Criminoso', ['Percepção','Acrobacia','Investigação','Enganação'], [], 0, 'Ladrão',
      'Ataque quem já está lutando com um amigo seu: o Furtivo entra sem precisar se esconder.'),
    'Mago': CG('Estudioso arcano: a maior caixa de ferramentas mágicas do jogo.', 'Avançado',
      ['Magia para quase todo problema', 'Sono e Mísseis Mágicos vencem lutas cedo', 'Grimório cresce com pergaminhos achados'],
      ['PV baixíssimo e sem armadura', 'Precisa preparar magias e pensar antes', 'Se for cercado, cai muito rápido'],
      ['INT','CON','DES','SAB','CAR','FOR'], 'Sábio', ['Investigação','Intuição'],
      ['Raio de Fogo (truque)','Mãos Mágicas (truque)','Prestidigitação (truque)','Luz (truque)','Mísseis Mágicos','Escudo Arcano','Sono','Armadura Arcana','Detectar Magia'], 0, 'Evocação',
      'Conjure Armadura Arcana no começo do dia e fique longe da linha de frente.'),
    'Monge': CG('Lutador veloz de punhos: bate várias vezes e se move muito.', 'Médio',
      ['Dois golpes por turno já no nível 1', 'Defesa boa sem armadura (DES + SAB)', 'Depois corre pelas paredes e desvia de flecha'],
      ['Precisa de DES e SAB altas ao mesmo tempo', 'PV médio e dano por golpe menor', 'Recursos (Foco) acabam rápido no início'],
      ['DES','SAB','CON','FOR','CAR','INT'], 'Andarilho', ['Acrobacia','Atletismo'], [], 0, 'Mão Aberta',
      'Bata, use o golpe bônus e saia do alcance quando estiver machucado.'),
    'Paladino': CG('Cavaleiro sagrado: tanque que cura e pune o mal.', 'Fácil',
      ['Armadura pesada e muitos PV', 'Cura pelas mãos sem gastar magia', 'Presença forte na conversa e na luta'],
      ['Juramento cobra conduta na história', 'Magia pouca e tardia', 'Lento com armadura pesada para furtividade'],
      ['FOR','CAR','CON','SAB','DES','INT'], 'Nobre', ['Atletismo','Intuição'],
      ['Bênção','Curar Ferimentos','Escudo da Fé','Heroísmo','Detectar o Mal e o Bem'], 0, 'Juramento de Devoção',
      'Você é a parede do grupo: proteja quem cura e quem conjura.'),
    'Patrulheiro': CG('Caçador e guia: rastreia, embosca e atira de longe.', 'Fácil',
      ['Ótimo dano à distância com Marca do Caçador', 'Percepção e Sobrevivência evitam emboscada', 'Ainda cura um pouco'],
      ['Magia pouca', 'Perde força em salão apertado sem distância', 'Precisa de DES e SAB boas'],
      ['DES','SAB','CON','FOR','INT','CAR'], 'Guia', ['Percepção','Natureza','Lidar com Animais'],
      ['Marca do Caçador','Curar Ferimentos','Falar com Animais','Enredar','Névoa Obscurecente'], 0, 'Caçador',
      'Marque o alvo mais perigoso e atire nele até cair; não espalhe dano.'),
    'Artífice': CG('Inventor arcano: encanta itens e resolve problema com ferramenta.', 'Avançado',
      ['Infusões deixam armas/armaduras mágicas', 'Cura, detecta e identifica itens', 'Muito útil fora de combate'],
      ['Dano direto modesto no começo', 'Muitas regras de item para aprender', 'Depende das ferramentas sempre à mão'],
      ['INT','CON','DES','SAB','CAR','FOR'], 'Artesão', ['Arcanismo','Investigação'],
      ['Prestidigitação (truque)','Orientação (truque)','Curar Ferimentos','Detectar Magia','Escudo Arcano','Identificar'], 0, 'Ferreiro de Batalha',
      'Infunda a arma do lutador do grupo: seu melhor dano é o amigo acertando mais.'),
    'Cavaleiro': CG('Cavaleiro clássico de montaria e honra (classe da casa).', 'Fácil',
      ['Investida montada causa dano alto', 'Presença e honra abrem portas sociais', 'Armadura pesada e escudo'],
      ['Sem montaria, perde o melhor golpe', 'Código de honra limita certas ações', 'Pouca utilidade furtiva'],
      ['FOR','CAR','CON','DES','SAB','INT'], 'Nobre', ['Atletismo','Intimidação'], [], 0, '',
      'Em campo aberto, galope antes de atacar; em dungeon, lute a pé protegendo o grupo.'),
    'Psiônico': CG('Mente como arma: telepatia e empurrões mentais (classe da casa).', 'Médio',
      ['Lê e influencia mentes', 'Truques úteis sem gastar espaço', 'Resolve cenas sociais de jeito único'],
      ['Corpo frágil', 'Poderes mentais falham contra mente forte', 'Pouco dano físico'],
      ['INT','SAB','CON','DES','CAR','FOR'], 'Sábio', ['Intuição','Investigação'],
      ['Mãos Mágicas (truque)','Ilusão Menor (truque)','Enfeitiçar Pessoa','Detectar Pensamentos (versão da casa)'], 0, '',
      'Use telepatia para coordenar o grupo em silêncio antes de agir.'),
  };
  const SPECIES_GUIDE = {
    'Humano': ['Combina com qualquer classe e ganha talento/perícia extra.', 'Sem visão no escuro nem truque exótico.', 'Todas as classes'],
    'Elfo': ['Visão no escuro, sentidos finos e resistência a encanto.', 'Corpo leve: não é o mais resistente.', 'Mago, Ladino, Patrulheiro, Druida'],
    'Anão': ['Duro na queda, resiste a veneno e enxerga no escuro.', 'Anda um pouco menos (7,5 m).', 'Guerreiro, Clérigo, Paladino, Bárbaro'],
    'Halfling': ['Sortudo: rerola 1 natural; pequeno e difícil de encurralar.', 'Anda menos e armas pesadas são ruins para ele.', 'Ladino, Bardo, Patrulheiro'],
    'Dragonborn': ['Sopro elemental em área e resistência ao mesmo elemento.', 'Sopro tem usos limitados por dia.', 'Paladino, Feiticeiro, Guerreiro, Bárbaro'],
    'Gnomo': ['Mente protegida contra magia e talento para ilusão.', 'Pequeno e mais lento; força física não é o forte.', 'Mago, Artífice, Ladino'],
    'Orc': ['Levanta quando cairia e avança para o perigo.', 'Jeito bruto pode assustar gente da cidade.', 'Bárbaro, Guerreiro, Paladino'],
    'Tiefling': ['Resiste a fogo e traz magia sombria de nascença.', 'Aparência infernal gera desconfiança em alguns lugares.', 'Bruxo, Feiticeiro, Bardo'],
    'Aasimar': ['Cura pelas mãos e luz celestial que impõe respeito.', 'Brilho chama atenção quando você quer se esconder.', 'Clérigo, Paladino, Bardo'],
    'Golias': ['Força de gigante e corpo de montanha; anda mais (10,5 m).', 'Grande demais para passar despercebido.', 'Bárbaro, Guerreiro, Monge'],
    'Meio-Elfo': ['Carisma natural e duas perícias extras.', 'Entre dois mundos: nem sempre aceito por inteiro.', 'Bardo, Bruxo, Feiticeiro, Paladino'],
    'Meio-Orc': ['Crítico brutal e recusa cair no primeiro golpe.', 'Preconceito de algumas pessoas na história.', 'Bárbaro, Guerreiro, Paladino'],
    'Genasi': ['Magia e resistência do seu elemento.', 'O elemento define parte do seu estilo.', 'Feiticeiro, Druida, Monge'],
    'Githyanki': ['Mente blindada e saltos mágicos.', 'Cultura astral estranha para o mundo comum.', 'Guerreiro, Mago, Monge'],
    'Goblin': ['Pequeno, rápido e escorregadio para fugir.', 'Muita gente desconfia de goblin à primeira vista.', 'Ladino, Patrulheiro, Bruxo'],
    'Hobgoblin': ['Disciplina marcial e ajuda tática aos aliados.', 'Jeito militar pode soar rígido na conversa.', 'Guerreiro, Mago, Artífice'],
    'Kenku': ['Imita sons e vozes com perfeição.', 'Comunica-se muito por imitação: interprete com carinho.', 'Ladino, Bardo, Patrulheiro'],
    'Kobold': ['Grito que distrai e ajuda o grupo a acertar.', 'Pequeno e frágil no corpo a corpo.', 'Ladino, Feiticeiro, Patrulheiro'],
    'Povo Lagarto': ['Mordida, nado e armas feitas da presa.', 'Costumes de pântano estranham a cidade.', 'Druida, Bárbaro, Patrulheiro'],
    'Tabaxi': ['Garras, escalada e arrancadas de velocidade.', 'Curiosidade felina pode meter você em encrenca.', 'Ladino, Monge, Bardo'],
    'Tortle': ['Casco funciona como armadura natural.', 'Casco pesado atrapalha furtividade e nado rápido.', 'Clérigo, Druida, Monge'],
    'Tritão': ['Respira debaixo d’água e fala com criaturas do mar.', 'Longe do mar, parte do dom perde uso.', 'Paladino, Clérigo, Patrulheiro'],
    'Yuan-ti': ['Resiste a veneno e a magia mental.', 'Sangue de serpente gera medo e desconfiança.', 'Bruxo, Feiticeiro, Ladino'],
    'Firbolg': ['Some da vista e fala com feras e plantas.', 'Grande e gentil: intimidar não combina tanto.', 'Druida, Clérigo, Patrulheiro'],
    'Bugbear': ['Braços longos, furtivo e golpe de surpresa forte.', 'Tamanho e fama assustam moradores.', 'Ladino, Bárbaro, Guerreiro'],
    'Centauro': ['Galopa (12 m), coiceia e carrega aliados.', 'Escada, porta estreita e taverna viram problema.', 'Patrulheiro, Druida, Guerreiro'],
    'Fada': ['Voa e conjura truques feéricos.', 'Pequena e frágil; voar chama atenção de arqueiros.', 'Bardo, Feiticeiro, Druida'],
    'Harengon': ['Salta longe, ouve tudo e reage primeiro.', 'Jeito inquieto pode quebrar furtividade do grupo.', 'Ladino, Monge, Patrulheiro'],
    'Owlin': ['Voa em silêncio e enxerga na noite.', 'Frágil se for pego no chão.', 'Ladino, Mago, Patrulheiro'],
    'Sátiro': ['Pula, dança e resiste a magia; anda mais (10,5 m).', 'Festa e impulsividade podem virar confusão.', 'Bardo, Druida, Bruxo'],
    'Anão das Colinas': ['PV extra e sabedoria antiga.', 'Anda menos (7,5 m).', 'Clérigo, Guerreiro, Druida'],
    'Elfo da Floresta': ['Rápido na mata (10,5 m) e sentidos de caçador.', 'Fora da floresta, parte do dom perde força.', 'Patrulheiro, Druida, Ladino'],
  };
  const BG_GUIDE = {
    'Acólito': ['Você servia num templo e conhece rituais e deuses.', 'Clérigo, Paladino, Monge', 'Na taverna, o sacerdote local te reconhece e confia em você.'],
    'Artesão': ['Você vivia de um ofício: forja, couro, madeira…', 'Artífice, Guerreiro, Ladino', 'Você reconhece trabalho bem feito e conserta equipamento.'],
    'Charlatão': ['Você vivia de golpes, disfarces e conversa fiada.', 'Bardo, Bruxo, Feiticeiro, Ladino', 'Você vende uma “relíquia” falsa — ou percebe o golpe dos outros.'],
    'Criminoso': ['Você andava no submundo: furto, contrabando, becos.', 'Ladino, Bruxo, Patrulheiro', 'Você sabe onde achar um receptador ou uma entrada escondida.'],
    'Artista': ['Você vivia de palco, música e plateia.', 'Bardo, Ladino, Feiticeiro', 'Uma canção na taverna rende cama, comida e fofoca útil.'],
    'Fazendeiro': ['Você trabalhava a terra e cuidava de animais.', 'Druida, Bárbaro, Guerreiro', 'Você acalma o cavalo assustado e sabe se vai chover.'],
    'Guarda': ['Você protegia muralha, caravana ou prisão.', 'Guerreiro, Paladino, Patrulheiro', 'Você lê uma patrulha e sabe como guardas pensam.'],
    'Guia': ['Você guiava viajantes por mata, trilha e rio.', 'Druida, Patrulheiro, Ladino', 'Você acha o caminho e evita a parte perigosa da trilha.'],
    'Eremita': ['Você viveu isolado, meditando ou estudando.', 'Clérigo, Druida, Monge', 'Você conhece uma verdade estranha que ninguém mais sabe.'],
    'Mercador': ['Você comprava, vendia e viajava com mercadoria.', 'Bardo, Ladino, Artífice', 'Você avalia preço justo e negocia desconto para o grupo.'],
    'Nobre': ['Você nasceu em família rica e influente.', 'Paladino, Bardo, Guerreiro', 'Seu sobrenome abre a porta da mansão do prefeito.'],
    'Sábio': ['Você estudava livros, línguas e mistérios.', 'Mago, Artífice, Clérigo', 'Você já leu sobre essa ruína e lembra do símbolo na porta.'],
    'Marinheiro': ['Você vivia no convés, entre corda, vela e tempestade.', 'Bárbaro, Guerreiro, Ladino', 'Você amarra, escala e não enjoa em barco nenhum.'],
    'Escriba': ['Você copiava documentos e guardava registros.', 'Mago, Clérigo, Ladino', 'Você percebe a assinatura falsificada no contrato.'],
    'Soldado': ['Você serviu num exército ou milícia.', 'Guerreiro, Bárbaro, Paladino', 'Você organiza a defesa da vila como quem já fez isso.'],
    'Andarilho': ['Você vagava de cidade em cidade, sem raiz.', 'Monge, Ladino, Bardo, Patrulheiro', 'Você sempre conhece um atalho ou um canto para dormir.'],
  };
  const ALIGNMENT_INFO = {
    'Leal e Bom': 'Segue regras e faz o bem: o herói clássico.', 'Neutro e Bom': 'Faz o bem do seu jeito, sem fanatismo por regras.',
    'Caótico e Bom': 'Coração bom e espírito livre: quebra regra injusta.', 'Leal e Neutro': 'Ordem e dever acima de tudo.',
    'Neutro': 'Equilíbrio e bom senso; evita extremos.', 'Caótico e Neutro': 'Liberdade total: faz o que der na telha.',
    'Leal e Mau': 'Usa regras e hierarquia para dominar.', 'Neutro e Mau': 'Só pensa em si, sem código nenhum.',
    'Caótico e Mau': 'Destruição e crueldade sem freio.',
  };
  // Características físicas: opções sugeridas (datalist) + texto livre.
  const APPEARANCE_OPTIONS = {
    age: ['18 anos', '25 anos', '30 anos', '40 anos', '60 anos', '100 anos', '200 anos'],
    height: ['1,50 m', '1,65 m', '1,75 m', '1,85 m', '1,95 m', '2,10 m'],
    weight: ['55 kg', '70 kg', '80 kg', '95 kg', '110 kg', '140 kg'],
    eyes: ['castanhos', 'pretos', 'verdes', 'azuis', 'cinzentos', 'âmbar', 'vermelhos', 'um de cada cor'],
    hair: ['preto e longo', 'castanho curto', 'loiro ondulado', 'ruivo cacheado', 'grisalho', 'branco', 'raspado', 'careca', 'trançado', 'moicano'],
    skin: ['clara', 'morena', 'negra', 'bronzeada', 'pálida', 'acinzentada', 'esverdeada', 'escamas verdes', 'escamas vermelhas', 'escamas douradas'],
    build: ['esguio', 'magro', 'atlético', 'robusto', 'musculoso', 'corpulento', 'pequeno e ágil', 'alto e imponente'],
    marks: ['cicatriz no rosto', 'cicatriz no braço', 'tatuagem no braço', 'tatuagem nas costas', 'marca de nascença', 'orelha cortada', 'barba longa', 'barba trançada', 'sem marcas'],
  };
  const APPEARANCE_LABELS = { age: 'Idade', height: 'Altura', weight: 'Peso', eyes: 'Cor dos olhos',
    hair: 'Cabelo (cor e estilo)', skin: 'Pele', build: 'Porte / constituição', marks: 'Marcas, cicatrizes e tatuagens' };
  function appearanceFromForm() {
    const out = { ...creator.appearance };
    for (const k of Object.keys(APPEARANCE_LABELS)) {
      const el = document.getElementById('crApp-' + k);
      if (el) out[k] = el.value.trim();
    }
    return out;
  }
  const appearanceLine = (a) => [
    a.age && `idade ${a.age}`, a.height && `altura ${a.height}`, a.weight && `peso ${a.weight}`,
    a.build && `porte ${a.build}`, a.eyes && `olhos ${a.eyes}`, a.hair && `cabelo ${a.hair}`,
    a.skin && `pele ${a.skin}`, a.marks && `marcas: ${a.marks}`].filter(Boolean).join(', ');
  function recommendation() {
    const cls = curClass(), sp = curSpecies(), g = CLASS_GUIDE[cls.name];
    const bg = BACKGROUNDS.find((b) => b.name === g.bg) || BACKGROUNDS[0];
    const attrs = {}; g.order.forEach((k, i) => { attrs[k] = STANDARD_ARRAY[i]; });
    const bonus2 = bg.abilities.includes(cls.primary) ? cls.primary : bg.abilities[0];
    const bonus1 = g.order.find((k) => k !== bonus2 && bg.abilities.includes(k)) || bg.abilities.find((k) => k !== bonus2);
    // Regra da mesa: +1 livre de origem/história. Na recomendação ele só
    // entra quando o antecedente não reforça o atributo principal — ex.:
    // Bardo Criminoso chega a CAR 15 + 1 = 16 sem trocar a história.
    const originBonus = bg.abilities.includes(cls.primary) ? '' : cls.primary;
    let path = g.path;
    if (creator.edition === 'xanathar' && cls.name === 'Bruxo') path = 'A Lâmina Maldita (Hexblade)';
    if (!subclassesFor(cls.name, creator.edition).some((x) => x.name === path)) path = '';
    const sg = SPECIES_GUIDE[sp.name];
    const synergy = sg && sg[2].split(', ').includes(cls.name)
      ? `${sp.name} combina muito bem com ${cls.name}: ${sg[0]}`
      : `${sp.name} com ${cls.name} funciona normalmente — no D&D 2024 quem manda nos atributos é o antecedente, não a espécie.`;
    return { cls, sp, g, bg, attrs, bonus2, bonus1, originBonus, path,
      skills: g.skills.filter((x) => cls.skills.includes(x)).slice(0, cls.skillCount),
      spells: g.spells.filter((x) => cls.spells.includes(x)),
      pack: Math.min(g.pack, cls.packages.length - 1), synergy };
  }
  function applyRecommendation() {
    const r = recommendation();
    creator.background = r.bg.name; creator.attrs = { ...r.attrs };
    creator.bonus2 = r.bonus2; creator.bonus1 = r.bonus1; creator.originBonus = r.originBonus || '';
    creator.skills = [...r.skills]; creator.spells = [...r.spells];
    creator.pack = r.pack; creator.subclass = r.path;
    creator.appliedMsg = `✅ Recomendação aplicada para ${r.sp.name} ${r.cls.name}: antecedente ${r.bg.name}, atributos na ordem certa, perícias, magias e equipamento escolhidos. Você pode mudar qualquer coisa depois — nada aqui é obrigatório.`;
    renderCreator();
  }
  const prosCons = (pros, cons) => `<div class="guide-cols">
      <div class="guide-good"><h5>✅ Vantagens</h5><ul>${pros.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
      <div class="guide-bad"><h5>⚠️ Desvantagens / cuidado</h5><ul>${cons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div></div>`;
  function classPortrait(c, size) {
    const [a, b] = c.colors;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 240">
      <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${b}"/><stop offset="1" stop-color="${a}"/></linearGradient></defs>
      <rect width="200" height="240" fill="url(#g)"/>
      <circle cx="100" cy="86" r="52" fill="#f4e9d2" opacity=".28"/>
      <ellipse cx="100" cy="96" rx="34" ry="40" fill="#e9d9b4"/>
      <path d="M28 240 C36 178 66 150 100 150 C134 150 164 178 172 240 Z" fill="#2a1c10"/>
      <path d="M62 70 Q100 30 138 70 L132 52 Q100 22 68 52 Z" fill="#2a1c10"/>
      <text x="100" y="205" text-anchor="middle" font-size="44">${c.icon}</text>
      <rect x="6" y="6" width="188" height="228" fill="none" stroke="#c9973f" stroke-width="5"/>
      <rect x="14" y="14" width="172" height="212" fill="none" stroke="#f4e9d2" stroke-width="1.6" opacity=".8"/>
    </svg>`;
    return `<img class="class-portrait" width="${size || 120}" alt="Retrato clássico de ${esc(c.name)}" src="data:image/svg+xml;utf8,${encodeURIComponent(svg)}">`;
  }
  const speciesFor = (ed) => SPECIES.filter((s) => s.editions.includes(ed === 'xanathar' ? '2024' : ed));
  const classesFor = (ed) => CLASSES.filter((c) => c.editions.includes(ed === 'xanathar' ? '2024' : ed));
  const curSpecies = () => SPECIES.find((s) => s.name === creator.species) || speciesFor(creator.edition)[0];
  const curClass = () => CLASSES.find((c) => c.name === creator.cls) || classesFor(creator.edition)[0];
  const curBg = () => BACKGROUNDS.find((b) => b.name === creator.background) || BACKGROUNDS[0];
  function finalAttrs() {
    const out = { ...creator.attrs };
    if (creator.bonus2) out[creator.bonus2] = Math.min(20, out[creator.bonus2] + 2);
    if (creator.bonus1 && creator.bonus1 !== creator.bonus2) out[creator.bonus1] = Math.min(20, out[creator.bonus1] + 1);
    // +1 livre de origem/história (regra da mesa, opcional): reproduz a
    // ficha/história quando o antecedente não reforça o atributo principal.
    if (creator.originBonus && ATTRS.includes(creator.originBonus))
      out[creator.originBonus] = Math.min(20, out[creator.originBonus] + 1);
    return out;
  }
  function armorClass(cls, pack, attrs) {
    const dex = mod(attrs.DES), wis = mod(attrs.SAB), con = mod(attrs.CON);
    switch (pack.armor) {
      case 'couro': return 11 + dex;
      case 'cota': return 16;
      case 'cota+escudo': return 18;
      case 'monge': return 10 + dex + wis;
      case 'sem': return cls.name === 'Bárbaro' ? 10 + dex + con : 10 + dex;
      default: return 12;
    }
  }
  const CLASS_PROFICIENCIES = {
    'Bárbaro': { armor: ['Armadura leve', 'Armadura média', 'Escudo'], weapons: ['Armas simples', 'Armas marciais'], tools: [] },
    'Bardo': { armor: ['Armadura leve'], weapons: ['Armas simples'], tools: ['Instrumento musical'] },
    'Bruxo': { armor: ['Armadura leve'], weapons: ['Armas simples'], tools: [] },
    'Clérigo': { armor: ['Armadura leve', 'Armadura média', 'Escudo'], weapons: ['Armas simples'], tools: [] },
    'Druida': { armor: ['Armadura leve', 'Escudo'], weapons: ['Armas simples'], tools: ['Kit de herbalismo'] },
    'Feiticeiro': { armor: [], weapons: ['Armas simples'], tools: [] },
    'Guerreiro': { armor: ['Armadura leve', 'Armadura média', 'Armadura pesada', 'Escudo'], weapons: ['Armas simples', 'Armas marciais'], tools: [] },
    'Ladino': { armor: ['Armadura leve'], weapons: ['Armas simples', 'Armas marciais de acuidade ou leves'], tools: ['Ferramentas de ladrão'] },
    'Mago': { armor: [], weapons: ['Armas simples'], tools: [] },
    'Monge': { armor: [], weapons: ['Armas simples', 'Armas marciais leves'], tools: ['Ferramenta de artesão ou instrumento musical'] },
    'Paladino': { armor: ['Armadura leve', 'Armadura média', 'Armadura pesada', 'Escudo'], weapons: ['Armas simples', 'Armas marciais'], tools: [] },
    'Patrulheiro': { armor: ['Armadura leve', 'Armadura média', 'Escudo'], weapons: ['Armas simples', 'Armas marciais'], tools: [] },
    'Artífice': { armor: ['Armadura leve', 'Armadura média', 'Escudo'], weapons: ['Armas simples'], tools: ['Ferramentas de ladrão', 'Ferramentas de artesão'] },
    'Cavaleiro': { armor: ['Armadura leve', 'Armadura média', 'Armadura pesada', 'Escudo'], weapons: ['Armas simples', 'Armas marciais'], tools: [] },
    'Psiônico': { armor: ['Armadura leve'], weapons: ['Armas simples'], tools: [] },
  };
  const SPECIES_DETAILS = {
    'Humano': { size: 'Médio ou Pequeno', languages: ['Comum'], senses: [], defenses: [] },
    'Elfo': { size: 'Médio', languages: ['Comum', 'Élfico'], senses: ['Visão no escuro 18 m'], defenses: ['Vantagem contra Enfeitiçado', 'Imune a sono mágico'] },
    'Anão': { size: 'Médio', languages: ['Comum', 'Anão'], senses: ['Visão no escuro 36 m'], defenses: ['Resistência a veneno'] },
    'Halfling': { size: 'Pequeno', languages: ['Comum', 'Halfling'], senses: [], defenses: ['Vantagem contra Amedrontado'] },
    'Dragonborn': { size: 'Médio', languages: ['Comum', 'Dracônico'], senses: ['Visão no escuro 18 m'], defenses: ['Resistência ao elemento dracônico'] },
    'Gnomo': { size: 'Pequeno', languages: ['Comum', 'Gnômico'], senses: ['Visão no escuro 18 m'], defenses: ['Vantagem em testes mentais contra magia'] },
    'Orc': { size: 'Médio', languages: ['Comum', 'Órquico'], senses: ['Visão no escuro 36 m'], defenses: [] },
    'Tiefling': { size: 'Médio', languages: ['Comum', 'Infernal'], senses: ['Visão no escuro 18 m'], defenses: ['Resistência a fogo'] },
    'Aasimar': { size: 'Médio ou Pequeno', languages: ['Comum', 'Celestial'], senses: ['Visão no escuro 18 m'], defenses: ['Resistência a necrótico e radiante'] },
    'Golias': { size: 'Médio', languages: ['Comum', 'Gigante'], senses: [], defenses: [] },
  };
  const parseCreatorItem = (raw) => {
    let text = String(raw || '').trim();
    if (!text) return null;
    let qty = 1, weight = 0, notes = '', attuned = false, magic = false;
    const parts = text.split(/\s*[|—–]\s*/).map((x) => x.trim()).filter(Boolean);
    if (parts.length > 1) {
      text = parts[0];
      for (const part of parts.slice(1)) {
        const q = part.match(/^(?:qtd\.?|qty|quantidade)\s*(\d+)$/i);
        const w = part.match(/^(\d+(?:[.,]\d+)?)\s*(lb|kg)$/i);
        if (/sintoniz|attuned/i.test(part)) { attuned = true; magic = true; }
        else if (/mágic|magic/i.test(part)) magic = true;
        else if (q) qty = +q[1];
        else if (w) weight = Number(w[1].replace(',', '.')) * (/kg/i.test(w[2]) ? 2.20462 : 1);
        else notes = notes ? `${notes}; ${part}` : part;
      }
    }
    const m = text.match(/^(.+?)\s*\((\d+)\)$/) || text.match(/^(\d+)\s*x\s+(.+)$/i);
    if (m) { qty = +(m[1].match(/^\d+$/) ? m[1] : m[2]); text = (m[1].match(/^\d+$/) ? m[2] : m[1]).trim(); }
    return { name: text, qty, weight: Math.round(weight * 100) / 100, notes, attuned, magic };
  };
  function detailsFromForm() {
    const out = { ...creator.details };
    for (const k of Object.keys(out)) {
      const el = document.getElementById('crDetail-' + k);
      if (!el) continue;
      out[k] = el.type === 'checkbox' ? el.checked : el.value.trim();
    }
    return out;
  }
  function creatorBuild() {
    const cls = curClass(), sp = curSpecies(), bg = curBg();
    const pack = cls.packages[Math.min(creator.pack, cls.packages.length - 1)];
    const attrs = finalAttrs();
    const hp = Math.max(1, cls.hitDie + mod(attrs.CON));
    const atkAbility = pack.attack.ability;
    const skills = [...new Set([...creator.skills, ...bg.skills])];
    const name = ($('#crName')?.value || '').trim();
    const story = ($('#crStory')?.value || '').trim();
    const objective = ($('#crObjective')?.value || '').trim();
    const editionName = EDITIONS.find((e) => e.id === creator.edition)?.name || creator.edition;
    const details = detailsFromForm();
    const classProf = CLASS_PROFICIENCIES[cls.name] || { armor: [], weapons: [], tools: [] };
    const speciesDetails = SPECIES_DETAILS[sp.name] || { size: 'Médio', languages: ['Comum'], senses: [], defenses: [] };
    return {
      name, species: sp.name, cls: cls.name, subclass: creator.subclass || '', level: 1,
      hp, maxHp: hp, ac: armorClass(cls, pack, attrs), init: mod(attrs.DES), speed: sp.speed,
      attack: { name: pack.attack.name, bonus: 2 + mod(attrs[atkAbility]), dice: pack.attack.dice, dmgBonus: mod(attrs[atkAbility]) },
      attrs, skillsProficient: skills,
      extraFeatures: [
        { level: 1, name: `Espécie: ${sp.name}`, desc: sp.trait },
        ...cls.features.map(([n, d]) => ({ level: 1, name: n, desc: d })),
        { level: 1, name: `Antecedente: ${bg.name} — ${bg.featName}`, desc: bg.featDesc },
        ...(creator.originBonus ? [{ level: 1, name: `Origem/história: +1 em ${creator.originBonus}`,
          desc: 'Regra da mesa: +1 livre de origem/história, para a ficha combinar com a história mesmo quando o antecedente não reforça o atributo principal.' }] : []),
        { level: 1, name: 'Versão/livro', desc: editionName },
        ...(creator.subclass ? [{ level: 1, name: `Caminho escolhido: ${creator.subclass}`,
          desc: (SUBCLASSES[cls.name] || []).find((x) => x.name === creator.subclass)?.desc
            + ' (poderes entram nos níveis de subclasse da classe, adaptado ao D&D 2024)' }] : []),
        { level: 1, name: 'Testes de resistência', desc: cls.saves.join(' e ') },
      ],
      spells: [...creator.spells],
      spellDetails: creator.spells.map((name) => ({ name, source: cls.name, prepared: true,
        saveAtk: '', time: '', range: '', components: '', duration: '', page: '', notes: '' })),
      spellcasting: cls.spells.length ? { class: cls.name, ability: cls.primary,
        saveDc: 8 + 2 + mod(attrs[cls.primary]), attackBonus: 2 + mod(attrs[cls.primary]) } : { class: '', ability: '', saveDc: null, attackBonus: null },
      equipment: [...new Set([...pack.items, ...bg.items, bg.tool])],
      inventory: [...pack.items, ...bg.items, bg.tool,
        ...String(details.extraInventory || '').split('\n').map((x) => x.trim()).filter(Boolean)]
        .map(parseCreatorItem).filter(Boolean),
      coins: { cp: 0, sp: 0, ep: 0, gp: pack.gold + bg.gold, pp: 0 },
      gold: pack.gold + bg.gold,
      backgroundName: bg.name, alignment: creator.alignment, faith: details.faith,
      gender: details.gender, size: speciesDetails.size || 'Médio',
      tempHp: 0, heroicInspiration: !!details.heroicInspiration,
      savingThrowsProficient: [...cls.saves],
      defenses: [...(speciesDetails.defenses || [])],
      senses: [...(speciesDetails.senses || [])],
      proficiencies: {
        armor: [...(classProf.armor || [])], weapons: [...(classProf.weapons || [])],
        tools: [...new Set([...(classProf.tools || []), bg.tool])],
        languages: [...new Set([...(speciesDetails.languages || ['Comum']),
          ...String(details.languages || '').split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean)])],
      },
      attacks: [{ name: pack.attack.name, hit: signed(2 + mod(attrs[atkAbility])),
        damage: `1d${pack.attack.dice}${signed(mod(attrs[atkAbility]))}`, notes: 'Ataque principal' }],
      personality: { traits: details.traits, ideals: details.ideals,
        bonds: details.bonds, flaws: details.flaws },
      allies: details.allies, notes: details.notes,
      background: story || `Antecedente: ${bg.name}.`,
      objective, appearance: appearanceFromForm(),
      pet: creator.pet.speciesId ? {
        speciesId: creator.pet.speciesId,
        name: (($('#crPetName')?.value || creator.pet.name || '').trim()
          || petCatalog.find((x) => x.id === creator.pet.speciesId)?.name || 'Companheiro'),
        photo: creator.pet.photo || '', photoFocus: creator.pet.photoFocus || { x: 50, y: 35 },
      } : null,
    };
  }
  function creatorValidate() {
    const name = ($('#crName')?.value || '').trim();
    if (!name) return 'Dê um nome ao personagem criado.';
    const values = ATTRS.map((k) => creator.attrs[k]).sort((a, b) => b - a);
    if (JSON.stringify(values) !== JSON.stringify(STANDARD_ARRAY))
      return 'Distribua os valores 15, 14, 13, 12, 10 e 8, um em cada atributo, sem repetir.';
    if (creator.bonus2 === creator.bonus1) return 'O bônus +2 e o +1 do antecedente vão em atributos diferentes.';
    if (creator.originBonus && !ATTRS.includes(creator.originBonus))
      return 'Escolha o +1 livre de origem/história num atributo válido, ou deixe sem bônus.';
    const cls = curClass();
    if (creator.skills.length > cls.skillCount)
      return `${cls.name} escolhe ${cls.skillCount} perícias da classe (o antecedente já dá as dele).`;
    return '';
  }
  function renderCreator() {
    const root = $('#creatorApp');
    if (!root) return;
    const keepScrollY = window.scrollY || 0; // Beta 1.0.17: clicar numa escolha não joga a página para o topo
    const cls = curClass(), sp = curSpecies(), bg = curBg(), attrs = finalAttrs();
    const built = creatorBuild();
    const rec = recommendation(), cg = CLASS_GUIDE[cls.name], sg = SPECIES_GUIDE[sp.name], bgg = BG_GUIDE[bg.name];
    const explain = creator.explain;
    creator.appearance = appearanceFromForm();
    creator.details = detailsFromForm();
    const keepName = $('#crName')?.value || '', keepStory = $('#crStory')?.value || '',
      keepObjective = $('#crObjective')?.value || '', keepPw = $('#crPassword')?.value || '', keepPw2 = $('#crPassword2')?.value || '';
    if ($('#crPetName')) creator.pet.name = $('#crPetName').value;
    const spellLimit = cls.spells.length ? (cls.name === 'Mago' ? 9 : 6) : 0;
    root.innerHTML = `
    <div class="creator-beginner">
      <h4>🌱 Primeira vez jogando RPG? Sem problema.</h4>
      <p>Você só precisa escolher <strong>quem seu personagem é</strong>: o povo dele (espécie), o que ele sabe fazer (classe) e como ele vivia antes (antecedente). Não existe escolha errada — e no passo da classe tem um botão <strong>“Aplicar recomendação”</strong> que preenche tudo do jeito mais seguro para a combinação que você escolheu.</p>
      <label class="check explain-toggle"><input type="checkbox" id="crExplain" ${explain ? 'checked' : ''}> 📖 Explicar tudo para iniciantes (vantagens, desvantagens e o que cada escolha faz)</label>
    </div>
    <fieldset class="creator-step"><legend>1 · Versão / livro</legend>
      ${explain ? '<p class="step-help">É só o conjunto de regras/opções disponíveis. Se não sabe o que escolher, fique no <strong>D&D 2024</strong>, que é o padrão da mesa.</p>' : ''}
      <div class="creator-grid">${EDITIONS.map((e) => `
        <button type="button" class="creator-card ${creator.edition === e.id ? 'selected' : ''}" data-cr-edition="${e.id}">
          <strong>${esc(e.name)}</strong><span>${esc(e.desc)}</span></button>`).join('')}</div>
    </fieldset>
    <fieldset class="creator-step"><legend>2 · Espécie (o povo do personagem)</legend>
      ${explain ? '<p class="step-help">É o povo onde ele nasceu: humano, elfo, anão… Dá um dom especial e o jeito de andar pelo mundo. Não prende você a nenhuma classe.</p>' : ''}
      <div class="creator-grid">${speciesFor(creator.edition).map((s) => `
        <button type="button" class="creator-card ${creator.species === s.name ? 'selected' : ''}" data-cr-species="${esc(s.name)}">
          <strong>${esc(s.name)}</strong><span>${esc(s.trait)}</span><em>Anda ${s.speed} m por turno</em></button>`).join('')}</div>
      ${explain && sg ? `<div class="creator-detail"><h4>${esc(sp.name)} em linguagem simples</h4>${prosCons([sg[0], sp.trait], [sg[1]])}<p><strong>Combina especialmente com:</strong> ${esc(sg[2])}. Outras classes também funcionam.</p></div>` : ''}
    </fieldset>
    <fieldset class="creator-step"><legend>3 · Classe (o que ele sabe fazer)</legend>
      ${explain ? '<p class="step-help">É a “profissão” de aventura: quem bate, quem cura, quem conjura, quem conversa. Pense no que você quer fazer na maioria dos turnos.</p>' : ''}
      <div class="creator-grid classes">${classesFor(creator.edition).map((c) => `
        <button type="button" class="creator-card class-card ${creator.cls === c.name ? 'selected' : ''}" data-cr-class="${esc(c.name)}">
          ${classPortrait(c, 104)}<strong>${esc(c.name)}</strong><span>${esc(c.desc)}</span>
          <em>Dado de vida d${c.hitDie} · atributo-chave ${c.primary} · resistências ${c.saves.join('/')}</em></button>`).join('')}</div>
      <div class="creator-recommend">
        <h4>⭐ Recomendação para ${esc(sp.name)} ${esc(cls.name)}</h4>
        <p>${esc(rec.synergy)}</p>
        <p><strong>Configuração sugerida:</strong> antecedente <strong>${esc(rec.bg.name)}</strong> · atributos ${rec.g.order.map((k) => `${k} ${rec.attrs[k]}`).join(', ')} (bônus +2 em ${rec.bonus2}, +1 em ${rec.bonus1}${rec.originBonus ? `, +1 livre de origem em ${rec.originBonus}` : ''}) · perícias ${esc(rec.skills.join(', ') || '—')}${rec.spells.length ? ` · magias ${esc(rec.spells.join(', '))}` : ''} · equipamento “${esc(cls.packages[rec.pack].name)}”${rec.path ? ` · caminho ${esc(rec.path)}` : ''}.</p>
        <p class="muted small">Por quê: ${esc(cls.primary)} é o atributo que faz o ${esc(cls.name)} acertar e funcionar; CON alta mantém você de pé. O antecedente ${esc(rec.bg.name)} reforça justamente esses atributos.</p>
        <button type="button" class="primary" id="crApplyRec">✨ Aplicar recomendação</button>
        ${creator.appliedMsg ? `<p class="applied-msg">${esc(creator.appliedMsg)}</p>` : ''}
      </div>
      <div class="creator-detail">
        <h4>${esc(cls.icon)} ${esc(cls.name)} — ${explain ? `papel no grupo e habilidades` : 'habilidades do nível 1'}</h4>
        ${explain ? `<p><strong>Papel no grupo:</strong> ${esc(cg.role)}</p><p><strong>Dificuldade para iniciante:</strong> ${esc(cg.diff)} · <strong>Atributo principal:</strong> ${esc(cls.primary)} (${esc(ATTR_INFO[cls.primary][0])}) · <strong>Vida:</strong> dado d${cls.hitDie} (quanto maior, mais PV)</p>${prosCons(cg.pros, cg.cons)}<p>💡 <strong>Dica de iniciante:</strong> ${esc(cg.tip)}</p>` : ''}
        ${cls.features.map(([n, d]) => `<p><strong>${esc(n)}.</strong> ${esc(d)}</p>`).join('')}
        <label>Equipamento inicial
          <select id="crPack">${cls.packages.map((p, i) => `<option value="${i}" ${creator.pack === i ? 'selected' : ''}>${esc(p.name)} — ${esc(p.items.join(', '))} (${p.gold} po)</option>`).join('')}</select></label>
        <h4>🌿 Caminho / subclasse ${creator.edition === 'xanathar' ? '(inclui Xanathar adaptado ao 2024)' : ''}</h4>
        <p class="muted small">Escolha agora o caminho que você quer seguir (os poderes entram nos níveis de subclasse) ou deixe para decidir jogando.${explain ? ' <strong>Vantagem</strong> de escolher já: você sabe para onde o personagem cresce. <strong>Desvantagem:</strong> escolher um caminho fecha os outros da classe — se está em dúvida, “Decidir jogando” é a opção segura.' : ''}</p>
        ${creator.subclass && explain ? `<p class="path-note">Caminho escolhido: <strong>${esc(creator.subclass)}</strong> — ${esc((SUBCLASSES[cls.name] || []).find((x) => x.name === creator.subclass)?.desc || '')} Os poderes dele entram nos níveis de subclasse; no nível 1 você joga com as habilidades da classe acima.</p>` : ''}
        <div class="creator-grid">
          <button type="button" class="creator-card ${!creator.subclass ? 'selected' : ''}" data-cr-subclass="">
            <strong>Decidir jogando</strong><span>O Mestre apresenta os caminhos quando chegar a hora.</span></button>
          ${subclassesFor(cls.name, creator.edition).map((s) => `
          <button type="button" class="creator-card ${creator.subclass === s.name ? 'selected' : ''}" data-cr-subclass="${esc(s.name)}">
            <strong>${esc(s.name)}</strong><span>${esc(s.desc)}</span><em>${s.book === 'Xanathar' ? 'Livro de Xanathar · adaptado ao 2024' : esc(s.book)}</em></button>`).join('')}
        </div>
      </div>
    </fieldset>
    <fieldset class="creator-step"><legend>4 · Antecedente (como ele vivia antes)</legend>
      ${explain ? '<p class="step-help">É a vida do personagem antes da aventura. Ele dá <strong>2 perícias</strong> (coisas que você faz bem), um <strong>talento</strong> (um dom especial), uma ferramenta, itens, ouro e o <strong>bônus de atributos</strong>: +2 num atributo e +1 em outro, entre os três do antecedente. Para iniciante, o melhor antecedente é o que reforça o atributo principal da sua classe (${esc(cls.primary)}).</p>' : ''}
      <div class="creator-grid">${BACKGROUNDS.map((b) => `
        <button type="button" class="creator-card ${creator.background === b.name ? 'selected' : ''}" data-cr-bg="${esc(b.name)}">
          <strong>${esc(b.name)}</strong><span>${explain && BG_GUIDE[b.name] ? esc(BG_GUIDE[b.name][0]) + ' ' : ''}Talento: ${esc(b.featName)} · Perícias: ${esc(b.skills.join(', '))}</span>
          <em>Reforça: ${b.abilities.join(', ')}${b.abilities.includes(cls.primary) ? ' · ⭐ reforça seu atributo principal' : ''}</em></button>`).join('')}</div>
      ${explain && bgg ? `<div class="creator-detail"><h4>${esc(bg.name)} em detalhes</h4>
        <p>${esc(bgg[0])} <strong>Combina com:</strong> ${esc(bgg[1])}.</p>
        <p><strong>Talento ${esc(bg.featName)}:</strong> ${esc(bg.featDesc)}</p>
        <p><strong>Perícias que você já ganha:</strong> ${bg.skills.map((x) => `${esc(x)} (${esc(SKILL_INFO[x] || '')})`).join(' · ')}</p>
        <p><strong>Na prática:</strong> ${esc(bgg[2])}</p>
        ${bg.abilities.includes(cls.primary) ? `<p>✅ Este antecedente reforça ${esc(cls.primary)}, o atributo principal do ${esc(cls.name)} — ótima escolha.</p>` : `<p>⚠️ Este antecedente <strong>não</strong> reforça ${esc(cls.primary)} (principal do ${esc(cls.name)}). Pode ser ótimo pela história: use o <strong>+1 livre de origem/história</strong> abaixo em ${esc(cls.primary)} para não ficar travado — ex.: Humano Bardo Criminoso com CAR 15 + 1 = <strong>16</strong>.</p>`}
      </div>` : ''}
      <div class="grid2">
        <label>Bônus +2 do antecedente${explain ? ' (coloque no atributo principal da classe)' : ''} <select id="crBonus2">${bg.abilities.map((a) => `<option ${creator.bonus2 === a ? 'selected' : ''}>${a}</option>`).join('')}</select></label>
        <label>Bônus +1 do antecedente${explain ? ' (coloque no segundo mais importante, geralmente CON)' : ''} <select id="crBonus1">${bg.abilities.map((a) => `<option ${creator.bonus1 === a ? 'selected' : ''}>${a}</option>`).join('')}</select></label>
        <label>+1 livre de origem/história <span class="muted small">(regra da mesa, opcional)</span>
          <select id="crOriginBonus">
            <option value="" ${!creator.originBonus ? 'selected' : ''}>Sem bônus livre</option>
            ${ATTRS.map((a) => `<option value="${a}" ${creator.originBonus === a ? 'selected' : ''}>+1 em ${a}${a === cls.primary ? ' ★ principal' : ''}</option>`).join('')}
          </select></label>
      </div>
      <p class="muted small">O +1 livre de origem/história é uma regra da mesa para reproduzir sua ficha/história: se o antecedente não reforça o atributo principal, coloque aqui. Ex.: Bardo Criminoso, CAR 15 + 1 = 16. Sem bônus livre também pode.</p>
      <p class="muted small">Ferramenta: ${esc(bg.tool)} · itens: ${esc(bg.items.join(', '))} · ${bg.gold} peças de ouro.</p>
    </fieldset>
    <fieldset class="creator-step"><legend>5 · Atributos (os 6 números do personagem)</legend>
      ${explain ? `<p class="step-help">Atributo é o quanto ele é bom em cada coisa. Você distribui os valores <strong>15, 14, 13, 12, 10 e 8</strong>, um em cada atributo, sem repetir: 15 é “muito bom”, 10 é “normal”, 8 é “fraco nisso”. O número entre parênteses é o <strong>modificador</strong> — é ele que soma no dado. Ex.: 15 (+2) soma +2; 8 (−1) tira 1. Regra de ouro: maior valor no atributo principal da classe (${esc(cls.primary)}), segundo maior em CON para não cair rápido.</p>` : ''}
      <div class="attr-grid">${ATTRS.map((k) => { const info = ATTR_INFO[k]; const rank = rec.g.order.indexOf(k); return `
        <div class="attr-card ${k === cls.primary ? 'primary' : ''}">
          <label><strong>${k} · ${esc(info[0])}</strong>${k === cls.primary ? ' ★ principal' : ''}${explain && rank < 3 ? ` <span class="rec-badge">recomendado nº ${rank + 1} (${rec.attrs[k]})</span>` : ''}
            <select data-cr-attr="${k}">${STANDARD_ARRAY.map((v) => `<option value="${v}" ${creator.attrs[k] === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
          <p class="attr-final">Final com antecedente + origem: <strong>${attrs[k]} (${signed(mod(attrs[k]))} no dado)</strong></p>
          ${explain ? `<p>${esc(info[1])} <strong>Serve para:</strong> ${esc(info[2])}</p><p class="muted small">Se ficar baixo: ${esc(info[3])}</p>` : ''}
        </div>`; }).join('')}</div>
      <p class="muted small">★ atributo principal da classe. O bônus do antecedente já está somado no valor final. <button type="button" id="crApplyRec2">✨ Aplicar recomendação completa</button></p>
    </fieldset>
    <fieldset class="creator-step"><legend>6 · Perícias da classe (escolha ${cls.skillCount})</legend>
      ${explain ? '<p class="step-help">Perícia é uma coisa específica que você faz bem: quando o Mestre pedir um teste dela, você soma um bônus extra (+2 no nível 1). Escolha as que combinam com o que você imagina fazendo na aventura. ⭐ = recomendada para sua combinação.</p>' : ''}
      <div class="skill-checks">${cls.skills.map((s) => `
        <label class="check skill-check"><input type="checkbox" data-cr-skill="${esc(s)}" ${creator.skills.includes(s) ? 'checked' : ''}> <span><strong>${esc(s)}</strong>${rec.skills.includes(s) ? ' ⭐' : ''}${bg.skills.includes(s) ? ' <span class="muted small">(já vem do antecedente)</span>' : ''}${explain && SKILL_INFO[s] ? `<small>${esc(SKILL_INFO[s])}</small>` : ''}</span></label>`).join('')}</div>
      <p class="muted small">O antecedente ${esc(bg.name)} já concede: ${esc(bg.skills.join(', '))}.</p>
    </fieldset>
    ${cls.spells.length ? `<fieldset class="creator-step"><legend>7 · Magias iniciais (escolha até ${spellLimit})</legend>
      ${explain ? '<p class="step-help">Magia com <strong>(truque)</strong> pode usar toda hora, sem gastar nada. As outras gastam <strong>espaços de magia</strong>, que voltam ao descansar — guarde para o momento que importa. ⭐ = recomendada. Para iniciante: pegue 1 magia de dano, 1 de cura ou proteção e 1 utilidade.</p>' : ''}
      <div class="skill-checks">${cls.spells.map((s) => `
        <label class="check skill-check"><input type="checkbox" data-cr-spell="${esc(s)}" ${creator.spells.includes(s) ? 'checked' : ''}> <span><strong>${esc(s)}</strong>${rec.spells.includes(s) ? ' ⭐' : ''}${explain && SPELL_INFO[s] ? `<small>${esc(SPELL_INFO[s])}</small>` : ''}</span></label>`).join('')}</div>
    </fieldset>` : ''}
    <fieldset class="creator-step"><legend>${cls.spells.length ? '8' : '7'} · Quem é você?</legend>
      <div class="grid2">
        <label>Nome do personagem <input id="crName" value="${esc(keepName)}" placeholder="Ex.: Lyra, a Andarilha"></label>
        <label>Alinhamento <select id="crAlignment">${['Leal e Bom', 'Neutro e Bom', 'Caótico e Bom', 'Leal e Neutro', 'Neutro', 'Caótico e Neutro', 'Leal e Mau', 'Neutro e Mau', 'Caótico e Mau']
          .map((a) => `<option ${creator.alignment === a ? 'selected' : ''}>${a}</option>`).join('')}</select></label>
      </div>
      ${explain ? `<p class="step-help">Alinhamento é só o jeito moral do personagem: <strong>${esc(creator.alignment)}</strong> — ${esc(ALIGNMENT_INFO[creator.alignment] || '')} História e objetivo ajudam o Mestre IA a colocar seu personagem dentro da campanha; duas ou três frases bastam.</p>` : ''}
      <h4>🧍 Características físicas <span class="muted small">(opcional — o Mestre usa para narrar sua aparência; escolha uma opção ou escreva a sua)</span></h4>
      <div class="grid2">${Object.entries(APPEARANCE_LABELS).map(([k, label]) => `
        <label>${label} <input id="crApp-${k}" list="crAppList-${k}" value="${esc(creator.appearance[k] || '')}" placeholder="Escolha ou escreva...">
          <datalist id="crAppList-${k}">${APPEARANCE_OPTIONS[k].map((o) => `<option value="${esc(o)}">`).join('')}</datalist></label>`).join('')}
      </div>
      <div class="grid2">
        <label>Fé / divindade <input id="crDetail-faith" value="${esc(creator.details.faith)}" placeholder="Helm, Myrkul, nenhuma..."></label>
        <label>Gênero <input id="crDetail-gender" value="${esc(creator.details.gender)}" placeholder="Masculino, feminino..."></label>
        <label>Idiomas extras <input id="crDetail-languages" value="${esc(creator.details.languages)}" placeholder="Élfico, Anão... (separados por vírgula)"></label>
        <label class="check"><input id="crDetail-heroicInspiration" type="checkbox" ${creator.details.heroicInspiration ? 'checked' : ''}> Começar com Inspiração Heroica</label>
      </div>
      <label>História <textarea id="crStory" rows="3" placeholder="De onde veio, o que teme, como fala...">${esc(keepStory)}</textarea></label>
      <div class="grid2">
        <label>Traços de personalidade <textarea id="crDetail-traits" rows="2" placeholder="Calmo, teimoso, fala filosófico...">${esc(creator.details.traits)}</textarea></label>
        <label>Ideais <textarea id="crDetail-ideals" rows="2" placeholder="Equilíbrio, liberdade, justiça...">${esc(creator.details.ideals)}</textarea></label>
        <label>Vínculos <textarea id="crDetail-bonds" rows="2" placeholder="Templo, família, mentor, cidade...">${esc(creator.details.bonds)}</textarea></label>
        <label>Fraquezas <textarea id="crDetail-flaws" rows="2" placeholder="Apressado, orgulhoso, medo de...">${esc(creator.details.flaws)}</textarea></label>
        <label>Aliados e organizações <textarea id="crDetail-allies" rows="2" placeholder="Templo, guilda, família...">${esc(creator.details.allies)}</textarea></label>
        <label>Notas adicionais <textarea id="crDetail-notes" rows="2" placeholder="Qualquer detalhe da ficha...">${esc(creator.details.notes)}</textarea></label>
      </div>
      <label>🎒 Itens extras do inventário <span class="muted small">(um por linha: Nome | qtd 2 | 5 lb | notas | sintonizado)</span>
        <textarea id="crDetail-extraInventory" rows="3" placeholder="Poção de cura | qtd 2 | 0,5 lb&#10;Corda | qtd 1 | 10 lb">${esc(creator.details.extraInventory)}</textarea></label>
      <label>Objetivo até o nível 10 <input id="crObjective" value="${esc(keepObjective)}" placeholder="O que ele quer alcançar?"></label>
    </fieldset>
    ${petStepHtml(cls, cls.spells.length ? 9 : 8)}
    <div class="creator-preview">
      <h4>📜 Prévia da ficha</h4>
      <p><strong>${esc(built.name || 'Sem nome ainda')}</strong> · ${esc(sp.name)} · ${esc(cls.name)} nível 1 · ${esc(bg.name)}</p>
      <p>PV <strong>${built.maxHp}</strong> · CA <strong>${built.ac}</strong> · Iniciativa <strong>${signed(built.init)}</strong> · Deslocamento <strong>${built.speed} m</strong> · Ouro <strong>${built.gold} po</strong></p>
      <p>Ataque: <strong>${esc(built.attack.name)} ${signed(built.attack.bonus)}</strong>, dano 1d${built.attack.dice}${signed(built.attack.dmgBonus)}</p>
      <p>Atributos: ${ATTRS.map((k) => `${k} ${attrs[k]} (${signed(mod(attrs[k]))})`).join(' · ')}</p>
      <p>Perícias: ${esc(built.skillsProficient.join(', ') || '—')}</p>
      ${appearanceLine(built.appearance) ? `<p>🧍 Características físicas: ${esc(appearanceLine(built.appearance))}</p>` : ''}
      ${built.spells.length ? `<p>Magias: ${esc(built.spells.join(', '))}</p>` : ''}
      ${built.pet ? `<p id="crPetPreviewLine">🐾 Pet: <strong>${esc(petCatalog.find((x) => x.id === built.pet.speciesId)?.icon || '🐾')} <span id="crPetPreviewName">${esc(built.pet.name)}</span></strong> (${esc(petCatalog.find((x) => x.id === built.pet.speciesId)?.name || built.pet.speciesId)}) — sobe de nível junto com você, com habilidades nível a nível.</p>` : '<p>🐾 Sem pet por agora (dá para adotar depois na ficha).</p>'}
      <p>Equipamento: ${esc(built.equipment.join(', '))}</p>
      <p>🎒 Inventário: ${esc(built.inventory.map((x) => `${x.name} ×${x.qty}${x.weight ? ` (${x.weight} lb)` : ''}${x.attuned ? ' ✨ sintonizado' : ''}`).join(' · '))}</p>
      <p>🪙 Moedas: CP ${built.coins.cp} · SP ${built.coins.sp} · EP ${built.coins.ep} · GP ${built.coins.gp} · PP ${built.coins.pp}</p>
      <p>🛡️ Resistências proficientes: ${esc(built.savingThrowsProficient.join(', '))}${built.senses.length ? ` · Sentidos: ${esc(built.senses.join(', '))}` : ''}${built.defenses.length ? ` · Defesas: ${esc(built.defenses.join(', '))}` : ''}</p>
      <p>🎓 Proficiências: armaduras ${esc(built.proficiencies.armor.join(', ') || 'nenhuma')} · armas ${esc(built.proficiencies.weapons.join(', ') || 'nenhuma')} · ferramentas ${esc(built.proficiencies.tools.join(', ') || 'nenhuma')} · idiomas ${esc(built.proficiencies.languages.join(', '))}</p>
      ${explain ? `<div class="preview-guide"><p><strong>Seu papel no grupo:</strong> ${esc(cg.role)}</p><p><strong>Ponto forte:</strong> ${esc(cg.pros[0])}. <strong>Fique de olho:</strong> ${esc(cg.cons[0])}.</p><p>💡 ${esc(cg.tip)}</p></div>` : ''}
      <p class="muted small">Foto: use “Colocar minha foto” abaixo ou fique com o retrato padrão. Depois crie a senha e entre na mesa — a ficha fica salva com seu login.</p>
      <div class="grid2">
        <label>Crie sua senha (letras, números e símbolos) <input id="crPassword" value="${esc(keepPw)}" type="password" autocomplete="new-password" maxlength="64" placeholder="Ex.: Açúcar#2026!"></label>
        <label>Repita a senha <input id="crPassword2" value="${esc(keepPw2)}" type="password" autocomplete="new-password" maxlength="64" placeholder="Ex.: Açúcar#2026!"></label>
      </div>
    </div>`;
    const exToggle = $('#crExplain', root);
    if (exToggle) exToggle.onchange = () => { creator.explain = exToggle.checked; renderCreator(); };
    ['crApplyRec', 'crApplyRec2'].forEach((id) => { const b = document.getElementById(id); if (b) b.onclick = applyRecommendation; });
    root.querySelectorAll('[data-cr-edition]').forEach((b) => b.onclick = () => {
      creator.edition = b.dataset.crEdition;
      if (!speciesFor(creator.edition).some((s) => s.name === creator.species)) creator.species = speciesFor(creator.edition)[0].name;
      if (!classesFor(creator.edition).some((c) => c.name === creator.cls)) { creator.cls = classesFor(creator.edition)[0].name; creator.skills = []; creator.spells = []; creator.pack = 0; creator.subclass = ''; }
      renderCreator();
    });
    root.querySelectorAll('[data-cr-species]').forEach((b) => b.onclick = () => { creator.species = b.dataset.crSpecies; creator.appliedMsg = ''; renderCreator(); });
    root.querySelectorAll('[data-cr-class]').forEach((b) => b.onclick = () => {
      creator.cls = b.dataset.crClass; creator.appliedMsg = ''; creator.skills = []; creator.spells = []; creator.pack = 0; creator.subclass = '';
      // Sugestão inicial: maior valor no atributo-chave da classe.
      const c = curClass();
      const order = [c.primary, 'CON', ...ATTRS.filter((k) => k !== c.primary && k !== 'CON')];
      order.forEach((k, i) => { creator.attrs[k] = STANDARD_ARRAY[i]; });
      renderCreator();
    });
    root.querySelectorAll('[data-cr-subclass]').forEach((b) => b.onclick = () => { creator.subclass = b.dataset.crSubclass; renderCreator(); });
    root.querySelectorAll('[data-cr-bg]').forEach((b) => b.onclick = () => {
      creator.background = b.dataset.crBg;
      const nb = curBg(); creator.bonus2 = nb.abilities[0]; creator.bonus1 = nb.abilities[1] || nb.abilities[0];
      renderCreator();
    });
    const packSel = $('#crPack', root); if (packSel) packSel.onchange = () => { creator.pack = +packSel.value; renderCreator(); };
    const b2 = $('#crBonus2', root), b1 = $('#crBonus1', root);
    if (b2) b2.onchange = () => { creator.bonus2 = b2.value; renderCreator(); };
    if (b1) b1.onchange = () => { creator.bonus1 = b1.value; renderCreator(); };
    const originSel = $('#crOriginBonus', root);
    if (originSel) originSel.onchange = () => { creator.originBonus = originSel.value; renderCreator(); };
    root.querySelectorAll('[data-cr-attr]').forEach((sel) => sel.onchange = () => {
      const key = sel.dataset.crAttr, value = +sel.value;
      const other = ATTRS.find((k) => k !== key && creator.attrs[k] === value);
      if (other) creator.attrs[other] = creator.attrs[key]; // troca, nunca duplica
      creator.attrs[key] = value;
      renderCreator();
    });
    root.querySelectorAll('[data-cr-skill]').forEach((box) => box.onchange = () => {
      const s = box.dataset.crSkill;
      creator.skills = box.checked ? [...new Set([...creator.skills, s])] : creator.skills.filter((x) => x !== s);
      if (creator.skills.length > curClass().skillCount) creator.skills = creator.skills.slice(-curClass().skillCount);
      renderCreator();
    });
    root.querySelectorAll('[data-cr-spell]').forEach((box) => box.onchange = () => {
      const s = box.dataset.crSpell;
      creator.spells = box.checked ? [...new Set([...creator.spells, s])] : creator.spells.filter((x) => x !== s);
      const limit = curClass().name === 'Mago' ? 9 : 6;
      if (creator.spells.length > limit) creator.spells = creator.spells.slice(-limit);
      renderCreator();
    });
    const al = $('#crAlignment', root); if (al) al.onchange = () => { creator.alignment = al.value; renderCreator(); };
    root.querySelectorAll('[data-cr-pet]').forEach((b) => b.onclick = () => {
      creator.pet.speciesId = b.dataset.crPet;
      renderCreator();
    });
    const petNameInput = $('#crPetName', root);
    if (petNameInput) petNameInput.oninput = () => {
      creator.pet.name = petNameInput.value;
      const shown = petNameInput.value.trim()
        || petCatalog.find((x) => x.id === creator.pet.speciesId)?.name || 'Companheiro';
      const preview = $('#crPetNamePreview', root);
      if (preview) preview.innerHTML = `🐾 Prévia do pet: <strong>${esc(shown)}</strong> (${esc(petCatalog.find((x) => x.id === creator.pet.speciesId)?.name || '')}) — o nome aparece aqui e na prévia da ficha enquanto você digita.`;
      const previewName = $('#crPetPreviewName', root);
      if (previewName) previewName.textContent = shown;
    };
    const petPhotoInput = $('#crPetPhoto', root);
    if (petPhotoInput) petPhotoInput.onchange = () => {
      const file = petPhotoInput.files?.[0];
      if (!file) return;
      const img = new Image();
      img.onload = async () => {
        // Beta 1.5: recorte quadrado em alta qualidade centrado na cabeça
        // do animal (até 1200px), igual à foto do pet na ficha — sem
        // espremer a imagem inteira nem perder nitidez no quadro.
        let cx = img.width / 2, cy = img.height * 0.42;
        try {
          if ('FaceDetector' in window) {
            const bitmap = await createImageBitmap(file);
            try {
              const faces = await new FaceDetector({ fastMode: true, maxDetectedFaces: 5 }).detect(bitmap);
              if (faces?.length) {
                const b = faces.sort((a, b2) => (b2.boundingBox.width * b2.boundingBox.height)
                  - (a.boundingBox.width * a.boundingBox.height))[0].boundingBox;
                cx = b.x + b.width / 2; cy = b.y + b.height / 2;
              }
            } finally { bitmap.close?.(); }
          }
        } catch { /* centro levemente acima do meio */ }
        const side = Math.min(img.width, img.height);
        const sx = Math.max(0, Math.min(img.width - side, cx - side / 2));
        const sy = Math.max(0, Math.min(img.height - side, cy - side * 0.42));
        let best = ''; let sizeLoopDone = false;
        for (const size of [1200, 1080, 960, 900, 800, 720]) {
          if (size > side && best) continue;
          const out = Math.min(size, side);
          const canvas = document.createElement('canvas');
          canvas.width = out; canvas.height = out;
          const pctx = canvas.getContext('2d'); pctx.imageSmoothingEnabled = true; pctx.imageSmoothingQuality = 'high';
          pctx.drawImage(img, sx, sy, side, side, 0, 0, out, out);
          for (const q of [0.92, 0.9, 0.88, 0.85]) {
            const data = canvas.toDataURL('image/jpeg', q);
            if (!best) best = data;
            if (data.length <= 430000) { best = data; sizeLoopDone = true; break; }
            if (data.length < best.length) best = data;
          }
          if (sizeLoopDone) break;
        }
        creator.pet.photo = best;
        // Enquadramento no rosto do animal, igual à foto do jogador:
        // FaceDetector no navegador quando houver; senão topo/centro.
        creator.pet.photoFocus = { x: 50, y: 42 }; // recorte já centra a cabeça
        URL.revokeObjectURL(img.src);
        renderCreator();
      };
      img.src = URL.createObjectURL(file);
    };
    const petPhotoRemove = $('#crPetPhotoRemove', root);
    if (petPhotoRemove) petPhotoRemove.onclick = () => { creator.pet.photo = ''; creator.pet.photoFocus = { x: 50, y: 42 }; renderCreator(); };
    Object.keys(APPEARANCE_LABELS).forEach((k) => {
      const el = document.getElementById('crApp-' + k);
      if (el) el.oninput = () => { creator.appearance[k] = el.value; };
    });
    Object.keys(creator.details).forEach((k) => {
      const el = document.getElementById('crDetail-' + k);
      if (el) el.oninput = () => { creator.details[k] = el.type === 'checkbox' ? el.checked : el.value; };
    });
    ['crName', 'crStory', 'crObjective'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.oninput = () => { const p = $('.creator-preview strong', root); if (p && id === 'crName') p.textContent = el.value.trim() || 'Sem nome ainda'; };
    });
    if (keepScrollY > 0 && !$('#creatorForm')?.hidden)
      requestAnimationFrame(() => window.scrollTo(0, keepScrollY));
  }
  window.MesaCreator = {
    render: renderCreator,
    build: creatorBuild,
    validate: creatorValidate,
    _test: { EDITIONS, SPECIES, CLASSES, BACKGROUNDS, SUBCLASSES, subclassesFor, creator, speciesFor, classesFor, ATTR_INFO, SKILL_INFO, SPELL_INFO, CLASS_GUIDE, SPECIES_GUIDE, BG_GUIDE, recommendation, applyRecommendation, finalAttrs,
      setEdition: (id) => { creator.edition = id; },
      setClass: (name) => { creator.cls = name; creator.skills = []; creator.spells = []; creator.pack = 0; creator.subclass = ''; },
      setSpecies: (name) => { creator.species = name; }, petCatalog: () => petCatalog, loadPetCatalog, APPEARANCE_OPTIONS, APPEARANCE_LABELS, appearanceLine, CLASS_PROFICIENCIES, SPECIES_DETAILS, parseCreatorItem },
  };
  bindSoundSettings();
  // Beta 1.0.17 (Gabriel): criador NÃO monta escondido na tela inicial
  // (eram ~741 nós + busca de pets antes de qualquer clique). Ele monta
  // na hora em que o jogador abre "Criar personagem" (setEntryMode).
})();
