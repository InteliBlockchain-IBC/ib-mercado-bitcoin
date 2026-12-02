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

Escolha provedores operacionalmente independentes para A e confirmação. O validador só exige HTTPS e origens distintas; dois domínios do mesmo operador não demonstram independência. Conluio ou erro comum continua sendo um limite. As duas URLs ficam apenas no servidor.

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

Deixe **uma única** linha `WALLET_PROVIDER`. Valide o formato sem expor valores:

```bash
npm run preflight:poc
```

Configure também `MB_RESERVATION_SIGNING_KEY_PATH` e `MB_RESERVATION_VERIFY_KEY_PATH` com o par local criado no modo simulado. Com o servidor parado, faça o binding do banco Privy, sem transações de rede:

```bash
npm run reservation:key -- bind --database data/bridge-sepolia.sqlite --public "$MB_RESERVATION_VERIFY_KEY_PATH" --mode privy
```

Use o mesmo caminho definido em `MB_DATABASE_PATH`, se personalizado. A chave privada permanece fora do repositório e não deve ser projetada. Um banco já vinculado recusa outra chave; restaure a original em vez de substituir a identidade do emissor.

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
npm run diagnose:sepolia
```

Todas as linhas devem dar `PASS`: chainId 11155111, bytecode do token, `decimals() = 6`, ETH e mUSDC na tesouraria, e Pimlico aceitando o EntryPoint v0.6. Nenhum segredo é exibido.

### 3.6 Rodar e testar no navegador

```bash
npm run dev
```

Em <http://127.0.0.1:3000>:

1. **Login demo:** entre com e-mail; o código aparece na tela.
2. **Conectar wallet:** faça o login Privy com o seu e-mail real (o código chega por e-mail). A tela mostra:
   - **Smart account (ERC-4337):** a carteira do usuário, que guarda os tokens;
   - **Assinante (EOA Privy):** a chave que autoriza as operações.
3. **MB → wallet:** transfira, por exemplo, 10,00. O status vai de *Enviada — verificando na Sepolia* para *Confirmada*, com link do Etherscan. Quem paga o gas é a tesouraria.
4. **Financiar a smart account:** envie cerca de **0.01 ETH Sepolia para o endereço da smart account** (não para a EOA). Use o botão *Verificar saldo*.
5. **Wallet → MB:** transfira, por exemplo, 5,00 e clique em **Assinar no navegador**. A primeira UserOperation também implanta a smart account, por isso gasta mais gas. O status vai de *UserOperation enviada* para *Confirmada*.

A tela se atualiza sozinha por **SSE** (`GET /api/events`) quando o worker do servidor confirma a operação.

Confirmar ou atribuir uma falha on-chain exige que os dois RPCs concordem na evidência e no bloco canônico alcançado pela mesma cabeça `safe`. Reserve minutos, com latência variável, sem promessa de 15–30 segundos ou bypass. O timeout pós-envio conserva a reserva em `unknown`; assinatura não recebida antes do envio e preparação falha pré-envio são casos distintos. `timeout` com estorno é apenas simulado.

O token é fixado por operação; mudar a configuração não redireciona operações antigas. Legado com token indeterminado exige reconciliação manual, sem transmitir, liquidar ou estornar automaticamente. Candidatos de bundle ficam privados até decisão terminal. São três tentativas AA totais vitalícias por payload, não três por reinício ou ACK; legado sem orçamento conhecido só é observado.

O certificado de reserva autentica a captura assinada, protege os dados públicos e prova a relação privada vinculada ao `expected` previamente confiado. Não prova solvência, reservas bancárias, passivos completos, liquidação on-chain, identidade econômica, honestidade do servidor antes de assinar ou auditoria formal.

Verificação com rede (depois do teste no navegador):

```bash
npm run test:integration   # somente leitura por padrão; POC_INTEGRATION_WRITE=1 envia transações de teste
npm run reconcile:onchain  # o ledger SQLite deve bater com os saldos on-chain
```

Para apresentar a PoC à equipe, siga o [roteiro de demonstração](roteiro-demo.md).

---

## 4. Problemas comuns

| Sintoma | Causa e solução |
|---|---|
| `diagnose:sepolia`: `chainId = 1` | A URL da Alchemy é da mainnet. Use a de **Sepolia** (`eth-sepolia`). |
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
  poc/preflight-poc.mjs       valida formato do .env (sem rede)
  poc/sepolia-diagnostics.mjs valida rede, token, saldos e Pimlico (com rede)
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

O modo Privy usa `data/bridge-sepolia.sqlite`; as operações on-chain exigem configuração Sepolia válida. Para abrir um banco Privy anterior, configure `MB_DATABASE_PATH` para o arquivo existente e preserve sua identidade de emissor. Dados ambíguos exigem reconciliação manual, não substituição pelo token da configuração atual.
