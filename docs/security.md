# Segurança e limites da simulação

## Uso previsto

Esta aplicação é uma base acadêmica local. No modo simulado, conta, autenticação, carteira, saldos e liquidação usam dados fictícios. Um endereço gerado pelo simulador não equivale a uma carteira controlada pelo usuário. O modo Privy usa smart accounts e Mock USDC na testnet Sepolia; o login da conta MB continua sendo uma demonstração.

O projeto não é uma plataforma oficial do Mercado Bitcoin e não acessa APIs privadas do parceiro. Não está preparado para dinheiro real, mainnet ou exposição pública sem trabalho adicional. O TAP condiciona divulgação pública com marca à autorização do parceiro; a execução local desta base não concede essa autorização.

## Fronteiras de confiança

- Toda entrada da interface é não confiável. A API valida endereço/rede quando aplicáveis, direção, valor, saldo e estado da operação.
- A identidade de demonstração não comprova posse de e-mail. Um código conhecido ou mostrado na tela serve apenas ao roteiro local.
- O login exige solicitação prévia de um desafio de dez minutos, consumido após o uso. A sessão opaca dura 24 horas, é persistida pelo hash do token e usa cookie `HttpOnly`, `SameSite=Strict`; em HTTPS, o cookie de login recebe `Secure`. Isso protege a sessão local, mas não transforma o código fixo em autenticação de produção.
- As rotas de mutação recusam um cabeçalho `Origin` diferente da origem da aplicação. Corpos JSON são limitados a 4 KB. Esses controles não substituem autenticação real nem limitação de tentativas.
- O cliente nunca determina que uma transação foi confirmada em uma blockchain real. Controles de resultado pertencem exclusivamente ao simulador.
- Valores vêm como strings decimais. A conversão para unidades mínimas usa inteiros; rejeite notações ambíguas, valores negativos e resultados iguais a zero.
- Não coloque seed phrases, chaves privadas, tokens de acesso ou credenciais de RPC no frontend, em exemplos versionados ou nos logs. Em particular, `PRIVY_APP_SECRET`, `PIMLICO_API_KEY` e `TREASURY_PRIVATE_KEY` ficam exclusivamente no ambiente do servidor; `NEXT_PUBLIC_` é proibido para esses valores.
- O vínculo completo entre conta, smart account e EOA dona é imutável. Repetir o mesmo par é idempotente; trocar endereços exige intervenção fora desta PoC. Um vínculo antigo sem dona só pode ser completado mantendo a smart account já gravada.
- O stream SSE revalida a sessão antes de enviar estado e nos heartbeats. Logout, expiração ou mudança de conta encerram a conexão; uma sessão revogada não continua recebendo saldos por um stream aberto.

## Integridade do ledger

As operações que reservam, liquidam ou estornam precisam ser atômicas. Uma falha no meio da operação não pode deixar uma reserva sem registro de transferência, nem um crédito sem a baixa correspondente.

A chave de idempotência identifica uma tentativa lógica. Repetir a chave com outro valor ou sentido deve gerar conflito, não reaproveitar silenciosamente a operação anterior. A unicidade do hash confirmado impede que duas requisições distintas creditem o mesmo recebimento.

O destino só recebe crédito depois da confirmação. Uma falha comprovada libera a reserva da origem uma única vez. Recibo ausente, rede divergente ou evento incompatível mantêm a observação; no timeout, o estado passa a `unknown`, sem estorno. A reconciliação inclui as reservas para detectar perdas durante o processamento.

Os testes mínimos devem cobrir saldo insuficiente, valor inválido, truncamento, sucesso nos dois sentidos, falha com estorno, repetição de confirmação, repetição de requisição e conservação do total.

## Antes de conectar Sepolia

Validar no servidor a sessão real e sua associação ao endereço. Permitir apenas `chainId = 11155111`, contrato Mock USDC configurado e os endereços previstos para aquela conta. Na produção, `wallet_to_mb` verifica chain ID, bytecode e `decimals() === 6` do token fixado antes de apresentar assinatura; persiste proveniência privada apenas quando a verificação ocorre. No preflight AA, reutiliza essa prova durável ou valida antes do claim e grava o resultado atomicamente com ele. Registros antigos não ganham essa prova por status/ACK; falha de validação não gasta tentativa nem envia. A tesouraria mantém validação própria. Não confiar apenas no hash informado pelo navegador.

Confirmação e falha on-chain atribuída exigem concordância semântica de dois leitores sobre chain ID, transação, receipt e eventos. Representações opcionais/derivadas equivalentes são normalizadas; conflitos e ausência de evidência obrigatória não são aceitos. Cada cabeça `safe` deve ser coerente. O checkpoint comum é `min(safeA.number, safeB.number)`, com hash canônico corroborado nos dois; receipt canônico em ambos e não posterior ao checkpoint. Não exige pontas iguais. Status desconhecido, divergência ou indisponibilidade mantém `pending`. Pode levar minutos, sem bypass.

As URLs exigem HTTPS e origens normalizadas distintas: case, ponto final DNS, porta 443, credenciais e caminhos não geram independência. `preflight:poc` aplica offline o mesmo validador do runtime, incluindo segundo RPC explícito e chave/endereço. `diagnose:sepolia` consulta Sepolia, suporte `safe`, cabeça canônica por número e checkpoint comum em ambos, além de token/saldos/EntryPoint. É somente leitura, não envia nem imprime endpoints/chaves; não autentica Privy ou garante liquidação futura. O operador seleciona provedores operacionalmente independentes: conluio ou erro comum segue como limite; dois RPCs não equivalem a nó próprio verificado.

Um identificador local não tem prova on-chain. No simulador, `hash` e `explorerUrl` ficam nulos; `simulationId` identifica a operação fictícia. Depois da integração real, construir o link somente para a rede Sepolia e para hashes verificados.

O envio e a observação reais são assíncronos e devem ocorrer fora das transações SQLite que alteram os saldos. Persistir a intenção e sua evidência permite retomar a observação após interrupções. Um callback controlado pelo navegador não substitui esse observador. Enquanto um receipt não puder ser classificado de maneira confiável, manter o estado `unknown` e impedir crédito ou estorno automático.

### Tesouraria e embedded wallet

A tesouraria de teste e a embedded wallet são atores diferentes. A tesouraria assina apenas o fluxo `mb_to_wallet` em ambiente server-side; a embedded wallet do usuário assina, no navegador com o SDK Privy, a UserOperation `wallet_to_mb` executada pela sua smart account. Não derive uma chave de usuário a partir de `accountId`, e-mail, `PRIVY_APP_ID` ou qualquer dado previsível: isso não prova controle da wallet e não é um substituto do signer do Privy.

Na confirmação, validar simultaneamente rede, contrato, sucesso do receipt, assinante/remetente, destinatário, quantidade em seis casas decimais e o evento `Transfer`. A chave de idempotência, o `userOpHash` e o `txHash` precisam de unicidade persistida para que uma observação repetida não liquide duas vezes.

### Account abstraction e proxy JSON-RPC

- A EOA embedded Privy é apenas dona/assinante; o endereço operacional é a Coinbase Smart Account (EntryPoint v0.6), **derivada no servidor** pela factory on-chain a partir da EOA obtida do Privy. Nenhum endereço enviado pelo cliente é gravado.
- `PIMLICO_API_KEY` e `ALCHEMY_RPC_URL` (que contém a chave Alchemy) são lidos somente no servidor. O browser usa `POST /api/rpc`, que nunca devolve URLs upstream nem chaves em respostas ou erros (mensagens são sanitizadas; falhas de rede viram `-32603` genérico). `scripts/poc/sepolia-diagnostics.mjs` também não imprime a chave.
- O proxy exige sessão autenticada, mesma origem e modo privy; aceita apenas a allowlist de métodos (bundler ERC-4337 e leituras). Métodos de escrita direta (`eth_sendRawTransaction`, `eth_sendTransaction`), assinatura e depuração (`debug_*`) respondem `-32601`. Corpo limitado a 64 KB, lote a 20 itens e 240 chamadas/minuto por conta (memória do processo; reinicia com o servidor).
- O proxy verifica se o `sender` corresponde à smart account da sessão e se o EntryPoint é v0.6. Para `eth_sendUserOperation`, o endpoint da transferência também verifica o calldata esperado, calcula o hash e persiste a operação assinada antes de o worker enviá-la.
- Leituras (`eth_call`, `eth_getBalance` etc.) aceitam qualquer endereço Sepolia: consomem cota do Alchemy, limitada pelo rate limit, mas não alteram estado.
- O `userOpHash` calculado no servidor identifica a operação: o bundler apenas descobre o bundle. O servidor exige identidades de transação/bloco coerentes, logs não removidos em ordem de `logIndex` e calldata canônico de `handleOps` no EntryPoint v0.6 contendo uma operação cujo hash calculado e sender correspondam ao vínculo esperado. O receipt precisa conter um único `BeforeExecution` e o `UserOperationEvent` correspondente, em formas canônicas. `success: true` só confirma com exatamente o `Transfer` reservado no segmento daquela UserOperation; `success: false` exato libera a reserva uma vez somente no fluxo durável vinculado pelo payload assinado. Linhas AA legadas vinculadas apenas por hash permanecem `unknown`, com reserva retida para conciliação manual; confirmação positiva exata continua possível. `handleAggregatedOps` permanece indeterminado. `user_op_hash` é único no banco.

### Limitações conhecidas (reconciliação manual)

Uma operação sem evidência suficiente pode permanecer em `unknown` com reserva mantida. Diferencie:

| Situação | Efeito financeiro |
| --- | --- |
| Erro de preparação comprovadamente pré-envio ou preparação durável interrompida em `processing`, sem bytes/hash, por `POC_OBSERVATION_TIMEOUT_MS` desde a criação | `failed`, estorno único. `processing` é preparação, não transmissão. |
| Assinatura ainda não recebida em espera durável pré-envio por `POC_SIGNATURE_TIMEOUT_MS` | `failed`, estorno único; recusar no popup não encerra sozinho a operação. |
| Payload/hash assinados persistidos em fila (`queued`) | Reserva mantida; não é preparação interrompida nem espera de assinatura. `submitted` não prova envio. |
| Claim (`attempted`), ACK validado (`acknowledged`), broadcast possivelmente realizado ou receipt inconclusivo | Reserva retida; claim/ACK não provam propagação/inclusão. Observação vencida por `POC_OBSERVATION_TIMEOUT_MS` desde `submittedAt` (ou criação histórica) mantém `unknown`, sem estorno por tempo. |
| Limite AA vitalício alcançado | Bytes removidos, reserva mantida; apenas observação, com próximo intervalo de `POC_OBSERVATION_TIMEOUT_MS`, não um novo orçamento. |
| Falha on-chain atribuída à reserva e finalizada nos dois RPCs | `failed`, estorno único; `broadcastState: observed`, não aplicável a expiração pré-envio. |
| Legado ambíguo, token indeterminado ou falha AA sem vínculo durável suficiente | Manual, reserva retida mesmo sem hash; configuração atual não prova segurança. Proveniência de broadcast histórica pode ser nula. |
| `timeout` escolhido no simulador | `failed` com estorno fictício; não representa blockchain nem usa timeout de observação para decidir falha real. |

O token fica fixado na reserva, usado em assinatura, preparação, broadcast, observação e autenticação da captura. A migração só o recupera de evidência autenticada correspondente. Se as chaves originais do emissor estiverem temporariamente indisponíveis, restaure-as preservando binding e SQLite: a recuperação autenticada retoma a fase elegível e payloads retidos, preservando relógios e proveniência, sem reiniciar orçamento ou reviver envio legado. Token irrecuperável permanece manual, sem liquidação, estorno ou transmissão automática.

A recuperação usa a fase salva quando disponível: restaure as chaves originais, sem substituir binding, token, relógios ou banco. No esquema predecessor, uma linha `unknown` com token ausente e sentinela, sem backup de fase, só retoma observação quando o hash durável específico da direção atribui o trabalho. Preserva criação, submissão e orçamento; não recria assinatura nem estorna ambiguidade sem hash. Novas fases bloqueadas com backup retomam apenas a fase comprovada, sem nova tentativa.

`preflightBroadcast` somente leitura precede o claim; erros de configuração/dependência/token não gastam tentativa. O orçamento AA é de **três tentativas totais vitalícias por payload**, reivindicadas atomicamente antes do primeiro efeito externo. Reinício/ACK não zeram contador nem apagam payload; erro de receipt não impede tentativa ainda elegível. No limite, bytes removidos e observação em `unknown` com backoff de `POC_OBSERVATION_TIMEOUT_MS`. Legado sem contador conhecido não retransmite; tesouraria tem política separada.

Candidato atual e histórico de candidatos inconclusivos são privados e persistentes. Substituir a dica atual não perde hashes antigos ainda potencialmente válidos; todos são observados antes de depender do bundler, inclusive após reinício/migração. Não integram API/UI. Só decisão terminal verificada publica `tx_hash`. Revert genérico de bundle não atribui falha; metadados/ACK não confirmam nem estornam. `handleOps` completo e canônico deve corresponder a todas as operações/eventos ordenados, com segmento alvo exato. Falha AA só estorna reserva com vínculo durável suficiente; token indeterminado continua manual.

A descoberta persiste cada localizador válido antes de aguardar os leitores; falha nessa gravação não é ignorada. Isso protege a retomada mesmo se ambos os leitores estiverem indisponíveis e o bundler perder depois seu histórico. Não recupera uma dica nunca descoberta/persistida antes da queda. Enquanto falta evidência comum `safe`, `submitted` (inclusive com ACK) e `unknown` são inconclusivos: ledger sem crédito, reserva intacta e sem `settledAt`; saldos externos já podem ter mudado por mineração anterior à finalização.

## Prova privada de snapshot

O experimento ZK aceita apenas o ledger simulado, com total inicial de 10.000 Mock USDC. A captura pela CLI abre o SQLite em modo somente leitura e consulta modo e saldos na mesma transação, sem iniciar observadores nem ler credenciais. Na interface, a conta vem da sessão autenticada e os seis compartimentos são capturados da mesma linha de saldo pelo ledger existente.

O witness contém quatro saldos inteiros em centavos, dois restos em micros e um salt aleatório de 32 bytes. O circuito verifica limites, conservação do total e SHA-256 de uma codificação binária fixa de 148 bytes, que também inclui domínio, snapshot e ambiente. Os testes comparam o hash nativo do Noir com vetores SHA-256 externos ao circuito.

O verificador usa uma chave local fixada por hash e uma referência pública recebida antes da prova. O envelope não pode fornecer sua própria chave ou ativar modo sem ZK. Na CLI, arquivos têm limite de tamanho e destinos são publicados por hardlink sem sobrescrita. Leituras recusam links simbólicos e conferem a identidade do arquivo aberto, inclusive em plataformas sem `O_NOFOLLOW`. O witness recebe permissão `0600` em POSIX; no Windows, herda as ACLs da pasta, que deve ser pessoal e não compartilhada. A prova não deve ser publicada junto com o witness ou com o salt.

O preparo portátil verifica os hashes das fontes e do artefato público, com ABI e bytecode, e reproduz a chave verificadora. A normalização LF/CRLF permite o checkout Windows sem alterar os pins. O circuito compilado não contém saldos, salt ou outros dados privados. A reconstrução completa com Nargo continua disponível no Linux x64; o Windows executa o prover e o verificador reais pelo backend WASM do mesmo SDK.

A interface guarda a referência pública antes de solicitar a geração. O witness fica em memória no servidor, vinculado à sessão, com captura limitada a cinco minutos e consumo único. As três rotas `POST /api/security/snapshot`, `/api/security/snapshot/prove` e `/api/security/snapshot/verify` exigem sessão, origem permitida e modo simulado. O servidor revalida a sessão depois do trabalho assíncrono; respostas usam `no-store` e não incluem witness, salt ou distribuição dos saldos.

Captura e geração têm limite de dois pedidos por minuto por conta; verificação, doze. Há no máximo 32 capturas pendentes e um subprocesso criptográfico ativo por servidor, com prazo de 60 segundos. O subprocesso recebe apenas a entrada necessária, sem herdar credenciais do ambiente. O resultado público passa por canal separado dos logs, com tamanho limitado. Falha operacional não conta como prova inválida ou adulteração detectada. Esses controles são locais a uma instância; não substituem proteção para exposição pública.

ZK permite verificar essas regras sem conhecer a distribuição dos saldos. Um compromisso isolado permitiria detectar troca posterior dos dados, mas exigiria revelar sua abertura para conferir a soma. Assinaturas poderiam autenticar um emissor; não comprovariam a regra contábil. Nenhuma dessas técnicas assegura a veracidade dos dados de origem ou a completude de um histórico sem evidência externa.

Esta prova não atesta identidade, atualidade, solvência, reservas externas, autenticidade ou completude do histórico. O total fixo não pode ser anunciado como patrimônio ou passivo do Mercado Bitcoin. Um banco adulterado pode conter outros números que satisfaçam as mesmas regras. Recompilar ou trocar a chave exige revisar os pins; aceitar automaticamente os hashes enviados pelo produtor anularia esse controle. A toolchain usa CRS e depende de suas hipóteses criptográficas e de distribuição; o experimento não teve auditoria criptográfica independente.

## Comprovante privado da reserva

A assinatura autentica a captura perante uma chave pública previamente confiada; os commitments protegem a integridade dos dados públicos. A prova ZK verifica a relação privada do circuito: saldo disponível suficiente, passagem exata do valor para a reserva e preservação dos demais compartimentos. O verificador independente exige também o vínculo à referência `expected` recebida por canal confiado antes do certificado, incluindo o contexto da operação. Uma chave ou referência recebida apenas junto do certificado não estabelece confiança.

Isso não prova solvência, reservas bancárias, completude de passivos ou histórico, liquidação/lastro on-chain, identidade econômica, honestidade do servidor antes de assinar ou auditoria formal. Um emissor que controla a chave pode assinar estados fictícios contabilmente coerentes. O comprovante permanece uma atestação histórica da reserva, mesmo que a transferência falhe depois, e não reconstrói capturas ausentes.

Os pins de compatibilidade AppKit são uma restrição explícita de manutenção da integração Privy. Atualizações precisam revisar resolução de dependências e validar autenticação/assinatura; uma auditoria automatizada sem achados não é auditoria formal nem promessa permanente de segurança.


## Persistência local

O banco contém dados de demonstração e fica fora do controle de versão. Reiniciar o servidor preserva os dados. Redefinir a demonstração apaga as operações da conta autenticada, restaura os saldos e desativa sua carteira; a sessão permanece ativa. O controle de reset deve informar esse efeito. SQLite local atende desenvolvimento em uma única instância. Para execução distribuída, substituir por armazenamento compartilhado com transações e restrições equivalentes.

Autenticação de produção, limitação geral de tentativas, envio de e-mail, recuperação de carteira, KYC/AML e auditoria formal não fazem parte desta base. O limite específico de três tentativas totais de broadcast AA não substitui esses controles. O TAP também exclui várias dessas entregas; elas não devem ser anunciadas como implementadas.
