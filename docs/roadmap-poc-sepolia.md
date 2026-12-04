# Roadmap da PoC Sepolia

**Status:** jornada Sepolia registrada em 16/11/2026; esse registro não certifica a revisão atual com dois RPCs e finalização `safe`.
**Objetivo:** transferências de Mock USDC nos dois sentidos, preservando reserva, token fixado, reconciliação durável e comprovante privado verificável independentemente.
**Fora do escopo:** mainnet, ativos reais, paymaster, publicação pública, APIs privadas do Mercado Bitcoin, PostgreSQL e auditoria formal.

## Status e aceite atual

| Área | Aceite necessário |
| --- | --- |
| Evidência on-chain | Dois leitores concordam semanticamente na evidência canônica. Cada cabeça `safe` é coerente; checkpoint mínimo das duas alturas com hash corroborado em ambas e receipt canônico <= checkpoint. Pontas podem diferir; divergência mantém reserva. |
| Configuração | Preflight offline usa validador do runtime: segundo RPC explícito, HTTPS/origens normalizadas distintas, chave/endereço. Diagnóstico somente leitura verifica Sepolia, `safe` e checkpoint canônico comum em ambos, além de token/saldos/bundler, sem endpoints/chaves na saída. Operador escolhe fontes independentes; conluio/erro comum permanece limite. |
| Recuperação | Token e fase/proveniência retidos, retomada elegível após restauração autenticada das chaves originais; candidato atual e histórico privado inconclusivo preservados em substituições/reinícios/migrações; preflight somente leitura antes do claim; três tentativas AA vitalícias sem reset por ACK/restart. Legado sem orçamento não retransmite; token irrecuperável permanece manual. |
| Jornada | Preparação (`processing`, não transmissão), assinatura pendente, fila assinada, claim/ACK-only sem prova de propagação, sucesso dual finalizado, falha pré-envio durável e atribuída finalizada, observação vencida retendo reserva, backoff pós-limite e retomada sem duplicidade. `timeout` com estorno é só simulado. |
| ZK | Captura assinada, integridade pública, relação privada e vínculo ao `expected` previamente confiado; verificador independente sem SQLite/chave privada. |
| Validação | Resultados da revisão atual registrados separadamente de evidência histórica; CI Linux e Windows não presumidos verdes. |

A devolução exige token corroborado nos dois leitores antes da assinatura; prova antiga só primária é revalidada antes do claim. Proveniência corroborada sobrevive à indisponibilidade sem renovar orçamento. Candidatos retidos são verificados antes do bundler; nova dica bruta é persistida antes de sua verificação. Recuperação cobre token já autenticado em versão anterior, sem reviver ambiguidade. Tipos hex equivalentes são normalizados por valor, nunca conflitos. Reconciliação exige alvo explícito preservado do startup com identidade, caminho absoluto, RPC e token: não relê `.env` nem presume qual processo está ativo, e não aprova zero comparações. Até `safe`, ACK/mineração pode deixar `submitted`/`unknown`, reserva mantida e nenhum crédito.

Launch, restart e checks Privy usam o mesmo perfil JSON privado preservado via `poc:profile`; a reconciliação recebe esse arquivo com `--profile`. Só há comparação 0/1 quando o saldo da wallet e resto são explicados por histórico confirmado no token selecionado, e o reservado corresponde às operações abertas nesse mesmo token. Outro token, token/quantidade indeterminados, reserva sem atribuição, fundos iniciais não explicados ou leitura RPC incompleta retornam inconclusivo 2, nunca crédito/estorno. Não é contabilidade multiativo.

### Publicação e demonstração

- A evolução está na [PR #3](https://github.com/m4rcusml/ib-mercado-bitcoin/pull/3). Merge depende dos gates locais/CI e de revisão final válida, não apenas da ausência de conflitos.
- Ensaiar conforme o [roteiro](roteiro-demo.md), reservando minutos de latência variável até `safe`, sem promessa de 15–30 segundos e sem bypass.
- Verificações Sepolia com rede e especialmente escrita exigem ambiente de teste e autorização; não são substituídas por testes com fakes.
- Rotacionar credenciais antes de compartilhar qualquer ambiente e manter os pins de compatibilidade AppKit sob revisão explícita.

As fases abaixo são o plano de referência, não um registro de gates já aprovados.

## Resultado de aceite da PoC

Ao final, uma pessoa consegue entrar, criar ou acessar a embedded wallet, receber Mock USDC da tesouraria simulada e devolver Mock USDC para essa tesouraria. Em ambos os sentidos, a interface só altera o saldo final após o serviço verificar independentemente a transação, o receipt e o evento `Transfer` do contrato certo na Sepolia.

O demo deve apresentar pelo menos um sucesso e uma falha ou expiração controlada em cada direção, além de uma retomada do observador após reiniciar o processo.

## Decisões que destravam o trabalho

1. **A embedded wallet é controlada no navegador pelo SDK Privy.** Não usar chave determinística derivada no servidor. O servidor só recebe identidade e identificadores de operação necessários para reconciliar o resultado.
2. **A tesouraria é uma identidade técnica separada e somente do servidor.** Ela assina `mb_to_wallet` em Sepolia; sua chave fica em gestão de segredos e nunca chega ao browser.
3. **A reserva é persistida antes do envio, mas o envio não ocorre dentro de uma transação SQLite.** Isso evita manter lock de banco durante RPC/bundler e permite recuperar operações após queda.
4. **Um hash comunicado pelo cliente não liquida saldo.** Ele apenas vincula a operação ao observador; a liquidação exige receipt, rede, contrato, evento, remetente, destinatário e valor validados no servidor.
5. **Um timeout após o registro do envio mantém a reserva em `unknown`.** O worker continua consultando a rede. O estorno exige falha comprovada ou expiração antes de qualquer transmissão.

`POC_OBSERVATION_TIMEOUT_MS` (15 min) expira preparação durável interrompida comprovadamente pré-envio sem bytes/hash, marca observação vencida desde o registro durável como `unknown` sem estorno e define o backoff de observação após o limite AA. `POC_SIGNATURE_TIMEOUT_MS` (10 min) expira somente a espera durável por assinatura não recebida. Fila já assinada não é nenhum dos dois pré-envios expirantes. Legado ambíguo permanece reservado/manual mesmo sem hash.

## Fase 0 — Recuperar uma base verde

### Entregas

- Corrigir a regressão atual entre `Ledger`, `WalletProvider`, rotas e testes.
- Restaurar `INITIAL_CENTS` e alinhar a assinatura de `submit` em produção e nos doubles de teste.
- Tornar `activateWallet`, criação de transferência e observação coerentemente assíncronas onde for necessário.
- Fazer o bootstrap escolher explicitamente o provider configurado, sem alterar o modo simulado por padrão.
- Fixar a resolução de tipos do `viem` e remover testes que dependem de interface obsoleta.

### Aceite

- `npm test`, `npm run typecheck` e `npm run build` passam.
- O simulador continua com os mesmos fluxos, reservas, estornos e idempotência.
- Não há promises não aguardadas nem acesso ao SQLite após `close()`.

## Fase 1 — Preparar Sepolia e o contrato de integração

### Entregas

- Implantar ou selecionar um Mock USDC de seis decimais em Sepolia e versionar ABI, endereço e script de verificação.
- Criar e financiar a tesouraria de teste com Mock USDC e ETH Sepolia, isolando a chave em variável exclusivamente server-side.
- Criar projeto Privy, habilitar embedded wallet e configurar origem local/de homologação.
- Configurar dois RPCs Sepolia (`ALCHEMY_RPC_URL` e `CONFIRMATION_RPC_URL`) e bundler; declarar variáveis sem segredos.
- Validar configuração offline com `readSepoliaConfig`; diagnóstico somente leitura deve exigir Sepolia, suporte `safe`, cabeça canônica por número e checkpoint comum nos dois RPCs, além de bytecode, seis decimais, tesouraria e EntryPoint.

### Aceite

- `preflight:poc` rejeita segundo RPC ausente/não-HTTPS/alias da mesma origem; `diagnose:sepolia` rejeita chain errada, `safe` ausente/não suportado, checkpoint divergente ou qualquer fonte indisponível. Só leituras: não autentica Privy, não envia transações e não garante liquidação futura.
- Nenhuma chave, URL privada ou segredo aparece no bundle do cliente, logs ou repositório.

## Fase 2 — Redesenhar o fluxo persistente

### Entregas

- Evoluir a transferência para estados explícitos: `reserved`, `awaiting_user_signature`, `submitted`, `confirmed`, `failed` e `unknown`.
- Persistir a intenção, reserva, ator que deve assinar, hash de UserOperation/tx, tx hash, motivo e timestamps.
- Adicionar unicidade para hashes on-chain e uma estratégia de lock para impedir duas liquidações da mesma operação.
- Implementar worker de reconciliação que busca pendências no banco, sobrevive a reinício e processa cada uma idempotentemente.
- Preservar o modo simulado como adaptador compatível, sem endpoints de simulação ativos no modo Privy.

### Fluxos-alvo

**MB → wallet:** reservar com token fixado → preparar (`processing`, sem transmissão) → persistir bytes/hash em fila → preflight somente leitura → claim → broadcast/ACK possível → evidência dual e receipt canônico <= checkpoint `safe` comum → liquidar uma vez.

**Wallet → MB:** reservar → receber/persistir UserOperation assinada/hash (`queued`) → preflight somente leitura → claim (`attempted`) → enviar/ACK validado (`acknowledged`, não prova propagação) → observar candidato atual/histórico privado → verificar vínculo/segmento/finalidade dual (`observed`) → liquidar uma vez.

### Aceite

- Reiniciar o processo entre `submitted` e a confirmação não cria crédito duplicado nem perde a operação.
- Receipt revertido só libera a reserva quando a falha é atribuída e finalizada em ambos os leitores; legado ambíguo retém reserva para reconciliação manual.
- Um hash de outra rede, token, origem, destino ou valor nunca confirma uma transferência.

## Fase 3 — Implementar os adaptadores reais

### Entregas

- Implementar calldata ERC-20 para os dois sentidos usando unidades de seis decimais, sem `number` ou ponto flutuante.
- No cliente, integrar Privy para autenticação e embedded wallet; obter conta e enviar UserOperation apenas após o usuário autorizar.
- No servidor, implementar o adaptador da tesouraria e o observador de receipts/eventos via `viem`.
- Validar chain Sepolia, contrato Mock USDC, smart account associada ao usuário, tesouraria, valor e sucesso do receipt.
- Exibir na UI estado pendente, hash e link de explorer somente depois de eles existirem; não chamar isso de confirmação antes da validação.

### Aceite

- `mb_to_wallet` confirma uma transferência real observável no explorer e atualiza os dois saldos lógicos uma única vez.
- `wallet_to_mb` exige wallet autenticada e confirma somente evento da smart account para a tesouraria esperada.
- Falhas de gas, assinatura recusada, revert e indisponibilidade temporária recebem mensagem recuperável e não distorcem o ledger.

## Fase 4 — Testes de integração e roteiro de demo

### Entregas

- Manter testes unitários de conservação, precisão, reserva, estorno, idempotência e concorrência.
- Criar testes de contrato/adaptador com RPC e bundler falsos, cobrindo receipt válido, revert, timeout e evento adulterado.
- Criar suíte Sepolia marcada como integração, executada somente com variáveis de ambiente de teste.
- Atualizar README, contrato HTTP, segurança e validação com o fluxo real e as limitações remanescentes.
- Escrever roteiro de demo com reset seguro da conta de teste e checklist de saldos/gas antes da apresentação.

### Aceite final

- Testes, typecheck, build, ZK, cobertura e auditoria com resultados atuais; CI Linux/Windows efetivamente observada, não inferida.
- Em Sepolia, cada direção passa por sucesso e falha controlada.
- Após reinício no meio de uma operação, a reconciliação chega ao mesmo resultado sem duplicidade.
- O repositório declara claramente que a PoC usa ativos de teste e não é produto oficial nem apto a produção.

## Ordem prática de execução

1. Fase 0 inteira; não avançar com provider real enquanto o branch não estiver verde.
2. Fase 1 e o modelo de persistência da Fase 2 em paralelo conceitual, mas sem usar segredos reais no código.
3. Fluxo `wallet → MB` primeiro, porque valida a embedded wallet e o caminho UserOperation.
4. Fluxo `MB → wallet` com tesouraria server-side em seguida.
5. Worker, retomada e demonstração final por último.

## Riscos que precisam de dono

- **Credenciais e fundos Sepolia:** dono responsável por Privy, RPC/bundler e tesouraria de teste.
- **Contrato Mock USDC:** endereço, ABI, seis decimais e permissões da tesouraria precisam ser confirmados antes da Fase 3.
- **Operações inconclusivas:** timeout pós-envio nunca autoriza estorno. Reconciliação manual exige evidência externa suficiente; nenhuma redução de latência pode contornar `safe`.
- **Autorização de marca:** não publicar ou apresentar como plataforma oficial sem a aprovação prevista no TAP.
- **Alcance ZK:** não anunciar solvência, reservas bancárias, passivos completos, liquidação on-chain, identidade econômica, honestidade pré-assinatura ou auditoria formal. O operador pode assinar uma captura fictícia coerente.
