// Mesa de RPG Multiplayer — servidor Node sem dependências externas.
// HTTP (arquivos do cliente) + WebSocket (sincronização em tempo real) no mesmo processo.
// Chaves (Azure Speech / Groq) SÓ por variáveis de ambiente do servidor.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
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
const AZURE_VOICE = /^[A-Za-z]{2}-[A-Za-z]{2}-[A-Za-z]+Neural$/.test(process.env.AZURE_SPEECH_VOICE || '')
  ? process.env.AZURE_SPEECH_VOICE : 'pt-BR-AntonioNeural'; // opção: pt-BR-FranciscaNeural
// Mestre IA opcional: Groq (plano grátis, sem cartão). Chave só no servidor.
// GROQ_BASE_URL existe para os testes apontarem para um servidor simulado local.
const GROQ_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_BASE = (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
let groqCooldownUntil = 0; // após 429/falha, o roteirizado assume por um tempo
let groqLastError = null;

const uid = (n = 8) => crypto.randomBytes(n).toString('hex');
const roomCode = () => Array.from({ length: 6 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[crypto.randomInt(31)]).join('');
const d = (sides) => (sides === 20 && process.env.FORCE_D20) ? clamp(Number(process.env.FORCE_D20)||10,1,20) : 1 + crypto.randomInt(sides);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------- Personagens iniciais (fichas reais do grupo) ----------
function seedCharacters() {
  return {
    daichi: { id: 'daichi', name: 'Daichi no Ikari', cls: 'Monge', level: 1, hp: 9, maxHp: 9, ac: 14, init: 2,
      attrs: { FOR: 13, DES: 15, CON: 12, INT: 10, SAB: 15, CAR: 10 },
      attack: { name: 'Golpe desarmado', bonus: 4, dice: 6, dmgBonus: 2 }, photo: '/daichi.jpg', ownerId: null,
      objective: 'Poder elemental da terra (Guerreiro dos Elementos)' },
    destruidor: { id: 'destruidor', name: 'O Destruidor de Éons', cls: 'Druida', level: 1, hp: 10, maxHp: 10, ac: 10, init: 0,
      attrs: { FOR: 15, DES: 11, CON: 14, INT: 15, SAB: 11, CAR: 9 },
      attack: { name: 'Raio de fogo', bonus: 2, dice: 10, dmgBonus: 0 }, photo: '/destruidor.jpg', ownerId: null,
      objective: 'Equilíbrio entre caos e ordem' },
    vayl: { id: 'vayl', name: 'Vayl, o levantador de mortos', cls: 'Bruxo', level: 1, hp: 10, maxHp: 10, ac: 12, init: 2,
      attrs: { FOR: 8, DES: 14, CON: 14, INT: 10, SAB: 12, CAR: 16 },
      attack: { name: 'Foice', bonus: 1, dice: 4, dmgBonus: 0 }, photo: '/vayl.jpg', ownerId: null,
      objective: 'Servir a Myrkul' },
  };
}

// Foto própria: data URL de imagem já reduzida pelo cliente; teto protege sala/JSON.
const DEFAULT_PHOTOS = { daichi: '/daichi.jpg', destruidor: '/destruidor.jpg', vayl: '/vayl.jpg' };
function validPhoto(value) {
  return typeof value === 'string' && value.length <= 450000
    && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value) ? value : '';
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
const hitDieFor = (c) => 8; // Monge, Druida e Bruxo usam d8 (genérico também)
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
  c.xp ??= 0; c.speed ??= seed.speed ?? 9; c.subclass ??= seed.subclass ?? '';
  c.skillsProficient ??= [...(seed.skillsProficient || [])];
  c.equipment ??= [...(seed.equipment || [])];
  c.spells ??= [...(seed.spells || [])];
  c.background ??= BACKGROUNDS[c.id] || '';
  c.extraFeatures ??= []; c.choicesTaken ??= [];
  return c;
}
// Cópia com tudo que a ficha/aba Level Up precisam mostrar (derivado, não salvo).
function derivedCharacter(c) {
  ensureCharacter(c);
  const prof = profBonusFor(c.level), info = xpInfo(c);
  const nextLevel = c.level < 10 ? c.level + 1 : null;
  return { ...c, profBonus: prof, xpInfo: info, canLevelUp: info.canLevelUp,
    skills: Object.entries(ALL_SKILLS).map(([name, attr]) => ({
      name, attr, proficient: c.skillsProficient.includes(name),
      bonus: attrMod(c.attrs[attr]) + (c.skillsProficient.includes(name) ? prof : 0) })),
    features: featuresFor(c), resources: resourcesFor(c),
    nextLevelPreview: nextLevel ? {
      level: nextLevel, hpGain: hpGainFor(c), profBonus: profBonusFor(nextLevel),
      features: featuresFor(c, nextLevel).filter((f) => f.level === nextLevel),
      resources: resourcesFor(c, nextLevel), choices: choicesFor(c, nextLevel),
      xpNeeded: XP_THRESHOLDS[nextLevel - 1], canLevelUp: info.canLevelUp, missing: info.missing,
    } : null };
}
const ownedCharacters = (room) => Object.values(room.characters).filter((c) => c.ownerId);
// Mestre concede XP igual para TODOS os jogadores e diz quem pode subir.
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
  log(room, `⭐ XP +${amount} para todos (${reason}). ${parts.join(' · ')}`);
  return `O Mestre concede ${amount} XP para cada jogador (${reason}). ${parts.join('. ')}.`;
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
  'Segredos que o Mestre pode revelar conforme as ações: os goblins têm medo de lobos e de fogo; há uma entrada lateral na dungeon; Rak guarda o medalhão e uma carta com um símbolo de culto (gancho do capítulo 2).',
  'Arco até o nível 10 viajando por Verkalis: cap. 2 o culto do símbolo na estrada e na capital de Mirendel (níveis 3-4), cap. 3 a floresta que adoece em Barim e os anões de Mondor (5-6), cap. 4 portos de Alandor, ilha élfica de Eudoria e a guilda (7-8), cap. 5 o senhor dos mortos desperta entre Notória e o vulcão de Volkrannis (9-10). Cada capítulo fecha com recompensa, XP e escolha dos jogadores.',
].join('\n');
// Resumos próprios das regras D&D 2024 (Livro do Jogador, Livro do Mestre e
// Manual dos Monstros) para o Mestre aplicar com precisão, sem texto protegido.
const DND_2024_KNOWLEDGE = [
  'CDs de teste: 5 muito fácil, 10 fácil, 15 médio, 20 difícil, 25 muito difícil, 30 quase impossível. Teste = d20 + modificador do atributo + bônus de proficiência (se proficiente na perícia/ferramenta). Vantagem: 2d20 fica o maior; desvantagem: o menor; as duas se anulam.',
  'Turno de combate: movimento + 1 ação + 1 ação bônus (se algo permitir) + 1 reação por rodada. Ações comuns: Atacar, Conjurar Magia, Disparada, Desengajar, Esquiva, Ajudar, Esconder, Preparar, Procurar, Usar Objeto. Ataque de oportunidade é reação contra quem sai do alcance. Crítico natural 20: acerta e dobra os dados de dano; 1 natural: erra.',
  'Condições 2024: Amedrontado, Atordoado, Caído, Cego, Contido, Enfeitiçado, Envenenado, Exausto (níveis), Impedido, Inconsciente, Incapacitado, Invisível, Paralisado, Petrificado, Surdo. Caído: ataques corpo a corpo contra têm vantagem, à distância desvantagem; levantar custa metade do movimento.',
  'Descanso curto (1 hora): gastar Dados de Vida para curar; recupera recursos de descanso curto (Pontos de Foco do monge, espaços de pacto do bruxo, Forma Selvagem). Descanso longo (8 horas): PV cheio, metade dos Dados de Vida, espaços e recursos diários de volta.',
  'A 0 PV: inconsciente e testes de morte (d20, 10+ sucesso; 3 sucessos estabiliza, 3 falhas morre; 20 natural levanta com 1 PV; dano sofrido conta falha). Qualquer cura levanta.',
  'XP acumulado por nível: 2=300, 3=900, 4=2.700, 5=6.500, 6=14.000, 7=23.000, 8=34.000, 9=48.000, 10=64.000. Recompensa deve combinar com o risco: moedas, itens úteis e favores; tesouro mágico é raro e marcante nos níveis baixos.',
  'Encontros balanceados: para grupo de nível 1-2, poucos goblins por vez; chefe com lacaios só se o grupo estiver descansado. Ajuste pela mesa: se estiver fácil demais, reforços chegam; se estiver mortal, inimigos fogem, negociam ou capturam em vez de matar.',
  'Monstros (resumo de jogo): Goblin — CA 15, 7 PV, cimitarra +4 (d6+2), arco curto +4 (d6+2), pode Desengajar/Esconder como ação bônus. Lobo — CA 13, 11 PV, mordida +4 (d6+2) e pode derrubar (teste de Força CD 11). Chefe goblin — CA 15, cerca de 30 PV, ataques +5, lidera e foge se ficar sozinho.',
  'Classes do grupo: Monge — Artes Marciais, Defesa sem Armadura (CA 10+DES+SAB), Pontos de Foco no nível 2, subclasse no 3 (Daichi: Guerreiro dos Elementos, golpes com alcance e dano elemental narrado como terra). Druida — magias com Sabedoria, Forma Selvagem no nível 2, círculo no 3. Bruxo — Magia de Pacto (poucos espaços, descanso curto), invocações (Explosão Mística + Agonizante é o ataque principal), patrono no nível 3 (Vayl: Myrkul).',
  'Magias: CD = 8 + proficiência + modificador do atributo de conjuração; ataque de magia = proficiência + modificador. Concentração: ao sofrer dano, teste de Constituição CD 10 ou metade do dano, o maior. Truques não gastam espaço.',
].join('\n');
const BACKGROUNDS = {
  daichi: 'Daichi no Ikari, monge criado por lobos após perder a aldeia e treinado pelo mestre Thuli num templo nas encostas de Mondor; desceu para Mirendel protegendo viajantes e parou em Pedra Alta; busca equilíbrio e só ataca para se defender ou proteger alguém.',
  destruidor: 'O Destruidor de Éons, dragonborn verde de 237 anos e druida do Druida Ancião; veio de Barim porque a mata de Pedra Alta, em Mirendel, está em desequilíbrio e os animais fugiram dos goblins.',
  vayl: 'Vayl, o levantador de mortos, elfo drow e bruxo de Myrkul, vindo de Notória; os mortos sussurraram que goblins roubaram um medalhão de Myrkul do cemitério, e ele veio cobrar.',
};
const NPCS = [
  { id: 'marta', name: 'Marta, a taverneira', place: 'taverna', match: /(marta|taverneira|taverna|garçom|garcom|balcão|balcao)/ },
  { id: 'tomas', name: 'prefeito Tomás', place: 'vila', match: /(tomás|tomas|prefeito)/ },
  { id: 'bruna', name: 'Bruna, a ferreira', place: 'vila', match: /(bruna|ferreira|ferreiro)/ },
  { id: 'elio', name: 'Élio, o caçador', place: 'vila', match: /(élio|elio|caçador|cacador)/ },
  { id: 'rak', name: 'Rak, o chefe goblin', place: 'chefe', match: /(rak|chefe goblin|chefe dos goblins)/ },
  { id: 'pipo', name: 'Pipo, o aprendiz', place: 'interior', match: /(pipo|aprendiz|prisioneiro|refém|refem)/ },
];
const STAGES = [
  { id: 'taverna', title: 'A Taverna do Javali Dourado', place: 'a Taverna do Javali Dourado, em Pedra Alta, no sul de Mirendel',
    goal: 'Descobrir o que os goblins fizeram e decidir como ajudar a vila',
    image: '/cena-taverna.jpg',
    prompt: 'cozy medieval tavern interior at night in a green kingdom village, stone fireplace, wooden tables and benches, golden boar sign, worried villagers, merchant traveler, three adventurers, innkeeper behind counter, warm candlelight',
    desc: ['Lareira acesa e moradores falando baixo sob o brasão do javali dourado. Marta, a taverneira, observa vocês: gente nova em Pedra Alta, bem quando os goblins atacaram. Um mercador de Alandor fala de piratas, mas o medo aqui é goblin.'],
    suggestions: ['Perguntar a Marta sobre os ataques', 'Ouvir as conversas da taverna', 'Pedir comida e observar quem está com medo'] },
  { id: 'vila', title: 'A Vila de Pedra Alta', place: 'a praça de Pedra Alta, vila de pedra nas colinas verdes de Mirendel',
    goal: 'Investigar os ataques, falar com o prefeito e se preparar',
    image: '/cena-vila.jpg',
    prompt: 'small medieval village square at dusk, stone houses, worried villagers, blacksmith forge, dark forest in background',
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
    prompt: 'dark dungeon interior hall, stone pillars, torches, barrels, stolen supplies, a cage with a prisoner, goblin banner',
    desc: ['Pilares de pedra, barris roubados da vila e uma jaula no canto: Pipo, o aprendiz, acena desesperado. Ao fundo, um estandarte goblin marca a sala do chefe.'],
    suggestions: ['Libertar Pipo da jaula', 'Revistar os barris roubados', 'Escutar atrás da porta do chefe'] },
  { id: 'chefe', title: 'O Trono de Rak', place: 'a sala do trono do chefe goblin Rak',
    goal: 'Derrotar ou enganar Rak, recuperar o medalhão e libertar a vila',
    image: '/cena-chefe-goblin.svg',
    prompt: 'goblin chief on a scrap throne in a dungeon hall, wearing a stolen skull medallion, goblin minions, torches',
    desc: ['Rak, o chefe goblin, senta num trono de sucata com o medalhão de Myrkul no peito, cercado de lacaios. Ele sorri com dentes tortos: "Humanos! Vieram pagar pedágio?"'],
    suggestions: ['Negociar com Rak', 'Intimidar Rak e os lacaios', 'Atacar Rak primeiro'] },
  { id: 'retorno', title: 'Heróis de Pedra Alta', place: 'Pedra Alta, em Mirendel, em festa',
    goal: 'Receber a recompensa e decidir o próximo passo da jornada',
    image: '/cena-vila.jpg',
    prompt: 'medieval village celebrating at golden hour, grateful villagers, adventurers returning heroes, tavern feast',
    desc: ['A vila inteira saiu à praça. Bruna abraça Pipo, o prefeito entrega a recompensa e Marta já separou a melhor mesa da taverna. Mas a carta achada com Rak traz um símbolo estranho, parecido com os dos cultistas de Notória...'],
    suggestions: ['Celebrar na taverna', 'Examinar a carta do símbolo estranho', 'Descansar e se preparar para a estrada'] },
];
const newStory = () => ({ version: 2, campaign: 'goblins-pedra-alta', stage: 0, clues: [], discoveries: [],
  flags: {}, actions: 0, encounter: null, discoveredStages: [0], memory: [], sceneImage: null });
function ensureStory(room) {
  // Salas da campanha antiga (sino) migram para a campanha tradicional nova.
  if (!room.story || typeof room.story !== 'object' || room.story.version !== 2) room.story = newStory();
  const story = room.story;
  story.clues ??= []; story.discoveries ??= []; story.flags ??= {}; story.actions ??= 0;
  story.discoveredStages ??= [story.stage || 0]; story.memory ??= [];
  story.stage = clamp(story.stage || 0, 0, STAGES.length - 1);
  if (!story.discoveredStages.includes(story.stage)) story.discoveredStages.push(story.stage);
  room.sceneIdx = story.stage;
  return story;
}
const stageOf = (room) => STAGES[ensureStory(room).stage];
const objectiveOf = (room) => stageOf(room).goal + '.';
function remember(room, fact) {
  const story = ensureStory(room);
  const text = String(fact || '').trim();
  if (text && !story.memory.includes(text)) {
    story.memory.push(text);
    if (story.memory.length > 40) story.memory.shift();
  }
}
function setStage(room, idx) {
  const story = ensureStory(room);
  story.stage = clamp(idx, 0, STAGES.length - 1);
  room.sceneIdx = story.stage;
  if (!story.discoveredStages.includes(story.stage)) story.discoveredStages.push(story.stage);
  remember(room, `O grupo chegou a ${STAGES[story.stage].place}.`);
  return STAGES[story.stage];
}
// Quadro de cena: imagem GERADA pela IA do jogo a partir da descrição da cena
// atual (Pollinations, gratuito por URL), com cache por situação e fallback
// local se o serviço falhar/demorar. Só regenera quando o local/situação muda.
function sceneSituation(room) {
  const story = ensureStory(room);
  if (room.combat) return `combat-${room.combat.kind || 'fight'}`;
  if (story.encounter) return `encounter-${story.encounter}`;
  if (story.stage === 6) return 'celebration';
  if (story.flags.prisonerFree && story.stage === 4) return 'prisoner-free';
  if (story.flags.knowsDungeon && story.stage <= 1) return 'knows-dungeon';
  return 'calm';
}
function sceneImageFor(room) {
  const story = ensureStory(room), stage = stageOf(room);
  const situation = sceneSituation(room);
  const key = `${stage.id}:${situation}`;
  if (story.sceneImage?.key === key && story.sceneImage.url) return story.sceneImage;
  const situationPrompt = {
    calm: '', celebration: 'villagers celebrating grateful heroes',
    'knows-dungeon': 'adventurers planning around a table with a rough map',
    'prisoner-free': 'a freed young prisoner thanking the adventurers',
  }[situation] || (situation.startsWith('combat') ? 'dynamic battle action scene, weapons drawn'
    : situation.startsWith('encounter') ? 'tense standoff, danger approaching' : '');
  const prompt = `${stage.prompt}${situationPrompt ? ', ' + situationPrompt : ''}, photorealistic cinematic fantasy, detailed, dramatic light, no text, no watermark`;
  let seed = 0; for (const ch of key) seed = (seed * 31 + ch.charCodeAt(0)) % 100000;
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1280&height=720&seed=${seed}&nologo=true`;
  story.sceneImage = { key, url, prompt, fallback: stage.image, generatedAt: Date.now() };
  return story.sceneImage;
}
function sceneOf(room) {
  const story = ensureStory(room), s = stageOf(room), img = sceneImageFor(room);
  return { id: s.id, title: s.title, place: s.place, objective: objectiveOf(room), text: s.desc[0],
    description: s.desc[0], suggestions: s.suggestions,
    image: img.url, fallbackImage: img.fallback, imagePrompt: img.prompt, imageKey: img.key,
    map: { image: WORLD.mapImage, world: WORLD.name, region: WORLD.currentRegion,
      regionDesc: WORLD.regions[0].desc, marker: WORLD.marker, current: s.id,
      regions: WORLD.regions.map((r) => ({ id: r.id, name: r.name, desc: r.desc, x: r.x, y: r.y,
        current: !!r.current })),
      locations: STAGES.map((st, i) => ({ id: st.id, name: st.title, stage: i,
        discovered: story.discoveredStages.includes(i), current: i === story.stage })),
      localMap: s.id === 'taverna'
        ? { image: '/mapa-taverna.jpg', title: 'Planta da Taverna do Javali Dourado',
            caption: 'Vista de cima: salão com lareira e mesas, balcão em L com bancos, cozinha e despensa ao fundo, escadas para os quartos. Cada quadrado da grade vale 1,5 m.' }
        : null } };
}
function presentCharacters(room) {
  const ids = room.turnOrder.filter((id) => room.characters[id]?.ownerId
    && Object.values(room.players).some((p) => p.charId === id && p.connected));
  return (ids.length ? ids : room.turnOrder).map((id) => room.characters[id]).filter(Boolean);
}
function openingText(room) {
  const chars = presentCharacters(room);
  const intros = chars.map((c) => BACKGROUNDS[c.id]
    || `${c.name}, ${c.cls} de nível ${c.level}, chegou à vila procurando trabalho de aventureiro.`);
  return [
    `Bem-vindos a Verkalis, e a "${CAMPAIGN_TITLE}", uma aventura clássica de D&D no reino de Mirendel.`,
    intros.join(' '),
    'Vocês se conheceram hoje, na Taverna do Javali Dourado, em Pedra Alta, nas colinas do sul de Mirendel. Goblins atacaram a vila: roubaram suprimentos, levaram o aprendiz do ferreiro e o chefe Rak tomou um medalhão do cemitério.',
    'O objetivo é claro: descobrir onde os goblins se escondem, resgatar o aprendiz, derrotar Rak e voltar para a recompensa. Como fazer isso, vocês decidem.',
    STAGES[0].desc[0],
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
  return entry?.kind === 'player' ? turnQuestion(room, entry.charId) : null;
}
function rollQuestion(room, char) {
  const player = playerNameFor(room, char.id);
  const who = player && player.toLowerCase() !== char.name.toLowerCase() ? `${char.name} (${player})` : char.name;
  return `${who}, você rola o d20 agora?`;
}
function npcFor(room, t) {
  const stage = stageOf(room);
  return NPCS.find((n) => n.match.test(t))
    || NPCS.find((n) => n.place === stage.id)
    || { id: 'morador', name: 'um morador da vila' };
}
// Perguntas e pedidos de explicação: resposta direta, NUNCA rolagem.
function answerQuestion(room, char, t) {
  const story = ensureStory(room), s = stageOf(room);
  if (/(não entendi|nao entendi|explique|explica|quais.*opç|opcoes|opções|o que está acontecendo|o que esta acontecendo|me situe|resuma|descreva|descrição|o que (eu )?vejo)/.test(t))
    return `${char.name}, vocês estão em ${s.place}. ${s.desc[0]} Sugestões, sem limitar vocês: ${s.suggestions.join('; ')}.`;
  if (/(pista|informação|informacao|descobr|aprend|sabemos|o que sabemos)/.test(t)) {
    if (!story.discoveries.length) return `${char.name}, vocês ainda não descobriram nada concreto. Sabem o básico: goblins atacaram Pedra Alta, levaram o aprendiz Pipo e o chefe Rak tem um medalhão roubado. Conversar com Marta, o prefeito ou o caçador pode revelar onde eles se escondem.`;
    return `${char.name}, o que vocês já descobriram: ${story.discoveries.map((x, i) => `${i + 1}. ${x.name} — ${x.detail}`).join(' ')}`;
  }
  if (/(objetivo|missão|missao|precisamos fazer|temos que fazer|recompensa)/.test(t))
    return `O objetivo é concreto: descobrir o esconderijo dos goblins, resgatar o aprendiz Pipo, derrotar o chefe Rak, recuperar o medalhão e voltar para a recompensa de 150 peças de ouro. Agora: ${s.goal}.`;
  if (/(onde (estamos|estou|fica)|que lugar)/.test(t))
    return `Vocês estão em ${s.place}. ${s.desc[0]}`;
  if (/(quem (está|esta|são|sao)|quem veio|grupo)/.test(t)) {
    const names = presentCharacters(room).map((c) => `${c.name} (${c.cls}, nível ${c.level})`).join(', ');
    const npc = npcFor(room, t);
    return `Nesta cena estão: ${names}. Por perto também está ${npc.name}.`;
  }
  if (/(goblin|rak|dungeon|esconderijo)/.test(t))
    return story.flags.knowsDungeon
      ? `Vocês já sabem: os goblins se escondem numa dungeon na floresta, seguindo a trilha depois da vila. O chefe é Rak, vaidoso e perigoso com lacaios por perto.`
      : `Ainda não sabem onde os goblins se escondem. Marta ouve tudo na taverna, o caçador Élio viu rastros e o prefeito oferece 150 peças de ouro pelo resgate. Perguntem, investiguem ou sigam para a floresta.`;
  if (/(verkalis|mirendel|reino|mundo|mapa|barim|alandor|eudoria|mondor|daesir|notória|notoria|volkrannis|braham|unjatran)/.test(t)) {
    const region = WORLD.regions.find((r) => t.includes(r.name.toLowerCase())
      || t.includes(r.id));
    if (region && region.id !== 'mirendel')
      return `${region.name}: ${region.desc} Vocês estão em Pedra Alta, em Mirendel — dá para ver no mapa de Verkalis, na aba Mapa.`;
    return `Vocês estão em Pedra Alta, vila nas colinas do sul de Mirendel, no mundo de Verkalis. Mirendel é o reino verde do centro-sul, de torres azuis e vilas de pedra; ao redor ficam Mondor (anões, sul), Barim (florestas, leste), Alandor (portos), Eudoria (ilha élfica), Daesir e Notória (deserto e cultos, oeste), Volkrannis (vulcão) e o norte gelado de Braham e Unjatran. O mapa completo está na aba Mapa.`;
  }
  if (/(vida|pv|machuc|ferid)/.test(t)) {
    const hp = presentCharacters(room).map((c) => `${c.name} está com ${c.hp} de ${c.maxHp} pontos de vida`).join('; ');
    return `${hp}.`;
  }
  return `${char.name}, o essencial: vocês estão em ${s.place} e o objetivo do momento é ${s.goal.toLowerCase()}. Sugestões: ${s.suggestions.join('; ')}.`;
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
// Interpreta a ação livre com liberdade total. Retorna
// {kind:'answer'|'narrate'|'test'|'combat', ...}. Nada é recusado: ação
// criativa vira teste apropriado, combate ou consequência narrada.
function interpretAction(room, char, rawText) {
  const story = ensureStory(room), s = stageOf(room);
  const t = rawText.toLowerCase().trim();
  story.actions += 1;
  const npc = npcFor(room, t);
  const spoken = (rawText.match(/["“](.+?)["”]/) || [])[1]
    || (rawText.match(/(?:digo|falo|grito|sussurro|pergunto|respondo)\b[^:]{0,40}:\s*(.+)$/i) || [])[1];
  const talksToNpc = NPCS.some((n) => n.match.test(t))
    || /(morador|guarda|goblin|rak|pipo|grupo|todos)/.test(t) && /(digo|falo|grito|sussurro|pergunto|convers|respondo|calma)/.test(t);

  // 1) Pergunta/explicação: nunca rolagem, nunca consome turno.
  if (isQuestion(t) && !/(intimid|ameaç|ameac|agarr|pescoço|pescoco)/.test(t))
    return { kind: 'answer', text: answerQuestion(room, char, t) };

  // 2) Ataque criativo específico (chutar o saco, socar, esfaquear...).
  const creativeAttack = /(chut|soc|murro|joelhada|cabeçada|cabecada|esfaque|apunhal|mord|arranc|quebr.*(nariz|dente|braço|braco|perna))/.test(t)
    && /(goblin|rak|lobo|guarda|inimigo|ele|nele|saco|bolas|nariz|rosto|barriga)/.test(t);
  if (creativeAttack && (/(goblin|rak)/.test(t) || story.stage >= 3))
    return { kind: 'test', test: makeTest('creative-attack', 'Ataque criativo', 13,
      `${char.name} não pensa duas vezes: ${rawText.charAt(0).toLowerCase() + rawText.slice(1)}! O goblin arregala os olhos — tarde demais para fugir do golpe.`, char, { npcId: 'goblin' }) };

  // 3) Querer lutar/matar: combate acontece, sem discussão.
  const wantsFight = /(matar|atacar|lutar|enfrentar|combate|batalha|acabar com|exterminar)/.test(t);
  if (wantsFight && /(lobo|lobos)/.test(t)) {
    story.encounter = null;
    return { kind: 'combat', combatKind: 'wolves',
      lead: `${char.name} decide resolver na força. Vocês seguem os rosnados entre as árvores e os lobos famintos surgem da mata, cercando o grupo!` };
  }
  if (wantsFight && /(rak|chefe)/.test(t)) {
    if (story.stage < 5) setStage(room, 5);
    return { kind: 'combat', combatKind: 'boss', lead: `${char.name} parte para cima de Rak! O chefe goblin levanta do trono de sucata, cimitarra na mão, e os lacaios correm para ajudar.` };
  }
  if (wantsFight && /(goblin|goblins|guarda|guardas|inimigo|inimigos|eles)/.test(t)) {
    story.encounter = null;
    return { kind: 'combat', combatKind: story.stage >= 5 ? 'boss' : 'goblins',
      lead: `${char.name} parte para o ataque! Os goblins gritam, sacam cimitarras tortas e vêm para cima do grupo.` };
  }
  if (wantsFight && talksToNpc)
    return { kind: 'test', test: makeTest('intimidate-npc', 'Intimidação', 14,
      `${char.name} avança sobre ${npc.name} com intenção clara de violência. O lugar inteiro prende a respiração.`, char, { npcId: npc.id, npcName: npc.name }) };

  // 4) Intimidar/ameaçar/agarrar: o Mestre vira o NPC e pede Intimidação.
  if (/(intimid|ameaç|ameac|agarr|pescoço|pescoco|encurral|gritar com|ordenar|exigir|forçar.*(falar|contar)|tirar.*(informação|informacao).*força|na marra)/.test(t))
    return { kind: 'test', test: makeTest('intimidate-npc', 'Intimidação', 13,
      spoken
        ? `${char.name} agarra ${npc.name} e rosna: "${spoken.trim()}". Os olhos de ${npc.name} arregalam — medo, raiva ou os dois disputam a resposta.`
        : `${char.name} agarra ${npc.name} pelo colarinho e exige respostas, bem de perto. O silêncio ao redor fica pesado.`,
      char, { npcId: npc.id, npcName: npc.name }) };

  // Viajar para outro local vem antes de conversar (ex.: "vamos para a vila
  // falar com o prefeito" é viagem; a conversa acontece ao chegar).
  const travelVerbEarly = /(ir|vamos|vou|segu|cheg|entr|avanç|avanc|caminh|and|volt|retorn|part|sair|atravess)/.test(t);
  const travelDestEarly = travelVerbEarly && !/(escond|furtiv|mansinho|silêncio|silencio)/.test(t)
    ? TRAVEL.find((x) => x.match.test(t) && x.stage !== story.stage) : null;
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
  if (/(mentir|engan|blef|disfarç|disfarc|fingir)/.test(t))
    return { kind: 'test', test: makeTest('deceive', 'Enganação', 13,
      `${char.name} inventa uma história convincente para ${npc.name}, sem piscar.`, char, { npcId: npc.id, npcName: npc.name }) };
  if (talksToNpc || /(convers|pergunt|persuad|convenc|negoci|falar com|pedir|oferecer|suborn|pagar)/.test(t)) {
    const skill = /(suborn|pagar|ouro|moeda)/.test(t) ? 'Persuasão' : 'Persuasão';
    return { kind: 'test', test: makeTest('persuade', skill, 12,
      spoken
        ? `${char.name} fala com ${npc.name}: "${spoken.trim()}". ${npc.name} escuta, avaliando vocês.`
        : `${char.name} puxa conversa com ${npc.name}, perguntando sobre os goblins e o que aconteceu na vila.`,
      char, { npcId: npc.id, npcName: npc.name }) };
  }
  if (spoken) {
    return { kind: 'narrate', advance: true,
      text: `${char.name} diz em voz alta: "${spoken.trim()}". Em ${s.place}, as palavras mudam o clima: ${npc.name} e o resto do grupo reagem na hora, e a conversa toma um rumo novo.` };
  }

  // 6) Viajar entre locais: cenas avançam pela história, sem botão.
  const moveVerb = /(ir|vamos|vou|segu|cheg|entr|avanç|avanc|caminh|and|volt|retorn|part|sair|subir|descer|atravess)/.test(t);
  if (moveVerb) {
    const dest = TRAVEL.find((x) => x.match.test(t) && x.stage !== story.stage)
      || (/(dungeon|esconderijo)/.test(t) && story.stage < 3 ? { stage: 3 } : null);
    if (dest) {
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
    if (/(continuar|seguir em frente|avançar|avancar|prosseguir)/.test(t) && story.stage < STAGES.length - 1) {
      setStage(room, story.stage + 1);
      const now = stageOf(room);
      if (now.id === 'floresta' && !story.flags.wolvesResolved) { story.flags.wolvesSeen = true; story.encounter = 'wolves'; }
      if (now.id === 'entrada') story.encounter = 'goblin-guards';
      return { kind: 'narrate', advance: true, text: `O grupo segue em frente e chega a ${now.place}. ${now.desc[0]}` };
    }
  }

  // 7) Encontro aguardando decisão: esconder, acalmar, recuar.
  if (story.encounter === 'wolves') {
    if (/(escond|furtiv|silêncio|silencio|passar sem)/.test(t))
      return { kind: 'test', test: makeTest('sneak-wolves', 'Furtividade', 13, `${char.name} prende a respiração e desliza entre as árvores, tentando passar pelos lobos sem virar jantar.`, char) };
    if (/(acalm|animal|natureza|calma|comida|carne|não viemos|nao viemos)/.test(t))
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

  // 8) Perícias variadas, combinando com a ação escrita.
  const skillRules = [
    [/(escond|furtiv|silêncio|silencio|sombra|mansinho)/, 'sneak', 'Furtividade', 13, 'se mistura às sombras, controlando até a respiração'],
    [/(rastro|pegada|seguir.*(trilha|pegadas)|farejar)/, 'track', 'Sobrevivência', 12, 'se abaixa e lê a lama: pegadas, galhos quebrados e o caminho dos goblins'],
    [/(procur|investig|examin|revist|vasculh|armadilha|pista|procurar)/, 'search', 'Investigação', 12, 'examina o lugar de perto, procurando o que os outros olhos deixaram passar'],
    [/(percep|escut|ouvir|prestar atenção|prestar atencao|observar|vigiar)/, 'perceive', 'Percepção', 12, 'para, escuta e observa cada detalhe ao redor'],
    [/(natureza|animal|planta|floresta|equilíbrio|equilibrio|terra)/, 'nature', 'Natureza', 12, 'lê os sinais vivos do lugar: cheiros, silêncios e o que a terra guarda'],
    [/(magia|feitiço|feitico|conjura|ritual|arcano|detectar magia)/, 'magic', char.cls === 'Bruxo' ? 'Arcanismo' : 'Arcanismo', 13, 'reúne concentração e poder; o ar ao redor ganha cheiro de chuva e ozônio'],
    [/(morto|espírito|espirito|myrkul|religião|religiao|sagrado|cemitério|cemiterio)/, 'religion', 'Religião', 12, 'invoca o que sabe sobre deuses, mortos e ritos antigos'],
    [/(história|historia|lenda|antigo|ruína|ruina)/, 'history', 'História', 12, 'puxa da memória lendas e fatos sobre este lugar'],
    [/(intuição|intuicao|ler.*(pessoa|expressão)|desconfiar|sentir.*mentira)/, 'insight', 'Intuição', 12, 'observa expressões e hesitações, procurando o que não foi dito'],
    [/(escal|subir|pular|salt|correr|empurr|arromb|forçar|forcar|quebr|levantar|nadar)/, 'athletics', 'Atletismo', 13, 'usa o corpo sem hesitar: músculos e coragem contra o obstáculo'],
    [/(equilibr|acrobac|cambalhota|desviar|esquivar)/, 'acrobatics', 'Acrobacia', 12, 'se move com leveza e precisão, quase dançando'],
    [/(roubar|furtar|bolso|fechadura|destrancar|prestidigitação|prestidigitacao|mão leve|mao leve)/, 'sleight', 'Prestidigitação', 13, 'deixa os dedos trabalharem rápido e discretos'],
    [/(cantar|tocar|dançar|dancar|apresentar|performance|contar história|contar historia)/, 'performance', 'Atuação', 12, 'solta a voz e a presença; todo mundo para para olhar'],
    [/(curar|medicina|ferimento|primeiros socorros|estabilizar)/, 'medicine', 'Medicina', 12, 'examina ferimentos e aplica os cuidados certos'],
    [/(acalm.*animal|domar|montar|cavalo|lobo)/, 'animal', 'Lidar com Animais', 12, 'se aproxima devagar, respeitando o animal'],
  ];
  for (const [match, intent, skill, dc, verb] of skillRules) {
    if (match.test(t))
      return { kind: 'test', test: makeTest(intent, skill, dc, `${char.name} ${verb} em ${s.place}.`, char) };
  }

  // 9) Descansar/comer/comprar/preparar: consequência narrada, sem rolagem.
  if (/(descans|acamp|comer|beber|comprar|preparar|tocha|suprimento|dormir)/.test(t))
    return { kind: 'narrate', advance: true, text: `${char.name} aproveita ${s.place} para se preparar: comida, água, equipamento conferido. ${npc.name} comenta que aventureiro preparado volta vivo — e a vila inteira torce por vocês.` };

  // 10) Qualquer outra ação livre: o mundo reage, sem recusar e sem loop.
  const reactions = [
    `${char.name} faz exatamente isso: "${rawText}". Em ${s.place}, a reação é imediata — ${npc.name} arregala os olhos, o grupo se entreolha e a situação muda de um jeito que ninguém previu.`,
    `${char.name} tenta: "${rawText}". Funciona do seu jeito torto e divertido: algo se move, alguém ri nervoso e uma oportunidade nova aparece em ${s.place}.`,
    `Sem hesitar, ${char.name} põe a ideia em prática: "${rawText}". O resultado não é o esperado, mas é real — e agora todos precisam lidar com a consequência.`,
  ];
  return { kind: 'narrate', advance: true, text: reactions[story.actions % reactions.length] };
}

function discoveryForStage(room, char, intent) {
  const story = ensureStory(room);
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
function npcInfoText(room, char, npcName, how) {
  const story = ensureStory(room);
  story.flags.heardRumor = true; story.flags.knowsDungeon = true;
  const discovery = grantDiscovery(room, 'local-dungeon', 'O esconderijo dos goblins',
    'uma dungeon na encosta da floresta, seguindo a trilha depois da vila; o chefe Rak guarda o aprendiz e o medalhão');
  const xp = discovery ? ` ${awardXp(room, 25, 'informação importante')}` : '';
  const lines = {
    intimidate: `${npcName} treme, levanta as mãos e cospe tudo de uma vez: "Tá bom, tá bom! Os goblins se escondem na dungeon da encosta, seguindo a trilha da floresta! O chefe Rak levou o aprendiz e um medalhão do cemitério! Não me machuca!"`,
    persuade: `${npcName} suspira e conta o que sabe: os goblins se escondem numa dungeon na encosta da floresta, seguindo a trilha depois da vila. O chefe Rak levou o aprendiz Pipo e um medalhão roubado do cemitério.`,
    deceive: `${npcName} cai na história e, querendo ajudar, entrega o segredo: a dungeon dos goblins fica na encosta da floresta, seguindo a trilha depois da vila, e o chefe Rak guarda o aprendiz e o medalhão.`,
  };
  return `${lines[how] || lines.persuade}${discovery ? ` ${discoveryText(discovery)}` : ''}${xp}`;
}
// Consequência do teste: sucesso avança de verdade; falha tem custo e saída.
function resolveTest(room, char, pt, roll, total, ok) {
  const story = ensureStory(room), s = stageOf(room);
  const crit = roll === 20 ? ' CRÍTICO! ' : roll === 1 ? ' Um tropeço memorável! ' : ' ';
  const head = `${char.name} rolou ${roll} ${pt.bonus >= 0 ? '+' : '−'} ${Math.abs(pt.bonus)} = ${total}, precisava de ${pt.dc}: ${ok ? 'SUCESSO!' : 'Não foi dessa vez.'}${crit}`;
  let body = '';
  if (ok) {
    switch (pt.intent) {
      case 'intimidate-npc':
        remember(room, `${char.name} intimidou ${pt.npcName || 'um NPC'} e conseguiu informações à força.`);
        body = npcInfoText(room, char, pt.npcName || 'O morador', 'intimidate');
        break;
      case 'persuade':
        remember(room, `${char.name} conversou com ${pt.npcName || 'um NPC'} e ganhou a confiança dele.`);
        body = npcInfoText(room, char, pt.npcName || 'O morador', 'persuade');
        break;
      case 'deceive':
        body = npcInfoText(room, char, pt.npcName || 'O morador', 'deceive');
        break;
      case 'creative-attack': {
        const dmg = d(6) + Math.max(0, attrMod(char.attrs.FOR));
        remember(room, `${char.name} acertou um golpe criativo num goblin (${dmg} de dano) e virou lenda na mesa.`);
        body = `O golpe acerta em cheio! O goblin dobra no meio, olhos esbugalhados, soltando um guincho agudo e largando a arma no chão: ${dmg} de dano e toda a dignidade perdida. Os outros goblins hesitam entre rir e fugir — vocês ganharam a vantagem do momento.`;
        break;
      }
      case 'sneak-wolves':
        story.encounter = null; story.flags.wolvesResolved = true;
        body = `${char.name} guia o grupo entre as árvores, um passo de cada vez. Os lobos farejam o ar onde vocês estavam e voltam a caçar longe dali. A trilha dos goblins continua.`;
        break;
      case 'calm-wolves':
        story.encounter = null; story.flags.wolvesResolved = true;
        body = `Os lobos abaixam as orelhas. O maior cheira a mão de ${char.name} e deita na lama, liberando a trilha. Eles não eram aliados dos goblins: estavam famintos porque os goblins espantaram a caça.`;
        break;
      case 'sneak-guards': case 'distract-guards': {
        story.encounter = null;
        setStage(room, 4);
        body = pt.intent === 'sneak-guards'
          ? `Um a um, vocês deslizam pela lateral e entram na dungeon sem tocar um sininho sequer. ${STAGES[4].desc[0]}`
          : `Os guardas correm para investigar a distração, discutindo quem vai primeiro. Vocês entram na dungeon nas costas deles. ${STAGES[4].desc[0]}`;
        break;
      }
      case 'sneak': {
        body = `${char.name} atravessa ${s.place} sem fazer um som e, do novo ângulo, enxerga o caminho livre para o grupo.`;
        if (story.stage === 3) { setStage(room, 4); body += ` Vocês entram na dungeon. ${STAGES[4].desc[0]}`; }
        else if (story.stage === 4) { setStage(room, 5); body += ` Vocês chegam à sala do chefe. ${STAGES[5].desc[0]}`; }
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
        if (story.stage === 2 && !story.flags.wolvesSeen) {
          story.flags.wolvesSeen = true; story.encounter = 'wolves';
          body += ' Nesse instante, rosnados entre as árvores: lobos famintos cercam o grupo. Lutar, acalmar, se esconder ou recuar — decidam.';
        }
        break;
      }
      case 'athletics': case 'acrobatics': case 'sleight': case 'animal': {
        body = `${char.name} vence o desafio com estilo e abre caminho para o grupo em ${s.place}.`;
        if (story.stage === 3) { setStage(room, 4); body += ` Vocês entram na dungeon. ${STAGES[4].desc[0]}`; }
        break;
      }
      default:
        body = `A ação de ${char.name} funciona: "${pt.action || ''}". A cena muda a favor do grupo em ${s.place}, e ${npcFor(room, '').name} reage na hora ao que aconteceu.`;
    }
  } else {
    const npcName = pt.npcName || 'O morador';
    const fails = {
      'intimidate-npc': `${npcName} grita por ajuda e se solta, tremendo de raiva: "Guardas! Socorro!" A vila inteira olha feio para ${char.name}. Nada de informação assim — mas uma conversa calma, ouro ou outro NPC ainda podem revelar o esconderijo.`,
      persuade: `${npcName} cruza os braços: "Não sei de nada, não." Mas o olhar foge para a floresta — ele sabe, só não confia ainda. Outra abordagem, outra pessoa ou uma ajuda à vila podem destravar a língua dele.`,
      deceive: `${npcName} estreita os olhos: "Essa história tá mal contada..." A mentira não cola, mas ele também não chama os guardas. Tentem a verdade, ouro ou intimidação.`,
      'creative-attack': `O goblin pula para trás no último instante e o golpe acerta o ar! Ele mostra a língua e corre em círculos, rindo — mas agora está de olho em ${char.name}. O próximo golpe pode ser o definitivo.`,
      'sneak-wolves': `Um galho estala e os lobos rosnam, mostrando os dentes. O grupo congela: ainda dá para lutar, acalmar ou recuar, mas passar escondido, agora, não.`,
      'calm-wolves': `Os lobos recuam um passo, famintos demais para confiar. ${char.name} entende: sem comida ou força, eles não vão liberar a trilha.`,
      'sneak-guards': `Um sininho de alarme tilinta e os guardas levantam as cabeças: "Quem tá aí?!" Vocês ainda não foram vistos de verdade, mas a entrada ficou vigiada. Distração ou luta, então.`,
      'distract-guards': `Os guardas olham para a distração, dão de ombros e voltam aos dados. Goblin preguiçoso é difícil de distrair — tentem se esconder ou partir para cima.`,
      search: `O lugar guarda seus segredos por enquanto. Mas ${char.name} nota onde NÃO procurar — outro personagem, ou outro método, pode revelar a informação.`,
      track: `Os rastros se misturam com pegadas de animais e somem na lama. A floresta está difícil hoje: um caçador, magia ou outra trilha podem ajudar.`,
      generic: `Não sai como ${char.name} esperava, e a situação fica mais complicada em ${s.place}. Mas ninguém fica sem saída: o erro mostra o que não funciona, e o grupo pode tentar de outro jeito.`,
    };
    body = fails[pt.intent] || fails.generic;
    remember(room, `${char.name} falhou numa tentativa (${pt.skill}) em ${s.place}; o grupo precisa de outra abordagem.`);
  }
  return `${head}${body}`;
}


// ---------- Salas + persistência simples em JSON ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'rooms.json');
let rooms = {};
try { rooms = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { rooms = {}; }
for (const r of Object.values(rooms)) { ensureStory(r); normalizePhotos(r); for (const c of Object.values(r.characters || {})) ensureCharacter(c); r.clients = new Set(); for (const p of Object.values(r.players)) p.connected = false; }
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
    turnOrder: [], turnIdx: 0, pendingTest: null, combat: null, narration: null, log: [], story: newStory(), clients: new Set() };
  rooms[code] = room; save();
  return room;
}
function publicState(room) {
  const { clients, ...rest } = room;
  rest.characters = Object.fromEntries(Object.entries(room.characters).map(([id, c]) => [id, derivedCharacter(c)]));
  rest.narrationQueue = narrationQueueInfo(room);
  const players = {};
  for (const [id, p] of Object.entries(room.players)) { const { token, ...pub } = p; players[id] = pub; }
  ensureStory(room); return { ...rest, players, scene: sceneOf(room), voice: {
    azure: !!AZURE_KEY, azureVoice: AZURE_VOICE, azureRegion: AZURE_REGION,
    server: !!AZURE_KEY, provider: AZURE_KEY ? 'azure' : 'device' },
    ai: { groq: !!GROQ_KEY, model: GROQ_MODEL, provider: GROQ_KEY ? 'groq' : 'scripted',
      coolingDown: Date.now() < groqCooldownUntil, lastError: groqLastError } };
}
function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  for (const c of room.clients) c.send(data);
}
function broadcastState(room) { broadcast(room, { type: 'state', state: publicState(room) }); save(); }
function log(room, text) { room.log.push({ at: Date.now(), text }); if (room.log.length > 200) room.log.shift(); }

// ---------- Narração sincronizada (Azure Speech, chave só no servidor) ----------

// Narração curta por desenho: teto de caracteres por tipo + pergunta final exata
// ao jogador da vez (o servidor anexa, então nem a IA nem o roteiro esquecem).
const NARRATION_CAPS = { opening: 1250, scene: 700, answer: 550, outcome: 750, test: 650, combat: 500, levelup: 800, xp: 650, dmanswer: 1600 };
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
const speechText = (text) => text.replace(/\bPV\b/g, 'pontos de vida').replace(/\bCA\b/g, 'classe de armadura')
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
async function azureSynthesize(text) {
  const ssml = `<speak version="1.0" xml:lang="pt-BR"><voice name="${AZURE_VOICE}">${xmlEsc(text)}</voice></speak>`;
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
  // Trechos curtos (<=450 caracteres) em paralelo: texto longo não trava a voz.
  const parts = await Promise.all(speechChunks(text).map((chunk) => azureSynthesize(chunk)));
  return { buf: Buffer.concat(parts), provider: 'azure' };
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
  if (q.active) { q.active.skip = true; return true; }
  return false;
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
      let audioUrl = null, provider = null, voiceError = null, durationMs = estimateNarrationMs(text);
      if (AZURE_KEY) {
        // Sintetiza ANTES de anunciar: todos recebem o áudio junto e a duração
        // real (48 kbps) manda na fila, sem corte nem sobreposição.
        try {
          const synth = await synthesizeServerVoice(text);
          audioCache.set(id, synth.buf);
          audioUrl = `/api/audio/${id}`; provider = synth.provider;
          durationMs = clamp(Math.round(synth.buf.length / 6), NARRATION_MIN_MS, 60000); // bytes -> ms a 48 kbps
        } catch (e) {
          console.error('Voz do servidor falhou (voz do aparelho assume):', e.message);
          voiceError = e.message;
        }
      }
      if (item.skip) { item.resolve(null); continue; }
      const startedAt = Date.now() + NARRATION_START_MS; // todos os aparelhos começam juntos
      room.narration = { id, text, kind, paused: false, startedAt, durationMs,
        endsAt: startedAt + durationMs, audioUrl, provider, voiceError,
        queued: q.items.length };
      item.narration = room.narration;
      log(room, `🎙️ Mestre: ${text}`);
      broadcast(room, { type: 'narration', narration: room.narration });
      broadcastState(room);
      await waitNarration(room, item, NARRATION_START_MS + durationMs + 350);
      item.resolve(room.narration);
    } catch (e) {
      console.error('Fila de narração falhou:', e.message);
      item.resolve(null);
    } finally {
      if (q.active === item) q.active = null;
    }
  }
  q.running = false;
}
function narrate(room, text, kind = 'scene', ending = undefined) {
  const cap = NARRATION_CAPS[kind] || 700;
  if (ending === undefined && ['opening', 'scene', 'answer', 'outcome', 'levelup', 'xp'].includes(kind)) ending = turnQuestion(room);
  if (ending === undefined && kind === 'test' && room.pendingTest) ending = rollQuestion(room, room.characters[room.pendingTest.charId]);
  const finalText = ending ? withEnding(text, ending, cap) : shortenNarration(text, cap);
  const q = queueFor(room);
  return new Promise((resolve) => {
    q.items.push({ text: finalText, kind, resolve, skip: false, narration: null });
    processNarrationQueue(room);
  });
}

// ---------- Mestre IA (Groq, opcional) ----------
// O LLM narra e interpreta com autonomia; o motor determinístico acima continua
// dono de dados, PV, CA, iniciativa, combate, pistas e cenas. Sem chave, com
// erro ou no limite (429), o texto roteirizado (fallback) é usado sem travar.
const trunc = (t, n) => { const v = String(t || '').replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n - 1) + '…' : v; };
function groqContext(room, { actor, action, dice, engine } = {}) {
  const story = ensureStory(room), stage = stageOf(room);
  const chars = presentCharacters(room).map((c) =>
    `- ${c.name} (${c.cls} nível ${c.level}, ${c.hp}/${c.maxHp} PV, CA ${c.ac}) objetivo: ${trunc(c.objective, 80)} | background: ${trunc(BACKGROUNDS[c.id] || c.background || 'aventureiro', 200)}`).join('\n');
  const discoveries = story.discoveries.length
    ? story.discoveries.map((x) => `${x.name}: ${trunc(x.detail, 110)}`).join('; ')
    : 'nenhuma ainda';
  const memory = story.memory.slice(-14).join('\n');
  const recent = room.log.slice(-12).map((l) => trunc(l.text, 190)).join('\n');
  return [
    `Campanha: "${CAMPAIGN_TITLE}" no mundo de Verkalis (D&D 2024, nível 1 ao 10; aventura clássica, humor, perigo real e liberdade total).`,
    WORLD_KNOWLEDGE,
    'Detalhes do mundo (arquitetura de Mirendel, povos, clima, rumores de outros reinos) entram em pinceladas curtas, sem alongar a narração.',
    `SCRIPT-BASE (guia, não trilho — você pode improvisar, alterar detalhes e criar desfechos novos):\n${CAMPAIGN_SCRIPT}`,
    `Cena atual: ${stage.title}, em ${stage.place}. ${stage.desc[0]} Objetivo do momento: ${stage.goal}. Encontro pendente: ${story.encounter || 'nenhum'}.`,
    `Informações descobertas: ${discoveries}`,
    `Personagens presentes:\n${chars}`,
    memory ? `Memória da sessão (decisões, NPCs e consequências — reaja a isso, não ignore nem repita):\n${memory}` : '',
    recent ? `Conversa recente da mesa (tom e conteúdo exato dos jogadores):\n${recent}` : '',
    actor ? `Quem agiu agora: ${actor.name}.` : '',
    action ? `Fala/ação escrita pelo jogador: "${trunc(action, 500)}"` : '',
    dice ? `Resultado oficial do dado (motor de regras): ${dice}` : '',
    engine ? `Fatos já decididos pelo motor de regras (não contradiga números/PV/XP): ${trunc(engine, 800)}` : '',
  ].filter(Boolean).join('\n');
}
async function groqNarrate(room, { event, fallback, actor, action, dice, engine, maxTokens = 160, maxChars = 620, brevity = '2 a 3 frases curtas, no máximo 70 palavras', ending = null }) {
  const cap = ending ? maxChars : maxChars;
  const finish = (text) => ending ? withEnding(text, ending, cap) : shortenNarration(text, cap);
  if (!GROQ_KEY || Date.now() < groqCooldownUntil) return finish(fallback);
  try {
    const res = await fetch(`${GROQ_BASE}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${GROQ_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: GROQ_MODEL, temperature: 0.85, reasoning_effort: 'high', max_tokens: Math.max(maxTokens, 700),
        messages: [
          { role: 'system', content: [
            `Você é o Mestre de uma campanha de D&D 2024 em português brasileiro, como uma pessoa de verdade narrando para amigos: conversa natural, humor, improviso e reação ao tom exato de cada jogador. Nada engessado, nada de frase-modelo.`,
            `SEJA BREVE na fala: ${brevity}. Pense fundo, mas narre curto para a voz não travar; detalhe só o que muda agora.`,
            'AUTONOMIA TOTAL dentro do script-base: invente opções, NPCs, reações, reviravoltas e consequências inesperadas; altere detalhes da história conforme as ações. Nunca recuse uma ação livre: se o jogador intimida um NPC, vire o NPC e reaja; se quer lutar, a luta acontece; se faz algo criativo ou engraçado, deixe acontecer com consequência realista e divertida.',
            'NÃO repita contexto, objetivo, background nem descrição já ditos; não reutilize frases ou aberturas do histórico. Varie a primeira frase e traga só consequência ou informação nova.',
            'Regras D&D 2024 (resumos próprios, aplique com precisão):\n' + DND_2024_KNOWLEDGE,
            'O motor determinístico decide dados, PV, CA, XP e combate: nunca invente resultado de dado, dano ou PV além dos fatos recebidos. Não decida pelos jogadores. Perguntas e pedidos de explicação são respondidos direto, sem rolagem.',
            ending
              ? `Escreva só a narração, sem markdown, títulos, listas ou pergunta final: o servidor anexa exatamente esta pergunta ao jogador da vez: "${ending}"`
              : 'Escreva só a narração, sem markdown, títulos ou listas.',
          ].join(' ') },
          { role: 'user', content: `Evento: ${event}\n${groqContext(room, { actor, action, dice, engine })}\nNarre agora, curto e específico a este momento, sem repetir o que já foi dito.` },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      groqLastError = `Groq respondeu ${res.status}`;
      groqCooldownUntil = Date.now() + (res.status === 429 ? 60000 : 20000);
      console.error(`Mestre IA (Groq) indisponível (${res.status}); Mestre roteirizado assume.`);
      return finish(fallback);
    }
    const j = await res.json();
    const text = String(j.choices?.[0]?.message?.content || '')
      .replace(/[*_#>`]/g, '').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) return finish(fallback);
    groqLastError = null;
    return finish(text);
  } catch (e) {
    groqLastError = e.name === 'TimeoutError' ? 'Groq demorou demais' : 'falha de rede com a Groq';
    groqCooldownUntil = Date.now() + 20000;
    console.error('Mestre IA (Groq) falhou; Mestre roteirizado assume:', e.message);
    return finish(fallback);
  }
}


// Decisão autônoma do Mestre IA: ele lê a fala do jogador, pensa como um
// Mestre de verdade e escolhe o que acontece (responder, narrar, pedir o
// teste apropriado ou começar combate). O motor valida e decide os números.
// Sem Groq ou resposta inválida, o interpretador roteirizado assume.
async function groqDecideAction(room, char, text) {
  if (!GROQ_KEY || Date.now() < groqCooldownUntil) return null;
  try {
    const res = await fetch(`${GROQ_BASE}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${GROQ_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: GROQ_MODEL, temperature: 0.85, reasoning_effort: 'high', max_tokens: 900,
        messages: [
          { role: 'system', content: [
            'Você é o Mestre de D&D 2024 com AUTONOMIA TOTAL, como uma pessoa narrando para amigos. DECISÃO: leia a fala/ação do jogador e decida o que acontece agora, seguindo só o script-base da campanha e improvisando o resto.',
            'Nunca recuse ação livre. Exemplos: intimidar/agarrar um NPC = teste de Intimidação e você vira o NPC reagindo; conversar/perguntar = Persuasão ou resposta direta do NPC; mentir = Enganação; esconder = Furtividade; seguir rastros = Sobrevivência; querer matar lobos/goblins = combate; golpe criativo (ex.: chutar o saco de um goblin) = teste de Ataque criativo com humor.',
            'Pergunta ou pedido de explicação (ex.: "não entendi, explique a cena") = mode "answer", NUNCA rolagem. A perícia pedida deve combinar com a ação exata — nada de Percepção genérica para tudo.',
            'CDs D&D 2024: 10 fácil, 15 médio, 20 difícil; ajuste pelo contexto (NPC medroso CD menor, guarda treinado CD maior).',
            'Regras resumidas:\\n' + DND_2024_KNOWLEDGE,
            'Responda SOMENTE com JSON válido, sem markdown, neste formato: {"mode":"answer|narrate|test|combat","skill":"Intimidação","dc":13,"combatKind":"wolves|goblins|boss|guards","moveTo":"taverna|vila|floresta|entrada|interior|chefe|retorno|null","advance":true,"narration":"texto curto e natural em pt-BR, 1 a 3 frases, reagindo ao tom exato do jogador, sem pergunta final"}',
            'mode test: narration é só a tentativa e a reação inicial do NPC/mundo, sem dizer o resultado. mode combat: narration é o início da luta. mode answer/narrate: narration é a resposta/consequência completa. moveTo só se o grupo realmente muda de local.',
          ].join('\n') },
          { role: 'user', content: `${groqContext(room, { actor: char, action: text })}\nDecida agora o que acontece com a ação de ${char.name}.` },
        ],
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      groqLastError = `Groq respondeu ${res.status}`;
      groqCooldownUntil = Date.now() + (res.status === 429 ? 60000 : 20000);
      return null;
    }
    const j = await res.json();
    const raw = String(j.choices?.[0]?.message?.content || '').replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    const narration = String(parsed.narration || '').replace(/[*_#>`]/g, '').trim();
    if (!narration || !['answer', 'narrate', 'test', 'combat'].includes(parsed.mode)) return null;
    groqLastError = null;
    const moveStage = STAGES.findIndex((st) => st.id === parsed.moveTo);
    if (parsed.mode === 'test') {
      const skill = SKILLS[parsed.skill] ? parsed.skill : 'Percepção';
      const dc = clamp(Math.round(Number(parsed.dc) || 13), 8, 20);
      const npc = npcFor(room, text.toLowerCase());
      return { kind: 'test', ai: true, moveStage,
        test: makeTest(skill === 'Intimidação' ? 'intimidate-npc' : skill === 'Persuasão' ? 'persuade'
          : skill === 'Enganação' ? 'deceive' : skill === 'Ataque criativo' ? 'creative-attack' : 'ai-test',
          skill, dc, narration, char, { npcId: npc.id, npcName: npc.name }) };
    }
    if (parsed.mode === 'combat') {
      const kind = ['wolves', 'goblins', 'boss', 'guards'].includes(parsed.combatKind) ? parsed.combatKind : 'goblins';
      return { kind: 'combat', ai: true, combatKind: kind, lead: narration, moveStage };
    }
    return { kind: parsed.mode, ai: true, text: narration, advance: parsed.mode === 'narrate' && parsed.advance !== false, moveStage };
  } catch (e) {
    groqCooldownUntil = Date.now() + 20000;
    console.error('Decisão do Mestre IA falhou; roteirizado assume:', e.message);
    return null;
  }
}
// Resposta do Perguntar ao Mestre nunca corta no meio da frase: se a IA
// parar no meio, mantém só frases completas; se sobrar pouco, usa a reserva.
function completeAnswer(text, fallback) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  if (/[.!?…]["”']?$/.test(clean)) return clean;
  const sentences = splitSentences(clean).filter((x) => /[.!?…]["”']?$/.test(x));
  const joined = sentences.join(' ');
  return joined.length >= 80 ? joined : fallback;
}

// ---------- Pergunta livre ao Mestre (dúvidas de ficha e regras) ----------
// Não consome turno, não pede rolagem: o Mestre explica usando a ficha real
// de quem perguntou. Groq quando ligada; explicações roteirizadas na reserva.
function sheetSummary(c) {
  const dch = derivedCharacter(c);
  return [
    `${c.name}: ${c.cls}${c.subclass ? ` (${c.subclass})` : ''} nível ${c.level}, ${c.hp}/${c.maxHp} PV, CA ${c.ac}, iniciativa ${c.init >= 0 ? '+' : ''}${c.init}, deslocamento ${c.speed} m, bônus de proficiência +${dch.profBonus}, XP ${dch.xpInfo.xp}${dch.xpInfo.nextAt ? ` (faltam ${dch.xpInfo.missing} para o nível ${c.level + 1})` : ''}.`,
    `Atributos: ${Object.entries(c.attrs).map(([k, v]) => `${k} ${v} (${attrMod(v) >= 0 ? '+' : ''}${attrMod(v)})`).join(', ')}.`,
    `Ataque: ${c.attack.name} +${c.attack.bonus}, dano d${c.attack.dice}${c.attack.dmgBonus ? '+' + c.attack.dmgBonus : ''}.`,
    `Perícias com proficiência: ${dch.skills.filter((s) => s.proficient).map((s) => `${s.name} +${s.bonus}`).join(', ') || 'nenhuma'}.`,
    `Habilidades: ${dch.features.map((f) => `${f.name} (nível ${f.level})`).join('; ')}.`,
    dch.resources.length ? `Recursos: ${dch.resources.map((r) => `${r.name}: ${r.value}`).join('; ')}.` : '',
    c.spells?.length ? `Magias: ${c.spells.join('; ')}.` : '',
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
  if (featHit) return `${featHit.name} (nível ${featHit.level}): ${featHit.desc} Na sua ficha, ${c.name}, isso já está ativo${dch.resources.length ? `; seus recursos agora: ${dch.resources.map((r) => `${r.name} ${r.value}`).join(', ')}` : ''}.`;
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
  if (/(pontos de vida|\bpv\b|vida|morrer|morte|cair a 0|zero)/.test(t))
    return `Você está com ${c.hp} de ${c.maxHp} PV, ${c.name}. Ao chegar a 0, você cai inconsciente e faz testes de morte (d20: 10+ sucesso, 3 sucessos estabiliza, 3 falhas morre). Cura de qualquer valor te levanta.`;
  if (/(iniciativa|ordem.*combate|quem age primeiro)/.test(t))
    return `Iniciativa é d20 ${c.init >= 0 ? '+' : ''}${c.init} para você, ${c.name}. Quem tira mais age primeiro, e a ordem se repete a cada rodada.`;
  if (/(xp|experiência|experiencia|subir de nível|subir de nivel|level|upar)/.test(t))
    return info.nextAt === null
      ? `Você está no nível 10, ${c.name}, o auge desta campanha, com ${info.xp} XP.`
      : `Você tem ${info.xp} XP, ${c.name}. Para o nível ${c.level + 1} precisa de ${info.nextAt} XP: ${info.canLevelUp ? 'você JÁ PODE subir na aba Level Up!' : `faltam ${info.missing} XP`}. O Mestre concede XP igual para todos após combates, descobertas e marcos.`;
  if (/(perícia|pericia|teste|rolar|d20)/.test(t)) {
    const skill = dch.skills.find((s) => t.includes(s.name.toLowerCase()));
    if (skill) return `${skill.name}: você rola d20 ${skill.bonus >= 0 ? '+' : ''}${skill.bonus}${skill.proficient ? ' (com proficiência)' : ' (sem proficiência)'}. O Mestre diz a dificuldade (CD) antes da rolagem.`;
    return `Teste é d20 + bônus da perícia/atributo contra uma CD que o Mestre anuncia. Suas melhores perícias: ${[...dch.skills].sort((a, b) => b.bonus - a.bonus).slice(0, 3).map((s) => `${s.name} +${s.bonus}`).join(', ')}.`;
  }
  if (/(atributo|força|forca|destreza|constituição|constituicao|inteligência|inteligencia|sabedoria|carisma)/.test(t))
    return `Seus atributos, ${c.name}: ${Object.entries(c.attrs).map(([k, v]) => `${k} ${v} (${attrMod(v) >= 0 ? '+' : ''}${attrMod(v)})`).join(', ')}. O número entre parênteses é o bônus somado nos testes.`;
  if (/(ficha|habilidade|magia|equipamento|o que eu tenho)/.test(t))
    return `Sua ficha resumida, ${c.name}: ${c.cls} nível ${c.level}, ${c.hp}/${c.maxHp} PV, CA ${c.ac}, ataque ${c.attack.name} +${c.attack.bonus}. Habilidades: ${dch.features.map((f) => f.name).join(', ')}. A ficha completa está na aba Personagens, e você pode editá-la por lá.`;
  return `Boa pergunta, ${c.name}. Pela sua ficha (${c.cls} nível ${c.level}, ${c.hp}/${c.maxHp} PV, CA ${c.ac}), a resposta curta é: use suas habilidades listadas na aba Personagens e, na dúvida de regra, o Mestre decide na hora a favor da história. Pergunte de um jeito mais específico (ex.: "como funciona meu Foco?") que eu explico passo a passo.`;
}
async function groqAsk(room, c, question, fallback) {
  if (!GROQ_KEY || Date.now() < groqCooldownUntil) return fallback;
  try {
    const res = await fetch(`${GROQ_BASE}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${GROQ_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: GROQ_MODEL, temperature: 0.5, reasoning_effort: 'high', max_tokens: 1000,
        messages: [
          { role: 'system', content: [
            'Você é o Mestre de D&D 2024 respondendo uma dúvida de regra/ficha em português brasileiro simples, para ser ouvido em voz alta.',
            'Explique em 3 a 6 frases completas, usando os números reais da ficha de quem perguntou e citando a regra de forma simples (ex.: Livro do Jogador, descanso curto). Diga como usar na prática na mesa e quem implementa na ficha quando for level up (a própria mesa, na aba Level Up). Termine sempre a última frase.',
            'Conhecimento D&D 2024 (resumos próprios):\n' + DND_2024_KNOWLEDGE,
            'Não peça rolagem, não consuma o turno, não invente números fora da ficha. Sem markdown nem listas.',
          ].join(' ') },
          { role: 'user', content: `Ficha de quem perguntou:\n${sheetSummary(c)}\n\nPergunta do jogador: "${trunc(question, 400)}"\nResponda direto e prático.` },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      groqLastError = `Groq respondeu ${res.status}`;
      groqCooldownUntil = Date.now() + (res.status === 429 ? 60000 : 20000);
      return fallback;
    }
    const j = await res.json();
    const text = String(j.choices?.[0]?.message?.content || '').replace(/[*_#>`]/g, '').trim();
    if (!text) return fallback;
    groqLastError = null;
    return completeAnswer(text, fallback);
  } catch {
    groqCooldownUntil = Date.now() + 20000;
    return fallback;
  }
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
    await narrate(room, `Turno de ${mon.name}. Ele avança contra ${target.name} para ${mon.attackName || 'atacar'}! Depois dele, é a vez de ${next.label}.`, 'combat');
    broadcastState(room); await sleep(Math.min(STEP_MS, 450));
    if (!room.combat) break;
    const roll = d(20), total = roll + mon.bonus;
    if (total >= target.ac) {
      const dmg = d(mon.dice) + mon.dmgBonus, before = target.hp;
      target.hp = Math.max(0, target.hp - dmg);
      await narrate(room, `${mon.name} rolou ${roll} + ${mon.bonus} = ${total} contra a CA ${target.ac} de ${target.name}: ACERTOU! Causou ${dmg} de dano. ${target.name} estava com ${before} PV e agora está com ${target.hp} PV.`, 'combat');
    } else {
      await narrate(room, `${mon.name} rolou ${roll} + ${mon.bonus} = ${total} contra a CA ${target.ac} de ${target.name}: ERROU! ${target.name} desvia no último instante.`, 'combat');
    }
    broadcastState(room); await sleep(Math.min(STEP_MS, 450));
    advanceTurn(room); broadcastState(room);
  }
  if (room.combat && room.combat.monsters.every((m) => m.hp <= 0)) {
    const kind = room.combat.kind || 'goblins';
    const baseXp = { wolves: 50, goblins: 50, boss: 250, guards: 40 }[kind] || 50;
    const encounterXp = Math.max(10, Math.round(room.combat.monsters.length * baseXp / Math.max(1, ownedCharacters(room).length)));
    room.combat = null; room.phase = 'playing';
    const story = ensureStory(room);
    story.encounter = null;
    let text = '';
    if (kind === 'wolves') {
      story.flags.wolvesResolved = true;
      text = `O último lobo cai e a floresta silencia. A trilha dos goblins está livre — pegadas e rodas de carroça levam à encosta. Objetivo: ${objectiveOf(room)}`;
      remember(room, 'O grupo venceu os lobos da floresta.');
    } else if (kind === 'boss') {
      story.flags.bossDefeated = true; story.flags.prisonerFree = true;
      setStage(room, 6);
      text = `Rak cai do trono de sucata e os lacaios fogem gritando pela dungeon. Vocês recuperam o medalhão de Myrkul, libertam Pipo e voltam à vila como heróis: recompensa de 150 peças de ouro e festa na taverna! ${STAGES[6].desc[0]}`;
      remember(room, 'Rak foi derrotado, Pipo resgatado e o medalhão recuperado.');
    } else if (kind === 'guards') {
      text = `Os guardas recuam, assustados com aventureiros que brigam com a própria vila. A reputação de vocês sofre um arranhão, mas a história continua: objetivo é ${objectiveOf(room)}`;
    } else {
      story.flags.goblinsDefeated = true;
      if (story.stage === 3) {
        setStage(room, 4);
        text = `Os guardas goblins caem ou fogem, e a porta da dungeon fica livre. Vocês entram. ${STAGES[4].desc[0]}`;
      } else if (story.stage === 4) {
        text = `Os goblins do salão caem ou fogem para a sala do chefe. Pipo, na jaula, grita: "A chave tá com o Rak! Cuidado, ele morde!" Objetivo: ${objectiveOf(room)}`;
      } else {
        text = `Os goblins caem ou fogem, largando armas e suprimentos roubados. Silêncio — e a história continua. Objetivo: ${objectiveOf(room)}`;
      }
      remember(room, 'O grupo venceu goblins em combate.');
    }
    await narrate(room, text, 'scene');
    await narrate(room, awardXp(room, encounterXp, 'vitória no combate'), 'xp');
    broadcastState(room);
  }
}

const MONSTER_KINDS = {
  wolves: { name: 'Lobo faminto', art: '/lobo-sombrio.svg', hp: 11, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'morder', count: (n) => Math.max(2, n) },
  goblins: { name: 'Goblin', art: '/goblin.svg', hp: 7, ac: 15, bonus: 4, dice: 6, dmgBonus: 2, attackName: 'atacar com a cimitarra', count: (n) => Math.max(2, n) },
  boss: { name: 'Rak, chefe goblin', art: '/goblin.svg', hp: 32, ac: 15, bonus: 5, dice: 6, dmgBonus: 3, attackName: 'golpear com a cimitarra', count: () => 1 },
  guards: { name: 'Guarda da vila', art: '/aventureiro.svg', hp: 11, ac: 16, bonus: 3, dice: 6, dmgBonus: 1, attackName: 'atacar com a lança', count: (n) => Math.max(2, n) },
};
function startCombat(room, kind = 'goblins') {
  const players = Object.values(room.characters).filter((c) => c.ownerId);
  const cfg = MONSTER_KINDS[kind] || MONSTER_KINDS.goblins;
  let monsters = Array.from({ length: cfg.count(players.length) }, (_, i) => ({
    id: `${kind}${i + 1}`, name: cfg.count(players.length) > 1 ? `${cfg.name} ${i + 1}` : cfg.name,
    art: cfg.art, hp: cfg.hp, maxHp: cfg.hp, ac: cfg.ac, bonus: cfg.bonus, dice: cfg.dice,
    dmgBonus: cfg.dmgBonus, attackName: cfg.attackName, init: d(20) + 2 }));
  if (kind === 'boss') {
    const lac = MONSTER_KINDS.goblins;
    monsters = monsters.concat([1, 2].map((i) => ({ id: `boss-lacaio${i}`, name: `Goblin lacaio ${i}`,
      art: lac.art, hp: lac.hp, maxHp: lac.hp, ac: lac.ac, bonus: lac.bonus, dice: lac.dice,
      dmgBonus: lac.dmgBonus, attackName: lac.attackName, init: d(20) + 2 })));
  }
  const order = [
    ...players.map((c) => ({ kind: 'player', charId: c.id, label: c.name, init: d(20) + (c.init || 0) })),
    ...monsters.map((m) => ({ kind: 'monster', monsterId: m.id, label: m.name, init: m.init })),
  ].sort((a, b) => b.init - a.init);
  room.combat = { kind, monsters, order, idx: 0 };
  room.phase = 'combat';
  remember(room, `Combate começou contra ${monsters.map((m) => m.name).join(', ')}.`);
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
        photo: validPhoto(n.photo),
        ownerId: null, objective: String(n.objective || '').slice(0, 120) };
    }
    const ch = r.characters[charId];
    if (!ch) return err('Escolha um personagem ou adicione um novo com a ficha.');
    if (ch.ownerId && r.players[ch.ownerId]?.connected) return err(`${ch.name} já está sendo jogado por outra pessoa nesta sala.`);
    if (m.photo) {
      const own = validPhoto(m.photo);
      if (!own) return err('Não consegui usar essa foto. Tente outra imagem (JPG, PNG ou WebP).');
      ch.photo = own; // foto própria do login substitui o retrato padrão, visível para todos
    }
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
      ensureStory(room);
      const opening = openingText(room);
      await narrate(room, await groqNarrate(room, {
        event: 'abertura na taverna: introdução, uma frase de background por personagem presente encaixada na campanha, por que estão juntos, objetivo concreto (goblins, resgate, recompensa) e cena inicial',
        fallback: opening, engine: opening, maxTokens: 420, maxChars: 1250,
        brevity: 'no máximo 6 frases curtas e 170 palavras; uma frase de background por personagem',
        ending: turnQuestion(room) }), 'opening');
      break;
    }
    case 'action': {
      if (room.phase === 'lobby') return err('A campanha ainda não começou. Marquem "Estou pronto".');
      const text = String(m.text || '').trim().slice(0, 500);
      if (!text) return err('Escreva o que seu personagem faz.');
      const ch = room.characters[me.charId];
      // Em combate, ação escrita do jogador da vez também vale (golpe criativo).
      if (room.combat) {
        const entry = room.combat.order[room.combat.idx];
        if (entry.kind !== 'player' || entry.charId !== me.charId)
          return err(`Aguarde: agora é o turno de ${entry.label}. Cada jogador comanda só o próprio personagem.`);
        log(room, `✍️ ${ch.name}: ${text}`);
        const mon = room.combat.monsters.find((x) => x.hp > 0);
        if (!mon) return err('Nenhum inimigo de pé.');
        const roll = d(20), total = roll + ch.attack.bonus;
        const crit = roll === 20;
        broadcast(room, { type: 'dice', dice: { sides: 20, result: roll, label: `${ch.name} — ${text.slice(0, 40)}`, at: Date.now() } });
        const nextEntry = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
        const ending = combatQuestion(room, nextEntry);
        if (crit || total >= mon.ac) {
          const dmg = d(ch.attack.dice) + (crit ? d(ch.attack.dice) : 0) + ch.attack.dmgBonus, before = mon.hp;
          mon.hp = Math.max(0, mon.hp - dmg);
          advanceTurn(room);
          await narrate(room, `${ch.name} faz exatamente isso: "${text}" contra ${mon.name}! Rolou ${roll} + ${ch.attack.bonus} = ${total} contra CA ${mon.ac}: ${crit ? 'CRÍTICO!' : 'ACERTOU!'} ${dmg} de dano (${before} → ${mon.hp} PV)${mon.hp === 0 ? `. ${mon.name} cai!` : '.'}`, 'combat', ending);
        } else {
          advanceTurn(room);
          await narrate(room, `${ch.name} tenta: "${text}" contra ${mon.name}. Rolou ${roll} + ${ch.attack.bonus} = ${total} contra CA ${mon.ac}: ERROU por pouco — o inimigo desvia rindo.`, 'combat', ending);
        }
        broadcastState(room);
        monsterTurns(room);
        break;
      }
      if (currentCharId(room) !== me.charId) return err(`Aguarde: agora é o turno de ${room.characters[currentCharId(room)]?.name}. Cada jogador comanda só o próprio personagem.`);
      if (room.pendingTest) return err('Role o dado do teste pedido antes de outra ação.');
      log(room, `✍️ ${ch.name}: ${text}`);
      // Mestre IA decide com autonomia; roteirizado é a reserva. O roteirizado
      // roda primeiro como reserva, mas se a IA decidir, o estado volta ao
      // ponto anterior para a decisão dela valer sem conflito.
      const storyBefore = structuredClone(ensureStory(room));
      const scripted = interpretAction(room, ch, text);
      const aiDecision = await groqDecideAction(room, ch, text);
      let result = scripted;
      if (aiDecision) {
        room.story = storyBefore;
        ensureStory(room).actions += 1;
        if (aiDecision.moveStage >= 0) setStage(room, aiDecision.moveStage);
        result = aiDecision;
      }
      remember(room, `${ch.name} fez/disse: "${text.slice(0, 160)}"`);
      if (result.kind === 'answer') {
        await narrate(room, result.ai ? result.text : await groqNarrate(room, {
          event: 'pergunta do jogador: responda direto, sem pedir rolagem e sem consumir o turno',
          fallback: result.text, actor: ch, action: text, engine: result.text, maxTokens: 200, maxChars: 700,
          brevity: '2 a 3 frases curtas, no máximo 70 palavras', ending: turnQuestion(room, ch.id) }), 'answer', turnQuestion(room, ch.id));
      } else if (result.kind === 'combat') {
        ensureStory(room).encounter = null;
        const order = startCombat(room, result.combatKind || 'goblins');
        const lead = result.lead || `${ch.name} parte para o ataque!`;
        await narrate(room, `${lead} Iniciativa: ${order.map((o) => `${o.label} (${o.init})`).join(', ')}. Quem age primeiro é ${order[0].label}.`, 'combat', combatQuestion(room, order[0]));
        broadcastState(room);
        monsterTurns(room);
      } else if (result.kind === 'narrate') {
        const ending = result.advance ? nextTurnQuestion(room) : turnQuestion(room, ch.id);
        const narrationText = result.ai ? result.text : await groqNarrate(room, {
          event: 'ação livre do jogador transformada em ação no jogo, com consequência narrada e reação dos NPCs',
          fallback: result.text, actor: ch, action: text, engine: result.text,
          maxTokens: 220, maxChars: 700, ending });
        if (result.advance) advanceTurn(room);
        broadcastState(room);
        await narrate(room, narrationText, 'scene', ending);
        broadcastState(room);
      } else {
        const test = result.test;
        room.pendingTest = { charId: me.charId, action: text, ...test };
        const instruction = `Teste de ${test.skill}: d20 ${test.bonus >= 0 ? '+' : ''}${test.bonus}, precisa de ${test.dc} ou mais.`;
        const lead = result.ai ? test.lead : await groqNarrate(room, {
          event: `ação do jogador que exige teste de ${test.skill}: narre a tentativa e a reação do NPC/mundo, sem dizer o resultado`,
          fallback: test.lead, actor: ch, action: text, engine: test.lead, maxTokens: 180, maxChars: 420,
          brevity: '1 a 2 frases curtas, no máximo 45 palavras' });
        await narrate(room, `${lead} ${instruction}`, 'test', rollQuestion(room, ch));
      }
      break;
    }
    case 'roll_test': {
      const pt = room.pendingTest;
      if (!pt) return err('Nenhum teste pendente.');
      if (pt.charId !== me.charId) return err('Só quem está agindo rola este dado.');
      const roll = d(20), total = roll + pt.bonus, ok = total >= pt.dc;
      room.pendingTest = null;
      broadcast(room, { type: 'dice', dice: { sides: 20, result: roll, label: `${room.characters[pt.charId].name} — ${pt.skill}`, at: Date.now() } });
      // O motor determinístico decide consequência, pista e cena; a IA só narra.
      const actor = room.characters[pt.charId];
      const scripted = resolveTest(room, actor, pt, roll, total, ok);
      advanceTurn(room);
      const text = await groqNarrate(room, {
        event: 'resultado do teste rolado pelo jogador: narre a consequência mantendo números, pista e cena dos fatos',
        fallback: scripted, actor, action: pt.action,
        dice: `d20=${roll}, bônus ${pt.bonus >= 0 ? '+' : ''}${pt.bonus}, total ${total}, CD ${pt.dc}, ${ok ? 'sucesso' : 'falha'}`,
        engine: scripted, maxTokens: 170, maxChars: 750,
        brevity: '2 a 3 frases curtas, no máximo 80 palavras', ending: turnQuestion(room) });
      await narrate(room, text, 'outcome', turnQuestion(room));
      broadcastState(room);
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
      const kindByStage = { 2: 'wolves', 5: 'boss' };
      const order = startCombat(room, kindByStage[ensureStory(room).stage] || 'goblins');
      ensureStory(room).encounter = null;
      await narrate(room, `Combate! Os inimigos avançam. Iniciativa: ${order.map((o) => `${o.label} (${o.init})`).join(', ')}. Quem age primeiro é ${order[0].label}.`, 'combat', combatQuestion(room, order[0]));
      broadcastState(room);
      monsterTurns(room);
      break;
    }
    case 'attack': case 'defend': case 'pass': {
      if (!room.combat) return err('Não há combate agora.');
      const entry = room.combat.order[room.combat.idx];
      if (entry.kind !== 'player' || entry.charId !== me.charId) return err(`Aguarde: agora é o turno de ${entry.label}.`);
      const ch = room.characters[me.charId];
      const nextEntry = room.combat.order[(room.combat.idx + 1) % room.combat.order.length];
      const combatEnding = combatQuestion(room, nextEntry);
      if (m.type === 'attack') {
        const mon = room.combat.monsters.find((x) => x.id === m.targetId && x.hp > 0) || room.combat.monsters.find((x) => x.hp > 0);
        if (!mon) return err('Nenhum inimigo de pé.');
        const roll = d(20), total = roll + ch.attack.bonus;
        broadcast(room, { type: 'dice', dice: { sides: 20, result: roll, label: `${ch.name} ataca ${mon.name}`, at: Date.now() } });
        if (total >= mon.ac) {
          const dmg = d(ch.attack.dice) + ch.attack.dmgBonus, before = mon.hp;
          mon.hp = Math.max(0, mon.hp - dmg);
          advanceTurn(room);
          await narrate(room, `${ch.name} usa ${ch.attack.name} contra ${mon.name}: rolou ${roll} + ${ch.attack.bonus} = ${total} contra CA ${mon.ac}: ACERTOU! ${dmg} de dano (${before} → ${mon.hp} PV)${mon.hp === 0 ? `. ${mon.name} cai!` : '.'}`, 'combat', combatEnding);
        } else { advanceTurn(room); await narrate(room, `${ch.name} usa ${ch.attack.name} contra ${mon.name}: rolou ${roll} + ${ch.attack.bonus} = ${total} contra CA ${mon.ac}: ERROU.`, 'combat', combatEnding); }
      } else if (m.type === 'defend') { advanceTurn(room); await narrate(room, `${ch.name} se defende, atento ao próximo golpe.`, 'combat', combatEnding); }
      else { advanceTurn(room); await narrate(room, `${ch.name} passa o turno, observando o campo de batalha.`, 'combat', combatEnding); }
      broadcastState(room);
      monsterTurns(room);
      break;
    }
    case 'set_photo': {
      const ch = room.characters[me.charId];
      if (!ch || (m.characterId && m.characterId !== me.charId)) return err('Você só pode trocar a foto do seu próprio personagem.');
      if (m.photo === '' || m.photo === null) {
        ch.photo = DEFAULT_PHOTOS[ch.id] || '';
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
        Object.assign(room, { phase: 'lobby', sceneIdx: 0, turnIdx: 0, pendingTest: null, combat: null, narration: null, log: [], story: newStory(), lastDmAnswer: null });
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
      const choice = choices.find((x) => x.id === m.choiceId) || choices.find((x) => x.recommended) || choices[0] || null;
      const before = { level: ch.level, hp: ch.hp, maxHp: ch.maxHp, prof: profBonusFor(ch.level) };
      const gain = hpGainFor(ch);
      ch.level = nextLevel; ch.maxHp += gain; ch.hp += gain;
      if (choice) {
        const fx = choice.effects || {};
        if (fx.attrs) for (const [k, v] of Object.entries(fx.attrs)) ch.attrs[k] = clamp(ch.attrs[k] + v, 3, 24);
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
      const newFeatures = featuresFor(ch, nextLevel).filter((f) => f.level === nextLevel);
      const after = xpInfo(ch);
      const text = `${ch.name} subiu para o nível ${nextLevel}! PV ${before.hp}/${before.maxHp} → ${ch.hp}/${ch.maxHp} (+${gain}), proficiência +${before.prof} → +${prof}.`
        + (choice ? ` Escolha: ${choice.name}.` : '')
        + (newFeatures.length ? ` Habilidades novas: ${newFeatures.map((f) => `${f.name} — ${f.desc}`).join(' ')}` : '')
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
      const fallback = scriptedRulesAnswer(room, ch, question);
      const answer = completeAnswer(await groqAsk(room, ch, question, fallback), fallback);
      room.lastDmAnswer = { playerName: me.name, charName: ch.name, question, answer, at: Date.now() };
      log(room, `❓ ${me.name} (${ch.name}) pergunta ao Mestre: ${question}`);
      log(room, `🎓 Mestre responde: ${answer}`);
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
    case 'grant_xp': {
      if (!isHost) return err('Só o anfitrião concede XP manualmente (o Mestre concede sozinho após combates, descobertas e marcos).');
      const amount = clamp(Math.round(Number(m.amount) || 0), 1, 10000);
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
      ch.subclass = typeof f.subclass === 'string' ? f.subclass.trim().slice(0, 60) : ch.subclass;
      ch.maxHp = num(f.maxHp, ch.maxHp, 1, 300);
      ch.hp = clamp(num(f.hp, ch.hp, 0, 300), 0, ch.maxHp);
      ch.ac = num(f.ac, ch.ac, 5, 30);
      ch.init = num(f.init, ch.init, -5, 15);
      ch.speed = num(f.speed, ch.speed, 0, 30);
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
      ch.equipment = lines(f.equipment, ch.equipment);
      ch.spells = lines(f.spells, ch.spells);
      ch.background = typeof f.background === 'string' ? f.background.trim().slice(0, 1200) : ch.background;
      ch.objective = typeof f.objective === 'string' ? f.objective.trim().slice(0, 160) : ch.objective;
      log(room, `📝 ${me.name} atualizou a ficha de ${ch.name} (${ch.hp}/${ch.maxHp} PV, CA ${ch.ac}).`);
      broadcastState(room); // sincronizado para todos; combate/motor usam os valores novos
      break;
    }
    default: err('Comando desconhecido.');
  }
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.ico': 'image/x-icon' };
const lastVoiceTest = new Map();
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
  if (url.pathname === '/health') return json(200, { ok: true, rooms: Object.keys(rooms).length,
    azure: !!AZURE_KEY, azureVoice: AZURE_VOICE, azureRegion: AZURE_REGION,
    groq: !!GROQ_KEY, groqModel: GROQ_MODEL, aiProvider: GROQ_KEY ? 'groq' : 'scripted' });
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
      const { buf, provider } = await synthesizeServerVoice('Eu sou o Mestre. A taverna está cheia, os goblins atacaram a vila, e a aventura vai começar.');
      const id = 'test-' + uid(6); audioCache.set(id, buf);
      return json(200, { ok: true, provider, voice: AZURE_VOICE, audioUrl: `/api/audio/${id}` });
    } catch (e) { return json(502, { ok: false, provider: 'azure', error: e.message }); }
  }
  if (url.pathname.startsWith('/api/audio/')) {
    const buf = audioCache.get(url.pathname.split('/').pop());
    if (!buf) { res.writeHead(404); return res.end('sem áudio'); }
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'private, max-age=3600' }); return res.end(buf);
  }
  const file = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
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
server.listen(PORT, () => console.log(`Mesa de RPG multiplayer em http://localhost:${server.address().port} (Azure: ${AZURE_KEY ? `${AZURE_VOICE} em ${AZURE_REGION}` : 'desligado'}, Mestre IA: ${GROQ_KEY ? `Groq ${GROQ_MODEL}` : 'roteirizado (sem GROQ_API_KEY)'})`));
