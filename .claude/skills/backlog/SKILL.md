---
name: backlog
description: Workflow do backlog do sis-financas (docs/README.md, docs/backlog.md, docs/entregues.md, docs/specs/). Use sempre que for perguntado o que falta ou o que vem agora, ao anotar uma ideia ou um achado novo, ao escrever uma spec, ao começar a implementar um item e ao fechar um item (commit de entrega).
---

# Backlog do sis-financas

Os arquivos de trabalho ficam em `docs/`. **Leia primeiro `docs/README.md`**: ele tem o "Onde estamos", a lista de specs e os termos.
Esta skill só diz **como** mexer neles; o conteúdo fica nos arquivos.

- `docs/backlog.md`: só o que falta, em cinco grupos (Pronto para fazer, Precisa de spec, Esperando um fato, Só se precisar, Só acompanhar).
- `docs/entregues.md`: o que foi feito, do mais novo para o mais antigo.
- `docs/specs/*.md`: uma spec por entrega, com `> Status:` na linha 3 e link de volta ao índice.

O repositório é **público**: nada de nome de pessoa, saldo, valor, contagem ou data de lançamento real em nenhum desses arquivos. Só padrões.

## Responder "o que falta?"

Leia o "Onde estamos" do `docs/README.md` e os grupos do `docs/backlog.md`. Não procure tarefa no `CLAUDE.md` nem nas specs entregues.

## Anotar um item novo

1. Número = o maior `#` que aparece em `backlog.md` **e** `entregues.md`, + 1. Nunca reaproveite nem renumere.
2. Linha no grupo certo de `backlog.md`, com Tam., Base, Spec e "O que já se sabe" (sem valores reais).
3. Item **M ou G sem spec** leva `#precisa-spec` na coluna Spec e vai para "Precisa de spec". P não precisa de spec: o que se sabe fica na linha.
4. Se mudar o próximo passo, atualize o "Onde estamos" do índice.

## Escrever a spec (item com `#precisa-spec`)

1. Entreviste o Paulo antes (decisões dele, não suas). Confira no código e, só leitura, numa cópia da base.
2. Crie `docs/specs/<nome>.md` no formato das que existem: título, `> Status: **a fazer**. Voltar ao [índice](../README.md).`, os itens cobertos, o **por quê**, as decisões e a ordem.
3. No `backlog.md`: troque `#precisa-spec` pelo link da spec e mova a linha para "Pronto para fazer".
4. No `docs/README.md`: linha nova na tabela de specs.
5. Commit só de docs (`docs: spec do item N`).

## Implementar

1. Leia a spec do item (ou a linha, se for P). Item com `#precisa-spec` não começa: escreva a spec primeiro.
2. Marque no "Onde estamos": **Em andamento: N**. Spec: `> Status: **em andamento**`.
3. Siga o "Fluxo de trabalho" do `CLAUDE.md` (worktree se Base, typecheck, testes, build, navegador). Um commit por item.
4. O que a implementação descobrir de diferente corrige a spec, não fica só no chat.

## Fechar um item (no mesmo commit do código)

1. **Tire** a linha do `backlog.md`.
2. **Ponha** no topo do `entregues.md`, na seção da entrega (crie `## <nome> (AAAA-MM-DD)` se for nova), com o **Como ficou**: o que mudou, o que foi conferido na cópia, o que ficou de fora.
3. Spec: `> Status: **entregue**` quando todos os itens dela estiverem entregues.
4. `docs/README.md`: "Onde estamos" e o status da spec na tabela.
5. Mudou uma convenção de dados ou a estrutura? Atualize a seção certa do `CLAUDE.md` (Convenções, Estrutura) e `CONVENCOES` em `api/src/mcp.ts`. **Não** liste tarefa no `CLAUDE.md`.
6. Registre a entrega no Log da nota do Obsidian (caminho no `CLAUDE.local.md`).

## Item que muda de grupo

- Fato chegou (ex.: virada da fatura): de "Esperando" para "Pronto" ou "Precisa de spec".
- Desistiu: vai para `entregues.md`, seção "Fechados sem código", com o motivo.
