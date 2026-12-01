# Contas do mês com cartão manual

> Status: **em andamento**. Voltar ao [índice](../README.md).

Itens 87 e 88 ([backlog](../backlog.md)). Decidido com o Paulo em 2026-12-01 (entrevista). Base: [lote-7](lote-7.md) e [lote-8](lote-8.md).

**Por quê:** com cartão manual, Contas do mês fica pessimista. O mesmo pagamento aparece duas vezes (87) e a fatura estimada não acaba
quando as parcelas acabam (88). Tudo aqui é leitura: nada é gravado e nada soma em Resumo, Orçamento, alarme, metas ou patrimônio.

## 87: o pagamento do cartão manual não é também recorrente

Antes do "começa em", o pagamento mensal do cartão manual é gasto em "Cartões não conectados", e o detector o acha como recorrente. Do
"começa em" em diante ele vira Pagamento de fatura (sai do resumo e das cobranças), mas a recorrente continua projetada até parar (45 dias),
e a confirmada que parou fica "atrasada" no mês atual sem prazo para sair. É o mesmo dinheiro da linha da fatura.

- A recorrente cujo nome (`nomeDe(chave)`) contém o `texto_pagamento` de um cartão manual com "começa em" **não se projeta** em Contas do
  mês do mês do "começa em" em diante (nem a pagar, nem atrasada, nem parada). A mesma regra do pagamento vinculado (`categorizar.ts`),
  de todos os cartões manuais (PJ e oculto também). Quem paga é a linha da fatura.
- O que já cobrou fica: as cobranças pagas aparecem no mês delas.
- A página Recorrentes e o alarme não mudam (item 89).

## 88: a fatura manual estimada acompanha as parcelas

Parcela futura não se lança no cartão manual ([lote-8](lote-8.md)): só a fatura detalhada traz "3/10". A estimativa era a média das 3
últimas faturas para sempre, mesmo depois da última parcela.

- **Parcelas previstas:** cada compra parcelada (descrição sem a parcela + total de parcelas + valor) conta uma vez, pela fatura mais
  recente em que aparece. "p/n" na fatura M prevê o mesmo valor em M+1 … M+(n−p). Aparecem na linha como prevista, como nos cartões
  conectados.
- **Média do que não é parcela:** das 3 últimas faturas com valor antes do mês, o valor menos as parcelas lançadas nela (nunca negativo).
  Fatura digitada sem detalhar conta inteira: erra para cima, e acerta ao detalhar.
- **Estimada** (só do mês atual em diante, sem valor digitado nem pagamento) = `max(média do que não é parcela, comprometido) + previstas`.
  Cartão sem parcela lançada dá a média de antes. Mês que passou continua sem estimativa.
- Para a curva descer certa, as faturas precisam ser detalhadas (MCP `detalhar_fatura` ou a tela).

## Fora

- 89: o alarme conta a recorrente do pagamento do cartão manual até ela parar (45 dias). Some sozinho; anotado para ver se incomoda.
