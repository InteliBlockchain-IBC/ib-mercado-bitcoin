# Arquitetura — MB Wallet Bridge

**Projeto:** MB Wallet Bridge — PoC acadêmica Mercado Bitcoin × Inteli Blockchain

**Prazo da PoC:** 27/11

**Rede:** Ethereum Sepolia (`chainId: 11155111`)
**Escopo:** movimentação de Mock USDC entre uma conta custodial simulada e uma embedded smart account do usuário.

## 1. Visão Geral

O MB Wallet Bridge demonstra uma ponte contábil entre dois domínios de saldo do mesmo usuário:

- **conta custodial simulada:** saldo interno persistido pelo ledger;
- **wallet:** saldo tokenizado em uma smart account ERC-4337 na Sepolia.

A transferência nunca é considerada concluída pelo simples envio de uma operação. O ledger primeiro reserva o saldo da origem, registra a operação e só liquida o crédito no destino depois de verificar no servidor a evidência on-chain: o receipt da transação da tesouraria (`mb_to_wallet`) ou, em `wallet_to_mb`, a transação RPC do bundle dirigida ao EntryPoint v0.6 por `handleOps`, com o `UserOperationEvent` exato e o `Transfer` no segmento da operação. O bundler apenas ajuda a localizar o bundle. Falha comprovada provoca estorno integral da reserva; ausência ou ambiguidade mantém a reserva em observação.

Tanto confirmação quanto falha on-chain atribuída exigem dois leitores: `ALCHEMY_RPC_URL` (A) e `CONFIRMATION_RPC_URL`. `verifyTransfer([readerA, readerB], expected)` exige concordância semântica da evidência Ethereum canônica (chain ID, transação, receipt e eventos), normalizando representações opcionais/derivadas equivalentes, sem aceitar conflitos ou evidência obrigatória ausente. Cada cabeça `safe` precisa ser coerente. O checkpoint comum é `min(safeA.number, safeB.number)`, com hash canônico corroborado nos dois leitores; o bloco do receipt deve ser canônico em ambos e não posterior ao checkpoint. Não exige pontas iguais. Ausência, divergência ou indisponibilidade mantém `pending`. Pode levar minutos, sem bypass. HTTPS e origens normalizadas distintas são o mínimo validado; o operador seleciona provedores operacionalmente independentes. Conluio ou erro comum permanece um limite.

O sistema não integra sistemas privados do Mercado Bitcoin, ativos reais, mainnet, câmbio ou chaves exportáveis. O contrato usado é um Mock USDC de seis casas decimais, destinado somente à Sepolia.

### Decisões arquiteturais

| Decisão | Resultado |
| --- | --- |
| Ledger é a fonte de verdade da conta custodial | A UI e a wallet não alteram saldos internos diretamente. |
| Reserva antes da chamada on-chain | Não há gasto concorrente do mesmo saldo enquanto a UserOperation está pendente. |
| Liquidação somente por receipt validado | O `userOpHash` ou o `txHash`, isoladamente, não dão direito a crédito. |
| Interface `WalletProvider` | O domínio não depende de Privy, viem, RPC ou bundler. |
| `bigint` e unidades inteiras | Não há `number` nem ponto flutuante para valores monetários. |
| EOA embedded é dona/assinante; smart account é a conta operacional | A EOA do Privy não é exportada nem manipulada pelo backend; saldos, origem e destino on-chain usam o endereço da smart account. |
| Segredos de infraestrutura só no servidor | O browser fala com bundler/RPC por `POST /api/rpc` (proxy com allowlist); `PIMLICO_API_KEY` e `ALCHEMY_RPC_URL` nunca chegam ao cliente. |

## 2. Stack e Justificativas

| Camada | Tecnologia | Justificativa |
| --- | --- | --- |
| Aplicação web | Next.js 16, React 19, TypeScript 7 | App Router, rotas HTTP e tipagem para concentrar UI e API na PoC. |
| Autenticação e EOA | `@privy-io/react-auth` | Login por e-mail e EOA embedded sem expor chave privada à aplicação. |
| Cliente Ethereum | `viem` | Clientes tipados para RPC, assinatura e codificação ABI. |
| Account abstraction | `viem/account-abstraction` | Criação de Coinbase Smart Account e envio de UserOperations ERC-4337. |
| Smart account | `toCoinbaseSmartAccount` (viem 2.58.8, `version: "1"`), **EntryPoint v0.6** (`0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789`) | Endereço contrafactual determinístico e modelo ERC-4337 para a PoC. |
| Bundler | Pimlico, plano gratuito, Sepolia | Recebe e propaga UserOperations ao EntryPoint. Não é paymaster. Acessado pelo servidor (observação) e pelo browser via proxy `/api/rpc`. |
| RPC | Alchemy (A) e segundo provedor Sepolia | A atende preparação e proxy; os dois leitores separados precisam concordar para uma decisão on-chain terminal. |
| Persistência atual | `node:sqlite` / SQLite | Dependência operacional mínima e transações locais atômicas. |
| Persistência futura | PostgreSQL | Concorrência, observadores em múltiplas réplicas e operação publicada. |
| Token de teste | Solidity, OpenZeppelin, Foundry | Mock USDC ERC-20 auditável, testável e com `decimals = 6`. |

O usuário paga o gas da devolução (`wallet_to_mb`): a smart account deve receber ETH de faucet em Sepolia antes do envio (o primeiro envio também implanta a conta via `initCode`). Não há `paymaster`, patrocínio de gas ou fallback para rede principal. O envio `mb_to_wallet` é uma transação comum da tesouraria (EOA do servidor), que paga o próprio gas.

Os pins de compatibilidade AppKit usados com Privy devem ser mantidos explicitamente junto do lockfile. Atualizar SDKs não autoriza removê-los sem validar autenticação e assinatura; um audit sem achados não certifica a segurança da integração.

## 3. Diagrama de Componentes

```text
 ┌──────────────────────────────── Browser ────────────────────────────────┐
 │  React / Next.js                                                        │
 │  Privy: login por e-mail + EOA embedded (dona/assinante)                │
 │  viem: toCoinbaseSmartAccount(owner = EOA) + bundler client             │
 │       │ assina a UserOperation           │ JSON-RPC (sem chaves)         │
 └───────┼──────────────────────────────────┼──────────────────────────────┘
         │ REST (sessão)                    │ POST /api/rpc (sessão, allowlist)
         ▼                                  ▼
 ┌────────────────── Next.js API (servidor) ───────────────────────────────┐
 │ /api/wallet/link: token Privy → EOA → factory.getAddress → smart account │
 │ /api/transfers, /transfers/{id}/rpc, /reconciliation/advance       │
 │ /api/rpc: proxy → Pimlico (métodos 4337) | Alchemy (leituras)           │
 │       │                                                                  │
 │  Ledger (`src/lib/domain/ledger.ts`) ── transação SQL ── SQLite                 │
 │       │                                                                  │
 │  WalletProvider simulated | privy (`src/lib/wallet/privy-wallet-provider.ts`)   │
 │   - tesouraria EOA: MockUSDC.transfer(smartAccount, units)              │
 │   - observação: eth_getUserOperationReceipt + verifyTransfer            │
 └───────┼─────────────────────────────────────────────────────────────────┘
         ▼
 ┌──────────────────── Ethereum Sepolia ───────────────────────────────────┐
 │ Pimlico Bundler ──► EntryPoint v0.6 ──► Coinbase Smart Account          │
 │                                              └──► Mock USDC ERC-20       │
 │ RPC A + confirmação: chain, cabeças safe e checkpoint canônico comum    │
 └─────────────────────────────────────────────────────────────────────────┘
```

A assinatura acontece no browser, onde a EOA embedded está disponível; o browser nunca recebe a chave do Pimlico nem a URL do Alchemy, pois todo JSON-RPC passa pelo proxy autenticado `/api/rpc`. O servidor persiste a intenção, deriva o endereço da smart account, valida a evidência observada e altera o ledger. Nenhum status enviado pelo navegador é aceito como confirmação.

## 4. Camada de Wallet AA ERC-4337

### Papéis

| Ator | Endereço | Assina | Paga gas |
| --- | --- | --- | --- |
| EOA embedded Privy | `wallet.ownerAddress` | UserOperations da smart account (no browser) | — |
| Coinbase Smart Account | `wallet.address` (endereço operacional) | — (valida a assinatura da dona) | Sim, com ETH Sepolia próprio |
| Tesouraria | `TREASURY_ADDRESS` (EOA do servidor) | `MockUSDC.transfer` em `mb_to_wallet` | Sim |

### Vinculação (`POST /api/wallet/link`)

1. O servidor valida o token de acesso com o SDK Privy e obtém a EOA embedded da identidade autenticada (`walletClientType: "privy"`).
2. Deriva a smart account com `deriveSmartAccountAddress(client, ownerEoa)` (`src/lib/chain/smart-account.ts`): `toCoinbaseSmartAccount({ client, owners: [ownerEoa], version: "1" })` e `getAddress()` da factory `0x0ba5ed0c6aa8c49038f819e587e2633c4a9f428a` via `eth_call`. Nada é implantado.
3. Persiste `accounts.wallet_address = smartAccount` e `accounts.owner_address = ownerEoa`. Nenhum endereço do cliente é aceito.

O browser precisa usar exatamente a mesma configuração (`version: "1"`, um único dono, `nonce` 0) para que o endereço calculado lá coincida com o do servidor.

### Fronteira `WalletProvider`

```ts
// src/lib/wallet/wallet-provider.ts (resumo)
export interface WalletProvider {
  readonly mode: "simulated" | "privy";
  activate(accountId: string): string | Promise<string>;      // só simulado
  route(direction, walletAddress, amountCents): TransferRoute; // fixa token/from/to/unidades na reserva
  submit(operation, now): SubmitResult | Promise<SubmitResult>;
  preflightBroadcast?(operation, signedPayload): Promise<{ tokenValidated: true } | void>; // leitura antes do claim
  broadcast?(operation, signedPayload): Promise<void>; // efeito externo, só depois do claim
  observe(operation, now, persistCandidate: (txHash: string) => void): ObservationResult | Promise<ObservationResult>;
  signatureRequest(operation): SignatureRequest | null;
}
```

- `submit` em `mb_to_wallet` prepara a transação assinada; o ledger persiste bytes e hash antes de o worker transmitir. Em `wallet_to_mb`, os dois leitores devem corroborar chain ID, bytecode e seis decimais do token fixado **antes** de oferecer assinatura. Só validação efetivamente corroborada grava proveniência privada reutilizável. Atestação antiga baseada apenas no primário é revalidada antes do claim, sem renovar orçamento; proveniência corroborada sobrevive ao reinício e dispensa leituras redundantes no preflight AA durante indisponibilidade. A política da tesouraria é separada.
- `observe` em `wallet_to_mb`:
  1. tenta o candidato atual e todo o histórico privado de candidatos inconclusivos persistidos, mesmo sem histórico ou com erro do bundler; o bundler pode indicar um novo candidato, nunca uma conclusão;
     Candidatos já persistidos são verificados antes de depender do lookup ao bundler; se um tiver evidência terminal, a operação não aguarda esse lookup. Só se ainda inconclusiva busca uma nova dica: extrai o hash bruto sem formatar campos acessórios e o persiste sincronamente antes de verificar **essa nova dica**. Candidatos conhecidos não são reverificados nessa rodada. Falha de persistência propaga; histórico nunca descoberto continua podendo exigir conciliação manual.
  2. consulta os dois leitores e exige a concordância e o checkpoint comum `safe` descritos acima, calldata canônico completo de `handleOps` no EntryPoint v0.6, operação de hash/sender esperados e eventos canônicos ordenados correspondentes a todas as operações;
  3. aceita o `Transfer(smartAccount → tesouraria, units)` apenas no segmento exato da operação alvo;
  4. substitui o candidato atual sem perder localizadores anteriores ainda inconclusivos; atual e histórico são privados, sobrevivem a reinício e migrações e não integram API/UI. Só promove `tx_hash` público com confirmação ou falha terminal atribuída. `handleAggregatedOps` permanece indeterminado.
- Erros ou evidência insuficiente retornam `pending`; o ledger mantém a reserva. `preflightBroadcast` verifica somente leitura configuração/dependências/token antes do claim; falha nele não gasta tentativa. Só depois o claim atômico autoriza o `broadcast` potencialmente efetivo. AA tem **três tentativas totais vitalícias**; ACK/reinício não zeram contador nem apagam payload. No limite, remove os bytes, mantém `unknown` e observa com backoff de `POC_OBSERVATION_TIMEOUT_MS`. Legado sem proveniência conhecida nunca retransmite automaticamente. Tesouraria tem política separada.

### Browser (resumo)

```ts
const account = await toCoinbaseSmartAccount({ client: publicClient, owners: [privyEoaLocalAccount], version: "1" });
// Use http("/api/rpc") no publicClient e http(`/api/transfers/${id}/rpc`) no bundlerClient.
const userOpHash = await bundlerClient.sendUserOperation({
  account,
  calls: [{ to: signatureRequest.token, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer",
    args: [signatureRequest.to, BigInt(signatureRequest.amountUnits)] }) }],
  // Sem paymaster: a smart account paga o gas com ETH Sepolia próprio.
});
```

O componente cliente fica em `src/components/privy/`. Antes de assinar, o browser deve conferir que `account.address === signatureRequest.smartAccount`.

## 5. Ledger e Invariantes

`src/lib/domain/ledger.ts` contém a lógica de negócio: reserva, confirmação, estorno, idempotência e reconciliação. `src/lib/domain/money.ts` centraliza a aritmética. O adaptador de wallet não decide saldo, nem chama SQL.

| Invariante | Regra verificável |
| --- | --- |
| Sem ponto flutuante | Entrada é string decimal; cálculo é `bigint`; valores ERC-20 usam unidades mínimas. |
| Decimais | Mock USDC tem 6 decimais; `1 centavo = 10_000` micros. |
| Conservação | `custodial + custodial_reserved + wallet + wallet_reserved`, incluindo restos em micros, permanece igual ao total inicial. |
| Não negatividade | Saldos disponíveis e reservas nunca ficam abaixo de zero. |
| Reserva exclusiva | Uma transferência em processamento reduz a origem e aumenta apenas a reserva correspondente. |
| Crédito condicionado | O destino é creditado uma única vez e somente depois de receipt on-chain validado. |
| Estorno | `failed` devolve exatamente a reserva à origem e não credita o destino. No simulador, o resultado `timeout` termina como `failed`; após envio on-chain, timeout de observação mantém `unknown` e a reserva, sem estorno. |
| Idempotência | `(account_id, idempotency_key)` é único; reaplicação retorna a mesma transferência. |
| Hash único | `user_op_hash`, quando existente, é único (índice parcial). `tx_hash` é único para envios diretos da tesouraria; em `wallet_to_mb` ele pode se repetir, pois um bundle pode conter várias UserOperations legítimas — a unicidade da devolução é garantida pelo `user_op_hash`. |

O token é persistido em `token_address` junto da reserva e usado na assinatura, preparação da tesouraria, envio, observação e vínculo da captura autenticada. Trocar `MOCK_USDC_ADDRESS` não altera operações históricas. Ausência temporária da chave original do emissor bloqueia recuperação autenticada; ao restaurá-la com o binding, retoma a fase elegível de assinatura, pré-envio ou observação, sem reiniciar relógios/orçamento e sem reviver envio legado. Token irrecuperável permanece manual: não liquida, estorna nem transmite automaticamente. Payload de tesouraria retido deve retomar seu tratamento elegível, não bloquear indefinidamente trabalho posterior.

Um histórico que contém apenas o marcador de bloqueio não ganha uma fase presumida. Motivo histórico explícito, token autenticado e localizador válido permitem retomar observação, inclusive quando o token já foi recuperado por uma versão anterior e o agendamento ficou na sentinela. Sem fase ou motivo comprovados, a classificação é manual: motivo ausente (`NULL`) não é convertido em bloqueio histórico. Decisões manuais sobrevivem à falta temporária de chave e prevalecem sobre backups antigos. Criação, submissão e orçamento não são renovados.

O boot Next inicia o reconciliador sem aguardar saúde dos RPCs. Isso permite persistir pistas e recuperar trabalho já autorizado durante indisponibilidade; não significa prontidão para novas operações ou liquidação. A preparação de novas AA valida rede e contrato antes de oferecer assinatura. Crédito e estorno continuam exigindo os dois leitores e o checkpoint `safe`.

Em micros, a reconciliação é:

```text
((custodial_cents + custodial_reserved + wallet_cents + wallet_reserved) * 10_000)
+ custodial_remainder_micros
+ wallet_remainder_micros
= initial_micros
```

Cada mudança composta de saldo e estado ocorre na mesma transação SQLite (`BEGIN IMMEDIATE`). Rede não fica dentro dessa transação: persistir intenção/reserva, payload assinado e hash antes da transmissão; depois observar por worker recuperável após reinício.

## 6. Fluxos de Transferência

### Estados da transferência

```text
mb_to_wallet: reserva ─► processing (preparação, NÃO transmissão)
               ├─ erro ou prazo de preparação durável interrompida pré-envio ─► failed
               └─ bytes/hash persistidos ─► submitted (fila assinada)
wallet_to_mb: reserva ─► awaiting_user_signature
               ├─ prazo durável sem assinatura recebida ─► failed
               └─ payload/hash persistidos ─► submitted (fila assinada)
fila ─► preflight somente leitura ─► claim atômico ─► broadcast ─► ACK possível
         └─ erro: sem gastar tentativa, reserva mantida
observação independente ─► evidência dual + bloco canônico <= checkpoint safe comum
               ├─ sucesso atribuído ─► confirmed
               ├─ falha atribuída finalizada ─► failed
               └─ inconclusiva / prazo pós-registro / limite AA ─► unknown ─► observar
legado ambíguo ou token irrecuperável ─► unknown / reconciliação manual, sem estorno
```

| Estado | Reserva | Saldo destino | Evidência persistida |
| --- | --- | --- | --- |
| `processing` | Mantida | Não altera | Preparação da tesouraria ou processamento simulado; não prova transmissão. |
| `awaiting_user_signature` | Mantida | Não altera | Reserva durável sem assinatura recebida; prazo próprio. |
| `submitted` / `unknown` | Mantida | Não altera | Pode ser fila assinada, claim, ACK ou observação inconclusiva. `broadcastState` distingue `queued`, `attempted`, `acknowledged` e `observed`; ACK não é requisito para observação terminal. Histórico sem proveniência pode ser nulo. Claim/ACK não provam propagação. Candidatos e histórico AA são privados. |
| `confirmed` | Consome | Crédito único | Evidência concordante dos dois RPCs, receipt canônico <= checkpoint comum `safe`. |
| `failed` | Devolve à origem | Não altera | Erro de preparação ou prazo durável comprovadamente pré-envio, assinatura não recebida no prazo durável, ou falha on-chain atribuída e finalizada. Legado ambíguo mantém reserva mesmo sem hash. |

`POC_OBSERVATION_TIMEOUT_MS` (15 min) tem três usos: (1) desde `createdAt`, expira preparação durável interrompida em `processing` sem bytes/hash, comprovadamente pré-envio; (2) desde `submittedAt` (ou `createdAt` histórico), marca observação vencida como `unknown`, conservando a reserva; (3) determina o próximo intervalo de observação AA após o limite vitalício. `POC_SIGNATURE_TIMEOUT_MS` (10 min) vale só para espera durável de assinatura não recebida. Fila assinada não é preparação interrompida nem espera por assinatura. Nenhum timeout pós-envio estorna; o resultado `timeout` com estorno é fictício, exclusivo do simulador. O worker acorda a cada `POC_RECONCILE_INTERVAL_MS`, mas respeita o agendamento de cada operação.

### MB → Wallet

1. A API valida sessão, Sepolia, smart account vinculada, valor e `Idempotency-Key`.
2. Em uma transação SQL: `custodial_cents -= X` e `custodial_reserved += X`; cria `transfer` em `processing` com `from = tesouraria`, `to = smartAccount`.
3. Fora da transação SQL, a tesouraria (EOA do servidor) assina `MockUSDC.transfer(smartAccount, X * 10_000)`. O servidor persiste a transação assinada e o `txHash` antes de o reconciliador transmitir.
4. O reconciliador chama `verifyTransfer` com ambos os leitores (receipt e `Transfer` exatos, bloco canônico não posterior ao checkpoint `safe` comum).
5. Se confirmado: `custodial_reserved -= X`, `wallet_cents += X`.
6. Se falhar de forma comprovada: `custodial_reserved -= X`, `custodial_cents += X`; grava o motivo.

### Wallet → MB

1. A API valida sessão, Sepolia, smart account vinculada, valor e `Idempotency-Key`.
2. Em SQL: `wallet_cents -= X`, `wallet_reserved += X` e registro de preparação. Depois da validação corroborada do token, a operação aguarda assinatura e expõe `signatureRequest`; preparação ainda não é transmissão.
3. No browser, a EOA embedded assina a UserOperation da smart account com `MockUSDC.transfer(TREASURY_ADDRESS, X * 10_000)`; o browser registra a operação assinada em `POST /api/transfers/{id}/rpc`. O servidor calcula e persiste o `userOpHash` e o reconciliador transmite ao bundler.
4. O reconciliador verifica primeiro candidatos privados nos dois RPCs e pode liquidar sem aguardar o bundler. Se faltarem evidências conclusivas, consulta o bundler e persiste qualquer nova dica antes de verificá-la. Sempre exige a evidência completa e `safe` da seção 4.
5. Se confirmado: `wallet_reserved -= X` e `custodial_cents += X`; grava `tx_hash`.
6. Só estorna diante de falha atribuída finalizada ou assinatura não recebida no prazo em operação durável comprovadamente pré-envio. Pós-envio inconclusivo e legado ambíguo, mesmo sem hash, retêm a reserva; o `timeout` com estorno existe apenas no simulador.

## 7. Segurança e Restrições

| Área | Controle |
| --- | --- |
| Rede | Aceitar exclusivamente Sepolia (`11155111`); rejeitar qualquer chain diferente. |
| Chaves | Nunca exportar a chave Privy; o backend não recebe a chave da EOA do usuário. |
| Gas | Sem paymaster. Cada smart account precisa de ETH de faucet antes da operação. |
| Token | Validar `MOCK_USDC_ADDRESS`, bytecode/ABI esperado, 6 decimais e logs `Transfer`. |
| Destinos | Em `wallet_to_mb`, aceitar somente `TREASURY_ADDRESS` e `sender` igual à smart account vinculada; em `mb_to_wallet`, somente a smart account vinculada ao usuário. |
| Proxy JSON-RPC | `/api/rpc` exige sessão e modo privy, aplica allowlist de métodos, limita corpo (64 KB), lote (20) e taxa por conta, e só aceita `eth_sendUserOperation`/`eth_estimateUserOperationGas` com `sender` = smart account da sessão e EntryPoint v0.6. |
| Confirmação | Não confiar em hash ou callback do cliente; liquidar apenas após receipt e validação independente. |
| Idempotência | Exigir cabeçalho `Idempotency-Key`; proteger por índice único no banco. |
| Autorização | Associar wallet, sessão e transferência ao mesmo `account_id`; nunca aceitar endereço arbitrário no payload. |
| Segredos | Variáveis somente no servidor, sem prefixo público; não registrar chaves, tokens ou conteúdo de assinatura. |
| Escopo | Sem mainnet, paymaster, ativos reais, saque/depósito bancário ou APIs privadas do MB. |

O token de sessão deve ser armazenado com hash, ter expiração e ser invalidado no logout. Endpoints de mutação devem validar entrada no servidor, limitar tentativas e devolver erros sem detalhes de infraestrutura. Para publicação online, adicionar HTTPS, proteção CSRF adequada ao mecanismo de sessão, rate limit, observabilidade e rotação de segredos.

## 8. Variáveis de Ambiente

| Variável | Obrigatória em | Descrição |
| --- | --- | --- |
| `WALLET_PROVIDER` | Sempre | `simulated` para a base local ou `privy` para a integração Sepolia. Falhar ao iniciar para outro valor. |
| `PRIVY_APP_ID` | `privy` | Identificador público da aplicação Privy usado pelo cliente autenticado. |
| `PRIVY_APP_SECRET` | `privy` | Segredo Privy para validar o token de acesso no servidor. |
| `PIMLICO_API_KEY` | `privy` | Chave do bundler Pimlico Sepolia. Somente servidor (observação e proxy `/api/rpc`); nunca `NEXT_PUBLIC_`. |
| `ALCHEMY_RPC_URL` | `privy` | URL HTTPS do RPC Alchemy apontando exclusivamente para Sepolia. Somente servidor. |
| `CONFIRMATION_RPC_URL` | `privy` | Segundo leitor explícito Sepolia HTTPS, origem normalizada distinta de A, com suporte `safe` e consulta canônica por número; independência operacional é responsabilidade do operador. Somente servidor. |
| `MOCK_USDC_ADDRESS` | `privy` | Endereço Sepolia do Mock USDC implantado pela PoC. |
| `TREASURY_ADDRESS` | `privy` | Endereço Sepolia que recebe tokens no fluxo wallet → MB e origina o fluxo MB → wallet. |
| `TREASURY_PRIVATE_KEY` | `privy` | Chave da tesouraria de teste (somente servidor). |
| `MB_DATABASE_PATH` | Simulado: opcional; Privy: fixado pelo perfil | No simulado, padrão `data/bridge.sqlite`. No Privy, o wrapper aplica exclusivamente o `databasePath` absoluto do perfil privado retido. |

No Privy, retenha o mesmo perfil privado para `npm run poc:profile -- --profile "$PROFILE" -- preflight`, `npm run poc:profile -- --profile "$PROFILE" -- diagnose` e `dev` (ou `build`/`start` em produção), reinícios e `npm run reconcile:onchain -- --profile "$PROFILE"`. O perfil fixa SQLite, identidade de binding, ambos RPCs, token e tesouraria; não recapture o alvo de `.env`. Importação exige destino explícito e identidade correspondente. Uma base nova exige binding nesse novo destino e **novo perfil** com o `ledgerId` efetivamente retornado; preserve a base e o perfil anteriores, conforme o [guia operacional](reproduzir-localmente.md#ambiente-e-modo-dos-comandos).

Readiness: `preflight` pelo wrapper usa offline o mesmo `readSepoliaConfig` do runtime (incluindo segundo RPC, origens normalizadas e chave/endereço). `diagnose` pelo mesmo perfil consulta somente leitura Sepolia, `safe`, cabeça canônica e checkpoint comum nos dois leitores, além de contrato, saldos e EntryPoint do bundler, sem endpoints/chaves na saída. Não envia, não autentica Privy e não garante liquidação futura. O simulado continua sem serviços externos nem segundo RPC.

Exemplo de configuração local (não versionar `.env.local`):

```dotenv
WALLET_PROVIDER=simulated
MB_DATABASE_PATH=data/bridge.sqlite

# Habilitar somente após deploy/configuração em Sepolia
# PRIVY_APP_ID=...
# PIMLICO_API_KEY=...
# ALCHEMY_RPC_URL=https://eth-sepolia.g.alchemy.com/v2/...
# CONFIRMATION_RPC_URL=https://sepolia.provedor-independente.example/rpc
# MOCK_USDC_ADDRESS=0x...
# TREASURY_ADDRESS=0x...
```

## 9. Evolução Futura

| Etapa | Mudança | Condição de aceite |
| --- | --- | --- |
| Até o Demo Day | Adaptador Privy/viem com smart account (EntryPoint v0.6), Mock USDC e observador recuperável | Fluxos nos dois sentidos em Sepolia, com sucesso, revert e estorno demonstráveis. |
| Persistência | SQLite → PostgreSQL | Migrações, locks/isolamento equivalentes, índices de idempotência/hash e testes de concorrência. |
| Confiabilidade | Worker de reconciliação e estado `unknown` | Retomada após reinício e tratamento de receipt tardio sem crédito duplicado. |
| Custos | Paymaster após a PoC | Política de patrocínio, limites, antifraude e monitoramento aprovados; não faz parte do prazo atual. |
| Publicação | Deploy online | HTTPS, gestão de segredos, telemetria, rate limit, alertas e banco gerenciado. |
| Produto | Histórico e consulta pública controlada | Modelo de autorização, retenção de dados e observabilidade definidos. |

A migração para PostgreSQL e a publicação não alteram os invariantes do ledger nem a regra central: reservas protegem o saldo; somente uma confirmação on-chain validada permite liquidar o crédito no destino.

## 10. Captura assinada e prova privada

A reserva e sua captura antes/depois são persistidas na mesma transação SQLite. A assinatura autentica os commitments perante uma chave pública previamente confiada; os commitments protegem a integridade pública e o circuito verifica, sem revelar saldos/salts, disponibilidade suficiente, passagem exata para a reserva e conservação dos outros compartimentos. O certificado precisa corresponder ao contexto `expected` guardado pelo avaliador antes da prova.

O verificador independente recebe código/dependências e parâmetros públicos preparados, certificado, chave pública confiada e `expected`; não precisa de sessão, SQLite ou chave privada. A jornada e os comandos estão no [README](../README.md#comprovante-privado-da-reserva).

Essa prova não decide o estado financeiro: atesta a reserva histórica mesmo após falha da transferência. Não prova solvência, reservas bancárias, passivos completos, liquidação/lastro on-chain, identidade econômica, honestidade do servidor antes de assinar ou auditoria formal. Um emissor pode assinar uma captura fictícia coerente; operações sem captura não ganham autenticidade retroativa.
