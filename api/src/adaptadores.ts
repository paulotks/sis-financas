/**
 * O que é peculiar de um banco fica aqui, uma entrada por banco (docs/specs/adaptadores.md). Só entra peculiaridade com caso real; banco sem
 * entrada usa o padrão, que não muda nada. Adaptador traduz o que o banco mandou, nunca inventa o que faltou.
 * Não importa db.ts: recebe pronto o que precisa da base.
 */
import type { PConta } from "./pluggy.js";
import { diaEm, mesesEntre, somarMes } from "./ritmo.js";

/** O que decide a categoria de um lançamento. */
export interface Movimento {
  descricao_original: string | null;
  categoria_pluggy?: string | null;
  valor_centavos: number;
  conta_id: string;
}
export interface Linha extends Movimento {
  id: string;
  categoria_id: number | null;
  regra_id: number | null;
  categoria_manual: number;
  ignorado: number;
  status: string | null;
  parcela: number | null;
  total_parcelas: number | null;
  conta_tipo: string | null;
  item_id: string | null; // nulo = conta manual
  banco: string | null;
  pessoa: string;
  oculta: number;
  momento: string; // com hora; nas parcelas é a data da compra, igual em todas
}
/** Uma parcela de cartão como o banco mandou. */
export interface ParcelaDoBanco {
  conta_id: string;
  parcela: number;
  total_parcelas: number;
  valor_centavos: number;
  status: string | null;
  dia: string; // o `date` do bruto
  compra: string | null; // o dia de `purchaseDate`
  fatura: string | null; // `billForecastDate`, AAAA-MM
}
/** Um lançamento de cartão, para achar a compra que o banco adiou. */
export interface MovimentoDoCartao {
  id: string;
  conta_id: string;
  dia: string;
  valor_centavos: number;
  descricao_original: string | null;
  total_parcelas: number | null;
}
/** A compra adiada para a fatura seguinte: o crédito que a tirou desta e, quando chega, a nova cobrança (`volta`). */
export interface CompraAdiada { compra: string; credito: string; volta: string | null }
interface Contexto {
  /** A categoria que a linha teria sem as trocas. */
  categoriaDe: (l: Linha) => number | null;
  /** Categorias que não contam no resumo (grupo transferencia). */
  foraDoResumo: Set<number>;
  categoriaPorNome: (nome: string) => number | null;
  /** Pagamentos de cartão manual (lote 8): saem do resumo pelo vínculo, não por decisão do usuário; não travam o Pix no crédito. */
  vinculados: Set<string>;
  /** Categoria vinda de regra do usuário. */
  temRegra: (l: Linha) => boolean;
}
interface Adaptador {
  /** O último dia do mês representa a parcela da fatura seguinte. */
  parcelaNoFimDoMes?: boolean;
  nome: string;
  /**
   * Movimento interno que vem em par (+X e -X). A Pluggy dá categorias diferentes às duas pernas (Internal, Investments,
   * Salary, Clothing…), então aqui vale a descrição (em minúsculas): ou as duas saem do resumo, ou nenhuma.
   */
  internos?: [RegExp, string][];
  /** Como `internos`, mas só com o banco já conhecido: peça nova não vale para banco nulo. */
  internosSoNoBanco?: [RegExp, string][];
  /** O que depende de várias linhas juntas: devolve a categoria das que mudam. Vale acima das regras do usuário. */
  trocas?: (linhas: Linha[], contexto: Contexto) => Map<string, number | null>;
  /** Total da fatura sem o que ela carrega da anterior. `pagamentos` = soma, com sinal, dos lançamentos de Pagamento de fatura dela. */
  totalDaFatura?: (total: number, pagamentos: number) => number;
  /** O dia de `billClosingDate` já é do ciclo seguinte: o que tem essa data (compra, parcela futura, pagamento) é da próxima fatura. */
  fechamentoAbreOSeguinte?: true;
  /**
   * O dia que põe a compra (saída) num ciclo, quando não é a `data` (ex.: o banco corta antes do `billClosingDate`). `momento` = `date` do
   * bruto (UTC); nulo na data projetada, que não tem hora.
   */
  diaNaFatura?: (data: string, momento: string | null | undefined) => string;
  /** Enquanto o lançamento está a confirmar, `billForecastDate` é o mês do vencimento da fatura dele: vale mais que o fechamento estimado. */
  faturaPrevista?: true;
  /** As compras chegam dias depois, mas o limite usado já as conta: estimar pelo aumento dele (a-caminho.ts). */
  comprasACaminho?: true;
  /** O dia da parcela, quando o `date` não serve. `todas` = as parcelas da mesma conta. */
  dataDaParcela?: (p: ParcelaDoBanco, todas: ParcelaDoBanco[]) => string;
  /** A hora da compra já vem em Brasília, marcada como UTC (com Z): não se tiram as 3 horas. */
  horaLocal?: true;
  /** O horário com que o banco marca "só tenho o dia" (com Z, como vem). */
  semHora?: RegExp;
  /** Aceita lançar a compra antes de o banco mandar (antecipados.ts). */
  antecipados?: true;
  /** As compras que o cliente adiou para a fatura seguinte; só os pares certos. */
  comprasAdiadas?: (movimentos: MovimentoDoCartao[]) => CompraAdiada[];
}

/** Chave: código COMPE. */
const ADAPTADORES: Record<string, Adaptador> = {
  // "total da fatura anterior" (−) e o pagamento dele (+) vêm como lançamentos da própria fatura: o que não foi pago está dentro do total
  "104": {
    nome: "Caixa",
    totalDaFatura: (total, pagamentos) => total + pagamentos,
    internosSoNoBanco: [
      [/^total da fatura anterior\b/, "Pagamento de fatura"],
      [/^pgto\.boleto registrado\b/, "Pagamento de fatura"],
    ],
  },
  // os dois datam as parcelas futuras no dia do fechamento, e elas são da fatura seguinte
  // o Nubank corta na véspera do billClosingDate, pela data de Brasília: a compra desse dia já é da fatura seguinte (conferido no histórico)
  "260": {
    nome: "Nubank",
    trocas: pixNoCredito,
    fechamentoAbreOSeguinte: true,
    faturaPrevista: true,
    diaNaFatura: (data, momento) => diaSeguinte(momento ? diaEmBrasilia(momento, data) : data),
  },
  // o PicPay manda todas as parcelas no dia da compra, com data dela; da 2ª em diante, sem MCC e com a categoria trocada
  "380": {
    nome: "PicPay",
    trocas: (linhas, contexto) => new Map([...categoriaDaPrimeira(linhas, contexto), ...adiadasForaDoResumo(linhas, contexto)]),
    comprasAdiadas: pulaCompra,
    fechamentoAbreOSeguinte: true,
    faturaPrevista: true,
    comprasACaminho: true,
    dataDaParcela: parcelaNoMesDela,
    horaLocal: true,
    semHora: /T19:00:00\.001Z$/,
    antecipados: true,
  },
  "323": {
    nome: "Mercado Pago",
    parcelaNoFimDoMes: true,
    internos: [
      [/^dinheiro (reservado|retirado)\b/, "Transferência entre contas"], // cofrinhos
      [/^débito automático (fatura|total)\b/, "Pagamento de fatura"], // perna da conta e perna do cartão
    ],
  },
};

/**
 * Código COMPE do banco de uma conexão, do começo de `transferNumber` ("260/0001/12345-6"). Sem as três partes, o começo é a agência.
 * Null = não dá para saber, ou há mais de um (grupos financeiros podem juntar dois na mesma conexão): quem chama mantém o que já sabia.
 */
export function codigoDoBanco(contas: PConta[]) {
  const codigos = new Set(contas.flatMap((c) => c.bankData?.transferNumber?.match(/^(\d{3})\/[^/]*\/./)?.[1] ?? []));
  return codigos.size === 1 ? [...codigos][0] : null;
}

/**
 * Banco nulo = ainda não se sabe (antes da primeira sincronização, ou conexão só de cartão): vale tudo, como era antes de existir o código.
 * Sem isto, as regras reaplicadas na subida desfariam os movimentos internos. Peça nova não deve valer para nulo.
 */
const valeNo = (banco: string | null, codigo: string) => banco === null || banco === codigo;

export const internosDe = (banco: string | null) =>
  Object.entries(ADAPTADORES).flatMap(([codigo, a]) => [
    ...(valeNo(banco, codigo) ? (a.internos ?? []) : []),
    ...(banco === codigo ? (a.internosSoNoBanco ?? []) : []),
  ]);

export const trocasDe = (linhas: Linha[], contexto: Contexto) =>
  new Map(Object.entries(ADAPTADORES).flatMap(([codigo, a]) => [...(a.trocas?.(linhas.filter((l) => valeNo(l.banco, codigo)), contexto) ?? [])]));

/** Banco sem a peça, ou que ainda não se sabe: o total como veio. */
export const totalDaFatura = (banco: string | null, total: number, pagamentos: number) =>
  ADAPTADORES[banco ?? ""]?.totalDaFatura?.(total, pagamentos) ?? total;

/** Banco sem a peça, ou que ainda não se sabe: o dia do fechamento é do próprio ciclo. */
export const fechamentoAbreOSeguinte = (banco: string | null) => !!ADAPTADORES[banco ?? ""]?.fechamentoAbreOSeguinte;

/** Banco sem a peça, ou que ainda não se sabe: o dia que decide a fatura é a `data` do lançamento. */
export const diaNaFatura = (banco: string | null): NonNullable<Adaptador["diaNaFatura"]> =>
  ADAPTADORES[banco ?? ""]?.diaNaFatura ?? ((data) => data);

/** O mês (do vencimento) da fatura que o banco prevê para o lançamento. Banco sem a peça, ou que ainda não se sabe: nulo, vale o dia. */
export const faturaPrevista = (banco: string | null, status: string | null | undefined, previsao: string | null | undefined) =>
  (ADAPTADORES[banco ?? ""]?.faturaPrevista && status === "PENDING" && previsao) || null;

/** Banco sem a peça, ou que ainda não se sabe: não se estima nada. */
export const comprasACaminho = (banco: string | null) => !!ADAPTADORES[banco ?? ""]?.comprasACaminho;
/** Banco sem a peça, ou que ainda não se sabe: a hora é UTC, como a documentação diz. */
export const horaLocal = (banco: string | null) => !!ADAPTADORES[banco ?? ""]?.horaLocal;
/** Banco sem a peça, ou que ainda não se sabe: não aceita. */
export const aceitaAntecipado = (banco: string | null) => !!ADAPTADORES[banco ?? ""]?.antecipados;
/** Banco sem a peça, ou que ainda não se sabe: nada a fazer, a parcela fica no `date` que o banco mandou. */
export const bancosComParcelaNoFimDoMes = Object.keys(ADAPTADORES).filter((b) => ADAPTADORES[b].parcelaNoFimDoMes);

export const dataDaParcela = (banco: string | null) => ADAPTADORES[banco ?? ""]?.dataDaParcela;
/** Banco sem a peça, ou que ainda não se sabe: nenhuma compra adiada. */
export const comprasAdiadas = (banco: string | null, movimentos: MovimentoDoCartao[]) => ADAPTADORES[banco ?? ""]?.comprasAdiadas?.(movimentos) ?? [];
export const nomeDoBanco = (banco: string | null) => ADAPTADORES[banco ?? ""]?.nome;

/** A data em Brasília (UTC−3, sem horário de verão desde 2019). Meia-noite em UTC ou em Brasília é só a data: o banco não mandou a hora. */
function diaEmBrasilia(utc: string, senao: string) {
  if (/T0[03]:00:00(\.0+)?Z$/.test(utc)) return utc.slice(0, 10);
  const ms = Date.parse(utc);
  return Number.isNaN(ms) ? senao : new Date(ms - 3 * 3600_000).toISOString().slice(0, 10);
}
/** Data e hora da compra em Brasília, "AAAA-MM-DD HH:MM", ou só a data se o banco não mandou a hora. */
export function compraEm(utc: unknown, banco: string | null): string | null {
  if (typeof utc !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(utc)) return null;
  if (/T0[03]:00:00(\.0+)?Z$/.test(utc) || ADAPTADORES[banco ?? ""]?.semHora?.test(utc)) return utc.slice(0, 10);
  const ms = Date.parse(utc);
  return Number.isNaN(ms) ? null : new Date(ms - (horaLocal(banco) ? 0 : 3) * 3600_000).toISOString().slice(0, 16).replace("T", " ");
}
const diaSeguinte = (dia: string) => new Date(Date.parse(dia) + 86_400_000).toISOString().slice(0, 10);

/**
 * Pix no crédito do Nubank: (1) +X entra na conta, (2) o Pix de −X sai dela e (3) o cartão cobra X mais a tarifa. O gasto é a (3), então
 * (1) e (2) saem do resumo, sempre juntas, e a (3) sem categoria própria herda a que a (2) teria. Vale acima das regras.
 * Devolve só o que muda. Não mexe se falta a (3) ou se alguma perna já está fora do resumo: assim nunca muda o resultado do mês. A
 * exceção é a (2) que paga um cartão manual (vínculo do lote 8): a (3) herda Pagamento de fatura, porque as compras já estão no cartão manual.
 * ponytail: as pernas são casadas pelo horário (1 s entre elas nos dados reais); se o banco parar de mandar a hora, vale a 1ª do mesmo dia.
 */
function pixNoCredito(linhas: Linha[], { categoriaDe, foraDoResumo, categoriaPorNome, vinculados }: Contexto) {
  const trocas = new Map<string, number | null>();
  const fora = (l: Linha) => l.ignorado === 1 || foraDoResumo.has(categoriaDe(l) ?? 0);
  const vivas = linhas.filter((l) => l.status !== "REMOVIDO");
  const usadas = new Set<string>();
  const maisPerto = (a: Linha, minutos: number, serve: (l: Linha) => boolean) => {
    const distancia = (l: Linha) => Math.abs(Date.parse(l.momento) - Date.parse(a.momento));
    const achada = vivas
      .filter((l) => !usadas.has(l.id) && serve(l) && distancia(l) <= minutos * 60_000)
      .sort((x, y) => distancia(x) - distancia(y))[0];
    if (achada) usadas.add(achada.id);
    return achada;
  };
  const entradas = vivas.filter((l) => l.conta_tipo === "BANK" && l.valor_centavos > 0 && /^valor adicionado na conta por cartão de crédito/i.test(l.descricao_original ?? ""));
  for (const entrou of entradas.sort((a, b) => (a.momento < b.momento ? -1 : 1))) {
    const saiu = maisPerto(entrou, 1, (l) => l.conta_id === entrou.conta_id && l.valor_centavos === -entrou.valor_centavos);
    const cobranca = maisPerto(entrou, 15, (l) => {
      const tarifa = (-l.valor_centavos * (l.total_parcelas || 1)) / entrou.valor_centavos; // 1 = sem tarifa
      return l.conta_tipo === "CREDIT" && l.item_id === entrou.item_id && l.pessoa === entrou.pessoa && !l.oculta && (l.parcela ?? 1) === 1 && tarifa >= 1 && tarifa <= 1.5;
    });
    if (!saiu || !cobranca || entrou.categoria_manual || saiu.categoria_manual || entrou.ignorado || (fora(saiu) && !vinculados.has(saiu.id)) || fora(cobranca)) continue;
    const transferencia = categoriaPorNome("Transferência entre contas");
    trocas.set(entrou.id, transferencia).set(saiu.id, transferencia);
    const parcelas = vivas.filter((l) =>
      l === cobranca || (cobranca.total_parcelas! > 1 && l.conta_id === cobranca.conta_id && l.momento === cobranca.momento && l.total_parcelas === cobranca.total_parcelas));
    for (const l of parcelas) if (!l.categoria_manual && categoriaDe(l) === null) trocas.set(l.id, categoriaDe(saiu));
  }
  return trocas;
}

/** Mesma compra, tirando o dia: a 1ª parcela leva os centavos da divisão. A hora e a descrição mudam entre as parcelas. */
const mesmaDivisao = <T extends { conta_id: string; total_parcelas: number | null; valor_centavos: number }>(a: T, b: T) =>
  a.conta_id === b.conta_id && a.total_parcelas === b.total_parcelas && Math.abs(a.valor_centavos - b.valor_centavos) <= a.total_parcelas!;

/**
 * Só as compras daqui em diante têm a parcela confirmada corrigida. Há confirmadas antigas com o mesmo defeito, mas elas mudariam meses já
 * fechados e conferidos: só mudam se o Paulo pedir (aí é só apagar esta data).
 */
const CONFIRMADAS_DESDE = "2026-12-01";
/** Confirmada a menos disto da compra não é a data dela: a 2ª cai cerca de um mês depois. Com folga: o banco às vezes põe uns dias a mais. */
const DIAS_PERTO_DA_COMPRA = 15;

/**
 * A parcela da 2ª em diante com a data da compra passa para o mês dela, no dia da compra: a que ainda vai cair (PENDING) e a confirmada
 * (POSTED), que no histórico também veio assim. São parcela − 1 meses; na PENDING, os da fatura prevista dela menos a da 1ª, se a 1ª também
 * for PENDING (na confirmada esse campo passa a ser outra coisa, o mês da compra).
 */
function parcelaNoMesDela(p: ParcelaDoBanco, todas: ParcelaDoBanco[]) {
  if (p.parcela < 2) return p.dia;
  if (p.status !== "PENDING") {
    const perto = p.compra && p.compra >= CONFIRMADAS_DESDE && Date.parse(p.dia) - Date.parse(p.compra) < DIAS_PERTO_DA_COMPRA * 86_400_000;
    return perto ? diaEm(somarMes(p.compra!.slice(0, 7), p.parcela - 1), p.compra!) : p.dia;
  }
  if ((p.compra ?? p.dia) !== p.dia) return p.dia;
  const primeira = todas.find((x) => x.parcela === 1 && mesmaDivisao(x, p) && (x.compra ?? x.dia) === p.dia);
  if (!p.compra && !primeira) return p.dia; // nada diz que esse dia é o da compra
  const meses = p.fatura && primeira?.fatura && primeira.status === "PENDING" ? mesesEntre(primeira.fatura, p.fatura) : p.parcela - 1;
  return diaEm(somarMes(p.dia.slice(0, 7), meses), p.dia);
}

/**
 * Da 2ª parcela em diante vale a categoria da 1ª (inclusive a editada à mão), menos onde há regra do usuário. 1ª sem categoria: não muda nada.
 * ponytail: duas compras no mesmo dia, com o mesmo valor e número de parcelas, se separam pelo começo da descrição.
 */
function categoriaDaPrimeira(linhas: Linha[], { categoriaDe, temRegra }: Contexto) {
  const dia = (l: Linha) => l.momento.slice(0, 10), texto = (l: Linha) => (l.descricao_original ?? "").toLowerCase();
  const parceladas = linhas.filter((l) => l.banco !== null && l.conta_tipo === "CREDIT" && (l.total_parcelas ?? 0) > 1 && l.status !== "REMOVIDO");
  const primeiras = parceladas.filter((l) => l.parcela === 1);
  return new Map(parceladas.flatMap((l): [string, number][] => {
    if ((l.parcela ?? 1) < 2 || l.categoria_manual || temRegra(l)) return [];
    const dela = primeiras.filter((p) => mesmaDivisao(p, l) && dia(p) === dia(l));
    const categoria = categoriaDe(dela.find((p) => texto(p).startsWith(texto(l))) ?? dela[0] ?? l);
    return categoria === null ? [] : [[l.id, categoria]];
  }));
}

const DIAS_PARA_ADIAR = 31; // a compra ainda está na fatura aberta quando é adiada
const DIAS_PARA_VOLTAR = 62; // a volta é da fatura seguinte
const JUROS_DA_VOLTA = 1.1; // escolha, sem caso real: até quanto a mais um FIN de nome desconhecido ainda pode ser a volta

/**
 * "Pula Compra" do PicPay: o crédito "CREDITO PULA COMPRA" tira a compra da fatura, e ela volta na seguinte como "FIN <começo do nome>", com o
 * mesmo valor, datada do dia do crédito, mas que só chega depois que essa fatura fecha. Um para um. Primeiro os pares completos; o crédito que
 * sobra fica à espera da volta, a não ser que já haja um FIN que pode ser a dela e não casou: com o nome dela (outro valor, parcelado, fora do
 * prazo) ou de nome que não é de nenhuma compra adiada, mas de total compatível. Aí não há par, senão a compra e o FIN contariam os dois.
 * ponytail: só a compra à vista; adiar uma parcela não tem caso.
 */
function pulaCompra(movimentos: MovimentoDoCartao[]): CompraAdiada[] {
  const texto = (m: MovimentoDoCartao) => (m.descricao_original ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  const dias = (de: MovimentoDoCartao, ate: MovimentoDoCartao) => (Date.parse(ate.dia) - Date.parse(de.dia)) / 86_400_000;
  const aVista = (m: MovimentoDoCartao) => (m.total_parcelas ?? 1) <= 1;
  const temONome = (fin: MovimentoDoCartao, compra: MovimentoDoCartao) => texto(compra).startsWith(texto(fin).slice(4));
  const emOrdem = [...movimentos].sort((a, b) => a.dia.localeCompare(b.dia) || a.id.localeCompare(b.id));
  const voltas = emOrdem.filter((m) => m.valor_centavos < 0 && /^fin /.test(texto(m)));
  const compras = emOrdem.filter((m) => m.valor_centavos < 0 && aVista(m) && !voltas.includes(m));
  const creditos = emOrdem.filter((m) => m.valor_centavos > 0 && /^credito pula compra\b/.test(texto(m))).map((credito) => ({
    credito,
    candidatas: compras.filter((m) => m.conta_id === credito.conta_id && m.valor_centavos === -credito.valor_centavos && dias(m, credito) >= 0 && dias(m, credito) <= DIAS_PARA_ADIAR),
  }));
  const usados = new Set<string>(), pares: CompraAdiada[] = [];
  const formar = (compra: MovimentoDoCartao, credito: MovimentoDoCartao, volta?: MovimentoDoCartao) => {
    for (const m of [compra, credito, volta]) if (m) usados.add(m.id);
    pares.push({ compra: compra.id, credito: credito.id, volta: volta?.id ?? null });
  };
  for (const { credito, candidatas } of creditos) {
    const daVolta = (c: MovimentoDoCartao) => voltas.find((m) => !usados.has(m.id) && m.conta_id === c.conta_id && aVista(m) && m.valor_centavos === c.valor_centavos &&
      dias(c, m) >= 0 && dias(credito, m) <= DIAS_PARA_VOLTAR && temONome(m, c));
    const compra = candidatas.findLast((c) => !usados.has(c.id) && daVolta(c));
    if (compra) formar(compra, credito, daVolta(compra));
  }
  const semPar = voltas.filter((m) => !usados.has(m.id));
  for (const { credito, candidatas } of creditos) {
    const livres = candidatas.filter((c) => !usados.has(c.id));
    if (usados.has(credito.id) || !livres.length) continue;
    const podeSerDela = (m: MovimentoDoCartao) => {
      if (m.conta_id !== credito.conta_id) return false;
      if (livres.some((c) => temONome(m, c))) return dias(livres[0], m) >= -DIAS_PARA_ADIAR; // o bem anterior à compra não é volta dela
      if (creditos.some((o) => o.candidatas.some((c) => c.conta_id === m.conta_id && temONome(m, c)))) return false; // é de outra compra adiada
      const parcelas = Math.max(m.total_parcelas ?? 1, 1), total = -m.valor_centavos * parcelas; // a divisão perde até um centavo por parcela
      return dias(livres[0], m) >= 0 && total >= credito.valor_centavos - parcelas && total <= credito.valor_centavos * JUROS_DA_VOLTA;
    };
    if (!semPar.some(podeSerDela)) formar(livres.at(-1)!, credito);
  }
  return pares;
}

/**
 * A compra adiada é gasto uma vez, no mês dela: o crédito e a volta são movimento interno, acima das regras. Os dois juntos ou nenhum: se um
 * foi decidido à mão (categoria ou ignorar) e continua contando, o outro também continua.
 */
function adiadasForaDoResumo(linhas: Linha[], { categoriaDe, foraDoResumo, categoriaPorNome }: Contexto) {
  const vivas = new Map(linhas.filter((l) => l.banco !== null && l.conta_tipo === "CREDIT" && l.status !== "REMOVIDO").map((l) => [l.id, l]));
  const interno = categoriaPorNome("Transferência entre contas");
  return new Map(pulaCompra([...vivas.values()].map((l) => ({ ...l, dia: l.momento.slice(0, 10) }))).flatMap(({ credito, volta }): [string, number | null][] => {
    const pernas = [credito, volta].flatMap((id) => vivas.get(id ?? "") ?? []);
    if (pernas.some((l) => l.categoria_manual && !l.ignorado && !foraDoResumo.has(categoriaDe(l) ?? 0))) return [];
    return pernas.filter((l) => !l.categoria_manual).map((l) => [l.id, interno]);
  }));
}
