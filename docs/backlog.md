# Backlog

Só o que **falta fazer**. O que já foi feito está em [entregues](entregues.md); o mapa de tudo, no [índice](README.md).
Como mexer aqui: skill `backlog` (`.claude/skills/backlog/SKILL.md`).

Repositório público: **sem nomes de pessoas, saldos, valores, contagens ou datas de lançamentos**. Só padrões.

- **Tam.:** P pequeno, M médio, G grande.
- **Base:** muda o banco (migração) ou regrava dado da base real. Nesses casos, worktree com cópia da base (ver "Fluxo de trabalho" no `CLAUDE.md`).
- **`#precisa-spec`:** item M ou G sem spec. A spec vem antes do código (skill `backlog`, passo "Escrever a spec").

## 1. Pronto para fazer

O que se sabe basta; cabe entre quaisquer outros.

| # | Item | Tam. | Base | Spec | O que já se sabe |
|---|---|---|---|---|---|
| 78 | Total da fatura anterior do Cartão B não é gasto | P | regrava categorias | — | Achado no 67: o banco manda o "total da fatura anterior" (−) e o pagamento dele (+) como lançamentos do cartão, sem categoria que os tire do resumo. Na base do Paulo, regras dele já tiram os dois; quem instala do zero vê gasto e entrada a mais. Entra em `internos` do banco, as duas pernas juntas, mas sem valer para banco nulo (hoje `internosDe(null)` vale tudo) |
| 16 | Bens: nome cortado na tela | P | não | — | Lista em `.bens li` (`styles.css`): a coluna do nome divide espaço com 130px do valor. Não conferido na tela |
| 19 | Resumo: % categorizada do mês | P | não | — | O "gasto real" já existe: `saidas` exclui transferências. Falta só a % |
| 18 | Orçamento: sugerir pela média de 3 meses | P | não | — | Menos urgente: o orçamento já foi definido |

## 2. Precisa de spec

`#precisa-spec`: conversar com o Paulo, escrever a spec em `docs/specs/` e só então implementar.

| # | Item | Tam. | Base | Spec | O que já se sabe |
|---|---|---|---|---|---|
| 84 | Lançamentos manuais (era a fase 5) | G | migração | `#precisa-spec` | Para o que não vem pelo Open Finance: cartões fora dele (hoje só como orçamento na categoria "Cartões não conectados", item 9), dinheiro vivo e benefício em cartão próprio (vale-alimentação ou refeição). Decidir: onde entram, se somam nos totais, como não duplicar quando a fatura também chega por outro caminho, e o MCP. Enquanto não existe, benefício assim fica fora da renda esperada também, senão a régua sobe sem o gasto que a consome |
| 85 | Importar regras e assinaturas do sistema antigo (era a fase 6) | M | regrava categorias | `#precisa-spec` | Script opcional e explícito, só regras e assinaturas (o histórico fica lá). Nunca escreve na base antiga. O 44 (índices) já está feito, como pedia. Regra importada recategoriza o histórico: prévia antes, como no `criar_regra` |
| 10 | Cartão pela competência da fatura, não pela data da parcela (era a fase 3) | G | não | `#precisa-spec` | Dados existem: a maioria dos lançamentos de cartão já tem `fatura_id`. Muda os totais de **todos** os meses e o orçamento: conversar antes. A projeção de parcelas futuras já existe (71, Análises G); o que falta da fase 3 é isto. Não misturar com o 65 |
| 64 | Frente Nubank | M | regrava categorias | `#precisa-spec` (base: [adaptadores](specs/adaptadores.md)) | Já existe: Pix no crédito (54). Entra: caixinha sem nome (62). Exceções do 70: as últimas parcelas de compra antecipada não vêm. Extrato da caixinha conferido: guardar não aparece com nome nenhum, e só há candidatas a retirada, entradas "Transferência Recebida" sem pagador (`operationType` `OUTROS`), que podem ser outra coisa. Sem como distinguir, não entra em `internos`; quem reconhecer marca à mão |
| 6 | Regra põe tag (custo de um evento, sem mudar a categoria) | M | migração | `#precisa-spec` | `lancamentos.tags` já existe; falta em `regras` e o que fazer ao apagar a regra |
| 34 | Análises D, F e J: cada R$ 100 da renda, mapa de calor categoria × mês, patrimônio e dívida no tempo | M | não | `#precisa-spec` (base: [lote 4](specs/lote-4.md)) | O J precisa de mais dias em `saldos_diarios` (ver 60) |
| 83 | MCC sugere categoria (pendente sem regra nem categoria da Pluggy) | M | não | `#precisa-spec` | O 82 já grava o `mcc`. O MCC é do lojista: marketplace e intermediador de pagamento enganam; seria sugestão, nunca acima de regra |

## 3. Esperando um fato

Não adianta começar antes. Quando o fato acontecer, o item vai para "Pronto" ou "Precisa de spec".

| # | Item | Tam. | Base | Spec | Espera | O que já se sabe |
|---|---|---|---|---|---|---|
| 12 | Dedupe quando PENDING vira POSTED | P | não | — | Próxima virada de fatura | Conferir na virada: o V3 (65) depende disto |
| 65 | Frente Mercado Pago (V3) | M | regrava datas e categorias | `#precisa-spec` (base: [adaptadores](specs/adaptadores.md)) | 12 e a virada da fatura | Já existe: cofrinhos e débito automático em `internos`. Entra: reservas com nome (62) e **V3**, a parcela `PENDING` futura vem um mês adiantada (o mês aberto conta duas parcelas da mesma compra e Já comprometido fica adiantado). Correção: no máximo uma parcela por compra (`purchaseDate` + total) por mês; a excedente vai para o seguinte. O sync relê 365 dias, então a data se corrige sem migração, mas passa a diferir do `bruto`: avisar quem repetir a [validação](validacao-dados.md). Exceção do 70: uma parcela fixa ausente em faturas seguidas. Não misturar com o 10. Uma branch só para ele |
| 66 | Frente Cartão A (V4) | M | regrava categorias | `#precisa-spec` (base: [adaptadores](specs/adaptadores.md)) | Próxima fatura | **V4:** o crédito de adiar compra abate o gasto como se fosse estorno. Se a compra voltar na próxima fatura, são três pernas e o crédito só sai do resumo **junto com a nova cobrança**. **V5:** não manda parcela futura (71). A 2ª parcela costuma vir com a data da compra (item 10). Exceções do 69: descontar as parcelas projetadas. Exceções do 70: uma fatura inteira não veio, só o pagamento. Uma branch só para ele |

## 4. Só se precisar

Ideias que só valem se o que já existe não bastar.

| # | Item | Tam. | Base | Quando abrir |
|---|---|---|---|---|
| 8 | Contatos: nome → categoria por direção | G | migração | Só se a regra por sentido e conta (7) não bastar |
| 35 | Notificação do Windows quando o mês virar vermelho | P | não | Só se o alarme na tela não bastar |

## 5. Só acompanhar

Nada a fazer agora; reabrir se acontecer.

| # | Item | Situação |
|---|---|---|
| 59 | Reconectar banco pode repetir contas | Problema 1 em "Problemas conhecidos" do `README.md`. Se criar "remover conexão", arquivar em vez de `DELETE`: a cascata (`db.ts:29`, `56`) leva o histórico |
| 60 | Foto do patrimônio só em dia com sincronização ou mudança em bens | Dia sem foto não volta. Pesa no J do item 34 |
| 61 | Fim do `/transactions` v1 da Pluggy (31/12/2026) | Nada quebra: só usamos `/v2/transactions`. Desde 2026-11-23 a Pluggy recusa parâmetro desconhecido em GET: os que enviamos estão na documentação (conferido em 2026-11-25) |
| — | Atualizar `zod` 4 (junto com o SDK do MCP v2) e `@fastify/static` 10 | Sem pressa; consultar o `context7` antes |
