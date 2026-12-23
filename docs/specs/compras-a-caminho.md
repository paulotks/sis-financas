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
2. **Crédito** (pagamento, estorno) volta só para a queda que causou, até 3 dias depois dele: queda + crédito = as compras do mesmo intervalo. Queda sem
   crédito conhecido não abate compra de outro dia. Estorno sem queda é ignorado; pagamento sem queda ficou escondido por compra maior. A perna da conta que
   pagou, se é o total exato de uma fatura do cartão, vale até a do cartão chegar.
3. **Compra que chegou** abate pela data dela (não pela da chegada): a leitura do dia, a seguinte e, com foto repetida, até o limite mexer. O que sobra da
   compra já estava no limite e não abate outro dia. Da parcelada só a 1/n conta, e abate `n × parcela`.
4. **Sobra** até R$ 1 é arredondamento (o banco manda o limite em reais inteiros). Se já chegou compra de depois do aumento, a sobra pequena é tarifa ou
   ajuste e sai: o banco manda por dia inteiro, em ordem. Depois de 10 dias (o maior atraso visto foi 6) o que restar volta para o aviso.
5. **Acima de R$ 500** (o que ainda falta chegar do aumento) não soma até a resposta: à vista, parcelada em N (soma 1/N) ou não é compra. Fica em
   `respostas_aumento`, com o valor do aumento: se ele mudar, ou se a parcelada chegar, a resposta deixa de valer. Os pequenos também aceitam resposta.
6. **Não dá para saber** (nulo, soma zero e a tela diz): saldo que não é da última sincronização, erro nela, status fora de `UPDATED`/`SUCCESS` ou banco
   parado há mais de 2 dias.

## Onde soma

No gasto do mês em **todo** total, para as telas não divergirem: Resumo, alarme, Orçamento (linha própria), Análises e MCP. Na projeção entra uma vez,
depois da conta do ritmo. A recorrente do mesmo cartão que já está num aumento não é prevista de novo. No mês que acabou de fechar continua contando até
chegar: senão o gasto do dia 31 sumiria no dia 1º e voltaria depois.

Não entra em lançamentos, categorias, recorrentes, faturas nem patrimônio. Sai do aviso "ainda não apareceu", inclusive o que espera resposta.

## O que fica de fora

- Compra feita no dia 1º antes da leitura conta no mês anterior até chegar.
- O aumento é do intervalo: duas compras grandes no mesmo dia têm uma resposta só.
- Compra cancelada antes de chegar conta até o prazo, ou até o "não é compra".
- Pagamento parcial, ou de fatura sem total, só explica a queda quando a perna do cartão chega: as compras do mesmo intervalo ficam escondidas até lá.
- Operação de crédito do banco (adiar uma compra) mexe no limite sem compra: por alguns dias a estimativa erra.

## Conferido

Na cópia da base (fora do Git), dia a dia, só com o que era conhecido em cada dia: a estimativa ficou dentro da faixa das compras que chegaram
depois, inclusive no pagamento da fatura, menos em dois trechos: uma operação de adiar compra e uma parcelada. O limite não mostrou o total dessa
parcelada (nem a parcela inteira). Era a única do período: que o limite leva o total na hora da compra é premissa, ainda sem confirmação no histórico.
