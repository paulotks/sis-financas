/**
 * Compras a caminho: o que o limite do cartão já conta e os lançamentos ainda não (docs/specs/compras-a-caminho.md). Só no banco cujo adaptador
 * liga a peça `comprasACaminho`. É estimativa refeita a cada leitura: nada vira lançamento, só a resposta sobre o aumento grande é gravada.
 * Parte de cada AUMENTO entre duas fotos do saldo, nunca do nível dele: o resíduo antigo do limite não entra.
 */
import { comprasACaminho, nomeDoBanco } from "./adaptadores.js";
import { db } from "./db.js";
import type { ACaminho, AumentoDoLimite } from "./tipos.js";

/** Aumento maior que isto pode ser compra parcelada, que ocupa o limite inteira: não soma até a resposta. */
export const LIMITE_DA_PERGUNTA = 50_000;
/** No histórico a compra chegou em até 6 dias. Depois disto não é mais "a caminho": volta para o aviso do que falta (faltas.ts). */
const DIAS_A_CAMINHO = 10;
const DIAS_ATE_LIBERAR = 3; // entre o crédito (pagamento, estorno) e a queda do limite
const DIAS_DE_HISTORICO = 60;
const RUIDO = 100; // o banco arredonda o limite para o real

export const maisDias = (data: string, n: number) => new Date(Date.parse(data) + n * 86_400_000).toISOString().slice(0, 10);

export interface Leitura { data: string; saldo: number }
/** `valor` = o que ela ocupa no limite: na parcelada, o total. */
export interface Chegada { data: string; valor: number; parcelas: number }
export interface Credito { data: string; valor: number; pagamento: boolean }
/** `parcelas`: 0 = não é compra, 1 = à vista, N = parcelada. `valor` = o aumento quando respondeu. */
export interface Resposta { data: string; valor: number; parcelas: number }

/** Os aumentos do limite ainda não explicados por compra que chegou. `leituras` em ordem de data, uma por dia. */
export function aumentosACaminho(leituras: Leitura[], chegadas: Chegada[], creditos: Credito[], respostas: Resposta[], hoje: string): AumentoDoLimite[] {
  if (!leituras.length) return [];
  const intervalos = leituras.slice(1).map((l, i) => {
    const mudou = l.saldo - leituras[i].saldo;
    return { data: l.data, mudou, aumento: mudou, resto: 0, veioParcelada: false };
  });
  const porData = <T extends { data: string }>(xs: T[]) => xs.filter((x) => x.data >= leituras[0].data).sort((a, b) => (a.data < b.data ? -1 : 1));

  // O crédito volta só para a queda que ele causou: o que a queda tem a menos que ele são compras do mesmo intervalo. Queda sem crédito
  // conhecido (o pagamento pode chegar dias depois) não abate a compra de outro dia. Estorno sem queda é ignorado; pagamento sem queda, com o
  // dia seguinte já lido, ficou escondido por compras maiores que ele.
  const ultima = leituras.at(-1)!.data;
  for (const c of porData(creditos)) {
    const janela = intervalos.filter((i) => i.data >= c.data && i.data <= maisDias(c.data, DIAS_ATE_LIBERAR));
    const alvo = janela.find((i) => i.aumento < 0) ?? janela.find((i) => i.mudou < 0) ??
      (c.pagamento && ultima > c.data ? janela.find((i) => i.data <= maisDias(c.data, 1) && i.mudou > 0) : undefined);
    if (alvo) alvo.aumento += c.valor;
  }
  for (const i of intervalos) i.resto = Math.max(0, i.aumento);

  // A compra aparece na leitura do próprio dia ou na seguinte (a leitura é no fim da tarde). Dia sem mudança pode ser foto repetida: segue
  // até o limite mexer. O que sobra da compra depois disso já estava no limite antes, e não abate a de outro dia.
  let ateOndeChegou = "";
  for (const c of porData(chegadas)) {
    let falta = c.valor;
    for (const i of intervalos) {
      if (i.data < c.data) continue;
      const usa = Math.min(falta, i.resto);
      i.resto -= usa;
      falta -= usa;
      if (usa > 0 && c.parcelas > 1) i.veioParcelada = true;
      if (falta <= 0 || (i.data > c.data && i.mudou !== 0)) break;
    }
    if (falta < c.valor) ateOndeChegou = c.data;
  }

  return intervalos.filter((i) => i.resto > RUIDO && i.data > maisDias(hoje, -DIAS_A_CAMINHO)).flatMap(({ data, aumento, resto, veioParcelada }) => {
    // a resposta vale para aquele aumento: se ele mudou (nova leitura no mesmo dia) ou a parcelada já chegou, pergunta de novo
    const r = respostas.find((x) => x.data === data && Math.abs(x.valor - aumento) <= RUIDO && !(veioParcelada && x.parcelas > 1));
    const espera = !r && resto > LIMITE_DA_PERGUNTA;
    // O banco manda as compras por dia inteiro e em ordem (conferido no histórico): se já chegou compra de depois deste aumento, o que sobrou
    // dele não é compra (tarifa, ajuste). O grande e o respondido ficam: quem decide é a resposta, até o prazo.
    if (!r && !espera && data < ateOndeChegou) return [];
    return {
      data, dia: maisDias(data, -1), aumento, valor: resto, parcelas: r?.parcelas ?? null, espera,
      soma: espera || r?.parcelas === 0 ? 0 : Math.round(resto / (r?.parcelas ?? 1)),
    };
  });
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
       FROM lancamentos WHERE conta_id = ? AND data >= ? AND valor_centavos < 0 AND COALESCE(parcela, 1) <= 1 AND status IS NOT 'REMOVIDO'`,
    ).all(c.id, de) as unknown as Chegada[];
    const creditos = (db.prepare(
      `SELECT l.data, l.valor_centavos AS valor, cat.nome IS 'Pagamento de fatura' AS pagamento
       FROM lancamentos l LEFT JOIN categorias cat ON cat.id = l.categoria_id
       WHERE l.conta_id = ? AND l.data >= ? AND l.valor_centavos > 0 AND l.status IS NOT 'REMOVIDO'`,
    ).all(c.id, de) as { data: string; valor: number; pagamento: number }[]).map((x) => ({ ...x, pagamento: !!x.pagamento }));
    // o pagamento costuma aparecer antes na conta que pagou: vale se é o total exato de uma fatura deste cartão e a perna dele não chegou
    const pagos = db.prepare(
      `SELECT DISTINCT l.data, -l.valor_centavos AS valor FROM lancamentos l
       JOIN contas ct ON ct.id = l.conta_id AND ct.tipo <> 'CREDIT' JOIN categorias cat ON cat.id = l.categoria_id AND cat.nome = 'Pagamento de fatura'
       JOIN faturas f ON f.conta_id = ? AND f.total_centavos = -l.valor_centavos AND abs(julianday(f.vencimento) - julianday(l.data)) <= 16
       WHERE l.data >= ? AND l.valor_centavos < 0 AND l.status IS NOT 'REMOVIDO'`,
    ).all(c.id, de) as { data: string; valor: number }[];
    for (const p of pagos)
      if (!creditos.some((x) => x.valor === p.valor && Math.abs(Date.parse(x.data) - Date.parse(p.data)) <= 10 * 86_400_000)) creditos.push({ ...p, pagamento: true });
    const respostas = db.prepare("SELECT data, valor_centavos AS valor, parcelas FROM respostas_aumento WHERE conta_id = ?").all(c.id) as unknown as Resposta[];
    return { ...cartao, aumentos: aumentosACaminho(leituras, chegadas, creditos, respostas, hoje) };
  });
}
