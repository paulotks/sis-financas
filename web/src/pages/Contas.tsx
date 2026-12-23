import { Fragment, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, dataCurta, dinheiro, mesAtual, mesCurto, porTipo, type Conta, type EdicaoContaManual, type Faltas } from "../lib/api";
import Patrimonio from "../components/Patrimonio";

export default function Contas() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["contas"], queryFn: api.contas });
  const editar = useMutation({
    mutationFn: ({ id, d }: { id: string; d: Parameters<typeof api.editarConta>[1] }) => api.editarConta(id, d),
    onSuccess: () => qc.invalidateQueries(),
  });
  const [mostrarOcultas, setMostrarOcultas] = useState(false);
  const contas = (q.data?.contas ?? []).filter((c) => mostrarOcultas || !c.oculta);
  // reserva zerada fica na base (a evolução precisa), mas não na tela; a de conta respondida com "não", também não
  const usaReservas = new Map(q.data?.contas.map((c) => [c.id, c.usa_reservas]));
  const investimentos = (q.data?.investimentos ?? []).filter(
    (i) => (mostrarOcultas || !i.oculta) && !(i.tipo === "RESERVA" && (!i.saldo_centavos || usaReservas.get(i.conta_id!) === 0)),
  );
  const reservado = (c: Conta) => (q.data?.investimentos ?? []).reduce((s, i) => s + (i.conta_id === c.id ? i.saldo_centavos ?? 0 : 0), 0);
  const perguntar = contas.filter((c) => !c.oculta && c.usa_reservas === null && reservado(c));
  const [nova, setNova] = useState(false);

  if (q.isLoading) return <section><h1>Contas e cartões</h1><p className="mudo">Carregando…</p></section>;

  return (
    <section>
      <header className="topo">
        <h1>Contas e cartões</h1>
        <label className="check">
          <input type="checkbox" checked={mostrarOcultas} onChange={(e) => setMostrarOcultas(e.target.checked)} /> Mostrar ocultas
        </label>
        <button className="botao secundario" aria-expanded={nova} onClick={() => setNova(!nova)}>{nova ? "Fechar" : "Nova conta manual"}</button>
      </header>
      {nova && <NovaContaManual onCriada={() => setNova(false)} />}
      {q.data && q.data.contas.length === 0 && (
        <p className="mudo">Nenhuma conta ainda. <Link to="/conexoes">Conecte um banco</Link> ou crie uma conta manual.</p>
      )}

      {(q.error ?? editar.error) && <div className="aviso erro flutuante" role="alert">{(q.error ?? editar.error)!.message}</div>}

      {perguntar.length > 0 && (
        <div className="aviso">
          O banco informou dinheiro guardado em {perguntar.map((c) => c.apelido ?? c.nome).join(" e ")}. Responda no cartão da conta se você usa
          cofrinho ou caixinha ali: até lá, não entra no patrimônio.
        </div>
      )}

      <Patrimonio />

      {(["PF", "PJ"] as const).map((pessoa) => {
        const doGrupo = contas.filter((c) => c.pessoa === pessoa);
        if (!doGrupo.length) return null;
        return (
          <div key={pessoa}>
            <h2>{pessoa === "PF" ? "Pessoa física" : "Empresa (PJ)"}</h2>
            {porTipo(doGrupo).map(([titulo, daSecao]) => (
              <Fragment key={titulo}>
                <h3>{titulo}</h3>
                <div className="grade-contas">
                  {daSecao.map((c) => (
                    <CartaoConta key={c.id} c={c} reservado={reservado(c)} onEditar={(d) => editar.mutate({ id: c.id, d })} />
                  ))}
                </div>
              </Fragment>
            ))}
          </div>
        );
      })}

      {investimentos.length > 0 && (
        <>
          <h2>Investimentos e cofrinhos</h2>
          <div className="tabela-wrap">
          <table className="tabela compacta estreita">
            <tbody>
              {investimentos.map((i) => (
                <tr key={i.id}>
                  <td>{i.nome}</td>
                  <td className="mudo">
                    {i.tipo === "RESERVA" ? `${i.conta} · cofrinho ou caixinha${usaReservas.get(i.conta_id!) === null ? " · não soma ainda" : ""}` : `${i.conector} · ${i.tipo}`}
                  </td>
                  <td className="num">{dinheiro(i.saldo_centavos)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </>
      )}
    </section>
  );
}

/** Fechado: são meses passados, e o que o banco não mandou não volta. */
function FaturasComFalta({ f }: { f: Faltas }) {
  const n = f.faturas.reduce((s, l) => s + l.qtd, f.sem_fatura.length);
  if (!n) return null;
  const falta = f.sem_fatura.length > 0 || f.faturas.some((l) => l.diferenca > 0);
  const mes = (dia: string) => mesCurto(dia.slice(0, 7));
  return (
    <details className="faltas">
      <summary className="alerta">⚠ {n === 1 ? "1 fatura não bate" : `${n} faturas não batem`} com os lançamentos</summary>
      <ul>
        {f.faturas.map((l) => (
          <li key={l.de}>
            {l.qtd === 1 ? `Fatura de ${mes(l.de)}` : `Faturas de ${mes(l.de)} a ${mes(l.ate)}`}:{" "}
            {l.diferenca > 0 ? <>faltam <b>{dinheiro(l.diferenca)}</b></> : <>os lançamentos passam <b>{dinheiro(-l.diferenca)}</b> do total</>}
            {l.qtd > 1 && " em cada (costuma ser uma parcela que o banco não mandou)"}.
          </li>
        ))}
        {f.sem_fatura.map((p) => (
          <li key={p.data}>Pagamento de <b>{dinheiro(p.valor)}</b> em {dataCurta(p.data)}: a fatura e as compras dela não vieram.</li>
        ))}
      </ul>
      <p className="mudo">
        Faturas pelo mês do vencimento.{falta && " O que falta não foi mandado pelo banco: o gasto daqueles meses é maior que o mostrado."}
      </p>
    </details>
  );
}

function CartaoConta({ c, reservado, onEditar }: { c: Conta; reservado: number; onEditar: (d: Parameters<typeof api.editarConta>[1]) => void }) {
  const atual = c.apelido ?? c.nome ?? "";
  const [apelido, setApelido] = useState(atual);
  useEffect(() => setApelido(atual), [atual]);
  const salvarApelido = () => {
    const v = apelido.trim();
    if (v !== atual) onEditar({ apelido: v || null });
    if (!v) setApelido(c.nome ?? ""); // vazio volta ao nome do banco
  };
  const credito = c.tipo === "CREDIT", manual = c.item_id === null;
  const qc = useQueryClient();
  const apagar = useMutation({
    mutationFn: async () => {
      const v = await api.oQueApagarConta(c.id);
      const leva = v.lancamentos ? ` com ${v.lancamentos === 1 ? "1 lançamento" : `${v.lancamentos} lançamentos`} (${dinheiro(v.total)})` : ", que não tem lançamentos";
      if (!confirm(`Apagar ${atual}${leva}? Os pagamentos marcados para ela voltam ao automático. Não dá para desfazer.`)) return;
      await api.apagarContaManual(c.id, v);
      qc.removeQueries({ queryKey: ["candidatosDoCartao", c.id] }); // aberta, a lista pediria de novo a conta que já não existe
      await qc.invalidateQueries();
    },
  });
  // sem o disponível não dá para saber o uso; a conta fica em centavos até o fim para 80% e 100% saírem exatos
  const usado =
    credito && c.limite_centavos && c.limite_disponivel_centavos !== null
      ? Math.floor(((c.limite_centavos - c.limite_disponivel_centavos) * 100) / c.limite_centavos)
      : null;
  const nivel = usado === null || usado < 80 ? "" : usado < 100 ? "perto" : "estourou";

  return (
    <div className={`conta ${c.oculta ? "oculta" : ""}`}>
      <div className="conta-topo">
        {c.imagem_url && <img src={c.imagem_url} alt="" width={28} height={28} onError={(e) => (e.currentTarget.style.display = "none")} />}
        <input
          className="editavel titulo"
          value={apelido}
          onChange={(e) => setApelido(e.target.value)}
          onBlur={salvarApelido}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          aria-label={`Nome de ${c.nome ?? "conta"}`}
          autoComplete="off"
          title="Toque para renomear"
        />
      </div>
      {manual ? (
        <>
          <small className="mudo">{credito ? "Cartão" : "Carteira"} manual, fora do Open Finance · não entra no patrimônio</small>
          {credito ? <DadosDoCartaoManual c={c} /> : <strong className={(c.saldo_lancado_centavos ?? 0) < 0 ? "neg" : ""}>{dinheiro(c.saldo_lancado_centavos)}</strong>}
        </>
      ) : (
        <>
          <small className="mudo">
            {credito ? "Cartão" : "Conta"} {c.numero ? `· ${c.numero}` : ""} {c.apelido && c.nome ? `· ${c.nome}` : ""}
          </small>
          <strong className={credito ? "neg" : ""}>{dinheiro(c.saldo_centavos)}</strong>
        </>
      )}
      {credito && !manual && (
        <>
          {usado !== null && <div className={`barra ${nivel}`}><span style={{ width: `${Math.min(100, usado)}%` }} /></div>}
          {nivel && <small className={nivel === "perto" ? "alerta" : "neg"}>⚠ {usado}% do limite usado</small>}
          <small className="mudo">
            Limite {dinheiro(c.limite_centavos)} · disponível {dinheiro(c.limite_disponivel_centavos)}
            {c.vencimento && ` · vence ${dataCurta(c.vencimento)}`}
          </small>
          {!!c.faltas?.nao_apareceu && (
            <small className="alerta">⚠ Até {dinheiro(c.faltas.nao_apareceu)} já contam no limite e ainda não apareceram nos lançamentos. Não soma no gasto (as compras a caminho estão no Resumo).</small>
          )}
          {c.faltas && <FaturasComFalta f={c.faltas} />}
        </>
      )}
      {(reservado !== 0 || c.usa_reservas !== null) && (
        <div className="acoes">
          <small className={c.usa_reservas === null ? "alerta" : "mudo"}>
            O banco informa {dinheiro(reservado)} guardado. Usa cofrinho ou caixinha aqui?
          </small>
          <div className="segmentado pequeno" role="group" aria-label="Usa cofrinho ou caixinha nesta conta?">
            {([1, 0] as const).map((v) => (
              <button
                key={v}
                className={c.usa_reservas === v ? "ativo" : ""}
                aria-pressed={c.usa_reservas === v}
                onClick={() =>
                  c.usa_reservas !== v &&
                  (!v || confirm(`Somar ${dinheiro(reservado)} ao patrimônio? Se esse dinheiro já está em "Bens e dívidas (à mão)", zere a linha de lá hoje mesmo: senão conta em dobro.`)) &&
                  onEditar({ usa_reservas: !!v })
                }
              >
                {v ? "Sim" : "Não"}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="acoes">
        <Link to={`/lancamentos?conta=${c.id}${c.pessoa === "PJ" ? "&pessoa=PJ" : ""}`}>Ver lançamentos</Link>
        <div className="segmentado pequeno">
          {(["PF", "PJ"] as const).map((p) => (
            <button key={p} className={c.pessoa === p ? "ativo" : ""} aria-pressed={c.pessoa === p}
              onClick={() => c.pessoa !== p && confirm(`Passar ${atual} para ${p === "PJ" ? "a empresa (PJ)? Sai do orçamento da casa e dos totais de PF" : "pessoa física (PF)? Entra no orçamento da casa e nos totais de PF"}, em todos os meses.`) && onEditar({ pessoa: p })}>{p}</button>
          ))}
        </div>
        <button className="link mudo" aria-label={`${c.oculta ? "Mostrar" : "Ocultar"} ${atual}`} onClick={() => onEditar({ oculta: !c.oculta })}>
          {c.oculta ? "Mostrar" : "Ocultar"}
        </button>
        {manual && <button className="link mudo" aria-label={`Apagar ${atual}`} disabled={apagar.isPending} onClick={() => apagar.mutate()}>Apagar</button>}
      </div>
      {apagar.error && <small className="neg" role="alert">{apagar.error.message}</small>}
    </div>
  );
}

/** Cartão ou carteira fora do Open Finance. No cartão, o vencimento, o fechamento e o começo; o vínculo do pagamento se acha depois. */
function NovaContaManual({ onCriada }: { onCriada: () => void }) {
  const qc = useQueryClient();
  const [tipo, setTipo] = useState<"cartao" | "carteira">("cartao");
  const [nome, setNome] = useState(""), [pessoa, setPessoa] = useState<"PF" | "PJ">("PF");
  const [vence, setVence] = useState(""), [fecha, setFecha] = useState(""), [comeca, setComeca] = useState(mesAtual());
  const pronto = !!nome.trim() && (tipo === "carteira" || (diaOk(vence) && diaOk(fecha) && /^\d{4}-\d{2}$/.test(comeca)));
  const criar = useMutation({
    mutationFn: () =>
      api.criarContaManual({ nome: nome.trim(), tipo, pessoa, ...(tipo === "cartao" && { dia_vencimento: lerDia(vence), dia_fechamento: lerDia(fecha), comeca_em: comeca }) }),
    onSuccess: () => (qc.invalidateQueries(), onCriada()),
  });
  return (
    <form className="painel nova-conta" onSubmit={(e) => (e.preventDefault(), pronto && criar.mutate())}>
      <div className="linha-form">
        <div className="segmentado" role="group" aria-label="Tipo">
          {(["cartao", "carteira"] as const).map((t) => (
            <button type="button" key={t} className={tipo === t ? "ativo" : ""} aria-pressed={tipo === t} onClick={() => setTipo(t)}>{t === "cartao" ? "Cartão" : "Carteira (VA, VR)"}</button>
          ))}
        </div>
        <div className="segmentado" role="group" aria-label="Pessoa">
          {(["PF", "PJ"] as const).map((p) => (
            <button type="button" key={p} className={pessoa === p ? "ativo" : ""} aria-pressed={pessoa === p} onClick={() => setPessoa(p)}>{p}</button>
          ))}
        </div>
      </div>
      <div className="linha-form">
        <input className="campo" name="manual-nome" aria-label="Nome" placeholder={tipo === "cartao" ? "Nome do cartão" : "Nome (vale-refeição…)"} maxLength={60} value={nome} onChange={(e) => setNome(e.target.value)} />
        {tipo === "cartao" && (
          <>
            <input className="campo num dia" name="manual-vence" aria-label="Dia do vencimento" type="number" min={1} max={31} placeholder="Vence" value={vence} aria-invalid={!diaOk(vence)} onChange={(e) => setVence(e.target.value)} />
            <input className="campo num dia" name="manual-fecha" aria-label="Dia do fechamento" type="number" min={1} max={31} placeholder="Fecha" value={fecha} aria-invalid={!diaOk(fecha)} onChange={(e) => setFecha(e.target.value)} />
            <label className="mudo pequeno">Começa em <input className="campo" name="manual-comeca" type="month" value={comeca} onChange={(e) => setComeca(e.target.value)} /></label>
          </>
        )}
        <button className="botao" disabled={!pronto || criar.isPending}>Criar</button>
      </div>
      {criar.error && <div className="aviso erro" role="alert">{criar.error.message}</div>}
      <p className="mudo pequeno">
        {tipo === "cartao"
          ? "Os lançamentos dele somam em tudo, menos no patrimônio (a dívida continua em Bens). “Começa em” é o primeiro mês com as compras lançadas: dele em diante, o Pix que paga a fatura sai do gasto, para não contar duas vezes. Depois de criar, ache esse pagamento em “Buscar pagamentos”."
          : "A carga do benefício entra como entrada numa categoria de renda; as compras, como saídas. Somam em tudo, menos no patrimônio."}
      </p>
    </form>
  );
}

const diaOk = (t: string) => t === "" || (Number.isInteger(Number(t)) && Number(t) >= 1 && Number(t) <= 31);
const lerDia = (t: string) => (t === "" ? null : Number(t));

/** Dias, começo e o texto do pagamento vinculado, editados no próprio cartão. */
function DadosDoCartaoManual({ c }: { c: Conta }) {
  const qc = useQueryClient();
  const salvar = useMutation({ mutationFn: (d: EdicaoContaManual) => api.editarContaManual(c.id, d), onSettled: () => qc.invalidateQueries() });
  const [buscar, setBuscar] = useState(false);
  const campoDia = (rotulo: string, chave: "dia_vencimento" | "dia_fechamento") => (
    <label>
      {rotulo}{" "}
      <input
        key={c[chave] ?? ""}
        className="editavel num dia"
        name={chave}
        type="number"
        min={1}
        max={31}
        placeholder="—"
        aria-label={`${rotulo} de ${c.nome}`}
        defaultValue={c[chave] ?? ""}
        onBlur={(e) => {
          const v = lerDia(e.target.value);
          if (v !== c[chave] && diaOk(e.target.value)) salvar.mutate({ [chave]: v });
        }}
      />
    </label>
  );
  return (
    <div className="manual">
      <small className="mudo linha-manual">
        {campoDia("Vence dia", "dia_vencimento")}
        {campoDia("fecha dia", "dia_fechamento")}
        <label>
          começa em{" "}
          <input key={c.comeca_em} className="editavel" name="comeca_em" type="month" aria-label={`Começa em, de ${c.nome}`} defaultValue={c.comeca_em ?? ""}
            onBlur={(e) => /^\d{4}-\d{2}$/.test(e.target.value) && e.target.value !== c.comeca_em && salvar.mutate({ comeca_em: e.target.value })} />
        </label>
      </small>
      <small className="mudo linha-manual">
        <label>
          Pagamento acha por{" "}
          <input
            key={c.texto_pagamento ?? ""}
            className="editavel"
            name="texto_pagamento"
            aria-label={`Texto do pagamento de ${c.nome}`}
            placeholder="sem vínculo"
            maxLength={100}
            defaultValue={c.texto_pagamento ?? ""}
            onBlur={(e) => e.target.value.trim() !== (c.texto_pagamento ?? "") && salvar.mutate({ texto_pagamento: e.target.value.trim() || null })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
        </label>
        <button className="link" aria-expanded={buscar} onClick={() => setBuscar(!buscar)}>{buscar ? "Fechar" : "Buscar pagamentos"}</button>
      </small>
      {!c.texto_pagamento && <small className="alerta">⚠ Sem o vínculo, o Pix que paga a fatura conta como gasto junto com as compras.</small>}
      {salvar.error && <small className="neg" role="alert">{salvar.error.message}</small>}
      {buscar && <PagamentosDoCartao c={c} onUsar={(texto) => salvar.mutate({ texto_pagamento: texto })} />}
    </div>
  );
}

/** Saídas de conta dos últimos 3 meses: as que lembram o nome do cartão primeiro; a busca acha a que vem com outro nome. */
function PagamentosDoCartao({ c, onUsar }: { c: Conta; onUsar: (texto: string) => void }) {
  const q = useQuery({ queryKey: ["candidatosDoCartao", c.id], queryFn: () => api.candidatosDoCartao(c.id) });
  const [filtro, setFiltro] = useState(""), [todos, setTodos] = useState(false);
  const f = filtro.trim().toLowerCase();
  const lista = (q.data ?? []).filter((x) => x.nome.length >= 3 && (!f || x.descricao.toLowerCase().includes(f) || x.nome.includes(f)));
  return (
    <div className="fatura-aberta">
      <p className="mudo pequeno">
        Saídas de conta (não de cartão) dos últimos 3 meses; as que lembram “{c.apelido ?? c.nome}” vêm primeiro. Escolha a que paga a fatura: o nome
        dela vai para “acha por”, e do “começa em” em diante ela sai do gasto. Se a loja cobra com outro nome, procure aqui. Não cria regra de categoria.
      </p>
      <input className="campo" name="procurar" type="search" aria-label="Procurar pagamento" placeholder="Procurar…" value={filtro} onChange={(e) => setFiltro(e.target.value)} />
      {q.isLoading && <p className="mudo pequeno">Carregando…</p>}
      {q.error && <div className="aviso erro">{q.error.message}</div>}
      {q.data && lista.length === 0 && <p className="mudo pequeno">Nenhuma saída de conta encontrada.</p>}
      <ul>
        {(todos ? lista : lista.slice(0, 10)).map((x) => (
          <li key={x.id}>
            <span>{dataCurta(x.data)} · {x.descricao} <span className="mudo">{x.conta}{x.casa && " · já vinculado"}</span></span>
            <span className="num">
              {dinheiro(x.valor)}{" "}
              <button className="botao secundario" disabled={x.nome === c.texto_pagamento} aria-label={`Usar ${x.descricao}, ${dinheiro(x.valor)}`} onClick={() => onUsar(x.nome)}>
                {x.nome === c.texto_pagamento ? "Em uso" : "Usar"}
              </button>
            </span>
          </li>
        ))}
      </ul>
      {!todos && lista.length > 10 && <button className="botao secundario" onClick={() => setTodos(true)}>Mostrar todas ({lista.length})</button>}
    </div>
  );
}

