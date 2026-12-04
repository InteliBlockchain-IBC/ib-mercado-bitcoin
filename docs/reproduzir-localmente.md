# Reproduzir localmente

Guia passo a passo para rodar o MB Wallet Bridge do zero em outra máquina, nos dois modos:

- **Modo simulado:** sem nenhuma conta externa. Leva cerca de 5 minutos.
- **PoC Sepolia (modo `privy`):** transferências reais de Mock USDC na testnet, com account abstraction (ERC-4337). Leva cerca de 30 minutos na primeira vez.

> Testnet apenas. Nada aqui usa ativos reais, e o projeto não é um produto oficial do Mercado Bitcoin.

---

## 1. Pré-requisitos

| Ferramenta | Versão | Para quê |
|---|---|---|
| [Node.js](https://nodejs.org) | **24 ou superior** | App, testes e scripts (usa o SQLite nativo do Node) |
| npm | o que acompanha o Node | Dependências |
| Git | qualquer recente | Clonar o repositório |
| [Foundry](https://book.getfoundry.sh) (`forge`, `cast`) | 1.x | Só para a PoC: compilar e implantar o Mock USDC |
| Bash | Linux/macOS, ou **WSL** no Windows | Só para o script de deploy |

**No Windows**, instale o Foundry **dentro do WSL (Ubuntu)**. O Smart App Control do Windows 11 costuma bloquear o `foundryup.exe` nativo ("Uma política de Controle de Aplicativo bloqueou este arquivo"). No WSL:

```bash
curl -L https://foundry.paradigm.xyz | bash
source ~/.bashrc      # ou abra um terminal novo
foundryup
forge --version
```

O script de deploy já procura o Foundry em `~/.foundry/bin`, mesmo que essa pasta não esteja no `PATH`.

---

## 2. Modo simulado (sem contas externas)

```bash
git clone https://github.com/m4rcusml/ib-mercado-bitcoin.git
cd ib-mercado-bitcoin
npm ci
mkdir -p -m 700 "$HOME/.local/share/mb-wallet-bridge-demo"
export MB_RESERVATION_SIGNING_KEY_PATH="$HOME/.local/share/mb-wallet-bridge-demo/issuer.private.pem"
export MB_RESERVATION_VERIFY_KEY_PATH="$HOME/.local/share/mb-wallet-bridge-demo/issuer.public.pem"
npm run reservation:key -- create --private "$MB_RESERVATION_SIGNING_KEY_PATH" --public "$MB_RESERVATION_VERIFY_KEY_PATH"
npm run reservation:key -- bind --database data/bridge.sqlite --public "$MB_RESERVATION_VERIFY_KEY_PATH" --mode simulated
npm run dev
```

Abra <http://127.0.0.1:3000>, informe qualquer e-mail, peça o código e entre com o código mostrado na tela.

- O banco SQLite é criado em `data/bridge.sqlite` e persiste entre reinícios.
- As transferências não acessam redes externas. O emissor Ed25519 é local; mantenha os dois caminhos configurados nos próximos inícios, por ambiente ou `.env.local`. Sem eles, login e leitura funcionam, mas novas reservas são recusadas antes de mover saldo.
- Para resultados de falha e expiração, use o painel de laboratório.

### Windows com ZK na interface

Use PowerShell com Node.js 24+ x64 instalado no Windows. Dentro da pasta clonada:

```powershell
npm.cmd ci
$keyDir = Join-Path $env:LOCALAPPDATA "MBWalletBridgeDemo"
New-Item -ItemType Directory -Force -Path $keyDir | Out-Null
$env:MB_RESERVATION_SIGNING_KEY_PATH = Join-Path $keyDir "issuer.private.pem"
$env:MB_RESERVATION_VERIFY_KEY_PATH = Join-Path $keyDir "issuer.public.pem"
$env:WALLET_PROVIDER = "simulated"
$env:MB_DATABASE_PATH = Join-Path $PWD "data\bridge-windows-demo.sqlite"
npm.cmd run reservation:key -- create --private "$env:MB_RESERVATION_SIGNING_KEY_PATH" --public "$env:MB_RESERVATION_VERIFY_KEY_PATH"
npm.cmd run reservation:key -- bind --database "$env:MB_DATABASE_PATH" --public "$env:MB_RESERVATION_VERIFY_KEY_PATH" --mode simulated
npm.cmd run zk:reservation:prepare
npm.cmd run zk:reservation:setup
npm.cmd run dev
```

O par de chaves é criado uma vez. Nas próximas sessões, configure os mesmos caminhos e execute `npm.cmd run dev`; `create` recusa sobrescrita. Use uma pasta pessoal com ACL privada. Copie apenas `issuer.public.pem` para o avaliador.

No detalhe de uma transferência, o painel de comprovante permite registrar a referência esperada, gerar e baixar a prova privada da reserva. Entregue a referência e a chave pública antes do certificado por um canal confiado. O [README explica a verificação independente](../README.md#comprovante-privado-da-reserva). Não exige Nargo, Bash ou WSL; o preparo precisa de internet, enquanto a geração/verificação usam só parâmetros públicos locais validados.

O snapshot experimental da Visão geral continua disponível no simulado. Para prepará-lo também, execute `npm.cmd run zk:setup`; ele usa outro circuito e pode baixar parâmetros públicos na primeira execução.

O WSL citado nos pré-requisitos serve ao script opcional de deploy do contrato com Foundry, não à aplicação ou ao ZK. Não transporte `node_modules` do Linux para o Windows; use a instalação local acima.

Verificação:

```bash
npm test            # testes unitários e de integração com fakes (sem rede)
npm run typecheck
npm run build
npm run test:api    # com o servidor rodando: exercita a API HTTP de ponta a ponta
```

> No Windows, rode o `npm test` pelo **PowerShell** (`C:\...`). No Git Bash (`/c/...`), a diferença de maiúsculas na letra do drive faz o Vitest carregar duas vezes e falhar com "failed to find the current suite".

---

## 3. PoC Sepolia (modo `privy`)

### 3.1 Contas e chaves necessárias

Todas são gratuitas. Os segredos ficam **somente** no `.env` / `.env.local`, que o Git ignora. Nunca use o prefixo `NEXT_PUBLIC_` para segredos.

| Serviço | O que criar | Variável |
|---|---|---|
| [Alchemy](https://www.alchemy.com) | App na rede **Ethereum Sepolia** → copie a URL HTTPS `https://eth-sepolia.g.alchemy.com/v2/<key>` | `ALCHEMY_RPC_URL` |
| Segundo provedor RPC | Endpoint **Ethereum Sepolia HTTPS**, com origem distinta do RPC A | `CONFIRMATION_RPC_URL` |
| [Pimlico](https://dashboard.pimlico.io) | API key com **Bundler** habilitado. O paymaster não é usado; o aviso de "sponsorship" do painel não afeta a PoC | `PIMLICO_API_KEY` |
| [Privy](https://dashboard.privy.io) | App novo → App ID e App Secret. Em *Login methods*, ative **e-mail**; em *Embedded wallets*, ative **Ethereum**; em *Allowed origins*, adicione `http://127.0.0.1:3000` | `PRIVY_APP_ID`, `PRIVY_APP_SECRET` |
| Carteira da tesouraria | Uma carteira **nova, só para testes**: `cast wallet new` (WSL) ou uma conta nova no MetaMask | `TREASURY_ADDRESS`, `TREASURY_PRIVATE_KEY` |

A chave privada precisa estar no formato `0x` + 64 caracteres hexadecimais. O MetaMask exporta sem o `0x`; acrescente-o.

Escolha provedores operacionalmente independentes para A e confirmação. O validador exige HTTPS e origens normalizadas distintas: case, ponto final DNS, porta 443, credenciais e caminhos não distinguem origem; dois domínios do mesmo operador não demonstram independência. Ambos precisam suportar `safe` e consulta de bloco canônico por número. Conluio/erro comum permanece limite. URLs só no servidor.

### 3.2 Arquivo `.env`

Copie o modelo e preencha:

```bash
cp .env.example .env
```

```dotenv
WALLET_PROVIDER=privy
PRIVY_APP_ID=...
PRIVY_APP_SECRET=...
PIMLICO_API_KEY=pim_...
ALCHEMY_RPC_URL=https://eth-sepolia.g.alchemy.com/v2/...
CONFIRMATION_RPC_URL=https://sepolia.provedor-independente.example/rpc
TREASURY_ADDRESS=0x...
TREASURY_PRIVATE_KEY=0x...
MOCK_USDC_ADDRESS=            # preenchido no passo 3.4
```

Após preencher o token no passo 3.4, prepare o binding e o perfil abaixo antes de executar qualquer comando Privy.

### Ambiente e modo dos comandos

Configure `MB_RESERVATION_SIGNING_KEY_PATH` e `MB_RESERVATION_VERIFY_KEY_PATH` com o par local preservado. Com o servidor parado, escolha um SQLite absoluto e faça o binding:

```sh
export MB_DATABASE_PATH="/caminho/pessoal/bridge-sepolia.sqlite"
npm run reservation:key -- bind --database "$MB_DATABASE_PATH" --public "$MB_RESERVATION_VERIFY_KEY_PATH" --mode privy
export PROFILE="/caminho/pessoal/startup.json"
```

Crie uma única vez esse JSON privado fora do repositório, com permissões pessoais (`0600` em POSIX, ACL privada no Windows). Campos obrigatórios, sem extras: `schema` = `mbwb.poc.startup-profile.v1`; `mode` = `development` ou `production`; `databasePath` = caminho absoluto do SQLite vinculado; `ledgerId` = UUID minúsculo emitido pelo binding; `rpcUrl` e `confirmationRpcUrl` = os dois HTTPS de origens distintas; `tokenAddress` e `treasuryAddress` = endereços não zero. Use valores do lançamento autorizado, não reconstrua o arquivo de um `.env` alterado. Não publique, projete nem versione o perfil: URLs podem conter segredos. Credenciais Privy/Pimlico, chave da tesouraria e caminhos das chaves do emissor continuam no ambiente/cofre ou `.env.local`.

**Importação e preservação:** para um ledger Privy já vinculado, use exatamente o `databasePath` e a identidade do perfil retido; não faça novo binding para trocar a identidade existente. Se importar um SQLite legado sem binding, pare os processos que o abrem, preserve o original e copie para um destino absoluto explicitamente escolhido (incluindo eventuais `-wal`/`-shm`, com os processos parados). Execute `npm run reservation:key -- bind --database "/destino/absoluto/importado.sqlite" --public "$MB_RESERVATION_VERIFY_KEY_PATH" --mode privy` nesse destino, não num padrão em `data/`. Capture o `ledgerId` efetivamente retornado no JSON do comando e retenha um novo perfil privado com esse destino e essa identidade antes de preflight, diagnóstico, lançamento ou reconciliação. Não copie um `ledgerId` antigo para uma base recém-vinculada. Binding não autentica retroativamente o histórico; ambiguidade continua manual.

**Base intencionalmente nova:** preserve a base e o perfil anteriores. Escolha um SQLite absoluto ainda inexistente, faça o binding explícito e crie um **novo arquivo de perfil** com o novo `databasePath` e o `ledgerId` retornado. Retenha explicitamente os demais campos autorizados; só depois selecione esse novo caminho em `$PROFILE` para toda a sequência abaixo, inclusive reinícios e reconciliação. Não apague arquivos presumidos nem reutilize silenciosamente o perfil anterior. Para backup, pare todos os processos que abrem a base e preserve o arquivo indicado pelo perfil e seus eventuais `-wal`/`-shm`, junto do perfil correspondente, em armazenamento privado.

Na raiz do projeto, retenha o **mesmo caminho absoluto** para toda a linha do tempo:

```sh
npm run poc:profile -- --profile "$PROFILE" -- preflight
npm run poc:profile -- --profile "$PROFILE" -- diagnose
npm run poc:profile -- --profile "$PROFILE" -- dev
# Reiniciar desenvolvimento: repita dev acima, sem recapturar o perfil.
```

Produção exige perfil `mode=production`: use os mesmos `preflight` e `diagnose`, depois `npm run poc:profile -- --profile "$PROFILE" -- build` e `npm run poc:profile -- --profile "$PROFILE" -- start`. Para reiniciar, repita `start` com esse mesmo arquivo. Desenvolvimento exige `mode=development`. Não execute diagnóstico de rede sem autorização; preflight é offline. `dev`/`start` escutam somente em `127.0.0.1`; `PORT` opcional é preservado.

No PowerShell, defina `$PROFILE = "C:\Pasta pessoal\startup.json"` e use `npm.cmd run poc:profile -- --profile "$PROFILE" -- preflight`, depois `diagnose` e `dev` (ou `build` e `start` em produção). Caminhos com espaços e JSON CRLF são aceitos; o arquivo deve usar caminhos absolutos nativos da máquina.

No Windows, tanto `$PROFILE` quanto `databasePath` exigem caminho **fully qualified**, com drive explícito (`C:\Pasta pessoal\...`, também aceitando `C:/...`) ou UNC (`\\servidor\share\...`). `\demo\...`, `/demo/...` e `C:demo\...` dependem do drive/diretório atual e são rejeitados antes de abrir o seletor correspondente. POSIX continua aceitando seus caminhos absolutos nativos.

O wrapper verifica arquivo, identidade e binding existentes somente leitura **antes** de iniciar o filho. Fixa `NODE_ENV`, `WALLET_PROVIDER=privy`, `MB_DATABASE_PATH`, ambos RPCs, token e tesouraria antes do Next. Esses campos vencem shell e arquivos `.env`; demais variáveis seguem a precedência oficial Next shell > `.env.<modo>.local` > `.env.local` > `.env.<modo>` > `.env` (`test` ignora `.env.local`). Não há descoberta de servidor ativo nem alvo implícito. Se perdeu o perfil original, pare e relance com um perfil explicitamente preservado. O simulado continua usando `npm run dev` normalmente.

### 3.3 ETH Sepolia para a tesouraria

A tesouraria paga o gas do deploy, do mint e dos envios MB → wallet. Mande cerca de **0.05 ETH Sepolia** para o `TREASURY_ADDRESS` por um faucet, por exemplo o [Google Cloud Web3 Faucet](https://cloud.google.com/application/web3/faucet/ethereum/sepolia).

### 3.4 Implantar o Mock USDC

O contrato está em [`contracts/MockUSDC.sol`](../contracts/MockUSDC.sol): ERC-20 com 6 decimais e `mint` restrito ao owner. No WSL/Linux, na raiz do repositório:

```bash
cd /mnt/c/caminho/para/ib-mercado-bitcoin   # no WSL; em Linux/macOS, a pasta do clone
bash scripts/poc/deploy-mock-usdc.sh 10000
```

O script:

1. lê o `.env` sem imprimir segredos;
2. aborta se o RPC não for Sepolia, se a chave não corresponder ao `TREASURY_ADDRESS` ou se a tesouraria estiver sem ETH;
3. implanta o contrato com a tesouraria como owner;
4. cunha a quantidade pedida (padrão: 1.000) para a tesouraria;
5. imprime `MOCK_USDC_ADDRESS=0x...`. Cole essa linha no `.env`.

Para **cunhar mais** num token já implantado, sem criar outro contrato:

```bash
bash scripts/poc/deploy-mock-usdc.sh 5000 0xENDERECO_DO_TOKEN
```

> Cunhe pelo menos o saldo custodial inicial da conta demo (**10.000** mUSDC). Uma falha comprovada de preparação antes do envio pode estornar; um erro de rede durante ou após broadcast é inconclusivo e não autoriza estorno.

### 3.5 Diagnóstico on-chain

```bash
npm run poc:profile -- --profile "$PROFILE" -- diagnose
```

Todas as linhas devem dar `PASS` e o comando sair com código 0: **ambos** os RPCs em Sepolia (11155111), suporte `safe`, cabeça canônica consultável por número e checkpoint comum no mínimo das duas alturas, com hash corroborado; depois bytecode/6 decimais, saldos positivos de ETH/mUSDC na tesouraria e EntryPoint v0.6 do Pimlico. As pontas `safe` não precisam coincidir. O comando é somente leitura, não envia e não imprime endpoints/chaves ou erros brutos de provedores. Não autentica Privy nem garante liquidação futura. Se o segundo leitor estiver indisponível, em chain errada ou sem `safe`, corrija antes de prosseguir.

### 3.6 Rodar e testar no navegador

```bash
npm run poc:profile -- --profile "$PROFILE" -- dev
```

Em <http://127.0.0.1:3000>:

1. **Login demo:** entre com e-mail; o código aparece na tela.
2. **Conectar wallet:** faça o login Privy com o seu e-mail real (o código chega por e-mail). A tela mostra:
   - **Smart account (ERC-4337):** a carteira do usuário, que guarda os tokens;
   - **Assinante (EOA Privy):** a chave que autoriza as operações.
3. **MB → wallet:** transfira, por exemplo, 10,00. `processing` é preparação; bytes/hash persistidos ficam em fila antes do send. Acompanhe pelo servidor até **Confirmada**. Hash e ACK não confirmam saldo; a tesouraria paga gas.
4. **Financiar a smart account:** envie cerca de **0.01 ETH Sepolia para o endereço da smart account** (não para a EOA). Use o botão *Verificar saldo*.
5. **Wallet → MB:** transfira, por exemplo, 5,00 e clique em **Assinar no navegador**. A primeira UserOperation também implanta a smart account e gasta mais gas. A assinatura registrada cria fila persistida; claim/ACK/observação são etapas distintas da confirmação.

A tela se atualiza sozinha por **SSE** (`GET /api/events`) quando o worker do servidor confirma a operação.

Confirmar ou atribuir falha on-chain exige evidência semântica concordante e receipt canônico nos dois leitores, não posterior ao checkpoint comum `min(safeA.number, safeB.number)`, cujo hash ambos corroboram. Cada cabeça `safe` deve ser coerente, sem exigir pontas iguais. Reserve minutos de latência variável, sem bypass.

`broadcastState` distingue fila assinada (`queued`), claim (`attempted`, não prova propagação), ACK validado (`acknowledged`, não confirmação) e decisão on-chain verificada (`observed`); histórico pode ser nulo. `submitted` pode ser só fila e `unknown` pode ser pré-condição, limite ou observação inconclusiva. `preflightBroadcast` somente leitura verifica configuração/dependências/token antes do claim; falha nele não gasta tentativa. São três tentativas AA vitalícias, sem reset por ACK/restart; no limite remove bytes e só observa. Legado sem orçamento conhecido não retransmite.

Os três usos de `POC_OBSERVATION_TIMEOUT_MS` (15 min) são: preparação durável interrompida em `processing` sem bytes/hash, comprovadamente pré-envio, expira desde a criação com estorno; observação vencida desde `submittedAt` (ou criação histórica) fica `unknown`/reserva mantida; após o limite AA, espaça a nova observação. `POC_SIGNATURE_TIMEOUT_MS` (10 min) expira só espera durável por assinatura não recebida. Fila já assinada não é preparação interrompida nem espera por assinatura. Depois de possível envio, timeout não estorna: falha precisa ser atribuída e finalizada. Legado ambíguo permanece reservado/manual mesmo sem hash; `timeout` com estorno fictício é só simulado.

O token é fixado por operação; mudar configuração não redireciona histórico. Candidato atual e histórico inconclusivo de bundle são privados e preservados em substituições/reinícios/migrações. Se as chaves originais do emissor faltarem temporariamente, restaure-as com o binding existente: recuperação autenticada retoma fase elegível, payloads e observação preservando clocks/proveniência, sem reviver envio legado. Token irrecuperável fica manual, sem liquidação, estorno ou transmissão automática.

Antes de oferecer assinatura AA, os dois leitores corroboram chain ID, bytecode e seis decimais do token fixado; essa proveniência é privada e durável. Atestação antiga baseada só no primário exige revalidação. Trabalho já corroborado pode retransmitir durante indisponibilidade sem leituras redundantes; sem essa prova, o preflight valida nos dois antes do claim. Falha não gasta tentativa. Hashes de bundle são extraídos da resposta bruta sem depender de campos acessórios, e persistidos antes de aguardar confirmação; não recuperam dicas nunca capturadas. `submitted`/`unknown` continuam reservados e sem crédito até o checkpoint comum `safe`.

Quando há fase salva, a recuperação a reutiliza. Bloqueio predecessor com token autenticado e hash durável específico da direção pode retomar observação mesmo se o token já tiver sido recuperado anteriormente e apenas o agendamento permanecer na sentinela. Preserva horários/tentativas; fase ambígua e falha legada sem atribuição ficam manuais, sem recriar assinatura ou estornar.

Em um perfil de usuário novo, prepare também o CRS público usado pelo SDK ZK antes da apresentação. O cache de parâmetros públicos não contém segredos; não copie chaves privadas nem bancos para suprir esse preparo.

O certificado de reserva autentica a captura assinada, protege os dados públicos e prova a relação privada vinculada ao `expected` previamente confiado. Não prova solvência, reservas bancárias, passivos completos, liquidação on-chain, identidade econômica, honestidade do servidor antes de assinar ou auditoria formal.

#### Alvo explícito de reconciliação

A reconciliação usa exatamente o mesmo perfil privado retido do lançamento e de todos os reinícios. Não carrega `.env` nem descobre o processo ativo:

```sh
npm run reconcile:onchain -- --profile "$PROFILE"
```

PowerShell: `npm.cmd run reconcile:onchain -- --profile "$PROFILE"`. Não passe URLs com chave em argumentos nem projete valores.

Exige caminho absoluto, identidade correspondente em `reservation_issuer`, binding SQLite `privy`, token não zero e conta vinculada. Retornos: **0** igualdade atribuível ao token selecionado nesse alvo; **1** divergência numérica; **2** perfil/configuração inválida, nenhuma conta comparável, histórico confirmado com token misto/indeterminado, valor indeterminado ou total da wallet não explicado pelo histórico. É uma comparação conservadora de ativo único, não contabilidade multiativo. Sem chave privada, alterações ou migrações. O relatório não prova qual servidor está ativo, liquidação ou solvência; divergência nunca autoriza ajuste de saldo.

`npm run test:integration` continua somente leitura por padrão; `POC_INTEGRATION_WRITE=1` envia transações de teste e requer autorização separada.

Para apresentar a PoC à equipe, siga o [roteiro de demonstração](roteiro-demo.md).

---

## 4. Problemas comuns

| Sintoma | Causa e solução |
|---|---|
| `diagnose:sepolia`: chainId diferente de Sepolia | RPC A ou confirmação aponta para outra rede. Configure ambos para **Sepolia**; o diagnóstico identifica a fonte sem imprimir URL. |
| Segundo RPC ausente/mesma origem/sem `safe`/indisponível | Preflight rejeita ausência/alias/não-HTTPS; diagnóstico rejeita chain/safe/checkpoint indisponíveis. Escolha fonte independente compatível e repita os dois checks. Não há fallback para uma fonte. |
| `TREASURY_PRIVATE_KEY deve ter o formato 0x…` | Falta o prefixo `0x`, ou há aspas ou espaços. |
| `forge: command not found` no WSL | O Foundry está em `~/.foundry/bin`, fora do PATH. Rode `source ~/.bashrc` ou use o script, que já procura lá. |
| "Uma política de Controle de Aplicativo bloqueou este arquivo" | Smart App Control do Windows. Use o Foundry no WSL. |
| "Assinar no navegador" desativado | A smart account não tem ETH Sepolia para o gas. Envie ETH para o endereço **da smart account**. |
| Erro de origem no login Privy | Adicione `http://127.0.0.1:3000` em *Allowed origins* no painel Privy. |
| Conta vinculada antes da versão ERC-4337 aparece desconectada | Clique em **Conectar wallet** de novo; o servidor deriva a smart account. |
| Vitest: "failed to find the current suite" | Rode pelo PowerShell (`C:\...`), não pelo Git Bash (`/c/...`). |

---

## 5. Onde fica cada coisa

```text
contracts/            Mock USDC (Solidity, somente testnet)
docs/                 arquitetura, integração (API), segurança, roadmap, validação e este guia
scripts/
  dev/check-api.mjs           teste HTTP de ponta a ponta contra o servidor local
  poc/preflight-poc.mjs       mesmo validador do runtime, offline e sem valores
  poc/sepolia-diagnostics.mjs ambos RPCs Sepolia/safe/checkpoint, token, saldos e bundler; somente leitura
  poc/deploy-mock-usdc.sh     deploy + mint do Mock USDC (Foundry)
src/
  app/                  Next.js: página e rota da API (/api/[...path])
  components/privy/     login Privy, smart account e envio de UserOperation (navegador)
  lib/domain/           ledger (SQLite), tipos compartilhados e aritmética de valores
  lib/wallet/           providers: simulado e Privy/Sepolia
  lib/chain/            viem: Mock USDC, tesouraria, verificação de receipts, smart account
  lib/server/           utilitários HTTP, proxy JSON-RPC (/api/rpc) e SSE (/api/events)
tests/                  espelha src/lib (domain, wallet, chain, server)
data/                   SQLite local (ignorado pelo Git)
```

No Privy, o alvo é o `databasePath` absoluto do perfil privado retido; `MB_DATABASE_PATH` isolado não seleciona o alvo dos comandos pelo wrapper. Para abrir ou importar um banco anterior, siga o procedimento de identidade e binding em [Ambiente e modo dos comandos](#ambiente-e-modo-dos-comandos), preservando o perfil correspondente ou criando explicitamente um novo após o binding do destino importado. Dados ambíguos exigem reconciliação manual, não substituição pelo token da configuração atual.
