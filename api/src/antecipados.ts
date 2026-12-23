/**
 * Lançamentos antecipados (docs/specs/antecipados.md): a compra lançada antes de o banco mandar. A linha dela em `lancamentos` tem id
 * "antecipado-<uuid>" e soma como qualquer outra; quando a oficial chega, sai da soma (status REMOVIDO) e a oficial herda o que foi editado
 * à mão. Aqui ficam o casamento (função pura) e quem o grava; quem chama abre a transação e reaplica as regras.
 */
import { aceitaAntecipado, compraEm } from "./adaptadores.js";
import { db } from "./db.js";
import { chaveDe } from "./recorrentes.js";

export const MINUTOS_CERTOS = 5; // print e banco batem no minuto; a folga é do arredondamento
const DIFERENCA_PARECIDA = 0.1; // valor corrigido (gorjeta, câmbio) com o mesmo nome no mesmo dia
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
export interface Par { antecipado: string; oficial: string; duvida: boolean }

const palavras = (nome: string) => new Set(chaveDe(nome).split(" ").filter((p) => p.length >= 3));
const emComum = (a: string, b: string) => { const p = palavras(b); return [...palavras(a)].filter((x) => p.has(x)).length; };
const minutosEntre = (a: Compra, b: Compra) => Math.abs(Date.parse(`${a.data}T${a.hora}Z`) - Date.parse(`${b.data}T${b.hora}Z`)) / 60_000;
const diasEntre = (a: Compra, b: Compra) => Math.abs(Date.parse(a.data) - Date.parse(b.data)) / 86_400_000;

/** O quanto as duas podem ser a mesma compra, do melhor para o pior (menor vence); `duvida` = não basta para juntar sozinho. Nulo = não são. */
function relacao(a: Compra, o: Compra) {
  if (a.final && o.final && a.final !== o.final) return null;
  const minutos = a.hora && o.hora ? minutosEntre(a, o) : null, dias = diasEntre(a, o), diferenca = Math.abs(a.valor - o.valor), nomes = emComum(a.nome, o.nome);
  const ordem = (nivel: number, distancia: number) => ({ duvida: nivel > 0, ordem: [nivel, distancia, a.final && o.final ? 0 : 1, diferenca, -nomes] });
  // a 1ª parcela leva os centavos da divisão, e o print pode mostrar o valor das outras
  if (a.parcelas === o.parcelas && diferenca <= (a.parcelas > 1 ? a.parcelas : 0)) {
    if (minutos !== null && minutos <= MINUTOS_CERTOS) return ordem(0, minutos <= 1 ? 0 : minutos);
    if (minutos === null && dias === 0) return ordem(0, MINUTOS_CERTOS + 1);
    return dias <= 1 ? ordem(1, minutos ?? 1440) : null;
  }
  if (minutos !== null && minutos <= 1) return ordem(2, minutos);
  return minutos === null && dias === 0 && a.parcelas === o.parcelas && nomes > 0 && diferenca <= o.valor * DIFERENCA_PARECIDA ? ordem(3, diferenca) : null;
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
  const oficial_id = devolver(antecipado);
  db.prepare("INSERT OR IGNORE INTO antecipados_separados (antecipado_id, oficial_id) VALUES (?, ?)").run(antecipado, oficial_id);
  db.prepare("UPDATE antecipados SET oficial_id = NULL, conferir = 0, herdou = '[]' WHERE id = ?").run(antecipado);
}

/** A Pluggy recriou `antiga` com outro id: o par e o "não é esta" passam para a substituta. */
export function trocarOficial(antiga: string, nova: string) {
  db.prepare("UPDATE antecipados SET oficial_id = NULL, conferir = 0 WHERE oficial_id = ? AND conferir = 1").run(nova);
  db.prepare("UPDATE antecipados SET oficial_id = ? WHERE oficial_id = ?").run(nova, antiga);
  db.prepare("UPDATE OR IGNORE antecipados_separados SET oficial_id = ? WHERE oficial_id = ?").run(nova, antiga);
}

/** Compra do banco que pode ser a de um antecipado: à vista ou 1ª parcela (o banco manda todas juntas), sem par firme. */
export const LIVRE = `l.valor_centavos < 0 AND COALESCE(l.parcela, 1) <= 1 AND l.status IS NOT 'REMOVIDO'
  AND NOT EXISTS (SELECT 1 FROM antecipados WHERE id = l.id OR (oficial_id = l.id AND conferir = 0))`;

/**
 * Refaz os pares da conta: solta o firme cuja oficial sumiu e todo palpite, e casa de novo. Chamado na transação da sincronização e em toda
 * gravação de antecipado; repetir não muda nada.
 */
export function conciliar(contaId: string) {
  const { banco } = db.prepare("SELECT cx.banco FROM contas ct LEFT JOIN conexoes cx ON cx.item_id = ct.item_id WHERE ct.id = ?").get(contaId) as { banco: string | null };
  const meus = "id IN (SELECT id FROM lancamentos WHERE conta_id = ?)";
  if (!db.prepare(`SELECT 1 FROM antecipados WHERE ${meus}`).get(contaId)) return;
  // a oficial sumiu do banco: sem devolver, a que vier no lugar dela traria o herdado como se fosse edição própria
  const sumiram = db.prepare(`SELECT id FROM antecipados WHERE ${meus} AND conferir = 0 AND EXISTS (SELECT 1 FROM lancamentos WHERE id = oficial_id AND status = 'REMOVIDO')`);
  for (const { id } of sumiram.all(contaId) as { id: string }[]) devolver(id);
  db.prepare(
    `UPDATE antecipados SET oficial_id = NULL, conferir = 0, herdou = '[]'
     WHERE ${meus} AND (oficial_id IS NULL OR conferir = 1 OR EXISTS (SELECT 1 FROM lancamentos WHERE id = oficial_id AND status = 'REMOVIDO'))`,
  ).run(contaId);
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
       FROM lancamentos l WHERE l.conta_id = ? AND l.data BETWEEN date(?, '-1 day') AND date(?, '+1 day') AND ${LIVRE}`,
    ).all(contaId, esperando[0].data, esperando.at(-1)!.data) as unknown as (Omit<Compra, "hora"> & { utc: string | null })[])
      .map(({ utc, ...o }): Compra => { const [data, hora] = (compraEm(utc, banco) ?? "").split(" "); return { ...o, data: hora ? data : o.data, hora: hora ?? null }; });
    const separados = new Set((db.prepare("SELECT antecipado_id || '|' || oficial_id AS par FROM antecipados_separados").all() as { par: string }[]).map((s) => s.par));
    for (const p of casarAntecipados(esperando, oficiais, separados)) {
      if (p.duvida) db.prepare("UPDATE antecipados SET oficial_id = ?, conferir = 1 WHERE id = ?").run(p.oficial, p.antecipado);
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
 * Quais das novas já estão lançadas (o print repetido, inteiro ou em parte): mesmo dia, valor e parcelas, e a mesma hora ou, sem ela num dos
 * lados, o mesmo nome. Um para um: a segunda compra igual é outra compra. Devolve, por posição, o id da existente ou nulo.
 */
export function jaLancadas(novas: Omit<Compra, "id" | "classe">[], existentes: Omit<Compra, "classe">[]): (string | null)[] {
  const livres = [...existentes], saida: (string | null)[] = novas.map(() => null);
  const mesma = (n: (typeof novas)[number], e: (typeof livres)[number], porHora: boolean) =>
    n.data === e.data && n.valor === e.valor && n.parcelas === e.parcelas && (!n.final || !e.final || n.final === e.final) &&
    (porHora ? n.hora !== null && n.hora === e.hora : (n.hora === null || e.hora === null) && chaveDe(n.nome) === chaveDe(e.nome));
  // primeiro mesma hora e mesmo nome, para duas no mesmo minuto não trocarem de lugar
  for (const serve of [(n: any, e: any) => mesma(n, e, true) && chaveDe(n.nome) === chaveDe(e.nome), (n: any, e: any) => mesma(n, e, true), (n: any, e: any) => mesma(n, e, false)])
    novas.forEach((n, i) => {
      const j = saida[i] ? -1 : livres.findIndex((e) => serve(n, e));
      if (j >= 0) saida[i] = livres.splice(j, 1)[0].id;
    });
  return saida;
}
