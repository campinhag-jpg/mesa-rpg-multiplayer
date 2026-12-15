# Mesa de RPG — Multiplayer de verdade 🎲🎙️

Mesa de RPG online para você e seus amigos jogarem **juntos, ao mesmo tempo**, cada um no seu celular ou computador:

- **Sala com código de convite** — você cria, manda o link + código, os amigos entram.
- **Tela de entrada (login)** — nome do jogador + escolher personagem (Daichi, Destruidor de Éons, Vayl) ou adicionar personagem novo com ficha completa e foto.
- **Sala de espera** — botão “Estou pronto”; quando todos estão prontos, o anfitrião começa e a **narração toca sincronizada para todos ao mesmo tempo**.
- **Cada um joga só o seu personagem** — o servidor bloqueia ação fora do turno.
- **Mestre que contextualiza**, pede o teste explicado (perícia, bônus da ficha, número necessário) e **você rola o dado animado** (d4 até d100), com resultado igual na tela de todo mundo.
- **Combate guiado** com iniciativa, PV sincronizado e turnos de monstros totalmente descritos.
- **Pausar / continuar narração, reiniciar narração e reiniciar mesa** (só o anfitrião, sincronizado para todos).
- Layout azul-marinho/dourado com as 5 abas: Campanha, Personagens, Combate, Dados e Level Up. Campanha pensada do nível 1 ao 10.

## A voz do Mestre

- **Microsoft Azure Speech (a voz do Mestre, grátis)** — voz neural em pt-BR (**Antônio** ou **Francisca**), gerada **no servidor** e sincronizada para todos ouvirem ao mesmo tempo. Confirmado funcionando na mesa principal. Precisa só da chave do recurso Speech nas variáveis de ambiente (passo a passo abaixo).
- **Sem nenhuma chave** — a mesa usa a **voz natural do aparelho** de cada jogador, automaticamente. Ninguém fica sem narração. Se a voz do servidor falhar, a do aparelho assume sozinha e a tela mostra o motivo exato.

> ⚠️ **Nunca cole sua chave** na página da mesa, no código, no chat ou em print. Chave é senha: quem tiver, gasta sua cota. Ela vai **só** na variável de ambiente da hospedagem.

### Criar a voz grátis no Azure

1. Crie a conta gratuita em **azure.microsoft.com/free** e entre no **[portal do Azure](https://portal.azure.com)**.
2. Clique em **Criar um recurso**, busque **Speech** (Fala) e clique em **Criar**.
3. Preencha: **Grupo de recursos** novo (ex.: `mesa-rpg`), **Nome** (ex.: `mesa-rpg-voz`) e **Nível de preços: Free F0** — esse é o grátis, com cota mensal de caracteres.
4. **Região:** tente Brazil South; **se lá só aparecer a faixa Standard, troque a região para East US 2**, onde o Free F0 aparece. (Foi assim que funcionou: recurso grátis em East US 2.)
5. Clique em **Revisar + criar** → **Criar** e espere terminar. Depois **Ir para o recurso** → **Chaves e ponto de extremidade** e copie a **Chave 1** e a **região** (ex.: `eastus2`).
6. Cole **só nas variáveis de ambiente da hospedagem** (abaixo), sem passar por nenhum chat:
   - `AZURE_SPEECH_KEY` = a Chave 1
   - `AZURE_SPEECH_REGION` = `eastus2` (a região do seu recurso)
   - `AZURE_SPEECH_VOICE` = `pt-BR-AntonioNeural` (ou `pt-BR-FranciscaNeural`, se preferir a Francisca)
7. Salve, reinicie o serviço e, na mesa, toque em **“Testar a voz do servidor”** no cartão do anfitrião. Se falhar, a mensagem diz o motivo exato (chave, região ou cota).

Na mesa, o anfitrião vê um cartão “Configuração do anfitrião” com o status da voz Azure, o link do portal e o botão de testar a voz do servidor.

## Publicar de graça no Render (recomendado)

Você não precisa entender de programação. São cliques:

1. Crie uma conta gratuita em **render.com** (pode entrar com Google/GitHub).
2. Coloque esta pasta num repositório do GitHub (ou peça ajuda para isso) — o Render publica a partir dele.
3. No Render: **New → Web Service** → escolha o repositório.
4. Configurações: **Runtime: Node** · **Build Command:** `echo ok` · **Start Command:** `node server.js` · **Plan: Free**.
5. Em **Environment**, adicione as variáveis:
   - `AZURE_SPEECH_KEY` = a Chave 1 do seu recurso Speech no Azure (voz do Mestre, grátis no Free F0)
   - `AZURE_SPEECH_REGION` = `eastus2` (ou a região do seu recurso)
   - `AZURE_SPEECH_VOICE` = `pt-BR-AntonioNeural` (ou `pt-BR-FranciscaNeural`)
   - `LLM_API_KEY` = chave de um modelo de linguagem (opcional, para o Mestre improvisar; sem ela, o Mestre roteirizado já funciona)
6. Clique em **Create Web Service** e espere o deploy terminar. Você recebe um link tipo `https://mesa-rpg-multiplayer.onrender.com`.
7. Abra o link, crie a sala como anfitrião, toque em **Copiar convite** e mande para os amigos. Pronto: cada um entra com nome + personagem, marca “Estou pronto” e você começa a narração para todos.

Também há `Dockerfile` e `fly.toml` prontos, caso prefira Fly.io ou outro serviço que aceite Docker. A porta vem da variável `PORT`, como as hospedagens esperam.

### Custos e limites honestos

- **Render grátis:** o serviço “dorme” após um tempo sem uso — o primeiro acesso do dia pode demorar ~1 minuto para acordar. Confira as condições atuais no site, pois planos mudam.
- **Dados da sala** ficam num arquivo JSON no servidor. Em hospedagem gratuita, esse arquivo pode ser apagado quando o serviço reinicia/atualiza — ou seja, a sala pode precisar ser recriada. Para campanha longa com salvamento garantido, o próximo passo é um banco de dados (ex.: Postgres gratuito) ou disco persistente pago.
- **Azure Speech:** o nível **Free F0** tem cota mensal gratuita de caracteres — confira as condições atuais no portal, pois planos mudam. Se a cota acabar ou a chave falhar, a voz do aparelho assume sozinha e a tela mostra o motivo.
- **Mestre IA (LLM):** opcional e pago por uso conforme o provedor. Sem chave, o Mestre roteirizado narra cenas, testes e combate normalmente — só improvisa menos.

## Rodar no seu computador (para testar)

Precisa do Node.js 20 ou mais novo. Não há dependências para instalar.

```bash
node server.js        # abre em http://localhost:3000
npm test              # teste automático com 2 clientes simulados na mesma sala
```

O teste sobe o servidor, simula dois jogadores entrando na mesma sala, prontos, narração sincronizada, turno bloqueado para quem não é dono, dado sincronizado, pausa/reinício e combate — e confere tudo. Ele também sobe um segundo servidor com uma **chave Azure falsa** e verifica que a rota de teste de voz (`POST /api/voice/test`, só para o anfitrião) devolve o **erro específico** do Azure, sem derrubar a mesa.

## Como funciona por dentro (resumo)

- `server.js` — servidor Node **sem dependências**: entrega a página e mantém todos sincronizados por WebSocket. É ele quem valida turnos, rola os dados oficiais, guarda PV/iniciativa e dispara a narração com horário de início igual para todos. A voz é gerada nele — **só Azure Speech** (`AZURE_SPEECH_KEY`/`AZURE_SPEECH_REGION`/`AZURE_SPEECH_VOICE`), com a voz natural do aparelho de reserva — e as chaves vivem **só** nas variáveis de ambiente dele.
- `public/` — a página da mesa (login, sala de espera, abas, dados animados, voz). Nenhuma chave fica aqui.
- `test/e2e.mjs` — o teste automático descrito acima.
- Regras: motor determinístico no servidor (dados, CA, PV, iniciativa). O modelo de linguagem, quando configurado, só narra — quem decide número é o dado.
