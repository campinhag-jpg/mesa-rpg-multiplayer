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
      attack: { name: 'Golpe desarmado', bonus: 4, dice: 6, dmgBonus: 2 }, photo: '/daichi.svg', ownerId: null,
      objective: 'Poder elemental da terra (Guerreiro dos Elementos)' },
    destruidor: { id: 'destruidor', name: 'O Destruidor de Éons', cls: 'Druida', level: 1, hp: 10, maxHp: 10, ac: 10, init: 0,
      attrs: { FOR: 15, DES: 11, CON: 14, INT: 15, SAB: 11, CAR: 9 },
      attack: { name: 'Raio de fogo', bonus: 2, dice: 10, dmgBonus: 0 }, photo: '/destruidor.svg', ownerId: null,
      objective: 'Equilíbrio entre caos e ordem' },
    vayl: { id: 'vayl', name: 'Vayl, o levantador de mortos', cls: 'Bruxo', level: 1, hp: 10, maxHp: 10, ac: 12, init: 2,
      attrs: { FOR: 8, DES: 14, CON: 14, INT: 10, SAB: 12, CAR: 16 },
      attack: { name: 'Foice', bonus: 1, dice: 4, dmgBonus: 0 }, photo: '/vayl.svg', ownerId: null,
      objective: 'Servir a Myrkul' },
  };
}

// ---------- Mestre roteirizado com história e estado (sem nenhuma chave) ----------
// A IA/voz só narra; quem decide progresso, pistas e cenas é este motor.
const BACKGROUNDS = {
  daichi: 'Daichi no Ikari, a Fúria da Terra. Abandonado ainda bebê durante o ataque à sua aldeia, foi encontrado e criado por uma alcateia de lobos, até ser conduzido a um antigo templo nas montanhas. Lá, o monge Thuli o adotou e o treinou. Daichi busca equilíbrio e harmonia com a natureza, é teimoso e apressado, e não ataca ninguém sem antes ser atacado ou precisar proteger alguém.',
  destruidor: 'O Destruidor de Éons, dragonborn verde de 237 anos e druida. Sábio e exigente, ele se devota a manter o equilíbrio entre o caos, a ordem e todos os seres vivos, guiado pelos ensinamentos do Druida Ancião. Quando esse equilíbrio racha, ele sente no corpo — e foi exatamente isso que aconteceu esta noite.',
  vayl: 'Vayl, o levantador de mortos. Elfo de linhagem drow, bruxo e acólito de Myrkul, o senhor dos mortos. Onde os outros ouvem silêncio, Vayl ouve os mortos sussurrando. Ele veio porque os mortos desta floresta começaram a dizer nomes que não deviam conhecer — inclusive o dele.',
};
const STAGES = [
  { id: 'clareira', title: 'O Sino que Não Devia Tocar', place: 'a clareira diante da torre em ruínas',
    goal: 'Descobrir quem tocou o sino',
    desc: [
      'A clareira cheira a terra molhada, folhas podres e incenso velho. A torre se ergue torta contra a lua, coberta de hera negra, e no alto o sino balança devagar, embora não haja vento. Pegadas claras cruzam a lama em direção à porta, e um corvo enorme observa vocês de um galho seco, sem piscar.',
      'Névoa baixa cobre os tornozelos de vocês. Entre as árvores, lápides antigas e sem nome inclinam-se como ouvintes. O som do sino ainda vibra nos dentes e nas pedras, e a floresta inteira parece segurar a respiração, esperando o próximo toque.',
    ] },
  { id: 'entrada', title: 'A Porta dos Nomes', place: 'a entrada da torre, diante da Porta dos Nomes',
    goal: 'Descobrir quem tocou o sino e abrir caminho para a torre',
    desc: [
      'De perto, a torre é pior: pedras rachadas, janelas como olhos vazios e uma porta de madeira negra sem fechadura. Nela, centenas de nomes foram gravados à faca ao longo dos anos. Os três últimos ainda soltam lascas frescas: são os nomes de vocês. Do outro lado, algo respira devagar.',
      'O corvo desce para o arco da porta e grasna com voz quase humana: "Ele já sabe os nomes de vocês." A madeira da porta está fria demais, e um fio de cinza escorre pela soleira, como se alguém tivesse varrido o caminho para dentro.',
    ] },
  { id: 'interior', title: 'O Interior da Torre', place: 'o salão interior da torre',
    goal: 'Subir até o sino e descobrir a verdade',
    desc: [
      'Dentro, o ar é parado e doce, cheiro de cera e poeira. Uma escada de pedra sobe em espiral, ladeada por velas apagadas há muito tempo — menos uma, que ainda fumega. No chão, um círculo de cinza desenha um sino visto de cima, e pegadas pequenas demais para um adulto contornam o desenho.',
      'As paredes guardam retratos de sineiros antigos, todos com o rosto riscado. De cima vem um arrastar lento, como corda roçando pedra, e depois silêncio. Algo lá em cima sabe que vocês entraram.',
    ] },
  { id: 'sino', title: 'A Câmara do Sino', place: 'a câmara do sino, no alto da torre',
    goal: 'Impedir o terceiro toque do sino',
    desc: [
      'O sino ocupa quase toda a câmara: bronze escuro, coberto de nomes gravados em espiral. A corda foi cortada por dentro, rente ao teto — ninguém a puxou daqui. Atrás do sino, uma sombra alta demais se desenha contra a lua, segurando um martelo de osso. É o Sineiro, ou o que restou dele.',
      'Cada nome gravado no bronze sussurra ao mesmo tempo, uma maré de vozes baixinhas. O Sineiro ergue o martelo de osso devagar. Se o sino tocar pela terceira vez antes do amanhecer, os mortos da floresta vão se levantar chamando os vivos pelo nome.',
    ] },
  { id: 'desfecho', title: 'O Amanhecer', place: 'a clareira, sob a primeira luz do dia',
    goal: 'Respirar. Vocês impediram o terceiro toque',
    desc: [
      'A névoa se desfaz entre as lápides e o corvo, enfim, voa embora. A floresta volta a fazer sons comuns: folhas, água longe, um pássaro atrasado. A torre continua ali, mas agora é só uma ruína — e o sino, só um sino.',
    ] },
];
const CLUES = [
  { id: 'pegadas-cinza', name: 'Pegadas de cinza', detail: 'as pegadas na lama são de cinza fina e não afundam, como se quem passou não tivesse peso — um morto, ou algo que os mortos carregam' },
  { id: 'nome-riscado', name: 'O nome riscado na porta', detail: 'entre os nomes gravados na porta, um foi riscado com força: "Irmão Sino", o antigo sineiro da torre, dado como morto há cinquenta anos' },
  { id: 'corda-cortada', name: 'A corda cortada por dentro', detail: 'a corda do sino foi cortada por dentro da câmara, rente ao teto, e há cera fresca de vela no chão — alguém, ou algo, esteve lá em cima esta noite' },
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
    || `${c.name}, ${c.cls} de nível ${c.level}. ${c.objective ? `Seu objetivo: ${c.objective}.` : 'Um aventureiro que o sino também chamou pelo nome.'}`);
  const names = chars.map((c) => c.name).join(', ');
  return [
    'Bem-vindos à campanha. Esta é a história de "O Sino que Não Devia Tocar", uma aventura de mistério sombrio, fantasia clássica, humor e perigo — do nível 1 ao nível 10.',
    `Antes de começar, conheçam quem está nesta mesa. ${intros.join(' ')}`,
    `Por que ${chars.length > 1 ? 'vocês estão' : 'você está'} aqui, juntos? Esta noite, à meia-noite, cada um ouviu o mesmo sino tocar — embora a torre esteja abandonada há cinquenta anos e ninguém mais na região tenha ouvido nada. Daichi sentiu a terra tremer e viu os lobos fugirem em direção à torre. O Destruidor de Éons percebeu o equilíbrio entre caos e ordem rachar. Vayl ouviu os mortos sussurrando nomes. Seguindo sinais diferentes, vocês se encontraram na mesma clareira, diante da mesma torre — e descobriram que os nomes de vocês já estavam gravados na porta.`,
    'O objetivo é descobrir quem tocou o sino e impedir o terceiro toque antes do amanhecer. Dizem que, se ele tocar três vezes, os mortos da floresta se levantam chamando os vivos pelo nome. Vocês já ouviram dois toques.',
    `${STAGES[0].desc[0]} ${names}, o que vocês fazem?`,
  ].join('\n\n');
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
    return ` Com a pista nas mãos e os lobos fora do caminho, a Porta dos Nomes range e se abre sozinha, como se reconhecesse vocês. Cena concluída: o grupo entra na torre. ${STAGES[2].desc[0]}`;
  }
  if (story.stage === 2 && story.clues.includes('corda-cortada')) {
    story.stage = 3; room.sceneIdx = 3;
    return ` Com essa pista, não há mais o que procurar aqui embaixo: a verdade está lá em cima, e o tempo está acabando. Cena concluída: o grupo sobe a escada em espiral. ${STAGES[3].desc[0]}`;
  }
  return '';
}
function nextTurnPhrase(room) {
  const ids = room.turnOrder.filter((id) => room.characters[id]?.ownerId);
  if (ids.length <= 1) {
    const c = room.characters[ids[0] || room.turnOrder[0]];
    return c ? `${c.name}, o que você faz agora?` : 'O que vocês fazem?';
  }
  const nextId = room.turnOrder[(room.turnIdx + 1) % room.turnOrder.length];
  return `Agora é a vez de ${room.characters[nextId]?.name}. O que vocês fazem?`;
}

// Respostas diretas a perguntas — sem rolagem, sem consumir o turno.
function answerQuestion(room, char, t) {
  const story = ensureStory(room), s = stageOf(room);
  if (/(pista|descobr|aprend|sabemos|sabem)/.test(t)) {
    if (!story.clues.length) return `${char.name}, por enquanto vocês não têm nenhuma pista confirmada: 0 de 3. O que vocês sabem é que o sino tocou duas vezes, que os nomes de vocês estão gravados na porta da torre e que os mortos desta floresta não descansam. Procurar pegadas, examinar a porta ou ouvir os mortos pode revelar a primeira pista.`;
    const list = story.clues.map((id, i) => `${i + 1}. ${CLUES.find((c) => c.id === id).name} — ${CLUES.find((c) => c.id === id).detail}`).join(' ');
    return `${char.name}, as pistas de vocês até agora são ${story.clues.length} de 3. ${list} ${story.clues.length < 3 ? 'Ainda falta descobrir o resto antes do amanhecer.' : 'Vocês já têm as três pistas: agora é agir sobre elas.'}`;
  }
  if (/(objetivo|missão|missao|precisamos fazer|temos que fazer)/.test(t))
    return `O objetivo de vocês é este: ${objectiveOf(room)} Se o sino tocar pela terceira vez antes do amanhecer, os mortos da floresta se levantam chamando os vivos pelo nome.`;
  if (/(onde (estamos|estou|fica)|que lugar)/.test(t))
    return `Vocês estão em ${s.place}. ${s.desc[story.actions % s.desc.length]}`;
  if (/(quem (está|esta|são|sao)|quem veio|grupo)/.test(t)) {
    const names = presentCharacters(room).map((c) => `${c.name} (${c.cls}, nível ${c.level})`).join(', ');
    return `Nesta cena estão: ${names}. Cada um comanda só o próprio personagem, no seu turno.`;
  }
  if (/(sino|torre|sineiro)/.test(t))
    return `O que se sabe da torre é pouco e ruim: ela está abandonada há cinquenta anos, desde que o sineiro, o Irmão Sino, foi dado como morto. O sino não devia tocar — e tocou duas vezes esta noite. ${story.clues.length ? `As pistas de vocês (${story.clues.length} de 3) apontam para alguém, ou algo, que esteve aqui esta noite.` : 'Ainda falta uma pista concreta de quem, ou o quê, tocou o sino.'}`;
  if (/(vida|pv|machuc|ferid)/.test(t)) {
    const hp = presentCharacters(room).map((c) => `${c.name} está com ${c.hp} de ${c.maxHp} pontos de vida`).join('; ');
    return `${hp}.`;
  }
  return `${char.name}, boa pergunta. Pelo que vocês já viram em ${s.place}, a resposta curta é: o sino tocou duas vezes, os nomes de vocês estão na porta e ainda falta ${3 - story.clues.length} pista${3 - story.clues.length === 1 ? '' : 's'} para entender quem fez isso. Se quiser, transforme a pergunta numa ação — procurar, examinar, conversar — e eu peço o teste certo.`;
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
      return { kind: 'narrate', advance: true, text: `Vocês recuam devagar, sem dar as costas aos lobos, até a névoa da clareira engolir os olhos amarelos. ${STAGES[0].desc[1]} Os lobos continuam guardando a entrada — vocês vão precisar lutar, se esconder, acalmá-los ou achar outro caminho.` };
    }
    return { kind: 'narrate', text: `${char.name}, os lobos sombrios continuam circulando vocês, rosnando baixo. Antes de qualquer outra coisa, o grupo precisa decidir: lutar, se esconder e passar, tentar acalmá-los ou recuar para a clareira. O que vocês fazem?` };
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
    return { kind: 'narrate', advance: true, text: `${char.name} conduz o grupo pela lama fria, seguindo as pegadas claras até a base da torre. A névoa fica para trás como uma cortina. ${STAGES[1].desc[0]} Examinar a porta, procurar rastros, conversar com o corvo ou tentar abrir: vocês escolhem.` };
  }
  if (story.stage === 1 && /(entrar|abrir|empurr|arromb|forçar|forcar)/.test(t)) {
    if (!story.flags.wolvesResolved && !story.flags.wolvesSeen) {
      story.flags.wolvesSeen = true; story.encounter = 'wolves';
      return { kind: 'narrate', text: `Antes que ${char.name} toque a porta, olhos amarelos se acendem na névoa: lobos sombrios, grandes demais, com cinza no pelo, cercando o grupo em silêncio. Eles não atacam ainda — esperam. Vocês podem lutar, se esconder e tentar passar, tentar acalmá-los ou recuar para a clareira. O que vocês fazem?` };
    }
    if (/(arromb|forçar|forcar|empurr|chut)/.test(t))
      return { kind: 'test', test: makeTest('force-door', 'Atletismo', 14, `${char.name} firma os pés na lama e joga o ombro contra a Porta dos Nomes, que range como se reclamasse.`, char) };
    return { kind: 'narrate', text: `${char.name} encosta a mão na madeira negra. A porta não tem fechadura nem maçaneta: ela abre para quem entende os nomes gravados — ou para quem a força, a convence ou a engana. Examinar os nomes, falar com a porta, usar magia ou forçar: o que vocês tentam?` };
  }
  if (story.stage === 2 && /(subir|escada|sino|alto|topo)/.test(t)) {
    story.stage = 3;
    return { kind: 'narrate', advance: true, text: `${char.name} sobe a escada em espiral, degrau a degrau, com o grupo logo atrás. O ar fica mais frio a cada volta, e os sussurros ganham palavras. ${STAGES[3].desc[0]} Impedir o terceiro toque é agora: cortar o que resta da corda, confrontar o Sineiro, fazer um ritual ou falar com ele.` };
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
          ? `A atenção de ${char.name} encontra o que estava escondido. ${clueText(room, clue)} O grupo troca olhares: agora a história tem um fio para puxar.`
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
      body += ` Com as pistas que reuniram, vocês chamam o Sineiro pelo nome verdadeiro — Irmão Sino — e o martelo de osso para no ar. A sombra chora sem som, larga o martelo e se desfaz na primeira luz. ${STAGES[4].desc[0]} Vocês venceram o primeiro capítulo. O Mestre concede um marco: falem com o anfitrião para subir de nível quando estiverem prontos.`;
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
  return `${head}${body} ${nextTurnPhrase(room)}`;
}

// ---------- Salas + persistência simples em JSON ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'rooms.json');
let rooms = {};
try { rooms = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { rooms = {}; }
for (const r of Object.values(rooms)) { ensureStory(r); r.clients = new Set(); for (const p of Object.values(r.players)) p.connected = false; }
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

// ---------- Mestre IA (Groq, opcional) ----------
// O LLM narra e interpreta com autonomia; o motor determinístico acima continua
// dono de dados, PV, CA, iniciativa, combate, pistas e cenas. Sem chave, com
// erro ou no limite (429), o texto roteirizado (fallback) é usado sem travar.
const trunc = (t, n) => { const v = String(t || '').replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n - 1) + '…' : v; };
function groqContext(room, { actor, action, dice, engine } = {}) {
  const story = ensureStory(room), stage = stageOf(room);
  const chars = presentCharacters(room).map((c) =>
    `- ${c.name} (${c.cls} nível ${c.level}, ${c.hp}/${c.maxHp} PV, CA ${c.ac}) objetivo: ${trunc(c.objective, 80)} | background: ${trunc(BACKGROUNDS[c.id] || 'aventureiro chamado pelo sino', 240)}`).join('\n');
  const clues = story.clues.length
    ? story.clues.map((id) => { const c = CLUES.find((x) => x.id === id); return `${c.name}: ${trunc(c.detail, 140)}`; }).join('; ')
    : 'nenhuma ainda';
  const recent = room.log.slice(-8).map((l) => trunc(l.text, 170)).join('\n');
  return [
    `Campanha: "O Sino que Não Devia Tocar" (D&D 2024, nível 1 ao 10; mistério sombrio, fantasia clássica, humor e perigo).`,
    `Cena atual: ${stage.title}, em ${stage.place}. Objetivo: ${objectiveOf(room)} Encontro pendente: ${story.encounter || 'nenhum'}.`,
    `Pistas confirmadas (${story.clues.length} de 3): ${clues}`,
    `Personagens presentes:\n${chars}`,
    recent ? `Histórico recente:\n${recent}` : '',
    actor ? `Quem agiu agora: ${actor.name}.` : '',
    action ? `Fala/ação escrita pelo jogador: "${trunc(action, 400)}"` : '',
    dice ? `Resultado oficial do dado (motor de regras): ${dice}` : '',
    engine ? `Fatos já decididos pelo motor de regras (não contradiga, não altere números/PV/pistas/cena): ${trunc(engine, 1100)}` : '',
  ].filter(Boolean).join('\n');
}
async function groqNarrate(room, { event, fallback, actor, action, dice, engine, maxTokens = 340 }) {
  if (!GROQ_KEY || Date.now() < groqCooldownUntil) return fallback;
  try {
    const res = await fetch(`${GROQ_BASE}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${GROQ_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: GROQ_MODEL, temperature: 0.85, max_tokens: maxTokens,
        messages: [
          { role: 'system', content: [
            'Você é o Mestre autônomo de uma campanha de D&D 2024 em português brasileiro, narrando para ser ouvido em voz alta.',
            'Tom: mistério sombrio, fantasia clássica, humor leve e perigo real. Interprete as falas dos jogadores como ações dentro do jogo: narre o personagem executando, reações de NPCs/mundo e consequências que avançam a história.',
            'Use os backgrounds e o estado recebidos; varie descrições e nunca repita frases-modelo nem o mesmo parágrafo de contexto.',
            'Regras invioláveis: o motor determinístico decide dados, PV, CA, iniciativa, combate, pistas e cenas. Nunca invente resultado de dado, dano, PV, pista nova ou mudança de cena além dos fatos recebidos. Você pode sugerir um teste quando fizer sentido, mas quem pede e resolve é o motor.',
            'Não decida pelos jogadores nem narre ações que eles não declararam. Responda perguntas diretamente, sem forçar rolagem.',
            'Escreva só a narração, sem markdown, títulos ou listas. Frases claras para voz. Termine convidando a próxima ação quando fizer sentido, respeitando de quem é o turno indicado nos fatos.',
          ].join(' ') },
          { role: 'user', content: `Evento: ${event}\n${groqContext(room, { actor, action, dice, engine })}\nNarre agora, de forma imersiva e específica a este momento.` },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      groqLastError = `Groq respondeu ${res.status}`;
      groqCooldownUntil = Date.now() + (res.status === 429 ? 60000 : 20000);
      console.error(`Mestre IA (Groq) indisponível (${res.status}); Mestre roteirizado assume.`);
      return fallback;
    }
    const j = await res.json();
    const text = String(j.choices?.[0]?.message?.content || '')
      .replace(/[*_#>`]/g, '').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) return fallback;
    groqLastError = null;
    return text.length > 2200 ? text.slice(0, 2199).trimEnd() + '…' : text;
  } catch (e) {
    groqLastError = e.name === 'TimeoutError' ? 'Groq demorou demais' : 'falha de rede com a Groq';
    groqCooldownUntil = Date.now() + 20000;
    console.error('Mestre IA (Groq) falhou; Mestre roteirizado assume:', e.message);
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
    room.combat = null; room.phase = 'playing';
    const story = ensureStory(room);
    story.encounter = null; story.flags.wolvesResolved = true;
    const transition = autoAdvanceScene(room);
    await narrate(room, `O último lobo sombrio cai e se desfaz em cinza e névoa. Silêncio na floresta — e então, ao longe, o sino range, mas não toca. Ainda não.${transition || ` A entrada da torre está livre. Objetivo: ${objectiveOf(room)}`} O que vocês fazem?`, 'scene');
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
      ensureStory(room);
      const opening = openingText(room);
      await narrate(room, await groqNarrate(room, {
        event: 'abertura da campanha: apresente a introdução, o background de cada personagem presente, por que estão juntos nesta clareira, o objetivo e a cena inicial, terminando perguntando o que fazem',
        fallback: opening, engine: opening, maxTokens: 700 }), 'opening');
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
          fallback: result.text, actor: ch, action: text, engine: result.text, maxTokens: 260 }), 'answer');
      } else if (result.kind === 'combat') {
        ensureStory(room).encounter = null;
        const order = startCombat(room);
        await narrate(room, `Vocês decidiram lutar! Lobos sombrios saltam da névoa. Iniciativa: ${order.map((o) => `${o.label} (${o.init})`).join(', ')}. Quem age primeiro é ${order[0].label}. No seu turno: ataque, defenda ou passe — cada um comanda só o próprio personagem.`, 'combat');
        broadcastState(room);
        monsterTurns(room);
      } else if (result.kind === 'narrate') {
        const phrase = result.advance ? nextTurnPhrase(room) : `${ch.name}, continue: o que você faz?`;
        const scripted = `${result.text} ${phrase}`;
        await narrate(room, await groqNarrate(room, {
          event: 'ação livre do jogador transformada em ação no jogo, com consequência narrada',
          fallback: scripted, actor: ch, action: text, engine: scripted }), 'scene');
        if (result.advance) advanceTurn(room);
        broadcastState(room);
      } else {
        const test = result.test;
        room.pendingTest = { charId: me.charId, action: text, ...test };
        const instruction = `Teste de ${test.skill}: role um d20 e some ${test.bonus >= 0 ? '+' : ''}${test.bonus} da sua ficha. Precisa de ${test.dc} ou mais. Toque em Rolar quando estiver pronto — o dado é seu.`;
        const lead = await groqNarrate(room, {
          event: `ação do jogador que exige teste de ${test.skill}: narre a tentativa e o que está em jogo, sem dizer o resultado`,
          fallback: test.lead, actor: ch, action: text, engine: test.lead, maxTokens: 220 });
        await narrate(room, `${lead} ${instruction}`, 'test');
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
        engine: scripted });
      await narrate(room, text, 'outcome');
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
        Object.assign(room, { phase: 'lobby', sceneIdx: 0, turnIdx: 0, pendingTest: null, combat: null, narration: null, log: [], story: newStory() });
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
      const scriptedScene = `${transition} Nova cena: ${stageOf(room).title}. ${stageOf(room).desc[0]} Objetivo: ${objectiveOf(room)} O que vocês fazem?`;
      await narrate(room, await groqNarrate(room, {
        event: 'transição para a nova cena: narre a chegada, o ambiente e o objetivo',
        fallback: scriptedScene, engine: scriptedScene }), 'scene');
      broadcastState(room);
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
  // Artes SVG podem estar soltas em public/ (upload do Gabriel) ou em public/img/:
  // tenta o caminho pedido e o equivalente, para os dois layouts funcionarem.
  const candidates = [file];
  if (file.startsWith('img/')) candidates.push(file.slice(4));
  else if (/^[^/]+\.svg$/i.test(file)) candidates.push('img/' + file);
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
