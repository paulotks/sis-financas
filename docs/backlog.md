# Backlog

Só o que **falta fazer**. O que já foi feito está em [entregues](entregues.md); o mapa de tudo, no [índice](README.md).
Como mexer aqui: skill `backlog` (`.claude/skills/backlog/SKILL.md`).

Repositório público: **sem nomes de pessoas, saldos, valores, contagens ou datas de lançamentos**. Só padrões.

- **Tam.:** P pequeno, M médio, G grande.
- **Base:** muda o banco (migração) ou regrava dado da base real. Nesses casos, worktree com cópia da base (ver "Fluxo de trabalho" no `CLAUDE.md`).
- **`#precisa-spec`:** item M ou G sem spec. A spec vem antes do código (skill `backlog`, passo "Escrever a spec").

## 1. Pronto para fazer

O que se sabe basta; cabe entre quaisquer outros.

Nada agora: o próximo sai de "Precisa de spec".

## 2. Precisa de spec

`#precisa-spec`: conversar com o Paulo, escrever a spec em `docs/specs/` e só então implementar.

| # | Item | Tam. | Base | Spec | O que já se sabe |
|---|---|---|---|---|---|
| 10 | Cartão pela competência da fatura, não pela data da parcela (era a fase 3) | G | não | `#precisa-spec` | Dados existem: a maioria dos lançamentos de cartão já tem `fatura_id`. Muda os totais de **todos** os meses e o orçamento: conversar antes. A projeção de parcelas futuras já existe (71, Análises G); o que falta da fase 3 é isto. Não misturar com o 65 |
| 64 | Frente Nubank | M | regrava categorias | `#precisa-spec` (base: [adaptadores](specs/adaptadores.md)) | Já existe: Pix no crédito (54). Entra: caixinha sem nome (62). Exceções do 70: as últimas parcelas de compra antecipada não vêm. Extrato da caixinha conferido: guardar não aparece com nome nenhum, e só há candidatas a retirada, entradas "Transferência Recebida" sem pagador (`operationType` `OUTROS`), que podem ser outra coisa. Sem como distinguir, não entra em `internos`; quem reconhecer marca à mão |
| 6 | Regra põe tag (custo de um evento, sem mudar a categoria) | M | migração | `#precisa-spec` | `lancamentos.tags` já existe; falta em `regras` e o que fazer ao apagar a regra |
| 34 | Análises D, F e J: cada R$ 100 da renda, mapa de calor categoria × mês, patrimônio e dívida no tempo | M | não | `#precisa-spec` (base: [lote 4](specs/lote-4.md)) | O J precisa de mais dias em `saldos_diarios` (ver 60) |

## 3. Esperando um fato

Não adianta começar antes. Quando o fato acontecer, o item vai para "Pronto" ou "Precisa de spec".

| # | Item | Tam. | Base | Spec | Espera | O que já se sabe |
|---|---|---|---|---|---|---|
| 12 | Dedupe quando PENDING vira POSTED | P | não | — | Próxima virada de fatura | Conferir na virada: o V3 (65) depende disto |
| 65 | Frente Mercado Pago (V3) | M | regrava datas e categorias | `#precisa-spec` (base: [adaptadores](specs/adaptadores.md)) | 12 e a virada da fatura | Já existe: cofrinhos e débito automático em `internos`. Entra: reservas com nome (62) e **V3**, a parcela `PENDING` futura vem um mês adiantada (o mês aberto conta duas parcelas da mesma compra e Já comprometido fica adiantado). Correção: no máximo uma parcela por compra (`purchaseDate` + total) por mês; a excedente vai para o seguinte. O sync relê 365 dias, então a data se corrige sem migração, mas passa a diferir do `bruto`: avisar quem repetir a [validação](validacao-dados.md). Exceção do 70: uma parcela fixa ausente em faturas seguidas. Não misturar com o 10. Uma branch só para ele |
| 66 | Frente Cartão A (V4) | M | regrava categorias | `#precisa-spec` (base: [adaptadores](specs/adaptadores.md)) | Próxima fatura | **V4:** o crédito de adiar compra abate o gasto como se fosse estorno. Se a compra voltar na próxima fatura, são três pernas e o crédito só sai do resumo **junto com a nova cobrança**. **V5:** não manda parcela futura (71). A 2ª parcela costuma vir com a data da compra (item 10). Exceções do 69: descontar as parcelas projetadas. Exceções do 70: uma fatura inteira não veio, só o pagamento. Uma branch só para ele |
| 93 | Compra em 12x ou mais: a última parcela pode sumir do app | P | não | — | A 12ª parcela de uma compra que veio com todas juntas (91); conferir até outubro de 2027 | Só se a Pluggy não devolver lançamentos com mais de 365 dias. As parcelas do Cartão A vêm com a data da compra, e a busca recua até ela; sem resposta tão antiga, a parcela parece ter sumido e sai da lista. Some a última de 12x, e da 12ª em diante em 18x e 24x. Conferir se `GET /v2/transactions` devolve a compra depois de um ano; se não, `removerSumidos` não pode tirar parcela cuja compra é mais antiga que a janela |
| 94 | Antecipado em dúvida cuja compra some e volta: vira par firme sem resposta | P | não | [antecipados](specs/antecipados.md) | Primeira compra do Cartão A que sumir ou for recriada pelo banco | Limite aceito: nas cópias guardadas nenhuma compra desse cartão sumiu nem foi recriada. `conferir` = 2 guarda o par que era firme e o que era só palpite, e `conciliar` e `trocarOficial` tratam os dois como firmes. Efeito: se eram duas compras, uma sai da soma e a categoria vai para a outra; na tela, separar desfaz. Correção provável: guardar se era palpite e, na volta, casar de novo |
| 95 | Edição feita na compra do banco não passa para a recriada sem hora | P | não | [antecipados](specs/antecipados.md) | Primeira compra do Cartão A que sumir ou for recriada pelo banco | Limite aceito, pelo mesmo motivo do 94. Só na compra junta com um antecipado e recriada sem hora, ou com a hora mudada: ela fica com a categoria do antecipado, não com a editada depois, e sem a nota. O total fica certo e a edição continua na linha removida. Correção provável: o "Continua valendo" passar também a edição da linha removida |

## 4. Só se precisar

Ideias que só valem se o que já existe não bastar.

| # | Item | Tam. | Base | Quando abrir |
|---|---|---|---|---|
| 8 | Contatos: nome → categoria por direção | G | migração | Só se a regra por sentido e conta (7) não bastar |
| 89 | Alarme conta a recorrente do pagamento do cartão manual até ela parar | P | não | Só se os 45 dias depois do "começa em" incomodarem ([contas-cartao-manual](specs/contas-cartao-manual.md)) |
| 83 | MCC sugere categoria (compra de cartão pendente, sem regra nem categoria da Pluggy) | M | não | Quando aparecer compra de cartão pendente com `mcc` (ex.: a Pluggy mandar `category: null` em compra nova). Conferido em 2026-12-01: nenhum pendente é de cartão (todos de conta, sem MCC). Seria sugestão, nunca acima de regra: marketplace e intermediador enganam |
| 35 | Notificação do Windows quando o mês virar vermelho | P | não | Só se o alarme na tela não bastar |

## 5. Só acompanhar

Nada a fazer agora; reabrir se acontecer.

| # | Item | Situação |
|---|---|---|
| 59 | Reconectar banco pode repetir contas | Problema 1 em "Problemas conhecidos" do `README.md`. Se criar "remover conexão", arquivar em vez de `DELETE`: a cascata (`db.ts:29`, `56`) leva o histórico |
| 60 | Foto do patrimônio só em dia com sincronização ou mudança em bens | Dia sem foto não volta. Pesa no J do item 34 |
| 61 | Fim do `/transactions` v1 da Pluggy (31/12/2026) | Nada quebra: só usamos `/v2/transactions`. Desde 2026-11-23 a Pluggy recusa parâmetro desconhecido em GET: os que enviamos estão na documentação (conferido em 2026-11-25) |
| — | Atualizar `zod` 4 (junto com o SDK do MCP v2) e `@fastify/static` 10 | Sem pressa; consultar o `context7` antes |
