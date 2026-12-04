# MB Wallet Bridge

Projeto acadêmico Inteli Blockchain × MB: comunicação entre uma conta custodial simulada do Mercado Bitcoin e uma carteira pessoal. Funciona em dois modos:

- **`simulated`** (padrão): ledger e jornada completos com dados fictícios, sem credenciais nem rede.
- **`privy`** (PoC Sepolia): transferências reais de Mock USDC na testnet, nos dois sentidos. A carteira do usuário é uma smart account ERC-4337 (Coinbase Smart Account, dona = EOA embedded Privy, bundler Pimlico); a tesouraria simula o lado do MB. Cada crédito só é liquidado depois da verificação on-chain.

A aplicação não é uma plataforma oficial do Mercado Bitcoin e usa apenas ativos de teste.

Para instalar e executar nos dois modos, siga [Reproduzir localmente](docs/reproduzir-localmente.md).

**Por: Marcus Felipe dos Santos Valente, Isaac Nicolas Alves da Silva e Rafael Ryu Tati Nakahara.**

## Executar

Requer **Node.js 24 ou superior** e npm. O banco usa o módulo SQLite nativo do Node.js; algumas versões podem emitir um aviso de API experimental.

Na primeira execução em Linux/macOS, prepare o emissor local antes de criar transferências:

```sh
npm ci
mkdir -p -m 700 "$HOME/.local/share/mb-wallet-bridge-demo"
export MB_RESERVATION_SIGNING_KEY_PATH="$HOME/.local/share/mb-wallet-bridge-demo/issuer.private.pem"
export MB_RESERVATION_VERIFY_KEY_PATH="$HOME/.local/share/mb-wallet-bridge-demo/issuer.public.pem"
npm run reservation:key -- create --private "$MB_RESERVATION_SIGNING_KEY_PATH" --public "$MB_RESERVATION_VERIFY_KEY_PATH"
npm run reservation:key -- bind --database data/bridge.sqlite --public "$MB_RESERVATION_VERIFY_KEY_PATH" --mode simulated
npm run dev
```

Guarde esse par: a chave pública é a referência do avaliador e a privada assina as capturas. `create` não substitui arquivos existentes. Nos próximos inícios, configure os mesmos dois caminhos e execute `npm run dev`. O [guia inclui os comandos PowerShell](docs/reproduzir-localmente.md#windows-com-zk-na-interface).

Abra [http://127.0.0.1:3000](http://127.0.0.1:3000). Informe um e-mail de demonstração, solicite o código e entre com **123456**. O desafio expira em dez minutos e é consumido no login; para entrar novamente, solicite outro. Nenhum e-mail é enviado.

O SQLite fica em `data/bridge.sqlite` no simulado e `data/bridge-sepolia.sqlite` no Privy. Use um arquivo por modo e faça o binding com o modo correspondente. Os caminhos das chaves podem ficar em `.env.local`, conforme [`.env.example`](.env.example); não copie a privada para o repositório. Sem um emissor válido, novas transferências retornam erro antes de reservar saldo. Login, leitura, replay e conciliação de operações existentes continuam disponíveis.

## Configuração da PoC Sepolia

O modo padrão é `simulated`. Para a PoC real, defina `WALLET_PROVIDER=privy` e forneça em `.env`/`.env.local` (ou num cofre de segredos) o projeto Privy, RPC Sepolia A (`ALCHEMY_RPC_URL`), segundo RPC (`CONFIRMATION_RPC_URL`), chave Pimlico, endereço do Mock USDC com seis decimais, tesouraria de teste e fundos Sepolia. O passo a passo está em [Reproduzir localmente](docs/reproduzir-localmente.md). Segredos e URLs de infraestrutura são exclusivamente server-side: não use prefixo `NEXT_PUBLIC_`, não os exponha no navegador nem em issues, capturas ou logs.

Confirmação e falha on-chain atribuída exigem concordância dos dois leitores sobre transação, receipt, chain ID, eventos e bloco canônico. Cada cabeça `safe` deve ser coerente; o checkpoint comum fica em `min(safeA.number, safeB.number)`, com hash canônico corroborado em ambos. O receipt deve ser canônico nos dois e não posterior a esse checkpoint; as pontas não precisam ter a mesma altura. Isso pode levar minutos, sem bypass. URLs HTTPS de origens normalizadas distintas são apenas o mínimo validado; o operador deve selecionar provedores operacionalmente independentes. Conluio ou erro comum continua sendo um limite. Hash ou ACK não confirma saldo.

Depois de preencher o ambiente, execute `npm run preflight:poc`: valida offline a mesma configuração do runtime, incluindo segundo RPC explícito, HTTPS, origens normalizadas distintas e chave correspondente à tesouraria. Não imprime valores nem consulta serviços. Em seguida, no ambiente Sepolia autorizado, execute `npm run diagnose:sepolia`: somente leitura, exige Sepolia e suporte `safe`/consulta canônica por número nos dois leitores, checkpoint comum, token, saldos da tesouraria e EntryPoint do bundler. Não envia transações nem autentica Privy; resultado positivo é uma observação daquele instante, não garantia de liquidação futura.

Preflight, diagnóstico e servidor usam o mesmo modo/diretório Next: shell > `.env.<modo>.local` > `.env.local` > `.env.<modo>` > `.env` (`test` ignora `.env.local`). A reconciliação **não relê `.env` nem descobre o processo ativo**: exige alvo explícito preservado do startup, com caminho absoluto, identidade do ledger, RPC e token. Veja os [comandos POSIX/PowerShell](docs/reproduzir-localmente.md#alvo-explícito-de-reconciliação).

Na devolução AA, os dois leitores devem corroborar chain ID, bytecode e seis decimais do token fixado antes da assinatura. Essa proveniência privada persiste; atestações antigas baseadas só no primário exigem nova validação antes do claim, enquanto trabalho já corroborado pode retransmitir sem leituras redundantes durante indisponibilidade. Localizadores de bundle são extraídos da resposta bruta e persistidos sem depender da formatação de campos acessórios nem de confirmação RPC. Isso recupera dicas já capturadas, não histórico nunca descoberto. `submitted`/`unknown` mantêm reserva sem crédito até evidência comum `safe`. Recuperação cobre bloqueios novos e predecessores, inclusive token autenticado por uma versão anterior ainda parado na sentinela; ambiguidade e falha legada sem atribuição continuam manuais.

### Executar a PoC no navegador (modo `privy`)

Com `WALLET_PROVIDER=privy` e o ambiente validado, `npm run dev` exibe a faixa **"Testnet Sepolia — ativos de teste, não é produto oficial"** e esconde os controles exclusivos do simulador (laboratório, escolha de resultado, troca de rede e reinício). O SDK `@privy-io/react-auth` só é carregado no navegador quando `GET /api/state` devolve `mode: "privy"` e um `privyAppId` público; no modo simulado ele não é baixado.

#### Fluxo ERC-4337 (account abstraction)

A conta operacional do usuário é uma **Coinbase Smart Account** (ERC-4337, EntryPoint v0.6, `toCoinbaseSmartAccount` do `viem/account-abstraction`). A EOA embedded da Privy é apenas a **dona/assinante** dessa smart account: ela nunca envia transações nem guarda Mock USDC. Não há paymaster: a própria smart account paga o gas com ETH Sepolia.

```text
EOA Privy (assina o userOpHash) ─► Coinbase Smart Account (sender) ─► UserOperation
  ─► POST /api/transfers/{id}/rpc ─► SQLite ─► worker ─► Pimlico ─► EntryPoint v0.6
```

1. Entre com o e-mail de demonstração e use **Conectar wallet**. A Privy autentica e cria ou recupera a EOA embedded; a interface envia apenas o access token para `POST /api/wallet/link`. O servidor deriva o endereço contrafactual da smart account (sem deploy, sem gas) e o exibe como **Smart account (ERC-4337)**; a EOA aparece menor, como **Assinante (EOA Privy)**.
2. **Financie a smart account, não a EOA.** Copie o endereço da smart account na interface e envie ETH Sepolia de um faucet para ele. Sem saldo, a interface bloqueia a assinatura e mostra o aviso "A smart account precisa de ETH Sepolia para pagar o gas". A primeira UserOperation também implanta a conta (`initCode`) e por isso custa mais gas que as seguintes.
3. Para **wallet → conta MB**, crie a transferência e use **Assinar no navegador**. A EOA Privy assina a UserOperation da smart account vinculada. O servidor persiste a operação assinada e seu hash antes de transmiti-la ao bundler e acompanha o recibo.
4. Acompanhe o estado pelo servidor e por **SSE** (`GET /api/events`), com polling se a conexão cair. `processing` é preparação, não transmissão; `submitted` pode ser apenas trabalho assinado persistido em fila. `broadcastState` distingue `queued`, `attempted`, `acknowledged` e `observed` (legado pode ser nulo). Claim ou ACK não prova propagação nem confirmação; só evidência independente finalizada autoriza liquidação. A interface nunca confirma por conta própria.

O proxy JSON-RPC exige uma sessão autenticada. Use `POST /api/rpc` para consultas e `POST /api/transfers/{id}/rpc` para registrar uma UserOperation assinada. A `PIMLICO_API_KEY` (obtida em [dashboard.pimlico.io](https://dashboard.pimlico.io)) e a URL do RPC ficam **somente no servidor**; nunca use `NEXT_PUBLIC_` para elas.

O token é fixado na reserva e não muda com a configuração posterior. Se faltarem temporariamente as chaves originais do emissor, restaure-as com o binding existente: a recuperação autenticada retoma a fase elegível, preservando relógios e proveniência, sem reviver envios legados. Token irrecuperável fica manual, sem liquidação, estorno ou transmissão automática. Candidato atual e histórico de candidatos de bundle inconclusivos permanecem privados e sobrevivem a substituições/reinícios; só uma decisão terminal verificada publica o hash.

O orçamento AA é de **três tentativas totais vitalícias por payload**, reivindicadas atomicamente antes do send, mas **depois** de `preflightBroadcast` somente leitura. Falha de configuração/dependência/token nesse preflight não consome tentativa. ACK e reinício não renovam orçamento nem eliminam bytes; no limite, os bytes são removidos e só a observação continua, com backoff de `POC_OBSERVATION_TIMEOUT_MS`. Legado sem orçamento conhecido não retransmite automaticamente; tesouraria tem política separada.

`POC_OBSERVATION_TIMEOUT_MS` (15 min) também expira preparação durável interrompida comprovadamente pré-envio, sem bytes/hash persistidos (`processing`), com estorno, e marca observação inconclusiva como `unknown` após o prazo desde o registro assinado/envio, mantendo reserva. `POC_SIGNATURE_TIMEOUT_MS` (10 min) expira a espera durável por assinatura ainda não recebida. Trabalho já assinado em fila não é espera por assinatura nem preparação interrompida. Após possível envio, tempo sozinho nunca autoriza estorno; exige falha atribuída finalizada. Legado ambíguo fica manual mesmo sem hash; `timeout` com estorno fictício é só do simulador. Consulte a [tabela operacional](docs/integration.md#observação-expiração-e-retomada).

## Roteiro para a equipe

1. Informe um e-mail de demonstração, solicite o código e entre com o código informado na tela.
2. Confira o saldo custodial fictício inicial de **10.000,00 Mock USDC** e ative a carteira simulada.
3. Envie **125,50 Mock USDC** da conta para a carteira. Durante o processamento, o valor fica reservado na origem.
4. Aguarde a confirmação simulada e confira os saldos separados.
5. Transfira **25,00 Mock USDC** da carteira de volta para a conta. O crédito ocorre após a confirmação.
6. No ambiente de simulação, experimente falha e expiração. O valor reservado deve retornar à origem.
7. Verifique a reconciliação e consulte os registros de operações para depuração.
8. Simule uma rede diferente da Sepolia e confira o bloqueio de uma nova transferência; depois restaure Sepolia.

Redefinir a demonstração apaga suas operações, restaura os saldos e desativa a carteira; o login continua ativo. Reiniciar o servidor preserva os dados. A ativação da carteira e os identificadores desta base são fictícios. **Não envie ativos aos endereços mostrados.**

## Comprovante privado da reserva

Cada nova transferência captura os saldos antes e depois da reserva na mesma transação SQLite. O servidor assina os commitments dessa captura. O circuito ZK prova que havia saldo disponível e que o valor da operação passou exatamente para a reserva, preservando os outros compartimentos. Os saldos e os salts não saem do servidor.

Prepare os parâmetros públicos uma vez, com internet e aproximadamente 1 GB de memória livre:

```sh
npm run zk:reservation:prepare
npm run zk:reservation:setup
```

O preparo baixa parâmetros públicos e confere seus hashes. Geração e verificação usam um cache dedicado, validado antes de iniciar o backend WASM, e não fazem downloads. O circuito/VK têm pins próprios em [`experiments/private-reservation/manifest.json`](experiments/private-reservation/manifest.json); os pins do snapshot abaixo não são intercambiáveis.

No detalhe da transferência, anote ou baixe primeiro a referência esperada e o fingerprint do emissor. Depois gere e baixe o certificado. Entregue ao avaliador a chave pública e a referência por um canal previamente confiado, separadas do certificado. Para verificar em outro processo ou máquina:

```sh
npm run zk:reservation:verify -- --certificate certificado.json --trusted-public-key issuer.public.pem --expected referencia.json
```

O avaliador precisa do código público, dependências e cache público preparados. Não precisa do SQLite, da sessão ou da chave privada. Saídas: 0 aceito; 1 arquivo lido mas inválido, operação divergente ou prova recusada; 2 arquivo/configuração indisponível ou falha operacional. A chave recebida junto do certificado não estabelece confiança.

O comprovante combina autenticidade da captura assinada por um emissor previamente confiado, integridade dos dados públicos, relação privada do circuito e vínculo à referência `expected` guardada antes do certificado. Atesta a reserva histórica, inclusive se a operação depois falhar; não prova solvência, reservas bancárias, passivos completos, liquidação ou lastro on-chain, identidade econômica, honestidade do servidor antes da assinatura nem auditoria formal. Quem controla o emissor pode assinar estados fictícios coerentes. Registros sem captura ficam indisponíveis, sem reconstrução retroativa. Se só a privada for perdida, preserve a pública e o binding para verificar capturas existentes; restaure a privada original para novas reservas. `export-public` recupera a pública da privada preservada, sem gerar outra chave.

Testes e reconstrução do circuito novo:

```sh
npm run zk:reservation:test
npm run test:coverage:reservation
npm run zk:reservation:rebuild  # Linux x64 com o mesmo Nargo pinado do snapshot
```


## Demonstração ZK de um snapshot

O circuito prova que quatro saldos privados (disponível e reservado, na conta e na wallet) e dois restos de precisão somam **10.000 Mock USDC**, sem revelar cada parcela. Cada saldo é não negativo e limitado ao total; os restos ficam abaixo de um centavo. A prova também verifica um compromisso SHA-256 que inclui esses valores, um salt aleatório de 32 bytes, o identificador do snapshot e o ambiente.

O verificador recebe a prova, o compromisso, o total e os identificadores públicos. A chave verificadora e o circuito têm hashes fixados em [`manifest.json`](experiments/private-ledger-snapshot/manifest.json). A referência pública precisa ser guardada pelo avaliador antes de receber a prova. Aceitar uma referência escolhida junto com a prova permitiria ao produtor trocar o snapshot inteiro.

A geração e a verificação usam processos separados do servidor Next.js, sem Privy, RPC, credenciais ou transações de rede. Na interface, o snapshot vem da conta simulada aberta e o witness permanece no servidor. O demo de terminal cria seu próprio SQLite temporário e captura os saldos em uma transação somente leitura. O verificador recebe apenas a prova e a referência pública.

### Preparar uma vez (Windows ou Linux)

Requer Node.js 24+, cerca de 1 GB de memória livre e internet na primeira preparação. Execute na raiz do projeto:

```sh
npm ci
npm run zk:setup
```

O setup confere os hashes das fontes e do artefato público em `release/circuit.json`, incluindo ABI e bytecode, e reproduz a chave verificadora fixada. O circuito já compilado permite preparar a demonstração sem instalar Nargo. No Windows, o Barretenberg usa o backend WASM; no Linux, usa o backend disponível no SDK. A regra provada e a chave são as mesmas.

As dependências ficam no experimento, com lock próprio e scripts de instalação desativados; não entram no bundle da aplicação. Parâmetros públicos (CRS) podem ser baixados na primeira execução e ficam no perfil do usuário. Depois do cache preparado, o ensaio pode rodar sem rede. O par fixado é Noir `1.0.0-beta.20` e Barretenberg `5.0.0-nightly.20260324`, conforme o [exemplo oficial desta versão do Noir](https://github.com/noir-lang/noir/blob/v1.0.0-beta.20/examples/browser/package.json).

#### Windows: PowerShell, sem WSL para a aplicação ou o ZK

Na pasta do projeto, use Node.js x64 e npm instalados no próprio Windows:

```powershell
npm.cmd ci
npm.cmd run zk:setup
```

Configure os caminhos do emissor e faça o binding do banco conforme o [passo a passo PowerShell](docs/reproduzir-localmente.md#windows-com-zk-na-interface) antes de iniciar a aplicação.

Abra <http://127.0.0.1:3000> e entre na conta de demonstração. Para apresentar pelo terminal, use `npm.cmd run zk:demo`. `npm.cmd` funciona também quando o PowerShell bloqueia o arquivo `npm.ps1`, sem mudar a política de execução. Instale as dependências no Windows; não copie `node_modules` de uma máquina Linux.

O app e o ZK não exigem Bash, Docker ou WSL. O script opcional de deploy do contrato com Foundry continua usando Bash/WSL. Exportações da CLI precisam de um destino que suporte hardlinks, como NTFS; arquivos privados herdam as ACLs da pasta no Windows. Guarde-os em uma pasta pessoal, fora de diretórios compartilhados.

#### Reconstruir o circuito a partir das fontes (opcional, Linux x64)

O release fixado do Noir não fornece Nargo para Windows. Para conferir a reconstrução completa no Linux x64, baixe o [release oficial](https://github.com/noir-lang/noir/releases/tag/v1.0.0-beta.20), valide o arquivo e instale o binário só no experimento:

```sh
(
  set -eu
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  curl -fL https://github.com/noir-lang/noir/releases/download/v1.0.0-beta.20/noir-x86_64-unknown-linux-gnu.tar.gz -o "$work/noir.tar.gz"
  echo "8fa04d56093dadd8e995c6fb3f93ddf5799fb1dc38033d08d554d607c8432ae7  $work/noir.tar.gz" | sha256sum -c -
  tar -xzf "$work/noir.tar.gz" -C "$work" nargo
  mkdir -p experiments/private-ledger-snapshot/.tools
  install -m 755 "$work/nargo" experiments/private-ledger-snapshot/.tools/nargo
)
npm run zk:rebuild
```

A reconstrução executa os oito testes Noir, compila as fontes e compara o resultado com o artefato portátil e a chave fixados. Nenhuma checagem do compilador é desativada. Os testes de reconstrução são opcionais quando esse compilador não está instalado; os testes portáteis continuam executando.

### Apresentar na interface

Depois do preparo, inicie `npm run dev` e entre na conta simulada. Na **Visão geral**, use o painel de prova privada:

1. Clique em **Gerar prova**. A interface guarda primeiro o compromisso público e depois solicita a prova dos saldos capturados da sua conta.
2. Clique em **Verificar prova** para executar o verificador real em outro processo.
3. Use **Testar adulteração** para mudar um byte da prova e conferir sua rejeição pelo mesmo verificador.

A prova representa o instante da captura. Gere outra após movimentar os saldos. O servidor limita a concorrência e a frequência dos pedidos; uma falha de ferramenta aparece como erro, nunca como adulteração detectada. A função fica disponível apenas no modo simulado.

### Apresentar no terminal

```sh
npm run zk:demo
npm run zk:test
```

O demo informa tempo, tamanho da prova e cinco resultados: prova válida aceita; identificador, compromisso, total ou prova adulterados recusados. Nos casos de identificador e compromisso, altera também os campos públicos da prova para exercitar a verificação criptográfica. Uma falha de ferramenta não conta como adulteração detectada.

O diretório temporário informado contém `snapshot.private.json` (saldos e salt; permissão `0600` em POSIX e ACLs herdadas no Windows) e arquivos públicos `*.proof.json` e `*.expected.json`. Compartilhe somente a prova e a referência pública. Para verificar em outro terminal:

```sh
npm run zk:verify -- --proof /caminho/valid.proof.json --expected /caminho/expected.json
```

Saídas: `0` para prova válida, `1` para prova ou referência inválida e `2` para entrada indisponível, configuração incompleta ou erro operacional. Nenhum erro deve ser interpretado como prova válida.

Para capturar outra conta de um ledger **simulado** existente, sem criar contas nem migrar o banco:

```sh
npm run zk:export -- --database /caminho/demo.sqlite --account-id UUID_DA_CONTA --out /caminho/novo-diretorio
npm run zk:prove -- --snapshot /caminho/novo-diretorio/snapshot.private.json --out /caminho/nova-prova.json
npm run zk:verify -- --proof /caminho/nova-prova.json --expected /caminho/novo-diretorio/expected.json
```

A prova certifica a abertura do compromisso e as regras do circuito. Não certifica a origem dos números, a identidade de quem exportou, a completude ou autenticidade do histórico, a atualidade do snapshot ou a solvência on-chain. Um operador com controle do banco pode inventar outro estado contabilmente consistente. Registros antigos não ganham autenticidade retroativa. O circuito e a toolchain são experimentais, sem auditoria criptográfica independente.

## Desenvolver e verificar

```sh
npm test
npm run typecheck
npm run build
npm start
```

`npm start` usa a versão gerada por `npm run build`. Os comandos de desenvolvimento e produção escutam em `127.0.0.1` para uso local.

O lockfile inclui pins de compatibilidade AppKit para a integração Privy. São uma restrição de manutenção, não garantia permanente de compatibilidade ou segurança: atualizações exigem revisar os pins e validar autenticação, assinatura ERC-4337 e dependências novamente. Resultados de auditoria valem apenas para a revisão e a data executadas.

Os testes do ledger cobrem reserva, confirmação, estorno, idempotência, precisão e conservação de saldos. Para verificar também as rotas HTTP, mantenha o servidor iniciado por `npm run dev` ou `npm start` e execute em outro terminal:

```sh
npm run test:api
```

Esse script usa contas fictícias próprias e verifica login, ida e volta, reservas, falhas, expiração, idempotência, rede e isolamento entre contas. Por padrão, acessa `http://127.0.0.1:3000`; `MB_TEST_URL` permite outra porta local. A execução desses comandos e seus resultados são informados na entrega da sessão; esta lista é o roteiro reproduzível para a equipe.

Com o ambiente da PoC Sepolia configurado, há ainda duas verificações com rede:

```sh
npm run test:integration   # suíte contra a Sepolia; somente leitura por padrão (POC_INTEGRATION_WRITE=1 envia transações de teste)
npm run reconcile:onchain  # exige POC_RECONCILE_* preservados no startup; não carrega .env
```

A reconciliação compara somente o alvo de startup fornecido explicitamente. Confere a identidade do SQLite e seu binding `privy`, token não zero e pelo menos uma conta vinculada. Alvo ausente/incompatível ou nenhuma comparação retornam 2, sem migrar. Preserve o perfil de lançamento original; editar `.env` não redefine esse alvo nem o processo já aberto. Código 0 só descreve esse confronto, não prova servidor ativo, finality, solvência ou liquidação.

## Integração

O ponto de partida é a API da aplicação. A interface lê saldos e estados do servidor, enquanto o ledger concentra as alterações persistidas. Os valores financeiros trafegam como strings e são processados em unidades inteiras.

- [Reproduzir localmente (simulado e PoC Sepolia)](docs/reproduzir-localmente.md).
- [Contrato da API, exemplos e pontos de substituição](docs/integration.md).
- [Arquitetura, invariantes e plano até a PoC](docs/architecture.md).
- [Roadmap de implementação e aceite da PoC Sepolia](docs/roadmap-poc-sepolia.md).
- [Roteiro de demonstração da PoC Sepolia (checklist, sucesso, falhas e retomada)](docs/roteiro-demo.md).
- [Segurança e limites do simulador](docs/security.md).
- [Verificações executadas e limites da validação](docs/validation.md).
- [Tipos compartilhados](src/lib/domain/contracts.ts).
- [Sistema visual para evolução da interface](DESIGN.md).

O TAP diverge quanto a entradas com mais de duas casas decimais. A base segue a regra de conversão: **truncar, nunca arredondar**, antes de validar. `1,239` vira `1,23`; `0,009` vira zero e é recusado. A equipe deve alinhar essa decisão antes do aceite final.

## Estrutura do projeto

```text
contracts/          Mock USDC (Solidity, somente testnet)
docs/               arquitetura, integração (API), segurança, roadmap, validação, guia local
scripts/dev/        teste HTTP de ponta a ponta (npm run test:api)
scripts/poc/        preflight, diagnóstico Sepolia e deploy do Mock USDC
src/app/            Next.js: página e rota única da API (/api/[...path])
src/components/     UI; privy/ = login, smart account e UserOperation no navegador
src/lib/domain/     ledger SQLite, tipos compartilhados, aritmética de valores
src/lib/wallet/     providers simulado e Privy/Sepolia
src/lib/chain/      viem: token, tesouraria, verificação de receipts, smart account
src/lib/server/     HTTP, proxy JSON-RPC (/api/rpc) e SSE (/api/events)
tests/              espelha src/lib (domain, wallet, chain, server)
```

## Escopo desta base

Next.js, React, TypeScript, SQLite local e viem. O login do "MB" é uma demonstração (código exibido na tela); a carteira real usa Privy apenas no modo `privy`. Não há API privada do MB, mainnet nem publicação online. O ledger, o worker e o barramento SSE rodam em um único processo; múltiplas réplicas exigiriam PostgreSQL e um pub/sub externo. O uso público de marca deve respeitar a autorização prevista no TAP. A base não tem garantia de segurança para produção.

Os campos de excedente e o helper de conversão preservam a precisão de seis casas decimais, com testes. Recebimentos on-chain feitos fora do app (envios diretos para a smart account) não são importados no ledger.
