// Lançamentos antecipados de ponta a ponta: API, sincronização com uma Pluggy falsa e MCP. Base temporária, dados fictícios.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const ITEM = "11111111-1111-4111-8111-111111111111", CONTA = "22222222-2222-4222-8222-222222222222", CARTAO = "33333333-3333-4333-8333-333333333333";
let banco = "380", saldo = 1000, lista: Record<string, unknown>[] = [], faturas: object[] = [];
const falsa = http.createServer((req, res) => {
  const u = new URL(req.url!, "http://x"), ok = (d: unknown) => res.setHeader("content-type", "application/json").end(JSON.stringify(d));
  if (u.pathname === "/auth") return ok({ apiKey: "falsa" });
  if (u.pathname.startsWith("/items/")) return ok({ id: ITEM, connector: { id: 1, name: "Banco" }, status: "UPDATED", executionStatus: "SUCCESS", lastUpdatedAt: new Date().toISOString() });
  if (u.pathname === "/accounts") return ok({ results: [{ id: CONTA, type: "BANK", name: "Conta", balance: 0, bankData: { transferNumber: `${banco}/0001/1-1` } }, { id: CARTAO, type: "CREDIT", name: "Cartão", balance: saldo }] });
  if (u.pathname === "/bills") return ok({ results: faturas });
  if (u.pathname === "/v2/transactions") return ok({ results: u.searchParams.get("accountId") === CARTAO ? lista : [], next: null });
  return ok({ results: [] });
});
await new Promise<void>((r) => falsa.listen(0, "127.0.0.1", r));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sis-financas-ant-")), PORTA = 39334;
Object.assign(process.env, {
  PLUGGY_API_URL: `http://127.0.0.1:${(falsa.address() as { port: number }).port}`, PLUGGY_CLIENT_ID: "x", PLUGGY_CLIENT_SECRET: "x",
  DB_PATH: path.join(dir, "t.db"), COPIAS_DIR: path.join(dir, "copias"), PORT: String(PORTA), SYNC_DIAS_INICIAIS: "365", SYNC_AUTO_HORAS: "0",
});
const { app } = await import("../src/server.js");
const { db, migrar, MIGRACOES } = await import("../src/db.js");
const { sincronizar } = await import("../src/sync.js");
const { criarServidor } = await import("../src/mcp.js");
after(async () => {
  await app.close();
  falsa.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const hoje = (db.prepare("SELECT date('now','localtime') AS d").get() as { d: string }).d;
const dia = (n: number) => new Date(Date.parse(hoje) + n * 86_400_000).toISOString().slice(0, 10);
const chamar = async (metodo: string, url: string, corpo?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${PORTA}${url}`, { method: metodo, headers: corpo === undefined ? {} : { "content-type": "application/json" }, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
  return { status: r.status, d: (await r.json()) as any };
};
const pegar = async (url: string) => (await chamar("GET", url)).d;
const [doCliente, doServidor] = InMemoryTransport.createLinkedPair();
await criarServidor(`http://127.0.0.1:${PORTA}`).connect(doServidor);
const cliente = new Client({ name: "teste", version: "0" });
await cliente.connect(doCliente);
const usar = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await cliente.callTool({ name, arguments: args })) as any;
  return r.isError ? { erro: r.content[0].text as string } : JSON.parse(r.content[0].text);
};
const sync = async () => assert.equal((await sincronizar(ITEM))[0].erro, undefined);

/** Compra como este banco manda: hora de Brasília com Z; sem hora, 19:00:00.001. */
const oficial = (id: string, n: number, hora: string | null, reais: number, extra: { nome?: string; de?: number; parcela?: number; final?: string } = {}) => ({
  id, accountId: CARTAO, date: `${dia(n)}T${hora ? `${hora}:00.000` : "19:00:00.001"}Z`, description: extra.nome ?? `PAG*${id.toUpperCase()}`, amount: reais, type: "DEBIT", status: "PENDING",
  creditCardMetadata: {
    cardNumber: extra.final ?? "1111", transactionDateTime: `${dia(n)}T${hora ? `${hora}:00.000` : "19:00:00.001"}Z`,
    ...(extra.de && { installmentNumber: extra.parcela ?? 1, totalInstallments: extra.de, purchaseDate: `${dia(n)}T${hora ? `${hora}:00.000` : "19:00:00.001"}Z` }),
  },
});
const compra = (n: number, hora: string | null, valor: number, descricao: string, extra: object = {}) => ({ data: dia(n), hora, valor: Math.round(valor * 100), descricao, ...extra });
const lancar = async (...compras: object[]) => {
  const r = await chamar("POST", "/api/lancamentos/antecipados", { conta_id: CARTAO, compras });
  assert.equal(r.status, 200, JSON.stringify(r.d));
  return r.d as { gravados: any[]; ja_existiam: any[] };
};
const foto = (n: number, reais: number) => db.prepare("INSERT OR REPLACE INTO saldos_diarios (data, origem, ref_id, saldo_centavos) VALUES (?, 'conta', ?, ?)").run(dia(n), CARTAO, reais * 100);
const meses = [...new Set(Array.from({ length: 8 }, (_, i) => dia(-i).slice(0, 7)))].sort();
/** O gasto dos meses das compras, em reais, conferindo que Resumo, alarme, Orçamento, Análises, rodapé e MCP dizem o mesmo. */
async function total() {
  let soma = 0, caminho = 0;
  for (const mes of meses) {
    const [resumo, ritmo, orc, an, rodape, mcp, mcpRitmo] = await Promise.all([
      pegar(`/api/resumo?mes=${mes}`), pegar(`/api/ritmo?mes=${mes}`), pegar(`/api/orcamento?mes=${mes}`), pegar(`/api/analises?mes=${mes}`), pegar(`/api/lancamentos/totais?mes=${mes}&pessoa=PF`),
      usar("resumo", { meses: [mes] }), usar("ritmo_do_mes", { mes }),
    ]);
    assert.deepEqual([ritmo.gasto, orc.gasto, an.dia_a_dia.ja_lancado, rodape.gastos + resumo.a_caminho.total, Math.round(mcp[0].saidas * 100), Math.round(mcpRitmo.gasto * 100)], Array(6).fill(resumo.saidas));
    soma += resumo.saidas;
    caminho += resumo.a_caminho.total;
  }
  return { soma: soma / 100, caminho: caminho / 100 };
}
const lancs = async (filtro = "") => (await pegar(`/api/lancamentos?${filtro}`)).itens as any[];
const um = async (id: string) => (await lancs()).find((l) => l.id === id);

beforeEach(async () => {
  banco = "380"; saldo = 1000; lista = []; faturas = [];
  db.exec("DELETE FROM lancamentos; DELETE FROM regras; DELETE FROM saldos_diarios; DELETE FROM faturas; DELETE FROM respostas_aumento; UPDATE contas SET pessoa = 'PF', oculta = 0");
  await sync();
  foto(-3, 1000);
});

const PRINT = [
  { data: dia(-1), hora: "22:58", descricao: "Loja Azul", valor_da_parcela: 300, parcelas: 2, cartao_final: "1111" },
  { data: dia(-1), hora: "21:10", descricao: "Loja Verde", valor_da_parcela: 50, parcelas: 12, cartao_final: "2222" },
  { data: dia(-1), hora: "20:00", descricao: "Banca Um", valor_da_parcela: 20 },
  { data: dia(-2), hora: "09:30", descricao: "Banca Dois", valor_da_parcela: 10 },
  { data: dia(-2), descricao: "Café Lua", valor_da_parcela: 15 },
  { data: dia(-2), descricao: "Café Lua", valor_da_parcela: 15 }, // iguais, no mesmo dia e sem hora
];
const DO_BANCO = [
  oficial("azul", -1, "22:59", 300, { de: 2 }), oficial("verde", -1, "21:10", 50, { de: 12, final: "2222" }), oficial("um", -1, "20:00", 20),
  oficial("dois", -2, "09:31", 10), oficial("lua1", -2, "08:00", 15), oficial("lua2", -2, null, 15),
];

test("a forma dos prints: lançar, repetir, e chegar em qualquer ordem e em dias diferentes; o total do mês não muda", async () => {
  const antes = (await total()).soma;
  const ordens = [[0, 1, 2, 3, 4, 5], [5, 4, 3, 2, 1, 0], [4, 0, 5, 2, 1, 3], [2, 5, 1, 3, 0, 4]];
  const leituras = [[[-1, 1040], [0, 2260]], [[0, 2260]], [[-1, 1060], [0, 2260]], [[-2, 1010], [-1, 1660], [0, 2260]]] as [number, number][][]; // o limite sobe em leituras diferentes
  for (const [i, ordem] of ordens.entries()) {
    db.exec("DELETE FROM lancamentos; DELETE FROM saldos_diarios");
    lista = [];
    foto(-3, 1000);
    const lancou = await usar("lancar_antecipados", { conta_id: CARTAO, compras: PRINT });
    assert.deepEqual([lancou.gravados?.length, lancou.ja_existiam?.length], [6, 0], JSON.stringify(lancou));
    assert.deepEqual(await total(), { soma: antes + 410, caminho: 0 }); // antes de o limite subir: uma parcela de cada
    for (const [n, r] of leituras[i]) {
      foto(n, r);
      if (n === 0) saldo = r;
      if (n === 0) await sync();
      assert.deepEqual(await total(), { soma: antes + 410, caminho: 0 }, `ordem ${i}, leitura ${n}`);
    }
    // o mesmo print de novo, e outro com parte repetida: nada dobra
    const denovo = await usar("lancar_antecipados", { conta_id: CARTAO, compras: PRINT });
    assert.deepEqual([denovo.gravados.length, denovo.ja_existiam.length], [0, 6]);
    for (const k of ordem) {
      lista = [...lista, DO_BANCO[k]];
      await sync();
      assert.deepEqual(await total(), { soma: antes + 410, caminho: 0 }, `ordem ${i}, chegou ${k}`);
    }
    assert.equal((await lancs()).filter((l) => l.antecipado).length, 0); // todas juntaram, nenhuma em dúvida
    assert.equal((await lancs()).filter((l) => l.juntou).length, 6);
    assert.equal((await usar("lancar_antecipados", { conta_id: CARTAO, compras: PRINT })).ja_existiam.length, 6); // depois de juntar também
    assert.deepEqual(await total(), { soma: antes + 410, caminho: 0 });
  }
});

test("compras a caminho: só parte lançada explica só a parte; o aumento grande todo explicado perde a pergunta", async () => {
  saldo = 2200;
  await sync();
  const cartao = async () => (await pegar(`/api/resumo?mes=${dia(-1).slice(0, 7)}`)).a_caminho.cartoes[0]?.aumentos[0];
  assert.deepEqual([(await cartao()).espera, (await total()).soma], [true, 0]);
  const falta = async () => (await pegar("/api/contas")).contas.find((c: any) => c.id === CARTAO).faltas.nao_apareceu;
  const residuo = await falta();
  await lancar(compra(-1, "10:00", 90, "Loja Azul", { parcelas: 10 }));
  assert.deepEqual([(await cartao()).valor, (await cartao()).antecipado, (await cartao()).soma, (await total()).soma], [30000, 90000, 30000, 390]);
  assert.equal(await falta(), residuo); // o aviso do que falta não ganha as parcelas futuras
  assert.equal((await usar("resumo", { meses: [dia(-1).slice(0, 7)] }))[0].compras_a_caminho[0].aumentos[0].ja_antecipado, 900);
  const { d } = await chamar("PUT", "/api/a-caminho", { conta_id: CARTAO, data: hoje, compra: true, parceladas: [{ valor: 9000, parcelas: 10 }] });
  assert.match(d.erro, /somam mais/);
  await lancar(compra(-1, "11:00", 300, "Loja Verde"));
  assert.deepEqual([await cartao(), await total()], [undefined, { soma: 390, caminho: 0 }]);
});

test("ao juntar, a oficial herda o que foi editado à mão, sobrevive a trocar de id, e separar devolve", async () => {
  const antiga = oficial("antiga", -40, "10:00", 1); // a limpeza só alcança o que é mais novo que a compra mais antiga da lista
  db.prepare("INSERT INTO regras (padrao, categoria_id) VALUES ('PAG*O1', 5)").run();
  const { gravados: [a, b] } = await lancar(compra(-2, "10:00", 80, "Loja Azul", { categoria_id: 3 }), compra(-2, "12:00", 70, "Loja Verde"));
  await chamar("PATCH", `/api/lancamentos/${a.id}`, { descricao: "Presente", notas: "da festa", tags: ["festa"] });
  lista = [antiga, oficial("o1", -2, "10:01", 80), oficial("o2", -2, "12:00", 70)];
  await sync();
  const campos = (l: any) => [l.categoria_id, l.categoria_manual, l.descricao, l.notas, l.tags, l.juntou?.id];
  assert.deepEqual(campos(await um("o1")), [3, true, "Presente", "da festa", ["festa"], a.id]);
  assert.deepEqual([(await um("o2")).descricao, (await um("o2")).juntou.id, await um(a.id)], ["PAG*O2", b.id, undefined]);
  assert.equal((await chamar("PATCH", `/api/lancamentos/${a.id}`, { ignorado: false })).status, 409);

  // a Pluggy recria as duas com outro id: a editada e a que não tinha nada editado
  lista = [antiga, oficial("n1", -2, "10:01", 80, { nome: "PAG*O1" }), oficial("n2", -2, "12:00", 70, { nome: "PAG*O2" })];
  await sync();
  assert.deepEqual([campos(await um("n1")), (await um("n2")).juntou.id, (await total()).soma], [[3, true, "Presente", "da festa", ["festa"], a.id], b.id, 150]);
  // some e só volta depois: enquanto isso fica em dúvida, sem somar; quando volta, junta de novo
  lista = [antiga, oficial("outra", -2, "18:00", 5)];
  await sync();
  assert.deepEqual([(await um(a.id)).antecipado.situacao, (await total()).soma], ["conferir", 5]);
  lista = [antiga, oficial("m1", -2, "10:01", 80, { nome: "PAG*O1" }), oficial("m2", -2, "12:00", 70, { nome: "PAG*O2" }), oficial("outra", -2, "18:00", 5)];
  await sync();
  assert.deepEqual([campos(await um("m1")), (await total()).soma], [[3, true, "Presente", "da festa", ["festa"], a.id], 155]);

  // separar: a oficial volta ao que era (a regra vale de novo), menos o que mudou depois; os dois somam e o par não volta
  await chamar("PATCH", "/api/lancamentos/m1", { notas: "outra nota" });
  assert.equal((await chamar("DELETE", `/api/lancamentos/antecipados/${a.id}/oficial`)).status, 200);
  assert.deepEqual(campos(await um("m1")), [5, false, "PAG*O1", "outra nota", [], undefined]);
  await sync();
  assert.deepEqual([(await um(a.id)).antecipado, (await total()).soma], [{ situacao: "esperando", atrasado: false, sumiu: false, oficial: null }, 235]);
  lista[1] = oficial("k1", -2, "10:01", 80, { nome: "PAG*O1" }); // nem recriada
  await sync();
  assert.deepEqual([(await um("k1")).notas, (await um(a.id)).antecipado.situacao, (await total()).soma], ["outra nota", "esperando", 235]);
  // e o Paulo pode mudar de ideia
  assert.equal((await chamar("PUT", `/api/lancamentos/antecipados/${a.id}/oficial`, { oficial_id: "k1" })).d.juntou.id, a.id);
  assert.equal((await total()).soma, 155);
  // o que já foi editado na oficial não é trocado
  assert.deepEqual((await um("k1")).notas, "outra nota");
});

test("o banco manda as N parcelas juntas: só a 1ª é candidata; as outras não juntam nem geram dúvida", async () => {
  const parcela = (n: number) => oficial(`p${n}`, -1, n === 1 ? "22:59" : null, n === 1 ? 33.34 : 33.33, { de: 3, parcela: n, nome: `LOJA PARC0${n}/3` });
  const { gravados: [a] } = await lancar(compra(-1, "22:58", 33.33, "Loja", { parcelas: 3 }));
  lista = [parcela(2), parcela(3)];
  await sync();
  assert.deepEqual([(await um(a.id)).antecipado.situacao, (await um(a.id)).soma], ["esperando", true]);
  assert.deepEqual(await pegar(`/api/lancamentos/antecipados/${a.id}/oficiais`), []);
  lista = [parcela(1), parcela(2), parcela(3)];
  await sync();
  assert.deepEqual([(await um("p1")).juntou.id, (await um("p2")).juntou, (await um("p3")).juntou], [a.id, null, null]);
  assert.equal((await um("p2")).compra_em, dia(-1)); // 19:00:00.001 é "sem hora"
  // lançada antes, sem hora, a mesma compra não casa com a 2ª nem repete
  assert.equal((await lancar(compra(-1, null, 33.33, "Loja", { parcelas: 3 }))).ja_existiam.length, 1);
});

/** Uma compra em N vezes como este banco manda: as N juntas, a confirmar, com a data da compra; só a 1ª com a hora e a descrição inteira. */
const emParcelas = (id: string, n: number, hora: string, primeira: number, demais: number, de: number) => Array.from({ length: de }, (_, i) => {
  const p = oficial(`${id}-${i + 1}`, n, i ? null : hora, i ? demais : primeira, { de, parcela: i + 1, nome: i ? "LOJA FICTICIA" : `LOJA FICTICIA PARC01/${de}` });
  return { ...p, category: i ? "Groceries" : "Shopping", creditCardMetadata: { ...p.creditCardMetadata, billForecastDate: maisMeses(dia(n), i + 1).slice(0, 7) } };
});
const maisMeses = (data: string, n: number) => {
  const [a, m, d] = data.split("-").map(Number), ultimo = new Date(Date.UTC(a, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(a, m - 1 + n, Math.min(d, ultimo))).toISOString().slice(0, 10);
};
const parcelas = async (id: string) => (await lancs("limite=500")).filter((l) => l.id.startsWith(`${id}-`)).sort((x, y) => x.parcela - y.parcela);

test("as N parcelas chegam juntas: a 1ª casa, as outras vão cada uma para o mês dela, e o mês da compra não muda", async () => {
  const { gravados: [a] } = await lancar(compra(-1, "22:58", 50.01, "Loja Fictícia", { parcelas: 12, categoria_id: 3 }));
  foto(-1, 1600);
  saldo = 1600;
  await sync(); // o limite sobe pela compra inteira, já explicada
  assert.deepEqual(await total(), { soma: 50.01, caminho: 0 });
  const doBanco = emParcelas("p", -1, "22:59", 50.01, 49.99, 12);
  for (const chegaram of [doBanco.slice(1), doBanco]) { // a 1ª pode ficar para trás
    lista = chegaram;
    await sync();
    assert.deepEqual(await total(), { soma: 50.01, caminho: 0 }, `${chegaram.length} parcelas`);
    assert.equal((await pegar(`/api/resumo?mes=${meses.at(-1)}`)).antecipados.conferir, 0);
  }
  const p = await parcelas("p");
  assert.deepEqual(p.map((l) => l.data), p.map((_, i) => maisMeses(dia(-1), i)));
  assert.deepEqual(p.map((l) => l.juntou?.id ?? null), [a.id, ...Array(11).fill(null)]);
  assert.equal(await um(a.id), undefined);
  for (const l of p.slice(1)) assert.equal((await pegar(`/api/resumo?mes=${l.data.slice(0, 7)}`)).saidas, 4999, l.data); // uma por mês, sem dobrar com a prevista
});

test("a categoria editada à mão no antecipado vai para a 1ª, e as parcelas 2 a N acompanham: ao juntar, recriar, separar e juntar na tela", async () => {
  const { gravados: [a] } = await lancar(compra(-1, "22:58", 40, "Loja Fictícia", { parcelas: 4 }));
  await chamar("PATCH", `/api/lancamentos/${a.id}`, { categoria_id: 3 });
  const antiga = oficial("antiga", -40, "10:00", 1);
  const categorias = async (id: string) => (await parcelas(id)).map((l) => [l.categoria_id, l.categoria_manual]);
  const seguem = (c: number | null) => [[c, true], [c, false], [c, false], [c, false]];
  lista = [antiga, ...emParcelas("p", -1, "22:59", 40, 40, 4)];
  await sync();
  assert.deepEqual(await categorias("p"), seguem(3));
  lista = [antiga, ...emParcelas("n", -1, "22:59", 40, 40, 4)]; // a Pluggy recria as quatro com outro id
  await sync();
  assert.deepEqual([await categorias("n"), (await parcelas("n"))[0].juntou.id, (await parcelas("p")).length], [seguem(3), a.id, 0]);
  await chamar("PATCH", "/api/lancamentos/n-1", { categoria_id: 5 }); // mudar depois, na do banco
  assert.deepEqual(await categorias("n"), seguem(5));
  await chamar("PATCH", "/api/lancamentos/n-1", { categoria_id: 3 });

  await chamar("DELETE", `/api/lancamentos/antecipados/${a.id}/oficial`); // separar devolve o que era do banco às quatro
  const doBanco = await categorias("n");
  assert.ok(doBanco.every(([c, manual]) => c === doBanco[0][0] && c !== 3 && !manual), JSON.stringify(doBanco));
  await sync();
  assert.deepEqual(await categorias("n"), doBanco);
  await chamar("PUT", `/api/lancamentos/antecipados/${a.id}/oficial`, { oficial_id: "n-1" });
  assert.deepEqual(await categorias("n"), seguem(3));
  await sync();
  assert.deepEqual([await categorias("n"), (await total()).soma], [seguem(3), 40]);
});

test("apagar um antecipado que ocupava a compra em dúvida: ela junta com o outro na hora, com a categoria nas parcelas", async () => {
  lista = emParcelas("p", -1, "20:00", 40, 40, 3);
  await sync();
  const { gravados: [a, b] } = await lancar(compra(-1, null, 40, "Cantina Sol", { parcelas: 3, categoria_id: 3 }), compra(-1, null, 40, "Banca Mar", { parcelas: 3, categoria_id: 3 }));
  const juntos = [await um(a.id), await um(b.id)].filter(Boolean);
  for (const l of juntos.slice(0, 1)) await chamar("DELETE", `/api/lancamentos/antecipados/${l.id}?${new URLSearchParams({ descricao: l.descricao, valor: String(l.valor_centavos) })}`);
  assert.deepEqual([(await parcelas("p")).map((l) => l.categoria_id), !!(await parcelas("p"))[0].juntou], [[3, 3, 3], true]);
});

test("T1: editar loja, valor, data ou hora e repetir o print não grava de novo: esperando, juntada ou separada", async () => {
  const edicoes: [string, object, number][] = [["loja", { descricao: "Nome Certo" }, 15], ["valor", { valor: 1650 }, 16.5], ["data", { data: dia(-2) }, 15], ["hora", { hora: "11:45" }, 15]];
  for (const [campo, edicao, certo] of edicoes) for (const hora of ["10:00", null]) for (const situacao of ["esperando", "juntado", "separado"]) {
    const onde = `${campo}, ${hora ?? "sem hora"}, ${situacao}`;
    db.exec("DELETE FROM lancamentos");
    lista = [];
    const print = compra(-1, hora, 15, "Banca Lida");
    const { gravados: [a] } = await lancar(print);
    const { d } = await chamar("PATCH", `/api/lancamentos/antecipados/${a.id}`, edicao);
    if (situacao !== "esperando") {
      lista = [oficial("o1", d.data === dia(-2) ? -2 : -1, d.compra_em.slice(11) || null, certo)];
      await sync();
      assert.equal((await um("o1")).juntou?.id, a.id, onde);
      if (situacao === "separado") await chamar("DELETE", `/api/lancamentos/antecipados/${a.id}/oficial`);
    }
    const antes = await total();
    for (const repetido of [print, { ...print, ...edicao }]) { // o print como veio, e já com a correção
      const r = await lancar(repetido);
      assert.deepEqual([r.gravados.length, r.ja_existiam.map((l) => l.id)], [0, [a.id]], onde);
    }
    assert.deepEqual(await total(), antes, onde);
  }
});

test("T2: a oficial quase igual vira dúvida e o antecipado não soma até conferir; a claramente diferente, não", async () => {
  const casos: [string, object, ReturnType<typeof oficial>, number][] = [
    ["final lido errado", compra(-1, "10:00", 30, "Banca", { cartao_final: "1112" }), oficial("o1", -1, "10:00", 30), 30],
    ["mesma loja, 2 minutos, 100 x 110", compra(-1, "10:00", 100, "Cantina Sol"), oficial("o1", -1, "10:02", 110, { nome: "PAG*CANTINA" }), 110],
    ["sem hora, 100 x 105, outro nome", compra(-1, null, 100, "Cantina Sol"), oficial("o1", -1, "10:02", 105, { nome: "XPTO SA" }), 105],
    ["sem hora, mesma loja, 100 x 115", compra(-1, null, 100, "Cantina Sol"), oficial("o1", -1, "10:02", 115, { nome: "PAG*CANTINA" }), 115],
    ["sem hora, mesma loja, 3x era 2x", compra(-1, null, 30, "Cantina Sol", { parcelas: 3 }), oficial("o1", -1, "10:02", 30, { nome: "PAG*CANTINA", de: 2 }), 30],
    ["sem hora, mesma loja, 2 dias depois", compra(-3, null, 30, "Cantina Sol"), oficial("o1", -1, "10:02", 30, { nome: "PAG*CANTINA" }), 30],
  ];
  for (const [onde, print, o, certo] of casos) {
    db.exec("DELETE FROM lancamentos");
    lista = [];
    const { gravados: [a] } = await lancar(print);
    lista = [o];
    await sync();
    assert.deepEqual([(await um(a.id)).antecipado.situacao, (await total()).soma], ["conferir", certo], onde);
  }
  for (const [onde, print, o] of [
    ["outra loja, outro valor", compra(-1, "10:00", 30, "Cantina Sol"), oficial("o1", -1, "10:30", 45, { nome: "BANCA" })],
    ["mesma loja, outra hora e outro valor", compra(-1, "10:00", 30, "Cantina Sol"), oficial("o1", -1, "19:00", 45, { nome: "CANTINA" })],
    ["sem hora, outro valor", compra(-1, null, 30, "Cantina Sol"), oficial("o1", -1, "10:30", 45, { nome: "CANTINA" })],
    ["outro cartão, outra hora", compra(-1, "10:00", 30, "Cantina Sol", { cartao_final: "2222" }), oficial("o1", -1, "19:00", 30, { nome: "CANTINA" })],
  ] as [string, object, ReturnType<typeof oficial>][]) {
    db.exec("DELETE FROM lancamentos");
    lista = [];
    const { gravados: [a] } = await lancar(print);
    lista = [o];
    await sync();
    assert.equal((await um(a.id)).antecipado.situacao, "esperando", onde);
  }
});

test("final do banco que não é um número (carteira digital) não impede de juntar", async () => {
  const { gravados: [a] } = await lancar(compra(-1, "10:00", 30, "Banca", { cartao_final: "1111" }));
  lista = [oficial("o1", -1, "10:00", 30, { final: "DIGITAL-BANCO" })];
  await sync();
  assert.deepEqual([(await um("o1")).juntou?.id, (await total()).soma], [a.id, 30]);
});

test("T3: print relido um pouco diferente não grava calado: diz com qual parece, e só grava com o id dela", async () => {
  await lancar(compra(-1, "10:00", 15, "Cantina Sol"), compra(-1, null, 22, "Mercadinho da Vila"), compra(-1, "12:00", 33.34, "Loja", { parcelas: 3 }));
  const relidas = [compra(-1, "10:01", 15, "Cantina Sol"), compra(-1, null, 22, "Mercadinho"), compra(-1, "12:00", 33.33, "Loja", { parcelas: 3 })];
  const antes = await total();
  const r = (await chamar("POST", "/api/lancamentos/antecipados", { conta_id: CARTAO, compras: [...relidas, compra(-1, "18:00", 9, "Nova")] })).d;
  assert.deepEqual([r.gravados.map((l: any) => l.descricao), r.ja_existiam, r.parecidas.map((p: any) => [p.compra.descricao, ...p.com.map((c: any) => c.descricao)])],
    [["Nova"], [], [["Cantina Sol", "Cantina Sol"], ["Mercadinho", "Mercadinho da Vila"], ["Loja", "Loja"]]]);
  assert.equal((await total()).soma, antes.soma + 9);
  // pelo MCP, com a confirmação; repetir depois não grava outra vez
  const pedido = { conta_id: CARTAO, compras: [{ data: dia(-1), hora: "10:01", descricao: "Cantina Sol", valor_da_parcela: 15 }] };
  const sem = await usar("lancar_antecipados", pedido);
  assert.deepEqual([sem.gravados.length, sem.parecidas[0].com[0].descricao, /outra_compra/.test(sem.falta)], [0, "Cantina Sol", true]);
  const confirmada = { ...pedido, compras: [{ ...pedido.compras[0], outra_compra: sem.parecidas[0].com.map((c: any) => c.id) }] };
  assert.equal((await usar("lancar_antecipados", confirmada)).gravados.length, 1);
  assert.deepEqual([(await usar("lancar_antecipados", confirmada)).ja_existiam.length, (await total()).soma], [1, antes.soma + 24]);
  // iguais de verdade: as duas no mesmo print, ou uma a mais num print que mostra as duas
  const cafe = compra(-2, null, 5, "Café");
  assert.equal((await lancar(cafe, cafe)).gravados.length, 2);
  const mais = await lancar(cafe, cafe, cafe);
  assert.deepEqual([mais.gravados.length, mais.ja_existiam.length], [1, 2]);
  // a mesma compra de todo dia, com outra hora, não pergunta
  assert.equal((await lancar(compra(-2, "10:00", 15, "Cantina Sol"), compra(-1, "15:00", 15, "Cantina Sol"))).gravados.length, 2);
});

test("T4: a oficial já juntada some do banco: vira dúvida e não soma sozinha; recriada com outro id, não", async () => {
  const antiga = oficial("antiga", -40, "10:00", 1), resto = oficial("outra", -2, "18:00", 5);
  const { gravados: [a] } = await lancar(compra(-2, "10:00", 80, "Loja Azul", { categoria_id: 3 }));
  lista = [antiga, resto, oficial("o1", -2, "10:01", 80)];
  await sync();
  lista = [antiga, resto, oficial("o2", -2, "10:01", 80, { nome: "PAG*O1" })]; // recriada
  await sync();
  assert.deepEqual([(await um("o2")).juntou.id, (await total()).soma], [a.id, 85]);
  lista = [antiga, resto];
  for (let i = 0; i < 3; i++) { // e continua assim nas próximas
    await sync();
    const l = await um(a.id);
    assert.deepEqual([l.antecipado.situacao, l.antecipado.sumiu, l.soma, (await total()).soma], ["conferir", true, false, 5]);
  }
  assert.equal((await pegar(`/api/resumo?mes=${meses.at(-1)}`)).antecipados.conferir, 1);
  assert.equal((await usar("lancamentos", { antecipados: true })).itens[0].antecipado.sumiu_do_banco, true);
  // uma parecida não a tira da dúvida; a mesma, de volta com outro id, junta sem perguntar
  lista = [antiga, resto, oficial("p1", -2, "10:01", 88)];
  await sync();
  assert.deepEqual([(await um(a.id)).antecipado.sumiu, (await total()).soma], [true, 93]);
  lista = [antiga, resto, oficial("o3", -2, "10:01", 80, { nome: "OUTRO NOME" })];
  await sync();
  assert.deepEqual([(await um("o3")).juntou.id, (await um("o3")).categoria_id, (await total()).soma], [a.id, 3, 85]);
  // sumiu de novo, e o Paulo diz que vale: soma; se ela voltar, junta (não é "não é esta")
  lista = [antiga, resto];
  await sync();
  await chamar("DELETE", `/api/lancamentos/antecipados/${a.id}/oficial`);
  await sync();
  assert.deepEqual([(await um(a.id)).antecipado.situacao, (await total()).soma], ["esperando", 85]);
  lista = [antiga, resto, oficial("o3", -2, "10:01", 80, { nome: "OUTRO NOME" })];
  await sync();
  assert.deepEqual([(await um("o3")).juntou?.id, (await total()).soma], [a.id, 85]);
  // cancelada mesmo: apagar
  lista = [antiga, resto];
  await sync();
  await chamar("DELETE", `/api/lancamentos/antecipados/${a.id}?${new URLSearchParams({ descricao: "Loja Azul", valor: "-8000" })}`);
  await sync();
  assert.deepEqual([await um(a.id), (await total()).soma], [undefined, 5]);
});

test("T5: o MCP recusa campo que não conhece, em toda ferramenta", async () => {
  const boa = { data: dia(-1), hora: "10:00", descricao: "Banca", valor_da_parcela: 10 };
  for (const args of [{ conta_id: CARTAO, compras: [{ ...boa, parcela: 2 }] }, { conta_id: CARTAO, compras: [boa], simular: true }]) assert.match((await usar("lancar_antecipados", args)).erro, /parcela|simular/);
  assert.equal((await lancs()).length, 0);
  for (const { name, inputSchema } of (await cliente.listTools()).tools) {
    assert.equal(inputSchema.additionalProperties, false, name);
    assert.match((await usar(name, { campo_que_nao_existe: 1 })).erro ?? "", /campo_que_nao_existe/, name);
    const abertos = JSON.stringify(inputSchema).match(/"type":"object"/g)!.length - JSON.stringify(inputSchema).match(/"additionalProperties":false/g)!.length;
    assert.equal(abertos, 0, `${name}: objeto de dentro aceita qualquer campo`);
  }
});

test("dúvida: valor diferente ou empate não junta em silêncio, não soma duas vezes, e o Paulo decide", async () => {
  const { gravados: [a] } = await lancar(compra(-1, "20:00", 100, "Cantina"));
  lista = [oficial("o1", -1, "20:01", 110)];
  await sync();
  const l = await um(a.id);
  assert.deepEqual([l.antecipado.situacao, l.antecipado.oficial.id, l.soma, (await um("o1")).juntou, (await total()).soma], ["conferir", "o1", false, null, 110]);
  assert.deepEqual((await pegar(`/api/resumo?mes=${meses.at(-1)}`)).antecipados, { esperando: 0, conferir: 1, atrasados: 0 });
  const mcp = (await usar("lancamentos", { antecipados: true })).itens;
  assert.deepEqual([mcp.length, mcp[0].antecipado.situacao, mcp[0].antecipado.nao_soma, mcp[0].antecipado.do_banco.valor, mcp[0].status], [1, "conferir", true, -110, undefined]);
  // chega a de verdade: a dúvida se resolve sozinha
  lista = [...lista, oficial("o2", -1, "20:00", 100)];
  await sync();
  assert.deepEqual([(await um("o2")).juntou.id, (await total()).soma], [a.id, 210]);

  // "não é esta": volta a somar e não pergunta de novo; "é esta": vale o valor do banco
  const { gravados: [b] } = await lancar(compra(-2, "08:00", 50, "Banca"));
  lista = [...lista, oficial("o3", -2, "08:00", 52)];
  await sync();
  assert.equal((await total()).soma, 262);
  await chamar("DELETE", `/api/lancamentos/antecipados/${b.id}/oficial`);
  await sync();
  assert.deepEqual([(await um(b.id)).antecipado.situacao, (await total()).soma], ["esperando", 312]);
  await chamar("PUT", `/api/lancamentos/antecipados/${b.id}/oficial`, { oficial_id: "o3" });
  await sync();
  assert.deepEqual([(await um("o3")).juntou.id, (await total()).soma], [b.id, 262]);
  assert.equal((await chamar("PUT", `/api/lancamentos/antecipados/${b.id}/oficial`, { oficial_id: "o1" })).status, 409); // já juntou

  // empate sem hora nem nome que ajude: cada um ocupa uma, os dois esperam; ao responder um, o outro se resolve por eliminação
  const { gravados: [c, d] } = await lancar(compra(-2, null, 30, "Cantina Sol"), compra(-2, null, 30, "Banca Mar"));
  lista = [...lista, oficial("x1", -2, null, 30), oficial("x2", -2, null, 30)];
  await sync();
  assert.deepEqual([(await um(c.id)).antecipado.situacao, (await um(d.id)).antecipado.situacao, (await total()).soma], ["conferir", "conferir", 322]);
  await chamar("PUT", `/api/lancamentos/antecipados/${c.id}/oficial`, { oficial_id: "x2" });
  assert.deepEqual([(await um("x2")).juntou.id, (await um("x1")).juntou.id, (await total()).soma], [c.id, d.id, 322]);
});

test("lançar o que o banco já mandou junta na hora, sem mudar o total, e a categoria vai para a oficial", async () => {
  lista = [oficial("o1", -1, "20:01", 40)];
  await sync();
  const { gravados: [a] } = await lancar(compra(-1, "20:00", 40, "Banca", { categoria_id: 3 }));
  assert.deepEqual([a.antecipado.situacao, a.antecipado.oficial.id, (await um("o1")).categoria_id, (await total()).soma], ["juntado", "o1", 3, 40]);
  assert.equal((await lancar(compra(-1, "20:00", 40, "Banca"))).ja_existiam[0].id, a.id);
});

test("15 dias sem chegar: avisa e continua somando; editar e apagar em duas etapas, na API e no MCP", async () => {
  const r = await usar("lancar_antecipados", { conta_id: CARTAO, compras: [{ data: dia(-16), hora: "10:00", descricao: "Velha", valor_da_parcela: 25, parcelas: 3 }, { data: dia(-15), descricao: "Nova", valor_da_parcela: 5 }] });
  const [velha, nova] = r.gravados;
  assert.deepEqual([velha.antecipado, nova.antecipado], [{ situacao: "esperando", atrasado: true }, { situacao: "esperando" }]);
  assert.deepEqual((await pegar(`/api/resumo?mes=${meses.at(-1)}`)).antecipados, { esperando: 2, conferir: 0, atrasados: 1 });
  assert.equal((await um(velha.id)).soma, true);
  const editada = await usar("editar_antecipado", { id: velha.id, valor_da_parcela: 26 }); // o resto fica como estava
  assert.deepEqual([editada.valor, editada.parcelas, editada.compra_em, editada.descricao], [-26, 3, `${dia(-16)} 10:00`, "Velha"]);
  assert.deepEqual([(await usar("editar_antecipado", { id: velha.id, hora: null })).compra_em, !!(await usar("editar_antecipado", { id: velha.id })).erro], [dia(-16), true]);
  const primeira = await usar("apagar_antecipado", { id: velha.id });
  assert.deepEqual([primeira.apagado, primeira.vai_apagar.descricao, primeira.vai_apagar.valor, !!(await um(velha.id))], [false, "Velha", -26, true]);
  assert.match((await usar("apagar_antecipado", { id: velha.id, descricao: "Velha", valor: -25 })).erro, /nada foi apagado/);
  assert.deepEqual([(await usar("apagar_antecipado", { id: velha.id, descricao: "Velha", valor: -26 })), await um(velha.id)], [{ apagado: true }, undefined]);
  // o do banco não passa por aqui, nem o antecipado pelas rotas do manual
  lista = [oficial("o1", -1, "20:01", 40)];
  await sync();
  assert.deepEqual([(await chamar("DELETE", "/api/lancamentos/antecipados/o1?descricao=x&valor=1")).status, (await chamar("GET", `/api/lancamentos/manuais/${nova.id}`)).status], [404, 404]);
});

test("recusa: conta que não é o cartão, outro banco, data errada; e uma ruim derruba a chamada inteira", async () => {
  const pedir = async (compras: object[], conta_id = CARTAO) => (await chamar("POST", "/api/lancamentos/antecipados", { conta_id, compras })).status;
  const boa = compra(-1, "10:00", 10, "Banca");
  assert.equal(await pedir([boa], CONTA), 400);
  for (const ruim of [{ data: dia(1) }, { data: dia(-61) }, { hora: "25:00" }, { valor: 0 }, { valor: -100 }, { parcelas: 0 }, { cartao_final: "12" }, { descricao: " " }, { categoria_id: 99999 }, { parcela: 2 }])
    assert.equal(await pedir([boa, { ...boa, hora: "11:00", ...ruim }]), 400, JSON.stringify(ruim));
  assert.equal((await lancs()).length, 0); // tudo ou nada
  assert.equal((await pegar("/api/contas")).contas.find((c: any) => c.id === CARTAO).aceita_antecipado, true);
  banco = "260";
  await sync();
  assert.equal(await pedir([boa]), 400);
  assert.deepEqual((await pegar("/api/contas")).contas.map((c: any) => c.aceita_antecipado), [false, false]);
});

test("PJ não entra na PF; patrimônio e fatura fechada não mudam; ignorado não soma e continua no limite", async () => {
  faturas = [{ id: "f1", dueDate: `${dia(5)}T00:00:00.000Z`, totalAmount: 100, billClosingDate: `${dia(-1)}T00:00:00.000Z` }];
  await sync();
  const mesDaFatura = dia(5).slice(0, 7), fatura = async () => (await pegar(`/api/compromissos?mes=${mesDaFatura}`)).linhas.filter((l: any) => l.tipo === "fatura" && l.dia === dia(5)).map((l: any) => l.valor);
  lista = [oficial("velha", -9, "10:00", 100)];
  (lista[0].creditCardMetadata as any).billId = "f1";
  await sync();
  const antes = [await fatura(), await pegar("/api/patrimonio?pessoa=PF"), (await pegar("/api/contas")).contas.find((c: any) => c.id === CARTAO).faltas.faturas];
  const { soma } = await total();
  const { gravados: [a] } = await lancar(compra(-3, "10:00", 60, "Banca"));
  assert.deepEqual([await fatura(), await pegar("/api/patrimonio?pessoa=PF"), (await pegar("/api/contas")).contas.find((c: any) => c.id === CARTAO).faltas.faturas], antes);
  assert.deepEqual(antes[0], [10000]);
  assert.equal((await total()).soma, soma + 60);
  await chamar("PATCH", `/api/lancamentos/${a.id}`, { ignorado: true });
  assert.equal((await total()).soma, soma);
  lista = [...lista, oficial("o1", -3, "10:00", 60)]; // a oficial herda o "ignorar"
  await sync();
  assert.deepEqual([(await um("o1")).ignorado, (await total()).soma], [true, soma]);
  db.prepare("UPDATE contas SET pessoa = 'PJ' WHERE id = ?").run(CARTAO);
  await lancar(compra(-1, "10:00", 7, "Da empresa"));
  assert.equal((await total()).soma, 0);
  assert.equal((await pegar(`/api/resumo?mes=${dia(-1).slice(0, 7)}&pessoa=PJ`)).antecipados.esperando, 1);
});

test("recorrente do cartão lançada antes, com o nome do print: não é prevista de novo, nem vira outra", async () => {
  lista = [-91, -61, -31].map((n, i) => oficial(`s${i}`, n, "10:00", 40, { nome: "ASSINATURA*FICTICIA" }));
  await sync();
  const fixas = async () => (await pegar("/api/ritmo")).dia_a_dia.fixas as number, rec = async () => (await pegar("/api/recorrentes")).map((r: any) => [r.descricao, r.vezes]);
  const gasto = async () => (await pegar("/api/ritmo")).gasto as number;
  const [f0, g0] = [await fixas(), await gasto()];
  const { gravados: [a] } = await lancar(compra(0, "10:00", 40, "Meu Streaming"));
  assert.deepEqual([(await rec())[0], (await rec()).length], [["ASSINATURA*FICTICIA", 4], 1]);
  const g1 = await gasto();
  assert.equal(g1 - g0, 4000);
  assert.ok((await fixas()) <= Math.max(f0, 4000)); // a prevista virou a lançada: a soma das fixas não cresce
  lista = [...lista, oficial("s3", 0, "10:00", 40, { nome: "ASSINATURA*FICTICIA" })];
  await sync();
  assert.deepEqual([(await um("s3")).juntou.id, (await rec())[0], await gasto()], [a.id, ["ASSINATURA*FICTICIA", 4], g1]);
});

test("a regra pega o antecipado que espera, mas não o que já juntou; mesclar categoria leva os dois", async () => {
  const { gravados: [a] } = await lancar(compra(-1, "10:00", 9, "Banca Azul"));
  const previa = () => pegar("/api/regras/previa?padrao=banca%20azul&categoria_id=5");
  assert.equal((await previa()).total, 1);
  lista = [oficial("o1", -1, "10:00", 9)];
  await sync();
  assert.deepEqual([(await previa()).total, (await previa()).parecidos], [0, 0]);
  assert.equal((await um("o1")).juntou.id, a.id);
});

/** Cancelar e recomprar igual: a compra nova é do antecipado novo, e o da cancelada fica em dúvida. `antiga` deixa a limpeza alcançar os dias. */
const ANTIGA = oficial("antiga", -40, "10:00", 1), LOJA = "PAG*LOJA AZUL";
const situacao = async (id: string) => { const l = await um(id); return !l ? "juntado" : l.antecipado.sumiu ? "sumiu" : l.antecipado.situacao; };

test("cancelada e recomprada igual: a nova junta com o antecipado novo e a cancelada fica em dúvida, sem somar em dobro", async () => {
  type Caso = { a1?: string | null; o1?: string | null; dia2: number; a2: string | null; o2: string | null; juntas?: boolean; depois?: boolean };
  const casos: [string, Caso][] = [
    ["dias depois", { dia2: -1, a2: "15:00", o2: "15:00" }],
    ["no mesmo dia, outra hora", { dia2: -4, a2: "15:00", o2: "15:00" }],
    ["3 minutos depois", { dia2: -4, a2: "10:03", o2: "10:03" }],
    ["some e chega na mesma sincronização", { dia2: -1, a2: "15:00", o2: "15:00", juntas: true }],
    ["mesmo dia, na mesma sincronização", { dia2: -4, a2: "15:00", o2: "15:00", juntas: true }],
    ["3 minutos depois, na mesma sincronização", { dia2: -4, a2: "10:03", o2: "10:03", juntas: true }],
    ["sem hora em nada, outro dia", { a1: null, o1: null, dia2: -1, a2: null, o2: null }],
    ["banco sem hora, mesmo dia", { o1: null, dia2: -4, a2: "15:00", o2: null }],
    ["banco sem hora, mesmo dia e sincronização", { o1: null, dia2: -4, a2: "15:00", o2: null, juntas: true }],
    ["lançada só depois de o banco mandar, outro dia", { dia2: -1, a2: "15:00", o2: "15:00", depois: true }],
    ["lançada só depois, mesmo dia", { dia2: -4, a2: "15:00", o2: "15:00", depois: true, juntas: true }],
    ["lançada só depois, banco sem hora", { o1: null, dia2: -4, a2: "15:00", o2: null, depois: true, juntas: true }],
  ];
  for (const [onde, { a1 = "10:00", o1 = "10:00", dia2, a2, o2, juntas, depois }] of casos) {
    db.exec("DELETE FROM lancamentos");
    lista = [ANTIGA];
    const { gravados: [a] } = await lancar(compra(-4, a1, 80, "Loja Azul"));
    lista = [ANTIGA, oficial("o1", -4, o1, 80, { nome: LOJA })];
    await sync();
    assert.equal(await situacao(a.id), "juntado", onde);
    lista = [ANTIGA];
    if (!juntas) {
      await sync();
      assert.deepEqual([await situacao(a.id), (await total()).soma], ["sumiu", 0], onde);
    }
    let b: any;
    const nova = async () => { [b] = (await lancar(compra(dia2, a2, 80, "Loja Azul", a1 === "10:00" && a2 === "10:03" ? { outra_compra: [a.id] } : {}))).gravados; assert.ok(b, onde); };
    if (!depois) await nova();
    lista = [ANTIGA, oficial("o2", dia2, o2, 80, { nome: LOJA })];
    for (let i = 0; i < 2; i++) (await sync(), assert.deepEqual([await situacao(a.id), (await total()).soma], ["sumiu", 80], onde));
    if (depois) await nova();
    await sync();
    assert.deepEqual([(await um("o2")).juntou?.id, await situacao(a.id), (await total()).soma], [b.id, "sumiu", 80], onde);
  }
});

test("recriada com outro id continua reconhecida: outro nome, com outra compra igual chegando junto, ou ao lado de uma idêntica que espera", async () => {
  const { gravados: [a, b] } = await lancar(compra(-4, "10:00", 80, "Loja Azul", { categoria_id: 3 }), compra(-1, "15:00", 80, "Loja Azul"));
  lista = [ANTIGA, oficial("o1", -4, "10:00", 80, { nome: LOJA })];
  await sync();
  await chamar("PATCH", "/api/lancamentos/o1", { notas: "minha nota" });
  lista = [ANTIGA, oficial("n1", -4, "10:00", 80, { nome: "OUTRO NOME" }), oficial("o2", -1, "15:00", 80, { nome: LOJA })];
  await sync();
  const n1 = await um("n1");
  assert.deepEqual([n1.juntou?.id, n1.categoria_id, n1.notas, (await um("o2")).juntou?.id, await um("o1"), (await total()).soma], [a.id, 3, "minha nota", b.id, undefined, 160]);
  // a mesma hora com outro antecipado idêntico esperando: não dá para saber se é a recriada ou a compra dele; nada dobra, e pergunta
  const { gravados: [c] } = await lancar(compra(-4, "10:00", 80, "Loja Azul", { outra_compra: [a.id] }));
  lista = [ANTIGA, oficial("n2", -4, "10:00", 80, { nome: "OUTRO NOME" }), lista[2]];
  await sync();
  assert.deepEqual([(await um("n2")).juntou?.id, await situacao(a.id), (await total()).soma], [c.id, "sumiu", 160]);
});

test("a compra do banco que estava em dúvida some, e vem outra: o antecipado não volta a somar calado", async () => {
  const { gravados: [a] } = await lancar(compra(-4, "10:00", 80, "Loja Azul"));
  lista = [ANTIGA, oficial("o1", -4, "10:01", 88, { nome: LOJA })];
  await sync();
  assert.equal(await situacao(a.id), "conferir");
  const { gravados: [b] } = await lancar(compra(-1, "15:00", 88, "Loja Azul"));
  lista = [ANTIGA, oficial("o2", -1, "15:00", 88, { nome: LOJA })];
  await sync();
  assert.deepEqual([(await um("o2")).juntou?.id, await situacao(a.id), (await total()).soma], [b.id, "sumiu", 88]);
  await chamar("DELETE", `/api/lancamentos/antecipados/${a.id}/oficial`); // "continua valendo"
  assert.deepEqual([await situacao(a.id), (await total()).soma], ["esperando", 168]);
});

test("\"não é esta\" e a compra do banco some: a que vem depois não junta calada nem soma em dobro", async () => {
  const { gravados: [a] } = await lancar(compra(-4, null, 80, "Loja Azul"));
  lista = [ANTIGA, oficial("o1", -4, null, 80, { nome: LOJA })];
  await sync();
  await chamar("DELETE", `/api/lancamentos/antecipados/${a.id}/oficial`);
  assert.equal((await total()).soma, 160);
  lista = [ANTIGA, oficial("o2", -4, null, 80, { nome: LOJA })];
  await sync();
  assert.deepEqual([await situacao(a.id), (await total()).soma], ["conferir", 80]);
});

test("parecida ou idêntica: só grava com o id da que a resposta mostrou; repetir a confirmada não grava outra", async () => {
  const { gravados: [a, outra] } = await lancar(compra(-1, "10:00", 15, "Cantina Sol"), compra(-2, "18:00", 9, "Banca"));
  const pedir = (hora: string | undefined, ...ids: (string | undefined)[]) => usar("lancar_antecipados", { conta_id: CARTAO, compras: [{ data: dia(-1), hora, descricao: "Cantina Sol", valor_da_parcela: 15, ...(ids[0] && { outra_compra: ids }) }] });
  for (const solta of [true, a.id]) assert.ok((await usar("lancar_antecipados", { conta_id: CARTAO, compras: [{ data: dia(-1), hora: "10:02", descricao: "Cantina Sol", valor_da_parcela: 15, outra_compra: solta }] })).erro);
  for (const errado of [undefined, outra.id, "antecipado-inventado"]) {
    const r = await pedir("10:02", errado);
    assert.deepEqual([r.gravados.length, r.parecidas[0].com[0].id, r.falta.includes("outra_compra")], [0, a.id, true], String(errado));
  }
  const r = await pedir("10:02", a.id), [b] = r.gravados;
  assert.deepEqual([r.gravados.length, r.confirmadas.map((c: any) => [c.id, ...c.diferente_de.flatMap((d: any) => [d.id, d.compra_em])])], [1, [[b.id, a.id, `${dia(-1)} 10:00`]]]);
  for (const marca of [a.id, undefined]) assert.deepEqual((await pedir("10:02", marca)).ja_existiam.map((l: any) => l.id), [b.id]);

  // idêntica: mesma hora, ou sem hora e mesmo nome
  for (const hora of ["10:00", undefined]) {
    db.exec("DELETE FROM lancamentos");
    const [c] = (await pedir(hora)).gravados;
    const ja = await pedir(hora, "antecipado-inventado");
    assert.deepEqual([ja.gravados.length, ja.ja_existiam[0].id, /outra_compra/.test(ja.se_for_outra)], [0, c.id, true]);
    const [d] = (await pedir(hora, c.id)).gravados;
    assert.ok(d, "a segunda idêntica entra");
    for (let i = 0; i < 2; i++) assert.deepEqual((await pedir(hora, c.id)).ja_existiam.map((l: any) => l.id), [d.id]);
    await chamar("PATCH", `/api/lancamentos/antecipados/${d.id}`, { descricao: "Nome Certo", valor: 1600 }); // nem depois de editar
    assert.deepEqual((await pedir(hora, c.id)).ja_existiam.map((l: any) => l.id), [d.id]);
    const falta = await pedir(hora, d.id); // a terceira: a segunda sozinha não basta, a primeira também é igual
    assert.deepEqual([falta.gravados.length, falta.parecidas[0].com.map((l: any) => l.id).sort()], [0, [c.id, d.id].sort()]);
    const [e] = (await pedir(hora, d.id, c.id)).gravados;
    assert.ok(e, "a terceira idêntica entra");
    assert.deepEqual([(await pedir(hora, c.id, d.id)).ja_existiam[0].id, (await lancs()).length], [e.id, 3]);
  }
});

test("com duas parecidas, mostra as duas, a mais próxima primeiro, e só grava com os ids das duas; surgiu outra, pergunta de novo", async () => {
  const LOJA_LONGA = "Cantina Bela Vista";
  const casos: [string, object, object, { hora?: string; descricao: string }][] = [
    ["sem hora, a do mesmo dia é a mais próxima", compra(-2, "12:50", 30, LOJA_LONGA), compra(-1, "12:50", 30, LOJA_LONGA), { descricao: "Cantina" }],
    ["com hora, a 1 e a 3 minutos", compra(-1, "10:00", 30, LOJA_LONGA), compra(-1, "10:04", 30, LOJA_LONGA), { hora: "10:03", descricao: LOJA_LONGA }],
  ];
  for (const [onde, longe, perto, lida] of casos) for (const ordem of [[longe, perto], [perto, longe]]) for (const via of ["api", "mcp"]) {
    db.exec("DELETE FROM lancamentos");
    const ids: string[] = [];
    /** Lança, confirmando as parecidas que já houver. */
    const lancarOutra = async (c: object) => (await lancar({ ...c, outra_compra: (await lancs()).map((x) => x.id) })).gravados[0];
    for (const c of ordem) ids.push((await lancarOutra(c)).id);
    const [l, p] = ordem[0] === longe ? ids : [...ids].reverse(), caso = `${onde}, ${via}, ${ordem[0] === longe ? "a longe antes" : "a perto antes"}`;
    const pedir = async (...outra: string[]) => via === "api"
      ? (await chamar("POST", "/api/lancamentos/antecipados", { conta_id: CARTAO, compras: [{ ...lida, data: dia(-1), valor: 3000, outra_compra: outra }] })).d
      : usar("lancar_antecipados", { conta_id: CARTAO, compras: [{ ...lida, data: dia(-1), valor_da_parcela: 30, outra_compra: outra }] });
    const com = (r: any) => [r.gravados.length, r.parecidas?.[0]?.com.map((c: any) => c.id)];
    for (const outra of [[], [l], [p]]) assert.deepEqual(com(await pedir(...outra)), [0, [p, l]], caso);
    // outra parecida lançada entre a pergunta e a resposta
    const nova = await lancarOutra(compra(-1, "10:02", 31, LOJA_LONGA));
    const surgiu = await pedir(p, l);
    assert.deepEqual([com(surgiu)[0], [...com(surgiu)[1]].sort()], [0, [l, p, nova.id].sort()], caso);
    const gravou = await pedir(l, nova.id, p), usados = gravou.confirmadas[0].diferente_de.map((c: any) => c.id);
    assert.deepEqual([gravou.gravados.length, usados.length], [1, 3], caso);
    for (let i = 0; i < 2; i++) assert.deepEqual((await pedir(...[...usados].reverse())).ja_existiam.map((c: any) => c.id), [gravou.gravados[0].id], caso); // repetida, em qualquer ordem
    assert.equal((await lancs()).length, 4, caso);
  }
});

test("editar duas vezes e repetir o print com o valor do meio não grava outra", async () => {
  const print = compra(-1, "10:00", 15, "Banca");
  const { gravados: [a] } = await lancar(print);
  for (const valor of [4000, 9000]) await chamar("PATCH", `/api/lancamentos/antecipados/${a.id}`, { valor });
  for (const valor of [1500, 4000, 9000]) assert.deepEqual((await lancar({ ...print, valor })).ja_existiam.map((l) => l.id), [a.id], String(valor));
});

test("sorteio: o banco cancela, recria e manda de novo; compra igual recomprada nunca soma em dobro, e o que falta somar está em dúvida", async () => {
  let semente = Number(process.env.SEMENTE ?? 41);
  const sorteio = (ate: number) => { semente = (semente * 1103515245 + 12345) % 2147483648; return Math.floor((semente / 2147483648) * ate); };
  const conta = { passos: 0, canceladas: 0, recompradas: 0, recriadas: 0, duvidas: 0 };
  const soma = () => (db.prepare("SELECT COALESCE(SUM(-valor_centavos), 0) / 100 AS s FROM lancamentos WHERE status IS NOT 'REMOVIDO' AND id <> 'antiga'").get() as { s: number }).s;
  const duvidas = () => (db.prepare("SELECT COUNT(*) AS n FROM antecipados WHERE conferir > 0").get() as { n: number }).n;
  for (let n = 0; n < Number(process.env.SORTEIO ?? 1500) / 50; n++) {
    db.exec("DELETE FROM lancamentos");
    type C = { d: number; hora: string | null; lancada: boolean; chegou: boolean; viva: boolean; o: ReturnType<typeof oficial> };
    const compras: C[] = [];
    let ids = 0;
    for (let d = -9; d <= -1; d++) {
      // até duas compras novas por dia, todas da mesma loja e valor; com hora, a horas diferentes. A que o banco manda sem hora foi lançada:
      // sem hora, a não lançada junta com a lançada do mesmo dia, e falta uma até a outra chegar (regra de antes, ver a spec)
      for (let i = sorteio(3); i > 0; i--) {
        const semHora = sorteio(6) === 0, hora = `${10 + i * 3}:${10 + sorteio(40)}`, id = `s${++ids}`;
        const c: C = { d, hora, lancada: semHora || sorteio(3) > 0, chegou: false, viva: true, o: oficial(id, d, semHora ? null : hora, 80, { nome: LOJA }) };
        if (compras.some((x) => !x.viva)) conta.recompradas++;
        compras.push(c);
        if (c.lancada) {
          const pedido = compra(d, hora, 80, "Loja Azul"), r = await lancar(pedido);
          assert.equal(r.gravados.length, 1);
        }
      }
      for (const c of compras) {
        if (!c.viva) continue;
        if (!c.chegou) c.chegou = sorteio(2) === 0;
        else if (sorteio(5) === 0) (c.viva = false, conta.canceladas++);
        else if (sorteio(5) === 0) (c.o = { ...c.o, id: `s${++ids}`, description: sorteio(2) ? LOJA : "OUTRO NOME" }, conta.recriadas++);
      }
      lista = [ANTIGA, ...compras.filter((c) => c.viva && c.chegou).map((c) => c.o)];
      await sync();
      // o certo: o que o banco mostra hoje, mais o lançado que ele ainda não mandou
      const certo = 80 * compras.filter((c) => c.viva && (c.chegou || c.lancada)).length, onde = `sequência ${n}, dia ${d}`;
      assert.ok(soma() <= certo, `${onde}: somou ${soma()}, certo ${certo}`);
      if (soma() < certo) assert.ok(duvidas() > 0, `${onde}: faltou somar sem avisar`);
      conta.passos++;
      conta.duvidas += duvidas();
    }
  }
  if (process.env.SORTEIO) console.log(conta);
  assert.ok(conta.canceladas && conta.recompradas && conta.recriadas && conta.duvidas);
});

test("migração 20: só acrescenta; as tabelas e linhas de antes ficam iguais", () => {
  const velha = new DatabaseSync(":memory:");
  const retrato = () => (velha.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE '%antecipados%' AND name NOT LIKE '%separados%' ORDER BY name").all() as { name: string; sql: string }[])
    .map((t) => [t.name, t.sql, t.sql?.startsWith("CREATE TABLE") ? velha.prepare(`SELECT * FROM "${t.name}"`).all() : null]);
  migrar(velha, MIGRACOES.slice(0, 19));
  velha.exec("INSERT INTO conexoes (item_id) VALUES ('i'); INSERT INTO contas (id, item_id, tipo) VALUES ('c', 'i', 'CREDIT'); INSERT INTO lancamentos (id, conta_id, data, valor_centavos) VALUES ('l', 'c', '2031-05-01', -100)");
  const antes = retrato();
  fs.mkdirSync(path.join(dir, "copias"), { recursive: true });
  migrar(velha, MIGRACOES.slice(0, 20));
  assert.deepEqual(retrato(), antes);
  assert.equal((velha.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 20);
  velha.close();
});
