import fs from "node:fs";
import Fastify, { type FastifyReply } from "fastify";
import fastifyStatic from "@fastify/static";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { criarServidor } from "./mcp.js";
import { z, ZodError } from "zod";
import { candidatosPara, casar, donosDoMes, compromissosDoAno, compromissosDoMes, lerCadastros, lerCartoesManuais, pagaCartaoNaProjecao, parcelasManuaisPF, vale, MINIMO_LETRAS_DO_TEXTO, normalizarTexto } from "./compromissos.js";
import { agora, copiaDoDia, db, migrar, simplificar, transacao } from "./db.js";
import { env } from "./env.js";
import { aceitaAntecipado, compraEm } from "./adaptadores.js";
import { conciliar, DIAS_ATRASADO, jaLancadas, juntar, LIVRE, separar, type Compra } from "./antecipados.js";
import { comprasACaminhoDosCartoes, maisDias, RUIDO, totalDasParceladas } from "./a-caminho.js";
import { faltasDosCartoes } from "./faltas.js";
import { GRUPOS } from "./grupos.js";
import { tipoDeLoja } from "./mcc.js";
import { lerMetas, listarMetas, mesmaPosicao, metasDoMes } from "./metas.js";
import { INVESTIMENTOS, patrimonio, posicoes, registrarSaldos } from "./patrimonio.js";
import { ErroPluggy, pluggy } from "./pluggy.js";
import { chaveDe, deveCobrar, nomeDe } from "./recorrentes.js";
import { diasDoMes, faltaParaMetas, fechadosAntes, mediana, MESES_ACUMULADO, nivelDo, projetarMes, somarMes } from "./ritmo.js";
import { datarParcelas, salvarConexao, sincronizar, sincronizarAtualizados } from "./sync.js";
import {
  aCaminhoDoMes, BASE_RESUMO, DATA_GASTO, diasComDado, ENTRADA, ESTORNO, fimDoMes, GASTO, gastosPorCategoria, historicoPF, LANCAMENTOS, listarRecorrentes, naoApareceuPF,
  NO_RESUMO, normalPorCategoria, periodo, previstasPF, reguaDoMes, SOMA, somar, totaisDoMes, ultimoDiaComDado,
} from "./totais.js";
import { carregarRegras, limparCacheCategorias, NOMES_FIXOS, previaDaRegra, PRIORIDADE_PADRAO, reaplicarRegras, regraIgual } from "./categorizar.js";
import type {
  Analises, AntecipadosAbertos, AntecipadosLancados, ApagarContaManual, AumentoDoLimite, Bem, FaturaManual, CandidatosAPagamento, CandidatosDoCartao, Categoria, CategoriaComUsos, CompromissoCadastrado, CompromissoFatura, Compromissos, CompromissosDoAno, Conexao, Conta, ContaLinha, Contas, Grupo, Investimento, Lancamento, LancamentoEditado, ListaLancamentos, Meta,
  MetaLinha, Metas, Ok, Orcamento, Patrimonio, PreviaRegra, Recorrente, Regra, RegraCriada, RegraLinha, ResultadoSync, Resumo, Ritmo, Sincronizacao,
  TotaisLancamentos,
} from "./tipos.js";

migrar();
copiaDoDia();
setInterval(copiaDoDia, 3_600_000).unref();
transacao(datarParcelas); // peça nova no adaptador vale também para as parcelas que já estão na base
transacao(reaplicarRegras); // mudança no mapa de categorias passa a valer também para o que já está na base

export const app = Fastify({ logger: { level: "info", transport: undefined } });

// Só aceita escrita vinda do próprio PC (front em dev na 5173 ou servido pela própria API).
// ".localhost" é reservado: ninguém registra esse domínio, então não abre brecha para DNS rebinding.
const NOMES = ["localhost", "127.0.0.1", "meu-financeiro.localhost"];
const ORIGENS = new Set(
  [5173, env.porta].flatMap((p) => NOMES.map((n) => new URL(`http://${n}:${p}`).origin)), // .origin tira o ":80", como o navegador
);
const HOSTS = new Set([...ORIGENS].map((o) => new URL(o).host));
// Túnel (ORIGEM_EXTERNA no .env): só a origem, depois de montar HOSTS. O login da Cloudflare Access é a tranca.
if (env.origemExterna) ORIGENS.add(env.origemExterna);
app.addHook("onRequest", async (req, reply) => {
  // Host de fora = DNS rebinding: um site qualquer apontando o próprio domínio para 127.0.0.1 leria os dados via GET
  if (!HOSTS.has(req.headers.host ?? "")) return reply.code(403).send({ erro: "host não permitido" });
  const origem = req.headers.origin;
  if (req.method !== "GET" && req.method !== "HEAD" && origem && !ORIGENS.has(origem)) {
    return reply.code(403).send({ erro: "origem não permitida" });
  }
});

// Versão dos dados: muda a cada gravação e a cada sincronização. O aparelho só baixa a cópia de novo (web: guardarTudo,
// para ver com o PC desligado) quando ela muda. Reiniciar a API = versão nova (pode ter build novo).
const inicio = Date.now().toString(36);
let gravacoes = 0;
app.addHook("onResponse", async (req, reply) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.url.startsWith("/api/") && reply.statusCode < 400) gravacoes++;
});
app.get("/api/versao", async () => ({ versao: `${inicio}-${gravacoes}` }));

app.setErrorHandler((err: Error, _req, reply) => {
  if (err instanceof ZodError) return reply.code(400).send({ erro: "dados inválidos", detalhes: err.issues });
  if (err instanceof ErroPluggy) return reply.code(502).send({ erro: err.message });
  const errcode = (err as { errcode?: number }).errcode; // node:sqlite
  if (errcode === 2067) return reply.code(409).send({ erro: "já existe um registro com esse nome ou texto" }); // UNIQUE
  if (errcode === 787) return reply.code(400).send({ erro: "categoria ou conta não encontrada" }); // FOREIGN KEY
  const status = (err as { statusCode?: number }).statusCode ?? 500;
  if (status >= 500) app.log.error(err);
  return reply.code(status).send({ erro: err.message });
});

const uuid = z.string().uuid();
const pessoaPFPJ = z.enum(["PF", "PJ"]);
const mesRe = /^\d{4}-(0[1-9]|1[0-2])$/;
const dataRe = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/** AAAA-MM-DD que existe no calendário: 30 de fevereiro ficaria fora de todo mês. */
const dataValida = z.string().regex(dataRe).refine((d) => new Date(`${d}T12:00:00Z`).toISOString().startsWith(d), "data que não existe");
const diaDeHoje = () => (db.prepare("SELECT date('now','localtime') AS hoje").get() as { hoje: string }).hoje;

const conflito = (mensagem: string) => Object.assign(new Error(mensagem), { statusCode: 409 });
const erro400 = (mensagem: string) => Object.assign(new Error(mensagem), { statusCode: 400 });
function ouNaoEncontrado<T>(registro: T | undefined, oQue: string): T {
  if (registro === undefined) throw Object.assign(new Error(`${oQue}: não encontrado(a)`), { statusCode: 404 });
  return registro;
}

// ---------------- Pluggy / conexões ----------------

app.post("/api/pluggy/connect-token", async (req): Promise<{ accessToken: string }> => {
  const { itemId } = z.object({ itemId: uuid.optional() }).parse(req.body ?? {});
  return { accessToken: await pluggy.connectToken("paulo", itemId) };
});

app.get("/api/conexoes", async (): Promise<Conexao[]> =>
  db.prepare(
    `SELECT c.*, (SELECT COUNT(*) FROM contas WHERE item_id = c.item_id) AS contas,
       (SELECT group_concat(COALESCE(apelido, nome), ' · ') FROM contas WHERE item_id = c.item_id) AS nomes_contas
     FROM conexoes c ORDER BY c.criado_em`,
  ).all() as unknown as Conexao[],
);

/** Recebe o itemId do onSuccess do widget, confirma na Pluggy, grava e já sincroniza. */
app.post("/api/conexoes", async (req): Promise<ResultadoSync> => {
  const { itemId } = z.object({ itemId: uuid }).parse(req.body);
  salvarConexao(await pluggy.item(itemId));
  const [resultado] = await sincronizar(itemId);
  return resultado;
});

app.post("/api/sync", async (req): Promise<Sincronizacao> => {
  const { itemId, desde } = z
    .object({ itemId: uuid.optional(), desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() })
    .parse(req.body ?? {});
  return { resultados: await sincronizar(itemId, desde) };
});

app.get("/api/sync/historico", async () =>
  db.prepare("SELECT * FROM sincronizacoes ORDER BY id DESC LIMIT 30").all(),
);

// ---------------- contas ----------------

app.get("/api/contas", async (): Promise<Contas> => {
  const faltas = faltasDosCartoes(diaDeHoje());
  return {
    contas: (db.prepare(
      `SELECT ct.*, cx.conector, cx.imagem_url, cx.ultimo_sync, cx.banco,
         CASE WHEN ct.item_id IS NULL AND ct.tipo <> 'CREDIT'
           THEN (SELECT COALESCE(SUM(l.valor_centavos), 0) FROM lancamentos l WHERE l.conta_id = ct.id AND ${SOMA}) END AS saldo_lancado_centavos
       FROM contas ct LEFT JOIN conexoes cx ON cx.item_id = ct.item_id
       ORDER BY ct.pessoa, ct.tipo, COALESCE(ct.apelido, ct.nome)`,
    ).all() as unknown as (Omit<Conta, "faltas" | "aceita_antecipado"> & { banco: string | null })[])
      .map(({ banco, ...c }) => ({ ...c, aceita_antecipado: c.tipo === "CREDIT" && aceitaAntecipado(banco), faltas: faltas.get(c.id) ?? null })),
    investimentos: db.prepare(
      `SELECT i.*, cx.conector FROM (${INVESTIMENTOS}) i JOIN conexoes cx ON cx.item_id = i.item_id ORDER BY i.nome`,
    ).all() as unknown as Investimento[],
  };
});

app.patch("/api/contas/:id", async (req): Promise<ContaLinha> => {
  const { id } = z.object({ id: uuid }).parse(req.params);
  const d = z
    .object({ apelido: z.string().max(60).nullable().optional(), pessoa: z.enum(["PF", "PJ"]).optional(), oculta: z.boolean().optional(), usa_reservas: z.boolean().optional() })
    .parse(req.body);
  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  if (d.apelido !== undefined) (sets.push("apelido = ?"), vals.push(d.apelido?.trim() || null));
  if (d.pessoa) (sets.push("pessoa = ?"), vals.push(d.pessoa));
  if (d.oculta !== undefined) (sets.push("oculta = ?"), vals.push(d.oculta ? 1 : 0));
  if (d.usa_reservas !== undefined) (sets.push("usa_reservas = ?"), vals.push(d.usa_reservas ? 1 : 0));
  if (sets.length)
    transacao(() => {
      db.prepare(`UPDATE contas SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
      if (d.pessoa || d.oculta !== undefined) reaplicarRegras(); // o Pix no crédito só vale com o cartão visível e da mesma pessoa
    });
  if (d.usa_reservas !== undefined) registrarSaldos();
  return ouNaoEncontrado(db.prepare("SELECT * FROM contas WHERE id = ?").get(id) as unknown as ContaLinha | undefined, "conta");
});

// ---------------- contas manuais (lote 8): cartão ou carteira fora do Open Finance ----------------
// rotas à parte, que só acham conta com item_id nulo: o ON DELETE CASCADE de uma conta do banco apagaria o histórico dela

const contaManualOu404 = (id: string) =>
  ouNaoEncontrado(db.prepare("SELECT * FROM contas WHERE id = ? AND item_id IS NULL").get(id) as unknown as ContaLinha | undefined, "conta manual");
const idDaConta = (params: unknown) => z.object({ id: uuid }).parse(params).id;

const camposContaManual = z.object({
  nome: z.string().trim().min(1).max(60),
  tipo: z.enum(["cartao", "carteira"]),
  pessoa: pessoaPFPJ,
  dia_vencimento: z.number().int().min(1).max(31).nullable(),
  dia_fechamento: z.number().int().min(1).max(31).nullable(),
  comeca_em: z.string().regex(mesRe),
  texto_pagamento: z.string().max(100).nullable(), // gravado normalizado, como o texto das contas à mão
}).partial();

/** O texto e o "começa em" mudam a categoria dos pagamentos: reaplica na mesma transação. */
function gravarContaManual(atual: ContaLinha | undefined, d: z.infer<typeof camposContaManual>): ContaLinha {
  const cartao = atual ? atual.tipo === "CREDIT" : d.tipo === "cartao";
  if (atual && d.tipo !== undefined && (d.tipo === "cartao") !== cartao) throw erro400("cartão ou carteira não muda depois de criada");
  if (!cartao && [d.dia_vencimento, d.dia_fechamento, d.comeca_em, d.texto_pagamento].some((v) => v != null))
    throw erro400("vencimento, fechamento, começa em e pagamento são só de cartão");
  const nome = d.nome ?? atual?.nome;
  if (!nome || (!atual && !d.tipo)) throw erro400("faltam nome e tipo (cartão ou carteira)");
  const texto = d.texto_pagamento === undefined ? (atual?.texto_pagamento ?? null) : d.texto_pagamento?.trim() ? normalizarTexto(d.texto_pagamento) : null;
  if (texto !== null && texto.length < MINIMO_LETRAS_DO_TEXTO)
    throw erro400(`o texto do pagamento precisa de pelo menos ${MINIMO_LETRAS_DO_TEXTO} letras (números, símbolos e acentos não contam)`);
  const vals = [
    nome,
    d.pessoa ?? atual?.pessoa ?? "PF",
    d.dia_vencimento !== undefined ? d.dia_vencimento : (atual?.dia_vencimento ?? null),
    d.dia_fechamento !== undefined ? d.dia_fechamento : (atual?.dia_fechamento ?? null),
    cartao ? (d.comeca_em ?? atual?.comeca_em ?? diaDeHoje().slice(0, 7)) : null,
    texto,
  ];
  return transacao(() => {
    const id = atual?.id ?? crypto.randomUUID();
    if (atual && cartao) {
      const temFatura = db.prepare("SELECT 1 FROM faturas_manuais WHERE conta_id = ?").get(id);
      if (vals[2] === null && temFatura) throw erro400("o cartão tem valor de fatura: o dia do vencimento não pode ficar vazio");
      const antes = d.comeca_em !== undefined && d.comeca_em > atual.comeca_em! && db.prepare(
        `SELECT 1 FROM faturas_manuais WHERE conta_id = ? AND mes < ?
         UNION ALL SELECT 1 FROM lancamentos WHERE conta_id = ? AND fatura_mes < ? AND id NOT LIKE 'resto-%'`,
      ).get(id, vals[4], id, vals[4]);
      if (antes) throw erro400("há fatura com valor ou compra antes desse mês: antes do \"começa em\" o pagamento conta como gasto e ela contaria duas vezes");
    }
    if (atual)
      db.prepare("UPDATE contas SET nome = ?, pessoa = ?, dia_vencimento = ?, dia_fechamento = ?, comeca_em = ?, texto_pagamento = ? WHERE id = ?").run(...vals, id);
    else
      db.prepare(
        `INSERT INTO contas (tipo, subtipo, nome, pessoa, dia_vencimento, dia_fechamento, comeca_em, texto_pagamento, id, item_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(cartao ? "CREDIT" : "BANK", cartao ? "CREDIT_CARD" : "CARTEIRA", ...vals, id);
    if (cartao) refazerRestos(id);
    reaplicarRegras();
    return contaManualOu404(id);
  });
}

app.post("/api/contas/manuais", async (req): Promise<ContaLinha> => gravarContaManual(undefined, camposContaManual.parse(req.body)));
app.patch("/api/contas/manuais/:id", async (req): Promise<ContaLinha> =>
  gravarContaManual(contaManualOu404(idDaConta(req.params)), camposContaManual.parse(req.body)));

const oQueApagar = (id: string) =>
  db.prepare("SELECT COUNT(*) AS lancamentos, COALESCE(SUM(valor_centavos), 0) AS total FROM lancamentos WHERE conta_id = ?").get(id) as unknown as ApagarContaManual;
/** Primeira etapa do apagar: o que vai sumir. A segunda (DELETE) só apaga repetindo estes números. */
app.get("/api/contas/manuais/:id/apagar", async (req): Promise<ApagarContaManual> => oQueApagar(contaManualOu404(idDaConta(req.params)).id));
/** Leva os lançamentos e as regras só dela (cascata). Os pagamentos marcados à mão para ela voltam ao automático. */
app.delete("/api/contas/manuais/:id", async (req): Promise<Ok> => {
  const { id } = contaManualOu404(idDaConta(req.params));
  const pedido = z.object({ lancamentos: z.coerce.number().int(), total: z.coerce.number().int() }).parse(req.query);
  return transacao(() => {
    const agora = oQueApagar(id);
    if (agora.lancamentos !== pedido.lancamentos || agora.total !== pedido.total)
      throw conflito(`nada foi apagado: a conta tem ${agora.lancamentos} lançamento(s) somando ${agora.total} centavos, não ${pedido.lancamentos} e ${pedido.total}`);
    db.prepare("UPDATE lancamentos SET paga_conta_id = NULL, categoria_id = NULL, categoria_manual = 0, regra_id = NULL WHERE paga_conta_id = ?").run(id);
    db.prepare("DELETE FROM contas WHERE id = ? AND item_id IS NULL").run(id);
    reaplicarRegras();
    return { ok: true };
  });
});

/**
 * "Buscar pagamentos": saídas dos últimos 3 meses de conta conectada que não é cartão, da mesma pessoa. As que têm uma palavra do nome do
 * cartão vêm primeiro; o resto serve para escolher quando a loja cobra com outro nome. Pagamento de fatura entra: o vinculado já é um.
 */
app.get("/api/contas/manuais/:id/candidatos", async (req): Promise<CandidatosDoCartao> => {
  const k = contaManualOu404(idDaConta(req.params));
  if (k.tipo !== "CREDIT") throw erro400("só cartão tem pagamento vinculado");
  const hoje = diaDeHoje();
  const linhas = db.prepare(
    `SELECT l.id, l.data, -l.valor_centavos AS valor, COALESCE(l.descricao, l.descricao_original, '') AS descricao, l.descricao_original,
            COALESCE(ct.apelido, ct.nome) AS conta
     ${LANCAMENTOS} WHERE l.data BETWEEN date(?, '-92 days') AND ? AND ct.pessoa = ? AND ct.oculta = 0 AND ct.item_id IS NOT NULL
       AND ct.tipo IS NOT 'CREDIT' AND l.valor_centavos < 0 AND ${SOMA}
     ORDER BY l.data DESC, l.id`,
  ).all(hoje, hoje, k.pessoa) as unknown as (Omit<CandidatosDoCartao[number], "nome" | "parecido" | "casa"> & { descricao_original: string | null })[];
  const palavras = chaveDe(k.nome ?? "").split(" ").filter((p) => p.length >= MINIMO_LETRAS_DO_TEXTO);
  return linhas
    .map(({ descricao_original, ...c }) => {
      const nome = normalizarTexto(descricao_original ?? "");
      return { ...c, nome, parecido: palavras.some((p) => nome.includes(p)), casa: !!k.texto_pagamento && nome.includes(k.texto_pagamento) };
    })
    .sort((a, b) => Number(b.parecido) - Number(a.parecido)); // estável: em cada grupo, do mais novo ao mais antigo
});

// ---------------- fatura do cartão manual (lote 8, fatia 2): valor por mês e o resto não detalhado ----------------

const RESTO = "Fatura (não detalhado)";
/**
 * O resto é um lançamento mantido pelo app (id fixo por cartão e fatura), para Resumo, Orçamento, Lançamentos e Análises o lerem sem SQL novo:
 * valor da fatura − o que já foi lançado nela, nunca negativo, no dia do vencimento, em "Cartões não conectados". Zero = some.
 * Chamado na mesma transação de toda gravação que mexe na fatura. Devolve o resto em centavos (positivo).
 */
function refazerResto(contaId: string, mes: string) {
  const id = `resto-${contaId}-${mes}`;
  const { dia } = db.prepare("SELECT dia_vencimento AS dia FROM contas WHERE id = ?").get(contaId) as { dia: number | null };
  const { valor } = (db.prepare("SELECT valor_centavos AS valor FROM faturas_manuais WHERE conta_id = ? AND mes = ?").get(contaId, mes) as { valor: number } | undefined) ?? { valor: 0 };
  const { lancado } = db.prepare(
    "SELECT COALESCE(SUM(valor_centavos), 0) AS lancado FROM lancamentos WHERE conta_id = ? AND fatura_mes = ? AND id <> ? AND status IS NOT 'REMOVIDO'",
  ).get(contaId, mes, id) as { lancado: number };
  const resto = Math.max(0, valor + lancado); // compra é negativa; estorno abate
  if (!resto || dia === null) {
    db.prepare("DELETE FROM lancamentos WHERE id = ?").run(id);
    return 0;
  }
  const data = `${mes}-${String(Math.min(dia, diasDoMes(mes))).padStart(2, "0")}`;
  db.prepare(
    `INSERT INTO lancamentos (id, conta_id, data, descricao_original, descricao, valor_centavos, tipo, status, categoria_id, categoria_manual, fatura_mes)
     VALUES (?, ?, ?, ?, ?, ?, 'DEBIT', 'POSTED', (SELECT id FROM categorias WHERE nome = 'Cartões não conectados'), 1, ?)
     ON CONFLICT(id) DO UPDATE SET data = excluded.data, valor_centavos = excluded.valor_centavos, categoria_id = excluded.categoria_id,
       atualizado_em = datetime('now','localtime')`,
  ).run(id, contaId, data, RESTO, RESTO, -resto, mes);
  return resto;
}
/** Todas as faturas do cartão com valor ou com resto (o dia do vencimento mudou, ou o valor sumiu). */
function refazerRestos(contaId: string) {
  const meses = db.prepare(
    "SELECT mes FROM faturas_manuais WHERE conta_id = ? UNION SELECT fatura_mes FROM lancamentos WHERE conta_id = ? AND id LIKE 'resto-%'",
  ).all(contaId, contaId) as { mes: string }[];
  for (const { mes } of meses) refazerResto(contaId, mes);
}

/** O cartão manual que aceita fatura nesse mês: tem vencimento e o mês não é de antes do "começa em" (o pagamento ainda é gasto ali). */
function cartaoParaFatura(params: unknown) {
  const { id, mes } = z.object({ id: uuid, mes: z.string().regex(mesRe) }).parse(params);
  const k = contaManualOu404(id);
  if (k.tipo !== "CREDIT") throw erro400("só cartão tem fatura");
  if (k.dia_vencimento === null) throw erro400("defina antes o dia do vencimento do cartão");
  if (mes < k.comeca_em!) throw erro400(`a fatura de ${mes} é de antes do "começa em" (${k.comeca_em}): nesses meses o pagamento conta como gasto, e ela contaria duas vezes`);
  return { k, mes };
}

/** Valor da fatura do cartão manual num mês de vencimento; 0 tira o valor (e o resto). */
app.put("/api/contas/manuais/:id/faturas/:mes", async (req): Promise<FaturaManual> => {
  const { k, mes } = cartaoParaFatura(req.params);
  const { valor } = z.object({ valor: z.number().int().min(0).max(1e11) }).parse(req.body);
  return transacao(() => {
    if (valor) db.prepare("INSERT INTO faturas_manuais (conta_id, mes, valor_centavos) VALUES (?,?,?) ON CONFLICT (conta_id, mes) DO UPDATE SET valor_centavos = excluded.valor_centavos").run(k.id, mes, valor);
    else db.prepare("DELETE FROM faturas_manuais WHERE conta_id = ? AND mes = ?").run(k.id, mes);
    return { mes, valor: valor || null, resto: refazerResto(k.id, mes) };
  });
});

/**
 * Detalhar a fatura numa chamada só (o MCP, a partir da fatura detalhada): tudo ou nada. Recusa sem o valor da fatura, compra igual a outra
 * da mesma fatura (data + descrição + valor + parcela: repetir a chamada não duplica) e soma que passa do valor (compra repetida ou fatura
 * errada). Devolve o resto.
 */
const compraDetalhada = z.object({
  data: dataValida,
  descricao: z.string().trim().min(1).max(200),
  valor: z.number().int().min(-1e11).max(1e11).refine((v) => v !== 0, "valor zero"),
  categoria_id: z.number().int().nullable().optional(),
  parcela: z.number().int().min(1).max(600).nullable().optional(),
  total_parcelas: z.number().int().min(1).max(600).nullable().optional(),
});
app.post("/api/contas/manuais/:id/faturas/:mes/compras", async (req): Promise<FaturaManual & { gravadas: number }> => {
  const { k, mes } = cartaoParaFatura(req.params);
  const { compras } = z.object({ compras: z.array(compraDetalhada).min(1).max(300) }).parse(req.body);
  return transacao(() => {
    const fatura = db.prepare("SELECT valor_centavos AS valor FROM faturas_manuais WHERE conta_id = ? AND mes = ?").get(k.id, mes) as { valor: number } | undefined;
    if (!fatura) throw erro400("defina antes o valor da fatura: sem ele não dá para conferir a soma");
    const igual = db.prepare(
      "SELECT 1 FROM lancamentos WHERE conta_id = ? AND fatura_mes = ? AND data = ? AND descricao_original = ? AND valor_centavos = ? AND parcela IS ?",
    );
    for (const c of compras) {
      if (igual.get(k.id, mes, c.data, c.descricao, c.valor, c.parcela ?? null))
        throw conflito(`nada foi gravado: "${c.descricao}" de ${c.data} (${c.valor} centavos) já está nesta fatura`);
      escreverLancManual(undefined, { ...c, conta_id: k.id, fatura: mes });
    }
    const { lancado } = db.prepare(
      "SELECT COALESCE(SUM(valor_centavos), 0) AS lancado FROM lancamentos WHERE conta_id = ? AND fatura_mes = ? AND id NOT LIKE 'resto-%' AND status IS NOT 'REMOVIDO'",
    ).get(k.id, mes) as { lancado: number };
    if (-lancado > fatura.valor)
      throw conflito(`nada foi gravado: as compras da fatura somariam ${-lancado} centavos, mais que o valor dela (${fatura.valor}). Compra repetida ou fatura errada?`);
    reaplicarRegras();
    return { mes, valor: fatura.valor, resto: refazerResto(k.id, mes), gravadas: compras.length };
  });
});

/** Fatura (mês do vencimento) de uma compra no cartão manual: depois do dia do fechamento é a seguinte. Sem fechamento, o mês da compra. */
function faturaDe(data: string, fechamento: number | null, vencimento: number | null) {
  const mes = data.slice(0, 7);
  if (fechamento === null) return mes;
  const fecha = Number(data.slice(8)) > fechamento ? somarMes(mes, 1) : mes;
  return vencimento !== null && vencimento <= fechamento ? somarMes(fecha, 1) : fecha; // vence antes do dia do fechamento = no mês seguinte
}

// ---------------- lançamentos ----------------

/** Precisa de `l` = o lançamento antecipado. */
const ATRASADO = `l.data < date('now', 'localtime', '-${DIAS_ATRASADO} days')`;
/** O antecipado que a oficial substituiu fica guardado (para separar), fora de toda lista. */
const VISIVEL = "l.id NOT IN (SELECT id FROM antecipados WHERE oficial_id IS NOT NULL AND conferir = 0)";
const SELECT_LANC = `
  SELECT l.id, l.conta_id, l.data, l.descricao, l.descricao_original, l.valor_centavos, l.tipo, l.status,
         l.categoria_id, l.categoria_manual, l.categoria_pluggy, l.comerciante, l.parcela, l.total_parcelas,
         l.notas, l.tags, l.ignorado, l.mcc, COALESCE(l.fatura_mes, CASE WHEN ${DATA_GASTO} <> l.data THEN substr(${DATA_GASTO},1,7) END) AS fatura_mes,
         l.paga_conta_id, ct.item_id IS NULL AS manual, l.id LIKE 'resto-%' AS resto,
         COALESCE(an.cartao_final, json_extract(l.bruto, '$.creditCardMetadata.cardNumber')) AS cartao_final,
         CASE WHEN an.id IS NOT NULL THEN json_object('situacao', CASE WHEN an.oficial_id IS NULL THEN 'esperando' WHEN an.conferir THEN 'conferir' ELSE 'juntado' END,
           'atrasado', json(CASE WHEN an.oficial_id IS NULL AND ${ATRASADO} THEN 'true' ELSE 'false' END), 'sumiu', json(CASE WHEN an.conferir = 2 THEN 'true' ELSE 'false' END),
           'oficial', CASE WHEN o.id IS NOT NULL THEN json_object('id', o.id, 'data', o.data, 'descricao', o.descricao, 'valor_centavos', o.valor_centavos) END) END AS antecipado,
         CASE WHEN ja.id IS NOT NULL THEN json_object('id', ja.id, 'descricao', ja.descricao, 'data', ja.data, 'valor_centavos', ja.valor_centavos) END AS juntou,
         CASE WHEN an.id IS NOT NULL THEN l.data || COALESCE(' ' || an.hora, '') END AS compra_antecipada,
         COALESCE(json_extract(l.bruto, '$.creditCardMetadata.transactionDateTime'), json_extract(l.bruto, '$.creditCardMetadata.purchaseDate')) AS compra_utc,
         (SELECT banco FROM conexoes WHERE item_id = ct.item_id) AS banco,
         COALESCE(ct.apelido, ct.nome) AS conta, ct.tipo AS conta_tipo, ct.pessoa,
         cat.nome AS categoria, cat.cor AS categoria_cor, cat.grupo AS categoria_grupo,
         ${SOMA} AS soma, ${ESTORNO} AS estorno
  ${LANCAMENTOS}
  LEFT JOIN antecipados an ON an.id = l.id LEFT JOIN lancamentos o ON o.id = an.oficial_id
  LEFT JOIN antecipados jan ON jan.oficial_id = l.id AND jan.conferir = 0 LEFT JOIN lancamentos ja ON ja.id = jan.id`;

const formatarLanc = ({ compra_utc, compra_antecipada, banco, ...r }: Record<string, unknown>): Lancamento => ({
  ...r,
  tipo_de_loja: tipoDeLoja(r.mcc as number | null),
  compra_em: compra_antecipada ?? compraEm(compra_utc, banco as string | null),
  antecipado: r.antecipado ? JSON.parse(String(r.antecipado)) : null,
  juntou: r.juntou ? JSON.parse(String(r.juntou)) : null,
  tags: JSON.parse(String(r.tags ?? "[]")),
  ignorado: !!r.ignorado,
  soma: !!r.soma,
  estorno: !!r.estorno,
  categoria_manual: !!r.categoria_manual,
  manual: !!r.manual,
  resto: !!r.resto,
}) as unknown as Lancamento;

/** Os filtros da tela Lançamentos: a lista e os totais dela usam o mesmo trecho. */
function filtroDeLancamentos(query: unknown) {
  const q = z
    .object({
      mes: z.string().regex(mesRe).optional(),
      conta: z.union([uuid, z.enum(["contas", "cartoes"])]).optional(), // uma conta, só contas ou só cartões
      categoria: z.coerce.number().int().optional(),
      busca: z.string().max(100).optional(),
      pendentes: z.enum(["1", "0"]).optional(),
      estornos: z.enum(["1", "0"]).optional(),
      sem_parcelas_antigas: z.enum(["1", "0"]).optional(), // parcelada só na 1/n
      antecipados: z.enum(["1", "0"]).optional(), // só os que esperam a oficial ou a conferência
      pessoa: z.enum(["PF", "PJ"]).optional(),
    })
    .parse(query);
  const onde: string[] = ["ct.oculta = 0", VISIVEL];
  const vals: (string | number)[] = [];
  if (q.mes) (onde.push(`${DATA_GASTO} BETWEEN ? AND ?`), vals.push(`${q.mes}-01`, fimDoMes(q.mes)));
  if (q.conta === "cartoes") onde.push("ct.tipo IS 'CREDIT'");
  else if (q.conta === "contas") onde.push("ct.tipo IS NOT 'CREDIT'"); // o que não é cartão é conta, como na tela
  else if (q.conta) (onde.push("l.conta_id = ?"), vals.push(q.conta));
  if (q.categoria) (onde.push("l.categoria_id = ?"), vals.push(q.categoria));
  if (q.pessoa) (onde.push("ct.pessoa = ?"), vals.push(q.pessoa));
  if (q.pendentes === "1") onde.push(`l.categoria_id IS NULL AND ${SOMA}`);
  if (q.estornos === "1") onde.push(ESTORNO);
  if (q.antecipados === "1") onde.push("l.id IN (SELECT id FROM antecipados)");
  if (q.sem_parcelas_antigas === "1") onde.push("(l.parcela IS NULL OR l.parcela <= 1)");
  if (q.busca) {
    // instr e não LIKE: "%" e "_" digitados são texto, não coringa
    onde.push(`(${["descricao", "descricao_original", "notas"].map((c) => `instr(simplificar(l.${c}), ?) > 0`).join(" OR ")})`);
    const b = simplificar(q.busca);
    vals.push(b, b, b);
  }
  return { onde: onde.join(" AND "), vals };
}

app.get("/api/lancamentos", async (req): Promise<ListaLancamentos> => {
  const { onde, vals } = filtroDeLancamentos(req.query);
  const itens = (db.prepare(`${SELECT_LANC} WHERE ${onde} ORDER BY l.data DESC, l.rowid DESC LIMIT 2000`).all(...vals) as Record<string, unknown>[]).map(formatarLanc);
  // total de verdade: a lista para em 2000 e a tela precisa saber que foi cortada
  const { total } = db.prepare(`SELECT COUNT(*) AS total ${LANCAMENTOS} WHERE ${onde}`).get(...vals) as { total: number };
  return { itens, total };
});

/**
 * Soma da lista inteira (sem o corte), pela regra do Resumo: o mês sem outro filtro dá os mesmos números de lá. O que é transferência vem à
 * parte, para não parecer que sumiu.
 */
app.get("/api/lancamentos/totais", async (req): Promise<TotaisLancamentos> => {
  const { onde, vals } = filtroDeLancamentos(req.query);
  const soma = (valor: string, se: string) => `COALESCE(SUM(${valor}) FILTER (WHERE ${se}), 0)`;
  const fora = `${SOMA} AND cat.grupo = 'transferencia'`;
  return db.prepare(
    `SELECT ${soma(ENTRADA, NO_RESUMO)} AS entradas, ${soma(GASTO, NO_RESUMO)} AS gastos,
       ${soma("l.valor_centavos", `${fora} AND l.valor_centavos > 0`)} AS fora_entrou, ${soma("-l.valor_centavos", `${fora} AND l.valor_centavos < 0`)} AS fora_saiu
     ${LANCAMENTOS} WHERE ${onde}`,
  ).get(...vals) as unknown as TotaisLancamentos;
});

/**
 * Categoria e "ignorar" reaplicam as regras na hora: o Pix no crédito depende das três pernas, e desfazer a edição à mão volta ao automático.
 * `tambem_mudaram` = os outros que isso mudou.
 */
app.patch("/api/lancamentos/:id", async (req): Promise<LancamentoEditado> => {
  const { id } = z.object({ id: z.string().min(1).max(100) }).parse(req.params);
  const d = z
    .object({
      descricao: z.string().trim().min(1).max(200).optional(),
      categoria_id: z.number().int().nullable().optional(),
      notas: z.string().max(1000).nullable().optional(),
      tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
      ignorado: z.boolean().optional(),
      paga_conta_id: uuid.nullable().optional(), // marca avulsa: "pagamento do cartão manual X"; null desfaz (volta ao automático)
    })
    .parse(req.body);

  if (db.prepare("SELECT 1 FROM antecipados WHERE id = ? AND oficial_id IS NOT NULL AND conferir = 0").get(id)) throw conflito("este antecipado já virou a compra do banco: edite a do banco");
  if (id.startsWith("resto-")) throw erro400("o resto da fatura não se edita: lance as compras ou mude o valor da fatura em Contas do mês");
  const sets: string[] = ["atualizado_em = datetime('now','localtime')"];
  const vals: (string | number | null)[] = [];
  if (d.descricao !== undefined) (sets.push("descricao = ?"), vals.push(d.descricao));
  if (d.paga_conta_id !== undefined && d.categoria_id !== undefined) throw erro400("use paga_conta_id ou categoria_id, não os dois");
  if (d.paga_conta_id) {
    if (!db.prepare("SELECT 1 FROM contas WHERE id = ? AND item_id IS NULL AND tipo = 'CREDIT'").get(d.paga_conta_id)) throw erro400("o cartão manual não existe");
    if (!db.prepare(`SELECT 1 ${LANCAMENTOS} WHERE l.id = ? AND l.valor_centavos < 0 AND ct.item_id IS NOT NULL AND ct.tipo IS NOT 'CREDIT'`).get(id))
      throw erro400("só saída de conta conectada (não cartão) paga a fatura de um cartão manual");
    sets.push("paga_conta_id = ?", "categoria_id = (SELECT id FROM categorias WHERE nome = 'Pagamento de fatura')", "categoria_manual = 1", "regra_id = NULL");
    vals.push(d.paga_conta_id);
  } else if (d.paga_conta_id === null) {
    // só desfaz a marca: a categoria escolhida à mão de quem não tem marca fica
    const marcado = db.prepare("SELECT 1 FROM lancamentos WHERE id = ? AND paga_conta_id IS NOT NULL").get(id);
    if (marcado) sets.push("paga_conta_id = NULL", "categoria_id = NULL", "categoria_manual = 0", "regra_id = NULL");
  }
  if (d.categoria_id !== undefined) {
    sets.push("categoria_id = ?", "categoria_manual = ?", "regra_id = NULL", "paga_conta_id = NULL");
    vals.push(d.categoria_id, d.categoria_id === null ? 0 : 1);
  }
  if (d.notas !== undefined) (sets.push("notas = ?"), vals.push(d.notas));
  if (d.tags !== undefined) (sets.push("tags = ?"), vals.push(JSON.stringify(d.tags)));
  if (d.ignorado !== undefined) (sets.push("ignorado = ?"), vals.push(d.ignorado ? 1 : 0));
  return transacao(() => {
    db.prepare(`UPDATE lancamentos SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
    const mudaram = d.categoria_id !== undefined || d.ignorado !== undefined || d.paga_conta_id !== undefined ? reaplicarRegras().filter((x) => x !== id) : [];
    const outros = db.prepare(`${SELECT_LANC} WHERE l.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(mudaram)) as Record<string, unknown>[];
    const editado = ouNaoEncontrado(db.prepare(`${SELECT_LANC} WHERE l.id = ?`).get(id), "lançamento") as Record<string, unknown>;
    return { ...formatarLanc(editado), tambem_mudaram: outros.map(formatarLanc) };
  });
});

// lançamento manual: só em conta manual, id com prefixo próprio (nunca colide com a Pluggy); edita por inteiro e se apaga
const camposLancManual = z.object({
  conta_id: uuid,
  data: dataValida,
  valor: z.number().int().min(-1e11).max(1e11).refine((v) => v !== 0, "valor zero"), // centavos; saída negativa
  descricao: z.string().trim().min(1).max(200),
  categoria_id: z.number().int().nullable(), // null = pelas regras
  fatura: z.string().regex(mesRe).nullable(), // só cartão; null = a sugerida pela data e pelo fechamento
  parcela: z.number().int().min(1).max(600).nullable(),
  total_parcelas: z.number().int().min(1).max(600).nullable(),
}).partial();
interface LancManual {
  id: string; conta_id: string; data: string; valor_centavos: number; descricao_original: string; categoria_id: number | null;
  categoria_manual: number; parcela: number | null; total_parcelas: number | null; fatura_mes: string | null;
}
const lancManualOu404 = (params: unknown) => {
  const { id } = z.object({ id: z.string().min(1).max(100) }).parse(params);
  return ouNaoEncontrado(db.prepare("SELECT * FROM lancamentos WHERE id = ? AND id LIKE 'manual-%'").get(id) as unknown as LancManual | undefined, "lançamento manual");
};
const lerLancamento = (id: string) => formatarLanc(ouNaoEncontrado(db.prepare(`${SELECT_LANC} WHERE l.id = ?`).get(id), "lançamento") as Record<string, unknown>);

/**
 * A descrição vai também para a original: é nela que regra e recorrentes casam. Sem transação nem reaplicar (quem chama faz): detalhar a
 * fatura grava várias de uma vez. Refaz o resto da fatura de antes e da de agora.
 */
function escreverLancManual(atual: LancManual | undefined, d: z.infer<typeof camposLancManual>): string {
  if (!atual && !d.conta_id) throw erro400("faltam conta, data, valor e descrição");
  const conta = contaManualOu404(d.conta_id ?? atual!.conta_id);
  const data = d.data ?? atual?.data, valor = d.valor ?? atual?.valor_centavos, descricao = d.descricao ?? atual?.descricao_original;
  if (!data || !valor || !descricao) throw erro400("faltam conta, data, valor e descrição");
  const parcela = d.parcela !== undefined ? d.parcela : (atual?.parcela ?? null);
  const total = d.total_parcelas !== undefined ? d.total_parcelas : (atual?.total_parcelas ?? null);
  if ((parcela === null) !== (total === null) || (parcela ?? 0) > (total ?? 0)) throw erro400("parcela é n de total: as duas, com n até o total");
  const cartao = conta.tipo === "CREDIT";
  if (!cartao && d.fatura) throw erro400("fatura é só de cartão");
  // a fatura escolhida fica enquanto a data e o cartão não mudam
  const manter = d.fatura === undefined && !!atual?.fatura_mes && d.data === undefined && atual.conta_id === conta.id;
  const fatura = !cartao ? null : d.fatura ? d.fatura : manter ? atual!.fatura_mes : faturaDe(data, conta.dia_fechamento, conta.dia_vencimento);
  const [categoria, manual] = d.categoria_id !== undefined ? [d.categoria_id, d.categoria_id === null ? 0 : 1] : [atual?.categoria_id ?? null, atual?.categoria_manual ?? 0];
  const mudouFatura = !atual || fatura !== atual.fatura_mes || conta.id !== atual.conta_id;
  if (cartao && mudouFatura && fatura! < conta.comeca_em!)
    throw erro400(`a fatura ${fatura} é de antes do "começa em" do cartão (${conta.comeca_em}): nesses meses o pagamento conta como gasto, e a compra contaria duas vezes`);
  const vals = [conta.id, data, descricao, descricao, valor, valor < 0 ? "DEBIT" : "CREDIT", categoria, manual, parcela, total, fatura];
  {
    const id = atual?.id ?? `manual-${crypto.randomUUID()}`;
    if (atual)
      db.prepare(
        `UPDATE lancamentos SET conta_id = ?, data = ?, descricao_original = ?, descricao = ?, valor_centavos = ?, tipo = ?, categoria_id = ?,
           categoria_manual = ?, parcela = ?, total_parcelas = ?, fatura_mes = ?, regra_id = NULL, atualizado_em = datetime('now','localtime') WHERE id = ?`,
      ).run(...vals, id);
    else
      db.prepare(
        `INSERT INTO lancamentos (conta_id, data, descricao_original, descricao, valor_centavos, tipo, categoria_id, categoria_manual,
           parcela, total_parcelas, fatura_mes, id, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'POSTED')`,
      ).run(...vals, id);
    if (atual?.fatura_mes) refazerResto(atual.conta_id, atual.fatura_mes);
    if (fatura) refazerResto(conta.id, fatura);
    return id;
  }
}
const gravarLancManual = (atual: LancManual | undefined, d: z.infer<typeof camposLancManual>): Lancamento =>
  transacao(() => {
    const id = escreverLancManual(atual, d);
    reaplicarRegras();
    return lerLancamento(id);
  });

app.post("/api/lancamentos/manuais", async (req): Promise<Lancamento> => gravarLancManual(undefined, camposLancManual.parse(req.body)));
app.get("/api/lancamentos/manuais/:id", async (req): Promise<Lancamento> => lerLancamento(lancManualOu404(req.params).id));
app.patch("/api/lancamentos/manuais/:id", async (req): Promise<Lancamento> => gravarLancManual(lancManualOu404(req.params), camposLancManual.parse(req.body)));
/** Segunda etapa do apagar (a primeira é o GET): só com a descrição e o valor (centavos) que ela mostrou. */
app.delete("/api/lancamentos/manuais/:id", async (req): Promise<Ok> => {
  const l = lerLancamento(lancManualOu404(req.params).id);
  const pedido = z.object({ descricao: z.string(), valor: z.coerce.number().int() }).parse(req.query);
  if (pedido.descricao !== l.descricao || pedido.valor !== l.valor_centavos)
    throw conflito(`nada foi apagado: o lançamento é "${l.descricao}" de ${l.valor_centavos} centavos`);
  transacao(() => {
    db.prepare("DELETE FROM lancamentos WHERE id = ?").run(l.id);
    if (l.fatura_mes) refazerResto(l.conta_id, l.fatura_mes);
  });
  return { ok: true };
});

// ---------------- lançamentos antecipados: a compra do cartão conectado lançada antes de o banco mandar (o casamento fica em antecipados.ts) ----------------

const DIAS_PARA_ANTECIPAR = 60;
const camposAntecipado = z.object({
  data: dataValida,
  hora: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().default(null),
  descricao: z.string().trim().min(1).max(200),
  valor: z.number().int().positive().max(1e11), // centavos de uma parcela, positivo: é sempre compra
  parcelas: z.number().int().min(1).max(48).default(1),
  cartao_final: z.string().regex(/^\d{4}$/).nullable().default(null),
  categoria_id: z.number().int().nullable().default(null), // null = pelas regras
}).strict();
type CamposAntecipado = z.infer<typeof camposAntecipado>;

function conferirDataDoAntecipado(data: string) {
  const hoje = diaDeHoje();
  if (data > hoje) throw erro400(`a compra de ${data} é no futuro`);
  if (data < maisDias(hoje, -DIAS_PARA_ANTECIPAR)) throw erro400(`a compra de ${data} é de mais de ${DIAS_PARA_ANTECIPAR} dias atrás: confira o ano`);
}
const compraAntecipada = (d: CamposAntecipado) => ({ data: d.data, hora: d.hora, valor: d.valor, parcelas: d.parcelas, final: d.cartao_final, nome: d.descricao });
/** Como veio ao lançar, cada versão que uma edição trocou, e as compras de que ele disse ser diferente: é com isto que o print repetido se compara. */
type Print = ReturnType<typeof compraAntecipada> & { versoes: ReturnType<typeof compraAntecipada>[]; outra?: string[] };
const idDoAntecipado = (params: unknown) => {
  const { id } = z.object({ id: z.string().min(1).max(100) }).parse(params);
  ouNaoEncontrado(db.prepare("SELECT 1 FROM antecipados WHERE id = ?").get(id), "lançamento antecipado");
  return id;
};
/** O que já juntou é da oficial: para mexer nele, separe antes. */
const antecipadoAberto = (params: unknown) => {
  const l = lerLancamento(idDoAntecipado(params));
  if (l.antecipado!.situacao === "juntado") throw conflito(`este antecipado já virou "${l.antecipado!.oficial!.descricao}", do banco: separe os dois em Lançamentos antes de mexer nele`);
  return l;
};
const antecipadosAbertos = (pessoa: string) => db.prepare(
  `SELECT COUNT(*) FILTER (WHERE an.oficial_id IS NULL) AS esperando, COUNT(*) FILTER (WHERE an.conferir > 0) AS conferir,
     COUNT(*) FILTER (WHERE an.oficial_id IS NULL AND ${ATRASADO}) AS atrasados
   FROM antecipados an JOIN lancamentos l ON l.id = an.id JOIN contas ct ON ct.id = l.conta_id WHERE ct.pessoa = ? AND ct.oculta = 0`,
).get(pessoa) as unknown as AntecipadosAbertos;

/**
 * Várias de uma vez; uma inválida derruba todas. A que já está lançada não se grava de novo (print repetido); a parecida com uma já lançada volta
 * sem gravar. As duas só entram com os ids de todas as parecidas em `outra_compra`: faltou uma, volta com todas. A que o banco já mandou junta na hora.
 */
app.post("/api/lancamentos/antecipados", async (req): Promise<AntecipadosLancados> => {
  const { conta_id, compras } = z.object({ conta_id: uuid, compras: z.array(camposAntecipado.extend({ outra_compra: z.array(z.string().min(1).max(100)).max(100).optional() }).strict()).min(1).max(100) }).strict().parse(req.body);
  const conta = ouNaoEncontrado(db.prepare("SELECT ct.tipo, cx.banco FROM contas ct LEFT JOIN conexoes cx ON cx.item_id = ct.item_id WHERE ct.id = ?").get(conta_id) as { tipo: string; banco: string | null } | undefined, "conta");
  if (conta.tipo !== "CREDIT" || !aceitaAntecipado(conta.banco)) throw erro400("esta conta não aceita lançamento antecipado: só cartão conectado de banco que demora a mandar as compras");
  for (const c of compras) conferirDataDoAntecipado(c.data);
  return transacao(() => {
    const existentes = db.prepare(
      `SELECT l.id, l.data, an.hora, -l.valor_centavos AS valor, COALESCE(l.total_parcelas, 1) AS parcelas, an.cartao_final AS final, l.descricao_original AS nome, an.print
       FROM antecipados an JOIN lancamentos l ON l.id = an.id WHERE l.conta_id = ?`,
    ).all(conta_id) as unknown as (Omit<Compra, "classe"> & { print: string })[];
    const { iguais, parecidas, confirmadas } = jaLancadas(compras.map((c) => ({ ...compraAntecipada(c), outra: c.outra_compra })), existentes.flatMap(({ print, ...hoje }) => {
      const { versoes, outra, ...lido } = JSON.parse(print) as Print;
      return [lido, ...versoes, hoje].map((v) => ({ ...v, id: hoje.id, outra }));
    }));
    const novos = compras.flatMap((c, i) => (iguais[i] || parecidas[i].length ? [] : [{ ...c, diferente_de: confirmadas[i] }])).map((c) => {
      const id = `antecipado-${crypto.randomUUID()}`, parcelada = c.parcelas > 1;
      db.prepare(
        `INSERT INTO lancamentos (id, conta_id, data, descricao_original, descricao, valor_centavos, tipo, status, categoria_id, categoria_manual, parcela, total_parcelas)
         VALUES (?, ?, ?, ?, ?, ?, 'DEBIT', 'POSTED', ?, ?, ?, ?)`,
      ).run(id, conta_id, c.data, c.descricao, c.descricao, -c.valor, c.categoria_id, c.categoria_id === null ? 0 : 1, parcelada ? 1 : null, parcelada ? c.parcelas : null);
      db.prepare("INSERT INTO antecipados (id, hora, cartao_final, print) VALUES (?, ?, ?, ?)").run(id, c.hora, c.cartao_final, JSON.stringify({ ...compraAntecipada(c), versoes: [], outra: c.outra_compra } satisfies Print));
      return { id, diferente_de: c.diferente_de };
    });
    if (novos.length) (conciliar(conta_id), reaplicarRegras());
    return {
      gravados: novos.map((n) => lerLancamento(n.id)), confirmadas: novos.flatMap((n) => (n.diferente_de.length ? [{ id: n.id, diferente_de: n.diferente_de.map(lerLancamento) }] : [])),
      ja_existiam: iguais.flatMap((id) => (id ? [lerLancamento(id)] : [])),
      parecidas: compras.flatMap(({ outra_compra: _, ...compra }, i) => (parecidas[i].length ? [{ compra, com: parecidas[i].map(lerLancamento) }] : [])),
    };
  });
});
app.get("/api/lancamentos/antecipados/:id", async (req): Promise<Lancamento> => antecipadoAberto(req.params));
app.patch("/api/lancamentos/antecipados/:id", async (req): Promise<Lancamento> => {
  const l = antecipadoAberto(req.params), pedido = req.body as Record<string, unknown> | null;
  const d = Object.fromEntries(Object.entries(camposAntecipado.partial().parse(pedido)).filter(([k]) => k in pedido!)) as Partial<CamposAntecipado>; // sem os default
  if (d.data) conferirDataDoAntecipado(d.data);
  const parcelas = d.parcelas ?? l.total_parcelas ?? 1;
  return transacao(() => {
    const antes = { data: l.data, hora: l.compra_em!.slice(11) || null, valor: -l.valor_centavos, parcelas: l.total_parcelas ?? 1, final: l.cartao_final, nome: l.descricao_original! };
    db.prepare("UPDATE antecipados SET print = json_insert(print, '$.versoes[#]', json(?)) WHERE id = ?").run(JSON.stringify(antes satisfies Print["versoes"][number]), l.id);
    db.prepare(
      `UPDATE lancamentos SET data = ?, valor_centavos = ?, parcela = ?, total_parcelas = ?, descricao_original = COALESCE(?, descricao_original), descricao = COALESCE(?, descricao),
         atualizado_em = datetime('now','localtime') WHERE id = ?`,
    ).run(d.data ?? l.data, d.valor ? -d.valor : l.valor_centavos, parcelas > 1 ? 1 : null, parcelas > 1 ? parcelas : null, d.descricao ?? null, d.descricao ?? null, l.id);
    if (d.categoria_id !== undefined) db.prepare("UPDATE lancamentos SET categoria_id = ?, categoria_manual = ?, regra_id = NULL WHERE id = ?").run(d.categoria_id, d.categoria_id === null ? 0 : 1, l.id);
    if (d.hora !== undefined) db.prepare("UPDATE antecipados SET hora = ? WHERE id = ?").run(d.hora, l.id);
    if (d.cartao_final !== undefined) db.prepare("UPDATE antecipados SET cartao_final = ? WHERE id = ?").run(d.cartao_final, l.id);
    conciliar(l.conta_id);
    reaplicarRegras();
    return lerLancamento(l.id);
  });
});
/** Segunda etapa do apagar, como no lançamento manual: só com a descrição e o valor (centavos) que o GET mostrou. */
app.delete("/api/lancamentos/antecipados/:id", async (req): Promise<Ok> => {
  const l = antecipadoAberto(req.params);
  const pedido = z.object({ descricao: z.string(), valor: z.coerce.number().int() }).parse(req.query);
  if (pedido.descricao !== l.descricao || pedido.valor !== l.valor_centavos) throw conflito(`nada foi apagado: o lançamento é "${l.descricao}" de ${l.valor_centavos} centavos`);
  transacao(() => {
    db.prepare("DELETE FROM lancamentos WHERE id = ?").run(l.id);
    conciliar(l.conta_id); // a oficial que ele ocupava pode ser de outro
    reaplicarRegras();
  });
  return { ok: true };
});

/** As compras do banco que podem ser a deste antecipado, da mais parecida à menos: quem escolhe é o Paulo. */
const candidatasDoAntecipado = (l: Lancamento) =>
  (db.prepare(`${SELECT_LANC} WHERE l.conta_id = ? AND l.data BETWEEN date(?, '-10 days') AND date(?, '+10 days') AND ${LIVRE}
     ORDER BY abs(l.valor_centavos - ?), abs(julianday(l.data) - julianday(?)), l.id`).all(l.conta_id, l.data, l.data, l.valor_centavos, l.data) as Record<string, unknown>[]).map(formatarLanc);
app.get("/api/lancamentos/antecipados/:id/oficiais", async (req): Promise<Lancamento[]> => candidatasDoAntecipado(antecipadoAberto(req.params)).slice(0, 8));
app.put("/api/lancamentos/antecipados/:id/oficial", async (req): Promise<Lancamento> => {
  const l = antecipadoAberto(req.params), { oficial_id } = z.object({ oficial_id: z.string().min(1).max(100) }).parse(req.body);
  return transacao(() => {
    ouNaoEncontrado(candidatasDoAntecipado(l).find((o) => o.id === oficial_id), "compra do banco livre neste cartão, a até 10 dias");
    db.prepare("DELETE FROM antecipados_separados WHERE antecipado_id = ? AND oficial_id = ?").run(l.id, oficial_id);
    juntar(l.id, oficial_id);
    conciliar(l.conta_id);
    reaplicarRegras();
    return lerLancamento(oficial_id);
  });
});
/** Separar (ou "não é esta", na dúvida): o antecipado volta a somar e o par não se forma mais. */
app.delete("/api/lancamentos/antecipados/:id/oficial", async (req): Promise<Lancamento> => {
  const l = lerLancamento(idDoAntecipado(req.params));
  if (!l.antecipado!.oficial) throw conflito("este antecipado não está junto de nenhuma compra do banco");
  return transacao(() => {
    separar(l.id);
    conciliar(l.conta_id);
    reaplicarRegras();
    return lerLancamento(l.id);
  });
});

/** De qual compra veio um crédito no cartão: até 5 candidatas do mesmo cartão. Só mostra; quem escolhe é o Paulo. */
app.get("/api/lancamentos/:id/compras", async (req): Promise<Lancamento[]> => {
  const { id } = z.object({ id: z.string().min(1).max(100) }).parse(req.params);
  type L = { conta_id: string; conta_tipo: string; data: string; descricao_original: string | null; valor_centavos: number };
  const credito = ouNaoEncontrado(db.prepare(`${SELECT_LANC} WHERE l.id = ?`).get(id), "lançamento") as unknown as L;
  if (credito.conta_tipo !== "CREDIT" || credito.valor_centavos <= 0) throw Object.assign(new Error("só vale para crédito em cartão"), { statusCode: 400 });
  // maior ou igual: estorno pode ser parcial
  const compras = db.prepare(
    `${SELECT_LANC} WHERE l.conta_id = ? AND l.valor_centavos <= ? AND l.data BETWEEN date(?, '-120 days') AND ? AND l.status IS NOT 'REMOVIDO'
     ORDER BY l.data DESC, l.rowid DESC`,
  ).all(credito.conta_id, -credito.valor_centavos, credito.data, credito.data) as unknown as L[];
  const palavras = (l: L) => new Set(chaveDe(l.descricao_original ?? "").split(" ").filter((p) => p.length >= 3));
  const doCredito = palavras(credito);
  const emComum = (l: L) => [...palavras(l)].filter((p) => doCredito.has(p)).length;
  const igual = (l: L) => Number(l.valor_centavos === -credito.valor_centavos);
  // a ordem por data vem do SQL e o sort é estável
  return compras.sort((a, b) => igual(b) - igual(a) || emComum(b) - emComum(a)).slice(0, 5).map((l) => formatarLanc(l as unknown as Record<string, unknown>));
});

app.get("/api/meses", async (): Promise<string[]> =>
  (db.prepare(`SELECT DISTINCT substr(${DATA_GASTO},1,7) AS mes ${LANCAMENTOS} ORDER BY mes DESC`).all() as { mes: string }[]).map((r) => r.mes),
);

// ---------------- resumo do mês ----------------

app.get("/api/resumo", async (req): Promise<Resumo> => {
  const { mes, pessoa } = z
    .object({ mes: z.string().regex(mesRe), pessoa: z.enum(["PF", "PJ"]).default("PF") })
    .parse(req.query);
  return { mes, pessoa, ...totaisDoMes(mes, pessoa), porCategoria: gastosPorCategoria(mes, pessoa), antecipados: antecipadosAbertos(pessoa) };
});

// ---------------- orçamento (só PF: a empresa não entra no orçamento da casa) ----------------

app.get("/api/orcamento", async (req): Promise<Orcamento> => {
  const { mes } = z.object({ mes: z.string().regex(mesRe) }).parse(req.query);
  const gastos = gastosPorCategoria(mes, "PF");
  const { cats, anteriores, orcado, esperada, origem, metas } = reguaDoMes(mes, diaDeHoje().slice(0, 7));
  const normalDe = normalPorCategoria(anteriores), a_caminho = aCaminhoDoMes(mes, "PF").total;
  const linhas = cats
    .map((c) => ({
      ...c,
      planejado: c.grupo === "renda" ? null : c.planejado,
      realizado: gastos.find((g) => g.categoria_id === c.categoria_id)?.total ?? 0,
      sugerido: c.grupo === "renda" ? null : normalDe(c.categoria_id),
    }))
    .filter((c) => c.grupo !== "renda" || c.realizado); // renda só aparece se teve saída (para o total bater com o Resumo)
  const entradas = db.prepare(
    `SELECT l.categoria_id, substr(${DATA_GASTO},1,7) AS mes, SUM(${ENTRADA}) AS total ${BASE_RESUMO} GROUP BY 1, 2 HAVING COUNT(${ENTRADA}) > 0`,
  );
  const doMes = entradas.all(...periodo(mes, "PF")) as { categoria_id: number | null; total: number }[];
  const antes = anteriores.length
    ? (entradas.all(`${anteriores[0].mes}-01`, fimDoMes(anteriores.at(-1)!.mes), "PF") as { categoria_id: number | null; mes: string; total: number }[])
    : [];
  const renda = cats.filter((c) => c.grupo === "renda").map(({ grupo, ...c }) => ({
    ...c,
    recebido: doMes.find((e) => e.categoria_id === c.categoria_id)?.total ?? 0,
    sugerido: mediana(anteriores.map((t) => antes.find((e) => e.categoria_id === c.categoria_id && e.mes === t.mes)?.total ?? 0)),
  }));
  return {
    mes, planejado: orcado, gasto: somar(gastos.map((g) => g.total)) + a_caminho, a_caminho, linhas, sem_categoria: gastos.find((g) => g.categoria_id === null)?.total ?? 0,
    renda, renda_esperada: esperada, renda_origem: origem, metas, entradas_sem_categoria: doMes.find((e) => e.categoria_id === null)?.total ?? 0,
  };
});

app.put("/api/orcamento", async (req): Promise<Ok> => {
  const d = z
    .object({ mes: z.string().regex(mesRe), categoria_id: z.number().int(), valor_centavos: z.number().int().min(0).max(1e11) })
    .parse(req.body);
  db.prepare(
    `INSERT INTO orcamentos (categoria_id, mes, valor_centavos) VALUES (?,?,?)
     ON CONFLICT(categoria_id, mes) DO UPDATE SET valor_centavos = excluded.valor_centavos`,
  ).run(d.categoria_id, d.mes, d.valor_centavos);
  return { ok: true };
});

// ---------------- contas do mês: o que sai da conta, pelo vencimento (só PF, só leitura; as contas ficam em compromissos.ts) ----------------

app.get("/api/compromissos", async (req): Promise<Compromissos> => {
  const hoje = diaDeHoje();
  const { mes } = z.object({ mes: z.string().regex(mesRe).refine((m) => m <= "2100-12", "o mês vai até 2100").default(hoje.slice(0, 7)) }).parse(req.query);
  return compromissosDoMes(mes, hoje);
});
app.get("/api/compromissos/ano", async (req): Promise<CompromissosDoAno> => {
  const hoje = diaDeHoje();
  const { ano } = z.object({ ano: z.string().regex(/^\d{4}$/).refine((a) => a <= "2100", "o ano vai até 2100").default(hoje.slice(0, 4)) }).parse(req.query);
  return compromissosDoAno(ano, hoje);
});

// conta à mão: o que o detector não pega. Só muda a página Contas do mês; o texto acha o pagamento e não é regra de categoria
const camposDoCompromisso = z.object({
  nome: z.string().trim().min(1).max(60),
  valor: z.number().int().positive().max(1e11),
  dia: z.number().int().min(1).max(31),
  texto: z.string().max(100).nullable(),
  inicio: z.string().regex(mesRe),
  fim: z.string().regex(mesRe).nullable(),
  parcelas: z.number().int().min(1).max(600), // "em N parcelas": fim = início + N − 1
}).partial();
const compromissoOu404 = (id: number) => ouNaoEncontrado(lerCadastros().find((k) => k.id === id), "conta à mão");
const idDoCompromisso = (params: unknown) => z.object({ id: z.coerce.number().int() }).parse(params).id;

function gravarCompromisso(atual: CompromissoCadastrado | undefined, d: z.infer<typeof camposDoCompromisso>): CompromissoCadastrado {
  if (d.parcelas !== undefined && d.fim !== undefined) throw erro400("diga até quando (fim) ou em quantas parcelas, não os dois");
  const inicio = d.inicio ?? atual?.inicio ?? diaDeHoje().slice(0, 7);
  const k = {
    nome: d.nome ?? atual?.nome, valor: d.valor ?? atual?.valor, dia: d.dia ?? atual?.dia, inicio,
    texto: d.texto === undefined ? (atual?.texto ?? null) : d.texto === null || !d.texto.trim() ? null : normalizarTexto(d.texto),
    fim: d.parcelas !== undefined ? somarMes(inicio, d.parcelas - 1) : d.fim !== undefined ? d.fim : (atual?.fim ?? null),
  };
  if (!k.nome || !k.valor || !k.dia) throw erro400("faltam nome, valor e dia");
  if (k.texto !== null && k.texto.length < MINIMO_LETRAS_DO_TEXTO) throw erro400(`o texto precisa de pelo menos ${MINIMO_LETRAS_DO_TEXTO} letras (números, símbolos e acentos não contam)`);
  if (k.fim !== null && k.fim < k.inicio) throw erro400("o fim vem antes do início");
  const vals = [k.nome, k.valor, k.dia, k.texto, k.inicio, k.fim];
  const { id } = (atual
    ? db.prepare("UPDATE compromissos SET nome = ?, valor_centavos = ?, dia = ?, texto = ?, inicio = ?, fim = ? WHERE id = ? RETURNING id").get(...vals, atual.id)
    : db.prepare("INSERT INTO compromissos (nome, valor_centavos, dia, texto, inicio, fim) VALUES (?,?,?,?,?,?) RETURNING id").get(...vals)) as { id: number };
  return compromissoOu404(id);
}

app.post("/api/compromissos/manuais", async (req): Promise<CompromissoCadastrado> =>
  gravarCompromisso(undefined, camposDoCompromisso.required({ nome: true, valor: true, dia: true }).parse(req.body)));
app.patch("/api/compromissos/manuais/:id", async (req): Promise<CompromissoCadastrado> =>
  gravarCompromisso(compromissoOu404(idDoCompromisso(req.params)), camposDoCompromisso.parse(req.body)));
/** Leva as marcas de pago junto (ON DELETE CASCADE). */
app.delete("/api/compromissos/manuais/:id", async (req): Promise<Ok> => {
  db.prepare("DELETE FROM compromissos WHERE id = ?").run(compromissoOu404(idDoCompromisso(req.params)).id);
  return { ok: true };
});
/** A marca à mão, para o que não passa por conta conectada. Guarda o esperado de hoje; o lançamento que casar depois vale mais que ela. */
app.put("/api/compromissos/manuais/:id/pago", async (req): Promise<Ok> => {
  const k = compromissoOu404(idDoCompromisso(req.params));
  const { mes, pago } = z.object({ mes: z.string().regex(mesRe), pago: z.boolean() }).parse(req.body);
  if (mes < k.inicio || (k.fim !== null && mes > k.fim)) throw erro400("a conta não vale nesse mês");
  if (pago) db.prepare("INSERT INTO compromissos_pagos (compromisso_id, mes, valor_centavos) VALUES (?,?,?) ON CONFLICT (compromisso_id, mes) DO UPDATE SET valor_centavos = excluded.valor_centavos").run(k.id, mes, k.valor);
  else db.prepare("DELETE FROM compromissos_pagos WHERE compromisso_id = ? AND mes = ?").run(k.id, mes);
  return { ok: true };
});
app.get("/api/compromissos/manuais/:id/candidatos", async (req): Promise<CandidatosAPagamento> => {
  const hoje = diaDeHoje(), k = compromissoOu404(idDoCompromisso(req.params));
  const { mes } = z.object({ mes: z.string().regex(mesRe).default(hoje.slice(0, 7)) }).parse(req.query);
  return candidatosPara(k, mes, hoje);
});

/** A linha da fatura aberta de um cartão conectado PF que vence no mês; as outras não têm o que informar. */
function faturaAberta(conta: string, mes: string): CompromissoFatura {
  const l = compromissosDoMes(mes, diaDeHoje()).linhas.find((x) => x.tipo === "fatura" && x.conta_id === conta && x.ate_agora);
  if (!l) throw erro400(`não há fatura aberta desse cartão com vencimento em ${mes}: o valor informado é só para a que o banco ainda não mandou`);
  return l as CompromissoFatura;
}
const faturaDoPedido = (params: unknown) => z.object({ conta: uuid, mes: z.string().regex(mesRe).refine((m) => m <= "2100-12", "o mês vai até 2100") }).parse(params);
/** O total da fatura aberta que o Paulo leu no app do banco; repetir troca. Sem `visto_em`, é o de agora. Deixa de valer quando o banco manda o total. */
app.put("/api/compromissos/faturas/:conta/:mes", async (req): Promise<CompromissoFatura> => {
  const { conta, mes } = faturaDoPedido(req.params);
  const d = z.object({
    valor: z.number().int().positive().max(1e11),
    visto_em: z.string().regex(/^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/, "use AAAA-MM-DD HH:MM").refine((v) => dataValida.safeParse(v.slice(0, 10)).success, "dia que não existe").optional(),
  }).strict().parse(req.body);
  const aberta = faturaAberta(conta, mes), agoraMesmo = agora().slice(0, 16), visto_em = d.visto_em ?? agoraMesmo;
  if (visto_em > agoraMesmo) throw erro400("o valor não pode ter sido visto no futuro");
  if (visto_em.slice(0, 10) < aberta.abertura) throw erro400(`essa fatura só abriu em ${aberta.abertura}: o valor visto antes é de outra`);
  db.prepare(
    `INSERT INTO faturas_informadas (conta_id, mes, valor_centavos, visto_em) VALUES (?,?,?,?)
     ON CONFLICT (conta_id, mes) DO UPDATE SET valor_centavos = excluded.valor_centavos, visto_em = excluded.visto_em`,
  ).run(conta, mes, d.valor, visto_em);
  return faturaAberta(conta, mes);
});
app.delete("/api/compromissos/faturas/:conta/:mes", async (req): Promise<Ok> => {
  const { conta, mes } = faturaDoPedido(req.params);
  db.prepare("DELETE FROM faturas_informadas WHERE conta_id = ? AND mes = ?").run(conta, mes);
  return { ok: true };
});

// ---------------- compras a caminho: a resposta sobre um aumento do limite (a conta fica em a-caminho.ts) ----------------

/**
 * compra: true = é compra (com as `parceladas` que houver; o resto é à vista), false = não é, null = desfaz. `pelo_mcp`: só diz que é
 * compra, e nunca por cima do "não é compra", que é decisão da tela.
 */
app.put("/api/a-caminho", async (req): Promise<AumentoDoLimite> => {
  const d = z.object({
    conta_id: z.string().max(100), data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), compra: z.boolean().nullable(),
    parceladas: z.array(z.object({ valor: z.number().int().positive().max(1e11), parcelas: z.number().int().min(2).max(48) })).max(20).default([]),
    pelo_mcp: z.boolean().default(false),
  }).parse(req.body);
  const ler = () => comprasACaminhoDosCartoes(diaDeHoje()).find((c) => c.conta_id === d.conta_id)?.aumentos?.find((a) => a.data === d.data);
  const { aumento, antecipado, resposta } = ouNaoEncontrado(ler(), "aumento do limite à espera da compra");
  if (d.pelo_mcp && (!d.compra || resposta?.compra === false)) throw conflito('"não é compra" e desfazer são decisões do Paulo, na tela Resumo');
  if (d.compra !== true && d.parceladas.length) throw erro400("parceladas só valem quando é compra");
  if (totalDasParceladas(d.parceladas) > aumento - antecipado + RUIDO) throw erro400("as parceladas (valor da parcela × parcelas) somam mais que o aumento do limite (sem o que já está lançado antes)");
  if (d.compra === null) db.prepare("DELETE FROM respostas_aumento WHERE conta_id = ? AND data = ?").run(d.conta_id, d.data);
  else
    db.prepare(
      `INSERT INTO respostas_aumento (conta_id, data, aumento_centavos, parceladas) VALUES (?,?,?,?)
       ON CONFLICT (conta_id, data) DO UPDATE SET aumento_centavos = excluded.aumento_centavos, parceladas = excluded.parceladas`,
    ).run(d.conta_id, d.data, aumento, d.compra ? JSON.stringify(d.parceladas) : null);
  return ouNaoEncontrado(ler(), "aumento do limite à espera da compra");
});

// ---------------- ritmo: a renda aguenta o mês? (só PF) ----------------

/** A recorrente do cartão que já está numa compra a caminho (mesmo cartão, mesmo valor, até 3 dias do previsto) não conta de novo. */
function semAsQueEstaoACaminho(lista: Recorrente[]) {
  const livres = comprasACaminhoDosCartoes(diaDeHoje()).flatMap((c) => (c.aumentos ?? []).filter((a) => a.soma > 0).map((a) => ({ conta_id: c.conta_id, dia: a.dia, valor: a.valor })));
  return lista.filter((r) => {
    const a = livres.find((x) => x.conta_id === r.conta_id && Math.abs(x.valor - r.valor) <= RUIDO && Math.abs(Date.parse(x.dia) - Date.parse(r.a_lancar)) <= 3 * 86_400_000);
    if (a) livres.splice(livres.indexOf(a), 1);
    return !a;
  });
}

/** Mesma previsão no Resumo e em Análises. A fatura inteira só aparece no total de caixa. */
function preverCompromissos(hoje: string, lista = listarRecorrentes("PF", hoje)) {
  const cartoes = lerCartoesManuais(), cadastros = lerCadastros();
  const manuais = parcelasManuaisPF(hoje.slice(0, 7)), naoMandadas = previstasPF(hoje, hoje.slice(0, 7));
  const lancadas = db.prepare(`SELECT ${GASTO} AS valor ${BASE_RESUMO}
    AND l.fatura_mes IS NULL AND l.parcela IS NOT NULL AND l.total_parcelas > 1`);
  const ultimas = lista.filter((r) => !r.cartao && deveCobrar(r)).flatMap((r) => {
    const c = r.cobrancas.findLast((c) => c.data <= hoje);
    return c ? [{ ...c, nome: nomeDe(r.chave), descricao: r.descricao, conta: r.conta, r }] : [];
  });
  const porLancamento = new Map(ultimas.map((c) => [c.id, c.r]));
  const vinculadas = new Set<number>();
  for (const m of new Set(ultimas.map((c) => c.data.slice(0, 7))))
    for (const [id, c] of donosDoMes(m, hoje, cadastros)) if (porLancamento.has(c.id)) vinculadas.add(id);
  // A cobrança mais próxima pode ser do mês anterior, mesmo no primeiro mês do cadastro.
  const pagas = new Map<number, typeof lista[number]>();
  for (const [id, c] of casar(cadastros.filter((k) => vinculadas.has(k.id)), ultimas))
    pagas.set(id, porLancamento.get(c.id)!);
  return (mes: string) => {
    const fixas = cadastros.filter((k) => vale(k, mes));
    const candidatas = lista.filter((r) => deveCobrar(r) && !pagaCartaoNaProjecao(r, mes, cartoes));
    // O pagamento conhecido tem prioridade sobre a semelhança de nome e valor.
    const usadas = new Set(fixas.map((k) => pagas.get(k.id)));
    for (const k of fixas) {
      if (!k.texto || pagas.has(k.id)) continue;
      const pares = candidatas.filter((r) => !r.cartao && !usadas.has(r)).filter((r) => nomeDe(r.chave).includes(k.texto!))
        .map((r) => ({ r, d: Math.abs(r.valor - k.valor) })).sort((a, b) => a.d - b.d);
      if (pares[0] && pares[0].d <= k.valor * 0.25 && pares[0].d !== pares[1]?.d) usadas.add(pares[0].r);
    }
    const recorrentes = candidatas.filter((r) => !usadas.has(r));
    const aVir = recorrentes.filter((r) => r.a_lancar.slice(0, 7) <= mes);
    const manual = manuais(mes), previstas = (naoMandadas.get(mes) ?? 0) + manual.previstas;
    if (mes === hoje.slice(0, 7)) {
      // As já lançadas entram pelo gasto real. A marca sem lançamento só tira a conta da previsão.
      const donos = donosDoMes(mes, hoje, cadastros);
      const quitadas = new Set(db.prepare("SELECT compromisso_id FROM compromissos_pagos WHERE mes = ?").all(mes).map((m) => m.compromisso_id));
      for (const k of fixas) {
        const pagamento = donos.get(k.id);
        if (!pagamento) continue;
        const cobrada = porLancamento.get(pagamento.id);
        // O valor pode ter aproximado o pagamento da casa errada. Prefira o vínculo da recorrente.
        if (cobrada && pagas.has(k.id) && pagas.get(k.id) !== cobrada) {
          const outra = fixas.find((x) => x.texto === k.texto && !donos.has(x.id) && !quitadas.has(x.id) &&
            (!pagas.has(x.id) || pagas.get(x.id) === cobrada));
          if (outra) quitadas.add(outra.id);
        } else quitadas.add(k.id);
      }
      const pendentes = fixas.filter((k) => !quitadas.has(k.id));
      return { mes, parcelas: 0, previstas, recorrentes: somar([...pendentes, ...semAsQueEstaoACaminho(aVir)].map((r) => r.valor)),
        pagamentos: [...donos.values()].map((c) => c.id) };
    }
    const cobradas = recorrentes.flatMap((r) => r.cobrancas.filter((c) => c.data.startsWith(mes)));
    const doBanco = lancadas.all(...periodo(mes, "PF")) as { valor: number }[];
    return {
      mes, parcelas: Math.max(0, somar(doBanco.map((p) => p.valor)) + manual.lancadas),
      previstas,
      recorrentes: somar([...fixas, ...cobradas, ...aVir].map((r) => r.valor)),
    };
  };
}

app.get("/api/ritmo", async (req): Promise<Ritmo> => {
  const hoje = diaDeHoje(), mesAtual = hoje.slice(0, 7);
  const { mes } = z.object({ mes: z.string().regex(mesRe).default(mesAtual) }).parse(req.query);
  const situacao = mes === mesAtual ? "aberto" : mes < mesAtual ? "fechado" : "futuro";
  const historico = historicoPF(mesAtual);
  const { totais, inicio, anteriores, cats, orcado, esperada, origem, metas, teto } = reguaDoMes(mes, mesAtual, historico);
  const { entradas, saidas: lancadas, a_caminho } = totaisDoMes(mes, "PF");
  const pendentes = previstasPF(hoje, "0000-01");
  const previstas = situacao === "fechado" ? pendentes.get(mes) ?? 0 : 0;
  const saidas = lancadas + previstas;
  const analisado = inicio !== null && mes >= inicio;
  const futuro = situacao === "futuro" ? preverCompromissos(hoje)(mes) : null;

  const lista = situacao === "aberto" ? listarRecorrentes("PF", hoje) : [];
  const aberto = situacao === "aberto" ? preverCompromissos(hoje, lista)(mes) : null;
  const aVir = aberto ? aberto.recorrentes + aberto.previstas : 0;
  const cobrancasFixas = new Set(lista.filter((r) => r.status !== "ignorada").flatMap((r) => r.cobrancas.map((c) => c.id)));
  for (const id of aberto?.pagamentos ?? []) cobrancasFixas.add(id);
  if (aberto) for (const t of anteriores) for (const c of donosDoMes(t.mes, hoje).values()) cobrancasFixas.add(c.id);
  const gastoEntre = (de: string, ate: string, fixa?: boolean) =>
    somar((db.prepare(`SELECT l.id, COALESCE(l.total_parcelas, 0) AS parcelas, ${GASTO} AS gasto ${BASE_RESUMO}`).all(de, ate, "PF") as { id: string; parcelas: number; gasto: number | null }[])
      .filter((l) => fixa === undefined || fixa === (cobrancasFixas.has(l.id) || l.parcelas > 1 || l.id.startsWith("resto-")))
      .map((l) => l.gasto));
  const diasNoMes = diasDoMes(mes), dados_ate = ultimoDiaComDado(hoje), dia = diasComDado(mes, dados_ate);
  const parte = (fixa?: boolean) => ({
    gastoAteODia: gastoEntre(`${mes}-01`, dados_ate, fixa), jaLancado: gastoEntre(`${mes}-01`, fimDoMes(mes), fixa),
    depoisDoDia: anteriores.map((t) => gastoEntre(`${t.mes}-${String(dia + 1).padStart(2, "0")}`, fimDoMes(t.mes), fixa)),
  });
  const fixas = situacao === "aberto" ? gastoEntre(`${mes}-01`, fimDoMes(mes), true) + aVir : 0;
  const diaADia = situacao === "aberto" ? parte(false) : null;
  // a compra a caminho entra uma vez, depois da conta: não é ritmo que se repita
  const semACaminho = diaADia && projetarMes({ dia, diasNoMes, fixas, tudo: parte(), diaADia }), mais = a_caminho.total;
  const projecao = semACaminho && { min: semACaminho.min + mais, max: semACaminho.max + mais, media: semACaminho.media + mais };
  const dias = diasNoMes - Number(hoje.slice(8)) + 1; // contando hoje
  const livre = (teto ?? 0) - saidas - aVir;

  // Só no ritmo. Um mês pode ter apenas a parcela prevista, sem nenhum lançamento.
  const fechados = [...totais];
  for (const m of pendentes.keys()) {
    if (m < mesAtual && !totais.some((t) => t.mes === m)) fechados.push({ mes: m, entradas: 0, renda: 0, gasto: 0 });
  }
  const noFim = fechadosAntes(fechados, situacao === "fechado" ? somarMes(mes, 1) : mesAtual, MESES_ACUMULADO, inicio)
    .sort((a, b) => a.mes.localeCompare(b.mes));
  const previstasNoFim = somar(noFim.map((t) => pendentes.get(t.mes) ?? 0));
  const ganho = somar(noFim.map((t) => t.entradas)), gasto = somar(noFim.map((t) => t.gasto)) + previstasNoFim;

  const normalDe = normalPorCategoria(anteriores);
  const acima = situacao === "futuro" ? [] : gastosPorCategoria(mes, "PF")
    .flatMap(({ categoria_id, categoria, cor, total }) => {
      const normal = normalDe(categoria_id);
      return categoria_id === null || normal === null ? [] : [{ categoria_id, categoria, cor, gasto: total, normal, acima: total - normal }];
    })
    // dentro do próprio orçado não é culpado, mesmo acima do normal (o normal pode estar baixo por causa de reembolso)
    .filter((c) => c.acima > 0 && c.gasto > (cats.find((x) => x.categoria_id === c.categoria_id)?.planejado ?? 0))
    .sort((a, b) => b.acima - a.acima)
    .slice(0, 3);

  // contra a renda, não contra o teto: sem renda conhecida, passar do orçado é amarelo, não "estourando a renda"
  const contra = situacao === "aberto" ? { gasto: projecao?.media ?? saidas, renda: esperada } : situacao === "fechado" && analisado ? { gasto: saidas, renda: entradas } : null;

  return {
    mes, situacao, hoje, dados_ate, inicio, inicio_antes: historico.inicio_antes, analisado,
    renda: { esperada, origem, recebida: entradas, extra: esperada === null ? 0 : Math.max(0, entradas - esperada) },
    orcado, gasto: saidas, sobra: entradas - saidas, metas, teto, projecao,
    nao_apareceu: situacao === "aberto" ? naoApareceuPF(hoje) : [],
    a_caminho,
    comprometido: futuro && (futuro.parcelas + futuro.previstas + futuro.recorrentes),
    parcelas_previstas: futuro?.previstas ?? previstas,
    nivel: contra && nivelDo(contra.gasto, orcado, contra.renda, metas),
    falta_metas: contra ? faltaParaMetas(contra.gasto, contra.renda, metas) : 0,
    dia_a_dia: diaADia && {
      fixas, gasto: diaADia.jaLancado + mais, cabe: teto === null ? null : teto - fixas,
      projecao: projecao && { min: projecao.min - fixas, max: projecao.max - fixas, media: projecao.media - fixas },
    },
    por_dia: situacao === "aberto" && teto !== null ? { valor: Math.trunc(livre / dias), no_ritmo: projecao && Math.round((projecao.media - saidas) / dias), livre, dias, recorrentes: aVir } : null,
    acumulado: noFim.length ? {
      de: noFim[0].mes, ate: noFim.at(-1)!.mes, meses: noFim.length, entradas: ganho, gasto, sobra: ganho - gasto,
      ...(previstasNoFim > 0 && { parcelas_previstas: previstasNoFim }),
    } : null,
    acima,
    canceladas_cobradas: lista.flatMap((r) => (r.cobrou_depois ? [{ descricao: r.descricao, ...r.cobrou_depois }] : [])),
  };
});

// ---------------- análises (só PF; mesmos totais do Resumo) ----------------

const MESES_A_FRENTE = 12;

app.get("/api/analises", async (req): Promise<Analises> => {
  const hoje = diaDeHoje(), mesAtual = hoje.slice(0, 7);
  const { mes } = z.object({ mes: z.string().regex(mesRe).default(mesAtual) }).parse(req.query);
  const historico = historicoPF(mesAtual), { inicio } = historico;
  const naAnalise = (m: string) => inicio !== null && m >= inicio && m <= mesAtual;

  // mês a mês: o atual entra como "aberto" e fica fora do acumulado, porque a sobra dele ainda engana
  const orcado_hoje = reguaDoMes(mesAtual, mesAtual, historico).orcado;
  let acumulado = 0;
  const atual = historico.totais.filter((t) => t.mes === mesAtual && naAnalise(t.mes));
  const meses = [...fechadosAntes(historico.totais, mesAtual, MESES_ACUMULADO, inicio), ...atual].map((t) => {
    const aberto = t.mes === mesAtual, sobra = t.entradas - t.gasto, { orcado, metas } = reguaDoMes(t.mes, mesAtual, historico);
    if (!aberto) acumulado += sobra;
    return { mes: t.mes, aberto, entradas: t.entradas, gasto: t.gasto, orcado: orcado || null, metas: metas || null, sobra, acumulado: aberto ? null : acumulado };
  });

  // dia a dia: gasto acumulado do mês (no aberto, até o último dia com dado do banco) contra o mês anterior
  const regua = reguaDoMes(mes, mesAtual, historico), dados_ate = ultimoDiaComDado(hoje);
  const porDia = (m: string) => {
    const dias = db.prepare(`SELECT ${DATA_GASTO} AS data, SUM(${GASTO}) AS total ${BASE_RESUMO} GROUP BY 1`).all(...periodo(m, "PF")) as { data: string; total: number | null }[];
    const caminho = aCaminhoDoMes(m, "PF").cartoes.flatMap((c) => c.aumentos ?? []);
    let soma = 0;
    return Array.from({ length: m === mesAtual ? diasComDado(m, dados_ate) : diasDoMes(m) }, (_, i) =>
      (soma += (dias.find((d) => Number(d.data.slice(8)) === i + 1)?.total ?? 0) + somar(caminho.filter((a) => Number(a.dia.slice(8)) === i + 1).map((a) => a.soma))));
  };
  const mes_anterior = somarMes(mes, -1);

  // quem estourou: toda categoria com gasto, normal, mês passado ou orçado
  const gastoPor = (m: string) => new Map(gastosPorCategoria(m, "PF").map((g) => [g.categoria_id, g]));
  const doMes = gastoPor(mes), passado = naAnalise(mes_anterior) ? gastoPor(mes_anterior) : null;
  const normalDe = normalPorCategoria(regua.anteriores);
  const categorias = !naAnalise(mes) ? [] : regua.cats.filter((c) => c.grupo !== "renda").map(({ categoria_id, categoria, cor, grupo, planejado }) => ({
    categoria_id, categoria, cor, grupo,
    gasto: doMes.get(categoria_id)?.total ?? 0,
    normal: normalDe(categoria_id),
    mes_passado: passado ? (passado.get(categoria_id)?.total ?? 0) : null,
    orcado: planejado || null,
  })).filter((c) => c.gasto || c.normal || c.mes_passado || c.orcado);

  // já comprometido: o que já está lançado nos próximos meses (parcelas), as parcelas que o banco não mandou e as recorrentes, se continuarem
  const lista = listarRecorrentes("PF", hoje), prever = preverCompromissos(hoje, lista);
  const total_contas_proximo_mes = compromissosDoMes(somarMes(mesAtual, 1), hoje, lista, historico).total;
  const comprometido = Array.from({ length: MESES_A_FRENTE }, (_, i) => {
    const m = somarMes(mesAtual, i + 1);
    return { ...prever(m), esperada: reguaDoMes(m, mesAtual, historico).esperada };
  });

  return {
    mes, mes_atual: mesAtual, inicio, inicio_automatico: historico.inicio_automatico, inicio_definido: historico.inicio_definido, inicio_antes: historico.inicio_antes,
    meses, orcado_hoje: orcado_hoje || null,
    dia_a_dia: {
      dados_ate,
      dias: naAnalise(mes) ? porDia(mes) : [], anterior: naAnalise(mes_anterior) ? porDia(mes_anterior) : null, mes_anterior,
      ja_lancado: totaisDoMes(mes, "PF").saidas, // com as parcelas de data futura: é o gasto do Resumo e do Orçamento
      orcado: regua.orcado || null, esperada: regua.esperada, metas: regua.metas,
    },
    categorias, comprometido, total_contas_proximo_mes,
  };
});

/** Primeiro mês da análise (alarme e gráficos). null = volta ao automático. */
app.put("/api/analises/inicio", async (req): Promise<Ok> => {
  const { mes } = z.object({ mes: z.string().regex(mesRe).nullable() }).parse(req.body);
  if (mes === null) db.prepare("DELETE FROM config WHERE chave = 'inicio_analise'").run();
  else if (mes > diaDeHoje().slice(0, 7)) throw Object.assign(new Error("o mês inicial não pode ser no futuro"), { statusCode: 400 });
  else
    db.prepare("INSERT INTO config (chave, valor) VALUES ('inicio_analise', ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor").run(mes);
  return { ok: true };
});

// ---------------- recorrentes ----------------

const decisaoRecorrente = z.object({
  chave: z.string().min(1).max(300),
  valor: z.number().int().positive().max(1e12), // valor_chave da recorrente
  status: z.enum(["confirmada", "ignorada", "cancelada"]).nullable(), // null = volta a sugestão
});

/** A recorrente escolhida e a linha de `recorrencias` que é só dela: se já decidiu antes, é a mesma linha, mesmo que o valor tenha mudado. */
function acharRecorrente(d: { chave: string; valor: number }) {
  const hoje = diaDeHoje();
  const r = ouNaoEncontrado(pessoaPFPJ.options.flatMap((p) => listarRecorrentes(p, hoje)).find((x) => x.chave === d.chave && x.valor_chave === d.valor), "recorrente");
  return { r, linha: r.decisao ?? { chave: r.chave, valor: r.valor_chave } };
}

app.get("/api/recorrentes", async (req): Promise<Recorrente[]> => {
  const { pessoa } = z.object({ pessoa: pessoaPFPJ.default("PF") }).parse(req.query);
  return listarRecorrentes(pessoa, diaDeHoje());
});

app.put("/api/recorrentes", async (req): Promise<Ok> => {
  const d = decisaoRecorrente.parse(req.body), { linha } = acharRecorrente(d);
  // a data só muda se a decisão mudou: é dela que conta o "cobrou depois de cancelada"
  db.prepare(
    `INSERT INTO recorrencias (chave, valor_centavos, status) VALUES (?,?,?) ON CONFLICT(chave, valor_centavos) DO UPDATE SET
       proposta = NULL, status = excluded.status, decidido_em = CASE WHEN status = excluded.status THEN decidido_em ELSE excluded.decidido_em END`,
  ).run(linha.chave, linha.valor, d.status ?? "sugerida");
  return { ok: true };
});

/** O MCP só propõe: nada muda nos números até alguém aceitar (ou recusar) na tela, pelo PUT acima. */
app.post("/api/recorrentes/propostas", async (req): Promise<Ok> => {
  const d = decisaoRecorrente.parse(req.body), { r, linha } = acharRecorrente(d);
  if (r.status === d.status) throw Object.assign(new Error("a recorrente já está assim"), { statusCode: 409 });
  db.prepare(
    `INSERT INTO recorrencias (chave, valor_centavos, status, proposta) VALUES (?,?,?,?)
     ON CONFLICT(chave, valor_centavos) DO UPDATE SET proposta = excluded.proposta`,
  ).run(linha.chave, linha.valor, r.status ?? "sugerida", d.status ?? "sugerida");
  return { ok: true };
});

// ---------------- patrimônio ----------------

app.get("/api/patrimonio", async (req): Promise<Patrimonio> => patrimonio(z.object({ pessoa: pessoaPFPJ.default("PF") }).parse(req.query).pessoa));

const bem = z.object({ nome: z.string().trim().min(1).max(60), valor_centavos: z.number().int().min(-1e12).max(1e12) });
app.post("/api/bens", async (req): Promise<Bem> => {
  const d = bem.extend({ pessoa: pessoaPFPJ }).parse(req.body);
  const r = db.prepare("INSERT INTO bens (nome, valor_centavos, pessoa) VALUES (?,?,?) RETURNING *").get(d.nome, d.valor_centavos, d.pessoa) as unknown as Bem;
  registrarSaldos();
  return r;
});
app.patch("/api/bens/:id", async (req): Promise<Bem> => {
  const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
  const d = bem.partial().parse(req.body);
  const r = db.prepare("UPDATE bens SET nome = COALESCE(?, nome), valor_centavos = COALESCE(?, valor_centavos) WHERE id = ? RETURNING *")
    .get(d.nome ?? null, d.valor_centavos ?? null, id) as unknown as Bem | undefined;
  registrarSaldos();
  return ouNaoEncontrado(r, "bem");
});
app.delete("/api/bens/:id", async (req): Promise<Ok> => {
  const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
  return transacao(() => {
    // o id pode ser reaproveitado: nem a evolução nem a meta podem passar para outra linha
    db.prepare("DELETE FROM saldos_diarios WHERE origem = 'bem' AND ref_id = ?").run(String(id));
    db.prepare("UPDATE metas SET origem = NULL, ref_id = NULL WHERE origem = 'bem' AND ref_id = ?").run(String(id));
    db.prepare("DELETE FROM bens WHERE id = ?").run(id);
    return { ok: true };
  });
});

// ---------------- metas (só PF; as contas ficam em metas.ts) ----------------

const camposDaMeta = z.object({
  nome: z.string().trim().min(1).max(60),
  alvo: z.number().int().positive().max(1e12).nullable(),
  prazo: z.string().regex(mesRe).nullable(),
  medida: z.object({ origem: z.enum(["conta", "investimento", "bem"]), ref_id: z.string().min(1).max(200) }).nullable(),
  por_mes: z.number().int().min(0).max(1e11),
  mes: z.string().regex(mesRe), // o por_mes vale deste mês em diante
}).partial();

/** Confere a meta como ela vai ficar e grava. Meta encerrada não volta a pedir nada sem ser reaberta. */
function gravarMeta(atual: MetaLinha | undefined, tipo: MetaLinha["tipo"], d: z.infer<typeof camposDaMeta> & { encerrada?: boolean }): Meta {
  const hoje = diaDeHoje(), mesAtual = hoje.slice(0, 7);
  const m = {
    nome: d.nome ?? atual?.nome ?? "", alvo: d.alvo !== undefined ? d.alvo : (atual?.alvo ?? null), prazo: d.prazo !== undefined ? d.prazo : (atual?.prazo ?? null),
    ...(d.medida !== undefined ? { origem: d.medida?.origem ?? null, ref_id: d.medida?.ref_id ?? null } : { origem: atual?.origem ?? null, ref_id: atual?.ref_id ?? null }),
    encerrada_em: d.encerrada === undefined ? (atual?.encerrada_em ?? null) : d.encerrada ? (atual?.encerrada_em ?? mesAtual) : null,
  };
  if (tipo === "guardar" && (m.alvo ?? m.prazo ?? m.origem) !== null) throw erro400("meta de guardar por mês não tem alvo, prazo nem posição ligada");
  if (d.medida) {
    const p = posicoes("PF").find((x) => mesmaPosicao(x, m));
    // só na escolha: a dívida que já estava ligada pode ter chegado a zero
    if (p?.serve !== tipo) throw erro400(tipo === "quitar" ? "escolha um cartão ou dívida com saldo a pagar" : "escolha uma conta, investimento, cofrinho ou bem com saldo");
    if (tipo === "quitar" && d.alvo === undefined && (m.alvo === null || atual?.origem)) m.alvo = -p.valor; // sem tamanho digitado, ou dívida trocada: o de hoje
  }
  if (tipo === "juntar" && m.alvo === null) throw erro400("falta o alvo: quanto juntar");
  if (d.por_mes && m.encerrada_em) throw conflito("a meta está encerrada: reabra antes de definir o valor por mês");
  return transacao(() => {
    if (!m.encerrada_em && lerMetas(mesAtual).some((x) => x.id !== atual?.id && !x.encerrada_em && mesmaPosicao(x, m))) throw conflito("essa posição já mede outra meta: contaria o mesmo dinheiro duas vezes");
    const vals = [m.nome, m.alvo, m.prazo, m.origem, m.ref_id, m.encerrada_em];
    const { id } = (atual
      ? db.prepare("UPDATE metas SET nome = ?, alvo_centavos = ?, prazo = ?, origem = ?, ref_id = ?, encerrada_em = ? WHERE id = ? RETURNING id").get(...vals, atual.id)
      : db.prepare("INSERT INTO metas (nome, alvo_centavos, prazo, origem, ref_id, encerrada_em, tipo) VALUES (?,?,?,?,?,?,?) RETURNING id").get(...vals, tipo)) as { id: number };
    const pedir = (mes: string, valor: number) =>
      db.prepare("INSERT INTO metas_mensais (meta_id, mes, valor_centavos) VALUES (?,?,?) ON CONFLICT(meta_id, mes) DO UPDATE SET valor_centavos = excluded.valor_centavos").run(id, mes, valor);
    if (d.por_mes !== undefined) pedir(d.mes ?? mesAtual, d.por_mes);
    if (d.encerrada) {
      db.prepare("DELETE FROM metas_mensais WHERE meta_id = ? AND mes > ?").run(id, mesAtual);
      pedir(mesAtual, 0);
    }
    return listarMetas(d.mes ?? mesAtual, hoje).find((x) => x.id === id)!; // acabou de gravar
  });
}

app.get("/api/metas", async (req): Promise<Metas> => {
  const hoje = diaDeHoje(), todas = posicoes("PF");
  const { mes } = z.object({ mes: z.string().regex(mesRe).default(hoje.slice(0, 7)) }).parse(req.query);
  return { mes, total: metasDoMes(mes), metas: listarMetas(mes, hoje, todas), posicoes: todas.filter((p) => p.serve) };
});
app.post("/api/metas", async (req): Promise<Meta> => {
  const { tipo, ...d } = camposDaMeta.required({ nome: true }).extend({ tipo: z.enum(["guardar", "juntar", "quitar"]) }).parse(req.body);
  return gravarMeta(undefined, tipo, d);
});
const metaOu404 = (id: number) => ouNaoEncontrado(lerMetas(diaDeHoje().slice(0, 7)).find((m) => m.id === id), "meta");
app.patch("/api/metas/:id", async (req): Promise<Meta> => {
  const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
  const d = camposDaMeta.extend({ encerrada: z.boolean().optional() }).parse(req.body), atual = metaOu404(id);
  return gravarMeta(atual, atual.tipo, d);
});
/** Muda o veredito dos meses em que ela pedia algo: a tela só oferece para as encerradas. */
app.delete("/api/metas/:id", async (req): Promise<Ok> => {
  const { id } = metaOu404(z.object({ id: z.coerce.number().int() }).parse(req.params).id);
  db.prepare("DELETE FROM metas WHERE id = ?").run(id);
  return { ok: true };
});

// ---------------- categorias e regras ----------------

/** Gasto, renda ou transferência: é o que decide como a categoria entra no resumo (os três grupos de gasto contam igual). */
const tipoDoGrupo = (grupo: Grupo) => (grupo === "renda" || grupo === "transferencia" ? grupo : "gasto");

/** Com a contagem de tudo que aponta para a categoria, inclusive lançamento ignorado ou REMOVIDO. */
const listarCategorias = (): CategoriaComUsos[] =>
  (db.prepare(
    `SELECT c.*, (SELECT COUNT(*) FROM lancamentos WHERE categoria_id = c.id) AS lancamentos,
       (SELECT COUNT(*) FROM regras WHERE categoria_id = c.id) AS regras,
       (SELECT COUNT(*) FROM orcamentos WHERE categoria_id = c.id) AS orcamentos
     FROM categorias c ORDER BY grupo, nome`,
  ).all() as unknown as Omit<CategoriaComUsos, "tipo" | "usos" | "fixa">[])
    .map((c) => ({ ...c, tipo: tipoDoGrupo(c.grupo), usos: c.lancamentos + c.regras + c.orcamentos, fixa: NOMES_FIXOS.has(c.nome) }));
const categoriaOu404 = (id: number) => ouNaoEncontrado(listarCategorias().find((c) => c.id === id), "categoria");
const recusarNomeFixo = (nome: string) => {
  if (NOMES_FIXOS.has(nome)) throw conflito(`"${nome}" é usada pela categorização automática: não dá para apagar, renomear nem mudar de grupo`);
};

app.get("/api/categorias", async (): Promise<CategoriaComUsos[]> => listarCategorias());

const grupos = z.enum(GRUPOS);
app.post("/api/categorias", async (req): Promise<Categoria> => {
  const d = z.object({ nome: z.string().trim().min(1).max(40), grupo: grupos, cor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() }).parse(req.body);
  const r = db.prepare("INSERT INTO categorias (nome, grupo, cor) VALUES (?,?,?) RETURNING *").get(d.nome, d.grupo, d.cor ?? "#95a5a6") as unknown as Categoria;
  limparCacheCategorias();
  return r;
});
app.patch("/api/categorias/:id", async (req): Promise<Categoria> => {
  const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
  const d = z.object({ nome: z.string().trim().min(1).max(40).optional(), grupo: grupos.optional(), cor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() }).parse(req.body);
  const atual = categoriaOu404(id);
  if ((d.nome ?? atual.nome) !== atual.nome || (d.grupo ?? atual.grupo) !== atual.grupo) recusarNomeFixo(atual.nome);
  db.prepare("UPDATE categorias SET nome = COALESCE(?, nome), grupo = COALESCE(?, grupo), cor = COALESCE(?, cor) WHERE id = ?")
    .run(d.nome ?? null, d.grupo ?? null, d.cor ?? null, id);
  limparCacheCategorias();
  return db.prepare("SELECT * FROM categorias WHERE id = ?").get(id) as unknown as Categoria;
});
/** Só apaga categoria sem uso: regras e orçamentos têm ON DELETE CASCADE e sumiriam junto, em silêncio. */
app.delete("/api/categorias/:id", async (req): Promise<Ok> => {
  const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
  return transacao(() => {
    const c = categoriaOu404(id);
    recusarNomeFixo(c.nome);
    if (c.usos) throw conflito(`"${c.nome}" está em uso (lançamentos, regras ou orçamento): não dá para apagar`);
    db.prepare("DELETE FROM categorias WHERE id = ?").run(id);
    limparCacheCategorias();
    return { ok: true };
  });
});
/**
 * Leva lançamentos (a edição manual continua manual) e regras para o destino e apaga a origem. Só entre categorias do mesmo
 * tipo, para o total do mês não mudar. O orçamento da origem é perdido (cascade): fica o do destino.
 */
app.post("/api/categorias/:id/mesclar", async (req): Promise<Ok & { lancamentos: number; regras: number }> => {
  const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
  const { destino } = z.object({ destino: z.number().int() }).parse(req.body);
  return transacao(() => {
    const de = categoriaOu404(id), para = categoriaOu404(destino);
    if (de.id === para.id) throw conflito("escolha duas categorias diferentes");
    recusarNomeFixo(de.nome);
    if (de.tipo !== para.tipo) throw conflito("só dá para mesclar categorias do mesmo tipo: gasto, renda ou transferência");
    db.prepare("UPDATE lancamentos SET categoria_id = ?, atualizado_em = datetime('now','localtime') WHERE categoria_id = ?").run(para.id, de.id);
    db.prepare("UPDATE regras SET categoria_id = ? WHERE categoria_id = ?").run(para.id, de.id);
    db.prepare("DELETE FROM categorias WHERE id = ?").run(de.id);
    limparCacheCategorias();
    return { ok: true, lancamentos: de.lancamentos, regras: de.regras };
  });
});

app.get("/api/regras", async (): Promise<Regra[]> =>
  db.prepare(
    `SELECT r.*, c.nome AS categoria, COALESCE(ct.apelido, ct.nome) AS conta, (SELECT COUNT(*) FROM lancamentos WHERE regra_id = r.id) AS usos
     FROM regras r JOIN categorias c ON c.id = r.categoria_id LEFT JOIN contas ct ON ct.id = r.conta_id ORDER BY r.prioridade DESC, r.padrao`,
  ).all() as unknown as Regra[],
);
const alcanceRegra = z.object({
  padrao: z.string().trim().min(3).max(120), // texto curto demais pegaria quase tudo
  sentido: z.enum(["saida", "entrada"]).nullable().default(null), // nulo = os dois
  conta_id: uuid.nullable().default(null), // nulo = todas
});
app.get("/api/regras/previa", async (req): Promise<PreviaRegra> => {
  const { categoria_id, ...alcance } = alcanceRegra.extend({ categoria_id: z.coerce.number().int().optional() }).parse(req.query);
  return previaDaRegra(alcance, categoria_id);
});
/** Cria a regra; se já existe uma com o mesmo texto (maiúsculas não contam), sentido e conta, troca a categoria dela: é o Paulo corrigindo. */
app.post("/api/regras", async (req): Promise<RegraCriada> => {
  const d = alcanceRegra.extend({ categoria_id: z.number().int(), descricao: z.string().trim().max(200).optional(), prioridade: z.number().int().min(0).max(100).optional() }).parse(req.body);
  return transacao(() => {
    const atual = regraIgual(carregarRegras(), d); // em JS: o NOCASE do SQLite não vale para letra com acento
    const r = atual
      ? db.prepare("UPDATE regras SET categoria_id = ?, descricao = COALESCE(?, descricao), prioridade = COALESCE(?, prioridade) WHERE id = ? RETURNING *")
        .get(d.categoria_id, d.descricao ?? null, d.prioridade ?? null, atual.id)
      : db.prepare("INSERT INTO regras (padrao, sentido, conta_id, categoria_id, descricao, prioridade) VALUES (?,?,?,?,?,?) RETURNING *")
        .get(d.padrao, d.sentido, d.conta_id, d.categoria_id, d.descricao ?? null, d.prioridade ?? PRIORIDADE_PADRAO);
    return { regra: r as unknown as RegraLinha, recategorizados: reaplicarRegras().length };
  });
});
app.delete("/api/regras/:id", async (req): Promise<Ok & { recategorizados: number }> => {
  const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
  return transacao(() => {
    db.prepare("DELETE FROM regras WHERE id = ?").run(id);
    return { ok: true, recategorizados: reaplicarRegras().length }; // também limpa o regra_id de quem usava a regra
  });
});

app.get("/api/saude", async () => ({ ok: true }));

// ---------------- MCP por HTTP (conector remoto pelo túnel; o login é da Cloudflare Access) ----------------

// Sem sessão: um servidor e um transporte por pedido (mcp.ts fala com esta API por HTTP).
app.post("/mcp", async (req, reply) => {
  const servidor = criarServidor(`http://127.0.0.1:${env.porta}`);
  const transporte = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  reply.raw.on("close", () => {
    void transporte.close();
    void servidor.close();
  });
  reply.hijack();
  await servidor.connect(transporte);
  await transporte.handleRequest(req.raw, reply.raw, req.body);
});
// sem sessão não há fluxo GET nem sessão para encerrar (como no exemplo stateless do SDK)
const semSessao = async (_req: unknown, reply: FastifyReply) =>
  reply.code(405).header("allow", "POST").send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
app.get("/mcp", semSessao);
app.delete("/mcp", semSessao);

// ---------------- front compilado (npm run build && npm start) ----------------

if (fs.existsSync(env.webDist)) {
  await app.register(fastifyStatic, { root: env.webDist });
  app.setNotFoundHandler((req, reply) =>
    req.url.startsWith("/api/") ? reply.code(404).send({ erro: "rota não encontrada" }) : reply.sendFile("index.html"),
  );
}

await app.listen({ host: "127.0.0.1", port: env.porta });

if (env.syncAutoHoras > 0) {
  const automatica = () =>
    sincronizarAtualizados().then(
      (r) => r.length && (gravacoes++, app.log.info({ itens: r.map((x) => x.item_id), erros: r.filter((x) => x.erro).length }, "sincronização automática")),
      (e) => app.log.error(e, "sincronização automática falhou"), // rede fora ou Pluggy fora: tenta na próxima volta
    );
  void automatica(); // cobre o PC que ficou desligado
  setInterval(automatica, env.syncAutoHoras * 3_600_000).unref();
}
