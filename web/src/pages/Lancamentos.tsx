import { Fragment, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, dataCurta, dinheiro, hoje, lerDinheiro, mesAtual, mesCurto, nomePluggy, porTipo, type Categoria, type Conta, type EdicaoLancManual, type Lancamento } from "../lib/api";
import { AcoesAntecipado, FormAntecipado } from "../components/Antecipado";
import ComprasDoEstorno from "../components/ComprasDoEstorno";
import OferecerRegra from "../components/OferecerRegra";
import SelectCategoria from "../components/SelectCategoria";
import SeletorMes from "../components/SeletorMes";

export default function Lancamentos() {
  const [params, setParams] = useSearchParams();
  const mes = params.get("mes") ?? mesAtual();
  const filtros = {
    mes: params.get("todos") ? undefined : mes,
    conta: params.get("conta") ?? undefined,
    categoria: params.get("categoria") ? Number(params.get("categoria")) : undefined,
    busca: params.get("busca") ?? undefined,
    pendentes: params.get("pendentes") === "1",
    estornos: params.get("estornos") === "1",
    sem_parcelas_antigas: params.get("parcelas") === "novas",
    antecipados: params.get("antecipados") === "1",
    pessoa: params.get("pessoa") ?? "PF",
  };
  const set = (k: string, v: string | null) => {
    const p = new URLSearchParams(params);
    if (v === null || v === "") p.delete(k);
    else p.set(k, v);
    // uma conta específica é de PF ou de PJ: ao trocar, ela sai do filtro (a lista ficaria vazia sem explicação)
    if (k === "pessoa" && !["contas", "cartoes"].includes(p.get("conta") ?? "")) p.delete("conta");
    setParams(p, { replace: true });
  };

  // o campo acompanha a URL (voltar, links) sem perder o foco
  const campoBusca = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (campoBusca.current) campoBusca.current.value = filtros.busca ?? "";
  }, [filtros.busca]);

  const [oferta, setOferta] = useState<Lancamento | null>(null); // acabou de ter a categoria corrigida: oferece a regra
  const [estorno, setEstorno] = useState<string | null>(null); // crédito com as compras candidatas abertas
  const [aviso, setAviso] = useState<string | null>(null);
  useEffect(() => {
    if (!aviso) return;
    const t = setTimeout(() => setAviso(null), 3500);
    return () => clearTimeout(t);
  }, [aviso]);

  const qc = useQueryClient();
  const chave = ["lancamentos", filtros];
  const lista = useQuery({ queryKey: chave, queryFn: () => api.lancamentos(filtros) });
  // chave própria: depois de uma edição a lista não recarrega, e o rodapé sim
  const totais = useQuery({ queryKey: ["totaisLancamentos", filtros], queryFn: () => api.totaisLancamentos(filtros), placeholderData: keepPreviousData });
  const categorias = useQuery({ queryKey: ["categorias"], queryFn: api.categorias });
  const contas = useQuery({ queryKey: ["contas"], queryFn: api.contas });
  const grupos = porTipo((contas.data?.contas ?? []).filter((c) => c.pessoa === filtros.pessoa));
  const manuais = (contas.data?.contas ?? []).filter((c) => c.item_id === null);
  const cartoesManuais = manuais.filter((c) => c.tipo === "CREDIT");
  const pagamentoDeFatura = categorias.data?.find((c) => c.nome === "Pagamento de fatura")?.id;
  /** Saída de conta conectada (não cartão): pode ser o pagamento de um cartão manual (marca avulsa). */
  const podePagarCartao = (l: Lancamento) => cartoesManuais.length > 0 && !l.manual && l.conta_tipo !== "CREDIT" && l.valor_centavos < 0;
  const [marca, setMarca] = useState<Lancamento | null>(null); // acabou de virar Pagamento de fatura: de qual cartão manual?
  const cartoesAntecipaveis = (contas.data?.contas ?? []).filter((c) => c.aceita_antecipado && !c.oculta);
  const [novo, setNovo] = useState(false);
  const [antecipar, setAntecipar] = useState(false);
  const [editando, setEditando] = useState<string | null>(null); // lançamento manual com o formulário aberto
  // lançamento manual criado, editado ou apagado: tudo pode mudar (totais, regras, recorrentes)
  const recarregar = () => qc.invalidateQueries();
  const apagar = useMutation({
    mutationFn: async (l: Lancamento) => {
      if (!confirm(`Apagar “${l.descricao}” de ${dinheiro(l.valor_centavos)} em ${dataCurta(l.data)}? Não dá para desfazer.`)) return;
      await api.apagarLancManual(l);
      setAviso("Lançamento apagado.");
      await recarregar();
    },
    onError: (e) => setAviso(`Erro ao apagar: ${e.message}`),
  });

  const editar = useMutation({
    mutationFn: ({ id, d }: { id: string; d: Parameters<typeof api.editarLancamento>[1]; semRegra?: boolean }) => api.editarLancamento(id, d),
    onSuccess: ({ tambem_mudaram, ...lancamento }, { d, semRegra }) => {
      const novos = new Map([lancamento, ...tambem_mudaram].map((l) => [l.id, l]));
      qc.setQueryData<{ itens: Lancamento[]; total: number }>(chave, (old) => old && { ...old, itens: old.itens.map((l) => novos.get(l.id) ?? l) });
      const pagouCartao = d.categoria_id !== undefined && d.categoria_id === pagamentoDeFatura && podePagarCartao(lancamento);
      if (d.categoria_id !== undefined) setMarca(pagouCartao ? lancamento : null);
      if (d.categoria_id !== undefined) setOferta(d.categoria_id && !semRegra && !pagouCartao && !lancamento.antecipado && lancamento.descricao_original ? lancamento : null);
      if (d.paga_conta_id) setAviso(`Marcado como pagamento de ${cartoesManuais.find((c) => c.id === d.paga_conta_id)?.nome ?? "cartão manual"}.`);
      if (semRegra) {
        setEstorno(null);
        setAviso(`Estorno em ${lancamento.categoria}.`);
      } else if (tambem_mudaram.length) setAviso(`Mais ${tambem_mudaram.length} lançamento(s) se ajustaram junto (Pix no crédito).`);
      else if (d.categoria_id === null && lancamento.categoria) setAviso(`Sem a edição à mão, vale a categoria automática: ${lancamento.categoria}.`);
      // outros filtros em cache ficam velhos; a lista aberta não recarrega (para a linha não pular da tela)
      qc.invalidateQueries({ queryKey: ["lancamentos"], refetchType: "none" });
      qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "lancamentos" });
    },
    onError: (e) => setAviso(`Erro ao salvar: ${e.message}`),
  });

  // a API manda da mais nova para a mais antiga; "antigas" só inverte o que veio
  // ponytail: com a lista cortada (2000, "todos os meses") inverte as 2000 mais novas; ordenar na API se isso importar
  const antigas = params.get("ordem") === "antigas";
  const itens = antigas ? [...(lista.data?.itens ?? [])].reverse() : lista.data?.itens ?? [];
  // no celular os filtros além da busca ficam recolhidos; o botão diz quantos estão ligados
  const [verFiltros, setVerFiltros] = useState(false);
  const ligados = [filtros.conta, filtros.categoria, filtros.pessoa !== "PF" || undefined, filtros.pendentes || undefined, filtros.estornos || undefined, filtros.sem_parcelas_antigas || undefined, filtros.antecipados || undefined, params.get("todos")].filter(Boolean).length;
  const t = totais.data;

  return (
    <section>
      <header className="topo">
        <h1>Lançamentos</h1>
        {!params.get("todos") && <SeletorMes mes={mes} onChange={(m) => set("mes", m)} />}
        {manuais.length > 0 && (
          <button className="botao secundario" aria-expanded={novo} onClick={() => setNovo(!novo)}>{novo ? "Fechar" : "Novo lançamento"}</button>
        )}
        {cartoesAntecipaveis.length > 0 && (
          <button className="botao secundario" aria-expanded={antecipar} title="Lançar uma compra do cartão antes de o banco mandar" onClick={() => setAntecipar(!antecipar)}>{antecipar ? "Fechar" : "Antecipar compra"}</button>
        )}
      </header>
      {antecipar && <FormAntecipado cartoes={cartoesAntecipaveis} categorias={categorias.data ?? []} onPronto={(texto) => (setAviso(texto), recarregar())} />}
      {novo && (
        <FormLancManual
          contas={manuais}
          categorias={categorias.data ?? []}
          onPronto={(l) => {
            setAviso(`Lançado em ${l.conta}${l.fatura_mes ? `, fatura de ${mesCurto(l.fatura_mes)}` : ""}.`);
            recarregar();
          }}
        />
      )}

      <div className={`filtros ${verFiltros ? "aberto" : ""}`}>
        <input
          ref={campoBusca}
          className="campo"
          type="search"
          name="busca"
          aria-label="Buscar descrição ou nota"
          autoComplete="off"
          enterKeyHint="search"
          placeholder="Buscar descrição ou nota…"
          defaultValue={filtros.busca}
          onKeyDown={(e) => e.key === "Enter" && set("busca", (e.target as HTMLInputElement).value)}
          onBlur={(e) => set("busca", e.target.value)}
        />
        <button className="botao secundario so-celular" aria-expanded={verFiltros} onClick={() => setVerFiltros(!verFiltros)}>
          Filtros{ligados > 0 && ` (${ligados})`}
        </button>
        <select className="campo extra" name="conta" aria-label="Conta ou cartão" value={filtros.conta ?? ""} onChange={(e) => set("conta", e.target.value)}>
          <option value="">Contas e cartões</option>
          <option value="contas">Só contas</option>
          <option value="cartoes">Só cartões</option>
          {grupos.map(([titulo, lista]) => (
            <optgroup key={titulo} label={titulo}>
              {lista.map((c) => (
                <option key={c.id} value={c.id}>{c.apelido ?? c.nome}</option>
              ))}
            </optgroup>
          ))}
        </select>
        <SelectCategoria
          className="extra"
          categorias={categorias.data ?? []}
          valor={filtros.categoria ?? null}
          vazio="Todas as categorias"
          onChange={(id) => set("categoria", id === null ? null : String(id))}
        />
        <div className="segmentado extra" role="group" aria-label="Pessoa">
          {(["PF", "PJ"] as const).map((p) => (
            <button key={p} className={filtros.pessoa === p ? "ativo" : ""} aria-pressed={filtros.pessoa === p} onClick={() => set("pessoa", p === "PF" ? null : p)}>{p}</button>
          ))}
        </div>
        <label className="check extra">
          <input type="checkbox" name="pendentes" checked={filtros.pendentes} onChange={(e) => set("pendentes", e.target.checked ? "1" : null)} />
          Só sem categoria
        </label>
        <label className="check extra" title="Crédito em cartão que não é pagamento de fatura nem transferência">
          <input type="checkbox" name="estornos" checked={filtros.estornos} onChange={(e) => set("estornos", e.target.checked ? "1" : null)} />
          Só estornos
        </label>
        <label className="check extra" title="Compra parcelada aparece só na 1ª parcela (1/n)">
          <input type="checkbox" name="parcelas" checked={filtros.sem_parcelas_antigas} onChange={(e) => set("parcelas", e.target.checked ? "novas" : null)} />
          Esconder parcelas antigas
        </label>
        {(cartoesAntecipaveis.length > 0 || filtros.antecipados) && (
          <label className="check extra" title="Compras lançadas antes de o banco mandar, que ainda esperam por ele ou por você">
            <input type="checkbox" name="antecipados" checked={filtros.antecipados} onChange={(e) => set("antecipados", e.target.checked ? "1" : null)} />
            Só antecipados
          </label>
        )}
        <label className="check extra">
          <input type="checkbox" name="todos" checked={!!params.get("todos")} onChange={(e) => set("todos", e.target.checked ? "1" : null)} />
          Todos os meses
        </label>
      </div>

      {aviso && <div className={`aviso flutuante ${aviso.startsWith("Erro") ? "erro" : ""}`} role="status">{aviso}</div>}
      {(lista.error ?? totais.error) && <div className="aviso erro">{(lista.error ?? totais.error)!.message}</div>}

      <div className="tabela-wrap">
        <table className="tabela cartoes lancamentos">
          <thead>
            <tr>
              <th className="c-data" aria-sort={antigas ? "ascending" : "descending"}>
                <button className="ordenar" title={antigas ? "Mais antigas no topo" : "Mais recentes no topo"} onClick={() => set("ordem", antigas ? null : "antigas")}>
                  Data {antigas ? "↑" : "↓"}
                </button>
              </th>
              <th className="c-desc">Descrição</th>
              <th className="c-conta">Conta</th>
              <th className="c-cat">Categoria</th>
              <th className="c-valor num">Valor</th>
              <th className="c-acao"><span className="so-leitor">Ignorar</span></th>
            </tr>
          </thead>
          <tbody>
            {lista.isLoading && (
              <tr><td colSpan={6} className="vazio">Carregando…</td></tr>
            )}
            {lista.data && itens.length === 0 && (
              <tr><td colSpan={6} className="vazio">Nenhum lançamento com esses filtros.</td></tr>
            )}
            {itens.map((l) => (
              <Fragment key={l.id}>
                <Linha
                  l={l}
                  categorias={categorias.data ?? []}
                  onSalvar={(d) => editar.mutate({ id: l.id, d })}
                  aberto={estorno === l.id}
                  onEstorno={() => setEstorno(estorno === l.id ? null : l.id)}
                  pagaCartao={l.paga_conta_id ? (manuais.find((c) => c.id === l.paga_conta_id)?.apelido ?? manuais.find((c) => c.id === l.paga_conta_id)?.nome ?? "cartão manual") : null}
                  editando={editando === l.id}
                  onEditar={() => setEditando(editando === l.id ? null : l.id)}
                  onApagar={() => apagar.mutate(l)}
                  onAviso={setAviso}
                />
                {editando === l.id && l.antecipado && (
                  <tr>
                    <td colSpan={6}>
                      <FormAntecipado l={l} cartoes={[]} categorias={categorias.data ?? []} onPronto={(texto) => (setEditando(null), setAviso(texto), recarregar())} />
                    </td>
                  </tr>
                )}
                {editando === l.id && l.manual && (
                  <tr>
                    <td colSpan={6}>
                      <FormLancManual
                        l={l}
                        contas={manuais}
                        categorias={categorias.data ?? []}
                        onPronto={() => {
                          setEditando(null);
                          setAviso("Lançamento salvo.");
                          recarregar();
                        }}
                      />
                    </td>
                  </tr>
                )}
                {marca?.id === l.id && (
                  <tr>
                    <td colSpan={6}>
                      <div className="oferta">
                        <span>Pagou a fatura de um cartão manual?</span>
                        {cartoesManuais.map((c) => (
                          <button key={c.id} className="botao secundario" onClick={() => (setMarca(null), editar.mutate({ id: l.id, d: { paga_conta_id: c.id } }))}>
                            {c.apelido ?? c.nome}
                          </button>
                        ))}
                        <button className="link mudo" onClick={() => (setMarca(null), l.descricao_original && setOferta(l))}>Não</button>
                      </div>
                    </td>
                  </tr>
                )}
                {estorno === l.id && (
                  <tr>
                    <td colSpan={6}>
                      {/* sem oferecer regra: o texto do estorno pegaria estornos de outras compras */}
                      <ComprasDoEstorno l={l} onFechar={() => setEstorno(null)} onUsar={(c) => editar.mutate({ id: l.id, d: { categoria_id: c.categoria_id }, semRegra: true })} />
                    </td>
                  </tr>
                )}
                {oferta?.id === l.id && (
                  <tr>
                    <td colSpan={6}>
                      <OferecerRegra
                        key={oferta.categoria_id}
                        l={oferta}
                        onFechar={(texto) => {
                          setOferta(null);
                          if (texto) setAviso(texto);
                        }}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={2}>
                {itens.length === 1 ? "1 lançamento" : `${itens.length} lançamentos`}
                {lista.data && lista.data.total > itens.length && ` de ${lista.data.total}: lista cortada, use os filtros (os totais contam todos)`}
              </td>
              <td className={`num ${totais.isPlaceholderData ? "recarregando" : ""}`} colSpan={4}>
                {t && (
                  <>
                    <span title="A mesma regra do Resumo: estorno e reembolso abatem o gasto; o ignorado não soma">
                      Entradas <span className="pos">{dinheiro(t.entradas)}</span> · Gastos <span className="neg">{dinheiro(t.gastos)}</span>
                    </span>
                    {(t.fora_entrou > 0 || t.fora_saiu > 0) && (
                      <div className="sub" title="Transferências entre contas, pagamentos de fatura e investimentos: não são gasto nem renda">
                        fora do resumo: entrou {dinheiro(t.fora_entrou)}, saiu {dinheiro(t.fora_saiu)}
                      </div>
                    )}
                  </>
                )}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

/** Final do cartão e hora da compra; a data só quando difere da linha (parcela). */
function daCompra(l: Lancamento) {
  const [dia, hora] = (l.compra_em ?? "").split(" ");
  const quando = !dia ? null : dia === l.data ? (hora ? `às ${hora}` : null) : `compra ${dataCurta(dia)}${hora ? ` ${hora}` : ""}`;
  return [l.cartao_final && `final ${l.cartao_final}`, quando].filter(Boolean).join(" · ");
}

function Linha({ l, categorias, onSalvar, aberto, onEstorno, pagaCartao, editando, onEditar, onApagar, onAviso }: {
  l: Lancamento;
  aberto: boolean;
  onEstorno: () => void;
  categorias: Categoria[];
  onSalvar: (d: { descricao?: string; categoria_id?: number | null; ignorado?: boolean }) => void;
  pagaCartao: string | null; // marca avulsa: o nome do cartão manual que este pagamento paga
  editando: boolean;
  onEditar: () => void;
  onApagar: () => void;
  onAviso: (texto: string) => void;
}) {
  const [desc, setDesc] = useState(l.descricao);
  useEffect(() => setDesc(l.descricao), [l.descricao]);
  const salvarDesc = () => {
    const v = desc.trim();
    if (v && v !== l.descricao) onSalvar({ descricao: v });
    else setDesc(l.descricao);
  };

  // o resto da fatura manual: só para o rodapé bater com o Resumo; muda pelo valor da fatura em Contas do mês
  if (l.resto)
    return (
      <tr className="resto" title="O que a fatura cobra e ainda não foi lançado. Some ao lançar as compras; o valor muda em Contas do mês.">
        <td className="c-data mudo">{dataCurta(l.data)}</td>
        <td className="c-desc">
          {l.descricao}
          <div className="sub">
            <span className="so-estreito">{l.conta}</span>
            <span className="selo">{l.fatura_mes ? `fatura ${mesCurto(l.fatura_mes)}` : "fatura"} · lance as compras para detalhar</span>
          </div>
        </td>
        <td className="c-conta mudo">{l.conta}</td>
        <td className="c-cat mudo">{l.categoria}</td>
        <td className="c-valor num neg">{dinheiro(l.valor_centavos)}</td>
        <td className="c-acao" />
      </tr>
    );
  return (
    <tr className={l.antecipado?.situacao === "conferir" ? "conferir" : !l.soma ? "ignorado" : l.categoria_id === null ? "pendente" : ""}>
      <td className="c-data mudo">{dataCurta(l.data)}</td>
      <td className="c-desc">
        <input
          className="editavel"
          aria-label={`Descrição de ${l.descricao_original ?? l.descricao}`}
          autoComplete="off"
          value={desc}
          onChange={(e) => setDesc(e.target.value)}
          onBlur={salvarDesc}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") setDesc(l.descricao);
          }}
        />
        <div className="sub">
          {/* tela estreita: data e conta saem das colunas e vêm para cá */}
          <span className="so-estreito"><span className="so-celular">{dataCurta(l.data)} · </span>{l.conta}</span>
          {l.descricao_original !== l.descricao && <span title="Descrição original do banco">{l.descricao_original}</span>}
          {l.mcc != null && <span title={`Tipo de loja (MCC ${l.mcc})`}>{l.tipo_de_loja ?? `MCC ${l.mcc}`}</span>}
          {daCompra(l) && <span title="Cartão e horário da compra (Brasília)">{daCompra(l)}</span>}
          {l.total_parcelas && l.total_parcelas > 1 && <span className="selo">{l.parcela}/{l.total_parcelas}</span>}
          {l.status === "PENDING" && <span className="selo">pendente no banco</span>}
          {l.status === "REMOVIDO" && !l.antecipado && <span className="selo" title="O banco não devolve mais este lançamento; não entra no resumo">removido pelo banco</span>}
          {l.estorno && <button className="link" aria-expanded={aberto} onClick={onEstorno}>De qual compra?</button>}
          {pagaCartao && <span className="selo" title="Marcado à mão: paga a fatura deste cartão manual">paga {pagaCartao}</span>}
          {(l.antecipado || l.juntou) && <AcoesAntecipado l={l} editando={editando} onEditar={onEditar} onAviso={onAviso} />}
          {!l.manual && l.fatura_mes && <span className="selo">fatura de {mesCurto(l.fatura_mes)}</span>}
          {l.manual && (
            <>
              <span className="selo" title="Lançado à mão, em conta fora do Open Finance">manual{l.fatura_mes && ` · fatura ${mesCurto(l.fatura_mes)}`}</span>
              <button className="link" aria-expanded={editando} onClick={onEditar}>{editando ? "Fechar" : "Editar"}</button>
              <button className="link mudo" onClick={onApagar}>Apagar</button>
            </>
          )}
        </div>
      </td>
      <td className="c-conta mudo">{l.conta}</td>
      <td className="c-cat">
        <SelectCategoria
          categorias={categorias}
          valor={l.categoria_id}
          vazio={l.categoria_pluggy ? `? ${nomePluggy(l.categoria_pluggy)}` : "Sem categoria"}
          cor={l.categoria_cor}
          onChange={(id) => onSalvar({ categoria_id: id })}
        />
      </td>
      <td className={`c-valor num ${l.valor_centavos < 0 ? "neg" : "pos"}`}>{dinheiro(l.valor_centavos)}</td>
      <td className="c-acao">
        <button
          className="icone-botao"
          title={l.ignorado ? "Voltar a considerar" : "Ignorar (não entra no resumo)"}
          aria-label={`${l.ignorado ? "Voltar a considerar" : "Ignorar"} ${l.descricao}`}
          onClick={() => onSalvar({ ignorado: !l.ignorado })}
        >
          {l.ignorado ? "↺" : "⊘"}
        </button>
      </td>
    </tr>
  );
}

/**
 * Novo lançamento (sem `l`) ou edição por inteiro de um manual. Só conta manual. Sem categoria, passa pelas regras; no cartão, a fatura vazia é a
 * sugerida pela data e pelo fechamento.
 */
function FormLancManual({ l, contas, categorias, onPronto }: { l?: Lancamento; contas: Conta[]; categorias: Categoria[]; onPronto: (l: Lancamento) => void }) {
  const [contaId, setContaId] = useState(l?.conta_id ?? contas[0]?.id ?? "");
  const [data, setData] = useState(l?.data ?? hoje());
  const [sentido, setSentido] = useState<"saida" | "entrada">(l && l.valor_centavos > 0 ? "entrada" : "saida");
  const [valor, setValor] = useState(l ? (Math.abs(l.valor_centavos) / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2 }) : "");
  const [descricao, setDescricao] = useState(l?.descricao ?? "");
  const [categoria, setCategoria] = useState<number | null>(l?.categoria_manual ? l.categoria_id : null);
  const [fatura, setFatura] = useState(l?.fatura_mes ?? "");
  const [parcela, setParcela] = useState(l?.parcela ? String(l.parcela) : ""), [total, setTotal] = useState(l?.total_parcelas ? String(l.total_parcelas) : "");
  const conta = contas.find((c) => c.id === contaId);
  const cartao = conta?.tipo === "CREDIT";
  const centavos = lerDinheiro(valor);
  const n = Number(parcela), t = Number(total);
  const parcelaOk = (!parcela && !total) || (Number.isInteger(n) && Number.isInteger(t) && n >= 1 && n <= t);
  const pronto = !!conta && /^\d{4}-\d{2}-\d{2}$/.test(data) && (centavos ?? 0) > 0 && !!descricao.trim() && (!cartao || parcelaOk);
  const salvar = useMutation({
    mutationFn: () => {
      const d: EdicaoLancManual = {
        conta_id: contaId, data, valor: sentido === "saida" ? -centavos! : centavos!, descricao: descricao.trim(), categoria_id: categoria,
        // fatura vazia = a sugerida; na edição, mandar null só se o campo foi esvaziado (senão a escolhida some ao trocar a data)
        ...(cartao ? { fatura: fatura || null, parcela: parcela ? n : null, total_parcelas: total ? t : null } : { fatura: null, parcela: null, total_parcelas: null }),
      };
      if (l && cartao && fatura === (l.fatura_mes ?? "") && (data !== l.data || contaId !== l.conta_id)) delete d.fatura; // a data ou o cartão mudou: a API sugere de novo
      return l ? api.editarLancManual(l.id, d) : api.criarLancManual(d as Required<Pick<EdicaoLancManual, "conta_id" | "data" | "valor" | "descricao">> & EdicaoLancManual);
    },
    onSuccess: (r) => {
      if (!l) (setValor(""), setDescricao(""), setCategoria(null), setFatura(""), setParcela(""), setTotal(""));
      onPronto(r);
    },
  });
  return (
    <form className="painel nova-conta" onSubmit={(e) => (e.preventDefault(), pronto && salvar.mutate())}>
      <div className="linha-form">
        <select className="campo" name="manual-conta" aria-label="Conta manual" value={contaId} onChange={(e) => setContaId(e.target.value)}>
          {contas.map((c) => <option key={c.id} value={c.id}>{c.apelido ?? c.nome}{c.pessoa === "PJ" ? " (PJ)" : ""}</option>)}
        </select>
        <input className="campo" name="manual-data" aria-label="Data" type="date" value={data} onChange={(e) => setData(e.target.value)} />
        <div className="segmentado" role="group" aria-label="Sentido">
          {(["saida", "entrada"] as const).map((s) => (
            <button type="button" key={s} className={sentido === s ? "ativo" : ""} aria-pressed={sentido === s} onClick={() => setSentido(s)}>{s === "saida" ? "Saída" : "Entrada"}</button>
          ))}
        </div>
        <input className="campo num" name="manual-valor" aria-label="Valor" inputMode="decimal" placeholder="Valor" value={valor} aria-invalid={!!valor && !((centavos ?? 0) > 0)} onChange={(e) => setValor(e.target.value)} />
      </div>
      <div className="linha-form">
        <input className="campo" name="manual-descricao" aria-label="Descrição" placeholder="Descrição (como na fatura)" maxLength={200} value={descricao} onChange={(e) => setDescricao(e.target.value)} />
        <SelectCategoria categorias={categorias} valor={categoria} vazio="Categoria pelas regras" onChange={setCategoria} />
        {cartao && (
          <>
            <label className="mudo pequeno">Fatura <input className="campo" name="manual-fatura" type="month" aria-label="Fatura (mês do vencimento)" value={fatura} onChange={(e) => setFatura(e.target.value)} /></label>
            <input className="campo num dia" name="manual-parcela" aria-label="Parcela" type="number" min={1} placeholder="Parc." value={parcela} aria-invalid={!parcelaOk} onChange={(e) => setParcela(e.target.value)} />
            <span className="mudo">de</span>
            <input className="campo num dia" name="manual-total" aria-label="Total de parcelas" type="number" min={1} placeholder="Total" value={total} aria-invalid={!parcelaOk} onChange={(e) => setTotal(e.target.value)} />
          </>
        )}
        <button className="botao" disabled={!pronto || salvar.isPending}>{l ? "Salvar" : "Lançar"}</button>
      </div>
      {salvar.error && <div className="aviso erro" role="alert">{salvar.error.message}</div>}
      <p className="mudo pequeno">
        {cartao
          ? "Conta na data da compra. Fatura em branco = a sugerida pela data e pelo dia do fechamento (depois dele, a seguinte). Parcela como está na fatura; a próxima vem na fatura seguinte."
          : "Carga do benefício: entrada, numa categoria de renda. Compras: saída."}
      </p>
    </form>
  );
}
