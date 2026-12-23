/**
 * Compras a caminho: o que o limite do cartão já conta e os lançamentos ainda não (docs/specs/compras-a-caminho.md). Só no banco cujo adaptador
 * liga a peça `comprasACaminho`. É estimativa refeita a cada leitura: nada vira lançamento, só a resposta sobre o aumento grande é gravada.
 * Parte de cada AUMENTO entre duas fotos do saldo, nunca do nível dele: o resíduo antigo do limite não entra.
 */
import { comprasACaminho, nomeDoBanco } from "./adaptadores.js";
import { db } from "./db.js";
import type { ACaminho, AumentoDoLimite, Parcelada } from "./tipos.js";

/** Aumento maior que isto pode ser compra parcelada, que ocupa o limite inteira: não soma até a resposta. */
export const LIMITE_DA_PERGUNTA = 50_000;
/** Folga sobre o atraso normal do banco. Depois disto não é mais "a caminho": volta para o aviso do que falta (faltas.ts). */
const DIAS_A_CAMINHO = 10;
const DIAS_DE_FOLGA = 3; // entre a data do crédito e a queda do limite, para os dois lados; e entre a da compra e o aumento do mesmo valor
const DIAS_DE_HISTORICO = 60;
export const RUIDO = 100; // o banco arredonda o limite para o real

export const maisDias = (data: string, n: number) => new Date(Date.parse(data) + n * 86_400_000).toISOString().slice(0, 10);

export interface Leitura { data: string; saldo: number }
/** `valor` = o que ela ocupa no limite: na parcelada, o total. */
export interface Chegada { data: string; valor: number; parcelas: number }
export interface Credito { data: string; valor: number; pagamento: boolean }
/** `aumento` = o de quando respondeu. `parceladas` nulo = não é compra; lista = as parceladas que há nele, e o resto é à vista. */
export interface Resposta { data: string; aumento: number; parceladas: Parcelada[] | null }

const distancia = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
export const totalDasParceladas = (ps: Parcelada[]) => ps.reduce((s, p) => s + p.valor * p.parcelas, 0);

/** Os aumentos do limite ainda não explicados por compra que chegou. `leituras` em ordem de data, uma por dia. */
export function aumentosACaminho(leituras: Leitura[], chegadas: Chegada[], creditos: Credito[], respostas: Resposta[], hoje: string): AumentoDoLimite[] {
  if (!leituras.length) return [];
  const intervalos = leituras.slice(1).map((l, i) => {
    const mudou = l.saldo - leituras[i].saldo;
    return { data: l.data, mudou, aumento: mudou, resto: 0, parceladaForaDaLista: false, resposta: null as Resposta | null, pendentes: [] as Parcelada[] };
  });
  // no mesmo dia, o maior primeiro: ele só cabe num lugar, o pequeno cabe no que sobrar
  const emOrdem = <T extends { data: string; valor: number }>(xs: T[]) =>
    xs.filter((x) => x.data >= leituras[0].data).sort((a, b) => a.data.localeCompare(b.data) || b.valor - a.valor);

  // O crédito só explica uma queda ainda sem dono, perto da data dele: o que a queda tem a menos que ele são compras do mesmo intervalo.
  // Nunca se soma a um aumento. A queda pequena demais é de outra coisa. Sem queda, ou se ela veio antes das fotos, o crédito é ignorado:
  // a compra que ele esconder só aparece quando chegar. Queda sem crédito conhecido não abate a compra de outro dia.
  // Os maiores primeiro: um estorno não pode tomar a queda de um pagamento.
  for (const c of creditos.toSorted((a, b) => b.valor - a.valor)) {
    const [alvo] = intervalos.filter((i) => i.aumento < 0 && -i.aumento >= c.valor / 2 && distancia(i.data, c.data) <= DIAS_DE_FOLGA)
      .sort((a, b) => Math.abs(a.aumento + c.valor) - Math.abs(b.aumento + c.valor));
    if (alvo) alvo.aumento += c.valor;
  }
  for (const i of intervalos) {
    i.resto = Math.max(0, i.aumento);
    // a resposta vale para aquele aumento: se ele mudou (nova leitura no mesmo dia), pergunta de novo
    i.resposta = respostas.find((r) => r.data === i.data && Math.abs(r.aumento - i.aumento) <= RUIDO) ?? null;
    i.pendentes = [...(i.resposta?.parceladas ?? [])];
  }

  const ultima = leituras.at(-1)!.data;
  let ateOndeChegou = "";
  for (const c of emOrdem(chegadas)) {
    const parcela = c.valor / c.parcelas;
    const abater = (i: (typeof intervalos)[number], valor: number) => {
      const usa = Math.min(valor, i.resto);
      i.resto -= usa;
      if (usa > 0) ateOndeChegou = c.data;
      return valor - usa;
    };
    // a parcelada que o Paulo listou na resposta: só ela sai (a 1ª parcela leva os centavos da divisão)
    const listada = (p: Parcelada) => p.parcelas === c.parcelas && Math.abs(p.valor - parcela) <= p.parcelas;
    const dela = c.parcelas > 1 ? intervalos.find((i) => distancia(i.data, c.data) <= DIAS_DE_FOLGA && i.pendentes.some(listada)) : undefined;
    if (dela) {
      dela.pendentes.splice(dela.pendentes.findIndex(listada), 1);
      abater(dela, c.valor);
      continue;
    }
    // A compra aparece na leitura do próprio dia ou na seguinte (a leitura é no fim da tarde). Dia sem mudança pode ser foto repetida: segue
    // até o limite mexer. Ela sobe o limite de uma vez: procura um aumento em que caiba inteira. Senão, um do mesmo valor ali perto (limite
    // atrasado, ou compra recriada com data posterior; para trás, só se o dia seguinte já foi lido).
    const depois = intervalos.filter((i) => i.data >= c.data), fim = depois.findIndex((i) => i.data > c.data && i.mudou !== 0);
    const janela = fim < 0 ? depois : depois.slice(0, fim + 1);
    const alvo = janela.find((i) => i.resto > 0 && i.resto >= c.valor - RUIDO) ??
      intervalos.find((i) => i.resto > RUIDO && Math.abs(i.resto - c.valor) <= RUIDO && distancia(i.data, c.data) <= DIAS_DE_FOLGA && (i.data > c.data || ultima > c.data));
    if (alvo) {
      abater(alvo, c.valor);
      if (c.parcelas > 1) alvo.parceladaForaDaLista = true;
      continue;
    }
    // Não cabe em nenhum: abate em pedaços só na janela. O que sobra já estava no limite, e não abate a de outro dia. Se é parcelada, o
    // limite não mostrou o total dela: abate só a parcela, para não esconder as outras.
    let falta = parcela;
    for (const i of janela) falta = abater(i, falta);
  }

  return intervalos.filter((i) => i.resto > RUIDO && i.data > maisDias(hoje, -DIAS_A_CAMINHO)).flatMap((i) => {
    const { data, aumento, resto, pendentes } = i;
    // respondeu à vista e chegou uma parcelada dali: a resposta não descreve o aumento, pergunta de novo
    const r = i.resposta?.parceladas?.length === 0 && i.parceladaForaDaLista ? null : i.resposta;
    const espera = !r && resto > LIMITE_DA_PERGUNTA;
    // O banco manda as compras por dia inteiro e em ordem: se já chegou parte deste aumento e também compra de depois dele, o que sobrou não é
    // compra (tarifa, ajuste). Se não chegou nada dele, pode ser dia fora de ordem: fica. O grande e o respondido também, até o prazo.
    if (!r && !espera && resto < aumento && data < ateOndeChegou) return [];
    const aVista = resto - totalDasParceladas(pendentes), parcelas = pendentes.reduce((s, p) => s + p.valor, 0);
    const respondida = Math.min(resto, (aVista > (pendentes.length ? RUIDO : 0) ? aVista : 0) + parcelas);
    return {
      data, dia: maisDias(data, -1), aumento, valor: resto, espera,
      resposta: r && { compra: r.parceladas !== null, parceladas: r.parceladas ?? [] },
      soma: espera || (r && !r.parceladas) ? 0 : r ? respondida : resto,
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
    // chegou um pagamento no cartão naqueles dias, mesmo com outro valor: vale o que o cartão diz, senão as duas pernas contariam
    const doCartao = [...creditos];
    for (const p of pagos)
      if (!doCartao.some((x) => (x.pagamento || Math.abs(x.valor - p.valor) <= RUIDO) && distancia(x.data, p.data) <= DIAS_A_CAMINHO)) creditos.push({ ...p, pagamento: true });
    const respostas = (db.prepare("SELECT data, aumento_centavos AS aumento, parceladas FROM respostas_aumento WHERE conta_id = ?").all(c.id) as { data: string; aumento: number; parceladas: string | null }[])
      .map((r) => ({ ...r, parceladas: r.parceladas === null ? null : (JSON.parse(r.parceladas) as Parcelada[]) }));
    return { ...cartao, aumentos: aumentosACaminho(leituras, chegadas, creditos, respostas, hoje) };
  });
}
