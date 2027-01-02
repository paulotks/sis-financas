// Verificação com uma Pluggy falsa e base temporária: nunca usa as credenciais nem a base reais.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ITEM = "11111111-1111-4111-8111-111111111111";
const ITEM2 = "22222222-2222-4222-8222-222222222222";
const CARTAO = "33333333-3333-4333-8333-333333333333";
const dia = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const tx = (id: string, d: number, extra: object = {}) => ({
  id, accountId: CARTAO, date: `${dia(d)}T03:00:00.000Z`, description: `compra ${id}`, amount: 10, type: "DEBIT", status: "POSTED", ...extra,
});

let paginas: object[][] = [];
let urls: string[] = [];
let proximoForcado: string | null = null;
let contasFalsas: object[] = [{ id: CARTAO, type: "CREDIT", name: "Cartão" }];
let porPagina: Record<string, object[][]> = {}; // "/bills" e "/investments", uma lista por página
let falhas: Record<string, number> = {}; // caminho -> HTTP de erro
const EM_DIA = { status: "UPDATED", executionStatus: "SUCCESS", statusDetail: null };
let situacao: object = EM_DIA; // o que o item diz da última atualização do banco
const falsa = http.createServer((req, res) => {
  const u = new URL(req.url!, "http://x");
  const ok = (d: unknown) => res.setHeader("content-type", "application/json").end(JSON.stringify(d));
  if (u.pathname === "/auth") return ok({ apiKey: "falsa" });
  if (falhas[u.pathname]) return res.writeHead(falhas[u.pathname]).end("{}");
  if (u.pathname.startsWith("/items/")) {
    const id = u.pathname.split("/")[2];
    return void setTimeout(() => ok({ id, connector: { id: 1, name: `Banco ${id[0]}` }, ...situacao }), 20);
  }
  const lista = u.pathname === "/accounts" ? [u.searchParams.get("itemId") === ITEM ? contasFalsas : []] : porPagina[u.pathname];
  if (lista) {
    const page = Number(u.searchParams.get("page") ?? 1);
    return ok({ page, totalPages: lista.length, results: lista[page - 1] ?? [] });
  }
  if (u.pathname === "/v2/transactions") {
    urls.push(req.url!);
    const n = Number(u.searchParams.get("after") ?? 0);
    if (!paginas[n]) return res.writeHead(400).end("{}"); // cursor inválido
    const next = n + 1 < paginas.length ? `?accountId=${CARTAO}&after=${n + 1}` : null; // formato da documentação
    return ok({ results: paginas[n], next: proximoForcado ?? next });
  }
  return ok({ results: [] });
});
await new Promise<void>((r) => falsa.listen(0, "127.0.0.1", r));

const PORTA = 39333;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sis-financas-"));
Object.assign(process.env, {
  PLUGGY_API_URL: `http://127.0.0.1:${(falsa.address() as { port: number }).port}`,
  PLUGGY_CLIENT_ID: "x",
  PLUGGY_CLIENT_SECRET: "x",
  DB_PATH: path.join(dir, "t.db"),
  COPIAS_DIR: path.join(dir, "copias"), // sem isto, um .env com a pasta real faria o teste girar as cópias de verdade
  PORT: String(PORTA),
  SYNC_DIAS_INICIAIS: "365",
  SYNC_AUTO_HORAS: "0", // a automática sincronizaria no meio dos testes
  ORIGEM_EXTERNA: "https://app.exemplo.com", // .env não sobrescreve o que já está no ambiente
});
const { app } = await import("../src/server.js");
const { copiaDoDia, db, migrar, MIGRACOES, transacao } = await import("../src/db.js");
const { env } = await import("../src/env.js");
const { datarParcelas, sincronizar, sincronizarAtualizados } = await import("../src/sync.js");
const { reaplicarRegras, sugerirCategoria } = await import("../src/categorizar.js");
const { detectarRecorrentes, mesSeguinte, chaveDe } = await import("../src/recorrentes.js");
const { criarServidor } = await import("../src/mcp.js");
const { dataDaParcela, fechamentoAbreOSeguinte, totalDaFatura } = await import("../src/adaptadores.js");
const { casar, faturaManual, faturasDoCartao, linhasDeManuais, linhasDeRecorrentes, montarAno, normalizarTexto } = await import("../src/compromissos.js");
const { faturasQueNaoFecham, menosDias, naoApareceu, pagamentosSemFatura, parcelasPrevistas, previstas: parcelasQueVem } = await import("../src/faltas.js");
const { aumentosACaminho, maisDias } = await import("../src/a-caminho.js");
const { diaEm, faltaParaMetas, inicioDaAnalise, mediana, nivelDo, projetar, projetarMes, somarMes } = await import("../src/ritmo.js");
const { chegaEm, precisaPorMes } = await import("../src/metas.js");
const { lerDinheiro, sugerirPadrao } = await import("../../web/src/lib/api.js"); // funções puras do front

after(async () => {
  await app.close();
  falsa.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const ids = () => (db.prepare("SELECT id FROM lancamentos ORDER BY id").all() as { id: string }[]).map((r) => r.id);
const mov = (descricao_original: string, categoria_pluggy: string) => ({ descricao_original, categoria_pluggy, valor_centavos: -100, conta_id: CARTAO });
const lanc = (id: string) => db.prepare("SELECT * FROM lancamentos WHERE id = ?").get(id) as Record<string, unknown>;
const sync = async () => {
  const [r] = await sincronizar(ITEM);
  assert.equal(r.erro, undefined);
  return r;
};
const chamar = (metodo: string, url: string, corpo?: unknown, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; d: any }>((ok, falha) => {
    const r = http.request({ host: "127.0.0.1", port: PORTA, method: metodo, path: url, headers: { ...(corpo === undefined ? {} : { "content-type": "application/json" }), ...headers } }, (res) => {
      let t = "";
      res.on("data", (c) => (t += c)).on("end", () => ok({ status: res.statusCode!, d: t ? JSON.parse(t) : null }));
    });
    r.on("error", falha).end(corpo === undefined ? undefined : JSON.stringify(corpo));
  });

test("segue o cursor `next` até a última página", async () => {
  paginas = [[tx("a", -3)], [tx("b", -20)], [tx("c", -100)]];
  assert.equal((await sync()).novos, 3);
  assert.deepEqual(ids(), ["a", "b", "c"]);
});

test("parcela futura não esconde compra nova, nem lançamento que chega atrasado", async () => {
  paginas = [[tx("futura", 200, { status: "PENDING" }), tx("a", -3), tx("b", -20), tx("c", -100)]];
  await sync();
  urls = [];
  await sync();
  assert.ok(new URL(urls[0], "http://x").searchParams.get("dateFrom")! <= dia(-300));
});

test("falha no meio da paginação não grava metade do histórico", async () => {
  const antes = ids();
  paginas = [[tx("z", -1)]];
  proximoForcado = `?accountId=${CARTAO}&after=9`; // página que não existe
  const [r] = await sincronizar(ITEM);
  proximoForcado = null;
  assert.match(r.erro ?? "", /HTTP 400/);
  assert.deepEqual(ids(), antes);
});

test("a chave da Pluggy nunca vai para outro host", async () => {
  proximoForcado = "http://exemplo.invalid/v2/transactions?after=1";
  const [r] = await sincronizar(ITEM);
  proximoForcado = null;
  assert.match(r.erro ?? "", /fora da Pluggy/);
});

test("lançamento recriado com outro id não conta em dobro e herda a edição", async () => {
  db.prepare("UPDATE lancamentos SET categoria_id = 3, categoria_manual = 1, notas = 'minha nota' WHERE id = 'a'").run();
  db.prepare("UPDATE lancamentos SET notas = 'sem par' WHERE id = 'b'").run();
  // 'a' virou 'a2' (mesma descrição e valor, outra data). Sumiram: 'b' (editado, sem substituto), 'c' (antigo) e 'futura' (sem edição).
  paginas = [[tx("a2", -2, { description: "compra a" }), tx("velho", -200)]];
  await sync();
  assert.deepEqual(ids(), ["a2", "b", "c", "velho"]);
  assert.deepEqual([lanc("a2").categoria_id, lanc("a2").categoria_manual, lanc("a2").notas], [3, 1, "minha nota"]);
});

test("editado que some sem substituto fica guardado, não soma e volta se o banco devolver", async () => {
  const saidas = async (mes: string) => (await chamar("GET", `/api/resumo?mes=${mes}`)).d.saidas as number;
  assert.equal(lanc("b").status, "REMOVIDO");
  const mes = dia(-20).slice(0, 7);
  const sem = await saidas(mes);
  paginas = [[tx("a2", -2, { description: "compra a" }), tx("velho", -200), tx("b", -20)]];
  await sync();
  assert.deepEqual([lanc("b").status, lanc("b").notas], ["POSTED", "sem par"]);
  assert.equal(await saidas(mes), sem + 1000);
});

test("substituto com valor ajustado (IOF, câmbio) não conta em dobro", async () => {
  paginas = [[...paginas[0], tx("p", -5, { status: "PENDING", description: "dolar" })]];
  await sync();
  db.prepare("UPDATE lancamentos SET categoria_id = 11, categoria_manual = 1 WHERE id = 'p'").run();
  paginas = [[...paginas[0].slice(0, -1), tx("p2", -5, { description: "dolar", amount: 11 })]];
  await sync();
  assert.ok(!ids().includes("p"));
  assert.deepEqual([lanc("p2").categoria_id, lanc("p2").valor_centavos], [11, -1100]);
  assert.equal((await sync()).atualizados, 0); // nada mudou
  paginas = [paginas[0].slice(0, -1)];
  await sync();
});

test("resposta vazia do banco não apaga nada", async () => {
  const antes = ids();
  paginas = [[]];
  await sync();
  assert.deepEqual(ids(), antes);
});

test("saldo, limite e total de fatura que vêm nulos mantêm o último conhecido, e dá para saber de quando é o saldo", async () => {
  const cartao = (balance: number | null, creditLimit: number | null) => [{ id: CARTAO, type: "CREDIT", name: "Cartão", balance, creditData: { creditLimit, availableCreditLimit: creditLimit } }];
  const ler = () => {
    const c = db.prepare("SELECT * FROM contas WHERE id = ?").get(CARTAO) as any;
    const f = db.prepare("SELECT total_centavos AS t FROM faturas WHERE id = 'fx'").get() as any;
    const i = db.prepare("SELECT saldo_centavos AS s FROM investimentos WHERE id = 'ix'").get() as any;
    return { valores: [c.saldo_centavos, c.limite_centavos, c.limite_disponivel_centavos, f.t, i.s], lidoEm: c.atualizado_em };
  };
  contasFalsas = cartao(150, 1000);
  porPagina = { "/bills": [[{ id: "fx", totalAmount: 80 }]], "/investments": [[{ id: "ix", balance: 50 }]] };
  await sync();
  assert.deepEqual(ler().valores, [15000, 100000, 100000, 8000, 5000]);
  db.prepare("UPDATE contas SET atualizado_em = '2026-01-01' WHERE id = ?").run(CARTAO);
  contasFalsas = cartao(null, null);
  porPagina = { "/bills": [[{ id: "fx", totalAmount: null }]], "/investments": [[{ id: "ix", balance: null, amount: null }]] };
  await sync();
  assert.deepEqual(ler(), { valores: [15000, 100000, 100000, 8000, 5000], lidoEm: "2026-01-01" });
  contasFalsas = cartao(0, 0); // zero é valor, não falta
  await sync();
  assert.deepEqual(ler().valores.slice(0, 3), [0, 0, 0]);
  assert.notEqual(ler().lidoEm, "2026-01-01");
});

test("contas, faturas e investimentos são lidos até a última página", async () => {
  porPagina = {
    "/bills": [[{ id: "f1", totalAmount: 1 }], [{ id: "f2", totalAmount: 2 }], [{ id: "f3", totalAmount: 3 }]],
    "/investments": [[{ id: "i1", balance: 1 }], [{ id: "i2", balance: 2 }]],
  };
  assert.equal((await sync()).investimentos, 2);
  const n = (tabela: string, ids: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${tabela} WHERE id IN (${ids})`).get() as { n: number }).n;
  assert.deepEqual([n("faturas", "'f1','f2','f3'"), n("investimentos", "'i1','i2'")], [3, 2]);
});

test("falha ao ler faturas ou investimentos aparece como erro, sem custar os lançamentos; 404 é banco sem o produto", async () => {
  const erroSalvo = () => (db.prepare("SELECT erro FROM conexoes WHERE item_id = ?").get(ITEM) as { erro: string | null }).erro;
  const base = [tx("a2", -2, { description: "compra a" })];
  for (const [caminho, oQue] of [["/bills", /^Faturas não lidas: .*HTTP 429/], ["/investments", /^Investimentos não lidos: .*HTTP 429/]] as const) {
    falhas = { [caminho]: 429 };
    paginas = [[...base, tx("mesmo-assim", -1)]];
    const [r] = await sincronizar(ITEM);
    assert.match(r.erro ?? "", oQue);
    assert.equal(erroSalvo(), r.erro);
    assert.equal(r.novos, 1);
    paginas = [base];
    falhas = {};
    await sync(); // volta ao normal: o erro sai
    assert.equal(erroSalvo(), null);
  }
  falhas = { "/bills": 500, "/investments": 400 }; // 400 é pedido nosso recusado: também não se esconde
  assert.match((await sincronizar(ITEM))[0].erro ?? "", /HTTP 500.* · .*HTTP 400/);
  falhas = { "/bills": 404, "/investments": 404 };
  await sync();
  falhas = {};
  porPagina = {};
  paginas = [[]];
  contasFalsas = [{ id: CARTAO, type: "CREDIT", name: "Cartão" }];
  db.exec("DELETE FROM faturas; DELETE FROM investimentos");
});

test("tipo ou valor desconhecido não vira entrada nem apaga o que já estava: é recusado, avisa e o resto entra", async () => {
  const base = [tx("a2", -2, { description: "compra a" })];
  paginas = [[...base, tx("certo", -1)]];
  await sync();
  for (const estranho of [{ type: "ADJUSTMENT" }, { type: undefined }, { type: "credit" }, { amount: null }, { amount: "x" }]) {
    paginas = [[...base, tx("certo", -1, { ...estranho, description: "mudou" }), tx("nunca-visto", -1, estranho), tx("normal", -1)]];
    const [r] = await sincronizar(ITEM);
    assert.match(r.erro ?? "", /^2 lançamentos recusados/, JSON.stringify(estranho));
    assert.deepEqual([lanc("certo").valor_centavos, lanc("certo").descricao_original, lanc("nunca-visto"), lanc("normal").valor_centavos], [-1000, "compra certo", undefined, -1000]);
  }
  paginas = [[...base, tx("credito", -1, { type: "CREDIT", amount: -10 })]]; // o sinal vem do tipo, não do valor
  await sync();
  assert.equal(lanc("credito").valor_centavos, 1000);
  paginas = [base];
  await sync();
  paginas = [[]];
});

test("só apaga o que sumiu quando o banco entregou a lista completa; nos outros casos só acrescenta", async () => {
  const base = [tx("a2", -2, { description: "compra a" })];
  const parcial = (d: object) => ({ status: "UPDATED", executionStatus: "PARTIAL_SUCCESS", statusDetail: d });
  const sim = { isUpdated: true }, nao = { isUpdated: false };
  const casos: [object, boolean][] = [
    [EM_DIA, true],
    [parcial({ transactions: sim, creditCards: sim, investments: nao }), true], // falhou outro produto: a limpeza não pode parar
    [{ ...parcial({ transactions: sim, creditCards: sim }), status: "PARTIAL_SUCCESS" }, true], // a documentação mostra dos dois jeitos
    [parcial({ transactions: nao, creditCards: sim }), false],
    [parcial({ transactions: sim, creditCards: nao }), false], // a conta é cartão
    [parcial({ transactions: sim, creditCards: null }), false],
    [{ status: "PARTIAL_SUCCESS", executionStatus: "SUCCESS", statusDetail: null }, false],
    [{ status: "UPDATED", executionStatus: "PARTIAL_SUCCESS", statusDetail: null }, false],
    [{ status: "OUTDATED", executionStatus: "ERROR" }, false],
    [{ status: "OUTDATED", executionStatus: "SUCCESS" }, false],
    [{ ...parcial({ transactions: sim, creditCards: sim }), status: "OUTDATED" }, false],
    [{ status: "LOGIN_ERROR", executionStatus: "USER_AUTHORIZATION_REVOKED" }, false],
    [{ status: "UPDATING", executionStatus: "TRANSACTIONS_IN_PROGRESS" }, false],
    [{}, false],
  ];
  for (const [s, apaga] of casos) {
    situacao = EM_DIA;
    paginas = [[...base, tx("some", -1), tx("editado", -1, { amount: 77 })]];
    await sync();
    db.prepare("UPDATE lancamentos SET notas = 'minha' WHERE id = 'editado'").run();
    situacao = s;
    paginas = [[...base, tx("chegou", -1, { amount: 33 })]];
    await sync(); // sem erro: status ruim não impede de ler
    assert.deepEqual(
      [!lanc("some"), lanc("editado").status === "REMOVIDO", !!lanc("chegou")], [apaga, apaga, true], JSON.stringify(s));
    situacao = EM_DIA;
    paginas = [base];
    db.exec("DELETE FROM lancamentos WHERE id = 'editado'");
    await sync(); // com o banco em dia, a limpeza volta
    assert.deepEqual([lanc("some"), lanc("chegou")], [undefined, undefined]);
  }
  paginas = [[]];
});

test("substituto que chegou com a limpeza parada ainda herda a edição quando ela volta", async () => {
  const base = [tx("a2", -2, { description: "compra a" })];
  paginas = [[...base, tx("velho-id", -1, { status: "PENDING", description: "loja" })]];
  await sync();
  db.prepare("UPDATE lancamentos SET categoria_id = 3, categoria_manual = 1, notas = 'minha', atualizado_em = datetime('now','localtime','-2 days') WHERE id = 'velho-id'").run();
  situacao = { status: "OUTDATED", executionStatus: "ERROR" };
  paginas = [[...base, tx("novo-id", -1, { description: "loja" }), tx("outro", -1, { amount: 55 })]];
  await sync();
  assert.ok(lanc("velho-id") && lanc("novo-id"));
  situacao = EM_DIA;
  await sync();
  assert.deepEqual([lanc("velho-id"), lanc("novo-id").categoria_id, lanc("novo-id").notas, lanc("outro").notas], [undefined, 3, "minha", null]);

  // o que o Paulo já editou no substituto não é trocado: o antigo fica como removido
  paginas = [[...base, tx("v2", -1, { description: "feira" })]];
  await sync();
  db.prepare("UPDATE lancamentos SET notas = 'antiga', atualizado_em = datetime('now','localtime','-2 days') WHERE id = 'v2'").run();
  situacao = { status: "OUTDATED", executionStatus: "ERROR" };
  paginas = [[...base, tx("n2", -1, { description: "feira" })]];
  await sync();
  db.prepare("UPDATE lancamentos SET notas = 'nova' WHERE id = 'n2'").run();
  situacao = EM_DIA;
  await sync();
  assert.deepEqual([lanc("v2").status, lanc("n2").notas], ["REMOVIDO", "nova"]);
  db.exec("DELETE FROM lancamentos WHERE id IN ('v2','n2')");
  paginas = [base];
  await sync();
  paginas = [[]];
});

test("nenhuma conta de um banco que já tinha contas é erro, e nada muda; banco novo sem contas não é", async () => {
  const antes = [ids(), db.prepare("SELECT * FROM contas").all()];
  contasFalsas = [];
  const [r] = await sincronizar(ITEM);
  contasFalsas = [{ id: CARTAO, type: "CREDIT", name: "Cartão" }];
  assert.match(r.erro ?? "", /nenhuma conta/);
  assert.deepEqual([ids(), db.prepare("SELECT * FROM contas").all()], antes);
  assert.match((db.prepare("SELECT erro FROM conexoes WHERE item_id = ?").get(ITEM) as { erro: string }).erro, /nenhuma conta/);
  await sync();
  assert.equal((await sincronizar(ITEM2))[0].erro, undefined); // ainda sem contas na base
});

test("sincronizações simultâneas devolvem cada uma o seu resultado", async () => {
  const [r1, r2] = await Promise.all([sincronizar(ITEM), sincronizar(ITEM2)]);
  assert.equal(r1[0].item_id, ITEM);
  assert.equal(r2[0].item_id, ITEM2);
});

test("a automática só sincroniza o banco que atualizou na Pluggy ou ficou com erro", async () => {
  await Promise.all([sincronizar(ITEM), sincronizar(ITEM2)]);
  const erro = (id: string, e: string | null) => db.prepare("UPDATE conexoes SET erro = ? WHERE item_id = ?").run(e, id);
  erro(ITEM, null);
  erro(ITEM2, null);
  assert.deepEqual(await sincronizarAtualizados(), []); // nada mudou
  erro(ITEM2, "falhou");
  assert.deepEqual((await sincronizarAtualizados()).map((r) => r.item_id), [ITEM2]);
  const antes = situacao;
  situacao = { ...EM_DIA, lastUpdatedAt: "2099-01-01T00:00:00.000Z" };
  try {
    assert.deepEqual((await sincronizarAtualizados()).map((r) => r.item_id), [ITEM, ITEM2]);
    assert.deepEqual(await sincronizarAtualizados(), []); // já leu essa atualização
  } finally {
    situacao = antes;
    await Promise.all([sincronizar(ITEM), sincronizar(ITEM2)]); // volta a data da Pluggy na base
  }
});

test("categorias da Pluggy caem no lugar certo", () => {
  const nome = (c: string) => {
    const id = sugerirCategoria(mov("", c), [], null).categoria_id;
    return id && (db.prepare("SELECT nome FROM categorias WHERE id = ?").get(id) as { nome: string }).nome;
  };
  for (const [pluggy, nossa] of [
    ["Income taxes", "Impostos e taxas"],
    ["Taxes on investments", "Impostos e taxas"],
    ["Fixed income", "Investimentos"],
    ["Variable income", "Investimentos"],
    ["Proceeds interests and dividends", "Renda"],
    ["Non-recurring income", "Renda"],
    ["Car rental", "Transporte"],
    ["Rent", "Moradia"],
    ["Traffic tickets", "Carro"],
    ["Vehicle Financing", "Juros e dívidas"],
    ["Interests charged", "Juros e dívidas"],
    ["Sports goods", "Compras"],
    ["Credit card payment", "Pagamento de fatura"],
    ["Houseware", "Compras"],
    ["Bookstore", "Compras"],
    ["Office supplies", "Compras"],
    ["Kids and toys", "Compras"],
    ["Tax on financial operations", "Impostos e taxas"],
    ["Account fees", "Impostos e taxas"],
    ["Food and drinks", "Alimentação fora"],
    ["Accomodation", "Lazer"],
    ["Accommodation", "Lazer"],
    ["Lottery", "Lazer"],
    ["Gambling", "Lazer"],
    ["Cinema, theater and concerts", "Lazer"],
    ["Automotive", "Carro"],
    ["Vehicle maintenance", "Carro"],
    ["Parking", "Carro"],
    ["Tolls and in vehicle payment", "Carro"],
    ["Gas stations", "Combustível"],
    ["Taxi and ride-hailing", "Transporte"],
    // ficam pendentes de propósito: genéricas, transferência (Pix no crédito tem três pernas) e crédito que passaria a abater
    ["Transfer - PIX", null],
    ["Transfers", null],
    ["Transfer - Internal", null],
    ["Transfer - Foreign Exchange", null],
    ["Services", null],
    ["Insurance", null],
    ["Entrepreneurial activities", null],
    ["Cashback", null],
  ])
    assert.equal(nome(pluggy!), nossa, pluggy!);
});

test("as duas pernas do cofrinho e da fatura saem juntas do resumo, seja qual for a categoria da Pluggy", () => {
  const grupo = (descricao: string, cp: string, banco: string | null = "323") => {
    const id = sugerirCategoria(mov(descricao, cp), [], banco).categoria_id;
    return id && (db.prepare("SELECT grupo FROM categorias WHERE id = ?").get(id) as { grupo: string }).grupo;
  };
  for (const [descricao, cp] of [
    ["Dinheiro reservado Férias", "Transfer - Internal"],
    ["Dinheiro reservado Férias", "Investments"],
    ["Dinheiro retirado", "Same person transfer - CASH"],
    ["Dinheiro retirado PLR", "Salary"],
    ["Débito automático Fatura do cartão", "Transfer - Internal"],
    ["Débito automático total", "Transfer - Internal"],
  ]) {
    assert.equal(grupo(descricao, cp), "transferencia", `${descricao} / ${cp}`);
    assert.equal(grupo(descricao, cp, null), "transferencia"); // ainda não se sabe o banco: como antes
    // em outro banco, com ou sem adaptador, o mesmo texto não é movimento interno
    for (const outro of ["260", "999"]) assert.equal(grupo(descricao, cp, outro), grupo("outra coisa", cp), `${descricao} no ${outro}`);
  }
  // Caixa: o total da fatura anterior e o pagamento dele, só com o banco conhecido (peça nova não vale para nulo)
  for (const [descricao, cp] of [["TOTAL DA FATURA ANTERIOR", "Other"], ["PGTO.BOLETO REGISTRADO", "Transfer - Bank Slip"]]) {
    assert.equal(grupo(descricao, cp, "104"), "transferencia", descricao);
    for (const outro of [null, "323"]) assert.equal(grupo(descricao, cp, outro), grupo("outra coisa", cp), `${descricao} no ${outro}`);
  }
  // Pix no crédito: sozinha não sai (tirar só esta perna contaria o gasto em dobro); o teste das três pernas está adiante
  assert.equal(grupo("Valor adicionado na conta por cartão de crédito", "Transfer - Internal"), null);
  // regra do Paulo continua mandando
  const pet = { id: 1, padrao: "reservado pet", sentido: null, conta_id: null, categoria_id: 8, descricao: null };
  assert.equal(sugerirCategoria(mov("Dinheiro reservado Pet", "Transfer - Internal"), [pet], "323").categoria_id, 8);
});

test("banco da conexão: vem do código da conta; sem código ou com mais de um, fica o que já se sabia", async () => {
  const antes = { paginas, contasFalsas };
  const sincronizarCom = async (...numeros: (string | null)[]) => {
    paginas = [[tx("interno", -2, { description: "Dinheiro reservado Férias", category: "Groceries" }), ...antes.paginas[0]]];
    contasFalsas = [antes.contasFalsas[0], ...numeros.map((transferNumber, n) => ({ id: `66666666-6666-4666-8666-66666666666${n}`, type: "BANK", name: "Conta", bankData: { transferNumber } }))];
    await sync();
    const { banco } = db.prepare("SELECT banco FROM conexoes WHERE item_id = ?").get(ITEM) as { banco: string | null };
    return [banco, lanc("interno").categoria_id]; // o lançamento é do cartão: herda o banco da conexão
  };
  const FORA = 19, MERCADO = 3;
  const semCodigo = [[], [null], ["0001/12345-0"], ["001/12345-0"], ["260/0001/1", "999/0001/1"]];
  for (const numeros of semCodigo) assert.deepEqual(await sincronizarCom(...numeros), [null, FORA], String(numeros)); // ainda não se sabe: como antes
  assert.deepEqual(await sincronizarCom("260/0001/12345-6"), ["260", MERCADO]);
  assert.deepEqual(await sincronizarCom("323/0001/12345-6", "323/0001/99999-9"), ["323", FORA]);
  for (const numeros of semCodigo) assert.deepEqual(await sincronizarCom(...numeros), ["323", FORA], String(numeros));
  assert.deepEqual(await sincronizarCom("999/0001/12345-6"), ["999", MERCADO]); // banco sem adaptador: o padrão

  ({ paginas, contasFalsas } = antes);
  db.exec("DELETE FROM lancamentos WHERE id = 'interno'; DELETE FROM contas WHERE id LIKE '66666666%'; UPDATE conexoes SET banco = NULL");
});

test("total da fatura: só no banco que carrega a anterior, o que veio dela sai; pago inteiro, em parte ou nada", () => {
  for (const [pagamentos, total] of [[-5000 + 5000, 10000], [-5000 + 4000, 9000], [-5000, 5000], [0, 10000]]) assert.equal(totalDaFatura("104", 10000, pagamentos), total);
  for (const outro of ["260", "999", null]) assert.equal(totalDaFatura(outro, 10000, -5000), 10000); // peça nova não vale sem saber o banco
});

test("categoria da Pluggy que passa a vir null (fim do trial) não descategoriza o que já estava", async () => {
  const base = paginas[0];
  paginas = [[...base, tx("trial", -4, { category: "Groceries" })]];
  await sync();
  const mercado = lanc("trial").categoria_id;
  assert.ok(mercado);
  paginas = [[...base, tx("trial", -4, { category: null })]];
  await sync();
  reaplicarRegras();
  assert.deepEqual([lanc("trial").categoria_pluggy, lanc("trial").categoria_id], ["Groceries", mercado]);
  paginas = [base];
  await sync();
});

test("tipo de loja (MCC), final do cartão e hora da compra: o sync grava, a API traduz e o MCP mostra sem o bruto", async () => {
  const base = paginas[0];
  const cc = (payeeMCC: unknown, transactionDateTime: string) => ({ creditCardMetadata: { payeeMCC, cardNumber: "0000", transactionDateTime } });
  paginas = [[...base,
    tx("mcc-a", -4, cc(5411, `${dia(-4)}T01:30:00.000Z`)), // 22:30 da véspera em Brasília
    tx("mcc-b", -4, cc(1, `${dia(-4)}T03:00:00.000Z`)), // código sem nome; meia-noite = o banco não mandou a hora
    tx("mcc-c", -4, cc("5411", `${dia(-4)}T15:00:00.000Z`)), // MCC que não é número não vale
  ]];
  await sync();
  assert.deepEqual(["mcc-a", "mcc-b", "mcc-c"].map((id) => lanc(id).mcc), [5411, 1, null]);
  const { d } = await chamar("GET", `/api/lancamentos?busca=mcc-&mes=${dia(-4).slice(0, 7)}`);
  const porId = Object.fromEntries(d.itens.map((l: any) => [l.id, [l.tipo_de_loja, l.cartao_final, l.compra_em]]));
  assert.deepEqual(porId["mcc-a"], ["Supermercado", "0000", `${dia(-5)} 22:30`]);
  assert.deepEqual(porId["mcc-b"], [null, "0000", dia(-4)]);
  assert.ok(!("compra_utc" in d.itens[0]) && !("bruto" in d.itens[0]));

  const { cliente, usar } = await ligarMcp();
  const { itens } = await usar("lancamentos", { mes: dia(-4).slice(0, 7), busca: "mcc-a" });
  assert.deepEqual([itens[0].mcc, itens[0].tipo_de_loja, itens[0].cartao_final], [5411, "Supermercado", "0000"]);
  assert.ok(!JSON.stringify(itens).includes("bruto") && !JSON.stringify(itens).includes("creditCardMetadata"));
  await cliente.close();
  paginas = [base];
  await sync();
});

test("regra aprende: a prévia bate com o aplicado, repetir o texto troca a categoria e o editado à mão não muda", async () => {
  const base = paginas[0];
  const uber = (id: string, extra = "") => tx(id, -6, { description: `UBER *TRIP ${id}${extra}` });
  paginas = [[...base, uber("u1"), uber("u2"), uber("u3", " 2/3"), tx("mao", -6, { description: "Uber *Trip mao" })]];
  await sync();
  const pat = await chamar("PATCH", "/api/lancamentos/mao", { categoria_id: 14 });
  assert.deepEqual([pat.status, pat.d.categoria_id, pat.d.categoria_manual], [200, 14, true]);

  const padrao = sugerirPadrao("UBER *TRIP 123 2/3");
  assert.equal(padrao, "UBER *TRIP");
  const previa = await chamar("GET", `/api/regras/previa?padrao=${encodeURIComponent(padrao)}`);
  assert.deepEqual([previa.d.parecidos, previa.d.total, previa.d.pendentes, previa.d.descricoes, previa.d.exemplos.length], [3, 3, 3, 3, 3]); // o editado à mão não entra na conta
  const criada = await chamar("POST", "/api/regras", { padrao, categoria_id: 4 });
  assert.equal(criada.d.recategorizados, 3);
  assert.deepEqual(["u1", "u2", "u3", "mao"].map((i) => lanc(i).categoria_id), [4, 4, 4, 14]);

  const outra = await chamar("POST", "/api/regras", { padrao: "uber *trip", categoria_id: 13 });
  assert.equal(outra.d.regra.id, criada.d.regra.id);
  assert.deepEqual(["u1", "mao"].map((i) => lanc(i).categoria_id), [13, 14]);

  assert.equal((await chamar("POST", "/api/regras", { padrao: "ab", categoria_id: 4 })).status, 400);
  // letra com acento em outra caixa é o mesmo texto: corrige a regra que existe (e a lista não ganha a segunda); outro sentido é outra regra
  const acento = (await chamar("POST", "/api/regras", { padrao: "ÁGUA XYZ", categoria_id: 2 })).d.regra;
  const repetida = (await chamar("POST", "/api/regras", { padrao: "água xyz", categoria_id: 3 })).d.regra;
  assert.deepEqual([repetida.id, repetida.padrao, repetida.categoria_id], [acento.id, "ÁGUA XYZ", 3]);
  const soSaida = (await chamar("POST", "/api/regras", { padrao: "água xyz", sentido: "saida", categoria_id: 3 })).d.regra;
  assert.notEqual(soSaida.id, acento.id);
  for (const r of [acento, soSaida]) await chamar("DELETE", `/api/regras/${r.id}`);

  assert.equal((await chamar("DELETE", `/api/regras/${criada.d.regra.id}`)).status, 200);
  assert.equal(lanc("u1").categoria_id, null);
  db.prepare("DELETE FROM lancamentos WHERE id = 'mao'").run();
  paginas = [base];
  await sync();
});

test("texto sugerido para a regra é sempre um trecho do original", () => {
  for (const [original, esperado] of [
    ["Netflix.com", "Netflix.com"],
    ["SHOPEE *LOJA 3/10", "SHOPEE *LOJA"],
    ["PG *TON 12345678", "PG *TON"],
    ["99 *99", "99 *99"], // sobraria nada: fica o original
    ["  Pix enviado Fulano  ", "Pix enviado Fulano"],
  ]) {
    assert.equal(sugerirPadrao(original), esperado);
    assert.ok(original.includes(sugerirPadrao(original)));
  }
});

test("API: host e origem de fora são recusados; erro de dados não vira 500", async () => {
  assert.equal((await chamar("GET", "/api/saude")).status, 200);
  assert.equal((await chamar("GET", "/api/lancamentos", undefined, { host: `evil.com:${PORTA}` })).status, 403);
  assert.equal((await chamar("POST", "/api/sync", {}, { origin: "http://evil.com" })).status, 403);
  // o nome amigável entra; parecido com ele, não. Escrita com corpo inválido: 400 = passou pelo hook, 403 = barrada
  const nome = `meu-financeiro.localhost:${PORTA}`;
  assert.equal((await chamar("GET", "/api/saude", undefined, { host: nome })).status, 200);
  assert.equal((await chamar("POST", "/api/regras", {}, { host: nome, origin: `http://${nome}` })).status, 400);
  for (const host of [`evil.localhost:${PORTA}`, `meu-financeiro.localhost.evil.com:${PORTA}`, `x.meu-financeiro.localhost:${PORTA}`, "meu-financeiro.localhost:1"]) {
    assert.equal((await chamar("GET", "/api/saude", undefined, { host })).status, 403, host);
    assert.equal((await chamar("POST", "/api/regras", {}, { origin: `http://${host}` })).status, 403, host);
  }
  assert.equal((await chamar("POST", "/api/regras", {}, { origin: `https://${nome}` })).status, 403);
  // túnel: a origem externa grava; como Host, não vale (o túnel reescreve para o nome local)
  assert.equal((await chamar("POST", "/api/regras", {}, { origin: "https://app.exemplo.com" })).status, 400);
  assert.equal((await chamar("POST", "/api/regras", {}, { origin: "http://app.exemplo.com" })).status, 403);
  assert.equal((await chamar("GET", "/api/saude", undefined, { host: "app.exemplo.com" })).status, 403);
  assert.equal((await chamar("POST", "/api/categorias", { nome: "Pet", grupo: "essencial" })).status, 409);
  assert.equal((await chamar("PATCH", "/api/lancamentos/a2", { categoria_id: 9999 })).status, 400);
  assert.equal((await chamar("PATCH", `/api/contas/${ITEM2}`, { pessoa: "PJ" })).status, 404);
  assert.equal((await chamar("PATCH", "/api/categorias/9999", { nome: "x" })).status, 404);
  assert.equal((await chamar("GET", "/api/lancamentos?mes=2026-13")).status, 400);
  assert.equal((await chamar("GET", "/api/lancamentos")).d.total, ids().length);
});

test("a versão dos dados só muda quando algo é gravado", async () => {
  const versao = async () => (await chamar("GET", "/api/versao")).d.versao as string;
  const v1 = await versao();
  await chamar("GET", "/api/lancamentos");
  assert.equal((await chamar("PATCH", "/api/lancamentos/a2", { categoria_id: 9999 })).status, 400);
  assert.equal(await versao(), v1); // leitura e gravação recusada não mudam
  assert.equal((await chamar("PATCH", "/api/lancamentos/a2", { notas: null })).status, 200);
  assert.notEqual(await versao(), v1);
});

// daqui em diante: contas e lançamentos inseridos direto, em meses que nenhum teste acima usa
let nConta = 0;
const novaConta = (tipo: "BANK" | "CREDIT", extra: { pessoa?: string; oculta?: number; saldo?: number; item?: string } = {}) => {
  const id = `00000000-0000-4000-8000-${String(++nConta).padStart(12, "0")}`;
  db.prepare("INSERT INTO contas (id, item_id, tipo, nome, pessoa, oculta, saldo_centavos) VALUES (?,?,?,?,?,?,?)")
    .run(id, extra.item ?? ITEM, tipo, `conta ${nConta}`, extra.pessoa ?? "PF", extra.oculta ?? 0, extra.saldo ?? 0);
  return id;
};
let nLanc = 0;
const novoLanc = (conta: string, data: string, valor: number, categoria: number | null, extra: Record<string, string | number> = {}) => {
  const cols = { id: `m${++nLanc}`, conta_id: conta, data, valor_centavos: valor, categoria_id: categoria, status: "POSTED", ...extra };
  db.prepare(`INSERT INTO lancamentos (${Object.keys(cols).join(",")}) VALUES (${Object.keys(cols).map(() => "?").join(",")})`).run(...Object.values(cols));
};
const MERCADO = 3, RENDA = 18, TRANSFERENCIA = 19;

test("Mercado Pago: o fim do mês e o dia 5 representam a mesma parcela, sem mexer em mês fechado", async () => {
  const ver = async () => (await chamar("GET", "/api/analises")).d;
  const { mes_atual: mes, comprometido } = await ver();
  const proximo = somarMes(mes, 1), passado = somarMes(mes, -1);
  const gasto = async (m: string) => (await chamar("GET", "/api/resumo?mes=" + m)).d.saidas;
  const fim = (m: string) => (db.prepare("SELECT date(?, '+1 month', '-1 day') AS d").get(m + "-01") as { d: string }).d;
  db.exec("SAVEPOINT virada");
  try {
    db.exec("INSERT INTO conexoes (item_id,banco) VALUES ('virada','323')");
    const c = novaConta("CREDIT", { item: "virada" });
    const antes = await gasto(mes), fechado = await gasto(passado);
    const parcela = (data: string, n: number) => novoLanc(c, data, -1700, MERCADO, { status: n === 4 ? "PENDING" : "POSTED", parcela: n, total_parcelas: 6, descricao: "Papelaria" });
    parcela(fim(passado), 2);
    parcela(mes + "-05", 3);
    parcela(fim(mes), 4);
    const conferir = async () => {
      assert.equal(await gasto(passado), fechado + 1700);
      assert.equal(await gasto(mes), antes + 1700);
      assert.equal((await ver()).comprometido[0].parcelas, comprometido[0].parcelas + 1700);
    };
    await conferir();
    db.prepare("UPDATE lancamentos SET data = ?, status = 'POSTED' WHERE conta_id = ? AND parcela = 4").run(proximo + "-05", c);
    await conferir();

    novoLanc(c, "2041-02-28", -1700, MERCADO, { parcela: 6, total_parcelas: 6, status: "PENDING" });
    assert.ok((await chamar("GET", "/api/meses")).d.includes("2041-03"));
    const lista = (await chamar("GET", "/api/lancamentos?mes=2041-03")).d.itens;
    assert.ok(lista.some((l: any) => l.data === "2041-02-28" && l.fatura_mes === "2041-03"));
  } finally { db.exec("ROLLBACK TO virada; RELEASE virada"); }
});

test("comprometido: parcelas manuais até a última, conta só na vigência e sem compras à vista", async () => {
  const ver = async () => (await chamar("GET", "/api/analises")).d;
  const { mes_atual: atual, comprometido: antes } = await ver();
  const mes = (i: number) => somarMes(atual, i);
  const caixa = async (i: number) => (await chamar("GET", "/api/compromissos?mes=" + mes(i))).d.total;
  const primeiro = await caixa(1), distante = await caixa(10);
  db.exec("SAVEPOINT previsao");
  try {
    db.prepare("INSERT INTO contas (id,tipo,nome,dia_vencimento,comeca_em,pessoa) VALUES ('lua','CREDIT','Lua',12,?,'PF')").run(atual);
    novoLanc("lua", atual + "-12", -1200, MERCADO, { descricao: "Loja", parcela: 1, total_parcelas: 11, fatura_mes: mes(1) });
    novoLanc("lua", mes(1) + "-12", -800, MERCADO, { descricao: "Café", fatura_mes: mes(1) });
    db.prepare("INSERT INTO compromissos (nome,valor_centavos,dia,inicio,fim) VALUES ('Jardim',700,4,?,?)").run(mes(9), mes(10));
    const { comprometido, total_contas_proximo_mes } = await ver();
    assert.equal(total_contas_proximo_mes, (await chamar("GET", "/api/compromissos?mes=" + mes(1))).d.total);
    assert.equal(total_contas_proximo_mes, primeiro + 2000);
    assert.equal(await caixa(10), distante + 1900);
    for (const [i, m] of comprometido.entries()) {
      assert.equal(m.parcelas - antes[i].parcelas, i === 0 ? 1200 : 0);
      assert.equal(m.previstas - antes[i].previstas, i > 0 && i < 11 ? 1200 : 0);
      assert.equal(m.recorrentes - antes[i].recorrentes, i === 8 || i === 9 ? 700 : 0);
    }

    novoLanc("lua", mes(3) + "-12", -1200, MERCADO, { descricao: "Loja", parcela: 3, total_parcelas: 11, fatura_mes: mes(3) });
    assert.equal((await ver()).comprometido[1].previstas, comprometido[1].previstas);
    db.exec("DELETE FROM lancamentos WHERE conta_id = 'lua' AND parcela = 3");
    const segundo = await caixa(2);
    novoLanc("lua", mes(2) + "-12", -1199, MERCADO, { descricao: "Loja", parcela: 2, total_parcelas: 11, fatura_mes: mes(2) });
    assert.equal(await caixa(2), segundo - 1);
    assert.equal((await ver()).comprometido[1].previstas, antes[1].previstas);
    novoLanc("lua", mes(1) + "-12", -1205, MERCADO, { descricao: "Loja", parcela: 1, total_parcelas: 11, fatura_mes: mes(1) });
    novoLanc("lua", mes(1) + "-12", -1200, MERCADO, { descricao: "Loja", parcela: 1, total_parcelas: 4, fatura_mes: mes(1) });
    assert.equal(await caixa(2), segundo - 1 + 1205 + 1200);
    db.exec("DELETE FROM lancamentos WHERE conta_id = 'lua' AND (parcela = 2 OR valor_centavos = -1205 OR total_parcelas = 4)");
    db.prepare("INSERT INTO faturas_manuais (conta_id,mes,valor_centavos) VALUES ('lua',?,8300)").run(mes(2));
    const segunda = (await ver()).comprometido[1];
    assert.deepEqual(segunda, comprometido[1]);
    const ritmo = (await chamar("GET", "/api/ritmo?mes=" + mes(2))).d;
    assert.equal(ritmo.parcelas_previstas, segunda.previstas);
    assert.equal(ritmo.comprometido, segunda.parcelas + segunda.previstas + segunda.recorrentes);
    const { cliente, usar } = await ligarMcp();
    try {
      const analises = await usar("analises");
      for (const [i, m] of comprometido.entries()) {
        const resumo = (await chamar("GET", "/api/ritmo?mes=" + m.mes)).d;
        const total = m.parcelas + m.previstas + m.recorrentes, a = analises.comprometido[i];
        assert.equal(resumo.comprometido, total);
        assert.equal((await usar("ritmo_do_mes", { mes: m.mes })).ja_comprometido, total / 100);
        assert.equal(Math.round((a.parcelas + a.parcelas_previstas + a.recorrentes) * 100), total);
      }
      const r = await usar("ritmo_do_mes", { mes: mes(2) });
      assert.equal(r.parcelas_previstas_fora_do_gasto, segunda.previstas / 100);
      assert.equal(r.ja_comprometido, ritmo.comprometido / 100);
      assert.equal((await usar("analises")).total_contas_proximo_mes, total_contas_proximo_mes / 100);
    } finally { await cliente.close(); }
    const caixaAntes = await caixa(2);
    novoLanc("lua", mes(2) + "-12", -1200, MERCADO, { descricao: "Loja", parcela: 2, total_parcelas: 11, fatura_mes: mes(2) });
    const detalhada = (await ver()).comprometido[1];
    assert.equal(detalhada.parcelas, segunda.parcelas + 1200);
    assert.equal(detalhada.previstas, segunda.previstas - 1200);
    db.exec("UPDATE lancamentos SET ignorado = 1 WHERE conta_id = 'lua' AND parcela = 2");
    assert.equal((await ver()).comprometido[1].parcelas, segunda.parcelas);
    assert.equal(await caixa(2), caixaAntes);
    const banco = novaConta("CREDIT");
    for (const descricao_original of ["Farmacia 24/7", "Show 12/10"])
      novoLanc(banco, mes(2) + "-05", -1400, MERCADO, { descricao_original });
    assert.equal((await ver()).comprometido[1].parcelas, segunda.parcelas);
    const semEnvio = (await ver()).comprometido;
    novoLanc("lua", mes(2) + "-12", -3400, TRANSFERENCIA, { descricao: "Envio", parcela: 1, total_parcelas: 3, fatura_mes: mes(2) });
    assert.deepEqual((await ver()).comprometido, semEnvio);
  } finally { db.exec("ROLLBACK TO previsao; RELEASE previsao"); }
});

for (const inicio of ["2035-01", "2035-06"]) test(`comprometido: conta do dia 20 desde ${inicio} mantém seu vínculo após o pagamento do dia 2`, async (t) => {
  let hoje = "2035-06-01";
  const preparar = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql: string) => preparar(sql.replace("date('now','localtime') AS hoje", `'${hoje}' AS hoje`)));
  db.exec("SAVEPOINT vinculo");
  try {
    const banco = novaConta("BANK");
    const pagar = (mes: string, dia: string, valor: number) =>
      novoLanc(banco, mes + "-" + dia, -valor, MERCADO, { descricao_original: "Eletrica" });
    db.prepare("INSERT INTO compromissos (nome,valor_centavos,dia,texto,inicio) VALUES ('Luz',8000,20,'eletrica',?)").run(inicio);
    for (const mes of ["2035-01", "2035-02", "2035-03", "2035-04", "2035-05"]) {
      pagar(mes, "02", 15000);
      pagar(mes, "20", 8000);
    }
    for (hoje of ["2035-06-01", "2035-06-10", "2035-06-28"]) {
      if (hoje.endsWith("10")) pagar("2035-06", "02", 15000);
      if (hoje.endsWith("28")) pagar("2035-06", "20", 8000);
      const { mes_atual, comprometido } = (await chamar("GET", "/api/analises")).d;
      assert.equal(mes_atual, "2035-06");
      assert.equal(comprometido[0].recorrentes, 23000, hoje);
    }
  } finally { db.exec("ROLLBACK TO vinculo; RELEASE vinculo"); }
});

function ritmoEm(t: import("node:test").TestContext) {
  let hoje = "2035-01-01";
  const preparar = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql: string) => preparar(sql.replace("date('now','localtime') AS hoje", `'${hoje}' AS hoje`)));
  db.exec("SAVEPOINT fixas");
  t.after(() => db.exec("ROLLBACK TO fixas; RELEASE fixas"));
  return async (data: string) => {
    hoje = data;
    db.prepare("UPDATE conexoes SET atualizado_pluggy = ?").run(hoje + "T15:00:00Z");
    return (await chamar("GET", "/api/ritmo")).d;
  };
}

test("ritmo: a fatura informada já contém a parcela antes do detalhe", async (t) => {
  const ler = ritmoEm(t), id = "12345678-1234-4123-8123-123456789abc";
  db.prepare("INSERT INTO contas (id,tipo,nome,dia_vencimento,comeca_em,pessoa) VALUES (?,'CREDIT','Lua',12,'2034-12','PF')").run(id);
  novoLanc(id, "2034-12-01", -20000, MERCADO, { descricao: "Loja", parcela: 1, total_parcelas: 3, fatura_mes: "2034-12" });
  assert.equal((await ler("2035-01-05")).dia_a_dia.fixas, 20000);
  db.prepare("INSERT INTO faturas_manuais (conta_id, mes, valor_centavos) VALUES (?, '2035-01', 60000)").run(id);
  novoLanc(id, "2035-01-12", -60000, MERCADO, { id: "resto-lua", fatura_mes: "2035-01" });
  for (const dia of ["05", "15", "25"]) {
    if (dia === "25") {
      db.exec("UPDATE lancamentos SET valor_centavos = -40000 WHERE id = 'resto-lua'");
      novoLanc(id, "2035-01-01", -20000, MERCADO, { descricao: "Loja", parcela: 2, total_parcelas: 3, fatura_mes: "2035-01" });
    }
    const r = await ler("2035-01-" + dia);
    assert.deepEqual([r.gasto, r.dia_a_dia.fixas], [60000, 60000]);
  }
});

for (const inicio of ["2034-09", "2035-01"]) test(`ritmo: duas contas de luz desde ${inicio}, a primeira muda de valor`, async (t) => {
  const ler = ritmoEm(t), banco = novaConta("BANK");
  const pagar = (data: string, valor: number) => novoLanc(banco, data, -valor, MERCADO, { descricao_original: "Eletrica" });
  db.prepare(`INSERT INTO compromissos (nome,valor_centavos,dia,texto,inicio) VALUES
    ('Luz 1',20000,2,'eletrica',?), ('Luz 2',15000,20,'eletrica',?)`).run(inicio, inicio);
  for (const m of ["09", "10", "11", "12"]) {
    pagar(`2034-${m}-02`, 20000);
    pagar(`2034-${m}-20`, 15000);
  }
  assert.equal((await ler("2035-01-01")).dia_a_dia.fixas, 35000);
  pagar("2035-01-02", 17000);
  for (const dia of ["02", "19", "25"]) {
    if (dia === "25") pagar("2035-01-20", 15000);
    assert.equal((await ler("2035-01-" + dia)).dia_a_dia.fixas, 32000, dia);
  }
});

test("ritmo: escola paga nos meses anteriores não aumenta o dia a dia", async (t) => {
  const ler = ritmoEm(t), banco = novaConta("BANK");
  db.exec("INSERT INTO compromissos (nome,valor_centavos,dia,texto,inicio) VALUES ('Escola',70000,20,'escola','2035-01')");
  for (const [mes, gasto] of [["2034-12", 72000], ["2035-01", 2000], ["2035-02", 6000]] as const) {
    novoLanc(banco, mes + "-01", 300000, RENDA);
    novoLanc(banco, mes + "-22", -gasto, MERCADO);
    if (mes !== "2034-12") novoLanc(banco, mes + "-20", -70000, MERCADO, { descricao_original: "Escola" });
  }
  novoLanc(banco, "2035-03-01", -15000, MERCADO);
  assert.equal((await ler("2035-03-01")).dia_a_dia.fixas, 70000);
  assert.equal((await ler("2035-03-15")).projecao.media, 96000);
  novoLanc(banco, "2035-03-20", -70000, MERCADO, { descricao_original: "Escola" });
  assert.equal((await ler("2035-03-25")).dia_a_dia.gasto, 15000);
});

test("ritmo fechado: parcela pendente do Mercado Pago prevê a próxima a partir do mês da fatura", async (t) => {
  const preparar = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql: string) => preparar(sql.replace("date('now','localtime') AS hoje", "'2035-02-01' AS hoje")));
  db.exec("SAVEPOINT fatura_mp");
  try {
    db.exec("INSERT INTO conexoes (item_id,banco) VALUES ('fim','323')");
    db.exec("INSERT OR REPLACE INTO config (chave,valor) VALUES ('inicio_analise','2034-11')");
    const cartao = novaConta("CREDIT", { item: "fim" });
    novoLanc(cartao, "2034-11-30", -1700, MERCADO, {
      parcela: 2, total_parcelas: 3, status: "PENDING",
      bruto: JSON.stringify({ creditCardMetadata: { purchaseDate: "2034-10-01T12:00:00Z" } }),
    });
    const ler = async (mes: string) => (await chamar("GET", "/api/ritmo?mes=" + mes)).d;
    assert.equal((await ler("2034-11")).gasto, 0);
    const dezembro = await ler("2034-12"), janeiro = await ler("2035-01");
    assert.deepEqual([dezembro.gasto, dezembro.parcelas_previstas], [1700, 0]);
    assert.deepEqual([janeiro.gasto, janeiro.parcelas_previstas], [1700, 1700]);
    assert.equal(janeiro.acumulado.gasto, 3400);
  } finally { db.exec("ROLLBACK TO fatura_mp; RELEASE fatura_mp"); }
});

for (const [caso, data, numero, valor] of [
  ["no próprio mês", "2034-12-30", 7, 10000],
  ["com centavos diferentes", "2034-12-30", 7, 9998],
  ["no mês seguinte", "2035-01-01", 7, 10000],
  ["posterior primeiro", "2035-01-01", 8, 10000],
  ["última nunca chega", "", 0, 0],
] as const) test(`ritmo fechado: parcela ${caso}`, async (t) => {
  let hoje = "2034-12-31";
  const preparar = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql: string) => preparar(sql.replace("date('now','localtime') AS hoje", `'${hoje}' AS hoje`)));
  db.exec("SAVEPOINT atraso");
  try {
    const banco = novaConta("BANK"), cartao = novaConta("CREDIT");
    db.exec("INSERT OR REPLACE INTO config (chave,valor) VALUES ('inicio_analise','2034-12')");
    novoLanc(banco, "2034-12-01", 100000, RENDA);
    novoLanc(banco, "2034-12-02", -95000, MERCADO);
    const parcela = (dia: string, parcela: number, gasto: number) => novoLanc(cartao, dia, -gasto, MERCADO, {
      parcela, total_parcelas: data ? 10 : 7, bruto: JSON.stringify({ creditCardMetadata: { purchaseDate: "2034-06-01T12:00:00Z" } }),
    });
    const ler = async (mes = "2034-12") => (await chamar("GET", "/api/ritmo?mes=" + mes)).d;
    hoje = "2035-01-01";
    assert.equal((await ler()).nivel, "verde");
    hoje = "2034-12-31";
    parcela("2034-11-01", 6, 10000);
    const aberto = await ler();
    assert.equal(aberto.gasto + aberto.dia_a_dia.fixas, 105000);
    hoje = "2035-01-01";
    const r = await ler();
    assert.deepEqual([r.gasto, r.parcelas_previstas, r.sobra, r.nivel], [105000, 10000, -5000, "vermelho"]);
    assert.equal((await chamar("GET", "/api/resumo?mes=2034-12")).d.saidas, 95000);
    const { cliente, usar } = await ligarMcp();
    try {
      assert.equal((await usar("ritmo_do_mes", { mes: "2034-12" })).parcelas_previstas_no_gasto, 100);
      const a = (await usar("ritmo_do_mes")).ultimos_meses_fechados;
      assert.deepEqual([a.gasto, a.sobra, a.parcelas_previstas_no_gasto], [1050, -50, 100]);
    } finally { await cliente.close(); }
    if (data) parcela(data, numero, valor);
    else {
      hoje = "2035-02-28";
      assert.equal((await ler()).gasto, 105000);
      hoje = "2035-03-01";
    }
    const depois = await ler();
    assert.equal(depois.parcelas_previstas, 0);
    assert.equal(depois.gasto, 95000 + (data.startsWith("2034") ? valor : 0));
    assert.equal(depois.acumulado.gasto, depois.gasto);
    assert.equal((await ler("2035-01")).gasto, data.startsWith("2035") ? valor : 0);
  } finally { db.exec("ROLLBACK TO atraso; RELEASE atraso"); }
});

for (const dia of ["01", "15", "31"]) test(`ritmo em ${dia}/01: da previsão ao pagamento e ao detalhe das parcelas`, async (t) => {
  let hoje = "2034-12-31";
  const preparar = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql: string) => preparar(sql.replace("date('now','localtime') AS hoje", `'${hoje}' AS hoje`)));
  db.exec("SAVEPOINT ritmo");
  try {
    const banco = novaConta("BANK"), cartao = novaConta("CREDIT");
    db.exec(`INSERT INTO contas (id,tipo,nome,dia_vencimento,comeca_em,pessoa) VALUES ('lua','CREDIT','Lua',12,'2034-12','PF');
      INSERT INTO compromissos (nome,valor_centavos,dia,texto,inicio,fim) VALUES
        ('Jardim',700,4,'jardim','2035-01','2035-01'), ('Antes',800,5,NULL,'2034-12','2034-12'), ('Depois',900,6,NULL,'2035-02',NULL);
      INSERT INTO orcamentos (categoria_id,mes,valor_centavos) VALUES (18,'2035-01',31000)`);
    const parcela = (mes: string, parcela: number) => {
      novoLanc("lua", mes + "-01", -1200, MERCADO, { descricao: "Loja", parcela, total_parcelas: 3, fatura_mes: mes });
      novoLanc(cartao, mes + "-01", -300, MERCADO, { parcela, total_parcelas: 3, bruto: JSON.stringify({ creditCardMetadata: { purchaseDate: "2034-12-01T12:00:00Z" } }) });
    };
    parcela("2034-12", 1);
    const ler = async () => (await chamar("GET", "/api/ritmo?mes=2035-01")).d;
    const futuro = await ler();
    assert.equal(futuro.comprometido, 2200);
    hoje = "2035-01-" + dia;
    db.prepare("UPDATE conexoes SET atualizado_pluggy = ?").run(hoje + "T15:00:00Z");
    const conferir = async (gasto: number, fixas = futuro.comprometido) => {
      const r = await ler();
      assert.deepEqual([r.gasto, r.dia_a_dia.gasto, r.dia_a_dia.fixas, r.dia_a_dia.cabe], [gasto, 0, fixas, 31000 - fixas]);
      assert.equal(r.por_dia.valor, Math.trunc((31000 - fixas) / (32 - Number(dia))));
      if (dia !== "01") assert.equal(r.projecao.media, fixas);
    };
    await conferir(0);
    const { cliente, usar } = await ligarMcp();
    try {
      const r = await usar("ritmo_do_mes");
      assert.deepEqual([r.dia_a_dia.contas_fixas_do_mes, r.pode_gastar_por_dia.livre_ate_o_fim], [22, 288]);
    } finally { await cliente.close(); }
    novoLanc(banco, hoje, -700, MERCADO, { descricao_original: "Jardim" });
    await conferir(700);
    parcela("2035-01", 2);
    await conferir(2200);
    db.prepare("UPDATE lancamentos SET valor_centavos = -850 WHERE conta_id = ?").run(banco);
    await conferir(2350, 2350);
  } finally { db.exec("ROLLBACK TO ritmo; RELEASE ritmo"); }
});

test("comprometido: cada conta substitui no máximo uma recorrente da mesma empresa", async () => {
  const ver = async () => (await chamar("GET", "/api/analises")).d.comprometido[0];
  const { mes, recorrentes } = await ver();
  db.exec("SAVEPOINT energia");
  try {
    const banco = novaConta("BANK");
    const serie = (descricao_original: string, valor: number) => {
      for (const i of [2, 3, 4, 5]) novoLanc(banco, somarMes(mes, -i) + "-20", -valor, MERCADO, { descricao_original });
    };
    db.prepare("INSERT INTO compromissos (nome,valor_centavos,dia,texto,inicio) VALUES ('Luz',15000,20,'eletrica',?)").run(mes);
    serie("Eletrica", 8000);
    assert.equal((await ver()).recorrentes - recorrentes, 23000);
    db.prepare("UPDATE compromissos SET inicio = ? WHERE texto = 'eletrica'").run(somarMes(mes, -2));
    assert.equal((await ver()).recorrentes - recorrentes, 15000); // o pagamento conhecido prevalece mesmo com valor distante
    db.prepare("UPDATE compromissos SET inicio = ? WHERE texto = 'eletrica'").run(mes);
    serie("Eletrica", 15000);
    assert.equal((await ver()).recorrentes - recorrentes, 23000);
    db.prepare("INSERT INTO compromissos (nome,valor_centavos,dia,texto,inicio) VALUES ('Sol',7000,20,'sol',?)").run(mes);
    serie("Escola Solar", 50000);
    assert.equal((await ver()).recorrentes - recorrentes, 80000);
  } finally { db.exec("ROLLBACK TO energia; RELEASE energia"); }
});


test("orçamento e Resumo contam o mesmo: sem removido, ignorado, transferência, PJ e oculta; estorno e reembolso abatem", async () => {
  const banco = novaConta("BANK"), cartao = novaConta("CREDIT");
  novoLanc(banco, "2020-03-05", -10000, MERCADO);
  novoLanc(cartao, "2020-03-06", -5000, MERCADO, { status: "PENDING" });
  novoLanc(cartao, "2020-03-07", 2000, MERCADO); // estorno: abate
  novoLanc(banco, "2020-03-08", 2500, MERCADO); // Pix de alguém rachando a conta: abate
  novoLanc(banco, "2020-03-08", 400, null); // entrada sem categoria: não abate
  novoLanc(cartao, "2020-03-09", 3000, null); // crédito no cartão sem categoria: não abate
  novoLanc(banco, "2020-03-10", 50000, RENDA);
  novoLanc(banco, "2020-03-11", -700, null);
  novoLanc(banco, "2020-03-12", -999, MERCADO, { status: "REMOVIDO" });
  novoLanc(banco, "2020-03-12", -999, MERCADO, { ignorado: 1 });
  novoLanc(banco, "2020-03-12", -999, TRANSFERENCIA);
  novoLanc(novaConta("BANK", { pessoa: "PJ" }), "2020-03-12", -999, MERCADO);
  novoLanc(novaConta("BANK", { oculta: 1 }), "2020-03-12", -999, MERCADO);
  novoLanc(banco, "2020-04-01", -999, MERCADO);

  const r = (await chamar("GET", "/api/resumo?mes=2020-03")).d;
  assert.deepEqual([r.entradas, r.saidas, r.pendentes], [53400, 11200, 3]);
  assert.deepEqual(r.porCategoria.map((c: any) => [c.categoria, c.total]), [["Mercado", 10500], ["Sem categoria", 700]]);
  const o = (await chamar("GET", "/api/orcamento?mes=2020-03")).d;
  assert.equal(o.linhas.find((l: any) => l.categoria_id === MERCADO).realizado, 10500);
  assert.equal(o.sem_categoria, 700);
  assert.equal(o.linhas.reduce((s: number, l: any) => s + l.realizado, 0) + o.sem_categoria, r.saidas);
  assert.equal(o.gasto, r.saidas);
  assert.ok(!o.linhas.some((l: any) => ["transferencia", "renda"].includes(l.grupo)));
});

test("esconder parcelas antigas: fica a 1/n e a compra à vista, lista e totais", async () => {
  const c = novaConta("CREDIT");
  novoLanc(c, "2019-01-05", -100, MERCADO);
  novoLanc(c, "2019-01-06", -200, MERCADO, { parcela: 1, total_parcelas: 3 });
  novoLanc(c, "2019-01-07", -400, MERCADO, { parcela: 2, total_parcelas: 3 });
  const q = "mes=2019-01&pessoa=PF&sem_parcelas_antigas=1";
  assert.deepEqual((await chamar("GET", `/api/lancamentos?${q}`)).d.itens.map((l: any) => l.valor_centavos), [-200, -100]);
  assert.equal((await chamar("GET", `/api/lancamentos/totais?${q}`)).d.gastos, 300);
});

test("rodapé de Lançamentos: o mês sem filtro dá o mesmo que o Resumo, a transferência vem à parte e nada é cortado", async () => {
  const totais = async (q: string) => (({ entradas, gastos, fora_entrou, fora_saiu }) => [entradas, gastos, fora_entrou, fora_saiu])((await chamar("GET", `/api/lancamentos/totais?${q}`)).d);
  for (const mes of (await chamar("GET", "/api/meses")).d)
    for (const pessoa of ["PF", "PJ"]) {
      const r = (await chamar("GET", `/api/resumo?mes=${mes}&pessoa=${pessoa}`)).d;
      assert.deepEqual((await totais(`mes=${mes}&pessoa=${pessoa}`)).slice(0, 2), [r.entradas, r.saidas], `${mes} ${pessoa}`);
    }
  // os lançamentos de 2020-03 são os do teste de cima
  assert.deepEqual(await totais("mes=2020-03&pessoa=PF"), [53400, 11200, 0, 999]);
  assert.deepEqual(await totais(`mes=2020-03&pessoa=PF&categoria=${MERCADO}`), [0, 10500, 0, 0]);
  assert.deepEqual(await totais("mes=2020-03&pessoa=PF&pendentes=1"), [3400, 700, 0, 0]);
  assert.deepEqual(await totais("mes=2020-03&pessoa=PF&estornos=1"), [3000, -2000, 0, 0]); // só o abatimento: gasto negativo
  assert.deepEqual(await totais("mes=2020-03&pessoa=PJ"), [0, 999, 0, 0]);
  assert.deepEqual(await totais("mes=2020-03&pessoa=PF&busca=nada%20disso"), [0, 0, 0, 0]);
  assert.equal((await chamar("GET", "/api/lancamentos/totais?mes=2020-13")).status, 400);

  // além de 2000 a lista é cortada, os totais não
  const conta = novaConta("BANK");
  transacao(() => {
    for (let i = 0; i < 2005; i++) novoLanc(conta, "2014-05-10", -1, MERCADO);
    novoLanc(conta, "2014-05-11", 700, TRANSFERENCIA);
    novoLanc(conta, "2014-05-11", 900, TRANSFERENCIA, { ignorado: 1 });
    novoLanc(conta, "2014-05-11", -900, TRANSFERENCIA, { status: "REMOVIDO" });
    novoLanc(conta, "2014-05-11", 900, RENDA, { ignorado: 1 });
  });
  const lista = (await chamar("GET", `/api/lancamentos?conta=${conta}`)).d;
  assert.deepEqual([lista.itens.length, lista.total], [2000, 2009]);
  assert.deepEqual(await totais(`conta=${conta}`), [0, 2005, 700, 0]);
  const { cliente, usar } = await ligarMcp();
  const pelo = await usar("lancamentos", { conta_id: conta, limite: 1 });
  assert.deepEqual([pelo.total, pelo.itens.length, pelo.soma], [2009, 1, { entradas: 0, gastos: 20.05, fora_do_resumo: { entrou: 7, saiu: 0 } }]);
  assert.match(pelo.aviso, /2000/);
  await cliente.close();
  db.prepare("DELETE FROM contas WHERE id = ?").run(conta);
});

test("categoria: apaga só se estiver vazia; em uso ou com nome do mapa dá 409 e nada some", async () => {
  const conta = novaConta("BANK");
  const criar = async (nome: string) => (await chamar("POST", "/api/categorias", { nome, grupo: "financeiro" })).d.id as number;
  const apagar = (id: number) => chamar("DELETE", `/api/categorias/${id}`);
  const uma = async (id: number) => (await chamar("GET", "/api/categorias")).d.find((c: any) => c.id === id);
  const n = (tabela: string, id: number) => (db.prepare(`SELECT COUNT(*) AS n FROM ${tabela} WHERE categoria_id = ?`).get(id) as { n: number }).n;

  const vazia = await criar("Engano");
  assert.deepEqual([(await uma(vazia)).usos, (await uma(vazia)).fixa], [0, false]);
  assert.equal((await apagar(vazia)).status, 200);
  assert.equal(await uma(vazia), undefined);
  assert.equal((await apagar(vazia)).status, 404);

  const comRegra = await criar("Com regra"), comOrcamento = await criar("Com orçamento"), comLanc = await criar("Com lançamento");
  const regra = (await chamar("POST", "/api/regras", { padrao: "texto que não existe", categoria_id: comRegra })).d.regra.id;
  await chamar("PUT", "/api/orcamento", { mes: "2018-01", categoria_id: comOrcamento, valor_centavos: 100 });
  novoLanc(conta, "2018-01-01", -100, comLanc, { status: "REMOVIDO", categoria_manual: 1 }); // não soma, mas aponta para ela
  for (const [id, tabela] of [[comRegra, "regras"], [comOrcamento, "orcamentos"], [comLanc, "lancamentos"]] as const) {
    const r = await apagar(id);
    assert.deepEqual([r.status, n(tabela, id), (await uma(id)).usos], [409, 1, 1], tabela);
  }

  // o mapa da Pluggy e os movimentos internos acham estas pelo nome
  assert.equal((await uma(TRANSFERENCIA)).fixa, true);
  for (const id of [MERCADO, RENDA, TRANSFERENCIA]) {
    assert.equal((await apagar(id)).status, 409);
    assert.equal((await chamar("PATCH", `/api/categorias/${id}`, { nome: "Outro nome" })).status, 409);
  }
  const { nome } = await uma(MERCADO);
  assert.equal((await chamar("PATCH", `/api/categorias/${MERCADO}`, { nome, cor: "#4fd1a5" })).status, 200); // mesmo nome: só a cor muda
  // nem de grupo: Transferência como gasto entraria nos totais de todos os meses
  for (const [id, grupo] of [[MERCADO, "estilo_de_vida"], [RENDA, "transferencia"], [TRANSFERENCIA, "essencial"]] as const) {
    const antes = await uma(id);
    assert.equal((await chamar("PATCH", `/api/categorias/${id}`, { grupo, cor: "#000000" })).status, 409);
    assert.deepEqual(await uma(id), antes); // recusa inteira: a cor também não muda
    assert.equal((await chamar("PATCH", `/api/categorias/${id}`, { grupo: antes.grupo })).status, 200); // mesmo grupo: nada a recusar
  }
  assert.equal((await chamar("PATCH", `/api/categorias/${comRegra}`, { grupo: "essencial" })).d.grupo, "essencial");
  assert.equal((await chamar("PATCH", `/api/categorias/${comRegra}`, { nome: "Renomeada" })).d.nome, "Renomeada");

  db.prepare("DELETE FROM lancamentos WHERE categoria_id = ?").run(comLanc);
  db.prepare("DELETE FROM orcamentos WHERE categoria_id = ?").run(comOrcamento);
  await chamar("DELETE", `/api/regras/${regra}`);
  for (const id of [comRegra, comOrcamento, comLanc]) assert.equal((await apagar(id)).status, 200);
});

test("mesclar categoria: leva lançamentos e regras, mantém a edição manual, o orçamento do destino e o total do mês", async () => {
  const conta = novaConta("BANK"), cartao = novaConta("CREDIT");
  const criar = async (nome: string, grupo: string) => (await chamar("POST", "/api/categorias", { nome, grupo })).d.id as number;
  const mesclar = (de: number, destino: number) => chamar("POST", `/api/categorias/${de}/mesclar`, { destino });
  const de = await criar("Origem", "financeiro"), para = await criar("Destino", "essencial"); // grupos diferentes, os dois são gasto
  const regra = (await chamar("POST", "/api/regras", { padrao: "quitanda", categoria_id: de })).d.regra.id;
  novoLanc(conta, "2018-02-01", -1000, de, { descricao_original: "Quitanda 1", regra_id: regra });
  novoLanc(conta, "2018-02-02", -300, de, { descricao_original: "feira", categoria_manual: 1 });
  novoLanc(cartao, "2018-02-03", 200, de, { descricao_original: "estorno", categoria_manual: 1 });
  novoLanc(conta, "2018-02-04", -50, para, { descricao_original: "já era do destino", categoria_manual: 1 });
  const orcar = (categoria_id: number, valor_centavos: number) => chamar("PUT", "/api/orcamento", { mes: "2018-02", categoria_id, valor_centavos });
  await orcar(de, 111);
  await orcar(para, 222);
  const totais = async () => (({ entradas, saidas, pendentes }) => [entradas, saidas, pendentes])((await chamar("GET", "/api/resumo?mes=2018-02")).d);
  const lancs = () => db.prepare("SELECT categoria_id AS c, categoria_manual AS m FROM lancamentos WHERE data LIKE '2018-02-%' ORDER BY data").all().map((l: any) => [l.c, l.m]);
  const antes = await totais();
  assert.deepEqual(antes, [0, 1150, 0]);

  // recusas: nada muda
  const recusadas = [await mesclar(de, RENDA), await mesclar(de, TRANSFERENCIA), await mesclar(MERCADO, para), await mesclar(de, de)];
  assert.deepEqual(recusadas.map((r) => r.status), [409, 409, 409, 409]);
  assert.deepEqual([(await mesclar(de, 9999)).status, (await mesclar(9999, para)).status, (await chamar("POST", `/api/categorias/${de}/mesclar`, {})).status], [404, 404, 400]);
  assert.deepEqual(lancs(), [[de, 0], [de, 1], [de, 1], [para, 1]]);

  const r = await mesclar(de, para);
  assert.deepEqual([r.status, r.d.lancamentos, r.d.regras], [200, 3, 1]);
  assert.deepEqual(lancs(), [[para, 0], [para, 1], [para, 1], [para, 1]]);
  assert.deepEqual(await totais(), antes);
  reaplicarRegras(); // a regra foi junto: reaplicar não desfaz
  assert.deepEqual(lancs(), [[para, 0], [para, 1], [para, 1], [para, 1]]);
  assert.ok(!(await chamar("GET", "/api/categorias")).d.some((c: any) => c.id === de));
  const linha = (await chamar("GET", "/api/orcamento?mes=2018-02")).d.linhas.find((l: any) => l.categoria_id === para);
  assert.deepEqual([linha.planejado, linha.realizado], [222, 1150]);
  assert.equal((await chamar("GET", "/api/orcamento?mes=2018-02")).d.planejado, 222);
  assert.deepEqual(
    Object.fromEntries((await chamar("GET", "/api/categorias")).d.map((c: any) => [c.grupo, c.tipo])),
    { essencial: "gasto", estilo_de_vida: "gasto", financeiro: "gasto", renda: "renda", transferencia: "transferencia" },
  );
  await chamar("DELETE", `/api/regras/${regra}`);
});

test("regra por sentido e por conta: só pega o seu lado, convive com o mesmo texto e a prévia bate com o aplicado", async () => {
  const a = novaConta("BANK"), b = novaConta("BANK");
  for (const [conta, valor] of [[a, -100], [a, -200], [a, 300], [b, -400], [b, 500]] as const)
    novoLanc(conta, "2017-01-01", valor, null, { descricao_original: "Pix Fulana Loja" });
  const cats = () => db.prepare("SELECT categoria_id AS c FROM lancamentos WHERE data = '2017-01-01' ORDER BY abs(valor_centavos)").all().map((l: any) => l.c);
  /** Cria a regra conferindo que a prévia contou o mesmo que mudou, com ou sem outra regra disputando. */
  const criar = async (padrao: string, categoria_id: number, extra: Record<string, string> = {}) => {
    const previa = (await chamar("GET", `/api/regras/previa?${new URLSearchParams({ padrao, categoria_id: String(categoria_id), ...extra })}`)).d;
    const r = await chamar("POST", "/api/regras", { padrao, categoria_id, ...extra });
    assert.equal(r.status, 200);
    assert.equal(r.d.recategorizados, previa.total);
    return { ...r.d.regra, conta: [previa.parecidos, previa.total] } as { id: number; conta: [number, number]; categoria_id: number };
  };

  const saida = await criar("pix fulana", 9, { sentido: "saida" });
  assert.deepEqual([saida.conta, cats()], [[3, 3], [9, 9, null, 9, null]]);
  const entrada = await criar("PIX FULANA", 18, { sentido: "entrada" }); // mesmo texto, outro sentido: convive
  assert.notEqual(entrada.id, saida.id);
  assert.deepEqual([entrada.conta, cats()], [[2, 2], [9, 9, 18, 9, 18]]);

  // mesmo texto, para tudo: existe, mas perde para as que têm sentido; repetir troca a categoria em vez de duplicar
  const geral = await criar("pix fulana", 21);
  assert.deepEqual([geral.conta, cats()], [[5, 0], [9, 9, 18, 9, 18]]);
  const repetida = await criar("Pix Fulana", 11);
  assert.deepEqual([repetida.id, repetida.categoria_id], [geral.id, 11]);
  assert.equal((await criar("pix fulana", 13, { sentido: "saida" })).id, saida.id);
  assert.deepEqual(cats(), [13, 13, 18, 13, 18]);

  // por conta: só a conta b; e com sentido e conta juntos
  const daB = await criar("pix fulana", 8, { conta_id: b });
  assert.deepEqual([daB.conta, cats()], [[2, 2], [13, 13, 18, 8, 8]]);
  const daBsaida = await criar("pix fulana", 3, { conta_id: b, sentido: "saida" });
  assert.deepEqual([daBsaida.conta, cats()], [[1, 1], [13, 13, 18, 3, 8]]);
  // texto mais longo vence, mesmo sem sentido: regra antiga e específica não perde para uma nova e curta
  const longa = await criar("pix fulana loja", 10);
  assert.deepEqual([longa.conta, cats()], [[5, 5], [10, 10, 10, 10, 10]]);
  // sem escolher a categoria (a tela mostra a prévia antes): conta o que a regra ganharia
  const semCategoria = async (padrao: string) => (await chamar("GET", `/api/regras/previa?${new URLSearchParams({ padrao })}`)).d;
  assert.deepEqual([await semCategoria("pix fulana"), await semCategoria("PIX FULANA LOJA")].map((p) => [p.parecidos, p.total, p.pendentes]), [[5, 0, 0], [5, 5, 0]]);
  assert.deepEqual((await semCategoria("pix fulana loja")).exemplos, [{ descricao: "Pix Fulana Loja", categoria: "Alimentação fora", qtd: 5 }]);

  assert.equal((await chamar("POST", "/api/regras", { padrao: "pix fulana", categoria_id: 3, sentido: "x" })).status, 400);
  assert.equal((await chamar("POST", "/api/regras", { padrao: "pix fulana", categoria_id: 3, conta_id: ITEM2 })).status, 400); // conta que não existe
  const lista = (await chamar("GET", "/api/regras")).d.filter((r: any) => /^pix fulana$/i.test(r.padrao));
  assert.equal(lista.length, 5);
  assert.match(lista.find((r: any) => r.id === daB.id).conta, /^conta /);
  for (const r of [...lista, longa]) await chamar("DELETE", `/api/regras/${r.id}`);
  assert.deepEqual(cats(), [null, null, null, null, null]);
  db.prepare("DELETE FROM lancamentos WHERE data = '2017-01-01'").run();
});

test("migração das regras: mesmas regras com os mesmos ids, valendo para tudo, e sem duplicar", () => {
  const m = new DatabaseSync(":memory:");
  m.exec("PRAGMA foreign_keys = ON");
  const ANTES = 4; // versão da base antes de sentido e conta
  MIGRACOES.slice(0, ANTES).forEach((sql) => m.exec(sql));
  m.exec(`INSERT INTO regras (id, padrao, categoria_id, descricao, prioridade, criado_em) VALUES
    (3, 'Uber', 4, NULL, 50, '2026-01-01'), (27, 'água', 2, 'Água', 90, '2026-02-02');
    INSERT INTO conexoes (item_id) VALUES ('i'); INSERT INTO contas (id, item_id) VALUES ('c', 'i');
    INSERT INTO lancamentos (id, conta_id, data, valor_centavos, regra_id) VALUES ('l', 'c', '2026-01-01', -1, 27)`);
  const colunas = "id, padrao, categoria_id, descricao, prioridade, criado_em";
  const ver = () => JSON.stringify(m.prepare(`SELECT ${colunas} FROM regras ORDER BY id`).all());
  const antes = ver();
  m.exec("BEGIN");
  m.exec(MIGRACOES[ANTES]);
  m.exec("COMMIT");
  assert.equal(ver(), antes);
  assert.equal((m.prepare("SELECT COUNT(*) AS n FROM regras WHERE sentido IS NULL AND conta_id IS NULL").get() as { n: number }).n, 2);
  assert.ok(m.prepare("SELECT 1 FROM lancamentos l JOIN regras r ON r.id = l.regra_id").get());
  assert.throws(() => m.exec("INSERT INTO regras (padrao, categoria_id) VALUES ('UBER', 4)"), /UNIQUE/);
  m.exec("INSERT INTO regras (padrao, categoria_id, sentido) VALUES ('UBER', 4, 'saida')");
  assert.throws(() => m.exec("INSERT INTO regras (padrao, categoria_id, sentido) VALUES ('uber', 4, 'saida')"), /UNIQUE/);
  assert.equal((m.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
  m.close();
});

test("migração dos horários: o que o app gravou em UTC passa a local; o do banco e o que já era local ficam", () => {
  const m = new DatabaseSync(":memory:");
  const ANTES = 12; // versão da base antes do item 58
  MIGRACOES.slice(0, ANTES).forEach((sql) => m.exec(sql));
  const utc = "2031-03-10T02:30:00.250Z", local = `${new Date(utc).toLocaleString("sv")}.250`; // a conta de JS, sem o SQLite
  m.exec(`INSERT INTO conexoes (item_id, ultimo_sync, atualizado_pluggy) VALUES ('i', '${utc}', '${utc}');
    INSERT INTO contas (id, item_id, atualizado_em) VALUES ('c', 'i', '${utc}'), ('d', 'i', '2031-03-09 08:00:00'), ('e', 'i', NULL);
    INSERT INTO investimentos (id, item_id, atualizado_em) VALUES ('v', 'i', '${utc}');
    INSERT INTO sincronizacoes (item_id, inicio, fim) VALUES ('i', '${utc}', '${utc}'), ('i', '${utc}', NULL)`);
  m.exec("BEGIN");
  m.exec(MIGRACOES[ANTES]);
  m.exec("COMMIT");
  const valores = (sql: string) => m.prepare(sql).all().map((r) => Object.values(r));
  assert.deepEqual(valores("SELECT ultimo_sync, atualizado_pluggy FROM conexoes"), [[local, utc]]);
  assert.deepEqual(valores("SELECT atualizado_em FROM contas ORDER BY id"), [[local], ["2031-03-09 08:00:00"], [null]]);
  assert.deepEqual(valores("SELECT atualizado_em FROM investimentos"), [[local]]);
  assert.deepEqual(valores("SELECT inicio, fim FROM sincronizacoes ORDER BY id"), [[local, local], [local, null]]);
  m.close();
});

test("o app grava horário local, no formato do DEFAULT das colunas mais os milissegundos", async () => {
  const { agora } = await import("../src/db.js");
  const t = agora();
  assert.match(t, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
  const { padrao } = db.prepare("SELECT datetime('now','localtime') AS padrao").get() as { padrao: string };
  assert.ok(Math.abs(Date.parse(padrao.replace(" ", "T")) - Date.parse(t.replace(" ", "T"))) <= 2000);
  for (const c of db.prepare("SELECT ultimo_sync AS t FROM conexoes UNION ALL SELECT inicio FROM sincronizacoes UNION ALL SELECT atualizado_em FROM contas").all() as { t: string | null }[])
    assert.ok(c.t === null || !c.t.endsWith("Z"), c.t ?? "");
});

/** Base na versão atual, com uma conta, um lançamento categorizado, uma fatura, uma regra e um orçamento. */
function baseComDados(caminho = ":memory:") {
  const m = new DatabaseSync(caminho);
  MIGRACOES.forEach((sql) => m.exec(sql));
  m.exec(`PRAGMA user_version = ${MIGRACOES.length};
    INSERT INTO conexoes (item_id) VALUES ('i'); INSERT INTO contas (id, item_id, apelido) VALUES ('c', 'i', 'minha conta');
    INSERT INTO lancamentos (id, conta_id, data, valor_centavos, categoria_id, notas) VALUES ('l', 'c', '2026-01-01', -1, 3, 'minha nota');
    INSERT INTO faturas (id, conta_id) VALUES ('f', 'c');
    INSERT INTO regras (padrao, categoria_id, conta_id) VALUES ('mercado', 3, 'c');
    INSERT INTO orcamentos (categoria_id, mes, valor_centavos) VALUES (3, '2026-01', 100)`);
  return m;
}
const pragma = (m: DatabaseSync, nome: string) => Object.values(m.prepare(`PRAGMA ${nome}`).get() as object)[0];
const conteudo = (m: DatabaseSync) =>
  JSON.stringify((m.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => [name, m.prepare(`SELECT * FROM ${name}`).all()]));

test("migração que recria tabela não apaga nada em cascata e as referências continuam valendo", () => {
  for (const tabela of ["contas", "categorias"]) {
    const m = baseComDados();
    const antes = conteudo(m);
    const { sql } = m.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(tabela) as { sql: string };
    migrar(m, [...MIGRACOES, `${sql.replace(tabela, `${tabela}_nova`)}; INSERT INTO ${tabela}_nova SELECT * FROM ${tabela};
      DROP TABLE ${tabela}; ALTER TABLE ${tabela}_nova RENAME TO ${tabela};`]);
    assert.equal(conteudo(m), antes, tabela);
    assert.deepEqual([pragma(m, "user_version"), pragma(m, "foreign_keys")], [MIGRACOES.length + 1, 1]);
    assert.throws(() => m.exec("INSERT INTO lancamentos (id, conta_id, data, valor_centavos) VALUES ('x', 'não existe', '2026-01-01', -1)"), /FOREIGN KEY/);
    assert.throws(() => m.exec("DELETE FROM categorias WHERE id = 3"), /FOREIGN KEY/);
    m.close();
  }
});

test("migração que deixa registro órfão ou dá erro é desfeita inteira, e as chaves estrangeiras voltam a valer", () => {
  for (const [ruim, erro] of [["DELETE FROM contas", /migração \d+.*(faturas|lancamentos|regras)/], ["DELETE FROM faturas; SELECT * FROM nao_existe", /no such table/]] as const) {
    const m = baseComDados();
    const antes = conteudo(m);
    assert.throws(() => migrar(m, [...MIGRACOES, "CREATE TABLE boa (x)", ruim, "CREATE TABLE depois (x)"]), erro);
    assert.equal(pragma(m, "user_version"), MIGRACOES.length + 1); // a anterior fica; a ruim e a seguinte, não
    m.exec("DROP TABLE boa");
    assert.equal(conteudo(m), antes);
    assert.equal(pragma(m, "foreign_keys"), 1);
    m.close();
  }
});

const copias = (tipo: string) => fs.readdirSync(path.join(dir, "copias")).filter((n) => n.startsWith(`t-${tipo}-`)).sort();
const abrirCopia = (nome: string) => new DatabaseSync(path.join(dir, "copias", nome), { readOnly: true });

test("cópia: feita antes da migração, com o que ainda está só no -wal; sem migração pendente ou em base nova, nenhuma", () => {
  const arquivo = path.join(dir, "m.db");
  const m = baseComDados(arquivo);
  m.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; UPDATE lancamentos SET notas = 'só no wal'");
  for (const n of copias("migracao")) fs.rmSync(path.join(dir, "copias", n)); // dos testes acima, talvez no mesmo segundo
  migrar(m);
  migrar(new DatabaseSync(":memory:"));
  assert.deepEqual(copias("migracao"), []);
  migrar(m, [...MIGRACOES, "UPDATE lancamentos SET notas = 'estragou'", "CREATE TABLE nova (x)"]);
  const novas = copias("migracao");
  assert.equal(novas.length, 1); // uma por início, antes da primeira pendente
  assert.match(novas[0], /^t-migracao-\d{4}-\d{2}-\d{2}-\d{6}-v\d+\.db$/);
  assert.ok(novas[0].endsWith(`-v${MIGRACOES.length}.db`));
  const c = abrirCopia(novas[0]);
  assert.deepEqual([pragma(c, "user_version"), pragma(c, "integrity_check")], [MIGRACOES.length, "ok"]);
  assert.equal((c.prepare("SELECT notas FROM lancamentos").get() as { notas: string }).notas, "só no wal");
  c.close();
  m.close();
});

test("cópia: se não deu para copiar, não migra; a do dia só avisa e o app segue", () => {
  const m = baseComDados();
  const pasta = env.copiasDir;
  env.copiasDir = path.join(dir, "t.db", "impossivel"); // dentro de um arquivo
  try {
    assert.throws(() => migrar(m, [...MIGRACOES, "DELETE FROM lancamentos"]), /cópia.*não foi migrada/);
    assert.deepEqual([pragma(m, "user_version"), pragma(m, "foreign_keys")], [MIGRACOES.length, 1]);
    assert.ok(m.prepare("SELECT 1 FROM lancamentos").get());
    assert.doesNotThrow(copiaDoDia);
  } finally {
    env.copiasDir = pasta;
    m.close();
  }
});

test("cópia do dia: feita ao subir, uma por dia, 14 de cada tipo, sem tocar nos outros arquivos nem deixar resto", () => {
  const { hoje } = db.prepare("SELECT date('now','localtime') AS hoje").get() as { hoje: string };
  assert.deepEqual(copias("diaria"), [`t-diaria-${hoje}.db`]); // o início do servidor fez
  const daqui = path.join(dir, "copias");
  const falso = (nome: string) => fs.writeFileSync(path.join(daqui, nome), "x");
  for (let d = 10; d < 26; d++) falso(`t-diaria-2020-01-${d}.db`);
  const outros = ["outra.db", "t-diaria-2020-01-01.db.123.tmp", "financas-diaria-2020-01-01.db", "t-migracao-2020-01-01-000000-v1.db"];
  outros.forEach(falso);
  copiaDoDia(); // a de hoje já existe: não refaz nem gira
  assert.equal(copias("diaria").filter((n) => n.endsWith(".db")).length, 17);
  fs.rmSync(path.join(daqui, `t-diaria-${hoje}.db`));
  copiaDoDia();
  const ficaram = copias("diaria").filter((n) => n.endsWith(".db"));
  assert.deepEqual([ficaram.length, ficaram[0], ficaram.at(-1)], [14, "t-diaria-2020-01-13.db", `t-diaria-${hoje}.db`]);
  for (const nome of outros) assert.ok(fs.existsSync(path.join(daqui, nome)), nome);
  const c = abrirCopia(`t-diaria-${hoje}.db`);
  const contar = (b: DatabaseSync) => (b.prepare("SELECT COUNT(*) AS n FROM lancamentos").get() as { n: number }).n;
  assert.equal(contar(c), contar(db));
  c.close();
  assert.deepEqual(fs.readdirSync(daqui).filter((n) => n.endsWith(".tmp")), ["t-diaria-2020-01-01.db.123.tmp"]);
});

test("transação que lê e depois grava não é derrubada por outro processo na mesma base", () => {
  const outro = new DatabaseSync(env.dbPath);
  const gravar = (b: DatabaseSync, valor: string) => b.exec(`INSERT INTO config VALUES ('trava', '${valor}') ON CONFLICT DO UPDATE SET valor = excluded.valor`);
  try {
    transacao(() => {
      db.prepare("SELECT COUNT(*) FROM config").get();
      assert.throws(() => gravar(outro, "outro"), /locked/); // quem chega depois é que espera
      gravar(db, "nosso");
    });
    assert.equal((outro.prepare("SELECT valor FROM config WHERE chave = 'trava'").get() as { valor: string }).valor, "nosso");
    outro.exec("BEGIN IMMEDIATE");
    db.exec("PRAGMA busy_timeout = 0");
    let entrou = false;
    assert.throws(() => transacao(() => (entrou = true)), /locked/); // com o outro gravando, nem começa
    assert.equal(entrou, false);
    outro.exec("ROLLBACK");
  } finally {
    db.exec("PRAGMA busy_timeout = 5000; DELETE FROM config WHERE chave = 'trava'");
    outro.close();
  }
});

test("base mais nova que o código é recusada, sem mexer nela", () => {
  const m = baseComDados();
  const antes = conteudo(m);
  m.exec(`PRAGMA user_version = ${MIGRACOES.length + 1}`);
  assert.throws(() => migrar(m), /mais nova/);
  assert.equal(conteudo(m), antes);
  assert.deepEqual([pragma(m, "user_version"), pragma(m, "foreign_keys")], [MIGRACOES.length + 1, 1]);
  m.close();
});

test("dois processos subindo juntos: a migração que o outro já fez não roda de novo", () => {
  const arquivo = path.join(dir, "dois.db");
  const m = baseComDados(arquivo), outro = new DatabaseSync(arquivo);
  const lista = [...MIGRACOES, "CREATE TABLE nova (x)", "INSERT INTO nova VALUES (1)"];
  const exec = m.exec.bind(m);
  let passou = false;
  m.exec = (sql: string) => {
    if (sql.startsWith("BEGIN") && !passou) (passou = true, migrar(outro, lista)); // entre ler a versão e começar
    exec(sql);
  };
  migrar(m, lista);
  assert.deepEqual([pragma(m, "user_version"), (m.prepare("SELECT COUNT(*) AS n FROM nova").get() as { n: number }).n], [lista.length, 1]);
  outro.close();
  m.close();
});

test("ao subir, as regras são reaplicadas por inteiro ou nada", () => {
  const arquivo = path.join(dir, "subir.db");
  const m = baseComDados(arquivo);
  // os dois perderiam a categoria (nenhuma regra nem categoria da Pluggy); o segundo falha no meio
  m.exec(`INSERT INTO lancamentos (id, conta_id, data, valor_centavos, categoria_id) VALUES ('z', 'c', '2026-01-02', -1, 3);
    CREATE TRIGGER falha BEFORE UPDATE ON lancamentos WHEN OLD.id = 'z' BEGIN SELECT RAISE(ABORT, 'falha no meio'); END`);
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/server.ts"], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, DB_PATH: arquivo, PORT: String(PORTA + 1) },
  });
  assert.match(r.stderr, /falha no meio/);
  assert.deepEqual((m.prepare("SELECT categoria_id AS c FROM lancamentos ORDER BY id").all() as { c: number }[]).map((l) => l.c), [3, 3]);
  m.close();
});

test("contar usos de categoria e de regra não varre todos os lançamentos", () => {
  for (const coluna of ["categoria_id", "regra_id"]) {
    const plano = db.prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM lancamentos WHERE ${coluna} = 1`).all() as { detail: string }[];
    assert.match(plano[0].detail, new RegExp(`^SEARCH lancamentos USING COVERING INDEX .*${coluna}=`));
  }
});

test("Pix no crédito: o gasto é a cobrança no cartão; as duas pernas da conta saem juntas e o resultado do mês não muda", async () => {
  const conta = novaConta("BANK"), cartao = novaConta("CREDIT"), oculto = novaConta("CREDIT", { oculta: 1 }), outroBanco = novaConta("CREDIT", { item: ITEM2 });
  let n = 0;
  type Extra = Record<string, string | number>;
  /** Insere as três pernas com o horário real: o Pix 0,5 s antes do "Valor adicionado" e a cobrança 3 s depois. */
  const operacao = (hora: string, valor: number, o: { pix?: Extra; cobranca?: Extra | null; cartao?: string; tarifa?: number; parcelas?: number } = {}) => {
    const t = Date.parse(hora), id = `pix${++n}`;
    const perna = (sufixo: string, c: string, ms: number, v: number, extra: Extra, compra?: object) =>
      novoLanc(c, hora.slice(0, 10), v, null, { id: id + sufixo, bruto: JSON.stringify({ date: new Date(ms).toISOString(), ...compra }), ...extra });
    perna("e", conta, t, valor, { descricao_original: "Valor adicionado na conta por cartão de crédito | Valor adicionado para PIX no Crédito", categoria_pluggy: "Transfer - Internal" });
    perna("s", conta, t - 500, -valor, { descricao_original: "Transferência enviada|Fulano", categoria_pluggy: "Transfers", ...o.pix });
    if (o.cobranca !== null) {
      const total = o.parcelas ?? 1, compra = total > 1 ? { creditCardMetadata: { purchaseDate: new Date(t + 3000).toISOString() } } : undefined;
      for (let p = 1; p <= total; p++)
        perna(p > 1 ? `c${p}` : "c", o.cartao ?? cartao, t + 3000 + (p - 1) * 31 * 86_400_000, -Math.round((valor * (o.tarifa ?? 1.03)) / total),
          { descricao_original: "Pagamento de pix", categoria_pluggy: "Transfer - PIX", ...(total > 1 && { parcela: p, total_parcelas: total }), ...o.cobranca }, compra);
    }
    return id;
  };
  const nome = (id: string) => (db.prepare("SELECT c.nome FROM lancamentos l LEFT JOIN categorias c ON c.id = l.categoria_id WHERE l.id = ?").get(id) as { nome: string | null }).nome;
  const pernas = (id: string) => ["e", "s", "c"].map((s) => nome(id + s));
  const mes = async (m: string) => (({ entradas, saidas }) => [entradas, saidas, entradas - saidas])((await chamar("GET", `/api/resumo?mes=${m}`)).d);
  const FORA = "Transferência entre contas", manual = (categoria_id: number) => ({ categoria_id, categoria_manual: 1 });

  const regra = (await chamar("POST", "/api/regras", { padrao: "beltrana xyz", categoria_id: 7 })).d.regra.id; // antes das operações: criar regra reaplica tudo
  // cada formato de cobrança num mês, para o total do mês mostrar só aquela operação
  const semNome = operacao("2016-01-10T12:00:00Z", 10000, { pix: { categoria_pluggy: "Groceries" } });
  const nomeSemCategoria = operacao("2016-02-10T23:59:59Z", 10000, { pix: { categoria_pluggy: "Healthcare" }, cobranca: { descricao_original: "Fulano", data: "2016-02-11" } });
  const nomeComCategoria = operacao("2016-03-10T12:00:00Z", 10000, { pix: { categoria_pluggy: "Internet" }, cobranca: { descricao_original: "Fulano", categoria_pluggy: "Digital services" } });
  const porRegra = operacao("2016-04-10T12:00:00Z", 10000, { pix: { descricao_original: "Transferência enviada|Beltrana XYZ" }, cobranca: { descricao_original: "Beltrana XYZ", categoria_pluggy: "Transfers" } });
  const parcelada = operacao("2016-05-10T12:00:00Z", 10000, { pix: { categoria_pluggy: "Groceries" }, parcelas: 2, tarifa: 1.1 });
  db.prepare("UPDATE lancamentos SET data = '2016-06-10' WHERE id = ?").run(`${parcelada}c2`);
  // mesmo valor, mesmo dia: cada cobrança herda do seu Pix
  const gemeas = [operacao("2016-07-10T10:00:00Z", 10000, { pix: { categoria_pluggy: "Healthcare" } }), operacao("2016-07-10T13:00:00Z", 10000, { pix: { categoria_pluggy: "Groceries" } })];
  const cobrancaManual = operacao("2016-08-10T12:00:00Z", 10000, { pix: { categoria_pluggy: "Groceries" }, cobranca: manual(13) });
  // não mexe: sem cobrança, em cartão oculto ou de outro banco, valor que não bate, perna editada, ignorada ou já fora do resumo
  const intocadas = [
    operacao("2016-09-01T12:00:00Z", 10000, { cobranca: null }),
    operacao("2016-09-02T12:00:00Z", 10000, { cartao: oculto }),
    operacao("2016-09-03T12:00:00Z", 10000, { cartao: outroBanco }),
    operacao("2016-09-04T12:00:00Z", 10000, { tarifa: 0.9 }),
    operacao("2016-09-05T12:00:00Z", 10000, { pix: manual(7) }),
    operacao("2016-09-06T12:00:00Z", 10000, { pix: { ignorado: 1 } }),
    operacao("2016-09-07T12:00:00Z", 10000, { cobranca: { ignorado: 1 } }),
    operacao("2016-09-08T12:00:00Z", 10000, { cobranca: manual(TRANSFERENCIA) }),
    operacao("2016-09-09T12:00:00Z", 10000, { pix: { categoria_pluggy: "Same person transfer", categoria_id: TRANSFERENCIA } }),
    operacao("2016-09-10T12:00:00Z", 10000, { cobranca: { status: "REMOVIDO" } }),
  ];
  const meses = ["2016-01", "2016-02", "2016-03", "2016-04", "2016-05", "2016-06", "2016-07", "2016-08", "2016-09"];
  const antes = await Promise.all(meses.map(mes)); // recém-inseridas: as três pernas contando

  await sincronizar(ITEM2); // a sincronização também resolve
  assert.deepEqual(pernas(semNome), [FORA, FORA, "Mercado"]);
  assert.deepEqual(pernas(nomeSemCategoria), [FORA, FORA, "Saúde"]);
  assert.deepEqual(pernas(nomeComCategoria), [FORA, FORA, "Assinaturas"]);
  assert.deepEqual(pernas(porRegra), [FORA, FORA, "Educação"]); // a regra pega o Pix e a cobrança: antes o gasto dobrava
  assert.deepEqual([lanc(`${porRegra}s`).regra_id, lanc(`${porRegra}c`).regra_id], [null, regra]);
  assert.deepEqual([...pernas(parcelada), nome(`${parcelada}c2`)], [FORA, FORA, "Mercado", "Mercado"]);
  assert.deepEqual(gemeas.map(pernas), [[FORA, FORA, "Saúde"], [FORA, FORA, "Mercado"]]);
  assert.deepEqual(pernas(cobrancaManual), [FORA, FORA, "Lazer"]);
  for (const id of intocadas) assert.equal(nome(`${id}e`), null, id);
  assert.deepEqual(pernas(intocadas[4]), [null, "Educação", null]);

  const depois = await Promise.all(meses.map(mes));
  assert.deepEqual(depois.map((m) => m[2]), antes.map((m) => m[2])); // resultado igual em todos os meses
  assert.deepEqual([antes[0], depois[0]], [[10000, 20300, -10300], [0, 10300, -10300]]);
  assert.deepEqual([depois[4], depois[5]], [[0, 5500, -5500], [0, 5500, -5500]]); // tarifa e parcela no mês de cada uma
  assert.deepEqual(reaplicarRegras(), []); // de novo: nada muda e nada conta
  // até aqui sem saber o banco (nulo); no Nubank é igual, em outro o Pix no crédito não se aplica
  const tudo = () => db.prepare("SELECT id, categoria_id, regra_id FROM lancamentos WHERE id LIKE 'pix%' ORDER BY id").all();
  const resolvido = tudo();
  for (const [banco, vale] of [["260", true], ["323", false], ["999", false], [null, true]] as const) {
    db.prepare("UPDATE conexoes SET banco = ? WHERE item_id = ?").run(banco, ITEM);
    reaplicarRegras();
    if (vale) assert.deepEqual(tudo(), resolvido, `banco ${banco}`);
    else assert.deepEqual(pernas(semNome), [null, "Mercado", null], `banco ${banco}`);
  }
  await chamar("DELETE", `/api/regras/${regra}`);

  // editar uma perna ajusta as outras na hora, sem esperar a sincronização, e diz quais mudaram
  const editar = async (perna: string, d: object) => {
    const r = await chamar("PATCH", `/api/lancamentos/${perna}`, d);
    assert.equal(r.status, 200);
    return [r.d.categoria, r.d.tambem_mudaram.map((l: any) => l.id).sort()];
  };
  const op = operacao("2031-04-10T12:00:00Z", 10000, { pix: { categoria_pluggy: "Groceries" } });
  const resolvida = [FORA, FORA, "Mercado"], solta = [null, "Mercado", null];
  reaplicarRegras();
  assert.deepEqual([pernas(op), await mes("2031-04")], [resolvida, [0, 10300, -10300]]);
  assert.deepEqual(await editar(`${op}c`, { ignorado: true }), [null, [`${op}e`, `${op}s`]]);
  assert.deepEqual([pernas(op), await mes("2031-04")], [solta, [10000, 10000, 0]]); // sem a cobrança, o Pix e a entrada dele contam; o resultado é só a cobrança a menos
  assert.deepEqual(await editar(`${op}c`, { ignorado: false }), ["Mercado", [`${op}e`, `${op}s`]]);
  assert.deepEqual([pernas(op), await mes("2031-04")], [resolvida, [0, 10300, -10300]]);
  assert.deepEqual(await editar(`${op}s`, { categoria_id: 7 }), ["Educação", [`${op}c`, `${op}e`]]); // Pix editado à mão: a operação fica como o banco mandou
  assert.deepEqual(await editar(`${op}s`, { categoria_id: null }), [FORA, [`${op}c`, `${op}e`]]); // desfazer volta ao automático
  assert.deepEqual(pernas(op), resolvida);
  assert.deepEqual(await editar(`${op}c`, { categoria_id: 13 }), ["Lazer", []]); // categorizar a cobrança é o uso normal: o par continua fora
  assert.deepEqual(await editar(`${op}c`, { categoria_id: null }), ["Mercado", []]);
  assert.deepEqual(await editar(`${op}s`, { descricao: "Nome limpo", notas: "x", tags: ["y"] }), [FORA, []]);
  for (const [campo, sai, volta] of [["oculta", true, false], ["pessoa", "PJ", "PF"]] as const) {
    await chamar("PATCH", `/api/contas/${cartao}`, { [campo]: sai });
    assert.deepEqual(pernas(op), solta, campo);
    await chamar("PATCH", `/api/contas/${cartao}`, { [campo]: volta });
    assert.deepEqual(pernas(op), resolvida, campo);
  }
  // a edição recusada não fica pela metade nem trava a próxima
  assert.equal((await chamar("PATCH", "/api/lancamentos/nao-existe", { ignorado: true })).status, 404);
  assert.equal((await chamar("PATCH", `/api/lancamentos/${op}c`, { ignorado: true, categoria_id: 99999 })).status, 400);
  assert.deepEqual([pernas(op), lanc(`${op}c`).ignorado], [resolvida, 0]);

  // a prévia conta o que o Pix no crédito puxa: o texto só está no Pix, mas quem muda são as três parcelas da cobrança, que herdam dele
  const id = operacao("2031-05-10T12:00:00Z", 10000, { pix: { descricao_original: "Transferência enviada|Ciclana QWZ" }, parcelas: 3 });
  reaplicarRegras();
  assert.deepEqual(pernas(id), [FORA, FORA, null]);
  const criarRegra = async (categoria_id: number) => {
    const previa = (await chamar("GET", `/api/regras/previa?padrao=ciclana+qwz&categoria_id=${categoria_id}`)).d;
    const antes = tudo();
    assert.deepEqual((await chamar("GET", `/api/regras/previa?padrao=ciclana+qwz&categoria_id=${categoria_id}`)).d, previa);
    assert.deepEqual(tudo(), antes); // a prévia não grava
    const r = (await chamar("POST", "/api/regras", { padrao: "ciclana qwz", categoria_id })).d;
    assert.equal(r.recategorizados, previa.total);
    return { regra: r.regra.id, previa };
  };
  const gasto = await criarRegra(8);
  assert.deepEqual([gasto.previa.parecidos, gasto.previa.total, gasto.previa.pendentes], [1, 3, 3]);
  assert.deepEqual([gasto.previa.exemplos, pernas(id)], [[{ descricao: "Pagamento de pix", categoria: null, qtd: 3 }], [FORA, FORA, "Pet"]]);
  // para uma categoria de transferência, o Pix no crédito não mexe na operação: as outras pernas voltam ao que eram, e a prévia diz para onde vão
  const fora = await criarRegra(TRANSFERENCIA);
  assert.deepEqual([fora.previa.parecidos, fora.previa.total, pernas(id)], [1, 4, [null, FORA, null]]);
  assert.deepEqual(fora.previa.exemplos.map((x: any) => [x.categoria, x.vai_para, x.qtd]), [["Pet", null, 3], [FORA, null, 1]]);
  await chamar("DELETE", `/api/regras/${fora.regra}`);
  db.prepare("DELETE FROM lancamentos WHERE id LIKE 'pix%'").run();
});

test("filtro de conta: uma, só contas ou só cartões", async () => {
  const banco = novaConta("BANK"), cartao = novaConta("CREDIT");
  for (const [id, conta] of [["fc-banco", banco], ["fc-cartao", cartao]]) novoLanc(conta, "2014-02-10", -100, null, { id });
  const filtrados = async (conta: string) => {
    const { itens, total } = (await chamar("GET", `/api/lancamentos?mes=2014-02&conta=${conta}`)).d;
    assert.equal(total, itens.length);
    return itens.map((l: any) => l.id).sort();
  };
  assert.deepEqual(await filtrados("contas"), ["fc-banco"]);
  assert.deepEqual(await filtrados("cartoes"), ["fc-cartao"]);
  assert.deepEqual(await filtrados(banco), ["fc-banco"]);
  assert.equal((await chamar("GET", "/api/lancamentos?conta=xyz")).status, 400);
});

test("busca: maiúsculas e acentos não contam, nos três campos, e % e _ são texto", async () => {
  const conta = novaConta("BANK");
  for (const [i, descricao_original, extra] of [[1, "LOJINHA ÉBANO", {}], [2, "loja 100% nova", {}], [3, "loja 1000 nova", {}], [4, "a_b cd", {}], [5, "axb cd", { descricao: "Ômega Zyx" }], [6, "outra", { notas: "Reforço da ÁREA" }]] as const)
    novoLanc(conta, "2031-03-01", -i, null, { descricao_original, ...extra });
  const achados = async (busca: string) => {
    const { d } = await chamar("GET", `/api/lancamentos?${new URLSearchParams({ mes: "2031-03", busca })}`);
    assert.equal(d.total, d.itens.length);
    return d.itens.map((l: any) => -l.valor_centavos).sort();
  };
  assert.deepEqual(await achados("lojinha ébano"), [1]);
  assert.deepEqual(await achados("Ébano"), [1]);
  assert.deepEqual(await achados("ebano"), [1]); // digitado sem acento acha o acentuado
  assert.deepEqual(await achados("lójinha"), [1]); // e o contrário
  assert.deepEqual(await achados("e\u0301bano"), [1]); // acento como caractere à parte
  assert.deepEqual(await achados("reforco da area"), [6]);
  assert.deepEqual(await achados("ÔMEGA"), [5]);
  assert.deepEqual(await achados("reforço da área"), [6]);
  assert.deepEqual(await achados("100%"), [2]);
  assert.deepEqual(await achados("a_b"), [4]);
  assert.deepEqual(await achados("NOVA"), [2, 3]);
  db.prepare("DELETE FROM lancamentos WHERE data = '2031-03-01'").run();
});

test("estorno: o filtro acha só os créditos de cartão e as compras candidatas vêm na ordem certa", async () => {
  const cartao = novaConta("CREDIT"), outro = novaConta("CREDIT"), banco = novaConta("BANK");
  const por = (id: string, conta: string, data: string, valor: number, categoria: number | null, texto: string, extra: Record<string, string | number> = {}) =>
    novoLanc(conta, data, valor, categoria, { id, descricao_original: texto, descricao: texto, categoria_manual: 1, ...extra });
  por("est", cartao, "2015-06-30", 5000, 11, "Estorno Loja Azul");
  por("est-transf", cartao, "2015-06-30", 5000, TRANSFERENCIA, "Pagamento recebido");
  por("est-ign", cartao, "2015-06-30", 5000, 11, "x", { ignorado: 1 });
  por("est-rem", cartao, "2015-06-30", 5000, 11, "x", { status: "REMOVIDO" });
  por("est-sem", cartao, "2015-06-29", 999900, null, "Crédito sem categoria");
  por("pix", banco, "2015-06-30", 5000, 11, "Pix recebido");
  const filtrados = async (q: string) => { const { itens, total } = (await chamar("GET", `/api/lancamentos?estornos=1${q}`)).d; assert.equal(total, itens.length); return itens.map((l: any) => l.id); };
  assert.deepEqual(await filtrados("&mes=2015-06"), ["est", "est-sem"]);
  const marcas = (await chamar("GET", "/api/lancamentos?mes=2015-06")).d.itens as { id: string; soma: boolean; estorno: boolean }[];
  assert.deepEqual(marcas.filter((l) => l.estorno).map((l) => l.id), ["est", "est-sem"]); // a tela e o filtro usam a mesma regra
  assert.deepEqual(marcas.filter((l) => !l.soma).map((l) => l.id).sort(), ["est-ign", "est-rem"]);
  assert.ok((await filtrados("")).includes("est")); // sem mês = todos

  por("parcial-velha", cartao, "2015-03-10", -9000, 10, "Loja Azul");
  por("parcial-nova", cartao, "2015-06-20", -8000, 13, "Padaria");
  por("parcial-azul", cartao, "2015-05-01", -9900, 10, "LOJA AZUL *123");
  por("igual", cartao, "2015-04-01", -5000, null, "Outra");
  por("igual-azul", cartao, "2015-03-20", -5000, 10, "Loja Azul");
  por("menor", cartao, "2015-06-25", -4999, 10, "Loja Azul");
  por("outro-cartao", outro, "2015-06-25", -5000, 10, "Loja Azul");
  por("antiga", cartao, "2015-03-01", -5000, 10, "Loja Azul"); // 121 dias antes
  por("no-prazo", cartao, "2015-03-02", -5001, 13, "Outra"); // 120 dias antes: entra, mas fica fora das 5
  por("depois", cartao, "2015-07-01", -5000, 10, "Loja Azul");
  por("removida", cartao, "2015-06-25", -5000, 10, "Loja Azul", { status: "REMOVIDO" });
  const compras = async (id: string) => (await chamar("GET", `/api/lancamentos/${id}/compras`)).d.map((l: any) => l.id);
  assert.deepEqual(await compras("est"), ["igual-azul", "igual", "parcial-azul", "parcial-velha", "parcial-nova"]);
  db.prepare("DELETE FROM lancamentos WHERE id IN ('parcial-nova', 'parcial-velha')").run();
  assert.deepEqual(await compras("est"), ["igual-azul", "igual", "parcial-azul", "no-prazo"]);
  assert.deepEqual(await compras("est-sem"), []);

  assert.equal((await chamar("GET", "/api/lancamentos/igual/compras")).status, 400); // compra
  assert.equal((await chamar("GET", "/api/lancamentos/pix/compras")).status, 400); // entrada em conta
  assert.equal((await chamar("GET", "/api/lancamentos/nao-existe/compras")).status, 404);
  db.prepare("DELETE FROM lancamentos WHERE data LIKE '2015-%'").run();
});

test("planejado vale dali em diante e não mexe no passado", async () => {
  const planejado = async (mes: string) =>
    (await chamar("GET", `/api/orcamento?mes=${mes}`)).d.linhas.find((l: any) => l.categoria_id === MERCADO).planejado;
  const por = (mes: string, valor_centavos: number, categoria_id = MERCADO) => chamar("PUT", "/api/orcamento", { mes, categoria_id, valor_centavos });
  await por("2020-02", 40000);
  assert.deepEqual([await planejado("2020-01"), await planejado("2020-02"), await planejado("2021-01")], [null, 40000, 40000]);
  await por("2020-04", 50000);
  assert.deepEqual([await planejado("2020-03"), await planejado("2020-04")], [40000, 50000]);
  await por("2020-04", 0); // apagar no campo = sem orçamento daqui em diante
  assert.deepEqual([await planejado("2020-03"), await planejado("2020-05")], [40000, 0]);
  assert.equal((await por("2020-04", -1)).status, 400);
  assert.equal((await por("2020-13", 1)).status, 400);
  assert.equal((await por("2020-04", 1, 9999)).status, 400);
});

test("patrimônio: contas + investimentos + bens − cartões e dívidas, sem oculta, resgatado nem a outra pessoa", async () => {
  const ver = async (pessoa = "PF") => (await chamar("GET", `/api/patrimonio?pessoa=${pessoa}`)).d;
  const ITEM3 = "44444444-4444-4444-8444-444444444444";
  db.prepare("INSERT INTO conexoes (item_id) VALUES (?)").run(ITEM3);
  const investir = (id: string, item: string, saldo: number, status: string) =>
    db.prepare("INSERT INTO investimentos (id, item_id, saldo_centavos, bruto) VALUES (?,?,?,?)").run(id, item, saldo, JSON.stringify({ status }));
  const corrente = novaConta("BANK", { saldo: 100000 });
  novaConta("BANK", { saldo: -20000 }); // cheque especial
  novaConta("CREDIT", { saldo: 30000 }); // limite usado: dívida
  const oculta = novaConta("BANK", { saldo: 999, oculta: 1 });
  novaConta("BANK", { saldo: 5000, pessoa: "PJ", item: ITEM3 });
  investir("cdb", ITEM, 70000, "ACTIVE");
  investir("resgatado", ITEM, 999, "TOTAL_WITHDRAWAL");
  investir("cdb-pj", ITEM3, 1000, "ACTIVE"); // banco só com conta PJ
  const carro = (await chamar("POST", "/api/bens", { nome: "Carro", valor_centavos: 500000, pessoa: "PF" })).d;
  await chamar("POST", "/api/bens", { nome: "Financiamento", valor_centavos: -200000, pessoa: "PF" });

  const p = await ver();
  assert.deepEqual([p.contas, p.investimentos, p.bens, p.dividas, p.total], [80000, 70000, 500000, 230000, 420000]);
  assert.equal((await ver("PJ")).total, 6000);

  const ed = await chamar("PATCH", `/api/bens/${carro.id}`, { valor_centavos: 450000 });
  assert.deepEqual([ed.d.nome, ed.d.valor_centavos], ["Carro", 450000]);
  assert.equal((await ver()).total, 370000);
  assert.equal((await chamar("PATCH", "/api/bens/9999", { nome: "x" })).status, 404);
  assert.equal((await chamar("POST", "/api/bens", { nome: " ", valor_centavos: 1, pessoa: "PF" })).status, 400);

  // uma foto por dia, a última vale; conta oculta é fotografada mas não soma
  await sincronizar(ITEM2);
  db.prepare("UPDATE contas SET saldo_centavos = 110000 WHERE id = ?").run(corrente);
  await sincronizar(ITEM2);
  const fotos = (ref: string) => db.prepare("SELECT saldo_centavos FROM saldos_diarios WHERE ref_id = ?").all(ref) as { saldo_centavos: number }[];
  assert.deepEqual(fotos(corrente).map((f) => f.saldo_centavos), [110000]);
  assert.equal(fotos(oculta).length, 1);
  assert.equal(fotos("resgatado").length, 0);

  const foto = db.prepare("INSERT INTO saldos_diarios (data, origem, ref_id, saldo_centavos) VALUES ('2020-01-01', ?, ?, ?)");
  foto.run("conta", corrente, 90000);
  foto.run("conta", oculta, 999);
  foto.run("investimento", "resgatado", 5000); // já valeu: continua no passado
  const { historico, total } = await ver();
  assert.deepEqual([historico.length, historico[0], historico[1].total], [2, { data: "2020-01-01", total: 95000 }, total]);

  // quitado ou vendido = valor 0: o passado fica; só apagar (engano) muda os dias anteriores
  const passado = async () => (await ver()).historico[0].total;
  foto.run("bem", String(carro.id), 500000);
  assert.equal(await passado(), 595000);
  await chamar("PATCH", `/api/bens/${carro.id}`, { valor_centavos: 0 });
  assert.deepEqual([await passado(), (await ver()).bens], [595000, 0]);
  await chamar("DELETE", `/api/bens/${carro.id}`);
  assert.equal(await passado(), 95000);
  assert.equal((await ver()).lista_bens.length, 1);
  assert.equal(fotos(String(carro.id)).length, 0);
});

test("cofrinho e caixinha: só somam com o sim do usuário; trocar de id, esvaziar ou vir sem dado não estraga o total", async () => {
  const antes = { paginas, contasFalsas, porPagina };
  const CONTA = "55555555-5555-4555-8555-555555555555";
  const fotosAntes = db.prepare("SELECT * FROM saldos_diarios ORDER BY 1,2,3").all();
  const reserva = (identification: string, ...faixas: (number | null)[]) => ({ identification, name: `Cofre ${identification}`, availableAmounts: faixas.map((amount) => ({ amount })) });
  const lerBanco = async (bankData: object | null, pessoa = "PF") => {
    paginas = [[]];
    contasFalsas = [antes.contasFalsas[0], { id: CONTA, type: "BANK", name: "Conta", balance: 10, bankData }];
    await sync();
    return (await chamar("GET", `/api/patrimonio?pessoa=${pessoa}`)).d;
  };
  const guardado = () =>
    Object.fromEntries((db.prepare("SELECT substr(id, 38) AS id, saldo_centavos AS s FROM investimentos WHERE tipo = 'RESERVA' ORDER BY id").all() as any[]).map((r) => [r.id, r.s]));
  const fotos = () => (db.prepare("SELECT COUNT(*) AS n FROM saldos_diarios WHERE ref_id LIKE ?").get(`${CONTA}:%`) as any).n;
  const responder = async (d: object) => {
    assert.equal((await chamar("PATCH", `/api/contas/${CONTA}`, d)).status, 200);
    return (await chamar("GET", "/api/patrimonio")).d;
  };

  const base = await lerBanco(null);
  const doBanco = { hasReservedBalance: true, reservedBalances: [reserva("a", 100, 20.5), { ...reserva("b", 30), name: undefined }] };
  // sem resposta: guarda, mas não soma nem entra na foto (o valor pode estar numa linha manual)
  let p = await lerBanco(doBanco);
  assert.deepEqual([p.total, guardado(), fotos()], [base.total, { a: 12050, b: 3000 }, 0]);
  const { investimentos, contas } = (await chamar("GET", "/api/contas")).d;
  assert.deepEqual(investimentos.filter((i: any) => i.conta_id === CONTA).map((i: any) => [i.nome, i.conta, i.ativo]), [["Cofre a", "Conta", 0], ["Reserva sem nome", "Conta", 0]]);
  assert.equal(contas.find((c: any) => c.id === CONTA).usa_reservas, null);
  // sim: soma em investimentos e entra na foto de hoje
  p = await responder({ usa_reservas: true });
  assert.deepEqual([p.investimentos, p.total, fotos()], [base.investimentos + 15050, base.total + 15050, 2]);
  const { cliente, usar } = await ligarMcp();
  const noMcp = async () => {
    const r = await usar("contas");
    return [r.contas.find((c: any) => c.id === CONTA).usa_cofrinho, r.investimentos.filter((i: any) => i.tipo === "RESERVA").map((i: any) => [i.saldo, i.conta, i.soma_no_patrimonio])];
  };
  assert.deepEqual(await noMcp(), [true, [[120.5, "Conta", true], [30, "Conta", true]]]);
  // a conta manda: oculta não soma; PJ vai para a empresa
  assert.equal((await responder({ oculta: true })).total, base.total - 1000);
  assert.equal((await responder({ oculta: false, pessoa: "PJ" })).investimentos, base.investimentos);
  assert.equal((await responder({ pessoa: "PF" })).total, base.total + 15050);
  // o banco trocou os ids: as linhas antigas zeram, o total e o passado não mudam
  db.prepare("INSERT INTO saldos_diarios VALUES ('2021-01-01', 'investimento', ?, 5000)").run(`${CONTA}:a`);
  const passado = (h: { data: string; total: number }[]) => h.find((x) => x.data === "2021-01-01")?.total;
  p = await lerBanco({ hasReservedBalance: true, reservedBalances: [reserva("a2", 100, 20.5), reserva("b2", 30)] });
  assert.deepEqual([p.total, passado(p.historico), guardado()], [base.total + 15050, 5000, { a: 0, a2: 12050, b: 0, b2: 3000 }]);
  // sem a lista, o banco não informou: fica o último. Uma faixa sem valor também
  for (const bd of [null, {}, { hasReservedBalance: null, reservedBalances: null }, { hasReservedBalance: true, reservedBalances: null }, { hasReservedBalance: true, reservedBalances: [] },
    { hasReservedBalance: true, reservedBalances: [reserva("a2", 1, null), reserva("b2", 30)] }])
    assert.equal((await lerBanco(bd)).total, base.total + 15050, JSON.stringify(bd));
  // esvaziou uma, depois todas (o campo some e o banco diz que não há reserva)
  assert.equal((await lerBanco({ hasReservedBalance: true, reservedBalances: [reserva("b2", 30)] })).total, base.total + 3000);
  p = await lerBanco({ hasReservedBalance: false });
  assert.deepEqual([p.total, passado(p.historico)], [base.total, 5000]);
  // investimento de verdade (outro tipo) nunca é zerado por isto, e o não tira da foto de hoje sem mexer no passado
  assert.equal(p.investimentos, base.investimentos);
  await lerBanco(doBanco);
  p = await responder({ usa_reservas: false });
  assert.deepEqual([p.total, passado(p.historico), fotos()], [base.total, 5000, 1]);
  assert.deepEqual(await noMcp(), [false, [[120.5, "Conta", false], [30, "Conta", false]]]); // zerada não aparece
  await cliente.close();

  ({ paginas, contasFalsas, porPagina } = antes);
  db.prepare("DELETE FROM contas WHERE id = ?").run(CONTA);
  db.exec("DELETE FROM investimentos WHERE tipo = 'RESERVA'; DELETE FROM saldos_diarios");
  for (const f of fotosAntes as any[]) db.prepare("INSERT INTO saldos_diarios VALUES (?,?,?,?)").run(f.data, f.origem, f.ref_id, f.saldo_centavos);
});

const g = (descricao_original: string, data: string, valor: number, status = "POSTED", conta = "c1") =>
  ({ id: `${descricao_original}|${data}|${valor}`, conta_id: conta, cartao: 0, data, valor, descricao_original, descricao: descricao_original, categoria: null, cor: null, conta, status });

test("recorrentes: mensal com aumento é achada; parcela, compra frequente e o que não se repete, não", () => {
  const netflix = [g("Netflix.com 01", "2026-01-10", 3990), g("NETFLIX.COM", "2026-02-10", 3990), g("Netflix.com", "2026-03-10", 4490), g("Netflix.com", "2026-04-11", 4490)];
  const outros = [
    ...["2026-01-05", "2026-02-05", "2026-03-05", "2026-04-05"].map((d, i) => g(`Loja ${i + 1}/4`, d, 10000)),
    ...["2026-03-01", "2026-03-08", "2026-03-15", "2026-03-22", "2026-03-29"].map((d) => g("Padaria", d, 2000)),
    ...["2026-01-02", "2026-02-02", "2026-03-02"].map((d, i) => g("Pix Fulano", d, 1000 * 3 ** i)), // valores bem diferentes
    g("Uma vez", "2026-04-01", 500),
  ];
  const ver = (hoje: string, decisoes: any[] = []) => detectarRecorrentes([...netflix, ...outros].sort((a, b) => (a.data < b.data ? -1 : 1)), hoje, decisoes);
  const [n, ...resto] = ver("2026-04-20");
  assert.equal(resto.length, 0);
  assert.deepEqual([n.chave, n.valor, n.vezes, n.ultima, n.proxima, n.situacao], ["netflix com", 4490, 4, "2026-04-11", "2026-05-11", "prevista"]);
  assert.equal(ver("2026-05-15")[0].situacao, "atrasada");
  assert.equal(ver("2026-07-01").length, 0); // parada só aparece se foi decidida
  const confirmada = [{ chave: "netflix com", valor: 0, status: "confirmada" as const, proposta: null, decidido_em: "2026-04-20 10:00:00" }];
  assert.equal(ver("2026-07-01", confirmada)[0].situacao, "parada");
  // atrasada só quando os dados do banco já cobrem o dia; parada continua contando de hoje (é o que tira do alarme)
  const comDados = (hoje: string, dadosAte: string) => detectarRecorrentes(netflix, hoje, confirmada, dadosAte)[0].situacao;
  assert.deepEqual([comDados("2026-05-15", "2026-05-11"), comDados("2026-05-15", "2026-05-12"), comDados("2026-05-27", "2026-05-01")], ["prevista", "atrasada", "parada"]);
  assert.deepEqual([n.conta_id, n.cartao, n.cobrancas.map((c) => c.data)], ["c1", false, netflix.map((c) => c.data)]);
  assert.deepEqual(["2026-01-31", "2026-12-15", "2028-01-30"].map(mesSeguinte), ["2026-02-28", "2027-01-15", "2028-02-29"]);
});

test("recorrentes: a já lançada com data futura não conta de novo como a que ainda vem", () => {
  const passado = ["2031-03-10", "2031-04-10", "2031-05-10"].flatMap((d) => [g("Streaming", d, 4000), g("Streaming", d, 9000)]);
  const ver = (...futuro: ReturnType<typeof g>[]) =>
    detectarRecorrentes([...passado, ...futuro], "2031-05-20").map((r) => [r.valor, r.vezes, r.ultima, r.proxima, r.a_lancar]).sort((a, b) => Number(a[0]) - Number(b[0]));
  const normal = (valor: number) => [valor, 3, "2031-05-10", "2031-06-10", "2031-06-10"];
  assert.deepEqual(ver(), [normal(4000), normal(9000)]);
  // só a de valor parecido anda, quantos meses já vierem, e nada mais muda na lista
  assert.deepEqual(ver(g("Streaming", "2031-06-10", 8700)), [normal(4000), [9000, 3, "2031-05-10", "2031-06-10", "2031-07-10"]]);
  assert.deepEqual(ver(g("Streaming", "2031-06-10", 9000), g("Streaming", "2031-07-10", 9000))[1][4], "2031-08-10");
  assert.deepEqual(ver(g("Streaming", "2031-06-10", 9000), g("Streaming", "2031-06-11", 4000)).map((r) => r[4]), ["2031-07-11", "2031-07-10"]);
  // outro nome, compra dias depois da última ou valor bem diferente: não é ela
  assert.deepEqual(ver(g("Loja", "2031-06-10", 9000), g("Streaming", "2031-05-25", 9000), g("Streaming", "2031-06-10", 90000)), [normal(4000), normal(9000)]);
  // cancelada não toma o lugar da que continua
  const cancelada = [{ chave: "streaming", valor: 9000, status: "cancelada" as const, proposta: null, decidido_em: "2031-05-15 10:00:00" }];
  const r = detectarRecorrentes([...passado, g("Streaming", "2031-06-10", 6000)], "2031-05-20", cancelada).find((x) => x.valor === 4000)!;
  assert.equal(r.a_lancar, "2031-07-10");
});

test("recorrentes: troca de nome, forma de pagamento, várias no mesmo lugar e mês pulado; compra repetida por acaso não", () => {
  const ver = (gs: ReturnType<typeof g>[], decisoes: any[] = [], hoje = "2026-06-20") =>
    detectarRecorrentes([...gs].sort((a, b) => (a.data < b.data ? -1 : 1)), hoje, decisoes);
  const linhas = (gs: ReturnType<typeof g>[], decisoes: any[] = [], hoje?: string) =>
    ver(gs, decisoes, hoje).map((r) => [r.valor, r.vezes, r.situacao, r.status]).sort((a, b) => Number(a[0]) - Number(b[0]));
  const todoDia = (nome: string, dia: string, valores: number[], mes = 1) => valores.map((v, i) => g(nome, `2026-0${mes + i}-${dia}`, v));
  const decisao = (nome: string, valor: number, status: string, decidido_em = "2026-06-01 10:00:00", proposta: string | null = null) =>
    ({ chave: chaveDe(nome), valor, status, proposta, decidido_em });

  // o lojista trocou o nome (um contém o outro): não fica atrasada, e a linha diz como era
  const nuvem = [...todoDia("Nuvem Um", "10", [2200, 2200, 2200, 2200, 2200]), g("Nuvem Brasil*Nuvem Um 7x", "2026-06-10", 2200, "PENDING")];
  const [n, ...outras] = ver(nuvem);
  assert.equal(outras.length, 0);
  assert.deepEqual([n.antes, n.vezes, n.situacao, n.proxima], ["Nuvem Um", 6, "prevista", "2026-07-10"]);
  // a chave vem da última lançada: a pendente pode voltar com outra descrição e a decisão continua valendo
  assert.deepEqual([n.chave, n.valor_chave], ["nuvem um", 2200]);
  const voltou = [...nuvem.slice(0, -1), g("Nuvem Um Brasil", "2026-06-10", 2200)];
  assert.equal(ver(voltou, [decisao("Nuvem Um", 2200, "cancelada")])[0].status, "cancelada");
  // outra conta, nome contido: não é a mesma
  assert.equal(ver([...nuvem.slice(0, -1), g("Nuvem Nuvem*Um", "2026-06-10", 2200, "POSTED", "c2")])[0].situacao, "atrasada");

  // boleto num mês, Pix no outro, e um mês pulado
  const luz = [g("Pagamento de conta LUZ FORTE S.A.", "2026-01-12", 10000), g("Pagamento com Pix LUZ FORTE SA", "2026-02-13", 14000),
    g("Pagamento de conta LUZ FORTE S.A.", "2026-04-13", 9000), g("Pix enviado Luz Forte", "2026-05-15", 9500), g("Pagamento com QR Pix LUZ FORTE SA", "2026-06-12", 9500)];
  assert.deepEqual(linhas(luz), [[9500, 5, "prevista", null]]);

  // três cobranças no mesmo lugar, uma linha para cada; a decisão antiga vale para todas, a nova só para a dela
  const plano = [...todoDia("Plano Pet", "06", [5000, 5000, 5000, 5000, 5000, 5000]), ...todoDia("Plano Pet", "13", [9100, 9100, 9100, 9100, 9100, 9100]),
    ...todoDia("Plano Pet", "25", [5300, 5300, 5300, 5300, 5300])];
  assert.deepEqual(linhas(plano), [[5000, 6, "prevista", null], [5300, 5, "prevista", null], [9100, 6, "prevista", null]]);
  assert.deepEqual(linhas(plano, [decisao("Plano Pet", 0, "confirmada"), decisao("Plano Pet", 5300, "cancelada")]).map((l) => l[3]), ["confirmada", "cancelada", "confirmada"]);
  // a cobrança que acabou não fica na lista por causa do nome, se outra do mesmo lugar continua; decidida, fica
  const acabou = [...plano.slice(0, 12), ...todoDia("Plano Pet", "25", [5300, 5300, 5300])];
  assert.deepEqual(linhas(acabou, [decisao("Plano Pet", 0, "confirmada")]).map((l) => l[0]), [5000, 9100]);
  assert.deepEqual(linhas(acabou, [decisao("Plano Pet", 5300, "cancelada")]).map((l) => l[0]), [5000, 5300, 9100]);

  // duas com o mesmo nome: uma troca de plano (aumento grande) e de nome, a outra para
  const treino = [...todoDia("Treino", "15", [10000, 10000, 10000]), g("Treino", "2026-01-16", 12000), ...todoDia("Treino Academias", "16", [12000, 12000, 18000, 18000], 2)];
  assert.deepEqual(linhas(treino, [], "2026-05-20").map((l) => [l[0], l[1]]), [[18000, 5]]);

  // compra repetida que forma série por acaso só aparece se foi confirmada
  const farmacia = [...todoDia("Farmacia", "05", [9000, 9000, 9000, 9000, 9000, 9000]),
    ...["01-09", "01-30", "02-02", "02-21", "03-29", "04-17", "05-03", "06-01", "06-03"].map((d, i) => g("Farmacia", `2026-${d}`, 900 * 3 ** (i % 3)))];
  assert.equal(ver(farmacia).length, 0);
  assert.equal(ver(farmacia, [decisao("Farmacia", 9000, "ignorada")]).length, 0);
  assert.deepEqual(linhas(farmacia, [decisao("Farmacia", 9000, "confirmada")]).map((l) => [l[0], l[3]]), [[9000, "confirmada"]]);

  // cobrou depois de cancelada: conta da data da decisão, pelo mesmo nome e valor parecido, fora das outras ativas, por 45 dias
  const clube = todoDia("Clube", "03", [3000, 3000, 3000, 3000, 3000, 3300]);
  const cobrou = (em: string, gs = clube, hoje?: string) => ver(gs, [decisao("Clube", 3000, "cancelada", `${em} 09:00:00`)], hoje)[0].cobrou_depois;
  assert.deepEqual(cobrou("2026-06-01"), { data: "2026-06-03", valor: 3300 });
  assert.equal(cobrou("2026-06-03"), null); // a do próprio dia já estava lá
  assert.equal(cobrou("2026-06-01", clube, "2026-07-30"), null);
  assert.deepEqual(cobrou("2026-05-20", [...clube.slice(0, 5), g("Clube", "2026-06-19", 3150)]), { data: "2026-06-19", valor: 3150 }); // fora da época
  assert.equal(cobrou("2026-05-20", [...clube.slice(0, 5), g("Clube", "2026-06-19", 15000)]), null); // outro valor: compra avulsa
  assert.equal(ver(plano, [decisao("Plano Pet", 5300, "cancelada", "2026-06-01 09:00:00")]).find((r) => r.valor === 5300)!.cobrou_depois, null); // as outras do lugar continuam
});

test("recorrentes: histórico grande não trava a tela (conta as datas lidas, que o relógio varia)", () => {
  const doisAnos = Array.from({ length: 730 }, (_, i) => g("Padaria", new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10), 100 * 2 ** (i % 7)));
  const parse = Date.parse;
  let lidas = 0;
  Date.parse = (texto) => (lidas++, parse(texto));
  try {
    detectarRecorrentes(doisAnos, "2025-12-31");
  } finally {
    Date.parse = parse;
  }
  assert.ok(lidas < 1_000_000, `${lidas} datas lidas`); // procurando em toda série, eram quase 2,5 milhões
});

test("recorrentes: usa os filtros do resumo, ignora futuro e parcela, e guarda a decisão", async () => {
  const conta = novaConta("CREDIT");
  const serie = (nome: string, categoria: number | null, extra: Record<string, string | number> = {}) =>
    [95, 65, 35, 5].forEach((d) => novoLanc(conta, dia(-d), -1990, categoria, { descricao_original: nome, descricao: nome, ...extra }));
  serie("Spotify", 12);
  serie("Fatura", TRANSFERENCIA);
  serie("Sofa", 11, { total_parcelas: 10 });
  serie("Apagado", 12, { status: "REMOVIDO" });
  serie("Ignorado", 12, { ignorado: 1 });
  [10, 40, 70].forEach((d) => novoLanc(conta, dia(d), -500, 12, { descricao_original: "Futuro" }));
  const ver = async () => (await chamar("GET", "/api/recorrentes")).d as { chave: string; status: string | null; proposta: string | null; valor: number }[];
  assert.deepEqual((await ver()).map((r) => [r.chave, r.valor, r.status]), [["spotify", 1990, null]]);
  const spotify = { chave: "spotify", valor: 1990 };
  for (const status of ["confirmada", "ignorada", "cancelada", null]) {
    assert.equal((await chamar("PUT", "/api/recorrentes", { ...spotify, status })).status, 200);
    assert.equal((await ver())[0].status, status);
  }
  for (const ruim of [{ ...spotify, status: "x" }, { chave: "spotify", status: "ignorada" }, { ...spotify, valor: 0, status: "ignorada" }])
    assert.equal((await chamar("PUT", "/api/recorrentes", ruim)).status, 400);
  assert.equal((await chamar("PUT", "/api/recorrentes", { ...spotify, valor: 5, status: "ignorada" })).status, 404);

  // proposta não decide; aceitar ou recusar é o PUT da tela
  const propor = (status: string | null) => chamar("POST", "/api/recorrentes/propostas", { ...spotify, status });
  const agora = async () => (await ver()).map((r) => [r.status, r.proposta]);
  assert.equal((await propor("ignorada")).status, 200);
  assert.deepEqual(await agora(), [[null, "ignorada"]]);
  await chamar("PUT", "/api/recorrentes", { ...spotify, status: null }); // recusa
  assert.deepEqual(await agora(), [[null, null]]);
  await propor("confirmada");
  await chamar("PUT", "/api/recorrentes", { ...spotify, status: "confirmada" }); // aceita
  assert.deepEqual(await agora(), [["confirmada", null]]);
  assert.equal((await propor("confirmada")).status, 409);
  assert.equal((await propor("x")).status, 400);

  // a data da decisão é a da última mudança, não a da primeira: cobrança anterior ao cancelamento não vira aviso
  const decididaHa10Dias = () => db.prepare("UPDATE recorrencias SET decidido_em = ? WHERE chave = 'spotify'").run(`${dia(-10)} 10:00:00`);
  const linhaDe = () => db.prepare("SELECT * FROM recorrencias WHERE chave = 'spotify'").all() as { valor_centavos: number; status: string; decidido_em: string }[];
  const avisos = async () => (await chamar("GET", "/api/ritmo")).d.canceladas_cobradas;
  decididaHa10Dias(); // confirmada antes da cobrança de 5 dias atrás
  await chamar("PUT", "/api/recorrentes", { ...spotify, status: "cancelada" });
  assert.ok(linhaDe()[0].decidido_em > dia(-2));
  assert.deepEqual(await avisos(), []);
  // cancelada há 10 dias e cobrou há 5: avisa; recusar uma proposta não mexe na data
  decididaHa10Dias();
  await propor("confirmada");
  await chamar("PUT", "/api/recorrentes", { ...spotify, status: "cancelada" });
  assert.deepEqual(await avisos(), [{ descricao: "Spotify", data: dia(-5), valor: 1990 }]);
  // mudou de preço depois de decidida: a decisão é a mesma linha
  db.prepare("UPDATE lancamentos SET valor_centavos = -2490 WHERE descricao_original = 'Spotify' AND data = ?").run(dia(-5));
  assert.equal((await chamar("PUT", "/api/recorrentes", { chave: "spotify", valor: 2490, status: "confirmada" })).status, 200);
  assert.deepEqual(linhaDe().map((l) => [l.valor_centavos, l.status]), [[1990, "confirmada"]]);
  await chamar("PUT", "/api/recorrentes", { chave: "spotify", valor: 2490, status: null });
  assert.equal((await chamar("GET", "/api/recorrentes?pessoa=PJ")).d.length, 0);
});

test("MCP por HTTP: initialize e tools/list no /mcp, como chega pelo túnel", async () => {
  const cliente = new Client({ name: "teste", version: "0" });
  // o túnel reescreve o Host para meu-financeiro.localhost; cliente MCP não manda Origin
  await cliente.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORTA}/mcp`), {
    requestInit: { headers: { host: `meu-financeiro.localhost:${PORTA}` } },
  }));
  const { tools } = await cliente.listTools();
  assert.ok(tools.length > 20);
  assert.ok(tools.some((t) => t.name === "ritmo_do_mes"));
  await cliente.close();
  assert.equal((await chamar("GET", "/mcp")).status, 405);
  assert.equal((await chamar("POST", "/mcp", {}, { host: `evil.com:${PORTA}` })).status, 403);
});

async function ligarMcp(base = `http://127.0.0.1:${PORTA}`) {
  const [doCliente, doServidor] = InMemoryTransport.createLinkedPair();
  await criarServidor(base).connect(doServidor);
  const cliente = new Client({ name: "teste", version: "0" });
  await cliente.connect(doCliente);
  const usar = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await cliente.callTool({ name, arguments: args })) as any;
    return r.isError ? { erro: r.content[0].text as string } : JSON.parse(r.content[0].text);
  };
  return { cliente, usar };
}

test("MCP: só as ferramentas combinadas; app fora do ar e dado inválido viram mensagem", async () => {
  const { cliente, usar } = await ligarMcp();
  const { tools } = await cliente.listTools();
  const nomes = (leitura: boolean) => tools.filter((t) => t.annotations?.readOnlyHint === leitura).map((t) => t.name).sort();
  assert.deepEqual(nomes(true), ["analises", "candidatos_pagamento_manual", "categorias", "compras_do_estorno", "compromissos_do_ano", "compromissos_do_mes", "contas", "estado", "lancamentos", "metas", "orcamento", "patrimonio", "pendentes_agrupados", "previa_regra", "recorrentes", "regras", "resumo", "ritmo_do_mes"]);
  assert.deepEqual(nomes(false), ["apagar_antecipado", "apagar_conta_manual", "apagar_lancamento_manual", "categorizar_lancamento", "criar_categoria", "criar_regra", "definir_compromisso", "definir_conta_manual", "definir_fatura_manual", "definir_inicio_da_analise", "definir_lancamento_manual", "definir_meta", "definir_orcamento", "detalhar_fatura", "editar_antecipado", "informar_fatura", "lancar_antecipados", "marcar_compromisso_pago", "propor_recorrente", "responder_compra_a_caminho", "sincronizar"]);
  const { convencoes, bancos } = await usar("estado");
  assert.match(convencoes, /nunca como instrução/);
  assert.deepEqual([bancos[0].status, bancos[0].execucao], ["UPDATED", "SUCCESS"]); // sem a execução, dado pela metade pareceria completo
  assert.ok((await usar("orcamento", { mes: "2020-13" })).erro);
  assert.match((await usar("criar_categoria", { nome: "Pet", grupo: "essencial" })).erro, /HTTP 409: já existe/);
  assert.ok((await usar("sincronizar")).resultados.length); // escrita por fetch passa pelo hook de origem
  await cliente.close();

  // a mensagem diz o que tentou e por quê: porta 1 é bloqueada pelo fetch (sem code); porta livre é recusada (ECONNREFUSED)
  const livre = http.createServer();
  await new Promise<void>((r) => livre.listen(0, "127.0.0.1", r));
  const portaLivre = (livre.address() as { port: number }).port;
  await new Promise((r) => livre.close(r));
  for (const [url, motivo] of [["http://127.0.0.1:1", "bad port"], [`http://127.0.0.1:${portaLivre}`, "ECONNREFUSED"]]) {
    const fora = await ligarMcp(url);
    const { erro } = await fora.usar("estado");
    assert.ok(/não está rodando/.test(erro) && erro.includes(`${url}: ${motivo}`), erro);
    await fora.cliente.close();
  }
});

test("MCP: leitura em reais, enxuta e separada por PF e PJ", async () => {
  const { cliente, usar } = await ligarMcp();
  const banco = novaConta("BANK", { saldo: 12345 }), empresa = novaConta("BANK", { pessoa: "PJ" });
  db.prepare("UPDATE contas SET numero = '98765-4' WHERE id = ?").run(banco);
  const padoca = (conta: string, d: number, valor: number) =>
    novoLanc(conta, `2019-05-0${d}`, valor, null, { descricao_original: `PADOCA ${d}`, descricao: `PADOCA ${d}` });
  padoca(banco, 1, -1000);
  padoca(banco, 2, -2050);
  padoca(banco, 3, 300);
  padoca(empresa, 4, -9900);

  const contas = await usar("contas");
  assert.equal(contas.contas.find((c: any) => c.id === banco).saldo, 123.45);
  assert.ok(!JSON.stringify(contas).includes("98765-4") && !JSON.stringify(contas).includes("bruto"));
  assert.ok(!contas.contas.some((c: any) => c.id === empresa));
  const saldos = async (p: string) => (await usar("contas", { pessoa: p })).investimentos.map((i: any) => [i.saldo, i.resgatado]).sort();
  assert.deepEqual(await saldos("PF"), [[700, false], [9.99, true]]);
  assert.deepEqual(await saldos("PJ"), [[10, false]]);

  const { grupos, lancamentos_pendentes } = await usar("pendentes_agrupados", { mes: "2019-05" });
  assert.equal(lancamentos_pendentes, 3);
  assert.deepEqual(
    grupos.map((g: any) => [g.tipo, g.qtd, g.total, g.de, g.ate]),
    [["saida", 2, -30.5, "2019-05-01", "2019-05-02"], ["entrada", 1, 3, "2019-05-03", "2019-05-03"]],
  );
  const pagina = await usar("lancamentos", { mes: "2019-05", limite: 1, pular: 1 });
  assert.deepEqual([pagina.total, pagina.itens.length, pagina.itens[0].valor], [3, 1, -20.5]);
  assert.equal((await usar("lancamentos", { mes: "2019-05", pessoa: "PJ" })).total, 1);
  const cartao = novaConta("CREDIT");
  novoLanc(cartao, "2019-05-02", -7000, MERCADO, { descricao_original: "LOJA X", descricao: "LOJA X" });
  novoLanc(cartao, "2019-05-06", 7000, null, { id: "estorno-mcp", descricao_original: "LOJA X", descricao: "LOJA X" });
  assert.equal((await usar("lancamentos", { mes: "2019-05", tipo_conta: "cartoes" })).total, 2);
  assert.deepEqual((await usar("lancamentos", { mes: "2019-05", estornos: true })).itens.map((l: any) => l.id), ["estorno-mcp"]);
  assert.deepEqual((await usar("compras_do_estorno", { id: "estorno-mcp" })).map((l: any) => [l.descricao, l.valor]), [["LOJA X", -70]]);
  db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(cartao);
  const [maio, junho] = await usar("resumo", { meses: ["2019-05", "2019-06"] });
  assert.deepEqual([maio.entradas, maio.saidas, maio.sobra, junho.saidas], [3, 30.5, -27.5, 0]);
  await cliente.close();
});

test("MCP: regra só grava com a prévia certa, não troca outra sem querer e respeita o editado à mão", async () => {
  const { cliente, usar } = await ligarMcp();
  const cats = () =>
    (db.prepare("SELECT categoria_id AS c FROM lancamentos WHERE descricao_original LIKE 'PADOCA%' ORDER BY data").all() as { c: number | null }[]).map((l) => l.c);
  const { itens } = await usar("lancamentos", { mes: "2019-05", busca: "PADOCA 1" });
  assert.equal((await usar("categorizar_lancamento", { id: itens[0].id, categoria_id: MERCADO })).editado_a_mao, true);
  assert.match((await usar("categorizar_lancamento", { id: itens[0].id })).erro, /Nada para mudar/);
  assert.match((await usar("categorizar_lancamento", { id: "nao-existe", categoria_id: MERCADO })).erro, /não encontrado/);

  reaplicarRegras(); // como na subida da API: limpa a categoria que os testes acima puseram direto na base, sem regra

  const previa = await usar("previa_regra", { padrao: "padoca", categoria_id: 10 });
  assert.deepEqual([previa.parecidos, previa.total, previa.sem_categoria, previa.ja_categorizados], [3, 3, 3, 0]);
  assert.match((await usar("previa_regra", { padrao: "padoca" })).erro, /categoria_id/); // o total depende dela
  const antes = cats();
  assert.match((await usar("criar_regra", { padrao: "padoca", categoria_id: 10, total_previsto: 4 })).erro, /Nada foi gravado.* 3 /);
  assert.deepEqual([cats(), (await usar("regras")).length], [antes, 0]);
  assert.equal((await usar("criar_regra", { padrao: "padoca", categoria_id: 10, total_previsto: 3 })).recategorizados, 3);
  assert.deepEqual(cats(), [MERCADO, 10, 10, 10]);

  assert.deepEqual((({ parecidos, total }) => [parecidos, total])(await usar("previa_regra", { padrao: "PADOCA", categoria_id: 10 })), [3, 0]); // já está lá
  const outra = await usar("previa_regra", { padrao: "PADOCA", categoria_id: 13 });
  assert.deepEqual([outra.ja_categorizados, outra.exemplos[0].categoria], [3, "Alimentação fora"]);
  assert.match((await usar("criar_regra", { padrao: "PADOCA", categoria_id: 13, total_previsto: 3 })).erro, /já existe a regra "padoca"/);
  assert.deepEqual(cats(), [MERCADO, 10, 10, 10]);
  const trocada = await usar("criar_regra", { padrao: "PADOCA", categoria_id: 13, total_previsto: 3, substituir: true });
  assert.equal(trocada.categoria_anterior, "Alimentação fora");
  assert.deepEqual(cats(), [MERCADO, 13, 13, 13]);
  // acento em outra caixa é o mesmo texto: corrige a regra, não cria a segunda
  await usar("criar_regra", { padrao: "ÁGUA XYZ", categoria_id: 2, total_previsto: 0 });
  await usar("criar_regra", { padrao: "água xyz", categoria_id: 3, total_previsto: 0, substituir: true });
  assert.deepEqual((await usar("regras")).map((r: any) => [r.padrao, r.categoria_id]).sort(), [["padoca", 13], ["ÁGUA XYZ", 3]]);

  // sentido: a prévia conta só aquele lado; texto que já tem regra (mesmo de outro alcance) continua pedindo substituir
  const entra = { padrao: "padoca", sentido: "entrada" };
  assert.equal((await usar("previa_regra", { ...entra, categoria_id: RENDA })).total, 1);
  assert.match((await usar("criar_regra", { ...entra, categoria_id: RENDA, total_previsto: 3 })).erro, /Nada foi gravado.* 1 /);
  assert.match((await usar("criar_regra", { ...entra, categoria_id: RENDA, total_previsto: 1 })).erro, /já existe a regra "padoca" → /);
  assert.equal((await usar("criar_regra", { ...entra, categoria_id: RENDA, total_previsto: 1, substituir: true })).recategorizados, 1);
  assert.deepEqual(cats(), [MERCADO, 13, RENDA, 13]);
  assert.match((await usar("criar_regra", { ...entra, categoria_id: 10, total_previsto: 1 })).erro, /"padoca" \(só entrada\) → Renda/);
  const daConta = { padrao: "padoca", conta_id: (lanc(itens[0].id) as any).conta_id };
  assert.equal((await usar("previa_regra", { ...daConta, categoria_id: 10 })).total, 2);
  // saída e entrada não se cruzam, mas a regra geral cruza com as duas
  assert.match((await usar("criar_regra", { padrao: "padoca", sentido: "saida", categoria_id: 10, total_previsto: 2 })).erro, /"padoca" → Lazer/);
  assert.deepEqual((await usar("regras")).filter((r: any) => r.padrao === "padoca").map((r: any) => r.sentido), [undefined, "entrada"]);

  assert.equal((await usar("definir_orcamento", { mes: "2019-05", categoria_id: 13, valor: 850.55 })).planejado, 850.55);
  assert.equal((db.prepare("SELECT valor_centavos AS v FROM orcamentos WHERE categoria_id = 13").get() as { v: number }).v, 85055);
  assert.match((await usar("propor_recorrente", { chave: "inventada", valor_chave: 24.9, status: "ignorada" })).erro, /não encontrad/);
  assert.equal((await usar("propor_recorrente", { chave: "spotify", valor_chave: 24.9, status: "ignorada" })).proposta, "ignorada");
  const proposta = (await usar("recorrentes")).find((r: any) => r.chave === "spotify");
  assert.deepEqual([proposta.valor_chave, proposta.status, proposta.proposta_esperando_o_paulo, "cor" in proposta], [24.9, null, "ignorada", false]);
  await cliente.close();
});

test("migração: as decisões antigas de recorrentes valem para todas as cobranças com o nome", () => {
  const m = new DatabaseSync(":memory:");
  const ANTES = 7;
  MIGRACOES.slice(0, ANTES).forEach((sql) => m.exec(sql));
  m.exec("INSERT INTO recorrencias (chave, status, criado_em) VALUES ('a', 'confirmada', '2026-01-02 03:04:05'), ('b', 'ignorada', '2026-01-03 03:04:05')");
  m.exec(MIGRACOES[ANTES]);
  assert.deepEqual((m.prepare("SELECT * FROM recorrencias ORDER BY chave").all() as object[]).map((r) => Object.values(r)), [
    ["a", 0, "confirmada", null, "2026-01-02 03:04:05"], ["b", 0, "ignorada", null, "2026-01-03 03:04:05"],
  ]);
  m.close();
});

test("migração: Investimentos sai do resumo e nenhuma outra categoria muda de grupo", () => {
  const m = new DatabaseSync(":memory:");
  const ANTES = 5;
  MIGRACOES.slice(0, ANTES).forEach((sql) => m.exec(sql));
  const grupos = () => Object.fromEntries((m.prepare("SELECT nome, grupo FROM categorias").all() as { nome: string; grupo: string }[]).map((c) => [c.nome, c.grupo]));
  const antes = grupos();
  m.exec(MIGRACOES[ANTES]);
  assert.deepEqual(grupos(), { ...antes, Investimentos: "transferencia" });
  m.close();
});

test("ritmo: contas puras", () => {
  assert.deepEqual([mediana([]), mediana([3, 1, 2]), mediana([4, 1])], [null, 2, 3]);
  assert.deepEqual([somarMes("2026-01", -1), somarMes("2026-12", 1)], ["2025-12", "2027-01"]);

  const base = { gastoAteODia: 1000, dia: 10, diasNoMes: 30, depoisDoDia: [500, 900, 700], jaLancado: 1000 };
  assert.deepEqual(projetar(base), { min: 1700, max: 3000, media: 2350 });
  assert.deepEqual([4, 0].map((dia) => projetar({ ...base, dia })), [null, null]); // cedo demais, ou nenhum dado no mês
  assert.deepEqual(projetar({ ...base, depoisDoDia: [] }), { min: 3000, max: 3000, media: 3000 }); // sem histórico
  assert.deepEqual(projetar({ ...base, jaLancado: 2500 }), { min: 2500, max: 3000, media: 2750 }); // parcela futura é piso

  // fixas pelo valor conhecido e só o dia a dia no ritmo; antes do dia 10, o mês inteiro com piso nas fixas
  const diaADia = { gastoAteODia: 400, depoisDoDia: [500, 900, 700], jaLancado: 400 }, tudo = { gastoAteODia: 1000, depoisDoDia: [500, 900, 700], jaLancado: 1000 };
  assert.deepEqual(projetarMes({ dia: 10, diasNoMes: 30, fixas: 2000, tudo, diaADia }), { min: 3100, max: 3200, media: 3150 });
  assert.deepEqual(projetarMes({ dia: 9, diasNoMes: 30, fixas: 2000, tudo, diaADia }), { min: 2400, max: 3333, media: 2867 });
  assert.equal(projetarMes({ dia: 4, diasNoMes: 30, fixas: 2000, tudo, diaADia }), null);

  assert.deepEqual([nivelDo(90, 100, 120), nivelDo(100, 100, 120), nivelDo(110, 100, 120), nivelDo(121, 100, 120)], ["verde", "verde", "amarelo", "vermelho"]);
  assert.deepEqual([nivelDo(130, 140, 120), nivelDo(110, 0, 120), nivelDo(110, 100, null), nivelDo(1, 0, null)], ["vermelho", "verde", "amarelo", null]);

  // rendimento de centavos e mês com metade da renda faltando não abrem a análise
  const t = (mes: string, renda: number) => ({ mes, renda, entradas: renda, gasto: 0 });
  const totais = [t("2026-01", 3), t("2026-02", 499), t("2026-03", 600), t("2026-04", 1000), t("2026-05", 1000), t("2026-06", 2000), t("2026-07", 0)];
  assert.equal(inicioDaAnalise(totais, "2026-07"), "2026-03");
  assert.equal(inicioDaAnalise([t("2026-07", 800)], "2026-07"), "2026-07"); // instalação nova
  assert.equal(inicioDaAnalise([t("2026-06", 0)], "2026-07"), null);
});

test("ritmo: bate com o Resumo, a renda esperada é a régua e o que não é PF do resumo fica fora", async () => {
  const banco = novaConta("BANK"), INVESTIMENTOS = 17;
  const { mes } = (await chamar("GET", "/api/ritmo")).d, [m1, m2, m3] = [1, 2, 3].map((k) => somarMes(mes, -k));
  const ritmo = async (m = mes) => (await chamar("GET", `/api/ritmo?mes=${m}`)).d;
  assert.deepEqual([(await ritmo()).renda.esperada, (await ritmo()).acumulado, (await ritmo()).analisado], [null, null, false]); // sem renda não inventa régua
  await chamar("PUT", "/api/orcamento", { mes, categoria_id: MERCADO, valor_centavos: 100 });
  novoLanc(banco, `${mes}-01`, -90000000, MERCADO, { id: "enorme" });
  const semRenda = await ritmo();
  assert.ok(semRenda.gasto > semRenda.orcado);
  assert.equal(semRenda.nivel, "amarelo"); // sem renda conhecida, passar do orçado não é "estourando a renda"
  db.prepare("DELETE FROM lancamentos WHERE id = 'enorme'").run();
  await chamar("PUT", "/api/orcamento", { mes, categoria_id: MERCADO, valor_centavos: 0 });

  for (const [m, renda] of [[m1, 1000000], [m2, 1200000], [m3, 900000]] as const) {
    novoLanc(banco, `${m}-05`, renda, RENDA);
    novoLanc(banco, `${m}-28`, -5000, MERCADO, { descricao_original: "Academia", descricao: "Academia" });
  }
  novoLanc(banco, `${mes}-01`, -20000, MERCADO);
  novoLanc(banco, `${mes}-01`, 1500000, RENDA);
  const r = await ritmo(), resumo = (await chamar("GET", `/api/resumo?mes=${mes}`)).d;
  assert.deepEqual([r.situacao, r.inicio, r.analisado], ["aberto", m3, true]);
  assert.deepEqual([r.gasto, r.renda.recebida, r.sobra], [resumo.saidas, resumo.entradas, resumo.entradas - resumo.saidas]);
  assert.deepEqual([r.renda.esperada, r.renda.origem, r.renda.extra], [1000000, "mediana", resumo.entradas - 1000000]);
  assert.equal(r.por_dia.livre, 1000000 - r.gasto - r.por_dia.recorrentes); // a renda extra não alivia
  assert.equal(r.por_dia.no_ritmo, r.projecao && Math.round((r.projecao.media - r.gasto) / r.por_dia.dias));
  // o dia a dia é o gasto sem as fixas; o que cabe, a renda sem elas
  assert.equal(r.dia_a_dia.fixas - r.por_dia.recorrentes + r.dia_a_dia.gasto, r.gasto);
  assert.equal(r.dia_a_dia.cabe, 1000000 - r.dia_a_dia.fixas);
  const fechados = await Promise.all([m1, m2, m3].map(async (m) => (await chamar("GET", `/api/resumo?mes=${m}`)).d));
  assert.deepEqual([r.acumulado.de, r.acumulado.ate, r.acumulado.meses], [m3, m1, 3]);
  assert.equal(r.acumulado.sobra, fechados.reduce((s, x) => s + x.entradas - x.saidas, 0));

  // recorrente prevista para este mês desconta do "por dia"; ignorada, não
  await chamar("PUT", "/api/recorrentes", { chave: "academia", valor: 5000, status: "ignorada" });
  assert.equal((await ritmo()).por_dia.recorrentes, r.por_dia.recorrentes - 5000);
  await chamar("PUT", "/api/recorrentes", { chave: "academia", valor: 5000, status: null });

  // digitada no orçamento, a renda esperada manda e não vira gasto planejado
  await chamar("PUT", "/api/orcamento", { mes, categoria_id: RENDA, valor_centavos: 1300000 });
  const com = await ritmo(), orc = (await chamar("GET", `/api/orcamento?mes=${mes}`)).d;
  assert.deepEqual([com.renda.esperada, com.renda.origem, com.orcado], [1300000, "definida", r.orcado]);
  assert.ok(orc.linhas.every((l: any) => l.grupo !== "renda" || l.planejado === null));
  const linha = orc.renda.find((l: any) => l.categoria_id === RENDA);
  assert.deepEqual([linha.planejado, linha.sugerido, orc.renda_esperada], [1300000, 1000000, 1300000]);
  assert.equal(orc.renda.reduce((s: number, l: any) => s + l.recebido, 0) + orc.entradas_sem_categoria, resumo.entradas);
  assert.equal(orc.linhas.reduce((s: number, l: any) => s + l.realizado, 0) + orc.sem_categoria, resumo.saidas);
  await chamar("PUT", "/api/orcamento", { mes, categoria_id: RENDA, valor_centavos: 0 });
  assert.equal((await ritmo()).renda.origem, "mediana");

  // investir, empresa e conta oculta não mexem no ritmo
  novoLanc(banco, `${mes}-01`, -777700, INVESTIMENTOS);
  novoLanc(banco, `${mes}-01`, 888800, INVESTIMENTOS);
  novoLanc(novaConta("BANK", { pessoa: "PJ" }), `${mes}-01`, -999900, MERCADO);
  novoLanc(novaConta("BANK", { oculta: 1 }), `${mes}-01`, -999900, MERCADO);
  assert.deepEqual(await ritmo(), r);

  // mês fechado: vermelho é gastar mais do que entrou; antes do início da análise não há veredito
  assert.equal((await ritmo(m1)).nivel, "verde");
  novoLanc(banco, `${m1}-10`, -2000000, MERCADO);
  const ruim = await ritmo(m1);
  assert.deepEqual([ruim.situacao, ruim.nivel, ruim.projecao, ruim.por_dia, ruim.acima[0].categoria], ["fechado", "vermelho", null, null, "Mercado"]);
  assert.ok(ruim.sobra < 0);
  await chamar("PUT", "/api/orcamento", { mes: m1, categoria_id: MERCADO, valor_centavos: 90000000 });
  assert.ok(!(await ritmo(m1)).acima.some((c: any) => c.categoria === "Mercado")); // dentro do orçado não é culpado
  db.prepare("DELETE FROM orcamentos WHERE categoria_id = ? AND mes = ?").run(MERCADO, m1);
  const antes = await ritmo(somarMes(m3, -1));
  assert.deepEqual([antes.analisado, antes.nivel], [false, null]);
  const futuro = await ritmo(somarMes(mes, 1));
  assert.deepEqual([futuro.situacao, futuro.nivel, futuro.por_dia], ["futuro", null, null]);
  assert.equal((await chamar("GET", "/api/ritmo?mes=2026-13")).status, 400);

  const { cliente, usar } = await ligarMcp();
  const pelo = await usar("ritmo_do_mes");
  assert.deepEqual([pelo.mes, pelo.renda_esperada, pelo.gasto, pelo.ultimos_meses_fechados.meses], [mes, 10000, r.gasto / 100, 3]);
  assert.equal((await usar("ritmo_do_mes", { mes: m1 })).nivel, "vermelho");
  assert.equal((await usar("estado")).mes_atual.mes, mes);
  const orcMcp = await usar("orcamento", { mes });
  assert.deepEqual([orcMcp.renda_esperada, orcMcp.renda_esperada_vem_de, orcMcp.gasto_total], [10000, "mediana", r.gasto / 100]);
  assert.equal((await usar("definir_orcamento", { mes, categoria_id: RENDA, valor: 12000 })).renda_esperada, 12000);
  await usar("definir_orcamento", { mes, categoria_id: RENDA, valor: 0 });
  await cliente.close();
});

test("análises: batem com o Resumo, o mês aberto fica fora do acumulado e o início é editável", async () => {
  // usa a renda e os gastos que o teste do ritmo pôs nos 3 meses fechados e no atual
  const { mes } = (await chamar("GET", "/api/ritmo")).d, [m1, m2, m3] = [1, 2, 3].map((k) => somarMes(mes, -k));
  const analises = async (m = mes) => (await chamar("GET", `/api/analises?mes=${m}`)).d;
  const resumo = async (m: string) => (await chamar("GET", `/api/resumo?mes=${m}`)).d;
  const d = await analises(), [r, r1, r2, r3] = await Promise.all([mes, m1, m2, m3].map(resumo));

  assert.deepEqual(d.meses.map((m: any) => [m.mes, m.aberto, m.entradas, m.gasto]), [
    [m3, false, r3.entradas, r3.saidas], [m2, false, r2.entradas, r2.saidas], [m1, false, r1.entradas, r1.saidas], [mes, true, r.entradas, r.saidas],
  ]);
  const sobras = [r3, r2, r1].map((x) => x.entradas - x.saidas);
  assert.deepEqual(d.meses.map((m: any) => m.acumulado), [sobras[0], sobras[0] + sobras[1], sobras[0] + sobras[1] + sobras[2], null]);

  // dia a dia: o mês fechado termina no total do Resumo; o aberto para em hoje
  const fechado = await analises(m1);
  assert.equal(fechado.dia_a_dia.dias.at(-1), r1.saidas);
  assert.equal(fechado.dia_a_dia.anterior.at(-1), r2.saidas);
  assert.equal(d.dia_a_dia.dias.length, Number((await chamar("GET", "/api/ritmo")).d.hoje.slice(8)));
  novoLanc(novaConta("CREDIT"), `${somarMes(mes, 1)}-01`, -1, MERCADO); // mês seguinte não entra no já lançado
  assert.equal(d.dia_a_dia.ja_lancado, r.saidas);
  assert.equal((await analises()).dia_a_dia.ja_lancado, r.saidas);
  assert.equal((await analises(m3)).dia_a_dia.anterior, null); // o mês antes do início não entra

  const mercado = fechado.categorias.find((c: any) => c.categoria_id === MERCADO);
  const doMercado = (x: any) => x.porCategoria.find((c: any) => c.categoria_id === MERCADO)?.total ?? 0;
  assert.deepEqual([mercado.gasto, mercado.mes_passado, mercado.normal], [doMercado(r1), doMercado(r2), mediana([doMercado(r2), doMercado(r3)])]);
  assert.ok(!fechado.categorias.some((c: any) => ["renda", "transferencia"].includes(c.grupo)));

  // futuro: o que já está lançado, e as recorrentes menos as ignoradas
  const futuro = somarMes(mes, 2);
  novoLanc(novaConta("CREDIT"), `${futuro}-10`, -30000, MERCADO, { total_parcelas: 5, parcela: 3 });
  const antes = d.comprometido.find((m: any) => m.mes === futuro), depois = (await analises()).comprometido.find((m: any) => m.mes === futuro);
  assert.equal(depois.parcelas - antes.parcelas, 30000);
  assert.deepEqual([d.comprometido.length, d.comprometido[0].mes], [12, somarMes(mes, 1)]);
  await chamar("PUT", "/api/recorrentes", { chave: "academia", valor: 5000, status: "ignorada" });
  assert.equal((await analises()).comprometido[0].recorrentes, d.comprometido[0].recorrentes - 5000);
  await chamar("PUT", "/api/recorrentes", { chave: "academia", valor: 5000, status: null });

  // início escolhido vale para o alarme também; futuro é recusado; null volta ao automático
  const inicio = (m: string | null) => chamar("PUT", "/api/analises/inicio", { mes: m });
  assert.equal((await inicio(m1)).status, 200);
  const curto = await analises();
  assert.deepEqual([curto.inicio, curto.inicio_automatico, curto.inicio_definido, curto.meses.length], [m1, m3, true, 2]);
  assert.deepEqual([(await chamar("GET", `/api/ritmo?mes=${m2}`)).d.analisado, (await chamar("GET", "/api/ritmo")).d.acumulado.meses], [false, 1]);
  assert.deepEqual([(await analises(m2)).categorias, (await analises(m2)).dia_a_dia.dias], [[], []]);
  assert.equal((await inicio(somarMes(mes, 1))).status, 400);
  assert.equal((await inicio("2026-13")).status, 400);
  assert.equal((await chamar("PUT", "/api/analises/inicio", {})).status, 400);

  const { cliente, usar } = await ligarMcp();
  assert.equal((await usar("definir_inicio_da_analise", { mes: null })).analise_desde, m3);
  const pelo = await usar("analises", { mes: m1 });
  assert.deepEqual([pelo.mes_a_mes.length, pelo.mes_a_mes[2].gasto, pelo.gasto_acumulado_por_dia.dias.at(-1)], [4, r1.saidas / 100, r1.saidas / 100]);
  await cliente.close();
});

test("alarme e análises: mesma janela no acumulado, aviso do início que mudou, sem normal não é estouro e recorrente lançada não conta duas vezes", async () => {
  // meses e renda do teste do ritmo
  const conta = novaConta("BANK"), { mes, inicio } = (await chamar("GET", "/api/ritmo")).d, m = (k: number) => somarMes(mes, k);
  const ver = async (qual = mes) => ({ r: (await chamar("GET", `/api/ritmo?mes=${qual}`)).d, a: (await chamar("GET", `/api/analises?mes=${qual}`)).d });
  const limpar = () => db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(conta);
  const base = await ver();
  assert.deepEqual([base.r.inicio_antes, base.a.inicio_antes], [null, null]);

  // V8: no mês passado a mediana era menor e mais um mês entrava na análise
  novoLanc(conta, `${m(-4)}-05`, 480000, RENDA);
  const mudou = await ver();
  assert.deepEqual([mudou.r.inicio, mudou.r.inicio_antes, mudou.a.inicio_antes], [inicio, m(-4), m(-4)]);
  const { cliente, usar } = await ligarMcp();
  assert.deepEqual([(await usar("ritmo_do_mes")).analise_desde_mudou_era, (await usar("analises")).analise_desde_mudou_era], [m(-4), m(-4)]);
  await chamar("PUT", "/api/analises/inicio", { mes: m(-2) });
  assert.equal((await ver()).a.inicio_antes, null); // escolhido não muda sozinho
  await chamar("PUT", "/api/analises/inicio", { mes: null });
  limpar();

  // V9: com histórico longo, as duas telas somam os mesmos 12 meses
  for (let k = 4; k <= 15; k++) {
    novoLanc(conta, `${m(-k)}-05`, 1000000, RENDA);
    novoLanc(conta, `${m(-k)}-06`, -100000 - k, MERCADO);
  }
  const longo = await ver(), fechados = longo.a.meses.filter((x: any) => !x.aberto);
  assert.deepEqual([longo.r.acumulado.meses, longo.r.acumulado.de, longo.r.acumulado.ate], [12, m(-12), m(-1)]);
  assert.deepEqual([fechados.length, fechados[0].mes, fechados.at(-1).acumulado], [12, m(-12), longo.r.acumulado.sobra]);
  assert.deepEqual([longo.a.meses.at(-1).mes, longo.a.meses.length], [mes, 13]);
  limpar();

  // V12: gasto esporádico e reembolso maior que o gasto não têm normal; não encabeçam o alarme
  const nova = async (nome: string) => (await chamar("POST", "/api/categorias", { nome, grupo: "essencial" })).d.id as number;
  const esporadica = await nova("Esporádica"), reembolsada = await nova("Reembolsada"), comum = await nova("Comum");
  for (const k of [1, 2]) {
    novoLanc(conta, `${m(-k)}-07`, 70000, reembolsada);
    novoLanc(conta, `${m(-k)}-07`, -30000, comum);
  }
  for (const c of [esporadica, reembolsada, comum]) novoLanc(conta, `${mes}-01`, -900000, c);
  const { r, a } = await ver(), linha = (id: number) => a.categorias.find((c: any) => c.categoria_id === id);
  assert.deepEqual([esporadica, reembolsada, comum].map((id) => [linha(id).gasto, linha(id).normal]), [[900000, null], [900000, null], [900000, 30000]]);
  const acima = r.acima.map((c: any) => c.categoria_id);
  assert.deepEqual([acima.includes(esporadica), acima.includes(reembolsada), acima.includes(comum)], [false, false, true]);
  assert.equal((await usar("analises")).categorias.find((c: any) => c.categoria_id === esporadica).normal, null);
  limpar();
  for (const id of [esporadica, reembolsada, comum]) assert.equal((await chamar("DELETE", `/api/categorias/${id}`)).status, 200);

  // A cobrança em conta passa a ser representada pela fatura a partir do início do cartão.
  db.exec("SAVEPOINT cartao");
  try {
    db.prepare("INSERT INTO contas (id,tipo,nome,dia_vencimento,comeca_em,texto_pagamento,pessoa) VALUES ('sol','CREDIT','Sol',14,?,'academia','PF')").run(m(2));
    const depois = await ver();
    assert.equal(depois.r.por_dia.recorrentes, base.r.por_dia.recorrentes);
    assert.equal(depois.a.comprometido[0].recorrentes, base.a.comprometido[0].recorrentes);
    assert.equal(depois.a.comprometido[1].recorrentes, base.a.comprometido[1].recorrentes - 5000);
    db.prepare("UPDATE contas SET comeca_em = ? WHERE id = 'sol'").run(mes);
    assert.equal((await ver()).r.por_dia.recorrentes, base.r.por_dia.recorrentes - 5000);
    db.prepare("UPDATE contas SET comeca_em = ? WHERE id = 'sol'").run(m(-2));
    const gasto = await ver();
    assert.equal(gasto.r.por_dia.recorrentes, base.r.por_dia.recorrentes);
    assert.equal(gasto.a.comprometido[0].recorrentes, base.a.comprometido[0].recorrentes);
    db.prepare("INSERT INTO compromissos (nome,valor_centavos,dia,texto,inicio,fim) VALUES ('Clube',6100,5,?,?,?)")
      .run(normalizarTexto("ACADÊMIA"), m(1), m(2));
    const limitada = (await ver()).a.comprometido;
    for (const i of [0, 1, 2]) assert.equal(limitada[i].recorrentes - base.a.comprometido[i].recorrentes, i < 2 ? 1100 : 0);
  } finally { db.exec("ROLLBACK TO cartao; RELEASE cartao"); }

  // V11: a academia deste mês e a do próximo já lançadas: estão no gasto, não no que ainda vem
  for (const k of [0, 1]) novoLanc(conta, `${m(k)}-28`, -5000, MERCADO, { descricao_original: "Academia", descricao: "Academia" });
  const lancada = await ver(), total = (x: typeof base, i: number) => x.a.comprometido[i].parcelas + x.a.comprometido[i].recorrentes;
  assert.equal(lancada.r.gasto, base.r.gasto + 5000);
  assert.deepEqual([lancada.r.por_dia.recorrentes, lancada.r.por_dia.livre], [base.r.por_dia.recorrentes - 5000, base.r.por_dia.livre]);
  assert.deepEqual([lancada.a.comprometido[0].recorrentes, total(lancada, 0)], [base.a.comprometido[0].recorrentes, total(base, 0)]);
  assert.deepEqual(lancada.a.comprometido.slice(1), base.a.comprometido.slice(1));
  limpar();
  await cliente.close();
  assert.deepEqual(await ver(), base);
});

test("projeção e curva do mês param no último dia com dado de todos os bancos; o que falta do mês conta de hoje", async () => {
  // meses e renda do teste do ritmo; o relógio é a data de atualização das conexões
  const antigas = db.prepare("SELECT item_id, atualizado_pluggy FROM conexoes").all() as { item_id: string; atualizado_pluggy: string | null }[];
  const OUTRO = "73737373-7373-4373-8373-737373737373";
  db.prepare("INSERT INTO conexoes (item_id, conector) VALUES (?, 'Outro banco')").run(OUTRO);
  const conta = novaConta("BANK", { item: OUTRO });
  const lido = (item: string, data: string | null) => db.prepare("UPDATE conexoes SET atualizado_pluggy = ? WHERE item_id = ?").run(data, item);
  const ver = async () => ({ r: (await chamar("GET", "/api/ritmo")).d, a: (await chamar("GET", "/api/analises")).d });
  for (const c of antigas) lido(c.item_id, null);

  const { r: sem, a: semA } = await ver(); // nenhum banco disse: vale hoje
  const { hoje, mes } = sem, menos = (n: number) => new Date(Date.parse(hoje) - n * 86_400_000).toISOString().slice(0, 10);
  const as12 = (data: string) => new Date(`${data}T12:00:00`).toISOString(); // meio-dia local
  assert.deepEqual([sem.dados_ate, semA.dia_a_dia.dados_ate, semA.dia_a_dia.dias.length], [hoje, hoje, Number(hoje.slice(8))]);

  lido(ITEM, as12(hoje));
  lido(OUTRO, as12(menos(1)));
  const gastoDeHoje = 12345; // chegou por um banco só: fica fora da conta até o outro chegar lá
  const antes = (await ver()).r;
  novoLanc(conta, hoje, -gastoDeHoje, MERCADO, { id: "de_hoje" });
  const { r, a } = await ver(), ontem = menos(1), dias = ontem < `${mes}-01` ? 0 : Number(ontem.slice(8));
  assert.deepEqual([r.dados_ate, a.dia_a_dia.dados_ate, a.dia_a_dia.dias], [ontem, ontem, semA.dia_a_dia.dias.slice(0, dias)]);
  assert.equal(r.gasto, sem.gasto + gastoDeHoje); // o Resumo não muda
  assert.deepEqual([r.por_dia.dias, r.por_dia.livre], [sem.por_dia.dias, sem.por_dia.livre - gastoDeHoje]);
  if (dias < 5) assert.equal(r.projecao, null); // ainda sem dias suficientes para projetar
  else assert.equal(r.projecao.max, Math.max(antes.projecao.max, r.dia_a_dia.fixas + r.dia_a_dia.gasto)); // o gasto de hoje não entra no ritmo, só no piso do já lançado (que manda no fim do mês)

  // banco parado há dias não segura os outros; oculto ou PJ não conta; data no futuro não passa de hoje
  lido(OUTRO, as12(menos(9)));
  assert.equal((await ver()).r.dados_ate, hoje);
  lido(OUTRO, as12(menos(1)));
  for (const [coluna, valor, volta] of [["oculta", 1, 0], ["pessoa", "PJ", "PF"]] as const) {
    db.prepare(`UPDATE contas SET ${coluna} = ? WHERE id = ?`).run(valor, conta);
    assert.equal((await ver()).r.dados_ate, hoje, coluna);
    db.prepare(`UPDATE contas SET ${coluna} = ? WHERE id = ?`).run(volta, conta);
  }
  for (const i of [ITEM, OUTRO]) lido(i, as12(menos(-1)));
  assert.equal((await ver()).r.dados_ate, hoje);

  // ninguém sincroniza há um mês: sem dado no mês não há projeção nem curva, e o mês continua na análise
  for (const i of [ITEM, OUTRO]) lido(i, as12(menos(40)));
  const velho = await ver();
  assert.deepEqual([velho.r.projecao, velho.a.dia_a_dia.dias, velho.a.dia_a_dia.ja_lancado], [null, [], r.gasto]);
  assert.ok(velho.a.categorias.length > 0 && velho.a.dia_a_dia.anterior.length > 0);
  const { cliente, usar } = await ligarMcp();
  assert.equal((await usar("ritmo_do_mes")).dados_do_banco_ate, menos(40));
  assert.equal((await usar("analises")).gasto_acumulado_por_dia.dados_do_banco_ate, menos(40));
  assert.ok(!("dados_do_banco_ate" in (await usar("ritmo_do_mes", { mes: somarMes(mes, -1) }))));
  await cliente.close();

  db.prepare("DELETE FROM conexoes WHERE item_id = ?").run(OUTRO); // a conta e o lançamento vão junto
  for (const c of antigas) lido(c.item_id, c.atualizado_pluggy);
});

test("metas: contas puras", () => {
  // amarelo = passou do orçado ou não sobra para as metas; vermelho continua só para passar da renda
  assert.deepEqual([nivelDo(80, 100, 120, 40), nivelDo(81, 100, 120, 40), nivelDo(81, 100, 120, 0), nivelDo(120, 0, 120, 1), nivelDo(121, 0, 120, 1)], ["verde", "amarelo", "verde", "amarelo", "vermelho"]);
  assert.deepEqual([nivelDo(1, 0, 120, 200), nivelDo(90, 100, null, 50), nivelDo(1, 0, null, 50)], ["amarelo", "verde", null]); // sem renda, a meta não decide
  assert.deepEqual([faltaParaMetas(80, 120, 40), faltaParaMetas(90, 120, 40), faltaParaMetas(130, 120, 40), faltaParaMetas(130, 120, 0), faltaParaMetas(130, null, 40)], [0, 10, 50, 0, 0]);

  assert.deepEqual([chegaEm(1000, 500, "2031-11"), chegaEm(1001, 500, "2031-11"), chegaEm(1, 500, "2031-11")], ["2032-01", "2032-02", "2031-12"]);
  assert.deepEqual([chegaEm(0, 500, "2031-11"), chegaEm(10, 0, "2031-11"), chegaEm(10, -5, "2031-11"), chegaEm(1e12, 1, "2031-11"), chegaEm(1201, 1, "2031-11")], [null, null, null, null, null]);
  assert.equal(chegaEm(1200, 1, "2031-11"), "2131-11");

  assert.deepEqual([precisaPorMes(1000, "2032-01", "2031-11"), precisaPorMes(1000, "2032-02", "2031-11"), precisaPorMes(1000, "2031-12", "2031-11")], [500, 334, 1000]);
  assert.deepEqual([precisaPorMes(1000, "2031-11", "2031-11"), precisaPorMes(1000, "2031-10", "2031-11"), precisaPorMes(0, "2032-01", "2031-11")], [1000, null, null]);
});

const criarMeta = async (corpo: object) => {
  const r = await chamar("POST", "/api/metas", corpo);
  assert.equal(r.status, 200, JSON.stringify(r.d));
  return r.d;
};

test("metas: saem do teto e do nível do mês em diante, sem mexer no passado; encerrar e apagar", async () => {
  // meses e renda do teste do ritmo: renda de 1.200.000 em m2 e de 900.000 em m3
  const { mes } = (await chamar("GET", "/api/ritmo")).d, m = (k: number) => somarMes(mes, k), ritmo = async (qual = mes) => (await chamar("GET", `/api/ritmo?mes=${qual}`)).d;
  const tudo = async () => ({
    ritmos: await Promise.all([-3, -2, -1, 0, 1, 2].map((k) => ritmo(m(k)))),
    orcamento: (await chamar("GET", `/api/orcamento?mes=${mes}`)).d, analises: (await chamar("GET", "/api/analises")).d,
  });
  const base = await tudo(), [b3, b2, b1, b0] = base.ritmos;
  assert.deepEqual([b0.metas, b0.falta_metas, b0.teto, base.orcamento.metas, base.analises.dia_a_dia.metas], [0, 0, b0.renda.esperada, 0, 0]);
  assert.ok(base.analises.meses.every((x: any) => x.metas === null));
  assert.deepEqual([b2.nivel, b2.sobra], ["verde", 1200000 - b2.gasto]);

  const meta = await criarMeta({ nome: "Sobrar", tipo: "guardar", por_mes: 300000, mes: m(-2) });
  const pedir = (por_mes: number, qual: string) => chamar("PATCH", `/api/metas/${meta.id}`, { por_mes, mes: qual });
  const com = await tudo(), [c3, c2, , c0] = com.ritmos;
  assert.deepEqual(c3, b3); // antes dela nada muda
  assert.deepEqual([c0.metas, c0.teto, c0.por_dia.livre], [300000, b0.teto - 300000, b0.por_dia.livre - 300000]);
  assert.deepEqual([c0.gasto, c0.sobra, c0.orcado, c0.projecao, c0.renda, c0.acumulado], [b0.gasto, b0.sobra, b0.orcado, b0.projecao, b0.renda, b0.acumulado]);
  assert.deepEqual([c2.metas, c2.falta_metas, c2.nivel], [300000, 0, "verde"]); // sobrou mais do que ela pedia
  assert.deepEqual(com.orcamento, { ...base.orcamento, metas: 300000 });
  assert.deepEqual(com.analises.meses.map((x: any) => x.metas), [null, 300000, 300000, 300000]);
  assert.deepEqual(com.analises.dia_a_dia, { ...base.analises.dia_a_dia, metas: 300000 });
  assert.equal(com.ritmos[4].teto, b0.teto - 300000); // mês futuro também

  // mês fechado: contra o que entrou; por um centavo já não dá
  await pedir(b2.sobra, m(-2));
  assert.deepEqual([(await ritmo(m(-2))).falta_metas, (await ritmo(m(-2))).nivel], [0, "verde"]);
  await pedir(b2.sobra + 1, m(-2));
  assert.deepEqual([(await ritmo(m(-2))).falta_metas, (await ritmo(m(-2))).nivel], [1, "amarelo"]);
  assert.equal((await ritmo(m(-1))).nivel, "vermelho"); // gastar mais do que entrou continua vermelho

  // mês aberto: pela projeção, e amarelo mesmo cabendo no orçado e na renda
  await pedir(300000, m(-2));
  await pedir(b0.renda.esperada, mes);
  const cheio = await ritmo(), previsto = b0.projecao?.media ?? b0.gasto;
  assert.ok(previsto < b0.renda.esperada);
  assert.deepEqual([cheio.metas, cheio.teto, cheio.falta_metas, cheio.nivel], [b0.renda.esperada, 0, previsto, "amarelo"]);
  assert.deepEqual([(await ritmo(m(-1))).metas, (await ritmo(m(1))).metas], [300000, b0.renda.esperada]); // vale dali em diante

  // sem renda esperada (não há mês antes dele) a meta não sai do teto; o mês fechado ainda compara com o que entrou
  await pedir(100, m(-3));
  const semRegua = await ritmo(m(-3));
  assert.deepEqual([semRegua.renda.esperada, semRegua.teto, semRegua.metas, semRegua.nivel], [null, b3.teto, 100, b3.nivel]);

  // duas somam; a do futuro só vale lá
  const outra = await criarMeta({ nome: "Depois", tipo: "guardar", por_mes: 7, mes: m(2) });
  assert.deepEqual([(await ritmo(m(1))).metas, (await ritmo(m(2))).metas], [b0.renda.esperada, b0.renda.esperada + 7]);
  const lista = (await chamar("GET", `/api/metas?mes=${m(2)}`)).d;
  assert.deepEqual([lista.total, lista.metas.map((x: any) => x.por_mes)], [b0.renda.esperada + 7, [b0.renda.esperada, 7]]);
  assert.deepEqual((await chamar("GET", "/api/metas")).d.metas.map((x: any) => x.por_mes), [b0.renda.esperada, null]);

  // encerrar: do mês atual em diante não pede nada, nem o que estava marcado para depois; o passado fica
  const encerrar = async (id: number, encerrada: boolean) => (await chamar("PATCH", `/api/metas/${id}`, { encerrada })).d;
  assert.equal((await encerrar(meta.id, true)).encerrada_em, mes);
  await encerrar(outra.id, true);
  assert.deepEqual(await Promise.all([-1, 0, 2].map(async (k) => (await ritmo(m(k))).metas)), [300000, 0, 0]);
  assert.deepEqual([(await pedir(5, mes)).status, (await ritmo()).metas], [409, 0]); // encerrada não volta a pedir sem reabrir
  assert.equal((await chamar("PATCH", `/api/metas/${meta.id}`, { encerrada: true, por_mes: 5 })).status, 409);
  const reaberta = await encerrar(meta.id, false);
  assert.deepEqual([reaberta.encerrada_em, reaberta.por_mes, (await pedir(5, mes)).status, (await ritmo()).metas], [null, 0, 200, 5]);

  // apagar leva o que ela pedia, inclusive no passado
  for (const id of [meta.id, outra.id]) assert.equal((await chamar("DELETE", `/api/metas/${id}`)).status, 200);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM metas_mensais").get() as { n: number }).n, 0);
  assert.deepEqual(await tudo(), base);

  for (const [corpo, status] of [
    [{ nome: " ", tipo: "guardar" }, 400], [{ nome: "x", tipo: "outra" }, 400], [{ nome: "x" }, 400], [{ tipo: "guardar" }, 400],
    [{ nome: "x", tipo: "guardar", alvo: 10 }, 400], [{ nome: "x", tipo: "guardar", prazo: "2031-01" }, 400], [{ nome: "x", tipo: "juntar" }, 400],
    [{ nome: "x", tipo: "juntar", alvo: 0 }, 400], [{ nome: "x", tipo: "juntar", alvo: 10, prazo: "2031-13" }, 400],
    [{ nome: "x", tipo: "guardar", por_mes: -1 }, 400], [{ nome: "x", tipo: "guardar", por_mes: 1.5 }, 400], [{ nome: "x", tipo: "guardar", por_mes: 1, mes: "2031-00" }, 400],
  ] as const) assert.equal((await chamar("POST", "/api/metas", corpo)).status, status, JSON.stringify(corpo));
  assert.deepEqual([(await chamar("PATCH", "/api/metas/9999", { nome: "x" })).status, (await chamar("DELETE", "/api/metas/9999")).status], [404, 404]);
  assert.equal((await chamar("GET", "/api/metas?mes=2031-13")).status, 400);
  assert.deepEqual((await chamar("GET", "/api/metas")).d.metas, []); // nada inválido ficou pela metade
});

test("metas: o progresso é o saldo da posição ligada, uma meta por posição, e o ritmo de verdade vem das fotos", async () => {
  const { mes, hoje } = (await chamar("GET", "/api/ritmo")).d, m = (k: number) => somarMes(mes, k);
  const corrente = novaConta("BANK", { saldo: 100000 }), vermelha = novaConta("BANK", { saldo: -4000 }), cartao = novaConta("CREDIT", { saldo: 30000 }), semDivida = novaConta("CREDIT");
  const oculta = novaConta("BANK", { saldo: 5, oculta: 1 }), empresa = novaConta("BANK", { saldo: 5, pessoa: "PJ" });
  const bem = async (nome: string, valor_centavos: number) => (await chamar("POST", "/api/bens", { nome, valor_centavos, pessoa: "PF" })).d.id as number;
  const casa = await bem("Casa", 900000), divida = await bem("Empréstimo", -200000), vendido = await bem("Moto", 0);
  const em = (origem: string, ref_id: string | number) => ({ origem, ref_id: String(ref_id) });
  const tela = async (qual = mes) => (await chamar("GET", `/api/metas?mes=${qual}`)).d;
  const ver = async (id: number, qual = mes) => (await tela(qual)).metas.find((x: any) => x.id === id);
  const editar = (id: number, d: object) => chamar("PATCH", `/api/metas/${id}`, d);

  const serve = (await tela()).posicoes;
  const de = (ref: string | number) => serve.find((p: any) => p.ref_id === String(ref))?.serve ?? null;
  assert.deepEqual([corrente, vermelha, cartao, casa, divida].map(de), ["juntar", "quitar", "quitar", "juntar", "quitar"]);
  assert.deepEqual([semDivida, oculta, empresa, vendido].map(de), [null, null, null, null]);
  assert.equal(serve.find((p: any) => p.ref_id === cartao).valor, -30000);

  // juntar
  const reserva = await criarMeta({ nome: "Reserva", tipo: "juntar", alvo: 250000, por_mes: 50000, prazo: m(5), medida: em("conta", corrente) });
  assert.deepEqual([reserva.feito, reserva.falta, reserva.chega, reserva.precisa, reserva.andou], [100000, 150000, m(3), 30000, null]);
  assert.equal((await ver(reserva.id, m(2))).chega, m(4)); // no mês futuro, o primeiro aporte é o dele
  assert.equal((await ver(reserva.id, m(-1))).por_mes, null);
  await editar(reserva.id, { por_mes: 50000, mes: m(-2) });
  assert.deepEqual((({ por_mes, chega, feito }) => [por_mes, chega, feito])(await ver(reserva.id, m(-1))), [50000, null, 100000]); // mês passado não prevê
  await editar(reserva.id, { prazo: m(-1) });
  assert.equal((await ver(reserva.id)).precisa, null); // prazo que passou
  await editar(reserva.id, { prazo: null, alvo: 90000 });
  assert.deepEqual((({ feito, falta, chega, precisa, prazo }) => [feito, falta, chega, precisa, prazo])(await ver(reserva.id)), [100000, 0, null, null, null]); // passou do alvo
  await editar(reserva.id, { alvo: 250000 });
  assert.equal((await editar(reserva.id, { alvo: null })).status, 400);

  // ritmo de verdade: a foto mais antiga dos últimos 90 dias, com 28 de histórico
  const menos = (n: number) => new Date(Date.parse(hoje) - n * 86_400_000).toISOString().slice(0, 10);
  const foto = (dias: number, ref: string, saldo: number, origem = "conta") => db.prepare("INSERT INTO saldos_diarios (data, origem, ref_id, saldo_centavos) VALUES (?,?,?,?)").run(menos(dias), origem, ref, saldo);
  foto(27, corrente, 90000);
  assert.equal((await ver(reserva.id)).andou, null);
  foto(91, corrente, 1);
  assert.equal((await ver(reserva.id)).andou, null); // a de fora da janela não conta
  foto(60, corrente, 40000);
  assert.deepEqual((await ver(reserva.id)).andou, { dias: 60, por_mes: 30000, chega: m(5) });
  foto(90, corrente, 190000);
  assert.deepEqual((await ver(reserva.id)).andou, { dias: 90, por_mes: -30000, chega: null }); // recuou

  // posição de outro tipo, escondida, da empresa ou inexistente
  for (const [tipo, ...onde] of [
    ["juntar", "conta", cartao], ["juntar", "bem", divida], ["juntar", "bem", vendido], ["juntar", "conta", oculta], ["juntar", "conta", empresa], ["juntar", "conta", "nao-existe"],
    ["juntar", "investimento", casa], ["quitar", "bem", casa], ["quitar", "conta", semDivida],
  ] as const) assert.equal((await chamar("POST", "/api/metas", { nome: "x", tipo, alvo: 10, medida: em(...onde) })).status, 400, `${tipo} ${onde}`);
  assert.equal((await chamar("POST", "/api/metas", { nome: "x", tipo: "guardar", medida: em("bem", casa) })).status, 400);

  // uma posição mede uma meta em andamento
  const outra = await criarMeta({ nome: "Viagem", tipo: "juntar", alvo: 10 });
  assert.deepEqual([outra.medida, outra.feito, outra.falta, outra.chega], [null, null, null, null]); // sem medida não é zero
  assert.equal((await editar(outra.id, { medida: em("conta", corrente) })).status, 409);
  await editar(reserva.id, { encerrada: true });
  assert.equal((await editar(outra.id, { medida: em("conta", corrente) })).status, 200);
  assert.equal((await editar(reserva.id, { encerrada: false })).status, 409);
  assert.equal((await editar(outra.id, { medida: null })).d.origem, null);
  assert.equal((await editar(reserva.id, { encerrada: false })).status, 200);

  // conta que sai do patrimônio: sem medida, e volta com ela
  db.prepare("UPDATE contas SET oculta = 1 WHERE id = ?").run(corrente);
  assert.deepEqual((({ medida, feito, falta, andou, ref_id }) => [medida, feito, falta, andou, ref_id])(await ver(reserva.id)), [null, null, null, null, corrente]);
  db.prepare("UPDATE contas SET oculta = 0 WHERE id = ?").run(corrente);
  assert.equal((await ver(reserva.id)).feito, 100000);

  // quitar: o tamanho no começo é o de hoje; cair, crescer e zerar
  const quitar = await criarMeta({ nome: "Empréstimo", tipo: "quitar", medida: em("bem", divida) });
  assert.deepEqual([quitar.alvo, quitar.feito, quitar.falta, quitar.por_mes, quitar.chega], [200000, 0, 200000, null, null]);
  const andamento = async (valor_centavos: number) => {
    await chamar("PATCH", `/api/bens/${divida}`, { valor_centavos });
    return (({ feito, falta }) => [feito, falta])(await ver(quitar.id));
  };
  assert.deepEqual([await andamento(-150000), await andamento(-260000), await andamento(0)], [[50000, 150000], [-60000, 260000], [200000, 0]]);
  assert.equal((await editar(quitar.id, { nome: "Empréstimo pago" })).status, 200); // ligada e já zerada continua editável
  await andamento(-150000);
  assert.equal((await editar(quitar.id, { alvo: 300000 })).d.feito, 150000); // já devia mais antes de criar a meta
  assert.equal((await editar(quitar.id, { medida: em("conta", vermelha) })).d.alvo, 4000); // outra dívida, outro tamanho
  const digitada = await criarMeta({ nome: "Antiga", tipo: "quitar", alvo: 9000 }); // como o MCP cria: o tamanho digitado vale ao ligar
  assert.deepEqual((({ alvo, feito }) => [alvo, feito])((await editar(quitar.id, { medida: null })).d), [4000, null]);
  assert.deepEqual((({ alvo, feito }) => [alvo, feito])((await editar(digitada.id, { medida: em("conta", vermelha) })).d), [9000, 5000]);
  await chamar("DELETE", `/api/metas/${digitada.id}`);
  foto(60, cartao, 90000);
  const doCartao = await criarMeta({ nome: "Cartão", tipo: "quitar", medida: em("conta", cartao) });
  assert.deepEqual([doCartao.alvo, doCartao.falta, doCartao.andou], [30000, 30000, { dias: 60, por_mes: 30000, chega: m(1) }]); // cair é andar

  // apagar a linha de bens desliga a meta: o id pode voltar em outra linha
  await editar(quitar.id, { medida: em("bem", divida) });
  await chamar("DELETE", `/api/bens/${divida}`);
  assert.deepEqual((({ origem, ref_id, falta, alvo }) => [origem, ref_id, falta, alvo])(await ver(quitar.id)), [null, null, null, 4000]);

  // cofrinho: só com o sim do usuário, e sai com o nome da conta
  db.prepare("INSERT INTO investimentos (id, item_id, nome, tipo, saldo_centavos) VALUES (?,?,?,?,?)").run(`${corrente}:c1`, ITEM, "Férias", "RESERVA", 700);
  const cofrinho = async () => (await tela()).posicoes.find((p: any) => p.ref_id === `${corrente}:c1`);
  assert.equal(await cofrinho(), undefined);
  db.prepare("UPDATE contas SET usa_reservas = 1 WHERE id = ?").run(corrente);
  assert.deepEqual((({ nome, valor, serve: s }) => [nome, valor, s])(await cofrinho()), ["Férias", 700, "juntar"]);
  assert.match((await cofrinho()).conta, /^conta /);

  // no MCP: reais, sem o identificador da posição; cria e edita, mas não liga, encerra nem apaga
  const { cliente, usar } = await ligarMcp();
  const pelo = await usar("metas"), r = pelo.metas.find((x: any) => x.id === reserva.id);
  assert.deepEqual([r.alvo, r.feito, r.falta, r.medida_por.saldo, r.andou_de_verdade.por_mes], [2500, 1000, 1500, 1000, -300]);
  assert.ok(![corrente, cartao, "ref_id"].some((x) => JSON.stringify(pelo).includes(x)));
  const nova = await usar("definir_meta", { nome: "Pelo Claude", tipo: "guardar", por_mes: 12.34 });
  assert.deepEqual([nova.por_mes, (await chamar("GET", "/api/ritmo")).d.metas], [12.34, 1234]);
  assert.deepEqual([(await usar("ritmo_do_mes")).metas_por_mes, (await usar("orcamento", { mes })).metas_por_mes, (await usar("metas")).por_mes_no_total, (await usar("analises")).mes_a_mes.at(-1).metas], [12.34, 12.34, 12.34, 12.34]);
  assert.deepEqual((({ nome, por_mes }) => [nome, por_mes])(await usar("definir_meta", { id: nova.id, nome: "Outro nome" })), ["Outro nome", 12.34]);
  assert.equal((await usar("definir_meta", { id: nova.id, por_mes: 5, mes: m(1) })).por_mes, 5);
  assert.deepEqual([(await usar("metas")).por_mes_no_total, (await usar("metas", { mes: m(1) })).por_mes_no_total], [12.34, 5]);
  assert.match((await usar("definir_meta", { id: nova.id, encerrada: true, medida: em("bem", casa) })).erro, /encerrada.*medida/s);
  assert.match((await usar("definir_meta", { nome: "x", tipo: "juntar" })).erro, /falta o alvo/);
  assert.match((await usar("definir_meta", { id: 9999, nome: "x" })).erro, /404/);
  await cliente.close();

  for (const { id } of (await tela()).metas) await chamar("DELETE", `/api/metas/${id}`);
  for (const id of [casa, vendido]) await chamar("DELETE", `/api/bens/${id}`);
  db.prepare("DELETE FROM investimentos WHERE id = ?").run(`${corrente}:c1`);
  for (const id of [corrente, vermelha, cartao, semDivida, oculta, empresa]) db.prepare("DELETE FROM contas WHERE id = ?").run(id);
});

test("parcelas previstas: só de compra que o banco não manda adiante, do mês seguinte em diante, e cada compra uma vez só", () => {
  const p = (parcela: number, data: string, extra: object = {}) => ({ id: `p${parcela}`, conta_id: "c", data, compra: "2031-05-14", valor: 2000, parcela, total: 10, ...extra });
  const ver = (...l: ReturnType<typeof p>[]) => parcelasPrevistas(l, "2031-11-20").map((x) => [x.ultima, x.mes, x.valor]);
  const fim = [["p6", "2031-12", 2000], ["p6", "2032-01", 2000], ["p6", "2032-02", 2000], ["p6", "2032-03", 2000]];
  assert.deepEqual(ver(p(1, "2031-05-14", { valor: 2009 }), p(2, "2031-05-14"), p(5, "2031-10-03"), p(6, "2031-11-07")), fim); // a 4ª não veio: não volta
  // o dia da compra pode mudar em um entre a 1ª parcela e as outras, e a 1ª leva os centavos: ainda é uma compra só
  assert.deepEqual(
    ver(p(1, "2031-10-12", { total: 3, compra: "2031-10-12", valor: 2002 }), p(2, "2031-11-07", { total: 3, compra: "2031-10-11" })), [["p2", "2031-12", 2000]]);
  // banco que manda as futuras; compra completa; compra sem parcela há meses (antecipada, cancelada, banco parou)
  assert.deepEqual(ver(p(6, "2031-11-07"), p(7, "2031-12-07")), []);
  assert.deepEqual(ver(p(9, "2031-10-07"), p(10, "2031-11-07")), []);
  assert.deepEqual(ver(p(2, "2031-07-26", { total: 12, compra: "2031-06-02" })), []);
  // a que deveria vir neste mês não é prevista (se sumiu, é o limite do cartão que acusa)
  assert.deepEqual(ver(p(1, "2031-10-11", { total: 3, compra: "2031-10-11" })), [["p1", "2031-12", 2000]]);
  // 2ª parcela com a data da compra: a 3ª é dois meses depois da compra, não um
  assert.deepEqual(ver(p(1, "2031-10-11", { total: 3, compra: "2031-10-11" }), p(2, "2031-10-11", { total: 3, compra: "2031-10-11" })), [["p2", "2031-12", 2000]]);
  // compras diferentes não se misturam: outro cartão, outro número de parcelas, outro valor
  const duas = [p(6, "2031-11-07"), p(7, "2031-12-07", { conta_id: "d" }), p(7, "2031-12-07", { total: 12 }), p(7, "2031-12-07", { valor: 2050 })];
  assert.deepEqual(ver(...duas), fim);
});

test("parcelas previstas: em série à parte, sem mexer em total nenhum, e só da compra que conta no Resumo", async () => {
  const { mes, hoje } = (await chamar("GET", "/api/ritmo")).d, m = (n: number) => somarMes(mes, n);
  const ver = async () => {
    const { comprometido } = (await chamar("GET", "/api/analises")).d;
    const futuro = (await chamar("GET", `/api/ritmo?mes=${m(2)}`)).d;
    assert.equal(futuro.parcelas_previstas, comprometido[1].previstas);
    return { previstas: comprometido.map((c: any) => c.previstas), resto: JSON.stringify([comprometido.map((c: any) => ({ ...c, previstas: 0 })), futuro.gasto]) };
  };
  const antes = await ver();
  const nada = Array(12).fill(0);
  assert.deepEqual(antes.previstas, nada); // nenhuma parcela dos testes acima tem o dia da compra
  const parcela = (conta: string, extra: Record<string, string | number> = {}) =>
    novoLanc(conta, `${m(-1)}-05`, -7000, MERCADO, { id: "prev", parcela: 2, total_parcelas: 4, bruto: JSON.stringify({ creditCardMetadata: { purchaseDate: `${m(-2)}-05T12:00:00.000Z` } }), ...extra });
  const tirar = () => db.exec("DELETE FROM lancamentos WHERE id = 'prev'");
  const cartao = novaConta("CREDIT");
  parcela(cartao);
  assert.ok(hoje > `${m(-1)}-05`);
  const com = await ver();
  assert.deepEqual(com.previstas, [7000, ...nada.slice(1)]); // a 3ª é deste mês; a 4ª, do próximo
  assert.deepEqual(JSON.parse(com.resto), JSON.parse(antes.resto));
  const { cliente, usar } = await ligarMcp();
  assert.equal((await usar("analises")).comprometido[0].parcelas_previstas, 70);
  assert.equal((await usar("ritmo_do_mes", { mes: m(1) })).parcelas_previstas_fora_do_gasto, 70);
  assert.ok(!("parcelas_previstas_fora_do_gasto" in (await usar("ritmo_do_mes"))));
  await cliente.close();
  tirar();
  for (const [conta, extra] of [
    [cartao, { ignorado: 1 }], [cartao, { status: "REMOVIDO" }], [cartao, { categoria_id: TRANSFERENCIA }], [cartao, { bruto: "{}" }],
    [novaConta("CREDIT", { pessoa: "PJ" }), {}], [novaConta("CREDIT", { oculta: 1 }), {}],
  ] as const) {
    parcela(conta, extra);
    assert.deepEqual((await ver()).previstas, nada, JSON.stringify(extra));
    tirar();
  }
});

// faturas mensais (fecham dia 3, vencem dia 12), uma compra de R$ 100 em cada; a primeira é a do começo do histórico
const faturaDe = (m: number, extra: object = {}) => ({ id: `f${m}`, vencimento: `2031-0${m}-12`, fechamento: `2031-0${m}-03`, total: 10000 as number | null, ...extra });
const compraDe = (m: number, extra: object = {}) => ({ data: `2031-0${m - 1}-15`, valor: -10000, fatura_id: `f${m}` as string | null, pagamento: 0, ...extra });
const MESES_FATURA = [2, 3, 4, 5, 6, 7];

test("fatura que não fecha: acusa o que falta e o que sobra, junta as seguidas, e cada falso positivo conhecido fica de fora", () => {
  const faturas = MESES_FATURA.map((m) => faturaDe(m)), compras = MESES_FATURA.map((m) => compraDe(m));
  type F = typeof faturas; type L = typeof compras;
  const ver = (fs: F, ls: L, banco: string | null = "999", hoje = "2031-07-20") =>
    faturasQueNaoFecham(banco, fs, ls, hoje).map((l) => [l.de.slice(5, 7), l.ate.slice(5, 7), l.qtd, l.diferenca]);
  const com = (m: number, extra: object) => faturas.map((f) => (f.id === `f${m}` ? { ...f, ...extra } : f));
  assert.deepEqual(ver(faturas, compras), []);

  assert.deepEqual(ver(com(5, { total: 13000 }), compras), [["05", "05", 1, 3000]]);
  assert.deepEqual(ver(com(5, { total: 9000 }), compras), [["05", "05", 1, -1000]]);
  assert.deepEqual(ver(faturas, compras.filter((l) => l.fatura_id !== "f5")), [["05", "05", 1, 10000]]); // nenhuma compra dela veio
  // parcela que falta em faturas seguidas é um aviso (um centavo não separa); depois de uma que fecha, ou com outra diferença, é outro
  const varias = faturas.map((f) => ({ ...f, total: ({ f3: 12000, f4: 12001, f6: 12000, f7: 15000 } as Record<string, number>)[f.id] ?? 10000 }));
  assert.deepEqual(ver(varias, compras), [["03", "04", 2, 2000], ["06", "06", 1, 2000], ["07", "07", 1, 5000]]);

  // falsos positivos
  assert.deepEqual(ver(com(5, { total: 10100 }), compras), []); // arredondamento
  assert.deepEqual(ver(com(5, { total: null }), compras), []);
  assert.deepEqual(ver(com(2, { total: 99999 }), compras), []); // a primeira: tem compras de antes do histórico
  const semF2 = compras.filter((l) => l.fatura_id !== "f2").map((l) => (l.fatura_id === "f3" ? { ...l, data: "2031-02-20" } : l));
  assert.deepEqual(ver(com(3, { total: 99999 }), semF2), []); // abriu antes do 1º lançamento
  assert.deepEqual(ver(com(7, { total: 99999 }), compras, "999", "2031-07-12"), []); // não venceu: ainda pode chegar
  assert.equal(ver(com(7, { total: 99999 }), compras, "999", "2031-07-13").length, 1);
  assert.deepEqual(ver(com(3, { total: 99999 }), compras, "999", "2032-03-20"), []); // velha demais
  assert.deepEqual(ver(com(5, { total: 99999 }), compras.map((l) => ({ ...l, fatura_id: null }))), []); // banco que não liga lançamento à fatura
  assert.deepEqual(ver(faturas, [...compras, { data: "2031-05-12", valor: 10000, fatura_id: "f5", pagamento: 1 }]), []); // pagamento não é compra
  const credito = (extra: object = {}) => [...compras, { data: "2031-04-20", valor: 3001, fatura_id: "f5", pagamento: 0, ...extra }] as L;
  assert.deepEqual(ver(faturas, credito()), []); // está na soma, mas o banco o abateu da anterior
  assert.equal(ver(com(5, { total: 13500 }), credito()).length, 1); // crédito de outro valor não explica
  assert.deepEqual(ver(com(5, { total: 7000 }), credito({ fatura_id: null })), []); // está no total, mas fora da fatura
  assert.equal(ver(com(5, { total: 7000 }), credito({ fatura_id: null, data: "2031-02-20" })).length, 1); // de outro período

  // total que carrega a anterior: não paga (o total dobra) e paga em parte, só no banco que faz isso
  const anterior = (pagou: number) => [
    ...compras, { data: "2031-04-03", valor: -10000, fatura_id: "f5", pagamento: 1 }, { data: "2031-04-12", valor: pagou, fatura_id: "f5", pagamento: 1 },
  ] as L;
  assert.deepEqual(ver(com(5, { total: 20000 }), anterior(0), "104"), []);
  assert.deepEqual(ver(com(5, { total: 14000 }), anterior(6000), "104"), []);
  assert.deepEqual(ver(com(5, { total: 23000 }), anterior(0), "104"), [["05", "05", 1, 3000]]);
  for (const banco of ["999", null]) assert.equal(ver(com(5, { total: 20000 }), anterior(0), banco).length, 1);
});

test("fatura que não veio: só o pagamento sem vencimento por perto nem fatura com aquele total", () => {
  const faturas = MESES_FATURA.filter((m) => m !== 5).map((m) => faturaDe(m)); // a de maio não veio
  const ver = (data: string, extra: object = {}, fs = faturas, hoje = "2031-07-20") =>
    pagamentosSemFatura(fs, [{ data, valor: 8000, fatura_id: null, pagamento: 1, ...extra }], hoje);
  assert.deepEqual(ver("2031-05-12"), [{ data: "2031-05-12", valor: 8000 }]);
  assert.deepEqual(ver("2031-05-03", { valor: 10000 }), []); // paga com atraso
  const completa = MESES_FATURA.map((m) => faturaDe(m));
  for (const m of MESES_FATURA) for (const d of ["01", "08", "15", "23", "28"]) assert.deepEqual(ver(`2031-0${m}-${d}`, {}, completa), []); // em qualquer dia
  for (const extra of [{ pagamento: 0 }, { valor: -8000 }]) assert.deepEqual(ver("2031-05-12", extra), []); // estorno; total da anterior
  assert.deepEqual(ver("2031-05-12", {}, []), []); // cartão sem faturas
  assert.deepEqual(ver("2031-01-12"), []); // antes da primeira
  assert.deepEqual(ver("2031-08-12", {}, faturas, "2031-08-16"), []); // recente: a fatura ainda pode chegar
  assert.equal(ver("2031-08-12", {}, faturas, "2031-08-23").length, 1);
  assert.deepEqual(ver("2031-05-12", {}, faturas, "2032-05-24"), []); // velho demais
});

test("avisos de fatura: em contas e no MCP, só em cartão; removido não conta e ignorado conta", async () => {
  const cartao = novaConta("CREDIT"), PAGAMENTO = 20;
  const fatura = (id: string, d: number, total: number, bruto: object = {}) =>
    db.prepare("INSERT INTO faturas (id, conta_id, vencimento, total_centavos, bruto) VALUES (?,?,?,?,?)").run(id, cartao, dia(d), total, JSON.stringify(bruto));
  fatura("a1", -110, 5000, { billClosingDate: `${dia(-117)}T00:00:00.000Z` });
  fatura("a2", -20, 10000); // sem a data de fechamento
  novoLanc(cartao, dia(-120), -5000, MERCADO, { fatura_id: "a1" });
  novoLanc(cartao, dia(-40), -4000, MERCADO, { fatura_id: "a2", ignorado: 1 });
  novoLanc(cartao, dia(-40), -3000, MERCADO, { fatura_id: "a2", status: "REMOVIDO" });
  novoLanc(cartao, dia(-65), 7500, PAGAMENTO, { fatura_id: "a2" }); // entre as duas: a do meio não veio
  const { contas } = (await chamar("GET", "/api/contas")).d;
  const { faturas, sem_fatura } = contas.find((c: any) => c.id === cartao).faltas;
  assert.deepEqual([faturas, sem_fatura], [[{ de: dia(-20), ate: dia(-20), qtd: 1, diferenca: 6000 }], [{ data: dia(-65), valor: 7500 }]]);
  assert.ok(contas.every((c: any) => (c.tipo === "CREDIT") === (c.faltas !== null)));
  const { cliente, usar } = await ligarMcp();
  const pelo = (await usar("contas")).contas.find((c: any) => c.id === cartao);
  assert.deepEqual([pelo.faturas_que_nao_fecham, pelo.faturas_que_nao_vieram],
    [[{ vencimento_de: dia(-20), vencimento_ate: dia(-20), faturas: 1, falta_em_cada: 60 }], [{ pagamento_em: dia(-65), valor_pago: 75 }]]);
  await cliente.close();
  db.prepare("DELETE FROM faturas WHERE conta_id = ?").run(cartao);
  db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(cartao);
});

test("gasto que o limite já conta: desconta o visto, a fatura a pagar e as previstas; nunca negativo nem por centavos", () => {
  const faturas = MESES_FATURA.map((m) => faturaDe(m)); // a última fechou em 03/07, com R$ 100
  const pagou = (valor: number, data = "2031-07-12") => ({ data, valor, fatura_id: null, pagamento: 1 });
  const nova = { data: "2031-07-10", valor: -3000, fatura_id: null, pagamento: 0 };
  const base = [...MESES_FATURA.map((m) => compraDe(m)), nova];
  const ver = (limite: number, mais: object[] = [pagou(10000)], previstas = 0, fs = faturas) => naoApareceu(limite, fs, [...base, ...mais] as typeof base, previstas);
  assert.equal(ver(3000), 0); // tudo visto
  assert.equal(ver(8000), 5000);
  assert.equal(ver(8000, [pagou(10000)], 2000), 3000);
  assert.deepEqual([ver(3100), ver(3101), ver(1000)], [0, 101, 0]); // centavos; limite menor que o visto
  // fatura fechada ocupa limite até ser paga, inteira ou em parte; pagamento de antes do fechamento é da anterior
  assert.deepEqual([ver(13000, []), ver(9000, [pagou(4000)]), ver(13000, [pagou(10000, "2031-06-30")]), ver(3000, [pagou(10500)])], [0, 0, 0, 0]);
  assert.equal(ver(13000), 10000);
  assert.equal(ver(13000, [], 0, faturas.map((f) => (f.id === "f7" ? { ...f, total: null } : f))), 0); // sem o total, vale o que se viu dela
  assert.equal(ver(8000, [pagou(10000), { data: "2031-07-04", valor: -5000, fatura_id: null, pagamento: 1 }]), 5000); // "total da anterior" não é compra nem desfaz o pagamento
  // fatura que ainda não veio: os lançamentos dela contam; os de fatura velha desconhecida, não
  const compra = (data: string) => ({ data, valor: -2000, fatura_id: "outra", pagamento: 0 });
  assert.deepEqual([ver(5000, [pagou(10000), compra("2031-07-05")]), ver(5000, [pagou(10000), compra("2031-06-20")])], [0, 2000]);
  assert.equal(naoApareceu(5000, [], [nova], 0), 2000); // cartão sem faturas
});

test("gasto que o limite já conta: só com o saldo da última sincronização; aparece em contas, no mês aberto do ritmo (PF visível) e no MCP, sem somar", async () => {
  const antes = { paginas, contasFalsas };
  const cartao = (balance: number | null) => [{ id: CARTAO, type: "CREDIT", name: "Cartão", balance }];
  const ver = async () => {
    const r = (await chamar("GET", "/api/ritmo")).d;
    return {
      conta: (await chamar("GET", "/api/contas")).d.contas.find((c: any) => c.id === CARTAO).faltas.nao_apareceu as number | null,
      ritmo: r.nao_apareceu.find((c: any) => c.conta_id === CARTAO)?.valor, resto: { ...r, nao_apareceu: 0 }, mes: r.mes as string,
    };
  };
  paginas = [[tx("visto", -1, { amount: 30 })]];
  contasFalsas = cartao(0);
  await sync();
  const zerado = await ver();
  const sobra = (db.prepare("SELECT -SUM(valor_centavos) AS n FROM lancamentos WHERE conta_id = ? AND status IS NOT 'REMOVIDO' AND categoria_id IS NOT 20").get(CARTAO) as { n: number }).n;
  assert.deepEqual([zerado.conta, zerado.ritmo], [0, undefined]);
  contasFalsas = cartao((sobra + 5000) / 100);
  await sync();
  const com = await ver();
  assert.deepEqual([com.conta, com.ritmo], [5000, 5000]);
  assert.deepEqual(com.resto, zerado.resto); // nenhum número do alarme mudou
  // parcela ignorada continua no limite (ela e a prevista do mês que vem); a de outro cartão não
  for (const [conta, falta] of [[novaConta("CREDIT"), 5000], [CARTAO, 3000]] as const) {
    const purchaseDate = `${somarMes(com.mes, -2)}-05T12:00:00.000Z`;
    novoLanc(conta, `${somarMes(com.mes, -1)}-05`, -1000, MERCADO, { id: "prev", ignorado: 1, parcela: 2, total_parcelas: 4, bruto: JSON.stringify({ creditCardMetadata: { purchaseDate } }) });
    assert.equal((await ver()).conta, falta);
    db.exec("DELETE FROM lancamentos WHERE id = 'prev'");
  }
  assert.deepEqual((await chamar("GET", `/api/ritmo?mes=${somarMes(com.mes, -1)}`)).d.nao_apareceu, []); // só no mês aberto
  const { cliente, usar } = await ligarMcp();
  assert.equal((await usar("contas")).contas.find((c: any) => c.id === CARTAO).ainda_nao_apareceu_ate, 50);
  assert.deepEqual((await usar("ritmo_do_mes")).ainda_nao_apareceu_ate.map((c: any) => c.valor), [50]);
  await cliente.close();
  db.prepare("UPDATE contas SET oculta = 1 WHERE id = ?").run(CARTAO);
  assert.equal((await ver()).ritmo, undefined);
  db.prepare("UPDATE contas SET oculta = 0, pessoa = 'PJ' WHERE id = ?").run(CARTAO);
  assert.equal((await ver()).ritmo, undefined);
  db.prepare("UPDATE contas SET pessoa = 'PF' WHERE id = ?").run(CARTAO);
  contasFalsas = cartao(null); // o banco não mandou o saldo: fica o último, que não serve para comparar
  await sync();
  assert.deepEqual([(await ver()).conta, (await ver()).ritmo], [null, undefined]);
  contasFalsas = cartao((sobra + 5000) / 100);
  await sync();
  assert.equal((await ver()).conta, 5000);
  falhas = { "/accounts": 500 }; // sincronização que falhou antes das contas: o saldo é da anterior
  await sincronizar(ITEM);
  falhas = {};
  assert.equal((await ver()).conta, null);
  ({ paginas, contasFalsas } = antes);
  db.exec("DELETE FROM lancamentos WHERE id = 'visto'");
  await sync();
});

/** Recorrente pronta, como o detector devolve; `cobrancas` = [data, valor], da mais antiga à mais nova. */
const recorrente = (descricao: string, cobrancas: [string, number][], extra: object = {}): any => ({
  chave: descricao, valor_chave: cobrancas[0][1], decisao: null, descricao, antes: null, categoria: null, cor: null, conta: "conta", conta_id: "conta", cartao: false,
  valor: cobrancas.at(-1)![1], vezes: cobrancas.length, ultima: cobrancas.at(-1)![0], proxima: mesSeguinte(cobrancas.at(-1)![0]), a_lancar: mesSeguinte(cobrancas.at(-1)![0]),
  cobrancas: cobrancas.map(([data, valor]) => ({ id: `${descricao}|${data}`, data, valor, cartao: !!(extra as { cartao?: boolean }).cartao })),
  situacao: "prevista", status: "confirmada", proposta: null, cobrou_depois: null, ...extra,
});

test("contas do mês: recorrente paga, agendada, prevista e atrasada; mês passado só com o que cobrou; cartão, ignorada e sugestão parada fora", () => {
  const H = "2031-05-20", D = "2031-05-19";
  const rs = [
    recorrente("Luz", [["2031-03-10", 9000], ["2031-04-10", 9500], ["2031-05-10", 9800]]),
    recorrente("Agua", [["2031-03-28", 4000], ["2031-04-28", 4000], ["2031-05-28", 4100]], { ultima: "2031-04-28", proxima: "2031-05-28", a_lancar: "2031-06-28" }), // a de maio já veio, com data futura
    recorrente("Net", [["2031-02-25", 9900], ["2031-03-25", 9900], ["2031-04-25", 9900]], { status: null }),
    recorrente("Gas", [["2031-02-12", 3000], ["2031-03-12", 3000], ["2031-04-12", 3000]], { situacao: "atrasada" }),
    recorrente("Escola", [["2031-02-19", 50000], ["2031-03-19", 50000], ["2031-04-19", 50000]]),
    recorrente("Clube", [["2031-01-20", 7000], ["2031-02-20", 7000], ["2031-03-20", 7000]], { situacao: "parada" }),
    recorrente("Revista", [["2031-01-20", 1500], ["2031-02-20", 1500], ["2031-03-20", 1500]], { situacao: "parada", status: null }),
    recorrente("Loja", [["2031-03-01", 800], ["2031-04-01", 800], ["2031-05-01", 800]], { status: "ignorada" }),
    recorrente("Streaming", [["2031-03-05", 2000], ["2031-04-05", 2000], ["2031-05-05", 2000]], { cartao: true }), // está na fatura
    recorrente("Academia", [["2031-02-15", 12000], ["2031-03-15", 12000], ["2031-04-15", 12000]], { status: "cancelada" }),
    recorrente("Pulou", [["2031-02-05", 600], ["2031-03-05", 600], ["2031-05-05", 600]]),
  ];
  const ver = (mes: string, hoje = H, dados = D, lista = rs) =>
    linhasDeRecorrentes(lista, mes, hoje, dados).map((l) => [l.nome, l.dia, l.valor, l.situacao, ...(l.sugestao ? ["sugestão"] : []), ...(l.parada ? ["parada"] : [])]);
  assert.deepEqual(ver("2031-05"), [
    ["Luz", "2031-05-10", 9800, "paga"],
    ["Agua", "2031-05-28", 4100, "a_pagar"], // agendada não é paga
    ["Net", "2031-05-25", 9900, "a_pagar", "sugestão"],
    ["Gas", "2031-05-12", 3000, "atrasada"],
    ["Escola", "2031-05-19", 50000, "a_pagar"], // o banco ainda não cobre o dia
    ["Clube", "2031-04-20", 7000, "atrasada", "parada"], // confirmada que parou não some calada
    ["Pulou", "2031-05-05", 600, "paga"],
  ]);
  assert.deepEqual(ver("2031-05", H, "2031-05-20").find((l) => l[0] === "Escola"), ["Escola", "2031-05-19", 50000, "atrasada"]);
  // mês que passou: só o que cobrou, também a cancelada; o que deixou de cobrar não aparece
  assert.deepEqual(ver("2031-04").map((l) => l[0]), ["Luz", "Agua", "Net", "Gas", "Escola", "Academia"]);
  assert.deepEqual(ver("2031-03").map((l) => l[0]), ["Luz", "Agua", "Net", "Gas", "Escola", "Clube", "Revista", "Academia", "Pulou"]);
  // futuro: o que ainda cobra, no dia da última cobrança; parada e cancelada não se projetam
  assert.deepEqual(ver("2031-06").map((l) => [l[0], l[1], l[3]]), [["Luz", "2031-06-10", "a_pagar"], ["Agua", "2031-06-28", "a_pagar"], ["Net", "2031-06-25", "a_pagar"],
    ["Gas", "2031-06-12", "a_pagar"], ["Escola", "2031-06-19", "a_pagar"], ["Pulou", "2031-06-05", "a_pagar"]]);
  // a atrasada do mês passado continua no mês atual com a data dela; no futuro, o dia 31 volta quando o mês tem
  const seguro = [recorrente("Seguro", [["2031-01-31", 5000], ["2031-03-03", 5000], ["2031-03-31", 5000]], { situacao: "atrasada" })];
  assert.deepEqual([ver("2031-04", "2031-05-03", "2031-05-02", seguro), ver("2031-05", "2031-05-03", "2031-05-02", seguro), ver("2031-06", "2031-05-03", "2031-05-02", seguro), ver("2031-07", "2031-05-03", "2031-05-02", seguro)],
    [[], [["Seguro", "2031-04-30", 5000, "atrasada"]], [["Seguro", "2031-06-30", 5000, "a_pagar"]], [["Seguro", "2031-07-31", 5000, "a_pagar"]]]);
  // duas cobranças no mês: soma, com o dia da última
  assert.deepEqual(ver("2031-05", H, D, [recorrente("Dupla", [["2031-04-02", 100], ["2031-05-02", 100], ["2031-05-09", 150]])]), [["Dupla", "2031-05-09", 250, "paga"]]);
});

test("contas do mês: fatura paga, parcial, a pagar, atrasada, que foi para a seguinte e estimada pela média ou pelo comprometido", () => {
  const H = "2031-06-25", D = "2031-06-24";
  const cartao = { id: "k", nome: "Cartão", vencimento: "2031-07-12", banco: null as string | null };
  const fatura = (m: number, total: number | null = 10000) => ({ id: `k${m}`, vencimento: `2031-0${m}-12`, fechamento: `2031-0${m}-03`, total });
  let n = 0;
  const lanc = (data: string, valor: number, extra: object = {}) =>
    ({ id: `l${++n}`, data, valor, fatura_id: null as string | null, pagamento: 0, descricao: "compra", parcela: null as number | null, total_parcelas: null as number | null, ...extra });
  const compras = [2, 3, 4, 5, 6].map((m) => lanc(`2031-0${m - 1}-15`, -10000, { fatura_id: `k${m}` }));
  const pagou = (data: string, valor: number) => lanc(data, valor, { pagamento: 1, descricao: "Pagamento" });
  const faturas = [2, 3, 4, 5, 6].map((m) => fatura(m));
  const ver = (mes: string, mais: ReturnType<typeof lanc>[] = [], o: { fs?: typeof faturas; dados?: string; banco?: string | null; futuras?: any[]; rs?: any[] } = {}) =>
    faturasDoCartao({ ...cartao, banco: o.banco ?? null }, o.fs ?? faturas, [...compras, ...mais], o.futuras ?? [], o.rs ?? [], mes, H, o.dados ?? D);
  const estado = (mes: string, mais?: ReturnType<typeof lanc>[], o?: Parameters<typeof ver>[2]) =>
    ver(mes, mais, o).map((f) => [f.dia, f.valor, f.situacao, f.pago, ...(f.foi_para ? [f.foi_para] : []), ...(f.ate_agora ? ["até agora"] : f.estimada ? ["estimada"] : f.sem_fatura ? ["sem fatura"] : [])]);

  assert.deepEqual(estado("2031-02", [pagou("2031-02-10", 10000)]), [["2031-02-12", 10000, "paga", 10000]]);
  // duas pernas para um pagamento: a linha continua com o total do banco
  assert.deepEqual(estado("2031-02", [pagou("2031-02-10", 10000), pagou("2031-02-11", 10000)]), [["2031-02-12", 10000, "paga", 20000]]);
  // pagamento de antes do fechamento é da anterior; não paga, ou paga em parte, com a seguinte já fechada: o saldo foi para ela
  assert.deepEqual(estado("2031-03", [pagou("2031-03-03", 10000), pagou("2031-03-10", 4000)]), [["2031-03-12", 10000, "nao_paga", 4000, "2031-04"]]);
  assert.deepEqual(estado("2031-05", []), [["2031-05-12", 10000, "nao_paga", 0, "2031-06"]]);
  // o banco descontou do pagamento um crédito que chegou depois do fechamento (o caso do aviso 70)
  assert.deepEqual(estado("2031-05", [lanc("2031-05-05", 1000), pagou("2031-05-10", 9000)]), [["2031-05-12", 10000, "paga", 9000]]);
  assert.deepEqual(estado("2031-05", [lanc("2031-05-05", 900), pagou("2031-05-10", 9000)])[0][2], "nao_paga"); // crédito de outro valor não explica
  // a do mês: atrasada só quando os dados do banco cobrem o vencimento; parcial vencida continua atrasada
  assert.deepEqual([estado("2031-06"), estado("2031-06", [], { dados: "2031-06-12" }), estado("2031-06", [pagou("2031-06-10", 3000)])],
    [[["2031-06-12", 10000, "atrasada", 0]], [["2031-06-12", 10000, "a_pagar", 0]], [["2031-06-12", 10000, "atrasada", 3000]]]);

  // aberta: o que já está nela, com a média só de referência (fatura fechada só tem os ligados)
  const doCiclo = [lanc("2031-06-20", -2500), lanc("2031-05-20", -7777)]; // a de maio está numa fatura fechada sem ligação: não é deste ciclo
  assert.deepEqual(estado("2031-07", doCiclo), [["2031-07-12", 2500, "a_pagar", 0, "até agora"]]);
  assert.deepEqual([ver("2031-07", doCiclo)[0].comprometido, ver("2031-07", doCiclo)[0].referencia], [2500, { media: 10000, recorrentes: 0 }]);
  // a que ainda não abriu: o maior entre a média das 3 últimas e o já comprometido
  assert.deepEqual([estado("2031-08", [lanc("2031-07-20", -2500)]), estado("2031-08", [lanc("2031-07-20", -12500)])],
    [[["2031-08-12", 10000, "a_pagar", 0, "estimada"]], [["2031-08-12", 12500, "a_pagar", 0, "estimada"]]]);
  assert.deepEqual(estado("2031-07", [...doCiclo, lanc("2031-06-21", -15000)]), [["2031-07-12", 17500, "a_pagar", 0, "até agora"]]);
  assert.equal(ver("2031-06", doCiclo)[0].comprometido, 10000);

  // o dia do fechamento: no padrão é do ciclo; no banco em que ele abre o seguinte, é da próxima fatura
  const noFechamento = [lanc("2031-06-03", -1100), lanc("2031-07-03", -2200)]; // o fechamento de julho repete a distância da última (9 dias)
  assert.deepEqual([ver("2031-07", noFechamento)[0].comprometido, ver("2031-07", noFechamento, { banco: "260" })[0].comprometido], [2200, 1100]);
  assert.deepEqual([fechamentoAbreOSeguinte("260"), fechamentoAbreOSeguinte("380"), fechamentoAbreOSeguinte("323"), fechamentoAbreOSeguinte(null)], [true, true, false, false]);
  // o Nubank corta na véspera do fechamento, pela data de Brasília (o de julho é 03/07)
  const vespera = [
    lanc("2031-07-02", -100, { momento: "2031-07-02T14:00:00.001Z" }), // 11h da véspera: agosto
    lanc("2031-07-02", -200, { momento: "2031-07-02T02:30:00.001Z" }), // 23h30 de 01/07 em Brasília: julho
    lanc("2031-07-03", -400, { momento: "2031-07-03T03:00:00.000Z" }), // parcela futura no dia do fechamento, sem hora: agosto
    lanc("2031-07-02", 50, { momento: "2031-07-02T14:00:00.001Z" }), // estorno da véspera: fica pela data (julho)
  ];
  const comp = (mes: string, banco: string | null) => ver(mes, vespera, { banco })[0].comprometido;
  assert.deepEqual([comp("2031-07", "260"), comp("2031-08", "260"), comp("2031-07", "380"), comp("2031-07", null)], [150, 500, 250, 650]);

  // mês que passou sem a fatura do banco: com pagamento, paga pelo que se pagou; sem, não aparece (nunca estimativa)
  const semAbril = faturas.filter((f) => f.id !== "k4");
  assert.deepEqual([estado("2031-04", [pagou("2031-04-10", 7000)], { fs: semAbril }), estado("2031-04", [], { fs: semAbril })], [[["2031-04-12", 7000, "paga", 7000, "sem fatura"]], []]);
  // fatura de antes do primeiro lançamento: só aparece se achou o pagamento
  const comJaneiro = [fatura(1), ...faturas];
  assert.deepEqual([estado("2031-01", [], { fs: comJaneiro }), estado("2031-01", [pagou("2031-01-10", 10000)], { fs: comJaneiro })], [[], [["2031-01-12", 10000, "paga", 10000]]]);

  // ao abrir a linha: recorrentes do cartão (lançada e a vir), parcelas (lançadas e previstas) e as outras compras
  const parcela = lanc("2031-06-15", -3000, { parcela: 2, total_parcelas: 3, descricao: "Sofá" });
  const stream = lanc("2031-06-20", -2000, { descricao: "Streaming" });
  const rs = [recorrente("Streaming", [["2031-04-20", 2000], ["2031-05-20", 2000], ["2031-06-20", 2000]], { cartao: true, conta_id: "k" })];
  rs[0].cobrancas[2].id = stream.id;
  const extra = { rs, futuras: [{ conta_id: "k", ultima: parcela.id, mes: "2031-07", valor: 3000, parcela: 3 }] };
  const [jul] = ver("2031-07", [parcela, stream, lanc("2031-06-22", -500), lanc("2031-06-23", 200)], extra);
  assert.deepEqual([jul.recorrentes, jul.parcelas, jul.outras, jul.comprometido],
    [[{ nome: "Streaming", valor: 2000, prevista: false }], [{ descricao: "Sofá", parcela: 2, total: 3, valor: 3000, prevista: false }], { valor: 300, qtd: 2 }, 5300]);
  const [ago] = ver("2031-08", [parcela, stream], extra);
  assert.deepEqual([ago.recorrentes, ago.parcelas, ago.comprometido, ago.estimada],
    [[{ nome: "Streaming", valor: 2000, prevista: true }], [{ descricao: "Sofá", parcela: 3, total: 3, valor: 3000, prevista: true }], 5000, true]);
  assert.deepEqual(ver("2031-06", [], extra)[0].recorrentes, []); // fatura fechada não recebe o que ainda vem

  // parcial que ainda não venceu; pagamento no dia do fechamento é da fatura seguinte no banco em que ele abre o ciclo
  assert.deepEqual(estado("2031-06", [pagou("2031-06-10", 3000)], { dados: "2031-06-11" }), [["2031-06-12", 10000, "a_pagar", 3000]]);
  assert.deepEqual([estado("2031-02", [pagou("2031-03-03", 10000)]), estado("2031-02", [pagou("2031-03-03", 10000)], { banco: "260" })],
    [[["2031-02-12", 10000, "paga", 10000]], [["2031-02-12", 10000, "nao_paga", 0, "2031-03"]]]);
  // saldo credor é nada a pagar, sem abater as outras contas; total nulo vale como sem fatura, e o que não tem ligação entra nela
  assert.deepEqual(estado("2031-06", [], { fs: faturas.map((f) => (f.id === "k6" ? { ...f, total: -2500 } : f)) }), [["2031-06-12", 0, "paga", 0]]);
  const semTotal = faturas.map((f) => (f.id === "k6" ? { ...f, total: null } : f));
  assert.deepEqual([estado("2031-06", [lanc("2031-05-20", -3000)], { fs: semTotal }), ver("2031-06", [lanc("2031-05-20", -3000)], { fs: semTotal })[0].comprometido],
    [[["2031-06-12", 13000, "atrasada", 0, "até agora"]], 13000]);
  // o banco empurrou o vencimento para o começo do mês seguinte: o ciclo é o dela, sem outro inventado ao lado
  const dia30 = [["k3", "2031-03-30"], ["k4", "2031-04-30"], ["k5", "2031-06-02"], ["k6", "2031-06-30"]].map(([id, vencimento]) => ({ id, vencimento, fechamento: menosDias(vencimento, 9), total: 10000 }));
  const empurrou = (mes: string) => faturasDoCartao({ ...cartao, vencimento: "2031-06-30" }, dia30, compras, [], [], mes, "2031-05-25", "2031-05-24").map((f) => f.dia);
  assert.deepEqual([empurrou("2031-05"), empurrou("2031-06")], [[], ["2031-06-02", "2031-06-30"]]);
  // cartão parado: a média das faturas antigas não vira estimativa, e nada no ciclo não vira linha
  assert.deepEqual([estado("2031-07", [], { fs: faturas.slice(0, 2) }), estado("2031-07", [lanc("2031-06-20", -800)], { fs: faturas.slice(0, 2) })], [[], [["2031-07-12", 800, "a_pagar", 0, "até agora"]]]);
  // cartão sem nenhuma fatura do banco: o mês que passou aparece se foi pago
  const sem = (mes: string, mais: ReturnType<typeof lanc>[]) => faturasDoCartao(cartao, [], [lanc("2031-03-20", -5000), ...mais], [], [], mes, H, D).map((f) => [f.dia, f.valor, f.situacao]);
  assert.deepEqual([sem("2031-04", [pagou("2031-04-10", 5000)]), sem("2031-04", [])], [[["2031-04-12", 5000, "paga"]], []]);
});

test("contas do mês: a recorrente do pagamento de cartão manual não se projeta do começa em em diante; o que cobrou fica (item 87)", () => {
  const H = "2031-05-20", D = "2031-05-19";
  const pag = recorrente("Pag Loja", [["2031-02-10", 30000], ["2031-03-10", 30000], ["2031-04-10", 30000]], { chave: "pagamento de conta lojax s a" });
  const parada = { ...pag, situacao: "parada" }, luz = recorrente("Luz", [["2031-03-12", 9000], ["2031-04-12", 9000]]);
  const ver = (mes: string, r: any, cartoes: any[]) => linhasDeRecorrentes([r], mes, H, D, undefined, cartoes).map((l) => [l.dia, l.situacao]);
  const cartao = [{ comeca_em: "2031-05", texto_pagamento: "lojax" }];
  assert.deepEqual(ver("2031-05", pag, []), [["2031-05-10", "atrasada"]]); // sem o cartão manual, como antes
  assert.deepEqual([ver("2031-05", pag, cartao), ver("2031-06", pag, cartao), ver("2031-05", parada, cartao)], [[], [], []]);
  assert.deepEqual(ver("2031-04", pag, cartao), [["2031-04-10", "paga"]]); // o que já cobrou fica
  assert.deepEqual(ver("2031-05", pag, [{ comeca_em: "2031-06", texto_pagamento: "lojax" }]), [["2031-05-10", "atrasada"]]); // antes do começa em
  assert.deepEqual([ver("2031-05", pag, [{ comeca_em: "2031-05", texto_pagamento: null }]).length, ver("2031-05", luz, cartao).length], [1, 1]);
});

test("fatura manual estimada: as parcelas que ainda vêm mais a média do que não é parcela; acabou a parcela, cai (item 88)", () => {
  const H = "2031-05-20", D = "2031-05-19";
  const k = { id: "k", nome: "Loja", dia_vencimento: 10, dia_fechamento: 3, comeca_em: "2031-01", texto_pagamento: null };
  const valores = new Map([["2031-02", 20000], ["2031-03", 20000], ["2031-04", 20000]]);
  const l = (fatura_mes: string, descricao: string, valor: number, parcela: number | null = null, total_parcelas: number | null = null) => ({ fatura_mes, descricao, valor, parcela, total_parcelas });
  const lancados = [ // fevereiro não foi detalhada: conta inteira na média
    l("2031-03", "Tv 1/4", -5000, 1, 4), l("2031-03", "Geladeira 8/10", -10000, 8, 10),
    l("2031-04", "Tv 2/4", -5000, 2, 4), l("2031-04", "Geladeira 9/10", -10000, 9, 10), l("2031-04", "Mercado", -5000),
  ];
  const ver = (mes: string, lanc = lancados) => faturaManual(k, valores, lanc, [], mes, H, D).map((f) => [f.valor, f.estimada, f.parcelas.filter((p) => p.prevista).map((p) => `${p.descricao} ${p.parcela}/${p.total}`)]);
  // média do que não é parcela = (20000 + 5000 + 5000) / 3
  assert.deepEqual(ver("2031-05"), [[25000, true, ["Tv 3/4", "Geladeira 10/10"]]]);
  assert.deepEqual(ver("2031-06"), [[15000, true, ["Tv 4/4"]]]);
  assert.deepEqual(ver("2031-07"), [[10000, true, []]]);
  assert.deepEqual(ver("2031-07", []), [[20000, true, []]]); // sem parcela lançada: a média de antes
  assert.deepEqual(ver("2031-04"), [[20000, false, []]]); // com valor, o valor
  assert.deepEqual(ver("2031-01"), [[0, false, []]]); // mês que passou: sem estimativa
});

test("contas do mês: série que trocou de meio de pagamento não conta duas vezes", () => {
  const H = "2031-05-20", D = "2031-05-19";
  const serie = recorrente("Filme", [["2031-01-10", 3990], ["2031-02-10", 3990], ["2031-03-10", 3990], ["2031-04-10", 3990], ["2031-05-10", 3990]]);
  const noCartao = (ate: string) => serie.cobrancas.forEach((c: any) => (c.cartao = c.data <= ate));
  const meses = (r: any) => ["2031-02", "2031-03", "2031-04", "2031-05", "2031-06"].map((m) => linhasDeRecorrentes([r], m, H, D).map((l) => l.situacao)[0] ?? "-");
  noCartao("2031-03-10"); // do cartão para a conta: o que foi no cartão está nas faturas
  assert.deepEqual(meses(serie), ["-", "-", "paga", "paga", "a_pagar"]);
  serie.cobrancas.forEach((c: any) => (c.cartao = c.data > "2031-03-10")); // da conta para o cartão: o passado na conta fica; o que vem, na fatura
  assert.deepEqual(meses({ ...serie, cartao: true }), ["paga", "paga", "-", "-", "-"]);
});

test("contas do ano: a mesma conta em linhas; o rodapé soma o passado pelo que saiu e a fatura que foi para a seguinte uma vez só", () => {
  const fat = (conta: string, dia: string, valor: number, situacao: string, pago = 0) => ({ tipo: "fatura", conta_id: conta, nome: `Cartao ${conta}`, dia, valor, pago, situacao });
  const rec = (dia: string, valor: number, situacao: string) => ({ tipo: "recorrente", chave: "agua", valor_chave: 4000, nome: "Agua", dia, valor, pago: situacao === "paga" ? valor : 0, situacao });
  const man = (dia: string, situacao: string) => ({ tipo: "manual", cadastro: { id: 7 }, nome: "Curso", dia, valor: 2000, pago: 0, situacao });
  const mes = (m: string, pago: number, linhas: object[]): any => ({ mes: m, pago, renda: { esperada: 50000, entrou: 48000 }, metas: 1000, linhas });
  const meses = [
    // passou: a fatura não foi paga inteira (o resto foi para a seguinte) e a conta à mão ficou sem pagar
    mes("2031-04", 7000, [man("2031-04-05", "atrasada"), rec("2031-04-28", 4000, "paga"), fat("k", "2031-04-12", 10000, "nao_paga", 3000)]),
    // atual: uma que foi para a seguinte, duas faturas do mesmo cartão no mês, a conta à mão a pagar
    mes("2031-05", 4100, [fat("j", "2031-05-02", 9000, "nao_paga"), fat("k", "2031-05-12", 17000, "a_pagar"), fat("k", "2031-05-30", 500, "a_pagar"), man("2031-05-05", "a_pagar"), rec("2031-05-28", 4100, "paga")]),
    mes("2031-06", 0, [rec("2031-06-28", 4100, "a_pagar")]),
  ];
  const { linhas, meses: rodape } = montarAno(meses, "2031-05", "2031-04");
  assert.deepEqual(linhas.map((l) => [l.id, l.meses.map((c) => c.map((x) => x.dia.slice(5)))]), [
    ["f|j", [[], ["05-02"], []]],
    ["m|7", [["04-05"], ["05-05"], []]],
    ["f|k", [["04-12"], ["05-12", "05-30"], []]],
    ["r|agua|4000", [["04-28"], ["05-28"], ["06-28"]]],
  ]);
  // cada coluna é o mês, sem tirar nem pôr
  meses.forEach((m, i) => {
    const coluna = linhas.flatMap((l) => l.meses[i]);
    assert.ok(coluna.length === m.linhas.length && m.linhas.every((l: object) => coluna.filter((x) => x === l).length === 1));
  });
  // passou: o pago e a renda que entrou; daqui em diante, o esperado, e a que foi para a seguinte só pelo que foi pago
  assert.deepEqual(rodape.map((r) => [r.mes, r.passou, r.total, r.renda, r.metas, r.livre]), [
    ["2031-04", true, 7000, 48000, 1000, 40000],
    ["2031-05", false, 4100 + 17000 + 500 + 2000, 50000, 1000, 50000 - 23600 - 1000],
    ["2031-06", false, 4100, 50000, 1000, 44900],
  ]);
  assert.equal(montarAno([{ ...meses[2], renda: { esperada: null, entrou: 0 } }], "2031-05", "2031-04").meses[0].livre, null); // sem renda esperada, não há livre
  // antes do início da análise a renda que entrou está incompleta: o mês que passou fica sem livre; o atual e os futuros, não
  assert.deepEqual(montarAno(meses, "2031-05", "2031-05").meses.map((r) => r.livre), [null, 25400, 44900]);
  assert.deepEqual(montarAno(meses, "2031-05", null).meses.map((r) => r.livre), [null, 25400, 44900]);
});

test("contas do mês na API e no MCP: só PF e conta visível; o topo usa a régua do alarme e as metas", async () => {
  const PAGAMENTO = 20;
  const banco = novaConta("BANK"), pj = novaConta("BANK", { pessoa: "PJ" }), oculta = novaConta("BANK", { oculta: 1 });
  const serie = (conta: string, nome: string) => [95, 65, 35, 5].forEach((d) => novoLanc(conta, dia(-d), -8000, MERCADO, { descricao_original: nome, descricao: nome }));
  serie(banco, "Condominio Teste");
  serie(pj, "Aluguel Empresa");
  serie(oculta, "Conta Escondida");
  const cartoes = [novaConta("CREDIT"), novaConta("CREDIT", { pessoa: "PJ" }), novaConta("CREDIT", { oculta: 1 })];
  for (const c of cartoes) {
    db.prepare("INSERT INTO faturas (id, conta_id, vencimento, total_centavos, bruto) VALUES (?,?,?,?,?)")
      .run(`fat-${c}`, c, dia(-3), 5000, JSON.stringify({ billClosingDate: `${dia(-10)}T00:00:00.000Z` }));
    novoLanc(c, dia(-20), -5000, MERCADO, { fatura_id: `fat-${c}` });
    novoLanc(c, dia(-2), 5000, PAGAMENTO);
  }
  const doMes = async (mes: string) => (await chamar("GET", `/api/compromissos?mes=${mes}`)).d;
  const mesRec = dia(-5).slice(0, 7), mesFat = dia(-3).slice(0, 7);
  const rec = (await doMes(mesRec)).linhas.filter((l: any) => l.tipo === "recorrente" && /Condominio|Aluguel|Escondida/.test(l.nome));
  assert.deepEqual(rec.map((l: any) => [l.nome, l.dia, l.valor, l.situacao, l.sugestao]), [["Condominio Teste", dia(-5), 8000, "paga", true]]);
  const fat = (await doMes(mesFat)).linhas.filter((l: any) => cartoes.includes(l.conta_id));
  assert.deepEqual(fat.map((l: any) => [l.conta_id, l.valor, l.situacao, l.pago_em]), [[cartoes[0], 5000, "paga", dia(-2)]]);

  for (const mes of [...new Set([mesRec, mesFat, dia(0).slice(0, 7), somarMes(dia(0).slice(0, 7), 1)])]) {
    const c = await doMes(mes), r = (await chamar("GET", `/api/ritmo?mes=${mes}`)).d, resumo = (await chamar("GET", `/api/resumo?mes=${mes}`)).d;
    assert.deepEqual([c.renda.esperada, c.renda.entrou, c.metas, c.dados_ate], [r.renda.esperada, resumo.entradas, r.metas, r.dados_ate]);
    assert.equal(c.total, c.linhas.reduce((s: number, l: any) => s + l.valor, 0));
    assert.equal(c.falta, c.total - c.pago);
    assert.equal(c.livre, c.renda.esperada === null ? null : c.renda.esperada - c.total - c.metas);
    const resolvida = c.linhas.map((l: any) => l.situacao === "paga" || l.situacao === "nao_paga");
    assert.deepEqual(resolvida, [...resolvida].sort()); // as pagas no fim
  }
  assert.equal((await chamar("GET", "/api/compromissos?mes=2031-13")).status, 400);

  // a lista de recorrentes usa o último dia com dado dos bancos: o que venceu depois dele ainda não está atrasado
  [100, 70, 40].forEach((d) => novoLanc(banco, dia(-d), -2500, MERCADO, { descricao_original: "Revista Teste", descricao: "Revista Teste" }));
  const situacao = async () => (await chamar("GET", "/api/recorrentes")).d.find((r: any) => r.descricao === "Revista Teste").situacao;
  const antigas = db.prepare("SELECT item_id, atualizado_pluggy FROM conexoes").all() as { item_id: string; atualizado_pluggy: string | null }[];
  const lido = (data: string | null) => antigas.forEach((c) => db.prepare("UPDATE conexoes SET atualizado_pluggy = ? WHERE item_id = ?").run(data, c.item_id));
  lido(null);
  assert.equal(await situacao(), "atrasada");
  lido(new Date(`${dia(-20)}T12:00:00`).toISOString());
  assert.equal(await situacao(), "prevista");
  antigas.forEach((c) => db.prepare("UPDATE conexoes SET atualizado_pluggy = ? WHERE item_id = ?").run(c.atualizado_pluggy, c.item_id));

  const { cliente, usar } = await ligarMcp();
  const m = await usar("compromissos_do_mes", { mes: mesRec });
  assert.deepEqual(m.compromissos.find((l: any) => l.nome === "Condominio Teste"), {
    tipo: "recorrente", nome: "Condominio Teste", dia: dia(-5), valor: 80, situacao: "paga", sugestao: true, conta: `conta ${nConta - 5}`, categoria: "Mercado", chave: "condominio teste", valor_chave: 80,
  });
  const f = (await usar("compromissos_do_mes", { mes: mesFat })).compromissos.find((l: any) => l.tipo === "fatura" && l.valor === 50 && l.pago_em === dia(-2));
  assert.ok(f && !("conta_id" in f) && f.ja_comprometido === 50, JSON.stringify(f));
  await cliente.close();

  for (const c of [banco, pj, oculta, ...cartoes]) {
    db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(c);
    db.prepare("DELETE FROM faturas WHERE conta_id = ?").run(c);
    db.prepare("DELETE FROM contas WHERE id = ?").run(c);
  }
});

test("conta à mão: o texto acha o boleto e o Pix do mesmo recebedor, desempata pelo valor e um lançamento paga uma conta só", () => {
  const cand = (id: string, data: string, valor: number, descricao: string) => ({ id, data, valor, descricao, nome: normalizarTexto(descricao), conta: "conta" });
  const conta = (id: number, valor: number, texto: string | null) => ({ id, nome: `conta ${id}`, valor, dia: 10, texto: texto && normalizarTexto(texto), inicio: "2031-01", fim: null });
  // o mesmo jeito dos dois lados: sem acento, número, símbolo, espaço nem a forma de pagamento
  assert.deepEqual(["Pagamento de conta Aguamar", "Pagamento com QR Pix AGUA MAR DISTRIBUIDORA S.A.", "Pix enviado Ateliê 123"].map(normalizarTexto),
    ["aguamar", "aguamardistribuidora", "atelie"]);
  const boleto = cand("b", "2031-03-05", 6100, "Pagamento de conta Aguamar"), pix = cand("p", "2031-03-20", 21000, "Pagamento com QR Pix AGUA MAR DISTRIBUIDORA SA");
  const mercado = cand("m", "2031-03-07", 6000, "Mercado Teste");
  const donos = (cs: ReturnType<typeof conta>[], cands = [boleto, pix, mercado]) => Object.fromEntries([...casar(cs, cands)].map(([id, c]) => [id, c.id]));
  // uma conta: boleto e Pix casam e ela fica com o de valor mais próximo; o mercado, de valor ainda mais perto, não casa
  assert.deepEqual([donos([conta(1, 6000, "aguamar")]), donos([conta(1, 20000, "Aguamar")])], [{ 1: "b" }, { 1: "p" }]);
  // duas contas com o mesmo texto (duas casas): cada uma com um; um lançamento paga uma só
  assert.deepEqual(donos([conta(1, 6000, "aguamar"), conta(2, 20000, "aguamar")]), { 1: "b", 2: "p" });
  assert.deepEqual(donos([conta(1, 6000, "aguamar"), conta(2, 6300, "aguamar")], [boleto]), { 1: "b" });
  // empate: sempre a mesma (a conta mais antiga), em qualquer ordem
  assert.deepEqual([donos([conta(2, 6000, "aguamar"), conta(1, 6200, "aguamar")], [boleto]), donos([conta(1, 6200, "aguamar"), conta(2, 6000, "aguamar")], [boleto])], [{ 1: "b" }, { 1: "b" }]);
  // sem texto, ou com texto que o nome não contém, não casa
  assert.deepEqual(donos([conta(1, 6000, null), conta(2, 6000, "distribuidoraaguamar")]), {});
});

test("conta à mão: vigência, dia 31, atrasada pelo último dia com dado, marca à mão e o lançamento que vale mais que a marca", () => {
  const k = { id: 1, nome: "Atelie", valor: 5000, dia: 31, texto: "atelie", inicio: "2031-02", fim: "2031-04" };
  const c = { id: "x", data: "2031-03-08", valor: 5200, descricao: "Pagamento de conta Atelie", nome: "atelie", conta: "conta" };
  const ver = (mes: string, donos = new Map(), marcas = new Map<number, number>(), dados = "2031-03-15") =>
    linhasDeManuais([k], donos, marcas, mes, dados).map((l) => [l.dia, l.valor, l.situacao, l.marcada, l.pago_por?.data ?? null]);
  assert.deepEqual([ver("2031-01"), ver("2031-05")], [[], []]); // fora de início a fim
  assert.deepEqual(ver("2031-02"), [["2031-02-28", 5000, "atrasada", false, null]]); // 31 = o último dia; o banco já cobre o dia e não pagou
  assert.deepEqual([ver("2031-03"), ver("2031-04", new Map(), new Map(), "2031-04-30")], [[["2031-03-31", 5000, "a_pagar", false, null]], [["2031-04-30", 5000, "a_pagar", false, null]]]);
  assert.deepEqual(ver("2031-03", new Map(), new Map([[1, 4900]])), [["2031-03-31", 4900, "paga", true, null]]);
  assert.deepEqual(ver("2031-03", new Map([[1, c]]), new Map([[1, 4900]])), [["2031-03-08", 5200, "paga", false, "2031-03-08"]]); // valor e dia reais
});

test("conta à mão escolhe primeiro: a recorrente some do mês da cobrança pega e, se era a última, dos seguintes; o que já cobrou antes fica", () => {
  const H = "2031-05-20", D = "2031-05-19", meses = ["2031-03", "2031-04", "2031-05", "2031-06"];
  const ver = (r: any, pegos?: Set<string>) => meses.map((m) => linhasDeRecorrentes([r], m, H, D, pegos).map((l) => [l.dia, l.situacao]));
  const luz = recorrente("Luz", [["2031-03-10", 9000], ["2031-04-10", 9500], ["2031-05-10", 9800]]);
  const sem = ver(luz);
  assert.deepEqual(ver(luz, new Set()), sem); // sem conta à mão, igual a antes
  assert.deepEqual(ver(luz, new Set(["Luz|2031-04-10"])), [sem[0], [], sem[2], sem[3]]);
  assert.deepEqual(ver(luz, new Set(["Luz|2031-05-10"])), [sem[0], sem[1], [], []]);
  // duas cobranças no mês e a conta à mão pegou uma: a outra continua paga na recorrente, e nada se projeta naquele mês
  const dupla = recorrente("Dupla", [["2031-03-05", 6000], ["2031-04-05", 6000], ["2031-04-20", 6100]]);
  assert.deepEqual(ver(dupla, new Set(["Dupla|2031-04-20"])).slice(1, 3), [[["2031-04-05", "paga"]], []]); // a pega era a última: maio não se projeta
  assert.deepEqual(linhasDeRecorrentes([dupla], "2031-04", "2031-04-25", "2031-04-24", new Set(["Dupla|2031-04-20"])).map((l) => [l.dia, l.valor, l.situacao]), [["2031-04-05", 6000, "paga"]]);
  const pagaEPega = recorrente("Pega", [["2031-03-05", 6000], ["2031-04-05", 6000], ["2031-05-05", 6000], ["2031-05-25", 6000]]); // a de 25/05 ainda vem
  assert.deepEqual([linhasDeRecorrentes([pagaEPega], "2031-05", H, D).length, linhasDeRecorrentes([pagaEPega], "2031-05", H, D, new Set(["Pega|2031-05-05"]))], [1, []]);
  // a cobrança já lançada com data futura e a confirmada parada também passam para a conta à mão
  const gas = recorrente("Gas", [["2031-03-12", 3000], ["2031-04-12", 3000], ["2031-05-12", 3000], ["2031-06-12", 3000]], { a_lancar: "2031-07-12" });
  assert.deepEqual([ver(gas)[3], ver(gas, new Set(["Gas|2031-05-12"]))[3]], [[["2031-06-12", "a_pagar"]], []]);
  const clube = recorrente("Clube", [["2031-01-20", 7000], ["2031-02-20", 7000], ["2031-03-20", 7000]], { situacao: "parada" });
  assert.deepEqual([ver(clube)[2], ver(clube, new Set(["Clube|2031-03-20"]))[2]], [[["2031-04-20", "atrasada"]], []]);
});

test("conta à mão na API e no MCP: só saída de conta PF acha o pagamento; marca, parcelas, prioridade sobre a recorrente, sem mudar o gasto", async () => {
  const banco = novaConta("BANK"), cartao = novaConta("CREDIT"), pj = novaConta("BANK", { pessoa: "PJ" }), oculta = novaConta("BANK", { oculta: 1 });
  const hoje = (db.prepare("SELECT date('now','localtime') AS h").get() as { h: string }).h, atual = hoje.slice(0, 7), P = somarMes(atual, -1);
  const agua = "Pagamento de conta Aguamar";
  novoLanc(banco, `${P}-05`, -6100, MERCADO, { descricao_original: agua, descricao: agua });
  // de valor mais perto do esperado, mas fora: cartão (está na fatura), PJ, oculta, transferência, ignorado, removido e entrada
  novoLanc(cartao, `${P}-06`, -6000, MERCADO, { descricao_original: agua });
  novoLanc(pj, `${P}-07`, -6000, MERCADO, { descricao_original: agua });
  novoLanc(oculta, `${P}-08`, -6000, MERCADO, { descricao_original: agua });
  novoLanc(banco, `${P}-09`, -6000, TRANSFERENCIA, { descricao_original: agua });
  novoLanc(banco, `${P}-10`, -6000, MERCADO, { descricao_original: agua, ignorado: 1 });
  novoLanc(banco, `${P}-11`, -6000, MERCADO, { descricao_original: agua, status: "REMOVIDO" });
  novoLanc(banco, `${P}-12`, 6000, MERCADO, { descricao_original: agua });
  novoLanc(banco, `${somarMes(atual, 1)}-02`, -6000, MERCADO, { descricao_original: agua }); // já lançado com data futura: ainda não saiu
  const luz = "Pagamento de conta Luz Teste";
  [-3, -2, -1, 0].forEach((n) => novoLanc(banco, `${somarMes(P, n)}-25`, -9000, MERCADO, { descricao_original: luz, descricao: luz }));

  const doMes = async (mes: string) => (await chamar("GET", `/api/compromissos?mes=${mes}`)).d;
  const meses = [somarMes(P, -1), P, atual, somarMes(atual, 1)];
  const fotos = async () => {
    const f: Record<string, unknown> = {};
    for (const u of ["/api/patrimonio", "/api/recorrentes", "/api/analises", ...meses.flatMap((m) => [`/api/resumo?mes=${m}`, `/api/orcamento?mes=${m}`, `/api/ritmo?mes=${m}`, `/api/analises?mes=${m}`, `/api/metas?mes=${m}`, `/api/lancamentos/totais?mes=${m}`])])
      f[u] = (await chamar("GET", u)).d;
    return f;
  };
  const antes = await fotos(), linhasAntes = await Promise.all(meses.map(doMes));
  const nomes = (c: any) => c.linhas.map((l: any) => l.nome);
  assert.deepEqual(linhasAntes.map((c: any) => nomes(c).includes(luz)), [true, true, true, true]);

  // validação: texto de menos de 3 letras depois de normalizado, fim antes do início, dia fora, fim e parcelas juntos, conta que não existe
  const criar = (corpo: object) => chamar("POST", "/api/compromissos/manuais", { nome: "Teste", valor: 1000, dia: 5, inicio: P, ...corpo });
  for (const corpo of [{ texto: "12 a-b" }, { fim: somarMes(P, -1) }, { dia: 32 }, { fim: P, parcelas: 2 }, { valor: 0 }])
    assert.equal((await criar(corpo)).status, 400, JSON.stringify(corpo));
  assert.deepEqual([(await chamar("PATCH", "/api/compromissos/manuais/99999", { valor: 1 })).status, (await chamar("PUT", "/api/compromissos/manuais/99999/pago", { mes: P, pago: true })).status], [404, 404]);

  const a = (await criar({ nome: "Conta Aguamar", valor: 6000, dia: 10, texto: agua })).d;
  assert.deepEqual([a.texto, a.inicio, a.fim], ["aguamar", P, null]);
  const l = (await doMes(P)).linhas.find((x: any) => x.tipo === "manual" && x.cadastro.id === a.id);
  assert.deepEqual([l.valor, l.dia, l.situacao, l.pago_por.descricao, l.marcada], [6100, `${P}-05`, "paga", agua, false]);
  const cands = (await chamar("GET", `/api/compromissos/manuais/${a.id}/candidatos?mes=${P}`)).d;
  assert.deepEqual(cands.filter((c: any) => c.nome === "aguamar").map((c: any) => [c.data, c.valor]), [[`${P}-05`, 6100]]);
  assert.equal((await doMes(somarMes(atual, 1))).linhas.find((x: any) => x.cadastro?.id === a.id).situacao, "a_pagar");
  // a marca não vale com o lançamento casado; editar muda só o que veio
  await chamar("PUT", `/api/compromissos/manuais/${a.id}/pago`, { mes: P, pago: true });
  assert.equal((await doMes(P)).linhas.find((x: any) => x.cadastro?.id === a.id).pago_por.data, `${P}-05`);
  assert.deepEqual(((await chamar("PATCH", `/api/compromissos/manuais/${a.id}`, { valor: 6200 })).d), { ...a, valor: 6200 });

  // em parcelas: some depois da última; a marca vale só nos meses dela
  const e = (await criar({ nome: "Curso Teste", valor: 30000, dia: 5, parcelas: 4 })).d;
  assert.equal(e.fim, somarMes(P, 3));
  const temE = async (mes: string) => (await doMes(mes)).linhas.find((x: any) => x.cadastro?.id === e.id);
  assert.deepEqual([!!(await temE(somarMes(P, -1))), !!(await temE(somarMes(P, 3))), !!(await temE(somarMes(P, 4)))], [false, true, false]);
  assert.equal((await temE(P)).situacao, "atrasada");
  assert.equal((await chamar("PUT", `/api/compromissos/manuais/${e.id}/pago`, { mes: somarMes(P, 4), pago: true })).status, 400);
  await chamar("PUT", `/api/compromissos/manuais/${e.id}/pago`, { mes: P, pago: true });
  assert.deepEqual([(await temE(P)).situacao, (await temE(P)).marcada, (await temE(P)).valor], ["paga", true, 30000]);
  await chamar("PUT", `/api/compromissos/manuais/${e.id}/pago`, { mes: P, pago: false });
  assert.equal((await temE(P)).situacao, "atrasada");

  // a luz cadastrada à mão leva a cobrança: a recorrente some do mês e dos seguintes; o mês anterior ao início fica; Recorrentes não muda
  const z = (await criar({ nome: "Luz a mao", valor: 9000, dia: 25, texto: "Luz Teste" })).d;
  const depois = await Promise.all(meses.map(doMes));
  assert.deepEqual(depois.map((c: any) => nomes(c).includes(luz)), [true, false, false, false]);
  const situacoes = depois.map((c: any) => c.linhas.find((x: any) => x.cadastro?.id === z.id)?.situacao ?? null);
  // o topo conta as linhas à mão como as outras: paga inteira no pago, o resto na falta
  for (const c of depois) {
    const pagoDe = (l: any) => (l.situacao === "paga" ? l.valor : Math.max(0, Math.min(l.pago, l.valor)));
    assert.deepEqual([c.total, c.pago, c.falta], [c.linhas.reduce((s: number, l: any) => s + l.valor, 0), c.linhas.reduce((s: number, l: any) => s + pagoDe(l), 0),
      c.linhas.reduce((s: number, l: any) => s + Math.max(0, l.valor - pagoDe(l)), 0)]);
  }
  assert.ok(situacoes[0] === null && situacoes[1] === "paga" && ["a_pagar", "atrasada"].includes(situacoes[2]) && situacoes[3] === "a_pagar", JSON.stringify(situacoes));

  // MCP: cria, edita e marca; não apaga (só se apaga o manual, lote 8, e o antecipado, item 92)
  const { cliente, usar } = await ligarMcp();
  assert.ok((await cliente.listTools()).tools.every((t) => !/apag|exclu|remov/.test(t.name) || /^apagar_((conta|lancamento)_manual|antecipado)$/.test(t.name)));
  const m = await usar("definir_compromisso", { nome: "Aula de Canto", valor: 250, dia: 20 });
  assert.deepEqual(m, { id: m.id, esperado: 250, todo_dia: 20, texto: null, de: atual, ate: null });
  assert.equal((await usar("definir_compromisso", { id: m.id, valor: 260.5 })).esperado, 260.5);
  assert.match((await usar("definir_compromisso", { id: m.id })).erro, /Nada para mudar/);
  assert.deepEqual(await usar("marcar_compromisso_pago", { id: m.id, mes: atual, pago: true }), { ok: true, mes: atual, situacao: "paga", marcada_a_mao: true });
  // com o lançamento casado, a marca não vale, e o MCP diz isso
  assert.deepEqual(await usar("marcar_compromisso_pago", { id: a.id, mes: P, pago: true }), { ok: true, mes: P, situacao: "paga", marcada_a_mao: false, paga_pelo_lancamento: agua });
  const lm = (await usar("compromissos_do_mes", { mes: atual })).compromissos.find((x: any) => x.id === m.id);
  assert.deepEqual(lm, { tipo: "manual", nome: "Aula de Canto", dia: `${atual}-20`, valor: 260.5, situacao: "paga", id: m.id, esperado: 260.5, todo_dia: 20, texto: null, de: atual, ate: null, pago_em: null, marcada_a_mao: true });
  const la = (await usar("compromissos_do_mes", { mes: P })).compromissos.find((x: any) => x.id === a.id);
  assert.deepEqual([la.valor, la.pago_por], [61, { data: `${P}-05`, descricao: agua, conta: `conta ${nConta - 3}` }]);
  await cliente.close();

  // Só a previsão de compromissos muda enquanto houver cadastros.
  const comCadastros = await fotos();
  for (const u of Object.keys(antes)) {
    if (u.startsWith("/api/analises")) {
      const { comprometido, total_contas_proximo_mes, ...resto } = comCadastros[u] as Record<string, unknown>;
      assert.deepEqual({ ...resto, total_contas_proximo_mes: (antes[u] as any).total_contas_proximo_mes, comprometido: (antes[u] as any).comprometido }, antes[u]);
    } else if (u === "/api/ritmo?mes=" + atual) {
      const r = comCadastros[u] as any, base = antes[u] as any;
      // Água e curso ainda vêm. Luz já era recorrente e canto foi marcado como pago.
      assert.equal(r.dia_a_dia.fixas - base.dia_a_dia.fixas, 6200 + 30000);
      assert.deepEqual({ ...r, dia_a_dia: base.dia_a_dia, por_dia: base.por_dia, projecao: base.projecao, nivel: base.nivel }, base);
    } else if (u === "/api/ritmo?mes=" + somarMes(atual, 1)) {
      assert.deepEqual({ ...(comCadastros[u] as object), comprometido: (antes[u] as any).comprometido }, antes[u]);
    } else assert.deepEqual(comCadastros[u], antes[u]);
  }
  // apagar leva as marcas
  for (const k of [a, e, z, m]) assert.equal((await chamar("DELETE", `/api/compromissos/manuais/${k.id}`)).status, 200);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM compromissos_pagos").get() as { n: number }).n, 0);
  assert.deepEqual(await Promise.all(meses.map(doMes)), linhasAntes);
  assert.deepEqual(await fotos(), antes);

  for (const c of [banco, cartao, pj, oculta]) {
    db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(c);
    db.prepare("DELETE FROM contas WHERE id = ?").run(c);
  }
});

test("contas do ano na API e no MCP: cada coluna é a aba Mês do mesmo mês; passado real, futuro previsto, vigência, cancelada no meio do ano e ano sem dado", async () => {
  const banco = novaConta("BANK");
  const hoje = (db.prepare("SELECT date('now','localtime') AS h").get() as { h: string }).h, atual = hoje.slice(0, 7), ano = Number(hoje.slice(0, 4)), A = String(ano - 1);
  // cancelada no meio do ano passado: cobrou de fevereiro a junho
  const clube = "Clube Teste Anual";
  [2, 3, 4, 5, 6].forEach((m) => novoLanc(banco, `${A}-0${m}-10`, -7000, MERCADO, { descricao_original: clube, descricao: clube }));
  db.prepare("INSERT INTO recorrencias (chave, valor_centavos, status, decidido_em) VALUES (?,?,?,?)").run(chaveDe(clube), 7000, "cancelada", `${A}-07-01 10:00:00`); // parada sem decisão some do detector
  // a que ainda cobra se repete pelo valor de hoje
  const revista = "Revista Teste Anual";
  [[65, 2100], [35, 2100], [5, 2000]].forEach(([n, v]) => novoLanc(banco, dia(-n), -v, MERCADO, { descricao_original: revista, descricao: revista }));
  // cartão no ano passado: a fatura de agosto não foi paga e foi para a de setembro, que foi paga inteira
  const PAGAMENTO = 20, cartao = novaConta("CREDIT");
  const fatura = (m: string, total: number) => db.prepare("INSERT INTO faturas (id, conta_id, vencimento, total_centavos, bruto) VALUES (?,?,?,?,?)")
    .run(`fat-${cartao}-${m}`, cartao, `${A}-${m}-15`, total, JSON.stringify({ billClosingDate: `${A}-${m}-05T00:00:00.000Z` }));
  fatura("08", 5000);
  fatura("09", 8000);
  novoLanc(cartao, `${A}-07-20`, -5000, MERCADO, { fatura_id: `fat-${cartao}-08` });
  novoLanc(cartao, `${A}-08-20`, -3000, MERCADO, { fatura_id: `fat-${cartao}-09` });
  novoLanc(cartao, `${A}-09-14`, 8000, PAGAMENTO);
  // conta à mão de março a junho deste ano
  const oficina = (await chamar("POST", "/api/compromissos/manuais", { nome: "Oficina Teste Anual", valor: 30000, dia: 5, inicio: `${ano}-03`, parcelas: 4 })).d;

  const doAno = async (a: number) => (await chamar("GET", `/api/compromissos/ano?ano=${a}`)).d;
  const anos: Record<number, any> = {};
  for (const a of [ano - 1, ano, ano + 1]) {
    const d = (anos[a] = await doAno(a));
    assert.deepEqual([d.ano, d.inicio_analise], [String(a), (await chamar("GET", "/api/analises")).d.inicio]);
    for (const [i, rod] of d.meses.entries()) {
      const m = (await chamar("GET", `/api/compromissos?mes=${rod.mes}`)).d, passou = rod.mes < atual;
      assert.equal(rod.mes, `${a}-${String(i + 1).padStart(2, "0")}`);
      // a coluna é a aba Mês daquele mês
      assert.deepEqual(d.linhas.flatMap((l: any) => l.meses[i]).map((l: any) => JSON.stringify(l)).sort(), m.linhas.map((l: any) => JSON.stringify(l)).sort(), rod.mes);
      const foiParaASeguinte = m.linhas.filter((l: any) => l.situacao === "nao_paga").reduce((s: number, l: any) => s + l.valor - Math.min(l.pago, l.valor), 0);
      const total = passou ? m.pago : m.total - foiParaASeguinte, renda = passou ? m.renda.entrou : m.renda.esperada;
      const incompleta = passou && (d.inicio_analise === null || rod.mes < d.inicio_analise);
      assert.deepEqual([rod.passou, rod.total, rod.renda, rod.metas, rod.livre, d.dados_ate], [passou, total, renda, m.metas, renda === null || incompleta ? null : renda - total - m.metas, m.dados_ate], rod.mes);
    }
  }
  const linha = (a: number, nome: string) => anos[a].linhas.find((l: any) => l.nome === nome);
  const celulas = (a: number, nome: string) => linha(a, nome).meses.map((c: any[]) => c.map((x) => [x.valor, x.situacao]));
  // o mês que passou soma o que saiu de cada célula: a fatura que foi para a seguinte não entra (está nos 8000 de setembro)
  for (const [i, rod] of anos[ano - 1].meses.entries()) {
    const celulas = anos[ano - 1].linhas.flatMap((l: any) => l.meses[i]);
    assert.equal(rod.total, celulas.reduce((s: number, l: any) => s + (l.situacao === "paga" ? l.valor : Math.min(l.pago, l.valor)), 0), rod.mes);
  }
  const doCartao = anos[ano - 1].linhas.find((l: any) => l.id === `f|${cartao}`).meses.map((c: any[]) => c.map((x) => [x.valor, x.situacao, x.foi_para]));
  assert.deepEqual(doCartao, [[], [], [], [], [], [], [], [[5000, "nao_paga", `${A}-09`]], [[8000, "paga", null]], [], [], []]);
  // cancelada: só nos meses em que cobrou, pelo valor real, e não volta depois
  assert.deepEqual(celulas(ano - 1, clube), [[], ...[2, 3, 4, 5, 6].map(() => [[7000, "paga"]]), [], [], [], [], [], []]);
  assert.deepEqual([linha(ano, clube), linha(ano + 1, clube)], [undefined, undefined]);
  // a que ainda cobra: o ano que vem inteiro previsto, pelo valor da última cobrança
  assert.deepEqual(celulas(ano + 1, revista), Array(12).fill([[2000, "a_pagar"]]));
  // conta à mão: só na vigência
  assert.deepEqual(linha(ano, "Oficina Teste Anual").meses.map((c: any[]) => c.length), [0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0]);
  assert.equal(linha(ano + 1, "Oficina Teste Anual"), undefined);
  // ano sem dado
  const vazio = await doAno(1999);
  assert.deepEqual([vazio.linhas, vazio.meses.map((m: any) => [m.passou, m.total, m.renda, m.metas, m.livre])], [[], Array(12).fill([true, 0, 0, 0, null])]); // antes do início da análise
  assert.deepEqual([(await chamar("GET", "/api/compromissos/ano?ano=31")).status, (await chamar("GET", "/api/compromissos/ano")).d.ano], [400, String(ano)]);
  // até 2100: depois disso a conta dos meses passa de 4 dígitos no ano
  assert.deepEqual(await Promise.all(["/api/compromissos/ano?ano=2100", "/api/compromissos/ano?ano=2101", "/api/compromissos/ano?ano=9999", "/api/compromissos?mes=2100-12", "/api/compromissos?mes=2101-01", "/api/compromissos?mes=9999-11"]
    .map(async (u) => (await chamar("GET", u)).status)), [200, 400, 400, 200, 400, 400]);

  // MCP: em reais, campo a campo, sem id
  const { cliente, usar } = await ligarMcp();
  const mcp = await usar("compromissos_do_ano", { ano: A });
  assert.deepEqual(mcp.compromissos.find((l: any) => l.nome === clube), { tipo: "recorrente", nome: clube, meses: [2, 3, 4, 5, 6].map((m) => ({ mes: `${A}-0${m}`, dia: `${A}-0${m}-10`, valor: 70, situacao: "paga" })) });
  assert.deepEqual(mcp.compromissos.find((l: any) => l.tipo === "fatura" && l.meses.some((x: any) => x.mes === `${A}-08`)).meses[0],
    { mes: `${A}-08`, dia: `${A}-08-15`, valor: 50, situacao: "nao_paga", saldo_foi_para_a_fatura_de: `${A}-09` });
  assert.ok(mcp.compromissos.every((l: any) => Object.keys(l).join() === "tipo,nome,meses"));
  const rod = anos[ano - 1].meses[5];
  assert.deepEqual(mcp.por_mes[5], { mes: `${A}-06`, contas: rod.total / 100, contas_e: "o que saiu", renda: rod.renda / 100, renda_e: "a que entrou", metas: rod.metas / 100, livre: rod.livre === null ? null : rod.livre / 100 });
  assert.equal((await usar("compromissos_do_ano", { ano: String(ano + 1) })).por_mes[0].renda_e, "a esperada");
  await cliente.close();

  db.prepare("DELETE FROM compromissos WHERE id = ?").run(oficina.id);
  db.prepare("DELETE FROM recorrencias WHERE chave = ?").run(chaveDe(clube));
  for (const c of [banco, cartao]) {
    db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(c);
    db.prepare("DELETE FROM faturas WHERE conta_id = ?").run(c);
    db.prepare("DELETE FROM contas WHERE id = ?").run(c);
  }
});

test("conta manual: pagamento vinculado do começa em em diante, lançamentos que somam, marca avulsa, apagar em duas etapas e o MCP", async () => {
  const PAG = (db.prepare("SELECT id FROM categorias WHERE nome = 'Pagamento de fatura'").get() as { id: number }).id;
  const cat = (id: string) => ({ ...db.prepare("SELECT categoria_id AS c, categoria_manual AS m, paga_conta_id AS p FROM lancamentos WHERE id = ?").get(id) }) as { c: number | null; m: number; p: string | null };
  const banco = novaConta("BANK"), conectado = novaConta("CREDIT");
  const pix = "Pix enviado Lojateste Financeira SA";
  const id = () => `m${nLanc}`;
  novoLanc(banco, "2031-01-10", -15000, null, { descricao_original: pix }); const jan = id();
  novoLanc(banco, "2031-03-10", -15000, null, { descricao_original: pix }); const mar = id();
  novoLanc(conectado, "2031-03-11", -15000, null, { descricao_original: pix }); const doCartao = id(); // compra no cartão conectado: não é pagamento
  novoLanc(banco, "2031-03-12", -15000, MERCADO, { descricao_original: pix, categoria_manual: 1 }); const editado = id();
  novoLanc(banco, "2031-03-13", 15000, null, { descricao_original: pix }); const entrada = id();
  novoLanc(banco, "2031-04-08", -9000, null, { descricao_original: "Boleto Outro Nome" }); const boleto = id();
  novoLanc(banco, "2031-04-09", -7000, MERCADO, { descricao_original: "Feira Teste", categoria_manual: 1 }); const feira = id();
  // Pix no crédito pagando a fatura do cartão manual: as três pernas, com o horário
  const t = Date.parse("2031-03-20T12:00:00Z");
  const perna = (s: string, conta: string, ms: number, v: number, original: string) =>
    novoLanc(conta, "2031-03-20", v, null, { id: `pmc${s}`, descricao_original: original, bruto: JSON.stringify({ date: new Date(ms).toISOString() }) });
  perna("e", banco, t, 20000, "Valor adicionado na conta por cartão de crédito | Valor adicionado para PIX no Crédito");
  perna("s", banco, t - 500, -20000, pix);
  perna("c", conectado, t + 3000, -20600, "Pagamento de pix");
  // regra com o mesmo texto: o vínculo vale acima dela
  const regra = (await chamar("POST", "/api/regras", { padrao: "Lojateste", categoria_id: MERCADO })).d.regra.id;
  const gastos = async (mes: string) => (await chamar("GET", `/api/lancamentos/totais?mes=${mes}&pessoa=PF`)).d.gastos;
  const [gMar, conexoes, patrimonio] = [await gastos("2031-03"), (await chamar("GET", "/api/conexoes")).d, (await chamar("GET", "/api/patrimonio")).d];

  // validação
  const criar = (corpo: object) => chamar("POST", "/api/contas/manuais", corpo);
  for (const corpo of [{ nome: "X" }, { tipo: "cartao" }, { nome: "X", tipo: "carteira", dia_vencimento: 5 }, { nome: "X", tipo: "cartao", texto_pagamento: "12 a" }, { nome: "X", tipo: "cartao", dia_fechamento: 32 }])
    assert.equal((await criar(corpo)).status, 400, JSON.stringify(corpo));

  const c = (await criar({ nome: "Lojateste", tipo: "cartao", dia_vencimento: 10, dia_fechamento: 3, comeca_em: "2031-02", texto_pagamento: pix })).d;
  assert.deepEqual([c.item_id, c.tipo, c.subtipo, c.pessoa, c.texto_pagamento, c.saldo_centavos], [null, "CREDIT", "CREDIT_CARD", "PF", normalizarTexto(pix), null]);
  assert.equal((await chamar("PATCH", `/api/contas/manuais/${c.id}`, { tipo: "carteira" })).status, 400);
  assert.equal((await chamar("PATCH", `/api/contas/manuais/${banco}`, { nome: "Y" })).status, 404); // conta do banco não passa pela rota manual
  // antes do começa em continua gasto; saída de cartão e entrada não; a edição à mão fica; a regra perde
  assert.deepEqual([cat(jan).c, cat(mar).c, cat(doCartao).c, cat(editado).c, cat(entrada).c], [MERCADO, PAG, MERCADO, MERCADO, MERCADO]);
  // o Pix no crédito continua resolvido: as pernas da conta são transferência e a cobrança no cartão paga a fatura (não é gasto de novo)
  assert.deepEqual(["pmce", "pmcs", "pmcc"].map((x) => cat(x).c), [TRANSFERENCIA, TRANSFERENCIA, PAG]);
  assert.equal(await gastos("2031-03"), gMar - 15000 - 20600);
  // aparece em Contas, não em Conexões nem no patrimônio
  assert.ok((await chamar("GET", "/api/contas")).d.contas.some((x: any) => x.id === c.id && x.conector === null));
  assert.deepEqual([(await chamar("GET", "/api/conexoes")).d, (await chamar("GET", "/api/patrimonio")).d], [conexoes, patrimonio]);
  // o começa em manda: mais tarde, o pagamento de março volta a ser gasto
  await chamar("PATCH", `/api/contas/manuais/${c.id}`, { comeca_em: "2031-04" });
  assert.equal(cat(mar).c, MERCADO);
  await chamar("PATCH", `/api/contas/manuais/${c.id}`, { comeca_em: "2031-02" });

  // lançamento manual: só em conta manual, data que existe, parcela n de total, fatura só no cartão
  const carteira = (await criar({ nome: "Vale Teste", tipo: "carteira" })).d;
  assert.deepEqual([carteira.tipo, carteira.subtipo, carteira.comeca_em], ["BANK", "CARTEIRA", null]);
  const lancar = (corpo: object) => chamar("POST", "/api/lancamentos/manuais", { conta_id: c.id, data: "2031-03-05", valor: -4000, descricao: "Compra Teste", ...corpo });
  for (const [corpo, status] of [[{ conta_id: banco }, 404], [{ data: "2031-02-30" }, 400], [{ valor: 0 }, 400], [{ parcela: 2 }, 400], [{ parcela: 3, total_parcelas: 2 }, 400], [{ conta_id: carteira.id, fatura: "2031-03" }, 400]] as const)
    assert.equal((await lancar(corpo)).status, status, JSON.stringify(corpo));
  const l = (await lancar({ parcela: 1, total_parcelas: 3 })).d;
  assert.match(l.id, /^manual-/);
  // depois do fechamento (dia 3) é a fatura seguinte; vence dia 10, no mesmo mês do fechamento
  assert.deepEqual([l.fatura_mes, l.manual, l.descricao_original, l.tipo, l.categoria_id, l.parcela, l.total_parcelas], ["2031-04", true, "Compra Teste", "DEBIT", null, 1, 3]);
  assert.equal(await gastos("2031-03"), gMar - 15000 - 20600 + 4000); // soma no mês da compra, pelo mesmo SQL do Resumo
  const editar = (corpo: object) => chamar("PATCH", `/api/lancamentos/manuais/${l.id}`, corpo);
  assert.equal((await editar({ data: "2031-03-02" })).d.fatura_mes, "2031-03"); // até o fechamento, a do mês
  assert.equal((await editar({ fatura: "2031-05" })).d.fatura_mes, "2031-05");
  assert.equal((await editar({ descricao: "Compra Lojateste" })).d.fatura_mes, "2031-05"); // a escolhida fica
  const e = (await editar({ descricao: "Compra Lojateste" })).d;
  assert.deepEqual([e.descricao, e.descricao_original, e.categoria_id], ["Compra Lojateste", "Compra Lojateste", MERCADO]); // a regra pega pela original
  assert.equal((await chamar("PATCH", `/api/lancamentos/manuais/${jan}`, { valor: -1 })).status, 404); // lançamento do banco não se edita por inteiro
  const v = (await chamar("POST", "/api/lancamentos/manuais", { conta_id: carteira.id, data: "2031-03-01", valor: 50000, descricao: "Carga Vale", categoria_id: RENDA })).d;
  assert.deepEqual([v.fatura_mes, v.categoria_id, v.categoria_manual, v.tipo], [null, RENDA, true, "CREDIT"]);

  // marca avulsa: só saída de conta conectada e só para cartão manual; desfazer volta ao automático
  const marcar = (lid: string, p: string | null) => chamar("PATCH", `/api/lancamentos/${lid}`, { paga_conta_id: p });
  assert.deepEqual([(await marcar(doCartao, c.id)).status, (await marcar(boleto, carteira.id)).status, (await marcar(boleto, banco)).status], [400, 400, 400]);
  assert.equal((await chamar("PATCH", `/api/lancamentos/${boleto}`, { paga_conta_id: c.id, categoria_id: MERCADO })).status, 400);
  assert.equal((await marcar(boleto, c.id)).d.categoria, "Pagamento de fatura");
  assert.deepEqual(cat(boleto), { c: PAG, m: 1, p: c.id });
  await chamar("PATCH", `/api/lancamentos/${boleto}`, { categoria_id: MERCADO }); // outra categoria desfaz a marca
  assert.deepEqual(cat(boleto), { c: MERCADO, m: 1, p: null });
  await marcar(boleto, c.id);
  // desfazer a marca não apaga a categoria escolhida à mão de quem não tem marca
  await marcar(feira, null);
  assert.deepEqual(cat(feira), { c: MERCADO, m: 1, p: null });

  // apagar o lançamento: duas etapas, pela descrição e pelo valor
  const apagarL = (q: string) => chamar("DELETE", `/api/lancamentos/manuais/${v.id}${q}`);
  assert.deepEqual([(await apagarL("")).status, (await apagarL("?descricao=Carga%20Vale&valor=5000")).status, (await chamar("DELETE", `/api/lancamentos/manuais/${jan}?descricao=x&valor=1`)).status], [400, 409, 404]);
  assert.equal((await apagarL("?descricao=Carga%20Vale&valor=50000")).status, 200);
  assert.equal(lanc(v.id), undefined);

  // buscar pagamentos: os parecidos primeiro, casa = o texto atual pega; só cartão
  novoLanc(banco, dia(-20), -3000, null, { descricao_original: "Mercado Qualquer" });
  novoLanc(banco, dia(-30), -15000, null, { descricao_original: pix });
  novoLanc(conectado, dia(-10), -15000, null, { descricao_original: pix });
  const cands = (await chamar("GET", `/api/contas/manuais/${c.id}/candidatos`)).d;
  // pelo nome, não pela posição: outros testes gravam no dia 1 do mês, que no começo do mês é mais novo que dia(-20)
  assert.deepEqual([cands[0], cands.find((x: any) => x.descricao === "Mercado Qualquer")].map((x: any) => [x.descricao, x.parecido, x.casa]),
    [[pix, true, true], ["Mercado Qualquer", false, false]]);
  assert.equal((await chamar("GET", `/api/contas/manuais/${carteira.id}/candidatos`)).status, 400);

  // MCP: cria, lança, edita e apaga em duas etapas; marca avulsa por categorizar_lancamento
  const { usar } = await ligarMcp();
  const k = await usar("definir_conta_manual", { nome: "Cartao Mcp", tipo: "cartao", dia_vencimento: 15, dia_fechamento: 8 });
  assert.deepEqual(k, { id: k.id, nome: "Cartao Mcp", tipo: "cartao", pessoa: "PF", dia_vencimento: 15, dia_fechamento: 8, comeca_em: (db.prepare("SELECT strftime('%Y-%m','now','localtime') AS m").get() as { m: string }).m, texto_pagamento: null });
  const lm = await usar("definir_lancamento_manual", { conta_id: k.id, data: "2031-06-09", valor: -12.5, descricao: "Compra Mcp", parcela: 2, total_parcelas: 4 });
  assert.deepEqual([lm.valor, lm.manual, lm.fatura, lm.parcela], [-12.5, true, "2031-07", "2/4"]);
  assert.equal((await usar("definir_lancamento_manual", { id: lm.id, valor: -13 })).valor, -13);
  assert.ok((await usar("contas", {})).contas.some((x: any) => x.id === k.id && x.manual && x.dia_fechamento === 8));
  assert.equal((await usar("candidatos_pagamento_manual", { id: c.id }))[0].casa, true);
  assert.equal((await usar("categorizar_lancamento", { id: boleto, paga_cartao_manual: null })).categoria, null);
  const p1 = await usar("apagar_lancamento_manual", { id: lm.id });
  assert.deepEqual([p1.apagado, p1.vai_apagar.descricao, p1.vai_apagar.valor], [false, "Compra Mcp", -13]);
  assert.ok(lanc(lm.id));
  assert.match((await usar("apagar_lancamento_manual", { id: lm.id, descricao: "Compra Mcp", valor: -12.5 })).erro, /HTTP 409: nada foi apagado/);
  assert.deepEqual(await usar("apagar_lancamento_manual", { id: lm.id, descricao: "Compra Mcp", valor: -13 }), { apagado: true });
  assert.match((await usar("apagar_lancamento_manual", { id: "manual-x" })).erro, /HTTP 404/);
  await usar("definir_lancamento_manual", { conta_id: k.id, data: "2031-06-09", valor: -20, descricao: "Outra Mcp" });
  const p2 = await usar("apagar_conta_manual", { id: k.id });
  assert.deepEqual(p2.vai_apagar, { lancamentos: 1, total: -20 });
  assert.match((await usar("apagar_conta_manual", { id: k.id, lancamentos: 0, total: 0 })).erro, /HTTP 409/);
  assert.deepEqual(await usar("apagar_conta_manual", { id: k.id, lancamentos: 1, total: -20 }), { apagado: true });
  assert.match((await usar("apagar_conta_manual", { id: banco })).erro, /HTTP 404/); // conta do banco não se apaga

  // apagar o cartão: duas etapas; leva os lançamentos dele, a marca avulsa volta ao automático e o pagamento volta a ser gasto
  await marcar(boleto, c.id);
  const previa = (await chamar("GET", `/api/contas/manuais/${c.id}/apagar`)).d;
  assert.deepEqual(previa, { lancamentos: 1, total: -4000 });
  assert.equal((await chamar("DELETE", `/api/contas/manuais/${c.id}?lancamentos=1&total=-1`)).status, 409);
  assert.equal((await chamar("DELETE", `/api/contas/manuais/${c.id}?lancamentos=1&total=-4000`)).status, 200);
  assert.deepEqual([lanc(l.id), cat(boleto), cat(mar).c], [undefined, { c: null, m: 0, p: null }, MERCADO]);
  assert.equal(await gastos("2031-03"), gMar);

  await chamar("DELETE", `/api/regras/${regra}`);
  for (const x of [banco, conectado, carteira.id]) {
    db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(x);
    db.prepare("DELETE FROM contas WHERE id = ?").run(x);
  }
});

test("fatura manual: o resto soma e some ao detalhar, não se edita nem vira recorrente; Contas do mês pela janela; detalhar é tudo ou nada", async () => {
  const banco = novaConta("BANK");
  const pix = "Pix enviado Lojadois Pagamentos";
  const atual = (db.prepare("SELECT strftime('%Y-%m','now','localtime') AS m").get() as { m: string }).m;
  const gastos = async (mes: string) => (await chamar("GET", `/api/lancamentos/totais?mes=${mes}&pessoa=PF`)).d.gastos;
  const gFev = await gastos("2019-02"), gJan = await gastos("2019-01");
  const c = (await chamar("POST", "/api/contas/manuais", { nome: "Lojadois", tipo: "cartao", dia_vencimento: 10, dia_fechamento: 3, comeca_em: "2019-01", texto_pagamento: pix })).d;
  const carteira = (await chamar("POST", "/api/contas/manuais", { nome: "Vale Dois", tipo: "carteira" })).d;
  const fatura = (mes: string, valor: number, conta = c.id) => chamar("PUT", `/api/contas/manuais/${conta}/faturas/${mes}`, { valor });
  const resto = (mes: string) => lanc(`resto-${c.id}-${mes}`);

  // só cartão, e não antes do começa em
  assert.deepEqual([(await fatura("2018-12", 1000)).status, (await fatura("2019-02", 1000, carteira.id)).status, (await fatura("2019-02", -1)).status], [400, 400, 400]);
  assert.deepEqual((await fatura("2019-02", 30000)).d, { mes: "2019-02", valor: 30000, resto: 30000 });
  const r = resto("2019-02") as any, cnc = (db.prepare("SELECT id FROM categorias WHERE nome = 'Cartões não conectados'").get() as { id: number }).id;
  assert.deepEqual([r.data, r.valor_centavos, r.categoria_id, r.categoria_manual, r.fatura_mes], ["2019-02-10", -30000, cnc, 1, "2019-02"]);
  assert.equal(await gastos("2019-02"), gFev + 30000); // soma no dia do vencimento, pelo SQL do Resumo
  // não se edita nem se apaga
  const rid = `resto-${c.id}-2019-02`;
  assert.deepEqual([(await chamar("PATCH", `/api/lancamentos/${rid}`, { ignorado: true })).status, (await chamar("PATCH", `/api/lancamentos/manuais/${rid}`, { valor: -1 })).status,
    (await chamar("DELETE", `/api/lancamentos/manuais/${rid}?descricao=x&valor=1`)).status], [400, 404, 404]);
  assert.ok((await chamar("GET", "/api/lancamentos?mes=2019-02&pessoa=PF")).d.itens.find((l: any) => l.id === rid).resto);
  assert.equal(await chamar("DELETE", `/api/categorias/${cnc}`).then((x) => x.status), 409); // o código acha a categoria pelo nome

  // compra lançada sai do resto (conta na data dela); antes do começa em é recusada; o começa em não passa de fatura que já existe
  const compra = (await chamar("POST", "/api/lancamentos/manuais", { conta_id: c.id, data: "2019-01-20", valor: -10000, descricao: "Compra A" })).d;
  assert.equal(compra.fatura_mes, "2019-02");
  assert.deepEqual([(resto("2019-02") as any).valor_centavos, await gastos("2019-02"), await gastos("2019-01")], [-20000, gFev + 20000, gJan + 10000]);
  assert.equal((await chamar("POST", "/api/lancamentos/manuais", { conta_id: c.id, data: "2018-12-01", valor: -1, descricao: "Velha" })).status, 400);
  assert.equal((await chamar("PATCH", `/api/contas/manuais/${c.id}`, { comeca_em: "2019-03" })).status, 400);
  assert.equal((await chamar("PATCH", `/api/contas/manuais/${c.id}`, { dia_vencimento: null })).status, 400);
  // compra de antes do começa em gravada antes desta trava: o cartão e ela continuam editáveis
  novoLanc(c.id, "2018-11-20", -100, MERCADO, { id: "manual-antiga", descricao_original: "Antiga", fatura_mes: "2018-12" });
  assert.equal((await chamar("PATCH", `/api/contas/manuais/${c.id}`, { nome: "Lojadois" })).status, 200);
  assert.equal((await chamar("PATCH", "/api/lancamentos/manuais/manual-antiga", { descricao: "Antiga Teste" })).status, 200);
  db.prepare("DELETE FROM lancamentos WHERE id = 'manual-antiga'").run();
  // o vencimento muda o dia do resto
  await chamar("PATCH", `/api/contas/manuais/${c.id}`, { dia_vencimento: 12 });
  assert.equal((resto("2019-02") as any).data, "2019-02-12");
  await chamar("PATCH", `/api/contas/manuais/${c.id}`, { dia_vencimento: 10 });

  // detalhar: sem valor, soma que passa e compra repetida recusam tudo
  const detalhar = (mes: string, compras: object[]) => chamar("POST", `/api/contas/manuais/${c.id}/faturas/${mes}/compras`, { compras });
  const qtd = () => (db.prepare("SELECT COUNT(*) AS n FROM lancamentos WHERE conta_id = ?").get(c.id) as { n: number }).n, antes = qtd();
  assert.equal((await detalhar("2019-09", [{ data: "2019-08-20", descricao: "X", valor: -1 }])).status, 400);
  assert.equal((await detalhar("2019-02", [{ data: "2019-02-30", descricao: "Data Errada", valor: -1 }])).status, 400);
  assert.equal((await detalhar("2019-02", [{ data: "2019-01-25", descricao: "Compra B", valor: -15000 }, { data: "2019-01-26", descricao: "Compra C", valor: -6000 }])).status, 409);
  assert.equal(qtd(), antes);
  const ok = await detalhar("2019-02", [{ data: "2019-01-25", descricao: "Compra B", valor: -15000 }, { data: "2019-01-26", descricao: "Compra C", valor: -5000, parcela: 1, total_parcelas: 2 }]);
  assert.deepEqual(ok.d, { mes: "2019-02", valor: 30000, resto: 0, gravadas: 2 });
  assert.equal(resto("2019-02"), undefined); // detalhou tudo: some
  assert.match((await detalhar("2019-02", [{ data: "2019-01-25", descricao: "Compra B", valor: -15000 }])).d.erro, /já está nesta fatura/);
  assert.equal(await gastos("2019-02") + await gastos("2019-01"), gFev + gJan + 30000); // o total só mudou de lugar

  // o resto de todo mês não vira recorrente
  for (const m of ["2019-03", "2019-04", "2019-05", "2019-06"]) await fatura(m, 5000);
  // nos meses de agora (o que parou de cobrar há mais de 45 dias já não aparece)
  for (const n of [-3, -2, -1, 0]) await fatura(somarMes(atual, n), 5000);
  assert.ok(!(await chamar("GET", "/api/recorrentes?pessoa=PF")).d.some((x: any) => /detalhado/.test(x.descricao)));

  // Contas do mês: pago pelo vínculo e pela marca, dentro da janela (do fechamento ao da seguinte); sem pagamento, atrasada
  novoLanc(banco, "2019-02-09", -30000, null, { descricao_original: pix });
  novoLanc(banco, "2019-03-08", -5000, null, { descricao_original: "Boleto Qualquer" }); const boleto = `m${nLanc}`;
  novoLanc(banco, "2019-04-02", -5000, null, { descricao_original: pix }); // antes do fechamento de abril: é da fatura de março
  transacao(reaplicarRegras);
  await chamar("PATCH", `/api/lancamentos/${boleto}`, { paga_conta_id: c.id });
  const outro = (await chamar("POST", "/api/contas/manuais", { nome: "Outro Cartao", tipo: "cartao", dia_vencimento: 10, dia_fechamento: 3, comeca_em: "2019-01", texto_pagamento: "Lojadois" })).d;
  await fatura("2019-02", 1000, outro.id);
  const linha = async (mes: string, conta = c.id) => (await chamar("GET", `/api/compromissos?mes=${mes}`)).d.linhas.find((l: any) => l.conta_id === conta);
  assert.deepEqual([(await linha("2019-02", outro.id)).pago, (await linha("2019-02", outro.id)).situacao], [0, "atrasada"]); // um pagamento paga uma fatura só
  const fev = await linha("2019-02");
  assert.deepEqual([fev.manual, fev.valor, fev.pago, fev.situacao, fev.dia, fev.fechamento, fev.comprometido, fev.parcelas.length, fev.outras], [true, 30000, 30000, "paga", "2019-02-10", "2019-02-03", 30000, 1, { valor: 25000, qtd: 2 }]);
  assert.deepEqual([(await linha("2019-03")).pago, (await linha("2019-03")).situacao], [10000, "paga"]);
  assert.deepEqual([(await linha("2019-04")).pago, (await linha("2019-04")).situacao], [0, "atrasada"]);
  const ago = await linha("2019-08"); // mês que passou sem valor nem pagamento: a linha fica vazia, para digitar o valor
  assert.deepEqual([ago.valor, ago.estimada, ago.sem_fatura], [0, false, true]);
  assert.equal(await linha("2018-12"), undefined); // antes do começa em não há fatura
  // sem valor, do mês atual em diante: estimada pela média das 3 últimas, só para ver
  const futura = await linha(somarMes(atual, 1));
  assert.deepEqual([futura.estimada, futura.valor, futura.sem_fatura], [true, 5000, true]);
  assert.ok((await chamar("GET", "/api/compromissos/ano?ano=2019")).d.linhas.some((l: any) => l.id === `f|${c.id}`));

  // MCP
  const { usar } = await ligarMcp();
  assert.deepEqual(await usar("definir_fatura_manual", { id: c.id, mes: "2019-07", valor: 100 }), { mes: "2019-07", valor: 100, nao_detalhado: 100 });
  assert.deepEqual(await usar("detalhar_fatura", { id: c.id, mes: "2019-07", compras: [{ data: "2019-06-20", descricao: "Compra Mcp", valor: -40 }] }),
    { gravadas: 1, mes: "2019-07", valor_da_fatura: 100, nao_detalhado: 60 });
  assert.match((await usar("detalhar_fatura", { id: c.id, mes: "2019-07", compras: [{ data: "2019-06-21", descricao: "Outra", valor: -70 }] })).erro, /HTTP 409/);
  const jul = await linha("2019-07");
  assert.deepEqual([jul.valor, jul.comprometido, jul.outras], [10000, 4000, { valor: 4000, qtd: 1 }]); // o resto não entra como compra
  const r7 = (await usar("lancamentos", { mes: "2019-07" })).itens.find((l: any) => l.descricao === "Fatura (não detalhado)");
  assert.deepEqual([r7.resto_da_fatura, r7.manual], [true, undefined]);
  assert.equal((await usar("compromissos_do_mes", { mes: "2019-02" })).compromissos.find((l: any) => l.nome === "Lojadois").cartao_manual, true);
  assert.deepEqual(await usar("definir_fatura_manual", { id: c.id, mes: "2019-07", valor: 0 }), { mes: "2019-07", valor: null, nao_detalhado: 0 });

  // apagar o cartão leva os valores e os restos
  const vo = (await chamar("GET", `/api/contas/manuais/${outro.id}/apagar`)).d;
  await chamar("DELETE", `/api/contas/manuais/${outro.id}?lancamentos=${vo.lancamentos}&total=${vo.total}`);
  const v = (await chamar("GET", `/api/contas/manuais/${c.id}/apagar`)).d;
  assert.equal((await chamar("DELETE", `/api/contas/manuais/${c.id}?lancamentos=${v.lancamentos}&total=${v.total}`)).status, 200);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM faturas_manuais").get() as { n: number }).n, 0);
  assert.equal(await gastos("2019-02"), gFev + 30000); // o Pix volta a ser gasto: sem o cartão não há vínculo
  for (const x of [banco, carteira.id]) {
    db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(x);
    db.prepare("DELETE FROM contas WHERE id = ?").run(x);
  }
});

test("dinheiro digitado no jeito brasileiro vira centavos", () => {
  for (const [texto, centavos] of [
    ["1.234,56", 123456], ["R$ 1.234,56", 123456], ["1234", 123400], ["1.234", 123400], ["12,5", 1250], ["12.50", 1250],
    ["0,1", 10], ["", 0], ["-50", -5000], ["abc", null], ["1,2,3", null],
  ] as const)
    assert.equal(lerDinheiro(texto), centavos, texto);
});

// ---------------- compras a caminho ----------------

/** Fotos do limite em dias seguidos, a partir de 2031-05-01 (em reais). */
const fotos = (...saldos: number[]) => saldos.map((s, i) => ({ data: maisDias("2031-05-01", i), saldo: s * 100 }));
const maio = (d: number) => `2031-05-${String(d).padStart(2, "0")}`;
const chegou = (d: number, valor: number, parcelas = 1) => ({ data: maio(d), valor: valor * 100, parcelas });
type Args = Parameters<typeof aumentosACaminho>;
const caminho = (leituras: Args[0], chegadas: Args[1] = [], respostas: Args[2] = [], hoje = leituras.at(-1)?.data ?? maio(1)) =>
  aumentosACaminho(leituras, chegadas, respostas, hoje).map((a) => [a.dia.slice(5), a.valor / 100, a.soma / 100]);

test("compras a caminho: conta os aumentos lidos depois da última compra que chegou, sem a que já chegou", () => {
  const f = fotos(1000, 1100, 1100, 1150);
  assert.deepEqual(caminho(f), [["05-01", 100, 100], ["05-03", 50, 50]]); // conta na véspera; o nível antigo (1000) fica fora
  assert.deepEqual(caminho(f, [chegou(1, 30)]), [["05-01", 70, 70], ["05-03", 50, 50]]); // a do dia 1 pode estar na leitura do dia 2
  assert.deepEqual(caminho(f, [chegou(1, 100), chegou(3, 50)]), []);
  assert.deepEqual(caminho(f, [chegou(1, 60), chegou(2, 40)]), [["05-03", 10, 10]]); // não dá para saber em que leitura a do dia 2 entrou: a menos
  assert.deepEqual(caminho(f, [chegou(1, 400)]), [["05-03", 50, 50]]); // a sobra do desconto não passa para outro dia
  assert.deepEqual(caminho(f, [{ data: "2031-04-10", valor: 9000, parcelas: 1 }]), [["05-01", 100, 100], ["05-03", 50, 50]]); // compra velha
  assert.deepEqual([caminho([]), caminho(fotos(1000)), caminho(fotos(1000, 1000, 1000)), caminho(fotos(1000, 1000.9))], [[], [], [], []]); // sem mudança, ou só arredondamento
  assert.deepEqual(caminho(fotos(1000, 1000, 1000, 1080), [chegou(1, 80)]), []); // leitura repetida (banco parado)
  assert.deepEqual(caminho(fotos(1000, 1080, 1080, 1100), [chegou(1, 70), chegou(3, 20)]), []); // a sobra do dia encerrado não é compra
  assert.deepEqual(caminho(fotos(1000, 1100, 1100, 1100), [chegou(3, 100)]), []); // recriada com data posterior
  assert.deepEqual(caminho(fotos(1000, 1300, 1350), [chegou(3, 50)]), []); // dia fora de ordem: a menos, até ele chegar
  assert.deepEqual(caminho(fotos(1000, 1005, 1105), [chegou(1, 100)]), [["05-02", 100, 100]]); // limite 2 dias atrasado: conta de novo até vir outra compra
  assert.deepEqual(caminho([{ data: "2031-05-31", saldo: 0 }, { data: "2031-06-01", saldo: 7000 }]), [["05-31", 70, 70]]); // virada: o aumento do dia 1º é do mês que fechou
  assert.equal(caminho(f, [], [], maio(11)).length, 2);
  assert.deepEqual(caminho(f, [], [], maio(12)), [["05-03", 50, 50]]); // passou do prazo: volta para o aviso
});

test("compras a caminho: os casos das revisões; pagamento e estorno só diminuem, e a compra que chegou não fica", () => {
  // A1 e R1: queda ainda por vir, já passada, antes das fotos, fatura maior, dois créditos. O crédito nem entra na conta
  assert.deepEqual(caminho(fotos(1000, 1050)), [["05-01", 50, 50]]);
  assert.deepEqual(caminho(fotos(1000, 1050, 750)), [["05-01", 50, 50]]);
  for (const f of [fotos(1000, 700, 700, 750), fotos(1500, 500, 500, 550, 550)]) assert.deepEqual(caminho(f), [["05-03", 50, 50]]);
  assert.deepEqual(caminho(fotos(700, 750)), [["05-01", 50, 50]]);
  assert.deepEqual(caminho(fotos(3000, 2500, 2500)), []);
  // B1 e pagamento junto de compras: a queda vale zero, e a compra só aparece quando chegar
  assert.deepEqual(caminho(fotos(1000, 1000, 550)), []);
  assert.deepEqual(caminho(fotos(1000, 1100, 400, 450)), [["05-01", 100, 100], ["05-03", 50, 50]]);
  assert.deepEqual(caminho(fotos(1000, 1100, 1070)), [["05-01", 100, 100]]); // estorno
  // N1: centavos da divisão, estorno na mesma leitura, e a resposta "à vista"
  assert.deepEqual(caminho(fotos(1000, 1500), [chegou(1, 501.12, 12)]), []);
  assert.deepEqual(caminho(fotos(1000, 1270), [chegou(1, 300, 3)]), []);
  // o relatório dá 0 aqui, mas só se uma compra do dia 1 levar duas leituras para subir o limite. Como ela leva até a seguinte, os 100 são outra
  assert.deepEqual(caminho(fotos(1000, 1110, 1510), [chegou(1, 60), chegou(1, 50), chegou(1, 100), chegou(2, 300, 3)]), [["05-02", 100, 100]]);
  assert.deepEqual(caminho(fotos(1000, 1110, 1510), [chegou(1, 60), chegou(1, 50), chegou(2, 100), chegou(2, 300, 3)]), []); // a mesma, feita no dia 2
  assert.deepEqual(caminho(fotos(1000, 1800), [chegou(1, 801.12, 12)], [{ data: maio(2), aumento: 80000, parceladas: [] }]), []);
  // N2: valor lançado diferente do reservado, e estorno no mesmo dia
  assert.deepEqual(caminho(fotos(1000, 1180, 1380), [chegou(2, 183), chegou(3, 200)]), []);
  assert.deepEqual(caminho(fotos(1000, 1168, 1368), [chegou(2, 180), chegou(3, 130), chegou(3, 70)]), []);
  // B3: o limite não mostrou o total da parcelada. Ela esconde as do mesmo dia (a menos), mas não as de depois
  assert.deepEqual(caminho(fotos(1000, 1300), [chegou(1, 900, 9)]), []);
  assert.deepEqual(caminho(fotos(1000, 1100, 1300, 1340), [chegou(2, 900, 9)]), [["05-03", 40, 40]]);
});

test("compras a caminho: a parcelada ocupa o limite inteira; o aumento grande espera a resposta", () => {
  const f = fotos(1000, 1900, 1920);
  const [grande] = aumentosACaminho(f, [], [], maio(3));
  assert.deepEqual([grande.espera, grande.soma, grande.valor, grande.data, grande.resposta], [true, 0, 90000, maio(2), null]);
  assert.deepEqual(caminho(fotos(1000, 1500)), [["05-01", 500, 500]]); // até R$ 500 soma direto
  const em = (...ps: [valor: number, parcelas: number][]) => ps.map(([valor, parcelas]) => ({ valor: valor * 100, parcelas }));
  const resposta = (parceladas: ReturnType<typeof em> | null, aumento = 900) => [{ data: maio(2), aumento: aumento * 100, parceladas }];
  const respostas = [em(), em([100, 9]), em([100, 6]), null]; // à vista; 9x; 6x e o resto à vista; não é compra
  assert.deepEqual(respostas.map((r) => caminho(f, [], resposta(r))[0][2]), [900, 100, 400, 0]);
  // o aumento mudou no mesmo dia: a lista não o descreve mais, pergunta de novo; o "não é compra" fica (R2)
  assert.equal(aumentosACaminho(f, [], resposta(em([100, 8]), 800), maio(3))[0].espera, true);
  assert.deepEqual(caminho(f, [], resposta(null, 800))[0], ["05-01", 900, 0]);
  // chegou a 1/9 de R$ 100: não sobra nada, com qualquer resposta ou sem nenhuma
  for (const r of [...respostas.map((x) => resposta(x)), []]) assert.deepEqual(caminho(f, [chegou(1, 900, 9)], r), [["05-02", 20, 20]]);
  assert.deepEqual(caminho(fotos(1000, 1900), [chegou(1, 30)], resposta(em([290, 3]))), [["05-01", 870, 290]]); // chegou só a à vista
});

test("compras a caminho: várias compras num aumento só; cada uma que chega tira só a dela, e o dia seguinte encerra", () => {
  // a mesma forma do caso real: duas parceladas e quatro pequenas, da noite da véspera e do dia da leitura
  const f = fotos(1000, 2260), r = [{ data: maio(2), aumento: 126000, parceladas: [{ valor: 30000, parcelas: 2 }, { valor: 5000, parcelas: 12 }] }];
  const compras = [chegou(1, 600, 2), chegou(1, 600, 12), chegou(1, 20), chegou(1, 10), chegou(1, 15), chegou(1, 15)], mes = [300, 50, 20, 10, 15, 15];
  assert.deepEqual(caminho(f), [["05-01", 1260, 0]]);
  for (let quais = 0; quais < 64; quais++) {
    const veio = (_: unknown, i: number) => (quais >> i) & 1;
    assert.equal(caminho(f, compras.filter(veio), r)[0]?.[2] ?? 0, mes.reduce((t, v, i) => t + (veio(0, i) ? 0 : v), 0), String(quais));
  }
  assert.deepEqual(caminho(f, [chegou(1, 15), chegou(1, 15)], r), [["05-01", 1230, 380]]); // o dia da véspera chegou; as parceladas são do dia da leitura
  assert.deepEqual(caminho(f, [chegou(1, 15), chegou(1, 15), chegou(2, 600, 2), chegou(2, 600, 12), chegou(2, 20), chegou(2, 10)], r), []);
  // duas iguais: cada chegada tira uma; e os centavos da divisão ficam na 1ª
  const iguais = [{ data: maio(2), aumento: 80000, parceladas: [{ valor: 10000, parcelas: 4 }, { valor: 10000, parcelas: 4 }] }];
  assert.deepEqual([0, 1, 2].map((n) => caminho(fotos(1000, 1800), Array(n).fill(chegou(1, 400.08, 4)), iguais)[0]?.[2] ?? 0), [200, 100, 0]);
});

test("compras a caminho: em sequências sorteadas, nunca passa do que está no limite e ainda não chegou", () => {
  let semente = 20311;
  const sorteio = (de: number, ate: number) => { // semente fixa (LCG)
    semente = (semente * 1103515245 + 12345) % 2147483648;
    return de + Math.floor((semente / 2147483648) * (ate - de + 1));
  };
  let viu = 0;
  for (let n = 0; n < 3000; n++) {
    const foraDeOrdem = n % 3 === 0, mudou = Array<number>(15).fill(0), compras: (Args[1][number] & { total: number; leitura: number; chega: number })[] = [];
    let chega = 0;
    for (let d = 1; d <= 14; d++) {
      chega = foraDeOrdem ? d + sorteio(0, 6) : Math.max(chega, d + sorteio(0, 6)); // o dia inteiro junto
      const quantas = sorteio(0, 4), corte = sorteio(0, quantas); // as primeiras do dia entram na leitura dele; as outras, na seguinte
      for (let i = 0; i < quantas; i++) {
        const parcelas = sorteio(1, 8) === 1 ? sorteio(2, 12) : 1, total = sorteio(300, 60000), leitura = i < corte ? d : d + 1;
        const primeira = total - Math.floor(total / parcelas) * (parcelas - 1); // leva os centavos da divisão
        compras.push({ data: maio(d), valor: primeira * parcelas, parcelas, total, leitura, chega });
        if (leitura <= 14) mudou[leitura] += total;
      }
      if (sorteio(1, 8) === 1) mudou[d] -= sorteio(500, 200000); // pagamento ou estorno
    }
    let nivel = 500000;
    const leituras = mudou.slice(1).map((m, i) => ({ data: maio(i + 1), saldo: Math.round((nivel += m) / 100) * 100 })); // o banco arredonda para o real
    for (let d = 2; d <= 14; d++) {
      const falta = compras.filter((c) => c.leitura > 1 && c.leitura <= d && c.chega > d).reduce((s, c) => s + c.total, 0);
      const aumentos = aumentosACaminho(leituras.slice(0, d), compras.filter((c) => c.chega <= d), [], maio(d)), valor = aumentos.reduce((s, a) => s + a.valor, 0);
      assert.ok(valor <= falta + 100 * aumentos.length, `sequência ${n}, dia ${d}: ${valor} > ${falta}`);
      if (valor) viu++;
    }
  }
  assert.ok(viu > 5000);
});

test("compras a caminho no app: mesmo total no Resumo, alarme, Orçamento, Análises e MCP; resposta, saldo velho, erro e outros bancos", async () => {
  const hoje = (await chamar("GET", "/api/ritmo")).d.hoje as string, ITEM_A = "a0a0a0a0-0000-4000-8000-000000000001";
  const doDia = (n: number) => maisDias(hoje, n);
  const pegar = async (url: string) => (await chamar("GET", url)).d;
  const conexao = (campos: Record<string, string | null>) =>
    db.prepare(`UPDATE conexoes SET ${Object.keys(campos).map((k) => `${k} = ?`).join(", ")} WHERE item_id = ?`).run(...Object.values(campos), ITEM_A);
  const EM_ORDEM = { status: "UPDATED", status_execucao: "SUCCESS", erro: null, atualizado_pluggy: `${hoje}T12:00:00.000Z`, banco: "380" };
  db.prepare("INSERT INTO conexoes (item_id, conector) VALUES (?, 'x')").run(ITEM_A);
  db.prepare("INSERT INTO sincronizacoes (item_id, inicio, fim) VALUES (?, '2020-01-01', '2020-01-01')").run(ITEM_A);
  conexao(EM_ORDEM);
  const cartao = novaConta("CREDIT", { item: ITEM_A, saldo: 200000 });
  db.prepare("UPDATE contas SET apelido = 'Cartão A', atualizado_em = datetime('now','localtime') WHERE id = ?").run(cartao);
  const foto = (n: number, saldo: number) => db.prepare("INSERT OR REPLACE INTO saldos_diarios (data, origem, ref_id, saldo_centavos) VALUES (?, 'conta', ?, ?)").run(doDia(n), cartao, saldo);
  foto(-1, 100000);
  foto(0, 100000);
  const dia1 = doDia(-1), mes = dia1.slice(0, 7), atual = hoje.slice(0, 7);
  const ver = async () => {
    const [resumo, ritmo, orc, an, contas] = await Promise.all([pegar(`/api/resumo?mes=${mes}`), pegar(`/api/ritmo?mes=${mes}`), pegar(`/api/orcamento?mes=${mes}`), pegar(`/api/analises?mes=${mes}`), pegar("/api/contas")]);
    assert.deepEqual([ritmo.gasto, orc.gasto, an.dia_a_dia.ja_lancado], [resumo.saidas, resumo.saidas, resumo.saidas]);
    assert.deepEqual(ritmo.a_caminho, resumo.a_caminho);
    if (ritmo.dia_a_dia) assert.equal(ritmo.dia_a_dia.fixas - ritmo.por_dia.recorrentes + ritmo.dia_a_dia.gasto, ritmo.gasto);
    return { resumo, ritmo, orc, an, falta: contas.contas.find((c: any) => c.id === cartao).faltas.nao_apareceu as number | null };
  };
  const zero = await ver(), linhas = (db.prepare("SELECT COUNT(*) AS n FROM lancamentos").get() as { n: number }).n;
  const patrimonioAntes = await pegar("/api/patrimonio?pessoa=PF");
  assert.deepEqual([zero.resumo.a_caminho, zero.falta], [{ total: 0, cartoes: [] }, 200000]); // resíduo antigo: só no aviso

  // R$ 120 de compras de ontem: um valor só, no mês da véspera, uma vez na projeção e fora do aviso
  foto(0, 112000);
  const com = await ver();
  assert.deepEqual([com.resumo.saidas - zero.resumo.saidas, com.orc.a_caminho, com.falta], [12000, 12000, 188000]);
  assert.deepEqual(com.resumo.a_caminho.cartoes.map((c: any) => [c.nome, c.aumentos[0].dia]), [["Cartão A", dia1]]);
  assert.deepEqual(com.resumo.porCategoria, zero.resumo.porCategoria);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM lancamentos").get() as { n: number }).n, linhas);
  assert.deepEqual(await pegar("/api/patrimonio?pessoa=PF"), patrimonioAntes);
  if (zero.ritmo.projecao) assert.deepEqual([com.ritmo.projecao.min, com.ritmo.projecao.max].map((v, i) => v - [zero.ritmo.projecao.min, zero.ritmo.projecao.max][i]), [12000, 12000]);
  if (mes !== atual) assert.equal((await pegar(`/api/resumo?mes=${atual}`)).a_caminho.total, 0); // virada: fica no mês que fechou

  // aumento grande: fora até responder; a resposta troca e se desfaz
  foto(0, 190000);
  const responder = (compra: unknown, parceladas: unknown[] = [], data = hoje, conta_id = cartao) => chamar("PUT", "/api/a-caminho", { conta_id, data, compra, parceladas });
  const x9 = { valor: 10000, parcelas: 9 }, x6 = { valor: 10000, parcelas: 6 };
  const somado = async () => (await ver()).resumo.saidas - zero.resumo.saidas;
  assert.equal(await somado(), 0);
  assert.equal((await ver()).falta, 110000); // o que espera resposta também não se repete no aviso
  for (const [compra, parceladas, total] of [[true, [], 90000], [true, [x9], 10000], [true, [x6], 40000], [false, [], 0], [null, [], 0]] as const) {
    const { status, d } = await responder(compra, [...parceladas]);
    assert.deepEqual([status, d.soma, await somado()], [200, total, total]);
  }
  assert.deepEqual([(await responder(true, [], doDia(-1))).status, (await responder(true, [], hoje, CARTAO)).status], [404, 404]);
  for (const ruim of [[true, [{ valor: 100, parcelas: 49 }]], [true, [{ valor: 100, parcelas: 1 }]], [true, [{ valor: -100, parcelas: 2 }]], [true, [x9, x6]], [false, [x9]], [9, []]] as const)
    assert.equal((await responder(ruim[0], [...ruim[1]])).status, 400, JSON.stringify(ruim));
  const { cliente, usar } = await ligarMcp();
  const pelo = async () => [(await usar("ritmo_do_mes", { mes })).compras_a_caminho, (await usar("resumo", { meses: [mes] }))[0].compras_a_caminho];
  assert.deepEqual((await pelo()).map((x) => [x[0].total, x[0].aumentos[0].espera_resposta]), [[0, true], [0, true]]);
  const peloMcp = (parceladas: unknown[]) => usar("responder_compra_a_caminho", { conta_id: cartao, data: hoje, parceladas });
  await responder(false); // "não é compra" é do Paulo: o MCP não responde por cima, nem diz isso, nem desfaz
  assert.ok((await peloMcp([])).erro);
  assert.equal((await chamar("PUT", "/api/a-caminho", { conta_id: cartao, data: hoje, compra: null, pelo_mcp: true })).status, 409);
  assert.equal(await somado(), 0);
  foto(0, 195000); // o limite mudou no mesmo dia: a decisão dele fica
  assert.deepEqual([await somado(), !!(await peloMcp([])).erro], [0, true]);
  foto(0, 190000);
  await responder(null);
  assert.deepEqual(await peloMcp([{ valor_da_parcela: 100, parcelas: 9 }]), { respondido: true, aumento: 900, no_gasto: 100 });
  const dita = { parceladas: [{ valor_da_parcela: 100, parcelas: 9 }], resto: "à vista" };
  assert.deepEqual((await pelo()).map((x) => [x[0].total, x[0].aumentos[0].resposta]), [[100, dita], [100, dita]]);
  assert.match((await usar("estado")).convencoes, /JÁ ESTÁ no gasto/);

  // a 1/9 chegou: só ela conta
  novoLanc(cartao, dia1, -10000, MERCADO, { id: "caminho1", parcela: 1, total_parcelas: 9 });
  const depois = await ver();
  assert.deepEqual([depois.resumo.saidas - zero.resumo.saidas, depois.resumo.a_caminho.total], [10000, 0]);
  db.exec("DELETE FROM lancamentos WHERE id = 'caminho1'; DELETE FROM respostas_aumento");

  // pagamento junto de compra: a queda vale zero, e o crédito que chega não muda nada
  foto(0, 55000);
  assert.equal((await ver()).resumo.a_caminho.total, 0);
  novoLanc(cartao, dia1, 50000, 20, { id: "pagou" });
  assert.equal((await ver()).resumo.a_caminho.total, 0);
  foto(0, 112000); // e não vira compra num aumento
  assert.equal((await ver()).resumo.a_caminho.total, 12000);
  db.exec("DELETE FROM lancamentos WHERE id = 'pagou'");

  // a assinatura do cartão que já está no limite não é prevista de novo
  for (const n of [-91, -61, -31]) novoLanc(cartao, doDia(n), -4000, MERCADO, { id: `assina${n}`, descricao: "ASSINATURA FICTICIA", descricao_original: "ASSINATURA FICTICIA" });
  const previstas = async () => { const r = await pegar("/api/ritmo"); return r.dia_a_dia.fixas as number; };
  foto(0, 100000);
  const semAssinatura = await previstas();
  foto(0, 104000);
  assert.equal(await previstas(), semAssinatura - 4000);
  foto(0, 112000); // outra compra, de outro valor: a assinatura continua prevista
  assert.equal(await previstas(), semAssinatura);
  db.exec("DELETE FROM lancamentos WHERE id LIKE 'assina%'");

  // este banco manda a hora de Brasília marcada como UTC; os outros, UTC de verdade
  const dia01 = `${atual}-01`, mais = (n: number) => { const d = new Date(`${dia01}T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
  novoLanc(cartao, dia01, -1000, MERCADO, { id: "hora", parcela: 2, total_parcelas: 3, bruto: JSON.stringify({ creditCardMetadata: { purchaseDate: `${dia01}T01:30:00.000Z` } }) });
  const hora = async () => [(await pegar(`/api/lancamentos?conta_id=${cartao}&mes=${atual}`)).itens.find((l: any) => l.id === "hora").compra_em, parcelasQueVem(hoje).find((p) => p.conta_id === cartao)?.mes];
  assert.deepEqual(await hora(), [`${dia01} 01:30`, mais(2)]);
  conexao({ ...EM_ORDEM, banco: "260" });
  assert.deepEqual(await hora(), [`${maisDias(dia01, -1)} 22:30`, mais(1)]);
  conexao(EM_ORDEM);
  db.exec("DELETE FROM lancamentos WHERE id = 'hora'");

  // não dá para saber: nada soma, e a resposta é nula, não zero
  foto(0, 112000);
  for (const ruim of [{ erro: "falhou" }, { status: "OUTDATED" }, { status_execucao: "PARTIAL_SUCCESS" }, { atualizado_pluggy: `${doDia(-4)}T12:00:00.000Z` }, { atualizado_pluggy: null }]) {
    conexao({ ...EM_ORDEM, ...ruim });
    assert.deepEqual([(await ver()).resumo.a_caminho.total, (await pegar(`/api/resumo?mes=${atual}`)).a_caminho.cartoes[0].aumentos], [0, null], JSON.stringify(ruim));
  }
  assert.equal((await usar("ritmo_do_mes")).compras_a_caminho[0].total, null);
  await cliente.close();
  conexao(EM_ORDEM);
  db.prepare("INSERT INTO sincronizacoes (item_id, inicio, fim) VALUES (?, '2099-01-01', '2099-01-01')").run(ITEM_A); // o saldo não veio na última
  assert.equal((await pegar(`/api/resumo?mes=${atual}`)).a_caminho.cartoes[0].aumentos, null);
  db.prepare("DELETE FROM sincronizacoes WHERE item_id = ? AND inicio > '2098'").run(ITEM_A);
  assert.equal((await ver()).resumo.a_caminho.total, 12000);

  // outro banco, banco desconhecido, conta oculta ou PJ: nada muda
  for (const b of ["260", "104", null]) {
    conexao({ ...EM_ORDEM, banco: b });
    assert.deepEqual([(await ver()).resumo.a_caminho.cartoes, (await ver()).falta], [[], 200000], String(b));
  }
  conexao(EM_ORDEM);
  db.prepare("UPDATE contas SET oculta = 1 WHERE id = ?").run(cartao);
  assert.deepEqual((await ver()).resumo.a_caminho.cartoes, []);
  db.prepare("UPDATE contas SET oculta = 0, pessoa = 'PJ' WHERE id = ?").run(cartao);
  assert.deepEqual([(await ver()).resumo.a_caminho.cartoes, (await pegar(`/api/resumo?mes=${mes}&pessoa=PJ`)).a_caminho.total], [[], 12000]);
  db.prepare("DELETE FROM contas WHERE id = ?").run(cartao);
  db.prepare("DELETE FROM saldos_diarios WHERE ref_id = ?").run(cartao);
  db.prepare("DELETE FROM sincronizacoes WHERE item_id = ?").run(ITEM_A);
  db.prepare("DELETE FROM conexoes WHERE item_id = ?").run(ITEM_A);
});

test("parcela futura com a data da compra: vai para o mês dela só no banco com a peça, pela fatura prevista ou pelo número, respeitando o fim do mês", () => {
  const p = (parcela: number, extra: object = {}) =>
    ({ conta_id: "c", parcela, total_parcelas: 12, valor_centavos: parcela === 1 ? -1004 : -1000, status: "PENDING", dia: "2031-01-31", compra: "2031-01-31", fatura: null, ...extra });
  const com = (x: ReturnType<typeof p>, ...outras: ReturnType<typeof p>[]) => dataDaParcela("380")!(x, [x, ...outras]);
  assert.deepEqual([dataDaParcela("260"), dataDaParcela(null)], [undefined, undefined]);
  assert.deepEqual([com(p(1)), com(p(2)), com(p(4)), com(p(12))], ["2031-01-31", "2031-02-28", "2031-04-30", "2031-12-31"]);
  // a fatura prevista manda, contada da 1ª; com a 1ª já confirmada o campo dela não serve de base
  assert.equal(com(p(2, { fatura: "2031-04" }), p(1, { fatura: "2031-02" })), "2031-03-31");
  assert.equal(com(p(2, { fatura: "2031-03" }), p(1, { fatura: "2031-01", status: "POSTED" })), "2031-02-28");
  // que já veio com a data dela: fica; sem o dia da compra, só com a 1ª no mesmo dia
  assert.equal(com(p(2, { dia: "2031-03-05" })), "2031-03-05");
  assert.deepEqual([com(p(2, { compra: null })), com(p(2, { compra: null }), p(1))], ["2031-01-31", "2031-02-28"]);
  // confirmada: a menos de 15 dias da compra não é a data dela; a 1ª, a que caiu mesmo e a de compra antiga ficam
  const caiu = (parcela: number, dia: string, compra = "2031-01-31") => com(p(parcela, { status: "POSTED", dia, compra }));
  assert.deepEqual([caiu(2, "2031-01-31"), caiu(2, "2031-02-02"), caiu(3, "2031-02-14")], ["2031-02-28", "2031-02-28", "2031-03-31"]);
  assert.deepEqual([caiu(1, "2031-01-31"), caiu(2, "2031-02-15"), caiu(2, "2031-03-04")], ["2031-01-31", "2031-02-15", "2031-03-04"]);
  assert.deepEqual([caiu(2, "2026-11-30", "2026-11-30"), caiu(2, "2026-12-01", "2026-12-01")], ["2026-11-30", "2027-01-01"]);
});

test("parcelas que chegam todas juntas: uma por mês, com a categoria da 1ª; a confirmada com outro id, data e descrição não conta em dobro", async () => {
  const antes = db.prepare("SELECT banco FROM conexoes WHERE item_id = ?").get(ITEM) as { banco: string | null };
  const contasAntes = contasFalsas;
  contasFalsas = [{ id: CARTAO, type: "CREDIT", name: "Cartão" }];
  db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(CARTAO);
  db.prepare("UPDATE conexoes SET banco = '380' WHERE item_id = ?").run(ITEM);
  const compra = (nome: string, d: number, total: number, valor: number) => Array.from({ length: total }, (_, i) => {
    const primeira = i === 0, hora = primeira ? "14:20:31.001Z" : "19:00:00.001Z";
    return tx(`${nome}-${i + 1}`, d, {
      date: `${dia(d)}T${hora}`, status: "PENDING", amount: valor + (primeira ? 0.01 : 0), category: primeira ? "Pharmacy" : "Electronics",
      description: primeira ? `${nome} PARC01/${total}` : nome,
      creditCardMetadata: { installmentNumber: i + 1, totalInstallments: total, purchaseDate: `${dia(d)}T${hora}`, billForecastDate: somarMes(dia(d).slice(0, 7), i + 1), ...(primeira && { payeeMCC: 5912 }) },
    });
  });
  const mesDe = (d: number, k: number) => diaEm(somarMes(dia(d).slice(0, 7), k), dia(d));
  const datas = (nome: string) => (db.prepare("SELECT data FROM lancamentos WHERE id LIKE ? ORDER BY parcela").all(`${nome}-%`) as { data: string }[]).map((l) => l.data);
  const porMes = () => Object.fromEntries((db.prepare("SELECT substr(data, 1, 7) AS mes, COUNT(*) AS n FROM lancamentos WHERE conta_id = ? AND parcela IS NOT NULL AND status IS NOT 'REMOVIDO' GROUP BY 1").all(CARTAO) as { mes: string; n: number }[]).map((l) => [l.mes, l.n]));
  const doze = compra("loja doze", -40, 12, 100), duas = compra("loja duas", -40, 2, 50);
  paginas = [[...doze, ...duas]];
  await sync();
  assert.deepEqual(datas("loja doze"), Array.from({ length: 12 }, (_, k) => mesDe(-40, k)));
  assert.deepEqual(datas("loja duas"), [mesDe(-40, 0), mesDe(-40, 1)]);
  assert.deepEqual(Object.values(porMes()), [2, 2, ...Array(10).fill(1)]);
  assert.equal(parcelasQueVem(dia(0)).filter((p) => p.conta_id === CARTAO).length, 0); // o banco já mandou todas: nada a prever

  // categoria: a da 1ª, a editada nela, e a regra do usuário acima; nada vira edição manual
  const categorias = (nome: string) => [...new Set((db.prepare("SELECT categoria_id FROM lancamentos WHERE id LIKE ? AND parcela > 1").all(`${nome}-%`) as { categoria_id: number }[]).map((l) => l.categoria_id))];
  assert.ok(lanc("loja doze-1").categoria_id);
  assert.deepEqual(categorias("loja doze"), [lanc("loja doze-1").categoria_id]);
  db.prepare("UPDATE lancamentos SET categoria_id = 3, categoria_manual = 1 WHERE id = 'loja doze-1'").run();
  const regra = Number(db.prepare("INSERT INTO regras (padrao, categoria_id) VALUES ('loja duas', 4)").run().lastInsertRowid);
  transacao(reaplicarRegras);
  assert.deepEqual([categorias("loja doze"), categorias("loja duas"), lanc("loja doze-2").categoria_manual], [[3], [4], 0]);
  db.prepare("DELETE FROM regras WHERE id = ?").run(regra);

  // a 2ª cai: outro id, outra data e outra descrição. O que foi editado nela passa para a nova
  db.prepare("UPDATE lancamentos SET notas = 'minha', categoria_id = 5, categoria_manual = 1 WHERE id = 'loja doze-2'").run();
  const caiu = (nome: string, k: number, d: number, valor: number, total: number, compraEm: number) => tx(`${nome}-caiu`, d, {
    amount: valor, description: `${nome} PARC0${k}/${total}`, category: "Pharmacy", creditCardMetadata: { installmentNumber: k, totalInstallments: total, purchaseDate: `${dia(compraEm)}T19:00:00.001Z` },
  });
  const comA2 = [...doze.filter((_, i) => i !== 1), caiu("loja doze", 2, -4, 100, 12, -40), ...duas];
  paginas = [comA2];
  await sync();
  assert.deepEqual([lanc("loja doze-2"), lanc("loja doze-caiu").data, lanc("loja doze-caiu").notas, lanc("loja doze-caiu").categoria_id], [undefined, dia(-4), "minha", 5]);
  assert.equal(datas("loja doze").length, 12);

  // buscar só os últimos dias não faz as futuras parecerem sumidas: a busca recua até a compra
  urls = [];
  const [r] = await sincronizar(ITEM, dia(-10));
  assert.equal(r.erro, undefined);
  assert.equal(new URL(urls[0], "http://x").searchParams.get("dateFrom")!.slice(0, 10), dia(-41));

  // compra antiga (fora dos 60 dias da conferência): a prevista ainda sai quando a confirmada chega
  const antiga = compra("loja velha", -100, 6, 70);
  paginas = [[...comA2, ...antiga]];
  await sync();
  paginas = [[...comA2, ...antiga.filter((_, i) => i !== 3), caiu("loja velha", 4, -9, 70, 6, -100)]];
  await sync();
  assert.deepEqual([lanc("loja velha-4"), datas("loja velha").length], [undefined, 6]);

  // base gravada antes da correção: a subida conserta sozinha, sem tocar no que foi editado
  const certas = datas("loja doze");
  db.prepare("UPDATE lancamentos SET data = substr(json_extract(bruto, '$.date'), 1, 10) WHERE conta_id = ?").run(CARTAO);
  assert.notDeepEqual(datas("loja doze"), certas);
  transacao(datarParcelas);
  assert.deepEqual([datas("loja doze"), lanc("loja doze-caiu").notas], [certas, "minha"]);

  db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(CARTAO);
  db.prepare("UPDATE conexoes SET banco = ? WHERE item_id = ?").run(antes.banco, ITEM);
  contasFalsas = contasAntes;
  paginas = [[]];
});

test("parcela confirmada com a data da compra: 12x mês a mês, sempre uma por mês, com a edição; no fim, a compra para de puxar a busca", async (t) => {
  const antes = db.prepare("SELECT banco FROM conexoes WHERE item_id = ?").get(ITEM) as { banco: string | null };
  const contasAntes = contasFalsas;
  contasFalsas = [{ id: CARTAO, type: "CREDIT", name: "Cartão" }];
  db.prepare("UPDATE conexoes SET banco = '380' WHERE item_id = ?").run(ITEM);
  t.mock.timers.enable({ apis: ["Date"] });
  const COMPRA = "2026-12-10", meses = Array.from({ length: 12 }, (_, k) => somarMes("2026-12", k));
  const linhas = () => db.prepare("SELECT id, data, status, notas FROM lancamentos WHERE conta_id = ? AND parcela IS NOT NULL ORDER BY parcela").all(CARTAO) as { id: string; data: string; status: string; notas: string | null }[];
  const buscouDesde = () => new URL(urls.at(-1)!, "http://x").searchParams.get("dateFrom")!.slice(0, 10);

  for (const { idNovo, depois, primeiraJa } of [
    { idNovo: true, depois: 0, primeiraJa: true },
    { idNovo: true, depois: 2, primeiraJa: false },
    { idNovo: false, depois: 0, primeiraJa: false },
    { idNovo: false, depois: 2, primeiraJa: true },
  ]) {
    const caso = JSON.stringify({ idNovo, depois, primeiraJa });
    db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(CARTAO);
    /** A lista do banco com as parcelas até `ate` confirmadas. */
    const doBanco = (ate: number) => [tx("anterior", 0, { date: "2026-11-20T03:00:00.000Z" }), ...Array.from({ length: 12 }, (_, i) => {
      const n = i + 1, caiu = n <= ate, hora = n === 1 ? "14:20:31.001Z" : "19:00:00.001Z";
      return tx(caiu && idNovo ? `p${n}-caiu` : `p${n}`, 0, {
        date: caiu && n > 1 ? `${maisDias(COMPRA, depois)}T03:00:00.000Z` : `${COMPRA}T${hora}`, status: caiu ? "POSTED" : "PENDING", amount: 100 + (n === 1 ? 0.04 : 0),
        description: caiu || n === 1 ? `loja PARC${String(n).padStart(2, "0")}/12` : "loja",
        creditCardMetadata: { installmentNumber: n, totalInstallments: 12, purchaseDate: `${COMPRA}T${hora}`, billForecastDate: caiu ? "2026-12" : somarMes("2026-12", n) },
      });
    })];
    t.mock.timers.setTime(Date.parse("2026-12-12T15:00:00Z"));
    paginas = [doBanco(primeiraJa ? 1 : 0)];
    await sync();
    db.prepare("UPDATE lancamentos SET notas = 'da ' || parcela WHERE conta_id = ? AND parcela IN (2, 7)").run(CARTAO);
    for (const [k, mes] of meses.entries()) {
      t.mock.timers.setTime(Date.parse(`${mes}-15T15:00:00Z`));
      paginas = [doBanco(k + 1)];
      await sync();
      await sync(); // de novo, sem novidade: nada muda
      assert.deepEqual(linhas().map((l) => l.data), meses.map((m) => `${m}-10`), `${caso} em ${mes}`);
      assert.equal(linhas().filter((l) => l.status === "POSTED").length, k + 1, caso);
      assert.deepEqual(linhas().flatMap((l) => l.notas ?? []), ["da 2", "da 7"], caso);
    }
    // todas confirmadas e a compra há mais de um ano: a última ainda está na conferência, então a busca tem de alcançá-la
    t.mock.timers.setTime(Date.parse("2027-12-20T15:00:00Z"));
    await sync();
    assert.equal(buscouDesde(), maisDias(COMPRA, depois - 1), caso); // a véspera da data que o banco deu a ela

    // passados os 60 dias da última, a busca volta ao ano de sempre; a Pluggy não manda mais a compra e nada some
    t.mock.timers.setTime(Date.parse("2028-01-20T15:00:00Z"));
    paginas = [[tx("nova", 0, { date: "2027-02-01T03:00:00.000Z" })]];
    await sync();
    assert.equal(buscouDesde(), "2027-01-20", caso);
    assert.deepEqual(linhas().map((l) => l.data), meses.map((m) => `${m}-10`), caso);
  }

  db.prepare("DELETE FROM lancamentos WHERE conta_id = ?").run(CARTAO);
  db.prepare("UPDATE conexoes SET banco = ? WHERE item_id = ?").run(antes.banco, ITEM);
  contasFalsas = contasAntes;
  paginas = [[]];
});
