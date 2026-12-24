import { agora, centavos, db, transacao } from "./db.js";
import { env } from "./env.js";
import { codigoDoBanco, dataDaParcela, type ParcelaDoBanco } from "./adaptadores.js";
import { conciliar, recriadas, trocarOficial } from "./antecipados.js";
import { carregarRegras, reaplicarRegras, sugerirCategoria } from "./categorizar.js";
import { registrarSaldos } from "./patrimonio.js";
import { ErroPluggy, pluggy, type PConta, type PInvestimento, type PItem, type PReserva, type PTransacao } from "./pluggy.js";
import type { ResultadoSync } from "./tipos.js";

/** Janela em que lançamentos que sumiram da Pluggy são removidos daqui (menor que a da busca: o que sumir por engano volta). */
const DIAS_CONFERENCIA = 60;

const diasAtras = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

export function salvarConexao(item: PItem) {
  db.prepare(
    `INSERT INTO conexoes (item_id, conector, conector_id, imagem_url, status, status_execucao, atualizado_pluggy)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(item_id) DO UPDATE SET conector=excluded.conector, conector_id=excluded.conector_id,
       imagem_url=excluded.imagem_url, status=excluded.status, status_execucao=excluded.status_execucao,
       atualizado_pluggy=excluded.atualizado_pluggy`,
  ).run(
    item.id,
    item.connector?.name ?? null,
    item.connector?.id ?? null,
    item.connector?.imageUrl ?? null,
    item.status ?? null,
    item.executionStatus ?? null,
    item.lastUpdatedAt ?? null,
  );
}

function parecePJ(conector: string | null, c: PConta) {
  const txt = `${conector ?? ""} ${c.name ?? ""} ${c.marketingName ?? ""}`.toLowerCase();
  return /empresa|\bpj\b|business|cnpj/.test(txt);
}

function salvarConta(itemId: string, conector: string | null, c: PConta) {
  const cd = c.creditData ?? {};
  db.prepare(
    `INSERT INTO contas (id, item_id, tipo, subtipo, nome, numero, instituicao, saldo_centavos, moeda,
       limite_centavos, limite_disponivel_centavos, fechamento, vencimento, pessoa, atualizado_em)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET tipo=excluded.tipo, subtipo=excluded.subtipo, nome=excluded.nome,
       numero=excluded.numero, instituicao=excluded.instituicao, moeda=excluded.moeda,
       saldo_centavos=COALESCE(excluded.saldo_centavos, saldo_centavos),
       limite_centavos=COALESCE(excluded.limite_centavos, limite_centavos),
       limite_disponivel_centavos=COALESCE(excluded.limite_disponivel_centavos, limite_disponivel_centavos),
       fechamento=excluded.fechamento, vencimento=excluded.vencimento,
       atualizado_em=COALESCE(excluded.atualizado_em, atualizado_em)`,
  ).run(
    c.id,
    itemId,
    c.type,
    c.subtype ?? null,
    c.marketingName || c.name || null,
    c.number ?? null,
    conector,
    centavos(c.balance),
    c.currencyCode ?? "BRL",
    centavos(cd.creditLimit),
    centavos(cd.availableCreditLimit),
    cd.balanceCloseDate?.slice(0, 10) ?? null,
    cd.balanceDueDate?.slice(0, 10) ?? null,
    // PF/PJ só é deduzido na criação (o UPDATE não mexe em pessoa); depois vale o que for marcado na tela
    parecePJ(conector, c) ? "PJ" : "PF",
    c.balance == null ? null : agora(), // de quando é o saldo: sem saldo novo, ficam o último e a data dele
  );
}

function salvarInvestimento(itemId: string, i: { id: string; nome: string | null; tipo: string | null; subtipo: string | null; saldo: number | null; bruto: PInvestimento | PReserva }) {
  db.prepare(
    `INSERT INTO investimentos (id, item_id, nome, tipo, subtipo, saldo_centavos, atualizado_em, bruto) VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET nome=excluded.nome, tipo=excluded.tipo, subtipo=excluded.subtipo,
       saldo_centavos=COALESCE(excluded.saldo_centavos, saldo_centavos), atualizado_em=excluded.atualizado_em, bruto=excluded.bruto`,
  ).run(i.id, itemId, i.nome, i.tipo, i.subtipo, i.saldo, agora(), JSON.stringify(i.bruto));
}

/**
 * Cofrinhos e caixinhas: vêm na própria conta, fora do `balance` e de /investments. Viram investimento de tipo RESERVA e id "conta:reserva".
 * O que saiu da lista foi esvaziado: vai a 0, sem apagar a linha (a evolução precisa dela). Assim, se o banco trocar os
 * identificadores, o total continua certo e só sobram linhas zeradas.
 * Sem lista e sem o "não tem" explícito (`hasReservedBalance: false`), o banco não informou: fica o último valor.
 */
function salvarReservas(itemId: string, c: PConta) {
  const { reservedBalances, hasReservedBalance } = c.bankData ?? {};
  const lista = reservedBalances?.length ? reservedBalances : hasReservedBalance === false ? [] : null;
  if (!lista) return;
  const prefixo = `${c.id}:`;
  for (const r of lista)
    salvarInvestimento(itemId, {
      id: prefixo + r.identification, nome: r.name?.trim() || "Reserva sem nome", tipo: "RESERVA", subtipo: null,
      saldo: centavos(r.availableAmounts?.reduce((soma, a) => soma + (a.amount ?? NaN), 0)), bruto: r, // faixa sem valor: fica o último
    });
  db.prepare(
    `UPDATE investimentos SET saldo_centavos = 0, atualizado_em = ?
     WHERE tipo = 'RESERVA' AND saldo_centavos <> 0 AND substr(id, 1, ?) = ? AND id NOT IN (SELECT value FROM json_each(?))`,
  ).run(agora(), prefixo.length, prefixo, JSON.stringify(lista.map((r) => prefixo + r.identification)));
}

/**
 * Valor com sinal a partir do tipo (DEBIT = saída), independente da convenção do banco.
 * null = tipo ou valor que não dá para ler: adivinhar o sinal transformaria gasto em renda.
 */
const valorComSinal = (t: PTransacao) => {
  const v = Math.abs(centavos(t.amountInAccountCurrency ?? t.amount) ?? NaN);
  if (!Number.isFinite(v)) return null;
  return t.type === "DEBIT" ? -v : t.type === "CREDIT" ? v : null;
};

function salvarTransacoes(lista: PTransacao[], regras: ReturnType<typeof carregarRegras>, banco: string | null) {
  const novos: string[] = [];
  let atualizados = 0;
  let recusados = 0;
  const existe = db.prepare("SELECT bruto FROM lancamentos WHERE id = ?");
  const inserir = db.prepare(
    `INSERT INTO lancamentos (id, conta_id, data, descricao_original, descricao, valor_centavos, tipo, status,
       categoria_pluggy, categoria_id, regra_id, comerciante, parcela, total_parcelas, fatura_id, mcc, bruto, atualizado_em)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, datetime('now','localtime'))`,
  );
  // atualização preserva o que é do usuário: descricao, categoria manual, notas, tags, ignorado
  // e a última categoria da Pluggy: fora do trial ela vem null, e reaplicarRegras descategorizaria tudo
  const atualizar = db.prepare(
    `UPDATE lancamentos SET data=?, descricao_original=?, valor_centavos=?, tipo=?, status=?,
       categoria_pluggy=COALESCE(?, categoria_pluggy), comerciante=?, parcela=?, total_parcelas=?, fatura_id=?, mcc=?, bruto=?, atualizado_em=datetime('now','localtime')
     WHERE id=?`,
  );
  for (const t of lista) {
    const valor = valorComSinal(t);
    if (valor === null) {
      recusados++; // continua na lista: se já estava na base, fica como estava e não é tido como sumido
      continue;
    }
    const original = (t.descriptionRaw || t.description || "").trim();
    const comerciante = t.merchant?.businessName || t.merchant?.name || null;
    const cc = t.creditCardMetadata ?? {};
    const comum = {
      data: t.date.slice(0, 10),
      valor,
      parcela: cc.installmentNumber ?? null,
      total: cc.totalInstallments ?? null,
      fatura: cc.billId ?? null,
      mcc: Number.isInteger(cc.payeeMCC) ? cc.payeeMCC! : null,
    };
    const bruto = JSON.stringify(t);
    const antes = existe.get(t.id) as { bruto: string } | undefined;
    if (antes) {
      atualizar.run(comum.data, original, comum.valor, t.type, t.status ?? null, t.category ?? null, comerciante,
        comum.parcela, comum.total, comum.fatura, comum.mcc, bruto, t.id);
      if (antes.bruto !== bruto) atualizados++; // relido sem mudança não conta
    } else {
      const s = sugerirCategoria({ descricao_original: original, categoria_pluggy: t.category, valor_centavos: comum.valor, conta_id: t.accountId }, regras, banco);
      inserir.run(t.id, t.accountId, comum.data, original, s.descricao || t.description || original, comum.valor,
        t.type, t.status ?? null, t.category ?? null, s.categoria_id, s.regra_id, comerciante, comum.parcela,
        comum.total, comum.fatura, comum.mcc, bruto);
      novos.push(t.id);
    }
  }
  return { novos, atualizados, recusados };
}

const DIA_DO_BANCO = "substr(json_extract(bruto, '$.date'), 1, 10)";
const DIA_DA_COMPRA = "substr(json_extract(bruto, '$.creditCardMetadata.purchaseDate'), 1, 10)";

/**
 * Põe cada parcela no dia que o adaptador do banco diz (só o que tem a peça). Parte sempre do `bruto`, então repetir não muda nada: roda na
 * subida, para o que já está na base, e a cada gravação da conta. Não mexe em `atualizado_em`, que removerSumidos compara.
 */
export function datarParcelas(contaId: string | null = null) {
  const linhas = db.prepare(
    `SELECT l.id, l.data, l.conta_id, l.parcela, l.total_parcelas, l.valor_centavos, l.status, cx.banco, ${DIA_DO_BANCO} AS dia, ${DIA_DA_COMPRA} AS compra,
       substr(json_extract(bruto, '$.creditCardMetadata.billForecastDate'), 1, 7) AS fatura
     FROM lancamentos l JOIN contas ct ON ct.id = l.conta_id JOIN conexoes cx ON cx.item_id = ct.item_id
     WHERE ct.tipo = 'CREDIT' AND l.total_parcelas > 1 AND l.parcela >= 1 AND l.bruto IS NOT NULL AND l.status IS NOT 'REMOVIDO' AND (? IS NULL OR l.conta_id = ?)`,
  ).all(contaId, contaId) as unknown as (ParcelaDoBanco & { id: string; data: string; banco: string | null })[];
  const gravar = db.prepare("UPDATE lancamentos SET data = ? WHERE id = ?");
  for (const l of linhas) {
    const data = dataDaParcela(l.banco)?.(l, linhas) ?? l.data;
    if (data !== l.data) gravar.run(data, l.id);
  }
}

/**
 * Dá para apagar o que não veio? Só se o banco entregou a lista inteira desta conta. OUTDATED, erro de login ou atualização
 * em andamento podem trazer só um pedaço, e sucesso parcial depende do produto que falhou (`statusDetail`; outro produto,
 * como investimentos, não impede). Na dúvida, não apaga: um repetido por uns dias é melhor que um gasto perdido.
 * O PARTIAL_SUCCESS aparece na documentação da Pluggy nos dois campos.
 */
function listaCompleta({ status, executionStatus, statusDetail }: PItem, c: PConta) {
  if (status === "UPDATED" && executionStatus === "SUCCESS") return true;
  const parcial = status === "PARTIAL_SUCCESS" || (status === "UPDATED" && executionStatus === "PARTIAL_SUCCESS");
  const veio = (p: "transactions" | "creditCards") => statusDetail?.[p]?.isUpdated === true;
  return parcial && veio("transactions") && (c.type !== "CREDIT" || veio("creditCards"));
}

/**
 * Quando a fatura fecha, a Pluggy pode apagar um lançamento e recriá-lo com outro id; sem isto, o antigo ficaria e
 * contaria em dobro. O que o Paulo editou passa para o substituto; sem substituto, o editado fica como REMOVIDO:
 * aparece na lista, não soma, e volta ao normal se o banco o devolver (o status vem do banco a cada sincronização).
 * Candidato a substituto: chegou nesta sincronização ou depois da última vez que o antigo veio (se a limpeza ficou parada,
 * ver listaCompleta), e o Paulo ainda não editou.
 * A oficial de um antecipado (ou que o Paulo disse não ser a dele) também procura substituto, para o par e o "não é esta" não se perderem, mas só
 * a recriada com certeza (`recriadas`): a compra parecida pode ser outra, de outro antecipado, e a soma dobraria.
 * Na parcela, valor e dia da compra bastam: ao confirmar, o banco pode mudar a data e a descrição juntas.
 * ponytail: substituto = mesma parcela e 2 de 3 entre valor, data e descrição; usar o providerId se isso errar com dados reais.
 */
function removerSumidos(contaId: string, de: string, lista: PTransacao[], novos: string[]) {
  if (!lista.length) return; // resposta vazia costuma ser falha do banco: não apaga nada
  const maisAntigo = lista.reduce((m, t) => (t.date < m ? t.date : m), lista[0].date).slice(0, 10);
  const limite = [de, diasAtras(DIAS_CONFERENCIA), maisAntigo].sort()[2];
  const sumidos = db.prepare(
    `SELECT id, data, descricao, descricao_original, valor_centavos, parcela, total_parcelas, ${DIA_DA_COMPRA} AS compra, categoria_id, categoria_manual, paga_conta_id, notas, tags, ignorado, atualizado_em,
       COALESCE(descricao,'') NOT IN (COALESCE(descricao_original,''), COALESCE(json_extract(bruto,'$.description'),'')) AS descricao_editada,
       EXISTS (SELECT 1 FROM antecipados WHERE oficial_id = lancamentos.id) AS tem_antecipado,
       EXISTS (SELECT 1 FROM antecipados_separados WHERE oficial_id = lancamentos.id) AS separado
     FROM lancamentos
     WHERE conta_id = ? AND data > ? AND bruto IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?))`,
  ).all(contaId, limite, JSON.stringify(lista.map((t) => t.id))) as {
    id: string; data: string; descricao: string; descricao_original: string; valor_centavos: number; parcela: number | null; total_parcelas: number | null; compra: string | null;
    categoria_id: number | null; categoria_manual: number; paga_conta_id: string | null; notas: string | null; tags: string; ignorado: number; atualizado_em: string | null;
    descricao_editada: number; tem_antecipado: number; separado: number;
  }[];
  const livres = new Set(lista.map((t) => t.id));
  const buscar = db.prepare(
    `SELECT id FROM lancamentos
     WHERE id IN (SELECT value FROM json_each(?)) AND (id IN (SELECT value FROM json_each(?)) OR criado_em > ?)
       AND NOT categoria_manual AND NOT ignorado AND notas IS NULL AND tags = '[]'
       AND id NOT IN (SELECT oficial_id FROM antecipados WHERE oficial_id IS NOT NULL AND conferir = 0)
       AND parcela IS ? AND ((valor_centavos = ?) + (data = ?) + (descricao_original = ?) >= 2
         OR (parcela IS NOT NULL AND valor_centavos = ? AND total_parcelas = ? AND ${DIA_DA_COMPRA} = ?))
     ORDER BY COALESCE(${DIA_DA_COMPRA} = ?, 0) DESC, (valor_centavos = ?) + (descricao_original = ?) DESC, abs(julianday(data) - julianday(?)) LIMIT 1`,
  );
  for (const s of sumidos) {
    if (s.categoria_manual || s.ignorado || s.notas || s.tags !== "[]" || s.descricao_editada || s.tem_antecipado || s.separado) {
      const par = buscar.get(JSON.stringify(s.tem_antecipado || s.separado ? recriadas(s.id, [...livres]) : [...livres]), JSON.stringify(novos), s.atualizado_em, s.parcela, s.valor_centavos, s.data,
        s.descricao_original, s.valor_centavos, s.total_parcelas, s.compra, s.compra, s.valor_centavos, s.descricao_original, s.data) as { id: string } | undefined;
      if (!par) {
        db.prepare("UPDATE lancamentos SET status = 'REMOVIDO' WHERE id = ?").run(s.id);
        continue;
      }
      livres.delete(par.id);
      db.prepare("UPDATE lancamentos SET notas = ?, tags = ?, ignorado = ? WHERE id = ?").run(s.notas, s.tags, s.ignorado, par.id);
      if (s.categoria_manual)
        db.prepare("UPDATE lancamentos SET categoria_id = ?, categoria_manual = 1, regra_id = NULL, paga_conta_id = ? WHERE id = ?").run(s.categoria_id, s.paga_conta_id, par.id);
      if (s.descricao_editada) db.prepare("UPDATE lancamentos SET descricao = ? WHERE id = ?").run(s.descricao, par.id);
      trocarOficial(s.id, par.id); // por último: pode passar a edição do antecipado para a nova
    }
    db.prepare("DELETE FROM lancamentos WHERE id = ?").run(s.id);
  }
}

/** 404 = conta ou banco sem o produto (o comum é vir lista vazia). Qualquer outro erro é falha. */
const semProduto = (e: unknown) => e instanceof ErroPluggy && e.status === 404;

const mensagem = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Busca na Pluggy e grava: item, contas, transações, faturas (cartões) e investimentos. */
export async function sincronizarItem(itemId: string, desde?: string): Promise<ResultadoSync> {
  const inicio = agora();
  const reg = db.prepare("INSERT INTO sincronizacoes (item_id, inicio) VALUES (?, ?)").run(itemId, inicio);
  const res: ResultadoSync = { item_id: itemId, conector: null, contas: 0, novos: 0, atualizados: 0, investimentos: 0 };
  const avisos: string[] = []; // o que não deu para ler, sem impedir o resto
  let recusados = 0;
  /** Faturas e investimentos: a falha não pode custar os lançamentos das outras contas, mas também não pode sumir. */
  const lerSePuder = async (oQue: string, ler: () => Promise<void>) => {
    try {
      await ler();
    } catch (e) {
      if (!semProduto(e)) avisos.push(`${oQue}: ${mensagem(e)}`);
    }
  };
  try {
    const item = await pluggy.item(itemId);
    salvarConexao(item);
    res.conector = item.connector?.name ?? null;

    const contas = await pluggy.contas(itemId);
    if (!contas.length && db.prepare("SELECT 1 FROM contas WHERE item_id = ?").get(itemId))
      throw new Error("A Pluggy não devolveu nenhuma conta deste banco; nada foi apagado. Se continuar, a autorização do MeuPluggy pode ter vencido (ver Problemas conhecidos no README)");
    transacao(() =>
      contas.forEach((c) => {
        salvarConta(itemId, res.conector, c);
        salvarReservas(itemId, c);
      }),
    );
    res.contas = contas.length;
    // o código pode não vir (nulo, ou conexão só de cartão): fica o último conhecido
    const { banco } = db.prepare("UPDATE conexoes SET banco = COALESCE(?, banco) WHERE item_id = ? RETURNING banco")
      .get(codigoDoBanco(contas), itemId) as { banco: string | null };

    const regras = carregarRegras();
    for (const c of contas) {
      // Relê a janela inteira: a Pluggy cria lançamentos com data passada e parcelas com data futura, então partir
      // do "último lançamento" deixaria buracos. São poucas páginas de 500.
      // A parcela que mudamos de mês ainda está na Pluggy com a data da compra: sem recuar até ela, pareceria ter sumido. Só importa a que
      // removerSumidos confere (o mesmo prazo): passado ele, a compra deixa de puxar a busca. O limite é na data da parcela, e não na da
      // compra, senão as últimas de uma compra em mais de 12x seriam apagadas.
      const { compra } = db.prepare(`SELECT date(MIN(${DIA_DO_BANCO}), '-1 day') AS compra FROM lancamentos WHERE conta_id = ? AND data > ? AND data > ${DIA_DO_BANCO}`)
        .get(c.id, diasAtras(DIAS_CONFERENCIA)) as { compra: string | null };
      const de = [desde ?? diasAtras(env.syncDiasIniciais), compra ?? "9999"].sort()[0];
      const lista: PTransacao[] = [];
      for await (const pagina of pluggy.transacoes(c.id, de)) lista.push(...pagina);
      // só grava com todas as páginas em mãos, numa transação: conta inteira ou nada
      const r = transacao(() => {
        const r = salvarTransacoes(lista, regras, banco);
        datarParcelas(c.id);
        if (listaCompleta(item, c)) removerSumidos(c.id, de, lista, r.novos);
        conciliar(c.id); // depois da limpeza: a oficial recriada já está no lugar
        return r;
      });
      res.novos += r.novos.length;
      res.atualizados += r.atualizados;
      recusados += r.recusados;
      if (c.type === "CREDIT") {
        await lerSePuder("Faturas não lidas", async () => {
          const faturas = await pluggy.faturas(c.id);
          transacao(() =>
            faturas.forEach((f) =>
              db.prepare(
                `INSERT INTO faturas (id, conta_id, vencimento, total_centavos, minimo_centavos, bruto) VALUES (?,?,?,?,?,?)
                 ON CONFLICT(id) DO UPDATE SET vencimento=excluded.vencimento, total_centavos=COALESCE(excluded.total_centavos, total_centavos),
                   minimo_centavos=excluded.minimo_centavos, bruto=excluded.bruto`,
              ).run(f.id, c.id, f.dueDate?.slice(0, 10) ?? null, centavos(f.totalAmount), centavos(f.minimumPaymentAmount), JSON.stringify(f)),
            ),
          );
        });
      }
    }

    await lerSePuder("Investimentos não lidos", async () => {
      const invs = await pluggy.investimentos(itemId);
      transacao(() =>
        invs.forEach((i) =>
          salvarInvestimento(itemId, { id: i.id, nome: i.name ?? null, tipo: i.type ?? null, subtipo: i.subtype ?? null, saldo: centavos(i.balance ?? i.amount), bruto: i }),
        ),
      );
      res.investimentos = invs.length;
    });

    if (recusados) avisos.unshift(`${recusados} ${recusados > 1 ? "lançamentos recusados" : "lançamento recusado"}: a Pluggy mandou tipo ou valor desconhecido`);
    if (avisos.length) res.erro = avisos.join(" · ");
    db.prepare("UPDATE conexoes SET ultimo_sync = ?, erro = ? WHERE item_id = ?").run(agora(), res.erro ?? null, itemId);
  } catch (e) {
    res.erro = [...avisos, mensagem(e)].join(" · ");
    db.prepare("UPDATE conexoes SET erro = ? WHERE item_id = ?").run(res.erro, itemId);
  }
  db.prepare("UPDATE sincronizacoes SET fim=?, contas=?, novos=?, atualizados=?, erro=? WHERE id=?").run(
    agora(), res.contas, res.novos, res.atualizados, res.erro ?? null, Number(reg.lastInsertRowid),
  );
  return res;
}

let fila: Promise<unknown> = Promise.resolve();

/** Sincroniza tudo (ou um item). Uma por vez: chamadas simultâneas entram na fila e cada uma recebe o próprio resultado. */
export function sincronizar(itemId?: string, desde?: string): Promise<ResultadoSync[]> {
  const execucao = fila.then(async () => {
    const ids = itemId
      ? [itemId]
      : (db.prepare("SELECT item_id FROM conexoes ORDER BY criado_em").all() as { item_id: string }[]).map((r) => r.item_id);
    const out: ResultadoSync[] = [];
    for (const id of ids) out.push(await sincronizarItem(id, desde));
    transacao(() => reaplicarRegras()); // o Pix no crédito só se resolve com as três pernas na base
    registrarSaldos();
    return out;
  });
  fila = execucao.catch(() => {});
  return execucao;
}

/**
 * Sincronização automática. O MeuPluggy atualiza cada banco 1x/dia e não aceita forçar: só vale buscar o item cuja
 * data de atualização na Pluggy mudou desde a última leitura, ou que ficou com erro (tenta de novo na próxima volta).
 */
export async function sincronizarAtualizados(): Promise<ResultadoSync[]> {
  const conexoes = db.prepare("SELECT item_id, atualizado_pluggy, erro FROM conexoes ORDER BY criado_em").all() as {
    item_id: string; atualizado_pluggy: string | null; erro: string | null;
  }[];
  const out: ResultadoSync[] = [];
  for (const c of conexoes) {
    const item = await pluggy.item(c.item_id);
    if (c.erro || (item.lastUpdatedAt ?? null) !== c.atualizado_pluggy) out.push(...(await sincronizar(c.item_id)));
  }
  return out;
}
