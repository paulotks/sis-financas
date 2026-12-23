# Compras a caminho

> Status: **entregue**. Voltar ao [índice](../README.md).

Item 90 ([entregues](../entregues.md)). Aprovado pelo Paulo em 2026-12-23.

**Por quê:** as compras do Cartão A chegam dias depois (a Pluggy também só as recebe nesse dia), mas o limite usado sobe até o dia seguinte. O gasto do
mês aberto ficava menor que o real. O aviso do que falta ([avisos](avisos.md), item 69) não serve para somar: mede o **nível** do limite e traz um
resíduo antigo que não é compra nova.

## A conta (`api/src/a-caminho.ts`)

Só no banco cujo adaptador liga `comprasACaminho`. Refeita a cada leitura; nada vira lançamento.

1. **Aumento** = a diferença entre duas fotos seguidas de `saldos_diarios`. O nível nunca entra, então o resíduo antigo fica de fora sozinho. Conta na
   **véspera** da leitura, no mês da véspera.
2. **Crédito** (pagamento, estorno) só explica uma **queda** do limite, até 3 dias antes ou depois da data dele: queda + crédito = as compras do mesmo
   intervalo. Nunca se soma a um aumento: pagamento não vira compra. Cada queda tem um dono só (o crédito de valor mais próximo, os maiores
   primeiro). Queda sem crédito conhecido não abate compra de outro dia; crédito sem queda é ignorado. A perna da conta que pagou, se é o total exato
   de uma fatura do cartão, vale até chegar um pagamento no cartão naqueles dias, mesmo com centavos de diferença.
3. **Compra que chegou** abate pela data dela (não pela da chegada). Primeiro, a parcelada listada numa resposta tira a dela. Senão, o aumento em que
   cabe inteira: a leitura do dia, a seguinte e, com foto repetida, até o limite mexer. Senão, um do mesmo valor a até 3 dias (limite atrasado, ou
   compra recriada com outra data). Senão, abate em pedaços. O que passa disso já estava no limite. Da parcelada só a 1/n conta, com `n × parcela`; se
   o limite não mostrou o total, abate só uma parcela, para não esconder as outras compras.
4. **Sobra** até R$ 1 é arredondamento (o banco manda o limite em reais inteiros). Se já chegou parte do aumento e também compra de depois dele, a
   sobra pequena é tarifa ou ajuste e sai. Se não chegou nada dele, fica: o dia pode vir fora de ordem. Depois de 10 dias o que restar volta para o aviso.
5. **Acima de R$ 500** (o que ainda falta chegar do aumento) não soma até a resposta. A resposta é a **lista das parceladas** que há nele (valor da
   parcela e quantas); o resto é à vista, e a lista vazia é "tudo à vista". No mês entram o à vista e **uma** parcela de cada. Cada compra que chega
   tira só a dela. A soma das parceladas não passa do aumento. Ou então "não é compra". Fica em `respostas_aumento`, com o valor do aumento: se ele
   mudar, ou se respondeu "tudo à vista" e chegou uma parcelada dali, pergunta de novo. Os pequenos também aceitam resposta. O MCP só responde que é
   compra, e a API recusa (409) quando já está "não é compra".
6. **Não dá para saber** (nulo, soma zero e a tela diz): saldo que não é da última sincronização, erro nela, status fora de `UPDATED`/`SUCCESS` ou banco
   parado há mais de 2 dias.

## Onde soma

No gasto do mês em **todo** total, para as telas não divergirem: Resumo, alarme, Orçamento (linha própria), Análises e MCP. Na projeção entra uma vez,
depois da conta do ritmo. A recorrente do mesmo cartão com o mesmo valor de um aumento não é prevista de novo. No mês que acabou de fechar continua contando até
chegar: senão o gasto do dia 31 sumiria no dia 1º e voltaria depois.

Não entra em lançamentos, categorias, recorrentes, faturas nem patrimônio. Sai do aviso "ainda não apareceu", inclusive o que espera resposta.

## O que fica de fora

- **Véspera:** a leitura é no fim da tarde, então parte do aumento é do próprio dia dela. Dentro do mês só muda o dia. Na virada, a compra feita no dia
  1º antes da leitura conta no mês anterior até chegar, e aí muda de mês.
- Compra cancelada antes de chegar conta até o prazo, ou até o "não é compra".
- Pagamento ou estorno no mesmo intervalo de compras que passam da metade dele: a queda some ou fica pequena demais para se saber de quem é, e a
  estimativa fica menor até as compras chegarem.
- Aumento pequeno de que nada chegou (tarifa, ajuste) conta até o prazo de 10 dias: não dá para separar de um dia fora de ordem.
- Assinatura comprada junto com outra compra no mesmo intervalo: o valor não bate, e ela segue prevista até chegar.
- Pagamento parcial, ou de fatura sem total, só explica a queda quando a perna do cartão chega.
- Aumento grande sem resposta: quando o que falta chegar cai a R$ 500 ou menos, passa a somar sem perguntar.
- Operação de crédito do banco (adiar uma compra) mexe no limite sem compra: por alguns dias a estimativa erra.

## A hora da compra neste cartão

O banco manda a hora de Brasília marcada como UTC. A peça `horaLocal` (só nele) evita tirar 3 horas ao mostrar a hora e ao prever as parcelas. O dia e o
mês dos totais vêm de `lancamentos.data`, que já era o dia certo. Nada gravado muda: a hora é lida do `bruto`.

## Conferido

Na cópia da base (fora do Git), dia a dia, só com o que era conhecido em cada dia: a estimativa acompanha as compras que chegaram depois, inclusive no
pagamento da fatura, menos na operação de adiar compra. O padrão confirmado é o limite levar o total da parcelada na hora da compra; há exceção, e por
isso a regra da parcela única no passo 3.
