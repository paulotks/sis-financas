# Contas do mês: a fatura aberta

> Status: **entregue**. Voltar ao [índice](../README.md).

Item 96 ([entregues](../entregues.md)). Aprovado pelo Paulo em 2026-12-24. Base: [lote-7](lote-7.md).

**Por quê:** o Open Finance só manda o total da fatura depois que ela fecha. Até lá a página mostrava o maior entre a média das 3 últimas e o já
comprometido: quase sempre a média, longe do que o app do banco mostra. O que interessa na aberta é **quanto já está nela**.

## Até agora

Fatura **aberta** = cartão conectado, o ciclo já abriu e o banco não mandou o total (também nos dias entre fechar e o total chegar). O valor, na tela, no Ano,
nos totais do topo e no MCP, é a soma de:

- os lançamentos do ciclo, com os antecipados;
- a parcela do ciclo que o banco ainda não mandou;
- a compra adiada da fatura anterior que volta nela;
- as compras [a caminho](compras-a-caminho.md) cujo dia cai no ciclo, só a parte que já soma no mês.

A média das 3 últimas e as recorrentes que ainda vêm aparecem como referência, sem somar. Selo "até agora". Ciclo que ainda não abriu e cartão manual seguem
como antes ("estimada").

**Todos os cartões conectados**, sem peça de banco: a regra não depende de nada de um banco, "até agora" quer dizer o mesmo em todos, e o total informado também vale
neles. Nem sempre é o número mais perto do fechamento: no cartão do Mercado Pago a média ficou mais perto em 5 dos 11 fechamentos refeitos, em três deles por quase o mesmo
valor. A média continua à vista, como referência.

## Uma parcela por fatura

`previstas(hoje, desde)` devolve também as parcelas que já deviam ter vindo; só a fatura as pede. A k-ésima depois da última vista vai para o k-ésimo ciclo depois
do dela, **não pela data**: os ciclos têm tamanhos diferentes, e pela data duas da mesma compra cairiam na mesma fatura. A parcela que o app datou pelo dia
da compra (peça `dataDaParcela`) segue a mesma conta, a partir da 1ª. Fatura com o total do banco não recebe previsão, e a que chegou substitui a prevista.

| Quem usa as previstas | O que mudou |
|---|---|
| Contas do mês | passa a ter as que já deviam ter vindo, no ciclo delas |
| Análises (comprometido dos 12 meses) e alarme de mês futuro | nada: só meses depois do atual |
| "Ainda não apareceu" | nada nas parcelas: a do mês continua no aviso, porque o gasto do mês ainda não a tem |
| Compras a caminho | nada: não usa as previstas (parcela não aumenta o limite) |

**Corte do ciclo:** no banco com a peça `faturaPrevista`, a compra a confirmar vai para a fatura que o banco prevê (`billForecastDate`). O fechamento da aberta é
estimado pela distância da última e erra um ou dois dias quando o vencimento anterior caiu perto de um fim de semana. Nas cópias diárias, toda compra a confirmar do
Nubank e do Cartão A acabou na fatura prevista; no banco do Cartão B o campo é outra coisa, e ele fica sem a peça. Depois de confirmado o campo pode mudar de sentido: não se usa.

## Compra adiada ("Pula Compra")

O cliente do Cartão A adia uma compra. Chegam três linhas: a compra e um crédito do mesmo valor, na mesma fatura, e a nova cobrança (`FIN <começo do nome>`), que é
da fatura seguinte, vem **datada do dia do crédito** e só chega depois que essa fatura fecha. Mais um IOF pequeno.

- **Par** (peça `comprasAdiadas`, só naquele banco, nunca com o banco desconhecido): crédito com o texto dele + compra à vista do mesmo valor até 31 dias antes. A cobrança entra no par pelo mesmo valor
  e pelo nome. Um para um. Sem a compra não há par: fica tudo como estava.
- **Cobrança que não casa**, com o nome da compra (outro valor, parcelada ou fora do prazo): também não há par, nem o crédito fica à espera. O crédito volta a abater
  e a cobrança a somar, e o total conta a compra uma vez, no mês da cobrança. Com o nome de outra compra adiada, só essa outra fica sem par.
- **Cobrança de nome desconhecido:** só impede o par se não for anterior à compra e se o total dela (parcela × parcelas) for igual ao da compra ou até 10% maior, com folga
  de centavos para baixo. Os 10% são escolha, sem caso real. Fora disso não tem relação, e o par segue esperando.
- **No gasto:** crédito e nova cobrança são movimento interno, acima das regras; a compra conta uma vez, no mês dela. O IOF segue gasto. Perna decidida à mão
  que ainda conta deixa a outra contando também: a soma fica certa.
- **Na fatura:** a compra entra no ciclo seguinte ao do crédito até a cobrança chegar, e ela a substitui, mesmo sem a ligação com a fatura.
- **No aviso "ainda não apareceu":** a adiada que não voltou sai dele (o limite a tem e ela já é gasto).

## Total informado

O total que o app do banco mostra, com o dia e a hora em que foi visto (sem isso, agora). Tabela `faturas_informadas` (migração 21), um por cartão e mês do
vencimento; só na fatura aberta. Informa-se em "O que tem nela" ou pela ferramenta `informar_fatura`. Repetir troca; apagar volta ao cálculo.

- Substitui o cálculo e soma **só compra feita depois** daquele momento. A de antes que chega atrasada já está nele, assim como parcela, compra adiada e crédito.
- Compra do mesmo dia sem hora: não soma. A caminho: só o aumento cuja leitura anterior (a última com outro valor) é de um dia depois do informado; antes disso ele pode ter
  compra que já estava no total. Na dúvida, a menos.
- **Falta explicar** = informado − o que o app conhecia. Negativo = o app conhece mais.
- O banco mandou o total da fechada: vale o do banco.

## Conferido (cópia da base, fora do Git)

- **No dia do fechamento**, com a base como estava em cada dia (as cópias diárias só alcançam um fechamento por cartão): no Nubank, igual ao total do banco; no Cartão A,
  diferença de cerca de 1%, por compra do dia do corte e compra que ainda não tinha chegado.
- Fechamentos mais antigos: só dá para refazer o ciclo com o que se sabe hoje, porque a primeira importação trouxe tudo no mesmo dia. A maioria bate. No Nubank, as que não batem têm
  lançamento que o banco pôs numa fatura posterior à da data dele, ou compra perto do corte estimado (é o que `faturaPrevista` evita na compra a confirmar; aqui não se vê, porque
  ela já está confirmada). No Cartão A, a maior diferença é na fatura depois da que não veio; a causa das outras não foi investigada.
- No Nubank, a soma da aberta é a mesma dos lançamentos que o próprio banco prevê para ela, e todas as parcelas já vieram.
- Resumo de todos os meses, PF e PJ: só muda o mês em que uma compra foi adiada, pelo valor dela.

## O que fica de fora

- O dia "fecha em" da tela continua estimado: pode errar um ou dois dias.
- Estorno feito depois do total informado: não abate. Informar de novo resolve.
- Compra a caminho grande sem resposta não está na soma (a pergunta fica no Resumo).
- Compra a caminho no dia do corte: o dia do fechamento é estimado, e ela pode ir para a fatura vizinha.
- O IOF da compra adiada chega datado do dia do crédito: sem a ligação, fica no ciclo antigo até a fatura fechar (centavos).
- Adiar uma parcela: sem caso, não forma par.
- Parcela de compra quitada antes da hora continua prevista por até 3 meses (limite que já existia).
