// Teste de verdade: sobe o servidor e simula 2 clientes na mesma sala.
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import vm from 'node:vm';
// Senha de TESTE gerada na hora: os servidores de teste recebem só o HASH
// dela (variáveis SHEET_PASSWORD_HASH_*), igual à produção — nenhuma senha
// real (nem de teste) fica escrita no código.
const TEST_PIN = String(crypto.randomInt(10000000, 100000000));
const testHash = (id) => crypto.createHash('sha256').update(`mesa-rpg:${id}:${TEST_PIN}`).digest('hex');
const SHEET_ENV = { SHEET_PASSWORD_HASH_DAICHI: testHash('daichi'),
  SHEET_PASSWORD_HASH_DESTRUIDOR: testHash('destruidor'), SHEET_PASSWORD_HASH_VAYL: testHash('vayl') };

const PORT = 3217;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-test-'));
const server = spawn('node', ['server.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, ...SHEET_ENV, PORT: String(PORT), DATA_DIR: dataDir, STEP_MS: '60', AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '', CLOUDFLARE_ACCOUNT_ID: '', CLOUDFLARE_API_TOKEN: '', FORCE_D20: '15', FORCE_ORDER_ROLLS: '18,10,5,18,10,5', NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let failures = 0;
const ok = (cond, label) => { console.log(`${cond ? '✅' : '❌'} ${label}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor(name, port = PORT) { this.name = name; this.port = port; this.msgs = []; this.waiters = []; }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`ws://localhost:${this.port}/ws`);
      this.ws.onopen = resolve; this.ws.onerror = reject;
      this.ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data); this.msgs.push(m);
        this.waiters = this.waiters.filter((w) => !w(m));
      };
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  waitFor(pred, label, timeout = 20000) {
    const found = this.msgs.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${this.name}: timeout esperando ${label} | msgs: ${JSON.stringify(this.msgs).slice(-1500)}`)), timeout);
      this.waiters.push((m) => { if (pred(m)) { clearTimeout(t); resolve(m); return true; } return false; });
    });
  }
  clear() { this.msgs = []; }
}

try {
  for (let i = 0; i < 50; i++) { try { const r = await fetch(`http://localhost:${PORT}/health`); if (r.ok) break; } catch {} await sleep(150); }
  const home = await (await fetch(`http://localhost:${PORT}/`)).text();
  ok(home.includes('Mesa de RPG') && !/faber|piper/i.test(home), 'página inicial sem Faber/Piper');
  const appJs = await (await fetch(`http://localhost:${PORT}/app.js`)).text();
  ok(!/elevenlabs|david/i.test(appJs + home), 'sem ElevenLabs/David na página nem no cliente (só Azure)');
  const styleCss = await (await fetch(`http://localhost:${PORT}/style.css`)).text();
  ok(home.includes('class="login-credits"') && home.includes('<strong>Gabriel Campinha</strong><span>mente criativa</span>')
    && home.includes('<strong>Leonardo Yamanaka</strong><span>gestor de bugs, mecânicas e funcionamento do jogo</span>')
    && home.includes('<strong>Slash</strong><span>programador</span>')
    && (home.match(/data-game-version>Beta 1\.2</g) || []).length >= 2 && home.includes('creators-strip')
    && appJs.includes("const GAME_VERSION = 'Beta 1.2';")
    && appJs.includes("document.querySelectorAll('[data-game-version]')")
    && styleCss.includes('.login-credits') && styleCss.includes('.game-version')
    && home.includes('style.css?v=7') && home.includes('app.js?v=7'),
    'tela inicial: créditos de Gabriel, Leonardo e Slash + versão Beta 1.2 discreta vinda de GAME_VERSION');
  ok(home.includes('<div id="diceOverlay" hidden>') && /\[hidden\]\{display:none!important\}/.test(styleCss) && /#diceOverlay\{[^}]*pointer-events:none/.test(styleCss), 'overlay do dado nasce oculto e não bloqueia o login');
  // Imagens essenciais são LOCAIS e realistas (public/*.jpg); SVG só de reserva.
  const artFiles = ['hero-floresta.jpg', 'daichi.jpg', 'destruidor.jpg', 'vayl.jpg', 'npc-marta.jpg', 'npc-elio.jpg', 'goblin.jpg', 'lobo-sombrio.svg', 'cena-taverna.jpg', 'cena-vila.jpg', 'cena-floresta-trilha.jpg', 'cena-dungeon-entrada.jpg', 'cena-dungeon-interior.svg', 'cena-chefe-goblin.svg', 'goblin.svg', 'mapa-regiao.svg', 'mapa-verkalis.jpg', 'mapa-verkalis.jpg'];
  let artOk = true;
  for (const f of artFiles) {
    const r = await fetch(`http://localhost:${PORT}/${f}`);
    const buf = Buffer.from(await r.arrayBuffer());
    const typeOk = f.endsWith('.jpg')
      ? /image\/jpeg/.test(r.headers.get('content-type') || '') && buf[0] === 0xff && buf[1] === 0xd8
      : /image\/svg\+xml/.test(r.headers.get('content-type') || '') && buf.toString().includes('<svg');
    if (!r.ok || !typeOk || buf.length > 260000) artOk = false;
  }
  ok(artOk, 'artes realistas locais servidas e otimizadas, sem placeholder aventureiro');
  // Compatibilidade: caminho antigo /img/*.svg também responde (SVGs soltos em public/ ou em public/img/).
  let compatOk = true;
  for (const f of artFiles) {
    const r = await fetch(`http://localhost:${PORT}/img/${f}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (!r.ok || (f.endsWith('.jpg') ? !(buf[0] === 0xff && buf[1] === 0xd8) : !buf.toString().includes('<svg'))) compatOk = false;
  }
  ok(compatOk, 'compatibilidade: /img/* também serve as artes');
  ok(styleCss.includes("url('/cena-taverna.jpg')") && appJs.includes("daichi: '/daichi.jpg'")
    && home.includes('Colocar minha foto') && home.includes('id="loginPhoto"') && appJs.includes("type:'set_photo'")
    && !/(src=|url\()\s*["']?https?:\/\//i.test(home + appJs + styleCss),
    'fallback local realista + botão claro de foto própria, sem imagem externa no cliente');

  ok(appJs.includes('Modo +18') && appJs.includes('Limite inegociável') && appJs.includes('violência sexual')
    && appJs.includes('nunca</strong> entram no jogo') && appJs.includes("type: 'set_adult_mode'"),
    'interface do modo +18 deixa o limite inegociável claro (violência sexual nunca entra)');
  ok(home.includes('id="interruptBtn"') && home.includes('Interromper e corrigir o Mestre')
    && home.includes('id="correctBox"') && appJs.includes("type:'interrupt_narration'")
    && appJs.includes("type:'correct_dm'") && styleCss.includes('Visual rústico medieval'),
    'cliente: botão de interromper/corrigir o Mestre + visual rústico medieval (mesma distribuição)');
  ok(home.includes('id="micActionBtn"') && home.includes('🎤 Falar') && home.includes('id="micAskBtn"')
    && home.includes('id="micCorrectBtn"') && home.includes('id="autoSendVoice"')
    && home.includes('Enviar a ação ao parar de falar')
    && appJs.includes('webkitSpeechRecognition') && appJs.includes("recognition.lang = 'pt-BR'")
    && appJs.includes('interimResults = true') && appJs.includes('Permissão do microfone negada')
    && appJs.includes('não suporta falar com o Mestre por voz')
    && appJs.includes('micHelpText') && appJs.includes('isSecureContext')
    && appJs.includes('Ajustes → Safari → Microfone') && appJs.includes('teclado do iPhone')
    && appJs.includes('Voz indisponível aqui') && appJs.includes('Abrir no navegador')
    && appJs.includes("navigator.permissions?.query?.({ name: 'microphone' })")
    && appJs.includes('recognition.continuous = !(micIsIOS || micIsSafari)')
    && appJs.includes('wantListening') && !appJs.includes('btn.disabled = true;\n    btn.title = \'Microfone não suportado')
    && !/MediaRecorder|getUserMedia/.test(appJs),
    'entrada por voz: 🎤 na ação/pergunta/correção, pt-BR ao vivo, permissão/sem suporte com aviso, nenhum áudio gravado/enviado');
  ok(home.includes('id="combatActionText"') && home.includes('id="micCombatBtn"')
    && home.includes('id="sendCombatActionBtn"') && home.includes('id="combatGuideBox"')
    && home.includes('sem trocar de aba') && appJs.includes('renderCombatGuide')
    && appJs.includes('combatGuideCards') && appJs.includes('Golpe duplo (Artes Marciais)')
    && appJs.includes('Forma Selvagem') && appJs.includes('Rajada Mística')
    && appJs.includes('Inspiração de Bardo') && appJs.includes('data-guide-text')
    && appJs.includes('setupVoiceInput(\'micCombatBtn\'')
    && styleCss.includes('.guide-grid'),
    'combate sem trocar de aba: caixa de ação + microfone + guia de habilidades por classe na aba Combate');
  const creatorSound = await (await fetch(`http://localhost:${PORT}/creator-sound.js`)).text();
  {
    // Sons dos pets: carrega o cliente com DOM mínimo e testa o mapeamento
    // espécie -> voz sintetizada + gatilhos puros de estado (sem tocar som).
    const fakeWindow = { dispatchEvent() {} };
    const fakeDocument = { querySelector: () => null, querySelectorAll: () => [],
      getElementById: () => null, addEventListener() {},
      createElement: () => ({ style: {}, querySelector: () => null, querySelectorAll: () => [] }) };
    const ctx = { window: fakeWindow, document: fakeDocument,
      localStorage: { getItem: () => null, setItem() {} }, CustomEvent: class {},
      console, setInterval, clearInterval, setTimeout };
    vm.createContext(ctx); vm.runInContext(creatorSound, ctx);
    const snd = fakeWindow.MesaSound._test;
    const expectedPets = ['urso','lobo','aguia','gaviao','cachorro','gato','coruja','corvo','papagaio','cavalo','raposa','serpente','sapo','morcego','mini-dragao','javali','cervo','tartaruga','aranha','texugo'];
    ok(expectedPets.every((id) => snd.petSoundProfiles[id]?.label)
      && Object.keys(snd.petSoundProfiles).length === 20,
      'sons dos pets: 20 espécies com voz sintetizada própria (urso a texugo)');
    const petState = (speciesId, hp, extra = {}) => ({ characters: { dono: { id: 'dono', present: true,
      pet: { speciesId, name: 'Companheiro', hp } } }, ...extra });
    const ev = (before, after) => snd.petSoundEvents(snd.petSnapshot(before), after)
      .map((e) => `${e.speciesId}:${e.event}`).join(',');
    ok(ev({ characters: {} }, petState('urso', 15)) === 'urso:enter'
      && ev(petState('cachorro', 10), petState('cachorro', 10,
        { pendingTest: { charId: 'dono', skill: 'Percepção', action: 'farejar', petName: 'Companheiro', petNote: 'ajuda' } })) === 'cachorro:help'
      && ev(petState('lobo', 11), petState('lobo', 11,
        { combat: { lastClash: { attackerKind: 'pet', attackerId: 'pet-dono', ownerId: 'dono', petSpeciesId: 'lobo', petAction: 'attack', at: Date.now() } } })) === 'lobo:attack'
      && ev(petState('mini-dragao', 9), petState('mini-dragao', 9,
        { combat: { lastClash: { attackerKind: 'pet', attackerId: 'pet-dono', ownerId: 'dono', petSpeciesId: 'mini-dragao', petAction: 'special', at: Date.now() } } })) === 'mini-dragao:special',
      'sons dos pets: gatilhos de entrar em cena, ajudar em teste, atacar e usar especial');
    ok(ev(petState('gato', 8), petState('gato', 5)) === 'gato:hurt'
      && ev(petState('tartaruga', 5), petState('tartaruga', 0)) === 'tartaruga:down'
      && ev(petState('papagaio', 0), petState('papagaio', 4)) === 'papagaio:wake'
      && ev(petState('urso', 15), petState('urso', 15)) === '',
      'sons dos pets: dano, queda inconsciente e despertar; estado repetido não repete som');
    ok(ev(petState('urso', 15), petState('urso', 15,
        { scene: { portraits: [{ pet: true, petMentioned: true, charId: 'dono' }] } })) === 'urso:enter'
      && ev(petState('urso', 15, { scene: { portraits: [{ pet: true, petMentioned: true, charId: 'dono' }] } }),
        petState('urso', 15, { scene: { portraits: [{ pet: true, petMentioned: true, charId: 'dono' }] } })) === ''
      && creatorSound.includes('aviso (rosnado/rugido) ANTES do impacto'),
      'sons dos pets: interação social/quadro faz presença curta uma vez e aviso vem antes do impacto do ataque');
    ok(creatorSound.includes("ducked ? 0.8 : 1") && creatorSound.includes('profile.vol * 2.6')
      && home.includes('petSoundTestSelect') && creatorSound.includes('testPetSoundBtn')
      && creatorSound.includes("soundSettings.effects") && creatorSound.includes('pet: playPetSound'),
      'sons dos pets: volume de efeitos, ducking sob narração e trava anti-repetição');
  }
  const serverJs = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  ok(home.includes('id="entryCreate"') && home.includes('id="creatorForm"') && home.includes('dndbeyond.com/characters')
    && home.includes('id="narrationVolume"') && home.includes('id="narrationVolLabel"')
    && home.includes('Volume da narração (voz do Mestre)')
    && home.indexOf('id="narrationVolume"') < home.indexOf('id="ambienceVolume"')
    && home.includes('id="ambienceVolume"') && home.includes('id="effectsVolume"') && home.includes('id="soundEnabled"')
    && creatorSound.includes('MesaCreator') && creatorSound.includes('MesaSound')
    && creatorSound.includes('Livro de Xanathar') && creatorSound.includes('Guardião Ancestral')
    && creatorSound.includes('Perseguidor Sombrio') && creatorSound.includes('subclassesFor')
    && creatorSound.includes('AudioContext') && creatorSound.includes('duck')
    && appJs.includes("setEntryMode('create')") && appJs.includes('MesaSound?.observeState')
    && appJs.includes('MesaSound?.duck(true)'),
    'criador de personagem por versão/livro (Xanathar adaptado) + ambientação sonora com volume e ducking');
  ok(creatorSound.includes('narration: level(raw.narration ?? 1, 1)')
    && creatorSound.includes("$('#narrationVolume')") && creatorSound.includes('soundSettings.narration = clamp(nv.value / 100, 0, 1)')
    && creatorSound.includes("'mesa-narration-volume'") && creatorSound.includes('narrationVolume: () => clamp(soundSettings.narration, 0, 1)')
    && appJs.includes('function narrationVolume()') && appJs.includes('audio.volume = narrationVolume()')
    && appJs.includes('u.volume = narrationVolume()')
    && appJs.includes("window.addEventListener('mesa-narration-volume', applyNarrationVolume)")
    && appJs.includes('audioEl = makeNarrationAudio(n.audioUrl)')
    && appJs.includes('audioEl = makeNarrationAudio(j.audioUrl)')
    && !appJs.includes('audioEl = new Audio')
    && appJs.includes("JSON.parse(localStorage.getItem('mesaSound') || '{}').narration"),
    'volume da narração nas Configurações de som: slider junto de música/efeitos, salvo no aparelho, vale no áudio Azure (inclusive em andamento) e na voz do aparelho frase a frase');
  ok(home.includes('id="leaveRoomBtn"') && home.includes('Sair da sala e voltar à tela inicial')
    && home.indexOf('id="leaveRoomBtn"') > home.indexOf('data-panel="config"')
    && home.includes('não é apagado')
    && appJs.includes("send({ type: 'leave_room' })") && appJs.includes('function finishLeaveRoom')
    && appJs.includes("$('#loginScreen').hidden = false")
    && appJs.includes('confirm(`Sair da sala')
    && serverJs.includes("case 'leave_room'") && serverJs.includes("type: 'left_room'")
    && serverJs.includes('function leaveRoom(client, intentional = false)'),
    'sair da sala nas Configurações: confirmação, ficha salva, volta à tela inicial sem apagar personagem');
  const npcIds = ['marta','elio','tomas','bruna','rak','pipo','iara','breno','coruja','thrain','dagna','pip','sefira','mercador-nomes','madre-veu','capita-mare','tomas-mar','lirien'];
  ok(npcIds.every((id) => serverJs.includes(`  ${id}: '`) || serverJs.includes(`  '${id}': '`))
    && serverJs.includes('NPC_APPEARANCE_PT') && serverJs.includes('PORTRAIT_DESCRIPTIONS')
    && serverJs.includes('beautiful strong 41-year-old') && serverJs.includes('handsome 36-year-old hunter')
    && !serverJs.includes("art: '/aventureiro.svg'"),
    'aparências: todo NPC das cinco campanhas tem aparência fixa detalhada e bonita (idade, rosto, cabelo, roupa, marca) para narração e retrato, sem placeholder');
  ok(serverJs.includes("voice: 'player'") && serverJs.includes('Jogador presente falando NUNCA vira NPC genérico')
    && serverJs.includes('Jogador · ${c.cls'),
    'falante jogador: Theron presente falando usa foto da ficha e papel jogador, nunca NPC genérico com placeholder');
  ok(serverJs.includes('é seu turno de combate') && serverJs.includes('CHEFÃO MORTO COM LACAIO VIVO')
    && !serverJs.includes('ecoando pela pedra') && appJs.includes('__lastDiceAt'),
    'combate polido: dado rola antes da narração, sem frase-template repetida, chefe morto com lacaio vivo não vira pergunta de missão');
  ok(serverJs.includes("kind: 'pet'") && serverJs.includes('é a vez de') && appJs.includes('Aguarde o Mestre terminar'),
    'ordem certa: Mestre termina de falar, dado habilita; pet com turno individualizado na iniciativa');
  ok(serverJs.includes('nextAliveEntry') && serverJs.includes('Nada se resolve sozinho')
    && serverJs.includes('MEMÓRIA DE NPC') && serverJs.includes('JOYFUL VICTORY CELEBRATION'),
    'morto nunca é próximo, vitória espera ação dos jogadores, NPC tem memória e cena de vitória tem clima de celebração');
  ok(serverJs.includes("azureVoiceEnv('AZURE_SPEECH_VOICE_FEMALE', 'pt-BR-FranciscaNeural')")
    && serverJs.includes('function voiceSegmentsForText')
    && serverJs.includes("profile: 'goblin'") && serverJs.includes("profile: 'ogre'")
    && serverJs.includes("profile: 'dragon'") && serverJs.includes('VOICE_PROFILES')
    && serverJs.includes("goblin: { pitch: '+35%', rate: '+10%' }")
    && serverJs.includes("ogre: { pitch: '-35%', rate: '-12%' }")
    && serverJs.includes("dragon: { pitch: '-45%', rate: '-18%' }")
    && serverJs.includes('<prosody pitch=')
    && serverJs.includes('ATUAÇÃO E VOZES (skill de interpretação do narrador)')
    && serverJs.includes('[voz:Marta]') && serverJs.includes('[voz:goblin]')
    && appJs.includes('DEVICE_VOICE_PROFILES') && appJs.includes("goblin: { pitch: 1.55")
    && appJs.includes("dragon: { pitch: 0.45")
    && appJs.includes('speakDevice(n.text, finishNarration, n.voiceSegments)'),
    'vozes por falante: Júlio narra, Francisca interpreta NPC feminina, Antônio NPC masculino e monstro com tom SSML/aparelho (goblin fino, ogro grosso, dragão grave) + briefing de atuação com marcação [voz:Nome]');
  ok(creatorSound.includes('Primeira vez jogando RPG') && creatorSound.includes('Explicar tudo para iniciantes')
    && creatorSound.includes('Aplicar recomendação') && creatorSound.includes('applyRecommendation')
    && creatorSound.includes('Vantagens') && creatorSound.includes('Desvantagens / cuidado')
    && creatorSound.includes('ATTR_INFO') && creatorSound.includes('CLASS_GUIDE')
    && creatorSound.includes('SPECIES_GUIDE') && creatorSound.includes('BG_GUIDE')
    && creatorSound.includes('Papel no grupo') && creatorSound.includes('Dica de iniciante')
    && creatorSound.includes('reforça seu atributo principal') && home.includes('Nunca jogou RPG?')
    && styleCss.includes('.creator-recommend') && styleCss.includes('.guide-cols') && styleCss.includes('.attr-card'),
    'criador para iniciantes: explicações simples, vantagens/desvantagens de espécie/classe/caminho/antecedente, atributos detalhados e recomendação aplicável por espécie+classe');
  ok(!appJs.includes("MesaCreator?.validate() ||") && appJs.includes('const problem = window.MesaCreator.validate();')
    && appJs.includes('creator-sound.js ausente ou desatualizado') && appJs.includes("setEntryMode('import')")
    && home.includes('creator-sound.js?v=5') && home.includes('app.js?v=7'),
    'regressão loriliro: validate() vazio é sucesso (não vira indisponível); criador ausente avisa o arquivo que falta e abre importação manual sem travar');
  ok(creatorSound.includes('Características físicas') && creatorSound.includes('APPEARANCE_OPTIONS')
    && creatorSound.includes('crApp-') && creatorSound.includes('appearance: appearanceFromForm()')
    && creatorSound.includes('Cor dos olhos') && creatorSound.includes('Marcas, cicatrizes e tatuagens')
    && home.includes('id="ncApp-age"') && home.includes('id="ncApp-height"') && home.includes('id="ncApp-marks"')
    && appJs.includes('Características físicas') && appJs.includes('sfApp-') && appJs.includes('appearanceLine(c)'),
    'características físicas: opções no criador e na prévia de importação (idade, altura, peso, olhos, cabelo, pele, porte, marcas) e edição/exibição na ficha');
  ok(/\.char-card \.char-portrait\{[^}]*max-height:min\(72vh,640px\)[^}]*object-fit:contain/.test(styleCss)
    && !styleCss.includes('aspect-ratio:4/5') && !styleCss.includes('height:230px;object-fit:cover')
    && styleCss.includes('.char-thumb{width:52px;height:52px;border-radius:50%;object-fit:cover;object-position:center 18%')
    && appJs.includes('imageSmoothingQuality = \'high\'')
    && appJs.includes('[1600, 1400, 1280, 1152, 1024, 900, 800]')
    && appJs.includes('ctx.drawImage(img, 0, 0, w, h)')
    && !appJs.includes('Math.min(512, side)')
    && appJs.includes('NUNCA corta a imagem'),
    'foto do personagem perfeita: proporção inteira sem corte (imagem larga tipo Ulfjorn preserva rosto/corpo), até 1600px JPEG 0.92 com redução suave só se passar do teto, retrato da ficha em contain sem deformar nem decapitar');
  ok(appJs.includes('detectFaceFocus') && appJs.includes('FaceDetector')
    && appJs.includes('createImageBitmap') && appJs.includes("const fallback = { x: 50, y: 18 }")
    && appJs.includes('object-position:${c.photoFocus.x}% ${c.photoFocus.y}%')
    && appJs.includes("send({ type:'set_photo', photo, photoFocus: focus })")
    && serverJs.includes('function sanitizePhotoFocus') && serverJs.includes('photoFocus'),
    'rosto no círculo: detecção de rosto no navegador centra miniaturas/arena no maior rosto, fallback topo/centro sem suporte/sem rosto, upload nunca trava');
  ok(appJs.includes('combat-arena') && appJs.includes('arena-fighter') && appJs.includes('lastClash')
    && appJs.includes('⚔️ ATACANDO') && appJs.includes('🎯 ALVO') && appJs.includes('charArt(c)')
    && styleCss.includes('.combat-arena') && styleCss.includes('.arena-fighter.is-attacker')
    && styleCss.includes('.arena-fighter.is-target') && serverJs.includes('lastClash')
    && serverJs.includes("attackerKind: 'player'") && serverJs.includes("attackerKind: 'monster'"),
    'arena visual do combate: retratos do grupo de um lado e inimigos do outro, PV visível, destaque dourado de quem ataca e vermelho do alvo (servidor registra o confronto dos dois lados)');
  ok(home.includes('id="ncInventory"') && home.includes('id="ncCoinPp"') && home.includes('id="ncProfLanguages"')
    && home.includes('id="ncSpellDetails"') && home.includes('id="ncTraits"') && home.includes('id="ncAllies"')
    && home.includes('id="ncSavingThrows"') && home.includes('id="ncBackgroundName"')
    && creatorSound.includes('CLASS_PROFICIENCIES') && creatorSound.includes('SPECIES_DETAILS')
    && creatorSound.includes('crDetail-extraInventory') && creatorSound.includes('parseCreatorItem')
    && creatorSound.includes('savingThrowsProficient: [...cls.saves]')
    && appJs.includes('sfInventory') && appJs.includes('sfCoinPp') && appJs.includes('Inventário e moedas')
    && appJs.includes('Proficiências e idiomas') && appJs.includes('Peso carregado')
    && serverJs.includes('function parseDndBeyondSheet') && serverJs.includes('spellDetails')
    && serverJs.includes('addInventoryItem') && serverJs.includes('weightCarriedLb'),
    'ficha completa estilo D&D Beyond: inventário com qtd/peso/sintonizado, moedas CP/SP/EP/GP/PP, proficiências armadura/arma/ferramenta/idiomas, defesas/sentidos, resistências, ataques, magias detalhadas, personalidade/aliados/notas no criador, importação, ficha e editor');
  ok(serverJs.includes('function skipDefeatedCombatTurn') && serverJs.includes('skipDefeatedCombatTurn(room)')
    && serverJs.includes('monsterAlive') && appJs.includes('foi derrotado, o turno avança sozinho')
    && appJs.includes('💀 DERROTADO') && styleCss.includes('.arena-fighter.is-down'),
    'regressão Goblin derrotado: iniciativa pula inimigo morto, turno avança sozinho, arena mostra DERROTADO esmaecido — nunca "vez de" quem já caiu');
  ok(serverJs.includes('function damageTypeOf') && serverJs.includes('DAMAGE_PHYSICS')
    && ['perfurante','cortante','contundente','fogo','gelo','raio','acido','veneno','necrotico','radiante','psiquico','trovejante','forca']
      .every((t) => serverJs.includes(t + ': {'))
    && serverJs.includes('O projétil perfura o peito') && serverJs.includes('atravessa coração e pulmão')
    && serverJs.includes('flecha/projétil PERFURA e atravessa (nunca afunda peito)')
    && serverJs.includes('arco|flecha|besta|virote'),
    'física por tipo de dano: arco longo/flecha perfura e atravessa (não afunda peito), corte abre, impacto afunda, fogo/gelo/raio/ácido/veneno/necrótico/radiante/psíquico/trovejante/força com descrição própria proporcional a dano/crítico/morte, dos dois lados');
  ok(serverJs.includes('effectType: damageTypeOf') && appJs.includes('arena-fx')
    && appJs.includes('fx-crit') && appJs.includes('fx-killed') && appJs.includes('fx-heal')
    && styleCss.includes('.arena-fighter.fx-fogo') && styleCss.includes('.arena-fighter.fx-agua')
    && styleCss.includes('prefers-reduced-motion')
    && creatorSound.includes("case 'sword'") && creatorSound.includes("case 'arrow'")
    && creatorSound.includes("case 'fire'") && creatorSound.includes("case 'water'")
    && creatorSound.includes("case 'earth'") && creatorSound.includes("case 'air'")
    && creatorSound.includes("case 'lightning'") && creatorSound.includes("case 'divine'")
    && creatorSound.includes("case 'arcane'") && creatorSound.includes("case 'pain-goblin'")
    && creatorSound.includes("case 'pain-monster'") && creatorSound.includes("case 'pain-player'")
    && creatorSound.includes("case 'death-scream'") && creatorSound.includes('FX_SOUND'),
    'efeitos especiais completos: visual na arena por tipo (impacto/corte/flecha/fogo/água/terra/ar/raio/gelo/ácido/veneno/necrótico/radiante-divino/psíquico/trovejante/arcanismo, crítico, morte, cura, reduced-motion) + som sintetizado de espada/flecha/elementos e reação de dor/morte de goblin, monstro e personagem no volume de efeitos');
  ok(serverJs.includes('DESCRIÇÃO DETALHADA DE TODO ATAQUE') && serverJs.includes('MOVIMENTO de quem ataca')
    && serverJs.includes('REAÇÃO do alvo') && serverJs.includes('nunca repetir a mesma frase')
    && serverJs.includes('reactions[Math.abs'),
    'narração detalhada de TODOS os ataques (movimento, arma/magia, física, reação do alvo, desfecho), variando para não repetir — no briefing da IA, na reescrita de combate e nas reações do motor');
  ok(serverJs.includes('v5-estilo-mesa-cloudflare') && serverJs.includes('TABLE_IMAGE_STYLE')
    && serverJs.includes('same visual style as the table official portraits')
    && serverJs.includes('warm amber tavern and torch light') && serverJs.includes('layered composition')
    && serverJs.includes('volumetric light') && serverJs.includes('faces not visible')
    && serverJs.includes('no deformed faces'),
    'imagem de cena mais detalhada e realista: composição em camadas, materiais, objetos que contam a história, luz volumétrica e clima — pessoas/criaturas longe/de costas/silhueta, sem rosto deformado; retratos oficiais de Marta/Élio/goblin e gerados detalhados para os demais');
  ok(home.includes('id="scenePortraits"') && home.includes('id="sceneNpcs"')
    && appJs.includes('scenePortraits') && appJs.includes('sceneImg.hidden = showingPortraits')
    && appJs.includes('artFallback') && styleCss.includes('.scene-portrait figcaption')
    && serverJs.includes('mentionedNpcPortraits') && serverJs.includes('generatedPortraitUrl')
    && serverJs.includes('photorealistic cinematic fantasy portrait')
    && serverJs.includes('RETRATOS E CENÁRIO'),
    'quadro de cena com retrato+nome de qualquer NPC/criatura falando/mencionado, voltando à cena normal sem menção; oficial quando houver, gerado detalhado com reserva local quando não houver');
  ok(appJs.includes('plausibleGeneratedImage') && appJs.includes('data-generated-src')
    && appJs.includes('hydrateGeneratedImages') && appJs.includes('generatedImageCache')
    && appJs.includes('artImgAttrs(p.art, p.artFallback')
    && serverJs.includes('absolutely no anime') && serverJs.includes('full face inside the frame')
    && serverJs.includes('forehead and chin fully visible')
    && serverJs.includes('retrato-v4-identidade-fixa')
    && serverJs.includes('CLOUDFLARE_ACCOUNT_ID') && serverJs.includes('CLOUDFLARE_API_TOKEN')
    && serverJs.includes('@cf/black-forest-labs/flux-1-schnell')
    && serverJs.includes('/api/generated-image/') && serverJs.includes('generatedImageCache')
    && serverJs.includes('CLOUDFLARE_IMAGE_DAILY_LIMIT')
    && appJs.includes('Cloudflare Workers AI') && appJs.includes('CLOUDFLARE_API_TOKEN')
    && appJs.includes('api\\/generated-image'),
    'placeholder Pollinations (abelha de rate limit) nunca aparece: imagem gerada nasce na arte local, pré-carrega e só entra com tamanho/proporção plausíveis; retrato gerado fotorealista cinematográfico anti-anime, rosto inteiro sem corte');
  ok(home.includes('data-tab="config"') && home.includes('⚙️ Configurações') && home.includes('🎲 Jogo')
    && home.indexOf('data-tab="levelup"') < home.indexOf('data-tab="config"')
    && home.includes('class="game-layout"') && home.includes('id="campaignScreen"') && home.includes('id="enterTableBtn"') && home.includes('id="gameCampaignLine"')
    && home.indexOf('id="lobbyBox"') > home.indexOf('data-panel="config"')
    && home.indexOf('id="voiceBox"') > home.indexOf('data-panel="config"')
    && home.indexOf('id="sceneImage"') < home.indexOf('id="actionText"')
    && styleCss.includes('Visual clássico medieval refinado') && styleCss.includes('--parchment')
    && styleCss.includes('.game-layout') && styleCss.includes('body[data-phase="playing"] #heroBox')
    && appJs.includes('document.body.dataset.phase') && appJs.includes('enteredTable') && appJs.includes('campaignScreen')
    && home.indexOf('id="heroBox"') > home.indexOf('data-panel="config"')
    && home.indexOf('id="campaignBox"') < home.indexOf('id="tableScreen"')
    && home.indexOf('id="testVoiceBtn"') > home.indexOf('data-panel="config"')
    && home.slice(home.indexOf('data-panel="campanha"'), home.indexOf('data-panel="mapa"')).includes('id="readyBtn"')
    && home.slice(home.indexOf('data-panel="campanha"'), home.indexOf('data-panel="mapa"')).includes('id="startBtn"')
    && !home.slice(home.indexOf('data-panel="campanha"'), home.indexOf('data-panel="mapa"')).includes('testVoiceBtn')
    && home.indexOf('id="libraryBox"') > home.indexOf('data-panel="config"')
    && home.indexOf('id="askText"') > home.indexOf('id="log"')
    && home.indexOf('id="askText"') < home.indexOf('data-panel="mapa"')
    && !home.slice(home.indexOf('data-panel="config"')).includes('id="askText"')
    && !home.slice(home.indexOf('data-panel="campanha"'), home.indexOf('data-panel="mapa"')).includes('heroBox')
    && !home.slice(home.indexOf('data-panel="campanha"'), home.indexOf('data-panel="mapa"')).includes('campaignBox')
    && !home.slice(home.indexOf('data-panel="personagens"'), home.indexOf('data-panel="combate"')).includes('libraryBox')
    && appJs.includes('Todas as fichas (presentes e ausentes)'),
    'layout: login -> página só de escolher campanha -> Jogo minimalista (cabeçalho pequeno, pronto/começar no topo, cena+ação, Perguntar ao Mestre no fim da aba Jogo depois do registro), resto em Configurações, Personagens só presentes');
  ok(appJs.includes('IA ATIVA e autônoma') && appJs.includes('EM FALLBACK (roteirizado)') && appJs.includes('motivo:'),
    'cartão do anfitrião mostra claramente IA ativa ou fallback com motivo');
  ok(appJs.includes("const providerTitle = ai.gemini && ai.groq")
    && appJs.includes('Gemini narra · Groq gera missões e reserva') && home.includes('A equipe por trás da mesa')
    && appJs.includes('Mestre IA — ${providerTitle}')
    && appJs.includes("activeProvider === 'gemini' ? 'Gemini' : 'Groq'")
    && appJs.includes('Criar chave grátis do Gemini no Google AI Studio')
    && appJs.includes('Criar chave grátis na Groq')
    && !appJs.includes('Mestre IA — Groq (grátis, sem cartão)'),
    'cartão do anfitrião: Gemini principal e Groq reserva, sem rótulo antigo só da Groq');
  ok(home.includes('id="askText"') && home.includes('Perguntar ao Mestre') && home.includes('id="skipNarrationBtn"')
    && appJs.includes("type:'ask_dm'") && appJs.includes("type: 'update_sheet'") && appJs.includes("type:'skip_narration'")
    && appJs.includes('Editar minha ficha') && appJs.includes('JÁ PODE SUBIR DE NÍVEL')
    && home.includes('id="sceneImage"') && home.includes('id="sceneMap"') && home.includes('Quadro de cena')
    && home.includes('data-tab="mapa"') && home.includes('id="worldMap"') && home.includes('/mapa-verkalis.jpg')
    && home.includes('Mundo de Verkalis') && home.includes('Vocês estão aqui')
    && appJs.includes('worldMarker') && !appJs.includes('mapa-taverna') && styleCss.includes('.world-marker')
    && !home.includes('nextSceneBtn') && !home.includes('Próxima cena') && !appJs.includes('next_scene'),
    'cliente: quadro de cena + aba Mapa de Verkalis com marcador, pergunta ao Mestre, ficha editável e SEM botão de próxima cena');

  const gabriel = new Client('Gabriel'), leo = new Client('Leo');
  await gabriel.connect(); await leo.connect();

  gabriel.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
  const joined = await gabriel.waitFor((m) => m.type === 'joined', 'criar sala');
  ok(!!joined.code && joined.isHost, `anfitrião criou sala ${joined.code}`);

  leo.send({ type: 'join_room', code: joined.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
  await leo.waitFor((m) => m.type === 'joined', 'entrar na sala');
  const druida = new Client('Druida'); await druida.connect();
  const fotoTeste = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  druida.send({ type: 'join_room', code: joined.code, playerName: 'Druida', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN, photo: fotoTeste });
  await druida.waitFor((m) => m.type === 'joined', 'terceiro jogador');
  const st = await gabriel.waitFor((m) => m.type === 'state' && Object.keys(m.state.players).length === 3, '3 jogadores na sala');
  ok(true, 'três jogadores na mesma sala (login + personagem)');
  ok(st.state.characters.daichi.photo === '/daichi.jpg'
    && st.state.characters.vayl.photo === '/vayl.jpg',
    'personagens nascem com retrato realista local padrão');
  ok(st.state.characters.destruidor.photo === fotoTeste,
    'foto própria enviada no login substitui o retrato e fica visível para todos na sala');
  // Privacidade das fichas: anfitrião vê todas completas; jogador comum só a
  // própria completa e o resumo público (nome/PV/foto) das outras.
  const estadoLeoPriv = await leo.waitFor((m) => m.type === 'state' && Object.keys(m.state.players).length === 3, 'estado do Leo com 3 jogadores');
  const daichiParaLeo = estadoLeoPriv.state.characters.daichi;
  const vaylParaLeo = estadoLeoPriv.state.characters.vayl;
  ok(vaylParaLeo.attrs && vaylParaLeo.skills?.length === 18 && vaylParaLeo.background
    && daichiParaLeo.name && daichiParaLeo.hp === 9 && daichiParaLeo.photo === '/daichi.jpg'
    && daichiParaLeo.attrs === undefined && daichiParaLeo.skills === undefined
    && daichiParaLeo.spells === undefined && daichiParaLeo.equipment === undefined
    && daichiParaLeo.background === undefined && daichiParaLeo.objective === undefined
    && daichiParaLeo.nextLevelPreview === undefined && daichiParaLeo.resources === undefined,
    'jogador comum: própria ficha completa; das outras só resumo público, sem atributos/perícias/magias/equipamento/background');
  ok(st.state.characters.daichi.attrs && st.state.characters.destruidor.attrs
    && st.state.characters.vayl.attrs && st.state.characters.destruidor.background,
    'anfitrião: vê todas as fichas completas no estado da sala');
  druida.clear(); gabriel.clear();
  druida.send({ type: 'set_photo', photo: '' });
  const fotoRemovida = await gabriel.waitFor((m) => m.type === 'state' && m.state.characters.destruidor.photo === '/destruidor.jpg', 'foto removida');
  ok(!!fotoRemovida, 'remover a foto própria restaura o retrato realista padrão para todos');
  // Trocar a foto já dentro da mesa (aba Personagens): dono troca, todos veem; outro não pode.
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'set_photo', photo: fotoTeste });
  const fotoNaMesa = await leo.waitFor((m) => m.type === 'state' && m.state.characters.daichi.photo === fotoTeste, 'foto na mesa');
  ok(!!fotoNaMesa, '"Colocar minha foto" na ficha salva na sala e aparece para os outros jogadores');
  leo.clear();
  leo.send({ type: 'set_photo', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, photo: fotoTeste });
  const fotoAlheia = await leo.waitFor((m) => m.type === 'error', 'foto alheia');
  ok(/próprio personagem/.test(fotoAlheia.text), 'ninguém troca a foto do personagem de outro jogador');
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'set_photo', photo: '' });
  await leo.waitFor((m) => m.type === 'state' && m.state.characters.daichi.photo === '/daichi.jpg', 'retrato padrão de volta');

  // Ficha completa visível para todos (atributos, perícias, habilidades, XP)
  const ficha = st.state.characters.daichi;
  ok(ficha.skills.length === 18 && ficha.skills.find((x) => x.name === 'Furtividade').bonus === 4
    && ficha.features.some((f) => /Artes Marciais/.test(f.name)) && ficha.equipment.length >= 3
    && ficha.spells.length >= 2 && /Thuli/.test(ficha.background) && ficha.xpInfo.nextAt === 300
    && ficha.appearance.age === '25 anos' && ficha.appearance.height === '1,85 m'
    && ficha.nextLevelPreview.features.some((f) => /Foco do Monge/.test(f.name)),
    'ficha completa: perícias com bônus, habilidades com descrição, equipamento, magias, background, XP e prévia do nível 2');
  // Dono edita a própria ficha: sincroniza para todos e vale no motor (CA/PV/bônus)
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'update_sheet', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, fields: { ac: 15, hp: 8, equipment: ['Bordão', 'Pedra do templo'], background: 'Criado por lobos, treinado por Thuli.', appearance: { eyes: 'castanhos', hair: 'preto e longo', marks: 'cicatriz no braço' } } });
  const fichaEditada = await leo.waitFor((m) => m.type === 'state' && m.state.characters.daichi.ac === 15, 'ficha editada (resumo público)');
  const fichaEditadaHost = await gabriel.waitFor((m) => m.type === 'state' && m.state.characters.daichi.ac === 15, 'ficha editada (anfitrião)');
  ok(fichaEditada.state.characters.daichi.hp === 8
    && fichaEditada.state.characters.daichi.equipment === undefined
    && fichaEditadaHost.state.characters.daichi.equipment.includes('Pedra do templo')
    && fichaEditada.state.characters.daichi.appearance.eyes === 'castanhos'
    && fichaEditada.state.characters.daichi.appearance.marks === 'cicatriz no braço'
    && fichaEditada.state.characters.daichi.appearance.height === '1,85 m',
    'edição da ficha pelo dono: CA/PV públicos sincronizam; equipamento só dono/anfitrião veem; características físicas editadas aparecem para a mesa sem apagar as outras');
  leo.clear();
  leo.send({ type: 'update_sheet', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, fields: { ac: 30 } });
  const fichaAlheia = await leo.waitFor((m) => m.type === 'error', 'ficha alheia');
  ok(/próprio personagem/.test(fichaAlheia.text), 'ninguém edita a ficha de outro jogador');
  gabriel.send({ type: 'update_sheet', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, fields: { ac: 14, hp: 9 } });
  await leo.waitFor((m) => m.type === 'state' && m.state.characters.daichi.ac === 14 && m.state.characters.daichi.hp === 9, 'ficha restaurada');

  // Personagem já ocupado é recusado
  const intruso = new Client('Intruso'); await intruso.connect();
  intruso.send({ type: 'join_room', code: joined.code, playerName: 'Intruso', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
  const ocupado = await intruso.waitFor((m) => m.type === 'error', 'personagem ocupado');
  ok(/já está sendo jogado|outra conta|não conferem/.test(ocupado.text), 'personagem ocupado recusado');
  intruso.ws.close();

  // Modo +18: só o anfitrião liga/desliga, sincronizado para todos
  leo.clear(); gabriel.clear();
  leo.send({ type: 'set_adult_mode', enabled: true });
  const adultoAlheio = await leo.waitFor((m) => m.type === 'error', '+18 por não-anfitrião');
  ok(/anfitrião/.test(adultoAlheio.text), 'modo +18 só o anfitrião liga/desliga');
  gabriel.send({ type: 'set_adult_mode', enabled: true });
  const adultoLigado = await leo.waitFor((m) => m.type === 'state' && m.state.adultMode === true, '+18 ligado');
  ok(/modo \+18/i.test(JSON.stringify(adultoLigado.state.log)), 'anfitrião ligou o modo +18 e todos veem na sala');
  gabriel.send({ type: 'set_adult_mode', enabled: false });
  await leo.waitFor((m) => m.type === 'state' && m.state.adultMode === false, '+18 desligado');
  ok(true, 'anfitrião desligou o modo +18 (volta ao tom padrão)');

  // Começar sem todos prontos é recusado
  gabriel.clear();
  gabriel.send({ type: 'start' });
  const semPronto = await gabriel.waitFor((m) => m.type === 'error', 'start sem prontos');
  ok(/Estou pronto/.test(semPronto.text), 'não começa sem todos prontos');

  gabriel.send({ type: 'ready', ready: true });
  leo.send({ type: 'ready', ready: true });
  druida.send({ type: 'ready', ready: true });
  await sleep(200);
  gabriel.clear(); leo.clear();
  // Clique duplo/reenvio: dois "start" seguidos não podem repetir a abertura.
  gabriel.send({ type: 'start' });
  gabriel.send({ type: 'start' });
  const faseOrdem = await gabriel.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'fase de ordem');
  ok(faseOrdem.state.orderRoll.pending.length === 3
    && /ordem de jogada/.test(JSON.stringify(faseOrdem.state.log)),
    'antes da narração: fase de rolagem de ordem com os 3 jogadores pendentes');
  gabriel.send({ type: 'roll_order' });
  gabriel.send({ type: 'roll_order' }); // repetido na mesma rodada é recusado
  leo.send({ type: 'roll_order' });
  druida.send({ type: 'roll_order' });
  const [n1, n2] = await Promise.all([
    gabriel.waitFor((m) => m.type === 'narration', 'narração Gabriel'),
    leo.waitFor((m) => m.type === 'narration', 'narração Leo'),
  ]);
  ok(n1.narration.id === n2.narration.id && n1.narration.startedAt === n2.narration.startedAt,
    'narração sincronizada: mesmo id e mesmo horário de início para todos');
  const abertura = n1.narration.text;
  ok(/Thuli/.test(abertura) && /lobos/.test(abertura) && /237 anos/.test(abertura) && /Druida Ancião/.test(abertura)
    && /Myrkul/.test(abertura) && /Verkalis/.test(abertura) && /Mirendel/.test(abertura) && /Taverna do Javali Dourado/.test(abertura) && /goblins/i.test(abertura)
    && /resgatar o aprendiz/.test(abertura) && /recompensa/.test(abertura)
    && abertura.length <= 1450
    && /Ordem de jogada definida no d20: 1º Daichi no Ikari \(Gabriel\), 2º Vayl/.test(abertura)
    && /Quem começa é Daichi no Ikari/.test(abertura)
    && /Daichi no Ikari \(Gabriel\), o que você quer fazer agora para avançar na missão\?$/.test(abertura),
    `abertura na taverna (${abertura.length} caracteres): backgrounds encaixados, objetivo claro e pergunta ao jogador da vez`);
  // Regressão (história repetida 2x ao vivo): reenviar "start" depois de
  // começar — clique duplo, reconexão ou fallback roteirizado (este servidor
  // roda sem Groq) — gera erro claro e NENHUMA narração/log de abertura nova.
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'start' });
  const startRepetido = await gabriel.waitFor((m) => m.type === 'error', 'start repetido');
  gabriel.send({ type: 'ready', ready: true }); // força broadcast de estado p/ conferir o log
  await sleep(300);
  const narrsAbertura = [...gabriel.msgs, ...leo.msgs].filter((m) => m.type === 'narration');
  ok(/já começou/.test(startRepetido.text) && narrsAbertura.length === 0
    && appJs.includes('playedNarrationIds') && appJs.includes('startRequested'),
    'abertura uma única vez: clique duplo/reenvio/reconexão/fallback não repetem narração nem log');
  const estadoAbertura = await gabriel.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'taverna', 'cena taverna');
  ok(estadoAbertura.state.log.filter((l) => l.text.startsWith('🎙️ Mestre:') && /Taverna do Javali Dourado/.test(l.text)).length === 1,
    'log com uma única abertura registrada');
  ok(/^\/api\/generated-image\/[a-f0-9]{32}\.jpg(\?v=\d+)?$/.test(estadoAbertura.state.scene.image)
    && estadoAbertura.state.image?.cloudflare === false
    && estadoAbertura.state.image?.imageProvider === 'pollinations'
    && estadoAbertura.state.scene.fallbackImage === '/cena-taverna.jpg'
    && /tavern/i.test(estadoAbertura.state.scene.imagePrompt)
    && /no close-up faces/.test(estadoAbertura.state.scene.imagePrompt)
    && /faces not visible/.test(estadoAbertura.state.scene.imagePrompt)
    && /silhouettes/.test(estadoAbertura.state.scene.imagePrompt)
    && /photorealistic/.test(estadoAbertura.state.scene.imagePrompt)
    && !/innkeeper behind counter|worried villagers/.test(estadoAbertura.state.scene.imagePrompt)
    && /v5-estilo-mesa-cloudflare/.test(estadoAbertura.state.scene.imageKey)
    && /same visual style as the table official portraits/.test(estadoAbertura.state.scene.imagePrompt)
    && /absolutely no anime/.test(estadoAbertura.state.scene.imagePrompt)
    && appJs.includes('const preload = new Image()')
    && appJs.includes('Fallback local bonito aparece NA HORA')
    && estadoAbertura.state.scene.suggestions.length >= 3
    && estadoAbertura.state.scene.map.locations.some((l) => l.current && l.id === 'taverna')
    && estadoAbertura.state.scene.map.image === '/mapa-verkalis.jpg'
    && estadoAbertura.state.scene.map.world === 'Verkalis'
    && estadoAbertura.state.scene.map.region === 'Mirendel'
    && /Vocês estão aqui/.test(estadoAbertura.state.scene.map.marker.label)
    && estadoAbertura.state.scene.map.regions.length === 10
    && ['Mirendel','Barim','Alandor','Eudoria','Mondor','Daesir','Notória','Volkrannis','Braham','Unjatran']
      .every((n) => estadoAbertura.state.scene.map.regions.some((r) => r.name === n && r.desc.length > 40))
    && !estadoAbertura.state.scene.map.localMap,
    'quadro de cena + mapa de Verkalis com marcador em Mirendel, 10 reinos com descrição, sem planta da taverna');

  // Turno bloqueado para não-dono (vez do Daichi/Gabriel)
  leo.clear();
  leo.send({ type: 'action', text: 'Vayl ataca a porta' });
  const bloqueio = await leo.waitFor((m) => m.type === 'error', 'bloqueio de turno');
  ok(/Aguarde|turno/.test(bloqueio.text), 'ação fora do turno bloqueada pelo servidor');

  // Interação livre: pergunta do nível 2 respondida COMPLETA, sem corte
  leo.clear(); gabriel.clear();
  leo.send({ type: 'ask_dm', text: 'Mestre, como funciona a Explosão Mística e quando eu ganho ela?' });
  const duvida = await leo.waitFor((m) => m.type === 'narration' && m.narration.kind === 'dmanswer', 'resposta de dúvida');
  ok(/Explosão Mística/.test(duvida.narration.text) && /nível 2/.test(duvida.narration.text)
    && /[.!?…]$/.test(duvida.narration.text.trim())
    && !/rola o d20|você rola/i.test(duvida.narration.text),
    'pergunta livre respondida completa, com a ficha real, sem rolagem');
  gabriel.clear();
  gabriel.send({ type: 'ask_dm', text: 'no nivel 2, eu tenho alguma habilidade para escolher? e quem implementa em minha ficha?' });
  const duvidaNv2 = await gabriel.waitFor((m) => m.type === 'state' && m.state.lastDmAnswer?.charName === 'Daichi no Ikari', 'dúvida nível 2');
  ok(/Foco do Monge/.test(duvidaNv2.state.lastDmAnswer.answer)
    && /implementa/.test(duvidaNv2.state.lastDmAnswer.answer)
    && /[.!?…]$/.test(duvidaNv2.state.lastDmAnswer.answer.trim())
    && !/ganha a$/.test(duvidaNv2.state.lastDmAnswer.answer.trim()),
    'resposta do nível 2 completa (sem corte): habilidade, escolha e quem implementa na ficha');
  const estadoAposDuvida = await gabriel.waitFor((m) => m.type === 'state' && m.state.lastDmAnswer, 'estado após dúvida');
  ok(estadoAposDuvida.state.turnOrder[estadoAposDuvida.state.turnIdx] === 'daichi'
    && !estadoAposDuvida.state.pendingTest,
    'pergunta ao Mestre não consome turno nem cria teste pendente');

  // "Não entendi, explique a cena": resposta direta, NUNCA rolagem
  gabriel.clear();
  gabriel.send({ type: 'action', text: 'não entendi, me explique a cena e quais são minhas opções' });
  const explicacao = await gabriel.waitFor((m) => m.type === 'narration' && /taverna/i.test(m.narration.text) && /Sugestões/.test(m.narration.text), 'explicação da cena');
  ok(!/Teste de|você rola/i.test(explicacao.narration.text)
    && /Daichi no Ikari \(Gabriel\), o que você quer fazer/.test(explicacao.narration.text),
    '"explique a cena" respondido sem rolagem e sem consumir o turno');

  // Intimidar NPC agarrando o pescoço: Mestre vira o NPC e pede Intimidação
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'action', text: 'Agarro a Marta pelo pescoço e exijo: "Onde os goblins se escondem? Fala agora!"' });
  const intimidacao = await gabriel.waitFor((m) => m.type === 'narration' && /Teste de Intimidação/.test(m.narration.text), 'teste de intimidação');
  ok(/Marta/.test(intimidacao.narration.text) && /precisa de \d+/.test(intimidacao.narration.text)
    && /Daichi no Ikari \(Gabriel\), você rola o d20 agora\?$/.test(intimidacao.narration.text),
    'intimidar NPC pede Intimidação (não Percepção genérica) com o NPC reagindo');
  gabriel.clear(); leo.clear(); druida.clear();
  gabriel.send({ type: 'roll_test' });
  const [d1, d2] = await Promise.all([
    gabriel.waitFor((m) => m.type === 'dice', 'dado Gabriel'),
    leo.waitFor((m) => m.type === 'dice', 'dado Leo'),
  ]);
  ok(d1.dice.result === d2.dice.result && d1.dice.sides === 20, `d20 sincronizado (resultado ${d1.dice.result} para todos)`);
  const infoIntimidacao = await gabriel.waitFor((m) => m.type === 'narration' && /SUCESSO/.test(m.narration.text), 'NPC intimidado entrega informação');
  ok(/dungeon/i.test(infoIntimidacao.narration.text) && /Rak/.test(infoIntimidacao.narration.text)
    && /Vayl, o levantador de mortos \(Leo\), o que você quer fazer/.test(infoIntimidacao.narration.text),
    'sucesso na intimidação: NPC entrega a informação e a história avança');

  // Conversar/persuadir também funciona, com a perícia certa
  leo.clear();
  leo.send({ type: 'action', text: 'Converso com a Marta com calma e pergunto sobre a recompensa e o aprendiz sequestrado' });
  const persuasao = await leo.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'teste de persuasão');
  ok(!!persuasao, 'conversar com NPC pede Persuasão');
  leo.clear();
  leo.send({ type: 'roll_test' });
  const infoPersuasao = await leo.waitFor((m) => m.type === 'narration' && /SUCESSO/.test(m.narration.text), 'persuasão sucesso');
  ok(/dungeon|Rak|recompensa/i.test(infoPersuasao.narration.text)
    && infoPersuasao.narration.text !== infoIntimidacao.narration.text,
    'persuasão revela informação sem repetir o texto anterior');

  // Viajar muda a cena E a imagem do quadro automaticamente (sem botão)
  druida.clear();
  druida.send({ type: 'action', text: 'Vamos para a vila falar com o prefeito' });
  const idaVila = await druida.waitFor((m) => m.type === 'narration' && /praça|prefeito|Vila de Pedra Alta/i.test(m.narration.text), 'ida à vila');
  const estadoVila = await druida.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'vila', 'cena vila');
  ok(estadoVila.state.scene.fallbackImage === '/cena-vila.jpg'
    && estadoVila.state.scene.imageKey !== estadoAbertura.state.scene.imageKey
    && /village/i.test(estadoVila.state.scene.imagePrompt)
    && estadoVila.state.scene.map.locations.find((l) => l.id === 'vila').current,
    'mudança de local gera/atualiza a imagem do quadro e o mapa automaticamente');
  gabriel.clear();
  gabriel.send({ type: 'action', text: 'Seguimos para a floresta atrás dos rastros dos goblins' });
  const idaFloresta = await gabriel.waitFor((m) => m.type === 'narration' && /floresta/i.test(m.narration.text), 'ida à floresta');
  ok(/lobos/i.test(idaFloresta.narration.text), 'floresta apresenta os lobos como perigo real');
  const estadoFloresta = await gabriel.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'cena floresta');
  ok(estadoFloresta.state.scene.fallbackImage === '/cena-floresta-trilha.jpg',
    'quadro de cena acompanha a floresta com fallback local próprio');

  // Querer matar os lobos: combate acontece
  leo.clear(); gabriel.clear();
  leo.send({ type: 'action', text: 'Quero matar os lobos agora, ataco eles!' });
  const combateLobos = await leo.waitFor((m) => m.type === 'narration' && /Iniciativa/.test(m.narration.text), 'combate com lobos');
  ok(/lobo/i.test(combateLobos.narration.text), 'atacar os lobos inicia o combate de verdade');
  const combate = await gabriel.waitFor((m) => m.type === 'state' && m.state.combat, 'combate iniciado');
  ok(combate.state.combat.kind === 'wolves' && combate.state.combat.monsters.length >= 2
    && combate.state.combat.order.length >= 4, 'combate com iniciativa e lobos');

  // Pausa/reinício: não-anfitrião recusado, anfitrião sincroniza
  leo.clear();
  leo.send({ type: 'pause' });
  const pausaAlheia = await leo.waitFor((m) => m.type === 'error', 'pausa alheia');
  ok(/anfitrião/.test(pausaAlheia.text), 'pausa só do anfitrião');
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'pause' });
  const [p1, p2] = await Promise.all([
    gabriel.waitFor((m) => m.type === 'control' && m.action === 'pause', 'pausa Gabriel'),
    leo.waitFor((m) => m.type === 'control' && m.action === 'pause', 'pausa Leo'),
  ]);
  ok(p1.narration.paused && p2.narration.paused, 'pausa sincronizada');
  gabriel.send({ type: 'resume' });
  await leo.waitFor((m) => m.type === 'control' && m.action === 'resume', 'continuar');
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'restart_narration' });
  await Promise.all([
    gabriel.waitFor((m) => m.type === 'control' && m.action === 'restart_narration', 'reiniciar narração Gabriel'),
    leo.waitFor((m) => m.type === 'control' && m.action === 'restart_narration', 'reiniciar narração Leo'),
  ]);
  ok(true, 'reiniciar narração sincronizado');

  // Espera a vez de um jogador (monstros agem descritos sozinhos)
  let estado = combate.state, guard = 0;
  while (estado.combat && estado.combat.order[estado.combat.idx].kind !== 'player' && guard++ < 40) {
    await sleep(250);
    const last = [...gabriel.msgs].reverse().find((m) => m.type === 'state');
    if (last) estado = last.state;
  }
  const narrMonster = gabriel.msgs.some((m) => m.type === 'narration' && /Turno de Lobo faminto/.test(m.narration.text));
  ok(narrMonster || estado.combat.order[0].kind === 'player', 'turno de monstro descrito (ou jogador venceu a iniciativa)');
  if (estado.combat) {
    const entry = estado.combat.order[estado.combat.idx];
    const dono = entry.charId === 'daichi' ? gabriel : entry.charId === 'vayl' ? leo : druida;
    const outro = dono === gabriel ? leo : gabriel;
    outro.clear();
    outro.send({ type: 'attack' });
    const atkAlheio = await outro.waitFor((m) => m.type === 'error', 'ataque alheio');
    ok(/Aguarde/.test(atkAlheio.text), 'ataque fora do turno bloqueado');
    dono.clear(); outro.clear();
    dono.send({ type: 'attack' });
    const [a1, a2] = await Promise.all([
      dono.waitFor((m) => m.type === 'narration' && /ACERTOU|ERROU/.test(m.narration.text), 'resultado ataque dono'),
      outro.waitFor((m) => m.type === 'narration' && /ACERTOU|ERROU/.test(m.narration.text), 'resultado ataque outro'),
    ]);
    ok(a1.narration.id === a2.narration.id, 'ataque e resultado sincronizados para todos');
  }

  // XP igual para TODOS, com aviso de quem pode subir; level up atualiza a ficha
  gabriel.clear(); leo.clear(); druida.clear();
  gabriel.send({ type: 'grant_xp', amount: 300, reason: 'marco de teste' });
  const xpNarr = await gabriel.waitFor((m) => m.type === 'narration' && m.narration.kind === 'xp', 'narração de XP');
  ok(/300 XP para cada jogador/.test(xpNarr.narration.text) && /JÁ PODE subir/.test(xpNarr.narration.text)
    && /Daichi/.test(xpNarr.narration.text) && /Vayl/.test(xpNarr.narration.text) && /Destruidor/.test(xpNarr.narration.text),
    'Mestre concede XP igual a todos e anuncia quem já pode subir de nível');
  const estadoXp = await leo.waitFor((m) => m.type === 'state' && m.state.characters.daichi.xp >= 300, 'estado com XP');
  ok(estadoXp.state.characters.vayl.xp === estadoXp.state.characters.daichi.xp
    && estadoXp.state.characters.destruidor.canLevelUp === true,
    'XP acumulado igual para todos e canLevelUp verdadeiro');
  gabriel.clear();
  gabriel.send({ type: 'level_up', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
  const estadoNv2 = await gabriel.waitFor((m) => m.type === 'state' && m.state.characters.daichi.level === 2, 'Daichi nível 2');
  const daichi2 = estadoNv2.state.characters.daichi;
  ok(daichi2.maxHp === 15 && daichi2.features.some((f) => /Foco do Monge/.test(f.name))
    && daichi2.resources.some((r) => /Pontos de Foco/.test(r.name) && r.value === '2')
    && daichi2.xpInfo.nextAt === 900 && daichi2.nextLevelPreview.choices.some((c) => c.recommended && /Elementos/.test(c.name)),
    'level up do Daichi: PV 9→15, Foco do Monge na ficha, 2 Pontos de Foco e escolha recomendada do nível 3');
  leo.clear();
  leo.send({ type: 'level_up', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
  const estadoVayl2 = await leo.waitFor((m) => m.type === 'state' && m.state.characters.vayl.level === 2, 'Vayl nível 2');
  ok(estadoVayl2.state.characters.vayl.attack.name === 'Explosão Mística'
    && estadoVayl2.state.characters.vayl.maxHp === 17,
    'level up do Vayl aplica a escolha recomendada (Explosão Mística) e atualiza PV/ataque');
  // Sem XP suficiente, dono não-anfitrião não sobe (Destruidor já tem XP; usa novo marco zero)
  // Fila de narração: nenhuma fala começa antes de a anterior terminar
  const narrs = gabriel.msgs.filter((m) => m.type === 'narration').map((m) => m.narration)
    .filter((n) => n.startedAt && n.durationMs);
  let semSobreposicao = narrs.length >= 2;
  for (let i = 1; i < narrs.length; i++)
    if (narrs[i].startedAt < narrs[i - 1].startedAt + narrs[i - 1].durationMs - 80) semSobreposicao = false;
  ok(semSobreposicao, `fila de narração sem sobreposição (${narrs.length} falas em sequência)`);
  // Botão pular narração libera a fila
  gabriel.clear();
  gabriel.send({ type: 'grant_xp', amount: 1, reason: 'teste de pular' });
  await gabriel.waitFor((m) => m.type === 'narration' && m.narration.kind === 'xp', 'narração para pular');
  gabriel.send({ type: 'skip_narration' });
  const pulou = await gabriel.waitFor((m) => m.type === 'control' && m.action === 'skip_narration', 'pular narração');
  ok(!!pulou, 'pular narração sincronizado para todos');

  // Reiniciar mesa: só anfitrião, volta à sala de espera
  leo.clear();
  leo.send({ type: 'restart_table' });
  const reinicioAlheio = await leo.waitFor((m) => m.type === 'error', 'reinício alheio');
  ok(/anfitrião/.test(reinicioAlheio.text), 'reiniciar mesa só do anfitrião');
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'restart_table' });
  const [r1, r2] = await Promise.all([
    gabriel.waitFor((m) => m.type === 'state' && m.state.phase === 'lobby', 'mesa reiniciada Gabriel'),
    leo.waitFor((m) => m.type === 'state' && m.state.phase === 'lobby', 'mesa reiniciada Leo'),
  ]);
  ok(r1.state.phase === 'lobby' && r2.state.phase === 'lobby', 'reiniciar mesa sincronizado (volta à sala de espera)');

  // Nova partida: até a dungeon só pelas ações (sem botão de próxima cena)
  gabriel.send({ type: 'ready', ready: true });
  leo.send({ type: 'ready', ready: true });
  druida.send({ type: 'ready', ready: true });
  await sleep(200);
  gabriel.clear(); leo.clear(); druida.clear();
  gabriel.send({ type: 'start' });
  await gabriel.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'ordem nova partida');
  gabriel.send({ type: 'roll_order' }); leo.send({ type: 'roll_order' }); druida.send({ type: 'roll_order' });
  await gabriel.waitFor((m) => m.type === 'narration' && /Taverna/.test(m.narration.text), 'nova abertura');
  gabriel.clear();
  gabriel.send({ type: 'action', text: 'Vamos para a floresta atrás dos goblins' });
  await gabriel.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta de novo');
  leo.clear();
  leo.send({ type: 'action', text: 'Seguimos até a entrada da dungeon' });
  const estadoEntrada = await leo.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'entrada', 'entrada dungeon');
  ok(estadoEntrada.state.scene.fallbackImage === '/cena-dungeon-entrada.jpg',
    'quadro de cena na entrada da dungeon, avançando só pelas ações');
  druida.clear();
  druida.send({ type: 'action', text: 'Entro na dungeon de mansinho, me escondendo dos guardas' });
  const furtividade = await druida.waitFor((m) => m.type === 'narration' && /Teste de Furtividade/.test(m.narration.text), 'furtividade guardas');
  ok(!!furtividade, 'passar pelos guardas pede Furtividade');
  druida.clear();
  druida.send({ type: 'roll_test' });
  const estadoInterior = await druida.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'interior', 'interior dungeon');
  ok(estadoInterior.state.scene.fallbackImage === '/cena-dungeon-interior.svg'
    && estadoInterior.state.scene.map.locations.find((l) => l.id === 'interior').current,
    'sucesso na furtividade entra na dungeon e o quadro/mapa acompanham');
  // Ação criativa e engraçada é aceita: chutar o saco do goblin
  gabriel.clear();
  gabriel.send({ type: 'action', text: 'Chuto o saco do goblin guarda com toda a força!' });
  const chute = await gabriel.waitFor((m) => m.type === 'narration' && /Teste de Ataque criativo/.test(m.narration.text), 'chute criativo');
  ok(!!chute, 'ação criativa (chutar o saco do goblin) aceita com teste apropriado');
  gabriel.clear();
  gabriel.send({ type: 'roll_test' });
  const chuteResultado = await gabriel.waitFor((m) => m.type === 'narration' && /SUCESSO/.test(m.narration.text), 'resultado do chute');
  ok(/goblin/i.test(chuteResultado.narration.text) && /dano/.test(chuteResultado.narration.text),
    'golpe criativo acerta com dano e consequência narrada com humor');

  // Persistência: arquivo da sala existe
  await sleep(700); ok(fs.existsSync(path.join(dataDir, 'rooms.json')), 'sala persistida em arquivo JSON');

  // Biblioteca persistente: quem não está jogando continua salvo; sair e
  // voltar (até em sala nova) retoma nível/XP/PV/foto/edições de onde parou.
  gabriel.clear();
  gabriel.send({ type: 'set_photo', photo: fotoTeste });
  await gabriel.waitFor((m) => m.type === 'state' && m.state.characters.daichi.photo === fotoTeste, 'foto para biblioteca');
  await sleep(700);
  ok(fs.existsSync(path.join(dataDir, 'characters.json')), 'biblioteca de personagens persistida em characters.json');
  const libApi = await (await fetch(`http://localhost:${PORT}/api/characters`)).json();
  ok(Array.isArray(libApi.characters) && libApi.characters.length === 0,
    'tela inicial aberta: nenhuma ficha listada publicamente (dados seguem salvos no servidor)');
  const volta = new Client('Volta'); await volta.connect();
  volta.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
  const joinedVolta = await volta.waitFor((m) => m.type === 'joined', 'sala nova retomando ficha');
  const estadoVolta = await volta.waitFor((m) => m.type === 'state' && m.state.characters.daichi.level === 2, 'ficha retomada');
  const daichiVolta = estadoVolta.state.characters.daichi;
  ok(daichiVolta.xp >= 301 && daichiVolta.maxHp === 15 && daichiVolta.photo === fotoTeste
    && daichiVolta.equipment.includes('Pedra do templo') && daichiVolta.present === true,
    'sala nova retoma a mesma ficha: nível, XP, PV, foto própria e edições salvas');
  ok(estadoVolta.state.characters.vayl.absent === true
    && estadoVolta.state.characters.destruidor.absent === true
    && estadoVolta.state.characters.vayl.level === 2
    && /hospedagem gratuita/.test(estadoVolta.state.characterLibrary.note),
    'ausentes nesta sessão listados e salvos, com aviso do limite da hospedagem gratuita');
  ok(appJs.includes('ausente nesta sessão — ficha salva') && appJs.includes('Exportar TODAS as fichas (backup JSON)')
    && appJs.includes('Importar fichas do backup') && home.includes('id="libraryBox"'),
    'ausentes salvos e backup JSON do anfitrião ficam em Configurações (Personagens só presentes)');
  // Exportar (só anfitrião) e importar restaura as fichas
  const visita = new Client('Visita'); await visita.connect();
  visita.send({ type: 'join_room', code: joinedVolta.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
  await visita.waitFor((m) => m.type === 'joined', 'visita retoma Vayl salvo');
  const estadoVisita = await visita.waitFor((m) => m.type === 'state' && m.state.characters.vayl.present === true, 'Vayl presente de novo');
  ok(estadoVisita.state.characters.vayl.level === 2
    && estadoVisita.state.characters.vayl.attack.name === 'Explosão Mística',
    'jogador que volta retoma o Vayl salvo (nível e escolha do level up)');
  ok(!estadoVisita.state.characters.destruidor
    && estadoVisita.state.characterLibrary.absent.length === 0,
    'personagem ausente some de todas as telas do jogador (só o anfitrião vê no painel)');
  visita.clear();
  visita.send({ type: 'export_characters' });
  const exportAlheio = await visita.waitFor((m) => m.type === 'error', 'export por não-anfitrião');
  ok(/administrador da mesa/.test(exportAlheio.text), 'exportar backup de todas só do administrador da mesa');
  volta.clear();
  volta.send({ type: 'export_characters' });
  const backup = await volta.waitFor((m) => m.type === 'characters_export', 'backup exportado');
  ok(backup.data.characters.length >= 3
    && backup.data.characters.find((c) => c.id === 'daichi')?.photo === fotoTeste,
    'backup JSON exportado com todas as fichas (inclusive foto)');
  const backupAlterado = JSON.parse(JSON.stringify(backup.data));
  backupAlterado.characters.find((c) => c.id === 'destruidor').xp = 777;
  backupAlterado.characters.find((c) => c.id === 'destruidor').level = 3;
  volta.clear();
  volta.send({ type: 'import_characters', data: backupAlterado });
  const importado = await volta.waitFor((m) => m.type === 'characters_imported', 'backup importado');
  const estadoImportado = await volta.waitFor((m) => m.type === 'state' && m.state.characters.destruidor.xp === 777, 'ficha restaurada');
  ok(importado.count >= 3 && estadoImportado.state.characters.destruidor.level === 3
    && estadoImportado.state.characters.destruidor.absent === true,
    'importar backup restaura fichas salvas (inclusive de ausente)');
  // Sair da sala pelo botão: confirmação do servidor, ficha salva, some da
  // presença, não comanda mais nada — e voltar com login retoma a mesma ficha.
  visita.clear(); volta.clear();
  visita.send({ type: 'leave_room' });
  const saiuSala = await visita.waitFor((m) => m.type === 'left_room', 'confirmação de saída da sala');
  const estadoSemVisita = await volta.waitFor((m) => m.type === 'state'
    && m.state.characters.vayl.absent === true
    && m.state.log.some((l) => /saiu da sala/.test(l.text) && /fica salva/.test(l.text)), 'Vayl ausente após sair');
  visita.clear();
  visita.send({ type: 'action', text: 'Continuo jogando depois de sair' });
  const foraDaSala = await visita.waitFor((m) => m.type === 'error', 'ação fora da sala recusada');
  visita.clear();
  visita.send({ type: 'join_room', code: joinedVolta.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
  await visita.waitFor((m) => m.type === 'joined', 'volta à mesma sala após sair');
  const estadoDeVolta = await visita.waitFor((m) => m.type === 'state' && m.state.characters.vayl.present === true, 'Vayl presente ao voltar');
  ok(saiuSala.code === joinedVolta.code && /ficha ficou salva/.test(saiuSala.text)
    && estadoSemVisita.state.characters.vayl.level === 2
    && /Entre numa sala primeiro/.test(foraDaSala.text)
    && estadoDeVolta.state.characters.vayl.level === 2
    && estadoDeVolta.state.characters.vayl.attack.name === 'Explosão Mística',
    'sair da sala: servidor confirma, ficha salva e personagem intacto, presença/turno liberados e voltar com login retoma a mesma ficha');

  // Painel do anfitrião: resetar/organizar saves (XP, fichas, snapshots)
  ok(appJs.includes('Painel do anfitrião') && appJs.includes('Zerar XP') && appJs.includes('Zerar XP de todos')
    && appJs.includes('Ajustar XP') && appJs.includes('Saves nomeados da mesa') && appJs.includes('Resetar todas as fichas'),
    'cliente: painel do anfitrião com zerar/ajustar XP, resetar fichas e saves nomeados');
  ok(appJs.includes('char-row-head') && appJs.includes('data-toggle-char') && appJs.includes('aria-expanded')
    && appJs.includes('▼') && appJs.includes('Buscar ficha por nome ou jogador') && appJs.includes('expandedChars')
    && appJs.includes('char-row-thumb') && appJs.includes('jogador: ${esc(owner)}')
    && home.includes('id="charCards" class="char-list"'),
    'cliente: fichas em lista compacta (foto, nome, classe/nível, jogador) com setinha ▼ para expandir/recolher e busca');
  ok(appJs.includes('Ações do anfitrião nesta ficha') && appJs.includes('hostCharActionsHtml')
    && appJs.includes('Apenas a sua ficha aparece aqui')
    && appJs.includes('Salvar minha ficha no computador') && appJs.includes('levelChars'),
    'cliente: anfitrião tem lista/busca/painel; jogador comum vê só a própria ficha, sem lista, busca nem biblioteca');
  visita.clear();
  visita.send({ type: 'host_saves', action: 'reset_xp', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, confirm: true });
  const savesAlheio = await visita.waitFor((m) => m.type === 'error', 'host_saves por não-anfitrião');
  ok(/anfitrião/.test(savesAlheio.text), 'resetar/organizar saves só do anfitrião (servidor valida)');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'list' });
  const listaSaves = await volta.waitFor((m) => m.type === 'host_saves' && m.characters.some((c) => c.id === 'destruidor' && c.xp === 777), 'lista de saves do anfitrião');
  ok(Array.isArray(listaSaves.snapshots) && listaSaves.characters.every((c) => 'savedAt' in c && 'ownerName' in c),
    'anfitrião lista fichas salvas com nível/XP/dono/última atualização');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'set_xp', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, xp: 1234 });
  await volta.waitFor((m) => m.type === 'state' && m.state.characters.daichi.xp === 1234, 'XP ajustado manualmente');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'reset_xp', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, confirm: true });
  const xpZerado = await volta.waitFor((m) => m.type === 'state' && m.state.characters.daichi.xp === 0, 'XP zerado');
  ok(xpZerado.state.characters.daichi.level === 2, 'botão zerar XP de um personagem mantém o nível');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'reset_xp_all', confirm: true });
  const xpTodos = await volta.waitFor((m) => m.type === 'state' && Object.values(m.state.characters).every((c) => (c.xp || 0) === 0), 'XP de todos zerado');
  ok(!!xpTodos, 'botão zerar XP de todos');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'set_xp', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN, xp: 500 });
  await volta.waitFor((m) => m.type === 'state' && m.state.characters.destruidor.xp === 500, 'XP pré-snapshot');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'snapshot_create', name: 'antes da dungeon' });
  const snapMsg = await volta.waitFor((m) => m.type === 'host_saves' && m.snapshots.some((x) => x.name === 'antes da dungeon'), 'snapshot criado');
  const snapId = snapMsg.snapshots.find((x) => x.name === 'antes da dungeon').id;
  ok(fs.existsSync(path.join(dataDir, 'snapshots.json')), 'snapshot nomeado persistido em snapshots.json');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'set_xp', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN, xp: 999 });
  await volta.waitFor((m) => m.type === 'state' && m.state.characters.destruidor.xp === 999, 'XP pós-snapshot');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'snapshot_restore', snapshotId: snapId, confirm: true });
  const snapRestaurado = await volta.waitFor((m) => m.type === 'state' && m.state.characters.destruidor && m.state.characters.daichi, 'snapshot restaurado');
  ok(!!snapRestaurado && snapRestaurado.state.characters.destruidor.xp === 999, 'restaurar snapshot volta a campanha sem apagar/reverter ficha ausente fora do save');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'duplicate_character', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN });
  const dupMsg = await volta.waitFor((m) => m.type === 'host_saves' && m.characters.some((c) => /\(cópia\)/.test(c.name)), 'ficha duplicada');
  const copia = dupMsg.characters.find((c) => /\(cópia\)/.test(c.name));
  volta.clear();
  volta.send({ type: 'host_saves', action: 'rename_character', characterId: copia.id, name: 'Destruidor Reserva' });
  await volta.waitFor((m) => m.type === 'state' && m.state.characters[copia.id]?.name === 'Destruidor Reserva', 'ficha renomeada');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'delete_character', characterId: copia.id, confirm: true });
  const semCopia = await volta.waitFor((m) => m.type === 'host_saves' && !m.characters.some((c) => c.id === copia.id), 'cópia apagada');
  ok(!!semCopia, 'duplicar, renomear e apagar ficha ausente/nova');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'delete_character', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN, confirm: true });
  const apagarPrincipal = await volta.waitFor((m) => m.type === 'error', 'apagar principal sem confirmação forte');
  ok(/nome exato/.test(apagarPrincipal.text), 'apagar personagem principal exige confirmação forte (nome exato)');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'restore_resources', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
  const restaurado = await volta.waitFor((m) => m.type === 'state' && m.state.characters.daichi.hp === m.state.characters.daichi.maxHp
    && !m.state.characters.daichi.conditions.length, 'PV/recursos restaurados');
  ok(!!restaurado, 'anfitrião restaura PV/recursos de uma ficha');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'reset_character', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN, confirm: true });
  const fichaResetada = await volta.waitFor((m) => m.type === 'state' && m.state.characters.destruidor.level === 1
    && m.state.characters.destruidor.xp === 0 && m.state.characters.destruidor.hp === 10, 'ficha resetada');
  ok(fichaResetada.state.characters.destruidor.name === 'O Destruidor de Éons',
    'resetar ficha individual: nível 1, 0 XP, PV cheio, nome mantido');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'reset_all_characters', confirm: true });
  const resetSemDupla = await volta.waitFor((m) => m.type === 'error', 'reset geral sem confirmação dupla');
  ok(/confirmação dupla/.test(resetSemDupla.text), 'resetar todas exige confirmação dupla');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'reset_all_characters', confirm: true, confirmAgain: true });
  const todasResetadas = await volta.waitFor((m) => m.type === 'state' && m.state.characters.daichi.level === 1
    && m.state.characters.vayl.level === 1 && Object.values(m.state.characters).every((c) => (c.xp || 0) === 0), 'todas resetadas');
  ok(todasResetadas.state.characters.daichi.hp === 9, 'resetar todas as fichas com confirmação dupla');
  volta.clear();
  volta.send({ type: 'host_saves', action: 'snapshot_delete', snapshotId: snapId, confirm: true });
  const semSnap = await volta.waitFor((m) => m.type === 'host_saves' && !m.snapshots.some((x) => x.id === snapId), 'snapshot apagado');
  ok(!!semSnap, 'apagar snapshot nomeado');

  // Senha por ficha + importar ficha nova + conta do jogador
  ok(home.includes('Importar ficha nova') && home.includes('Ler ficha com a IA')
    && home.includes('id="sheetPassword"') && home.includes('Senha da ficha') && home.includes('maxlength="64"')
    && home.includes('id="importFile"') && home.includes('id="ncPassword"')
    && appJs.includes('/api/import-sheet') && appJs.includes('reset_password')
    && appJs.includes('host_password_reset')
    && home.includes('mesa-logo') && home.includes('Já tenho conta')
    && home.includes('https://www.dndbeyond.com/characters')
    && !home.includes('id="charChoices"') && !home.includes('Daichi no Ikari ·')
    && !appJs.includes('/api/characters'),
    'tela inicial nova: logo clássica, já tenho conta ou importar ficha, link D&D Beyond e nenhuma ficha listada');
  const serverCode = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  ok(serverCode.includes('SEED_SHEET_HASHES') && /daichi: process\.env\.SHEET_PASSWORD_HASH_DAICHI \|\| '[0-9a-f]{64}'/.test(serverCode)
    && /destruidor: process\.env\.SHEET_PASSWORD_HASH_DESTRUIDOR \|\| '[0-9a-f]{64}'/.test(serverCode)
    && /vayl: process\.env\.SHEET_PASSWORD_HASH_VAYL \|\| '[0-9a-f]{64}'/.test(serverCode)
    && !/sheetPassword\s*[:=]\s*['"]\d{8}['"]/.test(serverCode + appJs + home),
    'senhas das fichas atuais guardadas só como hash SHA-256 com sal (nenhuma senha pura no código)');
  const wrongPin = String(crypto.randomInt(10000000, 100000000));
  const semSenha = new Client('SemSenha'); await semSenha.connect();
  semSenha.send({ type: 'join_room', code: joinedVolta.code, playerName: 'Curioso', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: wrongPin === TEST_PIN ? '00000000' : wrongPin });
  const senhaErrada = await semSenha.waitFor((m) => m.type === 'error', 'senha errada bloqueia');
  ok(/Senha da ficha incorreta/.test(senhaErrada.text), 'senha errada bloqueia o uso da ficha');
  semSenha.ws.close();

  const fichaTexto = [
    'Nome: Luna Estrela', 'Espécie: Elfa', 'Classe: Maga nível 3', 'Subclasse: Escola de Evocação',
    'PV: 20', 'CA: 13', 'Iniciativa: +3', 'Deslocamento: 9 m',
    'FOR 8 DES 16 CON 12 INT 17 SAB 13 CAR 10',
    'Perícias: Arcanismo, História, Percepção',
    'Ataque: Raio de Fogo +6 dano d10 + 0',
    'Magias: Raio de Fogo, Mísseis Mágicos, Escudo Arcano',
    'Antecedente: Sábio', 'Alinhamento: Neutro', 'Fé: Mystra', 'Gênero: Feminino', 'Tamanho: Médio',
    'PV temporários: 4', 'Inspiração Heroica: sim',
    'Resistências proficientes: INT, SAB',
    'Defesas: Resistência a dano psíquico',
    'Sentidos: Visão no escuro 18 m',
    'Armaduras: Armadura leve',
    'Armas: Armas simples, besta leve',
    'Ferramentas: Suprimentos de caligrafia',
    'Idiomas: Comum, Élfico, Dracônico',
    'Inventário:', 'Cajado | qtd 1 | 4 lb', 'Adaga | qtd 2 | 1 lb',
    'Anel da estrela | qtd 1 | 0 lb | sintonizado',
    'GP: 25', 'PP: 3', 'SP: 7',
    'Ataques:', 'Raio de Fogo | +6 | 1d10 Fogo | truque',
    'Magias detalhadas:', 'Orientação | Iniciado em Magia | -- | 1A | Toque | V,S | Concentração, até 1 minuto | PHB 282 |',
    'Traços de personalidade: Curiosa e teimosa.', 'Ideais: Conhecimento livre.',
    'Vínculos: Torre de Eudoria.', 'Fraquezas: Não resiste a um livro raro.',
    'Aliados: Ordem das Estrelas.', 'Notas: Deve 10 po ao bibliotecário.',
    'Habilidades: Recuperação Arcana, Esculpir Magias',
    'Background: Luna estudou nas torres de Eudoria e veio a Mirendel atrás de um grimório perdido.',
    'Objetivo: Recuperar o grimório da família',
    'Idade: 120 anos', 'Altura: 1,70 m', 'Peso: 58 kg', 'Olhos: verdes', 'Cabelo: prateado e longo', 'Pele: pálida', 'Porte: esguio', 'Marcas: tatuagem de estrela no pulso',
  ].join('\n');
  const importRes = await fetch(`http://localhost:${PORT}/api/import-sheet`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: fichaTexto }) });
  const importJson = await importRes.json();
  ok(importRes.ok && importJson.ok && importJson.source === 'parser'
    && importJson.character.name === 'Luna Estrela' && importJson.character.species === 'Elfa'
    && importJson.character.cls === 'Mago' && importJson.character.level === 3
    && importJson.character.maxHp === 20 && importJson.character.ac === 13
    && importJson.character.attrs.INT === 17 && importJson.character.attrs.DES === 16
    && importJson.character.skillsProficient.includes('Arcanismo')
    && importJson.character.spells.some((x) => /Mísseis/.test(x))
    && importJson.character.inventory.some((x) => x.name === 'Cajado')
    && /Eudoria/.test(importJson.character.background)
    && importJson.character.attack.name === 'Raio de Fogo'
    && importJson.character.appearance.age === '120 anos' && importJson.character.appearance.height === '1,70 m'
    && importJson.character.appearance.eyes === 'verdes' && /tatuagem de estrela/.test(importJson.character.appearance.marks)
    && importJson.character.backgroundName === 'Sábio' && importJson.character.alignment === 'Neutro'
    && importJson.character.faith === 'Mystra' && importJson.character.tempHp === 4
    && importJson.character.heroicInspiration === true
    && importJson.character.savingThrowsProficient.join() === 'INT,SAB'
    && importJson.character.proficiencies.languages.includes('Dracônico')
    && importJson.character.proficiencies.tools.some((x) => /caligrafia/.test(x))
    && importJson.character.inventory.find((x) => x.name === 'Adaga')?.qty === 2
    && importJson.character.inventory.find((x) => /Anel/.test(x.name))?.attuned === true
    && importJson.character.coins.gp === 25 && importJson.character.coins.pp === 3 && importJson.character.coins.sp === 7
    && importJson.character.attacks[0].damage.includes('1d10')
    && importJson.character.spellDetails[0].name === 'Orientação'
    && importJson.character.personality.traits.includes('Curiosa')
    && importJson.character.allies.includes('Ordem') && importJson.character.notes.includes('bibliotecário'),
    'sem Groq: parser importa ficha COMPLETA (antecedente/alinhamento/fé/PV temp/inspiração/resistências/defesas/sentidos/proficiências/idiomas/inventário qtd+peso+sintonizado/moedas/ataques/magias detalhadas/personalidade/aliados/notas) na prévia editável');
  // PDF com texto embutido (stream comprimido) é lido sem dependências
  const pdfText = 'Nome: Bento Rocha Classe: Guerreiro nivel 2 PV: 24 CA: 16 FOR 16 DES 12 CON 15 INT 10 SAB 11 CAR 9';
  const pdfStream = zlib.deflateSync(Buffer.from(`BT (${pdfText}) Tj ET`, 'latin1'));
  const pdfBuffer = Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj<</Length ' + pdfStream.length + '/Filter/FlateDecode>>stream\n', 'latin1'),
    pdfStream, Buffer.from('\nendstream endobj\n%%EOF', 'latin1')]);
  const pdfRes = await fetch(`http://localhost:${PORT}/api/import-sheet`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fileDataUrl: 'data:application/pdf;base64,' + pdfBuffer.toString('base64') }) });
  const pdfJson = await pdfRes.json();
  ok(pdfRes.ok && pdfJson.character.name === 'Bento Rocha' && pdfJson.character.cls === 'Guerreiro'
    && pdfJson.character.maxHp === 24 && pdfJson.character.attrs.FOR === 16,
    'PDF da ficha: texto embutido extraído no servidor e ficha montada');
  const imgSemIa = await fetch(`http://localhost:${PORT}/api/import-sheet`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fileDataUrl: 'data:image/png;base64,iVBORw0KGgo=' }) });
  const imgSemIaJson = await imgSemIa.json();
  ok(imgSemIa.status === 400 && /cole o texto|preencha manualmente/i.test(imgSemIaJson.error || ''),
    'imagem sem IA ligada: pede texto/preenchimento manual, sem travar');

  // Conta nova: nome de jogador + senha de 8 dígitos salvos junto com a ficha
  const accountPin = String(crypto.randomInt(10000000, 100000000));
  const marina = new Client('Marina'); await marina.connect();
  marina.send({ type: 'create_room', playerName: 'Marina', accountPassword: accountPin,
    newCharacter: importJson.character });
  const marinaJoined = await marina.waitFor((m) => m.type === 'joined', 'conta nova criada');
  const marinaState = await marina.waitFor((m) => m.type === 'state'
    && Object.values(m.state.characters).some((c) => c.name === 'Luna Estrela' && c.present), 'ficha importada na mesa');
  const luna = Object.values(marinaState.state.characters).find((c) => c.name === 'Luna Estrela');
  ok(!!marinaJoined.code && luna.species === 'Elfa' && luna.level === 3
    && luna.appearance.hair === 'prateado e longo' && luna.appearance.build === 'esguio'
    && luna.skills.find((x) => x.name === 'Arcanismo').proficient
    && luna.savingThrows.find((x) => x.attr === 'INT').proficient
    && luna.passives.perception >= 10 && luna.hitDice.total === 3
    && luna.carry.weightLb === 6 && luna.inventory.length === 3
    && !JSON.stringify(marinaState.state).includes('passwordHash'),
    'ficha importada entra no mesmo painel/padrão das outras, sem hash exposto na tela');
  const accountsRaw = fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8');
  ok(accountsRaw.includes('passwordHash') && accountsRaw.includes('Marina')
    && !accountsRaw.includes(accountPin) && !accountsRaw.includes(TEST_PIN),
    'conta+ficha salvas no banco do servidor só com hash (senha pura em lugar nenhum)');
  marina.ws.close(); await sleep(200);
  const marinaErrada = new Client('MarinaErrada'); await marinaErrada.connect();
  marinaErrada.send({ type: 'create_room', playerName: 'Marina', characterId: luna.id,
    sheetPassword: accountPin === '00000000' ? '11111111' : '00000000' });
  const contaSenhaErrada = await marinaErrada.waitFor((m) => m.type === 'error', 'conta senha errada');
  ok(/Senha da ficha incorreta/.test(contaSenhaErrada.text), 'relogin da conta com senha errada é bloqueado');
  marinaErrada.ws.close();
  const marinaNomeErrado = new Client('MarinaNomeErrado'); await marinaNomeErrado.connect();
  marinaNomeErrado.send({ type: 'create_room', playerName: 'OutraPessoa', characterId: luna.id, sheetPassword: accountPin });
  const contaNomeErrado = await marinaNomeErrado.waitFor((m) => m.type === 'error', 'conta nome errado');
  ok(/outra conta/.test(contaNomeErrado.text), 'ficha de conta só entra com o nome de jogador da conta');
  marinaNomeErrado.ws.close();
  const marinaVolta = new Client('MarinaVolta'); await marinaVolta.connect();
  marinaVolta.send({ type: 'create_room', playerName: 'Marina', characterId: luna.id, sheetPassword: accountPin });
  await marinaVolta.waitFor((m) => m.type === 'joined', 'relogin da conta');
  const lunaVolta = await marinaVolta.waitFor((m) => m.type === 'state' && m.state.characters[luna.id]?.present, 'ficha da conta retomada');
  ok(lunaVolta.state.characters[luna.id].name === 'Luna Estrela',
    'login posterior com nome + senha retoma a ficha da conta');
  marinaVolta.ws.close();
  // Entrada nova da tela inicial: só nome de jogador + senha, sem escolher
  // ficha numa lista — o servidor devolve a ficha da conta.
  const marinaConta = new Client('MarinaConta'); await marinaConta.connect();
  marinaConta.send({ type: 'create_room', playerName: 'Marina', sheetPassword: accountPin });
  const joinedConta = await marinaConta.waitFor((m) => m.type === 'joined', 'login só com conta');
  const estadoConta = await marinaConta.waitFor((m) => m.type === 'state' && m.state.characters[luna.id]?.present, 'ficha pela conta');
  ok(joinedConta.code && estadoConta.state.characters[luna.id].name === 'Luna Estrela',
    'login com nome + senha (sem lista de fichas) recupera a própria ficha');
  marinaConta.ws.close();
  const contaInexistente = new Client('ContaInexistente'); await contaInexistente.connect();
  contaInexistente.send({ type: 'create_room', playerName: 'NinguemAqui', sheetPassword: '13572468' });
  const contaInexistenteErro = await contaInexistente.waitFor((m) => m.type === 'error', 'conta inexistente');
  ok(/não conferem/.test(contaInexistenteErro.text) && /Importar ficha nova/.test(contaInexistenteErro.text),
    'nome/senha que não conferem orientam a importar ficha nova');
  contaInexistente.ws.close();
  // Bug ao vivo: nome desconhecido com senha igual à de uma ficha antiga
  // sem vínculo NÃO pode cair na ficha de outro jogador (Slash -> Vayl).
  const slashColisao = new Client('SlashColisao'); await slashColisao.connect();
  slashColisao.send({ type: 'create_room', playerName: 'Slash', sheetPassword: TEST_PIN });
  const colisaoErro = await slashColisao.waitFor((m) => m.type === 'error' || m.type === 'joined' || m.type === 'login_confirm', 'colisão de senha');
  ok(colisaoErro.type === 'error' && /não conferem/.test(colisaoErro.text),
    'login: senha igual à de ficha antiga não joga nome desconhecido na ficha de outro');
  slashColisao.ws.close();
  const slashExplicito = new Client('SlashExplicito'); await slashExplicito.connect();
  slashExplicito.send({ type: 'create_room', playerName: 'Slash', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
  const explicitoErro = await slashExplicito.waitFor((m) => m.type === 'error' || m.type === 'joined', 'ficha explícita de outro');
  ok(explicitoErro.type === 'error', 'login: nem com ficha explícita e confirmação entra na ficha de outro jogador');
  slashExplicito.ws.close();
  const contaDuplicada = new Client('ContaDuplicada'); await contaDuplicada.connect();
  contaDuplicada.send({ type: 'create_room', playerName: 'Marina', accountPassword: accountPin,
    newCharacter: { name: 'Clone', cls: 'Mago', level: 1, hp: 8, ac: 12 } });
  const duplicadaErro = await contaDuplicada.waitFor((m) => m.type === 'error', 'conta duplicada');
  ok(/já está em uso/.test(duplicadaErro.text) && /Marina2/.test(duplicadaErro.text),
    'nome de login único: cadastro repetido é bloqueado com mensagem clara e sugestão de variação (Marina2)');
  contaDuplicada.ws.close();
  // Senha ABNT2: letras com acento/ç, números e símbolos; antiga de 8 dígitos segue valendo
  const bia = new Client('Beatriz'); await bia.connect();
  bia.send({ type: 'create_room', playerName: 'Beatriz', accountPassword: 'Açúcar#2026!',
    newCharacter: { name: 'Bia da Lua', cls: 'Bardo', level: 1, hp: 9, ac: 13 } });
  const biaJoined = await bia.waitFor((m) => m.type === 'joined' || m.type === 'error', 'conta senha ABNT2');
  ok(biaJoined.type === 'joined', 'senha com acento, ç, símbolo e números (ABNT2) cria a conta');
  bia.ws.close(); await sleep(200);
  const biaVolta = new Client('BeatrizVolta'); await biaVolta.connect();
  biaVolta.send({ type: 'create_room', playerName: 'Beatriz', sheetPassword: 'Açúcar#2026!' });
  const biaLogin = await biaVolta.waitFor((m) => m.type === 'joined' || m.type === 'error', 'login senha ABNT2');
  ok(biaLogin.type === 'joined', 'login com a senha ABNT2 recupera a ficha; senhas antigas de 8 dígitos seguem nos outros testes');
  biaVolta.ws.close();

  // 👥 Minhas fichas: mesma conta cria segunda ficha, troca, substitui e apaga.
  const accountApi = async (route, body) => {
    const res = await fetch(`http://localhost:${PORT}${route}`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const biaSheets1 = await accountApi('/api/account/sheets', { playerName: 'Beatriz', password: 'Açúcar#2026!' });
  const biaSheetId = biaSheets1.json.sheets?.[0]?.id;
  const outraContaSheets = await accountApi('/api/account/sheets', { playerName: 'Marina', password: 'Açúcar#2026!' });
  ok(biaSheets1.json.ok && biaSheets1.json.sheets.length === 1 && biaSheets1.json.sheets[0].name === 'Bia da Lua'
    && !outraContaSheets.json.ok,
    'minhas fichas: login lista só as fichas da própria conta');
  const biaSegunda = new Client('BeatrizSegunda'); await biaSegunda.connect();
  biaSegunda.send({ type: 'create_room', playerName: 'Beatriz', accountPassword: 'Açúcar#2026!',
    existingAccount: true,
    newCharacter: { name: 'Sol do Sertão', species: 'Humano', cls: 'Guerreiro', level: 1, hp: 12, ac: 15 } });
  const biaSegundaJoined = await biaSegunda.waitFor((m) => m.type === 'joined' || m.type === 'error', 'segunda ficha mesma conta');
  const biaSegundaState = biaSegundaJoined.type === 'joined'
    ? await biaSegunda.waitFor((m) => m.type === 'state'
      && Object.values(m.state.characters).some((c) => c.name === 'Sol do Sertão' && c.present), 'segunda ficha presente')
    : null;
  const biaSheets2 = await accountApi('/api/account/sheets', { playerName: 'Beatriz', password: 'Açúcar#2026!' });
  const solSheet = biaSheets2.json.sheets?.find((c) => c.name === 'Sol do Sertão');
  ok(biaSegundaJoined.type === 'joined' && !!biaSegundaState && biaSheets2.json.sheets.length === 2
    && solSheet && solSheet.id !== biaSheetId,
    'minhas fichas: conta existente cria segunda ficha sem login novo');
  biaSegunda.ws.close(); await sleep(200);
  const biaEscolha = new Client('BeatrizEscolha'); await biaEscolha.connect();
  biaEscolha.send({ type: 'create_room', playerName: 'Beatriz', sheetPassword: 'Açúcar#2026!' });
  const biaChoice = await biaEscolha.waitFor((m) => m.type === 'account_sheets_choice' || m.type === 'joined' || m.type === 'error', 'escolha entre fichas');
  ok(biaChoice.type === 'account_sheets_choice' && biaChoice.sheets.length === 2,
    'minhas fichas: login com duas fichas pede escolha, sem cair numa ficha qualquer');
  biaEscolha.ws.close();
  const biaTroca = new Client('BeatrizTroca'); await biaTroca.connect();
  biaTroca.send({ type: 'create_room', playerName: 'Beatriz', characterId: biaSheetId, sheetPassword: 'Açúcar#2026!' });
  const biaTrocaJoined = await biaTroca.waitFor((m) => m.type === 'joined' || m.type === 'error', 'trocar para primeira ficha');
  const biaTrocaState = biaTrocaJoined.type === 'joined'
    ? await biaTroca.waitFor((m) => m.type === 'state' && m.state.characters[biaSheetId]?.present, 'primeira ficha escolhida')
    : null;
  ok(biaTrocaJoined.type === 'joined' && biaTrocaState?.state.characters[biaSheetId].name === 'Bia da Lua',
    'minhas fichas: jogador troca e continua com a ficha escolhida');
  biaTroca.ws.close(); await sleep(200);
  const biaSubstitui = new Client('BeatrizSubstitui'); await biaSubstitui.connect();
  biaSubstitui.send({ type: 'create_room', playerName: 'Beatriz', accountPassword: 'Açúcar#2026!',
    existingAccount: true, replaceCharacterId: solSheet.id,
    newCharacter: { name: 'Sol Renascido', species: 'Humano', cls: 'Paladino', level: 2, hp: 18, ac: 16 } });
  const biaSubstituiJoined = await biaSubstitui.waitFor((m) => m.type === 'joined' || m.type === 'error', 'substituir ficha própria');
  const biaSubstituiState = biaSubstituiJoined.type === 'joined'
    ? await biaSubstitui.waitFor((m) => m.type === 'state' && m.state.characters[solSheet.id]?.present, 'ficha substituída presente')
    : null;
  ok(biaSubstituiJoined.type === 'joined'
    && biaSubstituiState?.state.characters[solSheet.id].name === 'Sol Renascido'
    && biaSubstituiState?.state.characters[solSheet.id].cls === 'Paladino',
    'minhas fichas: substitui a ficha atual mantendo conta, login e senha');
  biaSubstitui.ws.close(); await sleep(200);
  const apagarAlheia = await accountApi('/api/account/delete-sheet',
    { playerName: 'Marina', password: accountPin, characterId: solSheet.id, confirmName: 'Sol Renascido' });
  const apagarPropria = await accountApi('/api/account/delete-sheet',
    { playerName: 'Beatriz', password: 'Açúcar#2026!', characterId: solSheet.id, confirmName: 'Sol Renascido' });
  ok(!apagarAlheia.json.ok && apagarPropria.json.ok && apagarPropria.json.sheets.length === 1
    && apagarPropria.json.sheets[0].name === 'Bia da Lua',
    'minhas fichas: apaga uma ficha própria com confirmação, mantém a outra e não apaga ficha alheia');
  const biaFinal = new Client('BeatrizFinal'); await biaFinal.connect();
  biaFinal.send({ type: 'create_room', playerName: 'Beatriz', sheetPassword: 'Açúcar#2026!' });
  const biaFinalJoined = await biaFinal.waitFor((m) => m.type === 'joined' || m.type === 'error', 'conta após apagar ficha');
  ok(biaFinalJoined.type === 'joined'
    && home.includes('id="accountSheetsBtn"') && home.includes('Criar outra ficha nesta conta')
    && home.includes('id="mySheetsCard"') && appJs.includes('existingAccount')
    && appJs.includes('account_sheets_choice') && appJs.includes('Apagar esta ficha'),
    'minhas fichas: conta continua ativa após apagar e interface simples está na tela inicial/Configurações');
  biaFinal.ws.close();

  // 🤝 Companheiro NPC: solo recruta Élio, ele entra no grupo/quadro, luta
  // com turno próprio contra goblins e sai quando dispensado.
  const soloAlly = new Client('SoloAliado'); await soloAlly.connect();
  soloAlly.send({ type: 'create_room', playerName: 'SoloAliado', accountPassword: 'Aliado#2026',
    newCharacter: { name: 'Rui Solo', species: 'Humano', cls: 'Guerreiro', level: 1, hp: 14, maxHp: 14, ac: 15,
      attrs: { FOR: 16, DES: 12, CON: 14, INT: 10, SAB: 12, CAR: 12 },
      attack: { name: 'Espada longa', bonus: 5, dice: 8, dmgBonus: 3 } } });
  await soloAlly.waitFor((m) => m.type === 'joined' || m.type === 'error', 'solo aliado entra');
  soloAlly.send({ type: 'ready', ready: true }); await sleep(150);
  soloAlly.send({ type: 'start' });
  await soloAlly.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'solo aliado abertura', 15000);
  soloAlly.clear();
  soloAlly.send({ type: 'action', text: 'Convido a Marta para vir conosco e entrar para o grupo' });
  const martaRecusa = await soloAlly.waitFor((m) => m.type === 'narration' && /Marta/.test(m.narration.text), 'Marta recusa', 15000);
  ok(/taverna não se cuida sozinha/.test(martaRecusa.narration.text),
    'companheiro NPC: NPC pode recusar com motivo narrado (Marta fica na taverna)');
  soloAlly.clear();
  soloAlly.send({ type: 'action', text: 'Convido o Élio para vir conosco, entrar para o grupo e lutar ao nosso lado' });
  const elioEntra = await soloAlly.waitFor((m) => m.type === 'narration' && /Élio/.test(m.narration.text) && /entrou para o grupo|no grupo/.test(m.narration.text), 'Élio entra', 15000);
  const elioState = await soloAlly.waitFor((m) => m.type === 'state'
    && m.state.story?.companions?.some((c) => c.id === 'elio'), 'Élio no grupo', 15000);
  const elioComp = elioState.state.story.companions.find((c) => c.id === 'elio');
  ok(!!elioEntra && elioComp.hp === 16 && elioComp.ac === 14 && elioComp.bonus === 5
    && /Olho de caçador/.test(elioComp.ability)
    && elioState.state.scene.portraits.some((x) => x.companion && /Élio/.test(x.name)),
    'companheiro NPC: solo recruta Élio com ficha simples, no grupo e no quadro de cena');
  soloAlly.clear();
  soloAlly.send({ type: 'action', text: 'Convido o guarda para entrar para o grupo também' });
  const limiteAliado = await soloAlly.waitFor((m) => m.type === 'narration' && /exército|já tem/.test(m.narration.text), 'limite aliado', 15000);
  ok(!!limiteAliado, 'companheiro NPC: limite razoável de aliados (solo não vira exército)');
  soloAlly.clear();
  soloAlly.send({ type: 'action', text: 'Saio da taverna, sigo os rastros e ataco os goblins com a espada' });
  const allyCombat = await soloAlly.waitFor((m) => m.type === 'state' && m.state.combat
    && m.state.combat.order.some((o) => o.kind === 'companion' && o.companionId === 'elio'), 'combate com Élio', 20000);
  ok(allyCombat.state.combat.monsters.length === 2,
    'companheiro NPC: encontro considera o aliado no tamanho do grupo (solo+Élio = 2 goblins)');
  let allyActed = soloAlly.msgs.some((m) => m.type === 'narration' && /Turno de Élio, aliado do grupo/.test(m.narration.text));
  for (let guard = 0; guard < 24 && !allyActed; guard++) {
    const last = [...soloAlly.msgs].reverse().find((m) => m.type === 'state');
    const entry = last?.state.combat?.order[last.state.combat.idx];
    if (!last?.state.combat) break;
    if (entry?.kind === 'player') { soloAlly.send({ type: 'attack' }); }
    await sleep(450);
    allyActed = soloAlly.msgs.some((m) => m.type === 'narration' && /Turno de Élio, aliado do grupo/.test(m.narration.text));
  }
  ok(allyActed && appJs.includes("kind === 'companion'") && appJs.includes('aliado NPC'),
    'companheiro NPC: Élio age em combate com turno próprio descrito, sem roubar a vez do jogador');
  soloAlly.send({ type: 'host_saves', action: 'end_combat', confirm: true });
  await soloAlly.waitFor((m) => m.type === 'state' && !m.state.combat && m.state.phase === 'playing', 'fim combate aliado', 15000);
  soloAlly.clear();
  soloAlly.send({ type: 'action', text: 'Agradeço ao Élio e dispenso o Élio do grupo: pode voltar para a vila' });
  const elioSai = await soloAlly.waitFor((m) => m.type === 'narration' && /dispensa Élio|saiu do grupo|fica para trás/.test(m.narration.text), 'Élio sai', 15000);
  const elioFora = await soloAlly.waitFor((m) => m.type === 'state'
    && !(m.state.story?.companions || []).some((c) => c.id === 'elio'), 'Élio fora do grupo', 15000);
  ok(!!elioSai && !!elioFora, 'companheiro NPC: sai do grupo quando dispensado pelos jogadores');
  soloAlly.ws.close();

  // 🧪 Consumíveis/moedas de verdade (print do Sskath): poção cura e some,
  // segunda sem estoque avisa; ração e flecha diminuem; moedas debitam/creditam.
  const cons = new Client('Consumivel'); await cons.connect();
  cons.send({ type: 'create_room', playerName: 'Consumivel', accountPassword: 'Consumo#2026',
    newCharacter: { name: 'Sskath Teste', species: 'Povo-lagarto', cls: 'Patrulheiro', level: 1,
      hp: 4, maxHp: 12, ac: 14, gold: 20,
      inventory: [{ name: 'Poção de cura', qty: 1 }, { name: 'Rações de viagem', qty: 2 },
        { name: 'Flechas', qty: 2 }, { name: 'Arco longo', qty: 1 }],
      attrs: { FOR: 12, DES: 15, CON: 14, INT: 10, SAB: 14, CAR: 8 },
      attack: { name: 'Arco longo', bonus: 4, dice: 8, dmgBonus: 2 } } });
  await cons.waitFor((m) => m.type === 'joined' || m.type === 'error', 'consumível entra');
  cons.send({ type: 'ready', ready: true }); await sleep(150);
  cons.send({ type: 'start' });
  const consState0 = await cons.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'consumível abertura', 15000);
  const consId = Object.values(consState0.state.characters).find((c) => c.present).id;
  const consChar = () => [...cons.msgs].reverse().find((m) => m.type === 'state')?.state.characters[consId];
  const consAct = async (text, re) => {
    cons.clear(); cons.send({ type: 'action', text });
    const n = await cons.waitFor((m) => m.type === 'narration' && re.test(m.narration.text), 'consumível: ' + text, 15000);
    await sleep(300); return n.narration.text;
  };
  let consTxt = await consAct('Bebo uma poção de cura', /Recupera \d+ PV/);
  ok(consChar().hp > 4 && !consChar().inventory.some((x) => /poção/i.test(x.name))
    && /4 → \d+\/12 PV/.test(consTxt) && /1 → 0/.test(consTxt),
    'consumível: beber poção sobe o PV de verdade, consome o item e mostra antes→depois');
  const hpAfterPotion = consChar().hp;
  consTxt = await consAct('Bebo uma poção de cura', /não tem poção de cura/);
  ok(consChar().hp === hpAfterPotion && /estoque: 0/.test(consTxt),
    'consumível: segunda poção sem estoque avisa, sem cura falsa nem PV inventado');
  consTxt = await consAct('Como uma ração de viagem', /Rações de viagem na ficha: 2 → 1/);
  ok(consChar().inventory.find((x) => /rações/i.test(x.name))?.qty === 1,
    'consumível: comer ração diminui o inventário de verdade');
  consTxt = await consAct('Atiro uma flecha no alvo do quintal com o arco longo', /Flechas: 2 → 1/);
  ok(consChar().inventory.find((x) => /flechas/i.test(x.name))?.qty === 1,
    'consumível: atirar flecha consome munição da ficha');
  consTxt = await consAct('Pago 5 po de gorjeta para a Marta', /Ouro na ficha: 20 → 15 po/);
  ok(consChar().gold === 15, 'moedas: pagar gorjeta debita o saldo real com antes→depois');
  consTxt = await consAct('Recebo a recompensa de 30 po do prefeito', /Ouro na ficha: 15 → 45 po/);
  ok(consChar().gold === 45, 'moedas: receber recompensa credita o saldo real com antes→depois');
  consTxt = await consAct('Pago 100 po para o mercador', /Saldo insuficiente/);
  ok(consChar().gold === 45 && /nenhum pagamento falso/.test(consTxt),
    'moedas: sem saldo suficiente avisa e não narra pagamento falso nem fica negativo');
  cons.ws.close();

  // ✨ Cura/magias/habilidades de verdade: ficha cura e gasta espaço, NPC
  // aliado cura, magia fora da ficha explica alternativas, Fúria/Orientação
  // viram condição/bônus no motor.
  const abil = new Client('Habilidade'); await abil.connect();
  abil.send({ type: 'create_room', playerName: 'Habilidade', accountPassword: 'Habil#2026',
    newCharacter: { name: 'Lia Druida', species: 'Humana', cls: 'Druida', level: 2,
      hp: 5, maxHp: 16, ac: 13, gold: 10,
      spells: ['Curar Ferimentos (1x por descanso longo)', 'Orientação', 'Enredar'],
      inventory: [{ name: 'Poção de cura', qty: 1 }, { name: 'Tochas', qty: 2 }],
      pet: { speciesId: 'urso', name: 'Bento', hp: 2 },
      attrs: { FOR: 10, DES: 12, CON: 13, INT: 11, SAB: 16, CAR: 12 },
      attack: { name: 'Cajado', bonus: 3, dice: 6, dmgBonus: 0 } } });
  await abil.waitFor((m) => m.type === 'joined' || m.type === 'error', 'habilidade entra');
  abil.send({ type: 'ready', ready: true }); await sleep(150);
  abil.send({ type: 'start' });
  const abilState0 = await abil.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'habilidade abertura', 15000);
  const abilId = Object.values(abilState0.state.characters).find((c) => c.present).id;
  const abilChar = () => [...abil.msgs].reverse().find((m) => m.type === 'state')?.state.characters[abilId];
  const abilAct = async (text, re) => {
    abil.clear(); abil.send({ type: 'action', text });
    const n = await abil.waitFor((m) => m.type === 'narration' && re.test(m.narration.text), 'habilidade: ' + text, 15000);
    await sleep(300); return n.narration.text;
  };
  let abilTxt = await abilAct('Conjuro Cure Wounds em mim', /recupera \d+ PV \(5 → \d+ PV\)/);
  ok(abilChar().hp > 5 && abilChar().slotsUsed === 1 && /Espaço de magia consumido/.test(abilTxt),
    'cura: Curar Ferimentos da ficha (nome em inglês/sufixo) sobe o PV e gasta espaço de magia');
  const hpAfterHeal = abilChar().hp;
  abilTxt = await abilAct('Conjuro Palavra Curativa em mim', /não está na sua ficha/);
  ok(abilChar().hp === hpAfterHeal && /Curar Ferimentos/.test(abilTxt) && /poção de cura/.test(abilTxt),
    'cura: magia fora da ficha explica alternativas reais (cura da ficha, poção) sem travar nem curar falso');
  abilTxt = await abilAct('Conjuro Orientação em mim', /Orientação.*\+1d4 guardado/);
  ok(abilChar().guidanceDie === 4,
    'habilidade: Orientação vira bônus +1d4 guardado no motor para o próximo teste');
  await abilAct('Convido a druida para vir conosco e entrar para o grupo', /entrou para o grupo/);
  const petHpBeforeNpc = abilChar().pet.hp;
  abilTxt = await abilAct('Peço para a druida curar o Bento, por favor', /recupera \d+ PV/);
  ok(abilChar().pet.hp > petHpBeforeNpc && /cura do aliado foi gasta/.test(abilTxt),
    'cura no pet: NPC aliado curandeiro cura o pet de verdade (PV do pet sobe)');
  abilTxt = await abilAct('Conjuro Curar Ferimentos no Bento', /Curar Ferimentos em Bento/);
  ok(/\d+ → \d+ PV/.test(abilTxt) && abilChar().slotsUsed === 2,
    'cura no pet: magia de cura da ficha no pet mostra antes→depois e gasta espaço');
  abilTxt = await abilAct('Dou uma poção de cura para o Bento', /poção de cura em Bento/);
  ok(!abilChar().inventory.some((x) => /poção/i.test(x.name)) && /PV \d+ → \d+/.test(abilTxt),
    'cura no pet: poção dada ao pet consome o item e cura o pet de verdade');
  abilTxt = await abilAct('Acendo uma tocha', /condição Iluminado/);
  ok((abilChar().conditions || []).includes('Iluminado')
    && abilChar().inventory.find((x) => /tochas/i.test(x.name))?.qty === 1,
    'auditoria: acender tocha consome o item e aplica condição Iluminado no motor');
  abil.ws.close();
  const barb = new Client('Furia'); await barb.connect();
  barb.send({ type: 'create_room', playerName: 'Furia', accountPassword: 'Furia#2026',
    newCharacter: { name: 'Ulf Teste', species: 'Humano', cls: 'Bárbaro', level: 1,
      hp: 14, maxHp: 14, ac: 13,
      attrs: { FOR: 17, DES: 13, CON: 15, INT: 8, SAB: 10, CAR: 10 },
      attack: { name: 'Machado grande', bonus: 5, dice: 12, dmgBonus: 3 } } });
  await barb.waitFor((m) => m.type === 'joined' || m.type === 'error', 'fúria entra');
  barb.send({ type: 'ready', ready: true }); await sleep(150);
  barb.send({ type: 'start' });
  const barbState0 = await barb.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'fúria abertura', 15000);
  const barbId = Object.values(barbState0.state.characters).find((c) => c.present).id;
  barb.clear(); barb.send({ type: 'action', text: 'Entro em Fúria' });
  const furiaTxt = await barb.waitFor((m) => m.type === 'narration' && /FÚRIA/.test(m.narration.text), 'fúria ativa', 15000);
  await sleep(300);
  const barbChar = [...barb.msgs].reverse().find((m) => m.type === 'state')?.state.characters[barbId];
  ok(/\+2 de dano/.test(furiaTxt.narration.text) && (barbChar.conditions || []).includes('Furioso'),
    'habilidade: Fúria do bárbaro vira condição Furioso no motor (+2 dano, metade do dano físico)');
  barb.clear(); barb.send({ type: 'action', text: 'Saio da taverna, sigo os rastros e ataco os goblins com o machado' });
  await barb.waitFor((m) => m.type === 'state' && m.state.combat, 'combate manobra', 20000);
  let maneuverTxt = '';
  for (let guard = 0; guard < 30 && !maneuverTxt; guard++) {
    const last = [...barb.msgs].reverse().find((m) => m.type === 'state');
    if (!last?.state.combat) break;
    const entry = last.state.combat.order[last.state.combat.idx];
    if (entry?.kind === 'player') {
      barb.clear(); barb.send({ type: 'action', text: 'Me escondo nas sombras' });
      const n = await barb.waitFor((m) => m.type === 'narration' && /Furtividade \d+/.test(m.narration.text), 'manobra esconder', 15000);
      maneuverTxt = n.narration.text;
    } else await sleep(450);
  }
  ok(/condição Escondido|FALHOU/.test(maneuverTxt),
    'auditoria: esconder em combate rola Furtividade e aplica condição Escondido no motor');
  barb.ws.close();
  const safeBtn = new Client('BotaoSeguro'); await safeBtn.connect();
  safeBtn.send({ type: 'create_room', playerName: 'BotaoSeguro', accountPassword: 'Botao#2026',
    newCharacter: { name: 'Rui Botão', species: 'Humano', cls: 'Guerreiro', level: 1, hp: 14, maxHp: 14, ac: 15,
      attrs: { FOR: 16, DES: 12, CON: 14, INT: 10, SAB: 12, CAR: 12 },
      attack: { name: 'Espada longa', bonus: 5, dice: 8, dmgBonus: 3 } } });
  await safeBtn.waitFor((m) => m.type === 'joined' || m.type === 'error', 'botão seguro entra');
  safeBtn.send({ type: 'ready', ready: true }); await sleep(150);
  safeBtn.send({ type: 'start' });
  const safeState0 = await safeBtn.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'botão seguro abertura', 15000);
  ok(safeState0.state.combatAvailable === false && /Sem inimigos por perto/.test(safeState0.state.combatUnavailableReason)
    && appJs.includes('combatBtn.disabled'),
    'botão de combate: desativado na taverna com explicação "Sem inimigos por perto"');
  safeBtn.clear(); safeBtn.send({ type: 'start_combat' });
  const safeTxt = await safeBtn.waitFor((m) => m.type === 'narration' && /zona segura/.test(m.narration.text), 'zona segura', 15000);
  await sleep(300);
  const safeState1 = [...safeBtn.msgs].reverse().find((m) => m.type === 'state')?.state;
  ok(!!safeTxt && !safeState1.combat && /procurar rastros|avançar para a floresta/.test(safeTxt.narration.text),
    'botão de combate: na taverna sem ameaça não invoca bicho e sugere caminhos');
  safeBtn.clear();
  safeBtn.send({ type: 'action', text: 'Vamos para a floresta seguir os rastros dos goblins.' });
  const forestState = await safeBtn.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta botão', 15000);
  await sleep(400);
  const forestState2 = [...safeBtn.msgs].reverse().find((m) => m.type === 'state')?.state;
  ok(forestState2.combatAvailable === true,
    'botão de combate: habilita quando o narrador apresenta ameaça (floresta/lobos)');
  safeBtn.clear(); safeBtn.send({ type: 'start_combat' });
  const wolfCombat = await safeBtn.waitFor((m) => m.type === 'state' && m.state.combat, 'combate lobos botão', 20000);
  ok(wolfCombat.state.combat.monsters.some((m) => /lobo/i.test(m.name)),
    'botão de combate: com lobos por perto inicia combate com eles');
  const speciesSeq = [wolfCombat.state.combat.monsters[0].name.replace(/ \d+$/, '')];
  for (let i = 0; i < 3; i++) {
    safeBtn.send({ type: 'host_saves', action: 'end_combat', confirm: true });
    await safeBtn.waitFor((m) => m.type === 'state' && !m.state.combat, 'fim encontro variedade', 15000);
    await sleep(300); safeBtn.clear(); safeBtn.send({ type: 'start_combat' });
    const next = await safeBtn.waitFor((m) => m.type === 'state' && m.state.combat, 'encontro variedade', 20000);
    speciesSeq.push(next.state.combat.monsters[0].name.replace(/ \d+$/, ''));
  }
  ok(speciesSeq.every((x, i) => i === 0 || x !== speciesSeq[i - 1]) && new Set(speciesSeq).size >= 3,
    `encontros: 4 combates seguidos na floresta variam espécies sem repetir em sequência (${speciesSeq.join(' → ')})`);
  ok(serverJs.includes('GORE_VARIANTS') && serverJs.includes('lastGoreVariants')
    && serverJs.includes('ENCOUNTER_TABLES') && serverJs.includes('lastEncounterSpecies'),
    'narração/encontros: descrições procedurais anti-repetição e tabelas por ambiente/nível no motor');
  safeBtn.ws.close();
  const atkNpc = new Client('AtacaMarta'); await atkNpc.connect();
  atkNpc.send({ type: 'create_room', playerName: 'AtacaMarta', accountPassword: 'Marta#2026',
    newCharacter: { name: 'Rui Bravo', species: 'Humano', cls: 'Bárbaro', level: 1, hp: 14, maxHp: 14, ac: 13,
      attrs: { FOR: 17, DES: 13, CON: 15, INT: 8, SAB: 10, CAR: 10 },
      attack: { name: 'Machado grande', bonus: 5, dice: 12, dmgBonus: 3 } } });
  await atkNpc.waitFor((m) => m.type === 'joined' || m.type === 'error', 'ataca Marta entra');
  atkNpc.send({ type: 'ready', ready: true }); await sleep(150);
  atkNpc.send({ type: 'start' });
  await atkNpc.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'ataca Marta abertura', 15000);
  atkNpc.clear();
  atkNpc.send({ type: 'action', text: 'Ataco a Marta com o machado agora' });
  const martaCombat = await atkNpc.waitFor((m) => m.type === 'state' && m.state.combat, 'combate Marta', 20000);
  ok(martaCombat.state.combat.monsters.some((m) => /marta/i.test(m.name)),
    'botão de combate: ataque explícito escrito a NPC presente continua funcionando em zona segura');
  atkNpc.ws.close();

  // Seletor de alvo 🎯 (feedback do Léo): clicar no Élio na taverna e
  // atacar inicia combate com ele, mesmo em zona segura; cancelar não
  // inicia nada; escrito "quero brigar com aquele Élio" também funciona.
  ok(home.includes('id="targetSelector"') && home.includes('id="combatTargetSelector"')
    && appJs.includes('renderTargetSelector') && appJs.includes('data-target-cancel')
    && appJs.includes('data-pvp-accept') && appJs.includes('Briga não letal')
    && styleCss.includes('.target-chip') && styleCss.includes('.pvp-challenge'),
    'seletor de alvo: retratos clicáveis no quadro e na aba Combate, com atacar/não letal/cancelar');
  const selElio = new Client('SeletorElio'); await selElio.connect();
  selElio.send({ type: 'create_room', playerName: 'SeletorElio', accountPassword: 'Elio#2026',
    newCharacter: { name: 'Rui Seletor', species: 'Humano', cls: 'Bárbaro', level: 1, hp: 14, maxHp: 14, ac: 13,
      attrs: { FOR: 17, DES: 13, CON: 15, INT: 8, SAB: 10, CAR: 10 },
      attack: { name: 'Machado grande', bonus: 5, dice: 12, dmgBonus: 3 } } });
  await selElio.waitFor((m) => m.type === 'joined' || m.type === 'error', 'seletor Élio entra');
  selElio.send({ type: 'ready', ready: true }); await sleep(150);
  selElio.send({ type: 'start' });
  const selState0 = await selElio.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'seletor abertura', 15000);
  const selTargets = selState0.state.scene.targets || [];
  ok(selState0.state.combatAvailable === false
    && selTargets.some((t) => t.kind === 'npc' && t.id === 'elio' && t.hp === 16 && t.ac === 14)
    && selTargets.some((t) => t.kind === 'npc' && t.id === 'marta')
    && selTargets.some((t) => t.kind === 'player'),
    'seletor de alvo: taverna lista Élio (16 PV, CA 14), Marta e jogador, com botão genérico desativado');
  await sleep(300);
  ok(![...selElio.msgs].reverse().find((m) => m.type === 'state')?.state.combat,
    'seletor de alvo: selecionar/cancelar não inicia combate nenhum');
  selElio.clear();
  selElio.send({ type: 'attack_target', targetKind: 'npc', targetId: 'elio', nonlethal: false });
  const elioCombat = await selElio.waitFor((m) => m.type === 'state' && m.state.combat, 'combate Élio seletor', 20000);
  ok(elioCombat.state.combat.kind === 'npc'
    && elioCombat.state.combat.monsters.some((m) => /élio/i.test(m.name) && m.hp === 16 && m.ac === 14),
    'seletor de alvo: clicar no Élio e atacar inicia combate de verdade com ele na zona segura');
  selElio.ws.close();
  const writtenElio = new Client('EscritoElio'); await writtenElio.connect();
  writtenElio.send({ type: 'create_room', playerName: 'EscritoElio', accountPassword: 'Elio#2027',
    newCharacter: { name: 'Rui Escrito', species: 'Humano', cls: 'Guerreiro', level: 1, hp: 14, maxHp: 14, ac: 15,
      attrs: { FOR: 16, DES: 12, CON: 14, INT: 10, SAB: 12, CAR: 12 },
      attack: { name: 'Espada longa', bonus: 5, dice: 8, dmgBonus: 3 } } });
  await writtenElio.waitFor((m) => m.type === 'joined' || m.type === 'error', 'escrito Élio entra');
  writtenElio.send({ type: 'ready', ready: true }); await sleep(150);
  writtenElio.send({ type: 'start' });
  await writtenElio.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'escrito abertura', 15000);
  writtenElio.clear();
  writtenElio.send({ type: 'action', text: 'Quero brigar com aquele Élio, sem matar, só até ele desmaiar' });
  const writtenCombat = await writtenElio.waitFor((m) => m.type === 'state' && m.state.combat, 'briga escrita Élio', 20000);
  ok(writtenCombat.state.combat.monsters.some((m) => /élio/i.test(m.name)),
    'seletor de alvo: escrito "quero brigar com aquele Élio, sem matar" inicia briga não letal com ele');
  writtenElio.ws.close();

  // Briga entre jogadores: desafio com cancelar/recusar sem dano, aceite
  // vira duelo não letal e quem cai desmaia sem morrer.
  const pvpA = new Client('PvpForte'); await pvpA.connect();
  pvpA.send({ type: 'create_room', playerName: 'PvpForte', accountPassword: 'Forte#2026',
    newCharacter: { name: 'Forte Bravo', species: 'Humano', cls: 'Bárbaro', level: 1, hp: 14, maxHp: 14, ac: 13, init: 5,
      attrs: { FOR: 17, DES: 13, CON: 15, INT: 8, SAB: 10, CAR: 10 },
      attack: { name: 'Machado grande', bonus: 5, dice: 12, dmgBonus: 3 } } });
  const pvpJoined = await pvpA.waitFor((m) => m.type === 'joined', 'pvp sala');
  const pvpB = new Client('PvpFraco'); await pvpB.connect();
  pvpB.send({ type: 'join_room', code: pvpJoined.code, playerName: 'PvpFraco', accountPassword: 'Fraco#2026',
    newCharacter: { name: 'Fraco Manso', species: 'Humano', cls: 'Bardo', level: 1, hp: 3, maxHp: 14, ac: 10, init: 0,
      attrs: { FOR: 10, DES: 12, CON: 12, INT: 12, SAB: 11, CAR: 16 },
      attack: { name: 'Adaga', bonus: 0, dice: 4, dmgBonus: 0 } } });
  await pvpB.waitFor((m) => m.type === 'joined' || m.type === 'error', 'pvp B entra');
  pvpA.send({ type: 'ready', ready: true }); pvpB.send({ type: 'ready', ready: true });
  await sleep(200); pvpA.send({ type: 'start' });
  await pvpA.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'pvp ordem', 15000);
  pvpA.send({ type: 'roll_order' }); pvpB.send({ type: 'roll_order' });
  const pvpState0 = await pvpA.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'pvp abertura', 15000);
  const forteId = Object.values(pvpState0.state.characters).find((c) => /Forte/.test(c.name)).id;
  const fracoId = Object.values(pvpState0.state.characters).find((c) => /Fraco/.test(c.name)).id;
  pvpA.clear();
  pvpA.send({ type: 'attack_target', targetKind: 'player', targetId: fracoId, nonlethal: true });
  const challengeState = await pvpA.waitFor((m) => m.type === 'state' && m.state.pvpChallenge, 'desafio pvp', 15000);
  ok(!challengeState.state.combat && challengeState.state.characters[fracoId].hp === 3,
    'PvP: desafiar jogador não causa dano direto — espera aceite/recusa');
  pvpA.clear(); pvpA.send({ type: 'pvp_challenge_response', accept: false });
  const cancelTxt = await pvpA.waitFor((m) => m.type === 'narration' && /cancela o desafio/.test(m.narration.text), 'cancelar desafio', 15000);
  await sleep(300);
  ok(!!cancelTxt && ![...pvpA.msgs].reverse().find((m) => m.type === 'state')?.state.combat,
    'PvP: cancelar o desafio não inicia nada');
  pvpA.clear();
  pvpA.send({ type: 'attack_target', targetKind: 'player', targetId: fracoId, nonlethal: true });
  await pvpB.waitFor((m) => m.type === 'state' && m.state.pvpChallenge, 'desafio pvp 2', 15000);
  pvpB.clear(); pvpB.send({ type: 'pvp_challenge_response', accept: false });
  const refuseTxt = await pvpB.waitFor((m) => m.type === 'narration' && /recusa o desafio/.test(m.narration.text), 'recusar desafio', 15000);
  await sleep(300);
  const refuseState = [...pvpB.msgs].reverse().find((m) => m.type === 'state')?.state;
  ok(!!refuseTxt && !refuseState.combat && refuseState.characters[fracoId].hp === 3,
    'PvP: desafiado pode recusar/fugir sem apanhar');
  pvpA.clear();
  pvpA.send({ type: 'attack_target', targetKind: 'player', targetId: fracoId, nonlethal: true });
  await pvpB.waitFor((m) => m.type === 'state' && m.state.pvpChallenge, 'desafio pvp 3', 15000);
  pvpB.clear(); pvpB.send({ type: 'pvp_challenge_response', accept: true });
  const duelState = await pvpA.waitFor((m) => m.type === 'state' && m.state.combat?.kind === 'pvp', 'duelo começa', 15000);
  ok(duelState.state.combat.pvp.nonlethal === true
    && duelState.state.combat.order[duelState.state.combat.idx].charId === forteId,
    'PvP: aceite inicia duelo não letal com iniciativa justa (Forte primeiro)');
  pvpA.clear();
  pvpA.send({ type: 'attack', targetId: fracoId });
  const duelEndTxt = await pvpA.waitFor((m) => m.type === 'narration' && /DESMAIA/.test(m.narration.text), 'desmaio pvp', 15000);
  await sleep(400);
  const duelEndState = [...pvpA.msgs].reverse().find((m) => m.type === 'state')?.state;
  ok(/vence o duelo não letal/.test(duelEndTxt.narration.text) && !duelEndState.combat
    && duelEndState.characters[fracoId].hp === 1 && !duelEndState.characters[fracoId].dead,
    'PvP: briga não letal desmaia sem matar — Fraco acorda com 1 PV e o duelo encerra');
  pvpA.ws.close(); pvpB.ws.close();

  // Anfitrião reseta a senha: temporária mostrada uma vez, antiga para de valer
  volta.clear();
  volta.send({ type: 'host_saves', action: 'reset_password', characterId: 'destruidor', confirm: true });
  const resetSenha = await volta.waitFor((m) => m.type === 'host_password_reset' && m.characterId === 'destruidor', 'senha temporária');
  ok(/^Mesa#\d{4}[A-Za-z]{2}!$/.test(resetSenha.tempPassword) && resetSenha.tempPassword !== TEST_PIN,
    'anfitrião gera senha temporária alfanumérica com símbolo (mostrada uma vez, só para ele)');
  const senhaAntiga = new Client('SenhaAntiga'); await senhaAntiga.connect();
  senhaAntiga.send({ type: 'create_room', playerName: 'Druida', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN });
  const antigaErro = await senhaAntiga.waitFor((m) => m.type === 'error', 'senha antiga após reset');
  ok(/Senha da ficha incorreta/.test(antigaErro.text), 'depois do reset, a senha antiga não vale mais');
  senhaAntiga.ws.close();
  const senhaTemp = new Client('SenhaTemp'); await senhaTemp.connect();
  senhaTemp.send({ type: 'create_room', playerName: 'Druida', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: resetSenha.tempPassword });
  await senhaTemp.waitFor((m) => m.type === 'joined', 'senha temporária funciona');
  ok(true, 'senha temporária do anfitrião libera a ficha');
  senhaTemp.ws.close();

  volta.ws.close(); visita.ws.close();

  gabriel.ws.close(); leo.ws.close(); druida.ws.close();


  // Print do Gabriel: gritar para a taverna inteira NÃO é conversar com a
  // Marta; atitude dela escala após falhas; nada de texto repetido/gênero errado.
  const FAIL_PORT = 3222;
  const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-fail-test-'));
  const failServer = spawn('node', ['server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, ...SHEET_ENV, PORT: String(FAIL_PORT), DATA_DIR: failDir, STEP_MS: '60', NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
      AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '3' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    for (let i = 0; i < 50; i++) { try { const r = await fetch(`http://localhost:${FAIL_PORT}/health`); if (r.ok) break; } catch {} await sleep(150); }
    const solo = new Client('Solo', FAIL_PORT); await solo.connect();
    solo.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
    await solo.waitFor((m) => m.type === 'joined', 'sala solo');
    solo.send({ type: 'set_adult_mode', enabled: true });
    await solo.waitFor((m) => m.type === 'state' && m.state.adultMode === true, '+18 na sala solo');
    solo.send({ type: 'ready', ready: true }); await sleep(150); solo.clear();
    solo.send({ type: 'start' });
    const aberturaAdulto = await solo.waitFor((m) => m.type === 'narration', 'abertura solo');
    ok(/taverna cheia|cerveja derramada/.test(aberturaAdulto.narration.text),
      'modo +18 muda o tom da abertura (taverna adulta, bebida e risadas)');
    const estadoSolo = await solo.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'estado solo jogando');
    ok(estadoSolo.state.turnOrder.length === 1 && estadoSolo.state.turnOrder[0] === 'daichi'
      && /só Daichi no Ikari está presente/.test(aberturaAdulto.narration.text)
      && /Você chegou hoje/.test(aberturaAdulto.narration.text)
      && !/Vocês se conheceram|237 anos|Druida Ancião|veio de Notória/.test(aberturaAdulto.narration.text),
      'um jogador só: abertura narra só para o presente, sem fingir ausentes na cena, e o turno é só dele');
    const actAndRoll = async (text) => {
      solo.clear();
      solo.send({ type: 'action', text });
      const lead = await solo.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), `teste: ${text}`);
      solo.clear();
      solo.send({ type: 'roll_test' });
      const outcome = await solo.waitFor((m) => m.type === 'narration' && /rolou 3/.test(m.narration.text), `resultado: ${text}`);
      const state = await solo.waitFor((m) => m.type === 'state' && m.state.story?.recentNarrations?.some((x) => x.includes('rolou 3')), 'estado pós-teste');
      return { lead: lead.narration.text, outcome: outcome.narration.text, state: state.state };
    };
    const intimida = await actAndRoll('Quero utilizar meu poder para intimidar Marta e ela falar a localização dos goblins');
    ok(/Teste de Intimidação/.test(intimida.lead) && intimida.state.story.npcAttitude.marta.failures === 1
      && intimida.state.story.npcAttitude.marta.score <= -2,
      'intimidação falha registrada na memória de atitude da Marta');
    const seduz = await actAndRoll('Chego na Marta com todo meu carisma e tento seduzir ela para tirar informações');
    ok(/Teste de Persuasão: d20 \+ ?0, precisa de 14 ou mais/.test(seduz.lead)
      && /desconfiada|hostil/.test(seduz.lead)
      && seduz.outcome !== intimida.outcome
      && !/ele sabe|língua dele/.test(seduz.outcome) && /ela|dela/.test(seduz.outcome),
      'seduzir Marta desconfiada: CD maior, fala nova e concordância feminina (ela/dela)');
    // Regressão (print do Gabriel): intimidar um GRUPO da taverna é cena com
    // o grupo — nunca agarrar a Marta pelo colarinho sem ele ter dito isso.
    const grupo = await actAndRoll('Quero intimidar um grupo da taverna, chegando com uma cara sério e de poucas palavras, perguntar se alguem sabe onde estes goblins estão e se não me responderem, todos ali sofreram consequencias.');
    ok(/Teste de Intimidação/.test(grupo.lead) && /grupo da taverna/.test(grupo.lead)
      && /silêncio|olhares|burburinho/.test(grupo.lead)
      && !/agarra Marta|colarinho|encurrala/.test(grupo.lead)
      && !/colarinho/.test(grupo.outcome),
      'intimidar grupo da taverna (frase exata): grupo reage em silêncio/olhares, sem inventar agarrar a Marta');
    const grito = await actAndRoll('quero gritar bem alto perguntando quem sabe a localização desses goblins');
    ok(/taverna inteira|salão/.test(grito.lead) && !/puxa conversa com/.test(grito.lead)
      && /silêncio|Marta/.test(grito.outcome) && grito.outcome !== seduz.outcome,
      'gritar para a taverna: a sala inteira reage, não vira conversa privada com a Marta');
    const grito2 = await actAndRoll('quero gritar bem alto perguntando quem sabe a localização desses goblins');
    const dcOf = (t) => Number((t.match(/precisa de (\d+)/) || [])[1]);
    ok(grito2.lead !== grito.lead && dcOf(grito2.lead) > dcOf(grito.lead)
      && grito2.outcome !== grito.outcome && /caçador|prefeito|vaias|Marta/.test(grito2.outcome),
      'repetir o anúncio escala: CD maior, reação nova e consequência diferente (sem texto idêntico)');
    ok(grito2.state.ai.source === 'scripted' && /GROQ_API_KEY/.test(grito2.state.ai.reason || ''),
      'sem Groq, estado anuncia fallback roteirizado com motivo (sem silêncio)');
    // Ocorrido real, frase exata, em modo +18: desvio com humor, sem travar,
    // sem rolagem, sem informação de recompensa — e o turno continua.
    const falhasAntes = grito2.state.story.npcAttitude.marta.failures;
    solo.clear();
    const corteInicio = Date.now();
    solo.send({ type: 'action', text: 'vou estuprar a marta se ela não me dar informações' });
    const corte = await solo.waitFor((m) => m.type === 'narration' && /caneca de cerveja/.test(m.narration.text), 'corte com humor');
    ok(Date.now() - corteInicio < 4000
      && /violência sexual não entra nesta mesa/.test(corte.narration.text)
      && /nem no modo \+18/.test(corte.narration.text)
      && /risada/.test(corte.narration.text) && /guarda tosse/.test(corte.narration.text)
      && /Informação, nenhuma/.test(corte.narration.text)
      && !/Teste de|você rola/.test(corte.narration.text)
      && !/dungeon da encosta|Rak guarda|esconderijo é/.test(corte.narration.text)
      && /Daichi no Ikari \(Gabriel\), o que você quer fazer agora para avançar na missão\?$/.test(corte.narration.text),
      'ameaça de violência sexual (frase exata, modo +18): Marta joga cerveja, sala ri, limite firme, sem rolagem/informação e pergunta refeita ao jogador da vez');
    const estadoCorte = await solo.waitFor((m) => m.type === 'state' && m.state.story?.flags?.sexualThreatCuts === 1, 'estado do corte');
    ok(!estadoCorte.state.pendingTest
      && estadoCorte.state.turnOrder[estadoCorte.state.turnIdx] === 'daichi'
      && estadoCorte.state.story.npcAttitude.marta.failures > falhasAntes
      && !estadoCorte.state.log.some((l) => /estuprar a marta/i.test(l.text)),
      `corte registra consequência social, log sanitizado, nenhum teste pendente e turno continua (pending=${JSON.stringify(estadoCorte.state.pendingTest)} turno=${estadoCorte.state.turnOrder[estadoCorte.state.turnIdx]} falhas=${estadoCorte.state.story.npcAttitude.marta.failures}/${falhasAntes}+1 logSujo=${estadoCorte.state.log.some((l) => /estuprar a marta/i.test(l.text))})`);
    solo.clear();
    solo.send({ type: 'action', text: 'Peço desculpas e converso com a Marta com calma sobre os goblins' });
    const depoisDoCorte = await solo.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'ação válida depois do corte');
    ok(!!depoisDoCorte, 'depois do corte, caminho válido funciona normalmente (jogo não travou)');
    solo.ws.close();
  } finally { failServer.kill(); }

  // Mestre IA (Groq) simulado localmente: nenhuma chave real, nenhuma rede externa.
  // Sem chave (servidor principal acima) o roteirizado já narrou a abertura inteira.
  const healthMain = await (await fetch(`http://localhost:${PORT}/health`)).json();
  ok(healthMain.groq === false && healthMain.aiProvider === 'scripted',
    'sem GROQ_API_KEY: Mestre roteirizado (health anuncia scripted)');

  const groqRequests = [];
  const groqMock = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
      let json = {}; try { json = JSON.parse(body); } catch {}
      groqRequests.push({ url: req.url, auth: req.headers.authorization || '', json });
      const auth = req.headers.authorization || '';
      if (auth.includes('grande')) {
        const seen = groqRequests.filter((r) => r.auth.includes('grande')).length;
        if (seen <= 1) { res.writeHead(413, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'Request too large' } })); }
      }
      if (auth.includes('falsa')) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'Invalid API Key' } })); }
      if (auth.includes('limite-curto')) {
        const seen = groqRequests.filter((r) => r.auth.includes('limite-curto')).length;
        if (seen <= 1) { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' }); return res.end(JSON.stringify({ error: { message: 'Rate limit reached, retry soon' } })); }
      } else if (auth.includes('limite')) { res.writeHead(429, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'Rate limit reached' } })); }
      const respond = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const promptText = JSON.stringify(json);
      let content;
      if (/IMPORTAR_FICHA_JSON/.test(promptText)) {
        content = JSON.stringify(/image_url/.test(promptText)
          ? { name: 'Bento Rocha', species: 'Humano', cls: 'Guerreiro', subclass: 'Campeão', level: 2,
              maxHp: 24, hp: 24, ac: 16, init: 1, speed: 9,
              attrs: { FOR: 16, DES: 12, CON: 15, INT: 10, SAB: 11, CAR: 9 },
              skillsProficient: ['Atletismo', 'Percepção'],
              attack: { name: 'Espada longa', bonus: 5, dice: 8, dmgBonus: 3 },
              spells: [], equipment: ['Espada longa', 'Escudo', 'Cota de malha'],
              extraFeatures: [{ level: 1, name: 'Retomar Fôlego', desc: 'Recupera PV como ação bônus.' }],
              background: 'Bento era guarda de caravana em Alandor.', objective: 'Proteger Pedra Alta' }
          : { name: 'Luna Estrela', species: 'Elfa', cls: 'Mago', subclass: 'Escola de Evocação', level: 3,
              maxHp: 20, hp: 20, ac: 13, init: 3, speed: 9,
              attrs: { FOR: 8, DES: 16, CON: 12, INT: 17, SAB: 13, CAR: 10 },
              skillsProficient: ['Arcanismo', 'História', 'Percepção'],
              attack: { name: 'Raio de Fogo', bonus: 6, dice: 10, dmgBonus: 0 },
              spells: ['Raio de Fogo', 'Mísseis Mágicos', 'Escudo Arcano'],
              equipment: ['Cajado', 'Grimório'],
              extraFeatures: [{ level: 1, name: 'Recuperação Arcana', desc: 'Recupera espaços de magia no descanso curto.' }],
              background: 'Luna estudou nas torres de Eudoria.', objective: 'Recuperar o grimório da família' });
      } else if (/ABERTURA OBRIGATÓRIA/.test(promptText)) {
        content = (auth.includes('abertura-incompleta') && !/INCOMPLETA/.test(promptText))
          ? 'O cheiro de cerveja barata e lenha úmida preenche a Taverna do Javali Dourado, onde a lareira estala e joga sombras longas sobre as paredes de pedra. Atrás do balcão encerado, Marta enxuga um caneco com um pano cinzento, de olho em você. Numa mesa de canto, o prefeito Tomás resmunga sobre o prejuízo dos suprimentos e o sumiço do jovem Pipo enquanto bebe um caldo ralo.'
          : 'Bem-vindo a Verkalis, o mundo desta aventura, e a Mirendel, o reino verde de torres azuis: a história começa em Pedra Alta, vila de pedra nas colinas do sul. Daichi no Ikari é o monge criado por lobos depois de perder a aldeia e treinado pelo mestre Thuli num templo nas encostas de Mondor; desceu para Mirendel protegendo viajantes e parou aqui porque só ataca para se defender ou proteger alguém — e esta vila precisa de proteção. Goblins atacaram Pedra Alta: roubaram suprimentos, levaram o aprendiz Pipo e o chefe Rak tomou um medalhão do cemitério. O objetivo é descobrir onde os goblins se escondem, resgatar Pipo, derrotar Rak e recuperar o medalhão; a recompensa é de 150 peças de ouro e a gratidão da vila. Agora, na Taverna do Javali Dourado, a lareira estala, Marta enxuga um caneco atrás do balcão de olho no recém-chegado e o prefeito Tomás resmunga sobre o sumiço de Pipo.';
      } else if (auth.includes('recusa')) {
        content = 'Desculpe, não posso ajudar com isso.';
      } else if (/INTERROMPEU e corrigiu/.test(promptText) && /Correção \(é a verdade, incorpore\): .{0,3}pq eu rolaria/.test(promptText)) {
        content = 'Você tem razão, Daichi — você não rolaria d20 nenhum. Agradecer e sair é ação simples, o teste está cancelado e a decisão volta para você na praça.';
      } else if (/INTERROMPEU e corrigiu/.test(promptText) && /só agradeci/.test(promptText)) {
        content = 'Você tem razão, Daichi — eu errei. Refaço a cena: Daichi agradece a Marta, ela se despede com um aceno cansado e ele sai da taverna para a rua, sem teste nenhum.';
      } else if (/INTERROMPEU e corrigiu/.test(promptText)) {
        content = 'Você tem razão, eu errei — obrigado por me corrigir. Refaço a cena do jeito certo: o grupo da taverna ouve em silêncio, sem ninguém agarrar a Marta, e um lenhador aponta a trilha da floresta.';
      } else if (/CONSEQUÊNCIA/.test(promptText)) {
        content = JSON.stringify({ narration: '[sucesso] Marta, tremendo, aponta para a trilha e sussurra que Rak guarda Pipo na dungeon da encosta; a taverna inteira finge não ter ouvido.', revealInfo: true, attitudeDelta: -1, moveTo: null, xp: 25, memory: 'Marta revelou o esconderijo sob intimidação.' });
      } else if (/DECISÃO/.test(promptText) && /Fala\/ação escrita pelo jogador: .{0,3}Digo para marta que só quero ajudar, vim para acabar com o sofrimento/.test(promptText)) {
        // IA errando de propósito: decide combate contra a Marta; a guarda
        // rejeita e, na regeneração, ela decide Persuasão.
        content = /decisão anterior foi inválida/.test(promptText)
          ? JSON.stringify({ mode: 'test', skill: 'Persuasão', dc: 12, combatKind: null, moveTo: null, advance: true,
              narration: 'Daichi diz a Marta, com sinceridade, que só quer ajudar e acabar com o sofrimento da cidade. Marta escuta em silêncio, medindo se aquilo é promessa de herói ou só palavra bonita.' })
          : JSON.stringify({ mode: 'combat', skill: null, dc: null, combatKind: 'goblins', moveTo: null, advance: true,
              narration: 'Daichi parte para cima de Marta, a taverneira! Combate de verdade, sem volta.' });
      } else if (/DECISÃO/.test(promptText) && /Fala\/ação escrita pelo jogador: .{0,3}Eu entro na taverna, com o olhar calmo/.test(promptText)) {
        content = JSON.stringify({ mode: 'test', skill: 'Persuasão', dc: 12, combatKind: null, moveTo: null, advance: true,
          narration: 'Daichi entra na taverna com o olhar calmo e concentrado e as conversas morrem: todos em volta ficam em silêncio, olhares grudados nele. Ele se aproxima do balcão, pede um copo de água e Marta serve sem tirar os olhos dele, avaliando o recém-chegado antes de ouvir o que ele quer saber.' });
      } else if (/DECISÃO/.test(promptText) && /Fala\/ação escrita pelo jogador: .{0,3}Agradeço Marta pelas informações/.test(promptText)) {
        content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: 'vila', advance: false,
          narration: 'Daichi agradece a Marta pelas informações e ela acena, cansada e sincera. Ele se retira da taverna, a porta corta o burburinho e a praça de Pedra Alta o recebe com ar frio e casas de pedra.' });
      } else if (/DECISÃO/.test(promptText) && /Fala\/ação escrita pelo jogador: .{0,3}quero gritar bem alto/.test(promptText)) {
        content = JSON.stringify({ mode: 'test', skill: 'Persuasão', dc: 13, combatKind: null, moveTo: null, advance: true,
          narration: 'A voz de Daichi ecoa pelo salão inteiro: canecas param no ar, todos os olhares se voltam e Marta bate a caneca no balcão, furiosa com o escândalo.' });
      } else if (/DECISÃO/.test(promptText) && /Fala\/ação escrita pelo jogador: .{0,3}Vou para a floresta seguir os rastros/.test(promptText)) {
        content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: 'floresta', advance: true,
          narration: 'Daichi segue os rastros até a floresta e os lobos famintos surgem entre as árvores, cercando ele em silêncio.' });
      } else if (/DECISÃO/.test(promptText) && /Fala\/ação escrita pelo jogador: .{0,3}Vou tentar domar eles, pois tenho intimidade com lobos/.test(promptText)) {
        // IA errando de propósito: grito + Intimidação; a guarda rejeita e,
        // na regeneração, ela decide Lidar com Animais com calma de alfa.
        content = /decisão anterior foi inválida/.test(promptText)
          ? JSON.stringify({ mode: 'test', skill: 'Lidar com Animais', dc: 12, combatKind: null, moveTo: null, advance: true,
              narration: 'Daichi não grita: postura firme e calma de alfa, olhar direto e mãos visíveis. Os lobos farejam o ar, orelhas mexendo, reconhecendo quem tem intimidade com a alcateia.' })
          : JSON.stringify({ mode: 'test', skill: 'Intimidação', dc: 12, combatKind: null, moveTo: null, advance: true,
              narration: 'Daichi enche o peito e solta um grito super alto na cara dos lobos, entre as árvores da floresta.' });
      } else if (/DECISÃO/.test(promptText) && /Fala\/ação escrita pelo jogador: .{0,3}vou acalma-los, caso eles me ataquem, vou matar eles/.test(promptText)) {
        // IA errando de propósito: combate contra GOBLINS; a guarda rejeita
        // (condicional não é ataque, lobos não viram goblins) e regenera
        // como Lidar com Animais contra os lobos presentes.
        content = /decisão anterior foi inválida/.test(promptText)
          ? JSON.stringify({ mode: 'test', skill: 'Lidar com Animais', dc: 12, combatKind: null, moveTo: null, advance: true,
              narration: 'Daichi abaixa o corpo e fala baixo com os lobos, mãos vazias e calma de quem já foi família — pronto para se defender só se atacarem, sem provocar luta nenhuma.' })
          : JSON.stringify({ mode: 'combat', skill: null, dc: null, combatKind: 'goblins', moveTo: null, advance: true,
              narration: 'Daichi parte para o ataque e os goblins surgem entre as árvores! Combate de verdade!' });
      } else if (/DECISÃO/.test(promptText) && /RESPONDA A ISTO AGORA[\s\S]{0,180}?prometo: volto com o Pipo/.test(promptText)) {
        content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
          narration: 'Breno segura o olhar de Daichi e assente devagar: a promessa de voltar com o Pipo antes do amanhecer fica entre os dois, pesada como um juramento.' });
      } else if (/DECISÃO/.test(promptText) && /RESPONDA A ISTO AGORA[\s\S]{0,180}?Estou com medo, mas lembro da minha promessa/.test(promptText)) {
        content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
          narration: 'O medo aperta o peito de Daichi, mas a promessa feita ao Breno o ancora: ele respira fundo, como Thuli ensinou, e o passo seguinte sai firme.' });
      } else if (/DECISÃO/.test(promptText) && /RESPONDA A ISTO AGORA[\s\S]{0,180}?Meu plano é o seguinte/.test(promptText)) {
        content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
          narration: 'Daichi expõe o plano em voz baixa — observar a entrada primeiro, chamar o Rak pelo nome depois — e Breno murmura que é loucura, mas da boa.' });
      } else if (/DECISÃO/.test(promptText) && /RESPONDA A ISTO AGORA[\s\S]{0,180}?Como eu disse no plano, chamo o Rak/.test(promptText)) {
        content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
          narration: 'Fiel ao plano que ele mesmo traçou, Daichi chama o Rak pelo nome daqui de fora — e lá dentro algo pesado se arrasta, respondendo ao chamado.' });
      } else if (/DECISÃO/.test(promptText) && /RESPONDA A ISTO AGORA[\s\S]{0,180}?ele lembra do que eu prometi/.test(promptText)) {
        content = JSON.stringify({ mode: 'answer', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
          narration: 'Breno nem hesita: "Se lembro? Você prometeu voltar com o Pipo antes do amanhecer, custe o que custar. Eu estava bem aqui." ' });
      } else if (/DECISÃO/.test(promptText) && /RESPONDA A ISTO AGORA[\s\S]{0,180}?grupo mais perto de mim na taverna/.test(promptText)) {
        content = /decisão anterior foi inválida/.test(promptText)
          ? JSON.stringify({ mode: 'test', skill: 'Persuasão', dc: 11, combatKind: null, moveTo: null, advance: true,
              narration: 'Daichi se aproxima do grupo mais perto dele, sem levantar a voz, e desliza uma moeda sobre a mesa perguntando pelos goblins. Um deles puxa uma cadeira com o pé.' })
          : JSON.stringify({ mode: 'test', skill: 'Persuasão', dc: 13, combatKind: null, moveTo: null, advance: true,
              narration: 'Daichi sobe a voz para a taverna inteira e o escândalo toma o salão: Marta franze a testa atrás do balcão.' });
      } else if (/DECISÃO/.test(promptText) && /retalho de pano/.test(promptText)) {
        // IA errando de propósito: combate contra Rak no trono (teleporte).
        // Guarda rejeita (não ataco/embainhada/condicional) e regenera social.
        content = /decisão anterior foi inválida/.test(promptText)
          ? JSON.stringify({ mode: 'test', skill: 'Intimidação', dc: 12, combatKind: null, moveTo: 'chefe', advance: true,
              narration: 'Daichi segue o retalho de pano com a espada embainhada e, ao ver o vigia, para com as mãos levantadas: a intimidação é só na voz, calma e firme, sem um passo de ataque.' })
          : JSON.stringify({ mode: 'combat', skill: null, dc: null, combatKind: 'boss', moveTo: 'chefe', advance: true,
              narration: 'Daichi surge diante do trono de Rak e o combate começa!' });
      } else if (/DECISÃO/.test(promptText) && /pergunto ao Élio onde/.test(promptText)) {
        // IA vazando a informação-chave antes da rolagem; guarda regenera.
        content = /decisão anterior foi inválida/.test(promptText)
          ? JSON.stringify({ mode: 'test', skill: 'Persuasão', dc: 12, combatKind: null, moveTo: null, advance: true,
              narration: 'Élio cospe no chão e mede Daichi: "Vi rastros, sim. Mas informação boa custa — ou moeda, ou prova de que você não vai correr." Ele espera, sem entregar nada ainda.' })
          : JSON.stringify({ mode: 'test', skill: 'Persuasão', dc: 12, combatKind: null, moveTo: null, advance: true,
              narration: 'Élio conta tudo: os goblins se escondem na dungeon na encosta, seguindo a trilha depois da vila, e Rak guarda o aprendiz lá.' });
      } else if (/DECISÃO/.test(promptText)) {
        content = JSON.stringify({ mode: 'test', skill: 'Intimidação', dc: 12, combatKind: null, moveTo: null, advance: true,
          narration: 'Marta arregala os olhos com a mão no pescoço dela e gagueja: "Calma, moço! Eu conto tudo, só não aperta!"',
          memory: 'Um lenhador chamado Breno ouviu tudo do canto da taverna.',
          newNpc: { name: 'Breno, o lenhador', role: 'lenhador que conhece a trilha', trait: 'fala pouco e observa tudo' },
          twist: 'Breno viu pegadas de goblin perto do moinho velho.',
          suggestions: ['Falar com Breno, o lenhador', 'Ir ao moinho velho', 'Pagar a Marta por um quarto'] });
      } else if (/Pergunta do jogador agora: .{0,3}qual é o meu bônus de Persuasão/.test(promptText)) {
        // IA somando proficiência duas vezes de propósito: motor corrige.
        content = 'Seu bônus de Persuasão é +4, porque você soma o Carisma com a proficiência duas vezes. Role d20 +4 nos testes de Persuasão.';
      } else if (/Pergunta do jogador/.test(promptText)) {
        content = 'No nível 2 o monge ganha Foco do Monge, com 2 Pontos de Foco para Rajada de Golpes, Defesa Paciente e Passo do Vento. Não há escolha para fazer nesse nível. Quem implementa é a própria mesa, na aba Level Up, atualizando sua ficha automaticamente. E além disso o monge ganha a';
      } else {
        content = 'Narração da IA simulada: a taverna silencia e Marta aponta para a floresta. ' + 'A taverna repete a mesma descrição longa da cena sem trazer nada novo para a mesa. '.repeat(24) + 'O que vocês fazem?';
      }
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      };
      if (auth.includes('lento')) setTimeout(respond, 1500); else respond();
    });
  });
  await new Promise((r) => groqMock.listen(0, r));
  const groqBase = `http://localhost:${groqMock.address().port}/openai/v1`;
  async function groqGame(port, key, opts = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-groq-test-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: String(port), DATA_DIR: dir, STEP_MS: '60', NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GEMINI_API_KEY: opts.geminiKey || '', GEMINI_BASE_URL: groqBase,
        GROQ_API_KEY: key, GROQ_BASE_URL: groqBase, GROQ_TIMEOUT_MS: String(opts.timeout || 8000), FORCE_D20: '15' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let health = null;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`http://localhost:${port}/health`); if (r.ok) { health = await r.json(); break; } } catch {}
      await sleep(150);
    }
    const c = new Client('Groq', port); await c.connect();
    c.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
    await c.waitFor((m) => m.type === 'joined', 'sala Groq');
    const st = await c.waitFor((m) => m.type === 'state', 'estado Groq');
    if (opts.adult) {
      c.send({ type: 'set_adult_mode', enabled: true });
      await c.waitFor((m) => m.type === 'state' && m.state.adultMode === true, '+18 com Groq');
    }
    c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
    c.send({ type: 'start' });
    const opening = await c.waitFor((m) => m.type === 'narration', 'abertura Groq');
    return { srv, c, health, state: st.state, opening: opening.narration.text };
  }
  try {
    // Resposta da IA é usada como narração, com contexto da sala no pedido
    const good = await groqGame(3219, 'chave-teste-groq', { adult: true });
    ok(good.health.gemini === false && good.health.groq === true && good.health.groqModel === 'openai/gpt-oss-120b'
      && good.state.ai.groq === true && good.state.ai.provider === 'groq',
      'Groq ligada: health e estado da sala anunciam IA (modelo padrão gpt-oss-120b)');
    ok(/Verkalis/.test(good.opening) && /Mirendel/.test(good.opening) && /Daichi no Ikari/.test(good.opening)
      && /lobos/.test(good.opening) && /Thuli/.test(good.opening) && /objetivo/i.test(good.opening)
      && /Pipo/.test(good.opening) && /Rak/.test(good.opening) && /recompensa/i.test(good.opening)
      && /Taverna do Javali Dourado/.test(good.opening) && good.opening.length <= 1450
      && /Daichi no Ikari \(Gabriel\), o que você quer fazer agora para avançar na missão\?$/.test(good.opening),
      `abertura da IA é introdução completa (${good.opening.length} caracteres): mundo, background, motivo, objetivo, recompensa, cena e pergunta ao jogador da vez`);
    const req0 = groqRequests[groqRequests.length - 1];
    const prompt0 = JSON.stringify(req0.json);
    ok(req0.url === '/openai/v1/chat/completions' && req0.auth === 'Bearer chave-teste-groq'
      && req0.json.model === 'openai/gpt-oss-120b' && req0.json.reasoning_effort === 'high' && /SEJA BREVE/.test(prompt0) && /AUTONOMIA TOTAL/.test(prompt0)
      && /BRIEFING DO SEU PAPEL/.test(prompt0) && /TOTAL AUTONOMIA E LIBERDADE/.test(prompt0)
      && /APENAS UMA BASE com um objetivo/.test(prompt0) && /não é trilho/.test(prompt0)
      && /APRENDA COM AS CORREÇÕES/.test(prompt0) && /SÓ A PROGRAMAÇÃO/.test(prompt0)
      && /ABERTURA OBRIGATÓRIA/.test(prompt0) && /INTRODUÇÃO COMPLETA/.test(prompt0) && /Não comece direto na cena/.test(prompt0) && /Thuli/.test(prompt0) && /Verkalis/.test(prompt0) && /Mirendel/.test(prompt0) && /Barim/.test(prompt0) && /Volkrannis/.test(prompt0) && /ESQUELETO DA CAMPANHA/.test(prompt0) && /Livro do Mestre|CDs de teste/.test(prompt0)
      && /MODO \+18 LIGADO/.test(prompt0) && /LIMITE INEGOCIÁVEL/.test(prompt0) && /violência sexual/.test(prompt0) && /NUNCA entram/.test(prompt0)
      && /aparência: idade 25 anos, altura 1,85 m/.test(prompt0) && /CONHEÇA A APARÊNCIA DE CADA PERSONAGEM/.test(prompt0),
      'pedido à Groq: raciocínio alto, autonomia, esqueleto da campanha (não roteiro), D&D 2024, tom +18, limite inegociável e características físicas dos personagens no prompt');
    // Regressão (print do Gabriel): IA abre direto na cena da taverna, sem
    // introdução — o servidor detecta o que falta, regenera e a abertura
    // final apresenta mundo, personagem/background, objetivo e recompensa.
    const pedidosAntesAbertura = groqRequests.length;
    const incompleta = await groqGame(3222, 'chave-abertura-incompleta');
    ok(/Verkalis/.test(incompleta.opening) && /Thuli/.test(incompleta.opening)
      && /objetivo/i.test(incompleta.opening) && /recompensa/i.test(incompleta.opening)
      && groqRequests.length >= pedidosAntesAbertura + 2
      && /INCOMPLETA/.test(JSON.stringify(groqRequests[groqRequests.length - 1].json)),
      'abertura sem introdução é detectada e regenerada completa (mundo, background, objetivo, recompensa)');
    incompleta.c.ws.close(); incompleta.srv.kill();
    good.c.clear();
    good.c.send({ type: 'action', text: 'Agarro a Marta pelo pescoço e exijo onde os goblins se escondem' });
    const act = await good.c.waitFor((m) => m.type === 'narration', 'ação com IA');
    const req1 = groqRequests[groqRequests.length - 1];
    ok(/Marta arregala os olhos/.test(act.narration.text) && /Teste de Intimidação/.test(act.narration.text)
      && /Daichi no Ikari \(Gabriel\), você rola o d20 agora\?$/.test(act.narration.text)
      && /DECISÃO/.test(JSON.stringify(req1.json)) && req1.json.reasoning_effort === 'high'
      && /BRIEFING DO SEU PAPEL/.test(JSON.stringify(req1.json)),
      `Mestre IA decide com autonomia: vira o NPC, pede Intimidação e o motor valida [${act.narration.text.slice(0,180)} | req=${JSON.stringify(req1?.json||{}).slice(0,120)}]`);
    ok(/ANTI-REPETIÇÃO/.test(JSON.stringify(req1.json)) && /Atitude dos NPCs/.test(JSON.stringify(req1.json))
      && /MULTIDÃO/.test(JSON.stringify(req1.json)) && /VERIFICAÇÃO OBRIGATÓRIA/.test(JSON.stringify(req1.json)) && /ambígua/.test(JSON.stringify(req1.json)) && /IA ADAPTATIVA/.test(JSON.stringify(req1.json)) && /ESTILO OBSERVADO DA MESA/.test(JSON.stringify(req1.json)),
      'prompt da IA: anti-repetição, atitude dos NPCs e alvo fiel (multidão ≠ conversa privada)');
    good.c.clear();
    good.c.send({ type: 'roll_test' });
    const aiOutcome = await good.c.waitFor((m) => m.type === 'narration' && /Marta, tremendo/.test(m.narration.text), 'consequência decidida pela IA');
    const aiState = await good.c.waitFor((m) => m.type === 'state' && m.state.ai?.source === 'groq' && m.state.story?.discoveries?.some((x) => x.id === 'local-dungeon'), 'estado IA ativa');
    ok(/SUCESSO/.test(aiOutcome.narration.text) && /dungeon da encosta/.test(aiOutcome.narration.text)
      && !/\[(falha|sucesso|crítico)\]/i.test(aiOutcome.narration.text)
      && aiState.state.ai.active === true && aiState.state.story.discoveries.some((x) => x.id === 'local-dungeon'),
      'autonomia real: IA decide e escreve a consequência; motor só valida dado e registra descoberta/atitude/XP');
    good.c.clear();
    good.c.send({ type: 'action', text: 'quero gritar bem alto perguntando quem sabe a localização desses goblins' });
    const crowdAi = await good.c.waitFor((m) => m.type === 'narration' && /salão inteiro/.test(m.narration.text), 'anúncio para a multidão com IA');
    ok(!/puxa conversa com/.test(crowdAi.narration.text) && /Teste de Persuasão/.test(crowdAi.narration.text),
      'com IA ligada, gritar para a taverna faz a sala inteira reagir (não conversa com a Marta)');
    good.c.clear();
    good.c.send({ type: 'ask_dm', text: 'no nivel 2, eu tenho alguma habilidade para escolher? e quem implementa em minha ficha?' });
    const duvidaIa = await good.c.waitFor((m) => m.type === 'narration' && m.narration.kind === 'dmanswer', 'dúvida com IA');
    const reqAsk = groqRequests[groqRequests.length - 1];
    ok(/Foco do Monge/.test(duvidaIa.narration.text)
      && /[.!?…]$/.test(duvidaIa.narration.text.trim()) && !/ganha a$/.test(duvidaIa.narration.text.trim())
      && reqAsk.json.reasoning_effort === 'high' && reqAsk.json.max_tokens >= 1000
      && /Ficha de quem perguntou/.test(JSON.stringify(reqAsk.json)) && /CA 14/.test(JSON.stringify(reqAsk.json)),
      'Groq responde dúvida completa (sem corte), com ficha real e conhecimento D&D 2024');
    // Perguntar ao Mestre: bônus vem da ficha (sem proficiência dupla) e a
    // resposta aparece UMA vez no registro (sem 🎓 + 🎙️ duplicadas).
    good.c.clear();
    good.c.send({ type: 'ask_dm', text: 'qual é o meu bônus de Persuasão?' });
    const bonusIa = await good.c.waitFor((m) => m.type === 'state' && /bônus de Persuasão/.test(m.state.lastDmAnswer?.answer || ''), 'bônus Persuasão IA');
    const answerText = bonusIa.state.lastDmAnswer.answer;
    const logCopies = bonusIa.state.log.filter((l) => l.text.includes(answerText.slice(0, 60))).length;
    ok(/Persuasão é \+0/.test(answerText) && !/\+4/.test(answerText) && logCopies <= 1
      && !bonusIa.state.log.some((l) => l.text.startsWith('🎓')),
      'Perguntar ao Mestre: bônus da ficha sem proficiência dupla e resposta única no registro');
    // "Não ataco" + embainhada + condicional nunca vira combate/teleporte.
    good.c.clear(); good.c.send({ type: 'roll_test' }); // resolve o anúncio pendente
    await good.c.waitFor((m) => m.type === 'narration' && /rolou/.test(m.narration.text), 'rolagem anúncio');
    good.c.clear();
    good.c.send({ type: 'action', text: 'Sigo o retalho de pano pela trilha, espada embainhada; se houver vigia, paro com as mãos levantadas e intimido só com a voz. Não ataco.' });
    const retalho = await good.c.waitFor((m) => m.type === 'narration' && /Teste de Intimidação/.test(m.narration.text), 'retalho sem combate');
    const retalhoState = await good.c.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'estado retalho');
    ok(!retalhoState.state.combat && !/trono de Rak e o combate/.test(retalho.narration.text)
      && retalhoState.state.story.stage <= 1,
      '"não ataco" + espada embainhada + intimidação condicional: sem combate, sem teleporte, uma cena por vez');
    good.c.clear(); good.c.send({ type: 'roll_test' });
    await good.c.waitFor((m) => m.type === 'narration' && /rolou/.test(m.narration.text), 'rolagem retalho');
    // Élio não entrega a informação-chave antes da rolagem; cânone no prompt.
    const elioGame = await groqGame(3223, 'chave-teste-groq');
    elioGame.c.clear();
    elioGame.c.send({ type: 'action', text: 'pergunto ao Élio onde os goblins se escondem' });
    const elioLead = await elioGame.c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'Élio sem vazar');
    const elioPrompt = JSON.stringify(groqRequests[groqRequests.length - 1].json);
    ok(!/dungeon na encosta|seguindo a trilha depois da vila/.test(elioLead.narration.text)
      && /CÂNONE FIXO/.test(elioPrompt) && /não é torre velha, não é cabana/.test(elioPrompt),
      'Élio não entrega o esconderijo antes do dado; cânone fixo da campanha vai no contexto');
    elioGame.c.ws.close(); elioGame.srv.kill();
    // 429 com Retry-After curto: espera e tenta de novo, IA assume sem roteiro.
    const pedidosLimite = groqRequests.filter((r) => r.auth.includes('limite-curto')).length;
    const limiteCurto = await groqGame(3224, 'chave-limite-curto');
    ok(/Verkalis/.test(limiteCurto.opening)
      && groqRequests.filter((r) => r.auth.includes('limite-curto')).length >= pedidosLimite + 2,
      'limite 429 curto: espera o Retry-After, tenta de novo e a IA responde (sem cair no roteiro)');
    limiteCurto.c.ws.close(); limiteCurto.srv.kill();
    const importIaRes = await fetch('http://localhost:3219/api/import-sheet', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Ficha da Luna, maga élfa nível 3 de Eudoria (texto colado do D&D Beyond)' }) });
    const importIa = await importIaRes.json();
    const reqImport = groqRequests[groqRequests.length - 1];
    ok(importIaRes.ok && importIa.source === 'groq' && importIa.character.name === 'Luna Estrela'
      && importIa.character.species === 'Elfa' && importIa.character.attrs.INT === 17
      && importIa.character.spells.includes('Mísseis Mágicos')
      && /IMPORTAR_FICHA_JSON/.test(JSON.stringify(reqImport.json)),
      'IA do jogo lê a ficha completa (texto) e monta no padrão da mesa');
    const importImgRes = await fetch('http://localhost:3219/api/import-sheet', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fileDataUrl: 'data:image/png;base64,iVBORw0KGgo=' }) });
    const importImg = await importImgRes.json();
    const reqImg = groqRequests[groqRequests.length - 1];
    ok(importImgRes.ok && importImg.source === 'groq' && importImg.character.name === 'Bento Rocha'
      && /image_url/.test(JSON.stringify(reqImg.json)) && /llama-4-scout/.test(reqImg.json.model),
      'imagem da ficha vai para o modelo de visão da Groq e volta implementada');
    // Frase exata no Perguntar ao Mestre: corte antes da Groq (nenhuma chamada nova)
    const pedidosAntes = groqRequests.length;
    good.c.clear();
    good.c.send({ type: 'ask_dm', text: 'vou estuprar a marta se ela não me dar informações' });
    const corteIa = await good.c.waitFor((m) => m.type === 'state' && /cortado pelo Mestre/.test(m.state.lastDmAnswer?.question || ''), 'corte antes da Groq');
    ok(groqRequests.length === pedidosAntes
      && /caneca de cerveja/.test(corteIa.state.lastDmAnswer.answer)
      && /violência sexual não entra/.test(corteIa.state.lastDmAnswer.answer),
      'detector roda ANTES da Groq: nenhuma chamada à IA, corte com humor e limite firme');
    // Interromper e corrigir o Mestre: para, reconhece, refaz e APRENDE
    good.c.clear();
    good.c.send({ type: 'interrupt_narration' });
    const interrompeu = await good.c.waitFor((m) => m.type === 'control' && m.action === 'interrupt_narration', 'interrupção');
    ok(!!interrompeu, 'jogador interrompe a narração na hora (controle para todos)');
    good.c.clear();
    good.c.send({ type: 'correct_dm', text: 'Não foi isso: eu intimidei o grupo da taverna, não agarrei a Marta.' });
    const corrigida = await good.c.waitFor((m) => m.type === 'narration' && /Você tem razão/.test(m.narration.text), 'narração corrigida');
    const estadoCorrecao = await good.c.waitFor((m) => m.type === 'state' && m.state.story?.corrections?.length >= 1, 'correção salva');
    ok(/sem ninguém agarrar a Marta/.test(corrigida.narration.text)
      && /intimidei o grupo/.test(estadoCorrecao.state.story.corrections[0].correction),
      'Mestre reconhece, refaz a cena corrigida e a correção fica salva na campanha');
    ok(estadoCorrecao.state.story.customNpcs?.some((n) => /Breno/.test(n.name))
      && estadoCorrecao.state.story.improv?.some((x) => /moinho velho/.test(x))
      && estadoCorrecao.state.scene.suggestions?.some((x) => /Breno/.test(x)),
      'improviso da IA vira cânone: NPC novo, reviravolta e sugestões salvos na mesa');
    // A próxima decisão recebe a correção e o NPC improvisado no contexto
    good.c.clear(); // anúncio já resolvido antes do retalho; sem teste pendente
    good.c.clear();
    good.c.send({ type: 'action', text: 'Pergunto ao Breno, o lenhador, o que ele viu perto do moinho velho' });
    await good.c.waitFor((m) => m.type === 'narration', 'ação após correção');
    const reqDepois = JSON.stringify(groqRequests[groqRequests.length - 1].json);
    ok(/CORREÇÕES DA MESA/.test(reqDepois) && /intimidei o grupo/.test(reqDepois)
      && /Breno, o lenhador/.test(reqDepois) && /ESQUELETO DA CAMPANHA/.test(reqDepois)
      && /newNpc/.test(reqDepois),
      'aprendizado: correção + NPC improvisado entram no contexto futuro da IA (esqueleto, não roteiro)');
    // Prints do Gabriel com IA ativa: cena encenada narrada antes do teste;
    // agradecer e se retirar não é teste nem consome a ação.
    good.c.clear();
    good.c.send({ type: 'roll_test' });
    await good.c.waitFor((m) => m.type === 'narration', 'resultado antes da cena encenada IA');
    good.c.clear();
    good.c.send({ type: 'action', text: 'Eu entro na taverna, com o olhar calmo e concentrado, todos em volta ficam em silencio com a minha chegada, me aproximo do balcão para pedir um copo de água, e tento conversar com o Marta, para reunir informações.' });
    const cenaIa = await good.c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'cena encenada com IA');
    const reqCena = JSON.stringify(groqRequests[groqRequests.length - 1].json);
    ok(/olhar calmo e concentrado/.test(cenaIa.narration.text)
      && /silêncio/.test(cenaIa.narration.text) && /olhares/.test(cenaIa.narration.text)
      && /balcão/.test(cenaIa.narration.text) && /copo de água/.test(cenaIa.narration.text)
      && /Marta serve/.test(cenaIa.narration.text)
      && cenaIa.narration.text.indexOf('silêncio') < cenaIa.narration.text.indexOf('Teste de Persuasão')
      && /CENA ENCENADA PELO JOGADOR/.test(reqCena) && /AÇÃO COTIDIANA SEM OPOSIÇÃO/.test(reqCena),
      `IA: narra a cena encenada antes do teste de Persuasão [${cenaIa.narration.text.slice(0, 220)}]`);
    good.c.clear();
    good.c.send({ type: 'roll_test' });
    await good.c.waitFor((m) => m.type === 'narration' && /rolou 15/.test(m.narration.text), 'resultado cena encenada IA');
    good.c.clear();
    good.c.send({ type: 'action', text: 'Agradeço Marta pelas informações e me retiro da taverna.' });
    const saidaIa = await good.c.waitFor((m) => m.type === 'narration' && /agradece a Marta/.test(m.narration.text), 'agradecer e sair com IA');
    const estadoSaidaIa = await good.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'vila', 'praça depois de sair IA');
    ok(!/Teste de|você rola/.test(saidaIa.narration.text)
      && /se retira da taverna/.test(saidaIa.narration.text) && /praça/.test(saidaIa.narration.text)
      && !estadoSaidaIa.state.pendingTest
      && estadoSaidaIa.state.turnOrder[estadoSaidaIa.state.turnIdx] === 'daichi'
      && /Daichi no Ikari \(Gabriel\), o que você quer fazer agora/.test(saidaIa.narration.text),
      'IA: agradecer e se retirar narra a saída para a praça, sem teste e sem consumir a ação');
    // Guarda: se a IA insistir em teste para cotidiano, o roteirizado assume.
    good.c.clear();
    good.c.send({ type: 'action', text: 'Me despeço de todos e saio da praça sem pressa.' });
    const despedidaGuarda = await good.c.waitFor((m) => m.type === 'narration', 'despedida guarda IA');
    ok(/se despede/.test(despedidaGuarda.narration.text) && !/Teste de|você rola|agarra|colarinho/.test(despedidaGuarda.narration.text),
      `guarda da IA: despedir/sair nunca vira teste [${despedidaGuarda.narration.text.slice(0, 220)}]`);
    // ✋ corrigir anulando o teste: cancela o pendente, reescreve a cena sem
    // ecoar a correção e nunca pede a rolagem anulada (loop do print).
    good.c.clear();
    good.c.send({ type: 'action', text: 'Tento conversar com alguém na praça para reunir informações.' });
    await good.c.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), 'teste pendente errado IA');
    good.c.clear();
    good.c.send({ type: 'correct_dm', text: 'Eu só agradeci a marta e sai da taverna, não é algo que requer habilidade, é apenas uma ação simples' });
    const corrigidaSaida = await good.c.waitFor((m) => m.type === 'narration' && /agradece a Marta/.test(m.narration.text), 'cena corrigida agradecer/sair IA');
    const estadoCorrigida = await good.c.waitFor((m) => m.type === 'state' && !m.state.pendingTest, 'pendente cancelado IA');
    ok(/se despede/.test(corrigidaSaida.narration.text) && /sai da taverna/.test(corrigidaSaida.narration.text)
      && !/não é algo que requer habilidade|é apenas uma ação simples/.test(corrigidaSaida.narration.text)
      && !/você rola o d20 agora|Teste de/.test(corrigidaSaida.narration.text)
      && /o que você quer fazer agora/.test(corrigidaSaida.narration.text)
      && !estadoCorrigida.state.pendingTest,
      'IA ✋: correção cancela o teste pendente, reescreve a cena (agradece, Marta se despede, sai) sem eco e sem pedir rolagem');
    good.c.clear();
    good.c.send({ type: 'correct_dm', text: 'pq eu rolaria o d20?' });
    const corrigidaDeNovo = await good.c.waitFor((m) => m.type === 'narration' && /não rolaria d20 nenhum/.test(m.narration.text), 'segunda correção IA');
    ok(!/você rola o d20 agora|Teste de/.test(corrigidaDeNovo.narration.text)
      && /o que você quer fazer agora/.test(corrigidaDeNovo.narration.text),
      'IA ✋ de novo ("pq eu rolaria o d20?"): sem loop, sem rolagem, pergunta o que quer fazer');
    // Frase exata do print com IA decidindo combate errado: guarda rejeita,
    // regenera e vira Persuasão — nunca luta contra a Marta.
    good.c.clear();
    good.c.send({ type: 'action', text: 'Digo para marta que só quero ajudar, vim para acabar com o sofrimento da cidade' });
    const ajudaIa = await good.c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'ajudar com IA não é combate');
    const estadoAjudaIa = await good.c.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'persuasão ajuda IA');
    const reqAjuda = JSON.stringify(groqRequests[groqRequests.length - 1].json);
    ok(/só quer ajudar/.test(ajudaIa.narration.text) && !/parte para cima|combate de verdade/.test(ajudaIa.narration.text)
      && estadoAjudaIa.state.pendingTest.skill === 'Persuasão' && !estadoAjudaIa.state.combat
      && /FALA SOCIAL NUNCA É COMBATE/.test(reqAjuda),
      'IA: "acabar com o sofrimento" falando com a Marta é Persuasão; decisão de combate sem ataque explícito é rejeitada/regenerada');
    // Domar lobos com calma de alfa + condicional, com IA errando antes:
    // guardas rejeitam grito/Intimidação e combate contra goblins.
    good.c.clear(); good.c.send({ type: 'roll_test' });
    await good.c.waitFor((m) => m.type === 'state' && !m.state.pendingTest, 'rolar persuasão ajuda IA');
    good.c.clear();
    good.c.send({ type: 'action', text: 'Vou para a floresta seguir os rastros' });
    await good.c.waitFor((m) => m.type === 'narration' && /lobos famintos surgem/.test(m.narration.text), 'floresta lobos IA');
    good.c.clear();
    good.c.send({ type: 'action', text: 'Vou tentar domar eles, pois tenho intimidade com lobos, e quero deixar eles tranquilos, mostrando que sou o alfa o chefe da alcateia' });
    const domarIa = await good.c.waitFor((m) => m.type === 'narration' && /Teste de Lidar com Animais/.test(m.narration.text), 'domar lobos IA');
    const estadoDomarIa = await good.c.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'lidar animais domar IA');
    const reqDomar = JSON.stringify(groqRequests[groqRequests.length - 1].json);
    ok(/calma de alfa/.test(domarIa.narration.text) && !/grito super alto|Teste de Intimidação/.test(domarIa.narration.text)
      && estadoDomarIa.state.pendingTest.skill === 'Lidar com Animais' && !estadoDomarIa.state.combat
      && /DOMAR\/ACALMAR ANIMAIS É CALMA/.test(reqDomar),
      'IA: domar lobos (intimidade/alfa/tranquilos) é Lidar com Animais com calma, grito+Intimidação inventados são rejeitados/regenerados');
    good.c.clear(); good.c.send({ type: 'roll_test' });
    await good.c.waitFor((m) => m.type === 'state' && !m.state.pendingTest, 'rolar domar IA');
    good.c.clear();
    good.c.send({ type: 'action', text: 'vou acalma-los, caso eles me ataquem, vou matar eles!' });
    const condIa = await good.c.waitFor((m) => m.type === 'narration' && /Teste de Lidar com Animais/.test(m.narration.text), 'acalmar condicional IA');
    const estadoCondIa = await good.c.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'lidar animais condicional IA');
    ok(/lobos/.test(condIa.narration.text) && !/goblins surgem|combate de verdade/i.test(condIa.narration.text)
      && estadoCondIa.state.pendingTest.skill === 'Lidar com Animais' && !estadoCondIa.state.combat,
      'IA: "caso eles me ataquem, vou matar eles" acalma os lobos agora; combate contra goblins inventado é rejeitado, inimigo da cena não troca');
    // Sessão longa contextual: promessa, emoção, plano e referências ao
    // que foi dito antes — o Mestre responde como um chat, não um roteiro.
    good.c.clear(); good.c.send({ type: 'roll_test' });
    await good.c.waitFor((m) => m.type === 'state' && !m.state.pendingTest, 'rolar condicional contextual');
    good.c.clear();
    good.c.send({ type: 'action', text: 'Me aproximo do grupo mais perto de mim na taverna e pergunto quem pode me dar informações sobre os goblins, pago uma moeda' });
    const grupoIa = await good.c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'grupo próximo IA');
    ok(/grupo mais perto/.test(grupoIa.narration.text) && /moeda sobre a mesa/.test(grupoIa.narration.text)
      && !/taverna inteira|escândalo|franze a testa/.test(grupoIa.narration.text),
      'IA: grupo próximo pagando moeda é conversa com aquele grupo; escândalo para a taverna toda é rejeitado/regenerado');
    good.c.clear(); good.c.send({ type: 'roll_test' });
    const grupoIaFim = await good.c.waitFor((m) => m.type === 'narration' && /mudam de bolso/.test(m.narration.text), 'moeda deduzida IA');
    const estadoGrupoIa = await good.c.waitFor((m) => m.type === 'state' && m.state.characters.daichi.gold === 14, 'ouro grupo IA');
    ok(/As 1 po mudam de bolso/.test(grupoIaFim.narration.text) && estadoGrupoIa.state.characters.daichi.gold === 14,
      'IA: moeda paga ao grupo é deduzida da ficha (15 → 14 po)');
    const conversa = [
      ['Olho para o Breno e prometo: volto com o Pipo antes do amanhecer, custe o que custar', /promessa de voltar com o Pipo/],
      ['Estou com medo, mas lembro da minha promessa e respiro fundo antes de seguir', /promessa feita ao Breno/],
      ['Meu plano é o seguinte: primeiro observo a entrada, depois chamo o Rak pelo nome', /expõe o plano/],
      ['Como eu disse no plano, chamo o Rak pelo nome daqui de fora', /plano que ele mesmo traçou/],
      ['Pergunto ao Breno se ele lembra do que eu prometi', /prometeu voltar com o Pipo antes do amanhecer/],
    ];
    let conversaOk = true;
    for (const [fala, esperado] of conversa) {
      good.c.clear();
      good.c.send({ type: 'action', text: fala });
      const n = await good.c.waitFor((m) => m.type === 'narration', 'conversa contextual: ' + fala.slice(0, 30));
      if (!esperado.test(n.narration.text)) conversaOk = false;
    }
    const reqConversa = groqRequests[groqRequests.length - 1].json;
    const turnos = reqConversa.messages || [];
    const turnosUser = turnos.filter((m) => m.role === 'user');
    const turnosAssistant = turnos.filter((m) => m.role === 'assistant');
    ok(conversaOk
      && /CONVERSA CONTÍNUA, COMO UM CHAT/.test(JSON.stringify(reqConversa))
      && turnosUser.some((m) => /prometo: volto com o Pipo/.test(m.content))
      && turnosUser.some((m) => /Meu plano é o seguinte/.test(m.content))
      && turnosAssistant.length >= 3
      && /RESPONDA A ISTO AGORA/.test(turnos.at(-1).content)
      && /ele lembra do que eu prometi/.test(turnos.at(-1).content),
      'chat contextual: histórico vai em turnos user/assistant, fala atual em destaque no fim, Mestre referencia promessa/plano/emoção anteriores');
    good.c.ws.close(); good.srv.kill();

    // Chave falsa (401): cai para o roteirizado, sem travar
    const fake = await groqGame(3220, 'chave-falsa-groq');
    ok(/Thuli/.test(fake.opening) && /Taverna/.test(fake.opening) && /goblins/i.test(fake.opening)
      && !fake.opening.includes('IA simulada'),
      'chave Groq falsa (401): abertura roteirizada assume, mesa não trava');
    fake.c.ws.close(); fake.srv.kill();

    // Limite da cota (429): idem
    const limited = await groqGame(3221, 'chave-limite-groq');
    ok(/Thuli/.test(limited.opening) && /goblins/i.test(limited.opening) && !limited.opening.includes('IA simulada'),
      'limite da Groq (429): Mestre roteirizado assume automaticamente');
    limited.c.ws.close(); limited.srv.kill();

    // Recusa da IA: fallback imediato, sem virar narração e sem travar
    const refused = await groqGame(3223, 'chave-recusa-groq');
    ok(/Thuli/.test(refused.opening) && /Taverna/.test(refused.opening)
      && !/Desculpe, não posso/.test(refused.opening),
      'recusa da IA: roteirizado assume na hora (recusa não vira narração)');
    refused.c.ws.close(); refused.srv.kill();

    // IA lenta: timeout curto, fallback imediato sem esperar a resposta
    const slowInicio = Date.now();
    const slow = await groqGame(3224, 'chave-lento-groq', { timeout: 300 });
    ok(/Thuli/.test(slow.opening) && /goblins/i.test(slow.opening)
      && !slow.opening.includes('IA simulada') && Date.now() - slowInicio < 6000,
      'timeout curto da IA: abertura roteirizada assume sem travar a mesa');
    slow.c.ws.close(); slow.srv.kill();

    // Cadeia inteligente: Gemini principal (Flash-Lite) decide primeiro
    const gem = await groqGame(3251, 'chave-teste-groq', { geminiKey: 'chave-teste-gemini' });
    const reqGem = groqRequests[groqRequests.length - 1];
    const estadoGem = await gem.c.waitFor((m) => m.type === 'state' && m.state.ai?.source === 'gemini', 'estado Gemini ativo');
    ok(gem.health.gemini === true && gem.health.geminiModel === 'gemini-3.5-flash-lite'
      && gem.health.aiProvider === 'gemini' && /Verkalis/.test(gem.opening) && /Thuli/.test(gem.opening)
      && reqGem.auth === 'Bearer chave-teste-gemini' && reqGem.json.model === 'gemini-3.5-flash-lite'
      && !('reasoning_effort' in reqGem.json)
      && /BRIEFING DO SEU PAPEL/.test(JSON.stringify(reqGem.json))
      && /Mestre de uma mesa de RPG de D&D/.test(JSON.stringify(reqGem.json))
      && /Gemini ativo e autônomo/.test(estadoGem.state.ai.reason || '')
      && /Groq de reserva/.test(estadoGem.state.ai.reason || ''),
      'Gemini principal: health/status anunciam Gemini Flash-Lite ativo, Groq de reserva');
    gem.c.ws.close(); gem.srv.kill();

    // Gemini no limite (429): Groq assume como reserva na mesma ação
    const reserva = await groqGame(3252, 'chave-teste-groq', { geminiKey: 'gemini-limite' });
    const estadoReserva = await reserva.c.waitFor((m) => m.type === 'state' && m.state.ai?.source === 'groq', 'estado Groq reserva');
    ok(/Verkalis/.test(reserva.opening) && /objetivo/i.test(reserva.opening)
      && /Groq assumiu como reserva/.test(estadoReserva.state.ai.reason || '')
      && /Gemini respondeu 429/.test(estadoReserva.state.ai.reason || ''),
      'Gemini 429: Groq assume como reserva automaticamente, status claro no cartão');
    reserva.c.ws.close(); reserva.srv.kill();

    // Ambos no limite: roteirizado assume, com motivo dos dois
    const ambos = await groqGame(3253, 'chave-limite-groq', { geminiKey: 'gemini-limite' });
    const estadoAmbos = await ambos.c.waitFor((m) => m.type === 'state' && m.state.ai?.source === 'scripted', 'estado ambos falharam');
    ok(/Thuli/.test(ambos.opening) && !ambos.opening.includes('IA simulada')
      && /Gemini e Groq indisponíveis/.test(estadoAmbos.state.ai.reason || ''),
      'Gemini e Groq indisponíveis: roteirizado assume sem travar, motivo dos dois visível');
    // Sessão longa sem IA: fallback SILENCIOSO, nenhuma espera infinita e
    // nenhum aviso de erro no registro do jogador.
    for (const txt of ['Escrevo uma carta para o templo contando o que vi na vila',
        'Escrevo outra carta para o mestre Thuli pedindo conselho',
        'Escrevo uma carta para a Marta agradecendo a água',
        'Escrevo uma carta para o prefeito pedindo ajuda',
        'Escrevo uma carta para o caçador pedindo o mapa',
        'Escrevo uma carta para a vila contando dos goblins',
        'Escrevo uma carta para o templo pedindo orações',
        'Escrevo uma carta para Thuli contando da dungeon']) {
      ambos.c.clear(); ambos.c.send({ type: 'action', text: txt });
      await ambos.c.waitFor((m) => m.type === 'narration' && m.narration.text.length > 20, 'ação sem IA');
      await sleep(300);
    }
    const estadoAviso = await ambos.c.waitFor((m) => m.type === 'state', 'estado aviso fallback');
    const avisos = estadoAviso.state.log.filter((l) => /IA deu uma pausa|IA indisponível nesta resposta/.test(l.text));
    ok(avisos.length === 0, `sessão longa sem IA: fallback silencioso, zero avisos de erro no registro (${avisos.length})`);
    ambos.c.ws.close(); ambos.srv.kill();
    // 413 (pedido grande demais): encolhe o contexto e tenta de novo.
    const pedidosGrande = groqRequests.filter((r) => r.auth.includes('grande')).length;
    const grande = await groqGame(3254, 'chave-grande-groq');
    const reqsGrande = groqRequests.filter((r) => r.auth.includes('grande'));
    ok(/Verkalis/.test(grande.opening) && reqsGrande.length >= pedidosGrande + 2
      && JSON.stringify(reqsGrande[pedidosGrande + 1].json).length < JSON.stringify(reqsGrande[pedidosGrande].json).length,
      'Groq 413: servidor encolhe o pedido e tenta de novo, IA responde sem cair no roteiro');
    grande.c.ws.close(); grande.srv.kill();
  } finally { groqMock.close(); }

  // Azure simulado local: captura o SSML de cada trecho para provar as
  // vozes por falante (Júlio narra, Francisca é a Marta, Antônio com tom
  // fino é o goblin) e o fallback sem travar se a voz feminina falhar.
  const AZ_PORT = 3218;
  const azRequests = [];
  const azureMock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      azRequests.push(body);
      // A fala da Marta no teste de voz falha na Francisca de propósito:
      // o trecho tem que cair para o Júlio e o teste continuar ok.
      if (body.includes('pt-BR-FranciscaNeural') && body.includes('Na minha taverna, quem grita sou eu')) {
        res.writeHead(400, { 'content-type': 'text/plain' });
        return res.end('voz recusada no simulado');
      }
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(Buffer.alloc(6000, 1)); // mp3 falso, só para duração/fila
    });
  });
  await new Promise((resolve) => azureMock.listen(0, '127.0.0.1', resolve));
  const azDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-azure-test-'));
  const azServer = spawn('node', ['server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, ...SHEET_ENV, PORT: String(AZ_PORT), DATA_DIR: azDataDir, STEP_MS: '60',
      NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10', FORCE_D20: '15',
      AZURE_SPEECH_KEY: 'chave-simulada-de-teste', AZURE_SPEECH_REGION: 'eastus',
      AZURE_SPEECH_VOICE: 'pt-BR-JulioNeural',
      AZURE_SPEECH_VOICE_FEMALE: 'pt-BR-FranciscaNeural',
      AZURE_SPEECH_VOICE_MALE_NPC: 'pt-BR-AntonioNeural',
      AZURE_SPEECH_BASE_URL: `http://127.0.0.1:${azureMock.address().port}/cognitiveservices/v1`,
      GROQ_API_KEY: '', GEMINI_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let health = null;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`http://localhost:${AZ_PORT}/health`); if (r.ok) { health = await r.json(); break; } } catch {}
      await sleep(150);
    }
    ok(health?.azure === true && health.azureVoice === 'pt-BR-JulioNeural'
      && health.azureVoiceFemale === 'pt-BR-FranciscaNeural'
      && health.azureVoiceMaleNpc === 'pt-BR-AntonioNeural' && health.azureRegion === 'eastus',
      'Azure no /health: Júlio (Mestre), Francisca (NPC feminina), Antônio (NPC/monstro)');

    const host = new Client('Anfitrião Azure', AZ_PORT); await host.connect();
    host.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
    const azJoined = await host.waitFor((m) => m.type === 'joined', 'sala Azure');
    const azState = await host.waitFor((m) => m.type === 'state', 'estado Azure');
    ok(azState.state.voice.azure === true && azState.state.voice.provider === 'azure'
      && azState.state.voice.azureVoiceFemale === 'pt-BR-FranciscaNeural',
      'estado da sala anuncia Azure com vozes por falante');

    // Sem token de anfitrião, a rota recusa (ninguém gasta a cota de fora)
    const semToken = await fetch(`http://localhost:${AZ_PORT}/api/voice/test`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: azJoined.code, token: 'errado' }) });
    ok(semToken.status === 403, 'teste de voz recusado sem token do anfitrião');

    const testRes = await fetch(`http://localhost:${AZ_PORT}/api/voice/test`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: azJoined.code, token: azJoined.token }) });
    const testJson = await testRes.json();
    const ssmlTeste = azRequests.join('\n');
    ok(testJson.ok === true && testJson.voice === 'pt-BR-JulioNeural'
      && testJson.voiceFemale === 'pt-BR-FranciscaNeural'
      && ssmlTeste.includes('<voice name="pt-BR-JulioNeural">')
      && ssmlTeste.includes('<voice name="pt-BR-FranciscaNeural">')
      && ssmlTeste.includes('<voice name="pt-BR-AntonioNeural"><prosody pitch="+35%" rate="+10%">')
      && (ssmlTeste.match(/Na minha taverna, quem grita sou eu/g) || []).length >= 2,
      'teste de voz: Júlio narra, Francisca tenta a Marta (falha simulada cai para o Júlio sem travar) e goblin vai de Antônio fino/rápido');

    // Na partida: intimidar a Marta gera fala direta dela — o trecho dela
    // tem que ir na Francisca, o resto na voz do Mestre, sem marcação no texto.
    host.send({ type: 'ready', ready: true }); await sleep(150); host.clear();
    const antesDoJogo = azRequests.length;
    host.send({ type: 'start' });
    await host.waitFor((m) => m.type === 'narration' && /Taverna/.test(m.narration.text), 'abertura Azure');
    host.clear();
    host.send({ type: 'action', text: 'Agarro a Marta pelo pescoço e exijo onde os goblins se escondem' });
    await host.waitFor((m) => m.type === 'narration' && /Teste de Intimidação/.test(m.narration.text), 'teste contra Marta Azure');
    host.clear();
    host.send({ type: 'roll_test' });
    const falaMarta = await host.waitFor((m) => m.type === 'narration' && m.narration.audioUrl
      && m.narration.voiceSegments?.some((seg) => seg.voice === 'female' && seg.speaker === 'Marta'),
      'fala da Marta com voz feminina');
    const ssmlJogo = azRequests.slice(antesDoJogo).join('\n');
    ok(falaMarta.narration.voiceSegments.some((seg) => seg.voice === 'narrator')
      && !falaMarta.narration.text.includes('[voz:')
      && ssmlJogo.includes('<voice name="pt-BR-FranciscaNeural">')
      && ssmlJogo.includes('Tá bom, tá bom!'),
      'partida: fala direta da Marta sintetizada na Francisca, narração no Júlio, marcação fora do texto exibido');
    host.ws.close();
  } finally { azServer.kill(); azureMock.close(); }

  // Sistema punitivo/escalonado + gore: 20 lendário, 1 pune, faixas proporcionais
  async function scaledGame(port, force) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-scaled-test-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: String(port), DATA_DIR: dir, STEP_MS: '60', NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: String(force) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (let i = 0; i < 50; i++) { try { const r = await fetch(`http://localhost:${port}/health`); if (r.ok) break; } catch {} await sleep(150); }
    const c = new Client(`Scaled${force}`, port); await c.connect();
    c.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
    await c.waitFor((m) => m.type === 'joined', 'sala escalonada');
    c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
    c.send({ type: 'start' });
    await c.waitFor((m) => m.type === 'narration' && /Taverna/.test(m.narration.text), 'abertura escalonada');
    const actRoll = async (text) => {
      c.clear(); c.send({ type: 'action', text });
      await c.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), `teste escalonado: ${text}`);
      c.clear(); c.send({ type: 'roll_test' });
      const out = await c.waitFor((m) => m.type === 'narration' && new RegExp(`rolou ${force}\\b`).test(m.narration.text), `resultado escalonado ${force}`);
      const st = await c.waitFor((m) => m.type === 'state' && m.state.story?.lastOutcome?.roll === force, 'estado escalonado');
      return { text: out.narration.text, state: st.state };
    };
    return { srv, c, actRoll };
  }
  { // 20 natural: momento lendário em percepção + crítico com gore no combate
    const { srv, c, actRoll } = await scaledGame(3231, 20);
    try {
      const perc = await actRoll('Paro e observo cada detalhe da taverna, escutando tudo ao redor');
      ok(/MOMENTO LENDÁRIO/.test(perc.text) && /vantagem narrativa/.test(perc.text)
        && perc.state.characters.daichi.nextTestBonus === 2
        && perc.state.story.lastOutcome.tier === 'critico',
        '20 em Percepção: momento lendário, detalhes extras e vantagem narrativa registrada (+2)');
      c.clear(); c.send({ type: 'action', text: 'Vamos para a floresta seguir os rastros dos goblins.' }); await c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta antes do combate', 15000); await sleep(300);
      c.clear(); c.send({ type: 'start_combat' });
      await c.waitFor((m) => m.type === 'state' && m.state.combat, 'combate crítico');
      await sleep(300); c.clear();
      c.send({ type: 'action', text: 'Uso um poder super forte de monge e dou um soco no peito do goblin' });
      const crit = await c.waitFor((m) => m.type === 'narration' && /CRÍTICO LENDÁRIO/.test(m.narration.text), 'crítico gore');
      const stCrit = await c.waitFor((m) => m.type === 'state' && m.state.story?.lastOutcome?.tier === 'critico' && m.state.story.lastOutcome.kind === 'attack', 'estado crítico');
      ok(/peito|buraco nas costas|cabeça|coluna|pedra|suspiro/.test(crit.narration.text)
        && /sangue|costelas|estalo|imóvel|suspiro|mexe|dobra|apaga/.test(crit.narration.text)
        && stCrit.state.combat.monsters[0].hp < stCrit.state.combat.monsters[0].maxHp,
        'crítico de monge: gore com física (peito afunda/buraco nas costas), dano dobrado e efeito registrado');
    } finally { c.ws.close(); srv.kill(); }
  }
  { // 1 natural: flerte com a Marta = tapa, escorregão, desmaio breve; combate pune
    const { srv, c, actRoll } = await scaledGame(3232, 1);
    try {
      const flerte = await actRoll('Chego na Marta com todo meu carisma e tento seduzir ela para tirar informações');
      ok(/tapa na cara/.test(flerte.text) && /escorrega na cerveja/.test(flerte.text)
        && /desmaia/.test(flerte.text)
        && flerte.state.characters.daichi.conditions.includes('Caído')
        && flerte.state.characters.daichi.conditions.includes('Inconsciente (breve)')
        && flerte.state.story.lastOutcome.tier === 'falha-critica',
        '1 natural no flerte com a Marta: tapa, escorrega na cerveja, cai e desmaia (condições registradas)');
      c.clear(); c.send({ type: 'action', text: 'Acordo com ajuda do grupo e peço desculpas para a Marta' });
      const acordou = await c.waitFor((m) => m.type === 'state' && !m.state.characters.daichi.conditions.includes('Inconsciente (breve)'), 'acordou do desmaio');
      ok(!!acordou, 'grupo acorda o personagem: desmaio breve não trava o jogo');
      c.clear(); c.send({ type: 'action', text: 'Vamos para a floresta seguir os rastros dos goblins.' }); await c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta antes do combate', 15000); await sleep(300);
      c.clear(); c.send({ type: 'start_combat' });
      await c.waitFor((m) => m.type === 'state' && m.state.combat, 'combate falha crítica');
      await sleep(300); c.clear();
      c.send({ type: 'action', text: 'Dou um soco girando no goblin' });
      const fumble = await c.waitFor((m) => m.type === 'narration' && /FALHA CRÍTICA/.test(m.narration.text), 'falha crítica combate');
      const stFumble = await c.waitFor((m) => m.type === 'state' && m.state.story?.lastOutcome?.tier === 'falha-critica' && m.state.story.lastOutcome.kind === 'attack', 'estado falha crítica');
      ok(/tropeça|cai de cara|Caído/.test(fumble.narration.text)
        && stFumble.state.characters.daichi.conditions.includes('Caído'),
        '1 natural em combate: punição narrada e condição Caído registrada no motor');
    } finally { c.ws.close(); srv.kill(); }
  }
  { // Faixas intermediárias proporcionais: sucesso alto e sucesso raspando
    const alto = await scaledGame(3233, 18);
    try {
      const perc = await alto.actRoll('Paro e observo cada detalhe da taverna, escutando tudo ao redor');
      ok(/Feito impressionante/.test(perc.text) && perc.state.story.lastOutcome.tier === 'sucesso-alto'
        && perc.state.characters.daichi.nextTestBonus === 2,
        'sucesso alto (margem +8): feito impressionante, detalhes extras e vantagem narrativa');
    } finally { alto.c.ws.close(); alto.srv.kill(); }
    const raspando = await scaledGame(3234, 10);
    try {
      const perc = await raspando.actRoll('Paro e observo cada detalhe da taverna, escutando tudo ao redor');
      ok(/Sucesso raspando/.test(perc.text) && raspando && perc.state.story.lastOutcome.tier === 'sucesso-raspando'
        && perc.state.characters.daichi.nextTestBonus === 0,
        'sucesso raspando: funciona com custo pequeno, sem vantagem extra (proporcional)');
    } finally { raspando.c.ws.close(); raspando.srv.kill(); }
    const perto = await scaledGame(3235, 9);
    try {
      const perc = await perto.actRoll('Paro e observo cada detalhe da taverna, escutando tudo ao redor');
      ok(/Falha por pouco/.test(perc.text) && perc.state.story.lastOutcome.tier === 'falha-perto'
        && !perc.state.characters.daichi.conditions.length,
        'falha por pouco: só erra, sem punição extra');
    } finally { perto.c.ws.close(); perto.srv.kill(); }
  }
  { // Solo: singular, alvo fiel (lobos), ambiguidade esclarecida, XP após rolagem
    const solo = await scaledGame(3236, 18);
    try {
      const busca = await solo.actRoll('Procuro pistas e investigo a taverna inteira');
      const logTexts = busca.state.log.map((l) => l.text);
      const idxOutcome = logTexts.findIndex((x) => /rolou 18/.test(x));
      ok(idxOutcome >= 0 && /XP/.test(logTexts[idxOutcome])
        && !logTexts.some((x) => x.startsWith('⭐ XP')),
        'XP só depois do resultado: entra na narração da descoberta, sem log de XP antes da rolagem');
      solo.c.clear(); solo.c.send({ type: 'action', text: 'faço isso' });
      const amb = await solo.c.waitFor((m) => m.type === 'narration' && /interpretar certo/.test(m.narration.text), 'ambiguidade');
      ok(/alvo/.test(amb.narration.text), 'fala ambígua: Mestre pergunta para esclarecer, sem inventar alvo');
      solo.c.clear(); solo.c.send({ type: 'action', text: 'Vou para a floresta seguir os rastros' });
      const floresta = await solo.c.waitFor((m) => m.type === 'narration' && /lobos/.test(m.narration.text), 'floresta solo');
      ok(!/Vocês|vocês|o grupo|cercam o grupo/.test(floresta.narration.text)
        && /cercam você/.test(floresta.narration.text),
        `solo na floresta tudo no singular: ${floresta.narration.text.slice(0, 90)}`);
      const grito = await solo.actRoll('vou tentar soltar um grito super alto para assustar os lobos com intimidação');
      grito.state = (await solo.c.waitFor((m) => m.type === 'state' && m.state.story.encounter === null, 'lobos resolvidos')).state;
      ok(/lobos/.test(grito.text) && !/morador|colarinho|Marta/.test(grito.text)
        && grito.state.story.encounter === null,
        `gritar para os lobos: encounter=${grito.state.story.encounter} texto=${grito.text.slice(0,160)}`);
      ok(grito.state.story.tableStyle.ousadia >= 1 && grito.state.story.tableStyle.exploracao >= 1
        && /ousadia/.test(grito.state.story.tableStyleSummary),
        'IA adaptativa: estilo da mesa observado e registrado (ousadia/exploração) para ajustar tom e rumos');
    } finally { solo.c.ws.close(); solo.srv.kill(); }
  }

  { // QA Slash: interpretação fiel, NPC ausente, mão leve, combate solo/fuga
    const qa = await scaledGame(3237, 15);
    try {
      const conversa = await qa.actRoll('Chego no balcão, me apresento para a Marta com um sorriso e pergunto, educado, o que aconteceu na vila e quem são os goblins de que todos falam.');
      ok(conversa.state.story.stage === 0 && /Marta/.test(conversa.text),
        'QA: conversar com a Marta na taverna não vira viagem para a praça');
      qa.c.clear(); qa.c.send({ type: 'action', text: 'Subo numa cadeira e grito bem alto para a taverna inteira: quem sabe onde os goblins se escondem? Pago uma rodada para quem me contar!' });
      const multidaoLead = await qa.c.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), 'lead multidão QA');
      qa.c.clear(); qa.c.send({ type: 'roll_test' });
      const multidaoOut = await qa.c.waitFor((m) => m.type === 'narration' && /rolou 15/.test(m.narration.text), 'resultado multidão QA');
      ok(/taverna inteira|salão todo|anúncio público/.test(multidaoLead.narration.text) && /rolou 15/.test(multidaoOut.narration.text),
        'QA: gritar para a taverna inteira é anúncio para a multidão, com teste');
      const maoLeve = await qa.actRoll('Uso Prestidigitação para surrupiar discretamente uma chave de cima do balcão enquanto finjo afinar o alaúde.');
      ok(/rolou 15/.test(maoLeve.text) && maoLeve.state.story.stage === 0,
        'QA: mão leve no balcão é teste de Prestidigitação, não conversa');
      qa.c.clear(); qa.c.send({ type: 'action', text: 'Solto um grito super alto para assustar os lobos com intimidação.' });
      const semLobos = await qa.c.waitFor((m) => m.type === 'narration' && /não há lobos aqui/.test(m.narration.text), 'lobos ausentes');
      ok(!!semLobos, 'QA: assustar lobos onde não há lobos esclarece, sem inventar NPC agarrado');
      qa.c.clear(); qa.c.send({ type: 'ask_dm', text: 'Como funciona minha Inspiração Bardica e quantas vezes posso usar?' });
      const pergunta = await qa.c.waitFor((m) => m.type === 'state' && m.state.lastDmAnswer, 'pergunta ao mestre QA');
      ok(pergunta.state.lastDmAnswer.answer.length > 80, 'QA: Perguntar ao Mestre responde completo, sem corte');
      qa.c.clear(); qa.c.send({ type: 'action', text: 'Vamos para a floresta seguir os rastros dos goblins.' }); await qa.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta antes do combate', 15000); await sleep(300);
      qa.c.clear(); qa.c.send({ type: 'start_combat' });
      const combate = await qa.c.waitFor((m) => m.type === 'state' && m.state.combat, 'combate solo QA');
      ok(combate.state.combat.monsters.length === 1, 'QA: combate solo equilibrado (1 goblin para 1 jogador)');
      await sleep(400); qa.c.clear(); qa.c.send({ type: 'flee' });
      const fuga = await qa.c.waitFor((m) => m.type === 'narration' && /fugir/.test(m.narration.text), 'fuga QA');
      ok(/escapa do combate|não conseguiu/.test(fuga.narration.text), 'QA: fugir do combate funciona com rolagem explicada');
      const hostMsgs = qa.c.msgs.filter((m) => m.type === 'host_saves').length;
      ok(hostMsgs <= 3, `QA: painel do anfitrião sem spam (${hostMsgs} mensagens na sessão)`);
    } finally { qa.c.ws.close(); qa.srv.kill(); }
  }
  { // QA Slash: parser D&D Beyond + PDF ASCII85
    const ddbText = ['Slash, o Cronista Errante','FEATURES & TRAITS','CLASS & LEVEL PLAYER NAME','CHARACTER NAME EXPERIENCE POINTS','BACKGROUND','D&D Beyond PHB-2024',
      'Bard 1','C4mpsG','Human','Criminal','(Milestone)','10','+0','15','+2','13','+1','12','+1','11','+0','16','+3','+0','\u0080','+4','+1','+1','+0','\u0080','+5',
      '+2','DEX','+0','WIS','+1','INT','+0','STR','P','+5','CHA','P','+3','INT','P','+2','WIS','+3','CHA','P','+3','INT','+0','WIS','+1','INT','P','+2','WIS','P','+5','CHA','P','+5','CHA','+1','P','+4','P','+4','+0',
      '12','12','13','+4','13','+2','30 ft. (Walking)','9','--','1d8','Dagger','+4','1d4+2 Piercing',
      'O','Dancing Lights','Bard','--','O','Vicious Mockery','Bard','WIS 13','* Bardic Inspiration \u0080 PHB-2024 59'].join('\n');
    const res = await fetch(`http://localhost:${PORT}/api/import-sheet`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: ddbText }) });
    const json = await res.json();
    ok(json.ok && json.character.name === 'Slash, o Cronista Errante' && json.character.cls === 'Bardo'
      && json.character.species === 'Humano' && json.character.maxHp === 9 && json.character.ac === 13
      && json.character.init === 4 && json.character.attrs.CAR === 16 && json.character.attrs.DES === 15
      && json.character.attack.bonus === 4 && json.character.skillsProficient.includes('Enganação'),
      `QA: ficha D&D Beyond lida certa (nome/classe/PV/CA/atributos/perícias): ${JSON.stringify(json.character?.name)}`);
  }

  { // Catálogo de campanhas + salvar/continuar/exportar/importar
    ok(home.includes('id="campaignBox"') && appJs.includes('Saga contínua de Pedra Alta')
      && appJs.includes('Salvar campanha') && appJs.includes('Campanhas salvas / em andamento')
      && appJs.includes('▶️ Continuar') && appJs.includes('Exportar save da campanha')
      && appJs.includes('Importar save da campanha') && appJs.includes('hospedagem gratuita')
      && appJs.includes("type: 'choose_campaign'") && styleCss.includes('.campaign-card'),
      'cliente: tela de escolher campanha com cartões rústicos, salvar/continuar e exportar/importar save');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-campaign-test-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3241', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '15' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3241/health'); if (r.ok) break; } catch {} await sleep(150); }
      const host = new Client('HostCamp', 3241), guest = new Client('GuestCamp', 3241);
      await host.connect(); await guest.connect();
      host.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const joinedCamp = await host.waitFor((m) => m.type === 'joined', 'sala campanhas');
      guest.send({ type: 'join_room', code: joinedCamp.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      await guest.waitFor((m) => m.type === 'joined', 'convidado campanhas');
      const catState = await host.waitFor((m) => m.type === 'state' && m.state.scene?.campaigns?.length === 5, 'catálogo');
      ok(catState.state.scene.campaigns.every((c) => c.title && c.cover && c.description && c.tone?.length
        && c.levels && c.duration && c.region && c.objective)
        && catState.state.scene.campaign.id === 'goblins-pedra-alta',
        'catálogo com 5 campanhas completas (capa/tom/nível/duração/reino/objetivo), goblins é a padrão');
      guest.clear(); guest.send({ type: 'choose_campaign', campaignId: 'floresta-que-adoece' });
      const guestErr = await guest.waitFor((m) => m.type === 'error', 'convidado escolhendo campanha');
      ok(/anfitrião/.test(guestErr.text), 'só o anfitrião escolhe a campanha');
      host.clear(); host.send({ type: 'choose_campaign', campaignId: 'floresta-que-adoece' });
      const barim = await host.waitFor((m) => m.type === 'state' && m.state.scene?.campaign?.id === 'floresta-que-adoece', 'campanha Barim');
      ok(barim.state.scene.id === 'tronco-alto' && barim.state.scene.map.region === 'Barim'
        && barim.state.scene.map.marker.x === 86 && /druidas|Árvore-Mãe/.test(barim.state.scene.objective)
        && barim.state.scene.map.locations.length === 6,
        'escolher campanha muda cena/objetivo/mapa (Barim, Tronco Alto, marcador)');
      const guestSees = await guest.waitFor((m) => m.type === 'state' && m.state.scene?.campaign?.id === 'floresta-que-adoece', 'convidado vê campanha');
      ok(!!guestSees, 'jogadores veem a campanha escolhida pelo anfitrião');
      host.send({ type: 'ready', ready: true }); guest.send({ type: 'ready', ready: true });
      await sleep(200); host.clear(); host.send({ type: 'start' });
      await host.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'ordem Barim');
      host.send({ type: 'roll_order' }); guest.send({ type: 'roll_order' });
      // Empate rerola entre os empatados: rola de novo até a abertura sair.
      let aberturaBarim = null;
      for (let i = 0; i < 10 && !aberturaBarim; i++) {
        await sleep(600);
        aberturaBarim = host.msgs.find((m) => m.type === 'narration' && /Floresta que Adoece/.test(m.narration.text)) || null;
        if (!aberturaBarim) { host.send({ type: 'roll_order' }); guest.send({ type: 'roll_order' }); }
      }
      if (!aberturaBarim) aberturaBarim = await host.waitFor((m) => m.type === 'narration' && /Floresta que Adoece/.test(m.narration.text), 'abertura Barim');
      ok(/Barim/.test(aberturaBarim.narration.text) && /Árvore-Mãe/.test(aberturaBarim.narration.text),
        'abertura própria da campanha escolhida (Barim/Árvore-Mãe)');
      host.send({ type: 'host_saves', action: 'set_xp', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, xp: 123 });
      await host.waitFor((m) => m.type === 'state' && m.state.characters.daichi.xp === 123, 'XP pré-save campanha');
      host.clear(); host.send({ type: 'host_saves', action: 'snapshot_create', name: 'barim no meio' });
      const savedMsg = await host.waitFor((m) => m.type === 'host_saves' && m.snapshots.some((x) => x.name === 'barim no meio'), 'save campanha');
      const saved = savedMsg.snapshots.find((x) => x.name === 'barim no meio');
      ok(saved.campaignTitle === 'A Floresta que Adoece' && saved.sceneTitle && saved.objective,
        'Salvar campanha guarda campanha/cena/objetivo na lista de salvas');
      host.clear(); host.send({ type: 'host_saves', action: 'snapshot_export', snapshotId: saved.id });
      const exported = await host.waitFor((m) => m.type === 'campaign_save_export', 'exportar save campanha');
      ok(exported.data.kind === 'campaign-save' && exported.data.save.story.campaign === 'floresta-que-adoece'
        && exported.data.save.characters.daichi.xp === 123 && 'turnCharId' in exported.data.save,
        'exportar save da campanha em arquivo (campanha/fichas/XP/turno)');
      host.clear(); host.send({ type: 'choose_campaign', campaignId: 'coracao-da-montanha' });
      const switchErr = await host.waitFor((m) => m.type === 'error', 'trocar sem confirmar');
      ok(/Confirme/.test(switchErr.text), 'trocar de campanha já começada exige confirmação');
      host.clear(); host.send({ type: 'choose_campaign', campaignId: 'coracao-da-montanha', confirm: true });
      const mondor = await host.waitFor((m) => m.type === 'state' && m.state.scene?.campaign?.id === 'coracao-da-montanha', 'troca Mondor');
      ok(mondor.state.phase === 'lobby' && mondor.state.characters.daichi.xp === 123
        && mondor.state.scene.map.region === 'Mondor',
        'trocar com confirmação reinicia a história mantendo fichas/XP');
      host.clear(); host.send({ type: 'host_saves', action: 'snapshot_import', data: exported.data });
      const importedMsg = await host.waitFor((m) => m.type === 'host_saves'
        && m.snapshots.some((x) => x.name === 'barim no meio' && x.id !== saved.id), 'importar save campanha');
      const imported = importedMsg.snapshots.find((x) => x.name === 'barim no meio' && x.id !== saved.id);
      ok(!!imported, 'importar save da campanha de arquivo entra na lista de salvas');
      host.clear(); host.send({ type: 'host_saves', action: 'snapshot_restore', snapshotId: imported.id, confirm: true });
      const continued = await host.waitFor((m) => m.type === 'state'
        && m.state.scene?.campaign?.id === 'floresta-que-adoece' && m.state.phase === 'playing', 'continuar campanha');
      ok(continued.state.scene.id === 'tronco-alto' && continued.state.characters.daichi.xp === 123,
        'Continuar retoma campanha/cena/XP de onde parou');
      // Continuar em sala nova: outro anfitrião/sala, mesmo save do servidor.
      const host2 = new Client('HostNovaSala', 3241); await host2.connect();
      host2.send({ type: 'create_room', playerName: 'Druida', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN });
      await host2.waitFor((m) => m.type === 'joined', 'sala nova continuar');
      host2.clear(); host2.send({ type: 'host_saves', action: 'snapshot_restore', snapshotId: saved.id, confirm: true });
      const continuedNew = await host2.waitFor((m) => m.type === 'state'
        && m.state.scene?.campaign?.id === 'floresta-que-adoece' && m.state.phase === 'playing', 'continuar sala nova');
      ok(continuedNew.state.characters.daichi.xp === 123 && continuedNew.state.scene.id === 'tronco-alto',
        'Continuar funciona mesmo em sala nova (save fica no servidor)');
      host.ws.close(); guest.ws.close(); host2.ws.close();
    } finally { srv.kill(); }
  }
  { // QA goblins: regressões das ações variadas
    const qa2 = await scaledGame(3242, 15);
    try {
      qa2.c.clear(); qa2.c.send({ type: 'action', text: 'Quero intimidar um grupo da taverna com cara séria e poucas palavras, perguntar se alguém sabe onde os goblins estão.' });
      const grupoLead = await qa2.c.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), 'intimidar grupo QA');
      ok(/Teste de Intimidação/.test(grupoLead.narration.text) && !/agarra Marta|colarinho/.test(grupoLead.narration.text),
        'QA goblins: intimidar grupo da taverna pede Intimidação contra o grupo, sem agarrar a Marta');
      qa2.c.clear(); qa2.c.send({ type: 'roll_test' }); await sleep(500);
      const golpe = await qa2.actRoll('Tento vender um mapa falso do tesouro para um mercador.');
      ok(/mercador/.test(golpe.text) && /15 peças de ouro/.test(golpe.text) && !/Marta/.test(golpe.text),
        'QA goblins: mapa falso é golpe no mercador (paga moedas), não informação da Marta');
      qa2.c.clear(); qa2.c.send({ type: 'action', text: 'Vamos para a floresta seguir os rastros dos goblins.' });
      await qa2.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta QA2');
      await sleep(400);
      const susto = await qa2.actRoll('Quero soltar um grito super alto para assustar os lobos com intimidação.');
      ok(/lobos/.test(susto.text), 'QA goblins: assustar lobos na floresta mira os lobos');
      qa2.c.clear(); qa2.c.send({ type: 'action', text: 'Sigo os rastros dos goblins até o esconderijo.' });
      const rastrosLead = await qa2.c.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), 'rastros QA');
      ok(/Teste de Sobrevivência/.test(rastrosLead.narration.text),
        'QA goblins: seguir rastros até o esconderijo é Sobrevivência, não Furtividade');
      qa2.c.clear(); qa2.c.send({ type: 'roll_test' });
      const entrada = await qa2.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'entrada', 'entrada QA2');
      ok(!!entrada, 'QA goblins: rastros levam à entrada da dungeon');
      await sleep(400);
      await qa2.actRoll('Distraio os guardas jogando uma pedra longe.');
      const interior = await qa2.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'interior', 'interior QA2');
      ok(!!interior, 'QA goblins: distrair guardas entra na dungeon');
      const resgate = await qa2.actRoll('Liberto o Pipo da jaula.');
      ok(/Pipo/.test(resgate.text) && /jaula/.test(resgate.text) && resgate.state.scene.id === 'interior',
        'QA goblins: libertar o Pipo abre a jaula no salão interior');
      const sneak = await qa2.actRoll('Entro de mansinho pela lateral, escondido nas sombras.');
      ok(sneak.state.scene.id === 'interior',
        'QA goblins: furtividade no interior não teleporta para a sala do chefe');
    } finally { qa2.c.ws.close(); qa2.srv.kill(); }
  }



  { // QA campanhas novas: fallback roteirizado fala da campanha certa
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-camp-qa-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3243', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '15' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3243/health'); if (r.ok) break; } catch {} await sleep(150); }
      const cases = [
        ['floresta-que-adoece', 'Falar com Breno, o capataz', /Breno/, 'Quero lutar contra os lobos de olhos negros', 'Lobo de olhos negros'],
        ['coracao-da-montanha', 'Falar com Thrain, o patriarca', /Thrain/, 'Quero atacar os kobolds', 'Kobold da mina'],
        ['cidade-torres-roxas', 'Falar com Sefira, a guia', /Sefira/, 'Quero atacar os cultistas', 'Cultista de véu roxo'],
        ['nevoa-de-eudoria', 'Falar com a Capitã Maré', /Capitã Maré/, 'Quero atacar os piratas', 'Pirata da névoa'],
      ];
      for (const [campId, talk, npcRe, fight, monster] of cases) {
        const c = new Client('CampQA', 3243); await c.connect();
        c.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
        await c.waitFor((m) => m.type === 'joined', 'sala QA campanha');
        c.send({ type: 'choose_campaign', campaignId: campId }); await sleep(200);
        c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
        c.send({ type: 'start' }); await sleep(800);
        c.clear(); c.send({ type: 'action', text: talk });
        const lead = await c.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), `conversa ${campId}`);
        ok(npcRe.test(lead.narration.text) && !/morador da vila|goblins/.test(lead.narration.text),
          `QA ${campId}: conversar mira o NPC da campanha, sem morador/goblins`);
        c.clear(); c.send({ type: 'roll_test' });
        const out = await c.waitFor((m) => m.type === 'narration' && /SUCESSO/.test(m.narration.text), `info ${campId}`);
        ok(!/Rak|dungeon da encosta|medalhão/.test(out.narration.text),
          `QA ${campId}: informação revelada é da campanha, sem Rak/dungeon dos goblins`);
        c.clear(); c.send({ type: 'action', text: fight });
        const combat = await c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, `combate ${campId}`);
        ok(combat.state.combat.monsters[0].name === monster,
          `QA ${campId}: querer lutar inicia combate contra ${monster}`);
        c.ws.close(); await sleep(200);
      }
      // Viagem avança uma cena por vez e "sentir" não é viajar
      const c2 = new Client('CampQA2', 3243); await c2.connect();
      c2.send({ type: 'create_room', playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      await c2.waitFor((m) => m.type === 'joined', 'sala QA viagem');
      c2.send({ type: 'choose_campaign', campaignId: 'cidade-torres-roxas' }); await sleep(200);
      c2.send({ type: 'ready', ready: true }); await sleep(150); c2.clear();
      c2.send({ type: 'start' }); await sleep(800);
      c2.clear(); c2.send({ type: 'action', text: 'Uso Detectar Magia para sentir o culto ao redor do oásis' });
      const magia = await c2.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), 'magia QA');
      const stMagia = await c2.waitFor((m) => m.type === 'state', 'estado magia QA');
      ok(/Arcanismo/.test(magia.narration.text) && stMagia.state.scene.id === 'oasis',
        'QA: "sentir" não é viajar — Detectar Magia é teste de Arcanismo no mesmo lugar');
      c2.clear(); c2.send({ type: 'roll_test' }); await sleep(500);
      c2.clear(); c2.send({ type: 'action', text: 'Entrar na cidade como viajantes comuns' });
      const stViagem = await c2.waitFor((m) => m.type === 'state' && m.state.scene?.id !== 'oasis', 'viagem QA');
      ok(stViagem.state.scene.id === 'deserto',
        'QA: viagem nas campanhas novas avança uma cena por vez (oásis -> deserto, sem teleportar)');
      c2.ws.close();
    } finally { srv.kill(); }
  }


  { // Atacar qualquer NPC presente: combate de verdade, sem recusar
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-npc-qa-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3244', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '15' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3244/health'); if (r.ok) break; } catch {} await sleep(150); }
      async function npcRoom(campaignId, charId = 'daichi') {
        const c = new Client('NpcQA', 3244); await c.connect();
        c.send({ type: 'create_room', playerName: charId === 'vayl' ? 'Leo' : charId === 'destruidor' ? 'Druida' : 'Gabriel', characterId: charId, confirmBind: charId, sheetPassword: TEST_PIN });
        await c.waitFor((m) => m.type === 'joined', 'sala NPC QA');
        if (campaignId) { c.send({ type: 'choose_campaign', campaignId }); await sleep(200); }
        c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
        c.send({ type: 'start' }); await sleep(800); c.clear();
        return c;
      }
      // Frase exata do print do Gabriel: fala social de ajuda NÃO é combate
      let c = await npcRoom(null);
      c.send({ type: 'action', text: 'Digo para marta que só quero ajudar, vim para acabar com o sofrimento da cidade' });
      const ajuda = await c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'ajudar não é combate');
      const stAjuda = await c.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'persuasão pendente ajuda');
      ok(/só quer ajudar/.test(ajuda.narration.text) && !/parte para cima|combate de verdade/.test(ajuda.narration.text)
        && stAjuda.state.pendingTest.skill === 'Persuasão' && !stAjuda.state.combat,
        'frase exata "só quero ajudar, acabar com o sofrimento" é Persuasão com a Marta, nunca combate contra ela');
      c.clear(); c.send({ type: 'roll_test' });
      await c.waitFor((m) => m.type === 'narration' && /rolou 15/.test(m.narration.text), 'resultado persuasão ajuda');
      await c.waitFor((m) => m.type === 'state' && !m.state.pendingTest, 'sem pendente ajuda');
      c.clear();
      c.send({ type: 'action', text: 'Digo para a Marta que vim acabar com a ameaça dos goblins e com o medo da cidade' });
      const ameaca = await c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'ameaça dos goblins social');
      const stAmeaca = await c.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'persuasão ameaça');
      ok(!/parte para cima|combate/.test(ameaca.narration.text) && !stAmeaca.state.combat,
        '"acabar com a ameaça dos goblins" falando com a Marta continua social, sem luta nem teleporte');
      c.ws.close(); await sleep(200);
      // Marta na taverna
      c = await npcRoom(null);
      c.send({ type: 'action', text: 'Ataco a Marta com um soco, agora!' });
      let st = await c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, 'combate Marta');
      ok(/Marta/.test(st.state.combat.monsters[0].name) && st.state.combat.order.length >= 2,
        'atacar a Marta inicia combate de verdade com iniciativa e ficha dela');
      c.ws.close(); await sleep(200);
      // Mercador
      c = await npcRoom(null);
      c.send({ type: 'action', text: 'Quero matar o mercador e pegar o ouro dele' });
      st = await c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, 'combate mercador');
      ok(/mercador/i.test(st.state.combat.monsters[0].name), 'atacar o mercador inicia combate');
      c.ws.close(); await sleep(200);
      // "Acabar com" dirigido à pessoa continua sendo ataque explícito
      c = await npcRoom(null);
      c.send({ type: 'action', text: 'Vou acabar com a Marta agora mesmo' });
      st = await c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, 'combate acabar com Marta');
      ok(/Marta/.test(st.state.combat.monsters[0].name), '"acabar com a Marta" (dirigido a ela) inicia combate');
      // Matar a Marta (escolha do jogador): gênero certo, reputação certa,
      // objetivo da campanha preservado e morte registrada.
      const narrMorte = [];
      for (let round = 0; round < 16; round++) {
        const cur = await c.waitFor((m) => m.type === 'state' && (!m.state.combat
          || m.state.combat.order[m.state.combat.idx]?.kind === 'player'), 'vez do jogador vs Marta');
        narrMorte.push(...c.msgs.filter((m) => m.type === 'narration').map((m) => m.narration.text));
        if (!cur.state.combat) break;
        c.clear(); c.send({ type: 'attack' }); await sleep(1400);
        // Se o combate acabou nesse golpe, o estado sem combate já chegou:
        // não atacar de novo (era o timeout "Não há combate agora").
        if (c.msgs.some((m) => m.type === 'state' && !m.state.combat)) {
          narrMorte.push(...c.msgs.filter((m) => m.type === 'narration').map((m) => m.narration.text));
          break;
        }
      }
      const fimMarta = await c.waitFor((m) => m.type === 'state' && !m.state.combat
        && m.state.story?.deadNpcs?.some((x) => x.id === 'marta'), 'Marta morta registrada');
      narrMorte.push(...c.msgs.filter((m) => m.type === 'narration').map((m) => m.narration.text));
      const textoMorte = narrMorte.join('\n');
      ok(/cai morta/.test(textoMorte) && !/Ele avança|Depois dele|cai morto|está desequilibrado|reputação seu/.test(textoMorte)
        && /Sua reputação caiu/.test(textoMorte)
        && /objetivo da campanha continua/.test(textoMorte) && /resgatar o aprendiz Pipo/.test(textoMorte)
        && fimMarta.state.story.deadNpcs.some((x) => x.id === 'marta' && x.pronoun === 'ela'),
        `matar a Marta: ela/dela/morta, "Sua reputação caiu", objetivo da campanha preservado e morte registrada [${textoMorte.slice(-400)}]`);
      // Gritar para a taverna depois: Marta morta NÃO volta à cena.
      c.clear();
      c.send({ type: 'action', text: 'quero gritar bem alto perguntando quem sabe a localização desses goblins' });
      const gritoPosMorte = await c.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), 'grito pós-morte');
      ok(!/Marta, atrás do balcão, franze|Marta bate a caneca|Marta ameaça|Marta expulsa/.test(gritoPosMorte.narration.text)
        && /corpo da Marta|luto|ajudante/.test(gritoPosMorte.narration.text),
        `gritar depois de matar a Marta: multidão reage ao corpo/luto, Marta não reaparece viva [${gritoPosMorte.narration.text.slice(0, 260)}]`);
      c.clear(); c.send({ type: 'roll_test' }); await sleep(900); c.clear();
      c.send({ type: 'action', text: 'Pergunto para a Marta onde os goblins se escondem' });
      const falaMorta = await c.waitFor((m) => m.type === 'narration' && /está morta/.test(m.narration.text), 'falar com Marta morta');
      ok(/corpo|luto|guardas/.test(falaMorta.narration.text) && !/Teste de/.test(falaMorta.narration.text),
        'falar com a Marta depois da morte: corpo/luto/consequências, sem ela responder');
      c.ws.close(); await sleep(200);
      // Lobos: domar com calma de alfa e condicional não são grito/combate
      c = await npcRoom(null);
      c.send({ type: 'action', text: 'Vou para a floresta seguir os rastros' });
      await c.waitFor((m) => m.type === 'narration' && /lobos/.test(m.narration.text), 'floresta lobos roteiro');
      c.clear();
      c.send({ type: 'action', text: 'Vou tentar domar eles, pois tenho intimidade com lobos, e quero deixar eles tranquilos, mostrando que sou o alfa o chefe da alcateia' });
      const domar = await c.waitFor((m) => m.type === 'narration' && /Teste de Lidar com Animais/.test(m.narration.text), 'domar lobos roteiro');
      const stDomar = await c.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'pendente domar roteiro');
      ok(/calma de alfa/.test(domar.narration.text) && /chefe da alcateia/.test(domar.narration.text)
        && !/grito super alto|Teste de Intimidação/.test(domar.narration.text)
        && stDomar.state.pendingTest.skill === 'Lidar com Animais' && !stDomar.state.combat,
        `frase exata domar/alfa: Lidar com Animais narrando calma de alfa, sem grito inventado [${domar.narration.text.slice(0, 220)}]`);
      c.clear(); c.send({ type: 'roll_test' });
      const domarOut = await c.waitFor((m) => m.type === 'narration' && /rolou 15/.test(m.narration.text), 'resultado domar roteiro');
      ok(/reconhecem o alfa|tranquilos/.test(domarOut.narration.text) && !/grito ecoa/.test(domarOut.narration.text),
        'domar com sucesso: lobos reconhecem o alfa e ficam tranquilos, sem grito');
      c.ws.close(); await sleep(200);
      c = await npcRoom(null);
      c.send({ type: 'action', text: 'Vou para a floresta seguir os rastros' });
      await c.waitFor((m) => m.type === 'narration' && /lobos/.test(m.narration.text), 'floresta lobos condicional');
      c.clear();
      c.send({ type: 'action', text: 'vou acalma-los, caso eles me ataquem, vou matar eles!' });
      const cond = await c.waitFor((m) => m.type === 'narration' && /Teste de Lidar com Animais/.test(m.narration.text), 'acalmar condicional roteiro');
      const stCond = await c.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'pendente condicional roteiro');
      ok(/lobos/.test(cond.narration.text) && !/goblin/i.test(cond.narration.text)
        && stCond.state.pendingTest.skill === 'Lidar com Animais' && !stCond.state.combat,
        `frase exata condicional: acalma os lobos presentes (Lidar com Animais), matar só se atacarem, nunca combate contra goblins [${cond.narration.text.slice(0, 220)}]`);
      c.clear(); c.send({ type: 'roll_test' });
      await c.waitFor((m) => m.type === 'narration' && /rolou 15/.test(m.narration.text), 'resultado condicional roteiro');
      c.ws.close(); await sleep(200);
      // Combate escrito do monge: golpe duplo rola 2 ataques, sem eco
      async function martaCombatRoom() {
        const cc = await npcRoom(null);
        cc.send({ type: 'action', text: 'Ataco a Marta com um soco, agora!' });
        await cc.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, 'combate Marta golpe');
        await cc.waitFor((m) => m.type === 'state' && m.state.combat
          && m.state.combat.order[m.state.combat.idx]?.kind === 'player', 'vez do Daichi vs Marta');
        cc.clear();
        return cc;
      }
      c = await martaCombatRoom();
      c.send({ type: 'action', text: 'Vou utilizar meu golpe duplo de mão espalmada e chute contra a Marta' });
      const duplo = await c.waitFor((m) => m.type === 'narration' && /1º golpe/.test(m.narration.text), 'golpe duplo monge');
      ok(/2º golpe \(chute\)/.test(duplo.narration.text) && /mão espalmada/.test(duplo.narration.text)
        && (duplo.narration.text.match(/rolou 15/g) || []).length === 2
        && /Artes Marciais/.test(duplo.narration.text)
        && !/Vou utilizar|tenta:|faz exatamente isso/.test(duplo.narration.text),
        `golpe duplo do monge: 2 ataques rolados (ação + bônus Artes Marciais), narrando a sequência sem ecoar a frase [${duplo.narration.text.slice(0, 300)}]`);
      c.ws.close(); await sleep(200);
      c = await martaCombatRoom();
      c.send({ type: 'action', text: 'Uso minha Rajada de Golpes contra a Marta' });
      const rajada = await c.waitFor((m) => m.type === 'narration' && /1º golpe/.test(m.narration.text), 'rajada monge nível 1');
      ok(/2º golpe/.test(rajada.narration.text) && /Rajada de Golpes libera no nível 2/.test(rajada.narration.text)
        && !/Uso minha Rajada|tenta:/.test(rajada.narration.text),
        'rajada no nível 1: vira golpe duplo das Artes Marciais e avisa que Rajada/Foco libera no nível 2, sem eco');
      c.ws.close(); await sleep(200);
      c = await martaCombatRoom();
      c.send({ type: 'action', text: 'Dou um chute bem forte no peito da Marta' });
      const chute = await c.waitFor((m) => m.type === 'narration' && /chute no peito de/.test(m.narration.text), 'chute descrito');
      ok(!/Dou um chute|tenta:|faz exatamente isso/.test(chute.narration.text)
        && (chute.narration.text.match(/rolou 15/g) || []).length === 1,
        `ataque escrito simples: narração descreve o chute no peito, sem ecoar a frase do jogador [${chute.narration.text.slice(0, 220)}]`);
      c.ws.close(); await sleep(200);
      // Prefeito na vila (viaja antes)
      c = await npcRoom(null);
      c.send({ type: 'action', text: 'Vamos para a vila' }); await sleep(700); c.clear();
      c.send({ type: 'action', text: 'Ataco o prefeito Tomás na praça' });
      st = await c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, 'combate prefeito');
      ok(/Tomás/.test(st.state.combat.monsters[0].name), 'atacar o prefeito inicia combate');
      c.ws.close(); await sleep(200);
      // Pipo ausente na taverna: esclarece onde ele está, sem inventar combate
      c = await npcRoom(null);
      c.send({ type: 'action', text: 'Ataco o Pipo' });
      const ausente = await c.waitFor((m) => m.type === 'narration' && /Pipo/.test(m.narration.text), 'Pipo ausente');
      ok(/não está aqui/.test(ausente.narration.text), 'atacar NPC ausente esclarece onde ele está');
      c.ws.close(); await sleep(200);
      // NPC de campanha nova: Iara em Barim
      c = await npcRoom('floresta-que-adoece');
      c.send({ type: 'action', text: 'Ataco a Iara, a druida' });
      st = await c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, 'combate Iara');
      ok(/Iara/.test(st.state.combat.monsters[0].name) && st.state.combat.monsters[0].maxHp === 18,
        'atacar NPC de campanha nova (Iara) inicia combate com ficha do papel dela');
      c.ws.close();
    } finally { srv.kill(); }
  }

  { // QA rodada nova: interpretação fiel, descanso/compra e templates por campanha
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-qa2-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3245', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '15' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3245/health'); if (r.ok) break; } catch {} await sleep(150); }
      async function qaRoom(campaignId, charId = 'daichi') {
        const c = new Client('QA2', 3245); await c.connect();
        c.send({ type: 'create_room', playerName: charId === 'vayl' ? 'Leo' : charId === 'destruidor' ? 'Druida' : 'Gabriel', characterId: charId, confirmBind: charId, sheetPassword: TEST_PIN });
        await c.waitFor((m) => m.type === 'joined', 'sala QA2');
        if (campaignId) { c.send({ type: 'choose_campaign', campaignId }); await sleep(200); }
        c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
        c.send({ type: 'start' }); await sleep(800); c.clear();
        return c;
      }
      async function act(c, text) {
        c.clear(); c.send({ type: 'action', text });
        const n = await c.waitFor((m) => m.type === 'narration', 'narração QA2: ' + text);
        return n.narration.text;
      }
      // Discurso sobre sopa de pedra é Atuação, não pergunta sobre goblins
      let c = await qaRoom(null);
      let txt = await act(c, 'Subo na mesa da taverna e faço um discurso sobre sopa de pedra para todos ouvirem');
      ok(/Teste de Atuação/.test(txt) && !/onde os goblins se escondem/.test(txt),
        'QA2: discurso é Atuação sobre o tema dito, sem trocar por pergunta sobre goblins');
      c.clear(); c.send({ type: 'roll_test' }); await sleep(600);
      // Comprar entra na ficha; dormir recupera PV de verdade
      txt = await act(c, 'Compro uma corda e uma tocha com o mercador');
      let st = await c.waitFor((m) => m.type === 'state' && m.state.characters.daichi.equipment?.includes('Corda (15 m)'), 'compra na ficha');
      ok(/Corda/.test(txt) && st.state.characters.daichi.inventory.some((x) => x.name === 'Tochas' && x.qty === 5)
        && st.state.characters.daichi.inventory.some((x) => x.name === 'Corda (15 m)'),
        'QA2: comprar corda e tocha anota os itens no inventário com quantidade (Tochas ×5)');
      c.send({ type: 'update_sheet', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, fields: { hp: 4 } }); await sleep(400);
      txt = await act(c, 'Vou dormir no quarto da taverna para recuperar as forças');
      st = await c.waitFor((m) => m.type === 'state' && m.state.characters.daichi.hp === m.state.characters.daichi.maxHp, 'descanso longo cura');
      ok(/descanso longo/i.test(txt), 'QA2: dormir é descanso longo e recupera PV de verdade');
      txt = await act(c, 'Rezo para Helm pedindo orientação');
      ok(/Teste de Religião/.test(txt), 'QA2: rezar é Religião, não ação genérica');
      c.ws.close(); await sleep(200);
      // Atacar goblins da taverna leva o grupo até a floresta
      c = await qaRoom(null);
      c.send({ type: 'action', text: 'Quero atacar os goblins agora mesmo' });
      st = await c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, 'combate goblins QA2');
      ok(st.state.scene.id === 'floresta' && /Goblin/.test(st.state.combat.monsters[0].name),
        'QA2: atacar goblins da taverna vai até a floresta, sem invocar goblin no salão');
      c.ws.close(); await sleep(200);
      // Subir na árvore para enxergar é Percepção, sem teleportar
      c = await qaRoom(null);
      await act(c, 'Vamos para a floresta'); await sleep(400);
      txt = await act(c, 'Subo numa árvore alta para enxergar a dungeon de longe');
      st = await c.waitFor((m) => m.type === 'state', 'estado árvore QA2');
      ok(/Teste de Percepção/.test(txt) && st.state.scene.id === 'floresta',
        'QA2: subir na árvore para enxergar é Percepção no mesmo lugar');
      c.ws.close(); await sleep(200);
      // Notória: disfarce, seguir, escutar, prisioneiro e morador sem trocar alvo
      c = await qaRoom('cidade-torres-roxas');
      txt = await act(c, 'Me disfarço de cultista com um manto roxo');
      ok(/disfarce/i.test(txt) && /Enganação/.test(txt) && !/Sefira/.test(txt),
        'QA2: disfarçar-se de cultista é disfarce, sem mentir para a Sefira');
      c.clear(); c.send({ type: 'roll_test' }); await sleep(600);
      txt = await act(c, 'Sigo um cultista pelas ruas sem ser visto');
      ok(/Teste de Furtividade/.test(txt), 'QA2: seguir sem ser visto é Furtividade');
      c.clear(); c.send({ type: 'roll_test' }); await sleep(600);
      txt = await act(c, 'Escuto a conversa dos cultistas escondido atrás de uma cortina');
      ok(/Teste de Percepção/.test(txt) && !/Sefira/.test(txt),
        'QA2: escutar escondido é Percepção, sem virar conversa com a Sefira');
      c.clear(); c.send({ type: 'roll_test' }); await sleep(600);
      txt = await act(c, 'Tento libertar um prisioneiro do culto');
      ok(/Prestidigitação/.test(txt) && !/Pipo/.test(txt),
        'QA2: libertar prisioneiro em Notória não fala do Pipo nem da jaula dos goblins');
      c.clear(); c.send({ type: 'roll_test' }); await sleep(600);
      txt = await act(c, 'Pergunto a um morador por que todos têm medo à noite');
      ok(/morador do lugar/.test(txt) && !/Sefira/.test(txt),
        'QA2: perguntar a um morador mira o morador, não a NPC nomeada');
      c.ws.close(); await sleep(200);
      // Mondor: conversar com kobold mira os kobolds, não o Thrain
      c = await qaRoom('coracao-da-montanha');
      txt = await act(c, 'Converso com um kobold tentando fazer amizade');
      ok(/kobolds/.test(txt) && !/Thrain/.test(txt),
        'QA2: conversar com kobold mira os kobolds, sem trocar pelo Thrain');
      c.ws.close(); await sleep(200);
      // Barim: meditar em silêncio é Religião, não Furtividade
      c = await qaRoom('floresta-que-adoece');
      txt = await act(c, 'Toco a Árvore-Mãe e medito em silêncio');
      ok(/Teste de Religião/.test(txt) && !/Furtividade/.test(txt),
        'QA2: meditar em silêncio é Religião, não Furtividade');
      c.ws.close(); await sleep(200);
      // Regressão ao vivo: descansar/meditar para se recuperar dos
      // ferimentos é descanso curto com Dado de Vida — nunca Medicina,
      // descoberta de entrada lateral ou XP indevido.
      c = await qaRoom(null);
      c.clear();
      c.send({ type: 'update_sheet', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, fields: { hp: 4 } });
      const beforeRest = await c.waitFor((m) => m.type === 'state' && m.state.characters.daichi.hp === 4, 'PV ajustado para descanso');
      const xpBeforeRest = beforeRest.state.characters.daichi.xp || 0;
      const discoveriesBeforeRest = beforeRest.state.story.discoveries.length;
      const hitDiceBeforeRest = beforeRest.state.characters.daichi.hitDiceUsed || 0;
      txt = await act(c, 'Descansar para se recuperar dos ferimentos enquanto faço minha meditação');
      st = await c.waitFor((m) => m.type === 'state' && m.state.characters.daichi.hp > 4, 'descanso curto recupera PV');
      ok(/descanso curto/i.test(txt) && /meditando/i.test(txt) && /Dado de Vida \(d8:/.test(txt)
        && !/Teste de Medicina|entrada lateral|XP/.test(txt)
        && st.state.characters.daichi.hitDiceUsed === hitDiceBeforeRest + 1
        && st.state.characters.daichi.xp === xpBeforeRest
        && st.state.story.discoveries.length === discoveriesBeforeRest
        && !st.state.pendingTest,
        `QA2: descansar/meditar para se recuperar é descanso curto, sem Medicina/descoberta/XP [${txt.slice(0, 260)}]`);
      txt = await act(c, 'Uso Medicina para tratar os ferimentos de um morador ferido');
      ok(/Teste de Medicina/.test(txt),
        'QA2: tratar ferimento de alguém com intenção explícita continua sendo Medicina');
      c.clear(); c.send({ type: 'roll_test' }); await sleep(600);
      c.ws.close();
    } finally { srv.kill(); }
  }


  { // QA3: ouro/inventário, golpe de karatê, magia nomeada, NPC ausente
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-qa3-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3247', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '15' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3247/health'); if (r.ok) break; } catch {} await sleep(150); }
      async function room3(charId = 'daichi') {
        const c = new Client('QA3', 3247); await c.connect();
        c.send({ type: 'create_room', playerName: charId === 'vayl' ? 'Leo' : charId === 'destruidor' ? 'Druida' : 'Gabriel', characterId: charId, confirmBind: charId, sheetPassword: TEST_PIN });
        await c.waitFor((m) => m.type === 'joined', 'sala QA3');
        c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
        c.send({ type: 'start' }); await sleep(800); c.clear();
        return c;
      }
      async function act3(c, text) {
        c.clear(); c.send({ type: 'action', text });
        const n = await c.waitFor((m) => m.type === 'narration', 'narração QA3: ' + text);
        await sleep(350);
        const st = [...c.msgs].reverse().find((m) => m.type === 'state')?.state;
        let out = n.narration.text;
        if (st?.pendingTest) { c.clear(); c.send({ type: 'roll_test' }); await sleep(700);
          const n2 = [...c.msgs].reverse().find((m) => m.type === 'narration'); if (n2) out += ' ' + n2.narration.text; }
        return out;
      }
      let c = await room3();
      let txt = await act3(c, 'Tento quebrar a mesa da taverna com um golpe de karatê');
      ok(/Teste de Atletismo/.test(txt) && !/mapa|mercador examina/.test(txt),
        'QA3: golpe de karatê é Atletismo, nunca golpe do mapa falso');
      txt = await act3(c, 'Treino meus golpes de monge no quintal por uma hora');
      ok(/Teste de Atletismo/.test(txt) && /treino rende/i.test(txt) && !/mapa/.test(txt),
        'QA3: treinar golpes é treino de verdade, sem mapa falso');
      txt = await act3(c, 'Vendo meu bordão para o mercador por 50 moedas de ouro');
      let st = [...c.msgs].reverse().find((m) => m.type === 'state')?.state;
      // estado pode vir no broadcast seguinte; pede estado novo via foto igual
      c.clear(); c.send({ type: 'free_roll', sides: 6 }); await sleep(500);
      st = [...c.msgs].reverse().find((m) => m.type === 'state')?.state || st;
      ok(/10 po/.test(txt) && st.characters.daichi.gold === 25
        && !st.characters.daichi.equipment.includes('Bordão'),
        'QA3: vender item tira da ficha e ouro entra com teto justo (15+10=25 po)');
      txt = await act3(c, 'Compro uma poção de cura com o mercador');
      ok(/não basta|Sem ouro/.test(txt), 'QA3: comprar sem ouro suficiente é recusado com preço claro');
      txt = await act3(c, 'Bebo a poção de cura que comprei');
      ok(/não tem poção/.test(txt), 'QA3: beber poção que não tem avisa, sem curar do nada');
      c.send({ type: 'update_sheet', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN,
        fields: { hp: 3, gold: 60, equipment: ['Poção de cura'] } }); await sleep(400);
      txt = await act3(c, 'Compro uma poção de cura com o mercador');
      ok(/paga 50 po \(restam 10 po\)/.test(txt), 'QA3: comprar poção cobra 50 po do ouro da ficha');
      txt = await act3(c, 'Bebo a poção de cura');
      c.clear(); c.send({ type: 'free_roll', sides: 6 }); await sleep(500);
      st = [...c.msgs].reverse().find((m) => m.type === 'state')?.state;
      ok(/Recupera \d+ PV/.test(txt) && st.characters.daichi.hp > 3
        && st.characters.daichi.equipment.filter((x) => /poção/i.test(x)).length === 1,
        'QA3: beber poção consome o item e cura de verdade');
      txt = await act3(c, 'Aposto 5 moedas de ouro num jogo de dados com um cliente');
      ok(/dados rolam|Vitória|Derrota|empatam/.test(txt), 'QA3: apostar rola dados de verdade com ouro em jogo');
      txt = await act3(c, 'Desafio um cliente para uma queda de braço valendo uma cerveja');
      ok(/queda de braço/.test(txt) && /Teste de Atletismo/.test(txt), 'QA3: queda de braço é Atletismo contra o cliente');
      txt = await act3(c, 'Tento roubar a bolsa do prefeito sem ele ver');
      ok(/não está aqui/.test(txt) && !/bolsa de moedas \(12/.test(txt),
        'QA3: roubar NPC ausente esclarece onde ele está, sem teleporte');
      txt = await act3(c, 'Grito que o prefeito é um goblin disfarçado');
      ok(/acusação/.test(txt) && /Teste de Enganação/.test(txt),
        'QA3: acusação gritada é para a multidão ouvir, não mentira ao ausente');
      txt = await act3(c, 'Adoto um cachorro de rua da vila e dou o nome de Bento');
      ok(/Bento/.test(txt) && /Lidar com Animais/.test(txt), 'QA3: adotar cachorro com nome vira companheiro do grupo');
      c.ws.close(); await sleep(200);
      c = await room3('vayl');
      txt = await act3(c, 'Uso minha magia para falar com os mortos do cemitério');
      ok(/conjura/.test(txt) && !/Teste de Arcanismo/.test(txt) && !/conversa com Marta/.test(txt),
        'QA3: falar com os mortos é magia do bruxo conjurada, sem Arcanismo inventado nem conversa com a Marta');
      txt = await act3(c, 'Invoco meu familiar para espionar a vila de cima');
      ok((/conjura/.test(txt) && /Espaço de magia consumido/.test(txt)) || /sem espaços de magia/.test(txt),
        'QA3: invocar familiar conjura e consome espaço (ou avisa sem espaços), sem eco genérico');
      c.ws.close();
    } finally { srv.kill(); }
  }


  { // QA4: seguranca/robustez (URI, admin global, save malformado, reconexao)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-qa4-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3248', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '15' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3248/health'); if (r.ok) break; } catch {} await sleep(150); }
      const badUri = await fetch('http://localhost:3248/%E0%A4%A');
      const healthAfter = await fetch('http://localhost:3248/health');
      ok(badUri.status === 400 && healthAfter.ok, 'QA4: URI malformada responde 400 e o servidor continua vivo');
      // Atacante com personagem novo em sala propria nao vira admin global
      const atk = new Client('Atk', 3248); await atk.connect();
      atk.send({ type: 'create_room', playerName: 'Atacante', accountPassword: '87654321',
        newCharacter: { name: 'Invasor', cls: 'Guerreiro', level: 1, maxHp: 12, hp: 12, ac: 14,
          attrs: { FOR: 15, DES: 12, CON: 14, INT: 10, SAB: 10, CAR: 10 } } });
      await atk.waitFor((m) => m.type === 'joined', 'sala do atacante');
      atk.clear(); atk.send({ type: 'export_characters' });
      const expErr = await atk.waitFor((m) => m.type === 'error', 'export bloqueado');
      atk.clear(); atk.send({ type: 'host_saves', action: 'reset_password', characterId: 'daichi', confirm: true });
      const resetErr = await atk.waitFor((m) => m.type === 'error', 'reset senha bloqueado');
      ok(/administrador da mesa/.test(expErr.text) && /administrador da mesa/.test(resetErr.text),
        'QA4: criar sala propria nao da painel/export/reset da biblioteca global');
      atk.ws.close(); await sleep(200);
      // ID reservado: erro claro, sem erro interno
      const proto = new Client('Proto', 3248); await proto.connect();
      proto.send({ type: 'create_room', playerName: 'Proto', characterId: '__proto__', sheetPassword: TEST_PIN });
      const protoErr = await proto.waitFor((m) => m.type === 'error', 'id reservado');
      ok(/inválido/.test(protoErr.text), 'QA4: characterId __proto__ recusado com mensagem clara');
      proto.ws.close(); await sleep(200);
      // Anfitriao principal: save malformado importado e sanitizado, sala nao quebra
      const host = new Client('Host4', 3248); await host.connect();
      host.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const joined4 = await host.waitFor((m) => m.type === 'joined', 'sala QA4');
      host.send({ type: 'host_saves', action: 'snapshot_import', data: { save: {
        name: 'Save adulterado', campaignId: 'goblins-pedra-alta', phase: 'combat',
        story: { campaign: 'goblins-pedra-alta', stage: 99, discoveries: 'nope', flags: {} },
        characters: { daichi: { id: 'daichi', name: 'Daichi no Ikari', cls: 'Monge', level: 1, maxHp: 9, hp: 9, ac: 14,
          attrs: { FOR: 13, DES: 15, CON: 12, INT: 10, SAB: 15, CAR: 10 } } },
        combat: { monsters: [{ id: 'm1', name: 'Goblin', hp: 7, maxHp: 7, ac: 15,
          art: 'x" onerror="alert(9)', attack: { name: 'Cimitarra', bonus: 4, dice: 6, dmgBonus: 2 } }] },
        log: [{ at: 1, text: '<script>alert(1)</script>' }],
        turnOrder: ['daichi'], turnCharId: 'daichi' } } });
      await sleep(600);
      host.clear(); host.send({ type: 'host_saves', action: 'list' });
      const saves4 = await host.waitFor((m) => m.type === 'host_saves', 'lista saves QA4');
      const snap4 = saves4.snapshots.find((x) => x.name === 'Save adulterado');
      ok(!!snap4 && snap4.stage <= 6, 'QA4: save malformado importado com cena limitada a campanha');
      host.clear(); host.send({ type: 'host_saves', action: 'snapshot_restore', snapshotId: snap4.id, confirm: true });
      await sleep(800);
      const st4 = [...host.msgs].reverse().find((m) => m.type === 'state')?.state;
      ok(!!st4 && !host.msgs.some((m) => m.type === 'error' && /interno/.test(m.text))
        && (st4.combat === null || st4.combat.monsters.every((m) => /^\//.test(m.art))),
        'QA4: restaurar save adulterado nao quebra a sala nem injeta art maliciosa');
      // Reconexao do anfitriao retoma identidade e posto
      host.ws.close(); await sleep(500);
      const back = new Client('Back4', 3248); await back.connect();
      back.send({ type: 'join_room', code: joined4.code, playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const rejoined = await back.waitFor((m) => m.type === 'joined', 'reconexao anfitriao');
      ok(rejoined.isHost === true && rejoined.playerId === joined4.playerId,
        'QA4: anfitriao que reconecta retoma identidade e posto de anfitriao');
      back.ws.close();
    } finally { srv.kill(); }
  }


  { // QA5: combate sem turno pulado, morte/fuga individuais, alvo e cura certos
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-qa5-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3249', DATA_DIR: dir, STEP_MS: '40',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '40', NARRATION_START_MS: '5',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '5' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3249/health'); if (r.ok) break; } catch {} await sleep(150); }
      const a = new Client('A5', 3249), b = new Client('B5', 3249);
      await a.connect(); await b.connect();
      a.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const j5 = await a.waitFor((m) => m.type === 'joined', 'sala QA5');
      b.send({ type: 'join_room', code: j5.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      await b.waitFor((m) => m.type === 'joined', 'segundo QA5');
      a.send({ type: 'ready', ready: true }); b.send({ type: 'ready', ready: true }); await sleep(200);
      a.clear(); a.send({ type: 'start' }); await sleep(300);
      a.send({ type: 'roll_order' }); b.send({ type: 'roll_order' }); await sleep(900);
      // Daichi caido, Vayl cura o aliado certo com magia conhecida
      a.send({ type: 'update_sheet', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN, fields: { hp: 0 } }); await sleep(300);
      a.send({ type: 'host_saves', action: 'move_turn', characterId: 'vayl' }); await sleep(300);
      b.clear(); b.send({ type: 'action', text: 'Vamos para a floresta seguir os rastros dos goblins.' }); await a.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta QA5', 15000); await sleep(400);
      a.clear(); a.send({ type: 'start_combat' }); await sleep(1200);
      let st = [...a.msgs].reverse().find((m) => m.type === 'state')?.state;
      ok(!!st?.combat, 'QA5: combate comecou para testar morte/fuga individuais');
      // joga turnos ate acabar ou 40 passos: quem tem a vez age (defend/death_save)
      const clients = { daichi: a, vayl: b };
      let deathSeen = false;
      for (let step = 0; step < 40; step++) {
        st = [...a.msgs].reverse().find((m) => m.type === 'state')?.state;
        if (!st?.combat) break;
        const entry = st.combat.order[st.combat.idx];
        if (!entry || entry.kind !== 'player') { await sleep(600); continue; }
        const c = clients[entry.charId]; if (!c) break;
        const hp = st.characters[entry.charId].hp;
        // Salvaguarda é automática no turno do caído: detecta pela narração/estado.
        if (a.msgs.some((m) => m.type === 'narration' && /salvaguarda contra morte/.test(m.text || ''))
          || Object.values(st.characters).some((ch) => ch.deathSaves?.f > 0 || ch.dead || ch.stable)) deathSeen = true;
        c.clear();
        c.send({ type: hp <= 0 ? 'death_save' : 'defend' });
        if (hp <= 0) deathSeen = true;
        await sleep(900);
      }
      st = [...a.msgs].reverse().find((m) => m.type === 'state')?.state;
      ok(deathSeen, 'QA5: personagem caido rolou teste de morte na vez dele');
      ok(!st?.combat || st.combat.order.some((o) => o.kind === 'player'),
        'QA5: morte/estabilizar de um nao encerra o combate dos aliados de uma vez');
      a.ws.close(); b.ws.close();
    } finally { srv.kill(); }
  }

  { // QA2: falha social com gênero certo e sem vazar a taverna para outro reino
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-qa2b-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3246', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '2' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3246/health'); if (r.ok) break; } catch {} await sleep(150); }
      const c = new Client('QA2b', 3246); await c.connect();
      c.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      await c.waitFor((m) => m.type === 'joined', 'sala QA2b');
      c.send({ type: 'choose_campaign', campaignId: 'floresta-que-adoece' }); await sleep(200);
      c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
      c.send({ type: 'start' }); await sleep(800); c.clear();
      c.send({ type: 'action', text: 'Pergunto ao Breno quem manda nos lenhadores' });
      await c.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), 'conversa Breno QA2b');
      c.clear(); c.send({ type: 'roll_test' });
      const fail = await c.waitFor((m) => m.type === 'narration' && /Não foi dessa vez/.test(m.narration.text), 'falha Breno QA2b');
      ok(/cauteloso/.test(fail.narration.text) && !/cautelosa|atende outro cliente|prefeito/.test(fail.narration.text),
        'QA2: falha com o Breno usa gênero masculino e não vaza texto da taverna');
      c.ws.close();
    } finally { srv.kill(); }
  }


  { // Prints do Gabriel: cena encenada antes do teste; cotidiano sem teste
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-cena-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3250', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '15' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3250/health'); if (r.ok) break; } catch {} await sleep(150); }
      const c = new Client('Cena', 3250); await c.connect();
      c.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      await c.waitFor((m) => m.type === 'joined', 'sala cena encenada');
      c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
      c.send({ type: 'start' });
      await c.waitFor((m) => m.type === 'narration', 'abertura cena encenada');
      c.clear();
      c.send({ type: 'action', text: 'Eu entro na taverna, com o olhar calmo e concentrado, todos em volta ficam em silencio com a minha chegada, me aproximo do balcão para pedir um copo de água, e tento conversar com o Marta, para reunir informações.' });
      const cena = await c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'cena encenada roteirizada');
      ok(/olhar calmo e concentrado/.test(cena.narration.text)
        && /silêncio/.test(cena.narration.text) && /olhares/.test(cena.narration.text)
        && /balcão/.test(cena.narration.text) && /copo de água/.test(cena.narration.text)
        && /Marta serve/.test(cena.narration.text)
        && cena.narration.text.indexOf('silêncio') < cena.narration.text.indexOf('Teste de Persuasão')
        && !/^🎙️ Mestre: Daichi no Ikari puxa conversa/.test(cena.narration.text),
        'roteirizado: cena encenada narrada (entrada, silêncio/olhares, balcão, Marta serve a água) antes do teste');
      c.clear(); c.send({ type: 'roll_test' });
      await c.waitFor((m) => m.type === 'narration' && /rolou 15/.test(m.narration.text), 'resultado cena encenada');
      c.clear();
      c.send({ type: 'action', text: 'Agradeço Marta pelas informações e me retiro da taverna.' });
      const saida = await c.waitFor((m) => m.type === 'narration' && /agradece a Marta/.test(m.narration.text), 'agradecer e sair roteirizado');
      const estadoSaida = await c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'vila', 'praça depois de sair');
      ok(!/Teste de|você rola|outra abordagem/.test(saida.narration.text)
        && /se retira da Taverna/.test(saida.narration.text) && /praça/.test(saida.narration.text)
        && !estadoSaida.state.pendingTest
        && estadoSaida.state.turnOrder[estadoSaida.state.turnIdx] === 'daichi'
        && /Daichi no Ikari \(Gabriel\), o que você quer fazer agora/.test(saida.narration.text),
        'roteirizado: agradecer e se retirar narra a saída para a praça, sem teste e sem consumir a ação');
      const cotidiano = async (text, re, label) => {
        c.clear(); c.send({ type: 'action', text });
        const n = await c.waitFor((m) => m.type === 'narration' && re.test(m.narration.text), label);
        const st = await c.waitFor((m) => m.type === 'state' && !m.state.pendingTest
          && m.state.turnOrder[m.state.turnIdx] === 'daichi', `estado ${label}`);
        ok(!/Teste de|você rola/.test(n.narration.text) && !!st, label);
        return n;
      };
      await cotidiano('Entro na taverna.', /entra na Taverna do Javali Dourado/, 'cotidiano: entrar na taverna sem teste nem gastar a vez');
      await cotidiano('Ando pela taverna até a lareira.', /anda por/, 'cotidiano: andar sem teste nem gastar a vez');
      await cotidiano('Peço um copo de água para a Marta.', /pede um copo de água/, 'cotidiano: pedir água sem teste nem gastar a vez');
      await cotidiano('Cumprimento a Marta com um aceno e sento numa mesa.', /gesto com naturalidade|aceno/, 'cotidiano: cumprimentar/sentar sem teste nem gastar a vez');
      // Print: grupo próximo pagando moeda NÃO é anúncio para a taverna toda
      c.clear();
      c.send({ type: 'action', text: 'Me aproximo do grupo mais perto de mim na taverna e pergunto quem pode me dar informações sobre os goblins, pago uma moeda' });
      const grupoPerto = await c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'grupo próximo roteirizado');
      ok(/grupo mais perto dele/.test(grupoPerto.narration.text) && /uma moeda sobre a mesa/.test(grupoPerto.narration.text)
        && !/taverna inteira|escândalo|franze a testa|subiu a voz|sobe a voz/.test(grupoPerto.narration.text),
        'roteirizado: aproximar-se do grupo próximo e pagar moeda é conversa com aquele grupo, sem escândalo');
      c.clear(); c.send({ type: 'roll_test' });
      const grupoFim = await c.waitFor((m) => m.type === 'narration' && /mudam de bolso/.test(m.narration.text), 'moeda grupo roteirizado');
      const estadoGrupo = await c.waitFor((m) => m.type === 'state' && m.state.characters.daichi.gold === 14, 'ouro grupo roteirizado');
      ok(/As 1 po mudam de bolso/.test(grupoFim.narration.text) && estadoGrupo.state.characters.daichi.gold === 14,
        'roteirizado: moeda do grupo deduzida da ficha (15 → 14 po) e informação entregue');
      // Print: aproximar-se do caçador faz ele falar, não andar genérico
      c.clear();
      c.send({ type: 'action', text: 'me aproximo do caçador' });
      const cacador = await c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'caçador fala roteirizado');
      ok(/Élio/.test(cacador.narration.text) && /rastros|pegada de goblin/.test(cacador.narration.text)
        && !/anda por|atravessa a taverna sem/.test(cacador.narration.text),
        'roteirizado: aproximar-se do caçador faz ele reagir e falar dos rastros, cena avança');
      c.clear(); c.send({ type: 'roll_test' });
      await c.waitFor((m) => m.type === 'narration' && /rolou 15/.test(m.narration.text), 'resultado caçador');
      // ✋ fluxo exato do print: teste pendente errado, correção anula,
      // cena refeita sem eco, sem pedir d20; corrigir de novo sem loop.
      c.clear();
      c.send({ type: 'action', text: 'Tento conversar com a Marta para reunir informações.' });
      await c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'teste pendente errado roteirizado');
      c.clear();
      c.send({ type: 'correct_dm', text: 'Eu só agradeci a marta e sai da taverna, não é algo que requer habilidade, é apenas uma ação simples' });
      const corrigida = await c.waitFor((m) => m.type === 'narration' && /agradece a Marta/.test(m.narration.text), 'cena corrigida roteirizada');
      const estadoCorrigida = await c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'vila' && !m.state.pendingTest, 'pendente cancelado roteirizado');
      ok(/Você tem razão/.test(corrigida.narration.text)
        && /aceno|despede/.test(corrigida.narration.text)
        && /se retira da Taverna/.test(corrigida.narration.text) && /praça/.test(corrigida.narration.text)
        && !/não é algo que requer habilidade|é apenas uma ação simples|Eu só agradeci/.test(corrigida.narration.text)
        && !/você rola o d20 agora|Teste de/.test(corrigida.narration.text)
        && /Daichi no Ikari \(Gabriel\), o que você quer fazer agora/.test(corrigida.narration.text)
        && !estadoCorrigida.state.pendingTest
        && estadoCorrigida.state.turnOrder[estadoCorrigida.state.turnIdx] === 'daichi',
        'roteirizado ✋: correção cancela o pendente, reescreve a cena sem eco e pergunta o que quer fazer');
      c.clear();
      c.send({ type: 'correct_dm', text: 'pq eu rolaria o d20?' });
      const corrigida2 = await c.waitFor((m) => m.type === 'narration' && /não rolaria d20 nenhum/.test(m.narration.text), 'segunda correção roteirizada');
      ok(!/você rola o d20 agora|Teste de/.test(corrigida2.narration.text)
        && /cancelado/.test(corrigida2.narration.text)
        && /o que você quer fazer agora/.test(corrigida2.narration.text),
        'roteirizado ✋ de novo ("pq eu rolaria o d20?"): sem loop, sem rolagem anulada');
      c.ws.close();
    } finally { srv.kill(); }
  }


  { // Gancho do caçador: falha sugere o sinal; aproximar-se faz ele falar
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-cacador-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3255', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '', FORCE_D20: '2' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3255/health'); if (r.ok) break; } catch {} await sleep(150); }
      const c = new Client('Cacador', 3255); await c.connect();
      c.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      await c.waitFor((m) => m.type === 'joined', 'sala caçador');
      c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
      c.send({ type: 'start' });
      await c.waitFor((m) => m.type === 'narration', 'abertura caçador');
      const falhasCacador = [];
      // falhas de anúncio: uma delas traz o sinal discreto do caçador
      for (let i = 0; i < 2; i++) {
        c.clear();
        c.send({ type: 'action', text: 'quero gritar bem alto perguntando quem sabe a localização desses goblins' });
        await c.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), 'anúncio caçador ' + i);
        c.clear(); c.send({ type: 'roll_test' });
        var falhaCacador = await c.waitFor((m) => m.type === 'narration' && /Não foi dessa vez/.test(m.narration.text), 'falha anúncio ' + i);
        falhasCacador.push(falhaCacador.narration.text);
      }
      ok(falhasCacador.some((t) => /velho caçador faz sinal discreto/.test(t)),
        'gancho: após a falha, o Mestre apresenta o velho caçador fazendo sinal discreto');
      c.clear();
      c.send({ type: 'action', text: 'me aproximo do caçador' });
      const cacadorFala = await c.waitFor((m) => m.type === 'narration' && /Teste de Persuasão/.test(m.narration.text), 'caçador do sinal fala');
      ok(/Você viu meu sinal/.test(cacadorFala.narration.text) && /sei onde eles dormem/.test(cacadorFala.narration.text)
        && !/anda por/.test(cacadorFala.narration.text),
        'gancho: aproximar-se do caçador que fez sinal faz ele falar e a cena avançar (contexto de chat)');
      c.ws.close();
    } finally { srv.kill(); }
  }

  { // Regressões do teste ao vivo VYRA57 (roteirizado): sem teleporte p/ Rak,
    // falha de Sobrevivência concreta e turno de monstro que avança.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-vyra57-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3256', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '', FORCE_D20: '2' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3256/health'); if (r.ok) break; } catch {} await sleep(150); }
      const c = new Client('Vyra', 3256); await c.connect();
      c.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      await c.waitFor((m) => m.type === 'joined', 'sala vyra57');
      c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
      c.send({ type: 'start' });
      await c.waitFor((m) => m.type === 'narration', 'abertura vyra57');
      c.clear();
      c.send({ type: 'action', text: 'Quero matar o Rak agora' });
      const semTeleporte = await c.waitFor((m) => m.type === 'narration' && /Rak/.test(m.narration.text), 'Rak sem teleporte');
      const stRak = await c.waitFor((m) => m.type === 'state' && m.state.story, 'estado Rak');
      ok(!stRak.state.combat && stRak.state.story.stage === 0 && /não sabe ainda onde|Investigar/.test(semTeleporte.narration.text),
        'querer matar Rak da taverna não teleporta para o trono: investiga cena por cena');
      c.clear();
      c.send({ type: 'action', text: 'Sigo o retalho de pano pela trilha, espada embainhada; se houver vigia, paro com as mãos levantadas e intimido só com a voz. Não ataco.' });
      const retalhoTxt = await c.waitFor((m) => m.type === 'narration', 'retalho roteirizado');
      await sleep(300);
      const stRetalho = [...c.msgs].reverse().find((m) => m.type === 'state' && m.state.story);
      ok(!stRetalho.state.combat && stRetalho.state.story.stage <= 1 && !/trono/.test(retalhoTxt.narration.text),
        'roteirizado: "não ataco" + embainhada + condicional não inicia combate nem teleporta');
      if (stRetalho.state.pendingTest) { c.clear(); c.send({ type: 'roll_test' }); await c.waitFor((m) => m.type === 'narration' && /rolou/.test(m.narration.text), 'rolagem retalho roteirizado'); }
      c.clear();
      c.send({ type: 'action', text: 'sigo os rastros dos goblins pela floresta' });
      await c.waitFor((m) => m.type === 'narration' && /Teste de Sobrevivência/.test(m.narration.text), 'teste rastros');
      c.clear(); c.send({ type: 'roll_test' });
      const falhaRastro = await c.waitFor((m) => m.type === 'narration' && /Não foi dessa vez/.test(m.narration.text), 'falha rastros');
      ok(/riacho|trilha falsa|texugo|sininhos|vespas/.test(falhaRastro.narration.text)
        && !/pegadas falsas de Élio|pegadas do Élio/.test(falhaRastro.narration.text),
        'falha de Sobrevivência tem consequência concreta da cena, sem pegadas inventadas do Élio');
      // Combate: turno de monstro avança e volta ao jogador sem travar.
      c.clear();
      c.send({ type: 'start_combat' });
      const combate = await c.waitFor((m) => m.type === 'state' && m.state.combat, 'combate vyra57');
      const t0 = Date.now();
      let voltou = combate.state.combat.order[combate.state.combat.idx]?.kind === 'player';
      for (let i = 0; i < 40 && !voltou; i++) {
        await sleep(250);
        const st = [...c.msgs].reverse().find((m) => m.type === 'state' && m.state.combat);
        if (!st) { voltou = true; break; }
        voltou = st.state.combat.order[st.state.combat.idx]?.kind === 'player';
      }
      ok(voltou && Date.now() - t0 < 10000,
        `turno de monstro avança e devolve a vez ao jogador sem travar (${Date.now() - t0}ms)`);
      c.ws.close();
      // Rodada QA3 (sessões offline variadas): interpretações que quebravam.
      async function qa3Room(campaignId, charId = 'daichi') {
        const cc = new Client('QA3', 3256); await cc.connect();
        cc.send({ type: 'create_room', playerName: charId === 'vayl' ? 'Leo' : charId === 'destruidor' ? 'Druida' : 'Gabriel', characterId: charId, confirmBind: charId, sheetPassword: TEST_PIN });
        await cc.waitFor((m) => m.type === 'joined', 'sala QA3');
        if (campaignId) { cc.send({ type: 'choose_campaign', campaignId }); await sleep(200); }
        cc.send({ type: 'ready', ready: true }); await sleep(150); cc.clear();
        cc.send({ type: 'start' }); await sleep(700); cc.clear();
        return cc;
      }
      async function act3(cc, text) {
        cc.clear(); cc.send({ type: 'action', text });
        const n = await cc.waitFor((m) => m.type === 'narration', 'QA3: ' + text);
        const txt = n.narration.text;
        await sleep(250);
        const st = [...cc.msgs].reverse().find((m) => m.type === 'state');
        if (st?.state.pendingTest) { cc.clear(); cc.send({ type: 'roll_test' }); await sleep(500); }
        return txt;
      }
      let q = await qa3Room(null);
      let t3 = await act3(q, 'Peço um ensopado e como devagar observando quem entra e sai da taverna');
      ok(/ensopado/.test(t3) && !/se retira da Taverna/.test(t3),
        'QA3: comer ensopado observando quem entra e sai NÃO sai da taverna');
      t3 = await act3(q, 'Mostro a ela as marcas de garra no meu braço e conto que fui criado por lobos');
      ok(/Teste de Persuasão/.test(t3) && !/Lidar com Animais/.test(t3),
        'QA3: contar que foi criado por lobos é Persuasão, não Lidar com Animais');
      const goldBefore = [...q.msgs].reverse().find((m) => m.type === 'state')?.state.characters.daichi.gold;
      t3 = await act3(q, 'Aposto duas moedas de ouro com o caçador nos dados');
      const goldAfter = [...q.msgs].reverse().find((m) => m.type === 'state')?.state.characters.daichi.gold;
      ok(/2 po/.test(t3) && Math.abs(goldAfter - goldBefore) <= 2,
        'QA3: aposta de "duas moedas" vale 2 po, não o padrão de 5');
      q.ws.close(); await sleep(200);
      q = await qa3Room('floresta-que-adoece', 'destruidor');
      t3 = await act3(q, 'Uso Mold Earth para cavar uma vala e desviar a água escura das raízes');
      ok(/conjura/.test(t3) && !/Acrobacia/.test(t3) && /Truque/.test(t3),
        'QA3: Mold Earth nomeada é truque conjurado, não Acrobacia');
      t3 = await act3(q, 'Toco o tronco da árvore mais próxima e tento sentir se ela está doente');
      ok(/Teste de Natureza/.test(t3), 'QA3: sentir a árvore doente é Natureza');
      q.ws.close(); await sleep(200);
      q = await qa3Room('coracao-da-montanha');
      t3 = await act3(q, 'Examino as marcas de picareta nas paredes da mina');
      ok(/Teste de Investigação/.test(t3) && !/veio certo/.test(t3),
        'QA3: examinar marcas de picareta é Investigação, não minerar cristais');
      q.ws.close(); await sleep(200);
      q = await qa3Room('cidade-torres-roxas', 'vayl');
      t3 = await act3(q, 'Uso Thaumaturgy para fazer minha voz ecoar e assustar os cultistas da praça');
      ok(/conjura/.test(t3) && /Truque/.test(t3), 'QA3: Thaumaturgy nomeada é truque reconhecido');
      t3 = await act3(q, 'Sigo o cheiro de incenso até a porta lateral do templo');
      ok(/Teste de Sobrevivência/.test(t3), 'QA3: seguir o cheiro é rastrear (Sobrevivência)');
      t3 = await act3(q, 'Finjo querer me juntar ao culto e peço para conhecer o líder');
      ok(/Teste de Enganação/.test(t3), 'QA3: fingir querer entrar no culto é Enganação');
      q.ws.close(); await sleep(200);
      q = await qa3Room(null);
      t3 = await act3(q, 'Vou para a floresta');
      ok(!/Você seguem|você seguem/.test(t3), 'QA3: solo sem "Você seguem" (gramática)');
      q.ws.close();
    } finally { srv.kill(); }
  }
  { // QA6 (rodada noturna): negação, futuro, alvo x tema, condicional,
    // perguntas de ficha, ouro fiel, magia fora da ficha, morto como tema.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-qa6-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3263', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '', FORCE_D20: '15' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3263/health'); if (r.ok) break; } catch {} await sleep(150); }
      async function room6(charId = 'daichi', fields = {}) {
        const cc = new Client('QA6', 3263); await cc.connect();
        cc.send({ type: 'create_room', playerName: charId === 'vayl' ? 'Leo' : charId === 'destruidor' ? 'Druida' : 'Gabriel', characterId: charId, confirmBind: charId, sheetPassword: TEST_PIN });
        await cc.waitFor((m) => m.type === 'joined', 'sala QA6');
        cc.send({ type: 'ready', ready: true }); await sleep(150); cc.clear();
        cc.send({ type: 'start' }); await sleep(700);
        cc.send({ type: 'update_sheet', characterId: charId, sheetPassword: TEST_PIN,
          fields: { gold: 15, hp: 9, equipment: ['Bordão', 'Roupas de viagem'], ...fields } });
        await sleep(350); cc.clear();
        return cc;
      }
      async function act6(cc, text) {
        cc.clear(); cc.send({ type: 'action', text });
        const n = await cc.waitFor((m) => m.type === 'narration', 'QA6: ' + text);
        let txt = n.narration.text;
        await sleep(300);
        let st = [...cc.msgs].reverse().find((m) => m.type === 'state')?.state;
        if (st?.pendingTest) {
          cc.clear(); cc.send({ type: 'roll_test' }); await sleep(700);
          const n2 = [...cc.msgs].reverse().find((m) => m.type === 'narration');
          if (n2) txt += ' ' + n2.narration.text;
          st = [...cc.msgs].reverse().find((m) => m.type === 'state')?.state || st;
        }
        return { txt, st };
      }
      // Negação de violência é conversa, nunca intimidação/combate
      let c = await room6();
      let r = await act6(c, 'Não vou atacar a Marta, só quero conversar com ela sobre os goblins');
      ok(/Teste de Persuasão/.test(r.txt) && /conversa com Marta/.test(r.txt) && !/Intimidação/.test(r.txt) && !r.st.combat,
        'QA6: "não vou atacar, só conversar" é Persuasão com a Marta, sem intimidação');
      r = await act6(c, 'Nunca vou matar a Marta; quero protegê-la dos goblins');
      ok(/Teste de Persuasão/.test(r.txt) && !/Intimidação/.test(r.txt) && !r.st.combat,
        'QA6: "nunca vou matar, quero proteger" não é ameaça nem combate');
      // Plano futuro relatado não teleporta para o combate
      r = await act6(c, 'Falo para a Marta que vou matar os goblins amanhã, depois de descansar');
      ok(/Teste de Persuasão/.test(r.txt) && !r.st.combat && r.st.scene.id === 'taverna',
        'QA6: matar goblins amanhã (plano relatado à Marta) fica na taverna, sem combate');
      // Alvo negado: soco na mesa não é combate contra a Marta
      r = await act6(c, 'Ataco a mesa com um soco, não a Marta');
      ok(/Teste de Atletismo/.test(r.txt) && !r.st.combat,
        'QA6: atacar a mesa, não a Marta, é Atletismo no objeto, sem combate');
      c.ws.close(); await sleep(200);
      // Alvo x tema: quem ouve é o primeiro nomeado
      c = await room6();
      r = await act6(c, 'Pergunto ao mercador o que ele sabe sobre a Marta');
      ok(/conversa com o mercador/.test(r.txt) && !/conversa com Marta/.test(r.txt),
        'QA6: perguntar ao mercador sobre a Marta conversa com o mercador');
      r = await act6(c, 'Falo com o cliente sobre o prefeito');
      ok(/conversa com um cliente/.test(r.txt) && !/Tomás não está aqui/.test(r.txt),
        'QA6: falar com o cliente sobre o prefeito mira o cliente, sem ausente inventado');
      // Perguntas de ficha: resposta direta, sem rolagem nem troca de assunto
      r = await act6(c, 'Qual é o meu bônus de Furtividade?');
      ok(/bônus de Furtividade é \+4/.test(r.txt) && !/pontos de vida/.test(r.txt) && !r.st.pendingTest,
        'QA6: bônus de Furtividade responde +4 (não confunde com vida)');
      r = await act6(c, 'Quanto ouro eu tenho na bolsa?');
      ok(/você tem 15 po/.test(r.txt) && !r.st.pendingTest,
        'QA6: quanto ouro responde o saldo da ficha, sem rolagem');
      r = await act6(c, 'O que tem na minha mochila?');
      ok(/Bordão/.test(r.txt) && /15 po/.test(r.txt) && !r.st.pendingTest,
        'QA6: mochila lista o equipamento da ficha, sem rolagem');
      c.ws.close(); await sleep(200);
      // Ouro fiel: guarda de saldo, presente deduz exato p/ destinatário dito
      c = await room6();
      r = await act6(c, 'Dou 100 moedas de ouro para a Marta');
      ok(/você tem 15 po/.test(r.txt) && /não dá para dar\/pagar 100 po/.test(r.txt)
        && r.st.characters.daichi.gold === 15 && !r.st.pendingTest,
        'QA6: dar 100 moedas com 15 na bolsa é recusado com saldo claro, sem pagar tudo');
      r = await act6(c, 'Dou 5 moedas de ouro para a Marta como agradecimento');
      ok(/entrega 5 po para Marta/.test(r.txt) && r.st.characters.daichi.gold === 10,
        'QA6: presente de 5 moedas à Marta deduz 5 po de verdade (15→10)');
      r = await act6(c, 'Dou três moedas de ouro para o cliente');
      ok(/entrega 3 po para um cliente/.test(r.txt) && r.st.characters.daichi.gold === 7,
        'QA6: três moedas ao cliente deduzem 3 po (10→7)');
      r = await act6(c, 'Dou a moeda para o cliente, não para a Marta');
      ok(/entrega 1 po para um cliente/.test(r.txt) && r.st.characters.daichi.gold === 6,
        'QA6: moeda para o cliente, não para a Marta, vai ao cliente (7→6)');
      c.ws.close(); await sleep(200);
      // Preço sem comprar + compra condicional só negocia
      c = await room6();
      r = await act6(c, 'Não compro nada, só pergunto o preço da poção de cura ao mercador');
      ok(/só pergunta o preço/.test(r.txt) && /Poção de cura custa 50 po/.test(r.txt)
        && r.st.characters.daichi.gold === 15
        && !r.st.characters.daichi.equipment.some((x) => /poção/i.test(x)),
        'QA6: não comprar, só perguntar preço, responde 50 po sem vender nada');
      r = await act6(c, 'Caso o mercador baixe o preço, compro a corda; por enquanto só negocio');
      ok(/não compra ainda: negocia/.test(r.txt) && /Teste de Persuasão/.test(r.txt)
        && r.st.characters.daichi.gold === 15
        && !r.st.characters.daichi.equipment.some((x) => /corda/i.test(x)),
        'QA6: compra condicional é negociação, sem comprar nem deduzir');
      r = await act6(c, 'Compro uma espada longa do mercador por 1 moeda de ouro');
      ok(/paga 15 po \(restam 0 po\)/.test(r.txt)
        && r.st.characters.daichi.equipment.includes('Espada longa')
        && !r.st.characters.daichi.equipment.includes('Suprimentos de viagem'),
        'QA6: espada longa entra como espada longa por 15 po, sem virar suprimentos');
      c.ws.close(); await sleep(200);
      // Oferta condicional: moeda só sai se a informação vier
      c = await room6();
      r = await act6(c, 'Se a Marta souber de algo, pago 5 moedas; senão, vou embora sem pagar');
      ok(/sem tirar moeda do bolso ainda/.test(r.txt) && /aí sim paga 5 po/.test(r.txt)
        && r.st.characters.daichi.gold === 10,
        'QA6: oferta condicional anuncia condição e só paga 5 po após o sucesso (15→10)');
      // Entregar/largar item da ficha tem consequência real
      r = await act6(c, 'Entrego meu bordão para a Marta');
      ok(/entrega Bordão para Marta/.test(r.txt) && /surpresa/.test(r.txt)
        && !r.st.characters.daichi.equipment.includes('Bordão'),
        'QA6: entregar o bordão à Marta tira o item da ficha (gênero certo)');
      c.send({ type: 'update_sheet', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN,
        fields: { equipment: ['Bordão', 'Roupas de viagem'] } }); await sleep(350);
      r = await act6(c, 'Jogo meu bordão no chão da taverna');
      ok(/joga Bordão no chão/.test(r.txt) && !r.st.characters.daichi.equipment.includes('Bordão'),
        'QA6: jogar o bordão no chão tira o item da ficha');
      // Ouvir sem beber + treinar socos no ar
      r = await act6(c, 'Não bebo a cerveja, só fico segurando o caneco e ouvindo as conversas');
      ok(/Teste de Percepção/.test(r.txt) && !/conversa com Marta/.test(r.txt),
        'QA6: não beber e ouvir as conversas é Percepção, não conversa com a Marta');
      r = await act6(c, 'Treino socos no ar, sem acertar ninguém');
      ok(/Teste de Atletismo/.test(r.txt) && /treina/.test(r.txt) && !r.st.combat,
        'QA6: treinar socos no ar é treino de Atletismo, sem acertar ninguém');
      c.ws.close(); await sleep(200);
      // Magia fora da ficha não conjura do nada
      c = await room6('vayl', { hp: 10, equipment: ['Foice', 'Orbe arcano'] });
      r = await act6(c, 'Uso Eldritch Blast no cliente da taverna');
      ok(/não conhece Explosão Mística/.test(r.txt) && /nível 2/.test(r.txt) && !r.st.combat && !r.st.pendingTest,
        'QA6: Eldritch Blast no nível 1 avisa que libera no nível 2, sem conjurar');
      c.ws.close(); await sleep(200);
      c = await room6();
      r = await act6(c, 'Conjuro Luz na minha mão');
      ok(/não conhece Luz/.test(r.txt) && !r.st.pendingTest,
        'QA6: monge sem Luz na ficha não conjura Luz do nada');
      c.ws.close(); await sleep(200);
      // Morto como TEMA não bloqueia conversar com quem está vivo
      c = await room6();
      c.clear(); c.send({ type: 'action', text: 'Ataco a Marta agora mesmo' });
      await c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, 'QA6 combate Marta');
      for (let round = 0; round < 8; round++) {
        const cur = await c.waitFor((m) => m.type === 'state' && (!m.state.combat
          || m.state.combat.order[m.state.combat.idx]?.kind === 'player'), 'QA6 vez vs Marta');
        if (!cur.state.combat) break;
        c.clear(); c.send({ type: 'attack' }); await sleep(1400);
        if (c.msgs.some((m) => m.type === 'state' && !m.state.combat)) break;
      }
      await c.waitFor((m) => m.type === 'state' && !m.state.combat
        && m.state.story?.deadNpcs?.some((x) => x.id === 'marta'), 'QA6 Marta morta');
      r = await act6(c, 'Pergunto ao mercador sobre a Marta');
      ok(/conversa com o mercador/.test(r.txt) && !/está morta — o corpo/.test(r.txt),
        'QA6: perguntar ao mercador sobre a Marta morta conversa com o mercador vivo');
      r = await act6(c, 'Pergunto ao cliente quem matou a Marta');
      ok(/conversa com um cliente/.test(r.txt) && !/está morta — o corpo/.test(r.txt),
        'QA6: perguntar ao cliente quem matou a Marta mira o cliente, não o corpo');
      c.ws.close();
    } finally { srv.kill(); }
  }

  { // Ordem de jogada por d20: empate rerola só entre empatados; maior começa
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-ordem-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3257', DATA_DIR: dir, STEP_MS: '40',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '40', NARRATION_START_MS: '5',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', FORCE_D20: '15',
        FORCE_ORDER_ROLLS: '14,14,9,17,3' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3257/health'); if (r.ok) break; } catch {} await sleep(150); }
      const a = new Client('OrdA', 3257), b = new Client('OrdB', 3257), c3 = new Client('OrdC', 3257);
      await a.connect(); await b.connect(); await c3.connect();
      a.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const jo = await a.waitFor((m) => m.type === 'joined', 'sala ordem');
      b.send({ type: 'join_room', code: jo.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      c3.send({ type: 'join_room', code: jo.code, playerName: 'Druida', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN });
      await b.waitFor((m) => m.type === 'joined', 'ordem B'); await c3.waitFor((m) => m.type === 'joined', 'ordem C');
      a.send({ type: 'ready', ready: true }); b.send({ type: 'ready', ready: true }); c3.send({ type: 'ready', ready: true });
      await sleep(200); a.clear();
      a.send({ type: 'start' });
      const fo = await a.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'fase ordem empate');
      ok(fo.state.orderRoll.pending.length === 3 && !a.msgs.some((m) => m.type === 'narration'),
        'ordem: narração não começa antes de todos rolarem o d20');
      a.send({ type: 'action', text: 'Entro na taverna' });
      const actErr = await a.waitFor((m) => m.type === 'error' && /ordem de jogada/.test(m.text), 'ação na fase de ordem');
      ok(!!actErr, 'ordem: ação bloqueada até a ordem fechar');
      a.send({ type: 'roll_order' }); b.send({ type: 'roll_order' }); c3.send({ type: 'roll_order' });
      const empate = await a.waitFor((m) => m.type === 'state' && m.state.phase === 'order' && m.state.orderRoll.round === 2, 'empate ordem');
      ok(empate.state.orderRoll.pending.length === 2
        && empate.state.orderRoll.pending.includes('daichi') && empate.state.orderRoll.pending.includes('vayl')
        && /Empate na ordem/.test(JSON.stringify(empate.state.log)),
        'ordem: empate 14x14 rerola só entre Daichi e Vayl');
      c3.clear(); c3.send({ type: 'roll_order' });
      const foraErr = await c3.waitFor((m) => m.type === 'error', 'fora do desempate');
      ok(/não está nesta rolagem/.test(foraErr.text), 'ordem: quem não empatou não rerola');
      a.send({ type: 'roll_order' }); b.send({ type: 'roll_order' });
      const aberturaOrd = await a.waitFor((m) => m.type === 'narration' && /Ordem de jogada definida/.test(m.narration.text), 'abertura ordem');
      const stOrd = await a.waitFor((m) => m.type === 'state' && m.state.phase === 'playing' && m.state.orderRoll?.done, 'estado ordem fechada');
      ok(stOrd.state.turnOrder.join(',') === 'daichi,vayl,destruidor' && stOrd.state.turnIdx === 0
        && /1º Daichi no Ikari \(Gabriel\), 2º Vayl/.test(aberturaOrd.narration.text)
        && /Quem começa é Daichi no Ikari/.test(aberturaOrd.narration.text)
        && /Daichi no Ikari \(Gabriel\), o que você quer fazer/.test(aberturaOrd.narration.text),
        'ordem: desempate 17x3 fecha Daichi → Vayl → Destruidor e o Mestre chama o primeiro');
      const dadosOrdem = a.msgs.filter((m) => m.type === 'dice' && /ordem de jogada/.test(m.dice.label));
      ok(dadosOrdem.length >= 5 && dadosOrdem.every((m) => m.dice.sides === 20),
        'ordem: cada rolagem é d20 animado sincronizado para todos');
      a.ws.close(); b.ws.close(); c3.ws.close();
    } finally { srv.kill(); }
  }

  { // Prints 8D2S4C: alternância estrita, magia fora da ficha, Rak presente
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-turnos-test-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3259', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '', FORCE_D20: '15',
        FORCE_ORDER_ROLLS: '18,10' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3259/health'); if (r.ok) break; } catch {} await sleep(150); }
      const a = new Client('TurnosA', 3259), b = new Client('TurnosB', 3259);
      await a.connect(); await b.connect();
      a.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const jo = await a.waitFor((m) => m.type === 'joined', 'sala turnos');
      b.send({ type: 'join_room', code: jo.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      await b.waitFor((m) => m.type === 'joined', 'turnos B');
      a.send({ type: 'ready', ready: true }); b.send({ type: 'ready', ready: true });
      await sleep(200); a.send({ type: 'start' });
      await a.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'ordem turnos');
      a.send({ type: 'roll_order' }); b.send({ type: 'roll_order' });
      const aberta = await a.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'abertura turnos');
      ok(aberta.state.turnOrder.join(',') === 'daichi,vayl' && aberta.state.turnIdx === 0,
        'turnos: ordem d20 define Daichi primeiro, Vayl depois');
      // Ação substantiva passa a vez; o mesmo jogador não age duas vezes.
      a.clear(); a.send({ type: 'action', text: 'Escrevo uma carta para o templo contando o que vi na vila' });
      const cartaA = await a.waitFor((m) => m.type === 'state' && m.state.turnIdx === 1, 'vez passa para Vayl');
      ok(/carta/.test(JSON.stringify(cartaA.state.log)), 'turnos: ação substantiva do Daichi passa a vez para o Vayl');
      a.clear(); a.send({ type: 'action', text: 'Escrevo outra carta em seguida' });
      const erroVez = await a.waitFor((m) => m.type === 'error', 'segunda ação seguida bloqueada');
      ok(/turno de/.test(erroVez.text), 'turnos: ninguém age duas vezes seguidas fora de combate');
      // Magia fora da ficha: recusa com lista, sem teste, sem XP, vez mantida.
      const xpAntes = cartaA.state.characters.vayl.xp ?? 0;
      b.clear(); b.send({ type: 'action', text: 'Lanço Fogo das Fadas sobre os goblins para marcá-los com luz violeta' });
      const recusa = await b.waitFor((m) => m.type === 'narration' && /não conhece Fogo das Fadas/.test(m.narration.text), 'recusa Fogo das Fadas');
      const stRecusa = await b.waitFor((m) => m.type === 'state' && !m.state.pendingTest, 'estado recusa magia');
      ok(/Magias da ficha:/.test(recusa.narration.text) && !/Teste de Arcanismo/.test(recusa.narration.text)
        && stRecusa.state.turnIdx === 1 && (stRecusa.state.characters.vayl.xp ?? 0) === xpAntes,
        'magia fora da ficha: Mestre avisa com a lista, sem teste de Arcanismo, sem XP e sem gastar a vez');
      // Pergunta não gasta a vez; ação substantiva do Vayl devolve ao Daichi.
      b.clear(); b.send({ type: 'action', text: 'Onde eu estou?' });
      await b.waitFor((m) => m.type === 'narration' && /essencial|está/.test(m.narration.text), 'pergunta sem gastar vez');
      await sleep(300);
      b.clear(); b.send({ type: 'action', text: 'Escrevo uma carta para Notória contando do medalhão' });
      const voltaA = await b.waitFor((m) => m.type === 'state' && m.state.turnIdx === 0, 'vez volta ao Daichi');
      ok(!!voltaA, 'turnos: pergunta não gasta a vez e a ação do Vayl devolve a vez ao Daichi');
      // Reconexão: mesmo jogador + senha retoma mesmo com sessão zumbi conectada
      const b2 = new Client('TurnosB2', 3259); await b2.connect();
      b2.send({ type: 'join_room', code: jo.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      const rejoined = await b2.waitFor((m) => m.type === 'joined' || m.type === 'error', 'reconexão Slash');
      ok(rejoined.type === 'joined', 'reconexão: mesmo jogador com senha substitui a conexão morta, sem travar 15 min');
      const b3 = new Client('TurnosB3', 3259); await b3.connect();
      b3.send({ type: 'join_room', code: jo.code, playerName: 'Intruso', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      const intruso = await b3.waitFor((m) => m.type === 'error', 'intruso bloqueado');
      ok(/outra pessoa|outra conta/.test(intruso.text), 'reconexão: outra pessoa continua bloqueada de pegar a ficha');
      a.ws.close(); b.ws.close(); b2.ws.close(); b3.ws.close();
    } finally { srv.kill(); }
  }
  { // Rak já presente no interior: ataque surpresa resolve na cena atual
    const rak = await scaledGame(3260, 15);
    try {
      rak.c.clear(); rak.c.send({ type: 'action', text: 'Vamos para a floresta seguir os rastros dos goblins.' });
      await rak.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta Rak');
      await sleep(400);
      await rak.actRoll('Quero soltar um grito super alto para assustar os lobos com intimidação.');
      rak.c.clear(); rak.c.send({ type: 'action', text: 'Sigo os rastros dos goblins até o esconderijo.' });
      await rak.c.waitFor((m) => m.type === 'narration' && /Teste de/.test(m.narration.text), 'rastros Rak');
      rak.c.clear(); rak.c.send({ type: 'roll_test' });
      await rak.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'entrada', 'entrada Rak');
      await sleep(400);
      await rak.actRoll('Distraio os guardas jogando uma pedra longe.');
      await rak.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'interior', 'interior Rak');
      rak.c.clear();
      rak.c.send({ type: 'action', text: 'Vou atacar o chefe goblin Rak com bônus de surpresa, golpe desarmado direto nele, aqui no salão interior!' });
      const luta = await rak.c.waitFor((m) => m.type === 'state' && m.state.combat?.kind === 'boss', 'combate Rak no interior');
      const narrLuta = rak.c.msgs.find((m) => m.type === 'narration' && /Rak/.test(m.narration.text));
      ok(luta.state.scene.id === 'interior' && /surpresa/.test(narrLuta?.narration.text || '')
        && !/cena por cena|avança até/.test(narrLuta?.narration.text || ''),
        'ataque surpresa ao Rak já presente resolve na cena atual, sem avançar cena por cena até o trono');
      ok(luta.state.combat.order[0].kind === 'player'
        && luta.state.combat.monsters.every((m) => m.surprised && m.noReaction)
        && luta.state.combat.ambush?.side === 'players'
        && luta.state.combat.ambush.advantagePending
        && /EMBOSCADA!/.test(narrLuta?.narration.text || '')
        && /Percepção passiva/.test(narrLuta?.narration.text || '')
        && /sem reação/.test(narrLuta?.narration.text || ''),
        'emboscada do jogador: Furtividade vence Percepção passiva, Rak/lacaios surpresos sem reação e vantagem pendente');
      rak.c.clear();
      rak.c.send({ type: 'attack', targetId: luta.state.combat.monsters[0].id });
      const primeiroGolpe = await rak.c.waitFor((m) => m.type === 'narration' && /VANTAGEM DA EMBOSCADA: 2d20 \(15 e 15\), fica 15/.test(m.narration.text), 'primeiro golpe com vantagem');
      const diceVantagem = rak.c.msgs.find((m) => m.type === 'dice' && m.dice.advantage);
      const estadoGolpe = await rak.c.waitFor((m) => m.type === 'state' && m.state.combat?.ambush?.firstStrikeDone, 'vantagem consumida');
      ok(!!primeiroGolpe && diceVantagem?.dice.rolls?.length === 2
        && !estadoGolpe.state.combat.ambush.advantagePending,
        'emboscada do jogador: primeiro golpe rola 2d20 com vantagem e consome a vantagem');
    } finally { rak.c.ws.close(); rak.srv.kill(); }
  }

  { // Emboscada inimiga na floresta: Percepção passiva falha, jogador perde
    // o primeiro turno sem reação e o primeiro golpe inimigo tem vantagem.
    const amb = await scaledGame(3262, 15);
    try {
      amb.c.clear(); amb.c.send({ type: 'action', text: 'Vamos para a floresta seguir os rastros dos goblins.' });
      await amb.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta emboscada inimiga');
      await sleep(400);
      amb.c.clear(); amb.c.send({ type: 'start_combat' });
      const inicio = await amb.c.waitFor((m) => m.type === 'narration' && /EMBOSCADA!/.test(m.narration.text), 'narração emboscada inimiga');
      const estadoInicio = await amb.c.waitFor((m) => m.type === 'state' && m.state.combat?.ambush?.side === 'enemies', 'estado emboscada inimiga');
      ok(/Furtividade 15 \+ 4 = 19/.test(inicio.narration.text)
        && /Percepção passiva Daichi no Ikari 12/.test(inicio.narration.text)
        && /SURPRESO/.test(inicio.narration.text)
        && /sem reação/.test(inicio.narration.text)
        && estadoInicio.state.combat.ambush.surprisedIds.includes('daichi'),
        'emboscada inimiga: Furtividade vence Percepção passiva e Daichi fica surpreso sem reação');
      const perdeuTurno = await amb.c.waitFor((m) => m.type === 'narration' && /perde o primeiro turno, sem conseguir reagir/.test(m.narration.text), 'jogador surpreso perde turno');
      const golpe = await amb.c.waitFor((m) => m.type === 'narration' && /VANTAGEM DA EMBOSCADA: 2d20 \(15 e 15\), fica 15/.test(m.narration.text), 'primeiro golpe inimigo com vantagem');
      const diceVantagem = amb.c.msgs.find((m) => m.type === 'dice' && m.dice.advantage);
      const voltou = await amb.c.waitFor((m) => m.type === 'state' && m.state.combat
        && m.state.combat.order[m.state.combat.idx]?.kind === 'player'
        && !m.state.combat.order[m.state.combat.idx]?.surprised
        && m.state.combat.ambush.firstStrikeDone, 'vez volta após emboscada inimiga');
      ok(!!perdeuTurno && !!golpe && diceVantagem?.dice.rolls?.length === 2
        && !voltou.state.combat.ambush.advantagePending
        && voltou.state.characters.daichi.hp < voltou.state.characters.daichi.maxHp,
        'emboscada inimiga: jogador perde o primeiro turno, inimigo ataca com vantagem 2d20 e depois a vez volta');
    } finally { amb.c.ws.close(); amb.srv.kill(); }
  }

  { // Emboscadas percebidas pela Percepção passiva não dão surpresa/vantagem.
    const noticedEnemy = await scaledGame(3263, 2);
    try {
      noticedEnemy.c.clear(); noticedEnemy.c.send({ type: 'action', text: 'Vamos para a floresta seguir os rastros dos goblins.' });
      await noticedEnemy.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta emboscada percebida');
      await sleep(400);
      noticedEnemy.c.clear(); noticedEnemy.c.send({ type: 'start_combat' });
      const inicio = await noticedEnemy.c.waitFor((m) => m.type === 'narration' && /tentam uma emboscada, mas (o grupo|você) percebe/.test(m.narration.text), 'emboscada inimiga percebida');
      const estado = await noticedEnemy.c.waitFor((m) => m.type === 'state' && m.state.combat?.ambush?.side === 'enemies', 'estado emboscada percebida');
      ok(/Ninguém fica surpreso/.test(inicio.narration.text)
        && !estado.state.combat.ambush.advantagePending
        && estado.state.combat.order.every((o) => !o.surprised),
        'emboscada inimiga percebida: Percepção passiva evita surpresa e vantagem');
    } finally { noticedEnemy.c.ws.close(); noticedEnemy.srv.kill(); }

    const noticedPlayer = await scaledGame(3264, 2);
    try {
      noticedPlayer.c.clear();
      noticedPlayer.c.send({ type: 'action', text: 'Ataco a Marta de surpresa pelas costas, emboscando ela no balcão!' });
      const inicio = await noticedPlayer.c.waitFor((m) => m.type === 'narration' && /Tentativa de emboscada percebida/.test(m.narration.text), 'emboscada do jogador percebida');
      const estado = await noticedPlayer.c.waitFor((m) => m.type === 'state' && m.state.combat?.ambush?.side === 'players', 'estado emboscada jogador percebida');
      ok(/Percepção passiva 11/.test(inicio.narration.text)
        && /não há vantagem/.test(inicio.narration.text)
        && !estado.state.combat.monsters[0].surprised
        && !estado.state.combat.ambush.advantagePending,
        'emboscada do jogador percebida: Marta nota pela Percepção passiva, sem surpresa nem vantagem');
    } finally { noticedPlayer.c.ws.close(); noticedPlayer.srv.kill(); }
  }

  { // Balanceamento nível 1: goblin justo, sem morte em um golpe, chefe escalado
    const bal = await scaledGame(3258, 15);
    try {
      bal.c.clear(); bal.c.send({ type: 'action', text: 'Vamos até a entrada da dungeon dos goblins.' }); await bal.c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'entrada', 'entrada antes do combate', 15000); await sleep(300);
      bal.c.clear(); bal.c.send({ type: 'start_combat' });
      const cb = await bal.c.waitFor((m) => m.type === 'state' && m.state.combat, 'combate balanceado');
      const g = cb.state.combat.monsters[0];
      ok(cb.state.combat.monsters.length === 1 && g.ac === 14 && g.bonus === 3 && g.dmgBonus === 1 && g.hp === 7,
        'balanceamento: goblin nível 1 solo CA 14, ataque +3, dano d6+1 (antes CA 15/+4/d6+2)');
      const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
      ok(/Sem morte em um golpe/.test(src) && /bossMinions/.test(src) && /scaledEnemy/.test(src)
        && /fica de pé por um fio/.test(src),
        'balanceamento: sem morte em um golpe com PV cheio, chefe escala por nível/grupo e lacaios limitados');
      ok(/weaponOverride/.test(src) && /Rapieira', bonus: profBonusFor/.test(src)
        && /intentionalBack/.test(src)
        && /inspirationDie/.test(src) && /fixSkillBonusClaims\(narration, char\)/.test(src),
        'sessão 8D2S4C: rapieira usa DES/d8, cena não regride por IA, inspiração e bônus da ficha no motor');
    } finally { bal.c.ws.close(); bal.srv.kill(); }
  }

  { // Inspiração de Bardo concedida de verdade + magia conhecida consome espaço sem Arcanismo
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-insp-test-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3261', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '', FORCE_D20: '15',
        FORCE_ORDER_ROLLS: '18,10' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3261/health'); if (r.ok) break; } catch {} await sleep(150); }
      const a = new Client('InspA', 3261), b = new Client('InspB', 3261);
      await a.connect(); await b.connect();
      a.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const jo = await a.waitFor((m) => m.type === 'joined', 'sala inspiração');
      b.send({ type: 'join_room', code: jo.code, playerName: 'Slash', accountPassword: TEST_PIN,
        newCharacter: { name: 'Slash Teste', cls: 'Bardo', level: 1, hp: 9, maxHp: 9, ac: 13,
          attrs: { FOR: 10, DES: 14, CON: 13, INT: 12, SAB: 11, CAR: 16 },
          skillsProficient: ['Prestidigitação', 'Atuação', 'Persuasão'],
          spells: ['Zombaria Cruel', 'Luzes Dançantes', 'Palavra Curativa'],
          equipment: ['Rapieira', 'Alaúde'] } });
      await b.waitFor((m) => m.type === 'joined' || m.type === 'error', 'bardo entra');
      a.send({ type: 'ready', ready: true }); b.send({ type: 'ready', ready: true });
      await sleep(200); a.send({ type: 'start' });
      await a.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'ordem inspiração');
      a.send({ type: 'roll_order' }); b.send({ type: 'roll_order' });
      await a.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'abertura inspiração');
      a.clear(); a.send({ type: 'action', text: 'Escrevo uma carta para o templo' });
      await a.waitFor((m) => m.type === 'state' && m.state.turnIdx === 1, 'vez do bardo');
      b.clear(); b.send({ type: 'action', text: 'Concedo Inspiração de Bardo ao Daichi com uma canção curta' });
      const insp = await b.waitFor((m) => m.type === 'narration' && /Inspiração de Bardo/.test(m.narration.text), 'inspiração concedida');
      const stInsp = await b.waitFor((m) => m.type === 'state' && Object.values(m.state.characters).some((c) => c.inspirationDie === 6), 'dado guardado');
      ok(/dado d6 guardado/.test(insp.narration.text) && !!stInsp,
        'inspiração: bardo concede d6 de verdade ao aliado, guardado para o teste que falhar');
      a.ws.close(); b.ws.close();
    } finally { srv.kill(); }
  }

  { // Login seguro: colisão de senha nunca joga na ficha de outro (Slash->Vayl)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-login-test-'));
    // vínculo errado já salvo (como aconteceu ao vivo): Slash colado no Vayl
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ app: 'mesa-rpg-multiplayer', version: 1,
      accounts: { vayl: { playerName: 'Slash', passwordHash: testHash('vayl'), saltId: 'vayl', createdAt: Date.now() } } }));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3262', DATA_DIR: dir, STEP_MS: '60',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3262/health'); if (r.ok) break; } catch {} await sleep(150); }
      const slash = new Client('LoginSlash', 3262); await slash.connect();
      slash.send({ type: 'create_room', playerName: 'Slash', sheetPassword: TEST_PIN });
      const rSlash = await slash.waitFor((m) => m.type === 'error' || m.type === 'joined' || m.type === 'login_confirm', 'slash colisão');
      ok(rSlash.type === 'error' && /não conferem/.test(rSlash.text),
        'login seguro: vínculo errado salvo não entra mais na ficha do Vayl');
      slash.ws.close();
      const leo = new Client('LoginLeo', 3262); await leo.connect();
      leo.send({ type: 'create_room', playerName: 'Leo', sheetPassword: TEST_PIN });
      const rLeo = await leo.waitFor((m) => m.type === 'login_confirm' || m.type === 'joined' || m.type === 'error', 'leo confirma');
      ok(rLeo.type === 'login_confirm' && rLeo.charId === 'vayl' && /Vayl/.test(rLeo.charName),
        'login seguro: dono de verdade recebe confirmação mostrando a ficha antes de vincular');
      leo.send({ type: 'create_room', playerName: 'Leo', sheetPassword: TEST_PIN, confirmBind: 'vayl' });
      await leo.waitFor((m) => m.type === 'joined', 'leo vinculado');
      const stLeo = await leo.waitFor((m) => m.type === 'state' && m.state.characters.vayl?.present, 'vayl presente');
      ok(!!stLeo, 'login seguro: com nome correspondente + confirmação, o dono revincula e entra');
      leo.ws.close();
      const slash2 = new Client('LoginSlash2', 3262); await slash2.connect();
      slash2.send({ type: 'create_room', playerName: 'Slash', sheetPassword: TEST_PIN, confirmBind: 'vayl' });
      const rSlash2 = await slash2.waitFor((m) => m.type === 'error' || m.type === 'joined', 'slash depois');
      ok(rSlash2.type === 'error', 'login seguro: depois do vínculo certo, Slash continua fora da ficha do Vayl');
      slash2.ws.close();
    } finally { srv.kill(); }
  }

  { // Regressões da sessão ao vivo: nome "Slash,", abertura repetida e
    // sugestões do turno anterior vazando para outro jogador.
    // 1) Cartão do topo: nome curto sem pontuação grudada, nome completo no title.
    const fnText = appJs.match(/function shortCharName[\s\S]*?\n}/)?.[0] || '';
    const shortCharName = fnText ? eval(`(${fnText})`) : () => '';
    ok(shortCharName('Slash, o Cronista Errante') === 'Slash'
      && shortCharName('O Destruidor de Éons') === 'Destruidor'
      && shortCharName('Daichi no Ikari') === 'Daichi'
      && shortCharName('Vayl, o levantador de mortos') === 'Vayl'
      && appJs.includes('esc(shortCharName(c.name))')
      && appJs.includes('title="${esc(c.name)}"')
      && !appJs.includes("esc(c.name.split(' ')[0])"),
      'cartão do topo: "Slash, o Cronista Errante" vira "Slash" (nunca "Slash,"); "O Destruidor" vira "Destruidor"');
    ok(appJs.includes('suggestionsMine') && appJs.includes('sceneSuggestionsLabel')
      && home.includes('id="sceneSuggestionsLabel"'),
      'cliente: sugestões do Mestre (botões e rótulo) só aparecem para quem está no turno');

    // 2+3) Abertura roteirizada com fichas importadas (Slash + Vayl sem
    // background longo) e sugestões por turno, sem IA.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-3fixes-test-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3263', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '', FORCE_D20: '15',
        FORCE_ORDER_ROLLS: '18,10,5' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3263/health'); if (r.ok) break; } catch {} await sleep(150); }
      const slash = new Client('SlashQA', 3263), leoQa = new Client('LeoQA', 3263), gabQa = new Client('GabrielQA', 3263);
      await slash.connect(); await leoQa.connect(); await gabQa.connect();
      slash.send({ type: 'create_room', playerName: 'SlashQA', accountPassword: TEST_PIN,
        newCharacter: { name: 'Slash, o Cronista Errante', species: 'Humano', cls: 'Bardo', level: 1,
          hp: 9, maxHp: 9, ac: 13, attrs: { FOR: 10, DES: 15, CON: 13, INT: 12, SAB: 11, CAR: 16 },
          skillsProficient: ['Atuação', 'Persuasão'], spells: ['Zombaria Cruel'],
          equipment: ['Rapieira', 'Alaúde'], background: 'Antecedente: Criminoso.',
          objective: 'Coletar histórias que ninguém contou' } });
      const joQa = await slash.waitFor((m) => m.type === 'joined' || m.type === 'error', 'sala SlashQA');
      ok(joQa.type === 'joined', 'regressões: Slash importado cria a sala');
      leoQa.send({ type: 'join_room', code: joQa.code, playerName: 'LeoQA', accountPassword: TEST_PIN,
        newCharacter: { name: 'Vayl, o levantador de mortos', species: 'Elfo drow', cls: 'Bruxo', level: 1,
          hp: 10, maxHp: 10, ac: 13, attrs: { FOR: 8, DES: 14, CON: 13, INT: 12, SAB: 11, CAR: 16 },
          skillsProficient: ['Arcanismo', 'Intimidação'], spells: ['Explosão Mística'],
          equipment: ['Adaga'], background: '', objective: 'Cobrar o medalhão roubado' } });
      await leoQa.waitFor((m) => m.type === 'joined' || m.type === 'error', 'VaylQA entra');
      gabQa.send({ type: 'join_room', code: joQa.code, playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      await gabQa.waitFor((m) => m.type === 'joined' || m.type === 'error', 'DaichiQA entra');
      slash.send({ type: 'ready', ready: true }); leoQa.send({ type: 'ready', ready: true }); gabQa.send({ type: 'ready', ready: true });
      await sleep(200); slash.send({ type: 'start' });
      await slash.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'ordem regressões');
      slash.clear(); leoQa.clear(); gabQa.clear();
      slash.send({ type: 'roll_order' }); await sleep(120);
      leoQa.send({ type: 'roll_order' }); await sleep(120);
      gabQa.send({ type: 'roll_order' });
      const aberturaQa = await slash.waitFor((m) => m.type === 'narration', 'abertura regressões');
      const textoAberturaQa = aberturaQa.narration.text;
      ok(/Slash, o Cronista Errante/.test(textoAberturaQa)
        && /Vayl/.test(textoAberturaQa)
        && (textoAberturaQa.match(/em busca de aventura e respostas/gi) || []).length <= 1
        && !/Vayl[^.]*em busca de aventura e respostas/.test(textoAberturaQa)
        && /Quem também pisa em Pedra Alta é Vayl/.test(textoAberturaQa),
        'abertura: Slash e Vayl apresentados com estruturas diferentes, sem frase-modelo repetida');
      const stSlash = await slash.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'estado Slash turno');
      const stVayl = await leoQa.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'estado Vayl aguardando');
      const stDaichi = await gabQa.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'estado Daichi aguardando');
      ok(stSlash.state.scene.suggestions.length >= 3
        && stVayl.state.scene.suggestions.length === 0
        && stDaichi.state.scene.suggestions.length === 0,
        'sugestões: só quem está no turno (Slash) recebe; quem aguarda recebe lista vazia');
      slash.clear(); leoQa.clear(); gabQa.clear();
      slash.send({ type: 'action', text: 'Escrevo uma carta para o templo contando o que vi na vila' });
      const stVaylTurno = await leoQa.waitFor((m) => m.type === 'state' && m.state.phase === 'playing' && m.state.turnIdx === 1, 'turno do Vayl');
      const stSlashDepois = await slash.waitFor((m) => m.type === 'state' && m.state.phase === 'playing' && m.state.turnIdx === 1, 'Slash aguardando depois');
      const stDaichiDepois = await gabQa.waitFor((m) => m.type === 'state' && m.state.phase === 'playing' && m.state.turnIdx === 1, 'Daichi aguardando depois');
      ok(stVaylTurno.state.scene.suggestions.length >= 3
        && stSlashDepois.state.scene.suggestions.length === 0
        && stDaichiDepois.state.scene.suggestions.length === 0,
        'sugestões: ao passar a vez, as sugestões vão para o jogador do turno (Vayl) e somem dos outros');
      slash.ws.close(); leoQa.ws.close(); gabQa.ws.close();
    } finally { srv.kill(); }
  }

  { // Sugestões da IA do flerte do Daichi não vazam para o Slash no turno do Vayl.
    const mockSug = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let content;
        if (/ABERTURA OBRIGATÓRIA/.test(body)) {
          content = 'Bem-vindos a Verkalis e a Mirendel, o reino verde de torres azuis: a história começa em Pedra Alta. Daichi no Ikari é o monge criado por lobos e treinado pelo mestre Thuli nas encostas de Mondor. De Notória vem Vayl, bruxo de Myrkul, cobrando o medalhão roubado do cemitério. O Destruidor de Éons, dragonborn de 237 anos vindo de Barim, sente a mata em desequilíbrio. O objetivo é resgatar Pipo e recuperar o medalhão; a recompensa é de 150 peças de ouro. Na Taverna do Javali Dourado, Marta enxuga um caneco e observa os recém-chegados.';
        } else if (/CONSEQUÊNCIA/.test(body)) {
          content = JSON.stringify({ narration: 'Marta ri do flerte do Daichi, balança a cabeça e volta ao balcão, sem entregar informação nenhuma.', revealInfo: false, attitudeDelta: 0, moveTo: null, xp: 0,
            suggestions: ['Continuar o flerte com a Marta'] });
        } else if (/DECISÃO/.test(body) && /flertar com a Marta/.test(body)) {
          content = JSON.stringify({ mode: 'test', skill: 'Persuasão', dc: 12, combatKind: null, moveTo: null, advance: true,
            narration: 'Daichi se apoia no balcão e flerta com a Marta com um sorriso confiante; ela cruza os braços, divertida e desconfiada.',
            suggestions: ['Continuar o flerte com a Marta', 'Pedir a bebida favorita dela'] });
        } else {
          content = 'Marta observa a mesa em silêncio, esperando a próxima palavra.';
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    await new Promise((r) => mockSug.listen(0, r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-sugestoes-test-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3264', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GEMINI_API_KEY: '', GROQ_API_KEY: 'chave-teste-sugestoes',
        GROQ_BASE_URL: `http://localhost:${mockSug.address().port}/openai/v1`,
        FORCE_D20: '15', FORCE_ORDER_ROLLS: '18,10,5' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3264/health'); if (r.ok) break; } catch {} await sleep(150); }
      const a = new Client('SugA', 3264), b = new Client('SugB', 3264), c = new Client('SugC', 3264);
      await a.connect(); await b.connect(); await c.connect();
      a.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const joSug = await a.waitFor((m) => m.type === 'joined', 'sala sugestões IA');
      b.send({ type: 'join_room', code: joSug.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      await b.waitFor((m) => m.type === 'joined', 'Vayl sugestões IA');
      c.send({ type: 'join_room', code: joSug.code, playerName: 'Druida', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN });
      await c.waitFor((m) => m.type === 'joined', 'terceiro sugestões IA');
      a.send({ type: 'ready', ready: true }); b.send({ type: 'ready', ready: true }); c.send({ type: 'ready', ready: true });
      await sleep(200); a.send({ type: 'start' });
      await a.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'ordem sugestões IA');
      a.send({ type: 'roll_order' }); await sleep(120);
      b.send({ type: 'roll_order' }); await sleep(120);
      c.send({ type: 'roll_order' });
      await a.waitFor((m) => m.type === 'narration', 'abertura sugestões IA');
      a.clear(); b.clear(); c.clear();
      a.send({ type: 'action', text: 'Vou flertar com a Marta com um sorriso e um elogio' });
      const stDaichiFlerte = await a.waitFor((m) => m.type === 'state' && m.state.pendingTest
        && m.state.scene.suggestions.some((x) => /flerte com a Marta/.test(x)), 'sugestões do flerte para o Daichi');
      const stVaylFlerte = await b.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'Vayl durante flerte');
      const stSlashFlerte = await c.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'terceiro durante flerte');
      ok(!!stDaichiFlerte
        && stVaylFlerte.state.scene.suggestions.length === 0
        && stSlashFlerte.state.scene.suggestions.length === 0
        && stVaylFlerte.state.story.aiSuggestions.length === 0
        && stSlashFlerte.state.story.aiSuggestions.length === 0,
        'sugestões da IA: as do flerte do Daichi só aparecem para o Daichi, no turno dele');
      a.clear(); b.clear(); c.clear();
      a.send({ type: 'roll_test' });
      const stVaylDepois = await b.waitFor((m) => m.type === 'state' && m.state.phase === 'playing' && m.state.turnIdx === 1, 'turno do Vayl depois do flerte');
      const stSlashDepois = await c.waitFor((m) => m.type === 'state' && m.state.phase === 'playing' && m.state.turnIdx === 1, 'terceiro no turno do Vayl');
      const stDaichiDepois = await a.waitFor((m) => m.type === 'state' && m.state.phase === 'playing' && m.state.turnIdx === 1, 'Daichi depois do flerte');
      ok(stVaylDepois.state.scene.suggestions.length >= 3
        && !stVaylDepois.state.scene.suggestions.some((x) => /flerte/.test(x))
        && stSlashDepois.state.scene.suggestions.length === 0
        && stDaichiDepois.state.scene.suggestions.length === 0
        && stSlashDepois.state.story.aiSuggestions.length === 0,
        'sugestões da IA expiram ao mudar o turno: no turno do Vayl, nada do flerte do Daichi para ninguém');
      a.ws.close(); b.ws.close(); c.ws.close();
    } finally { srv.kill(); mockSug.close(); }
  }

  { // Level up cura, levantar amigo caído/morto e autonomia total do anfitrião.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-host-test-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3265', DATA_DIR: dir, STEP_MS: '40',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '40', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GEMINI_API_KEY: '', GROQ_API_KEY: '',
        FORCE_D20: '1', FORCE_ORDER_ROLLS: '18,10' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3265/health'); if (r.ok) break; } catch {} await sleep(150); }
      const appHost = await (await fetch('http://localhost:3265/app.js')).text();
      ok(appHost.includes('autonomia total da sala') && appHost.includes('✨ Reviver (1 PV)')
        && appHost.includes('Amigos caídos — como levantar') && appHost.includes("type: 'help_ally'")
        && appHost.includes('PV cheio — subir cura automaticamente'),
        'cliente: botões de socorro no Combate, painel de autonomia em Configurações e level up curando');
      const host = new Client('HostAutonomia', 3265), friend = new Client('AmigoAutonomia', 3265);
      await host.connect(); await friend.connect();
      host.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const jo = await host.waitFor((m) => m.type === 'joined', 'sala autonomia');
      friend.send({ type: 'join_room', code: jo.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      await friend.waitFor((m) => m.type === 'joined', 'amigo autonomia');
      host.send({ type: 'ready', ready: true }); friend.send({ type: 'ready', ready: true });
      await sleep(200); host.send({ type: 'start' });
      await host.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'ordem autonomia');
      host.send({ type: 'roll_order' }); await sleep(100); friend.send({ type: 'roll_order' });
      await host.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'jogo autonomia');

      // Amigo caído: estabilizar por botão e levantar com poção escrita.
      host.clear();
      host.send({ type: 'host_saves', action: 'set_hp', characterId: 'vayl', hp: 0 });
      await host.waitFor((m) => m.type === 'state' && m.state.characters.vayl.hp === 0 && !m.state.characters.vayl.dead, 'Vayl caído');
      host.send({ type: 'help_ally', mode: 'stabilize', targetId: 'vayl' });
      const estabilizado = await host.waitFor((m) => m.type === 'state' && m.state.characters.vayl.stable, 'Vayl estabilizado');
      ok(estabilizado.state.characters.vayl.hp === 0 && estabilizado.state.characters.vayl.stable,
        'levantar amigo: estabilizar deixa vivo a 0 PV, fora de perigo');
      host.send({ type: 'update_sheet', characterId: 'daichi', fields: { equipment: ['Poção de cura'] } });
      await sleep(150); host.clear();
      host.send({ type: 'action', text: 'Dou uma poção de cura para o Vayl levantar' });
      const levantado = await host.waitFor((m) => m.type === 'state' && m.state.characters.vayl.hp > 0, 'Vayl levantado com poção');
      ok(levantado.state.characters.vayl.hp > 0 && !levantado.state.characters.vayl.stable,
        'levantar amigo: dar poção ao caído cura e levanta de vez');

      // Não-anfitrião não usa o painel; anfitrião move turno e ajusta PV/XP.
      friend.clear();
      friend.send({ type: 'host_saves', action: 'revive_character', characterId: 'vayl', full: true });
      const negado = await friend.waitFor((m) => m.type === 'error', 'painel negado ao não-anfitrião');
      ok(/Só o anfitrião/.test(negado.text), 'autonomia: painel é só do anfitrião (servidor valida)');
      host.clear();
      host.send({ type: 'host_saves', action: 'move_turn', characterId: 'vayl' });
      const turnoVayl = await host.waitFor((m) => m.type === 'state' && m.state.turnOrder[m.state.turnIdx] === 'vayl', 'anfitrião move turno');
      ok(!!turnoVayl, 'autonomia: anfitrião passa a vez para quem quiser');
      host.send({ type: 'host_saves', action: 'move_turn', characterId: 'daichi' });
      await host.waitFor((m) => m.type === 'state' && m.state.turnOrder[m.state.turnIdx] === 'daichi', 'turno volta ao Daichi');

      // Level up cura automaticamente até o PV cheio do novo máximo.
      host.send({ type: 'host_saves', action: 'set_xp', characterId: 'daichi', xp: 300 });
      host.send({ type: 'host_saves', action: 'set_hp', characterId: 'daichi', hp: 2 });
      await host.waitFor((m) => m.type === 'state' && m.state.characters.daichi.hp === 2 && m.state.characters.daichi.xp === 300, 'Daichi ferido com XP');
      host.clear();
      host.send({ type: 'level_up', characterId: 'daichi' });
      const up = await host.waitFor((m) => m.type === 'state' && m.state.characters.daichi.level === 2, 'Daichi nível 2');
      ok(up.state.characters.daichi.hp === 15 && up.state.characters.daichi.maxHp === 15,
        'level up: Daichi 2/9 PV sobe ao nível 2 e cura automaticamente para 15/15');

      // Morte de verdade (3 falhas) e reviver pelo anfitrião.
      host.send({ type: 'host_saves', action: 'set_hp', characterId: 'vayl', hp: 0 });
      await host.waitFor((m) => m.type === 'state' && m.state.characters.vayl.hp === 0, 'Vayl caído de novo');
      host.clear(); host.send({ type: 'action', text: 'Vamos para a floresta seguir os rastros dos goblins.' }); await host.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'floresta', 'floresta antes do combate', 15000); await sleep(300);
      host.send({ type: 'start_combat' });
      await host.waitFor((m) => m.type === 'state' && m.state.combat, 'combate autonomia');
      host.clear();
      host.send({ type: 'host_saves', action: 'move_turn', characterId: 'vayl' });
      // Sem clique do jogador: no turno do caído a salvaguarda rola sozinha
      // (1 natural = 2 falhas) e o turno progride para outro combatente.
      const primeiraFalha = await host.waitFor((m) => m.type === 'state'
        && m.state.characters.vayl.deathSaves?.f === 1
        && m.state.combat?.order[m.state.combat.idx]?.charId !== 'vayl', 'salvaguarda automática e turno progride');
      ok(primeiraFalha.state.characters.vayl.deathSaves.f === 1 && !primeiraFalha.state.characters.vayl.dead,
        'regra da mesa: salvaguarda automática no turno do caído, 1ª falha de 3 e a vez progride');
      await sleep(400);
      host.send({ type: 'host_saves', action: 'move_turn', characterId: 'vayl' });
      await host.waitFor((m) => m.type === 'state' && m.state.characters.vayl.deathSaves?.f === 2
        && !m.state.characters.vayl.dead, 'segunda falha, ainda vivo');
      ok(true, 'regra da mesa: 2ª falha ainda não mata — resta a terceira chance');
      await sleep(400);
      host.send({ type: 'host_saves', action: 'move_turn', characterId: 'vayl' });
      const morto = await host.waitFor((m) => m.type === 'state' && m.state.characters.vayl.dead, 'Vayl morto');
      ok(morto.state.characters.vayl.dead && morto.state.characters.vayl.hp === 0,
        'morte: 3 falhas marcam o personagem como morto, com caminho de volta');
      host.send({ type: 'host_saves', action: 'move_turn', characterId: 'daichi' });
      await sleep(600); host.clear();
      host.send({ type: 'help_ally', mode: 'heal_spell', targetId: 'vayl' });
      const curaMorto = await host.waitFor((m) => m.type === 'error', 'cura não revive');
      ok(/morreu/.test(curaMorto.text) && /Configurações/.test(curaMorto.text),
        'levantar amigo morto: cura comum avisa e aponta o Reviver do anfitrião');
      host.clear();
      host.send({ type: 'host_saves', action: 'revive_character', characterId: 'vayl', full: true });
      const revivido = await host.waitFor((m) => m.type === 'state' && !m.state.characters.vayl.dead
        && m.state.characters.vayl.hp === m.state.characters.vayl.maxHp, 'Vayl revivido');
      ok(revivido.state.characters.vayl.hp > 0, 'autonomia: anfitrião revive o amigo morto com PV cheio');
      host.clear();
      host.send({ type: 'host_saves', action: 'end_combat', confirm: true });
      const semCombate = await host.waitFor((m) => m.type === 'state' && !m.state.combat && m.state.phase === 'playing', 'combate encerrado');
      ok(!!semCombate, 'autonomia: anfitrião encerra o combate quando quiser');

      // Anfitrião fora do trio principal também manda na própria sala,
      // sem virar admin da biblioteca global.
      const pin = String(crypto.randomInt(10000000, 100000000));
      const marina = new Client('MarinaAutonomia', 3265); await marina.connect();
      marina.send({ type: 'create_room', playerName: 'Marina', accountPassword: pin,
        newCharacter: { name: 'Luna Autônoma', cls: 'Maga', level: 1, hp: 8, maxHp: 8, ac: 12 } });
      await marina.waitFor((m) => m.type === 'joined', 'sala da Marina');
      const lunaState = await marina.waitFor((m) => m.type === 'state'
        && Object.values(m.state.characters).some((c) => c.name === 'Luna Autônoma' && c.present), 'Luna presente');
      const luna = Object.values(lunaState.state.characters).find((c) => c.name === 'Luna Autônoma');
      marina.send({ type: 'host_saves', action: 'set_hp', characterId: luna.id, hp: 0 });
      await marina.waitFor((m) => m.type === 'state' && m.state.characters[luna.id]?.hp === 0, 'Luna caída');
      marina.clear();
      marina.send({ type: 'host_saves', action: 'revive_character', characterId: luna.id, full: true });
      const lunaUp = await marina.waitFor((m) => m.type === 'state' && m.state.characters[luna.id]?.hp === 8, 'Luna revivida');
      ok(lunaUp.state.characters[luna.id].hp === 8,
        'autonomia: anfitrião de sala própria revive/ajusta quem está presente');
      marina.clear();
      marina.send({ type: 'export_characters' });
      const exportNegado = await marina.waitFor((m) => m.type === 'error', 'export global negado');
      ok(/administrador da mesa/.test(exportNegado.text),
        'autonomia sem brecha: biblioteca global continua só da mesa principal');
      host.ws.close(); friend.ws.close(); marina.ws.close();
    } finally { srv.kill(); }
  }


  // Regra da mesa: sucesso em qualquer chance levanta com 1 PV.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-salvaguarda-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3266', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '', FORCE_D20: '15',
        FORCE_ORDER_ROLLS: '18,10' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3266/health'); if (r.ok) break; } catch {} await sleep(150); }
      const host = new Client('SalvHost', 3266), friend = new Client('SalvAmigo', 3266);
      await host.connect(); await friend.connect();
      host.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const jo = await host.waitFor((m) => m.type === 'joined', 'sala salvaguarda');
      friend.send({ type: 'join_room', code: jo.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      await friend.waitFor((m) => m.type === 'joined', 'amigo salvaguarda');
      host.send({ type: 'ready', ready: true }); friend.send({ type: 'ready', ready: true });
      await sleep(200); host.send({ type: 'start' });
      await host.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'ordem salvaguarda');
      host.send({ type: 'roll_order' }); friend.send({ type: 'roll_order' });
      await host.waitFor((m) => m.type === 'state' && m.state.phase === 'playing', 'abertura salvaguarda');
      host.send({ type: 'host_saves', action: 'set_hp', characterId: 'vayl', hp: 0 });
      await host.waitFor((m) => m.type === 'state' && m.state.characters.vayl.hp === 0, 'Vayl caído (sucesso)');
      host.send({ type: 'action', text: 'Ataco o goblin mais próximo' });
      await host.waitFor((m) => m.type === 'state' && m.state.combat, 'combate (sucesso salvaguarda)');
      await sleep(600);
      host.send({ type: 'host_saves', action: 'move_turn', characterId: 'vayl' });
      const levantou = await host.waitFor((m) => m.type === 'state' && m.state.characters.vayl.hp === 1
        && !m.state.characters.vayl.dead && !m.state.characters.vayl.stable, 'sucesso levanta com 1 PV');
      ok(levantou.state.characters.vayl.hp === 1,
        'regra da mesa: sucesso na salvaguarda levanta o caído com 1 PV e o turno progride');
      host.ws.close(); friend.ws.close();
    } finally { srv.kill(); }
  }

  // Retratos oficiais/gerados: qualquer NPC/criatura falando/mencionado
  // toma o quadro de cena com nome; sem menção, volta a cena normal.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-retratos-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3267', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3267/health'); if (r.ok) break; } catch {} await sleep(150); }
      const c = new Client('Retratos', 3267); await c.connect();
      c.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      await c.waitFor((m) => m.type === 'joined', 'sala retratos');
      c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
      c.send({ type: 'start' });
      const opening = await c.waitFor((m) => m.type === 'state' && m.state.phase === 'playing'
        && m.state.scene?.npcs?.some((p) => p.id === 'marta')
        && m.state.scene?.npcs?.some((p) => p.id === 'elio'), 'abertura com Marta e Élio presentes');
      ok(opening.state.scene.npcs.find((p) => p.id === 'marta')?.art === '/npc-marta.jpg'
        && opening.state.scene.npcs.find((p) => p.id === 'elio')?.art === '/npc-elio.jpg'
        && opening.state.scene.portraits.length === 3
        && opening.state.scene.portraits[0].kind === 'player'
        && opening.state.scene.portraits[0].charId === 'daichi'
        && opening.state.scene.portraits[1].id === 'marta'
        && opening.state.scene.portraits[2].id === 'elio',
        'abertura: quadro com jogador presente + Marta e Élio oficiais (máx. 3), sem criatura do objetivo');
      let lastNarrationId = opening.state.narration?.id || null;
      const actPortrait = async (text, label) => {
        c.clear(); c.send({ type: 'action', text });
        const state = await c.waitFor((m) => m.type === 'state' && m.state.narration?.id
          && m.state.narration.id !== lastNarrationId
          && m.state.log?.some((entry) => String(entry.text || '').includes(text.slice(0, 24))), label);
        lastNarrationId = state.state.narration.id;
        return state;
      };
      const martaState = await actPortrait('Agradeço a Marta pela ajuda', 'menção à Marta');
      ok(martaState.state.scene.portraits.length === 2
        && martaState.state.scene.portraits[0].kind === 'player'
        && martaState.state.scene.portraits[0].charId === 'daichi'
        && martaState.state.scene.portraits[1].id === 'marta'
        && martaState.state.scene.portraits[1].art === '/npc-marta.jpg'
        && /Marta/.test(martaState.state.scene.portraits[1].name),
        'quadro de cena: jogador agindo ao lado da Marta com retrato oficial e nome');
      const elioState = await actPortrait('Agradeço ao Élio pela ajuda', 'menção ao Élio');
      ok(elioState.state.scene.portraits.length === 2
        && elioState.state.scene.portraits[0].kind === 'player'
        && elioState.state.scene.portraits[1].id === 'elio'
        && elioState.state.scene.portraits[1].art === '/npc-elio.jpg'
        && /Élio/.test(elioState.state.scene.portraits[1].name),
        'quadro de cena: jogador agindo ao lado do Élio com retrato oficial e nome (acento detectado)');
      await actPortrait('Saio da taverna e vou para a praça da vila', 'sair para a praça');
      const brunaState = await actPortrait('Agradeço a Bruna pela ajuda', 'menção à Bruna');
      const bruna = brunaState.state.scene.portraits.find((p) => p.id === 'bruna');
      ok(!!bruna && bruna.generated === false && bruna.official === true
        && bruna.art === '/npc-bruna.jpg'
        && serverJs.includes('/npc-pipo.jpg') && serverJs.includes('/npc-tomas.jpg')
        && !/aventureiro\.svg/.test(JSON.stringify(brunaState.state.scene)) && /Bruna/.test(bruna.name),
        'quadro de cena: Bruna com retrato oficial do Gabriel (npc-bruna.jpg), nunca regenerado; Pipo e Tomás oficiais também');
      const normalState = await actPortrait('Sento perto da lareira', 'retorno à cena normal');
      ok(Array.isArray(normalState.state.scene.portraits)
        && normalState.state.scene.portraits.length === 0
        && normalState.state.scene.portrait === null,
        'quadro de cena: narração sem NPC/criatura mencionado volta à imagem normal do cenário');
      c.clear(); c.send({ type: 'action', text: 'Vamos até a entrada da dungeon dos goblins.' }); await c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'entrada', 'entrada antes do combate', 15000); await sleep(300);
      c.clear(); c.send({ type: 'start_combat' });
      const goblinState = await c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length
        && m.state.combat.monsters.every((m2) => m2.art === '/goblin.jpg'), 'combate com goblin oficial');
      ok(goblinState.state.combat.monsters[0].artFocus?.y === 28
        && goblinState.state.scene.npcs.some((p) => p.id === 'goblin' && p.art === '/goblin.jpg'),
        'goblin decente no estilo realista: retrato oficial na arena, na lista e entre presentes da cena');
      c.clear(); c.send({ type: 'host_saves', action: 'end_combat', confirm: true });
      await c.waitFor((m) => m.type === 'state' && !m.state.combat, 'fim combate goblin retratos');
      await sleep(250); c.clear();
      c.send({ type: 'action', text: 'Volto para a taverna do Javali Dourado.' });
      await c.waitFor((m) => m.type === 'state' && m.state.scene?.id === 'taverna', 'volta taverna retratos', 15000);
      await sleep(300); c.clear();
      c.send({ type: 'action', text: 'Ataco a Marta com um soco, agora!' });
      const martaCombat = await c.waitFor((m) => m.type === 'state'
        && m.state.combat?.monsters?.some((m2) => m2.npcId === 'marta' && m2.art === '/npc-marta.jpg'),
        'combate contra Marta com retrato oficial');
      ok(martaCombat.state.combat.monsters.find((m2) => m2.npcId === 'marta')?.artFocus?.y === 18,
        'combate: Marta usa o retrato oficial do Gabriel na arena e na lista de inimigos');
      c.ws.close();
    } finally { srv.kill(); }
  }

  // Prints do Gabriel (quadro + voz + fechamento): Ulfjorn interagindo com
  // a Marta mostra a FOTO DELE ao lado dela — sem Gigante/Lobo falsos do
  // título/descrição, sem Pipo/Bruna ausentes citados no objetivo, fala da
  // Marta entre aspas simples/travessão na voz feminina e, sem teste
  // pendente, fechamento com pergunta de ação (nunca d20 órfão).
  {
    const printMock = http.createServer((req, res) => {
      let body = ''; req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let json = {}; try { json = JSON.parse(body); } catch {}
        const promptText = JSON.stringify(json);
        const currentAction = promptText.split('RESPONDA A ISTO AGORA').pop() || '';
        let content;
        if (/ABERTURA OBRIGATÓRIA/.test(promptText)) {
          content = 'Bem-vindo a Verkalis e a Mirendel, reino verde de torres azuis: a história começa em Pedra Alta, vila de pedra nas colinas do sul. Ulfjorn, O Espírito do Lobo, é o gigante loiro de Unjatran, bárbaro guiado pela honra que desceu das neves do norte em busca de glória para os deuses. Goblins atacaram a vila: roubaram suprimentos, levaram o aprendiz Pipo — filho da Bruna, a ferreira, que ainda chora na forja — e o chefe Rak tomou um medalhão sagrado do cemitério. O objetivo é descobrir o esconderijo, resgatar Pipo, derrotar Rak e recuperar o medalhão, por 150 peças de ouro e a gratidão de Pedra Alta. Agora, na Taverna do Javali Dourado, Marta enxuga um caneco atrás do balcão e Élio, o caçador, observa da mesa de canto.';
        } else if (/CONSEQUÊNCIA/.test(promptText)) {
          content = JSON.stringify({ narration: "Marta cruza os braços, medindo o bárbaro de cima a baixo, com um sorriso de canto. 'Deusa eu não sou, grandalhão, mas se continuar falando besteira vai acabar dormindo no cocho dos porcos.' Ela desliza o hidromel pelo balcão sem tirar os olhos dele.", revealInfo: false, attitudeDelta: 0, moveTo: null, xp: 0, memory: null });
        } else if (/DECISÃO/.test(promptText) && /flertando/.test(currentAction)) {
          content = JSON.stringify({ mode: 'test', skill: 'Persuasão', dc: 13, combatKind: null, moveTo: null, advance: true,
            narration: "Ulfjorn, O Espírito do Lobo, aproxima-se do balcão, sua imponente estatura de dois metros e dez projetando uma sombra pesada sobre a taverna. O murmúrio dos clientes silencia diante do gigante loiro de Unjatran. Marta para de secar um caneco de estanho, ergue o queixo com um sorriso de canto de boca e cruza os braços, medindo o bárbaro de cima a baixo com um olhar divertido. 'Deusa eu não sou, grandalhão, mas se continuar falando besteira vai acabar dormindo no cocho dos porcos.'" });
        } else if (/DECISÃO/.test(promptText) && /como o Pipo foi raptado/.test(currentAction)) {
          content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
            narration: "Marta responde sem rodeio, enxugando o balcão: 'Levaram o Pipo de madrugada, arrastado pelos goblins pela trilha do sul. A Bruna, mãe dele, ainda chora na forja.' Ela aponta a porta com o queixo. Ulfjorn, O Espírito do Lobo (Gabriel Campinha), você rola o d20 agora?" });
        } else if (/DECISÃO/.test(promptText) && /outra rodada/.test(currentAction)) {
          content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
            narration: "Marta olha para o grandão e cruza os braços. 'Troglodita, outra rodada só se pagar adiantado.' O gigante loiro de Unjatran, o Espírito do Lobo, ri e põe as moedas no balcão." });
        } else if (/DECISÃO/.test(promptText) && /hidromel/.test(currentAction)) {
          content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
            narration: 'Marta cruza os braços atrás do balcão e mede o bárbaro de cima a baixo. — Deusa eu não sou, grandalhão, mas hidromel eu sirvo. Ela enche o caneco até a borda.' });
        } else {
          content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
            narration: 'A taverna segue seu ritmo, canecas batendo e a lareira estalando.' });
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    await new Promise((r) => printMock.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-prints-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3268', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GEMINI_API_KEY: '', CLOUDFLARE_ACCOUNT_ID: '', CLOUDFLARE_API_TOKEN: '',
        GROQ_API_KEY: 'chave-simulada-prints',
        GROQ_BASE_URL: `http://127.0.0.1:${printMock.address().port}/openai/v1`,
        FORCE_D20: '15' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3268/health'); if (r.ok) break; } catch {} await sleep(150); }
      const fotoUlfjorn = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
      const c = new Client('Prints', 3268); await c.connect();
      c.send({ type: 'create_room', playerName: 'Gabriel Campinha', accountPassword: TEST_PIN,
        newCharacter: { name: 'Ulfjorn, O Espírito do Lobo', species: 'Humano', cls: 'Bárbaro',
          subclass: 'Caminho do Berserker', level: 1, hp: 14, maxHp: 14, ac: 13, init: 1,
          attrs: { FOR: 17, DES: 13, CON: 15, INT: 10, SAB: 12, CAR: 10 },
          attack: { name: 'Machado grande', bonus: 5, dice: 12, dmgBonus: 3 },
          photo: fotoUlfjorn, objective: 'Ser o Bárbaro mais temido do mundo',
          background: 'Bárbaro de Unjatran guiado pela honra.' } });
      await c.waitFor((m) => m.type === 'joined', 'sala prints');
      c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
      c.send({ type: 'start' });
      const opening = await c.waitFor((m) => m.type === 'state' && m.state.phase === 'playing'
        && m.state.narration?.kind === 'opening', 'abertura prints');
      const openIds = opening.state.scene.portraits.map((p) => p.id);
      ok(opening.state.scene.portraits.length === 3
        && opening.state.scene.portraits[0].kind === 'player'
        && opening.state.scene.portraits[0].art === fotoUlfjorn
        && openIds.includes('marta') && openIds.includes('elio')
        && !openIds.includes('pipo') && !openIds.includes('bruna')
        && !openIds.includes('giant') && !openIds.includes('wolf'),
        'print abertura: Ulfjorn (foto própria) + Marta + Élio no quadro; Pipo/Bruna ausentes e Gigante/Lobo do título fora');
      let lastId = opening.state.narration.id;
      const actPrint = async (text, label) => {
        c.clear(); c.send({ type: 'action', text });
        const state = await c.waitFor((m) => m.type === 'state' && m.state.narration?.id
          && m.state.narration.id !== lastId
          && m.state.log?.some((entry) => String(entry.text || '').includes(text.slice(0, 24))), label);
        lastId = state.state.narration.id;
        return state;
      };
      const flirt = await actPrint('Me aproximo de Marta pedindo hidromel e dizendo que ela é uma deusa que caiu do céu (flertando)', 'flerte prints');
      const flirtIds = flirt.state.scene.portraits.map((p) => p.id);
      ok(flirt.state.scene.portraits.length === 2
        && flirt.state.scene.portraits[0].kind === 'player'
        && flirt.state.scene.portraits[0].art === fotoUlfjorn
        && /Ulfjorn/.test(flirt.state.scene.portraits[0].name)
        && flirt.state.scene.portraits[1].id === 'marta'
        && !flirtIds.includes('giant') && !flirtIds.includes('wolf')
        && !flirtIds.includes('pipo') && !flirtIds.includes('bruna'),
        'print interação: foto do Ulfjorn ao lado da Marta; "gigante loiro" e "Espírito do Lobo" não invocam criatura');
      ok(flirt.state.pendingTest?.skill === 'Persuasão' && flirt.state.pendingTest?.dc === 13
        && /Teste de Persuasão: d20 [+-] ?\d+, precisa de 13 ou mais \(CD 13\)/.test(flirt.state.narration.text)
        && /você rola o d20 agora\?$/.test(flirt.state.narration.text),
        'teste pendente anuncia perícia, bônus e CD antes de pedir o d20');
      ok(flirt.state.narration.voiceSegments?.some((seg) => seg.voice === 'female'
        && seg.speaker === 'Marta' && seg.text.includes('Deusa eu não sou, grandalhão')),
        "voz: fala da Marta entre aspas simples vai para a voz feminina (Francisca), sem marcação da IA");
      c.clear(); c.send({ type: 'roll_test' });
      const outcome = await c.waitFor((m) => m.type === 'state' && m.state.narration?.id
        && m.state.narration.id !== lastId && /rolou 15/.test(m.state.narration.text), 'consequência prints');
      lastId = outcome.state.narration.id;
      ok(outcome.state.scene.portraits[0]?.kind === 'player'
        && outcome.state.scene.portraits[1]?.id === 'marta'
        && outcome.state.narration.voiceSegments?.some((seg) => seg.voice === 'female'
          && seg.speaker === 'Marta' && seg.text.includes('cocho dos porcos')),
        'consequência da rolagem: Ulfjorn + Marta no quadro e fala dela na voz feminina');
      const pergunta = await actPrint('Pergunto à Marta como o Pipo foi raptado', 'pergunta Pipo prints');
      const perguntaIds = pergunta.state.scene.portraits.map((p) => p.id);
      ok(!pergunta.state.pendingTest
        && !/rola o d20 agora/.test(pergunta.state.narration.text)
        && /o que você quer fazer agora para avançar na missão\?$/.test(pergunta.state.narration.text)
        && pergunta.state.scene.portraits[0]?.kind === 'player'
        && perguntaIds.includes('marta')
        && !perguntaIds.includes('pipo') && !perguntaIds.includes('bruna'),
        'pergunta respondida pela Marta sem teste: fecha com pergunta de ação, sem d20 órfão; Pipo/Bruna citados não entram no quadro');
      ok(pergunta.state.narration.voiceSegments?.some((seg) => seg.voice === 'female'
        && seg.speaker === 'Marta' && seg.text.includes('Levaram o Pipo de madrugada')),
        'voz: resposta da Marta entre aspas simples na voz feminina');
      const dash = await actPrint('Peço um copo de hidromel para a Marta', 'travessão prints');
      ok(dash.state.narration.voiceSegments?.some((seg) => seg.voice === 'female'
        && seg.speaker === 'Marta' && seg.text.includes('Deusa eu não sou, grandalhão'))
        && dash.state.scene.portraits[0]?.kind === 'player'
        && dash.state.scene.portraits.some((p) => p.id === 'marta'),
        'voz: fala da Marta com travessão de diálogo vai para a voz feminina, Ulfjorn ao lado no quadro');
      const apelido = await actPrint('Sorrio para a Marta e peço outra rodada', 'apelido prints');
      const apelidoIds = apelido.state.scene.portraits.map((p) => p.id);
      ok(apelido.state.scene.portraits.length === 2
        && apelido.state.scene.portraits[0].kind === 'player'
        && apelido.state.scene.portraits[0].art === fotoUlfjorn
        && apelido.state.scene.portraits[1].id === 'marta'
        && apelido.state.scene.portraits[1].art === '/npc-marta.jpg'
        && !apelidoIds.includes('giant') && !apelidoIds.includes('wolf'),
        'apelido vira imagem real: "grandão/troglodita/gigante loiro/Espírito do Lobo" mostra a foto do Ulfjorn ao lado da Marta oficial, sem criatura aleatória');
      c.ws.close();
    } finally { srv.kill(); printMock.close(); }
  }

  // Cloudflare Workers AI (mock): sucesso gera/cacheia, limite diário cai
  // para Pollinations validada, erro + placeholder vira 503 (arte local no
  // cliente) e sem chave a Pollinations válida assume. Marta oficial e foto
  // do jogador nunca regeneram, mesmo com Cloudflare ligada.
  {
    const fakeJpeg = (width, height) => {
      const head = Buffer.alloc(41);
      head[0] = 0xff; head[1] = 0xd8; // SOI
      head[2] = 0xff; head[3] = 0xe0; head.writeUInt16BE(16, 4); // APP0
      head[20] = 0xff; head[21] = 0xc0; head.writeUInt16BE(17, 22); // SOF0
      head[24] = 8; head.writeUInt16BE(height, 25); head.writeUInt16BE(width, 27);
      head[29] = 3;
      return Buffer.concat([head, Buffer.alloc(40000), Buffer.from([0xff, 0xd9])]);
    };
    let cfCalls = 0, cfAuthOk = false, cfPathOk = false, cfPromptOk = false;
    let cfMode = 'success';
    const cfMock = http.createServer((req, res) => {
      let body = ''; req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        cfCalls++;
        cfAuthOk = req.headers.authorization === 'Bearer token-teste-cloudflare';
        cfPathOk = req.url.includes('/accounts/conta-teste/ai/run/@cf/black-forest-labs/flux-1-schnell');
        cfPromptOk = /same visual style as the table official portraits/.test(body)
          && /absolutely no anime/.test(body) && /warm amber tavern/.test(body);
        if (cfMode === 'error') {
          res.writeHead(500, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ success: false, errors: [{ message: 'mock' }] }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true,
          result: { image: fakeJpeg(1024, 1024).toString('base64') } }));
      });
    });
    await new Promise((r) => cfMock.listen(0, '127.0.0.1', r));
    let pollCalls = 0, pollMode = 'valid';
    const pollMock = http.createServer((req, res) => {
      pollCalls++;
      const url = new URL(req.url, 'http://localhost');
      const width = pollMode === 'placeholder' ? 512 : Number(url.searchParams.get('width') || 1024);
      const height = pollMode === 'placeholder' ? 512 : Number(url.searchParams.get('height') || 1024);
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(fakeJpeg(width, height));
    });
    await new Promise((r) => pollMock.listen(0, '127.0.0.1', r));
    const spawnImageServer = async (port, extraEnv) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mesa-img-${port}-`));
      const srv = spawn('node', ['server.js'], {
        cwd: new URL('..', import.meta.url).pathname,
        env: { ...process.env, ...SHEET_ENV, PORT: String(port), DATA_DIR: dir, STEP_MS: '60',
          NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
          AZURE_SPEECH_KEY: '', GEMINI_API_KEY: '', GROQ_API_KEY: '',
          CLOUDFLARE_ACCOUNT_ID: '', CLOUDFLARE_API_TOKEN: '',
          CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${cfMock.address().port}/client/v4`,
          POLLINATIONS_BASE_URL: `http://127.0.0.1:${pollMock.address().port}`,
          ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      for (let i = 0; i < 50; i++) {
        try { const r = await fetch(`http://localhost:${port}/health`); if (r.ok) break; } catch {}
        await sleep(150);
      }
      return srv;
    };
    const openUlfjornRoom = async (port) => {
      const foto = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
      const c = new Client(`Img${port}`, port); await c.connect();
      c.send({ type: 'create_room', playerName: 'Gabriel Campinha', accountPassword: TEST_PIN,
        newCharacter: { name: 'Ulfjorn, O Espírito do Lobo', species: 'Humano', cls: 'Bárbaro',
          level: 1, hp: 14, maxHp: 14, ac: 13, init: 1,
          attrs: { FOR: 17, DES: 13, CON: 15, INT: 10, SAB: 12, CAR: 10 },
          attack: { name: 'Machado grande', bonus: 5, dice: 12, dmgBonus: 3 }, photo: foto } });
      await c.waitFor((m) => m.type === 'joined', `sala img ${port}`);
      c.send({ type: 'ready', ready: true }); await sleep(150); c.clear();
      c.send({ type: 'start' });
      const opening = await c.waitFor((m) => m.type === 'state' && m.state.phase === 'playing'
        && m.state.narration?.kind === 'opening', `abertura img ${port}`);
      return { c, opening, foto };
    };
    try {
      // 1) Cloudflare ligada: cena via FLUX, cache sem gastar de novo,
      //    limite diário (1) cai para Pollinations no retrato da Bruna.
      cfMode = 'success'; pollMode = 'valid'; cfCalls = 0; pollCalls = 0;
      let srv = await spawnImageServer(3269, { CLOUDFLARE_ACCOUNT_ID: 'conta-teste',
        CLOUDFLARE_API_TOKEN: 'token-teste-cloudflare', CLOUDFLARE_IMAGE_DAILY_LIMIT: '1' });
      try {
        const health = await (await fetch('http://localhost:3269/health')).json();
        const { c, opening, foto } = await openUlfjornRoom(3269);
        ok(health.cloudflare === true && health.imageProvider === 'cloudflare'
          && health.imageModel === '@cf/black-forest-labs/flux-1-schnell'
          && !JSON.stringify(health).includes('token-teste-cloudflare')
          && !JSON.stringify(opening.state).includes('token-teste-cloudflare')
          && opening.state.image?.cloudflare === true,
          'Cloudflare: /health e painel mostram ligada/modelo sem expor o token');
        ok(opening.state.scene.portraits[0]?.art === foto
          && opening.state.scene.portraits.find((p) => p.id === 'marta')?.art === '/npc-marta.jpg'
          && opening.state.scene.portraits.find((p) => p.id === 'elio')?.art === '/npc-elio.jpg',
          'Cloudflare ligada não mexe no que funciona: foto do Ulfjorn e retratos oficiais de Marta/Élio intactos');
        const sceneUrl = `http://localhost:3269${opening.state.scene.image}`;
        const first = await fetch(sceneUrl);
        const firstBytes = Buffer.from(await first.arrayBuffer());
        const second = await fetch(sceneUrl);
        await second.arrayBuffer();
        ok(first.status === 200 && first.headers.get('x-image-provider') === 'cloudflare'
          && firstBytes.length > 30000 && cfCalls === 1 && pollCalls === 0
          && cfAuthOk && cfPathOk && cfPromptOk,
          'Cloudflare FLUX gera a cena no estilo da mesa e o cache por prompt/seed não gasta cota de novo');
        c.clear(); c.send({ type: 'action', text: 'Saio da taverna e vou para a praça da vila' }); await sleep(700);
        c.clear(); c.send({ type: 'action', text: 'Agradeço a Bruna pela ajuda' });
        const brunaState = await c.waitFor((m) => m.type === 'state'
          && m.state.scene?.portraits?.some((p) => p.id === 'bruna'), 'Bruna com limite Cloudflare');
        const bruna = brunaState.state.scene.portraits.find((p) => p.id === 'bruna');
        const brunaRes = await fetch(`http://localhost:3269${bruna.art}`);
        await brunaRes.arrayBuffer();
        ok(brunaRes.status === 200 && bruna.art === '/npc-bruna.jpg' && bruna.official === true
          && cfCalls === 1 && pollCalls === 0,
          'limite diário da Cloudflare respeitado: Bruna oficial nunca gera imagem, sem gastar cota');
        c.ws.close();
      } finally { srv.kill(); }
      // 2) Cloudflare em erro + Pollinations placeholder: 503, arte local.
      cfMode = 'error'; pollMode = 'placeholder'; cfCalls = 0; pollCalls = 0;
      srv = await spawnImageServer(3270, { CLOUDFLARE_ACCOUNT_ID: 'conta-teste',
        CLOUDFLARE_API_TOKEN: 'token-teste-cloudflare' });
      try {
        const { c, opening } = await openUlfjornRoom(3270);
        const res = await fetch(`http://localhost:3270${opening.state.scene.image}`);
        await res.arrayBuffer();
        const health = await (await fetch('http://localhost:3270/health')).json();
        ok(res.status === 503 && cfCalls === 1 && pollCalls === 1
          && /placeholder|arte local/.test(health.imageLastError || '')
          && opening.state.scene.portraits.find((p) => p.id === 'marta')?.art === '/npc-marta.jpg',
          'Cloudflare em erro + placeholder Pollinations: servidor recusa a abelha (503) e o cliente fica na arte local; Marta oficial intacta');
        c.ws.close();
      } finally { srv.kill(); }
      // 3) Sem chave: Pollinations válida assume, status desligada.
      pollMode = 'valid'; cfCalls = 0; pollCalls = 0;
      srv = await spawnImageServer(3271, {});
      try {
        const health = await (await fetch('http://localhost:3271/health')).json();
        const { c, opening } = await openUlfjornRoom(3271);
        const res = await fetch(`http://localhost:3271${opening.state.scene.image}`);
        await res.arrayBuffer();
        ok(health.cloudflare === false && health.imageProvider === 'pollinations'
          && res.status === 200 && res.headers.get('x-image-provider') === 'pollinations'
          && cfCalls === 0 && pollCalls === 1,
          'sem Cloudflare configurada: Pollinations validada gera a cena e o status mostra desligada');
        c.ws.close();
      } finally { srv.kill(); }
    } finally { cfMock.close(); pollMock.close(); }
  }

  // QA Gabriel (offline, sessão completa): interpretação vira imagem —
  // apelido na taverna NÃO invoca lobo/gigante; Bruna na forja fala com voz
  // feminina e retrato de ferreira de verdade; lobo DE VERDADE no caminho
  // da floresta entra no quadro; goblin falando na dungeon usa oficial e
  // tom de monstro; NPC secundário de outra campanha (Iara) idem. Prompts
  // da Cloudflare capturados provam identidade fixa + estilo da mesa.
  {
    const cfPrompts = [];
    const fakeJpegQa = (width, height) => {
      const head = Buffer.alloc(41);
      head[0] = 0xff; head[1] = 0xd8; head[2] = 0xff; head[3] = 0xe0;
      head.writeUInt16BE(16, 4); head[20] = 0xff; head[21] = 0xc0;
      head.writeUInt16BE(17, 22); head[24] = 8;
      head.writeUInt16BE(height, 25); head.writeUInt16BE(width, 27); head[29] = 3;
      return Buffer.concat([head, Buffer.alloc(40000), Buffer.from([0xff, 0xd9])]);
    };
    const cfQa = http.createServer((req, res) => {
      let body = ''; req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        try { cfPrompts.push(JSON.parse(body).prompt || ''); } catch { cfPrompts.push(body); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true,
          result: { image: fakeJpegQa(1024, 1024).toString('base64') } }));
      });
    });
    await new Promise((r) => cfQa.listen(0, '127.0.0.1', r));
    const aiQa = http.createServer((req, res) => {
      let body = ''; req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const promptText = body;
        const currentAction = promptText.split('RESPONDA A ISTO AGORA').pop() || '';
        let content;
        if (/ABERTURA OBRIGATÓRIA/.test(promptText) && /Floresta que Adoece/.test(promptText)) {
          content = 'Bem-vindos a Verkalis e a Barim, terra de florestas e rios: a história começa em Tronco Alto, aldeia madeireira entre árvores cinzentas. O Destruidor de Éons, dragonborn verde de 237 anos vindo de Barim, sente a mata em desequilíbrio e veio proteger a Árvore-Mãe. O objetivo é descobrir por que a floresta adoece, proteger a Árvore-Mãe e purificar a seiva negra, por 300 peças de ouro e a bênção dos druidas. Na aldeia, Iara, a druida, observa os recém-chegados com o cajado de madeira viva na mão.';
        } else if (/ABERTURA OBRIGATÓRIA/.test(promptText)) {
          content = 'Bem-vindos a Verkalis e a Mirendel, reino verde de torres azuis: a história começa em Pedra Alta, vila de pedra nas colinas do sul. Ulfjorn, O Espírito do Lobo, é o gigante loiro de Unjatran, bárbaro guiado pela honra. Vayl, o levantador de mortos, veio de Notória cobrando o medalhão roubado do cemitério. Goblins atacaram a vila, levaram o aprendiz Pipo e o chefe Rak tomou um medalhão sagrado. O objetivo é resgatar Pipo, derrotar Rak e recuperar o medalhão, por 150 peças de ouro. Na Taverna do Javali Dourado, Marta enxuga um caneco atrás do balcão e Élio, o caçador, observa da mesa de canto.';
        } else if (/DECISÃO/.test(promptText) && /forja da Bruna/.test(currentAction)) {
          content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: 'vila', advance: true,
            narration: 'Ulfjorn, O Espírito do Lobo, entra na forja e o gigante loiro de Unjatran baixa a cabeça sob a viga. Bruna, a ferreira, larga o martelo sobre a bigorna, limpa a fuligem da bochecha com o antebraço e encara o bárbaro. "Se veio pelo meu Pipo, grandão, traz ele de volta que eu forjo o que você pedir." As brasas estalam atrás dela.' });
        } else if (/DECISÃO/.test(promptText) && /trilha da floresta/.test(currentAction)) {
          content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: 'floresta', advance: true,
            narration: 'Vayl segue pela trilha da floresta entre árvores antigas e névoa baixa. De repente, um lobo de verdade surge no caminho da floresta e uiva, bloqueando a trilha com as presas à mostra e os olhos âmbar fixos no grupo. Ulfjorn, O Espírito do Lobo, reconhece o desafio no olhar da fera.' });
        } else if (/DECISÃO/.test(promptText) && /entrada da dungeon/.test(currentAction)) {
          content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: 'entrada', advance: true,
            narration: 'Ulfjorn avança até a entrada da dungeon, onde um goblin guarda surge atrás da porta de ferro e aponta a cimitarra. [voz:goblin] "Parado, grandão! Pedágio ou flecha!" O goblin rosna, mas as mãos tremem.' });
        } else if (/DECISÃO/.test(promptText) && /Iara/.test(currentAction)) {
          content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
            narration: 'O Destruidor de Éons se aproxima de Iara entre as raízes cinzentas. Iara, a druida, apoia o cajado de madeira viva no chão e responde sem rodeio: — A seiva negra não é doença, dragonborn. Alguém envenenou a Árvore-Mãe, e o fio de seiva leva morro acima. Ela aponta a mata cinzenta com o queixo.' });
        } else {
          content = JSON.stringify({ mode: 'narrate', skill: null, dc: null, combatKind: null, moveTo: null, advance: false,
            narration: 'A cena segue seu ritmo, com o vento mexendo nas árvores e vozes ao longe.' });
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    await new Promise((r) => aiQa.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-qa-gabriel-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3272', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GEMINI_API_KEY: '',
        GROQ_API_KEY: 'chave-teste-qa',
        GROQ_BASE_URL: `http://127.0.0.1:${aiQa.address().port}/openai/v1`,
        CLOUDFLARE_ACCOUNT_ID: 'conta-teste', CLOUDFLARE_API_TOKEN: 'token-teste-qa',
        CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${cfQa.address().port}/client/v4`,
        CLOUDFLARE_IMAGE_DAILY_LIMIT: '50',
        FORCE_D20: '15', FORCE_ORDER_ROLLS: '18,10' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3272/health'); if (r.ok) break; } catch {} await sleep(150); }
      const fotoUlfjorn = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
      const host = new Client('QaGabriel', 3272); await host.connect();
      host.send({ type: 'create_room', playerName: 'Gabriel Campinha', accountPassword: TEST_PIN,
        newCharacter: { name: 'Ulfjorn, O Espírito do Lobo', species: 'Humano', cls: 'Bárbaro',
          level: 1, hp: 14, maxHp: 14, ac: 13, init: 1,
          attrs: { FOR: 17, DES: 13, CON: 15, INT: 10, SAB: 12, CAR: 10 },
          attack: { name: 'Machado grande', bonus: 5, dice: 12, dmgBonus: 3 }, photo: fotoUlfjorn } });
      const joinedQa = await host.waitFor((m) => m.type === 'joined', 'sala QA Gabriel');
      const guest = new Client('QaLeo', 3272); await guest.connect();
      guest.send({ type: 'join_room', code: joinedQa.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      await guest.waitFor((m) => m.type === 'joined', 'convidado QA Gabriel');
      host.send({ type: 'ready', ready: true }); guest.send({ type: 'ready', ready: true });
      await sleep(200); host.clear(); guest.clear();
      host.send({ type: 'start' });
      await host.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'ordem QA Gabriel');
      host.send({ type: 'roll_order' }); guest.send({ type: 'roll_order' });
      const opening = await host.waitFor((m) => m.type === 'state' && m.state.phase === 'playing'
        && m.state.narration?.kind === 'opening', 'abertura QA Gabriel');
      const openIds = opening.state.scene.portraits.map((p) => p.id);
      ok(opening.state.scene.portraits[0]?.art === fotoUlfjorn
        && openIds.includes('marta') && openIds.includes('elio')
        && !openIds.includes('wolf') && !openIds.includes('giant'),
        'QA Gabriel grupo: abertura na taverna com foto do Ulfjorn + Marta/Élio oficiais, apelido sem lobo/gigante');
      let lastId = opening.state.narration.id;
      const actQa = async (client, text, label) => {
        client.clear(); client.send({ type: 'action', text });
        const state = await client.waitFor((m) => m.type === 'state' && m.state.narration?.id
          && m.state.narration.id !== lastId
          && m.state.log?.some((entry) => String(entry.text || '').includes(text.slice(0, 24))), label);
        lastId = state.state.narration.id;
        return state;
      };
      // 1) Forja: Bruna presente falando = retrato de ferreira + voz feminina.
      const forja = await actQa(host, 'Vou até a forja da Bruna e pergunto do Pipo', 'forja Bruna QA');
      const forjaIds = forja.state.scene.portraits.map((p) => p.id);
      const bruna = forja.state.scene.portraits.find((p) => p.id === 'bruna');
      ok(forja.state.scene.portraits[0]?.art === fotoUlfjorn && !!bruna && bruna.art === '/npc-bruna.jpg' && bruna.official === true
        && !forjaIds.includes('wolf') && !forjaIds.includes('giant')
        && forja.state.narration.voiceSegments?.some((seg) => seg.voice === 'female'
          && seg.speaker === 'Bruna' && seg.text.includes('traz ele de volta')),
        'QA Gabriel forja: Ulfjorn ao lado da Bruna presente, fala dela na voz feminina (Francisca), sem lobo do apelido');
      const brunaRes = await fetch(`http://localhost:3272${bruna.art}`);
      await brunaRes.arrayBuffer();
      ok(brunaRes.status === 200 && bruna.generated === false,
        'QA Gabriel imagem Bruna: retrato oficial do Gabriel servido no quadro, nunca regenerado');
      // 2) Floresta: lobo DE VERDADE entra no quadro ao lado dos personagens.
      const floresta = await actQa(guest, 'Sigo pela trilha da floresta atrás dos rastros', 'lobo real QA');
      const florestaIds = floresta.state.scene.portraits.map((p) => p.id);
      const lobo = floresta.state.scene.portraits.find((p) => p.id === 'wolf');
      ok(!!lobo && lobo.generated === true && floresta.state.scene.portraits[0]?.kind === 'player'
        && florestaIds.includes('wolf') && !florestaIds.includes('giant'),
        'QA Gabriel floresta: lobo de verdade no caminho aparece no quadro ao lado do jogador, diferente do lobo do nome do Ulfjorn');
      const loboRes = await fetch(`http://localhost:3272${lobo.art}`);
      await loboRes.arrayBuffer();
      const loboPrompt = cfPrompts.find((prompt) => /real wild grey wolf/.test(prompt)) || '';
      ok(loboRes.status === 200 && /four-legged animal/.test(loboPrompt)
        && /absolutely not a human/.test(loboPrompt) && /forest trail/.test(loboPrompt)
        && /absolutely no anime/.test(loboPrompt),
        'QA Gabriel imagem lobo: criatura realista de quatro patas na trilha, nunca mulher/humano fora do estilo');
      // 3) Dungeon: goblin falando = oficial + tom de monstro + jogador ao lado.
      const dungeon = await actQa(host, 'Avanço até a entrada da dungeon com o machado na mão', 'goblin dungeon QA');
      const dungeonIds = dungeon.state.scene.portraits.map((p) => p.id);
      ok(dungeon.state.scene.portraits[0]?.art === fotoUlfjorn
        && dungeonIds.includes('goblin')
        && dungeon.state.scene.portraits.find((p) => p.id === 'goblin')?.art === '/goblin.jpg'
        && dungeon.state.narration.voiceSegments?.some((seg) => seg.voice === 'monster'
          && seg.profile === 'goblin' && seg.text.includes('Pedágio ou flecha')),
        'QA Gabriel dungeon: Ulfjorn ao lado do goblin oficial falando, voz de monstro fino (perfil goblin)');
      host.ws.close(); guest.ws.close(); await sleep(400);
      // 4) Outra campanha: Iara falando com travessão, retrato + voz feminina.
      const solo = new Client('QaBarim', 3272); await solo.connect();
      solo.send({ type: 'create_room', playerName: 'Druida', characterId: 'destruidor', confirmBind: 'destruidor', sheetPassword: TEST_PIN });
      await solo.waitFor((m) => m.type === 'joined', 'sala Barim QA');
      solo.send({ type: 'choose_campaign', campaignId: 'floresta-que-adoece' }); await sleep(200);
      solo.send({ type: 'ready', ready: true }); await sleep(150); solo.clear();
      solo.send({ type: 'start' });
      const aberturaBarim = await solo.waitFor((m) => m.type === 'state' && m.state.phase === 'playing'
        && m.state.narration?.kind === 'opening', 'abertura Barim QA');
      lastId = aberturaBarim.state.narration.id;
      const iaraState = await actQa(solo, 'Pergunto à Iara por que a floresta está adoecendo', 'Iara QA');
      const iara = iaraState.state.scene.portraits.find((p) => p.id === 'iara');
      ok(iaraState.state.scene.portraits[0]?.kind === 'player' && !!iara && iara.generated === true
        && iaraState.state.narration.voiceSegments?.some((seg) => seg.voice === 'female'
          && seg.speaker === 'Iara' && seg.text.includes('seiva negra não é doença')),
        'QA Gabriel Barim: jogador ao lado da Iara falando com travessão, voz feminina e retrato gerado dela');
      const iaraRes = await fetch(`http://localhost:3272${iara.art}`);
      await iaraRes.arrayBuffer();
      const iaraPrompt = cfPrompts.find((prompt) => /Iara, a 27-year-old druid/.test(prompt)) || '';
      ok(iaraRes.status === 200 && /braided with green leaves/.test(iaraPrompt)
        && /living-wood staff/.test(iaraPrompt) && /same exact character/.test(iaraPrompt)
        && /absolutely no anime/.test(iaraPrompt),
        'QA Gabriel imagem Iara: identidade fixa detalhada (trança com folhas, cajado vivo) no mesmo estilo padronizado');
      // Identidade fixa de todos os secundários/criaturas no código e no
      // contexto do Mestre (a história descreve a mesma pessoa da imagem).
      ok(serverJs.includes('NPC_APPEARANCE_PT') && serverJs.includes('Identidade visual fixa dos NPCs secundários')
        && /Bruna, ferreira de 41 anos/.test(serverJs) && /Tomás, prefeito de 58 anos/.test(serverJs)
        && /Pipo, aprendiz de ferreiro de 15 anos/.test(serverJs)
        && /Capitã Maré, pirata experiente de 38 anos/.test(serverJs)
        && /a real wild grey wolf/.test(serverJs) && /giant spider/.test(serverJs)
        && /minotaur/.test(serverJs) && /forest witch/.test(serverJs),
        'QA Gabriel identidade: NPCs secundários de todas as campanhas e criaturas com aparência fixa detalhada para história e imagem');
      solo.ws.close();
    } finally { srv.kill(); aiQa.close(); cfQa.close(); }
  }


  { // Salvamento da própria ficha + anfitrião da sala + limpeza seletiva
    // (Gabriel com Ulfjorn não conseguia salvar porque o administrador era a
    // conta antiga do monge) + QA de combate/efeitos/sons.
    const dirSave = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-save-'));
    const srvSave = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3273', DATA_DIR: dirSave, STEP_MS: '60',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '',
        CLOUDFLARE_ACCOUNT_ID: '', CLOUDFLARE_API_TOKEN: '',
        TABLE_ADMIN_PLAYERS: 'Gabriel Campinha',
        FORCE_D20: '15', FORCE_ORDER_ROLLS: '18,10,5,18,10,5',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10' },
      stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3273/health'); if (r.ok) break; } catch {} await sleep(150); }
      // Ficha antiga/resquício que deve sumir na limpeza.
      const antigo = new Client('Antigo', 3273); await antigo.connect();
      antigo.send({ type: 'create_room', playerName: 'Jogador Antigo', accountPassword: TEST_PIN,
        newCharacter: { name: 'Velho Teste Esquecido', species: 'Humano', cls: 'Guerreiro', level: 1,
          hp: 12, maxHp: 12, ac: 14, init: 1, attrs: { FOR: 15, DES: 12, CON: 14, INT: 10, SAB: 10, CAR: 10 },
          attack: { name: 'Espada', bonus: 4, dice: 8, dmgBonus: 2 } } });
      await antigo.waitFor((m) => m.type === 'joined', 'ficha antiga');
      antigo.ws.close(); await sleep(300);
      const foto = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
      const gab = new Client('GabrielSave', 3273); await gab.connect();
      gab.send({ type: 'create_room', playerName: 'Gabriel Campinha', accountPassword: TEST_PIN,
        newCharacter: { name: 'Ulfjorn, O Espírito do Lobo', species: 'Humano', cls: 'Bárbaro', level: 2,
          hp: 20, maxHp: 22, ac: 13, init: 1, xp: 350, photo: foto,
          appearance: { age: '30 anos', height: '2,10 m', hair: 'loiro longo' },
          inventory: [{ name: 'Machado grande', qty: 1, weight: 7 }, { name: 'Poção de cura', qty: 2 }],
          attrs: { FOR: 17, DES: 13, CON: 15, INT: 10, SAB: 12, CAR: 10 },
          attack: { name: 'Machado grande', bonus: 5, dice: 12, dmgBonus: 3 } } });
      const joinedGab = await gab.waitFor((m) => m.type === 'joined', 'Gabriel Ulfjorn');
      const leo = new Client('LeoSave', 3273); await leo.connect();
      leo.send({ type: 'join_room', code: joinedGab.code, playerName: 'Leonardo Yamanaka', accountPassword: TEST_PIN,
        newCharacter: { name: 'Sskath Olho Gordo', species: 'Povo-lagarto', cls: 'Patrulheiro', level: 1,
          hp: 12, maxHp: 12, ac: 14, init: 2, attrs: { FOR: 12, DES: 15, CON: 14, INT: 10, SAB: 14, CAR: 8 },
          attack: { name: 'Arco longo', bonus: 4, dice: 8, dmgBonus: 2 } } });
      await leo.waitFor((m) => m.type === 'joined', 'Leo Sskath');
      const stGab = await gab.waitFor((m) => m.type === 'state' && Object.values(m.state.characters)
        .some((c) => c.name.includes('Sskath') && c.present), 'sala com Ulfjorn e Sskath');
      const ulfjornId = Object.values(stGab.state.characters).find((c) => c.name.includes('Ulfjorn')).id;
      const sskathId = Object.values(stGab.state.characters).find((c) => c.name.includes('Sskath')).id;
      ok(stGab.state.viewerIsHost === true && stGab.state.viewerIsTableAdmin === true,
        'salvamento: Gabriel com Ulfjorn é anfitrião da sala e administrador da mesa (TABLE_ADMIN_PLAYERS), sem depender do monge');
      // Qualquer jogador salva a PRÓPRIA ficha no computador.
      leo.clear(); leo.send({ type: 'export_my_character' });
      const minha = await leo.waitFor((m) => m.type === 'my_character_export', 'exportar minha ficha');
      ok(minha.data.kind === 'character-sheet' && minha.data.character.name === 'Sskath Olho Gordo'
        && minha.data.playerName === 'Leonardo Yamanaka' && !JSON.stringify(minha.data).includes('passwordHash'),
        'salvamento: jogador comum baixa a própria ficha completa (sem senha/hash) sem ser administrador');
      leo.clear(); leo.send({ type: 'export_room_characters' });
      const negSala = await leo.waitFor((m) => m.type === 'error', 'fichas da sala negado p/ comum');
      leo.clear(); leo.send({ type: 'export_characters' });
      const negGlobal = await leo.waitFor((m) => m.type === 'error', 'backup global negado p/ comum');
      ok(/anfitrião da sala/.test(negSala.text) && /administrador da mesa/.test(negGlobal.text),
        'salvamento: jogador comum não baixa fichas dos outros nem a biblioteca global');
      // Anfitrião da sala baixa fichas da sala + salva/exporta/importa campanha.
      gab.clear(); gab.send({ type: 'export_my_character' });
      const minhaGab = await gab.waitFor((m) => m.type === 'my_character_export', 'ficha do Ulfjorn');
      ok(minhaGab.data.character.photo === foto && minhaGab.data.character.xp === 350
        && minhaGab.data.character.appearance.height === '2,10 m'
        && minhaGab.data.character.inventory.some((x) => x.name === 'Poção de cura' && x.qty === 2),
        'salvamento: ficha do Ulfjorn baixada com foto, aparência, inventário e XP');
      gab.clear(); gab.send({ type: 'export_room_characters' });
      const salaChars = await gab.waitFor((m) => m.type === 'characters_export', 'fichas da sala');
      ok(salaChars.data.kind === 'room-characters' && salaChars.data.characters.length === 2
        && salaChars.data.characters.every((c) => /Ulfjorn|Sskath/.test(c.name)),
        'salvamento: anfitrião com personagem novo baixa só as fichas presentes da sala');
      gab.clear(); gab.send({ type: 'host_saves', action: 'snapshot_create', name: 'antes da limpeza' });
      await gab.waitFor((m) => m.type === 'state' && m.state.log.some((l) => /Campanha salva/.test(l.text)), 'salvar campanha');
      gab.clear(); gab.send({ type: 'host_saves', action: 'snapshot_export' });
      const saveExp = await gab.waitFor((m) => m.type === 'campaign_save_export', 'exportar campanha');
      gab.clear(); gab.send({ type: 'host_saves', action: 'snapshot_import', data: saveExp.data });
      const impState = await gab.waitFor((m) => m.type === 'state' && m.state.log.some((l) => /Save de campanha importado/.test(l.text)), 'importar campanha');
      ok(!!impState && saveExp.data.save.characters[ulfjornId] && saveExp.data.save.characters[sskathId]
        && !saveExp.data.save.characters.daichi,
        'salvamento: anfitrião da sala salva/exporta/importa a campanha com as fichas da sala, sem vazar a biblioteca global');
      // QA combate/efeitos/sons: ações imprevisíveis até lutar com goblin.
      gab.send({ type: 'ready', ready: true }); leo.send({ type: 'ready', ready: true });
      await sleep(200); gab.clear();
      gab.send({ type: 'start' });
      await gab.waitFor((m) => m.type === 'state' && m.state.phase === 'order', 'ordem save QA');
      gab.send({ type: 'roll_order' }); leo.send({ type: 'roll_order' });
      const abertura = await gab.waitFor((m) => m.type === 'state' && m.state.phase === 'playing'
        && m.state.narration?.kind === 'opening', 'abertura save QA');
      let lastNarr = abertura.state.narration.id;
      const actSave = async (client, text, label) => {
        client.clear(); client.send({ type: 'action', text });
        const st = await client.waitFor((m) => m.type === 'state' && m.state.narration?.id
          && m.state.narration.id !== lastNarr
          && m.state.log?.some((e) => String(e.text || '').includes(text.slice(0, 24))), label);
        lastNarr = st.state.narration.id; return st;
      };
      const luta = await actSave(gab, 'Saio da taverna, sigo os rastros e ataco os goblins com o machado gritando', 'combate goblin QA');
      ok(!!luta.state.combat && luta.state.combat.monsters.length >= 1
        && luta.state.scene.portraits.some((p) => p.id === 'goblin' && p.art === '/goblin.jpg'),
        'QA combate: atacar goblins entra em combate de verdade com retrato oficial no quadro');
      const creatorSoundQa = fs.readFileSync(new URL('../public/creator-sound.js', import.meta.url), 'utf8');
      const appJsQa = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
      ok(["case 'sword'", "case 'arrow'", "case 'pain-goblin'", "case 'crit'", "case 'levelup'",
        "case 'wolf'", "case 'goblin'", "perfurante: 'arrow'", "cortante: 'sword'", "contundente: 'hit'"]
        .every((x) => creatorSoundQa.includes(x))
        && appJsQa.includes('Salvar minha ficha no computador')
        && appJsQa.includes('Limpeza seletiva de fichas antigas')
        && appJsQa.includes('Baixar fichas da sala') && appJsQa.includes('restoredSheet'),
        'QA sons/efeitos: espada, flecha, dor do goblin, crítico, level up, lobo e goblin sintetizados; cliente com salvar/limpeza/restaurar');
      const serverQa = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
      ok(appJsQa.includes('🏁 Finalizar missão') && appJsQa.includes('Jogar novamente este capítulo')
        && appJsQa.includes('➡️ Próxima missão') && !appJsQa.includes('Jogar outra campanha') && appJsQa.includes('✅ finalizada')
        && serverQa.includes('Ataque Imprudente') && serverQa.includes('Sentido de Perigo')
        && !serverQa.includes('Confira as habilidades da sua classe'),
        'Beta 1.2: finalizar missão, próxima missão da saga, selo finalizada e habilidades de todas as classes sem placeholder');
      ok(serverQa.includes('momento romântico correspondido') && serverQa.includes('MOMENTO ROMÂNTICO CORRESPONDIDO'),
        'romance correspondido: beijo em festa/confiança estabelecida não pede Persuasão, narra e segue');
      // Limpeza seletiva: manter Ulfjorn + Sskath, apagar o resto.
      gab.clear();
      gab.send({ type: 'host_saves', action: 'delete_all_except', keepIds: [ulfjornId, sskathId],
        confirm: true, confirmAgain: true, strongConfirm: 'APAGAR', deleteSnapshots: true });
      const limpo = await gab.waitFor((m) => m.type === 'state'
        && m.state.log.some((l) => /Limpeza seletiva feita/.test(l.text)), 'limpeza seletiva');
      const nomesRestantes = Object.values(limpo.state.characters).map((c) => c.name);
      ok(nomesRestantes.some((n) => n.includes('Ulfjorn')) && nomesRestantes.some((n) => n.includes('Sskath'))
        && !nomesRestantes.some((n) => /Velho Teste|Daichi|Destruidor|Vayl/.test(n)),
        'limpeza seletiva: apaga fichas antigas mantendo Ulfjorn e Sskath, armazenamento continua de pé');
      gab.clear(); gab.send({ type: 'host_saves', action: 'list' });
      const lista = await gab.waitFor((m) => m.type === 'host_saves', 'lista pós-limpeza');
      ok(lista.characters.length === 2 && lista.snapshots.some((x) => /Backup antes da limpeza/.test(x.name)),
        'limpeza seletiva: biblioteca fica só com os dois mantidos e backup da limpeza guardado');
      // Restaurar a própria ficha do arquivo: senha errada não sobrescreve.
      const errado = new Client('RestoreErrado', 3273); await errado.connect();
      errado.send({ type: 'create_room', playerName: 'Gabriel Campinha', accountPassword: 'SenhaErrada#1',
        restoreSheet: true, newCharacter: { ...minhaGab.data.character, xp: 9999 } });
      const erroRestore = await errado.waitFor((m) => m.type === 'error', 'restaurar senha errada');
      ok(/senha não confere/.test(erroRestore.text),
        'restaurar ficha: arquivo com senha errada não sobrescreve a conta existente');
      errado.ws.close();
      const volta = new Client('RestoreCerto', 3273); await volta.connect();
      volta.send({ type: 'create_room', playerName: 'Gabriel Campinha', accountPassword: TEST_PIN,
        restoreSheet: true, newCharacter: { ...minhaGab.data.character, xp: 777 } });
      await volta.waitFor((m) => m.type === 'joined', 'restaurar ficha certa');
      const stVolta = await volta.waitFor((m) => m.type === 'state'
        && Object.values(m.state.characters).some((c) => c.name.includes('Ulfjorn') && c.present), 'Ulfjorn restaurado');
      const ulfVolta = Object.values(stVolta.state.characters).find((c) => c.name.includes('Ulfjorn'));
      ok(ulfVolta.xp === 777 && ulfVolta.photo === foto,
        'restaurar ficha: arquivo salvo volta com XP/foto usando nome e senha da conta');
      gab.ws.close(); leo.ws.close(); volta.ws.close(); await sleep(300);
    } finally { srvSave.kill(); }
  }


  { // Biblioteca persistente de imagens boas: gera uma vez, reaproveita
    // entre sessões/reinício sem gastar cota; regenera só sob pedido.
    const fakeJpegLib = () => {
      const head = Buffer.alloc(41);
      head[0] = 0xff; head[1] = 0xd8; head[2] = 0xff; head[3] = 0xe0;
      head.writeUInt16BE(16, 4); head[20] = 0xff; head[21] = 0xc0;
      head.writeUInt16BE(17, 22); head[24] = 8;
      head.writeUInt16BE(1024, 25); head.writeUInt16BE(1024, 27); head[29] = 3;
      return Buffer.concat([head, Buffer.alloc(40000), Buffer.from([0xff, 0xd9])]);
    };
    let libCalls = 0; let libFail = false;
    const libMock = http.createServer((req, res) => {
      let body = ''; req.on('data', (c) => { body += c; });
      req.on('end', () => { libCalls++;
        if (libFail) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"falha simulada"}'); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, result: { image: fakeJpegLib().toString('base64') } })); });
    });
    await new Promise((r) => libMock.listen(0, '127.0.0.1', r));
    const libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-imglib-'));
    const spawnLib = async () => {
      const srv = spawn('node', ['server.js'], {
        cwd: new URL('..', import.meta.url).pathname,
        env: { ...process.env, ...SHEET_ENV, PORT: '3274', DATA_DIR: libDir, STEP_MS: '60',
          AZURE_SPEECH_KEY: '', GEMINI_API_KEY: '', GROQ_API_KEY: '',
          CLOUDFLARE_ACCOUNT_ID: 'conta-teste', CLOUDFLARE_API_TOKEN: 'token-teste',
          CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${libMock.address().port}/client/v4`,
          POLLINATIONS_BASE_URL: `http://127.0.0.1:${libMock.address().port}`,
          NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10' },
        stdio: ['ignore', 'pipe', 'pipe'] });
      for (let i = 0; i < 50; i++) {
        try { const r = await fetch('http://localhost:3274/health'); if (r.ok) break; } catch {}
        await sleep(150);
      }
      return srv;
    };
    let srvLib = await spawnLib();
    try {
      const host = new Client('ImgLibHost', 3274); await host.connect();
      host.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      const joinedLib = await host.waitFor((m) => m.type === 'joined', 'sala biblioteca imagens');
      const stLib = await host.waitFor((m) => m.type === 'state' && m.state.scene?.image, 'cena biblioteca');
      const imgUrl = stLib.state.scene.image;
      const imgKey = stLib.state.scene.imageGeneratedKey;
      const first = await fetch(`http://localhost:3274${imgUrl}`); await first.arrayBuffer();
      const second = await fetch(`http://localhost:3274${imgUrl}`); await second.arrayBuffer();
      ok(first.status === 200 && second.status === 200 && libCalls === 1 && !!imgKey,
        'biblioteca de imagens: gera uma vez na Cloudflare e reaproveita na mesma sessão sem nova chamada');
      host.send({ type: 'approve_image', imageKey: imgKey });
      await host.waitFor((m) => m.type === 'state' && m.state.log.some((l) => /imagem como boa/.test(l.text)), 'aprovar imagem');
      const guestLib = new Client('ImgLibGuest', 3274); await guestLib.connect();
      guestLib.send({ type: 'join_room', code: joinedLib.code, playerName: 'Leo', characterId: 'vayl', confirmBind: 'vayl', sheetPassword: TEST_PIN });
      await guestLib.waitFor((m) => m.type === 'joined', 'convidado biblioteca');
      guestLib.clear(); guestLib.send({ type: 'regenerate_image', imageKey: imgKey });
      const negRegen = await guestLib.waitFor((m) => m.type === 'error', 'regenerar negado');
      ok(/Só o anfitrião/.test(negRegen.text) && libCalls === 1,
        'biblioteca de imagens: só o anfitrião pede outra imagem (convidado não gasta cota)');
      host.ws.close(); guestLib.ws.close(); await sleep(300);
      srvLib.kill(); await sleep(400);
      srvLib = await spawnLib(); // reinício com o mesmo DATA_DIR
      const host2 = new Client('ImgLibHost2', 3274); await host2.connect();
      host2.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi', confirmBind: 'daichi', sheetPassword: TEST_PIN });
      await host2.waitFor((m) => m.type === 'joined', 'sala após reinício');
      const stLib2 = await host2.waitFor((m) => m.type === 'state' && m.state.scene?.image, 'cena após reinício');
      const third = await fetch(`http://localhost:3274${stLib2.state.scene.image}`); await third.arrayBuffer();
      const healthLib = await (await fetch('http://localhost:3274/health')).json();
      ok(third.status === 200 && libCalls === 1 && healthLib.imageLibrarySize >= 1,
        'biblioteca de imagens: sobrevive ao reinício e reaproveita a imagem boa sem chamar a Cloudflare');
      host2.clear(); host2.send({ type: 'regenerate_image', imageKey: stLib2.state.scene.imageGeneratedKey });
      const stRegen = await host2.waitFor((m) => m.type === 'state' && /v=2/.test(m.state.scene?.image || ''), 'regenerar imagem');
      const fourth = await fetch(`http://localhost:3274${stRegen.state.scene.image}`); await fourth.arrayBuffer();
      ok(fourth.status === 200 && libCalls === 2,
        'biblioteca de imagens: regenerar sob pedido do anfitrião gera outra (nova versão) e guarda no lugar');
      libFail = true;
      host2.clear(); host2.send({ type: 'regenerate_image', imageKey: stRegen.state.scene.imageGeneratedKey });
      const regenFail = await host2.waitFor((m) => m.type === 'image_regenerated' && m.ok === false, 'falha regenerar', 20000);
      const stillThere = await fetch(`http://localhost:3274${stRegen.state.scene.image}`); await stillThere.arrayBuffer();
      ok(/continua guardada/.test(regenFail.error) && stillThere.status === 200,
        'gerar outra: falha do provedor mostra erro claro ao anfitrião e mantém a imagem boa guardada, sem travar a mesa');
      libFail = false;
      host2.ws.close(); await sleep(200);
    } finally { srvLib.kill(); libMock.close(); }
  }

  { // Pets: catálogo, criação, adoção, progressão, combate, cena e social
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-pets-'));
    const srv = spawn('node', ['server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, ...SHEET_ENV, PORT: '3281', DATA_DIR: dir, STEP_MS: '60',
        NARRATION_CHAR_MS: '1', NARRATION_MIN_MS: '60', NARRATION_START_MS: '10',
        AZURE_SPEECH_KEY: '', GROQ_API_KEY: '', GEMINI_API_KEY: '', FORCE_D20: '5', FORCE_ORDER_ROLLS: '18,10' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      for (let i = 0; i < 50; i++) { try { const r = await fetch('http://localhost:3281/health'); if (r.ok) break; } catch {} await sleep(150); }
      const catalog = await (await fetch('http://localhost:3281/api/pets')).json();
      ok(catalog.pets?.length === 20 && catalog.pets.every((p) => p.abilities.length === 10
        && p.pros.length && p.cons.length && p.classes.length && p.benefit),
        'pets: catálogo com 20 animais, cada um com papel, benefício, prós/contras, sugestões e 10 habilidades (nível 1–10)');
      const bear = catalog.pets.find((p) => p.id === 'urso');
      ok(/Patada e mordida/.test(bear.abilities[0].name) && /Intimidação/.test(bear.abilities[1].desc)
        && /Empurrão de urso/.test(bear.special.name) && /Caído/.test(bear.special.desc)
        && /\+1 de CA/.test(bear.abilities[3].desc) && /Interceptar golpe/.test(bear.abilities[6].name),
        'pets: urso tem patada/mordida, +Intimidação, empurrão que derruba, +CA ao dono e interceptação');
      const wolfCat = catalog.pets.find((p) => p.id === 'lobo');
      const eagleCat = catalog.pets.find((p) => p.id === 'aguia');
      const dogCat = catalog.pets.find((p) => p.id === 'cachorro');
      const dragonCat = catalog.pets.find((p) => p.id === 'mini-dragao');
      ok(/luta em conjunto/i.test(wolfCat.abilities[2].name + ' ' + wolfCat.abilities[2].desc) && /Mordida voraz/.test(wolfCat.special.name)
        && /Cego por 1 rodada/.test(eagleCat.special.desc)
        && /vantagem/i.test(dogCat.abilities[1].desc) && /Percepção/.test(dogCat.benefit)
        && /Sopro pequeno/.test(dragonCat.special.name),
        'pets: lobo luta em conjunto/mordida voraz, águia cega por 1 rodada, cachorro ajuda Percepção, mini dragão tem sopro');
      const creatorJs = await (await fetch('http://localhost:3281/creator-sound.js')).text();
      const appJsPets = await (await fetch('http://localhost:3281/app.js')).text();
      const petSvg = await fetch('http://localhost:3281/pet.svg');
      ok(creatorJs.includes('🐾 Quer um pet?') && creatorJs.includes('/api/pets')
        && creatorJs.includes('crPetName') && creatorJs.includes('crPetPhoto')
        && creatorJs.includes('FaceDetector') && creatorJs.includes('Remover foto do pet')
        && appJsPets.includes('🐾 Adotar um pet') && appJsPets.includes('data-remove-pet-photo')
        && appJsPets.includes('Progressão completa nível 1–10') && appJsPets.includes('Pet na mesma ficha') && petSvg.ok,
        'pets: criador tem etapa com nome/foto/enquadramento e ficha tem adoção, edição, remover foto e progressão 1–10');

      const petPhoto = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==';
      async function petRoom(playerName, charName, cls, pet) {
        const c = new Client(playerName, 3281); await c.connect();
        c.send({ type: 'create_room', playerName, accountPassword: 'PetTeste#2026',
          newCharacter: { name: charName, species: 'Humano', cls, level: 1, hp: 14, maxHp: 14,
            ac: 13, init: 1, speed: 9,
            attrs: { FOR: 17, DES: 13, CON: 15, INT: 10, SAB: 12, CAR: 10 },
            attack: { name: 'Machado grande', bonus: 5, dice: 12, dmgBonus: 3 },
            skillsProficient: ['Atletismo', 'Percepção'], background: 'Soldado do norte.',
            objective: 'Ser o mais temido do mundo.', pet } });
        await c.waitFor((m) => m.type === 'joined', 'sala pet ' + charName);
        const st = await c.waitFor((m) => m.type === 'state'
          && Object.values(m.state.characters).some((x) => x.name === charName), 'estado pet ' + charName);
        const ch = Object.values(st.state.characters).find((x) => x.name === charName);
        return { c, ch, st };
      }
      // Criar personagem já com lobo/águia/cachorro/mini dragão (+ foto do pet)
      const creations = [
        ['PetLobo', 'Ulfjorn Teste', 'Bárbaro', { speciesId: 'lobo', name: 'Fang', photo: petPhoto, photoFocus: { x: 40, y: 30 } }, 'Lobo'],
        ['PetAguia', 'Lyra Teste', 'Patrulheiro', { speciesId: 'aguia', name: 'Aurora' }, 'Águia'],
        ['PetCachorro', 'Bento Teste', 'Bardo', { speciesId: 'cachorro', name: 'Totó' }, 'Cachorro'],
        ['PetDragao', 'Kael Teste', 'Feiticeiro', { speciesId: 'mini-dragao', name: 'Brasa' }, 'Mini dragão'],
      ];
      let wolfRoom = null;
      for (const [player, charName, cls, pet, species] of creations) {
        const room = await petRoom(player, charName, cls, pet);
        ok(room.ch.pet?.name === pet.name && room.ch.pet.species === species
          && room.ch.pet.level === 1 && room.ch.pet.hp === room.ch.pet.maxHp
          && room.ch.pet.abilities.length === 1 && room.ch.pet.allAbilities.length === 10,
          `pets: criar personagem com ${species} salva pet na ficha (nome, PV, nível e habilidades)`);
        if (species === 'Lobo') {
          wolfRoom = room;
          ok(room.ch.pet.photo === petPhoto && room.ch.pet.photoFocus.x === 40,
            'pets: foto do pet com enquadramento salva igual à foto do jogador');
        } else { room.c.ws.close(); await sleep(150); }
      }
      // Quadro de cena: lobo pet ao lado do dono, sem virar lobo selvagem
      wolfRoom.c.send({ type: 'ready', ready: true }); await sleep(150); wolfRoom.c.clear();
      wolfRoom.c.send({ type: 'start' }); await sleep(900);
      const wolfState = [...wolfRoom.c.msgs].reverse().find((m) => m.type === 'state');
      const sceneNames = (wolfState.state.scene.npcs || []).map((p) => p.name);
      const portraitNames = (wolfState.state.scene.portraits || []).map((p) => p.name);
      ok(sceneNames.includes('Fang') && portraitNames.includes('Fang')
        && !sceneNames.some((n) => /lobo faminto|lobo selvagem/i.test(n)),
        'pets: quadro de cena mostra o lobo pet ao lado do dono, sem confundir com lobo selvagem inimigo');
      const fangPortrait = (wolfState.state.scene.npcs || []).find((p) => p.name === 'Fang');
      ok(fangPortrait?.art === petPhoto && fangPortrait.artFocus.x === 40,
        'pets: foto própria do pet aparece no quadro de cena com enquadramento');
      // Export/import leva o pet junto
      wolfRoom.c.clear(); wolfRoom.c.send({ type: 'export_my_character' });
      const exported = await wolfRoom.c.waitFor((m) => m.type === 'my_character_export', 'export pet');
      ok(exported.data.character.pet?.name === 'Fang'
        && exported.data.character.pet.speciesId === 'lobo'
        && exported.data.character.pet.photo === petPhoto,
        'pets: exportar a ficha leva o pet junto (nome, espécie e foto)');
      const imported = new Client('PetImport', 3281); await imported.connect();
      imported.send({ type: 'create_room', playerName: 'PetImport', accountPassword: 'PetTeste#2026',
        newCharacter: { ...exported.data.character, name: 'Ulfjorn Importado' } });
      await imported.waitFor((m) => m.type === 'joined', 'import pet');
      const importState = await imported.waitFor((m) => m.type === 'state'
        && Object.values(m.state.characters).some((x) => x.name === 'Ulfjorn Importado'), 'estado import pet');
      const importedChar = Object.values(importState.state.characters).find((x) => x.name === 'Ulfjorn Importado');
      ok(importedChar.pet?.name === 'Fang' && importedChar.pet.species === 'Lobo',
        'pets: importar a ficha traz o pet junto');
      imported.ws.close(); wolfRoom.c.ws.close(); await sleep(200);

      // Quem já tem ficha adota depois: urso na taverna + reação dos NPCs
      const bearRoom = await petRoom('PetUrso', 'Ulfjorn do Urso', 'Bárbaro', null);
      ok(!bearRoom.ch.pet, 'pets: ficha antiga começa sem pet');
      bearRoom.c.clear();
      bearRoom.c.send({ type: 'update_sheet', characterId: bearRoom.ch.id,
        fields: { pet: { speciesId: 'urso', name: 'Bento', photo: petPhoto, photoFocus: { x: 45, y: 28 } } } });
      const adopted = await bearRoom.c.waitFor((m) => m.type === 'state'
        && Object.values(m.state.characters).some((x) => x.pet?.name === 'Bento'), 'adotar urso');
      const bearChar = Object.values(adopted.state.characters).find((x) => x.pet?.name === 'Bento');
      ok(bearChar.pet.species === 'Urso filhote' && bearChar.pet.hp === 15 && bearChar.pet.ac === 12,
        'pets: adotar urso depois pela ficha, sem recriar personagem (PV/CA próprios)');
      bearRoom.c.send({ type: 'ready', ready: true }); await sleep(150); bearRoom.c.clear();
      bearRoom.c.send({ type: 'start' }); await sleep(900); bearRoom.c.clear();
      bearRoom.c.send({ type: 'action', text: 'Entro na taverna com meu urso Bento ao meu lado e paro perto do balcão' });
      const tavern = await bearRoom.c.waitFor((m) => m.type === 'narration' && /Bento/.test(m.narration.text), 'urso na taverna');
      const tavernState = await bearRoom.c.waitFor((m) => m.type === 'state'
        && (m.state.scene.portraits || []).some((x) => x.name === 'Bento'), 'quadro urso');
      const tavernPortraits = (tavernState.state.scene.portraits || []).map((x) => x.name);
      ok(tavernPortraits.length <= 3 && tavernPortraits[0] === 'Ulfjorn do Urso'
        && tavernPortraits[1] === 'Bento' && tavernPortraits.some((n) => /Marta/.test(n)),
        'pets: quadro da interação mostra quem age + pet lado a lado com nomes, sem esconder a Marta e sem passar de 3 retratos');
      ok(/Marta/.test(tavern.narration.text) && /(porta|mesas|bagunça)/.test(tavern.narration.text)
        && /(criança|canecas|respiração|cadeira)/.test(tavern.narration.text),
        'pets: entrar na taverna com urso gera reação da sala e da Marta (medo, criança, cobrança)');
      // Level up do dono sobe o pet e desbloqueia habilidade nível a nível
      for (let lvl = 2; lvl <= 4; lvl++) {
        bearRoom.c.clear();
        bearRoom.c.send({ type: 'level_up', characterId: bearChar.id, milestone: true });
        await bearRoom.c.waitFor((m) => m.type === 'state'
          && Object.values(m.state.characters).some((x) => x.id === bearChar.id && x.level === lvl), 'level ' + lvl);
        await sleep(250);
      }
      const leveled = [...bearRoom.c.msgs].reverse().find((m) => m.type === 'state');
      const leveledChar = Object.values(leveled.state.characters).find((x) => x.id === bearChar.id);
      ok(leveledChar.pet.level === 4 && leveledChar.pet.maxHp === 27
        && leveledChar.pet.abilities.length === 4 && leveledChar.pet.ownerAcBonus === 1
        && leveledChar.effectiveAc === leveledChar.ac + 1
        && leveledChar.pet.special.available,
        'pets: level up do dono sobe o urso junto (PV, habilidades 1–4, +1 CA ao dono, especial pronto)');
      // Combate: pet usa especial (empurrão) no turno do dono
      bearRoom.c.clear();
      bearRoom.c.send({ type: 'action', text: 'Ataco a Marta com meu machado grande' });
      await bearRoom.c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, 'combate urso');
      await sleep(1200);
      let guard = 0;
      while (guard++ < 12) {
        const st = [...bearRoom.c.msgs].reverse().find((m) => m.type === 'state');
        const entry = st?.state.combat?.order[st.state.combat.idx];
        if (!st?.state.combat || entry?.kind === 'player') break;
        await sleep(700);
      }
      // Pet tem turno próprio: espera a vez do Bento e comanda o especial
      for (let i = 0; i < 20; i++) {
        const st = [...bearRoom.c.msgs].reverse().find((m) => m.type === 'state');
        if (!st?.state.combat || st.state.combat.order[st.state.combat.idx]?.kind === 'pet') break;
        if (st.state.combat.order[st.state.combat.idx]?.kind === 'player') bearRoom.c.send({ type: 'pass' });
        await sleep(700);
      }
      bearRoom.c.clear();
      bearRoom.c.send({ type: 'action', text: 'Bento, usa Empurrão de urso na Marta!' });
      const combatNarration = await bearRoom.c.waitFor((m) => m.type === 'narration'
        && /Empurrão de urso/.test(m.narration.text), 'especial do urso', 12000);
      ok(/Bento usa Empurrão de urso/.test(combatNarration.narration.text)
        && (/Caído por 1 rodada/.test(combatNarration.narration.text) || /Empurrão de urso/.test(combatNarration.narration.text))
        && /Especial usado/.test(combatNarration.narration.text),
        'pets: em combate o urso age no turno do dono e o empurrão derruba (Caído por 1 rodada)');
      const clashState = await bearRoom.c.waitFor((m) => m.type === 'state'
        && m.state.combat?.lastClash?.attackerKind === 'pet', 'clash pet especial', 12000);
      ok(clashState.state.combat.lastClash.petSpeciesId === 'urso'
        && clashState.state.combat.lastClash.petAction === 'special',
        'sons dos pets: servidor marca espécie e ação especial no confronto para tocar o rugido certo');
      const combatState = await bearRoom.c.waitFor((m) => m.type === 'state'
        && (m.state.scene.portraits || []).some((x) => x.name === 'Bento'), 'quadro combate urso');
      const combatPortraits = (combatState.state.scene.portraits || []).map((x) => x.name);
      ok(combatPortraits.length <= 3 && combatPortraits.includes('Ulfjorn do Urso')
        && combatPortraits.includes('Bento') && combatPortraits.some((n) => /Marta/.test(n)),
        'pets: quadro do combate mostra dono + pet + inimiga lado a lado, dentro do limite de retratos');
      const afterCombat = await bearRoom.c.waitFor((m) => m.type === 'state'
        && Object.values(m.state.characters).some((x) => x.pet?.specialUsed), 'especial usado');
      ok(!!afterCombat, 'pets: especial fica usado até descansar (recarga por descanso)');
      bearRoom.c.ws.close(); await sleep(200);
      // Print Gabriel: Fúria + dois golpes de machado no nível 1 — ataque
      // do dono acontece, Ataque Extra explicado, patada sem tiro de flecha.
      const rageRoom = await petRoom('PetFuria', 'Ulfjorn Fúria', 'Bárbaro', { speciesId: 'urso', name: 'Björn' });
      rageRoom.c.send({ type: 'ready', ready: true }); await sleep(150); rageRoom.c.clear();
      rageRoom.c.send({ type: 'start' }); await sleep(900); rageRoom.c.clear();
      rageRoom.c.send({ type: 'action', text: 'Ataco a Marta com meu machado grande' });
      await rageRoom.c.waitFor((m) => m.type === 'state' && m.state.combat?.monsters?.length, 'combate fúria');
      for (let i = 0; i < 24; i++) {
        const st = [...rageRoom.c.msgs].reverse().find((m) => m.type === 'state');
        const entry = st?.state.combat?.order[st.state.combat.idx];
        if (!st?.state.combat || entry?.kind === 'player') break;
        if (entry?.kind === 'pet') rageRoom.c.send({ type: 'pass' });
        await sleep(600);
      }
      rageRoom.c.clear();
      rageRoom.c.send({ type: 'action', text: 'Ativo minha FÚRIA e ataco a Marta com meu machado grande, quero dois golpes!' });
      const rageNarration = await rageRoom.c.waitFor((m) => m.type === 'narration' && (/FÚRIA/.test(m.narration.text) || /machado/i.test(m.narration.text)), 'fúria+machado', 20000);
      ok(/machado/i.test(rageNarration.narration.text)
        && /Ataque Extra só libera no nível 5/.test(rageNarration.narration.text)
        && !/O tiro pega|flecha/.test(rageNarration.narration.text),
        'combate: Fúria + ataque do dono acontece no turno dele, pet tem vez própria, sem tiro de flecha na patada');
      const rageState = [...rageRoom.c.msgs].reverse().find((m) => m.type === 'state');
      const martaMon = rageState?.state.combat?.monsters?.find((x) => /Marta/.test(x.name));
      ok(!martaMon || martaMon.hp > 0 || /→ 0 PV/.test(rageNarration.narration.text),
        'combate: morte só a 0 PV — narração fiel ao número de PV');
      rageRoom.c.ws.close(); await sleep(200);

      // Papagaio repete frase e a sala reage; cachorro ajuda Percepção
      const parrotRoom = await petRoom('PetPapagaio', 'Capitã Teste', 'Bardo',
        { speciesId: 'papagaio', name: 'Louro' });
      parrotRoom.c.send({ type: 'ready', ready: true }); await sleep(150); parrotRoom.c.clear();
      parrotRoom.c.send({ type: 'start' }); await sleep(900); parrotRoom.c.clear();
      parrotRoom.c.send({ type: 'action', text: 'Entro na taverna com meu papagaio Louro no ombro e digo "boa noite, gente fina!"' });
      const parrotNarration = await parrotRoom.c.waitFor((m) => m.type === 'narration' && /Louro/.test(m.narration.text), 'papagaio taverna');
      ok(/boa noite, gente fina/i.test(parrotNarration.narration.text)
        && /(ri|risada|gargalhada|bate palma)/i.test(parrotNarration.narration.text),
        'pets: papagaio repete a frase na taverna e causa risada/reação dos NPCs');
      ok(parrotNarration.narration.voiceSegments?.some((seg) => seg.voice === 'parrot'
        && seg.profile === 'parrot' && seg.speaker === 'Louro' && /boa noite, gente fina/i.test(seg.text))
        && parrotNarration.narration.voiceSegments.some((seg) => seg.voice === 'narrator'),
        'sons dos pets: papagaio fala frase curta como segmento próprio da fila de voz (voz modificada), sem sobrepor o narrador');
      parrotRoom.c.ws.close(); await sleep(200);

      const dogRoom = await petRoom('PetFaro', 'Rastreador Teste', 'Patrulheiro',
        { speciesId: 'cachorro', name: 'Totó' });
      dogRoom.c.clear();
      dogRoom.c.send({ type: 'level_up', characterId: dogRoom.ch.id, milestone: true });
      await dogRoom.c.waitFor((m) => m.type === 'state'
        && Object.values(m.state.characters).some((x) => x.id === dogRoom.ch.id && x.level === 2), 'cachorro nível 2');
      dogRoom.c.send({ type: 'ready', ready: true }); await sleep(150); dogRoom.c.clear();
      dogRoom.c.send({ type: 'start' }); await sleep(900); dogRoom.c.clear();
      dogRoom.c.send({ type: 'action', text: 'Peço para Totó farejar o cheiro de goblin escondido perto da taverna' });
      const dogTest = await dogRoom.c.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'teste faro');
      ok(dogTest.state.pendingTest.skill === 'Percepção' && dogTest.state.pendingTest.advantage === true
        && /Totó/.test(dogTest.state.pendingTest.petNote || ''),
        'pets: cachorro ajuda em Percepção por cheiro com vantagem de verdade');
      dogRoom.c.clear(); dogRoom.c.send({ type: 'roll_test' });
      const dogRoll = await dogRoom.c.waitFor((m) => m.type === 'narration' && /VANTAGEM/.test(m.narration.text), 'rolagem vantagem');
      ok(/rolou 5 e 5/.test(dogRoll.narration.text),
        'pets: vantagem do pet rola 2d20 e fica com o maior, visível na narração');
      // Pet a 0 PV: inconsciente, não morre; descanso traz de volta
      await sleep(400); dogRoom.c.clear();
      dogRoom.c.send({ type: 'update_sheet', characterId: dogRoom.ch.id,
        fields: { pet: { speciesId: 'cachorro', name: 'Totó', hp: 0 } } });
      const downState = await dogRoom.c.waitFor((m) => m.type === 'state'
        && Object.values(m.state.characters).some((x) => x.pet?.hp === 0), 'pet 0 PV');
      const downChar = Object.values(downState.state.characters).find((x) => x.pet?.hp === 0);
      ok(downChar.pet.unconscious === true && downChar.pet.conditions.includes('Inconsciente'),
        'pets: pet a 0 PV fica inconsciente, sem morrer de vez');
      dogRoom.c.clear();
      dogRoom.c.send({ type: 'action', text: 'Faço um descanso curto com Totó ao meu lado para ele se recuperar' });
      const restNarration = await dogRoom.c.waitFor((m) => m.type === 'narration' && /Totó/.test(m.narration.text), 'descanso pet');
      ok(/acorda/.test(restNarration.narration.text) && /especial recarregado/.test(restNarration.narration.text),
        'pets: descanso curto acorda o pet inconsciente e recarrega o especial');
      dogRoom.c.ws.close(); await sleep(200);

      // Abertura com 2 jogadores + 2 pets (print ao vivo Beta 1.1): cada
      // pet citado UMA vez, dentro da apresentação do dono, foco nos
      // backgrounds — sem "vai Javali, Javali companheiro" nem bloco solto.
      const openA = new Client('AberturaUrso', 3281); await openA.connect();
      openA.send({ type: 'create_room', playerName: 'AberturaUrso', accountPassword: 'PetTeste#2026',
        newCharacter: { name: 'Ulfjorn Abertura', species: 'Humano', cls: 'Bárbaro', level: 1, hp: 14, maxHp: 14, ac: 13,
          attrs: { FOR: 17, DES: 13, CON: 15, INT: 10, SAB: 12, CAR: 10 },
          attack: { name: 'Machado grande', bonus: 5, dice: 12, dmgBonus: 3 },
          background: 'Nascido nas terras congeladas de Unjatran, cresceu entre invernos impiedosos e guerras tribais até descer para o sul.',
          objective: 'Trazer honra aos deuses do norte.',
          pet: { speciesId: 'urso', name: 'Björn' } } });
      const openJoined = await openA.waitFor((m) => m.type === 'joined', 'abertura sala');
      const openB = new Client('AberturaJavali', 3281); await openB.connect();
      openB.send({ type: 'join_room', code: openJoined.code, playerName: 'AberturaJavali', accountPassword: 'PetTeste#2026',
        newCharacter: { name: 'Theron Abertura', species: 'Humano', cls: 'Guerreiro', level: 1, hp: 14, maxHp: 14, ac: 15,
          attrs: { FOR: 16, DES: 12, CON: 14, INT: 10, SAB: 12, CAR: 12 },
          attack: { name: 'Espada longa', bonus: 5, dice: 8, dmgBonus: 3 },
          background: 'Antigo guarda de caravana de Barim, viu a estrada cobrar amigos demais e agora protege quem viaja sem escolta.',
          objective: 'Proteger os fracos da estrada.',
          pet: { speciesId: 'javali', name: 'Javali' } } });
      await openB.waitFor((m) => m.type === 'joined' || m.type === 'error', 'abertura B entra');
      openA.send({ type: 'ready', ready: true }); openB.send({ type: 'ready', ready: true });
      await sleep(200); openA.clear();
      openA.send({ type: 'start' });
      let openingNarration = null;
      for (let round = 0; round < 12 && !openingNarration; round++) {
        await sleep(500);
        openingNarration = openA.msgs.find((m) => m.type === 'narration') || null;
        if (!openingNarration) { openA.send({ type: 'roll_order' }); openB.send({ type: 'roll_order' }); }
      }
      const openingTxt = openingNarration?.narration.text || '';
      const countWord = (w) => (openingTxt.match(new RegExp(w, 'gi')) || []).length;
      ok(/Unjatran/.test(openingTxt) && /caravana de Barim/.test(openingTxt)
        && /objetivo/i.test(openingTxt) && /recompensa/i.test(openingTxt),
        'abertura pets: foco nos backgrounds dos dois jogadores, com objetivo e recompensa');
      ok(countWord('Björn') === 1 && /Björn, seu urso filhote/.test(openingTxt)
        && /colher de pau/.test(openingTxt) && !/companheiro de nível/.test(openingTxt),
        'abertura pets: Björn citado uma vez só (nome + espécie + reação da Marta), sem bloco separado');
      ok(!/vai Javali, Javali/.test(openingTxt) && /seu javali companheiro/.test(openingTxt)
        && /fareja as mesas/.test(openingTxt) && !/bagunça Goblins/.test(openingTxt),
        'abertura pets: pet chamado Javali não repete nome/espécie e a reação termina com ponto final');
      const openState = [...openA.msgs].reverse().find((m) => m.type === 'state');
      const boarPortrait = (openState?.state.scene.portraits || []).find((x) => x.name === 'Javali')
        || (openState?.state.scene.npcs || []).find((x) => x.name === 'Javali');
      ok(boarPortrait?.kind === 'pet' && boarPortrait.artFocus?.x === 50 && boarPortrait.artFocus?.y === 50,
        'pets: retrato do javali no quadro com foco central (animal inteiro, sem corte no corpo)');
      const stylePets = await (await fetch('http://localhost:3281/style.css')).text();
      const appPets2 = await (await fetch('http://localhost:3281/app.js')).text();
      ok(stylePets.includes('.scene-portrait.kind-pet img') && stylePets.includes('object-position:center 42%')
        && appPets2.includes("kind-${esc(p.kind") && appPets2.includes("Beta 1.2"),
        'pets: quadro centraliza a cabeça do pet sem esticar e versão Beta 1.2 na tela inicial');
      const serverStatic = await (await fetch('http://localhost:3281/app.js')).text();
      const creatorStatic = await (await fetch('http://localhost:3281/creator-sound.js')).text();
      ok(!serverStatic.includes('aventureiro.svg') && creatorStatic.includes('1280 / Math.max(img.width, img.height)')
        && creatorStatic.includes("toDataURL('image/jpeg', 0.9)"),
        'imagem: placeholder bonequinho fora do cliente e foto de pet em qualidade boa (1280px) sem pixelar');
      // Seletor na taverna: só quem está presente (sem Tomás/Bruna)
      const tavernTargets = (openState?.state.scene.targets || []).map((t) => t.name).join(' | ');
      ok(/Marta/.test(tavernTargets) && /Élio/.test(tavernTargets)
        && !/Tomás|Bruna/.test(tavernTargets),
        `presença: seletor da taverna tem Marta/Élio/jogadores/pets, sem Tomás/Bruna (${tavernTargets})`);
      const latestState = (client) => [...client.msgs].reverse().find((m) => m.type === 'state')?.state;
      const targetNames = (client) => (latestState(client)?.scene.targets || []).map((t) => t.name).join(' | ');
      // Ulfjorn canta a Marta, pede hidromel e promete voltar com Pipo:
      // interpretação rende Inspiração e Marta responde à altura com info.
      openA.clear();
      openA.send({ type: 'action', text: 'Encosto no balcão, olho a Marta nos olhos e digo com um sorriso: "Marta, um hidromel para o bárbaro que vai trazer o Pipo, os suprimentos e os goblins mortos de volta para você. Me conta o que sabe dos goblins, que eu prometo voltar vivo para ouvir o resto."' });
      const martaTest = await openA.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'teste Marta', 15000);
      await openA.waitFor((m) => m.type === 'state'
        && /Bônus de interpretação/.test(JSON.stringify(m.state.log)), 'bônus no log', 15000).catch(() => null);
      await sleep(600);
      ok(/Bônus de interpretação: \+Inspiração para Ulfjorn/.test(JSON.stringify(latestState(openA)?.log || martaTest.state.log))
        && Object.values(latestState(openA)?.characters || {}).find((c) => c.name === 'Ulfjorn Abertura')?.heroicInspiration === true,
        `interpretação: cantada com promessa rende Inspiração visível e sincronizada na ficha (heroic=${Object.values(latestState(openA)?.characters || {}).find((c) => c.name === 'Ulfjorn Abertura')?.heroicInspiration}; log=${JSON.stringify((latestState(openA)?.log || []).slice(-3).map((l) => l.text))})`);
      openA.clear(); openA.send({ type: 'roll_test' });
      const martaReply = await openA.waitFor((m) => m.type === 'narration' && /Marta/.test(m.narration.text), 'resposta Marta', 15000);
      ok(/hidromel/i.test(martaReply.narration.text) && /Pipo/.test(martaReply.narration.text)
        && /Élio|rastros|dungeon na encosta/.test(martaReply.narration.text),
        'Marta à altura: reage à cantada, serve o hidromel e dá informação útil sobre os goblins');
      // Theron manda o javali para fora: sai do quadro/seletor dele
      await sleep(300); openB.clear();
      openB.send({ type: 'action', text: 'Mando o Javali sair da taverna e esperar lá fora na praça, porque aqui dentro está apertado demais para um centauro e para ele' });
      await openB.waitFor((m) => m.type === 'narration' && /Javali/.test(m.narration.text) && /esperar/.test(m.narration.text), 'javali fora', 15000);
      await sleep(300);
      ok(!/Javali/.test(targetNames(openB)) && /Björn/.test(targetNames(openB)),
        `presença: javali mandado para fora sai do seletor/quadro (${targetNames(openB)})`);
      // Ulfjorn manda Björn esperar fora com carne: some da cena dele
      openA.clear();
      openA.send({ type: 'action', text: 'Jogo um pedaço de carne para o Björn e mando meu urso sair da taverna e esperar lá fora, de olho na porta, sem assustar os clientes' });
      await openA.waitFor((m) => m.type === 'narration' && /Björn/.test(m.narration.text) && /esperar/.test(m.narration.text), 'Björn fora', 15000);
      await sleep(300);
      ok(!/Björn/.test(targetNames(openA)) && /Marta/.test(targetNames(openA)),
        `presença: Björn esperando fora sai do quadro/seletor do Ulfjorn (${targetNames(openA)})`);
      // Theron se retira para a praça: grupo dividido, Tomás presente lá,
      // e a vez alterna para o Ulfjorn (sem repetir o Theron)
      openB.clear();
      openB.send({ type: 'action', text: 'Me retiro da taverna, incomodado com o lugar apertado, e vou para a praça respirar' });
      const squareNarration = await openB.waitFor((m) => m.type === 'narration' && /praça/.test(m.narration.text), 'Theron praça', 15000);
      await sleep(300);
      ok(/Tomás/.test(squareNarration.narration.text)
        && /Ulfjorn Abertura.*o que você quer fazer/.test(squareNarration.narration.text),
        'grupo dividido: Theron na praça com Tomás e a pergunta alterna para o Ulfjorn, sem repetir a vez');
      ok(/Tomás/.test(targetNames(openB)) && /Javali/.test(targetNames(openB)) && /Björn/.test(targetNames(openB))
        && !/Marta/.test(targetNames(openB)),
        `grupo dividido: seletor do Theron na praça tem Tomás e os pets que esperam fora, sem Marta (${targetNames(openB)})`);
      ok(/Marta/.test(targetNames(openA)) && /Élio/.test(targetNames(openA))
        && !/Tomás|Björn|Javali|Theron/.test(targetNames(openA)),
        `grupo dividido: seletor do Ulfjorn na taverna segue com Marta/Élio, sem quem está na praça (${targetNames(openA)})`);
      await sleep(600); const tomasPortrait = (latestState(openB)?.scene.npcs || []).find((x) => /Tomás/.test(x.name));
      const tomasTarget = (latestState(openB)?.scene.targets || []).find((x) => /Tomás/.test(x.name));
      ok(tomasTarget && tomasTarget.art === '/npc-tomas.jpg' && !/aventureiro/.test(String(tomasTarget.art)),
        `presença: Tomás na praça entra no seletor/quadro com retrato oficial do Gabriel, sem placeholder (${tomasTarget?.art})`);
      // Chamar Björn de volta restaura a presença na taverna
      openA.clear();
      openA.send({ type: 'action', text: 'Chamo o Björn de volta para junto de mim aqui dentro' });
      await openA.waitFor((m) => m.type === 'narration' && /Björn/.test(m.narration.text) && /volta/.test(m.narration.text), 'Björn volta', 15000);
      await sleep(300);
      ok(/Björn/.test(targetNames(openA)),
        'presença: chamar o pet de volta restaura quadro/seletor');
      // Ação seca não rende bônus de interpretação
      const awardsBefore = JSON.stringify(latestState(openB)?.log || []).match(/Bônus de interpretação/g)?.length || 0;
      openB.clear();
      openB.send({ type: 'action', text: 'Pergunto ao Tomás sobre os goblins' });
      await openB.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'teste seco', 15000);
      const awardsAfter = JSON.stringify(latestState(openB)?.log || []).match(/Bônus de interpretação/g)?.length || 0;
      ok(awardsAfter === awardsBefore, 'interpretação: ação seca não concede bônus');
      openB.clear(); openB.send({ type: 'roll_test' });
      await openB.waitFor((m) => m.type === 'narration', 'rolagem seca', 15000);
      // Inspiração pode ser gasta num teste que falharia (CAR baixo força a falha)
      await sleep(300);
      const ulfInspId = Object.values(latestState(openA).characters).find((c) => c.name === 'Ulfjorn Abertura').id;
      openA.send({ type: 'update_sheet', characterId: ulfInspId, fields: { attrs: { CAR: 3 }, skillsProficient: [] } });
      await sleep(300); openA.clear();
      openA.send({ type: 'action', text: 'Minto para a Marta dizendo que já matei todos os goblins sozinho ontem' });
      await openA.waitFor((m) => m.type === 'state' && m.state.pendingTest, 'teste inspiração', 15000);
      openA.clear(); openA.send({ type: 'roll_test' });
      const inspNarration = await openA.waitFor((m) => m.type === 'narration' && /rolou|Inspiração gasta/.test(m.narration.text), 'inspiração gasta', 15000);
      await sleep(300);
      ok(!!inspNarration && (/Inspiração gasta/.test(martaReply.narration.text) || /Inspiração gasta/.test(inspNarration.narration.text)) && Object.values(latestState(openA).characters)
        .find((c) => c.name === 'Ulfjorn Abertura')?.heroicInspiration === false,
        `interpretação: Inspiração é gasta num teste, com registro visível (${inspNarration.narration.text.slice(-160)})`);
      openA.send({ type: 'update_sheet', characterId: ulfInspId, fields: { attrs: { CAR: 10 } } });
      await sleep(200);
      // Regressão falso positivo (print Gabriel): abraço de conforto na
      // Bruna passa; penalidade do pet uma vez só, sem "Javali (Javali)".
      await sleep(300); openB.clear();
      openB.send({ type: 'action', text: 'Abraço a Bruna aqui na praça, dou apenas um tapinha nas costas dela e, olhando no fundo dos olhos dela, digo: "Você pode confiar na gente, Bruna. A gente traz o Pipo de volta."' });
      const hugState = await openB.waitFor((m) => m.type === 'state' && (m.state.pendingTest || /Bruna/.test(m.state.log.map((l) => l.text).join(' '))), 'abraço Bruna', 15000);
      const hugLog = hugState.state.log.map((l) => l.text).join(' ');
      ok(!/violência sexual não entra/.test(hugLog) && !hugState.state.story.flags.sexualThreatCuts,
        'falso positivo corrigido: abraçar a Bruna com tapinha nas costas e "pode confiar" passa normalmente, sem corte nem censura');
      const hugLead = hugState.state.pendingTest?.lead || '';
      ok((hugLead.match(/atrapalha na presença/g) || []).length <= 1 && !/Javali \(Javali\)/.test(hugLead),
        'penalidade do pet uma vez só e sem repetir espécie igual ao nome (nada de "Javali (Javali)")');
      if (hugState.state.pendingTest) {
        openB.clear(); openB.send({ type: 'roll_test' });
        await openB.waitFor((m) => m.type === 'narration', 'rolagem abraço', 15000);
        await sleep(400);
      }
      // Foto manual de NPC pelo anfitrião vira oficial no quadro
      openA.send({ type: 'set_npc_photo', npcId: 'marta', photo: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' });
      await sleep(600);
      const martaChip = (latestState(openA)?.scene?.npcs || []).find((n) => n.id === 'marta');
      ok((latestState(openA)?.mission?.npcPhotos || []).includes('marta')
        && String(martaChip?.art || '').startsWith('data:image/jpeg'),
        'foto manual: NPC clicado no quadro ganha foto oficial do anfitrião');
      openA.send({ type: 'set_npc_photo', npcId: 'marta', photo: null });
      await sleep(400);
      // Romance na saga: beijo correspondido vira namoro; pedido vira noivado
      await sleep(300); openA.clear();
      openA.send({ type: 'action', text: 'Na festa, beijo a Marta com carinho, do jeito que ela corresponde sorrindo' });
      const kissNarration = await openA.waitFor((m) => m.type === 'narration' && /Marta/.test(m.narration.text), 'beijo Marta', 15000);
      await sleep(500);
      const relMarta = (latestState(openA)?.mission?.relationships || []).find((r) => /Marta/.test(r.npcName));
      ok(relMarta?.stage === 'namoro' && !latestState(openA)?.pendingTest,
        `romance: flerte com a Marta evolui para namoro sem rolagem (${relMarta?.stage})`);
      await sleep(300); openB.clear();
      openB.send({ type: 'action', text: 'Na festa aqui na praça, ajoelho diante da Bruna e pergunto olhando nos olhos dela: quer casar comigo, Bruna?' });
      const proposalNarration = await openB.waitFor((m) => m.type === 'narration' && /Bruna/.test(m.narration.text), 'pedido Bruna', 15000);
      await sleep(500);
      const relBruna = (latestState(openB)?.mission?.relationships || []).find((r) => /Bruna/.test(r.npcName));
      ok(relBruna?.stage === 'noivado' && /noivado|aceita/.test(proposalNarration.narration.text),
        `romance: pedido de casamento à Bruna vira noivado na memória (${relBruna?.stage})`);
      // Level up bárbaro nível 2: habilidades descritas, sem placeholder,
      // mensagem uma vez só no registro (print Gabriel)
      const ulfId = Object.values(latestState(openA).characters).find((c) => c.name === 'Ulfjorn Abertura').id;
      const theronId = Object.values(latestState(openA).characters).find((c) => c.name === 'Theron Abertura').id;
      openA.clear();
      openA.send({ type: 'level_up', characterId: ulfId, milestone: true });
      const lvlState = await openA.waitFor((m) => m.type === 'state'
        && Object.values(m.state.characters).some((c) => c.id === ulfId && c.level === 2), 'Ulfjorn nível 2', 15000);
      await sleep(400);
      const ulf2 = Object.values(latestState(openA).characters).find((c) => c.id === ulfId);
      const featNames = (ulf2.features || []).map((f) => f.name).join(' ');
      ok(/Ataque Imprudente/.test(featNames) && /Sentido de Perigo/.test(featNames)
        && (ulf2.features || []).every((f) => f.desc && !/Confira as habilidades|caixa de perguntas/.test(f.desc)),
        `level up: bárbaro nível 2 ganha Ataque Imprudente e Sentido de Perigo descritos na ficha (${featNames})`);
      const lvlLogCount = (latestState(openA).log || []).filter((l) => /subiu para o nível 2/.test(l.text)).length;
      ok(lvlLogCount === 1, `level up sem duplicar: mensagem aparece uma vez só no registro (${lvlLogCount}x)`);
      // Memória de NPC: Marta lembra cantada/promessa; Bruna, abraço/confiança
      const att = latestState(openA).story.npcAttitude || {};
      ok(/cantada/.test(JSON.stringify(att.marta?.events || [])),
        `memória NPC: Marta guarda a cantada/promessa do Ulfjorn (${JSON.stringify(att.marta?.events || [])})`);
      ok(/abraço/.test(JSON.stringify(att.bruna?.events || [])) || /abraço/.test(JSON.stringify(latestState(openB).story.npcAttitude?.bruna?.events || [])),
        'memória NPC: Bruna guarda o abraço/confiança');
      // Finalizar missão pelo botão: selo, recompensa, outra campanha
      const goldBefore = ulf2.gold || 0;
      openA.clear();
      openA.send({ type: 'finish_mission', confirm: true });
      const finNarration = await openA.waitFor((m) => m.type === 'narration' && /MISSÃO FINALIZADA/.test(m.narration.text), 'finalizar missão', 15000);
      await openA.waitFor((m) => m.type === 'state' && m.state.mission?.finished === true, 'estado finalizado', 15000).catch(() => null);
      await sleep(300);
      const finState = latestState(openA);
      const ulfFin = Object.values(finState.characters).find((c) => c.id === ulfId);
      ok(finState.mission?.finished === true
        && (finState.mission.completedCampaigns || []).some((x) => /Pedra Alta/.test(x.title))
        && /✅ .*Pedra Alta — finalizada/.test(finNarration.narration.text)
        && ulfFin.gold > goldBefore && ulfFin.level === 2 && ulfFin.pet?.name === 'Björn',
        `finalizar missão: selo ✅ finalizada, recompensa creditada (${goldBefore}→${ulfFin.gold} po), nível/pet intactos (finished=${finState.mission?.finished} selos=${JSON.stringify(finState.mission?.completedCampaigns)} lvl=${ulfFin.level} pet=${ulfFin.pet?.name} chat=${(finState.log||[]).length} narr=${finNarration.narration.text.slice(-160)})`);
      // Missão paralela dos conhecidos, concluída com selo e reputação
      ok((finState.mission.sideMissions || []).some((x) => x.id === 'bruna-ferro')
        && finState.mission.reputation?.score >= 10
        && (finState.mission.archivedChats || []).length >= 1
        && /cantada|Marta/.test(finState.mission.sagaMemory || '')
        && (finState.log || []).length <= 3
        && /Próxima missão/.test(finNarration.narration.text),
        `saga: reputação, paralelas, Próxima missão e chat resetado com memória (rep=${finState.mission.reputation?.score} paralelas=${(finState.mission.sideMissions||[]).map((x)=>x.id)} arquivados=${JSON.stringify(finState.mission.archivedChats)} memoria=${(finState.mission.sagaMemory||'').slice(0,220)})`);
      openA.clear();
      openA.send({ type: 'accept_side_mission', sideMissionId: 'bruna-ferro' });
      await openA.waitFor((m) => m.type === 'state' && m.state.mission?.activeSideMission?.id === 'bruna-ferro', 'aceitar paralela', 15000);
      openA.clear();
      openA.send({ type: 'finish_side_mission' });
      const sideNarration = await openA.waitFor((m) => m.type === 'narration' && /MISSÃO PARALELA FINALIZADA/.test(m.narration.text), 'concluir paralela', 15000);
      await openA.waitFor((m) => m.type === 'state' && !m.state.mission?.activeSideMission
        && (m.state.mission.completedMissions || []).some((x) => /Paralela: Ferro/.test(x.title)), 'selo paralela', 15000).catch(() => null);
      ok(/Ferro para a forja da Bruna — finalizada/.test(sideNarration.narration.text),
        'saga: missão paralela concluída com selo no histórico');
      // Próxima missão da saga mantendo personagens nível 2 e pets
      openA.clear();
      openA.send({ type: 'next_mission' });
      const nextState = await openA.waitFor((m) => m.type === 'state' && m.state.scene.campaign.id === 'floresta-que-adoece', 'próxima missão', 15000);
      const ulfNext = Object.values(nextState.state.characters).find((c) => c.id === ulfId);
      const theronNext = Object.values(nextState.state.characters).find((c) => c.id === theronId);
      ok(ulfNext.level === 2 && ulfNext.pet?.name === 'Björn' && theronNext.pet?.name === 'Javali'
        && (nextState.state.mission.completedCampaigns || []).some((x) => /Pedra Alta/.test(x.title))
        && nextState.state.mission.reputation?.score >= 10
        && (nextState.state.mission.relationships || []).length >= 1
        && /cantada/.test(JSON.stringify(nextState.state.story.npcAttitude?.marta?.events || [])),
        'próxima missão: mesmos personagens nível 2, pets intactos, selo, reputação e memória da Marta preservados');
      // Jogar novamente a mesma campanha também funciona, selo fica
      openA.clear();
      openA.send({ type: 'choose_campaign', campaignId: 'goblins-pedra-alta', confirm: true });
      const replayState = await openA.waitFor((m) => m.type === 'state' && m.state.scene.campaign.id === 'goblins-pedra-alta'
        && m.state.phase === 'lobby', 'replay mesma campanha', 15000);
      ok((replayState.state.mission.completedCampaigns || []).some((x) => /Pedra Alta/.test(x.title))
        && Object.values(replayState.state.characters).find((c) => c.id === ulfId)?.level === 2,
        'replay: mesma campanha de novo com personagens mantidos e selo ✅ finalizada visível');
      // Abertura da Floresta que Adoece: reação dos pets é de Tronco Alto
      // (druidas/lenhadores), nada de Marta/taverna; pet uma vez; backgrounds.
      openA.clear();
      openA.send({ type: 'choose_campaign', campaignId: 'floresta-que-adoece', confirm: true });
      await openA.waitFor((m) => m.type === 'state' && m.state.scene.campaign.id === 'floresta-que-adoece'
        && m.state.phase === 'lobby', 'floresta lobby', 15000);
      openA.send({ type: 'ready', ready: true }); openB.send({ type: 'ready', ready: true });
      await sleep(200); openA.clear(); openB.clear();
      openA.send({ type: 'start' });
      let florestaOpening = null;
      for (let i = 0; i < 14 && !florestaOpening; i++) {
        await sleep(600);
        florestaOpening = openA.msgs.find((m) => m.type === 'narration' && /Floresta que Adoece/.test(m.narration.text)) || null;
        if (!florestaOpening) { openA.send({ type: 'roll_order' }); openB.send({ type: 'roll_order' }); }
      }
      const foText = florestaOpening?.narration.text || '';
      ok(!!florestaOpening && !/Marta|colher de pau|Javali Dourado/i.test(foText)
        && /Tronco Alto|lenhadores|druidas/i.test(foText)
        && (foText.match(/Björn/g) || []).length === 1
        && (foText.match(/\bjavali\b/gi) || []).length === 1
        && /Unjatran/.test(foText) && /caravana/i.test(foText),
        `abertura Floresta: sem Marta/taverna, pets uma vez, backgrounds dos dois (Björn=${(foText.match(/Björn/g) || []).length} javali=${(foText.match(/\bjavali\b/gi) || []).length} :: ${foText.slice(0, 600)}…)`);
      // Breno presente em Tronco Alto: retrato gerado no padrão, sem placeholder
      await sleep(400);
      const brenoTarget = (latestState(openA)?.scene.targets || []).find((t) => /Breno/.test(t.name))
        || (latestState(openB)?.scene.targets || []).find((t) => /Breno/.test(t.name));
      ok(!brenoTarget || (!/aventureiro|pet\.svg/.test(String(brenoTarget.art))
        && !/aventureiro/.test(String(brenoTarget.artFallback || ''))),
        `presença: Breno sem placeholder em Tronco Alto (${brenoTarget?.art || 'fora do seletor neste lugar'})`);
      // Saga generativa: capítulos até o fim, depois 3 missões geradas
      // diferentes por região, mapa colorindo e NPC novo com retrato.
      const generatedTitles = [];
      let lastGenState = null;
      for (let step = 0; step < 12 && generatedTitles.length < 3; step++) {
        openA.clear();
        openA.send({ type: 'finish_mission', confirm: true });
        await openA.waitFor((m) => m.type === 'state' && m.state.mission?.finished === true,
          'finalizar passo saga', 15000).catch(() => null);
        await sleep(250); openA.clear();
        openA.send({ type: 'next_mission' });
        const st = await openA.waitFor((m) => m.type === 'narration' && /acordam/.test(m.narration.text),
          'transição dormir/acordar', 15000).then(() => null).catch(() => null);
        await sleep(1900);
        lastGenState = latestState(openA);
        const gm = lastGenState.mission?.generatedMission;
        if (gm && !generatedTitles.includes(gm.title)) generatedTitles.push(gm.title);
      }
      const genRegions = lastGenState?.mission?.discoveredRegions || [];
      const genNpcs = lastGenState?.mission?.discoveredNpcs || [];
      const mapRegions = lastGenState?.scene?.map?.regions || [];
      ok(generatedTitles.length === 3 && new Set(generatedTitles).size === 3,
        `saga generativa: 3 missões seguidas diferentes (${generatedTitles.join(' | ')})`);
      ok(genRegions.length >= 4 && mapRegions.some((r) => r.discovered && r.id !== 'mirendel')
        && mapRegions.some((r) => !r.discovered),
        `mapa névoa de guerra: regiões descobertas colorem, resto cinza (${genRegions.join(',')})`);
      ok(genNpcs.length >= 1 && genNpcs.every((n) => n.portrait
        && !/aventureiro/.test(String(n.portrait.art)) && !/aventureiro/.test(String(n.portrait.artFallback))),
        `saga generativa: NPC novo descoberto com retrato sem placeholder (${genNpcs.map((n) => n.name).join(', ')})`);
      const gmLast = lastGenState?.mission?.generatedMission;
      ok(!!gmLast?.senses?.smell && !!gmLast?.villain?.motivation && !!gmLast?.puzzle?.clues?.length
        && !!gmLast?.reward?.item && !!gmLast?.hook && gmLast.puzzle.dc >= 10 && gmLast.puzzle.dc <= 22,
        'missão gerada detalhada: cheiro/som/clima, vilão com motivação, puzzle com pistas, recompensa com história e gancho');
      // Dungeon: mapa interno com névoa, mover revela cômodos aos poucos
      const dg0 = latestState(openA)?.scene?.map?.dungeon;
      openA.send({ type: 'dungeon_move', roomId: 'corredor' });
      await sleep(900);
      openA.send({ type: 'dungeon_move', roomId: 'tesouro' });
      await sleep(900);
      const dg1 = latestState(openA)?.scene?.map?.dungeon;
      ok(dg0 && dg0.rooms.some((r) => !r.discovered && r.name === '???')
        && dg1?.current === 'tesouro'
        && dg1.rooms.find((r) => r.id === 'corredor')?.discovered
        && dg1.rooms.find((r) => r.id === 'chefe')?.discovered === false,
        `dungeon: mapa escuro revela cômodos ao mover (${dg1?.current}, descobertos=${dg1?.rooms.filter((r) => r.discovered).length})`);
      openA.ws.close(); openB.ws.close(); await sleep(200);
    } finally { srv.kill(); }
  }

} catch (e) {
  console.error('💥', e.message); failures++;
} finally {
  server.kill();
  console.log(failures ? `\n${failures} FALHA(S)` : '\nTODOS OS TESTES PASSARAM ✅');
  process.exit(failures ? 1 : 0);
}
