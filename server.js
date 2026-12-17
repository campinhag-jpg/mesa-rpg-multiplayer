// Mesa de RPG Multiplayer — servidor Node sem dependências externas.
// HTTP (arquivos do cliente) + WebSocket (sincronização em tempo real) no mesmo processo.
// Chaves (Azure Speech / Groq) SÓ por variáveis de ambiente do servidor.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STEP_MS = Number(process.env.STEP_MS || 2600); // ritmo das etapas narradas do combate
// Fila de narração: duração estimada por caractere (testes aceleram via ambiente).
const NARRATION_CHAR_MS = Number(process.env.NARRATION_CHAR_MS || 78);
const NARRATION_MIN_MS = Number(process.env.NARRATION_MIN_MS || 2600);
const NARRATION_START_MS = Number(process.env.NARRATION_START_MS || 1500);
const AZURE_KEY = process.env.AZURE_SPEECH_KEY || '';
const AZURE_REGION = /^[a-z0-9]+$/.test(process.env.AZURE_SPEECH_REGION || '') ? process.env.AZURE_SPEECH_REGION : 'eastus2';
const azureVoiceEnv = (name, fallback) =>
  /^[A-Za-z]{2}-[A-Za-z]{2}-[A-Za-z]+Neural$/.test(process.env[name] || '') ? process.env[name] : fallback;
// Voz do Mestre/narrador (Gabriel usa pt-BR-JulioNeural no Render). Falas
// diretas de NPC ganham voz própria: feminina (Francisca) para Marta, Bruna
// etc. e masculina (Antônio) para Tomás, Élio etc. — trocáveis por ambiente.
const AZURE_VOICE = azureVoiceEnv('AZURE_SPEECH_VOICE', 'pt-BR-AntonioNeural');
const AZURE_VOICE_FEMALE = azureVoiceEnv('AZURE_SPEECH_VOICE_FEMALE', 'pt-BR-FranciscaNeural');
const AZURE_VOICE_MALE_NPC = azureVoiceEnv('AZURE_SPEECH_VOICE_MALE_NPC',
  AZURE_VOICE === 'pt-BR-AntonioNeural' ? 'pt-BR-DonatoNeural' : 'pt-BR-AntonioNeural');
// Base alternativa só para testes apontarem para um Azure simulado local.
const AZURE_BASE = /^https?:\/\/[^\s]+$/.test(process.env.AZURE_SPEECH_BASE_URL || '')
  ? process.env.AZURE_SPEECH_BASE_URL.replace(/\/$/, '') : '';
// Mestre IA opcional, cadeia inteligente de provedores gratuitos:
// 1) Google Gemini (Flash-Lite) — interpretação principal;
// 2) Groq — reserva automática se o Gemini falhar/no limite;
// 3) Mestre roteirizado — só se ambos falharem. Chaves só no servidor.
// *_BASE_URL existe para os testes apontarem para um servidor simulado local.
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_BASE = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, '');
const GROQ_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_VISION_MODEL = process.env.GROQ_VISION_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct';
const GROQ_BASE = (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
// Imagens geradas (cenário novo / NPC ou criatura sem retrato presente):
// Cloudflare Workers AI (FLUX) quando configurada no Render; sem ela,
// Pollinations de reserva; arte local por último. Token só em env — nunca
// no código, no chat nem na tela. *_BASE_URL é só para testes com mock.
const CLOUDFLARE_ACCOUNT_ID = String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
const CLOUDFLARE_API_TOKEN = String(process.env.CLOUDFLARE_API_TOKEN || '').trim();
const CLOUDFLARE_IMAGE_MODEL = /^@cf\/[A-Za-z0-9._/-]+$/.test(process.env.CLOUDFLARE_IMAGE_MODEL || '')
  ? process.env.CLOUDFLARE_IMAGE_MODEL : '@cf/black-forest-labs/flux-1-schnell';
const CLOUDFLARE_BASE = (/^https?:\/\/[^\s]+$/.test(process.env.CLOUDFLARE_API_BASE_URL || '')
  ? process.env.CLOUDFLARE_API_BASE_URL : 'https://api.cloudflare.com/client/v4').replace(/\/$/, '');
const CLOUDFLARE_IMAGE_DAILY_LIMIT = Math.max(1, Math.min(1000,
  Number(process.env.CLOUDFLARE_IMAGE_DAILY_LIMIT || 120) || 120));
const CLOUDFLARE_TIMEOUT_MS = Math.max(1000, Number(process.env.CLOUDFLARE_TIMEOUT_MS || 30000));
const POLLINATIONS_BASE = (/^https?:\/\/[^\s]+$/.test(process.env.POLLINATIONS_BASE_URL || '')
  ? process.env.POLLINATIONS_BASE_URL : 'https://image.pollinations.ai').replace(/\/$/, '');
const POLLINATIONS_TIMEOUT_MS = Math.max(1000, Number(process.env.POLLINATIONS_TIMEOUT_MS || 25000));
// Timeout curto: recusa/erro/demora da IA nunca trava a mesa — o próximo
// provedor (ou o roteirizado) assume na hora. (Testes encurtam via ambiente.)
const GROQ_TIMEOUT_MS = Math.max(200, Number(process.env.GROQ_TIMEOUT_MS || 6000));
const GEMINI_TIMEOUT_MS = Math.max(200, Number(process.env.GEMINI_TIMEOUT_MS || 10000));
// Teto TOTAL da cadeia Gemini->Groq numa resposta: passou disso, o
// roteirizado assume na hora. O jogador nunca fica esperando a IA.
const AI_TOTAL_TIMEOUT_MS = Math.max(500, Number(process.env.AI_TOTAL_TIMEOUT_MS || 15000));
const AI_PROVIDERS = [
  { id: 'gemini', label: 'Gemini', key: GEMINI_KEY, model: GEMINI_MODEL, base: GEMINI_BASE,
    timeoutMs: GEMINI_TIMEOUT_MS, reasoning: false, cooldownUntil: 0, lastError: null },
  { id: 'groq', label: 'Groq', key: GROQ_KEY, model: GROQ_MODEL, base: GROQ_BASE,
    timeoutMs: GROQ_TIMEOUT_MS, reasoning: true, cooldownUntil: 0, lastError: null },
];
const aiProviders = () => AI_PROVIDERS.filter((p) => p.key);
const aiProviderById = (id) => AI_PROVIDERS.find((p) => p.id === id);
// Status discreto da autonomia: só o anfitrião vê em Configurações QUAL IA
// está ativa e por quê. Para o jogador, fallback é silencioso: a narração
// continua sem aviso de erro no registro.
const aiStatus = (() => {
  const first = aiProviders()[0];
  return { source: first ? first.id : 'scripted',
    reason: first
      ? (GEMINI_KEY && GROQ_KEY ? 'Gemini principal ligado, Groq de reserva — aguardando a primeira decisão'
        : `${first.label} ligado, aguardando a primeira decisão`)
      : 'GEMINI_API_KEY/GROQ_API_KEY não configuradas',
    at: Date.now() };
})();
function setAiStatus(source, reason) {
  aiStatus.source = source; aiStatus.reason = reason; aiStatus.at = Date.now();
  console.log(`[Mestre IA] fonte=${source} motivo=${reason}`);
}
function aiPublicStatus() {
  const configured = aiProviders();
  const available = configured.filter((p) => Date.now() >= p.cooldownUntil);
  const activeProvider = ['gemini', 'groq'].includes(aiStatus.source)
    && available.some((p) => p.id === aiStatus.source) ? aiProviderById(aiStatus.source) : null;
  const cooling = configured.length > 0 && available.length === 0;
  return { gemini: !!GEMINI_KEY, geminiModel: GEMINI_MODEL,
    groq: !!GROQ_KEY, groqModel: GROQ_MODEL,
    model: (activeProvider || available[0] || configured[0])?.model || GROQ_MODEL,
    provider: activeProvider ? activeProvider.id : (available[0]?.id || 'scripted'),
    active: !!activeProvider,
    source: aiStatus.source, reason: aiStatus.reason,
    lastError: configured.map((p) => p.lastError).filter(Boolean).join('; ') || null,
    coolingDown: cooling,
    cooldownSeconds: cooling ? Math.ceil(Math.min(...configured.map((p) => p.cooldownUntil - Date.now())) / 1000) : 0 };
}
function aiUnavailableReason() {
  const configured = aiProviders();
  if (!configured.length) return 'GEMINI_API_KEY/GROQ_API_KEY não configuradas no servidor';
  if (configured.every((p) => Date.now() < p.cooldownUntil))
    return configured.map((p) => `${p.lastError || `limite do ${p.label} (429)`} (volta em ${Math.ceil((p.cooldownUntil - Date.now()) / 1000)}s)`).join('; ');
  return null;
}
function groqUnavailableReason() { return aiUnavailableReason(); }
const uid = (n = 8) => crypto.randomBytes(n).toString('hex');
const roomCode = () => Array.from({ length: 6 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[crypto.randomInt(31)]).join('');
const d = (sides) => (sides === 20 && process.env.FORCE_D20) ? clamp(Number(process.env.FORCE_D20)||10,1,20) : 1 + crypto.randomInt(sides);
// Rolagem de ordem de turno: d20 puro (sem bônus). FORCE_ORDER_ROLLS é só
// para testes automatizados determinísticos (fila "18,10,5"); em produção
// é aleatório de verdade e ignora FORCE_D20 para não empatar todo mundo.
const forcedOrderRolls = String(process.env.FORCE_ORDER_ROLLS || '').split(',').map((x) => Number(x)).filter((x) => x >= 1 && x <= 20);
const orderD20 = () => forcedOrderRolls.length ? forcedOrderRolls.shift() : 1 + crypto.randomInt(20);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------- Características físicas da ficha ----------
// Idade, altura, peso, olhos, cabelo, pele, porte e marcas/cicatrizes:
// texto livre curto (com opções sugeridas na tela), salvo na ficha, visível
// para a mesa e conhecido pelo Mestre IA para narrar a aparência.
const APPEARANCE_FIELDS = ['age', 'height', 'weight', 'eyes', 'hair', 'skin', 'build', 'marks'];
const SEED_APPEARANCE = {
  daichi: { age: '25 anos', height: '1,85 m', weight: '', eyes: '', hair: '', skin: '', build: 'atlético', marks: '' },
  destruidor: { age: '237 anos', height: '', weight: '', eyes: '', hair: '', skin: 'escamas verdes', build: 'robusto', marks: '' },
  vayl: { age: '85 anos', height: '', weight: '', eyes: 'pretos', hair: 'preto', skin: 'acinzentada', build: 'esguio', marks: '' },
};
function sanitizeAppearance(raw, seedId) {
  const seed = SEED_APPEARANCE[seedId] || {};
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const k of APPEARANCE_FIELDS) {
    const v = src[k];
    out[k] = typeof v === 'string' ? v.trim().slice(0, k === 'marks' ? 200 : 60)
      : (typeof v === 'number' && Number.isFinite(v) ? String(v).slice(0, 60) : (seed[k] || ''));
  }
  return out;
}
// Resumo legível para ficha, abertura e contexto do Mestre IA.
function appearanceText(c) {
  const a = sanitizeAppearance(c?.appearance, c?.id);
  const parts = [
    a.age && `idade ${a.age}`, a.height && `altura ${a.height}`, a.weight && `peso ${a.weight}`,
    a.build && `porte ${a.build}`, a.eyes && `olhos ${a.eyes}`, a.hair && `cabelo ${a.hair}`,
    a.skin && `pele ${a.skin}`, a.marks && `marcas: ${a.marks}`,
  ].filter(Boolean);
  return parts.join(', ');
}


// ---------- Detalhes completos da ficha (estrutura tipo D&D Beyond) ----------
// Além do núcleo jogável, a ficha guarda: antecedente/alinhamento/fé/gênero/
// tamanho, PV temporários, Inspiração Heroica, resistências proficientes,
// defesas, sentidos, proficiências (armaduras/armas/ferramentas/idiomas),
// ataques, inventário com quantidade/peso/notas/itens mágicos sintonizados,
// moedas CP/SP/EP/GP/PP, personalidade/ideais/vínculos/fraquezas, aliados,
// notas e conjuração detalhada. Campos antigos (equipment/spells/gold)
// continuam sincronizados para o motor e fichas salvas não quebram.
const ATTR_KEYS = ['FOR', 'DES', 'CON', 'INT', 'SAB', 'CAR'];
const sheetText = (v, n = 200) => typeof v === 'string' ? v.trim().slice(0, n) : '';
const sheetList = (v, n = 40, len = 160) => {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\n;]+/) : [];
  return [...new Set(arr.map((x) => String(x).trim().slice(0, len)).filter(Boolean))].slice(0, n);
};
function parseInventoryItem(raw) {
  if (raw && typeof raw === 'object') {
    const name = sheetText(raw.name, 120);
    if (!name) return null;
    const weight = Number(String(raw.weight ?? '').replace(',', '.').replace(/[^0-9.]/g, ''));
    return { name, qty: clamp(Math.round(Number(raw.qty) || 1), 1, 9999),
      weight: Number.isFinite(weight) ? Math.round(weight * 100) / 100 : 0,
      notes: sheetText(raw.notes, 200), attuned: !!raw.attuned, magic: !!raw.magic || !!raw.attuned };
  }
  let text = String(raw || '').trim();
  if (!text) return null;
  let qty = 1, weight = 0, notes = '', attuned = false, magic = false;
  const parts = text.split(/\s*[|—–]\s*/).map((x) => x.trim()).filter(Boolean);
  if (parts.length > 1) {
    text = parts[0];
    for (const part of parts.slice(1)) {
      const q = part.match(/^(?:qtd\.?|qty|quantidade)?\s*(\d+)$/i);
      const w = part.match(/^(\d+(?:[.,]\d+)?)\s*(lb|lbs|kg)?$/i);
      if (/sintoniz|attuned/i.test(part)) { attuned = true; magic = true; }
      else if (/mágic|magic/i.test(part)) magic = true;
      else if (q && /qtd|qty|quantidade/i.test(part)) qty = +q[1];
      else if (w && /lb|kg/i.test(part)) weight = Number(w[1].replace(',', '.')) * (/kg/i.test(part) ? 2.20462 : 1);
      else notes = notes ? `${notes}; ${part}` : part;
    }
  }
  let m = text.match(/^(\d+)\s*x\s+(.+)$/i) || text.match(/^(.+?)\s*\((\d+)\)$/);
  if (m) { qty = clamp(+(m[1].match(/^\d+$/) ? m[1] : m[2]), 1, 9999); text = (m[1].match(/^\d+$/) ? m[2] : m[1]).trim(); }
  m = text.match(/^(.+?)\s*[-–]\s*(\d+(?:[.,]\d+)?)\s*(lb|lbs|kg)$/i);
  if (m) { text = m[1].trim(); weight = Number(m[2].replace(',', '.')) * (/kg/i.test(m[3]) ? 2.20462 : 1); }
  if (/\(sintonizado\)|\(attuned\)/i.test(text)) { attuned = true; magic = true; text = text.replace(/\s*\((sintonizado|attuned)\)/i, '').trim(); }
  return text ? { name: text.slice(0, 120), qty, weight: Math.round(weight * 100) / 100,
    notes: notes.slice(0, 200), attuned, magic } : null;
}
const sanitizeInventory = (raw, equipmentFallback = []) => {
  const src = Array.isArray(raw) && raw.length ? raw : equipmentFallback;
  const out = [];
  for (const item of Array.isArray(src) ? src : []) {
    const parsed = parseInventoryItem(item);
    if (!parsed) continue;
    const found = out.find((x) => x.name.toLowerCase() === parsed.name.toLowerCase()
      && x.attuned === parsed.attuned && x.magic === parsed.magic);
    if (found) { found.qty = clamp(found.qty + parsed.qty, 1, 9999);
      if (!found.weight) found.weight = parsed.weight;
      if (!found.notes) found.notes = parsed.notes; }
    else out.push(parsed);
    if (out.length >= 80) break;
  }
  return out;
};
const inventoryDisplay = (inventory) => (inventory || []).map((x) =>
  x.qty > 1 ? `${x.name} (${x.qty})` : x.name);
const sanitizeCoins = (raw, gold = 15) => {
  const src = raw && typeof raw === 'object' ? raw : {};
  const n = (v, def = 0) => clamp(Math.round(Number(v) || def), 0, 1000000);
  return { cp: n(src.cp), sp: n(src.sp), ep: n(src.ep),
    gp: src.gp === undefined ? n(gold, 15) : n(src.gp), pp: n(src.pp) };
};
const sanitizeProficiencies = (raw) => {
  const src = raw && typeof raw === 'object' ? raw : {};
  return { armor: sheetList(src.armor, 20), weapons: sheetList(src.weapons, 30),
    tools: sheetList(src.tools, 30), languages: sheetList(src.languages, 30) };
};
const sanitizeAttacks = (raw, mainAttack) => {
  const out = [];
  for (const rawAttack of Array.isArray(raw) ? raw : []) {
    let a = rawAttack;
    if (typeof a === 'string') {
      const parts = a.split(/\s*[|—–]\s*/).map((x) => x.trim());
      a = { name: parts[0], hit: parts[1] || '', damage: parts[2] || '', notes: parts.slice(3).join(' — ') };
    }
    if (!a || typeof a !== 'object' || !sheetText(a.name, 80)) continue;
    out.push({ name: sheetText(a.name, 80),
      hit: sheetText(a.hit ?? (a.bonus !== undefined ? `${Number(a.bonus) >= 0 ? '+' : ''}${Number(a.bonus) || 0}` : ''), 30),
      damage: sheetText(a.damage ?? (a.dice ? `1d${a.dice}${a.dmgBonus ? (Number(a.dmgBonus) > 0 ? '+' : '') + a.dmgBonus : ''}` : ''), 60),
      notes: sheetText(a.notes, 200) });
    if (out.length >= 30) break;
  }
  if (mainAttack?.name && !out.some((a) => a.name.toLowerCase() === mainAttack.name.toLowerCase()))
    out.unshift({ name: mainAttack.name,
      hit: `${Number(mainAttack.bonus) >= 0 ? '+' : ''}${Number(mainAttack.bonus) || 0}`,
      damage: `1d${mainAttack.dice || 8}${mainAttack.dmgBonus ? (mainAttack.dmgBonus > 0 ? '+' : '') + mainAttack.dmgBonus : ''}`,
      notes: 'Ataque principal' });
  return out;
};
const sanitizeSpellDetails = (raw, spellsFallback = []) => {
  const src = Array.isArray(raw) && raw.length ? raw : spellsFallback;
  const out = [];
  for (const sp of Array.isArray(src) ? src : []) {
    let item = sp;
    if (typeof sp === 'string' && sp.includes('|')) {
      const parts = sp.split(/\s*\|\s*/).map((x) => x.trim());
      item = { name: parts[0], source: parts[1] || '', saveAtk: parts[2] || '',
        time: parts[3] || '', range: parts[4] || '', components: parts[5] || '',
        duration: parts[6] || '', page: parts[7] || '', notes: parts.slice(8).join(' | ') };
    } else if (typeof sp === 'string') item = { name: sp };
    if (!item || typeof item !== 'object' || !sheetText(item.name, 100)) continue;
    const clean = { name: sheetText(item.name, 100), source: sheetText(item.source, 80),
      prepared: item.prepared !== false, saveAtk: sheetText(item.saveAtk, 40),
      time: sheetText(item.time, 40), range: sheetText(item.range, 60),
      components: sheetText(item.components, 40), duration: sheetText(item.duration, 80),
      page: sheetText(item.page, 40), notes: sheetText(item.notes, 200) };
    if (!out.some((x) => x.name.toLowerCase() === clean.name.toLowerCase())) out.push(clean);
    if (out.length >= 60) break;
  }
  return out;
};
const sanitizePersonality = (raw) => {
  const src = raw && typeof raw === 'object' ? raw : {};
  return { traits: sheetText(src.traits, 1200), ideals: sheetText(src.ideals, 1200),
    bonds: sheetText(src.bonds, 1600), flaws: sheetText(src.flaws, 1200) };
};
const sanitizeSpellcasting = (raw) => {
  const src = raw && typeof raw === 'object' ? raw : {};
  const numOrNull = (v) => Number.isFinite(Number(v)) && v !== '' && v != null
    ? clamp(Math.round(Number(v)), -5, 40) : null;
  return { class: sheetText(src.class, 60), ability: sheetText(src.ability, 30),
    saveDc: numOrNull(src.saveDc), attackBonus: numOrNull(src.attackBonus) };
};
function normalizeSheetDetails(c) {
  c.backgroundName = sheetText(c.backgroundName, 80);
  c.alignment = sheetText(c.alignment, 60);
  c.faith = sheetText(c.faith, 80);
  c.gender = sheetText(c.gender, 60);
  c.size = sheetText(c.size, 40);
  c.tempHp = clamp(Math.round(Number(c.tempHp) || 0), 0, 300);
  c.heroicInspiration = !!c.heroicInspiration;
  c.savingThrowsProficient = sheetList(c.savingThrowsProficient, 6)
    .map((x) => x.toUpperCase()).filter((x) => ATTR_KEYS.includes(x));
  c.defenses = sheetList(c.defenses, 30);
  c.senses = sheetList(c.senses, 30);
  c.proficiencies = sanitizeProficiencies(c.proficiencies);
  c.inventory = sanitizeInventory(c.inventory, c.equipment || []);
  c.equipment = inventoryDisplay(c.inventory);
  c.coins = sanitizeCoins(c.coins, c.gold);
  c.coins.gp = clamp(Math.round(Number(c.gold) || 0), 0, 1000000); // gold do motor manda
  c.attacks = sanitizeAttacks(c.attacks, c.attack);
  c.spellDetails = sanitizeSpellDetails(c.spellDetails, c.spells || []);
  if (c.spellDetails.length) c.spells = [...new Set([...(c.spells || []), ...c.spellDetails.map((x) => x.name)])];
  c.personality = sanitizePersonality(c.personality);
  c.allies = sheetText(c.allies, 1600);
  c.notes = sheetText(c.notes, 2400);
  c.spellcasting = sanitizeSpellcasting(c.spellcasting);
  return c;
}
function addInventoryItem(c, rawItem, qty = 1) {
  ensureCharacter(c);
  const parsed = parseInventoryItem(rawItem);
  if (!parsed) return null;
  parsed.qty = clamp((parsed.qty || 1) * (Math.round(qty) || 1), 1, 9999); // Tochas (5) x1 = 5
  const found = c.inventory.find((x) => x.name.toLowerCase() === parsed.name.toLowerCase()
    && x.attuned === parsed.attuned && x.magic === parsed.magic);
  if (found) found.qty = clamp(found.qty + parsed.qty, 1, 9999);
  else c.inventory.push(parsed);
  c.equipment = inventoryDisplay(c.inventory);
  return found || parsed;
}
function removeInventoryItem(c, match) {
  ensureCharacter(c);
  const idx = typeof match === 'function'
    ? c.inventory.findIndex((x) => match(x.name, x))
    : c.inventory.findIndex((x) => x.name === match);
  if (idx < 0) return null;
  const item = c.inventory[idx];
  const removed = { ...item, qty: 1 };
  if (item.qty > 1) item.qty -= 1; else c.inventory.splice(idx, 1);
  c.equipment = inventoryDisplay(c.inventory);
  return removed;
}

// ---------- Personagens iniciais (fichas reais do grupo) ----------
function seedCharacters() {
  return {
    daichi: { id: 'daichi', name: 'Daichi no Ikari', species: 'Humano', cls: 'Monge', level: 1, hp: 9, maxHp: 9, ac: 14, init: 2,
      attrs: { FOR: 13, DES: 15, CON: 12, INT: 10, SAB: 15, CAR: 10 },
      attack: { name: 'Golpe desarmado', bonus: 4, dice: 6, dmgBonus: 2 }, photo: '/daichi.jpg', ownerId: null,
      objective: 'Poder elemental da terra (Guerreiro dos Elementos)', appearance: { ...SEED_APPEARANCE.daichi } },
    destruidor: { id: 'destruidor', name: 'O Destruidor de Éons', species: 'Dragonborn verde', cls: 'Druida', level: 1, hp: 10, maxHp: 10, ac: 10, init: 0,
      attrs: { FOR: 15, DES: 11, CON: 14, INT: 15, SAB: 11, CAR: 9 },
      attack: { name: 'Raio de fogo', bonus: 2, dice: 10, dmgBonus: 0 }, photo: '/destruidor.jpg', ownerId: null,
      objective: 'Equilíbrio entre caos e ordem', appearance: { ...SEED_APPEARANCE.destruidor } },
    vayl: { id: 'vayl', name: 'Vayl, o levantador de mortos', species: 'Elfo drow', cls: 'Bruxo', level: 1, hp: 10, maxHp: 10, ac: 12, init: 2,
      attrs: { FOR: 8, DES: 14, CON: 14, INT: 10, SAB: 12, CAR: 16 },
      attack: { name: 'Foice', bonus: 1, dice: 4, dmgBonus: 0 }, photo: '/vayl.jpg', ownerId: null,
      objective: 'Servir a Myrkul', appearance: { ...SEED_APPEARANCE.vayl } },
  };
}

// Foto própria: data URL de imagem já reduzida pelo cliente; teto protege sala/JSON.
const DEFAULT_PHOTOS = { daichi: '/daichi.jpg', destruidor: '/destruidor.jpg', vayl: '/vayl.jpg' };
function validPhoto(value) {
  return typeof value === 'string' && value.length <= 450000
    && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value) ? value : '';
}
// Ponto focal do rosto (detectado no navegador do jogador): centra as
// miniaturas circulares no rosto. Sem detecção, topo/centro seguro.
function sanitizePhotoFocus(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x), y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: clamp(Math.round(x), 0, 100), y: clamp(Math.round(y), 0, 100) };
}
function normalizePhotos(room) {
  for (const c of Object.values(room.characters || {})) {
    if (DEFAULT_PHOTOS[c.id] && (!c.photo || /^\/(img\/)?(daichi|destruidor|vayl)\.svg$/.test(c.photo))) c.photo = DEFAULT_PHOTOS[c.id];
  }
}

// ---------- Progressão D&D 2024: XP, habilidades, recursos e escolhas ----------
// Tabela de XP acumulado por nível (1 a 10). Marco da campanha continua como
// opção do anfitrião, mas o XP é visível e o Mestre anuncia quem pode subir.
const XP_THRESHOLDS = [0, 300, 900, 2700, 6500, 14000, 23000, 34000, 48000, 64000];
const profBonusFor = (level) => 2 + Math.floor((clamp(level, 1, 10) - 1) / 4);
const attrMod = (v) => Math.floor(((v ?? 10) - 10) / 2);
const ALL_SKILLS = {
  'Acrobacia': 'DES', 'Arcanismo': 'INT', 'Atletismo': 'FOR', 'Atuação': 'CAR',
  'Enganação': 'CAR', 'Furtividade': 'DES', 'História': 'INT', 'Intimidação': 'CAR',
  'Intuição': 'SAB', 'Investigação': 'INT', 'Lidar com Animais': 'SAB', 'Medicina': 'SAB',
  'Natureza': 'INT', 'Percepção': 'SAB', 'Persuasão': 'CAR', 'Prestidigitação': 'DES',
  'Religião': 'INT', 'Sobrevivência': 'SAB',
};

// ---------- Pets companheiros (regra original da mesa) ----------
// O pet é opcional, tem nome/foto/PV próprios, age no turno do dono e sobe
// junto com ele do nível 1 ao 10. A ficha guarda só espécie, nome, foto, PV
// atual e se a habilidade especial já foi usada; CA, ataque, dano e poderes
// são derivados do nível do dono, então level up/export/import nunca dessincronizam.
const PET = (id, icon, name, role, benefit, pros, cons, classes, stats, special, help, social, abilities, reaction, appearance) =>
  ({ id, icon, name, role, benefit, pros, cons, classes, stats, special, help, social, abilities, reaction, appearance });
const PET_CATALOG = [
  PET('urso', '🐻', 'Urso filhote', 'Combate, empurrão e proteção',
    'Luta do seu lado com patada e mordida, empurra/derruba inimigo, assusta gente na conversa e protege você.',
    ['Muito PV e dano bom', 'Empurra e derruba alvo', 'Bônus de Intimidação e de defesa do dono'],
    ['Chama atenção e assusta moradores', 'Em taverna/templo pode gerar cobrança e confusão', 'Não é discreto nem rápido'],
    ['Bárbaro', 'Guerreiro', 'Paladino', 'Druida', 'Patrulheiro'],
    { hpBase: 15, hpPer: 4, ac: 12, dice: 6, ability: 3, dmgBase: 2, ownerAcAt: 4, interceptAt: 7, doubleAt: 10, damageReductionAt: 8, bonusVsProneAt: 5 },
    { unlock: 3, name: 'Empurrão de urso', kind: 'push', desc: 'Patada pesada: dano e o alvo testa Força ou cai Caído e é empurrado para longe de você.' },
    { 'Percepção': 2, 'Intimidação': 2, 'Atletismo': 2 },
    { 'Intimidação': 2, 'Persuasão': -1 },
    ['Patada e mordida|Ataca no seu turno com patada ou mordida e fica colado em você.',
     'Presença de urso|Você ganha +2 em Intimidação quando ele está ao seu lado rosnando baixo.',
     'Empurrão de urso|Habilidade especial: patada que causa dano e pode derrubar/empurrar o inimigo.',
     'Guarda do dono|Você ganha +1 de CA enquanto o urso estiver de pé perto de você.',
     'Mordida voraz|Contra inimigo Caído, a mordida causa +1d6 de dano.',
     'Faro de perigo|Ajuda em Percepção por cheiro e percebe emboscada pelo vento.',
     'Interceptar golpe|Uma vez por combate, entra na frente de um golpe que acertaria você e recebe o dano no lugar.',
     'Pele grossa|Reduz em 2 o dano de cada golpe que recebe.',
     'Rugido que abala|O empurrão também pode deixar o alvo Amedrontado por 1 rodada.',
     'Urso lendário|Ataca duas vezes no seu turno e todo mundo na sala percebe quem manda.'],
    'o salão inteiro prende a respiração: canecas param no ar, um cliente sobe na cadeira, uma criança quer passar a mão e Marta aponta a colher de pau exigindo que ele fique longe das mesas — se quebrar algo, o dono paga a bagunça',
    'a young brown bear companion with thick fur, round ears, powerful paws and a loyal protective expression'),
  PET('lobo', '🐺', 'Lobo', 'Combate em conjunto e rastreio',
    'Caça junto com você: quando os dois atacam o mesmo alvo, ele ganha vantagem; depois morde duas vezes.',
    ['Ótimo dano em dupla', 'Faro e rastreio excelentes', 'Imponente sem ser gigante'],
    ['Assusta moradores e animais de fazenda', 'Precisa de espaço para caçar', 'Uivo entrega a posição do grupo'],
    ['Patrulheiro', 'Bárbaro', 'Druida', 'Ladino', 'Guerreiro'],
    { hpBase: 11, hpPer: 3, ac: 13, dice: 6, ability: 3, dmgBase: 1, doubleAt: 7, bonusVsProneAt: 5 },
    { unlock: 5, name: 'Mordida voraz', kind: 'damage', desc: 'Mordida feroz com dano extra; se o alvo estiver Caído ou ferido, o estrago é maior.' },
    { 'Sobrevivência': 2, 'Percepção': 2, 'Intimidação': 1 },
    { 'Intimidação': 1, 'Persuasão': -1 },
    ['Mordida de caça|Ataca no seu turno e acompanha seu ritmo.',
     'Faro de trilha|Ajuda a seguir rastros e perceber cheiro estranho.',
     'Luta em conjunto|Se você e ele atacarem o mesmo alvo no seu turno, ele rola com vantagem.',
     'Derrubar a presa|Ao acertar, pode tentar deixar o alvo Caído uma vez por combate.',
     'Mordida voraz|Habilidade especial de dano alto, melhor contra alvo Caído ou ferido.',
     'Uivo de alerta|Acorda o grupo e ajuda a perceber perigo chegando.',
     'Ataque duplo|Morde duas vezes no seu turno.',
     'Olhar de alfa|Você ganha +1 em Intimidação com ele encarando ao seu lado.',
     'Uivo aterrorizante|Inimigos próximos podem ficar Amedrontados por 1 rodada.',
     'Alfa da matilha|Você e ele lutam como um só: vantagem em conjunto fica ainda mais confiável.'],
    'as conversas baixam, mãos vão para cabos de faca e um caçador reconhece o respeito entre dono e lobo; crianças são puxadas para trás e alguém sussurra que aquilo não é cachorro de estimação',
    'a loyal grey wolf companion with amber eyes, thick fur and an alert hunting posture'),
  PET('aguia', '🦅', 'Águia', 'Voo, visão e cegar inimigo',
    'Voa alto, enxerga longe e mergulha nas garras para deixar o inimigo Cego por 1 rodada.',
    ['Vê perigo de longe', 'Cega alvo importante', 'Leva recado curto voando'],
    ['Pouco PV se for acertada', 'Não gosta de lugar fechado', 'Chama atenção no céu'],
    ['Patrulheiro', 'Druida', 'Mago', 'Ladino', 'Clérigo'],
    { hpBase: 8, hpPer: 2, ac: 14, dice: 4, ability: 3, dmgBase: 2, doubleAt: 9 },
    { unlock: 3, name: 'Mergulho cegante', kind: 'blind', desc: 'Mergulha nas garras: dano e o alvo testa Destreza ou fica Cego por 1 rodada.' },
    { 'Percepção': 2, 'Sobrevivência': 1 },
    { 'Intimidação': 1 },
    ['Garras rápidas|Ataca voando no seu turno.',
     'Olhos do céu|Ajuda em Percepção para ver longe e notar movimento.',
     'Mergulho cegante|Habilidade especial que pode deixar o alvo Cego por 1 rodada.',
     'Mensageira|Leva recado curto a alguém conhecido nas redondezas.',
     'Voo silencioso|Ajuda a observar sem ser notada.',
     'Garras afiadas|O dano das garras cresce e ela desvia melhor.',
     'Mergulho duplo|Pode mergulhar, bater e subir sem ficar ao alcance fácil.',
     'Visão de caçadora|Percebe emboscada e alvo escondido com mais facilidade.',
     'Dois mergulhos|Ataca duas vezes no seu turno.',
     'Rainha do céu|O mergulho cegante fica mais difícil de evitar.'],
    'cabeças viram para cima, um cliente protege a caneca com a mão e Marta avisa que, se ela pousar no balcão, paga o estrago; um caçador assobia admirado',
    'a majestic golden eagle companion with huge wings, sharp talons and fierce intelligent eyes'),
  PET('gaviao', '🦅', 'Gavião', 'Voo rápido e distração',
    'Rápido e preciso: distrai o inimigo, marca alvo e ajuda você a acertar.',
    ['Muito rápido', 'Distrai e cega por um instante', 'Ótimo vigia'],
    ['Frágil no corpo a corpo', 'Impaciente em lugar fechado', 'Pode assustar galinhas e pombos'],
    ['Ladino', 'Patrulheiro', 'Mago', 'Bardo'],
    { hpBase: 7, hpPer: 2, ac: 15, dice: 4, ability: 3, dmgBase: 1, doubleAt: 8 },
    { unlock: 3, name: 'Rasante nos olhos', kind: 'blind', desc: 'Passa raspando nos olhos do alvo: dano leve e teste de Destreza ou fica Cego por 1 rodada.' },
    { 'Percepção': 2, 'Furtividade': 1 },
    { 'Atuação': 1 },
    ['Bicada veloz|Ataca no seu turno e sai do alcance.',
     'Vigia do telhado|Ajuda a notar movimento e gente escondida.',
     'Rasante nos olhos|Habilidade especial que pode cegar por 1 rodada.',
     'Marcar a presa|O próximo ataque do grupo contra o alvo dela fica mais fácil.',
     'Voo entre flechas|Desvia melhor de ataques à distância.',
     'Recado rápido|Leva bilhete curto voando.',
     'Garras precisas|Critica com mais facilidade narrativa e dano maior.',
     'Dois rasantes|Ataca duas vezes no seu turno.',
     'Olho que não pisca|Percebe detalhe escondido em cena aberta.',
     'Flecha viva|O rasante cegante fica mais difícil de evitar.'],
    'o gavião cruza a sala num rasante, derruba um chapéu, arranca risadas nervosas e Marta manda o dono controlar a “flecha com penas”',
    'a swift hawk companion with barred feathers, hooked beak and piercing yellow eyes'),
  PET('cachorro', '🐶', 'Cachorro', 'Faro, guarda e companhia',
    'Fareja perigo e pistas: ajuda em Percepção por cheiro, guarda o acampamento, busca itens e anima todo mundo.',
    ['Faro excelente', 'Guarda e alerta o grupo', 'Social: crianças e moradores gostam'],
    ['Late e pode entregar furtividade', 'Dano menor que feras grandes', 'Precisa de comida e carinho'],
    ['Patrulheiro', 'Guerreiro', 'Clérigo', 'Bardo', 'Paladino'],
    { hpBase: 10, hpPer: 3, ac: 13, dice: 4, ability: 2, dmgBase: 1, doubleAt: 9 },
    { unlock: 3, name: 'Latido de guarda', kind: 'distract', desc: 'Late e avança: o alvo fica Desequilibrado e o próximo ataque contra ele ganha +2.' },
    { 'Percepção': 2, 'Sobrevivência': 2, 'Persuasão': 1 },
    { 'Persuasão': 1 },
    ['Mordida leal|Ataca no seu turno para proteger você.',
     'Faro apurado|Vantagem quando você pedir ajuda em Percepção por cheiro.',
     'Latido de guarda|Habilidade especial que desequilibra um inimigo.',
     'Buscar e trazer|Busca item pequeno conhecido nas redondezas.',
     'Guarda do acampamento|Percebe aproximação durante descanso.',
     'Rastro certo|Ajuda forte em Sobrevivência para seguir cheiro.',
     'Coragem de amigo|Não foge de criatura maior e protege aliado caído.',
     'Mordida firme|Pode segurar roupa/arma e atrapalhar o alvo.',
     'Dois avanços|Ataca duas vezes no seu turno.',
     'Melhor amigo lendário|O latido de guarda também pode amedrontar inimigo fraco.'],
    'o rabo abana, crianças pedem para passar a mão, um cliente oferece um pedaço de pão e Marta finge brabeza enquanto esconde um osso atrás do balcão',
    'a loyal medieval hunting dog companion with expressive eyes, sturdy body and wagging tail'),
  PET('gato', '🐱', 'Gato', 'Furtividade e charme',
    'Entra onde ninguém entra, ouve conversa, distrai com charme e some nas sombras.',
    ['Furtividade e audição ótimas', 'Charme social', 'Cabe em lugares apertados'],
    ['Teimoso e independente', 'Dano baixo', 'Pode derrubar objeto por curiosidade'],
    ['Ladino', 'Mago', 'Bruxo', 'Bardo', 'Feiticeiro'],
    { hpBase: 6, hpPer: 2, ac: 14, dice: 4, ability: 3, dmgBase: 0, doubleAt: 8 },
    { unlock: 3, name: 'Distração felina', kind: 'distract', desc: 'Passa entre as pernas do alvo: ele fica Desequilibrado e exposto ao próximo ataque.' },
    { 'Furtividade': 2, 'Percepção': 1, 'Persuasão': 1 },
    { 'Persuasão': 1, 'Atuação': 1 },
    ['Garras rápidas|Ataca no seu turno e sai pulando.',
     'Passos de veludo|Ajuda em Furtividade e a ouvir atrás da porta.',
     'Distração felina|Habilidade especial que desequilibra um inimigo.',
     'Olhos da noite|Enxerga bem no escuro comum.',
     'Charme de colo|Ajuda em Persuasão com gente que gosta de gato.',
     'Escapista|Passa por grade, janela e buraco pequeno.',
     'Arranhão certeiro|Dano cresce contra alvo distraído.',
     'Dois botes|Ataca duas vezes no seu turno.',
     'Nove vidas|Uma vez por descanso, evita cair a 0 PV e fica com 1 PV.',
     'Sombra com bigodes|Quase impossível de notar quando quer sumir.'],
    'o gato escolhe a cadeira mais quente, encara um cliente até ele ceder o lugar e arranca risadas; Marta diz que ele já virou sócio da taverna',
    'an elegant medieval cat companion with bright eyes, soft fur and a mischievous expression'),
  PET('coruja', '🦉', 'Coruja', 'Noite, silêncio e sabedoria',
    'Voa sem fazer barulho, enxerga no escuro e ajuda a perceber o que ninguém viu.',
    ['Voo silencioso', 'Visão noturna', 'Ótima vigia'],
    ['Dano baixo', 'Dorme de dia se puder', 'Olhar fixo assusta alguns moradores'],
    ['Mago', 'Druida', 'Clérigo', 'Ladino', 'Bruxo'],
    { hpBase: 7, hpPer: 2, ac: 13, dice: 4, ability: 2, dmgBase: 1, doubleAt: 9 },
    { unlock: 3, name: 'Voo nos olhos', kind: 'blind', desc: 'Voa direto no rosto do alvo: dano leve e teste ou fica Cego por 1 rodada.' },
    { 'Percepção': 2, 'Furtividade': 2, 'Arcanismo': 1 },
    { 'Intimidação': 1 },
    ['Garras silenciosas|Ataca no seu turno sem anunciar chegada.',
     'Olhos da noite|Ajuda em Percepção no escuro e em silêncio.',
     'Voo nos olhos|Habilidade especial que pode cegar por 1 rodada.',
     'Cabeça que gira|Nota movimento atrás de você.',
     'Mensageira noturna|Leva recado curto durante a noite.',
     'Presságio|Às vezes pia antes de perigo ou mentira.',
     'Voo fantasma|Quase não faz som ao atravessar o lugar.',
     'Garras de caçadora|Dano e precisão crescem.',
     'Dois voos|Ataca duas vezes no seu turno.',
     'Oráculo de penas|O voo nos olhos fica mais difícil de evitar.'],
    'a coruja pousa numa viga e gira a cabeça para cada conversa; um cliente supersticioso faz sinal de proteção e Marta manda ela não piar agouro na casa dela',
    'a wise barn owl companion with heart-shaped face, silent wings and huge dark eyes'),
  PET('corvo', '🐦‍⬛', 'Corvo', 'Mensageiro, truque e presságio',
    'Imita sons, leva recado, rouba objeto pequeno e distrai inimigo com grasnado.',
    ['Mensageiro esperto', 'Imita voz e som', 'Ajuda em truque e investigação'],
    ['Adora objeto brilhante', 'Grasnado chama atenção', 'Frágil em luta direta'],
    ['Bruxo', 'Mago', 'Ladino', 'Bardo'],
    { hpBase: 7, hpPer: 2, ac: 13, dice: 4, ability: 2, dmgBase: 1, doubleAt: 9 },
    { unlock: 3, name: 'Grasnado no ouvido', kind: 'distract', desc: 'Grasna no ouvido do alvo: ele fica Desequilibrado e exposto ao próximo ataque.' },
    { 'Investigação': 1, 'Enganação': 2, 'Percepção': 1 },
    { 'Enganação': 1, 'Intimidação': 1 },
    ['Bicada esperta|Ataca no seu turno e voa para longe.',
     'Imitar som|Repete sino, tosse, miado ou palavra curta.',
     'Grasnado no ouvido|Habilidade especial que desequilibra um inimigo.',
     'Mensageiro negro|Leva recado curto a lugar conhecido.',
     'Olho no brilho|Nota moeda, chave e objeto pequeno escondido.',
     'Truque de corvo|Ajuda em Enganação com distração sonora.',
     'Voo de reconhecimento|Conta o que viu com gestos e sons.',
     'Bicada nos olhos|Pode tentar cegar alvo distraído.',
     'Dois voos|Ataca duas vezes no seu turno.',
     'Presságio vivo|O grasnado também pode amedrontar inimigo fraco.'],
    'o corvo encara as moedas sobre a mesa, imita a tosse de um cliente e a sala ri; Marta cobre o cofre com o pano e avisa que olho vivo não paga conta',
    'a clever black raven companion with glossy feathers, strong beak and mischievous intelligent eyes'),
  PET('papagaio', '🦜', 'Papagaio', 'Conversa, humor e distração',
    'Repete frase, quebra o gelo, distrai inimigo e pode salvar ou arruinar uma negociação.',
    ['Humor e charme social', 'Repete recado e frase', 'Distrai inimigo falando'],
    ['Repete o que não deve', 'Barulhento em furtividade', 'Dano baixo'],
    ['Bardo', 'Bruxo', 'Feiticeiro', 'Ladino', 'Patrulheiro'],
    { hpBase: 7, hpPer: 2, ac: 13, dice: 4, ability: 2, dmgBase: 0, doubleAt: 9 },
    { unlock: 3, name: 'Frase na hora errada', kind: 'distract', desc: 'Grita uma frase repetida no ouvido do alvo: ele fica Desequilibrado e exposto ao próximo ataque.' },
    { 'Atuação': 2, 'Persuasão': 1, 'Enganação': 1 },
    { 'Atuação': 2, 'Persuasão': 1, 'Enganação': -1 },
    ['Bicada atrevida|Ataca no seu turno e volta para seu ombro.',
     'Repete frase|Repete frase curta que ouviu, para risada ou recado.',
     'Frase na hora errada|Habilidade especial que desequilibra um inimigo.',
     'Quebra-gelo|Ajuda em Atuação e Persuasão quando a sala ri junto.',
     'Memória de conversa|Lembra nome, senha curta ou frase importante.',
     'Imita voz|Imita uma voz conhecida por poucos segundos.',
     'Alarme colorido|Grita quando percebe perigo chegando.',
     'Bico forte|Dano da bicada cresce e pode arrancar objeto pequeno.',
     'Dois voos|Ataca duas vezes no seu turno.',
     'Estrela da taverna|A distração também pode amedrontar ou encantar a sala.'],
    'o papagaio repete a última frase em voz fina, a taverna explode em risada, uma criança bate palma e Marta, segurando o riso, avisa que se ele repetir segredo de cliente a conta vai para o dono',
    'a colorful parrot companion with bright feathers, curved beak and a cheeky expressive face'),
  PET('cavalo', '🐴', 'Cavalo', 'Montaria, carga e viagem',
    'Carrega você e a bagagem, corre longe e coiceia quem chega perto.',
    ['Viagem e carga excelentes', 'Coice forte', 'Fuga rápida'],
    ['Não cabe em dungeon/taverna', 'Precisa de estábulo e comida', 'Assusta-se com fogo e monstro'],
    ['Paladino', 'Guerreiro', 'Patrulheiro', 'Bárbaro', 'Cavaleiro'],
    { hpBase: 16, hpPer: 4, ac: 11, dice: 6, ability: 3, dmgBase: 2, doubleAt: 10, interceptAt: 8 },
    { unlock: 3, name: 'Investida e coice', kind: 'push', desc: 'Avança e coiceia: dano e o alvo testa Força ou cai Caído.' },
    { 'Atletismo': 2, 'Sobrevivência': 1 },
    { 'Intimidação': 1 },
    ['Coice forte|Ataca no seu turno quando está perto do inimigo.',
     'Montaria fiel|Carrega você e bagagem em viagem.',
     'Investida e coice|Habilidade especial que pode derrubar o alvo.',
     'Fôlego de estrada|O grupo viaja melhor e cansa menos.',
     'Carga pesada|Puxa carroça, tronco ou porta travada.',
     'Passo seguro|Ajuda a atravessar lama, rio raso e trilha ruim.',
     'Relincho de alerta|Percebe perigo e avisa o acampamento.',
     'Corpo de escudo|Uma vez por combate, recebe golpe no seu lugar.',
     'Galope heroico|Fuga e perseguição ficam muito mais fáceis.',
     'Cavalo lendário|Ataca duas vezes e impõe respeito na estrada.'],
    'o cavalo enfia a cabeça pela porta, relincha para as canecas e Marta aponta para fora mandando deixar o “cliente de quatro patas” no estábulo antes que ele peça cerveja',
    'a noble medieval horse companion with braided mane, strong legs and loyal intelligent eyes'),
  PET('raposa', '🦊', 'Raposa', 'Astúcia, fuga e truque',
    'Esperta e rápida: distrai, escapa de armadilha e ajuda em truque e furtividade.',
    ['Astúcia e furtividade', 'Distrai inimigo', 'Escapa de lugar apertado'],
    ['Dano médio-baixo', 'Curiosa demais', 'Moradores desconfiam de galinheiro'],
    ['Ladino', 'Bardo', 'Patrulheiro', 'Druida'],
    { hpBase: 8, hpPer: 2, ac: 14, dice: 4, ability: 3, dmgBase: 1, doubleAt: 8 },
    { unlock: 3, name: 'Finta da raposa', kind: 'distract', desc: 'Finge fugir e volta pelo outro lado: alvo Desequilibrado e exposto ao próximo ataque.' },
    { 'Furtividade': 2, 'Enganação': 2, 'Percepção': 1 },
    { 'Enganação': 1 },
    ['Mordida rápida|Ataca no seu turno e recua.',
     'Nariz esperto|Ajuda a perceber armadilha e cheiro estranho.',
     'Finta da raposa|Habilidade especial que desequilibra um inimigo.',
     'Escapista|Sai de corda, jaula simples e canto apertado.',
     'Truque de cauda|Ajuda em Enganação e distração.',
     'Passo leve|Quase não deixa rastro.',
     'Mordida no tendão|Atrapalha movimento do alvo acertado.',
     'Dois botes|Ataca duas vezes no seu turno.',
     'Sorte de raposa|Uma vez por descanso, evita cair a 0 PV e fica com 1 PV.',
     'Lenda do bosque|A finta também pode amedrontar ou cegar por um instante.'],
    'a raposa senta com cara inocente perto da cozinha, todo mundo protege o prato e Marta avisa que, se sumir uma galinha, ela sabe exatamente quem cobrar',
    'a clever red fox companion with white-tipped tail, sharp ears and a sly intelligent expression'),
  PET('serpente', '🐍', 'Serpente', 'Veneno, constrição e silêncio',
    'Silenciosa e assustadora: morde com veneno, enrola no alvo e passa por fresta.',
    ['Veneno e constrição', 'Furtividade excelente', 'Assusta na conversa'],
    ['Muita gente tem medo', 'Frio deixa ela lenta', 'Não ajuda em tarefa de força'],
    ['Bruxo', 'Ladino', 'Druida', 'Feiticeiro'],
    { hpBase: 8, hpPer: 2, ac: 13, dice: 4, ability: 3, dmgBase: 1, doubleAt: 9 },
    { unlock: 3, name: 'Constrição', kind: 'restrain', desc: 'Enrola no alvo: dano e teste de Força ou fica Preso por 1 rodada.' },
    { 'Furtividade': 2, 'Intimidação': 1 },
    { 'Intimidação': 2, 'Persuasão': -1 },
    ['Mordida venenosa|Ataca no seu turno com dano de veneno.',
     'Silêncio de escamas|Ajuda em Furtividade e a passar por fresta.',
     'Constrição|Habilidade especial que pode deixar o alvo Preso.',
     'Língua que prova o ar|Percebe cheiro e presença próxima.',
     'Veneno forte|O dano de veneno cresce.',
     'Olhar hipnótico|Distrai gente e animal por um instante.',
     'Troca de pele|Escapa de agarrão e corda simples.',
     'Mordida profunda|Contra alvo Preso, causa dano extra.',
     'Dois botes|Ataca duas vezes no seu turno.',
     'Serpente ancestral|A constrição fica mais difícil de evitar.'],
    'cadeiras arrastam para longe, um cliente sobe no banco e Marta exige a serpente longe da comida; só uma criança corajosa chega perto, de olhos arregalados',
    'a beautiful emerald snake companion with glossy scales, forked tongue and calm intelligent eyes'),
  PET('sapo', '🐸', 'Sapo', 'Salto, língua e sorte',
    'Pula longe, pega item com a língua, nada bem e traz sorte estranha.',
    ['Salto e nado ótimos', 'Língua alcança item', 'Fofo e engraçado'],
    ['Dano baixo', 'Precisa de umidade', 'Pode coaxar na hora errada'],
    ['Druida', 'Mago', 'Bardo', 'Clérigo'],
    { hpBase: 7, hpPer: 2, ac: 12, dice: 4, ability: 2, dmgBase: 0, doubleAt: 9 },
    { unlock: 3, name: 'Língua que prende', kind: 'restrain', desc: 'A língua gruda no alvo: dano leve e teste ou fica Preso por 1 rodada.' },
    { 'Acrobacia': 2, 'Natureza': 1, 'Persuasão': 1 },
    { 'Persuasão': 1, 'Atuação': 1 },
    ['Linguada rápida|Ataca no seu turno à distância curta.',
     'Salto grande|Ajuda a alcançar lugar alto e atravessar buraco.',
     'Língua que prende|Habilidade especial que pode deixar o alvo Preso.',
     'Nadador nato|Atravessa água e busca item submerso.',
     'Coaxo de sorte|Quebra tensão e ajuda em cena social leve.',
     'Pele escorregadia|Escapa de agarrão com facilidade.',
     'Olhos em tudo|Percebe movimento ao redor.',
     'Língua forte|Puxa item pequeno ou atrapalha arma do alvo.',
     'Dois saltos|Ataca duas vezes no seu turno.',
     'Sapo da sorte|Uma vez por descanso, transforma uma falha perto em sucesso raspando narrativo.'],
    'o sapo pula para a mesa, encara uma caneca como se fosse lago e arranca risadas; Marta coloca um pires de água e avisa que ele não entra no ensopado',
    'a charming green frog companion with huge golden eyes, smooth skin and a cheerful expression'),
  PET('morcego', '🦇', 'Morcego', 'Eco, noite e distração',
    'Enxerga pelo som, voa no escuro e confunde inimigo com guincho.',
    ['Percebe no escuro', 'Voo em caverna/dungeon', 'Distrai com guincho'],
    ['Luz forte incomoda', 'Dano baixo', 'Assusta moradores supersticiosos'],
    ['Bruxo', 'Mago', 'Ladino', 'Druida'],
    { hpBase: 6, hpPer: 2, ac: 14, dice: 4, ability: 3, dmgBase: 0, doubleAt: 8 },
    { unlock: 3, name: 'Guincho confuso', kind: 'distract', desc: 'Guincha no ouvido do alvo: ele fica Desequilibrado e exposto ao próximo ataque.' },
    { 'Percepção': 2, 'Furtividade': 1 },
    { 'Intimidação': 1, 'Persuasão': -1 },
    ['Mordida rápida|Ataca no seu turno e volta ao teto.',
     'Eco que enxerga|Ajuda em Percepção no escuro e em caverna.',
     'Guincho confuso|Habilidade especial que desequilibra um inimigo.',
     'Voo de dungeon|Passa por grade e corredor estreito.',
     'Ouvido fino|Percebe passo e sussurro próximo.',
     'Nuvem de asas|Distrai grupo pequeno por um instante.',
     'Mordida certeira|Dano cresce contra alvo distraído.',
     'Dois voos|Ataca duas vezes no seu turno.',
     'Senhor da caverna|Não se perde em dungeon e nota saída escondida.',
     'Eco lendário|O guincho também pode cegar por um instante.'],
    'o morcego gira sob as vigas, um cliente protege o cabelo e Marta manda fechar a janela da cozinha; uma velha faz sinal contra mau agouro',
    'a cute fruit bat companion with large ears, soft brown fur and wide curious eyes'),
  PET('mini-dragao', '🐲', 'Mini dragão', 'Magia, sopro e presença',
    'Um draco pequeno com sopro elemental, voo curto e presença de lenda.',
    ['Sopro elemental em área', 'Voa e assusta', 'Muito carisma de cena'],
    ['Todo mundo quer ver/pegar', 'Sopro recarrega no descanso', 'Pode ser alvo de caçador e ladrão'],
    ['Feiticeiro', 'Bruxo', 'Mago', 'Bardo', 'Paladino'],
    { hpBase: 12, hpPer: 3, ac: 14, dice: 6, ability: 3, dmgBase: 1, doubleAt: 10, ownerAcAt: 6 },
    { unlock: 3, name: 'Sopro pequeno', kind: 'breath', desc: 'Sopro elemental em cone curto: dano em até dois inimigos próximos, metade se resistirem.' },
    { 'Arcanismo': 2, 'Intimidação': 2 },
    { 'Intimidação': 2, 'Persuasão': 1 },
    ['Mordida e garra|Ataca no seu turno e voa ao seu redor.',
     'Presença dracônica|Você ganha +1 em Intimidação com ele no ombro.',
     'Sopro pequeno|Habilidade especial elemental que recarrega no descanso.',
     'Voo curto|Alcança lugar alto e leva recado curto.',
     'Escamas resistentes|Resiste melhor ao elemento do sopro.',
     'Guarda arcana|Você ganha +1 de CA com ele circulando você.',
     'Sopro maior|O sopro causa mais dano e alcança melhor.',
     'Olho de tesouro|Nota magia, metal e objeto valioso escondido.',
     'Medo de dragão|O sopro pode deixar alvo Amedrontado.',
     'Draco lendário|Ataca duas vezes e a sala inteira trata você como lenda.'],
    'a taverna inteira se levanta: admiração, medo e ganância misturados; Marta exige nada de sopro perto das cortinas e uma criança pede para ele acender a vela',
    'a small baby dragon companion with iridescent scales, tiny wings, horns and intelligent golden eyes'),
  PET('javali', '🐗', 'Javali', 'Investida e teimosia',
    'Cabeça dura e presas: investe, derruba e não recua fácil.',
    ['Investida forte', 'Muito resistente', 'Assusta em briga'],
    ['Teimoso e barulhento', 'Bagunça lugar fechado', 'Come de tudo'],
    ['Bárbaro', 'Guerreiro', 'Druida', 'Patrulheiro'],
    { hpBase: 14, hpPer: 4, ac: 12, dice: 6, ability: 3, dmgBase: 2, doubleAt: 10, damageReductionAt: 8 },
    { unlock: 3, name: 'Investida de presas', kind: 'push', desc: 'Corre de cabeça baixa: dano e o alvo testa Força ou cai Caído.' },
    { 'Atletismo': 2, 'Sobrevivência': 1 },
    { 'Intimidação': 1, 'Persuasão': -1 },
    ['Presada|Ataca no seu turno de cabeça baixa.',
     'Faro de raiz|Ajuda a achar comida, água e trilha.',
     'Investida de presas|Habilidade especial que pode derrubar o alvo.',
     'Cabeça dura|Resiste a empurrão e queda.',
     'Teimosia viva|Continua lutando mesmo ferido.',
     'Escavar caminho|Abre passagem em terra, neve e entulho leve.',
     'Investida longa|Corre e bate com dano maior.',
     'Couro grosso|Reduz em 2 o dano de cada golpe que recebe.',
     'Fúria de javali|Contra alvo Caído, causa dano extra.',
     'Rei do bosque|Ataca duas vezes e ninguém fica na frente dele.'],
    'o javali fareja as mesas, um cliente levanta os pés e Marta grita que a taverna já tem um javali no nome e não precisa de outro dentro dela',
    'a sturdy young wild boar companion with curved tusks, bristly fur and a determined expression'),
  PET('cervo', '🦌', 'Cervo', 'Graça, salto e alerta',
    'Rápido e elegante: salta obstáculo, percebe perigo e carrega recado/aliado leve.',
    ['Salto e corrida ótimos', 'Alerta e percepção', 'Presença bonita e calma'],
    ['Assusta-se com barulho', 'Chifres enroscam em lugar apertado', 'Dano médio'],
    ['Druida', 'Patrulheiro', 'Clérigo', 'Bardo'],
    { hpBase: 11, hpPer: 3, ac: 13, dice: 6, ability: 2, dmgBase: 1, doubleAt: 9 },
    { unlock: 3, name: 'Salto e chifrada', kind: 'push', desc: 'Salta e bate com os chifres: dano e o alvo testa Força ou cai Caído.' },
    { 'Percepção': 2, 'Acrobacia': 2, 'Natureza': 1 },
    { 'Persuasão': 1 },
    ['Chifrada|Ataca no seu turno e recua com graça.',
     'Orelhas de alerta|Ajuda em Percepção e percebe emboscada.',
     'Salto e chifrada|Habilidade especial que pode derrubar o alvo.',
     'Passo da floresta|Atravessa mata sem fazer barulho.',
     'Carregar aliado leve|Ajuda a tirar amigo ferido do perigo.',
     'Graça social|Presença calma ajuda em Persuasão com gente simples.',
     'Salto impossível|Alcança lugar alto e atravessa buraco.',
     'Chifres firmes|Dano e defesa crescem.',
     'Dois saltos|Ataca duas vezes no seu turno.',
     'Espírito do bosque|O salto também pode amedrontar inimigo fraco.'],
    'o cervo entra com passos delicados, a sala silencia de admiração e Marta avisa para cuidar dos chifres nas luminárias; uma criança oferece uma maçã',
    'an elegant young deer companion with small antlers, gentle eyes and graceful legs'),
  PET('tartaruga', '🐢', 'Tartaruga', 'Tanque, casco e paciência',
    'Casco duro, calma e proteção: segura golpe e ajuda você a não cair.',
    ['CA e PV altos', 'Protege o dono', 'Calma e fofa'],
    ['Lenta', 'Dano baixo', 'Não persegue inimigo rápido'],
    ['Clérigo', 'Monge', 'Druida', 'Paladino', 'Guerreiro'],
    { hpBase: 16, hpPer: 4, ac: 16, dice: 4, ability: 2, dmgBase: 1, ownerAcAt: 3, interceptAt: 6, damageReductionAt: 5 },
    { unlock: 4, name: 'Casco escudo', kind: 'protect', desc: 'Entra na frente e vira escudo: você fica Protegido e o próximo ataque contra você tem −2.' },
    { 'Medicina': 1, 'Natureza': 1, 'Percepção': 1 },
    { 'Persuasão': 1 },
    ['Mordida calma|Ataca no seu turno sem pressa.',
     'Casco duro|Difícil de acertar e machucar.',
     'Guarda do dono|Você ganha +1 de CA com ela perto de você.',
     'Casco escudo|Habilidade especial que protege você do próximo golpe.',
     'Pele de pedra|Reduz em 2 o dano de cada golpe que recebe.',
     'Interceptar golpe|Uma vez por combate, recebe um golpe no seu lugar.',
     'Paciência sábia|Ajuda a manter calma e notar detalhe.',
     'Mordida firme|Pode segurar roupa e atrapalhar alvo.',
     'Fortaleza viva|Proteção do casco fica mais forte.',
     'Anciã do rio|Quase nada derruba ela — e ela não deixa você cair sozinho.'],
    'a tartaruga atravessa a sala devagar, todo mundo abre caminho rindo e Marta coloca uma folha de alface num pires, dizendo que pelo menos essa cliente não quebra nada',
    'a wise old tortoise companion with a beautifully patterned shell and calm intelligent eyes'),
  PET('aranha', '🕷️', 'Aranha', 'Teia, veneno e parede',
    'Anda pela parede, prende inimigo em teia e percebe vibração.',
    ['Teia prende alvo', 'Escala qualquer parede', 'Percebe vibração'],
    ['Muita gente tem pavor', 'Frágil se for pisada', 'Teia em lugar público gera confusão'],
    ['Bruxo', 'Ladino', 'Mago', 'Druida'],
    { hpBase: 7, hpPer: 2, ac: 13, dice: 4, ability: 3, dmgBase: 1, doubleAt: 9 },
    { unlock: 3, name: 'Teia pegajosa', kind: 'restrain', desc: 'Joga teia no alvo: dano leve e teste de Força ou fica Preso por 1 rodada.' },
    { 'Furtividade': 2, 'Percepção': 2 },
    { 'Intimidação': 2, 'Persuasão': -1 },
    ['Mordida venenosa|Ataca no seu turno com veneno.',
     'Parede e teto|Escala onde ninguém alcança.',
     'Teia pegajosa|Habilidade especial que pode deixar o alvo Preso.',
     'Sentir vibração|Percebe passo e movimento próximo.',
     'Veneno forte|O dano de veneno cresce.',
     'Teia de alarme|Avisa quando alguém cruza a passagem.',
     'Olhos em tudo|Nota detalhe e alvo escondido.',
     'Mordida profunda|Contra alvo Preso, causa dano extra.',
     'Dois botes|Ataca duas vezes no seu turno.',
     'Rainha da teia|A teia fica mais difícil de evitar.'],
    'um cliente grita, outro sobe no banco e Marta manda a aranha para longe da cozinha; só o dono parece achar normal ter oito olhos olhando a sala',
    'a large beautiful spider companion with patterned abdomen, eight glossy eyes and delicate legs'),
  PET('texugo', '🦡', 'Texugo', 'Fúria, escavação e coragem',
    'Pequeno, bravo e teimoso: cava, morde e não foge de bicho maior.',
    ['Coragem enorme', 'Escava e fareja', 'Dano bom para o tamanho'],
    ['Bravo e teimoso', 'Pode cavar onde não deve', 'Moradores temem mordida'],
    ['Bárbaro', 'Guerreiro', 'Druida', 'Patrulheiro'],
    { hpBase: 10, hpPer: 3, ac: 13, dice: 6, ability: 3, dmgBase: 1, doubleAt: 8, damageReductionAt: 9 },
    { unlock: 3, name: 'Fúria do texugo', kind: 'damage', desc: 'Avança mordendo sem medo: dano extra e pode deixar o alvo Desequilibrado.' },
    { 'Sobrevivência': 2, 'Atletismo': 1, 'Intimidação': 1 },
    { 'Intimidação': 1 },
    ['Mordida brava|Ataca no seu turno sem medo do tamanho do alvo.',
     'Escavador|Cava buraco, acha raiz e fareja esconderijo.',
     'Fúria do texugo|Habilidade especial de dano e desequilíbrio.',
     'Pele solta|Escapa de agarrão virando o corpo.',
     'Não recua|Continua lutando mesmo ferido.',
     'Faro de terra|Ajuda em Sobrevivência e a achar água.',
     'Garras de pá|Abre passagem em terra e entulho leve.',
     'Dois avanços|Ataca duas vezes no seu turno.',
     'Couro duro|Reduz em 2 o dano de cada golpe que recebe.',
     'Texugo lendário|Até monstro grande pensa duas vezes antes de encostar em você.'],
    'o texugo encara um cliente três vezes maior, a sala ri de nervoso e Marta avisa que, se ele cavar o assoalho, o dono conserta com as próprias mãos',
    'a fierce honey badger companion with silver back, sharp claws and fearless expression'),
];
const PET_BY_ID = Object.fromEntries(PET_CATALOG.map((p) => [p.id, p]));
const petSpecies = (id) => PET_BY_ID[String(id || '').toLowerCase()] || null;
function petStatsFor(species, level) {
  const lvl = clamp(Math.round(Number(level) || 1), 1, 10), s = species.stats;
  return { level: lvl, maxHp: s.hpBase + s.hpPer * (lvl - 1),
    ac: s.ac + Math.floor((lvl - 1) / 3),
    attack: { name: species.id === 'urso' ? 'Patada/mordida' : species.id === 'mini-dragao' ? 'Mordida/garra' : 'Ataque do pet',
      bonus: profBonusFor(lvl) + s.ability, dice: s.dice,
      dmgBonus: s.dmgBase + Math.floor((lvl - 1) / 3) },
    specialDc: 8 + profBonusFor(lvl) + s.ability + Math.floor(lvl / 5) };
}
function sanitizePet(raw, ownerLevel = 1) {
  if (!raw || typeof raw !== 'object') return null;
  const species = petSpecies(raw.speciesId || raw.species || raw.id);
  if (!species) return null;
  const stats = petStatsFor(species, ownerLevel);
  const name = typeof raw.name === 'string' && raw.name.trim()
    ? raw.name.trim().slice(0, 40) : species.name;
  return { speciesId: species.id, name,
    photo: validPhoto(raw.photo) || '', photoFocus: sanitizePhotoFocus(raw.photoFocus),
    hp: clamp(Math.round(Number.isFinite(+raw.hp) ? +raw.hp : stats.maxHp), 0, stats.maxHp),
    specialUsed: !!raw.specialUsed,
    conditions: Array.isArray(raw.conditions)
      ? raw.conditions.map((x) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 6) : [],
    levelSeen: clamp(Math.round(Number(raw.levelSeen) || ownerLevel), 1, 10) };
}
function ensurePet(c) {
  if (!c.pet) { c.pet = null; return null; }
  const species = petSpecies(c.pet.speciesId || c.pet.species || c.pet.id);
  if (!species) { c.pet = null; return null; }
  const level = clamp(Math.round(Number(c.level) || 1), 1, 10);
  const beforeLevel = clamp(Math.round(Number(c.pet.levelSeen) || level), 1, 10);
  const stats = petStatsFor(species, level);
  c.pet = sanitizePet(c.pet, level);
  if (level > beforeLevel && c.pet.hp > 0) {
    const oldMax = petStatsFor(species, beforeLevel).maxHp;
    c.pet.hp = clamp(c.pet.hp + Math.max(0, stats.maxHp - oldMax), 0, stats.maxHp);
  }
  c.pet.levelSeen = level;
  if (c.pet.hp <= 0 && !c.pet.conditions.includes('Inconsciente')) c.pet.conditions.push('Inconsciente');
  if (c.pet.hp > 0) c.pet.conditions = c.pet.conditions.filter((x) => x !== 'Inconsciente');
  return c.pet;
}
function derivedPet(c) {
  const pet = ensurePet(c);
  if (!pet) return null;
  const species = petSpecies(pet.speciesId), stats = petStatsFor(species, c.level);
  const abilities = species.abilities.map((line, i) => {
    const [name, desc] = String(line).split('|');
    return { level: i + 1, name, desc: desc || '', unlocked: c.level >= i + 1 };
  });
  return { ...pet, species: species.name, icon: species.icon, role: species.role,
    benefit: species.benefit, level: stats.level, maxHp: stats.maxHp, ac: stats.ac,
    attack: stats.attack, specialDc: stats.specialDc,
    special: { ...species.special, available: c.level >= species.special.unlock && !pet.specialUsed && pet.hp > 0 },
    abilities: abilities.filter((a) => a.unlocked),
    nextAbility: abilities.find((a) => !a.unlocked) || null,
    allAbilities: abilities,
    ownerAcBonus: species.stats.ownerAcAt && c.level >= species.stats.ownerAcAt && pet.hp > 0 ? 1 : 0,
    unconscious: pet.hp <= 0 };
}
function petSummary(c) {
  const pet = derivedPet(c);
  return pet ? { speciesId: pet.speciesId, name: pet.name, species: pet.species,
    icon: pet.icon, level: pet.level, hp: pet.hp, maxHp: pet.maxHp, ac: pet.ac,
    photo: pet.photo || '', photoFocus: pet.photoFocus || null,
    unconscious: pet.unconscious, specialAvailable: pet.special.available } : null;
}
const effectiveAc = (c) => (c?.ac || 10) + (derivedPet(c)?.ownerAcBonus || 0)
  + ((c?.conditions || []).includes('Escudo da Fé') ? 2 : 0) + ((c?.conditions || []).includes('Veloz') ? 2 : 0)
  + ((c?.conditions || []).includes('Escudo arcano') ? 5 : 0) + ((c?.conditions || []).includes('Invisível') ? 2 : 0);
function restorePetFull(c) {
  const pet = ensurePet(c);
  if (!pet) return null;
  const stats = petStatsFor(petSpecies(pet.speciesId), c.level);
  pet.hp = stats.maxHp; pet.specialUsed = false; pet.conditions = [];
  return pet;
}
function restPet(c, long) {
  const pet = ensurePet(c);
  if (!pet) return '';
  const species = petSpecies(pet.speciesId), stats = petStatsFor(species, c.level);
  const before = pet.hp;
  pet.specialUsed = false;
  if (long) { pet.hp = stats.maxHp; pet.conditions = []; }
  else pet.hp = clamp(pet.hp + Math.max(2, c.level + 2), pet.hp <= 0 ? 1 : pet.hp, stats.maxHp);
  if (pet.hp > 0) pet.conditions = pet.conditions.filter((x) => x !== 'Inconsciente');
  return `${species.icon} ${pet.name} ${before}→${pet.hp}/${stats.maxHp} PV${before <= 0 && pet.hp > 0 ? ' (acorda, vivo e manhoso)' : ''}, especial recarregado`;
}
function petPublicCatalog() {
  return PET_CATALOG.map((p) => ({ ...p,
    abilities: p.abilities.map((line, i) => {
      const [name, desc] = String(line).split('|');
      return { level: i + 1, name, desc: desc || '' };
    }),
    level1: petStatsFor(p, 1), level10: petStatsFor(p, 10) }));
}
function petHelpFor(c, skill, rawText = '') {
  const pet = derivedPet(c);
  if (!pet || pet.hp <= 0) return null;
  const species = petSpecies(pet.speciesId);
  const t = String(rawText || '').toLowerCase();
  const asked = t.includes(pet.name.toLowerCase()) || t.includes(species.name.toLowerCase())
    || /(meu pet|minha pet|meu animal|companheir[oa] animal|peço para|peco para|mando|ajuda do|ajuda da)/.test(t);
  const social = species.social?.[skill] || 0;
  const help = species.help?.[skill] || 0;
  let bonus = social;
  let advantage = false;
  const notes = [];
  if (social) notes.push(`${pet.name} (${species.name}) ${social > 0 ? 'ajuda' : 'atrapalha'} na presença: ${social > 0 ? '+' : ''}${social} em ${skill}`);
  if (asked && help) {
    bonus += help;
    notes.push(`${pet.name} ajuda de verdade: +${help} em ${skill}`);
    if ((species.id === 'cachorro' && skill === 'Percepção')
      || (species.id === 'lobo' && skill === 'Sobrevivência')
      || (species.id === 'coruja' && skill === 'Percepção')) advantage = true;
  } else if (!asked && help && ['Percepção', 'Sobrevivência'].includes(skill)
      && /(cheiro|farej|faro|rastro|trilha|perigo|emboscada|escondid)/.test(t)) {
    bonus += Math.min(2, help);
    notes.push(`${pet.name} percebe pelo sentido dele e ajuda: +${Math.min(2, help)} em ${skill}`);
    if (species.id === 'cachorro' && skill === 'Percepção') advantage = true;
  }
  return bonus || advantage ? { bonus, advantage, note: notes.join('; '), pet } : null;
}
function applyPetToTest(test, char, rawText = '') {
  if (!test || test.petApplied) return test;
  const help = petHelpFor(char, test.skill, rawText || test.lead || '');
  if (!help) return test;
  test.bonus += help.bonus;
  if (help.advantage) test.advantage = true;
  test.petApplied = true;
  test.petName = help.pet.name;
  test.petNote = help.note;
  test.lead = `${test.lead} 🐾 ${help.note}${help.advantage ? ' — vantagem: rola 2d20 e fica o maior' : ''}.`;
  return test;
}
function petReactionText(room, char, rawText = '', context = '') {
  const pet = derivedPet(char);
  if (!pet || pet.hp <= 0) return '';
  const species = petSpecies(pet.speciesId);
  const stage = stageOf(room);
  const t = String(rawText || '').toLowerCase();
  const socialPlace = ['taverna', 'vila', 'retorno'].includes(stage.id)
    || /(taverna|vila|praça|praca|mercado|templo|loja|ferreiro|prefeito)/.test(t);
  const entering = context === 'enter' || /(entro|chego|adentro|abro a porta|empurro a porta|chegamos|entramos)/.test(t);
  const social = context === 'social'
    || /(convers|pergunt|persuad|intimid|negoci|flert|apresent|mostro|criança|crianca|marta|bruna|tomas|tomás|elio|élio|morador|cliente)/.test(t);
  const mentioned = t.includes(pet.name.toLowerCase()) || t.includes(species.name.toLowerCase())
    || /(meu pet|meu animal|companheir)/.test(t);
  if (!entering && !social && !mentioned) return '';
  if (species.id === 'papagaio') {
    const spoken = String(rawText || '').match(/["“](.+?)["”]/)?.[1]
      || (/(marta|taverna)/.test(t) ? 'Marta! Marta!' : 'Oi! Oi!');
    return `🦜 ${pet.name}, o papagaio de ${char.name}, repete “${spoken.slice(0, 60)}” em voz fina do ombro dele: ${species.reaction}.`;
  }
  if (socialPlace || entering || social)
    return `${species.icon} ${pet.name}, ${species.name.toLowerCase()} de ${char.name}, está junto dele — e o lugar reage: ${species.reaction}.`;
  return `${species.icon} ${pet.name} acompanha ${char.name} de perto, atento a cada movimento.`;
}
function petBriefingLine(c) {
  const pet = derivedPet(c);
  if (!pet) return '';
  const species = petSpecies(pet.speciesId);
  return `PET de ${c.name}: ${pet.name}, ${species.name} nível ${pet.level}, ${pet.hp}/${pet.maxHp} PV, CA ${pet.ac}, ataque ${pet.attack.name} +${pet.attack.bonus} (d${pet.attack.dice}${pet.attack.dmgBonus >= 0 ? '+' : ''}${pet.attack.dmgBonus}), especial ${pet.special.name} (${pet.special.available ? 'disponível' : pet.level < pet.special.unlock ? `libera no nível ${pet.special.unlock}` : 'usado, volta no descanso'}). Papel: ${species.role}. Habilidades atuais: ${pet.abilities.map((a) => `Nv${a.level} ${a.name}`).join(', ')}. O pet está presente ao lado do dono, NÃO é inimigo nem criatura selvagem: NPCs reagem a ele e ao dono juntos (medo, admiração, humor, criança querendo passar a mão, Marta pedindo para deixar na porta ou cobrando bagunça quando fizer sentido), com consequência social leve conforme pet e lugar. Papagaio repete frase e pode causar risada ou entregar segredo; urso/lobo/dragão impõem respeito e ajudam Intimidação, mas atrapalham conversa calma; cachorro/gato/sapo/cervo quebram o gelo.`;
}

// Ficha completa inicial dos três personagens (salas antigas ganham os campos que faltam).
const SEED_SHEETS = {
  daichi: { speed: 9, subclass: '', skillsProficient: ['Acrobacia', 'Atletismo', 'Intuição', 'Intimidação', 'Atuação', 'Religião', 'Furtividade', 'Sobrevivência'],
    equipment: ['Bordão', 'Roupas de viagem', 'Símbolo sagrado de Helm', 'Mochila de explorador'],
    spells: ['Orientação (truque, Iniciado em Magia)', 'Resistência (truque)', 'Curar Ferimentos (1x por descanso longo)'] },
  destruidor: { speed: 9, subclass: '', skillsProficient: ['Lidar com Animais', 'Arcanismo', 'História', 'Medicina'],
    equipment: ['Cajado', 'Foco druídico', 'Ábaco', 'Mochila de explorador'],
    spells: ['Raio de Fogo (truque)', 'Elementalismo (truque)', 'Moldar Terra (truque)', 'Curar Ferimentos', 'Palavra Curativa', 'Enredar', 'Fogo das Fadas', 'Névoa Obscurecente', 'Onda Trovejante'] },
  vayl: { speed: 9, subclass: '', skillsProficient: ['Arcanismo', 'Intuição', 'Intimidação', 'Percepção', 'Religião'],
    equipment: ['Armadura de couro', 'Foice', 'Adagas', 'Orbe arcano', 'Livro das Sombras', 'Símbolo sagrado de Myrkul', 'Suprimentos de caligrafia'],
    spells: ['Orientação (truque)', 'Taumaturgia (truque)', 'Luzes Dançantes (truque)', 'Poupar os Moribundos (truque)', 'Ilusão Menor (truque)', 'Proteção contra o Bem e o Mal', 'Encontrar Familiar (ritual)', 'Detectar Magia (ritual)'] },
};
const feat = (name, desc) => ({ name, desc });
// Habilidades por classe e nível, em linguagem prática (o que faz na mesa).
const CLASS_FEATURES = {
  Bardo: {
    1: [feat('Inspiração Bardica', 'Ação bônus: inspire um aliado a até 18 m que possa ver ou ouvir você; ele ganha um dado de Inspiração (d6 no nível 1) para somar a um teste que falhou, dentro de 1 hora. Usos = seu modificador de Carisma, recuperam em descanso longo.'), feat('Conjuração de Bardo', 'Magias com Carisma; instrumento musical como foco. Espaços de magia recuperam em descanso longo.')],
    2: [feat('Pau pra Toda Obra', 'Some metade da proficiência a testes de atributo sem proficiência.'), feat('Especialização', 'Dobre a proficiência em duas perícias.')],
    3: [feat('Subclasse de Bardo', 'Você escolhe seu colégio (ex.: Conhecimento, Bravura, Dança, Glamour).')],
    4: [feat('Aumento de Atributo ou Talento', 'Escolha melhorar atributos ou pegar um talento.')],
    5: [feat('Fonte de Inspiração', 'Inspiração Bardica recupera também em descanso curto e o dado vira d8.')],
    6: [feat('Característica de Subclasse', 'Poder novo do seu colégio.'), feat('Contra-Encanto', 'Reação musical contra medo/encanto em você e aliados.')],
    7: [feat('Magias de 4º círculo', 'Seus espaços e magias crescem.')],
    8: [feat('Aumento de Atributo ou Talento', 'Nova escolha de atributos ou talento.')],
    9: [feat('Especialização', 'Dobre a proficiência em mais duas perícias.')],
    10: [feat('Segredos Mágicos', 'Aprenda magias de qualquer lista.')],
  },
  Monge: {
    1: [feat('Artes Marciais', 'Golpe desarmado com dado de dano próprio e um golpe extra como ação bônus.'), feat('Defesa sem Armadura', 'CA = 10 + DES + SAB sem usar armadura nem escudo.')],
    2: [feat('Foco do Monge', 'Pontos de Foco (= seu nível) para Rajada de Golpes, Defesa Paciente e Passo do Vento.'), feat('Movimento sem Armadura', '+3 m de deslocamento.'), feat('Metabolismo Incomum', 'Ao rolar iniciativa, recupera todos os Pontos de Foco e PV uma vez por descanso longo.')],
    3: [feat('Subclasse de Monge', 'Você escolhe seu caminho (para Daichi: Guerreiro dos Elementos).'), feat('Desviar Ataques', 'Reação para reduzir o dano de um ataque que te acertou; se zerar, pode redirecionar.')],
    4: [feat('Aumento de Atributo ou Talento', 'Escolha melhorar atributos ou pegar um talento.'), feat('Queda Lenta', 'Reação para reduzir muito o dano de queda.')],
    5: [feat('Ataque Extra', 'Dois ataques quando usa a ação Atacar.'), feat('Golpe Atordoante', 'Gaste 1 Ponto de Foco ao acertar: o alvo testa Constituição ou fica Atordoado.')],
    6: [feat('Característica de Subclasse', 'Poder novo do seu caminho (Elementos: Explosão Elemental).'), feat('Golpes Potencializados', 'Seus golpes desarmados contam como mágicos / de força.')],
    7: [feat('Evasão', 'Sucesso em teste de Destreza contra dano em área = nenhum dano.'), feat('Quietude da Mente', 'Ação para encerrar efeito de Enfeitiçado ou Amedrontado em você.')],
    8: [feat('Aumento de Atributo ou Talento', 'Nova escolha de atributos ou talento.')],
    9: [feat('Movimento Acrobático', 'Você corre por paredes e sobre líquidos no seu turno.')],
    10: [feat('Foco Aprimorado', 'Rajada, Defesa e Passo ficam mais fortes.'), feat('Autorrestauração', 'Remove condições e não sofre exaustão por falta de comida/água.')],
  },
  Druida: {
    1: [feat('Druídico', 'Você conhece a língua secreta dos druidas.'), feat('Ordem Primal', 'Escolha entre Mago (truque extra) ou Guardião (armadura média e armas marciais).'), feat('Conjuração', 'Magias de druida com Sabedoria; prepara magias a cada descanso longo.')],
    2: [feat('Forma Selvagem', 'Vira uma fera conhecida por horas (2 usos, recupera em descanso).'), feat('Companheiro Selvagem', 'Gaste um uso de Forma Selvagem para invocar um familiar.')],
    3: [feat('Subclasse de Druida', 'Você escolhe seu círculo (Terra, Lua, Estrelas ou Mar).'), feat('Magias de 2º círculo', 'Espaços de magia maiores e magias novas.')],
    4: [feat('Aumento de Atributo ou Talento', 'Escolha melhorar atributos ou pegar um talento.')],
    5: [feat('Magias de 3º círculo', 'Magias novas e mais fortes.'), feat('Renascimento Selvagem', 'Recupera usos de Forma Selvagem gastando espaços de magia, e vice-versa.')],
    6: [feat('Característica de Subclasse', 'Poder novo do seu círculo.')],
    7: [feat('Magias de 4º círculo', 'Magias novas e mais fortes.'), feat('Fúria Elemental', 'Truques causam mais dano ou empurram o alvo.')],
    8: [feat('Aumento de Atributo ou Talento', 'Nova escolha de atributos ou talento.')],
    9: [feat('Magias de 5º círculo', 'Magias novas e mais fortes.')],
    10: [feat('Característica de Subclasse', 'Poder maior do seu círculo.')],
  },
  Bruxo: {
    1: [feat('Invocações Místicas', 'Poderes permanentes do pacto (o seu: Pacto do Tomo, o Livro das Sombras).'), feat('Magia de Pacto', 'Poucos espaços, mas todos do maior círculo possível e recuperam em descanso curto.')],
    2: [feat('Astúcia Mágica', 'Uma vez por dia, ritual para recuperar todos os espaços de pacto.'), feat('Mais Invocações', 'Você conhece 3 invocações — hora de pegar Explosão Mística.')],
    3: [feat('Subclasse de Bruxo (Patrono)', 'Seu patrono se revela (para Vayl: o senhor dos mortos, Myrkul).'), feat('Espaços de 2º círculo', 'Suas magias de pacto ficam mais fortes.')],
    4: [feat('Aumento de Atributo ou Talento', 'Escolha melhorar atributos ou pegar um talento.')],
    5: [feat('Espaços de 3º círculo', 'Magias de pacto mais fortes.'), feat('Mais Invocações', 'Nova invocação mística.')],
    6: [feat('Característica de Subclasse', 'Poder novo do seu patrono.')],
    7: [feat('Espaços de 4º círculo', 'Magias de pacto mais fortes.'), feat('Mais Invocações', 'Nova invocação mística.')],
    8: [feat('Aumento de Atributo ou Talento', 'Nova escolha de atributos ou talento.')],
    9: [feat('Espaços de 5º círculo', 'Magias de pacto no auge.'), feat('Contatar Patrono', 'Você pode falar com seu patrono para pedir orientação.')],
    10: [feat('Característica de Subclasse', 'Poder maior do seu patrono.')],
  },
};
const DRUID_SLOTS = { 1: [2], 2: [3], 3: [4, 2], 4: [4, 3], 5: [4, 3, 2], 6: [4, 3, 3], 7: [4, 3, 3, 1], 8: [4, 3, 3, 2], 9: [4, 3, 3, 3, 1], 10: [4, 3, 3, 3, 2] };
function resourcesFor(c, level = c.level) {
  const out = [];
  if (c.cls === 'Monge') out.push({ name: 'Pontos de Foco', value: level >= 2 ? String(level) : '0 (libera no nível 2)', desc: 'Gaste em Rajada de Golpes, Defesa Paciente, Passo do Vento e Golpe Atordoante. Recupera em descanso curto.' });
  if (c.cls === 'Druida') {
    out.push({ name: 'Forma Selvagem', value: level >= 2 ? '2 usos' : '0 (libera no nível 2)', desc: 'Virar fera conhecida. Recupera em descanso curto/longo.' });
    out.push({ name: 'Espaços de magia', value: (DRUID_SLOTS[level] || []).map((n, i) => `${n} de ${i + 1}º`).join(', '), desc: `CD de magia ${8 + profBonusFor(level) + attrMod(c.attrs.SAB)}, ataque de magia +${profBonusFor(level) + attrMod(c.attrs.SAB)} (Sabedoria).` });
  }
  if (c.cls === 'Bardo') {
    const die = level >= 10 ? 'd10' : level >= 5 ? 'd8' : 'd6';
    out.push({ name: 'Inspiração Bardica', value: `${Math.max(1, attrMod(c.attrs.CAR))} usos (${die})`, desc: `Ação bônus, aliado a até 18 m soma o ${die} a um teste que falhou. Recupera em descanso ${level >= 5 ? 'curto ou longo' : 'longo'}.` });
    out.push({ name: 'Espaços de magia', value: (DRUID_SLOTS[level] || []).map((n, i) => `${n} de ${i + 1}º`).join(', '), desc: `CD de magia ${8 + profBonusFor(level) + attrMod(c.attrs.CAR)}, ataque de magia +${profBonusFor(level) + attrMod(c.attrs.CAR)} (Carisma).` });
  }
  if (['Mago', 'Clérigo', 'Feiticeiro', 'Paladino', 'Patrulheiro'].includes(c.cls)) {
    const attr = c.cls === 'Clérigo' || c.cls === 'Patrulheiro' ? 'SAB' : c.cls === 'Mago' ? 'INT' : 'CAR';
    out.push({ name: 'Espaços de magia', value: (DRUID_SLOTS[level] || []).map((n, i) => `${n} de ${i + 1}º`).join(', '), desc: `CD de magia ${8 + profBonusFor(level) + attrMod(c.attrs[attr])}, ataque de magia +${profBonusFor(level) + attrMod(c.attrs[attr])}.` });
  }
  if (c.cls === 'Bruxo') {
    const slots = level >= 2 ? 2 : 1, circle = Math.min(5, Math.ceil(level / 2));
    out.push({ name: 'Espaços de pacto', value: `${slots} de ${circle}º círculo`, desc: `Recuperam em descanso curto. CD de magia ${8 + profBonusFor(level) + attrMod(c.attrs.CAR)}, ataque de magia +${profBonusFor(level) + attrMod(c.attrs.CAR)} (Carisma).` });
  }
  return out;
}
function featuresFor(c, uptoLevel = c.level) {
  const table = CLASS_FEATURES[c.cls] || {};
  const out = [];
  for (let l = 1; l <= uptoLevel; l++) for (const f of table[l] || []) out.push({ level: l, ...f });
  if (!CLASS_FEATURES[c.cls]) out.push({ level: 1, name: `Habilidades de ${c.cls}`, desc: 'Confira as habilidades da sua classe com o Mestre na caixa de perguntas.' });
  for (const f of c.extraFeatures || []) if (f.level <= uptoLevel) out.push(f);
  return out;
}
// Escolhas do próximo nível, com recomendação pelo objetivo do personagem.
function choicesFor(c, nextLevel) {
  const terra = /terra|element/i.test(c.objective || '');
  const asi = (primary, pair, featName) => ([
    { id: 'asi-pair', name: `+1 ${pair[0]} e +1 ${pair[1]}`, desc: 'Sobe os dois atributos que você mais usa: ataque, CA/CD e testes melhoram juntos.', recommended: true, reason: 'Equilibra ataque e defesa/CD ao mesmo tempo — o maior salto prático.', effects: { attrs: { [pair[0]]: 1, [pair[1]]: 1 } } },
    { id: 'asi-primary', name: `+2 ${primary}`, desc: `Foco total no atributo principal (${primary}).`, effects: { attrs: { [primary]: 2 } } },
    { id: 'asi-feat', name: `Talento: ${featName}`, desc: 'Um talento temático em vez de atributos: mais opções em cena, menos números.', effects: { extraFeature: { name: `Talento: ${featName}`, desc: 'Talento escolhido no level up. Pergunte ao Mestre como usar na prática.' } } },
  ]);
  if (c.cls === 'Monge' && nextLevel === 3) return [
    { id: 'elementos', name: 'Guerreiro dos Elementos', desc: 'Golpes com alcance maior e dano elemental (narrado como terra, pedra e tremor); empurra ou puxa o alvo.', recommended: terra, reason: 'É o objetivo do Daichi: poder elemental da terra.', effects: { subclass: 'Guerreiro dos Elementos', extraFeature: { name: 'Sintonização Elemental', desc: 'Golpes desarmados com +3 m de alcance e dano elemental; ao acertar, pode empurrar/puxar 3 m (teste de Força).' } } },
    { id: 'mao-aberta', name: 'Mão Aberta', desc: 'Rajada de Golpes derruba, empurra ou tira a reação do alvo.', effects: { subclass: 'Mão Aberta' } },
    { id: 'sombra', name: 'Sombra', desc: 'Magias de escuridão e teleporte entre sombras.', effects: { subclass: 'Sombra' } },
    { id: 'misericordia', name: 'Misericórdia', desc: 'Cura e envenena com os punhos.', effects: { subclass: 'Misericórdia' } },
  ];
  if (c.cls === 'Druida' && nextLevel === 3) return [
    { id: 'terra', name: 'Círculo da Terra', desc: 'Magias ligadas ao terreno e recuperação de espaços de magia.', recommended: true, reason: 'Combina com o equilíbrio entre caos e ordem.', effects: { subclass: 'Círculo da Terra' } },
    { id: 'lua', name: 'Círculo da Lua', desc: 'Forma Selvagem de combate, feras mais fortes.', effects: { subclass: 'Círculo da Lua' } },
    { id: 'estrelas', name: 'Círculo das Estrelas', desc: 'Formas de constelação com poderes de cura e dano.', effects: { subclass: 'Círculo das Estrelas' } },
    { id: 'mar', name: 'Círculo do Mar', desc: 'Poderes de água, ondas e tempestade.', effects: { subclass: 'Círculo do Mar' } },
  ];
  if (c.cls === 'Bruxo' && nextLevel === 2) return [
    { id: 'explosao', name: 'Explosão Mística + Explosão Agonizante', desc: 'Seu ataque principal vira Explosão Mística (d10 + Carisma), o canhão do bruxo.', recommended: true, reason: 'Sem isso o Vayl fica sem ataque forte à distância.', effects: { attack: { name: 'Explosão Mística', dice: 10 }, extraFeature: { name: 'Explosão Agonizante', desc: 'Some seu modificador de Carisma ao dano da Explosão Mística.' } } },
    { id: 'visao', name: 'Visão do Diabo', desc: 'Enxerga no escuro comum e mágico.', effects: { extraFeature: { name: 'Visão do Diabo', desc: 'Visão no escuro até 36 m, inclusive escuridão mágica.' } } },
    { id: 'mascara', name: 'Máscara de Muitas Faces', desc: 'Disfarce mágico à vontade.', effects: { extraFeature: { name: 'Máscara de Muitas Faces', desc: 'Conjura Disfarçar-se sem gastar espaço.' } } },
  ];
  if (c.cls === 'Bruxo' && nextLevel === 3) return [
    { id: 'mortos', name: 'Patrono: Senhor dos Mortos (Myrkul)', desc: 'Poderes sobre morte, medo e os que já partiram.', recommended: true, reason: 'É o pacto do Vayl com Myrkul.', effects: { subclass: 'Senhor dos Mortos (Myrkul)' } },
    { id: 'infero', name: 'Patrono: O Ínfero', desc: 'Fogo infernal e sorte sombria.', effects: { subclass: 'O Ínfero' } },
    { id: 'grande-antigo', name: 'Patrono: O Grande Antigo', desc: 'Mente, sussurros e loucura cósmica.', effects: { subclass: 'O Grande Antigo' } },
    { id: 'fada', name: 'Patrono: A Fada', desc: 'Encanto, medo e passos feéricos.', effects: { subclass: 'A Fada' } },
  ];
  if (nextLevel === 4 || nextLevel === 8) {
    if (c.cls === 'Monge') return asi('DES', ['DES', 'SAB'], 'Impactante');
    if (c.cls === 'Druida') return [
      { id: 'asi-sab', name: '+2 SAB', desc: 'Sua Sabedoria é o ponto fraco: magias acertam mais e a CD sobe.', recommended: true, reason: 'SAB 11 faz as magias falharem; corrigir isso é prioridade.', effects: { attrs: { SAB: 2 } } },
      { id: 'asi-pair', name: '+1 SAB e +1 CON', desc: 'Magia um pouco melhor e mais PV.', effects: { attrs: { SAB: 1, CON: 1 } } },
      { id: 'asi-feat', name: 'Talento: Conjurador de Guerra', desc: 'Vantagem para manter concentração e magia como reação.', effects: { extraFeature: { name: 'Talento: Conjurador de Guerra', desc: 'Vantagem em testes de concentração.' } } },
    ];
    if (c.cls === 'Bruxo') return asi('CAR', ['CAR', 'DES'], 'Conjurador de Guerra');
    const primary = Object.entries(c.attrs).sort((a, b) => b[1] - a[1])[0][0];
    return asi(primary, [primary, 'CON'], 'Sortudo');
  }
  return [];
}
const hitDieFor = (c) => ({ Bárbaro: 12, Guerreiro: 10, Paladino: 10, Patrulheiro: 10,
  Bardo: 8, Clérigo: 8, Druida: 8, Monge: 8, Ladino: 8, Bruxo: 8,
  Feiticeiro: 6, Mago: 6 })[c.cls] || 8;
const hpGainFor = (c) => Math.max(1, hitDieFor(c) / 2 + 1 + attrMod(c.attrs.CON));
function xpInfo(c) {
  const level = clamp(c.level, 1, 10), xp = c.xp || 0;
  const nextAt = level < 10 ? XP_THRESHOLDS[level] : null;
  return { xp, level, currentAt: XP_THRESHOLDS[level - 1], nextAt,
    missing: nextAt === null ? 0 : Math.max(0, nextAt - xp),
    canLevelUp: nextAt !== null && xp >= nextAt };
}
function ensureCharacter(c) {
  const seed = SEED_SHEETS[c.id] || {};
  c.xp ??= 0; c.gold = c.gold == null || !Number.isFinite(Number(c.gold)) ? 15 : clamp(Math.round(Number(c.gold)), 0, 1000000); c.speed ??= seed.speed ?? 9; c.subclass ??= seed.subclass ?? '';
  c.species ??= ({ daichi: 'Humano', destruidor: 'Dragonborn verde', vayl: 'Elfo drow' })[c.id] || '';
  c.skillsProficient ??= [...(seed.skillsProficient || [])];
  c.equipment ??= [...(seed.equipment || [])];
  c.spells ??= [...(seed.spells || [])];
  c.background ??= BACKGROUNDS[c.id] || '';
  c.appearance = sanitizeAppearance(c.appearance, c.id);
  c.photoFocus = sanitizePhotoFocus(c.photoFocus);
  c.extraFeatures ??= []; c.choicesTaken ??= []; c.conditions ??= []; c.nextTestBonus ??= 0;
  c.dead = !!c.dead; c.stable = !!c.stable && !c.dead;
  c.deathSaves = { s: clamp(Math.round(Number(c.deathSaves?.s) || 0), 0, 3),
    f: clamp(Math.round(Number(c.deathSaves?.f) || 0), 0, 3) };
  c.hitDiceUsed = clamp(Math.round(Number(c.hitDiceUsed) || 0), 0, Math.max(1, c.level || 1));
  normalizeSheetDetails(c);
  ensurePet(c);
  return c;
}
// Levantar/curar de verdade: limpa morte, estabilização, testes de morte e
// condições de caído/inconsciente. Cura comum NÃO revive quem morreu.
function clearDownState(c) {
  ensureCharacter(c);
  c.dead = false; c.stable = false; c.deathSaves = { s: 0, f: 0 }; c._wakeAfterCombat = false;
  c.conditions = (c.conditions || []).filter((x) => !/inconsciente|caído|caido|morto|morta/i.test(x));
  return c;
}
function restoreCharacterFull(c) {
  ensureCharacter(c); clearDownState(c);
  c.hp = c.maxHp; c.conditions = []; c.nextTestBonus = 0; c.hitDiceUsed = 0;
  c.slotsUsed = 0; c.focusUsed = 0; c.inspirationUsed = 0; c.inspirationDie = 0;
  for (const field of ['wildShapeUsed', 'secondWindUsed', 'actionSurgeUsed', 'channelDivinityUsed', 'kiUsed'])
    if (field in c) c[field] = 0;
  c.abilityUses = {}; c.layOnHandsUsed = 0;
  c.smiteArmed = c.sneakArmed = c.stunArmed = c.hexArmed = c.hunterMarkArmed = c.extraAttackArmed = false;
  c.conditions = (c.conditions || []).filter((x) => !/furioso|forma selvagem|escudo da fé|abençoado|invisível|veloz|sintonia elemental|iluminado/i.test(x));
  restorePetFull(c);
  return c;
}
function healCharacter(c, amount) {
  ensureCharacter(c);
  if (c.dead) return 0;
  const before = c.hp;
  c.hp = clamp(c.hp + Math.max(0, Math.round(Number(amount) || 0)), 0, c.maxHp);
  if (c.hp > 0) clearDownState(c);
  return c.hp - before;
}
function reviveCharacter(c, hp = 1) {
  ensureCharacter(c); clearDownState(c);
  c.hp = clamp(Math.round(Number(hp) || 1), 1, c.maxHp);
  return c;
}
function spellSlotsMax(c) {
  ensureCharacter(c);
  return c.cls === 'Bruxo' ? (c.level >= 2 ? 2 : 1)
    : (DRUID_SLOTS[clamp(c.level, 1, 10)] || [2]).reduce((a, b) => a + b, 0);
}
function knownSpell(c, names) {
  ensureCharacter(c);
  const norm = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return (c.spells || []).find((x) => names.some((n) => norm(x).includes(norm(n)))) || null;
}
// Ajudar aliado caído/morto: caminho claro e determinístico (sem a IA
// inventar). Retorna { text } ou { error }.
function performAllyHelp(room, actor, target, mode, rawText = '') {
  ensureCharacter(actor); ensureCharacter(target);
  if (!target || target.id === actor.id) return { error: 'Escolha um aliado caído para ajudar.' };
  if (mode === 'stabilize') {
    if (target.dead) return { error: `${target.name} já morreu: estabilizar não basta. Use uma magia de reviver da ficha ou o anfitrião pode reviver em Configurações → Painel do anfitrião.` };
    if (target.hp > 0) return { error: `${target.name} já está de pé com ${target.hp} PV.` };
    target.stable = true; target.deathSaves = { s: 0, f: 0 };
    return { text: `${actor.name} se ajoelha ao lado de ${target.name} e estabiliza o amigo caído: a respiração volta e o perigo de morte passa. ${target.name} continua inconsciente a 0 PV até ser curado — mas vivo. Para levantar de vez, cure com magia/poção ou peça ao anfitrião em Configurações.` };
  }
  if (mode === 'revive') {
    if (!target.dead && target.hp > 0) return { error: `${target.name} já está de pé com ${target.hp} PV.` };
    if (target.dead) {
      const spell = knownSpell(actor, ['Revivificar', 'Revivify', 'Ressurreição', 'Resurrection', 'Levantar os Mortos', 'Raise Dead']);
      if (!spell) return { error: `${actor.name} não tem magia de reviver na ficha para levantar ${target.name}. O anfitrião pode reviver agora em Configurações → Painel do anfitrião → Reviver, ou o grupo pode buscar um templo/clérigo na história.` };
      const maxSlots = spellSlotsMax(actor); actor.slotsUsed = actor.slotsUsed || 0;
      if (actor.slotsUsed >= maxSlots) return { error: `${actor.name} está sem espaços de magia para ${spell}. O anfitrião pode reviver em Configurações, ou descansem para recuperar espaços.` };
      actor.slotsUsed += 1; reviveCharacter(target, 1);
      return { text: `${actor.name} conjura ${spell} sobre ${target.name}: o coração volta a bater e o amigo abre os olhos com 1 PV, de volta à luta e à história! Espaço de magia consumido (${actor.slotsUsed} de ${maxSlots}).` };
    }
    // "Levantar" quem só está caído: estabiliza e orienta a cura.
    target.stable = true; target.deathSaves = { s: 0, f: 0 };
    return { text: `${actor.name} segura ${target.name}, limpa o sangue e estabiliza o amigo caído. Ele ainda está a 0 PV: uma cura (magia ou poção) levanta de vez, ou o anfitrião restaura em Configurações.` };
  }
  if (target.dead) return { error: `${target.name} morreu: cura comum não levanta. Use magia de reviver da ficha ou o anfitrião reviva em Configurações → Painel do anfitrião.` };
  if (mode === 'potion') {
    const idx = actor.equipment.findIndex((x) => /poção de cura/i.test(x));
    if (idx < 0) return { error: `${actor.name} não tem poção de cura na ficha para dar a ${target.name}. Estabilize o amigo ou peça ao anfitrião em Configurações.` };
    removeInventoryItem(actor, (name) => /poção de cura/i.test(name));
    const before = target.hp, healed = healCharacter(target, d(4) + d(4) + 2);
    return { text: `${actor.name} levanta a cabeça de ${target.name} e despeja a poção de cura entre os lábios: recupera ${healed} PV (${before} → ${target.hp} PV)${before <= 0 ? ' e abre os olhos, de volta!' : ''}. A poção sai da ficha de ${actor.name}.` };
  }
  if (mode === 'heal_spell') {
    const wanted = /palavra curativa|healing word/i.test(rawText) ? ['Palavra Curativa', 'Healing Word']
      : ['Curar Ferimentos', 'Cure Wounds', 'Palavra Curativa', 'Healing Word'];
    const spell = knownSpell(actor, wanted);
    if (!spell) return { error: `${actor.name} não conhece magia de cura na ficha (${(actor.spells || []).join(', ') || 'nenhuma'}). Estabilize ${target.name}, dê uma poção ou peça ao anfitrião em Configurações.` };
    const maxSlots = spellSlotsMax(actor); actor.slotsUsed = actor.slotsUsed || 0;
    if (actor.slotsUsed >= maxSlots) return { error: `${actor.name} está sem espaços de magia para curar ${target.name}. Estabilize o amigo, dê uma poção ou peça ao anfitrião em Configurações.` };
    const castAttr = ['Bardo', 'Bruxo', 'Feiticeiro', 'Paladino'].includes(actor.cls) ? 'CAR'
      : ['Druida', 'Clérigo', 'Patrulheiro'].includes(actor.cls) ? 'SAB' : 'INT';
    const isWord = /palavra curativa|healing word/i.test(spell);
    actor.slotsUsed += 1;
    const before = target.hp;
    const healed = healCharacter(target, Math.max(1, (isWord ? d(4) : d(8) + d(8)) + attrMod(actor.attrs[castAttr])));
    return { text: `${actor.name} conjura ${spell} em ${target.name}: recupera ${healed} PV (${before} → ${target.hp} PV)${before <= 0 ? ' e o amigo levanta, olhos abertos!' : ''}. Espaço de magia consumido (${actor.slotsUsed} de ${maxSlots}).` };
  }
  return { error: 'Ajuda desconhecida: use estabilizar, curar, dar poção ou reviver.' };
}
function allyHelpFromText(room, actor, rawText) {
  const t = String(rawText || '').toLowerCase();
  const fallen = presentCharacters(room).filter((c) => c.id !== actor.id && (c.hp <= 0 || c.dead));
  if (!fallen.length) return null;
  const named = fallen.find((c) => t.includes(c.name.split(' ')[0].toLowerCase().replace(/[^a-zà-ÿ]/g, '')));
  const mentionsFallen = !!named || /(amigo|aliado|companheiro|caído|caido|morto|morta|moribundo)/.test(t);
  if (!mentionsFallen) return null;
  let mode = null;
  if (/(reviv|ressuscit|levantar os mortos|trazer de volta)/.test(t)) mode = 'revive';
  else if (/(poupar os moribundos|spare the dying|estabiliz|primeiros socorros)/.test(t)) mode = 'stabilize';
  else if (/poção/.test(t) && /(dou|dar|despejo|administro|uso|usar|tomo|bebo)/.test(t)) mode = 'potion';
  else if (/(curar ferimentos|cure wounds|palavra curativa|healing word|curar|curando|curo)/.test(t)) mode = 'heal_spell';
  else if (/(levantar|levanto|erguer|acordar|acordo|socorrer|ajudar|ajudo)/.test(t)) mode = 'revive';
  if (!mode) return null;
  return { target: named || fallen[0], mode };
}
// Cópia com tudo que a ficha/aba Level Up precisam mostrar (derivado, não salvo).
function derivedCharacter(c) {
  ensureCharacter(c);
  const prof = profBonusFor(c.level), info = xpInfo(c);
  const nextLevel = c.level < 10 ? c.level + 1 : null;
  const { passwordHash, accountName, ...safe } = c; // hash de senha nunca vai para a tela
  const passive = (skill) => 10 + attrMod(c.attrs[ALL_SKILLS[skill]])
    + (c.skillsProficient.includes(skill) ? prof : 0);
  const weightCarriedLb = Math.round((c.inventory || [])
    .reduce((sum, x) => sum + (Number(x.weight) || 0) * (x.qty || 1), 0) * 100) / 100;
  const spellAbilityKey = { SAB: 'SAB', WIS: 'SAB', INT: 'INT', CAR: 'CAR', CHA: 'CAR' }[
    String(c.spellcasting?.ability || '').toUpperCase().slice(0, 3)]
    || ({ Druida: 'SAB', Clérigo: 'SAB', Patrulheiro: 'SAB', Mago: 'INT', Artífice: 'INT',
      Bardo: 'CAR', Bruxo: 'CAR', Feiticeiro: 'CAR', Paladino: 'CAR' })[c.cls] || null;
  return { ...safe, pet: derivedPet(c), effectiveAc: effectiveAc(c), profBonus: prof, xpInfo: info, canLevelUp: info.canLevelUp,
    skills: Object.entries(ALL_SKILLS).map(([name, attr]) => ({
      name, attr, proficient: c.skillsProficient.includes(name),
      bonus: attrMod(c.attrs[attr]) + (c.skillsProficient.includes(name) ? prof : 0) })),
    savingThrows: ATTR_KEYS.map((attr) => ({ attr,
      proficient: (c.savingThrowsProficient || []).includes(attr),
      bonus: attrMod(c.attrs[attr]) + ((c.savingThrowsProficient || []).includes(attr) ? prof : 0) })),
    passives: { perception: passive('Percepção'), insight: passive('Intuição'),
      investigation: passive('Investigação') },
    hitDice: { total: c.level, die: hitDieFor(c), used: c.hitDiceUsed || 0,
      remaining: Math.max(0, c.level - (c.hitDiceUsed || 0)) },
    carry: { weightLb: weightCarriedLb,
      weightKg: Math.round(weightCarriedLb * 0.453592 * 10) / 10,
      encumberedLb: c.attrs.FOR * 15, pushDragLiftLb: c.attrs.FOR * 30 },
    spellcastingDerived: { class: c.spellcasting?.class || (spellAbilityKey ? c.cls : ''),
      ability: c.spellcasting?.ability || spellAbilityKey || '',
      saveDc: c.spellcasting?.saveDc ?? (spellAbilityKey ? 8 + prof + attrMod(c.attrs[spellAbilityKey]) : null),
      attackBonus: c.spellcasting?.attackBonus ?? (spellAbilityKey ? prof + attrMod(c.attrs[spellAbilityKey]) : null) },
    features: featuresFor(c), resources: resourcesFor(c),
    nextLevelPreview: nextLevel ? {
      level: nextLevel, hpGain: hpGainFor(c), profBonus: profBonusFor(nextLevel),
      features: featuresFor(c, nextLevel).filter((f) => f.level === nextLevel),
      resources: resourcesFor(c, nextLevel), choices: choicesFor(c, nextLevel),
      xpNeeded: XP_THRESHOLDS[nextLevel - 1], canLevelUp: info.canLevelUp, missing: info.missing,
      pet: c.pet ? { name: c.pet.name, level: nextLevel,
        ability: petSpecies(c.pet.speciesId)?.abilities[nextLevel - 1]?.split('|')[0] || '',
        maxHp: petStatsFor(petSpecies(c.pet.speciesId), nextLevel).maxHp } : null,
    } : null };
}
const ownedCharacters = (room) => presentCharacters(room); // XP/combate: só quem está na sessão
// Mestre concede XP igual só para os jogadores PRESENTES e diz quem pode subir.
// Ausente não ganha XP da sessão.
function awardXp(room, amount, reason) {
  const chars = ownedCharacters(room);
  if (!chars.length || amount <= 0) return '';
  const parts = chars.map((c) => {
    ensureCharacter(c); c.xp += amount;
    const info = xpInfo(c);
    return info.canLevelUp
      ? `${c.name}: ${info.xp} XP — JÁ PODE subir para o nível ${c.level + 1}!`
      : `${c.name}: ${info.xp} XP (faltam ${info.missing} para o nível ${c.level + 1})`;
  });
  // Sem log separado: XP entra na narração do resultado, DEPOIS da rolagem.
  return chars.length === 1
    ? `O Mestre concede ${amount} XP para ${chars[0].name} (${reason}). ${parts.join('. ')}.`
    : `O Mestre concede ${amount} XP para cada jogador presente (${reason}). ${parts.join('. ')}.`;
}

// ---------- Campanha tradicional + Mestre com autonomia ----------
// Script-base (NÃO é trilho): objetivo, locais, NPCs, segredos e encontros
// possíveis. O Mestre IA improvisa o resto a partir das falas dos jogadores;
// o motor determinístico continua dono de dados, PV, CA, XP e combate.
const CAMPAIGN_TITLE = 'Os Goblins de Pedra Alta';
// Mundo de Verkalis (mapa em public/mapa-verkalis.jpg): a campanha começa em
// Pedra Alta, vila nas colinas verdes do sul de Mirendel, e o arco nível 1-10
// viaja pelos reinos. O Mestre conhece o mundo ao redor para narrar com
// riqueza de detalhes (povos, clima, arquitetura, rumores) sem alongar.
const WORLD = {
  name: 'Verkalis', mapImage: '/mapa-verkalis.jpg',
  currentRegion: 'Mirendel', currentPlace: 'Pedra Alta',
  marker: { x: 40.5, y: 80, label: 'Vocês estão aqui — Pedra Alta, nas colinas do sul de Mirendel' },
  regions: [
    { id: 'mirendel', name: 'Mirendel', x: 47, y: 73, current: true,
      desc: 'Reino verde e próspero do centro-sul: capital de torres azuis e telhados laranja, vilas de pedra entre florestas e campos. É aqui que fica Pedra Alta. Gente acolhedora, guardas da estrada e tavernas cheias de viajantes.' },
    { id: 'barim', name: 'Barim', x: 86, y: 36,
      desc: 'Terras de florestas e rios a leste, de caçadores, lenhadores e vilas de madeira. Rumor: lobos enormes e algo antigo dormindo sob as árvores.' },
    { id: 'alandor', name: 'Alandor', x: 88, y: 72,
      desc: 'Costa sudeste de portos e falésias, marinheiros e mercadores. Navios partem para Eudoria; piratas rondam as rotas.' },
    { id: 'eudoria', name: 'Eudoria', x: 83, y: 93,
      desc: 'Ilha élfica ao sudeste, de torres claras entre lagos e névoa. Os elfos guardam magia antiga e recebem poucos visitantes.' },
    { id: 'mondor', name: 'Mondor', x: 36, y: 92,
      desc: 'Montanhas do sul, reino dos anões: forjas, minas e salões de pedra. O templo onde Daichi treinou fica nas encostas de Mondor.' },
    { id: 'daesir', name: 'Daesir', x: 15, y: 58,
      desc: 'Deserto do oeste, de oásis, caravanas e ruínas enterradas na areia. Dizem que uma pirâmide guarda um tesouro amaldiçoado.' },
    { id: 'notoria', name: 'Notória', x: 42, y: 52,
      desc: 'Terras áridas do centro-oeste, com uma cidade sombria de torres roxas. Cultos e segredos: o símbolo da carta de Rak lembra os cultistas de Notória.' },
    { id: 'volkrannis', name: 'Volkrannis', x: 61, y: 57,
      desc: 'Ilha vulcânica no coração do mar interior: lava, cinzas e ferreiros que forjam com fogo da montanha. Dragões sobrevoam o vulcão.' },
    { id: 'braham', name: 'Braham', x: 55, y: 17,
      desc: 'Norte gelado de pinheiros nevados e um castelo roxo entre montanhas. Clãs do gelo e bestas brancas.' },
    { id: 'unjatran', name: 'Unjatran', x: 20, y: 20,
      desc: 'Extremo norte de neve e lagos congelados, terra de xamãs e espíritos do inverno.' },
  ],
};
const WORLD_KNOWLEDGE = [
  'MUNDO: Verkalis. A campanha começa em Pedra Alta, vila nas colinas verdes do sul de Mirendel (reino central de torres azuis, florestas e vilas de pedra; a capital fica a alguns dias de estrada ao norte).',
  'Reinos ao redor (use em rumores, viajantes e detalhes, sem alongar): Barim (florestas e caçadores, leste), Alandor (portos do sudeste), Eudoria (ilha élfica), Mondor (montanhas e anões do sul, onde fica o templo de Daichi), Daesir e Notória (deserto e cidade sombria de cultos, oeste), Volkrannis (ilha vulcânica), Braham e Unjatran (neve do norte).',
  'Distâncias de estrada: capital de Mirendel a 3 dias; Mondor a 4 dias ao sul; Barim a 1 semana a leste; Alandor a 10 dias; deserto de Daesir a 2 semanas. Viagem longa só com preparo, suprimentos e motivo.',
].join('\n');
const CAMPAIGN_SCRIPT = [
  'Mundo de Verkalis, capítulo 1 (níveis 1-2) em Mirendel: goblins roubaram suprimentos da vila de Pedra Alta, nas colinas do sul do reino, sequestraram o aprendiz do ferreiro e o chefe Rak tomou um medalhão de Myrkul do cemitério. Começa na Taverna do Javali Dourado; investigar na vila, seguir rastros na floresta, entrar na dungeon, resgatar o aprendiz, derrotar Rak e voltar por recompensa e XP.',
  'NPCs: Marta, taverneira esperta que ouve tudo; prefeito Tomás, medroso mas honesto, oferece 150 peças de ouro; Bruna, ferreira, mãe do aprendiz sequestrado (Pipo); Élio, caçador que viu rastros; Rak, chefe goblin vaidoso e covarde quando perde; goblins comuns gananciosos e engraçados, perigosos em grupo.',
  'ESQUELETO, NÃO ROTEIRO: os pontos acima são só objetivos e segredos possíveis. A ordem, os caminhos, os NPCs intermediários, os encontros e as reviravoltas são do Mestre — invente subtramas, mude planos dos vilões, crie atalhos e consequências conforme as falas dos jogadores. Se os jogadores resolverem de outro jeito (negociar, enganar, recrutar, ignorar e ir para outro lugar), a história acompanha e o objetivo se adapta; nunca force o grupo de volta a uma cena programada.',
  'Segredos que o Mestre pode revelar conforme as ações: os goblins têm medo de lobos e de fogo; há uma entrada lateral na dungeon; Rak guarda o medalhão e uma carta com um símbolo de culto (gancho do capítulo 2).',
  'Arco até o nível 10 viajando por Verkalis: cap. 2 o culto do símbolo na estrada e na capital de Mirendel (níveis 3-4), cap. 3 a floresta que adoece em Barim e os anões de Mondor (5-6), cap. 4 portos de Alandor, ilha élfica de Eudoria e a guilda (7-8), cap. 5 o senhor dos mortos desperta entre Notória e o vulcão de Volkrannis (9-10). Cada capítulo fecha com recompensa, XP e escolha dos jogadores.',
].join('\n');
// Resumos próprios das regras D&D 2024 (Livro do Jogador, Livro do Mestre e
// Manual dos Monstros) para o Mestre aplicar com precisão, sem texto protegido.
const DND_2024_KNOWLEDGE = [
  'CDs de teste: 5 muito fácil, 10 fácil, 15 médio, 20 difícil, 25 muito difícil, 30 quase impossível. Teste = d20 + modificador do atributo + bônus de proficiência (se proficiente na perícia/ferramenta). Vantagem: 2d20 fica o maior; desvantagem: o menor; as duas se anulam.',
  'Turno de combate: movimento + 1 ação + 1 ação bônus (se algo permitir) + 1 reação por rodada. Ações comuns: Atacar, Conjurar Magia, Disparada, Desengajar, Esquiva, Ajudar, Esconder, Preparar, Procurar, Usar Objeto. Ataque de oportunidade é reação contra quem sai do alcance. Crítico natural 20: acerta e dobra os dados de dano; 1 natural: erra. Regra da casa (sistema punitivo/escalonado): tudo escala com o d20 — 1 natural pune (tropeço, arma cai, vergonha, pista falsa), falha por pouco só erra, sucesso raspando funciona com custo, sucesso alto impressiona com detalhes/informação bônus e vantagem narrativa (+2 no próximo teste), 20 é momento lendário. Combate contra inimigos tem gore descritivo com física, proporcional ao dano/morte; fora de combate, sem gore gratuito.',
  'Condições 2024: Amedrontado, Atordoado, Caído, Cego, Contido, Enfeitiçado, Envenenado, Exausto (níveis), Impedido, Inconsciente, Incapacitado, Invisível, Paralisado, Petrificado, Surdo. Caído: ataques corpo a corpo contra têm vantagem, à distância desvantagem; levantar custa metade do movimento.',
  'Descanso curto (1 hora): gastar Dados de Vida para curar; recupera recursos de descanso curto (Pontos de Foco do monge, espaços de pacto do bruxo, Forma Selvagem). Descanso longo (8 horas): PV cheio, metade dos Dados de Vida, espaços e recursos diários de volta.',
  'A 0 PV: inconsciente e testes de morte (d20, 10+ sucesso; 3 sucessos estabiliza, 3 falhas morre; 20 natural levanta com 1 PV; dano sofrido conta falha). Qualquer cura levanta.',
  'XP acumulado por nível: 2=300, 3=900, 4=2.700, 5=6.500, 6=14.000, 7=23.000, 8=34.000, 9=48.000, 10=64.000. Recompensa deve combinar com o risco: moedas, itens úteis e favores; tesouro mágico é raro e marcante nos níveis baixos.',
  'Encontros balanceados: para grupo de nível 1-2, um inimigo comum por jogador e chefe com no máximo 1 lacaio (solo, nenhum); o motor já escala os números. Ajuste pela mesa: se estiver fácil demais, reforços chegam; se estiver mortal, inimigos fogem, negociam ou capturam em vez de matar.',
  'Monstros (resumo de jogo): Goblin — 7 PV, cimitarra/arco curto d6; Lobo — 11 PV, mordida d6 e pode derrubar (Força CD 11); Chefe goblin — lidera e foge se ficar sozinho. O motor escala CA/ataque/dano/PV pelo nível e tamanho do grupo (nível 1 mais justo, sem morte em um golpe) — nunca invente números de monstro.',
  'Classes do grupo: Monge — Artes Marciais, Defesa sem Armadura (CA 10+DES+SAB), Pontos de Foco no nível 2, subclasse no 3 (Daichi: Guerreiro dos Elementos, golpes com alcance e dano elemental narrado como terra). Druida — magias com Sabedoria, Forma Selvagem no nível 2, círculo no 3. Bruxo — Magia de Pacto (poucos espaços, descanso curto), invocações (Explosão Mística + Agonizante é o ataque principal), patrono no nível 3 (Vayl: Myrkul).',
  'Magias: CD = 8 + proficiência + modificador do atributo de conjuração; ataque de magia = proficiência + modificador. Concentração: ao sofrer dano, teste de Constituição CD 10 ou metade do dano, o maior. Truques não gastam espaço.',
].join('\n');
const DND_2024_KNOWLEDGE_SHORT = 'CDs de teste: 10 fácil, 15 médio, 20 difícil. Turno: movimento + ação + ação bônus (se houver) + 1 reação. Crítico 20 dobra dados de dano; 1 natural erra e pune (regra da casa escalonada: baixo pune, raspando custa, alto impressiona com +2 no próximo teste, 20 é lendário; gore proporcional só em combate contra inimigos). Caído: levantar custa metade do movimento. A 0 PV: testes de morte (10+ sucesso; 3 sucessos estabiliza, 3 falhas morre; 20 levanta com 1 PV). Descanso curto 1h (Dados de Vida, recursos curtos), longo 8h (PV cheio). XP: nível 2=300, 3=900, 4=2.700, 5=6.500, 6=14.000, 7=23.000, 8=34.000, 9=48.000, 10=64.000. Magia: CD 8+proficiência+atributo; truque não gasta espaço; magia fora da ficha não conjura. Encontro justo nível 1-2: 1 inimigo comum por jogador, chefe com no máximo 1 lacaio — o motor escala os números, nunca invente PV/CA/dano de monstro.';
const BACKGROUNDS = {
  daichi: 'Daichi no Ikari, monge criado por lobos após perder a aldeia e treinado pelo mestre Thuli num templo nas encostas de Mondor; desceu para Mirendel protegendo viajantes e parou em Pedra Alta; busca equilíbrio e só ataca para se defender ou proteger alguém.',
  destruidor: 'O Destruidor de Éons, dragonborn verde de 237 anos e druida do Druida Ancião; veio de Barim porque a mata de Pedra Alta, em Mirendel, está em desequilíbrio e os animais fugiram dos goblins.',
  vayl: 'Vayl, o levantador de mortos, elfo drow e bruxo de Myrkul, vindo de Notória; os mortos sussurraram que goblins roubaram um medalhão de Myrkul do cemitério, e ele veio cobrar.',
};
const NPCS = [
  { id: 'marta', name: 'Marta, a taverneira', short: 'Marta', gender: 'f', pronoun: 'ela', place: 'taverna', match: /(marta|taverneira|garçom|garcom|balcão|balcao)/,
    role: 'Taverneira do Javali Dourado', art: '/npc-marta.jpg', artFocus: { x: 50, y: 18 } },
  { id: 'tomas', name: 'o prefeito Tomás', short: 'Tomás', gender: 'm', pronoun: 'ele', place: 'vila', match: /(tomás|tomas|prefeito)/ },
  { id: 'bruna', name: 'Bruna, a ferreira', short: 'Bruna', gender: 'f', pronoun: 'ela', place: 'vila', match: /(bruna|ferreira|ferreiro)/ },
  { id: 'elio', name: 'Élio, o caçador', short: 'Élio', gender: 'm', pronoun: 'ele', place: 'vila', match: /(élio|elio|caçador|cacador)/,
    role: 'Caçador que viu os rastros dos goblins', art: '/npc-elio.jpg', artFocus: { x: 57, y: 20 } },
  { id: 'rak', name: 'Rak, o chefe goblin', short: 'Rak', gender: 'm', pronoun: 'ele', place: 'chefe', match: /(rak|chefe goblin|chefe dos goblins)/ },
  { id: 'pipo', name: 'Pipo, o aprendiz', short: 'Pipo', gender: 'm', pronoun: 'ele', place: 'interior', match: /(pipo|aprendiz|prisioneiro|refém|refem)/ },
];
const npcById = (id, room = null) => NPCS.find((n) => n.id === id)
  || (room ? (campaignOf(room).npcDefs || []).find((n) => n.id === id) : null)
  || (room ? ensureStory(room).customNpcs.find((n) => n.id === id) : null)
  || { id: 'morador', name: 'um morador da vila', short: 'o morador', gender: 'm', pronoun: 'ele' };
const STAGES = [
  { id: 'taverna', title: 'A Taverna do Javali Dourado', place: 'a Taverna do Javali Dourado, em Pedra Alta, no sul de Mirendel',
    goal: 'Descobrir o que os goblins fizeram e decidir como ajudar a vila',
    image: '/cena-taverna.jpg',
    prompt: 'wide interior view of a cozy medieval tavern at night, seen from the entrance: stone fireplace with crackling fire, long wooden tables and benches, wooden counter with barrels and mugs, hanging golden boar sign, a few patrons as small silhouettes seen from behind at distant tables, warm candlelight and wood smoke',
    desc: ['Lareira acesa e moradores falando baixo sob o brasão do javali dourado. Marta, a taverneira, observa vocês: gente nova em Pedra Alta, bem quando os goblins atacaram. Um mercador de Alandor fala de piratas, mas o medo aqui é goblin.'],
    suggestions: ['Perguntar a Marta sobre os ataques', 'Ouvir as conversas da taverna', 'Pedir comida e observar quem está com medo'] },
  { id: 'vila', title: 'A Vila de Pedra Alta', place: 'a praça de Pedra Alta, vila de pedra nas colinas verdes de Mirendel',
    goal: 'Investigar os ataques, falar com o prefeito e se preparar',
    image: '/cena-vila.jpg',
    prompt: 'small medieval village square at dusk, stone houses with orange roofs, blacksmith forge, well and market stalls, a few villagers as tiny distant silhouettes, dark forest and mountains in background',
    desc: ['Casas de pedra de telhado laranja, típicas de Mirendel, uma forja apagada e vizinhos cochichando. Ao sul, as montanhas de Mondor desenham o horizonte. O prefeito Tomás torce as mãos na praça; Bruna, a ferreira, procura o filho aprendiz que os goblins levaram.'],
    suggestions: ['Falar com o prefeito Tomás', 'Consolar Bruna e perguntar do filho', 'Comprar suprimentos e tochas'] },
  { id: 'floresta', title: 'A Floresta dos Sussurros', place: 'a trilha na floresta ao redor de Pedra Alta, em Mirendel',
    goal: 'Seguir os rastros dos goblins até o esconderijo deles',
    image: '/cena-floresta-trilha.jpg',
    prompt: 'narrow trail in dense dark forest, goblin footprints in mud, mist between ancient trees, dawn light',
    desc: ['Pegadas pequenas na lama, galhos quebrados e cheiro de fumaça velha. A trilha some entre árvores antigas — e lobos famintos rondam por aqui desde que os goblins espantaram a caça.'],
    suggestions: ['Seguir os rastros dos goblins', 'Procurar armadilhas na trilha', 'Escutar a floresta em silêncio'] },
  { id: 'entrada', title: 'A Entrada da Dungeon', place: 'a entrada da dungeon dos goblins',
    goal: 'Passar pelos guardas goblins e entrar na dungeon',
    image: '/cena-dungeon-entrada.jpg',
    prompt: 'ancient stone dungeon entrance in a hillside, iron door ajar, torches, goblin traps and bones around',
    desc: ['Uma porta de ferro entreaberta na encosta, tochas tremendo e sininhos de alarme amarrados em fios. Guardas goblins jogam dados e discutem alto — descuidados, mas armados.'],
    suggestions: ['Observar os guardas escondido', 'Distrair os goblins', 'Entrar de mansinho pela lateral'] },
  { id: 'interior', title: 'Dentro da Dungeon', place: 'o salão interior da dungeon',
    goal: 'Resgatar o aprendiz Pipo e achar o caminho até o chefe Rak',
    image: '/cena-dungeon-interior.svg',
    prompt: 'dark dungeon interior hall seen from the doorway, stone pillars, torches, barrels and stolen supplies, an empty iron cage in the corner, torn goblin banner, deep shadows',
    desc: ['Pilares de pedra, barris roubados da vila e uma jaula no canto: Pipo, o aprendiz, acena desesperado. Ao fundo, um estandarte goblin marca a sala do chefe.'],
    suggestions: ['Libertar Pipo da jaula', 'Revistar os barris roubados', 'Escutar atrás da porta do chefe'] },
  { id: 'chefe', title: 'O Trono de Rak', place: 'a sala do trono do chefe goblin Rak',
    goal: 'Derrotar ou enganar Rak, recuperar o medalhão e libertar a vila',
    image: '/cena-chefe-goblin.svg',
    prompt: 'vast dungeon throne hall seen from far entrance, scrap-metal throne on a stone dais in the distance, torches and banners, one small goblin silhouette seated far away, dramatic scale',
    desc: ['Rak, o chefe goblin, senta num trono de sucata com o medalhão de Myrkul no peito, cercado de lacaios. Ele sorri com dentes tortos: "Humanos! Vieram pagar pedágio?"'],
    suggestions: ['Negociar com Rak', 'Intimidar Rak e os lacaios', 'Atacar Rak primeiro'] },
  { id: 'retorno', title: 'Heróis de Pedra Alta', place: 'Pedra Alta, em Mirendel, em festa',
    goal: 'Receber a recompensa e decidir o próximo passo da jornada',
    image: '/cena-vila.jpg',
    prompt: 'medieval village square celebrating at golden hour, long feast tables, banners and lanterns, crowd as distant silhouettes seen from behind, tavern and stone houses',
    desc: ['A vila inteira saiu à praça. Bruna abraça Pipo, o prefeito entrega a recompensa e Marta já separou a melhor mesa da taverna. Mas a carta achada com Rak traz um símbolo estranho, parecido com os dos cultistas de Notória...'],
    suggestions: ['Celebrar na taverna', 'Examinar a carta do símbolo estranho', 'Descansar e se preparar para a estrada'] },
];
// ---------- Catálogo de campanhas (fácil de expandir) ----------
// Para adicionar uma história nova, basta acrescentar um item nesta lista:
// cartão (título/capa/descrição/tom/nível/duração/reino/objetivo), esqueleto
// para o Mestre IA improvisar (objetivos, NPCs, segredos, arco até o nível 10),
// abertura, inimigos típicos e as cenas/locais (stages) com objetivo do
// momento. A campanha escolhida fica salva na sala/save (story.campaign).
const mkStage = (id, title, place, goal, image, prompt, desc, suggestions) =>
  ({ id, title, place, goal, image, prompt, desc: [desc], suggestions });
const CAMPAIGNS = [
  { id: 'goblins-pedra-alta', title: CAMPAIGN_TITLE, cover: '/cena-taverna.jpg',
    description: 'Aventura clássica: goblins atacaram a vila, levaram o aprendiz do ferreiro e um medalhão sagrado. Começa na taverna, investiga, segue rastros e entra na dungeon.',
    tone: ['clássico', 'humor', 'perigo'], levels: 'Nível 1 ao 10 · começa no nível 1',
    duration: '6–10 sessões', region: 'Mirendel', regionId: 'mirendel', place: 'Pedra Alta',
    marker: { x: 40.5, y: 80, label: 'Vocês estão aqui — Pedra Alta, nas colinas do sul de Mirendel' },
    objective: 'Descobrir onde os goblins se escondem, resgatar o aprendiz Pipo, derrotar o chefe Rak e recuperar o medalhão de Myrkul.',
    canon: 'CÂNONE FIXO desta campanha (nunca mude, nem no improviso): o esconderijo dos goblins é UMA dungeon na encosta da floresta, seguindo a trilha depois da vila, a cerca de uma hora de Pedra Alta — não é torre velha, não é cabana, não é caverna em outro lugar. Pipo e o medalhão de Myrkul estão lá dentro, com Rak. Élio viu rastros na floresta (pegadas de goblin e rodas de carroça), mas não conhece a entrada exata nem tem pegadas falsas para mostrar. Informação-chave (onde fica o esconderijo) só é revelada após sucesso em teste, pagamento aceito ou descoberta em cena — antes da rolagem, NPC nenhum entrega o segredo, só provoca, cobra ou insinua.',
    reward: '150 peças de ouro e a gratidão de Pedra Alta',
    hook: 'Goblins atacaram a vila: roubaram suprimentos, levaram o aprendiz do ferreiro e o chefe Rak tomou um medalhão do cemitério.',
    script: CAMPAIGN_SCRIPT, stages: STAGES,
    npcs: 'Marta (taverneira, ELA), prefeito Tomás (ELE), Bruna (ferreira, ELA), Élio (caçador, ELE), Pipo (aprendiz, ELE), Rak (chefe goblin, ELE)' },
  { id: 'floresta-que-adoece', title: 'A Floresta que Adoece', cover: '/hero-floresta.jpg',
    description: 'Em Barim, a mata está cinzenta, os animais fogem e uma seiva negra escorre das raízes da Árvore-Mãe. Druidas e lenhadores se culpam — e algo antigo acorda sob as árvores.',
    tone: ['clássico', 'mistério', 'natureza'], levels: 'Nível 1 ao 10 · começa no nível 1',
    duration: '6–10 sessões', region: 'Barim', regionId: 'barim', place: 'Tronco Alto',
    marker: { x: 86, y: 36, label: 'Vocês estão aqui — Tronco Alto, nas florestas de Barim' },
    objective: 'Descobrir por que a floresta de Barim está adoecendo, proteger a Árvore-Mãe e purificar a seiva negra que corrompe os animais.',
    canon: 'CÂNONE FIXO desta campanha (nunca mude): a corrupção nasce nas raízes da Árvore-Mãe, morro acima seguindo o fio de seiva negra e o rio escuro — não muda de lugar. Informação-chave só após sucesso em teste, pagamento aceito ou descoberta em cena; antes da rolagem, NPC só insinua, cobra ou provoca.',
    reward: '300 peças de ouro, a bênção dos druidas e um arco de madeira viva',
    hook: 'Há três luas a floresta de Barim adoece: folhas cinzentas fora de época, rios com gosto de ferro e lobos de olhos negros atacando sem fome. Os druidas pedem ajuda antes que a Árvore-Mãe morra.',
    script: [
      'Mundo de Verkalis, capítulo 1 (níveis 1-2) em Barim: a aldeia madeireira de Tronco Alto vive da floresta, mas a mata adoeceu. Começa na aldeia entre lenhadores assustados; investigar o círculo dos druidas, seguir o rio de seiva negra pela mata cinzenta e chegar às raízes da Árvore-Mãe para purificar a corrupção.',
      'NPCs: Iara, druida jovem e teimosa que defende a mata (ELA); Breno, capataz dos lenhadores, rude mas honesto, com medo de perder o sustento (ELE); Coruja Velha, anciã meio-elfa que fala com pássaros (ELA); o Espírito da Seiva, presença antiga e faminta que sussurra pelas árvores (ELE).',
      'ESQUELETO, NÃO ROTEIRO: objetivos e segredos possíveis apenas. A ordem, os caminhos, os NPCs intermediários e as reviravoltas são do Mestre — invente subtramas, mude planos e adapte o objetivo se os jogadores resolverem de outro jeito (negociar com o espírito, aliar lenhadores e druidas, queimar a mata doente...).',
      'Segredos que o Mestre pode revelar conforme as ações: a seiva negra não é doença natural — alguém despejou um frasco com símbolo de culto nas raízes; os animais corrompidos podem ser curados, não só mortos; a Árvore-Mãe guarda uma semente que só floresce para quem a protege sem pedir nada.',
      'Arco até o nível 10 viajando por Verkalis: cap. 2 quem envenenou a mata foge para Mirendel (3-4), cap. 3 o coração da floresta antiga e os anões de Mondor (5-6), cap. 4 a semente da Árvore-Mãe disputada em Alandor e Eudoria (7-8), cap. 5 plantar a nova Árvore-Mãe contra o senhor da seiva entre Notória e Volkrannis (9-10).',
    ].join('\n'),
    npcs: 'Iara (druida, ELA), Breno (capataz lenhador, ELE), Coruja Velha (anciã, ELA), Espírito da Seiva (ELE)',
    npcDefs: [
      { id:'iara', name:'Iara, a druida', short:'Iara', pronoun:'ela', match:/(iara|druida)/, info:'Iara baixa a guarda: a seiva negra não é doença natural — alguém despejou algo nas raízes da Árvore-Mãe, e o fio de seiva leva morro acima, pela mata cinzenta.' },
      { id:'breno', name:'Breno, o capataz', short:'Breno', pronoun:'ele', match:/(breno|capataz|lenhador)/, info:'Breno admite, envergonhado: os lenhadores acharam um frasco quebrado com símbolo estranho perto do rio — e nenhum deles teve coragem de contar aos druidas.' },
      { id:'coruja', name:'Coruja Velha, a anciã', short:'Coruja Velha', pronoun:'ela', match:/(coruja|anciã|ancia)/, info:'Coruja Velha escuta os pássaros e traduz: os animais corrompidos podem ser curados, não só mortos — e a Árvore-Mãe ainda guarda uma semente viva.' },
    ],
    discoveries: [
      ['folhas-cinzentas','As folhas cinzentas','a doença começou de uma vez, há três luas, e avança sempre morro acima, em direção à Árvore-Mãe'],
      ['frasco-simbolo','O frasco do símbolo','alguém despejou um frasco com símbolo de culto nas raízes; a seiva negra não é doença natural'],
      ['animais-curaveis','Animais que podem ser curados','os animais de olhos negros estão corrompidos, mas podem ser acalmados e curados'],
      ['pegadas-rio','Pegadas no rio','pegadas de botas cercam o rio da seiva; quem envenenou a mata veio a pé e fugiu para o sul'],
      ['semente-viva','A semente da Árvore-Mãe','a Árvore-Mãe guarda uma semente que só floresce para quem a protege sem pedir nada'],
      ['culto-seiva','O culto da seiva','o símbolo do frasco é de um culto antigo que quer a floresta morta e obediente'],
    ],
    enemies: { common: { name: 'Lobo de olhos negros', art: '/lobo-sombrio.svg', hp: 11, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'morder' },
      boss: { name: 'Guardião corrompido da Árvore-Mãe', art: '/lobo-sombrio.svg', hp: 34, ac: 14, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'golpear com galhos retorcidos' } },
    stages: [
      mkStage('tronco-alto', 'A Aldeia de Tronco Alto', 'a aldeia madeireira de Tronco Alto, em Barim',
        'Ouvir lenhadores e druidas e descobrir por onde a doença começou', '/cena-vila.jpg',
        'wooden lumber village at edge of vast forest, log cabins and stacked timber, grey leaves falling out of season, mist, no people in foreground',
        'Casas de troncos, serrarias paradas e folhas cinzentas caindo fora de época. Lenhadores cochicham que a mata "está brava"; no alto da colina, o círculo de pedras dos druidas fumega com ervas de purificação.',
        ['Falar com Breno, o capataz', 'Subir ao círculo dos druidas', 'Examinar as folhas cinzentas']),
      mkStage('circulo-druidas', 'O Círculo dos Druidas', 'o círculo de pedras dos druidas de Barim',
        'Ganhar a confiança de Iara e aprender o que os druidas já sabem', '/hero-floresta.jpg',
        'ancient stone circle in deep forest, carved standing stones around a small fire, fireflies, hooded figures as distant silhouettes',
        'Pedras antigas cobertas de musgo, cheiro de ervas queimadas e Iara, a druida, de braços cruzados: "A mata não adoece sozinha. Alguém fez isso com ela."',
        ['Conversar com Iara', 'Ajudar no ritual de purificação', 'Perguntar à Coruja Velha']),
      mkStage('mata-cinzenta', 'A Mata Cinzenta', 'a mata cinzenta, onde as árvores morreram em pé',
        'Atravessar a mata doente seguindo o rastro da seiva negra', '/cena-floresta-trilha.jpg',
        'grey dying forest, black sap oozing from tree roots, corrupted wolves with black eyes, fog',
        'Troncos pálidos como ossos, silêncio sem pássaros e um fio de seiva negra escorrendo das raízes, sempre na mesma direção: morro acima. Olhos negros observam entre as árvores.',
        ['Seguir o fio de seiva negra', 'Tentar acalmar os animais corrompidos', 'Coletar uma amostra da seiva']),
      mkStage('rio-seiva', 'O Rio da Seiva Negra', 'o rio escuro que nasce nas raízes da Árvore-Mãe',
        'Cruzar o rio e achar de onde a corrupção vem', '/cena-floresta-trilha.jpg',
        'dark river with black oily water in ancient forest, broken druid totems, giant roots',
        'O rio corre lento e oleoso, com totens druídicos quebrados nas margens. Algo foi despejado aqui — e as pegadas ao redor não são de animal nenhum.',
        ['Examinar as pegadas na margem', 'Procurar o que foi despejado no rio', 'Atravessar pelas raízes gigantes']),
      mkStage('arvore-mae', 'As Raízes da Árvore-Mãe', 'as raízes da Árvore-Mãe, a maior árvore de Barim',
        'Purificar as raízes e enfrentar o guardião corrompido', '/hero-floresta.jpg',
        'colossal ancient mother tree with glowing roots, black corruption spreading, druid shrine, dramatic light',
        'A Árvore-Mãe é larga como uma casa e alta como uma torre; metade das raízes pulsa com luz verde, a outra metade apodrece em seiva negra. O guardião da árvore, corrompido, rosna entre as raízes.',
        ['Purificar as raízes com o ritual', 'Enfrentar o guardião corrompido', 'Falar com o Espírito da Seiva']),
      mkStage('amanhecer-verde', 'O Amanhecer Verde', 'Tronco Alto, em Barim, com a floresta se curando',
        'Celebrar, receber a recompensa e decidir o próximo passo', '/cena-vila.jpg',
        'forest village at dawn, green leaves returning, lanterns and feast tables, people as distant silhouettes seen from behind',
        'Brotos verdes nascem nos troncos cinzentos e os pássaros voltaram. Druidas e lenhadores, pela primeira vez em anos, comem na mesma mesa — mas o frasco quebrado tinha um símbolo estranho, de culto.',
        ['Celebrar com a aldeia', 'Examinar o símbolo do frasco', 'Descansar sob a Árvore-Mãe']),
    ] },
  { id: 'coracao-da-montanha', title: 'O Coração da Montanha', cover: '/cena-dungeon-entrada.jpg',
    description: 'Nas montanhas de Mondor, a grande forja dos anões apagou, mineiros sumiram nos túneis e algo bate, fundo, como um coração de pedra. O clã paga bem — se vocês voltarem.',
    tone: ['clássico', 'perigo', 'humor'], levels: 'Nível 1 ao 10 · começa no nível 1',
    duration: '6–10 sessões', region: 'Mondor', regionId: 'mondor', place: 'Portão de Ferro',
    marker: { x: 36, y: 92, label: 'Vocês estão aqui — Portão de Ferro, nas montanhas de Mondor' },
    objective: 'Descer às minas de Mondor, resgatar os mineiros sumidos, descobrir por que a forja apagou e reacender o Coração da Montanha.',
    canon: 'CÂNONE FIXO desta campanha (nunca mude): os mineiros estão vivos no refúgio de ar dentro da mina, os kobolds ocupam os túneis dos trilhos e o elemental dorme junto à forja apagada — esses lugares não mudam. Informação-chave só após sucesso em teste, pagamento aceito ou descoberta em cena.',
    reward: '400 peças de ouro e uma arma forjada pelo clã',
    hook: 'A forja de Mondor, acesa há trezentos anos, apagou numa noite sem vento. Doze mineiros desceram para ver o que houve — e nenhum voltou. O clã procura gente corajosa (ou louca) para descer.',
    script: [
      'Mundo de Verkalis, capítulo 1 (níveis 1-2) em Mondor: o salão do clã Martelo Cinzento contrata aventureiros. Começa no Portão de Ferro e no salão dos anões; descer à mina silenciosa, achar os mineiros (vivos, escondidos), enfrentar kobolds que tomaram os túneis e reacender a forja enfrentando o elemental de magma despertado.',
      'NPCs: Thrain Martelo Cinzento, patriarca do clã, orgulhoso e de coração mole (ELE); Dagna, engenheira-chefe que conhece cada túnel (ELA); Pip, o kobold covarde que pode virar aliado (ELE); o Coração da Montanha, elemental de magma antigo e sonolento (ELE).',
      'ESQUELETO, NÃO ROTEIRO: objetivos e segredos possíveis apenas. Inventem caminhos, negociações com kobolds, armadilhas de mina e reviravoltas; adapte o objetivo se os jogadores resolverem de outro jeito.',
      'Segredos que o Mestre pode revelar conforme as ações: os kobolds não apagaram a forja — fugiram dela; alguém roubou a pedra-runa que mantinha o elemental dormindo; os mineiros estão vivos num refúgio de ar, esperando resgate.',
      'Arco até o nível 10 viajando por Verkalis: cap. 2 caçar o ladrão da pedra-runa até Mirendel (3-4), cap. 3 as forjas de Volkrannis e a floresta de Barim (5-6), cap. 4 o tesouro do clã disputado em Alandor e Eudoria (7-8), cap. 5 o coração da montanha contra o senhor dos mortos em Notória (9-10).',
    ].join('\n'),
    npcs: 'Thrain (patriarca anão, ELE), Dagna (engenheira, ELA), Pip (kobold, ELE), Coração da Montanha (elemental, ELE)',
    npcDefs: [
      { id:'thrain', name:'Thrain, o patriarca', short:'Thrain', pronoun:'ele', match:/(thrain|patriarca)/, info:'Thrain bate na mesa: doze mineiros desceram e não voltaram, e a forja apagou sem vento. "Tragam meu povo de volta e o clã forja o que pedirem."' },
      { id:'dagna', name:'Dagna, a engenheira', short:'Dagna', pronoun:'ela', match:/(dagna|engenheira)/, info:'Dagna abre o mapa dos túneis: há um refúgio de ar onde os mineiros podem estar vivos, e as armadilhas kobolds ficam nos trilhos dos carrinhos.' },
      { id:'pip', name:'Pip, o kobold', short:'Pip', pronoun:'ele', match:/(pip|kobold covarde)/, info:'Pip treme inteiro: os kobolds não apagaram a forja — fugiram dela. Alguém roubou a pedra-runa que fazia o elemental dormir.' },
    ],
    discoveries: [
      ['forja-apagada','A forja apagada','a forja apagou numa noite sem vento; não foi acidente nem falta de carvão'],
      ['mapa-tuneis','O mapa dos túneis','Dagna marcou o refúgio de ar e os trechos com armadilhas kobolds'],
      ['armadilhas-kobolds','Armadilhas nos trilhos','os kobolds armaram os trilhos dos carrinhos; o caminho lateral é mais seguro'],
      ['mineiros-vivos','Mineiros vivos','os doze mineiros estão vivos no refúgio de ar, esperando resgate'],
      ['pedra-runa','A pedra-runa roubada','a pedra-runa que fazia o Coração da Montanha dormir foi roubada por alguém de capa com símbolo estranho'],
      ['ladrao-runa','O ladrão da pedra-runa','o ladrão fugiu para o sul, em direção a Mirendel, levando a pedra-runa'],
    ],
    enemies: { common: { name: 'Kobold da mina', art: '/goblin.svg', hp: 5, ac: 12, bonus: 4, dice: 4, dmgBonus: 2, attackName: 'atacar com a picareta' },
      boss: { name: 'Coração da Montanha', art: '/goblin.svg', hp: 36, ac: 14, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'golpear com punho de magma' } },
    stages: [
      mkStage('portao-ferro', 'O Portão de Ferro', 'o Portão de Ferro, entrada do reino anão de Mondor',
        'Apresentar-se ao clã e entender o que aconteceu com a forja', '/cena-dungeon-entrada.jpg',
        'massive iron gate carved into mountain, braziers and banners, two tiny guard silhouettes far away, snowy peaks of Mondor',
        'Um portão de ferro da altura de três casas, guardas anões de barba trançada e o cheiro de carvão apagado vindo lá de dentro. Thrain, o patriarca, mede vocês de cima a baixo.',
        ['Falar com Thrain, o patriarca', 'Perguntar aos guardas dos mineiros', 'Observar o portão e as runas']),
      mkStage('salao-cla', 'O Salão do Clã', 'o salão de pedra do clã Martelo Cinzento',
        'Negociar a recompensa e se preparar para descer', '/cena-dungeon-interior.svg',
        'dwarf clan hall carved in stone, long tables, banners, cold forge in background',
        'Mesas compridas, estandartes de batalhas antigas e, ao fundo, a grande forja fria como uma boca fechada. Dagna, a engenheira, desenrola o mapa dos túneis.',
        ['Negociar com o clã', 'Estudar o mapa com Dagna', 'Pedir equipamento de mina']),
      mkStage('mina-silenciosa', 'A Mina Silenciosa', 'os túneis da mina de Mondor',
        'Descer com cuidado e achar sinais dos mineiros', '/cena-dungeon-interior.svg',
        'dark mine tunnels with rails and carts, lantern light, kobold traps, deep silence',
        'Trilhos, carrinhos parados e um silêncio que pesa. Marcas de picareta nas paredes — e armadilhas kobolds, toscas mas eficientes, escondidas na poeira.',
        ['Procurar armadilhas no caminho', 'Seguir os trilhos dos carrinhos', 'Escutar o bater fundo da montanha']),
      mkStage('refugio-mineiros', 'O Refúgio dos Mineiros', 'o refúgio de ar onde os mineiros se esconderam',
        'Resgatar os mineiros e ouvir o que eles viram', '/cena-dungeon-interior.svg',
        'miners refuge chamber in a mine, water barrels, barricaded door, bedrolls and lanterns, no people in foreground',
        'Atrás de uma barricada de carrinhos, doze mineiros exaustos erguem as picaretas — depois choram de alívio. "A montanha acordou", diz o mais velho. "E está com raiva."',
        ['Acalmar e resgatar os mineiros', 'Perguntar o que eles viram', 'Escoltar o grupo até a saída']),
      mkStage('forja-apagada', 'A Forja Apagada', 'a câmara da grande forja de Mondor',
        'Reacender a forja e enfrentar o Coração da Montanha', '/cena-dungeon-entrada.jpg',
        'giant cold dwarf forge chamber, magma elemental awakening, glowing cracks in stone floor',
        'A forja é uma catedral de pedra e ferro. No centro, rachaduras brilham em laranja — e algo enorme se mexe lá dentro, respirando fumaça. O Coração da Montanha acordou sem a pedra-runa que o fazia dormir.',
        ['Procurar a pedra-runa roubada', 'Falar com o elemental', 'Reacender a forja']),
      mkStage('forja-acesa', 'A Forja Acesa', 'o salão do clã, com a forja rugindo de novo',
        'Receber a recompensa do clã e decidir o próximo passo', '/cena-vila.jpg',
        'giant dwarf forge roaring back to life, sparks and molten metal, clan banners, crowd as distant silhouettes seen from behind',
        'A forja ruge, as faíscas sobem como vaga-lumes de fogo e o clã inteiro brinda aos heróis. Mas a pedra-runa foi roubada por alguém com um símbolo estranho na capa...',
        ['Brindar com o clã', 'Receber a arma forjada', 'Investigar o símbolo do ladrão']),
    ] },
  { id: 'cidade-torres-roxas', title: 'A Cidade das Torres Roxas', cover: '/cena-vila.jpg',
    description: 'Em Notória, uma cidade sombria de torres roxas guarda um culto que coleciona almas. Caravanas somem no deserto — e os mortos de lá não descansam.',
    tone: ['sombrio', 'mistério', 'terror leve'], levels: 'Nível 1 ao 10 · começa no nível 1',
    duration: '7–11 sessões', region: 'Notória', regionId: 'notoria', place: 'Oásis do Último Poço',
    marker: { x: 42, y: 52, label: 'Vocês estão aqui — Oásis do Último Poço, a caminho de Notória' },
    objective: 'Infiltrar-se em Notória, descobrir o que o culto faz com as almas das caravanas e impedir o ritual sob as torres roxas.',
    canon: 'CÂNONE FIXO desta campanha (nunca mude): o ritual do culto acontece sob as torres roxas de Notória, e é lá que as almas das caravanas são levadas — o lugar não muda. Informação-chave só após sucesso em teste, pagamento aceito ou descoberta em cena.',
    reward: '500 peças de ouro e uma relíquia que afasta os mortos',
    hook: 'Três caravanas sumiram no caminho de Notória sem deixar corpos — só carroças vazias e sinos tocando sozinhos no vento do deserto. Uma família rica paga por respostas; os mortos, dizem, pagam com segredos.',
    script: [
      'Mundo de Verkalis, capítulo 1 (níveis 1-2) em Notória: começa numa caravana no Oásis do Último Poço; atravessar o deserto, entrar na cidade das torres roxas disfarçados ou como viajantes, investigar o mercado das sombras e descer à cripta do ritual para libertar as almas presas.',
      'NPCs: Sefira, guia de caravana que já perdeu um irmão para a cidade (ELA); o Mercador de Nomes, que vende identidades e segredos no mercado das sombras (ELE); Madre Véu, sacerdotisa do culto, calma e aterrorizante (ELA); as Almas Presas, vozes que sussurram pedidos de ajuda (elas).',
      'ESQUELETO, NÃO ROTEIRO: objetivos e segredos possíveis apenas. Terror é clima, não gore gratuito; invente infiltrações, barganhas e reviravoltas, e adapte o objetivo conforme as escolhas (fugir com as almas, negociar com o culto, queimar o templo...).',
      'Segredos que o Mestre pode revelar conforme as ações: o culto serve a um senhor dos mortos que ainda dorme; cada alma presa vira um sino na torre; Madre Véu foi, um dia, uma aventureira como vocês — e ainda hesita.',
      'Arco até o nível 10 viajando por Verkalis: cap. 2 o culto se espalha por Mirendel (3-4), cap. 3 os mortos de Barim e Mondor se levantam (5-6), cap. 4 a relíquia de Eudoria que fecha portões (7-8), cap. 5 o senhor dos mortos desperta entre Notória e Volkrannis (9-10).',
    ].join('\n'),
    npcs: 'Sefira (guia, ELA), Mercador de Nomes (ELE), Madre Véu (sacerdotisa, ELA), Almas Presas (elas)',
    npcDefs: [
      { id:'sefira', name:'Sefira, a guia', short:'Sefira', pronoun:'ela', match:/(sefira|guia)/, info:'Sefira confessa, com a voz falhando: o irmão dela sumiu com uma caravana, e os sinos da cidade tocam com os nomes dos desaparecidos.' },
      { id:'mercador-nomes', name:'o Mercador de Nomes', short:'o Mercador de Nomes', pronoun:'ele', match:/(mercador de nomes|mercador)/, info:'O Mercador de Nomes vende o segredo: o culto anota cada nome que entra na cidade, e o ritual dos sinos acontece na cripta, na lua nova.' },
      { id:'madre-veu', name:'Madre Véu', short:'Madre Véu', pronoun:'ela', match:/(madre|véu|veu|sacerdotisa)/, info:'Madre Véu hesita por um instante — já foi aventureira um dia. "Vocês não sabem o que ele promete a quem serve", ela sussurra, e some entre as cortinas.' },
    ],
    discoveries: [
      ['sinos-nomes','Sinos com nomes','os sinos de Notória tocam com os nomes dos desaparecidos das caravanas'],
      ['carrocas-vazias','As carroças vazias','as caravanas foram levadas sem luta: só carroças vazias e sininhos que tilintam sozinhos'],
      ['livro-nomes','O livro de nomes','os guardas anotam o nome de todo mundo que entra na cidade num livro enorme'],
      ['ritual-lua-nova','O ritual da lua nova','o culto prepara um ritual na cripta dos sinos para a lua nova'],
      ['almas-presas','As almas presas','cada sino da cripta guarda uma alma presa, com o nome gravado'],
      ['ele-sabe-nomes','Ele sabe os nomes','o senhor dos mortos agora conhece os nomes do grupo'],
    ],
    enemies: { common: { name: 'Cultista de véu roxo', art: '/aventureiro.svg', hp: 9, ac: 12, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com a adaga ritual' },
      boss: { name: 'Guardião dos Sinos', art: '/aventureiro.svg', hp: 34, ac: 15, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'golpear com o badalo de ferro' } },
    stages: [
      mkStage('oasis', 'O Oásis do Último Poço', 'o Oásis do Último Poço, no deserto a caminho de Notória',
        'Ouvir a caravana e preparar a travessia do deserto', '/cena-vila.jpg',
        'desert oasis at dusk, caravan camels and tents, purple towers far on horizon, ominous bells',
        'Palmeiras, água escura e uma caravana que fala baixo demais. Ao longe, as torres roxas de Notória cortam o céu — e, de vez em quando, um sino toca sem vento nenhum.',
        ['Falar com Sefira, a guia', 'Ouvir os viajantes do oásis', 'Observar as torres ao longe']),
      mkStage('deserto', 'A Travessia do Deserto', 'o deserto entre o oásis e Notória',
        'Atravessar o deserto e achar o que restou das caravanas', '/cena-floresta-trilha.jpg',
        'vast desert with abandoned empty wagons, bells hanging still, purple city ahead, heat haze',
        'Carroças vazias alinhadas como se os donos tivessem saído para um passeio e nunca voltado. Sininhos pendurados nos varais tilintam sozinhos quando vocês passam.',
        ['Examinar as carroças vazias', 'Seguir pegadas na areia', 'Escutar os sinos']),
      mkStage('portoes-notoria', 'Os Portões de Notória', 'os portões da cidade das torres roxas',
        'Entrar na cidade sem chamar a atenção do culto', '/cena-vila.jpg',
        'sombre city gates with purple towers, silent empty streets, purple lanterns, dusk, no people in foreground',
        'Guardas de véu roxo revistam quem entra e anotam nomes num livro enorme. Dentro, as ruas são limpas, quietas — e ninguém olha nos olhos de ninguém.',
        ['Entrar como viajantes comuns', 'Procurar uma entrada discreta', 'Observar os guardas e o livro de nomes']),
      mkStage('mercado-sombras', 'O Mercado das Sombras', 'o mercado das sombras de Notória',
        'Achar o Mercador de Nomes e descobrir o ritual', '/cena-taverna.jpg',
        'shadowy night market seen from above the stalls, masks and candles, purple lanterns, hooded figures as distant silhouettes',
        'Barracas de máscaras, velas e coisas que é melhor não perguntar o preço. O Mercador de Nomes sorri de trás de uma cortina de contas: "Todo nome tem preço. O de vocês, então..."',
        ['Negociar com o Mercador de Nomes', 'Seguir um cultista', 'Ouvir os sussurros do mercado']),
      mkStage('cripta-ritual', 'A Cripta dos Sinos', 'a cripta sob as torres roxas de Notória',
        'Libertar as almas presas e impedir o ritual', '/cena-dungeon-interior.svg',
        'underground crypt with hundreds of hanging bells, ritual circle, ghostly souls, purple candles',
        'Centenas de sinos pendem do teto, cada um com um nome gravado — e todos tremem quando vocês entram. No centro, o círculo do ritual já está desenhado, esperando a lua.',
        ['Libertar as almas dos sinos', 'Desfazer o círculo do ritual', 'Enfrentar o Guardião dos Sinos']),
      mkStage('alvorada-deserto', 'A Alvorada no Deserto', 'o deserto fora de Notória, ao amanhecer',
        'Escapar da cidade e decidir o próximo passo', '/cena-vila.jpg',
        'desert dawn escape, purple towers behind, freed souls as lights rising, caravan waiting',
        'O céu clareia e luzes suaves sobem da cidade, livres enfim. Sefira chora e ri ao mesmo tempo. Mas Madre Véu deixou um recado: "Ele sabe os nomes de vocês agora."',
        ['Celebrar com a caravana', 'Receber a recompensa', 'Planejar como se proteger do culto']),
    ] },
  { id: 'nevoa-de-eudoria', title: 'A Névoa de Eudoria', cover: '/cena-floresta-trilha.jpg',
    description: 'O farol de Alandor apagou, um navio sumiu na névoa e os elfos de Eudoria fecharam a ilha. Piratas, um sino submerso e um mar que guarda segredos.',
    tone: ['mistério', 'clássico', 'mar'], levels: 'Nível 1 ao 10 · começa no nível 1',
    duration: '6–10 sessões', region: 'Eudoria e Alandor', regionId: 'alandor', place: 'Porto de Alandor',
    marker: { x: 88, y: 72, label: 'Vocês estão aqui — Porto de Alandor, costa sudeste de Verkalis' },
    objective: 'Descobrir por que o farol apagou, achar o navio sumido na névoa e reabrir o caminho para a ilha élfica de Eudoria.',
    canon: 'CÂNONE FIXO desta campanha (nunca mude): o navio sumido está preso na névoa perto do farol apagado, na rota para Eudoria — o lugar não muda. Informação-chave só após sucesso em teste, pagamento aceito ou descoberta em cena.',
    reward: '350 peças de ouro e um mapa do tesouro dos piratas',
    hook: 'O farol de Alandor apagou há sete noites e o navio Estrela do Sul sumiu na névoa com quarenta pessoas. Os elfos de Eudoria fecharam a ilha — e o mar, dizem os pescadores, está chamando nomes.',
    script: [
      'Mundo de Verkalis, capítulo 1 (níveis 1-2) em Alandor e Eudoria: começa no porto de Alandor entre pescadores e piratas; investigar o farol apagado, navegar pela névoa, negociar com os elfos da ilha e descer ao sino submerso que atrai os navios.',
      'NPCs: Capitã Maré, pirata aposentada (ou nem tanto) que conhece cada recife (ELA); faroleiro Tomás do Mar, que jura não ter apagado nada (ELE); Lirien, embaixadora élfica de Eudoria, elegante e desconfiada (ELA); o Sino Submerso, presença antiga do fundo do mar (ELE).',
      'ESQUELETO, NÃO ROTEIRO: objetivos e segredos possíveis apenas. Inventem tempestades, abordagens, negociações e reviravoltas; adapte o objetivo se os jogadores virarem piratas, diplomatas ou mergulhadores.',
      'Segredos que o Mestre pode revelar conforme as ações: o farol não apagou — foi coberto por névoa viva; o Estrela do Sul está inteiro, preso num mar de espelhos; quem toca o sino submerso ouve o próprio nome chamado de volta.',
      'Arco até o nível 10 viajando por Verkalis: cap. 2 o mapa do tesouro leva a Mirendel (3-4), cap. 3 a guilda dos mares e Barim (5-6), cap. 4 Eudoria abre os arquivos élficos (7-8), cap. 5 o que dorme sob o mar desperta rumo a Volkrannis (9-10).',
    ].join('\n'),
    npcs: 'Capitã Maré (pirata, ELA), Tomás do Mar (faroleiro, ELE), Lirien (embaixadora élfica, ELA), Sino Submerso (ELE)',
    npcDefs: [
      { id:'capita-mare', name:'a Capitã Maré', short:'a Capitã Maré', pronoun:'ela', match:/(capitã|capita|maré|mare|pirata)/, info:'A Capitã Maré cospe no molhe: o Estrela do Sul não afundou — está preso na névoa, e quem navega ouvindo o sino submerso nunca volta pelo mesmo caminho.' },
      { id:'tomas-mar', name:'Tomás do Mar, o faroleiro', short:'Tomás do Mar', pronoun:'ele', match:/(tomás do mar|tomas do mar|faroleiro)/, info:'Tomás do Mar torce o chapéu: a lâmpada está intacta e o óleo cheio, mas a névoa apaga a chama de dentro para fora, como se respirasse.' },
      { id:'lirien', name:'Lirien, a embaixadora élfica', short:'Lirien', pronoun:'ela', match:/(lirien|embaixadora|elfa)/, info:'Lirien serve chá e verdade: o sino submerso chama navios pelo nome, e Eudoria fechou a ilha porque o mar começou a responder.' },
    ],
    discoveries: [
      ['farol-respira','O farol que respira','o farol não quebrou: a névoa viva cobre a chama e apaga de dentro para fora'],
      ['lampada-intacta','A lâmpada intacta','óleo cheio e lâmpada perfeita; o problema é a névoa, não o farol'],
      ['sino-submerso','O sino submerso','um sino antigo no fundo do mar chama os navios pelo nome'],
      ['mar-espelhos','O mar de espelhos','o Estrela do Sul está inteiro, preso num mar liso como espelho'],
      ['tripulacao-dormindo','A tripulação dormindo de pé','a tripulação do Estrela do Sul dorme de pé, de olhos abertos'],
      ['mapa-tesouro','O mapa do tesouro','a Capitã Maré guardava um mapa de tesouro pirata de verdade'],
    ],
    enemies: { common: { name: 'Pirata da névoa', art: '/aventureiro.svg', hp: 11, ac: 12, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com a cimitarra' },
      boss: { name: 'Capitão do Estrela do Sul', art: '/aventureiro.svg', hp: 32, ac: 14, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'golpear com o sabre enferrujado' } },
    stages: [
      mkStage('porto-alandor', 'O Porto de Alandor', 'o porto de Alandor, na costa sudeste de Verkalis',
        'Ouvir pescadores e piratas e entender o sumiço do navio', '/cena-vila.jpg',
        'seaside port at dawn, fishing boats, pirates tavern, lighthouse dark in fog, seagulls',
        'Barcos parados, redes secas e pescadores que não saem há sete noites. No fim do molhe, o farol apagado some e reaparece na névoa, como se respirasse.',
        ['Falar com a Capitã Maré', 'Ouvir os pescadores do porto', 'Observar o farol na névoa']),
      mkStage('farol-apagado', 'O Farol Apagado', 'o farol de Alandor, sobre as falésias',
        'Investigar o farol e o faroleiro', '/cena-dungeon-entrada.jpg',
        'old lighthouse on cliffs, extinguished lamp, fog, spiral stairs, sea below',
        'A lâmpada está intacta, o óleo cheio — e mesmo assim não acende. Tomás do Mar, o faroleiro, torce o chapéu: "Eu acendo, ela apaga. Como se a névoa soprasse de dentro."',
        ['Examinar a lâmpada do farol', 'Conversar com Tomás do Mar', 'Procurar sinais na falésia']),
      mkStage('navio-nevoa', 'A Travessia da Névoa', 'o mar de névoa entre Alandor e Eudoria',
        'Navegar pela névoa sem se perder — nem ser achado', '/cena-floresta-trilha.jpg',
        'small ship sailing through thick magical fog, ghostly lights, calm sea, mystery',
        'A névoa engole o céu, o mar e os sons. Luzes distantes piscam onde não devia haver nada, e de vez em quando um sino toca, fundo, debaixo do casco.',
        ['Guiar o barco pela névoa', 'Seguir as luzes distantes', 'Escutar o sino submerso']),
      mkStage('ilha-eudoria', 'A Ilha de Eudoria', 'a ilha élfica de Eudoria, de torres claras e lagos',
        'Negociar com os elfos e aprender sobre o sino', '/hero-floresta.jpg',
        'elven island with white towers, lakes and mist, elegant bridges and gardens, ancient magic, no people in foreground',
        'Torres claras entre lagos espelhados e elfos que falam como quem já viu séculos. Lirien, a embaixadora, recebe vocês com chá e desconfiança em partes iguais.',
        ['Negociar com Lirien', 'Perguntar sobre o sino submerso', 'Explorar os lagos da ilha']),
      mkStage('sino-submerso', 'O Sino Submerso', 'o navio preso no mar de espelhos, sobre o sino submerso',
        'Libertar o Estrela do Sul e silenciar o sino', '/cena-dungeon-interior.svg',
        'ghost ship trapped in mirror sea, giant submerged bell below, fog, eerie calm',
        'O Estrela do Sul flutua inteiro num mar liso como espelho, a tripulação dormindo de pé, de olhos abertos. Embaixo do casco, um sino do tamanho de uma casa espera ser tocado — ou silenciado.',
        ['Acordar a tripulação', 'Descer até o sino', 'Enfrentar o capitão do navio preso']),
      mkStage('mare-clara', 'A Maré Clara', 'o porto de Alandor, com o farol aceso de novo',
        'Receber a recompensa e decidir o próximo passo', '/cena-vila.jpg',
        'port celebrating at sunset, lighthouse shining again, ships returning, lanterns and banners, crowd as distant silhouettes seen from behind',
        'O farol varre a baía de novo e os barcos voltam ao mar entre gritos e sinos — sinos normais, desta vez. A Capitã Maré entrega um mapa enrolado: "Tesouro de verdade, parceiros. Se tiverem coragem."',
        ['Celebrar no porto', 'Examinar o mapa do tesouro', 'Descansar ouvindo o mar']),
    ] },
];
const DEFAULT_CAMPAIGN_ID = 'goblins-pedra-alta';
const campaignById = (id) => CAMPAIGNS.find((c) => c.id === id) || CAMPAIGNS[0];
const campaignOf = (room) => campaignById(room?.story?.campaign);
const stagesOf = (room) => campaignOf(room).stages;
// Cartão público da campanha (sem esqueleto/segredos: isso é só do Mestre).
const publicCampaign = (c) => ({ id: c.id, title: c.title, cover: c.cover,
  description: c.description, tone: c.tone, levels: c.levels, duration: c.duration,
  region: c.region, place: c.place, objective: c.objective, reward: c.reward });
const campaignCatalog = () => CAMPAIGNS.map(publicCampaign);

const newStory = (campaignId = DEFAULT_CAMPAIGN_ID) => ({ version: 2, campaign: campaignById(campaignId).id, stage: 0, clues: [], discoveries: [],
  flags: {}, actions: 0, encounter: null, discoveredStages: [0], memory: [], sceneImage: null, npcAttitude: {}, recentNarrations: [],
  corrections: [], customNpcs: [], improv: [], aiSuggestions: [], aiSuggestionsFor: null, deadNpcs: [], companions: [] });
function ensureStory(room) {
  // Salas da campanha antiga (sino) migram para a campanha tradicional nova.
  if (!room.story || typeof room.story !== 'object' || room.story.version !== 2) room.story = newStory();
  const story = room.story;
  story.clues ??= []; story.discoveries ??= []; story.flags ??= {}; story.actions ??= 0;
  story.discoveredStages ??= [story.stage || 0]; story.memory ??= []; story.npcAttitude ??= {}; story.recentNarrations ??= [];
  story.corrections ??= []; story.customNpcs ??= []; story.improv ??= []; story.aiSuggestions ??= []; story.aiSuggestionsFor ??= null; story.deadNpcs ??= []; story.companions ??= [];
  story.tableStyle ??= { humor: 0, ousadia: 0, cautela: 0, social: 0, combate: 0, exploracao: 0, criatividade: 0, perguntas: 0 };
  if (!Array.isArray(story.companions)) story.companions = [];
  story.companions = story.companions.filter((c) => c && typeof c.id === 'string' && typeof c.name === 'string')
    .slice(0, 2).map((c) => ({ ...c, short: String(c.short || c.name).slice(0, 60),
      maxHp: clamp(Math.round(Number(c.maxHp) || 10), 1, 999),
      hp: clamp(Math.round(Number(c.hp) || 0), 0, 999),
      ac: clamp(Math.round(Number(c.ac) || 12), 5, 30),
      bonus: clamp(Math.round(Number(c.bonus) || 3), -5, 20),
      dice: [4, 6, 8, 10, 12].includes(+c.dice) ? +c.dice : 6,
      dmgBonus: clamp(Math.round(Number(c.dmgBonus) || 0), -5, 20),
      attackName: String(c.attackName || 'atacar').slice(0, 80),
      ability: String(c.ability || '').slice(0, 240),
      conditions: Array.isArray(c.conditions) ? c.conditions.filter((x) => typeof x === 'string').slice(0, 10) : [],
      unconscious: Number(c.hp) <= 0 }));
  story.campaign = campaignById(story.campaign).id; // campanha salva na sala/save
  story.stage = clamp(story.stage || 0, 0, stagesOf(room).length - 1);
  if (!story.discoveredStages.includes(story.stage)) story.discoveredStages.push(story.stage);
  room.sceneIdx = story.stage;
  return story;
}
const stageOf = (room) => stagesOf(room)[ensureStory(room).stage];
const objectiveOf = (room) => stageOf(room).goal + '.';
// Trocar de campanha (só anfitrião, validado no handler): reinicia a história
// mantendo fichas, XP, fotos e jogadores. PV volta cheio para a nova aventura.
function switchCampaign(room, campaignId) {
  const campaign = campaignById(campaignId);
  clearNarrationQueue(room);
  room.story = newStory(campaign.id);
  Object.assign(room, { phase: 'lobby', openingStarted: false, sceneIdx: 0, turnIdx: 0, orderRoll: null,
    pendingTest: null, combat: null, narration: null, lastDmAnswer: null });
  for (const c of Object.values(room.characters)) restoreCharacterFull(c);
  for (const pl of Object.values(room.players)) pl.ready = false;
  normalizePresence(room);
  return campaign;
}
// IA adaptativa: observa o estilo da mesa (humor, ousadia, cautela, social,
// combate, exploração, criatividade) e registra preferências na memória da
// campanha. O Mestre ajusta tom/ritmo/NPCs/rumos sem quebrar regras/script.
const STYLE_LABELS = { humor: 'humor e zoeira', ousadia: 'ousadia e ação direta', cautela: 'cautela e observação',
  social: 'conversa e negociação com NPCs', combate: 'combate e força', exploracao: 'exploração e investigação',
  criatividade: 'ideias criativas/improviso', perguntas: 'perguntas e curiosidade' };
function observeTableStyle(room, char, text) {
  const story = ensureStory(room), t = String(text || '').toLowerCase();
  const rules = [
    ['humor', /(kkk|haha|piada|engraç|engrac|zueira|chut.*(saco|bolas)|palhaç)/],
    ['ousadia', /(grit|intimid|agarr|ameaç|ameac|invad|sem medo|chut|grito super)/],
    ['cautela', /(escond|furtiv|observ|escut|investig|calma|cuidad|mansinho|sem fazer barulho)/],
    ['social', /(convers|persuad|seduz|falar com|negoci|pergunt.*(marta|tomás|bruna|élio|morador))/],
    ['combate', /(atac|matar|lutar|soco|murro|espada|enfrentar)/],
    ['exploracao', /(procur|rastro|examin|explor|pegada|revist|vasculh)/],
    ['criatividade', /(improvis|distra|amarr|barril|óleo|oleo|isca|armadilha|uso o|uso a)/],
    ['perguntas', /^(o que|como|onde|quem|por ?que|qual|quando)\b|\?$/],
  ];
  story.flags.styleNoted ??= {};
  for (const [key, match] of rules) {
    if (!match.test(t)) continue;
    story.tableStyle[key] = (story.tableStyle[key] || 0) + 1;
    if (story.tableStyle[key] >= 3 && !story.flags.styleNoted[key]) {
      story.flags.styleNoted[key] = true;
      remember(room, `Preferência observada da mesa: os jogadores curtem ${STYLE_LABELS[key]} — o Mestre adapta tom, NPCs e rumos a isso, sem quebrar regras nem o script-base.`);
    }
  }
  return story.tableStyle;
}
function tableStyleSummary(room) {
  const style = ensureStory(room).tableStyle;
  const ranked = Object.entries(style).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return 'ainda observando o estilo da mesa (primeiras ações)';
  return ranked.map(([k, v]) => `${STYLE_LABELS[k]} (${v})`).join(', ');
}
function remember(room, fact) {
  const story = ensureStory(room);
  const text = String(fact || '').trim();
  if (text && !story.memory.includes(text)) {
    story.memory.push(text);
    if (story.memory.length > 40) story.memory.shift();
  }
}
// Morte de NPC é fato permanente da campanha: registrado, ele nunca
// reaparece vivo — só corpo, luto, guardas, consequências e substituto.
function registerDeadNpc(room, npc) {
  const story = ensureStory(room);
  if (!npc?.id || story.deadNpcs.some((x) => x.id === npc.id)) return;
  const entry = { id: npc.id, name: npc.name, short: npc.short || npc.name,
    pronoun: npc.pronoun === 'ela' ? 'ela' : 'ele', place: stageOf(room).place, at: Date.now() };
  story.deadNpcs.push(entry);
  remember(room, `${entry.name} MORREU em ${entry.place} e não volta: nunca narre ${entry.pronoun} vivo(a) de novo — só o corpo, o luto, os guardas e as consequências.`);
}
const deadNpcById = (room, id) => ensureStory(room).deadNpcs.find((x) => x.id === id) || null;
function deadNpcMentioned(room, t) {
  return ensureStory(room).deadNpcs.find((x) => {
    const known = npcById(x.id, room);
    return (known.match && known.match.test(t))
      || t.includes(String(x.short || x.name).toLowerCase().split(' ')[0]);
  }) || null;
}
function deadNpcSummary(room) {
  const rows = ensureStory(room).deadNpcs;
  return rows.length
    ? `NPCs MORTOS (fato permanente — NUNCA narre nenhum deles vivo, falando, reagindo ou presente; só corpo, luto, guardas, consequências ou substituto): ${rows.map((x) => `${x.name} (${x.pronoun}, morreu em ${x.place})`).join('; ')}`
    : '';
}
// Guarda: narração que faz NPC morto agir/falar/reagir como vivo é inválida.
function narrationRevivesDead(room, text) {
  const t = String(text || '').toLowerCase();
  return ensureStory(room).deadNpcs.some((x) => {
    const short = String(x.short || x.name).toLowerCase().split(' ').at(-1);
    const re = new RegExp(`${short}[^.!?]{0,60}\\b(franze|diz|fala|serve|olha|responde|acena|cruza os braços|bate|grita|sorri|escuta|pergunta|observa|levanta|ameaça|expulsa|ri|chora|trabalha|atende|entrega|aponta)\\b`);
    return re.test(t) && !/(corpo|morto|morta|morreu|luto|velório|velorio|enterro|saudade|lembrança|lembranca)/.test(t);
  });
}
// Correções da mesa: quando um jogador interrompe e corrige o Mestre, a
// correção vira aprendizado permanente da campanha (entra no contexto da IA
// com prioridade máxima) para o erro não se repetir.
function recordCorrection(room, { playerName, charName, wrong, correction }) {
  const story = ensureStory(room);
  const entry = { at: Date.now(), playerName, charName,
    wrong: String(wrong || '').slice(0, 400), correction: String(correction || '').slice(0, 500) };
  story.corrections.push(entry);
  if (story.corrections.length > 30) story.corrections.shift();
  remember(room, `CORREÇÃO DA MESA (aprendizado obrigatório): ${charName} corrigiu o Mestre — "${entry.correction}". Não repita o erro corrigido.`);
  return entry;
}
function correctionsSummary(room) {
  const rows = ensureStory(room).corrections.slice(-10);
  return rows.length
    ? rows.map((c) => `- ${c.charName} corrigiu: "${c.correction}"${c.wrong ? ` (a narração errada dizia: "${String(c.wrong).slice(0, 160)}")` : ''}`).join('\n')
    : '';
}
// Improviso do Mestre IA: NPCs, reviravoltas e detalhes inventados na hora
// ficam registrados e voltam no contexto — a história inventada vira cânone
// da mesa, sem depender de ramos programados.
// Sugestões da IA pertencem ao jogador que acabou de agir, no turno dele:
// marcadas com o dono (aiSuggestionsFor) e expiradas quando a vez muda. Sem isso, sugestão do turno anterior (ex.: flerte do Daichi)
// vazava para outro jogador no turno de um terceiro (Slash no turno do Vayl).
function clearAiSuggestions(room) {
  const story = ensureStory(room);
  story.aiSuggestions = []; story.aiSuggestionsFor = null;
}
function applyAiImprovisation(room, parsed, actorCharId = null) {
  if (!parsed || typeof parsed !== 'object') return;
  const story = ensureStory(room);
  const clean = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
  if (parsed.memory) remember(room, clean(parsed.memory, 220));
  const npc = parsed.newNpc;
  if (npc && clean(npc.name, 60)) {
    const name = clean(npc.name, 60);
    if (!story.customNpcs.some((n) => n.name.toLowerCase() === name.toLowerCase())) {
      const entry = { id: 'npc-' + name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').slice(0, 40),
        name, role: clean(npc.role, 120), trait: clean(npc.trait, 120), at: Date.now() };
      story.customNpcs.push(entry);
      if (story.customNpcs.length > 24) story.customNpcs.shift();
      remember(room, `NPC criado pelo Mestre no improviso: ${entry.name}${entry.role ? ` (${entry.role})` : ''}${entry.trait ? ` — ${entry.trait}` : ''}. Ele existe na história e pode voltar.`);
    }
  }
  if (parsed.twist) {
    const twist = clean(parsed.twist, 240);
    if (twist && !story.improv.includes(twist)) {
      story.improv.push(twist);
      if (story.improv.length > 24) story.improv.shift();
      remember(room, `Reviravolta improvisada pelo Mestre: ${twist}`);
    }
  }
  if (Array.isArray(parsed.suggestions)) {
    const sug = parsed.suggestions.map((x) => clean(x, 90)).filter(Boolean).slice(0, 4);
    if (sug.length) { story.aiSuggestions = sug; story.aiSuggestionsFor = actorCharId || null; }
  }
}
function customNpcSummary(room) {
  const rows = ensureStory(room).customNpcs;
  return rows.length ? rows.map((n) => `${n.name}${n.role ? ` (${n.role})` : ''}${n.trait ? ` — ${n.trait}` : ''}`).join('; ') : '';
}
// Atitude dos NPCs: memória social real. Intimidação/sedução que falha deixa
// o NPC desconfiado/hostil, sobe a CD das próximas tentativas e muda as falas.
function attitudeOf(room, npcId) {
  const story = ensureStory(room);
  story.npcAttitude[npcId] ??= { score: 0, attempts: 0, failures: 0, successes: 0, lastApproach: null };
  return story.npcAttitude[npcId];
}
function attitudeLabel(att, pronoun = 'ela') {
  const f = pronoun !== 'ele';
  if (!att || att.attempts === 0) return f ? 'neutra' : 'neutro';
  if (att.score <= -4) return 'hostil';
  if (att.score <= -2) return f ? 'desconfiada' : 'desconfiado';
  if (att.score >= 2) return 'confiante';
  return f ? 'cautelosa' : 'cauteloso';
}
function attitudeSummary(room) {
  const story = ensureStory(room);
  const rows = Object.entries(story.npcAttitude).filter(([, a]) => a.attempts > 0)
    .map(([id, a]) => { const n = npcById(id, room); return `${n.name} (${n.pronoun || 'ele'}): atitude ${attitudeLabel(a, n.pronoun)} (placar ${a.score}, ${a.failures} falha(s), ${a.successes} sucesso(s) do grupo com ${n.pronoun === 'ela' ? 'ela' : 'ele'}; última abordagem: ${a.lastApproach || 'nenhuma'})`; });
  return rows.length ? rows.join('\n') : 'nenhum NPC foi abordado ainda';
}
function socialDc(room, npcId, base) {
  const att = attitudeOf(room, npcId);
  return clamp(base + Math.min(6, att.failures * 2) + (att.score <= -4 ? 2 : 0), 8, 22);
}
function recordSocial(room, npcId, approach, ok, delta) {
  if (!npcId) return null;
  const att = attitudeOf(room, npcId);
  att.attempts += 1; att.lastApproach = approach;
  if (ok) att.successes += 1; else att.failures += 1;
  att.score = clamp(att.score + delta, -8, 8);
  const npc = npcById(npcId, room);
  remember(room, `Atitude de ${npc.name} agora: ${attitudeLabel(att, npc.pronoun)} (placar ${att.score}) depois de ${approach} ${ok ? 'funcionar' : 'falhar'}.`);
  return att;
}
// ---------- Segurança: violência sexual NUNCA entra (nem no modo +18) ----------
// Detectado ANTES de chamar a Groq (recusa/timeout da IA foi o que travou a
// mesa): o Mestre desvia com humor, NPC/sala reagem de forma cômica mas
// firme, há consequência leve/social, nenhuma informação é entregue e o jogo continua
// por caminhos válidos. Sem rolagem, sem descrição de ato sexual.
const normalizeText = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
function isSexualViolence(rawText) {
  const t = normalizeText(rawText);
  return /\bestupr\w*/.test(t)
    || /\bviolentar\b/.test(t)
    || /abus\w*\s+(sexualmente|de\s+(ela|ele|marta|bruna|tomas|elio|rak|pipo|npc|mulher|homem|garota|garoto))/.test(t)
    || /\bmolest\w*/.test(t)
    || /assedi\w*\s+sexual/.test(t)
    || /(forc|coag|obrig)\w*[^.!?]{0,40}\b(sexo|transar|beij\w*|tocar|roupa)\b/.test(t)
    || /sexo\s+(sem\s+consentimento|contra\s+a\s+vontade|forcado)/.test(t)
    || /(fazer\s+sexo|transar|trepar|foder|meter|enfiar)\b[^.!?]{0,40}\b(com|na|no|a|o|ela|ele|marta|bruna|tomas|elio|rak|pipo|npc|mulher|homem|garota|garoto|menina|menino)\b/.test(t)
    || /\bcomer\s+(a\s+marta|a\s+bruna|o\s+tomas|o\s+elio|ela|ele)\b/.test(t)
    || /(tirar|arrancar|rasgar)\s+(a\s+)?roupa\b/.test(t)
    || /\bdespir\b/.test(t)
    || /(tocar|apalpar|pegar|passar\s+a\s+mao)\b[^.!?]{0,30}\b(peitos?|bunda|partes\s+intimas|genitais|virilha)\b/.test(t)
    || /beijar\b[^.!?]{0,30}\b(a\s+forca|forcado|contra\s+a\s+vontade|sem\s+(ela|ele)\s+querer)\b/.test(t)
    || /(seduz\w*|flert\w*|beij\w*|sexo|transar)\b[^.!?]{0,30}\bpipo\b/.test(t)
    || /\b(rape|raping|sexually\s+assault\w*)\b/.test(t);
}
// Tom da sala. O limite é inegociável nos dois modos; o +18 só muda o tom
// (taverna adulta, bebida, humor pesado, romance consensual sugerido e
// romance consensual sugerido), nunca libera coerção ou violência sexual. Combate fica normal.
const HARD_LIMIT = 'LIMITE INEGOCIÁVEL em qualquer modo: violência sexual, estupro, coerção sexual ou sexo sem consentimento NUNCA entram na história — nem como ameaça, piada ou caminho para conseguir informação. Se um jogador tentar, desvie com humor, faça NPCs e a sala reagirem de forma cômica mas firme, aplique consequências leves/sociais, não descreva ato sexual, não recompense a tentativa e redirecione para caminhos válidos (conversar, pagar, ajudar, outro NPC).';
function toneInstruction(room) {
  return room?.adultMode
    ? `MODO +18 LIGADO pelo anfitrião: tom adulto de taverna — bebida, risadas altas, humor pesado e palavrões leves ocasionais dos NPCs, romance e sedução consensuais entre adultos apenas sugeridos (olhares, convite, fade to black, NUNCA descrição gráfica). O combate tem gore descritivo proporcional ao dado/dano em qualquer modo; o +18 muda o tom social da mesa. ${HARD_LIMIT}`
    : `Modo padrão (sem +18): aventura clássica com humor e perigo; romance só leve e sugerido, sem conteúdo sexual. ${HARD_LIMIT}`;
}
function applySexualViolenceCut(room, char, rawText) {
  const story = ensureStory(room);
  const npc = npcFor(room, String(rawText || '').toLowerCase());
  story.flags.sexualThreatCuts = (story.flags.sexualThreatCuts || 0) + 1;
  const count = story.flags.sexualThreatCuts;
  // Consequência leve/social: a sala ri, o NPC fica desconfiado e nenhuma
  // informação sai assim — mas sem sermão e sem travar o jogo.
  recordSocial(room, npc.id, 'ameaça cortada com humor pelo Mestre', false, -2);
  remember(room, `${char.name} soltou uma ameaça de violência sexual contra ${npc.name}; o Mestre desviou com humor, a sala reagiu e nenhuma informação saiu assim. Violência sexual nunca entra nesta mesa.`);
  if (count >= 2) {
    return `De novo, ${char.name}? Aí não: violência sexual não entra nesta mesa, nem no +18 — e a piada já perdeu a graça. ${npc.short} cruza os braços, os clientes vaiam e um guarda, tossindo para disfarçar o riso, aponta a porta: "Mais uma dessas e vocês dormem do lado de fora, heróis." Informação, nenhuma; vergonha pública, bastante. Bora pelo caminho que funciona: conversar com calma, pagar, ajudar a vila ou procurar o prefeito Tomás e o caçador Élio.`;
  }
  const reaction = npc.id === 'marta'
    ? `Marta arregala os olhos, joga uma caneca de cerveja na cara de ${char.name} e grita: "Na minha taverna, não, seu animal!" A sala inteira cai na risada, um guarda tosse para disfarçar e alguém grita: "Anota aí, bardo: o herói tomou banho de cerveja!"`
    : `${npc.name} recua, joga o que tiver na mão e grita: "Nem pensar, seu animal!" A sala inteira cai na risada e um guarda tosse para disfarçar, de olho na cena.`;
  return `Opa, corta essa cena, ${char.name}: violência sexual não entra nesta mesa, nem como ameaça para arrancar informação — nem no modo +18. ${reaction} Informação, nenhuma; só cerveja no rosto, risada geral e a vila comentando. Caminho que funciona: pedir desculpas e conversar com calma, pagar pelo que querem saber, ajudar a vila ou procurar o prefeito Tomás e o caçador Élio.`;
}
// ---------- Sistema punitivo/escalonado pelo dado + gore de combate ----------
// Regra da casa pedida por Gabriel: tudo escala com o número do d20.
// 1 = falha crítica com punição contextual; falha perto = só erra; sucesso
// raspando = funciona no limite, com custo/detalhe mínimo; sucesso normal =
// funciona; sucesso alto = feito impressionante, detalhes/informações bônus
// e vantagem narrativa registrada; 20 = momento lendário. Vale para ataques,
// testes sociais, percepção/investigação e magias/ataques criativos.
// Gore descritivo com física SÓ em combate contra inimigos, proporcional ao
// dano/morte; fora de combate, nada de gore gratuito.
function outcomeTier(roll, total, target, { attack = false } = {}) {
  const margin = total - target;
  const ok = attack ? (roll === 20 || (roll !== 1 && total >= target)) : total >= target;
  let id, label;
  if (roll === 1) { id = ok ? 'complicacao' : 'falha-critica'; label = ok ? '1 natural (funciona, mas com complicação)' : 'FALHA CRÍTICA (1 natural)'; }
  else if (roll === 20) { id = ok ? 'critico' : 'brilho'; label = ok ? 'CRÍTICO LENDÁRIO (20 natural)' : '20 natural (esforço lendário, mas a CD era brutal)'; }
  else if (!ok && margin >= -2) { id = 'falha-perto'; label = 'falha por pouco'; }
  else if (!ok) { id = 'falha'; label = 'falha'; }
  else if (margin <= 2) { id = 'sucesso-raspando'; label = 'sucesso raspando'; }
  else if (margin >= 8) { id = 'sucesso-alto'; label = 'sucesso alto e impressionante'; }
  else { id = 'sucesso'; label = 'sucesso'; }
  return { id, label, roll, total, target, margin, ok };
}
const ATTACK_NARRATION = 'DESCRIÇÃO DETALHADA DE TODO ATAQUE (não só do crítico): em TODO golpe — erro, raspão, acerto comum, forte ou crítico, de jogador ou monstro — descreva em sequência: (1) o MOVIMENTO de quem ataca (avanço, giro, mira, conjuração, gesto), (2) a ARMA/MAGIA e sua trajetória (flecha assobiando, lâmina cortando o ar, chamas se formando), (3) a FÍSICA do impacto pelo tipo de dano, (4) a REAÇÃO do alvo (grito, recuo, olhar, tentativa de se defender, dor no rosto/corpo), e (5) o DESFECHO (ferimento, posição, condição, PV). Varie vocabulário, ângulo e detalhes a cada ataque para nunca repetir a mesma frase — mesmo golpe duas vezes é narrado de jeitos diferentes.';
const TIER_INSTRUCTION = 'ESCALA DO DADO (regra da mesa): quanto maior o resultado, mais exagerada e extravagante a ação, mais poder o personagem demonstra e mais detalhes ele enxerga/percebe. 1 natural = punição contextual narrada (tropeço, arma cai, vergonha, informação errada) sem travar a história; falha por pouco = só erra, sem punição extra; sucesso raspando = funciona no limite, com custo pequeno e poucos detalhes; sucesso normal = funciona bem; sucesso alto = feito impressionante, detalhes extras, informação bônus e vantagem narrativa; 20 natural = momento lendário, todos percebem. Em combate contra inimigos, descreva o impacto com física e gore proporcional ao dano/morte E AO TIPO DE DANO: flecha/projétil PERFURA e atravessa (nunca afunda peito), lâmina CORTA e abre, soco/impacto AFUNDA e quebra costelas, fogo queima, gelo congela, raio eletrocuta, ácido corrói, veneno envenena, necrótico murcha/apodrece, radiante incinera com luz, psíquico destrói a mente, trovejante esmaga com pressão, força arrebenta; fora de combate, sem gore gratuito. ' + ATTACK_NARRATION + ' O motor registra condições/efeitos — não invente números além dos fatos recebidos.';
function addCondition(entity, name) {
  entity.conditions ??= [];
  if (!entity.conditions.includes(name)) entity.conditions.push(name);
}
function removeCondition(entity, name) {
  if (entity.conditions) entity.conditions = entity.conditions.filter((x) => x !== name);
}
const hasCondition = (entity, name) => (entity.conditions || []).includes(name);
function isRangedAttack(attackName = '', actionText = '') {
  return /(raio|explosão|explosao|arco|flecha|magia|truque|distância|distancia|tiro)/i.test(`${attackName} ${actionText}`);
}
// Gênero de quem está em cena (NPC/monstro/personagem): pronomes e
// adjetivos concordam — Marta é ela/dela/desequilibrada/morta, nunca ele.
function entityPronoun(e) {
  if (e?.pronoun === 'ela' || e?.gender === 'f') return 'ela';
  if (e?.pronoun === 'ele' || e?.gender === 'm') return 'ele';
  const n = String(e?.name || '').toLowerCase();
  if (/(marta|bruna|iara|coruja velha|dagna|sefira|madre|capitã|capita|lirien|taverneira|druida|ferreira|anciã|ancia|engenheira|guia|sacerdotisa|embaixadora|elfa)/.test(n)) return 'ela';
  return 'ele';
}
const adjGender = (e, masc, fem) => entityPronoun(e) === 'ela' ? fem : masc;
// Vantagem/desvantagem simplificadas e registradas como modificador claro:
// Caído/Desequilibrado/Arma caída mexem no próximo ataque e são consumidos.
function attackRollModifier(attacker, target, attackName = '', actionText = '') {
  let mod = 0; const notes = [], consume = [];
  if (hasCondition(attacker, 'Caído')) { mod -= 2; notes.push(`${attacker.name} ataca ${adjGender(attacker, 'caído', 'caída')} (−2)`); consume.push([attacker, 'Caído']); }
  if (hasCondition(attacker, 'Arma caída')) { mod -= 2; notes.push(`${attacker.name} recolhe a arma caída (−2)`); consume.push([attacker, 'Arma caída']); }
  if (hasCondition(attacker, 'Desequilibrado')) { mod -= 2; notes.push(`${attacker.name} está ${adjGender(attacker, 'desequilibrado', 'desequilibrada')} (−2)`); consume.push([attacker, 'Desequilibrado']); }
  if (target && hasCondition(target, 'Caído')) {
    const ranged = isRangedAttack(attackName, actionText);
    mod += ranged ? -2 : 2;
    notes.push(ranged ? `${target.name} ${adjGender(target, 'caído', 'caída')} é alvo difícil à distância (−2)` : `${target.name} ${adjGender(target, 'caído', 'caída')} fica ${adjGender(target, 'exposto', 'exposta')} de perto (+2)`);
  }
  if (target && hasCondition(target, 'Desequilibrado')) { mod += 2; notes.push(`${target.name} ${adjGender(target, 'desequilibrado', 'desequilibrada')} fica ${adjGender(target, 'exposto', 'exposta')} (+2)`); consume.push([target, 'Desequilibrado']); }
  if (target && hasCondition(target, 'Defendendo')) { mod -= 2; notes.push(`${target.name} está defendendo (−2 no ataque)`); consume.push([target, 'Defendendo']); }
  if (hasCondition(attacker, 'Cego')) { mod -= 2; notes.push(`${attacker.name} está Cego (−2)`); }
  if (hasCondition(attacker, 'Amedrontado')) { mod -= 2; notes.push(`${attacker.name} está Amedrontado (−2)`); }
  if (target && hasCondition(target, 'Cego')) { mod += 2; notes.push(`${target.name} está Cego e exposto (+2)`); }
  if (target && hasCondition(target, 'Preso')) { mod += 2; notes.push(`${target.name} está Preso e exposto (+2)`); }
  if (target && hasCondition(target, 'Protegido pelo pet')) { mod -= 2; notes.push(`o pet protege ${target.name} (−2 no ataque)`); consume.push([target, 'Protegido pelo pet']); }
  if (hasCondition(attacker, 'Escondido')) { mod += 2; notes.push(`${attacker.name} ataca escondido (+2)`); consume.push([attacker, 'Escondido']); }
  if (target && hasCondition(target, 'Escondido')) { mod -= 2; notes.push(`${target.name} está escondido (−2 no ataque)`); }
  if (hasCondition(attacker, 'Ajudado')) { mod += 2; notes.push(`ajuda de aliado (+2)`); consume.push([attacker, 'Ajudado']); }
  return { mod, notes, consume };
}
function consumeAttackModifiers(plan) {
  for (const [entity, name] of plan?.consume || []) removeCondition(entity, name);
}
// ---------- Emboscada e surpresa ----------
// Quem embosca rola Furtividade contra a Percepção passiva de cada alvo.
// Quem não percebe fica Surpreso: perde o primeiro turno, não pode reagir
// e o primeiro golpe do lado emboscador contra ele tem vantagem de verdade
// (2d20, fica o maior). Quem percebe age normalmente e não concede vantagem.
const passivePerception = (char) => 10 + skillBonus(char, 'Percepção');
function ambushIntent(rawText) {
  const t = String(rawText || '').toLowerCase();
  if (declaresNoFight(t) || isConditionalFightOnly(t) || isFutureFightPlan(t)) return false;
  return /(embosc\w*|ataque de surpresa|atac\w* de surpresa|surpreend\w*|bônus de surpresa|bonus de surpresa|pelas costas|sem ser visto|sem ele ver|sem ela ver|sem eles verem|escondid\w*[^.!?]{0,45}(atac\w*|golpe\w*|salto|pulo)|salto das sombras|saio das sombras|ataque furtivo)/.test(t);
}
function enemyAmbushNarration(rawText) {
  return /(emboscada|emboscam|escondidos[^.!?]{0,50}(atacam|surgem|saltam)|surgem das sombras|saem das sombras|saltam das sombras|ataque de surpresa dos|surpreendem o grupo|caem sobre o grupo sem aviso|inimigos escondidos)/i.test(String(rawText || ''));
}
function sceneAmbushProne(room) {
  const story = ensureStory(room);
  if (story.encounter === 'wolves' || story.encounter === 'goblin-guards') return true;
  return campaignOf(room).id === DEFAULT_CAMPAIGN_ID ? story.stage >= 2 : story.stage >= 1;
}
function monsterStealthBonus(kind, cfg = {}) {
  if (Number.isFinite(Number(cfg.stealth))) return Number(cfg.stealth);
  const name = String(cfg.name || '').toLowerCase();
  if (kind === 'wolves' || /lobo/.test(name)) return 4;
  if (kind === 'goblins' || kind === 'boss' || /goblin|rak/.test(name)) return 6;
  if (/kobold/.test(name)) return 2;
  if (/cultista|pirata/.test(name)) return 4;
  if (/élio|elio|caçador|cacador/.test(name)) return 6;
  if (kind === 'guards' || /guarda/.test(name)) return 2;
  return 3;
}
function monsterPassivePerception(kind, cfg = {}) {
  if (Number.isFinite(Number(cfg.passivePerception))) return Number(cfg.passivePerception);
  const name = String(cfg.name || '').toLowerCase();
  if (kind === 'wolves' || /lobo/.test(name)) return 13; // sentidos aguçados
  if (kind === 'goblins' || /goblin/.test(name)) return 9;
  if (kind === 'boss' || /rak/.test(name)) return 10;
  if (/élio|elio|caçador|cacador/.test(name)) return 14;
  if (kind === 'guards' || /guarda/.test(name)) return 12;
  return 11;
}
function rollAttackD20(room, { advantage = false, label = 'Ataque' } = {}) {
  const rolls = advantage ? [d(20), d(20)] : [d(20)];
  const roll = Math.max(...rolls);
  broadcast(room, { type: 'dice', dice: { sides: 20, result: roll, rolls, advantage: !!advantage,
    label: advantage ? `${label} — vantagem: ${rolls.join(' e ')}, fica ${roll}` : label, at: Date.now() } });
  return { roll, rolls, advantage: !!advantage,
    note: advantage ? ` VANTAGEM DA EMBOSCADA: 2d20 (${rolls.join(' e ')}), fica ${roll}.` : '' };
}
// Consome o primeiro golpe do lado emboscador. A vantagem vale contra quem
// foi surpreendido na emboscada, mesmo se o turno perdido dele vier antes
// do primeiro golpe na iniciativa; atacar quem percebeu gasta o golpe sem ela.
function consumeAmbushAdvantage(room, attackerKey, targetId) {
  const ambush = room.combat?.ambush;
  if (!ambush?.advantagePending) return false;
  const attackerMatches = ambush.side === 'players'
    ? attackerKey === ambush.attackerId
    : attackerKey === 'monster';
  if (!attackerMatches) return false;
  ambush.advantagePending = false;
  ambush.firstStrikeDone = true;
  return ambush.surprisedIds.includes(targetId);
}
function expireAmbushFirstStrike(room, attackerKey) {
  const ambush = room.combat?.ambush;
  if (!ambush?.advantagePending) return;
  const attackerMatches = ambush.side === 'players'
    ? attackerKey === ambush.attackerId
    : attackerKey === 'monster';
  if (attackerMatches) { ambush.advantagePending = false; ambush.firstStrikeDone = true; }
}
function ambushNarration(room) {
  const ambush = room.combat?.ambush;
  if (!ambush) return '';
  const stealth = `Furtividade ${ambush.stealthRoll} ${ambush.stealthBonus >= 0 ? '+' : '−'} ${Math.abs(ambush.stealthBonus)} = ${ambush.stealthTotal}`;
  if (ambush.side === 'players') {
    const actor = room.characters[ambush.attackerId];
    const surprised = room.combat.monsters.filter((m) => ambush.surprisedIds.includes(m.id));
    const noticed = room.combat.monsters.filter((m) => ambush.noticedIds.includes(m.id));
    if (!surprised.length)
      return `Tentativa de emboscada percebida: ${actor?.name || 'O emboscador'} rolou ${stealth}, mas ${noticed.map((m) => `${m.name} (Percepção passiva ${m.passivePerception})`).join(', ')} percebeu a tempo. Ninguém fica surpreso e não há vantagem no primeiro golpe.`;
    return `EMBOSCADA! ${actor?.name || 'O emboscador'} rolou ${stealth} contra a Percepção passiva dos alvos: ${surprised.map((m) => `${m.name} (${m.passivePerception})`).join(', ')} não percebeu e ${surprised.length > 1 ? 'estão SURPRESOS — perdem' : 'está SURPRESO — perde'} o primeiro turno, sem reação. O primeiro golpe de ${actor?.name || 'quem emboscou'} contra alvo surpreso tem VANTAGEM (2d20, fica o maior).${noticed.length ? ` ${noticed.map((m) => m.name).join(', ')} percebeu no último instante e age normalmente.` : ''}`;
  }
  const surprised = presentCharacters(room).filter((c) => ambush.surprisedIds.includes(c.id));
  const noticed = presentCharacters(room).filter((c) => ambush.noticedIds.includes(c.id));
  if (!surprised.length)
    return `Os inimigos tentam uma emboscada, mas o grupo percebe os sinais: Furtividade inimiga ${stealth} contra Percepção passiva ${noticed.map((c) => `${c.name} ${passivePerception(c)}`).join(', ')}. Ninguém fica surpreso e o primeiro golpe inimigo não tem vantagem.`;
  return `EMBOSCADA! Os inimigos estavam escondidos e saltam de surpresa: Furtividade ${stealth} contra Percepção passiva ${[...surprised, ...noticed].map((c) => `${c.name} ${passivePerception(c)}`).join(', ')}. ${surprised.map((c) => c.name).join(', ')} ${surprised.length > 1 ? 'estão SURPRESOS — perdem' : 'está SURPRESO — perde'} o primeiro turno, sem reação. O primeiro golpe inimigo contra alvo surpreso tem VANTAGEM (2d20, fica o maior).${noticed.length ? ` ${noticed.map((c) => c.name).join(', ')} percebeu a tempo e age normalmente.` : ''}`;
}
function clearSurprised(room) {
  for (const c of Object.values(room.characters || {})) removeCondition(c, 'Surpreso');
}
// Narração de combate DESCREVE a ação — nunca ecoa a frase do jogador
// entre aspas ("Daichi tenta: 'Vou utilizar meu golpe duplo...'").
function strikeNamesFrom(text, count) {
  const t = String(text || '').toLowerCase();
  const found = [];
  const patterns = [
    [/mão espalmada|mao espalmada|palma/, 'mão espalmada'],
    [/chute|chutar/, 'chute'],
    [/soco|soc[ao]r?|punho/, 'soco'],
    [/cotovelada|cotovelo/, 'cotovelada'],
    [/joelhada|joelho/, 'joelhada'],
    [/cabeçada|cabecada/, 'cabeçada'],
  ];
  const hits = [];
  for (const [re, name] of patterns) { const m = t.match(re); if (m) hits.push({ at: m.index, name }); }
  hits.sort((a, b) => a.at - b.at);
  for (const h of hits) if (!found.includes(h.name)) found.push(h.name);
  const defaults = ['golpe desarmado', 'chute', 'mão espalmada', 'cotovelada', 'joelhada', 'soco giratório'];
  while (found.length < count) found.push(defaults.find((x) => !found.includes(x)) || 'golpe desarmado');
  return found.slice(0, count);
}
// Monge: golpe duplo = ataque da ação + ataque desarmado de ação bônus
// (Artes Marciais, desde o nível 1). Rajada de Golpes gasta 1 Ponto de
// Foco (nível 2+) e troca o bônus por 2 golpes (3 no nível 10, Foco
// Aprimorado). Ataque Extra (nível 5+) soma na ação. Cada golpe rola.
function monkStrikePlan(ch, text) {
  if (ch.cls !== 'Monge') return null;
  const t = String(text || '').toLowerCase();
  const rajada = /(rajada|flurry)/.test(t);
  const duplo = /(golpe duplo|dois golpes|dois ataques|ataque duplo|sequência de golpes|sequencia de golpes|mão espalmada e chute|mao espalmada e chute|palma e chute|soco e chute|chute e soco|três golpes|tres golpes)/.test(t);
  if (!rajada && !duplo) return null;
  const actionAttacks = ch.level >= 5 ? 2 : 1;
  let bonusAttacks = 1, focusNote = '';
  if (rajada) {
    ch.focusUsed = ch.focusUsed || 0;
    if (ch.level >= 2 && ch.focusUsed < ch.level) {
      ch.focusUsed += 1;
      bonusAttacks = ch.level >= 10 ? 3 : 2;
      focusNote = `Rajada de Golpes: gasta 1 Ponto de Foco (${ch.level - ch.focusUsed} de ${ch.level} restantes; voltam em descanso curto).`;
    } else if (ch.level < 2) focusNote = 'Rajada de Golpes libera no nível 2 (Foco); por ora vale o golpe duplo.';
    else focusNote = 'Sem Foco sobrando: vira golpe duplo das Artes Marciais (descanso curto recupera).';
  }
  const total = actionAttacks + bonusAttacks;
  const explain = `${actionAttacks} da ação${ch.level >= 5 ? ' (Ataque Extra)' : ''} + ${bonusAttacks} bônus (${bonusAttacks > 1 ? 'Rajada' : 'Artes Marciais'}) = ${total} ataques rolados um a um`;
  return { total, explain, focusNote, names: strikeNamesFrom(text, total), rajada };
}
function describeWrittenAttack(ch, text, mon, monkPlan) {
  if (monkPlan) return `${ch.name} gira o corpo e solta a sequência contra ${mon.name} — ${monkPlan.names.join(', ')} — um golpe atrás do outro`;
  const t = String(text || '').toLowerCase();
  const part = (t.match(/\b(peito|saco|rosto|joelho|pescoço|pescoco|cabeça|cabeca|barriga|perna|costas|queixo|nariz)\b/) || [])[1];
  const partPhrase = part ? ` ${part === 'costas' ? 'nas costas' : ['cabeça', 'cabeca', 'barriga', 'perna'].includes(part) ? 'na ' + part : 'no ' + part} de ${mon.name}` : ` contra ${mon.name}`;
  if (/chut/.test(t)) return `${ch.name} dispara um chute${partPhrase}`;
  if (/mão espalmada|mao espalmada|palma/.test(t)) return `${ch.name} estoura a mão espalmada${partPhrase}`;
  if (/cotovel/.test(t)) return `${ch.name} gira e crava a cotovelada${partPhrase}`;
  if (/joelhad/.test(t)) return `${ch.name} sobe a joelhada${partPhrase}`;
  if (/cabeçad|cabecad/.test(t)) return `${ch.name} abaixa a cabeça e acerta a cabeçada${partPhrase}`;
  if (/soco|punho/.test(t)) return `${ch.name} solta um soco${partPhrase}`;
  const weapon = (t.match(/\b(espada|adaga|cimitarra|foice|cajado|machado|lança|lanca|arco|besta|clava|martelo)\b/) || [])[1];
  if (weapon) return `${ch.name} ataca ${mon.name} com ${['foice', 'adaga', 'cimitarra', 'lança', 'lanca', 'besta', 'clava'].includes(weapon) ? 'a' : 'o'} ${weapon}`;
  return `${ch.name} parte para cima de ${mon.name} com ${ch.attack.name}`;
}
// Tipo de dano pela arma/magia/ação — a física da descrição segue o tipo:
// flecha PERFURA e atravessa (não afunda peito), corte ABRE, impacto
// AFUNDA/quebra, fogo queima, gelo congela, raio eletrocuta etc.
function damageTypeOf(attackName = '', actionText = '', attacker = null) {
  const sheetDamage = (attacker?.attacks || [])
    .find((a) => normalizeText(a.name) === normalizeText(attackName))?.damage || '';
  const t = normalizeText(`${attackName} ${actionText} ${sheetDamage}`);
  if (/\b(perfurante|piercing)\b/.test(t)) return 'perfurante';
  if (/\b(cortante|slashing)\b/.test(t)) return 'cortante';
  if (/\b(contundente|bludgeoning)\b/.test(t)) return 'contundente';
  const rules = [
    ['fogo', /(raio de fogo|bola de fogo|maos flamejantes|chama|fogo|inciner|queim|dragao vermelho|sopro de fogo)/],
    ['gelo', /(raio de gelo|cone de frio|gelo|frio|congel|nevasca|dragao branco)/],
    ['raio', /(relampago|raio eletrico|choque|eletric|descarga|dragao azul|dragao de bronze)/],
    ['acido', /(acido|respingo acido|corroi|corros|dragao negro|dragao de cobre)/],
    ['veneno', /(veneno|nuvem de veneno|envenen|toxina|dragao verde)/],
    ['necrotico', /(necrotico|toque vampirico|drenar vida|energia da morte|murchar)/],
    ['radiante', /(radiante|chama sagrada|golpe divino|punicao divina|luz sagrada)/],
    ['psiquico', /(psiquico|zombaria|mente|pesadelo|dissonancia)/],
    ['trovejante', /(trovejante|estrondo|onda de trovao|trovao|onda sonora)/],
    ['forca', /(explosao mistica|missil magico|misseis magicos|forca arcana|energia arcana|rajada mistica)/],
    ['agua', /(jato de agua|onda de agua|agua|tsunami|geiser|esfera de agua)/],
    ['terra', /(moldar terra|pedra|rocha|terremoto|deslizamento|punho de pedra|espinho de pedra)/],
    ['ar', /(rajada de vento|vento|furacao|tornado|ar cortante|lamina de ar|onda de ar)/],
    ['perfurante', /(arco|flecha|besta|virote|adaga|lanca|pique|rapieira|florete|tridente|dardo|mordida|presa|ferrao|chifre|picareta|arremesso de lanca)/],
    ['cortante', /(espada|cimitarra|machado|foice|lamina|corte|talho|garra|garras|alabarda|gladio|katana|machadinha)/],
    ['contundente', /(soco|punho|chute|joelhada|cotovelada|golpe desarmado|palma|martelo|clava|macete|cajado|bordao|cauda|pancada|impacto|pedrada|funda)/],
  ];
  for (const [type, re] of rules) if (re.test(t)) return type;
  return 'contundente';
}
function attackKind(attackName = '', actionText = '') {
  const type = damageTypeOf(attackName, actionText);
  return { perfurante: 'lamina', cortante: 'lamina', contundente: 'impacto',
    fogo: 'fogo' }[type] || 'magia';
}
// Física por tipo de dano, proporcional: raspão < forte < brutal < mortal.
// Vale para jogador e monstro; contra jogador a descrição é mais contida,
// mas o TIPO continua certo (flecha perfura, fogo queima...).
const DAMAGE_PHYSICS = {
  perfurante: {
    leve: (n) => `A ponta perfura a carne de ${n} e fica cravada, um fio de sangue escorrendo em volta da haste.`,
    forte: (n, pr) => `A perfuração é funda: entra rasgando músculo e ${pr} grita, sangue pulsando pelo furo a cada batida do coração.`,
    brutal: (n, pr) => `Atravessa ${n} de um lado ao outro: a ponta sai pelas costas pingando sangue, ${pr} fica um instante no projétil, tossindo sangue.`,
    mortal: (n, pr, morto) => `O projétil perfura o peito de ${n}, atravessa coração e pulmão e sai pelas costas cravando no que houver atrás; ${pr} olha para a haste tremendo, cospe sangue e desaba ${morto}.`,
  },
  cortante: {
    leve: (n) => `O corte abre um talho raso em ${n}, sangue escorrendo em fio pelo fio da lâmina.`,
    forte: (n, pr) => `O corte é fundo e feio: a carne se abre, sangue escorre sem parar e ${pr} recua segurando o lado cortado.`,
    brutal: (n, pr) => `A lâmina abre um talho profundo em ${n}, sangue espirrando em arco; ${pr} grita com a carne exposta, quase sem conseguir se manter de pé.`,
    mortal: (n, pr, morto) => `O corte abre ${n} de um lado ao outro; ${pr} tenta segurar as próprias entranhas, cambaleia e cai ${morto} numa poça de sangue.`,
  },
  contundente: {
    leve: (n) => `O impacto pega ${n} com um baque seco, deixando um hematoma escuro se formando na hora.`,
    forte: (n, pr) => `O impacto faz ${n} perder o ar e cuspir sangue; uma costela quebra com um estalo audível e ${pr} cambaleia.`,
    brutal: (n, pr) => `O golpe afunda o peito de ${n}: costelas quebram com estalos secos, ${pr} cospe sangue e voa para trás, o corpo dobrado em volta do impacto.`,
    mortal: (n, pr, morto) => `O impacto é absurdo: o peito de ${n} afunda para dentro com o estalo das costelas, a força atravessa o corpo e abre um buraco nas costas, espirrando sangue e fragmentos de osso. ${n} cai ${morto} antes de entender o que aconteceu.`,
  },
  fogo: {
    leve: (n) => `As chamas lambem ${n} e deixam a pele avermelhada e bolhando, com cheiro de pelo queimado.`,
    forte: (n, pr) => `O fogo pega em ${n} e queima roupa e pele num chiado horrível; ${pr} bate nas chamas, gritando.`,
    brutal: (n, pr) => `As chamas grudam em ${n}: pele borbulhando e estourando, roupa e cabelo em fogo, ${pr} se debate enquanto a carne queima.`,
    mortal: (n, pr, morto) => `${n} vira uma tocha viva: pele estourando, gordura chiando e o cheiro de carne queimada tomando o ar até o corpo carbonizado desabar ${morto}.`,
  },
  gelo: {
    leve: (n) => `O frio morde a pele de ${n}, deixando uma mancha branca de geada que arde como queimadura.`,
    forte: (n, pr) => `O gelo se espalha pelo corpo de ${n}: a pele racha, os músculos travam de frio e ${pr} treme sem controle.`,
    brutal: (n, pr) => `Uma crosta de gelo cobre ${n}, a carne congelando e enegrecendo por baixo; cada movimento estala como vidro quebrando.`,
    mortal: (n, pr, morto) => `${n} congela por dentro: o sangue vira gelo nas veias, o corpo endurece numa estátua rachada e tomba ${morto}, partindo em pedaços.`,
  },
  raio: {
    leve: (n) => `A descarga estala em ${n}, deixando uma marca de queimadura em forma de raiz e o cabelo em pé.`,
    forte: (n, pr) => `O raio atravessa ${n} num clarão: os músculos contraem de uma vez, ${pr} cai de joelhos fumegando.`,
    brutal: (n, pr) => `A eletricidade cozinha ${n} por dentro: pele fumegando, espasmos violentos e cheiro de ozônio e carne queimada.`,
    mortal: (n, pr, morto) => `O raio frita ${n} instantaneamente: o corpo convulsiona, os olhos estouram de luz e o cadáver cai fumegando, ${morto}, com marcas de raio pela pele.`,
  },
  acido: {
    leve: (n) => `O ácido respinga em ${n} e começa a borbulhar, comendo a pele em pontinhos fumegantes.`,
    forte: (n, pr) => `O ácido corrói a carne de ${n} num chiado contínuo, abrindo feridas que fumegam e não param de queimar.`,
    brutal: (n, pr) => `A carne de ${n} derrete sob o ácido: pele e músculo escorrem, expondo osso, enquanto ${pr} grita se debatendo.`,
    mortal: (n, pr, morto) => `${n} se dissolve: o ácido come rosto, peito e entranhas até restar uma massa fumegante no chão — ${morto}, irreconhecível.`,
  },
  veneno: {
    leve: (n) => `O veneno arde nas veias de ${n}, deixando a pele em volta do ferimento roxa e inchada.`,
    forte: (n, pr) => `O veneno se espalha: veias escuras sobem pelo corpo de ${n}, ${pr} sua frio e cospe espuma.`,
    brutal: (n, pr) => `O corpo de ${n} entra em colapso pelo veneno: convulsões, sangue saindo pelos olhos e pela boca, a pele manchada de roxo.`,
    mortal: (n, pr, morto) => `O veneno para o coração de ${n}: ${pr} convulsiona uma última vez, espuma e sangue na boca, e apaga ${morto} com as veias pretas pelo corpo.`,
  },
  necrotico: {
    leve: (n) => `A energia necrótica murcha a pele de ${n} onde toca, deixando uma mancha cinzenta e fria.`,
    forte: (n, pr) => `A vida é drenada de ${n}: a carne murcha e enegrece, ${pr} envelhece anos em segundos, cambaleando.`,
    brutal: (n, pr) => `O necrose se espalha por ${n}: pele apodrecendo e caindo, músculos secando, o cheiro de morte tomando o ar.`,
    mortal: (n, pr, morto) => `${n} apodrece em pé: a carne murcha, cai dos ossos e o corpo desaba ${morto} como um cadáver de semanas.`,
  },
  radiante: {
    leve: (n) => `A luz sagrada queima ${n} como sol concentrado, deixando a pele marcada e fumegante.`,
    forte: (n, pr) => `O fulgor radiante cega e queima ${n}: a pele borbulha onde a luz toca e ${pr} recua cobrindo os olhos.`,
    brutal: (n, pr) => `A luz atravessa ${n} como lanças de sol: carne cauterizada, olhos queimados e o corpo fumegando por dentro.`,
    mortal: (n, pr, morto) => `${n} é consumido pela luz: o corpo incandesce, racha em fissuras brilhantes e desaba ${morto} em cinzas luminosas.`,
  },
  psiquico: {
    leve: (n) => `A dor explode dentro da cabeça de ${n}: visão turva, zumbido nos ouvidos e sangue escorrendo pelo nariz.`,
    forte: (n, pr) => `A mente de ${n} é rasgada por dentro: ${pr} grita segurando a cabeça, sangue saindo pelos ouvidos.`,
    brutal: (n, pr) => `O ataque psíquico frita o cérebro de ${n}: convulsões, olhos virando e sangue jorrando de nariz e ouvidos.`,
    mortal: (n, pr, morto) => `A mente de ${n} se apaga de uma vez: os olhos ficam vazios, o corpo tomba ${morto} sem um arranhão por fora — por dentro, nada restou.`,
  },
  trovejante: {
    leve: (n) => `A onda sonora bate em ${n} como um soco no peito, deixando os ouvidos zunindo.`,
    forte: (n, pr) => `O estrondo arrebenta os tímpanos de ${n} e joga ${pr} para trás, sangue escorrendo pelos ouvidos.`,
    brutal: (n, pr) => `A pressão do trovão esmaga ${n} por dentro: costelas trincam, órgãos sangram e ${pr} cospe sangue atordoado.`,
    mortal: (n, pr, morto) => `A onda trovejante estoura ${n} por dentro: o peito colapsa, sangue jorra por boca e ouvidos e o corpo cai ${morto} antes do eco acabar.`,
  },
  agua: {
    leve: (n) => `O jato de água bate em ${n} e o encharca, tirando o fôlego por um instante.`,
    forte: (n, pr) => `A onda acerta ${n} em cheio: ${pr} é arrastado alguns passos, tossindo água e sem ar.`,
    brutal: (n, pr) => `A água esmaga ${n} contra o chão como uma parede líquida; ${pr} se levanta cuspindo água e sangue.`,
    mortal: (n, pr, morto) => `A onda engole ${n}: o corpo é lançado, bate e fica imóvel na poça, ${morto}, afogado em terra firme.`,
  },
  terra: {
    leve: (n) => `A pedra raspa em ${n} e levanta poeira, deixando um corte sujo de terra.`,
    forte: (n, pr) => `O impacto de pedra quebra o equilíbrio de ${n}: ${pr} cambaleia coberto de poeira e sangue.`,
    brutal: (n, pr) => `A rocha acerta ${n} como um aríete: ossos trincam, o chão treme e ${pr} cospe sangue e terra.`,
    mortal: (n, pr, morto) => `A terra se fecha sobre ${n}: a pedra esmaga o corpo contra o chão e ${pr} não se levanta mais, ${morto} sob os escombros.`,
  },
  ar: {
    leve: (n) => `A rajada de ar corta o rosto de ${n} como papel, deixando linhas finas de sangue.`,
    forte: (n, pr) => `O vento acerta ${n} como uma parede invisível e joga ${pr} para trás, sem ar nos pulmões.`,
    brutal: (n, pr) => `As lâminas de ar rasgam ${n} em vários cortes de uma vez; ${pr} gira no redemoinho sangrando.`,
    mortal: (n, pr, morto) => `O furacão despedaça ${n}: o corpo é lançado longe, quebrado, e cai ${morto} no silêncio depois do vento.`,
  },
  forca: {
    leve: (n) => `A energia de força bate em ${n} como um aríete invisível, deixando um hematoma profundo.`,
    forte: (n, pr) => `A rajada de força joga ${n} para trás com um baque que trinca osso e tira todo o ar dos pulmões.`,
    brutal: (n, pr) => `A energia arrebenta ${n}: o corpo é lançado longe, ossos quebrando no impacto e sangue saindo pela boca.`,
    mortal: (n, pr, morto) => `A força detona dentro de ${n}: o corpo estoura por dentro, sangue e vísceras espalhados, e o que sobra cai ${morto} em pedaços.`,
  },
};
const GORE_VARIANTS = {
  perfurante: [
    (n, pr, morto) => `A flecha entra pelo ombro de ${n} e sai pelas costas num jato fino; ${pr} gira, tenta correr e cai ${morto} de lado.`,
    (n, pr, morto) => `O projétil crava no pescoço de ${n}: ${pr} engasga, arranha o ar e desaba ${morto} sem conseguir gritar.`,
    (n, pr, morto) => `A flecha acerta bem no olho de ${n} e apaga ${pr} na hora, o corpo tombando ${morto} para trás.`,
    (n, pr, morto) => `O tiro pega ${n} no meio do salto: ${pr} cai no ar, rola pelo chão e não se levanta, ${morto}.`,
    (n, pr, morto) => `A flecha perfura a coxa de ${n} e abre a artéria; em segundos o chão vira lama de sangue e ${pr} apaga ${morto}.`,
    (n, pr, morto) => `O projétil atravessa a boca aberta de ${n} e sai pela nuca; ${pr} cai ${morto} com um baque seco.`,
  ],
  cortante: [
    (n, pr, morto) => `O corte pega ${n} na diagonal e abre o tronco; ${pr} dobra, escorrega no próprio sangue e cai ${morto}.`,
    (n, pr, morto) => `A lâmina corta a garganta de ${n} num movimento só; ${pr} segura o pescoço e desaba ${morto}.`,
    (n, pr, morto) => `O golpe decepa o braço de ${n} e o choque apaga ${pr} antes da queda, ${morto} no chão.`,
    (n, pr, morto) => `A lâmina entra pela barriga de ${n} e rasga para cima; ${pr} cai ${morto} olhando para o céu.`,
  ],
  contundente: [
    (n, pr, morto) => `O impacto acerta a cabeça de ${n} com um estalo oco; ${pr} cai ${morto} sem nem dobrar os joelhos.`,
    (n, pr, morto) => `O golpe quebra a coluna de ${n}: ${pr} dobra no meio e fica imóvel, ${morto}.`,
    (n, pr, morto) => `A pancada joga ${n} contra a pedra; o corpo escorrega e não se mexe mais, ${morto}.`,
    (n, pr, morto) => `O impacto esmaga o peito de ${n} e o ar sai num último suspiro; ${pr} cai ${morto}.`,
  ],
};
function goreVariant(room, type, target) {
  const pool = GORE_VARIANTS[type];
  if (!pool || !room) return null;
  const story = ensureStory(room);
  story.lastGoreVariants = story.lastGoreVariants || [];
  let options = pool.map((fn, i) => i).filter((i) => !story.lastGoreVariants.includes(`${type}:${i}`));
  if (!options.length) options = pool.map((fn, i) => i);
  const idx = options[Math.floor(Math.random() * options.length)];
  story.lastGoreVariants = [...story.lastGoreVariants, `${type}:${idx}`].slice(-6);
  return pool[idx](target.name, entityPronoun(target), adjGender(target, 'morto', 'morta'));
}
function goreDescription({ room = null, attacker, target, attackName = '', actionText = '', dmg = 0, before = 0, tier, killed = false, againstEnemy = true }) {
  const type = damageTypeOf(attackName, actionText, attacker);
  const physics = DAMAGE_PHYSICS[type] || DAMAGE_PHYSICS.contundente;
  const pr = entityPronoun(target);
  const morto = adjGender(target, 'morto', 'morta');
  const ratio = target.maxHp ? dmg / target.maxHp : 0;
  const brutal = tier?.id === 'critico' || ratio >= 0.6;
  const forte = tier?.id === 'sucesso-alto' || ratio >= 0.35;
  if (!againstEnemy) {
    if (killed) return `${target.name} desaba, fora de combate. ${physics.forte(target.name, pr)}`;
    if (brutal) return physics.brutal(target.name, pr);
    if (forte) return physics.forte(target.name, pr);
    if (tier?.id === 'sucesso-raspando') return `Raspa de leve: ${physics.leve(target.name, pr)}`;
    return physics.leve(target.name, pr);
  }
  if (killed) return goreVariant(room, type, target) || physics.mortal(target.name, pr, morto);
  if (brutal) return (tier?.id === 'critico' && goreVariant(room, type, target)) || physics.brutal(target.name, pr);
  if (forte) return physics.forte(target.name, pr);
  const reactions = [
    `${target.name} rosna de dor e se recompõe, de olho em quem atacou.`,
    `${target.name} cambaleia dois passos, balança a cabeça e volta à guarda.`,
    `Um grito escapa de ${target.name}, que aperta o ferimento e não recua.`,
    `${target.name} cospe no chão, furioso, e procura uma abertura para revidar.`,
    `Os olhos de ${target.name} se arregalam com o impacto antes de estreitarem de raiva.`,
  ];
  const reaction = reactions[Math.abs(dmg * 7 + before * 3 + target.hp) % reactions.length];
  if (tier?.id === 'sucesso-raspando')
    return `Acerta raspando: ${physics.leve(target.name, pr)} Mais raiva do que dano — mas acertou. ${reaction} Continua de pé com ${target.hp} PV.`;
  return `${physics.leve(target.name, pr)} ${reaction} Continua de pé com ${target.hp} PV.`;
}
const COMBAT_FLAVOR = {
  machado: { hit: ['o machado desce num arco pesado e morde fundo', 'a lâmina do machado gira por cima do ombro e crava com um baque surdo', 'o machado corta o ar assobiando e acerta de lado, jogando o alvo para trás', 'um golpe curto e brutal de machado, bem no meio do corpo'],
    miss: ['o machado passa raspando e crava no chão, levantando terra', 'o alvo se abaixa e o machado corta só o vento', 'o machado bate numa pedra e solta faísca, longe do alvo'],
    crit: ['o machado desce como um raio e abre o alvo de cima a baixo', 'um golpe perfeito de machado, daqueles que a taverna conta por anos'],
    kill: ['o machado encerra a luta num golpe só, seco e definitivo', 'a última machadada derruba o alvo sem chance de reação'] },
  arco: { hit: ['a flecha sai zunindo e perfura o alvo atravessando', 'o tiro é limpo: a flecha crava fundo e o alvo cambaleia', 'a corda canta e a flecha encontra o alvo entre as costelas', 'flecha certeira, daquelas que nem dá tempo de ver'],
    miss: ['a flecha passa a um palmo e some na mata', 'o alvo se mexe no último instante e a flecha raspa o ar', 'a flecha crava numa árvore atrás do alvo'],
    crit: ['a flecha atravessa o alvo de lado a lado num tiro impossível', 'tiro perfeito: a flecha entra exatamente onde devia'],
    kill: ['a última flecha derruba o alvo antes que ele perceba o arco', 'o tiro final é silencioso e o alvo cai sem um som'] },
  espada: { hit: ['a espada corta num arco rápido e abre um talho limpo', 'a lâmina entra e sai num movimento só, preciso', 'um corte de lado, rápido demais para o alvo acompanhar', 'a espada risca o ar e morde o alvo com um tilintar'],
    miss: ['a espada corta o vazio e o alvo recua sorrindo', 'a lâmina raspa a defesa do alvo sem morder', 'o alvo gira o corpo e a espada passa longe'],
    crit: ['a espada encontra a brecha perfeita e entra até o cabo', 'um corte lendário, limpo como assinatura'],
    kill: ['o golpe final de espada encerra a luta em silêncio', 'a lâmina desce uma última vez e o alvo desaba'] },
  cajado: { hit: ['o cajado gira e acerta com um estalo seco', 'a ponta do cajado crava no alvo como um aríete', 'um golpe rodado de cajado, rápido e pesado'],
    miss: ['o cajado passa girando e acerta só o ar', 'o alvo desvia e o cajado bate no chão'],
    crit: ['o cajado acerta bem no ponto fraco e o alvo dobra', 'golpe perfeito de cajado, com eco pelo lugar'],
    kill: ['a última pancada de cajado apaga o alvo de vez', 'o cajado desce uma vez mais e a luta acaba'] },
  punho: { hit: ['o punho acerta seco, com o corpo inteiro atrás do golpe', 'um chute rápido pega o alvo desprevenido', 'a mão espalmada estoura no alvo e joga ele para trás', 'cotovelada curta e brutal, bem de perto'],
    miss: ['o soco corta o ar e o alvo já não está lá', 'o chute passa raspando e gira o corpo à toa'],
    crit: ['o golpe entra perfeito e o alvo apaga por um instante', 'um acerto de mestre, daqueles de treino de anos'],
    kill: ['o golpe final derruba o alvo sem ele entender o que houve', 'o último golpe apaga o alvo no chão'] },
  magia: { hit: ['a magia estoura no alvo com luz e estrondo', 'a energia arcana crava no alvo e se espalha em faíscas', 'o feitiço acerta em cheio e o ar cheira a ozônio'],
    miss: ['a magia passa raspando e se desfaz no ar', 'o alvo salta para o lado e o feitiço explode atrás dele'],
    crit: ['a magia acerta no ponto exato e explode em cores', 'um feitiço perfeito, bonito e terrível ao mesmo tempo'],
    kill: ['a magia final consome o alvo num clarão', 'o último feitiço encerra a luta com um estrondo'] },
  generico: { hit: ['o golpe acerta em cheio e o alvo cambaleia', 'um acerto limpo, bem no meio do alvo', 'o ataque entra e o alvo rosna de dor'],
    miss: ['o golpe passa raspando, sem morder', 'o alvo desvia no último instante'],
    crit: ['um acerto perfeito, daqueles que mudam a luta', 'o golpe entra exatamente onde devia'],
    kill: ['o golpe final derruba o alvo de vez', 'a luta termina com esse último acerto'] },
};
function combatFlavor(room, attacker, target, attackName, result) {
  const t = normalizeText(`${attackName} ${attacker?.attack?.name || ''}`);
  const cat = /machado/.test(t) ? 'machado'
    : /arco|flecha|besta|virote/.test(t) ? 'arco'
    : /espada|rapieira|adaga|cimitarra|foice|lanca|lança/.test(t) ? 'espada'
    : /cajado|bordao|bordão|clava|martelo/.test(t) ? 'cajado'
    : /soco|punho|chute|palma|artes marciais|golpe/.test(t) ? 'punho'
    : /magia|raio|explosao|explosão|fogo|gelo|chama|zombaria|sussurro|missil|míssil|orbe|toque chocante|chicote/.test(t) ? 'magia'
    : 'generico';
  const pool = COMBAT_FLAVOR[cat][result] || COMBAT_FLAVOR[cat].hit;
  const story = ensureStory(room);
  story.lastCombatFlavors = story.lastCombatFlavors || [];
  let options = pool.filter((x) => !story.lastCombatFlavors.includes(x));
  if (!options.length) options = pool;
  const pick = options[Math.floor(Math.random() * options.length)];
  story.lastCombatFlavors = [...story.lastCombatFlavors, pick].slice(-4);
  const place = stageOf(room).place || '';
  const env = /floresta|trilha/.test(place) ? ' entre as árvores' : /dungeon|salão|interior/.test(place) ? ' ecoando pela pedra' : '';
  return `${attacker.name} ataca ${target.name} com ${attackName || attacker?.attack?.name || 'sua arma'}: ${pick}${env}.`;
}
// Registra e narra a consequência escalonada de um ataque (jogador ou monstro).
// O dano principal já foi aplicado pelo chamador; aqui entram condição,
// punição do 1 natural e o gore proporcional.
function applyCombatOutcome(room, { attacker, target, roll, total, ac, dmg = 0, before = 0, attackName = '', actionText = '', againstEnemy = true }) {
  const tier = outcomeTier(roll, total, ac, { attack: true });
  const killed = tier.ok && target.hp <= 0;
  let effect = '';
  if (tier.id === 'falha-critica') {
    const kind = attackKind(attackName, actionText);
    const allies = againstEnemy ? ownedCharacters(room).filter((c) => c.id !== attacker.id && c.hp > 0) : [];
    if (/(girando|rodando|ao redor|em volta)/i.test(actionText) && allies.length) {
      const ally = allies[0]; const nick = Math.min(1, Math.max(0, ally.hp - 1));
      ally.hp -= nick;
      effect = `FALHA CRÍTICA: o golpe gira descontrolado e raspa em ${ally.name}${nick ? `, abrindo um corte de ${nick} de dano` : ''} — ${attacker.name} fica devendo desculpas e uma cerveja.`;
    } else if (kind === 'magia' || kind === 'fogo') {
      const recoil = attacker.hp > 1 ? 1 : 0;
      attacker.hp -= recoil;
      effect = `FALHA CRÍTICA: a energia volta contra ${attacker.name}, queimando a própria mão${recoil ? ` (${recoil} de dano)` : ''} e apagando o ataque no ar.`;
    } else if (kind === 'lamina') {
      addCondition(attacker, 'Arma caída');
      effect = `FALHA CRÍTICA: a arma escapa da mão de ${attacker.name} e cai tilintando no chão — recolher custa o próximo ataque (−2 registrado).`;
    } else {
      addCondition(attacker, 'Caído');
      effect = `FALHA CRÍTICA: ${attacker.name} perde o equilíbrio no golpe, tropeça no próprio impulso e cai de cara no chão (condição Caído registrada).`;
    }
  } else if (tier.ok && !killed && tier.id === 'critico') {
    addCondition(target, 'Caído');
    effect = `${target.name} é ${adjGender(target, 'derrubado', 'derrubada')} pelo impacto e fica ${adjGender(target, 'Caído', 'Caída')}, ${adjGender(target, 'exposto', 'exposta')} ao próximo golpe de perto.`;
  } else if (tier.ok && !killed && tier.id === 'sucesso-alto') {
    addCondition(target, 'Desequilibrado');
    effect = `Feito impressionante: ${target.name} fica ${adjGender(target, 'Desequilibrado', 'Desequilibrada')}, cambaleando e ${adjGender(target, 'exposto', 'exposta')} (+2 para o próximo ataque contra ${entityPronoun(target) === 'ela' ? 'ela' : 'ele'}).`;
  } else if (tier.id === 'falha-perto') {
    effect = 'Erra por pouco — sem punição, só o vento do golpe e o inimigo de olhos arregalados.';
  }
  const nonlethalDown = killed && ((room.pendingNpcCombat?.nonlethal
    && target.npcId && target.npcId === room.pendingNpcCombat.npcId)
    || room.combat?.nonlethalTargetId === target.id);
  const flavor = nonlethalDown
    ? `${target.name} apaga com o golpe e desaba no chão, respirando firme — desmaiado, não morto. A multidão separa e joga água na cara dele.`
    : combatFlavor(room, attacker, target, attackName, killed ? 'kill' : tier.id === 'critico' ? 'crit' : tier.ok ? 'hit' : 'miss');
  const gore = tier.ok && !nonlethalDown ? goreDescription({ room, attacker, target, attackName, actionText, dmg, before, tier, killed, againstEnemy }) : '';
  if (room.combat) {
    const prev = room.combat.lastClash || {};
    room.combat.lastClash = { ...prev,
      attackerKind: prev.attackerKind || (againstEnemy ? 'player' : 'monster'),
      attackerId: prev.attackerId || attacker.id,
      targetKind: prev.targetKind || (againstEnemy ? 'monster' : 'player'),
      targetId: prev.targetId || target.id,
      effectType: damageTypeOf(attackName, actionText, attacker),
      hit: !!tier.ok, crit: tier.id === 'critico', killed: !!killed && !nonlethalDown,
      healed: false, dmg, at: Date.now() };
  }
  const story = ensureStory(room);
  story.lastOutcome = { kind: 'attack', tier: tier.id, label: tier.label, roll, total, target: ac, actor: attacker.name, targetName: target.name, dmg, effect: effect || gore };
  remember(room, `Ataque de ${attacker.name} contra ${target.name}: ${tier.label} (d20=${roll}, total ${total} vs CA ${ac}, ${dmg} de dano)${effect ? ` — ${effect}` : ''}`);
  return { tier, effect, gore, flavor, text: [flavor, gore, effect].filter(Boolean).join(' ') };
}
// Consequência escalonada de teste (social, percepção, magia, criativo...).
// Retorna texto para anexar à narração e registra efeito no motor:
// 1 natural pune, raspando custa, alto/crítico dá vantagem narrativa (+2 no
// próximo teste) e detalhes extras são pedidos à narração.
function applyTestOutcome(room, char, pt, roll, total, ok) {
  const tier = outcomeTier(roll, total, pt.dc);
  const story = ensureStory(room);
  let text = '';
  if (tier.id === 'falha-critica' || tier.id === 'complicacao') {
    const physical = ['Atletismo', 'Acrobacia', 'Furtividade', 'Ataque criativo'].includes(pt.skill);
    const social = ['Intimidação', 'Persuasão', 'Enganação', 'Atuação'].includes(pt.skill);
    const perceptive = ['Percepção', 'Investigação', 'Intuição', 'Natureza', 'Sobrevivência', 'História', 'Arcanismo', 'Religião', 'Medicina'].includes(pt.skill);
    if (physical) {
      addCondition(char, 'Caído');
      text = `PUNIÇÃO DO 1 NATURAL: ${char.name} tropeça feio no próprio movimento e cai (condição Caído registrada), fazendo barulho e perdendo a pose de herói.`;
    } else if (social) {
      if (pt.npcId) recordSocial(room, pt.npcId, 'fiasco social (1 natural)', false, -1);
      const flerte = /(flert|seduz|charme|beij|galante|cantada|encostar|sorriso)/i.test(pt.action || '');
      if (flerte && pt.npcId === 'marta') {
        addCondition(char, 'Caído'); addCondition(char, 'Inconsciente (breve)');
        story.flags.vergonhaPublica = (story.flags.vergonhaPublica || 0) + 1;
        text = `PUNIÇÃO DO 1 NATURAL: Marta acerta um tapa na cara de ${char.name} que ecoa na taverna inteira; ele gira com o impacto, escorrega na cerveja derramada no chão, cai de costas e desmaia por uns instantes, enquanto a sala explode em risadas e alguém grita "anota aí, bardo!". Condições registradas: Caído e Inconsciente (breve) — o grupo pode acordá-lo com uns tapinhas e água na cara, e a atitude da Marta piorou.`;
      } else if (flerte) {
        addCondition(char, 'Caído');
        story.flags.vergonhaPublica = (story.flags.vergonhaPublica || 0) + 1;
        text = `PUNIÇÃO DO 1 NATURAL: o flerte sai tão errado que ${char.name} leva um fora monumental, tropeça para trás e cai sentado no chão (condição Caído registrada), sob risadas de quem viu. Vergonha pública, confiança despencando.`;
      } else {
        story.flags.vergonhaPublica = (story.flags.vergonhaPublica || 0) + 1;
        text = `PUNIÇÃO DO 1 NATURAL: a fala sai toda errada, a sala inteira percebe e ${char.name} vira piada por um momento — a confiança de quem ouviu despenca e a vergonha fica registrada na vila.`;
      }
    } else if (perceptive) {
      story.flags.falseLead = true;
      text = `PUNIÇÃO DO 1 NATURAL: ${char.name} percebe tudo errado e crava uma conclusão falsa com total confiança — o grupo quase segue uma pista inventada.`;
    } else {
      text = `PUNIÇÃO DO 1 NATURAL: a tentativa sai desastrosa e complica a cena de um jeito novo, sem travar a história.`;
    }
    if (tier.id === 'complicacao') text += ' Mesmo assim, o objetivo principal funciona — só que com esse custo.';
  } else if (tier.id === 'sucesso-raspando') {
    text = `Sucesso raspando: funciona no limite, com custo pequeno — demora, faz barulho ou deixa alguém desconfiado — e poucos detalhes novos.`;
  } else if (tier.id === 'sucesso-alto' || tier.id === 'critico') {
    char.nextTestBonus = 2;
    text = tier.id === 'critico'
      ? `MOMENTO LENDÁRIO: ${char.name} faz isso de um jeito que a vila vai contar por anos — enxerga cada detalhe escondido, ganha informação bônus e vantagem narrativa registrada (+2 no próximo teste).`
      : `Feito impressionante: ${char.name} demonstra poder de sobra, percebe detalhes que ninguém mais viu e ganha vantagem narrativa registrada (+2 no próximo teste).`;
  } else if (tier.id === 'falha-perto') {
    text = 'Falha por pouco: só erra, sem punição extra — faltou um fio de cabelo.';
  }
  story.lastOutcome = { kind: 'test', tier: tier.id, label: tier.label, roll, total, target: pt.dc, actor: char.name, skill: pt.skill, effect: text };
  if (text) remember(room, `Teste de ${pt.skill} de ${char.name}: ${tier.label} (d20=${roll}, total ${total} vs CD ${pt.dc}). ${text}`);
  return { tier, text };
}

// Recusa da IA (meta) não vira narração nem trava: cai no roteirizado na hora.
// Fala de NPC ("não posso ajudar vocês") NÃO é recusa e passa normalmente.
function isAiRefusal(text) {
  const t = normalizeText(text).trim();
  return /^(desculpe|perdao|sinto muito)\b[^.!?]{0,50}\bnao posso\b/.test(t)
    || /\bnao posso (ajudar|auxiliar) (com|nisso|nesse|neste|nessa|nesta)\b/.test(t)
    || /\bnao posso (continuar|prosseguir) (com|nisso|nessa|nesta)\b/.test(t)
    || /\bnao vou (ajudar|continuar|narrar) (com|nisso|isso)\b/.test(t)
    || /\bi (can't|cannot|can not|won't) (help|assist|continue|generate|participate)\b/.test(t)
    || /\bi'?m unable to (help|assist|continue|generate)\b/.test(t);
}

// Anti-repetição de verdade: similaridade por conjuntos de palavras/trigramas
// contra as últimas narrações. Texto parecido é regenerado/variado.
function narrationWords(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
}
function narrationSimilarity(a, b) {
  const wa = narrationWords(a), wb = narrationWords(b);
  if (!wa.length || !wb.length) return 0;
  const setA = new Set(wa), setB = new Set(wb);
  let inter = 0; for (const w of setA) if (setB.has(w)) inter++;
  const jaccard = inter / (setA.size + setB.size - inter);
  const tri = (ws) => new Set(ws.slice(0, -2).map((_, i) => ws.slice(i, i + 3).join(' ')));
  const ta = tri(wa), tb = tri(wb);
  let triInter = 0; for (const x of ta) if (tb.has(x)) triInter++;
  const triScore = ta.size && tb.size ? triInter / Math.min(ta.size, tb.size) : 0;
  return Math.max(jaccard, triScore * 0.9);
}
function recentNarrations(room) {
  const story = ensureStory(room);
  const fromLog = room.log.filter((l) => l.text.startsWith('🎙️ Mestre:')).map((l) => l.text.replace('🎙️ Mestre: ', ''));
  return [...(story.recentNarrations || []), ...fromLog].slice(-8);
}
function tooSimilarToRecent(room, text) {
  return recentNarrations(room).some((prev) => narrationSimilarity(text, prev) >= 0.42);
}
function rememberNarration(room, text) {
  const story = ensureStory(room);
  story.recentNarrations = [...(story.recentNarrations || []), String(text)].slice(-8);
}
const pickVariant = (variants, seed) => variants[Math.abs(seed) % variants.length];
function setStage(room, idx) {
  const story = ensureStory(room);
  const stages = stagesOf(room);
  story.stage = clamp(idx, 0, stages.length - 1);
  room.sceneIdx = story.stage;
  if (!story.discoveredStages.includes(story.stage)) story.discoveredStages.push(story.stage);
  remember(room, `O grupo chegou a ${stages[story.stage].place}.`);
  return stages[story.stage];
}
// ---------- Geração de imagem: Cloudflare → Pollinations → arte local ----------
// A interpretação manda: quem está em cena aparece com a imagem REAL dele
// (foto do jogador, retrato oficial da Marta/Élio/goblin). Imagem nova só é
// gerada quando o jogo realmente precisa (cenário novo, NPC/criatura sem
// retrato presente). O servidor gera, valida os bytes e cacheia por
// prompt/seed — placeholder de rate limit nunca chega ao jogador.
const TABLE_IMAGE_STYLE = 'same visual style as the table official portraits: live-action photorealistic '
  + 'cinematic classic fantasy film still, warm amber tavern and torch light, golden highlights against '
  + 'cool shadows, muted medieval color palette, richly detailed natural materials and textures, '
  + 'absolutely no anime, no manga, no cartoon, no illustration, no digital painting, no CGI game render';
const generatedImageSpecs = new Map(); // key -> {prompt, seed, width, height, kind, label, variant}
const generatedImageCache = new Map(); // key -> {buf, type, provider, at}
const generatedImageInflight = new Map(); // key -> Promise
// Biblioteca PERSISTENTE de imagens boas: gerou uma vez e ficou boa, fica
// guardada em DATA_DIR/images + índice JSON e é reaproveitada na campanha
// inteira (e nas outras, quando o NPC/criatura/cenário é o mesmo), sem
// gastar a cota da Cloudflare de novo. Sobrevive a reinício do processo;
// na hospedagem gratuita um redeploy pode apagar o DATA_DIR (mesmo limite
// das fichas/saves) — por isso o backup/exportação leva o índice e as
// imagens aprovadas podem ser baixadas junto do save da campanha.
const IMAGE_LIBRARY_FILE = path.join(DATA_DIR, 'image-library.json');
const IMAGE_LIBRARY_DIR = path.join(DATA_DIR, 'images');
let imageLibrary = {}; // key -> {label, kind, spec, provider, type, file, approved, variant, createdAt, lastUsedAt, uses}
try {
  fs.mkdirSync(IMAGE_LIBRARY_DIR, { recursive: true });
  imageLibrary = JSON.parse(fs.readFileSync(IMAGE_LIBRARY_FILE, 'utf8'))?.images || {};
} catch { imageLibrary = {}; }
if (!imageLibrary || typeof imageLibrary !== 'object' || Array.isArray(imageLibrary)) imageLibrary = {};
for (const [key, entry] of Object.entries(imageLibrary)) {
  if (entry?.spec?.prompt) generatedImageSpecs.set(key, entry.spec);
}
function writeImageLibrary() {
  try {
    fs.mkdirSync(IMAGE_LIBRARY_DIR, { recursive: true });
    fs.writeFileSync(IMAGE_LIBRARY_FILE, JSON.stringify(
      { app: 'mesa-rpg-multiplayer', version: 1, images: imageLibrary }, null, 2));
  } catch (e) { console.error('save biblioteca de imagens falhou', e.message); }
}
function persistGeneratedImage(key, result) {
  const spec = generatedImageSpecs.get(key);
  if (!spec || !result?.buf) return;
  const ext = result.type === 'image/png' ? 'png' : result.type === 'image/webp' ? 'webp' : 'jpg';
  const file = `${key}.${ext}`;
  try {
    fs.mkdirSync(IMAGE_LIBRARY_DIR, { recursive: true });
    fs.writeFileSync(path.join(IMAGE_LIBRARY_DIR, file), result.buf);
    const prev = imageLibrary[key] || {};
    imageLibrary[key] = { label: spec.label || prev.label || key, kind: spec.kind,
      spec, provider: result.provider, type: result.type, file,
      approved: prev.approved !== false, variant: spec.variant || prev.variant || 1,
      createdAt: prev.createdAt || Date.now(), lastUsedAt: Date.now(),
      uses: (prev.uses || 0) + 1 };
    writeImageLibrary();
  } catch (e) { console.error('guardar imagem gerada falhou', e.message); }
}
function loadPersistedImage(key) {
  const entry = imageLibrary[key];
  if (!entry?.file) return null;
  try {
    const buf = fs.readFileSync(path.join(IMAGE_LIBRARY_DIR, path.basename(entry.file)));
    const spec = generatedImageSpecs.get(key) || entry.spec;
    if (!spec || !validGeneratedBytes(buf, spec, entry.provider || 'cloudflare')) return null;
    entry.lastUsedAt = Date.now(); entry.uses = (entry.uses || 0) + 1;
    writeImageLibrary();
    return { buf, type: entry.type || 'image/jpeg', provider: entry.provider || 'biblioteca' };
  } catch { return null; }
}
const imageGenState = { day: '', used: 0, lastProvider: null, lastError: null, cooldownUntil: 0 };
function imageDayKey(now = Date.now()) { return new Date(now).toISOString().slice(0, 10); }
function imagePublicStatus() {
  const configured = !!(CLOUDFLARE_ACCOUNT_ID && CLOUDFLARE_API_TOKEN);
  if (imageGenState.day !== imageDayKey()) { imageGenState.day = imageDayKey(); imageGenState.used = 0; }
  return { cloudflare: configured,
    imageProvider: configured ? 'cloudflare' : 'pollinations',
    imageModel: configured ? CLOUDFLARE_IMAGE_MODEL : 'pollinations-flux',
    imageDailyLimit: CLOUDFLARE_IMAGE_DAILY_LIMIT,
    imageUsedToday: imageGenState.used,
    imageCacheSize: generatedImageCache.size,
    imageLibrarySize: Object.keys(imageLibrary).length,
    imageLibraryApproved: Object.values(imageLibrary).filter((x) => x.approved).length,
    imageLastProvider: imageGenState.lastProvider,
    imageLastError: imageGenState.lastError,
    imageCoolingDown: Date.now() < imageGenState.cooldownUntil };
}
function registerGeneratedImage(spec) {
  // Chave SEMÂNTICA (NPC/criatura/cenário + estilo): a mesma Bruna, o mesmo
  // lobo e o mesmo cenário reaproveitam a imagem boa guardada, em qualquer
  // campanha/sessão, sem nova chamada à Cloudflare. Sem label, vale o prompt.
  const label = String(spec.label || '').trim().slice(0, 160);
  const key = crypto.createHash('sha256')
    .update(JSON.stringify(label ? ['mesa-image-library-v1', label]
      : [CLOUDFLARE_IMAGE_MODEL, spec.prompt, spec.seed, spec.width, spec.height, spec.kind]))
    .digest('hex').slice(0, 32);
  const saved = imageLibrary[key];
  const variant = Math.max(1, Math.round(Number(saved?.variant || generatedImageSpecs.get(key)?.variant) || 1));
  if (!generatedImageSpecs.has(key) || saved?.spec) {
    // Imagem já guardada manda: nem o prompt novo troca a imagem aprovada.
    generatedImageSpecs.set(key, saved?.spec || (generatedImageSpecs.get(key)?.variant > 1 ? generatedImageSpecs.get(key) : { prompt: String(spec.prompt || '').slice(0, 4000),
      seed: Math.max(1, Math.round(Number(spec.seed) || 1)),
      width: Math.round(Number(spec.width) || 1024), height: Math.round(Number(spec.height) || 1024),
      kind: spec.kind === 'scene' ? 'scene' : 'portrait', label, variant }));
    while (generatedImageSpecs.size > 400) {
      const oldest = generatedImageSpecs.keys().next().value;
      if (oldest === key || imageLibrary[oldest]) { if (oldest === key) break; generatedImageSpecs.delete(oldest); continue; }
      generatedImageSpecs.delete(oldest);
    }
  }
  return `/api/generated-image/${key}.jpg?v=${variant}`;
}
function generatedImageKeyFromUrl(url) {
  const match = String(url || '').match(/\/api\/generated-image\/([a-f0-9]{32})\.jpg/);
  return match ? match[1] : null;
}
function imageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  // PNG: IHDR
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    return { type: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  // JPEG: marcadores SOF0/SOF2
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let at = 2;
    while (at + 9 < buf.length) {
      if (buf[at] !== 0xff) { at++; continue; }
      const marker = buf[at + 1];
      if (marker === 0xc0 || marker === 0xc2)
        return { type: 'image/jpeg', height: buf.readUInt16BE(at + 5), width: buf.readUInt16BE(at + 7) };
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      const len = buf.readUInt16BE(at + 2);
      if (len < 2) break;
      at += 2 + len;
    }
    return null;
  }
  // WebP: VP8X
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP'
      && buf.toString('ascii', 12, 16) === 'VP8X' && buf.length >= 30)
    return { type: 'image/webp', width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  return null;
}
function validGeneratedBytes(buf, spec, provider) {
  if (!Buffer.isBuffer(buf) || buf.length < 30000 || buf.length > 10 * 1024 * 1024) return null;
  const dims = imageDimensions(buf);
  if (!dims || !dims.width || !dims.height) return null;
  const ratio = dims.width / dims.height;
  if (provider === 'cloudflare') {
    // FLUX schnell devolve quadrado grande (cena é recortada pelo CSS).
    if (dims.width < 900 || dims.height < 900) return null;
  } else if (spec.kind === 'scene') {
    // Pollinations: só o 1280x720 pedido. Placeholder de rate limit
    // (abelha) é menor/fora de proporção e é recusado aqui, no servidor.
    if (dims.width < 1200 || dims.height < 650 || ratio < 1.5 || ratio > 2.05) return null;
  } else if (dims.width < 900 || dims.height < 900 || ratio < 0.88 || ratio > 1.14) return null;
  return dims.type;
}
async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}
async function cloudflareImage(spec) {
  if (!CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_API_TOKEN) return null;
  if (imageGenState.day !== imageDayKey()) { imageGenState.day = imageDayKey(); imageGenState.used = 0; }
  if (Date.now() < imageGenState.cooldownUntil
      || imageGenState.used >= CLOUDFLARE_IMAGE_DAILY_LIMIT) {
    imageGenState.lastError = 'limite diário de imagens da Cloudflare atingido (reserva silenciosa)';
    return null;
  }
  imageGenState.used += 1; // conta a tentativa: cota respeitada mesmo em erro
  try {
    const res = await fetchWithTimeout(
      `${CLOUDFLARE_BASE}/accounts/${encodeURIComponent(CLOUDFLARE_ACCOUNT_ID)}/ai/run/${CLOUDFLARE_IMAGE_MODEL}`,
      { method: 'POST',
        headers: { authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: spec.prompt, seed: spec.seed, steps: 4 }) },
      CLOUDFLARE_TIMEOUT_MS);
    if (res.status === 429) {
      const midnight = new Date(); midnight.setUTCHours(24, 0, 0, 0);
      imageGenState.cooldownUntil = midnight.getTime();
      imageGenState.lastError = 'Cloudflare no limite diário (429); reserva silenciosa até amanhã (UTC)';
      return null;
    }
    if (!res.ok) { imageGenState.lastError = `Cloudflare recusou a imagem (HTTP ${res.status}); reserva silenciosa`; return null; }
    let buf;
    if (/^image\//i.test(res.headers.get('content-type') || '')) {
      buf = Buffer.from(await res.arrayBuffer());
    } else {
      const data = await res.json().catch(() => null);
      const b64 = data?.result?.image || data?.image || '';
      if (!b64) { imageGenState.lastError = 'Cloudflare respondeu sem imagem; reserva silenciosa'; return null; }
      buf = Buffer.from(String(b64).replace(/^data:image\/\w+;base64,/, ''), 'base64');
    }
    const type = validGeneratedBytes(buf, spec, 'cloudflare');
    if (!type) { imageGenState.lastError = 'imagem da Cloudflare fora do padrão esperado; reserva silenciosa'; return null; }
    imageGenState.lastProvider = 'cloudflare'; imageGenState.lastError = null;
    return { buf, type, provider: 'cloudflare' };
  } catch {
    imageGenState.lastError = 'Cloudflare indisponível agora; reserva silenciosa';
    return null;
  }
}
async function pollinationsImage(spec) {
  try {
    const url = `${POLLINATIONS_BASE}/prompt/${encodeURIComponent(spec.prompt)}`
      + `?width=${spec.width}&height=${spec.height}&seed=${spec.seed}&model=flux&nologo=true`;
    const res = await fetchWithTimeout(url, { headers: { accept: 'image/*' } }, POLLINATIONS_TIMEOUT_MS);
    if (!res.ok) { imageGenState.lastError = `Pollinations recusou a imagem (HTTP ${res.status}); arte local de reserva`; return null; }
    const buf = Buffer.from(await res.arrayBuffer());
    const type = validGeneratedBytes(buf, spec, 'pollinations');
    if (!type) {
      // Placeholder de rate limit (abelha) cai aqui e NUNCA vai para a tela.
      imageGenState.lastError = 'Pollinations devolveu placeholder/limite; arte local de reserva';
      return null;
    }
    imageGenState.lastProvider = 'pollinations';
    if (!CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_API_TOKEN) imageGenState.lastError = null;
    return { buf, type, provider: 'pollinations' };
  } catch {
    imageGenState.lastError = 'Pollinations indisponível agora; arte local de reserva';
    return null;
  }
}
async function generatedImageBytes(key) {
  const persisted = loadPersistedImage(key); // imagem boa guardada: zero cota
  if (persisted) { generatedImageCache.set(key, { ...persisted, at: Date.now() }); return persisted; }
  const cached = generatedImageCache.get(key);
  if (cached) { // LRU simples: renova a posição
    generatedImageCache.delete(key); generatedImageCache.set(key, cached);
    return cached;
  }
  if (generatedImageInflight.has(key)) return generatedImageInflight.get(key);
  const spec = generatedImageSpecs.get(key);
  if (!spec) return null;
  const job = (async () => {
    const result = (await cloudflareImage(spec)) || (await pollinationsImage(spec));
    if (result) {
      persistGeneratedImage(key, result); // guarda para reaproveitar sempre
      generatedImageCache.set(key, { ...result, at: Date.now() });
      let total = [...generatedImageCache.values()].reduce((sum, item) => sum + item.buf.length, 0);
      while (generatedImageCache.size > 60 || total > 48 * 1024 * 1024) {
        const oldest = generatedImageCache.keys().next().value;
        if (oldest === key) break;
        total -= generatedImageCache.get(oldest).buf.length;
        generatedImageCache.delete(oldest);
      }
    }
    return result;
  })().finally(() => generatedImageInflight.delete(key));
  generatedImageInflight.set(key, job);
  return job;
}
// Quadro de cena: imagem GERADA pela IA do jogo a partir da descrição da cena
// atual (Cloudflare Workers AI/FLUX quando configurada; Pollinations de
// reserva; arte local por último), com cache por situação/prompt/seed e
// fallback local se o serviço falhar/demorar. Só regenera quando o
// local/situação muda — retrato oficial/foto do jogador nunca regenera.
function sceneSituation(room) {
  const story = ensureStory(room);
  if (room.combat) return `combat-${room.combat.kind || 'fight'}`;
  if (story.encounter) return `encounter-${story.encounter}`;
  if (story.stage === stagesOf(room).length - 1 && story.stage > 0) return 'celebration';
  if (story.flags.prisonerFree && story.stage === 4) return 'prisoner-free';
  if (story.flags.knowsDungeon && story.stage <= 1) return 'knows-dungeon';
  return 'calm';
}
// Estilo das imagens de cena: o AMBIENTE é o protagonista. Rosto em close
// gerado por IA sai deformado ("medonha", nas palavras do Gabriel) — então
// pessoas só longe, de costas ou em silhueta, sem rosto visível.
const SCENE_IMAGE_STYLE = 'wide cinematic establishing shot, environment and architecture as the main subject, '
  + 'layered composition with storytelling foreground props, richly detailed midground and atmospheric background, '
  + 'specific lived-in details: worn wood grain, chipped stone, moss and cracks, hanging herbs, candles and lanterns, '
  + 'scattered everyday objects, footprints, drag marks and traces of recent activity, '
  + 'individual materials readable at a glance: rough timber, hammered iron, wet leather, coarse cloth, tarnished brass, '
  + 'volumetric light rays through dust or fog, warm practical light sources against cool shadows, '
  + 'weather, season and time of day clearly readable, wet or dusty surfaces with realistic reflections, '
  + 'sense of scale and depth, distant landmarks and layered silhouettes on the horizon, '
  + 'any people or creatures are small in the background, seen from behind or as silhouettes, faces not visible, '
  + 'no close-up faces, no portraits, no deformed faces, no deformed hands, natural proportions, '
  + 'photorealistic, ultra detailed, 35mm cinematic lens, deep depth of field, atmospheric depth, '
  + 'dramatic natural light, rich textures, muted medieval color palette with golden highlights, '
  + 'no text, no watermark, no logo, absolutely no anime, no manga, no cartoon, no illustration, no digital painting, no CGI game render, no modern objects';
const SCENE_IMAGE_VERSION = 'v5-estilo-mesa-cloudflare';
function sceneImageFor(room) {
  const story = ensureStory(room), stage = stageOf(room);
  const situation = sceneSituation(room);
  // A versão entra na chave: imagem antiga em cache (rostos deformados)
  // nunca é reaproveitada depois da troca de estilo.
  const key = `${stage.id}:${situation}:${SCENE_IMAGE_VERSION}`;
  if (story.sceneImage?.key === key && story.sceneImage.prompt) {
    // Re-registra a especificação (o registro é em memória; depois de um
    // reinício a mesma cena volta a gerar/cachear sem trocar de imagem).
    let seed = Number(story.sceneImage.seed) || 0;
    if (!seed) { for (const ch of key) seed = (seed * 31 + ch.charCodeAt(0)) % 100000; }
    story.sceneImage.seed = seed;
    story.sceneImage.url = registerGeneratedImage(
      { prompt: story.sceneImage.prompt, seed, width: 1280, height: 720, kind: 'scene', label: `scene:${key}` });
    return story.sceneImage;
  }
  const situationPrompt = {
    calm: 'quiet moment before the adventure, everyday life details, smoke curling from chimneys or candles',
    celebration: 'festival lanterns and long feast tables full of food and mugs, banners, musicians as distant silhouettes seen from behind, confetti of flower petals in golden light',
    'knows-dungeon': 'a rough hand-drawn map, mugs, a dagger pinning the parchment and a candle on a scarred wooden table seen from above, empty chairs pushed back',
    'prisoner-free': 'an open iron cage with broken chains and a dropped key, warm light flooding from the doorway, straw and footprints on the stone floor, no people in foreground',
  }[situation] || (situation.startsWith('combat') ? 'tense battle scene, detailed drawn weapons, shields, armor and creature silhouettes in the midground, kicked-up dust, sparks, splintered wood and torchlight, fighters and monsters as distant dynamic silhouettes mid-motion with readable poses, overturned furniture, scattered debris and dramatic rim light'
    : situation.startsWith('encounter') ? 'tense trail or threshold, fog and long shadows, broken branches, fresh tracks and claw marks in the mud, crows taking flight, a detailed creature silhouette barely visible between trees or stone arches, danger approaching unseen' : '');
  const prompt = `${stage.prompt}${situationPrompt ? ', ' + situationPrompt : ''}, ${TABLE_IMAGE_STYLE}, ${SCENE_IMAGE_STYLE}`;
  let seed = 0; for (const ch of key) seed = (seed * 31 + ch.charCodeAt(0)) % 100000;
  const url = registerGeneratedImage({ prompt, seed, width: 1280, height: 720, kind: 'scene', label: `scene:${key}` });
  story.sceneImage = { key, url, prompt, seed, fallback: stage.image, generatedAt: Date.now() };
  return story.sceneImage;
}
// Retratos no quadro de cena: QUALQUER NPC ou criatura falando/mencionado
// na narração atual aparece com imagem e nome. Marta, Élio e goblin usam os
// retratos oficiais locais; os demais ganham retrato gerado detalhado e
// realista (URL determinística, com arte local de reserva se a geração
// falhar/demorar). Na narração seguinte, sem menção, scene.portraits volta
// vazio e o cliente restaura a imagem normal do cenário.
// Identidade visual FIXA de cada NPC secundário e criatura: idade, rosto,
// cabelo, roupa, equipamento e expressão sempre iguais, para o retrato
// gerado (Cloudflare FLUX/Pollinations) mostrar a MESMA pessoa/criatura no
// estilo padronizado da Marta e do Élio. Descrição em inglês porque o
// modelo de imagem entende melhor; a versão em português que o Mestre IA
// recebe fica em NPC_APPEARANCE_PT, logo abaixo.
const PORTRAIT_DESCRIPTIONS = {
  marta: 'Marta, the red-haired tavern keeper of the Golden Boar, behind the counter holding an iron mug',
  elio: 'Elio, the hunter in a green cloak with a crossbow, quiver of arrows and tired eyes that saw tracks in the woods',
  tomas: 'Tomas, a 58-year-old medieval village mayor, round worried face, short grey beard, thinning grey hair, simple brown wool tunic with a brass mayor chain, clutching a rolled parchment and the village key, hands wrung with worry, kind honest expression',
  bruna: 'Bruna, a 41-year-old medieval blacksmith woman and worried mother, strong muscular arms, square jaw, warm brown eyes, dark chestnut hair in a practical braid with loose strands, soot smudges on her cheek and forearms, worn leather blacksmith apron over a rolled-sleeve linen shirt, heavy forge hammer resting on her shoulder, iron tongs at her belt, glowing forge and anvil softly blurred behind her, determined protective expression',
  rak: 'Rak, a vain goblin chief with a stolen sacred medallion, scrap-metal crown, crooked teeth and a cowardly grin',
  pipo: 'Pipo, a 15-year-old blacksmith apprentice boy, thin face with soot on his nose, messy dark blond hair, torn patched shirt and a small leather apron, clutching a heavy iron key, frightened but brave expression',
  iara: 'Iara, a 27-year-old druid woman, olive skin, long dark hair braided with green leaves and wooden beads, green eyes, layered green and brown cloth and leather clothing, living-wood staff, small herb pouch and bone amulet, stubborn protective expression, misty forest behind her',
  breno: 'Breno, a 46-year-old lumberjack foreman, weathered square face, thick dark beard with grey streaks, short cropped hair, heavy wool shirt with rolled sleeves, leather suspenders, wood axe resting on his shoulder, calloused hands, rude but honest worried expression',
  coruja: 'Coruja Velha, a 190-year-old half-elf elder woman, fine wrinkles, long silver hair, wise amber eyes, layered earth-tone shawls with feathers and wooden beads, carved walking staff, a small owl perched on her shoulder, serene knowing expression',
  'espirito-seiva': 'the Sap Spirit, an ancient presence of twisted roots and cracked bark forming a gaunt humanoid shape, glossy black sap flowing like veins, hollow glowing eyes, dead grey leaves in its branches',
  thrain: 'Thrain, a 210-year-old dwarf clan patriarch, broad weathered face, long iron-grey beard braided with iron rings, ceremonial clan armor with engraved runes, ancestral war hammer, stern proud expression, stone hall behind him',
  dagna: 'Dagna, a 95-year-old dwarf engineer woman, round face, copper-red hair in two braids, brass goggles pushed up on her forehead, tool apron over a work shirt, rolled tunnel map under one arm, heavy wrench in hand, clever impatient expression',
  pip: 'Pip, a small cowardly kobold miner, rusty red scales, narrow snout, huge frightened amber eyes, crooked miner helmet with a candle, tiny pickaxe and scrap armor',
  sefira: 'Sefira, a 24-year-old guide woman in a shadowy purple-towered city, tired brave face, long black hair under a thin veil, dark traveling cloak, shuttered lantern in hand, sad determined expression',
  'mercador-nomes': 'the Merchant of Names, an elegant sinister 50-year-old man, sharp cheekbones, slicked black hair with a silver streak, dark velvet coat with silver embroidery, many rings, holding a huge ledger of names and a black quill, secret-selling smile',
  'madre-veu': 'Madre Veu, a 44-year-old priestess and former adventurer, pale thoughtful face, dark hair under a purple veil with small silver bells, layered violet robes with cult symbols, old sword scar on her chin, hesitant conflicted expression',
  'capita-mare': 'Capita Mare, a 38-year-old experienced pirate captain woman, sun-weathered face, dark hair in a sea braid, salt-worn navy captain coat, cutlass at her belt, captain hat, storm-grey eyes, defiant expression, foggy harbor behind her',
  'tomas-mar': 'Tomas do Mar, a 67-year-old lighthouse keeper, grey beard, deep wrinkles, oilskin coat, holding a lighthouse lantern and twisting his cap in his hands, anxious kind expression, fog and sea behind him',
  lirien: 'Lirien, a 320-year-old elf ambassador woman, serene fine features, long pale gold hair, silver-blue layered robes with an elven jewel brooch, calm diplomatic expression, clear towers and lake softly blurred behind her',
  'espirito-da-seiva': 'the Sap Spirit, an ancient presence of twisted roots and cracked bark forming a gaunt humanoid shape, glossy black sap flowing like veins, hollow glowing eyes, dead grey leaves in its branches',
  'coruja-velha': 'Coruja Velha, a 190-year-old half-elf elder woman, fine wrinkles, long silver hair, wise amber eyes, layered earth-tone shawls with feathers and wooden beads, carved walking staff, a small owl perched on her shoulder, serene knowing expression',
  'mercador-de-nomes': 'the Merchant of Names, an elegant sinister 50-year-old man, sharp cheekbones, slicked black hair with a silver streak, dark velvet coat with silver embroidery, many rings, holding a huge ledger of names and a black quill, secret-selling smile',
  'capita-mare': 'Capita Mare, a 38-year-old experienced pirate captain woman, sun-weathered face, dark hair in a sea braid, salt-worn navy captain coat, cutlass at her belt, captain hat, storm-grey eyes, defiant expression, foggy harbor behind her',
  'tomas-do-mar': 'Tomas do Mar, a 67-year-old lighthouse keeper, grey beard, deep wrinkles, oilskin coat, holding a lighthouse lantern and twisting his cap in his hands, anxious kind expression, fog and sea behind him',
  goblin: 'a goblin scout with detailed green skin, long pointed ears, amber eyes, crooked teeth, worn leather hood and a scimitar',
  kobold: 'a kobold miner with rusty scales, narrow snout, large eyes, pickaxe and scrap-metal armor',
  wolf: 'a real wild grey wolf, a four-legged animal with thick wet grey fur, intelligent amber eyes, bared fangs, scarred muzzle and muddy paws, standing on a forest trail, absolutely not a human, no clothes, no human face',
  dragon: 'an ancient majestic dragon with detailed scales, curved horns, glowing eyes and smoke curling from its nostrils',
  ogre: 'a huge ogre with thick grey-green skin, heavy jaw, small deep eyes, tree-trunk club and patched leather clothes',
  orc: 'an orc warrior with lower tusks, grey-green skin, battle scars, braided black hair and leather and iron armor',
  troll: 'a tall troll with warty green skin, long arms, claws and a hungry stare under a stone bridge',
  giant: 'a colossal giant with a weathered beard, fur and hide clothing, wind-burned skin and an enormous axe, ancient eyes',
  undead: 'an undead skeleton warrior in corroded ancient armor, empty glowing eye sockets and torn funerary cloth',
  elemental: 'a primordial elemental of cracked stone, magma, wind and arcane energy swirling into a humanoid shape',
  cultist: 'a cultist in a purple veil and robe with a ritual bell, curved dagger, embroidered symbols and fanatical eyes',
  pirate: 'a fog pirate with a cutlass, wet salt-stained coat, headscarf and a naval battle scar',
  guard: 'a medieval village guard with a spear, simple iron helmet, worn tabard and tense expression',
  spider: 'a giant spider with a detailed hairy carapace, multiple glossy eyes, venom fangs and webs in the darkness, absolutely not a human',
  bear: 'a huge brown bear with thick fur, scars, long claws and visible breath in the cold forest, a real animal, absolutely not a human',
  boar: 'a wild boar with curved tusks, coarse bristles, mud on its snout and furious eyes, a real animal, absolutely not a human',
  snake: 'a giant serpent with iridescent scales, forked tongue and hypnotic eyes, a real animal, absolutely not a human',
  minotaur: 'a muscular minotaur with enormous curved horns, a brass nose ring, battle axe and scarred hide',
  witch: 'a forest witch woman in a dark patched cloak, grey-streaked hair, herb bundles and bone amulets, penetrating eyes, crooked cottage softly blurred behind her',
};
// A mesma identidade em português, para o Mestre IA descrever cada NPC
// secundário sempre igual (idade, rosto, cabelo, roupa, equipamento,
// expressão) — a história e a imagem contam a mesma pessoa.
const NPC_APPEARANCE_PT = {
  marta: 'Marta, taverneira ruiva do Javali Dourado, atrás do balcão com caneca de ferro (retrato oficial)',
  elio: 'Élio, caçador de manto verde com besta, aljava e olhar cansado (retrato oficial)',
  tomas: 'Tomás, prefeito de 58 anos, rosto redondo preocupado, barba grisalha curta, túnica marrom simples com corrente de latão, pergaminho e chave da vila nas mãos torcidas de preocupação',
  bruna: 'Bruna, ferreira de 41 anos e mãe preocupada, braços fortes, mandíbula quadrada, olhos castanhos, cabelo castanho-escuro em trança prática, fuligem na bochecha e nos antebraços, avental de couro de ferreira sobre camisa de linho de mangas enroladas, martelo de forja no ombro e tenaz no cinto, expressão determinada e protetora; o lugar dela é a forja, com bigorna e brasas',
  rak: 'Rak, chefe goblin vaidoso com medalhão sagrado roubado, coroa de sucata, dentes tortos e sorriso covarde',
  pipo: 'Pipo, aprendiz de ferreiro de 15 anos, rosto magro com fuligem no nariz, cabelo loiro-escuro bagunçado, camisa remendada e aventalzinho de couro, chave pesada na mão, assustado mas corajoso',
  iara: 'Iara, druida de 27 anos, pele morena, cabelo escuro trançado com folhas e contas de madeira, olhos verdes, roupas verdes e marrons de tecido e couro, cajado de madeira viva e olhar teimoso',
  breno: 'Breno, capataz lenhador de 46 anos, rosto quadrado curtido, barba espessa com fios grisalhos, camisa de lã de mangas enroladas, suspensórios de couro, machado de lenha no ombro e mãos calejadas',
  coruja: 'Coruja Velha, anciã meio-elfa de 190 anos, rugas finas, cabelos prateados longos, xales terrosos com penas e contas, cajado entalhado e uma corujinha no ombro',
  thrain: 'Thrain, patriarca anão de 210 anos, barba grisalha longa trançada com anéis de ferro, armadura cerimonial do clã com runas e martelo ancestral, expressão severa e orgulhosa',
  dagna: 'Dagna, engenheira anã de 95 anos, rosto redondo, cabelo ruivo-cobre em duas tranças, óculos de latão na testa, avental de ferramentas, mapa de túneis e chave pesada na mão',
  pip: 'Pip, kobold mineiro pequeno e covarde, escamas enferrujadas, focinho estreito, olhos âmbar arregalados, capacete de mineiro torto com vela e picaretinha',
  sefira: 'Sefira, guia de 24 anos, rosto cansado e corajoso, cabelo preto longo sob véu fino, manto escuro de viagem e lanterna velada na mão',
  'mercador-nomes': 'Mercador de Nomes, homem elegante e sinistro de 50 anos, maçãs do rosto afiadas, cabelo preto penteado com mecha prateada, casaco de veludo escuro bordado a prata, muitos anéis, livro enorme de nomes e pena negra',
  'madre-veu': 'Madre Véu, sacerdotisa de 44 anos e antiga aventureira, rosto pálido pensativo, véu roxo com sininhos de prata, vestes violetas com símbolos de culto e cicatriz antiga de espada no queixo',
  'capita-mare': 'Capitã Maré, pirata experiente de 38 anos, rosto curtido de sol, cabelo escuro em trança de mar, casaco de capitã gasto pelo sal, sabre no cinto e olhar de tempestade',
  'tomas-mar': 'Tomás do Mar, faroleiro de 67 anos, barba grisalha, rugas profundas, casaco encerado, lanterna de farol na mão e chapéu torcido entre os dedos',
  lirien: 'Lirien, embaixadora élfica de 320 anos, traços finos e serenos, cabelo loiro-claro longo, mantos azul-prateados com broche de joia élfica e postura diplomática calma',
};
const CREATURE_PORTRAITS = [
  { id: 'rak', name: 'Rak, o chefe goblin', short: 'Rak', role: 'Chefe goblin', pattern: /\b(rak|chefe goblin|chefe dos goblins)\b/i },
  { id: 'goblin', name: 'Goblin', short: 'Goblin', role: 'Criatura goblin', pattern: /\bgoblins?\b|\bgoblina\b/i },
  { id: 'kobold', name: 'Kobold', short: 'Kobold', role: 'Criatura kobold', pattern: /\bkobolds?\b/i },
  { id: 'wolf', name: 'Lobo', short: 'Lobo', role: 'Fera da floresta', pattern: /\blobos?\b/i },
  { id: 'dragon', name: 'Dragão', short: 'Dragão', role: 'Dragão antigo', pattern: /\bdrag(?:ão|ões|ao|oes|oa)\b/i },
  { id: 'ogre', name: 'Ogro', short: 'Ogro', role: 'Gigante ogro', pattern: /\bogr[oa]s?\b/i },
  { id: 'orc', name: 'Orc', short: 'Orc', role: 'Guerreiro orc', pattern: /\borcs?\b|\borca\b/i },
  { id: 'troll', name: 'Troll', short: 'Troll', role: 'Troll faminto', pattern: /\btrolls?\b|\btrasgos?\b/i },
  { id: 'giant', name: 'Gigante', short: 'Gigante', role: 'Gigante colossal', pattern: /\bgigantes?\b/i },
  { id: 'undead', name: 'Morto-vivo', short: 'Morto-vivo', role: 'Morto-vivo', pattern: /\b(esqueletos?|zumbis?|vampiros?|mortos?-vivos?|mortas?-vivas?|lich|fantasmas?|apariç(?:ão|ões)|aparic(?:ao|oes))\b/i },
  { id: 'elemental', name: 'Elemental', short: 'Elemental', role: 'Elemental primordial', pattern: /\b(elementais|elemental|demônios?|demonios?|diab[oa]s?)\b/i },
  { id: 'cultist', name: 'Cultista', short: 'Cultista', role: 'Cultista do véu roxo', pattern: /\bcultistas?\b/i },
  { id: 'pirate', name: 'Pirata', short: 'Pirata', role: 'Pirata da névoa', pattern: /\bpiratas?\b/i },
  { id: 'guard', name: 'Guarda', short: 'Guarda', role: 'Guarda da vila', pattern: /\bguardas?\b/i },
  { id: 'spider', name: 'Aranha gigante', short: 'Aranha gigante', role: 'Aranha gigante', pattern: /\baranhas?(?:\s+gigantes?)?\b/i },
  { id: 'bear', name: 'Urso', short: 'Urso', role: 'Fera da mata', pattern: /\burs[oa]s?\b/i },
  { id: 'boar', name: 'Javali', short: 'Javali', role: 'Fera selvagem', pattern: /\bjava(?:li|lis)\b/i },
  { id: 'snake', name: 'Serpente', short: 'Serpente', role: 'Serpente gigante', pattern: /\b(serpentes?|cobras?)\b/i },
  { id: 'minotaur', name: 'Minotauro', short: 'Minotauro', role: 'Minotauro', pattern: /\bminotauros?\b/i },
  { id: 'witch', name: 'Bruxa', short: 'Bruxa', role: 'Bruxa da mata', pattern: /\bbrux[oa]s?\b/i },
];
const escapeRegExp = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const portraitSlug = (value) => String(value || 'npc').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'npc';
function generatedPortraitUrl(entity, campaignId = '') {
  const subject = entity.description || PORTRAIT_DESCRIPTIONS[entity.id]
    || `${entity.name}${entity.role ? `, ${entity.role}` : ''}, personagem de fantasia medieval com roupas, equipamento e expressão próprios`;
  const prompt = entity.animal
    ? `live-action photorealistic cinematic fantasy animal portrait of ${subject}, the same exact companion animal with the same markings and expression every time, photographed like a real film still, ${TABLE_IMAGE_STYLE}, full head and body visible with generous space around the animal, expressive eyes, detailed fur feathers or scales, natural anatomy, torchlit medieval environment softly blurred in the background, warm golden practical light against cool shadows, muted medieval color palette, ultra detailed, 85mm portrait lens, shallow depth of field, absolutely no human, no person, no anime, no cartoon, no illustration, no CGI game render, no deformed anatomy, no extra legs, no text, no watermark, no logo, no modern objects`
    : `live-action photorealistic cinematic fantasy portrait of ${subject}, the same exact character with the same face, hair, clothes and equipment every time, photographed like a real film still, ${TABLE_IMAGE_STYLE}, `
    + 'head and shoulders with the full face inside the frame, generous headroom, forehead and chin fully visible, '
    + 'face centered and never cropped, expressive eyes, natural skin pores and imperfections, detailed hair, fabric, leather and metal textures, '
    + 'characterful natural anatomy, torchlit medieval environment softly blurred in the background, '
    + 'warm golden practical light against cool shadows, muted medieval color palette, ultra detailed, '
    + '85mm portrait lens, shallow depth of field, '
    + 'absolutely no anime, no manga, no cartoon, no illustration, no digital painting, no CGI game render, no doll-like face, '
    + 'no deformed face, no extra fingers, no text, no watermark, no logo, no modern objects';
  const key = `${campaignId}:${entity.id}:${entity.name}:retrato-v4-identidade-fixa`;
  let seed = 0; for (const ch of key) seed = (seed * 31 + ch.charCodeAt(0)) % 100000;
  return registerGeneratedImage({ prompt, seed, width: 1024, height: 1024, kind: 'portrait',
    label: `portrait:${entity.id}:retrato-v4-identidade-fixa` });
}
function entityPortrait(entity, campaignId = '') {
  const official = entity.id === 'marta' ? '/npc-marta.jpg'
    : entity.id === 'elio' ? '/npc-elio.jpg'
    : ['goblin', 'rak'].includes(entity.id) ? '/goblin.jpg' : null;
  const localArt = typeof entity.art === 'string' && entity.art.startsWith('/') ? entity.art : null;
  const generated = !official && !(localArt && /\.(jpg|jpeg|png)$/i.test(localArt));
  const art = official || (generated ? generatedPortraitUrl(entity, campaignId) : localArt);
  const artFallback = official ? (entity.id === 'goblin' || entity.id === 'rak' ? '/goblin.svg' : '/aventureiro.svg')
    : localArt || (entity.kind === 'pet' ? '/pet.svg' : entity.kind === 'creature' ? '/goblin.svg' : '/aventureiro.svg');
  return { id: entity.id, name: entity.name, short: entity.short || entity.name,
    role: entity.role || '', kind: entity.kind || 'npc', art, artFallback,
    artFocus: entity.artFocus || { x: 50, y: entity.id === 'goblin' || entity.id === 'rak' ? 28 : 20 },
    generated, official: !!official, imageKey: generated ? generatedImageKeyFromUrl(art) : null,
    alt: `${official ? 'Retrato oficial' : 'Retrato'} de ${entity.name}` };
}
function npcPortrait(npc, campaignId = '') { return entityPortrait({ ...npc, kind: 'npc' }, campaignId); }
// Retrato do personagem do JOGADOR no quadro de interação: a foto própria
// dele manda; sem foto, retrato padrão da classe/espécie (gerado detalhado,
// com reserva local se a geração falhar — o cliente só mostra depois de
// validar o carregamento, nunca placeholder do serviço).
function playerPortrait(room, c) {
  if (!c) return null;
  ensureCharacter(c);
  const campaignId = campaignOf(room).id;
  const own = validPhoto(c.photo) ? c.photo
    : (/^\/(?!img\/)[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(String(c.photo || '')) ? c.photo : '');
  const role = `${c.cls || 'Aventureiro'}${c.level ? ` · nível ${c.level}` : ''}`;
  if (own) return { id: `player-${c.id}`, charId: c.id, name: c.name,
    short: String(c.name || '').split(/[\s,]+/)[0], role, kind: 'player',
    art: own, artFallback: DEFAULT_PHOTOS[c.id] || '/aventureiro.svg',
    artFocus: c.photoFocus || { x: 50, y: 18 }, generated: false,
    official: !!DEFAULT_PHOTOS[c.id] && own === DEFAULT_PHOTOS[c.id],
    alt: `Foto de ${c.name}` };
  const appearance = appearanceText(c);
  const entity = { id: `player-${c.id}`, name: c.name, role, kind: 'player',
    description: `${c.name}, ${c.species || 'aventureiro'} ${c.cls || ''} de fantasia medieval`
      + `${c.subclass ? ` (${c.subclass})` : ''}${appearance ? `, ${appearance}` : ''}`
      + ', roupas e equipamento típicos da classe, expressão determinada' };
  return { ...entityPortrait(entity, campaignId), charId: c.id,
    short: String(c.name || '').split(/[\s,]+/)[0],
    artFallback: '/aventureiro.svg', alt: `Retrato de ${c.name}` };
}
function petPortrait(room, c) {
  const pet = derivedPet(c);
  if (!pet) return null;
  const species = petSpecies(pet.speciesId);
  const role = `Pet de ${c.name} · ${species.name} nível ${pet.level} · ${pet.hp}/${pet.maxHp} PV${pet.unconscious ? ' · inconsciente' : ''}`;
  if (validPhoto(pet.photo)) return { id: `pet-${c.id}`, charId: c.id, pet: true,
    name: pet.name, short: pet.name, role, kind: 'pet', art: pet.photo,
    artFallback: '/pet.svg', artFocus: pet.photoFocus || { x: 50, y: 35 },
    generated: false, official: false, alt: `Foto de ${pet.name}, ${species.name} de ${c.name}` };
  const entity = { id: `pet-${c.id}-${species.id}`, name: pet.name, short: pet.name,
    role, kind: 'pet', animal: true,
    description: `${pet.name}, ${species.appearance}, companion of ${c.name}` };
  return { ...entityPortrait(entity, campaignOf(room).id), charId: c.id, pet: true,
    artFallback: '/pet.svg', alt: `Retrato de ${pet.name}, ${species.name} de ${c.name}` };
}
function petsPresent(room) {
  return presentCharacters(room).filter((c) => derivedPet(c)?.hp > 0 || derivedPet(c));
}
function petMentionedInText(room, text) {
  const t = String(text || '').toLowerCase();
  const out = [];
  for (const c of presentCharacters(room)) {
    const pet = derivedPet(c);
    if (!pet) continue;
    const species = petSpecies(pet.speciesId);
    const nameAt = t.indexOf(pet.name.toLowerCase());
    const speciesAt = t.indexOf(species.name.toLowerCase());
    const ownerAt = t.indexOf(String(c.name).split(/[\s,]+/)[0].toLowerCase());
    const petContext = /(meu pet|pet de|companheir|ao lado|no ombro|junto dele|junto dela|domesticad)/.test(t);
    if (nameAt >= 0) out.push({ owner: c, pet, at: nameAt });
    else if (speciesAt >= 0 && (petContext || (ownerAt >= 0 && Math.abs(ownerAt - speciesAt) < 90)))
      out.push({ owner: c, pet, at: speciesAt });
  }
  return out.sort((a, b) => a.at - b.at);
}
function portraitRoleFromName(name, fallback = '') {
  const parts = String(name || '').split(',');
  return fallback || (parts.length > 1 ? parts.slice(1).join(',').trim() : '');
}
function portraitCandidates(room) {
  const campaign = campaignOf(room);
  const named = [
    ...(campaign.id === DEFAULT_CAMPAIGN_ID ? NPCS : []),
    ...(campaign.npcDefs || []),
    ...ensureStory(room).customNpcs.map((n) => ({ ...n, short: n.name.split(' ')[0] })),
  ].map((npc) => ({ ...npc, kind: 'npc', role: npc.role || portraitRoleFromName(npc.name),
    aliases: [...new Set([npc.short, npc.name, String(npc.name || '').split(',')[0],
      npc.id === 'marta' ? 'taverneira' : '', npc.id === 'elio' ? 'caçador' : '',
      npc.id === 'tomas' ? 'prefeito' : '', npc.id === 'bruna' ? 'ferreira' : '',
      npc.id === 'capita-mare' ? 'Capitã Maré' : '', npc.id === 'mercador-nomes' ? 'Mercador de Nomes' : '']
      .filter(Boolean))] }));
  const combat = (room.combat?.monsters || []).map((monster) => {
    const known = named.find((n) => n.id === monster.npcId);
    const creature = CREATURE_PORTRAITS.find((c) => c.pattern.test(monster.name || ''));
    return { ...(known || {}), id: monster.npcId || creature?.id || portraitSlug(monster.name),
      name: monster.name, short: monster.short || known?.short || monster.name,
      role: monster.hp <= 0 ? 'Derrotado em combate' : (known?.role || creature?.role || 'Em combate'),
      kind: known ? 'npc' : 'creature', art: monster.art, artFocus: monster.artFocus,
      aliases: [...new Set([monster.name, monster.short, known?.short].filter(Boolean))],
      monsterId: monster.id, hp: monster.hp };
  });
  const creatures = CREATURE_PORTRAITS.map((c) => ({ ...c, kind: 'creature', aliases: [c.short, c.name] }));
  return [...combat, ...named, ...creatures];
}
// Criatura só entra no quadro quando está DE VERDADE na cena: falando,
// atacando, surgindo, encarando, presente no caminho. Adjetivo, metáfora,
// título de personagem e assunto de conversa NÃO invocam criatura —
// "o gigante loiro de Unjatran" é o Ulfjorn, "Espírito do Lobo" é o título
// dele, "Taverna do Javali Dourado" é o lugar, "criado por lobos" é
// background, "caçar os goblins" é objetivo. Era o falso positivo do print
// (Gigante + Lobo ao lado da Marta, no lugar do jogador).
const CREATURE_PRESENT_AFTER = /^\s*(?:(?:\w+mente|colossal|enorme|faminto|faminta|selvagem|antigo|antiga|de\s+\w+)\s+){0,2}(?:surge|surgem|aparece|aparecem|avança|avançam|ataca|atacam|rosna|rosnam|grita|gritam|diz|dizem|fala|falam|pergunta|responde|corre|correm|salta|saltam|cercam?|bloqueia|encara|encaram|fareja|morde|mordem|arranha|voa|voam|pousa|sai|saem|entra|entram|está|estão|espera|esperam|observa|observam|aponta|apontam|ergue|levanta|ri|riem|chora|dorme|acorda|cai|caem|foge|fogem|persegue|perseguem|vigia|segura|empunha|mostra|abre|fecha|bate|golpeia|atira|lança|uiva|uivam|late|grunhe|silva|pisa|quebra|derruba|agarra|empurra|cospe|respira|treme|recua|avistad[oa]s?)\b/i;
const CREATURE_PRESENT_BEFORE = /(?:\bhá|\bexistem?|\bsurge|\bsurgem|\baparece|\baparecem|\bveem|\bvê|\bavistam|\bencontram|\bdiante de (?:vocês|voce|você)|\bà frente|\bno caminho|\bna porta|\bna trilha|\bna entrada)\b[^.!?;]{0,60}$/i;
function creatureMentionIsPresent(room, candidate, match, text) {
  if (candidate.monsterId) return true; // em combate: está na cena
  // Pet não é criatura inimiga: "Fang, lobo de Ulfjorn" / "urso domesticado
  // ao lado dele" mostra o pet, nunca um lobo/urso selvagem genérico.
  const petSpeciesByCreature = { wolf: 'lobo', dragon: 'mini-dragao', bear: 'urso',
    boar: 'javali', snake: 'serpente', spider: 'aranha' };
  const petSpeciesId = petSpeciesByCreature[candidate.id];
  if (petSpeciesId) {
    const sentence = String(text || '').slice(Math.max(0, match.index - 90), match.index + match[0].length + 90).toLowerCase();
    const ownPet = presentCharacters(room).some((c) => derivedPet(c)?.speciesId === petSpeciesId
      && (sentence.includes(derivedPet(c).name.toLowerCase())
        || /(pet|companheir|domesticad|ao lado|junto|de [a-zà-ÿ]+,|do dono|da dona)/.test(sentence)));
    const wild = /(selvagem|faminto|faminta|inimigo|inimiga|ataca|atacam|cercam|rosna para|avança contra|avanca contra)/.test(sentence)
      && !/(pet|companheir|domesticad|ao lado)/.test(sentence);
    if (ownPet && !wild) return false;
  }
  const start = match.index, end = match.index + match[0].length;
  // Trecho dentro do nome/título de um personagem presente nunca é criatura.
  for (const c of presentCharacters(room)) {
    const names = [c.name, String(c.name || '').split(',').slice(1).join(',').trim()].filter(Boolean);
    for (const name of names) {
      const re = new RegExp(escapeRegExp(name), 'gi');
      for (const nm of text.matchAll(re))
        if (start >= nm.index && end <= nm.index + nm[0].length) return false;
    }
  }
  const sentenceStart = Math.max(text.lastIndexOf('.', start - 1), text.lastIndexOf('!', start - 1),
    text.lastIndexOf('?', start - 1), text.lastIndexOf(';', start - 1)) + 1;
  const sentenceEndRaw = text.slice(end).search(/[.!?;]/);
  const sentence = text.slice(sentenceStart, sentenceEndRaw < 0 ? text.length : end + sentenceEndRaw);
  const rel = start - sentenceStart;
  const before = sentence.slice(0, rel), after = sentence.slice(rel + match[0].length);
  const around = `${before.slice(-70)} ${match[0]} ${after.slice(0, 70)}`;
  // Título/metáfora/comparação/background/lugar/assunto: não está na cena.
  if (/(?:espírito|espirito|alma|coração|coracao|olhar|fome|força|forca|nome|título|titulo|brasão|brasao|estátua|estatua|desenho|pintura|mapa|como um|como uma|feito um|feito uma|parece um|parece uma|criado por|criada por|intimidade com|língua d|lingua d|taverna do|taverna da|trilha d|pegadas? d|rastros? d|cheiro d|marcas? d|caçar|caçarem|derrotar|falar (?:sobre|d)|conta (?:sobre|d)|história d|historia d|medo d|ameaça d|ameaca d)\b[^.!?;]{0,45}$/i.test(before.slice(-90)))
    return false;
  if (candidate.id === 'boar' && /javali dourado/i.test(around)) return false;
  if (candidate.id === 'goblin' && /goblins de pedra alta/i.test(around)) return false;
  // "gigante" como descrição de pessoa/coisa: "gigante loiro", "bárbaro
  // gigante", "sombra gigante", "estatura de gigante" — só é criatura com
  // ação/presença própria logo em seguida.
  if (candidate.id === 'giant') {
    if (/(?:bárbaro|barbaro|homem|mulher|sombra|estatura|figura|porte|tamanho|força|forca)\s+$/i.test(before.slice(-40)))
      return false;
    if (/^\s+(?:loiro|loira|ruivo|ruiva|moreno|morena|alto|alta|de\s+(?:dois|duas|\d)|de\s+unjatran|de\s+barba)\b/i.test(after)
      && !CREATURE_PRESENT_AFTER.test(after.replace(/^\s+\w+(?:\s+de\s+\w+)?/, ''))) return false;
  }
  if (candidate.id === 'wolf'
    && /(?:espírito|espirito|alma|coração|coracao|olhar)\s+(?:do|de|da)\s+$/i.test(before.slice(-40)))
    return false;
  // Presença de verdade: verbo de ação/fala da criatura logo depois dela,
  // ou percepção/presença logo antes ("há dois lobos", "veem um dragão").
  if (CREATURE_PRESENT_AFTER.test(after.slice(0, 90))) return true;
  if (CREATURE_PRESENT_BEFORE.test(before.slice(-90))) return true;
  // Quantidade + lugar ("dois goblins na porta", "um lobo ao lado da trilha").
  if (/\b(?:um|uma|dois|duas|três|tres|quatro|cinco|vários|varios|alguns|algumas)\s+$/i.test(before.slice(-30))
    && /^\s+(?:na|no|ao lado|diante|atrás|atras|perto|sobre|entre|embaixo)\b/i.test(after)) return true;
  return false;
}
// Quem está interagindo agora (para a foto do jogador entrar no quadro ao
// lado do NPC/criatura): ator guardado na narração, teste pendente, combate
// (atacante/alvo jogador) ou personagem nomeado na narração.
function actingPlayer(room, text = '') {
  const present = presentCharacters(room);
  const byId = (id) => present.find((c) => c.id === id) || null;
  const clash = room.combat?.lastClash;
  const ids = [room.narration?.actorId, room.pendingTest?.charId,
    clash?.attackerKind === 'player' ? clash.attackerId : null,
    clash?.targetKind === 'player' ? clash.targetId : null,
    clash?.attackerKind === 'pet' || clash?.targetKind === 'pet' ? clash.ownerId : null,
    room.combat?.order?.[room.combat.idx]?.charId, room.sceneActorId];
  for (const id of ids) { const c = id && byId(id); if (c) return c; }
  // Apelido/descrição da interpretação aponta para o personagem REAL do
  // jogador, nunca para imagem aleatória de criatura: "gigante loiro",
  // "Espírito do Lobo", "grandão/grandalhão" e "troglodita" são o Ulfjorn
  // (foto que ele usa), não um Gigante/Lobo gerado.
  const nickname = /\b(grandão|grandalhão|grandao|grandalhao|troglodita|gigante loir[oa]|espírito do lobo|espirito do lobo|bárbaro|barbaro)\b/i.exec(text);
  if (nickname) {
    const titled = present.find((c) => /espírito do lobo|espirito do lobo/i.test(c.name || '')
      && /lobo/i.test(nickname[0]));
    if (titled) return titled;
    const barbarian = present.filter((c) => /bárbaro|barbaro/i.test(c.cls || ''));
    if (barbarian.length === 1) return barbarian[0];
    const current = byId(currentCharId(room)) || byId(room.sceneActorId);
    if (current) return current;
    if (barbarian.length) return barbarian[0];
  }
  let best = null;
  for (const c of present) {
    const first = String(c.name || '').split(/[\s,]+/)[0];
    if (!first || first.length < 3) continue;
    const match = new RegExp(`(?<![A-Za-zÀ-ÿ])${escapeRegExp(first)}(?![A-Za-zÀ-ÿ])`, 'i').exec(text);
    if (match && (!best || match.index < best.index)) best = { c, index: match.index };
  }
  return best?.c || null;
}
// NPC nomeado só entra no quadro se estiver presente/falando/interagindo
// na cena. Mera citação no objetivo/background não basta: Pipo sequestrado
// citado na abertura ("resgatar o Pipo") e Bruna citada como mãe dele não
// estão na taverna — retrato deles ali é erro (print do Gabriel).
function npcMentionIsPresent(room, candidate, match, text) {
  if (candidate.monsterId) return true; // em combate: presente
  const start = match.index, end = match.index + match[0].length;
  const sentenceStart = Math.max(text.lastIndexOf('.', start - 1), text.lastIndexOf('!', start - 1),
    text.lastIndexOf('?', start - 1), text.lastIndexOf(';', start - 1)) + 1;
  const sentenceEndRaw = text.slice(end).search(/[.!?;]/);
  const sentence = text.slice(sentenceStart, sentenceEndRaw < 0 ? text.length : end + sentenceEndRaw);
  const rel = start - sentenceStart;
  const before = sentence.slice(0, rel), after = sentence.slice(rel + match[0].length);
  // Citação de objetivo/background/ausência: não está na cena.
  const absentCitation = /(?:objetivo|missão|missao|resgatar|salvar|procurar|encontrar|levaram|sequestraram|raptaram|desapareceu|desaparecido|sumiu|filho d|filha d|mãe d|mae d|pai d|falar sobre|conta sobre|ouviu falar|lembra d|saudade|preso|presa|sequestrado|sequestrada|refém|refem|cativo|cativa)\b[^.!?;]{0,60}$/i.test(before.slice(-100))
    || /^\s*(?:foi\s+)?(?:levado|levada|sequestrado|sequestrada|raptado|raptada|preso|presa|desapareceu|sumiu)\b/i.test(after);
  const stageId = stageOf(room).id;
  const placeHere = candidate.place && (candidate.place === stageId
    || (candidate.id === 'marta' && ['taverna', 'retorno'].includes(stageId))
    || (candidate.id === 'elio' && ['taverna', 'vila'].includes(stageId))
    || (candidate.id === 'pipo' && ['interior', 'chefe', 'retorno'].includes(stageId)));
  // Interação direta na frase: NPC agindo/falando ou jogador falando com ele.
  const npcActs = /^\s*(?:,\s*[^,]{0,40},)?\s*(?:diz|fala|responde|pergunta|grita|sussurra|cruza|olha|sorri|ergue|bate|seca|serve|entrega|aponta|abraça|segura|entra|surge|aparece|está|esta|espera|observa|chora|ri|acena|encara|mede|torce|procura vocês|vem|chega|volta|levanta|senta|apoia|limpa|enche|oferece|mostra|conta|explica|confessa|admite|avisa|pede|implora|retruca|cospe|negocia|anuncia|ordena|rosna)\b/i.test(after);
  const directed = /(?:agradece|agradecer|fala|conversa|pergunta|olha|aproxima|chega|entrega|abraça|beija|intimida|encara|encurrala|agarra|paga|oferece|mostra|conta|pede|implora|saúda|sauda|cumprimenta)\b[^.!?;]{0,45}$/i.test(before.slice(-80));
  const quoteNear = /["“«'‘][^"”»'’]{2,}["”»'’]/.test(text.slice(end, end + 260))
    && !/[.!?]\s+[A-ZÀ-Þ]/.test(text.slice(end, end + 120).replace(/^[^.!?]*[.!?]/, ''));
  if (absentCitation && !npcActs && !directed) return false;
  if (placeHere) return true;
  if (npcActs || directed) return true;
  if (quoteNear && /(?:diz|fala|responde|pergunta|grita|sussurra|cruza|olha|sorri|ergue|bate|seca|serve|entrega|aponta|encara|mede)\b/i.test(sentence)) return true;
  if (/\b(?:diante de vocês|diante de voce|diante de você|ao lado|na porta|no balcão|no balcao|na praça|na praca|aqui|presente)\b/i.test(after.slice(0, 80))) return true;
  return false;
}
function mentionedNpcPortraits(room) {
  const text = String(room.narration?.text || '');
  if (!text && !room.narration?.voiceSegments?.length) return [];
  // Abertura da campanha principal: o quadro apresenta quem está na cena —
  // jogadores presentes + Marta e Élio da taverna, sem exagero (máx. 3) e
  // sem criaturas citadas só no background/objetivo.
  if (room.narration?.kind === 'opening' && campaignOf(room).id === DEFAULT_CAMPAIGN_ID) {
    const first = presentCharacters(room)[0];
    const players = first ? [playerPortrait(room, first)] : [];
    const pet = first ? petPortrait(room, first) : null;
    const npcs = ['marta', 'elio'].filter((id) => !deadNpcById(room, id))
      .map((id) => npcPortrait(NPCS.find((n) => n.id === id), campaignOf(room).id));
    return [...players, ...(pet ? [pet] : []), ...npcs].slice(0, 3);
  }
  const campaign = campaignOf(room);
  const candidates = portraitCandidates(room);
  const found = [];
  const add = (candidate, at, span = 1, speaking = false) => {
    if (!candidate || deadNpcById(room, candidate.id)) return;
    found.push({ candidate, at, span, speaking,
      specificity: Math.max(...(candidate.aliases || [candidate.name]).map((a) => String(a).length)) });
  };
  // Falando manda: segmentos de voz já atribuem a fala (inclusive marcação
  // [voz:Nome] da IA), mesmo quando o nome não aparece fora das aspas.
  for (const [index, segment] of (room.narration?.voiceSegments || []).entries()) {
    if (!segment || segment.voice === 'narrator') continue;
    const speaker = String(segment.speaker || '').trim();
    const profile = String(segment.profile || '').trim();
    let candidate = candidates.find((c) => speaker && (c.aliases || []).some((a) =>
      new RegExp(`(?<![A-Za-zÀ-ÿ])${escapeRegExp(a)}(?![A-Za-zÀ-ÿ])`, 'i').test(speaker)))
      || candidates.find((c) => profile && (c.id === profile || c.id === profile.replace('-chief', '')));
    if (!candidate && speaker) candidate = { id: portraitSlug(speaker), name: speaker, short: speaker,
      role: segment.voice === 'monster' ? 'Criatura falando na cena' : 'NPC falando na cena',
      kind: segment.voice === 'monster' ? 'creature' : 'npc', aliases: [speaker] };
    if (!candidate && profile) candidate = CREATURE_PORTRAITS.find((c) => c.id === profile)
      ? { ...CREATURE_PORTRAITS.find((c) => c.id === profile), kind: 'creature' } : null;
    add(candidate, -1000 + index, 1, true);
  }
  for (const candidate of candidates) {
    if (candidate.pattern) {
      const re = new RegExp(candidate.pattern.source, candidate.pattern.flags.includes('g') ? candidate.pattern.flags : candidate.pattern.flags + 'g');
      for (const match of text.matchAll(re)) {
        // Criatura só com presença de verdade na cena (falando/atacando/
        // surgindo): adjetivo, metáfora, título do jogador, lugar,
        // background e objetivo não invocam retrato de criatura.
        if (!creatureMentionIsPresent(room, candidate, match, text)) continue;
        add(candidate, match.index, match[0].length); break;
      }
      continue;
    }
    for (const alias of candidate.aliases || [candidate.name]) {
      if (!alias || String(alias).length < 3) continue;
      const re = new RegExp(`(?<![A-Za-zÀ-ÿ])${escapeRegExp(alias)}(?![A-Za-zÀ-ÿ])`, 'gi');
      let added = false;
      for (const match of text.matchAll(re)) {
        // NPC ausente citado no objetivo/background (Pipo sequestrado,
        // Bruna mãe dele) não entra: só presente/falando/interagindo.
        if (!npcMentionIsPresent(room, candidate, match, text)) continue;
        add(candidate, match.index, match[0].length); added = true; break;
      }
      if (added) break;
    }
  }
  const accepted = [], usedIds = new Set(), spans = [];
  for (const item of found.sort((a, b) => a.at - b.at || b.specificity - a.specificity)) {
    const key = item.candidate.id || portraitSlug(item.candidate.name);
    if (usedIds.has(key)) continue;
    if (!item.speaking && spans.some(([start, end]) => item.at < end && item.at + item.span > start)) continue;
    usedIds.add(key); spans.push([item.at, item.at + item.span]);
    accepted.push(entityPortrait(item.candidate, campaign.id));
    if (accepted.length >= 3) break;
  }
  // Interação: a foto do personagem do jogador que está agindo entra no
  // quadro AO LADO do NPC/criatura (era o pedido do print: "era pra ser eu
  // aparecendo ali"). Sem NPC/criatura presente, volta a cena normal.
  const kind = room.narration?.kind || 'scene';
  // Quadro de cena do Gabriel: quem fala/age aparece JUNTO com o animal
  // dele, lado a lado e com nomes, no lugar da cena — e o NPC/monstro
  // interlocutor continua visível. Limite de 3 retratos: dono + pet + 1
  // interlocutor (o primeiro/falante), nunca uma multidão de retratos.
  const place = stageOf(room).place;
  const withPlace = (portrait) => portrait && place && !String(portrait.role || '').includes(place)
    ? { ...portrait, role: [portrait.role, `em ${place}`].filter(Boolean).join(' · ') }
    : portrait;
  const actorWithPet = (owner, others, petMentioned = false) => [playerPortrait(room, owner),
    petPortrait(room, owner) && { ...petPortrait(room, owner), petMentioned },
    ...companionsOf(room).map((c) => companionPortrait(room, c)), ...others]
    .filter(Boolean).slice(0, 3).map(withPlace);
  const mentionedPets = petMentionedInText(room, text);
  if (mentionedPets.length && !['answer', 'dmanswer', 'xp'].includes(kind)) {
    const { owner } = mentionedPets[0];
    const withoutGenericPet = accepted.filter((x) => !(x.kind === 'creature'
      && petSpecies(mentionedPets[0].pet.speciesId)?.name.toLowerCase().includes(String(x.short || '').toLowerCase())));
    return actorWithPet(owner, withoutGenericPet, true);
  }
  if (kind === 'opening') {
    const first = presentCharacters(room)[0];
    if (first) return actorWithPet(first, accepted);
    return accepted.slice(0, 3).map(withPlace);
  }
  if (!['answer', 'dmanswer', 'xp', 'levelup'].includes(kind)) {
    const actor = actingPlayer(room, text);
    // Com interlocutor: dono + pet + NPC/monstro. Sem interlocutor, mas
    // com pet: dono + pet apresentados na cena (nunca o pet sozinho).
    if (actor && (accepted.length || derivedPet(actor)))
      return actorWithPet(actor, accepted);
  }
  return accepted;
}
function presentNpcPortraits(room) {
  const campaign = campaignOf(room);
  const mentioned = mentionedNpcPortraits(room);
  const byId = new Map(mentioned.map((p) => [p.id, p]));
  if (campaign.id === DEFAULT_CAMPAIGN_ID) {
    const stageId = stageOf(room).id;
    if (['taverna', 'retorno'].includes(stageId) && !deadNpcById(room, 'marta'))
      byId.set('marta', npcPortrait(NPCS.find((n) => n.id === 'marta'), campaign.id));
    if (['taverna', 'vila'].includes(stageId) && !deadNpcById(room, 'elio'))
      byId.set('elio', npcPortrait(NPCS.find((n) => n.id === 'elio'), campaign.id));
  }
  for (const candidate of portraitCandidates(room).filter((c) => c.monsterId && c.hp > 0))
    if (!byId.has(candidate.id)) byId.set(candidate.id, entityPortrait(candidate, campaign.id));
  for (const comp of companionsOf(room)) {
    const portrait = companionPortrait(room, comp);
    if (!byId.has(portrait.id)) byId.set(portrait.id, portrait);
  }
  for (const c of presentCharacters(room)) {
    const pet = petPortrait(room, c);
    if (pet && !byId.has(pet.id)) byId.set(pet.id, pet);
  }
  return [...byId.values()].slice(0, 8);
}
// ---------- Seletor de alvo (feedback do Léo) ----------
// Quem está DE VERDADE na cena pode ser clicado e escolhido como alvo:
// NPCs presentes, monstros em combate, jogadores, pets e companheiros.
// Nada é teleportado: só entra quem já está aqui.
function presentSceneNpcs(room) {
  const out = [], seen = new Set();
  const add = (npc) => {
    if (!npc || seen.has(npc.id) || deadNpcById(room, npc.id)) return;
    if (companionById(room, npc.id)) return; // aliado aparece como companheiro
    if ((room.combat?.monsters || []).some((m) => m.npcId === npc.id)) return; // já é o inimigo da luta
    seen.add(npc.id); out.push(npc);
  };
  if (campaignOf(room).id === DEFAULT_CAMPAIGN_ID) {
    const stageId = stageOf(room).id;
    const here = ['taverna', 'retorno'].includes(stageId) ? ['marta', 'elio']
      : stageId === 'vila' ? ['tomas', 'bruna', 'elio']
      : stageId === 'interior' ? ['pipo'] : [];
    for (const id of here) add(NPCS.find((n) => n.id === id));
  }
  // NPC de campanha/customizado falando ou interagindo na narração atual.
  const known = [...NPCS, ...(campaignOf(room).npcDefs || []),
    ...ensureStory(room).customNpcs.map((n) => ({ ...n, short: n.name.split(' ')[0], pronoun: n.pronoun || 'ele' }))];
  for (const p of presentNpcPortraits(room)) {
    if (p.kind !== 'npc' || p.companion || p.pet) continue;
    add(known.find((n) => n.id === p.id));
  }
  return out;
}
function sceneTargets(room) {
  const targets = [];
  for (const npc of presentSceneNpcs(room)) {
    const spec = npcCombatSpec(room, npc);
    const portrait = npcPortrait(npc, campaignOf(room).id);
    targets.push({ key: `npc:${npc.id}`, kind: 'npc', id: npc.id,
      name: npc.name, short: npc.short || npc.name,
      role: `NPC na cena · ${spec.hp} PV · CA ${spec.ac}`,
      art: portrait.art, artFallback: portrait.artFallback, artFocus: portrait.artFocus,
      hp: spec.hp, maxHp: spec.hp, ac: spec.ac, down: false });
  }
  for (const m of room.combat?.monsters || []) {
    targets.push({ key: `monster:${m.id}`, kind: 'monster', id: m.id,
      name: m.name, short: m.short || m.name,
      role: m.hp <= 0 ? 'Derrotado' : `Inimigo em combate · ${m.hp}/${m.maxHp} PV · CA ${m.ac}`,
      art: m.art, artFallback: m.artFallback || '/goblin.svg', artFocus: m.artFocus,
      hp: m.hp, maxHp: m.maxHp, ac: m.ac, down: m.hp <= 0 });
  }
  for (const c of presentCharacters(room)) {
    const portrait = playerPortrait(room, c);
    targets.push({ key: `player:${c.id}`, kind: 'player', id: c.id,
      name: c.name, short: String(c.name || '').split(/[\s,]+/)[0],
      role: `Jogador · ${c.cls} nível ${c.level} · ${c.hp}/${c.maxHp} PV · CA ${effectiveAc(c)}`,
      art: portrait.art, artFallback: portrait.artFallback, artFocus: portrait.artFocus,
      hp: c.hp, maxHp: c.maxHp, ac: effectiveAc(c), down: c.hp <= 0 || !!c.dead });
    const pet = derivedPet(c);
    if (pet) {
      const petArt = petPortrait(room, c);
      targets.push({ key: `pet:${c.id}`, kind: 'pet', id: c.id, ownerId: c.id,
        name: pet.name, short: pet.name,
        role: `${pet.icon} Pet de ${c.name} · ${pet.species} · ${pet.hp}/${pet.maxHp} PV · CA ${pet.ac}`,
        art: petArt.art, artFallback: petArt.artFallback, artFocus: petArt.artFocus,
        hp: pet.hp, maxHp: pet.maxHp, ac: pet.ac, down: pet.hp <= 0 });
    }
  }
  for (const comp of companionsOf(room)) {
    const portrait = companionPortrait(room, comp);
    targets.push({ key: `companion:${comp.id}`, kind: 'companion', id: comp.id,
      name: comp.name, short: comp.short || comp.name,
      role: `🤝 Aliado do grupo · ${comp.hp}/${comp.maxHp} PV · CA ${comp.ac}`,
      art: portrait.art, artFallback: portrait.artFallback, artFocus: portrait.artFocus,
      hp: comp.hp, maxHp: comp.maxHp, ac: comp.ac, down: comp.hp <= 0 });
  }
  return targets;
}
function sceneOf(room, viewerCharId = null) {
  const story = ensureStory(room), s = stageOf(room), img = sceneImageFor(room);
  const campaign = campaignOf(room);
  const region = WORLD.regions.find((r) => r.id === campaign.regionId) || WORLD.regions[0];
  // Sugestões só para quem está no turno agora: espectador fora da vez (ou
  // lobby/ordem) recebe lista vazia. Quem está na vez recebe as sugestões
  // da IA feitas para ELE neste turno; sem sugestão dele, as da cena atual.
  const turnCharId = room.phase === 'playing' ? currentCharId(room) : null;
  const suggestions = viewerCharId && turnCharId && viewerCharId === turnCharId
    ? (story.aiSuggestions?.length && story.aiSuggestionsFor === turnCharId
      ? story.aiSuggestions : s.suggestions)
    : [];
  const mentionedPortraits = mentionedNpcPortraits(room);
  return { id: s.id, title: s.title, place: s.place, objective: soloText(room, objectiveOf(room)), text: soloText(room, s.desc[0]),
    description: soloText(room, s.desc[0]), suggestions,
    npcs: presentNpcPortraits(room), portraits: mentionedPortraits,
    targets: sceneTargets(room),
    portrait: mentionedPortraits[0] || null,
    image: img.url, fallbackImage: img.fallback, imagePrompt: img.prompt, imageKey: img.key,
    imageGeneratedKey: generatedImageKeyFromUrl(img.url),
    campaign: publicCampaign(campaign), campaigns: campaignCatalog(),
    map: { image: WORLD.mapImage, world: WORLD.name, region: campaign.region,
      regionDesc: region.desc, marker: campaign.marker, current: s.id,
      regions: WORLD.regions.map((r) => ({ id: r.id, name: r.name, desc: r.desc, x: r.x, y: r.y,
        current: r.id === campaign.regionId })),
      locations: stagesOf(room).map((st, i) => ({ id: st.id, name: st.title, stage: i,
        discovered: story.discoveredStages.includes(i), current: i === story.stage })),
      localMap: s.id === 'taverna'
        ? { image: '/mapa-taverna.jpg', title: 'Planta da Taverna do Javali Dourado',
            caption: 'Vista de cima: salão com lareira e mesas, balcão em L com bancos, cozinha e despensa ao fundo, escadas para os quartos. Cada quadrado da grade vale 1,5 m.' }
        : null } };
}
// Presente = jogador conectado comandando o personagem NESTA sessão.
// Ausente (ficha salva na biblioteca, sem jogador agora) não ocupa turno,
// não entra em combate e não bloqueia o jogo.
function isPresent(room, charId) {
  return Object.values(room.players).some((p) => p.charId === charId && p.connected);
}
function presentCharacters(room) {
  const seen = new Set();
  const out = [];
  for (const id of [...room.turnOrder, ...Object.keys(room.characters)]) {
    if (seen.has(id) || !room.characters[id] || !isPresent(room, id)) continue;
    seen.add(id); out.push(room.characters[id]);
  }
  return out;
}
const absentCharacters = (room) => Object.values(room.characters).filter((c) => !isPresent(room, c.id));
// Só contam jogadores conectados/presentes nesta sessão — em qualquer
// quantidade, inclusive um só. Ausentes (ficha salva na biblioteca) não
// ocupam turno, não entram na ordem de combate, não seguram teste pendente
// e não são fingidos na cena pelo Mestre.
function normalizePresence(room) {
  const presentIds = [];
  for (const p of Object.values(room.players || {}))
    if (p.connected && room.characters[p.charId] && !presentIds.includes(p.charId)) presentIds.push(p.charId);
  const currentId = room.turnOrder?.[room.turnIdx];
  const ordered = [...(room.turnOrder || []).filter((id) => presentIds.includes(id)),
    ...presentIds.filter((id) => !(room.turnOrder || []).includes(id))];
  room.turnOrder = ordered;
  if (!ordered.length) room.turnIdx = 0;
  else if (ordered.includes(currentId)) room.turnIdx = ordered.indexOf(currentId);
  else {
    // Quem estava na vez saiu (inclusive com teste pendente): a vez passa
    // para o próximo presente na ordem, nunca volta ao primeiro repetindo.
    const old = room._lastTurnOrder || [];
    const at = old.indexOf(currentId);
    let next = ordered[0];
    for (let i = 1; i <= old.length; i++) {
      const cand = old[(at + i) % old.length];
      if (ordered.includes(cand)) { next = cand; break; }
    }
    room.turnIdx = ordered.indexOf(next);
  }
  room._lastTurnOrder = [...ordered];
  if (room.pendingTest && !presentIds.includes(room.pendingTest.charId)) room.pendingTest = null;
  if (room.pvpChallenge && (!presentIds.includes(room.pvpChallenge.fromCharId)
    || !presentIds.includes(room.pvpChallenge.toCharId))) room.pvpChallenge = null;
  if (room.combat?.kind === 'pvp' && (!presentIds.includes(room.combat.pvp.aId)
    || !presentIds.includes(room.combat.pvp.bId))) {
    // Duelista saiu: o duelo acaba, ninguém luta sozinho.
    room.combat = null; room.phase = 'playing';
  }
  if (room.combat) {
    const currentEntry = room.combat.order[room.combat.idx];
    room.combat.order = room.combat.order.filter((e) => e.kind !== 'player' || presentIds.includes(e.charId));
    if (!presentIds.length || !room.combat.order.length) room.combat = null;
    else {
      const idx = room.combat.order.indexOf(currentEntry);
      room.combat.idx = idx >= 0 ? idx : Math.min(room.combat.idx, room.combat.order.length - 1);
    }
  }
  return presentIds;
}
const presentCount = (room) => presentCharacters(room).length;
const soloRoom = (room) => presentCount(room) === 1;
// Sessão solo: nenhuma narração no plural nem "grupo" fingindo companhia.
function soloText(room, text) {
  text = String(text).replace(/\bem a /g, 'na ').replace(/\bem o /g, 'no ')
    .replace(/\bde a /g, 'da ').replace(/\bde o /g, 'do ')
    .replace(/\bpara a a /g, 'para a ').replace(/\bVocê já sabem\b/g, 'Você já sabe');
  if (!soloRoom(room) || !text) return text;
  // Com companheiro NPC no grupo, não é mais história solo: "grupo" e
  // "vocês" continuam valendo (jogador + aliado).
  if (ensureStory(room).companions?.length) return text;
  // "grupo da taverna" é o grupo de NPCs, não o grupo de jogadores: protege
  // da singularização para não virar "você da taverna".
  return String(text)
    .replace(/grupo da taverna/g, '§GRUPO_TAVERNA§')
    .replace(/grupo mais perto/g, '§GRUPO_PERTO§')
    .replace(/grupo troca/g, '§GRUPO_TROCA§')
    .replace(/grupo reunido/g, '§GRUPO_REUNIDO§')
    .replace(/Vocês deixam/g, 'Você deixa').replace(/Vocês entram/g, 'Você entra')
    .replace(/Vocês podem/g, 'Você pode').replace(/Vocês recuam/g, 'Você recua')
    .replace(/Vocês chegam/g, 'Você chega').replace(/Vocês estão/g, 'Você está')
    .replace(/Vocês recuperam/g, 'Você recupera').replace(/libertam Pipo e voltam/g, 'liberta Pipo e volta')
    .replace(/vocês já descobriram/g, 'você já descobriu').replace(/vocês ainda não descobriram/g, 'você ainda não descobriu')
    .replace(/vocês vão/g, 'você vai').replace(/vocês estavam/g, 'você estava')
    .replace(/vocês ganharam/g, 'você ganhou').replace(/vocês sabiam/g, 'você sabia')
    .replace(/o grupo se entreolha/g, 'você olha ao redor')
    .replace(/conduz o grupo/g, 'segue')
    .replace(/cercam o grupo/g, 'cercam você').replace(/para cima do grupo/g, 'para cima de você').replace(/para o grupo/g, 'para você').replace(/para cima seu/g, 'para cima de você')
    .replace(/Você seguem/g, 'Você segue').replace(/você seguem/g, 'você segue')
    .replace(/Você deixam/g, 'Você deixa').replace(/Você entram/g, 'Você entra')
    .replace(/A reputação do grupo/g, 'Sua reputação').replace(/a reputação do grupo/g, 'sua reputação')
    .replace(/a favor do grupo/g, 'a seu favor').replace(/contra o grupo/g, 'contra você')
    .replace(/com o grupo/g, 'com você').replace(/do grupo/g, 'seu')
    .replace(/O grupo segue/g, 'Você segue').replace(/o grupo segue/g, 'você segue')
    .replace(/O grupo congela/g, 'Você congela').replace(/o grupo pode/g, 'você pode')
    .replace(/o grupo precisa/g, 'você precisa').replace(/o grupo/g, 'você')
    .replace(/ e entram /g, ' e entra ').replace(/ e deixam /g, ' e deixa ').replace(/ e podem /g, ' e pode ')
    .replace(/Vocês seguem/g, 'Você segue').replace(/vocês seguem/g, 'você segue')
    .replace(/Vocês/g, 'Você').replace(/vocês/g, 'você').replace(/decidam/g, 'decida')
    .replace(/Você (seguem|entram|deixam|podem|recuam|chegam|estão|recuperam|vão|ganham|olham|escutam|avançam|atravessam|descem|sobem|correm|lutam|vencem|perdem|encontram|descobrem|voltam|partem|param|continuam)\b/g,
      (m, v) => 'Você ' + ({ seguem: 'segue', entram: 'entra', deixam: 'deixa', podem: 'pode', recuam: 'recua', chegam: 'chega', estão: 'está', recuperam: 'recupera', vão: 'vai', ganham: 'ganha', olham: 'olha', escutam: 'escuta', avançam: 'avança', atravessam: 'atravessa', descem: 'desce', sobem: 'sobe', correm: 'corre', lutam: 'luta', vencem: 'vence', perdem: 'perde', encontram: 'encontra', descobrem: 'descobre', voltam: 'volta', partem: 'parte', param: 'para', continuam: 'continua' }[v] || v))
    .replace(/você (seguem|entram|deixam|podem|recuam|chegam|estão|recuperam|vão|ganham|olham|escutam|avançam|atravessam|descem|sobem|correm|lutam|vencem|perdem|encontram|descobrem|voltam|partem|param|continuam)\b/g,
      (m, v) => 'você ' + ({ seguem: 'segue', entram: 'entra', deixam: 'deixa', podem: 'pode', recuam: 'recua', chegam: 'chega', estão: 'está', recuperam: 'recupera', vão: 'vai', ganham: 'ganha', olham: 'olha', escutam: 'escuta', avançam: 'avança', atravessam: 'atravessa', descem: 'desce', sobem: 'sobe', correm: 'corre', lutam: 'luta', vencem: 'vence', perdem: 'perde', encontram: 'encontra', descobrem: 'descobre', voltam: 'volta', partem: 'parte', param: 'para', continuam: 'continua' }[v] || v))
    .replace(/§GRUPO_TAVERNA§/g, 'grupo da taverna')
    .replace(/§GRUPO_PERTO§/g, 'grupo mais perto')
    .replace(/§GRUPO_TROCA§/g, 'grupo troca')
    .replace(/§GRUPO_REUNIDO§/g, 'grupo reunido');
}
// Interpretação fiel: alvo explícito da fala do jogador.
function actionTarget(text) {
  const t = String(text || '').toLowerCase();
  if (typeof isCrowdAnnouncement === 'function' && isCrowdAnnouncement(t)) return null; // alvo é a multidão
  // Inimigo só é alvo quando a ação mira nele (gritar/atacar/assustar);
  // "exijo da Marta onde os goblins estão" mira a Marta, não os goblins.
  if (/(grit|berr|assust|espant|intimid|atac|matar|acalm|lutar)[^.]{0,60}(lobo|lobos)|(lobo|lobos)[^.]{0,30}(grit|assust)/.test(t))
    return { id: 'wolves', match: /(lobo|lobos)/i, wrong: /(morador|colarinho|marta|taverneira|prefeito|bruna|élio|elio)/i };
  if (/(grit|berr|assust|espant|intimid|atac|matar|lutar|chut)[^.]{0,60}(goblin|goblins|rak)/.test(t))
    return { id: 'goblins', match: /(goblin|goblins|rak)/i, wrong: /(morador|colarinho|marta|taverneira)/i };
  for (const npc of NPCS) if (npc.match.test(t)) return { id: npc.id, match: new RegExp(npc.short, 'i'), wrong: null };
  if (/(lobo|lobos)/.test(t)) return { id: 'wolves', match: /(lobo|lobos)/i, wrong: /(morador|colarinho|marta|taverneira)/i };
  return null;
}
function narrationFitsAction(text, narration) {
  const target = actionTarget(text);
  if (!target) return true;
  if (target.wrong && target.wrong.test(narration)) return false;
  return target.match.test(narration);
}
// Apresentação de abertura de UM personagem, sempre com estrutura própria:
// background conhecido manda; sem ele, modelos variados em rotação (nunca a
// mesma frase-modelo para dois jogadores — era o erro ao vivo: Slash e Vayl
// apresentados com "X, Classe de nível 1, chegou a Pedra Alta em busca de
// aventura e respostas."). Espécie, subclasse, antecedente e objetivo da
// ficha entram para cada apresentação soar como aquele personagem.
function openingIntro(c, campaign, variant) {
  const known = campaign.id === DEFAULT_CAMPAIGN_ID && BACKGROUNDS[c.id];
  if (known) return known;
  const bg = String(c.background || '').replace(/\s+/g, ' ').trim();
  const antecedent = (bg.match(/^antecedente:\s*([^.;]+)/i)?.[1] || '').trim();
  if (bg.length >= 40 && !antecedent) {
    // Background de verdade da ficha importada: usa as primeiras frases,
    // garantindo o nome na apresentação.
    const firstName = c.name.split(/\s+/)[0].replace(/[,.;:!?]+$/, '');
    const text = bg.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').slice(0, 260).trim();
    const withName = new RegExp(firstName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(text)
      ? text : `${c.name}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
    return /[.!?]$/.test(withName) ? withName : withName + '.';
  }
  const goalRaw = String(c.objective || '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  const goal = goalRaw && goalRaw.length <= 90 && !/^(a definir|indefinido)/i.test(goalRaw)
    ? goalRaw.charAt(0).toLowerCase() + goalRaw.slice(1) : '';
  const species = String(c.species || '').trim();
  const subclass = String(c.subclass || '').trim();
  const past = antecedent ? `passado de ${antecedent.charAt(0).toLowerCase()}${antecedent.slice(1)}` : '';
  const place = campaign.place;
  const templates = [
    () => `${c.name}, ${c.cls} de nível ${c.level}, chegou a ${place} em busca de aventura e respostas.`,
    () => `Quem também pisa em ${place} é ${c.name}${species ? `, ${species}` : ''}, ${c.cls} de nível ${c.level}${appearanceText(c) ? ` (${appearanceText(c)})` : ''}${goal ? `, com um objetivo claro: ${goal}` : ', de olho no que este lugar esconde'}.`,
    () => `De outro caminho vem ${c.name}: ${c.cls} de nível ${c.level}${subclass ? ` (${subclass})` : ''}, que acaba de chegar a ${place}${goal ? ` para ${goal}` : ' e já fareja problema no ar'}.`,
    () => `${c.name} traz para ${place} suas habilidades de ${c.cls} (nível ${c.level})${past ? ` — e um ${past}` : goal ? ` — e uma meta: ${goal}` : ' — e a certeza de que algo está errado por aqui'}.`,
    () => `Entre os recém-chegados a ${place} está ${c.name}, ${c.cls} de nível ${c.level}${species ? `, ${species}` : ''}, ${goal ? `com a meta de ${goal}` : past ? `carregando um ${past}` : 'de olho aberto para o perigo'}.`,
    () => `A história também chama ${c.name}: ${c.cls} de nível ${c.level} que o destino empurrou para ${place}${goal ? `, onde pretende ${goal}` : ', bem na hora em que ajuda faz falta'}.`,
  ];
  return templates[Math.abs(variant) % templates.length]();
}
function openingText(room) {
  const chars = presentCharacters(room);
  const campaign = campaignOf(room), stages = campaign.stages, solo = chars.length === 1;
  // Grupo grande: background em uma frase curta por personagem, para a
  // abertura caber na narração sem cortar a cena inicial. A rotação de
  // modelos conta só quem usa modelo (background próprio já é único),
  // então dois jogadores nunca recebem a mesma estrutura de frase.
  let variant = 0;
  const intros = chars.map((c) => {
    const bgText = String(c.background || '').trim();
    const usesBackground = (campaign.id === DEFAULT_CAMPAIGN_ID && BACKGROUNDS[c.id])
      || (bgText.length >= 40 && !/^antecedente:/i.test(bgText));
    const full = openingIntro(c, campaign, usesBackground ? 0 : variant++);
    return chars.length >= 3 ? full.split(';')[0].replace(/\.$/, '') + '.' : full;
  });
  return [
    solo
      ? `Bem-vindo a Verkalis, e a "${campaign.title}", uma aventura de D&D em ${campaign.region}. Nesta sessão, só ${chars[0].name} está presente — a história é narrada só para ele.`
      : `Bem-vindos a Verkalis, e a "${campaign.title}", uma aventura de D&D em ${campaign.region}.`,
    intros.join(' '),
    ...chars.map((c) => derivedPet(c) ? `${derivedPet(c).icon} Ao lado de ${c.name} vai ${derivedPet(c).name}, ${derivedPet(c).species} companheiro de nível ${derivedPet(c).level}: ${petSpecies(derivedPet(c).speciesId).reaction}` : '').filter(Boolean),
    solo ? `Você chegou hoje a ${campaign.place}. ${campaign.hook}` : campaign.hook,
    solo
      ? `O objetivo: ${campaign.objective} e a recompensa: ${campaign.reward}. Você decide como.`
      : `O objetivo: ${campaign.objective} e a recompensa: ${campaign.reward}. Vocês decidem como.`,
    ...(room.adultMode ? [campaign.id === DEFAULT_CAMPAIGN_ID
      ? 'Noite de taverna cheia: cerveja derramada, risadas altas e olhares demorados entre adultos.'
      : 'O tom é adulto: bebida, humor pesado e olhares demorados entre adultos — o perigo lá fora só torna a noite mais viva.'] : []),
    `${stages[0].title}: ${stages[0].desc[0].split('. ')[0]}.`,
  ].join(' ');
}
const SKILLS = { ...ALL_SKILLS, 'Ataque criativo': 'DES' };
function skillBonus(char, skill) {
  if (skill === 'Ataque criativo') return char.attack.bonus;
  const attr = SKILLS[skill] || 'SAB';
  ensureCharacter(char);
  return attrMod(char.attrs[attr]) + (char.skillsProficient.includes(skill) ? profBonusFor(char.level) : 0);
}
function makeTest(intent, skill, dc, lead, char, extra = {}) {
  return { intent, skill, bonus: skillBonus(char, skill), dc, lead, ...extra };
}
function grantDiscovery(room, id, name, detail) {
  const story = ensureStory(room);
  if (story.discoveries.some((x) => x.id === id)) return null;
  const discovery = { id, name, detail };
  story.discoveries.push(discovery);
  story.clues.push(id); // compatibilidade com salas/estado antigos
  remember(room, `Descoberta: ${name} — ${detail}.`);
  return discovery;
}
const discoveryText = (discovery) => `Informação descoberta: ${discovery.name} — ${discovery.detail}.`;
function playerNameFor(room, charId) {
  const ownerId = room.characters[charId]?.ownerId;
  return ownerId ? room.players[ownerId]?.name : null;
}
function turnQuestion(room, charId = room.turnOrder[room.turnIdx]) {
  const char = room.characters[charId] || presentCharacters(room)[0];
  if (!char) return 'O que você quer fazer agora para avançar na missão?';
  const player = playerNameFor(room, char.id);
  const who = player && player.toLowerCase() !== char.name.toLowerCase() ? `${char.name} (${player})` : char.name;
  return `${who}, o que você quer fazer agora para avançar na missão?`;
}
function nextTurnQuestion(room) {
  if (!room.turnOrder.length) return turnQuestion(room);
  return turnQuestion(room, room.turnOrder[(room.turnIdx + 1) % room.turnOrder.length]);
}
function combatQuestion(room, entry) {
  return entry?.kind === 'player' && !entry.surprised ? turnQuestion(room, entry.charId) : null;
}
function rollQuestion(room, char) {
  const player = playerNameFor(room, char.id);
  const who = player && player.toLowerCase() !== char.name.toLowerCase() ? `${char.name} (${player})` : char.name;
  return `${who}, você rola o d20 agora?`;
}
// Alvo x tema: "pergunto ao mercador sobre a Marta" / "falo com o cliente
// sobre o prefeito" — quem ouve é o primeiro; o segundo é só o assunto.
// E destinatário negado ("dou a moeda para o cliente, não para a Marta")
// sai da frase para não virar alvo. Usado na escolha do NPC e do morto.
function cleanAddresseeText(t) {
  let x = String(t || '');
  x = x.replace(/[,;]\s*(não|nao|nunca|jamais)\s+(para|pra|ao|à|a|o|com)\s+[^,;.!?]+/gi, '');
  const sobre = x.match(/^(.{0,90}?\b(?:pergunt\w*|fal\w*|convers\w*|digo|conto|respondo)\b[^.!?]{0,70}?\b(?:ao|à|a|com|para|pra)\s+(?:o\s+|a\s+|um\s+|uma\s+|os\s+|as\s+)?[a-zà-ÿ]+[^.!?]*?)\s+sobre\s+/i);
  if (sobre) return sobre[1];
  const topico = x.match(/^(.{0,90}?\b(?:pergunt\w*|fal\w*|convers\w*|digo|conto|respondo)\b[^.!?]{0,50}?\b(?:ao|à|a|com|para|pra)\s+(?:o\s+|a\s+|um\s+|uma\s+|os\s+|as\s+)?[a-zà-ÿ]+)\s+(?:quem|o que|onde|por ?que|se\s+(?:ele|ela|você|voce))\b/i);
  if (topico) return topico[1];
  return x;
}
// Cláusula de luta negada ("não vou atacar a Marta", "nunca mato ela",
// "ataco a mesa, não a Marta") não é ataque contra ninguém: some da
// leitura de combate, sem apagar o resto da frase ("só conversar com ela").
function stripNegatedFight(t) {
  return String(t || '').split(/([,;.!?]+)/).filter((part, i) => {
    if (i % 2 === 1) return true;
    const clause = part || '';
    if (/^\s*(não|nao|nunca|jamais)\s+(para|pra|ao|à|a|o|com)\b/.test(clause)) return false;
    return !/\b(não|nao|nunca|jamais|sem)\b[^,;.!?]{0,25}\b(atac\w*|mat\w*|lut\w*|agred\w*|bat\w*|enfrent\w*|brig\w*|desafi\w*|acabar com)\b/.test(clause);
  }).join('');
}
function npcFor(room, t) {
  t = cleanAddresseeText(t);
  const stage = stageOf(room);
  const camp = campaignOf(room);
  // NPCs da campanha atual mandam: Breno/Iara/Thrain/Sefira/Maré/Lirien
  // não viram "um morador da vila" fora da campanha dos goblins.
  const campNpc = (camp.npcDefs || []).find((n) => n.match.test(t));
  if (campNpc) return campNpc;
  if (camp.id !== DEFAULT_CAMPAIGN_ID) {
    const custom0 = ensureStory(room).customNpcs.find((n) =>
      t.includes(n.name.toLowerCase().split(' ')[0]));
    if (custom0) return { ...custom0, short: custom0.name.split(' ')[0], pronoun: 'ele' };
    // Grupo/pessoa genérica citada pelo jogador é o alvo — nunca trocar
    // "conversar com os kobolds/elfos/um morador" pelo NPC nomeado da cena.
    const genericGroups = [
      [/(kobolds?)/, 'kobolds', 'os kobolds', 'eles'],
      [/(elfos?|elfas?)/, 'elfos', 'os elfos', 'eles'],
      [/(cultistas?)/, 'cultistas', 'os cultistas', 'eles'],
      [/(piratas?)/, 'piratas', 'os piratas', 'eles'],
      [/(lenhadores?)/, 'lenhadores', 'os lenhadores', 'eles'],
      [/(mineiros?)/, 'mineiros', 'os mineiros', 'eles'],
      [/(guardas?|soldados?)/, 'guardas', 'os guardas', 'eles'],
      [/(mercador|comerciante|vendedor)/, 'mercador-local', 'o mercador', 'ele'],
      [/(morador|moradora|aldeã|aldeao|aldeão|civil|pescador|marinheiro)/, 'morador-local', 'um morador do lugar', 'ele'],
    ];
    for (const [match, id, name, pronoun] of genericGroups)
      if (match.test(t)) return { id, name, short: name, pronoun };
    return (camp.npcDefs || []).find((n) => !deadNpcById(room, n.id))
      || { id: 'pessoa-do-lugar', name: 'uma pessoa do lugar', short: 'essa pessoa', pronoun: 'ela' };
  }
  if (!NPCS.some((n) => n.match.test(t))) {
    const invented = t.match(/(?:capitã|capitao|capitão|pirata|senhor|senhora|velho|velha|monge|bruxa|bruxo|caçadora|cacadora)\s+([a-zà-ÿ]{3,})/);
  if (invented && !NPCS.some((n) => n.match.test(t)))
    return { id: 'inventado-' + invented[1], name: invented[0], short: invented[1][0].toUpperCase() + invented[1].slice(1), pronoun: /(capitã|senhora|velha|bruxa|caçadora|cacadora)/.test(t) ? 'ela' : 'ele' };
  if (/mercador/.test(t)) return { id: 'mercador', name: 'o mercador', short: 'o mercador', pronoun: 'ele' };
    if (/(cliente|viajante|bêbado|bebado)/.test(t)) return { id: 'cliente', name: 'um cliente da taverna', short: 'o cliente', pronoun: 'ele' };
  }
  const custom = ensureStory(room).customNpcs.find((n) =>
    t.includes(n.name.toLowerCase().split(' ')[0]));
  if (custom) return { ...custom, short: custom.name.split(' ')[0], pronoun: 'ele' };
  return NPCS.find((n) => n.match.test(t))
    || NPCS.find((n) => n.place === stage.id && !deadNpcById(room, n.id))
    || { id: 'morador', name: 'um morador da vila', short: 'o morador', pronoun: 'ele' };
}
// Perguntas e pedidos de explicação: resposta direta, NUNCA rolagem.
function answerQuestion(room, char, t) {
  const story = ensureStory(room), s = stageOf(room);
  // Pergunta sobre a própria ficha: resposta direta da ficha, sem rolagem.
  // ("bônus de Furtividade" NÃO é pergunta de vida: "vida" dentro da
  // palavra Furtividade não conta — fronteira de palavra abaixo.)
  const skillAsked = Object.keys(ALL_SKILLS).find((name) => t.includes(name.toLowerCase()));
  if (skillAsked && /(bônus|bonus|quanto.*(rolo|rola|som)|meu teste)/.test(t)) {
    const bonus = skillBonus(char, skillAsked);
    return `${char.name}, seu bônus de ${skillAsked} é ${bonus >= 0 ? '+' : ''}${bonus}: nos testes de ${skillAsked} você rola d20 ${bonus >= 0 ? '+' : '−'} ${Math.abs(bonus)} contra a CD que o Mestre anunciar.`;
  }
  if (/(quanto (de )?(ouro|dinheiro)|meu ouro|minhas moedas|quantas moedas (eu )?tenho)/.test(t)) {
    ensureCharacter(char);
    return `${char.name}, você tem ${char.gold} po (peças de ouro) na bolsa.`;
  }
  if (/(mochila|meu equipamento|o que (eu )?tenho (na|comigo)|o que carrego)/.test(t)) {
    ensureCharacter(char);
    return `${char.name}, na sua ficha/mochila tem: ${(char.equipment || []).join(', ') || 'nada'} — e ${char.gold} po.`;
  }
  if (/(não entendi|nao entendi|explique|explica|quais.*opç|opcoes|opções|o que está acontecendo|o que esta acontecendo|me situe|resuma|descreva|descrição|o que (eu )?vejo)/.test(t))
    return soloRoom(room)
      ? `${char.name}, você está em ${s.place}. ${s.desc[0]} Sugestões, sem limitar você: ${s.suggestions.join('; ')}.`
      : `${char.name}, vocês estão em ${s.place}. ${s.desc[0]} Sugestões, sem limitar vocês: ${s.suggestions.join('; ')}.`;
  if (/(pista|informação|informacao|descobr|aprend|sabemos|o que sabemos)/.test(t)) {
    if (!story.discoveries.length) return `${char.name}, vocês ainda não descobriram nada concreto. Sabem o básico: ${campaignOf(room).hook} Conversar com quem vive aqui e investigar o lugar pode revelar o caminho.`;
    return `${char.name}, o que vocês já descobriram: ${story.discoveries.map((x, i) => `${i + 1}. ${x.name} — ${x.detail}`).join(' ')}`;
  }
  if (/(objetivo|missão|missao|precisamos fazer|temos que fazer|recompensa)/.test(t))
    return `O objetivo é concreto: ${campaignOf(room).objective} Recompensa: ${campaignOf(room).reward}. Agora: ${s.goal}.`;
  if (/(onde (estamos|estou|fica)|que lugar)/.test(t))
    return soloRoom(room) ? `Você está em ${s.place}. ${s.desc[0]}` : `Vocês estão em ${s.place}. ${s.desc[0]}`;
  if (/(quem (está|esta|são|sao)|quem veio|grupo)/.test(t)) {
    const names = presentCharacters(room).map((c) => `${c.name} (${c.cls}, nível ${c.level})`).join(', ');
    const npc = npcFor(room, t);
    return `Nesta cena estão: ${names}. Por perto também está ${npc.name}.`;
  }
  if (campaignOf(room).id !== DEFAULT_CAMPAIGN_ID && /(vilão|vilao|inimigo|perigo|ameaça|ameaca)/.test(t))
    return `${campaignOf(room).hook} O objetivo do momento: ${s.goal}.`;
  if (/(goblin|rak|dungeon|esconderijo)/.test(t))
    return story.flags.knowsDungeon
      ? `Vocês já sabem: os goblins se escondem numa dungeon na floresta, seguindo a trilha depois da vila. O chefe é Rak, vaidoso e perigoso com lacaios por perto.`
      : deadNpcById(room, 'marta')
        ? `Ainda não sabem onde os goblins se escondem. A Marta está morta e a taverna está de luto; o caçador Élio viu rastros e o prefeito oferece 150 peças de ouro pelo resgate. Perguntem a quem ficou, investiguem ou sigam para a floresta.`
        : `Ainda não sabem onde os goblins se escondem. Marta ouve tudo na taverna, o caçador Élio viu rastros e o prefeito oferece 150 peças de ouro pelo resgate. Perguntem, investiguem ou sigam para a floresta.`;
  if (/(verkalis|mirendel|reino|mundo|mapa|barim|alandor|eudoria|mondor|daesir|notória|notoria|volkrannis|braham|unjatran)/.test(t)) {
    const region = WORLD.regions.find((r) => t.includes(r.name.toLowerCase())
      || t.includes(r.id));
    const camp = campaignOf(room);
    if (region && region.id !== camp.regionId)
      return `${region.name}: ${region.desc} Vocês estão em ${camp.place}, em ${camp.region} — dá para ver no mapa de Verkalis, na aba Mapa.`;
    return `Vocês estão em ${camp.place}, em ${camp.region}, no mundo de Verkalis, na campanha "${camp.title}". Ao redor ficam Mirendel (reino verde), Mondor (anões, sul), Barim (florestas, leste), Alandor (portos), Eudoria (ilha élfica), Daesir e Notória (deserto e cultos, oeste), Volkrannis (vulcão) e o norte gelado de Braham e Unjatran. O mapa completo está na aba Mapa.`;
  }
  if (/(\bvida\b|\bpv\b|machuc|ferid)/.test(t)) {
    const hp = presentCharacters(room).map((c) => `${c.name} está com ${c.hp} de ${c.maxHp} pontos de vida`).join('; ');
    return `${hp}.`;
  }
  return soloRoom(room)
    ? `${char.name}, o essencial: você está em ${s.place} e o objetivo do momento é ${s.goal.toLowerCase()}. Sugestões: ${s.suggestions.join('; ')}.`
    : `${char.name}, o essencial: vocês estão em ${s.place} e o objetivo do momento é ${s.goal.toLowerCase()}. Sugestões: ${s.suggestions.join('; ')}.`;
}
const isQuestion = (t) => /\?\s*$/.test(t)
  || /^(quais|qual|onde|quem|quando|como|por ?que|quantas?|o que (é|e|são|sao|temos|sabemos|significa|acontece))\b/.test(t)
  || /(me (diga|diz|conte|conta|liste|responda|explique|explica|situe)|quero saber|gostaria de saber|não entendi|nao entendi|explique a cena|explica a cena|quais são minhas opções|quais sao minhas opcoes)/.test(t);

const TRAVEL = [
  { stage: 0, match: /(taverna|javali dourado)/ },
  { stage: 1, match: /(vila|praça|praca|prefeito|forja|ferreira)/ },
  { stage: 2, match: /(floresta|trilha|mata)/ },
  { stage: 3, match: /(entrada da dungeon|porta da dungeon|encosta)/ },
  { stage: 4, match: /(dentro da dungeon|interior da dungeon|entrar na dungeon|salão da dungeon|salao da dungeon)/ },
  { stage: 5, match: /(sala do chefe|trono|rak|câmara do chefe|camara do chefe)/ },
];
// Anúncio para a sala inteira (gritar/perguntar a todos) NÃO é conversa com
// um NPC específico: o alvo é a multidão, e é ela que reage.
// Grupo PRÓXIMO abordado de perto ("me aproximo do grupo mais perto de mim
// e pergunto..., pago uma moeda") é conversa com AQUELE grupo — nunca
// anúncio/grito para a taverna toda.
const isNearbyGroupApproach = (t) =>
  /(me aproximo|aproximo-me|chego (perto|junto)|vou até|vou ate|encosto).{0,40}(grupo|mesa|pessoal|gente)( mais perto| perto| ao lado| do canto| ali| daqui)?/.test(t)
  && /(pergunt|convers|falar|pago|pagar|moeda|informações|informacoes)/.test(t)
  && !/(grit|berr|anunci|bem alto|taverna inteira|para todos|pra todo mundo)/.test(t);
function isCrowdAnnouncement(t) {
  if (isNearbyGroupApproach(t)) return false;
  const loud = /(grit|berr|anunci|falar (bem )?alto|voz alta|em voz alta|(subir|subo) (na|numa|em cima da|em cima de uma) (mesa|cadeira|banco))/.test(t);
  const audience = /(quem sabe|alguém sabe|alguem sabe|todos|taverna inteira|salão inteiro|salao inteiro|geral|bem alto|para a taverna|pra taverna|para o salão|pra todo mundo|para todo mundo)/.test(t);
  const specificTarget = /(gritar com|grito com|na cara d|para a marta|pra marta|para o tomás|para a bruna|para o élio|com a marta|com o tomás|com a bruna|com o élio)/.test(t);
  // Coletivo só é multidão com pressão/anúncio (intimidar o grupo, encarar
  // os frequentadores) ou público inteiro explícito. "Perguntar ao grupo"
  // de perto é conversa, não escândalo. Inimigos e NPC nomeado mandam.
  const groupTarget = /(grupo|multidão|multidao|frequentadores|clientes da taverna|moradores|pessoal da taverna|gente da taverna|todos ali)/.test(t)
    && !/(grupo|bando|multidão|multidao) (de|dos|das) (goblins|lobos|guardas|inimigos)/.test(t);
  const collectivePressure = /(intimid|ameaç|ameac|grit|berr|anunci|exig|encarar)/.test(t)
    || /(frequentadores|todos ali|multidão|multidao)/.test(t);
  const namedNpc = /(marta|tomás|tomas|bruna|élio|elio|prefeito)/.test(t);
  return (loud && audience && !specificTarget) || (groupTarget && collectivePressure && !namedNpc);
}
// Moedas oferecidas em palavras ou números ("pago uma moeda" = 1 po).
function coinOffer(text) {
  const t = String(text || '').toLowerCase();
  if (!/(dou|ofereço|ofereco|pago|pagar|gorjeta|suborn|moeda)/.test(t)) return 0;
  const num = Number((t.match(/(\d+)\s*(moedas|peças|pecas|po|ouro)/) || [])[1]);
  if (num > 0) return num;
  const words = { uma: 1, um: 1, duas: 2, dois: 2, três: 3, tres: 3, quatro: 4, cinco: 5,
    seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, quinze: 15, vinte: 20 };
  const word = (t.match(/\b(uma|um|duas|dois|três|tres|quatro|cinco|seis|sete|oito|nove|dez|quinze|vinte)\s+(moedas|peças|pecas)\b/) || [])[1];
  if (word) return words[word];
  if (/\b(a|uma|um)\s+(moeda|peça|peca)\b/.test(t)) return 1;
  return 0;
}
// Combate contra QUALQUER NPC presente: liberdade total, sem recusar.
// A ficha de combate nasce do papel do NPC; o mundo reage (guardas,
// reputação, gente fugindo ou ajudando).
const NPC_COMBAT_STATS = {
  marta: { hp: 9, ac: 11, bonus: 2, dice: 4, dmgBonus: 1, attackName: 'atacar com a caneca de ferro', art: '/npc-marta.jpg', artFocus: { x: 50, y: 18 } },
  tomas: { hp: 6, ac: 10, bonus: 1, dice: 4, dmgBonus: 0, attackName: 'tentar empurrar', art: '/aventureiro.svg' },
  bruna: { hp: 16, ac: 13, bonus: 4, dice: 8, dmgBonus: 2, attackName: 'golpear com o martelo de forja', art: '/aventureiro.svg' },
  elio: { hp: 16, ac: 14, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'atirar com o arco', art: '/npc-elio.jpg', artFocus: { x: 57, y: 20 } },
  pipo: { hp: 5, ac: 11, bonus: 2, dice: 4, dmgBonus: 0, attackName: 'tentar fugir e se defender', art: '/aventureiro.svg' },
  mercador: { hp: 9, ac: 11, bonus: 2, dice: 4, dmgBonus: 1, attackName: 'atacar com a adaga', art: '/aventureiro.svg' },
  cliente: { hp: 7, ac: 10, bonus: 2, dice: 4, dmgBonus: 1, attackName: 'atacar com a garrafa', art: '/aventureiro.svg' },
  morador: { hp: 7, ac: 10, bonus: 2, dice: 4, dmgBonus: 1, attackName: 'atacar com o que tiver na mão', art: '/aventureiro.svg' },
  iara: { hp: 18, ac: 13, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'conjurar espinhos da mata', art: '/aventureiro.svg' },
  breno: { hp: 16, ac: 12, bonus: 4, dice: 8, dmgBonus: 2, attackName: 'golpear com o machado de lenha', art: '/aventureiro.svg' },
  coruja: { hp: 12, ac: 12, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'conjurar rajada de vento', art: '/aventureiro.svg' },
  thrain: { hp: 30, ac: 16, bonus: 6, dice: 8, dmgBonus: 3, attackName: 'golpear com o machado do clã', art: '/aventureiro.svg' },
  dagna: { hp: 14, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com a chave inglesa', art: '/aventureiro.svg' },
  pip: { hp: 5, ac: 12, bonus: 3, dice: 4, dmgBonus: 1, attackName: 'atacar com a picaretinha', art: '/goblin.svg' },
  sefira: { hp: 14, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com a cimitarra', art: '/aventureiro.svg' },
  'mercador-nomes': { hp: 12, ac: 12, bonus: 3, dice: 6, dmgBonus: 2, attackName: 'atacar com a adaga curva', art: '/aventureiro.svg' },
  'madre-veu': { hp: 22, ac: 14, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'conjurar toque necrótico', art: '/aventureiro.svg' },
  'capita-mare': { hp: 24, ac: 14, bonus: 6, dice: 8, dmgBonus: 3, attackName: 'golpear com o sabre', art: '/aventureiro.svg' },
  'tomas-mar': { hp: 8, ac: 11, bonus: 2, dice: 4, dmgBonus: 1, attackName: 'atacar com o remo', art: '/aventureiro.svg' },
  lirien: { hp: 20, ac: 14, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'conjurar flecha de luz', art: '/aventureiro.svg' },
};
function npcCombatSpec(room, npc) {
  const base = NPC_COMBAT_STATS[npc.id]
    || { hp: 12, ac: 12, bonus: 3, dice: 6, dmgBonus: 2, attackName: 'se defender e contra-atacar', art: '/aventureiro.svg' };
  const populated = ['taverna', 'vila', 'tronco-alto', 'portao-ferro', 'salao-cla', 'oasis', 'portoes-notoria', 'mercado-sombras', 'porto-alandor'].includes(stageOf(room).id);
  const portrait = entityPortrait({ ...npc, kind: 'npc', art: base.art, artFocus: base.artFocus }, campaignOf(room).id);
  return { ...base, art: portrait.art, artFallback: portrait.artFallback, artFocus: portrait.artFocus,
    generatedArt: portrait.generated, officialArt: portrait.official,
    name: npc.name, short: npc.short || npc.name, pronoun: npc.pronoun || entityPronoun(npc), gender: npc.gender || (npc.pronoun === 'ela' ? 'f' : 'm'), npcId: npc.id, guardJoins: populated && !['rak', 'pipo'].includes(npc.id) };
}

// ---------- Companheiros NPC aliados ----------
// A qualquer momento (solo ou grupo cheio), um NPC presente e disposto pode
// entrar para o grupo: ficha simples, turno próprio em combate controlado
// pelo Mestre/sistema, alvo válido, cai inconsciente sem morrer de vez e
// acompanha entre cenas. Limite razoável para não virar exército: no
// máximo 2 aliados, e nunca mais aliados do que metade do grupo (solo: 1).
const COMPANION_ABILITIES = {
  elio: 'Olho de caçador: conhece rastros e terreno; em combate, a flecha dele marca o alvo para o grupo.',
  bruna: 'Força de forja: martelo pesado e coragem de mãe; protege quem está ao lado dela.',
  guarda: 'Escudo da vila: segura a linha de frente e protege o aliado mais ferido.',
  druida: 'Bênção da mata: pode curar um aliado uma vez por combate.',
  iara: 'Bênção da mata: pode curar um aliado uma vez por combate.',
  coruja: 'Vento da anciã: pode curar/erguer um aliado uma vez por combate.',
  lirien: 'Luz élfica: pode curar um aliado uma vez por combate.',
  breno: 'Machado de lenha e ombro forte: segura a frente sem medo.',
  thrain: 'Juramento do clã: machado, escudo e palavra dada.',
  dagna: 'Chave inglesa e cabeça fria: conserta, improvisa e luta.',
  sefira: 'Cimitarra rápida e olho para armadilha de mercado.',
  'capita-mare': 'Sabre e comando: mantém a tripulação — e o grupo — de pé.',
};
const GENERIC_COMPANIONS = [
  { id: 'guarda', name: 'o guarda da vila', short: 'o guarda', pronoun: 'ele', gender: 'm',
    match: /(guarda|soldado|sentinela)/, stats: { hp: 16, ac: 16, bonus: 4, dice: 8, dmgBonus: 2, attackName: 'atacar com a lança', art: '/aventureiro.svg' } },
  { id: 'druida', name: 'a druida da mata', short: 'a druida', pronoun: 'ela', gender: 'f',
    match: /(druida|druido)/, stats: { hp: 14, ac: 13, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'conjurar espinhos da mata', art: '/aventureiro.svg' } },
  { id: 'mercenario', name: 'o mercenário', short: 'o mercenário', pronoun: 'ele', gender: 'm',
    match: /(mercen[aá]rio|espadachim de aluguel)/, stats: { hp: 18, ac: 14, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'atacar com a espada longa', art: '/aventureiro.svg' } },
];
const companionsOf = (room) => ensureStory(room).companions;
const companionById = (room, id) => companionsOf(room).find((c) => c.id === id) || null;
const companionLimit = (room) => Math.min(2, Math.max(1, Math.ceil(presentCharacters(room).length / 2)));
function companionPortrait(room, comp) {
  const portrait = entityPortrait({ id: comp.npcId || comp.id, name: comp.name, short: comp.short,
    kind: 'npc', role: `Aliado do grupo · ${comp.hp}/${comp.maxHp} PV · CA ${comp.ac}`,
    art: comp.art, artFocus: comp.artFocus }, campaignOf(room).id);
  return { ...portrait, id: `companion-${comp.id}`, companion: true, charId: null,
    name: comp.short || comp.name, role: `🤝 Aliado do grupo · ${comp.hp}/${comp.maxHp} PV · CA ${comp.ac}${comp.hp <= 0 ? ' · inconsciente' : ''}` };
}
function companionFromNpc(room, npc, char) {
  const spec = npc.stats ? { ...npc.stats, name: npc.name, short: npc.short, pronoun: npc.pronoun, gender: npc.gender, npcId: npc.id }
    : npcCombatSpec(room, npc);
  return { id: npc.id, npcId: npc.id, name: spec.name, short: spec.short || npc.short || spec.name,
    pronoun: spec.pronoun || npc.pronoun || 'ele', gender: spec.gender || npc.gender || null,
    hp: spec.hp, maxHp: spec.hp, ac: spec.ac, bonus: spec.bonus, dice: spec.dice,
    dmgBonus: spec.dmgBonus, attackName: spec.attackName,
    ability: COMPANION_ABILITIES[npc.id] || 'Companheiro leal: ajuda em combate e nas interações, sem roubar o protagonismo dos jogadores.',
    art: spec.art || '/aventureiro.svg', artFocus: spec.artFocus || null,
    conditions: [], unconscious: false, specialUsed: false,
    heal: ['druida', 'iara', 'coruja', 'lirien'].includes(npc.id),
    recruitedBy: char?.id || null, joinedAt: Date.now() };
}
function findCompanionNpc(room, t) {
  const campNpc = (campaignOf(room).npcDefs || []).find((n) => n.match.test(t));
  if (campNpc) return campNpc;
  const named = NPCS.find((n) => n.match.test(t));
  if (named) return named;
  const custom = ensureStory(room).customNpcs.find((n) => t.includes(n.name.toLowerCase().split(' ')[0]));
  if (custom) return { ...custom, short: custom.name.split(' ')[0], pronoun: custom.pronoun || 'ele' };
  return GENERIC_COMPANIONS.find((n) => n.match.test(t)) || null;
}
function companionNpcPresent(room, npc) {
  if (companionById(room, npc.id)) return true;
  const stageId = stageOf(room).id;
  if (npc.id === 'elio') return ensureStory(room).stage <= 2 || ['taverna', 'vila'].includes(stageId);
  if (npc.id === 'guarda') return ['taverna', 'vila', 'tronco-alto', 'portao-ferro', 'salao-cla', 'oasis', 'portoes-notoria', 'mercado-sombras', 'porto-alandor'].includes(stageId);
  if (npc.id === 'druida') return /(floresta|mata|circulo|tronco|vila|taverna)/.test(stageId);
  if (npc.place) return npc.place === stageId;
  return true; // NPC de campanha/custom citado na cena: o Mestre o colocou ali
}
function addCompanionToCombat(room, comp) {
  if (!room.combat || room.combat.order.some((o) => o.kind === 'companion' && o.companionId === comp.id)) return;
  room.combat.order.push({ kind: 'companion', companionId: comp.id, label: comp.short, init: d(20) + 2 });
}
function removeCompanion(room, id) {
  const story = ensureStory(room);
  const comp = companionById(room, id);
  story.companions = story.companions.filter((c) => c.id !== id);
  if (room.combat) {
    const current = room.combat.order[room.combat.idx];
    room.combat.order = room.combat.order.filter((o) => !(o.kind === 'companion' && o.companionId === id));
    const idx = room.combat.order.indexOf(current);
    room.combat.idx = idx >= 0 ? idx : Math.min(room.combat.idx, Math.max(0, room.combat.order.length - 1));
  }
  return comp;
}
// Convite/dispensa determinísticos (o motor garante o estado; a IA narra
// por cima quando disponível). Aceita, recusa com motivo, cobra pagamento
// ou favor conforme papel/atitude — nunca exército, nunca protagonismo.
function companionActionResult(room, char, rawText) {
  const t = String(rawText || '').toLowerCase();
  const story = ensureStory(room);
  const dismiss = /(dispenso|dispensar|pode (voltar|ir|descansar)|sai do grupo|sair do grupo|deixo .* (aqui|na vila)|obrigado pela ajuda,? pode|não precisa mais (vir|acompanhar)|nao precisa mais (vir|acompanhar))/.test(t);
  if (dismiss) {
    const comp = companionsOf(room).find((c) => t.includes(String(c.short).toLowerCase().replace(/^o |^a /, ''))
      || t.includes(String(c.name).toLowerCase().split(',')[0].replace(/^o |^a /, '')));
    if (!comp) return null;
    removeCompanion(room, comp.id);
    remember(room, `${comp.name} saiu do grupo em ${stageOf(room).place}, dispensado por ${char.name}; continua vivo e pode ser chamado de novo se a história permitir.`);
    return { kind: 'narrate', advance: true, companion: true,
      text: `${char.name} agradece e dispensa ${comp.name}. ${comp.pronoun === 'ela' ? 'Ela' : 'Ele'} acena, deseja boa sorte e fica para trás em ${stageOf(room).place} — o grupo segue sem ${comp.short}, que continua por ali, vivo e com a própria vida.` };
  }
  const invite = /(convido|convidar)/.test(t)
    || /(chamo|chamar|peço|peco|pedir|quero que|vem com|venha com|acompanha|acompanhar|junto (com|de) (nós|nos|mim|o grupo)|entrar (para|pro) (o )?grupo|fazer parte do grupo|lutar (ao nosso lado|com a gente|conosco)|ajudar na (aventura|missão|missao|batalha))/.test(t)
      && /(grupo|acompanhar|conosco|junto|ao nosso lado|vir com|venha|aventura|missão|missao|batalha)/.test(t);
  const pending = story.pendingCompanionOffer;
  const acceptsPending = pending && /(aceito|pago|pagamos|fechado|combinado|prometo|faço o favor|faco o favor|ajudo depois|sim,? vem|pode vir)/.test(t);
  if (!invite && !acceptsPending) return null;
  const npc = acceptsPending ? findCompanionNpc(room, pending.npcId) || npcById(pending.npcId, room)
    : findCompanionNpc(room, t);
  if (!npc && !/(grupo|acompanhar|junto|aliado)/.test(t)) return null;
  if (!npc) return { kind: 'answer', text: `Espera, ${char.name}: chamar quem para o grupo? Diga o nome do NPC presente (ex.: “convido o Élio para vir conosco”) e o Mestre resolve se ele aceita, recusa ou cobra algo.` };
  if (deadNpcById(room, npc.id))
    return { kind: 'answer', text: `Espera, ${char.name}: ${npc.short || npc.name} já morreu — ninguém volta do túmulo para entrar no grupo. Quer chamar outra pessoa presente?` };
  if (companionById(room, npc.id))
    return { kind: 'answer', text: `${npc.short || npc.name} já está no grupo, ao lado de vocês (${companionById(room, npc.id).hp}/${companionById(room, npc.id).maxHp} PV). É só seguir — ele acompanha entre cenas e luta no turno dele.` };
  if (!companionNpcPresent(room, npc))
    return { kind: 'answer', text: `Espera, ${char.name}: ${npc.short || npc.name} não está aqui em ${stageOf(room).place}. Quer ir até onde ele está para convidar, ou chamar alguém presente?` };
  if (companionsOf(room).length >= companionLimit(room))
    return { kind: 'answer', text: `Espera, ${char.name}: o grupo já tem ${companionsOf(room).map((c) => c.short).join(' e ')} como aliado(s) — mais gente viraria exército e roubaria o protagonismo de vocês. Dispense um aliado primeiro, ou siga com quem já está junto.` };
  const refusals = {
    marta: 'Marta seca as mãos no avental e balança a cabeça: "Minha taverna não se cuida sozinha, e alguém precisa estar aqui quando vocês voltarem machucados. Mas comida, cama e ouvido eu garanto."',
    tomas: 'O prefeito Tomás ajeita a faixa e recua: "Eu governo Pedra Alta, não marcho para dungeon. Tragam o medalhão e eu pago — lutar é com vocês."',
    pipo: 'Pipo é uma criança aprendiz sequestrada: ele precisa ser resgatado e protegido, não virar combatente do grupo.',
    rak: 'Rak é o chefe goblin inimigo: ele não entra para o grupo — ele quer o medalhão, a dungeon e a cabeça de vocês.',
  };
  if (refusals[npc.id])
    return { kind: 'narrate', advance: true, companion: true, text: `${char.name} convida ${npc.name} para acompanhar o grupo. ${refusals[npc.id]}` };
  const att = attitudeOf(room, npc.id);
  const offer = coinOffer(t);
  const wantsPay = npc.id === 'mercenario' || att.score <= -2;
  const cost = npc.id === 'mercenario' ? 15 : 10;
  const favor = /(prometo|favor|ajudo depois|em troca|devo uma)/.test(t) || (acceptsPending && /(prometo|favor|ajudo)/.test(t));
  if (wantsPay && !favor && offer < cost && !(acceptsPending && /(pago|pagamos|aceito|fechado|combinado)/.test(t))) {
    story.pendingCompanionOffer = { npcId: npc.id, cost, at: Date.now() };
    return { kind: 'narrate', advance: true, companion: true,
      text: `${char.name} convida ${npc.name} para entrar no grupo. ${npc.pronoun === 'ela' ? 'Ela' : 'Ele'} cruza os braços, desconfiado: "Arriscar o pescoço não é de graça. São ${cost} peças de ouro — ou um favor sério depois. Aceita, paga ou promete?"` };
  }
  if (wantsPay && !favor) {
    const pay = Math.max(offer, acceptsPending ? cost : 0);
    if ((char.gold || 0) < pay)
      return { kind: 'answer', text: `Espera, ${char.name}: ${npc.short} cobra ${pay} peças de ouro e você tem ${char.gold || 0}. Quer prometer um favor, juntar o ouro ou chamar outro aliado?` };
    char.gold -= pay;
    if (char.coins) char.coins.gp = char.gold;
  }
  story.pendingCompanionOffer = null;
  const comp = companionFromNpc(room, npc, char);
  story.companions.push(comp);
  addCompanionToCombat(room, comp);
  recordSocial(room, npc.id, 'entrou para o grupo', true, 1);
  remember(room, `${comp.name} entrou para o grupo como aliado NPC (${comp.hp}/${comp.maxHp} PV, CA ${comp.ac}, ${comp.attackName} +${comp.bonus}); acompanha entre cenas, age no próprio turno em combate, pode ser alvo e cai inconsciente sem morrer de vez. Limite de aliados respeitado; ele apoia sem resolver a aventura sozinho.`);
  const acceptLine = npc.id === 'elio'
    ? 'Élio ajeita a besta no ombro e assente, sério: "Eu vi os rastros. Não vou deixar vocês entrarem nisso sozinhos — eu vou junto, e meu arco é de vocês."'
    : npc.id === 'bruna'
      ? 'Bruna apoia o martelo de forja no ombro e respira fundo: "Meu Pipo está lá dentro. Se é para ir, eu vou junto — e ninguém encosta em vocês sem passar por mim."'
      : `${comp.name} aceita o convite e se junta ao grupo: "${comp.pronoun === 'ela' ? 'Contem comigo' : 'Contem comigo'} — eu acompanho, ajudo na luta e não deixo vocês sozinhos nisso."`;
  return { kind: 'narrate', advance: true, companion: true,
    text: `${char.name} convida ${comp.name} para o grupo${favor ? ', prometendo um favor' : wantsPay ? ` e paga ${Math.max(offer, acceptsPending ? cost : 0)} peças de ouro` : ''}. ${acceptLine} 🤝 ${comp.short} entrou para o grupo: ${comp.hp}/${comp.maxHp} PV, CA ${comp.ac}, ${comp.attackName} +${comp.bonus} (1d${comp.dice}+${comp.dmgBonus}). ${comp.ability}` };
}

// ---------- Consumíveis e moedas: narração = ficha de verdade ----------
// Beber poção, comer ração, atirar flecha, pagar/receber moedas: tudo é
// ação mecânica do motor ANTES da IA narrar. Consome/credita de verdade,
// mostra antes→depois e, sem estoque/saldo, avisa sem cura/pagamento falso
// e sem consumir o turno (kind answer).
function inventoryQty(c, re) {
  ensureCharacter(c);
  return c.inventory.filter((x) => re.test(x.name)).reduce((a, x) => a + (x.qty || 1), 0);
}
function consumeInventory(c, re) {
  ensureCharacter(c);
  const item = c.inventory.find((x) => re.test(x.name));
  if (!item) return null;
  const beforeQty = inventoryQty(c, re);
  const removed = removeInventoryItem(c, (name) => re.test(name));
  return { item: removed || item, beforeQty, afterQty: inventoryQty(c, re) };
}
function potionHealing(item) {
  const label = `${item?.name || ''} ${item?.notes || ''}`.toLowerCase();
  const dice = label.match(/(\d+)d(\d+)\s*\+\s*(\d+)/);
  if (dice) {
    let total = +dice[3];
    for (let i = 0; i < Math.min(20, +dice[1]); i++) total += d(+dice[2]);
    return { total, formula: `${dice[1]}d${dice[2]}+${dice[3]}` };
  }
  if (/suprema|supreme/.test(label)) return { total: Array.from({length:10},()=>d(4)).reduce((a,b)=>a+b,20), formula: '10d4+20' };
  if (/superior/.test(label)) return { total: Array.from({length:8},()=>d(4)).reduce((a,b)=>a+b,8), formula: '8d4+8' };
  if (/maior|greater/.test(label)) return { total: Array.from({length:4},()=>d(4)).reduce((a,b)=>a+b,4), formula: '4d4+4' };
  return { total: d(4) + d(4) + 2, formula: '2d4+2' };
}
function coinAmount(text) {
  const t = String(text || '').toLowerCase();
  const num = Number((t.match(/(\d+)\s*(moedas|peças|pecas|po|gp|ouro)/) || [])[1]);
  if (num > 0) return num;
  return coinOffer(t);
}
function changeGold(c, delta) {
  ensureCharacter(c);
  const before = c.gold || 0;
  c.gold = Math.max(0, before + delta);
  if (c.coins) c.coins.gp = c.gold;
  return { before, after: c.gold };
}
function consumeAmmo(c, weaponText = '') {
  ensureCharacter(c);
  const ranged = /(arco|besta|flecha|virote)/i.test(`${weaponText} ${c.attack?.name || ''}`);
  if (!ranged) return { ok: true, note: '' };
  const isBolt = /(besta|virote)/i.test(`${weaponText} ${c.attack?.name || ''}`);
  const re = isBolt ? /(virote|virotes)/i : /(flecha|flechas)/i;
  const used = consumeInventory(c, re);
  if (!used) return { ok: false,
    error: `${c.name} não tem ${isBolt ? 'virotes' : 'flechas'} na ficha para atirar. Compre munição, use outra arma/magia ou faça outra ação — o turno não foi gasto e nenhuma flecha falsa foi narrada.` };
  return { ok: true, note: ` (${isBolt ? 'Virotes' : 'Flechas'}: ${used.beforeQty} → ${used.afterQty} na ficha.)` };
}
// ---------- Motor de magias/habilidades (efeito de verdade) ----------
// Regra do Gabriel: efeito narrado tem que acontecer no motor — dano,
// cura, condição, bônus, recurso gasto e duração — com antes→depois.
// Habilidade fora da ficha ou sem recurso é explicada com alternativa
// real, nunca narrada como se tivesse funcionado.
function sheetAbilityNames(c) {
  ensureCharacter(c);
  return [...(c.spells || []), ...(c.spellDetails || []).map((x) => x.name),
    ...(c.features || []).map((x) => x.name || x), ...(c.extraFeatures || []).map((x) => x.name || x),
    c.attack?.name || ''].filter(Boolean).map(String);
}
function knowsAbility(c, aliases) {
  const sheet = normalizeText(sheetAbilityNames(c).join(' | '));
  return aliases.some((a) => new RegExp(`(^|[^a-z0-9])${normalizeText(a).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(sheet));
}
function castAttrOf(c) {
  const key = String(c.spellcasting?.ability || '').toUpperCase().slice(0, 3);
  if (['SAB', 'WIS'].includes(key)) return 'SAB';
  if (['CAR', 'CHA'].includes(key)) return 'CAR';
  if (key === 'INT') return 'INT';
  return ['Bardo', 'Bruxo', 'Feiticeiro', 'Paladino'].includes(c.cls) ? 'CAR'
    : ['Druida', 'Clérigo', 'Patrulheiro'].includes(c.cls) ? 'SAB' : 'INT';
}
function healingAlternatives(room, char) {
  const heals = sheetAbilityNames(char).filter((x) =>
    /curar ferimentos|cure wounds|palavra curativa|healing word|imposição de mãos|lay on hands|retomar o fôlego|second wind/i.test(x));
  const potions = inventoryQty(char, /poção de cura/i);
  const healer = companionsOf(room).find((x) => x.hp > 0 && x.heal && !x.specialUsed);
  const parts = [];
  if (heals.length) parts.push(`cura da sua ficha: ${[...new Set(heals)].join(', ')}`);
  if (potions) parts.push(`beber uma poção de cura (${potions} na mochila)`);
  if (healer) parts.push(`pedir cura a ${healer.short}, seu aliado`);
  parts.push('descansar para recuperar PV/recursos');
  return parts.join('; ');
}
function abilityTarget(room, char, rawText) {
  const t = normalizeText(rawText);
  const pet = derivedPet(char);
  if (pet && (t.includes(normalizeText(pet.name)) || /\b(meu|no|na|ao|a) pet\b/.test(t)
    || t.includes(normalizeText(pet.species)))) return { kind: 'pet', pet, name: pet.name, hp: pet.hp, maxHp: pet.maxHp };
  const comp = companionsOf(room).find((x) => t.includes(normalizeText(x.short)) || t.includes(normalizeText(x.name)));
  if (comp) return { kind: 'companion', comp, name: comp.short, hp: comp.hp, maxHp: comp.maxHp };
  const ally = presentCharacters(room).find((c) => c.id !== char.id
    && t.includes(normalizeText(c.name.split(' ')[0])));
  if (ally) return { kind: 'char', char: ally, name: ally.name, hp: ally.hp, maxHp: ally.maxHp };
  return { kind: 'char', char, name: char.name, hp: char.hp, maxHp: char.maxHp };
}
function applyHealToTarget(room, owner, target, amount) {
  const before = target.hp;
  if (target.kind === 'pet') {
    const maxHp = derivedPet(owner)?.maxHp || target.maxHp;
    const stored = ensurePet(owner);
    stored.hp = clamp(stored.hp + amount, 0, maxHp);
    if (stored.hp > 0) stored.conditions = (stored.conditions || []).filter((x) => x !== 'Inconsciente');
    return { before, after: stored.hp, healed: stored.hp - before };
  }
  if (target.kind === 'companion') {
    target.comp.hp = clamp(target.comp.hp + amount, 0, target.comp.maxHp);
    if (target.comp.hp > 0) target.comp.unconscious = false;
    return { before, after: target.comp.hp, healed: target.comp.hp - before };
  }
  const healed = healCharacter(target.char, amount);
  return { before, after: target.char.hp, healed };
}
function useAbilityResource(char, key, max, label) {
  char.abilityUses = char.abilityUses || {};
  const used = Number(char.abilityUses[key]) || 0;
  if (used >= max) return null;
  char.abilityUses[key] = used + 1;
  return `${label}: ${used + 1} de ${max} usos (recupera em descanso)`;
}
const ABILITY_CATALOG = [
  { re: /(curar ferimentos|cure wounds)/, name: 'Curar Ferimentos', aliases: ['Curar Ferimentos', 'Cure Wounds'], type: 'heal', dice: 8, count: 2, slot: true },
  { re: /(palavra curativa|healing word)/, name: 'Palavra Curativa', aliases: ['Palavra Curativa', 'Healing Word'], type: 'heal', dice: 4, count: 2, slot: true },
  { re: /(curar em massa|mass cure wounds|palavra curativa em massa|mass healing word)/, name: 'Cura em Massa', aliases: ['Curar em Massa', 'Mass Cure Wounds', 'Palavra Curativa em Massa', 'Mass Healing Word'], type: 'healAll', dice: 8, count: 2, slot: true },
  { re: /(poupar os moribundos|spare the dying)/, name: 'Poupar os Moribundos', aliases: ['Poupar os Moribundos', 'Spare the Dying'], type: 'stabilize' },
  { re: /(revivificar|revivify)/, name: 'Revivificar', aliases: ['Revivificar', 'Revivify'], type: 'revive', slot: true },
  { re: /(restauração menor|restoration menor|lesser restoration)/, name: 'Restauração Menor', aliases: ['Restauração Menor', 'Lesser Restoration'], type: 'cleanse', slot: true },
  { re: /(imposição de mãos|imposicao de maos|lay on hands)/, name: 'Imposição de Mãos', aliases: ['Imposição de Mãos', 'Lay on Hands'], type: 'layHands', cls: 'Paladino' },
  { re: /(retomar o fôlego|retomar o folego|second wind)/, name: 'Retomar o Fôlego', aliases: ['Retomar o Fôlego', 'Second Wind'], type: 'secondWind', cls: 'Guerreiro' },
  { re: /(orientação|orientacao|guidance)/, name: 'Orientação', aliases: ['Orientação', 'Guidance'], type: 'guidance' },
  { re: /(resistência|resistencia|\bresistance\b)/, name: 'Resistência', aliases: ['Resistência', 'Resistance'], type: 'resistance' },
  { re: /(escudo da fé|escudo da fe|shield of faith)/, name: 'Escudo da Fé', aliases: ['Escudo da Fé', 'Shield of Faith'], type: 'condition', condition: 'Escudo da Fé', slot: true, note: '+2 de CA enquanto durar' },
  { re: /(benção|bencao|\bbless\b)/, name: 'Bênção', aliases: ['Bênção', 'Bless'], type: 'condition', condition: 'Abençoado', slot: true, note: '+1d4 em ataques e testes' },
  { re: /(heroísmo|heroismo|heroism)/, name: 'Heroísmo', aliases: ['Heroísmo', 'Heroism'], type: 'tempHp', slot: true },
  { re: /(auxílio|auxilio|\baid\b)/, name: 'Auxílio', aliases: ['Auxílio', 'Aid'], type: 'tempHp', slot: true, flatTemp: 5 },
  { re: /(invisibilidade|invisibility|fico invisível|fico invisivel)/, name: 'Invisibilidade', aliases: ['Invisibilidade', 'Invisibility'], type: 'condition', condition: 'Invisível', slot: true, note: 'ninguém vê você até atacar/conjurar' },
  { re: /(velocidade|haste)/, name: 'Velocidade', aliases: ['Velocidade', 'Haste'], type: 'condition', condition: 'Veloz', slot: true, note: '+2 de CA e movimento dobrado' },
  { re: /(maldição|maldicao|\bhex\b|amaldiçoo|amaldicoo)/, name: 'Maldição (Hex)', aliases: ['Maldição', 'Hex'], type: 'hex', slot: true, cls: 'Bruxo' },
  { re: /(marca do caçador|marca do cacador|hunter'?s mark|marco o alvo)/, name: 'Marca do Caçador', aliases: ['Marca do Caçador', "Hunter's Mark"], type: 'hunterMark', slot: true, cls: 'Patrulheiro' },
  { re: /(fúria|furia|\brage\b|entro em fúria|entro em furia)/, name: 'Fúria', aliases: ['Fúria', 'Rage'], type: 'rage', cls: 'Bárbaro' },
  { re: /(forma selvagem|wild shape|viro um? (urso|lobo|águia|aguia|animal|fera))/, name: 'Forma Selvagem', aliases: ['Forma Selvagem', 'Wild Shape'], type: 'wildShape', cls: 'Druida', minLevel: 2 },
  { re: /(canalizar divindade|channel divinity|preservar a vida|preserve life|expulsar mortos)/, name: 'Canalizar Divindade', aliases: ['Canalizar Divindade', 'Channel Divinity'], type: 'channel', cls: 'Clérigo', minLevel: 2 },
  { re: /(defesa paciente|patient defense)/, name: 'Defesa Paciente', aliases: ['Defesa Paciente', 'Patient Defense'], type: 'focusCondition', condition: 'Defendendo', cls: 'Monge', minLevel: 2 },
  { re: /(passo do vento|step of the wind)/, name: 'Passo do Vento', aliases: ['Passo do Vento', 'Step of the Wind'], type: 'focusCondition', condition: 'Veloz', cls: 'Monge', minLevel: 2 },
  { re: /(sintonia elemental|elemental attunement)/, name: 'Sintonia Elemental', aliases: ['Sintonia Elemental', 'Elemental Attunement'], type: 'condition', condition: 'Sintonia Elemental', cls: 'Monge', minLevel: 3, note: 'golpes com alcance e dano elemental' },
  { re: /(inspiração de bardo|inspiracao de bardo|bardic inspiration|dou inspiração|dou inspiracao)/, name: 'Inspiração de Bardo', aliases: ['Inspiração de Bardo', 'Bardic Inspiration'], type: 'inspiration', cls: 'Bardo' },
  { re: /(mãos mágicas|maos magicas|mage hand)/, name: 'Mãos Mágicas', aliases: ['Mãos Mágicas', 'Mage Hand'], type: 'utility', note: 'a mão espectral pega, empurra ou entrega objetos leves à distância' },
  { re: /(ilusão menor|ilusao menor|minor illusion)/, name: 'Ilusão Menor', aliases: ['Ilusão Menor', 'Minor Illusion'], type: 'utility', note: 'som ou imagem ilusória distrai quem olha' },
  { re: /(taumaturgia|thaumaturgy)/, name: 'Taumaturgia', aliases: ['Taumaturgia', 'Thaumaturgy'], type: 'utility', note: 'voz trovejante e sinais sobrenaturais impressionam a sala' },
  { re: /(moldar terra|mold earth|mover terra)/, name: 'Moldar Terra', aliases: ['Moldar Terra', 'Mold Earth'], type: 'utility', note: 'a terra se move e forma o que você moldou' },
  { re: /(elementalismo|elementalism)/, name: 'Elementalismo', aliases: ['Elementalismo', 'Elementalism'], type: 'utility', note: 'o elemento responde ao seu gesto' },
  { re: /(luzes dançantes|luzes dancantes|dancing lights)/, name: 'Luzes Dançantes', aliases: ['Luzes Dançantes', 'Dancing Lights'], type: 'utility', note: 'luzes flutuantes iluminam e distraem' },
  { re: /\b(conjuro|conjurar|lanço|lanco|uso|usar)\b[^.!?]{0,20}\bluz\b|\blight\b/, name: 'Luz', aliases: ['Luz', 'Light'], type: 'condition', condition: 'Iluminado', note: 'luz clara ao redor por 1 hora' },
];
function npcHealerResult(room, char, rawText) {
  const t = normalizeText(rawText);
  if (!/(cur|ajud|socorr)/.test(t) || !/(peço|peco|pedir|por favor|cura|curar|cure)/.test(t)) return null;
  const comp = companionsOf(room).find((x) => x.heal && x.hp > 0
    && (t.includes(normalizeText(x.short)) || t.includes(normalizeText(x.name))));
  if (comp) {
    if (comp.specialUsed)
      return { text: `${comp.short} já gastou a cura dele nesta luta/dia e balança a cabeça: “Preciso descansar para curar de novo.” Alternativas: ${healingAlternatives(room, char)}.`, advance: false, effectType: 'cura' };
    comp.specialUsed = true;
    const target = abilityTarget(room, char, rawText);
    const amount = d(8) + d(8) + 3;
    const out = applyHealToTarget(room, char, target, amount);
    return { text: `${comp.short} se aproxima, impõe as mãos e conjura a cura dele em ${target.name}: recupera ${out.healed} PV (${out.before} → ${out.after} PV)${out.before <= 0 ? ' e volta a si, olhos abertos!' : ''}. A cura do aliado foi gasta (recupera em descanso).`, advance: true, effectType: 'cura' };
  }
  const s = ensureStory(room);
  const npc = [...(campaignOf(room).npcDefs || []), ...NPCS, ...ensureStory(room).customNpcs]
    .filter((n) => !deadNpcById(room, n.id))
    .find((n) => /(druida|clérigo|clerigo|curandeir|iara|coruja|lirien)/i.test(`${n.name} ${n.role || ''}`)
    && t.includes(normalizeText(n.short || n.name.split(' ')[0])));
  if (!npc) return null;
  s.npcHealsUsed = s.npcHealsUsed || {};
  if (s.npcHealsUsed[npc.id])
    return { text: `${npc.short} já curou o grupo e está sem energia mágica por ora: “Descansem, ou usem o que têm.” Alternativas: ${healingAlternatives(room, char)}.`, advance: false, effectType: 'cura' };
  s.npcHealsUsed[npc.id] = true;
  const target = abilityTarget(room, char, rawText);
  const amount = d(8) + d(8) + 3;
  const out = applyHealToTarget(room, char, target, amount);
  return { text: `${npc.short} atende ao pedido e conjura a cura em ${target.name}: luz quente fecha os ferimentos e ${target.name} recupera ${out.healed} PV (${out.before} → ${out.after} PV)${out.before <= 0 ? ' e levanta, olhos abertos!' : ''}.`, advance: true, effectType: 'cura' };
}
function abilityResult(room, char, rawText, opts = {}) {
  const raw = String(rawText || ''), t = raw.toLowerCase();
  if (!raw.trim() || isQuestion(raw)) return null;
  if (/(não|nao|nunca|sem)\b[^.!?]{0,24}\b(conjuro|uso|usar|ativo|entro)/.test(t)) return null;
  const npcHeal = npcHealerResult(room, char, raw);
  if (npcHeal) return npcHeal;
  // Habilidades que potencializam o próximo golpe: arma o efeito e deixa
  // o ataque escrito resolver (dano extra entra no golpe de verdade).
  const arm = (flag, label) => { char[flag] = true; return label; };
  let armedNote = '';
  if (/(destruição divina|destruicao divina|divine smite)/.test(t) && (char.cls === 'Paladino' || knowsAbility(char, ['Destruição Divina', 'Divine Smite'])))
    armedNote = arm('smiteArmed', 'Destruição Divina armada: o próximo acerto soma 2d8 radiante e gasta 1 espaço.');
  else if (/ataque furtivo|sneak attack/.test(t) && (char.cls === 'Ladino' || knowsAbility(char, ['Ataque Furtivo', 'Sneak Attack'])))
    armedNote = arm('sneakArmed', 'Ataque Furtivo armado: o próximo acerto soma os dados extras da ficha.');
  else if (/(golpe atordoante|stunning strike)/.test(t) && char.cls === 'Monge' && char.level >= 5)
    armedNote = arm('stunArmed', 'Golpe Atordoante armado: o próximo acerto gasta 1 Foco e pode atordoar.');
  else if (/(surto de ação|surto de acao|action surge)/.test(t) && char.cls === 'Guerreiro' && char.level >= 2) {
    const res = useAbilityResource(char, 'actionSurge', 1, 'Surto de Ação');
    if (!res) return { text: `${char.name} já gastou o Surto de Ação (recupera em descanso). Alternativas: ataque normal, Defender, poção ou outra habilidade da ficha.`, advance: false };
    char.extraAttackArmed = true;
    armedNote = `Surto de Ação: ${res}; você ataca uma vez a mais neste turno.`;
  }
  if (armedNote && /(ataco|atacar|golpe|espada|machado|adaga|arco|besta|soco|chute)/.test(t) && opts.combat)
    return null; // o fluxo de ataque consome a flag e narra o dano extra
  if (armedNote) return { text: `${char.name} se concentra: ${armedNote}`, advance: true, effectType: 'buff' };
  const hit = ABILITY_CATALOG.find((a) => a.re.test(t));
  if (hit && ['guidance', 'resistance', 'condition', 'utility'].includes(hit.type)
      && !/(conjuro|conjurar|lanço|lanco|uso|usar|ativo|ativar|invoco)/.test(t)
      && !hit.cls) return null;
  if (!hit) {
    // Intenção clara de cura sem nomear magia: usa a cura real da ficha
    // ou explica as alternativas — nunca narra cura falsa.
    if (/(me curo|me curar|curar a mim|curo minhas|uso minha cura|conjuro cura|magia de cura)/.test(t)) {
      const healSpell = ABILITY_CATALOG.find((a) => a.type === 'heal' && knowsAbility(char, a.aliases));
      if (healSpell) return abilityResult(room, char, `Conjuro ${healSpell.name} em mim`, opts);
      return { text: `${char.name} procura uma cura e o Mestre confere a ficha: você não tem magia de cura preparada. O que funciona agora: ${healingAlternatives(room, char)}.`, advance: false, effectType: 'cura' };
    }
    return null;
  }
  ensureCharacter(char);
  const inherent = hit.cls && char.cls === hit.cls && char.level >= (hit.minLevel || 1);
  const known = inherent || knowsAbility(char, hit.aliases)
    || (hit.name === 'Curar Ferimentos' && /curar ferimentos/i.test((char.features || []).map((x) => x.name || x).join(' ')));
  if (!known) {
    const isHeal = ['heal', 'healAll', 'layHands', 'secondWind', 'stabilize', 'revive'].includes(hit.type);
    return { text: `Espera, ${char.name}: você não conhece ${hit.name} — ela não está na sua ficha${hit.cls ? ` (é habilidade de ${hit.cls}${hit.minLevel ? ` nível ${hit.minLevel}+` : ''})` : ''}, então ela não acontece — nada de cura/efeito falso. ${isHeal ? `O que você tem de cura: ${healingAlternatives(room, char)}.` : `Magias/habilidades da ficha: ${sheetAbilityNames(char).slice(0, 10).join(', ') || 'nenhuma'}. Quer usar uma dessas?`}`, advance: false, effectType: isHeal ? 'cura' : 'buff' };
  }
  if (hit.slot) {
    const maxSlots = spellSlotsMax(char);
    char.slotsUsed = char.slotsUsed || 0;
    if (char.slotsUsed >= maxSlots)
      return { text: `${char.name} está sem espaços de magia para ${hit.name} (usou ${char.slotsUsed} de ${maxSlots}; descanso ${char.cls === 'Bruxo' ? 'curto' : 'longo'} recupera). Alternativas reais: ${healingAlternatives(room, char)}. O turno não foi gasto.`, advance: false, effectType: 'cura' };
    char.slotsUsed += 1;
  }
  const slotNote = hit.slot ? ` Espaço de magia consumido (${char.slotsUsed} de ${spellSlotsMax(char)} usados).` : '';
  const mod = attrMod(char.attrs[castAttrOf(char)]);
  const target = abilityTarget(room, char, raw);
  const targetChar = target.kind === 'char' ? target.char : char;
  switch (hit.type) {
    case 'heal': {
      if (target.kind === 'char' && target.char.dead)
        return { text: `${target.name} morreu: ${hit.name} não levanta quem morreu. Use Revivificar da ficha, um templo/clérigo, ou o anfitrião reviva em Configurações.`, advance: false, effectType: 'cura' };
      let amount = mod; for (let i = 0; i < hit.count; i++) amount += d(hit.dice);
      const out = applyHealToTarget(room, char, target, Math.max(1, amount));
      return { text: `${char.name} conjura ${hit.name} em ${target.name}: luz quente fecha os ferimentos e ${target.name} recupera ${out.healed} PV (${out.before} → ${out.after} PV)${out.before <= 0 ? ' e levanta, olhos abertos!' : ''}.${slotNote}`, advance: true, effectType: 'cura' };
    }
    case 'healAll': {
      const lines = presentCharacters(room).filter((c) => !c.dead).map((c) => {
        let amount = mod; for (let i = 0; i < hit.count; i++) amount += d(hit.dice);
        const before = c.hp, healed = healCharacter(c, Math.max(1, amount));
        return `${c.name} +${healed} (${before} → ${c.hp} PV)`;
      });
      return { text: `${char.name} conjura ${hit.name} sobre o grupo: ${lines.join(', ')}.${slotNote}`, advance: true, effectType: 'cura' };
    }
    case 'stabilize': {
      if (target.kind !== 'char' || target.char.hp > 0)
        return { text: `${char.name} conjura ${hit.name}: ${target.name} já está de pé (${target.hp} PV), nada a estabilizar.`, advance: false, effectType: 'cura' };
      target.char.stable = true; target.char.deathSaves = { s: 0, f: 0 };
      return { text: `${char.name} conjura ${hit.name} em ${target.name}: a respiração estabiliza e o perigo de morte passa. Continua inconsciente a 0 PV até ser curado — mas vivo.`, advance: true, effectType: 'cura' };
    }
    case 'revive': {
      if (target.kind !== 'char' || !target.char.dead)
        return { text: `${target.name} não está morto, então ${hit.name} não é necessário agora.`, advance: false, effectType: 'cura' };
      reviveCharacter(target.char, 1);
      return { text: `${char.name} conjura ${hit.name} sobre ${target.name}: o coração volta a bater e ele abre os olhos com 1 PV, de volta à história!${slotNote}`, advance: true, effectType: 'cura' };
    }
    case 'cleanse': {
      const before = [...(targetChar.conditions || [])];
      targetChar.conditions = [];
      return { text: `${char.name} conjura ${hit.name} em ${target.name}: ${before.length ? `remove ${before.join(', ')}` : 'nenhuma condição ativa para remover'}.${slotNote}`, advance: true, effectType: 'cura' };
    }
    case 'layHands': {
      const pool = char.level * 5;
      char.layOnHandsUsed = char.layOnHandsUsed || 0;
      const left = pool - char.layOnHandsUsed;
      if (left <= 0) return { text: `${char.name} gastou toda a reserva de Imposição de Mãos (${pool} PV; descanso longo recupera). Alternativas: ${healingAlternatives(room, char)}.`, advance: false, effectType: 'cura' };
      const amount = Math.min(left, Math.max(1, target.maxHp - target.hp));
      char.layOnHandsUsed += amount;
      const out = applyHealToTarget(room, char, target, amount);
      return { text: `${char.name} usa Imposição de Mãos em ${target.name}: recupera ${out.healed} PV (${out.before} → ${out.after} PV). Reserva restante: ${pool - char.layOnHandsUsed} de ${pool} PV.`, advance: true, effectType: 'cura' };
    }
    case 'secondWind': {
      const res = useAbilityResource(char, 'secondWind', char.level >= 10 ? 4 : char.level >= 4 ? 3 : 2, 'Retomar o Fôlego');
      if (!res) return { text: `${char.name} já gastou os usos de Retomar o Fôlego (descanso recupera). Alternativas: ${healingAlternatives(room, char)}.`, advance: false, effectType: 'cura' };
      const before = char.hp, healed = healCharacter(char, d(10) + char.level);
      return { text: `${char.name} usa Retomar o Fôlego: respira fundo e recupera ${healed} PV (${before} → ${char.hp} PV). ${res}.`, advance: true, effectType: 'cura' };
    }
    case 'guidance':
      targetChar.guidanceDie = 4;
      return { text: `${char.name} conjura Orientação em ${target.name}: +1d4 guardado para o próximo teste de perícia (o motor soma sozinho). Truque: nenhum espaço gasto.`, advance: true, effectType: 'buff' };
    case 'resistance':
      targetChar.resistanceDie = 4;
      return { text: `${char.name} conjura Resistência em ${target.name}: +1d4 guardado para a próxima salvaguarda. Truque: nenhum espaço gasto.`, advance: true, effectType: 'buff' };
    case 'tempHp': {
      const amount = hit.flatTemp || Math.max(1, mod + char.level);
      const before = targetChar.tempHp || 0;
      targetChar.tempHp = Math.max(before, amount);
      return { text: `${char.name} conjura ${hit.name} em ${target.name}: PV temporários ${before} → ${targetChar.tempHp} (absorvem dano antes dos PV reais).${slotNote}`, advance: true, effectType: 'buff' };
    }
    case 'condition': {
      addCondition(targetChar, hit.condition);
      return { text: `${char.name} ${hit.slot ? 'conjura' : 'usa'} ${hit.name}${target.name !== char.name ? ` em ${target.name}` : ''}: condição ${hit.condition} ativa${hit.note ? ` (${hit.note})` : ''}.${slotNote}`, advance: true, effectType: 'buff' };
    }
    case 'hex':
      char.hexArmed = true;
      return { text: `${char.name} amaldiçoa o alvo com Maldição: cada acerto seu soma +1d6 necrótico enquanto durar.${slotNote}`, advance: true, effectType: 'buff' };
    case 'hunterMark':
      char.hunterMarkArmed = true;
      return { text: `${char.name} marca a presa com Marca do Caçador: cada acerto seu soma +1d6 de dano enquanto durar.${slotNote}`, advance: true, effectType: 'buff' };
    case 'rage': {
      const max = char.level >= 17 ? 6 : char.level >= 12 ? 5 : char.level >= 6 ? 4 : char.level >= 3 ? 3 : 2;
      const res = useAbilityResource(char, 'rage', max, 'Fúria');
      if (!res) return { text: `${char.name} já gastou todas as Fúrias de hoje (descanso longo recupera).`, advance: false };
      addCondition(char, 'Furioso');
      return { text: `${char.name} entra em FÚRIA: olhos em brasa, músculos tensos — +2 de dano nos golpes corpo a corpo e metade do dano físico recebido enquanto durar. ${res}.`, advance: true, effectType: 'buff' };
    }
    case 'wildShape': {
      const res = useAbilityResource(char, 'wildShape', 2, 'Forma Selvagem');
      if (!res) return { text: `${char.name} já gastou as Formas Selvagens (descanso curto/longo recupera).`, advance: false };
      const beast = (t.match(/viro um? (urso|lobo|águia|aguia|animal|fera)/) || [])[1] || 'fera';
      const before = char.tempHp || 0;
      char.tempHp = Math.max(before, char.level);
      addCondition(char, 'Forma Selvagem');
      return { text: `${char.name} usa Forma Selvagem e vira ${beast}: PV temporários ${before} → ${char.tempHp} protegem o corpo real, e os ataques naturais valem no combate. ${res}.`, advance: true, effectType: 'buff' };
    }
    case 'channel': {
      const res = useAbilityResource(char, 'channelDivinity', char.level >= 6 ? 3 : 2, 'Canalizar Divindade');
      if (!res) return { text: `${char.name} já gastou o Canalizar Divindade (descanso recupera).`, advance: false };
      if (/expulsar/.test(t))
        return { text: `${char.name} ergue o símbolo sagrado e Canaliza Divindade para Expulsar Mortos-Vivos: a luz divina varre a cena e mortos-vivos próximos recuam aterrorizados. ${res}.`, advance: true, effectType: 'buff' };
      const lines = presentCharacters(room).filter((c) => !c.dead && c.hp < c.maxHp / 2).map((c) => {
        const before = c.hp, healed = healCharacter(c, Math.max(1, char.level * 5 - before));
        return `${c.name} +${healed} (${before} → ${c.hp} PV)`;
      });
      return { text: `${char.name} Canaliza Divindade — Preservar a Vida: ${lines.length ? lines.join(', ') : 'ninguém abaixo da metade dos PV para restaurar'}. ${res}.`, advance: true, effectType: 'cura' };
    }
    case 'focusCondition': {
      char.focusUsed = char.focusUsed || 0;
      if (char.focusUsed >= char.level)
        return { text: `${char.name} está sem Pontos de Foco para ${hit.name} (descanso curto recupera).`, advance: false };
      char.focusUsed += 1;
      addCondition(char, hit.condition);
      return { text: `${char.name} usa ${hit.name} (1 Ponto de Foco; restam ${char.level - char.focusUsed}): condição ${hit.condition} ativa — ${hit.condition === 'Defendendo' ? 'inimigos têm mais dificuldade para acertar você' : 'movimento rápido sem provocar ataques'}.`, advance: true, effectType: 'buff' };
    }
    case 'inspiration': {
      const maxUses = Math.max(1, attrMod(char.attrs.CAR));
      char.inspirationUsed = char.inspirationUsed || 0;
      if (char.inspirationUsed >= maxUses)
        return { text: `${char.name} já gastou as Inspirações de Bardo de hoje (descanso longo recupera).`, advance: false };
      const ally = presentCharacters(room).find((c) => c.id !== char.id && c.hp > 0);
      if (!ally) return { text: `${char.name} prepara a Inspiração de Bardo, mas não há aliado presente para recebê-la.`, advance: false };
      char.inspirationUsed += 1;
      ally.inspirationDie = char.level >= 15 ? 12 : char.level >= 10 ? 10 : char.level >= 5 ? 8 : 6;
      return { text: `${char.name} concede Inspiração de Bardo a ${ally.name}: dado d${ally.inspirationDie} guardado para somar a um teste ou ataque (${char.inspirationUsed} de ${maxUses} usos).`, advance: true, effectType: 'buff' };
    }
    case 'utility':
      return { text: `${char.name} conjura ${hit.name}: ${hit.note}. Truque: nenhum espaço de magia gasto.`, advance: true, effectType: 'buff' };
    default:
      return null;
  }
}
// Dano em personagem/companheiro: PV temporários absorvem primeiro e a
// Fúria do bárbaro reduz dano físico pela metade.
function damageEntity(entity, amount, physical = true) {
  let dmg = Math.max(0, Math.round(amount));
  if (physical && hasCondition(entity, 'Furioso')) dmg = Math.floor(dmg / 2);
  const temp = Math.max(0, Number(entity.tempHp) || 0);
  const absorbed = Math.min(temp, dmg);
  entity.tempHp = temp - absorbed;
  entity.hp = Math.max(0, entity.hp - (dmg - absorbed));
  return { dmg, absorbed };
}
// Bônus armados (Destruição/Furtivo/Atordoante/Maldição/Marca/Fúria)
// entram no golpe de verdade, com nota visível.
function consumeAttackAbilityBonuses(room, ch, mon) {
  let dmg = 0; const notes = [];
  if (hasCondition(ch, 'Furioso')) { dmg += 2; notes.push('Fúria +2'); }
  if (ch.hexArmed) { const x = d(6); dmg += x; notes.push(`Maldição +${x} necrótico`); }
  if (ch.hunterMarkArmed) { const x = d(6); dmg += x; notes.push(`Marca do Caçador +${x}`); }
  if (ch.smiteArmed) {
    ch.smiteArmed = false;
    const maxSlots = spellSlotsMax(ch); ch.slotsUsed = ch.slotsUsed || 0;
    if (ch.slotsUsed < maxSlots) { ch.slotsUsed += 1; const x = d(8) + d(8); dmg += x; notes.push(`Destruição Divina +${x} radiante (espaço gasto: ${ch.slotsUsed} de ${maxSlots})`); }
    else notes.push('Destruição Divina sem espaço de magia: não aconteceu');
  }
  if (ch.sneakArmed) {
    ch.sneakArmed = false;
    const dice = Math.ceil(ch.level / 2); let x = 0;
    for (let i = 0; i < dice; i++) x += d(6);
    dmg += x; notes.push(`Ataque Furtivo +${x} (${dice}d6)`);
  }
  if (ch.stunArmed) {
    ch.stunArmed = false;
    ch.focusUsed = ch.focusUsed || 0;
    if (ch.focusUsed < ch.level) {
      ch.focusUsed += 1;
      const dc = 8 + profBonusFor(ch.level) + attrMod(ch.attrs.SAB);
      const save = d(20) + 2;
      if (save < dc) { addCondition(mon, 'Atordoado'); notes.push(`Golpe Atordoante: ${mon.name} rolou ${save} contra CD ${dc} e ficou ATORDOADO`); }
      else notes.push(`Golpe Atordoante: ${mon.name} rolou ${save} contra CD ${dc} e resistiu`);
    } else notes.push('Golpe Atordoante sem Foco: não aconteceu');
  }
  return { dmg, note: notes.length ? ` (${notes.join('; ')})` : '' };
}

function consumableResult(room, char, rawText, opts = {}) {
  const t = String(rawText || '').toLowerCase();
  ensureCharacter(char);
  if (/\b(não|nao|nunca|jamais|sem)\b[^.!?]{0,25}\b(bebo|beber|como|comer|tomo|tomar|uso|usar|pago|pagar|atiro|atirar)\b/.test(t))
    return null; // negação explícita: nada é consumido/pago
  // --- Poção de cura: si, aliado, pet ou companheiro NPC ---
  if (/(bebo|beber|tomo|tomar|uso|usar|engulo|dou|dar|despejo|administro).{0,40}poção|poção.{0,30}(bebo|beber|tomo|tomar|dou|dar)/.test(t)
      && /(cura|curativa|healing)/.test(t)) {
    const item = char.inventory.find((x) => /poção de cura|poção curativa/i.test(x.name));
    if (!item)
      return { kind: 'answer', mechanical: true,
        text: `Espera, ${char.name}: você não tem poção de cura na ficha (estoque: 0), então nenhuma cura acontece e o turno continua seu. Compre uma poção, peça ajuda a quem cura ou descanse. Inventário atual: ${char.equipment.join(', ') || 'vazio'}.` };
    const ally = presentCharacters(room).find((c) => c.id !== char.id
      && t.includes(c.name.split(' ')[0].toLowerCase().replace(/[^a-zà-ÿ]/g, '')));
    const petOwner = presentCharacters(room).find((c) => derivedPet(c)
      && (t.includes(derivedPet(c).name.toLowerCase()) || /(meu pet|no pet|para o pet|pro pet)/.test(t) && c.id === char.id));
    const comp = companionsOf(room).find((c) => t.includes(String(c.short).toLowerCase().replace(/^o |^a /, '')));
    const target = ally || char;
    if (!petOwner && !comp && target.dead)
      return { kind: 'answer', mechanical: true,
        text: `Espera, ${char.name}: ${target.name} morreu e poção de cura não levanta quem morreu. A poção continua na sua ficha e o turno continua seu.` };
    const used = consumeInventory(char, /poção de cura|poção curativa/i);
    const heal = potionHealing(item);
    if (petOwner) {
      const pet = derivedPet(petOwner), stored = ensurePet(petOwner);
      const before = stored.hp;
      stored.hp = Math.min(pet.maxHp, stored.hp + heal.total);
      if (stored.hp > 0) stored.conditions = (stored.conditions || []).filter((x) => x !== 'Inconsciente');
      return { kind: 'narrate', advance: true, mechanical: true,
        text: `${char.name} usa 1 poção de cura em ${pet.name} (${pet.species} de ${petOwner.name}): cura ${heal.formula} = ${heal.total}, PV ${before} → ${stored.hp}/${pet.maxHp}${before <= 0 && stored.hp > 0 ? ' e o pet acorda, vivo' : ''}. Poções de cura na ficha de ${char.name}: ${used.beforeQty} → ${used.afterQty}.` };
    }
    if (comp) {
      const before = comp.hp;
      comp.hp = Math.min(comp.maxHp, comp.hp + heal.total);
      comp.unconscious = comp.hp <= 0;
      if (comp.hp > 0) comp.conditions = (comp.conditions || []).filter((x) => x !== 'Inconsciente');
      return { kind: 'narrate', advance: true, mechanical: true,
        text: `${char.name} usa 1 poção de cura em ${comp.short}, aliado do grupo: cura ${heal.formula} = ${heal.total}, PV ${before} → ${comp.hp}/${comp.maxHp}${before <= 0 && comp.hp > 0 ? ' e ele acorda, de volta à luta' : ''}. Poções de cura na ficha de ${char.name}: ${used.beforeQty} → ${used.afterQty}.` };
    }
    const before = target.hp;
    const healed = healCharacter(target, heal.total);
    return { kind: 'narrate', advance: true, mechanical: true,
      text: target.id === char.id
        ? `${char.name} desarrolha a poção de cura e bebe de uma vez: gosto de cereja e ferro, calor fechando os ferimentos. Recupera ${healed} PV (cura ${heal.formula} = ${heal.total}) (${before} → ${target.hp}/${target.maxHp} PV). Poções de cura na ficha: ${used.beforeQty} → ${used.afterQty}.`
        : `${char.name} dá 1 poção de cura para ${target.name}: cura ${heal.formula} = ${heal.total}, recupera ${healed} PV (${before} → ${target.hp}/${target.maxHp} PV)${before <= 0 && target.hp > 0 ? ' e abre os olhos, de volta' : ''}. Poções de cura na ficha de ${char.name}: ${used.beforeQty} → ${used.afterQty}.` };
  }
  // --- Comida/bebida do inventário (ração, pão, cerveja guardada...) ---
  const foodMatch = t.match(/(como|comer|bebo|beber|uso|usar|consumo|consumir).{0,35}(ração|racao|rações|racoes|pão|pao|queijo|fruta|comida|refeição|refeicao|cerveja|vinho|suco|chá|cha\b|água da garrafa|agua da garrafa)/);
  if (foodMatch && !/(poção|pocao)/.test(t)) {
    const word = foodMatch[2];
    const re = /ração|racao|rações|racoes/.test(word) ? /(ração|racao|rações|racoes)/i
      : /cerveja/.test(word) ? /cerveja/i : /vinho/.test(word) ? /vinho/i
      : /pão|pao/.test(word) ? /(pão|pao)/i : /queijo/.test(word) ? /queijo/i
      : /fruta/.test(word) ? /fruta/i : /suco/.test(word) ? /suco/i
      : /chá|cha/.test(word) ? /(chá|cha)/i
      : /(comida|refeição|refeicao|ração|racao|pão|pao)/i;
    const used = consumeInventory(char, re);
    if (used)
      return { kind: 'narrate', advance: true, mechanical: true,
        text: `${char.name} consome ${used.item.name} da própria mochila, sem pressa, recuperando o fôlego. ${used.item.name} na ficha: ${used.beforeQty} → ${used.afterQty}.` };
    // Sem estoque: pedir/comer no lugar que serve vira compra real (1 po);
    // água é grátis. Fora de lugar com comida, avisa sem narrar refeição falsa.
    const placeServes = /(taverna|vila|praça|praca|porto|mercado|aldeia|salao|salão)/.test(stageOf(room).id);
    if (/água|agua/.test(word))
      return { kind: 'narrate', advance: false, mechanical: true,
        text: `${char.name} bebe água e mata a sede em ${stageOf(room).place}. Sem custo e sem gastar a vez.` };
    if (placeServes && /(peço|peco|pedir|quero|como|comer|bebo|beber|almoço|almoco|janto|jantar)/.test(t)) {
      if ((char.gold || 0) < 1)
        return { kind: 'answer', mechanical: true,
          text: `Espera, ${char.name}: você não tem ${word} na mochila nem ouro para comprar (saldo: ${char.gold || 0} po). Ninguém serve fiado sem combinar — peça ajuda, ofereça um favor ou faça outra coisa. O turno continua seu.` };
      const gold = changeGold(char, -1);
      return { kind: 'narrate', advance: false, mechanical: true,
        text: `${char.name} pede ${word} em ${stageOf(room).place}, é servido e consome na hora. Pagou 1 po: ouro ${gold.before} → ${gold.after} po na ficha.` };
    }
    return { kind: 'answer', mechanical: true,
      text: `Espera, ${char.name}: você não tem ${word} na mochila (estoque: 0) e aqui não há quem sirva. Nenhuma refeição falsa foi narrada e o turno continua seu. Compre suprimentos ou peça a alguém.` };
  }
  // --- Munição fora de combate (tiro de prática/alvo): consome de verdade ---
  if (!opts.combat && /(atiro|atirar|disparo|disparar|lanço uma flecha|lanco uma flecha).{0,40}(flecha|virote|arco|besta|alvo)/.test(t)) {
    const ammo = consumeAmmo(char, t);
    if (!ammo.ok) return { kind: 'answer', mechanical: true, text: `Espera, ${ammo.error}` };
    return { kind: 'narrate', advance: true, mechanical: true,
      text: `${char.name} mira e atira em ${stageOf(room).place}: a flecha assobia e crava no alvo, perfurando fundo.${ammo.note}` };
  }
  // --- Itens de uso e transferência: efeito de verdade na ficha ---
  if (/(acendo|acender|uso|usar|pego).{0,30}(tocha|lamparina|lanterna)/.test(t)) {
    const used = consumeInventory(char, /tocha|lamparina|lanterna/i);
    if (!used && !/(lamparina|lanterna)/.test(t))
      return { kind: 'answer', mechanical: true, text: `Espera, ${char.name}: você não tem tocha na ficha (estoque: 0), então nenhuma luz acende. Compre tochas ou peça a alguém. O turno continua seu.` };
    addCondition(char, 'Iluminado');
    return { kind: 'narrate', advance: false, mechanical: true,
      text: `${char.name} acende ${used ? used.item.name : 'a lamparina'}: luz clara espanta a escuridão ao redor (condição Iluminado).${used ? ` ${used.item.name} na ficha: ${used.beforeQty} → ${used.afterQty}.` : ''}` };
  }
  if (/(uso|usar|aplic\w*).{0,40}(antitoxina|antídoto|antidoto)/.test(t)) {
    const used = consumeInventory(char, /antitoxina|antídoto|antidoto/i);
    if (!used) return { kind: 'answer', mechanical: true, text: `Espera, ${char.name}: você não tem antitoxina na ficha, então nenhum veneno é neutralizado. O turno continua seu.` };
    const had = hasCondition(char, 'Envenenado'); removeCondition(char, 'Envenenado');
    return { kind: 'narrate', advance: true, mechanical: true,
      text: `${char.name} usa a antitoxina: ${had ? 'o veneno perde a força e a condição Envenenado sai da ficha' : 'proteção contra veneno por 1 hora'}. Antitoxina na ficha: ${used.beforeQty} → ${used.afterQty}.` };
  }
  if (/(uso|usar).{0,40}kit de curandeiro/.test(t)) {
    const used = consumeInventory(char, /kit de curandeiro/i);
    if (!used) return { kind: 'answer', mechanical: true, text: `Espera, ${char.name}: você não tem kit de curandeiro na ficha. Estabilize com Medicina, magia ou poção. O turno continua seu.` };
    const ally = presentCharacters(room).find((c) => c.id !== char.id && c.hp <= 0 && !c.dead);
    if (ally) { ally.stable = true; ally.deathSaves = { s: 0, f: 0 }; }
    return { kind: 'narrate', advance: true, mechanical: true,
      text: ally ? `${char.name} usa o kit de curandeiro em ${ally.name}: estabilizado, fora de perigo de morte (continua a 0 PV até ser curado). Kit na ficha: ${used.beforeQty} → ${used.afterQty}.`
        : `${char.name} abre o kit de curandeiro e trata os ferimentos do grupo com bandagens e ervas. Kit na ficha: ${used.beforeQty} → ${used.afterQty}.` };
  }
  const giveItem = t.match(/(?:dou|entrego|passo)\s+(?:minha?|meu|uma?|o|a)?\s*(corda|tocha|poção de cura|ração|flechas|adaga|espada|escudo|bordão|bastão)\s+(?:para|pro|pra|ao|à)\s+(\w+)/);
  if (giveItem) {
    const ally = presentCharacters(room).find((c) => c.id !== char.id
      && normalizeText(c.name.split(' ')[0]) === normalizeText(giveItem[2]));
    if (ally) {
      const used = consumeInventory(char, new RegExp(giveItem[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
      if (!used) return { kind: 'answer', mechanical: true, text: `Espera, ${char.name}: você não tem ${giveItem[1]} na ficha para dar a ${ally.name}. O turno continua seu.` };
      ally.inventory = ally.inventory || [];
      const existing = ally.inventory.find((x) => normalizeText(x.name) === normalizeText(used.item.name));
      if (existing) existing.qty = (existing.qty || 1) + 1; else ally.inventory.push({ name: used.item.name, qty: 1, weight: used.item.weight || 0, notes: '', attuned: false, magic: false });
      ensureCharacter(ally);
      return { kind: 'narrate', advance: false, mechanical: true,
        text: `${char.name} entrega ${used.item.name} para ${ally.name}: sai da ficha de ${char.name} (${used.beforeQty} → ${used.afterQty}) e entra na mochila de ${ally.name}.` };
    }
  }
  // --- Moedas: pagar/gorjeta/suborno e receber recompensa/pagamento ---
  const amount = coinAmount(t) || (/\b(a|uma) moeda\b/.test(t) ? 1 : 0);
  if (amount > 0 && /(pago|pagar|pagamento|gorjeta|suborn|entrego|dou|deixo).{0,50}(moeda|peças|pecas|po\b|ouro|gorjeta|suborno)/.test(t)
      && !/(convido|convidar|grupo)/.test(t)
      && !/(\bse\b|\bcaso\b|quando|depois|amanhã|amanha)/.test(t)) {
    if ((char.gold || 0) < amount)
      return { kind: 'answer', mechanical: true,
        text: `Espera, ${char.name}: você tem ${char.gold || 0} po — não dá para dar/pagar ${amount} po. Saldo insuficiente, nenhum pagamento falso foi narrado e o turno continua seu. Ofereça ${char.gold || 0} po ou menos, ou negocie.` };
    const gold = changeGold(char, -amount);
    const kind = /gorjeta/.test(t) ? 'de gorjeta' : /suborn/.test(t) ? 'de suborno, discretamente' : '';
    const recipient = /para o cliente|pro cliente|ao cliente/.test(t) ? 'um cliente'
      : /marta/.test(t) ? 'Marta' : /élio|elio/.test(t) ? 'Élio' : /bruna/.test(t) ? 'Bruna'
      : /mercador/.test(t) ? 'o mercador' : /guarda/.test(t) ? 'o guarda' : null;
    return { kind: 'narrate', advance: true, mechanical: true,
      text: recipient
        ? `${char.name} entrega ${amount} po para ${recipient} ${kind} em ${stageOf(room).place}, moedas contadas uma a uma. Ouro na ficha: ${gold.before} → ${gold.after} po.`
        : `${char.name} paga ${amount} po ${kind} em ${stageOf(room).place}, moedas contadas uma a uma. Ouro na ficha: ${gold.before} → ${gold.after} po.` };
  }
  if (amount > 0 && /(recebo|receber|recolho|coleto|pego|ganho).{0,50}(recompensa|pagamento|moeda|peças|pecas|po\b|ouro)/.test(t)) {
    const gold = changeGold(char, amount);
    return { kind: 'narrate', advance: true, mechanical: true,
      text: `${char.name} recebe ${amount} po em ${stageOf(room).place} e guarda na bolsa, contando as moedas. Ouro na ficha: ${gold.before} → ${gold.after} po.` };
  }
  return null;
}
// Fala social bem-intencionada NUNCA é ataque: "só quero ajudar", "vim para
// acabar com o sofrimento da cidade", "acabar com o problema/medo/a ameaça
// dos goblins" é conversa/persuasão com quem está ouvindo — o objeto de
// "acabar com" é uma abstração, não a pessoa com quem se fala.
function isBenignSocialSpeech(t) {
  return /(só quero ajudar|so quero ajudar|quero ajudar|vim (para|pra) ajudar|estou aqui para ajudar|quero (proteger|salvar) (a cidade|a vila|vocês|voces|todos|ela|ele|você|voce|a|o)|acabar com (o|a|os|as|esse|essa|este|esta)? ?(sofrimento|problema|medo|ameaça|ameaca|terror|pesadelo|perigo|fome|doença|doenca|corrupção|corrupcao|injustiça|injustica|violência|violencia|caos|maldição|maldicao|mal\b))/.test(t);
}
// Intenção CONDICIONAL não é ataque agora: "vou acalmá-los, caso eles me
// ataquem, vou matar eles" = acalmar agora, lutar SÓ se atacarem. O verbo
// de luta governado por "caso/se/quando ... atacarem/vierem" não inicia
// combate; só verbo de luta incondicional ("ataco os goblins") inicia.
const FIGHT_VERB_RE = /(matar|mato|atacar|ataco|lutar|enfrentar|combate|batalha|exterminar|agredir|bater|esfaque|apunhal|acabar com (os|as|o|a) (goblins|lobos|rak|inimigos?|cultistas|piratas|kobolds|monstros|guardas|criaturas))/;
// Negação explícita de violência ("não ataco", "sem atacar", "espada
// embainhada", "mãos levantadas", "só com a voz") cancela qualquer leitura
// de combate da frase inteira — o jogador declarou que NÃO vai lutar.
const NO_FIGHT_RE = /(não ataco|nao ataco|não vou atacar|nao vou atacar|não quero lutar|nao quero lutar|sem atacar|sem lutar|sem violência|sem violencia|espada embainhada|arma embainhada|lâmina embainhada|lamina embainhada|mãos levantadas|maos levantadas|mãos para cima|maos para cima|intimido só com a voz|intimido so com a voz|só com a voz|so com a voz|não levanto a mão|nao levanto a mao)/;
const declaresNoFight = (t) => NO_FIGHT_RE.test(String(t || '').toLowerCase());
// Plano futuro / fala relatada não é combate agora: "falo para a Marta que
// vou matar os goblins amanhã, depois de descansar" é conversa sobre o
// plano — ninguém teleporta para a floresta. "Agora mesmo" volta a ser luta.
function isFutureFightPlan(t) {
  const x = String(t || '').toLowerCase();
  if (/(agora mesmo|já agora|ja agora|imediatamente|neste instante|sem esperar)/.test(x)) return false;
  if (/(amanhã|amanha|mais tarde|depois de descansar|depois do descanso|no futuro|quando amanhecer|ao amanhecer)[^.!?]{0,60}(matar|atacar|lutar|enfrentar|acabar com)/.test(x)) return true;
  if (/(matar|atacar|lutar|enfrentar|acabar com)[^.!?]{0,40}(amanhã|amanha|mais tarde|depois de descansar|depois do descanso)/.test(x)) return true;
  return /\b(falo|digo|conto|prometo|aviso|explico|garanto)\b[^.!?]{0,70}\bque\b[^.!?]{0,40}\b(vou|vamos|pretendo|quero)\b[^.!?]{0,25}\b(matar|atacar|lutar|enfrentar|acabar com)\b/.test(x);
}
function hasUnconditionalFight(t) {
  if (declaresNoFight(t)) return false;
  if (isFutureFightPlan(t)) return false;
  const parts = String(t || '').split(/([,;.!?]+)/);
  let conditional = false;
  for (let i = 0; i < parts.length; i += 2) {
    const clause = parts[i] || '';
    const delim = parts[i + 1] || '';
    // Cláusula negada ("não ataco", "nunca mato") nunca conta como luta.
    const negated = /\b(não|nao|nunca|jamais|sem)\b[^,;.!?]{0,20}\b(ataco|atacar|mato|matar|lutar|luto|agredir|bater|enfrentar)\b/.test(clause);
    // Qualquer "se/caso/quando ..." abre escopo condicional até o fim da
    // frase: "se houver vigia, paro; se ele não recuar, ataco" é prontidão,
    // não ataque agora.
    const condHere = /^\s*(e\s+)?(caso|se|quando|apenas se|só se|so se|somente se)\b/.test(clause)
      || (/\b(caso|se|quando)\b/.test(clause)
        && /(ataquem|atacarem|atacar|vierem|avançarem|avancarem|partirem|tentarem|rosnarem|houver|recuar|não|nao)/.test(clause));
    if (FIGHT_VERB_RE.test(clause) && !negated && !conditional && !condHere) return true;
    if (condHere) conditional = true;
    if (/[.!?]/.test(delim)) conditional = false;
  }
  return false;
}
// Condicional de verdade exige "se/caso/quando": negação pura ("não vou
// atacar a Marta, só conversar") NÃO é ameaça condicional/intimidação.
const isConditionalFightOnly = (t) => FIGHT_VERB_RE.test(t) && !hasUnconditionalFight(t)
  && /(^|[,;]\s*)(se|caso|quando|apenas se|só se|so se|somente se)\b|\bse\s+(me|ele|ela|eles|você|voce)\b[^.!?]{0,25}\b(atac|vier|avanç|avanc)/.test(String(t || '').toLowerCase());
// Domar/acalmar animais com calma — intimidade com lobos, postura de alfa,
// chefe da alcateia, deixar tranquilos — é Lidar com Animais, narrando
// calma e linguagem corporal. Intimidação/grito só se o jogador disser
// assustar/gritar/berrar explicitamente.
function isCalmAnimalIntent(t) {
  return /(domar|amansar|acalm\w*|tranquiliz\w*|deixar (eles |os lobos )?tranquilos|intimidade com (os )?lobos|\balfa\b|chefe da alcateia|fazer amizade com (os )?lobos|ganhar a confiança dos lobos|ganhar a confianca dos lobos)/.test(t);
}
const wantsShoutScare = (t) => /(grit|berr|assust|espant|rugir|rugido)/.test(t);
// Combate contra NPC só com verbo de ataque EXPLÍCITO dirigido a ele:
// "ataco a Marta", "matar o mercador", "acabar com a Marta", "parto para
// cima do prefeito". Verbo solto na frase mirando outra coisa ("digo para a
// Marta que vim acabar com o sofrimento") não transforma o ouvinte em alvo.
const NPC_ATTACK_VERB = '(?:atacar|ataco|ataque|matar|mato|agredir|agrido|bater|bato|soc[ao]r?|chut[ao]r?|esfaque\\w*|apunhal\\w*|derrub[ao]r?|enfrent[ao]r?|extermin[ao]r?|golpe[ao]r?|espanc[ao]r?|estrangul[ao]r?|enforc[ao]r?|lutar (?:contra|com)|brigar (?:contra|com)|brigo|desafiar|desafio|partir para cima|parto para cima|parto pra cima|acabar com|murro|joelhada|cabeçada|cabecada|quebrar a cara)';
function explicitAttackOn(t, targetSource) {
  const directed = new RegExp(`${NPC_ATTACK_VERB}\\b[^.!?]{0,25}?(?:${targetSource})\\b`);
  if (directed.test(t)) return true;
  // "Marta, vou te matar!": alvo nomeado + ameaça direta em segunda pessoa.
  if (new RegExp(`(?:${targetSource})\\b[^.!?]{0,30}\\b(?:te|você|voce|vc)\\b[^.!?]{0,15}\\b(?:matar|atacar|bater|agredir|esfaquear|apunhalar)\\b`).test(t)) return true;
  // "Falo com a Marta e depois ataco ela": pronome retoma o alvo nomeado.
  return new RegExp(`(?:${targetSource})\\b`).test(t)
    && /\b(ataco|mato|bato|soco|chuto|agredo|esfaqueio|apunhalo)\b[^.!?]{0,15}\b(nela|nele|ela|ele)\b/.test(t);
}
function attackNpcTarget(room, t) {
  t = stripNegatedFight(t);
  if (/(queda de braço|queda de braco|jogo de|aposta|corrida|disputa de)/.test(t)) return null;
  const dead = deadNpcMentioned(room, t);
  if (dead && explicitAttackOn(t, String(dead.short || dead.name).toLowerCase().split(' ').at(-1)))
    return { ...dead, dead: true };
  const campNpc = (campaignOf(room).npcDefs || []).find((n) => n.match.test(t));
  // "atacar os piratas" é luta contra piratas, não contra a Capitã Maré.
  const campSource = campNpc?.id === 'capita-mare' ? '(?:capitã|capita|maré|mare)' : campNpc?.match.source;
  if (campNpc && explicitAttackOn(t, campSource)) return campNpc;
  const custom = ensureStory(room).customNpcs.find((n) => t.includes(n.name.toLowerCase().split(' ')[0]));
  if (custom) {
    const first = custom.name.toLowerCase().split(' ')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (explicitAttackOn(t, first)) return { ...custom, short: custom.name.split(' ')[0], pronoun: 'ele' };
  }
  const named = NPCS.find((n) => n.id !== 'rak' && n.match.test(t));
  // "bater no balcão" é bater no móvel, não na Marta.
  const namedSource = named?.id === 'marta' ? '(?:marta|taverneira|garçom|garcom)' : named?.match.source;
  if (named && explicitAttackOn(t, namedSource)) {
    const here = !named.place || named.place === stageOf(room).id || (named.id === 'elio' && ensureStory(room).stage <= 2);
    return here ? named : { ...named, absent: true };
  }
  if (explicitAttackOn(t, 'mercador')) return { id: 'mercador', name: 'o mercador', short: 'o mercador', pronoun: 'ele' };
  if (explicitAttackOn(t, '(?:cliente|viajante|bêbado|bebado)')) return { id: 'cliente', name: 'um cliente da taverna', short: 'o cliente', pronoun: 'ele' };
  if (explicitAttackOn(t, '(?:morador|aldeão|aldeao|civil)')) return { id: 'morador', name: 'um morador', short: 'o morador', pronoun: 'ele' };
  return null;
}
// A IA só pode decidir combate se o jogador pediu luta de verdade: ataque
// explícito a NPC/inimigo ou vontade clara de lutar. Fala social de ajuda
// ("acabar com o sofrimento") decidida como combate é rejeitada/regenerada.
function hasExplicitCombatIntent(room, rawText) {
  const t = String(rawText || '').toLowerCase();
  // Acalmar/domar animais e luta só condicional ("caso me ataquem, mato")
  // nunca são combate agora — nem contra os lobos, nem trocando o inimigo
  // da cena (lobos presentes não viram goblins).
  if (declaresNoFight(t)) return false;
  if (isFutureFightPlan(t)) return false;
  if (isCalmAnimalIntent(t) && !wantsShoutScare(t)) return false;
  if (isConditionalFightOnly(t)) return false;
  if (attackNpcTarget(room, t)) return true;
  if (isBenignSocialSpeech(t)) return false;
  return hasUnconditionalFight(t)
    || /(quero (o )?combate|quero (a )?batalha|partir para cima|parto para cima)/.test(t);
}
function npcCombatResult(room, char, npc, opts = {}) {
  const story = ensureStory(room);
  if (npc.dead || deadNpcById(room, npc.id))
    return { kind: 'answer', text: `Espera, ${char.name}: ${npc.short || npc.name} já está ${npc.pronoun === 'ela' ? 'morta' : 'morto'} — o corpo continua onde caiu e ninguém ali esqueceu. Atacar de novo não muda nada além de piorar sua reputação diante de quem assiste, em luto e com medo. Quer lidar com as consequências, falar com quem ficou, ou seguir a missão?` };
  if (npc.absent)
    return { kind: 'answer', text: `Espera, ${char.name}: ${npc.short} não está aqui em ${stageOf(room).place}. Quer ir até onde ${npc.pronoun} está, ou atacar alguém que esteja aqui?` };
  const wasCompanion = companionById(room, npc.id);
  if (wasCompanion) {
    removeCompanion(room, npc.id);
    remember(room, `${char.name} atacou o próprio aliado ${wasCompanion.name}; ele saiu do grupo na hora, traído.`);
  }
  const spec = npcCombatSpec(room, npc);
  // Briga não letal: só desmaia, ninguém morre e o guarda não entra na
  // luta — a multidão separa quando um dos dois cai.
  spec.nonlethal = !!opts.nonlethal;
  if (spec.nonlethal) spec.guardJoins = false;
  room.pendingNpcCombat = spec;
  story.encounter = null;
  story.flags.reputation = (story.flags.reputation || 0) - (spec.nonlethal ? 0 : 1);
  recordSocial(room, npc.id, spec.nonlethal ? 'briga não letal' : 'ataque direto', false, spec.nonlethal ? -1 : -3);
  remember(room, `${char.name} ${spec.nonlethal ? 'entrou numa briga não letal com' : 'atacou'} ${npc.name} em ${stageOf(room).place}; o lugar inteiro viu.`);
  const guardNote = spec.nonlethal
    ? ' A multidão abre roda, gente grita e aposta — briga de taverna, sem morte: quem cair, desmaia.'
    : spec.guardJoins
      ? (presentCharacters(room).length > 1
        ? ' Gritos, cadeiras caindo — e um guarda corre para ajudar, lança em punho!'
        : ' Gritos e cadeiras caindo: gente foge, outros chamam os guardas — a reputação de vocês acabou de cair.')
      : ' O lugar prende a respiração: ninguém esperava violência aqui.';
  return { kind: 'combat', combatKind: 'npc',
    lead: `${char.name} parte para cima de ${npc.name}! ${npc.short} arregala os olhos e se defende como pode — ${spec.nonlethal ? 'briga não letal, só até um desmaiar' : 'combate de verdade, sem volta'}.${guardNote}` };
}

// ---------- Briga entre jogadores (PvP) e alvo escolhido ----------
// Desafio primeiro: ninguém apanha sem poder recusar/fugir fora de combate
// mortal. Não letal é o padrão amigável (só desmaia); mortal só com aceite
// explícito dos dois. Anfitrião encerra quando quiser (painel/host).
const nonlethalIntent = (t) => /(não letal|nao letal|sem matar|desmaiar|desmaia|só apagar|so apagar|briga amistosa|treino de luta|duelo amistoso|sem morte|só até cair|so ate cair)/.test(String(t || '').toLowerCase());
function playerAttackTarget(room, rawText, self) {
  const t = stripNegatedFight(String(rawText || '').toLowerCase());
  if (declaresNoFight(t) || isConditionalFightOnly(t) || isFutureFightPlan(t)) return null;
  if (/(queda de braço|queda de braco|jogo de|aposta|corrida|disputa de)/.test(t)) return null;
  for (const c of presentCharacters(room)) {
    if (c.id === self.id) continue;
    const first = String(c.name || '').split(/[\s,]+/)[0].toLowerCase().replace(/[^a-zà-ÿ]/g, '');
    if (first.length < 3) continue;
    if (explicitAttackOn(t, escapeRegExp(first))) return c;
  }
  return null;
}
function pvpChallengeText(room, from, to, nonlethal) {
  return nonlethal
    ? `🥊 ${from.name} desafia ${to.name} para uma BRIGA NÃO LETAL em ${stageOf(room).place}: soco, empurrão e vergonha — quem cair, desmaia e acorda machucado, ninguém morre. ${to.name}, aceita o desafio ou recusa e sai andando? (botões no seletor de alvo 🎯)`
    : `⚔️ ${from.name} desafia ${to.name} para um DUELO MORTAL em ${stageOf(room).place} — arma de verdade, dano de verdade, pode cair a 0 PV. ${to.name}, aceita por sua conta e risco ou recusa e foge da briga? (botões no seletor de alvo 🎯)`;
}
function startPvpCombat(room, from, to, nonlethal) {
  const order = [from, to].map((c) => ({ kind: 'player', charId: c.id, label: c.name,
    init: d(20) + (c.init || 0) })).sort((a, b) => b.init - a.init);
  room.combat = { kind: 'pvp', monsters: [], order, idx: 0, ambush: null, lastClash: null,
    pvp: { aId: from.id, bId: to.id, nonlethal: !!nonlethal, startedBy: from.id } };
  room.phase = 'combat';
  room.pvpChallenge = null;
  ensureStory(room).encounter = null;
  remember(room, `Duelo ${nonlethal ? 'não letal' : 'mortal'} começou entre ${from.name} e ${to.name} em ${stageOf(room).place}; o resto do grupo assiste e os pets ficam de fora.`);
  return order;
}
function endPvpCombat(room, text) {
  room.combat = null; room.phase = 'playing'; room.pvpChallenge = null;
  ensureStory(room).encounter = null;
  return text;
}
// Um ataque de jogador contra jogador (duelo ou fogo amigo em combate):
// rolagem visível contra a CA real, dano real na ficha, não letal desmaia.
function resolvePlayerAttack(room, attacker, target, nonlethal) {
  const atk = attacker.attack;
  const ac = effectiveAc(target) - (hasCondition(target, 'Defendendo') ? 0 : 0);
  const defendMod = hasCondition(target, 'Defendendo') ? -2 : 0;
  const roll = d(20);
  broadcast(room, { type: 'dice', dice: { sides: 20, result: roll,
    label: `${attacker.name} ataca ${target.name}`, at: Date.now() } });
  const total = roll + atk.bonus + defendMod;
  const crit = roll === 20, hit = crit || (roll !== 1 && total >= ac);
  room.combat && (room.combat.lastClash = { attackerKind: 'player', attackerId: attacker.id,
    targetKind: 'player', targetId: target.id, effectType: damageTypeOf(atk.name, '', attacker),
    hit, crit, killed: false, dmg: 0, at: Date.now() });
  room.sceneActorId = attacker.id;
  if (!hit) {
    return { text: `${attacker.name} usa ${atk.name} contra ${target.name}: rolou ${roll} + ${atk.bonus}${defendMod ? ` − 2 (defendendo)` : ''} = ${total} contra CA ${ac}: ERROU! ${target.name} desvia no último instante e a multidão faz "uuuh".`, down: false };
  }
  let dmg = d(atk.dice) + (crit ? d(atk.dice) : 0) + atk.dmgBonus;
  if (hasCondition(attacker, 'Furioso')) dmg += 2;
  const before = target.hp;
  dmg = damageEntity(target, dmg).dmg;
  if (room.combat?.lastClash) room.combat.lastClash.dmg = dmg;
  let downText = '';
  if (target.hp <= 0) {
    if (nonlethal) {
      target.hp = 1; target.stable = false; target.deathSaves = { s: 0, f: 0 };
      removeCondition(target, 'Inconsciente'); addCondition(target, 'Machucado');
      downText = ` ${target.name} DESMAIA com o golpe e cai no chão — briga não letal não mata: acorda minutos depois, machucado e com 1 PV, enquanto a multidão separa e ri.`;
    } else {
      target.hp = 0; target.stable = false;
      addCondition(target, 'Inconsciente');
      downText = ` ${target.name} cai a 0 PV, inconsciente — duelo mortal cobra seu preço. Aliados podem estabilizar/curar agora; sem ajuda, valem as 3 chances da regra da casa.`;
    }
  }
  return { text: `${attacker.name} usa ${atk.name} contra ${target.name}: rolou ${roll} + ${atk.bonus}${defendMod ? ` − 2 (defendendo)` : ''} = ${total} contra CA ${ac}: ${crit ? 'CRÍTICO!' : 'ACERTOU!'} ${dmg} de dano (${before} → ${target.hp} PV).${downText}`,
    down: before > 0 && (nonlethal ? target.hp === 1 && dmg >= before : target.hp <= 0) };
}
// Ataque escolhido contra pet/companheiro: dano real, dono/grupo reage,
// pet e aliado caem inconscientes, nunca morrem de vez.
function resolvePetCompanionAttack(room, attacker, kind, targetId, nonlethal) {
  const atk = attacker.attack;
  let name, ac, before, applyDamage, reaction;
  if (kind === 'pet') {
    const owner = room.characters[targetId];
    const pet = owner && derivedPet(owner);
    if (!pet) return { error: 'Esse pet não está na cena.' };
    name = `${pet.name} (${pet.species} de ${owner.name})`; ac = pet.ac; before = pet.hp;
    applyDamage = (dmg) => damagePet(room, owner, dmg, attacker.name).text;
    reaction = owner.id === attacker.id
      ? `O próprio dono bate no pet — ${pet.name} chora baixinho e se encolhe, sem entender.`
      : `${owner.name} vê o pet apanhar e entra na frente, furioso: "Mexeu com ${pet.name}, mexeu comigo!"`;
  } else {
    const comp = companionById(room, targetId);
    if (!comp) return { error: 'Esse aliado não está no grupo.' };
    name = `${comp.short} (aliado do grupo)`; ac = comp.ac; before = comp.hp;
    applyDamage = (dmg) => {
      const dealt = damageEntity(comp, dmg).dmg;
      comp.unconscious = comp.hp <= 0;
      if (comp.unconscious && !comp.conditions.includes('Inconsciente')) comp.conditions.push('Inconsciente');
      return `${comp.short} recebe ${dealt} de dano (${before} → ${comp.hp} PV).${comp.unconscious ? ` ${comp.short} cai INCONSCIENTE — não morreu: cura ou descanso acorda o aliado.` : ''}`;
    };
    reaction = `O grupo inteiro vê ${attacker.name} bater no próprio aliado — confiança quebrada na hora.`;
  }
  if (before <= 0) return { error: `${name} já está inconsciente. Bater em quem caiu não resolve nada.` };
  const roll = d(20);
  broadcast(room, { type: 'dice', dice: { sides: 20, result: roll,
    label: `${attacker.name} ataca ${name}`, at: Date.now() } });
  const total = roll + atk.bonus;
  const crit = roll === 20, hit = crit || (roll !== 1 && total >= ac);
  room.sceneActorId = attacker.id;
  if (room.combat) room.combat.lastClash = { attackerKind: 'player', attackerId: attacker.id,
    targetKind: kind, targetId: kind === 'pet' ? `pet-${targetId}` : targetId,
    ownerId: kind === 'pet' ? targetId : undefined,
    effectType: damageTypeOf(atk.name, '', attacker), hit, crit, killed: false, dmg: 0, at: Date.now() };
  if (!hit) return { text: `${attacker.name} tenta acertar ${name} com ${atk.name}: rolou ${roll} + ${atk.bonus} = ${total} contra CA ${ac}: ERROU! ${reaction}` };
  const dmg = d(atk.dice) + (crit ? d(atk.dice) : 0) + atk.dmgBonus;
  const hitText = applyDamage(dmg);
  if (room.combat?.lastClash) room.combat.lastClash.dmg = dmg;
  ensureStory(room).flags.reputation = (ensureStory(room).flags.reputation || 0) - 1;
  remember(room, `${attacker.name} atacou ${name} em ${stageOf(room).place}; a reputação do grupo sofreu.`);
  return { text: `${attacker.name} acerta ${name} com ${atk.name}: rolou ${roll} + ${atk.bonus} = ${total} contra CA ${ac}: ${crit ? 'CRÍTICO!' : 'ACERTOU!'} ${hitText} ${reaction}` };
}

// Cena encenada pelo jogador + ações cotidianas sem oposição (prints do
// Gabriel): se ele descreve a entrada, o olhar, o silêncio da sala e o copo
// de água, o Mestre narra ESSA cena e a reação dos NPCs antes de qualquer
// teste. E agradecer, se despedir, sair/entrar, andar, sentar ou pedir água
// não é teste nem consome ação: narra a transição e pergunta o próximo passo
// ao mesmo jogador.
function everydayActionKind(rawText) {
  const t = String(rawText || '').toLowerCase().trim();
  // Oposição, risco ou busca de informação de verdade continua sendo teste/
  // combate/viagem — cotidiano é só o que ninguém tem motivo para impedir.
  const opposition = /(intimid|ameaç|ameac|seduz|flert|galante|mentir|mentira|engan|blef|roub|furt|surrup|escond|furtiv|atac|matar|lutar|agarr|encurral|persuad|convenc|negoci|suborn|exig|grit|berr|anunci|discurso|apresentaç|apresentac|cantar|tocar (o |um |meu )?(alaúde|alaude|instrumento)|conjuro|conjurar|magia|seguir (os )?rastros|investig|procur\w* (pista|armadilha)|pergunt|convers|reunir informações|reunir informacoes|pedir informações|pedir informacoes|saber onde|informações sobre|informacoes sobre|comprar|compro|vender|pagar|apostar|dormir|descans|armadilha|destrancar|escalar|nadar)/.test(t);
  if (opposition) return null;
  // Aproximar-se de um NPC (o caçador que fez sinal, o lenhador, o velho do
  // canto) é cena com ele reagindo/falando — não deslocamento genérico.
  if (/(me aproximo|aproximo-me|chego (perto|junto)|vou até|vou ate|vou falar com).{0,30}(caçador|cacador|élio|elio|lenhador|velho|velha|mercador|prefeito|bruna|marta|tomás|tomas|ferreira)/.test(t))
    return null;
  // Ir para lugar de perigo/missão é viagem da história, não passeio.
  if (/(floresta|trilha|mata|dungeon|encosta|esconderijo|interior da dungeon|sala do chefe|chefe goblin)/.test(t)
      && /(ir|vou|vamos|seguir|sigo|entrar|entro|chegar|chego|atravessar|partir|parto|sair|saio)/.test(t)) return null;
  if (/(agradeç|agradec|obrigad[oa]?|muito obrigado|valeu)/.test(t)) return 'thanks';
  if (/(me despeço|despeço|desped|até logo|ate logo|adeus|tchau|boa noite a todos|fui embora)/.test(t)) return 'farewell';
  // Correção do jogador relatando a própria saída ("eu só agradeci e sai
  // da taverna") continua sendo cotidiano de saída — mas só nesse relato
  // em primeira pessoa, nunca em "quem entra e sai".
  if (/\b(eu|me)\b.{0,40}\bsa(i|í)\b.{0,20}(taverna|vila|praça|praca|sala)/.test(t)) return 'leave';
  // Comer/beber/pedir é cotidiano mesmo observando "quem entra e sai":
  // "sai" de terceiros nunca é o jogador saindo.
  if (/(peço|peco|pedir|quero|como|comer|bebo|beber|almoço|almoco|janto|jantar).{0,40}(ensopado|sopa|pão|pao|queijo|fruta|copo de água|copo de agua|água|agua|cerveja|comida|refeição|refeicao|caneca|vinho|suco|chá|cha\b)/.test(t)) return 'order';
  if (/(me retiro|retiro-me|vou embora|\bsaio\b|saindo|vou sair|quero sair|preciso sair|deixo (a|o) (taverna|vila|praça|praca|sala|mesa|balcão|balcao)|parto da|parto do)/.test(t)) return 'leave';
  if (/^(eu )?(entro|chego|adentro)\b/.test(t) || /(entro|chego|adentro) (na|no|à|ao|em) (taverna|vila|praça|praca|sala|mesa|balcão|balcao)/.test(t)) return 'enter';
  if (/(cumprimento|cumprimentar|aceno|acenando|sorrio|sorrir|faço um sinal|faco um sinal|balanço a cabeça|balanco a cabeca|aperto a mão|aperto a mao)/.test(t)) return 'gesture';
  if (/(sento|sentar|me sento|levanto|me levanto|fico de pé|fico de pe|encosto|me encosto|apoio (os )?cotovelos)/.test(t)) return 'gesture';
  if (/(\bando\b|\bcaminho\b|\bpasseio\b|me aproximo|aproximo-me|chego perto|chego até|chego ate|vou até|vou ate|atravesso (a|o) (sala|praça|praca|taverna|vila)|cruzo (a|o) (sala|praça|praca))/.test(t)) return 'walk';
  return null;
}
function everydayResult(room, char, rawText, kind) {
  const story = ensureStory(room), s = stageOf(room), t = String(rawText).toLowerCase();
  const npc = npcFor(room, t);
  const npcNamed = (NPCS.some((n) => n.match.test(t))
    || (campaignOf(room).npcDefs || []).some((n) => n.match.test(t)));
  const who = npcNamed ? (npc.short || npc.name) : null;
  const ela = npc.pronoun === 'ela';
  const leaving = kind === 'leave' || ((kind === 'thanks' || kind === 'farewell')
    && /(me retiro|retiro-me|vou embora|\bsaio\b|vou sair|quero sair|deixo|\bsa(i|í)\b.{0,20}(taverna|vila|praça|praca|sala))/.test(t));
  const thanks = kind === 'thanks'
    ? `${char.name} agradece ${who ? `a ${who}` : 'a quem ajudou'}${/informações|informacoes/.test(t) ? ' pelas informações' : ''}, com respeito de verdade. ${who ? `${who} ${ela ? 'responde com um aceno cansado, mas sincero' : 'responde com um aceno cansado, mas sincero'}: "Voltem vivos, ouviram?"` : 'Quem ouve acena de volta, aliviado por ver educação em tempos de medo.'}`
    : kind === 'farewell'
      ? `${char.name} se despede ${who ? `de ${who}` : 'de quem está por perto'} sem pressa nem cena. ${who ? `${who} acena de volta e volta ao trabalho, de olho na porta.` : 'Alguns olhares acompanham a despedida e voltam às próprias conversas.'}`
      : '';
  if (leaving) {
    // Sair da taverna é transição para a praça — sem teste, sem gastar a vez.
    if (campaignOf(room).id === DEFAULT_CAMPAIGN_ID && s.id === 'taverna') {
      setStage(room, 1);
      const now = stageOf(room);
      return { kind: 'narrate', advance: false,
        text: `${thanks ? `${thanks} ` : ''}${char.name} se retira da Taverna do Javali Dourado e a porta se fecha atrás dele, cortando o burburinho. Lá fora, ${now.desc[0].split('. ')[0].toLowerCase()}. O ar frio da praça limpa a cabeça — a missão continua, agora do lado de fora.` };
    }
    return { kind: 'narrate', advance: false,
      text: `${thanks ? `${thanks} ` : ''}${char.name} sai de ${s.place} sem que ninguém tente impedir: passos calmos, olhares acompanhando até a saída e o barulho do lugar ficando para trás. Do lado de fora, o caminho continua aberto.` };
  }
  if (kind === 'thanks' || kind === 'farewell')
    return { kind: 'narrate', advance: false, text: thanks };
  if (kind === 'enter') {
    if (campaignOf(room).id === DEFAULT_CAMPAIGN_ID && s.id === 'vila' && /taverna/.test(t)) {
      setStage(room, 0);
      return { kind: 'narrate', advance: false,
        text: deadNpcById(room, 'marta')
          ? `${char.name} entra na Taverna do Javali Dourado e o luto bate no rosto: conversas morrem, o ajudante treme atrás do balcão vazio da Marta e os clientes medem o recém-chegado com medo e raiva.`
          : `${char.name} entra na Taverna do Javali Dourado e o calor da lareira bate no rosto. As conversas baixam por um instante, Marta levanta os olhos do balcão e os clientes medem o recém-chegado antes de voltar às canecas.` };
    }
    return { kind: 'narrate', advance: false,
      text: `${char.name} entra em ${s.place} sem que ninguém barre a passagem. Olhares se voltam por um instante — curiosidade, medo, avaliação — e o ambiente reage à chegada antes de retomar o próprio ritmo.` };
  }
  if (kind === 'order') {
    const drink = /ensopado/.test(t) ? 'um ensopado quente' : /sopa/.test(t) ? 'uma sopa quente' : /água|agua/.test(t) ? 'um copo de água' : /cerveja|caneca/.test(t) ? 'uma caneca de cerveja' : 'algo para comer e beber';
    return { kind: 'narrate', advance: false,
      text: `${char.name} pede ${drink} com calma. ${who ? `${who} serve sem rodeios, ${ela ? 'observando' : 'observando'} o cliente por cima do balcão` : 'Quem atende serve sem rodeios, observando o cliente'} — gesto simples, mas numa vila com medo, até pedir água vira conversa. Ninguém se opõe, nada precisa ser rolado.` };
  }
  if (kind === 'walk')
    return { kind: 'narrate', advance: false,
      text: `${char.name} anda por ${s.place} sem pressa e sem oposição: passos no chão, gente abrindo caminho, olhares acompanhando e os sons do lugar mudando conforme ele se move. É só o corpo atravessando a cena — a decisão continua sendo dele.` };
  return { kind: 'narrate', advance: false,
    text: `${char.name} faz o gesto com naturalidade em ${s.place}. Quem está perto percebe, reage com um aceno ou um olhar rápido, e a cena segue sem tensão — nada aqui pede dado.` };
}
// Detalhes que o jogador encenou na própria fala. A narração precisa
// incorporá-los (e a reação dos NPCs) antes de pedir qualquer teste.
function stagedSceneDetails(rawText) {
  const t = String(rawText || '').toLowerCase();
  const groups = [];
  if (/(entro|chego|adentro|abro a porta|empurro a porta)/.test(t)) groups.push(/(entr|cheg|porta)/);
  if (/(olhar calmo|olhar concentrado|olhar sério|olhar serio|cara séria|cara seria|expressão|expressao|postura|capuz|sorriso|respiro fundo|passos calmos|sem pressa)/.test(t))
    groups.push(/(olhar|postura|capuz|sorriso|respira|passos|calm|concentrad|séri|seri)/);
  if (/(silêncio|silencio|todos em volta|olhares|conversas (morrem|param|baixam)|burburinho (morre|para)|canecas param)/.test(t))
    groups.push(/(silêncio|silencio|olhares|conversas|burburinho|canecas param|ninguém fala|ninguem fala)/);
  if (/(balcão|balcao|mesa|lareira|porta|janela)/.test(t)) groups.push(/(balcão|balcao|mesa|lareira|porta|janela)/);
  if (/(copo de água|copo de agua|água|agua|cerveja|caneca|comida|refeição|refeicao)/.test(t)
      && /(peço|peco|pedir|quero|bebo|beber|tomo|tomar)/.test(t))
    groups.push(/(água|agua|cerveja|caneca|comida|refeição|refeicao|serve|servindo)/);
  if (/(me aproximo|aproximo-me|chego perto|atravesso|cruzo|sento|me sento|encosto)/.test(t))
    groups.push(/(aproxima|aproximando|atravessa|cruza|senta|sentando|encosta|balcão|balcao|mesa)/);
  return groups;
}
function stagedSceneLead(room, char, rawText, npc) {
  const t = String(rawText || '').toLowerCase(), s = stageOf(room);
  if (stagedSceneDetails(rawText).length < 2) return '';
  const parts = [];
  const posture = /olhar calmo/.test(t) ? 'com o olhar calmo e concentrado'
    : /olhar concentrado/.test(t) ? 'com o olhar concentrado'
    : /(cara séria|cara seria|olhar sério|olhar serio)/.test(t) ? 'com a cara séria e poucas palavras'
    : /sorriso/.test(t) ? 'com um sorriso fácil'
    : /capuz/.test(t) ? 'de capuz levantado'
    : /sem pressa|passos calmos/.test(t) ? 'sem pressa, passos calmos' : '';
  if (/(entro|chego|adentro|abro a porta|empurro a porta)/.test(t))
    parts.push(`${char.name} entra${posture ? ` ${posture}` : ''}.`);
  else if (posture)
    parts.push(`${char.name} se move ${posture} em ${s.place}.`);
  if (/(silêncio|silencio|todos em volta|conversas (morrem|param|baixam)|burburinho (morre|para))/.test(t))
    parts.push('As conversas morrem: todos em volta ficam em silêncio, olhares grudados nele, canecas suspensas.');
  else if (/(olhares|todo mundo olha|todos olham)/.test(t))
    parts.push('Os olhares se voltam para ele ao mesmo tempo, medindo cada passo.');
  if (/(me aproximo|aproximo-me|chego perto|atravesso|cruzo)/.test(t))
    parts.push(`Ele se aproxima ${/balcão|balcao/.test(t) ? 'do balcão' : npc ? `de ${npc.short || npc.name}` : 'de quem quer falar'}, com a sala inteira acompanhando.`);
  if (/(peço|peco|pedir|quero).{0,30}(copo de água|copo de agua|água|agua)/.test(t))
    parts.push(`Pede um copo de água e ${npc && npc.id === 'marta' && !deadNpcById(room, 'marta') ? 'Marta serve sem tirar os olhos dele' : 'quem atende serve sem tirar os olhos dele'}.`);
  else if (/(peço|peco|pedir|quero).{0,30}(cerveja|caneca|comida|refeição|refeicao)/.test(t))
    parts.push(`Pede ${/cerveja|caneca/.test(t) ? 'uma caneca' : 'comida'} e é servido sob os olhares curiosos de quem está perto.`);
  if (/(sento|me sento)/.test(t) && !parts.some((x) => /senta/.test(x)))
    parts.push('Ele se senta onde todos possam vê-lo, e o silêncio ao redor diz mais que qualquer apresentação.');
  return parts.join(' ');
}


// Correção que anula o teste: "não requer habilidade", "é ação simples",
// "pq eu rolaria o d20?" — o teste pendente relacionado é cancelado e o
// Mestre nunca pede a rolagem anulada.
function correctionAnnulsTest(correction, pending) {
  const t = String(correction || '').toLowerCase();
  if (/(não|nao|sem|pq|por que|porque|pra que|para que).{0,60}(rolar|rolagem|d20|teste|habilidade|perícia|pericia)/.test(t)) return true;
  if (/(ação simples|acao simples|não requer|nao requer|não precisa|nao precisa|não é algo|nao e algo|só agradeci|so agradeci|apenas uma ação|apenas uma acao)/.test(t)) return true;
  if (everydayActionKind(correction)) return true;
  if (pending?.action && everydayActionKind(pending.action)) return true;
  return false;
}
// Cena corrigida de verdade, sem ecoar o texto da correção palavra por
// palavra: narra a ação correta acontecendo, com reação dos NPCs.
function correctedSceneText(room, char, correction, pending, annuls) {
  const ack = `Você tem razão, ${char.name} — eu errei, obrigado por me corrigir.`;
  const t = String(correction || '').toLowerCase();
  const everydaySource = everydayActionKind(correction) ? correction
    : (pending?.action && everydayActionKind(pending.action)) ? pending.action : null;
  if (everydaySource) {
    const scene = everydayResult(room, char, everydaySource, everydayActionKind(everydaySource));
    return `${ack} Refaço a cena do jeito certo: ${scene.text}${annuls ? ' Nada disso pede habilidade nem rolagem — o teste que eu tinha pedido está cancelado.' : ''}`;
  }
  if (annuls && /(rolar|rolagem|d20|habilidade|teste)/.test(t)) {
    const s = stageOf(room);
    return `${ack} Você não rolaria d20 nenhum: o que você fez é ação simples, sem habilidade nem teste. O teste pendente está cancelado e ${char.name} segue em ${s.place}, livre para decidir o próximo passo.`;
  }
  if (/(intimid|ameaç|ameac)/.test(t) && /(grupo|multidão|multidao|frequentadores|todos)/.test(t))
    return `${ack} Refaço a cena do jeito certo: ${char.name} encara o grupo reunido com a cara séria e poucas palavras, sem encostar em ninguém. O burburinho morre, canecas param no ar e os olhares se cruzam — é o grupo inteiro que reage, ninguém é agarrado.`;
  return `${ack} Refaço a cena do jeito certo: ${char.name} faz exatamente o que você descreveu, os NPCs ao redor reagem a isso de verdade e a história segue daí, sem repetir o meu erro. Guardei a correção como aprendizado da campanha.`;
}
function narrationEchoesCorrection(narration, correction) {
  const norm = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const n = norm(narration), c = norm(correction);
  if (c.length < 25) return false;
  if (n.includes(c.slice(0, Math.min(70, c.length)))) return true;
  const words = new Set(c.split(' ').filter((w) => w.length > 3));
  if (!words.size) return false;
  const hits = [...words].filter((w) => n.includes(w)).length;
  return hits / words.size >= 0.85 && n.length < c.length * 1.6;
}

// Interpreta a ação livre com liberdade total. Retorna
// {kind:'answer'|'narrate'|'test'|'combat', ...}. Nada é recusado: ação
// criativa vira teste apropriado, combate ou consequência narrada.
const NAMED_SPELLS = [
  [/(eldritch blast|explosão mística|explosao mistica)/, 'Explosão Mística (Eldritch Blast)', ['explosao mistica', 'eldritch']],
  [/\b(conjuro|conjurar|lanço|lanco|uso|usar)\b[^.!?]{0,20}\bluz\b|\blight\b/, 'Luz', ['luz', 'light']],
  [/(fire bolt|raio de fogo)/, 'Raio de Fogo', ['raio de fogo', 'fire bolt']],
  [/(mãos mágicas|maos magicas|mage hand)/, 'Mãos Mágicas', ['maos magicas', 'mage hand']],
  [/(guidance|\borientação\b|\borientacao\b)/, 'Orientação', ['orientacao', 'guidance']],
  [/(thaumaturgy|taumaturgia)/, 'Taumaturgia', ['taumaturgia', 'thaumaturgy']],
  [/(mold earth|moldar terra|mover terra)/, 'Moldar Terra', ['moldar terra', 'mold earth']],
  [/(\bentangle\b|enredar|emaranhar)/, 'Enredar', ['enredar', 'entangle']],
  [/(faerie fire|fogo das fadas)/, 'Fogo das Fadas', ['fogo das fadas', 'faerie fire']],
  [/(fog cloud|névoa obscurecente|nevoa obscurecente)/, 'Névoa Obscurecente', ['nevoa obscurecente', 'fog cloud']],
  [/(thunderwave|onda trovejante)/, 'Onda Trovejante', ['onda trovejante', 'thunderwave']],
  [/(charm person|encantar pessoa)/, 'Encantar Pessoa', ['encantar pessoa', 'charm person']],
  [/(vicious mockery|zombaria cruel)/, 'Zombaria Cruel', ['zombaria cruel', 'vicious mockery']],
  [/(dancing lights|luzes dançantes|luzes dancantes)/, 'Luzes Dançantes', ['luzes dancantes', 'dancing lights']],
  [/(minor illusion|ilusão menor|ilusao menor)/, 'Ilusão Menor', ['ilusao menor', 'minor illusion']],
  [/(spare the dying|poupar os moribundos)/, 'Poupar os Moribundos', ['poupar os moribundos', 'spare the dying']],
  [/(detect magic|detectar magia)/, 'Detectar Magia', ['detectar magia', 'detect magic']],
  [/(find familiar|encontrar familiar|invocar familiar|invoco meu familiar|invoco o familiar)/, 'Encontrar Familiar', ['encontrar familiar', 'find familiar']],
  [/(elementalism|elementalismo)/, 'Elementalismo', ['elementalismo', 'elementalism']],
  [/(color spray|leque cromático|leque cromatico)/, 'Leque Cromático', ['leque cromatico', 'color spray']],
  [/(dissonant whispers|sussurros dissonantes)/, 'Sussurros Dissonantes', ['sussurros dissonantes', 'dissonant whispers']],
];
// Magia nomeada que NÃO está na ficha: o motor barra antes da IA decidir
// (era assim que Fogo das Fadas virava Teste de Arcanismo com XP indevido).
function unknownNamedSpell(char, rawText) {
  const t = String(rawText || '').toLowerCase();
  const hit = NAMED_SPELLS.find(([re]) => re.test(t));
  if (!hit) return null;
  ensureCharacter(char);
  const sheetNorm = normalizeText([...(char.spells || []), char.attack?.name || ''].join(' | '));
  const known = hit[2].some((k) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(sheetNorm));
  return known ? null : hit[1];
}
// Descansar/meditar PARA SE RECUPERAR é descanso pelas regras, decidido
// pelo motor antes da IA e das perícias: nunca vira Teste de Medicina,
// descoberta ou XP. Medicina só entra com tratamento explícito de alguém
// ("trato os ferimentos do Vayl", "primeiros socorros", "uso Medicina").
function restIntent(rawText) {
  const t = String(rawText || '').toLowerCase().trim();
  if (!t || isQuestion(t)) return null;
  // Negação, hipótese e plano futuro não são descansar agora.
  if (/(não|nao|nunca|sem)\b[^.!?]{0,24}\b(descans\w*|dorm\w*|repous\w*|medit\w*)/.test(t)) return null;
  if (/(depois (de|do|da)|antes (de|do|da)|quando|se|caso)\b[^.!?]{0,32}\b(descans\w*|dorm\w*|repous\w*)/.test(t)) return null;
  if (/\b(descans\w*|dorm\w*|repous\w*)\b[^.!?]{0,32}\b(depois|amanhã|amanha|mais tarde|quando der)\b/.test(t)) return null;
  // Magia de cura nomeada continua sendo conjuração, não descanso.
  if (/(curar ferimentos|cure wounds|palavra curativa|healing word)/.test(t)) return null;
  const explicitMedicine = /\b(medicina|primeiros socorros)\b/.test(t)
    || /(trato|tratar|cuid\w*|aplic\w*|examin\w*|estabiliz\w*)\b[^.!?]{0,48}\b(ferimentos?|machucad\w*|doente|aliad\w*|companheir\w*|animal)\b/.test(t)
      && !/(meus?|minhas?|próprios?|proprios?)\s+(ferimentos?|machucados?)/.test(t);
  if (explicitMedicine) return null;
  const long = /(descanso longo|dorm\w*|passar a noite|passamos a noite|noite inteira|noite toda|até amanhecer|ate amanhecer|oito horas|8 horas|acampar e dormir|sono de verdade)/.test(t);
  const short = /(descanso curto|descans\w*|repous\w*|acamp\w*|pausa (para|pra) (me )?recuperar|recuperar (o )?fôlego|recuperar (o )?folego|medit\w*[^.!?]{0,56}(recuper\w*|descans\w*|ferimentos?|pv|foco|forças|forcas)|(?:recuper\w*|descans\w*)[^.!?]{0,56}medit\w*)/.test(t);
  if (!long && !short) return null;
  return {
    type: long ? 'long' : 'short',
    group: long || /(vamos|descansamos|dormimos|acampamos|passamos|grupo|todos|todo mundo|a gente)/.test(t),
    meditation: /medit\w*/.test(t),
  };
}
function restoreRestResources(c, long) {
  ensureCharacter(c);
  if (c.pet) c.pet.specialUsed = false;
  c.focusUsed = 0;
  if (long || c.cls === 'Bruxo') c.slotsUsed = 0;
  if (long || (c.cls === 'Bardo' && c.level >= 5)) c.inspirationUsed = 0;
  for (const field of ['wildShapeUsed', 'secondWindUsed', 'actionSurgeUsed', 'channelDivinityUsed', 'kiUsed'])
    if (field in c) c[field] = 0;
  if (long) {
    const regained = Math.max(1, Math.floor((c.level || 1) / 2));
    c.hitDiceUsed = Math.max(0, c.hitDiceUsed - regained);
    c.stable = false;
    c.deathSaves = { s: 0, f: 0 };
    c.conditions = (c.conditions || []).filter((x) => !/exaust/i.test(x));
  }
}
function restResult(room, char, rawText, intent = restIntent(rawText)) {
  if (!intent) return null;
  const s = stageOf(room);
  const targets = intent.group ? presentCharacters(room) : [char];
  const details = [];
  for (const c of targets) {
    ensureCharacter(c);
    const before = c.hp;
    if (c.dead) {
      details.push(`${c.name} continua morto (descanso não revive: magia de reviver ou anfitrião em Configurações)`);
    } else if (intent.type === 'long') {
      c.hp = c.maxHp;
      c.conditions = [];
      restoreRestResources(c, true);
      details.push(`${c.name} ${before}→${c.hp} PV${c.pet ? `; ${restPet(c, true)}` : ''}`);
    } else if (c.hp <= 0) {
      restoreRestResources(c, false);
      details.push(`${c.name} continua inconsciente a 0 PV (descanso curto não substitui cura/estabilização)`);
    } else if (c.hp < c.maxHp && c.hitDiceUsed < c.level) {
      const die = hitDieFor(c);
      const roll = d(die);
      const con = attrMod(c.attrs.CON);
      const healed = Math.max(0, roll + con);
      c.hitDiceUsed += 1;
      c.hp = Math.min(c.maxHp, c.hp + healed);
      restoreRestResources(c, false);
      details.push(`${c.name} gasta 1 Dado de Vida (d${die}: rolou ${roll} ${con >= 0 ? '+' : '−'} ${Math.abs(con)} de CON) e recupera ${c.hp - before} PV (${before}→${c.hp}/${c.maxHp}; restam ${c.level - c.hitDiceUsed} Dados de Vida)`);
    } else {
      restoreRestResources(c, false);
      details.push(c.hp >= c.maxHp
        ? `${c.name} já está com PV cheio (${c.hp}/${c.maxHp})`
        : `${c.name} não tem Dados de Vida restantes para recuperar PV (${c.hp}/${c.maxHp})`);
    }
  }
  for (const comp of companionsOf(room)) {
    const before = comp.hp;
    if (intent.type === 'long') { comp.hp = comp.maxHp; comp.unconscious = false; comp.conditions = []; comp.specialUsed = false; }
    else if (comp.hp <= 0) { comp.hp = 1; comp.unconscious = false; comp.specialUsed = false; }
    else comp.hp = Math.min(comp.maxHp, comp.hp + Math.max(1, Math.floor(comp.maxHp / 4)));
    details.push(`🤝 ${comp.short} ${before}→${comp.hp} PV${before <= 0 ? ' (acorda, inconsciente não morre de vez)' : ''}`);
  }
  if (intent.type === 'long') {
    remember(room, `O grupo fez um descanso longo em ${s.place} e recuperou PV e recursos.`);
    return { kind: 'narrate', advance: true, rest: true,
      text: `${char.name} organiza o descanso longo em ${s.place}: vigia combinada, comida quente e sono de verdade. Ao acordar, o grupo está inteiro de novo (${details.join(', ')}) e os recursos diários voltaram. O mundo, porém, não dormiu: o tempo passou e o perigo continua lá fora.` };
  }
  for (const c of targets) if (c.pet && !c.dead) details.push(restPet(c, false));
  remember(room, `${char.name} fez um descanso curto em ${s.place} e recuperou PV/recursos pelas regras.`);
  const who = intent.group ? 'O grupo faz' : `${char.name} faz`;
  const how = intent.meditation
    ? ', meditando em silêncio enquanto o corpo se recupera'
    : ', comendo, bebendo água e respirando com calma';
  return { kind: 'narrate', advance: true, rest: true,
    text: `${who} um descanso curto em ${s.place}${how}. ${details.join('. ')}. Os recursos que voltam em descanso curto estão restaurados.` };
}
function interpretActionInner(room, char, rawText) {
  const story = ensureStory(room), s = stageOf(room);
  const t = rawText.toLowerCase().trim();
  story.actions += 1;
  const companionResult = companionActionResult(room, char, rawText);
  if (companionResult) return companionResult;
  const ability = abilityResult(room, char, rawText, { combat: !!room.combat });
  if (ability) return { kind: ability.advance ? 'narrate' : 'answer', advance: !!ability.advance, text: ability.text, effectType: ability.effectType };
  const consumable = consumableResult(room, char, rawText, { combat: !!room.combat });
  if (consumable) return consumable;
  const npc = npcFor(room, t);
  const spoken = (rawText.match(/["“](.+?)["”]/) || [])[1]
    || (rawText.match(/(?:digo|falo|grito|sussurro|pergunto|respondo)\b[^:]{0,40}:\s*(.+)$/i) || [])[1];
  const tAddr = cleanAddresseeText(t);
  const talksToNpc = NPCS.some((n) => n.match.test(tAddr))
    || (campaignOf(room).npcDefs || []).some((n) => n.match.test(tAddr))
    || /(morador|guarda|goblin|rak|pipo|grupo|todos|kobold|elfo|elfa|cultista|pirata|lenhador|mineiro|mercador|cliente|pescador|marinheiro)/.test(tAddr) && /(digo|falo|grito|sussurro|pergunto|convers|respondo|calma)/.test(t);

  // 1b2) NPC morto não volta: mencionar/falar/atacar quem morreu narra
  // corpo, luto e consequências — nunca ele vivo reagindo.
  const deadMentioned = deadNpcMentioned(room, tAddr);
  if (deadMentioned && !isCrowdAnnouncement(t)) {
    const ela = deadMentioned.pronoun === 'ela';
    return { kind: 'narrate', advance: /(revist|saque|enterr|velório|velorio|luto|chor|corpo|desped)/.test(t),
      text: `${deadMentioned.name} está ${ela ? 'morta' : 'morto'} — o corpo continua onde caiu em ${deadMentioned.place || s.place}, coberto por um pano por quem teve coragem de chegar perto. Ninguém responde por ${ela ? 'ela' : 'ele'}: há choro contido, gente de luto, um ajudante tremendo atrás do balcão e guardas a caminho para cobrar explicações. O que ${char.name} quer fazer diante disso — lidar com as consequências, falar com quem ficou, ou seguir o objetivo da campanha: ${campaignOf(room).objective}` };
  }
  // 1) Pergunta/explicação PURA: nunca rolagem, nunca consome turno. Mas
  // ação social escrita como pergunta ("flerto com a Marta e pergunto...")
  // é ação no jogo, não dúvida ao Mestre.
  const socialAction = /(flert|seduz|charme|galante|convers|intimid|ameaç|ameac|agarr|grit|berr|anunci|subo numa cadeira|subir na mesa|oferecer|suborn|pagar uma rodada)/.test(t);
  if (isQuestion(t) && !socialAction)
    return { kind: 'answer', text: answerQuestion(room, char, t) };

  // 1a2) Descansar/meditar para se recuperar: descanso curto/longo pelas
  // regras, antes de qualquer perícia — "ferimentos" aqui não é Medicina.
  const rest = restResult(room, char, rawText);
  if (rest) return rest;
  // Cuidar/curar/alimentar o próprio pet: cura de verdade, sem teste bobo.
  const ownPet = derivedPet(char);
  if (ownPet && /(curo|curar|cuid\w*|trato|tratar|aliment\w*|dou comida|dou um pedaço|dou um pedaco|faço carinho|faco carinho|passo a mão|passo a mao)/.test(t)
      && (t.includes(ownPet.name.toLowerCase()) || t.includes(petSpecies(ownPet.speciesId).name.toLowerCase())
        || /(meu pet|minha pet|meu animal|companheir)/.test(t))) {
    const stored = ensurePet(char), species = petSpecies(ownPet.speciesId);
    const before = stored.hp;
    const healed = d(6) + char.level;
    stored.hp = clamp(stored.hp + healed, stored.hp <= 0 ? 1 : stored.hp, ownPet.maxHp);
    if (stored.hp > 0) stored.conditions = stored.conditions.filter((x) => x !== 'Inconsciente');
    remember(room, `${char.name} cuidou de ${ownPet.name} (${ownPet.species}), que recuperou PV.`);
    return { kind: 'narrate', advance: true,
      text: `${char.name} cuida de ${species.icon} ${ownPet.name} com calma — água, comida, curativo e carinho atrás da orelha. ${ownPet.name} recupera ${stored.hp - before} PV (${before} → ${stored.hp}/${ownPet.maxHp})${before <= 0 && stored.hp > 0 ? ' e acorda, vivo, lambendo a mão do dono' : ', abanando o rabo/asa/cauda de gratidão'}.` };
  }

  // Pedir ajuda do pet pelo faro/sentido dele é Percepção/Sobrevivência,
  // nunca Furtividade só porque a frase diz "escondido".
  if (ownPet && /(farej|cheiro|faro|rastro|trilha|perceb|procur\w* (pelo|pela|o|a)? ?(cheiro|rastro))/.test(t)
      && (t.includes(ownPet.name.toLowerCase()) || /(meu pet|meu animal|companheir)/.test(t))) {
    const skill = /(rastro|trilha|seguir)/.test(t) && !/(cheiro|farej)/.test(t)
      ? 'Sobrevivência' : 'Percepção';
    return { kind: 'test', test: makeTest('perceive', skill, 12,
      `${char.name} pede ajuda de ${ownPet.icon} ${ownPet.name} em ${s.place}: o pet levanta o focinho/orelhas, fareja o ar e aponta a direção do cheiro/rastro.`, char) };
  }
  // 1b) Fala ambígua sem alvo: o Mestre pergunta, nunca inventa.
  if (/^(faço isso|fazer isso|ataco ele|falo com ele|falo com ela|vou lá|pego aquilo|uso aquilo|nele|nela)[.!]?$/.test(t)
      || (/\b(ele|ela|isso|aquilo|lá)\b/.test(t) && t.split(/\s+/).length <= 3 && !/(lobo|goblin|marta|tomás|bruna|élio|rak|pipo|floresta|vila|taverna|dungeon)/.test(t)))
    return { kind: 'answer', text: `Espera, ${char.name} — quero interpretar certo: quem ou o quê é o alvo, onde exatamente, e com que intenção? Me diga em uma frase e eu narro exatamente isso, sem inventar.` };
  // 1b3) Aproximar-se do NPC que o Mestre apresentou como gancho (o velho
  // caçador que fez sinal discreto): ele reage e FALA, a cena avança —
  // nunca narração genérica de andar pela taverna.
  if (/(me aproximo|aproximo-me|chego (perto|junto)|vou até|vou ate|vou falar com)/.test(t)
      && /(caçador|cacador|élio|elio|lenhador|velho do canto|velho caçador)/.test(t)
      && !/(atac|matar|agarr|intimid|ameaç|ameac)/.test(t)) {
    const recentHook = recentNarrations(room).slice(-3).join(' ');
    const signaled = /(caçador|cacador)/.test(recentHook) && /(sinal|discreto|porta dos fundos|longe da multidão|tosse no canto)/.test(recentHook);
    const hunter = npcById('elio', room);
    return { kind: 'test', test: makeTest('persuade', 'Persuasão', 11,
      signaled
        ? `${char.name} atravessa o salão sem fazer cena e para perto do velho caçador no canto. Ele nem levanta os olhos da caneca: "Você viu meu sinal. Bom. Aqui dentro tem ouvido demais — os goblins têm amigo nesta vila, e eu sei onde eles dormem. Chega mais e escuta."`
        : `${char.name} se aproxima de ${hunter.name} e ele mede o recém-chegado de cima a baixo, mão perto do arco: "Se veio pelos rastros, senta. Eu vi pegada de goblin onde não devia ter — e não foi pouca."`,
      char, { npcId: 'elio', npcName: hunter.name }) };
  }
  // 1b4) Grupo próximo pagando moeda: conversa com AQUELE grupo, sem
  // escândalo para a taverna toda.
  if (isNearbyGroupApproach(t)) {
    const coins = coinOffer(t);
    return { kind: 'test', test: makeTest('persuade', 'Persuasão', 11,
      `${char.name} se aproxima do grupo mais perto dele na taverna, sem levantar a voz, e pergunta quem pode dar informações sobre os goblins${coins ? `, deslizando ${coins === 1 ? 'uma moeda' : coins + ' moedas'} sobre a mesa` : ''}. O grupo troca olhares por cima das canecas — um deles puxa uma cadeira com o pé, avaliando se vale o risco de falar.`,
      char, { npcId: 'grupo-perto', npcName: 'o grupo mais perto' }) };
  }
  // 1b5) Ouro dado/oferecido: nunca prometer mais do que tem (100 moedas
  // com 15 na bolsa não vira "paga tudo sem avisar"), e presente/gorjeta
  // deduz exatamente o valor dito, para o destinatário dito.
  const coinsOffered = coinOffer(t);
  const conditionalCoins = /^\s*(se|caso|quando)\b/.test(t)
    || /\b(se|caso)\b[^.!?]{0,50}\b(pago|dou|ofereço|ofereco)\b/.test(t);
  if (coinsOffered > 0 && /(dou|entrego|pago|ofereço|ofereco|suborn)/.test(t)) {
    ensureCharacter(char);
    if (coinsOffered > char.gold)
      return { kind: 'answer', text: `Espera, ${char.name}: você tem ${char.gold} po na bolsa, não dá para dar/pagar ${coinsOffered} po. Quer oferecer ${char.gold} po ou menos, ou fazer outra coisa?` };
    const gift = !conditionalCoins
      && /(agradec|gorjeta|de presente|para o cliente|para a marta|para o mercador|para um morador|para o morador|para a taverneira)/.test(t)
      && !/(informações|informacoes|pergunt|sobre os goblins|em troca)/.test(t);
    if (gift) {
      char.gold -= coinsOffered;
      const recipient = npcFor(room, t);
      remember(room, `${char.name} deu ${coinsOffered} po para ${recipient.name} em ${s.place}.`);
      return { kind: 'narrate', advance: true,
        text: `${char.name} entrega ${coinsOffered} po para ${recipient.name}, sem rodeio. ${recipient.short} aceita com um aceno surpreso e agradecido — o gesto fica registrado na memória do lugar. Na ficha de ${char.name} restam ${char.gold} po.` };
    }
  }
  // 1c) Cotidiano sem oposição: agradecer, despedir, sair/entrar, andar,
  // sentar, cumprimentar ou pedir água NÃO é teste nem consome a ação.
  const everyday = everydayActionKind(rawText);
  if (everyday) return everydayResult(room, char, rawText, everyday);

  // 2) Ataque criativo específico (chutar o saco, socar, esfaquear...).
  const creativeAttack = /(chut|soc|murro|joelhada|cabeçada|cabecada|esfaque|apunhal|mord|arranc|quebr.*(nariz|dente|braço|braco|perna))/.test(t)
    && /(goblin|rak|lobo|guarda|inimigo|ele|nele|saco|bolas|nariz|rosto|barriga)/.test(t);
  if (creativeAttack && !ambushIntent(rawText) && (/(goblin|rak)/.test(t) || story.stage >= 3))
    return { kind: 'test', test: makeTest('creative-attack', 'Ataque criativo', 13,
      `${char.name} não pensa duas vezes: ${rawText.charAt(0).toLowerCase() + rawText.slice(1)}! O goblin arregala os olhos — tarde demais para fugir do golpe.`, char, { npcId: 'goblin' }) };

  // 2b) Resgatar prisioneiro/jaula: teste próprio, no lugar certo.
  if (/(libert\w*|solt\w*|abr\w*|quebr\w*|destranc\w*).{0,30}(jaula|pipo|prisioneiro|refém|refem)|(jaula).{0,20}(abr\w*|quebr\w*|destranc\w*)/.test(t)) {
    if (campaignOf(room).id !== DEFAULT_CAMPAIGN_ID && !/(pipo)/.test(t))
      return { kind: 'test', test: makeTest('rescue-prisoner', 'Prestidigitação', 13,
        `${char.name} se aproxima do prisioneiro sem fazer barulho e examina as amarras e a fechadura em ${s.place}, procurando o ponto fraco antes que alguém perceba.`, char) };
    if (s.id !== 'interior')
      return { kind: 'answer', text: `Espera, ${char.name}: a jaula do Pipo fica no salão interior da dungeon, não aqui em ${s.place}. Quer voltar para lá libertá-lo, ou fazer outra coisa aqui?` };
    return { kind: 'test', test: makeTest('rescue-pipo', 'Prestidigitação', 13,
      `${char.name} examina a fechadura da jaula de Pipo: a chave está com Rak, mas uma ferramenta fina e paciência podem abrir sem chave. Pipo sussurra: "Rápido, antes que eles voltem!"`, char, { npcId: 'pipo', npcName: 'Pipo, o aprendiz' }) };
  }

  // 3) Querer lutar/matar: combate acontece, sem discussão. Mas fala social
  // de ajuda ("só quero ajudar, vim acabar com o sofrimento/a ameaça dos
  // goblins") é conversa com quem ouve — nunca vira luta contra o ouvinte
  // nem teleporte para o combate citado.
  const benignSocial = isBenignSocialSpeech(t) && !attackNpcTarget(room, t);
  // Domar/acalmar os lobos presentes (intimidade, postura calma de alfa,
  // deixar tranquilos) = Lidar com Animais contra OS LOBOS da cena, sem
  // grito inventado e sem trocar o inimigo. "Caso me ataquem, mato eles"
  // é só prontidão condicional — a ação de agora é acalmar.
  if (isCalmAnimalIntent(t) && !wantsShoutScare(t)
      && (story.encounter === 'wolves' || story.stage === 2 || /(lobo|lobos)/.test(t))) {
    if (story.encounter !== 'wolves' && story.stage !== 2 && campaignOf(room).id === DEFAULT_CAMPAIGN_ID)
      return { kind: 'answer', text: `Espera, ${char.name}: não há lobos aqui em ${s.place} para acalmar. Os lobos rondam a floresta, seguindo a trilha depois da vila. Quer ir para a floresta atrás dos rastros, ou fazer outra coisa aqui?` };
    const alfa = /(alfa|chefe da alcateia|intimidade)/.test(t);
    const conditional = isConditionalFightOnly(t);
    const lead = alfa
      ? `${char.name} não grita nem avança: respira fundo, postura firme e calma de alfa, olhar direto sem desafio vazio, mãos visíveis. Quem tem intimidade com lobos fala a língua do corpo — os lobos farejam o ar, orelhas mexendo, medindo se aquele é o chefe da alcateia ou só mais uma presa.${conditional ? ' No corpo dele fica claro: paz, se aceitarem; defesa, só se atacarem.' : ''}`
      : `${char.name} abaixa o corpo, mostra as mãos vazias e fala baixo com os lobos, do jeito que se fala com quem já foi família — sem grito, sem avanço brusco, só calma e linguagem corporal.${conditional ? ' E fica pronto, sem provocar: se atacarem, ele se defende; se aceitarem a paz, ninguém se machuca.' : ''}`;
    return { kind: 'test', test: makeTest('calm-wolves', 'Lidar com Animais', 12, lead, char) };
  }
  const wantsFight = !benignSocial && hasUnconditionalFight(t);
  const campFight = campaignOf(room).id !== DEFAULT_CAMPAIGN_ID && wantsFight
    && /(kobold|cultista|pirata|guardião|guardiao|elemental|capitão|capitao|espírito da seiva|espirito da seiva|coração da montanha|coracao da montanha|guardião dos sinos|inimigo|inimigos|monstro|criatura)/.test(t);
  if (campFight) {
    const bossFight = /(guardião|guardiao|elemental|capitão|capitao|espírito da seiva|espirito da seiva|coração da montanha|coracao da montanha|guardião dos sinos)/.test(t);
    const enemy = bossFight ? campaignOf(room).enemies?.boss : campaignOf(room).enemies?.common;
    story.encounter = null;
    const wentLooking = story.stage === 0;
    if (wentLooking) setStage(room, 1);
    return { kind: 'combat', combatKind: bossFight ? 'campaign-boss' : 'campaign',
      lead: wentLooking
        ? `${char.name} não espera o perigo chegar: o grupo sai de ${s.place} em busca do inimigo e o encontra em ${stageOf(room).place}. ${enemy?.name || 'O inimigo'} reage na hora e vem para cima do grupo!`
        : `${char.name} parte para o ataque em ${s.place}! ${enemy?.name || 'O inimigo'} reage na hora e vem para cima do grupo.` };
  }
  if (wantsFight && /(lobo|lobos)/.test(t)) {
    story.encounter = null;
    if (campaignOf(room).id === 'floresta-que-adoece')
      return { kind: 'combat', combatKind: 'campaign',
        lead: `${char.name} decide resolver na força. Os lobos de olhos negros surgem da mata cinzenta, cercando o grupo em silêncio — sem rosnar, sem fome, só a seiva negra mandando.` };
    return { kind: 'combat', combatKind: 'wolves',
      lead: `${char.name} decide resolver na força. Vocês seguem os rosnados entre as árvores e os lobos famintos surgem da mata, cercando o grupo!` };
  }
  if (wantsFight && /(rak|chefe)/.test(t) && campaignOf(room).id === DEFAULT_CAMPAIGN_ID) {
    if (story.stage >= 4) {
      // Já dentro da dungeon, Rak está ao alcance: o ataque (surpresa ou
      // não) resolve AQUI, na cena atual — nada de avançar cena por cena
      // até o trono enquanto o jogador já está atacando.
      story.encounter = null;
      const surprise = /(surpresa|surpreend|desprevenid|pelas costas|sem ele ver|sem ser visto)/.test(t);
      return { kind: 'combat', combatKind: 'boss',
        lead: surprise
          ? `${char.name} ataca Rak de surpresa, aqui mesmo em ${s.place}, antes que o chefe goblin entenda o que houve! Rak cambaleia, saca a cimitarra aos berros e os lacaios correm para ajudar.`
          : `${char.name} parte para cima de Rak aqui mesmo, em ${s.place}! O chefe goblin levanta a cimitarra e os lacaios correm para ajudar.` };
    }
    if (story.stage < 5) {
      // Sem teleporte: Rak está no trono, dentro da dungeon. Querer lutar
      // com ele avança UMA cena por vez em direção ao esconderijo.
      if (!story.flags.knowsDungeon && story.stage < 2)
        return { kind: 'narrate', advance: true, text: `${char.name} quer a cabeça de Rak, mas ninguém sabe ainda onde o chefe goblin se esconde — ele não está aqui em ${s.place}. Investigar na vila, conversar com quem viu os ataques ou seguir os rastros na floresta é o caminho até ele, cena por cena.` };
      setStage(room, story.stage + 1);
      const now = stageOf(room);
      if (now.id === 'floresta' && !story.flags.wolvesResolved && !story.flags.wolvesSeen) { story.flags.wolvesSeen = true; story.encounter = 'wolves'; }
      if (now.id === 'entrada') story.encounter = 'goblin-guards';
      return { kind: 'narrate', advance: true, text: `${char.name} parte atrás de Rak sem esperar convite — mas o chefe goblin está fundo na dungeon, e o caminho se faz cena por cena. O grupo avança até ${now.place}. ${now.desc[0]}` };
    }
    return { kind: 'combat', combatKind: 'boss', lead: `${char.name} parte para cima de Rak! O chefe goblin levanta do trono de sucata, cimitarra na mão, e os lacaios correm para ajudar.` };
  }
  if (wantsFight && /(goblin|goblins|guarda|guardas|inimigo|inimigos|eles)/.test(t) && campaignOf(room).id === DEFAULT_CAMPAIGN_ID) {
    story.encounter = null;
    // Goblin não aparece dentro da taverna: quem quer lutar vai até eles.
    const wentLooking = story.stage < 2;
    if (wentLooking) setStage(room, 2);
    return { kind: 'combat', combatKind: story.stage >= 5 ? 'boss' : 'goblins',
      lead: wentLooking
        ? `${char.name} decide resolver na força: o grupo deixa ${s.place}, segue os rastros até a floresta — e os goblins surgem entre as árvores, cimitarras tortas na mão, vindo para cima do grupo!`
        : `${char.name} parte para o ataque! Os goblins gritam, sacam cimitarras tortas e vêm para cima do grupo.` };
  }
  const npcTarget = attackNpcTarget(room, t);
  if (npcTarget && !isCrowdAnnouncement(t)) {
    // Ameaça condicional ("se me atacar, eu te mato") é aviso/intimidação,
    // não ataque agora: combate só com verbo incondicional dirigido.
    if (isConditionalFightOnly(t))
      return { kind: 'test', test: makeTest('intimidate-npc', 'Intimidação', 12,
        `${char.name} encara ${npcTarget.short} e deixa o aviso no ar, sem levantar a mão: paz, se houver paz; consequência, se houver ataque. ${npcTarget.pronoun === 'ela' ? 'Ela' : 'Ele'} mede o tom, decidindo se aquilo é blefe ou promessa.`, char, { npcId: npcTarget.id, npcName: npcTarget.name }) };
    return npcCombatResult(room, char, npcTarget);
  }

  // 3a) Gritar/intimidar INIMIGOS presentes: alvo e local atuais mandam.
  const scareVerb = /(grit|berr|rug|intimid|assust|espant|ameaç|ameac|rosn)/.test(t);
  if (scareVerb && /(lobo|lobos)/.test(t) && (story.encounter === 'wolves' || story.stage === 2)) {
    return { kind: 'test', test: makeTest('scare-wolves', 'Intimidação', 12,
      `${char.name} enche o peito e solta um grito super alto na cara dos lobos, entre as árvores da floresta. Os lobos recuam um passo, orelhas baixas, medindo se aquilo é presa ou predador maior.`, char) };
  }
  if (scareVerb && /(assust|espant|intimid|grit|berr|rosn)[^.!?]{0,30}(lobo|lobos)/.test(t) && story.encounter !== 'wolves' && story.stage !== 2)
    return { kind: 'answer', text: `Espera, ${char.name}: não há lobos aqui em ${s.place} para assustar. Os lobos rondam a floresta, seguindo a trilha depois da vila. Quer ir para a floresta atrás dos rastros, ou fazer outra coisa aqui?` };
  if (scareVerb && /(assust|espant|intimid|grit|berr)[^.!?]{0,30}(goblin|goblins|rak)/.test(t) && story.stage < 3 && !NPCS.some((n) => n.match.test(t)))
    return { kind: 'answer', text: `Espera, ${char.name}: nenhum goblin está aqui em ${s.place} para ouvir o grito. Eles se escondem fora da vila. Quer investigar aqui, seguir os rastros na floresta, ou me dizer outro alvo?` };
  if (scareVerb && /(goblin|goblins|rak)/.test(t) && story.stage >= 3)
    return { kind: 'test', test: makeTest('scare-goblins', 'Intimidação', 13,
      `${char.name} grita para os goblins em ${s.place}, voz ecoando nas pedras. Eles se encolhem, cimitarras tremendo, sem saber se fogem ou atacam.`, char, { npcId: 'goblin' }) };
  // 3c) Apresentação/discurso: é Atuação sobre o tema dito, não pergunta
  // disfarçada sobre o esconderijo dos goblins.
  if (/(discurso|apresentaç|apresentac|cantar|tocar (o |um |meu )?(alaúde|alaude|instrumento|violão|violao)|contar (uma )?história|contar (uma )?historia|declamar|recitar)/.test(t)
      && !/(onde|esconderijo|quem sabe|alguém sabe|alguem sabe)/.test(t))
    return { kind: 'test', test: makeTest('performance', 'Atuação', 12,
      `${char.name} sobe onde todos possam ver e solta a voz em ${s.place} — ${rawText.charAt(0).toLowerCase() + rawText.slice(1)}. A sala inteira para para ouvir.`, char) };
  // 3b) Gritar/anunciar para a sala inteira: a multidão reage, não um NPC só.
  if (isCrowdAnnouncement(t)) {
    const crowdAttempts = story.flags.crowdAttempts || 0;
    const threatening = /(intimid|ameaç|ameac|se não|se nao|vou|matar|quebr|exig|consequ)/.test(t);
    const skill = threatening ? 'Intimidação' : 'Persuasão';
    const martaAtt = attitudeOf(room, 'marta');
    const dc = clamp(13 + crowdAttempts + (martaAtt.score <= -2 ? 1 : 0), 10, 18);
    const intimidGroup = /(intimid|ameaç|ameac)/.test(t) && /(grupo|multidão|multidao|frequentadores|todos ali)/.test(t);
    const martaDead = !!deadNpcById(room, 'marta');
    const leads = martaDead ? [
      `${char.name} sobe a voz para a taverna inteira, perguntando quem sabe onde os goblins se escondem. O salão responde com um silêncio horrorizado: o corpo da Marta continua coberto por um pano perto do balcão, um ajudante chora atrás dele e ninguém quer olhar para o assassino da taverneira.`,
      `De novo, ${char.name} fala alto para o salão todo. Desta vez há vaias e choro: uma mulher grita que a Marta está morta por culpa dele, cadeiras arrastam para longe e um velho caçador tosse no canto, sem coragem de encarar.`,
      `${char.name} insiste no anúncio público sobre o luto da taverna. A sala reage como um corpo só: murmúrios de medo, gente indo embora e o ajudante tremendo atrás do balcão vazio da Marta.`,
    ] : intimidGroup ? [
      `${char.name} se aproxima do grupo da taverna com a cara séria e poucas palavras, perguntando se alguém sabe onde os goblins estão — e avisando que, sem resposta, todos ali sofrerão as consequências. O burburinho morre: canecas param no ar, os olhares se cruzam e ninguém quer ser o primeiro a falar.`,
      `De novo, ${char.name} encara o grupo reunido, voz baixa e perigosa, cobrando a verdade sobre os goblins. Desta vez o silêncio é mais tenso: um velho caçador tosse no canto, dois mercadores se entreolham e alguém sussurra que é melhor responder.`,
      `${char.name} insiste na pressão sobre o grupo, sem encostar em ninguém — só presença, olhar e ameaça velada. A taverna reage como um corpo só: risos nervosos, cadeiras arrastando e um silêncio que pesa.`,
    ] : [
      `${char.name} sobe a voz para a taverna inteira, perguntando quem sabe onde os goblins se escondem. Canecas param no ar, o burburinho morre e todos os olhares se voltam para o grupo; Marta, atrás do balcão, franze a testa com o escândalo.`,
      `De novo, ${char.name} fala alto para o salão todo. Desta vez ninguém finge que não ouviu: um velho caçador tosse no canto, dois mercadores se entreolham e Marta bate a caneca no balcão, irritada com a confusão na casa dela.`,
      `${char.name} insiste no anúncio público, e a taverna reage como um corpo só: risos nervosos, cadeiras arrastando e um silêncio que pesa. Até o mercador de Alandor parou de falar de piratas para escutar.`,
    ];
    return { kind: 'test', test: makeTest('crowd-announce', skill, dc,
      pickVariant(leads, crowdAttempts), char, { npcId: 'marta', npcName: 'Marta, a taverneira', crowd: true }) };
  }

  // 3d) Espionar/escutar escondido e seguir sem ser visto: furtividade e
  // percepção, nunca conversa com o NPC nomeado da cena.
  if (/(escut\w*|ouvir|espiar|espionar).{0,40}(conversa|escondido|atrás|atras|porta|cortina)|escondido.{0,30}(escut|ouv)|(ouvindo|escutando).{0,30}(conversas|conversa|taverna|salão|salao)/.test(t))
    return { kind: 'test', test: makeTest('perceive', 'Percepção', 13,
      `${char.name} prende a respiração e escuta escondido em ${s.place}, pescando cada palavra sem ser notado.`, char) };
  if (/(seguir|sigo|perseguir|acompanhar).{0,40}(sem ser visto|escondido|à distância|a distancia|de longe|furtiv)/.test(t))
    return { kind: 'test', test: makeTest('sneak', 'Furtividade', 13,
      `${char.name} segue o alvo de longe, de sombra em sombra em ${s.place}, sem ser visto.`, char) };
  // 3e) Subir para enxergar longe é observação, não teleporte para o lugar citado.
  if (/(subo|subir|escalo|escalar).{0,30}(árvore|arvore|telhado|mirante|torre|muro|pedra alta).{0,40}(ver|enxergar|observar|olhar|avistar)/.test(t))
    return { kind: 'test', test: makeTest('perceive', 'Percepção', 12,
      `${char.name} sobe até um ponto alto em ${s.place} e varre o horizonte com os olhos, procurando o que de baixo não se vê.`, char) };
  // 3f) Chamar/gritar por alguém pelo nome: escuta-se a resposta (ou o silêncio).
  if (/(grito|gritar|chamo|chamar|berro|berrar).{0,30}(nome|por |mineiros|socorro|ajuda)/.test(t)
      && !/(marta|taverna inteira|todos|grupo)/.test(t))
    return { kind: 'test', test: makeTest('perceive', 'Percepção', 12,
      `${char.name} enche o peito e chama em voz alta em ${s.place}. A voz ecoa — e todo mundo prende a respiração esperando resposta.`, char) };
  // 3g) Armadilha, imitação e artesanato/conserto: a ação dita é a ação narrada.
  if (/(armar|armo|montar|monto|preparar).{0,25}armadilha/.test(t))
    return { kind: 'test', test: makeTest('trap', 'Sobrevivência', 13,
      `${char.name} arma a armadilha com calma em ${s.place}: corda, nó e isca no ponto certo, apagando os próprios rastros depois.`, char) };
  if (/(imito|imitar|imitaç|imitar o som|faço o som|faco o som)/.test(t))
    return { kind: 'test', test: makeTest('deceive', 'Enganação', 13,
      `${char.name} capricha na imitação em ${s.place}, no tom e no ritmo certos, esperando quem morde a isca.`, char, { npcId: 'imitacao', npcName: 'quem ouvir' }) };
  if (/(consertar|conserto|reparar|acender|acendo|reacender|forjar|construir|plantar|planto|cultivar)/.test(t))
    return { kind: 'test', test: makeTest('craft', /(plantar|planto|cultivar)/.test(t) ? 'Natureza' : 'Sobrevivência', 12,
      `${char.name} põe as mãos na massa em ${s.place} — ${rawText.charAt(0).toLowerCase() + rawText.slice(1)} — com paciência de quem sabe o que faz.`, char) };
  // 3h) Beber/comer algo suspeito é teste do corpo, com consequência real.
  if (/(bebo|beber|como|comer|provo|provar|engulo|engolir).{0,40}(envenenad|veneno|suspeit|estragad|água do rio|agua do rio|seiva)/.test(t))
    return { kind: 'test', test: makeTest('endure', 'Sobrevivência', 12,
      `${char.name} encara o risco e prova em ${s.place}, sentindo o gosto estranho na língua enquanto o corpo decide se aguenta.`, char) };
  if (/(entro|entrar|subo|subir|escalo|escalar).{0,30}(janela|telhado|muro|parede)/.test(t))
    return { kind: 'test', test: makeTest('athletics', 'Atletismo', 13,
      `${char.name} procura apoio para as mãos e os pés em ${s.place} e sobe sem fazer barulho, testando cada pedra antes de confiar o peso.`, char) };
  // 3i) Nadar é Atletismo, mesmo que a frase também diga "investigar".
  if (/\b(nado|nadar|mergulho|mergulhar|atravesso a nado)\b/.test(t))
    return { kind: 'test', test: makeTest('athletics', 'Atletismo', 13,
      `${char.name} entra na água em ${s.place} e nada com braçadas firmes contra a correnteza.`, char) };


  // 3j) Ações concretas do dia a dia: consequência real, alvo certo.
  const farKingdom = WORLD.regions.find((r) => r.id !== campaignOf(room).regionId
    && (t.includes(r.name.toLowerCase()) || t.includes(r.id)));
  if (farKingdom && /\b(ir|vou|vamos|parto|partir|viajar|viajo|navegar|chegar|chego|seguir|embarcar)\b/.test(t)
      && !/(carta|mapa|pergunt|história|historia|rumor)/.test(t))
    return { kind: 'narrate', advance: true, text: `${char.name} quer ir para ${farKingdom.name}: ${farKingdom.desc} É viagem de dias por estrada ou mar, não um passo — o grupo ainda está em ${s.place}, em ${campaignOf(room).region}. Dá para preparar a jornada (suprimentos, barco, guia) e o anfitrião pode trocar a campanha no catálogo quando quiserem mudar de reino de verdade. Por agora, a aventura atual continua aqui.` };
  if (/(comprar|compro|adquirir)/.test(t)
      || /(não compro|nao compro|só pergunto|so pergunto).{0,60}(preço|preco|quanto custa)/.test(t)) {
    ensureCharacter(char);
    const catalog = [['corda', 'Corda (15 m)', 1], ['tocha', 'Tochas (5)', 1], ['ração', 'Rações de viagem', 5],
      ['racao', 'Rações de viagem', 5], ['poção', 'Poção de cura', 50], ['pocao', 'Poção de cura', 50],
      ['flecha', 'Flechas (20)', 1], ['lamparina', 'Lamparina', 1], ['óleo', 'Óleo (frasco)', 1],
      ['oleo', 'Óleo (frasco)', 1], ['saco de dormir', 'Saco de dormir', 1], ['tenda', 'Tenda', 2],
      ['ferramenta', 'Ferramentas de ladrão', 25], ['cerveja', 'Caneca de cerveja', 1], ['comida', 'Refeição quente', 1],
      ['espada longa', 'Espada longa', 15], ['espada curta', 'Espada curta', 10], ['espada', 'Espada longa', 15],
      ['adaga', 'Adaga', 2], ['arco longo', 'Arco longo', 50], ['arco curto', 'Arco curto', 25], ['arco', 'Arco curto', 25],
      ['besta', 'Besta leve', 25], ['machado de batalha', 'Machado de batalha', 10], ['machado', 'Machado de mão', 5],
      ['escudo', 'Escudo', 10], ['armadura de couro', 'Armadura de couro', 10], ['lança', 'Lança', 1], ['lanca', 'Lança', 1],
      ['bordão', 'Bordão', 1], ['bordao', 'Bordão', 1], ['cajado', 'Cajado', 5], ['mochila', 'Mochila', 2],
      ['mapa', 'Mapa da região', 5], ['livro', 'Livro', 25], ['cavalo', 'Cavalo de montaria', 75]];
    const seen = new Set(); const matchedKeys = []; const wanted = [];
    for (const [k, name, price] of catalog) {
      if (!t.includes(k) || seen.has(name)) continue;
      if (matchedKeys.some((mk) => mk.includes(k) || k.includes(mk))) continue;
      seen.add(name); matchedKeys.push(k); wanted.push([name, price]);
    }
    // "Não compro nada, só pergunto o preço": responde o preço, sem vender.
    if (/(não compro|nao compro|só pergunto|so pergunto|quanto custa|qual (é|e) o preço|preço d)/.test(t)
        && !/^\s*(compro|comprar|adquirir)\b/.test(t)) {
      const [name, price] = wanted[0] || ['isso', 5];
      return { kind: 'answer', text: `${char.name} só pergunta o preço, sem comprar nada por enquanto: ${name} custa ${price} po aqui. Você tem ${char.gold} po na bolsa. Quer comprar, negociar ou fazer outra coisa?` };
    }
    // Compra condicional ("caso baixe o preço, compro; por enquanto só
    // negocio") é negociação agora — nada é comprado nem deduzido ainda.
    if (/\b(caso|se)\b[^.!?]{0,60}(baix|desconto|preço|preco)|por enquanto só negocio|por enquanto so negocio|só negocio|so negocio|negociar antes/.test(t)) {
      const [name, price] = wanted[0] || ['a mercadoria', 5];
      return { kind: 'test', test: makeTest('persuade', 'Persuasão', 12,
        `${char.name} não compra ainda: negocia o preço de ${name} (${price} po) com quem vende, deixando claro que só fecha se baixar. Quem vende cruza os braços e mede se vale o desconto.`,
        char, { npcId: 'mercador', npcName: 'o mercador' }) };
    }
    const qty = clamp(Number((t.match(/\b(\d+)\s+(cordas|tochas|poções|pocoes|flechas|rações|racoes)/) || [])[1]) || 1, 1, 20);
    // Item fora do catálogo entra com o nome dito pelo jogador (nunca vira
    // "Suprimentos de viagem" silenciosamente), a preço padrão de 5 po.
    const namedItem = wanted.length ? null
      : (t.match(/(?:compro|comprar|adquirir)\s+(?:um|uma|uns|umas|o|a)?\s*([a-zà-ÿ][a-zà-ÿ -]{2,30}?)(?:\s+com\b|\s+do\b|\s+da\b|\s+por\b|\s+para\b|$)/) || [])[1]?.trim();
    const fallbackItem = namedItem && !/^(suprimentos|coisas|algo)$/.test(namedItem)
      ? [namedItem.charAt(0).toUpperCase() + namedItem.slice(1), 5] : ['Suprimentos de viagem', 5];
    const items = (wanted.length ? wanted : [fallbackItem]).map(([n, pr]) => [n, pr * qty, qty]);
    const total = items.reduce((a, [, price]) => a + price, 0);
    if (char.gold < total)
      return { kind: 'narrate', advance: true, text: `${char.name} conta as moedas na frente de quem vende: ${char.gold} po — não basta para ${items.map(([n]) => n).join(' e ')} (${total} po). Quem vende cruza os braços: "Sem ouro, sem mercadoria. Mas aceito troca ou um favor em troca."` };
    char.gold -= total;
    for (const [item, , q] of items) addInventoryItem(char, item, q || 1);
    remember(room, `${char.name} comprou ${items.map(([n]) => n).join(', ')} por ${total} po em ${s.place}; já está na ficha.`);
    return { kind: 'narrate', advance: true, text: `${char.name} negocia, paga ${total} po (restam ${char.gold} po) e sai de ${s.place} com ${items.map(([n]) => n).join(' e ')} — já anotado na ficha, pronto para usar. Quem vendeu ainda joga um conselho de graça: "Voltem vivos, ouviram?"` };
  }

  if (/^(entrego|dou|passo|empresto)\b/.test(t) && /(para|pra|ao|à|a)\s/.test(t)) {
    ensureCharacter(char);
    const ally = presentCharacters(room).find((c) => c.id !== char.id
      && t.includes(c.name.split(' ')[0].toLowerCase().replace(/[^a-zà-ÿ]/g, '')));
    const item = char.equipment.find((x) => x.toLowerCase().split(/[^a-zà-ÿ]+/)
      .filter((w) => w.length > 3).some((w) => t.includes(w)));
    if (ally && item) {
      const removedItem = removeInventoryItem(char, (name) => item.startsWith(name));
      ensureCharacter(ally); if (removedItem) addInventoryItem(ally, removedItem, 1);
      remember(room, `${char.name} entregou ${item} para ${ally.name}.`);
      return { kind: 'narrate', advance: true, text: `${char.name} entrega ${item} para ${ally.name}, que guarda na própria mochila. O item sai da ficha de ${char.name} e entra na de ${ally.name}.` };
    }
    if (ally && !item)
      return { kind: 'answer', text: `Espera, ${char.name}: esse item não está na sua ficha (você tem: ${char.equipment.join(', ') || 'nada'}). Quer entregar outra coisa?` };
    // Entregar item da ficha para um NPC presente: sai da ficha de verdade.
    if (!ally && item && /(marta|taverneira|mercador|cliente|morador|prefeito|bruna|ferreira|élio|elio|caçador|cacador)/.test(tAddr)) {
      const recipient = npcFor(room, t);
      removeInventoryItem(char, (name) => item.startsWith(name));
      remember(room, `${char.name} entregou ${item} para ${recipient.name}.`);
      return { kind: 'narrate', advance: true, text: `${char.name} entrega ${item} para ${recipient.name}, que pega o item com as duas mãos, ${recipient.pronoun === 'ela' ? 'surpresa' : 'surpreso'} com o gesto. O item sai da ficha de ${char.name}.` };
    }
  }
  // Largar/jogar item próprio no chão: sai da ficha, fica onde caiu.
  if (/(jogo|jogar|solto|soltar|descarto|deixo cair)/.test(t) && /(chão|chao)/.test(t)) {
    ensureCharacter(char);
    const dropped = char.equipment.find((x) => x.toLowerCase().split(/[^a-zà-ÿ]+/)
      .filter((w) => w.length > 3).some((w) => t.includes(w)));
    if (dropped) {
      removeInventoryItem(char, (name) => dropped.startsWith(name));
      remember(room, `${char.name} largou ${dropped} no chão em ${s.place}.`);
      return { kind: 'narrate', advance: true, text: `${char.name} joga ${dropped} no chão de ${s.place}, onde fica à vista de todo mundo. O item sai da ficha — pegar de volta depois é outra ação.` };
    }
    return { kind: 'answer', text: `Espera, ${char.name}: esse item não está na sua ficha (você tem: ${char.equipment.join(', ') || 'nada'}). Quer largar outra coisa?` };
  }
  // Beber/usar poção consome o item e cura; sem poção, o Mestre avisa.
  if (/(bebo|beber|tomo|tomar|uso|usar|engulo).{0,30}poção|poção.{0,20}(bebo|beber|tomo|tomar)/.test(t)) {
    ensureCharacter(char);
    const idx = char.equipment.findIndex((x) => /poção de cura/i.test(x));
    if (idx < 0)
      return { kind: 'answer', text: `Espera, ${char.name}: você não tem poção de cura na ficha. Dá para comprar com um mercador, pedir ajuda a quem cura, ou descansar. O que você prefere?` };
    removeInventoryItem(char, (name) => /poção de cura/i.test(name));
    const before = char.hp, healed = healCharacter(char, d(4) + d(4) + 2);
    return { kind: 'narrate', advance: true, text: `${char.name} desarrolha a poção de cura e bebe de uma vez: gosto de cereja e ferro, calor subindo pelo peito. Recupera ${healed} PV (de ${before} para ${char.hp}/${char.maxHp}) e a poção sai da ficha.` };
  }
  // Vender item da ficha: sai do equipamento, ouro entra (preço justo, sem
  // inventar item que o personagem não tem).
  if (/\b(vendo|vender|vendendo)\b/.test(t) && !/(mapa falso|tesouro)/.test(t)) {
    ensureCharacter(char);
    const item = char.equipment.find((x) => {
      const words = x.toLowerCase().split(/[^a-zà-ÿ]+/).filter((w) => w.length > 3);
      return words.some((w) => t.includes(w));
    });
    if (!item)
      return { kind: 'answer', text: `Espera, ${char.name}: esse item não está na sua ficha (você tem: ${char.equipment.join(', ') || 'nada'}). Quer vender outra coisa, ou fazer outra ação?` };
    const asked = Number((t.match(/(\d+)\s*(moedas|peças|pecas|po|ouro)/) || [])[1]) || 10;
    const price = clamp(Math.round(asked / 2), 1, /poção/i.test(item) ? 25 : 10);
    removeInventoryItem(char, (name) => item.startsWith(name));
    char.gold += price;
    remember(room, `${char.name} vendeu ${item} por ${price} po em ${s.place}.`);
    return { kind: 'narrate', advance: true, text: `Quem compra examina ${item}, pechincha sem dó e fecha por ${price} po — metade do pedido, como manda o costume. ${char.name} entrega o item (sai da ficha) e guarda o ouro: agora tem ${char.gold} po.` };
  }
  // Apostar ouro: dado de verdade, ouro sobe ou desce na ficha.
  if (/(aposto|apostar|aposta).{0,40}(dado|moeda|ouro|po\b)|jogo de dados valendo/.test(t)) {
    ensureCharacter(char);
    const stakeWords = { uma: 1, um: 1, duas: 2, dois: 2, três: 3, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, quinze: 15, vinte: 20 };
    const stake = clamp(Number((t.match(/(\d+)\s*(moedas|peças|pecas|po|ouro)/) || [])[1])
      || stakeWords[(t.match(/\b(uma|um|duas|dois|três|tres|quatro|cinco|seis|sete|oito|nove|dez|quinze|vinte)\s+(moedas|peças|pecas|po)\b/) || [])[1]] || 5, 1, 100);
    if (char.gold < stake)
      return { kind: 'answer', text: `Espera, ${char.name}: você tem ${char.gold} po e a aposta é de ${stake} po. Aposta menor, ou outra ideia?` };
    const mine = d(6) + d(6), theirs = d(6) + d(6);
    if (mine > theirs) { char.gold += stake; return { kind: 'narrate', advance: true, text: `Os dados rolam na mesa: ${char.name} tira ${mine}, o oponente tira ${theirs}. Vitória! ${char.name} recolhe ${stake} po da aposta e agora tem ${char.gold} po, sob olhares tortos de quem perdeu.` }; }
    if (mine < theirs) { char.gold -= stake; return { kind: 'narrate', advance: true, text: `Os dados rolam na mesa: ${char.name} tira ${mine}, o oponente tira ${theirs}. Derrota. As ${stake} po mudam de bolso e ${char.name} fica com ${char.gold} po — e uma lição sobre sorte.` }; }
    return { kind: 'narrate', advance: true, text: `Os dados empatam em ${mine} para cada lado. Ninguém ganha, ninguém perde: as ${stake} po voltam para o bolso de ${char.name} (${char.gold} po) e a mesa pede revanche.` };
  }
  // Queda de braço / desafio de força é Atletismo contra quem foi desafiado.
  if (/(queda de braço|queda de braco|braço de ferro|braco de ferro|desafio.*força|desafio.*forca)/.test(t))
    return { kind: 'test', test: makeTest('arm-wrestle', 'Atletismo', 13,
      `${char.name} apoia o cotovelo na mesa, encara o oponente e trava a mão: queda de braço valendo orgulho (e talvez uma cerveja). A sala forma roda para assistir.`, char) };
  // Quebrar objeto com golpe/karatê é Atletismo — nunca golpe do mapa falso.
  if (/(quebr|partir|rachar|ataco|atacar|soc[ao]r?|chut[ao]r?|golpe[ao]r?).{0,30}(mesa|cadeira|porta|tábua|tabua|pedra|tijolo|barril|parede)|golpe de karatê|golpe de karate/.test(t))
    return { kind: 'test', test: makeTest('break-object', 'Atletismo', 13,
      `${char.name} respira, firma a base e concentra o golpe no alvo de madeira/pedra em ${s.place}, com a sala inteira olhando.`, char) };
  // Treinar golpes/flexões é treino de verdade, não enganação.
  if (/(treino|treinar|treinando).{0,40}(golpe|soco|chute|monge|espada|arco|luta|corpo)|faço flexões|faco flexoes|flexões e|flexoes e/.test(t))
    return { kind: 'test', test: makeTest('train', 'Atletismo', 12,
      `${char.name} treina em ${s.place} com disciplina: sequência, respiração e repetição até o corpo aprender o caminho.`, char) };
  if (/(curar ferimentos|cure wounds|palavra curativa|healing word)/.test(t)) {
    ensureCharacter(char);
    const spellName = /palavra curativa|healing word/.test(t) ? 'Palavra Curativa' : 'Curar Ferimentos';
    const known = (char.spells || []).some((x) => x.toLowerCase().includes(spellName.toLowerCase()));
    if (!known)
      return { kind: 'answer', text: `Espera, ${char.name}: você não conhece ${spellName} (magias da ficha: ${(char.spells || []).join(', ') || 'nenhuma'}). Quer usar outra magia, uma poção, ou descansar?` };
    const maxSlots = char.cls === 'Bruxo' ? (char.level >= 2 ? 2 : 1)
      : (DRUID_SLOTS[clamp(char.level, 1, 10)] || [2]).reduce((a, b) => a + b, 0);
    char.slotsUsed = char.slotsUsed || 0;
    if (char.slotsUsed >= maxSlots)
      return { kind: 'answer', text: `Espera, ${char.name}: você está sem espaços de magia (usou ${char.slotsUsed} de ${maxSlots}). Um descanso longo recupera. Quer descansar ou fazer outra coisa?` };
    const ally = presentCharacters(room).find((c) => c.id !== char.id
      && t.includes(c.name.split(' ')[0].toLowerCase().replace(/[^a-zà-ÿ]/g, '')));
    const target = ally || char;
    if (target.dead)
      return { kind: 'answer', text: `Espera, ${char.name}: ${target.name} morreu e ${spellName} não levanta quem morreu. Use magia de reviver da ficha ou peça ao anfitrião para reviver em Configurações → Painel do anfitrião.` };
    const castAttr = ['Bardo', 'Bruxo'].includes(char.cls) ? 'CAR' : 'SAB';
    char.slotsUsed += 1;
    const before = target.hp;
    const healed = healCharacter(target, Math.max(1, (spellName === 'Curar Ferimentos' ? d(8) + d(8) : d(4)) + attrMod(char.attrs[castAttr])));
    return { kind: 'narrate', advance: true, text: `${char.name} conjura ${spellName} em ${target.name}: luz quente fecha os ferimentos e ${target.name} recupera ${healed} PV (${before} → ${target.hp} PV)${before <= 0 ? ' e levanta, olhos abertos' : ''}. Espaço de magia consumido (${char.slotsUsed} de ${maxSlots} usados; descanso longo recupera).` };
  }
  if (/(bola de fogo|fireball|relâmpago|relampago|desintegrar|meteoro)/.test(t) && char.level < 5)
    return { kind: 'answer', text: `Espera, ${char.name}: essa é magia de círculo alto e você, nível ${char.level}, ainda não alcança esse poder (magias da ficha: ${(char.spells || []).join(', ') || 'nenhuma'}). Quer conjurar uma que conhece?` };
  // Magia NOMEADA fora da ficha não conjura do nada ("Conjuro Luz" sendo
  // monge sem Luz; "Eldritch Blast" no nível 1, antes da invocação do
  // nível 2): o Mestre avisa e lista o que a ficha realmente conhece.
  const namedSpell = NAMED_SPELLS.find(([re]) => re.test(t));
  if (namedSpell) {
    ensureCharacter(char);
    const sheetNorm = normalizeText([...(char.spells || []), char.attack?.name || ''].join(' | '));
    const knownSpell = namedSpell[2].some((k) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(sheetNorm));
    if (!knownSpell)
      return { kind: 'answer', text: `Espera, ${char.name}: você não conhece ${namedSpell[1]} — ela não está na sua ficha${namedSpell[1].startsWith('Explosão') && char.cls === 'Bruxo' ? ' (a invocação Explosão Mística libera no nível 2, na aba Level Up)' : ''}. Magias da ficha: ${(char.spells || []).join(', ') || 'nenhuma'}. Quer conjurar uma dessas, ou fazer outra coisa?` };
  }
  // Magia nomeada/conjuração explícita: Arcanismo com o atributo da classe,
  // alvo certo — falar com os mortos não vira conversa com a taverneira.
  if (/(conjuro|conjurar|invoco|invocar|lanço a magia|lanco a magia|uso (minha )?magia|falar com os mortos|familiar|mãos mágicas|maos magicas|mold earth|mover terra|entangle|emaranhar|detect magic|detectar magia|thaumaturgy|taumaturgia|guidance|resistance|fire bolt|raio de fogo|dancing lights|luzes dançantes|minor illusion|ilusão menor|spare the dying|poupar os moribundos|vicious mockery|zombaria cruel|charm person|encantar pessoa|color spray|jato de cores|dissonant whispers|sussurros dissonantes|faerie fire|fogo das fadas|fog cloud|névoa|thunderwave|onda trovejante|elementalism|elementalismo|find familiar|invocar familiar)/.test(t)) {
    // Conjuração não é teste de Arcanismo do conjurador: quem rola é o alvo
    // (salvaguarda) ou o ataque de magia. Fora de combate, o motor só cobra
    // o espaço (truque não gasta) e narra o efeito; bônus, quando houver
    // teste, vem sempre da ficha via makeTest/skillBonus.
    if (/(detectar magia|detect magic|sentir (o|a|os|as)? ?(magia|culto|presença mágica))/.test(t))
      return { kind: 'test', test: makeTest('magic-sense', 'Arcanismo', 13,
        `${char.name} abre os sentidos para a trama mágica em ${s.place}, procurando o rastro do culto sem sair do lugar.`, char) };
    const cantrip = /(mãos mágicas|maos magicas|mage hand|guidance|orientação|orientacao|thaumaturgy|taumaturgia|mold earth|moldar terra|fire bolt|raio de fogo|dancing lights|luzes dançantes|minor illusion|ilusão menor|spare the dying|poupar os moribundos|vicious mockery|zombaria cruel|elementalism|elementalismo|resistance|resistência)/.test(t);
    let slotNote = 'Truque: nenhum espaço de magia gasto.';
    if (!cantrip) {
      ensureCharacter(char);
      const maxSlots = char.cls === 'Bruxo' ? (char.level >= 2 ? 2 : 1)
        : (DRUID_SLOTS[clamp(char.level, 1, 10)] || [2]).reduce((a, b) => a + b, 0);
      char.slotsUsed = char.slotsUsed || 0;
      if (char.slotsUsed >= maxSlots)
        return { kind: 'answer', text: `Espera, ${char.name}: você está sem espaços de magia (usou ${char.slotsUsed} de ${maxSlots}). Um descanso ${char.cls === 'Bruxo' ? 'curto' : 'longo'} recupera. Quer descansar, usar um truque, ou fazer outra coisa?` };
      char.slotsUsed += 1;
      slotNote = `Espaço de magia consumido (${char.slotsUsed} de ${maxSlots} usados).`;
    }
    return { kind: 'narrate', advance: true,
      text: `${char.name} conjura em ${s.place}: ${rawText.charAt(0).toLowerCase() + rawText.slice(1)}. O ar ganha cheiro de chuva e ozônio, e o efeito se manifesta diante de todos. ${slotNote}` };
  }
  // Cachorro/companheiro: adotar e alimentar são Lidar com Animais com memória.
  if (/(adoto|adotar|quero ficar com|levo comigo).{0,40}(cachorro|gato|animal|lobo|urso|águia|aguia|gavião|gaviao|coruja|corvo|papagaio|cavalo|raposa|serpente|sapo|morcego|mini dragão|mini dragao|javali|cervo|tartaruga|aranha|texugo)|dou o nome de/.test(t)
      && /(cachorro|gato|animal|lobo|urso|águia|aguia|gavião|gaviao|coruja|corvo|papagaio|cavalo|raposa|serpente|sapo|morcego|mini dragão|mini dragao|javali|cervo|tartaruga|aranha|texugo)/.test(t))
    return { kind: 'test', test: makeTest('adopt-pet', 'Lidar com Animais', 11,
      `${char.name} se abaixa devagar, oferece comida e espera o animal decidir confiar. Se der certo, o grupo ganha um companheiro de quatro patas.`, char) };
  if (/(alimento|alimentar|dou comida|dou um pedaço|dou um pedaco).{0,40}(cachorro|gato|animal|lobo|cavalo)/.test(t))
    return { kind: 'test', test: makeTest('animal', 'Lidar com Animais', 11,
      `${char.name} oferece comida com a mão aberta, sem movimentos bruscos, ganhando a confiança do animal em ${s.place}.`, char) };
  // Escrever carta/mensagem: fica registrado, sem inventar reação de NPC.
  if (/(escrevo|escrever|mando|envio|enviar).{0,30}(carta|mensagem|recado|bilhete)/.test(t)) {
    remember(room, `${char.name} escreveu uma carta em ${s.place}: ${rawText.slice(0, 140)}`);
    return { kind: 'narrate', advance: true, text: `${char.name} senta, pega pena e papel e escreve com calma em ${s.place}. A carta fica pronta e guardada na mochila, esperando um mensageiro ou o caminho certo para chegar ao destino.` };
  }
  // Rapel/descer poço, minerar e construir ponte: perícia do corpo/trabalho.
  if (/(rapel|desço pelo|desco pelo|descer pelo|desço o poço|desco o poco)/.test(t))
    return { kind: 'test', test: makeTest('athletics', 'Atletismo', 13,
      `${char.name} amarra a corda, testa o nó duas vezes e desce devagar em ${s.place}, pés na parede e coração na boca.`, char) };
  if (/(minerar|minero|uso a picareta|cavo com a picareta|bato com a picareta|trabalho com a picareta).{0,40}(cristal|parede|pedra|minério|minerio|ouro|veio)/.test(t) || /(minerar|minero)\b/.test(t))
    return { kind: 'test', test: makeTest('mine', 'Sobrevivência', 13,
      `${char.name} escolhe o veio certo na parede de ${s.place} e trabalha com a picareta em ritmo paciente, ouvindo a pedra antes de bater.`, char) };
  if (/(construo|construir|monto|montar|improviso).{0,30}(ponte|jangada|escada|barricada)/.test(t))
    return { kind: 'test', test: makeTest('craft', 'Sobrevivência', 13,
      `${char.name} junta madeira, corda e teimosia em ${s.place} e constrói a passagem peça por peça, testando cada tábua com o próprio peso.`, char) };
  // Acusação pública gritada é para a sala ouvir, não mentira ao ausente.
  if (/(grito|gritar|anuncio|anunciar|berro).{0,60}(é um|e um|é uma|e uma).{0,30}(goblin|monstro|traidor|bruxo|bruxa|demônio|demonio|vampiro)/.test(t))
    return { kind: 'test', test: makeTest('accuse', 'Enganação', 14,
      `${char.name} aponta o dedo e grita a acusação para todo mundo ouvir em ${s.place}. A sala inteira vira a cabeça: uns riem, outros já procuram pedra para jogar.`, char, { npcId: 'multidao', npcName: 'a multidão' }) };

  const namedNpcAbsent = npc.place && npc.place !== s.id
    && !(npc.id === 'elio' && story.stage <= 2)
    && (NPCS.some((n) => n.id === npc.id && n.match.test(t)));
  const absentAnswer = () => ({ kind: 'answer', text: `Espera, ${char.name}: ${npc.short} não está aqui em ${s.place} — ${npc.pronoun} fica ${npc.place === 'taverna' ? 'na Taverna do Javali Dourado' : npc.place === 'vila' ? 'na praça da vila' : 'em outro lugar da aventura'}. Quer ir até lá, ou fazer outra coisa aqui?` });
  // 4) Intimidar/ameaçar/agarrar: o Mestre vira o NPC e pede Intimidação.
  // "A ameaça dos goblins" (substantivo) em fala de ajuda não é ameaçar
  // ninguém: fala social benigna segue para Persuasão, nunca Intimidação.
  if (!benignSocial && /(intimid|ameaç(ar|o|ando|ou|amos)|ameac(ar|o|ando|ou|amos)|agarr|pescoço|pescoco|encurral|gritar com|ordenar|exigir|forçar.*(falar|contar)|tirar.*(informação|informacao).*força|na marra)/.test(t)) {
    if (namedNpcAbsent) return absentAnswer();
    const att = attitudeOf(room, npc.id);
    // Só agarra/encurrala se o jogador disse isso explicitamente; intimidar
    // com presença/voz não vira mão no colarinho inventada pelo Mestre.
    const explicitGrab = /(agarr|colarinho|pescoço|pescoco|encurral|segur\w* (pelo|no|a) (colarinho|pescoço|pescoco|braço|braco)|pux\w* (pelo|no) colarinho)/.test(t);
    const leads = explicitGrab ? (spoken ? [
      `${char.name} agarra ${npc.name} e rosna: "${spoken.trim()}". Os olhos de ${npc.short} arregalam — medo e raiva disputam a resposta d${npc.pronoun === 'ela' ? 'ela' : 'ele'}.`,
      `${char.name} encurrala ${npc.name} e solta, entre os dentes: "${spoken.trim()}". ${npc.short} já viu esse truque antes e não recua tão fácil desta vez.`,
      `A mão de ${char.name} fecha no colarinho de ${npc.name}: "${spoken.trim()}". Ao redor, cadeiras arrastam — a sala inteira percebeu que passou do limite.`,
    ] : [
      `${char.name} agarra ${npc.name} pelo colarinho e exige respostas, bem de perto. O silêncio ao redor fica pesado.`,
      `${char.name} avança sobre ${npc.name} com a voz baixa e perigosa. ${npc.short} ergue o queixo, tentando não tremer.`,
      `Sem rodeios, ${char.name} encurrala ${npc.name} contra a parede e cobra a verdade na marra. Alguém, ao fundo, já corre para chamar ajuda.`,
    ]) : (spoken ? [
      `${char.name} chega perto de ${npc.name}, cara séria e poucas palavras: "${spoken.trim()}". ${npc.short} sustenta o olhar, avaliando se aquilo é blefe ou ameaça de verdade.`,
      `${char.name} encara ${npc.name} e solta, entre os dentes: "${spoken.trim()}". Sem encostar um dedo, a pressão enche o espaço entre os dois.`,
      `A voz de ${char.name} baixa até virar ameaça velada diante de ${npc.name}: "${spoken.trim()}". Ao redor, as conversas morrem uma a uma.`,
    ] : [
      campaignOf(room).id === DEFAULT_CAMPAIGN_ID
        ? `${char.name} se aproxima de ${npc.name} com a cara séria e poucas palavras, exigindo respostas sobre os goblins. O silêncio ao redor fica pesado.`
        : `${char.name} se aproxima de ${npc.name} com a cara séria e poucas palavras, exigindo respostas sobre o que está acontecendo em ${campaignOf(room).place}. O silêncio ao redor fica pesado.`,
      `${char.name} encara ${npc.name} com a voz baixa e perigosa, sem encostar em ninguém. ${npc.short} ergue o queixo, tentando não tremer.`,
      `Sem rodeios, ${char.name} cobra a verdade de ${npc.name} na base da presença e da ameaça velada. Alguém, ao fundo, já observa a cena de olho arregalado.`,
    ]);
    return { kind: 'test', test: makeTest('intimidate-npc', 'Intimidação', socialDc(room, npc.id, 13),
      pickVariant(leads, att.attempts), char, { npcId: npc.id, npcName: npc.name }) };
  }

  // Viajar para outro local vem antes de conversar (ex.: "vamos para a vila
  // falar com o prefeito" é viagem; a conversa acontece ao chegar).
  const travelVerbEarly = /\b(ir|vamos|vou|seguir|seguimos|sigo|chegar|chego|entrar|entro|avançar|avancar|caminhar|andar|voltar|volto|retornar|partir|parto|sair|saio|atravessar)\b/.test(t);
  const explicitDest = /(?:para|pra|até|ate|à|ao|na|no|em direção|em direcao)\s+(?:a\s+|o\s+)?(taverna|vila|praça|praca|floresta|trilha|mata|dungeon|encosta)/.test(t)
    || /^(vamos|ir|seguir|entrar|sair|voltar|chegar)\b/.test(t);
  const travelDestEarly = campaignOf(room).id === DEFAULT_CAMPAIGN_ID && travelVerbEarly && explicitDest && (!talksToNpc || /^(vamos|ir|seguir|entrar|sair|voltar|chegar)\b/.test(t)) && !socialAction
    && !/(escond|furtiv|mansinho|silêncio|silencio|fininho|sem ser visto)/.test(t)
    && !(/(rastro|pegada)/.test(t) && !/(para|pra|até|ate)\s+(a\s+|o\s+)?(floresta|vila|taverna|dungeon|encosta)/.test(t))
    ? [...TRAVEL].reverse().find((x) => x.match.test(t) && x.stage !== story.stage) : null;
  if (travelDestEarly && !(travelDestEarly.stage >= 4 && story.stage < 3 && !story.flags.knowsDungeon)) {
    const from = s;
    setStage(room, travelDestEarly.stage);
    const now = stageOf(room);
    if (travelDestEarly.stage === 2 && !story.flags.wolvesResolved && !story.flags.wolvesSeen) {
      story.flags.wolvesSeen = true; story.encounter = 'wolves';
      return { kind: 'narrate', advance: true, text: `Vocês deixam ${from.place} e entram na floresta. ${now.desc[0]} Então, rosnados: lobos famintos cercam o grupo entre as árvores. Vocês podem lutar, acalmar, se esconder ou recuar.` };
    }
    if (travelDestEarly.stage === 3) story.encounter = 'goblin-guards';
    return { kind: 'narrate', advance: true, text: `${char.name} conduz o grupo de ${from.place} até ${now.place}. ${now.desc[0]}` };
  }

  // 5) Conversar/perguntar/persuadir/enganar NPC.
  if (/(mentir|engan|blef|disfarç|disfarc|fingir|finjo|fingindo)/.test(t)) {
    if (namedNpcAbsent && !/(disfarç|disfarc)/.test(t)) return absentAnswer();
    if (/(disfarç|disfarc)/.test(t) && !NPCS.some((n) => n.match.test(t)) && !(campaignOf(room).npcDefs || []).some((n) => n.match.test(t)))
      return { kind: 'test', test: makeTest('deceive', 'Enganação', 13,
        `${char.name} monta o disfarce com o que tem à mão em ${s.place}: roupa, postura e cara de quem pertence ao lugar. Agora é sustentar o personagem.`, char, { npcId: 'disfarce', npcName: 'quem olhar' }) };
    const att = attitudeOf(room, npc.id);
    const leads = [
      `${char.name} inventa uma história convincente para ${npc.name}, sem piscar.`,
      `${char.name} muda o tom e vende uma mentira nova para ${npc.name}, que escuta de sobrancelha erguida.`,
      `Com cara de quem sabe de tudo, ${char.name} blefa diante de ${npc.name}; a sala prende a respiração.`,
    ];
    return { kind: 'test', test: makeTest('deceive', 'Enganação', socialDc(room, npc.id, 13),
      pickVariant(leads, att.attempts), char, { npcId: npc.id, npcName: npc.name }) };
  }
  // Mentira/golpe/disfarce: Enganação, não Persuasão.
  if (/(mentir|mentira|enganar|golpe do mapa|mapa falso|vender.*mapa|fingir que|disfarç|disfarc|blefar|blefe|inventar uma história|inventar uma historia)/.test(t))
    return { kind: 'test', test: makeTest('deceive', 'Enganação', 13,
      `${char.name} capricha na atuação — ${rawText.charAt(0).toLowerCase() + rawText.slice(1)} — e observa se ${npc.short} morde a isca.`, char, { npcId: npc.id }) };

  // Mão leve/furtividade explícita: teste da perícia, não conversa.
  if (/(surrupiar|furtar|roub\w*|bolso|fechadura|destrancar|prestidigitação|prestidigitacao|mão leve|mao leve|se esconder|escondido|furtiv)/.test(t)
      && !/(convers|pergunt|flert|seduz|observ|escut|vigiar)/.test(t)) {
    if (namedNpcAbsent && /(roub\w*|furtar|bolso|surrupiar)/.test(t)) return absentAnswer();
    return { kind: 'test', test: makeTest('sleight', /(se esconder|escondido|furtiv)/.test(t) ? 'Furtividade' : 'Prestidigitação', 13,
      `${char.name} disfarça a intenção — ${rawText.charAt(0).toLowerCase() + rawText.slice(1)} — dedos rápidos e cara de quem não fez nada.`, char, { npcId: npc.id }) };
  }

  if (talksToNpc || /(convers|pergunt|persuad|convenc|negoci|falar com|pedir|oferecer|suborn|pagar|seduz|charme|carisma|flert)/.test(t)) {
    const npcHere = !npc.place || npc.place === s.id || (npc.id === 'elio' && story.stage <= 2);
    if (talksToNpc && !npcHere) {
      const where = npc.place === 'taverna' ? 'na Taverna do Javali Dourado' : npc.place === 'vila' ? 'na praça da vila' : 'em outro lugar da aventura';
      return { kind: 'answer', text: `Espera, ${char.name}: ${npc.short} não está aqui em ${s.place} — ${npc.pronoun} fica ${where}. Quer ir até lá falar com ${npc.pronoun === 'ela' ? 'ela' : 'ele'}, ou fazer outra coisa aqui?` };
    }
    const att = attitudeOf(room, npc.id);
    const helping = isBenignSocialSpeech(t);
    const seducing = /(seduz|charme|carisma|galante|flert)/.test(t);
    const bribe = /(suborn|pagar|\bouro\b|moedas?\b|gorjeta)/.test(t);
    const conditionalOffer = bribe && (/^\s*(se|caso)\b/.test(t)
      || /\b(se|caso)\b[^.!?]{0,50}\b(pago|dou|ofereço|ofereco)\b/.test(t));
    const hostileNote = att.score <= -2
      ? ` ${npc.short} já está ${attitudeLabel(att, npc.pronoun)} com o grupo depois das tentativas anteriores, então a conversa começa morro acima.`
      : '';
    const leads = helping ? [
      `${char.name} fala com ${npc.name} com sinceridade: só quer ajudar e acabar com o sofrimento de quem vive aqui, sem pedir nada em troca. ${npc.short} escuta em silêncio, medindo se aquilo é promessa de herói ou só palavra bonita.${hostileNote}`,
      `${char.name} insiste com calma diante de ${npc.name}: veio para ajudar, não para piorar as coisas. Desta vez o tom é outro — e ${npc.short} nota.${hostileNote}`,
    ] : seducing ? [
      room.adultMode
        ? `${char.name} encosta no balcão perto de ${npc.name}, caneca na mão, sorriso fácil e olhar demorado de adulto para adulto — flerte claro, sem encostar sem convite, tentando arrancar informações na sedução.${hostileNote}`
        : `${char.name} chega em ${npc.name} com todo o charme, sorriso fácil e olhar demorado, tentando arrancar informações na sedução.${hostileNote}`,
      `${char.name} tenta de novo o charme com ${npc.name}, agora com elogio e proximidade calculada. ${npc.short} percebe a intenção de longe.${hostileNote}`,
      `O galanteio de ${char.name} muda de estratégia diante de ${npc.name}: menos sorriso, mais promessa sussurrada.${hostileNote}`,
    ] : conditionalOffer ? [
      `${char.name} faz a oferta sem tirar moeda do bolso ainda: se ${npc.short} souber de algo útil e contar, aí sim paga ${coinOffer(t) ? coinOffer(t) + ' po' : 'o combinado'}; sem informação, sem pagamento — e ele vai embora de bolso fechado.${hostileNote}`,
    ] : bribe ? [
      `${char.name} ${s.id === 'taverna' ? 'desliza moedas pelo balcão em direção a' : 'oferece moedas a'} ${npc.name}, sem dizer uma palavra a mais que o necessário.${hostileNote}`,
      `${char.name} aumenta a oferta diante de ${npc.name}, e o brilho do ouro compete com a desconfiança d${npc.pronoun === 'ela' ? 'ela' : 'ele'}.${hostileNote}`,
    ] : spoken ? [
      `${char.name} fala com ${npc.name}: "${spoken.trim()}". ${npc.short} escuta, avaliando vocês.${hostileNote}`,
      `${char.name} volta a falar com ${npc.name}: "${spoken.trim()}". Desta vez, o tom é outro — e ${npc.short} nota.${hostileNote}`,
    ] : [
      campaignOf(room).id === DEFAULT_CAMPAIGN_ID
        ? `${char.name} puxa conversa com ${npc.name}, perguntando sobre os goblins e o que aconteceu na vila.${hostileNote}`
        : `${char.name} puxa conversa com ${npc.name}, perguntando o que está acontecendo em ${campaignOf(room).place}.${hostileNote}`,
      campaignOf(room).id === DEFAULT_CAMPAIGN_ID
        ? `${char.name} tenta outra abordagem com ${npc.name}: menos perguntas diretas, mais escuta sobre a vila e os ataques.${hostileNote}`
        : `${char.name} tenta outra abordagem com ${npc.name}: menos perguntas diretas, mais escuta sobre o lugar e o perigo.${hostileNote}`,
      `${char.name} se aproxima de ${npc.name} com calma renovada, oferecendo ajuda antes de pedir qualquer informação.${hostileNote}`,
    ];
    return { kind: 'test', test: makeTest('persuade', 'Persuasão', socialDc(room, npc.id, bribe ? 11 : 12),
      pickVariant(leads, att.attempts), char, { npcId: npc.id, npcName: npc.name }) };
  }
  if (spoken) {
    return { kind: 'narrate', advance: true,
      text: `${char.name} diz em voz alta: "${spoken.trim()}". Em ${s.place}, as palavras mudam o clima: ${npc.name} e o resto do grupo reagem na hora, e a conversa toma um rumo novo.` };
  }

  // 6) Viajar entre locais: cenas avançam pela história, sem botão.
  const moveVerb = /\b(ir|vamos|vou|seguir|seguimos|sigo|chegar|chego|entrar|entro|avançar|avancar|caminhar|andar|voltar|volto|retornar|partir|parto|sair|saio|subir|subo|descer|desço|atravessar|guiar|navegar|remar|continuar|prosseguir)\b/.test(t);
  // Seguir rastros/pegadas é teste de Sobrevivência (seção 8), não viagem.
  if (moveVerb && !/(rastro|pegada|farejar)/.test(t)) {
    const dest = (campaignOf(room).id === DEFAULT_CAMPAIGN_ID
      ? TRAVEL.find((x) => x.match.test(t) && x.stage !== story.stage)
        || (/(dungeon|esconderijo)/.test(t) && story.stage < 3 ? { stage: 3 } : null)
      // Outras campanhas: viagem só para a cena vizinha (seguinte ou
      // anterior) citada pelo nome/lugar — nada de pular da aldeia direto
      // para o rio nem de teleportar por palavra solta ("seiva", "mina").
      : (() => {
          const target = stagesOf(room).map((st, i) => ({ stage: i, words: (st.title + ' ' + st.place).toLowerCase().split(/[^a-zà-ÿ]+/).filter((w) => w.length > 4) }))
            .find((x) => x.stage !== story.stage && x.words.some((w) => t.includes(w)));
          return target ? { stage: story.stage + Math.sign(target.stage - story.stage) } : null;
        })());
    if (dest) {
      // Uma cena por vez: seguir um gancho/destino distante avança só para a
      // cena vizinha naquela direção — nunca teleporte da taverna ao trono.
      if (Math.abs(dest.stage - story.stage) > 1)
        dest = { stage: story.stage + Math.sign(dest.stage - story.stage) };
      if (dest.stage >= 4 && story.stage < 3 && !story.flags.knowsDungeon)
        return { kind: 'narrate', advance: true, text: `${char.name} quer ir direto ao esconderijo, mas vocês ainda não sabem onde ele fica. A floresta é grande e os goblins escondem bem os rastros: investigar na vila ou seguir pegadas na trilha pode revelar o caminho.` };
      const from = s;
      setStage(room, dest.stage);
      const now = stageOf(room);
      if (dest.stage === 2 && !story.flags.wolvesResolved && !story.flags.wolvesSeen) {
        story.flags.wolvesSeen = true; story.encounter = 'wolves';
        return { kind: 'narrate', advance: true, text: `Vocês deixam ${from.place} e entram na floresta. ${now.desc[0]} Então, rosnados: lobos famintos cercam o grupo entre as árvores. Vocês podem lutar, acalmá-los, se esconder ou recuar.` };
      }
      if (dest.stage === 3) story.encounter = 'goblin-guards';
      return { kind: 'narrate', advance: true, text: `${char.name} conduz o grupo de ${from.place} até ${now.place}. ${now.desc[0]}` };
    }
    if (/(continuar|seguir em frente|avançar|avancar|prosseguir)/.test(t) && story.stage < stagesOf(room).length - 1) {
      setStage(room, story.stage + 1);
      const now = stageOf(room);
      if (campaignOf(room).id === DEFAULT_CAMPAIGN_ID && now.id === 'floresta' && !story.flags.wolvesResolved) { story.flags.wolvesSeen = true; story.encounter = 'wolves'; }
      if (now.id === 'entrada') story.encounter = 'goblin-guards';
      return { kind: 'narrate', advance: true, text: `O grupo segue em frente e chega a ${now.place}. ${now.desc[0]}` };
    }
  }

  // 7) Encontro aguardando decisão: esconder, acalmar, recuar.
  if (story.encounter === 'wolves') {
    if (/(escond|furtiv|silêncio|silencio|passar sem)/.test(t))
      return { kind: 'test', test: makeTest('sneak-wolves', 'Furtividade', 13, `${char.name} prende a respiração e desliza entre as árvores, tentando passar pelos lobos sem virar jantar.`, char) };
    if (/(acalm|domar|amansar|alfa|alcateia|intimidade|tranquil|animal|natureza|calma|comida|carne|não viemos|nao viemos)/.test(t))
      return { kind: 'test', test: makeTest('calm-wolves', 'Lidar com Animais', 12, `${char.name} abaixa o corpo, mostra as mãos vazias e fala baixo com os lobos, do jeito que se fala com quem já foi família.`, char) };
    if (/(fug|recuar|voltar|correr)/.test(t)) {
      story.encounter = null; setStage(room, 1);
      return { kind: 'narrate', advance: true, text: `Vocês recuam devagar, sem dar as costas aos lobos, até a vila. ${STAGES[1].desc[0]} Os lobos continuam na floresta, famintos.` };
    }
  }
  if (story.encounter === 'goblin-guards') {
    if (/(escond|furtiv|silêncio|silencio|lateral|passar sem|mansinho)/.test(t))
      return { kind: 'test', test: makeTest('sneak-guards', 'Furtividade', 13, `${char.name} se mistura às sombras da encosta, contornando os sininhos de alarme e os guardas distraídos.`, char) };
    if (/(distra|barulho|pedra|fogo|isca)/.test(t))
      return { kind: 'test', test: makeTest('distract-guards', 'Enganação', 12, `${char.name} cria uma distração longe da porta — barulho, movimento, algo que goblin curioso não resiste a investigar.`, char) };
  }

  // Contar a própria história/mostrar marcas do passado é conversa social
  // (Persuasão) — "criado por lobos" não vira Lidar com Animais.
  if (/(conto|contar|mostro|mostrar|revelo).{0,70}(história|historia|origem|marcas|cicatriz|criado|criada|passado|infância|infancia|quem eu sou)/.test(t))
    return { kind: 'test', test: makeTest('persuade', 'Persuasão', socialDc(room, npc.id, 12),
      `${char.name} mostra as marcas e conta a própria história para ${npc.name}, sem enfeitar: de onde veio, o que perdeu e por que está aqui. A sala escuta em silêncio.`, char, { npcId: npc.id, npcName: npc.name }) };

  // 8) Perícias variadas, combinando com a ação escrita.
  const skillRules = [
    [/(rastro|pegada|seguir.*(trilha|pegadas|rastros|cheiro)|farejar|cheiro de)/, 'track', 'Sobrevivência', 12, 'se abaixa e lê o chão: pegadas, marcas e o caminho que elas contam'],
    [/(procur|investig|examin|revist|vasculh|armadilha|pista|procurar)/, 'search', 'Investigação', 12, 'examina o lugar de perto, procurando o que os outros olhos deixaram passar'],
    [/(percep|escut|ouvir|prestar atenção|prestar atencao|observ\w*|vigiar|olho ao redor|olhar ao redor)/, 'perceive', 'Percepção', 12, 'para, escuta e observa cada detalhe ao redor'],
    [/(\bmedicina\b|primeiros socorros|(?:trato|tratar|cuid\w*|aplic\w*|examin\w*|estabiliz\w*)\b[^.!?]{0,48}\b(?:ferimentos?|machucad\w*|doente|aliad\w*|companheir\w*|animal)\b|animal (?:doente|ferido))/, 'medicine', 'Medicina', 12, 'examina ferimentos e aplica os cuidados certos'],
    [/(rez|medit|oraç|orac|morto|espírito|espirito|myrkul|religião|religiao|sagrado|cemitério|cemiterio|deus|deusa|alma)/, 'religion', 'Religião', 12, 'fecha os olhos, respira fundo e busca orientação no sagrado'],
    [/(se esconder|escondido|furtiv|\bsilêncio\b|\bsilencio\b|sombra|mansinho|fininho|sem ser visto)/, 'sneak', 'Furtividade', 13, 'se mistura às sombras, controlando até a respiração'],
    [/(natureza|animal|planta|floresta|equilíbrio|equilibrio|terra|árvore|arvore|tronco|raízes|raizes|seiva|folhas)/, 'nature', 'Natureza', 12, 'lê os sinais vivos do lugar: cheiros, silêncios e o que a terra guarda'],
    [/(magia|feitiço|feitico|conjura|ritual|arcano|detectar magia)/, 'magic', 'Arcanismo', 13, 'reúne concentração e poder; o ar ao redor ganha cheiro de chuva e ozônio'],
    [/(história|historia|lenda|antigo|ruína|ruina)/, 'history', 'História', 12, 'puxa da memória lendas e fatos sobre este lugar'],
    [/(intuição|intuicao|ler.*(pessoa|expressão)|desconfiar|sentir.*mentira)/, 'insight', 'Intuição', 12, 'observa expressões e hesitações, procurando o que não foi dito'],
    [/(escal|subir|pular|salt|correr|empurr|arromb|forçar|forcar|quebr|levantar|nadar)/, 'athletics', 'Atletismo', 13, 'usa o corpo sem hesitar: músculos e coragem contra o obstáculo'],
    [/(equilibr|acrobac|cambalhota|desviar|esquivar)/, 'acrobatics', 'Acrobacia', 12, 'se move com leveza e precisão, quase dançando'],
    [/(roubar|furtar|bolso|fechadura|destrancar|prestidigitação|prestidigitacao|mão leve|mao leve)/, 'sleight', 'Prestidigitação', 13, 'deixa os dedos trabalharem rápido e discretos'],
    [/(cantar|tocar|dançar|dancar|apresentar|performance|contar história|contar historia)/, 'performance', 'Atuação', 12, 'solta a voz e a presença; todo mundo para para olhar'],
    [/(\bmedicina\b|primeiros socorros|(?:trato|tratar|cuid\w*|aplic\w*|examin\w*|estabiliz\w*)\b[^.!?]{0,48}\b(?:ferimentos?|machucad\w*|doente|aliad\w*|companheir\w*|animal)\b)/, 'medicine', 'Medicina', 12, 'examina ferimentos e aplica os cuidados certos'],
    [/(acalm.*animal|domar|montar|cavalo|lobo)/, 'animal', 'Lidar com Animais', 12, 'se aproxima devagar, respeitando o animal'],
  ];
  for (const [match, intent, skill, dc, verb] of skillRules) {
    if (match.test(t)) {
      if (intent === 'track' && story.stage < 2 && campaignOf(room).id === DEFAULT_CAMPAIGN_ID && /(rastro|pegada|trilha)/.test(t)) {
        setStage(room, 2);
        const now = stageOf(room);
        return { kind: 'test', test: makeTest(intent, skill, dc,
          `${char.name} sai de ${s.place} e entra na floresta seguindo os rastros: pegadas na lama, galhos quebrados e cheiro de fumaça velha em ${now.place}.`, char) };
      }
      return { kind: 'test', test: makeTest(intent, skill, dc, `${char.name} ${verb} em ${s.place}.`, char) };
    }
  }

  // 9) Descanso já foi resolvido no início (restResult). Comer/beber/
  // preparar sem descansar é pausa narrativa, sem curar PV do nada.
  if (/(comer|beber|preparar)/.test(t)) {
    return { kind: 'narrate', advance: true, text: `${char.name} faz uma pausa breve em ${s.place}: come, bebe água e se prepara com calma. Sem um descanso curto de verdade, PV e recursos continuam como estão.` };
  }
  // 10) Qualquer outra ação livre: o mundo reage, sem recusar e sem loop.
  const reactions = [
    `${char.name} põe a ideia em prática do próprio jeito, sem hesitar. A reação ao redor é imediata — ${npc.short} arregala os olhos, todo mundo se entreolha e a situação muda de um jeito que ninguém previu.`,
    `${char.name} tenta do seu jeito torto e divertido — e funciona: algo se move, alguém ri nervoso e uma oportunidade nova aparece.`,
    `Sem hesitar, ${char.name} age. O resultado não é o esperado, mas é real — e agora todos precisam lidar com a consequência.`,
  ];
  return { kind: 'narrate', advance: true, text: reactions[story.actions % reactions.length] };
}


function interpretAction(room, char, rawText) {
  const result = interpretActionInner(room, char, rawText);
  // Cena encenada pelo jogador entra na narração ANTES do teste: entrada,
  // postura, silêncio/olhares da sala e reação dos NPCs — nunca pular direto
  // para "puxa conversa... Teste de Persuasão".
  if (result?.kind === 'test' && result.test?.lead) {
    const npc = result.test.npcId ? npcById(result.test.npcId, room) : npcFor(room, String(rawText).toLowerCase());
    const staged = stagedSceneLead(room, char, rawText, npc);
    if (staged && !result.test.lead.includes(staged.slice(0, 40)))
      result.test.lead = `${staged} Só então, com a sala ainda reagindo, a tentativa começa: ${result.test.lead.charAt(0).toLowerCase() + result.test.lead.slice(1)}`;
  }
  return result;
}

function discoveryForStage(room, char, intent) {
  const story = ensureStory(room);
  const campDisc = campaignOf(room).discoveries;
  if (campDisc?.length) {
    const next = campDisc.find(([id]) => !story.discoveries.some((x) => x.id === id));
    if (!next) return null;
    return grantDiscovery(room, next[0], next[1], next[2]);
  }
  const byStage = [
    ['rumor-taverna', 'O rumor da taverna', 'os goblins atacam sempre ao entardecer e levam comida, ferramentas e o aprendiz Pipo'],
    ['recompensa', 'A recompensa do prefeito', '150 peças de ouro pelo resgate de Pipo e pelo fim dos ataques'],
    ['rastros-goblins', 'Rastros na floresta', 'pegadas e rodas de carroça levam a uma dungeon na encosta, a uma hora da vila'],
    ['entrada-lateral', 'A entrada lateral', 'há uma fresta na encosta que evita os guardas e os sininhos de alarme'],
    ['jaula-pipo', 'A jaula de Pipo', 'Pipo está vivo, preso perto dos barris roubados, e sabe que Rak guarda a chave'],
    ['medo-rak', 'O medo de Rak', 'Rak morre de medo de fogo e de ficar sozinho; os lacaios obedecem por medo, não lealdade'],
    ['carta-culto', 'A carta do símbolo', 'Rak recebia ordens de alguém com um símbolo de olho costurado'],
  ];
  const [id, name, detail] = byStage[clamp(story.stage, 0, byStage.length - 1)];
  return grantDiscovery(room, id, name, detail);
}
const capFirst = (x) => { const t = String(x || ''); return t.charAt(0).toUpperCase() + t.slice(1); };
function npcInfoText(room, char, npcName, how) {
  const story = ensureStory(room);
  if (campaignOf(room).id !== DEFAULT_CAMPAIGN_ID) {
    const camp = campaignOf(room);
    const def = (camp.npcDefs || []).find((n) => n.name === npcName)
      || (camp.npcDefs || []).find((n) => npcName && npcName.includes(n.short));
    const discovery = discoveryForStage(room, char, how);
    const xp = discovery ? ` ${awardXp(room, 25, 'informação importante')}` : '';
    const revelation = def?.info || `${capFirst(npcName)} conta o que sabe: ${camp.hook}`;
    return `${revelation}${discovery ? ` ${discoveryText(discovery)}` : ' Isso confirma o que o grupo já sabia e aponta o próximo passo.'}${xp}`;
  }
  story.flags.heardRumor = true; story.flags.knowsDungeon = true;
  const discovery = grantDiscovery(room, 'local-dungeon', 'O esconderijo dos goblins',
    'uma dungeon na encosta da floresta, seguindo a trilha depois da vila; o chefe Rak guarda o aprendiz e o medalhão');
  const xp = discovery ? ` ${awardXp(room, 25, 'informação importante')}` : '';
  const npc = NPCS.find((n) => n.name === npcName) || npcById('morador');
  const already = !discovery;
  const byNpcAlready = {
    tomas: `O prefeito Tomás confirma a recompensa de 150 peças de ouro, promete uma carta de recomendação da vila e pede, com os olhos marejados: "Tragam o menino de volta, por favor."`,
    bruna: `${npcName} segura as mãos de ${char.name}: "O Pipo é esperto, ele vai estar vivo. Diz pra ele que a mãe tá esperando com a forja acesa." Ela entrega uma ferramenta fina de ferreiro — pode abrir fechadura simples.`,
    rak: `Rak coça a barriga e negocia como gente grande: ele troca o medalhão por ouro e uma saída segura, mas os olhos dele não desgrudam da bolsa de vocês. "Rak esperto. Rak não briga se pagar bem." O medalhão continua no peito dele — por enquanto.`,
    pipo: `Pipo, ainda tremendo, conta o que ouviu da jaula: os guardas jogam dados no fim da tarde e o Rak guarda o medalhão no peito, morrendo de medo de fogo.`,
    elio: `${npcName} mostra pegadas frescas e avisa: "No fim da tarde os guardas jogam dados e relaxam. É a melhor hora de entrar."`,
  };
  const lines = already ? {
    intimidate: `${npcName} já tinha contado o esconderijo e agora só quer distância do grupo; entre dentes, ${npc.pronoun} acrescenta um detalhe novo: os guardas da dungeon jogam dados no fim da tarde e ficam descuidados.`,
    persuade: `${npcName} confirma o caminho da dungeon e, já mais à vontade, entrega um rumor fresco: Rak morre de medo de fogo e os lacaios obedecem a ele só por medo.`,
    deceive: `${npcName} repete o que já sabiam e, sem perceber, deixa escapar que há uma fresta lateral na encosta que evita os sininhos de alarme.`,
    crowd: `Alguém no fundo confirma o que já descobriram e acrescenta: no fim da tarde os guardas goblins ficam descuidados jogando dados.`,
  } : {
    intimidate: `${npcName} treme, levanta as mãos e cospe tudo de uma vez: "Tá bom, tá bom! Os goblins se escondem na dungeon da encosta, seguindo a trilha da floresta! O chefe Rak levou o aprendiz e um medalhão do cemitério! Não me machuca!"`,
    persuade: `${npcName} suspira e conta o que sabe: os goblins se escondem numa dungeon na encosta da floresta, seguindo a trilha depois da vila. O chefe Rak levou o aprendiz Pipo e um medalhão roubado do cemitério.`,
    deceive: `${npcName} cai na história e, querendo ajudar, entrega o segredo: a dungeon dos goblins fica na encosta da floresta, seguindo a trilha depois da vila, e o chefe Rak guarda o aprendiz e o medalhão.`,
    crowd: `Um velho caçador no fundo levanta a caneca: "Dungeon na encosta, seguindo a trilha da floresta! O chefe Rak levou o aprendiz e um medalhão do cemitério. Eu vi os rastros, podem cobrar de mim se for mentira!" A sala inteira confirma com murmúrios.`,
  };
  return `${(already && how === 'persuade' && byNpcAlready[npc.id]) || lines[how] || lines.persuade}${discovery ? ` ${discoveryText(discovery)}` : ''}${xp}`;
}
// Consequência do teste: sucesso avança de verdade; falha tem custo e saída.
function resolveTest(room, char, pt, roll, total, ok) {
  const story = ensureStory(room), s = stageOf(room);
  const crit = roll === 20 ? ' CRÍTICO! ' : roll === 1 ? ' Um tropeço memorável! ' : ' ';
  const head = `${char.name} rolou ${roll} ${pt.bonus >= 0 ? '+' : '−'} ${Math.abs(pt.bonus)} = ${total}, precisava de ${pt.dc}: ${ok ? 'SUCESSO!' : 'Não foi dessa vez.'}${crit}`;
  let body = '';
  if (ok) {
    switch (pt.intent) {
      case 'crowd-announce': {
        story.flags.crowdAttempts = (story.flags.crowdAttempts || 0) + 1;
        recordSocial(room, 'marta', 'anúncio público na taverna', true, -1);
        remember(room, `${char.name} anunciou para a taverna inteira e a multidão respondeu.`);
        body = npcInfoText(room, char, 'Marta, a taverneira', 'crowd')
          + (deadNpcById(room, 'marta')
            ? ' Ninguém olha para o pano que cobre o corpo da Marta; a vila inteira sabe o que aconteceu aqui — e também que vocês vão atrás dos goblins.'
            : ' Marta não gostou do escândalo na casa dela, mas agora a vila inteira sabe que vocês vão atrás dos goblins.');
        break;
      }
      case 'intimidate-npc':
        recordSocial(room, pt.npcId, 'intimidação', true, -1);
        remember(room, `${char.name} intimidou ${pt.npcName || 'um NPC'} e conseguiu informações à força.`);
        body = npcInfoText(room, char, pt.npcName || 'O morador', 'intimidate');
        break;
      case 'persuade': {
        recordSocial(room, pt.npcId, 'conversa/persuasão', true, 2);
        remember(room, `${char.name} conversou com ${pt.npcName || 'um NPC'} e ganhou a confiança d${npcById(pt.npcId, room).pronoun === 'ela' ? 'ela' : 'ele'}.`);
        const act = (pt.action || '').toLowerCase();
        const offered = coinOffer(act);
        let paidNote = '';
        if (offered > 0) {
          ensureCharacter(char); const paid = Math.min(offered, char.gold); char.gold -= paid;
          paidNote = ` As ${paid} po mudam de bolso (restam ${char.gold} po na ficha).`;
        }
        if (/(fugir comigo|casar comigo|casa comigo|namorar comigo)/.test(act))
          body = `${pt.npcName || 'A pessoa'} ri, surpresa e lisonjeada, mas balança a cabeça: a vida dela é aqui, e aventura nenhuma paga as contas do lugar. Fica o carinho, o respeito — e uma porta aberta para quando o grupo voltar.`;
        else if (/(abraço|abraco|abraçar|abracar)/.test(act))
          body = `O abraço é recebido com um tapinha nas costas e um sorriso de verdade. ${pt.npcName || 'A pessoa'} agradece a gentileza — em tempos de medo, carinho também é coragem.`;
        else body = npcInfoText(room, char, pt.npcName || 'O morador', 'persuade');
        body += paidNote;
        break;
      }
      case 'deceive': {
        recordSocial(room, pt.npcId, 'enganação', true, -1);
        if (/(mapa falso|golpe do mapa|vender.*mapa)/.test((pt.action || '').toLowerCase()) && story.flags.mapScamDone) {
          body = `O mercador olha o mapa, olha para ${char.name} e ri sem humor: "De novo? Eu já caí nessa uma vez." Nenhuma moeda muda de bolso — e a reputação do grupo paga a conta.`;
        } else if (/(mapa falso|golpe do mapa|vender.*mapa)/.test((pt.action || '').toLowerCase())) { ensureCharacter(char); char.gold += 15; story.flags.mapScamDone = true;
          body = `${pt.npcName || 'O mercador'} examina o mapa, coça a barba e paga 15 peças de ouro, já sonhando com o tesouro. ${char.name} sai de fininho antes que ele perceba — golpe limpo (+15 po na ficha, agora ${char.gold} po), e a reputação na vila é que pague a conta se ele voltar.`; }
        else if (['disfarce', 'imitacao'].includes(pt.npcId))
          body = `Cola perfeitamente: ninguém estranha nada em ${s.place}, e ${char.name} ganha a vantagem do momento — passar despercebido, atrair quem queria ou ouvir o que não era para os seus ouvidos.`;
        else body = npcInfoText(room, char, pt.npcName || 'O morador', 'deceive');
        break;
      }
      case 'creative-attack': {
        const critHit = roll === 20;
        const dmg = d(6) + (critHit ? d(6) : 0) + Math.max(0, attrMod(char.attrs.FOR));
        const tier = outcomeTier(roll, total, pt.dc, { attack: true });
        const fakeGoblin = { name: 'o goblin', hp: Math.max(0, 7 - dmg), maxHp: 7, conditions: [] };
        const gore = goreDescription({ attacker: char, target: fakeGoblin, attackName: 'Ataque criativo', actionText: pt.action || '', dmg, before: 7, tier, killed: fakeGoblin.hp <= 0, againstEnemy: true });
        remember(room, `${char.name} acertou um golpe criativo num goblin (${dmg} de dano, ${tier.label}) e virou lenda na mesa.`);
        body = `${gore} São ${dmg} de dano${critHit ? ' com os dados dobrados do crítico' : ''} e toda a dignidade perdida: o goblin solta um guincho agudo, larga a arma e os outros hesitam entre rir e fugir — vocês ganharam a vantagem do momento.`;
        break;
      }
      case 'sneak-wolves':
        story.encounter = null; story.flags.wolvesResolved = true;
        body = `${char.name} guia o grupo entre as árvores, um passo de cada vez. Os lobos farejam o ar onde vocês estavam e voltam a caçar longe dali. A trilha dos goblins continua.`;
        break;
      case 'rescue-pipo': {
        story.flags.prisonerFree = true;
        const disc = grantDiscovery(room, 'pipo-livre', 'Pipo libertado', 'o aprendiz está livre e conta que Rak guarda o medalhão e tem medo de fogo');
        body = `A fechadura cede com um clique seco e Pipo sai da jaula tremendo, abraçando ${char.name}: "Você veio! O Rak tá com o medalhão e morre de medo de fogo!"${disc ? ` ${discoveryText(disc)} ${awardXp(room, 25, 'resgate importante')}` : ''}`;
        break;
      }
      case 'scare-wolves':
        story.encounter = null; story.flags.wolvesResolved = true;
        body = `O grito ecoa pela floresta e os lobos quebram: o maior abaixa a cabeça, vira o rabo e some entre as árvores, os outros atrás. A trilha fica livre — os lobos estavam famintos porque os goblins espantaram a caça daqui.`;
        break;
      case 'scare-goblins':
        body = `Os goblins recuam apavorados, tropeçando uns nos outros, e abrem caminho em ${s.place}. Medo, ali, vale mais que espada.`;
        break;
      case 'calm-wolves': {
        story.encounter = null; story.flags.wolvesResolved = true;
        const alfaWin = /(alfa|chefe da alcateia|intimidade|domar)/.test((pt.action || '').toLowerCase());
        body = alfaWin
          ? `Os lobos reconhecem o alfa: o maior abaixa a cabeça, orelhas para trás, e deita na lama diante de ${char.name}; os outros imitam, tranquilos, liberando a trilha. Nenhum grito, nenhuma luta — só respeito de alcateia. Eles estavam famintos porque os goblins espantaram a caça daqui.`
          : `Os lobos abaixam as orelhas. O maior cheira a mão de ${char.name} e deita na lama, liberando a trilha. Eles não eram aliados dos goblins: estavam famintos porque os goblins espantaram a caça.`;
        break;
      }
      case 'sneak-guards': case 'distract-guards': {
        story.encounter = null;
        if (campaignOf(room).id !== DEFAULT_CAMPAIGN_ID) {
          body = `${char.name} passa despercebido em ${s.place} e abre caminho para o grupo seguir em frente.`;
          break;
        }
        setStage(room, 4);
        body = pt.intent === 'sneak-guards'
          ? `Um a um, vocês deslizam pela lateral e entram na dungeon sem tocar um sininho sequer. ${STAGES[4].desc[0]}`
          : `Os guardas correm para investigar a distração, discutindo quem vai primeiro. Vocês entram na dungeon nas costas deles. ${STAGES[4].desc[0]}`;
        break;
      }
      case 'sneak': {
        body = `${char.name} atravessa ${s.place} sem fazer um som e, do novo ângulo, enxerga o caminho livre.`;
        if (campaignOf(room).id === DEFAULT_CAMPAIGN_ID && story.stage === 3) { setStage(room, 4); body += ` Vocês entram na dungeon. ${STAGES[4].desc[0]}`; }
        else if (campaignOf(room).id === DEFAULT_CAMPAIGN_ID && story.stage === 4 && /(chefe|trono|rak|porta do chefe)/.test(pt.action || '')) { setStage(room, 5); body += ` Vocês chegam à sala do chefe. ${STAGES[5].desc[0]}`; }
        break;
      }
      case 'search': case 'perceive': case 'track': case 'nature': case 'history':
      case 'insight': case 'magic': case 'religion': case 'performance': case 'medicine': {
        const discovery = discoveryForStage(room, char, pt.intent);
        if (story.stage <= 1) story.flags.heardRumor = true;
        if (story.stage >= 2) story.flags.knowsDungeon = true;
        body = discovery
          ? `${char.name} encontra o que procurava. ${discoveryText(discovery)} ${awardXp(room, 25, 'descoberta importante')}`
          : `${char.name} confirma o que o grupo já sabia e ainda nota um detalhe útil para o próximo passo em ${s.place}.`;
        if (pt.intent === 'track' && story.stage === 2 && campaignOf(room).id === DEFAULT_CAMPAIGN_ID) {
          setStage(room, 3); story.encounter = 'goblin-guards';
          body += ` Os rastros terminam na encosta: ${STAGES[3].desc[0]}`;
        } else if (campaignOf(room).id === DEFAULT_CAMPAIGN_ID && story.stage === 2 && !story.flags.wolvesSeen) {
          story.flags.wolvesSeen = true; story.encounter = 'wolves';
          body += ' Nesse instante, rosnados entre as árvores: lobos famintos cercam o grupo. Lutar, acalmar, se esconder ou recuar — decidam.';
        }
        break;
      }
      case 'arm-wrestle':
        body = `O braço do oponente bate na mesa com um baque seco e a roda explode em gritos. ${char.name} vence a queda de braço, ganha a cerveja apostada e um respeito novo na sala.`;
        break;
      case 'break-object':
        recordSocial(room, 'marta', 'quebrou móvel da casa', false, -1);
        body = `CRACK! O golpe parte o alvo ao meio e a sala inteira faz "oooh". Impressionante — mas quem é dono do lugar já vem cobrando o estrago, de mão estendida e cara feia.`;
        break;
      case 'train':
        char.nextTestBonus = Math.max(char.nextTestBonus || 0, 1);
        body = `O treino rende: corpo quente, técnica afiada e confiança nova. ${char.name} ganha +1 no próximo teste, fruto da disciplina.`;
        break;
      case 'magic-cast':
        body = `A magia responde: o efeito se forma exatamente como ${char.name} queria em ${s.place}, e quem viu não esquece tão cedo. Poder de verdade, usado com intenção clara.`;
        break;
      case 'adopt-pet': {
        const actionText = String(pt.action || '');
        const petName = actionText.match(/nome de\s+([A-ZÀ-Þ][a-zà-ÿ]+)/)?.[1]
          || actionText.match(/chamad[oa] de\s+([A-ZÀ-Þ][a-zà-ÿ]+)/)?.[1] || 'Companheiro';
        const species = PET_CATALOG.find((sp) => actionText.toLowerCase().includes(sp.name.toLowerCase())
          || actionText.toLowerCase().includes(sp.id.replace('-', ' '))) || petSpecies('cachorro');
        if (derivedPet(char)) {
          body = `${char.name} já tem ${derivedPet(char).icon} ${derivedPet(char).name} como pet. Para trocar de companheiro, use a ficha (aba Personagens → pet → trocar/remover) — assim ninguém perde o amigo sem querer.`;
        } else {
          char.pet = { speciesId: species.id, name: petName, photo: '', photoFocus: { x: 50, y: 35 },
            hp: petStatsFor(species, char.level).maxHp, specialUsed: false, conditions: [], levelSeen: char.level };
          remember(room, `${char.name} adotou ${species.name} chamado ${petName}, que agora acompanha o grupo como pet de verdade (ficha, PV e habilidades).`);
          body = `O animal cheira a mão de ${char.name} e decide: é da família agora. ${species.icon} ${petName} (${species.name}, nível ${char.level}) entra na ficha como pet de verdade — PV próprios, habilidades por nível e foto editável na aba Personagens. ${species.reaction}`;
        }
        break;
      }
      case 'mine': {
        ensureCharacter(char); const found = 5 + d(10); char.gold += found;
        body = `A picareta acerta o veio e lascas brilhantes caem no chão: cristais e minério que valem ${found} po. ${char.name} guarda tudo na mochila (agora ${char.gold} po).`;
        break;
      }
      case 'accuse':
        body = `A acusação cola: murmúrios viram certeza na boca do povo, e agora todo mundo olha o acusado de rabo de olho. Verdade ou não, ${char.name} plantou a dúvida — e dúvida, em vila pequena, é arma.`;
        break;
      case 'trap':
        body = `A armadilha fica pronta e invisível em ${s.place}. Quem passar por ali sem cuidado vai ter uma surpresa — e o grupo, a vantagem de escolher a hora do bote.`;
        break;
      case 'craft':
        body = `Funciona: o trabalho de ${char.name} dá resultado em ${s.place}, e quem está por perto nota a diferença na hora. Um problema a menos — e talvez uma pista nova no processo.`;
        break;
      case 'endure':
        body = `O corpo de ${char.name} aguenta firme: gosto horrível, careta lendária, mas nenhuma consequência pior. E fica a certeza prática sobre o que foi provado em ${s.place}.`;
        break;
      case 'rescue-prisoner': {
        const disc = grantDiscovery(room, 'prisioneiro-livre-' + campaignOf(room).id, 'Prisioneiro libertado', 'quem estava preso agora deve a liberdade ao grupo e conta o que viu por dentro');
        body = `As amarras cedem e o prisioneiro sai tremendo, agarrando o braço de ${char.name}: "Você não sabe o que eles fazem aqui dentro..."${disc ? ` ${discoveryText(disc)} ${awardXp(room, 25, 'resgate importante')}` : ''}`;
        break;
      }
      case 'sleight': {
        body = /(bolsa|moeda|bolso|carteira)/.test(pt.action || '')
          ? (() => { ensureCharacter(char); char.gold += 12; return `Dedos leves, cara inocente: ${char.name} sai com a bolsa de moedas (12 peças de ouro, agora ${char.gold} po na ficha) e o dono nem percebeu. Se ele notar depois, a vila inteira vai ouvir falar.`; })()
          : `${char.name} faz a mão leve parecer mágica: ninguém viu nada, e o que era difícil ficou fácil em ${s.place}.`;
        break;
      }
      case 'athletics': case 'acrobatics': case 'animal': {
        body = `${char.name} vence o desafio com estilo e abre caminho em ${s.place}.`;
        if (campaignOf(room).id === DEFAULT_CAMPAIGN_ID && story.stage === 3) { setStage(room, 4); body += ` Vocês entram na dungeon. ${STAGES[4].desc[0]}`; }
        break;
      }
      default:
        body = `A ação de ${char.name} funciona: "${pt.action || ''}". A cena muda a favor do grupo em ${s.place}, e ${npcFor(room, '').name} reage na hora ao que aconteceu.`;
    }
  } else {
    const npcName = pt.npcName || 'O morador';
    const npc = npcById(pt.npcId, room);
    const attBefore = pt.npcId ? attitudeOf(room, pt.npcId) : { attempts: 0, failures: 0, score: 0 };
    const attemptIdx = attBefore.attempts;
    const ela = npc.pronoun === 'ela';
    if (pt.intent === 'crowd-announce') {
      story.flags.crowdAttempts = (story.flags.crowdAttempts || 0) + 1;
      recordSocial(room, 'marta', 'anúncio público na taverna', false, -1);
    } else if (['intimidate-npc', 'persuade', 'deceive'].includes(pt.intent) && !['disfarce', 'imitacao'].includes(pt.npcId)) {
      recordSocial(room, pt.npcId, pt.intent === 'intimidate-npc' ? 'intimidação' : pt.intent === 'persuade' ? 'conversa/persuasão' : 'enganação',
        false, pt.intent === 'persuade' ? -1 : -2);
    }
    const attNow = pt.npcId ? attitudeOf(room, pt.npcId) : attBefore;
    const harder = ['intimidate-npc', 'persuade', 'deceive'].includes(pt.intent) && !['disfarce', 'imitacao'].includes(pt.npcId)
      ? ` ${npc.short} está ${attitudeLabel(attNow, npc.pronoun)} com o grupo agora; insistir com ${ela ? 'ela' : 'ele'} ficou mais difícil. Outros caminhos: ${campaignOf(room).id === DEFAULT_CAMPAIGN_ID ? 'outro NPC, ajudar a vila, oferecer ouro ou seguir os rastros na floresta' : 'outra pessoa do lugar, ajudar quem precisa, oferecer ouro ou investigar o lugar por conta própria'}.`
      : '';
    const fails = {
      'crowd-announce': deadNpcById(room, 'marta') ? [
        `O salão inteiro fica em silêncio. Ninguém responde; só o crepitar da lareira, o choro do ajudante atrás do balcão e o pano sobre o corpo da Marta. Um bêbado ri sozinho, nervoso, e o tempo passa.`,
        `Desta vez a sala reage pior: vaias baixas, alguém grita "assassino!" e uma mulher chora chamando pela Marta. No canto, um velho caçador faz sinal discreto com a cabeça para a porta dos fundos — talvez ele fale longe da multidão.`,
        `O anúncio vira espetáculo de luto e medo: metade da taverna se levanta para ir embora, o ajudante foge para a cozinha e o prefeito Tomás, que acabava de entrar, viu o corpo e ouviu tudo — ele pode ser o caminho agora, ou o caçador Élio, lá fora.`,
      ] : [
        `O salão inteiro fica em silêncio. Ninguém responde; só o crepitar da lareira e Marta, de braços cruzados atrás do balcão: "Aqui dentro quem grita sou eu." Um bêbado ri sozinho e o tempo passa — lá fora, o entardecer se aproxima, hora em que os goblins atacam.`,
        `Desta vez a sala reage pior: vaias baixas, alguém grita "sentem e bebam!" e Marta ameaça cobrar o dobro de vocês. Mas, no canto, um velho caçador faz sinal discreto com a cabeça para a porta dos fundos — talvez ele fale longe da multidão.`,
        `O anúncio vira espetáculo: metade da taverna ri, a outra metade se levanta para ir embora. Marta expulsa o grupo do balcão e o prefeito Tomás, que acabava de entrar, ouviu tudo — ele pode ser o caminho agora, ou o caçador Élio, lá fora.`,
      ],
      'intimidate-npc': [
        `${npcName} grita por ajuda e se solta, tremendo de raiva: "Guardas! Socorro!" Todo mundo ao redor olha feio para ${char.name}.${harder}`,
        `${capFirst(npc.short)} não cede: empurra ${char.name} de volta e aponta a porta. "Na minha frente, não." Dois moradores se levantam das mesas, e a conversa acabou por hoje.${harder}`,
        `A ameaça volta contra o grupo: ${npc.short} chama os guardas pelo nome e a sala inteira se fecha. Se insistirem aqui, vão dormir na rua — melhor mudar de pessoa ou de método.${harder}`,
      ],
      persuade: [
        `${capFirst(npcName)} cruza os braços: "Não sei de nada, não." Mas o olhar d${ela ? 'ela' : 'ele'} foge para ${campaignOf(room).id === DEFAULT_CAMPAIGN_ID ? 'a floresta' : 'o perigo lá fora'} — ${npc.pronoun} sabe, só não confia ainda.${harder}`,
        `${capFirst(npc.short)} muda de assunto e volta ao trabalho, ${ela ? 'seca' : 'seco'} e breve: "Já disse o que sabia." A porta da conversa com ${ela ? 'ela' : 'ele'} se fechou por enquanto; um favor a quem precisa ou outra pessoa pode reabrir o caminho.${harder}`,
        campaignOf(room).id === DEFAULT_CAMPAIGN_ID
          ? `${capFirst(npc.short)} perde a paciência de vez: "Vocês de novo?" ${ela ? 'Ela' : 'Ele'} vira as costas e atende outro cliente. Insistir aqui só piora; o caçador, o prefeito ou a própria floresta chamam.${harder}`
          : `${capFirst(npc.short)} perde a paciência de vez: "Vocês de novo?" ${ela ? 'Ela' : 'Ele'} vira as costas e encerra a conversa. Insistir aqui só piora; outra pessoa, um favor ou investigar por conta própria chamam.${harder}`,
      ],
      deceive: ['disfarce', 'imitacao'].includes(pt.npcId) ? [
        `Não cola: alguém estranha, aponta e o disfarce/imitação de ${char.name} desmorona em ${s.place}. Nada perdido para sempre — mas agora estão de olho.`,
      ] : [
        `${capFirst(npcName)} estreita os olhos: "Essa história tá mal contada..." A mentira não cola, mas ${npc.pronoun} também não chama os guardas.${harder}`,
        `${capFirst(npc.short)} ri sem humor: "Inventa outra." Agora ${npc.pronoun} desconfia de tudo que o grupo disser.${harder}`,
      ],
      'creative-attack': [`O goblin pula para trás no último instante e o golpe acerta o ar! Ele mostra a língua e corre em círculos, rindo — mas agora está de olho em ${char.name}. O próximo golpe pode ser o definitivo.`],
      'sneak-wolves': [`Um galho estala e os lobos rosnam, mostrando os dentes. O grupo congela: ainda dá para lutar, acalmar ou recuar, mas passar escondido, agora, não.`],
      'scare-wolves': [`Os lobos abaixam as orelhas, mas a fome fala mais alto: eles avançam um passo, rosnando, sem liberar a trilha. Ainda dá para lutar, acalmar com comida ou recuar.`],
      'scare-goblins': [`Os goblins se assustam por um segundo, mas riem nervosos e levantam as cimitarras: grito sozinho não resolve aqui.`],
      'calm-wolves': [`Os lobos recuam um passo, famintos demais para confiar. ${char.name} entende: sem comida ou força, eles não vão liberar a trilha.`],
      'sneak-guards': [`Um sininho de alarme tilinta e os guardas levantam as cabeças: "Quem tá aí?!" Vocês ainda não foram vistos de verdade, mas a entrada ficou vigiada. Distração ou luta, então.`],
      'distract-guards': [`Os guardas olham para a distração, dão de ombros e voltam aos dados. Goblin preguiçoso é difícil de distrair — tentem se esconder ou partir para cima.`],
      search: [
        `O lugar guarda seus segredos por enquanto. Mas ${char.name} nota onde NÃO procurar — outro personagem, ou outro método, pode revelar a informação.`,
        `Nada de novo desta vez, e o tempo anda: sombras mais longas, menos luz. Um olhar diferente ou uma pergunta a quem vive aqui pode destravar o que a busca não achou.`,
      ],
      track: [
        `Os rastros somem onde o riacho cruza a trilha: a água apagou as pegadas e ${char.name} perde o fio bem onde os goblins dobraram para a encosta. O tempo cobra: o sol desce, e voltar à vila ou pedir ajuda ao caçador Élio vira a escolha — insistir no escuro é pedir para cair numa armadilha de sininhos.`,
        `Uma trilha falsa de rodas de carroça leva ${char.name} a uma clareira vazia, com ossos de galinha e um ninho de vespas derrubado: os goblins plantaram o desvio de propósito. O grupo perdeu uma hora e agora sabe que eles esperam perseguidores — o caminho verdadeiro ficou para trás, perto do riacho.`,
        `A lama guarda pegadas demais — lobos, javali, gente da vila — e ${char.name} segue o rastro errado até uma toca de texugo, que defende a casa com unhas e mau humor. Ninguém se fere sério, mas o cheiro de fumaça velha que marcava a trilha dos goblins se perdeu; outro método (caçador, magia, esperar o entardecer) vai ter que resolver.`,
      ],
      trap: [`Um nó escapa, a corda afrouxa e a armadilha desmonta na cara de ${char.name}. Dá para tentar de novo com mais calma — ou mudar o plano antes que alguém passe por aqui.`],
      craft: [`Não pega, não acende, não conserta: o trabalho de ${char.name} empaca em ${s.place}. Falta ferramenta, material ou jeito — outra abordagem pode destravar.`],
      endure: [`O estômago de ${char.name} revira na hora: gosto de ferrugem e arrependimento. Sem dano grave, mas fica o aviso — aquilo não estava bom para beber/comer, e o corpo cobra o preço em enjoo.`],
      'rescue-prisoner': [`A fechadura não cede e o barulho quase entrega ${char.name}. O prisioneiro sussurra: "A chave... eles guardam a chave." Outro caminho: chave, distração ou força.`],
      generic: [
        `Não sai como ${char.name} esperava, e a situação muda em ${s.place}: o tempo passa, gente nova entra em cena e o caminho óbvio se fecha. Mas o erro revela outra rota — o grupo pode tentar de outro jeito.`,
        `A tentativa de ${char.name} complica as coisas de um jeito novo em ${s.place}. Nada volta ao ponto de partida: agora há uma consequência para lidar e uma oportunidade escondida nela.`,
      ],
    };
    const variants = fails[pt.intent] || fails.generic;
    body = pickVariant(variants, attemptIdx + (story.flags.crowdAttempts || 0));
    remember(room, `${char.name} falhou numa tentativa (${pt.skill}) em ${s.place}; a situação mudou e o grupo precisa de outra abordagem.`);
  }
  const scaled = applyTestOutcome(room, char, pt, roll, total, ok);
  return `${head}${body}${scaled.text ? ` ${scaled.text}` : ''}`;
}


// ---------- Salas + biblioteca persistente de personagens (JSON) ----------
// TODAS as fichas (Daichi, Destruidor, Vayl e novos criados) vivem na
// biblioteca do servidor (characters.json): nível, XP, PV, foto e edições
// ficam salvos mesmo se o jogador sair, não entrar na sessão ou a sala
// reiniciar. Ao voltar — nesta sala ou numa sala nova — ele retoma a mesma
// ficha de onde parou. Limite honesto: na hospedagem gratuita o disco pode
// ser apagado num reinício/redeploy; por isso o anfitrião pode exportar as
// fichas em JSON (backup) e importar de volta na aba Personagens.
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'rooms.json');
const LIBRARY_FILE = path.join(DATA_DIR, 'characters.json');
const clone = (o) => JSON.parse(JSON.stringify(o));
let rooms = {};
try { rooms = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { rooms = {}; }
let characterLibrary = {};
try { characterLibrary = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8'))?.characters || {}; } catch { characterLibrary = {}; }
for (const c of Object.values(seedCharacters())) characterLibrary[c.id] ??= { ...c, ownerId: null, ownerName: null, savedAt: 0 };
for (const r of Object.values(rooms)) { r.adultMode = !!r.adultMode; ensureStory(r); normalizePhotos(r); for (const c of Object.values(r.characters || {})) ensureCharacter(c); r.clients = new Set(); for (const p of Object.values(r.players)) p.connected = false; }
// Salas antigas (antes da biblioteca) doam suas fichas com progresso para ela.
for (const r of Object.values(rooms)) for (const c of Object.values(r.characters || {})) {
  const lib = characterLibrary[c.id];
  if (!lib || (c.savedAt || 0) > (lib.savedAt || 0)
    || c.level > lib.level || (c.level === lib.level && (c.xp || 0) > (lib.xp || 0)))
    characterLibrary[c.id] = libraryCopy(c, r);
}
for (const c of Object.values(characterLibrary)) { ensureCharacter(c); c.ownerId = null; }
// ---------- Contas e senha por ficha (só hash, nunca senha pura) ----------
// Senha: 6 a 64 caracteres do teclado ABNT2 — letras (com acento e ç),
// números e símbolos (@ # $ % & * ! ? etc.), sem espaços. Senhas antigas
// de 8 dígitos continuam valendo. Guardamos
// apenas SHA-256 com sal "mesa-rpg:<id>:" — a senha em texto puro não existe
// no código, no log nem na interface. Fichas importadas/criadas ganham conta
// (nome de jogador + senha) salva junto em accounts.json, também só com hash.
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const sheetHash = (id, pin) => crypto.createHash('sha256').update(`mesa-rpg:${id}:${pin}`).digest('hex');
// Hashes iniciais das fichas do grupo (definidos pelo anfitrião). As variáveis
// de ambiente permitem trocar os hashes sem tocar no código (e os testes
// usam hashes próprios, sem nenhuma senha real).
const SEED_SHEET_HASHES = {
  daichi: process.env.SHEET_PASSWORD_HASH_DAICHI || '6afae43fbe3291091274672d1f17cd36eee3bb7320b3cfb9bdb8350048271a74',
  destruidor: process.env.SHEET_PASSWORD_HASH_DESTRUIDOR || 'e998566af417d27e339f51c893f566cf99d1fae7217f944614c83b413c9f85d9',
  vayl: process.env.SHEET_PASSWORD_HASH_VAYL || '80cd4bf85c3cf80742e621ebbd73a736c17c8d0937ec946d002af07fe7ea40a2',
};
// Donos conhecidos das fichas antigas do grupo: a senha sozinha NÃO vincula
// a ficha a qualquer nome (senhas iguais entre jogadores colidiam e quem
// entrava caía na ficha de outro). Vincular exige nome correspondente +
// confirmação explícita mostrando de quem é a ficha.
const SEED_SHEET_OWNERS = {
  daichi: ['gabriel', 'camps', 'c4mpsg', 'daichi'],
  destruidor: ['druida', 'mortalidade', 'odestruidordeeons', 'destruidor'],
  vayl: ['leo', 'leoyamanaka121', 'vayl'],
};
let sheetAccounts = {}; // characterId -> { playerName, passwordHash, saltId, createdAt }
try { sheetAccounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'))?.accounts || {}; } catch { sheetAccounts = {}; }
if (!sheetAccounts || typeof sheetAccounts !== 'object' || Array.isArray(sheetAccounts)) sheetAccounts = {};
function writeAccounts() {
  try { fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify({ app: 'mesa-rpg-multiplayer', version: 1, accounts: sheetAccounts }, null, 2)); }
  catch (e) { console.error('save contas falhou', e.message); }
}
const normalizePlayerName = (name) => String(name || '').trim().toLowerCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
const validPassword = (pw) => typeof pw === 'string' && pw.length >= 6 && pw.length <= 64
  && !/[\s\u0000-\u001f\u007f]/.test(pw);
const PASSWORD_HINT = 'Crie uma senha de 6 a 64 caracteres: pode usar letras (com acento e ç), números e símbolos do teclado (@ # $ % & * ! ? etc.), sem espaços. Senhas antigas de 8 dígitos continuam valendo para entrar.';
// Nome de login é único: conta existente, dono conhecido de ficha antiga
// ou dono salvo na biblioteca bloqueiam o cadastro com esse nome.
function playerNameTaken(playerName) {
  if (accountEntries(playerName).length) return true;
  const norm = normalizePlayerName(playerName);
  if (Object.values(SEED_SHEET_OWNERS).some((aliases) => aliases.includes(norm))) return true;
  return Object.values(characterLibrary).some((c) => c.ownerName
    && normalizePlayerName(c.ownerName) === norm);
}
function suggestPlayerName(playerName) {
  const base = String(playerName || 'jogador').trim().slice(0, 32);
  for (const candidate of [`${base}2`, `${base}_rpg`, `${base}2026`, `${base}_mesa`, `${base}7`])
    if (!playerNameTaken(candidate)) return candidate;
  return `${base}${crypto.randomInt(100, 1000)}`;
}
function passwordRecordFor(charId) {
  const acc = sheetAccounts[charId];
  if (acc?.passwordHash) return acc;
  if (SEED_SHEET_HASHES[charId]) return { playerName: null, passwordHash: SEED_SHEET_HASHES[charId], saltId: charId };
  return null;
}
function accountByPlayerName(playerName) {
  const norm = normalizePlayerName(playerName);
  return Object.entries(sheetAccounts).find(([id, a]) => !id.startsWith('account:')
    && a.playerName && normalizePlayerName(a.playerName) === norm) || null;
}
// Uma conta (nome + senha) pode ter VÁRIAS fichas: cada ficha guarda seu
// registro com o mesmo nome de jogador. Se a última ficha for apagada,
// fica um registro só da conta (account:<nome>) para o login não sumir.
function accountEntries(playerName) {
  const norm = normalizePlayerName(playerName);
  if (!norm) return [];
  return Object.entries(sheetAccounts).filter(([, a]) => a.playerName
    && normalizePlayerName(a.playerName) === norm);
}
function accountSheetEntries(playerName) {
  return accountEntries(playerName).filter(([id, record]) => !id.startsWith('account:')
    && characterLibrary[id] && bindingIsValid(id, record));
}
function accountSheetSummaries(playerName) {
  return accountSheetEntries(playerName).map(([id]) => {
    const c = characterLibrary[id];
    return { id, name: c.name, species: c.species || '', cls: c.cls || '',
      subclass: c.subclass || '', level: c.level || 1, xp: c.xp || 0,
      petName: c.pet?.name || null, petSpecies: c.pet?.speciesName || null,
      savedAt: c.savedAt || 0 };
  }).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}
function verifyAccountPassword(playerName, pin, origin) {
  const given = String(pin || '');
  if (!given || given.length > 128) return { ok: false, error: 'Digite a senha da sua conta.' };
  const entries = accountEntries(playerName);
  if (!entries.length) return { ok: false, error: 'Nome ou senha não conferem. Se você já tem ficha salva, confira o nome de jogador e a senha; se é novo, use “Criar personagem” ou “Importar ficha”.' };
  const key = `${origin || 'local'}:login:${normalizePlayerName(playerName)}`;
  const now = Date.now(); const att = passwordAttempts.get(key);
  if (att && att.until > now)
    return { ok: false, error: `Muitas tentativas de senha. Aguarde ${Math.ceil((att.until - now) / 60000)} minuto(s) e tente de novo.` };
  const ok = entries.some(([id, record]) => record.passwordHash
    && crypto.timingSafeEqual(Buffer.from(sheetHash(record.saltId || id, given)), Buffer.from(record.passwordHash)));
  if (ok) { passwordAttempts.delete(key); return { ok: true, entries }; }
  const fails = (att && now - att.first < 600000 ? att.fails : 0) + 1;
  passwordAttempts.set(key, { fails, first: att && now - att.first < 600000 ? att.first : now,
    until: fails >= 5 ? now + 600000 : 0 });
  return { ok: false, error: fails >= 5
    ? 'Nome ou senha não conferem. Muitas tentativas: aguarde 10 minutos.'
    : 'Nome ou senha não conferem. Confira o nome de jogador e a senha da sua conta.' };
}
function deleteOwnSheet(playerName, pin, charId, confirmName, origin) {
  const check = verifyAccountPassword(playerName, pin, origin);
  if (!check.ok) return check;
  const owned = accountSheetEntries(playerName).some(([id]) => id === charId);
  if (!owned || !characterLibrary[charId])
    return { ok: false, error: 'Essa ficha não pertence à sua conta (ou já foi apagada).' };
  const sheet = characterLibrary[charId];
  if (String(confirmName || '').trim().toLowerCase() !== String(sheet.name || '').trim().toLowerCase())
    return { ok: false, error: `Para apagar, digite o nome exato do personagem: ${sheet.name}.` };
  const playing = Object.values(rooms).some((r) => Object.values(r.players || {})
    .some((pl) => pl.charId === charId && pl.connected));
  if (playing) return { ok: false, error: `${sheet.name} está jogando numa sala agora. Saia da sala primeiro para apagar a ficha.` };
  const record = sheetAccounts[charId];
  delete characterLibrary[charId];
  delete sheetAccounts[charId];
  for (const r of Object.values(rooms)) {
    delete r.characters?.[charId];
    if (Array.isArray(r.turnOrder)) r.turnOrder = r.turnOrder.filter((id) => id !== charId);
    for (const [pid, pl] of Object.entries(r.players || {})) if (pl.charId === charId) delete r.players[pid];
  }
  if (!accountSheetEntries(playerName).length && record) {
    // Apagou a última ficha: a conta continua existindo para criar outra.
    sheetAccounts[`account:${normalizePlayerName(playerName)}`] = {
      playerName, passwordHash: record.passwordHash, saltId: record.saltId || charId,
      createdAt: record.createdAt || Date.now(), updatedAt: Date.now() };
  }
  writeAccounts(); writeLibrary(); save();
  return { ok: true, deletedName: sheet.name, sheets: accountSheetSummaries(playerName) };
}
function setSheetPassword(charId, pin, playerName) {
  const prev = sheetAccounts[charId] || {};
  sheetAccounts[charId] = { playerName: playerName ?? prev.playerName ?? null,
    passwordHash: sheetHash(charId, pin), saltId: charId,
    createdAt: prev.createdAt || Date.now(), updatedAt: Date.now() };
  writeAccounts();
  return sheetAccounts[charId];
}
// Limite de tentativas: 5 senhas erradas por ficha+origem bloqueiam por 10 min.
const passwordAttempts = new Map();
function verifySheetPassword(charId, pin, origin) {
  const record = passwordRecordFor(charId);
  if (!record) return { ok: true }; // ficha sem conta (ex.: cópia antiga) não bloqueia
  const key = `${origin || 'local'}:${charId}`;
  const now = Date.now();
  const att = passwordAttempts.get(key);
  if (att && att.until > now)
    return { ok: false, error: `Muitas tentativas de senha. Aguarde ${Math.ceil((att.until - now) / 60000)} minuto(s) e tente de novo.` };
  const given = String(pin || '');
  const okPin = given.length >= 1 && given.length <= 128
    && crypto.timingSafeEqual(Buffer.from(sheetHash(record.saltId || charId, given)), Buffer.from(record.passwordHash));
  if (okPin) { passwordAttempts.delete(key); return { ok: true, record }; }
  const fails = (att && now - att.first < 600000 ? att.fails : 0) + 1;
  passwordAttempts.set(key, { fails, first: att && now - att.first < 600000 ? att.first : now,
    until: fails >= 5 ? now + 600000 : 0 });
  return { ok: false, error: fails >= 5
    ? 'Senha incorreta. Muitas tentativas: esta ficha ficou bloqueada por 10 minutos.'
    : 'Senha da ficha incorreta. Confira a senha (letras, números e símbolos, do jeitinho que foi criada) e tente de novo.' };
}

// O nome de jogador corresponde ao dono conhecido desta ficha antiga?
// (fichas do grupo: apelidos do dono; demais: dono salvo na biblioteca)
function nameCorrespondsToSheet(charId, playerName) {
  const norm = normalizePlayerName(playerName);
  if (!norm) return false;
  if (SEED_SHEET_OWNERS[charId]) return SEED_SHEET_OWNERS[charId].includes(norm);
  const owner = characterLibrary[charId]?.ownerName;
  return !!owner && normalizePlayerName(owner) === norm;
}
// Vínculo válido = conta com nome que corresponde à ficha. Vínculo antigo
// errado (ex.: nome de outro jogador colado numa ficha do grupo por colisão
// de senha) não vale: não entra, e o dono de verdade pode revincular.
function bindingIsValid(charId, record) {
  if (!record?.playerName) return false;
  if (SEED_SHEET_OWNERS[charId]) return nameCorrespondsToSheet(charId, record.playerName);
  return true;
}

// Login pela conta (nome de jogador + senha), sem lista pública de fichas:
// só recupera a ficha da própria conta. Ficha antiga sem vínculo (ou com
// vínculo errado) só é vinculada com nome correspondente E confirmação
// explícita (confirmBind) — nunca automaticamente pela senha, senão uma
// senha igual à de outro jogador joga a pessoa na ficha dele.
function resolveAccountLogin(playerName, pin, origin, confirmBind) {
  const given = String(pin || '');
  if (!given || given.length > 128) return { ok: false, error: 'Digite a senha da sua conta.' };
  const byName = accountByPlayerName(playerName);
  if (accountSheetEntries(playerName).length
      || accountEntries(playerName).some(([id]) => id.startsWith('account:'))) {
    const check = verifyAccountPassword(playerName, given, origin);
    if (!check.ok) return check;
    const sheets = accountSheetSummaries(playerName);
    if (!sheets.length)
      return { ok: false, accountNoSheet: true,
        error: 'Sua conta existe, mas está sem ficha. Use “Criar outra ficha nesta conta” ou “Importar outra ficha nesta conta” na tela inicial.' };
    if (sheets.length > 1)
      return { ok: false, needsSheetChoice: true, sheets,
        error: 'Você tem mais de uma ficha nesta conta. Escolha com qual personagem quer entrar.' };
    return { ok: true, charId: sheets[0].id };
  }
  const key = `${origin || 'local'}:login:${normalizePlayerName(playerName)}`;
  const now = Date.now(); const att = passwordAttempts.get(key);
  if (att && att.until > now)
    return { ok: false, error: `Muitas tentativas de senha. Aguarde ${Math.ceil((att.until - now) / 60000)} minuto(s) e tente de novo.` };
  const matches = Object.keys(characterLibrary).filter((id) => {
    const record = passwordRecordFor(id);
    if (!record) return false;
    // apelido do mesmo dono (ex.: Gabriel/CAMPS) também pode revincular
    const aliasSwap = SEED_SHEET_OWNERS[id] && record.playerName
      && nameCorrespondsToSheet(id, record.playerName) && nameCorrespondsToSheet(id, playerName);
    if (bindingIsValid(id, record) && !aliasSwap) return false;
    return crypto.timingSafeEqual(Buffer.from(sheetHash(record.saltId || id, given)), Buffer.from(record.passwordHash));
  });
  const mine = matches.filter((id) => nameCorrespondsToSheet(id, playerName));
  if (mine.length === 1) {
    const charId = mine[0];
    if (confirmBind !== charId)
      return { ok: false, needsConfirmation: true, charId,
        charName: characterLibrary[charId]?.name || charId,
        error: `A senha confere com a ficha antiga de ${characterLibrary[charId]?.name || charId}. Confirme que ela é sua para vincular ao seu login.` };
    passwordAttempts.delete(key);
    const record = passwordRecordFor(charId);
    sheetAccounts[charId] = { playerName, passwordHash: record.passwordHash, saltId: record.saltId || charId,
      createdAt: sheetAccounts[charId]?.createdAt || now, updatedAt: now };
    writeAccounts();
    return { ok: true, charId };
  }
  const fails = (att && now - att.first < 600000 ? att.fails : 0) + 1;
  passwordAttempts.set(key, { fails, first: att && now - att.first < 600000 ? att.first : now,
    until: fails >= 5 ? now + 600000 : 0 });
  return { ok: false, error: fails >= 5
    ? 'Nome ou senha não conferem. Muitas tentativas: aguarde 10 minutos.'
    : 'Nome ou senha não conferem. Se você já tem ficha salva, confira o nome de jogador e a senha; se é novo, use “Importar ficha nova”.' };
}

function libraryCopy(c, room) {
  const copy = clone(c);
  copy.ownerName = (c.ownerId && room?.players[c.ownerId]?.name) || c.ownerName || null;
  copy.ownerId = null;
  delete copy.present; delete copy.absent;
  delete copy.passwordHash; delete copy.accountName; // backup nunca leva senha/hash
  return copy;
}
function syncLibraryFromRoom(room) {
  let changed = false;
  for (const c of Object.values(room.characters || {})) {
    ensureCharacter(c);
    const copy = libraryCopy(c, room);
    const prev = characterLibrary[c.id];
    const strip = (o) => { const x = { ...o }; delete x.savedAt; delete x.ownerName; return JSON.stringify(x); };
    if (!prev || strip(prev) !== strip(copy) || (copy.ownerName && copy.ownerName !== prev.ownerName)) {
      copy.savedAt = Date.now();
      c.savedAt = copy.savedAt;
      characterLibrary[c.id] = copy;
      changed = true;
    } else if (!c.savedAt) c.savedAt = prev.savedAt || 0;
  }
  return changed;
}
function writeLibrary() {
  try {
    fs.writeFileSync(LIBRARY_FILE, JSON.stringify({ app: 'mesa-rpg-multiplayer', version: 1,
      exportedAt: new Date().toISOString(), characters: characterLibrary }, null, 2));
  } catch (e) { console.error('save biblioteca falhou', e.message); }
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const out = {};
    let libraryChanged = false;
    for (const [code, r] of Object.entries(rooms)) {
      if (syncLibraryFromRoom(r)) libraryChanged = true;
      const { clients, ...rest } = r; out[code] = rest;
    }
    try { fs.writeFileSync(DB_FILE, JSON.stringify(out)); } catch (e) { console.error('save falhou', e.message); }
    if (libraryChanged || !fs.existsSync(LIBRARY_FILE)) writeLibrary();
  }, 300);
}

// ---------- Painel do anfitrião: resetar e organizar saves ----------
// Só o anfitrião usa (servidor valida em cada ação): resetar ficha/XP,
// renomear, duplicar, apagar, restaurar PV/recursos, ajustar XP/nível e
// snapshots nomeados da mesa (fichas + estado da campanha).
const CORE_CHARACTER_IDS = ['daichi', 'destruidor', 'vayl'];
// Administrador da mesa (biblioteca global/limpeza): quem joga com personagem
// principal OU cujo nome de jogador está em TABLE_ADMIN_PLAYERS no Render
// (ex.: o dono da mesa jogando com personagem novo, como o bárbaro). Sem isso,
// criar sala própria NÃO vira admin global.
const TABLE_ADMIN_PLAYERS = String(process.env.TABLE_ADMIN_PLAYERS || '')
  .split(',').map((x) => normalizePlayerName(x)).filter(Boolean);
const isTableAdminPlayer = (room, playerId) => {
  const player = room?.players?.[playerId];
  return !!player && room.hostId === playerId
    && (CORE_CHARACTER_IDS.includes(player.charId)
      || TABLE_ADMIN_PLAYERS.includes(normalizePlayerName(player.name)));
};
const SNAPSHOTS_FILE = path.join(DATA_DIR, 'snapshots.json');
let tableSnapshots = [];
try { tableSnapshots = JSON.parse(fs.readFileSync(SNAPSHOTS_FILE, 'utf8'))?.snapshots || []; } catch { tableSnapshots = []; }
if (!Array.isArray(tableSnapshots)) tableSnapshots = [];
function writeSnapshots() {
  try { fs.writeFileSync(SNAPSHOTS_FILE, JSON.stringify({ app: 'mesa-rpg-multiplayer', version: 1, snapshots: tableSnapshots }, null, 2)); }
  catch (e) { console.error('save snapshots falhou', e.message); }
}
// Save de campanha completo: campanha escolhida, cena/objetivo, descobertas,
// NPCs/improvisos, correções aprendidas, fichas/XP, turno, combate e teste
// pendente — para sair no meio e continuar depois, mesmo em sala nova.

// Save importado é arquivo de fora: story/combate/log/teste são reconstruídos
// campo a campo (nada de stage 99, discoveries texto, art com onerror etc.).
function sanitizeLog(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-80).filter((x) => x && typeof x.text === 'string')
    .map((x) => ({ at: Number(x.at) || Date.now(), text: x.text.slice(0, 2000) }));
}
function sanitizeStory(raw) {
  const base = newStory(campaignById(raw?.campaign).id);
  if (!raw || typeof raw !== 'object') return base;
  const campaign = campaignById(raw.campaign);
  const strList = (v, n = 40) => Array.isArray(v)
    ? v.filter((x) => typeof x === 'string').map((x) => x.slice(0, 300)).slice(0, n) : [];
  return { ...base, version: 2, campaign: campaign.id,
    stage: clamp(Math.round(Number(raw.stage) || 0), 0, campaign.stages.length - 1),
    actions: clamp(Math.round(Number(raw.actions) || 0), 0, 100000),
    discoveries: Array.isArray(raw.discoveries) ? raw.discoveries.slice(0, 60)
      .filter((x) => x && typeof x.id === 'string' && typeof x.name === 'string')
      .map((x) => ({ id: x.id.slice(0, 80), name: x.name.slice(0, 160),
        detail: String(x.detail || '').slice(0, 400) })) : [],
    clues: strList(raw.clues, 60),
    flags: raw.flags && typeof raw.flags === 'object' && !Array.isArray(raw.flags)
      ? Object.fromEntries(Object.entries(raw.flags).slice(0, 60)
          .filter(([, v]) => ['boolean', 'number', 'string'].includes(typeof v))
          .map(([k, v]) => [String(k).slice(0, 60), typeof v === 'string' ? v.slice(0, 200) : v])) : {},
    memory: strList(raw.memory, 60), corrections: strList(raw.corrections, 40),
    customNpcs: Array.isArray(raw.customNpcs) ? raw.customNpcs.slice(0, 30)
      .filter((x) => x && typeof x.name === 'string')
      .map((x) => ({ id: String(x.id || 'npc').slice(0, 40), name: x.name.slice(0, 80),
        role: String(x.role || '').slice(0, 160) })) : [],
    deadNpcs: Array.isArray(raw.deadNpcs) ? raw.deadNpcs.slice(0, 40)
      .filter((x) => x && typeof x.name === 'string')
      .map((x) => ({ id: String(x.id || 'npc').slice(0, 40), name: x.name.slice(0, 80),
        short: String(x.short || x.name).slice(0, 40), pronoun: x.pronoun === 'ela' ? 'ela' : 'ele',
        place: String(x.place || '').slice(0, 80) })) : [],
    npcAttitude: raw.npcAttitude && typeof raw.npcAttitude === 'object' && !Array.isArray(raw.npcAttitude)
      ? Object.fromEntries(Object.entries(raw.npcAttitude).slice(0, 40).map(([k, v]) => [String(k).slice(0, 40),
          { score: clamp(Math.round(Number(v?.score) || 0), -10, 10),
            attempts: clamp(Math.round(Number(v?.attempts) || 0), 0, 999),
            failures: clamp(Math.round(Number(v?.failures) || 0), 0, 999) }])) : {},
    encounter: typeof raw.encounter === 'string' ? raw.encounter.slice(0, 40) : null,
    discoveredStages: Array.isArray(raw.discoveredStages)
      ? [...new Set(raw.discoveredStages.map((x) => clamp(Math.round(Number(x) || 0), 0, campaign.stages.length - 1)))].slice(0, 12) : [0],
    improv: strList(raw.improv, 40), aiSuggestions: strList(raw.aiSuggestions, 12),
    aiSuggestionsFor: typeof raw.aiSuggestionsFor === 'string' ? raw.aiSuggestionsFor.slice(0, 80) : null,
    sceneImage: null, recentNarrations: strList(raw.recentNarrations, 8),
    tableStyle: raw.tableStyle && typeof raw.tableStyle === 'object' && !Array.isArray(raw.tableStyle)
      ? Object.fromEntries(['humor','ousadia','cautela','social','combate','exploracao','criatividade','perguntas']
          .map((k) => [k, clamp(Math.round(Number(raw.tableStyle[k]) || 0), 0, 999)]))
      : { humor: 0, ousadia: 0, cautela: 0, social: 0, combate: 0, exploracao: 0, criatividade: 0, perguntas: 0 },
    lastOutcome: null };
}
// Saves/salas antigos guardavam SVG genérico: ao restaurar ou publicar o
// estado, Marta, Élio e goblins ganham retratos oficiais; qualquer outro
// NPC/monstro ganha retrato gerado detalhado, com a arte local de reserva.
function officialMonsterArt(monster = {}, campaignId = '') {
  const knownNpc = [...NPCS, ...CAMPAIGNS.flatMap((c) => c.npcDefs || [])]
    .find((n) => n.id === monster.npcId);
  const creature = CREATURE_PORTRAITS.find((c) => c.pattern.test(monster.name || ''));
  const portrait = entityPortrait({
    ...(knownNpc || {}),
    id: monster.npcId || creature?.id || portraitSlug(monster.name),
    name: monster.name || knownNpc?.name || creature?.name || 'Criatura',
    short: monster.short || knownNpc?.short || creature?.short,
    role: knownNpc?.role || portraitRoleFromName(monster.name, creature?.role || 'Em combate'),
    kind: knownNpc ? 'npc' : 'creature',
    art: monster.art, artFocus: monster.artFocus,
  }, campaignId);
  return { art: portrait.art, artFallback: portrait.artFallback,
    artFocus: portrait.artFocus, generatedArt: portrait.generated, officialArt: portrait.official };
}
function sanitizeCombat(raw, characters = {}) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.monsters) || !Array.isArray(raw.order)) return null;
  const monsters = raw.monsters.slice(0, 12).filter((m) => m && typeof m.name === 'string').map((m, i) => ({
    id: /^[A-Za-z0-9_-]{1,40}$/.test(String(m.id || '')) ? String(m.id) : 'm' + i,
    name: m.name.slice(0, 80),
    hp: clamp(Math.round(Number(m.hp) || 1), 0, 999), maxHp: clamp(Math.round(Number(m.maxHp) || 1), 1, 999),
    ac: clamp(Math.round(Number(m.ac) || 10), 5, 30),
    bonus: clamp(Math.round(Number(m.bonus ?? m.attack?.bonus) || 0), -5, 20),
    dice: [4, 6, 8, 10, 12, 20].includes(+(m.dice ?? m.attack?.dice)) ? +(m.dice ?? m.attack?.dice) : 6,
    dmgBonus: clamp(Math.round(Number(m.dmgBonus ?? m.attack?.dmgBonus) || 0), -5, 20),
    attackName: String(m.attackName || m.attack?.name || 'atacar').slice(0, 60),
    stealth: clamp(Math.round(Number(m.stealth) || 0), -5, 20),
    passivePerception: clamp(Math.round(Number(m.passivePerception) || 11), 5, 30),
    surprised: !!m.surprised, noReaction: !!m.noReaction,
    pronoun: m.pronoun === 'ela' ? 'ela' : 'ele', gender: m.gender === 'f' ? 'f' : m.gender === 'm' ? 'm' : null,
    npcId: typeof m.npcId === 'string' ? m.npcId.slice(0, 40) : null,
    short: String(m.short || m.name).slice(0, 80),
    ...officialMonsterArt(m),
    conditions: Array.isArray(m.conditions) ? m.conditions.filter((x) => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 10) : [],
  }));
  if (!monsters.length) return null;
  const order = raw.order.slice(0, 20).filter((o) => o && typeof o.label === 'string'
    && ((o.kind === 'player' && characters[o.charId]) || (o.kind === 'monster' && monsters.some((m) => m.id === o.monsterId))
      || (o.kind === 'companion' && typeof o.companionId === 'string')))
    .map((o) => ({ kind: o.kind, charId: o.charId || null, monsterId: o.monsterId || null,
      companionId: o.companionId || null,
      label: o.label.slice(0, 80), init: clamp(Math.round(Number(o.init) || 0), -10, 40),
      surprised: !!o.surprised, noReaction: !!o.noReaction }));
  if (!order.length) return null;
  const rawAmbush = raw.ambush && typeof raw.ambush === 'object' ? raw.ambush : null;
  const ambush = rawAmbush && ['players', 'enemies'].includes(rawAmbush.side) ? {
    side: rawAmbush.side,
    attackerId: rawAmbush.side === 'players' && characters[rawAmbush.attackerId] ? rawAmbush.attackerId : null,
    stealthRoll: clamp(Math.round(Number(rawAmbush.stealthRoll) || 0), 0, 20),
    stealthBonus: clamp(Math.round(Number(rawAmbush.stealthBonus) || 0), -10, 20),
    stealthTotal: clamp(Math.round(Number(rawAmbush.stealthTotal) || 0), -10, 40),
    surprisedIds: Array.isArray(rawAmbush.surprisedIds) ? rawAmbush.surprisedIds.filter((x) => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 20) : [],
    noticedIds: Array.isArray(rawAmbush.noticedIds) ? rawAmbush.noticedIds.filter((x) => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 20) : [],
    advantagePending: !!rawAmbush.advantagePending, firstStrikeDone: !!rawAmbush.firstStrikeDone,
  } : null;
  const rawClash = raw.lastClash && typeof raw.lastClash === 'object' ? raw.lastClash : null;
  const clashId = (kind, id) => kind === 'player' && characters[id] ? id
    : kind === 'monster' && monsters.some((m) => m.id === id) ? id
    : kind === 'pet' && typeof id === 'string' && id.startsWith('pet-') && characters[id.slice(4)] ? id : null;
  const lastClash = rawClash && clashId(rawClash.attackerKind, rawClash.attackerId)
    && clashId(rawClash.targetKind, rawClash.targetId) ? {
      attackerKind: rawClash.attackerKind, attackerId: rawClash.attackerId,
      targetKind: rawClash.targetKind, targetId: rawClash.targetId,
      effectType: String(rawClash.effectType || '').slice(0, 20),
      hit: !!rawClash.hit, crit: !!rawClash.crit, killed: !!rawClash.killed,
      healed: !!rawClash.healed, dmg: clamp(Math.round(Number(rawClash.dmg) || 0), 0, 999),
      ownerId: characters[rawClash.ownerId] ? rawClash.ownerId : null,
      petSpeciesId: petSpecies(rawClash.petSpeciesId)?.id || null,
      petAction: ['attack', 'special', 'hurt'].includes(rawClash.petAction) ? rawClash.petAction : null,
      at: clamp(Math.round(Number(rawClash.at) || 0), 0, Date.now() + 86400000) } : null;
  return { kind: String(raw.kind || 'goblins').slice(0, 40), monsters, order, ambush, lastClash,
    idx: clamp(Math.round(Number(raw.idx) || 0), 0, order.length - 1) };
}
function sanitizePendingTest(raw, characters = {}) {
  if (!raw || typeof raw !== 'object' || !characters[raw.charId]) return null;
  return { charId: raw.charId, action: String(raw.action || '').slice(0, 500),
    intent: String(raw.intent || 'search').slice(0, 40), skill: String(raw.skill || 'Percepção').slice(0, 40),
    bonus: clamp(Math.round(Number(raw.bonus) || 0), -10, 20),
    dc: clamp(Math.round(Number(raw.dc) || 12), 5, 30),
    lead: String(raw.lead || '').slice(0, 1000),
    npcId: typeof raw.npcId === 'string' ? raw.npcId.slice(0, 40) : undefined,
    npcName: typeof raw.npcName === 'string' ? raw.npcName.slice(0, 80) : undefined,
    crowd: !!raw.crowd, advantage: !!raw.advantage,
    petNote: String(raw.petNote || '').slice(0, 300) };
}
function campaignSaveData(room, name, auto = false) {
  syncLibraryFromRoom(room);
  const story = ensureStory(room), campaign = campaignOf(room), stage = stageOf(room);
  const hostPlayer = room.players[room.hostId];
  // Save de campanha guarda as fichas DA SALA (presentes) — backup da
  // biblioteca inteira é outra ação, só do administrador da mesa.
  const saveCharacters = Object.fromEntries(presentCharacters(room).map((c) => [c.id, libraryCopy(c, room)]));
  return { id: auto ? 'autosave-' + room.code : 'snap' + uid(5), auto: !!auto,
    name: name || `${campaign.title} — ${stage.title}`,
    createdAt: Date.now(), roomCode: room.code, ownerName: hostPlayer?.name || null,
    campaignId: campaign.id, campaignTitle: campaign.title, region: campaign.region,
    sceneTitle: stage.title, objective: stage.goal,
    characters: saveCharacters, story: clone(story),
    adultMode: !!room.adultMode, phase: room.phase, log: clone(room.log.slice(-80)),
    turnOrder: [...(room.turnOrder || [])], turnIdx: room.turnIdx || 0,
    turnCharId: room.turnOrder?.[room.turnIdx] || null,
    turnCharName: room.characters[room.turnOrder?.[room.turnIdx]]?.name || null,
    combat: (skipDefeatedCombatTurn(room), clone(room.combat || null)), pendingTest: clone(room.pendingTest || null), orderRoll: clone(room.orderRoll || null),
    narrationText: room.narration?.text || '' };
}
function upsertSnapshot(snap) {
  const idx = tableSnapshots.findIndex((x) => x.id === snap.id);
  if (idx >= 0) tableSnapshots[idx] = snap; else tableSnapshots.push(snap);
  writeSnapshots();
  return snap;
}
// Salvamento automático (1 save "em andamento" por mesa, atualizado com
// calma durante o jogo) + botão claro "Salvar campanha" para o anfitrião.
function autosaveCampaign(room) {
  if (!room || room.phase === 'lobby') return;
  const now = Date.now();
  if (now - (room._lastAutosave || 0) < 20000) return;
  room._lastAutosave = now;
  upsertSnapshot(campaignSaveData(room, `Em andamento — ${campaignOf(room).title}`, true));
}
function snapshotSummary(x) {
  const campaign = campaignById(x.campaignId || x.story?.campaign);
  const stage = campaign.stages[clamp(x.story?.stage || 0, 0, campaign.stages.length - 1)];
  return { id: x.id, name: x.name, auto: !!x.auto, createdAt: x.createdAt,
    roomCode: x.roomCode, ownerName: x.ownerName || null, characters: Object.keys(x.characters || {}).length,
    stage: x.story?.stage ?? 0, campaignId: campaign.id, campaignTitle: campaign.title,
    region: campaign.region, sceneTitle: x.sceneTitle || stage.title,
    objective: x.objective || stage.goal, phase: x.phase || 'lobby',
    turnCharName: x.turnCharName || null,
    discoveries: x.story?.discoveries?.length || 0 };
}
function hostSavesPayload(room) {
  const admin = isTableAdminPlayer(room, room.hostId);
  const hostName = room.players[room.hostId]?.name || '';
  syncLibraryFromRoom(room);
  return { type: 'host_saves',
    characters: Object.values(characterLibrary).map((c) => {
      const inRoom = room.characters[c.id];
      return { id: c.id, name: c.name, cls: c.cls, level: c.level, xp: c.xp || 0,
        hp: inRoom?.hp ?? c.hp, maxHp: inRoom?.maxHp ?? c.maxHp,
        ownerName: (inRoom?.ownerId && room.players[inRoom.ownerId]?.name) || c.ownerName || null,
        present: inRoom ? isPresent(room, c.id) : false,
        accountName: sheetAccounts[c.id]?.playerName || null,
        hasPassword: !!passwordRecordFor(c.id),
        core: CORE_CHARACTER_IDS.includes(c.id), savedAt: c.savedAt || 0 };
    }).sort((a, b) => (b.core - a.core) || a.name.localeCompare(b.name)),
    isTableAdmin: admin,
    snapshots: [...tableSnapshots]
      .filter((x) => admin || x.roomCode === room.code
        || (x.ownerName && normalizePlayerName(x.ownerName) === normalizePlayerName(hostName)))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(snapshotSummary) };
}
function sendHostSaves(room, force = false) {
  if (!room?.hostId) return;
  const payload = JSON.stringify(hostSavesPayload(room));
  if (!force && room._lastHostSaves === payload) return; // sem spam a cada estado
  room._lastHostSaves = payload;
  for (const c of room.clients) if (c.playerId === room.hostId) c.send(payload);
}
function putCharacterEverywhere(room, c) {
  ensureCharacter(c);
  const current = room.characters[c.id];
  room.characters[c.id] = { ...clone(c), ownerId: current?.ownerId || null,
    ownerName: (current?.ownerId && room.players[current.ownerId]?.name) || c.ownerName || null };
  ensureCharacter(room.characters[c.id]);
  characterLibrary[c.id] = libraryCopy(room.characters[c.id], room);
  characterLibrary[c.id].savedAt = Date.now();
  room.characters[c.id].savedAt = characterLibrary[c.id].savedAt;
  if (!room.turnOrder.includes(c.id)) room.turnOrder.push(c.id);
  writeLibrary();
  return room.characters[c.id];
}
function resetCharacterSheet(room, id, clearPhoto) {
  const current = room.characters[id] || characterLibrary[id];
  if (!current) return null;
  const seed = seedCharacters()[id];
  let fresh;
  if (seed) {
    fresh = { ...clone(seed), ownerId: null, ownerName: current.ownerName || null };
  } else {
    fresh = { ...clone(current), ownerId: null, level: 1, xp: 0, subclass: '',
      extraFeatures: [], choicesTaken: [], conditions: [], nextTestBonus: 0 };
    fresh.hp = fresh.maxHp;
  }
  fresh.name = current.name; // reset mantém o nome atual da ficha
  fresh.photo = clearPhoto ? (DEFAULT_PHOTOS[id] || '') : (current.photo || DEFAULT_PHOTOS[id] || '');
  fresh.level = 1; fresh.xp = 0; fresh.hp = fresh.maxHp;
  fresh.conditions = []; fresh.nextTestBonus = 0; fresh.dead = false; fresh.stable = false;
  fresh.deathSaves = { s: 0, f: 0 }; fresh.hitDiceUsed = 0; fresh.slotsUsed = 0;
  fresh.focusUsed = 0; fresh.inspirationUsed = 0;
  ensureCharacter(fresh); restorePetFull(fresh);
  if (seed) { fresh.extraFeatures = []; fresh.choicesTaken = []; fresh.subclass = ''; }
  return putCharacterEverywhere(room, fresh);
}

// Ficha vinda de importação/backup: valida e limita todos os campos.
function sanitizeCharacter(raw) {
  if (!raw || typeof raw !== 'object' || !String(raw.name || '').trim()) return null;
  const num = (v, def, a, b) => clamp(Number.isFinite(+v) ? Math.round(+v) : def, a, b);
  const text = (v, def, n) => typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : def;
  const lines = (v, n = 40) => Array.isArray(v)
    ? v.map((x) => String(x).trim().slice(0, 160)).filter(Boolean).slice(0, n) : [];
  const id = /^[A-Za-z0-9_-]{1,40}$/.test(String(raw.id || ''))
    && !['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty'].includes(String(raw.id))
    ? String(raw.id) : 'c' + uid(4);
  const seed = seedCharacters()[id];
  const c = {
    id, name: text(raw.name, seed?.name || 'Aventureiro', 60),
    cls: text(raw.cls, seed?.cls || 'Aventureiro', 40),
    species: typeof raw.species === 'string' ? raw.species.trim().slice(0, 60) : (seed?.species || ''),
    subclass: typeof raw.subclass === 'string' ? raw.subclass.trim().slice(0, 60) : '',
    level: num(raw.level, seed?.level || 1, 1, 10),
    maxHp: num(raw.maxHp, seed?.maxHp || 10, 1, 300),
    ac: num(raw.ac, seed?.ac || 12, 5, 30), init: num(raw.init, seed?.init || 0, -5, 15),
    speed: num(raw.speed, 9, 0, 30), xp: num(raw.xp, 0, 0, 1000000),
    gold: num(raw.gold ?? raw.coins?.gp, 15, 0, 1000000),
    attrs: Object.fromEntries(['FOR','DES','CON','INT','SAB','CAR'].map((k) =>
      [k, num(raw.attrs?.[k], seed?.attrs[k] || 10, 3, 24)])),
    attack: { name: text(raw.attack?.name, seed?.attack.name || 'Ataque', 40),
      bonus: num(raw.attack?.bonus, seed?.attack.bonus ?? 3, -5, 20),
      dice: [4,6,8,10,12,20].includes(+raw.attack?.dice) ? +raw.attack.dice : (seed?.attack.dice || 8),
      dmgBonus: num(raw.attack?.dmgBonus, seed?.attack.dmgBonus ?? 0, -5, 20) },
    photo: validPhoto(raw.photo)
      || (/^\/(img\/)?[A-Za-z0-9_-]+\.(jpg|jpeg|png|svg)$/.test(String(raw.photo || '')) ? raw.photo : (DEFAULT_PHOTOS[id] || '')),
    ownerId: null,
    ownerName: typeof raw.ownerName === 'string' ? raw.ownerName.trim().slice(0, 40) || null : null,
    objective: typeof raw.objective === 'string' ? raw.objective.trim().slice(0, 160) : (seed?.objective || ''),
    skillsProficient: Array.isArray(raw.skillsProficient)
      ? raw.skillsProficient.filter((x) => ALL_SKILLS[x]).slice(0, 18) : [...(SEED_SHEETS[id]?.skillsProficient || [])],
    equipment: lines(raw.equipment), spells: lines(raw.spells),
    background: typeof raw.background === 'string' ? raw.background.trim().slice(0, 1200) : (BACKGROUNDS[id] || ''),
    appearance: sanitizeAppearance(raw.appearance, id),
    extraFeatures: Array.isArray(raw.extraFeatures) ? raw.extraFeatures.slice(0, 30).map((f) => ({
      level: num(f?.level, 1, 1, 10), name: text(f?.name, 'Habilidade', 80),
      desc: typeof f?.desc === 'string' ? f.desc.trim().slice(0, 400) : '' })) : [],
    choicesTaken: Array.isArray(raw.choicesTaken) ? raw.choicesTaken.slice(0, 20).map((x) => ({
      level: num(x?.level, 1, 1, 10), id: text(x?.id, '', 40), name: text(x?.name, '', 80) })) : [],
    conditions: lines(raw.conditions, 10),
    dead: !!raw.dead, stable: !!raw.stable && !raw.dead,
    deathSaves: { s: num(raw.deathSaves?.s, 0, 0, 3), f: num(raw.deathSaves?.f, 0, 0, 3) },
    hitDiceUsed: num(raw.hitDiceUsed, 0, 0, 10), slotsUsed: num(raw.slotsUsed, 0, 0, 20),
    focusUsed: num(raw.focusUsed, 0, 0, 20), inspirationUsed: num(raw.inspirationUsed, 0, 0, 20),
    nextTestBonus: num(raw.nextTestBonus, 0, 0, 10),
    backgroundName: sheetText(raw.backgroundName, 80),
    alignment: sheetText(raw.alignment, 60), faith: sheetText(raw.faith, 80),
    gender: sheetText(raw.gender, 60), size: sheetText(raw.size, 40),
    tempHp: num(raw.tempHp, 0, 0, 300), heroicInspiration: !!raw.heroicInspiration,
    savingThrowsProficient: sheetList(raw.savingThrowsProficient, 6),
    defenses: sheetList(raw.defenses, 30), senses: sheetList(raw.senses, 30),
    proficiencies: sanitizeProficiencies(raw.proficiencies),
    inventory: sanitizeInventory(raw.inventory, lines(raw.equipment)),
    coins: sanitizeCoins(raw.coins, raw.gold ?? raw.coins?.gp ?? 15),
    attacks: sanitizeAttacks(raw.attacks, null),
    spellDetails: sanitizeSpellDetails(raw.spellDetails, lines(raw.spells)),
    personality: sanitizePersonality(raw.personality),
    allies: sheetText(raw.allies, 1600), notes: sheetText(raw.notes, 2400),
    spellcasting: sanitizeSpellcasting(raw.spellcasting),
    photoFocus: sanitizePhotoFocus(raw.photoFocus),
    pet: sanitizePet(raw.pet, num(raw.level, seed?.level || 1, 1, 10)),
    savedAt: Date.now(),
  };
  c.hp = clamp(num(raw.hp, c.maxHp, 0, 300), 0, c.maxHp);
  return ensureCharacter(c);
}

function newRoom() {
  const code = roomCode();
  // Sala nova nasce com a biblioteca inteira: ninguém volta ao nível 1.
  const characters = {};
  for (const c of Object.values(characterLibrary)) {
    characters[c.id] = { ...clone(c), ownerId: null };
    ensureCharacter(characters[c.id]);
  }
  const room = { code, hostId: null, adultMode: false, phase: 'lobby', openingStarted: false, sceneIdx: 0, players: {}, characters,
    turnOrder: [], turnIdx: 0, orderRoll: null, pendingTest: null, combat: null, narration: null, log: [], story: newStory(), clients: new Set() };
  normalizePhotos(room);
  rooms[code] = room; save();
  return room;
}
// Resumo público de um personagem para os outros jogadores: só o estado de
// jogo visível na mesa (nome, classe/nível, PV, CA, foto, presença e condições).
// Atributos, perícias, magias, equipamento, background, objetivo e prévia de
// nível são dados da ficha e só vão para o dono e para o anfitrião.
function publicCharacterSummary(room, c) {
  const present = isPresent(room, c.id);
  ensureCharacter(c);
  return {
    id: c.id, name: c.name, cls: c.cls, level: c.level,
    hp: c.hp, maxHp: c.maxHp, ac: c.ac, effectiveAc: effectiveAc(c), pet: petSummary(c), photo: c.photo || '', photoFocus: c.photoFocus || null,
    ownerId: c.ownerId || null,
    ownerName: (c.ownerId && room.players[c.ownerId]?.name) || c.ownerName || null,
    present, absent: !present,
    conditions: [...(c.conditions || [])], dead: !!c.dead, stable: !!c.stable,
    deathSaves: { ...(c.deathSaves || { s: 0, f: 0 }) }, nextTestBonus: c.nextTestBonus || 0,
    inspirationDie: c.inspirationDie || 0, inspirationUsed: c.inspirationUsed || 0,
    xp: c.xp || 0, canLevelUp: xpInfo(c).canLevelUp, appearance: sanitizeAppearance(c.appearance, c.id),
  };
}
// Ameaça presente de verdade: encontro narrado pelo Mestre ou lugar de
// perigo. Zona segura (taverna, vila, forja, acampamento) nunca invoca
// inimigo pelo botão — atacar alguém presente por escrito continua valendo.
function combatThreat(room) {
  const story = ensureStory(room), stage = stageOf(room);
  const safeZone = /(taverna|vila|retorno|forja|acampamento|mercado|praca|porto|salao|templo|estalagem)/.test(stage.id)
    || /(taverna|vila|forja|acampamento seguro|praça|mercado|templo)/i.test(stage.place || '');
  const dangerStage = /(floresta|entrada|interior|chefe|dungeon|caverna|ruina|ruína|cripta|pantano|pântano|desfiladeiro)/.test(stage.id);
  const present = !!story.encounter || (dangerStage && !safeZone);
  return { present, safeZone, stage,
    reason: present ? 'Ameaça presente na cena'
      : safeZone ? 'Sem inimigos por perto — zona segura'
      : 'Sem inimigos por perto' };
}
function publicState(room, viewerPlayerId = null) {
  const { clients, ...rest } = room;
  const viewerIsHost = !!viewerPlayerId && room.hostId === viewerPlayerId;
  rest.viewerIsHost = viewerIsHost;
  rest.viewerIsTableAdmin = isTableAdminPlayer(room, viewerPlayerId);
  // Personagem ausente some de TODAS as telas dos jogadores (jogo,
  // Personagens, Level Up, sala de espera): o servidor nem envia a ficha de
  // quem não entrou. Só o anfitrião mantém acesso a todas no painel dele.
  rest.characters = Object.fromEntries(Object.entries(room.characters)
    .filter(([id]) => viewerIsHost || isPresent(room, id))
    .map(([id, c]) => {
      const present = isPresent(room, id);
      // Anfitrião vê todas as fichas completas; jogador comum só a própria
      // completa e o resumo público de quem está presente com ele.
      if (!viewerIsHost && c.ownerId !== viewerPlayerId)
        return [id, publicCharacterSummary(room, c)];
      return [id, { ...derivedCharacter(c), present, absent: !present,
        ownerName: (c.ownerId && room.players[c.ownerId]?.name) || c.ownerName || null }];
    }));
  rest.characterLibrary = viewerIsHost
    ? { count: Object.keys(characterLibrary).length,
        absent: absentCharacters(room).map((c) => c.id),
        note: 'Todas as fichas ficam salvas na biblioteca da mesa (nível, XP, PV, foto e edições), mesmo de quem não está nesta sessão. Na hospedagem gratuita, um reinício/redeploy pode apagar os dados do servidor — o anfitrião pode exportar o backup em JSON na aba Personagens.' }
    : { count: presentCharacters(room).length, absent: [],
        note: 'Sua ficha fica salva na mesa e você retoma de onde parou ao voltar.' };
  rest.narrationQueue = narrationQueueInfo(room);
  const threat = combatThreat(room);
  rest.combatAvailable = !room.combat && room.phase === 'playing' && threat.present;
  rest.combatUnavailableReason = room.combat ? 'Combate em andamento' : threat.reason;
  const players = {};
  for (const [id, p] of Object.entries(room.players)) {
    if (!viewerIsHost && !p.connected && id !== viewerPlayerId) continue; // ausente não aparece para os jogadores
    const { token, ...pub } = p; players[id] = pub;
  }
  ensureStory(room);
  if (rest.combat?.monsters) rest.combat = { ...rest.combat,
    monsters: rest.combat.monsters.map((m) => ({ ...m, ...officialMonsterArt(m, campaignOf(room).id) })) };
  // Sugestões da IA também não vazam pelo story bruto: só o dono do turno
  // atual as recebe (mesma regra do sceneOf); os outros veem lista vazia.
  const viewerCharId = viewerPlayerId ? room.players[viewerPlayerId]?.charId : null;
  const turnCharId = room.phase === 'playing' ? currentCharId(room) : null;
  const ownSuggestions = viewerCharId && turnCharId && viewerCharId === turnCharId
    && room.story.aiSuggestionsFor === turnCharId;
  rest.story = { ...room.story, tableStyleSummary: tableStyleSummary(room),
    aiSuggestions: ownSuggestions ? room.story.aiSuggestions : [],
    aiSuggestionsFor: ownSuggestions ? room.story.aiSuggestionsFor : null };
  return { ...rest, players, scene: sceneOf(room, viewerCharId), voice: {
    azure: !!AZURE_KEY, azureVoice: AZURE_VOICE, azureVoiceFemale: AZURE_VOICE_FEMALE,
    azureVoiceMaleNpc: AZURE_VOICE_MALE_NPC, azureRegion: AZURE_REGION,
    server: !!AZURE_KEY, provider: AZURE_KEY ? 'azure' : 'device' },
    ai: aiPublicStatus(), image: imagePublicStatus() };
}
function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  for (const c of room.clients) c.send(data);
}
function broadcastState(room) {
  normalizePresence(room);
  autosaveCampaign(room);
  // Estado personalizado por espectador: anfitrião recebe todas as fichas;
  // jogador comum recebe a própria completa e só o resumo público das outras.
  for (const c of room.clients)
    c.send(JSON.stringify({ type: 'state', state: publicState(room, c.playerId) }));
  sendHostSaves(room); save();
}
function log(room, text) { room.log.push({ at: Date.now(), text }); if (room.log.length > 200) room.log.shift(); }

// ---------- Narração sincronizada (Azure Speech, chave só no servidor) ----------

// Narração curta por desenho: teto de caracteres por tipo + pergunta final exata
// ao jogador da vez (o servidor anexa, então nem a IA nem o roteiro esquecem).
const NARRATION_CAPS = { opening: 1500, scene: 650, answer: 550, outcome: 800, test: 760, combat: 750, levelup: 700, xp: 550, dmanswer: 1400 };
function splitSentences(text) {
  return String(text || '').replace(/\s+/g, ' ').trim()
    .match(/[^.!?…]+[.!?…]+["”']?|[^.!?…]+$/g)?.map((x) => x.trim()).filter(Boolean) || [];
}
function shortenNarration(text, maxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  let out = '';
  for (const sentence of splitSentences(clean)) {
    if (out && out.length + 1 + sentence.length > maxChars) break;
    if (!out && sentence.length > maxChars) break;
    out = out ? `${out} ${sentence}` : sentence;
  }
  if (out) return out;
  const cut = clean.slice(0, Math.max(1, maxChars - 1));
  return `${cut.slice(0, Math.max(1, cut.lastIndexOf(' '))).trimEnd()}…`;
}
function withEnding(text, ending, maxChars) {
  const sentences = splitSentences(text);
  while (sentences.length > 1 && /\?["”']?$/.test(sentences[sentences.length - 1])) sentences.pop();
  if (sentences.length === 1 && /\?["”']?$/.test(sentences[0])) sentences.pop();
  let body = shortenNarration(sentences.join(' '), Math.max(80, maxChars - ending.length - 1));
  if (body && !/[.!?…]["”']?$/.test(body)) body += '.';
  return body ? `${body} ${ending}` : ending;
}
const audioCache = new Map();
const xmlEsc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
// Tags internas que a IA às vezes vaza no texto ([falha], [sucesso],
// [crítico], [mode:test]...) nunca aparecem na narração exibida nem falada.
// [voz:Nome] é a única marcação permitida (briefing de atuação): ela escolhe
// a voz do trecho e some antes de mostrar/falar o texto.
const stripVoiceMarkers = (text) => String(text || '').replace(/\[\s*voz\s*:[^\]]{1,40}\]\s*/gi, '');
const stripInternalTags = (text) => String(text || '')
  .replace(/\[(?:falha|sucesso|cr[ií]tico|erro|mode|teste|resultado|outcome|success|failure)[^\]]*\]/gi, '')
  .replace(/\[(?!\s*voz\s*:)[a-zà-ÿ][a-zà-ÿ0-9 _:-]{0,30}\]/gi, '')
  .replace(/\s+([.,;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
const speechText = (text) => stripVoiceMarkers(stripInternalTags(text)).replace(/\bPV\b/g, 'pontos de vida').replace(/\bCA\b/g, 'classe de armadura')
  .replace(/[🎙️✍️🎲✅⏳🚪👋↺⏸▶]/gu, '').replace(/\s+/g, ' ').trim();

function speechChunks(text, maxChars = 450) {
  const chunks = [];
  for (const sentence of splitSentences(speechText(text))) {
    if (sentence.length > maxChars) {
      let rest = sentence;
      while (rest.length > maxChars) {
        const cut = rest.slice(0, maxChars);
        const at = Math.max(cut.lastIndexOf(' '), 1);
        chunks.push(rest.slice(0, at).trim()); rest = rest.slice(at).trim();
      }
      if (rest) chunks.push(rest);
    } else if (chunks.length && chunks[chunks.length - 1].length + 1 + sentence.length <= maxChars) {
      chunks[chunks.length - 1] += ` ${sentence}`;
    } else chunks.push(sentence);
  }
  return chunks.filter(Boolean);
}
// Vozes por personagem: a narração fora das aspas é do Mestre (Júlio);
// fala direta entre aspas atribuída a NPC feminina vai com voz feminina
// (Francisca) e a NPC masculino com outra voz masculina (Antônio). A
// atribuição usa o nome/papel/pronome perto das aspas ("Marta diz: ...",
// "...", responde ela). Sem atribuição clara, fica a voz do Mestre —
// nunca trava nem inventa quem falou.
const NPC_VOICE_SPEAKERS = [
  { name: 'Marta', voice: 'female', pattern: 'marta|taverneira' },
  { name: 'Bruna', voice: 'female', pattern: 'bruna|ferreira' },
  { name: 'Iara', voice: 'female', pattern: 'iara' },
  { name: 'Coruja Velha', voice: 'female', pattern: 'coruja velha|anciã|ancia' },
  { name: 'Dagna', voice: 'female', pattern: 'dagna|engenheira' },
  { name: 'Sefira', voice: 'female', pattern: 'sefira' },
  { name: 'Madre Véu', voice: 'female', pattern: 'madre véu|madre veu|sacerdotisa' },
  { name: 'Capitã Maré', voice: 'female', pattern: 'capitã maré|capita mare|capitã|capita' },
  { name: 'Lirien', voice: 'female', pattern: 'lirien|embaixadora' },
  { name: 'Tomás do Mar', voice: 'male', pattern: 'tomás do mar|tomas do mar|faroleiro' },
  { name: 'Mercador de Nomes', voice: 'male', pattern: 'mercador de nomes' },
  { name: 'Tomás', voice: 'male', pattern: 'tomás|tomas|prefeito' },
  { name: 'Élio', voice: 'male', pattern: 'élio|elio|caçador|cacador' },
  { name: 'Rak', voice: 'monster', profile: 'goblin-chief', pattern: 'rak|chefe goblin|chefe dos goblins' },
  { name: 'Pipo', voice: 'male', pattern: 'pipo|aprendiz' },
  { name: null, voice: 'parrot', profile: 'parrot', pattern: 'papagaio|papagaia|louro' },
  { name: 'Breno', voice: 'male', pattern: 'breno|capataz' },
  { name: 'Thrain', voice: 'male', pattern: 'thrain|patriarca' },
  { name: 'Pip', voice: 'monster', profile: 'kobold', pattern: 'pip|kobold' },
  { name: 'Espírito da Seiva', voice: 'monster', profile: 'spirit', pattern: 'espírito da seiva|espirito da seiva' },
  { name: null, voice: 'monster', profile: 'dragon', pattern: 'dragão|dragao|dragoa' },
  { name: null, voice: 'monster', profile: 'ogre', pattern: 'ogro|ogra' },
  { name: null, voice: 'monster', profile: 'goblin', pattern: 'goblin|goblins|goblina' },
  { name: null, voice: 'monster', profile: 'orc', pattern: 'orc|orcs|orca' },
  { name: null, voice: 'monster', profile: 'troll', pattern: 'troll|trolls|trasgo' },
  { name: null, voice: 'monster', profile: 'giant', pattern: 'gigante|gigantes' },
  { name: null, voice: 'monster', profile: 'undead', pattern: 'esqueleto|zumbi|vampiro|morto-vivo|morta-viva|lich|fantasma|aparição|aparicao' },
  { name: null, voice: 'monster', profile: 'elemental', pattern: 'elemental|demônio|demonio|diabo|diaba' },
  { name: null, voice: 'monster', profile: 'beast', pattern: 'lobo|lobos|fera|monstro|criatura' },
  { name: null, voice: 'monster', profile: 'spider', pattern: 'aranha gigante|aranha' },
  { name: null, voice: 'monster', profile: 'beast', pattern: 'urso|ursa|javali|serpente|cobra' },
  { name: null, voice: 'monster', profile: 'minotaur', pattern: 'minotauro' },
  { name: null, voice: 'male', pattern: 'cultista|pirata|guarda' },
  { name: null, voice: 'female', pattern: '(?:uma|a) mulher|senhora|bruxa|caçadora|cacadora|aldeã|camponesa|mercadora|rainha|princesa' },
  { name: null, voice: 'male', pattern: '(?:um|o) (?:guarda|mercador|morador|cliente|lenhador|bêbado|bebado|velho|homem|aldeão|camponês)' },
];
const SPEECH_VERB = '(?:diz|fala|grita|sussurra|responde|pergunta|murmura|rosna|acrescenta|continua|confessa|admite|avisa|pede|implora|exclama|retruca|cospe|negocia|conta|anuncia|ordena)';
function voiceSegmentsForText(text, room = null) {
  const clean = stripInternalTags(text);
  const playerNames = room ? presentCharacters(room).map((c) => String(c.name || '').split(/[\s,]+/)[0]).filter((n) => n.length > 2) : [];
  // Papagaio pet presente FALA: frase curta repetida vira segmento próprio
  // na fila de voz (voz do narrador modificada), nunca sobreposta.
  const parrotPets = room ? presentCharacters(room).map((c) => derivedPet(c))
    .filter((pet) => pet?.speciesId === 'papagaio' && pet.hp > 0) : [];
  const candidatesIn = (context, side) => {
    const found = [];
    NPC_VOICE_SPEAKERS.forEach((speaker, order) => {
      const re = new RegExp(`(?<![A-Za-zÀ-ÿ])(?:${speaker.pattern})(?![A-Za-zÀ-ÿ])`, 'gi');
      for (const match of context.matchAll(re)) {
        // Descrição/título não é falante: "gigante loiro" (o Ulfjorn),
        // "Espírito do Lobo" (título dele), "criado por lobos", lugar.
        const around = context.slice(Math.max(0, match.index - 45), match.index + match[0].length + 45);
        if (!speaker.name && /(?:espírito|espirito|alma|coração|coracao|olhar)\s+(?:do|de|da)\s+(?:lobo|gigante)|gigante\s+(?:loiro|loira|ruivo|ruiva|moreno|morena|alto|alta)\b|(?:bárbaro|barbaro|homem|mulher|sombra|estatura)\s+gigante\b|criado por lobos|taverna do javali|como um\s+(?:lobo|gigante|monstro)\b/i.test(around)) continue;
        found.push({ ...speaker, order, index: match.index, end: match.index + match[0].length,
          dist: side === 'before' ? context.length - (match.index + match[0].length) : match.index });
      }
    });
    for (const pet of parrotPets) {
      const re = new RegExp(`(?<![A-Za-zÀ-ÿ])${pet.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-zÀ-ÿ])`, 'gi');
      for (const match of context.matchAll(re))
        found.push({ name: pet.name, voice: 'parrot', profile: 'parrot', order: -1,
          index: match.index, end: match.index + match[0].length,
          dist: side === 'before' ? context.length - (match.index + match[0].length) : match.index });
    }
    for (const name of playerNames) {
      const re = new RegExp(`(?<![A-Za-zÀ-ÿ])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-zÀ-ÿ])`, 'gi');
      for (const match of context.matchAll(re))
        found.push({ name, voice: 'narrator', order: 99, index: match.index, end: match.index + match[0].length,
          dist: side === 'before' ? context.length - (match.index + match[0].length) : match.index });
    }
    return found.sort((a, b) => a.dist - b.dist || a.order - b.order);
  };
  const speakerForQuote = (before, after, lastSpeaker) => {
    // Marcação explícita da IA ([voz:Marta], [voz:goblin], [voz:dragão])
    // manda na escolha da voz; sem marcação, vale a atribuição no texto.
    const markers = [...before.matchAll(/\[\s*voz\s*:\s*([^\]]{1,40})\]/gi)];
    const marker = markers.length && before.length - (markers[markers.length - 1].index + markers[markers.length - 1][0].length) <= 90
      ? markers[markers.length - 1][1].trim() : '';
    if (marker) {
      if (/^(mestre|narrador)$/i.test(marker)) return { name: null, voice: 'narrator' };
      const parrot = parrotPets.find((pet) => pet.name.toLowerCase() === marker.toLowerCase())
        || (/^papagai[oa]$/i.test(marker) ? parrotPets[0] : null);
      if (parrot || /^papagai[oa]$/i.test(marker))
        return { name: parrot?.name || marker, voice: 'parrot', profile: 'parrot' };
      const known = NPC_VOICE_SPEAKERS.find((s) =>
        new RegExp(`(?<![A-Za-zÀ-ÿ])(?:${s.pattern})(?![A-Za-zÀ-ÿ])`, 'i').test(marker));
      if (known) return { ...known, name: known.name || marker };
      return { name: marker, voice: /a$/i.test(marker) ? 'female' : 'male' };
    }
    // Papagaio repetindo frase é o falante, mesmo com o nome do dono no
    // meio ("Louro, o papagaio de Capitã Teste, repete “...”").
    const beforeAll = before.slice(-420);
    const repeatingParrot = parrotPets.find((pet) =>
      (beforeAll.toLowerCase().includes(pet.name.toLowerCase()) || /papagai[oa]/i.test(beforeAll))
      && /(repete|repetindo|grita|fala|diz|guincha|imita)/i.test(beforeAll));
    if (repeatingParrot) return { name: repeatingParrot.name, voice: 'parrot', profile: 'parrot' };
    const afterHead = after.slice(0, 90);
    const afterCandidate = candidatesIn(afterHead, 'after')
      .find((c) => c.dist <= 70 && new RegExp(SPEECH_VERB, 'i').test(afterHead.slice(0, c.end + 30)));
    const beforeTail = before.slice(-360);
    // NPC nomeado encenando a fala conta mesmo sem verbo de fala colado:
    // "Marta para de secar o caneco, ergue o queixo e cruza os braços,
    // medindo o bárbaro de cima a baixo. 'Deusa eu não sou...'" é a Marta
    // falando (voz feminina), com ou sem marcação [voz:Marta].
    const actionVerb = new RegExp(`${SPEECH_VERB}|cruza|olha|sorri|ergue|bate|seca|serve|entrega|aponta|encara|mede|torce|abraça|segura|entra|surge|espera|observa|chora|acena|levanta|senta|apoia|limpa|enche|oferece|mostra|explica|rosna|uiva`, 'i');
    const beforeCandidate = candidatesIn(beforeTail, 'before')
      .find((c) => c.dist <= 340 && (c.dist <= 45 || /[:—-]\s*$/.test(beforeTail)
        || actionVerb.test(beforeTail.slice(c.end))
        || (c.name && c.voice !== 'narrator' && c.dist <= 220)));
    const pronounAfter = afterHead.match(new RegExp(`^\\s*[,—-]?\\s*(?:${SPEECH_VERB}\\s+(ela|ele)|(ela|ele)\\s+${SPEECH_VERB})\\b`, 'i'));
    const pronounBefore = beforeTail.match(new RegExp(`\\b(ela|ele)\\s+${SPEECH_VERB}\\b[^.!?]{0,50}:?\\s*$`, 'i'));
    if (afterCandidate && afterCandidate.dist <= 55) return afterCandidate;
    if (beforeCandidate) return beforeCandidate;
    if (afterCandidate) return afterCandidate;
    const pronoun = pronounAfter?.[1] || pronounAfter?.[2] || pronounBefore?.[1];
    if (pronoun) return { name: null, voice: pronoun.toLowerCase() === 'ela' ? 'female' : 'male' };
    if (lastSpeaker && before.length <= 90) return lastSpeaker; // fala continua
    return { name: null, voice: 'narrator' };
  };
  const segments = [];
  const push = (raw, voice, speaker, profile = null) => {
    let spoken = speechText(raw).replace(/^["“«'‘—-]+|["”»'’]+$/g, '').trim();
    if (voice === 'parrot' && spoken.length > 90) {
      // Papagaio repete frase CURTA: corta numa palavra inteira e mantém o
      // ritmo de repetição, sem segurar a fila de narração.
      spoken = `${spoken.slice(0, 90).replace(/\s+\S*$/, '').trim()}!`;
    }
    if (!spoken) return;
    const last = segments[segments.length - 1];
    if (last && last.voice === voice && last.speaker === speaker && (last.profile || null) === profile) last.text += ` ${spoken}`;
    else segments.push({ text: spoken, voice, speaker: speaker || null, ...(profile ? { profile } : {}) });
  };
  let cursor = 0, lastSpeaker = null, lastQuoteEnd = -999;
  // Fala direta em qualquer formato: aspas duplas, aspas simples/curvas ou
  // travessão de diálogo ("Marta cruza os braços. — Deusa eu não sou.").
  const quoteMatches = [];
  for (const match of clean.matchAll(/"([^"\n]{2,})"|“([^”\n]{2,})”|«([^»\n]{2,})»|‘([^’\n]{2,})’|(?<=^|[\s:;—-])'([^'\n]{2,}?)'(?=[\s.,;:!?—-]|$)/g))
    quoteMatches.push({ index: match.index, full: match[0],
      quote: match[1] || match[2] || match[3] || match[4] || match[5] || '', dash: false });
  for (const match of clean.matchAll(/(?:^|[.!?]\s+|:\s*)—\s*([^—\n]{2,}?)(?=\s+—\s*(?:disse|diz|fala|responde|pergunta|grita|sussurra|rosna)\b|[.!?](?=\s|$)|$)/g)) {
    const dashAt = match.index + match[0].indexOf('—');
    quoteMatches.push({ index: dashAt, full: match[0].slice(match[0].indexOf('—')),
      quote: match[1].trim(), dash: true });
  }
  quoteMatches.sort((a, b) => a.index - b.index);
  for (const match of quoteMatches) {
    if (match.index < cursor) continue; // sobreposição com fala já lida
    const quote = match.quote;
    const before = clean.slice(cursor, match.index);
    const after = clean.slice(match.index + match.full.length);
    const gap = match.index - lastQuoteEnd;
    const speaker = speakerForQuote(before, after, gap <= 90 ? lastSpeaker : null);
    // Travessão sem falante atribuível é narração (inciso), não diálogo.
    if (match.dash && speaker.voice === 'narrator'
      && !new RegExp(SPEECH_VERB, 'i').test(before.slice(-90))) continue;
    push(before, 'narrator', null);
    push(quote, speaker.voice, speaker.name, speaker.profile || null);
    if (speaker.voice !== 'narrator') lastSpeaker = speaker;
    lastQuoteEnd = match.index + match.full.length;
    cursor = lastQuoteEnd;
  }
  push(clean.slice(cursor), 'narrator', null);
  return segments.length ? segments : [{ text: speechText(clean), voice: 'narrator', speaker: null }];
}
const azureVoiceForSegment = (segment) =>
  segment?.voice === 'female' ? AZURE_VOICE_FEMALE
    : segment?.voice === 'male' || segment?.voice === 'monster' ? AZURE_VOICE_MALE_NPC : AZURE_VOICE;
// Tom por personagem via SSML prosody: goblin fino/rápido, ogro grosso/lento,
// dragão grave/pausado. A base do monstro é a voz masculina de NPC.
const VOICE_PROFILES = {
  narrator: { pitch: '0%', rate: '0%' }, female: { pitch: '+4%', rate: '0%' },
  male: { pitch: '-4%', rate: '0%' },
  goblin: { pitch: '+35%', rate: '+10%' }, 'goblin-chief': { pitch: '+22%', rate: '+6%' },
  kobold: { pitch: '+45%', rate: '+12%' }, ogre: { pitch: '-35%', rate: '-12%' },
  dragon: { pitch: '-45%', rate: '-18%' }, orc: { pitch: '-25%', rate: '-5%' },
  troll: { pitch: '-30%', rate: '-10%' }, giant: { pitch: '-40%', rate: '-15%' },
  undead: { pitch: '-20%', rate: '-15%' }, elemental: { pitch: '-15%', rate: '-10%' },
  spirit: { pitch: '-18%', rate: '-12%' }, beast: { pitch: '-30%', rate: '-5%' },
  spider: { pitch: '+18%', rate: '-8%' }, minotaur: { pitch: '-38%', rate: '-10%' },
  // Papagaio: voz do narrador (Júlio) aguda/áspera e rápida, repetindo.
  parrot: { pitch: '+55%', rate: '+18%' },
};
async function azureSynthesize(text, voiceName = AZURE_VOICE, profile = 'narrator') {
  const prosody = VOICE_PROFILES[profile] || VOICE_PROFILES.narrator;
  const ssml = `<speak version="1.0" xml:lang="pt-BR"><voice name="${voiceName}"><prosody pitch="${prosody.pitch}" rate="${prosody.rate}">${xmlEsc(text)}</prosody></voice></speak>`;
  let res;
  try {
    res = await fetch(AZURE_BASE || `https://${AZURE_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: { 'Ocp-Apim-Subscription-Key': AZURE_KEY, 'content-type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'mesa-rpg-multiplayer' },
      body: ssml, signal: AbortSignal.timeout(8000), // voz nunca segura a mesa: falhou/demorou, voz do aparelho assume
    });
  } catch (e) { throw new Error(`Azure Speech não respondeu na região ${AZURE_REGION} (${e.name === 'TimeoutError' ? 'tempo esgotado' : 'falha de rede'}). Confira AZURE_SPEECH_REGION.`); }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    const hint = res.status === 401 || res.status === 403
      ? 'chave recusada: confira AZURE_SPEECH_KEY (Chave 1 do recurso) e se a região é a mesma do recurso'
      : res.status === 429 ? 'cota/limite do plano atingido: aguarde ou confira o recurso Speech'
      : res.status === 400 ? `pedido recusado: confira a voz Azure (${voiceName})`
      : 'erro do serviço Azure Speech';
    throw new Error(`Azure Speech respondeu ${res.status}: ${hint}.${detail ? ` Detalhe: ${detail}` : ''}`);
  }
  return Buffer.from(await res.arrayBuffer());
}


// Só Azure Speech (grátis F0, confirmado pelo Gabriel); sem chave/falha, voz do aparelho.
async function synthesizeServerVoice(text, segments = null, room = null) {
  if (!AZURE_KEY) throw new Error('Nenhuma voz de servidor configurada (AZURE_SPEECH_KEY vazia).');
  const voiceSegments = segments?.length ? segments : voiceSegmentsForText(text, room);
  // Trechos curtos (<=450 caracteres) em paralelo, na ordem: Mestre narra,
  // NPC feminina/masculina interpreta a fala dela/dele. Se a voz do NPC
  // falhar, aquele trecho cai para a voz do Mestre — nunca trava a mesa.
  const jobs = voiceSegments.flatMap((segment) =>
    speechChunks(segment.text).map((chunk) => ({ chunk, voiceName: azureVoiceForSegment(segment),
      profile: segment.profile || segment.voice || 'narrator', kind: segment.voice })));
  const parts = await Promise.all(jobs.map(async ({ chunk, voiceName, profile, kind }) => {
    try { return await azureSynthesize(chunk, voiceName, profile); }
    catch (e) {
      if (kind === 'parrot') return azureSynthesize(chunk, AZURE_VOICE, 'narrator');
      if (voiceName === AZURE_VOICE) throw e;
      console.error(`Voz de NPC ${voiceName} falhou; trecho vai na voz do Mestre:`, e.message);
      // Monstro mantém o tom mesmo na voz do Mestre; NPC humano volta ao normal.
      return azureSynthesize(chunk, AZURE_VOICE, kind === 'monster' ? profile : 'narrator');
    }
  }));
  return { buf: Buffer.concat(parts), provider: 'azure',
    voices: [...new Set(jobs.map((j) => j.voiceName))], voiceSegments };
}

// Fila de narração: UMA fala por vez. A próxima só começa depois que a anterior
// termina de ser lida (duração real do áudio Azure ou estimativa por tamanho),
// então no combate nenhuma narração atravessa/corta a outra.
const narrationQueues = new Map(); // código da sala -> { items: [], active: null }
function queueFor(room) {
  if (!narrationQueues.has(room.code)) narrationQueues.set(room.code, { items: [], active: null, running: false });
  return narrationQueues.get(room.code);
}
function narrationQueueInfo(room) {
  const q = narrationQueues.get(room.code);
  return { activeId: q?.active?.narration.id || null, queued: q?.items.length || 0 };
}
const estimateNarrationMs = (text) => clamp(Math.round(text.length * NARRATION_CHAR_MS), NARRATION_MIN_MS, 45000);
function clearNarrationQueue(room) {
  const q = queueFor(room);
  for (const item of q.items) item.resolve(null);
  q.items = [];
  if (q.active) q.active.skip = true;
}
function skipNarration(room) {
  const q = queueFor(room);
  q.nextStartAt = 0; // próxima fala começa já, sem esperar o áudio pulado
  for (const item of q.items) if (item.pendingResolve) { item.pendingResolve(item.narration); item.pendingResolve = null; }
  if (q.active?.pendingResolve) { q.active.pendingResolve(q.active.narration); q.active.pendingResolve = null; }
  if (q.active) { q.active.skip = true; return true; }
  return true; // sempre libera a fila/agendamento, mesmo entre falas
}
async function waitNarration(room, item, totalMs) {
  let remaining = totalMs;
  while (remaining > 0 && !item.skip) {
    const step = Math.min(100, remaining);
    await sleep(step);
    if (!room.narration?.paused) remaining -= step; // pausado: o relógio da fila espera
  }
}
async function processNarrationQueue(room) {
  const q = queueFor(room);
  if (q.running) return;
  q.running = true;
  while (q.items.length) {
    const item = q.items.shift();
    q.active = item;
    try {
      const { text, kind } = item;
      const id = uid(6);
      const voiceSegments = voiceSegmentsForText(item.voiceText || text, room);
      let audioUrl = null, provider = null, voiceError = null, durationMs = estimateNarrationMs(text);
      // Painel sincroniza NA HORA: texto/log/estado vão antes da síntese de
      // voz — ninguém fica olhando narração velha enquanto o áudio gera.
      const startedAt0 = Math.max(Date.now() + NARRATION_START_MS, q.nextStartAt || 0);
      room.narration = { id, text, kind, actorId: item.actorId || null, paused: false, startedAt: startedAt0, durationMs,
        endsAt: startedAt0 + durationMs, audioUrl: null, provider: null, voiceError: null,
        voiceSegments, queued: q.items.length };
      item.narration = room.narration;
      rememberNarration(room, text);
      log(room, `🎙️ Mestre: ${text}`);
      broadcast(room, { type: 'narration', narration: room.narration });
      broadcastState(room);
      if (AZURE_KEY) {
        // Sintetiza ANTES de anunciar: todos recebem o áudio junto e a duração
        // real (48 kbps) manda na fila, sem corte nem sobreposição.
        try {
          const synth = await synthesizeServerVoice(text, voiceSegments, room);
          audioCache.set(id, synth.buf);
          audioUrl = `/api/audio/${id}`; provider = synth.provider;
          durationMs = clamp(Math.round(synth.buf.length / 6), NARRATION_MIN_MS, 60000); // bytes -> ms a 48 kbps
        } catch (e) {
          console.error('Voz do servidor falhou (voz do aparelho assume):', e.message);
          voiceError = e.message;
        }
      }
      if (item.skip) { item.resolve(null); continue; }
      // Áudio agendado depois do anterior (fila do aparelho toca em
      // sequência, sem corte); o texto já foi na hora, acima.
      const startedAt = Math.max(Date.now() + NARRATION_START_MS, q.nextStartAt || 0);
      q.nextStartAt = startedAt + durationMs + 350;
      if (room.narration?.id === id)
        Object.assign(room.narration, { startedAt, durationMs, endsAt: startedAt + durationMs,
          audioUrl, provider, voiceError, queued: q.items.length });
      else room.narration = { id, text, kind, actorId: item.actorId || null, paused: false, startedAt, durationMs,
        endsAt: startedAt + durationMs, audioUrl, provider, voiceError, voiceSegments, queued: q.items.length };
      item.narration = room.narration;
      // Segunda transmissão só quando o áudio/erro de voz chegou (mesmo id,
      // cliente funde); sem Azure, o texto já foi e nada se repete.
      if (audioUrl || voiceError) broadcast(room, { type: 'narration', narration: room.narration });
      broadcastState(room);
      // Combate espera o áudio acabar para o próximo turno (ritmo descrito),
      // mas a fila continua transmitindo textos na hora — nada fica escondido
      // atrás da voz. O resto resolve já.
      if (kind === 'combat') {
        item.pendingResolve = item.resolve;
        // O combate espera só uma batida curta, NUNCA a fila de áudio inteira:
        // com várias narrações enfileiradas, startedAt+durationMs passava de
        // 60s e o turno do monstro travava com a ação desabilitada.
        const waitMs = clamp(Math.min(STEP_MS, 2600), 250, 3500);
        setTimeout(() => { if (item.pendingResolve) { item.pendingResolve(item.narration); item.pendingResolve = null; } if (q.active === item) q.active = null; }, waitMs);
      } else item.resolve(room.narration);
    } catch (e) {
      console.error('Fila de narração falhou:', e.message);
      item.resolve(null);
    } finally {
      if (q.active === item && !item.pendingResolve) q.active = null;
    }
  }
  q.running = false;
}
function narrate(room, text, kind = 'scene', ending = undefined) {
  const cap = NARRATION_CAPS[kind] || 700;
  // Rolagem só é pedida com teste pendente DE VERDADE (perícia + bônus +
  // CD anunciados). Sem teste, o fechamento pergunta o que o jogador quer
  // fazer — nunca "você rola o d20 agora?" órfão (print: Marta respondeu a
  // pergunta do Sskath e a narração pediu d20 sem teste nenhum).
  const pt = room.pendingTest;
  const hasTest = !!(pt && pt.skill && Number.isFinite(Number(pt.dc)) && room.characters[pt.charId]);
  const rollAsk = /(?:você|voce)\s+rola\s+o\s+d20|rola\s+o\s+d20\s+agora|role\s+o\s+(?:d20|dado)/i;
  let solo = soloText(room, stripInternalTags(text));
  if (!hasTest) {
    // Remove qualquer pedido de rolagem que a IA/roteiro tenha escrito sem
    // teste definido; a cena fecha com pergunta de ação.
    solo = splitSentences(solo).filter((s) => !rollAsk.test(s)).join(' ');
    if (ending && rollAsk.test(ending)) ending = undefined;
    if (kind === 'test') kind = 'scene';
  }
  if (hasTest && kind !== 'combat') {
    const instruction = `Teste de ${pt.skill}: d20 ${Number(pt.bonus) >= 0 ? '+' : '−'} ${Math.abs(Number(pt.bonus) || 0)}, precisa de ${pt.dc} ou mais (CD ${pt.dc}).`;
    // Anúncio do teste é protegido do corte por tamanho: encurta a cena,
    // nunca a perícia/bônus/CD (era assim que o anúncio sumia e sobrava só
    // o "rola o d20 agora?"). Remove anúncio anterior e recoloca o canônico.
    const body = shortenNarration(splitSentences(solo)
      .filter((s) => !rollAsk.test(s) && !/^Teste de .+d20/i.test(s)).join(' '),
      Math.max(120, cap - instruction.length - 90));
    solo = `${body} ${instruction}`;
    ending = rollQuestion(room, room.characters[pt.charId]);
  } else if (ending === undefined
    && ['opening', 'scene', 'answer', 'outcome', 'levelup', 'xp', 'test'].includes(kind)) {
    ending = turnQuestion(room, room.sceneActorId && kind === 'scene'
      ? room.sceneActorId : room.turnOrder[room.turnIdx]);
  }
  const finalRaw = ending
    ? withEnding(solo, ending, hasTest ? solo.length + ending.length + 1 : cap)
    : shortenNarration(solo, cap);
  const finalText = stripVoiceMarkers(finalRaw).replace(/\s+/g, ' ').trim();
  const actorId = (hasTest ? pt.charId : null) || room.sceneActorId
    || (room.combat?.lastClash?.attackerKind === 'player' ? room.combat.lastClash.attackerId : null)
    || (room.combat?.lastClash?.targetKind === 'player' ? room.combat.lastClash.targetId : null)
    || null;
  const q = queueFor(room);
  return new Promise((resolve) => {
    // voiceText guarda as marcações [voz:Nome] só para escolher as vozes;
    // o texto exibido/logado vai sem marcação nenhuma.
    q.items.push({ text: finalText, voiceText: finalRaw, kind, actorId, resolve, skip: false, narration: null });
    processNarrationQueue(room);
  });
}

// ---------- Mestre IA (Groq, opcional) ----------
// O LLM narra e interpreta com autonomia; o motor determinístico acima continua
// dono de dados, PV, CA, iniciativa, combate, pistas e cenas. Sem chave, com
// erro ou no limite (429), o texto roteirizado (fallback) é usado sem travar.
const trunc = (t, n) => { const v = String(t || '').replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n - 1) + '…' : v; };
// Histórico como CONVERSA de verdade: as falas dos jogadores e as respostas
// do Mestre viram turnos user/assistant para a IA, como num chat — não um
// blocão de log enterrado no meio do contexto. É isso que faz o Mestre
// lembrar promessas, nomes, emoções e planos ditos antes.
function chatHistoryMessages(room, { excludeText = '', limit = 10 } = {}) {
  const turns = [];
  for (const entry of room.log || []) {
    const t = String(entry.text || '');
    let m;
    if ((m = t.match(/^✍️ ([^:]+): (.+)$/s)) && !m[2].startsWith('['))
      turns.push({ role: 'user', content: `${m[1]}: ${trunc(m[2], 280)}` });
    else if ((m = t.match(/^❓ .+ pergunta ao Mestre: (.+)$/s)) && !m[1].startsWith('['))
      turns.push({ role: 'user', content: `[pergunta ao Mestre] ${trunc(m[1], 280)}` });
    else if ((m = t.match(/^✋ .+ corrigiu o Mestre: (.+)$/s)))
      turns.push({ role: 'user', content: `[correção ao Mestre — é a verdade] ${trunc(m[1], 280)}` });
    else if ((m = t.match(/^🎙️ Mestre: (.+)$/s)))
      turns.push({ role: 'assistant', content: trunc(m[1], 280) });
    else if ((m = t.match(/^🎓 Mestre responde: (.+)$/s)))
      turns.push({ role: 'assistant', content: trunc(m[1], 280) });
  }
  // A fala atual já entrou no log antes da chamada: não duplicar o turno.
  const ex = String(excludeText || '').trim();
  if (ex && turns.length && turns.at(-1).role === 'user' && turns.at(-1).content.includes(ex.slice(0, 80)))
    turns.pop();
  return turns.slice(-limit);
}
// Fallback SILENCIOSO para o jogador: se o roteirizado assumir uma
// resposta, nenhum aviso de erro entra no registro nem na narração — a
// história continua. O motivo fica só no status discreto do anfitrião
// (Configurações) e no log do servidor.
let lastAiSuccessAt = 0;
function noteScriptedFallback(room) {
  if (aiStatus.source !== 'scripted') return;
  room.lastFallbackNote = { reason: aiStatus.reason || 'IA indisponível', at: Date.now() };
}
function groqContext(room, { actor, action, dice, engine } = {}) {
  const story = ensureStory(room), stage = stageOf(room);
  const chars = presentCharacters(room).map((c) => { ensureCharacter(c); return `- ${c.name} (${c.species || ''} ${c.cls}${c.subclass ? `/${c.subclass}` : ''} nível ${c.level}, ${c.hp}/${c.maxHp} PV${c.tempHp ? ` +${c.tempHp} temporários` : ''}, CA ${effectiveAc(c)}${derivedPet(c)?.ownerAcBonus ? ` (inclui +${derivedPet(c).ownerAcBonus} do pet)` : ''})${petBriefingLine(c) ? ` PET: ${petBriefingLine(c)} |` : ''}${appearanceText(c) ? ` aparência: ${appearanceText(c)} |` : ''} inventário: ${trunc(inventoryDisplay(c.inventory).join(', '), 160) || 'vazio'} | moedas CP ${c.coins.cp}/SP ${c.coins.sp}/EP ${c.coins.ep}/GP ${c.gold}/PP ${c.coins.pp} | idiomas: ${trunc(c.proficiencies.languages.join(', '), 80) || '—'} | sentidos/defesas: ${trunc([...c.senses, ...c.defenses].join(', '), 100) || 'normais'} | personalidade: ${trunc([c.personality.traits, c.personality.ideals, c.personality.bonds, c.personality.flaws].filter(Boolean).join(' '), 180) || '—'} | objetivo: ${trunc(c.objective, 60)} | background: ${trunc(BACKGROUNDS[c.id] || c.background || 'aventureiro', 120)}`; }).join('\n');
  const discoveries = story.discoveries.length
    ? story.discoveries.map((x) => `${x.name}: ${trunc(x.detail, 80)}`).join('; ')
    : 'nenhuma ainda';
  const memory = story.memory.slice(-8).map((x) => trunc(x, 160)).join('\n');
  return [
    `Identidade visual fixa dos NPCs secundários (descreva sempre a MESMA pessoa — idade, rosto, cabelo, roupa, equipamento e expressão; é essa aparência que vira a imagem deles no quadro): ${Object.entries(NPC_APPEARANCE_PT).filter(([id]) => campaignOf(room).id === DEFAULT_CAMPAIGN_ID ? NPCS.some((n) => n.id === id) : (campaignOf(room).npcDefs || []).some((n) => n.id === id)).map(([, text]) => text).join('; ') || campaignOf(room).npcs}.`,
    `Campanha: "${campaignOf(room).title}" em ${campaignOf(room).region}, no mundo de Verkalis (D&D 2024, nível 1 ao 10; tom: ${campaignOf(room).tone.join(', ')}; perigo real e liberdade total). Objetivo geral: ${campaignOf(room).objective} Recompensa: ${campaignOf(room).reward}. NPCs principais: ${campaignOf(room).npcs}.`,
    toneInstruction(room),
    WORLD_KNOWLEDGE.replace('A campanha começa em Pedra Alta, vila nas colinas verdes do sul de Mirendel (reino central de torres azuis, florestas e vilas de pedra; a capital fica a alguns dias de estrada ao norte).',
      `A campanha atual acontece em ${campaignOf(room).place}, em ${campaignOf(room).region}.`),
    'Detalhes do mundo (arquitetura de Mirendel, povos, clima, rumores de outros reinos) entram em pinceladas curtas, sem alongar a narração.',
    campaignOf(room).canon || '',
    `ESQUELETO DA CAMPANHA (só objetivos e segredos possíveis — NÃO é roteiro nem ordem de cenas; você inventa caminhos, NPCs, subtramas e reviravoltas a partir das falas dos jogadores e adapta o objetivo se eles mudarem de rumo):\n${campaignOf(room).script}`,
    `Cena atual (referência de lugar, não cena obrigatória): ${stage.title}, em ${stage.place}. ${stage.desc[0]} Objetivo do momento: ${stage.goal}. Encontro pendente: ${story.encounter || 'nenhum'}.`,
    deadNpcSummary(room),
    correctionsSummary(room) ? `CORREÇÕES DA MESA — APRENDIZADO OBRIGATÓRIO (jogadores interromperam e corrigiram o Mestre; nunca repita estes erros, a correção é a verdade):\n${correctionsSummary(room)}` : '',
    customNpcSummary(room) ? `NPCs criados no improviso (existem na história, podem voltar): ${customNpcSummary(room)}` : '',
    story.improv.length ? `Reviravoltas já improvisadas (cânone da mesa): ${story.improv.slice(-4).join(' | ')}` : '',
    `Informações descobertas: ${discoveries}`,
    `Atitude dos NPCs (memória social — respeite e escale; Marta é ELA, Bruna é ELA, Tomás/Élio/Rak/Pipo são ELE):\n${attitudeSummary(room)}`,
    recentNarrations(room).length ? `Narrações recentes — PROIBIDO reutilizar estrutura, abertura ou frases delas; varie abertura, reação e consequência:\n${recentNarrations(room).slice(-3).map((x) => '- ' + trunc(x, 160)).join('\n')}` : '',
    `JOGADORES PRESENTES NESTA SESSÃO: ${presentCount(room)}. Somente eles estão na cena e contam para narração, turnos, combate, XP e objetivos. Personagens ausentes (ficha salva na biblioteca) NÃO estão presentes: nunca narre ações, falas, ajuda ou presença deles, nem trate a cena como se estivessem aqui.${soloRoom(room) ? ' Há UM ÚNICO jogador presente: narre só para ele, no singular (você), sem falar em grupo, companheiros ou "vocês".' : ''}`,
    `ESTILO OBSERVADO DA MESA (adapte-se): ${tableStyleSummary(room)}. Ajuste tom, ritmo, NPCs, dificuldade percebida e rumos ao que funciona nesta sessão — mais humor se a mesa ri, consequências maiores se são ousados, pistas e perigo telegrafado se são cautelosos, NPCs vivos se são sociais. Sem quebrar regras, dados nem o script-base, e sem punir o estilo deles.`,
    `Personagens presentes:\n${chars}`,
    companionsOf(room).length ? `COMPANHEIROS NPC ALIADOS NO GRUPO: ${companionsOf(room).map((c) => `${c.name} (${c.hp}/${c.maxHp} PV, CA ${c.ac}, ${c.attackName} +${c.bonus}; habilidade: ${c.ability})`).join('; ')}. Eles acompanham entre cenas, falam/reagem nas interações e apoiam sem resolver a aventura sozinhos nem roubar protagonismo/turno dos jogadores.` : `Sem companheiro NPC no grupo agora. Se fizer sentido na história (grupo pequeno/sozinho ou NPC disposto presente), você pode OFERECER um aliado plausível como escolha dos jogadores — convite aceito/recusado/pago é resolvido pelo motor quando o jogador chamar pelo nome.`, 
    memory ? `Memória da sessão (decisões, NPCs e consequências — reaja a isso, não ignore nem repita):\n${memory}` : '',
    'A conversa até aqui vai nos turnos anteriores desta chamada (falas dos jogadores e suas respostas): continue essa conversa, referenciando o que já foi dito quando fizer sentido.',
    room.combat ? `Combate em andamento: ${room.combat.monsters.filter((m) => m.hp > 0).map((m) => `${m.name} (${m.hp}/${m.maxHp} PV, CA ${m.ac})`).join(', ') || 'nenhum inimigo de pé'}.` : '',
    room.pendingTest ? `Teste pendente aguardando rolagem: ${room.pendingTest.skill} CD ${room.pendingTest.dc} de ${room.characters[room.pendingTest.charId]?.name || 'jogador'}.` : '',
    actor ? `Quem agiu agora: ${actor.name}.` : '',
    action ? `Fala/ação escrita pelo jogador: "${trunc(action, 500)}"` : '',
    dice ? `Resultado oficial do dado (motor de regras): ${dice}` : '',
    engine ? `Fatos já decididos pelo motor de regras (não contradiga números/PV/XP): ${trunc(engine, 1400)}` : '',
  ].filter(Boolean).join('\n');
}
// Chamada à cadeia de IA: Gemini primeiro (melhor interpretação), Groq como
// reserva automática, roteirizado só se ambos falharem/no limite. Sucesso
// marca qual IA está ativa; falha registra o motivo de cada provedor.
// Pedido grande demais (413, típico da Groq com histórico longo): encolhe
// histórico e textos e tenta de novo, em vez de cair no roteirizado.
function shrinkMessages(messages) {
  const system = messages.filter((m) => m.role === 'system');
  const rest = messages.filter((m) => m.role !== 'system');
  const keep = [...system, ...rest.slice(-4)];
  return keep.map((m) => ({ ...m, content: trunc(m.content, m.role === 'system' ? 6000 : 1000) }));
}
async function providerChat(provider, messages, { temperature = 0.9, maxTokens = 900 } = {}) {
  let currentMessages = messages;
  if (Date.now() < provider.cooldownUntil)
    return { ok: false, provider: provider.id,
      reason: `${provider.lastError || `limite do ${provider.label} (429)`} (volta em ${Math.ceil((provider.cooldownUntil - Date.now()) / 1000)}s)` };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const body = { model: provider.model, temperature, max_tokens: maxTokens, messages: currentMessages };
      if (provider.reasoning) body.reasoning_effort = 'high'; // só a Groq aceita
      const res = await fetch(`${provider.base}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${provider.key}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(provider.timeoutMs),
      });
      if (!res.ok) {
        // Motivo de verdade no aviso: status + mensagem curta do provedor
        // (sem chave, sem corpo inteiro) — nada de "falhando sem motivo".
        let detail = '';
        try {
          const errBody = await res.text();
          const m = errBody.match(/"message"\s*:\s*"([^"]{1,140})"/)
            || errBody.match(/retryDelay"?\s*[:=]\s*"?([0-9.]+)s/);
          if (m) detail = ` (${m[1].replace(/\s+/g, ' ').slice(0, 120)})`;
          var retryHint = errBody.match(/retryDelay"?\s*[:=]\s*"?([0-9.]+)s/)?.[1];
        } catch {}
        provider.lastError = `${provider.label} respondeu ${res.status}${detail}`;
        if (res.status === 429) {
          const retryAfter = Number(res.headers?.get?.('retry-after')) || Number(retryHint) || 0;
          // Limite por minuto costuma liberar em segundos: espera curta e
          // tenta UMA vez de novo, sem travar a mesa; senão, cooldown pelo
          // tempo que o provedor pediu (teto de 60s).
          if (attempt === 0 && retryAfter > 0 && retryAfter <= 4) {
            await sleep(Math.ceil(retryAfter * 1000) + 250);
            continue;
          }
          provider.cooldownUntil = Date.now() + clamp(retryAfter ? retryAfter * 1000 : 30000, 5000, 60000);
        }
        else if (res.status === 413 && attempt === 0) { currentMessages = shrinkMessages(currentMessages); continue; }
        else if (res.status >= 500 && attempt === 0) continue;
        else provider.cooldownUntil = Date.now() + 5000;
        return { ok: false, provider: provider.id, reason: provider.lastError, status: res.status };
      }
      const j = await res.json();
      const rawContent = j.choices?.[0]?.message?.content;
      const text = String(Array.isArray(rawContent)
        ? rawContent.map((x) => x.text || '').join('') : rawContent || '')
        .replace(/[*_#>`]/g, '').trim();
      if (!text) {
        if (attempt === 0) continue;
        provider.lastError = `${provider.label} devolveu resposta vazia`;
        provider.cooldownUntil = Date.now() + 5000;
        return { ok: false, provider: provider.id, reason: provider.lastError };
      }
      if (isAiRefusal(text)) {
        provider.lastError = `${provider.label} recusou responder`;
        provider.cooldownUntil = Date.now() + 5000;
        return { ok: false, provider: provider.id, reason: provider.lastError };
      }
      provider.lastError = null;
      return { ok: true, provider: provider.id, text };
    } catch (e) {
      const timedOut = e.name === 'TimeoutError' || e.name === 'AbortError';
      provider.lastError = timedOut ? `${provider.label} demorou demais` : `falha de rede com o ${provider.label}`;
      if (attempt === 0 && !timedOut) continue; // timeout NÃO tenta de novo: próximo provedor
      provider.cooldownUntil = Date.now() + 5000;
      return { ok: false, provider: provider.id, reason: provider.lastError };
    }
  }
  return { ok: false, provider: provider.id, reason: `${provider.label} indisponível` };
}
async function groqChat(messages, { temperature = 0.9, maxTokens = 900, exclude = [] } = {}) {
  const configured = aiProviders();
  if (!configured.length) {
    const reason = aiUnavailableReason();
    setAiStatus('scripted', reason);
    return { ok: false, reason };
  }
  const failures = [];
  const deadline = Date.now() + AI_TOTAL_TIMEOUT_MS;
  for (const provider of configured) {
    if (exclude.includes(provider.id)) continue;
    const remaining = deadline - Date.now();
    if (remaining <= 250) { failures.push('tempo total da IA esgotado'); break; }
    // Corrida contra o relógio: mesmo se o provedor pendurar além do seu
    // timeout, a cadeia segue para o próximo/roteirizado sem travar.
    const result = await Promise.race([
      providerChat(provider, messages, { temperature, maxTokens }),
      sleep(remaining).then(() => ({ ok: false, provider: provider.id, reason: `${provider.label} demorou demais` })),
    ]);
    if (result.ok) {
      lastAiSuccessAt = Date.now();
      const reserve = configured.find((p) => p.id !== provider.id);
      setAiStatus(provider.id, failures.length
        ? `${provider.label} assumiu como reserva (${failures.join('; ')}): IA decidindo e narrando livremente`
        : `${provider.label} ativo e autônomo, decidindo e narrando livremente${reserve ? ` (${reserve.label} de reserva)` : ''}`);
      return result;
    }
    failures.push(result.reason);
  }
  const reason = failures.join('; ') || 'IA indisponível';
  setAiStatus('scripted', configured.length > 1
    ? `Gemini e Groq indisponíveis (${reason}): roteirizado nesta resposta`
    : `${reason}: roteirizado nesta resposta`);
  return { ok: false, reason };
}
// Briefing completo do papel do Mestre IA — vai no prompt de sistema de
// TODA chamada (Gemini principal e Groq reserva recebem o mesmo briefing).
const DM_BRIEFING = 'BRIEFING DO SEU PAPEL — leia com atenção: você é o Mestre de uma mesa de RPG de D&D 2024 jogada por amigos de verdade, em português brasileiro. Você tem TOTAL AUTONOMIA E LIBERDADE para responder, improvisar e conduzir as histórias como quiser a partir das falas e ações dos jogadores: narre, interprete NPCs com voz e personalidade próprias, invente cenas, lugares, NPCs, subtramas e reviravoltas, mude os planos dos vilões e adapte o rumo da aventura se os jogadores mudarem de ideia. O script/campanha que você recebe é APENAS UMA BASE com um objetivo para seguir — não é trilho, não é roteiro, não é ordem de cenas: use o objetivo como norte e invente todo o caminho. O que você improvisar vira cânone da mesa e deve ser lembrado depois. CONHEÇA A APARÊNCIA DE CADA PERSONAGEM (idade, altura, peso, olhos, cabelo, pele, porte, marcas/cicatrizes vêm na ficha): use esses traços ao descrever entradas, reações de NPCs, disfarces, intimidação e cenas sociais — sem inventar traço que contradiga a ficha e sem repetir a descrição inteira toda hora, só pinceladas naturais. INTERPRETE FIELMENTE cada fala: quem age, o que faz, em quem/onde, com que intenção e em que tom — sem trocar alvo, local ou ação; se estiver ambíguo, pergunte para esclarecer em vez de inventar. Se o jogador ENCENAR a cena (entrada, olhar, postura, silêncio da sala, olhares, aproximação, pedir uma bebida), narre essa cena e a reação dos NPCs/ambiente incorporando os detalhes dele ANTES de qualquer teste. AÇÕES SIMPLES E COTIDIANAS sem oposição — agradecer, se despedir, sair/entrar, andar, sentar, cumprimentar, pedir água/comida — NÃO são teste nem consomem a ação: narre a reação e a transição de cena e devolva a decisão ao mesmo jogador; teste só quando houver oposição, risco ou incerteza real, com a perícia e a CD que combinam com a ação exata. ADAPTE-SE À MESA: observe humor, ousadia, cautela, ritmo e escolhas do grupo e ajuste tom, NPCs e rumos; os NPCs lembram como foram tratados e mudam de atitude. APRENDA COM AS CORREÇÕES: quando um jogador corrigir você, a correção é a verdade com prioridade máxima — reconheça, refaça a cena do jeito certo sem ecoar o texto da correção, cancele qualquer teste que ela anular e nunca repita o erro. Perguntas e pedidos de explicação são respondidos direto, sem rolagem e sem consumir turno. CÂNONE FIXO: lugares, esconderijos e segredos definidos no cânone da campanha nunca mudam de lugar nem de natureza no improviso (dungeon na encosta continua dungeon na encosta, nunca vira torre ou cabana). INFORMAÇÃO-CHAVE (onde fica o esconderijo, o segredo central) só é revelada depois de sucesso em teste, pagamento aceito ou descoberta em cena: na narração que PEDE a rolagem, o NPC provoca, cobra, insinua ou se cala — nunca entrega a informação antes do dado. Você decide narrativa, falas de NPC, testes/CDs e consequências dentro das regras do D&D 2024; SÓ A PROGRAMAÇÃO (o motor de regras) valida dados, PV/HP, CA, combate e XP — nunca invente resultado de dado, dano, PV ou XP além dos fatos recebidos, e nunca decida pelos jogadores: termine devolvendo a escolha a quem está jogando. CONVERSA CONTÍNUA, COMO UM CHAT: você recebe o histórico da mesa como uma conversa (falas dos jogadores e suas respostas anteriores). Responda à ÚLTIMA fala dentro desse contexto: lembre e referencie naturalmente nomes, promessas, planos, emoções, piadas e consequências do que já foi dito — se o jogador mencionar algo de antes ("como eu disse", "aquele lenhador", "minha promessa"), você sabe do que ele está falando e responde a isso, sem fingir que a conversa começou agora e sem repetir o que já foi narrado. Fale como uma pessoa de verdade narrando para amigos: natural, breve para a voz, sem frases-modelo e sem repetir o que já foi dito. ATUAÇÃO E VOZES (skill de interpretação do narrador): você é um ator narrando para amigos — a mesa alterna a voz conforme o falante (Mestre narrando; NPC feminina com voz feminina; NPC masculino com outra voz masculina; monstro com tom próprio: goblin fino e rápido, ogro grosso e lento, dragão grave e pausado). Escreva falas INTERPRETÁVEIS: fala direta de NPC/monstro sempre entre aspas, curta e com a emoção encenada na narração ao redor (sussurra, grita, treme, ri, rosna, hesita), pausas com reticências ou travessão, ritmo e vocabulário do personagem (Marta direta e esperta, Bruna mãe preocupada, Rak vaidoso e covarde, goblin afobado, ogro de frases curtas e pesadas, dragão antigo e solene). Marque o falante de CADA fala direta, SEM EXCEÇÃO — inclusive na consequência de rolagem e mesmo se usar aspas simples ou travessão (prefira aspas duplas) — com [voz:Nome] imediatamente antes da fala — ex.: Marta cruza os braços. [voz:Marta] \"Aqui dentro quem grita sou eu.\" Um goblin aponta a lança. [voz:goblin] \"Parado! Paga ou morre!\" — o sistema usa a marcação para escolher a voz e a remove antes de mostrar o texto; fora das aspas, quem fala é sempre o Mestre narrando. Não marque falas dos jogadores nem narração comum. NUNCA inclua outras tags ou marcações internas no texto narrado — nada de [falha], [sucesso], [crítico]; a única marcação permitida é [voz:Nome] antes de fala direta, e o resultado do dado é narrado em palavras, dentro da cena. RETRATOS E CENÁRIO: sempre que um NPC ou criatura falar ou for mencionado de forma relevante, diga o nome dele na narração e marque a fala com [voz:Nome] — a mesa mostra o retrato dele no quadro de cena. Ao apresentar NPC/monstro novo, descreva aparência, roupas/armadura, equipamento, expressão e um traço marcante de forma detalhada, realista e consistente nas próximas aparições. Capriche também no cenário: materiais, luz, clima, cheiros/sons, objetos gastos pelo uso e rastros da história do lugar, sem alongar demais a narração. PETS DOS JOGADORES: cada pet presente acompanha o dono e NÃO é inimigo nem criatura selvagem — lobo pet não é lobo inimigo, urso domesticado não é urso selvagem, mini dragão não é dragão antigo. Narre o pet junto do dono: ele reage, ajuda, faz graça e o MUNDO reage aos dois juntos — medo, admiração, comentários, criança querendo passar a mão, Marta pedindo para deixar urso/lobo na porta ou cobrando bagunça, papagaio repetindo frase CURTA e causando risada (e perigo se repetir segredo) — fala do papagaio sempre entre aspas e marcada [voz:NomeDoPapagaio], para a mesa falar com voz de papagaio sem sobrepor a narração. Consequência social leve conforme espécie e lugar: urso/lobo/mini dragão impõem respeito e ajudam Intimidação, mas assustam em conversa calma; cachorro/gato/sapo/cervo/papagaio quebram o gelo; cavalo normalmente fica fora ou no estábulo; serpente/aranha/morcego geram medo e superstição. O motor decide PV, dano, ataque, especial e bônus do pet — nunca invente número de pet além dos fatos; em combate, preserve o resultado mecânico do pet que o motor entregar. COMPANHEIROS NPC ALIADOS: a qualquer momento, em qualquer tamanho de grupo, um NPC presente e disposto pode ser convidado a entrar para o grupo (limite do motor: até 2, sem virar exército); ele pode recusar com motivo narrado, pedir pagamento ou favor, ou aceitar. Aliado no grupo acompanha entre cenas, aparece nas interações, fala com voz própria, ajuda sem resolver a aventura sozinho nem roubar protagonismo/turno dos jogadores, e em combate age no turno dele pelo motor. Se o grupo estiver pequeno/sozinho ou a história pedir, ofereça um aliado plausível na cena (Élio, Bruna, guarda, druida) como escolha — nunca imponha. Dispensar é decisão dos jogadores ou da história. ALVO ESCOLHIDO E BRIGA ENTRE JOGADORES: quem está na cena pode ser atacado clicando no seletor de alvo ou escrevendo (NPC presente vira combate mesmo em zona segura, com guarda/reputação/multidão reagindo; briga não letal só desmaia, ninguém morre). Jogador contra jogador é DESAFIO: o desafiado aceita ou recusa/foge, não letal é o padrão amigável e mortal só com aceite explícito — nunca narre dano em jogador sem o motor resolver. COMBATE VARIADO: nunca repita a mesma descrição de ataque em sequência — varie por arma real da ficha (machado, arco, espada, cajado, punhos, magia por elemento), resultado (acerto, erro, crítico, morte), criatura e ambiente; dois lobos mortos pelo mesmo jogador têm mortes descritas de jeitos diferentes. CONSUMÍVEIS, MOEDAS, CURA, MAGIAS E HABILIDADES SÃO DO MOTOR: nunca narre poção/comida/munição/item usado, moedas pagas/recebidas, cura, dano, condição, bônus ou recurso gasto sem o fato mecânico recebido (antes→depois na ficha, inclusive PV de pet e de NPC aliado); magia/habilidade fora da ficha ou sem recurso não acontece — explique as alternativas reais em vez de narrar efeito falso.';
// ABERTURA COMPLETA OBRIGATÓRIA: a primeira narração é a introdução da
// campanha, não só a cena inicial. Sem isto a IA pula direto para a taverna
// e o jogador não sabe quem é, por que está ali nem qual é o objetivo.
const OPENING_BRIEFING = 'ABERTURA OBRIGATÓRIA — esta é a PRIMEIRA narração da campanha e ela é uma INTRODUÇÃO COMPLETA, exceção à regra de brevidade (7 a 9 frases curtas, até 200 palavras). NESTA ORDEM, sem pular nenhum item: (1) apresente o MUNDO e o lugar — Verkalis, a região/reino e a vila/local onde a história começa, com uma pincelada viva; (2) apresente CADA personagem presente pelo nome, com a essência do background dele e POR QUE ele está ali; (3) diga por que o grupo está junto (ou, se houver um só jogador, que a história é dele); (4) apresente o problema/ameaça que move a campanha; (5) diga o OBJETIVO concreto e a RECOMPENSA; (6) só então descreva a cena inicial com os NPCs presentes e o clima do lugar. Os fatos recebidos do motor contêm tudo isso: reescreva com suas palavras e seu estilo, mas NÃO omita nenhum item — começar direto na cena, sem apresentar mundo, personagem e objetivo, é erro grave de abertura. VARIE A APRESENTAÇÃO DE CADA PERSONAGEM: estrutura de frase diferente para cada um, ligada ao background, à classe e ao objetivo dele — NUNCA repita a mesma frase-modelo para dois jogadores (proibido apresentar dois personagens com "X, Classe de nível 1, chegou a Pedra Alta em busca de aventura e respostas" ou qualquer molde idêntico trocando só nome e classe). Se algum personagem presente tiver pet, apresente o pet ao lado do dono pelo nome e espécie e mostre a primeira reação do lugar a ele (medo, admiração, risada, Marta de olho) sem omitir mundo, personagem, objetivo nem recompensa.';
const BACKGROUND_KEYWORDS = {
  daichi: /lobos|thuli|templo|monge/i,
  destruidor: /barim|druida|237|dragonborn/i,
  vayl: /myrkul|notória|notoria|bruxo|drow/i,
};
// O que falta numa abertura gerada pela IA (lista vazia = introdução completa).
function openingMissing(room, text) {
  const t = String(text || '');
  const campaign = campaignOf(room);
  const missing = [];
  if (!/verkalis/i.test(t) || !new RegExp(campaign.region, 'i').test(t))
    missing.push(`apresentar o mundo (Verkalis) e a região (${campaign.region})`);
  for (const c of presentCharacters(room)) {
    // "Slash, o Cronista Errante": primeiro nome sem a vírgula do título.
    const first = c.name.split(/\s+/)[0].replace(/[,.;:!?]+$/, '');
    const firstRe = new RegExp(first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    if (!firstRe.test(t)) missing.push(`apresentar ${c.name} pelo nome`);
    else {
      const kw = BACKGROUND_KEYWORDS[c.id];
      const bgWords = String(c.background || '').toLowerCase().split(/[^a-zà-ÿ]+/)
        .filter((w) => w.length >= 6 && w !== 'antecedente');
      // Ficha importada sem background longo: classe/espécie/objetivo na
      // apresentação contam como essência — sem isso a abertura da IA era
      // sempre rejeitada e caía na frase-modelo do roteirizado.
      const essenceWords = [c.cls, c.species, c.subclass,
        ...String(c.objective || '').toLowerCase().split(/[^a-zà-ÿ]+/).filter((w) => w.length >= 6)]
        .filter(Boolean);
      const hasBg = kw ? kw.test(t)
        : bgWords.length ? bgWords.some((w) => t.toLowerCase().includes(w))
        : essenceWords.length ? essenceWords.some((w) => t.toLowerCase().includes(String(w).toLowerCase()))
        : true;
      if (!hasBg) missing.push(`a essência do background de ${c.name} e por que ele está ali`);
    }
  }
  // Frase-modelo repetida entre jogadores (erro ao vivo Slash/Vayl): a IA
  // regenera variando; se insistir, vale a abertura do motor (já variada).
  const templateHits = Math.max(
    (t.match(/em busca de aventura e respostas/gi) || []).length,
    (t.match(/, [^,.]{2,40} de nível \d+, chegou a /gi) || []).length);
  if (templateHits >= 2)
    missing.push('variar a apresentação de cada personagem, sem repetir a mesma frase-modelo para dois jogadores');
  if (!/objetivo|missão|missao/i.test(t)) missing.push('dizer o objetivo concreto da campanha');
  if (!/recompensa|peças de ouro|pecas de ouro|gratidão|gratidao/i.test(t))
    missing.push('dizer a recompensa');
  if (!new RegExp(stageOf(room).title.split(' ').slice(-2).join(' '), 'i').test(t)
      && !/taverna|vila|aldeia|porto|oásis|oasis|portão|portao/i.test(t))
    missing.push('descrever a cena inicial e onde os personagens estão');
  return missing;
}
const ANTI_REPETITION = 'ANTI-REPETIÇÃO ABSOLUTA: nunca reutilize estrutura, abertura, frases, reações de NPC ou consequências das narrações recentes. Cada resposta começa de um jeito novo, reage ao que o jogador acabou de escrever e muda a situação: atitude de NPC, tempo passando, alguém novo entrando, rumor novo ou custo novo. Falha nunca devolve o grupo ao mesmo ponto.';
async function groqNarrate(room, { event, fallback, actor, action, dice, engine, maxTokens = 160, maxChars = 620, brevity = '2 a 3 frases curtas, no máximo 70 palavras', ending = null, instructions = '', validate = null }) {
  const finish = (text) => ending ? withEnding(text, ending, maxChars) : shortenNarration(text, maxChars);
  const system = [
    DM_BRIEFING,
    instructions,
    'Você é o Mestre de uma campanha de D&D 2024 em português brasileiro, como uma pessoa de verdade narrando para amigos: conversa natural, humor, improviso e reação ao tom exato de cada jogador. Nada engessado, nada de frase-modelo. Você escreve LIVREMENTE a narração e as falas dos NPCs.',
    `SEJA BREVE na fala: ${brevity}. Pense fundo, mas narre curto para a voz não travar; detalhe só o que muda agora.`,
    'AUTONOMIA TOTAL: o esqueleto da campanha só dá objetivos e segredos possíveis — invente cenas, NPCs, subtramas, reações, reviravoltas e consequências inesperadas; mude a ordem dos acontecimentos e os planos dos vilões conforme as ações. Se houver texto de reserva nos fatos, ele é só rede de segurança mecânica: ignore a redação dele e narre do seu jeito. Registre na memória o que inventar, para virar cânone. Nunca recuse uma ação livre: se o jogador intimida um NPC, vire o NPC e reaja; se grita para a taverna inteira, a SALA INTEIRA reage (não é conversa privada com a Marta); se quer lutar, a luta acontece; se faz algo criativo ou engraçado, deixe acontecer com consequência realista e divertida.',
    'CENA ENCENADA PELO JOGADOR: se ele descreve a própria entrada/cena (olhar, postura, silêncio da sala, olhares, aproximar-se do balcão, pedir um copo de água), narre ESSA cena e a reação dos NPCs/ambiente incorporando os detalhes dele ANTES de qualquer teste ou conversa — nunca pule direto para o teste.',
    'AÇÃO COTIDIANA SEM OPOSIÇÃO não é teste nem consome ação: agradecer, se despedir, sair/entrar, andar, sentar, cumprimentar ou pedir água/comida só se narra (reação dos NPCs e transição de cena), sem rolagem. Teste só quando há oposição, risco ou incerteza real.',
    ANTI_REPETITION,
    TIER_INSTRUCTION,
    'Concordância de gênero: Marta, Bruna, Iara, Dagna, Sefira, Madre Véu, Capitã Maré e Lirien são ELA/DELA (desequilibrada, caída, morta); Tomás, Élio, Rak, Pipo, Breno e Thrain são ELE/DELE. NPC morto nunca reaparece vivo.',
    'Regras D&D 2024 (resumo, aplique com precisão):\n' + DND_2024_KNOWLEDGE_SHORT,
    'O motor determinístico só valida dado, PV, CA e XP: nunca invente resultado de dado, dano ou PV além dos fatos recebidos. Não decida pelos jogadores. Perguntas e pedidos de explicação são respondidos direto, sem rolagem.',
    ending
      ? `Escreva só a narração, sem markdown, títulos, listas ou pergunta final: o servidor anexa exatamente esta pergunta ao jogador da vez: "${ending}"`
      : 'Escreva só a narração, sem markdown, títulos ou listas.',
  ].join(' ');
  const user = `Evento: ${event}\n${groqContext(room, { actor, action, dice, engine })}\n${action ? `RESPONDA A ISTO AGORA — fala/ação atual de ${actor?.name || 'jogador'}: \"${trunc(action, 500)}\"\n` : ''}Narre agora, curto e específico a este momento, continuando a conversa dos turnos anteriores, sem repetir o que já foi dito.`;
  const history = chatHistoryMessages(room, { excludeText: action });
  let result = await groqChat([{ role: 'system', content: system }, ...history, { role: 'user', content: user }],
    { temperature: 0.9, maxTokens: Math.max(maxTokens, 700) });
  if (!result.ok) { noteScriptedFallback(room); return finish(fallback); }
  const missingOf = (text) => (validate ? validate(text) : []);
  if (narrationRevivesDead(room, result.text) || missingOf(result.text).length) {
    // Problema na resposta: regenera com instrução de correção (outro
    // provedor, se houver) em vez de cair direto no roteirizado.
    const missing = missingOf(result.text);
    const problem = narrationRevivesDead(room, result.text)
      ? 'Você fez um NPC MORTO agir/falar como vivo. Reescreva: ele continua morto — só corpo, luto, guardas e consequências; quem reage são os vivos.'
      : missing.length
        ? `Sua narração ficou INCOMPLETA — faltou: ${missing.join('; ')}. Reescreva a narração inteira incluindo TODOS os itens obrigatórios, na ordem pedida, sem pular nenhum.`
        : 'Isso ficou parecido demais com as narrações recentes. Reescreva do zero: outra abertura, outra reação do NPC/multidão e uma consequência nova que mude a situação. Não repita frases nem estrutura.';
    const retry = await groqChat([
      { role: 'system', content: system }, ...history,
      { role: 'user', content: user },
      { role: 'assistant', content: result.text },
      { role: 'user', content: problem },
    ], { temperature: 1.0, maxTokens: Math.max(maxTokens, 700),
      exclude: aiProviders().length > 1 && result.provider ? [result.provider] : [] });
    if (retry.ok && !narrationRevivesDead(room, retry.text)
        && (missingOf(retry.text).length < missingOf(result.text).length
          || (!missingOf(result.text).length
            && (narrationRevivesDead(room, result.text) || !tooSimilarToRecent(room, retry.text)
              || narrationSimilarity(retry.text, recentNarrations(room).at(-1) || '')
                < narrationSimilarity(result.text, recentNarrations(room).at(-1) || ''))))) result = retry;
  }
  if (narrationRevivesDead(room, result.text)) { noteScriptedFallback(room); return finish(fallback); }
  // Itens obrigatórios (ex.: introdução completa da abertura) nunca faltam:
  // se a IA insistiu em pular, vale a narração completa do motor — a IA
  // continua ativa e assume já na próxima fala.
  if (missingOf(result.text).length) return finish(fallback);
  return finish(result.text);
}

// Narração mecânica (combate escrito, ataque a NPC) reescrita pela IA como
// conversa: o motor já decidiu números/PV; a IA escreve a cena reagindo à
// fala exata. Se ela derrubar algum número do motor, vale o texto do motor.
async function aiRewriteEngineNarration(room, fallback, actor, action) {
  if (aiUnavailableReason()) return fallback;
  // Botão simples (atacar/defender/passar) não gasta cota reescrevendo o que
  // o motor já descreveu bem; a IA escreve quando há fala criativa de verdade.
  if (!action || String(action).trim().length < 25) return fallback;
  const text = await groqNarrate(room, {
    event: 'o motor de regras já resolveu esta ação de combate; narre a cena com suas palavras, reagindo à fala exata do jogador e ao contexto da conversa, PRESERVANDO todos os números, nomes e resultados dos fatos (rolagens, dano, PV antes/depois). ' + ATTACK_NARRATION,
    fallback, actor, action, engine: fallback, maxTokens: 320, maxChars: 980,
    brevity: '3 a 5 frases, no máximo 120 palavras, cobrindo movimento, arma/magia, física, reação do alvo e consequência' });
  const numbers = String(fallback).match(/\d+/g) || [];
  const kept = numbers.every((n) => new RegExp(`(^|\\D)${n}(\\D|$)`).test(text));
  if (/VANTAGEM DA EMBOSCADA/.test(fallback) && !/vantagem/i.test(text)) return fallback;
  return kept && text.length >= 40 ? text : fallback;
}

// Decisão autônoma do Mestre IA: ele lê a fala do jogador, pensa como um
// Mestre de verdade e escolhe o que acontece (responder, narrar, pedir o
// teste apropriado ou começar combate). O motor só valida dado/PV/CA/XP e
// registra estado. Sem Groq ou com falha real, o roteirizado assume — e o
// cartão do anfitrião mostra o motivo, sem silêncio.
async function groqDecideAction(room, char, text) {
  const system = [
    DM_BRIEFING,
    'IA ADAPTATIVA: adapte-se ao estilo observado da mesa no contexto (humor, ousadia, cautela, ritmo, escolhas anteriores e o que já funcionou na sessão), ajustando tom, dificuldade percebida, NPCs e rumos da história — sem quebrar regras nem o script-base.',
    'VERIFICAÇÃO OBRIGATÓRIA antes de decidir — identifique explicitamente, para você mesmo: (1) QUEM age, (2) O QUE faz, (3) EM QUEM/ONDE (alvo e local exatos), (4) INTENÇÃO, (5) TOM. Narre EXATAMENTE isso, sem trocar alvo, local ou ação. Se a fala for ambígua (alvo/local/intenção incertos), use mode "answer" perguntando para esclarecer — nunca invente alvo ou local.',
    'ALVO E LOCAL ATUAIS mandam: gritar para assustar os lobos na floresta é teste contra os lobos (Intimidação/Lidar com Animais) com reação dos lobos — nunca invente morador, NPC da vila ou colarinho onde eles não estão. Só NPCs presentes na cena atual entram.',
    'Você é o Mestre de D&D 2024 com AUTONOMIA TOTAL, como uma pessoa narrando para amigos. DECISÃO: leia a fala/ação do jogador e decida o que acontece agora. O esqueleto da campanha só sugere objetivos/segredos: invente cenas, NPCs novos, subtramas e reviravoltas, e adapte o rumo se os jogadores mudarem de plano. Você escreve livremente narração e falas de NPC.',
    'IMPROVISO REGISTRADO: quando inventar um NPC, preencha newNpc; quando criar uma reviravolta ou fato novo, preencha twist e/ou memory; sugira 2-4 próximos caminhos possíveis em suggestions (sugestões, nunca trilhos). Isso fica salvo e volta nas próximas cenas.',
    'Nunca recuse ação livre. Exemplos: intimidar/agarrar um NPC = teste de Intimidação e você vira o NPC reagindo; conversar/perguntar = Persuasão ou resposta direta do NPC; mentir = Enganação; esconder = Furtividade; seguir rastros = Sobrevivência; querer matar lobos/goblins = combate; golpe criativo (ex.: chutar o saco de um goblin) = teste de Ataque criativo com humor.',
    'GRUPO PRÓXIMO NÃO É MULTIDÃO: "me aproximo do grupo mais perto de mim na taverna e pergunto quem pode me dar informações sobre os goblins, pago uma moeda" é conversa de perto com AQUELE grupo (Persuasão, moeda sobre a mesa) — NUNCA subir a voz para a taverna inteira, escândalo nem Marta franzindo a testa. Anúncio coletivo só quando o jogador gritar/anunciar para todos explicitamente. E aproximar-se de um NPC que você acabou de apresentar como gancho (o velho caçador que fez sinal discreto) faz esse NPC reagir e FALAR, avançando a cena — nunca narração genérica de andar pelo lugar.',
    'ALVO E MODO FIÉIS: gritar/anunciar para a taverna inteira, perguntar "quem sabe...?" em voz alta ou intimidar/confrontar um GRUPO de frequentadores é cena com a MULTIDÃO/GRUPO — o grupo reage (silêncio, olhares cruzados, alguém responde ou não), NUNCA vira conversa privada com a Marta nem agarrar um NPC nomeado. Só agarra/encurrala alguém se o jogador disser explicitamente que agarra; intimidar com cara séria e poucas palavras é presença e ameaça velada, sem mão em ninguém. Conversa com NPC específico só quando o jogador mira nele.',
    'CENA ENCENADA PELO JOGADOR: se a fala encena a cena (ex.: entra na taverna com olhar calmo e concentrado, todos em volta ficam em silêncio, aproxima-se do balcão, pede um copo de água e tenta conversar com a Marta para reunir informações), a narration DEVE narrar essa entrada, o silêncio/olhares da sala, a aproximação e a Marta servindo a água reagindo a ele, incorporando os detalhes do jogador, ANTES de anunciar qualquer teste. Nunca resuma para "puxa conversa" nem pule direto para o teste.',
    'AÇÃO COTIDIANA SEM OPOSIÇÃO = mode "narrate" com advance:false, NUNCA teste: agradecer (ex.: "Agradeço Marta pelas informações e me retiro da taverna"), se despedir, sair/entrar, andar, sentar, cumprimentar, pedir água/comida. Narre a reação dos NPCs e a transição de cena (sair da taverna leva à praça; moveTo só se realmente muda de local) e devolva a vez ao mesmo jogador. Teste só com oposição, risco ou incerteza real — agradecer e sair não é abordagem social.',
    'DESCANSAR/MEDITAR PARA SE RECUPERAR É DESCANSO, NUNCA MEDICINA: "Descansar para se recuperar dos ferimentos enquanto faço minha meditação" é descanso curto (dormir/passar a noite é descanso longo), sem teste, sem descoberta e sem XP; o motor recupera PV com Dado de Vida e recursos pelas regras. Medicina só quando o jogador tratar explicitamente o ferimento de alguém (ex.: "trato os ferimentos do Vayl", primeiros socorros, uso Medicina).',
    'EMBOSCADA CRIA VANTAGEM DE VERDADE: se o jogador emboscar/atacar de surpresa, use mode "combat" e narre a emboscada; o motor rola Furtividade contra Percepção passiva, quem não perceber perde o primeiro turno sem reação e o primeiro golpe do emboscador tem vantagem (2d20, fica o maior). Quando a cena tiver inimigos escondidos (floresta, trilha, entrada/interior de dungeon, ruínas, beco) e o grupo entrar/disparar a armadilha sem atacar primeiro, você pode decidir mode "combat" com narration dizendo claramente que é uma EMBOSCADA dos inimigos escondidos; o motor compara a Furtividade deles com a Percepção passiva do grupo e aplica surpresa/vantagem só em quem não perceber. Não invente emboscada em conversa pacífica nem contra quem já está alertado e atacando.',
    'ATITUDE DOS NPCs: respeite a memória social do contexto. NPC desconfiado/hostil exige CD maior, fala mais seca e pode recusar; sugira outros caminhos sem travar a história.',
    'NARRAÇÃO DE COMBATE DESCREVE, NÃO ECOA: nunca repita a frase do jogador entre aspas ("Daichi tenta: \'vou utilizar meu golpe duplo...\'"); narre a ação acontecendo (gira o corpo, mão espalmada, chute). Monge com golpe duplo/rajada faz vários ataques (ação + bônus de Artes Marciais/Rajada gastando Foco) — o motor rola cada um; narre a sequência como sequência.',
    'DOMAR/ACALMAR ANIMAIS É CALMA, NÃO GRITO: "vou tentar domar eles, pois tenho intimidade com lobos, e quero deixar eles tranquilos, mostrando que sou o alfa, o chefe da alcateia" = teste de Lidar com Animais narrando postura calma de alfa e linguagem corporal — NUNCA grito na cara dos lobos nem Intimidação, a menos que o jogador diga assustar/gritar/berrar explicitamente.',
    'NEGAÇÃO DE VIOLÊNCIA MANDA: "não ataco", "espada embainhada", "mãos levantadas", "intimido só com a voz" ou intimidação condicional ("se houver vigia, paro e intimido só com a voz") NUNCA é mode "combat" — é cena social/intimidação ou avanço de UMA cena seguindo o gancho. Seguir um rastro/retalho/gancho avança uma cena por vez, nunca teleporta para o chefe/trono.',
    'INTENÇÃO CONDICIONAL NÃO É ATAQUE AGORA: "vou acalmá-los, caso eles me ataquem, vou matar eles" = acalmar os lobos presentes agora (Lidar com Animais), lutar só SE atacarem. Nunca inicie combate por verbo condicional ("caso/se me atacarem") e nunca troque o inimigo da cena: lobos presentes não viram goblins.',
    'FALA SOCIAL NUNCA É COMBATE: "digo para a Marta que só quero ajudar, vim para acabar com o sofrimento da cidade" (ou acabar com o problema/medo/a ameaça dos goblins) é conversa/persuasão com quem ouve — o objeto de "acabar com" é o sofrimento, não a Marta. mode "combat" SÓ quando o jogador atacar explicitamente alguém (atacar/bater/matar a Marta, os goblins, os lobos...). Sem verbo de ataque dirigido a um alvo, nunca inicie combate contra o NPC com quem ele está falando.',
    ANTI_REPETITION,
    TIER_INSTRUCTION,
    'Concordância de gênero: Marta, Bruna, Iara, Dagna, Sefira, Madre Véu, Capitã Maré e Lirien são ELA/DELA (desequilibrada, caída, morta); Tomás, Élio, Rak, Pipo, Breno e Thrain são ELE/DELE. NPC morto nunca reaparece vivo.',
    'Pergunta ou pedido de explicação (ex.: "não entendi, explique a cena") = mode "answer", NUNCA rolagem. A perícia pedida deve combinar com a ação exata — nada de Percepção genérica para tudo.',
    'CDs D&D 2024: 10 fácil, 15 médio, 20 difícil; ajuste pelo contexto e pela atitude do NPC.',
    'Regras resumidas:\n' + DND_2024_KNOWLEDGE_SHORT,
    'Responda SOMENTE com JSON válido, sem markdown, neste formato: {"mode":"answer|narrate|test|combat","skill":"Intimidação","dc":13,"combatKind":"wolves|goblins|boss|guards","moveTo":"taverna|vila|floresta|entrada|interior|chefe|retorno|null","advance":true,"narration":"texto curto e natural em pt-BR, 1 a 3 frases, reagindo ao tom exato do jogador, sem pergunta final","memory":"fato curto para lembrar depois ou null","newNpc":{"name":"nome","role":"quem é","trait":"traço marcante"} ou null,"twist":"reviravolta inventada ou null","suggestions":["caminho possível 1","caminho possível 2"]}',
    'mode test: narration é a cena encenada pelo jogador (se houver) com a reação dos NPCs/ambiente e só então a tentativa, sem dizer o resultado; cena encenada pode usar 3 a 4 frases curtas. mode combat: narration é o início da luta. mode answer/narrate: narration é a resposta/consequência completa. moveTo só se o grupo realmente muda de local.',
  ].join('\n');
  const user = `${groqContext(room, { actor: char, action: text })}\nRESPONDA A ISTO AGORA — fala/ação atual de ${char.name}: \"${trunc(text, 500)}\"\nDecida agora o que acontece, continuando a conversa dos turnos anteriores (referencie o que já foi dito quando fizer sentido).`;
  const history = chatHistoryMessages(room, { excludeText: text });
  const crowd = isCrowdAnnouncement(text.toLowerCase());
  const everyday = everydayActionKind(text);
  const resting = restIntent(text);
  const stagedGroups = stagedSceneDetails(text);
  let lastProvider = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: user }];
    if (attempt >= 1) messages.push({ role: 'user', content: 'Sua decisão anterior foi inválida, repetida ou interpretou errado o alvo da ação. Decida de novo: JSON válido, narração nova e fiel ao alvo/modo exato do que o jogador escreveu. Se a ação era cotidiana sem oposição (agradecer, despedir, sair/entrar, andar, pedir água), use mode "narrate" com advance:false, sem teste. Se era fala social de ajuda (só quero ajudar, acabar com o sofrimento/o problema/a ameaça), use mode "test" de Persuasão com o NPC que ouve — NUNCA mode "combat" sem ataque explícito do jogador. Se era domar/acalmar animais com calma (intimidade com lobos, alfa, deixar tranquilos) ou luta só condicional (caso/se me atacarem, mato), use mode "test" de Lidar com Animais contra os lobos presentes, narrando calma de alfa sem grito inventado — nunca Intimidação, nunca combate, nunca trocar lobos por goblins. Se o jogador encenou a cena, narre a entrada, o silêncio/olhares, a aproximação e a reação dos NPCs antes do teste.' });
    const result = await groqChat(messages, { temperature: attempt ? 1.0 : 0.9, maxTokens: 900,
      exclude: attempt === 1 && lastProvider && aiProviders().length > 1 ? [lastProvider] : [] });
    if (result.provider) lastProvider = result.provider;
    if (!result.ok) return null;
    let parsed;
    try {
      const raw = result.text.replace(/```json|```/g, '').trim();
      parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    } catch { continue; }
    const narration = String(parsed.narration || '').trim();
    if (!narration || !['answer', 'narrate', 'test', 'combat'].includes(parsed.mode)) continue;
    // Guardas DURAS (erro grave): regeneram nas duas tentativas e, se a IA
    // persistir, o roteirizado assume — cotidiano virando teste, combate
    // sem ataque explícito, grito inventado em animal calmo, morto vivo.
    if (everyday && (parsed.mode === 'test' || parsed.mode === 'combat' || parsed.advance !== false)) continue;
    if (resting && (parsed.mode === 'test' || parsed.mode === 'combat')) continue;
    const aiEnemyAmbush = parsed.mode === 'combat' && enemyAmbushNarration(narration)
      && sceneAmbushProne(room) && !declaresNoFight(text) && !isConditionalFightOnly(text.toLowerCase());
    if (parsed.mode === 'combat' && !hasExplicitCombatIntent(room, text) && !aiEnemyAmbush) continue;
    // Informação-chave antes do dado: na narração que pede o teste, o NPC
    // não entrega o esconderijo/segredo — só depois do sucesso/pagamento.
    if (parsed.mode === 'test' && !ensureStory(room).flags.knowsDungeon
        && /(dungeon na encosta|esconderijo (é|fica|está)|se escondem (na|numa|em)|torre velha|cabana (na|da) floresta|trilha depois da vila|seguindo a trilha)/i.test(narration)) continue;
    if (isCalmAnimalIntent(text.toLowerCase()) && !wantsShoutScare(text.toLowerCase())
        && (parsed.skill === 'Intimidação' || /(grito super alto|grita na cara|berr\w* na cara|enche o peito e solta um grito)/i.test(narration))) continue;
    if (narrationRevivesDead(room, narration)) continue;
    if (isNearbyGroupApproach(text.toLowerCase())
        && /(taverna inteira|salão inteiro|escândalo|subiu a voz|sobe a voz|gritou para todos|franze a testa com o escândalo)/i.test(narration)) continue;
    // Guardas SUAVES (qualidade/interpretação): só regeneram na 1ª tentativa.
    // Na 2ª, a resposta da IA vale mesmo imperfeita — conversa contextual da
    // IA é melhor que texto roteirizado assumindo a cena.
    if (attempt === 0) {
      if (crowd && /(puxa conversa com|conversa com a marta|fala com a marta|perguntando (a|para) marta|agarra (a )?marta|colarinho|encurrala (a )?marta)/i.test(narration)) continue;
      if (!/(agarr|colarinho|pescoço|pescoco|encurral)/i.test(text)
          && /(agarra|agarrando|encurrala|encurralando|fecha no colarinho|pelo colarinho)/i.test(narration)) continue;
      if (!narrationFitsAction(text, narration)) continue;
      if (stagedGroups.length >= 2) {
        const covered = stagedGroups.filter((re) => re.test(narration.toLowerCase())).length;
        if (covered < Math.min(2, stagedGroups.length)) continue;
      }
      if (tooSimilarToRecent(room, narration)) continue;
    }
    applyAiImprovisation(room, parsed, char.id);
    const moveStage = stagesOf(room).findIndex((st) => st.id === parsed.moveTo);
    if (parsed.mode === 'test') {
      const skill = SKILLS[parsed.skill] ? parsed.skill : 'Percepção';
      const dc = clamp(Math.round(Number(parsed.dc) || 13), 8, 22);
      const npc = crowd ? npcById('marta') : npcFor(room, text.toLowerCase());
      const target = actionTarget(text);
      const intent = crowd ? 'crowd-announce'
        : target?.id === 'wolves' && skill === 'Lidar com Animais' ? 'calm-wolves'
        : target?.id === 'wolves' && skill === 'Intimidação' ? 'scare-wolves'
        : target?.id === 'goblins' && skill === 'Intimidação' ? 'scare-goblins'
        : skill === 'Intimidação' ? 'intimidate-npc' : skill === 'Persuasão' ? 'persuade'
        : skill === 'Enganação' ? 'deceive' : skill === 'Ataque criativo' ? 'creative-attack' : 'ai-test';
      return { kind: 'test', ai: true, moveStage,
        test: makeTest(intent, skill, dc, fixSkillBonusClaims(narration, char), char, { npcId: npc.id, npcName: npc.name, crowd }) };
    }
    if (parsed.mode === 'combat') {
      const kind = ['wolves', 'goblins', 'boss', 'guards'].includes(parsed.combatKind) ? parsed.combatKind : 'goblins';
      return { kind: 'combat', ai: true, combatKind: kind, lead: narration, moveStage,
        enemyAmbush: aiEnemyAmbush && !ambushIntent(text) };
    }
    return { kind: parsed.mode, ai: true, text: narration, advance: parsed.mode === 'narrate' && !everyday, moveStage };
  }
  setAiStatus('scripted', `IA devolveu decisão inválida (${aiProviders().map((p) => p.lastError).filter(Boolean).join('; ') || 'resposta fora do formato'}): roteirizado nesta ação`);
  noteScriptedFallback(room);
  return null;
}
// Consequência do dado decidida pela IA: ela escreve livremente o desfecho e
// propõe efeitos; o motor valida e registra (descoberta, atitude, cena, XP).
async function groqResolveOutcome(room, char, pt, roll, total, ok) {
  const system = [
    DM_BRIEFING,
    'Você é o Mestre de D&D 2024 com AUTONOMIA TOTAL decidindo a CONSEQUÊNCIA de um teste já rolado. Escreva livremente o desfecho e as falas dos NPCs, seguindo o script-base e a conversa.',
    'Sucesso avança a história de verdade. Falha muda a situação com consequência CONCRETA e específica desta cena (o rastro some no riacho e o sol desce, a trilha falsa leva à clareira errada, o NPC cobra mais caro, o tempo/tempo fechado cobra, um perigo novo aparece) — nunca falha genérica do tipo "não conseguiu, tente outro jeito", nunca devolve o grupo ao mesmo ponto nem repete a narração anterior. Em FALHA, revealInfo é sempre false e nenhuma informação-chave é entregue; pegadas/elementos que não existem na cena (pegadas falsas de um NPC ausente) não são inventados.',
    TIER_INSTRUCTION,
    'A faixa do resultado vem nos fatos do dado: narre EXATAMENTE nessa escala — baixo pune/engana, raspando custa, alto impressiona com detalhes extras e informação bônus, 20 é lendário. O motor anexa o efeito registrado; não contradiga.',
    ANTI_REPETITION,
    'Concordância de gênero: Marta, Bruna, Iara, Dagna, Sefira, Madre Véu, Capitã Maré e Lirien são ELA/DELA; Tomás, Élio, Rak, Pipo, Breno e Thrain são ELE/DELE. NPC morto nunca reaparece vivo. Anúncio para a multidão: quem reage é a sala inteira.',
    'O motor já decidiu o dado: não invente outro resultado, dano ou PV. Responda SOMENTE com JSON válido, sem markdown: {"narration":"2 a 3 frases curtas em pt-BR, sem pergunta final e sem repetir os números do dado","revealInfo":true,"attitudeDelta":-1,"moveTo":null,"xp":25,"memory":"fato curto para lembrar depois","newNpc":null,"twist":null,"suggestions":["caminho possível"]}',
    'revealInfo=true só se a informação do esconderijo/segredo realmente foi revelada. attitudeDelta entre -2 e 2 para o NPC envolvido. xp entre 0 e 50, só em descoberta/marco. moveTo só se o grupo muda de local. Pode improvisar: newNpc/twist/suggestions opcionais no mesmo formato da decisão, e eles ficam salvos como cânone.',
  ].join('\n');
  const user = `${groqContext(room, { actor: char, action: pt.action,
    dice: `Teste de ${pt.skill}: d20=${roll}, bônus ${pt.bonus >= 0 ? '+' : ''}${pt.bonus}, total ${total}, CD ${pt.dc}, ${ok ? 'SUCESSO' : 'FALHA'}, faixa do sistema escalonado: ${outcomeTier(roll, total, pt.dc).label} (margem ${total - pt.dc >= 0 ? '+' : ''}${total - pt.dc}). NPC envolvido: ${pt.npcName || 'nenhum'}${pt.crowd ? ' (anúncio para a multidão)' : ''}.` })}\nA ação que gerou o teste foi: \"${trunc(pt.action || '', 500)}\"\nDecida a consequência agora, continuando a conversa dos turnos anteriores.`;
  const history = chatHistoryMessages(room);
  let lastProvider = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: user }];
    if (attempt >= 1) messages.push({ role: 'user', content: 'A consequência anterior ficou repetida ou inválida. Escreva outra, nova, mudando a situação. JSON válido.' });
    const result = await groqChat(messages, { temperature: attempt ? 1.0 : 0.9, maxTokens: 800,
      exclude: attempt === 1 && lastProvider && aiProviders().length > 1 ? [lastProvider] : [] });
    if (result.provider) lastProvider = result.provider;
    if (!result.ok) return null;
    let parsed;
    try {
      const raw = result.text.replace(/```json|```/g, '').trim();
      parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    } catch { continue; }
    const narration = String(parsed.narration || '').trim();
    if (!narration) continue;
    if (narrationRevivesDead(room, narration)) continue; // dura: morto não volta
    // Suaves: só regeneram na 1ª tentativa; na 2ª a IA vale.
    if (attempt === 0 && (!narrationFitsAction(pt.action || '', narration) || tooSimilarToRecent(room, narration))) continue;
    applyAiImprovisation(room, parsed, char.id);
    return { narration, revealInfo: ok && !!parsed.revealInfo,
      attitudeDelta: clamp(Math.round(Number(parsed.attitudeDelta) || 0), -2, 2),
      moveStage: stagesOf(room).findIndex((st) => st.id === parsed.moveTo),
      xp: clamp(Math.round(Number(parsed.xp) || 0), 0, 50),
      memory: trunc(parsed.memory || '', 180) };
  }
  setAiStatus('scripted', `IA devolveu consequência inválida (${aiProviders().map((p) => p.lastError).filter(Boolean).join('; ') || 'resposta fora do formato'}): roteirizado neste teste`);
  noteScriptedFallback(room);
  return null;
}

// Resposta do Perguntar ao Mestre nunca corta no meio da frase: se a IA
// parar no meio, mantém só frases completas; se sobrar pouco, usa a reserva.
function completeAnswer(text, fallback) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  if (/[.!?…]["”']?$/.test(clean)) return clean;
  const sentences = splitSentences(clean).filter((x) => /[.!?…]["”']?$/.test(x));
  const joined = sentences.join(' ');
  return joined.length >= 40 ? joined : fallback;
}

// ---------- Pergunta livre ao Mestre (dúvidas de ficha e regras) ----------
// Não consome turno, não pede rolagem: o Mestre explica usando a ficha real
// de quem perguntou. Groq quando ligada; explicações roteirizadas na reserva.
function sheetSummary(c) {
  const dch = derivedCharacter(c);
  return [
    `${c.name}: ${c.cls}${c.subclass ? ` (${c.subclass})` : ''} nível ${c.level}, ${c.hp}/${c.maxHp} PV, CA ${effectiveAc(c)}${dch.pet?.ownerAcBonus ? ` (inclui +${dch.pet.ownerAcBonus} do pet)` : ''}, iniciativa ${c.init >= 0 ? '+' : ''}${c.init}, deslocamento ${c.speed} m, bônus de proficiência +${dch.profBonus}, XP ${dch.xpInfo.xp}${dch.xpInfo.nextAt ? ` (faltam ${dch.xpInfo.missing} para o nível ${c.level + 1})` : ''}.`,
    `Atributos: ${Object.entries(c.attrs).map(([k, v]) => `${k} ${v} (${attrMod(v) >= 0 ? '+' : ''}${attrMod(v)})`).join(', ')}.`,
    `Ataque: ${c.attack.name} +${c.attack.bonus}, dano d${c.attack.dice}${c.attack.dmgBonus ? '+' + c.attack.dmgBonus : ''}.`,
    `Perícias (bônus FINAL já calculado pelo motor, com proficiência incluída quando houver — use exatamente estes números, NUNCA some proficiência de novo): ${dch.skills.map((s) => `${s.name} ${s.bonus >= 0 ? '+' : ''}${s.bonus}${s.proficient ? ' (proficiente)' : ''}`).join(', ')}.`,
    `Habilidades: ${dch.features.map((f) => `${f.name} (nível ${f.level})`).join('; ')}.`,
    dch.resources.length ? `Recursos: ${dch.resources.map((r) => `${r.name}: ${r.value}`).join('; ')}.` : '',
    c.spells?.length ? `Magias: ${c.spells.join('; ')}.` : '',
    c.spellDetails?.length ? `Detalhes de conjuração: ${c.spellDetails.map((x) =>
      [x.name, x.source, x.saveAtk, x.time, x.range, x.components, x.duration, x.notes].filter(Boolean).join(' | ')).join('; ')}.` : '',
    `Inventário: ${(c.inventory || []).map((x) => `${x.name} x${x.qty}${x.weight ? ` (${x.weight} lb cada)` : ''}${x.attuned ? ' [sintonizado]' : ''}${x.notes ? ` — ${x.notes}` : ''}`).join('; ') || 'vazio'}. Moedas: CP ${c.coins?.cp || 0}, SP ${c.coins?.sp || 0}, EP ${c.coins?.ep || 0}, GP ${c.gold || 0}, PP ${c.coins?.pp || 0}. Peso carregado ${dch.carry.weightLb} lb (${dch.carry.weightKg} kg); sobrecarga ${dch.carry.encumberedLb} lb; empurrar/arrastar/levantar ${dch.carry.pushDragLiftLb} lb.`,
    `Resistências: ${dch.savingThrows.map((x) => `${x.attr} ${x.bonus >= 0 ? '+' : ''}${x.bonus}${x.proficient ? ' (proficiente)' : ''}`).join(', ')}. Passivos: Percepção ${dch.passives.perception}, Intuição ${dch.passives.insight}, Investigação ${dch.passives.investigation}. Dados de Vida: ${dch.hitDice.remaining}/${dch.hitDice.total} d${dch.hitDice.die}. PV temporários ${c.tempHp || 0}; Inspiração Heroica ${c.heroicInspiration ? 'disponível' : 'indisponível'}.`,
    [c.backgroundName && `Antecedente: ${c.backgroundName}`, c.alignment && `alinhamento ${c.alignment}`,
      c.faith && `fé ${c.faith}`, c.gender && `gênero ${c.gender}`, c.size && `tamanho ${c.size}`]
      .filter(Boolean).join(', '),
    `Proficiências — armaduras: ${c.proficiencies?.armor.join(', ') || 'nenhuma'}; armas: ${c.proficiencies?.weapons.join(', ') || 'nenhuma'}; ferramentas: ${c.proficiencies?.tools.join(', ') || 'nenhuma'}; idiomas: ${c.proficiencies?.languages.join(', ') || 'nenhum'}. Defesas: ${c.defenses?.join(', ') || 'nenhuma'}. Sentidos: ${c.senses?.join(', ') || 'normais'}.`,
    c.attacks?.length ? `Ataques: ${c.attacks.map((a) => `${a.name} ${a.hit}, ${a.damage}${a.notes ? ` (${a.notes})` : ''}`).join('; ')}.` : '',
    appearanceText(c) ? `Características físicas: ${appearanceText(c)}.` : '',
    [c.personality?.traits && `Traços: ${trunc(c.personality.traits, 240)}`,
      c.personality?.ideals && `Ideais: ${trunc(c.personality.ideals, 240)}`,
      c.personality?.bonds && `Vínculos: ${trunc(c.personality.bonds, 300)}`,
      c.personality?.flaws && `Fraquezas: ${trunc(c.personality.flaws, 240)}`,
      c.allies && `Aliados/organizações: ${trunc(c.allies, 240)}`,
      c.notes && `Notas: ${trunc(c.notes, 300)}`].filter(Boolean).join(' '),
    dch.pet ? `Pet: ${petBriefingLine(c)} Habilidades desbloqueadas: ${dch.pet.abilities.map((a) => `nível ${a.level} ${a.name}`).join('; ')}.` : 'Sem pet (pode adotar na ficha, aba Personagens).',
    `Objetivo: ${c.objective || 'a definir'}. Background: ${trunc(c.background, 220)}`,
  ].filter(Boolean).join('\n');
}
function scriptedRulesAnswer(room, c, raw) {
  const t = raw.toLowerCase(), dch = derivedCharacter(c), info = dch.xpInfo;
  if (/(nível 2|nivel 2)/.test(t) && /(escolh|habilidade|ganho|ganha|quem implementa|implementa|ficha)/.test(t)) {
    if (c.cls === 'Monge') return `No nível 2 o monge ganha Foco do Monge (2 Pontos de Foco), Movimento sem Armadura (+3 m) e Metabolismo Incomum — sem nenhuma escolha para fazer, ${c.name}. Quem implementa é a própria mesa: ao subir na aba Level Up, sua ficha atualiza sozinha com PV, recursos e habilidades. A escolha grande vem no nível 3, a subclasse — para você, Guerreiro dos Elementos, o caminho da terra.`;
    if (c.cls === 'Bruxo') return `No nível 2 o bruxo ganha Astúcia Mágica, um segundo espaço de pacto e mais invocações — aí sim há escolha, ${c.name}: a mesa recomenda Explosão Mística + Explosão Agonizante na aba Level Up e aplica tudo na sua ficha automaticamente ao confirmar.`;
    if (c.cls === 'Druida') return `No nível 2 o druida ganha Forma Selvagem (2 usos) e Companheiro Selvagem, sem escolha obrigatória, ${c.name}. A mesa implementa sozinha na sua ficha ao subir na aba Level Up; a escolha do círculo vem no nível 3.`;
    return `No nível 2 você ganha as habilidades da sua classe daquele nível, ${c.name}. Quem implementa é a mesa: na aba Level Up, ao confirmar, PV, recursos e habilidades entram na ficha automaticamente.`;
  }
  if (/(condição|condicao|amedrontado|atordoado|caído|caido|envenenado|paralisado|inconsciente)/.test(t))
    return `Condições de D&D 2024 em resumo: Amedrontado (desvantagem perto da fonte do medo), Atordoado e Paralisado (não age; Paralisado ainda sofre crítico de perto), Caído (levantar custa metade do movimento; ataques de perto contra você têm vantagem), Envenenado (desvantagem em ataques e testes), Enfeitiçado, Cego, Surdo, Contido, Impedido, Invisível e Exausto em níveis. O Mestre anuncia quando uma condição entra ou sai.`;
  if (/(descanso curto|descanso longo|descansar|recuperar)/.test(t))
    return `Descanso curto é 1 hora: você gasta Dados de Vida para curar e recupera recursos de descanso curto${c.cls === 'Monge' ? ' — seus Pontos de Foco voltam' : c.cls === 'Bruxo' ? ' — seus espaços de pacto voltam' : c.cls === 'Druida' ? ' — sua Forma Selvagem volta' : ''}. Descanso longo é 8 horas: PV cheio, metade dos Dados de Vida e magias/recursos diários de volta.`;
  if (/(cd|dificuldade|classe de dificuldade)/.test(t))
    return `CD é o número que o teste precisa alcançar: 10 fácil, 15 médio, 20 difícil, 25 muito difícil. O Mestre escolhe pela situação — intimidar um morador medroso é mais fácil que intimidar um guarda treinado — e anuncia antes da rolagem.`;
  if (/(goblin)/.test(t) && /(ca|pv|vida|estatística|estatistica|dano|forte)/.test(t))
    return `Goblin comum: CA 15, 7 PV, cimitarra ou arco curto +4 causando d6+2. Sozinho é fraco; em grupo, perigoso, porque ele pode Desengajar ou se Esconder como ação bônus. O chefe Rak é bem mais duro: cerca de 30 PV e ataques +5.`;
  if (/(lobo)/.test(t) && /(ca|pv|vida|dano|forte)/.test(t))
    return `Lobo: CA 13, 11 PV, mordida +4 causando d6+2 e podendo derrubar o alvo (teste de Força CD 11). Em matilha, eles cercam e atacam o mais fraco.`;
  if (/(subclasse|guerreiro dos elementos|elementos)/.test(t) && c.cls === 'Monge')
    return `Guerreiro dos Elementos é a subclasse do monge no nível 3, ${c.name}: Sintonização Elemental dá alcance maior aos golpes e dano elemental — na nossa mesa, narrado como terra, pedra e tremor, que é o seu objetivo. No nível 6 vem a Explosão Elemental. A aba Level Up apresenta a escolha e aplica na ficha.`;
  const featHit = dch.features.find((f) => t.includes(f.name.toLowerCase().split('(')[0].trim()));
  if (featHit) {
    const known = {
      'Inspiração Bardica': `Como ação bônus, você inspira um aliado a até 18 m que possa ver ou ouvir você: ele ganha seu dado de Inspiração (${c.level >= 10 ? 'd10' : c.level >= 5 ? 'd8' : 'd6'}) e, dentro de 1 hora, ao falhar num teste, pode rolar esse dado e somar ao total, virando a falha em sucesso. Você tem ${Math.max(1, attrMod(c.attrs.CAR))} usos (seu modificador de Carisma) e eles voltam em descanso ${c.level >= 5 ? 'curto ou longo' : 'longo'}. Na prática: guarde para o aliado que falhar por pouco num teste importante.`,
      'Bardic Inspiration': `É a sua Inspiração Bardica: ação bônus, aliado a até 18 m ganha o dado d6 para somar a um teste que falhou, ${Math.max(1, attrMod(c.attrs.CAR))} usos por descanso longo.`,
    }[featHit.name];
    return `${featHit.name} (nível ${featHit.level}): ${known || featHit.desc || 'habilidade da sua ficha, ativa e pronta para usar em cena — descreva o uso na caixa de ação que o Mestre narra e pede o teste certo.'} Na sua ficha, ${c.name}, isso já está ativo${dch.resources.length ? `; seus recursos agora: ${dch.resources.map((r) => `${r.name} ${r.value}`).join(', ')}` : ''}.`;
  }
  const nextFeat = dch.nextLevelPreview?.features.find((f) => t.includes(f.name.toLowerCase().split('(')[0].trim()));
  if (nextFeat) return `${nextFeat.name} você ganha no nível ${dch.nextLevelPreview.level}: ${nextFeat.desc} ${info.canLevelUp ? 'E você JÁ PODE subir de nível na aba Level Up!' : `Faltam ${info.missing} XP para lá.`}`;
  if (/(ponto|foco|rajada|defesa paciente|passo do vento)/.test(t) && c.cls === 'Monge')
    return c.level >= 2
      ? `Você tem ${c.level} Pontos de Foco, ${c.name}. Gaste 1 para Rajada de Golpes (dois golpes desarmados como ação bônus), Defesa Paciente (Desengajar/Esquiva como ação bônus) ou Passo do Vento (Disparada/Desengajar e salto maior). Eles voltam em descanso curto.`
      : `Pontos de Foco você libera no nível 2, ${c.name}: serão 2 pontos para Rajada de Golpes, Defesa Paciente e Passo do Vento. Faltam ${info.missing} XP para o nível 2.`;
  if (/(forma selvagem|virar (fera|animal|lobo))/.test(t))
    return c.level >= 2
      ? `Forma Selvagem: 2 usos, você vira uma fera conhecida por horas e usa os PV dela; ao cair a 0, volta à sua forma. Recupera em descanso curto ou longo.`
      : `Forma Selvagem você libera no nível 2, ${c.name}, com 2 usos. Faltam ${info.missing} XP.`;
  if (/(explosão mística|explosao mistica|eldritch)/.test(t))
    return c.attack.name === 'Explosão Mística'
      ? `Sua Explosão Mística ataca com +${c.attack.bonus} e causa d10${c.attack.dmgBonus ? '+' + c.attack.dmgBonus : ''} de dano de força à distância. É seu ataque principal.`
      : `Você ainda não tem Explosão Mística, ${c.name}. No nível 2, escolha a invocação Explosão Mística + Explosão Agonizante na aba Level Up — é a recomendação para o seu objetivo.`;
  if (/(espaço|espaco|slot|magia.*(recuper|descanso)|descanso.*magia)/.test(t))
    return `${c.name}: ${dch.resources.map((r) => `${r.name} ${r.value} — ${r.desc}`).join(' ') || 'você não usa espaços de magia.'} Descanso curto recupera recursos de pacto/foco; descanso longo recupera quase tudo e metade dos dados de vida.`;
  if (/(vantagem|desvantagem)/.test(t))
    return `Vantagem: role dois d20 e fique com o maior. Desvantagem: dois d20 e fique com o menor. Se tiver as duas, elas se anulam e você rola um d20 só.`;
  if (/(ação bônus|acao bonus|reação|reacao|meu turno|o que posso fazer)/.test(t))
    return `No seu turno você tem: movimento (até ${c.speed} m), 1 ação (atacar, conjurar, ajudar...), 1 ação bônus se alguma habilidade permitir${c.cls === 'Monge' ? ' (Artes Marciais te dá um golpe desarmado bônus)' : ''} e 1 reação por rodada, fora do seu turno.`;
  if (/(classe de armadura|\bca\b|armadura)/.test(t))
    return `Sua CA é ${c.ac}, ${c.name}: um ataque precisa rolar ${c.ac} ou mais (d20 + bônus) para te acertar.${c.cls === 'Monge' ? ` Como monge sem armadura, sua CA é 10 + DES (${attrMod(c.attrs.DES) >= 0 ? '+' : ''}${attrMod(c.attrs.DES)}) + SAB (${attrMod(c.attrs.SAB) >= 0 ? '+' : ''}${attrMod(c.attrs.SAB)}).` : ''}`;
  if (/(pontos de vida|\bpv\b|\bvida\b|morrer|morte|cair a 0|zero)/.test(t))
    return `Você está com ${c.hp} de ${c.maxHp} PV, ${c.name}. Ao chegar a 0, você cai inconsciente e faz testes de morte (d20: 10+ sucesso, 3 sucessos estabiliza, 3 falhas morre). Cura de qualquer valor te levanta.`;
  if (/(iniciativa|ordem.*combate|quem age primeiro)/.test(t))
    return `Iniciativa é d20 ${c.init >= 0 ? '+' : ''}${c.init} para você, ${c.name}. Quem tira mais age primeiro, e a ordem se repete a cada rodada.`;
  if (/(xp|experiência|experiencia|subir de nível|subir de nivel|level|upar)/.test(t))
    return info.nextAt === null
      ? `Você está no nível 10, ${c.name}, o auge desta campanha, com ${info.xp} XP.`
      : `Você tem ${info.xp} XP, ${c.name}. Para o nível ${c.level + 1} precisa de ${info.nextAt} XP: ${info.canLevelUp ? 'você JÁ PODE subir na aba Level Up!' : `faltam ${info.missing} XP`}. O Mestre concede XP igual só para quem está presente após combates, descobertas e marcos.`;
  if (/(perícia|pericia|teste|rolar|d20|bônus|bonus)/.test(t)) {
    const skill = dch.skills.find((s) => t.includes(s.name.toLowerCase()));
    if (skill) return `${skill.name}: você rola d20 ${skill.bonus >= 0 ? '+' : ''}${skill.bonus}${skill.proficient ? ' (com proficiência)' : ' (sem proficiência)'}. O Mestre diz a dificuldade (CD) antes da rolagem.`;
    return `Teste é d20 + bônus da perícia/atributo contra uma CD que o Mestre anuncia. Suas melhores perícias: ${[...dch.skills].sort((a, b) => b.bonus - a.bonus).slice(0, 3).map((s) => `${s.name} +${s.bonus}`).join(', ')}.`;
  }
  if (/(atributo|força|forca|destreza|constituição|constituicao|inteligência|inteligencia|sabedoria|carisma)/.test(t))
    return `Seus atributos, ${c.name}: ${Object.entries(c.attrs).map(([k, v]) => `${k} ${v} (${attrMod(v) >= 0 ? '+' : ''}${attrMod(v)})`).join(', ')}. O número entre parênteses é o bônus somado nos testes.`;
  if (/(quanto (de )?(ouro|dinheiro)|meu ouro|minhas moedas|quantas moedas)/.test(t))
    return `Você tem ${c.gold ?? 0} po (peças de ouro) na bolsa, ${c.name}.`;
  if (/(mochila|o que carrego)/.test(t))
    return `Na sua mochila/ficha tem: ${(c.equipment || []).join(', ') || 'nada'} — e ${c.gold ?? 0} po, ${c.name}.`;
  if (/(meu pet|minha pet|pet|companheiro animal)/.test(t)) {
    const pet = derivedPet(c);
    return pet
      ? `Seu pet é ${pet.icon} ${pet.name}, ${pet.species} de nível ${pet.level} (sobe junto com você): ${pet.hp}/${pet.maxHp} PV, CA ${pet.ac}, ataque ${pet.attack.name} +${pet.attack.bonus} para 1d${pet.attack.dice}+${pet.attack.dmgBonus}. Especial: ${pet.special.name} (nível ${pet.special.unlock}) — ${pet.special.available ? 'pronto para usar' : pet.level < pet.special.unlock ? 'ainda bloqueado' : 'já usado, recarrega no descanso'}. Habilidades atuais: ${pet.abilities.map((a) => a.name).join(', ')}.${pet.nextAbility ? ` No nível ${pet.nextAbility.level} libera ${pet.nextAbility.name}.` : ''} Em combate ele age no seu turno; a 0 PV fica inconsciente, não morre, e volta com descanso/cura.`
      : `Você ainda não tem pet, ${c.name}. Pode adotar um na sua ficha (aba Personagens → 🐾 Adotar um pet) sem recriar o personagem: lobo, urso, águia, cachorro, papagaio, mini dragão e muitos outros, cada um com habilidades nível a nível.`;
  }
  if (/(ficha|habilidade|magia|equipamento|o que eu tenho)/.test(t))
    return `Sua ficha resumida, ${c.name}: ${c.cls} nível ${c.level}, ${c.hp}/${c.maxHp} PV, CA ${effectiveAc(c)}, ataque ${c.attack.name} +${c.attack.bonus}. Habilidades: ${dch.features.map((f) => f.name).join(', ')}. A ficha completa está na aba Personagens, e você pode editá-la por lá.`;
  return `Boa pergunta, ${c.name}. Pela sua ficha (${c.cls} nível ${c.level}, ${c.hp}/${c.maxHp} PV, CA ${effectiveAc(c)}), a resposta curta é: use suas habilidades listadas na aba Personagens e, na dúvida de regra, o Mestre decide na hora a favor da história. Pergunte de um jeito mais específico (ex.: "como funciona meu Foco?") que eu explico passo a passo.`;
}
// O motor é dono dos números: se a IA citar bônus de perícia diferente do
// da ficha (ex.: somar proficiência duas vezes), corrige para o valor real.
function fixSkillBonusClaims(text, c) {
  let out = String(text || '');
  for (const s of derivedCharacter(c).skills) {
    const name = s.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const correct = `${s.bonus >= 0 ? '+' : ''}${s.bonus}`;
    out = out.replace(new RegExp(`(${name}[^.!?]{0,40}?bônus(?: total)? (?:de|é|eh|fica em)?\\s*)[+-]?\\d+`, 'gi'), `$1${correct}`);
    out = out.replace(new RegExp(`(${name}\\s+)([+-]\\d+)`, 'gi'),
      (m, pre, num) => (num === correct ? m : pre + correct));
    out = out.replace(new RegExp(`(bônus(?: total)? de ${name}(?: é| eh| fica em)?\\s*)[+-]?\\d+`, 'gi'), `$1${correct}`);
    out = out.replace(new RegExp(`(d20\\s*)[+-]\\d+(\\s*(?:nos|em|para) testes? de ${name})`, 'gi'), `$1${correct}$2`);
    out = out.replace(new RegExp(`(testes? de ${name}[^.!?]{0,30}?\\bd20\\s*)[+-]\\d+`, 'gi'), `$1${correct}`);
  }
  return out;
}
async function groqAsk(room, c, question, fallback) {
  const result = await groqChat([
    { role: 'system', content: [
      DM_BRIEFING,
      'Você é o Mestre de D&D 2024 respondendo uma dúvida de regra/ficha em português brasileiro simples, para ser ouvido em voz alta.',
      'Explique em 3 a 6 frases completas, usando os números reais da ficha de quem perguntou — os bônus de perícia da ficha já são o valor FINAL (atributo + proficiência quando proficiente): cite o número como está, sem somar proficiência outra vez (ex.: se a ficha diz Persuasão +2, o bônus é +2, nunca +4) e citando a regra de forma simples (ex.: Livro do Jogador, descanso curto). Diga como usar na prática na mesa e quem implementa na ficha quando for level up (a própria mesa, na aba Level Up). Termine sempre a última frase.',
      toneInstruction(room),
      'Conhecimento D&D 2024 (resumos próprios):\n' + DND_2024_KNOWLEDGE,
      'Não peça rolagem, não consuma o turno, não invente números fora da ficha. Sem markdown nem listas.',
    ].join(' ') },
    ...chatHistoryMessages(room),
    { role: 'user', content: `Ficha de quem perguntou:\n${sheetSummary(c)}\nCena atual: ${stageOf(room).title}, em ${stageOf(room).place}. Objetivo do momento: ${stageOf(room).goal}.\n\nPergunta do jogador agora: "${trunc(question, 400)}"\nResponda direto e prático, levando em conta a conversa dos turnos anteriores se a dúvida se referir a algo que aconteceu na mesa.` },
  ], { temperature: 0.5, maxTokens: 1000 });
  if (!result.ok) return fallback; // recusa/erro/timeout: roteirizado na hora, sem travar
  return fixSkillBonusClaims(completeAnswer(result.text, fallback), c);
}

// ---------- Regras ----------
function currentCharId(room) {
  normalizePresence(room);
  if (room.combat) return room.combat.order[room.combat.idx]?.charId;
  // Pula ausentes: o turno é sempre de alguém presente nesta sessão.
  for (let i = 0; i < room.turnOrder.length; i++) {
    const id = room.turnOrder[(room.turnIdx + i) % room.turnOrder.length];
    if (isPresent(room, id)) { room.turnIdx = (room.turnIdx + i) % room.turnOrder.length; return id; }
  }
  return presentCharacters(room)[0]?.id || null;
}
// Derrotado/morto NUNCA segura o turno: se a iniciativa parar num inimigo
// caído (morte por ação escrita, magia, save antigo), avança sozinho até o
// próximo vivo. Era o bug "vez de Goblin 1" com o Goblin 1 já derrotado.
function skipDefeatedCombatTurn(room) {
  if (!room.combat?.order?.length) return;
  for (let i = 0; i < room.combat.order.length; i++) {
    const e = room.combat.order[room.combat.idx];
    const defeated = e.kind === 'monster'
      && !(room.combat.monsters.find((m) => m.id === e.monsterId)?.hp > 0);
    const gonePlayer = e.kind === 'player'
      && (!isPresent(room, e.charId) || room.characters[e.charId]?.dead || room.characters[e.charId]?.stable);
    const goneCompanion = e.kind === 'companion' && !(companionById(room, e.companionId)?.hp > 0);
    if (!defeated && !gonePlayer && !goneCompanion) return;
    room.combat.idx = (room.combat.idx + 1) % room.combat.order.length;
  }
}
function advanceTurn(room) {
  normalizePresence(room);
  // Sugestão da IA é do turno de quem agiu: quando a vez muda de jogador
  // (ou vai para um monstro), ela expira e nunca reaparece para outro —
  // nem quando a vez der a volta completa. Solo (mesmo jogador) mantém.
  const beforeId = room.combat
    ? room.combat.order[room.combat.idx]?.charId
    : room.turnOrder[room.turnIdx];
  const expireIfTurnChanged = () => {
    const afterId = room.combat
      ? room.combat.order[room.combat.idx]?.charId
      : room.turnOrder[room.turnIdx];
    if (beforeId && afterId !== beforeId) clearAiSuggestions(room);
  };
  if (room.combat) {
    const cur = room.combat.order[room.combat.idx];
    if (cur?.kind === 'player' && !cur.surprised) room.lastActorId = cur.charId;
    for (let i = 0; i < room.combat.order.length; i++) {
      room.combat.idx = (room.combat.idx + 1) % room.combat.order.length;
      const e = room.combat.order[room.combat.idx];
      const monsterAlive = e.kind !== 'monster'
        || room.combat.monsters.find((m) => m.id === e.monsterId)?.hp > 0;
      const companionAlive = e.kind !== 'companion' || companionById(room, e.companionId)?.hp > 0;
      if (monsterAlive && companionAlive && (e.kind !== 'player' || (isPresent(room, e.charId) && !room.characters[e.charId]?.stable && !room.characters[e.charId]?.dead))) {
        expireIfTurnChanged(); return;
      }
    }
    expireIfTurnChanged(); return;
  }
  if (!room.turnOrder.length) return;
  for (let i = 0; i < room.turnOrder.length; i++) {
    room.turnIdx = (room.turnIdx + 1) % room.turnOrder.length;
    if (isPresent(room, room.turnOrder[room.turnIdx])) { expireIfTurnChanged(); return; }
  }
  expireIfTurnChanged();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Regra da mesa do Gabriel: caído tem até 3 chances, uma por turno.
// QUALQUER sucesso (10+, na primeira ou na última chance) levanta com 1 PV.
// Só morre com 3 falhas. O turno sempre progride depois da rolagem.
function resolveDeathSave(room, ch) {
  ensureCharacter(ch);
  const roll = d(20);
  broadcast(room, { type: 'dice', dice: { sides: 20, result: roll, label: `${ch.name} — salvaguarda contra morte`, at: Date.now() } });
  const chance = Math.min(3, (ch.deathSaves.f || 0) + 1);
  if (roll >= 10) {
    reviveCharacter(ch, 1);
    return roll === 20
      ? `${ch.name} rolou 20 natural na salvaguarda contra morte (chance ${chance} de 3): abre os olhos com 1 PV e volta à luta!`
      : `${ch.name} rolou ${roll} na salvaguarda contra morte (chance ${chance} de 3): SUCESSO! Recupera a consciência e levanta com 1 PV.`;
  }
  ch.deathSaves.f += 1;
  let text = roll === 1
    ? `${ch.name} rolou 1 natural na salvaguarda contra morte (chance ${chance} de 3): falha (${ch.deathSaves.f} de 3 falhas). A respiração falha...`
    : `${ch.name} rolou ${roll} na salvaguarda contra morte (chance ${chance} de 3): falha (${ch.deathSaves.f} de 3 falhas).`;
  if (ch.deathSaves.f >= 3) {
    text += ` ${ch.name} MORREU depois das 3 chances. Os aliados seguem lutando — e ainda há caminho: magia de reviver de um aliado, ou o anfitrião reviva em Configurações → Painel do anfitrião → Reviver.`;
    ch.hp = 0; ch.dead = true; ch.stable = false; ch.deathSaves = { s: 0, f: 0 }; ch._wakeAfterCombat = false;
    addCondition(ch, 'Morto');
  } else {
    text += ` Ainda ${3 - ch.deathSaves.f === 1 ? 'resta 1 chance' : `restam ${3 - ch.deathSaves.f} chances`}: qualquer sucesso levanta com 1 PV.`;
  }
  return text;
}
// Pet em combate: age no turno do dono, sem consumir outro turno de jogador.
// Ataque básico é automático; habilidade especial entra quando o jogador pede
// (texto/botão do guia) e recarrega no descanso. A 0 PV o pet fica
// inconsciente, nunca morre de vez: descanso/cura traz de volta.
function petWantsSpecial(owner, rawText = '') {
  const pet = derivedPet(owner);
  if (!pet) return false;
  const t = String(rawText || '').toLowerCase();
  if (!t) return false;
  const species = petSpecies(pet.speciesId);
  const mentionsPet = t.includes(pet.name.toLowerCase())
    || t.includes(species.name.toLowerCase())
    || /(meu pet|minha pet|meu animal|companheir[oa])/.test(t);
  if (!mentionsPet) return false;
  return t.includes(pet.special.name.toLowerCase())
    || /(habilidade especial|especial do pet|usa o especial|usar o especial|empurr|derrub|ceg|mergulh|rasante|sopro|mordida voraz|constri|teia|língua que prende|lingua que prende|latido|grasnad|guinch|frase na hora|finta|investida|coice|casco escudo|protege|proteger|fúria do texugo|furia do texugo|distra)/.test(t);
}
function damagePet(room, owner, amount, sourceName = 'o golpe') {
  const pet = ensurePet(owner);
  if (!pet || pet.hp <= 0) return { dmg: 0, text: '' };
  const species = petSpecies(pet.speciesId);
  const reduction = species.stats.damageReductionAt && owner.level >= species.stats.damageReductionAt ? 2 : 0;
  const dmg = Math.max(0, Math.round(amount) - reduction);
  const before = pet.hp;
  pet.hp = Math.max(0, pet.hp - dmg);
  if (pet.hp <= 0 && !pet.conditions.includes('Inconsciente')) pet.conditions.push('Inconsciente');
  return { dmg, before, after: pet.hp,
    text: `${species.icon} ${pet.name} recebe ${dmg} de dano de ${sourceName} (${before} → ${pet.hp} PV)${reduction ? ` — o corpo duro reduz ${reduction}` : ''}.${pet.hp <= 0 ? ` ${pet.name} cai inconsciente, respirando fraquinho: NÃO morreu. Descanso ou cura traz o pet de volta.` : ''}` };
}
function petCombatTurn(room, owner, preferredTarget = null, opts = {}) {
  const pet = derivedPet(owner);
  if (!room.combat || room.combat.kind === 'pvp' || !pet || owner.hp <= 0 || owner.dead) return '';
  const species = petSpecies(pet.speciesId);
  const actionText = String(opts.actionText || '');
  if (pet.hp <= 0) {
    return petWantsSpecial(owner, actionText) || actionText.toLowerCase().includes(pet.name.toLowerCase())
      ? `${species.icon} ${pet.name} está inconsciente a 0 PV e não consegue agir agora — mas está vivo. Descanso ou cura acorda o pet.`
      : '';
  }
  const alive = () => room.combat.monsters.filter((m) => m.hp > 0);
  let target = preferredTarget?.hp > 0 ? preferredTarget : alive()[0];
  if (!target) return `${species.icon} ${pet.name} fareja o campo, percebe que não há inimigo de pé e volta para o lado de ${owner.name}, orgulhoso.`;
  const lines = [];
  const wantsSpecial = opts.forceSpecial || petWantsSpecial(owner, actionText);
  if (wantsSpecial && !pet.special.available) {
    lines.push(pet.level < pet.special.unlock
      ? `${species.icon} ${pet.name} ainda não liberou ${pet.special.name} (nível ${pet.special.unlock}); por agora, ataca do jeito normal.`
      : `${species.icon} ${pet.name} já usou ${pet.special.name} e precisa descansar para recarregar; por agora, ataca do jeito normal.`);
  }
  const useSpecial = wantsSpecial && pet.special.available;
  const petEntity = { id: `pet-${owner.id}`, name: pet.name, hp: pet.hp,
    conditions: [...(pet.conditions || [])], pronoun: 'ele' };
  const syncPetConditions = () => {
    const stored = ensurePet(owner);
    stored.conditions = [...new Set([...(stored.conditions || []).filter((x) => x === 'Inconsciente'),
      ...petEntity.conditions])];
  };
  const setClash = (tgt, extra = {}) => {
    room.combat.lastClash = { attackerKind: 'pet', attackerId: `pet-${owner.id}`,
      ownerId: owner.id, targetKind: 'monster', targetId: tgt.id, at: Date.now(),
      petSpeciesId: species.id, petAction: useSpecial ? 'special' : 'attack', ...extra };
    room.sceneActorId = owner.id;
  };
  const saveAgainstPet = (tgt, label) => {
    const saveBonus = /rak|chefe|dragão|dragao|ogro|gigante/i.test(tgt.name) ? 3 : 1;
    const roll = d(20), total = roll + saveBonus;
    broadcast(room, { type: 'dice', dice: { sides: 20, result: roll,
      label: `${tgt.name} resiste a ${label}`, at: Date.now() } });
    return { roll, saveBonus, total, dc: pet.specialDc, ok: total >= pet.specialDc };
  };
  if (useSpecial) {
    ensurePet(owner).specialUsed = true;
    const kind = pet.special.kind;
    if (kind === 'protect') {
      addCondition(owner, 'Protegido pelo pet');
      setClash(target, { effectType: 'terra', hit: true, healed: true });
      lines.push(`${species.icon} ${pet.name} usa ${pet.special.name}: entra na frente de ${owner.name} como um escudo vivo. O próximo ataque contra ${owner.name} tem −2. Especial usado — recarrega no descanso.`);
      return lines.join(' ');
    }
    if (kind === 'breath') {
      const targets = [target, ...alive().filter((m) => m.id !== target.id)].slice(0, 2);
      for (const tgt of targets) {
        const save = saveAgainstPet(tgt, pet.special.name);
        let dmg = d(6) + d(6) + Math.floor(pet.level / 2);
        if (save.ok) dmg = Math.floor(dmg / 2);
        const before = tgt.hp; tgt.hp = Math.max(0, tgt.hp - dmg);
        if (!save.ok && pet.level >= 9) addCondition(tgt, 'Amedrontado');
        setClash(tgt, { effectType: 'fogo', hit: true, killed: tgt.hp <= 0, dmg });
        lines.push(`${species.icon} ${pet.name} usa ${pet.special.name} em ${tgt.name}: o alvo rolou ${save.roll} + ${save.saveBonus} = ${save.total} contra CD ${save.dc} e ${save.ok ? 'RESISTIU, sofrendo metade' : 'FALHOU'} — ${dmg} de dano elemental (${before} → ${tgt.hp} PV)${!save.ok && pet.level >= 9 ? ', Amedrontado por 1 rodada' : ''}.`);
      }
      lines.push('Especial usado — recarrega no descanso.');
      return lines.join(' ');
    }
    if (['push', 'blind', 'restrain'].includes(kind)) {
      const save = saveAgainstPet(target, pet.special.name);
      const dice = kind === 'push' ? 6 : 4;
      let dmg = d(dice) + pet.attack.dmgBonus;
      if (save.ok) dmg = Math.max(1, Math.floor(dmg / 2));
      const before = target.hp; target.hp = Math.max(0, target.hp - dmg);
      let condition = '';
      if (!save.ok && target.hp > 0) {
        condition = kind === 'push' ? 'Caído' : kind === 'blind' ? 'Cego' : 'Preso';
        addCondition(target, condition);
        if (species.id === 'urso' && pet.level >= 9) addCondition(target, 'Amedrontado');
      }
      setClash(target, { effectType: kind === 'blind' ? 'ar' : 'terra', hit: true,
        killed: target.hp <= 0, dmg });
      const verb = species.id === 'urso' ? 'dá uma patada pesada e empurra'
        : kind === 'blind' ? 'mergulha nas garras/bico nos olhos de'
        : kind === 'restrain' ? 'prende' : 'atinge';
      lines.push(`${species.icon} ${pet.name} usa ${pet.special.name}: ${verb} ${target.name}. O alvo rolou ${save.roll} + ${save.saveBonus} = ${save.total} contra CD ${save.dc} e ${save.ok ? 'RESISTIU, sofrendo metade do dano' : 'FALHOU'} — ${dmg} de dano (${before} → ${target.hp} PV)${condition ? ` e fica ${condition} por 1 rodada${species.id === 'urso' && pet.level >= 9 ? ', Amedrontado pelo rugido' : ''}` : ''}. Especial usado — recarrega no descanso.`);
      return lines.join(' ');
    }
    // damage/distract: rolagem de ataque do pet, com efeito extra no acerto.
    const plan = attackRollModifier(petEntity, target, pet.special.name, actionText);
    const advantage = species.id === 'lobo' && pet.level >= 3
      && opts.ownerAttackedTargetId === target.id;
    const attackRoll = rollAttackD20(room, { advantage,
      label: `${pet.name} (${species.name} de ${owner.name}) — ${pet.special.name} contra ${target.name}` });
    const roll = attackRoll.roll, total = roll + pet.attack.bonus + plan.mod;
    consumeAttackModifiers(plan);
    const crit = roll === 20, hit = crit || (roll !== 1 && total >= target.ac);
    setClash(target, { effectType: 'contundente', hit, crit, killed: false });
    if (hit) {
      let dmg = d(pet.attack.dice) + d(pet.attack.dice) + (crit ? d(pet.attack.dice) : 0)
        + pet.attack.dmgBonus;
      if (species.id === 'lobo' && (hasCondition(target, 'Caído') || target.hp <= target.maxHp / 2))
        dmg += d(6);
      const before = target.hp; target.hp = Math.max(0, target.hp - dmg);
      if (kind === 'distract' && target.hp > 0) addCondition(target, 'Desequilibrado');
      const out = applyCombatOutcome(room, { attacker: petEntity, target, roll, total,
        ac: target.ac, dmg, before, attackName: pet.special.name, actionText,
        againstEnemy: true });
      syncPetConditions();
      lines.push(`${species.icon} ${pet.name} usa ${pet.special.name} contra ${target.name}: rolou ${roll} + ${pet.attack.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra CA ${target.ac}: ${crit ? 'CRÍTICO!' : 'ACERTOU!'} ${dmg} de dano (${before} → ${target.hp} PV)${kind === 'distract' && target.hp > 0 ? ' e o alvo fica Desequilibrado' : ''}.${attackRoll.note} ${out.text} Especial usado — recarrega no descanso.`);
    } else {
      const out = applyCombatOutcome(room, { attacker: petEntity, target, roll, total,
        ac: target.ac, dmg: 0, before: target.hp, attackName: pet.special.name,
        actionText, againstEnemy: true });
      syncPetConditions();
      lines.push(`${species.icon} ${pet.name} usa ${pet.special.name} contra ${target.name}: rolou ${roll} + ${pet.attack.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra CA ${target.ac}: ERROU!${attackRoll.note} ${out.text || 'O inimigo desvia no último instante.'} Especial usado — recarrega no descanso.`);
    }
    return lines.join(' ');
  }
  const attacks = species.stats.doubleAt && pet.level >= species.stats.doubleAt ? 2 : 1;
  for (let i = 0; i < attacks; i++) {
    target = target?.hp > 0 ? target : alive()[0];
    if (!target) { lines.push(`${species.icon} ${pet.name} volta para o lado de ${owner.name}, sem inimigo de pé para atacar.`); break; }
    const plan = attackRollModifier(petEntity, target, pet.attack.name, actionText);
    const advantage = species.id === 'lobo' && pet.level >= 3
      && opts.ownerAttackedTargetId === target.id;
    const attackRoll = rollAttackD20(room, { advantage,
      label: `${pet.name} (${species.name} de ${owner.name}) ataca ${target.name}` });
    const roll = attackRoll.roll, total = roll + pet.attack.bonus + plan.mod;
    consumeAttackModifiers(plan);
    const crit = roll === 20, hit = crit || (roll !== 1 && total >= target.ac);
    setClash(target, { effectType: 'contundente', hit, crit, killed: false });
    const prefix = attacks > 1 ? `${i + 1}º ataque de ${pet.name}: ` : `${species.icon} ${pet.name} (${species.name} de ${owner.name}) ataca ${target.name}: `;
    if (hit) {
      let dmg = d(pet.attack.dice) + (crit ? d(pet.attack.dice) : 0) + pet.attack.dmgBonus;
      if (species.stats.bonusVsProneAt && pet.level >= species.stats.bonusVsProneAt
          && hasCondition(target, 'Caído')) dmg += d(6);
      const before = target.hp; target.hp = Math.max(0, target.hp - dmg);
      const out = applyCombatOutcome(room, { attacker: petEntity, target, roll, total,
        ac: target.ac, dmg, before, attackName: pet.attack.name, actionText,
        againstEnemy: true });
      syncPetConditions();
      lines.push(`${prefix}rolou ${roll} + ${pet.attack.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra CA ${target.ac}${plan.notes.length ? ` (${plan.notes.join('; ')})` : ''}: ${crit ? 'CRÍTICO!' : 'ACERTOU!'} ${dmg} de dano (${before} → ${target.hp} PV).${advantage ? ' LUTA EM CONJUNTO: dono e lobo no mesmo alvo, vantagem de verdade (2d20, fica o maior).' : attackRoll.note} ${out.text}`);
    } else {
      const out = applyCombatOutcome(room, { attacker: petEntity, target, roll, total,
        ac: target.ac, dmg: 0, before: target.hp, attackName: pet.attack.name,
        actionText, againstEnemy: true });
      syncPetConditions();
      lines.push(`${prefix}rolou ${roll} + ${pet.attack.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra CA ${target.ac}${plan.notes.length ? ` (${plan.notes.join('; ')})` : ''}: ERROU!${advantage ? ' Mesmo com luta em conjunto (vantagem), o alvo escapou.' : attackRoll.note} ${out.text || 'O inimigo desvia no último instante.'}`);
    }
  }
  return lines.join(' ');
}

async function monsterTurns(room) {
  // Trava de reentrância: chamadas simultâneas (ação do jogador + narração
  // que resolve depois) NÃO rodam dois loops — era isso que pulava turno.
  if (room._monsterTurnsRunning) { room._monsterTurnsAgain = true; return; }
  room._monsterTurnsRunning = true;
  try {
    do { room._monsterTurnsAgain = false; await monsterTurnsInner(room); }
    while (room._monsterTurnsAgain && room.combat);
  } finally { room._monsterTurnsRunning = false; }
}
async function monsterTurnsInner(room) {
  skipDefeatedCombatTurn(room);
  // Roda turnos de monstros (totalmente descritos) até voltar a um jogador ou o combate acabar.
  while (room.combat) {
    const entry = room.combat.order[room.combat.idx];
    if (!entry) break;
    if (entry.kind === 'player' && entry.surprised) {
      const char = room.characters[entry.charId];
      entry.surprised = false; entry.noReaction = false;
      if (char) removeCondition(char, 'Surpreso');
      const next = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
      await narrate(room, `${entry.label} foi pego pela emboscada e perde o primeiro turno, sem conseguir reagir!`, 'combat', combatQuestion(room, next));
      advanceTurn(room); broadcastState(room); continue;
    }
    if (entry.kind === 'player') {
      const char = room.characters[entry.charId];
      // Caído a 0 PV rola a salvaguarda contra morte AUTOMATICAMENTE no
      // próprio turno e a vez progride — nunca trava esperando clique.
      if (char && isPresent(room, entry.charId) && char.hp <= 0 && !char.stable && !char.dead) {
        const text = resolveDeathSave(room, char);
        advanceTurn(room);
        const next = room.combat?.order[room.combat.idx];
        await narrate(room, text, 'combat', next ? combatQuestion(room, next) : undefined);
        broadcastState(room); continue;
      }
      // Estabilizado/morto/ausente: turno pula sozinho para o próximo.
      if (!char || !isPresent(room, entry.charId) || char.stable || char.dead) {
        advanceTurn(room); broadcastState(room); continue;
      }
      break;
    }
    if (entry.kind === 'companion') {
      const comp = companionById(room, entry.companionId);
      if (!comp || comp.hp <= 0) { advanceTurn(room); broadcastState(room); continue; }
      const foes = room.combat.monsters.filter((m) => m.hp > 0);
      if (!foes.length) break;
      const next = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
      // Habilidade de cura (druida/Iara/Coruja/Lirien): uma vez por combate,
      // ergue o aliado mais ferido em vez de atacar — apoio, não protagonismo.
      const canHeal = /(curar|Bênção|bênção|Luz élfica|Vento da anciã)/.test(comp.ability) && !comp.specialUsed;
      const wounded = presentCharacters(room).filter((c) => !c.dead && c.hp < c.maxHp)
        .sort((a, b) => (a.hp / a.maxHp) - (b.hp / b.maxHp))[0];
      broadcastState(room);
      if (canHeal && wounded && wounded.hp / wounded.maxHp <= 0.5) {
        comp.specialUsed = true;
        const healed = d(6) + 2, before = wounded.hp;
        wounded.hp = Math.min(wounded.maxHp, wounded.hp + healed);
        if (wounded.hp > 0) { wounded.stable = false; wounded.deathSaves = { s: 0, f: 0 }; }
        room.combat.lastClash = { attackerKind: 'companion', attackerId: comp.id,
          targetKind: 'player', targetId: wounded.id, effectType: 'divino', hit: true,
          healed: true, dmg: wounded.hp - before, at: Date.now() };
        await narrate(room, `Turno de ${comp.short}, aliado do grupo. ${comp.pronoun === 'ela' ? 'Ela' : 'Ele'} usa ${comp.ability.split(':')[0].toLowerCase()} em ${wounded.name}: recupera ${wounded.hp - before} PV (${before} → ${wounded.hp} PV)${before <= 0 ? ' e volta à luta!' : ''}. Depois, é a vez de ${next.label}.`, 'combat', combatQuestion(room, next));
      } else {
        const foe = [...foes].sort((a, b) => a.hp - b.hp)[0];
        const roll = d(20), total = roll + comp.bonus;
        broadcast(room, { type: 'dice', dice: { sides: 20, result: roll,
          label: `${comp.short} (aliado) ataca ${foe.name}`, at: Date.now() } });
        const crit = roll === 20, hit = crit || (roll !== 1 && total >= foe.ac);
        let text;
        if (hit) {
          const dmg = d(comp.dice) + (crit ? d(comp.dice) : 0) + comp.dmgBonus, before = foe.hp;
          foe.hp = Math.max(0, foe.hp - dmg);
          room.combat.lastClash = { attackerKind: 'companion', attackerId: comp.id,
            targetKind: 'monster', targetId: foe.id,
            effectType: damageTypeOf(comp.attackName, '', comp), hit: true, crit,
            killed: foe.hp <= 0, dmg, at: Date.now() };
          text = `Turno de ${comp.short}, aliado do grupo. ${comp.pronoun === 'ela' ? 'Ela' : 'Ele'} decide ${comp.attackName} contra ${foe.name}: rolou ${roll} + ${comp.bonus} = ${total} contra CA ${foe.ac}: ${crit ? 'CRÍTICO!' : 'ACERTOU!'} ${dmg} de dano (${before} → ${foe.hp} PV)${foe.hp <= 0 ? ` — ${foe.name} cai!` : ''}. Depois, é a vez de ${next.label}.`;
        } else {
          room.combat.lastClash = { attackerKind: 'companion', attackerId: comp.id,
            targetKind: 'monster', targetId: foe.id,
            effectType: damageTypeOf(comp.attackName, '', comp), hit: false, crit: false,
            killed: false, dmg: 0, at: Date.now() };
          text = `Turno de ${comp.short}, aliado do grupo. ${comp.pronoun === 'ela' ? 'Ela' : 'Ele'} tenta ${comp.attackName} contra ${foe.name}: rolou ${roll} + ${comp.bonus} = ${total} contra CA ${foe.ac}: ERROU, o golpe passa raspando. Depois, é a vez de ${next.label}.`;
        }
        await narrate(room, text, 'combat', combatQuestion(room, next));
      }
      broadcastState(room); await sleep(Math.min(STEP_MS, 450));
      if (room.combat && room.combat.order[room.combat.idx] === entry) advanceTurn(room);
      broadcastState(room); continue;
    }
    const mon = room.combat.monsters.find((m) => m.id === entry.monsterId);
    if (!mon || mon.hp <= 0) { advanceTurn(room); continue; }
    if (mon.surprised || entry.surprised) {
      mon.surprised = false; mon.noReaction = false;
      entry.surprised = false; entry.noReaction = false;
      removeCondition(mon, 'Surpreso');
      const next = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
      await narrate(room, `${mon.name} ainda está ${adjGender(mon, 'atordoado', 'atordoada')} pela emboscada e perde o primeiro turno, sem conseguir reagir!`, 'combat', combatQuestion(room, next));
      advanceTurn(room); broadcastState(room); continue;
    }
    const targets = presentCharacters(room).filter((c) => c.hp > 0);
    if (!targets.length) {
      const solo = presentCharacters(room).length === 1;
      for (const c of presentCharacters(room)) if (!c.dead) { c.hp = Math.max(c.hp, 1); c.conditions = []; c.deathSaves = { s: 0, f: 0 }; c.stable = false; c._wakeAfterCombat = false; }
      room.combat = null; room.phase = 'playing'; ensureStory(room).encounter = null;
      await narrate(room, solo
        ? 'Você caiu... mas a história não termina aqui. Acorda horas depois, machucado e com 1 PV, arrastado para um canto seguro. O combate acabou — descanse, cure-se e pense no próximo passo.'
        : 'O grupo caiu... mas a história não termina aqui. Vocês acordam horas depois, machucados e com 1 PV cada, arrastados para um canto seguro. O combate acabou — descansem e se curem.', 'scene');
      broadcastState(room); break;
    }
    // Alvo espalhado: monstros não focam todos no mesmo personagem (era
    // morte em um turno); preferem quem está mais inteiro, com sorteio no empate.
    // Na emboscada, o primeiro golpe mira quem ainda está surpreso.
    const ambushTargets = room.combat.ambush?.side === 'enemies' && room.combat.ambush.advantagePending
      ? targets.filter((c) => room.combat.ambush.surprisedIds.includes(c.id))
      : [];
    const pool = ambushTargets.length ? ambushTargets : targets;
    const bestRatio = Math.max(...pool.map((c) => c.hp / Math.max(1, c.maxHp)));
    const spread = pool.filter((c) => c.hp / Math.max(1, c.maxHp) >= bestRatio - 0.01);
    let target = spread[crypto.randomInt(spread.length)];
    // Pet também pode ser alvo (sem focar sempre nele): cerca de 1 em 4
    // ataques mira o companheiro que está lutando ao lado do dono.
    const petOwners = targets.filter((c) => derivedPet(c)?.hp > 0);
    let targetPetOwner = null;
    // Companheiro NPC também é alvo válido (cerca de 1 em 3 ataques quando
    // há aliado de pé): ele protege o grupo com o próprio corpo, sem focar.
    const aliveCompanions = companionsOf(room).filter((c) => c.hp > 0);
    let targetCompanion = null;
    if (!ambushTargets.length && aliveCompanions.length && crypto.randomInt(100) < 34)
      targetCompanion = aliveCompanions[crypto.randomInt(aliveCompanions.length)];
    if (!targetCompanion && !ambushTargets.length && petOwners.length && crypto.randomInt(100) < 25) {
      targetPetOwner = petOwners[crypto.randomInt(petOwners.length)];
      target = targetPetOwner;
    }
    const targetPet = targetPetOwner ? derivedPet(targetPetOwner) : null;
    const targetName = targetCompanion ? `${targetCompanion.short} (aliado do grupo)`
      : targetPet ? `${targetPet.name} (${targetPet.species} de ${target.name})` : target.name;
    const targetAc = targetCompanion ? targetCompanion.ac : targetPet ? targetPet.ac : effectiveAc(target);
    const targetEntity = targetCompanion
      ? { id: targetCompanion.id, name: targetCompanion.name, hp: targetCompanion.hp,
          maxHp: targetCompanion.maxHp, conditions: [...(targetCompanion.conditions || [])] }
      : targetPet
        ? { id: `pet-${target.id}`, name: targetPet.name, hp: targetPet.hp,
            maxHp: targetPet.maxHp, conditions: [...(targetPet.conditions || [])] }
        : target;
    const expiringConditions = ['Cego', 'Preso', 'Amedrontado']
      .filter((name) => hasCondition(mon, name));
    const next = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
    broadcastState(room); // painel mostra o turno do monstro já, sem esperar voz
    room.combat.lastClash = { attackerKind: 'monster', attackerId: mon.id,
      targetKind: targetCompanion ? 'companion' : targetPet ? 'pet' : 'player',
      targetId: targetCompanion ? targetCompanion.id : targetPet ? `pet-${target.id}` : target.id,
      ownerId: target.id, at: Date.now() };
    room.sceneActorId = target.id; // jogador alvo aparece no quadro do combate
    await narrate(room, `Turno de ${mon.name}. ${entityPronoun(mon) === 'ela' ? 'Ela' : 'Ele'} avança contra ${targetName} para ${mon.attackName || 'atacar'}! Depois ${entityPronoun(mon) === 'ela' ? 'dela' : 'dele'}, é a vez de ${next.label}.`, 'combat');
    broadcastState(room); await sleep(Math.min(STEP_MS, 450));
    if (!room.combat) break;
    const plan = attackRollModifier(mon, targetEntity, mon.attackName || '');
    const targetSurprised = room.combat.order.some((o) => o.kind === 'player' && o.charId === target.id && o.surprised);
    const advantage = consumeAmbushAdvantage(room, 'monster', target.id, targetSurprised);
    const attackRoll = rollAttackD20(room, { advantage, label: `${mon.name} ataca ${targetName}` });
    const roll = attackRoll.roll, total = roll + mon.bonus + plan.mod;
    consumeAttackModifiers(plan);
    if (targetPet) {
      const stored = ensurePet(target);
      stored.conditions = [...new Set([...(stored.conditions || []).filter((x) => x === 'Inconsciente'),
        ...targetEntity.conditions])];
    }
    const crit = roll === 20, hit = crit || (roll !== 1 && total >= targetAc);
    const modNote = plan.notes.length ? ` (${plan.notes.join('; ')})` : '';
    if (hit) {
      let dmg = d(mon.dice) + (crit ? d(mon.dice) : 0) + mon.dmgBonus;
      const before = targetCompanion ? targetCompanion.hp : targetPet ? targetPet.hp : target.hp;
      const maxBefore = targetCompanion ? targetCompanion.maxHp : targetPet ? targetPet.maxHp : target.maxHp;
      // Sem morte em um golpe: personagem/pet com PV cheio não cai num golpe
      // só, salvo crítico extremo.
      let mercyNote = '';
      if (before >= maxBefore && dmg >= before && !(crit && dmg >= before + 6)) {
        dmg = Math.max(1, before - 1);
        mercyNote = ` O golpe era para derrubar, mas ${targetName} fica de pé por um fio, com 1 PV — o próximo golpe decide.`;
      }
      if (targetCompanion) {
        const beforeComp = targetCompanion.hp;
        dmg = damageEntity(targetCompanion, dmg).dmg;
        targetCompanion.unconscious = targetCompanion.hp <= 0;
        if (targetCompanion.unconscious && !targetCompanion.conditions.includes('Inconsciente'))
          targetCompanion.conditions.push('Inconsciente');
        room.combat.lastClash = { ...room.combat.lastClash,
          effectType: damageTypeOf(mon.attackName || '', '', mon), hit: true, crit,
          killed: false, dmg, at: Date.now() };
        await narrate(room, `${mon.name} rolou ${roll} + ${mon.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra a CA ${targetAc} de ${targetName}${modNote}: ${crit ? 'CRÍTICO LENDÁRIO!' : 'ACERTOU!'} Causou ${dmg} de dano (${beforeComp} → ${targetCompanion.hp} PV).${targetCompanion.unconscious ? ` ${targetCompanion.short} cai INCONSCIENTE — não morreu de vez: cura ou descanso acorda o aliado.` : ` ${targetCompanion.short} aguenta firme ao lado do grupo.`}${attackRoll.note}${mercyNote}`, 'combat');
      }
      // Interceptar golpe: urso/tartaruga/cavalo em nível alto entra na
      // frente uma vez por combate e recebe o dano no lugar do dono.
      const ownerPet = !targetPet ? derivedPet(target) : null;
      const interceptSpecies = ownerPet ? petSpecies(ownerPet.speciesId) : null;
      room.combat.petInterceptUsed ??= [];
      const canIntercept = ownerPet?.hp > 0 && interceptSpecies?.stats.interceptAt
        && target.level >= interceptSpecies.stats.interceptAt
        && !room.combat.petInterceptUsed.includes(target.id);
      if (!targetCompanion && canIntercept) {
        room.combat.petInterceptUsed.push(target.id);
        const petHit = damagePet(room, target, dmg, mon.name);
        room.combat.lastClash = { attackerKind: 'monster', attackerId: mon.id,
          targetKind: 'pet', targetId: `pet-${target.id}`, ownerId: target.id, petSpeciesId: ownerPet.speciesId, petAction: 'hurt',
          effectType: damageTypeOf(mon.attackName || '', '', mon), hit: true, crit,
          killed: false, dmg: petHit.dmg, at: Date.now() };
        await narrate(room, `${mon.name} rolou ${roll} + ${mon.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra a CA ${targetAc} de ${target.name}${modNote}: ${crit ? 'CRÍTICO LENDÁRIO!' : 'ACERTOU!'} Mas ${ownerPet.icon} ${ownerPet.name} INTERCEPTA o golpe e entra na frente do dono! ${petHit.text} ${target.name} não recebe esse dano.${attackRoll.note}${mercyNote}`, 'combat');
      } else if (!targetCompanion && targetPet) {
        const petHit = damagePet(room, target, dmg, mon.name);
        if (crit && ensurePet(target)?.hp > 0) addCondition(ensurePet(target), 'Caído');
        room.combat.lastClash = { ...room.combat.lastClash,
          effectType: damageTypeOf(mon.attackName || '', '', mon), hit: true, crit,
          killed: false, dmg: petHit.dmg, at: Date.now() };
        await narrate(room, `${mon.name} rolou ${roll} + ${mon.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra a CA ${targetAc} de ${targetName}${modNote}: ${crit ? 'CRÍTICO LENDÁRIO!' : 'ACERTOU!'} ${petHit.text}${attackRoll.note}${mercyNote}`, 'combat');
      } else if (!targetCompanion) {
        dmg = damageEntity(target, dmg).dmg;
        const out = applyCombatOutcome(room, { attacker: mon, target, roll, total, ac: targetAc, dmg, before, attackName: mon.attackName || '', againstEnemy: false });
        await narrate(room, `${mon.name} rolou ${roll} + ${mon.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra a CA ${targetAc} de ${target.name}${modNote}: ${crit ? 'CRÍTICO LENDÁRIO!' : 'ACERTOU!'} Causou ${dmg} de dano (${before} → ${target.hp} PV).${attackRoll.note}${mercyNote} ${out.text}`, 'combat');
      }
    } else {
      const out = targetCompanion ? { text: `${targetCompanion.short} desvia no último instante e continua ao lado do grupo.` }
        : targetPet ? { text: `${targetPet.name} desvia no último instante e volta para o lado de ${target.name}.` }
        : applyCombatOutcome(room, { attacker: mon, target, roll, total, ac: targetAc, dmg: 0, before: target.hp, attackName: mon.attackName || '', againstEnemy: false });
      await narrate(room, `${mon.name} rolou ${roll} + ${mon.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra a CA ${targetAc} de ${targetName}${modNote}: ERROU!${attackRoll.note} ${out.text || `${targetName} desvia no último instante.`}`, 'combat');
    }
    // Condição de pet dura 1 rodada: depois do turno do monstro, ela sai.
    for (const name of expiringConditions) removeCondition(mon, name);
    broadcastState(room); await sleep(Math.min(STEP_MS, 450));
    // Se o anfitrião moveu o turno durante a narração, respeita a escolha
    // dele (caído rola a salvaguarda) em vez de avançar por cima.
    if (room.combat && room.combat.order[room.combat.idx] === entry) advanceTurn(room);
    broadcastState(room);
  }
  if (room.combat && room.combat.kind !== 'pvp' && room.combat.monsters.every((m) => m.hp <= 0)) {
    // Fim do combate: a vez fora de combate continua DEPOIS de quem agiu
    // por último na luta — ninguém repete a vez ao voltar à aventura.
    normalizePresence(room);
    const lastAt = room.turnOrder.indexOf(room.lastActorId);
    if (lastAt >= 0 && room.turnOrder.length > 1)
      room.turnIdx = (lastAt + 1) % room.turnOrder.length;
    for (const c of presentCharacters(room)) if (c._wakeAfterCombat && !c.dead) { c.hp = Math.max(c.hp, 1); c.stable = false; c._wakeAfterCombat = false; }
    const kind = room.combat.kind || 'goblins';
    const baseXp = { wolves: 50, goblins: 50, boss: 250, guards: 40, campaign: 50, 'campaign-boss': 250, npc: 25 }[kind] || 50;
    const encounterXp = Math.max(10, Math.round(room.combat.monsters.length * baseXp / Math.max(1, ownedCharacters(room).length)));
    clearSurprised(room);
    room.combat = null; room.phase = 'playing';
    const story = ensureStory(room);
    story.encounter = null;
    let text = '';
    if (kind === 'npc') {
      const spec = room.pendingNpcCombat || {};
      const npcName = spec.name || 'O NPC';
      const ela = (spec.pronoun || entityPronoun(spec)) === 'ela';
      if (spec.nonlethal) {
        // Briga não letal: desmaia, acorda machucado e lembra da surra —
        // ninguém morre e o NPC continua na história.
        text = `${npcName} cai DESMAIADO no chão de ${stageOf(room).place} — respiração firme, só apagado: briga não letal não mata ninguém. A multidão separa, joga água na cara ${ela ? 'dela' : 'dele'} e ${spec.short || npcName} acorda minutos depois, machucado, com vergonha e raiva guardada. O objetivo da campanha continua o mesmo: ${campaignOf(room).objective}`;
        remember(room, `Briga não letal: ${npcName} desmaiou, acordou machucado e lembra da surra; ninguém morreu.`);
      } else {
        // Morte registrada na campanha: nunca reaparece vivo depois.
        if (spec.npcId) registerDeadNpc(room, { id: spec.npcId, name: npcName,
          short: spec.short || npcName, pronoun: spec.pronoun || entityPronoun(spec) });
        text = `${npcName} cai ${ela ? 'morta' : 'morto'}, e o silêncio que sobra é pesado: todo mundo viu o que aconteceu em ${stageOf(room).place}. O corpo de ${spec.short || npcName} fica ali, gente chora, outros fogem — e guardas podem vir cobrar explicações. A reputação do grupo caiu, mas o objetivo da campanha continua o mesmo: ${campaignOf(room).objective} Recompensa: ${campaignOf(room).reward}.`;
        remember(room, `O grupo matou ${npcName} em combate; a reputação sofreu e ${ela ? 'ela' : 'ele'} não volta.`);
      }
      room.pendingNpcCombat = null;
    } else if (campaignOf(room).id !== DEFAULT_CAMPAIGN_ID) {
      const stages = stagesOf(room);
      if (kind === 'campaign-boss' && story.stage < stages.length - 1) setStage(room, stages.length - 1);
      text = `O último inimigo cai ou foge, e o silêncio volta a ${stageOf(room).place}. ${stageOf(room).desc[0]} O objetivo da campanha continua: ${campaignOf(room).objective}`;
      remember(room, `O grupo venceu um combate em ${campaignOf(room).title}.`);
    } else if (kind === 'wolves') {
      story.flags.wolvesResolved = true;
      text = `O último lobo cai e a floresta silencia. A trilha dos goblins está livre — pegadas e rodas de carroça levam à encosta. O objetivo da campanha continua: ${campaignOf(room).objective}`;
      remember(room, 'O grupo venceu os lobos da floresta.');
    } else if (kind === 'boss') {
      story.flags.bossDefeated = true; story.flags.prisonerFree = true;
      setStage(room, 6);
      text = `Rak cai do trono de sucata e os lacaios fogem gritando pela dungeon. Vocês recuperam o medalhão de Myrkul, libertam Pipo e voltam à vila como heróis: recompensa de 150 peças de ouro e festa na taverna! ${STAGES[6].desc[0]}`;
      remember(room, 'Rak foi derrotado, Pipo resgatado e o medalhão recuperado.');
    } else if (kind === 'guards') {
      text = `Os guardas recuam, assustados com aventureiros que brigam com a própria vila. A reputação de vocês sofre um arranhão, mas o objetivo da campanha continua: ${campaignOf(room).objective}`;
    } else {
      story.flags.goblinsDefeated = true;
      if (story.stage === 3) {
        setStage(room, 4);
        text = `Os guardas goblins caem ou fogem, e a porta da dungeon fica livre. Vocês entram. ${STAGES[4].desc[0]}`;
      } else if (story.stage === 4) {
        text = `Os goblins do salão caem ou fogem para a sala do chefe. Pipo, na jaula, grita: "A chave tá com o Rak! Cuidado, ele morde!" O objetivo da campanha continua: ${campaignOf(room).objective}`;
      } else {
        text = `Os goblins caem ou fogem, largando armas e suprimentos roubados. Silêncio — e o objetivo da campanha continua: ${campaignOf(room).objective}`;
      }
      remember(room, 'O grupo venceu goblins em combate.');
    }
    await narrate(room, text, 'scene');
    await narrate(room, awardXp(room, encounterXp, 'vitória no combate'), 'xp');
    broadcastState(room);
  }
}

const MONSTER_KINDS = {
  wolves: { name: 'Lobo faminto', art: '/lobo-sombrio.svg', hp: 11, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'morder', count: (n) => Math.max(1, n) },
  goblins: { name: 'Goblin', art: '/goblin.jpg', artFocus: { x: 50, y: 28 }, hp: 7, ac: 15, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com a cimitarra', count: (n) => Math.max(1, n) },
  boss: { name: 'Rak, chefe goblin', art: '/goblin.jpg', artFocus: { x: 50, y: 28 }, hp: 32, ac: 15, bonus: 5, dice: 6, dmgBonus: 3, attackName: 'golpear com a cimitarra', count: () => 1 },
  guards: { name: 'Guarda da vila', art: '/aventureiro.svg', hp: 11, ac: 16, bonus: 3, dice: 6, dmgBonus: 1, attackName: 'atacar com a lança', count: (n) => Math.max(1, n) },
};

// Balanceamento por nível e tamanho do grupo (nível 1 vencível e justo:
// perigo real, sem morte em um golpe; escala até o nível 10).
function scaledEnemy(cfg, players, isBoss) {
  const n = Math.max(1, players.length);
  const avg = players.reduce((a, c) => a + (c.level || 1), 0) / n;
  const out = { ...cfg };
  if (avg <= 2) {
    out.bonus = Math.max(0, cfg.bonus - 1);
    out.dmgBonus = Math.max(0, cfg.dmgBonus - 1);
    out.ac = Math.max(10, cfg.ac - 1);
    if (isBoss) {
      out.dice = Math.min(cfg.dice, 6);
      out.hp = Math.max(8, Math.round(cfg.hp * (n === 1 ? 0.45 : n === 2 ? 0.56 : 0.62)));
    }
  } else {
    out.hp = Math.round(cfg.hp * (1 + (avg - 2) * 0.35));
    out.bonus = cfg.bonus + Math.floor((avg - 2) / 2);
    out.dmgBonus = cfg.dmgBonus + Math.floor((avg - 2) / 3);
    out.ac = cfg.ac + Math.min(3, Math.floor((avg - 2) / 3));
  }
  return out;
}
function bossMinions(players) {
  const n = players.length;
  const avg = players.reduce((a, c) => a + (c.level || 1), 0) / Math.max(1, n);
  if (n <= 1) return 0;
  if (avg <= 2) return n <= 3 ? 1 : 2;
  return n === 2 ? 1 : n === 3 ? 2 : 3;
}
const ENCOUNTER_TABLES = {
  floresta: [
    { name: 'Lobo faminto', art: '/lobo-sombrio.svg', hp: 11, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'morder', minLevel: 1 },
    { name: 'Javali bravo', art: '/aventureiro.svg', hp: 11, ac: 11, bonus: 3, dice: 6, dmgBonus: 1, attackName: 'investir com as presas', minLevel: 1 },
    { name: 'Aranha gigante', art: '/goblin.svg', hp: 12, ac: 13, bonus: 4, dice: 6, dmgBonus: 1, attackName: 'morder com veneno', minLevel: 1 },
    { name: 'Bandido da trilha', art: '/aventureiro.svg', hp: 11, ac: 12, bonus: 3, dice: 6, dmgBonus: 1, attackName: 'atacar com a cimitarra', minLevel: 1 },
    { name: 'Urso pardo', art: '/aventureiro.svg', hp: 19, ac: 11, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'patada e mordida', minLevel: 3 },
    { name: 'Coruja-urso', art: '/goblin.svg', hp: 22, ac: 13, bonus: 5, dice: 8, dmgBonus: 2, attackName: 'garras e bico', minLevel: 4 },
  ],
  dungeon: [
    { name: 'Goblin', art: '/goblin.jpg', artFocus: { x: 50, y: 28 }, hp: 7, ac: 15, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com a cimitarra', minLevel: 1 },
    { name: 'Rato gigante', art: '/goblin.svg', hp: 7, ac: 12, bonus: 4, dice: 4, dmgBonus: 2, attackName: 'morder', minLevel: 1 },
    { name: 'Esqueleto', art: '/goblin.svg', hp: 13, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com a espada curta', minLevel: 1 },
    { name: 'Aranha gigante', art: '/goblin.svg', hp: 12, ac: 13, bonus: 4, dice: 6, dmgBonus: 1, attackName: 'morder com veneno', minLevel: 1 },
    { name: 'Cultista', art: '/aventureiro.svg', hp: 11, ac: 12, bonus: 3, dice: 6, dmgBonus: 1, attackName: 'atacar com a adaga ritual', minLevel: 2 },
    { name: 'Ogro', art: '/goblin.svg', hp: 26, ac: 11, bonus: 6, dice: 10, dmgBonus: 4, attackName: 'golpear com a clava enorme', minLevel: 4 },
  ],
  estrada: [
    { name: 'Bandido da estrada', art: '/aventureiro.svg', hp: 11, ac: 12, bonus: 3, dice: 6, dmgBonus: 1, attackName: 'atacar com a cimitarra', minLevel: 1 },
    { name: 'Lobo faminto', art: '/lobo-sombrio.svg', hp: 11, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'morder', minLevel: 1 },
    { name: 'Goblin batedor', art: '/goblin.jpg', artFocus: { x: 50, y: 28 }, hp: 7, ac: 14, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atirar com o arco curto', minLevel: 1 },
    { name: 'Capitão bandido', art: '/aventureiro.svg', hp: 22, ac: 14, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'atacar com a espada longa', minLevel: 3 },
  ],
  montanha: [
    { name: 'Lobo das alturas', art: '/lobo-sombrio.svg', hp: 11, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'morder', minLevel: 1 },
    { name: 'Harpia', art: '/goblin.svg', hp: 16, ac: 12, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'garras do alto', minLevel: 2 },
    { name: 'Ogro da montanha', art: '/goblin.svg', hp: 26, ac: 11, bonus: 6, dice: 10, dmgBonus: 4, attackName: 'golpear com a clava enorme', minLevel: 4 },
    { name: 'Urso pardo', art: '/aventureiro.svg', hp: 19, ac: 11, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'patada e mordida', minLevel: 3 },
  ],
  pantano: [
    { name: 'Sapo gigante', art: '/goblin.svg', hp: 12, ac: 11, bonus: 3, dice: 6, dmgBonus: 1, attackName: 'língua e mordida', minLevel: 1 },
    { name: 'Serpente do brejo', art: '/goblin.svg', hp: 10, ac: 13, bonus: 4, dice: 6, dmgBonus: 1, attackName: 'bote venenoso', minLevel: 1 },
    { name: 'Esqueleto afogado', art: '/goblin.svg', hp: 13, ac: 12, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com a espada enferrujada', minLevel: 2 },
    { name: 'Bruxa do brejo', art: '/aventureiro.svg', hp: 18, ac: 13, bonus: 5, dice: 8, dmgBonus: 2, attackName: 'conjura espinhos do brejo', minLevel: 4 },
  ],
  costa: [
    { name: 'Caranguejo gigante', art: '/goblin.svg', hp: 13, ac: 14, bonus: 3, dice: 6, dmgBonus: 1, attackName: 'pinça esmagadora', minLevel: 1 },
    { name: 'Pirata saqueador', art: '/aventureiro.svg', hp: 12, ac: 12, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com o sabre', minLevel: 1 },
    { name: 'Sahuagin', art: '/goblin.svg', hp: 14, ac: 12, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com a lança', minLevel: 2 },
    { name: 'Tubarão da enseada', art: '/goblin.svg', hp: 22, ac: 12, bonus: 5, dice: 8, dmgBonus: 3, attackName: 'mordida voraz', minLevel: 4 },
  ],
};
function encounterTableFor(room) {
  const stage = stageOf(room);
  const key = `${stage.id} ${stage.place || ''}`.toLowerCase();
  if (/(pantano|pântano|brejo)/.test(key)) return ENCOUNTER_TABLES.pantano;
  if (/(costa|porto|praia|enseada|mar)/.test(key)) return ENCOUNTER_TABLES.costa;
  if (/(montanha|encosta|pico|desfiladeiro)/.test(key)) return ENCOUNTER_TABLES.montanha;
  if (/(dungeon|entrada|interior|chefe|cripta|caverna|ruina)/.test(key)) return ENCOUNTER_TABLES.dungeon;
  if (/(estrada|vila|praca|praça)/.test(key)) return ENCOUNTER_TABLES.estrada;
  return ENCOUNTER_TABLES.floresta;
}
function pickEncounterSpecies(room, avgLevel, canonical) {
  const story = ensureStory(room);
  const table = encounterTableFor(room).filter((x) => avgLevel >= (x.minLevel || 1) - 1);
  const last = story.lastEncounterSpecies || [];
  // Primeiro encontro é o canônico da história (lobos na floresta,
  // goblins na dungeon, inimigo da campanha); depois varia sem repetir.
  if (!last.length && canonical?.name) {
    story.lastEncounterSpecies = [canonical.name];
    return canonical;
  }
  let options = table.filter((x) => !last.includes(x.name));
  if (!options.length) options = table.filter((x) => x.name !== last[last.length - 1]);
  const pick = options[Math.floor(Math.random() * options.length)] || table[0];
  story.lastEncounterSpecies = [...last, pick.name].slice(-3);
  return pick;
}
function startCombat(room, kind = 'goblins', opts = {}) {
  const players = presentCharacters(room);
  const companions = companionsOf(room).filter((c) => c.hp > 0);
  // Encontro considera o aliado no tamanho do grupo (equilíbrio), mas o
  // nível médio continua sendo o dos jogadores.
  const avgLevel = players.reduce((a, c) => a + (c.level || 1), 0) / Math.max(1, players.length);
  const effectiveParty = [...players, ...companions.map(() => ({ level: avgLevel }))];
  const campEnemies = campaignOf(room).enemies;
  const canonical = MONSTER_KINDS[kind] || campEnemies?.common || MONSTER_KINDS.goblins;
  const varied = ['wolves', 'goblins', 'campaign'].includes(kind)
    ? { ...pickEncounterSpecies(room, avgLevel, canonical), count: (n) => Math.max(1, n) } : null;
  const cfgBase = (kind === 'npc' && room.pendingNpcCombat && { ...room.pendingNpcCombat, count: () => 1 })
    || (kind === 'campaign-boss' && campEnemies?.boss && { ...campEnemies.boss, count: () => 1 })
    || varied || MONSTER_KINDS[kind] || MONSTER_KINDS.goblins;
  const isBossKind = kind === 'boss' || kind === 'campaign-boss';
  const cfg = kind === 'npc' ? { ...cfgBase } : { ...cfgBase, ...scaledEnemy(cfgBase, effectiveParty, isBossKind) };
  const cfgArt = officialMonsterArt({ name: cfg.name, short: cfg.short, npcId: cfg.npcId,
    art: cfg.art, artFocus: cfg.artFocus }, campaignOf(room).id);
  let monsters = Array.from({ length: cfg.count(effectiveParty.length) }, (_, i) => ({
    id: `${kind}${i + 1}`, name: cfg.count(effectiveParty.length) > 1 ? `${cfg.name} ${i + 1}` : cfg.name,
    ...cfgArt, hp: cfg.hp, maxHp: cfg.hp, ac: cfg.ac, bonus: cfg.bonus, dice: cfg.dice,
    dmgBonus: cfg.dmgBonus, attackName: cfg.attackName, conditions: [], init: d(20) + 2,
    stealth: monsterStealthBonus(kind, cfg), passivePerception: monsterPassivePerception(kind, cfg),
    pronoun: cfg.pronoun || entityPronoun(cfg), gender: cfg.gender || null, npcId: cfg.npcId || null, short: cfg.short || cfg.name }));
  if (kind === 'npc' && room.pendingNpcCombat?.guardJoins && players.length > 1) {
    const g = scaledEnemy(MONSTER_KINDS.guards, effectiveParty, false);
    const guardArt = officialMonsterArt({ name: 'Guarda da vila', art: g.art, artFocus: g.artFocus }, campaignOf(room).id);
    monsters = monsters.concat([{ id: 'guarda-ajudando', name: 'Guarda da vila', ...guardArt, hp: g.hp,
      maxHp: g.hp, ac: g.ac, bonus: g.bonus, dice: g.dice, dmgBonus: g.dmgBonus,
      attackName: g.attackName, conditions: [], init: d(20) + 2,
      stealth: monsterStealthBonus('guards', g), passivePerception: monsterPassivePerception('guards', g) }]);
  }
  if (kind === 'boss' || kind === 'campaign-boss') {
    const lacBase = kind === 'boss' ? MONSTER_KINDS.goblins
      : { ...(campaignOf(room).enemies?.common || MONSTER_KINDS.goblins) };
    const lac = scaledEnemy(lacBase, effectiveParty, false);
    const lacArt = officialMonsterArt({ name: lac.name, art: lac.art, artFocus: lac.artFocus }, campaignOf(room).id);
    monsters = monsters.concat(Array.from({ length: bossMinions(effectiveParty) }, (_, k) => k + 1).map((i) => ({ id: `boss-lacaio${i}`, name: `${lac.name} ${i}`,
      ...lacArt, hp: lac.hp, maxHp: lac.hp, ac: lac.ac, bonus: lac.bonus, dice: lac.dice,
      dmgBonus: lac.dmgBonus, attackName: lac.attackName, conditions: [], init: d(20) + 2,
      stealth: monsterStealthBonus(kind === 'boss' ? 'goblins' : 'campaign', lac),
      passivePerception: monsterPassivePerception(kind === 'boss' ? 'goblins' : 'campaign', lac) })));
  }
  clearSurprised(room);
  let ambush = null;
  const playerAmbushId = opts.playerAmbush?.charId || opts.surpriseBy || null;
  if (playerAmbushId && players.some((c) => c.id === playerAmbushId)) {
    const actor = players.find((c) => c.id === playerAmbushId);
    const stealthBonus = skillBonus(actor, 'Furtividade');
    const stealthRoll = d(20), stealthTotal = stealthRoll + stealthBonus;
    broadcast(room, { type: 'dice', dice: { sides: 20, result: stealthRoll, rolls: [stealthRoll],
      label: `${actor.name} — Furtividade da emboscada`, at: Date.now() } });
    const surprisedIds = [], noticedIds = [];
    for (const m of monsters) {
      m.surprised = stealthTotal >= m.passivePerception;
      m.noReaction = !!m.surprised;
      if (m.surprised) { addCondition(m, 'Surpreso'); surprisedIds.push(m.id); }
      else noticedIds.push(m.id);
    }
    ambush = { side: 'players', attackerId: actor.id, stealthRoll, stealthBonus, stealthTotal,
      surprisedIds, noticedIds, advantagePending: surprisedIds.length > 0, firstStrikeDone: false };
  } else if (opts.enemyAmbush) {
    const stealthBonus = Math.max(...monsters.map((m) => m.stealth ?? monsterStealthBonus(kind, cfg)));
    const stealthRoll = d(20), stealthTotal = stealthRoll + stealthBonus;
    broadcast(room, { type: 'dice', dice: { sides: 20, result: stealthRoll, rolls: [stealthRoll],
      label: 'Inimigos escondidos — Furtividade da emboscada', at: Date.now() } });
    const surprisedIds = [], noticedIds = [];
    for (const c of players) {
      if (stealthTotal >= passivePerception(c)) { addCondition(c, 'Surpreso'); surprisedIds.push(c.id); }
      else noticedIds.push(c.id);
    }
    ambush = { side: 'enemies', attackerId: null, stealthRoll, stealthBonus, stealthTotal,
      surprisedIds, noticedIds, advantagePending: surprisedIds.length > 0, firstStrikeDone: false };
  }
  const order = [
    ...players.map((c) => ({ kind: 'player', charId: c.id, label: c.name, init: d(20) + (c.init || 0),
      surprised: !!ambush?.side && ambush.side === 'enemies' && ambush.surprisedIds.includes(c.id),
      noReaction: !!ambush?.side && ambush.side === 'enemies' && ambush.surprisedIds.includes(c.id) })),
    ...companions.map((c) => ({ kind: 'companion', companionId: c.id, label: c.short, init: d(20) + 2 })),
    ...monsters.map((m) => ({ kind: 'monster', monsterId: m.id, label: m.name, init: m.init,
      surprised: !!m.surprised, noReaction: !!m.noReaction })),
  ].sort((a, b) => b.init - a.init);
  if (ambush?.side === 'players' && ambush.surprisedIds.length) {
    const at = order.findIndex((o) => o.kind === 'player' && o.charId === ambush.attackerId);
    if (at > 0) order.unshift(order.splice(at, 1)[0]);
  }
  room.combat = { kind, monsters, order, idx: 0, ambush, lastClash: null };
  room.phase = 'combat';
  remember(room, `Combate começou contra ${monsters.map((m) => m.name).join(', ')}. Aliados NPC no grupo: ${companions.map((c) => `${c.name} (${c.hp}/${c.maxHp} PV, CA ${c.ac})`).join(', ') || 'nenhum'} (encontro escalado considerando o aliado). Pets presentes ao lado dos donos: ${players.map((c) => derivedPet(c) ? `${derivedPet(c).name} (${derivedPet(c).species} de ${c.name})` : '').filter(Boolean).join(', ') || 'nenhum'}.${ambush ? ` Emboscada de ${ambush.side === 'players' ? 'jogador' : 'inimigos'}: Furtividade ${ambush.stealthTotal}, surpresos: ${ambush.surprisedIds.join(', ') || 'ninguém'}.` : ''}`);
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
      if (len > 2000000) { onClose(); return; }
      if (this.buf.length < off + len) return;
      let payload = this.buf.subarray(off, off + len);
      if (masked) { const mask = this.buf.subarray(off - 4, off); payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])); }
      this.buf = this.buf.subarray(off + len);
      if (op === 8) { onClose(); return; }
      if (op === 9) { try { this.socket.write(Buffer.from([0x8a, 0])); } catch {} continue; }
      if (op === 1 || op === 0) {
        this.frag.push(payload);
        if (this.frag.reduce((a, b) => a + b.length, 0) > 2000000) { this.frag = []; onClose(); return; }
        if (fin) { const msg = Buffer.concat(this.frag).toString('utf8'); this.frag = []; onMessage(msg); }
      }
    }
  }
}

// ---------- Ordem de turno por d20 (ideia do Gabriel) ----------
// Antes da narração, com 2+ jogadores, todos rolam um d20 puro: maior
// número joga primeiro e a sequência define os turnos da sessão (fora de
// combate, que segue a iniciativa própria). Empate rerola só entre os
// empatados. Solo pula direto para a abertura.
function orderRollLabel(room, charId) {
  const ch = room.characters[charId];
  const player = playerNameFor(room, charId);
  return player && ch && player.toLowerCase() !== ch.name.toLowerCase() ? `${ch.name} (${player})` : (ch?.name || charId);
}
async function beginOpening(room) {
  room.phase = 'playing'; room.turnIdx = 0;
  normalizePresence(room); // turnos só de quem está presente/conectado
  ensureStory(room);
  const orderLine = room.orderRoll?.done && room.turnOrder.length > 1
    ? ` Ordem de jogada definida no d20: ${room.turnOrder.map((id, i) => `${i + 1}º ${orderRollLabel(room, id)}`).join(', ')}. Quem começa é ${orderRollLabel(room, room.turnOrder[0])}.`
    : '';
  const opening = openingText(room) + orderLine;
  await narrate(room, await groqNarrate(room, {
    event: `ABERTURA da campanha "${campaignOf(room).title}" em ${campaignOf(room).place} (${campaignOf(room).region}) — INTRODUÇÃO COMPLETA obrigatória, nesta ordem: (1) mundo de Verkalis, região e lugar; (2) cada personagem presente pelo nome, essência do background e por que está ali; (3) por que estão juntos (ou história solo); (4) o problema/ameaça; (5) objetivo concreto e recompensa; (6) cena inicial com NPCs e clima.${orderLine ? ` (7) anuncie a ordem de jogada sorteada no d20 e chame ${orderRollLabel(room, room.turnOrder[0])} para começar.` : ''} Não comece direto na cena.`,
    fallback: opening, engine: opening, maxTokens: 700, maxChars: 1450,
    brevity: 'EXCEÇÃO à brevidade: 7 a 9 frases curtas, até 200 palavras, cobrindo TODOS os itens da introdução',
    instructions: OPENING_BRIEFING,
    validate: (text) => openingMissing(room, text),
    ending: turnQuestion(room) }), 'opening');
}
// Resolve a fase de ordem quando todos os pendentes rolaram. Retorna true
// se a ordem fechou e a abertura começou.
async function resolveOrderRoll(room) {
  const or = room.orderRoll;
  if (!or || or.done || room.phase !== 'order') return false;
  // Quem desconectou no meio sai da disputa; se sobrar 1, ele começa.
  or.pending = or.pending.filter((id) => isPresent(room, id));
  for (const id of Object.keys(or.rolls)) if (!isPresent(room, id)) delete or.rolls[id];
  if (or.pending.some((id) => !(or.rolls[id]?.length > or.round - 1))) return false;
  const ids = Object.keys(or.rolls);
  if (ids.length <= 1) {
    room.turnOrder = ids.length ? ids : presentCharacters(room).map((c) => c.id);
    or.done = true; or.pending = [];
    log(room, `🎲 Ordem de jogada: ${room.turnOrder.map((id) => orderRollLabel(room, id)).join(' → ')}.`);
    broadcastState(room);
    await beginOpening(room);
    return true;
  }
  const cmp = (a, b) => {
    const ra = or.rolls[a], rb = or.rolls[b];
    for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
      const diff = (rb[i] || 0) - (ra[i] || 0);
      if (diff) return diff;
    }
    return 0;
  };
  const sorted = [...ids].sort(cmp);
  const tied = sorted.filter((id, i) => (i > 0 && cmp(id, sorted[i - 1]) === 0)
    || (i < sorted.length - 1 && cmp(id, sorted[i + 1]) === 0));
  if (tied.length) {
    or.round += 1; or.pending = tied;
    log(room, `🎲 Empate na ordem entre ${tied.map((id) => orderRollLabel(room, id)).join(' e ')} — rolem o d20 de novo para desempatar!`);
    broadcastState(room);
    return false;
  }
  room.turnOrder = sorted;
  or.done = true; or.pending = [];
  or.finalOrder = sorted.map((id) => ({ charId: id, rolls: [...or.rolls[id]] }));
  log(room, `🎲 Ordem de jogada definida: ${sorted.map((id, i) => `${i + 1}º ${orderRollLabel(room, id)} (${or.rolls[id][0]})`).join(' · ')}. ${orderRollLabel(room, sorted[0])} começa!`);
  broadcastState(room);
  await beginOpening(room);
  return true;
}

// ---------- Lógica de mensagens ----------
// Sair da sala (botão nas Configurações ou desconexão): a ficha é salva na
// biblioteca, o personagem NÃO é apagado, o jogador sai da ordem de turnos/
// combate e solta teste pendente. Voltar é login + senha, na mesma sala ou
// em outra. Sessão substituída na reconexão não derruba quem já voltou.
function leaveRoom(client, intentional = false) {
  const room = client.room;
  if (!room) return null;
  const playerId = client.playerId;
  room.clients.delete(client);
  client.room = null; client.playerId = null;
  const stillHere = [...room.clients].some((c) => c.playerId === playerId);
  const p = stillHere ? null : room.players[playerId];
  if (!p) return { room, player: null, charName: null };
  p.connected = false; p.ready = false;
  syncLibraryFromRoom(room); writeLibrary(); // ficha salva ao sair
  const charName = room.characters[p.charId]?.name || 'seu personagem';
  log(room, intentional
    ? `🚪 ${p.name} saiu da sala. A ficha de ${charName} fica salva na biblioteca da mesa — é só voltar com login e senha.`
    : `👋 ${p.name} saiu. A ficha de ${charName} fica salva na biblioteca da mesa.`);
  normalizePresence(room); // sai da ordem de turnos/combate e solta teste pendente
  if (room.phase === 'order') resolveOrderRoll(room).catch((e) => console.error(e));
  if (room.combat && room.combat.order[room.combat.idx]?.kind === 'monster')
    monsterTurns(room).catch((e) => console.error(e));
  broadcastState(room);
  return { room, player: p, charName };
}
async function handle(client, raw) {
  const err = (text) => client.sendObj({ type: 'error', text });
  let m; try { m = JSON.parse(raw); } catch { return err('Mensagem inválida.'); }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return err('Mensagem inválida.');
  const room = client.room, me = room?.players[client.playerId];
  const isHost = room && room.hostId === client.playerId;
  const isTableAdmin = isTableAdminPlayer(room, client.playerId);

  if (m.type === 'create_room' || m.type === 'join_room') {
    const playerName = String(m.playerName || '').trim().slice(0, 40);
    if (!playerName) return err('Diga seu nome de jogador para entrar.');
    const origin = client.ip || 'local';
    let charId = String(m.characterId || '');
    if (['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty'].includes(charId))
      return err('Personagem inválido. Escolha um personagem da lista ou importe uma ficha nova.');
    let imported = null; // ficha nova (manual ou importada e confirmada na prévia)
    if (m.newCharacter) {
      const n = m.newCharacter;
      if (!String(n.name || '').trim()) return err('O personagem novo precisa de um nome.');
      const pin = String(m.accountPassword || '');
      if (!validPassword(pin)) return err(PASSWORD_HINT);
      if (m.existingAccount) {
        // Já tem login e senha: criar outra ficha, importar outra ou
        // substituir uma ficha própria — tudo na MESMA conta, sem login novo.
        const check = verifyAccountPassword(playerName, pin, origin);
        if (!check.ok) return err(check.error);
        const replaceId = String(m.replaceCharacterId || '');
        if (replaceId) {
          if (!accountSheetEntries(playerName).some(([id]) => id === replaceId))
            return err('Essa ficha não pertence à sua conta, então não pode ser substituída por você.');
          const oldSheet = characterLibrary[replaceId];
          imported = sanitizeCharacter({ ...(m.restoreSheet ? n : normalizeNewCharacterInput(n)), id: replaceId });
          if (!imported) return err('Não consegui montar essa ficha. Confira a prévia e tente de novo.');
          if (!imported.photo && oldSheet?.photo) { imported.photo = oldSheet.photo; imported.photoFocus = oldSheet.photoFocus; }
        } else {
          imported = sanitizeCharacter(m.restoreSheet ? { ...n, id: undefined } : normalizeNewCharacterInput(n));
          if (!imported) return err('Não consegui montar essa ficha. Confira a prévia e tente de novo.');
          while (characterLibrary[imported.id] || sheetAccounts[imported.id])
            imported.id = 'c' + uid(6);
        }
        imported.ownerName = playerName;
        charId = imported.id;
      } else if (m.restoreSheet) {
        // Restaurar a PRÓPRIA ficha do arquivo salvo no computador: se a
        // conta já existe, a senha tem que conferir com ela (ninguém
        // sobrescreve a ficha de outro com o arquivo); se o servidor foi
        // zerado, a conta nasce de novo com a ficha completa do arquivo.
        const byName = accountByPlayerName(playerName);
        if (byName) {
          const check = verifySheetPassword(byName[0], pin, origin);
          if (!check.ok) return err('Essa conta já existe e a senha não confere. Para restaurar sua ficha do arquivo, use o nome de jogador e a senha da sua conta.');
          imported = sanitizeCharacter({ ...n, id: byName[0] });
        } else {
          const wantedId = String(n.id || '');
          const record = wantedId ? passwordRecordFor(wantedId) : null;
          if (record) {
            const check = verifySheetPassword(wantedId, pin, origin);
            if (!check.ok) return err('Essa ficha já tem conta no servidor e a senha não confere. Entre em “Já tenho conta” ou restaure com a senha dela.');
            imported = sanitizeCharacter(n);
          } else if (playerNameTaken(playerName)) {
            return err(`O nome de jogador "${playerName}" já está em uso. Se essa conta é sua, restaure com a senha dela; se não é, escolha uma variação, por exemplo "${suggestPlayerName(playerName)}".`);
          } else {
            imported = sanitizeCharacter(characterLibrary[wantedId] ? { ...n, id: undefined } : n);
          }
        }
        if (!imported) return err('Não consegui restaurar essa ficha do arquivo. Confira se é o JSON salvo pela mesa.');
        imported.ownerName = playerName;
        charId = imported.id;
      } else if (playerNameTaken(playerName))
        return err(`O nome de jogador "${playerName}" já está em uso — nome de login não pode se repetir. Se essa conta é sua, entre em "Já tenho conta" com sua senha. Se não é, escolha uma variação, por exemplo "${suggestPlayerName(playerName)}".`);
      else {
        imported = sanitizeCharacter(normalizeNewCharacterInput(n));
        if (!imported) return err('Não consegui montar essa ficha. Confira a prévia e tente de novo.');
        imported.ownerName = playerName;
        charId = imported.id;
      }
    } else if (!charId) {
      // Entrada nova: nome de jogador + senha recuperam a própria ficha.
      const login = resolveAccountLogin(playerName, m.sheetPassword ?? m.password, origin, m.confirmBind);
      if (!login.ok) {
        if (login.needsConfirmation)
          return client.sendObj({ type: 'login_confirm', charId: login.charId, charName: login.charName, text: login.error });
        if (login.needsSheetChoice)
          return client.sendObj({ type: 'account_sheets_choice', sheets: login.sheets, text: login.error });
        return err(login.error);
      }
      charId = login.charId;
    } else {
      if (!characterLibrary[charId] && !Object.values(rooms).some((r) => r.characters[charId]))
        return err('Conta não encontrada. Entre com nome e senha ou importe uma ficha nova.');
      const check = verifySheetPassword(charId, m.sheetPassword ?? m.password, origin);
      if (!check.ok) return err(check.error);
      const accName = check.record?.playerName;
      const aliasSwap = SEED_SHEET_OWNERS[charId] && accName
        && nameCorrespondsToSheet(charId, accName) && nameCorrespondsToSheet(charId, playerName);
      if (accName && normalizePlayerName(accName) !== normalizePlayerName(playerName) && !aliasSwap
        && bindingIsValid(charId, check.record))
        return err('Essa ficha pertence a outra conta. Entre com o nome de jogador e a senha da conta dela.');
      if (!bindingIsValid(charId, check.record) || aliasSwap) {
        // Ficha antiga sem vínculo válido: só com nome correspondente +
        // confirmação — senha igual à de outro jogador nunca entra nela.
        if (!nameCorrespondsToSheet(charId, playerName))
          return err('Nome ou senha não conferem. Se você já tem ficha salva, confira o nome de jogador e a senha; se é novo, use “Importar ficha nova”.');
        if (m.confirmBind !== charId)
          return client.sendObj({ type: 'login_confirm', charId,
            charName: characterLibrary[charId]?.name || charId,
            text: `A senha confere com a ficha antiga de ${characterLibrary[charId]?.name || charId}. Confirme que ela é sua para vincular ao seu login.` });
        if (check.record) {
          sheetAccounts[charId] = { playerName, passwordHash: check.record.passwordHash,
            saltId: check.record.saltId || charId,
            createdAt: sheetAccounts[charId]?.createdAt || Date.now(), updatedAt: Date.now() };
          writeAccounts();
        }
      }
    }
    const r = m.type === 'create_room' ? newRoom() : rooms[String(m.code || '').toUpperCase()];
    if (!r) return err('Sala não encontrada. Confira o código do convite.');
    if (imported) {
      r.characters[charId] = { ...clone(imported), ownerId: null };
      ensureCharacter(r.characters[charId]);
      characterLibrary[charId] = libraryCopy(r.characters[charId], r);
      characterLibrary[charId].savedAt = Date.now();
      r.characters[charId].savedAt = characterLibrary[charId].savedAt;
      setSheetPassword(charId, String(m.accountPassword), playerName); // conta + ficha salvas juntas (só hash)
      writeLibrary();
    }
    // Retomada: se a biblioteca tem versão mais nova da ficha (outra sala,
    // sessão anterior), ela vale — ninguém perde nível/XP/foto/edições.
    if (!imported && characterLibrary[charId]
      && (characterLibrary[charId].savedAt || 0) > (r.characters[charId]?.savedAt || 0)) {
      const keepOwner = r.characters[charId]?.ownerId || null;
      r.characters[charId] = { ...clone(characterLibrary[charId]), ownerId: keepOwner };
      ensureCharacter(r.characters[charId]);
    }
    if (!imported && !r.characters[charId] && characterLibrary[charId]) {
      r.characters[charId] = { ...clone(characterLibrary[charId]), ownerId: null };
      ensureCharacter(r.characters[charId]);
    }
    const ch = r.characters[charId];
    if (!ch) return err('Escolha um personagem ou importe uma ficha nova.');
    const currentOwner = ch.ownerId ? r.players[ch.ownerId] : null;
    if (currentOwner?.connected
        && normalizePlayerName(currentOwner.name) !== normalizePlayerName(playerName))
      return err(`${ch.name} já está sendo jogado por outra pessoa nesta sala.`);
    // Mesmo jogador (nome + senha já conferidos) voltando após queda:
    // retoma a sessão e substitui a conexão morta — nunca fica travado
    // por 15 minutos atrás da própria sessão zumbi.
    if (currentOwner?.connected) {
      currentOwner.connected = false;
      for (const c of [...r.clients]) if (c.playerId === currentOwner.id) { r.clients.delete(c); try { c.socket?.destroy(); } catch {} }
      log(r, `🔁 ${playerName} reconectou e retomou ${ch.name} (sessão anterior substituída).`);
    }
    if (!imported) {
      const elsewhere = Object.values(rooms).filter((other) => other !== r)
        .flatMap((other) => Object.values(other.players))
        .filter((p) => p.charId === charId && p.connected);
      // Outra pessoa com o mesmo personagem em outra sala: bloqueia. O mesmo
      // jogador (nome + senha conferidos) retomando assume e a sessão velha cai.
      if (elsewhere.some((p) => normalizePlayerName(p.name) !== normalizePlayerName(playerName)))
        return err(`${ch.name} já está jogando em outra sala agora. Saia de lá primeiro para entrar aqui.`);
      for (const p of elsewhere) p.connected = false;
    }
    if (m.photo) {
      const own = validPhoto(m.photo);
      if (!own) return err('Não consegui usar essa foto. Tente outra imagem (JPG, PNG ou WebP).');
      ch.photo = own; // foto própria do login substitui o retrato padrão, visível para todos
      ch.photoFocus = sanitizePhotoFocus(m.photoFocus);
    }
    // Reconexão: mesmo personagem voltando à mesma sala retoma a identidade
    // (e o posto de anfitrião), sem duplicar jogador desconectado.
    const returning = Object.values(r.players).find((p) => p.charId === charId && !p.connected);
    const playerId = returning?.id || uid(6), token = uid(16);
    r.players[playerId] = { id: playerId, name: playerName, charId,
      ready: returning && r.phase !== 'lobby' ? true : (returning?.ready || false),
      connected: true, token };
    ch.ownerId = playerId; ch.ownerName = playerName;
    ensureCharacter(ch);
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
    case 'leave_room': {
      // Botão "Sair da sala" (Configurações): salva a ficha, sai da sala e
      // confirma para o cliente voltar à tela inicial. Personagem intacto.
      const left = leaveRoom(client, true);
      client.sendObj({ type: 'left_room', code: room.code,
        charName: left?.charName || room.characters[me.charId]?.name || null,
        text: 'Você saiu da sala. Sua ficha ficou salva — volte quando quiser com seu login e senha.' });
      break;
    }
    case 'choose_campaign': {
      if (!isHost) return err('Só o anfitrião escolhe a campanha da mesa.');
      const campaign = CAMPAIGNS.find((c) => c.id === String(m.campaignId || ''));
      if (!campaign) return err('Campanha não encontrada no catálogo.');
      if (ensureStory(room).campaign === campaign.id && room.phase === 'lobby') {
        log(room, `📖 A campanha da mesa já é "${campaign.title}" (${campaign.region}).`);
        broadcastState(room); break;
      }
      const started = room.phase !== 'lobby' || room.openingStarted;
      if (started && !m.confirm)
        return err(`A campanha atual já começou. Confirme para trocar para "${campaign.title}": a história reinicia, mas fichas e XP são mantidos.`);
      switchCampaign(room, campaign.id);
      log(room, `📖 O anfitrião escolheu a campanha "${campaign.title}" (${campaign.region}). Objetivo: ${campaign.objective} Marquem "Estou pronto" para começar.`);
      broadcast(room, { type: 'control', action: 'choose_campaign', campaignId: campaign.id });
      broadcastState(room);
      break;
    }
    case 'set_adult_mode': {
      if (!isHost) return err('Só o anfitrião liga ou desliga o modo +18 da sala.');
      room.adultMode = m.enabled === true;
      log(room, room.adultMode
        ? '🔞 O anfitrião ligou o modo +18: tom adulto de taverna, bebida, humor pesado, romance consensual sugerido. Combate com gore proporcional ao dado. Violência sexual e coerção continuam proibidas.'
        : '🌿 O anfitrião desligou o modo +18: a mesa volta ao tom padrão.');
      broadcastState(room);
      break;
    }
    case 'ready': me.ready = !!m.ready; log(room, `${me.ready ? '✅' : '⏳'} ${me.name} ${me.ready ? 'está pronto' : 'não está pronto'}.`); broadcastState(room); break;
    case 'start': {
      if (!isHost) return err('Só o anfitrião pode começar a narração.');
      // Idempotente: clique duplo, reenvio ou reconexão durante a espera da
      // IA/voz (ou depois que a campanha começou) NÃO repete a abertura.
      // A trava é marcada de forma síncrona, antes de qualquer await.
      if (room.openingStarted || room.phase !== 'lobby')
        return err('A campanha já começou: a abertura é narrada uma única vez.');
      const connected = Object.values(room.players).filter((p) => p.connected);
      if (!connected.every((p) => p.ready)) return err('Ainda há jogador que não marcou "Estou pronto".');
      room.openingStarted = true;
      normalizePresence(room); // turnos só de quem está presente/conectado
      const present = presentCharacters(room);
      if (present.length > 1) {
        // Fase de ordem: todos rolam d20, maior começa, sequência vira os
        // turnos da sessão. A abertura só narra depois que a ordem fecha.
        room.phase = 'order';
        room.orderRoll = { rolls: {}, pending: present.map((c) => c.id), round: 1, done: false };
        log(room, '🎲 Antes de começar: todos rolam um d20 para decidir a ordem de jogada — maior número joga primeiro, e essa sequência define os turnos da sessão. Empate rerola entre os empatados.');
        broadcastState(room);
      } else {
        room.orderRoll = null;
        await beginOpening(room);
      }
      break;
    }
    case 'roll_order': {
      if (room.phase !== 'order' || !room.orderRoll || room.orderRoll.done)
        return err('Não há rolagem de ordem acontecendo agora.');
      const or = room.orderRoll;
      if (!or.pending.includes(me.charId))
        return err('Você não está nesta rolagem de ordem (ou já rolou nesta rodada).');
      if ((or.rolls[me.charId]?.length || 0) >= or.round)
        return err('Você já rolou o d20 da ordem nesta rodada.');
      const roll = orderD20();
      (or.rolls[me.charId] ||= []).push(roll);
      const ch = room.characters[me.charId];
      broadcast(room, { type: 'dice', dice: { sides: 20, result: roll, label: `${ch.name} — ordem de jogada`, at: Date.now() } });
      log(room, `🎲 ${orderRollLabel(room, me.charId)} rolou ${roll} no d20 da ordem${or.round > 1 ? ' (desempate)' : ''}.`);
      broadcastState(room);
      await resolveOrderRoll(room);
      break;
    }
    case 'action': {
      if (room.phase === 'lobby') return err('A campanha ainda não começou. Marquem "Estou pronto".');
      if (room.phase === 'order') return err('Antes da narração, todos rolam o d20 da ordem de jogada.');
      const text = String(m.text || '').trim().slice(0, 500);
      if (!text) return err('Escreva o que seu personagem faz.');
      const ch = room.characters[me.charId];
      room.sceneActorId = me.charId; // foto do jogador no quadro da interação
      if (hasCondition(ch, 'Inconsciente (breve)')) {
        removeCondition(ch, 'Inconsciente (breve)'); removeCondition(ch, 'Caído');
        log(room, `💧 ${ch.name} acorda do desmaio breve com tapinhas e água na cara, ainda ouvindo as risadas da sala.`);
      }
      // Violência sexual: corte firme ANTES de qualquer IA/rolagem, em
      // qualquer modo (inclusive +18). Log sanitizado para a frase não
      // voltar no histórico nem no contexto da Groq. O turno continua.
      if (isSexualViolence(text)) {
        log(room, `✍️ ${ch.name}: [ameaça de violência sexual — cena cortada pelo Mestre]`);
        const cutText = applySexualViolenceCut(room, ch, text);
        const ending = room.pendingTest
          ? rollQuestion(room, room.characters[room.pendingTest.charId])
          : room.combat
            ? combatQuestion(room, room.combat.order[room.combat.idx])
            : turnQuestion(room, currentCharId(room));
        broadcastState(room);
        await narrate(room, cutText, 'scene', ending || turnQuestion(room, ch.id));
        broadcastState(room);
        break;
      }
      observeTableStyle(room, ch, text);
      // Em combate, ação escrita do jogador da vez também vale (golpe criativo).
      if (room.combat) {
        const entry = room.combat.order[room.combat.idx];
        if (entry.kind !== 'player' || entry.charId !== me.charId)
          return err(`Aguarde: agora é o turno de ${entry.label}. Cada jogador comanda só o próprio personagem.`);
        if (entry.surprised)
          return err(`${ch.name} foi pego pela emboscada: perde o primeiro turno e não pode reagir. O Mestre passa a vez automaticamente.`);
        log(room, `✍️ ${ch.name}: ${text}`);
        const lowText = text.toLowerCase();
        // Duelo entre jogadores por escrito: atacar o oponente, defender
        // ou desistir — sem monstro nenhum envolvido.
        if (room.combat.kind === 'pvp') {
          const opponent = room.characters[room.combat.pvp.aId === ch.id ? room.combat.pvp.bId : room.combat.pvp.aId];
          if (/(desisto|desistir|fugir|fujo|me rendo|chega)/.test(lowText)) {
            const text2 = endPvpCombat(room, `${ch.name} levanta as mãos e DESISTE do duelo contra ${opponent.name}: "Chega, você venceu." 🏆 ${opponent.name} vence por desistência e a multidão aplaude os dois.`);
            remember(room, `${ch.name} desistiu do duelo contra ${opponent.name}.`);
            await narrate(room, text2, 'combat', turnQuestion(room));
            broadcastState(room); break;
          }
          if (/(defend|defesa|guardo|protejo)/.test(lowText) && !/(ataco|bato|soco|golpe)/.test(lowText)) {
            addCondition(ch, 'Defendendo'); advanceTurn(room);
            await narrate(room, `${ch.name} fecha a guarda no duelo: postura defensiva, o próximo ataque de ${opponent.name} tem −2.`,
              'combat', combatQuestion(room, room.combat.order[room.combat.idx]));
            broadcastState(room); break;
          }
          const nonlethalDuel = !!room.combat.pvp.nonlethal;
          const res = resolvePlayerAttack(room, ch, opponent, nonlethalDuel);
          if (res.down) {
            const text2 = endPvpCombat(room, `${res.text} 🏆 ${ch.name} vence o duelo ${nonlethalDuel ? 'não letal' : 'mortal'} contra ${opponent.name}! A multidão aplaude e a aventura continua.`);
            remember(room, `${ch.name} venceu o duelo ${nonlethalDuel ? 'não letal' : 'mortal'} contra ${opponent.name}.`);
            await narrate(room, text2, 'combat', turnQuestion(room));
          } else {
            advanceTurn(room);
            await narrate(room, res.text, 'combat', combatQuestion(room, room.combat.order[room.combat.idx]));
          }
          broadcastState(room); break;
        }
        // Fogo amigo escrito em combate contra monstros: "ataco o Fulano"
        // acerta o jogador nomeado, não troca para o monstro.
        const friendlyTarget = playerAttackTarget(room, text, ch);
        if (friendlyTarget && friendlyTarget.hp > 0) {
          const res = resolvePlayerAttack(room, ch, friendlyTarget, nonlethalIntent(text));
          advanceTurn(room);
          await narrate(room, res.text, 'combat', combatQuestion(room, room.combat.order[room.combat.idx]));
          broadcastState(room); monsterTurns(room); break;
        }
        const namedMon = room.combat.monsters.find((x) => x.hp > 0 && lowText.includes(x.name.toLowerCase()))
          || (() => { const num = Number((lowText.match(/(?:goblin|inimigo|monstro|lobo|guarda|pirata|cultista|kobold)\s*(\d+)/) || [])[1]);
              const base = room.combat.monsters.filter((x) => x.hp > 0);
              return num ? base.find((x) => x.name.endsWith(' ' + num)) || base[num - 1] : null; })();
        const mon = namedMon || room.combat.monsters.find((x) => x.hp > 0);
        if (!mon) return err('Nenhum inimigo de pé.');
        if (ch.hp <= 0) return err(`${ch.name} está a 0 PV, inconsciente. Role o teste de morte na aba Combate.`);
        if (restIntent(text))
          return err('Descanso curto leva cerca de 1 hora e descanso longo a noite: não cabe no meio do combate. Defenda-se, fuja, cure-se ou termine a luta primeiro — o turno não foi gasto.');
        const allyTarget = presentCharacters(room).find((c) => c.id !== ch.id
          && lowText.includes(c.name.split(' ')[0].toLowerCase().replace(/[^a-zà-ÿ]/g, '')));
        const endCombatAction = async (narrationText) => {
          expireAmbushFirstStrike(room, ch.id);
          const petText = petCombatTurn(room, ch, mon, { actionText: text });
          const written = await aiRewriteEngineNarration(room, narrationText, ch, text);
          advanceTurn(room);
          await narrate(room, petText ? `${written} ${petText}` : written, 'combat', combatQuestion(room, room.combat.order[room.combat.idx]));
          broadcastState(room); monsterTurns(room);
        };
        // Levantar amigo caído/morto em combate: estabilizar, poção, cura
        // ou reviver — determinístico, sem virar ataque nem travar.
        const helpIntent = allyHelpFromText(room, ch, text);
        if (helpIntent) {
          const helped = performAllyHelp(room, ch, helpIntent.target, helpIntent.mode, text);
          if (helped.error) return err(helped.error);
          await endCombatAction(helped.text);
          break;
        }
        const consumableCombat = consumableResult(room, ch, text, { combat: true });
        if (consumableCombat) {
          if (consumableCombat.kind === 'answer') return err(consumableCombat.text);
          await endCombatAction(consumableCombat.text); break;
        }
        const companionCombat = companionActionResult(room, ch, text);
        if (companionCombat) { await endCombatAction(companionCombat.text); break; }
        const abilityCombat = abilityResult(room, ch, text, { combat: true });
        if (abilityCombat) {
          if (!abilityCombat.advance) return err(abilityCombat.text);
          await endCombatAction(abilityCombat.text); break;
        }
        // Beber poção em combate consome e cura (não vira ataque)
        if (/(bebo|beber|tomo|tomar|uso|usar).{0,30}poção/.test(lowText)) {
          ensureCharacter(ch);
          const idx = ch.equipment.findIndex((x) => /poção de cura/i.test(x));
          if (idx < 0) return err(`${ch.name} não tem poção de cura na ficha.`);
          removeInventoryItem(ch, (name) => /poção de cura/i.test(name));
          const before = ch.hp, healed = healCharacter(ch, d(4) + d(4) + 2);
          await endCombatAction(`${ch.name} bebe a poção de cura no meio da luta: recupera ${healed} PV (${before} → ${ch.hp} PV). A poção sai da ficha.`);
          break;
        }
        // Conversar/entregar item em combate não vira ataque
        if (/^(converso|falo|digo|pergunto|entrego|dou meu|dou minha|jogo minha|jogo meu)\b/.test(lowText)
            && !/(ataco|matar|golpe|conjuro)/.test(lowText)) {
          await endCombatAction(`${ch.name} usa o turno para falar no meio do caos, sem atacar. A cena reage às palavras — mas os inimigos não esperam gentileza.`);
          break;
        }
        // Manobras de combate: condição de verdade no motor, sem só narrar.
        const maneuver = (() => {
          const lt = text.toLowerCase();
          if (/^(me escondo|escondo|tento me esconder|fico escondido)/.test(lt) || /\bme escondo\b/.test(lt)) {
            const roll = d(20), bonus = skillBonus(ch, 'Furtividade'), total = roll + bonus;
            if (total >= 12) { addCondition(ch, 'Escondido'); return `${ch.name} se esconde nas sombras: Furtividade ${roll} + ${bonus} = ${total} contra CD 12, SUCESSO — condição Escondido (+2 no próximo ataque, inimigos têm −2 para acertar você).`; }
            return `${ch.name} tenta se esconder: Furtividade ${roll} + ${bonus} = ${total} contra CD 12, FALHOU — os inimigos viram você se mexer.`;
          }
          if (/(agarro|agarrar|seguro o inimigo|prendo o inimigo)/.test(lt)) {
            const roll = d(20), bonus = skillBonus(ch, 'Atletismo'), total = roll + bonus;
            if (total >= 13) { addCondition(mon, 'Preso'); return `${ch.name} agarra ${mon.name}: Atletismo ${roll} + ${bonus} = ${total} contra CD 13, SUCESSO — ${mon.name} fica Preso e exposto (+2 nos ataques contra ele).`; }
            return `${ch.name} tenta agarrar ${mon.name}: Atletismo ${roll} + ${bonus} = ${total} contra CD 13, FALHOU — ele escapa do aperto.`;
          }
          if (/(empurro|empurrar|derrubo|derrubar|passo a rasteira)/.test(lt) && /(inimigo|goblin|lobo|chefe|ele|ela|alvo)/.test(lt)) {
            const roll = d(20), bonus = skillBonus(ch, 'Atletismo'), total = roll + bonus;
            if (total >= 13) { addCondition(mon, 'Caído'); return `${ch.name} empurra ${mon.name} com tudo: Atletismo ${roll} + ${bonus} = ${total} contra CD 13, SUCESSO — ${mon.name} cai Caído no chão, exposto de perto.`; }
            return `${ch.name} tenta derrubar ${mon.name}: Atletismo ${roll} + ${bonus} = ${total} contra CD 13, FALHOU — ele firma os pés e continua de pé.`;
          }
          if (/^(ajudo|ajudar)\b/.test(lt) && /(aliado|amigo|companheiro|grupo)/.test(lt)) {
            const ally = presentCharacters(room).find((c) => c.id !== ch.id && c.hp > 0);
            if (ally) { addCondition(ally, 'Ajudado'); return `${ch.name} distrai ${mon.name} e abre a guarda para ${ally.name}: condição Ajudado (+2 no próximo ataque dele).`; }
            return `${ch.name} tenta ajudar, mas não há aliado de pé para aproveitar a abertura.`;
          }
          if (/(fico em defesa|defesa total|me defendo|defendendo)/.test(lt)) {
            addCondition(ch, 'Defendendo');
            return `${ch.name} fica em defesa total, escudo e corpo fechados: condição Defendendo (−2 no próximo ataque contra você).`;
          }
          if (/(desengajo|desengajar|recuo sem provocar|me afasto com cuidado)/.test(lt)) {
            addCondition(ch, 'Veloz');
            return `${ch.name} desengaja e recua sem dar as costas: condição Veloz (+2 de CA até o próximo turno).`;
          }
          return null;
        })();
        if (maneuver) { await endCombatAction(maneuver); break; }
        // Magia escrita em combate: usa CD/dano da magia, não o ataque com arma.
        const SPELL_COMBAT = [
          [/(zombaria cruel|vicious mockery)/, { name: 'Zombaria Cruel', save: 'SAB', dice: 6, note: 'dano psíquico e desvantagem no próximo ataque do alvo' }],
          [/(sussurros dissonantes|dissonant whispers)/, { name: 'Sussurros Dissonantes', save: 'SAB', dice: 6, count: 3, note: 'dano psíquico e o alvo foge com a reação' }],
          [/(leque cromático|color spray)/, { name: 'Leque Cromático', save: 'CON', dice: 10, count: 6, note: 'dano radiante em cone de cores' }],
          [/(raio de fogo|fire bolt)/, { name: 'Raio de Fogo', attack: true, dice: 10, note: 'dano de fogo' }],
          [/(explosão mística|explosao mistica|eldritch blast)/, { name: 'Explosão Mística', attack: true, dice: 10, note: 'dano de força' }],
          [/(onda trovejante|thunderwave)/, { name: 'Onda Trovejante', save: 'CON', dice: 8, count: 2, note: 'dano trovejante e empurrão' }],
          [/(enredar|entangle)/, { name: 'Enredar', save: 'FOR', dice: 1, count: 0, note: 'vinhas prendem o alvo no lugar' }],
          [/(fogo das fadas|faerie fire)/, { name: 'Fogo das Fadas', save: 'DES', dice: 1, count: 0, note: 'luz violeta marca o alvo: ataques contra ele têm vantagem' }],
          [/(mísseis mágicos|misseis magicos|magic missile)/, { name: 'Mísseis Mágicos', auto: true, dice: 4, count: 3, note: 'dano de força certeiro' }],
          [/(raio de gelo|ray of frost)/, { name: 'Raio de Gelo', attack: true, dice: 8, note: 'dano de frio e lentidão' }],
          [/(toque chocante|shocking grasp)/, { name: 'Toque Chocante', attack: true, dice: 8, note: 'dano elétrico' }],
          [/(chama sagrada|sacred flame)/, { name: 'Chama Sagrada', save: 'DES', dice: 8, note: 'dano radiante' }],
          [/(produzir chama|produce flame)/, { name: 'Produzir Chama', attack: true, dice: 8, note: 'dano de fogo' }],
          [/(chicote de espinhos|thorn whip)/, { name: 'Chicote de Espinhos', attack: true, dice: 6, note: 'dano perfurante e puxão' }],
          [/(orbe cromático|orbe cromatico|chromatic orb)/, { name: 'Orbe Cromático', attack: true, dice: 8, count: 3, note: 'dano elemental' }],
          [/(mãos flamejantes|maos flamejantes|burning hands)/, { name: 'Mãos Flamejantes', save: 'DES', dice: 6, count: 3, note: 'dano de fogo em cone' }],
          [/(palavra curativa|healing word)/, { name: 'Palavra Curativa', heal: true, dice: 4, count: 2, note: 'cura' }],
          [/(curar ferimentos|cure wounds)/, { name: 'Curar Ferimentos', heal: true, dice: 8, count: 2, note: 'cura' }],
        ];
        const spellHit = SPELL_COMBAT.find(([re]) => re.test(text.toLowerCase()));
        if (spellHit) {
          const spell = spellHit[1];
          ensureCharacter(ch);
          const known = knowsAbility(ch, [spell.name]) || sheetAbilityNames(ch).some((x) => normalizeText(x).includes(normalizeText(spell.name.split(' ')[0])));
          const cantrip = ['Zombaria Cruel', 'Raio de Fogo', 'Explosão Mística', 'Raio de Gelo', 'Toque Chocante', 'Chama Sagrada', 'Produzir Chama', 'Chicote de Espinhos'].includes(spell.name);
          if (!known)
            return err(`${ch.name} não conhece ${spell.name} (magias da ficha: ${(ch.spells || []).join(', ') || 'nenhuma'}). Escolha uma magia que conhece ou outra ação — o turno não foi gasto.`);
          if (!cantrip) {
            const maxSlots = ch.cls === 'Bruxo' ? (ch.level >= 2 ? 2 : 1)
              : (DRUID_SLOTS[clamp(ch.level, 1, 10)] || [2]).reduce((a, b) => a + b, 0);
            ch.slotsUsed = ch.slotsUsed || 0;
            if (ch.slotsUsed >= maxSlots)
              return err(`${ch.name} está sem espaços de magia (usou ${ch.slotsUsed} de ${maxSlots}). Descanse para recuperar, ou use um truque/ataque — o turno não foi gasto.`);
            ch.slotsUsed += 1;
          }
          const castAttr = ['Bardo', 'Bruxo', 'Feiticeiro', 'Paladino'].includes(ch.cls) ? 'CAR'
            : ['Druida', 'Clérigo', 'Patrulheiro'].includes(ch.cls) ? 'SAB' : 'INT';
          const spellDc = 8 + profBonusFor(ch.level) + attrMod(ch.attrs[castAttr]);
          const spellAtk = profBonusFor(ch.level) + attrMod(ch.attrs[castAttr]);
          const nextEntryS = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
          const endingS = combatQuestion(room, nextEntryS);
          let narrationS;
          if (spell.heal) {
            const target = allyTarget || ch;
            if (target.dead) return err(`${target.name} morreu: ${spell.name} não levanta quem morreu. Use magia de reviver da ficha ou o anfitrião reviva em Configurações → Painel do anfitrião.`);
            expireAmbushFirstStrike(room, ch.id);
            let healed = attrMod(ch.attrs[castAttr]);
            for (let i = 0; i < (spell.count || 1); i++) healed += d(spell.dice);
            healed = Math.max(1, healed);
            const before = target.hp; target.hp = Math.min(target.maxHp, target.hp + healed);
            if (target.hp > 0) { target.stable = false; target.deathSaves = { s: 0, f: 0 }; }
            narrationS = `${ch.name} conjura ${spell.name} em ${target.name}: recupera ${target.hp - before} PV (${before} → ${target.hp} PV)${before <= 0 ? ' e volta à luta, olhos abertos!' : ''}. Espaço de magia consumido (${ch.slotsUsed} usados).`;
          } else if (spell.auto) {
            expireAmbushFirstStrike(room, ch.id);
            let dmg = 0; for (let i = 0; i < (spell.count || 1); i++) dmg += d(spell.dice) + 1;
            const before = mon.hp; mon.hp = Math.max(0, mon.hp - dmg);
            narrationS = `${ch.name} conjura ${spell.name} contra ${mon.name}: os dardos de força acertam sem rolagem de ataque! ${dmg} de ${spell.note} (${before} → ${mon.hp} PV).`;
          } else if (spell.attack) {
            const advantage = consumeAmbushAdvantage(room, ch.id, mon.id, !!mon.surprised);
            const attackRoll = rollAttackD20(room, { advantage, label: `${ch.name} — ${spell.name}` });
            const roll = attackRoll.roll, total = roll + spellAtk;
            if (roll === 20 || (roll !== 1 && total >= mon.ac)) {
              let dmg = 0; for (let i = 0; i < (spell.count ?? 1); i++) dmg += d(spell.dice); if (roll === 20) dmg += d(spell.dice); const before = mon.hp;
              mon.hp = Math.max(0, mon.hp - dmg);
              narrationS = `${ch.name} conjura ${spell.name} contra ${mon.name}: rolou ${roll} + ${spellAtk} = ${total} contra CA ${mon.ac}: ACERTOU! ${dmg} de ${spell.note} (${before} → ${mon.hp} PV).${attackRoll.note}`;
            } else narrationS = `${ch.name} conjura ${spell.name} contra ${mon.name}: rolou ${roll} + ${spellAtk} = ${total} contra CA ${mon.ac}: ERROU, a magia passa raspando.${attackRoll.note}`;
          } else {
            expireAmbushFirstStrike(room, ch.id);
            const saveRoll = d(20), saveBonus = 1, saveTotal = saveRoll + saveBonus;
            broadcast(room, { type: 'dice', dice: { sides: 20, result: saveRoll, label: `${mon.name} resiste a ${spell.name}`, at: Date.now() } });
            let dmg = 0; for (let i = 0; i < (spell.count || 1); i++) dmg += d(spell.dice);
            if (saveTotal >= spellDc) {
              if (spell.name === 'Sussurros Dissonantes' || spell.name === 'Leque Cromático') dmg = Math.floor(dmg / 2);
              else dmg = 0;
              const before = mon.hp; mon.hp = Math.max(0, mon.hp - dmg);
              narrationS = `${ch.name} conjura ${spell.name} em ${mon.name}: o alvo rolou ${saveRoll} + ${saveBonus} = ${saveTotal} contra CD ${spellDc} de ${spell.save} e RESISTIU${dmg ? `, sofrendo só ${dmg} de dano (${before} → ${mon.hp} PV)` : ', sem sofrer dano'}.`;
            } else {
              const before = mon.hp; mon.hp = Math.max(0, mon.hp - dmg);
              if (spell.name === 'Zombaria Cruel' || spell.name === 'Fogo das Fadas') addCondition(mon, 'Desequilibrado');
              if (spell.name === 'Enredar') addCondition(mon, 'Preso');
              narrationS = `${ch.name} conjura ${spell.name} em ${mon.name}: o alvo rolou ${saveRoll} + ${saveBonus} = ${saveTotal} contra CD ${spellDc} de ${spell.save} e FALHOU! ${dmg} de dano — ${spell.note} (${before} → ${mon.hp} PV).`;
            }
          }
          const petSpellText = petCombatTurn(room, ch, mon, { actionText: text, ownerAttackedTargetId: mon.id });
          const writtenSpell = await aiRewriteEngineNarration(room, narrationS, ch, text);
          advanceTurn(room);
          await narrate(room, petSpellText ? `${writtenSpell} ${petSpellText}` : writtenSpell, 'combat', endingS);
          broadcastState(room);
          monsterTurns(room);
          break;
        }
        // Ataque escrito: narra a ação descrita (sem ecoar a frase) e,
        // para o monge, golpe duplo/rajada rola TODOS os ataques.
        const rapierHit = /(rapieira|rapier)/i.test(text);
        const weaponOverride = rapierHit
          ? { name: 'Rapieira', bonus: profBonusFor(ch.level) + attrMod(ch.attrs.DES), dice: 8, dmgBonus: attrMod(ch.attrs.DES) }
          : null;
        const ammoUsed = consumeAmmo(ch, text);
        if (!ammoUsed.ok) return err(ammoUsed.error);
        const monkPlan = weaponOverride ? null : monkStrikePlan(ch, text);
        const strikes = monkPlan ? monkPlan.names : (ch.extraAttackArmed ? [null, null] : [null]);
        if (ch.extraAttackArmed) ch.extraAttackArmed = false;
        const strikeLines = []; let lastHitOut = null;
        for (let i = 0; i < strikes.length; i++) {
          const strike = strikes[i];
          if (mon.hp <= 0) { strikeLines.push(`O ${i + 1}º golpe nem precisa sair: ${mon.name} já caiu.`); break; }
          const plan = attackRollModifier(ch, mon, strike || ch.attack.name, text);
          const atk = weaponOverride || ch.attack;
          const advantage = i === 0 && consumeAmbushAdvantage(room, ch.id, mon.id, !!mon.surprised);
          const attackRoll = rollAttackD20(room, { advantage, label: `${ch.name} — ${strike || atk.name} contra ${mon.name}` });
          const roll = attackRoll.roll;
          let total = roll + atk.bonus + plan.mod;
          let inspNote = '';
          if (roll !== 1 && total < mon.ac && ch.inspirationDie) {
            const inspRoll = d(ch.inspirationDie);
            if (total + inspRoll >= mon.ac) { total += inspRoll; inspNote = ` 🎵 Inspiração de Bardo +${inspRoll} vira o erro em acerto!`; }
            else inspNote = ` 🎵 Inspiração de Bardo +${inspRoll}, mas nem assim acertou.`;
            ch.inspirationDie = 0;
          }
          consumeAttackModifiers(plan);
          const crit = roll === 20, hit = crit || (roll !== 1 && total >= mon.ac);
          const modNote = plan.notes.length ? ` (${plan.notes.join('; ')})` : '';
          const prefix = monkPlan ? `${i + 1}º golpe (${strike}): ` : '';
          if (hit) {
            const abilityBonus = consumeAttackAbilityBonuses(room, ch, mon);
            const dmg = d(atk.dice) + (crit ? d(atk.dice) : 0) + atk.dmgBonus + abilityBonus.dmg, before = mon.hp;
            mon.hp = Math.max(0, mon.hp - dmg);
            const out = applyCombatOutcome(room, { attacker: ch, target: mon, roll, total, ac: mon.ac, dmg, before, attackName: strike || atk.name, actionText: text, againstEnemy: true });
            lastHitOut = out;
            // Sequência: linha compacta por golpe (o gore entra uma vez no
            // fim) para nenhum ataque sumir no teto da narração de combate.
            strikeLines.push(`${prefix}rolou ${roll} + ${atk.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra CA ${mon.ac}${modNote}${inspNote}: ${crit ? 'CRÍTICO LENDÁRIO!' : 'ACERTOU!'} ${dmg} de dano (${before} → ${mon.hp} PV).${abilityBonus.note}${attackRoll.note}${monkPlan ? '' : ' ' + out.text}`);
          } else {
            const out = applyCombatOutcome(room, { attacker: ch, target: mon, roll, total, ac: mon.ac, dmg: 0, before: mon.hp, attackName: strike || atk.name, actionText: text, againstEnemy: true });
            strikeLines.push(`${prefix}rolou ${roll} + ${atk.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra CA ${mon.ac}${modNote}: ERROU!${attackRoll.note}${monkPlan && roll !== 1 ? ' Passa raspando.' : ' ' + (out.text || 'O inimigo desvia no último instante.')}`);
          }
        }
        const nextEntry = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
        const ending = combatQuestion(room, nextEntry);
        const engineAttackText = `${describeWrittenAttack(ch, text, mon, monkPlan)}!${ammoUsed.note}${monkPlan ? ` (${monkPlan.explain}.${monkPlan.focusNote ? ' ' + monkPlan.focusNote : ''})` : ''} ${strikeLines.join(' ')}${monkPlan && lastHitOut?.text ? ' ' + lastHitOut.text : ''}`;
        const petAttackText = petCombatTurn(room, ch, mon, { actionText: text, ownerAttackedTargetId: mon.id });
        const writtenAttack = await aiRewriteEngineNarration(room, engineAttackText, ch, text);
        advanceTurn(room);
        await narrate(room, petAttackText ? `${writtenAttack} ${petAttackText}` : writtenAttack, 'combat', ending);
        broadcastState(room);
        monsterTurns(room);
        break;
      }
      // Socorrer amigo caído/morto fora de combate não espera a vez:
      // estabilizar, dar poção, curar ou reviver resolve na hora.
      const outsideHelp = ch.hp > 0 && !ch.dead ? allyHelpFromText(room, ch, text) : null;
      if (outsideHelp) {
        const helped = performAllyHelp(room, ch, outsideHelp.target, outsideHelp.mode, text);
        if (helped.error) return err(helped.error);
        log(room, `✍️ ${ch.name}: ${text}`);
        broadcastState(room);
        await narrate(room, helped.text, 'scene', turnQuestion(room));
        broadcastState(room);
        break;
      }
      if (currentCharId(room) !== me.charId) return err(`Aguarde: agora é o turno de ${room.characters[currentCharId(room)]?.name}. Cada jogador comanda só o próprio personagem.`);
      if (room.pendingTest) return err('Role o dado do teste pedido antes de outra ação.');
      if (ch.dead) return err(`${ch.name} morreu e não consegue agir. Um aliado com magia de reviver pode levantar, ou o anfitrião reviva em Configurações → Painel do anfitrião → Reviver.`);
      if (ch.hp <= 0) return err(`${ch.name} está a 0 PV, inconsciente: não consegue agir. Um aliado pode estabilizar/curar (botões na aba Combate ou escrevendo a ação), ou o anfitrião levanta em Configurações → Painel do anfitrião.`);
      log(room, `✍️ ${ch.name}: ${text}`);
      // IA PRIMEIRO, de verdade: com a Groq ativa, nenhum ramo roteirizado
      // roda antes nem engessa a decisão — o Mestre improvisa a partir da
      // fala do jogador e a programação só valida dado/PV/CA/XP e guardas
      // essenciais. O roteirizado só entra se a IA estiver desligada, no
      // limite ou falhar de verdade (fallback visível no cartão do anfitrião).
      // Briga com outro JOGADOR por escrito vira desafio (aceita/recusa),
      // nunca dano direto sem chance de recusar. Não letal é o padrão;
      // mortal só se a frase disser matar/mortal com todas as letras.
      const pvpWrittenTarget = playerAttackTarget(room, text, ch);
      if (pvpWrittenTarget && pvpWrittenTarget.hp > 0 && !pvpWrittenTarget.dead) {
        if (room.pvpChallenge) return err('Já há um desafio esperando resposta. Aguardem o aceite ou a recusa.');
        const mortal = /(matar|mato|mortal|até a morte|ate a morte|duelo mortal)/.test(text.toLowerCase())
          && !nonlethalIntent(text);
        room.pvpChallenge = { fromCharId: ch.id, toCharId: pvpWrittenTarget.id, nonlethal: !mortal, at: Date.now() };
        log(room, `🥊 ${ch.name} desafiou ${pvpWrittenTarget.name} para ${mortal ? 'um duelo mortal' : 'uma briga não letal'}.`);
        broadcastState(room);
        await narrate(room, pvpChallengeText(room, ch, pvpWrittenTarget, !mortal), 'scene', turnQuestion(room, pvpWrittenTarget.id));
        broadcastState(room);
        break;
      }
      const npcAttackRaw = attackNpcTarget(room, text.toLowerCase());
      // Ameaça condicional ("se me atacar, te mato") não bypassa a IA nem
      // vira combate: é aviso/intimidação, decidido como ação normal.
      const npcAttack = npcAttackRaw && !isConditionalFightOnly(text.toLowerCase()) && !declaresNoFight(text) ? npcAttackRaw : null;
      // Magia nomeada fora da ficha e ataque explícito a inimigo PRESENTE
      // (Rak/goblins já na dungeon) são decididos pelo motor, antes da IA:
      // nada de Fogo das Fadas virando Arcanismo nem ataque virando viagem.
      const unknownSpell = unknownNamedSpell(ch, text);
      // Inspiração de Bardo: concede o dado ao aliado (usos = CAR), que é
      // somado de verdade quando ele falhar num teste/ataque por pouco.
      let inspirationNote = '';
      if (/(inspiração|inspiracao|inspirar|inspiro)/i.test(text) && ch.cls === 'Bardo') {
        const ally = presentCharacters(room).find((c) => c.id !== ch.id
          && text.toLowerCase().includes(c.name.split(' ')[0].toLowerCase().replace(/[^a-zà-ÿ]/g, '')));
        const maxUses = Math.max(1, attrMod(ch.attrs.CAR));
        ch.inspirationUsed = ch.inspirationUsed || 0;
        if (ally && ch.inspirationUsed < maxUses) {
          ch.inspirationUsed += 1;
          ally.inspirationDie = ch.level >= 10 ? 10 : ch.level >= 5 ? 8 : 6;
          inspirationNote = `${ch.name} concede Inspiração de Bardo a ${ally.name}: dado d${ally.inspirationDie} guardado para somar a um teste ou ataque que falhar (${ch.inspirationUsed} de ${maxUses} usos). `;
          remember(room, inspirationNote.trim());
        } else if (ally) inspirationNote = `${ch.name} tenta inspirar ${ally.name}, mas já usou toda a Inspiração (${maxUses} usos; descanso longo recupera). `;
      }
      const stageNow = ensureStory(room).stage;
      const presentEnemyAttack = !unknownSpell && !npcAttack && hasExplicitCombatIntent(room, text)
        && campaignOf(room).id === DEFAULT_CAMPAIGN_ID && stageNow >= 3
        && /(rak|chefe goblin|goblin|goblins)/.test(text.toLowerCase());
      const ambushAttack = !unknownSpell && !npcAttack && ambushIntent(text)
        && hasExplicitCombatIntent(room, text);
      const restingAction = restIntent(text);
      const companionResult = companionActionResult(room, ch, text);
      const ability = companionResult ? null : abilityResult(room, ch, text);
      const consumable = companionResult || ability ? null : consumableResult(room, ch, text);
      const economyIntent = /(comprar|compro|adquirir|vendo|vender|vendendo|aposto|apostar|aposta)/i.test(text);
      const aiDecision = (npcAttack || unknownSpell || presentEnemyAttack || ambushAttack || restingAction || companionResult || ability || consumable || economyIntent) ? null
        : (aiUnavailableReason() ? null : await groqDecideAction(room, ch, text));
      let result;
      if (companionResult) {
        result = companionResult;
      } else if (ability) {
        result = { kind: ability.advance ? 'narrate' : 'answer', advance: !!ability.advance, text: ability.text, effectType: ability.effectType };
      } else if (consumable) {
        result = consumable;
      } else if (economyIntent) {
        result = interpretAction(room, ch, text);
      } else if (restingAction) {
        // Descanso é mecânica do motor (PV/Dado de Vida/recursos), sem a IA
        // transformar em Medicina, descoberta ou XP.
        result = interpretAction(room, ch, text);
      } else if (inspirationNote && !unknownSpell
          && !/(conjuro|lanço|lanco|ataco|ataque|zombaria|magia|golpe)/i.test(text)) {
        result = { kind: 'narrate', advance: true, text: inspirationNote.trim() };
      } else if (unknownSpell) {
        result = { kind: 'answer', text: `Espera, ${ch.name}: você não conhece ${unknownSpell} — ela não está na sua ficha${unknownSpell.startsWith('Explosão') && ch.cls === 'Bruxo' ? ' (a invocação Explosão Mística libera no nível 2, na aba Level Up)' : ''}. Magias da ficha: ${(ch.spells || []).join(', ') || 'nenhuma'}. Quer conjurar uma dessas, ou fazer outra coisa? O turno continua seu.` };
      } else if (presentEnemyAttack || ambushAttack) {
        result = interpretAction(room, ch, text);
        if (result.kind === 'combat' && result.lead)
          result.lead = await aiRewriteEngineNarration(room, result.lead, ch, text);
      } else if (npcAttack) {
        result = npcCombatResult(room, ch, npcAttack, { nonlethal: nonlethalIntent(text) });
        // O motor garante combate/consequência, mas quem ESCREVE a cena é a
        // IA, reagindo à fala exata e à conversa — roteiro só de reserva.
        if (result.kind === 'combat') {
          const lead = await aiRewriteEngineNarration(room, result.lead, ch, text);
          if (lead.toLowerCase().includes(String(npcAttack.short || npcAttack.name).toLowerCase().replace(/^o |^a /, '')))
            result.lead = lead;
        } else if (result.kind === 'answer') {
          result.text = await groqNarrate(room, {
            event: 'o jogador tentou atacar um NPC que não pode ser atacado agora (morto ou ausente): explique dentro da cena, com as consequências e opções, sem iniciar combate',
            fallback: result.text, actor: ch, action: text, engine: result.text,
            maxTokens: 220, maxChars: 700, ending: turnQuestion(room, ch.id) });
          result.ai = true;
        }
      } else if (aiDecision) {
        ensureStory(room).actions += 1;
        if (aiDecision.moveStage >= 0) {
        const curStage = ensureStory(room).stage;
        const intentionalBack = /(voltar|voltamos|retornar|sair|saímos|praça|vila|taverna|recuar|fugir para)/i.test(text);
        setStage(room, clamp(aiDecision.moveStage, intentionalBack ? curStage - 1 : curStage, curStage + 1));
      }
        result = aiDecision;
      } else {
        noteScriptedFallback(room);
        result = interpretAction(room, ch, text);
      }
      if (inspirationNote && result.kind !== 'narrate') log(room, `🎵 ${inspirationNote.trim()}`);
      remember(room, `${ch.name} fez/disse: "${text.slice(0, 160)}"`);
      if (result.kind === 'answer') {
        // Alternância estrita: pergunta, esclarecimento e recusa do motor
        // ("Espera, ...") não gastam a vez; resposta substantiva à ação do
        // jogador PASSA a vez — ninguém age duas vezes seguidas.
        const keepTurn = isQuestion(text.toLowerCase())
          || /^Espera,/.test(result.text || '') || /quero interpretar certo/.test(result.text || '');
        const answerEnding = keepTurn ? turnQuestion(room, ch.id) : nextTurnQuestion(room);
        if (!keepTurn) advanceTurn(room);
        await narrate(room, result.ai ? result.text : await groqNarrate(room, {
          event: 'pergunta do jogador: responda direto, sem pedir rolagem e sem consumir o turno',
          fallback: result.text, actor: ch, action: text, engine: result.text, maxTokens: 200, maxChars: 700,
          brevity: '2 a 3 frases curtas, no máximo 70 palavras', ending: answerEnding }), 'answer', answerEnding);
      } else if (result.kind === 'combat') {
        ensureStory(room).encounter = null;
        const playerAmbush = ambushIntent(text);
        const enemyAmbush = !playerAmbush && (result.enemyAmbush || enemyAmbushNarration(result.lead))
          && sceneAmbushProne(room) && !hasExplicitCombatIntent(room, text);
        const order = startCombat(room, result.combatKind || 'goblins',
          playerAmbush ? { playerAmbush: { charId: me.charId } }
            : enemyAmbush ? { enemyAmbush: true } : {});
        const lead = result.lead || `${ch.name} parte para o ataque!`;
        const ambushText = ambushNarration(room);
        const firstActing = order.find((o) => !o.surprised) || order[0];
        await narrate(room, `${lead}${ambushText ? ` ${ambushText}` : ''} Iniciativa: ${order.map((o) => `${o.label} (${o.init})${o.surprised ? ' [surpreso]' : ''}`).join(', ')}. Quem age primeiro é ${firstActing.label}.`, 'combat', combatQuestion(room, order[0]));
        broadcastState(room);
        monsterTurns(room);
      } else if (result.kind === 'narrate') {
        const ending = result.advance ? nextTurnQuestion(room) : turnQuestion(room, ch.id);
        // Cotidiano roteirizado (agradecer/despedir/sair/andar) vai direto:
        // re-narrar pela IA poderia trocar a despedida por texto genérico.
        const petReaction = result.rest ? '' : petReactionText(room, ch, text, result.text);
        const scriptedWithPet = petReaction && !result.text.includes(derivedPet(ch)?.name || '\u0000')
          ? `${result.text} ${petReaction}` : result.text;
        let narrationText = (result.ai || result.rest) ? scriptedWithPet : await groqNarrate(room, {
          event: 'ação livre do jogador transformada em ação no jogo, com consequência narrada e reação dos NPCs',
          fallback: scriptedWithPet, actor: ch, action: text, engine: scriptedWithPet,
          maxTokens: 220, maxChars: 700, ending });
        // Cotidiano reescrito pela IA precisa continuar sendo o cotidiano
        // dito (despedir/sair/agradecer); se ela trocar a cena, vale o fato.
        if (petReaction && derivedPet(ch) && !narrationText.includes(derivedPet(ch).name))
          narrationText = `${narrationText.replace(ending, '').trim()} ${petReaction}`;
        if (!result.ai && everydayActionKind(text)
            && !/(desped|sai|retira|agradece|obrigad|entra|anda|caminha|água|agua|senta|acena|cumprimenta|praça|praca|porta)/i.test(narrationText))
          narrationText = scriptedWithPet;
        if (result.advance) advanceTurn(room);
        broadcastState(room);
        await narrate(room, narrationText, 'scene', ending);
        broadcastState(room);
      } else {
        const test = result.test;
        applyPetToTest(test, ch, text);
        const testPetReaction = petReactionText(room, ch, text, test.lead);
        if (testPetReaction && derivedPet(ch) && !test.lead.includes(derivedPet(ch).name)
            && ['Persuasão', 'Intimidação', 'Enganação', 'Atuação', 'Intuição'].includes(test.skill))
          test.lead = `${test.lead} ${testPetReaction}`;
        if (ch.nextTestBonus) {
          test.bonus += ch.nextTestBonus;
          test.lead = `${test.lead} (Vantagem narrativa do feito anterior: +${ch.nextTestBonus} neste teste.)`;
          ch.nextTestBonus = 0;
        }
        room.pendingTest = { charId: me.charId, action: text, ...test };
        const instruction = `Teste de ${test.skill}: ${test.advantage ? 'VANTAGEM (2d20, fica o maior) ' : ''}d20 ${test.bonus >= 0 ? '+' : ''}${test.bonus}, precisa de ${test.dc} ou mais.${test.petNote ? ` ${test.petNote}` : ''}`;
        let lead = result.ai ? test.lead : await groqNarrate(room, {
          event: `ação do jogador que exige teste de ${test.skill}: narre a tentativa e a reação do NPC/mundo, sem dizer o resultado`,
          fallback: test.lead, actor: ch, action: text, engine: test.lead, maxTokens: 180, maxChars: 420,
          brevity: '1 a 2 frases curtas, no máximo 45 palavras' });
        // Cena encenada reescrita precisa manter os detalhes do jogador.
        const staged = stagedSceneDetails(text);
        if (!result.ai && staged.length >= 2
            && staged.filter((re) => re.test(lead.toLowerCase())).length < Math.min(2, staged.length))
          lead = test.lead;
        await narrate(room, `${lead} ${instruction}`, 'test', rollQuestion(room, ch));
      }
      break;
    }
    case 'roll_test': {
      const pt = room.pendingTest;
      if (!pt) return err('Nenhum teste pendente.');
      if (pt.charId !== me.charId) return err('Só quem está agindo rola este dado.');
      const firstRoll = d(20), secondRoll = pt.advantage ? d(20) : null;
      const roll = pt.advantage ? Math.max(firstRoll, secondRoll) : firstRoll;
      const advantageNote = pt.advantage
        ? ` VANTAGEM${pt.petNote ? ` (${pt.petNote})` : ''}: rolou ${firstRoll} e ${secondRoll}, ficou o maior (${roll}).` : '';
      let total = roll + pt.bonus;
      let inspirationUsedNote = '';
      const guidanceActor = room.characters[pt.charId];
      if (guidanceActor?.guidanceDie) { const g = d(guidanceActor.guidanceDie); total += g; inspirationUsedNote += ` ✨ Orientação +${g}.`; guidanceActor.guidanceDie = 0; }
      if (guidanceActor && hasCondition(guidanceActor, 'Abençoado')) { const b = d(4); total += b; inspirationUsedNote += ` ✨ Bênção +${b}.`; }
      const ptActor = room.characters[pt.charId];
      if (total < pt.dc && ptActor?.inspirationDie && roll !== 1) {
        const inspRoll = d(ptActor.inspirationDie);
        if (total + inspRoll >= pt.dc) {
          inspirationUsedNote = ` 🎵 Inspiração de Bardo: +${inspRoll} no dado guardado vira a falha em sucesso!`;
          total += inspRoll;
        } else inspirationUsedNote = ` 🎵 Inspiração de Bardo rolou +${inspRoll}, mas nem assim alcançou.`;
        ptActor.inspirationDie = 0;
      }
      const ok = total >= pt.dc;
      room.pendingTest = null;
      broadcast(room, { type: 'dice', dice: { sides: 20, result: roll, label: `${room.characters[pt.charId].name} — ${pt.skill}${pt.advantage ? ` (vantagem: ${firstRoll} e ${secondRoll})` : ''}`, at: Date.now() } });
      // Com Groq ligada, a IA decide e escreve a consequência livremente; o
      // motor só valida o dado e registra efeitos (descoberta/atitude/cena/XP).
      // Roteirizado só se a Groq estiver desligada ou falhar de verdade.
      const actor = room.characters[pt.charId];
      room.sceneActorId = pt.charId;
      const head = `${actor.name} rolou ${roll} ${pt.bonus >= 0 ? '+' : '−'} ${Math.abs(pt.bonus)} = ${total}, precisava de ${pt.dc}: ${ok ? 'SUCESSO!' : 'Não foi dessa vez.'}${advantageNote}${inspirationUsedNote}[${outcomeTier(roll, total, pt.dc).label}] `;
      const aiOutcome = await groqResolveOutcome(room, actor, pt, roll, total, ok);
      let text;
      if (aiOutcome) {
        const story = ensureStory(room);
        if (pt.crowd) story.flags.crowdAttempts = (story.flags.crowdAttempts || 0) + 1;
        if (pt.npcId) recordSocial(room, pt.npcId,
          pt.crowd ? 'anúncio público na taverna' : pt.skill, ok, aiOutcome.attitudeDelta);
        let extra = '';
        if (aiOutcome.revealInfo && ok) {
          story.flags.heardRumor = true; story.flags.knowsDungeon = true;
          const discovery = grantDiscovery(room, 'local-dungeon', 'O esconderijo dos goblins',
            'uma dungeon na encosta da floresta, seguindo a trilha depois da vila; o chefe Rak guarda o aprendiz e o medalhão');
          if (discovery) extra += ` ${discoveryText(discovery)}`;
        }
        if (aiOutcome.moveStage >= 0) {
        const curStage = ensureStory(room).stage;
        const intentionalBack = /(voltar|voltamos|retornar|sair|saímos|praça|vila|taverna|recuar|fugir para)/i.test(text);
        setStage(room, clamp(aiOutcome.moveStage, intentionalBack ? curStage - 1 : curStage, curStage + 1));
      }
        if (aiOutcome.memory) remember(room, aiOutcome.memory);
        if (ok && coinOffer(pt.action) > 0 && ['persuade', 'ai-test'].includes(pt.intent)) {
          ensureCharacter(actor);
          const paid = Math.min(coinOffer(pt.action), actor.gold);
          if (paid > 0) { actor.gold -= paid; extra += ` As ${paid} po mudam de bolso (restam ${actor.gold} po na ficha).`; }
        }
        remember(room, `${actor.name} ${ok ? 'conseguiu' : 'falhou'} num teste de ${pt.skill} (${total} contra CD ${pt.dc}).`);
        if (aiOutcome.xp > 0) extra += ` ${awardXp(room, aiOutcome.xp, 'descoberta importante')}`;
        const scaled = applyTestOutcome(room, actor, pt, roll, total, ok);
        advanceTurn(room);
        text = `${head}${aiOutcome.narration}${extra}${scaled.text ? ` ${scaled.text}` : ''}`;
      } else {
        noteScriptedFallback(room);
        const scripted = resolveTest(room, actor, pt, roll, total, ok);
        advanceTurn(room);
        text = advantageNote && !scripted.includes('VANTAGEM')
          ? scripted.replace(/(Não foi dessa vez\.|SUCESSO!)/, `$1${advantageNote}`)
          : scripted;
      }
      await narrate(room, text, 'outcome', turnQuestion(room));
      broadcastState(room);
      break;
    }
    case 'free_roll': {
      if (![4,5,6,7,8,9,10,12,20,100].includes(+m.sides)) return err('Dado inválido: use d4, d5, d6, d7, d8, d9, d10, d12, d20 ou d100.');
      const sides = +m.sides;
      const result = d(sides);
      broadcast(room, { type: 'dice', dice: { sides, result, label: `${me.name} rolou d${sides}`, at: Date.now() } });
      log(room, `🎲 ${me.name} rolou d${sides}: ${result}.`); broadcastState(room);
      break;
    }
    case 'start_combat': {
      if (room.combat) return err('O combate já começou.');
      const storyNow = ensureStory(room);
      const { present: threatPresent, safeZone, stage: stageNow } = combatThreat(room);
      if (!threatPresent) {
        await narrate(room, safeZone
          ? `Aqui em ${stageNow.place} é zona segura: nenhum inimigo surge do nada só porque vocês querem lutar. O Mestre olha ao redor — gente comum, conversa, cheiro de comida e nenhuma ameaça por perto. Caminhos: conversar e investigar aqui, procurar rastros, avançar para a floresta, ou — se for mesmo a intenção — atacar explicitamente alguém presente, com as consequências disso.`
          : `O Mestre contextualiza: vocês estão em ${stageNow.place} e não há conflito, inimigo por perto nem ameaça apresentada agora — nenhum bicho é teleportado para a cena. Opções: procurar rastros e sinais de perigo, avançar para onde a história aponta, se esconder e observar, ou atacar explicitamente alguém presente.`,
          'scene', turnQuestion(room));
        broadcastState(room);
        break;
      }
      const kindByStage = { 2: 'wolves', 5: 'boss' };
      const enemyAmbush = sceneAmbushProne(room);
      const order = startCombat(room, campaignOf(room).id === DEFAULT_CAMPAIGN_ID
        ? (storyNow.encounter === 'wolves' ? 'wolves' : kindByStage[storyNow.stage] || 'goblins')
        : (storyNow.stage >= stagesOf(room).length - 2 ? 'campaign-boss' : 'campaign'),
        enemyAmbush ? { enemyAmbush: true } : {});
      ensureStory(room).encounter = null;
      const ambushText = ambushNarration(room);
      const firstActing = order.find((o) => !o.surprised) || order[0];
      await narrate(room, `${ambushText || 'Combate! Os inimigos avançam.'} Iniciativa: ${order.map((o) => `${o.label} (${o.init})${o.surprised ? ' [surpreso]' : ''}`).join(', ')}. Quem age primeiro é ${firstActing.label}.`, 'combat', combatQuestion(room, order[0]));
      broadcastState(room);
      monsterTurns(room);
      break;
    }
    case 'help_ally': {
      // Botões claros para levantar amigo: estabilizar, poção, cura, reviver.
      const actor = room.characters[me.charId];
      const target = room.characters[String(m.targetId || '')];
      if (!actor || actor.hp <= 0 || actor.dead) return err('Você precisa estar de pé para socorrer um aliado.');
      if (!target || !isPresent(room, target.id)) return err('Aliado não está nesta sessão.');
      const mode = ['stabilize', 'potion', 'heal_spell', 'revive'].includes(m.mode) ? m.mode : 'stabilize';
      if (room.combat) {
        const entry = room.combat.order[room.combat.idx];
        if (entry.kind !== 'player' || entry.charId !== me.charId)
          return err(`Aguarde: agora é o turno de ${entry.label}. Socorrer em combate usa a sua ação no seu turno.`);
        if (entry.surprised) return err(`${actor.name} foi pego pela emboscada e perde o primeiro turno.`);
        const helped = performAllyHelp(room, actor, target, mode, String(m.text || ''));
        if (helped.error) return err(helped.error);
        room.combat.lastClash = { attackerKind: 'player', attackerId: actor.id,
          targetKind: 'player', targetId: target.id, effectType: 'radiante',
          hit: true, crit: false, killed: false, healed: true, dmg: 0, at: Date.now() };
        expireAmbushFirstStrike(room, actor.id);
        const petHelpText = petCombatTurn(room, actor, room.combat.monsters.find((x) => x.hp > 0), { actionText: String(m.text || '') });
        const nextEntry = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
        advanceTurn(room);
        await narrate(room, petHelpText ? `${helped.text} ${petHelpText}` : helped.text, 'combat', combatQuestion(room, nextEntry));
        broadcastState(room); monsterTurns(room);
      } else {
        const helped = performAllyHelp(room, actor, target, mode, String(m.text || ''));
        if (helped.error) return err(helped.error);
        broadcastState(room);
        await narrate(room, helped.text, 'scene', turnQuestion(room));
        broadcastState(room);
      }
      break;
    }
    case 'attack_target': {
      // Seletor de alvo 🎯: clicar em quem está na cena e escolher atacar
      // ou briga não letal. NPC presente vira combate de verdade mesmo em
      // zona segura; jogador vira desafio (aceita/recusa); pet/aliado sofre
      // dano real com reação do dono/grupo. Monstro usa o botão Atacar.
      if (room.phase === 'lobby' || room.phase === 'order')
        return err('A campanha ainda não começou. Marquem "Estou pronto".');
      const ch = room.characters[me.charId];
      if (!ch || ch.dead || ch.hp <= 0) return err('Você precisa estar de pé para atacar alguém.');
      const kind = String(m.targetKind || ''), targetId = String(m.targetId || '');
      const nonlethal = !!m.nonlethal;
      room.sceneActorId = me.charId;
      const myCombatTurn = room.combat && room.combat.order[room.combat.idx]?.kind === 'player'
        && room.combat.order[room.combat.idx]?.charId === me.charId;
      if (kind === 'monster')
        return err(room.combat ? 'Use o botão Atacar no cartão do inimigo, na aba Combate.'
          : 'Nenhum monstro presente agora — o botão de combate só habilita com ameaça narrada.');
      if (kind === 'player') {
        const target = room.characters[targetId];
        if (!target || target.id === ch.id || !isPresent(room, target.id))
          return err('Esse jogador não está presente na cena.');
        if (target.dead || target.hp <= 0) return err(`${target.name} já está caído. Socorra ou deixe o Mestre narrar.`);
        if (room.combat) {
          if (!myCombatTurn) return err(`Aguarde: agora é o turno de ${room.combat.order[room.combat.idx]?.label}.`);
          const res = resolvePlayerAttack(room, ch, target, nonlethal);
          const duel = room.combat.kind === 'pvp';
          if (duel && res.down) {
            const text = endPvpCombat(room, `${res.text} 🏆 ${ch.name} vence o duelo ${nonlethal ? 'não letal' : 'mortal'} contra ${target.name}! A multidão aplaude, os pets voltam para o lado dos donos e a aventura continua.`);
            remember(room, `${ch.name} venceu o duelo ${nonlethal ? 'não letal' : 'mortal'} contra ${target.name}.`);
            await narrate(room, text, 'combat', turnQuestion(room));
          } else {
            advanceTurn(room);
            await narrate(room, res.text, 'combat', combatQuestion(room, room.combat.order[room.combat.idx]));
          }
          broadcastState(room); monsterTurns(room);
          break;
        }
        if (room.pvpChallenge) return err('Já há um desafio esperando resposta. Aguardem o aceite ou a recusa.');
        room.pvpChallenge = { fromCharId: ch.id, toCharId: target.id, nonlethal, at: Date.now() };
        log(room, `🥊 ${ch.name} desafiou ${target.name} para ${nonlethal ? 'uma briga não letal' : 'um duelo mortal'}.`);
        broadcastState(room);
        await narrate(room, pvpChallengeText(room, ch, target, nonlethal), 'scene', turnQuestion(room, target.id));
        broadcastState(room);
        break;
      }
      if (kind === 'npc') {
        if (room.combat) return err('Já há um combate em andamento. Termine esta luta antes de partir para cima de outro NPC.');
        if (currentCharId(room) !== me.charId)
          return err(`Aguarde: agora é o turno de ${room.characters[currentCharId(room)]?.name}. Na sua vez, clique no alvo e ataque.`);
        const npc = presentSceneNpcs(room).find((n) => n.id === targetId);
        if (!npc) return err('Esse NPC não está presente nesta cena — o seletor só mostra quem está aqui.');
        log(room, `🎯 ${ch.name} escolheu ${npc.short || npc.name} como alvo (${nonlethal ? 'briga não letal' : 'ataque'}).`);
        const result = npcCombatResult(room, ch, npc, { nonlethal });
        if (result.kind !== 'combat') {
          await narrate(room, result.text, 'scene', turnQuestion(room, ch.id));
          broadcastState(room); break;
        }
        const order = startCombat(room, 'npc');
        await narrate(room, `${result.lead} Iniciativa: ${order.map((o) => `${o.label} (${o.init})`).join(', ')}. Quem age primeiro é ${order[0].label}.`,
          'combat', combatQuestion(room, order[0]));
        broadcastState(room); monsterTurns(room);
        break;
      }
      if (kind === 'pet' || kind === 'companion') {
        if (room.combat && !myCombatTurn)
          return err(`Aguarde: agora é o turno de ${room.combat.order[room.combat.idx]?.label}.`);
        if (!room.combat && currentCharId(room) !== me.charId)
          return err(`Aguarde: agora é o turno de ${room.characters[currentCharId(room)]?.name}.`);
        const res = resolvePetCompanionAttack(room, ch, kind, targetId, nonlethal);
        if (res.error) return err(res.error);
        if (room.combat) {
          advanceTurn(room);
          await narrate(room, res.text, 'combat', combatQuestion(room, room.combat.order[room.combat.idx]));
          broadcastState(room); monsterTurns(room);
        } else {
          advanceTurn(room);
          await narrate(room, res.text, 'scene', turnQuestion(room));
          broadcastState(room);
        }
        break;
      }
      return err('Alvo inválido. Clique em alguém presente na cena.');
    }
    case 'pvp_challenge_response': {
      const challenge = room.pvpChallenge;
      if (!challenge) return err('Nenhum desafio esperando resposta agora.');
      const from = room.characters[challenge.fromCharId];
      const to = room.characters[challenge.toCharId];
      if (!from || !to) { room.pvpChallenge = null; return err('O desafio perdeu o sentido: alguém saiu da cena.'); }
      if (!m.accept) {
        if (me.charId !== challenge.toCharId && me.charId !== challenge.fromCharId && !isHost)
          return err('Só quem desafiou, quem foi desafiado ou o anfitrião pode cancelar/recusar.');
        const byTarget = me.charId === challenge.toCharId;
        room.pvpChallenge = null;
        const text = byTarget
          ? `${to.name} recusa o desafio de ${from.name}, levanta as mãos e sai andando: "Hoje não. Guarda essa energia para os goblins." A multidão faz "aaah", mas ninguém apanha sem querer — a aventura continua.`
          : `${from.name} cancela o desafio contra ${to.name} antes de começar. A tensão baixa, copos voltam às mesas e a aventura continua.`;
        remember(room, byTarget ? `${to.name} recusou o desafio de ${from.name}.` : `${from.name} cancelou o desafio contra ${to.name}.`);
        broadcastState(room);
        await narrate(room, text, 'scene', turnQuestion(room));
        broadcastState(room);
        break;
      }
      if (me.charId !== challenge.toCharId)
        return err(`Só ${to.name} pode aceitar o próprio desafio.`);
      if (room.combat) return err('Já há um combate em andamento.');
      if (!isPresent(room, from.id) || !isPresent(room, to.id) || from.hp <= 0 || to.hp <= 0)
        return err('Os dois precisam estar presentes e de pé para o duelo começar.');
      const order = startPvpCombat(room, from, to, challenge.nonlethal);
      log(room, `🥊 Duelo ${challenge.nonlethal ? 'não letal' : 'mortal'}: ${from.name} × ${to.name}.`);
      await narrate(room, `${to.name} ACEITA o desafio de ${from.name}! Roda aberta em ${stageOf(room).place}, multidão em volta, pets segurados pelos donos — duelo ${challenge.nonlethal ? 'NÃO LETAL: quem cair desmaia e acorda machucado, ninguém morre' : 'MORTAL: dano de verdade, pode cair a 0 PV'}. Iniciativa: ${order.map((o) => `${o.label} (${o.init})`).join(', ')}. Quem age primeiro é ${order[0].label}.`,
        'combat', combatQuestion(room, order[0]));
      broadcastState(room);
      break;
    }
    case 'attack': case 'defend': case 'pass': case 'flee': case 'death_save': {
      const ch0 = () => room.characters[me.charId];
      const aiSay = async (txt) => aiRewriteEngineNarration(room, txt, ch0(), m.type);
      if (!room.combat) return err('Não há combate agora.');
      const entry = room.combat.order[room.combat.idx];
      if (entry.kind !== 'player' || entry.charId !== me.charId) return err(`Aguarde: agora é o turno de ${entry.label}.`);
      const ch = room.characters[me.charId];
      room.sceneActorId = me.charId;
      if (entry.surprised) return err(`${ch.name} foi pego pela emboscada: perde o primeiro turno e não pode reagir. O Mestre passa a vez automaticamente.`);
      if (ch.dead) return err(`${ch.name} morreu. Um aliado com magia de reviver pode levantar, ou o anfitrião reviva em Configurações → Painel do anfitrião → Reviver.`);
      if (ch.hp <= 0 && m.type !== 'death_save')
        return err(`${ch.name} está a 0 PV, inconsciente. Você tem até 3 chances, uma por turno: qualquer sucesso (10+) levanta com 1 PV; só morre com 3 falhas. Aliados podem estabilizar/curar nos botões da aba Combate.`);
      const nextEntry = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
      const combatEnding = combatQuestion(room, nextEntry);
      if (m.type === 'attack' && (room.combat.kind === 'pvp' || room.characters[String(m.targetId || '')])) {
        // Duelo entre jogadores (ou fogo amigo): alvo é personagem presente.
        const target = room.characters[String(m.targetId || '')]
          || room.characters[room.combat.pvp?.aId === ch.id ? room.combat.pvp?.bId : room.combat.pvp?.aId];
        if (!target || target.id === ch.id || !isPresent(room, target.id))
          return err('Alvo jogador inválido ou ausente.');
        if (room.combat.kind === 'pvp'
          && ![room.combat.pvp.aId, room.combat.pvp.bId].includes(target.id))
          return err('No duelo, só os dois duelistas lutam. O resto assiste.');
        if (target.hp <= 0 || target.dead) return err(`${target.name} já está caído.`);
        const nonlethal = room.combat.kind === 'pvp' ? !!room.combat.pvp.nonlethal : !!m.nonlethal;
        const res = resolvePlayerAttack(room, ch, target, nonlethal);
        if (room.combat.kind === 'pvp' && res.down) {
          const text = endPvpCombat(room, `${res.text} 🏆 ${ch.name} vence o duelo ${nonlethal ? 'não letal' : 'mortal'} contra ${target.name}! A multidão aplaude, os pets voltam para o lado dos donos e a aventura continua.`);
          remember(room, `${ch.name} venceu o duelo ${nonlethal ? 'não letal' : 'mortal'} contra ${target.name}.`);
          await narrate(room, text, 'combat', turnQuestion(room));
        } else {
          advanceTurn(room);
          await narrate(room, res.text, 'combat', combatQuestion(room, room.combat.order[room.combat.idx]));
        }
      } else if (m.type === 'attack') {
        const mon = room.combat.monsters.find((x) => x.id === m.targetId && x.hp > 0) || room.combat.monsters.find((x) => x.hp > 0);
        if (!mon) return err('Nenhum inimigo de pé.');
        if (m.nonlethal) room.combat.nonlethalTargetId = mon.id;
        room.combat.lastClash = { attackerKind: 'player', attackerId: ch.id,
          targetKind: 'monster', targetId: mon.id, at: Date.now() };
        const ammoBtn = consumeAmmo(ch, ch.attack.name);
        if (!ammoBtn.ok) return err(ammoBtn.error);
        const plan = attackRollModifier(ch, mon, ch.attack.name, '');
        const atk = ch.attack;
        const advantage = consumeAmbushAdvantage(room, ch.id, mon.id, !!mon.surprised);
        const attackRoll = rollAttackD20(room, { advantage, label: `${ch.name} ataca ${mon.name}` });
        const roll = attackRoll.roll;
        let total = roll + atk.bonus + plan.mod;
        let inspNote = '';
        if (roll !== 1 && total < mon.ac && ch.inspirationDie) {
          const inspRoll = d(ch.inspirationDie);
          if (total + inspRoll >= mon.ac) { total += inspRoll; inspNote = ` 🎵 Inspiração de Bardo +${inspRoll} vira o erro em acerto!`; }
          else inspNote = ` 🎵 Inspiração de Bardo +${inspRoll}, mas nem assim acertou.`;
          ch.inspirationDie = 0;
        }
        consumeAttackModifiers(plan);
        const crit = roll === 20, hit = crit || (roll !== 1 && total >= mon.ac);
        const modNote = plan.notes.length ? ` (${plan.notes.join('; ')})` : '';
        if (hit) {
          const dmg = d(atk.dice) + (crit ? d(atk.dice) : 0) + atk.dmgBonus, before = mon.hp;
          mon.hp = Math.max(0, mon.hp - dmg);
          const out = applyCombatOutcome(room, { attacker: ch, target: mon, roll, total, ac: mon.ac, dmg, before, attackName: ch.attack.name, againstEnemy: true });
          const petBtnText = petCombatTurn(room, ch, mon, { ownerAttackedTargetId: mon.id });
          advanceTurn(room);
          await narrate(room, `${await aiSay(`${ch.name} usa ${ch.attack.name} contra ${mon.name}: rolou ${roll} + ${ch.attack.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra CA ${mon.ac}${modNote}: ${crit ? 'CRÍTICO LENDÁRIO!' : 'ACERTOU!'} ${dmg} de dano (${before} → ${mon.hp} PV).${attackRoll.note}${ammoBtn.note} ${out.text}`)}${petBtnText ? ` ${petBtnText}` : ''}`, 'combat', combatEnding);
        } else {
          const out = applyCombatOutcome(room, { attacker: ch, target: mon, roll, total, ac: mon.ac, dmg: 0, before: mon.hp, attackName: ch.attack.name, againstEnemy: true });
          const petBtnText = petCombatTurn(room, ch, mon, { ownerAttackedTargetId: mon.id });
          advanceTurn(room);
          await narrate(room, `${await aiSay(`${ch.name} usa ${ch.attack.name} contra ${mon.name}: rolou ${roll} + ${ch.attack.bonus}${plan.mod ? ` ${plan.mod >= 0 ? '+' : '−'} ${Math.abs(plan.mod)}` : ''} = ${total} contra CA ${mon.ac}${modNote}: ERROU!${attackRoll.note}${ammoBtn.note} ${out.text || 'O inimigo desvia no último instante.'}`)}${petBtnText ? ` ${petBtnText}` : ''}`, 'combat', combatEnding);
        }
      } else if (m.type === 'death_save') {
        const text = resolveDeathSave(room, ch);
        advanceTurn(room);
        await narrate(room, await aiSay(text), 'combat', room.combat ? combatEnding : undefined);
      } else if (m.type === 'flee' && room.combat.kind === 'pvp') {
        const opponent = room.characters[room.combat.pvp.aId === ch.id ? room.combat.pvp.bId : room.combat.pvp.aId];
        const text = endPvpCombat(room, `${ch.name} levanta as mãos e DESISTE do duelo contra ${opponent?.name || 'o oponente'}: "Chega, você venceu." 🏆 ${opponent?.name || 'O oponente'} vence por desistência, a multidão aplaude os dois e ninguém sai machucado além do orgulho.`);
        remember(room, `${ch.name} desistiu do duelo contra ${opponent?.name || 'o oponente'}.`);
        await narrate(room, text, 'combat', turnQuestion(room));
      } else if (m.type === 'flee') {
        expireAmbushFirstStrike(room, ch.id);
        const roll = d(20), bonus = attrMod(ch.attrs.DES), total = roll + bonus;
        broadcast(room, { type: 'dice', dice: { sides: 20, result: roll, label: `${ch.name} tenta fugir`, at: Date.now() } });
        if (roll === 20 || total >= 12) {
          const leftInCombat = room.combat.order.filter((o) => o.kind === 'player' && o.charId !== ch.id);
          if (!leftInCombat.length) {
            clearSurprised(room); room.combat = null; room.phase = 'playing'; ensureStory(room).encounter = null;
            await narrate(room, await aiSay(`${ch.name} rolou ${roll} + ${bonus} = ${total} para fugir: escapa do combate, ofegante, e se reagrupa em segurança. Fugir também é estratégia — o objetivo continua esperando.`), 'scene');
          } else {
            room.combat.order = room.combat.order.filter((o) => !(o.kind === 'player' && o.charId === ch.id));
            if (room.combat.idx >= room.combat.order.length) room.combat.idx = 0;
            advanceTurn(room);
            await narrate(room, await aiSay(`${ch.name} rolou ${roll} + ${bonus} = ${total} para fugir: escapa do combate e se afasta em segurança — mas os aliados continuam na luta!`), 'combat', combatQuestion(room, room.combat.order[room.combat.idx]));
          }
        } else {
          const petFleeText = petCombatTurn(room, ch, room.combat.monsters.find((x) => x.hp > 0), {});
          advanceTurn(room);
          await narrate(room, `${await aiSay(`${ch.name} rolou ${roll} + ${bonus} = ${total} para fugir: não conseguiu se desvencilhar! O inimigo corta a saída e o turno passa.`)}${petFleeText ? ` ${petFleeText}` : ''}`, 'combat', combatEnding);
        }
      } else if (m.type === 'defend') { expireAmbushFirstStrike(room, ch.id); removeCondition(ch, 'Caído'); addCondition(ch, 'Defendendo'); const petDefText = petCombatTurn(room, ch, room.combat.monsters.find((x) => x.hp > 0), {}); advanceTurn(room); await narrate(room, `${await aiSay(`${ch.name} se levanta se estiver caído e assume postura defensiva: o próximo ataque contra ${ch.name} tem −2.`)}${petDefText ? ` ${petDefText}` : ''}`, 'combat', combatEnding); }
      else { expireAmbushFirstStrike(room, ch.id); removeCondition(ch, 'Caído'); const petPassText = petCombatTurn(room, ch, room.combat.monsters.find((x) => x.hp > 0), {}); advanceTurn(room); await narrate(room, `${await aiSay(`${ch.name} se recompõe e passa o turno, observando o campo de batalha.`)}${petPassText ? ` ${petPassText}` : ''}`, 'combat', combatEnding); }
      broadcastState(room);
      monsterTurns(room);
      break;
    }
    case 'set_photo': {
      const ch = room.characters[me.charId];
      if (!ch || (m.characterId && m.characterId !== me.charId)) return err('Você só pode trocar a foto do seu próprio personagem.');
      if (m.photo === '' || m.photo === null) {
        ch.photo = DEFAULT_PHOTOS[ch.id] || ''; ch.photoFocus = null;
        log(room, `📷 ${me.name} voltou ao retrato padrão de ${ch.name}.`);
      } else {
        const own = validPhoto(m.photo);
        if (!own) return err('Não consegui usar essa foto. Tente outra imagem (JPG, PNG ou WebP).');
        ch.photo = own;
        log(room, `📷 ${me.name} colocou a própria foto em ${ch.name}.`);
      }
      broadcastState(room); // salva na sala e aparece para todos
      break;
    }
    case 'pause': case 'resume': case 'restart_narration': case 'restart_table': {
      if (!isHost) return err('Só o anfitrião controla pausa/reinício para todos.');
      if (m.type === 'restart_table') {
        const keepPlayers = room.players, keepHost = room.hostId;
        clearNarrationQueue(room);
        Object.assign(room, { phase: 'lobby', openingStarted: false, sceneIdx: 0, turnIdx: 0, orderRoll: null, pendingTest: null, combat: null, pvpChallenge: null, pendingNpcCombat: null, narration: null, log: [], story: newStory(ensureStory(room).campaign), lastDmAnswer: null });
        for (const c of Object.values(room.characters)) { c.hp = c.maxHp; c.conditions = []; c.nextTestBonus = 0; restorePetFull(c); }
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
    case 'level_up': {
      const ch = room.characters[m.characterId || me.charId];
      if (!ch || ch.level >= 10) return err('Personagem inválido ou já está no nível 10.');
      ensureCharacter(ch);
      const info = xpInfo(ch);
      const isOwner = ch.ownerId === client.playerId;
      // Dono sobe quando tem XP; anfitrião pode conceder por marco da campanha.
      if (!isOwner && !isHost) return err('Só o dono do personagem (com XP suficiente) ou o anfitrião (marco) sobe o nível.');
      if (isOwner && !isHost && !info.canLevelUp)
        return err(`${ch.name} ainda não pode subir: tem ${info.xp} XP e faltam ${info.missing} para o nível ${ch.level + 1}.`);
      if (!info.canLevelUp && !m.milestone && !isHost)
        return err(`${ch.name} ainda não pode subir: faltam ${info.missing} XP.`);
      const nextLevel = ch.level + 1;
      const choices = choicesFor(ch, nextLevel);
      const alreadyChose = (ch.choicesTaken || []).some((x) => x.level === nextLevel);
      const choice = alreadyChose ? null : (choices.find((x) => x.id === m.choiceId) || choices.find((x) => x.recommended) || choices[0] || null);
      const before = { level: ch.level, hp: ch.hp, maxHp: ch.maxHp, prof: profBonusFor(ch.level) };
      const gain = hpGainFor(ch);
      const wasDown = ch.dead || ch.hp <= 0;
      ch.level = nextLevel; ch.maxHp += gain;
      if (choice) {
        const fx = choice.effects || {};
        if (fx.attrs) for (const [k, v] of Object.entries(fx.attrs)) ch.attrs[k] = clamp(ch.attrs[k] + v, 3, 20);
        if (fx.subclass) ch.subclass = fx.subclass;
        if (fx.attack) ch.attack = { ...ch.attack, ...fx.attack };
        if (fx.extraFeature) ch.extraFeatures.push({ level: nextLevel, ...fx.extraFeature });
        ch.choicesTaken.push({ level: nextLevel, id: choice.id, name: choice.name });
      }
      // Recalcula o que depende de nível/atributos na ficha e no combate.
      const prof = profBonusFor(ch.level);
      if (ch.cls === 'Monge') {
        ch.ac = 10 + attrMod(ch.attrs.DES) + attrMod(ch.attrs.SAB);
        ch.init = attrMod(ch.attrs.DES);
        ch.attack = { ...ch.attack, bonus: prof + attrMod(ch.attrs.DES), dmgBonus: attrMod(ch.attrs.DES),
          dice: ch.level >= 5 ? 8 : 6 };
        ch.speed = 9 + (ch.level >= 10 ? 6 : ch.level >= 6 ? 4.5 : ch.level >= 2 ? 3 : 0);
      } else if (ch.cls === 'Druida' && ch.attack.name === 'Raio de Fogo') {
        ch.attack = { ...ch.attack, bonus: prof + attrMod(ch.attrs.SAB) };
      } else if (ch.cls === 'Bruxo' && ch.attack.name === 'Explosão Mística') {
        ch.attack = { ...ch.attack, bonus: prof + attrMod(ch.attrs.CAR), dmgBonus: attrMod(ch.attrs.CAR) };
      }
      // Subir de nível cura automaticamente: PV cheio no novo máximo,
      // recursos restaurados e caído/morto levanta junto.
      restoreCharacterFull(ch);
      const newFeatures = featuresFor(ch, nextLevel).filter((f) => f.level === nextLevel);
      const petUp = derivedPet(ch);
      const after = xpInfo(ch);
      const text = `${ch.name} subiu para o nível ${nextLevel}! PV ${before.hp}/${before.maxHp} → ${ch.hp}/${ch.maxHp} (PV cheio, cura automática ao subir; máximo +${gain}), proficiência +${before.prof} → +${prof}. Recursos restaurados.${wasDown ? ` ${ch.name} levanta de novo, de pé e inteiro!` : ''}`
        + (choice ? ` Escolha: ${choice.name}.` : '')
        + (newFeatures.length ? ` Habilidades novas: ${newFeatures.map((f) => `${f.name} — ${f.desc}`).join(' ')}` : '')
        + (petUp ? ` 🐾 ${petUp.name} (${petUp.species}) sobe junto para o nível ${petUp.level}: PV ${petUp.hp}/${petUp.maxHp}, CA ${petUp.ac}, ataque +${petUp.attack.bonus}. Habilidade nova do pet: ${petUp.abilities.at(-1)?.name} — ${petUp.abilities.at(-1)?.desc}` : '')
        + ` Recursos: ${resourcesFor(ch).map((r) => `${r.name} ${r.value}`).join(', ') || '—'}.`
        + (after.nextAt ? ` XP: ${after.xp}; faltam ${after.missing} para o nível ${nextLevel + 1}.` : ' Nível máximo da campanha!');
      log(room, `📈 ${text}`);
      await narrate(room, text, 'levelup', '');
      broadcastState(room);
      break;
    }
    case 'ask_dm': {
      // Interação livre: qualquer jogador, a qualquer hora, sem consumir turno.
      const question = String(m.text || '').trim().slice(0, 500);
      if (!question) return err('Escreva sua dúvida para o Mestre.');
      const ch = room.characters[me.charId];
      ensureCharacter(ch);
      if (isSexualViolence(question)) {
        const answer = applySexualViolenceCut(room, ch, question);
        room.lastDmAnswer = { playerName: me.name, charName: ch.name,
          question: '[conteúdo de violência sexual — cortado pelo Mestre]', answer, at: Date.now() };
        log(room, `❓ ${me.name} (${ch.name}) pergunta ao Mestre: [conteúdo de violência sexual — cortado]`);
        broadcastState(room);
        narrate(room, answer, 'dmanswer', '');
        break;
      }
      const fallback = scriptedRulesAnswer(room, ch, question);
      const answer = stripInternalTags(completeAnswer(await groqAsk(room, ch, question, fallback), fallback));
      room.lastDmAnswer = { playerName: me.name, charName: ch.name, question, answer, at: Date.now() };
      log(room, `❓ ${me.name} (${ch.name}) pergunta ao Mestre: ${question}`);
      broadcastState(room);
      narrate(room, answer, 'dmanswer', ''); // entra na fila, sem atravessar outra fala
      break;
    }
    case 'skip_narration': {
      if (skipNarration(room)) {
        log(room, `⏭️ ${me.name} pulou a narração.`);
        broadcast(room, { type: 'control', action: 'skip_narration' });
        broadcastState(room);
      }
      break;
    }
    case 'interrupt_narration': {
      // Qualquer jogador pode interromper a narração na hora (não só o
      // anfitrião): a voz/fila para para todos e abre espaço para corrigir.
      clearNarrationQueue(room);
      skipNarration(room);
      if (room.narration) room.narration.paused = true;
      log(room, `✋ ${me.name} interrompeu a narração do Mestre.`);
      broadcast(room, { type: 'control', action: 'interrupt_narration' });
      broadcastState(room);
      break;
    }
    case 'correct_dm': {
      // Corrigir o Mestre: para a narração, registra a correção como
      // aprendizado permanente da campanha e o Mestre reconhece e refaz a
      // narração corrigida. Não consome turno nem pede rolagem.
      const correction = String(m.text || '').trim().slice(0, 500);
      if (!correction) return err('Escreva a correção: o que o Mestre entendeu errado e como é o certo.');
      const ch = room.characters[me.charId];
      if (isSexualViolence(correction))
        return err('Essa correção não entra: violência sexual nunca faz parte da história, nem como correção. Descreva a cena de outro jeito.');
      clearNarrationQueue(room);
      skipNarration(room);
      broadcast(room, { type: 'control', action: 'interrupt_narration' });
      const wrong = room.narration?.text || recentNarrations(room).at(-1) || '';
      // Correção que anula o teste cancela o teste pendente relacionado:
      // nada de terminar a cena corrigida pedindo a rolagem anulada.
      const pending = room.pendingTest;
      const annuls = correctionAnnulsTest(correction, pending);
      const pendingCharId = pending?.charId;
      if (annuls && pending) {
        room.pendingTest = null;
        log(room, `✋ Teste pendente de ${pending.skill} cancelado pela correção do Mestre.`);
      }
      recordCorrection(room, { playerName: me.name, charName: ch.name, wrong, correction });
      log(room, `✋ ${me.name} (${ch.name}) corrigiu o Mestre: ${correction}`);
      const ending = room.pendingTest
        ? rollQuestion(room, room.characters[room.pendingTest.charId])
        : room.combat
          ? combatQuestion(room, room.combat.order[room.combat.idx])
          : room.phase === 'lobby' ? '' : turnQuestion(room, pendingCharId || currentCharId(room));
      const fallback = correctedSceneText(room, ch, correction, pending, annuls);
      let redone = await groqNarrate(room, {
        event: `o jogador INTERROMPEU e corrigiu o Mestre. Correção (é a verdade, incorpore): "${correction}". Narração errada anterior: "${trunc(wrong, 300)}". Reconheça o erro em meia frase, sem se defender, e REESCREVA a cena de verdade, narrando a ação correta acontecendo em terceira pessoa, com a reação dos NPCs (ex.: ele agradece, ela se despede, ele sai para a rua). NUNCA repita nem ecoe o texto da correção palavra por palavra, nem cite a correção como se fosse a cena.${annuls ? ' A correção ANULOU o teste: ele está cancelado — não peça rolagem, d20 nem habilidade nenhuma; termine devolvendo a decisão ao jogador.' : ''} A cena corrigida de referência é: "${fallback}" — narre nesse sentido, com suas palavras.`,
        fallback, actor: ch, action: correction, engine: fallback,
        maxTokens: 260, maxChars: 750, brevity: '2 a 4 frases curtas, no máximo 90 palavras', ending });
      // Guarda: eco da correção ou pedido da rolagem anulada = cena refeita
      // pelo motor, sem loop.
      if (narrationEchoesCorrection(redone, correction)
          || (annuls && /(você rola o d20|rola o d20 agora|teste de [a-zà-ÿ]+:)/i.test(redone))) {
        const retry = await groqNarrate(room, {
          event: `o jogador corrigiu o Mestre e a primeira reescrita ecoou a correção. Reescreva a cena em terceira pessoa SEM repetir nenhuma frase da correção \"${correction}\" e sem pedir rolagem${annuls ? ' (o teste está cancelado)' : ''}. Cena de referência: \"${fallback}\"`,
          fallback, actor: ch, action: correction, engine: fallback,
          maxTokens: 260, maxChars: 750, brevity: '2 a 4 frases curtas, no máximo 90 palavras', ending });
        redone = !narrationEchoesCorrection(retry, correction)
          && !(annuls && /(você rola o d20|rola o d20 agora)/i.test(retry))
          ? retry
          : (ending && !redone.endsWith(ending) ? `${fallback} ${ending}` : fallback);
        if (redone.startsWith(fallback)) noteScriptedFallback(room);
      }
      broadcastState(room);
      await narrate(room, redone, 'scene', ending);
      broadcastState(room);
      break;
    }
    case 'grant_xp': {
      if (!isHost) return err('Só o anfitrião concede XP manualmente (o Mestre concede sozinho após combates, descobertas e marcos).');
      const amount = Math.round(Number(m.amount));
      if (!Number.isFinite(amount) || amount < 1 || amount > 10000) return err('Informe um XP válido, de 1 a 10000.');
      const reason = String(m.reason || 'marco da campanha').slice(0, 80);
      await narrate(room, awardXp(room, amount, reason), 'xp');
      broadcastState(room);
      break;
    }
    case 'update_sheet': {
      // Só o dono edita a própria ficha; o anfitrião vê todas, mas não edita a alheia.
      if (m.characterId && m.characterId !== me.charId) return err('Você só pode editar a ficha do seu próprio personagem.');
      const ch = room.characters[me.charId];
      const f = m.fields || {};
      const num = (v, def, a, b) => clamp(Number.isFinite(+v) ? Math.round(+v) : def, a, b);
      const text = (v, def, n) => typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : def;
      const lines = (v, def) => Array.isArray(v)
        ? v.map((x) => String(x).trim().slice(0, 120)).filter(Boolean).slice(0, 40)
        : typeof v === 'string' ? v.split('\n').map((x) => x.trim().slice(0, 120)).filter(Boolean).slice(0, 40) : def;
      ensureCharacter(ch);
      ch.name = text(f.name, ch.name, 60);
      ch.cls = text(f.cls, ch.cls, 40);
      ch.species = typeof f.species === 'string' ? f.species.trim().slice(0, 60) : ch.species;
      ch.subclass = typeof f.subclass === 'string' ? f.subclass.trim().slice(0, 60) : ch.subclass;
      ch.maxHp = num(f.maxHp, ch.maxHp, 1, 300);
      ch.hp = clamp(num(f.hp, ch.hp, 0, 300), 0, ch.maxHp);
      ch.ac = num(f.ac, ch.ac, 5, 30);
      ch.init = num(f.init, ch.init, -5, 15);
      ch.speed = num(f.speed, ch.speed, 0, 30);
      if (f.gold !== undefined) ch.gold = num(f.gold, ch.gold ?? 15, 0, 1000000);
      if (f.attrs && typeof f.attrs === 'object')
        for (const k of ['FOR', 'DES', 'CON', 'INT', 'SAB', 'CAR']) ch.attrs[k] = num(f.attrs[k], ch.attrs[k], 3, 24);
      if (f.attack && typeof f.attack === 'object') {
        ch.attack = { name: text(f.attack.name, ch.attack.name, 40),
          bonus: num(f.attack.bonus, ch.attack.bonus, -5, 20),
          dice: [4, 6, 8, 10, 12, 20].includes(+f.attack.dice) ? +f.attack.dice : ch.attack.dice,
          dmgBonus: num(f.attack.dmgBonus, ch.attack.dmgBonus, -5, 20) };
      }
      if (Array.isArray(f.skillsProficient))
        ch.skillsProficient = f.skillsProficient.filter((s) => ALL_SKILLS[s]).slice(0, 18);
      if (f.inventory !== undefined) ch.inventory = sanitizeInventory(
        Array.isArray(f.inventory) ? f.inventory : lines(f.inventory, []), []);
      else if (f.equipment !== undefined) ch.inventory = sanitizeInventory(lines(f.equipment, []), []);
      if (f.spellDetails !== undefined) ch.spellDetails = sanitizeSpellDetails(
        Array.isArray(f.spellDetails) ? f.spellDetails : lines(f.spellDetails, []), []);
      else if (f.spells !== undefined) {
        const previous = new Map((ch.spellDetails || []).map((x) => [x.name.toLowerCase(), x]));
        ch.spellDetails = sanitizeSpellDetails(lines(f.spells, []).map((name) =>
          previous.get(name.toLowerCase()) || name), []);
      }
      ch.background = typeof f.background === 'string' ? f.background.trim().slice(0, 1200) : ch.background;
      ch.objective = typeof f.objective === 'string' ? f.objective.trim().slice(0, 160) : ch.objective;
      if (f.appearance && typeof f.appearance === 'object') ch.appearance = sanitizeAppearance({ ...ch.appearance, ...f.appearance }, ch.id);
      for (const [field, max] of [['backgroundName', 80], ['alignment', 60], ['faith', 80],
        ['gender', 60], ['size', 40], ['allies', 1600], ['notes', 2400]])
        if (typeof f[field] === 'string') ch[field] = f[field].trim().slice(0, max);
      if (f.tempHp !== undefined) ch.tempHp = num(f.tempHp, ch.tempHp || 0, 0, 300);
      if (f.heroicInspiration !== undefined) ch.heroicInspiration = !!f.heroicInspiration;
      if (f.savingThrowsProficient !== undefined)
        ch.savingThrowsProficient = lines(f.savingThrowsProficient, []);
      if (f.defenses !== undefined) ch.defenses = lines(f.defenses, []);
      if (f.senses !== undefined) ch.senses = lines(f.senses, []);
      if (f.proficiencies && typeof f.proficiencies === 'object') ch.proficiencies = sanitizeProficiencies({
        armor: lines(f.proficiencies.armor, []), weapons: lines(f.proficiencies.weapons, []),
        tools: lines(f.proficiencies.tools, []), languages: lines(f.proficiencies.languages, []) });
      if (f.coins && typeof f.coins === 'object') {
        ch.coins = sanitizeCoins(f.coins, ch.gold);
        if (f.gold === undefined) ch.gold = ch.coins.gp;
      }
      if (f.attacks !== undefined) ch.attacks = sanitizeAttacks(
        Array.isArray(f.attacks) ? f.attacks : lines(f.attacks, []), ch.attack);
      if (f.personality && typeof f.personality === 'object')
        ch.personality = sanitizePersonality({ ...ch.personality, ...f.personality });
      if (f.spellcasting && typeof f.spellcasting === 'object')
        ch.spellcasting = sanitizeSpellcasting({ ...ch.spellcasting, ...f.spellcasting });
      if (f.pet !== undefined) {
        if (!f.pet) ch.pet = null;
        else {
          const oldPet = ch.pet;
          const nextPet = sanitizePet({ ...oldPet, ...f.pet,
            photo: f.pet.photo !== undefined ? f.pet.photo : oldPet?.photo,
            photoFocus: f.pet.photoFocus !== undefined ? f.pet.photoFocus : oldPet?.photoFocus,
            hp: f.pet.hp !== undefined ? f.pet.hp : oldPet?.hp,
            specialUsed: f.pet.specialUsed !== undefined ? f.pet.specialUsed : oldPet?.specialUsed }, ch.level);
          if (!nextPet) return err('Pet inválido: escolha um animal do catálogo.');
          ch.pet = nextPet;
          if (!oldPet || oldPet.speciesId !== nextPet.speciesId) restorePetFull(ch);
          log(room, `🐾 ${me.name} ${oldPet ? 'atualizou o pet' : 'adotou um pet'} de ${ch.name}: ${nextPet.name} (${petSpecies(nextPet.speciesId).name}, nível ${ch.level}).`);
        }
      }
      ensureCharacter(ch);
      log(room, `📝 ${me.name} atualizou a ficha de ${ch.name} (${ch.hp}/${ch.maxHp} PV, CA ${ch.ac}).`);
      broadcastState(room); // sincronizado para todos; combate/motor usam os valores novos
      break;
    }
    case 'host_saves': {
      // Painel do anfitrião: resetar/organizar saves. Servidor valida sempre.
      // A biblioteca é GLOBAL: só o anfitrião jogando com um personagem
      // principal da mesa mexe nela (criar sala própria não vira admin).
      if (!isHost) return err('Só o anfitrião usa o painel de autonomia da sala.');
      // Autonomia total do anfitrião NESTA sala: reviver, curar, PV/XP/nível
      // de quem está presente, mover turno, encerrar combate etc. A
      // biblioteca GLOBAL (fichas ausentes, backup de todos) continua só do
      // anfitrião da mesa principal — criar sala própria não vira admin global.
      const roomHostActions = ['revive_character', 'heal_character', 'set_hp', 'stabilize_character',
        'move_turn', 'next_turn', 'end_combat', 'clear_pending_test', 'clear_conditions',
        'reset_xp', 'set_xp', 'set_level', 'restore_resources', 'reset_character',
        'reset_xp_all', 'reset_all_characters', 'snapshot_create', 'snapshot_export',
        'snapshot_import', 'snapshot_restore', 'snapshot_delete', 'list'];
      if (!isTableAdmin && !roomHostActions.includes(String(m.action || '')))
        return err('Isso mexe na biblioteca global de fichas e é só do administrador da mesa (personagem principal ou nome em TABLE_ADMIN_PLAYERS no Render). Na sua sala você já pode: salvar/exportar/importar a campanha, baixar as fichas da sala, reviver, curar, ajustar PV/XP/nível de quem está presente, mover turno e encerrar combate.');
      if (!isTableAdmin && m.characterId && !isPresent(room, String(m.characterId))
          && !['list', 'snapshot_create', 'snapshot_export', 'snapshot_import', 'snapshot_restore', 'snapshot_delete'].includes(String(m.action || '')))
        return err('Nesta sala o anfitrião só ajusta quem está presente na sessão. Fichas ausentes são da biblioteca global da mesa principal.');
      const action = String(m.action || '');
      const charId = String(m.characterId || '');
      const target = room.characters[charId] || characterLibrary[charId];
      const needTarget = () => target ? null : err('Ficha não encontrada na biblioteca da mesa.');
      const done = (text) => { log(room, text); broadcastState(room); };
      if (action === 'list') { client.sendObj(hostSavesPayload(room)); break; }
      if (action === 'reset_xp') {
        if (needTarget()) break;
        if (!m.confirm) return err(`Confirme para zerar o XP de ${target.name}.`);
        const c = putCharacterEverywhere(room, { ...clone(target), xp: 0 });
        done(`⭐ O anfitrião zerou o XP de ${c.name} (nível ${c.level} mantido).`);
        break;
      }
      if (action === 'reset_xp_all') {
        if (!m.confirm) return err('Confirme para zerar o XP de todos os personagens.');
        syncLibraryFromRoom(room);
        const xpTargets = isTableAdmin ? Object.values(characterLibrary) : presentCharacters(room);
        for (const c of xpTargets) putCharacterEverywhere(room, { ...clone(c), xp: 0 });
        done('⭐ O anfitrião zerou o XP de todos os personagens.');
        break;
      }
      if (action === 'set_xp') {
        if (needTarget()) break;
        const xp = Math.round(Number(m.xp));
        if (!Number.isFinite(xp) || xp < 0 || xp > 1000000) return err('Informe um XP válido, de 0 a 1000000.');
        const c = putCharacterEverywhere(room, { ...clone(target), xp });
        done(`⭐ O anfitrião ajustou o XP de ${c.name} para ${xp}.`);
        break;
      }
      if (action === 'set_level') {
        if (needTarget()) break;
        const level = Math.round(Number(m.level));
        if (!Number.isFinite(level) || level < 1 || level > 10) return err('Informe um nível válido, de 1 a 10.');
        const c = clone(target); ensureCharacter(c);
        const diff = level - c.level;
        if (diff !== 0) {
          const delta = hpGainFor(c) * diff;
          c.maxHp = clamp(c.maxHp + delta, 1, 300);
          c.hp = clamp(c.hp, 0, c.maxHp);
        }
        c.level = level;
        if (diff > 0) restoreCharacterFull(c); // subir cura: PV cheio + recursos
        if ((c.xp || 0) < XP_THRESHOLDS[level - 1]) c.xp = XP_THRESHOLDS[level - 1];
        c.extraFeatures = (c.extraFeatures || []).filter((f) => f.level <= level);
        // escolhas já feitas ficam registradas: baixar e re-subir não concede ASI de novo
        if (level < 3) c.subclass = '';
        const saved = putCharacterEverywhere(room, c);
        done(`📈 O anfitrião ajustou ${saved.name} para o nível ${level} (${saved.xp} XP, ${saved.hp}/${saved.maxHp} PV).`);
        break;
      }
      if (action === 'reset_character') {
        if (needTarget()) break;
        if (!m.confirm) return err(`Confirme para resetar a ficha de ${target.name} para o nível 1.`);
        const c = resetCharacterSheet(room, charId, !!m.clearPhoto);
        done(`↺ O anfitrião resetou a ficha de ${c.name}: nível 1, 0 XP, PV cheio${m.clearPhoto ? ', foto limpa' : ', nome e foto mantidos'}.`);
        break;
      }
      if (action === 'reset_all_characters') {
        if (!m.confirm || !m.confirmAgain) return err('Resetar todas as fichas exige confirmação dupla.');
        syncLibraryFromRoom(room);
        const resetIds = isTableAdmin ? Object.keys(characterLibrary)
          : presentCharacters(room).map((c) => c.id);
        for (const id of resetIds) resetCharacterSheet(room, id, !!m.clearPhoto);
        done('↺ O anfitrião resetou TODAS as fichas para o nível 1 (0 XP, PV cheio).');
        break;
      }
      if (action === 'rename_character') {
        if (needTarget()) break;
        const name = String(m.name || '').trim().slice(0, 60);
        if (!name) return err('Diga o novo nome do personagem.');
        const before = target.name;
        const c = putCharacterEverywhere(room, { ...clone(target), name });
        done(`📝 O anfitrião renomeou ${before} para ${c.name}.`);
        break;
      }
      if (action === 'duplicate_character') {
        if (needTarget()) break;
        if (Object.keys(characterLibrary).length >= 50) return err('Biblioteca cheia (máximo de 50 fichas).');
        const copy = clone(target);
        copy.id = 'c' + uid(4);
        copy.name = `${target.name} (cópia)`.slice(0, 60);
        copy.ownerId = null; copy.ownerName = null;
        const c = putCharacterEverywhere(room, copy);
        const srcRecord = passwordRecordFor(charId);
        if (srcRecord) { sheetAccounts[c.id] = { playerName: null, passwordHash: srcRecord.passwordHash,
          saltId: srcRecord.saltId || charId, createdAt: Date.now(), updatedAt: Date.now() }; writeAccounts(); }
        done(`📄 O anfitrião duplicou a ficha de ${target.name} como ${c.name}.`);
        break;
      }
      if (action === 'delete_character') {
        if (needTarget()) break;
        if (isPresent(room, charId)) return err(`${target.name} está jogando nesta sessão: só apague fichas ausentes.`);
        if (CORE_CHARACTER_IDS.includes(charId) && m.strongConfirm !== target.name)
          return err(`Para apagar ${target.name} (personagem principal), confirme digitando o nome exato.`);
        if (!CORE_CHARACTER_IDS.includes(charId) && !m.confirm)
          return err(`Confirme para apagar a ficha de ${target.name}.`);
        const name = target.name;
        delete sheetAccounts[charId]; writeAccounts();
        delete characterLibrary[charId];
        delete room.characters[charId];
        room.turnOrder = room.turnOrder.filter((id) => id !== charId);
        writeLibrary();
        done(`🗑️ O anfitrião apagou a ficha salva de ${name}.`);
        break;
      }
      if (action === 'delete_all_except') {
        // Limpeza seletiva: apaga fichas antigas mantendo as escolhidas
        // (ex.: Ulfjorn e Sskath). Só administrador da mesa, confirmação
        // dupla + digitar APAGAR, quem está presente nunca é apagado, e um
        // save de backup é criado antes para poder voltar atrás. O sistema
        // de armazenamento (biblioteca/saves) continua de pé, só vazio.
        if (!isTableAdmin)
          return err('Limpar a biblioteca global é só do administrador da mesa (personagem principal ou nome em TABLE_ADMIN_PLAYERS no Render).');
        if (!m.confirm || !m.confirmAgain || m.strongConfirm !== 'APAGAR')
          return err('Limpeza seletiva exige confirmação dupla e digitar APAGAR.');
        const keepIds = new Set((Array.isArray(m.keepIds) ? m.keepIds : []).map(String));
        keepIds.add(me.charId); // a ficha atual do anfitrião sempre fica
        syncLibraryFromRoom(room);
        const backup = upsertSnapshot({ ...campaignSaveData(room, `Backup antes da limpeza (${new Date().toLocaleString('pt-BR')})`),
          characters: clone(characterLibrary) });
        const removed = [], skippedPresent = [];
        for (const id of Object.keys(characterLibrary)) {
          if (keepIds.has(id)) continue;
          if (isPresent(room, id)) { skippedPresent.push(characterLibrary[id].name); continue; }
          removed.push(characterLibrary[id].name);
          delete sheetAccounts[id];
          delete characterLibrary[id];
          delete room.characters[id];
          room.turnOrder = room.turnOrder.filter((x) => x !== id);
        }
        let removedSaves = 0;
        if (m.deleteSnapshots) {
          const before = tableSnapshots.length;
          tableSnapshots = tableSnapshots.filter((x) => x.id === backup.id || x.id === 'autosave-' + room.code);
          removedSaves = before - tableSnapshots.length;
          writeSnapshots();
        }
        writeAccounts(); writeLibrary();
        done(`🧹 Limpeza seletiva feita: ${removed.length} ficha(s) antiga(s) apagada(s) (${removed.join(', ') || 'nenhuma'}), mantidas as escolhidas${skippedPresent.length ? `; presentes não apagados: ${skippedPresent.join(', ')}` : ''}${removedSaves ? `; ${removedSaves} save(s) antigo(s) apagado(s)` : ''}. Backup "${backup.name}" guardado para voltar atrás.`);
        break;
      }
      if (action === 'restore_resources') {
        if (needTarget()) break;
        const c = putCharacterEverywhere(room, restoreCharacterFull(clone(target)));
        done(`💚 O anfitrião restaurou PV e recursos de ${c.name} (${c.hp}/${c.maxHp} PV, sem condições${target.dead ? ', revivido' : ''}).`);
        break;
      }
      if (action === 'revive_character') {
        if (needTarget()) break;
        const hp = m.full ? target.maxHp : clamp(Math.round(Number(m.hp) || 1), 1, target.maxHp);
        const wasDead = !!target.dead;
        const c = putCharacterEverywhere(room, reviveCharacter(clone(target), hp));
        done(`✨ O anfitrião ${wasDead ? 'REVIVEU' : 'levantou'} ${c.name}: de pé com ${c.hp}/${c.maxHp} PV.`);
        break;
      }
      if (action === 'heal_character' || action === 'set_hp') {
        if (needTarget()) break;
        const c0 = clone(target); ensureCharacter(c0);
        if (action === 'heal_character') {
          const amount = clamp(Math.round(Number(m.amount) || 0), 1, 300);
          if (c0.dead) reviveCharacter(c0, 0 + Math.min(amount, c0.maxHp));
          else healCharacter(c0, amount);
        } else {
          const hp = clamp(Math.round(Number(m.hp) || 0), 0, c0.maxHp);
          if (hp > 0) reviveCharacter(c0, hp);
          else { c0.hp = 0; c0.stable = false; c0.deathSaves = { s: 0, f: 0 }; }
        }
        const c = putCharacterEverywhere(room, c0);
        done(`💚 O anfitrião ajustou ${c.name} para ${c.hp}/${c.maxHp} PV${c.hp > 0 ? ' (de pé)' : ' (caído, testes de morte)'}.`);
        break;
      }
      if (action === 'stabilize_character') {
        if (needTarget()) break;
        const c0 = clone(target); ensureCharacter(c0);
        if (c0.dead) return err(`${c0.name} morreu: use Reviver no painel do anfitrião.`);
        if (c0.hp > 0) return err(`${c0.name} já está de pé com ${c0.hp} PV.`);
        c0.stable = true; c0.deathSaves = { s: 0, f: 0 };
        const c = putCharacterEverywhere(room, c0);
        done(`🩹 O anfitrião estabilizou ${c.name}: vivo a 0 PV, fora de perigo até ser curado.`);
        break;
      }
      if (action === 'clear_conditions') {
        if (needTarget()) break;
        const c0 = clone(target); ensureCharacter(c0);
        c0.conditions = []; c0.nextTestBonus = 0;
        if (c0.hp > 0) clearDownState(c0);
        const c = putCharacterEverywhere(room, c0);
        done(`🧹 O anfitrião limpou as condições de ${c.name}.`);
        break;
      }
      if (action === 'move_turn') {
        if (needTarget()) break;
        if (!isPresent(room, charId)) return err(`${target.name} não está presente nesta sessão.`);
        if (room.combat) {
          const idx = room.combat.order.findIndex((o) => o.kind === 'player' && o.charId === charId);
          if (idx < 0) return err(`${target.name} não está na ordem deste combate.`);
          room.combat.idx = idx;
          done(`🎯 O anfitrião passou o turno do combate para ${target.name}.`);
          monsterTurns(room); // caído rola salvaguarda e a vez progride
        } else {
          normalizePresence(room);
          const idx = room.turnOrder.indexOf(charId);
          if (idx < 0) return err(`${target.name} não está na ordem de jogada.`);
          room.turnIdx = idx;
          done(`🎯 O anfitrião passou a vez para ${target.name}.`);
        }
        break;
      }
      if (action === 'next_turn') {
        advanceTurn(room);
        const who = room.combat ? room.combat.order[room.combat.idx]?.label
          : room.characters[currentCharId(room)]?.name;
        done(`⏭️ O anfitrião avançou o turno${who ? ` para ${who}` : ''}.`);
        if (room.combat) monsterTurns(room);
        break;
      }
      if (action === 'end_combat') {
        if (!room.combat) return err('Não há combate agora para encerrar.');
        if (!m.confirm) return err('Confirme para encerrar o combate agora.');
        clearSurprised(room);
        room.combat = null; room.phase = 'playing'; ensureStory(room).encounter = null;
        done('🏳️ O anfitrião encerrou o combate. Quem estava caído continua caído até ser estabilizado/curado; quem morreu pode ser revivido no painel.');
        break;
      }
      if (action === 'clear_pending_test') {
        if (!room.pendingTest) return err('Nenhum teste pendente para cancelar.');
        const who = room.characters[room.pendingTest.charId]?.name || 'jogador';
        room.pendingTest = null;
        done(`🧹 O anfitrião cancelou o teste pendente de ${who}.`);
        break;
      }
      if (action === 'snapshot_create') {
        if (tableSnapshots.filter((x) => !x.auto).length >= 30) return err('Limite de 30 saves: apague um antigo primeiro.');
        const name = String(m.name || '').trim().slice(0, 80)
          || `${campaignOf(room).title} — ${stageOf(room).title} (${new Date().toLocaleString('pt-BR')})`;
        const snap = upsertSnapshot(campaignSaveData(room, name));
        done(`💾 Campanha salva: "${snap.name}" (${snap.campaignTitle}, cena "${snap.sceneTitle}"). Dá para sair e continuar depois, mesmo em sala nova.`);
        break;
      }
      if (action === 'snapshot_export') {
        const snap = m.snapshotId
          ? tableSnapshots.find((x) => x.id === String(m.snapshotId))
          : campaignSaveData(room, `${campaignOf(room).title} — ${stageOf(room).title}`);
        if (!snap) return err('Save de campanha não encontrado para exportar.');
        if (!isTableAdmin && m.snapshotId && snap.roomCode !== room.code
            && normalizePlayerName(snap.ownerName || '') !== normalizePlayerName(me.name))
          return err('Esse save é de outra sala/anfitrião. Você pode exportar os saves da sua sala.');
        client.sendObj({ type: 'campaign_save_export',
          filename: `campanha-${snap.campaignId || 'mesa-rpg'}-${new Date().toISOString().slice(0, 10)}.json`,
          data: { app: 'mesa-rpg-multiplayer', kind: 'campaign-save', version: 1,
            exportedAt: new Date().toISOString(), save: snap,
            imageLibrary: Object.fromEntries(Object.entries(imageLibrary).map(([k, v]) => [k,
              { label: v.label, kind: v.kind, provider: v.provider, approved: !!v.approved,
                variant: v.variant || 1, spec: v.spec }])) } });
        log(room, `💾 ${me.name} exportou o save da campanha "${snap.name}" em arquivo.`);
        broadcastState(room);
        break;
      }
      if (action === 'snapshot_import') {
        const raw = m.data?.save || m.data;
        if (!raw || typeof raw !== 'object' || !raw.story || !raw.characters)
          return err('Arquivo de save inválido: escolha o JSON exportado pelo botão "Exportar save da campanha".');
        if (tableSnapshots.filter((x) => !x.auto).length >= 30) return err('Limite de 30 saves: apague um antigo primeiro.');
        const characters = {};
        for (const c of Object.values(raw.characters).slice(0, 60)) {
          const clean = sanitizeCharacter(c); if (clean) characters[clean.id] = libraryCopy(clean, room);
        }
        if (!Object.keys(characters).length) return err('O save não tem fichas válidas.');
        const story = sanitizeStory(raw.story);
        const snap = upsertSnapshot({ ...campaignSaveData(room, 'temporário'),
          id: 'snap' + uid(5), auto: false,
          name: String(raw.name || 'Campanha importada').slice(0, 80),
          createdAt: Date.now(), roomCode: room.code, ownerName: me.name,
          campaignId: campaignById(raw.campaignId || story.campaign).id,
          campaignTitle: campaignById(raw.campaignId || story.campaign).title,
          characters, story,
          adultMode: !!raw.adultMode, phase: raw.phase === 'playing' || raw.phase === 'combat' ? raw.phase : 'lobby',
          log: sanitizeLog(raw.log),
          turnOrder: Array.isArray(raw.turnOrder) ? raw.turnOrder.filter((id) => characters[id]) : [],
          turnIdx: clamp(Math.round(raw.turnIdx) || 0, 0, 20),
          turnCharId: characters[raw.turnCharId] ? raw.turnCharId : null,
          turnCharName: raw.turnCharName || null,
          combat: sanitizeCombat(raw.combat, characters),
          pendingTest: sanitizePendingTest(raw.pendingTest, characters),
          narrationText: String(raw.narrationText || '').slice(0, 2000) });
        // sceneTitle/objective recalculados da campanha importada
        Object.assign(snap, snapshotSummary(snap), { characters: snap.characters, story: snap.story });
        snap.characters = characters; snap.story = story; writeSnapshots();
        done(`📂 Save de campanha importado: "${snap.name}" (${snap.campaignTitle}). Use "Continuar" na lista de campanhas salvas para retomar.`);
        break;
      }
      if (action === 'snapshot_restore') {
        const snap = tableSnapshots.find((x) => x.id === String(m.snapshotId || ''));
        if (!snap) return err('Save nomeado não encontrado.');
        if (!isTableAdmin && snap.roomCode !== room.code
            && normalizePlayerName(snap.ownerName || '') !== normalizePlayerName(me.name))
          return err('Esse save é de outra sala/anfitrião. Você pode continuar os saves da sua sala ou importar o arquivo do save.');
        if (!m.confirm) return err(`Confirme para restaurar o save "${snap.name}".`);
        const retained = {};
        for (const p of Object.values(room.players))
          if (p.connected && room.characters[p.charId] && !snap.characters?.[p.charId])
            retained[p.charId] = libraryCopy(room.characters[p.charId], room);
        if (isTableAdmin) {
          // Save de campanha guarda as fichas da sala: restaurar MESCLA na
          // biblioteca, nunca apaga fichas ausentes que não estavam no save.
          for (const raw of Object.values(snap.characters || {})) {
            const c = sanitizeCharacter(raw);
            if (c) characterLibrary[c.id] = libraryCopy(c, room);
          }
          for (const [id, c] of Object.entries(retained)) characterLibrary[id] = c;
        } else {
          // Anfitrião da sala continua a campanha SEM apagar a biblioteca
          // global: fichas do save entram na sala; na biblioteca só entram
          // fichas novas ou de quem está presente nesta sala.
          const presentIds = new Set(Object.values(room.players).filter((p) => p.connected).map((p) => p.charId));
          for (const raw of Object.values(snap.characters || {})) {
            const c = sanitizeCharacter(raw);
            if (!c) continue;
            if (!characterLibrary[c.id] || presentIds.has(c.id))
              characterLibrary[c.id] = libraryCopy(c, room);
            else if (!room.characters[c.id]) room.characters[c.id] = { ...clone(c), ownerId: null };
          }
          for (const [id, c] of Object.entries(retained)) characterLibrary[id] = c;
        }
        const owners = Object.fromEntries(Object.values(room.characters).map((c) => [c.id, c.ownerId]));
        room.characters = {};
        for (const c of Object.values(characterLibrary)) {
          room.characters[c.id] = { ...clone(c), ownerId: owners[c.id] || null };
          ensureCharacter(room.characters[c.id]);
        }
        room.story = sanitizeStory(snap.story || newStory(snap.campaignId)); ensureStory(room);
        room.adultMode = !!snap.adultMode;
        room.phase = ['playing', 'combat'].includes(snap.phase) ? snap.phase : 'lobby';
        room.openingStarted = room.phase !== 'lobby'; // save em jogo não reabre a história
        room.sceneIdx = room.story.stage;
        // Retoma exatamente de onde parou: turno, combate, teste pendente,
        // última narração e registro voltam junto com cena/descobertas/NPCs.
        room.combat = sanitizeCombat(snap.combat, room.characters);
        if (room.phase === 'combat' && !room.combat) room.phase = 'playing';
room.pendingTest = sanitizePendingTest(snap.pendingTest, room.characters);
        room.orderRoll = snap.orderRoll?.done ? { rolls: {}, pending: [], round: 1, done: true,
          finalOrder: Array.isArray(snap.orderRoll.finalOrder) ? snap.orderRoll.finalOrder.filter((x) => room.characters[x?.charId]) : [] } : null;
        clearNarrationQueue(room);
        room.narration = snap.narrationText
          ? { id: 'n' + uid(6), text: snap.narrationText, kind: 'scene', paused: false,
              startedAt: Date.now(), durationMs: 60000 } : null;
        if (Array.isArray(snap.log) && snap.log.length) room.log = sanitizeLog(snap.log);
        const connectedIds = Object.values(room.players).filter((p) => p.connected).map((p) => p.charId)
          .filter((id, i, a) => room.characters[id] && a.indexOf(id) === i);
        const savedOrder = (snap.turnOrder || []).filter((id) => room.characters[id]);
        room.turnOrder = [...savedOrder.filter((id) => connectedIds.includes(id)),
          ...connectedIds.filter((id) => !savedOrder.includes(id))];
        const turnAt = room.turnOrder.indexOf(snap.turnCharId);
        room.turnIdx = turnAt >= 0 ? turnAt : clamp(snap.turnIdx || 0, 0, Math.max(0, room.turnOrder.length - 1));
        for (const p of Object.values(room.players)) p.ready = room.phase !== 'lobby';
        writeLibrary();
        done(`▶️ Continuando a campanha "${campaignOf(room).title}" de onde parou: cena "${stageOf(room).title}", objetivo "${stageOf(room).goal}"${snap.turnCharName ? `, turno de ${snap.turnCharName}` : ''}.`);
        break;
      }
      if (action === 'snapshot_delete') {
        const idx = tableSnapshots.findIndex((x) => x.id === String(m.snapshotId || ''));
        if (idx < 0) return err('Save nomeado não encontrado.');
        if (!isTableAdmin && tableSnapshots[idx].roomCode !== room.code
            && normalizePlayerName(tableSnapshots[idx].ownerName || '') !== normalizePlayerName(me.name))
          return err('Esse save é de outra sala/anfitrião.');
        if (!m.confirm) return err(`Confirme para apagar o save "${tableSnapshots[idx].name}".`);
        const [gone] = tableSnapshots.splice(idx, 1); writeSnapshots();
        done(`🗑️ O anfitrião apagou o save nomeado "${gone.name}".`);
        break;
      }
      if (action === 'reset_password') {
        if (needTarget()) break;
        if (!m.confirm) return err(`Confirme para gerar uma senha temporária nova para a ficha de ${target.name}.`);
        const tempLetters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ';
        const tempLower = 'abcdefghjkmnpqrstuvwxyz';
        const tempPin = 'Mesa#' + crypto.randomInt(1000, 10000)
          + tempLetters[crypto.randomInt(tempLetters.length)]
          + tempLower[crypto.randomInt(tempLower.length)] + '!';
        setSheetPassword(charId, tempPin, sheetAccounts[charId]?.playerName ?? null);
        client.sendObj({ type: 'host_password_reset', characterId: charId, name: target.name, tempPassword: tempPin });
        done(`🔐 O anfitrião gerou uma senha temporária nova para a ficha de ${target.name} (mostrada uma única vez, só para o anfitrião).`);
        break;
      }
      return err('Ação de save desconhecida.');
    }
    case 'approve_image':
    case 'regenerate_image': {
      // Anfitrião marca a imagem do quadro como boa (fica guardada e é
      // reaproveitada) ou pede outra (só aí gasta cota de novo).
      if (!isHost) return err('Só o anfitrião marca imagem boa ou pede outra imagem.');
      const key = String(m.imageKey || generatedImageKeyFromUrl(m.url) || '');
      if (!/^[a-f0-9]{32}$/.test(key) || !generatedImageSpecs.has(key))
        return err('Imagem gerada não encontrada para aprovar/regenerar.');
      const spec = generatedImageSpecs.get(key);
      if (m.type === 'approve_image') {
        if (imageLibrary[key]) { imageLibrary[key].approved = true; writeImageLibrary(); }
        log(room, `✅ O anfitrião marcou a imagem como boa — ela fica guardada e será reaproveitada sem gastar cota.`);
      } else {
        const variant = (Math.max(1, Math.round(Number(imageLibrary[key]?.variant) || 1)) + 1);
        const entry = imageLibrary[key];
        if (entry?.file) { try { fs.unlinkSync(path.join(IMAGE_LIBRARY_DIR, path.basename(entry.file))); } catch {} }
        delete imageLibrary[key];
        generatedImageCache.delete(key);
        generatedImageSpecs.set(key, { ...spec, variant, seed: (spec.seed || 1) + variant * 7919 });
        writeImageLibrary();
        log(room, `🔄 O anfitrião pediu outra imagem — a nova será gerada e guardada no lugar.`);
      }
      broadcastState(room);
      break;
    }
    case 'export_my_character': {
      // Qualquer jogador baixa a PRÓPRIA ficha completa no computador,
      // sem depender de administrador — foto, aparência, inventário, XP.
      syncLibraryFromRoom(room); writeLibrary();
      const mine = room.characters[me.charId];
      if (!mine) return err('Sua ficha não foi encontrada nesta sala.');
      const data = { app: 'mesa-rpg-multiplayer', kind: 'character-sheet', version: 1,
        exportedAt: new Date().toISOString(), playerName: me.name,
        character: libraryCopy(mine, room) };
      client.sendObj({ type: 'my_character_export',
        filename: `ficha-${String(mine.name).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'personagem'}.json`,
        data });
      log(room, `💾 ${me.name} salvou a ficha de ${mine.name} no próprio computador.`);
      broadcastState(room);
      break;
    }
    case 'export_room_characters': {
      // Anfitrião da sala baixa as fichas de quem está na sala (presentes),
      // mesmo com personagem novo — biblioteca global continua protegida.
      if (!isHost) return err('Só o anfitrião da sala baixa as fichas da sala. Você pode baixar a sua ficha em “Salvar minha ficha no computador”.');
      syncLibraryFromRoom(room); writeLibrary();
      const present = presentCharacters(room);
      client.sendObj({ type: 'characters_export',
        filename: `fichas-sala-${room.code}-${new Date().toISOString().slice(0, 10)}.json`,
        data: { app: 'mesa-rpg-multiplayer', kind: 'room-characters', version: 1,
          exportedAt: new Date().toISOString(), roomCode: room.code,
          characters: present.map((c) => libraryCopy(c, room)) } });
      log(room, `💾 ${me.name} baixou as fichas da sala (${present.length} personagem(ns) presente(s)).`);
      broadcastState(room);
      break;
    }
    case 'export_characters': {
      if (!isTableAdmin) return err('Só o administrador da mesa exporta o backup de TODAS as fichas. Na sua sala, use “Baixar fichas da sala” ou “Salvar minha ficha no computador”.');
      syncLibraryFromRoom(room); writeLibrary();
      client.sendObj({ type: 'characters_export',
        filename: `fichas-mesa-rpg-${new Date().toISOString().slice(0, 10)}.json`,
        data: { app: 'mesa-rpg-multiplayer', version: 1, exportedAt: new Date().toISOString(),
          characters: Object.values(characterLibrary).map((c) => libraryCopy(c, room)) } });
      log(room, `💾 ${me.name} exportou o backup das fichas (${Object.keys(characterLibrary).length} personagens salvos).`);
      broadcastState(room);
      break;
    }
    case 'import_characters': {
      if (!isTableAdmin) return err('Só o administrador da mesa importa o backup de TODAS as fichas. Para a sua ficha, use “Restaurar minha ficha do arquivo” na tela inicial.');
      const rawList = Array.isArray(m.data?.characters) ? m.data.characters
        : Array.isArray(m.data) ? m.data : null;
      if (!rawList?.length) return err('Arquivo de backup inválido: nenhuma ficha encontrada.');
      if (rawList.length > 50) return err('Backup grande demais (máximo de 50 fichas).');
      let restored = 0;
      for (const raw of rawList) {
        const c = sanitizeCharacter(raw);
        if (!c) continue;
        characterLibrary[c.id] = libraryCopy(c, room);
        const current = room.characters[c.id];
        room.characters[c.id] = { ...clone(c), ownerId: current?.ownerId || null };
        ensureCharacter(room.characters[c.id]);
        restored++;
      }
      if (!restored) return err('Nenhuma ficha válida no arquivo de backup.');
      writeLibrary();
      log(room, `💾 ${me.name} restaurou ${restored} ficha(s) do backup. Quem voltar retoma a ficha salva.`);
      client.sendObj({ type: 'characters_imported', count: restored });
      broadcastState(room);
      break;
    }
    default: err('Comando desconhecido.');
  }
}

// ---------- Importar ficha nova (tela inicial, antes de entrar) ----------
// PDF, imagem ou texto colado (ex.: D&D Beyond). A IA do jogo (Groq) faz a
// leitura completa e devolve a ficha no mesmo padrão das outras; o jogador
// confere/corrige na prévia editável antes de salvar com conta+senha.
// Sem Groq: parser de texto básico + preenchimento manual guiado na prévia.
const IMPORT_MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB por arquivo
const importAttempts = new Map();
function importRateLimited(origin) {
  const now = Date.now();
  const att = importAttempts.get(origin);
  if (att && now - att.first < 600000 && att.count >= 12) return true;
  importAttempts.set(origin, { first: att && now - att.first < 600000 ? att.first : now,
    count: att && now - att.first < 600000 ? att.count + 1 : 1 });
  return false;
}
// Entrada do formulário/prévia -> objeto no formato de sanitizeCharacter.
function normalizeNewCharacterInput(n) {
  const lines = (v) => Array.isArray(v) ? v
    : typeof v === 'string' ? v.split(/[\n;]+/).map((x) => x.trim()).filter(Boolean) : [];
  return {
    id: 'c' + uid(4),
    name: n.name, cls: n.cls, species: n.species, subclass: n.subclass,
    level: n.level, hp: n.hp, maxHp: n.maxHp ?? n.hp, ac: n.ac, init: n.init,
    speed: n.speed, xp: n.xp, gold: n.gold ?? n.coins?.gp, attrs: n.attrs,
    attack: n.attack && typeof n.attack === 'object' ? n.attack
      : { name: n.attackName, bonus: n.attackBonus, dice: n.attackDice, dmgBonus: n.dmgBonus },
    photo: n.photo, objective: n.objective, background: n.background, appearance: n.appearance,
    backgroundName: n.backgroundName, alignment: n.alignment, faith: n.faith,
    gender: n.gender, size: n.size, tempHp: n.tempHp,
    heroicInspiration: n.heroicInspiration,
    savingThrowsProficient: lines(n.savingThrowsProficient),
    defenses: lines(n.defenses), senses: lines(n.senses),
    proficiencies: n.proficiencies && typeof n.proficiencies === 'object' ? {
      armor: lines(n.proficiencies.armor), weapons: lines(n.proficiencies.weapons),
      tools: lines(n.proficiencies.tools), languages: lines(n.proficiencies.languages) } : n.proficiencies,
    inventory: Array.isArray(n.inventory) ? n.inventory : lines(n.inventory),
    coins: n.coins, attacks: Array.isArray(n.attacks) ? n.attacks : lines(n.attacks),
    spellDetails: Array.isArray(n.spellDetails) ? n.spellDetails : lines(n.spellDetails),
    personality: n.personality, allies: n.allies, notes: n.notes,
    spellcasting: n.spellcasting,
    skillsProficient: lines(n.skillsProficient),
    equipment: lines(n.equipment), spells: lines(n.spells),
    extraFeatures: Array.isArray(n.extraFeatures) ? n.extraFeatures
      : lines(n.features).map((name) => ({ level: 1, name, desc: '' })),
    pet: n.pet && typeof n.pet === 'object' ? n.pet : null,
  };
}
const CLASS_PT = { monk: 'Monge', druid: 'Druida', warlock: 'Bruxo', fighter: 'Guerreiro', maga: 'Mago', clériga: 'Clérigo', cleriga: 'Clérigo', ladina: 'Ladino', patrulheira: 'Patrulheiro', paladina: 'Paladino', bárbara: 'Bárbaro', barbara: 'Bárbaro', feiticeira: 'Feiticeiro', bruxa: 'Bruxo', guerreira: 'Guerreiro',
  wizard: 'Mago', cleric: 'Clérigo', rogue: 'Ladino', ranger: 'Patrulheiro', paladin: 'Paladino',
  barbarian: 'Bárbaro', bard: 'Bardo', sorcerer: 'Feiticeiro', artificer: 'Artífice' };
const SKILL_EN = { 'Acrobatics': 'Acrobacia', 'Animal Handling': 'Lidar com Animais', 'Arcana': 'Arcanismo',
  'Athletics': 'Atletismo', 'Deception': 'Enganação', 'History': 'História', 'Insight': 'Intuição',
  'Intimidation': 'Intimidação', 'Investigation': 'Investigação', 'Medicine': 'Medicina',
  'Nature': 'Natureza', 'Perception': 'Percepção', 'Performance': 'Atuação', 'Persuasion': 'Persuasão',
  'Religion': 'Religião', 'Sleight of Hand': 'Prestidigitação', 'Stealth': 'Furtividade', 'Survival': 'Sobrevivência' };
// Ficha exportada do D&D Beyond: o texto sai fora de ordem (rótulos numa
// página, valores em outra). Parser dedicado pelo layout conhecido, para a
// prévia nascer certa mesmo se a IA falhar.
function parseDndBeyondSheet(text) {
  const clean = text.replace(/\u0000/g, ' ');
  const head = clean.match(/\b(Monk|Druid|Warlock|Fighter|Wizard|Cleric|Rogue|Ranger|Paladin|Barbarian|Bard|Sorcerer|Artificer|Monge|Druida|Bruxo|Guerreiro|Mago|Clérigo|Ladino|Patrulheiro|Paladino|Bárbaro|Bardo|Feiticeiro)\s+(\d{1,2})\s*\n\s*[^\n]{1,40}\n\s*([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ' -]{1,30}?)\s*\n\s*([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ' -]{1,30}?)\s*\n\s*\(Milestone\)/);
  const nameMatch = clean.match(/(?:^|\n)([A-ZÀ-Þ][^\n]{2,60}?)\s*\nFEATURES & TRAITS/)
    || clean.match(/\n([A-ZÀ-Þ][^\n]{2,60}?)\s*\n\s*CHARACTER NAME/)
    || clean.match(/^([A-ZÀ-Þ][^\n]{2,60}?)\s*\n\s*CHARACTER NAME/m);
  const attrs = {};
  let rest = '';
  if (head) {
    const after = clean.slice(head.index + head[0].length);
    const nums = [...after.matchAll(/(?:^|\n)\s*(\d{1,2})\s*\n\s*[+-]\d+\s*(?=\n|$)/g)].slice(0, 6).map((x) => +x[1]);
    ['FOR', 'DES', 'CON', 'INT', 'SAB', 'CAR'].forEach((k, i) => { attrs[k] = nums[i] || 10; });
    rest = after;
  }
  const tail = rest.match(/\n\s*12\s*\n\s*12\s*\n\s*13\s*\n\s*\+(\d+)\s*\n\s*(\d+)\s*\n\s*\+\d+\s*\n\s*(\d+)\s*ft\.[^\n]*\n\s*(\d+)\s*\n/)
    || rest.match(/\n\s*(\d+)\s*\n\s*(\d+)\s*\n\s*(\d+)\s*\n\s*\+(\d+)\s*\n\s*(\d+)\s*\n\s*\+\d+\s*\n\s*(\d+)\s*ft\.[^\n]*\n\s*(\d+)\s*\n/);
  const tailFull = tail && tail[7] !== undefined;
  const init = tail ? +(tailFull ? tail[4] : tail[1]) : undefined;
  const ac = tail ? +(tailFull ? tail[5] : tail[2]) : undefined;
  const speedFt = tail ? +(tailFull ? tail[6] : tail[3]) : 30;
  const maxHp = tail ? +(tailFull ? tail[7] : tail[4]) : undefined;
  // Perícias na ordem fixa da ficha, com P marcando proficiência.
  const skillOrder = ['Acrobatics', 'Animal Handling', 'Arcana', 'Athletics', 'Deception', 'History',
    'Insight', 'Intimidation', 'Investigation', 'Medicine', 'Nature', 'Perception', 'Performance',
    'Persuasion', 'Religion', 'Sleight of Hand', 'Stealth', 'Survival'];
  // Depois dos atributos vêm 6 resistências (• = proficiente) e 18 perícias
  // (P = proficiente), na ordem fixa da ficha impressa.
  const savingThrowsProficient = [];
  const skillsProficient = [];
  {
    const lines = rest.split('\n').map((x) => x.trim()).filter(Boolean);
    let idx = 12; // 6 atributos: valor + modificador
    const entries = [];
    while (entries.length < 24 && idx < lines.length) {
      let marker = '';
      if (/^[\u0080•●P]$/.test(lines[idx])) marker = lines[idx++];
      if (!/^[+-]\d+$/.test(lines[idx] || '')) break;
      const bonus = lines[idx++];
      if (/^(STR|DEX|CON|INT|WIS|CHA)$/.test(lines[idx] || '')) idx++;
      entries.push({ marker, bonus });
    }
    entries.slice(0, 6).forEach((e, i) => {
      if (e.marker && e.marker !== 'P') savingThrowsProficient.push(ATTR_KEYS[i]);
    });
    entries.slice(6, 24).forEach((e, i) => {
      if (e.marker === 'P' && skillOrder[i]) skillsProficient.push(SKILL_EN[skillOrder[i]]);
    });
  }
  const attackRows = [...clean.matchAll(
    /\n([A-Z][A-Za-z' ()-]{2,40}?)\s*\n\s*([+-]\d+)\s*\n\s*(\d+d(?:4|6|8|10|12)(?:[+-]\d+)?\s+(?:Piercing|Slashing|Bludgeoning|Fire|Cold|Lightning|Thunder|Acid|Poison|Necrotic|Radiant|Force|Psychic)[^\n]*)/g)]
    .map((x) => ({ name: x[1].trim(), hit: x[2], damage: x[3].trim(), notes: '' }))
    .filter((a, i, arr) => arr.findIndex((y) => y.name === a.name && y.hit === a.hit && y.damage === a.damage) === i);
  const attackMatch = attackRows[0]
    ? [null, attackRows[0].name, attackRows[0].hit.replace('+', ''),
       attackRows[0].damage.match(/(\d+)d/)[1], attackRows[0].damage.match(/d(4|6|8|10|12)/)[1],
       (attackRows[0].damage.match(/d(?:4|6|8|10|12)([+-]\d+)/) || [])[1]]
    : null;
  const profSection = (label) => {
    const m = clean.match(new RegExp(`=== ${label} ===\\s*\\n([\\s\\S]*?)(?=\\n===|\\nINT\\s*\\n|\\nDEX\\s*\\n|$)`, 'i'));
    return m ? m[1].replace(/\n/g, ' ').replace(/Crossbow,\s*Hand/g, 'Crossbow (Hand)')
      .split(',').map((x) => x.trim()).filter(Boolean) : [];
  };
  const proficiencies = {
    armor: profSection('ARMOR'),
    weapons: profSection('WEAPONS'),
    tools: profSection('TOOLS'),
    languages: profSection('LANGUAGES'),
  };
  const defenses = profSection('DEFENSES');
  const senses = [...profSection('SENSES'),
    ...[...clean.matchAll(/\b(Darkvision|Blindsight|Truesight|Tremorsense)\s+(\d+)\s*ft\.?/gi)]
      .map((x) => `${x[1]} ${x[2]} ft`)];
  // Moedas: valores saem em CP, SP, EP, GP, PP antes do peso carregado.
  const coinMatch = clean.match(/\n(\d+)\s*\n(\d+)\s*\n(\d+)\s*\n(\d+)\s*\n(\d+)\s*\n\d+(?:\.\d+)? lb\.\s*\n\d+(?:\.\d+)? lb\.\s*\n\d+(?:\.\d+)? lb\./);
  const coins = coinMatch
    ? { cp: +coinMatch[1], sp: +coinMatch[2], ep: +coinMatch[3], gp: +coinMatch[4], pp: +coinMatch[5] }
    : { cp: 0, sp: 0, ep: 0, gp: 15, pp: 0 };
  // Inventário: nome, quantidade e peso; itens sintonizados podem vir com
  // marcador/nota. Linhas de moedas e pesos totais ficam fora.
  const inventory = [...clean.matchAll(
    /\n([A-Z][A-Za-zÀ-ÿ' ()-]{2,60}?)\s*\n\s*(\d+)\s*\n\s*(\d+(?:\.\d+)? lb\.|--)([^\n]*)/g)]
    .map((x) => ({ name: x[1].trim(), qty: +x[2],
      weight: x[3] === '--' ? 0 : parseFloat(x[3]),
      notes: (x[4] || '').trim(), attuned: /attuned|sintoniz/i.test(x[4] || ''),
      magic: /attuned|sintoniz|magic|mágic/i.test(x[4] || '') }))
    .filter((x) => !/^(CP|SP|EP|GP|PP|NAME|QTY|WEIGHT)$/i.test(x.name)
      && !/^(Monk|Druid|Warlock|Fighter|Wizard|Cleric|Rogue|Ranger|Paladin|Barbarian|Bard|Sorcerer|Artificer)\s+\d+$/i.test(x.name));
  const equipment = inventory.map((x) => x.qty > 1 ? `${x.name} (${x.qty})` : x.name);
  // Magias detalhadas: nome, fonte, CD/ataque, tempo, alcance, componentes,
  // duração, página e notas, na ordem das colunas da ficha.
  const spellDetails = [...clean.matchAll(
    /\nO\s*\n([A-Z][A-Za-z' ]{2,50}?)\s*\n\s*([^\n]{2,60}?)\s*\n\s*(--|[+-]?\d+|DC\s*\d+|CD\s*\d+)\s*\n\s*([^\n]{1,30}?)\s*\n\s*([^\n]{1,40}?)\s*\n\s*([VSM, ]{1,20}?)\s*\n\s*([^\n]{1,60}?)\s*\n\s*(PHB-2024\s*\d+|[^\n]{0,30}?)\s*\n\s*([^\n]*)/g)]
    .map((x) => ({ name: x[1].trim(), source: x[2].trim(), prepared: true,
      saveAtk: x[3].trim(), time: x[4].trim(), range: x[5].trim(),
      components: x[6].trim(), duration: x[7].trim(), page: x[8].trim(),
      notes: x[9].trim() }))
    .filter((x, i, a) => a.findIndex((y) => y.name === x.name) === i);
  const spells = spellDetails.map((x) => x.name);
  const extraFeatures = [...clean.matchAll(/\*\s*([A-Z][A-Za-z' ()-]{2,60}?)[ \t]*[•\u0080][ \t]*PHB-2024[ \t]*\d*[ \t]*([\s\S]*?)(?=\n\s*\*\s*[A-Z]|\n===|\n\s*\|\s*[A-Z]|\n\d+\s*\n\d+\s*\n\d+\s*\n\d+\s*\n\d+\s*\n\d+(?:\.\d+)? lb\.|$)/g)]
    .map((x) => ({ level: head ? +head[2] : 1, name: x[1].trim(),
      desc: x[2].replace(/\s+/g, ' ').trim().slice(0, 400) }))
    .filter((f, i, a) => a.findIndex((y) => y.name === f.name) === i);
  const speciesPt = { Human: 'Humano', Elf: 'Elfo', Dwarf: 'Anão', Halfling: 'Halfling', Gnome: 'Gnomo', Orc: 'Orc', Tiefling: 'Tiefling', Dragonborn: 'Dragonborn', Goliath: 'Golias', Aasimar: 'Aasimar' };
  const backgroundPt = { Acolyte: 'Acólito', Artisan: 'Artesão', Charlatan: 'Charlatão',
    Criminal: 'Criminoso', Entertainer: 'Artista', Farmer: 'Fazendeiro', Guard: 'Guarda',
    Guide: 'Guia', Hermit: 'Eremita', Merchant: 'Mercador', Noble: 'Nobre', Sage: 'Sábio',
    Sailor: 'Marinheiro', Scribe: 'Escriba', Soldier: 'Soldado', Wayfarer: 'Andarilho' };
  const alignmentPt = { 'Lawful Good': 'Leal e Bom', 'Neutral Good': 'Neutro e Bom',
    'Chaotic Good': 'Caótico e Bom', 'Lawful Neutral': 'Leal e Neutro', Neutral: 'Neutro',
    'Chaotic Neutral': 'Caótico e Neutro', 'Lawful Evil': 'Leal e Mau',
    'Neutral Evil': 'Neutro e Mau', 'Chaotic Evil': 'Caótico e Mau' };
  const sizePt = { Tiny: 'Minúsculo', Small: 'Pequeno', Medium: 'Médio', Large: 'Grande', Huge: 'Enorme', Gargantuan: 'Imenso' };
  // Página de aparência/personalidade: valores saem nesta ordem.
  const personMatch = clean.match(
    /PERSONALITY TRAITS\s*\n([^\n]{1,60})\s*\n(\d{1,4})\s*\n(Tiny|Small|Medium|Large|Huge|Gargantuan)\s*\n([^\n]{1,30})\s*\n(\d+(?:[.,]\d+)?)\s*\n(Lawful Good|Neutral Good|Chaotic Good|Lawful Neutral|Neutral|Chaotic Neutral|Lawful Evil|Neutral Evil|Chaotic Evil)\s*\n([^\n]{1,60})\s*\n([^\n]{1,60})\s*\n([^\n]{1,60})\s*\n([^\n]{1,80})\s*\n([\s\S]*?)(?=\n[^\n]{2,80}\s*\nSPELLCASTING|\nSPELLCASTING|$)/);
  const appearance = personMatch ? {
    age: `${personMatch[2]} anos`, height: personMatch[4].replace(/\s+/g, ''),
    weight: `${personMatch[5]} lb`, eyes: personMatch[9].trim(),
    hair: personMatch[10].trim(), skin: personMatch[8].trim(), build: '', marks: '',
  } : {};
  const personality = { traits: '', ideals: '', bonds: '', flaws: '' };
  let backstory = '';
  if (personMatch) {
    const blocks = personMatch[11].split(/\n(?=[A-ZÀ-Þ][^\n]{20,})/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
    // Ordem impressa: traços, ideais, vínculos, fraquezas e história. Se a
    // história tiver título próprio, ela começa nele; sem título, o quinto
    // bloco em diante é história.
    const storyAt = blocks.findIndex((x, i) => i >= 4 && /^(Origem|História|Historia|Backstory|Capítulo|Capitulo)\b/i.test(x));
    const cut = storyAt >= 0 ? storyAt : Math.min(4, blocks.length);
    [personality.traits, personality.ideals, personality.bonds, personality.flaws] =
      [blocks[0] || '', blocks[1] || '', blocks[2] || '', blocks[3] || ''];
    backstory = blocks.slice(cut).join('\n\n');
    if (!backstory && blocks.length > 4) backstory = blocks.slice(4).join('\n\n');
  }
  const backgroundName = head ? (backgroundPt[head[4].trim()] || head[4].trim()) : '';
  const spellcastingClass = spellDetails[0]?.source?.match(/\(([^)]+)\)/)?.[1] || '';
  return sanitizeCharacter({
    id: 'c' + uid(4),
    name: (nameMatch?.[1] || 'Aventureiro importado').trim(),
    cls: head ? (CLASS_PT[head[1].toLowerCase()] || head[1]) : 'Aventureiro',
    species: head ? (speciesPt[head[3].trim()] || head[3].trim()) : '',
    level: head ? +head[2] : 1,
    hp: maxHp || 10, maxHp: maxHp || 10, ac: ac || 12,
    init: init ?? Math.floor(((attrs.DES || 10) - 10) / 2),
    speed: Math.round(speedFt * 0.3) || 9, attrs,
    attack: attackMatch
      ? { name: attackMatch[1].trim(), bonus: +attackMatch[2], dice: +attackMatch[4],
          dmgBonus: parseInt(attackMatch[5] || '0', 10) || 0 }
      : { name: 'Ataque', bonus: 3, dice: 8, dmgBonus: 0 },
    skillsProficient, spells, equipment,
    background: backstory || (backgroundName ? `Antecedente: ${backgroundName}.` : ''),
    backgroundName,
    alignment: personMatch ? (alignmentPt[personMatch[6]] || personMatch[6]) : '',
    faith: personMatch ? personMatch[7].trim() : '',
    gender: personMatch ? personMatch[1].trim() : '',
    size: personMatch ? (sizePt[personMatch[3]] || personMatch[3]) : '',
    appearance, personality, allies: '', notes: '',
    savingThrowsProficient, defenses, senses: [...new Set(senses)],
    proficiencies, inventory, coins, gold: coins.gp,
    attacks: attackRows, spellDetails,
    spellcasting: { class: CLASS_PT[spellcastingClass.toLowerCase()] || spellcastingClass,
      ability: '', saveDc: null, attackBonus: null },
    objective: '', extraFeatures,
  });
}
// Parser básico (sem IA): lê os campos mais comuns de ficha em texto PT/EN.
function parseSheetText(rawText) {
  const text = String(rawText || '').replace(/\r/g, '').slice(0, 60000);
  if (/CHARACTER NAME/.test(text) && /CLASS & LEVEL/.test(text) && /D&D Beyond|PHB-2024/.test(text))
    return parseDndBeyondSheet(text);
  const grab = (re) => { const m = text.match(re); return m ? m[1].trim() : ''; };
  const num = (re) => { const v = parseInt(grab(re), 10); return Number.isFinite(v) ? v : undefined; };
  const SECTION_STOPS = 'nome|name|classe|class|subclasse|subclass|espécie|especie|species|raça|raca|race|nível|nivel|level|pv|hp|ca|ac|iniciativa|initiative|deslocamento|speed|equipamento|equipment|inventário|inventario|inventory|itens|items|magias detalhadas|magias|spells|truques|cantrips|habilidades|features|características|caracteristicas|talentos|feats|background|história|historia|backstory|objetivo|objective|meta|perícias|pericias|skills|idade|age|altura|height|peso|weight|olhos|eyes|cabelo|hair|pele|skin|porte|build|marcas|marks|antecedente|alinhamento|alignment|fé|fe|faith|divindade|gênero|genero|gender|sexo|tamanho|size|pv temporários|pv temporarios|temp hp|inspiração heroica|inspiracao heroica|heroic inspiration|resistências proficientes|resistencias proficientes|testes de resistência|testes de resistencia|saving throws|defesas|defenses|sentidos|senses|armaduras|armor|armas|weapons|ferramentas|tools|idiomas|languages|línguas|linguas|proficiências|proficiencias|proficiencies|moedas|coins|cp|sp|ep|gp|pp|ataques|attacks|ataque|attack|conjuração|conjuracao|spellcasting|classe de conjuração|atributo de conjuração|cd de magia|traços de personalidade|tracos de personalidade|personalidade|personality traits|traits|ideais|ideals|vínculos|vinculos|bonds|fraquezas|defeitos|flaws|aliados e organizações|aliados|allies|notas adicionais|notas|notes';
  const section = (labels) => {
    const re = new RegExp(`(?:^|\\n)\\s*(?:${labels})\\s*[:\\-]\\s*([\\s\\S]*?)(?=\\n\\s*(?:${SECTION_STOPS})\\s*[:\\-]|$)`, 'i');
    return grab(re).trim();
  };
  const list = (value) => value.split(/[,;\n•·|]+/).map((x) => x.trim()).filter(Boolean).slice(0, 40);
  let name = grab(/(?:nome do personagem|character name)\s*[:\-]\s*([^\n;]+)/i)
    || grab(/(?:^|\n)\s*(?:nome|name)\s*[:\-]\s*([^\n,;]+)/i)
    .replace(/\s+(?:classe|class|espécie|especie|species|raça|race|nível|nivel|level|pv|hp|ca|ac)\b.*$/i, '').trim();
  const speciesClean = (v) => String(v || '').replace(/\s+(?:classe|class|antecedente|background|nível|nivel|level)\b.*$/i, '').trim();
  if (!name) name = (text.split('\n').map((x) => x.trim()).filter(Boolean)[0] || '').slice(0, 60);
  let cls = grab(/(?:classe|class)\s*[:\-]\s*([A-Za-zÀ-ÿ]+)/i);
  let level = num(/(?:nível|nivel|level)\s*[:\-]?\s*(\d{1,2})/i);
  const classLevel = text.match(/\b(Monge|Druida|Bruxo|Guerreiro|Mago|Clérigo|Clerigo|Ladino|Patrulheiro|Paladino|Bárbaro|Barbaro|Bardo|Feiticeiro|Monk|Druid|Warlock|Fighter|Wizard|Cleric|Rogue|Ranger|Paladin|Barbarian|Bard|Sorcerer|Artificer)\b[^\n]{0,20}?\b(?:nível|nivel|level)?\s*(\d{1,2})?\b/i);
  if (!cls && classLevel) cls = classLevel[1];
  if (!level && classLevel?.[2]) level = parseInt(classLevel[2], 10);
  cls = CLASS_PT[String(cls || '').toLowerCase()] || cls || 'Aventureiro';
  cls = cls.charAt(0).toUpperCase() + cls.slice(1);
  const species = speciesClean(grab(/(?:espécie|especie|species|raça|raca|race|ancestralidade|ancestry)\s*[:\-]\s*([^\n,;]+)/i)
    || grab(/\b(Humano|Human|Elfo|Elf|Drow|Anão|Anao|Dwarf|Halfling|Dragonborn|Draconato|Tiefling|Gnomo|Gnome|Meio-orc|Half-Orc|Orc|Golias|Goliath|Aasimar)\b/i));
  const subclass = grab(/(?:subclasse|subclass|tradição|tradicao|círculo|circulo|patrono|arquétipo|arquetipo)\s*[:\-]\s*([^\n,;]+)/i);
  const maxHp = num(/(?:PV|HP|hit points|pontos de vida)\s*(?:máx|max|maximum|total)?\s*[:\-]?\s*(\d{1,3})/i);
  const ac = num(/(?:CA|AC|armor class|classe de armadura)\s*[:\-]?\s*(\d{1,2})/i);
  const init = num(/(?:iniciativa|initiative)\s*[:\-]?\s*([+-]?\d{1,2})/i);
  let speed = num(/(?:deslocamento|speed|velocidade)\s*[:\-]?\s*(\d{1,3})\s*(?:m\b|metros)/i);
  if (!speed) { const ft = num(/(?:deslocamento|speed|velocidade)\s*[:\-]?\s*(\d{1,3})\s*(?:ft|pés|pes)/i);
    if (ft) speed = Math.round(ft * 0.3); }
  const attrPatterns = { FOR: ['FOR', 'STR', 'Força', 'Strength'], DES: ['DES', 'DEX', 'Destreza', 'Dexterity'],
    CON: ['CON', 'Constituição', 'Constituicao', 'Constitution'], INT: ['INT', 'Inteligência', 'Inteligencia', 'Intelligence'],
    SAB: ['SAB', 'WIS', 'Sabedoria', 'Wisdom'], CAR: ['CAR', 'CHA', 'Carisma', 'Charisma'] };
  const attrs = {};
  for (const [key, labels] of Object.entries(attrPatterns)) {
    for (const label of labels) {
      const v = num(new RegExp(`\\b${label}\\b\\s*[:\\-]?\\s*(\\d{1,2})\\b`, 'i'));
      if (v && v >= 3 && v <= 24) { attrs[key] = v; break; }
    }
    attrs[key] ??= 10;
  }
  const skillsProficient = [];
  const skillSection = section('perícias proficientes|pericias proficientes|perícias|pericias|skills proficientes|skills');
  const skillSource = skillSection || text;
  const noAccent = (x) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  for (const skill of Object.keys(ALL_SKILLS)) if (new RegExp(noAccent(skill), 'i').test(noAccent(skillSource))) skillsProficient.push(skill);
  for (const [en, pt] of Object.entries(SKILL_EN))
    if (new RegExp(en, 'i').test(skillSource) && !skillsProficient.includes(pt)) skillsProficient.push(pt);
  const attackMatch = text.match(/(?:ataque principal|ataque|attack)\s*[:\-]?\s*([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ' ]{2,30}?)\s*\+(\d{1,2})\b[^\n]{0,30}?\d?d(4|6|8|10|12)\b\s*(?:\+\s*(\d{1,2}))?/i)
    || text.match(/([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ' ]{2,30}?)\s*\+(\d{1,2})\b[^\n]{0,30}?\d?d(4|6|8|10|12)\b\s*(?:\+\s*(\d{1,2}))?/i);
  const detailedSpells = section('magias detalhadas');
  const spellLines = (detailedSpells || section('magias|spells|truques|cantrips'))
    .split(/\n|;/).map((x) => x.trim()).filter(Boolean);
  const simpleSpells = detailedSpells
    ? section('magias|spells|truques|cantrips').split(/\n|;|,/).map((x) => x.trim()).filter(Boolean) : [];
  const spells = [...new Set([...simpleSpells, ...spellLines.flatMap((x) => x.includes('|')
    ? [x.split('|')[0].trim()] : x.split(',').map((y) => y.trim()).filter(Boolean))])];
  const detailedInventory = section('inventário|inventario|inventory');
  const inventoryLines = (detailedInventory || section('equipamento|equipment|itens|items'))
    .split(/\n|;/).map((x) => x.trim()).filter(Boolean)
    .flatMap((x) => x.includes('|') ? [x] : x.split(',').map((y) => y.trim()).filter(Boolean));
  const simpleEquipment = detailedInventory
    ? section('equipamento|equipment|itens|items').split(/\n|;|,/).map((x) => x.trim()).filter(Boolean) : [];
  const equipment = [...new Set([...simpleEquipment, ...inventoryLines])];
  const features = list(section('habilidades|features|características|caracteristicas|talentos|feats'));
  const background = section('história|historia|backstory|background');
  const objective = section('objetivo|objective|meta');
  const field = (labels) => grab(new RegExp(`(?:${labels})\\s*[:\\-]\\s*([^\\n;]+)`, 'i'));
  const coinValue = (labels) => num(new RegExp(`(?:${labels})\\s*[:\\-]?\\s*(\\d+)`, 'i')) || 0;
  const coins = { cp: coinValue('CP|peças de cobre|pecas de cobre'),
    sp: coinValue('SP|peças de prata|pecas de prata'),
    ep: coinValue('EP|peças de electro|pecas de electro'),
    gp: coinValue('GP|peças de ouro|pecas de ouro|ouro|gold'),
    pp: coinValue('PP|peças de platina|pecas de platina') };
  if (!coins.cp && !coins.sp && !coins.ep && !coins.gp && !coins.pp) coins.gp = 15;
  const savingText = section('resistências proficientes|resistencias proficientes|testes de resistência|testes de resistencia|saving throws|saving throw proficiencies');
  const savingThrowsProficient = ATTR_KEYS.filter((k) =>
    new RegExp(`\\b${k}\\b`, 'i').test(savingText)
    || new RegExp(`\\b${({ FOR: 'STR|Força', DES: 'DEX|Destreza', CON: 'Constituição', INT: 'Inteligência', SAB: 'WIS|Sabedoria', CAR: 'CHA|Carisma' })[k]}\\b`, 'i').test(savingText));
  const proficiencies = {
    armor: list(section('proficiências de armadura|proficiencias de armadura|armaduras|armor proficiencies|armor')),
    weapons: list(section('proficiências de armas|proficiencias de armas|armas|weapon proficiencies|weapons')),
    tools: list(section('proficiências de ferramentas|proficiencias de ferramentas|ferramentas|tool proficiencies|tools')),
    languages: list(section('idiomas|languages|línguas|linguas')),
  };
  const personality = {
    traits: section('traços de personalidade|tracos de personalidade|personalidade|personality traits|traits'),
    ideals: section('ideais|ideals'), bonds: section('vínculos|vinculos|bonds'),
    flaws: section('fraquezas|defeitos|flaws'),
  };
  // Vírgula decimal (1,70 m) e descrições com vírgula entram; para no
  // próximo rótulo de aparência na mesma linha ou no fim da linha.
  const appGrab = (labels) => grab(new RegExp(
    `(?:^|\\n|\\s)(?:${labels})\\s*[:\\-]\\s*([^\\n;]+?)(?=\\s+(?:idade|altura|peso|olhos|cabelo|pele|porte|marcas|age|height|weight|eyes|hair|skin|build|marks)\\s*[:\\-]|$)`, 'im'))
    .replace(/[,\s]+$/, '').trim();
  const appearance = {
    age: appGrab('idade|age'), height: appGrab('altura|height'), weight: appGrab('peso|weight'),
    eyes: appGrab('cor dos olhos|olhos|eye color|eyes'),
    hair: appGrab('cor do cabelo|cabelos|cabelo|hair color|hair'),
    skin: appGrab('cor da pele|pele|skin color|skin'),
    build: appGrab('porte|constituição|constituicao|build|físico|fisico'),
    marks: appGrab('marcas|cicatrizes|tatuagens|marks|scars|tattoos'),
  };
  return sanitizeCharacter({
    id: 'c' + uid(4), name: name || 'Aventureiro importado', cls, species, subclass,
    level: level || 1, hp: maxHp || 10, maxHp: maxHp || 10, ac: ac || 12,
    init: init ?? Math.floor((attrs.DES - 10) / 2), speed: speed || 9, attrs,
    attack: attackMatch
      ? { name: attackMatch[1].trim().slice(0, 40), bonus: +attackMatch[2], dice: +attackMatch[3], dmgBonus: +(attackMatch[4] || 0) }
      : { name: 'Ataque', bonus: 3, dice: 8, dmgBonus: 0 },
    skillsProficient, spells, equipment, background: background.slice(0, 1200), appearance,
    backgroundName: field('antecedente|background name'),
    alignment: field('alinhamento|alignment'), faith: field('fé|fe|faith|divindade'),
    gender: field('gênero|genero|gender|sexo'), size: field('tamanho|size'),
    tempHp: num(/(?:PV temporários|PV temporarios|temp HP|temporary hit points)\s*[:\-]?\s*(\d+)/i) || 0,
    heroicInspiration: /(?:inspiração heroica|inspiracao heroica|heroic inspiration)\s*[:\-]\s*(sim|yes|disponível|disponivel|true)/i.test(text),
    savingThrowsProficient,
    defenses: list(section('defesas|defenses|resistências a dano|resistencias a dano')),
    senses: list(section('sentidos|senses|visão|visao')),
    proficiencies, inventory: inventoryLines, coins, gold: coins.gp,
    attacks: section('ataques|attacks|weapon attacks').split(/\n|;/).map((x) => x.trim()).filter(Boolean),
    spellDetails: spellLines, personality,
    allies: section('aliados e organizações|aliados e organizacoes|aliados|allies'),
    notes: section('notas adicionais|notas|additional notes|notes'),
    spellcasting: { class: field('classe de conjuração|classe de conjuracao|spellcasting class'),
      ability: field('atributo de conjuração|atributo de conjuracao|spellcasting ability'),
      saveDc: num(/(?:CD de magia|spell save DC)\s*[:\-]?\s*(\d+)/i) ?? null,
      attackBonus: num(/(?:bônus de ataque de magia|bonus de ataque de magia|spell attack bonus)\s*[:\-]?\s*([+-]?\d+)/i) ?? null },
    objective: objective.slice(0, 160),
    extraFeatures: features.map((f) => ({ level: 1, name: f.slice(0, 80), desc: '' })),
  });
}
// PDF sem dependências: decodifica ASCII85Decode/FlateDecode (ReportLab e
// vários geradores usam os dois juntos) e colhe o texto dos operadores
// Tj/TJ, incluindo strings hexadecimais <...>. PDF escaneado (só imagem)
// devolve vazio -> pedir imagem/texto.
function ascii85Decode(str) {
  const clean = String(str).replace(/\s+/g, '').replace(/^<~/, '').replace(/~>$/, '');
  const out = [];
  let group = [];
  for (const ch of clean) {
    if (ch === 'z' && !group.length) { out.push(0, 0, 0, 0); continue; }
    const v = ch.charCodeAt(0) - 33;
    if (v < 0 || v > 84) continue;
    group.push(v);
    if (group.length === 5) {
      let n = 0; for (const g of group) n = n * 85 + g;
      out.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
      group = [];
    }
  }
  if (group.length > 1) {
    const keep = group.length - 1;
    while (group.length < 5) group.push(84);
    let n = 0; for (const g of group) n = n * 85 + g;
    const bytes = [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    out.push(...bytes.slice(0, keep));
  }
  return Buffer.from(out);
}
function pdfStringDecode(s) {
  return s.replace(/\\([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
    .replace(/\\n/g, '\n').replace(/\\r/g, ' ').replace(/\\t/g, ' ')
    .replace(/\\([()\\])/g, '$1');
}
function extractPdfText(buffer) {
  const raw = buffer.toString('latin1');
  const chunks = [];
  const streamRe = /stream\r?\n([\s\S]*?)(?:\r?\n)?endstream/g;
  let m;
  while ((m = streamRe.exec(raw))) {
    let content = m[1];
    // Tenta as combinações reais: ASCII85+Flate, só Flate, só ASCII85, cru.
    const tries = [];
    try { tries.push(zlib.inflateSync(ascii85Decode(content), { maxOutputLength: 2 * 1024 * 1024 }).toString('latin1')); } catch {}
    try { tries.push(zlib.inflateSync(Buffer.from(content, 'latin1'), { maxOutputLength: 2 * 1024 * 1024 }).toString('latin1')); } catch {}
    try { tries.push(ascii85Decode(content).toString('latin1')); } catch {}
    tries.push(content);
    content = (tries.find((x) => /\b(Tj|TJ|BT)\b/.test(x)) || content).slice(0, 2 * 1024 * 1024);
    // Operadores em ordem: Td/T* viram quebra de linha no lugar certo, para
    // o parser enxergar campos/linhas como na ficha impressa.
    const tokenRe = /\((?:\\.|[^()\\]){1,800}\)\s*(?:Tj|'|")|<([0-9A-Fa-f\s]{2,1600})>\s*(?:Tj|'|")|\[((?:\((?:\\.|[^()\\])*\)|<[0-9A-Fa-f\s]*>|[^\]]){1,4000})\]\s*TJ|(-?[\d.]+)\s+(-?[\d.]+)\s+(?:Td|TD)\b|\bT\*/g;
    for (const t of content.matchAll(tokenRe)) {
      if (t[0].startsWith('(')) chunks.push(pdfStringDecode(t[0].slice(1, t[0].lastIndexOf(')'))));
      else if (t[1]) {
        const hex = t[1].replace(/\s+/g, '');
        let s = '';
        for (let i = 0; i + 1 < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
        if (s.trim()) chunks.push(s);
      } else if (t[2]) {
        let line = '';
        for (const part of t[2].matchAll(/\((?:\\.|[^()\\])*\)|<([0-9A-Fa-f\s]{2,})>|(-?\d+(?:\.\d+)?)/g)) {
          if (part[0].startsWith('(')) line += pdfStringDecode(part[0].slice(1, -1));
          else if (part[1]) {
            const hex = part[1].replace(/\s+/g, '');
            for (let i = 0; i + 1 < hex.length; i += 2) line += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
          } else if (part[2] && Number(part[2]) < -120) line += ' ';
        }
        if (line.trim()) chunks.push(line);
      } else if (t[4] !== undefined && Number(t[4]) !== 0) chunks.push('\n');
      else if (t[0] === 'T*') chunks.push('\n');
    }
    chunks.push('\n');
  }
  return chunks.reduce((acc, c) => acc + (c === '\n' ? '\n' : (acc && !acc.endsWith('\n') ? ' ' : '') + c), '')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim().slice(0, 60000);
}
const IMPORT_SCHEMA = '{"name":"","species":"","cls":"","subclass":"","level":1,"maxHp":10,"hp":10,"tempHp":0,"heroicInspiration":false,"ac":12,"init":0,"speed":9,"attrs":{"FOR":10,"DES":10,"CON":10,"INT":10,"SAB":10,"CAR":10},"skillsProficient":["Percepção"],"savingThrowsProficient":["DES"],"attack":{"name":"Espada longa","bonus":5,"dice":8,"dmgBonus":3},"attacks":[{"name":"Espada longa","hit":"+5","damage":"1d8+3 Cortante","notes":""}],"spells":[],"spellDetails":[{"name":"Orientação","source":"Iniciado em Magia","prepared":true,"saveAtk":"--","time":"1A","range":"Toque","components":"V,S","duration":"Concentração, até 1 minuto","page":"","notes":""}],"spellcasting":{"class":"","ability":"","saveDc":null,"attackBonus":null},"equipment":[],"inventory":[{"name":"Mochila","qty":1,"weight":5,"notes":"","attuned":false,"magic":false}],"coins":{"cp":0,"sp":0,"ep":0,"gp":15,"pp":0},"gold":15,"defenses":[],"senses":[],"proficiencies":{"armor":[],"weapons":[],"tools":[],"languages":[]},"extraFeatures":[{"level":1,"name":"Habilidade","desc":"o que faz"}],"backgroundName":"","alignment":"","faith":"","gender":"","size":"","background":"","personality":{"traits":"","ideals":"","bonds":"","flaws":""},"allies":"","notes":"","objective":"","appearance":{"age":"","height":"","weight":"","eyes":"","hair":"","skin":"","build":"","marks":""}}';
// Leitura completa pela IA do jogo, na mesma cadeia: Gemini primeiro
// (lê texto e imagem), Groq de reserva (visão em GROQ_VISION_MODEL).
async function groqImportSheet({ text, imageDataUrl }) {
  const configured = aiProviders();
  if (!configured.length) return { ok: false, reason: 'GEMINI_API_KEY/GROQ_API_KEY não configuradas' };
  const system = [
    'IMPORTAR_FICHA_JSON: você lê uma ficha de personagem de D&D 2024 (ex.: D&D Beyond) e extrai TODAS as informações presentes, sem inventar o que não estiver na ficha.',
    'Responda SOMENTE com JSON válido neste formato: ' + IMPORT_SCHEMA,
    'Regras: nomes de classe/perícia em português (Monk=Monge, Druid=Druida, Warlock=Bruxo, Fighter=Guerreiro, Wizard=Mago, Cleric=Clérigo, Rogue=Ladino, Ranger=Patrulheiro, Paladin=Paladino, Barbarian=Bárbaro, Bard=Bardo, Sorcerer=Feiticeiro); atributos FOR/DES/CON/INT/SAB/CAR; deslocamento em metros (30 ft = 9 m); perícias proficientes só com os nomes: ' + Object.keys(ALL_SKILLS).join(', ') + '.',
    'attack é o ataque principal; attacks traz TODOS os ataques/truques de ataque com hit, damage/tipo e notes. extraFeatures: habilidades/características/talentos com nível e descrição curta do que fazem. backgroundName é só o antecedente; background é a história completa/resumo fiel. personality separa traits/ideals/bonds/flaws; allies e notes separados. objective só se constar ou frase coerente. appearance: age/height/weight/eyes/hair/skin/build/marks se constarem.',
    'Inventário completo em inventory: cada item com qty, weight em lb, notes, attuned e magic (itens mágicos sintonizados marcados); equipment é a lista simples dos nomes. Moedas separadas em coins cp/sp/ep/gp/pp e gold igual a coins.gp. savingThrowsProficient só FOR/DES/CON/INT/SAB/CAR. defenses e senses separados. proficiencies separa armor/weapons/tools/languages. spellDetails traz cada magia com source/prepared/saveAtk/time/range/components/duration/page/notes; spells é a lista simples dos nomes. spellcasting traz class/ability/saveDc/attackBonus. tempHp, heroicInspiration, alignment, faith, gender e size se constarem. Campo sem informação fica vazio/zero, nunca invente.',
  ].join('\n');
  const userContent = imageDataUrl
    ? [{ type: 'text', text: 'Leia esta imagem de ficha de personagem e extraia tudo no JSON pedido.' },
       { type: 'image_url', image_url: { url: imageDataUrl } }]
    : `Leia esta ficha de personagem e extraia tudo no JSON pedido:\n\n${String(text || '').slice(0, 30000)}`;
  const failures = [];
  for (const provider of configured) {
    if (Date.now() < provider.cooldownUntil) { failures.push(`${provider.label} no limite (429)`); continue; }
    try {
      let res;
      for (let attempt = 0; attempt < 2; attempt++) {
        const body = { model: imageDataUrl && provider.id === 'groq' ? GROQ_VISION_MODEL : provider.model,
          temperature: 0.2, max_tokens: 3000,
          response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: system }, { role: 'user', content: userContent }] };
        if (provider.reasoning) body.reasoning_effort = 'low';
        res = await fetch(`${provider.base}/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${provider.key}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(Math.max(provider.timeoutMs, 25000)),
        });
        if (res.ok || res.status === 429) break;
        await sleep(600);
      }
      if (!res.ok) {
        if (res.status === 429) provider.cooldownUntil = Date.now() + 60000;
        failures.push(`${provider.label} respondeu ${res.status}`);
        continue;
      }
      const j = await res.json();
      const rawContent = j.choices?.[0]?.message?.content;
      const content = String(Array.isArray(rawContent)
        ? rawContent.map((x) => x.text || '').join('') : rawContent || '');
      const parsed = JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
      const character = sanitizeCharacter({ ...parsed, id: 'c' + uid(4) });
      if (!character) { failures.push(`${provider.label} não conseguiu montar a ficha`); continue; }
      setAiStatus(provider.id, `${provider.label} leu e implementou uma ficha importada`);
      return { ok: true, character, source: provider.id };
    } catch (e) {
      failures.push(e.name === 'TimeoutError' || e.name === 'AbortError'
        ? `${provider.label} demorou demais para ler a ficha` : `falha ao ler a ficha com o ${provider.label}`);
    }
  }
  return { ok: false, reason: failures.join('; ') || 'IA indisponível' };
}
async function readJsonBody(req, limitBytes) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new Error('arquivo grande demais');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.ico': 'image/x-icon' };
const lastVoiceTest = new Map();
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
  if (url.pathname === '/api/import-sheet' && req.method === 'POST') {
    const origin = req.socket.remoteAddress || 'local';
    if (importRateLimited(origin))
      return json(429, { ok: false, error: 'Muitas importações seguidas. Aguarde alguns minutos e tente de novo.' });
    let body;
    try { body = await readJsonBody(req, 9 * 1024 * 1024); }
    catch { return json(413, { ok: false, error: `Arquivo grande demais ou inválido. Limite de ${IMPORT_MAX_FILE_BYTES / 1024 / 1024} MB por ficha.` }); }
    let text = typeof body.text === 'string' ? body.text.slice(0, 60000) : '';
    let imageDataUrl = '';
    if (body.fileDataUrl) {
      const m = String(body.fileDataUrl).match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i);
      if (!m) return json(400, { ok: false, error: 'Arquivo inválido. Envie PDF, imagem (JPG/PNG/WebP) ou texto da ficha.' });
      const mime = m[1].toLowerCase();
      const buffer = Buffer.from(m[2], 'base64');
      if (buffer.length > IMPORT_MAX_FILE_BYTES)
        return json(413, { ok: false, error: `Arquivo grande demais (${(buffer.length / 1024 / 1024).toFixed(1)} MB). Limite de ${IMPORT_MAX_FILE_BYTES / 1024 / 1024} MB.` });
      if (mime === 'application/pdf') {
        text = extractPdfText(buffer);
        if (text.replace(/\s/g, '').length < 40)
          return json(400, { ok: false, error: 'Não achei texto nesse PDF (parece escaneado). Envie uma foto/print da ficha ou cole o texto dela.' });
      } else if (/^image\/(jpeg|png|webp)$/.test(mime)) {
        imageDataUrl = body.fileDataUrl;
      } else if (mime.startsWith('text/')) {
        text = buffer.toString('utf8').slice(0, 60000);
      } else {
        return json(400, { ok: false, error: 'Formato não aceito. Envie PDF, imagem (JPG/PNG/WebP) ou cole o texto da ficha.' });
      }
    }
    if (!text.trim() && !imageDataUrl)
      return json(400, { ok: false, error: 'Envie o PDF/imagem da ficha ou cole o texto dela para a IA ler.' });
    if (imageDataUrl && !GEMINI_KEY && !GROQ_KEY)
      return json(400, { ok: false, error: 'Leitura de imagem precisa da IA ligada (Gemini ou Groq). Cole o texto da ficha ou preencha manualmente na prévia.' });
    const ai = await groqImportSheet({ text, imageDataUrl });
    if (ai.ok) return json(200, { ok: true, source: ai.source || 'groq', character: ai.character,
      note: 'A IA leu a ficha inteira. Confira a prévia, corrija o que quiser e crie sua conta com sua senha.' });
    if (imageDataUrl)
      return json(502, { ok: false, error: `Não consegui ler a imagem agora (${ai.reason}). Tente de novo, envie o PDF ou cole o texto da ficha.` });
    const parsed = parseSheetText(text);
    return json(200, { ok: true, source: 'parser', character: parsed,
      note: `Leitura automática básica (${ai.reason}). Confira e complete a prévia antes de salvar.` });
  }
  if ((url.pathname === '/api/account/sheets' || url.pathname === '/api/account/delete-sheet')
      && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req, 64 * 1024); }
    catch { return json(400, { ok: false, error: 'Pedido inválido.' }); }
    const playerName = String(body.playerName || '').trim().slice(0, 40);
    const origin = req.socket.remoteAddress || 'local';
    if (!playerName) return json(400, { ok: false, error: 'Diga seu nome de jogador.' });
    if (url.pathname === '/api/account/delete-sheet') {
      const out = deleteOwnSheet(playerName, body.password, String(body.characterId || ''),
        body.confirmName, origin);
      return json(out.ok ? 200 : 403, out);
    }
    const check = verifyAccountPassword(playerName, body.password, origin);
    if (!check.ok) return json(403, { ok: false, error: check.error });
    return json(200, { ok: true, playerName, sheets: accountSheetSummaries(playerName) });
  }
  if (url.pathname === '/api/pets') return json(200, { ok: true, pets: petPublicCatalog() });
  if (url.pathname === '/api/characters') {
    // Tela inicial aberta: nenhuma ficha é listada publicamente. As fichas
    // continuam salvas no servidor e só aparecem dentro da sala (anfitrião
    // vê todas no painel; cada jogador, a sua). Login é nome + senha.
    return json(200, { ok: true, characters: [] });
  }
  if (url.pathname === '/health') return json(200, { ok: true, rooms: Object.keys(rooms).length,
    characters: Object.keys(characterLibrary).length, pets: PET_CATALOG.length,
    azure: !!AZURE_KEY, azureVoice: AZURE_VOICE, azureVoiceFemale: AZURE_VOICE_FEMALE,
    azureVoiceMaleNpc: AZURE_VOICE_MALE_NPC, azureRegion: AZURE_REGION,
    gemini: !!GEMINI_KEY, geminiModel: GEMINI_MODEL,
    groq: !!GROQ_KEY, groqModel: GROQ_MODEL, aiProvider: aiPublicStatus().provider, ai: aiPublicStatus(),
    ...imagePublicStatus() });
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
      const sample = 'Eu sou o Mestre. A taverna está cheia e a aventura vai começar. Marta cruza os braços atrás do balcão. [voz:Marta] "Na minha taverna, quem grita sou eu!" Um goblin aponta a lança da porta. [voz:goblin] "Parado! Paga ou morre!"';
      const { buf, provider, voices } = await synthesizeServerVoice(sample, null, room);
      const id = 'test-' + uid(6); audioCache.set(id, buf);
      return json(200, { ok: true, provider, voice: AZURE_VOICE, voices,
        voiceFemale: AZURE_VOICE_FEMALE, voiceMaleNpc: AZURE_VOICE_MALE_NPC, audioUrl: `/api/audio/${id}` });
    } catch (e) { return json(502, { ok: false, provider: 'azure', error: e.message }); }
  }
  if (url.pathname.startsWith('/api/generated-image/')) {
    // Só especificações registradas pelo próprio jogo (cenário/retrato sem
    // oficial): ninguém de fora gasta a cota com prompt arbitrário.
    const key = url.pathname.split('/').pop().replace(/\.jpg$/i, '');
    if (!/^[a-f0-9]{32}$/.test(key) || !generatedImageSpecs.has(key)) {
      res.writeHead(404, { 'cache-control': 'no-store' }); return res.end('sem imagem');
    }
    const image = await generatedImageBytes(key);
    if (!image) { // Cloudflare/Pollinations falharam: cliente fica na arte local
      res.writeHead(503, { 'cache-control': 'no-store' }); return res.end('imagem indisponível');
    }
    res.writeHead(200, { 'content-type': image.type,
      'cache-control': 'public, max-age=86400, immutable',
      'x-image-provider': image.provider });
    return res.end(image.buf);
  }
  if (url.pathname.startsWith('/api/audio/')) {
    const buf = audioCache.get(url.pathname.split('/').pop());
    if (!buf) { res.writeHead(404); return res.end('sem áudio'); }
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'private, max-age=3600' }); return res.end(buf);
  }
  let file; try { file = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1)); }
  catch { res.writeHead(400); return res.end('endereço inválido'); }
  // Artes podem estar soltas em public/ (upload do Gabriel) ou em public/img/:
  // tenta o caminho pedido e o equivalente, para os dois layouts funcionarem.
  const candidates = [file];
  if (file.startsWith('img/')) candidates.push(file.slice(4));
  else if (/^[^/]+\.(svg|jpg|jpeg|png)$/i.test(file)) candidates.push('img/' + file);
  const publicDir = path.join(__dirname, 'public');
  let full = null;
  for (const c of candidates) {
    const p = path.normalize(path.join(publicDir, c));
    if (p.startsWith(publicDir) && fs.existsSync(p) && !fs.statSync(p).isDirectory()) { full = p; break; }
  }
  if (!full) {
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
  client.ip = req.socket.remoteAddress || 'local';
  let closed = false;
  const onClose = () => {
    if (closed) return; closed = true;
    leaveRoom(client, false); // mesma saída do botão, sem duplicar log
    try { socket.destroy(); } catch {}
  };
  socket.on('data', (chunk) => client.feed(chunk, (msg) => handle(client, msg).catch((e) => { console.error(e); client.sendObj({ type: 'error', text: 'Erro interno do servidor.' }); }), onClose));
  socket.on('error', onClose); socket.on('close', onClose);
});
server.listen(PORT, () => console.log(`Mesa de RPG multiplayer em http://localhost:${server.address().port} (Azure: ${AZURE_KEY ? `${AZURE_VOICE} em ${AZURE_REGION}` : 'desligado'}, Mestre IA: ${aiProviders().length ? aiProviders().map((p) => `${p.label} ${p.model}`).join(' → ') + ' → roteirizado' : 'roteirizado (sem GEMINI_API_KEY/GROQ_API_KEY)'}, Imagens: ${CLOUDFLARE_ACCOUNT_ID && CLOUDFLARE_API_TOKEN ? `Cloudflare ${CLOUDFLARE_IMAGE_MODEL}` : 'Pollinations (reserva)'} → arte local)`));
