/**
 * O formato das respostas da API: a tela (web/src/lib/api.ts) e o MCP leem daqui com `import type`, e as rotas de server.ts declaram que
 * devolvem isto. Campo renomeado num lado vira erro de tipo nos outros. Valores em centavos; saída negativa.
 * Horário gravado pelo app: local, "AAAA-MM-DD HH:MM:SS" (às vezes com ".mmm"); só `atualizado_pluggy` (do banco) vem em UTC, com Z.
 * Só tipos, e só de arquivos sem base: a tela confere este arquivo com o tsc dela, que não conhece node:sqlite.
 * ponytail: linha que vem do SQL entra por cast, e o tsc não confere o SELECT contra estes tipos; um SELECT renomeado ainda passa calado.
 */
import type { GRUPOS } from "./grupos.js";
import type { Nivel } from "./ritmo.js";

export type { Recorrente } from "./recorrentes.js";
export type { Nivel };

export type Grupo = (typeof GRUPOS)[number];
export type Pessoa = "PF" | "PJ";
export type Sentido = "saida" | "entrada";
export type Ok = { ok: true };

export interface Categoria {
  id: number;
  nome: string;
  grupo: Grupo;
  cor: string | null;
}

/** tipo = como entra no resumo; usos = lançamentos + regras + orçamentos; fixa = o código acha pelo nome, não dá para apagar, renomear nem mudar de grupo. */
export type CategoriaComUsos = Categoria & { tipo: "gasto" | "renda" | "transferencia"; lancamentos: number; regras: number; orcamentos: number; usos: number; fixa: boolean };

export interface Lancamento {
  id: string;
  conta_id: string;
  data: string;
  descricao: string;
  descricao_original: string;
  valor_centavos: number;
  tipo: string | null; // DEBIT | CREDIT, como a Pluggy mandou
  status: string | null;
  categoria_id: number | null;
  categoria: string | null;
  categoria_cor: string | null;
  categoria_grupo: Grupo | null;
  categoria_manual: boolean;
  categoria_pluggy: string | null;
  comerciante: string | null;
  parcela: number | null;
  total_parcelas: number | null;
  mcc: number | null; // tipo de loja do cartão (ISO 18245); conta nunca tem
  tipo_de_loja: string | null; // o nome do mcc; null = sem mcc ou código fora da tabela (mostrar o número)
  cartao_final: string | null; // final do cartão que fez a compra (adicional ou virtual pode diferir da conta)
  compra_em: string | null; // data e hora da compra em Brasília, "AAAA-MM-DD HH:MM" (ou só a data, se o banco não mandou a hora)
  manual: boolean; // de conta manual: edita por inteiro e se apaga
  resto: boolean; // "Fatura (não detalhado)" do cartão manual: mantido pelo app, não se edita
  fatura_mes: string | null; // AAAA-MM: fatura manual ou parcela conectada em outro mês
  antecipado: Antecipado | null; // lançado antes de o banco mandar
  juntou: { id: string; descricao: string; data: string; valor_centavos: number } | null; // a do banco: o antecipado que ela substituiu
  paga_conta_id: string | null; // marca avulsa: paga a fatura deste cartão manual
  notas: string | null;
  tags: string[];
  ignorado: boolean;
  soma: boolean; // falso = ignorado ou removido pelo banco: fora de todos os totais
  estorno: boolean; // crédito em cartão que não é pagamento de fatura nem transferência
  conta: string;
  conta_tipo: "BANK" | "CREDIT";
  pessoa: Pessoa;
}

/** conferir = parece ser a `oficial`, mas não dá para ter certeza: não soma até a resposta (a oficial já soma). juntado = a oficial tomou o lugar. */
export interface Antecipado {
  situacao: "esperando" | "conferir" | "juntado";
  sumiu: boolean; // em dúvida porque a oficial (juntada, ou que parecia ser a dele) saiu do banco (cancelada?)
  atrasado: boolean; // esperando há mais de 15 dias: a soma continua até o Paulo decidir
  oficial: { id: string; data: string; descricao: string; valor_centavos: number } | null;
}
/** O que lançar vários devolve: os que já existiam não se gravam de novo, nem os parecidos com algum já lançado, a não ser com os ids de todos eles em `outra_compra`. */
export interface AntecipadosLancados {
  gravados: Lancamento[];
  confirmadas: { id: string; diferente_de: Lancamento[] }[]; // das gravadas, as que só entraram porque ele disse que não eram as já lançadas
  ja_existiam: Lancamento[];
  parecidas: { compra: { data: string; hora: string | null; descricao: string; valor: number; parcelas: number; cartao_final: string | null; categoria_id: number | null }; com: Lancamento[] }[]; // `com`: todas, a mais próxima primeiro
}
/** De todos os meses, para a faixa do Resumo. */
export interface AntecipadosAbertos {
  esperando: number;
  conferir: number;
  atrasados: number;
}

/** Rodapé de Lançamentos: a regra do Resumo sobre a lista inteira. Gastos positivos, já com estornos abatidos; fora = transferências. */
export interface TotaisLancamentos {
  entradas: number;
  gastos: number;
  fora_entrou: number;
  fora_saiu: number;
}

/** A linha da tabela `contas`. `numero` não sai no MCP. */
export interface ContaLinha {
  id: string;
  item_id: string | null; // nulo = conta manual (cartão ou carteira fora do Open Finance)
  tipo: "BANK" | "CREDIT";
  subtipo: string | null;
  nome: string | null;
  apelido: string | null;
  numero: string | null;
  instituicao: string | null;
  saldo_centavos: number | null;
  moeda: string | null;
  limite_centavos: number | null;
  limite_disponivel_centavos: number | null;
  fechamento: string | null;
  vencimento: string | null;
  pessoa: Pessoa;
  oculta: number;
  atualizado_em: string | null; // quando o saldo foi lido
  usa_reservas: 0 | 1 | null; // resposta de "usa cofrinho ou caixinha aqui?"; nulo = ainda não respondeu
  // só do cartão manual
  dia_vencimento: number | null;
  dia_fechamento: number | null;
  comeca_em: string | null; // AAAA-MM: do mês em diante, o pagamento vinculado vira Pagamento de fatura
  texto_pagamento: string | null; // normalizado como o nome da cobrança
}
/** Valor da fatura do cartão manual num mês de vencimento e o resto ainda não detalhado (centavos, positivo; 0 = detalhou tudo). */
export interface FaturaManual {
  mes: string;
  valor: number | null; // null = sem valor
  resto: number;
}
/** O que apagar a conta manual leva junto: a segunda chamada repete estes números. */
export interface ApagarContaManual {
  lancamentos: number;
  total: number; // centavos, com sinal
}

/** Uma compra parcelada dentro de um aumento: valor de cada parcela (centavos) e quantas. */
export interface Parcelada {
  valor: number;
  parcelas: number;
}
/** Aumento do limite usado que os lançamentos ainda não explicam. Centavos, positivos. */
export interface AumentoDoLimite {
  data: string; // dia da leitura do limite; com a conta, é a chave da resposta
  desde: string; // a leitura anterior com outro valor: o aumento cobre tudo o que veio depois dela
  dia: string; // a véspera: o dia (e o mês) em que conta como gasto
  aumento: number; // o do intervalo inteiro
  antecipado: number; // a parte que lançamentos antecipados já explicam: fora de valor e de soma
  valor: number; // o que ainda não chegou
  resposta: { compra: boolean; parceladas: Parcelada[] } | null; // o que não está nas parceladas é à vista; nulo = sem resposta
  espera: boolean; // grande demais para somar sem resposta
  soma: number; // o que entra no gasto do mês: o à vista e uma parcela de cada parcelada, ou nada
}
/** Compras a caminho de um cartão. É estimativa: não é lançamento, não tem categoria. */
export interface ACaminho {
  conta_id: string;
  nome: string;
  aumentos: AumentoDoLimite[] | null; // nulo = saldo velho ou sincronização com erro: não dá para saber
}
/** As de um mês; `total` já está no gasto dele. */
export interface ACaminhoDoMes {
  total: number;
  cartoes: ACaminho[];
}

/** O que o banco não mandou de um cartão. É aviso: não soma em nada. */
export interface Faltas {
  nao_apareceu: number | null; // teto do gasto que o limite já conta e os lançamentos não, sem as compras a caminho; nulo = saldo velho, não dá para saber
  faturas: { de: string; ate: string; qtd: number; diferenca: number }[]; // vencimentos seguidos com a mesma diferença; positiva = falta lançamento
  sem_fatura: { data: string; valor: number }[]; // pagamento cuja fatura não veio
}

export interface Conta extends ContaLinha {
  conector: string | null;
  imagem_url: string | null;
  ultimo_sync: string | null;
  aceita_antecipado: boolean; // cartão de banco que demora a mandar: dá para lançar a compra antes
  faltas: Faltas | null; // só cartão
  saldo_lancado_centavos: number | null; // só carteira manual: entradas − saídas lançadas (não entra no patrimônio)
}

/** `bruto` (o que o banco mandou) não sai no MCP. */
export interface Investimento {
  id: string;
  item_id: string;
  nome: string | null;
  tipo: string | null; // RESERVA = cofrinho ou caixinha de uma conta
  subtipo: string | null;
  saldo_centavos: number | null;
  atualizado_em: string | null;
  bruto: string | null;
  conta_id: string | null; // só reserva
  conta: string | null;
  oculta: number;
  pessoa: Pessoa;
  ativo: number; // soma hoje: não resgatado; na reserva, a conta usa cofrinho
  conector: string | null;
}

export interface Contas {
  contas: Conta[];
  investimentos: Investimento[];
}

export interface Conexao {
  item_id: string;
  conector: string | null;
  conector_id: number | null;
  imagem_url: string | null;
  banco: string | null; // código COMPE; nulo = ainda não se sabe
  status: string | null;
  status_execucao: string | null;
  atualizado_pluggy: string | null; // até quando vão os dados que o banco entregou (ultimo_sync = quando nós lemos)
  ultimo_sync: string | null;
  erro: string | null;
  criado_em: string;
  contas: number;
  nomes_contas: string | null;
}

export interface ResultadoSync {
  item_id: string;
  conector: string | null;
  contas: number;
  novos: number;
  atualizados: number;
  investimentos: number;
  erro?: string;
}

export interface GastoCategoria {
  categoria_id: number | null;
  categoria: string;
  cor: string | null;
  grupo: Grupo | null;
  total: number;
  qtd: number;
}

export interface Resumo {
  mes: string;
  pessoa: Pessoa;
  entradas: number;
  saidas: number; // com as compras a caminho
  pendentes: number;
  porCategoria: GastoCategoria[];
  a_caminho: ACaminhoDoMes;
  antecipados: AntecipadosAbertos;
}

export interface Bem {
  id: number;
  nome: string;
  valor_centavos: number;
}

export interface Patrimonio {
  pessoa: Pessoa;
  contas: number;
  investimentos: number;
  bens: number;
  dividas: number;
  total: number;
  historico: { data: string; total: number }[];
  lista_bens: Bem[];
}

export interface LinhaOrcamento {
  categoria_id: number;
  categoria: string;
  cor: string | null;
  grupo: Grupo;
  planejado: number | null;
  realizado: number;
  sugerido: number | null; // o normal da categoria (mediana dos 3 últimos meses fechados); nulo = sem normal
}
export interface LinhaRenda {
  categoria_id: number;
  categoria: string;
  cor: string | null;
  planejado: number | null; // renda esperada digitada
  sugerido: number | null; // mediana dos 3 últimos meses fechados
  recebido: number;
}
export interface Orcamento {
  mes: string;
  planejado: number; // total, sem a renda
  gasto: number; // total, igual às saídas do Resumo
  linhas: LinhaOrcamento[]; // em categoria de renda (só aparece se teve saída), planejado é sempre nulo
  sem_categoria: number;
  a_caminho: number; // compras a caminho: no gasto total, sem categoria
  renda: LinhaRenda[];
  renda_esperada: number | null;
  renda_origem: "definida" | "mediana";
  metas: number; // o que as metas pedem no mês
  entradas_sem_categoria: number;
}

/** A renda aguenta o mês? Só PF. nivel nulo = sem contra o que comparar, mês futuro ou mês com renda incompleta. */
export interface Ritmo {
  mes: string;
  situacao: "aberto" | "fechado" | "futuro";
  hoje: string;
  dados_ate: string; // último dia com dado de todos os bancos: a projeção não conta os dias depois dele
  inicio: string | null; // primeiro mês da análise
  inicio_antes: string | null; // o mês inicial automático mudou na virada do mês: era este
  analisado: boolean; // falso = antes do primeiro mês com a renda completa
  renda: { esperada: number | null; origem: "definida" | "mediana"; recebida: number; extra: number };
  orcado: number;
  gasto: number;
  sobra: number;
  metas: number; // o que elas pedem no mês
  teto: number | null; // renda esperada menos as metas; sem renda, o orçado
  projecao: { min: number; max: number; media: number } | null;
  nao_apareceu: { conta_id: string; conta: string | null; valor: number }[]; // só no mês aberto: teto por cartão, fora de gasto
  a_caminho: ACaminhoDoMes; // dentro de gasto; na projeção entra uma vez só, fora do ritmo
  comprometido: number | null; // parcelas, recorrentes e contas à mão em mês futuro
  parcelas_previstas: number; // dentro do gasto no fechado, fora no futuro
  nivel: Nivel | null;
  falta_metas: number; // quanto falta para sobrar isso (mês aberto: pela projeção)
  /** Só no mês aberto. fixas = recorrentes, contas à mão, parcelas e resto da fatura manual (lançadas + previstas); cabe = teto − fixas. */
  dia_a_dia: { fixas: number; gasto: number; cabe: number | null; projecao: { min: number; max: number; media: number } | null } | null;
  por_dia: { valor: number; no_ritmo: number | null; livre: number; dias: number; recorrentes: number } | null; // recorrentes inclui todas as fixas a vir. no_ritmo = o que a projeção supõe
  acumulado: { de: string; ate: string; meses: number; entradas: number; gasto: number; sobra: number; parcelas_previstas?: number } | null;
  acima: { categoria_id: number; categoria: string; cor: string | null; gasto: number; normal: number; acima: number }[];
  canceladas_cobradas: { descricao: string; data: string; valor: number }[]; // só no mês aberto
}

/** Página Análises: só PF, mesmos totais do Resumo. Nulo = não há o que comparar. */
export interface Analises {
  mes: string;
  mes_atual: string;
  inicio: string | null;
  inicio_automatico: string | null;
  inicio_definido: boolean;
  inicio_antes: string | null; // o automático mudou na virada do mês: era este
  orcado_hoje: number | null;
  meses: { mes: string; aberto: boolean; entradas: number; gasto: number; orcado: number | null; metas: number | null; sobra: number; acumulado: number | null }[];
  dia_a_dia: { dados_ate: string; dias: number[]; anterior: number[] | null; mes_anterior: string; ja_lancado: number; orcado: number | null; esperada: number | null; metas: number };
  categorias: { categoria_id: number; categoria: string; cor: string | null; grupo: Grupo; gasto: number; normal: number | null; mes_passado: number | null; orcado: number | null }[];
  total_contas_proximo_mes: number;
  comprometido: { mes: string; parcelas: number; previstas: number; recorrentes: number; esperada: number | null }[];
}

/**
 * Contas do mês (só PF): uma linha por compromisso que sai da conta, no mês em que sai. Lente de caixa: não soma em total nenhum, e a fatura já
 * contém as compras do cartão. atrasada = venceu e os dados do banco já cobrem o dia; nao_paga = não foi paga e o saldo foi para a fatura seguinte.
 */
interface CompromissoBase {
  nome: string;
  dia: string; // quando sai: a cobrança, o dia esperado ou o vencimento
  valor: number; // o esperado; paga: o real (na fatura, o total do banco)
  pago: number; // quanto já saiu para ela; numa fatura, menos que o valor sem estar paga = parcial
  pago_em: string | null; // o último pagamento
  situacao: "paga" | "a_pagar" | "atrasada" | "nao_paga";
}
export interface CompromissoRecorrente extends CompromissoBase {
  tipo: "recorrente";
  conta: string | null; // de onde sai
  categoria: string | null;
  cor: string | null;
  chave: string; // com valor_chave, a decisão de Recorrentes (Confirmar / Ignorar)
  valor_chave: number;
  sugestao: boolean;
  parada: boolean; // confirmada que parou de cobrar: atrasada no mês atual, até o Paulo marcar Cancelei
}
/** O total da fatura aberta que o usuário leu no app do banco. */
export interface FaturaInformadaNaTela {
  valor: number;
  visto_em: string; // AAAA-MM-DD HH:MM
  depois: number; // compras feitas depois disso, já somadas no valor da linha
  falta_explicar: number; // o que o banco cobra e o app ainda não conhece; negativo = o app conhece mais
}
export interface CompromissoFatura extends CompromissoBase {
  tipo: "fatura";
  conta_id: string;
  manual: boolean; // cartão fora do Open Finance: o valor é o que o Paulo digitou (lote 8)
  abertura: string; // o fechamento da anterior
  fechamento: string;
  estimada: boolean; // de um ciclo que ainda não abriu: o maior entre a média das 3 últimas e o já comprometido
  ate_agora: boolean; // aberta (cartão conectado): vale o que já está nela, ou o total informado
  referencia: { media: number | null; recorrentes: number } | null; // só da aberta, sem somar: a média das 3 últimas e as recorrentes que ainda vêm
  informada: FaturaInformadaNaTela | null;
  sem_fatura: boolean; // o banco não mandou o total (não fechou, ou não veio): paga = pelo valor pago
  foi_para: string | null; // nao_paga: o mês da fatura que levou o saldo
  comprometido: number; // o que já está nela: lançamentos do ciclo + parcelas previstas + adiadas + a caminho; na que ainda não abriu, + as recorrentes que vêm
  adiadas: { descricao: string; valor: number }[]; // compra que o usuário adiou da fatura anterior e volta nesta; o banco ainda não mandou
  a_caminho: number; // compras que o limite já conta e o banco ainda não mandou, a parte que pesa neste ciclo
  recorrentes: { nome: string; valor: number; prevista: boolean }[];
  parcelas: { descricao: string; parcela: number; total: number; valor: number; prevista: boolean }[];
  outras: { valor: number; qtd: number }; // o resto das compras do ciclo, com créditos abatidos
}
/** Conta cadastrada à mão, como está gravada: vale de `inicio` a `fim` (nulo = sem fim); texto nulo = só a marca à mão acha o pagamento. */
export interface CompromissoCadastrado {
  id: number;
  nome: string;
  valor: number; // o esperado
  dia: number; // 1 a 31; 31 = o último do mês
  texto: string | null; // normalizado como o nome da cobrança (sem acento, número, símbolo, espaço nem forma de pagamento)
  inicio: string;
  fim: string | null;
}
/** Um lançamento que pode pagar a conta à mão: saída de conta PF que não é cartão, com os filtros do Resumo, no mês e até hoje. */
export interface CandidatoAPagamento {
  id: string;
  data: string;
  valor: number; // positivo
  descricao: string;
  nome: string; // o que vai para o texto ao vincular
  conta: string | null;
}
export interface CompromissoManual extends CompromissoBase {
  tipo: "manual";
  cadastro: CompromissoCadastrado;
  pago_por: Pick<CandidatoAPagamento, "data" | "descricao" | "conta"> | null; // o lançamento que casou com o texto
  marcada: boolean; // paga pela marca à mão (nada casou)
}
export type Compromisso = CompromissoRecorrente | CompromissoFatura | CompromissoManual;
/** "Buscar pagamentos" do cartão manual: saídas de conta conectada dos últimos 3 meses, as que lembram o nome do cartão primeiro. */
export type CandidatosDoCartao = (CandidatoAPagamento & { parecido: boolean; casa: boolean })[]; // casa = o texto atual já pega
/** Candidatos do mês para "Vincular pagamento", do valor mais próximo do esperado ao mais longe. */
export type CandidatosAPagamento = (CandidatoAPagamento & { de: string | null })[]; // de = a outra conta à mão que já ficou com ele
export interface Compromissos {
  mes: string;
  dados_ate: string; // último dia com dado de todos os bancos: atrasada é o que venceu antes dele
  renda: { esperada: number | null; entrou: number }; // esperada = a régua do alarme
  total: number;
  pago: number;
  falta: number;
  metas: number; // o que as metas pedem no mês
  livre: number | null; // renda esperada − contas − metas: não é o guardado do Resumo nem a sobra do Orçamento; nulo sem renda esperada
  linhas: Compromisso[]; // pelo dia; as pagas (e as que foram para a fatura seguinte) no fim
}
/** A mesma conta nos 12 meses: em cada mês, o que a aba Mês dele tem dela (vazio = não aparece; a fatura pode ter duas no mesmo mês). */
export interface LinhaDoAno {
  id: string;
  tipo: Compromisso["tipo"];
  nome: string;
  meses: Compromisso[][];
}
/** Aba Ano: as linhas × os 12 meses e o rodapé de cada mês. */
export interface CompromissosDoAno {
  ano: string;
  dados_ate: string;
  meses: {
    mes: string;
    passou: boolean;
    total: number; // passou: o que saiu (o pago); senão, o esperado. A fatura que foi para a seguinte conta só o pago dela
    renda: number | null; // passou: a que entrou; senão, a esperada (nulo = sem renda esperada)
    metas: number;
    // renda − total − metas deste rodapé: no mês que passou, não é o livre da aba Mês (que usa a esperada e o total). Nulo: sem renda
    // esperada, ou mês que passou antes do início da análise (a renda que entrou está incompleta)
    livre: number | null;
  }[];
  inicio_analise: string | null; // o mesmo das Análises e do alarme
  linhas: LinhaDoAno[]; // pelo dia do mês em que saem
}

/** O que pode medir uma meta, com dívida negativa. `serve` = que tipo de meta pode medir: bem zerado (quitado) e cartão sem dívida, nenhum. */
export interface Posicao {
  origem: "conta" | "investimento" | "bem";
  ref_id: string;
  nome: string | null;
  conta: string | null; // só cofrinho
  sinal: 1 | -1;
  valor: number;
  serve: "juntar" | "quitar" | null;
}

/** A linha da tabela `metas`, com o que ela pede no mês. */
export interface MetaLinha {
  id: number;
  nome: string;
  tipo: "guardar" | "juntar" | "quitar";
  alvo: number | null; // juntar = quanto; quitar = quanto a dívida era
  prazo: string | null;
  por_mes: number | null; // o que pede no mês escolhido; nulo = ainda não pedia nada
  origem: Posicao["origem"] | null;
  ref_id: string | null;
  encerrada_em: string | null;
}
/** Só PF. Progresso nulo = nada ligado, ou a posição saiu do patrimônio. */
export interface Meta extends MetaLinha {
  medida: { nome: string | null; conta: string | null; valor: number } | null;
  falta: number | null;
  feito: number | null; // quitar: negativo = a dívida cresceu
  chega: string | null; // com o por_mes digitado
  precisa: number | null; // por mês, para chegar no prazo
  andou: { dias: number; por_mes: number; chega: string | null } | null; // de verdade, pelas fotos do saldo
}
export interface Metas {
  mes: string;
  total: number;
  metas: Meta[];
  posicoes: Posicao[]; // só as que servem para alguma meta
}

/** A linha da tabela `regras`. sentido nulo = entrada e saída; conta nula = todas. */
export interface RegraLinha {
  id: number;
  padrao: string;
  sentido: Sentido | null;
  conta_id: string | null;
  categoria_id: number;
  descricao: string | null;
  prioridade: number;
  criado_em: string;
}
export interface Regra extends RegraLinha {
  categoria: string;
  conta: string | null;
  usos: number;
}

/** O que uma regra mudaria (`total`); nos exemplos, o que já tem categoria vem primeiro. `parecidos` = os que têm o texto, mudem ou não. */
export interface PreviaRegra {
  parecidos: number;
  total: number;
  pendentes: number;
  descricoes: number;
  exemplos: { descricao: string | null; categoria: string | null; vai_para?: string | null; qtd: number }[]; // vai_para: não vai para a da regra
}

/** Respostas que a tela e o MCP leem iguais. A lista para em 2000; `total` é o de verdade. */
export interface ListaLancamentos {
  itens: Lancamento[];
  total: number;
}
/** `tambem_mudaram` = os outros que a edição mudou (as pernas de um Pix no crédito). */
export type LancamentoEditado = Lancamento & { tambem_mudaram: Lancamento[] };
export interface RegraCriada {
  regra: RegraLinha;
  recategorizados: number;
}
export interface Sincronizacao {
  resultados: ResultadoSync[];
}
