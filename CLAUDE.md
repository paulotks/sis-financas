# CLAUDE.md — sis-financas

Sistema financeiro **pessoal** do Paulo, alimentado por **Open Finance via Pluggy (Meu Pluggy)**.
Roda num servidor dele (Docker, sempre ligado); o desenvolvimento é no PC (Windows). Repositório **público**, compartilhado com amigos: github.com/paulotks/sis-financas
Contexto pessoal (bancos, PC, pastas, notas) fica em `CLAUDE.local.md`, fora do Git: nunca copie de lá para arquivo versionado.

Responda em **português**. Explique decisões em linguagem simples, sem jargão desnecessário.

## Comandos

```powershell
npm install        # na raiz (workspaces api + web)
npm run dev        # API :3333 + front :5173 (proxy /api -> 3333)
npm run typecheck  # tsc nos dois workspaces — rodar antes de todo commit
npm test           # sincronização e API contra uma Pluggy falsa (base temporária)
npm run build      # compila api/dist e web/dist
npm start          # produção local: tudo em http://127.0.0.1:3333
```

**O app de uso diário roda no servidor** (docker compose, serviço `financas`; onde fica e como entrar: `CLAUDE.local.md`). A **base real está lá**;
`data/` no PC é só uma cópia para desenvolver.
- Ler ou gravar dado real = pela API do servidor (por ssh), nunca na base do PC.
- Publicar: commit e push no `main`, depois o deploy (como: `CLAUDE.local.md`; o servidor faz `git pull` do GitHub e reconstrói a imagem).
  Com `api/src/db.ts` mudado, cuidado: `migrar()` roda na base real ao subir (com a cópia automática antes) e depois dela o código antigo não sobe.
- Mudou `mcp.ts`: o deploy já basta (o conector relê as ferramentas).
- `app-windows.ps1` e `npm run app:*` são para quem roda o app no próprio Windows (README); aqui não se usam mais.

Node **22.13+** (usa `node:sqlite`, sem dependência nativa).

## Estrutura

```
api/src/
  env.ts          carrega ../.env (process.loadEnvFile); porta, DB_PATH, PLUGGY_API_URL
  db.ts           SQLite + MIGRACOES (controle por PRAGMA user_version) + cópias automáticas + helpers
  pluggy.ts       cliente Pluggy: /auth (apiKey em cache ~110 min), /connect_token, items, accounts, bills, investments, /v2/transactions
  sync.ts         item -> contas e cofrinhos -> lançamentos -> faturas -> investimentos (relê 365 dias; remove duplicados dos últimos 60);
                  automática: ao subir e a cada `SYNC_AUTO_HORAS` (3; 0 desliga), só o item com `lastUpdatedAt` novo ou com erro
  adaptadores.ts  o que é peculiar de cada banco, por código COMPE (sem db.ts; spec em docs/specs/adaptadores.md)
  categorizar.ts  regras do Paulo > mapa de categorias Pluggy > sem categoria
  recorrentes.ts  detecta cobranças mensais e aplica as decisões (função pura)
  grupos.ts       os grupos de categoria (puro: o MCP também usa)
  mcc.ts          tipo de loja pelo MCC do cartão (tabela fixa, ISO 18245; puro): só para lembrar a compra, nunca categoriza
  totais.ts       os totais do mês (BASE_RESUMO, GASTO, SOMA), a régua da renda, o normal das categorias e a lista de recorrentes: consultas, sem rota
  ritmo.ts        o alarme: projeção do mês, renda esperada, nível (funções puras; as consultas ficam em totais.ts)
  patrimonio.ts   soma das posições e foto diária dos saldos
  metas.ts        o que as metas pedem por mês, progresso pela posição ligada e previsão (as rotas ficam em server.ts)
  faltas.ts       avisos do que o banco não mandou: parcelas previstas, fatura que não fecha, gasto que o limite já conta
  a-caminho.ts    compras a caminho: o aumento do limite que os lançamentos ainda não explicam (função pura + leitura; soma no gasto, em totais.ts)
  antecipados.ts  compra lançada antes de o banco mandar: casar com a oficial, herdar, separar (casar é função pura; `conciliar` grava)
  compromissos.ts Contas do mês: contas à mão, recorrentes que saem de conta e a fatura de cada cartão, pelo vencimento, com o pago (funções puras + a leitura do mês; o ano chama a do mês 12 vezes)
  server.ts       rotas Fastify + zod; serve web/dist se existir
  mcp.ts          MCP: ferramentas sobre a API (servido em POST /mcp pelo server.ts)
  tipos.ts        o formato das respostas, só tipos: as rotas declaram, tela e MCP leem (nada que abra a base: a tela confere com o tsc dela)
web/public/sw.js  cópia no aparelho para ver com o PC desligado (só leitura, faixa "PC desligado"): rede primeiro, cópia se cair.
                  `guardarTudo` (api.ts) baixa todas as telas quando muda `GET /api/versao` (conta gravações e sincronizações).
                  Tela ou consulta nova: entra em `baixarTudo`, com o mesmo endereço que a página pede.
web/src/
  lib/api.ts            chamadas + formatação (BRL, datas, meses); os tipos das respostas vêm de api/src/tipos.ts
  lib/pluggyConnect.ts  carrega o widget Pluggy Connect sob demanda
  components/           SeletorMes, SelectCategoria, CampoDinheiro, Patrimonio, LinhaPatrimonio, SelectSentido, OferecerRegra (corrigiu a categoria -> cria regra com um clique), ComprasDoEstorno, Alarme (topo do Resumo PF), RitmoLateral (menu, sempre o mês atual), Grafico (moldura dos gráficos: legenda, tabela, dica e cores por assunto), Icone (SVG do menu, sem biblioteca)
  pages/                Resumo, Lancamentos, Orcamento, ContasDoMes (menu logo depois de Orçamento; abas Mês e Ano), Metas, Analises (Recharts 3, carregada sob demanda), Recorrentes, Contas (com patrimônio), Categorias, Conexoes
  styles.css            tema escuro (variáveis CSS: cores, --raio-*, --fs-*, --esp-*); sem framework de CSS
                        celular (até 768px): topo fino + menu numa barra embaixo com "Mais" (popover). Tabela larga ganha
                        .cartoes + classes por coluna (c-*) e vira cartão abaixo de 640px; aviso de ação usa .aviso.flutuante
```

## Regras de segurança (não negociáveis)

- `PLUGGY_CLIENT_ID` / `PLUGGY_CLIENT_SECRET` ficam **só** no `.env` da raiz (no `.gitignore`). Nunca no front, em log, em commit ou no chat. Não leia nem exiba os valores.
- O navegador só recebe o Connect Token (vale 30 min), criado em `POST /api/pluggy/connect-token`.
- A API escuta **só em 127.0.0.1**. O hook `onRequest` recusa POST/PATCH/DELETE de origem que não seja `localhost`, `127.0.0.1` ou `meu-financeiro.localhost`, na 5173 ou na porta da API. Também recusa qualquer pedido com `Host` de fora (DNS rebinding). Não afrouxe: nome novo aqui só se terminar em `.localhost` (reservado, ninguém registra). Única exceção: `ORIGEM_EXTERNA` (`.env`, só https) entra como **origem** de escrita, nunca como `Host`; é o túnel com login da Cloudflare Access na frente, que reescreve o `Host` para `meu-financeiro.localhost`.
- `data/` (a base), `.env` e `CLAUDE.local.md` nunca vão para o Git. Antes de commitar, confira o `git status`.
- O repositório é público: nada de nome de pessoa, saldo, valor, extrato, contagem ou data de lançamento real, em arquivo nenhum nem em mensagem de commit.
- Validar toda entrada com zod; SQL sempre com parâmetros (`?`), nunca concatenando valor.

## MCP do app (`api/src/mcp.ts`)

- Só repassa pedidos para a API em 127.0.0.1. **Não importe `env.ts` nem `db.ts` nele**: tudo passa pelas rotas, com as mesmas validações da tela.
- Entrada única: `POST /mcp` em `server.ts` (Streamable HTTP sem sessão, um servidor por pedido; conector remoto pelo túnel). O `/mcp` não tem login próprio: a tranca é a Cloudflare Access (Managed OAuth) na frente do túnel, e o hook de Host/origem vale igual.
- Saída campo a campo, nunca a linha inteira: número da conta e `bruto` não saem. Dinheiro em **reais** só nessa borda.
- Sem conectar banco, apagar, trocar PF/PJ, bens, responder se a conta usa cofrinho, encerrar meta, ligá-la a uma posição ou marcar lançamento como ignorado: muda os totais e fica só na tela (o teste confere a lista de ferramentas). PF é o padrão.
- **Exceção: conta e lançamento manual** (item 84, `docs/specs/lote-8.md`): o MCP faz tudo o que a tela faz, inclusive criar e apagar a conta manual (com PF/PJ) e o lançamento manual. **Apagar é em duas etapas:** a primeira chamada devolve o que vai sumir (conta: quantos lançamentos e o total; lançamento: descrição e valor), a segunda só apaga repetindo esses números. Não conte com o agente perguntar antes. Vale só para o que é manual: conta e lançamento do banco continuam sem apagar pelo MCP.
- **Antecipado** (item 92): o MCP lança (várias; uma inválida derruba todas, a igual ou parecida com uma já lançada volta sem gravar e só entra, depois do ok, com os ids de **todas** as parecidas em `outra_compra`: não troque por um `true`, a IA o usaria sem perguntar), edita e apaga em duas etapas, como no manual. **Juntar e separar ficam só na tela.**
- Recorrente: o MCP só **propõe** (`propor_recorrente`, coluna `proposta`); nada muda até o Paulo aceitar na tela. Nunca ligue o MCP ao `PUT /api/recorrentes`.
- Compra a caminho: o MCP só diz quais são as parceladas, com o resto à vista (`responder_compra_a_caminho`); "não é compra" e desfazer ficam na tela, e a API recusa o MCP por cima de "não é compra" (`pelo_mcp`).
- Total da fatura aberta: o MCP informa, troca e apaga (`informar_fatura`; não muda gasto, e o banco vale mais ao fechar).
- Conta à mão (Contas do mês): o MCP cria e edita (`definir_compromisso`) e marca ou desfaz o pago (`marcar_compromisso_pago`); **não apaga** (o teste confere).
- `criar_regra` exige o `total_previsto` da prévia (quantos mudam de categoria: depende da categoria, e sai do mesmo `calcular` da gravação) e não troca regra existente sem `substituir`. Não afrouxe: uma regra recategoriza o histórico inteiro, e o Cowork gravou sem pedir confirmação (não conte com ela como trava).
- **O MCP acompanha o sistema sempre**: tela ou dado novo entra no MCP no mesmo lote (menos o que está proibido acima). Mudou uma convenção de dados? Atualize também `CONVENCOES` em `mcp.ts` (é o que o Claude do conector sabe).
- Toda ferramenta recusa campo desconhecido (`strict`, posto no `registerTool` de `mcp.ts`); objeto dentro de lista leva o próprio `.strict()`.
- SDK `@modelcontextprotocol/sdk` 1.x; a v2 exige zod 4 (migrar os dois juntos).

## Convenções de dados

- Dinheiro em **centavos** (INTEGER). Saída é **negativa**. O sinal vem do `type` da Pluggy (`DEBIT` = saída), não do sinal de `amount`, que varia por banco/cartão. Outro `type` ou valor ilegível: o lançamento é recusado (o que já estava na base fica) e vai para `conexoes.erro`.
- Datas em `AAAA-MM-DD` (texto). Mês = `AAAA-MM`.
- Horário gravado pelo app é **local**, `AAAA-MM-DD HH:MM:SS` (o `DEFAULT` das colunas; `agora()` em `db.ts` põe também os milissegundos): compara-se como texto. Só `conexoes.atualizado_pluggy` (vem do banco) é UTC, com `Z`. Nunca grave `toISOString()`.
- Nomes de tabelas, colunas, rotas e variáveis em português (`lancamentos`, `valor_centavos`, `/api/contas`).
- **Migrações:** só acrescente um novo item ao fim de `MIGRACOES` em `db.ts`. Nunca edite uma migração que já existe — a base do Paulo já rodou. `migrar()` desliga `foreign_keys` antes do `BEGIN` (senão o `DROP TABLE` de quem recria tabela apaga em cascata) e confere com `foreign_key_check`: migração que deixa órfão é desfeita e o app não sobe. Por isso, **dentro de migração não há cascata**: apague os filhos à mão. Base mais nova que o código é recusada: depois de migrar, o `dist` antigo não sobe (para voltar, restaure a cópia, ver README).
- **Cópias da base** (`copiar` em `db.ts`): uma por dia e uma antes de migração pendente, 14 de cada, em `COPIAS_DIR` (`.env`; padrão `copias/` ao lado da base). Sem a cópia, não migra. Teste e worktree têm que apontar para outra pasta (sem `.env` já apontam): na mesma pasta, girariam as cópias de verdade.
- `lancamentos.id` = id da transação na Pluggy (chave do dedupe). A sincronização **atualiza** dados do banco mas **preserva** o que é do usuário: `descricao`, categoria com `categoria_manual = 1`, `notas`, `tags`, `ignorado`.
- Categoria: regra (texto *contido* na `descricao_original`, sem diferenciar maiúsculas) > movimento interno do banco (`internos`, em `adaptadores.ts`) > categoria da Pluggy mapeada em `MAPA_PLUGGY` > `NULL` (pendente). Edição manual nunca é sobrescrita. A API reaplica tudo ao subir, ao sincronizar e ao editar o que o cálculo lê (regra, categoria ou "ignorar" de lançamento, pessoa ou "ocultar" de conta). Regra é sempre por texto *contido* (nunca igualdade), com `sentido` (saída/entrada) e `conta_id` opcionais (nulo = vale para tudo); repetir texto + sentido + conta troca a categoria da regra. Desempate: prioridade > texto mais longo > com conta > com sentido.
- `NOMES_FIXOS` (nomes usados em `MAPA_PLUGGY` e nos `internos`): o código acha a categoria pelo nome, então a API recusa apagar, renomear, mudar de grupo ou mesclar (409). Apagar só categoria sem uso: `regras` e `orcamentos` têm `ON DELETE CASCADE`.
- Movimento interno vem em **par** (+X e −X) e a Pluggy dá categoria diferente a cada perna (cofrinho do MP, débito automático de fatura). Só tirar do resumo quando as **duas** pernas saem juntas: tirar uma só distorce o mês. Pix no crédito do Nubank tem **três** pernas (`pixNoCredito`, nas `trocas` do adaptador, casadas pelo horário): o gasto é a cobrança no cartão, que herda a categoria do Pix se não tiver a própria; as duas da conta saem do resumo, acima das regras. Nunca muda o resultado do mês.
- **Adaptadores** (`adaptadores.ts`): o peculiar de um banco entra ali, só com caso real, e vale só nele (`conexoes.banco`, código COMPE; o cartão herda o da conexão). Banco sem entrada = padrão. `banco` **nulo** = ainda não se sabe: valem `internos` e `trocas` de todos, senão as regras reaplicadas na subida mudariam totais antes da primeira sincronização; peça nova não vale para nulo. Adaptador traduz, nunca inventa o que o banco não mandou; `bruto` não muda.
- Fora do trial a Pluggy pode mandar `category: null`; o sync guarda a última categoria conhecida.
- Grupo `transferencia` (Transferência entre contas, Pagamento de fatura, Investimentos) fica **fora do resumo**: não é gasto nem renda. Guardado = entradas − saídas.
- **Totais do mês:** Resumo, orçamento e o rodapé de Lançamentos usam o mesmo SQL (`BASE_RESUMO` e `GASTO` em `totais.ts`); Resumo e orçamento somam ainda as compras a caminho, que não são lançamento e por isso não estão no rodapé. A tela não refaz a regra: lê `soma` e `estorno` do lançamento, `tipo` da categoria. Entrada (em conta ou cartão) com categoria de gasto é **estorno ou reembolso e abate** a categoria; sem categoria não abate (pode ser renda ou fatura paga). Rendimento de conta (`proceeds interests`) é Renda.
- **Orçamento** (`orcamentos`): só PF; o valor vale do mês em diante até a próxima linha da mesma categoria; 0 = sem orçamento.
- **Renda esperada**: linha de `orcamentos` numa categoria do grupo `renda` (nunca soma no planejado de gasto); sem nenhuma, mediana dos 3 últimos meses fechados. É a régua do alarme (`GET /api/ritmo`, só PF): renda extra não alivia o mês aberto. A projeção e a curva do mês param no último dia com dado de todos os bancos (`ultimoDiaComDado`). Meses antes do primeiro com renda completa (`inicioDaAnalise`, ou o escolhido em Análises: `config.inicio_analise`) não têm veredito. Normal de categoria nulo = não há o que comparar (nunca vira zero). Contas e decisões em `docs/specs/lote-3.md`.
- **Metas** (`metas.ts`, contas em `docs/specs/lote-6.md`): só PF. Teto = renda esperada − o "por mês" das metas (sem renda, o teto é o orçado e a meta não desconta); amarelo = passou do orçado **ou não sobra para as metas**; vermelho só para passar da renda. `metas_mensais` funciona como `orcamentos`: vale do mês em diante, 0 = não pede nada; encerrar põe 0 do mês atual em diante e o passado fica. O mês se mede por entradas − saídas; o alvo, pelo saldo de **uma** posição (`origem` + `ref_id`, sem FK; posição fora do patrimônio = sem medida, nunca zero). Dívida sem "por mês" não mexe no teto: a parcela já é gasto. Nada fixo no código.
- **Patrimônio** (`patrimonio.ts`): contas + investimentos + `bens` (linhas manuais; negativo = dívida; 0 = quitado ou vendido, que guarda a evolução; apagar muda os dias anteriores) − cartões. O saldo do cartão no Open Finance é o **limite usado** (já com parcelas futuras): nunca somar `faturas` junto. Investimento resgatado vira `status = TOTAL_WITHDRAWAL` (não some da Pluggy). Cofrinho e caixinha (`salvarReservas` em `sync.ts`) viram investimento de tipo `RESERVA`, que segue a pessoa e o "ocultar" da conta e **só soma com `contas.usa_reservas = 1`** (pergunta no cartão da conta; nulo = não respondeu, e o valor pode estar numa linha de `bens`); o que sai da lista vai a 0, nunca se apaga. A evolução vem de `saldos_diarios`: uma foto por item a cada sincronização, porque o saldo é sobrescrito. Saldo, limite e total de fatura que vêm nulos mantêm o último; `contas.atualizado_em` diz quando o saldo foi lido.
- **Recorrentes** (`recorrentes.ts`, contas em `docs/specs/lote-5.md`): detecção refeita a cada leitura, uma linha por cobrança; `recorrencias` guarda só a decisão por `chave` (descrição original sem acento, número e símbolo: **não mude `chaveDe` nem `nomeDe`**, perde ou troca de alcance as decisões) + um valor que a cobrança já teve (0 = o nome todo, decisões antigas). Ignorada = não é recorrente; cancelada = acabou (avisa se cobrar de novo). Sugestão conta no alarme. Atrasada = a próxima cobrança antes de `ultimoDiaComDado`; parada (45 dias) conta de hoje, porque é ela que tira do alarme.
- **Dado que falta** (`faltas.ts`, regras em `docs/specs/avisos.md`): o aviso não soma no gasto nem no patrimônio. As parcelas previstas entram na projeção e podem mudar o nível. Falta real não se esconde; exceção de banco, só por peça do adaptador (`totalDaFatura`).
- **Compras a caminho** (`a-caminho.ts`, spec em `docs/specs/compras-a-caminho.md`): só no banco com a peça `comprasACaminho`. Parte do **aumento** entre fotos de
  `saldos_diarios`, nunca do nível do limite (traz resíduo antigo). Soma no gasto do mês da véspera em todo total (`totaisDoMes` e `totaisPorMes`), sem ser
  lançamento nem ter categoria; na projeção entra uma vez, fora do ritmo. O mesmo dinheiro sai de `nao_apareceu`. Acima de R$ 500 só soma com resposta
  (`respostas_aumento`: a lista das parceladas, o resto à vista; "não é compra" e desfazer, só na tela). As compras chegam
  por dia inteiro e em ordem: só contam os aumentos lidos **depois da última compra que chegou**, e do primeiro deles saem as que já chegaram desde a leitura
  anterior. Queda vale zero e crédito **não entra** na conta: na dúvida, soma a menos. Não tente casar compra com aumento nem usar a hora dela (não prevê a leitura).
  `aumentos` nulo = não dá para saber, nunca zero.
- **Antecipados** (`antecipados.ts`, spec em `docs/specs/antecipados.md`): só no banco com a peça `antecipados`. É uma linha de `lancamentos`
  (`antecipado-<uuid>`, `bruto` nulo, sempre a 1ª parcela), então soma sem SQL novo; a tabela `antecipados` guarda hora, final, o par e o `print` (como veio,
  mais cada versão que a edição trocou: é com ele que a repetição se compara).
  `conciliar` refaz os pares em toda sincronização (depois de `removerSumidos`) e em toda gravação. Com par, firme ou em dúvida, a oficial soma e o
  antecipado fica `REMOVIDO`. Só casa com compra à vista ou 1ª parcela. Dúvida nunca vira par firme sozinha; par separado não volta. Oficial
  do par que some do banco = `conferir` 2: não soma até o Paulo decidir. Substituta dela, só a do mesmo instante (`recriadas`), nunca por loja e valor:
  seria a recompra de outro antecipado, e somaria em dobro. A faixa da dúvida (`relacao`) foi medida na história: não alargue sem medir. Em compras a
  caminho ele **não é compra que chegou** (não encerra dias): desconta parcela × N do aumento.
- **Contas do mês** (`compromissos.ts`, spec em `docs/specs/lote-7.md`): só PF, sem conta oculta, lente de caixa (pelo vencimento, no
  mês em que o dinheiro sai), com o total do próximo mês separado em Análises. O ritmo do mês aberto, o Resumo futuro e Análises usam a mesma previsão de
  parcelas de cartões manuais e conectados, recorrentes e contas à mão. No ritmo, as fixas incluem as lançadas (até o resto da fatura manual) e as previstas.
  O pagamento identificado entra pelo valor real, fora do dia a dia. A marca sem lançamento só retira a previsão. A leitura do caixa não muda categoria nem lançamento
  (exceção: o valor da fatura do cartão manual, digitado aqui, refaz o resto, que soma). Linha =
  conta à mão, recorrente que sai de conta (a do cartão está na fatura; ignorada nunca) ou a fatura de um cartão (conectado ou manual). Valor da fatura = o **total do banco** (o que ele cobra, já com o
  que ficou da anterior; `totalDaFatura` é só do aviso 70); sem o total, a aberta vale o que já está nela e a que ainda não abriu é estimada. Pago = Pagamento de fatura positivo no lado do cartão, pela
  **janela de datas** (do fechamento dela ao da seguinte), nunca pelo `fatura_id`. Atrasada = vencimento antes de `ultimoDiaComDado`. Não paga com
  a seguinte já fechada = "foi para a fatura seguinte". O dia do fechamento é do próprio ciclo, menos no banco com `fechamentoAbreOSeguinte`; o dia da compra (saída) é o do adaptador (`diaNaFatura`: no Nubank, a véspera do fechamento pela data de Brasília já é da seguinte), senão a `data`.
  A única ação que mexe em total é Confirmar/Ignorar sugestão, o mesmo `PUT /api/recorrentes` da página Recorrentes.
  **Conta à mão** (tabelas `compromissos` e `compromissos_pagos`): vale de `inicio` a `fim`; o pagamento é achado **a cada leitura**, sem guardar id:
  saída de conta PF que não é cartão, com os filtros de `NO_RESUMO`, no mês e até hoje, cujo `nomeDe(chaveDe(descricao_original))` contém o `texto`
  (gravado já com a mesma normalização, 3 letras ou mais). Disputa: pelo valor mais próximo do esperado, um lançamento por conta, empate sempre com
  o mesmo dono. O texto **não é regra de categoria**. Marca à mão só vale quando nada casou. **A conta à mão escolhe primeiro:** a cobrança que
  ela pegou sai da recorrente (naquele mês a recorrente fica só com o que sobrou, sem projeção), e a que perdeu a última cobrança não aparece mais
  a pagar (o passado que a conta à mão não pegou fica); a página Recorrentes não muda.
  **Aba Ano:** cada coluna é a aba Mês daquele mês, pela mesma função (nunca refaça a regra na grade). Rodapé: o mês que passou pelo pago e pela
  renda que entrou, do atual em diante pelo esperado; a fatura que foi para a seguinte conta só o que foi pago dela (o resto está na seguinte).
  Antes do início da análise, o mês que passou fica sem livre (renda incompleta). Ano até 2100.
- **Fatura aberta** (item 96, `docs/specs/fatura-aberta.md`): cartão conectado, ciclo que já abriu, sem o total do banco (`ate_agora`). Vale lançado + parcela do ciclo que o banco não mandou +
  compra adiada que volta nela + a caminho do ciclo. Média e recorrentes que ainda vêm são **só referência**. Parcela vai por ciclo, **uma por fatura**, contando da
  última vista, nunca pela data. `previstas(hoje)` continua só com os meses depois do atual. O ritmo e a fatura incluem as atrasadas (`desde`).
  Só no ritmo do mês fechado e no seu acumulado, o gasto inclui as parcelas previstas de cartões conectados que o banco ainda não mandou.
  O valor vem separado em `parcelas_previstas` (MCP: `parcelas_previstas_no_gasto`). Sai quando chega essa parcela ou uma posterior,
  ou quando passam mais de três meses desde a base da última parcela vista, inclusive se faltava só a última. Resumo e Análises mantêm seus totais.
  **Total informado** (`faturas_informadas`): substitui o cálculo e soma só compra feita depois de `visto_em`; na dúvida, a menos. O total do banco vale mais.
  **Compra adiada** (peça `comprasAdiadas`): a compra é gasto uma vez, no mês dela; crédito e nova cobrança saem do resumo juntos ou nenhum. Sem par certo, nada muda.
- **Tipo de loja** (item 82): `lancamentos.mcc` vem de `creditCardMetadata.payeeMCC` (só cartão); o nome sai de `mcc.ts` na API (`tipo_de_loja`).
  Final do cartão e hora da compra (`cartao_final`, `compra_em` em Brasília, "AAAA-MM-DD HH:MM" ou só a data; UTC, menos no banco com `horaLocal`) são lidos do `bruto` no `SELECT_LANC`, sem coluna.
  Nada disso entra em categoria nem em total.
- Contas têm `pessoa` PF/PJ. Conta PJ não entra no orçamento da casa. O resumo filtra por pessoa.
- **Conta manual** (item 84, `docs/specs/lote-8.md`): `contas.item_id` **nulo** (cartão = `CREDIT`; carteira = `BANK` com `subtipo = 'CARTEIRA'`).
  A sincronização e a tela Conexões só passam por `conexoes`: nunca a tocam. Saldo nulo = fora do patrimônio. Consulta que junta `conexoes`
  com `contas` usa `LEFT JOIN` quando a manual tem de aparecer; no cálculo de categoria o banco dela é `'manual'` (nulo aplicaria os `internos`
  de todos). Lançamento manual: id `manual-<uuid>`, `descricao_original` = descrição (regra e recorrente casam por ela), `fatura_mes` no cartão.
  Só as rotas `/manuais` editam por inteiro e apagam, e elas recusam o que veio do banco. Apagar conta ou lançamento manual é em duas etapas
  (a rota exige os números que a primeira mostrou). **Pagamento vinculado:** do `comeca_em` em diante, saída de conta conectada que não é
  cartão cujo `nomeDe(chaveDe(descricao_original))` contém o `texto_pagamento` de um cartão manual vira Pagamento de fatura, em `calcular`
  (`categorizar.ts`): acima das regras, abaixo da edição à mão. Não é regra. Marca avulsa = `lancamentos.paga_conta_id` + Pagamento de fatura à mão.
  **Fatura do cartão manual:** valor em `faturas_manuais` (por mês do vencimento); o não detalhado é o lançamento `resto-<cartão>-<mês>`, mantido
  pelo app (`refazerResto` em `server.ts`, na transação de toda gravação na fatura), em "Cartões não conectados": não se edita e fica fora de
  Recorrentes. Nada de fatura ou compra antes do `comeca_em` (o pagamento ainda é gasto ali).
  Em Contas do mês (itens 87 e 88): sem valor, a fatura manual é estimada por `max(média do que não é parcela, comprometido)` + as parcelas
  que ainda vêm das faturas detalhadas (cada compra pela mais recente); a recorrente cujo nome contém o `texto_pagamento` não se projeta do `comeca_em` em diante.

## Pluggy — o que já se sabe

- Conector **MeuPluggy** (gratuito para o titular, até 5 conexões).
- `POST /connect_token`: `clientUserId` vai **dentro de `options`**; `itemId` na raiz só para reconectar.
- Transações: usar **`GET /v2/transactions`** (cursor; `next` é a query string pronta, `?accountId=...&after=...`: anexar ao caminho, nunca mandar inteira em `after`). O `/transactions` v1 é removido em **31/12/2026**.
- A Pluggy cria lançamentos com **data passada** e parcelas com **data futura** (`PENDING`), e ao fechar a fatura pode **apagar e recriar** um lançamento com outro id. Por isso a sincronização relê a janela toda e `removerSumidos` (`sync.ts`) tira o antigo, passando a edição do usuário para o substituto. Só roda com a lista completa (`listaCompleta`: `UPDATED` + `SUCCESS`, ou parcial com `transactions` e, no cartão, `creditCards` atualizados no `statusDetail`); fora disso a sincronização só acrescenta. Editado sem substituto vira `status = 'REMOVIDO'`: fica na lista e **não soma** (toda consulta de totais precisa excluir).
- Há banco que manda as parcelas, a confirmar e às vezes já confirmadas, com a data da compra (item 91): `datarParcelas` (`sync.ts`) põe cada uma no mês dela pela peça `dataDaParcela`, sempre a partir do `bruto`. Por isso `lancamentos.data` pode diferir do `date` do bruto nessas linhas, e a busca recua até a compra.
- `date` vem em UTC (a documentação manda converter para GMT-3), mas parte das linhas só tem a data (`T00:00Z`) e iria para o dia anterior. Usamos só a parte da data e **não convertemos** (decidido em 2026-11-25; o efeito nos totais é desprezível).
- Itens do MeuPluggy **não** aceitam refresh pela API; a Pluggy atualiza 1x/dia. Por isso a sincronização automática é por checagem (`GET /items/{id}`), não webhook: o webhook pediria uma rota pública sem o login da Cloudflare Access. Nem o widget (`updateItem`) atualiza o item proxy: reautorizar banco = refazer no meu.pluggy.ai (atualiza sozinho a cada 24h). Limite gratuito: 5 conexões ativas do mesmo titular (a tela Conexões mostra n/5). Widget fixado em v2.7.0.
- Banco sem faturas (`/bills`) ou investimentos (`/investments`) responde lista vazia, não erro (conferido em 2026-11-25). Só o 404 passa calado; outra falha não interrompe a sincronização, mas fica em `conexoes.erro` (400 é pedido nosso recusado: não esconder). `/accounts`, `/bills` e `/investments` são por página: ler com `todas()`.
- O banco de verdade está no começo de `bankData.transferNumber` das contas `BANK` (`<compe>/<agência>/<conta>`; o conector é sempre MeuPluggy e o cartão não tem). Pode vir sem o código, e um item pode juntar duas instituições do mesmo grupo: aí `codigoDoBanco` não decide.
- Cofrinhos e caixinhas vêm em `bankData.reservedBalances` de `GET /accounts`, fora do `balance` e de `/investments` (conferido em 2026-11-25). A lista só vem quando `hasReservedBalance` é `true`; `false` = esvaziou; o resto = o banco não informou (manter o último). Banco pode informar uma sobra de centavos que o dono nem considera caixinha: por isso a pergunta por conta. No extrato do Mercado Pago vêm em par (+X/−X); no do Nubank, guardar e tirar não dá para identificar.
- O ambiente de nuvem do Claude (Cowork) **não alcança** api.pluggy.ai. Teste real só no PC do Paulo. Para testes automatizados, use um servidor falso via `PLUGGY_API_URL`.
- Cartões **fora** do Open Finance precisarão de lançamento manual (item 84 do backlog).

## Ferramentas MCP do projeto (usar sempre que necessário)

Configuradas em `.mcp.json` (escopo do projeto). Na primeira vez que abrir a pasta, o Claude Code pede para aprovar os dois servidores.

- **`pluggy-docs`** (`https://mcp.pluggy.ai/mcp`): documentação oficial e atual da Pluggy (API, Connect widget, changelog, receitas).
  **Consulte antes** de escrever ou mudar qualquer código que fale com a Pluggy: endpoints, campos, paginação, widget, erros, conector MeuPluggy.
  Não confie em memória nem em snippet antigo; a Pluggy muda rápido. Exemplos que já quebraram: a URL do widget no snippet oficial dava 404, e `/transactions` v1 sai do ar em 31/12/2026.
  Este MCP **não** acessa os dados bancários do Paulo; só a documentação.
- **`context7`** (`https://mcp.context7.com/mcp`): documentação atualizada de bibliotecas e frameworks.
  **Consulte antes** de usar ou atualizar APIs de Fastify, `@fastify/static`, zod, `node:sqlite`, React, React Router, TanStack Query, Recharts, Vite e TypeScript, sobretudo ao subir de versão major ou quando houver dúvida de sintaxe.
  Fluxo: resolver o ID da biblioteca e depois buscar a documentação do tópico específico.

Se um dos dois estiver fora do ar, diga isso ao Paulo e siga com a documentação oficial na web. Não invente API.

## Sistema antigo (não mexer daqui)

- Python + `financeiro.db` + painel (caminho em `CLAUDE.local.md`). Continua em uso até o novo cobrir tudo.
- Nada dele é importado (item 85, fechado sem código): as regras antigas trocariam escolhas já feitas aqui, e as assinaturas já estão decididas no novo. O histórico de lançamentos fica lá.
- Este projeto nunca escreve na `financeiro.db`.

## Backlog e specs

O que falta, o que foi entregue e as specs ficam em `docs/` (índice: [`docs/README.md`](docs/README.md)). **Para qualquer coisa do backlog** (o que falta, anotar item, escrever spec, implementar, fechar item), **use a skill `backlog`**: o passo a passo está nela, e este arquivo não lista tarefas. Nos `docs/`, só padrões (ver Regras de segurança).

O Paulo não gostou do front antigo por **navegação** e **pouca edição na tela**. Priorize editar direto na tabela/cartão e o menu lateral simples.

## Fluxo de trabalho

- Antes de commitar: `npm run typecheck`, `npm test` e `npm run build` sem erro.
- **Mudou o front? Valide no navegador com o MCP `chrome-devtools`** antes de commitar (os testes automáticos não cobrem a tela):
  1. `npm run dev` (se a 5173 já estiver ocupada, o dev já roda: só use-o; o Vite recarrega sozinho). Ele usa a cópia em `data/`, não a base real.
     **Vai mexer em `db.ts`?** O `npm run dev` é `tsx watch`: salvar uma migração a aplica na hora na cópia de `data/`. Se depois editar a migração, a cópia fica no meio do caminho: refaça a cópia a partir da cópia diária do servidor (onde fica: `CLAUDE.local.md`). O que não pode mudar é migração **já publicada**.
  2. `navigate_page` na rota alterada, `take_snapshot` e `take_screenshot` (tela cheia).
  3. `list_console_messages`: nenhum erro ou aviso novo.
  4. Estados difíceis de provocar (limite, erro, lista cheia): simule a resposta da API com `initScript` no `navigate_page` (sobrescrevendo `fetch`), sem tocar na base nem na Pluggy.
  5. Confira com `evaluate_script` o que importa (texto, botão desabilitado, links) e diga ao Paulo o que foi visto.
  Nunca dispare ações que gravam (Sincronizar, Conectar banco, salvar) contra a base real (a do servidor) só para testar.
- Commits pequenos, mensagem em português.
- Decisões e andamento ficam no Obsidian do Paulo (nota e vault em `CLAUDE.local.md`). Registre lá o que for decidido.
