# Validação

Este documento separa procedimentos reproduzíveis de evidência histórica. Resultados anteriores não validam automaticamente a revisão atual. O registro de 16/11/2026 abaixo precede a política de dois leitores e finalização `safe`.

## Verificações locais (sem rede)

| Comando | Objetivo, não resultado certificado desta revisão |
| --- | --- |
| `npm test` | Suíte unitária com SQLite/chaves temporários e RPC, bundler, Privy e tesouraria falsos. |
| `npm run typecheck` | Tipagem do projeto. |
| `npm run build` | Build de produção. |
| `npm run test:api` | Jornada HTTP contra servidor local isolado, no modo simulado. |
| `npm run test:coverage:reservation` | Cobertura do comprovante de reserva; meta mínima de 80% em cada métrica. |
| `npm run zk:test` e `npm run zk:reservation:test` | Provas reais dos dois circuitos, vínculos esperados e rejeição de adulterações. |
| `npm audit --omit=dev --audit-level=high` | Advisories de produção na data da execução; não equivale a auditoria formal. |
| `npx vitest run tests/poc/readiness.test.ts` | Readiness com ambiente e leitores sintéticos: segundo RPC ausente/duplicado/alias/não-HTTPS, chain incorreta, `safe` ausente/não suportado, fonte indisponível e checkpoint divergente. Sem carregar `.env` ou contatar serviços. |
| `npx vitest run tests/poc/script-env.test.ts` | Loader oficial Next em cwd temporário sintético: precedência por modo, shell, expansão, troca de cache sob `NODE_ENV=test`, CLI com configuração inválida e erro sanitizado. Sem serviços. |
| `npx vitest run tests/poc/reconcile-onchain.test.ts` | CLI real em cwd/HOME sintéticos: modos explícitos, dois SQLite, RPC/token selecionados, shell, CRLF/espaços, alvo ausente e banco imutável. |

No Windows nativo, use PowerShell e `npm.cmd`, dependências instaladas no próprio Windows e diretório pessoal para arquivos privados. Compatibilidade documentada, workflow configurado ou sucesso no Linux não são evidência de execução Windows: registre os resultados efetivos e a revisão testada separadamente.

O aceite exige dois RPCs com evidência semanticamente equivalente/divergente, cabeças `safe` desiguais e checkpoint mínimo canônico corroborado; token fixado e recuperação de fase após restaurar chaves originais; histórico privado de candidatos preservado em substituições/reinícios/migrações; preflight somente leitura antes do claim e três tentativas AA vitalícias sem reset por ACK/restart; concorrência e orçamento legado desconhecido. Deve distinguir preparação durável interrompida pelo prazo de observação, assinatura não recebida pré-envio, fila assinada, claim, ACK-only, falha atribuída finalizada, observação vencida com reserva retida, backoff pós-limite e `timeout` exclusivamente simulado.

Inclua descoberta pela resposta bruta real com campos acessórios inválidos, persistência antes de leitores indisponíveis e restart com bundler sem histórico. Exercite tipos wire equivalentes (`0x2`/`0x02`), omitidos, malformados e conflitantes pelo formatter real, em direto/AA e sucesso/falha atribuível. Valide token corroborado nos dois leitores antes da assinatura, migração de atestação apenas primária e recuperação sob outage somente com proveniência corroborada. Recuperação cobre token já autenticado por versão anterior, backup ausente/sentinela, ambas direções e holds realmente ambíguos intactos. ACK/receipt abaixo de `safe` pode deixar `submitted`; após prazo, `unknown`, sempre com reserva e sem `settledAt`.

## Verificações com a Sepolia

| Verificação | O que faz | Resultado esperado |
| --- | --- | --- |
| `npm run preflight:poc` | Offline: mesmo validador do runtime; segundo RPC explícito, dois HTTPS com origens normalizadas distintas, token e chave/endereço da tesouraria, campos Privy presentes. Simulado dispensa configuração externa. Não imprime valores. | Código 0; não certifica serviços. |
| `npm run diagnose:sepolia` | Somente leitura: Sepolia, `safe`, cabeça canônica por número e checkpoint comum mínimo corroborado em **ambos** os RPCs; bytecode/6 decimais do token, ETH/mUSDC da tesouraria e Pimlico EntryPoint v0.6. Não envia nem imprime endpoints/chaves; não autentica Privy. | Código 0 e todas `PASS` naquele instante; não garante liquidação futura. |
| `npm run reconcile:onchain` com `POC_RECONCILE_*` preservados do startup | Somente leitura do alvo explícito: caminho absoluto, identidade SQLite, RPC e token; confere binding `privy` e token não zero. Não relê `.env`, descobre servidor, migra ou exige privada. | 0: sem divergência nesse alvo/instante; 1: divergência; 2: alvo/configuração inválida ou nenhuma conta comparada. Não prova correspondência automática com processo ativo ou liquidação. |
| `npm run test:integration` | Suíte Sepolia real; leitura por padrão. `POC_INTEGRATION_WRITE=1` envia transações e gasta ativos de teste. Requer autorização e ambiente de teste dedicado. | Resultado novo não registrado aqui. |

## Evidência ponta a ponta (16/11/2026)

Registro histórico de execução ao vivo na Sepolia com `WALLET_PROVIDER=privy` (não reexecutado para a revisão atual):

1. Login demo → login Privy por e-mail → servidor derivou a Coinbase Smart Account (ERC-4337, EntryPoint v0.6, dona = EOA embedded Privy).
2. **MB → wallet:** a tesouraria enviou Mock USDC para a smart account, pagando o gas; o worker verificou receipt e `Transfer` e a operação ficou **Confirmada**.
3. **Wallet → MB:** UserOperation assinada no navegador, enviada ao bundler Pimlico pelo proxy autenticado `/api/rpc`, sem paymaster (a smart account pagou o gas); **Confirmada** após a verificação no servidor.
4. Painel **Saldos reconciliados** manteve o total; a interface atualizou por SSE.

As transações podem ser conferidas na [página do token no Etherscan Sepolia](https://sepolia.etherscan.io/token/0xbfc1B31e08B80383717FfB71Fc82a68c06Bb4f7d) (`0xbfc1B31e08B80383717FfB71Fc82a68c06Bb4f7d`).

Ainda não registrados como executados ao vivo: falha controlada em cada direção e retomada após reinício. O procedimento está em [roteiro-demo.md](roteiro-demo.md).

## Limites

- Os testes unitários usam doubles; não certificam o comportamento de Privy, Pimlico ou Alchemy sob falhas reais. A evidência real é a jornada acima e as verificações com rede.
- Pós-envio inconclusivo não estorna por expiração: mantém reserva, inclusive se houver mineração tardia. Legado ambíguo, token indeterminado e ausência persistente de evidência podem exigir reconciliação manual ([security.md](security.md)).
- Processo único: SQLite local, barramento SSE e rate limiter em memória.
- Depósitos feitos fora do app direto na smart account não são importados no ledger.
- Nada aqui valida segurança para produção, mainnet, ativos reais ou integração com a infraestrutura do Mercado Bitcoin.
- Origens HTTPS distintas são o mínimo validado, não prova de independência operacional. Conluio ou erro comum entre RPCs permanece um limite.
- O certificado de reserva cobre captura assinada, integridade pública, relação privada e vínculo ao `expected`; não cobre solvência, banco, passivos completos, liquidação on-chain, identidade econômica, honestidade pré-assinatura ou auditoria formal.
- Não se declara CI Linux/Windows verde nem revisão independente concluída sem evidência da revisão correspondente. O PR #2 já foi integrado; uma nova publicação contra `main` depende dos gates atuais, sem reaproveitar o aceite daquele PR.
