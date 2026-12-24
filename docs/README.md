# Docs do sis-financas: índice

Comece por aqui. Como mexer nestes arquivos (abrir, especificar, entregar um item): skill `backlog`, em `.claude/skills/backlog/SKILL.md`.

## Onde estamos

- **Em andamento:** nada.
- **Parado esperando um fato:** 12, 65 e 66 esperam a próxima virada de fatura; 93, a 12ª parcela de uma compra em 12x (até outubro de 2027); 94 e 95, a primeira
  compra do Cartão A que sumir ou for recriada.
- **Próximo:** escolher entre os que precisam de spec ([backlog](backlog.md), grupo 2).

## Arquivos

| Arquivo | O que tem |
|---|---|
| [backlog.md](backlog.md) | Só o que falta, agrupado pelo que destrava cada item: pronto, precisa de spec, esperando um fato, só se precisar, só acompanhar |
| [entregues.md](entregues.md) | O que foi feito, do mais novo para o mais antigo, com o "como ficou" de cada item |
| [specs/](specs/) | O porquê, as contas e as decisões de cada entrega (tabela abaixo) |
| [validacao-dados.md](validacao-dados.md) | Os números do app refeitos por fora; origem dos achados V1 a V15 |

## Specs

| Spec | Itens | Status |
|---|---|---|
| [lote-1](specs/lote-1.md): correções rápidas | 1, 3, 13, 14, 15, 17, 20 | entregue |
| [lote-2](specs/lote-2.md): números corretos | 2, 4, 5, 7 | entregue |
| [lote-3](specs/lote-3.md): o alarme da renda | 21 a 26 | entregue |
| [lote-4](specs/lote-4.md): página Análises | 27 a 32 | entregue |
| [lote-5](specs/lote-5.md): recorrentes certas | 36 a 40 (era o 11) | entregue |
| [lote-6](specs/lote-6.md): Metas | 33 | entregue |
| [adaptadores](specs/adaptadores.md): camada por banco | 63 (com a conferência do 68); base das frentes 64 a 66 | entregue |
| [avisos](specs/avisos.md): dado que falta | 67, 69, 70, 71 | entregue |
| [lote-7](specs/lote-7.md): Contas do mês | 79, 80, 81 | entregue |
| [lote-8](specs/lote-8.md): lançamentos manuais | 84 | entregue |
| [contas-cartao-manual](specs/contas-cartao-manual.md): Contas do mês com cartão manual | 87, 88 | entregue |
| [compras-a-caminho](specs/compras-a-caminho.md): o que o limite do cartão já conta | 90 | entregue |
| [antecipados](specs/antecipados.md): a compra lançada antes de o banco mandar | 92 | entregue |
| [fatura-aberta](specs/fatura-aberta.md): a fatura aberta mostra o que já está nela | 96 | entregue |

Itens entregues sem spec (o que se sabe ficou na própria linha, em [entregues](entregues.md)): 16, 18, 19, 41 a 62, 72 a 78, 82, 91.

## Termos

- **Item (#):** o nome de cada tarefa, para sempre. Nunca é reaproveitado nem renumerado. Número novo = o maior que existe nos dois arquivos + 1.
- **Lote / fatia:** só um rótulo de "entregue junto" (fatia = uma branch). Não identifica tarefa.
- **V1 a V15:** achados da [validação](validacao-dados.md); viraram os itens 65, 66 e 69 a 77.
- **Frente:** item de um banco só, na camada de [adaptadores](specs/adaptadores.md) (64 a 68).
- **Cartão A, Cartão B, banco PJ:** apelidos usados nos docs públicos (a chave fica fora do Git).
- **`#precisa-spec`:** item M ou G sem spec; a spec vem antes do código.
- **Fases 1 a 6:** o plano original do `CLAUDE.md`. As que faltavam viraram itens: fase 3 = 10, fase 5 = 84, fase 6 = 85 (fechado sem código).
