/**
 * Contas do mês (docs/specs/lote-7.md): o mês pelo dinheiro que sai da conta, no mês em que sai. O total de caixa aparece à parte
 * em Análises. Resumo e Análises compartilham a previsão de parcelas e contas. Uma linha por conta cadastrada à mão, por recorrente que sai de conta e
 * por fatura de cartão PF visível; o que é pago no cartão está dentro da fatura. As funções puras montam um mês: a aba Ano chama as mesmas.
 */
import { comprasACaminhoDosCartoes } from "./a-caminho.js";
import { compraEm, comprasAdiadas, dataDaParcela, diaNaFatura, faturaPrevista, fechamentoAbreOSeguinte } from "./adaptadores.js";
import { db } from "./db.js";
import { menosDias, previstas, type Prevista } from "./faltas.js";
import { chaveDe, deveCobrar, nomeDe, type Recorrente } from "./recorrentes.js";
import { diaEm, diasDoMes, mesesEntre, somarMes } from "./ritmo.js";
import { BASE_RESUMO, fimDoMes, historicoPF, LANCAMENTOS, SOMA, listarRecorrentes, reguaDoMes, somar, totaisDoMes, ultimoDiaComDado } from "./totais.js";
import type {
  CandidatoAPagamento, CandidatosAPagamento, Compromisso, CompromissoCadastrado, CompromissoFatura, CompromissoManual, CompromissoRecorrente, Compromissos, CompromissosDoAno,
  LinhaDoAno,
} from "./tipos.js";

const RUIDO = 100; // até R$ 1 de diferença, a fatura está paga
const IGUAL = 5; // folga de centavos ao comparar com um crédito
const DIAS_ATE_O_VENCIMENTO = 10; // sem a data de fechamento, como nos avisos
const DIAS_DE_FOLGA = 15; // fatura do banco a até isso do vencimento esperado é a daquele ciclo
const MESES_DA_MEDIA = 2; // cartão sem fatura do banco há mais que isso: a média é velha demais para estimar

/** A parcela já vem à parte: "Loja 3/10" vira "Loja". */
const semParcela = (descricao: string) => descricao.replace(/\s*\d{1,2}\/\d{1,2}\s*$/, "");

/**
 * As recorrentes que saem de conta no mês; a cobrança feita no cartão está na fatura e a ignorada não é recorrente. Série que trocou de meio
 * de pagamento: o passado vale cobrança a cobrança; o que vem, pela conta da última. `pegos` = lançamentos que uma conta à mão levou (no mês
 * e no da última cobrança de cada recorrente): a conta à mão escolhe primeiro.
 */
export function linhasDeRecorrentes(
  rs: Recorrente[], mes: string, hoje: string, dadosAte: string, pegos = new Set<string>(), cartoesManuais: Pick<CartaoManual, "comeca_em" | "texto_pagamento">[] = [],
): CompromissoRecorrente[] {
  const mesAtual = hoje.slice(0, 7);
  // o pagamento de um cartão manual: do "começa em" em diante quem paga é a linha da fatura (item 87; a regra do pagamento vinculado)
  return rs.filter((r) => r.status !== "ignorada").flatMap((r): CompromissoRecorrente[] => {
    const linha = (dia: string, valor: number, pago: boolean, parada = false): CompromissoRecorrente => ({
      tipo: "recorrente", nome: r.descricao, conta: r.conta, categoria: r.categoria, cor: r.cor, chave: r.chave, valor_chave: r.valor_chave,
      sugestao: r.status === null, parada, dia, valor, pago: pago ? valor : 0, pago_em: pago ? dia : null,
      situacao: pago ? "paga" : parada || dia < dadosAte ? "atrasada" : "a_pagar",
    });
    const todasDoMes = r.cobrancas.filter((c) => !c.cartao && c.data.startsWith(mes));
    const doMes = todasDoMes.filter((c) => !pegos.has(c.id)); // a que uma conta à mão pegou é dela; a que sobrou ainda é desta
    const pagas = doMes.filter((c) => c.data <= hoje); // em qualquer mês e qualquer status de hoje: a cancelada aparece onde cobrou
    if (pagas.length) return [linha(pagas.at(-1)!.data, somar(pagas.map((c) => c.valor)), true)];
    // mês que passou: só o que cobrou; a que hoje cobra no cartão vem na fatura; a do mês que a conta à mão pegou não se projeta
    if (mes < mesAtual || r.cartao || doMes.length < todasDoMes.length || pagaCartao(r, mes, cartoesManuais)) return [];
    if (pegos.has(r.cobrancas.findLast((c) => c.data <= hoje)?.id ?? "")) return []; // a última é de uma conta à mão: o que vem é dela
    const agendada = doMes.find((c) => c.data > hoje); // já lançada com data futura: ainda não saiu
    if (agendada) return [linha(agendada.data, agendada.valor, false)];
    if (deveCobrar(r) && r.a_lancar.slice(0, 7) <= mes) {
      // no mês atual, a atrasada do mês passado continua com a data dela; nos futuros, o dia da última cobrança
      return [linha(mes === mesAtual || r.a_lancar.startsWith(mes) ? r.a_lancar : diaEm(mes, r.cobrancas.at(-1)!.data), r.valor, false)];
    }
    // confirmada nunca some calada: se parou de cobrar, fica atrasada no mês atual (nos futuros não se projeta, como no alarme)
    if (r.status === "confirmada" && r.situacao === "parada" && mes === mesAtual) return [linha(r.a_lancar, r.valor, false, true)];
    return [];
  });
}

/** O texto da conta à mão e o nome do lançamento, do mesmo jeito: sem acento, número, símbolo, espaço nem forma de pagamento ("Pagamento de conta"). */
export const normalizarTexto = (texto: string) => nomeDe(chaveDe(texto));
export const MINIMO_LETRAS_DO_TEXTO = 3;

export const vale = (c: CompromissoCadastrado, mes: string) => c.inicio <= mes && (c.fim === null || mes <= c.fim);

/**
 * Quem paga cada conta à mão no mês: o candidato cujo nome contém o texto. Disputa (duas contas, ou dois candidatos): cada conta fica com o de
 * valor mais próximo do esperado, começando pela menor diferença, e um lançamento paga uma conta só. O empate se decide pela conta, a data e o
 * id, para a mesma leitura dar sempre o mesmo dono.
 */
export function casar(contas: CompromissoCadastrado[], candidatos: CandidatoAPagamento[]): Map<number, CandidatoAPagamento> {
  const pares = contas.flatMap((k) => (k.texto ? candidatos.filter((c) => c.nome.includes(k.texto!)).map((c) => ({ k, c, d: Math.abs(c.valor - k.valor) })) : []))
    .sort((a, b) => a.d - b.d || a.k.id - b.k.id || a.c.data.localeCompare(b.c.data) || a.c.id.localeCompare(b.c.id));
  const donos = new Map<number, CandidatoAPagamento>(), usados = new Set<string>();
  for (const { k, c } of pares) {
    if (donos.has(k.id) || usados.has(c.id)) continue;
    donos.set(k.id, c);
    usados.add(c.id);
  }
  return donos;
}

/**
 * As contas à mão do mês (de `inicio` a `fim`). Paga pelo lançamento que casou (valor e dia reais); senão pela marca à mão; senão, atrasada
 * quando os dados do banco já cobrem o dia, também nos meses que passaram.
 */
export function linhasDeManuais(
  contas: CompromissoCadastrado[], donos: Map<number, CandidatoAPagamento>, marcas: Map<number, number>, mes: string, dadosAte: string,
): CompromissoManual[] {
  return contas.filter((k) => vale(k, mes)).map((k): CompromissoManual => {
    const c = donos.get(k.id), marcado = marcas.get(k.id), dia = `${mes}-${String(Math.min(k.dia, diasDoMes(mes))).padStart(2, "0")}`;
    const base = { tipo: "manual" as const, nome: k.nome, cadastro: k, pago_por: c ? { data: c.data, descricao: c.descricao, conta: c.conta } : null, marcada: false };
    if (c) return { ...base, dia: c.data, valor: c.valor, pago: c.valor, pago_em: c.data, situacao: "paga" };
    if (marcado !== undefined) return { ...base, marcada: true, dia, valor: marcado, pago: marcado, pago_em: null, situacao: "paga" };
    return { ...base, dia, valor: k.valor, pago: 0, pago_em: null, situacao: dia < dadosAte ? "atrasada" : "a_pagar" };
  });
}

export interface FaturaDoBanco {
  id: string;
  vencimento: string;
  fechamento: string | null; // billClosingDate; nulo = não veio
  total: number | null;
}
export interface LancadoNoCartao {
  id: string;
  data: string;
  valor: number; // com sinal
  fatura_id: string | null;
  pagamento: number; // categoria Pagamento de fatura
  descricao: string;
  parcela: number | null;
  total_parcelas: number | null;
  momento?: string | null; // `date` do bruto (UTC): o adaptador pode precisar da hora para achar o ciclo
  original?: string | null; // a descrição do banco: é por ela que se acha a compra adiada
  compra?: string | null; // o dia da compra, nas parceladas
  status?: string | null;
  previsao?: string | null; // `billForecastDate`, AAAA-MM
  feita_em?: string | null; // data e hora da compra em Brasília, ou só a data
}
/** O total que o usuário leu no app do banco, com o momento ("AAAA-MM-DD HH:MM"). */
export interface FaturaInformada { mes: string; valor: number; visto_em: string }
/** O que só a fatura aberta usa, deste cartão. */
export interface SobreAAberta {
  aCaminho?: { desde: string; dia: string; soma: number }[]; // os aumentos do limite que os lançamentos não explicam
  informadas?: FaturaInformada[];
}
interface Ciclo {
  vencimento: string;
  fechamento: string;
  fatura: FaturaDoBanco | null; // nulo = o banco ainda não mandou (ou não vai mandar)
}

/**
 * Um ciclo por mês, do anterior à primeira fatura (só abre a janela da primeira) até o seguinte a `ate` (fecha a janela do último). O mês sem
 * fatura do banco repete o dia do vencimento do cartão e a distância até o fechamento da última fatura que trouxe a data.
 */
function ciclosDoCartao(faturas: FaturaDoBanco[], vencimentoDoCartao: string | null, desde: string, ate: string): Ciclo[] {
  const dia = vencimentoDoCartao ?? faturas.at(-1)?.vencimento;
  const comData = faturas.findLast((f) => f.fechamento);
  const distancia = comData ? Math.round((Date.parse(comData.vencimento) - Date.parse(comData.fechamento!)) / 86_400_000) : DIAS_ATE_O_VENCIMENTO;
  const ciclos: Ciclo[] = [];
  for (let m = somarMes(desde, -1); m <= somarMes(ate, 1); m = somarMes(m, 1)) {
    const doMes = faturas.filter((f) => f.vencimento.startsWith(m));
    if (doMes.length) ciclos.push(...doMes.map((f) => ({ vencimento: f.vencimento, fechamento: f.fechamento ?? menosDias(f.vencimento, DIAS_ATE_O_VENCIMENTO), fatura: f })));
    else if (dia) {
      const vencimento = diaEm(m, dia);
      // a do banco pode ter vencido no começo do mês seguinte (ou no fim do anterior): não inventa outra ao lado dela
      const perto = faturas.some((f) => Math.abs(Date.parse(f.vencimento) - Date.parse(vencimento)) <= DIAS_DE_FOLGA * 86_400_000);
      if (!perto) ciclos.push({ vencimento, fechamento: menosDias(vencimento, distancia), fatura: null });
    }
  }
  return ciclos;
}

/**
 * A fatura do cartão que vence no mês. Pago = Pagamento de fatura positivo no lado do cartão, depois do fechamento dela e até o da seguinte
 * (o boleto pode vir ligado à fatura seguinte: vale a data, não o `fatura_id`). Lançamento cai no ciclo da fatura dele ou, sem ela, no
 * primeiro que fecha no dia dele ou depois; no banco em que o dia do fechamento abre o ciclo seguinte, no primeiro que fecha depois dele. O
 * "dia dele" é o que o adaptador diz (`diaNaFatura`), senão a data.
 * A fatura fechada de um cartão que liga os lançamentos a ela tem só os ligados: o total do banco bate com eles.
 * Aberta (o ciclo já abriu e o banco não mandou o total): vale o que já está nela, ou o total informado mais as compras feitas depois dele. A
 * média das últimas e as recorrentes que ainda vêm são só referência. O ciclo que ainda não abriu é estimado.
 */
export function faturasDoCartao(
  cartao: { id: string; nome: string; vencimento: string | null; banco: string | null },
  faturas: FaturaDoBanco[], // por vencimento
  lancados: LancadoNoCartao[],
  futuras: Prevista[], // parcelas que o banco ainda não mandou, deste cartão
  recorrentes: Recorrente[], // todas: as cobranças de qualquer uma não são "outras compras"
  mes: string, hoje: string, dadosAte: string, { aCaminho = [], informadas = [] }: SobreAAberta = {},
): CompromissoFatura[] {
  const mesAtual = hoje.slice(0, 7);
  const primeiro = lancados.reduce<string | null>((m, l) => (m === null || l.data < m ? l.data : m), null);
  if (primeiro === null) return []; // sem lançamento não dá para dizer nada
  // desde a primeira fatura ou o primeiro lançamento: o mês sem fatura do banco ainda pode ter sido pago
  const desde = [faturas[0]?.vencimento.slice(0, 7) ?? mesAtual, primeiro.slice(0, 7)].sort()[0];
  const ciclos = ciclosDoCartao(faturas, cartao.vencimento, desde, mes > mesAtual ? mes : mesAtual);
  const conhecidas = new Set(faturas.map((f) => f.id));
  const liga = lancados.some((l) => l.fatura_id && conhecidas.has(l.fatura_id));
  const seguinteNoFechamento = fechamentoAbreOSeguinte(cartao.banco);
  /** Dentro do ciclo que vai do fechamento `de` ao `ate`. */
  const entre = (data: string, de: string, ate: string) => (seguinteNoFechamento ? data >= de && data < ate : data > de && data <= ate);
  // o corte do adaptador foi conferido só em compras: crédito e pagamento ficam pela data
  const naFatura = diaNaFatura(cartao.banco), dia = (l: LancadoNoCartao) => (l.valor < 0 ? naFatura(l.data, l.momento) : l.data);
  const lancadosPorId = new Map(lancados.map((l) => [l.id, l]));
  const porData = (data: string) => ciclos.findIndex((c, i) => i > 0 && entre(data, ciclos[i - 1].fechamento, c.fechamento));
  const daFatura = new Map(ciclos.flatMap((c, i) => (c.fatura ? [[c.fatura.id, i] as const] : [])));
  const adiadas = comprasAdiadas(cartao.banco, lancados.map((l) => ({ id: l.id, conta_id: cartao.id, dia: l.data, valor_centavos: l.valor, descricao_original: l.original ?? l.descricao, total_parcelas: l.total_parcelas })));
  const creditoDaVolta = new Map(adiadas.flatMap((a) => (a.volta ? [[a.volta, lancadosPorId.get(a.credito)!] as const] : [])));
  /**
   * Em que ciclo está o lançamento (−1 = nenhum destes). Sem a ligação do banco, duas datas não servem: a da compra adiada que voltou é do dia do
   * crédito, e ela é da fatura seguinte; a da parcela que o app datou pelo dia da compra não sabe do corte, e cada fatura tem uma só da compra.
   */
  const cicloDe = (l: LancadoNoCartao): number => {
    const ligado = l.fatura_id ? daFatura.get(l.fatura_id) : undefined;
    if (ligado !== undefined) return ligado;
    const previsto = faturaPrevista(cartao.banco, l.status, l.previsao), noPrevisto = previsto ? ciclos.findIndex((c) => c.vencimento.startsWith(previsto)) : -1;
    if (noPrevisto > 0) return noPrevisto;
    const credito = creditoDaVolta.get(l.id);
    if (credito) return seguinteA(cicloDe(credito), 1);
    if (l.parcela !== null && l.parcela > 1 && l.compra && dataDaParcela(cartao.banco)) {
      const primeira = lancados.find((p) => p.parcela === 1 && p.total_parcelas === l.total_parcelas && p.compra === l.compra && Math.abs(p.valor - l.valor) <= l.total_parcelas!);
      if (primeira) return seguinteA(cicloDe(primeira), l.parcela - 1);
    }
    return porData(dia(l));
  };
  const seguinteA = (i: number, n: number) => (i < 0 ? -1 : i + n);
  const cicloPorId = new Map(lancados.map((l) => [l.id, cicloDe(l)]));
  const recorrenteDe = new Map(recorrentes.filter((r) => r.status !== "ignorada").flatMap((r) => r.cobrancas.map((c) => [c.id, r] as const)));
  const doCartao = recorrentes.filter((r) => r.cartao && r.conta_id === cartao.id && deveCobrar(r));

  return ciclos.flatMap((c, i): CompromissoFatura[] => {
    const anterior = ciclos[i - 1], seguinte = ciclos[i + 1];
    if (!c.vencimento.startsWith(mes) || !anterior || !seguinte) return [];
    const fechada = c.fatura?.total != null; // fatura fechada não recebe mais nada
    const naJanela = lancados.filter((l) => l.valor > 0 && l.data <= hoje && entre(l.data, c.fechamento, seguinte.fechamento));
    const pagamentos = naJanela.filter((l) => l.pagamento);
    const pago = somar(pagamentos.map((l) => l.valor)), pago_em = pagamentos.at(-1)?.data ?? null;

    // o que está (ou vai estar) nela
    const dela = lancados.filter((l) => !l.pagamento &&
      cicloPorId.get(l.id) === i && ((l.fatura_id && conhecidas.has(l.fatura_id)) || !liga || !fechada));
    // uma por fatura, contando da última que veio: pela data, duas da mesma compra poderiam cair no mesmo ciclo
    const previstasDela = fechada ? [] : futuras.flatMap((p) => {
      const u = lancadosPorId.get(p.ultima)!, n = p.parcela - u.parcela!;
      const daUltima = u.fatura_id && conhecidas.has(u.fatura_id) || dataDaParcela(cartao.banco) ? cicloPorId.get(u.id)!
        : porData(naFatura(diaEm(somarMes(p.mes, -n), u.data), null)); // a última pode ter vindo com a data da compra
      return seguinteA(daUltima, n) === i ? [{ descricao: semParcela(u.descricao), parcela: p.parcela, total: u.total_parcelas!, valor: p.valor, prevista: true }] : [];
    });
    const adiadasDela = fechada ? [] : adiadas.flatMap((a) => {
      const compra = lancadosPorId.get(a.compra)!;
      return !a.volta && seguinteA(cicloPorId.get(a.credito)!, 1) === i ? [{ descricao: compra.descricao, valor: -compra.valor }] : [];
    });
    const lancadasRec = new Map<Recorrente, number>();
    for (const l of dela) {
      const r = recorrenteDe.get(l.id);
      if (r) lancadasRec.set(r, (lancadasRec.get(r) ?? 0) - l.valor);
    }
    const aVir = fechada ? [] : doCartao.flatMap((r) => {
      const base = r.cobrancas.at(-1)!.data;
      // as que ainda não estão lançadas: a_lancar e as seguintes, no dia da última cobrança
      const datas = Array.from({ length: 13 }, (_, k) => diaEm(somarMes(base.slice(0, 7), k + 1), base)).filter((d) => entre(naFatura(d, null), anterior.fechamento, c.fechamento));
      return datas.map(() => ({ nome: r.descricao, valor: r.valor, prevista: true }));
    });
    const recorrentesDela = [...[...lancadasRec].map(([r, valor]) => ({ nome: r.descricao, valor, prevista: false })), ...aVir];
    const parcelas = [
      ...dela.filter((l) => (l.total_parcelas ?? 0) > 1 && !recorrenteDe.has(l.id))
        .map((l) => ({ descricao: semParcela(l.descricao), parcela: l.parcela ?? 0, total: l.total_parcelas!, valor: -l.valor, prevista: false })),
      ...previstasDela,
    ];
    const resto = dela.filter((l) => (l.total_parcelas ?? 0) <= 1 && !recorrenteDe.has(l.id));
    const outras = { valor: -somar(resto.map((l) => l.valor)), qtd: resto.length };
    const hojeNela = naFatura(hoje, null);
    const aberta = !fechada && mes >= mesAtual && (seguinteNoFechamento ? hojeNela >= anterior.fechamento : hojeNela > anterior.fechamento);
    const aCaminhoDela = aberta ? aCaminho.filter((a) => a.soma > 0 && porData(naFatura(a.dia, null)) === i) : [];
    const aVirDela = somar(aVir.map((r) => r.valor));
    const comprometido = somar([...recorrentesDela, ...parcelas, ...adiadasDela].map((x) => x.valor)) + outras.valor + somar(aCaminhoDela.map((a) => a.soma)) - (aberta ? aVirDela : 0);

    const linha = { tipo: "fatura" as const, manual: false, nome: cartao.nome, conta_id: cartao.id, dia: c.vencimento, abertura: anterior.fechamento, fechamento: c.fechamento, pago, pago_em, comprometido,
      recorrentes: recorrentesDela, parcelas, outras, adiadas: adiadasDela, a_caminho: somar(aCaminhoDela.map((a) => a.soma)),
      estimada: false, ate_agora: false, referencia: null, informada: null, sem_fatura: c.fatura?.total == null, foi_para: null };
    const vencida = c.vencimento < dadosAte;
    const total = c.fatura?.total ?? null;
    if (total !== null) {
      // o banco pode descontar do pagamento um crédito que chegou depois do fechamento (o mesmo caso do aviso 70)
      const quitada = pago >= total - RUIDO || (pago > 0 && naJanela.some((l) => !l.pagamento && Math.abs(l.valor - (total - pago)) <= IGUAL));
      if (!quitada && c.fechamento < primeiro) return []; // de antes do primeiro lançamento: não dá para saber se foi paga
      // não paga e a seguinte já fechou: o saldo foi para ela (está no total que o banco cobra lá)
      const levou = !quitada && seguinte.fatura?.total != null && seguinte.fechamento <= hoje ? seguinte.vencimento.slice(0, 7) : null;
      // saldo credor não abate as outras contas: é nada a pagar
      return [{ ...linha, valor: Math.max(0, total), foi_para: levou, situacao: quitada ? "paga" : levou ? "nao_paga" : vencida ? "atrasada" : "a_pagar" }];
    }
    const lida = aberta ? informadas.find((x) => x.mes === mes) : undefined;
    if (pago > 0 && !lida) return [{ ...linha, valor: pago, situacao: "paga" }]; // sem o total do banco, vale o que foi pago
    if (mes < mesAtual) return []; // mês que passou nunca tem estimativa
    const ultimas = faturas.filter((f) => f.total !== null && f.vencimento < c.vencimento).slice(-3);
    const recente = (ultimas.at(-1)?.vencimento ?? "") >= `${somarMes(mesAtual, -MESES_DA_MEDIA)}-01`;
    const media = recente ? Math.round(somar(ultimas.map((f) => f.total)) / ultimas.length) : 0;
    if (aberta) {
      if (comprometido <= 0 && !media && !aVirDela && !lida) return [];
      const base = { ...linha, ate_agora: true, referencia: { media: media || null, recorrentes: aVirDela } };
      if (!lida) return [{ ...base, valor: Math.max(0, comprometido), situacao: vencida ? "atrasada" : "a_pagar" }];
      // só compra feita depois (a parcela é de compra de antes). Com só o dia, a do próprio dia já estava no total: na dúvida, soma a menos.
      // O aumento do limite cobre desde a leitura anterior: se ela não é de um dia depois do informado, pode ter compra que já estava no total
      const depois = -somar(dela.filter((l) => l.valor < 0 && (l.parcela ?? 1) <= 1 && !creditoDaVolta.has(l.id) && (l.feita_em ?? l.data) > lida.visto_em).map((l) => l.valor))
        + somar(aCaminhoDela.filter((a) => a.desde > lida.visto_em).map((a) => a.soma));
      const valor = lida.valor + depois;
      return [{ ...base, valor, informada: { valor: lida.valor, visto_em: lida.visto_em, depois, falta_explicar: valor - comprometido },
        situacao: pago >= valor - RUIDO ? "paga" : vencida ? "atrasada" : "a_pagar" }];
    }
    const valor = Math.max(media, comprometido);
    if (valor <= 0) return []; // nada no ciclo e nada para comparar: não há o que estimar
    return [{ ...linha, estimada: true, valor, situacao: vencida ? "atrasada" : "a_pagar" }];
  });
}

interface CartaoManual {
  id: string; nome: string; dia_vencimento: number; dia_fechamento: number | null; comeca_em: string; texto_pagamento: string | null;
}
export const lerCartoesManuais = () => db.prepare(
    "SELECT id, dia_vencimento, dia_fechamento, comeca_em, texto_pagamento FROM contas WHERE item_id IS NULL AND tipo = 'CREDIT' AND comeca_em IS NOT NULL",
  ).all() as unknown as CartaoManual[];

const pagaCartao = (r: Recorrente, mes: string, cartoes: Pick<CartaoManual, "comeca_em" | "texto_pagamento">[]) =>
  !r.cartao && cartoes.some((k) => !!k.texto_pagamento && k.comeca_em <= mes && nomeDe(r.chave).includes(k.texto_pagamento));

// Na projeção, uma cobrança que continuou como gasto depois do cadastro não é pagamento do cartão.
export const pagaCartaoNaProjecao = (r: Recorrente, mes: string, cartoes: CartaoManual[]) =>
  pagaCartao(r, mes, cartoes.filter((k) => r.ultima.slice(0, 7) < k.comeca_em));

interface PagamentoManual { id: string; data: string; valor: number; nome: string; paga_conta_id: string | null; dono?: string | null }

/**
 * De qual cartão manual é cada pagamento: a marca avulsa manda; senão o texto contido (do "começa em" em diante), o mais longo primeiro e,
 * no empate, sempre o mesmo dono (o menor id). Um pagamento paga uma fatura só, como nas contas à mão.
 */
export const donoDoPagamento = (p: PagamentoManual, cartoes: CartaoManual[]) =>
  p.paga_conta_id ??
  cartoes
    .filter((k) => !!k.texto_pagamento && p.data >= `${k.comeca_em}-01` && p.nome.includes(k.texto_pagamento))
    .sort((a, b) => b.texto_pagamento!.length - a.texto_pagamento!.length || a.id.localeCompare(b.id))[0]?.id ?? null;
interface LancadoNoManual { ignorado?: number; valor: number; fatura_mes: string; descricao: string; parcela: number | null; total_parcelas: number | null }

function previstasManuais(parcelada: LancadoNoManual[], mes: string) {
  const recentes = new Map<string, LancadoNoManual>();
  for (const l of parcelada) {
    const chave = `${semParcela(l.descricao)}|${l.total_parcelas}|${l.valor}`, j = recentes.get(chave);
    if (!j || l.fatura_mes > j.fatura_mes || (l.fatura_mes === j.fatura_mes && l.parcela! > j.parcela!)) recentes.set(chave, l);
  }
  // O resto em centavos pode variar entre parcelas da mesma compra.
  const substituidas = new Set<LancadoNoManual>();
  for (const p of parcelada) {
    if (p.parcela === 1) continue;
    const anteriores = parcelada.filter((l) => l.parcela! < p.parcela! && l.total_parcelas === p.total_parcelas &&
      Math.abs(p.valor - l.valor) <= p.total_parcelas! && mesesEntre(l.fatura_mes, p.fatura_mes) === p.parcela! - l.parcela! &&
      semParcela(l.descricao) === semParcela(p.descricao));
    const anterior = anteriores.sort((a, b) => b.parcela! - a.parcela! || Math.abs(a.valor - p.valor) - Math.abs(b.valor - p.valor))[0];
    if (anterior) substituidas.add(anterior);
  }
  return [...recentes.values()].flatMap((l) => {
    if (substituidas.has(l)) return [];
    const k = mesesEntre(l.fatura_mes, mes), parcela = l.parcela! + k;
    return !l.ignorado && k > 0 && parcela <= l.total_parcelas! ? [{ descricao: semParcela(l.descricao), parcela, total: l.total_parcelas!, valor: -l.valor, prevista: true }] : [];
  });
}

/** Nos meses futuros a previsão independe do total informado da fatura. */
export function parcelasManuaisPF(mesAberto: string) {
  const informadas = new Set(db.prepare("SELECT conta_id FROM faturas_manuais WHERE mes = ?").all(mesAberto).map((f) => f.conta_id));
  const compras = db.prepare(`SELECT l.conta_id, l.valor_centavos AS valor, l.fatura_mes, ct.comeca_em,
      COALESCE(l.descricao, l.descricao_original, '') AS descricao, l.parcela, l.total_parcelas, l.ignorado
    ${LANCAMENTOS} WHERE cat.grupo IS NOT 'transferencia'
      AND ct.item_id IS NULL AND ct.tipo = 'CREDIT' AND ct.pessoa = 'PF' AND ct.oculta = 0
      AND l.fatura_mes IS NOT NULL AND l.total_parcelas > 1 AND l.status IS NOT 'REMOVIDO'`).all() as unknown as
      (LancadoNoManual & { conta_id: string; comeca_em: string; ignorado: number })[];
  const porCartao = new Map<string, typeof compras>();
  for (const l of compras) {
    if (!porCartao.has(l.conta_id)) porCartao.set(l.conta_id, []);
    porCartao.get(l.conta_id)!.push(l);
  }
  return (mes: string) => {
    let lancadas = 0, previstas = 0;
    for (const cartao of porCartao.values()) {
      if (cartao[0].comeca_em > mes) continue;
      lancadas -= somar(cartao.filter((l) => !l.ignorado && l.fatura_mes === mes).map((l) => l.valor));
      // O resto da fatura já cobre as parcelas ainda sem detalhe no gasto do mês aberto.
      if (mes === mesAberto && informadas.has(cartao[0].conta_id)) continue;
      previstas += somar(previstasManuais(cartao.filter((l) => l.parcela !== null && l.fatura_mes <= mes), mes).map((p) => p.valor));
    }
    return { lancadas, previstas };
  };
}

/** O dia `dia` em `mes`; 31 vira o último dia. */
const noDia = (mes: string, dia: number) => `${mes}-${String(Math.min(dia, diasDoMes(mes))).padStart(2, "0")}`;

/** Fechamento da fatura que vence em `mes`: no mês dela se o fechamento vem antes do vencimento, senão no anterior; sem o dia, 10 dias antes. */
const fechamentoManual = (k: CartaoManual, mes: string) => {
  const vence = noDia(mes, k.dia_vencimento);
  if (k.dia_fechamento === null) return menosDias(vence, DIAS_ATE_O_VENCIMENTO);
  return noDia(k.dia_vencimento > k.dia_fechamento ? mes : somarMes(mes, -1), k.dia_fechamento);
};

/**
 * A fatura do cartão manual que vence no mês (lote 8). Valor = o digitado; sem ele, a média das 3 últimas com valor sem as parcelas delas
 * (ou o já lançado, o maior) mais as parcelas que ainda vêm (item 88), só do mês atual em diante e só para ver; no mês que passou, zero (a linha fica para o valor ser digitado). Pago = os pagamentos vinculados (pelo texto, do "começa em" em diante, ou pela marca
 * avulsa) do fechamento dela ao da seguinte, como nas faturas do banco. Antes do "começa em" não há fatura: o pagamento ainda era gasto.
 */
export function faturaManual(
  k: CartaoManual, valores: Map<string, number>, lancados: LancadoNoManual[], pagamentos: PagamentoManual[], mes: string, hoje: string, dadosAte: string,
): CompromissoFatura[] {
  if (mes < k.comeca_em) return [];
  const mesAtual = hoje.slice(0, 7);
  const vencimento = noDia(mes, k.dia_vencimento);
  const de = fechamentoManual(k, mes), ate = fechamentoManual(k, somarMes(mes, 1));
  const pagos = pagamentos.filter((p) => p.dono === k.id && p.data > de && p.data <= ate && p.data <= hoje);
  const pago = somar(pagos.map((p) => p.valor)), pago_em = pagos.at(-1)?.data ?? null;
  const dela = lancados.filter((l) => l.fatura_mes === mes);
  const parcelas = dela.filter((l) => (l.total_parcelas ?? 0) > 1)
    .map((l) => ({ descricao: semParcela(l.descricao), parcela: l.parcela ?? 0, total: l.total_parcelas!, valor: -l.valor, prevista: false }));
  const resto = dela.filter((l) => (l.total_parcelas ?? 0) <= 1);
  const outras = { valor: -somar(resto.map((l) => l.valor)), qtd: resto.length };
  const comprometido = somar(parcelas.map((p) => p.valor)) + outras.valor;
  const linha = { tipo: "fatura" as const, manual: true, nome: k.nome, conta_id: k.id, dia: vencimento, abertura: fechamentoManual(k, somarMes(mes, -1)), fechamento: de, pago, pago_em, comprometido,
    recorrentes: [], parcelas, outras, adiadas: [], a_caminho: 0, estimada: false, ate_agora: false, referencia: null, informada: null, sem_fatura: false, foi_para: null };
  const vencida = vencimento < dadosAte;
  const valor = valores.get(mes);
  if (valor !== undefined) return [{ ...linha, valor, situacao: pago >= valor - RUIDO ? "paga" : vencida ? "atrasada" : "a_pagar" }];
  if (pago > 0) return [{ ...linha, valor: pago, sem_fatura: true, situacao: "paga" }];
  // sem valor a linha fica (é nela que se digita), vazia; do mês atual em diante com a estimada, que nunca vira resto
  if (mes < mesAtual) return [{ ...linha, sem_fatura: true, valor: 0, situacao: "a_pagar" }];
  // item 88: as parcelas que ainda vêm (cada compra pela fatura mais recente em que aparece) + a média do que não é parcela
  const parcelada = lancados.filter((l) => (l.total_parcelas ?? 0) > 1 && l.parcela !== null);
  const previstas = previstasManuais(parcelada, mes);
  const naoParcela = (m: string, v: number) => Math.max(0, v - somar(parcelada.filter((l) => l.fatura_mes === m).map((l) => -l.valor)));
  const ultimas = [...valores].filter(([m]) => m < mes).sort(([a], [b]) => a.localeCompare(b)).slice(-3).map(([m, v]) => naoParcela(m, v));
  const media = ultimas.length ? Math.round(somar(ultimas) / ultimas.length) : 0, somaPrevistas = somar(previstas.map((p) => p.valor));
  const estimada = Math.max(media, comprometido) + somaPrevistas;
  return [{ ...linha, parcelas: [...parcelas, ...previstas], comprometido: comprometido + somaPrevistas, estimada: estimada > 0, sem_fatura: true, valor: estimada,
    situacao: vencida && estimada > 0 ? "atrasada" : "a_pagar" }];
}

export const lerCadastros = () =>
  db.prepare("SELECT id, nome, valor_centavos AS valor, dia, texto, inicio, fim FROM compromissos ORDER BY id").all() as unknown as CompromissoCadastrado[];

/** Saída de conta PF conectada que não é cartão (o do cartão já está na fatura; carteira manual não paga conta), com os filtros do Resumo, no mês e até hoje. */
export function candidatosDoMes(mes: string, hoje: string): CandidatoAPagamento[] {
  const ate = fimDoMes(mes) < hoje ? fimDoMes(mes) : hoje;
  return (db.prepare(
    `SELECT l.id, l.data, -l.valor_centavos AS valor, COALESCE(l.descricao, l.descricao_original, '') AS descricao, l.descricao_original,
            COALESCE(ct.apelido, ct.nome) AS conta
     ${BASE_RESUMO} AND ct.item_id IS NOT NULL AND ct.tipo IS NOT 'CREDIT' AND l.valor_centavos < 0 ORDER BY l.data, l.id`,
  ).all(`${mes}-01`, ate, "PF") as unknown as (CandidatoAPagamento & { descricao_original: string | null })[])
    .map(({ descricao_original, ...c }) => ({ ...c, nome: normalizarTexto(descricao_original ?? "") }));
}

/** Quem paga cada conta à mão no mês. A busca é refeita a cada leitura: a Pluggy recriar o lançamento com outro id não quebra nada. */
export function donosDoMes(mes: string, hoje: string, cadastros = lerCadastros()) {
  const vigentes = cadastros.filter((k) => vale(k, mes));
  return vigentes.length ? casar(vigentes, candidatosDoMes(mes, hoje)) : new Map<number, CandidatoAPagamento>();
}

/** Para "Vincular pagamento": os candidatos do mês, do valor mais próximo do esperado ao mais longe, com a conta à mão que já ficou com cada um. */
export function candidatosPara(cadastro: CompromissoCadastrado, mes: string, hoje: string): CandidatosAPagamento {
  const cadastros = lerCadastros(), donos = donosDoMes(mes, hoje, cadastros);
  const de = new Map([...donos].flatMap(([id, c]) => (id === cadastro.id ? [] : [[c.id, cadastros.find((k) => k.id === id)!.nome] as const])));
  return candidatosDoMes(mes, hoje).map((c) => ({ ...c, de: de.get(c.id) ?? null }))
    .sort((a, b) => Math.abs(a.valor - cadastro.valor) - Math.abs(b.valor - cadastro.valor) || b.data.localeCompare(a.data));
}

/** Paga conta inteira (o banco pode ter abatido um crédito); pago a mais (perna repetida do banco) não vira crédito. */
const pagoDe = (l: Compromisso) => (l.situacao === "paga" ? l.valor : Math.max(0, Math.min(l.pago, l.valor)));

/**
 * O mês inteiro: linhas pelo dia (os pagos no fim) e o topo. Só PF, sem conta oculta. A aba Ano passa as recorrentes e o histórico lidos uma
 * vez só (o detector é o que pesa); sem eles, a leitura de hoje.
 */
export function compromissosDoMes(mes: string, hoje: string, recorrentes = listarRecorrentes("PF", hoje), historico = historicoPF(hoje.slice(0, 7))): Compromissos {
  const mesAtual = hoje.slice(0, 7), dadosAte = ultimoDiaComDado(hoje);
  const cadastros = lerCadastros();
  // a conta à mão escolhe primeiro: no mês, e no mês da última cobrança de cada recorrente (a que a perdeu não se projeta mais)
  const donos = donosDoMes(mes, hoje, cadastros), pegos = new Set([...donos.values()].map((c) => c.id));
  const mesesDaUltima = new Set(recorrentes.flatMap((r) => r.cobrancas.findLast((c) => c.data <= hoje)?.data.slice(0, 7) ?? []));
  for (const m of mesesDaUltima) if (m !== mes) for (const c of donosDoMes(m, hoje, cadastros).values()) pegos.add(c.id);
  const marcas = new Map((db.prepare("SELECT compromisso_id AS id, valor_centavos AS valor FROM compromissos_pagos WHERE mes = ?").all(mes) as { id: number; valor: number }[])
    .map((m) => [m.id, m.valor]));
  const cartoes = db.prepare(
    `SELECT ct.id, COALESCE(ct.apelido, ct.nome) AS nome, ct.vencimento, cx.banco
     FROM contas ct JOIN conexoes cx ON cx.item_id = ct.item_id WHERE ct.tipo = 'CREDIT' AND ct.pessoa = 'PF' AND ct.oculta = 0`,
  ).all() as { id: string; nome: string; vencimento: string | null; banco: string | null }[];
  const faturas = db.prepare(
    `SELECT id, conta_id, vencimento, substr(json_extract(bruto, '$.billClosingDate'), 1, 10) AS fechamento, total_centavos AS total
     FROM faturas WHERE vencimento IS NOT NULL ORDER BY vencimento`,
  ).all() as unknown as (FaturaDoBanco & { conta_id: string })[];
  const lancados = db.prepare(
    `SELECT l.id, l.conta_id, l.data, l.valor_centavos AS valor, l.fatura_id, cat.nome IS 'Pagamento de fatura' AS pagamento,
            COALESCE(l.descricao, l.descricao_original, '') AS descricao, l.parcela, l.total_parcelas,
            json_extract(l.bruto, '$.date') AS momento, l.descricao_original AS original, substr(json_extract(l.bruto, '$.creditCardMetadata.purchaseDate'), 1, 10) AS compra,
            COALESCE(json_extract(l.bruto, '$.creditCardMetadata.transactionDateTime'), json_extract(l.bruto, '$.creditCardMetadata.purchaseDate'), json_extract(l.bruto, '$.date')) AS compra_utc,
            l.status, json_extract(l.bruto, '$.creditCardMetadata.billForecastDate') AS previsao,
            CASE WHEN an.id IS NOT NULL THEN l.data || COALESCE(' ' || an.hora, '') END AS compra_antecipada
     FROM lancamentos l JOIN contas ct ON ct.id = l.conta_id LEFT JOIN categorias cat ON cat.id = l.categoria_id LEFT JOIN antecipados an ON an.id = l.id
     WHERE ct.tipo = 'CREDIT' AND ct.pessoa = 'PF' AND ct.oculta = 0 AND l.status IS NOT 'REMOVIDO' ORDER BY l.data`,
  ).all() as unknown as (LancadoNoCartao & { conta_id: string; compra_utc: string | null; compra_antecipada: string | null })[]; // ignorado entra: continua na fatura
  const futuras = previstas(hoje, "0000-00"); // também as que já deviam ter vindo: a fatura aberta as tem
  const aCaminho = comprasACaminhoDosCartoes(hoje);
  const informadas = db.prepare("SELECT conta_id, mes, valor_centavos AS valor, visto_em FROM faturas_informadas").all() as unknown as (FaturaInformada & { conta_id: string })[];
  const manuais = db.prepare(
    `SELECT id, COALESCE(apelido, nome) AS nome, dia_vencimento, dia_fechamento, comeca_em, texto_pagamento FROM contas
     WHERE item_id IS NULL AND tipo = 'CREDIT' AND pessoa = 'PF' AND oculta = 0 AND dia_vencimento IS NOT NULL`,
  ).all() as unknown as CartaoManual[];
  const valoresManuais = db.prepare("SELECT conta_id, mes, valor_centavos AS valor FROM faturas_manuais").all() as { conta_id: string; mes: string; valor: number }[];
  const lancadosManuais = manuais.length ? db.prepare(
    `SELECT conta_id, valor_centavos AS valor, fatura_mes, COALESCE(descricao, descricao_original, '') AS descricao, parcela, total_parcelas
     FROM lancamentos WHERE fatura_mes IS NOT NULL AND status IS NOT 'REMOVIDO' AND id NOT LIKE 'resto-%'`,
  ).all() as unknown as (LancadoNoManual & { conta_id: string })[] : [];
  // o pagamento vinculado já é Pagamento de fatura (categorizar.ts); aqui só se acha de qual cartão
  const pagamentosManuais = manuais.length ? (db.prepare(
    `SELECT l.id, l.data, -l.valor_centavos AS valor, l.descricao_original, l.paga_conta_id
     ${LANCAMENTOS} WHERE cat.nome = 'Pagamento de fatura' AND ct.item_id IS NOT NULL AND ct.tipo IS NOT 'CREDIT' AND l.valor_centavos < 0 AND ${SOMA}
     ORDER BY l.data, l.id`,
  ).all() as unknown as (Omit<PagamentoManual, "nome"> & { descricao_original: string | null })[])
    .map(({ descricao_original, ...p }) => ({ ...p, nome: normalizarTexto(descricao_original ?? "") })) : [];
  // a de todos os cartões manuais, oculto e PJ também: o pagamento de um deles não pode ir parar em outro
  const todosManuais = lerCartoesManuais();
  for (const p of pagamentosManuais as PagamentoManual[]) p.dono = donoDoPagamento(p, todosManuais);
  const linhas: Compromisso[] = [
    ...linhasDeManuais(cadastros, donos, marcas, mes, dadosAte),
    ...linhasDeRecorrentes(recorrentes, mes, hoje, dadosAte, pegos, todosManuais),
    ...cartoes.flatMap((c) => faturasDoCartao(c, faturas.filter((f) => f.conta_id === c.id),
      lancados.filter((l) => l.conta_id === c.id).map((l) => ({ ...l, feita_em: l.compra_antecipada ?? compraEm(l.compra_utc, c.banco) })),
      futuras.filter((p) => p.conta_id === c.id), recorrentes, mes, hoje, dadosAte,
      { aCaminho: aCaminho.find((k) => k.conta_id === c.id)?.aumentos ?? [], informadas: informadas.filter((x) => x.conta_id === c.id) })),
    ...manuais.flatMap((k) => faturaManual(k, new Map(valoresManuais.filter((v) => v.conta_id === k.id).map((v) => [v.mes, v.valor])),
      lancadosManuais.filter((l) => l.conta_id === k.id), pagamentosManuais, mes, hoje, dadosAte)),
  ];
  const resolvida = (l: Compromisso) => l.situacao === "paga" || l.situacao === "nao_paga";
  linhas.sort((a, b) => Number(resolvida(a)) - Number(resolvida(b)) || a.dia.localeCompare(b.dia) || a.nome.localeCompare(b.nome));

  const { esperada, metas } = reguaDoMes(mes, mesAtual, historico);
  const total = somar(linhas.map((l) => l.valor)), pago = somar(linhas.map(pagoDe));
  return {
    mes, dados_ate: dadosAte, renda: { esperada, entrou: totaisDoMes(mes, "PF").entradas },
    total, pago, falta: somar(linhas.map((l) => Math.max(0, l.valor - pagoDe(l)))), metas, livre: esperada === null ? null : esperada - total - metas, linhas,
  };
}

/** A mesma conta em meses diferentes: a recorrente pela decisão, a fatura pelo cartão, a conta à mão pelo cadastro. */
const idDaLinha = (l: Compromisso) => (l.tipo === "fatura" ? `f|${l.conta_id}` : l.tipo === "manual" ? `m|${l.cadastro.id}` : `r|${l.chave}|${l.valor_chave}`);

/**
 * Os meses do ano em linhas: cada coluna é a aba Mês daquele mês, sem tirar nem pôr. Rodapé: o mês que passou pelo que saiu e pela renda que
 * entrou; do atual em diante, pelo esperado. A fatura que foi para a seguinte conta só o que foi pago dela: o resto está no total da seguinte.
 * Antes do início da análise a renda que entrou está incompleta: o mês que passou fica sem livre, como fica sem veredito no alarme.
 */
export function montarAno(meses: Compromissos[], mesAtual: string, inicio: string | null): Pick<CompromissosDoAno, "meses" | "linhas"> {
  const linhas = new Map<string, LinhaDoAno>();
  meses.forEach((m, i) => {
    for (const l of m.linhas) {
      const id = idDaLinha(l);
      if (!linhas.has(id)) linhas.set(id, { id, tipo: l.tipo, nome: l.nome, meses: meses.map(() => []) });
      linhas.get(id)!.meses[i].push(l);
    }
  });
  const dia = (x: LinhaDoAno) => x.meses.findLast((c) => c.length)![0].dia.slice(8); // pelo dia do mês em que sai
  return {
    linhas: [...linhas.values()].sort((a, b) => dia(a).localeCompare(dia(b)) || a.nome.localeCompare(b.nome)),
    meses: meses.map((m) => {
      const passou = m.mes < mesAtual;
      const total = m.pago + somar(m.linhas.map((l) => (passou || l.situacao === "nao_paga" ? 0 : l.valor - pagoDe(l))));
      const renda = passou ? m.renda.entrou : m.renda.esperada, incompleta = passou && (inicio === null || m.mes < inicio);
      return { mes: m.mes, passou, total, renda, metas: m.metas, livre: renda === null || incompleta ? null : renda - total - m.metas };
    }),
  };
}

/** O ano inteiro, mês a mês pela mesma função da aba Mês: as duas abas nunca discordam. */
export function compromissosDoAno(ano: string, hoje: string): CompromissosDoAno {
  const recorrentes = listarRecorrentes("PF", hoje), historico = historicoPF(hoje.slice(0, 7));
  const meses = Array.from({ length: 12 }, (_, i) => compromissosDoMes(`${ano}-${String(i + 1).padStart(2, "0")}`, hoje, recorrentes, historico));
  return { ano, dados_ate: meses[0].dados_ate, inicio_analise: historico.inicio, ...montarAno(meses, hoje.slice(0, 7), historico.inicio) };
}
