# Roteiro de demonstração da PoC Sepolia

Roteiro para apresentar a PoC (modo `privy`): sucesso nos dois sentidos, falhas controladas e retomada após reinício, conforme o [roadmap](roadmap-poc-sepolia.md). Reserve margem de minutos por operação até a finalização `safe`; a latência é variável e o roteiro não cabe necessariamente em 10–15 minutos. O [guia local](reproduzir-localmente.md) explica a instalação. Sem autorização para rede, apresente a jornada e o ZK no simulado e identifique-os como simulação.

> Testnet apenas. Mock USDC e ETH Sepolia não têm valor, e a aplicação não é um produto oficial do Mercado Bitcoin. Não mostre `.env`, chaves ou URLs de RPC na tela.

Endereço do Mock USDC (6 decimais): `0xbfc1B31e08B80383717FfB71Fc82a68c06Bb4f7d` — [página do token no Etherscan Sepolia](https://sepolia.etherscan.io/token/0xbfc1B31e08B80383717FfB71Fc82a68c06Bb4f7d).

---

## 1. Checklist antes da apresentação

### Véspera (T-1 dia)

| Item | Como conferir | Esperado |
|---|---|---|
| Configuração offline | `npm run poc:profile -- --profile "$PROFILE" -- preflight` | Mesmo validador do runtime; código 0, nenhum valor impresso; sem rede. |
| Dois leitores, token, tesouraria e bundler | `npm run poc:profile -- --profile "$PROFILE" -- diagnose` | Sepolia, `safe`, checkpoint comum nos dois RPCs, token/saldos/EntryPoint; código 0 e todas `PASS`. Somente leitura. |
| Ledger × chain | `npm run reconcile:onchain -- --profile "$PROFILE"` | Mesmo perfil retido do startup. Código 2 se não houver atribuição segura ao token único, histórico misto/indeterminado ou nenhuma conta; 1 divergência; 0 igualdade nesse alvo, não liquidação ou solvência. |
| ETH da tesouraria | linha de ETH do `diagnose` pelo mesmo `$PROFILE` | **≥ 0,02 ETH** (paga o gas de todo envio MB → wallet). |
| mUSDC da tesouraria | linha de mUSDC do `diagnose` pelo mesmo `$PROFILE` | ≥ soma dos valores do sucesso MB → wallet (ex.: 25,00). Veja também a condição da falha MB → wallet (seção 4.2). |
| Gas da smart account do usuário demo | linha *Gas: … ETH Sepolia* no card da wallet | **≥ 0,005 ETH** na **smart account** (não na EOA). A primeira UserOperation também implanta a conta e custa mais. |
| Privy | painel Privy → *Allowed origins* | `http://127.0.0.1:3000` (e `http://localhost:3000`, se for usar). |
| Perfil privado retido | inspeção sem projetar | Mesmo caminho absoluto `$PROFILE`, `databasePath`, `ledgerId`, token e tesouraria autorizados; não recapturar de `.env`. |
| Ensaio completo | executar este roteiro uma vez | Sucesso nos dois sentidos com o mesmo usuário que será usado no dia. |
| Emissor do comprovante | Caminhos das chaves configurados e banco vinculado conforme o guia local | O detalhe de uma nova transferência mostra referência e fingerprint. |
| Circuito de reserva | `npm run zk:reservation:setup` | Fontes, VK e parâmetros públicos conferidos antes da apresentação. |
| Dois leitores Sepolia | `ALCHEMY_RPC_URL` e `CONFIRMATION_RPC_URL`, HTTPS de origens distintas, sem projetar os valores | Provedores operacionalmente independentes escolhidos pelo operador; domínios distintos, por si só, não comprovam isso. |

Esses checks observam readiness naquele instante, não garantem liquidação futura nem autenticam Privy. Alias da mesma origem (case, ponto final DNS, porta 443, credenciais/caminho) não contam como segundo leitor. Não prossiga com falha no diagnóstico; escolha fontes com `safe` e consulta canônica por número.

Retenha `$PROFILE` como caminho absoluto do JSON privado de startup descrito [no guia](reproduzir-localmente.md#ambiente-e-modo-dos-comandos), fora do repositório. Todos os checks, lançamento e reinícios abaixo usam esse MESMO arquivo, sem recapturar `.env`. No PowerShell use `npm.cmd`; perfil `development` para `dev`, `production` para `build`/`start`. O wrapper fixa modo, SQLite, ambos RPCs, token e tesouraria antes do Next. Prepare previamente o CRS público do SDK ZK; não improvise copiando material privado.

Faça o ensaio com o **mesmo e-mail demo e o mesmo usuário Privy** da apresentação: assim a smart account já está implantada e financiada, e o login Privy por código de e-mail não vira surpresa.

### 15 minutos antes (T-15 min)

1. Rode de novo `npm run poc:profile -- --profile "$PROFILE" -- diagnose` (todas `PASS`) e `npm run reconcile:onchain -- --profile "$PROFILE"`; interprete a saída, sem anunciar igualdade se for inconclusiva.
2. Confirme que não há operações pendentes na aba *Atividade* (filtro *Aguardando assinatura* / *Enviadas* vazio).
3. Inicie o servidor num terminal **PowerShell** dedicado: `npm.cmd run poc:profile -- --profile "$PROFILE" -- dev`. Deixe esse terminal visível ao lado do navegador: ele será interrompido na seção 5.
4. Navegador: use um **perfil limpo** (ou janela anônima) só para a demo, com pop-ups liberados para `127.0.0.1`. Faça login demo e conecte a wallet Privy antes de começar. Se usar janela anônima, a sessão Privy e os hashes pendentes guardados no navegador somem ao fechar a janela; não feche no meio de uma transferência *wallet → MB*.
5. Abra **duas abas** do app com a mesma sessão (para mostrar a sincronização ao vivo) e uma terceira aba com o token no Etherscan.
6. Feche notificações, gerenciadores de senha e qualquer aba com `.env` ou painéis com chaves.

### Nova demonstração sem apagar o ledger (somente se necessário)

**Os saldos on-chain continuam** mesmo com um ledger novo. A mesma conta demo volta com 10.000,00 na custódia e 0 na wallet, mas a smart account do mesmo usuário Privy ainda guarda os tokens recebidos antes: a tela mostra wallet 0 enquanto o Etherscan mostra saldo, e `reconcile:onchain` aponta divergência. Recebimentos fora do app não são importados.

Por isso, prefira **preservar a demonstração existente**. Se precisar de uma base nova:

1. Pare o servidor (Ctrl+C). Preserve o perfil privado retido e o SQLite indicado exatamente pelo seu `databasePath`; não copie nem apague um banco presumido em `data/`. Para backup, com todos os processos que abrem essa base parados, copie esse arquivo e seus eventuais arquivos `-wal` e `-shm` para armazenamento privado, junto do perfil correspondente.
2. Escolha um **novo caminho absoluto ainda inexistente**, sem substituir a base anterior. Faça `npm run reservation:key -- bind --database "/caminho/pessoal/nova-demo.sqlite" --public "$MB_RESERVATION_VERIFY_KEY_PATH" --mode privy` com a chave pública preservada.
3. Guarde um **NOVO perfil privado em outro caminho absoluto**, conforme o [guia](reproduzir-localmente.md#ambiente-e-modo-dos-comandos): `databasePath` é o novo destino e `ledgerId` é o valor efetivamente retornado em JSON por esse binding, nunca o do perfil anterior. Preserve explicitamente modo, ambos RPCs, token e tesouraria autorizados. Só então aponte `$PROFILE` para esse novo arquivo.
4. Execute `npm run poc:profile -- --profile "$PROFILE" -- preflight`, depois `npm run poc:profile -- --profile "$PROFILE" -- diagnose` e lance `dev` (ou `build`/`start` em produção) pelo mesmo novo perfil. Use também esse arquivo em `npm run reconcile:onchain -- --profile "$PROFILE"` e nos reinícios; não reutilize silenciosamente o perfil antigo.
5. Use um **e-mail demo novo e um usuário Privy novo** (outro e-mail no login Privy): a smart account será outra, sem tokens herdados. Ela precisa receber ≥ 0,005 ETH Sepolia antes do *wallet → MB*, então faça isso na véspera, não minutos antes.

No PowerShell, o binding explícito da nova base usa:

```powershell
npm.cmd run reservation:key -- bind --database "C:\Pasta pessoal\nova-demo.sqlite" --public "$env:MB_RESERVATION_VERIFY_KEY_PATH" --mode privy
# Crie outro perfil privado com esse databasePath e o ledgerId retornado acima.
$PROFILE = "C:\Pasta pessoal\nova-demo-startup.json"
npm.cmd run poc:profile -- --profile "$PROFILE" -- preflight
npm.cmd run poc:profile -- --profile "$PROFILE" -- diagnose
npm.cmd run poc:profile -- --profile "$PROFILE" -- dev
# Em outro terminal, retenha explicitamente o mesmo caminho em $PROFILE:
npm.cmd run reconcile:onchain -- --profile "$PROFILE"
```

Use caminhos absolutos nativos e perfil `development` para `dev`; em produção use perfil `production`, `build` e `start` pelo mesmo wrapper. Não há reset de interface no modo Privy; o reset do simulador preserva seu binding.

---

## 2. Visão geral do tempo

Apresente abertura → sucessos → retomada → falhas → comprovante → encerramento. Não cronometre confirmação como 15–30 segundos: inclusão não equivale a `safe`. Reserve minutos de latência variável e ensaie com as duas fontes; se não houver evidência suficiente durante a apresentação, mostre a reserva mantida e continue com a jornada simulada, explicitamente identificada. Nunca reduza a segurança ou trate o explorador como decisão do ledger.

A retomada da seção 5 configura `POC_SIGNATURE_TIMEOUT_MS=60000` somente para demonstrar assinatura não recebida **antes do envio**. Esse prazo não acelera a finalização e não autoriza estorno pós-envio.

`POC_OBSERVATION_TIMEOUT_MS` (padrão 15 min) tem três efeitos: expira preparação durável interrompida comprovadamente pré-envio em `processing` sem bytes/hash, com estorno; marca observação vencida desde o registro durável como `unknown`, mantendo reserva; espaça consultas AA após o limite vitalício. Não expira fila já assinada. `processing` é preparação, não transmissão. Claim e ACK-only não provam propagação; não anuncie envio apenas pelo status `submitted`.


---

## 3. Caminho feliz

### 3.1 Abertura e login

**Mostrar:** a faixa "Testnet Sepolia — ativos de teste, não é produto oficial"; o login demo (código na tela); o card da wallet com **Smart account (ERC-4337)** e **Assinante (EOA Privy)**.

**Dizer:**
- "O lado MB é simulado: a conta custodial e o login demo são do nosso ledger. O lado wallet é real: tokens e transações na Sepolia."
- "A EOA da Privy só assina. Quem guarda os tokens e paga o gas é a smart account ERC-4337, derivada pelo **servidor** a partir da EOA que o Privy informa — nenhum endereço vem do navegador."
- Apontar o painel **Saldos reconciliados**: total de 10.000,00 Mock USDC, que não muda durante toda a demo.

### 3.2 MB → wallet (tesouraria envia)

1. Em *Transferir*, sentido **Conta MB → wallet**, valor **25,00**.
2. **Mostrar:** disponível custodial vira **reservado**; `processing` é preparação. Bytes/hash persistidos formam fila assinada (`queued`); o hash pode existir antes de qualquer send.
3. Só abra o link quando disponível; a transação da tesouraria chama `transfer` no Mock USDC e a tesouraria paga gas. `attempted` significa claim, `acknowledged` significa ACK validado; nenhum é confirmação nem prova de propagação.
4. Aguarde os leitores concordarem no checkpoint comum `min(safeA.number, safeB.number)` e no bloco canônico do receipt, não posterior a ele; as pontas podem diferir. Só então há **Confirmada**. Pode levar minutos.

**Dizer:**
- "O hash e a transação assinada ficam persistidos antes do broadcast. Quem decide é o servidor: dois leitores precisam concordar na transação, receipt, bloco canônico `safe` e `Transfer` com contrato, remetente, destinatário e valor exatos."
- "A atualização chega por **SSE** (`GET /api/events`); se a conexão cair, a tela volta ao polling."
- "Só depois da verificação a reserva é consumida e a wallet é creditada, uma única vez."

### 3.3 Wallet → MB (UserOperation assinada no navegador)

1. Sentido **Wallet → conta MB**, valor **10,00**. Status **Aguardando assinatura**; o valor fica reservado na wallet.
2. Clicar em **Assinar no navegador** e aprovar no pop-up da Privy.
3. Após assinatura, acompanhe fila persistida, tentativa/ACK quando houver e observação. Só depois da evidência finalizada há **Confirmada** e link público do bundle. Não chame `submitted` de ACK ou confirmação.
4. Conferir na aba do token no Etherscan os transfers mais recentes e, no app, **Saldos reconciliados** ainda com 10.000,00 no total.

**Dizer:**
- "O navegador assina e registra a UserOperation no endpoint da transferência. O servidor persiste o payload e calcula o hash antes do worker enviar ao bundler; credenciais não saem do servidor."
- "Candidatos atuais e históricos são privados, persistentes e verificados primeiro. Se houver evidência terminal nos dois RPCs até safe, a decisão não aguarda o lookup ao bundler. Calldata e eventos ordenados devem corresponder à operação exata; só então se publica o hash."
- "Se os candidatos forem inconclusivos, o bundler pode trazer nova dica: o hash bruto é persistido antes de verificar essa dica, sem formatar campos acessórios. Isso não recupera histórico nunca capturado. O token reservado precisa de validação corroborada antes da assinatura; prova antiga só primária exige revalidação antes do claim."
- "Sem paymaster: a smart account pagou o gas com ETH de teste — repare no saldo de gas no card."

### 3.4 Comprovante privado da reserva

Esse trecho também pode ser apresentado inteiramente no modo simulado, sem Privy ou rede financeira.

1. Abra o detalhe de uma transferência. Registre a referência esperada e o fingerprint do emissor antes de pedir o certificado.
2. Entregue essa referência e a chave pública ao avaliador por um canal confiado. Não mostre a privada.
3. Gere o comprovante e baixe o certificado. A operação conserva seu próprio status financeiro; uma reserva provada não significa liquidação.
4. Em outro terminal, verifique o arquivo sem SQLite, sessão ou chave privada:

```sh
npm run zk:reservation:verify -- --certificate certificado.json --trusted-public-key issuer.public.pem --expected referencia.json
```

5. Altere o valor ou use a referência de outra operação de mesmo valor. A CLI deve sair com código 1. Um erro de ferramenta sai com 2 e não demonstra adulteração detectada.

O circuito prova disponibilidade suficiente, passagem exata para a reserva e conservação dos demais compartimentos sem revelar seus valores. A assinatura autentica a captura perante o emissor confiado; os dados públicos têm integridade e o verificador vincula o certificado ao `expected` previamente recebido. Não prova solvência, reservas bancárias, passivos completos, liquidação/lastro on-chain, identidade econômica, honestidade do servidor antes de assinar ou auditoria formal. Um emissor comprometido pode assinar estados fictícios coerentes.

---

## 4. Falha controlada em cada direção

### 4.1 Wallet → MB: assinatura não enviada (expiração com estorno)

Pré-requisito: o servidor está rodando com `POC_SIGNATURE_TIMEOUT_MS=60000` (já feito na seção 5; se for fazer isolado, veja o comando lá). O padrão é 600000 (10 min), longo demais para a demo.

1. Criar **Wallet → conta MB** de **5,00** e **não assinar**. Status **Aguardando assinatura**; 5,00 reservado na wallet.
2. Opcional: clicar em **Assinar no navegador** e **recusar** no pop-up da Privy. A tela mostra "Você recusou a assinatura na wallet. Nada foi enviado; a reserva continua aguardando sua decisão." O status continua *Aguardando assinatura*: recusar não falha a operação, só a expiração decide.
3. Enquanto o minuto passa, fazer a falha 4.2.
4. Após o prazo e uma rodada do worker, a nova operação durável comprovadamente pré-envio vira **Falhou**, com motivo de assinatura não recebida, e devolve a reserva. Não basta faltar payload ou hash no registro: legado ambíguo permanece reservado para reconciliação manual, mesmo sem hash; isso não é timeout pós-broadcast.

**Dizer:** "Nada foi transmitido, então o estorno é seguro. A regra de expiração é explícita, configurável e registrada no motivo da operação."

Não assine depois que a operação expirar: a interface não oferece mais a assinatura, e uma operação `failed` não é reaberta.

### 4.2 MB → wallet: preparação falha antes da transmissão

Use apenas ambiente de teste dedicado e uma condição pré-ensaiada que faça a preparação falhar, como saldo de token insuficiente detectado pela simulação. Não movimente fundos adicionais durante a apresentação para fabricar a condição.

1. Crie uma intenção permitida pelo saldo fictício, mas incompatível com a condição de preparação ensaiada.
2. Mostre **Falhou**, reserva devolvida e motivo sanitizado, sem prometer tempo fixo de resposta.
3. Explique: a tesouraria prepara (`prepareTransfer`) a transação para o token persistido; o ledger grava bytes/hash antes do worker transmitir. Apenas falha comprovadamente pré-envio permite o estorno de preparação. Não use a antiga narrativa de envio direto por `writeContract`.

**Não confundir:**
- Erro durante broadcast, falta de ACK, RPC indisponível ou receipt inconclusivo não provam ausência de envio: manter reserva em `submitted`/`unknown`.
- Antes do checkpoint comum `safe`, um ACK/receipt minerado pode continuar `submitted`; depois do prazo pode ficar `unknown`. Ambos mantêm ledger e reserva, sem `settledAt`; não prometa saldo externo inalterado.
- Ao demonstrar recuperação, preserve SQLite/binding e restaure as chaves originais: tanto fases bloqueadas antigas quanto novas retomam só a fase comprovada, sem novo orçamento; legado ambíguo continua manual.
- Falha on-chain só estorna se atribuída à operação e finalizada nos dois leitores; revert genérico do bundle não basta.
- Legado com token indeterminado ou vínculo de falha ambíguo exige reconciliação manual, sem liquidação, estorno ou transmissão automática.
- O `timeout` do laboratório simulado estorna dados fictícios; não representa expiração de transação real.

Um prazo curto de `POC_OBSERVATION_TIMEOUT_MS` pode tornar visível `unknown` na observação inconclusiva e também encurtar o backoff pós-limite AA; não libera reserva pós-envio nem contorna `safe`. Ele só estorna o caso distinto de preparação durável interrompida comprovadamente pré-envio, sem bytes/hash persistidos. Se a condição não estiver preparada, apresente a falha no simulado e declare essa diferença; não chame cenário não executado de demonstrado.


## 5. Retomada após reinício

1. Iniciar um **Conta MB → wallet** de **5,00**.
2. Enquanto a operação ainda estiver pendente, interrompa o servidor (**Ctrl+C**). Não há janela fixa garantida; se já estiver confirmada, não alegue ter demonstrado recuperação pendente.
3. **Mostrar:** se já houve broadcast, a rede pode continuar processando com o servidor desligado; se estava só preparando ou em fila, isso não prova transmissão. Mineração no explorador não substitui evidência dual e checkpoint `safe`.
4. Reiniciar já com o timeout curto de assinatura para a seção 4.1:

   ```powershell
   $env:POC_SIGNATURE_TIMEOUT_MS = "60000"; npm.cmd run poc:profile -- --profile "$PROFILE" -- dev
   ```

   (POSIX: `POC_SIGNATURE_TIMEOUT_MS=60000 npm run poc:profile -- --profile "$PROFILE" -- dev`.) Em produção, repita `start` com o mesmo perfil `production` usado no build.
5. A aba reconecta por SSE/polling. O worker retoma a fase persistida elegível (assinatura/pré-envio/observação), preservando clocks e proveniência. Se a interrupção ocorreu durante preparação durável sem bytes/hash, o prazo de observação pode falhar/estornar esse pré-envio; fila assinada não é esse caso. Após possível envio, só liquida com evidência dual finalizada, sem prazo garantido. Não ajuste saldos manualmente por divergência transitória de `reconcile:onchain`.

**Dizer (por que funciona):**
- "Reserva, hash e timestamps estão no **SQLite**, gravados antes de a transação minerar. Nada depende da memória do processo."
- "Na primeira requisição após subir, o ledger é criado e o worker roda `reconcileAll`, que busca todas as operações pendentes de todas as contas e consulta o receipt."
- "A liquidação é **protegida por status**: o `UPDATE` só passa se a operação ainda está `processing`/`submitted`/`unknown`, e o saldo só se move se exatamente uma linha mudou. Duas observações simultâneas ou repetidas não creditam duas vezes."
- "O token reservado só é atestado para AA quando os dois leitores corroboram rede, bytecode e decimais. Atestação antiga baseada só no primário exige revalidação; atestação corroborada sobrevive ao reinício e permite retransmissão autorizada sob indisponibilidade, sem renovar orçamento."
- "Hashes são extraídos do retorno bruto do bundler e persistidos antes da confirmação; erros em campos acessórios não apagam dicas válidas. Recuperar as chaves originais também retoma observação quando o token já foi recuperado por uma versão anterior e o agendamento ficou na sentinela. Ambiguidade continua manual, sem novos relógios ou estorno por timeout."

Ao final da demo, feche esse terminal ou rode `Remove-Item Env:POC_SIGNATURE_TIMEOUT_MS` para não carregar o timeout curto adiante.

---

## 6. Encerramento

- Rode `npm run reconcile:onchain -- --profile "$PROFILE"` somente no ambiente de teste autorizado e interprete o resultado; não anuncie igualdade se houver divergência ou saída inconclusiva (2).
- Recapitule os cenários efetivamente observados, a reserva mantida enquanto inconclusiva e a ausência de crédito duplicado.
- Citar as limitações (abaixo) e o que falta no [roadmap](roadmap-poc-sepolia.md).

---

## 7. Perguntas frequentes (cola)

**EOA ou smart account?** A EOA embedded da Privy é só a dona/assinante. O endereço operacional é uma Coinbase Smart Account (ERC-4337, EntryPoint v0.6), derivada no servidor pela factory on-chain. Ela guarda os tokens e executa a UserOperation; a EOA nunca envia transações nem guarda Mock USDC.

**Por que sem paymaster?** Escopo e simplicidade: o paymaster ficou fora do roadmap. A smart account paga o próprio gas em ETH Sepolia e a tesouraria paga o gas dos envios MB → wallet. Um paymaster patrocinado seria o próximo passo para o usuário não precisar de ETH.

**Por que não confiar no hash do cliente?** Hash é localizador, não prova. Confirmação/falha atribuída exige evidência dual concordante e receipt canônico não posterior ao checkpoint `min(safeA.number, safeB.number)`, cujo hash ambos corroboram. Cabeças individuais coerentes não precisam ter a mesma altura. Em AA, `handleOps` completo corresponde a operações/eventos ordenados, com segmento alvo exato. Falha só estorna reserva durável atribuída; legado ambíguo fica manual. Candidato atual e histórico são privados até decisão terminal. `handleAggregatedOps` permanece indeterminado.

**O que é simulado e o que é real?** Simulados: a conta custodial do MB (ledger SQLite), o login demo com código na tela e a tesouraria como representante do MB. Reais: o token Mock USDC na Sepolia, as transações, a smart account, a assinatura Privy e o bundler. Nada usa ativos de valor ou APIs do Mercado Bitcoin.

**E se a rede ou o bundler cair?** A operação vira `unknown` e o worker continua consultando. A reserva permanece até haver evidência suficiente para liquidar ou estornar.

**Dois domínios garantem independência?** Não. HTTPS e origens distintas são o mínimo validado. O operador escolhe provedores operacionalmente independentes; conluio ou erro comum às duas fontes continua sendo limite.

**Limitações conhecidas** (detalhes em [security.md](security.md)):
- Operações sem recibo podem exigir conciliação manual. O worker retoma hashes e operações assinadas que já estejam persistidos.
- Processo único: SQLite local, barramento SSE e rate limiter em memória. Várias réplicas exigiriam PostgreSQL e pub/sub.
- Depósitos feitos fora do app direto na smart account não são importados no ledger.
- Login demo não é autenticação de produção.
