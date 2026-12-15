// Teste de verdade: sobe o servidor e simula 2 clientes na mesma sala.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 3217;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-test-'));
const server = spawn('node', ['server.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, STEP_MS: '60', AZURE_SPEECH_KEY: '' },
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
  waitFor(pred, label, timeout = 8000) {
    const found = this.msgs.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${this.name}: timeout esperando ${label}`)), timeout);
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

  const gabriel = new Client('Gabriel'), leo = new Client('Leo');
  await gabriel.connect(); await leo.connect();

  gabriel.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi' });
  const joined = await gabriel.waitFor((m) => m.type === 'joined', 'criar sala');
  ok(!!joined.code && joined.isHost, `anfitrião criou sala ${joined.code}`);

  leo.send({ type: 'join_room', code: joined.code, playerName: 'Leo', characterId: 'vayl' });
  await leo.waitFor((m) => m.type === 'joined', 'entrar na sala');
  const st = await gabriel.waitFor((m) => m.type === 'state' && Object.keys(m.state.players).length === 2, '2 jogadores na sala');
  ok(true, 'dois jogadores na mesma sala (login + personagem)');

  // Personagem já ocupado é recusado
  const intruso = new Client('Intruso'); await intruso.connect();
  intruso.send({ type: 'join_room', code: joined.code, playerName: 'Intruso', characterId: 'daichi' });
  const ocupado = await intruso.waitFor((m) => m.type === 'error', 'personagem ocupado');
  ok(/já está sendo jogado/.test(ocupado.text), 'personagem ocupado recusado');
  intruso.ws.close();

  // Começar sem todos prontos é recusado
  gabriel.clear();
  gabriel.send({ type: 'start' });
  const semPronto = await gabriel.waitFor((m) => m.type === 'error', 'start sem prontos');
  ok(/Estou pronto/.test(semPronto.text), 'não começa sem todos prontos');

  gabriel.send({ type: 'ready', ready: true });
  leo.send({ type: 'ready', ready: true });
  await sleep(200);
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'start' });
  const [n1, n2] = await Promise.all([
    gabriel.waitFor((m) => m.type === 'narration', 'narração Gabriel'),
    leo.waitFor((m) => m.type === 'narration', 'narração Leo'),
  ]);
  ok(n1.narration.id === n2.narration.id && n1.narration.startedAt === n2.narration.startedAt,
    'narração sincronizada: mesmo id e mesmo horário de início para todos');

  // Turno bloqueado para não-dono (vez do Daichi/Gabriel)
  leo.clear();
  leo.send({ type: 'action', text: 'Vayl ataca a porta' });
  const bloqueio = await leo.waitFor((m) => m.type === 'error', 'bloqueio de turno');
  ok(/Aguarde|turno/.test(bloqueio.text), 'ação fora do turno bloqueada pelo servidor');

  // Dono age -> Mestre pede teste explicado -> rola -> dado sincronizado
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'action', text: 'Daichi investiga as pegadas ao redor da torre' });
  const pedido = await gabriel.waitFor((m) => m.type === 'narration' && /teste de/.test(m.narration.text), 'teste pedido');
  ok(/[Pp]recisa de \d+/.test(pedido.narration.text), 'Mestre contextualiza e pede teste explicado');
  leo.clear();
  leo.send({ type: 'roll_test' });
  const dadoAlheio = await leo.waitFor((m) => m.type === 'error', 'dado alheio');
  ok(/Só quem está agindo/.test(dadoAlheio.text), 'só quem age rola o dado');
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'roll_test' });
  const [d1, d2] = await Promise.all([
    gabriel.waitFor((m) => m.type === 'dice', 'dado Gabriel'),
    leo.waitFor((m) => m.type === 'dice', 'dado Leo'),
  ]);
  ok(d1.dice.result === d2.dice.result && d1.dice.sides === 20, `d20 sincronizado (resultado ${d1.dice.result} para todos)`);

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

  // Combate: iniciativa, ataque só do dono, turno de monstro descrito
  gabriel.clear(); leo.clear();
  gabriel.send({ type: 'start_combat' });
  const combate = await gabriel.waitFor((m) => m.type === 'state' && m.state.combat, 'combate iniciado');
  ok(combate.state.combat.monsters.length >= 2 && combate.state.combat.order.length >= 4, 'combate com iniciativa e monstros');
  // Espera a vez de um jogador (monstros agem descritos sozinhos)
  let estado = combate.state, guard = 0;
  while (estado.combat && estado.combat.order[estado.combat.idx].kind !== 'player' && guard++ < 40) {
    await sleep(250);
    const last = [...gabriel.msgs].reverse().find((m) => m.type === 'state');
    if (last) estado = last.state;
  }
  const narrMonster = gabriel.msgs.some((m) => m.type === 'narration' && /Turno de Lobo/.test(m.narration.text));
  ok(narrMonster || estado.combat.order[0].kind === 'player', 'turno de monstro descrito (ou jogador venceu a iniciativa)');
  if (estado.combat) {
    const entry = estado.combat.order[estado.combat.idx];
    const dono = entry.charId === 'daichi' ? gabriel : leo;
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

  // Persistência: arquivo da sala existe
  await sleep(700); ok(fs.existsSync(path.join(dataDir, 'rooms.json')), 'sala persistida em arquivo JSON');

  gabriel.ws.close(); leo.ws.close();

  // Rota Azure com chave falsa: erro específico, sem derrubar a mesa
  const AZ_PORT = 3218;
  const azDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesa-azure-test-'));
  const azServer = spawn('node', ['server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, PORT: String(AZ_PORT), DATA_DIR: azDataDir, STEP_MS: '60',
      AZURE_SPEECH_KEY: 'chave-falsa-de-teste', AZURE_SPEECH_REGION: 'eastus2',
      AZURE_SPEECH_VOICE: 'pt-BR-AntonioNeural' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let health = null;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`http://localhost:${AZ_PORT}/health`); if (r.ok) { health = await r.json(); break; } } catch {}
      await sleep(150);
    }
    ok(health?.azure === true && health.azureVoice === 'pt-BR-AntonioNeural' && health.azureRegion === 'eastus2',
      'Azure configurado como voz padrão (Antônio, eastus2) no /health');

    const host = new Client('Anfitrião Azure', AZ_PORT); await host.connect();
    host.send({ type: 'create_room', playerName: 'Gabriel', characterId: 'daichi' });
    const azJoined = await host.waitFor((m) => m.type === 'joined', 'sala Azure');
    const azState = await host.waitFor((m) => m.type === 'state', 'estado Azure');
    ok(azState.state.voice.azure === true && azState.state.voice.provider === 'azure',
      'estado da sala anuncia Azure como provedor de voz');

    // Sem token de anfitrião, a rota recusa (ninguém gasta a cota de fora)
    const semToken = await fetch(`http://localhost:${AZ_PORT}/api/voice/test`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: azJoined.code, token: 'errado' }) });
    ok(semToken.status === 403, 'teste de voz recusado sem token do anfitrião');

    const testRes = await fetch(`http://localhost:${AZ_PORT}/api/voice/test`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: azJoined.code, token: azJoined.token }) });
    const testJson = await testRes.json();
    ok(testJson.ok === false && testJson.provider === 'azure' && /Azure Speech/.test(testJson.error || '')
      && /(401|403|chave recusada|não respondeu|região)/.test(testJson.error || ''),
      `chave Azure falsa retorna erro específico: ${testJson.error}`);
    host.ws.close();
  } finally { azServer.kill(); }
} catch (e) {
  console.error('💥', e.message); failures++;
} finally {
  server.kill();
  console.log(failures ? `\n${failures} FALHA(S)` : '\nTODOS OS TESTES PASSARAM ✅');
  process.exit(failures ? 1 : 0);
}
