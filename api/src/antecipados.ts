/**
 * Lançamentos antecipados (docs/specs/antecipados.md): a compra lançada antes de o banco mandar. A linha dela em `lancamentos` tem id
 * "antecipado-<uuid>" e soma como qualquer outra; quando a oficial chega, sai da soma (status REMOVIDO) e a oficial herda o que foi editado
 * à mão. Aqui ficam o casamento (função pura) e quem o grava; quem chama abre a transação e reaplica as regras.
 */
import { aceitaAntecipado, compraEm } from "./adaptadores.js";
import { db } from "./db.js";
import { chaveDe } from "./recorrentes.js";

export const MINUTOS_CERTOS = 5; // print e banco batem no minuto; a folga é do arredondamento
const DIFERENCA_COM_NOME = 0.2, DIFERENCA_SEM_NOME = 0.05; // valor corrigido (gorjeta, câmbio) ou lido errado, com e sem o nome da loja
export const DIAS_PARECIDOS = 2; // dia lido errado, sem hora
export const DIAS_ATRASADO = 15;

export interface Compra {
  id: string;
  data: string;
  hora: string | null; // HH:MM; nulo = não se sabe
  valor: number; // centavos da parcela, positivo
  parcelas: number;
  final: string | null;
  nome: string;
  classe: string; // compras de mesma classe são trocáveis: tanto faz qual casa com qual
}
/** Só o que se lê do print ou do banco. */
type Lida = Omit<Compra, "id" | "classe">;
export interface Par { antecipado: string; oficial: string; duvida: boolean }

/** As que dizem a loja. O nome do cartão vem em 40 posições: 25 da loja, a cidade e o país; "PAG*" vem em quase todos. */
const palavras = (nome: string) => new Set(chaveDe(nome.replace(/^(.{25}).{12}[A-Z]{3}$/, "$1")).split(" ").filter((p) => p.length >= 3 && p !== "pag"));
const emComum = (a: string, b: string) => { const p = palavras(b); return [...palavras(a)].filter((x) => p.has(x)).length; };
const minutosEntre = (a: Lida, b: Lida) => Math.abs(Date.parse(`${a.data}T${a.hora}Z`) - Date.parse(`${b.data}T${b.hora}Z`)) / 60_000;
const diasEntre = (a: Lida, b: Lida) => Math.abs(Date.parse(a.data) - Date.parse(b.data)) / 86_400_000;

/**
 * O quanto as duas podem ser a mesma compra, do melhor para o pior (menor vence); `duvida` = não basta para juntar sozinho. Nulo = não são.
 * A faixa da dúvida foi medida na história (ver a spec): alargar faz perguntar por compras que não têm nada a ver.
 */
function relacao(a: Lida, o: Lida) {
  const minutos = a.hora && o.hora ? minutosEntre(a, o) : null, dias = diasEntre(a, o), diferenca = Math.abs(a.valor - o.valor), nomes = emComum(a.nome, o.nome);
  const ordem = (nivel: number, distancia: number) => ({ duvida: nivel > 0, ordem: [nivel, distancia, a.final && o.final ? 0 : 1, diferenca, -nomes] });
  const mesmasParcelas = a.parcelas === o.parcelas, perto = (parte: number) => diferenca <= o.valor * parte;
  // a 1ª parcela leva os centavos da divisão, e o print pode mostrar o valor das outras
  const mesmoValor = mesmasParcelas && diferenca <= (a.parcelas > 1 ? a.parcelas : 0);
  // um dígito do final lido errado: só com tudo o mais igual
  if (a.final && o.final && a.final !== o.final) return mesmoValor && (minutos !== null ? minutos <= 1 : dias === 0 && nomes > 0) ? ordem(4, minutos ?? 0) : null;
  if (mesmoValor) {
    if (minutos !== null && minutos <= MINUTOS_CERTOS) return ordem(0, minutos <= 1 ? 0 : minutos);
    if (minutos === null && dias === 0) return ordem(0, MINUTOS_CERTOS + 1);
    // no dia vizinho com as duas horas, só com a mesma hora (dia lido errado): a mesma loja todo dia não é
    if (dias === 0 || (dias === 1 && (minutos === null || Math.abs(minutos - 1440) <= MINUTOS_CERTOS))) return ordem(1, minutos ?? 1440);
    return minutos === null && nomes > 0 && dias <= DIAS_PARECIDOS ? ordem(1, dias * 1440) : null;
  }
  if (minutos !== null && minutos <= 1 && (nomes > 0 || perto(DIFERENCA_COM_NOME))) return ordem(2, minutos);
  if (minutos === null ? dias > 0 : minutos > MINUTOS_CERTOS) return null;
  if (nomes > 0 && (mesmasParcelas ? perto(DIFERENCA_COM_NOME) : diferenca === 0)) return ordem(3, diferenca);
  return minutos === null && mesmasParcelas && perto(DIFERENCA_SEM_NOME) ? ordem(4, diferenca) : null;
}
const comparar = (x: number[], y: number[]) => { const i = x.findIndex((v, k) => v !== y[k]); return i < 0 ? 0 : x[i] - y[i]; };

/**
 * Um para um, do par mais certo ao menos. Empate entre compras que não são trocáveis vira dúvida: juntar uma delas em silêncio poderia dar a
 * categoria à errada. O par em dúvida também ocupa a oficial: é ele que tira o antecipado da soma.
 */
export function casarAntecipados(antecipados: Compra[], oficiais: Compra[], separados: ReadonlySet<string> = new Set()): Par[] {
  const pares = antecipados.flatMap((a) => oficiais.flatMap((o) => {
    const r = separados.has(`${a.id}|${o.id}`) ? null : relacao(a, o);
    return r ? [{ a, o, ...r }] : [];
  })).sort((x, y) => comparar(x.ordem, y.ordem) || x.a.id.localeCompare(y.a.id) || x.o.id.localeCompare(y.o.id));
  const usados = new Set<string>(), livre = (p: (typeof pares)[number]) => !usados.has(p.a.id) && !usados.has(p.o.id);
  const saida: Par[] = [], classes = (cs: Compra[]) => new Set(cs.map((c) => c.classe)).size;
  // o empate se mede antes de escolher: depois da primeira escolha, a segunda pareceria não ter alternativa
  const empatadas = new Set<object>();
  for (const p of pares) {
    if (!livre(p)) continue;
    const iguais = pares.filter((q) => livre(q) && comparar(q.ordem, p.ordem) === 0);
    const antes = iguais.filter((q) => q.o === p.o).map((q) => q.a), oficiaisDele = iguais.filter((q) => q.a === p.a).map((q) => q.o);
    if (classes(antes) > 1 || (classes(oficiaisDele) > 1 && oficiaisDele.length > antes.length)) for (const q of iguais) if (q.a === p.a || q.o === p.o) (empatadas.add(q.a), empatadas.add(q.o));
    usados.add(p.a.id).add(p.o.id);
    saida.push({ antecipado: p.a.id, oficial: p.o.id, duvida: p.duvida || empatadas.has(p.a) || empatadas.has(p.o) });
  }
  return saida;
}

// ---------------- na base ----------------

interface Editavel { categoria_id: number | null; categoria_manual: number; descricao: string | null; notas: string | null; tags: string; ignorado: number; descricao_do_banco: string | null; descricao_editada: number }
const editavel = (id: string) => db.prepare(
  `SELECT categoria_id, categoria_manual, descricao, notas, tags, ignorado, COALESCE(json_extract(bruto, '$.description'), descricao_original) AS descricao_do_banco,
     COALESCE(descricao,'') NOT IN (COALESCE(descricao_original,''), COALESCE(json_extract(bruto,'$.description'),'')) AS descricao_editada
   FROM lancamentos WHERE id = ?`,
).get(id) as unknown as Editavel;

/** Cada campo que a oficial pode herdar: quando foi editado, e como pôr e tirar. */
const CAMPOS: Record<string, { editado: (l: Editavel) => boolean; igual: (a: Editavel, o: Editavel) => boolean; por: (l: Editavel) => [string, ...(string | number | null)[]]; tirar: (l: Editavel) => [string, ...(string | number | null)[]] }> = {
  categoria: { editado: (l) => !!l.categoria_manual, igual: (a, o) => !!o.categoria_manual && a.categoria_id === o.categoria_id,
    por: (l) => ["categoria_id = ?, categoria_manual = 1, regra_id = NULL", l.categoria_id], tirar: () => ["categoria_id = NULL, categoria_manual = 0, regra_id = NULL"] },
  descricao: { editado: (l) => !!l.descricao_editada, igual: (a, o) => a.descricao === o.descricao, por: (l) => ["descricao = ?", l.descricao], tirar: (l) => ["descricao = ?", l.descricao_do_banco] },
  notas: { editado: (l) => !!l.notas, igual: (a, o) => a.notas === o.notas, por: (l) => ["notas = ?", l.notas], tirar: () => ["notas = NULL"] },
  tags: { editado: (l) => l.tags !== "[]", igual: (a, o) => a.tags === o.tags, por: (l) => ["tags = ?", l.tags], tirar: () => ["tags = '[]'"] },
  ignorado: { editado: (l) => !!l.ignorado, igual: (a, o) => a.ignorado === o.ignorado, por: () => ["ignorado = 1"], tirar: () => ["ignorado = 0"] },
};
const gravar = (id: string, [sets, ...vals]: [string, ...(string | number | null)[]]) => void db.prepare(`UPDATE lancamentos SET ${sets} WHERE id = ?`).run(...vals, id);

/** Par firme: a oficial herda o que foi editado à mão, menos o que já foi editado nela. */
export function juntar(antecipado: string, oficial: string) {
  const a = editavel(antecipado), o = editavel(oficial);
  const herdou = Object.entries(CAMPOS).filter(([, c]) => c.editado(a) && !c.editado(o));
  for (const [, c] of herdou) gravar(oficial, c.por(a));
  db.prepare("UPDATE antecipados SET oficial_id = NULL, conferir = 0 WHERE oficial_id = ? AND conferir = 1").run(oficial); // palpite de outro: refeito a seguir
  db.prepare("UPDATE antecipados SET oficial_id = ?, conferir = 0, herdou = ? WHERE id = ?").run(oficial, JSON.stringify(herdou.map(([nome]) => nome)), antecipado);
}

/** Tira da oficial o que ela herdou, menos o que foi mudado depois. */
function devolver(antecipado: string) {
  const { oficial_id, herdou } = db.prepare("SELECT oficial_id, herdou FROM antecipados WHERE id = ?").get(antecipado) as { oficial_id: string; herdou: string };
  const a = editavel(antecipado), o = editavel(oficial_id);
  for (const nome of JSON.parse(herdou) as string[]) if (CAMPOS[nome].igual(a, o)) gravar(oficial_id, CAMPOS[nome].tirar(o));
  return oficial_id;
}

/** "Não é esta": devolve à oficial o que ela herdou (menos o que foi mudado depois) e o par não se forma mais. */
export function separar(antecipado: string) {
  const { sumiu } = db.prepare("SELECT conferir = 2 AS sumiu FROM antecipados WHERE id = ?").get(antecipado) as { sumiu: number };
  const oficial_id = devolver(antecipado);
  // a que sumiu do banco era a dele: "continua valendo" só o solta, e se ela voltar, juntam
  if (!sumiu) db.prepare("INSERT OR IGNORE INTO antecipados_separados (antecipado_id, oficial_id) VALUES (?, ?)").run(antecipado, oficial_id);
  db.prepare("UPDATE antecipados SET oficial_id = NULL, conferir = 0, herdou = '[]' WHERE id = ?").run(antecipado);
}

/** A Pluggy recriou `antiga` com outro id: o par e o "não é esta" passam para a substituta. */
export function trocarOficial(antiga: string, nova: string) {
  db.prepare("UPDATE antecipados SET oficial_id = NULL, conferir = 0 WHERE oficial_id = ? AND conferir = 1").run(nova);
  db.prepare("UPDATE antecipados SET oficial_id = ? WHERE oficial_id = ?").run(nova, antiga);
  const sumida = db.prepare("SELECT id FROM antecipados WHERE oficial_id = ? AND conferir = 2").get(nova) as { id: string } | undefined;
  if (sumida) juntar(sumida.id, nova);
  db.prepare("UPDATE OR IGNORE antecipados_separados SET oficial_id = ? WHERE oficial_id = ?").run(nova, antiga);
}

/** Compra do banco que pode ser a de um antecipado: à vista ou 1ª parcela (o banco manda todas juntas), sem par firme. */
export const LIVRE = `l.valor_centavos < 0 AND COALESCE(l.parcela, 1) <= 1 AND l.status IS NOT 'REMOVIDO'
  AND NOT EXISTS (SELECT 1 FROM antecipados WHERE id = l.id OR (oficial_id = l.id AND conferir = 0))`;

/**
 * Das compras do banco `ids`, as que são `antiga` recriada com outro id: o mesmo instante, até os segundos. Compra igual na mesma loja a qualquer
 * outra hora pode ser nova (cancelou e comprou de novo). Sem a hora, ou se outro antecipado do mesmo minuto também a espera, não dá para saber: nenhuma.
 */
export function recriadas(antiga: string, ids: string[]): string[] {
  const { utc, banco } = db.prepare(
    "SELECT json_extract(l.bruto, '$.creditCardMetadata.transactionDateTime') AS utc, cx.banco FROM lancamentos l JOIN contas ct ON ct.id = l.conta_id JOIN conexoes cx ON cx.item_id = ct.item_id WHERE l.id = ?",
  ).get(antiga) as { utc: string | null; banco: string | null };
  const quando = compraEm(utc, banco);
  if (!quando || quando.length === 10) return [];
  const novas = db.prepare(
    `SELECT l.id, (SELECT COUNT(*) FROM antecipados an JOIN lancamentos a ON a.id = an.id
         WHERE a.conta_id = l.conta_id AND (an.oficial_id IS NULL OR an.conferir = 1) AND abs(a.valor_centavos - l.valor_centavos) <= COALESCE(l.total_parcelas, 0)
           AND abs(julianday(a.data || ' ' || an.hora) - julianday(?)) * 1440 < 1.5
           AND an.id NOT IN (SELECT antecipado_id FROM antecipados_separados WHERE oficial_id = ?)) AS esperam
     FROM lancamentos l WHERE l.id IN (SELECT value FROM json_each(?)) AND ${LIVRE}
       AND substr(json_extract(l.bruto, '$.creditCardMetadata.transactionDateTime'), 1, 19) = substr(?, 1, 19)`,
  ).all(quando, antiga, JSON.stringify(ids), utc) as { id: string; esperam: number }[];
  return novas.filter((n) => n.esperam < novas.length).map((n) => n.id);
}

/**
 * Refaz os pares da conta: desfaz todo palpite e casa de novo. O par, firme ou não, cuja oficial sumiu do banco (compra cancelada?) fica em dúvida, sem
 * somar (`conferir` = 2), até ela voltar, ser recriada (`recriadas`) ou o Paulo decidir. Chamado na transação da sincronização e em toda gravação de
 * antecipado; repetir não muda nada.
 */
export function conciliar(contaId: string) {
  const { banco } = db.prepare("SELECT cx.banco FROM contas ct LEFT JOIN conexoes cx ON cx.item_id = ct.item_id WHERE ct.id = ?").get(contaId) as { banco: string | null };
  const meus = (conferir: number) => db.prepare(
    `SELECT an.id, an.oficial_id, o.status IS 'REMOVIDO' AS removida FROM antecipados an JOIN lancamentos l ON l.id = an.id JOIN lancamentos o ON o.id = an.oficial_id
     WHERE l.conta_id = ? AND an.conferir = ?`,
  ).all(contaId, conferir) as { id: string; oficial_id: string; removida: number }[];
  if (!db.prepare("SELECT 1 FROM antecipados WHERE id IN (SELECT id FROM lancamentos WHERE conta_id = ?)").get(contaId)) return;
  for (const a of meus(2)) if (!a.removida) juntar(a.id, a.oficial_id); // voltou
  // sem devolver o que ela herdou, a que vier no lugar o traria como se fosse edição própria
  for (const a of meus(0)) if (a.removida) (devolver(a.id), db.prepare("UPDATE antecipados SET conferir = 2, herdou = '[]' WHERE id = ?").run(a.id));
  // o palpite se refaz; mas se a compra dele saiu do banco, pode ter sido a dele cancelada: também não volta a somar calado
  for (const a of meus(1)) db.prepare(`UPDATE antecipados SET ${a.removida ? "conferir = 2" : "oficial_id = NULL, conferir = 0"} WHERE id = ?`).run(a.id);
  const esperando = (db.prepare(
    `SELECT l.id, l.data, an.hora, -l.valor_centavos AS valor, COALESCE(l.total_parcelas, 1) AS parcelas, an.cartao_final AS final, l.descricao_original AS nome,
       json_array(l.descricao, l.categoria_id, l.categoria_manual, l.notas, l.tags, l.ignorado) AS classe
     FROM antecipados an JOIN lancamentos l ON l.id = an.id WHERE l.conta_id = ? AND an.oficial_id IS NULL ORDER BY l.data`,
  ).all(contaId) as unknown as Compra[]);
  if (esperando.length && aceitaAntecipado(banco)) {
    const oficiais = (db.prepare(
      `SELECT l.id, l.data, -l.valor_centavos AS valor, MAX(COALESCE(l.total_parcelas, 1), 1) AS parcelas, COALESCE(l.descricao_original, '') AS nome, COALESCE(l.descricao_original, '') AS classe,
         json_extract(l.bruto, '$.creditCardMetadata.cardNumber') AS final,
         COALESCE(json_extract(l.bruto, '$.creditCardMetadata.transactionDateTime'), json_extract(l.bruto, '$.creditCardMetadata.purchaseDate')) AS utc
       FROM lancamentos l WHERE l.conta_id = ? AND l.data BETWEEN date(?, '-${DIAS_PARECIDOS} days') AND date(?, '+${DIAS_PARECIDOS} days') AND ${LIVRE}`,
    ).all(contaId, esperando[0].data, esperando.at(-1)!.data) as unknown as (Omit<Compra, "hora"> & { utc: string | null })[])
      .map(({ utc, ...o }): Compra => {
        const [data, hora] = (compraEm(utc, banco) ?? "").split(" ");
        // paga pela carteira digital, o banco manda um texto no lugar do final
        return { ...o, final: /^\d{4}$/.test(o.final ?? "") ? o.final : null, data: hora ? data : o.data, hora: hora ?? null };
      });
    const separados = new Set((db.prepare("SELECT antecipado_id || '|' || oficial_id AS par FROM antecipados_separados").all() as { par: string }[]).map((s) => s.par));
    // "não é esta" cuja compra sumiu do banco: a que casa agora pode ser ela de volta, e só o Paulo sabe
    const separadaSumiu = db.prepare("SELECT 1 FROM antecipados_separados s JOIN lancamentos o ON o.id = s.oficial_id WHERE s.antecipado_id = ? AND o.status = 'REMOVIDO'");
    for (const p of casarAntecipados(esperando, oficiais, separados)) {
      if (p.duvida || separadaSumiu.get(p.antecipado)) db.prepare("UPDATE antecipados SET oficial_id = ?, conferir = 1 WHERE id = ?").run(p.oficial, p.antecipado);
      else juntar(p.antecipado, p.oficial);
    }
  }
  // com par, firme ou em dúvida, a oficial já soma: o antecipado não
  db.prepare(
    `UPDATE lancamentos SET status = CASE WHEN (SELECT oficial_id FROM antecipados WHERE id = lancamentos.id) IS NULL THEN 'POSTED' ELSE 'REMOVIDO' END
     WHERE conta_id = ? AND id IN (SELECT id FROM antecipados)`,
  ).run(contaId);
}

/**
 * Compara o print com o que já está lançado. `existentes` traz cada antecipado como veio do print e, depois, como está hoje (o mesmo id): a edição
 * não pode fazer o print parecer novo.
 * `iguais` = mesmo dia, valor e parcelas, e a mesma hora ou, sem ela num dos lados, o mesmo nome. Um para um: a segunda compra igual é outra
 * compra. `parecidas` = todas as que podem ser uma leitura diferente da mesma, da mais próxima à menos. Nada disso se grava, a não ser que `outra`
 * traga os ids de todas: o Paulo viu cada uma e disse que é outra compra (`confirmadas`). Faltou uma, voltam todas. A gravada guarda esse `outra`, e
 * é por ele que a chamada confirmada, se repetida, se reconhece. Por posição.
 */
export function jaLancadas(novas: (Lida & { outra?: string[] })[], existentes: (Lida & { id: string; outra?: string[] })[]) {
  let livres = existentes;
  type Nova = (typeof novas)[number]; type Existente = (typeof existentes)[number];
  const iguais: (string | null)[] = novas.map(() => null), mesmoNome = (n: Lida, e: Lida) => chaveDe(n.nome) === chaveDe(e.nome);
  const mesma = (n: Lida, e: Lida, porHora: boolean) =>
    n.data === e.data && n.valor === e.valor && n.parcelas === e.parcelas && (!n.final || !e.final || n.final === e.final) &&
    (porHora ? n.hora !== null && n.hora === e.hora : (n.hora === null || e.hora === null) && mesmoNome(n, e));
  const repetida = (n: Lida, e: Lida) => mesma(n, e, true) || mesma(n, e, false), ids = (x?: string[]) => [...new Set(x)].sort().join("|");
  const jaConfirmada = (n: Nova, e: Existente) => !!n.outra?.length && ids(n.outra) === ids(e.outra) && repetida(n, e);
  // primeiro a já confirmada e as que ele viu; depois mesma hora e mesmo nome, para duas no mesmo minuto não trocarem de lugar
  const passos = [jaConfirmada, (n: Nova, e: Existente) => !!n.outra?.includes(e.id) && repetida(n, e),
    (n: Nova, e: Existente) => mesma(n, e, true) && mesmoNome(n, e), (n: Nova, e: Existente) => mesma(n, e, true), (n: Nova, e: Existente) => mesma(n, e, false)];
  const repetiu = new Set<number>(); // a chamada confirmada, de novo
  for (const serve of passos)
    novas.forEach((n, i) => {
      const e = iguais[i] ? undefined : livres.find((x) => serve(n, x));
      if (e) (iguais[i] = e.id, livres = livres.filter((x) => x.id !== e.id), serve === jaConfirmada && repetiu.add(i));
    });
  /** As que podem ser a mesma, pela versão mais próxima de cada uma. O print do mesmo app repete a hora: com as duas, só a poucos minutos é releitura. */
  const proximas = (n: Nova, igual: string | null) => {
    const ordem = new Map<string, number[]>(), sobram = new Set(livres);
    for (const e of existentes) {
      const r = (sobram.has(e) || e.id === igual) && !(n.hora && e.hora && minutosEntre(n, e) > MINUTOS_CERTOS) ? relacao(n, e) : null;
      if (r && (!ordem.has(e.id) || comparar(r.ordem, ordem.get(e.id)!) < 0)) ordem.set(e.id, r.ordem);
    }
    return [...ordem].sort((x, y) => comparar(x[1], y[1])).map(([id]) => id);
  };
  const saida = { iguais: [] as (string | null)[], parecidas: [] as string[][], confirmadas: [] as string[][] };
  novas.forEach((n, i) => {
    const igual = repetiu.has(i) || (iguais[i] && !n.outra?.includes(iguais[i])) ? iguais[i] : null;
    const todas = igual ? [] : proximas(n, iguais[i]), viu = todas.every((id) => n.outra?.includes(id));
    saida.iguais.push(igual);
    saida.parecidas.push(viu ? [] : todas);
    saida.confirmadas.push(viu ? todas : []);
  });
  return saida;
}
