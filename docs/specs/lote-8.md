# Lote 8: Lançamentos manuais

> Status: **a fazer**. Voltar ao [índice](../README.md).

Item 84 ([backlog](../backlog.md)), em duas fatias, nesta ordem. Decidido com o Paulo em 2026-11-30 (entrevista).

**Por quê:** parte do dinheiro não passa pelo Open Finance: cartões de loja fora dele, vale-alimentação ou refeição, dinheiro vivo. Hoje o
cartão fora do Open Finance só aparece no Pix que paga a fatura, como gasto em "Cartões não conectados" no mês do pagamento, sem saber o que
foi comprado. O benefício nem aparece. O Paulo não quer lançar compra por compra durante o mês: atualiza só o **valor da fatura**, e no fim do
mês um agente (pelo MCP) ou ele mesmo lança as compras a partir da fatura detalhada.

## Decisões (2026-11-30)

- **Conta manual:** cada cartão ou carteira fora do Open Finance vira uma conta em Contas (nome, tipo **cartão** ou **carteira**, PF/PJ, PF por
  padrão). Os lançamentos dela são lançamentos como os do banco: aparecem em Lançamentos, levam categoria, regra, nota e tag, e filtram por conta.
- **Somam em tudo:** Resumo, Orçamento, alarme, Análises e Recorrentes, pelo mesmo SQL de sempre (`BASE_RESUMO`, `GASTO`). **Patrimônio não:**
  conta manual não tem saldo de banco; dívida de cartão fora do Open Finance continua como linha em Bens.
- **Cartão manual** guarda: **dia do vencimento**, **dia do fechamento**, **começa em** (mês) e o **pagamento vinculado** (texto).
- **Pagamento vinculado (não contar duas vezes):** do "começa em" em diante, a saída de conta conectada cujo nome normalizado
  (`nomeDe(chaveDe(descricao_original))`, como nas contas à mão) contém o texto vira **Pagamento de fatura** (grupo `transferencia`, fora do
  resumo), pelo cálculo de categoria: acima das regras, abaixo da edição manual, como os `internos`. Antes do "começa em" o Pix continua gasto em
  "Cartões não conectados": os meses antigos não têm compra lançada. **Não é regra de categoria** e não mexe no histórico anterior.
  - **Como se acha o texto:** ao cadastrar, botão **"Buscar pagamentos"** lista as saídas de conta PF cujo nome lembra o do cartão. Se não
    achar (o nome na fatura é outro: a loja X cobra como financeira Y), o Paulo **escolhe um pagamento na lista de saídas** e o app grava o
    nome normalizado dele (o mesmo "Vincular pagamento" das contas à mão).
  - **Marca avulsa** em Lançamentos ("pagamento do cartão X"), para o caso raro em que o nome muda todo mês. É edição manual (`categoria_manual`).
- **Valor da fatura:** um valor por cartão manual e mês de vencimento, editado direto na linha do cartão em **Contas do mês** (e pelo MCP).
- **Resto não detalhado:** linha automática "Fatura (não detalhado)" = valor da fatura − compras já lançadas **daquela fatura**, nunca negativo,
  na categoria **"Cartões não conectados"**, no **dia do vencimento**. Detalhou tudo, o resto vai a zero e some. Ninguém troca nem apaga
  provisório: o total só muda de lugar enquanto se detalha.
- **Compra detalhada:** conta na **data dela** (como nos cartões conectados hoje) e leva a **fatura a que pertence** (mês), sugerida pela data e
  pelo dia do fechamento (depois do fechamento = a seguinte), editável. Por isso, ao detalhar, parte do gasto pode passar do mês do vencimento
  para o mês da compra; o total geral não muda. Quando o item 10 existir, vale para os dois tipos de cartão.
- **Parcela** entra como está na fatura ("3/10"). Parcela futura **não** se cria: vem na fatura seguinte. Não inventar o que a fonte não mandou.
- **Fatura sem valor:** nada soma (não há resto). Contas do mês mostra a fatura **estimada** pela média das 3 últimas, só para ver (aviso
  nunca soma, como em [avisos](avisos.md)).
- **Contas do mês:** o cartão manual aparece como fatura (valor da fatura ou estimada, vencimento) e fica **pago** quando chega o pagamento
  vinculado, pela mesma janela de datas das faturas conectadas.
- **Recorrentes:** as compras manuais entram na detecção; a linha de resto **não** (viraria uma cobrança mensal falsa).
- **VA/VR:** conta manual tipo carteira. A carga mensal entra como **entrada** numa categoria de Renda (ex.: "Benefício"); as compras, como
  saída. A renda esperada sobe junto com o gasto que a consome. Lançada à mão ou pelo agente.
- **Tela:**
  - **Contas:** botão "Nova conta manual" (os campos acima); o cartão da conta manual edita os mesmos campos.
  - **Contas do mês:** valor da fatura editável na linha do cartão manual.
  - **Lançamentos:** botão "Novo lançamento" (só conta manual); lançamento manual se edita por inteiro (data, valor, descrição, categoria,
    fatura) e se apaga. O resto aparece como linha cinza, sem edição, para o rodapé bater com o Resumo.
- **MCP faz tudo o que a tela faz:** criar, editar e apagar conta manual e lançamento manual, e definir o valor da fatura. Exceção de
  propósito às regras do MCP no `CLAUDE.md` (que mudam na entrega). Trava:
  - **Apagar é em duas etapas:** a primeira chamada devolve o que vai sumir (conta: quantos lançamentos e o total; lançamento: descrição e
    valor); a segunda só apaga repetindo esses números, como o `total_previsto` do `criar_regra`. O "perguntar antes" do agente não é a trava
    (o Cowork já gravou sem pedir).
  - **`detalhar_fatura(cartão, mês, compras[])`:** grava as compras numa chamada só (data, descrição, valor, parcela, categoria opcional; sem
    categoria, passam pelas regras). Tudo ou nada. Recusa se a soma das compras da fatura passar do valor dela (compra repetida ou fatura
    errada). Compra igual (data + descrição + valor + parcela) na mesma fatura é recusada, então repetir a chamada não duplica. Devolve o resto.
  - Entrada em reais nessa borda, como o resto do MCP.

## Fatia 1: conta manual, lançamentos e pagamento vinculado

Migração.

- Conta manual em `contas`, marcada como manual (a sincronização nunca a toca; `removerSumidos` é por conta conectada). Hoje
  `contas.item_id` é `NOT NULL` com FK para `conexoes`: decidir na implementação entre recriar `contas` com `item_id` nulo (sem cascata dentro
  da migração, ver `CLAUDE.md`) ou outro caminho que **não** ponha uma conexão falsa no laço da sincronização nem na tela Conexões (n/5).
- Campos do cartão manual (vencimento, fechamento, começa em, texto do pagamento) e `lancamentos` ganha a fatura do lançamento manual.
- `lancamentos.id` de manual com prefixo próprio (nunca colide com id da Pluggy).
- Pagamento vinculado no cálculo de categoria (`categorizar.ts`), com o "começa em".
- Telas: Nova conta manual, Buscar/Vincular pagamento, Novo lançamento, edição e apagar; marca avulsa.
- MCP: criar, editar e apagar (duas etapas) conta e lançamento manual.

## Fatia 2: valor da fatura, resto e Contas do mês

Migração (tabela do valor da fatura por cartão e mês).

- Resto: de preferência uma linha de `lancamentos` mantida pelo app (id fixo por cartão e fatura), recalculada a cada gravação naquele cartão,
  para que Resumo, Orçamento, Lançamentos e Análises a leiam sem SQL novo. Fica fora de Recorrentes e não se edita.
- Contas do mês: linha do cartão manual, valor editável, estimada, pago pelo vínculo.
- MCP: `definir_fatura_manual` e `detalhar_fatura`.

## Limites conhecidos

- Ao detalhar, o gasto pode mudar de mês (do vencimento para a data da compra). Conhecido e aceito até o item 10.
- O pagamento vinculado casa por "contém": texto curto pode pegar outro recebedor (o mesmo limite das contas à mão).

## Fora deste lote

- Lançar à mão numa **conta conectada** (lançamento que o banco não mandou): mistura com a sincronização.
- Conta **Dinheiro** e o saque como transferência (o saque segue como gasto; o desenho permite depois, com o texto do pagamento no saque).
- Carga do VR automática todo mês.
