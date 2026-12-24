// A fatura aberta de Contas do mês: o que já está nela, a parcela que falta, a compra adiada e o total informado. Base temporária, dados fictícios.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sis-financas-aberta-")), PORTA = 39335;
Object.assign(process.env, {
  PLUGGY_API_URL: "http://127.0.0.1:9", PLUGGY_CLIENT_ID: "x", PLUGGY_CLIENT_SECRET: "x",
  DB_PATH: path.join(dir, "t.db"), COPIAS_DIR: path.join(dir, "copias"), PORT: String(PORTA), SYNC_AUTO_HORAS: "0",
});
const { app } = await import("../src/server.js");
const { db } = await import("../src/db.js");
const { reaplicarRegras } = await import("../src/categorizar.js");
const { faturasDoCartao } = await import("../src/compromissos.js");
const { aumentosACaminho } = await import("../src/a-caminho.js");
const { faltasDosCartoes, parcelasPrevistas } = await import("../src/faltas.js");
const { criarServidor } = await import("../src/mcp.js");
const { somarMes } = await import("../src/ritmo.js");
after(async () => {
  await app.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------- funções puras: o ciclo aberto vai de 03/06 a 03/07 (vence 12/07) ----------------

const A = "380", H = "2031-06-25";
const faturas = [4, 5, 6].map((m) => ({ id: `k${m}`, vencimento: `2031-0${m}-12`, fechamento: `2031-0${m}-03`, total: 10000 }));
let n = 0;
const lanc = (data: string, valor: number, extra: object = {}) =>
  ({ id: `l${++n}`, data, valor, fatura_id: null as string | null, pagamento: 0, descricao: "compra", parcela: null as number | null, total_parcelas: null as number | null, ...extra });
const antiga = lanc("2031-04-20", -10000, { fatura_id: "k5" });
type Lanc = ReturnType<typeof lanc>;
const ver = (mes: string, lancados: Lanc[], o: { banco?: string | null; hoje?: string; fs?: typeof faturas; sobre?: Parameters<typeof faturasDoCartao>[8] } = {}) => {
  const hoje = o.hoje ?? H, todos = [antiga, ...lancados];
  // as previstas saem dos próprios lançamentos, como na base
  const futuras = parcelasPrevistas(todos.flatMap((l: any) => (l.total_parcelas > 1 ? [{ id: l.id, conta_id: "k", data: l.data, compra: l.compra, valor: -l.valor, parcela: l.parcela, total: l.total_parcelas }] : [])), hoje, "0000-00");
  return faturasDoCartao({ id: "k", nome: "Cartão", vencimento: "2031-07-12", banco: o.banco === undefined ? A : o.banco }, o.fs ?? faturas, todos, futuras, [], mes, hoje, hoje, o.sobre)[0];
};

test("parcela que falta: entra no ciclo dela, uma por fatura, e sai quando chega ou quando o banco já mandou as futuras", () => {
  const p = (parcela: number, data: string, extra: object = {}) => lanc(data, -2000, { parcela, total_parcelas: 4, compra: "2031-04-20", descricao: "Sofá", ...extra });
  const previstas = (mes: string, ls: Lanc[], o = {}) => (ver(mes, ls, o)?.parcelas ?? []).map((x) => [x.parcela, x.valor, x.prevista]);
  const segunda = p(2, "2031-05-20", { fatura_id: "k6" });
  assert.deepEqual([previstas("2031-07", [segunda]), previstas("2031-08", [segunda]), previstas("2031-06", [segunda])], [[[3, 2000, true]], [[4, 2000, true]], [[2, 2000, false]]]);
  assert.equal(ver("2031-07", [segunda]).valor, 2000);
  // chegou: a mesma, uma vez só
  assert.deepEqual([previstas("2031-07", [segunda, p(3, "2031-06-20")]), previstas("2031-08", [segunda, p(3, "2031-06-20")])], [[[3, 2000, false]], [[4, 2000, true]]]);
  // o banco já mandou as futuras
  assert.deepEqual(previstas("2031-07", [segunda, p(3, "2031-06-20"), p(4, "2031-07-20")]), [[3, 2000, false]]);
  // virou o mês e a do mês passado ainda não veio: continua na fatura aberta
  assert.deepEqual(previstas("2031-07", [segunda], { hoje: "2031-07-02" }), [[3, 2000, true]]);
  // fechou, com o total do banco: não se prevê nada nela, e a seguinte continua
  const fechou = [...faturas, { id: "k7", vencimento: "2031-07-12", fechamento: "2031-07-03", total: 9000 }];
  assert.deepEqual([previstas("2031-07", [segunda], { fs: fechou, hoje: "2031-07-05" }), previstas("2031-08", [segunda], { fs: fechou, hoje: "2031-07-05" })], [[], [[4, 2000, true]]]);

  // compra no 1º dia do ciclo de 03/06 a 05/07: a 2ª, um mês depois, cairia no mesmo ciclo pela data
  const longa = [...faturas.slice(0, 2), { ...faturas[2], fechamento: "2031-06-03" }, { id: "k7", vencimento: "2031-07-12", fechamento: "2031-07-05", total: null as unknown as number }];
  const primeira = lanc("2031-06-03", -500, { parcela: 1, total_parcelas: 3, compra: "2031-06-03" }), segundaDela = lanc("2031-07-03", -500, { parcela: 2, total_parcelas: 3, compra: "2031-06-03" });
  assert.deepEqual([previstas("2031-07", [primeira], { fs: longa }), previstas("2031-08", [primeira], { fs: longa })], [[[1, 500, false]], [[2, 500, true]]]);
  assert.deepEqual([previstas("2031-07", [primeira, segundaDela], { fs: longa }), previstas("2031-08", [primeira, segundaDela], { fs: longa })], [[[1, 500, false]], [[2, 500, false]]]);

  // quem só quer os meses seguintes continua sem ver a do mês
  const crua = [{ id: "x", conta_id: "k", data: "2031-05-20", compra: "2031-04-20", valor: 2000, parcela: 2, total: 4 }];
  assert.deepEqual([parcelasPrevistas(crua, H).map((x) => [x.mes, x.parcela]), parcelasPrevistas(crua, H, "0000-00").map((x) => [x.mes, x.parcela])],
    [[["2031-07", 4]], [["2031-06", 3], ["2031-07", 4]]]);
});

test("ciclo: a fatura que o banco prevê vale mais que o fechamento estimado, só na compra a confirmar do banco com a peça", () => {
  const noLimite = (status: string) => [lanc("2031-07-03", -700, { status, previsao: "2031-07" })];
  const valor = (l: Lanc[], banco: string | null = A) => ver("2031-07", l, { banco, hoje: "2031-07-04" })?.valor ?? 0;
  assert.deepEqual([valor(noLimite("PENDING")), valor(noLimite("POSTED")), valor(noLimite("PENDING"), "260"), valor(noLimite("POSTED"), "260")], [700, 0, 700, 0]);
  // sem a peça (há banco em que o campo é outra coisa) ou sem saber o banco, vale o dia: 04/07 já é da seguinte
  const depois = [lanc("2031-07-04", -700, { status: "PENDING", previsao: "2031-07" })];
  assert.deepEqual([valor(depois), valor(depois, "104"), valor(depois, null)], [700, 0, 0]);
});

test("compra adiada: soma na fatura seguinte até a nova cobrança chegar, e ela a substitui", () => {
  const compra = lanc("2031-05-20", -90000, { fatura_id: "k6", descricao: "Loja Azul   .CIDADE  BRA" }), credito = lanc("2031-05-22", 90000, { fatura_id: "k6", descricao: "CREDITO PULA COMPRA" });
  const dela = (ls: Lanc[], o = {}, mes = "2031-07") => { const f = ver(mes, ls, o); return f ? [f.valor, f.adiadas.length] : null; };
  assert.deepEqual([dela([compra, credito]), dela([compra, credito], {}, "2031-08"), dela([compra, credito], { banco: "260" }), dela([compra, credito], { banco: null })], [[90000, 1], [10000, 0], [0, 0], [0, 0]]);
  // chega com a data do crédito, de um ciclo já fechado: é desta fatura mesmo sem a ligação, e com ela
  const fin = lanc("2031-05-22", -90000, { descricao: "FIN Loja Azul   .CIDADE" });
  assert.deepEqual([dela([compra, credito, fin]), dela([compra, credito, { ...fin, fatura_id: "k7" }], { fs: [...faturas, { id: "k7", vencimento: "2031-07-12", fechamento: "2031-07-03", total: null }] })], [[90000, 0], [90000, 0]]);
  // adiada dentro da aberta: sai dela e entra na que vem
  const aberta = [lanc("2031-06-10", -5000, { descricao: "Loja Verde" }), lanc("2031-06-12", 5000, { descricao: "CREDITO PULA COMPRA" }), lanc("2031-06-13", -300)];
  assert.deepEqual([dela(aberta), ver("2031-08", aberta).comprometido], [[300, 0], 5000]);
  // sem a compra, ou com uma cobrança do mesmo valor e de outro nome: não é certo, fica como está
  assert.deepEqual([dela([credito]), dela([compra, credito, { ...fin, descricao: "FIN Outra Loja" }])], [[0, 0], [0, 0]]);
});

/** A volta que não casa, para uma compra de 900,00 adiada com crédito em `credito`: [dia, valor, parcelas], a data em dias depois dele. */
const NAO_CASAM: [string, number, number, number][] = [["1 centavo", 0, -90001, 1], ["juros", 0, -90300, 1], ["parcelada", 0, -30000, 3], ["antes da compra", -3, -90000, 1], ["fora do prazo", 76, -90000, 1]];

/** FIN com nome que não é de nenhuma compra adiada: [caso, dias depois do crédito, valor, parcelas, desfaz o par]. A compra é de 5 dias antes. */
const DESCONHECIDOS: [string, number, number, number, boolean][] = [
  ["pequeno", 0, -5000, 1, false], ["maior", 0, -99001, 1, false], ["anterior à compra", -6, -90000, 1, false], ["parcelado e maior", 0, -90000, 3, false], ["2 centavos a menos", 0, -89998, 1, false],
  ["igual", 0, -90000, 1, true], ["1 centavo a menos", 0, -89999, 1, true], ["com juros", 0, -90300, 1, true], ["10% a mais", 0, -99000, 1, true], ["em parcelas", 0, -30000, 3, true], ["em parcelas, com centavos", 0, -12857, 7, true],
];

test("compra adiada com volta que não casa: não soma ao lado dela, e a outra adiada continua", () => {
  const nova = { fatura_id: "k7" }, fs = [...faturas, { id: "k7", vencimento: "2031-07-12", fechamento: "2031-07-03", total: null as unknown as number }];
  const adiada = (nome: string, valor: number) => [lanc("2031-05-20", -valor, { fatura_id: "k6", descricao: `${nome}   .CIDADE  BRA` }), lanc("2031-05-22", valor, { fatura_id: "k6", descricao: "CREDITO PULA COMPRA" })];
  const azul = adiada("Loja Azul", 90000), verde = adiada("Loja Verde", 5000);
  for (const [caso, dias, valor, vezes] of NAO_CASAM) {
    const dia = new Date(Date.parse("2031-05-22") + dias * 86_400_000).toISOString().slice(0, 10);
    // as parcelas todas nesta fatura, para ver a soma inteira
    const fins = Array.from({ length: vezes }, (_, i) => lanc(dia, valor, { ...nova, descricao: "FIN Loja Azul   .CIDADE", ...(vezes > 1 && { parcela: i + 1, total_parcelas: vezes, compra: dia }) }));
    const so = ver("2031-07", [...azul, ...fins], { fs }), duas = ver("2031-07", [...azul, ...verde, ...fins], { fs });
    assert.deepEqual([so.valor, so.adiadas.length], [-valor * vezes, 0], caso);
    assert.deepEqual([duas.valor, duas.adiadas], [-valor * vezes + 5000, [{ descricao: "Loja Verde   .CIDADE  BRA", valor: 5000 }]], caso);
  }
  for (const [caso, dias, valor, vezes, desfaz] of DESCONHECIDOS) {
    const dia = new Date(Date.parse("2031-05-25") + dias * 86_400_000).toISOString().slice(0, 10);
    const compra = [lanc("2031-05-20", -90000, { fatura_id: "k6", descricao: "Loja Azul" }), lanc("2031-05-25", 90000, { fatura_id: "k6", descricao: "CREDITO PULA COMPRA" })];
    const fins = Array.from({ length: vezes }, (_, i) => lanc(dia, valor, { ...nova, descricao: "FIN Outra", ...(vezes > 1 && { parcela: i + 1, total_parcelas: vezes, compra: dia }) }));
    const f = ver("2031-07", [...compra, ...fins], { fs });
    assert.deepEqual([f.valor, f.adiadas.length], [-valor * vezes + (desfaz ? 0 : 90000), desfaz ? 0 : 1], caso);
  }
  // as duas voltaram, uma certa e outra não
  const certa = lanc("2031-05-22", -5000, { ...nova, descricao: "FIN Loja Verde" }), errada = lanc("2031-05-22", -90300, { ...nova, descricao: "FIN Loja Azul" });
  assert.deepEqual([ver("2031-07", [...azul, ...verde, certa, errada], { fs }).valor, ver("2031-07", [...azul, ...verde, certa], { fs }).valor], [95300, 95000]);
});

test("a caminho: só a parte do ciclo aberto; média e recorrentes ficam de referência", () => {
  const sobre = { aCaminho: [{ desde: "2031-06-01", dia: "2031-06-02", soma: 100 }, { desde: "2031-06-19", dia: "2031-06-20", soma: 200 }, { desde: "2031-06-23", dia: "2031-06-24", soma: 0 }] };
  const f = ver("2031-07", [lanc("2031-06-10", -1000)], { sobre });
  assert.deepEqual([f.valor, f.a_caminho, f.ate_agora, f.estimada, f.referencia], [1200, 200, true, false, { media: 10000, recorrentes: 0 }]);
  assert.deepEqual([ver("2031-08", [], { sobre }).a_caminho, ver("2031-08", [], { sobre }).ate_agora], [0, false]);
});

test("total informado: substitui o cálculo, soma só compra feita depois e mostra o que falta explicar", () => {
  const informadas = [{ mes: "2031-07", valor: 50000, visto_em: "2031-06-20 12:00" }];
  const antes = lanc("2031-06-10", -30000);
  const ler = (ls: Lanc[], sobre = {}, o = {}) => { const f = ver("2031-07", [antes, ...ls], { ...o, sobre: { informadas, ...sobre } }); return [f.valor, f.informada?.depois, f.informada?.falta_explicar]; };
  assert.deepEqual(ler([]), [50000, 0, 20000]);
  assert.deepEqual(ler([lanc("2031-06-20", -700, { feita_em: "2031-06-20 12:01" })]), [50700, 700, 20000]);
  // de antes e atrasada, do próprio dia sem hora, parcela e crédito: já estavam no total
  assert.deepEqual(ler([lanc("2031-06-20", -700, { feita_em: "2031-06-20 11:59" })]), [50000, 0, 19300]);
  assert.deepEqual(ler([lanc("2031-06-20", -700, { feita_em: "2031-06-20" })]), [50000, 0, 19300]);
  assert.deepEqual(ler([lanc("2031-06-22", -700, { parcela: 3, total_parcelas: 3, compra: "2031-04-22" }), lanc("2031-06-23", 200)]), [50000, 0, 19500]);
  assert.deepEqual(ler([], { aCaminho: [{ desde: "2031-06-20", dia: "2031-06-20", soma: 100 }, { desde: "2031-06-21", dia: "2031-06-21", soma: 50 }] }), [50050, 50, 19900]);
  // o limite ficou parado de antes do informado até depois dele: o aumento pode ser de compra que já estava no total
  const limite = (saldos: number[]) => ({ aCaminho: aumentosACaminho(saldos.map((saldo, i) => ({ data: `2031-06-${18 + i}`, saldo })), [], [], H) });
  assert.deepEqual(ler([], limite([30000, 30000, 30000, 30000, 30000, 40000])), [50000, 0, 10000]);
  assert.deepEqual(ler([], limite([30000, 30000, 30000, 35000, 35000, 45000])), [60000, 10000, 15000]);
  assert.deepEqual(ler([lanc("2031-06-11", -30000)]), [50000, 0, -10000]); // o app conhece mais
  // o banco mandou o total: vale o dele; e o informado de outro mês não mexe nesta
  assert.deepEqual(ler([], {}, { fs: [...faturas, { id: "k7", vencimento: "2031-07-12", fechamento: "2031-07-03", total: 61000 }], hoje: "2031-07-05" }), [61000, undefined, undefined]);
  assert.deepEqual(ler([], { informadas: [{ ...informadas[0], mes: "2031-08" }] }), [30000, undefined, undefined]);
});

// ---------------- na base: categoria, totais, rota e MCP ----------------

const chamar = async (metodo: string, url: string, corpo?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${PORTA}${url}`, { method: metodo, headers: corpo === undefined ? {} : { "content-type": "application/json" }, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
  return { status: r.status, d: (await r.json()) as any };
};
const pegar = async (url: string) => (await chamar("GET", url)).d;
const hoje = (db.prepare("SELECT date('now','localtime') AS d").get() as { d: string }).d;
const dia = (d: number) => new Date(Date.parse(hoje) + d * 86_400_000).toISOString().slice(0, 10);
const categoria = (nome: string) => (db.prepare("SELECT id FROM categorias WHERE nome = ?").get(nome) as { id: number }).id;
let nConta = 0;
const novoCartao = (banco: string | null, pessoa = "PF") => {
  const id = `00000000-0000-4000-8000-${String(++nConta).padStart(12, "0")}`, item = `item-${nConta}`;
  db.prepare("INSERT INTO conexoes (item_id, conector, banco, status, status_execucao, atualizado_pluggy) VALUES (?, 'x', ?, 'UPDATED', 'SUCCESS', ?)").run(item, banco, new Date().toISOString());
  db.prepare("INSERT INTO sincronizacoes (item_id, inicio, fim) VALUES (?, '2020-01-01', '2020-01-01')").run(item);
  db.prepare("INSERT INTO contas (id, item_id, tipo, nome, pessoa, saldo_centavos, atualizado_em) VALUES (?, ?, 'CREDIT', ?, ?, 0, datetime('now','localtime'))").run(id, item, `Cartão ${nConta}`, pessoa);
  return id;
};
const grava = (conta: string, id: string, data: string, valor: number, descricao: string, extra: Record<string, string | number> = {}) => {
  const c = { id, conta_id: conta, data, valor_centavos: valor, descricao_original: descricao, descricao, status: "POSTED", categoria_pluggy: "Shopping", bruto: JSON.stringify({ date: `${data}T15:00:00.000Z` }), ...extra };
  db.prepare(`INSERT INTO lancamentos (${Object.keys(c).join(",")}) VALUES (${Object.keys(c).map(() => "?").join(",")})`).run(...Object.values(c));
};
const [doCliente, doServidor] = InMemoryTransport.createLinkedPair();
await criarServidor(`http://127.0.0.1:${PORTA}`).connect(doServidor);
const cliente = new Client({ name: "teste", version: "0" });
await cliente.connect(doCliente);
const usar = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await cliente.callTool({ name, arguments: args })) as any;
  return r.isError ? { erro: r.content[0].text as string } : JSON.parse(r.content[0].text);
};

test("Pula Compra: a compra é gasto uma vez, no mês dela; crédito e volta saem juntos, só no par certo e sem mexer no que é à mão", async () => {
  const gasto = async (mes: string) => (await pegar(`/api/resumo?mes=${mes}`)).saidas;
  const nomes = () => Object.fromEntries((db.prepare("SELECT l.id, c.nome FROM lancamentos l LEFT JOIN categorias c ON c.id = l.categoria_id ORDER BY l.id").all() as { id: string; nome: string }[]).map((l) => [l.id, l.nome]));
  const limpar = () => db.prepare("DELETE FROM lancamentos").run();
  const par = (conta: string, extra: Record<string, string | number> = {}) => {
    grava(conta, "compra", "2030-03-28", -90000, "LOJA AZUL               .CIDADE   BRA");
    grava(conta, "credito", "2030-04-02", 90000, "CREDITO PULA COMPRA", extra);
  };
  const volta = (conta: string, extra: Record<string, string | number> = {}) => {
    grava(conta, "fin", "2030-04-02", -90000, "FIN LOJA AZUL               .CIDADE", extra);
    grava(conta, "iof", "2030-04-02", -230, "IOF ADICIONAL PARCELADO", { categoria_pluggy: "Tax on financial operations" });
  };
  const a = novoCartao("380");
  par(a);
  assert.deepEqual([reaplicarRegras().length, nomes().credito, await gasto("2030-03"), await gasto("2030-04")], [2, "Transferência entre contas", 90000, 0]);
  volta(a);
  reaplicarRegras();
  assert.deepEqual([nomes().fin, nomes().iof, nomes().compra], ["Transferência entre contas", "Impostos e taxas", "Compras"]);
  assert.deepEqual([await gasto("2030-03"), await gasto("2030-04"), reaplicarRegras().length], [90000, 230, 0]);
  // regra do usuário com o nome da loja não separa as pernas
  db.prepare("INSERT INTO regras (padrao, categoria_id) VALUES ('loja azul', ?)").run(categoria("Lazer"));
  reaplicarRegras();
  assert.deepEqual([nomes().compra, nomes().fin, await gasto("2030-04")], ["Lazer", "Transferência entre contas", 230]);
  db.prepare("DELETE FROM regras WHERE padrao = 'loja azul'").run();

  // uma perna decidida à mão que ainda conta: nenhuma das duas sai, e a soma continua com a compra uma vez
  for (const qual of ["credito", "fin"]) {
    limpar();
    par(a, qual === "credito" ? { categoria_id: categoria("Lazer"), categoria_manual: 1 } : {});
    volta(a, qual === "fin" ? { categoria_id: categoria("Lazer"), categoria_manual: 1 } : {});
    reaplicarRegras();
    assert.deepEqual([nomes()[qual], nomes()[qual === "fin" ? "credito" : "fin"], await gasto("2030-03"), await gasto("2030-04")], ["Lazer", "Compras", 90000, 230]);
  }
  // uma perna já ignorada: a outra sai também
  limpar(); par(a, { ignorado: 1 }); volta(a); reaplicarRegras();
  assert.deepEqual([nomes().fin, await gasto("2030-03") + await gasto("2030-04")], ["Transferência entre contas", 90230]);
  // crédito sem a compra; volta de outra loja; outro banco e banco que ainda não se sabe: como estava
  limpar(); grava(a, "credito", "2030-04-02", 90000, "CREDITO PULA COMPRA"); reaplicarRegras();
  assert.equal(nomes().credito, "Compras");
  limpar(); par(a); grava(a, "fin", "2030-04-02", -90000, "FIN OUTRA LOJA"); reaplicarRegras();
  assert.deepEqual([nomes().credito, nomes().fin], ["Compras", "Compras"]);
  for (const banco of ["260", null]) {
    limpar(); const outro = novoCartao(banco); par(outro); volta(outro); reaplicarRegras();
    assert.deepEqual([nomes().credito, nomes().fin], ["Compras", "Compras"], String(banco));
  }
  // a volta que não casa: a compra conta uma vez, e a outra adiada (que casa, ou ainda não voltou) segue no par dela
  const total = async () => { let s = 0; for (const m of ["2030-03", "2030-04", "2030-05", "2030-06"]) s += await gasto(m); return s; };
  for (const [caso, dias, valor, vezes] of NAO_CASAM) for (const outra of ["nenhuma", "esperando", "voltou"]) {
    limpar(); par(a);
    const quando = new Date(Date.parse("2030-04-02") + (dias === -3 ? -6 : dias) * 86_400_000).toISOString().slice(0, 10); // 1 dia antes da compra
    for (let i = 1; i <= vezes; i++) grava(a, `fin${i}`, vezes > 1 ? `2030-0${3 + i}-02` : quando, valor, "FIN LOJA AZUL", vezes > 1 ? { parcela: i, total_parcelas: vezes } : {});
    if (outra !== "nenhuma") {
      grava(a, "compraB", "2030-03-29", -5000, "LOJA VERDE"); grava(a, "creditoB", "2030-04-02", 5000, "CREDITO PULA COMPRA");
      if (outra === "voltou") grava(a, "finB", "2030-04-02", -5000, "FIN LOJA VERDE");
    }
    reaplicarRegras();
    assert.deepEqual([await total(), nomes().credito, nomes().fin1, nomes().creditoB], [-valor * vezes + (outra === "nenhuma" ? 0 : 5000), "Compras", "Compras", outra === "nenhuma" ? undefined : "Transferência entre contas"], `${caso}, ${outra}`);
  }
  for (const [caso, dias, valor, vezes, desfaz] of DESCONHECIDOS) {
    limpar(); par(a); // a compra é de 5 dias antes do crédito
    const quando = new Date(Date.parse("2030-04-02") + dias * 86_400_000).toISOString().slice(0, 10);
    for (let i = 1; i <= vezes; i++) grava(a, `fin${i}`, quando, valor, "FIN OUTRA", vezes > 1 ? { parcela: i, total_parcelas: vezes } : {});
    reaplicarRegras();
    assert.deepEqual([await total(), nomes().credito], [-valor * vezes + (desfaz ? 0 : 90000), desfaz ? "Compras" : "Transferência entre contas"], caso);
  }
  // duas compras iguais, um crédito: um par só
  limpar(); par(a); grava(a, "compra2", "2030-03-29", -90000, "LOJA AZUL               .CIDADE   BRA"); volta(a); reaplicarRegras();
  assert.deepEqual([await gasto("2030-03"), await gasto("2030-04")], [180000, 230]);
  limpar();
});

test("na API e no MCP: a fatura aberta, o total informado (trocar, apagar, recusas) e nada muda no Resumo", async () => {
  const cartao = novoCartao("380"), pj = novoCartao("380", "PJ"), venc = dia(-3), mes = somarMes(venc.slice(0, 7), 1);
  for (const c of [cartao, pj]) {
    db.prepare("INSERT INTO faturas (id, conta_id, vencimento, total_centavos, bruto) VALUES (?,?,?,?,?)").run(`f-${c}`, c, venc, 8000, JSON.stringify({ billClosingDate: `${dia(-10)}T00:00:00.000Z` }));
    grava(c, `velha-${c}`, dia(-20), -8000, "Antiga", { fatura_id: `f-${c}` });
  }
  grava(cartao, "nova", dia(-5), -3000, "Mercado Azul");
  // adiada na fatura que fechou: já é gasto dela, volta nesta e não é "ainda não apareceu"
  grava(cartao, "adiada", dia(-15), -40000, "Loja Verde", { fatura_id: `f-${cartao}` });
  grava(cartao, "credito", dia(-13), 40000, "CREDITO PULA COMPRA", { fatura_id: `f-${cartao}` });
  db.prepare("UPDATE contas SET saldo_centavos = 51000 WHERE id = ?").run(cartao); // 8.000 da fatura + 3.000 + 40.000
  reaplicarRegras();
  assert.equal(faltasDosCartoes(hoje).get(cartao)!.nao_apareceu, 0);
  const linha = async () => (await pegar(`/api/compromissos?mes=${mes}`)).linhas.find((l: any) => l.conta_id === cartao);
  const resumos = async () => JSON.stringify(await Promise.all([dia(0).slice(0, 7), dia(-20).slice(0, 7)].flatMap((m) => [pegar(`/api/resumo?mes=${m}`), pegar(`/api/orcamento?mes=${m}`), pegar(`/api/ritmo?mes=${m}`)])));
  const antes = await resumos(), f = await linha();
  assert.deepEqual([f.valor, f.ate_agora, f.estimada, f.adiadas, f.referencia, f.informada], [43000, true, false, [{ descricao: "Loja Verde", valor: 40000 }], { media: 8000, recorrentes: 0 }, null]);

  const url = `/api/compromissos/faturas/${cartao}/${mes}`;
  const gravou = await chamar("PUT", url, { valor: 50000 });
  assert.deepEqual([gravou.status, gravou.d.valor, gravou.d.informada.falta_explicar, gravou.d.informada.visto_em.slice(0, 10)], [200, 50000, 7000, hoje]);
  const c = await pegar(`/api/compromissos?mes=${mes}`);
  assert.deepEqual([c.total, c.falta], [50000, 50000]);
  const ano = await pegar(`/api/compromissos/ano?ano=${mes.slice(0, 4)}`);
  assert.equal(ano.linhas.find((l: any) => l.id === `f|${cartao}`).meses[Number(mes.slice(5)) - 1][0].valor, 50000);
  // troca pelo MCP, com o momento: a compra feita depois soma
  const doMcp = await usar("informar_fatura", { conta_id: cartao, mes, valor: 450.5, visto_em: `${dia(-6)} 09:00` });
  assert.deepEqual([doMcp.valor, doMcp.informada], [480.5, { valor: 450.5, visto_em: `${dia(-6)} 09:00`, compras_depois: 30, falta_explicar: 50.5 }]);
  const naLista = (await usar("compromissos_do_mes", { mes })).compromissos.find((l: any) => l.ate_agora);
  assert.deepEqual([naLista.valor, naLista.so_referencia, naLista.compras_adiadas, "conta_id" in naLista, "banco_nao_mandou_a_fatura" in naLista],
    [480.5, { media_das_3_ultimas: 80, recorrentes_que_ainda_vem: 0 }, [{ descricao: "Loja Verde", valor: 400 }], false, false]);

  // antecipado depois do momento informado soma, pela hora dele; o de antes já estava no total
  const lancou = await chamar("POST", "/api/lancamentos/antecipados", { conta_id: cartao, compras: [
    { data: dia(-6), hora: "09:30", valor: 1000, descricao: "Padaria Teste" }, { data: dia(-6), hora: "08:30", valor: 500, descricao: "Banca Teste" }] });
  assert.equal(lancou.status, 200, JSON.stringify(lancou.d));
  assert.deepEqual([(await linha()).valor, (await linha()).informada.falta_explicar], [49050, 4550]);
  db.prepare("DELETE FROM lancamentos WHERE id LIKE 'antecipado-%'").run();

  // recusas: futuro, de antes de abrir, dia que não existe, zero, campo a mais, fatura fechada, a que não abriu e PJ
  const status = async (u: string, corpo: object) => (await chamar("PUT", u, corpo)).status;
  assert.deepEqual([
    await status(url, { valor: 1, visto_em: `${dia(2)} 10:00` }), await status(url, { valor: 1, visto_em: `${dia(-12)} 10:00` }), await status(url, { valor: 1, visto_em: "2031-02-30 10:00" }),
    await status(url, { valor: 0 }), await status(url, { valor: 1, pago: true }), await status(`/api/compromissos/faturas/${cartao}/${venc.slice(0, 7)}`, { valor: 1 }),
    await status(`/api/compromissos/faturas/${cartao}/${somarMes(mes, 2)}`, { valor: 1 }), await status(`/api/compromissos/faturas/${pj}/${mes}`, { valor: 1 }),
  ], Array(8).fill(400));
  assert.equal((await linha()).valor, 48050);
  assert.equal(await resumos(), antes); // lente de caixa: nada disto soma em outro lugar

  assert.deepEqual(await usar("informar_fatura", { conta_id: cartao, mes, valor: null }), { ok: true });
  assert.deepEqual([(await linha()).valor, (await linha()).informada], [43000, null]);
});
