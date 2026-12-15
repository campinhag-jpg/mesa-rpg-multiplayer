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

// ---------- Mestre roteirizado com história e estado (sem nenhuma chave) ----------
// A IA/voz só narra; quem decide progresso, pistas e cenas é este motor.
const BACKGROUNDS = {
  daichi: 'Daichi no Ikari, monge criado por lobos após perder a aldeia e treinado nas montanhas pelo mestre Thuli; busca equilíbrio e só ataca para se defender ou proteger alguém.',
  destruidor: 'O Destruidor de Éons, dragonborn verde de 237 anos e druida do Druida Ancião; protege o equilíbrio entre caos, ordem e todos os seres vivos.',
  vayl: 'Vayl, o levantador de mortos, elfo drow e bruxo de Myrkul; ouve os mortos sussurrando nomes que não deviam conhecer.',
};
const STAGES = [
  { id: 'clareira', title: 'O Sino que Não Devia Tocar', place: 'a clareira diante da torre em ruínas',
    goal: 'Descobrir quem tocou o sino',
    desc: [
      'Névoa cobre a clareira. A torre torta se ergue contra a lua, pegadas claras cruzam a lama e um corvo enorme observa vocês sem piscar.',
      'Lápides sem nome inclinam-se entre as árvores. O sino ainda vibra nas pedras, embora não haja vento.',
    ] },
  { id: 'entrada', title: 'A Porta dos Nomes', place: 'a entrada da torre, diante da Porta dos Nomes',
    goal: 'Descobrir quem tocou o sino e abrir caminho para a torre',
    desc: [
      'A porta negra não tem fechadura. Centenas de nomes estão gravados nela — os três últimos, ainda frescos, são os de vocês.',
      'O corvo grasna: "Ele já sabe os nomes de vocês." Cinza escorre pela soleira.',
    ] },
  { id: 'interior', title: 'O Interior da Torre', place: 'o salão interior da torre',
    goal: 'Subir até o sino e descobrir a verdade',
    desc: [
      'Uma escada de pedra sobe em espiral. No chão, um círculo de cinza cerca pegadas pequenas demais; uma vela ainda fumega.',
      'Retratos de sineiros têm os rostos riscados. Lá de cima vem um arrastar lento, depois silêncio.',
    ] },
  { id: 'sino', title: 'A Câmara do Sino', place: 'a câmara do sino, no alto da torre',
    goal: 'Impedir o terceiro toque do sino',
    desc: [
      'O sino de bronze está coberto de nomes. Atrás dele, uma sombra alta ergue um martelo de osso: o Sineiro.',
      'Os nomes gravados sussurram juntos. Se o sino tocar de novo, os mortos chamarão os vivos pelo nome.',
    ] },
  { id: 'desfecho', title: 'O Amanhecer', place: 'a clareira, sob a primeira luz do dia',
    goal: 'Respirar. Vocês impediram o terceiro toque',
    desc: [
      'A névoa se desfaz, o corvo vai embora e a floresta volta aos sons comuns. A torre é só uma ruína — e o sino, só um sino.',
    ] },
];
const CLUES = [
  { id: 'pegadas-cinza', name: 'Pegadas de cinza', detail: 'não afundam na lama, como se quem passou não tivesse peso' },
  { id: 'nome-riscado', name: 'O nome riscado na porta', detail: '"Irmão Sino", o sineiro dado como morto há cinquenta anos' },
  { id: 'corda-cortada', name: 'A corda cortada por dentro', detail: 'foi cortada rente ao teto, com cera fresca no chão da câmara' },
];
const newStory = () => ({ stage: 0, clues: [], flags: {}, actions: 0, encounter: null });
function ensureStory(room) {
  if (!room.story || typeof room.story !== 'object') {
    room.story = newStory();
    room.story.stage = clamp(room.sceneIdx || 0, 0, STAGES.length - 1);
  }
  room.story.clues ??= []; room.story.flags ??= {}; room.story.actions ??= 0;
  room.sceneIdx = room.story.stage;
  return room.story;
}
const stageOf = (room) => STAGES[ensureStory(room).stage];
const objectiveOf = (room) => `${stageOf(room).goal} — pistas ${ensureStory(room).clues.length} de 3.`;
function sceneOf(room) {
  const s = stageOf(room);
  return { title: s.title, objective: objectiveOf(room), text: s.desc[0] };
}
function presentCharacters(room) {
  const ids = room.turnOrder.filter((id) => room.characters[id]?.ownerId
    && Object.values(room.players).some((p) => p.charId === id && p.connected));
  return (ids.length ? ids : room.turnOrder).map((id) => room.characters[id]).filter(Boolean);
}
function openingText(room) {
  const chars = presentCharacters(room);
  const intros = chars.map((c) => BACKGROUNDS[c.id]
    || `${c.name}, ${c.cls} de nível ${c.level}${c.objective ? `, em busca de ${c.objective}` : ''}.`);
  return [
    'Bem-vindos a "O Sino que Não Devia Tocar".',
    intros.join(' '),
    'À meia-noite, cada um ouviu o sino da torre abandonada. Seguindo sinais diferentes, vocês se encontraram na mesma clareira — e seus nomes já estavam gravados na porta.',
    'O objetivo é descobrir quem tocou o sino e impedir o terceiro toque antes do amanhecer. Dois toques já soaram.',
    STAGES[0].desc[0],
  ].join(' ');
}
const attrBonus = (char, attr) => Math.floor(((char.attrs[attr] ?? 10) - 10) / 2) + 2;
const SKILLS = {
  'Percepção': 'SAB', 'Investigação': 'INT', 'Furtividade': 'DES', 'Persuasão': 'CAR',
  'Intimidação': 'CAR', 'Atletismo': 'FOR', 'Arcanismo': 'INT', 'Religião': 'INT',
  'Sobrevivência': 'SAB', 'Acrobacia': 'DES',
};
function makeTest(intent, skill, dc, lead, char) {
  return { intent, skill, bonus: attrBonus(char, SKILLS[skill]), dc, lead };
}
function grantClue(room, stageIdx) {
  const story = ensureStory(room);
  const clue = CLUES[stageIdx];
  if (!clue || story.clues.includes(clue.id)) return null;
  story.clues.push(clue.id);
  return clue;
}
const clueText = (room, clue) => `Pista encontrada (${ensureStory(room).clues.length} de 3): ${clue.name} — ${clue.detail}.`;
// Cena concluída avança sozinha, com narração de transição (botão é só atalho).
function autoAdvanceScene(room) {
  const story = ensureStory(room);
  if (story.stage === 1 && story.clues.includes('nome-riscado') && story.flags.wolvesResolved && !story.encounter) {
    story.stage = 2; room.sceneIdx = 2;
    return ` A Porta dos Nomes se abre sozinha. Cena concluída: vocês entram na torre. ${STAGES[2].desc[0]}`;
  }
  if (story.stage === 2 && story.clues.includes('corda-cortada')) {
    story.stage = 3; room.sceneIdx = 3;
    return ` Cena concluída: vocês sobem a escada em espiral. ${STAGES[3].desc[0]}`;
  }
  return '';
}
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
// Respostas diretas a perguntas — sem rolagem, sem consumir o turno.
function answerQuestion(room, char, t) {
  const story = ensureStory(room), s = stageOf(room);
  if (/(pista|descobr|aprend|sabemos|sabem)/.test(t)) {
    if (!story.clues.length) return `${char.name}, ainda são 0 de 3 pistas. Vocês sabem que o sino tocou duas vezes e que seus nomes estão na porta; procurar pegadas ou examinar a torre pode revelar a primeira.`;
    const list = story.clues.map((id, i) => `${i + 1}. ${CLUES.find((c) => c.id === id).name} — ${CLUES.find((c) => c.id === id).detail}`).join(' ');
    return `${char.name}, vocês têm ${story.clues.length} de 3 pistas: ${list}`;
  }
  if (/(objetivo|missão|missao|precisamos fazer|temos que fazer)/.test(t))
    return `O objetivo é: ${objectiveOf(room)}`;
  if (/(onde (estamos|estou|fica)|que lugar)/.test(t))
    return `Vocês estão em ${s.place}.`;
  if (/(quem (está|esta|são|sao)|quem veio|grupo)/.test(t)) {
    const names = presentCharacters(room).map((c) => `${c.name} (${c.cls}, nível ${c.level})`).join(', ');
    return `Nesta cena estão: ${names}.`;
  }
  if (/(sino|torre|sineiro)/.test(t))
    return `A torre está abandonada há cinquenta anos e o sino já tocou duas vezes. Vocês têm ${story.clues.length} de 3 pistas.`;
  if (/(vida|pv|machuc|ferid)/.test(t)) {
    const hp = presentCharacters(room).map((c) => `${c.name} está com ${c.hp} de ${c.maxHp} pontos de vida`).join('; ');
    return `${hp}.`;
  }
  return `${char.name}, o essencial é: o sino tocou duas vezes e faltam ${3 - story.clues.length} pista${3 - story.clues.length === 1 ? '' : 's'}.`;
}
const isQuestion = (t) => /\?\s*$/.test(t)
  || /^(quais|qual|onde|quem|quando|como|por ?que|quantas?|o que (é|e|são|sao|temos|sabemos|significa))\b/.test(t)
  || /(me (diga|diz|conte|conta|liste|responda)|quero saber|gostaria de saber)/.test(t);

// Interpreta a ação livre. Retorna {kind:'answer'|'narrate'|'test'|'combat', ...}.
function interpretAction(room, char, rawText) {
  const story = ensureStory(room), s = stageOf(room);
  const t = rawText.toLowerCase().trim();
  story.actions += 1;

  const spoken = (rawText.match(/["“](.+?)["”]/) || [])[1]
    || (rawText.match(/(?:digo|falo|grito|sussurro|pergunto|respondo)\b[^:]{0,40}:\s*(.+)$/i) || [])[1];
  const talksToNpc = /(corvo|porta|mortos|sineiro|lobos?|sombra|voz)/.test(t)
    && /(digo|falo|grito|sussurro|pergunto|convers|respondo|calma)/.test(t);
  if (spoken && !talksToNpc && !story.encounter) {
    return { kind: 'narrate', advance: true, text: `${char.name} diz em voz alta: "${spoken.trim()}". As palavras ecoam em ${s.place} e mudam o clima do grupo: todos olham para ${char.name}, esperando o próximo passo — e, lá fora, o corvo inclina a cabeça, como se também tivesse entendido.` };
  }
  if (isQuestion(t) && !talksToNpc) return { kind: 'answer', text: answerQuestion(room, char, t) };

  // Encontro com os lobos aguardando decisão (briefing antes do combate).
  if (story.encounter === 'wolves') {
    if (/(lut|atac|enfrent|combate|batalh|espada|foice|golpe)/.test(t)) return { kind: 'combat' };
    if (/(escond|furtiv|silêncio|silencio|sombra|passar sem)/.test(t))
      return { kind: 'test', test: makeTest('sneak-wolves', 'Furtividade', 13, `${char.name} prende a respiração e desliza pela sombra da torre, tentando passar pelos lobos sombrios sem virar o jantar deles.`, char) };
    if (/(convers|acalm|animal|lobo|natureza|terra|equilíbrio|equilibrio|calma|não viemos|nao viemos)/.test(t))
      return { kind: 'test', test: makeTest('calm-wolves', 'Sobrevivência', 12, spoken ? `${char.name} abaixa o corpo, mostra as mãos vazias e diz aos lobos: "${spoken.trim()}". As palavras viram ação: os lobos param de rosnar para escutar.` : `${char.name} abaixa o corpo, mostra as mãos vazias e fala baixo com os lobos, do jeito que se fala com quem já foi família.`, char) };
    if (/(fug|recuar|voltar|correr)/.test(t)) {
      story.encounter = null; story.stage = 0;
      return { kind: 'narrate', advance: true, text: `Vocês recuam devagar, sem dar as costas aos lobos, até a névoa da clareira engolir os olhos amarelos. ${STAGES[0].desc[1]} Os lobos ainda guardam a entrada.` };
    }
    return { kind: 'narrate', text: `${char.name}, os lobos sombrios continuam circulando vocês, rosnando baixo. Decidam: lutar, passar escondido, acalmá-los ou recuar.` };
  }

  // Descrever/observar o cenário: descrição rica, sem rolagem.
  if (/(descrev|descrição|descricao|olhar ao redor|olho ao redor|observar o (cenário|cenario|local|ambiente)|o que (eu )?vejo|examinar o (cenário|cenario))/.test(t)) {
    const extra = [
      'Um detalhe chama atenção: todas as sombras daqui apontam para a torre, mesmo as que deviam apontar para longe dela.',
      'O corvo inclina a cabeça, interessado, como quem espera vocês perceberem alguma coisa.',
      'Ao longe, um galho estala — e depois nada. A floresta está ouvindo.',
    ][story.actions % 3];
    return { kind: 'narrate', text: `${char.name} para e observa com calma. ${s.desc[story.actions % s.desc.length]} ${extra}` };
  }

  // Movimento entre cenas.
  const wantsTower = /(torre|porta|entrada)/.test(t) && /(ir|vamos|vou|seguir|aproxim|chegar|entrar|abrir|avanç|avanc|caminh|andar)/.test(t);
  if (story.stage === 0 && wantsTower) {
    story.stage = 1;
    return { kind: 'narrate', advance: true, text: `${char.name} conduz o grupo pela lama fria, seguindo as pegadas claras até a base da torre. A névoa fica para trás como uma cortina. ${STAGES[1].desc[0]}` };
  }
  if (story.stage === 1 && /(entrar|abrir|empurr|arromb|forçar|forcar)/.test(t)) {
    if (!story.flags.wolvesResolved && !story.flags.wolvesSeen) {
      story.flags.wolvesSeen = true; story.encounter = 'wolves';
      return { kind: 'narrate', text: `Antes que ${char.name} toque a porta, olhos amarelos se acendem na névoa: lobos sombrios, grandes demais, com cinza no pelo, cercando o grupo em silêncio. Eles não atacam ainda — esperam. Lutar, passar escondido, acalmá-los ou recuar.` };
    }
    if (/(arromb|forçar|forcar|empurr|chut)/.test(t))
      return { kind: 'test', test: makeTest('force-door', 'Atletismo', 14, `${char.name} firma os pés na lama e joga o ombro contra a Porta dos Nomes, que range como se reclamasse.`, char) };
    return { kind: 'narrate', text: `${char.name} encosta a mão na madeira negra. A porta não tem fechadura nem maçaneta: ela abre para quem entende os nomes gravados — ou para quem a força, a convence ou a engana.` };
  }
  if (story.stage === 2 && /(subir|escada|sino|alto|topo)/.test(t)) {
    story.stage = 3;
    return { kind: 'narrate', advance: true, text: `${char.name} sobe a escada em espiral, degrau a degrau, com o grupo logo atrás. O ar fica mais frio a cada volta, e os sussurros ganham palavras. ${STAGES[3].desc[0]}` };
  }
  if (/(voltar|recuar|clareira)/.test(t) && story.stage > 0 && story.stage < 3) {
    story.stage -= 1;
    return { kind: 'narrate', advance: true, text: `Vocês voltam com cuidado até ${stageOf(room).place}. ${stageOf(room).desc[story.actions % stageOf(room).desc.length]}` };
  }

  // Ações com teste, específicas por intenção.
  if (/(escond|furtiv|silêncio|silencio|sombra)/.test(t))
    return { kind: 'test', test: makeTest('sneak', 'Furtividade', 13, `${char.name} se mistura às sombras de ${s.place}, controlando até a respiração.`, char) };
  if (/(procur|investig|examin|pista|rastro|pegada|revist|vasculh|ler os nomes|nomes gravados)/.test(t))
    return { kind: 'test', test: makeTest('search', 'Investigação', 12, `${char.name} se abaixa e examina ${s.place} de perto, procurando o que os outros olhos deixaram passar.`, char) };
  if (/(percep|escut|ouvir|prestar atenção|prestar atencao|sentir)/.test(t))
    return { kind: 'test', test: makeTest('perceive', 'Percepção', 12, `${char.name} fecha os olhos por um instante e escuta a floresta: sino, névoa, mortos e tudo o que se move entre eles.`, char) };
  if (/(convers|convenc|persuad|negoci|falar com|corvo|porta|mortos|sineiro)/.test(t) || talksToNpc)
    return { kind: 'test', test: makeTest('talk', char.id === 'vayl' ? 'Religião' : 'Persuasão', 13, spoken
      ? `${char.name} transforma as palavras em ação e diz: "${spoken.trim()}". O silêncio que responde é pesado — algo ouviu, e está decidindo o que fazer com isso.`
      : `${char.name} ergue a voz com cuidado, falando com o que quer que esteja ouvindo do outro lado do escuro.`, char) };
  if (/(intimid|ameaç|ameac|grit|orden)/.test(t))
    return { kind: 'test', test: makeTest('intimidate', 'Intimidação', 13, `${char.name} planta os pés, enche o peito e deixa a ameaça ecoar entre as pedras.`, char) };
  if (/(magia|feitiço|feitico|conjura|ritual|morto|espírito|espirito|moldar|elemental|terra treme)/.test(t))
    return { kind: 'test', test: makeTest('magic', char.id === 'vayl' ? 'Religião' : 'Arcanismo', 13, `${char.name} reúne concentração e poder, e o ar ao redor ganha cheiro de chuva e cinza.`, char) };
  if (/(natureza|animal|lobo|floresta|planta|terra|equilíbrio|equilibrio)/.test(t))
    return { kind: 'test', test: makeTest('nature', 'Sobrevivência', 12, `${char.name} lê os sinais vivos de ${s.place}: pegadas, cheiros, silêncios e o que a terra guarda.`, char) };
  if (/(escal|subir|pular|salt|correr|empurr|força|forca|arromb|quebr)/.test(t))
    return { kind: 'test', test: makeTest('athletics', 'Atletismo', 13, `${char.name} usa o corpo sem hesitar, músculos e coragem contra pedra, madeira e lama.`, char) };
  if (/(descans|acamp|tocha|preparar|comer|beber|conversar entre)/.test(t))
    return { kind: 'narrate', text: `${char.name} aproveita um respiro em ${s.place}. É um momento pequeno e humano no meio do mistério — e o corvo, lá de cima, parece aprovar com um grasnido curto, quase uma risada.` };

  // Ação livre genérica: resposta específica à cena, com teste de Percepção.
  return { kind: 'test', test: makeTest('generic', 'Percepção', 12, `${char.name} tenta: "${rawText}". Em ${s.place}, nada é simples esta noite, então o Mestre observa o resultado com atenção.`, char) };
}

// Consequência do teste rolado: sucesso avança história/pistas; falha tem custo e saída.
function resolveTest(room, char, pt, roll, total, ok) {
  const story = ensureStory(room), s = stageOf(room), startStage = story.stage;
  const crit = roll === 20 ? ' CRÍTICO! ' : roll === 1 ? ' Um tropeço memorável! ' : ' ';
  const head = `${char.name} rolou ${roll} ${pt.bonus >= 0 ? '+' : '−'} ${Math.abs(pt.bonus)} = ${total}, precisava de ${pt.dc}: ${ok ? 'SUCESSO!' : 'Não foi dessa vez.'}${crit}`;
  let body = '';
  if (ok) {
    switch (pt.intent) {
      case 'search': case 'perceive': case 'nature': case 'magic': case 'talk': {
        const clue = grantClue(room, Math.min(story.stage, 2));
        body = clue
          ? `A atenção de ${char.name} encontra o que estava escondido. ${clueText(room, clue)} ${awardXp(room, 25, 'pista descoberta')}`
          : `${char.name} confirma o que o grupo já suspeitava e ainda percebe um detalhe novo: o próximo toque do sino está mais perto do que vocês gostariam. Sem tempo a perder.`;
        if (story.stage === 1 && !story.flags.wolvesSeen && !story.flags.wolvesResolved) {
          story.flags.wolvesSeen = true; story.encounter = 'wolves';
          body += ' Nesse instante, olhos amarelos se acendem na névoa: lobos sombrios cercam o grupo em silêncio, guardando a entrada. Vocês podem lutar, se esconder e passar, tentar acalmá-los ou recuar. Decidam antes de agir.';
        }
        break;
      }
      case 'sneak-wolves':
        story.encounter = null; story.flags.wolvesResolved = true; story.stage = 2;
        body = `${char.name} guia o grupo pela sombra da torre, um passo de cada vez, até a porta ceder com um suspiro. Os lobos farejam o ar onde vocês estavam. ${STAGES[2].desc[0]}`;
        break;
      case 'calm-wolves':
        story.encounter = null; story.flags.wolvesResolved = true;
        body = `Os lobos sombrios abaixam as orelhas. Um deles, o maior, cheira a mão de ${char.name} e deita na lama, liberando a entrada. Eles não eram guardas do Sineiro: estavam com medo, como todo mundo. A Porta dos Nomes espera.`;
        break;
      case 'force-door':
        story.stage = 2;
        body = `A Porta dos Nomes cede com um estalo longo, como um osso se ajeitando. ${STAGES[2].desc[0]}`;
        break;
      case 'sneak':
        body = `${char.name} atravessa ${s.place} sem fazer um som, e do novo ângulo enxerga o caminho livre para o grupo avançar.`;
        if (story.stage === 1) { story.stage = 2; body += ` A porta entreabre. ${STAGES[2].desc[0]}`; }
        break;
      case 'intimidate':
        body = `A voz de ${char.name} faz o corvo calar e a névoa recuar um passo. O que quer que estivesse ouvindo entendeu o recado: este grupo não veio para ser caçado.`;
        break;
      case 'athletics':
        body = `${char.name} vence o obstáculo na força e na teimosia, abrindo caminho para o grupo em ${s.place}.`;
        if (story.stage === 1) { story.stage = 2; body += ` ${STAGES[2].desc[0]}`; }
        break;
      default:
        body = `A ação de ${char.name} funciona, e a cena muda a favor do grupo em ${s.place}.`;
    }
    body += autoAdvanceScene(room);
    if (startStage === 3 && story.stage === 3 && ['magic', 'talk', 'athletics', 'generic'].includes(pt.intent) && story.clues.length >= 2) {
      story.stage = 4;
      body += ` Com as pistas que reuniram, vocês chamam o Sineiro pelo nome verdadeiro — Irmão Sino — e o martelo de osso para no ar. A sombra chora sem som, larga o martelo e se desfaz na primeira luz. ${STAGES[4].desc[0]} Vocês venceram o primeiro capítulo. ${awardXp(room, 200, 'capítulo concluído')}`;
    }
  } else {
    const fails = {
      search: `A lama guarda seus segredos por enquanto, e o corvo grasna algo que soa muito como uma risada. Mas ${char.name} nota onde NÃO procurar — outro personagem, ou outro método, pode revelar a pista.`,
      perceive: `O sino, a névoa e os sussurros se misturam num ruído só. ${char.name} perde o fio, mas o grupo percebe uma coisa: o silêncio depois do erro é pior. Tentem outro caminho.`,
      talk: `A resposta vem como um sussurro frio na nuca, sem palavras. Quem ouve vocês não quer conversar — ainda. Uma pista a mais, ou um tom diferente, pode mudar isso.`,
      magic: `O poder escapa entre os dedos de ${char.name} e as velas invisíveis da torre tremem. Nada explode, ninguém se fere — mas algo lá em cima percebeu vocês.`,
      nature: `Os sinais se contradizem: pegadas que somem, cheiro de incenso onde devia haver só mato. A floresta está mentindo esta noite. Outro olhar pode desmascará-la.`,
      sneak: `Um galho estala sob o pé de ${char.name} e todos os olhos da névoa se voltam para o grupo. Vocês não foram atacados, mas perderam o elemento surpresa.`,
      'sneak-wolves': `Um lobo sombrio fareja ${char.name} e rosna, mostrando dentes de cinza. O grupo congela. Ainda dá para lutar, tentar acalmar os lobos ou recuar — mas passar escondido, agora, não.`,
      'calm-wolves': `Os lobos recuam um passo, mas continuam rosnando, com medo demais para confiar. ${char.name} entende: eles fogem de algo maior que vocês. Lutar, se esconder ou recuar continuam sobre a mesa.`,
      'force-door': `A Porta dos Nomes nem se mexe — pior: um nome novo começa a se gravar sozinho na madeira, letra a letra. Força bruta não é a chave. Examinar os nomes ou falar com a porta pode ser.`,
      intimidate: `A ameaça ecoa e volta vazia. O corvo, debochado, imita o grito de ${char.name} em miniatura. Humor à parte, o grupo segue inteiro — só precisa de outra abordagem.`,
      athletics: `O obstáculo vence desta vez, e ${char.name} volta com lama até os joelhos e a dignidade arranhada. Ninguém se machucou de verdade. Outro plano, então.`,
      generic: `Não sai como ${char.name} esperava, e a torre parece rir baixinho nas pedras. Mas ninguém fica sem saída: o erro mostra o que não funciona, e o grupo pode tentar de outro jeito.`,
    };
    body = fails[pt.intent] || fails.generic;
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
const NARRATION_CAPS = { opening: 1150, scene: 700, answer: 550, outcome: 750, test: 650, combat: 500, levelup: 800, xp: 650, dmanswer: 800 };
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
    `- ${c.name} (${c.cls} nível ${c.level}, ${c.hp}/${c.maxHp} PV, CA ${c.ac}) objetivo: ${trunc(c.objective, 80)} | background: ${trunc(BACKGROUNDS[c.id] || 'aventureiro chamado pelo sino', 170)}`).join('\n');
  const clues = story.clues.length
    ? story.clues.map((id) => { const c = CLUES.find((x) => x.id === id); return `${c.name}: ${trunc(c.detail, 90)}`; }).join('; ')
    : 'nenhuma ainda';
  const recent = room.log.slice(-5).map((l) => trunc(l.text, 130)).join('\n');
  return [
    `Campanha: "O Sino que Não Devia Tocar" (D&D 2024, nível 1 ao 10; mistério sombrio, fantasia clássica, humor e perigo).`,
    `Cena atual: ${stage.title}, em ${stage.place}. Objetivo: ${objectiveOf(room)} Encontro pendente: ${story.encounter || 'nenhum'}.`,
    `Pistas confirmadas (${story.clues.length} de 3): ${clues}`,
    `Personagens presentes:\n${chars}`,
    recent ? `Histórico recente (NÃO repita frases, imagens nem contexto daqui):\n${recent}` : '',
    actor ? `Quem agiu agora: ${actor.name}.` : '',
    action ? `Fala/ação escrita pelo jogador: "${trunc(action, 400)}"` : '',
    dice ? `Resultado oficial do dado (motor de regras): ${dice}` : '',
    engine ? `Fatos já decididos pelo motor de regras (não contradiga, não altere números/PV/pistas/cena): ${trunc(engine, 650)}` : '',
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
        model: GROQ_MODEL, temperature: 0.9, max_tokens: maxTokens,
        messages: [
          { role: 'system', content: [
            'Você é o Mestre de uma campanha de D&D 2024 em português brasileiro, narrando para ser ouvido em voz alta.',
            `SEJA BREVE: ${brevity}. Narração longa trava a voz e cansa a mesa; detalhe só o que muda agora.`,
            'NÃO repita: nada de recapitular contexto, objetivo, background ou descrição da cena já ditos; não reutilize frases, aberturas nem imagens do histórico recente. Varie a primeira frase e traga só a consequência ou informação nova.',
            'Tom: mistério sombrio, fantasia clássica, humor leve e perigo real. Interprete as falas dos jogadores como ações dentro do jogo, com consequência que avança a história.',
            'Regras invioláveis: o motor determinístico decide dados, PV, CA, iniciativa, combate, pistas e cenas. Nunca invente resultado de dado, dano, PV, pista nova ou mudança de cena além dos fatos recebidos.',
            'Não decida pelos jogadores nem narre ações que eles não declararam. Responda perguntas diretamente, sem forçar rolagem.',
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
      : `Você tem ${info.xp} XP, ${c.name}. Para o nível ${c.level + 1} precisa de ${info.nextAt} XP: ${info.canLevelUp ? 'você JÁ PODE subir na aba Level Up!' : `faltam ${info.missing} XP`}. O Mestre concede XP igual para todos após combates, pistas e marcos.`;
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
        model: GROQ_MODEL, temperature: 0.4, max_tokens: 240,
        messages: [
          { role: 'system', content: [
            'Você é o Mestre de D&D 2024 respondendo uma dúvida de regra/ficha em português brasileiro simples, para ser ouvido em voz alta.',
            'Explique em 2 a 4 frases curtas, usando os números reais da ficha de quem perguntou. Diga como usar na prática na mesa.',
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
    return text;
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
    await narrate(room, `Turno de ${mon.name}. Ele rosna, baixa as orelhas e avança contra ${target.name} para morder! Depois dele, é a vez de ${next.label}.`, 'combat');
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
    const encounterXp = Math.max(10, Math.round(room.combat.monsters.length * 50 / Math.max(1, ownedCharacters(room).length)));
    room.combat = null; room.phase = 'playing';
    const story = ensureStory(room);
    story.encounter = null; story.flags.wolvesResolved = true;
    const transition = autoAdvanceScene(room);
    await narrate(room, `O último lobo sombrio cai e se desfaz em cinza e névoa. Silêncio na floresta — e então, ao longe, o sino range, mas não toca. Ainda não.${transition || ` A entrada da torre está livre. Objetivo: ${objectiveOf(room)}`}`, 'scene');
    await narrate(room, awardXp(room, encounterXp, 'vitória no combate'), 'xp');
    broadcastState(room);
  }
}

function startCombat(room) {
  const players = Object.values(room.characters).filter((c) => c.ownerId);
  const wolves = Array.from({ length: Math.max(2, players.length) }, (_, i) => ({
    id: `lobo${i + 1}`, name: `Lobo sombrio ${i + 1}`, art: '/lobo-sombrio.svg', hp: 11, maxHp: 11, ac: 13, bonus: 4, dice: 6, dmgBonus: 2, init: d(20) + 2 }));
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
        event: 'abertura enxuta: introdução, uma frase de background por personagem presente, por que estão juntos, objetivo e cena inicial',
        fallback: opening, engine: opening, maxTokens: 320, maxChars: 1150,
        brevity: 'no máximo 6 frases curtas e 170 palavras; uma frase de background por personagem',
        ending: turnQuestion(room) }), 'opening');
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
      log(room, `✍️ ${ch.name}: ${text}`);
      const result = interpretAction(room, ch, text);
      if (result.kind === 'answer') {
        // Pergunta respondida direto: sem rolagem e sem consumir o turno.
        await narrate(room, await groqNarrate(room, {
          event: 'pergunta do jogador: responda direto, sem pedir rolagem e sem consumir o turno',
          fallback: result.text, actor: ch, action: text, engine: result.text, maxTokens: 130, maxChars: 550,
          brevity: '1 a 2 frases curtas, no máximo 55 palavras', ending: turnQuestion(room, ch.id) }), 'answer');
      } else if (result.kind === 'combat') {
        ensureStory(room).encounter = null;
        const order = startCombat(room);
        await narrate(room, `Vocês decidiram lutar! Lobos sombrios saltam da névoa. Iniciativa: ${order.map((o) => `${o.label} (${o.init})`).join(', ')}. Quem age primeiro é ${order[0].label}.`, 'combat', combatQuestion(room, order[0]));
        broadcastState(room);
        monsterTurns(room);
      } else if (result.kind === 'narrate') {
        const ending = result.advance ? nextTurnQuestion(room) : turnQuestion(room, ch.id);
        const narrationText = await groqNarrate(room, {
          event: 'ação livre do jogador transformada em ação no jogo, com consequência narrada',
          fallback: result.text, actor: ch, action: text, engine: result.text,
          maxTokens: 160, maxChars: 700, ending });
        // Avança o turno ANTES de narrar: a fila segura a fala, não o próximo jogador.
        if (result.advance) advanceTurn(room);
        broadcastState(room);
        await narrate(room, narrationText, 'scene', ending);
        broadcastState(room);
      } else {
        const test = result.test;
        room.pendingTest = { charId: me.charId, action: text, ...test };
        const instruction = `Teste de ${test.skill}: d20 ${test.bonus >= 0 ? '+' : ''}${test.bonus}, precisa de ${test.dc} ou mais.`;
        const lead = await groqNarrate(room, {
          event: `ação do jogador que exige teste de ${test.skill}: narre só a tentativa, sem dizer o resultado`,
          fallback: test.lead, actor: ch, action: text, engine: test.lead, maxTokens: 100, maxChars: 380,
          brevity: '1 frase curta, no máximo 35 palavras' });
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
      const order = startCombat(room);
      await narrate(room, `Combate! Lobos sombrios saltam da névoa. Iniciativa: ${order.map((o) => `${o.label} (${o.init})`).join(', ')}. Quem age primeiro é ${order[0].label}.`, 'combat', combatQuestion(room, order[0]));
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
    case 'next_scene': {
      if (!isHost) return err('Só o anfitrião usa o atalho de próxima cena.');
      const story = ensureStory(room);
      if (story.stage >= STAGES.length - 1)
        return err('Vocês já estão na cena final deste capítulo. Reinicie a mesa para jogar de novo.');
      const transitions = [
        'O anfitrião adianta a história: o grupo atravessa a clareira e chega à base da torre.',
        'O anfitrião adianta a história: a Porta dos Nomes se abre e o grupo entra na torre.',
        'O anfitrião adianta a história: o grupo sobe a escada em espiral até a câmara do sino.',
        'O anfitrião adianta a história: o terceiro toque é impedido e o amanhecer chega à floresta.',
      ];
      const transition = transitions[story.stage];
      story.stage += 1; room.sceneIdx = story.stage;
      story.encounter = null; room.pendingTest = null;
      if (room.phase === 'lobby') room.phase = 'playing';
      const scriptedScene = `${transition} Nova cena: ${stageOf(room).title}. ${stageOf(room).desc[0]} Objetivo: ${objectiveOf(room)}`;
      await narrate(room, await groqNarrate(room, {
        event: 'transição para a nova cena: só a chegada e o que mudou, sem redescrever tudo',
        fallback: scriptedScene, engine: scriptedScene, maxTokens: 160, maxChars: 700,
        ending: turnQuestion(room) }), 'scene', turnQuestion(room));
      broadcastState(room);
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
      const answer = await groqAsk(room, ch, question, fallback);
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
      if (!isHost) return err('Só o anfitrião concede XP manualmente (o Mestre concede sozinho após combates, pistas e marcos).');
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
