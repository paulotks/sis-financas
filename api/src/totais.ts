/**
 * Os totais do mês e o que sai deles: régua da renda, normal das categorias, recorrentes. Só lê a base; importar não migra nem abre porta
 * (as rotas ficam em server.ts).
 */
import { comprasACaminhoDosCartoes, RUIDO } from "./a-caminho.js";
import { bancosComParcelaNoFimDoMes } from "./adaptadores.js";
import { db } from "./db.js";
import { faltasDosCartoes, previstas } from "./faltas.js";
import { metasDoMes } from "./metas.js";
import { chaveDe, detectarRecorrentes, deveCobrar, nomeDe, type Decisao, type Gasto } from "./recorrentes.js";
import { diasDoMes, fechadosAntes, inicioDaAnalise, mediana, MESES_MEDIANA, somarMes, type TotalMes } from "./ritmo.js";
import type { ACaminhoDoMes, GastoCategoria, Grupo } from "./tipos.js";

export const fimDoMes = (mes: string) => `${mes}-${diasDoMes(mes)}`;

/** Todo lançamento, com a conta (ct) e a categoria (cat). */
export const LANCAMENTOS = "FROM lancamentos l JOIN contas ct ON ct.id = l.conta_id LEFT JOIN categorias cat ON cat.id = l.categoria_id";
/** Ignorado pelo usuário ou removido pelo banco não soma em nada. */
export const SOMA = "l.ignorado = 0 AND l.status IS NOT 'REMOVIDO'";
/** Transferência (entre contas, pagamento de fatura, investimento) não é gasto nem renda. */
export const NO_RESUMO = `${SOMA} AND cat.grupo IS NOT 'transferencia'`;
/** Crédito em cartão que não é pagamento de fatura nem transferência. */
export const ESTORNO = `ct.tipo IS 'CREDIT' AND l.valor_centavos > 0 AND ${NO_RESUMO}`;
// Só na leitura do gasto. A fatura usa a data original para achar o ciclo e a virada do calendário não muda a competência.
export const DATA_GASTO = `CASE WHEN l.total_parcelas > 1 AND l.parcela > 1 AND l.valor_centavos < 0 AND ct.tipo = 'CREDIT'
  AND l.status = 'PENDING' AND l.data = date(l.data,'start of month','+1 month','-1 day')
  AND ct.item_id IN (SELECT item_id FROM conexoes WHERE banco IN (${bancosComParcelaNoFimDoMes.map((b) => `'${b}'`).join(",")}))
  AND NOT EXISTS (SELECT 1 FROM faturas f WHERE f.id = l.fatura_id AND substr(f.vencimento,1,7) = substr(l.data,1,7))
  THEN date(l.data,'+1 day') ELSE l.data END`;

/** O que conta no mês. Resumo e orçamento usam este mesmo trecho: se um mudar, o outro muda junto. */
export const BASE_RESUMO = `${LANCAMENTOS}
  WHERE ${DATA_GASTO} BETWEEN ? AND ? AND ct.pessoa = ? AND ct.oculta = 0 AND ${NO_RESUMO}`;
/**
 * Gasto em centavos positivos; NULL = é entrada. Dinheiro que entra já com categoria de gasto é estorno ou reembolso e abate a
 * categoria. Sem categoria não abate: pode ser renda, ou um pagamento de fatura ainda não marcado como transferência.
 */
export const GASTO = `CASE WHEN l.valor_centavos < 0 OR cat.grupo <> 'renda' THEN -l.valor_centavos END`;
/** Entrada em centavos; NULL = é gasto (o contrário de GASTO). */
export const ENTRADA = `CASE WHEN ${GASTO} IS NULL THEN l.valor_centavos END`;
export const periodo = (mes: string, pessoa: string) => [`${mes}-01`, fimDoMes(mes), pessoa];

export const gastosPorCategoria = (mes: string, pessoa: string) =>
  db.prepare(
    `SELECT l.categoria_id, COALESCE(cat.nome,'Sem categoria') AS categoria, cat.cor, cat.grupo, SUM(${GASTO}) AS total, COUNT(${GASTO}) AS qtd
     ${BASE_RESUMO} GROUP BY l.categoria_id HAVING COUNT(${GASTO}) > 0 ORDER BY total DESC`,
  ).all(...periodo(mes, pessoa)) as unknown as GastoCategoria[];

const diaDeHoje = () => (db.prepare("SELECT date('now','localtime') AS hoje").get() as { hoje: string }).hoje;

/** Dos cartões visíveis da pessoa. Entram no gasto do mês (aberto ou recém-fechado) em todo total, sem ser lançamento nem ter categoria. */
const aCaminho = (pessoa: string) =>
  comprasACaminhoDosCartoes(diaDeHoje()).filter((c) => c.pessoa === pessoa && !c.oculta).map(({ conta_id, nome, aumentos }) => ({ conta_id, nome, aumentos }));

/** As do mês. O cartão de que não dá para saber só interessa no mês atual. */
export function aCaminhoDoMes(mes: string, pessoa: string): ACaminhoDoMes {
  const atual = mes === diaDeHoje().slice(0, 7);
  const cartoes = aCaminho(pessoa).map((c) => ({ ...c, aumentos: c.aumentos?.filter((a) => a.dia.startsWith(mes)) ?? null }))
    .filter((c) => (c.aumentos ? c.aumentos.length > 0 : atual));
  return { total: somar(cartoes.flatMap((c) => c.aumentos ?? []).map((a) => a.soma)), cartoes };
}

export function totaisDoMes(mes: string, pessoa: string) {
  const tot = db.prepare(
    `SELECT COALESCE(SUM(${ENTRADA}),0) AS entradas,
            COALESCE(SUM(${GASTO}),0) AS saidas,
            SUM(l.categoria_id IS NULL) AS pendentes ${BASE_RESUMO}`,
  ).get(...periodo(mes, pessoa)) as { entradas: number; saidas: number; pendentes: number | null };
  const a_caminho = aCaminhoDoMes(mes, pessoa);
  return { ...tot, saidas: tot.saidas + a_caminho.total, pendentes: tot.pendentes ?? 0, a_caminho };
}

/** Parcelas que o banco ainda não mandou, das compras PF que contam no resumo, por mês. É estimativa: não entra no gasto realizado. */
export function previstasPF(hoje: string, desde?: string) {
  const fechados = desde && desde < hoje.slice(0, 7);
  const linhas = db.prepare(`SELECT l.id, ${DATA_GASTO} AS dia ${BASE_RESUMO} AND l.total_parcelas > 1 AND ct.item_id IS NOT NULL`)
    .all("0000-01-01", hoje, "PF") as { id: string; dia: string }[];
  const contam = new Map(linhas.map((l) => [l.id, l.dia]));
  const porMes = new Map<string, number>();
  for (const p of previstas(hoje, desde, fechados ? contam : undefined)) if (contam.has(p.ultima)) porMes.set(p.mes, (porMes.get(p.mes) ?? 0) + p.valor);
  return porMes;
}

/** Gasto que o limite dos cartões PF já conta e ainda não apareceu nos lançamentos. Teto, e só aviso: não entra em nenhum total. */
export function naoApareceuPF(hoje: string) {
  const faltas = faltasDosCartoes(hoje);
  const cartoes = db.prepare("SELECT id AS conta_id, COALESCE(apelido, nome) AS conta FROM contas WHERE pessoa = 'PF' AND oculta = 0").all() as { conta_id: string; conta: string | null }[];
  return cartoes.map((c) => ({ ...c, valor: faltas.get(c.conta_id)?.nao_apareceu ?? 0 })).filter((c) => c.valor > 0);
}

/** Em categoria de renda, o planejado é a renda esperada: não é gasto. */
const planejadoPorCategoria = (mes: string) =>
  db.prepare(
    `SELECT c.id AS categoria_id, c.nome AS categoria, c.cor, c.grupo,
            (SELECT valor_centavos FROM orcamentos WHERE categoria_id = c.id AND mes <= ? ORDER BY mes DESC LIMIT 1) AS planejado
     FROM categorias c WHERE c.grupo <> 'transferencia' ORDER BY c.nome`,
  ).all(mes) as { categoria_id: number; categoria: string; cor: string | null; grupo: Grupo; planejado: number | null }[];
export const somar = (ns: (number | null)[]) => ns.reduce<number>((s, n) => s + (n ?? 0), 0);

export function totaisPorMes(ate: string) {
  const totais = db.prepare(
    `SELECT substr(${DATA_GASTO},1,7) AS mes, COALESCE(SUM(${ENTRADA}),0) AS entradas,
            COALESCE(SUM(CASE WHEN cat.grupo = 'renda' THEN ${ENTRADA} END),0) AS renda, COALESCE(SUM(${GASTO}),0) AS gasto
     ${BASE_RESUMO} GROUP BY 1 ORDER BY 1`,
  ).all("0000-01-01", fimDoMes(ate), "PF") as unknown as TotalMes[];
  for (const { dia, soma } of aCaminho("PF").flatMap((c) => c.aumentos ?? [])) {
    const mes = dia.slice(0, 7);
    if (!soma || mes > ate) continue;
    const t = totais.find((x) => x.mes === mes);
    if (t) t.gasto += soma;
    else totais.push({ mes, entradas: 0, renda: 0, gasto: soma }); // virada do mês: ainda sem lançamento nenhum
  }
  return totais.sort((a, b) => (a.mes < b.mes ? -1 : 1));
}

/**
 * Totais PF até o mês atual e o primeiro mês da análise: o que o usuário escolheu ou, sem escolha, o primeiro com a renda completa.
 * O automático pode mudar na virada do mês (a mediana anda), e o acumulado junto: `inicio_antes` = qual era no mês passado, se mudou.
 */
export function historicoPF(mesAtual: string) {
  const totais = totaisPorMes(mesAtual);
  const inicio_automatico = inicioDaAnalise(totais, mesAtual);
  const escolhido = db.prepare("SELECT valor FROM config WHERE chave = 'inicio_analise'").get() as { valor: string } | undefined;
  const inicio = escolhido?.valor ?? inicio_automatico, antes = inicioDaAnalise(totais, somarMes(mesAtual, -1));
  return { totais, inicio, inicio_automatico, inicio_definido: !!escolhido, inicio_antes: !escolhido && inicio && antes !== inicio ? antes : null };
}

/** A renda que serve de régua no mês, o histórico de onde ela saiu, o orçado de gasto e o que as metas pedem. Só PF. */
export function reguaDoMes(mes: string, mesAtual: string, { totais, inicio } = historicoPF(mesAtual)) {
  const anteriores = fechadosAntes(totais, mes < mesAtual ? mes : mesAtual, MESES_MEDIANA, inicio);
  const cats = planejadoPorCategoria(mes);
  const definida = somar(cats.filter((c) => c.grupo === "renda").map((c) => c.planejado));
  const orcado = somar(cats.filter((c) => c.grupo !== "renda").map((c) => c.planejado));
  const esperada = definida || mediana(anteriores.map((t) => t.renda)) || null, metas = metasDoMes(mes);
  return {
    totais, inicio, anteriores, cats, orcado, esperada, metas,
    teto: esperada === null ? orcado || null : esperada - metas, // sem renda esperada, o orçado é o único limite
    origem: definida ? ("definida" as const) : ("mediana" as const),
  };
}

/**
 * O normal de cada categoria: a mediana do gasto nos meses anteriores. Nulo = não há normal: nenhum mês anterior na análise, ou a mediana é
 * zero ou negativa (reembolso, gasto esporádico), e contra ela todo gasto pareceria estouro.
 */
export function normalPorCategoria(anteriores: TotalMes[]) {
  const meses = anteriores.map((t) => new Map(gastosPorCategoria(t.mes, "PF").map((g) => [g.categoria_id, g.total])));
  return (categoria_id: number | null) => {
    const m = mediana(meses.map((totais) => totais.get(categoria_id) ?? 0));
    return m !== null && m > 0 ? m : null;
  };
}

/**
 * Último dia com dado de todos os bancos visíveis da pessoa: depois dele, dia sem gasto pode ser só dado que não chegou. Banco 48 h atrás do
 * mais novo não segura os outros (a tela já o acusa).
 */
export function ultimoDiaComDado(hoje: string, pessoa = "PF") {
  const { dia } = db.prepare(
    `WITH bancos AS (SELECT julianday(atualizado_pluggy) AS lido FROM conexoes WHERE item_id IN (SELECT item_id FROM contas WHERE pessoa = ? AND oculta = 0))
     SELECT date(MIN(lido), 'localtime') AS dia FROM bancos WHERE lido >= (SELECT MAX(lido) FROM bancos) - 2`,
  ).get(pessoa) as { dia: string | null };
  return dia !== null && dia < hoje ? dia : hoje;
}
/** Quantos dias do mês têm dado; 0 = os dados ainda são do mês anterior. */
export const diasComDado = (mes: string, ate: string) => (ate < `${mes}-01` ? 0 : Number(ate.slice(8)));

export function listarRecorrentes(pessoa: string, hoje: string) {
  const gastos = db.prepare(
    `SELECT l.id, l.conta_id, ct.tipo IS 'CREDIT' AS cartao, l.data, l.descricao, l.descricao_original, l.status, -l.valor_centavos AS valor,
            cat.nome AS categoria, cat.cor, COALESCE(ct.apelido, ct.nome) AS conta
     ${BASE_RESUMO} AND l.valor_centavos < 0 AND COALESCE(l.total_parcelas, 0) <= 1 AND l.id NOT LIKE 'resto-%' ORDER BY l.data`, // o resto da fatura manual viraria cobrança mensal falsa
  ).all("0000-01-01", "9999-12-31", pessoa) as unknown as Gasto[]; // o detector separa o que é futuro
  const decisoes = db.prepare("SELECT chave, valor_centavos AS valor, status, proposta, decidido_em FROM recorrencias").all() as unknown as Decisao[];
  const detectar = (gs: Gasto[]) => detectarRecorrentes(gs, hoje, decisoes, ultimoDiaComDado(hoje, pessoa));
  return detectar(comONomeDaCobranca(gastos, detectar));
}

/**
 * O antecipado tem o nome do print, não o do banco: sozinho não continuaria a série, e a cobrança seria prevista de novo. O que bate com a
 * esperada (mesmo cartão, valor a até R$ 1, até 3 dias) entra com o nome dela até a oficial chegar.
 */
function comONomeDaCobranca(gastos: Gasto[], detectar: (gs: Gasto[]) => ReturnType<typeof detectarRecorrentes>) {
  const antecipado = (g: Gasto) => g.id.startsWith("antecipado-");
  if (!gastos.some(antecipado)) return gastos;
  const doBanco = gastos.filter((g) => !antecipado(g)), esperadas = detectar(doBanco).filter((r) => r.cartao && deveCobrar(r));
  const nome = (g: Gasto) => nomeDe(chaveDe(g.descricao_original ?? ""));
  return gastos.map((g) => {
    if (!antecipado(g) || doBanco.some((b) => nome(b) === nome(g))) return g;
    const i = esperadas.findIndex((r) => r.conta_id === g.conta_id && Math.abs(r.valor - g.valor) <= RUIDO && Math.abs(Date.parse(r.a_lancar) - Date.parse(g.data)) <= 3 * 86_400_000);
    if (i < 0) return g;
    const [r] = esperadas.splice(i, 1), ultima = doBanco.find((b) => b.id === r.cobrancas.at(-1)!.id)!;
    return { ...g, descricao: ultima.descricao, descricao_original: ultima.descricao_original };
  });
}
