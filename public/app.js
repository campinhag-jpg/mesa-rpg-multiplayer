// Cliente da Mesa de RPG Multiplayer. Sem chaves aqui: Azure, Gemini, Groq e Cloudflare só no servidor.
// Versão pública do jogo: incremente aqui a cada atualização (ex.: Beta 1.3).
const GAME_VERSION = 'Beta 1.0.18';
const $ = (s) => document.querySelector(s);
document.querySelectorAll('[data-game-version]').forEach((el) => { el.textContent = GAME_VERSION; });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// Beta 1.0.17 (Gabriel): imagem pesada escondida só baixa quando a aba
// dela abre — mapa/cena não pesam mais na tela inicial.
function hydrateLazyImages(scope) {
  (scope || document).querySelectorAll?.('img[data-src]').forEach((img) => {
    if (!img.getAttribute('src')) img.src = img.dataset.src;
    img.removeAttribute('data-src');
  });
}
// Beta 1.0.18 (Gabriel): creator-sound.js (145 KB) só baixa quando precisa —
// abrir o criador de personagem ou entrar na mesa (som). Tela inicial leve.
let creatorSoundPromise = null;
function ensureCreatorSound() {
  if (window.MesaCreator && window.MesaSound) return Promise.resolve(true);
  if (creatorSoundPromise) return creatorSoundPromise;
  creatorSoundPromise = new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = '/creator-sound.js?v=1018'; s.defer = true;
    s.onload = () => resolve(!!(window.MesaCreator && window.MesaSound));
    s.onerror = () => { creatorSoundPromise = null; resolve(false); };
    document.head.appendChild(s);
  });
  return creatorSoundPromise;
}
// Prévia de foto abaixo da dobra: só baixa ao chegar perto da tela.
if ('IntersectionObserver' in window) {
  const lazyIo = new IntersectionObserver((entries) => entries.forEach((e) => {
    if (!e.isIntersecting) return;
    const img = e.target;
    if (img.closest('[hidden]')) return; // Beta 1.0.18: prévia em formulário escondido não baixa
    if (img.dataset.lazySrc && !img.getAttribute('src')) img.src = img.dataset.lazySrc;
    img.removeAttribute('data-lazy-src'); lazyIo.unobserve(img);
  }), { rootMargin: '0px' });
  document.querySelectorAll('img[data-lazy-src]').forEach((img) => lazyIo.observe(img));
} else hydrateLazyImages(document);
document.addEventListener('visibilitychange', () =>
  document.body.classList.toggle('mesa-page-hidden', document.hidden));
let ws = null, me = null, state = null, mode = 'create', entryMode = 'account', myPhoto = '', myPhotoFocus = null, pendingJoin = null;
let hostSaves = null;
let restoredSheet = null;
let selectedAccountCharId = null; // ficha escolhida em 👥 Minhas fichas
let accountSheetAction = null; // 'new' | 'replace' na mesma conta
let replaceAccountCharId = null;
let accountSheetsCache = []; // ficha completa restaurada do arquivo salvo no computador // painel do anfitrião (só ele recebe do servidor)
let expandedChars = null; // fichas expandidas na lista compacta (null = ainda não inicializou)
let charFilter = ''; // busca por nome do personagem ou do jogador
let audioEl = null, speaking = false, currentNarrationId = null, startRequested = false;
let deviceSpeechSeq = 0; // invalida a fila de frases da voz do aparelho ao parar
let leavingRoom = false, leaveRoomTimer = null; // saída intencional da sala
let lastCombatKeySeen = null; // Beta 1.0.12: combate cuja aba já abriu sozinha
let selectedTargetKey = null; // alvo clicado no seletor 🎯 (cancelar limpa, sem enviar nada)
// Retomada de sessão ao recarregar: só código/playerId/token de sessão na
// aba (sessionStorage). Senha da conta NUNCA fica salva no aparelho.
const SESSION_KEY = 'mesaRpgSession';
function saveSession(m) {
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(
    { code: m.code, playerId: m.playerId, token: m.token })); } catch {}
}
function clearSession() { try { sessionStorage.removeItem(SESSION_KEY); } catch {} }
function savedSession() {
  try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; }
}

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
const GENERIC_ART = '/cena-vila.jpg'; // nunca bonequinho placeholder no quadro/seletor
// Foto manual de NPC: anfitrião clica no NPC do quadro (ou no painel),
// escolhe a imagem e o sistema enquadra sozinho no rosto (quadrado,
// 900px, qualidade alta) antes de enviar — vira oficial, nunca regenerada.
function pickNpcPhoto(npcId, npcName) {
  const input = document.createElement('input');
  input.type = 'file'; input.accept = 'image/*';
  input.onchange = async () => {
    const file = input.files?.[0]; if (!file) return;
    try {
      const bmp = await createImageBitmap(file);
      let cx = bmp.width / 2, cy = bmp.height * 0.36;
      try {
        if (window.FaceDetector) {
          const faces = await new FaceDetector({ fastMode: true }).detect(bmp);
          if (faces?.[0]) { const b = faces[0].boundingBox;
            cx = b.x + b.width / 2; cy = b.y + b.height / 2; }
        }
      } catch {}
      const side = Math.min(bmp.width, bmp.height);
      const sx = Math.max(0, Math.min(bmp.width - side, cx - side / 2));
      const sy = Math.max(0, Math.min(bmp.height - side, cy - side * 0.38));
      const canvas = document.createElement('canvas');
      canvas.width = 900; canvas.height = 900;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, sx, sy, side, side, 0, 0, 900, 900);
      send({ type: 'set_npc_photo', npcId, photo: canvas.toDataURL('image/jpeg', 0.88) });
      toast(`📷 Foto de ${npcName} enviada e enquadrada — agora é a oficial.`);
    } catch { toast('⚠️ Não consegui ler essa imagem. Tente outra foto.'); }
  };
  input.click();
}
const MONSTER_ART = '/lobo-sombrio.svg';
// Tela inicial aberta: nenhuma ficha é listada publicamente. Quem já tem
// conta entra com nome de jogador + senha e o servidor devolve só a ficha
// dele; quem é novo importa a ficha (qualquer classe/espécie) e cria a conta.
// Foto própria: alta qualidade, proporção inteira preservada (sem corte),
// até 1600px de largura; prévia imediata no login e na ficha.
// Senha ABNT2: letras com acento/ç, números e símbolos, 6-64, sem espaços.
// Senha antiga de 8 dígitos continua aceita no login.
const validPasswordClient = (pw) => pw.length >= 6 && pw.length <= 64 && !/\s/.test(pw);
const PASSWORD_HINT_CLIENT = 'Crie uma senha de 6 a 64 caracteres: pode usar letras (com acento e ç), números e símbolos do teclado (@ # $ % & * ! ? etc.), sem espaços.';
async function compressPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = url;
    });
    // Qualidade e enquadramento: NUNCA corta a imagem (nada de quadrado no
    // centro, que decapitava imagem larga) — mantém a proporção inteira,
    // rosto e corpo, reduzindo só o tamanho com suavização de alta
    // qualidade. Tenta do maior/melhor para o menor até caber no teto da
    // sala; imagem já pequena entra praticamente intacta.
    const MAX_CHARS = 430000; // teto do servidor: 450000
    const widths = [1600, 1400, 1280, 1152, 1024, 900, 800]
      .filter((w) => w < img.naturalWidth);
    widths.unshift(Math.min(1600, img.naturalWidth));
    let best = '';
    for (const w of [...new Set(widths)]) {
      const h = Math.max(1, Math.round(img.naturalHeight * w / img.naturalWidth));
      const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
      for (const q of [0.92, 0.88, 0.84]) {
        const out = canvas.toDataURL('image/jpeg', q);
        if (!best) best = out;
        if (out.length <= MAX_CHARS) return out;
        best = out.length < best.length ? out : best;
      }
    }
    return best;
  } finally { URL.revokeObjectURL(url); }
}
// Detecção de rosto no próprio navegador (FaceDetector, quando o aparelho
// suporta): acha o maior rosto e devolve o centro dele em % da imagem, para
// a borda do círculo da miniatura encaixar no rosto. Sem suporte, sem rosto
// ou qualquer erro: fallback seguro topo/centro — nunca trava o upload.
async function detectFaceFocus(file) {
  const fallback = { x: 50, y: 18 };
  try {
    if (!('FaceDetector' in window)) return fallback;
    const bitmap = await createImageBitmap(file);
    try {
      const faces = await new FaceDetector({ fastMode: true, maxDetectedFaces: 5 }).detect(bitmap);
      if (!faces?.length) return fallback;
      const face = faces.sort((a, b) =>
        (b.boundingBox.width * b.boundingBox.height) - (a.boundingBox.width * a.boundingBox.height))[0];
      const cx = (face.boundingBox.x + face.boundingBox.width / 2) / bitmap.width * 100;
      const cy = (face.boundingBox.y + face.boundingBox.height / 2) / bitmap.height * 100;
      return { x: Math.round(Math.min(90, Math.max(10, cx))),
        y: Math.round(Math.min(85, Math.max(8, cy))) };
    } finally { bitmap.close?.(); }
  } catch { return fallback; }
}
async function pickPhoto(file, onDone) {
  if (!file) return;
  if (!file.type.startsWith('image/')) { toast('Escolha um arquivo de imagem para a foto.'); return; }
  try {
    const [photo, focus] = await Promise.all([compressPhoto(file), detectFaceFocus(file)]);
    onDone(photo, focus);
  } catch { toast('Não consegui ler essa foto. Tente outra imagem.'); }
}
$('#loginPhotoBtn').onclick = () => $('#loginPhoto').click();
$('#loginPhoto').onchange = (e) => pickPhoto(e.target.files[0], (photo, focus) => {
  myPhoto = photo; myPhotoFocus = focus;
  $('#loginPhotoPreview').style.objectPosition = `${focus.x}% ${focus.y}%`;
  $('#loginPhotoPreview').src = photo;
  $('#loginPhotoRemove').hidden = false;
  $('#loginPhotoStatus').textContent = 'Foto pronta! Ela entra com você e aparece para todos na sala.';
});
$('#loginPhotoRemove').onclick = () => {
  myPhoto = ''; myPhotoFocus = null;
  $('#loginPhoto').value = '';
  $('#loginPhotoPreview').src = GENERIC_ART;
  $('#loginPhotoRemove').hidden = true;
  $('#loginPhotoStatus').textContent = 'Opcional: sua foto substitui o retrato do personagem e aparece para todos na sala.';
};
$('#myPhotoInput').onchange = (e) => pickPhoto(e.target.files[0], (photo, focus) => {
  const myChar = state?.characters[state.players[me.playerId]?.charId];
  if (myChar) { myChar.photo = photo; myChar.photoFocus = focus; render(); } // prévia imediata
  send({ type:'set_photo', photo, photoFocus: focus });
  toast('Foto colocada! Ela já aparece para todos na sala.');
  e.target.value = '';
});
$('#ncAttrs').innerHTML = ['FOR','DES','CON','INT','SAB','CAR'].map((k) =>
  `<label>${k} <input id="ncAttr${k}" type="number" min="3" max="20" value="10"></label>`).join('');
$('#modeCreate').onclick = () => setMode('create');
$('#modeJoin').onclick = () => setMode('join');
function setMode(m) { mode = m; $('#modeCreate').classList.toggle('active', m==='create'); $('#modeJoin').classList.toggle('active', m==='join'); $('#codeWrap').hidden = m !== 'join'; }
// Aviso honesto de persistência (Beta 1.5): se o servidor gratuito
// reiniciou e apagou os dados, a tela inicial diz isso em vez de deixar o
// jogador achar que errou a senha. E lembra do backup no computador.
async function loadServerStatus() {
  const box = document.getElementById('serverStatus');
  if (!box) return;
  try {
    const j = await (await fetch('/api/characters')).json();
    const st = j.persistence || {};
    if (st.database?.connected)
      box.textContent = `🗄️ Banco de dados externo ligado (${st.database.provider || 'Postgres'}): contas, fichas e saves sobrevivem a reinícios do servidor. Mesmo assim, baixe de vez em quando o backup da sua ficha em Configurações → 💾 Salvar minha ficha no computador.`;
    else if (st.database?.configured)
      box.textContent = '⚠️ O banco de dados externo está configurado, mas não conectou agora — a mesa segue salvando no servidor, e um reinício da hospedagem gratuita pode apagar os dados. Avise o anfitrião e baixe o backup da sua ficha em Configurações → 💾 Salvar minha ficha no computador.';
    else if (st.recoveredFiles?.length)
      box.textContent = '🛟 O servidor recuperou os dados salvos de um backup interno após um reinício. Suas contas e fichas devem estar de volta — entre normalmente e, por segurança, baixe o backup da sua ficha em Configurações.';
    else if (st.noSavedAccounts)
      box.textContent = '⚠️ Este servidor está sem nenhuma conta salva. Se você já tinha conta/ficha aqui, a hospedagem gratuita provavelmente reiniciou e apagou os dados (não é a sua senha). Recrie a conta ou restaure sua ficha em “Importar ficha” com o arquivo salvo no computador. Depois de entrar, baixe o backup da ficha em Configurações → 💾 Salvar minha ficha no computador.';
    else
      box.textContent = '💾 Suas contas e fichas ficam salvas no servidor. Como a hospedagem é gratuita e um reinício pode apagar os dados, baixe de vez em quando o backup da sua ficha em Configurações → 💾 Salvar minha ficha no computador.';
  } catch { box.textContent = ''; }
}
loadServerStatus();
const params = new URLSearchParams(location.search);
if (params.get('sala')) { setMode('join'); $('#roomCode').value = params.get('sala').toUpperCase(); }
// Recarregou a página no meio do jogo: retoma sala/sessão sem deslogar.
(function tryResumeSession() {
  const saved = savedSession();
  if (!saved?.code || !saved?.playerId || !saved?.token) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => send({ type: 'resume_session', ...saved });
  ws.onmessage = (ev) => onMessage(JSON.parse(ev.data));
  ws.onclose = () => { if (!leavingRoom && me) toast('Conexão caiu. Recarregue a página para retomar a sessão.'); };
})();
function setEntryMode(m) {
  entryMode = m;
  $('#entryAccount').classList.toggle('active', m === 'account');
  $('#entrySignup').classList.toggle('active', m === 'signup');
  $('#entryAccount').setAttribute('aria-pressed', String(m === 'account'));
  $('#entrySignup').setAttribute('aria-pressed', String(m === 'signup'));
  $('#accountForm').hidden = m !== 'account';
  $('#signupForm').hidden = m !== 'signup';
  $('#creatorForm').hidden = m !== 'create';
  $('#newCharForm').hidden = m !== 'import';
  const mine = $('#myCharactersScreen'); if (mine) mine.hidden = true;
  if (m === 'create') {
    if (window.MesaCreator) window.MesaCreator.render();
    else { $('#loginError').textContent = 'Carregando o criador de personagem…';
      ensureCreatorSound().then((okLoad) => { if (entryMode !== 'create') return;
        if (okLoad) { $('#loginError').textContent = ''; window.MesaCreator.render(); }
        else $('#loginError').textContent = 'O criador de personagem não carregou (arquivo creator-sound.js ausente ou desatualizado no servidor). Dê Ctrl+F5; se continuar, use “📥 Importar ficha” em Meus personagens e preencha a prévia manualmente — você não fica travado.'; }); }
  }
  $('#loginError').textContent = (m === 'create' && !window.MesaCreator && false)
    ? 'O criador de personagem não carregou (arquivo creator-sound.js ausente ou desatualizado no servidor). Dê Ctrl+F5; se continuar, use “📥 Importar ficha” em Meus personagens e preencha a prévia manualmente — você não fica travado.'
    : '';
}
$('#entryAccount').onclick = () => setEntryMode('account');
$('#entrySignup').onclick = () => { accountSheetAction = null; replaceAccountCharId = null; selectedAccountCharId = null; setEntryMode('signup'); };
// 👥 Minhas fichas: mesma conta, várias fichas. A senha só vai para o
// servidor conferir (HTTPS/WS da mesa); nada fica salvo no aparelho.
function accountCredentials() {
  return { playerName: $('#playerName').value.trim(), password: $('#sheetPassword').value.trim() };
}
function showMyCharacters() {
  // Login conferido: abre a tela "Meus personagens" com as fichas da conta.
  $('#accountForm').hidden = true;
  $('#signupForm').hidden = true;
  $('#creatorForm').hidden = true;
  $('#newCharForm').hidden = true;
  $('#myCharactersScreen').hidden = false;
  $('#myCharactersGreeting').textContent =
    `Login de ${$('#playerName').value.trim()} conferido ✅ Suas fichas estão salvas nesta conta.`;
  renderAccountSheets();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
async function fetchAccountSheets() {
  const cred = accountCredentials();
  const status = $('#accountLoginStatus') || $('#accountSheetsStatus');
  if (!cred.playerName) { status.textContent = 'Digite seu nome de jogador primeiro.'; return null; }
  if (!cred.password) { status.textContent = 'Digite a senha da sua conta para ver seus personagens.'; return null; }
  status.textContent = 'Conferindo seu login…';
  try {
    const res = await fetch('/api/account/sheets', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(cred) });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || 'Nome ou senha não conferem.');
    accountSheetsCache = j.sheets || [];
    status.textContent = '';
    showMyCharacters();
    return accountSheetsCache;
  } catch (e) {
    status.textContent = e.message;
    $('#loginError').textContent = e.message;
    return null;
  }
}
async function downloadAccountSheet(charId) {
  try {
    const res = await fetch('/api/account/export-sheet', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...accountCredentials(), characterId: charId }) });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || 'Não consegui baixar essa ficha.');
    const blob = new Blob([JSON.stringify(j.data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = j.filename || 'ficha-mesa-rpg.json';
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('💾 Ficha baixada! Guarde o arquivo: ele restaura o personagem em “Importar ficha”.');
  } catch (e) { $('#accountSheetsStatus').textContent = e.message; }
}
function renderAccountSheets() {
  const list = $('#accountSheetsList');
  $('#accountNewCreateBtn').textContent = accountSheetsCache.length
    ? '➕ Criar outro personagem nesta conta' : '🧙 Criar personagem';
  $('#accountNewImportBtn').textContent = accountSheetsCache.length
    ? '📥 Importar outra ficha nesta conta' : '📥 Importar ficha';
  if (!accountSheetsCache.length) {
    $('#accountSheetsStatus').textContent = 'Conta pronta ✅ Agora importe sua ficha ou crie seu personagem pelos botões abaixo — ele fica vinculado a esta conta.';
    list.innerHTML = ''; return;
  }
  $('#accountSheetsStatus').textContent = accountSheetsCache.length === 1
    ? 'Você tem 1 personagem nesta conta. Toque em “Continuar com este” para entrar na mesa.'
    : `Você tem ${accountSheetsCache.length} personagens nesta conta. Escolha com qual quer continuar.`;
  list.innerHTML = accountSheetsCache.map((c) => `
    <div class="my-character-card">
      <img src="${esc(c.photo || GENERIC_ART)}" alt="Foto de ${esc(c.name)}"
        style="object-position:${c.photoFocus ? `${c.photoFocus.x}% ${c.photoFocus.y}%` : '50% 30%'}">
      <h4>${esc(c.name)}</h4>
      <p class="muted small">${esc([c.species, c.cls, c.subclass].filter(Boolean).join(' · '))}<br>
      Nível ${c.level} · ${c.xp} XP${c.petName ? `<br>🐾 ${esc(c.petName)}${c.petSpecies ? ` (${esc(c.petSpecies)})` : ''}${c.petLevel ? ` · nível ${c.petLevel}` : ''}` : ''}</p>
      <div class="row wrap">
        <button class="btn gold small" type="button" data-account-choose="${esc(c.id)}">▶ Continuar com este</button>
        <button class="btn dark small" type="button" data-account-download="${esc(c.id)}">💾 Baixar ficha</button>
        <button class="btn dark small" type="button" data-account-replace-create="${esc(c.id)}">✏️ Substituir criando</button>
        <button class="btn dark small" type="button" data-account-replace-import="${esc(c.id)}">📥 Substituir importando</button>
        <button class="btn dark small danger" type="button" data-account-delete="${esc(c.id)}">🗑️ Apagar esta ficha</button>
      </div>
    </div>`).join('');
  list.querySelectorAll('[data-account-choose]').forEach((b) => b.onclick = () => {
    selectedAccountCharId = b.dataset.accountChoose;
    accountSheetAction = null; replaceAccountCharId = null;
    $('#enterBtn').click(); // continua direto com o personagem escolhido
  });
  list.querySelectorAll('[data-account-download]').forEach((b) => b.onclick = () => downloadAccountSheet(b.dataset.accountDownload));
  list.querySelectorAll('[data-account-replace-create]').forEach((b) => b.onclick = () => startAccountSheet('create', b.dataset.accountReplaceCreate));
  list.querySelectorAll('[data-account-replace-import]').forEach((b) => b.onclick = () => startAccountSheet('import', b.dataset.accountReplaceImport));
  list.querySelectorAll('[data-account-delete]').forEach((b) => b.onclick = () => deleteAccountSheet(b.dataset.accountDelete));
}
async function startAccountSheet(entry, replaceId = null) {
  const sheets = accountSheetsCache.length ? accountSheetsCache : await fetchAccountSheets();
  if (!sheets) return;
  const { password } = accountCredentials();
  accountSheetAction = replaceId ? 'replace' : 'new';
  replaceAccountCharId = replaceId;
  selectedAccountCharId = null;
  if (entry === 'create') { $('#crPassword').value = password; $('#crPassword2').value = password; }
  else { $('#ncPassword').value = password; $('#ncPassword2').value = password; }
  setEntryMode(entry);
  const old = sheets.find((c) => c.id === replaceId);
  $('#loginError').textContent = replaceId
    ? `✏️ Você vai substituir a ficha de ${old?.name || 'seu personagem'} mantendo o mesmo login e senha. Monte/importe a ficha nova e toque em entrar — a ficha antiga só é trocada ao confirmar a entrada.`
    : '➕ Você vai criar uma ficha nova na sua conta atual, com o mesmo login e senha. Suas outras fichas continuam salvas.';
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
async function deleteAccountSheet(charId) {
  const c = accountSheetsCache.find((x) => x.id === charId);
  if (!c) return;
  if (!confirm(`Apagar a ficha de ${c.name} para sempre?\n\nSua conta e suas outras fichas continuam existindo. Isso não tem volta.`)) return;
  const typed = prompt(`Para confirmar, digite o nome exato do personagem:\n${c.name}`);
  if (typed === null) return;
  try {
    const res = await fetch('/api/account/delete-sheet', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...accountCredentials(), characterId: charId, confirmName: typed }) });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || 'Não consegui apagar essa ficha.');
    accountSheetsCache = j.sheets || [];
    if (selectedAccountCharId === charId) selectedAccountCharId = null;
    renderAccountSheets();
    toast(`🗑️ Ficha de ${j.deletedName} apagada. Sua conta continua ativa.`);
  } catch (e) { $('#accountSheetsStatus').textContent = e.message; }
}
async function createAccount() {
  const playerName = $('#playerName').value.trim();
  const pin = $('#signupPassword').value.trim();
  const status = $('#signupStatus');
  if (!playerName) { status.textContent = 'Digite seu nome de jogador primeiro (campo acima).'; return; }
  if (!validPasswordClient(pin)) { status.textContent = PASSWORD_HINT_CLIENT; return; }
  if (pin !== $('#signupPassword2').value.trim()) { status.textContent = 'As duas senhas não conferem. Digite a mesma senha nos dois campos.'; return; }
  status.textContent = 'Criando e salvando sua conta…';
  try {
    const res = await fetch('/api/account/create', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playerName, password: pin }) });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || 'Não consegui criar a conta.');
    $('#sheetPassword').value = pin;
    accountSheetsCache = j.sheets || [];
    selectedAccountCharId = null; accountSheetAction = null; replaceAccountCharId = null;
    entryMode = 'account';
    $('#entryAccount').classList.add('active'); $('#entrySignup').classList.remove('active'); $('#entryAccount').setAttribute('aria-pressed','true'); $('#entrySignup').setAttribute('aria-pressed','false');
    showMyCharacters();
    $('#accountSheetsStatus').textContent =
      'Conta criada e salva ✅ Agora importe sua ficha ou crie seu personagem — ele fica vinculado a esta conta, e da próxima vez o login recupera tudo sem reimportar.';
    toast('✨ Conta criada! Agora importe ou crie seu personagem.');
  } catch (e) { status.textContent = e.message; $('#loginError').textContent = e.message; }
}
$('#createAccountBtn').onclick = createAccount;
$('#accountSheetsBtn').onclick = fetchAccountSheets;
$('#myCharactersBackBtn').onclick = () => { selectedAccountCharId = null; setEntryMode('account'); };
$('#accountNewCreateBtn').onclick = () => startAccountSheet('create');
$('#accountNewImportBtn').onclick = () => startAccountSheet('import');
let importFileDataUrl = '';
$('#importFileBtn').onclick = () => $('#importFile').click();
$('#importFile').onchange = async (e) => {
  const file = e.target.files[0];
  importFileDataUrl = ''; restoredSheet = null;
  if (!file) return;
  if (/\.json$/i.test(file.name) || file.type === 'application/json') {
    try {
      const data = JSON.parse(await file.text());
      const character = data?.kind === 'character-sheet' ? data.character : null;
      if (!character?.name) throw new Error('não é ficha');
      restoredSheet = character;
      fillSheetPreview(character);
      if (data.playerName && !$('#playerName').value.trim()) $('#playerName').value = data.playerName;
      if (character.photo?.startsWith('data:image/')) {
        myPhoto = character.photo; myPhotoFocus = character.photoFocus || null;
        $('#loginPhotoPreview').src = myPhoto; $('#loginPhotoRemove').hidden = false;
      }
      $('#importStatus').textContent = `✅ Ficha de ${character.name} restaurada do arquivo (nível ${character.level || 1}, ${character.xp || 0} XP, foto e inventário inclusos). Confira a prévia, digite a senha da sua conta abaixo e entre — se a conta já existir, a senha precisa conferir com ela.`;
      toast('💾 Ficha restaurada do arquivo salvo!');
    } catch { $('#importStatus').textContent = 'Esse JSON não é uma ficha salva pela mesa. Escolha o arquivo baixado em “Salvar minha ficha no computador”.'; }
    e.target.value = ''; return;
  }
  if (file.size > 5 * 1024 * 1024) { $('#importStatus').textContent = 'Arquivo grande demais: limite de 5 MB por ficha.'; e.target.value = ''; return; }
  const reader = new FileReader();
  reader.onload = () => {
    importFileDataUrl = String(reader.result || '');
    $('#importStatus').textContent = `Arquivo pronto: ${file.name}. Agora toque em “Ler ficha com a IA”.`;
  };
  reader.onerror = () => { $('#importStatus').textContent = 'Não consegui ler esse arquivo. Tente outro PDF/imagem ou cole o texto.'; };
  reader.readAsDataURL(file);
};
const APPEARANCE_KEYS = ['age', 'height', 'weight', 'eyes', 'hair', 'skin', 'build', 'marks'];
const APPEARANCE_LABELS = { age: 'Idade', height: 'Altura', weight: 'Peso', eyes: 'Olhos',
  hair: 'Cabelo', skin: 'Pele', build: 'Porte', marks: 'Marcas' };
function appearanceLine(c) {
  const a = c?.appearance || {};
  return APPEARANCE_KEYS.filter((k) => a[k]).map((k) => `${APPEARANCE_LABELS[k]}: ${a[k]}`).join(' · ');
}
const inventoryLine = (x) => [x.name, `qtd ${x.qty || 1}`,
  x.weight ? `${x.weight} lb` : '', x.notes || '', x.attuned ? 'sintonizado' : (x.magic ? 'mágico' : '')]
  .filter(Boolean).join(' | ');
const attackLine = (a) => [a.name, a.hit || '', a.damage || '', a.notes || ''].filter(Boolean).join(' | ');
const spellDetailLine = (x) => [x.name, x.source || '', x.saveAtk || '', x.time || '',
  x.range || '', x.components || '', x.duration || '', x.page || '', x.notes || ''].join(' | ').replace(/\s*\|\s*$/g, '');
function fillSheetPreview(c) {
  const set = (id, v) => { const el = $(id); if (el && v !== undefined && v !== null && v !== '') el.value = v; };
  set('#ncName', c.name); set('#ncSpecies', c.species); set('#ncCls', c.cls);
  set('#ncSubclass', c.subclass); set('#ncLevel', c.level); set('#ncHp', c.maxHp ?? c.hp);
  set('#ncAc', c.ac); set('#ncInit', c.init); set('#ncSpeed', c.speed);
  set('#ncAttackName', c.attack?.name); set('#ncAttackBonus', c.attack?.bonus);
  set('#ncAttackDice', c.attack?.dice); set('#ncDmgBonus', c.attack?.dmgBonus);
  for (const k of ['FOR','DES','CON','INT','SAB','CAR']) set('#ncAttr' + k, c.attrs?.[k]);
  set('#ncSkills', (c.skillsProficient || []).join(', '));
  set('#ncFeatures', (c.extraFeatures || []).map((f) => f.desc ? `${f.name} — ${f.desc}` : f.name).join('\n'));
  set('#ncSpells', (c.spells || []).join('\n'));
  set('#ncEquipment', (c.equipment || []).join('\n'));
  set('#ncBackground', c.background); set('#ncObjective', c.objective);
  set('#ncBackgroundName', c.backgroundName); set('#ncAlignment', c.alignment);
  set('#ncFaith', c.faith); set('#ncGender', c.gender); set('#ncSize', c.size);
  set('#ncTempHp', c.tempHp ?? 0);
  const heroic = $('#ncHeroicInspiration'); if (heroic) heroic.checked = !!c.heroicInspiration;
  set('#ncSavingThrows', (c.savingThrowsProficient || []).join(', '));
  set('#ncDefenses', (c.defenses || []).join('\n')); set('#ncSenses', (c.senses || []).join('\n'));
  set('#ncProfArmor', (c.proficiencies?.armor || []).join('\n'));
  set('#ncProfWeapons', (c.proficiencies?.weapons || []).join('\n'));
  set('#ncProfTools', (c.proficiencies?.tools || []).join('\n'));
  set('#ncProfLanguages', (c.proficiencies?.languages || []).join('\n'));
  set('#ncInventory', (c.inventory || []).map(inventoryLine).join('\n'));
  set('#ncCoinCp', c.coins?.cp ?? 0); set('#ncCoinSp', c.coins?.sp ?? 0);
  set('#ncCoinEp', c.coins?.ep ?? 0); set('#ncCoinGp', c.coins?.gp ?? c.gold ?? 15);
  set('#ncCoinPp', c.coins?.pp ?? 0);
  set('#ncAttacks', (c.attacks || []).map(attackLine).join('\n'));
  set('#ncSpellDetails', (c.spellDetails || []).map(spellDetailLine).join('\n'));
  set('#ncSpellClass', c.spellcasting?.class); set('#ncSpellAbility', c.spellcasting?.ability);
  set('#ncSpellDc', c.spellcasting?.saveDc); set('#ncSpellAtk', c.spellcasting?.attackBonus);
  set('#ncTraits', c.personality?.traits); set('#ncIdeals', c.personality?.ideals);
  set('#ncBonds', c.personality?.bonds); set('#ncFlaws', c.personality?.flaws);
  set('#ncAllies', c.allies); set('#ncNotes', c.notes);
  for (const k of APPEARANCE_KEYS) set('#ncApp-' + k, c.appearance?.[k]);
}
$('#importReadBtn').onclick = async () => {
  const text = $('#importText').value.trim();
  if (!text && !importFileDataUrl) { $('#importStatus').textContent = 'Escolha o PDF/imagem da ficha ou cole o texto dela primeiro.'; return; }
  $('#importStatus').textContent = '🤖 A IA está lendo a ficha inteira…';
  $('#importReadBtn').disabled = true;
  try {
    const res = await fetch('/api/import-sheet', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(importFileDataUrl ? { fileDataUrl: importFileDataUrl } : { text }) });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || 'Não consegui ler a ficha.');
    fillSheetPreview(j.character);
    $('#importStatus').textContent = `✅ ${j.note || 'Ficha lida!'} Confira a prévia abaixo, corrija o que quiser, crie sua senha e entre na mesa.`;
    toast('📥 Ficha importada para a prévia. Confira os campos!');
  } catch (err) {
    $('#importStatus').textContent = err.message + ' Você também pode preencher a prévia manualmente.';
  } finally { $('#importReadBtn').disabled = false; }
};

function toast(text) { const t = $('#toast'); t.textContent = text; t.hidden = false; setTimeout(() => t.hidden = true, 4200); }
window.addEventListener('mesa-pet-sound-error', (e) => {
  const file = e.detail?.file || 'sons/urso.mp3';
  toast(`🔇 Som do animal não carregou (${file} não encontrado no servidor). Confira no GitHub se a pasta sons está dentro de public/ — o caminho certo é public/${file}.`);
});
function send(obj) { if (ws?.readyState === 1) ws.send(JSON.stringify(obj)); }

$('#enterBtn').onclick = () => {
  // Desbloqueia o áudio dentro do toque (importante no iPhone).
  try { const u = new SpeechSynthesisUtterance(''); speechSynthesis.speak(u); } catch {}
  ensureCreatorSound().then(() => window.MesaSound?.start()); // Beta 1.0.18: som sob demanda, desbloqueia no toque
  const playerName = $('#playerName').value.trim();
  if (!playerName) { $('#loginError').textContent = 'Diga seu nome de jogador.'; return; }
  if (entryMode === 'signup') { createAccount(); return; }
  if ((entryMode === 'create' || entryMode === 'import') && !accountSheetAction) {
    // Personagem só depois da conta: criar conta ou fazer login primeiro.
    $('#loginError').textContent = 'Primeiro crie sua conta em “✨ Criar conta” (ou entre em “🔐 Já tenho conta”). Depois você importa ou cria o personagem vinculado a ela.';
    setEntryMode('signup');
    return;
  }
  if (entryMode === 'create') {
    // validate() devolve '' quando está tudo certo — nunca usar || aqui,
    // senão o sucesso vira "indisponível" (bug ao vivo do Bárbaro loriliro).
    if (!window.MesaCreator) {
      setEntryMode('import');
      $('#loginError').textContent = 'O criador de personagem não carregou (arquivo creator-sound.js ausente ou desatualizado no servidor). Abrimos “Importar ficha nova” para você não ficar travado: preencha a prévia manualmente ou importe o PDF, crie a senha e entre. Depois, quem hospeda deve subir o creator-sound.js novo em public/ e você dá Ctrl+F5.';
      return;
    }
    const problem = window.MesaCreator.validate();
    if (problem) { $('#loginError').textContent = problem; return; }
    const pin = $('#crPassword').value.trim();
    if (!validPasswordClient(pin)) { $('#loginError').textContent = PASSWORD_HINT_CLIENT; return; }
    if (pin !== $('#crPassword2').value.trim()) { $('#loginError').textContent = 'As duas senhas não conferem. Digite a mesma senha nos dois campos.'; return; }
  } else if (entryMode === 'import') {
    if (!$('#ncName').value.trim()) { $('#loginError').textContent = 'A ficha nova precisa de um nome (importe ou preencha a prévia).'; return; }
    const pin = $('#ncPassword').value.trim();
    if (!validPasswordClient(pin)) { $('#loginError').textContent = PASSWORD_HINT_CLIENT; return; }
    if (pin !== $('#ncPassword2').value.trim()) { $('#loginError').textContent = 'As duas senhas não conferem. Digite a mesma senha nos dois campos.'; return; }
  } else if (!$('#sheetPassword').value.trim()) {
    $('#loginError').textContent = 'Digite a senha da sua conta.';
    return;
  } else if (!selectedAccountCharId) {
    // Login primeiro: confere nome+senha e abre "Meus personagens" para
    // escolher/continuar — nunca entra numa ficha qualquer sem mostrar.
    fetchAccountSheets();
    return;
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => {
    const base = { playerName, photo: myPhoto || undefined, photoFocus: myPhotoFocus || undefined };
    if (entryMode === 'create') {
      base.accountPassword = $('#crPassword').value.trim();
      try { base.newCharacter = { ...window.MesaCreator.build(), photo: myPhoto, photoFocus: myPhotoFocus }; }
      catch { $('#loginError').textContent = 'Não consegui montar a ficha criada. Confira nome, espécie e classe, ou use “Importar ficha nova” e preencha a prévia manualmente.'; return; }
    } else if (entryMode === 'import') {
      const lines = (id) => $(id).value.split(/[\n;,]+/).map((x) => x.trim()).filter(Boolean);
      base.accountPassword = $('#ncPassword').value.trim();
      if (restoredSheet && $('#ncName').value.trim() === restoredSheet.name) {
        base.restoreSheet = true;
        base.newCharacter = { ...restoredSheet, photo: myPhoto || restoredSheet.photo,
          photoFocus: myPhotoFocus || restoredSheet.photoFocus };
      } else base.newCharacter = { name: $('#ncName').value, species: $('#ncSpecies').value,
        cls: $('#ncCls').value, subclass: $('#ncSubclass').value, level: +$('#ncLevel').value,
        hp: +$('#ncHp').value, maxHp: +$('#ncHp').value, ac: +$('#ncAc').value, init: +$('#ncInit').value,
        speed: +$('#ncSpeed').value,
        attack: { name: $('#ncAttackName').value, bonus: +$('#ncAttackBonus').value,
          dice: +$('#ncAttackDice').value, dmgBonus: +$('#ncDmgBonus').value },
        attrs: Object.fromEntries(['FOR','DES','CON','INT','SAB','CAR'].map((k) => [k, +$('#ncAttr'+k).value])),
        skillsProficient: lines('#ncSkills'),
        extraFeatures: lines('#ncFeatures').map((line) => {
          const [name, ...rest] = line.split(' — ');
          return { level: 1, name: name.trim(), desc: rest.join(' — ').trim() };
        }),
        spells: lines('#ncSpells'), equipment: lines('#ncEquipment'),
        backgroundName: $('#ncBackgroundName').value, alignment: $('#ncAlignment').value,
        faith: $('#ncFaith').value, gender: $('#ncGender').value, size: $('#ncSize').value,
        tempHp: +$('#ncTempHp').value, heroicInspiration: $('#ncHeroicInspiration').checked,
        savingThrowsProficient: lines('#ncSavingThrows'),
        defenses: lines('#ncDefenses'), senses: lines('#ncSenses'),
        proficiencies: { armor: lines('#ncProfArmor'), weapons: lines('#ncProfWeapons'),
          tools: lines('#ncProfTools'), languages: lines('#ncProfLanguages') },
        inventory: $('#ncInventory').value.split('\n').map((x) => x.trim()).filter(Boolean),
        coins: { cp: +$('#ncCoinCp').value, sp: +$('#ncCoinSp').value, ep: +$('#ncCoinEp').value,
          gp: +$('#ncCoinGp').value, pp: +$('#ncCoinPp').value },
        gold: +$('#ncCoinGp').value,
        attacks: $('#ncAttacks').value.split('\n').map((x) => x.trim()).filter(Boolean),
        spellDetails: $('#ncSpellDetails').value.split('\n').map((x) => x.trim()).filter(Boolean),
        spellcasting: { class: $('#ncSpellClass').value, ability: $('#ncSpellAbility').value,
          saveDc: $('#ncSpellDc').value === '' ? null : +$('#ncSpellDc').value,
          attackBonus: $('#ncSpellAtk').value === '' ? null : +$('#ncSpellAtk').value },
        personality: { traits: $('#ncTraits').value, ideals: $('#ncIdeals').value,
          bonds: $('#ncBonds').value, flaws: $('#ncFlaws').value },
        allies: $('#ncAllies').value, notes: $('#ncNotes').value,
        background: $('#ncBackground').value, objective: $('#ncObjective').value,
        appearance: Object.fromEntries(APPEARANCE_KEYS.map((k) => [k, $('#ncApp-' + k)?.value || ''])), photo: myPhoto, photoFocus: myPhotoFocus };
    } else {
      base.sheetPassword = $('#sheetPassword').value.trim();
      if (selectedAccountCharId) base.characterId = selectedAccountCharId;
      if (selectedAccountCharId) base.resumeSaga = true; // sala nova continua a conversa da ficha
    } // servidor acha a ficha pela conta (nome + senha)
    if (accountSheetAction && entryMode !== 'account') {
      base.existingAccount = true;
      if (accountSheetAction === 'replace' && replaceAccountCharId)
        base.replaceCharacterId = replaceAccountCharId;
    }
    pendingJoin = mode === 'create' ? { type:'create_room', ...base } : { type:'join_room', code: $('#roomCode').value.trim().toUpperCase(), ...base };
    send(pendingJoin);
  };
  ws.onmessage = (ev) => onMessage(JSON.parse(ev.data));
  ws.onclose = () => { if (!leavingRoom) toast('Conexão caiu. Recarregue a página para voltar à sala.'); };
};

// Confirmação em dois cliques no próprio botão (sem confirm() do
// navegador, que pode não aparecer/não navegar em alguns aparelhos):
// primeiro clique arma, segundo clique executa.
function armConfirmButton(b, armedText, fn) {
  if (b.dataset.armed === '1') { b.dataset.armed = ''; fn(); return; }
  const original = b.textContent;
  b.dataset.armed = '1'; b.textContent = armedText;
  toast('Toque de novo no mesmo botão para confirmar.');
  setTimeout(() => { if (b.dataset.armed === '1') { b.dataset.armed = ''; b.textContent = original; } }, 5000);
}
// Beta 1.0.12 (Gabriel: "quando a batalha começa, a tela vai
// automaticamente para a tela de combate"): troca para a aba Combate só
// na TRANSIÇÃO para um combate novo (id novo vindo do servidor) — render,
// turno e reforço no mesmo combate não puxam quem saiu da aba de propósito.
// Quem já está na aba Combate não é mexido; quem digita no chat do canto
// (visível em todas as abas) mantém foco e cursor; texto em outra caixa
// fica guardado na caixa, sem apagar nada.
function maybeAutoSwitchToCombat() {
  if (!me || !state) return;
  const combat = state.combat;
  const key = combat ? (combat.id
    || `${combat.kind}:${(combat.monsters || []).map((m) => m.id).join(',')}:${(combat.order || []).map((o) => o.label).join(',')}`)
    : null;
  if (!key) { lastCombatKeySeen = null; return; }
  if (key === lastCombatKeySeen) return;
  lastCombatKeySeen = key;
  const tab = document.querySelector('#tabs .tab[data-tab="combate"]');
  if (!tab || tab.classList.contains('active')) return;
  const active = document.activeElement;
  const typing = active && /INPUT|TEXTAREA|SELECT/.test(active.tagName) ? active : null;
  const sel = typing && 'selectionStart' in typing
    ? [typing.selectionStart, typing.selectionEnd] : null;
  tab.click();
  if (typing && typing.getClientRects().length) { // continua visível (chat do canto)
    typing.focus({ preventScroll: true });
    if (sel && 'setSelectionRange' in typing) {
      try { typing.setSelectionRange(sel[0], sel[1]); } catch {}
    }
  }
  toast('⚔️ Combate começou — aba Combate aberta.');
}
function onMessage(m) {
  if (m.type === 'login_confirm') {
    // Ficha antiga sem vínculo: só vincula se a pessoa confirmar que é dela.
    if (pendingJoin && confirm(`A senha confere com a ficha antiga de ${m.charName}.\n\nEssa ficha é sua, ${pendingJoin.playerName}?`)) {
      send({ ...pendingJoin, confirmBind: m.charId });
    } else {
      $('#loginError').textContent = 'Tudo bem — nenhuma ficha foi vinculada. Confira seu nome de jogador e senha, ou crie sua conta em “✨ Criar conta” e importe sua ficha.';
    }
    return;
  }
  if (m.type === 'account_sheets_choice') {
    accountSheetsCache = m.sheets || [];
    entryMode = 'account';
    showMyCharacters();
    $('#accountSheetsStatus').textContent = m.text;
    return;
  }
  if (m.type === 'error') { $('#loginError').textContent = m.text; toast(m.text);
    if (state?.phase === 'lobby') { startRequested = false; const b = $('#startBtn'); b.disabled = false; b.textContent = '▶ Começar narração para todos'; } }
  if (m.type === 'left_room') { finishLeaveRoom(m.text); return; }
  if (m.type === 'snapshot_restored') {
    lastCampaignSig = '';
    document.querySelector('#tabs .tab[data-tab="campanha"]')?.click();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    toast(m.text || '▶️ Save restaurado — a conversa continua na aba Jogo.');
    return;
  }
  if (m.type === 'resume_failed') {
    clearSession(); me = null;
    $('#loginScreen').hidden = false; $('#tableScreen').hidden = true;
    $('#loginError').textContent = m.text;
    toast(m.text);
    return;
  }
  if (m.type === 'joined') {
    leavingRoom = false;
    me = m;
    saveSession(m);
    $('#loginScreen').hidden = true; $('#tableScreen').hidden = false; // Beta 1.3: login/ficha -> direto na saga de Pedra Alta, sem tela de campanhas
    $('#roomCodeLabel').textContent = m.code;
    history.replaceState(null, '', `?sala=${m.code}`);
  }
  if (m.type === 'state') { state = m.state; maybeAutoSwitchToCombat(); scheduleRender(); }
  if (m.type === 'characters_export' || m.type === 'my_character_export') {
    const blob = new Blob([JSON.stringify(m.data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = m.filename || 'fichas-mesa-rpg.json';
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast(m.type === 'my_character_export'
      ? '💾 Sua ficha foi baixada! Para restaurar: tela inicial → Importar ficha → escolha esse JSON.'
      : '💾 Backup das fichas baixado! Guarde esse arquivo JSON.');
  }
  if (m.type === 'characters_imported') toast(`💾 ${m.count} ficha(s) restaurada(s) do backup!`);
  if (m.type === 'campaign_save_export') {
    const blob = new Blob([JSON.stringify(m.data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = m.filename || 'campanha-mesa-rpg.json';
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('💾 Save da campanha baixado! Guarde esse arquivo para continuar depois.');
  }
  if (m.type === 'image_regenerating') toast('🔄 Gerando outra imagem… aguarde, a atual continua no quadro.');
  if (m.type === 'image_regenerated') {
    [...generatedImageCache.keys()].filter((u) => u.includes(m.imageKey)).forEach((u) => generatedImageCache.delete(u));
    toast(m.ok ? '✅ Nova imagem gerada e guardada no quadro!' : `⚠️ ${m.error}`);
    if (state) render();
  }
  if (m.type === 'host_saves') { hostSaves = m; if (state) render(); }
  if (m.type === 'host_password_reset')
    alert(`🔐 Senha temporária da ficha de ${m.name}:\n\n${m.tempPassword}\n\nPasse para o dono da ficha. Ela aparece só agora, uma única vez.`);
  if (m.type === 'narration') { const wait = Math.max(0, (window.__diceRevealUntil || 0) - Date.now()); setTimeout(() => playNarration(m.narration), wait); }
  if (m.type === 'dice') animateDice(m.dice); // Beta 1.0.15: dado nunca espera a narração; ele vem primeiro
  if (m.type === 'clock' && state?.scene?.clock) { Object.assign(state.scene.clock, m.clock); renderAstroClock(); } // Beta 1.0.9: 1 min do jogo a cada 2s reais
  if (m.type === 'control') applyControl(m);
}

// ---------- Voz: Azure Speech (áudio do servidor) ou voz natural do aparelho ----------
// Volume da narração (Configurações de som, salvo no aparelho): vale para o
// áudio Azure e para a voz do aparelho, independente de ambiente/efeitos.
function narrationVolume() {
  const fromSound = window.MesaSound?.narrationVolume?.() ?? window.MesaSound?.settings?.narration;
  let value = Number(fromSound);
  if (!Number.isFinite(value)) {
    try { value = Number(JSON.parse(localStorage.getItem('mesaSound') || '{}').narration ?? 1); }
    catch { value = 1; }
  }
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 1));
}
function makeNarrationAudio(url) {
  const audio = new Audio(url);
  audio.volume = narrationVolume();
  return audio;
}
function applyNarrationVolume() { if (audioEl) audioEl.volume = narrationVolume(); }
window.addEventListener('mesa-narration-volume', applyNarrationVolume);
// Se o creator-sound.js não carregar, o slider da narração continua
// funcionando sozinho (mesma chave salva no aparelho).
if (!window.MesaSound) {
  const slider = $('#narrationVolume'), label = $('#narrationVolLabel');
  const paint = () => {
    const pct = Math.round(narrationVolume() * 100);
    if (slider) slider.value = pct;
    if (label) label.textContent = `(${pct}%)`;
  };
  if (slider) slider.oninput = () => {
    try {
      const saved = JSON.parse(localStorage.getItem('mesaSound') || '{}');
      saved.narration = Math.max(0, Math.min(1, slider.value / 100));
      localStorage.setItem('mesaSound', JSON.stringify(saved));
    } catch {}
    paint(); applyNarrationVolume();
  };
  paint();
}
// Fallback do aparelho com interpretação: Mestre, NPC feminina/masculina e
// monstro (goblin fino, ogro grosso, dragão grave) por voz do aparelho
// quando houver uma feminina/masculina distinta, senão por tom/ritmo.
const DEVICE_VOICE_PROFILES = {
  narrator: { pitch: 0.92, rate: 0.98 }, female: { pitch: 1.18, rate: 0.99 },
  male: { pitch: 0.82, rate: 0.97 },
  goblin: { pitch: 1.55, rate: 1.08 }, 'goblin-chief': { pitch: 1.38, rate: 1.04 },
  kobold: { pitch: 1.65, rate: 1.1 }, ogre: { pitch: 0.55, rate: 0.85 },
  dragon: { pitch: 0.45, rate: 0.78 }, orc: { pitch: 0.65, rate: 0.94 },
  troll: { pitch: 0.6, rate: 0.88 }, giant: { pitch: 0.5, rate: 0.84 },
  undead: { pitch: 0.6, rate: 0.82 }, elemental: { pitch: 0.7, rate: 0.88 },
  spirit: { pitch: 0.72, rate: 0.86 }, beast: { pitch: 0.62, rate: 0.94 },
  // Papagaio no aparelho: bem agudo e rápido, ritmo de repetição.
  parrot: { pitch: 1.9, rate: 1.18 },
};
function bestDeviceVoice(kind = 'narrator') {
  const voices = speechSynthesis.getVoices().filter((v) => v.lang.toLowerCase().startsWith('pt'));
  const quality = (v) => /natural|neural|enhanced|premium|online|google/i.test(v.name) ? 2 : /compact|basic/i.test(v.name) ? 0 : 1;
  const female = /francisca|luciana|maria|fernanda|camila|vit[óo]ria|brenda|elza|giovanna|leila|let[íi]cia|manuela|thalita|yara|female|feminina|mulher/i;
  const male = /antonio|ant[ôo]nio|julio|j[úu]lio|daniel|ricardo|felipe|donato|fabio|f[áa]bio|humberto|nicolau|valerio|val[ée]rio|male|masculina|homem/i;
  const wanted = kind === 'female' ? female : kind === 'male' || kind === 'monster' ? male : null;
  const distinct = wanted ? voices.filter((v) => wanted.test(v.name)).sort((a, b) => quality(b) - quality(a))[0] : null;
  const voice = distinct || voices.sort((a, b) => quality(b) - quality(a))[0] || null;
  return { voice, distinct: !!distinct };
}
function speakDevice(text, onDone, segments = null) {
  const cleanPhrase = (value) => String(value || '')
    .replace(/\[\s*voz\s*:[^\]]{1,40}\]\s*/gi, '')
    .replace(/PV/g, 'pontos de vida').replace(/CA/g, 'classe de armadura')
    .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\uFE0F\u200D\u20E3\u2600-\u27BF\u2B00-\u2BFF]/gu, '') // Beta 1.0.11: voz do aparelho também não lê emojis
    .replace(/\s+([.,;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
  const splitPhrases = (value) => {
    const clean = cleanPhrase(value);
    return (clean.match(/[^.!?…]+[.!?…]+/g) || [clean]).map((p) => p.trim()).filter(Boolean);
  };
  const queue = Array.isArray(segments) && segments.length
    ? segments.flatMap((segment) => splitPhrases(segment.text)
        .map((phrase) => ({ text: phrase, voice: segment.voice || 'narrator', profile: segment.profile || segment.voice || 'narrator' })))
    : splitPhrases(text).map((phrase) => ({ text: phrase, voice: 'narrator', profile: 'narrator' }));
  const seq = ++deviceSpeechSeq;
  if (!queue.length) { speaking = false; onDone?.(); return; }
  speaking = true;
  let index = 0;
  // Uma frase por vez: volume e personagem são relidos a cada frase, então
  // mexer no slider durante a narração já vale na frase seguinte.
  const nextPhrase = () => {
    if (seq !== deviceSpeechSeq) return; // parou/interrompeu no meio
    if (index >= queue.length) { speaking = false; onDone?.(); return; }
    const item = queue[index];
    const profile = DEVICE_VOICE_PROFILES[item.profile] || DEVICE_VOICE_PROFILES.narrator;
    const { voice, distinct } = bestDeviceVoice(item.voice);
    const u = new SpeechSynthesisUtterance(item.text);
    u.lang = 'pt-BR'; u.rate = profile.rate; u.volume = narrationVolume();
    // Com voz feminina/masculina distinta no aparelho, o tom só realça;
    // sem ela, o tom faz a interpretação (Marta aguda, dragão grave...).
    u.pitch = distinct && item.voice === 'female' ? 1.05
      : distinct && item.voice === 'male' ? 0.88 : profile.pitch;
    if (voice) u.voice = voice;
    let advanced = false;
    const advance = () => {
      if (advanced || seq !== deviceSpeechSeq) return;
      advanced = true; index += 1; nextPhrase();
    };
    u.onend = advance; u.onerror = advance;
    try { speechSynthesis.speak(u); } catch { advance(); }
  };
  nextPhrase();
}
function stopVoice() { deviceSpeechSeq += 1; try { speechSynthesis.cancel(); } catch {} if (audioEl) { audioEl.pause(); audioEl = null; } speaking = false; window.MesaSound?.duck(false); }
// Fila de narração no aparelho: uma fala por vez, a próxima só quando a atual
// termina (fim do áudio/voz ou duração estimada vinda do servidor).
const narrationQueue = [];
const playedNarrationIds = new Set(); // mesma narração nunca toca 2x (reenvio/reconexão)
let narrationPlaying = false, narrationTimer = null, currentNarration = null;
let playerSpeaking = false; // Beta 1.0.9: Mestre não interrompe o jogador falando no microfone
function pauseNarrationForPlayer() {
  playerSpeaking = true;
  try { speechSynthesis.pause(); } catch {}
  if (audioEl && !audioEl.paused) audioEl.pause();
  clearTimeout(narrationTimer); narrationTimer = null; // final não corta: timer segura
}
function resumeNarrationAfterPlayer() {
  playerSpeaking = false;
  setTimeout(() => {
    if (playerSpeaking) return;
    try { speechSynthesis.resume(); } catch {}
    if (audioEl && audioEl.paused && narrationPlaying) audioEl.play().catch(() => {});
    if (narrationPlaying && currentNarration) {
      clearTimeout(narrationTimer);
      narrationTimer = setTimeout(finishNarration,
        (currentNarration.durationMs || Math.max(3000, currentNarration.text.length * 80)) + 9000);
    } else playNextNarration();
  }, 900); // respiro depois que o jogador termina de falar
}
function playNarration(n, force = false) {
  if (!n) return;
  // Servidor manda texto já e áudio depois (mesmo id): funde no objeto atual
  // em vez de descartar — senão a voz Azure se perdia.
  if (!force && currentNarration?.id === n.id) { Object.assign(currentNarration, n); return; }
  if (!force && playedNarrationIds.has(n.id)) return;
  const queued = narrationQueue.find((x) => x.id === n.id);
  if (queued) { Object.assign(queued, n); return; }
  if (!force && n.id === currentNarrationId && narrationPlaying) return;
  narrationQueue.push(n);
  playNextNarration();
}
function narrationGateActive() {
  return narrationPlaying || narrationQueue.length > 0
    || !!(state?.narration?.endsAt && state.narration.endsAt > Date.now() && !state.narration.paused && (!state.narration.place || state.narration.place === 'geral' || state.narration.place === state.scene?.placeId));
}
function finishNarration() {
  clearTimeout(narrationTimer); narrationTimer = null;
  narrationPlaying = false;
  if (state) render(); // dado habilita só depois que o Mestre termina de falar
  // Beta 1.0.12 (achado jogando offline): se a voz terminou antes do
  // endsAt estimado pelo servidor, a trava continuava valendo no render e
  // nenhum estado novo chegava para reabilitar os botões — ficava travado
  // em "Aguarde o Mestre". Agenda um render para quando a trava expirar.
  const gateWait = (state?.narration?.endsAt || 0) - Date.now();
  if (gateWait > 0) setTimeout(() => { if (state && !narrationPlaying) render(); }, gateWait + 60);
  window.MesaSound?.duck(false); // ambiente volta ao volume normal
  playNextNarration();
}
function readPlayerActionsEnabled() {
  try { return localStorage.getItem('mesaReadPlayerActions') !== '0'; } catch { return true; }
}
function playNextNarration() {
  if (playerSpeaking) { setTimeout(playNextNarration, 600); return; } // espera o jogador terminar
  if (narrationPlaying || !narrationQueue.length) return;
  const n = narrationQueue.shift();
  if (n.kind === 'player-action' && !readPlayerActionsEnabled()) { playNextNarration(); return; }
  narrationPlaying = true;
  window.MesaSound?.duck(true); // ambiente abaixa para não cobrir a voz do Mestre
  currentNarrationId = n.id;
  currentNarration = n;
  playedNarrationIds.add(n.id);
  $('#narrationText').textContent = n.text;
  const dockN = document.getElementById('chatDockNarration'); if (dockN) dockN.textContent = n.text;
  const delay = Math.max(0, (n.startedAt || Date.now()) - Date.now());
  const maxMs = delay + (n.durationMs || Math.max(3000, n.text.length * 80)) + 9000; // Beta 1.0.9: narração não corta o final
  narrationTimer = setTimeout(finishNarration, maxMs); // rede de segurança
  setTimeout(() => {
    if (currentNarrationId !== n.id) return;
    if (state?.narration?.paused && state.narration.id === n.id) return;
    if (!n.audioUrl && !n.voiceError && state?.voice?.server) {
      // Áudio ainda sintetizando: espera um pouco pelo mesmo id antes de desistir.
      let waited = 0;
      const poll = setInterval(() => {
        waited += 250;
        if (currentNarrationId !== n.id) { clearInterval(poll); return; }
        if (n.audioUrl || n.voiceError || waited >= 4000) {
          clearInterval(poll);
          if (n.audioUrl) { stopVoice(); audioEl = makeNarrationAudio(n.audioUrl);
            audioEl.onended = finishNarration;
            audioEl.onerror = () => speakDevice(n.text, finishNarration, n.voiceSegments);
            audioEl.play().catch(() => speakDevice(n.text, finishNarration, n.voiceSegments)); }
          else speakDevice(n.text, finishNarration, n.voiceSegments);
        }
      }, 250);
    } else if (n.audioUrl) {
      stopVoice(); audioEl = makeNarrationAudio(n.audioUrl);
      audioEl.onended = finishNarration;
      audioEl.onerror = () => speakDevice(n.text, finishNarration, n.voiceSegments);
      audioEl.play().catch(() => speakDevice(n.text, finishNarration, n.voiceSegments));
    } else if (n.voiceError) { speakDevice(n.text, finishNarration, n.voiceSegments); } // voz do aparelho assume em silêncio, sem erro na tela
    else if (!state?.voice?.server) speakDevice(n.text, finishNarration, n.voiceSegments);
    // Com Azure, o áudio vem junto na narração; a fila do servidor segura a próxima.
  }, delay);
}
function skipCurrentNarration() {
  stopVoice();
  finishNarration();
}
function applyControl(m) {
  if (m.action === 'pause') { try { speechSynthesis.pause(); } catch {} audioEl?.pause(); toast('⏸ Narração pausada para todos.'); }
  if (m.action === 'resume') { try { speechSynthesis.resume(); } catch {} applyNarrationVolume(); audioEl?.play().catch(()=>{}); toast('▶ Narração continuando.'); }
  if (m.action === 'skip_narration') { skipCurrentNarration(); toast('⏭ Narração pulada.'); }
  if (m.action === 'interrupt_narration') { stopVoice(); narrationQueue.length = 0; narrationPlaying = false; clearTimeout(narrationTimer); toast('✋ Narração interrompida.'); }
  if (m.action === 'restart_narration' && m.narration) { stopVoice(); narrationPlaying = false; clearTimeout(narrationTimer); playNarration(m.narration, true); }
  if (m.action === 'restart_table') { stopVoice(); narrationQueue.length = 0; playedNarrationIds.clear(); narrationPlaying = false; clearTimeout(narrationTimer); toast('↺ Mesa reiniciada pelo anfitrião.'); }
}
async function testServerVoice() {
  toast('Testando a voz do servidor…');
  try {
    const r = await fetch('/api/voice/test', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: me.code, token: me.token }) });
    const j = await r.json();
    if (j.ok) { stopVoice(); audioEl = makeNarrationAudio(j.audioUrl); await audioEl.play();
      toast(`Vozes do servidor funcionando: Mestre ${j.voice}, NPC feminina ${j.voiceFemale || ''}, NPC/monstro ${j.voiceMaleNpc || ''}.`); }
    else toast(`Voz do servidor não falou: ${j.error}`);
  } catch { toast('Não consegui falar com o servidor da mesa para testar a voz.'); }
}
$('#testVoiceBtn').onclick = () => {
  if (state?.voice?.server && isHost()) testServerVoice();
  else if (state?.voice?.server) toast('A voz do servidor está ligada e narra para todos quando a campanha começar. Só o anfitrião testa.');
  else speakDevice('Eu sou o Mestre. Marta cruza os braços. Na minha taverna, quem grita sou eu! Um goblin aponta a lança. Parado! Paga ou morre!', null, [
    { text: 'Eu sou o Mestre. Marta cruza os braços.', voice: 'narrator' },
    { text: 'Na minha taverna, quem grita sou eu!', voice: 'female', speaker: 'Marta' },
    { text: 'Um goblin aponta a lança.', voice: 'narrator' },
    { text: 'Parado! Paga ou morre!', voice: 'monster', profile: 'goblin' },
    { text: 'O papagaio Louro bate as asas.', voice: 'narrator' },
    { text: 'Paga ou morre! Paga ou morre!', voice: 'parrot', profile: 'parrot', speaker: 'Louro' },
  ]);
};

// ---------- Controles ----------
const isHost = () => state && me && state.hostId === me.playerId;
$('#readyBtn').onclick = () => { const p = state.players[me.playerId]; send({ type:'ready', ready: !p.ready }); };
$('#startBtn').onclick = () => { const b = $('#startBtn'); if (b.disabled || startRequested) return; startRequested = true; b.disabled = true; b.textContent = '⏳ Começando…'; send({ type:'start' }); };
$('#pauseBtn').onclick = () => send({ type: state?.narration?.paused ? 'resume' : 'pause' });
$('#restartNarrationBtn').onclick = () => send({ type:'restart_narration' });
$('#restartTableBtn').onclick = () => { if (confirm('Reiniciar a mesa para todos? A campanha volta ao começo.')) send({ type:'restart_table' }); };
$('#skipNarrationBtn').onclick = () => send({ type:'skip_narration' });
// Interromper e corrigir o Mestre: para a voz na hora (neste aparelho e,
// pelo servidor, em todos) e abre a caixa de correção.
let voiceChatDock = null; // Beta 1.0.11: microfone do chat do canto
function openChatDock() { const p=document.getElementById('chatDockPanel'); const t=document.getElementById('chatDockToggle'); if(p&&t){p.hidden=false;t.setAttribute('aria-expanded','true');} }
{
  const dockToggle = document.getElementById('chatDockToggle');
  const dockPanel = document.getElementById('chatDockPanel');
  const setDock = (open) => { if (!dockPanel || !dockToggle) return;
    dockPanel.hidden = !open;
    dockToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    dockToggle.setAttribute('aria-label', open ? 'Fechar chat e narração' : 'Abrir chat e narração do Mestre');
    if (open) document.getElementById('chatDockText')?.focus(); };
  if (dockToggle) dockToggle.onclick = () => setDock(dockPanel.hidden);
  const dockClose = document.getElementById('chatDockClose');
  if (dockClose) dockClose.onclick = () => setDock(false);
  const dockSendBtn = document.getElementById('chatDockSend');
  if (dockSendBtn) dockSendBtn.onclick = () => {
    const box = document.getElementById('chatDockText');
    voiceChatDock?.stop(); const t = box?.value.trim(); if (!t) { toast('Escreva ou fale sua ação primeiro.'); return; }
    send({ type: 'action', text: t }); box.value = '';
  };
  const dockText = document.getElementById('chatDockText');
  if (dockText) dockText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); dockSendBtn?.click(); }
  });
  const dockVoteBtn = document.getElementById('chatDockVote');
  if (dockVoteBtn) dockVoteBtn.onclick = () => send({ type: 'vote_pass_turn' });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dockPanel && !dockPanel.hidden) setDock(false);
  });
}
setInterval(() => { try { send({ type: 'ping' }); } catch {} }, 20000);
for (const id of ['votePassTurnBtn', 'votePassTurnBtnCombat']) {
  const vb = document.getElementById(id);
  if (vb) vb.onclick = () => send({ type: 'vote_pass_turn' });
}
$('#interruptBtn').onclick = () => {
  stopVoice(); narrationQueue.length = 0; narrationPlaying = false; clearTimeout(narrationTimer);
  send({ type:'interrupt_narration' });
  $('#correctBox').hidden = false;
  $('#correctText').focus();
};
$('#cancelCorrectionBtn').onclick = () => { $('#correctBox').hidden = true; };
$('#sendCorrectionBtn').onclick = () => {
  voiceCorrect?.stop();
  const t = $('#correctText').value.trim();
  if (!t) { toast('Escreva a correção para o Mestre.'); return; }
  send({ type:'correct_dm', text: t });
  $('#correctText').value = '';
  $('#correctBox').hidden = true;
  toast('✋ Correção enviada: o Mestre vai reconhecer, refazer e aprender.');
};

// ---------- Entrada por voz (microfone) ----------
// Reconhecimento de voz DO NAVEGADOR em pt-BR: a fala vira texto na caixa,
// o jogador revisa e envia. Nenhum áudio é gravado nem enviado ao servidor
// — só o texto final entra no jogo, igual a digitar.
const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
let activeRecognition = null;
// Diagnóstico claro do microfone: cada navegador/aparelho falha de um jeito
// (Safari/iPhone limitado, navegador dentro de app sem suporte, permissão
// negada, página sem HTTPS). A mesa diz EXATAMENTE o que fazer em cada caso,
// em vez de falhar em silêncio — e digitar (ou o microfone do teclado do
// celular) sempre funciona como alternativa.
const micUA = navigator.userAgent || '';
const micIsIOS = /iPhone|iPad|iPod/.test(micUA) || (/Macintosh/.test(micUA) && navigator.maxTouchPoints > 1);
const micIsSafari = /Safari/.test(micUA) && !/Chrome|Chromium|CriOS|Edg|OPR|FxiOS/.test(micUA);
const micInApp = /FBAN|FBAV|Instagram|WhatsApp|Line\/|MicroMessenger/.test(micUA);
function micHelpText() {
  if (!window.isSecureContext)
    return '🎤 O microfone só funciona em página segura (HTTPS). Abra a mesa pelo link oficial https:// e tente de novo — ou digite na caixa.';
  if (micInApp)
    return '🎤 Você abriu a mesa dentro de outro app, que não libera o microfone. Toque nos três pontinhos e escolha "Abrir no navegador" (Chrome ou Safari), ou digite na caixa.';
  if (!SpeechRecognitionCtor && micIsIOS)
    return '🎤 Neste iPhone/iPad o reconhecimento de voz da página não está disponível. Alternativa que funciona: toque na caixa de texto e use o 🎤 do teclado do iPhone para ditar — ou simplesmente digite.';
  if (!SpeechRecognitionCtor)
    return '🎤 Este navegador não suporta falar com o Mestre por voz. Use o Chrome ou o Edge (computador ou Android), ou digite na caixa acima.';
  if (micIsIOS)
    return '🎤 No iPhone: toque em Falar e permita o microfone quando o Safari perguntar. Se não perguntar, vá em Ajustes → Safari → Microfone → Permitir. Se ainda assim não transcrever, toque na caixa e dite pelo 🎤 do teclado.';
  return '🎤 Toque em Falar e permita o microfone quando o navegador perguntar. Se negou antes, clique no cadeado ao lado do endereço e libere o microfone deste site.';
}
function setupVoiceInput(btnId, textId, statusId, { autoSendCheckboxId = null, sendBtnId = null } = {}) {
  const btn = document.getElementById(btnId);
  const box = document.getElementById(textId);
  const status = document.getElementById(statusId);
  if (!btn || !box) return;
  const setStatus = (t) => { if (status) status.textContent = t; };
  if (!SpeechRecognitionCtor || !window.isSecureContext || micInApp) {
    // Botão continua clicável para EXPLICAR o problema (desabilitado em
    // silêncio era o "não está funcionando" sem pista nenhuma).
    btn.textContent = '🎤 Voz indisponível aqui';
    btn.title = 'Toque para ver como habilitar a voz neste aparelho';
    setStatus(micHelpText());
    btn.onclick = () => { setStatus(micHelpText()); toast(micHelpText()); box.focus(); };
    return { stop: () => {} };
  }
  let recognition = null;
  let listening = false;
  let wantListening = false; // usuário pediu para ouvir (Safari encerra sozinho)
  let baseText = '';
  let finalText = '';
  let lastError = '';
  const stop = () => { wantListening = false; try { recognition?.stop(); } catch {} };
  const startOnce = () => {
    recognition = new SpeechRecognitionCtor();
    recognition.lang = 'pt-BR';
    recognition.interimResults = true; // transcrição ao vivo, palavra por palavra
    // Safari/iPhone encerra com continuous=true sem transcrever nada:
    // nesses, sessões curtas reiniciadas automaticamente enquanto o
    // jogador não tocar em Parar.
    recognition.continuous = !(micIsIOS || micIsSafari);
    recognition.maxAlternatives = 1;
    recognition.onstart = () => {
      listening = true; activeRecognition = recognition; lastError = '';
      btn.classList.add('recording'); btn.textContent = '⏹️ Parar';
      setStatus('🎤 Ouvindo… fale agora. O texto aparece na caixa; toque em Parar e revise antes de enviar.');
      pauseNarrationForPlayer(); // Mestre pausa e espera o jogador, sem interromper nem captar a narração
    };
    recognition.onresult = (ev) => {
      let interim = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const transcript = ev.results[i][0].transcript;
        if (ev.results[i].isFinal) finalText += transcript.trim() + ' ';
        else interim += transcript;
      }
      box.value = (baseText + finalText + interim).replace(/\s+/g, ' ').trimStart();
    };
    recognition.onerror = (ev) => {
      lastError = ev.error || 'desconhecido';
      const messages = {
        'not-allowed': micIsIOS
          ? '🎤 Permissão do microfone negada no iPhone. Vá em Ajustes → Safari → Microfone → Permitir, volte e toque em Falar. Ou toque na caixa e dite pelo 🎤 do teclado.'
          : '🎤 Permissão do microfone negada. Clique no cadeado ao lado do endereço, libere o microfone deste site e toque em Falar de novo — ou digite na caixa.',
        'service-not-allowed': '🎤 O navegador bloqueou o reconhecimento de voz aqui. Libere o microfone nas configurações do site (cadeado ao lado do endereço) ou digite na caixa.',
        'audio-capture': '🎤 Nenhum microfone encontrado neste aparelho. Conecte um microfone, confira se outro app não está usando ele, ou digite na caixa.',
        'no-speech': '🎤 Não ouvi nada. Chegue mais perto do microfone, toque em Falar e tente de novo — ou digite na caixa.',
        'network': '🎤 O reconhecimento de voz precisa de internet e falhou agora. Confira a conexão, tente de novo ou digite na caixa.',
        'language-not-supported': '🎤 Este navegador não reconhece português aqui. Tente no Chrome/Edge, ou digite na caixa.',
        'aborted': '',
      };
      const msg = messages[ev.error] ?? `🎤 O microfone falhou (${ev.error || 'erro desconhecido'}). Tente de novo, use o Chrome/Edge, ou digite na caixa.`;
      if (msg) { setStatus(msg); toast(msg); }
      if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(ev.error)) wantListening = false;
    };
    recognition.onend = () => {
      const wasListening = listening || wantListening;
      listening = false;
      if (activeRecognition === recognition) activeRecognition = null;
      // Safari/iPhone: sessão curta acabou sozinha, mas o jogador ainda
      // quer falar — reinicia sem ele precisar tocar de novo.
      if (wantListening && !lastError) { try { startOnce(); return; } catch {} }
      wantListening = false;
      resumeNarrationAfterPlayer();
      btn.classList.remove('recording'); btn.textContent = '🎤 Falar';
      if (wasListening && !lastError) setStatus(box.value.trim()
        ? '🎤 Pronto! Revise o texto na caixa e toque em enviar.'
        : `🎤 Nada foi transcrito. ${micHelpText()}`);
      const autoSend = autoSendCheckboxId && document.getElementById(autoSendCheckboxId)?.checked;
      if (wasListening && autoSend && box.value.trim() && sendBtnId)
        document.getElementById(sendBtnId)?.click();
    };
    recognition.start();
  };
  btn.onclick = async () => {
    if (listening || wantListening) { stop(); return; }
    if (activeRecognition) { try { activeRecognition.stop(); } catch {} }
    // Permissão já negada antes: avisa o caminho exato sem nem tentar.
    try {
      const perm = await navigator.permissions?.query?.({ name: 'microphone' });
      if (perm?.state === 'denied') {
        const msg = micIsIOS
          ? '🎤 Microfone bloqueado para este site. No iPhone: Ajustes → Safari → Microfone → Permitir. Ou toque na caixa e dite pelo 🎤 do teclado.'
          : '🎤 Microfone bloqueado para este site. Clique no cadeado ao lado do endereço, mude Microfone para "Permitir" e toque em Falar de novo.';
        setStatus(msg); toast(msg); return;
      }
    } catch {}
    baseText = box.value.trim() ? box.value.trim() + ' ' : '';
    finalText = ''; lastError = ''; wantListening = true;
    setStatus('🎤 Ligando o microfone… se o navegador perguntar, toque em Permitir.');
    try { startOnce(); }
    catch {
      wantListening = false;
      const msg = `🎤 Não consegui ligar o microfone agora. ${micHelpText()}`;
      setStatus(msg); toast(msg);
    }
  };
  return { stop: () => { if (listening || wantListening) stop(); } };
}
{
  const toggle = document.getElementById('readPlayerActionsToggle');
  if (toggle) {
    toggle.checked = readPlayerActionsEnabled();
    toggle.onchange = () => {
      try { localStorage.setItem('mesaReadPlayerActions', toggle.checked ? '1' : '0'); } catch {}
      toast(toggle.checked
        ? '🎙️ Narrador vai ler a frase escrita pelo jogador antes da reação.'
        : '🔇 Leitura da frase do jogador desligada neste aparelho.');
    };
  }
}
voiceChatDock = setupVoiceInput('chatDockMic', 'chatDockText', 'chatDockMicStatus',
  { autoSendCheckboxId: 'autoSendVoice', sendBtnId: 'chatDockSend' });
const voiceAsk = setupVoiceInput('micAskBtn', 'askText', 'micAskStatus');
const voiceCorrect = setupVoiceInput('micCorrectBtn', 'correctText', 'micCorrectStatus');
const voiceCombat = setupVoiceInput('micCombatBtn', 'combatActionText', 'micCombatStatus',
  { autoSendCheckboxId: 'autoSendVoice', sendBtnId: 'sendCombatActionBtn' });

$('#askBtn').onclick = () => { voiceAsk?.stop(); const t = $('#askText').value.trim(); if (!t) { toast('Escreva sua dúvida para o Mestre.'); return; } send({ type:'ask_dm', text: t }); $('#askText').value = ''; toast('🎓 Pergunta enviada ao Mestre…'); };
const sendCombatBtn = document.getElementById('sendCombatActionBtn');
let combatActorTab = 'personagem', combatActorTurnKey = '';
if (sendCombatBtn) sendCombatBtn.onclick = () => { voiceCombat?.stop(); let t = $('#combatActionText').value.trim(); if (!t) { toast('Escreva ou fale sua ação de combate primeiro.'); return; }
  const entry = state?.combat?.order[state.combat.idx];
  const myPet = state?.characters[me?.charId]?.pet;
  if (combatActorTab === 'pet' && myPet && entry?.kind !== 'pet' && !t.toLowerCase().includes(myPet.name.toLowerCase()))
    t = `${myPet.name}, ${t.charAt(0).toLowerCase()}${t.slice(1)}`;
  send({ type:'action', text: t }); $('#combatActionText').value = ''; };
// Sugestão/cartão nunca apaga texto já digitado sem aviso: confirma antes
// de substituir; cancelar mantém o texto do jogador intacto.
function fillActionBox(box, text) {
  if (!box) return;
  const current = box.value.trim();
  if (current && current !== String(text || '').trim()
      && !confirm('Você já escreveu uma ação. Substituir pelo texto sugerido?\n\nCancelar mantém o que você digitou.')) {
    box.focus(); return;
  }
  box.value = text; box.focus();
}
// Enter e Ctrl+Enter enviam; Shift+Enter quebra linha.
function wireEnterToSend(boxId, btnId) {
  const box = document.getElementById(boxId), btn = document.getElementById(btnId);
  if (!box || !btn) return;
  box.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing) return;
    ev.preventDefault();
    btn.click();
  });
}
wireEnterToSend('combatActionText', 'sendCombatActionBtn');
wireEnterToSend('askText', 'askBtn');
$('#copyInvite').onclick = async () => {
  const link = `${location.origin}${location.pathname}?sala=${me.code}`;
  try { await navigator.clipboard.writeText(`Entra na nossa mesa de RPG! Link: ${link} · Código da sala: ${me.code}`); toast('Convite copiado!'); }
  catch { toast(`Link: ${link} · Código: ${me.code}`); }
};
// 🚪 Sair da sala (Configurações): confirma, o servidor salva a ficha e
// confirma de volta; aí o cliente limpa a sessão e volta à tela inicial
// sem apagar personagem. Se a confirmação não vier, sai mesmo assim —
// a desconexão salva a ficha do mesmo jeito no servidor.
function finishLeaveRoom(message) {
  if (!leavingRoom && !me) return;
  clearTimeout(leaveRoomTimer); leaveRoomTimer = null;
  const code = me?.code || $('#roomCode')?.value.trim().toUpperCase() || '';
  leavingRoom = false;
  stopVoice(); narrationQueue.length = 0; playedNarrationIds.clear();
  narrationPlaying = false; currentNarration = null; currentNarrationId = null;
  clearTimeout(narrationTimer); narrationTimer = null;
  window.MesaSound?.stop?.();
  const socket = ws; ws = null;
  if (socket) { socket.onclose = null; socket.onmessage = null; try { socket.close(); } catch {} }
  clearSession();
  me = null; state = null; pendingJoin = null; hostSaves = null; lastCombatKeySeen = null;
  baltazarOpen = false; baltazarShopAt = null; renderBaltazarShop();
  selectedAccountCharId = null; accountSheetAction = null; replaceAccountCharId = null; accountSheetsCache = [];
  startRequested = false;
  expandedChars = null; charFilter = ''; editingSheetId = null; lastCampaignSig = '';
  document.querySelectorAll('input[type="password"]').forEach((input) => { input.value = ''; });
  document.querySelectorAll('.leave-room-btn').forEach((b) => {
    b.disabled = false;
    b.textContent = b.id === 'leaveRoomBtn' ? '🚪 Sair da sala e voltar à tela inicial' : '🚪 Sair da sala';
  });
  setEntryMode('account');
  if (code) { setMode('join'); $('#roomCode').value = code; }
  $('#loginScreen').hidden = false; $('#tableScreen').hidden = true;
  history.replaceState(null, '', code ? `?sala=${code}` : location.pathname);
  window.scrollTo({ top: 0, behavior: 'smooth' });
  toast(message || 'Você saiu da sala. Sua ficha ficou salva — volte quando quiser com seu login e senha.');
}
function leaveRoom(ev) {
  if (!me || leavingRoom) return;
  const btn = ev?.currentTarget;
  if (btn && btn.dataset.armed !== '1') {
    armConfirmButton(btn, '⚠️ Clique de novo para sair (ficha fica salva)', () => leaveRoom());
    return;
  }
  leavingRoom = true;
  document.querySelectorAll('.leave-room-btn').forEach((b) => { b.disabled = true; b.textContent = '⏳ Saindo…'; });
  stopVoice(); narrationQueue.length = 0; narrationPlaying = false; clearTimeout(narrationTimer);
  if (ws?.readyState === 1) {
    send({ type: 'leave_room' });
    leaveRoomTimer = setTimeout(() => finishLeaveRoom(), 2500); // sem confirmação, sai mesmo assim
  } else finishLeaveRoom();
}
document.querySelectorAll('.leave-room-btn').forEach((b) => b.onclick = (ev) => leaveRoom(ev));
// Beta 1.0.4: seções de Configurações recolhíveis com setinha
document.querySelectorAll('.config-section').forEach((h) => {
  const body = document.createElement('div');
  body.className = 'config-body'; body.hidden = true;
  let el = h.nextElementSibling;
  while (el && !el.classList.contains('config-section')) {
    const next = el.nextElementSibling; body.appendChild(el); el = next;
  }
  h.after(body);
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'config-toggle'; btn.textContent = '▸';
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-label', `Abrir ${h.textContent.trim()}`);
  h.appendChild(btn);
  h.classList.add('config-collapsible');
  const toggle = () => {
    body.hidden = !body.hidden;
    btn.textContent = body.hidden ? '▸' : '▾';
    btn.setAttribute('aria-expanded', String(!body.hidden));
  };
  btn.onclick = (e) => { e.stopPropagation(); toggle(); };
  h.onclick = toggle;
});
const mainTabs = [...document.querySelectorAll('#tabs .tab')];
mainTabs.forEach((b, i) => {
  b.onclick = () => {
    mainTabs.forEach((x) => { x.classList.toggle('active', x === b);
      if (x === b) x.setAttribute('aria-current', 'page'); else x.removeAttribute('aria-current'); });
    document.querySelectorAll('[data-panel]').forEach((p) => p.hidden = p.dataset.panel !== b.dataset.tab);
    hydrateLazyImages(document.querySelector(`[data-panel="${b.dataset.tab}"]`));
  };
  b.onkeydown = (e) => { // Beta 1.0.9: setas navegam entre abas
    if (!['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return;
    e.preventDefault();
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? mainTabs.length - 1
      : (i + (e.key === 'ArrowRight' ? 1 : -1) + mainTabs.length) % mainTabs.length;
    mainTabs[j].focus(); mainTabs[j].click();
  };
});
// Zoom do mapa-múndi: tocar amplia (rolável), tocar de novo volta.
const worldFigure = $('#worldMapFigure');
if (worldFigure) worldFigure.onclick = () => worldFigure.classList.toggle('zoomed');
$('#diceButtons').innerHTML = [4,5,6,7,8,9,10,12,20,100].map((s) => `<button class="btn gold" data-die="${s}">d${s}</button>`).join('');
document.querySelectorAll('[data-die]').forEach((b) => b.onclick = () => send({ type:'free_roll', sides: +b.dataset.die }));

let diceInterval = null, diceTimeout = null;
const diceQueue = [];
let diceAnimating = false;
function hideDice() {
  const ov = $('#diceOverlay');
  if (ov) ov.hidden = true;
  if (diceInterval) clearInterval(diceInterval);
  if (diceTimeout) clearTimeout(diceTimeout);
  diceInterval = diceTimeout = null;
}
hideDice();

function animateDice(dice) {
  if (!dice) return;
  diceQueue.push(dice);
  const queuedRevealMs = Math.max(250, Math.min(2500, Number(dice.revealMs) || 1050));
  const slotStart = Math.max(Date.now(), window.__diceQueueEndsAt || 0);
  window.__diceQueueEndsAt = slotStart + queuedRevealMs + 1350;
  window.__diceRevealUntil = Math.max(window.__diceRevealUntil || 0, slotStart + queuedRevealMs);
  if (diceAnimating) return;
  const next = () => {
    const current = diceQueue.shift();
    if (!current) { diceAnimating = false; return; }
    diceAnimating = true;
    const revealMs = Math.max(250, Math.min(2500, Number(current.revealMs) || 1050));
    window.__lastDiceAt = Date.now();
    window.__diceRevealUntil = Math.max(window.__diceRevealUntil || 0, Date.now() + revealMs);
    const ov = $('#diceOverlay'), shape = $('#diceShape');
    if (!ov || !shape) { diceAnimating = false; return; }
    hideDice();
    const enemy = current.actorKind === 'enemy';
    ov.hidden = false;
    ov.classList.toggle('enemy-dice', enemy);
    shape.classList.toggle('enemy', enemy);
    shape.setAttribute('aria-label', `${enemy ? 'Dado do inimigo' : 'Dado'}: ${current.result} em d${current.sides}`);
    $('#diceLabel').textContent = current.label || '';
    shape.classList.toggle('crit', current.sides === 20 && current.result === 20);
    window.MesaSound?.effect(current.sides === 20 && current.result === 20 ? 'crit' : current.sides === 20 && current.result === 1 ? 'fumble' : 'dice');
    shape.style.animation = 'none'; void shape.offsetWidth; shape.style.animation = '';
    const started = Date.now();
    const tickMs = Math.max(35, Math.floor(revealMs / 14));
    diceInterval = setInterval(() => {
      if (Date.now() - started >= revealMs) {
        clearInterval(diceInterval); diceInterval = null;
        shape.textContent = current.result; // número final grande e visível; vantagem detalhada vai no rótulo
        shape.classList.toggle('long-result', String(shape.textContent).length > 2);
        return;
      }
      shape.textContent = 1 + Math.floor(Math.random() * current.sides);
      shape.classList.remove('long-result');
    }, tickMs);
    try { navigator.vibrate?.(40); } catch {}
    diceTimeout = setTimeout(() => { hideDice(); next(); }, revealMs + 1350);
  };
  next();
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
  // Miniatura circular centrada no rosto detectado; retrato grande mostra a
  // imagem inteira (contain), sem precisar de foco.
  const focus = c.photoFocus && cls !== 'char-portrait'
    ? ` style="object-position:${c.photoFocus.x}% ${c.photoFocus.y}%"` : '';
  return `<img class="${cls}"${focus} src="${charArt(c)}" onerror="this.onerror=null;this.src='${fallback}'" alt="Retrato de ${esc(c.name)}">`;
}
// Imagem GERADA (Cloudflare Workers AI ou Pollinations, sempre via servidor)
// nunca aparece sem validação: o rate limit da Pollinations devolve um
// placeholder (abelha pixel art "45 seconds... enter.pollinations.ai") com
// HTTP 200 — onerror não pega, e o servidor já recusa esses bytes. No
// cliente, a imagem nasce na arte LOCAL de reserva, pré-carrega fora da tela
// e só troca se carregar com tamanho/proporção plausíveis (retrato
// 1024x1024; cena 1280x720 ou quadrado grande da Cloudflare, recortado pelo
// CSS). Placeholder, erro ou demora: fica a reserva local, silenciosamente.
// Retrato oficial (Marta/Élio/goblin) e foto do jogador não passam por aqui:
// aparecem exatamente como estão, sem regenerar.
const generatedImageCache = new Map(); // url -> true (válida) | false (reserva)
const isGeneratedArt = (url) => /^\/api\/generated-image\//.test(String(url || ''))
  || /^https:\/\/image\.pollinations\.ai\//.test(String(url || ''));
function plausibleGeneratedImage(img, expectedRatio = 1) {
  const w = img?.naturalWidth || 0, h = img?.naturalHeight || 0;
  if (w < 900 || h < 500) return false; // placeholder de rate limit é menor
  const ratio = w / h;
  // Cena: 1280x720 da Pollinations ou quadrado grande (1024) da Cloudflare,
  // recortado pelo CSS. Retrato: quadrado.
  if (expectedRatio > 1.2) return ratio >= 0.95 && ratio <= expectedRatio * 1.2;
  return ratio >= expectedRatio * 0.75 && ratio <= expectedRatio * 1.33;
}
function artImgAttrs(art, fallback, expectedRatio = 1) {
  const fb = fallback || GENERIC_ART;
  if (!isGeneratedArt(art) || generatedImageCache.get(art) === true)
    return `src="${esc(art || fb)}" loading="lazy" decoding="async"`;
  return `src="${esc(fb)}" loading="lazy" decoding="async" data-generated-src="${esc(art)}" data-art-fallback="${esc(fb)}" data-art-ratio="${expectedRatio}"`;
}
function hydrateGeneratedImages() {
  document.querySelectorAll('img.pet-fallback-art').forEach((img) => {
    if (/\/api\/generated-image\/|image\.pollinations\.ai/.test(img.getAttribute('src') || ''))
      img.classList.remove('pet-fallback-art');
  });
  document.querySelectorAll('img[data-generated-src]').forEach((img) => {
    const url = img.dataset.generatedSrc;
    if (!url || img.dataset.hydrating) return;
    if (generatedImageCache.get(url) === true) { img.src = url; img.classList.remove('pet-fallback-art'); img.removeAttribute('data-generated-src'); return; }
    if (generatedImageCache.get(url) === false) { img.removeAttribute('data-generated-src'); return; }
    img.dataset.hydrating = '1';
    const ratio = Number(img.dataset.artRatio) || 1;
    const preload = new Image();
    const timer = setTimeout(() => {
      preload.onload = preload.onerror = null;
      generatedImageCache.set(url, false); // demorou: reserva local fica
    }, 20000);
    preload.onload = () => {
      clearTimeout(timer);
      const valid = plausibleGeneratedImage(preload, ratio);
      generatedImageCache.set(url, valid);
      if (!valid) return; // placeholder/rate limit: nunca entra na tela
      document.querySelectorAll('img[data-generated-src]').forEach((el) => {
        if (el.dataset.generatedSrc === url) { el.src = url; el.classList.remove('pet-fallback-art'); el.removeAttribute('data-generated-src'); }
      });
    };
    preload.onerror = () => { clearTimeout(timer); generatedImageCache.set(url, false); };
    preload.src = url;
  });
}
// Nome curto do cartão do topo (pill): primeira palavra SEM pontuação
// grudada — "Slash, o Cronista Errante" vira "Slash" (nunca "Slash,") e
// "O Destruidor de Éons" vira "Destruidor" (nunca só "O"). O nome completo
// continua no title do cartão e em todas as outras telas.
function shortCharName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  let i = 0;
  if (parts.length > 1 && /^(o|a|os|as)$/i.test(parts[0])) i = 1;
  return (parts[i] || '').replace(/[,.;:!?]+$/, '') || String(name || '');
}
function currentCharId() {
  if (!state) return null;
  // Vez autoritativa do servidor (Beta 1.0.9): exibição nunca troca a vez.
  if (state.turnCharId !== undefined && state.turnCharId !== null) return state.turnCharId;
  return state.combat ? state.combat.order[state.combat.idx]?.charId : state.turnOrder[state.turnIdx];
}

let lastClockHour = null;
let travelOpen = false;
let clockOpen = false; // Beta 1.0.4: relógio recolhível igual sino
let deathOverlayDismissedFor = null;
function renderAstroClock() {
  const box = $('#astroClock'); if (!box) return;
  const c = state?.scene?.clock;
  if (!c) { box.hidden = true; return; }
  box.hidden = false;
  if (lastClockHour !== null && c.hour !== lastClockHour) window.MesaSound?.effect('clock');
  lastClockHour = c.hour;
  const angle = ((c.minutes / 1440) * 360 - 90).toFixed(1);
  const zodiac = ['♈','♉','♊','♋','♌','♍','♎','♏','♐','♑','♒','♓']
    .map((z, i) => `<span class="astro-zodiac" style="transform:rotate(${i * 30}deg) translateY(-34px) rotate(${-i * 30}deg)">${z}</span>`).join('');
  const phaseClass = c.phase === 'noite' ? 'phase-night' : c.phase === 'pôr do sol' ? 'phase-sunset' : c.phase === 'tarde' ? 'phase-afternoon' : 'phase-morning';
  box.className = `astro-clock ${phaseClass} ${clockOpen ? 'open' : 'closed'}`;
  if (!clockOpen) {
    box.innerHTML = `<button type="button" id="astroClockToggle" class="astro-clock-toggle" aria-expanded="false" aria-label="Abrir relógio e clima (${esc(c.label)}, ${esc(c.phase)})" title="${esc(c.label)} · ${esc(c.phase)} — clique para abrir">${c.icon}<span class="astro-clock-time">${esc(c.label)}</span></button>`;
    document.getElementById('astroClockToggle').onclick = () => { clockOpen = true; renderAstroClock(); };
    return;
  }
  box.innerHTML = `<button type="button" id="astroClockToggle" class="astro-clock-close" aria-expanded="true" aria-label="Fechar relógio e clima" title="Clique para fechar">✕</button><div class="astro-dial ${c.isNight ? 'night' : 'day'}">${zodiac}
      <span class="astro-hand" style="transform:rotate(${angle}deg)">${c.icon}</span>
      <span class="astro-center">${c.isNight ? '🌙' : '☀️'}</span></div>
    <div class="astro-info"><strong>${esc(c.label)}</strong><span>${esc(c.dateLabel || `dia ${c.day}`)} · ${esc(c.phase)}</span>
    <span>${esc(c.moon)}${c.isNight ? ' · XP extra' : ''}</span>
    ${c.location ? `<span class="astro-location">📍 ${esc(c.location.exact || c.location.place)} — ${esc(c.location.city || '')}, ${esc(c.location.region)}${c.route ? ` · rota ${esc(c.route.from.place)} → ${esc(c.route.to.place)}: faltam ${c.route.remainingHours}h` : ''}</span>` : ''}
    ${c.festival ? `<span class="astro-festival">🎉 ${esc(c.festival.name)} em ${esc(c.festival.city)} (${esc(c.festival.region)})${c.festival.here ? ' — é aqui!' : ''}</span>` : ''}
    <button class="btn dark small astro-travel-btn" type="button" id="fastTravelBtn">🧭 Viagem rápida</button>
    ${travelOpen ? `<div class="fast-travel-list">${(c.travel || []).map((t) => {
      const hours = t.hours || 2; // Beta 1.0.15: mesmo tempo calculado pelo servidor
      return `<button class="btn small" type="button" data-fast-travel="${esc(t.destinationId || t.regionId)}" data-region="${esc(t.regionId)}" ${t.current ? 'disabled' : ''}>${t.current ? '📍' : '🧭'} ${esc(t.place)} (${esc(t.region)})${t.current ? ' — vocês estão aqui' : ` · ~${hours}h de estrada`}</button>`;
    }).join('') || '<span class="muted small">Nenhuma região descoberta ainda.</span>'}
    <span class="muted small">Só lugares liberados (região cinza no mapa não viaja). O tempo passa e a fome sobe na estrada.</span></div>` : ''}
    ${c.climate ? `<div class="weather-vintage"><strong>🌡️ ${esc(c.region || '')}</strong>
      <span>${esc(c.climate.weather)} · ${esc(c.climate.temp)}</span>
      <span class="weather-hours">${[0,3,6,9].map((h) => `${String((c.hour + h) % 24).padStart(2,'0')}h ${h === 0 ? c.icon : '🌤️'}`).join(' · ')}</span>
      <span class="muted small">Clima e fome afetam testes, não combates.</span></div>` : ''}</div>`;
  document.getElementById('fastTravelBtn')?.addEventListener('click', () => { travelOpen = !travelOpen; renderAstroClock(); });
  document.getElementById('astroClockToggle')?.addEventListener('click', () => { clockOpen = false; travelOpen = false; renderAstroClock(); });
  box.querySelectorAll('[data-fast-travel]').forEach((b) => b.onclick = () => {
    const t = (c.travel || []).find((x) => (x.destinationId || x.regionId) === b.dataset.fastTravel);
    const hours = t?.hours || 2; // Beta 1.0.16: tempo do servidor, sem recalcular
    const label = hours < 24 ? `${hours} horas` : `${hours / 24} dia(s)`;
    if (!confirm(`Viajar para ${t?.place} (${t?.region})? São ${label} de viagem (${Math.round(hours / 24 * 30)} segundos reais; 1 dia = 30s). A tela fica bloqueada no mapa durante a viagem.`)) return;
    travelOpen = false;
    send({ type: 'fast_travel', regionId: b.dataset.region || b.dataset.fastTravel, destinationId: t?.destinationId || '', force: !!b.dataset.force });
  });
}

// Beta 1.0.3: morreu nas 3 chances = perde o personagem. A tela avisa,
// oferece criar outro do zero (sair para Meus personagens) ou assistir.
function renderDeathOverlay() {
  const box = document.getElementById('deathOverlay'); if (!box) return;
  const myChar = state?.characters?.[state?.players?.[me?.playerId]?.charId];
  if (!myChar?.dead || deathOverlayDismissedFor === myChar.id) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = `<div class="death-card" role="alertdialog" aria-label="Seu personagem morreu">
    <h2 class="serif">💀 ${esc(myChar.name)} morreu</h2>
    <p>As 3 chances dos testes de morte acabaram. Não há mais o que fazer por ${esc(myChar.name)} — o personagem se foi, e o nome dele fica na história da saga.</p>
    <p>Crie um <strong>novo personagem do zero</strong> em 👥 Meus personagens e entre depois com ele. A saga continua esperando você.</p>
    <div class="row wrap">
      <button class="btn gold" type="button" id="deathNewCharBtn">🧙 Criar novo personagem</button>
      <button class="btn dark" type="button" id="deathWatchBtn">👀 Continuar assistindo</button>
    </div></div>`;
  document.getElementById('deathWatchBtn').onclick = () => {
    deathOverlayDismissedFor = myChar.id; box.hidden = true;
  };
  document.getElementById('deathNewCharBtn').onclick = (ev) => leaveRoom(ev);
}

// Viagem animada: tela bloqueada só no mapa, bolinha com a foto do
// personagem percorrendo a linha até o destino, tempo diminuindo.
let travelTick = null;
function renderTravelOverlay() {
  const box = document.getElementById('travelOverlay'); if (!box) return;
  const travel = state?.travel;
  const myCharId = state?.players?.[me?.playerId]?.charId;
  if (!travel || !travel.moverIds?.includes(myCharId)) {
    box.hidden = true;
    if (travelTick) { clearInterval(travelTick); travelTick = null; }
    return;
  }
  box.hidden = false;
  const draw = () => {
    const now = Date.now();
    const progress = Math.max(0, Math.min(1, (now - travel.startedAt) / travel.durationMs));
    const x = travel.from.x + (travel.to.x - travel.from.x) * progress;
    const y = travel.from.y + (travel.to.y - travel.from.y) * progress;
    const remainMs = Math.max(0, travel.endsAt - now);
    const remainGameH = Math.max(0, travel.gameHours * (1 - progress));
    const remainLabel = remainGameH >= 24 ? `${(remainGameH / 24).toFixed(1)} dia(s) de viagem`
      : `${Math.ceil(remainGameH)} hora(s) de viagem`;
    const leader = state.characters[travel.leaderId];
    const photo = leader?.photo || '';
    box.innerHTML = `<div class="travel-card" role="alertdialog" aria-label="Viajando">
      <h2 class="serif">🧭 Viajando para ${esc(travel.to.place)} (${esc(travel.to.region)})</h2>
      <p>${travel.gameHours >= 24 ? `São ${(travel.gameDays).toFixed(travel.gameDays % 1 ? 1 : 0)} dia(s) de viagem` : `São ${travel.gameHours} horas de viagem`} · faltam ${remainLabel} · ${Math.ceil(remainMs / 1000)}s reais (1 dia = 30 segundos). Tela bloqueada no mapa até chegar — ladrões ou bicho podem parar a estrada!</p>
      <div class="travel-map">
        <img src="/mapa-verkalis.jpg" alt="Mapa de Verkalis">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <line x1="${travel.from.x}" y1="${travel.from.y}" x2="${travel.to.x}" y2="${travel.to.y}" class="travel-line-bg"/>
          <line x1="${travel.from.x}" y1="${travel.from.y}" x2="${x}" y2="${y}" class="travel-line-done"/>
        </svg>
        <span class="travel-dot" style="left:${x}%;top:${y}%">${photo ? `<img src="${esc(photo)}" alt="">` : '🧭'}</span>
        <span class="travel-pin" style="left:${travel.from.x}%;top:${travel.from.y}%">📍</span>
        <span class="travel-pin" style="left:${travel.to.x}%;top:${travel.to.y}%">🏁</span>
      </div>
      <p class="muted small">De ${esc(travel.from.place)} (${esc(travel.from.region)}) até ${esc(travel.to.place)} · ${travel.moverIds.length} viajante(s) na party</p>
    </div>`;
    if (progress >= 1 && travelTick) { clearInterval(travelTick); travelTick = null; }
  };
  draw();
  if (!travelTick) travelTick = setInterval(draw, 250);
}

// Party na aba Personagem: solo sem party; convidar/expulsar jogador ou NPC.
function partyHtml(myPlayer) {
  const party = state?.story?.party;
  const myCharId = myPlayer?.charId;
  const present = Object.values(state?.characters || {}).filter((c) => c.present && c.id !== myCharId);
  const companions = state?.story?.companions || [];
  const isLeader = party && party.leaderId === myCharId;
  const memberNames = party ? party.memberIds.map((id) => state.characters[id]?.name || id).join(', ') : '';
  return `<section class="card party-box"><h3 class="collapsible-head">👥 Grupo (party)
    <button class="btn dark small collapse-toggle" type="button" data-party-toggle="1" aria-expanded="${partyOpen}">${partyOpen ? '▾ fechar' : '▸ abrir'}</button></h3>
    <div class="party-body" ${partyOpen ? '' : 'hidden'}>
    ${party ? `<p>Dono do grupo: <strong>${esc(state.characters[party.leaderId]?.name || '')}</strong> · Membros: ${esc(memberNames)}${party.npcIds?.length ? ` · NPCs: ${party.npcIds.map((id) => esc(companions.find((c) => c.id === id)?.short || id)).join(', ')}` : ''}. Quando o dono viaja, leva todos juntos.</p>`
      : '<p class="muted">Você está solo, sem party. Convide jogadores ou NPCs companheiros para viajar juntos.</p>'}
    <div class="row wrap">
      ${present.map((c) => party?.memberIds?.includes(c.id)
        ? (isLeader ? `<button class="btn small danger" type="button" data-party-kick="${esc(c.id)}">Expulsar ${esc(c.name)}</button>` : `<span class="muted small">${esc(c.name)} está no grupo</span>`)
        : `<button class="btn gold small" type="button" data-party-invite="${esc(c.id)}">Convidar ${esc(c.name)}</button>`).join('')}
      ${companions.map((c) => party?.npcIds?.includes(c.id)
        ? (isLeader ? `<button class="btn small danger" type="button" data-party-kick="${esc(c.id)}">Expulsar ${esc(c.short)} (NPC)</button>` : '')
        : `<button class="btn small" type="button" data-party-invite="${esc(c.id)}">Convidar ${esc(c.short)} (NPC)</button>`).join('')}
      ${party ? '<button class="btn dark small" type="button" data-party-leave="1">Sair do grupo</button>' : ''}
    </div>
    ${state?.story?.wanted ? `<div class="wanted-poster" role="alert"><strong>📜 PROCURADO</strong>
      ${state.story.wanted.photo ? `<img src="${esc(state.story.wanted.photo)}" alt="Foto de ${esc(state.story.wanted.name)}">` : ''}
      <span>${esc(state.story.wanted.name)} — ${esc(state.story.wanted.reason)}. Multa ${state.story.wanted.fine} po ou some no dia ${state.story.wanted.expiresDay}. Guardas/caçadores/ladrões de olho!</span>
      <button class="btn gold small" type="button" data-pay-fine="1">💰 Pagar multa e tirar o cartaz</button></div>` : ''}
    <h4>🏰 Guilda</h4>
    <div class="row wrap">
      <button class="btn small" type="button" data-guild-suggest="1">✍️ Sugerir nome da guilda</button>
      ${Object.keys(state?.story?.guildVote?.suggestions || {}).map((n) => `<button class="btn small" type="button" data-guild-vote="${esc(n)}">🗳️ Votar: ${esc(n)}</button>`).join('')}
    </div>
    ${state?.story?.guild ? `<p><strong>🏰 ${esc(state.story.guild.name)}</strong>${state.story.guild.memberIds?.includes(me?.charId) ? ' · ✅ <strong>Você está na guilda</strong>' : ''} · salário ${state.story.guild.salary} po/missão por membro · ouro e XP divididos igualmente.</p>
      <div class="guild-members">${(state.story.guild.memberIds || []).map((id) => { const mc = (state.characters || []).find((x) => x.id === id); return mc ? `<span class="guild-member" title="${esc(mc.name)}">${mc.photo ? `<img src="${esc(mc.photo)}" alt="">` : '<span class="guild-member-fallback">🧑</span>'}<small>${esc(mc.name.split(' ')[0])}</small></span>` : ''; }).join('')}</div>
      <p class="small"><strong>Jogadores presentes:</strong> ${present.map((c) => esc(c.name)).join(', ') || '—'}</p>
      <div class="row wrap">${present.filter((c) => !state.story.guild.memberIds?.includes(c.id)).map((c) => `<button class="btn gold small" type="button" data-guild-invite="${esc(c.id)}">🏰 Convidar ${esc(c.name)} p/ guilda (sino)</button>`).join('')}
      <button class="btn gold small" type="button" data-guild-mission="1">🏰 Missão da guilda</button></div>`
      : `<button class="btn gold small" type="button" data-guild-create="1">🏰 Formar guilda com quem está presente</button>`}
    </div></section>`;
}
document.addEventListener('click', (e) => {
  const plu = e.target.closest?.('[data-pet-level-up]');
  if (plu) { send({ type: 'pet_level_up', characterId: plu.dataset.petLevelUp }); return; }
  const inv = e.target.closest?.('[data-party-invite]');
  if (inv) { send({ type: 'party_invite', targetId: inv.dataset.partyInvite }); return; }
  const kick = e.target.closest?.('[data-party-kick]');
  if (kick) { send({ type: 'party_kick', targetId: kick.dataset.partyKick }); return; }
  if (e.target.closest?.('[data-party-leave]')) send({ type: 'party_leave' });
  if (e.target.closest?.('[data-guild-create]')) { const name = prompt('Nome da guilda (mínimo 2 letras, pelo menos 2 jogadores presentes):', 'Guilda dos Amigos'); if (name && name.trim().length >= 2) send({ type: 'guild_create', name: name.trim() }); else if (name) toast('Nome da guilda precisa de pelo menos 2 letras.'); }
  if (e.target.closest?.('[data-guild-mission]')) send({ type: 'guild_mission' });
  if (e.target.closest?.('[data-pay-fine]')) send({ type: 'pay_fine' });
  if (e.target.closest?.('[data-guild-suggest]')) { const name = prompt('Sugira um nome para a guilda (todos votam):'); if (name) send({ type: 'guild_suggest', name }); }
  const ga = e.target.closest?.('[data-guild-accept]'); if (ga) { send({ type: 'guild_invite_accept', notifId: ga.dataset.guildAccept }); return; }
  const gr = e.target.closest?.('[data-guild-refuse]'); if (gr) { send({ type: 'guild_invite_refuse', notifId: gr.dataset.guildRefuse }); return; }
  const gi = e.target.closest?.('[data-guild-invite]'); if (gi) { send({ type: 'guild_invite', targetId: gi.dataset.guildInvite }); return; }
  const gv = e.target.closest?.('[data-guild-vote]');
  if (gv) send({ type: 'guild_vote', name: gv.dataset.guildVote });
});

let renderQueued = false;
function scheduleRender() { // Beta 1.0.4: junta renders seguidos num só (performance)
  if (renderQueued) return; renderQueued = true;
  const wait = Math.max(0, (window.__diceRevealUntil || 0) - Date.now());
  const run = () => requestAnimationFrame(() => { renderQueued = false; render(); });
  if (wait > 0) setTimeout(run, wait); else run(); // PV/ação só aparecem depois do dado revelar
}

// Beta 1.0.9: render a cada estado NÃO apaga digitação/escolha do jogador.
// Guarda valores, checkboxes, radios, <details> abertos e foco da caixa e
// restaura depois de reconstruir (Configurações, Level Up, sala de espera).
function preserveBoxState(el, rebuild) {
  if (!el) return rebuild();
  const keyOf = (x) => x.id ? `#${x.id}`
    : x.dataset?.keepChar ? `keep:${x.dataset.keepChar}`
    : x.name ? `name:${x.name}:${x.value}` : '';
  const saved = new Map();
  el.querySelectorAll('input,textarea,select').forEach((x) => {
    const k = keyOf(x); if (!k) return;
    saved.set(k, { value: x.value, checked: x.checked });
  });
  const openDetails = new Set([...el.querySelectorAll('details[open]')]
    .map((d) => d.querySelector('summary')?.textContent?.trim()).filter(Boolean));
  const active = el.contains(document.activeElement) ? document.activeElement : null;
  const activeKey = active ? keyOf(active) : '';
  const sel = active && 'selectionStart' in active
    ? [active.selectionStart, active.selectionEnd] : null;
  rebuild();
  el.querySelectorAll('input,textarea,select').forEach((x) => {
    const v = saved.get(keyOf(x)); if (!v) return;
    if (x.type === 'checkbox' || x.type === 'radio') x.checked = v.checked;
    else if (x.value !== v.value) x.value = v.value;
  });
  el.querySelectorAll('details').forEach((d) => {
    if (openDetails.has(d.querySelector('summary')?.textContent?.trim())) d.open = true;
  });
  if (activeKey) {
    const again = [...el.querySelectorAll('input,textarea,select')]
      .find((x) => keyOf(x) === activeKey);
    if (again) { again.focus({ preventScroll: true });
      if (sel && 'setSelectionRange' in again) { try { again.setSelectionRange(sel[0], sel[1]); } catch {} } }
  }
}

function render() {
  renderNotifications(); renderBaltazarShop(); renderDeathOverlay(); renderTravelOverlay();
  const captureBox = document.getElementById('captureBox');
  if (captureBox) {
    const myChar = state?.characters?.[state?.players?.[me?.playerId]?.charId];
    const monsters = (state?.combat?.monsters || []).filter((m) => m.hp > 0);
    captureBox.hidden = !monsters.length;
    // Beta 1.0.12: a % do botão vem do servidor (captureChance, já com o
    // bônus de quem vai rolar) — é exatamente a chance da rolagem, sem "~".
    if (monsters.length) captureBox.innerHTML = `<strong>🔮 Capturar criatura</strong> <span class="muted small">Orbes de Vínculo: ${myChar?.captureBalls ?? 2} · quanto menos PV, maior a chance (com 1 PV é quase certo)</span>
      <div class="row wrap">${monsters.map((m) =>
        `<button class="btn dark small" type="button" data-capture="${esc(m.name)}">🔮 ${esc(m.name)} (${m.hp}/${m.maxHp} PV) — chance ${m.captureChance ?? '—'}%</button>`
      ).join('')}</div>`;
    captureBox.querySelectorAll('[data-capture]').forEach((b) => b.onclick = () => {
      const inCombat = !!state?.combat; const box = inCombat ? document.getElementById('combatActionText') : document.getElementById('chatDockText');
      if (box) { if (!inCombat) openChatDock(); box.value = `Capturar ${b.dataset.capture} com o Orbe de Vínculo`; box.focus(); }
    });
  }
  if (!state || !me) return;
  window.MesaSound?.observeState(state); // ambiente por cena + efeitos pelo registro
  renderAstroClock();
  const myPlayer = state.players[me.playerId];
  const myChar = state.characters[myPlayer?.charId];
  $('#meLabel').textContent = `${myPlayer?.name} (${myChar?.name})${isHost() ? ' · anfitrião' : ''}`;
  $('#objective').textContent = state.scene?.objective || '—';
  const checklistEl = $('#missionChecklist');
  if (checklistEl) checklistEl.textContent = (state.scene?.checklist || [])
    .map((x) => `${x.mark} ${x.title}`).join('  →  ');
  // Quadro de cena: imagem gerada pela IA do jogo (cache no servidor),
  // com fallback local se o serviço de imagem falhar/demorar.
  const sceneImg = $('#sceneImage');
  if (sceneImg && state.scene?.image && sceneImg.dataset.key !== `${state.scene.imageKey}|${state.scene.image}`) {
    sceneImg.dataset.key = `${state.scene.imageKey}|${state.scene.image}`;
    // Fallback local bonito aparece NA HORA; a imagem gerada pela IA só
    // entra quando terminar de carregar (pré-carregada fora da tela).
    // Se falhar ou demorar demais, fica o fallback — nunca imagem quebrada,
    // borrada ou trocando no meio da cena.
    // Beta 1.0.17: quadro mostra só personagens (decisão Gabriel) —
    // não pré-carrega imagem de cena escondida gastando banda/CPU.
    sceneImg.classList.remove('scene-loading');
  }
  if ($('#scenePlace')) $('#scenePlace').textContent = state.scene?.title || 'Cena atual';
  if ($('#sceneDesc')) $('#sceneDesc').textContent = state.scene?.description || state.scene?.text || '';
  // Qualquer NPC/criatura falando ou mencionado na narração atual toma o
  // quadro de cena com retrato e nome (oficial quando houver, gerado
  // detalhado quando não houver). Sem menção na próxima narração, o
  // servidor manda portraits vazio e a imagem normal da cena volta.
  // Beta 1.0.9 (Gabriel): sem cenas — quadro só com personagens.
  const scenePortraits = (state.scene?.portraits?.length ? state.scene.portraits
    : [...(state.scene?.presentPlayers || []).map((x) => ({ ...x, kind: 'player' })),
       ...(state.scene?.npcs || [])]);
  const portraitBox = $('#scenePortraits');
  if (portraitBox && sceneImg) {
    const showingPortraits = scenePortraits.length > 0;
    portraitBox.hidden = !showingPortraits;
    sceneImg.hidden = true; // sem imagem de cena, só personagens
    $('#sceneFigure')?.classList.toggle('has-npc-portrait', showingPortraits);
    portraitBox.innerHTML = showingPortraits ? scenePortraits.map((p) => `
      <figure class="scene-portrait kind-${esc(p.kind || 'npc')}${p.kind === 'pet' ? ' pet-portrait' : ''}">
        <img class="${p.kind === 'pet' && p.petFallback ? 'pet-fallback-art' : ''}" ${artImgAttrs(p.art, p.artFallback || '/cena-vila.jpg')} alt="${esc(p.alt || `Retrato de ${p.name}`)}"
          style="object-position:${p.artFocus?.x ?? 50}% ${p.artFocus?.y ?? (p.kind === 'pet' ? 42 : 18)}%"
          onerror="this.onerror=null;this.src='${esc(p.artFallback || '/cena-vila.jpg')}';${p.kind === 'pet' ? "this.classList.add('pet-fallback-art')" : ''}">
        <figcaption>
        ${isHost() && (p.kind === 'npc' || p.kind === 'creature') && p.id && !String(p.id).startsWith('player-') && !p.official && !p.manual && !(state.mission?.npcPhotos || []).includes(p.id) /* Beta 1.0.9: quem já tem foto oficial não mostra botão */
          ? `<button class="btn dark small" type="button" data-npc-photo="${esc(p.id)}" data-npc-name="${esc(p.name)}" title="Enviar a foto oficial deste NPC (enquadrada automaticamente; nunca regenerada por cima)">📷 Enviar foto oficial</button>` : ''}
        </figcaption>
      </figure>`).join('') : '';
  }
  const imgActions = $('#sceneImageActions');
  if (imgActions) {
    const myCharId = state.players[me.playerId]?.charId;
    const generated = [
      ...(scenePortraits.filter((x) => x.generated && x.imageKey
        && (isHost() || (x.kind === 'pet' && x.charId === myCharId)))
        .map((x) => ({ key: x.imageKey, name: x.name, ownPet: x.kind === 'pet' && x.charId === myCharId }))),
      ...(isHost() && state.scene?.imageGeneratedKey
        ? [{ key: state.scene.imageGeneratedKey, name: `cenário (${state.scene.title || 'cena'})` }] : []),
    ];
    imgActions.hidden = true; // Beta 1.0.9: sem botão de gerar imagens
    imgActions.innerHTML = '';
    portraitBox.querySelectorAll('[data-npc-photo]').forEach((b) => b.onclick = () =>
      pickNpcPhoto(b.dataset.npcPhoto, b.dataset.npcName));
    imgActions.querySelectorAll('[data-approve-image]').forEach((b) => b.onclick = () => {
      send({ type: 'approve_image', imageKey: b.dataset.approveImage });
      toast('✅ Imagem guardada: será reaproveitada sem gastar cota.');
    });
    imgActions.querySelectorAll('[data-regenerate-image]').forEach((b) => b.onclick = () => {
      if (!confirm('Gerar outra imagem no lugar desta? Isso usa a cota de imagens de novo. Se falhar, a atual continua guardada.')) return;
      b.disabled = true; b.textContent = '⏳ Gerando…';
      send({ type: 'regenerate_image', imageKey: b.dataset.regenerateImage });
      toast('🔄 Gerando outra imagem…');
    });
  }
  // Beta 1.0.13: "Na cena" sem duplicados — jogador uma vez só (vence o
  // chip com nome do jogador) e Pip/Pipo são a mesma pessoa.
  const sceneNpcs = (() => {
    const seen = new Set(), out = [];
    const keyOf = (p) => {
      const first = String(p.short || p.name || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[\s,]+/)[0];
      return first === 'pip' ? 'pipo' : first;
    };
    for (const p of [...(state.scene?.presentPlayers || []).map((x) => ({ ...x, isPlayer: true })),
      ...(state.scene?.npcs || [])]) {
      const key = keyOf(p);
      if (!key || seen.has(key)) continue;
      seen.add(key); out.push(p);
    }
    return out;
  })();
  const sceneNpcBox = $('#sceneNpcs');
  if (sceneNpcBox) {
    sceneNpcBox.hidden = !sceneNpcs.length;
    sceneNpcBox.innerHTML = sceneNpcs.length
      ? `<span class="scene-npcs-label">Na cena:</span>` + sceneNpcs.map((p) => `
        <span class="scene-npc-chip" title="${esc(p.name)}${p.role ? ` — ${esc(p.role)}` : ''}">
          <img ${artImgAttrs(p.art, p.artFallback || '/cena-vila.jpg')} alt="${esc(p.alt || `Retrato de ${p.name}`)}"
            style="object-position:${p.artFocus?.x ?? 50}% ${p.artFocus?.y ?? 18}%"
            onerror="this.onerror=null;this.src='${esc(p.artFallback || '/cena-vila.jpg')}'">
          <strong>${esc(p.short || p.name)}${p.isPlayer ? ` 🟢${p.playerName ? ` (${esc(p.playerName)})` : ''}` : ''}</strong>
        </span>`).join('')
      : '';
  }
  // Sugestões do Mestre são SÓ de quem está no turno agora: quem aguarda
  // não vê sugestão nenhuma (nem as do turno anterior de outro jogador,
  // ex.: flerte do Daichi aparecendo para o Slash no turno do Vayl). O
  // servidor já filtra por espectador; esta é a trava do cliente também.
  const suggestionsMine = state.phase !== 'lobby' && state.phase !== 'order'
    && currentCharId() === myPlayer?.charId;
  if ($('#sceneSuggestions')) {
    $('#sceneSuggestions').innerHTML = suggestionsMine
      ? (state.scene?.suggestions || []).map((s) =>
        `<button class="btn dark small" data-suggestion="${esc(s)}" type="button">💡 ${esc(s)}</button>`).join('')
      : '';
    document.querySelectorAll('[data-suggestion]').forEach((b) => b.onclick = () => {
      openChatDock(); fillActionBox(document.getElementById('chatDockText'), b.dataset.suggestion);
    });
  }
  if ($('#sceneSuggestionsLabel'))
    $('#sceneSuggestionsLabel').hidden = !suggestionsMine || !(state.scene?.suggestions?.length);
  // Mapa-múndi de Verkalis: marcador "vocês estão aqui", reinos com legenda
  // e planta interna da taverna quando o grupo está nela.
  if (state.scene?.map) {
    const map = state.scene.map, locs = map.locations || [];
    const worldImg = $('#worldMap');
    const mapPanelVisible = !document.querySelector('[data-panel="mapa"]')?.hidden;
    if (mapPanelVisible) hydrateLazyImages(document.querySelector('[data-panel="mapa"]'));
    if (worldImg && map.image && mapPanelVisible && !worldImg.src.endsWith(map.image)) worldImg.src = map.image;
    // Névoa de guerra: camada colorida só nas regiões descobertas
    const discovered = (map.regions || []).filter((r) => r.discovered);
    if (worldImg) {
      const mask = discovered.length
        ? discovered.map((r) => `radial-gradient(circle at ${r.x}% ${r.y}%, black 0 13%, transparent 21%)`).join(',')
        : 'radial-gradient(circle at 47% 73%, black 0 13%, transparent 21%)';
      worldImg.style.webkitMaskImage = mask; worldImg.style.maskImage = mask;
      worldImg.style.webkitMaskComposite = 'source-over'; worldImg.style.maskComposite = 'add';
    }
    if ($('#worldPins')) $('#worldPins').innerHTML = (map.regions || []).map((r) =>
      `<span class="world-pin ${r.discovered ? '' : 'undiscovered'}" style="left:${r.x}%;top:${r.y}%">${r.current ? '📍' : r.discovered ? '⭐' : '?'} ${esc(r.discovered ? r.name : '???')}</span>`).join('')
      + (state.baltazarMap?.visible ? `<span class="world-pin baltazar-pin" style="left:${(map.marker?.x || 47) + 4}%;top:${Math.max(4, (map.marker?.y || 73) - 8)}%" title="${esc(state.baltazarMap.label)}">🎒 Baltazar</span>` : '')
      + (map.missionMarker ? `<span class="world-pin" style="left:${map.missionMarker.x}%;top:${Math.max(4, map.missionMarker.y - 6)}%" title="${esc(map.missionMarker.label)}">🎯 missão</span>` : '')
      + (map.regions || []).filter((r) => r.discovered).map((r) => `<span class="world-pin weather-pin" style="left:${r.x + 3}%;top:${Math.max(3, r.y - 7)}%" title="Clima em ${esc(r.name)}">${/Unjatran|Barim|Mondor/.test(r.name) ? '❄️' : /Volkrannis/.test(r.name) ? '🌋' : /Alandor|Braham/.test(r.name) ? '☀️' : /Notória/.test(r.name) ? '🌫️' : '⛅'}</span>`).join('')
      + (state.story?.trail || []).map((p) => `<span class="world-pin trail-pin" style="left:${p.x}%;top:${p.y + 4}%" title="Pegadas da party: ${esc(p.place)} (${esc(p.region)}), dia ${p.day}">👣</span>`).join('');
    const marker = $('#worldMarker');
    if (marker && map.marker) {
      marker.style.left = map.marker.x + '%'; marker.style.top = map.marker.y + '%';
      marker.title = map.marker.label || 'Vocês estão aqui';
    }
    if ($('#worldMapCaption')) $('#worldMapCaption').textContent =
      map.caption || `${map.marker?.label || 'Pedra Alta'} · mundo de ${map.world || 'Verkalis'}`;
    const routeSvg = $('#worldRoute');
    if (routeSvg) routeSvg.innerHTML = map.route ? `
      <line x1="${map.route.from.x}" y1="${map.route.from.y}" x2="${map.route.to.x}" y2="${map.route.to.y}" class="world-route-bg"/>
      <line x1="${map.route.from.x}" y1="${map.route.from.y}" x2="${map.route.current?.x ?? map.marker.x}" y2="${map.route.current?.y ?? map.marker.y}" class="world-route-done"/>
      <circle cx="${map.route.from.x}" cy="${map.route.from.y}" r="1.1" class="world-route-dot"/>
      <circle cx="${map.route.to.x}" cy="${map.route.to.y}" r="1.3" class="world-route-dest"/>` : '';
    const lm = map.localMap;
    if ($('#localMapBox')) {
      $('#localMapBox').innerHTML = lm ? `<h4>📍 Mapa local — ${esc(lm.city)} (${esc(lm.type || 'lugar')})</h4>
        <div class="local-map">${(lm.points || []).map((pt) => `
          <button type="button" class="local-point ${pt.current ? 'current' : ''} ${pt.discovered === false ? 'dark' : ''}"
            style="left:${pt.x}%;top:${pt.y}%" ${lm.canTravel && !pt.current && pt.discovered !== false && (pt.reachable === undefined || pt.reachable) ? `data-local-travel="${esc(pt.id)}"` : 'disabled'}
            title="${esc(pt.exact)}${pt.npcs?.length ? ` · ${esc(pt.npcs.join(', '))}` : ''} — ${esc(pt.desc || '')}${pt.rumor ? ` Rumor: ${esc(pt.rumor)}` : ''}">
            ${esc(pt.icon || '📍')}<span>${esc(pt.title)}${pt.current ? ' — vocês estão aqui' : ''}</span></button>`).join('')}</div>
        <p class="muted small">${esc((lm.points || []).find((pt) => pt.current)?.desc || '')}${map.route ? ` Rota: ${esc(map.route.from.place)} → ${esc(map.route.to.place)} · ${map.route.elapsedHours}h decorridas, faltam ${map.route.remainingHours}h${map.route.cargo ? ` · carga: ${esc(map.route.cargo)}` : ''}.` : ''} Clique num ponto ligado/conhecido para andar até lá — sem teleporte entre cidades.</p>` : '';
      document.querySelectorAll('[data-local-travel]').forEach((b) => b.onclick = () =>
        send({ type: 'local_travel', placeId: b.dataset.localTravel }));
    }
    if ($('#worldRegions')) $('#worldRegions').innerHTML = (map.regions || []).map((r) =>
      `<details class="region-card ${r.current ? 'current' : ''} ${r.discovered ? '' : 'undiscovered'}" ${r.current ? 'open' : ''}>
        <summary>${r.current ? '📍' : r.discovered ? '⭐' : '🌫️'} <strong>${esc(r.discovered ? r.name : 'Região não descoberta')}</strong>${r.current ? ' — vocês estão aqui' : r.discovered ? ' — descoberta' : ' — cinza no mapa'}</summary>
        <p>${esc(r.desc)}</p></details>`).join('');
    if ($('#sceneMap')) $('#sceneMap').innerHTML =
      `<div class="map-legend">${locs.map((l) => `<span class="map-pin ${l.current ? 'current' : ''} ${l.discovered ? '' : 'undiscovered'}">${l.current ? '📍' : l.discovered ? '✓' : '?'} ${esc(l.discovered || l.current ? l.name : 'Local não descoberto')}</span>`).join('')}</div>`;
    // Mapa interno da dungeon: descoberto colorido, resto escuro (???).
    const dg = map.dungeon;
    if ($('#dungeonMapBox')) {
      $('#dungeonMapBox').hidden = !dg;
      if (dg) {
        const icons = { entrada: '🚪', corredor: '🕯️', armadilha: '⚠️', tesouro: '💰', puzzle: '🧩', monstros: '👹', chefe: '👑', desconhecido: '🌑' };
        $('#dungeonMapBox').innerHTML = `<h4>🗺️ Mapa da dungeon — cômodos escuros ainda não foram descobertos</h4>
          <div class="dungeon-map">${dg.rooms.map((r) => `
            <button type="button" class="dungeon-room ${r.discovered ? 'known' : 'dark'} ${r.current ? 'current' : ''}"
              style="left:${r.x}%;top:${r.y}%" ${r.reachable && !r.current ? `data-dungeon-move="${r.id}"` : 'disabled'}
              title="${esc(r.desc)}">${icons[r.kind] || '🌑'}<span>${esc(r.name)}${r.current ? ' 📍' : ''}</span></button>`).join('')}</div>
          <p class="muted small">${esc(dg.rooms.find((r) => r.current)?.desc || '')} Clique numa porta/corredor ligado ao cômodo atual para avançar — ou descreva a ação livremente na caixa de ação.</p>`;
        document.querySelectorAll('[data-dungeon-move]').forEach((b) => b.onclick = () =>
          send({ type: 'dungeon_move', roomId: b.dataset.dungeonMove }));
      }
    }
  }
  const camp = state.scene?.campaign;
  $('#sceneTitle').textContent = camp?.title || state.scene?.title || 'Mesa de RPG';
  if ($('#sceneIntro') && camp) $('#sceneIntro').textContent =
    `${camp.description} Objetivo: ${camp.objective} Recompensa: ${camp.reward}. Liberdade total — o Mestre improvisa com vocês.`;
  if ($('#mapIntro') && camp) $('#mapIntro').innerHTML =
    `Campanha <strong>${esc(camp.title)}</strong> em <strong>${esc(camp.place)}, ${esc(camp.region)}</strong>. Toque no mapa para ampliar.`;
  document.body.dataset.phase = state.phase || 'lobby';
  // Beta 1.3: depois do login/escolha da ficha, entra DIRETO na mesa e na
  // saga infinita de Pedra Alta. Não existe tela/grade de campanhas nem
  // capítulos futuros selecionáveis; em Configurações ficam só a missão
  // atual, o histórico de missões concluídas e os saves da saga.
  $('#tableScreen').hidden = false;
  if ($('#gameCampaignLine') && camp) $('#gameCampaignLine').textContent = `Campanha de D&D · ${camp.title}`;
  if ($('#gameCampaignDesc') && camp) $('#gameCampaignDesc').textContent = camp.description;
  const startRow = $('#gameStartRow');
  if (startRow) startRow.hidden = state.phase !== 'lobby';
  renderCampaignBox();
  $('#partyPills').innerHTML = Object.values(state.characters).filter((c) => c.present).map((c) =>
    `<span class="pill">${avatar(c)}<strong title="${esc(c.name)}">${esc(shortCharName(c.name))}</strong>
     <span class="hpbar"><i style="width:${Math.max(0, c.hp / c.maxHp * 100)}%"></i></span>${c.hp}/${c.maxHp} PV ${hungerBarHtml(c, true)} · Nv ${c.level} · ${c.xpInfo?.xp ?? c.xp ?? 0} XP${c.dead ? ' · 💀 MORTO' : c.hp <= 0 ? (c.stable ? ' · 🩹 estabilizado' : ' · 💀 caído') : ''}${c.canLevelUp ? ' · 📈 pode subir!' : ''}${c.conditions?.length ? ` · ⚠️ ${esc(c.conditions.join(', '))}` : ''}${c.nextTestBonus ? ` · ✨ +${c.nextTestBonus} no próximo teste` : ''}${c.pet ? ` · ${esc(c.pet.icon)} ${esc(c.pet.name)} ${c.pet.hp}/${c.pet.maxHp} PV${c.pet.hp <= 0 ? ' (inconsciente)' : ''}` : ''}</span>`) .join('')
    + (state.story?.companions || []).map((c) =>
      `<span class="pill" title="${esc(c.ability || '')}">🤝 <strong>${esc(c.short || c.name)}</strong> (aliado NPC)
       <span class="hpbar"><i style="width:${Math.max(0, c.hp / c.maxHp * 100)}%"></i></span>${c.hp}/${c.maxHp} PV · CA ${c.ac} · ${esc(c.attackName)} +${c.bonus}${c.hp <= 0 ? ' · 💤 inconsciente' : ''}</span>`).join('');
  $('#voiceBox').innerHTML = (state.voice?.azure
    ? `Vozes da mesa: Mestre <strong>Azure ${esc(state.voice.azureVoice)}</strong>, NPC feminina <strong>${esc(state.voice.azureVoiceFemale || 'pt-BR-FranciscaNeural')}</strong>, NPC masculino/monstro <strong>${esc(state.voice.azureVoiceMaleNpc || 'pt-BR-AntonioNeural')}</strong> com tom por criatura (goblin fino, ogro grosso, dragão grave), sincronizadas para todos.`
    : 'Voz do Mestre: <strong>voz natural do seu aparelho</strong> (reserva). As vozes Azure não responderam agora; a reserva do aparelho assume sem travar a mesa.')
    + (state.adultMode ? ' 🔞 <strong>Modo +18 ligado</strong> pelo anfitrião.' : '');
  $('#readyBtn').textContent = myPlayer?.ready ? '⏳ Não estou pronto' : '✅ Estou pronto';
  // Começar é uma vez só: some assim que a campanha sai da sala de espera.
  $('#startBtn').hidden = !isHost() || state.phase !== 'lobby';
  if (state.phase === 'lobby' && !startRequested) { $('#startBtn').disabled = false; $('#startBtn').textContent = '▶ Começar narração para todos'; }
  if (state.phase !== 'lobby') startRequested = false;
  $('#pauseBtn').textContent = state.narration?.paused ? '▶ Continuar narração' : '⏸ Pausar narração';
  for (const id of ['pauseBtn','restartNarrationBtn','restartTableBtn']) $('#'+id).disabled = !isHost();
  if (state.narration && state.narration.id !== currentNarrationId) $('#narrationText').textContent = state.narration.text;
  const dockEl = document.getElementById('chatDock');
  if (dockEl) {
    dockEl.hidden = !state || state.phase === 'lobby';
    const dn = document.getElementById('chatDockNarration');
    if (dn && state.narration?.text) dn.textContent = state.narration.text;
    const badge = document.getElementById('chatDockBadge');
    if (badge) badge.hidden = !document.getElementById('chatDockPanel')?.hidden;
  }

  const players = Object.values(state.players);
  preserveBoxState($('#lobbyBox'), () => { $('#lobbyBox').innerHTML = `<h3>🚪 Sala de espera — código <strong>${esc(state.code)}</strong></h3>` +
    players.map((p) => `<p>${p.connected ? '🟢' : '⚪'} <strong>${esc(p.name)}</strong> joga com ${esc(state.characters[p.charId]?.name || '?')}
      ${state.hostId === p.id ? '· anfitrião' : ''} · ${p.ready ? '✅ pronto' : '⏳ aguardando'}</p>`).join('') +
    adultModeHtml() +
    (isHost() ? hostConfigHtml() : ''); });
  const groqLink = $('#groqConsoleLink'); if (groqLink) groqLink.onclick = () => toast('Crie a chave grátis na Groq e cole na variável GROQ_API_KEY da hospedagem — nunca aqui na página.');
  const geminiLink = $('#geminiStudioLink'); if (geminiLink) geminiLink.onclick = () => toast('Crie a chave grátis no Google AI Studio e cole na variável GEMINI_API_KEY da hospedagem — nunca aqui na página nem no chat.');
  const testBtn = $('#testServerVoiceBtn'); if (testBtn) testBtn.onclick = testServerVoice;
  const adultBtn = $('#adultModeBtn');
  if (adultBtn) adultBtn.onclick = () => {
    const enabling = !state.adultMode;
    if (enabling && !confirm('Ligar o modo +18? Tom adulto de taverna, bebida, humor pesado, romance consensual apenas sugerido. O combate tem gore descritivo proporcional ao dado.\n\nLimite inegociável: violência sexual, estupro, coerção sexual e sexo sem consentimento NUNCA entram no jogo — nem no modo +18.')) return;
    send({ type: 'set_adult_mode', enabled: enabling });
  };

  // Ordem de jogada por d20: antes da narração todos rolam, maior começa;
  // a sequência fica visível e define os turnos da sessão.
  const orderBox = $('#orderBox');
  if (orderBox) {
    const or = state.orderRoll;
    const nameOf = (id) => state.characters[id]?.name || id;
    if (state.phase === 'order' && or) {
      orderBox.hidden = false;
      const iMustRoll = or.pending?.includes(myPlayer?.charId)
        && (or.rolls?.[myPlayer.charId]?.length || 0) < or.round;
      orderBox.innerHTML = `<h3>🎲 Ordem de jogada — todos rolam um d20${or.round > 1 ? ' (desempate!)' : ''}</h3>
        <p class="muted">Maior número joga primeiro; essa sequência define os turnos da sessão. Empate rerola entre os empatados.</p>` +
        Object.values(state.players).filter((p) => p.connected).map((p) => {
          const rolls = or.rolls?.[p.charId] || [];
          const waiting = or.pending?.includes(p.charId) && rolls.length < or.round;
          return `<p>${waiting ? '⏳' : '🎲'} <strong>${esc(nameOf(p.charId))}</strong> (${esc(p.name)}): ${rolls.length ? rolls.join(' → ') : 'ainda não rolou'}${waiting ? ' — aguardando rolar…' : ''}</p>`;
        }).join('') +
        (iMustRoll ? '<button class="btn gold" id="rollOrderBtn" type="button">🎲 Rolar meu d20 da ordem</button>' : '<p class="muted">Aguardando os outros rolarem…</p>');
      const rob = $('#rollOrderBtn');
      if (rob) rob.onclick = () => { rob.disabled = true; send({ type: 'roll_order' }); };
    } else if (or?.done && state.turnOrder?.length > 1) {
      orderBox.hidden = false;
      orderBox.innerHTML = `<h3>🎲 Ordem de jogada da sessão</h3><p>` +
        state.turnOrder.map((id, i) => `${i + 1}º <strong>${esc(nameOf(id))}</strong>${or.rolls?.[id]?.[0] ? ` (${or.rolls[id][0]})` : ''}`).join(' · ') +
        `</p><p class="muted">Os turnos seguem essa sequência fora de combate.</p>`;
    } else orderBox.hidden = true;
  }

  const curId = currentCharId(), cur = state.characters[curId];
  // Núcleos combate/história: quem não está na briga continua a história.
  const storyDuringCombat = !!state.combat && myPlayer?.charId
    && !(state.combat.participantIds || []).includes(myPlayer.charId)
    && !state.combat.order.some((o) => o.charId === myPlayer.charId && (o.kind === 'player' || o.kind === 'pet'));
  const myTurn = (curId === myPlayer?.charId || storyDuringCombat) && state.phase !== 'lobby' && state.phase !== 'order';
  $('#turnBanner').textContent = state.phase === 'lobby'
    ? '⏳ Sala de espera: marquem "Estou pronto" no topo. Quando todos estiverem prontos, o anfitrião começa e todos rolam o d20 da ordem aqui.'
    : state.phase === 'order'
    ? '🎲 Rolagem de ordem: cada jogador rola seu d20 — maior número começa e a sequência define os turnos da sessão.'
    : storyDuringCombat ? `📖 Você não está na briga, ${myChar.name} — continue a sua história normalmente.`
    : myTurn ? `🎯 Sua vez, ${myChar.name}! Você comanda só o seu personagem.`
    : `⏳ Aguardando o turno de ${cur?.name || state.combat?.order[state.combat.idx]?.label || '…'}.`;
  const narrationGate = narrationGateActive();
  const combatSend = document.getElementById('sendCombatActionBtn');
  if (combatSend) {
    combatSend.disabled = !myTurn || !!state.pendingTest || narrationGate;
    combatSend.textContent = narrationGate && myTurn ? '🎙️ Aguarde o Mestre terminar…' : 'Enviar ação de combate';
  }
  const combatBanner = document.getElementById('combatTurnBanner');
  if (combatBanner) combatBanner.textContent = state.combat
    ? (myTurn ? `🎯 Sua vez no combate, ${myChar.name}! Escolha um cartão do guia ou escreva/fale sua ação aqui embaixo.`
      : `⏳ Combate: aguardando o turno de ${cur?.name || state.combat.order[state.combat.idx]?.label || '…'}. Veja os inimigos e prepare sua ação.`)
    : '⚔️ Sem combate agora — quando a luta começar, tudo acontece nesta aba: inimigos, guia de habilidades, sua ação e o registro.';
  // Beta 1.0.9 (Gabriel): botão visível de votar para passar o turno.
  for (const id of ['votePassTurnBtn', 'votePassTurnBtnCombat']) {
    const vb = document.getElementById(id); if (!vb) continue;
    const v = state.passTurnVote || { votes: 0, total: 0, needed: 0, voted: false };
    vb.hidden = state.phase === 'lobby' || state.phase === 'order';
    vb.disabled = !!state.pendingTest;
    vb.setAttribute('aria-pressed', v.voted ? 'true' : 'false');
    vb.textContent = v.voted
      ? `🗳️ Você votou para passar (${v.votes}/${v.needed}) — clique para retirar`
      : `🗳️ Votar para passar o turno (${v.votes}/${v.needed} — passa quando todos votarem)`;
  }
  const dockTurn = document.getElementById('chatDockTurn');
  if (dockTurn) dockTurn.textContent = $('#turnBanner')?.textContent || '';
  const dockSend = document.getElementById('chatDockSend');
  if (dockSend) { dockSend.disabled = !myTurn || !!state.pendingTest || narrationGate;
    dockSend.textContent = narrationGate && myTurn ? '🎙️ Aguarde o Mestre…' : 'Enviar ação'; }
  const dockVote = document.getElementById('chatDockVote');
  if (dockVote) { const v = state.passTurnVote || { votes: 0, needed: 0, voted: false };
    dockVote.disabled = !!state.pendingTest;
    dockVote.setAttribute('aria-pressed', v.voted ? 'true' : 'false');
    dockVote.textContent = `🗳️ Votar passar turno (${v.votes}/${v.needed})`; }
  const dockPending = document.getElementById('chatDockPending');
  if (dockPending) {
    dockPending.innerHTML = state.pendingTest
      ? (state.pendingTest.charId === myPlayer.charId
        ? `<button class="btn gold small" id="chatDockRoll" type="button">🎲 Rolar d20 (${esc(state.pendingTest.skill)})</button>`
        : `<p class="muted small">Aguardando rolagem de ${esc(state.characters[state.pendingTest.charId]?.name || '…')}…</p>`)
      : '';
    const dr = document.getElementById('chatDockRoll');
    if (dr) dr.onclick = () => send({ type: 'roll_test' });
  }
  const combatNarr = document.getElementById('combatNarrationText');
  if (combatNarr && state.narration) combatNarr.textContent = '🎙️ ' + state.narration.text;

  $('#pendingTestBox').innerHTML = state.pendingTest ? `
    <p><strong>Teste pedido:</strong> ${esc(state.pendingTest.skill)} (${state.pendingTest.advantage ? 'VANTAGEM 2d20, fica o maior · ' : ''}d20 ${state.pendingTest.bonus >= 0 ? '+' : ''}${state.pendingTest.bonus}, precisa de ${state.pendingTest.dc}${state.pendingTest.petNote ? ` · ${esc(state.pendingTest.petNote)}` : ''})</p>
    ${state.pendingTest.charId === myPlayer.charId
      ? `<button class="btn gold" id="rollTestBtn" ${narrationPlaying ? 'disabled' : ''}>${narrationPlaying ? '🎙️ Aguarde o Mestre terminar…' : '🎲 Rolar d20'}</button>`
      : `<p class="muted">Aguardando ${esc(state.characters[state.pendingTest.charId]?.name)} rolar o dado…</p>`}` : '';
  const rb = $('#rollTestBtn'); if (rb) rb.onclick = () => send({ type:'roll_test' });
  const cpt = document.getElementById('combatPendingTestBox');
  if (cpt) {
    cpt.innerHTML = state.pendingTest ? `<p><strong>Teste pedido:</strong> ${esc(state.pendingTest.skill)} (${state.pendingTest.advantage ? 'VANTAGEM 2d20, fica o maior · ' : ''}d20 ${state.pendingTest.bonus >= 0 ? '+' : ''}${state.pendingTest.bonus}, precisa de ${state.pendingTest.dc}${state.pendingTest.petNote ? ` · ${esc(state.pendingTest.petNote)}` : ''})</p>${state.pendingTest.charId === myPlayer.charId ? `<button class="btn gold" id="rollTestBtnCombat" type="button" ${narrationPlaying ? 'disabled' : ''}>${narrationPlaying ? '🎙️ Aguarde o Mestre…' : '🎲 Rolar d20'}</button>` : `<p class="muted">Aguardando ${esc(state.characters[state.pendingTest.charId]?.name)} rolar…</p>`}` : '';
    const rbc = document.getElementById('rollTestBtnCombat'); if (rbc) rbc.onclick = () => send({ type:'roll_test' });
  }

  if (state.lastDmAnswer) $('#dmAnswerBox').innerHTML =
    `<p class="muted small">❓ ${esc(state.lastDmAnswer.playerName)} (${esc(state.lastDmAnswer.charName)}): ${esc(state.lastDmAnswer.question)}</p>
     <p>🎓 <strong>Mestre:</strong> ${esc(state.lastDmAnswer.answer)}</p>`;
  // Beta 1.0.12 (Gabriel): limpar chat de combate / Registro da mesa só
  // para o próprio jogador — cada registro esconde as linhas até o seq que
  // ELE limpou (state.logClear); o log da mesa e o contexto do Mestre não
  // são apagados, e os outros jogadores continuam vendo tudo.
  const logHtmlFor = (which) => {
    const cleared = Number(state.logClear?.[which]) || 0;
    const lines = state.log.filter((l) => (Number(l.seq) || 0) > cleared).slice(-60);
    return lines.length ? lines.map((l) => `<p>${esc(l.text)}</p>`).join('')
      : '<p class="muted small">🧹 Registro limpo para você. Novas mensagens aparecem aqui.</p>';
  };
  // Beta 1.0.9: quem rolou para ler o histórico não é puxado ao fim a cada estado.
  for (const [logEl, which] of [[$('#log'), 'table'], [$('#combatLog'), 'combat']]) {
    if (!logEl) continue;
    const logHtml = logHtmlFor(which);
    if (logEl.innerHTML === logHtml) continue;
    const nearEnd = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 80;
    const oldTop = logEl.scrollTop;
    logEl.innerHTML = logHtml;
    logEl.scrollTop = nearEnd ? logEl.scrollHeight : oldTop;
  }

  preserveBoxState($('#missionBox'), renderMissionBox);
  preserveBoxState($('#libraryBox'), renderLibraryBox);
  // Personagens: anfitrião vê a lista compacta de todas as fichas (setinha ▼
  // expande); jogador comum vê APENAS a própria ficha, completa e editável.
  const focusInside = (el) => el && el.contains(document.activeElement)
    && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
  if (!editingSheetId && !focusInside($('#charCards'))) renderCharList(myPlayer);
  const petBox = $('#petBox');
  if (petBox && !focusInside(petBox)) { petBox.innerHTML = myChar ? petHtml(myChar) : '<div class="card"><p class="muted">Entre com um personagem para ver o pet.</p></div>'; bindPetButtons(); }
  const invBox = $('#inventoryBox');
  if (invBox && !focusInside(invBox)) invBox.innerHTML = myChar ? inventoryHtml(myChar) : '<div class="card"><p class="muted">Entre com um personagem para ver o inventário.</p></div>';
  renderTargetSelector(myPlayer);
  renderCombat(myPlayer);
  renderCombatGuide(myPlayer);
  preserveBoxState(document.querySelector('[data-panel="levelup"]'), () => renderLevelCards(myPlayer));
  hydrateGeneratedImages(); // gerada só entra validada; placeholder fica na reserva
}
// ---------- Finalizar missão / próxima missão da saga ----------
function renderMissionBox() {
  const box = $('#missionBox'); if (!box || !state) return;
  const mission = state.mission || {};
  const host = isHost();
  const completed = mission.completedMissions || [];
  const seals = completed.length
    ? `<p class="muted small">🏆 Histórico da saga: ${completed.map((x) => `✅ ${esc(x.title)} — finalizada`).join(' · ')}</p>` : '';
  const social = mission.reputation
    ? `<p class="muted small">🏙️ Reputação em Pedra Alta: <strong>${esc(mission.reputation.label)}</strong> (placar ${mission.reputation.score})${(mission.relationships || []).length ? ` · 💞 ${mission.relationships.map((r) => `${esc(r.npcName)}: ${esc(r.stage)}`).join(' · ')}` : ''}</p>` : '';
  const sideHtml = (mission.activeSideMission
    ? `<p><strong>📌 Missão paralela ativa:</strong> ${esc(mission.activeSideMission.title)} — ${esc(mission.activeSideMission.objective)} <span class="muted small">(progresso: ${mission.activeSideMission.progress || 0} ação(ões) na missão)</span></p>
       ${host ? '<div class="row wrap"><button class="btn gold" id="finishSideBtn" type="button">📌 Concluir missão paralela</button><button class="btn" id="abandonSideBtn" type="button">↩️ Abandonar paralela (sem recompensa)</button></div>' : ''}`
    : (mission.sideMissions || []).length
      ? `<p class="muted small">📌 Missões paralelas dos conhecidos de Pedra Alta:</p><div class="row wrap">${mission.sideMissions.map((m) =>
          `<button class="btn dark small" type="button" data-side-mission="${esc(m.id)}" title="${esc(m.objective)}">📌 ${esc(m.title)} (${esc(m.npc)})</button>`).join('')}</div>` : '');
  const genHtml = mission.generatedMission ? `<p class="muted small">🎯 <strong>${esc(mission.generatedMission.title)}</strong> em ${esc(mission.generatedMission.place)} (${esc(mission.generatedMission.region)}): ${esc(mission.generatedMission.objective)}<br>
    👃 ${esc(mission.generatedMission.senses?.smell || '')} · 🔊 ${esc(mission.generatedMission.senses?.sound || '')} · 🌦️ ${esc(mission.generatedMission.senses?.weather || '')}<br>
    🧩 Puzzle: ${esc(mission.generatedMission.puzzle?.name || '')} (${esc(mission.generatedMission.puzzle?.skill || '')} CD ${mission.generatedMission.puzzle?.dc || ''}) · 🏆 ${esc(mission.generatedMission.reward?.item || '')}</p>` : '';
  const npcHtml = (mission.discoveredNpcs || []).length ? `<p class="muted small">🧑 Personagens descobertos na saga (imagem ajustável pelo anfitrião):</p>
    <div class="discovered-npcs">${mission.discoveredNpcs.map((n) => `<div class="discovered-npc">
      <img src="${esc(n.portrait?.artFallback || '/cena-vila.jpg')}" data-generated-src="${esc(n.portrait?.generated ? n.portrait.art : '')}" alt="Retrato de ${esc(n.name)}" onerror="this.onerror=null;this.src='${esc(n.portrait?.artFallback || '/cena-vila.jpg')}'">
      <div class="small"><strong>${esc(n.name)}</strong></div>
      ${host && n.portrait?.generated && n.portrait?.imageKey ? `<button class="btn dark small" type="button" data-regen-npc="${esc(n.portrait.imageKey)}">🔄 Gerar outra</button>` : ''}
    </div>`).join('')}</div>` : '';
  const wireSide = () => {
    box.querySelectorAll('[data-regen-npc]').forEach((b) => b.onclick = () => {
      if (confirm('Gerar outra imagem deste personagem? A atual só troca se a nova gerar de verdade; a boa guardada não se perde.'))
        send({ type: 'regenerate_image', imageKey: b.dataset.regenNpc });
    });
    box.querySelectorAll('img[data-generated-src]').forEach((img) => {
      const src = img.dataset.generatedSrc; if (!src) return;
      const pre = new Image();
      pre.onload = () => { if (pre.naturalWidth >= 500) img.src = src; };
      pre.src = src;
    });
    box.querySelectorAll('[data-side-mission]').forEach((b) => b.onclick = () => send({ type: 'accept_side_mission', sideMissionId: b.dataset.sideMission }));
    const finSide = $('#finishSideBtn');
    if (finSide) finSide.onclick = () => { if (confirm('Concluir a missão paralela? Recompensa, XP e reputação entram de verdade.')) send({ type: 'finish_side_mission' }); };
    const abSide = $('#abandonSideBtn');
    if (abSide) abSide.onclick = () => { if (confirm('Abandonar a missão paralela sem recompensa? Ela pode ser aceita de novo depois.')) send({ type: 'abandon_side_mission' }); };
  };
  if (mission.finished) {
    box.hidden = false;
    box.innerHTML = `<p><strong>✅ ${esc(mission.campaignTitle || state.scene.campaign.title)} — finalizada!</strong></p>
      ${social}${seals}${genHtml}${npcHtml}${sideHtml}
      ${host ? `<div class="row wrap">
        <button class="btn gold" id="nextMissionBtn" type="button">➡️ Próxima missão${mission.nextMission ? `: ${esc(mission.nextMission.title)}` : ''}</button>
        <button class="btn dark" id="replayCampaignBtn" type="button">🔁 Jogar novamente este capítulo</button>
        <button class="btn dark" id="finishSaveBtn" type="button">💾 Encerrar e salvar</button>
      </div>` : '<p class="muted small">O anfitrião clica em ➡️ Próxima missão quando o grupo decidir.</p>'}`;
    wireSide();
    const next = $('#nextMissionBtn');
    if (next) next.onclick = () => { if (confirm('Ir para a próxima missão da saga? Personagens, pets, reputação e memória continuam.')) { lastCampaignSig = ''; send({ type: 'next_mission' }); } };
    const replay = $('#replayCampaignBtn');
    if (replay) replay.onclick = () => { if (confirm('Jogar este capítulo de novo com os mesmos personagens? A história reinicia; fichas, nível, XP, pets e moedas ficam.')) { lastCampaignSig=''; send({ type:'choose_campaign', campaignId: mission.campaignId || state.scene.campaign.id, confirm:true }); } };
    const save = $('#finishSaveBtn');
    if (save) save.onclick = () => { hostSave('snapshot_create', { name: `Finalizada: ${mission.campaignTitle || ''}` }); toast('💾 Salvando o encerramento…'); };
    return;
  }
  if (mission.objectiveDone) {
    box.hidden = false;
    box.innerHTML = `<p><strong>🎯 Objetivo principal cumprido!</strong> <span class="muted small">Nada avança sozinho — quando o grupo decidir, finalize a missão para narrar o encerramento e creditar XP/recompensa.</span></p>
      ${social}${seals}${genHtml}${npcHtml}${sideHtml}
      ${host ? '<div class="row wrap"><button class="btn gold" id="finishMissionBtn" type="button">🏁 Finalizar missão</button></div>'
             : '<p class="muted small">O anfitrião pode clicar em “🏁 Finalizar missão”.</p>'}`;
    wireSide();
    const fin = $('#finishMissionBtn');
    if (fin) fin.onclick = () => { if (confirm('Finalizar a missão agora? O Mestre narra o encerramento e XP/recompensa entram nas fichas.')) send({ type:'finish_mission' }); };
    return;
  }
  box.hidden = !(seals || social || sideHtml);
  box.innerHTML = `${social}${seals}${genHtml}${npcHtml}${sideHtml}`;
  wireSide();
}
// ---------- Saga de Pedra Alta: missão atual + histórico + saves ----------
// Beta 1.3: nada de grade de campanhas/capítulos selecionáveis. Depois do
// login/ficha o grupo entra direto na saga infinita; aqui (Configurações)
// aparecem só a missão atual do grupo, continuar/próxima missão quando
// aplicável, o histórico de missões concluídas e os saves. Missões
// seguintes são geradas pela saga — capítulos futuros não são cards.
let lastCampaignSig = '';
function renderCampaignBox() {
  const box = $('#campaignBox'); if (!box || !state?.scene?.campaign) return;
  const current = state.scene.campaign, host = isHost();
  const mission = state.mission || {};
  const snaps = host ? (hostSaves?.snapshots || []) : [];
  const completed = mission.completedMissions || [];
  const completedIds = completed.map((x) => x.id || x.title).join(',');
  const sig = [current.id, state.phase, host, completedIds, mission.finished, mission.objectiveDone,
    mission.generatedMission?.id || '', snaps.map((x) => x.id + ':' + x.createdAt + ':' + (x.status || '')).join(',')].join('|');
  if (sig === lastCampaignSig) return; // não apaga o que o anfitrião está digitando
  lastCampaignSig = sig;
  const status = mission.finished
    ? '✅ Missão finalizada — a próxima nasce das consequências desta.'
    : mission.objectiveDone
      ? '🎯 Objetivo principal cumprido — finalize quando o grupo decidir.'
      : state.phase === 'lobby'
        ? '⏳ Aguardando todos ficarem prontos para começar/continuar.'
        : '▶️ Missão em andamento.';
  const actionHtml = host
    ? (mission.finished
      ? `<button class="btn gold" id="sagaNextMissionBtn" type="button">➡️ Próxima missão</button>`
      : mission.objectiveDone
        ? `<button class="btn gold" id="sagaFinishMissionBtn" type="button">🏁 Finalizar missão</button>`
        : `<button class="btn gold" id="sagaContinueBtn" type="button">▶️ Continuar missão</button>`)
    : `<button class="btn gold" id="sagaContinueBtn" type="button">▶️ Continuar missão</button>`;
  const historyHtml = completed.length
    ? `<h4>🏆 Histórico de missões concluídas</h4>
       <ul class="saga-history">${completed.map((x) => `<li>✅ ${esc(x.title)} — finalizada</li>`).join('')}</ul>`
    : '<p class="muted small">🏆 Nenhuma missão concluída ainda — a primeira é a dos goblins de Pedra Alta.</p>';
  const savedHtml = host ? `
    <h4>💾 Saves da saga</h4>
    <div class="row wrap">
      <input id="campaignSaveName" placeholder="Nome do save (opcional — ex.: antes da dungeon)" maxlength="80">
      <button class="btn gold" id="saveCampaignBtn" type="button">💾 Salvar campanha</button>
      <button class="btn dark" id="exportCampaignBtn" type="button">⬇️ Exportar save da campanha</button>
      <button class="btn dark" id="importCampaignBtn" type="button">📂 Importar save da campanha</button>
      <input id="importCampaignInput" type="file" accept="application/json,.json" hidden>
    </div>
    ${snaps.length ? snaps.map((x) => `
      <div class="save-row"><div class="save-info">
        <strong>${x.status === 'old-finished' ? '✅ ' : x.auto ? '⏳ ' : '💾 '}${esc(x.name)}</strong>
        <br><span class="muted small"><strong>${esc(x.statusLabel || (x.auto ? '⏳ Em andamento' : '💾 Save manual'))}</strong></span>
        <br><span class="muted small">${esc(x.campaignTitle)} · ${esc(x.region)} · cena “${esc(x.sceneTitle)}” ·
        ${new Date(x.createdAt).toLocaleString('pt-BR')} · ${x.characters} ficha(s)${x.turnCharName ? ` · turno de ${esc(x.turnCharName)}` : ''}
        ${x.discoveries ? ` · ${x.discoveries} descoberta(s)` : ''}</span>
        <br><span class="muted small">🎯 ${esc(x.objective)}</span></div>
        <div class="row wrap save-actions">
          <button class="btn gold small" type="button" data-snap-restore="${x.id}" data-name="${esc(x.name)}" data-status="${esc(x.status || '')}">${x.status === 'old-finished' ? '▶️ Revisitar save antigo' : '▶️ Continuar'}</button>
          <button class="btn dark small" type="button" data-snap-export="${x.id}">⬇️ Exportar</button>
          <button class="btn dark small danger" type="button" data-snap-delete="${x.id}" data-name="${esc(x.name)}">🗑️ Apagar</button>
        </div></div>`).join('')
      : '<p class="muted small">Nenhum save da saga ainda. Use “Salvar campanha” antes de sair.</p>'}`
    : `<p class="muted small">💾 O anfitrião pode salvar a saga e continuar depois de onde parou, mesmo em sala nova.</p>`;
  box.innerHTML = `<h3>📖 Saga infinita de Pedra Alta</h3>
    <p class="muted">Uma história só, contínua e sem teto de nível. Não há campanhas para escolher:
    a missão atual é a do grupo, e as seguintes são geradas das consequências, com os mesmos
    personagens, pets, reputação, relacionamentos e memória.</p>
    <div class="saga-current">
      <img src="${esc(current.cover)}" alt="Cena da missão atual: ${esc(current.title)}" loading="lazy">
      <div>
        <h4>🎯 Missão atual: ${esc(mission.generatedMission?.title || current.title)}</h4>
        <p>${esc(current.description)}</p>
        <p class="campaign-meta">🗺️ ${esc(current.place)}, ${esc(current.region)}<br>
        🎯 <strong>Objetivo:</strong> ${esc(mission.generatedMission?.objective || current.objective)}<br>
        🏆 ${esc(current.reward)}<br>${esc(status)}</p>
        <div class="row wrap">${actionHtml}</div>
      </div>
    </div>
    ${historyHtml}${savedHtml}`;
  const cont = $('#sagaContinueBtn');
  if (cont) cont.onclick = () => {
    document.querySelector('#tabs .tab[data-tab="campanha"]')?.click();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const fin = $('#sagaFinishMissionBtn');
  if (fin) fin.onclick = () => { if (confirm('Finalizar a missão agora? O Mestre narra o encerramento e XP/recompensa entram nas fichas.')) send({ type: 'finish_mission' }); };
  const next = $('#sagaNextMissionBtn');
  if (next) next.onclick = () => { if (confirm('Ir para a próxima missão da saga? Personagens, pets, reputação e memória continuam.')) { lastCampaignSig = ''; send({ type: 'next_mission' }); } };
  const saveBtn = $('#saveCampaignBtn');
  if (saveBtn) saveBtn.onclick = () => {
    const name = $('#campaignSaveName')?.value.trim();
    lastCampaignSig = '';
    hostSave('snapshot_create', { name: name || undefined });
    toast('💾 Salvando a saga…');
  };
  const expBtn = $('#exportCampaignBtn');
  if (expBtn) expBtn.onclick = () => hostSave('snapshot_export', {});
  const impBtn = $('#importCampaignBtn'), impFile = $('#importCampaignInput');
  if (impBtn && impFile) {
    impBtn.onclick = () => impFile.click();
    impFile.onchange = async () => {
      const f = impFile.files[0]; impFile.value = '';
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        lastCampaignSig = '';
        hostSave('snapshot_import', { data });
        toast('📂 Importando save da saga…');
      } catch { toast('Arquivo inválido: escolha o JSON exportado pela mesa.'); }
    };
  }
  box.querySelectorAll('[data-snap-restore]').forEach((b) => b.onclick = () => {
    const oldSave = b.dataset.status === 'old-finished';
    armConfirmButton(b, oldSave ? '⚠️ Revisitar save antigo? Clique de novo' : '⚠️ Continuar daqui? Clique de novo', () => {
      lastCampaignSig = '';
      hostSave('snapshot_restore', { snapshotId: b.dataset.snapRestore, confirm: true });
      toast(`▶️ Restaurando "${b.dataset.name}"…`);
    });
  });
  box.querySelectorAll('[data-snap-export]').forEach((b) => b.onclick = () =>
    hostSave('snapshot_export', { snapshotId: b.dataset.snapExport }));
  box.querySelectorAll('[data-snap-delete]').forEach((b) => b.onclick = () => {
    if (confirm(`Apagar o save "${b.dataset.name}"?`)) {
      lastCampaignSig = '';
      hostSave('snapshot_delete', { snapshotId: b.dataset.snapDelete, confirm: true });
    }
  });
}
// ---------- Biblioteca persistente de personagens ----------
function renderLibraryBox() {
  const box = $('#libraryBox');
  if (!box) return;
  if (!isHost()) {
    box.hidden = false;
    box.innerHTML = `<h3>💾 Minha ficha</h3>
      <p>Sua ficha fica salva na mesa ao sair, e você também pode baixar o arquivo completo
      (foto, aparência, inventário, XP) para guardar no seu computador.</p>
      <div class="row wrap"><button class="btn gold" id="saveMySheetBtn" type="button">💾 Salvar minha ficha no computador</button></div>`;
    const mineBtn = $('#saveMySheetBtn');
    if (mineBtn) mineBtn.onclick = () => { send({ type: 'export_my_character' }); toast('💾 Baixando sua ficha completa…'); };
    return;
  }
  box.hidden = false;
  const chars = Object.values(state.characters);
  const absent = chars.filter((c) => c.absent);
  box.innerHTML = `<h3>💾 Biblioteca de personagens da mesa</h3>
    <p>Todas as fichas ficam <strong>salvas no servidor</strong> — nível, XP, PV, foto e edições — mesmo de quem
    <strong>não está jogando nesta sessão</strong>. Ao voltar, cada jogador retoma a mesma ficha de onde parou,
    nesta sala ou numa sala nova.</p>
    <p>${absent.length
      ? `⚪ <strong>Ausentes nesta sessão (ficha salva):</strong> ${absent.map((c) => esc(c.name)).join(', ')}. Eles não ocupam turno nem travam o jogo.`
      : '🟢 Todo mundo da biblioteca está nesta sessão.'}</p>
    ${isHost() ? `<div class="row wrap">
      <button class="btn gold" id="saveMySheetBtn" type="button">💾 Salvar minha ficha no computador</button>
      <button class="btn gold" id="exportRoomCharsBtn" type="button">💾 Baixar fichas da sala</button>
      ${state.viewerIsTableAdmin ? `<button class="btn dark" id="exportCharsBtn" type="button">💾 Exportar TODAS as fichas (backup JSON)</button>
      <button class="btn dark" id="importCharsBtn" type="button">📂 Importar fichas do backup</button>
      <input id="importCharsInput" type="file" accept="application/json,.json" hidden>` : ''}
    </div>
    ${`<div class="host-saves">
      <h4>🧹 Limpeza seletiva de fichas antigas</h4>
      <p class="muted small">Marque as fichas para <strong>manter</strong> (a sua e as de quem está presente já vêm marcadas — só o Ulfjörn vem protegido; quem está presente nunca é apagado) e apague o resto de uma vez. Pede confirmação dupla e digitar APAGAR; um backup é guardado antes, e o sistema de armazenamento continua de pé.</p>
      <div class="cleanup-list">${chars.slice().sort((a,b)=>(b.present-a.present)||a.name.localeCompare(b.name,'pt-BR')).map((c) => `
        <label class="check"><input type="checkbox" data-keep-char="${c.id}" ${c.present || /ulfj[oö]rn/i.test(c.name) ? 'checked' : ''}> Manter <strong>${esc(c.name)}</strong>${/ulfj[oö]rn/i.test(c.name) ? ' 🛡️ protegida' : ''} <span class="muted small">${esc(c.cls)} · nível ${c.level} · ${c.present ? '🟢 nesta sessão' : '⚪ ausente'} · jogador: ${esc(charOwnerName(c))}</span></label>`).join('')}
      </div>
      <label class="check"><input type="checkbox" id="cleanupSnapshots"> Apagar também os saves de campanha antigos (fica o backup da limpeza)</label>
      <div class="row wrap"><button class="btn dark danger" id="cleanupBtn" type="button">🧹 Apagar fichas antigas (manter as marcadas)</button></div>
    </div>`}
    <div class="host-saves">
      <h4>👑 Painel do anfitrião — autonomia total da sala</h4>
      <div class="row wrap">
        <button class="btn gold" id="hostNextTurnBtn" type="button">⏭️ Avançar turno</button>
        <button class="btn dark" id="hostClearTestBtn" type="button">🧹 Cancelar teste pendente</button>
        <button class="btn dark danger" id="hostEndCombatBtn" type="button">🏳️ Encerrar combate</button>
        <button class="btn gold" id="hostFinishMissionBtn" type="button">🏁 Finalizar missão</button>
      </div>
      <div class="row wrap">
        <button class="btn dark" id="resetXpAllBtn" type="button">⭐ Zerar XP de todos</button>
        <button class="btn dark" id="resetAllCharsBtn" type="button">↺ Resetar todas as fichas</button>
        <label class="check"><input type="checkbox" id="resetClearPhoto"> limpar fotos ao resetar</label>
      </div>
      ficam logo abaixo, em <strong>Todas as fichas</strong>, aqui em Configurações — a aba Personagens mostra só quem está na sessão.</p>
      <h4>📷 Fotos manuais de NPCs</h4>
      <div class="row wrap">${[...(state.scene?.npcs || []), ...(state.mission?.discoveredNpcs || []).map((n) => ({ id: n.id, name: n.name }))]
        .filter((n, i, a) => n.id && a.findIndex((x) => x.id === n.id) === i)
        .map((n) => { const manual = (state.mission?.npcPhotos || []).includes(n.id);
          const official = ['marta','elio','bruna','pipo','tomas','rak','goblin','dagna'].includes(n.id);
          return `<span class="muted small">${esc(n.name)}${manual ? ' (foto manual ✅)' : official ? ' (foto oficial ✅)' : ''}:
          ${manual || official ? '' : `<button class="btn dark small" type="button" data-host-npc-photo="${esc(n.id)}" data-npc-name="${esc(n.name)}">📷 Enviar foto oficial de ${esc(n.name)}</button>`}
          ${manual ? `<button class="btn dark small danger" type="button" data-host-npc-photo-remove="${esc(n.id)}">🗑️ Remover</button>` : ''}</span>`; }).join('')
        || '<span class="muted small">Nenhum NPC na cena agora.</span>'}</div>
      <h4>💾 Saves nomeados da mesa</h4>
      <div class="row wrap">
        <input id="snapshotName" placeholder="Nome do save (ex.: antes da dungeon)" maxlength="60">
        <button class="btn gold" id="snapshotCreateBtn" type="button">💾 Criar save da mesa</button>
      </div>
      ${(hostSaves?.snapshots || []).length ? hostSaves.snapshots.map((x) => `
      <div class="save-row"><div class="save-info"><strong>${esc(x.name)}</strong>
        <br><span class="muted small">${esc(x.campaignTitle || '')} · cena “${esc(x.sceneTitle || '')}” · ${new Date(x.createdAt).toLocaleString('pt-BR')} · ${x.characters} ficha(s) · sala ${esc(x.roomCode || '—')}</span></div>
        <div class="row wrap save-actions">
          <button class="btn gold small" data-snap-restore="${x.id}" data-name="${esc(x.name)}" type="button">▶️ Continuar</button>
          <button class="btn dark small" data-snap-export="${x.id}" type="button">⬇️ Exportar</button>
          <button class="btn dark small danger" data-snap-delete="${x.id}" data-name="${esc(x.name)}" type="button">🗑️ Apagar save</button>
        </div></div>`).join('') : '<p class="muted small">Nenhum save nomeado ainda. Crie um antes de uma dungeon ou de um teste arriscado.</p>'}
      <h4>👑 Todas as fichas (presentes e ausentes) — ações do anfitrião</h4>
      ${chars.slice().sort((a,b)=>(b.present-a.present)||a.name.localeCompare(b.name,'pt-BR')).map((c)=>`
        <details class="feature"><summary><strong>${esc(c.name)}</strong> <span class="muted small">${esc(c.cls)} · nível ${c.level} · ${c.present?'🟢 nesta sessão':'⚪ ausente'} · jogador: ${esc(charOwnerName(c))}</span></summary>
        ${hostCharActionsHtml(c)}</details>`).join('')}
    </div>` : ''}`;
  const mineBtn = $('#saveMySheetBtn');
  if (mineBtn) mineBtn.onclick = () => { send({ type: 'export_my_character' }); toast('💾 Baixando sua ficha completa…'); };
  const roomBtn = $('#exportRoomCharsBtn');
  if (roomBtn) roomBtn.onclick = () => { send({ type: 'export_room_characters' }); toast('💾 Baixando as fichas da sala…'); };
  const cleanupBtn = $('#cleanupBtn');
  if (cleanupBtn) cleanupBtn.onclick = () => {
    const keepIds = [...document.querySelectorAll('[data-keep-char]:checked')].map((x) => x.dataset.keepChar);
    const keepNames = chars.filter((c) => keepIds.includes(c.id)).map((c) => c.name).join(', ');
    if (!confirm(`Apagar todas as fichas antigas MENOS: ${keepNames || 'nenhuma marcada'}? Quem está presente nunca é apagado, e um backup fica guardado antes.`)) return;
    if (!confirm('Tem certeza mesmo? As fichas apagadas somem da biblioteca (dá para voltar pelo backup da limpeza).')) return;
    const typed = prompt('Para confirmar a limpeza, digite APAGAR:');
    if (typed !== 'APAGAR') { toast('Limpeza cancelada — nada foi apagado.'); return; }
    // Ulfjorn/Sskath desmarcadas só apagam digitando o nome exato de cada uma.
    const unkeepProtected = [];
    for (const c of chars.filter((x) => /ulfj[oö]rn/i.test(x.name) && !keepIds.includes(x.id))) {
      const typedName = prompt(`Você DESMARCOU ${c.name} (ficha protegida). Para apagar mesmo, digite o nome exato:`);
      if (typedName !== c.name) { toast(`Limpeza cancelada — ${c.name} continua protegida, nada foi apagado.`); return; }
      unkeepProtected.push(c.name);
    }
    hostSave('delete_all_except', { keepIds, unkeepProtected, confirm: true, confirmAgain: true, strongConfirm: typed,
      deleteSnapshots: !!$('#cleanupSnapshots')?.checked });
    toast('🧹 Limpando fichas antigas…');
  };
  const exp = $('#exportCharsBtn'); if (exp) exp.onclick = () => send({ type: 'export_characters' });
  const imp = $('#importCharsBtn'), file = $('#importCharsInput');
  if (imp && file) {
    imp.onclick = () => file.click();
    file.onchange = async () => {
      const f = file.files[0]; file.value = '';
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        if (!confirm('Restaurar as fichas deste backup? Elas substituem as fichas salvas de mesmo personagem.')) return;
        send({ type: 'import_characters', data });
        toast('📂 Enviando backup para restaurar…');
      } catch { toast('Arquivo inválido: escolha o JSON exportado pela mesa.'); }
    };
  }
  bindHostSaves();
}
function hostSave(action, extra = {}) { send({ type: 'host_saves', action, ...extra }); }
function bindHostSaves() {
  if (!isHost()) return;
  const clearPhoto = () => !!$('#resetClearPhoto')?.checked;
  const xpAll = $('#resetXpAllBtn');
  if (xpAll) xpAll.onclick = () => { if (confirm('Zerar o XP de TODOS os personagens? Os níveis são mantidos.')) hostSave('reset_xp_all', { confirm: true }); };
  const resetAll = $('#resetAllCharsBtn');
  if (resetAll) resetAll.onclick = () => {
    if (!confirm('Resetar TODAS as fichas para o nível 1 (0 XP, PV cheio)?')) return;
    if (!confirm('Tem certeza mesmo? Isso apaga o progresso de todo mundo.')) return;
    hostSave('reset_all_characters', { confirm: true, confirmAgain: true, clearPhoto: clearPhoto() });
  };
  document.querySelectorAll('[data-host]').forEach((b) => b.onclick = () => {
    const id = b.dataset.id, name = b.dataset.name || id, action = b.dataset.host;
    if (action === 'reset_xp') { if (confirm(`Zerar o XP de ${name}? O nível é mantido.`)) hostSave(action, { characterId: id, confirm: true }); }
    else if (action === 'set_xp') hostSave(action, { characterId: id, xp: +document.getElementById('xp-' + id)?.value || 0 });
    else if (action === 'set_level') { const level = +document.getElementById('level-' + id)?.value || 1;
      if (confirm(`Ajustar ${name} para o nível ${level}?`)) hostSave(action, { characterId: id, level }); }
    else if (action === 'restore_resources') hostSave(action, { characterId: id });
    else if (action === 'revive_character') { if (confirm(`Reviver/levantar ${name} com 1 PV?`)) hostSave(action, { characterId: id, hp: 1 }); }
    else if (action === 'revive_full') { if (confirm(`Reviver/levantar ${name} com PV cheio?`)) hostSave('revive_character', { characterId: id, full: true }); }
    else if (action === 'stabilize_character') hostSave(action, { characterId: id });
    else if (action === 'heal_character') hostSave(action, { characterId: id, amount: +document.getElementById('heal-' + id)?.value || 1 });
    else if (action === 'set_hp') hostSave(action, { characterId: id, hp: +document.getElementById('hp-' + id)?.value || 0 });
    else if (action === 'clear_conditions') hostSave(action, { characterId: id });
    else if (action === 'move_turn') hostSave(action, { characterId: id });
    else if (action === 'reset_password') { if (confirm(`Gerar uma senha temporária nova para a ficha de ${name}? A senha atual para de funcionar e a temporária aparece uma única vez, só para você.`))
      hostSave(action, { characterId: id, confirm: true }); }
    else if (action === 'rename_character') { const novo = prompt('Novo nome do personagem:', name);
      if (novo?.trim()) hostSave(action, { characterId: id, name: novo.trim() }); }
    else if (action === 'duplicate_character') hostSave(action, { characterId: id });
    else if (action === 'reset_character') { if (confirm(`Resetar a ficha de ${name} para o nível 1 (0 XP, PV cheio)? Nome ${clearPhoto() ? 'mantido e foto limpa' : 'e foto mantidos'}.`))
      hostSave(action, { characterId: id, confirm: true, clearPhoto: clearPhoto() }); }
    else if (action === 'delete_character') {
      if (b.dataset.present) { toast('Esse personagem está jogando nesta sessão: só apague fichas ausentes.'); return; }
      if (b.dataset.core) { const typed = prompt(`Personagem principal! Para apagar, digite o nome exato: ${name}`);
        if (typed === name) hostSave(action, { characterId: id, strongConfirm: typed }); }
      else if (confirm(`Apagar a ficha salva de ${name}?`)) hostSave(action, { characterId: id, confirm: true });
    }
  });
  document.querySelectorAll('[data-host-npc-photo]').forEach((b) => b.onclick = () =>
    pickNpcPhoto(b.dataset.hostNpcPhoto, b.dataset.npcName));
  document.querySelectorAll('[data-host-npc-photo-remove]').forEach((b) => b.onclick = () => {
    if (confirm('Remover a foto manual? Volta a imagem oficial/gerada.'))
      send({ type: 'set_npc_photo', npcId: b.dataset.hostNpcPhotoRemove, photo: null });
  });
  const nextTurn = $('#hostNextTurnBtn');
  if (nextTurn) nextTurn.onclick = () => hostSave('next_turn');
  const clearTest = $('#hostClearTestBtn');
  if (clearTest) clearTest.onclick = () => hostSave('clear_pending_test');
  const finishMission = $('#hostFinishMissionBtn');
  if (finishMission) finishMission.onclick = () => { if (confirm('Finalizar a missão agora? O Mestre narra o encerramento, XP/recompensa entram nas fichas e a campanha ganha o selo ✅ finalizada.')) send({ type:'finish_mission', confirm:true }); };
  const endCombat = $('#hostEndCombatBtn');
  if (endCombat) endCombat.onclick = () => { if (confirm('Encerrar o combate agora? Quem caiu continua caído até ser estabilizado/curado; quem morreu pode ser revivido no painel.')) hostSave('end_combat', { confirm: true }); };
  const snapCreate = $('#snapshotCreateBtn');
  if (snapCreate) snapCreate.onclick = () => {
    const name = $('#snapshotName')?.value.trim();
    hostSave('snapshot_create', { name: name || undefined });
    toast('💾 Criando save nomeado da mesa…');
  };
  document.querySelectorAll('[data-snap-restore]').forEach((b) => b.onclick = () => {
    armConfirmButton(b, '⚠️ Restaurar? Clique de novo', () => {
      hostSave('snapshot_restore', { snapshotId: b.dataset.snapRestore, confirm: true });
      toast(`▶️ Restaurando "${b.dataset.name}"…`);
    });
  });
  document.querySelectorAll('[data-snap-delete]').forEach((b) => b.onclick = () => {
    if (confirm(`Apagar o save "${b.dataset.name}"?`))
      hostSave('snapshot_delete', { snapshotId: b.dataset.snapDelete, confirm: true });
  });
  document.querySelectorAll('[data-snap-export]').forEach((b) => b.onclick = () =>
    hostSave('snapshot_export', { snapshotId: b.dataset.snapExport }));
}
// ---------- Ficha completa + edição pelo dono ----------
let editingSheetId = null;
const signed = (v) => (v >= 0 ? '+' : '') + v;
const modOf = (v) => Math.floor(((v ?? 10) - 10) / 2);

// Beta 1.0.9 (Gabriel): barrinha discreta SÓ de fome, perto dos PV.
// O motor guarda hunger 0=saciado..100=faminto; a barra mostra a saciedade
// (cheia = saciado) para ler igual à barra de PV. Sem barra de sede.
function hungerBarHtml(c, compact = false) {
  const hunger = Math.min(100, Math.max(0, Math.round(Number(c?.hunger ?? 25) || 0)));
  const satiety = 100 - hunger;
  const minutes = Math.max(0, Math.round(Number(c?.minutesSinceMeal ?? 120) || 0));
  const hours = Math.floor(minutes / 60);
  const label = hunger >= 70 ? 'faminto' : hunger >= 45 ? 'com fome' : hunger >= 25 ? 'leve apetite' : 'saciado';
  const effect = minutes < 360 ? 'ainda não afeta testes (só após 6h sem comer)'
    : hunger >= 70 ? 'faminto: −2 nos testes (não afeta combate)'
    : hunger >= 45 ? 'com fome: −1 nos testes (não afeta combate)'
    : 'sem penalidade de fome agora';
  const title = `Fome: ${label} (${hunger}/100) · ${hours}h sem comer · ${effect}. Comer refeição/ração mata a fome.`;
  return `<span class="hunger-wrap${compact ? ' compact' : ''}" title="${esc(title)}" role="meter" aria-label="${esc(title)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${satiety}" aria-valuetext="${esc(label)}, ${hunger} de 100 de fome"><span class="hunger-icon" aria-hidden="true">🍽️</span><span class="hungerbar hunger-${hunger >= 70 ? 'starving' : hunger >= 45 ? 'hungry' : hunger >= 25 ? 'peckish' : 'full'}" aria-hidden="true"><i style="width:${satiety}%"></i></span>${compact ? '' : `<span class="hunger-label">${esc(label)}</span>`}</span>`;
}

function xpBarHtml(c) {
  const info = c.xpInfo || { xp: c.xp || 0, currentAt: 0, nextAt: null, missing: 0, canLevelUp: false };
  const pct = info.nextAt ? Math.min(100, Math.max(0, (info.xp - info.currentAt) / (info.nextAt - info.currentAt) * 100)) : 100;
  return `<p><strong>XP:</strong> ${info.xp}${info.nextAt ? ` / ${info.nextAt} para o nível ${c.level + 1}` : ''}
    ${info.canLevelUp ? '<span class="badge-up">📈 JÁ PODE SUBIR DE NÍVEL</span>' : info.nextAt ? `<span class="muted">· faltam ${info.missing} XP</span>` : ''}</p>
    <div class="xpbar"><i style="width:${pct}%"></i></div>`;
}
function featuresHtml(features, title, currentLevel = null) {
  if (!features?.length) return '';
  // Sem duplicar: mesma habilidade uma vez só (a mais antiga vale).
  const seen = new Set(), unique = [];
  for (const f of features) {
    const key = `${String(f.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()}|${f.level}`;
    if (seen.has(key)) continue;
    seen.add(key); unique.push(f);
  }
  const item = (f) => `<details class="feature"><summary><strong>${esc(f.name)}</strong> <span class="muted small">${currentLevel && f.level === currentLevel ? `ganhou no nível ${f.level}` : `desde o nível ${f.level}`}${currentLevel && f.level < currentLevel ? ' · continua valendo' : ''}</span></summary><p>${esc(f.desc)}</p></details>`;
  if (!currentLevel || currentLevel <= 1)
    return `<h4>${title}</h4>` + unique.map(item).join('');
  const gained = unique.filter((f) => f.level === currentLevel);
  const older = unique.filter((f) => f.level !== currentLevel);
  return `<h4>${title}</h4>`
    + (gained.length ? `<h5>✨ Ganhas neste nível (nível ${currentLevel})</h5>` + gained.map(item).join('') : '')
    + (older.length ? `<h5>📚 De níveis anteriores — continuam valendo</h5>` + older.map(item).join('') : '');
}

// ---------- Lista compacta de fichas (organizada p/ muita gente) ----------
// Cada linha mostra só foto pequena, nome, classe/nível e jogador. A setinha
// ▼ expande a ficha completa (XP, PV, habilidades, edição e as ações do
// painel) e recolhe de novo. Essa lista é só do anfitrião; o jogador comum
// vê apenas a própria ficha completa, sem lista nem busca.
function charOwnerName(c) {
  return state.players[c.ownerId]?.name || c.accountName || c.ownerName || 'livre';
}
function hostCharActionsHtml(c) {
  if (!isHost()) return '';
  const info = (hostSaves?.characters || []).find((x) => x.id === c.id) || c;
  return `<div class="host-char-actions">
    <h4>👑 Ações do anfitrião nesta ficha</h4>
    <p class="muted small">${info.core ? 'Personagem principal · ' : ''}${c.dead ? '💀 MORTO · ' : c.hp <= 0 ? (c.stable ? '🩹 estabilizado · ' : '💀 caído · ') : ''}${c.xp || 0} XP · ${c.hp}/${c.maxHp} PV ·
      ${c.present ? '🟢 nesta sessão' : '⚪ ausente'} · jogador: ${esc(charOwnerName(c))}${info.hasPassword ? ' · 🔐 com senha' : ''} ·
      atualizado: ${info.savedAt ? new Date(info.savedAt).toLocaleString('pt-BR') : '—'}</p>
    <div class="row wrap save-actions">
      <button class="btn dark small" data-host="reset_xp" data-id="${c.id}" type="button">⭐ Zerar XP</button>
      <label class="mini">XP <input type="number" min="0" value="${c.xp || 0}" id="xp-${c.id}"></label>
      <button class="btn dark small" data-host="set_xp" data-id="${c.id}" type="button">Ajustar XP</button>
      <label class="mini">Nível <input type="number" min="1" max="10" value="${c.level}" id="level-${c.id}"></label>
      <button class="btn dark small" data-host="set_level" data-id="${c.id}" type="button">Ajustar nível</button>
      <button class="btn gold small" data-host="revive_character" data-id="${c.id}" data-name="${esc(c.name)}" type="button">✨ Reviver (1 PV)</button>
      <button class="btn gold small" data-host="revive_full" data-id="${c.id}" data-name="${esc(c.name)}" type="button">✨ Reviver PV cheio</button>
      <button class="btn dark small" data-host="stabilize_character" data-id="${c.id}" type="button">🩹 Estabilizar</button>
      <label class="mini">Curar <input type="number" min="1" value="5" id="heal-${c.id}"></label>
      <button class="btn dark small" data-host="heal_character" data-id="${c.id}" type="button">💚 Curar</button>
      <label class="mini">PV <input type="number" min="0" value="${c.hp}" id="hp-${c.id}"></label>
      <button class="btn dark small" data-host="set_hp" data-id="${c.id}" type="button">Ajustar PV</button>
      <button class="btn dark small" data-host="restore_resources" data-id="${c.id}" type="button">💚 Restaurar PV/recursos</button>
      <button class="btn dark small" data-host="clear_conditions" data-id="${c.id}" type="button">🧹 Limpar condições</button>
      <button class="btn dark small" data-host="move_turn" data-id="${c.id}" type="button">🎯 Passar a vez</button>
      <button class="btn dark small" data-host="rename_character" data-id="${c.id}" data-name="${esc(c.name)}" type="button">📝 Renomear</button>
      <button class="btn dark small" data-host="duplicate_character" data-id="${c.id}" type="button">📄 Duplicar</button>
      <button class="btn dark small" data-host="reset_character" data-id="${c.id}" data-name="${esc(c.name)}" type="button">↺ Resetar ficha</button>
      <button class="btn dark small" data-host="reset_password" data-id="${c.id}" data-name="${esc(c.name)}" type="button">🔐 Resetar senha</button>
      <button class="btn dark small danger" data-host="delete_character" data-id="${c.id}" data-name="${esc(c.name)}" data-core="${info.core ? '1' : ''}" data-present="${c.present ? '1' : ''}" type="button">🗑️ Apagar</button>
    </div>
  </div>`;
}

// ---------- Bestiário (Beta 1.0.1) ----------
// Fichas resumidas ORIGINAIS da mesa (sem texto de livro): criaturas
// mágicas/místicas/épicas para consultar, ouvir e reconhecer nas missões.
const BESTIARY = [
  { name:'Seu Baltazar, o Mochileiro', icon:'🎒', type:'Criatura antiga peregrina', danger:'Nenhum (só preços)', habitat:'Qualquer lugar, se chamarem 3 vezes', sound:'',
    desc:'Velho de barba trançada com sinos, chapéu remendado e mochila maior que ele, cheia de bolsos que tilintam. Um olho verde, outro dourado, sorriso de quem já vendeu mapa para dragão. Escreva Baltazar 3 vezes no chat, fora de combate, e ele aparece na hora com a loja andarilha.',
    ability:'Loja de armas, equipamentos e consumíveis que muda conforme hora e dia do calendário.', weakness:'Nunca aparece no meio de combate.' },
  { name:'Lobo Sombrio', icon:'🐺', art:'/lobo-sombrio.svg', type:'Fera sombria', danger:'Médio', habitat:'Floresta dos Sussurros', sound:'monstro-lobisomem',
    desc:'Lobo enorme de pelo negro como breu, olhos que brilham entre as árvores e patas que não fazem som na folha seca.', ability:'Caça em silêncio e ataca das sombras; o uivo congela o sangue.', weakness:'Fogo, luz forte e barulho em grupo quebram a emboscada.' },
  { name:'Urso', icon:'🐻', art:'/bestiario/urso.jpg', type:'Animal', danger:'Alto', habitat:'Florestas e montanhas', sound:'urso',
    desc:'Montanha de músculo e pelo; um urso de pé parece uma parede viva.', ability:'Patada e mordida devastadoras; fareja comida a quilômetros.', weakness:'Não encurrale; barulho e distância salvam.' },
  { name:'Lobo', icon:'🐺', art:'/bestiario/lobo.jpg', type:'Animal', danger:'Médio', habitat:'Florestas e planícies', sound:'monstro-lobisomem',
    desc:'Predador de alcateia, leal aos seus e paciente com a presa.', ability:'Caça em grupo e cerca a presa.', weakness:'Fogo e grupo unido.' },
  { name:'Águia', icon:'🦅', art:'/bestiario/aguia.jpg', type:'Animal', danger:'Baixo', habitat:'Céus e penhascos', sound:'aguia',
    desc:'Rainha do céu, enxerga um rato a um quilômetro.', ability:'Mergulho veloz e garras de aço.', weakness:'No chão é vulnerável.' },
  { name:'Falcão', icon:'🦅', art:'/bestiario/falcao.jpg', type:'Animal', danger:'Baixo', habitat:'Campos e torres', sound:'falcao',
    desc:'Caçador veloz de olhar cortante.', ability:'Mergulho preciso.', weakness:'Chuva forte atrapalha o voo.' },
  { name:'Cachorro', icon:'🐶', art:'/bestiario/cachorro.jpg', type:'Animal', danger:'Baixo', habitat:'Vilas e estradas', sound:'cachorro',
    desc:'Companheiro fiel de faro apurado.', ability:'Faro, guarda e lealdade.', weakness:'Confia demais em quem dá comida.' },
  { name:'Gato', icon:'🐱', art:'/bestiario/gato.jpg', type:'Animal', danger:'Baixo', habitat:'Casas e telhados', sound:'gato',
    desc:'Caçador silencioso de nove vidas na lenda.', ability:'Furtividade e queda perfeita.', weakness:'Água e cachorro grande.' },
  { name:'Coruja', icon:'🦉', art:'/bestiario/coruja.jpg', type:'Animal', danger:'Baixo', habitat:'Florestas à noite', sound:'coruja',
    desc:'Olhos enormes que veem no escuro total.', ability:'Voo silencioso e audição perfeita.', weakness:'Luz do dia cega o caçador.' },
  { name:'Corvo', icon:'🐦‍⬛', art:'/bestiario/corvo.jpg', type:'Animal', danger:'Baixo', habitat:'Torres e campos de batalha', sound:'corvo',
    desc:'Inteligente, curioso e colecionador de brilhos.', ability:'Memória e imitação de sons.', weakness:'Distrai-se com objetos brilhantes.' },
  { name:'Papagaio', icon:'🦜', art:'/bestiario/papagaio.jpg', type:'Animal', danger:'Baixo', habitat:'Matas e navios', sound:'papagaio',
    desc:'Repete o que ouve, para alegria e vergonha dos donos.', ability:'Fala e voo ágil.', weakness:'Fala o que não devia.' },
  { name:'Cavalo', icon:'🐴', art:'/bestiario/cavalo.jpg', type:'Animal', danger:'Médio', habitat:'Planícies e estábulos', sound:'cavalo',
    desc:'Força, velocidade e coração nobre.', ability:'Coice e galope.', weakness:'Assusta-se com fogo e serpente.' },
  { name:'Raposa', icon:'🦊', art:'/bestiario/raposa.jpg', type:'Animal', danger:'Baixo', habitat:'Matas e campos', sound:'raposa',
    desc:'Astuta, some entre as árvores como fumaça laranja.', ability:'Furtividade e truques.', weakness:'Cachorros de caça.' },
  { name:'Serpente', icon:'🐍', art:'/bestiario/serpente.jpg', type:'Animal', danger:'Médio', habitat:'Pedras quentes e brejos', sound:'cobra',
    desc:'Silenciosa e paciente, bote mais rápido que o olho.', ability:'Veneno e constrição.', weakness:'Frio deixa lenta.' },
  { name:'Sapo', icon:'🐸', art:'/bestiario/sapo.jpg', type:'Animal', danger:'Baixo', habitat:'Brejos e lagoas', sound:'sapo',
    desc:'Anuncia chuva e come inseto sem parar.', ability:'Língua relâmpago e salto.', weakness:'Pele precisa de umidade.' },
  { name:'Morcego', icon:'🦇', art:'/bestiario/morcego.jpg', type:'Animal', danger:'Baixo', habitat:'Cavernas e torres', sound:'morcego',
    desc:'Voa no escuro guiado pelo eco.', ability:'Ecolocalização.', weakness:'Luz forte confunde.' },
  { name:'Mini dragão', icon:'🐲', art:'/bestiario/mini-dragao.jpg', type:'Animal mágico', danger:'Médio', habitat:'Perto de quem o cria', sound:'mini-dragao',
    desc:'Dragão em miniatura, orgulhoso como o gigante.', ability:'Sopro elemental pequeno.', weakness:'Vaidade: elogio distrai.' },
  { name:'Javali', icon:'🐗', art:'/bestiario/javali.jpg', type:'Animal', danger:'Médio', habitat:'Matas e lamaçais', sound:'javali',
    desc:'Presas curvas e temperamento de trovão.', ability:'Investida que derruba.', weakness:'Não faz curva fechada.' },
  { name:'Cervo', icon:'🦌', art:'/bestiario/cervo.jpg', type:'Animal', danger:'Baixo', habitat:'Bosques claros', sound:'cervo',
    desc:'Graça e alerta, chifres como galhos de árvore.', ability:'Salto e percepção.', weakness:'Barulho espanta.' },
  { name:'Tartaruga', icon:'🐢', art:'/bestiario/tartaruga.jpg', type:'Animal', danger:'Baixo', habitat:'Rios e margens', sound:'tartaruga',
    desc:'Casco de pedra e paciência de século.', ability:'Defesa quase impenetrável.', weakness:'Lentidão.' },
  { name:'Aranha', icon:'🕷️', art:'/bestiario/aranha.jpg', type:'Animal', danger:'Baixo', habitat:'Cantos e cavernas', sound:'aranha',
    desc:'Oito olhos e teia de seda mais forte que fio.', ability:'Teia e veneno.', weakness:'Fogo na teia.' },
  { name:'Texugo', icon:'🦡', art:'/bestiario/texugo.jpg', type:'Animal', danger:'Médio', habitat:'Tocas e campos', sound:'texugo',
    desc:'Pequeno, bravo e sem medo de bicho maior.', ability:'Fúria e escavação.', weakness:'Teimosia.' },
  { name:'Goblin', icon:'👺', art:'/bestiario/goblin.jpg', type:'Humanoide', danger:'Baixo', habitat:'Cavernas e florestas', sound:'pain-goblin',
    desc:'Pequeno, rápido e covarde sozinho — perigoso em bando e cheio de truques.', ability:'Emboscada e fuga rápida; fala, negocia e xinga em batalha.', weakness:'Medo de perder o chefe; moral quebra fácil.' },
  { name:'Orc', icon:'🪓', art:'/bestiario/orc.jpg', type:'Humanoide', danger:'Médio', habitat:'Planícies e ruínas', sound:'monstro-ogro',
    desc:'Guerreiro brutal que respeita força e odeia fraqueza.', ability:'Investida agressiva e fúria em combate.', weakness:'Orgulho: provoca fácil e cai em armadilha de honra.' },
  { name:'Ogro', icon:'👹', art:'/bestiario/ogro.jpg', type:'Gigante', danger:'Alto', habitat:'Colinas e cavernas', sound:'monstro-ogro',
    desc:'Força de avalanche com cabeça de pedra: um golpe dele muda a luta.', ability:'Clava enorme e postura brutal.', weakness:'Lento e pouco esperto; terreno estreito o atrapalha.' },
  { name:'Troll', icon:'🧌', art:'/bestiario/troll.jpg', type:'Gigante', danger:'Alto', habitat:'Pântanos e pontes', sound:'monstro-ogro',
    desc:'Carne que se fecha sozinha enquanto ele ri da sua cara.', ability:'Regeneração contínua dos ferimentos.', weakness:'Fogo e ácido param a regeneração.' },
  { name:'Lobisomem', icon:'🐺', art:'/bestiario/lobisomem.jpg', type:'Licantropo', danger:'Alto', habitat:'Florestas e vilas isoladas', sound:'monstro-lobisomem',
    desc:'Homem de dia, fera sob a lua: a maldição caça com o nariz e com a culpa.', ability:'Mordida que transmite a maldição; faro e velocidade de lobo.', weakness:'Prata fere de verdade; a lua cheia o comanda.' },
  { name:'Basilisco', icon:'🦎', art:'/bestiario/basilisco.jpg', type:'Monstruosidade', danger:'Épico', habitat:'Cavernas de pedra', sound:'monstro-basilisco',
    desc:'Réptil antigo cujo olhar endurece a carne até virar estátua.', ability:'Olhar petrificante e mordida venenosa.', weakness:'Espelhos, olhos fechados e lutar sem encará-lo.' },
  { name:'Dragão', icon:'🐉', art:'/bestiario/dragao.jpg', type:'Dragão', danger:'Épico', habitat:'Montanhas e tesouros', sound:'monstro-dragao',
    desc:'Inteligência antiga, asas de tempestade e um tesouro que ele conhece moeda a moeda.', ability:'Sopro elemental, voo e presença aterrorizante.', weakness:'Vaidade e ganância: negocia, se o preço for lenda.' },
  { name:'Wyvern', icon:'🦇', art:'/bestiario/wyvern.jpg', type:'Dragão', danger:'Alto', habitat:'Penhascos', sound:'monstro-dragao',
    desc:'Primo selvagem do dragão: menos conversa, mais ferrão.', ability:'Voo rasante e ferrão venenoso na cauda.', weakness:'Sem o gênio do dragão: isca e terreno fechado funcionam.' },
  { name:'Coruja Gigante Cega', icon:'🦉', art:'/bestiario/coruja-gigante-cega.jpg', type:'Fera mágica', danger:'Alto', habitat:'Florestas densas', sound:'coruja',
    desc:'Não enxerga nada — e ouve tudo: cada passo vira mapa na cabeça dela.', ability:'Caça pelo som; silêncio vira recurso do grupo.', weakness:'Barulho alto e distrações sonoras a confundem.' },
  { name:'Rainha Aranha', icon:'🕷️', art:'/bestiario/rainha-aranha.jpg', type:'Monstruosidade', danger:'Alto', habitat:'Ninhos de seda', sound:'aranha',
    desc:'Sente cada vibração da teia como quem lê uma carta.', ability:'Teia que prende e veneno que adormece.', weakness:'Fogo na seda e lutar fora da teia dela.' },
  { name:'Hidra', icon:'🐍', art:'/bestiario/hidra.jpg', type:'Monstruosidade', danger:'Épico', habitat:'Pântanos e lagos', sound:'monstro-basilisco',
    desc:'Corta uma cabeça, nascem duas: a matemática do pesadelo.', ability:'Várias mordidas por turno e regeneração de cabeças.', weakness:'Cauterizar o pescoço com fogo impede o renascimento.' },
  { name:'Quimera', icon:'🦁', art:'/bestiario/quimera.jpg', type:'Monstruosidade', danger:'Épico', habitat:'Montanhas selvagens', sound:'monstro-ogro',
    desc:'Leão, cabra e dragão dividindo um corpo e três humores.', ability:'Sopro de fogo e três ataques diferentes.', weakness:'As cabeças brigam entre si quando feridas.' },
  { name:'Minotauro', icon:'🐂', art:'/bestiario/minotauro.jpg', type:'Monstruosidade', danger:'Alto', habitat:'Labirintos', sound:'monstro-ogro',
    desc:'Conhece cada corredor do labirinto pelo cheiro do medo.', ability:'Investida com chifres que derruba e empurra.', weakness:'Fora do labirinto perde a vantagem do terreno.' },
  { name:'Esqueleto', icon:'💀', art:'/bestiario/esqueleto.jpg', type:'Morto-vivo', danger:'Baixo', habitat:'Criptas', sound:'monstro-morto-vivo',
    desc:'Ossos que lembram de ordens antigas e não sentem dor nem medo.', ability:'Incansável; flechas atravessam sem muito efeito.', weakness:'Armas de impacto quebram os ossos.' },
  { name:'Zumbi', icon:'🧟', art:'/bestiario/zumbi.jpg', type:'Morto-vivo', danger:'Médio', habitat:'Cemitérios e vilas caídas', sound:'monstro-morto-vivo',
    desc:'Lento, faminto e teimoso: cai e levanta até o corpo não aguentar.', ability:'Resistência sobrenatural a cair de vez.', weakness:'Luz radiante e dano massivo de uma vez.' },
  { name:'Vampiro', icon:'🧛', art:'/bestiario/vampiro.jpg', type:'Morto-vivo', danger:'Épico', habitat:'Castelos e cortes', sound:'monstro-morto-vivo',
    desc:'Elegância, séculos de paciência e sede que nunca dorme.', ability:'Charme, névoa, morcegos e drenagem de vida.', weakness:'Sol, água corrente, estaca e convite recusado.' },
  { name:'Banshee', icon:'👻', art:'/bestiario/banshee.jpg', type:'Morto-vivo', danger:'Alto', habitat:'Ruínas élficas', sound:'monstro-morto-vivo',
    desc:'O luto dela virou arma: quem ouve o lamento pode não acordar.', ability:'Grito que derruba quem falha em resistir.', weakness:'Silêncio mágico e resolver o luto que a prende.' },
  { name:'Golem de Pedra', icon:'🗿', art:'/bestiario/golem-de-pedra.jpg', type:'Construto', danger:'Épico', habitat:'Templos e forjas', sound:'monstro-ogro',
    desc:'Uma montanha com ordens: não cansa, não negocia, não para.', ability:'Corpo de pedra quase imune a armas comuns.', weakness:'Magia que desfaça a ligação dele e o criador das ordens.' },
  { name:'Elemental do Fogo', icon:'🔥', art:'/bestiario/elemental-do-fogo.jpg', type:'Elemental', danger:'Alto', habitat:'Vulcões e forjas', sound:'monstro-dragao',
    desc:'Chama viva com temperamento: tudo que toca vira brasa.', ability:'Queima quem chega perto e incendeia o cenário.', weakness:'Água e frio apagam a fúria dele.' },
  { name:'Grifo', icon:'🦅', art:'/bestiario/grifo.jpg', type:'Monstruosidade', danger:'Médio', habitat:'Montanhas', sound:'aguia',
    desc:'Águia e leão num corpo só: orgulhoso, territorial e fiel a quem respeita.', ability:'Voo, garras e bico que rasga armadura.', weakness:'Ovos e ninho o distraem; cavalos o irritam.' },
  { name:'Unicórnio', icon:'🦄', art:'/bestiario/unicornio.jpg', type:'Celestial', danger:'Médio', habitat:'Florestas sagradas', sound:'cavalo',
    desc:'Pureza com chifre: cura quem merece e some de quem caça.', ability:'Cura, teleporte curto e chifre que purifica veneno.', weakness:'Não luta por ganância; proteger o bosque o convence.' },
  { name:'Fada', icon:'🧚', art:'/bestiario/fada.jpg', type:'Feérico', danger:'Baixo', habitat:'Bosques e círculos de cogumelos', sound:'coruja',
    desc:'Pequena, luminosa e perigosa no contrato: palavra de fada é lei.', ability:'Ilusões, voo e truques de encantamento.', weakness:'Ferro frio e acordos bem escritos.' },
  { name:'Kraken', icon:'🦑', art:'/bestiario/kraken.jpg', type:'Monstruosidade', danger:'Épico', habitat:'Mar profundo', sound:'monstro-basilisco',
    desc:'Tentáculos do tamanho de mastros e uma fome do tamanho do oceano.', ability:'Agarra navios inteiros e arrasta para o fundo.', weakness:'Longe da água perde quase tudo.' },
  { name:'Demônio', icon:'😈', art:'/bestiario/demonio.jpg', type:'Corruptor', danger:'Épico', habitat:'Planos inferiores e pactos', sound:'monstro-morto-vivo',
    desc:'Caos com sorriso: oferece exatamente o que você quer, pelo preço errado.', ability:'Magia sombria, teleporte e pactos tentadores.', weakness:'Nome verdadeiro, ferro frio e nunca assinar sem ler.' },
  { name:'Chupa-Cabra', icon:'🐐', art:'/bestiario/chupa-cabra.jpg', type:'Lenda', danger:'Médio', habitat:'Fazendas e currais', sound:'monstro-lobisomem',
    desc:'A lenda que drena o rebanho de madrugada e some sem deixar rastro de lobo.', ability:'Ataque furtivo ao gado e fuga por cercas e telhados.', weakness:'Luz forte, vigia acordado e sino de prata no curral.' },
  { name:'Fada do Dente', icon:'🦷', art:'/bestiario/fada-do-dente.jpg', type:'Feérico', danger:'Baixo', habitat:'Casas e telhados de vila', sound:'coruja',
    desc:'Troca dente de criança por moeda e segredo — se o acordo for justo.', ability:'Voo silencioso, brilho que distrai e troca mágica.', weakness:'Garrafa de vidro, leite com mel e promessa quebrada.' },
  { name:'Sereia', icon:'🧜‍♀️', art:'/bestiario/sereia.jpg', type:'Feérico', danger:'Alto', habitat:'Mar, recifes e rios fundos', sound:'coruja',
    desc:'Canto que puxa marinheiro para a pedra e olhos que conhecem afogados pelo nome.', ability:'Canto encantador e nado impossível de acompanhar.', weakness:'Cera nos ouvidos, corda no mastro e não sair da água.' },
  { name:'Saci', icon:'🌪️', art:'/bestiario/saci.jpg', type:'Lenda', danger:'Baixo', habitat:'Matas e redemoinhos', sound:'raposa',
    desc:'Uma perna só, gorro vermelho e travessura profissional: some com o que você procura.', ability:'Redemoinho, invisibilidade com o gorro e peças sem fim.', weakness:'Peneira, garrafa e tirar o gorro dele.' },
  { name:'Cuca', icon:'🐊', art:'/bestiario/cuca.jpg', type:'Lenda', danger:'Alto', habitat:'Cavernas e casas de criança que não dorme', sound:'monstro-basilisco',
    desc:'Bruxa de cabeça de jacaré que coleciona medo de criança e segredo de adulto.', ability:'Magia de sono, disfarce e garras de jacaré.', weakness:'Acordar a casa inteira e luz de lamparina acesa.' },
  { name:'Mula sem Cabeça', icon:'🔥', art:'/bestiario/mula-sem-cabeca.jpg', type:'Lenda', danger:'Alto', habitat:'Estradas e encruzilhadas à noite', sound:'monstro-ogro',
    desc:'Galopa soltando fogo pelo pescoço onde a cabeça devia estar.', ability:'Coice de ferro e chama que não apaga com água comum.', weakness:'Tirar o freio de ferro e não olhar para trás na encruzilhada.' },
  { name:'Boitatá', icon:'🐍', art:'/bestiario/boitata.jpg', type:'Lenda', danger:'Alto', habitat:'Campos e matas queimadas', sound:'monstro-basilisco',
    desc:'Serpente de fogo que guarda a mata de quem ateia incêndio.', ability:'Corpo flamejante e olhos que cegam de brilho.', weakness:'Respeitar a mata: ele caça quem queima, não quem passa.' },
];
let bestiaryFilter = '', bestiaryType = '', bestiaryPage = 0, bestiaryFlip = '', bestiaryOpen = true, partyOpen = false; // Party recolhível, começa fechada
function bestiaryHtml() {
  const missionText = JSON.stringify(state?.scene || {}).toLowerCase()
    + JSON.stringify(state?.combat?.monsters || []).toLowerCase()
    + String(state?.campaign?.objective || '').toLowerCase();
  const types = [...new Set(BESTIARY.map((b) => b.type))];
  const q = bestiaryFilter.trim().toLowerCase();
  // Ordem alfabética sempre (pedido do Gabriel), busca/filtro mantidos.
  const list = BESTIARY.filter((b) => (!bestiaryType || b.type === bestiaryType)
    && (!q || `${b.name} ${b.type} ${b.habitat} ${b.desc}`.toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  return `<section class="bestiary bestiary-book"><h3 class="bestiary-title collapsible-head">📕 Bestiário de Verkalis
    <button class="btn dark small collapse-toggle" type="button" data-bestiary-toggle="1" aria-expanded="${bestiaryOpen}">${bestiaryOpen ? '▾ fechar' : '▸ abrir'}</button></h3>
    ${bestiaryOpen ? '' : '<p class="muted small">Bestiário fechado — clique em ▸ abrir para ver as criaturas.</p>'}
    <div class="bestiary-body" ${bestiaryOpen ? '' : 'hidden'}>
    <p class="bestiary-sub">Livro velho do aventureiro: o SEU bestiário é individual — conforme VOCÊ descobre monstros jogando (quem está junto na mesma missão vendo o mesmo monstro descobre junto), a página se abre com o desenho feito pelo seu personagem. Não descoberto = página misteriosa. ⭐ = na missão atual.</p>
    <div class="char-search-row">
      <input id="bestiarySearch" type="search" placeholder="🔎 Buscar criatura…" value="${esc(bestiaryFilter)}" aria-label="Buscar criatura">
      <select id="bestiaryType" aria-label="Filtrar por tipo"><option value="">Todos os tipos</option>
        ${types.map((t) => `<option value="${esc(t)}" ${t === bestiaryType ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
      <span class="muted small">${list.length} criatura(s)</span>
    </div>
    <div class="bestiary-nav">
      <button class="btn dark small" type="button" id="bestiaryPrev" ${bestiaryPage<=0?'disabled':''}>⬅️ Página anterior</button>
      <span class="bestiary-sub">Página ${list.length ? Math.min(bestiaryPage, list.length - 1) + 1 : 0} de ${list.length}</span>
      <button class="btn dark small" type="button" id="bestiaryNext" ${bestiaryPage>=list.length-1?'disabled':''}>Virar página ➡️</button>
    </div>
    <div class="bestiary-grid bestiary-page ${bestiaryFlip}">${list.slice(Math.min(bestiaryPage, Math.max(0, list.length - 1)), Math.min(bestiaryPage, Math.max(0, list.length - 1)) + 1).map((b) => {
      const inMission = missionText.includes(b.name.toLowerCase());
      const myBestiaryChar = state?.characters?.[state?.players?.[me.playerId]?.charId];
      const petSpeciesNames = [myBestiaryChar?.pet?.speciesName || myBestiaryChar?.pet?.species || ''].filter(Boolean);
      const discovered = b.type.startsWith('Animal') || b.name.startsWith('Seu Baltazar') || (state?.mission?.bestiaryDiscovered || []).includes(b.name) // pets/animais descobertos desde o início
        || petSpeciesNames.some((n) => b.name.toLowerCase().includes(String(n).toLowerCase()) || String(n).toLowerCase().includes(b.name.toLowerCase()));
      if (!discovered) return `<article class="bestiary-card bestiary-locked bestiary-spread">
        <div class="bestiary-page-left">
          <div class="bestiary-head"><span class="bestiary-icon" aria-hidden="true">❓</span>
            <strong>Página misteriosa</strong></div>
          <p class="bestiary-desc"><span class="bestiary-dropcap">A</span>lgo vive nas páginas em branco… descubra jogando para o personagem desenhar o que viu.</p>
        </div>
        <div class="bestiary-page-right"><div class="bestiary-sketch" aria-hidden="true"><span>❓</span><em>página ainda em branco</em></div></div>
      </article>`;
      // Livro aberto de duas páginas: esquerda = descrição medieval com
      // capitular iluminada; direita = desenho do monstro pelo personagem.
      const firstLetter = esc(b.desc.charAt(0));
      return `<article class="bestiary-card bestiary-spread">
        <div class="bestiary-page-left">
          <div class="bestiary-head"><span class="bestiary-icon" aria-hidden="true">${b.icon}</span>
            <strong>${esc(b.name)}</strong>${inMission ? '<span class="bestiary-badge">⭐ na missão atual</span>' : ''}</div>
          <p class="muted small">${esc(b.type)} · perigo ${esc(b.danger)} · ${esc(b.habitat)}</p>
          <p class="bestiary-desc"><span class="bestiary-dropcap">${firstLetter}</span>${esc(b.desc.slice(1))}</p>
          <p class="small"><strong>Habilidade:</strong> ${esc(b.ability)}</p>
          <p class="small"><strong>Fraqueza:</strong> ${esc(b.weakness)}</p>
          ${b.sound ? `<button class="btn dark small" type="button" data-bestiary-sound="${esc(b.sound)}">🔊 Ouvir</button>` : ''}
        </div>
        <div class="bestiary-page-right">
          <div class="bestiary-sketch">${b.art ? `<img class="bestiary-art" loading="lazy" decoding="async" src="${esc(b.art)}" alt="Desenho oficial de ${esc(b.name)} no bestiário">` : `<span aria-hidden="true">${b.icon}</span>`}<em>desenhado pelo personagem</em></div>
        </div>
      </article>`;
    }).join('') || '<p class="muted">Nenhuma criatura encontrada.</p>'}</div></div></section>`;
}
document.addEventListener('click', (e) => {
  if (e.target.closest?.('[data-bestiary-toggle]')) {
    bestiaryOpen = !bestiaryOpen;
    const box = document.querySelector('.bestiary');
    if (box) { box.outerHTML = bestiaryHtml(); bindBestiary(); }
    return;
  }
  if (e.target.closest?.('[data-party-toggle]')) {
    partyOpen = !partyOpen;
    const body = document.querySelector('.party-body');
    const btn = document.querySelector('[data-party-toggle]');
    if (body) body.hidden = !partyOpen;
    if (btn) { btn.textContent = partyOpen ? '▾ fechar' : '▸ abrir'; btn.setAttribute('aria-expanded', String(partyOpen)); }
    return;
  }
  const b = e.target.closest?.('[data-bestiary-sound]');
  if (!b) return;
  const id = b.dataset.bestiarySound;
  if (window.MesaSound?.bestiary) window.MesaSound.bestiary(id);
  else { const audio = new Audio('/sons/monstro-ogro.mp3'); audio.volume = 0.95; audio.play()?.catch?.(() => {}); }
  b.textContent = '🔊 Tocando…';
  setTimeout(() => { b.textContent = '🔊 Ouvir'; }, 1600);
});
function bindBestiary() {
  const search = $('#bestiarySearch'), type = $('#bestiaryType');
  if (search) search.oninput = () => { bestiaryFilter = search.value; bestiaryPage = 0;
    const box = document.querySelector('.bestiary'); if (!box) return;
    const pos = search.selectionStart; box.outerHTML = bestiaryHtml(); bindBestiary();
    const again = $('#bestiarySearch'); again?.focus(); again?.setSelectionRange(pos, pos); };
  if (type) type.onchange = () => { bestiaryType = type.value; bestiaryPage = 0;
    const box = document.querySelector('.bestiary'); if (!box) return;
    box.outerHTML = bestiaryHtml(); bindBestiary(); };
  const flipTo = (delta) => {
    const total = document.querySelector('.bestiary-nav .bestiary-sub')?.textContent.match(/de (\d+)/);
    const maxPage = total ? Math.max(0, Number(total[1]) - 1) : 0; // Beta 1.0.8: não passa da última página
    bestiaryPage = Math.min(maxPage, Math.max(0, bestiaryPage + delta));
    bestiaryFlip = delta > 0 ? 'flip-next' : 'flip-prev';
    const box = document.querySelector('.bestiary'); if (!box) return;
    box.outerHTML = bestiaryHtml(); bindBestiary();
    setTimeout(() => { bestiaryFlip = ''; }, 250); };
  const prev = $('#bestiaryPrev'), next = $('#bestiaryNext');
  if (prev) prev.onclick = () => flipTo(-1);
  if (next) next.onclick = () => flipTo(1);
  // Som do bestiário por delegação global (registrada uma vez, abaixo):
  // re-render da ficha não mata mais o clique do botão 🔊.
}

function renderCharList(myPlayer) {
  const box = $('#charCards');
  if (!box) return;
  if (!isHost()) {
    // Jogador comum: APENAS a própria ficha, completa e editável — sem lista
    // das outras fichas, sem busca e sem painel do anfitrião. O servidor já
    // manda só o resumo público dos outros personagens.
    const mine = state.characters[myPlayer?.charId];
    box.innerHTML = mine
      ? `<p class="muted small">👤 Apenas a sua ficha aparece aqui. Só você e o anfitrião veem os detalhes dela.</p>`
        + partyHtml(myPlayer) + sheetHtml(mine, myPlayer) + bestiaryHtml()
      : '<p class="muted">Sua ficha ainda não foi carregada.</p>' + bestiaryHtml();
    bindSheetButtons(myPlayer); bindBestiary();
    return;
  }
  if (expandedChars === null) {
    // Anfitrião: tudo recolhido e organizado na lista compacta.
    expandedChars = new Set();
  }
  // Personagens: só quem está na sessão (ausentes só no painel em Configurações).
  const chars = Object.values(state.characters).filter((c) => c.present).sort((a, b) =>
    a.name.localeCompare(b.name, 'pt-BR'));
  const q = charFilter.trim().toLowerCase();
  box.innerHTML = `
    <div class="char-search-row">
      <input id="charSearch" type="search" placeholder="🔎 Buscar ficha por nome ou jogador…"
        value="${esc(charFilter)}" aria-label="Buscar ficha por nome ou jogador">
      <span class="muted small">${chars.length} ficha(s) na sessão · toque na setinha ▼ para abrir</span>
    </div>
    ${chars.map((c) => {
      const open = expandedChars.has(c.id);
      const owner = charOwnerName(c);
      const hay = `${c.name} ${c.cls} ${owner}`.toLowerCase();
      return `<div class="char-row ${open ? 'open' : ''}" data-search="${esc(hay)}" ${q && !hay.includes(q) ? 'hidden' : ''}>
        <button class="char-row-head" type="button" data-toggle-char="${c.id}" aria-expanded="${open}"
          aria-label="${open ? 'Recolher' : 'Expandir'} ficha de ${esc(c.name)}">
          ${avatar(c, 'char-row-thumb')}
          <span class="char-row-main"><strong>${esc(c.name)}</strong>
            <span class="muted small">${esc(c.cls)} · nível ${c.level} · jogador: ${esc(owner)}</span></span>
          <span class="char-row-status ${c.present ? 'on' : 'off'}">${c.present ? '🟢 nesta sessão' : '⚪ ausente'}</span>
          <span class="char-chevron" aria-hidden="true">▼</span>
        </button>
        <div class="char-row-detail" ${open ? '' : 'hidden'}>
          ${open ? sheetHtml(c, myPlayer, { compact: true }) : ''}
        </div>
      </div>`;
    }).join('')}
    <p id="charNoResults" class="muted" ${chars.some((c) => !q || `${c.name} ${c.cls} ${charOwnerName(c)}`.toLowerCase().includes(q)) ? 'hidden' : ''}>
      Nenhuma ficha encontrada para “${esc(charFilter)}”.</p>`;
  document.querySelectorAll('[data-toggle-char]').forEach((b) => b.onclick = () => {
    const id = b.dataset.toggleChar;
    if (editingSheetId === id) return; // não recolhe no meio da edição
    if (expandedChars.has(id)) expandedChars.delete(id); else expandedChars.add(id);
    renderCharList(myPlayer);
  });
  const search = $('#charSearch');
  if (search) search.oninput = () => {
    charFilter = search.value;
    const needle = charFilter.trim().toLowerCase();
    let visible = 0;
    document.querySelectorAll('.char-row').forEach((row) => {
      const show = !needle || row.dataset.search.includes(needle);
      row.hidden = !show;
      if (show) visible++;
    });
    const none = $('#charNoResults');
    if (none) { none.hidden = visible > 0; none.textContent = `Nenhuma ficha encontrada para “${charFilter}”.`; }
  };
  box.insertAdjacentHTML('beforeend', partyHtml(myPlayer) + bestiaryHtml()); // innerHTML+= apagava os cliques de expandir ficha
  bindSheetButtons(myPlayer);
  bindHostSaves(); bindBestiary();
}
// ---------- Pet na ficha: cartão, adoção e edição pelo dono ----------
let petCatalogCache = [];
let petCatalogLoading = false;
function loadPetCatalog() {
  if (petCatalogCache.length || petCatalogLoading || typeof fetch !== 'function') return;
  petCatalogLoading = true;
  fetch('/api/pets').then((r) => r.json()).then((data) => {
    if (Array.isArray(data?.pets)) {
      petCatalogCache = data.pets;
      if (!editingSheetId && typeof render === 'function') render();
    }
  }).catch(() => {}).finally(() => { petCatalogLoading = false; });
}
function petOptionsHtml(selectedId = '', cls = '') {
  loadPetCatalog();
  if (!petCatalogCache.length) return '<option value="">Carregando animais...</option>';
  return petCatalogCache.map((pet) =>
    `<option value="${esc(pet.id)}" ${pet.id === selectedId ? 'selected' : ''}>${esc(pet.icon)} ${esc(pet.name)}${pet.classes.includes(cls) ? ' ⭐' : ''} — ${esc(pet.role)}</option>`).join('');
}
function petCardHtml(c, mine) {
  loadPetCatalog();
  const pet = c.pet;
  if (!pet) {
    if (!mine) return '<h4>🐾 Pet</h4><p class="muted">Sem pet por agora.</p>';
    return `<div class="pet-box"><h4>🐾 Adotar um pet</h4>
      <p class="muted small">Quem já tem ficha também pode ter pet, sem recriar o personagem. O pet tem ficha separada, salva na sua conta: se este personagem morrer, o pet vivo pode ser reutilizado pelo próximo personagem. O pet tem nome, foto, PV próprios, sobe de nível junto com você e ganha uma habilidade nova a cada nível. Em combate age no seu turno; a 0 PV fica inconsciente — mas se apanhar caído, morre de verdade e você precisa de outro pet. ⭐ = sugestão para ${esc(c.cls)}.</p>
      <div class="grid2">
        <label>Animal <select id="petAdoptSpecies-${c.id}">${petOptionsHtml('', c.cls)}</select></label>
        <label>Nome do pet <input id="petAdoptName-${c.id}" maxlength="40" placeholder="Ex.: Bento, Fang, Aurora..."></label>
        <label>Foto do pet (opcional) <input id="petAdoptPhoto-${c.id}" type="file" accept="image/*"></label>
      </div>
      <p class="muted small" id="petAdoptInfo-${c.id}"></p>
      <button class="btn gold" data-adopt-pet="${c.id}" type="button">🐾 Adotar pet</button>
      <p class="muted small">Sem foto, a mesa gera uma imagem realista do animal no estilo da mesa quando ele aparecer em cena.</p>
    </div>`;
  }
  const abilities = (pet.abilities || []).map((a) =>
    `<li><strong>Nível ${a.level} · ${esc(a.name)}:</strong> ${esc(a.desc)}</li>`).join('');
  const allAbilities = (pet.allAbilities || []).map((a) =>
    `<li class="${a.level <= pet.level ? '' : 'muted'}"><strong>Nível ${a.level} · ${esc(a.name)}:</strong> ${esc(a.desc)}${a.level > pet.level ? ' (ainda não liberou)' : ''}</li>`).join('');
  return `<div class="pet-box">
    <h4>🐾 Pet — ${esc(pet.icon)} ${esc(pet.name)} <span class="muted small">${esc(pet.species)} · nível ${pet.level} (sobe junto com ${esc(c.name)}) · ${esc(pet.role)}</span></h4>
    <div class="pet-head">
      <img class="pet-photo ${pet.photo?.startsWith('data:image/') ? '' : 'pet-fallback-art'}" src="${esc(pet.photo?.startsWith('data:image/') ? pet.photo : '/pet.svg')}" alt="Foto de ${esc(pet.name)}" style="object-position:${pet.photoFocus?.x ?? 50}% ${pet.photoFocus?.y ?? 42}%" onerror="this.onerror=null;this.src='/pet.svg'">
      <div>
        <p><strong>${pet.hp}/${pet.maxHp} PV</strong>${pet.unconscious ? ' · 💤 <strong>inconsciente</strong> (não morreu — descanso/cura acorda)' : ''} · CA ${pet.ac} · Ataque ${esc(pet.attack.name)} ${signed(pet.attack.bonus)}, dano 1d${pet.attack.dice}+${pet.attack.dmgBonus}</p>
        <span class="hpbar pet-hpbar"><i style="width:${pet.maxHp ? Math.max(0, pet.hp / pet.maxHp * 100) : 0}%"></i></span>
        <p>${esc(pet.benefit)}</p>
        <p><strong>Especial:</strong> ${esc(pet.special.name)} (nível ${pet.special.unlock}) — ${esc(pet.special.desc)} <strong>${pet.special.available ? '✅ pronto' : pet.level < pet.special.unlock ? '🔒 ainda bloqueado' : '⏳ usado, recarrega no descanso'}</strong></p>
        ${pet.ownerAcBonus ? `<p>🛡️ Protege o dono: <strong>+${pet.ownerAcBonus} de CA</strong> para ${esc(c.name)} enquanto estiver de pé perto dele.</p>` : ''}
        ${pet.nextAbility ? `<p class="muted small">Próxima habilidade: <strong>nível ${pet.nextAbility.level} · ${esc(pet.nextAbility.name)}</strong> — ${esc(pet.nextAbility.desc)}</p>` : '<p class="muted small">🏆 Todas as habilidades liberadas.</p>'}
      </div>
    </div>
    <details class="feature"><summary><strong>Habilidades desbloqueadas</strong></summary><ol class="pet-abilities">${abilities}</ol></details>
    <details class="feature"><summary><strong>Progressão completa nível 1–10</strong></summary><ol class="pet-abilities">${allAbilities}</ol></details>
    ${mine ? `<div class="pet-edit">
      <div class="grid2">
        <label>Nome do pet <input id="petEditName-${c.id}" maxlength="40" value="${esc(pet.name)}"></label>
        <label>Animal <select id="petEditSpecies-${c.id}">${petOptionsHtml(pet.speciesId, c.cls)}</select></label>
        <label>PV atual do pet <input id="petEditHp-${c.id}" type="number" min="0" max="${pet.maxHp}" value="${pet.hp}"></label>
        <label>Trocar foto (opcional) <input id="petEditPhoto-${c.id}" type="file" accept="image/*"></label>
      </div>
      <div class="row wrap">
        <button class="btn gold" data-save-pet="${c.id}" type="button">💾 Salvar pet</button>
        ${pet.photo?.startsWith('data:image/') ? `<button class="btn dark" data-remove-pet-photo="${c.id}" type="button">📷 Remover foto do pet</button>` : ''}
        <button class="btn dark" data-remove-pet="${c.id}" type="button">Remover pet</button>
        ${isHost() ? `<button class="btn gold" data-pet-level-up="${c.id}" type="button">📈 Subir nível do pet (anfitrião/adm)</button>` : ''}
      </div>
      <p class="muted small">Trocar de animal restaura PV e especial do novo pet. Remover pede confirmação.</p>
    </div>` : ''}
  </div>`;
}
async function compressPetPhoto(file) {
  // Foto de pet (Beta 1.5): recorte QUADRADO em alta qualidade centrado na
  // cabeça do animal. Antes a imagem inteira era espremida no teto de
  // tamanho e exibida com corte — cabeça fora do centro e pouca nitidez.
  // Agora: quadrado de até 1200px, cabeça no centro levemente acima do
  // meio, JPEG de qualidade alta descendo só até caber no teto do servidor.
  const bmp = await createImageBitmap(file);
  try {
    let cx = bmp.width / 2, cy = bmp.height * 0.42;
    try {
      if (window.FaceDetector) {
        const faces = await new FaceDetector({ fastMode: true, maxDetectedFaces: 5 }).detect(bmp);
        if (faces?.length) {
          const b = faces.sort((a, b2) => (b2.boundingBox.width * b2.boundingBox.height)
            - (a.boundingBox.width * a.boundingBox.height))[0].boundingBox;
          cx = b.x + b.width / 2; cy = b.y + b.height / 2;
        }
      }
    } catch {}
    const side = Math.min(bmp.width, bmp.height);
    const sx = Math.max(0, Math.min(bmp.width - side, cx - side / 2));
    const sy = Math.max(0, Math.min(bmp.height - side, cy - side * 0.42));
    const MAX_CHARS = 430000; // teto do servidor: 450000
    let best = '';
    for (const size of [1200, 1080, 960, 900, 800, 720]) {
      if (size > side && best) continue;
      const out = Math.min(size, side);
      const canvas = document.createElement('canvas');
      canvas.width = out; canvas.height = out;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, sx, sy, side, side, 0, 0, out, out);
      for (const q of [0.92, 0.9, 0.88, 0.85]) {
        const data = canvas.toDataURL('image/jpeg', q);
        if (!best) best = data;
        if (data.length <= MAX_CHARS) return data;
        if (data.length < best.length) best = data;
      }
    }
    return best;
  } finally { bmp.close?.(); }
}
function readPetPhoto(input, done) {
  const file = input?.files?.[0];
  if (!file) { done('', null); return; }
  if (!file.type.startsWith('image/')) { toast('Escolha um arquivo de imagem para a foto do pet.'); done('', null); return; }
  compressPetPhoto(file)
    .then((photo) => done(photo, { x: 50, y: 42 }))
    .catch(() => pickPhoto(file, (photo) => done(photo, { x: 50, y: 42 })));
}
function bindPetButtons() {
  document.querySelectorAll('[data-adopt-pet]').forEach((b) => {
    const id = b.dataset.adoptPet;
    const select = document.getElementById(`petAdoptSpecies-${id}`);
    const info = document.getElementById(`petAdoptInfo-${id}`);
    const showInfo = () => {
      const pet = petCatalogCache.find((x) => x.id === select?.value);
      if (info && pet) info.textContent = `${pet.icon} ${pet.name}: ${pet.benefit} PV ${pet.level1.maxHp}, CA ${pet.level1.ac}, especial nível ${pet.special.unlock}: ${pet.special.name}. Prós: ${pet.pros.join('; ')}. Contras: ${pet.cons.join('; ')}.`;
    };
    if (select) { select.onchange = showInfo; showInfo(); }
    b.onclick = () => {
      const speciesId = select?.value;
      if (!speciesId) { toast('Escolha um animal primeiro.'); return; }
      const name = document.getElementById(`petAdoptName-${id}`)?.value.trim()
        || petCatalogCache.find((x) => x.id === speciesId)?.name || 'Companheiro';
      readPetPhoto(document.getElementById(`petAdoptPhoto-${id}`), (photo, photoFocus) => {
        send({ type: 'update_sheet', characterId: id,
          fields: { pet: { speciesId, name, photo, photoFocus } } });
        toast(`🐾 ${name} adotado! Ele já aparece na ficha e ao seu lado na cena.`);
      });
    };
  });
  document.querySelectorAll('[data-save-pet]').forEach((b) => b.onclick = () => {
    const id = b.dataset.savePet;
    const speciesId = document.getElementById(`petEditSpecies-${id}`)?.value;
    const name = document.getElementById(`petEditName-${id}`)?.value.trim();
    const hp = +document.getElementById(`petEditHp-${id}`)?.value;
    readPetPhoto(document.getElementById(`petEditPhoto-${id}`), (photo, photoFocus) => {
      send({ type: 'update_sheet', characterId: id,
        fields: { pet: { speciesId, name, hp, hpAdjust: true, explicitHp: true, ...(photo ? { photo, photoFocus } : {}) } } }); // Beta 1.0.11: editar PV do pet salva de verdade
      toast('🐾 Pet salvo e sincronizado!');
    });
  });
  document.querySelectorAll('[data-remove-pet-photo]').forEach((b) => b.onclick = () => {
    const id = b.dataset.removePetPhoto;
    const pet = state.characters[id]?.pet;
    if (!pet) return;
    send({ type: 'update_sheet', characterId: id,
      fields: { pet: { speciesId: pet.speciesId, name: pet.name, hp: pet.hp, hpAdjust: true, explicitHp: true, photo: '', photoFocus: null } } });
    toast('📷 Foto do pet removida — volta a imagem gerada no estilo da mesa.');
  });
  document.querySelectorAll('[data-remove-pet]').forEach((b) => b.onclick = () => {
    if (!confirm('Remover o pet da ficha? Você pode adotar outro depois.')) return;
    send({ type: 'update_sheet', characterId: b.dataset.removePet, fields: { pet: null } });
    toast('Pet removido da ficha.');
  });
}
// Beta 1.0.4: tooltip COMPLETO do item (dano, defesa, bônus, durabilidade)
function itemTooltip(c, x) {
  const name = String(x?.name || '');
  const notes = String(x?.notes || '');
  const rarity = /lendári/i.test(name) ? 'Lendário — nível mínimo 10' : /épic/i.test(name) ? 'Épico — nível mínimo 5'
    : /raro|mágic/i.test(name + notes) ? 'Raro/mágico' : /incomum|bom|reforçad/i.test(name) ? 'Incomum' : 'Comum';
  const weaponDice = [[/machado grande|machado de duas|machado colossal/i,'1d12+3'],[/espada grande/i,'2d6'],[/arco longo/i,'1d8'],
    [/machado/i,'1d8'],[/espada longa|katana/i,'1d8'],[/espada curta|adaga/i,'1d6'],[/lança|azagaia/i,'1d6'],
    [/arco/i,'1d6'],[/cajado|bordão/i,'1d6'],[/maça|martelo/i,'1d6'],[/besta/i,'1d8']];
  const isWeapon = weaponDice.some(([re]) => re.test(name));
  const atkMatch = c?.attack && (name.toLowerCase().includes(String(c.attack.name).toLowerCase().split(' ')[0])
    || String(c.attack.name).toLowerCase().includes(name.toLowerCase().split(' ')[0]));
  const dice = atkMatch ? `1d${c.attack.dice}` : weaponDice.find(([re]) => re.test(name))?.[1];
  const dmgBonus = atkMatch && c.attack.dmgBonus ? (c.attack.dmgBonus > 0 ? `+${c.attack.dmgBonus}` : `${c.attack.dmgBonus}`) : '';
  const bonusText = [...`${name} ${notes}`.matchAll(/([+-]\d+%?\s*(?:de\s*)?(?:ataque|defesa|dano|mana|cura|CA))/gi)].map((m) => m[1]).join(', ');
  const defense = /escudo/i.test(name) ? '+2 de defesa (CA)' : /armadura pesada|placas/i.test(name) ? 'defesa alta (armadura pesada)'
    : /armadura/i.test(name) ? 'defesa da armadura equipada' : '';
  const dur = x?.durability == null ? (isWeapon ? (c?.equipmentDurability ?? 100) : 100) : x.durability;
  const size = /(machado grande|machado de duas|machado colossal|espada grande|arco longo|cajado)/i.test(name) ? 8
    : /(arco|machado|lança|alabarda)/i.test(name) ? 6 : 1;
  return [`${name} ×${x?.qty || 1} — ${rarity}`,
    dice ? `Dano: ${dice}${dmgBonus}${atkMatch ? ` · ataque ${c.attack.bonus >= 0 ? '+' : ''}${c.attack.bonus}` : ''}` : '',
    defense ? `Defesa: ${defense}` : '',
    bonusText ? `Bônus: ${bonusText}` : 'Bônus: nenhum bônus mágico escrito',
    notes,
    `Durabilidade: ${dur}% · já usado ${x?.uses || 0} vez(es)${dur <= 0 ? ' · QUEBRADO (dano/defesa reduzidos, ferreiro conserta)' : ''}`,
    `Ocupa ${size} espaço(s) na mochila${x?.attuned ? ' · sintonizado (bônus conta em batalha)' : ''}. Todos os bônus contam em batalha equipado/sintonizado.`]
    .filter(Boolean).join('\n');
}
// Beta 1.0.4: inventário em aba própria, fora da ficha expansível
function usedSpaces(c) {
  return (c.inventory || []).reduce((sum, x) => {
    const base = /(machado grande|machado de duas|machado colossal|espada grande|arco longo|cajado)/i.test(x.name) ? 8
      : /(arco|machado|lança|alabarda)/i.test(x.name) ? 6 : 1;
    return sum + (base > 1 ? base * Math.max(1, x.qty || 1) : 1);
  }, 0);
}
function inventoryHtml(c) {
  return `<div class="card inventory-card"><h3>🎒 Inventário de ${esc(c.name)}</h3>
    <h4>🧍 Equipamentos (arraste itens para os espaços)</h4>
    <div class="equip-silhouette" aria-label="Equipamentos ao redor do personagem">
      <div class="equip-figure" aria-hidden="true">🧍</div>
      ${[['head','🎩 Cabeça/capacete'],['accessory','💎 Amuleto/joia'],['right','✋ Mão direita'],['body','🛡️ Armadura/corpo'],['left','🤚 Mão esquerda']].map(([slot,label]) =>
      `<div class="equip-slot equip-${slot} ${(slot === 'right' || slot === 'left') && (c.equipmentDurability ?? 100) <= 0 && c.equipmentSlots?.[slot] ? 'weapon-broken' : ''}" data-equip-slot="${slot}" title="${(slot === 'right' || slot === 'left') && (c.equipmentDurability ?? 100) <= 0 ? '💔 Arma quebrada — dano reduzido. Leve ao ferreiro (a partir de 5 moedas).' : label}"><span>${label}</span><strong>${esc(c.equipmentSlots?.[slot] || '— vazio —')}${c.equipmentSlots?.[slot] ? ` <button class="btn small" type="button" data-unequip-slot="${slot}" aria-label="Retirar ${esc(c.equipmentSlots[slot])} e voltar para a mochila">↩️ Retirar p/ mochila</button>` : ''}${(slot === 'right' || slot === 'left') && (c.equipmentDurability ?? 100) <= 0 && c.equipmentSlots?.[slot] ? ' 💔 QUEBRADA' : ''}</strong></div>`).join('')}
    </div>
    <p class="muted small">Arma de duas mãos/cajado ocupa as duas mãos. Bônus escritos no item (+10% dano, +10% mana, +1 defesa, cura) valem de verdade equipados.</p>
    <h4>🎒 Mochila (grade ${(c.backpackSize || 10)}×${(c.backpackSize || 10)} — ${usedSpaces(c)}/${(c.backpackSize || 10) * (c.backpackSize || 10)} espaços)</h4>
    ${(c.inventory || []).reduce((sum, x) => sum + (/(machado grande|machado de duas|machado colossal|espada grande|arco longo|cajado)/i.test(x.name) ? 8 : /(arco|machado|lança|alabarda)/i.test(x.name) ? 6 : 1), 0) >= (c.backpackSize || 10) * (c.backpackSize || 10) ? '<div class="backpack-full" role="alert">⚠️ Mochila cheia! Esvazie a mochila (venda, descarte no lixeiro ou use itens) ou compre uma mochila maior (10x10 → 12x12 → 14x14).</div>' : ''}
    <p class="muted small">Arraste, toque ou aperte Enter num item para equipar; arraste para vender ou descartar. Espaços livres: ${Math.max(0, (c.backpackSize || 10) * (c.backpackSize || 10) - usedSpaces(c))}.</p>
    <div class="backpack-grid">${Array.from({ length: Math.min((c.backpackSize || 10) * (c.backpackSize || 10), Math.max(c.backpackSize || 10, Math.ceil(((c.inventory || []).length + 1) / (c.backpackSize || 10)) * (c.backpackSize || 10))) }, (_, i) => {
      const it = (c.inventory || [])[i];
      if (!it) return '<div class="backpack-slot empty"></div>';
      const icon = /poção|cura/i.test(it.name) ? '🧪' : /espada/i.test(it.name) ? '⚔️' : /arco|flecha/i.test(it.name) ? '🏹'
        : /cajado/i.test(it.name) ? '🪄' : /armadura/i.test(it.name) ? '🛡️' : /anel|joia|amuleto/i.test(it.name) ? '💎'
        : /orbe|bola/i.test(it.name) ? '🔮' : /tocha/i.test(it.name) ? '🔦' : /comida|ração|hidromel/i.test(it.name) ? '🍖' : '🎒';
      const size = /(machado grande|machado de duas|machado colossal|espada grande|arco longo|cajado)/i.test(it.name) ? 8
        : /(arco|machado|lança|alabarda)/i.test(it.name) ? 6 : 1;
      const dur = it.durability == null ? 100 : it.durability;
      const tip = itemTooltip(c, it) + '\nArraste para equipar ou vender.';
      return `<div class="backpack-slot${dur <= 0 ? ' broken' : ''}" draggable="true" tabindex="0" role="button" aria-label="Equipar ${esc(it.name)} (toque ou Enter)" data-equip-item="${esc(it.name)}" style="grid-row:span ${Math.min(size, 4)}" title="${esc(tip)}"><span class="backpack-icon">${icon}</span><small class="backpack-name">${esc(it.name)}${(it.qty || 1) > 1 ? ` ×${it.qty}` : ''}${size > 1 ? ` (${size} esp.)` : ''}</small><span class="durability-bar" aria-label="Durabilidade ${dur}%"><i style="width:${dur}%"></i></span><small class="durability-label">${dur}% · usado ${it.uses || 0}x</small></div>`;
    }).join('')}</div>
    <div id="trashDrop" class="trash-drop" title="Arraste itens aqui para descartar">🗑️</div>
    <h4>🎒 Inventário e moedas</h4>
    <p class="coins-line">🪙 CP <strong>${c.coins?.cp || 0}</strong> · SP <strong>${c.coins?.sp || 0}</strong> · EP <strong>${c.coins?.ep || 0}</strong> · GP <strong>${c.gold ?? c.coins?.gp ?? 15} po</strong> · PP <strong>${c.coins?.pp || 0}</strong></p>
    ${c.inventory?.length ? `<ul class="sheet-list">${c.inventory.map((x) =>
      `<li><strong>${esc(x.name)}</strong> ×${x.qty || 1}${x.weight ? ` <span class="muted small">(${x.weight} lb cada)</span>` : ''}${x.attuned ? ' ✨ <span class="muted small">item mágico sintonizado</span>' : x.magic ? ' ✨ <span class="muted small">item mágico</span>' : ''}${x.notes ? `<br><span class="muted small">${esc(x.notes)}</span>` : ''}</li>`).join('')}</ul>`
      : '<p class="muted">Inventário vazio.</p>'}
    <p class="muted small">Peso carregado: ${c.carry?.weightLb ?? 0} lb (${c.carry?.weightKg ?? 0} kg) · sobrecarga a partir de ${c.carry?.encumberedLb ?? '—'} lb · empurrar/arrastar/levantar até ${c.carry?.pushDragLiftLb ?? '—'} lb</p>
  </div>`;
}

// Beta 1.0.4: pet em aba própria, fora da ficha e do inventário
function petHtml(c) {
  return `<div class="card pet-card-wrap"><h3>🐾 Pet de ${esc(c.name)}</h3>${petCardHtml(c, true)}
    <div class="equip-slot" id="petEquipSlot"><span>🐾 Pet equipado (guardar/soltar/trocar em luta custa a ação/turno)</span>
      <strong>${c.pet ? `${esc(c.pet.name)} (${esc(c.pet.species || '')})` : '— nenhum —'}</strong>
      ${c.pet ? `<button class="btn small" type="button" data-pet-store="1">🔮 Guardar ${esc(c.pet.name)} no orbe</button>
        <button class="btn small" type="button" data-pet-release="${esc(c.pet.name)}">🕊️ Soltar ${esc(c.pet.name)} para a natureza</button>` : ''}
      ${(c.storedPets || []).map((x) => `<button class="btn small" type="button" data-pet-swap="${esc(x.name)}">🔮 Trocar/soltar ${esc(x.name)} do orbe</button>
        <button class="btn small" type="button" data-pet-release="${esc(x.name)}">Soltar ${esc(x.name)}</button>`).join('')}
      <span class="muted small">Criaturas: ${(c.pet ? 1 : 0) + (c.storedPets || []).length}/5</span>
    </div>
    <p>🔮 Orbes de Vínculo (captura): <strong>${c.captureBalls ?? 2}</strong>${c.storedPets?.length ? ` · Pets guardados nos orbes: ${c.storedPets.map((x) => esc(x.name)).join(', ')} (escreva "soltar NOME do orbe" para trocar)` : ''}</p>
  </div>`;
}

function sheetHtml(c, myPlayer, opts = {}) {
  const mine = c.ownerId === me.playerId;
  return `<div class="${opts.compact ? 'char-sheet' : 'card char-card'}">${opts.compact ? '' : `${avatar(c, 'char-portrait')}<h3>${esc(c.name)}</h3>`}
    <p>${esc(c.species ? c.species + ' · ' : '')}${esc(c.cls)}${c.subclass ? ` · ${esc(c.subclass)}` : ''} · nível ${c.level} · proficiência +${c.profBonus ?? 2}${c.backgroundName ? ` · antecedente ${esc(c.backgroundName)}` : ''}</p>
    ${[c.alignment && `Alinhamento: ${esc(c.alignment)}`, c.faith && `Fé: ${esc(c.faith)}`,
      c.gender && `Gênero: ${esc(c.gender)}`, c.size && `Tamanho: ${esc(c.size)}`].filter(Boolean).length
      ? `<p class="muted">${[c.alignment && `Alinhamento: ${esc(c.alignment)}`, c.faith && `Fé: ${esc(c.faith)}`,
        c.gender && `Gênero: ${esc(c.gender)}`, c.size && `Tamanho: ${esc(c.size)}`].filter(Boolean).join(' · ')}</p>` : ''}
    <p>${c.present
      ? '<span class="badge-present">🟢 nesta sessão</span>'
      : '<span class="badge-absent">⚪ ausente nesta sessão — ficha salva</span>'}</p>
    <p><strong>${c.hp}/${c.maxHp} PV</strong>${c.tempHp ? ` (+${c.tempHp} temporários)` : ''} · CA ${c.effectiveAc ?? c.ac}${c.pet?.ownerAcBonus ? ` (inclui +${c.pet.ownerAcBonus} do pet)` : ''} · Iniciativa ${signed(c.init)} · Deslocamento ${c.speed ?? 9} m${c.heroicInspiration ? ' · ✨ Inspiração Heroica disponível' : ''}${c.conditions?.length ? `<br>⚠️ Condições: <strong>${esc(c.conditions.join(', '))}</strong>` : ''}${c.nextTestBonus ? `<br>✨ Vantagem narrativa: +${c.nextTestBonus} no próximo teste` : ''}<br><span class="muted small">Dados de Vida: ${c.hitDice?.remaining ?? c.level}/${c.hitDice?.total ?? c.level} d${c.hitDice?.die ?? 8} · ${hungerBarHtml(c)} · ${Math.floor((c.minutesSinceMeal ?? 120) / 60)}h sem comer (${(c.minutesSinceMeal ?? 120) < 360 ? 'ainda não afeta testes — afeta após 6h' : (c.hunger ?? 25) >= 70 ? 'faminto: −2 nos testes' : (c.hunger ?? 25) >= 45 ? 'com fome: −1 nos testes' : 'sem penalidade agora'}) · 🏆 Vitórias: ${c.wins || 0} (${(c.wins || 0) >= 5 ? 'temido — impõe medo e é menos assaltado' : 'construindo fama'}) · 🌟 Reputação: ${esc(state?.story?.reputation?.label || 'conhecido')} · 🔨 Arma nível ${c.weaponLevel || 1} (durabilidade ${c.equipmentDurability ?? 100}%) · Testes de morte: ${c.deathSaves?.s || 0} sucesso(s), ${c.deathSaves?.f || 0} falha(s)${c.dead ? ' · 💀 morto' : c.stable ? ' · estabilizado' : ''}</span></p>
    ${xpBarHtml(c)}
    <p class="muted small">🐾 Seu pet fica na aba <strong>🐾 Pet</strong>.</p>
    <div class="sheet-grid">${Object.entries(c.attrs).map(([k, v]) =>
      `<span class="attr-box"><strong>${k}</strong> ${v}<br><span class="muted">${signed(modOf(v))}</span></span>`).join('')}</div>
    <p>Ataque principal: <strong>${esc(c.attack.name)}</strong> ${signed(c.attack.bonus)}, dano d${c.attack.dice}${c.attack.dmgBonus ? signed(c.attack.dmgBonus) : ''}</p>
    ${c.attacks?.length ? `<h4>⚔️ Ataques e truques de ataque</h4><ul class="sheet-list">${c.attacks.map((a) =>
      `<li><strong>${esc(a.name)}</strong> ${esc(a.hit)} · ${esc(a.damage)}${a.notes ? ` <span class="muted small">(${esc(a.notes)})</span>` : ''}</li>`).join('')}</ul>` : ''}
    <h4>🛡️ Resistências e passivos</h4>
    <div class="skill-list">${(c.savingThrows || []).map((x) =>
      `<span class="${x.proficient ? 'skill-prof' : 'muted'}">${x.proficient ? '●' : '○'} ${esc(x.attr)} ${signed(x.bonus)}</span>`).join('')}</div>
    <p class="muted small">Passivos — Percepção ${c.passives?.perception ?? '—'} · Intuição ${c.passives?.insight ?? '—'} · Investigação ${c.passives?.investigation ?? '—'}</p>
    ${c.defenses?.length ? `<p><strong>Defesas:</strong> ${c.defenses.map(esc).join(' · ')}</p>` : ''}
    ${c.senses?.length ? `<p><strong>Sentidos:</strong> ${c.senses.map(esc).join(' · ')}</p>` : ''}
    ${(c.proficiencies?.armor?.length || c.proficiencies?.weapons?.length || c.proficiencies?.tools?.length || c.proficiencies?.languages?.length)
      ? `<h4>🎓 Proficiências e idiomas</h4>
        ${c.proficiencies.armor?.length ? `<p><strong>Armaduras:</strong> ${c.proficiencies.armor.map(esc).join(', ')}</p>` : ''}
        ${c.proficiencies.weapons?.length ? `<p><strong>Armas:</strong> ${c.proficiencies.weapons.map(esc).join(', ')}</p>` : ''}
        ${c.proficiencies.tools?.length ? `<p><strong>Ferramentas:</strong> ${c.proficiencies.tools.map(esc).join(', ')}</p>` : ''}
        ${c.proficiencies.languages?.length ? `<p><strong>Idiomas:</strong> ${c.proficiencies.languages.map(esc).join(', ')}</p>` : ''}` : ''}
    ${c.resources?.length ? `<h4>Recursos</h4>${c.resources.map((r) => `<p><strong>${esc(r.name)}:</strong> ${esc(r.value)}<br><span class="muted small">${esc(r.desc)}</span></p>`).join('')}` : ''}
    <h4>Perícias</h4>
    <div class="skill-list">${(c.skills || []).map((s) =>
      `<span class="${s.proficient ? 'skill-prof' : 'muted'}">${s.proficient ? '●' : '○'} ${esc(s.name)} ${signed(s.bonus)}</span>`).join('')}</div>
    ${featuresHtml(c.features, 'Todas as habilidades', c.level)}
    ${c.spellDetails?.length ? `<h4>✨ Magias${c.spellcastingDerived?.class ? ` — ${esc(c.spellcastingDerived.class)}` : ''}${c.spellcastingDerived?.saveDc != null ? ` · CD ${c.spellcastingDerived.saveDc} · ataque ${signed(c.spellcastingDerived.attackBonus)}` : ''}</h4>
      <ul class="sheet-list">${c.spellDetails.map((x) => `<li><strong>${esc(x.name)}</strong>${x.prepared === false ? ' <span class="muted small">(não preparada)</span>' : ''}${[x.source, x.saveAtk, x.time, x.range, x.components, x.duration, x.page, x.notes].filter(Boolean).length
        ? `<br><span class="muted small">${[x.source, x.saveAtk, x.time, x.range, x.components, x.duration, x.page, x.notes].filter(Boolean).map(esc).join(' · ')}</span>` : ''}</li>`).join('')}</ul>`
      : c.spells?.length ? `<h4>Magias</h4><p>${c.spells.map(esc).join(' · ')}</p>` : ''}
    <p class="muted small">🎒 Equipamentos, mochila e moedas ficam na aba <strong>🎒 Inventário</strong>.</p>
    ${appearanceLine(c) ? `<h4>🧍 Características físicas</h4><p>${esc(appearanceLine(c))}</p>` : ''}
    ${c.personality?.traits ? `<h4>🎭 Traços de personalidade</h4><p class="muted">${esc(c.personality.traits)}</p>` : ''}
    ${c.personality?.ideals ? `<h4>💡 Ideais</h4><p class="muted">${esc(c.personality.ideals)}</p>` : ''}
    ${c.personality?.bonds ? `<h4>🤝 Vínculos</h4><p class="muted">${esc(c.personality.bonds)}</p>` : ''}
    ${c.personality?.flaws ? `<h4>⚠️ Fraquezas</h4><p class="muted">${esc(c.personality.flaws)}</p>` : ''}
    ${c.allies ? `<h4>🏰 Aliados e organizações</h4><p class="muted">${esc(c.allies)}</p>` : ''}
    ${c.background ? `<h4>📖 História / background</h4><p class="muted">${esc(c.background)}</p>` : ''}
    ${c.notes ? `<h4>🗒️ Notas adicionais</h4><p class="muted">${esc(c.notes)}</p>` : ''}
    <p class="muted">Objetivo: ${esc(c.objective || 'a definir')} · Jogador: ${esc(state.players[c.ownerId]?.name || c.ownerName || 'livre')}</p>
    ${mine ? `<div class="photo-actions">
      <button class="btn gold" data-my-photo="1" type="button">📷 ${c.photo?.startsWith('data:image/') ? 'Trocar minha foto' : 'Colocar minha foto'}</button>
      ${c.photo?.startsWith('data:image/') ? '<button class="btn dark" data-remove-photo="1" type="button">Usar retrato padrão</button>' : ''}
      <button class="btn gold" data-edit-sheet="${c.id}" type="button">✏️ Editar minha ficha</button>
      <button class="btn dark" data-save-my-sheet="1" type="button">💾 Salvar minha ficha no computador</button>
    </div><div id="sheetEditBox"></div>` : ''}</div>`;
}
function bindSheetButtons(myPlayer) {
  document.querySelectorAll('[data-my-photo]').forEach((b) => b.onclick = () => $('#myPhotoInput').click());
  document.querySelectorAll('[data-remove-photo]').forEach((b) => b.onclick = () => {
    const myChar = state.characters[state.players[me.playerId]?.charId];
    if (myChar) { myChar.photo = DEFAULT_ART[myChar.id] || ''; render(); }
    send({ type:'set_photo', photo: '' });
    toast('Retrato padrão restaurado.');
  });
  document.querySelectorAll('[data-save-my-sheet]').forEach((b) => b.onclick = () => {
    send({ type: 'export_my_character' }); toast('💾 Baixando sua ficha completa…');
  });
  document.querySelectorAll('[data-edit-sheet]').forEach((b) => b.onclick = () => openSheetEditor(state.characters[b.dataset.editSheet]));
  bindPetButtons();
}
function openSheetEditor(c) {
  editingSheetId = c.id;
  const box = $('#sheetEditBox');
  if (!box) return;
  box.innerHTML = `<form id="sheetForm" class="sheet-form">
    <h4>✏️ Editar ficha de ${esc(c.name)}</h4>
    <div class="grid2">
      <label>Nome <input id="sfName" value="${esc(c.name)}"></label>
      <label>Classe <input id="sfCls" value="${esc(c.cls)}"></label>
      <label>Subclasse <input id="sfSubclass" value="${esc(c.subclass || '')}"></label>
      <label>PV atual <input id="sfHp" type="number" min="0" value="${c.hp}"></label>
      <label>PV máximo <input id="sfMaxHp" type="number" min="1" value="${c.maxHp}"></label>
      <label>CA <input id="sfAc" type="number" min="5" max="30" value="${c.ac}"></label>
      <label>Iniciativa <input id="sfInit" type="number" value="${c.init}"></label>
      <label>Deslocamento (m) <input id="sfSpeed" type="number" step="0.5" value="${c.speed ?? 9}"></label>
      <label>PV temporários <input id="sfTempHp" type="number" min="0" value="${c.tempHp || 0}"></label>
      <label>Antecedente <input id="sfBackgroundName" value="${esc(c.backgroundName || '')}"></label>
      <label>Alinhamento <input id="sfAlignment" value="${esc(c.alignment || '')}"></label>
      <label>Fé / divindade <input id="sfFaith" value="${esc(c.faith || '')}"></label>
      <label>Gênero <input id="sfGender" value="${esc(c.gender || '')}"></label>
      <label>Tamanho <input id="sfSize" value="${esc(c.size || '')}"></label>
      <label class="check"><input id="sfHeroicInspiration" type="checkbox" ${c.heroicInspiration ? 'checked' : ''}> Inspiração Heroica disponível</label>
      <label>Resistências proficientes <input id="sfSavingThrows" value="${esc((c.savingThrowsProficient || []).join(', '))}" placeholder="FOR, DES"></label>
    </div>
    <div class="grid3">
      <label>CP (cobre) <input id="sfCoinCp" type="number" min="0" value="${c.coins?.cp || 0}"></label>
      <label>SP (prata) <input id="sfCoinSp" type="number" min="0" value="${c.coins?.sp || 0}"></label>
      <label>EP (electro) <input id="sfCoinEp" type="number" min="0" value="${c.coins?.ep || 0}"></label>
      <label>GP / ouro (po) <input id="sfGold" type="number" min="0" value="${c.gold ?? 15}"></label>
      <label>PP (platina) <input id="sfCoinPp" type="number" min="0" value="${c.coins?.pp || 0}"></label>
    </div>
    <div class="grid3">${Object.entries(c.attrs).map(([k, v]) =>
      `<label>${k} <input id="sfAttr${k}" type="number" min="3" max="24" value="${v}"></label>`).join('')}</div>
    <div class="grid2">
      <label>Ataque <input id="sfAttackName" value="${esc(c.attack.name)}"></label>
      <label>Bônus de ataque <input id="sfAttackBonus" type="number" value="${c.attack.bonus}"></label>
      <label>Dado de dano <select id="sfAttackDice">${[4,6,8,10,12,20].map((d) =>
        `<option ${d === c.attack.dice ? 'selected' : ''}>${d}</option>`).join('')}</select></label>
      <label>Bônus de dano <input id="sfDmgBonus" type="number" value="${c.attack.dmgBonus}"></label>
    </div>
    <fieldset><legend>Perícias com proficiência</legend><div class="skill-checks">
      ${(c.skills || []).map((s) => `<label class="check"><input type="checkbox" data-skill="${esc(s.name)}" ${s.proficient ? 'checked' : ''}> ${esc(s.name)}</label>`).join('')}
    </div></fieldset>
    <div class="grid2">
      <label>Defesas (uma por linha) <textarea id="sfDefenses" rows="2">${esc((c.defenses || []).join('\n'))}</textarea></label>
      <label>Sentidos (um por linha) <textarea id="sfSenses" rows="2">${esc((c.senses || []).join('\n'))}</textarea></label>
      <label>Proficiências — armaduras <textarea id="sfProfArmor" rows="2">${esc((c.proficiencies?.armor || []).join('\n'))}</textarea></label>
      <label>Proficiências — armas <textarea id="sfProfWeapons" rows="2">${esc((c.proficiencies?.weapons || []).join('\n'))}</textarea></label>
      <label>Proficiências — ferramentas <textarea id="sfProfTools" rows="2">${esc((c.proficiencies?.tools || []).join('\n'))}</textarea></label>
      <label>Idiomas <textarea id="sfProfLanguages" rows="2">${esc((c.proficiencies?.languages || []).join('\n'))}</textarea></label>
    </div>
    <label>🎒 Inventário detalhado (um item por linha: Nome | qtd 2 | 5 lb | notas | sintonizado)
      <textarea id="sfInventory" rows="6">${esc((c.inventory || []).map(inventoryLine).join('\n'))}</textarea></label>
    <label>⚔️ Ataques (um por linha: Nome | acerto | dano/tipo | notas)
      <textarea id="sfAttacks" rows="4">${esc((c.attacks || []).map(attackLine).join('\n'))}</textarea></label>
    <label>✨ Magias detalhadas (uma por linha: Nome | fonte | CD/ataque | tempo | alcance | componentes | duração | página | notas)
      <textarea id="sfSpellDetails" rows="5">${esc((c.spellDetails || []).map(spellDetailLine).join('\n'))}</textarea></label>
    <div class="grid2">
      <label>Classe de conjuração <input id="sfSpellClass" value="${esc(c.spellcasting?.class || '')}"></label>
      <label>Atributo de conjuração <input id="sfSpellAbility" value="${esc(c.spellcasting?.ability || '')}"></label>
      <label>CD de magia <input id="sfSpellDc" type="number" value="${c.spellcasting?.saveDc ?? ''}"></label>
      <label>Bônus de ataque de magia <input id="sfSpellAtk" type="number" value="${c.spellcasting?.attackBonus ?? ''}"></label>
    </div>
    <fieldset><legend>🧍 Características físicas (o Mestre usa para narrar sua aparência)</legend>
      <div class="grid2">${APPEARANCE_KEYS.map((k) => `
        <label>${APPEARANCE_LABELS[k]} <input id="sfApp-${k}" value="${esc(c.appearance?.[k] || '')}" placeholder="Escolha na criação ou escreva aqui"></label>`).join('')}
      </div></fieldset>
    <div class="grid2">
      <label>Traços de personalidade <textarea id="sfTraits" rows="3">${esc(c.personality?.traits || '')}</textarea></label>
      <label>Ideais <textarea id="sfIdeals" rows="3">${esc(c.personality?.ideals || '')}</textarea></label>
      <label>Vínculos <textarea id="sfBonds" rows="3">${esc(c.personality?.bonds || '')}</textarea></label>
      <label>Fraquezas <textarea id="sfFlaws" rows="3">${esc(c.personality?.flaws || '')}</textarea>
      <label>Aliados e organizações <textarea id="sfAllies" rows="3">${esc(c.allies || '')}</textarea>
      <label>Notas adicionais <textarea id="sfNotes" rows="3">${esc(c.notes || '')}</textarea>
    </div>
    <label>História / background <textarea id="sfBackground" rows="4">${esc(c.background || '')}</textarea></label>
    <label>Objetivo <input id="sfObjective" value="${esc(c.objective || '')}"></label>
    <div class="row wrap">
      <button class="btn gold" type="submit">💾 Salvar ficha</button>
      <button class="btn dark" type="button" id="sfCancel">Cancelar</button>
    </div>
    <p class="muted small">Salvar sincroniza para todos na sala e vale no combate (PV, CA e bônus novos).</p>
  </form>`;
  $('#sfCancel').onclick = () => { editingSheetId = null; render(); };
  $('#sheetForm').onsubmit = (e) => {
    e.preventDefault();
    send({ type: 'update_sheet', characterId: c.id, fields: {
      name: $('#sfName').value, cls: $('#sfCls').value, subclass: $('#sfSubclass').value,
      hp: +$('#sfHp').value, maxHp: +$('#sfMaxHp').value, ac: +$('#sfAc').value,
      init: +$('#sfInit').value, speed: +$('#sfSpeed').value, gold: +$('#sfGold').value,
      attrs: Object.fromEntries(['FOR','DES','CON','INT','SAB','CAR'].map((k) => [k, +$('#sfAttr' + k).value])),
      attack: { name: $('#sfAttackName').value, bonus: +$('#sfAttackBonus').value,
        dice: +$('#sfAttackDice').value, dmgBonus: +$('#sfDmgBonus').value },
      skillsProficient: [...document.querySelectorAll('[data-skill]:checked')].map((x) => x.dataset.skill),
      tempHp: +$('#sfTempHp').value, heroicInspiration: $('#sfHeroicInspiration').checked,
      backgroundName: $('#sfBackgroundName').value, alignment: $('#sfAlignment').value,
      faith: $('#sfFaith').value, gender: $('#sfGender').value, size: $('#sfSize').value,
      savingThrowsProficient: $('#sfSavingThrows').value.split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean),
      defenses: $('#sfDefenses').value, senses: $('#sfSenses').value,
      proficiencies: { armor: $('#sfProfArmor').value, weapons: $('#sfProfWeapons').value,
        tools: $('#sfProfTools').value, languages: $('#sfProfLanguages').value },
      inventory: $('#sfInventory').value.split('\n').map((x) => x.trim()).filter(Boolean),
      coins: { cp: +$('#sfCoinCp').value, sp: +$('#sfCoinSp').value, ep: +$('#sfCoinEp').value,
        gp: +$('#sfGold').value, pp: +$('#sfCoinPp').value },
      attacks: $('#sfAttacks').value.split('\n').map((x) => x.trim()).filter(Boolean),
      spellDetails: $('#sfSpellDetails').value.split('\n').map((x) => x.trim()).filter(Boolean),
      spellcasting: { class: $('#sfSpellClass').value, ability: $('#sfSpellAbility').value,
        saveDc: $('#sfSpellDc').value === '' ? null : +$('#sfSpellDc').value,
        attackBonus: $('#sfSpellAtk').value === '' ? null : +$('#sfSpellAtk').value },
      personality: { traits: $('#sfTraits').value, ideals: $('#sfIdeals').value,
        bonds: $('#sfBonds').value, flaws: $('#sfFlaws').value },
      allies: $('#sfAllies').value, notes: $('#sfNotes').value,
      background: $('#sfBackground').value, objective: $('#sfObjective').value,
      appearance: Object.fromEntries(APPEARANCE_KEYS.map((k) => [k, $('#sfApp-' + k)?.value || ''])),
    } });
    editingSheetId = null;
    toast('💾 Ficha salva e sincronizada para todos!');
  };
  box.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// ---------- Level Up de verdade: XP, antes/depois, escolhas recomendadas ----------
function renderLevelCards(myPlayer) {
  $('#xpGrantBox').innerHTML = isHost() ? `<div class="card">
    <h3>⭐ Conceder XP (anfitrião)</h3>
    <p class="muted small">O Mestre já concede XP igual só para quem está presente após combates, pistas e capítulos. Aqui você concede manualmente por um marco.</p>
    <div class="row wrap">
      <input id="xpAmount" type="number" min="1" value="100" style="max-width:130px" aria-label="Quantidade de XP">
      <input id="xpReason" placeholder="Motivo (ex.: salvaram a aldeia)" style="flex:1;min-width:180px">
      <button class="btn gold" id="xpGrantBtn" type="button">Conceder XP para os presentes</button>
    </div></div>` : '';
  const grantBtn = $('#xpGrantBtn');
  if (grantBtn) grantBtn.onclick = () => send({ type: 'grant_xp', amount: +$('#xpAmount').value, reason: $('#xpReason').value || 'marco da campanha' });

  const levelChars = isHost()
    ? Object.values(state.characters).filter((c) => c.present)
    : [state.characters[myPlayer?.charId]].filter(Boolean);
  $('#levelCards').innerHTML = levelChars.map((c) => {
    const p = c.nextLevelPreview, mine = c.ownerId === me.playerId;
    if (!p) return `<div class="card char-card">${avatar(c, 'char-portrait')}<h3>${esc(c.name)} — nível ${c.level}</h3>
      ${xpBarHtml(c)}<p>♾️ A saga não tem teto de nível: continue ganhando XP.</p>${featuresHtml(c.features, 'Todas as habilidades', c.level)}</div>`;
    const choices = p.choices?.length ? `<h4>Escolha do nível ${p.level}</h4>` + p.choices.map((ch) =>
      `<label class="choice-card"><input type="radio" name="choice-${c.id}" value="${esc(ch.id)}" ${ch.recommended ? 'checked' : ''}>
        <span><strong>${esc(ch.name)}</strong>${ch.recommended ? ' <span class="badge-up">⭐ recomendado</span>' : ''}<br>
        ${esc(ch.desc)}${ch.reason ? `<br><span class="muted small">Por quê: ${esc(ch.reason)}</span>` : ''}</span></label>`).join('') : '';
    return `<div class="card char-card">${avatar(c, 'char-portrait')}<h3>${esc(c.name)} — nível ${c.level}</h3>
      <p>${c.present ? '<span class="badge-present">🟢 nesta sessão</span>' : '<span class="badge-absent">⚪ ausente nesta sessão — ficha salva</span>'}</p>
      <p>Objetivo: ${esc(c.objective || 'a definir com o jogador')}</p>
      ${xpBarHtml(c)}
      <p>${p.canLevelUp
        ? `<strong class="gold-text">✅ Pode subir para o nível ${p.level} agora!</strong>`
        : `⏳ Ainda não pode subir: faltam <strong>${p.missing} XP</strong> (precisa de ${p.xpNeeded} XP). O Mestre concede XP após combates, pistas e marcos.`}</p>
      <h4>Antes → depois (nível ${c.level} → ${p.level})</h4>
      <p>PV ${c.hp}/${c.maxHp} → <strong>${c.maxHp + p.hpGain}/${c.maxHp + p.hpGain} (PV cheio — subir cura automaticamente)</strong> · Proficiência +${c.profBonus} → +${p.profBonus}
      ${p.resources?.length ? `<br>Recursos: ${p.resources.map((r) => `${esc(r.name)} ${esc(r.value)}`).join(' · ')}` : ''}</p>
      ${p.pet ? `<p>🐾 <strong>${esc(p.pet.icon)} ${esc(p.pet.name)}</strong> sobe junto para o nível ${p.pet.level}: PV máximo ${p.pet.maxHp}${p.pet.ability ? ` e libera <strong>${esc(p.pet.ability.name)}</strong> — ${esc(p.pet.ability.desc)}` : ''}</p>` : ''}
      ${featuresHtml(p.features, `Habilidades novas no nível ${p.level}`, p.level)}
      ${choices}
      ${featuresHtml(c.features, 'Todas as habilidades atuais', c.level)}
      <div class="row wrap">
        ${mine && p.canLevelUp ? `<button class="btn gold" data-levelup="${c.id}">✅ Confirmar escolha e subir para o nível ${p.level}</button>` : ''}
        ${mine && !p.canLevelUp ? `<button class="btn dark" disabled>📈 Subir (faltam ${p.missing} XP)</button>` : ''}
        ${isHost() ? `<button class="btn ${p.canLevelUp ? 'gold' : 'dark'}" data-levelup-host="${c.id}">${p.canLevelUp ? `✅ Confirmar e conceder nível ${p.level}` : `Conceder nível ${p.level} por marco (sem XP)`}</button>` : ''}
      </div></div>`;
  }).join('');
  const chosen = (id) => document.querySelector(`input[name="choice-${id}"]:checked`)?.value;
  document.querySelectorAll('[data-levelup]').forEach((b) => b.onclick = () => {
    const radio = document.querySelector(`input[name="choice-${b.dataset.levelup}"]:checked`);
    const choiceName = radio?.closest('.choice-card')?.querySelector('strong')?.textContent || '';
    if (confirm(`Confirmar a escolha${choiceName ? ` "${choiceName}"` : ''} e subir de nível agora? O botão confirmar APLICA: cura até o PV cheio, recursos voltam e a ficha atualiza com as habilidades novas.`))
      send({ type: 'level_up', characterId: b.dataset.levelup, choiceId: chosen(b.dataset.levelup) });
  });
  document.querySelectorAll('[data-levelup-host]').forEach((b) => b.onclick = () => {
    if (confirm('Conceder o nível? O personagem cura até o PV cheio (levanta se estava caído/morto), os recursos voltam e a ficha atualiza.'))
      send({ type: 'level_up', characterId: b.dataset.levelupHost, choiceId: chosen(b.dataset.levelupHost), milestone: true });
  });
}
function adultModeHtml() {
  const on = !!state.adultMode;
  return `<div class="card" style="margin:.8rem 0 0">
    <h3>${on ? '🔞 Modo +18 ligado' : '🌿 Modo +18 desligado'}</h3>
    <p>${on
      ? 'Tom adulto: taverna cheia, bebida, humor pesado e palavrões leves, romance e sedução <strong>consensuais</strong> entre adultos apenas sugeridos (sem descrição gráfica). Combate com gore descritivo proporcional ao dado/dano e sistema punitivo: 1 natural pune, 20 é lendário.'
      : 'Tom padrão: aventura clássica com humor e perigo, romance só leve e sugerido.'}</p>
    <p><strong>Limite inegociável:</strong> violência sexual, estupro, coerção sexual e sexo sem consentimento <strong>nunca</strong> entram no jogo — nem no modo +18. Se alguém tentar, o Mestre desvia com humor, a sala reage de forma cômica mas firme e nenhuma informação sai assim.</p>
    ${isHost()
      ? `<button id="adultModeBtn" class="btn ${on ? 'dark' : 'gold'}" type="button">${on ? 'Desligar modo +18' : 'Ligar modo +18 (anfitrião)'}</button>`
      : '<p class="muted">Só o anfitrião liga ou desliga o modo +18 da sala.</p>'}
  </div>`;
}
function hostConfigHtml() {
  const ai = state.ai || {};
  const activeProvider = ai.active && ['gemini', 'groq'].includes(ai.provider || ai.source)
    ? (ai.provider || ai.source) : null;
  const providerTitle = ai.gemini && ai.groq
    ? 'Gemini narra · Groq gera missões e reserva'
    : ai.gemini ? 'Gemini narra (Groq opcional para missões/reserva)'
      : ai.groq ? 'Groq narra e gera missões (Gemini opcional)'
        : 'Gemini narra · Groq gera missões e reserva';
  return `<div class="card" style="margin:.8rem 0 0">
    <h3>🔑 Configuração do anfitrião — voz e IA do Mestre</h3>
    <p><strong>Azure Speech (grátis):</strong> ${state.voice?.azure
      ? `✅ ligado no servidor — Mestre <code>${esc(state.voice.azureVoice)}</code>, NPC feminina <code>${esc(state.voice.azureVoiceFemale || 'pt-BR-FranciscaNeural')}</code>, NPC/monstro <code>${esc(state.voice.azureVoiceMaleNpc || 'pt-BR-AntonioNeural')}</code>, região <code>${esc(state.voice.azureRegion)}</code>`
      : '⚪ desligado (usando a voz do aparelho)'}</p>
    <p><button id="testServerVoiceBtn" class="btn gold" type="button">Testar a voz do servidor</button></p>
    <p><strong>Mestre IA — ${providerTitle} (grátis, sem cartão):</strong> ${(ai.gemini || ai.groq)
      ? (activeProvider
        ? `✅ <strong>IA ATIVA e autônoma</strong> — <strong>${activeProvider === 'gemini' ? 'Gemini' : 'Groq'}</strong> no comando, modelo <code>${esc(ai.model || '')}</code>${ai.gemini && ai.groq ? ` · narração: Gemini → Groq (reserva) → roteirizado · missões: Groq em segundo plano, validado pelo motor` : ''}${ai.reason ? ` · ${esc(ai.reason)}` : ''}`
        : `⚠️ <strong>EM FALLBACK (roteirizado)</strong>${ai.coolingDown ? ` · limite da cota, volta em ~${esc(ai.cooldownSeconds || 60)}s` : ''}${ai.reason ? ` · motivo: ${esc(ai.reason)}` : ''}${ai.lastError ? ` · último erro: ${esc(ai.lastError)}` : ''}`)
      : '⚪ desligado (Mestre roteirizado narrando — configure GEMINI_API_KEY e/ou GROQ_API_KEY para a IA autônoma)'}</p>
    <p class="muted">Configurado agora: Gemini ${ai.gemini ? `✅ <code>${esc(ai.geminiModel || 'gemini-3.5-flash-lite')}</code>` : '⚪ sem chave'} · Groq ${ai.groq ? `✅ <code>${esc(ai.groqModel || 'openai/gpt-oss-120b')}</code>` : '⚪ sem chave'}. Divisão de trabalhos: o Gemini narra e interpreta em tempo real; a Groq (não é Grok/xAI) gera o sabor da próxima missão em segundo plano, validado pelo motor de templates, e reserva a narração se o Gemini falhar; a Cloudflare faz as imagens e apoia o texto das missões com a mesma chave; o roteirizado só entra se tudo falhar — o jogo nunca trava.</p>
    <p><strong>Imagens da cena — Cloudflare Workers AI (FLUX):</strong> ${state.image?.cloudflare
      ? `✅ ligada no servidor — modelo <code>${esc(state.image.imageModel || '@cf/black-forest-labs/flux-1-schnell')}</code>, ${esc(state.image.imageUsedToday || 0)} de ${esc(state.image.imageDailyLimit || 120)} imagens hoje, cache com ${esc(state.image.imageCacheSize || 0)} imagem(ns)${state.image.imageLastError ? ` · último aviso: ${esc(state.image.imageLastError)}` : ''}`
      : '⚪ desligada (usando Pollinations de reserva e arte local por último — sem placeholder visível)'}</p>
    <p class="muted">A interpretação vira imagem: jogador aparece com a foto que ele usa e NPC com retrato oficial (Marta, Élio, Bruna, Pipo, Tomás, Rak, goblin) continua exatamente como está, sem regenerar. Imagem nova só é gerada para cenário novo ou NPC/criatura sem retrato presente, no mesmo estilo fotorealista cinematográfico da mesa. Para ligar a Cloudflare: conta gratuita em <strong>dash.cloudflare.com</strong> → <strong>AI → Workers AI → Use REST API → Create a Workers AI API Token</strong>; copie o token e o <strong>Account ID</strong> e cole só no <strong>Render → Environment</strong>: <code>CLOUDFLARE_ACCOUNT_ID</code> e <code>CLOUDFLARE_API_TOKEN</code>. Nunca cole o token nesta página, no código ou no chat.</p>
    <p><a id="cloudflareLink" href="https://dash.cloudflare.com" target="_blank" rel="noopener" style="color:var(--gold2);font-weight:800">Abrir a Cloudflare ↗</a></p>
    <p><a id="geminiStudioLink" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener" style="color:var(--gold2);font-weight:800">Criar chave grátis do Gemini no Google AI Studio ↗</a>
    · <a id="groqConsoleLink" href="https://console.groq.com/keys" target="_blank" rel="noopener" style="color:var(--gold2);font-weight:800">Criar chave grátis na Groq ↗</a></p>
    <p class="muted"><strong>Gemini (principal):</strong> entre em <strong>aistudio.google.com/apikey</strong> com sua conta Google, clique em <strong>Create API key</strong>, copie a chave e cole só no <strong>Render → seu serviço → Environment</strong>: <code>GEMINI_API_KEY</code> = sua chave, <code>GEMINI_MODEL</code> = <code>gemini-3.5-flash-lite</code>. <strong>Groq (reserva):</strong> conta grátis em <strong>console.groq.com</strong>, <strong>API Keys → Create API Key</strong>, e no Render: <code>GROQ_API_KEY</code> = sua chave, <code>GROQ_MODEL</code> = <code>openai/gpt-oss-120b</code>. Nunca cole chave nesta página, no código ou no chat. Salve no Render e aguarde republicar.</p>
  </div>`;
}

// ---------- Guia de combate por classe/jogador ----------
// Cartões clicáveis com as habilidades reais do personagem: o que faz,
// quando usar e texto pronto para a caixa de ação (o jogador ajusta o alvo).
function combatGuideCards(c) {
  if (!c) return [];
  const cls = (c.cls || '').toLowerCase(), lvl = c.level || 1;
  const cards = [];
  // Beta 1.0.10 (print do Gabriel): guia enxuto — sem duplicados (a ficha
  // traz a mesma habilidade em features E extraFeatures) e sem itens meta
  // que não se usam em combate. Só a exibição muda; a ficha fica intacta.
  const guideNorm = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const combatWords = /(ataque|dano|vantagem|desvantagem|salvaguarda|testes? de resistencia|classe de armadura|\bca\b|pontos de vida|\bpv\b|cura|curar|reacao|iniciativa|resistencia a|imunidade|velocidade|voo|visao no escuro|rerola|critico|empurr|derrub|agarr|atordo|envenen|amedront|paralis|inconsciente|0 pv|1 pv)/;
  const isGuideMeta = (name, desc) => {
    const n = guideNorm(name), d = guideNorm(desc);
    if (!n) return true;
    if (/^(versao livro|versao|livro|edicao|origem historia|caminho escolhido|subclasse escolhida|subclasse de|subclasse|classe|nivel|alinhamento|antecedente$|especie$|proficiencias|idiomas|ferramentas|equipamento inicial|historia|objetivo)\b/.test(n)) return true;
    if (/^voce escolhe (seu|sua|um|uma)\b/.test(d)) return true; // placeholder de subclasse
    if (n === 'conhecimento primordial' || n === 'erudito') return true; // só perícias
    if (/^(magias|espacos) de \d+ circulo$/.test(n)) return true; // rótulo de progressão; as magias têm cartão próprio
    if (/^especie\b/.test(n)) return !combatWords.test(d); // espécie genérica fora; traço com efeito em combate fica
    if (/^antecedente\b/.test(n)) return !combatWords.test(d); // talento de antecedente só fica se mexe em combate (ex.: Atacante Selvagem)
    return false;
  };
  const seenTitle = new Set(), seenDesc = new Set();
  const add = (icon, title, kind, desc, text) => {
    const t = guideNorm(title), d = guideNorm(desc);
    if (!t || seenTitle.has(t)) return;
    const genericDesc = /^(magia atual|habilidade atual)/.test(d);
    if (!genericDesc && d.length > 40 && seenDesc.has(d)) return;
    seenTitle.add(t); if (!genericDesc && d.length > 40) seenDesc.add(d);
    cards.push({ icon, title, kind, desc, text });
  };
  const alreadyCarded = (name) => {
    const n = guideNorm(name);
    return cards.some((k) => { const t = guideNorm(k.title);
      return t === n || (n.length >= 4 && (t.includes(n) || n.includes(t))); });
  };
  const atkName = c.attack?.name || c.attackName || 'ataque principal';
  add('⚔️', `Atacar — ${atkName}`, 'Ação', 'Seu ataque básico. Toque em Atacar no inimigo ou escreva o alvo (ex.: Goblin 2).', `Ataco o inimigo mais perto com ${atkName}`);
  if (/bárbaro|barbaro|barbarian/.test(cls))
    add('🔥', 'Fúria + ataque', 'Ação bônus + ação', 'Entre em Fúria como bônus e ataque já com o dano extra no mesmo turno.', `Entro em Fúria e ataco o inimigo mais perto com ${atkName}`);
  if (/monge|monk/.test(cls)) {
    add('👊', 'Golpe duplo (Artes Marciais)', 'Ação + ação bônus', 'Dois golpes desarmados no mesmo turno: mão espalmada, chute, cotovelada. Seu dano principal.', 'Uso golpe duplo de mão espalmada e chute no inimigo mais perto');
    if (lvl >= 2) add('🌪️', 'Rajada de Golpes', 'Ação bônus · 1 Foco', 'Dois golpes extras (3 no nível 10). Use para finalizar um inimigo ferido.', 'Uso Rajada de Golpes no inimigo mais ferido');
    if (lvl >= 2) add('🌀', 'Defesa Paciente / Passo do Vento', 'Ação bônus · 1 Foco', 'Defesa Paciente: inimigos têm desvantagem contra você. Passo do Vento: correr/desengajar sem provocar ataque.', 'Uso Defesa Paciente e fico em guarda');
    if (lvl >= 3) add('🪨', 'Sintonia Elemental', 'Ação bônus', 'Seus golpes ganham alcance e dano elemental (narre como pedra/terra) e podem empurrar o alvo.', 'Ativo minha Sintonia Elemental da terra e ataco empurrando o inimigo');
    if (lvl >= 5) add('💥', 'Golpe Atordoante', 'Ao acertar · 1 Foco', 'O alvo faz salvaguarda de Constituição ou fica atordoado. Guarde para o chefe.', 'Ataco e uso Golpe Atordoante no chefe');
    add('💚', 'Curar Ferimentos (talento)', 'Ação · 1×/descanso longo', 'Se sua ficha tem o talento, cura um aliado tocado. Escreva quem.', 'Uso Curar Ferimentos em mim');
  } else if (/druida|druid/.test(cls)) {
    add('🔥', 'Truques de ataque', 'Ação', 'Dano sem gastar espaço: Raio de Fogo, Chama Sagrada etc. da sua ficha.', 'Conjuro Raio de Fogo no inimigo mais perto');
    add('🌿', 'Enredar / Fogo das Fadas', 'Ação · espaço de magia', 'Enredar prende inimigos no chão; Fogo das Fadas dá vantagem nos ataques do grupo.', 'Conjuro Enredar nos inimigos agrupados');
    add('💚', 'Palavra Curativa + ataque', 'Ação bônus + ação', 'Cure à distância como bônus e ataque no mesmo turno.', 'Uso Palavra Curativa no aliado mais ferido e ataco o inimigo mais perto');
    add('🐺', 'Sopro de dragão (se tiver)', 'Ação', 'Dano em área à frente — bom contra inimigos agrupados.', 'Uso meu sopro de dragão nos inimigos agrupados');
    if (lvl >= 2) add('🐻', 'Forma Selvagem', 'Ação bônus', 'Vire um animal: PV extras e ataques naturais. Ótimo para segurar a linha de frente.', 'Uso Forma Selvagem e viro um urso para proteger o grupo');
  } else if (/bruxo|warlock/.test(cls)) {
    add('🟣', 'Rajada Mística (se tiver)', 'Ação · truque', 'Seu tiro principal à distância, sem gastar espaço. Fique atrás dos aliados.', 'Conjuro Rajada Mística no inimigo mais perto');
    add('👁️', 'Maldição / Proteção', 'Ação bônus ou ação', 'Amaldiçoe o alvo para dano extra ou proteja-se antes de avançar.', 'Amaldiçoo o chefe e me preparo para atacar');
    add('💀', 'Magias de pacto', 'Ação · espaço de pacto', 'Poucos espaços, mas voltam no descanso curto. Use nos momentos decisivos.', 'Conjuro minha magia de pacto mais forte no chefe');
    add('🗣️', 'Intimidar / Enganar', 'Ação', 'Seu Carisma é alto: às vezes assustar ou blefar evita a luta inteira.', 'Intimido os inimigos exigindo que recuem');
  } else if (/bardo|bard/.test(cls)) {
    add('🎵', 'Inspiração de Bardo', 'Ação bônus', 'Dê um dado de Inspiração a um aliado: ele soma num teste/ataque importante.', 'Dou Inspiração de Bardo ao aliado que vai atacar');
    add('😈', 'Zombaria Viciosa', 'Ação · truque', 'Dano psíquico e o alvo tem desvantagem no próximo ataque. Perfeito contra o chefe.', 'Conjuro Zombaria Viciosa no chefe');
    add('💚', 'Palavra Curativa + ataque', 'Ação bônus + ação', 'Levante um aliado caído à distância e ataque no mesmo turno.', 'Uso Palavra Curativa no aliado caído e ataco o inimigo mais perto');
    add('🗣️', 'Persuadir / Enganar', 'Ação', 'Seu Carisma resolve lutas: blefe, negocie, distraia.', 'Tento enganar os inimigos para recuarem');
  } else {
    add('🏃', 'Correr / Desengajar', 'Ação', 'Reposicione-se, fuja ou alcance um aliado caído sem provocar ataque.', 'Desengajo e me afasto para uma posição segura');
    add('🧪', 'Poção + ataque', 'Ação bônus + ação', 'Beba a poção como bônus e ataque no mesmo turno.', 'Bebo uma poção de cura e ataco o inimigo mais perto');
    add('🤝', 'Ajudar aliado', 'Ação', 'Dê vantagem ao próximo ataque de um aliado contra um inimigo.', 'Ajudo meu aliado a acertar o inimigo mais perto');
  }
  // Guia vivo: habilidades/magias novas da ficha entram sozinhas — uma vez
  // só, e sem os itens meta/genéricos filtrados acima.
  for (const f of [...(c.features || []), ...(c.extraFeatures || [])]) {
    const name = typeof f === 'string' ? f : f.name; if (!name) continue;
    const desc = (typeof f === 'object' && f.desc) || '';
    if (isGuideMeta(name, desc) || alreadyCarded(name)) continue;
    add('✨', name, 'Habilidade da ficha', desc || 'Habilidade atual da sua ficha — toque para usar.', `Uso ${name} no inimigo mais perto`);
  }
  const spellEntries = [...(c.spells || []).map((name) => ({ name, desc: '' })),
    ...(c.spellDetails || []).map((x) => ({ name: x.name, desc: x.notes || x.desc || '' }))];
  for (const sp of spellEntries) {
    if (!sp.name || alreadyCarded(sp.name)) continue;
    add('🔮', sp.name, 'Magia da ficha', sp.desc || 'Magia atual da sua ficha — toque para conjurar.', `Conjuro ${sp.name} no inimigo mais perto`);
  }
  if (c.pet) {
    add(c.pet.icon, `${c.pet.name} ataca junto`, 'Pet · automático',
      `${c.pet.name} (${c.pet.species} nível ${c.pet.level}, ${c.pet.hp}/${c.pet.maxHp} PV) age no seu turno sem gastar sua ação: ${c.pet.attack.name} ${signed(c.pet.attack.bonus)} para 1d${c.pet.attack.dice}+${c.pet.attack.dmgBonus}. A 0 PV fica inconsciente, não morre.`,
      `Ataco o inimigo mais perto e ${c.pet.name} luta ao meu lado`);
    add('🐾', `${c.pet.special.name} (${c.pet.name})`, c.pet.special.available ? 'Especial do pet · pronto' : 'Especial do pet · recarrega no descanso',
      c.pet.special.desc + (c.pet.special.available ? ' Toque para pedir o especial neste turno; você ainda faz sua ação normal.' : c.pet.level < c.pet.special.unlock ? ` Libera no nível ${c.pet.special.unlock}.` : ' Já usado: descanso recarrega.'),
      `Peço para ${c.pet.name} usar ${c.pet.special.name} no inimigo mais perto e ataco junto`);
  }
  add('🛡️', 'Defender', 'Ação', '−2 no próximo ataque contra você nesta mesa. Bom com PV baixo.', 'Fico em defesa, protegendo-me');
  add('🏃', 'Fugir / recuar', 'Ação', 'Tente sair do combate (teste). Só você foge; quem ficar continua lutando.', 'Tento fugir do combate');
  add('🗣️', 'Falar / intimidar', 'Ação', 'Combate também se resolve conversando: ameace, negocie, renda-se ou peça rendição.', 'Paro e tento intimidar os inimigos para recuarem');
  return cards;
}
// Seletor de alvo 🎯 (feedback do Léo): clique em quem está na cena —
// NPC, monstro, jogador, pet ou aliado — e escolha atacar, briga não
// letal ou cancelar. Cancelar não envia nada e não inicia combate.
function renderTargetSelector(myPlayer) {
  const boxes = [$('#targetSelector'), $('#combatTargetSelector')].filter(Boolean);
  if (!boxes.length) return;
  const targets = state.scene?.targets || [];
  const playing = state.phase === 'playing' || state.phase === 'combat';
  const challenge = state.pvpChallenge;
  if (!playing || (!targets.length && !challenge)) {
    boxes.forEach((b) => { b.hidden = true; b.innerHTML = ''; });
    return;
  }
  if (selectedTargetKey && !targets.some((t) => t.key === selectedTargetKey))
    selectedTargetKey = null;
  const selected = targets.find((t) => t.key === selectedTargetKey) || null;
  const kindIcon = { npc: '🧑', monster: '👹', player: '🎭', pet: '🐾', companion: '🤝' };
  const kindLabel = { npc: 'NPC', monster: 'monstro', player: 'jogador', pet: 'pet', companion: 'aliado' };
  const challengeHtml = challenge ? (() => {
    const from = state.characters[challenge.fromCharId];
    const to = state.characters[challenge.toCharId];
    const mine = myPlayer?.charId === challenge.toCharId;
    const iChallenged = myPlayer?.charId === challenge.fromCharId;
    return `<div class="pvp-challenge">
      <strong>${challenge.nonlethal ? '🥊 Briga não letal' : '⚔️ Duelo mortal'}:</strong>
      ${esc(from?.name || '?')} desafiou ${esc(to?.name || '?')}.
      ${mine ? `<span class="row wrap">
        <button class="btn gold small" type="button" data-pvp-accept="1">✅ Aceitar o desafio</button>
        <button class="btn dark small" type="button" data-pvp-accept="0">🚶 Recusar e sair andando</button></span>`
      : iChallenged ? `<span class="row wrap"><span class="muted small">Aguardando a resposta…</span>
        <button class="btn dark small" type="button" data-pvp-accept="0">✖ Cancelar desafio</button></span>`
      : '<span class="muted small">Aguardando a resposta do desafiado…</span>'}
    </div>`;
  })() : '';
  const selectedHtml = selected ? `<div class="target-actions">
      <strong>🎯 Alvo: ${esc(selected.name)}</strong>
      <span class="muted small">${esc(selected.role || '')}</span>
      <span class="row wrap">
        <button class="btn gold small" type="button" data-target-attack="lethal" ${selected.down ? 'disabled' : ''}>⚔️ Atacar</button>
        <button class="btn dark small" type="button" data-target-attack="nonlethal" ${selected.down ? 'disabled' : ''}>🥊 Briga não letal</button>
        <button class="btn dark small" type="button" data-target-cancel="1">✖ Cancelar</button>
      </span>
      <span class="muted small">${selected.kind === 'player'
        ? 'Jogador vira desafio: ele aceita ou recusa — ninguém apanha sem querer.'
        : selected.kind === 'npc'
          ? 'NPC presente entra em combate de verdade, mesmo em zona segura — com consequências.'
          : selected.kind === 'monster'
            ? 'Monstro em combate: ataca direto no seu turno.'
            : 'Dano real na ficha; pet/aliado cai inconsciente, não morre.'}</span>
    </div>` : '';
  const turnCharId = state.combat ? state.combat.order[state.combat.idx]?.charId
    : state.turnOrder?.[state.turnIdx];
  const myTurnNow = turnCharId && turnCharId === myPlayer?.charId;
  const html = `<p class="target-selector-title">🎯 <strong>Quem está na cena</strong>
      <span class="muted small">clique num retrato para escolher o alvo${myTurnNow ? ' — é a sua vez' : ` — vez de ${esc(state.characters[turnCharId]?.name || 'outro jogador')}; desafio a jogador pode mandar agora`}</span></p>
    ${challengeHtml}
    <div class="target-chips">${targets.map((t) => `
      <button class="target-chip ${t.key === selectedTargetKey ? 'selected' : ''} ${t.down ? 'down' : ''}"
        type="button" data-target-key="${esc(t.key)}" title="${esc(t.name)} — ${esc(t.role || '')}">
        <img ${artImgAttrs(t.art, t.artFallback || '/cena-vila.jpg')} alt="Retrato de ${esc(t.name)}"
          style="object-position:${t.artFocus?.x ?? 50}% ${t.artFocus?.y ?? 20}%"
          onerror="this.onerror=null;this.src='${esc(t.artFallback || '/cena-vila.jpg')}'">
        <span><strong>${kindIcon[t.kind] || ''} ${esc(t.short || t.name)}</strong>
        <small>${kindLabel[t.kind] || t.kind} · ${t.hp}/${t.maxHp} PV · CA ${t.ac}${t.down ? ' · caído' : ''}</small></span>
      </button>`).join('')}</div>
    ${selectedHtml}`;
  boxes.forEach((box) => {
    box.hidden = false;
    box.innerHTML = html;
    box.querySelectorAll('[data-target-key]').forEach((b) => b.onclick = () => {
      selectedTargetKey = selectedTargetKey === b.dataset.targetKey ? null : b.dataset.targetKey;
      renderTargetSelector(myPlayer);
    });
    box.querySelectorAll('[data-target-cancel]').forEach((b) => b.onclick = () => {
      selectedTargetKey = null; // cancelar não inicia nada
      renderTargetSelector(myPlayer);
    });
    box.querySelectorAll('[data-target-attack]').forEach((b) => b.onclick = () => {
      if (!selected) return;
      const nonlethal = b.dataset.targetAttack === 'nonlethal';
      if (selected.kind === 'monster') {
        send({ type: 'attack', targetId: selected.id, nonlethal });
      } else {
        if (!nonlethal && selected.kind === 'player'
          && !confirm(`Desafiar ${selected.name} para um DUELO MORTAL? Ele pode recusar. Para briga amigável, use "Briga não letal".`)) return;
        send({ type: 'attack_target', targetKind: selected.kind, targetId: selected.id, nonlethal });
      }
      selectedTargetKey = null;
    });
    box.querySelectorAll('[data-pvp-accept]').forEach((b) => b.onclick = () =>
      send({ type: 'pvp_challenge_response', accept: b.dataset.pvpAccept === '1' }));
  });
}
function renderCombatActorTabs(myPlayer) {
  const box = document.getElementById('combatActorTabs'); if (!box || !state) return;
  const myChar = state.characters[myPlayer?.charId];
  if (!state.combat || !myChar) { box.hidden = true; box.innerHTML = ''; return; }
  const entry = state.combat.order[state.combat.idx];
  const turnKey = `${state.combat.idx}:${entry?.kind}:${entry?.charId || ''}`;
  if (turnKey !== combatActorTurnKey) {
    combatActorTurnKey = turnKey;
    if (entry?.kind === 'pet' && entry.charId === myPlayer.charId) combatActorTab = 'pet';
    else if (entry?.kind === 'player' && entry.charId === myPlayer.charId) combatActorTab = 'personagem';
  }
  const pet = myChar.pet;
  if (!pet && combatActorTab === 'pet') combatActorTab = 'personagem';
  const charPanel = `<div class="actor-tab-panel"><img src="${esc(charArt(myChar))}" alt="Foto de ${esc(myChar.name)}" onerror="this.onerror=null;this.src='/cena-vila.jpg'">
    <div><strong>🧑 ${esc(myChar.name)}</strong> · ${esc(myChar.cls)} nível ${myChar.level}<br>
    ❤️ ${myChar.hp}/${myChar.maxHp} PV ${hungerBarHtml(myChar)} · 🛡️ CA ${myChar.effectiveAc ?? myChar.ac}<br>
    <span class="muted small">Ataques: ${esc((myChar.attacks || []).map((a) => `${a.name} ${a.hit || ''} ${a.damage || ''}`).join(' · ') || myChar.attack?.name || '—')}<br>
    Habilidades: ${esc((myChar.features || []).slice(-4).map((f) => f.name).join(' · ') || '—')}</span></div></div>`;
  const petPanel = pet ? `<div class="actor-tab-panel"><img class="${pet.photo?.startsWith('data:image/') ? '' : 'pet-fallback-art'}" src="${esc(pet.photo?.startsWith('data:image/') ? pet.photo : '/pet.svg')}" alt="Foto de ${esc(pet.name)}" style="object-position:${pet.photoFocus?.x ?? 50}% ${pet.photoFocus?.y ?? 42}%" onerror="this.onerror=null;this.src='/pet.svg'">
    <div><strong>🐾 ${esc(pet.name)}</strong> · ${esc(pet.species)} nível ${pet.level}<br>
    ❤️ ${pet.hp}/${pet.maxHp} PV · 🛡️ CA ${pet.ac}<br>
    <span class="muted small">Ataque: ${esc(pet.attack?.name || '')} +${pet.attack?.bonus ?? ''} (d${pet.attack?.dice ?? ''}) · Especial: ${esc(pet.special?.name || '')}${pet.special?.available ? ' (pronto)' : ' (usado)'}<br>
    Habilidades: ${esc((pet.abilities || []).map((a) => a.name).join(' · ') || '—')}</span>
    <div class="row wrap"><button class="btn dark small" type="button" data-pet-action="${esc(pet.name)}, ataca o inimigo mais ferido!">⚔️ Atacar</button>
    <button class="btn dark small" type="button" data-pet-action="${esc(pet.name)}, usa ${esc(pet.special?.name || 'o especial')}!">✨ Especial</button>
    <button class="btn dark small" type="button" data-pet-action="${esc(pet.name)}, defende e fica perto de mim!">🛡️ Defender</button></div></div></div>` : '';
  box.hidden = false;
  box.innerHTML = `<div class="actor-tab-row" aria-label="Quem age no combate">
      <button class="actor-tab ${combatActorTab === 'personagem' ? 'active' : ''}" type="button" data-actor-tab="personagem" aria-pressed="${combatActorTab === 'personagem'}">🧑 Personagem${entry?.kind === 'player' && entry.charId === myPlayer.charId ? ' ▶ vez' : ''}</button>
      ${pet ? `<button class="actor-tab ${combatActorTab === 'pet' ? 'active' : ''}" type="button" data-actor-tab="pet" aria-pressed="${combatActorTab === 'pet'}">🐾 Pet — ${esc(pet.name)}${entry?.kind === 'pet' && entry.charId === myPlayer.charId ? ' ▶ vez' : ''}</button>` : ''}
    </div>${combatActorTab === 'pet' && pet ? petPanel : charPanel}
    <p class="muted small">${combatActorTab === 'pet' ? `A ação abaixo comanda ${esc(pet?.name || 'o pet')}.` : 'A ação abaixo é do seu personagem.'} A aba abre sozinha na vez de cada um.</p>`;
  box.querySelectorAll('[data-actor-tab]').forEach((b) => b.onclick = () => { combatActorTab = b.dataset.actorTab; renderCombatActorTabs(myPlayer); });
  box.querySelectorAll('[data-pet-action]').forEach((b) => b.onclick = () => {
    fillActionBox(document.getElementById('combatActionText'), b.dataset.petAction);
  });
  const sendBtn = document.getElementById('sendCombatActionBtn');
  if (sendBtn) sendBtn.textContent = combatActorTab === 'pet' && pet ? `Enviar ação do pet (${pet.name})` : 'Enviar ação do personagem';
}
// Beta 1.0.10 (Gabriel): guia de combate vira janela abrível/fechável com
// setinha, igual Party/bestiário. Fechado esconde só os cartões; a caixa de
// ação fica FORA do corpo recolhível e continua acessível. A preferência
// aberta/fechada fica lembrada neste navegador.
let combatGuideOpen = (() => {
  try { return localStorage.getItem('mesaRpgCombatGuideOpen') !== '0'; } catch { return true; }
})();
function renderCombatGuide(myPlayer) {
  const box = document.getElementById('combatGuideBox'); if (!box) return;
  const myChar = state.characters[myPlayer?.charId];
  const entry = state.combat?.order[state.combat.idx];
  const turnChar = entry?.kind === 'player' ? state.characters[entry.charId] : null;
  const showTurn = turnChar && turnChar.id !== myChar?.id && (turnChar.spells || turnChar.features || isHost());
  const section = (c, label) => {
    const res = (c.resources || []).map((r) => `${esc(r.name)}: ${esc(r.value)}`).join(' · ');
    return `<h4>${label} — ${esc(c.name)} · ${esc(c.cls)} nível ${c.level} · ${c.hp}/${c.maxHp} PV · CA ${c.effectiveAc ?? c.ac}${res ? `<br><span class="muted small">Recursos: ${res}</span>` : ''}</h4>
    <div class="guide-grid">${combatGuideCards(c).map((k) =>
      `<button class="guide-card" type="button" data-guide-text="${esc(k.text)}">
        <strong>${k.icon} ${esc(k.title)}</strong><span class="guide-kind">${esc(k.kind)}</span>
        <span>${esc(k.desc)}</span><em>Toque para preencher a ação ↓</em></button>`).join('')}</div>`;
  };
  const actionCard = document.getElementById('combatActionCard');
  box.innerHTML = `<h3 class="collapsible-head">🧭 Guia de combate
    <button class="btn dark small collapse-toggle" type="button" data-guide-toggle aria-expanded="${combatGuideOpen}" aria-controls="combatGuideBody">${combatGuideOpen ? '▾ fechar' : '▸ abrir'}</button></h3>
    <div id="combatGuideBody" class="combat-guide-body" ${combatGuideOpen ? '' : 'hidden'}>
    <button class="btn dark small collapse-toggle" type="button" data-guide-explain aria-expanded="false">▸ explicações</button>
    <div data-guide-explain-body hidden><p class="muted small">Turno dividido: <strong>movimento + ação de ataque + ação bônus/cura</strong> na mesma vez, quando a ficha permitir. Escreva os dois juntos — ex.: “entro em Fúria e ataco”.</p></div>`
    + (myChar ? section(myChar, '🙋 Suas habilidades') : '')
    + (showTurn ? section(turnChar, '🎯 Vez agora de') : '')
    + `</div>`;
  // Ação de combate dentro da janela do guia, mas fora do corpo que fecha:
  // com o guia fechado o jogador continua conseguindo agir.
  if (actionCard) box.appendChild(actionCard);
  box.querySelector('[data-guide-toggle]')?.addEventListener('click', (e) => {
    combatGuideOpen = !combatGuideOpen;
    try { localStorage.setItem('mesaRpgCombatGuideOpen', combatGuideOpen ? '1' : '0'); } catch {}
    const body = box.querySelector('#combatGuideBody');
    if (body) body.hidden = !combatGuideOpen;
    e.currentTarget.textContent = combatGuideOpen ? '▾ fechar' : '▸ abrir';
    e.currentTarget.setAttribute('aria-expanded', String(combatGuideOpen));
  });
  box.querySelector('[data-guide-explain]')?.addEventListener('click', (e) => {
    const body = box.querySelector('[data-guide-explain-body]');
    if (body) { body.hidden = !body.hidden;
      e.currentTarget.textContent = body.hidden ? '▸ explicações' : '▾ explicações';
      e.currentTarget.setAttribute('aria-expanded', String(!body.hidden)); }
  });
  box.querySelectorAll('[data-guide-text]').forEach((b) => b.onclick = () => {
    const t = document.getElementById('combatActionText');
    if (t) { fillActionBox(t, b.dataset.guideText); t.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
  });
}
function renderCombat(myPlayer) {
  renderCombatActorTabs(myPlayer);
  const box = $('#combatBox');
  if (!state.combat && state.encounterSpotted) {
    const sp = state.encounterSpotted;
    box.innerHTML = `<h3>👀 Inimigos avistados</h3>
      <p class="notice">Vocês avistaram <strong>${esc(sp.label)}</strong> em ${esc(sp.place || 'área de perigo')} antes de serem vistos (Percepção ${sp.perception?.bestTotal} contra Furtividade ${sp.perception?.enemyTotal}). Vocês escolhem: atacar com vantagem (inimigos surpresos), observar/abordar ou fugir sem lutar.</p>
      ${sp.overpowered ? `<p class="notice overpowered-warning" role="alert">⚠️ <strong>AVISO ANTES DO COMBATE: isso é FORTE DEMAIS!</strong> Nível recomendado: <strong>${sp.recommendedLevel || '?'}</strong>, acima do grupo. Fugir agora é a escolha sábia — ou lutem mesmo assim pelo XP maior.</p>` : ''}
      <div class="row wrap">
        <button class="btn gold" id="encounterAttackBtn" type="button">⚔️ Atacar os avistados (vantagem)</button>
        <button class="btn dark" id="encounterApproachBtn" type="button">🔭 Observar / abordar</button>
        <button class="btn dark" id="encounterFleeBtn" type="button">🏃 Fugir sem lutar</button>
      </div>
      <p class="muted small">Para mirar num NPC presente, o seletor de alvo 🎯 continua valendo. Sem inimigo avistado, nenhum botão puxa bicho de qualquer lado: andando por mato/floresta/dungeon, o teste de Percepção decide quem avista primeiro — se o inimigo vencer, é emboscada e a CA de vocês vale na defesa.</p>`;
    const ea = $('#encounterAttackBtn'); if (ea) ea.onclick = () => send({ type: 'encounter_attack' });
    const ep = $('#encounterApproachBtn'); if (ep) ep.onclick = () => send({ type: 'encounter_approach' });
    const ef = $('#encounterFleeBtn'); if (ef) ef.onclick = () => send({ type: 'encounter_flee' });
    return;
  }
  if (!state.combat) { box.innerHTML = '<h3>⚔️ Combate</h3><p class="muted">🤝 Quer ajuda? A qualquer momento, convide um NPC presente pelo nome na caixa de ação (ex.: “convido o Élio para vir conosco”) — ele pode aceitar, recusar ou cobrar pagamento/favor, entra no grupo e luta no turno dele. Limite de aliados para não virar exército.</p><p class="muted">Sem combate agora. Para brigar com alguém presente — NPC, jogador, pet ou aliado — clique no retrato dele no seletor de alvo 🎯 acima (ou escreva “ataco o Élio”). Combate só começa de dois jeitos: vocês avistam o inimigo andando por área de perigo (👀 inimigos avistados aqui nesta aba, com teste de Percepção) ou caem numa emboscada — sem botão que puxe inimigo de qualquer lado.</p><p class="muted small">🎲 Sistema escalonado da mesa: quanto maior o d20, mais extravagante o feito e mais detalhes você percebe — 1 natural pune (tropeço, arma cai, tapa e desmaio no flerte errado), falha por pouco só erra, sucesso raspando custa, sucesso alto impressiona com vantagem narrativa e 20 é momento lendário com gore proporcional ao dano.</p>'; return; }
  const entry = state.combat.order[state.combat.idx];
  const myTurn = entry.kind === 'player' && entry.charId === myPlayer.charId && !entry.surprised;
  const ambush = state.combat.ambush;
  const ambushBanner = ambush ? `<p class="notice">🫥 <strong>Emboscada ${ambush.side === 'players' ? 'do grupo' : 'dos inimigos'}:</strong> Furtividade ${ambush.stealthTotal} contra Percepção passiva. ${ambush.surprisedIds?.length ? 'Quem foi surpreendido perde o primeiro turno, sem reação.' : 'Ninguém foi surpreendido.'} ${ambush.advantagePending ? 'Primeiro golpe do emboscador com <strong>vantagem</strong> (2d20, fica o maior).' : ambush.firstStrikeDone ? 'Primeiro golpe da emboscada já foi resolvido.' : 'Sem vantagem de emboscada.'}</p>` : '';
  const entryDefeated = entry.kind === 'monster'
    && !(state.combat.monsters.find((m) => m.id === entry.monsterId)?.hp > 0);
  const pvp = state.combat.kind === 'pvp' ? state.combat.pvp : null;
  const pvpBanner = pvp ? `<p class="notice">🥊 <strong>Duelo ${pvp.nonlethal ? 'NÃO LETAL — quem cair desmaia e acorda machucado' : 'MORTAL — dano de verdade'}:</strong> ${esc(state.characters[pvp.aId]?.name || '')} × ${esc(state.characters[pvp.bId]?.name || '')}. O resto do grupo assiste, pets de fora. Desistir também encerra.${isHost() ? ' Anfitrião pode encerrar em Configurações → Painel do anfitrião.' : ''}</p>` : '';
  const overBanner = state.combat.overpowered
    ? `<p class="notice overpowered-warning" role="alert">⚠️ <strong>MONSTRO FORTE DEMAIS!</strong> Nível recomendado para esta luta: <strong>${state.combat.recommendedLevel || '?'}</strong> — acima do nível atual do grupo. Fugir no meio (botão 🏃 Fugir) é estratégia válida; se vencerem, o XP é maior.</p>` : '';
  box.innerHTML = `<h3>${pvp ? '🥊 Duelo entre jogadores' : '⚔️ Combate'} — ${entryDefeated ? `${esc(entry.label)} foi derrotado, o turno avança sozinho…` : `vez de ${esc(entry.label)}${entry.surprised ? ' (surpreso)' : ''}`}</h3>
    ${overBanner}${ambushBanner}${pvpBanner}
    <p class="muted">Ordem de iniciativa: ${state.combat.order.map((o, i) => { const dead = o.kind === 'monster' && !(state.combat.monsters.find((m) => m.id === o.monsterId)?.hp > 0); const label = `${esc(o.label)} (${o.init})${o.surprised ? ' [surpreso]' : ''}`; return dead ? `<s>${label}</s>` : i === state.combat.idx ? `<span class="init-current">▶ ${label}</span>` : label; }).join(' → ')}</p>
    ${(() => {
      // Arena visual: grupo de um lado, inimigos do outro, lado a lado,
      // com retrato, PV e destaque de quem ataca / quem é o alvo.
      const clashRaw = state.combat.lastClash;
      const clash = clashRaw && Date.now() - (clashRaw.at || 0) < 10000 ? clashRaw : null;
      const fighter = (kind, id, img, name, hp, maxHp, down, focus, fallback) => {
        const isAtk = clash?.attackerKind === kind && clash?.attackerId === id;
        const isTgt = clash?.targetKind === kind && clash?.targetId === id && !down;
        const isTurn = (kind === 'player' && entry.kind === 'player' && entry.charId === id)
          || (kind === 'companion' && entry.kind === 'companion' && entry.companionId === id)
          || (kind === 'monster' && entry.kind === 'monster' && entry.monsterId === id);
        const fxType = isTgt && clash?.effectType ? clash.effectType : '';
        const fxIcon = { perfurante: '🏹', cortante: '🗡️', contundente: '💥', fogo: '🔥',
          gelo: '❄️', raio: '⚡', acido: '🧪', veneno: '☠️', necrotico: '💀', radiante: '☀️',
          psiquico: '🧠', trovejante: '🌩️', forca: '✨', agua: '🌊', terra: '🪨', ar: '🌪️' }[fxType] || '';
        return `<div class="arena-fighter ${isAtk || (!clash && isTurn) ? 'is-attacker' : ''} ${isTgt ? 'is-target' : ''} ${down ? 'is-down' : ''} ${fxType ? `fx fx-${fxType}` : ''} ${isTgt && clash?.crit ? 'fx-crit' : ''} ${isTgt && clash?.killed ? 'fx-killed' : ''} ${isTgt && clash?.healed ? 'fx-heal' : ''}">
          ${fxIcon ? `<span class="arena-fx" aria-hidden="true">${fxIcon}</span>` : ''}
          <img ${artImgAttrs(img, fallback || (String(img).includes('goblin') ? '/goblin.jpg' : '/cena-vila.jpg'))}${focus ? ` style="object-position:${focus.x}% ${focus.y}%"` : ''} alt="Retrato de ${esc(name)}" onerror="this.onerror=null;this.src='${esc(fallback || (String(img).includes('goblin') ? '/goblin.jpg' : '/cena-vila.jpg'))}'">
          <span class="arena-name">${esc(name)}</span>
          <span class="hpbar"><i style="width:${maxHp ? Math.max(0, hp / maxHp * 100) : 0}%"></i></span>
          <span class="arena-hp">${down ? (kind === 'monster' ? '💀 DERROTADO' : kind === 'pet' || kind === 'companion' ? '💤 inconsciente' : '💀 caído') : `${hp}/${maxHp} PV`}</span>
          ${isAtk ? '<span class="arena-tag attacker">⚔️ ATACANDO</span>'
            : isTgt ? '<span class="arena-tag target">🎯 ALVO</span>'
            : isTurn ? '<span class="arena-tag attacker">▶ VEZ</span>' : ''}
        </div>`;
      };
      const party = pvp ? [state.characters[pvp.aId]].filter(Boolean) : Object.values(state.characters).filter((c) => c.present);
      const clashName = (kind, id) => kind === 'player' ? state.characters[id]?.name
        : kind === 'pet' ? state.characters[id?.slice(4)]?.pet?.name
        : kind === 'companion' ? (state.story?.companions || []).find((c) => c.id === id)?.short
        : state.combat.monsters.find((m) => m.id === id)?.name;
      const atkName = clash ? clashName(clash.attackerKind, clash.attackerId) : '';
      const tgtName = clash ? clashName(clash.targetKind, clash.targetId) : '';
      return `<div class="combat-arena" aria-label="Arena do combate">
        <div class="arena-side">${party.flatMap((c) => [fighter('player', c.id, charArt(c), c.name, c.hp, c.maxHp, c.hp <= 0 || c.dead, c.photoFocus), ...(c.pet && !pvp ? [fighter('pet', `pet-${c.id}`, c.pet.photo?.startsWith('data:image/') ? c.pet.photo : '/pet.svg', `${c.pet.icon} ${c.pet.name}`, c.pet.hp, c.pet.maxHp, c.pet.hp <= 0, c.pet.photoFocus, '/pet.svg')] : [])]).join('')}${pvp ? '' : (state.story?.companions || []).map((c) => fighter('companion', c.id, c.art || '/cena-vila.jpg', `🤝 ${c.short || c.name}`, c.hp, c.maxHp, c.hp <= 0, c.artFocus, '/cena-vila.jpg')).join('')}</div>
        <div class="arena-vs">⚔️<br>VS</div>
        <div class="arena-side">${pvp ? [state.characters[pvp.bId]].filter(Boolean).map((c) => fighter('player', c.id, charArt(c), c.name, c.hp, c.maxHp, c.hp <= 0 || c.dead, c.photoFocus)).join('') : state.combat.monsters.map((m) => fighter('monster', m.id, m.art || MONSTER_ART, m.name, m.hp, m.maxHp, m.hp <= 0, m.artFocus, m.artFallback)).join('')}</div>
        ${atkName && tgtName ? `<p class="arena-caption">⚔️ ${esc(atkName)} atacando 🎯 ${esc(tgtName)}</p>` : ''}
      </div>`;
    })()}
    ${!pvp && myPlayer?.charId && !state.combat.order.some((o) => o.kind === 'player' && o.charId === myPlayer.charId)
      ? `<p class="muted small">👀 Você está assistindo — a briga é só dos participantes escolhidos. <button class="btn gold small" type="button" data-join-combat="1">🥊 Entrar na briga</button></p>` : ''}
    ${pvp ? `<h4>🥊 Duelistas</h4>` + [pvp.aId, pvp.bId].map((id) => state.characters[id]).filter(Boolean).map((c) => `<div class="monster"><span class="monster-name"><strong>${esc(c.name)}</strong> · CA ${c.effectiveAc ?? c.ac}</span><span class="hpbar"><i style="width:${Math.max(0, c.hp / c.maxHp * 100)}%"></i></span><span>${c.hp}/${c.maxHp} PV${c.conditions?.length ? ` · ⚠️ ${esc(c.conditions.join(', '))}` : ''}</span>${myTurn && c.id !== myPlayer.charId && c.hp > 0 ? `<button class="btn gold" data-pvp-attack="${esc(c.id)}">${pvp.nonlethal ? '🥊 Atacar (não letal)' : '⚔️ Atacar'}</button>` : ''}</div>`).join('') : `<h4>👹 Inimigos nesta luta</h4>`} ` +
    state.combat.monsters.map((m) => `<div class="monster ${m.hp <= 0 ? 'defeated' : ''}"><span class="monster-name"><img class="monster-thumb" ${artImgAttrs(m.art || MONSTER_ART, m.artFallback || (String(m.art || '').includes('goblin') ? '/goblin.jpg' : '/cena-vila.jpg'))}${m.artFocus ? ` style="object-position:${m.artFocus.x}% ${m.artFocus.y}%"` : ''} alt="Retrato de ${esc(m.name)}" onerror="this.onerror=null;this.src='${esc(m.artFallback || (String(m.art || '').includes('goblin') ? '/goblin.jpg' : '/cena-vila.jpg'))}'"><strong>${esc(m.name)}</strong> · CA ${m.ac}</span>
      <span class="hpbar"><i style="width:${Math.max(0, m.hp / m.maxHp * 100)}%"></i></span><span>${m.hp <= 0 ? '💀 derrotado' : `${m.hp}/${m.maxHp} PV`}${m.surprised ? ' · 🫥 Surpreso (sem reação)' : ''}${m.conditions?.length ? ` · ⚠️ ${esc(m.conditions.join(', '))}` : ''}</span>
      ${myTurn && m.hp > 0 ? `<button class="btn gold" data-attack="${esc(m.id)}" ${narrationGateActive() ? 'disabled' : ''}>${narrationGateActive() ? '🎙️ Aguarde…' : 'Atacar'}</button> <button class="btn dark" data-attack-melee="${esc(m.id)}" ${narrationGateActive() ? 'disabled' : ''} title="Soco ou arma improvisada (garrafa, cadeira, pedra) — também para arqueiro">🥊 Corpo a corpo</button>` : ''}</div>`).join('') +
    (() => {
      const fallen = Object.values(state.characters).filter((c) => c.present && c.id !== myPlayer.charId && (c.hp <= 0 || c.dead));
      if (!fallen.length) return '';
      const mine = state.characters[myPlayer.charId];
      const canHelp = myTurn && (mine?.hp ?? 0) > 0 && !mine?.dead;
      return `<h4>🆘 Amigos caídos — como levantar</h4>` + fallen.map((c) => `<div class="monster">
        <span class="monster-name"><strong>${esc(c.name)}</strong> · ${c.dead ? '💀 MORTO' : c.stable ? '🩹 estabilizado a 0 PV' : `💀 caído a 0 PV (morte: ${c.deathSaves?.s || 0} sucessos, ${c.deathSaves?.f || 0} falhas)`}</span>
        ${canHelp ? `<span class="row wrap">
          ${c.dead ? `<button class="btn gold small" data-help="revive" data-target="${c.id}" type="button">✨ Reviver (magia da ficha)</button>`
            : `<button class="btn gold small" data-help="stabilize" data-target="${c.id}" type="button">🩹 Estabilizar</button>
               <button class="btn gold small" data-help="heal_spell" data-target="${c.id}" type="button">💚 Curar com magia</button>
               <button class="btn gold small" data-help="potion" data-target="${c.id}" type="button">🧪 Dar poção</button>`}
        </span>` : `<span class="muted small">${c.dead ? 'Magia de reviver de um aliado ou anfitrião em Configurações → Reviver.' : 'No seu turno: estabilize, cure com magia ou dê uma poção. O anfitrião também levanta em Configurações.'}</span>`}
      </div>`).join('');
    })() +
    (myTurn && (state.characters[myPlayer.charId]?.hp ?? 1) <= 0
      ? (state.characters[myPlayer.charId]?.dead
        ? `<p class="notice">💀 Você morreu definitivamente. Não há mais o que fazer por este personagem: crie um novo do zero em <strong>👥 Meus personagens</strong> e entre depois com ele.</p>`
        : `<div class="row wrap"><button class="btn gold" id="deathSaveBtn">💀 Rolar teste de morte</button></div><p class="muted small">Você está a 0 PV e tem até 3 chances, uma por turno: qualquer sucesso (10+) levanta com 1 PV; só morre com 3 falhas. A rolagem é automática no seu turno. Aliados podem estabilizar/curar nos botões acima no turno deles.</p>`)
      : myTurn ? `<div class="row wrap"><button class="btn dark" id="defendBtn" ${narrationGateActive() ? 'disabled' : ''}>🛡️ Defender (−2 no próximo ataque contra você)</button><button class="btn dark" id="fleeBtn" ${narrationGateActive() ? 'disabled' : ''}>${pvp ? '🏳️ Desistir do duelo' : '🏃 Fugir do combate'}</button><button class="btn dark" id="passBtn" ${narrationGateActive() ? 'disabled' : ''}>Passar turno</button></div>`
            : entryDefeated ? `<p class="muted">${esc(entry.label)} já foi derrotado e sai da iniciativa — o turno passa automaticamente para o próximo vivo.</p>`
            : `<p class="muted">Aguardando o turno de ${esc(entry.label)}. Cada jogador comanda só o próprio personagem; os monstros agem descritos pelo Mestre.</p>`);
  document.querySelectorAll('[data-attack]').forEach((b) => b.onclick = () => send({ type:'attack', targetId: b.dataset.attack }));
  document.querySelectorAll('[data-attack-melee]').forEach((b) => b.onclick = () => send({ type:'attack', targetId: b.dataset.attackMelee, melee: true }));
  document.querySelectorAll('[data-join-combat]').forEach((b) => b.onclick = () => send({ type:'join_combat' }));
  document.querySelectorAll('[data-pvp-attack]').forEach((b) => b.onclick = () => send({ type:'attack', targetId: b.dataset.pvpAttack }));
  const db = $('#defendBtn'); if (db) db.onclick = () => send({ type:'defend' });
  const pb = $('#passBtn'); if (pb) pb.onclick = () => send({ type:'pass' });
  const fb = $('#fleeBtn'); if (fb) fb.onclick = () => send({ type:'flee' });
  const dsb = $('#deathSaveBtn'); if (dsb) dsb.onclick = () => send({ type:'death_save' });
  document.querySelectorAll('[data-help]').forEach((b) => b.onclick = () =>
    send({ type: 'help_ally', mode: b.dataset.help, targetId: b.dataset.target }));
}
if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = () => {};

// ---------- Notificações (sino estilo celular, individual) ----------
let notifOpen = false;
function renderNotifications() {
  const bell = document.getElementById('notifBell');
  const badge = document.getElementById('notifBadge');
  const panel = document.getElementById('notifPanel');
  const list = document.getElementById('notifList');
  const clearBtn = document.getElementById('notifClearBtn');
  if (!bell || !badge || !panel || !list) return;
  bell.hidden = !me; if (!me) { panel.hidden = true; notifOpen = false; }
  const items = state?.notifications || [];
  const unread = items.filter((n) => !n.read).length;
  badge.hidden = !unread;
  badge.textContent = unread > 9 ? '9+' : String(unread);
  bell.classList.toggle('has-unread', unread > 0);
  panel.hidden = !notifOpen;
  bell.setAttribute('aria-expanded', String(!!notifOpen));
  bell.setAttribute('aria-label', unread ? `Notificações, ${unread} não lida(s)` : 'Notificações');
  if (clearBtn) clearBtn.disabled = !items.length;
  list.innerHTML = items.length ? items.map((n) => `<article class="notif-item ${n.read ? '' : 'unread'}">
    <strong>${esc(n.icon || '🔔')} ${esc(n.title || '')}</strong>
    <p>${esc(n.text || '')}</p>
    ${n.kind === 'guild_invite' && !n.resolved ? `<div class="row wrap"><button class="btn gold small" type="button" data-guild-accept="${esc(n.id)}">✅ Aceitar e entrar na guilda</button><button class="btn dark small" type="button" data-guild-refuse="${esc(n.id)}">Recusar</button></div>` : n.kind === 'guild_invite' ? `<p class="muted small">${n.resolved === 'accepted' ? '✅ Você aceitou — está na guilda.' : 'Convite recusado.'}</p>` : ''}
    <time>${new Date(n.at || Date.now()).toLocaleString('pt-BR')}</time></article>`).join('')
    : '<p class="muted small">Nenhuma notificação ainda. Jogue: XP, level up, missão nova e criatura nova aparecem aqui.</p>';
}
document.getElementById('notifClearBtn')?.addEventListener('click', () => {
  if (state) state.notifications = [];
  renderNotifications();
  send({ type: 'notifications_clear' });
});
// Beta 1.0.12 (Gabriel): limpar o chat de combate e o Registro da mesa,
// igual ao limpar notificações — só para o próprio jogador, sem apagar
// combate, iniciativa, PV, saves, missões nem a memória do Mestre.
for (const [btnId, which, elId] of [['clearCombatLogBtn', 'combat', 'combatLog'],
                                    ['clearTableLogBtn', 'table', 'log']]) {
  document.getElementById(btnId)?.addEventListener('click', () => {
    if (state) {
      state.logClear = { ...(state.logClear || {}),
        [which]: Math.max(0, ...(state.log || []).map((l) => Number(l.seq) || 0)) };
      const el = document.getElementById(elId);
      if (el) el.innerHTML = '<p class="muted small">🧹 Registro limpo para você. Novas mensagens aparecem aqui.</p>';
    }
    send({ type: 'log_clear', which });
    toast('🧹 Registro limpo só para você — os outros continuam vendo.');
  });
}
document.getElementById('notifBell')?.addEventListener('click', () => {
  notifOpen = !notifOpen;
  renderNotifications();
  if (notifOpen && (state?.notifications || []).some((n) => !n.read))
    send({ type: 'notifications_read' });
});

// Botão pequeno: missões disponíveis, descrição breve e objetiva (quiz 10)
document.getElementById('missionSuggestBtn')?.addEventListener('click', () => {
  const box = document.getElementById('missionSuggestBox');
  if (!box) return;
  const m = state?.mission || {};
  const lines = [];
  lines.push(`⭐ Principal: ${m.campaignTitle || 'missão atual'} — ${state?.scene?.objective || 'siga o objetivo da cena.'}`);
  for (const side of (m.sideMissions || []).slice(0, 4))
    lines.push(`• Paralela: ${side.title} — ${side.objective || side.desc || 'fale com o NPC para detalhes.'}${side.rewardGp ? ` Recompensa: ${side.rewardGp} po.` : ''}`);
  if (m.nextMission?.unlocked) lines.push(`➡️ Próxima: ${m.nextMission.title} — liberada, anfitrião avança em Configurações.`);
  if (m.finished) lines.push('🌲 Farm de XP: floresta, dia ou noite, criaturas simples; noite rende +25% XP.');
  lines.push('🎒 Seu Baltazar: chame o nome dele 3 vezes para a loja andarilha. ✨ Loja mágica em toda cidade.');
  const fest = state?.scene?.clock?.festival;
  if (fest) lines.push(`🎉 ${fest.name} (${fest.season}) em ${fest.city}, ${fest.region}${fest.here ? ' — vocês estão na região!' : ' — viagem rápida até lá quando a região estiver descoberta'}: ${fest.desc}. Minijogos com dados, recompensas e missão temática.`);
  lines.push('🧭 Viagem rápida: botão junto do relógio, para regiões já descobertas. 🍽️ Fome afeta testes — coma antes de teste difícil. ⭐ XP também vem de roleplay e descoberta.');
  box.innerHTML = lines.map((l) => `<p>${esc(l)}</p>`).join('');
  box.hidden = !box.hidden;
});

// Loja do Seu Baltazar (Beta 1.0.15, Gabriel): ícone flutuante 🎒 igual
// chat/sino em TODAS as abas; abre/fecha a lista de itens e valores só
// para este jogador (fechar NÃO manda baltazar_done nem faz ele sair).
// Quando ele vai embora, servidor manda baltazarShop=null e ícone+lista
// somem/indisponíveis. Consumível compra ×1/×5/×10 e empilha (repor).
let baltazarOpen = false;
let baltazarShopAt = null;
function renderBaltazarShop() {
  const box = document.getElementById('baltazarShop');
  const toggle = document.getElementById('baltazarToggle');
  const badge = document.getElementById('baltazarBadge');
  if (!box || !toggle) return;
  const shop = me ? state?.baltazarShop : null;
  if (!shop) {
    baltazarOpen = false; baltazarShopAt = null;
    toggle.hidden = true; box.hidden = true; box.dataset.sig = '';
    toggle.setAttribute('aria-expanded', 'false');
    return;
  }
  if (baltazarShopAt !== shop.at) { baltazarShopAt = shop.at; baltazarOpen = true; }
  toggle.hidden = false;
  box.hidden = !baltazarOpen;
  toggle.setAttribute('aria-expanded', String(baltazarOpen));
  toggle.setAttribute('aria-label', baltazarOpen
    ? 'Fechar catálogo do Seu Baltazar' : 'Abrir catálogo do Seu Baltazar');
  if (badge) badge.hidden = baltazarOpen;
  if (!baltazarOpen) return;
  const myChar = state.characters[state.players[me.playerId]?.charId] || {};
  const sig = JSON.stringify([shop.at, shop.items.map((i) => i.name + i.price),
    myChar.gold, (myChar.inventory || []).map((x) => x.name + x.qty)]);
  if (box.dataset.sig === sig && box.innerHTML) return;
  box.dataset.sig = sig;
  const sellPreview = (x) => Math.max(1, Math.floor(((shop.items.find((i) => x.name.startsWith(i.name))?.price)
    || (/poção/i.test(x.name) ? 50 : /espada|arco|cajado|armadura/i.test(x.name) ? 60 : 10)) / 2));
  box.innerHTML = `<div class="baltazar-head"><h3 class="serif">🎒 Seu Baltazar, o Mochileiro — itens e valores</h3>
      <button class="btn dark small" type="button" id="baltazarClose" aria-label="Fechar catálogo do Seu Baltazar">✕</button></div>
    <p class="muted small">Negociando agora. Feche no 🎒 e reabra quando quiser — ele só vai embora quando todos escolherem/terminarem. Consumível repõe em quantidade e empilha na mochila.</p>
    ${shop.items.map((it) => `<article class="shop-item"><strong>${esc(it.name)}</strong> — ${it.price} po${it.consumable ? ' cada' : ''}
      <p>${esc(it.desc || '')}${it.effect ? ` <em>Efeito: ${esc(it.effect)}</em>` : ''}</p>
      <button class="btn gold small" type="button" data-baltazar-buy="${esc(it.name)}" data-qty="1">Comprar${it.consumable ? ' ×1' : ''}</button>
      ${it.consumable ? `<button class="btn gold small" type="button" data-baltazar-buy="${esc(it.name)}" data-qty="5">Comprar ×5 (${it.price * 5} po)</button>
      <button class="btn gold small" type="button" data-baltazar-buy="${esc(it.name)}" data-qty="10">Comprar ×10 (${it.price * 10} po)</button>` : ''}
      <button class="btn small" type="button" data-baltazar-neg="${esc(it.name)}" data-pct="10">Negociar −10%</button>
      <button class="btn small" type="button" data-baltazar-neg="${esc(it.name)}" data-pct="30">Pedir −30%</button></article>`).join('')}
    <h4>🎒 Seu inventário — toque/arraste para vender ao Seu Baltazar</h4>
    <p class="muted small">Suas moedas: ${myChar.gold || 0} po. Venda = metade do valor, com confirmação; consumível vende 1 por vez.</p>
    <div id="sellDrop" class="equip-slot"><span>💰 Solte aqui para vender</span></div>
    <div class="row wrap">${(myChar.inventory || []).map((x) =>
      `<span class="equip-item" draggable="true" tabindex="0" role="button" aria-label="Vender ${esc(x.name)} ao Seu Baltazar (Enter)" data-sell-item="${esc(x.name)}">🎒 ${esc(x.name)} ×${x.qty || 1} — vende por ~${sellPreview(x)} po</span>`).join('') || '<span class="muted">Inventário vazio.</span>'}</div>
    <button class="btn dark small" type="button" id="baltazarDone">Não quero nada / terminei</button>`;
  box.querySelectorAll('[data-baltazar-neg]').forEach((b) => b.onclick = () => send({ type: 'baltazar_negotiate', item: b.dataset.baltazarNeg, pct: Number(b.dataset.pct) }));
  box.querySelectorAll('[data-baltazar-buy]').forEach((b) => b.onclick = () => send({ type: 'baltazar_buy', item: b.dataset.baltazarBuy, qty: Number(b.dataset.qty) || 1 }));
  document.getElementById('baltazarDone').onclick = () => send({ type: 'baltazar_done' });
  document.getElementById('baltazarClose').onclick = () => { baltazarOpen = false; renderBaltazarShop(); toggle.focus(); };
}
document.getElementById('baltazarToggle')?.addEventListener('click', () => {
  if (!state?.baltazarShop) return;
  baltazarOpen = !baltazarOpen;
  renderBaltazarShop();
});
document.addEventListener('dragstart', (e) => {
  const item = e.target.closest?.('[data-equip-item]');
  if (item) e.dataTransfer.setData('text/plain', item.dataset.equipItem);
});
document.addEventListener('dragover', (e) => { if (e.target.closest?.('[data-equip-slot]')) e.preventDefault(); });
document.addEventListener('drop', (e) => {
  const slot = e.target.closest?.('[data-equip-slot]'); if (!slot) return;
  e.preventDefault();
  send({ type: 'equip_item', slot: slot.dataset.equipSlot, item: e.dataTransfer.getData('text/plain') });
});

document.addEventListener('dragstart', (e) => {
  const item = e.target.closest?.('[data-sell-item]');
  if (item) e.dataTransfer.setData('text/x-sell-item', item.dataset.sellItem);
});
document.addEventListener('dragover', (e) => { if (e.target.closest?.('#sellDrop')) e.preventDefault(); });
document.addEventListener('drop', (e) => {
  if (!e.target.closest?.('#sellDrop')) return;
  e.preventDefault();
  const item = e.dataTransfer.getData('text/x-sell-item') || e.dataTransfer.getData('text/plain');
  if (item && confirm(`Vender "${item}" para o Seu Baltazar?`)) send({ type: 'baltazar_sell', item });
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const it = e.target.closest?.('[data-sell-item]'); if (!it) return;
  e.preventDefault();
  if (confirm(`Vender "${it.dataset.sellItem}" para o Seu Baltazar?`))
    send({ type: 'baltazar_sell', item: it.dataset.sellItem });
});
document.addEventListener('click', (e) => {
  const un = e.target.closest?.('[data-unequip-slot]');
  if (un) { send({ type: 'equip_item', slot: un.dataset.unequipSlot, item: '' }); toast('↩️ Item retirado — voltou para a mochila.'); return; }
  const b = e.target.closest?.('[data-pet-swap]');
  if (b) send({ type: 'pet_swap', name: b.dataset.petSwap });
  const st = e.target.closest?.('[data-pet-store]');
  if (st) send({ type: 'pet_store' });
});
document.addEventListener('dragover', (e) => { if (e.target.closest?.('#trashDrop')) e.preventDefault(); });
document.addEventListener('drop', (e) => {
  if (!e.target.closest?.('#trashDrop')) return;
  e.preventDefault();
  const item = e.dataTransfer.getData('text/plain');
  if (!item) return;
  const important = /(mágic|magic|lendar|orbe|espada|armadura|cajado)/i.test(item);
  if (!important || confirm(`"${item}" parece importante. Descartar mesmo assim?`)) send({ type: 'discard_item', item });
});

document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-pet-release]');
  if (b && confirm(`Soltar ${b.dataset.petRelease} de volta para a natureza?`)) send({ type: 'pet_release', name: b.dataset.petRelease });
});

document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target?.id === 'worldMapFigure') {
    e.preventDefault(); e.target.click(); return;
  }
  if (e.key !== 'Escape') return; if (baltazarOpen) { baltazarOpen = false; renderBaltazarShop(); document.getElementById('baltazarToggle')?.focus(); } if (notifOpen) { notifOpen = false; renderNotifications(); document.getElementById('notifBell')?.focus(); } const clockPanel=document.getElementById('clockPanel'); if (clockPanel && !clockPanel.hidden) { clockPanel.hidden=true; document.getElementById('clockBtn')?.setAttribute('aria-expanded','false'); document.getElementById('clockBtn')?.focus(); } });

// Beta 1.0.8: equipar por toque/teclado (celular não arrasta HTML5)
function equipByTap(item){ if(!item) return; const n=item.toLowerCase();
  const slot=/elmo|capacete|chapéu|chapeu|coroa/.test(n)?'head':/amuleto|colar/.test(n)?'accessory':/anel/.test(n)?'accessory':/armadura|cota|peitoral|manto|capa/.test(n)?'body':/escudo/.test(n)?'left':'right';
  send({type:'equip_item',slot,item}); }
document.addEventListener('click',(e)=>{ const it=e.target.closest?.('[data-equip-item]'); if(it) equipByTap(it.dataset.equipItem); });
document.addEventListener('keydown',(e)=>{ if(e.key!=='Enter'&&e.key!==' ')return; const it=e.target.closest?.('[data-equip-item]'); if(it){e.preventDefault();equipByTap(it.dataset.equipItem);} });
// vender por toque: clique no item da loja do Baltazar vende com confirmação
document.addEventListener('click',(e)=>{ const it=e.target.closest?.('[data-sell-item]'); if(it&&confirm(`Vender "${it.dataset.sellItem}" para o Seu Baltazar?`)) send({type:'baltazar_sell',item:it.dataset.sellItem}); });
