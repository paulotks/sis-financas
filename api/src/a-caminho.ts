/**
 * Compras a caminho: o que o limite do cartão já conta e os lançamentos ainda não (docs/specs/compras-a-caminho.md). Só no banco cujo adaptador
 * liga a peça `comprasACaminho`. É estimativa refeita a cada leitura: nada vira lançamento, só a resposta sobre o aumento grande é gravada.
 * Parte de cada AUMENTO entre duas fotos do saldo, nunca do nível dele: o resíduo antigo do limite não entra.
 */
import { comprasACaminho, nomeDoBanco } from "./adaptadores.js";
import { db } from "./db.js";
import type { ACaminho, AumentoDoLimite, Parcelada } from "./tipos.js";

/** Aumento maior que isto pode ser compra parcelada, que ocupa o limite inteira: não soma até a resposta. */
const LIMITE_DA_PERGUNTA = 50_000;
/** Folga sobre o atraso normal do banco. Depois disto não é mais "a caminho": volta para o aviso do que falta (faltas.ts). */
const DIAS_A_CAMINHO = 10;
const DIAS_DE_HISTORICO = 60;
export const RUIDO = 100; // o banco arredonda o limite para o real

export const maisDias = (data: string, n: number) => new Date(Date.parse(data) + n * 86_400_000).toISOString().slice(0, 10);

export interface Leitura { data: string; saldo: number }
/** `valor` = o que ela ocupa no limite: na parcelada, o total. */
export interface Chegada { data: string; valor: number; parcelas: number }
/** `aumento` = o de quando respondeu. `parceladas` nulo = não é compra; lista = as parceladas que há nele, e o resto é à vista. */
export interface Resposta { data: string; aumento: number; parceladas: Parcelada[] | null }

export const totalDasParceladas = (ps: Parcelada[]) => ps.reduce((s, p) => s + p.valor * p.parcelas, 0);

type Aberto = { data: string; desde: string; dia: string; aumento: number; valor: number; r: Resposta | undefined; pendentes: Parcelada[]; antecipado: number; folga: number };
const mesmaParcelada = (p: Parcelada, c: Chegada) => p.parcelas === c.parcelas && Math.abs(p.valor * p.parcelas - c.valor) <= p.parcelas ** 2; // a 1ª leva os centavos da divisão

/**
 * O banco manda as compras por dia inteiro e em ordem: até o dia da última que chegou, está tudo aqui. Só contam os aumentos lidos depois dele.
 * O primeiro ainda pode ter compra que já chegou (o limite leva até o dia seguinte para subir, sem hora certa): desconta todas as feitas desde
 * a leitura anterior. Queda vale zero, e crédito não entra na conta: na dúvida, a estimativa fica menor. `leituras` em ordem, uma por dia.
 * `antecipados` = os que ainda esperam a oficial: já somam como lançamento, então saem do aumento, sem encerrar dia nenhum.
 */
export function aumentosACaminho(leituras: Leitura[], chegadas: Chegada[], respostas: Resposta[], hoje: string, antecipados: Chegada[] = []): AumentoDoLimite[] {
  const ultimaCompra = chegadas.reduce((d, c) => (c.data > d ? c.data : d), "");
  const mudancas = leituras.filter((l, i) => l.saldo !== leituras[i - 1]?.saldo); // saldo igual pode ser leitura repetida (banco parado)
  const abertos = mudancas.flatMap(({ data, saldo }, i): Aberto[] => {
    if (!i || data <= ultimaCompra || data <= maisDias(hoje, -DIAS_A_CAMINHO)) return [];
    const aumento = saldo - mudancas[i - 1].saldo;
    const jaChegaram = chegadas.filter((c) => c.data >= mudancas[i - 1].data); // vazio, menos no primeiro
    const valor = aumento - jaChegaram.reduce((s, c) => s + c.valor, 0);
    if (valor <= RUIDO) return [];
    // o "não é compra" vale para o dia; a lista, só enquanto o aumento for o que foi respondido
    const r = respostas.find((x) => x.data === data && (!x.parceladas || Math.abs(x.aumento - aumento) <= RUIDO));
    const pendentes = [...(r?.parceladas ?? [])];
    for (const c of jaChegaram) {
      const j = pendentes.findIndex((p) => mesmaParcelada(p, c));
      if (j >= 0) pendentes.splice(j, 1);
    }
    return [{ data, desde: mudancas[i - 1].data, dia: maisDias(data, -1), aumento, valor, r, pendentes, antecipado: 0, folga: RUIDO }];
  });
  const incertos = descontarAntecipados(abertos, mudancas, antecipados);
  return abertos.flatMap(({ data, desde, dia, aumento, valor: antes, r, pendentes, antecipado, folga }) => {
    const valor = antes - antecipado;
    if (valor <= folga) return [];
    const aVista = valor - totalDasParceladas(pendentes);
    const espera = !r && (valor > LIMITE_DA_PERGUNTA || (antes > LIMITE_DA_PERGUNTA && incertos.has(data)));
    const noMes = Math.min(valor, (aVista > RUIDO ? aVista : 0) + pendentes.reduce((s, p) => s + p.valor, 0));
    return {
      data, desde, dia, aumento, antecipado, valor, espera,
      resposta: r ? { compra: r.parceladas !== null, parceladas: r.parceladas ?? [] } : null,
      soma: espera || (r && !r.parceladas) ? 0 : noMes,
    };
  });
}

/**
 * Tira dos aumentos o que os antecipados ocupam no limite (preenche `antecipado`). A compra do dia d está numa leitura do dia d até a primeira
 * do dia seguinte em diante, e não se sabe em qual. Distribui para explicar o máximo (fluxo máximo por caminhos de aumento), enchendo primeiro o
 * que já soma no mês, depois o que espera resposta, por fim as parceladas da resposta e o "não é compra": em qualquer distribuição real sobraria
 * tanto quanto ou mais. Devolve as leituras descontadas por compra que pode nem ter subido o limite ainda.
 */
function descontarAntecipados(abertos: Aberto[], mudancas: Leitura[], antecipados: Chegada[]): Set<string> {
  let itens = antecipados.map((a) => {
    const ate = mudancas.find((l) => l.data > a.data)?.data ?? null;
    return { ...a, sobra: a.valor, incerto: ate === null, em: abertos.filter((x) => x.data >= a.data && (ate === null || x.data <= ate)) };
  }).filter((a) => a.em.length);
  for (const a of itens) if (a.parcelas > 1) for (const x of a.em) x.folga += a.parcelas; // o print pode mostrar a parcela sem os centavos que a 1ª leva
  // a parcelada que já estava na resposta: só se o resto do aumento não a comporta (senão a lista fala de outra igual)
  itens = itens.filter((a) => {
    const x = a.parcelas < 2 ? undefined : a.em.find((e) => e.pendentes.some((p) => mesmaParcelada(p, a)) && e.valor - e.antecipado - totalDasParceladas(e.pendentes) < a.valor - RUIDO);
    if (!x) return true;
    x.pendentes.splice(x.pendentes.findIndex((p) => mesmaParcelada(p, a)), 1);
    x.antecipado += Math.min(a.valor, x.valor - x.antecipado);
    return false;
  });
  const destinos = abertos.flatMap((x) => {
    const resta = x.valor - x.antecipado, aVista = Math.max(0, resta - totalDasParceladas(x.pendentes));
    if (x.r) return x.r.parceladas ? [{ x, cabe: aVista, ordem: 0 }, { x, cabe: resta - aVista, ordem: 2 }] : [{ x, cabe: resta, ordem: 2 }];
    return [{ x, cabe: resta, ordem: x.valor > LIMITE_DA_PERGUNTA ? 1 : 0 }];
  }).sort((a, b) => a.ordem - b.ordem);
  const fluxo = itens.map(() => destinos.map(() => 0));
  /** Traz até `quanto` para o destino `t`: do que sobra em cada item ou trocando com outro destino, que se recompõe. */
  const encher = (t: number, quanto: number, serve: (i: number, t: number) => boolean, vistos: Set<number>): number => {
    vistos.add(t);
    let veio = 0;
    itens.forEach((a, i) => {
      if (!serve(i, t)) return;
      const direto = Math.min(a.sobra, quanto - veio);
      a.sobra -= direto; fluxo[i][t] += direto; veio += direto;
    });
    itens.forEach((_, i) => {
      if (!serve(i, t)) return;
      destinos.forEach((_, d) => {
        if (vistos.has(d) || !fluxo[i][d] || veio === quanto) return;
        const troca = encher(d, Math.min(fluxo[i][d], quanto - veio), serve, vistos);
        fluxo[i][d] -= troca; fluxo[i][t] += troca; veio += troca;
      });
    });
    return veio;
  };
  // primeiro só onde a compra cabe inteira; depois em qualquer leitura possível (um pagamento no mesmo dia encolhe o aumento)
  const possivel = (i: number, t: number) => itens[i].em.includes(destinos[t].x);
  for (const serve of [(i: number, t: number) => possivel(i, t) && destinos[t].x.aumento >= itens[i].valor - RUIDO, possivel])
    destinos.forEach((d, t) => {
      for (let veio = -1; veio && d.cabe > 0; d.cabe -= veio) veio = encher(t, d.cabe, serve, new Set());
    });
  destinos.forEach((d, t) => (d.x.antecipado += fluxo.reduce((s, f) => s + f[t], 0)));
  return new Set(destinos.flatMap((d, t) => (itens.some((a, i) => a.incerto && fluxo[i][t]) ? [d.x.data] : [])));
}

/**
 * Por cartão com a peça. `aumentos` nulo = não dá para saber: saldo que não é da última sincronização, erro nela, ou banco parado (o mesmo
 * limite de 2 dias de ultimoDiaComDado). Lançamento ignorado conta como chegado: continua no limite.
 */
export function comprasACaminhoDosCartoes(hoje: string): (ACaminho & { pessoa: string; oculta: number })[] {
  const cartoes = (db.prepare(
    `SELECT ct.id, ct.apelido, ct.pessoa, ct.oculta, cx.banco,
       (ct.saldo_centavos IS NOT NULL AND cx.erro IS NULL AND cx.status IS 'UPDATED' AND cx.status_execucao IS 'SUCCESS'
         AND date(cx.atualizado_pluggy, 'localtime') >= date(?, '-2 days')
         AND ct.atualizado_em >= (SELECT MAX(inicio) FROM sincronizacoes WHERE item_id = ct.item_id AND fim IS NOT NULL)) AS em_dia
     FROM contas ct JOIN conexoes cx ON cx.item_id = ct.item_id WHERE ct.tipo = 'CREDIT'`,
  ).all(hoje) as { id: string; apelido: string | null; pessoa: string; oculta: number; banco: string | null; em_dia: number | null }[]).filter((c) => comprasACaminho(c.banco));
  const de = maisDias(hoje, -DIAS_DE_HISTORICO);
  return cartoes.map((c) => {
    const cartao = { conta_id: c.id, nome: c.apelido ?? nomeDoBanco(c.banco) ?? "Cartão", pessoa: c.pessoa, oculta: c.oculta };
    if (!c.em_dia) return { ...cartao, aumentos: null };
    const leituras = db.prepare("SELECT data, saldo_centavos AS saldo FROM saldos_diarios WHERE origem = 'conta' AND ref_id = ? AND data BETWEEN ? AND ? ORDER BY data")
      .all(c.id, de, hoje) as unknown as Leitura[];
    // da parcelada só a 1ª ocupa limite novo, e com o total; as outras já estavam nele
    const chegadas = db.prepare(
      `SELECT data, -valor_centavos * MAX(COALESCE(total_parcelas, 1), 1) AS valor, MAX(COALESCE(total_parcelas, 1), 1) AS parcelas
       FROM lancamentos WHERE conta_id = ? AND data BETWEEN ? AND ? AND valor_centavos < 0 AND COALESCE(parcela, 1) <= 1 AND status IS NOT 'REMOVIDO'
         AND id NOT IN (SELECT id FROM antecipados)`,
    ).all(c.id, de, hoje) as unknown as Chegada[];
    const antecipados = db.prepare(
      `SELECT l.data, -l.valor_centavos * COALESCE(l.total_parcelas, 1) AS valor, COALESCE(l.total_parcelas, 1) AS parcelas
       FROM antecipados an JOIN lancamentos l ON l.id = an.id WHERE l.conta_id = ? AND an.oficial_id IS NULL ORDER BY l.data`,
    ).all(c.id) as unknown as Chegada[];
    const respostas = (db.prepare("SELECT data, aumento_centavos AS aumento, parceladas FROM respostas_aumento WHERE conta_id = ?").all(c.id) as { data: string; aumento: number; parceladas: string | null }[])
      .map((r) => ({ ...r, parceladas: r.parceladas === null ? null : (JSON.parse(r.parceladas) as Parcelada[]) }));
    return { ...cartao, aumentos: aumentosACaminho(leituras, chegadas, respostas, hoje, antecipados) };
  });
}
