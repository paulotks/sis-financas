# Lançamentos antecipados

> Status: **entregue**. Voltar ao [índice](../README.md).

Item 92 ([entregues](../entregues.md)). Aprovado pelo Paulo em 2026-12-23. Base: [compras-a-caminho](compras-a-caminho.md).

**Por quê:** as compras do Cartão A levam dias para chegar. As compras a caminho dizem *quanto*, mas não *o quê*. O Paulo manda à IA um print da
fatura, a IA lança as compras pelo MCP, elas já entram no mês com categoria, e a oficial, quando chega, toma o lugar.

## Como fica guardado

- O antecipado é uma linha de `lancamentos` (id `antecipado-<uuid>`, `bruto` nulo), na conta do cartão conectado. Por isso soma em Resumo, alarme,
  Orçamento, Análises e MCP sem SQL novo, e a sincronização, que só remove o que tem `bruto`, não o toca.
- A tabela `antecipados` (migração 20) guarda o que não cabe na linha: hora, final do cartão, a oficial com que casou (única: uma oficial não serve a
  dois), o estado do par (`conferir`: 0 certo ou sem par, 1 em dúvida, 2 a oficial sumiu do banco), o que a oficial herdou e a compra **como veio no print**
  (`print`), que a edição não toca. `antecipados_separados` guarda os pares que o Paulo desfez.
- Só em cartão cujo adaptador liga `antecipados`. Sempre a 1ª parcela; as futuras não se criam (a previsão de parcelas já as mostra, à parte).
- Data de hoje até 60 dias atrás: ano lido errado cairia calado num mês velho.

## Casar com a oficial (`api/src/antecipados.ts`)

Roda em toda sincronização e em toda gravação de antecipado, sempre do zero para o que não está firme.

1. **Candidata:** compra do banco na mesma conta, à vista ou **1ª parcela**, ainda sem par. O banco manda as N parcelas juntas: as outras nunca são
   candidatas nem dúvida.
2. **Certa:** mesmo valor (na parcelada, a 1ª leva os centavos da divisão: até 1 centavo por parcela), mesmo número de parcelas, mesmo final (se os
   dois têm; texto no lugar do final, como na compra pela carteira digital, não conta) e hora a até 5 minutos; sem hora em um dos lados, o mesmo dia. O banco marca "sem hora" com um horário fixo (`semHora`, no adaptador).
3. Um para um, da mais perto para a mais longe; o nome só desempata.
4. **Dúvida** (não junta sozinho; pede para conferir): empate entre candidatas diferentes, ou parecida mas não igual:
   - mesmo valor no mesmo dia em outra hora; no dia vizinho, à mesma hora ou sem hora; sem hora e com nome em comum, até 2 dias;
   - no mesmo minuto, com nome em comum ou valor até 20% diferente;
   - até 5 minutos (ou sem hora, no mesmo dia), com nome em comum e valor até 20% diferente, ou mesmo valor de parcela e outro número de parcelas;
   - sem hora e sem nome em comum, mesmo dia, mesmas parcelas e valor até 5% diferente;
   - final diferente, só com o valor igual e o mesmo minuto (sem hora: mesmo dia e nome em comum).

   A faixa foi medida na história: mais larga, compras sem relação viravam dúvida. O nome em comum é só o da loja: o banco manda 25 posições dela
   e depois a cidade e o país, que não contam (nem o "PAG" do começo). Sem a hora no print aparecem bem mais dúvidas.
5. **Enquanto há dúvida, o antecipado não soma:** a oficial já soma, e contar as duas seria contar em dobro. "Juntar" confirma; "Não é esta" separa, e ele
   volta a somar.
6. **Ao juntar**, a oficial herda categoria, descrição, notas, etiquetas e o "ignorar" editados à mão, menos o que já foi editado nela. O antecipado fica
   guardado, fora da soma e da lista, para poder separar. Separar devolve à oficial o que era dela e não junta mais aquele par.
7. **A Pluggy apagou e recriou a oficial:** o par, a herança e o "não é esta" passam para a substituta. Recriada = o mesmo instante, até os segundos, e o
   mesmo valor ou nome (`recriadas`). Mesma loja e mesmo valor a outra hora pode ser compra nova: cancelou e comprou de novo.
   **Sumiu sem substituta** (compra cancelada?), junta ou só em dúvida: o antecipado não volta a somar sozinho. Fica em dúvida, com aviso, até o Paulo
   apagar ou dizer "Continua valendo", ou até ela voltar. Ele não disputa a compra nova: ela é do antecipado novo, ou soma sozinha.
   **Não dá para distinguir** (o banco não mandou a hora, ou há outro antecipado do mesmo minuto esperando): dúvida também. Só a do banco soma; se era a mesma,
   "Continua valendo" junta de novo. O "não é esta" cuja compra sumiu assim também só junta depois de conferir.
8. **15 dias** da compra sem chegar: aviso. Continua somando até o Paulo decidir.
9. Lançar o que já chegou junta na hora. Lançar de novo o que já foi lançado (mesmo dia, valor e parcelas, e a mesma hora ou, sem ela, o mesmo nome) não
   grava e diz qual era; conta quantas há, então duas iguais no print são duas. Compara com o print original, com cada versão que uma edição trocou **e** com o que está hoje: editar loja, valor,
   data ou hora não faz o print parecer novo, nem depois de juntar ou separar.
10. **Parecida com alguma já lançada** (1 minuto, nome cortado, centavos): não grava, e a resposta traz todas as parecidas, a mais próxima primeiro. É a mesma faixa da dúvida, mas com as duas horas
    só até 5 minutos. As outras da chamada são gravadas. Depois do ok do Paulo, a compra vai de novo com os ids de todas elas em `outra_compra` (na tela, "É outra compra: lançar"
    manda as que estavam à vista). Faltou uma, ou surgiu outra no meio, recusa e mostra de novo. A resposta diz de quais ela é diferente (`confirmadas`). A **segunda compra idêntica**, lançada sozinha, entra
    pelo mesmo caminho, com o id da que veio em `ja_existiam`. Os ids ficam guardados em `print`: repetir a chamada confirmada não grava outra.

## Compras a caminho

O antecipado que espera **não conta como compra que chegou** (não encerra dias): ele desconta do aumento o que ocupa no limite (parcela × N).

- A compra do dia *d* só pode estar nas leituras do dia *d* até a primeira do dia seguinte em diante. Fora delas não desconta.
- Quando cabe em mais de um aumento, o desconto é distribuído para explicar o **máximo** possível (fluxo máximo), tirando primeiro do que já soma no mês,
  depois do que espera resposta. Assim o que sobra nunca é maior que o real, seja qual for a leitura em que ela entrou.
- Aumento explicado inteiro (folga de R$ 1) some, com a pergunta. Se o que sobrou é pouco só por causa de uma compra que ainda pode nem ter subido o limite,
  a pergunta continua.
- Parcelada já listada na resposta sai da lista quando o resto do aumento não a comporta.

- Quando a compra do banco chega, a estimativa pode cair um pouco: a que chega encerra o dia dela inteiro, e o antecipado só desconta o que ocupa. Nunca sobe.

## Outros cuidados

- **Recorrentes:** o antecipado que bate com a cobrança esperada (mesmo cartão, valor a até R$ 1, até 3 dias) entra na série dela, mesmo com outro nome:
  senão a cobrança seria prevista de novo.
- **Fatura fechada** não muda: o total é o do banco. **Patrimônio** não muda: o saldo do cartão já a tem.
- **MCP:** lança (várias; uma inválida derruba todas, a parecida volta sem gravar), edita e apaga em duas etapas. Juntar e separar ficam na tela.
  Toda ferramenta recusa campo que não conhece: antes ele era descartado calado, e o que a IA pediu não acontecia.

## O que fica de fora

- Duas compras de mesmo valor, no mesmo dia, sem hora e com nomes que não ajudam: pede para conferir.
- Dado do print muito diferente do banco (outro dia com outra hora, valor bem maior com outro nome): não vira dúvida e as duas somam. O aviso de 15 dias pega.
- Sem hora do banco, a compra não lançada junta com a lançada do mesmo dia e valor: falta uma na soma até a outra chegar.
- Compra cancelada antes de chegar: soma até o Paulo apagar (aviso em 15 dias).
- Compra lançada no dia, antes de o limite subir: até a leitura seguinte pode esconder outra compra do mesmo dia (a menos).
