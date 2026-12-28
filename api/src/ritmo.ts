/** Ritmo do mês: a renda aguenta o gasto? Funções puras, em centavos; quem lê a base é totais.ts. */

/** Com menos dias de dados que isto, o mês tem pouco gasto para projetar o resto. */
const DIA_MINIMO = 5;
export const MESES_MEDIANA = 3;
export const MESES_ACUMULADO = 12; // o mesmo no alarme e em Análises, senão as duas telas divergem

export interface TotalMes {
  mes: string; // AAAA-MM
  entradas: number; // tudo o que entrou (igual ao Resumo)
  renda: number; // só o que tem categoria de renda
  gasto: number; // igual às saídas do Resumo
}

export type Nivel = "verde" | "amarelo" | "vermelho";

export function mediana(ns: number[]): number | null {
  if (!ns.length) return null;
  const o = [...ns].sort((a, b) => a - b);
  const m = Math.floor(o.length / 2);
  return Math.round(o.length % 2 ? o[m] : (o[m - 1] + o[m]) / 2);
}

export function somarMes(mes: string, delta: number) {
  const [a, m] = mes.split("-").map(Number);
  return new Date(Date.UTC(a, m - 1 + delta, 1)).toISOString().slice(0, 7);
}

export function diasDoMes(mes: string) {
  const [a, m] = mes.split("-").map(Number);
  return new Date(Date.UTC(a, m, 0)).getUTCDate();
}

/** O dia de `data` noutro mês (31 vira o último dia dele). */
export const diaEm = (mes: string, data: string) => `${mes}-${String(Math.min(Number(data.slice(8, 10)), diasDoMes(mes))).padStart(2, "0")}`;
export const mesesEntre = (de: string, ate: string) => (Number(ate.slice(0, 4)) - Number(de.slice(0, 4))) * 12 + Number(ate.slice(5, 7)) - Number(de.slice(5, 7));

/** Os até `n` meses fechados antes de `mes`, do mais antigo ao mais novo, sem passar de `inicio`. */
export const fechadosAntes = (totais: TotalMes[], mes: string, n: number, inicio: string | null) =>
  inicio === null ? [] : totais.filter((t) => t.mes < mes && t.mes >= inicio && t.mes >= somarMes(mes, -n));

/**
 * Primeiro mês com renda de verdade: pelo menos metade da mediana dos 3 últimos fechados. Antes dele a renda está incompleta (conta ainda
 * não conectada; um rendimento de centavos também é renda) e o prejuízo seria falso.
 */
export function inicioDaAnalise(totais: TotalMes[], mesAtual: string): string | null {
  const ultimos = totais.filter((t) => t.mes < mesAtual && t.mes >= somarMes(mesAtual, -MESES_MEDIANA)).map((t) => t.renda);
  // sem mês fechado com renda (instalação nova), vale a do mês atual
  const normal = mediana(ultimos) || (totais.find((t) => t.mes === mesAtual)?.renda ?? 0);
  if (normal <= 0) return null;
  return totais.filter((t) => t.mes <= mesAtual).sort((a, b) => (a.mes < b.mes ? -1 : 1)).find((t) => t.renda >= normal / 2)?.mes ?? null;
}

/**
 * Faixa do gasto no fim do mês, por dois métodos: a regra de três exagera quando caem as contas fixas, e o histórico esconde mês fora do
 * padrão. A média dos dois errou menos que cada um (spec do lote 3). Nunca menor que o já lançado (parcelas com data futura).
 * `dia` = o último com dado do banco (0 = nenhum no mês): dividir por dia sem dado puxaria a projeção para baixo.
 */
export function projetar(p: { gastoAteODia: number; dia: number; diasNoMes: number; depoisDoDia: number[]; jaLancado: number }) {
  if (p.dia < DIA_MINIMO) return null;
  const regraDeTres = (p.gastoAteODia / p.dia) * p.diasNoMes;
  const tipico = p.gastoAteODia + (mediana(p.depoisDoDia) ?? regraDeTres - p.gastoAteODia);
  const [min, max] = [regraDeTres, tipico].map((v) => Math.max(Math.round(v), p.jaLancado)).sort((a, b) => a - b);
  return { min, max, media: Math.round((min + max) / 2) };
}

/** Antes deste dia o dia a dia ainda não tem ritmo: ele começa devagar no mês e a projeção só dele errou para menos (de 12% a 43%). */
export const DIA_SEPARAR = 10;

type Parte = { gastoAteODia: number; depoisDoDia: number[]; jaLancado: number };

/**
 * O mês = contas fixas (recorrentes, contas à mão, parcelas, resto da fatura manual: já lançadas + as que ainda vêm) + o dia a dia no ritmo. Projetar o mês
 * inteiro multiplica as fixas já pagas como se fossem cair de novo (errou para mais até 20% no dia 15). Na primeira semana vale o mês
 * inteiro, com piso nas fixas.
 */
export function projetarMes(p: { dia: number; diasNoMes: number; fixas: number; tudo: Parte; diaADia: Parte }) {
  const comum = { dia: p.dia, diasNoMes: p.diasNoMes };
  const d = p.dia < DIA_SEPARAR ? null : projetar({ ...p.diaADia, ...comum });
  const t = d ? { min: d.min + p.fixas, max: d.max + p.fixas } : projetar({ ...p.tudo, ...comum });
  if (!t) return null;
  const piso = p.fixas + p.diaADia.jaLancado, [min, max] = [Math.max(t.min, piso), Math.max(t.max, piso)];
  return { min, max, media: Math.round((min + max) / 2) };
}

/** Quanto falta para sobrar o que as metas pedem; sem renda conhecida, não se sabe (0). */
export const faltaParaMetas = (gasto: number, renda: number | null, metas: number) =>
  renda === null || metas <= 0 ? 0 : Math.max(0, gasto - (renda - metas));

/** Sem renda e sem orçado não há contra o que comparar. */
export function nivelDo(gasto: number, orcado: number, renda: number | null, metas = 0): Nivel | null {
  if (renda !== null && gasto > renda) return "vermelho";
  if ((orcado > 0 && gasto > orcado) || faltaParaMetas(gasto, renda, metas) > 0) return "amarelo";
  return renda !== null || orcado > 0 ? "verde" : null;
}
