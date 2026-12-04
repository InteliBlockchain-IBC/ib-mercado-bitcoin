# Contrato de integração local

A base usa a mesma origem para interface e API: `http://127.0.0.1:3000`. Os tipos públicos ficam em [`src/lib/domain/contracts.ts`](../src/lib/domain/contracts.ts). O ledger é custodial fictício e persistido em SQLite local; no modo Privy, transferências de Mock USDC acontecem na testnet.

> **Modos:** `WALLET_PROVIDER=simulated` (padrão) mantém todo o contrato abaixo sem rede. `WALLET_PROVIDER=privy` ativa a PoC Sepolia descrita em [Modo Privy](#modo-privy--poc-sepolia): as rotas `/api/simulation/*` ficam desativadas e o resultado de cada operação é decidido somente pela verificação on-chain no servidor. Consulte o [roadmap](roadmap-poc-sepolia.md).

## Sessão de demonstração

| Método e rota | Corpo JSON | Resultado |
| --- | --- | --- |
| `GET /api/state` | — | `BridgeState`; sem login, `user` é nulo e os saldos são zero. |
| `POST /api/auth/request-code` | `{"email":"equipe@example.com"}` | Código de demonstração `123456` e mensagem. Nenhum e-mail é enviado. |
| `POST /api/auth/login` | `{"email":"equipe@example.com","code":"123456"}` | Estado autenticado e cookie de sessão opaco `HttpOnly`, `SameSite=Strict`. |
| `POST /api/auth/logout` | — | Invalida a sessão no servidor, remove o cookie e devolve `BridgeState` anônimo. |

O login exige chamar `request-code` antes, para o mesmo e-mail. O desafio expira em dez minutos e é consumido no login; solicite outro para um novo login. A sessão dura 24 horas. O cookie `mb_demo_session` é mantido pelo navegador; em um cliente HTTP, preserve os cookies entre as chamadas. A autenticação acima permite exercitar a jornada; não comprova a posse do endereço de e-mail.

Os snapshots HTTP e SSE autenticados incluem `sessionId`, uma referência opaca que não autentica requisições, e `snapshot: { accountId, revision }`. A revisão é uma string decimal monotônica persistida por conta; leituras não a incrementam, e reset não a zera. Clientes devem descartar revisões anteriores para a mesma conta e sessão, sem comparar revisões entre contas. Estado anônimo tem ambos os campos nulos.

A interface revalida a sessão após erro do SSE e ao retomar a janela, além de consultas periódicas mesmo sem operações pendentes. Logout, troca de sessão e reset invalidam as continuações assíncronas e os comprovantes mantidos na aba. Uma indisponibilidade de rede não é tratada como logout.

## Carteira e transferências

| Método e rota | Corpo JSON | Resultado |
| --- | --- | --- |
| `POST /api/wallet/activate` | — | `BridgeState` com carteira fictícia ativa. |
| `POST /api/transfers` | `{"direction":"mb_to_wallet","amount":"125.50","outcome":"confirmed"}` | `BridgeState` com operação `processing` e reserva na origem. Exige `Idempotency-Key`. |
| `POST /api/simulation/advance` | — | Liquida operações cujo `settlesAt` já passou; devolve `BridgeState`. |
| `POST /api/simulation/network` | `{"chainId":11155111}` | Altera a rede simulada, desde que não haja operação em processamento. Outra rede bloqueia novas transferências. |
| `POST /api/simulation/reset` | — | Apaga operações, restaura saldos e rede Sepolia e desativa a carteira da conta autenticada. Mantém o login. |

Direções: `mb_to_wallet` e `wallet_to_mb`. Resultado simulado opcional: `confirmed`, `failed` ou `timeout`; o padrão é confirmação. A liquidação é elegível aproximadamente dois segundos após criar a operação, conforme `settlesAt`, e ocorre na chamada explícita a `/api/simulation/advance`. Ler `/api/state` não liquida operações.

`timeout` exercita uma expiração fictícia com estorno e termina como `failed`. Não representa observação de blockchain: em Privy, timeout pós-envio retém a reserva.

As rotas acima exigem sessão, exceto a leitura de estado anônimo e as rotas de autenticação. Envie corpos com `Content-Type: application/json`, com no máximo 4 KB. `Idempotency-Key` aceita de 8 a 128 caracteres em `[A-Za-z0-9._:-]`; reutilizar a chave com outro valor normalizado, direção ou resultado simulado devolve conflito `409`.

## Exemplo a partir da interface autenticada

Execute no console do navegador aberto nesta aplicação, após solicitar o código, entrar e ativar a carteira. Cada nova intenção de transferência recebe uma chave. Para repetir a mesma intenção após uma interrupção de rede, reutilize a chave e o mesmo corpo.

```javascript
const key = crypto.randomUUID();
const response = await fetch('/api/transfers', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Idempotency-Key': key,
  },
  body: JSON.stringify({
    direction: 'mb_to_wallet',
    amount: '125.50',
    outcome: 'confirmed',
  }),
});
const state = await response.json();
console.log(response.status, state);
```

Após `settlesAt`, avance a simulação:

```javascript
const settlementResponse = await fetch('/api/simulation/advance', { method: 'POST' });
console.log(await settlementResponse.json());
```

O primeiro resultado contém a reserva; o segundo, após o prazo, deve mostrar a operação confirmada e o crédito na carteira. Para retornar o valor, crie outra intenção com `direction: 'wallet_to_mb'` e uma nova chave.

## Tipos e regras de valores

`amount` é uma string decimal, nunca um número JSON. Recomenda-se ponto na API, por exemplo `"10.25"`; o parser também aceita `"10,25"`. Não envie separadores de milhar nem notação exponencial. A regra adotada é truncar em duas casas antes de validar; a divergência do TAP está registrada em [arquitetura](architecture.md).

`amountMicros`, os campos `*RemainderMicros` e os campos de reconciliação são strings de inteiros, apropriadas para conversão com `BigInt`. Não use `parseFloat` ou `Number` no caminho do saldo. Consulte o contrato TypeScript para distinguir valores decimais de unidades mínimas.

O objeto `balances` separa disponível e reservado para conta custodial e carteira. `reconciliation.balanced` deve continuar verdadeiro durante processamento, confirmação e falha; `differenceMicros` deve ser `"0"`.

Cada `Transaction` expõe `id`, sentido, valor, status, resultado simulado, horários e chave de idempotência. `simulationId` é um identificador de simulação. No modo simulado, `hash`, `txHash`, `explorerUrl`, `fromAddress`, `toAddress`, `amountUnits`, `signatureRequest` e `submittedAt` são sempre `null`. O `BridgeState` inclui `mode` (`"simulated"` ou `"privy"`) e `privyAppId` (nulo no modo simulado).

O helper `splitMicros` e os campos de excedente preservam valores com seis casas, com testes, mas não há endpoint de importação de recebimentos on-chain neste modo. Todos os envios criados pela API são normalizados para duas casas.

Erros usam o formato:

```json
{"error":{"code":"CODIGO_DO_ERRO","message":"Descrição do problema e recuperação."}}
```

Trate códigos HTTP de erro antes de interpretar uma resposta como `BridgeState`. Não atualize o saldo local de forma otimista; substitua-o pelo estado recebido da API.

## Modo Privy — PoC Sepolia

Ativado com `WALLET_PROVIDER=privy`. Exige no servidor `PRIVY_APP_ID`, `PRIVY_APP_SECRET`, `PIMLICO_API_KEY`, `ALCHEMY_RPC_URL`, `CONFIRMATION_RPC_URL`, `MOCK_USDC_ADDRESS`, `TREASURY_ADDRESS` e `TREASURY_PRIVATE_KEY`. Sem configuração, operações on-chain respondem `503 MISSING_CONFIG`, citando somente nomes das variáveis. O modo simulado não exige esses serviços.

Antes de prosseguir, retenha o perfil privado descrito no [guia POSIX/Windows](reproduzir-localmente.md#ambiente-e-modo-dos-comandos). Use `npm run poc:profile -- --profile "$PROFILE" -- preflight` (offline), depois `diagnose` (somente leitura dos serviços autorizados) e `dev`, ou `build`/`start` com perfil de produção. Todos os reinícios usam o mesmo caminho absoluto: modo, SQLite, ambos RPCs, token e tesouraria são fixados antes do Next, vencendo shell e `.env`. Nenhum check comprova liquidação futura ou autentica Privy.

Reconciliação: `npm run reconcile:onchain -- --profile "$PROFILE"`, com o mesmo arquivo retido. Não lê `.env`, descobre processo ativo, migra, escreve ou exige chave privada. Confere identidade/binding e exige contas comparáveis. Retornos: 0 igualdade atribuível ao token único; 1 divergência numérica; 2 alvo/configuração inválida, ausência de contas, histórico misto/indeterminado ou saldo da wallet não explicado. Não é contabilidade multiativo nem prova de solvência. A suíte opt-in separada usa `development` por padrão ou `production` explícito; configuração habilitada inválida falha, não vira skip.

**Account abstraction (ERC-4337):** a EOA embedded Privy é somente dona/assinante. O endereço operacional é a **Coinbase Smart Account** (`toCoinbaseSmartAccount` do viem 2.58.8, `version: "1"`, **EntryPoint v0.6** `0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789`), derivada no servidor. Sem paymaster: a smart account paga gas com ETH Sepolia.

Parâmetros opcionais (milissegundos):

| Variável | Padrão | Efeito |
| --- | --- | --- |
| `POC_OBSERVATION_TIMEOUT_MS` | `900000` (15 min) | Três usos: prazo desde a criação para preparação durável interrompida comprovadamente pré-envio, sem bytes/hash, em `processing` (`failed`/estorno); prazo de observação desde `submittedAt` (ou criação histórica) para `unknown`/reserva mantida; intervalo de nova observação AA após esgotar o orçamento vitalício. Não expira trabalho já assinado em fila nem autoriza estorno pós-envio. |
| `POC_SIGNATURE_TIMEOUT_MS` | `600000` (10 min) | Expira somente espera durável por assinatura ainda não recebida, comprovadamente pré-envio (`failed`/estorno). Fila assinada não é espera de assinatura. Ausência de hash não prova ausência de envio: legado ambíguo permanece reservado/manual. |
| `POC_RECONCILE_INTERVAL_MS` | `5000` | Intervalo do worker de reconciliação em segundo plano. |

### Estados

| Status | Significado | Reserva |
| --- | --- | --- |
| `processing` | Processamento simulado ou preparação da tesouraria, **não transmissão**. | Mantida |
| `awaiting_user_signature` | Reserva durável aguarda assinatura do browser ainda não recebida; expõe `signatureRequest`. | Mantida |
| `submitted` | Pode ser apenas payload/hash persistidos e enfileirados. Não prova tentativa, ACK, propagação ou confirmação. Consulte `broadcastState`. | Mantida |
| `unknown` | Pré-condição temporariamente indisponível, trabalho em fila, limite AA, pós-envio inconclusivo ou legado ambíguo; observar ou reconciliar conforme proveniência. | Mantida |
| `confirmed` | Evidência semântica concordante nos dois RPCs, receipt canônico <= checkpoint comum `safe`, vínculo e `Transfer` quando aplicáveis. | Consumida, destino creditado |
| `failed` | Erro ou prazo de preparação interrompida comprovadamente pré-envio, prazo durável sem assinatura recebida, falha on-chain atribuída finalizada ou resultado fictício do simulador. Legado ambíguo mantém reserva mesmo sem hash. | Devolvida à origem |

Antes de `awaiting_user_signature`, os dois leitores precisam corroborar chain ID, bytecode e seis decimais do token fixado. Essa proveniência é privada, não um campo de `Transaction` ou do certificado. AA já corroborada dispensa novas leituras redundantes antes de enviar; atestação antiga baseada apenas no primário não basta. Sem prova corroborada, o preflight valida nos dois e o claim a persiste antes do efeito externo, sem gastar tentativa em falha.

`submitted` com ACK ou receipt ainda abaixo do checkpoint comum `safe` continua inconclusivo; `unknown` é outro resultado inconclusivo válido após o prazo. Em ambos, verifique saldo **do ledger** sem liquidação, reserva intacta, operação correta e ausência de `settledAt`. Não exija saldo externo inalterado: mineração pode preceder a liquidação local.

### Endpoints

| Método e rota | Corpo JSON | Resultado |
| --- | --- | --- |
| `POST /api/wallet/link` | `{"privyAccessToken":"<token do SDK Privy>","expectedSessionId":"<sessionId capturado antes do login/token Privy>"}` | Exige a mesma sessão do início da intenção (`409 SESSION_CHANGED` se divergente). O servidor valida a identidade Privy, obtém a EOA embedded, deriva a smart account e revalida a sessão antes de gravar ambas. Não aceita endereço do cliente. No simulado: `409 PRIVY_DISABLED`. |
| `POST /api/transfers` | `{"direction":"mb_to_wallet","amount":"12.50"}` | Exige `Idempotency-Key` e wallet vinculada; recusa `outcome`. MB → wallet prepara e persiste a transação assinada antes do envio pelo worker. Wallet → MB retorna `awaiting_user_signature` com `signatureRequest`. |
| `POST /api/transfers/{id}/rpc` | JSON-RPC `eth_sendUserOperation` | Valida e registra a operação assinada e devolve seu hash. O worker transmite e observa. |
| `POST /api/transfers/{id}/submission` | `{"userOpHash":"0x…64 hex"}` | Recupera o hash de uma operação legada. Repetir um hash já associado é idempotente. |
| `POST /api/rpc` | Request JSON-RPC 2.0 ou lote (até 20) | Proxy do browser para bundler/RPC; ver abaixo. |
| `POST /api/reconciliation/advance` | — | Observa as operações pendentes da conta e devolve `BridgeState`. Disponível nos dois modos. |
| `POST /api/wallet/activate` | — | No modo privy: `409 WALLET_LINK_REQUIRED`, apontando para `/api/wallet/link`. |
| `POST /api/simulation/*` | — | No modo privy: `403 SIMULATION_DISABLED`. |

### Proxy JSON-RPC `POST /api/rpc`

Permite ao browser usar `http("/api/rpc")` como transporte do viem (public client e bundler client) sem conhecer `PIMLICO_API_KEY` nem `ALCHEMY_RPC_URL`.

- Exige sessão (`mb_demo_session`, mesmo cookie das demais rotas; `401 UNAUTHORIZED`), mesma origem e `WALLET_PROVIDER=privy` (`409 PRIVY_DISABLED`). Corpo `application/json` de no máximo 64 KB (`413 BODY_TOO_LARGE`). Até 240 chamadas por minuto por conta, contando cada item de lote (`429 RATE_LIMITED`). Configuração ausente: `503 MISSING_CONFIG`.
- Métodos encaminhados ao **Pimlico** (Sepolia): `eth_estimateUserOperationGas`, `eth_getUserOperationReceipt`, `eth_getUserOperationByHash`, `eth_supportedEntryPoints`, `pimlico_getUserOperationGasPrice`.
- Métodos encaminhados ao **Alchemy** (Sepolia): `eth_chainId`, `eth_call`, `eth_getCode`, `eth_getBalance`, `eth_blockNumber`, `eth_estimateGas`, `eth_gasPrice`, `eth_maxPriorityFeePerGas`, `eth_feeHistory`, `eth_getTransactionCount`, `eth_getBlockByNumber`, `eth_getTransactionReceipt`.
- Qualquer outro método (ex.: `eth_sendRawTransaction`, `debug_*`) responde erro JSON-RPC `-32601`. Request malformado: `-32600`; `params` que não seja lista: `-32602`.
- `eth_sendUserOperation` e `eth_estimateUserOperationGas` exigem `params[0].sender` igual à smart account vinculada à sessão e `params[1]` igual ao EntryPoint v0.6; caso contrário respondem `{"code":-32602,"message":"SMART_ACCOUNT_MISMATCH: …","data":{"code":"SMART_ACCOUNT_MISMATCH"}}` sem chamar o bundler. O envio só pode ser registrado no endpoint da transferência, que também valida o calldata.
- Erros JSON-RPC do upstream são repassados (código, mensagem e `data`) sem URLs; falha de rede/timeout vira `-32603` genérico. O `id` do cliente é preservado. Respostas JSON-RPC usam HTTP 200; erros de sessão/configuração usam o formato `{"error":{"code","message"}}` com o status HTTP indicado.

### Contrato JSON no modo privy

```ts
// BridgeState.wallet
{
  active: boolean,                 // true somente com smart account e EOA dona vinculadas
  address: string | null,          // Coinbase Smart Account (endereço operacional)
  ownerAddress: string | null,     // EOA embedded Privy (dona/assinante)
  simulated: false,
  smartAccount: { type: "coinbase", entryPoint: "0.6" } | null,
}
// No modo simulado: { active, address /*fictício*/, ownerAddress: null, simulated: true, smartAccount: null }

// Transaction
{
  status: "processing" | "awaiting_user_signature" | "submitted" | "unknown" | "confirmed" | "failed",
  broadcastState?: "queued" | "attempted" | "acknowledged" | "observed" | null,
  // queued: assinado/persistido; attempted: claim, não prova propagação;
  // acknowledged: ACK validado, não confirmação; observed: decisão on-chain verificada.
  // null/ausente: histórico sem proveniência; expiração pré-envio não vira observed.
  userOpHash: string | null,      // wallet_to_mb: hash da UserOperation (0x… minúsculo)
  txHash: string | null,          // mb_to_wallet: tx da tesouraria; wallet_to_mb: bundle após confirmação independente
  hash: string | null,            // igual a txHash (compatibilidade)
  explorerUrl: string | null,     // https://sepolia.etherscan.io/tx/<txHash>, quando txHash é conhecido
  fromAddress: string | null,     // tesouraria (mb_to_wallet) ou smart account (wallet_to_mb)
  toAddress: string | null,       // smart account (mb_to_wallet) ou tesouraria (wallet_to_mb)
  amountUnits: string | null,     // inteiro com 6 decimais, ex. "12500000" = 12,50
  submittedAt: string | null,     // ISO do registro durável/hash; não comprova transmissão
  signatureRequest: {             // somente em awaiting_user_signature
    chainId: 11155111,
    token: string,                // contrato fixado na reserva, não a configuração atual
    to: string,                   // tesouraria (destino do transfer)
    amountUnits: string,
    smartAccount: string,         // sender esperado da UserOperation
    ownerAddress: string,         // EOA que assina
    entryPoint: "0.6",
  } | null,
}
```

`BridgeState.mode` é `"privy"` e `BridgeState.privyAppId` traz o App ID público (nunca o segredo).

### Fluxo `wallet_to_mb` no browser

```javascript
const state = await (await fetch('/api/transfers', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
  body: JSON.stringify({ direction: 'wallet_to_mb', amount: '40.00' }),
})).json();
const tx = state.transactions[0];
const { token, to, amountUnits, smartAccount } = tx.signatureRequest;
// Use http('/api/rpc') no publicClient e http(`/api/transfers/${tx.id}/rpc`) no bundlerClient.
// Derive a Coinbase Smart Account com a EOA Privy e confira account.address === smartAccount.
// Use bundlerClient.sendUserOperation({ account, calls: [...] }) para assinar o transfer.
// O endpoint devolve o hash após gravar a operação assinada. Acompanhe o estado por SSE.
```

A assinatura precisa chegar ao servidor antes de `POC_SIGNATURE_TIMEOUT_MS`. A smart account usa ETH Sepolia para pagar o gas, inclusive no primeiro deploy.

### Observação, expiração e retomada

- O servidor persiste payload/hash antes de transmitir (`queued`). `preflightBroadcast` é somente leitura e verifica configuração/dependências/token **antes** do claim; falha nele não consome tentativa. Só depois o claim atômico (`attempted`) autoriza o efeito externo. Um claim não prova propagação; ACK validado (`acknowledged`) não prova inclusão. São **três tentativas totais vitalícias AA por payload**; reinício/ACK não renovam orçamento nem removem bytes. No limite, remove bytes e observa em `unknown`, com backoff de `POC_OBSERVATION_TIMEOUT_MS`. Legado sem orçamento conhecido não retransmite; tesouraria tem política separada.
- O token é persistido na reserva e usado na assinatura, validação, preparação, broadcast, observação e vínculo à captura assinada. Ausência temporária da chave original do emissor bloqueia a recuperação autenticada; restaurá-la com o binding permite retomar a fase elegível, preservando clocks e proveniência, inclusive payload de tesouraria retido. Não reinicia orçamento nem revive envio legado. Sem token autenticado recuperável, permanece manual, sem liquidação, estorno ou envio automático.
- Backup que só repete o marcador não é fase original. Motivo histórico explícito, token autenticado e localizador válido retomam observação mesmo quando só o agendamento ficou bloqueado em versão anterior. Sem fase/motivo comprovados, inclusive `NULL`, permanece manual; perda temporária de chave ou backup antigo não altera essa decisão. Não renova horários, orçamento nem atribui falha legada.
- `verifyTransfer([readerA, readerB], expected)` exige concordância semântica da evidência Ethereum canônica: normaliza opcionais/derivados equivalentes e tipos hex por valor (`0x2`/`0x02`), sem aceitar tipo malformado, desconhecido ou conflitante. Cada cabeça `safe` deve ser coerente; checkpoint comum = `min(safeA.number, safeB.number)`, hash canônico corroborado em ambos. Receipt canônico nos dois e não posterior ao checkpoint. Não exige pontas iguais. Vale para confirmar **e** atribuir falha finalizada; divergência/erro mantém `pending`, sem bypass.
- As URLs exigem HTTPS e origens normalizadas distintas (case, ponto final DNS, porta padrão, credenciais e caminhos não distinguem origem). O operador escolhe provedores operacionalmente independentes; conluio ou erro comum permanece limite.
- Em AA, `handleOps` canônico completo deve corresponder às operações e eventos ordenados do bundle; o alvo precisa ter hash/sender exatos e seu próprio segmento de execução. `success: true` exige o `Transfer` reservado; `success: false` só permite estorno de reserva durável atribuída pelo payload assinado. Legado só por hash não estorna automaticamente; confirmação positiva exige vínculo suficiente e token conhecido. `handleAggregatedOps` permanece indeterminado.
- Candidato atual e histórico inconclusivo são privados e preservados em substituições/restarts/migrações. São verificados **antes** do lookup ao bundler, que não bloqueia uma decisão terminal já corroborada. Se inconclusivos, nova dica é extraída do retorno bruto e persistida antes de sua verificação, sem depender de campos acessórios. Só decisão terminal verificada publica `txHash`. Revert genérico de bundle, ACK ou receipt ausente/divergente não confirmam nem estornam.
- A liquidação é um único `UPDATE` protegido pelo status atual; o saldo só se move quando esse `UPDATE` altera exatamente uma linha. Observações simultâneas da mesma operação no mesmo processo são evitadas.
- `user_op_hash` é único (índice parcial); `tx_hash` é único apenas para envios diretos da tesouraria, pois um bundle pode carregar várias UserOperations.
- `POC_OBSERVATION_TIMEOUT_MS` cobre a preparação durável interrompida comprovadamente pré-envio em `processing` sem bytes/hash (estorno após o prazo), a observação vencida desde o registro durável (reserva mantida em `unknown`) e o backoff de observação após o limite AA. Assinatura não recebida usa `POC_SIGNATURE_TIMEOUT_MS` só no pré-envio durável. Trabalho já assinado em fila não expira por nenhum prazo de assinatura/preparação. Pós-envio inconclusivo nunca estorna por tempo; falha atribuída deve ser finalizada. Legado ambíguo permanece manual, mesmo sem hash. `timeout` com estorno fictício pertence só ao simulador.
- `reconcileAll()` processa as pendências de todas as contas; no modo privy, um worker em segundo plano o executa no boot e a cada `POC_RECONCILE_INTERVAL_MS`. O boot não aguarda saúde RPC: continua apto a guardar pistas e recuperar trabalho já autorizado. A preparação de novas AA valida rede/contrato antes da assinatura; nenhuma fonte única autoriza liquidação.
- Mensagens de erro de RPC/bundler são reduzidas antes de persistir/expor; URLs (que podem conter chave de API) são omitidas.

### Atualização em tempo real — `GET /api/events` (SSE)

- Server-Sent Events autenticado pelo cookie `mb_demo_session` (sem sessão ⇒ 401). Disponível nos dois modos.
- Ao conectar, envia `event: state` com o mesmo JSON de `GET /api/state`; depois envia um novo `event: state` sempre que o estado da conta muda. Estados idênticos ao último enviado são descartados.
- Gatilhos: cada transferência processada pelo worker de reconciliação/`advance()` e cada ação autenticada na API (transferência, submissão de `userOpHash`, vínculo de wallet, simulação). Mudanças feitas em outra aba chegam por aqui.
- `retry: 3000` orienta a reconexão automática do `EventSource`; um comentário `: ping` a cada 15 s mantém a conexão viva.
- A interface usa o SSE no modo privy e só volta ao polling de `POST /api/reconciliation/advance` enquanto a conexão estiver caída. No modo simulado o polling de `/api/simulation/advance` continua, pois é ele que avança a simulação.
- Limitação: o barramento de eventos é em memória (um processo). Com várias réplicas seria necessário um pub/sub externo (ex.: PostgreSQL `LISTEN/NOTIFY` ou Redis).

### Limitações conhecidas da PoC

Operações sem recibo podem exigir [reconciliação manual](security.md#limitações-conhecidas-reconciliação-manual). A PoC usa uma única instância com SQLite.

Os pontos de código são `src/lib/wallet/wallet-provider.ts` (contrato do provider e modo simulado), `src/lib/wallet/privy-wallet-provider.ts` (tesouraria, observação e vinculação Privy), `src/lib/chain/` (viem; `smart-account.ts` deriva a smart account e lê receipts de UserOperation), `src/lib/server/rpc-proxy.ts` (proxy JSON-RPC), `src/lib/domain/ledger.ts` (estados, reserva, liquidação, worker) e `src/app/api/[...path]/route.ts` (rotas).

## Comprovante privado e integração do avaliador

O comprovante não substitui `Transaction.status` nem prova liquidação. Registre a referência `expected` e o fingerprint no detalhe da operação antes de gerar o certificado; entregue a referência e a chave pública por canal previamente confiado. A [CLI independente](../README.md#comprovante-privado-da-reserva) verifica sem sessão, banco ou chave privada. Código 0 significa aceito; 1 significa inválido/divergente; 2 significa falha operacional, nunca aceitação.

A garantia combina autenticidade da captura assinada, integridade pública, relação privada do circuito e vínculo ao contexto esperado. Não inclui solvência, reservas bancárias, passivos completos, liquidação/lastro on-chain, identidade econômica, honestidade pré-assinatura do servidor ou auditoria formal. Não reconstrua capturas ausentes a partir dos saldos atuais.
