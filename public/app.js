// Cliente da Mesa de RPG Multiplayer. Sem chaves aqui: Azure e Groq só no servidor.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let ws = null, me = null, state = null, mode = 'create', selectedChar = 'daichi', myPhoto = '';
let audioEl = null, speaking = false, currentNarrationId = null;

// Artes padrão LOCAIS e realistas (public/*.jpg), com SVG antigo só como reserva.
const DEFAULT_ART = {
  daichi: '/daichi.jpg',
  destruidor: '/destruidor.jpg',
  vayl: '/vayl.jpg',
};
const FALLBACK_ART = {
  daichi: '/daichi.svg',
  destruidor: '/destruidor.svg',
  vayl: '/vayl.svg',
};
const GENERIC_ART = '/aventureiro.svg';
const MONSTER_ART = '/lobo-sombrio.svg';
const SEED = [
  { id:'daichi', name:'Daichi no Ikari', cls:'Monge', hp:9, ac:14 },
  { id:'destruidor', name:'O Destruidor de Éons', cls:'Druida', hp:10, ac:10 },
  { id:'vayl', name:'Vayl, o levantador de mortos', cls:'Bruxo', hp:10, ac:12 },
];
function renderCharChoices() {
  $('#charChoices').innerHTML = SEED.map((c) =>
    `<button type="button" class="char-choice ${c.id===selectedChar?'selected':''}" data-char="${c.id}">
       <img class="char-thumb" src="${c.id===selectedChar && myPhoto ? myPhoto : DEFAULT_ART[c.id]}"
         onerror="this.onerror=null;this.src='${FALLBACK_ART[c.id]}'" alt="Retrato de ${esc(c.name)}">
       <span><strong>${esc(c.name)}</strong> · ${esc(c.cls)} nível 1 · ${c.hp} PV · CA ${c.ac}</span></button>`).join('');
  document.querySelectorAll('[data-char]').forEach((b) => b.onclick = () => {
    selectedChar = b.dataset.char;
    renderCharChoices();
    if (!myPhoto) $('#loginPhotoPreview').src = DEFAULT_ART[selectedChar];
  });
}
renderCharChoices();
// Foto própria: reduz no aparelho (quadrado, até 512px) para caber na sala e
// aparecer rápido para todos; prévia imediata no login e na ficha.
async function compressPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const size = Math.min(512, side);
    const canvas = document.createElement('canvas'); canvas.width = size; canvas.height = size;
    canvas.getContext('2d').drawImage(img,
      (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
    return canvas.toDataURL('image/jpeg', 0.82);
  } finally { URL.revokeObjectURL(url); }
}
async function pickPhoto(file, onDone) {
  if (!file) return;
  if (!file.type.startsWith('image/')) { toast('Escolha um arquivo de imagem para a foto.'); return; }
  try { onDone(await compressPhoto(file)); }
  catch { toast('Não consegui ler essa foto. Tente outra imagem.'); }
}
$('#loginPhotoBtn').onclick = () => $('#loginPhoto').click();
$('#loginPhoto').onchange = (e) => pickPhoto(e.target.files[0], (photo) => {
  myPhoto = photo;
  $('#loginPhotoPreview').src = photo;
  $('#loginPhotoRemove').hidden = false;
  $('#loginPhotoStatus').textContent = 'Foto pronta! Ela entra com você e aparece para todos na sala.';
  renderCharChoices();
});
$('#loginPhotoRemove').onclick = () => {
  myPhoto = '';
  $('#loginPhoto').value = '';
  $('#loginPhotoPreview').src = DEFAULT_ART[selectedChar];
  $('#loginPhotoRemove').hidden = true;
  $('#loginPhotoStatus').textContent = 'Opcional: sua foto substitui o retrato do personagem e aparece para todos na sala.';
  renderCharChoices();
};
$('#myPhotoInput').onchange = (e) => pickPhoto(e.target.files[0], (photo) => {
  const myChar = state?.characters[state.players[me.playerId]?.charId];
  if (myChar) { myChar.photo = photo; render(); } // prévia imediata
  send({ type:'set_photo', photo });
  toast('Foto colocada! Ela já aparece para todos na sala.');
  e.target.value = '';
});
$('#ncAttrs').innerHTML = ['FOR','DES','CON','INT','SAB','CAR'].map((k) =>
  `<label>${k} <input id="ncAttr${k}" type="number" min="3" max="20" value="10"></label>`).join('');
$('#modeCreate').onclick = () => setMode('create');
$('#modeJoin').onclick = () => setMode('join');
function setMode(m) { mode = m; $('#modeCreate').classList.toggle('active', m==='create'); $('#modeJoin').classList.toggle('active', m==='join'); $('#codeWrap').hidden = m !== 'join'; }
const params = new URLSearchParams(location.search);
if (params.get('sala')) { setMode('join'); $('#roomCode').value = params.get('sala').toUpperCase(); }
$('#newCharToggle').onchange = (e) => { $('#newCharForm').hidden = !e.target.checked; };
$('#ncImportBtn').onclick = () => {
  const t = $('#ncImport').value;
  const grab = (re) => (t.match(re) || [])[1];
  if (grab(/nome[:\s]+([^\n,]+)/i)) $('#ncName').value = grab(/nome[:\s]+([^\n,]+)/i).trim();
  if (grab(/classe[:\s]+([^\n,]+)/i)) $('#ncCls').value = grab(/classe[:\s]+([^\n,]+)/i).trim();
  if (grab(/\bPV[:\s]+(\d+)/i)) $('#ncHp').value = grab(/\bPV[:\s]+(\d+)/i);
  if (grab(/\bCA[:\s]+(\d+)/i)) $('#ncAc').value = grab(/\bCA[:\s]+(\d+)/i);
  toast('Ficha preenchida a partir do texto. Confira os campos.');
};

function toast(text) { const t = $('#toast'); t.textContent = text; t.hidden = false; setTimeout(() => t.hidden = true, 4200); }
function send(obj) { if (ws?.readyState === 1) ws.send(JSON.stringify(obj)); }

$('#enterBtn').onclick = () => {
  // Desbloqueia o áudio dentro do toque (importante no iPhone).
  try { const u = new SpeechSynthesisUtterance(''); speechSynthesis.speak(u); } catch {}
  const playerName = $('#playerName').value.trim();
  if (!playerName) { $('#loginError').textContent = 'Diga seu nome de jogador.'; return; }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => {
    const base = { playerName, photo: myPhoto || undefined };
    if ($('#newCharToggle').checked) {
      base.newCharacter = { name: $('#ncName').value, cls: $('#ncCls').value, level: +$('#ncLevel').value,
        hp: +$('#ncHp').value, ac: +$('#ncAc').value, init: +$('#ncInit').value,
        attackName: $('#ncAttackName').value, attackBonus: +$('#ncAttackBonus').value,
        attackDice: +$('#ncAttackDice').value, dmgBonus: +$('#ncDmgBonus').value,
        attrs: Object.fromEntries(['FOR','DES','CON','INT','SAB','CAR'].map((k) => [k, +$('#ncAttr'+k).value])),
        objective: $('#ncObjective').value, photo: myPhoto };
    } else base.characterId = selectedChar;
    send(mode === 'create' ? { type:'create_room', ...base } : { type:'join_room', code: $('#roomCode').value.trim().toUpperCase(), ...base });
  };
  ws.onmessage = (ev) => onMessage(JSON.parse(ev.data));
  ws.onclose = () => toast('Conexão caiu. Recarregue a página para voltar à sala.');
};

function onMessage(m) {
  if (m.type === 'error') { $('#loginError').textContent = m.text; toast(m.text); }
  if (m.type === 'joined') {
    me = m;
    $('#loginScreen').hidden = true; $('#tableScreen').hidden = false;
    $('#roomCodeLabel').textContent = m.code;
    history.replaceState(null, '', `?sala=${m.code}`);
  }
  if (m.type === 'state') { state = m.state; render(); }
  if (m.type === 'narration') playNarration(m.narration);
  if (m.type === 'dice') animateDice(m.dice);
  if (m.type === 'control') applyControl(m);
}

// ---------- Voz: Azure Speech (áudio do servidor) ou voz natural do aparelho ----------
function bestDeviceVoice() {
  const voices = speechSynthesis.getVoices().filter((v) => v.lang.toLowerCase().startsWith('pt'));
  const score = (v) => /natural|neural|enhanced|premium|online|francisca|antonio|antônio|luciana|google/i.test(v.name) ? 2 : /compact|basic/i.test(v.name) ? 0 : 1;
  return voices.sort((a, b) => score(b) - score(a))[0] || null;
}
function speakDevice(text) {
  stopVoice();
  const clean = text.replace(/PV/g, 'pontos de vida').replace(/CA/g, 'classe de armadura').replace(/🎙️|✍️|🎲|✅|⏳|🚪|👋|↺/g, '');
  const phrases = clean.match(/[^.!?]+[.!?]+/g) || [clean];
  speaking = true;
  phrases.forEach((p) => {
    const u = new SpeechSynthesisUtterance(p.trim());
    u.lang = 'pt-BR'; u.rate = 0.98; u.pitch = 0.92;
    const v = bestDeviceVoice(); if (v) u.voice = v;
    speechSynthesis.speak(u);
  });
}
function stopVoice() { try { speechSynthesis.cancel(); } catch {} if (audioEl) { audioEl.pause(); audioEl = null; } speaking = false; }
function playNarration(n) {
  if (!n) return;
  currentNarrationId = n.id;
  $('#narrationText').textContent = n.text;
  const delay = Math.max(0, (n.startedAt || Date.now()) - Date.now());
  setTimeout(() => {
    if (currentNarrationId !== n.id || state?.narration?.paused) return;
    if (n.audioUrl) { stopVoice(); audioEl = new Audio(n.audioUrl); audioEl.play().catch(() => speakDevice(n.text)); }
    else if (n.voiceError) { toast(`Voz do servidor falhou, usando a do aparelho. ${n.voiceError}`); speakDevice(n.text); }
    else if (!state?.voice?.server) speakDevice(n.text);
    // Se o servidor tem Azure, o áudio chega logo em seguida num novo evento.
  }, delay);
}
function applyControl(m) {
  if (m.action === 'pause') { try { speechSynthesis.pause(); } catch {} audioEl?.pause(); toast('⏸ Narração pausada para todos.'); }
  if (m.action === 'resume') { try { speechSynthesis.resume(); } catch {} audioEl?.play().catch(()=>{}); toast('▶ Narração continuando.'); }
  if (m.action === 'restart_narration' && m.narration) playNarration(m.narration);
  if (m.action === 'restart_table') { stopVoice(); toast('↺ Mesa reiniciada pelo anfitrião.'); }
}
async function testServerVoice() {
  toast('Testando a voz do servidor…');
  try {
    const r = await fetch('/api/voice/test', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: me.code, token: me.token }) });
    const j = await r.json();
    if (j.ok) { stopVoice(); audioEl = new Audio(j.audioUrl); await audioEl.play();
      toast(`Voz do servidor funcionando (Azure ${j.voice}).`); }
    else toast(`Voz do servidor não falou: ${j.error}`);
  } catch { toast('Não consegui falar com o servidor da mesa para testar a voz.'); }
}
$('#testVoiceBtn').onclick = () => {
  if (state?.voice?.server && isHost()) testServerVoice();
  else if (state?.voice?.server) toast('A voz do servidor está ligada e narra para todos quando a campanha começar. Só o anfitrião testa.');
  else speakDevice('Eu sou o Mestre. A floresta espera, e o sino não devia ter tocado.');
};

// ---------- Controles ----------
const isHost = () => state && me && state.hostId === me.playerId;
$('#readyBtn').onclick = () => { const p = state.players[me.playerId]; send({ type:'ready', ready: !p.ready }); };
$('#startBtn').onclick = () => send({ type:'start' });
$('#pauseBtn').onclick = () => send({ type: state?.narration?.paused ? 'resume' : 'pause' });
$('#restartNarrationBtn').onclick = () => send({ type:'restart_narration' });
$('#restartTableBtn').onclick = () => { if (confirm('Reiniciar a mesa para todos? A campanha volta ao começo.')) send({ type:'restart_table' }); };
$('#nextSceneBtn').onclick = () => send({ type:'next_scene' });
$('#sendActionBtn').onclick = () => { send({ type:'action', text: $('#actionText').value }); $('#actionText').value = ''; };
$('#startCombatBtn').onclick = () => { if (confirm('Entrar em combate agora? O Mestre descreveu o perigo — vocês podem lutar, ou antes tentar conversar, se esconder ou fugir pela caixa de ação.')) send({ type:'start_combat' }); };
$('#copyInvite').onclick = async () => {
  const link = `${location.origin}${location.pathname}?sala=${me.code}`;
  try { await navigator.clipboard.writeText(`Entra na nossa mesa de RPG! Link: ${link} · Código da sala: ${me.code}`); toast('Convite copiado!'); }
  catch { toast(`Link: ${link} · Código: ${me.code}`); }
};
document.querySelectorAll('#tabs .tab').forEach((b) => b.onclick = () => {
  document.querySelectorAll('#tabs .tab').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('[data-panel]').forEach((p) => p.hidden = p.dataset.panel !== b.dataset.tab);
});
$('#diceButtons').innerHTML = [4,5,6,7,8,9,10,12,20,100].map((s) => `<button class="btn gold" data-die="${s}">d${s}</button>`).join('');
document.querySelectorAll('[data-die]').forEach((b) => b.onclick = () => send({ type:'free_roll', sides: +b.dataset.die }));

let diceInterval = null, diceTimeout = null;
function hideDice() {
  const ov = $('#diceOverlay');
  if (ov) ov.hidden = true;
  if (diceInterval) clearInterval(diceInterval);
  if (diceTimeout) clearTimeout(diceTimeout);
  diceInterval = diceTimeout = null;
}
hideDice();

function animateDice(dice) {
  const ov = $('#diceOverlay'), shape = $('#diceShape');
  if (!ov || !shape || !dice) return;
  hideDice();
  ov.hidden = false; $('#diceLabel').textContent = dice.label || '';
  shape.classList.toggle('crit', dice.sides === 20 && dice.result === 20);
  shape.style.animation = 'none'; void shape.offsetWidth; shape.style.animation = '';
  let ticks = 0;
  diceInterval = setInterval(() => { shape.textContent = 1 + Math.floor(Math.random() * dice.sides); if (++ticks > 12) { clearInterval(diceInterval); diceInterval = null; shape.textContent = dice.result; } }, 70);
  try { navigator.vibrate?.(40); } catch {}
  diceTimeout = setTimeout(hideDice, 2400);
}

// ---------- Render ----------
// Foto própria enviada pelo jogador vence; sem foto, retrato local padrão do personagem
// (funciona também em salas antigas salvas com photo vazio).
function charArt(c) {
  if (c.photo?.startsWith('data:image/')) return c.photo; // foto própria vence
  if (DEFAULT_ART[c.id]) return DEFAULT_ART[c.id]; // realista; ignora SVG salvo em sala antiga
  return c.photo || GENERIC_ART;
}
function avatar(c, cls = '') {
  const fallback = FALLBACK_ART[c.id] || GENERIC_ART;
  return `<img class="${cls}" src="${charArt(c)}" onerror="this.onerror=null;this.src='${fallback}'" alt="Retrato de ${esc(c.name)}">`;
}
function currentCharId() {
  if (!state) return null;
  return state.combat ? state.combat.order[state.combat.idx]?.charId : state.turnOrder[state.turnIdx];
}
function render() {
  if (!state || !me) return;
  const myPlayer = state.players[me.playerId];
  const myChar = state.characters[myPlayer?.charId];
  $('#meLabel').textContent = `${myPlayer?.name} (${myChar?.name})${isHost() ? ' · anfitrião' : ''}`;
  $('#objective').textContent = state.scene?.objective || '—';
  $('#sceneTitle').textContent = state.scene?.title || 'Mesa de RPG';
  $('#partyPills').innerHTML = Object.values(state.characters).filter((c) => c.ownerId).map((c) =>
    `<span class="pill">${avatar(c)}<strong>${esc(c.name.split(' ')[0])}</strong>
     <span class="hpbar"><i style="width:${Math.max(0, c.hp / c.maxHp * 100)}%"></i></span>${c.hp}/${c.maxHp} PV</span>`).join('');
  $('#voiceBox').innerHTML = state.voice?.azure
    ? `Voz do Mestre: <strong>Azure ${esc(state.voice.azureVoice)}</strong> (região ${esc(state.voice.azureRegion)}), gerada no servidor e sincronizada para todos.`
    : 'Voz do Mestre: <strong>voz natural do seu aparelho</strong> (reserva). Para a voz natural do Azure (grátis), o anfitrião configura a chave no servidor — veja o cartão de configuração abaixo.';
  $('#readyBtn').textContent = myPlayer?.ready ? '⏳ Não estou pronto' : '✅ Estou pronto';
  $('#startBtn').hidden = !isHost();
  $('#nextSceneBtn').hidden = !isHost();
  $('#pauseBtn').textContent = state.narration?.paused ? '▶ Continuar narração' : '⏸ Pausar narração';
  for (const id of ['pauseBtn','restartNarrationBtn','restartTableBtn']) $('#'+id).disabled = !isHost();
  if (state.narration && state.narration.id !== currentNarrationId) $('#narrationText').textContent = state.narration.text;

  const players = Object.values(state.players);
  $('#lobbyBox').innerHTML = `<h3>🚪 Sala de espera — código <strong>${esc(state.code)}</strong></h3>` +
    players.map((p) => `<p>${p.connected ? '🟢' : '⚪'} <strong>${esc(p.name)}</strong> joga com ${esc(state.characters[p.charId]?.name || '?')}
      ${state.hostId === p.id ? '· anfitrião' : ''} · ${p.ready ? '✅ pronto' : '⏳ aguardando'}</p>`).join('') +
    (isHost() ? hostConfigHtml() : '');
  const azureLink = $('#azurePortalLink'); if (azureLink) azureLink.onclick = () => toast('Crie o recurso Speech grátis (Free F0) lá e cole a Chave 1 na variável AZURE_SPEECH_KEY da hospedagem — nunca aqui na página.');
  const groqLink = $('#groqConsoleLink'); if (groqLink) groqLink.onclick = () => toast('Crie a chave grátis na Groq e cole na variável GROQ_API_KEY da hospedagem — nunca aqui na página.');
  const testBtn = $('#testServerVoiceBtn'); if (testBtn) testBtn.onclick = testServerVoice;

  const curId = currentCharId(), cur = state.characters[curId];
  const myTurn = curId === myPlayer?.charId && state.phase !== 'lobby';
  $('#turnBanner').textContent = state.phase === 'lobby'
    ? '⏳ Sala de espera: marquem "Estou pronto". Quando todos estiverem prontos, o anfitrião começa e a narração toca para todos ao mesmo tempo.'
    : myTurn ? `🎯 Sua vez, ${myChar.name}! Você comanda só o seu personagem.`
    : `⏳ Aguardando o turno de ${cur?.name || state.combat?.order[state.combat.idx]?.label || '…'}.`;
  $('#sendActionBtn').disabled = !myTurn || !!state.combat || !!state.pendingTest;

  $('#pendingTestBox').innerHTML = state.pendingTest ? `
    <p><strong>Teste pedido:</strong> ${esc(state.pendingTest.skill)} (d20 ${state.pendingTest.bonus >= 0 ? '+' : ''}${state.pendingTest.bonus}, precisa de ${state.pendingTest.dc})</p>
    ${state.pendingTest.charId === myPlayer.charId
      ? '<button class="btn gold" id="rollTestBtn">🎲 Rolar d20</button>'
      : `<p class="muted">Aguardando ${esc(state.characters[state.pendingTest.charId]?.name)} rolar o dado…</p>`}` : '';
  const rb = $('#rollTestBtn'); if (rb) rb.onclick = () => send({ type:'roll_test' });

  const logHtml = state.log.slice(-60).map((l) => `<p>${esc(l.text)}</p>`).join('');
  $('#log').innerHTML = logHtml; $('#combatLog').innerHTML = logHtml;
  $('#log').scrollTop = 1e9;

  $('#charCards').innerHTML = Object.values(state.characters).map((c) => `
    <div class="card char-card">${avatar(c, 'char-portrait')}<h3>${esc(c.name)}</h3>
    <p>${esc(c.cls)} · nível ${c.level} · ${c.hp}/${c.maxHp} PV · CA ${c.ac}</p>
    <p class="muted">${Object.entries(c.attrs).map(([k,v]) => `${k} ${v}`).join(' · ')}</p>
    <p>Ataque: ${esc(c.attack.name)} +${c.attack.bonus}, dano d${c.attack.dice}${c.attack.dmgBonus ? '+'+c.attack.dmgBonus : ''}</p>
    <p class="muted">Objetivo: ${esc(c.objective || 'a definir')} · Jogador: ${esc(state.players[c.ownerId]?.name || 'livre')}</p>
    ${c.ownerId === me.playerId ? `<div class="photo-actions">
      <button class="btn gold" data-my-photo="1" type="button">📷 ${c.photo?.startsWith('data:image/') ? 'Trocar minha foto' : 'Colocar minha foto'}</button>
      ${c.photo?.startsWith('data:image/') ? '<button class="btn dark" data-remove-photo="1" type="button">Usar retrato padrão</button>' : ''}
    </div>` : ''}</div>`).join('');
  document.querySelectorAll('[data-my-photo]').forEach((b) => b.onclick = () => $('#myPhotoInput').click());
  document.querySelectorAll('[data-remove-photo]').forEach((b) => b.onclick = () => {
    const myChar = state.characters[state.players[me.playerId]?.charId];
    if (myChar) { myChar.photo = DEFAULT_ART[myChar.id] || ''; render(); }
    send({ type:'set_photo', photo: '' });
    toast('Retrato padrão restaurado.');
  });

  renderCombat(myPlayer);
  $('#levelCards').innerHTML = Object.values(state.characters).filter((c) => c.ownerId).map((c) => `
    <div class="card char-card">${avatar(c, 'char-portrait')}<h3>${esc(c.name)} — nível ${c.level}</h3>
    <p>Objetivo: ${esc(c.objective || 'a definir com o jogador')}</p>
    <p class="muted">Próximo nível (marco da campanha): +PV, novas habilidades da classe e uma escolha para aproximar do objetivo. O anfitrião concede o nível quando o grupo alcança o marco, rumo ao nível 10.</p>
    ${isHost() && c.level < 10 ? `<button class="btn gold" data-levelup="${c.id}">Conceder nível ${c.level + 1}</button>` : ''}</div>`).join('');
  document.querySelectorAll('[data-levelup]').forEach((b) => b.onclick = () => send({ type:'level_up', characterId: b.dataset.levelup }));
}
function hostConfigHtml() {
  const ai = state.ai || {};
  return `<div class="card" style="margin:.8rem 0 0">
    <h3>🔑 Configuração do anfitrião — voz e IA do Mestre</h3>
    <p><strong>Azure Speech (grátis):</strong> ${state.voice?.azure
      ? `✅ ligado no servidor — voz <code>${esc(state.voice.azureVoice)}</code>, região <code>${esc(state.voice.azureRegion)}</code>`
      : '⚪ desligado (usando a voz do aparelho)'}</p>
    <p><a id="azurePortalLink" href="https://portal.azure.com" target="_blank" rel="noopener" style="color:var(--gold2);font-weight:800">Abrir o portal do Azure ↗</a></p>
    <p class="muted">Passo a passo: no portal, <strong>Criar um recurso → Speech</strong>, nível de preços <strong>Free F0</strong> (se Brazil South só mostrar Standard, use <strong>East US 2</strong>). Depois, em <strong>Chaves e ponto de extremidade</strong>, copie a <strong>Chave 1</strong> e a região. Cole só nas <strong>variáveis de ambiente da hospedagem</strong> (Render → Environment): <code>AZURE_SPEECH_KEY</code> = Chave 1, <code>AZURE_SPEECH_REGION</code> = <code>eastus2</code>, <code>AZURE_SPEECH_VOICE</code> = <code>pt-BR-AntonioNeural</code> (ou <code>pt-BR-FranciscaNeural</code>). Nunca cole a chave nesta página, no código ou no chat. Salve, reinicie o serviço e teste abaixo.</p>
    <p><button id="testServerVoiceBtn" class="btn gold" type="button">Testar a voz do servidor</button></p>
    <p><strong>Mestre IA — Groq (grátis, sem cartão):</strong> ${ai.groq
      ? `✅ ligado no servidor — modelo <code>${esc(ai.model || 'openai/gpt-oss-120b')}</code>${ai.coolingDown ? ' · ⏳ no limite agora, Mestre roteirizado assumindo temporariamente' : ''}`
      : '⚪ desligado (Mestre roteirizado narrando)'}</p>
    <p><a id="groqConsoleLink" href="https://console.groq.com/keys" target="_blank" rel="noopener" style="color:var(--gold2);font-weight:800">Criar chave grátis na Groq ↗</a></p>
    <p class="muted">Para ligar a IA de verdade: crie a conta grátis em <strong>console.groq.com</strong> (sem cartão), abra <strong>API Keys → Create API Key</strong>, copie a chave e cole só nas <strong>variáveis de ambiente da hospedagem</strong> (Render → Environment): <code>GROQ_API_KEY</code> = sua chave, <code>GROQ_MODEL</code> = <code>openai/gpt-oss-120b</code>. Nunca cole a chave nesta página, no código ou no chat. Salve e reinicie o serviço. Se a cota grátis bater o limite, o Mestre roteirizado assume sozinho, sem travar a mesa.</p>
  </div>`;
}
function renderCombat(myPlayer) {
  const box = $('#combatBox');
  if (!state.combat) { box.innerHTML = '<h3>⚔️ Combate</h3><p class="muted">Sem combate agora. Antes de lutar, o Mestre contextualiza: vocês podem conversar, se esconder, fugir — ou tocar em "Entrar em combate" na aba Campanha.</p>'; return; }
  const entry = state.combat.order[state.combat.idx];
  const myTurn = entry.kind === 'player' && entry.charId === myPlayer.charId;
  box.innerHTML = `<h3>⚔️ Combate — vez de ${esc(entry.label)}</h3>
    <p class="muted">Iniciativa: ${state.combat.order.map((o) => `${esc(o.label)} (${o.init})`).join(' → ')}</p>` +
    state.combat.monsters.map((m) => `<div class="monster"><span class="monster-name"><img class="monster-thumb" src="${m.art || MONSTER_ART}" alt="Retrato de ${esc(m.name)}"><strong>${esc(m.name)}</strong> · CA ${m.ac}</span>
      <span class="hpbar"><i style="width:${Math.max(0, m.hp / m.maxHp * 100)}%"></i></span><span>${m.hp}/${m.maxHp} PV</span>
      ${myTurn && m.hp > 0 ? `<button class="btn gold" data-attack="${m.id}">Atacar</button>` : ''}</div>`).join('') +
    (myTurn ? `<div class="row wrap"><button class="btn dark" id="defendBtn">🛡️ Defender</button><button class="btn dark" id="passBtn">Passar turno</button></div>`
            : `<p class="muted">Aguardando o turno de ${esc(entry.label)}. Cada jogador comanda só o próprio personagem; os monstros agem descritos pelo Mestre.</p>`);
  document.querySelectorAll('[data-attack]').forEach((b) => b.onclick = () => send({ type:'attack', targetId: b.dataset.attack }));
  const db = $('#defendBtn'); if (db) db.onclick = () => send({ type:'defend' });
  const pb = $('#passBtn'); if (pb) pb.onclick = () => send({ type:'pass' });
}
if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = () => {};
