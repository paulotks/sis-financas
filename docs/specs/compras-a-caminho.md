# Compras a caminho

> Status: **entregue**. Voltar ao [índice](../README.md).

Item 90 ([entregues](../entregues.md)). Aprovado pelo Paulo em 2026-12-23.

**Por quê:** as compras do Cartão A chegam dias depois (a Pluggy também só as recebe nesse dia), mas o limite usado sobe até o dia seguinte. O gasto do
mês aberto ficava menor que o real. O aviso do que falta ([avisos](avisos.md), item 69) não serve para somar: mede o **nível** do limite e traz um
resíduo antigo que não é compra nova.

## A conta (`api/src/a-caminho.ts`)

Só no banco cujo adaptador liga `comprasACaminho`. Refeita a cada leitura; nada vira lançamento.

O fato que sustenta a conta, conferido nos lotes reais: **o banco manda as compras por dia inteiro e em ordem.**

1. **Aumento** = a diferença entre duas leituras do limite (`saldos_diarios`). O nível nunca entra, então o resíduo antigo fica de fora. Leitura igual à
   anterior não conta como leitura (o banco pode ter parado). Conta na **véspera**, no mês da véspera.
2. **D** = o dia da última compra que chegou no cartão (à vista ou 1ª parcela; pagamento, estorno e as outras parcelas não contam).
3. Aumento lido **até D** está encerrado e sai inteiro: tudo dele já chegou.
4. Do **primeiro aumento depois de D** saem todas as compras que chegaram feitas desde a leitura anterior (parcelada: `parcela × n`), nunca abaixo de zero.
   O que sobra desse desconto não passa para outro dia.
5. Os **seguintes** contam inteiros. Sobra de até R$ 1 é arredondamento. Depois de 10 dias, volta para o aviso do que falta.
6. **Queda** do limite vale zero, e crédito não entra na conta: pagamento e estorno só podem deixar a estimativa menor.
7. **Acima de R$ 500** (o que falta chegar do aumento) não soma até a resposta. A resposta é a **lista das parceladas** que há nele (valor da parcela e
   quantas); o resto é à vista, e a lista vazia é "tudo à vista". No mês entram o à vista e **uma** parcela de cada. A listada que chega sai da lista. A
   soma das parceladas não passa do aumento. Ou então "não é compra". Fica em `respostas_aumento`, com o valor do aumento: se ele mudar no mesmo dia, a
   lista não vale mais e pergunta de novo; o "não é compra" continua valendo. Os pequenos também aceitam resposta. O MCP só responde que é compra, e a API
   recusa (409) quando já está "não é compra".
8. **Não dá para saber** (nulo, soma zero e a tela diz): saldo que não é da última sincronização, erro nela, status fora de `UPDATED`/`SUCCESS` ou banco
   parado há mais de 2 dias.

## Por que assim

- A primeira versão casava cada compra e cada crédito com um aumento. Cada correção abria outro erro, quase sempre para mais. Esta não casa nada.
- **A hora da compra não serve** para saber em que leitura ela entrou. A foto só guarda o dia; o horário da sincronização não é
  o do dado, e o do dado do banco (fim da tarde) só existe para a última leitura. Nem ele bastaria: o limite demora um tempo variável para subir, e compras feitas antes da leitura às vezes só aparecem
  na do dia seguinte. Cortar pela hora somou a mais na história.
- Por isso o passo 4 desconta o dia D inteiro. O preço é estimar a menos nesse aumento, no máximo o que já estava na leitura de D, até a próxima compra chegar.
- Levar de um dia para o outro o que não coube na leitura de D estimaria melhor nas sequências sorteadas, mas erra mais para mais com tarifa ou com valor
  lançado diferente do reservado, e na história deu quase o mesmo. Ficou de fora.

## Onde soma

No gasto do mês em **todo** total, para as telas não divergirem: Resumo, alarme, Orçamento (linha própria), Análises e MCP. Na projeção entra uma vez,
depois da conta do ritmo. A recorrente do mesmo cartão com o mesmo valor de um aumento não é prevista de novo. No mês que acabou de fechar continua contando até
chegar: senão o gasto do dia 31 sumiria no dia 1º e voltaria depois.

Não entra em lançamentos, categorias, recorrentes, faturas nem patrimônio. Sai do aviso "ainda não apareceu", inclusive o que espera resposta.

Compra lançada antes de o banco mandar ([antecipados](antecipados.md)) desconta do aumento e não encerra o dia.

## O que fica de fora

- **Véspera:** a leitura é no fim da tarde, então parte do aumento é do próprio dia dela. Dentro do mês só muda o dia. Na virada, a compra feita no dia
  1º antes da leitura conta no mês anterior até chegar, e aí muda de mês.
- Compra cancelada antes de chegar, tarifa ou ajuste no limite: conta até chegar compra de um dia posterior, até o prazo ou até o "não é compra".
- Limite que leve **duas** leituras para subir (não visto na história): a compra que já chegou conta de novo até vir a próxima, no máximo 10 dias.
- Pagamento ou estorno no mesmo intervalo de compras: elas só aparecem quando chegarem.
- Dia fora de ordem: se chega compra de um dia posterior, os aumentos anteriores saem mesmo sem as compras deles, que aparecem quando chegarem.
- Parcelada cujo total o limite não mostrou esconde as outras compras do mesmo aumento até a próxima chegar.
- Assinatura comprada junto com outra compra no mesmo intervalo: o valor não bate, e ela segue prevista até chegar.
- Aumento grande sem resposta: quando o que falta chegar cai a R$ 500 ou menos, passa a somar sem perguntar.
- Operação de crédito do banco (adiar uma compra) mexe no limite sem compra: por alguns dias a estimativa erra.

## A hora da compra neste cartão

O banco manda a hora de Brasília marcada como UTC. A peça `horaLocal` (só nele) evita tirar 3 horas ao mostrar a hora e ao prever as parcelas. O dia e o
mês dos totais vêm de `lancamentos.data`, que já era o dia certo. Nada gravado muda: a hora é lida do `bruto`.

## Conferido

- Na cópia da base (fora do Git), dia a dia, só com o que era conhecido em cada dia: nada somado a mais; a menos em alguns
  dias, no máximo as compras de um dia. A operação de adiar compra só gerou pergunta, sem somar.
- Em sequências sorteadas com semente fixa (`api.test.ts`), em ordem e fora de ordem, com parceladas, pagamentos e estornos: nunca passa do que está no
  limite e ainda não chegou, se o limite sobe até a leitura do dia seguinte, fora o arredondamento de R$ 1 por aumento.
