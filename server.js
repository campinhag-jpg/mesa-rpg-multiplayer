// Mesa de RPG Multiplayer — servidor Node sem dependências externas.
// HTTP (arquivos do cliente) + WebSocket (sincronização em tempo real) no mesmo processo.
// Chaves (Azure Speech / modelo de linguagem) SÓ por variáveis de ambiente do servidor.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STEP_MS = Number(process.env.STEP_MS || 2600); // ritmo das etapas narradas do combate
const AZURE_KEY = process.env.AZURE_SPEECH_KEY || '';
const AZURE_REGION = /^[a-z0-9]+$/.test(process.env.AZURE_SPEECH_REGION || '') ? process.env.AZURE_SPEECH_REGION : 'eastus2';
const AZURE_VOICE = /^[A-Za-z]{2}-[A-Za-z]{2}-[A-Za-z]+Neural$/.test(process.env.AZURE_SPEECH_VOICE || '')
  ? process.env.AZURE_SPEECH_VOICE : 'pt-BR-AntonioNeural'; // opção: pt-BR-FranciscaNeural
const LLM_KEY = process.env.LLM_API_KEY || '';
const LLM_BASE = (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
const LLM_MODEL = process.env.LLM_MODEL || 'gpt-4o-mini';

const uid = (n = 8) => crypto.randomBytes(n).toString('hex');
const roomCode = () => Array.from({ length: 6 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[crypto.randomInt(31)]).join('');
const d = (sides) => 1 + crypto.randomInt(sides);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------- Personagens iniciais (fichas reais do grupo) ----------
function seedCharacters() {
  return {
    daichi: { id: 'daichi', name: 'Daichi no Ikari', cls: 'Monge', level: 1, hp: 9, maxHp: 9, ac: 14, init: 2,
      attrs: { FOR: 13, DES: 15, CON: 12, INT: 10, SAB: 15, CAR: 10 },
      attack: { name: 'Golpe desarmado', bonus: 4, dice: 6, dmgBonus: 2 }, photo: '', ownerId: null,
      objective: 'Poder elemental da terra (Guerreiro dos Elementos)' },
    destruidor: { id: 'destruidor', name: 'O Destruidor de Éons', cls: 'Druida', level: 1, hp: 10, maxHp: 10, ac: 10, init: 0,
      attrs: { FOR: 15, DES: 11, CON: 14, INT: 15, SAB: 11, CAR: 9 },
      attack: { name: 'Raio de fogo', bonus: 2, dice: 10, dmgBonus: 0 }, photo: '', ownerId: null,
      objective: 'Equilíbrio entre caos e ordem' },
    vayl: { id: 'vayl', name: 'Vayl, o levantador de mortos', cls: 'Bruxo', level: 1, hp: 10, maxHp: 10, ac: 12, init: 2,
      attrs: { FOR: 8, DES: 14, CON: 14, INT: 10, SAB: 12, CAR: 16 },
      attack: { name: 'Foice', bonus: 1, dice: 4, dmgBonus: 0 }, photo: '', ownerId: null,
      objective: 'Servir a Myrkul' },
  };
}

// ---------- Mestre roteirizado (reserva, funciona sem nenhuma chave) ----------
const SCENES = [
  { title: 'O Sino que Não Devia Tocar',
    objective: 'Descobrir quem tocou o sino — pistas 0 de 3.',
    text: 'Meia-noite. Na floresta onde os mortos não descansam, um sino toca sozinho na torre em ruínas. Daichi sente a terra tremer sob os pés; o Destruidor de Éons percebe o equilíbrio rachar; Vayl ouve os mortos sussurrando o nome de vocês três. Vocês estão na clareira, diante da torre. O que vocês fazem?' },
  { title: 'Pegadas que Não São de Gente',
    objective: 'Seguir as pegadas — pistas 1 de 3.',
    text: 'Ao redor da torre, pegadas fundas demais para um homem e leves demais para uma fera. Um corvo observa vocês e, com voz quase humana, grasna: "Ele já sabe os nomes de vocês." O vento traz cheiro de terra molhada e incenso velho. O que vocês fazem?' },
  { title: 'A Porta dos Nomes',
    objective: 'Abrir a Porta dos Nomes — pistas 2 de 3.',
    text: 'A porta da torre não tem fechadura: tem nomes gravados, e os três últimos são os de vocês, ainda frescos na madeira. Do outro lado, algo respira devagar, esperando. Vocês podem tentar abrir, conversar com o que está lá dentro, se esconder ou recuar. O que vocês fazem?' },
];

function interpretAction(text, char) {
  const t = text.toLowerCase();
  const pick = (skill, bonus, dc, why) => ({ skill, bonus, dc, why });
  if (/(escond|furtiv|silêncio|silencio|sombra)/.test(t)) return pick('Furtividade', Math.floor(((char.attrs.DES ?? 10) - 10) / 2) + 2, 13, 'passar sem ser notado');
  if (/(olh|procur|investig|examin|pista|rastro|pegada)/.test(t)) return pick('Investigação', Math.floor(((char.attrs.INT ?? 10) - 10) / 2) + 2, 12, 'encontrar o que está escondido');
  if (/(convers|convenc|persuad|negoci|falar|pergunt)/.test(t)) return pick('Persuasão', Math.floor(((char.attrs.CAR ?? 10) - 10) / 2) + 2, 13, 'convencer sem lutar');
  if (/(intimid|ameaç|ameac|grit)/.test(t)) return pick('Intimidação', Math.floor(((char.attrs.CAR ?? 10) - 10) / 2) + 2, 13, 'impor respeito pelo medo');
  if (/(escal|subir|pular|salt|correr|empurr|força|forca|arromb)/.test(t)) return pick('Atletismo', Math.floor(((char.attrs.FOR ?? 10) - 10) / 2) + 2, 13, 'vencer o obstáculo com o corpo');
  if (/(magia|feitiço|feitico|conjura|ritual|morto|espírito|espirito)/.test(t)) return pick('Arcanismo', Math.floor(((char.attrs.INT ?? 10) - 10) / 2) + 2, 13, 'usar o conhecimento do oculto');
  if (/(natureza|animal|lobo|floresta|planta|terra)/.test(t)) return pick('Sobrevivência', Math.floor(((char.attrs.SAB ?? 10) - 10) / 2) + 2, 12, 'ler os sinais da natureza');
  return pick('Percepção', Math.floor(((char.attrs.SAB ?? 10) - 10) / 2) + 2, 12, 'perceber o que importa na cena');
}

// ---------- Salas + persistência simples em JSON ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'rooms.json');
let rooms = {};
try { rooms = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { rooms = {}; }
for (const r of Object.values(rooms)) { r.clients = new Set(); for (const p of Object.values(r.players)) p.connected = false; }
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const out = {};
    for (const [code, r] of Object.entries(rooms)) { const { clients, ...rest } = r; out[code] = rest; }
    try { fs.writeFileSync(DB_FILE, JSON.stringify(out)); } catch (e) { console.error('save falhou', e.message); }
  }, 300);
}

function newRoom() {
  const code = roomCode();
  const room = { code, hostId: null, phase: 'lobby', sceneIdx: 0, players: {}, characters: seedCharacters(),
    turnOrder: [], turnIdx: 0, pendingTest: null, combat: null, narration: null, log: [], clients: new Set() };
  rooms[code] = room; save();
  return room;
}
function publicState(room) {
  const { clients, ...rest } = room;
  const players = {};
  for (const [id, p] of Object.entries(room.players)) { const { token, ...pub } = p; players[id] = pub; }
  return { ...rest, players, scene: SCENES[room.sceneIdx], voice: {
    azure: !!AZURE_KEY, azureVoice: AZURE_VOICE, azureRegion: AZURE_REGION,
    server: !!AZURE_KEY, provider: AZURE_KEY ? 'azure' : 'device', llm: !!LLM_KEY } };
}
function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  for (const c of room.clients) c.send(data);
}
function broadcastState(room) { broadcast(room, { type: 'state', state: publicState(room) }); save(); }
function log(room, text) { room.log.push({ at: Date.now(), text }); if (room.log.length > 200) room.log.shift(); }

// ---------- Narração sincronizada (Azure Speech, chave só no servidor) ----------
const audioCache = new Map();
const xmlEsc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const speechText = (text) => text.replace(/\bPV\b/g, 'pontos de vida').replace(/\bCA\b/g, 'classe de armadura')
  .replace(/[🎙️✍️🎲✅⏳🚪👋↺⏸▶]/gu, '').replace(/\s+/g, ' ').trim();

async function azureSynthesize(text) {
  const ssml = `<speak version="1.0" xml:lang="pt-BR"><voice name="${AZURE_VOICE}">${xmlEsc(speechText(text))}</voice></speak>`;
  let res;
  try {
    res = await fetch(`https://${AZURE_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: { 'Ocp-Apim-Subscription-Key': AZURE_KEY, 'content-type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'mesa-rpg-multiplayer' },
      body: ssml, signal: AbortSignal.timeout(15000),
    });
  } catch (e) { throw new Error(`Azure Speech não respondeu na região ${AZURE_REGION} (${e.name === 'TimeoutError' ? 'tempo esgotado' : 'falha de rede'}). Confira AZURE_SPEECH_REGION.`); }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    const hint = res.status === 401 || res.status === 403
      ? 'chave recusada: confira AZURE_SPEECH_KEY (Chave 1 do recurso) e se a região é a mesma do recurso'
      : res.status === 429 ? 'cota/limite do plano atingido: aguarde ou confira o recurso Speech'
      : res.status === 400 ? `pedido recusado: confira AZURE_SPEECH_VOICE (${AZURE_VOICE})`
      : 'erro do serviço Azure Speech';
    throw new Error(`Azure Speech respondeu ${res.status}: ${hint}.${detail ? ` Detalhe: ${detail}` : ''}`);
  }
  return Buffer.from(await res.arrayBuffer());
}


// Só Azure Speech (grátis F0, confirmado pelo Gabriel); sem chave/falha, voz do aparelho.
async function synthesizeServerVoice(text) {
  if (!AZURE_KEY) throw new Error('Nenhuma voz de servidor configurada (AZURE_SPEECH_KEY vazia).');
  return { buf: await azureSynthesize(text), provider: 'azure' };
}

async function narrate(room, text, kind = 'scene') {
  const id = uid(6);
  const startAt = Date.now() + 1800; // todos os aparelhos começam juntos
  room.narration = { id, text, kind, paused: false, startedAt: startAt, audioUrl: null, voiceError: null };
  log(room, `🎙️ Mestre: ${text}`);
  broadcast(room, { type: 'narration', narration: room.narration });
  broadcastState(room);
  if (AZURE_KEY) {
    try {
      const { buf, provider } = await synthesizeServerVoice(text);
      audioCache.set(id, buf);
      if (room.narration?.id === id) {
        room.narration.audioUrl = `/api/audio/${id}`; room.narration.provider = provider;
        broadcast(room, { type: 'narration', narration: room.narration });
      }
    } catch (e) {
      console.error('Voz do servidor falhou (voz do aparelho assume):', e.message);
      if (room.narration?.id === id) {
        room.narration.voiceError = e.message;
        broadcast(room, { type: 'narration', narration: room.narration });
      }
    }
  }
  return room.narration;
}

async function llmNarrate(prompt, fallback) {
  if (!LLM_KEY) return fallback;
  try {
    const res = await fetch(`${LLM_BASE}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${LLM_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: LLM_MODEL, messages: [
        { role: 'system', content: 'Você é o Mestre de uma campanha de D&D 2024 em pt-BR: sombria, clássica, com humor e perigo. Narre em 2-4 frases, sem decidir pelos jogadores, e termine perguntando o que fazem quando fizer sentido. Nunca invente números: os dados já decidiram.' },
        { role: 'user', content: prompt }], max_tokens: 300 }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return fallback;
    const j = await res.json();
    return j.choices?.[0]?.message?.content?.trim() || fallback;
  } catch { return fallback; }
}

// ---------- Regras ----------
const currentCharId = (room) => room.combat ? room.combat.order[room.combat.idx]?.charId : room.turnOrder[room.turnIdx];
function advanceTurn(room) {
  if (room.combat) { room.combat.idx = (room.combat.idx + 1) % room.combat.order.length; }
  else if (room.turnOrder.length) room.turnIdx = (room.turnIdx + 1) % room.turnOrder.length;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function monsterTurns(room) {
  // Roda turnos de monstros (totalmente descritos) até voltar a um jogador ou o combate acabar.
  while (room.combat) {
    const entry = room.combat.order[room.combat.idx];
    if (!entry || entry.kind === 'player') break;
    const mon = room.combat.monsters.find((m) => m.id === entry.monsterId);
    if (!mon || mon.hp <= 0) { advanceTurn(room); continue; }
    const targets = Object.values(room.characters).filter((c) => c.ownerId && c.hp > 0);
    if (!targets.length) { await narrate(room, 'O grupo caiu... mas a história não termina aqui. O Mestre encerra o combate para vocês se recuperarem.', 'combat'); room.combat = null; break; }
    const target = targets[crypto.randomInt(targets.length)];
    const next = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
    await narrate(room, `Turno de ${mon.name}. Ele rosna, baixa as orelhas e avança contra ${target.name} para morder! Depois dele, é a vez de ${next.label}.`, 'combat');
    broadcastState(room); await sleep(STEP_MS);
    if (!room.combat) break;
    const roll = d(20), total = roll + mon.bonus;
    if (total >= target.ac) {
      const dmg = d(mon.dice) + mon.dmgBonus, before = target.hp;
      target.hp = Math.max(0, target.hp - dmg);
      await narrate(room, `${mon.name} rolou ${roll} + ${mon.bonus} = ${total} contra a CA ${target.ac} de ${target.name}: ACERTOU! Causou ${dmg} de dano. ${target.name} estava com ${before} PV e agora está com ${target.hp} PV.`, 'combat');
    } else {
      await narrate(room, `${mon.name} rolou ${roll} + ${mon.bonus} = ${total} contra a CA ${target.ac} de ${target.name}: ERROU! ${target.name} desvia no último instante.`, 'combat');
    }
    broadcastState(room); await sleep(STEP_MS);
    advanceTurn(room); broadcastState(room);
  }
  if (room.combat && room.combat.monsters.every((m) => m.hp <= 0)) {
    room.combat = null;
    await narrate(room, 'O último inimigo cai. Silêncio na floresta — e então, ao longe, o sino toca de novo, uma única vez. Vocês venceram esta luta. O que vocês fazem?', 'scene');
    broadcastState(room);
  }
}

function startCombat(room) {
  const players = Object.values(room.characters).filter((c) => c.ownerId);
  const wolves = Array.from({ length: Math.max(2, players.length) }, (_, i) => ({
    id: `lobo${i + 1}`, name: `Lobo sombrio ${i + 1}`, hp: 11, maxHp: 11, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, init: d(20) + 2 }));
  const order = [
    ...players.map((c) => ({ kind: 'player', charId: c.id, label: c.name, init: d(20) + (c.init || 0) })),
    ...wolves.map((m) => ({ kind: 'monster', monsterId: m.id, label: m.name, init: m.init })),
  ].sort((a, b) => b.init - a.init);
  room.combat = { monsters: wolves, order, idx: 0 };
  room.phase = 'combat';
  return order;
}

// ---------- WebSocket mínimo (RFC 6455), sem dependências ----------
function wsAccept(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function encodeFrame(str) {
  const payload = Buffer.from(str);
  let header;
  if (payload.length < 126) { header = Buffer.from([0x81, payload.length]); }
  else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([header, payload]);
}
class WSClient {
  constructor(socket) { this.socket = socket; this.buf = Buffer.alloc(0); this.frag = []; this.room = null; this.playerId = null; }
  send(str) { try { this.socket.write(encodeFrame(str)); } catch {} }
  sendObj(o) { this.send(JSON.stringify(o)); }
  feed(chunk, onMessage, onClose) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const fin = (this.buf[0] & 0x80) !== 0, op = this.buf[0] & 0x0f;
      let len = this.buf[1] & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      const masked = (this.buf[1] & 0x80) !== 0;
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      let payload = this.buf.subarray(off, off + len);
      if (masked) { const mask = this.buf.subarray(off - 4, off); payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])); }
      this.buf = this.buf.subarray(off + len);
      if (op === 8) { onClose(); return; }
      if (op === 9) { try { this.socket.write(Buffer.from([0x8a, 0])); } catch {} continue; }
      if (op === 1 || op === 0) {
        this.frag.push(payload);
        if (fin) { const msg = Buffer.concat(this.frag).toString('utf8'); this.frag = []; onMessage(msg); }
      }
    }
  }
}

// ---------- Lógica de mensagens ----------
async function handle(client, raw) {
  let m; try { m = JSON.parse(raw); } catch { return; }
  const err = (text) => client.sendObj({ type: 'error', text });
  const room = client.room, me = room?.players[client.playerId];
  const isHost = room && room.hostId === client.playerId;

  if (m.type === 'create_room' || m.type === 'join_room') {
    const r = m.type === 'create_room' ? newRoom() : rooms[String(m.code || '').toUpperCase()];
    if (!r) return err('Sala não encontrada. Confira o código do convite.');
    const playerName = String(m.playerName || '').trim().slice(0, 40);
    if (!playerName) return err('Diga seu nome de jogador para entrar.');
    let charId = m.characterId;
    if (m.newCharacter) {
      const n = m.newCharacter;
      if (!String(n.name || '').trim()) return err('O personagem novo precisa de um nome.');
      charId = 'c' + uid(4);
      const num = (v, def, a, b) => clamp(Number.isFinite(+v) ? +v : def, a, b);
      r.characters[charId] = { id: charId, name: String(n.name).slice(0, 60), cls: String(n.cls || 'Aventureiro').slice(0, 40),
        level: num(n.level, 1, 1, 10), hp: num(n.hp, 10, 1, 200), maxHp: num(n.hp, 10, 1, 200), ac: num(n.ac, 12, 5, 30),
        init: num(n.init, 0, -5, 10),
        attrs: Object.fromEntries(['FOR','DES','CON','INT','SAB','CAR'].map((k) => [k, num(n.attrs?.[k], 10, 3, 20)])),
        attack: { name: String(n.attackName || 'Ataque').slice(0, 40), bonus: num(n.attackBonus, 3, -5, 15), dice: [4,6,8,10,12].includes(+n.attackDice) ? +n.attackDice : 8, dmgBonus: num(n.dmgBonus, 0, -5, 15) },
        photo: typeof n.photo === 'string' && n.photo.startsWith('data:image/') && n.photo.length < 600000 ? n.photo : '',
        ownerId: null, objective: String(n.objective || '').slice(0, 120) };
    }
    const ch = r.characters[charId];
    if (!ch) return err('Escolha um personagem ou adicione um novo com a ficha.');
    if (ch.ownerId && r.players[ch.ownerId]?.connected) return err(`${ch.name} já está sendo jogado por outra pessoa nesta sala.`);
    const playerId = uid(6), token = uid(16);
    r.players[playerId] = { id: playerId, name: playerName, charId, ready: false, connected: true, token };
    ch.ownerId = playerId;
    if (!r.hostId) r.hostId = playerId;
    if (!r.turnOrder.includes(charId)) r.turnOrder.push(charId);
    client.room = r; client.playerId = playerId; r.clients.add(client);
    log(r, `🚪 ${playerName} entrou como ${ch.name}.`);
    client.sendObj({ type: 'joined', code: r.code, playerId, token, isHost: r.hostId === playerId });
    broadcastState(r);
    return;
  }
  if (!room || !me) return err('Entre numa sala primeiro.');

  switch (m.type) {
    case 'ready': me.ready = !!m.ready; log(room, `${me.ready ? '✅' : '⏳'} ${me.name} ${me.ready ? 'está pronto' : 'não está pronto'}.`); broadcastState(room); break;
    case 'start': {
      if (!isHost) return err('Só o anfitrião pode começar a narração.');
      const connected = Object.values(room.players).filter((p) => p.connected);
      if (!connected.every((p) => p.ready)) return err('Ainda há jogador que não marcou "Estou pronto".');
      room.phase = 'playing'; room.turnIdx = 0;
      await narrate(room, SCENES[room.sceneIdx].text);
      break;
    }
    case 'action': {
      if (room.phase === 'lobby') return err('A campanha ainda não começou. Marquem "Estou pronto".');
      if (room.combat) return err('Em combate, use os botões de ataque/defesa do seu turno.');
      if (currentCharId(room) !== me.charId) return err(`Aguarde: agora é o turno de ${room.characters[currentCharId(room)]?.name}. Cada jogador comanda só o próprio personagem.`);
      if (room.pendingTest) return err('Role o dado do teste pedido antes de outra ação.');
      const text = String(m.text || '').trim().slice(0, 500);
      if (!text) return err('Escreva o que seu personagem faz.');
      const ch = room.characters[me.charId];
      const test = interpretAction(text, ch);
      room.pendingTest = { charId: me.charId, action: text, ...test };
      log(room, `✍️ ${ch.name}: ${text}`);
      await narrate(room, `${ch.name}, antes de agir, o contexto: vocês estão em "${SCENES[room.sceneIdx].title}" e o objetivo é ${SCENES[room.sceneIdx].objective} Para ${test.why}, faça um teste de ${test.skill}: role um d20 e some ${test.bonus >= 0 ? '+' : ''}${test.bonus} da sua ficha. Precisa de ${test.dc} ou mais. Toque em Rolar quando estiver pronto — o dado é seu.`, 'test');
      break;
    }
    case 'roll_test': {
      const pt = room.pendingTest;
      if (!pt) return err('Nenhum teste pendente.');
      if (pt.charId !== me.charId) return err('Só quem está agindo rola este dado.');
      const roll = d(20), total = roll + pt.bonus, ok = total >= pt.dc;
      room.pendingTest = null;
      broadcast(room, { type: 'dice', dice: { sides: 20, result: roll, label: `${room.characters[pt.charId].name} — ${pt.skill}`, at: Date.now() } });
      const fallback = `${room.characters[pt.charId].name} rolou ${roll} ${pt.bonus >= 0 ? '+' : '−'} ${Math.abs(pt.bonus)} = ${total}, precisava de ${pt.dc}: ${ok ? 'SUCESSO! A ação funciona e o grupo avança um passo — uma nova pista se revela.' : 'Não foi dessa vez. A consequência aparece, mas ninguém fica sem saída: o grupo aprende algo com o erro.'} ${roll === 20 ? 'CRÍTICO! ' : ''}${roll === 1 ? 'Um tropeço memorável! ' : ''}Agora é a vez de ${room.characters[room.turnOrder[(room.turnIdx + 1) % room.turnOrder.length]]?.name}. O que vocês fazem?`;
      const text = await llmNarrate(`Cena: ${SCENES[room.sceneIdx].title}. ${room.characters[pt.charId].name} tentou: "${pt.action}". Teste de ${pt.skill}: rolou ${roll}+${pt.bonus}=${total} contra ${pt.dc} (${ok ? 'sucesso' : 'falha'}). Narre a consequência.`, fallback);
      advanceTurn(room);
      await narrate(room, text, 'outcome');
      break;
    }
    case 'free_roll': {
      const sides = [4,5,6,7,8,9,10,12,20,100].includes(+m.sides) ? +m.sides : 20;
      const result = d(sides);
      broadcast(room, { type: 'dice', dice: { sides, result, label: `${me.name} rolou d${sides}`, at: Date.now() } });
      log(room, `🎲 ${me.name} rolou d${sides}: ${result}.`); broadcastState(room);
      break;
    }
    case 'start_combat': {
      if (room.combat) return err('O combate já começou.');
      const order = startCombat(room);
      await narrate(room, `Combate! Lobos sombrios saltam da névoa. Iniciativa: ${order.map((o) => `${o.label} (${o.init})`).join(', ')}. Quem age primeiro é ${order[0].label}. No seu turno: ataque, defenda ou passe — cada um comanda só o próprio personagem.`, 'combat');
      broadcastState(room);
      monsterTurns(room);
      break;
    }
    case 'attack': case 'defend': case 'pass': {
      if (!room.combat) return err('Não há combate agora.');
      const entry = room.combat.order[room.combat.idx];
      if (entry.kind !== 'player' || entry.charId !== me.charId) return err(`Aguarde: agora é o turno de ${entry.label}.`);
      const ch = room.characters[me.charId];
      if (m.type === 'attack') {
        const mon = room.combat.monsters.find((x) => x.id === m.targetId && x.hp > 0) || room.combat.monsters.find((x) => x.hp > 0);
        if (!mon) return err('Nenhum inimigo de pé.');
        const roll = d(20), total = roll + ch.attack.bonus;
        broadcast(room, { type: 'dice', dice: { sides: 20, result: roll, label: `${ch.name} ataca ${mon.name}`, at: Date.now() } });
        if (total >= mon.ac) {
          const dmg = d(ch.attack.dice) + ch.attack.dmgBonus, before = mon.hp;
          mon.hp = Math.max(0, mon.hp - dmg);
          await narrate(room, `${ch.name} usa ${ch.attack.name} contra ${mon.name}: rolou ${roll} + ${ch.attack.bonus} = ${total} contra CA ${mon.ac}: ACERTOU! ${dmg} de dano (${before} → ${mon.hp} PV)${mon.hp === 0 ? `. ${mon.name} cai!` : '.'}`, 'combat');
        } else await narrate(room, `${ch.name} usa ${ch.attack.name} contra ${mon.name}: rolou ${roll} + ${ch.attack.bonus} = ${total} contra CA ${mon.ac}: ERROU.`, 'combat');
      } else if (m.type === 'defend') await narrate(room, `${ch.name} se defende, atento ao próximo golpe.`, 'combat');
      else await narrate(room, `${ch.name} passa o turno, observando o campo de batalha.`, 'combat');
      advanceTurn(room); broadcastState(room);
      monsterTurns(room);
      break;
    }
    case 'pause': case 'resume': case 'restart_narration': case 'restart_table': {
      if (!isHost) return err('Só o anfitrião controla pausa/reinício para todos.');
      if (m.type === 'restart_table') {
        const keepPlayers = room.players, keepHost = room.hostId;
        Object.assign(room, { phase: 'lobby', sceneIdx: 0, turnIdx: 0, pendingTest: null, combat: null, narration: null, log: [] });
        for (const c of Object.values(room.characters)) c.hp = c.maxHp;
        for (const p of Object.values(keepPlayers)) p.ready = false;
        room.players = keepPlayers; room.hostId = keepHost;
        log(room, '↺ O anfitrião reiniciou a mesa.');
        broadcast(room, { type: 'control', action: 'restart_table' }); broadcastState(room);
      } else if (room.narration) {
        if (m.type === 'pause') room.narration.paused = true;
        if (m.type === 'resume') room.narration.paused = false;
        if (m.type === 'restart_narration') { room.narration.paused = false; room.narration.startedAt = Date.now() + 1200; }
        broadcast(room, { type: 'control', action: m.type, narration: room.narration });
        broadcastState(room);
      }
      break;
    }
    case 'next_scene': {
      if (!isHost) return err('Só o anfitrião avança a cena.');
      room.sceneIdx = Math.min(SCENES.length - 1, room.sceneIdx + 1);
      await narrate(room, SCENES[room.sceneIdx].text);
      break;
    }
    case 'level_up': {
      if (!isHost) return err('Só o anfitrião concede o nível (marco da campanha).');
      const ch = room.characters[m.characterId];
      if (!ch || ch.level >= 10) return err('Personagem inválido ou já está no nível 10.');
      ch.level += 1; const gain = 5 + Math.floor(((ch.attrs.CON ?? 10) - 10) / 2);
      ch.maxHp += gain; ch.hp += gain;
      await narrate(room, `${ch.name} subiu para o nível ${ch.level}! Ganhou ${gain} PV (agora ${ch.hp}/${ch.maxHp}). Confira na aba Level Up o que muda e o que vale a pena melhorar rumo ao objetivo: ${ch.objective || 'definir com o jogador'}.`, 'levelup');
      break;
    }
    default: err('Comando desconhecido.');
  }
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const lastVoiceTest = new Map();
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
  if (url.pathname === '/health') return json(200, { ok: true, rooms: Object.keys(rooms).length,
    azure: !!AZURE_KEY, azureVoice: AZURE_VOICE, azureRegion: AZURE_REGION, llm: !!LLM_KEY });
  // Teste da voz do servidor: só o anfitrião da sala (token), para ninguém gastar a cota de fora.
  if (url.pathname === '/api/voice/test' && req.method === 'POST') {
    let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 4096) break; }
    let m = {}; try { m = JSON.parse(body); } catch {}
    const room = rooms[String(m.code || '').toUpperCase()];
    const host = room?.players[room.hostId];
    if (!room || !host || host.token !== m.token) return json(403, { ok: false, error: 'Só o anfitrião da sala pode testar a voz do servidor.' });
    if (Date.now() - (lastVoiceTest.get(room.code) || 0) < 5000) return json(429, { ok: false, error: 'Aguarde alguns segundos entre testes de voz.' });
    lastVoiceTest.set(room.code, Date.now());
    try {
      const { buf, provider } = await synthesizeServerVoice('Eu sou o Mestre. A floresta espera, e o sino não devia ter tocado.');
      const id = 'test-' + uid(6); audioCache.set(id, buf);
      return json(200, { ok: true, provider, voice: AZURE_VOICE, audioUrl: `/api/audio/${id}` });
    } catch (e) { return json(502, { ok: false, provider: 'azure', error: e.message }); }
  }
  if (url.pathname.startsWith('/api/audio/')) {
    const buf = audioCache.get(url.pathname.split('/').pop());
    if (!buf) { res.writeHead(404); return res.end('sem áudio'); }
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'private, max-age=3600' }); return res.end(buf);
  }
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.normalize(path.join(__dirname, 'public', file));
  if (!full.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); return res.end('não encontrado');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});
server.on('upgrade', (req, socket) => {
  if (!req.url.startsWith('/ws') || !req.headers['sec-websocket-key']) { socket.destroy(); return; }
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${wsAccept(req.headers['sec-websocket-key'])}`, '', ''].join('\r\n'));
  const client = new WSClient(socket);
  const onClose = () => {
    if (client.room) {
      client.room.clients.delete(client);
      const p = client.room.players[client.playerId];
      if (p) { p.connected = false; p.ready = false; log(client.room, `👋 ${p.name} saiu.`); broadcastState(client.room); }
    }
    try { socket.destroy(); } catch {}
  };
  socket.on('data', (chunk) => client.feed(chunk, (msg) => handle(client, msg).catch((e) => { console.error(e); client.sendObj({ type: 'error', text: 'Erro interno do servidor.' }); }), onClose));
  socket.on('error', onClose); socket.on('close', onClose);
});
server.listen(PORT, () => console.log(`Mesa de RPG multiplayer em http://localhost:${server.address().port} (Azure: ${AZURE_KEY ? `${AZURE_VOICE} em ${AZURE_REGION}` : 'desligado'}, Mestre IA: ${LLM_KEY ? 'ligado' : 'roteirizado'})`));
