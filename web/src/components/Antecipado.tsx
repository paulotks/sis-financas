import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, dataCurta, dinheiro, hoje, lerDinheiro, type Categoria, type Conta, type EdicaoAntecipado, type Lancamento } from "../lib/api";
import SelectCategoria from "./SelectCategoria";

/** Na linha do lançamento: o selo e o que dá para fazer com o antecipado, ou com a compra do banco que tomou o lugar de um. */
export function AcoesAntecipado({ l, editando, onEditar, onAviso }: { l: Lancamento; editando: boolean; onEditar: () => void; onAviso: (texto: string) => void }) {
  const qc = useQueryClient();
  const [escolhendo, setEscolhendo] = useState(false);
  const agir = useMutation({
    mutationFn: async (acao: { fazer: () => Promise<unknown>; feito: string }) => {
      await acao.fazer();
      return acao.feito;
    },
    onSuccess: (feito) => {
      setEscolhendo(false);
      onAviso(feito);
      return qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "oficiais" }); // a escolha fechou: o antecipado pode nem existir mais
    },
    onError: (e) => onAviso(`Erro: ${e.message}`),
  });
  const botao = (texto: string, feito: string, fazer: () => Promise<unknown>, classe = "link") =>
    <button className={classe} disabled={agir.isPending} onClick={() => agir.mutate({ fazer, feito })}>{texto}</button>;

  if (l.juntou)
    return (
      <>
        <span className="selo" title={`Você lançou antes: ${l.juntou.descricao}, ${dinheiro(l.juntou.valor_centavos)} em ${dataCurta(l.juntou.data)}`}>juntou o antecipado</span>
        {botao("Separar", "Separados: os dois somam, e não se juntam mais.", () => api.separarAntecipado(l.juntou!.id), "link mudo")}
      </>
    );
  const a = l.antecipado;
  if (!a) return null;
  const apagar = () => {
    if (confirm(`Apagar “${l.descricao}” de ${dinheiro(l.valor_centavos)} em ${dataCurta(l.data)}? Não dá para desfazer.`))
      agir.mutate({ fazer: () => api.apagarAntecipado(l), feito: "Lançamento apagado." });
  };
  return (
    <>
      <span className="selo" title="Lançado antes de o banco mandar. Quando a compra chegar, ela toma o lugar desta.">antecipado</span>
      {a.atrasado && <span className="alerta">⚠ mais de 15 dias e o banco não mandou: confira. Continua somando.</span>}
      {a.sumiu && a.oficial && (
        <>
          <span className="alerta">⚠ não soma até você decidir: o banco tirou {a.oficial.descricao}, a compra que era ou parecia ser esta. Se foi cancelada, apague.</span>
          {botao("Continua valendo", "Certo: voltou a somar.", () => api.separarAntecipado(l.id))}
        </>
      )}
      {a.situacao === "conferir" && !a.sumiu && a.oficial && (
        <>
          <span className="alerta">⚠ não soma até você conferir: é a compra {a.oficial.descricao}, {dinheiro(a.oficial.valor_centavos)}, de {dataCurta(a.oficial.data)}?</span>
          {botao("É esta", "Juntei: vale a do banco.", () => api.juntarAntecipado(l.id, a.oficial!.id))}
          {botao("Não é esta", "Certo: não junto essas duas.", () => api.separarAntecipado(l.id))}
        </>
      )}
      <button className="link" aria-expanded={editando} onClick={onEditar}>{editando ? "Fechar" : "Editar"}</button>
      <button className="link" aria-expanded={escolhendo} onClick={() => setEscolhendo(!escolhendo)}>Juntar</button>
      <button className="link mudo" disabled={agir.isPending} onClick={apagar}>Apagar</button>
      {escolhendo && <Oficiais l={l} ocupado={agir.isPending} onEscolher={(o) => agir.mutate({ fazer: () => api.juntarAntecipado(l.id, o.id), feito: `Juntei com ${o.descricao}: vale a do banco.` })} />}
    </>
  );
}

function Oficiais({ l, ocupado, onEscolher }: { l: Lancamento; ocupado: boolean; onEscolher: (o: Lancamento) => void }) {
  const oficiais = useQuery({ queryKey: ["oficiais", l.id], queryFn: () => api.oficiaisDoAntecipado(l.id), gcTime: 0 });
  return (
    <div className="compras oficiais">
      {oficiais.isLoading && <p className="mudo">Procurando…</p>}
      {oficiais.error && <p className="erro">{oficiais.error.message}</p>}
      {oficiais.data?.length === 0 && <p className="mudo">O banco ainda não mandou compra livre deste cartão nos 10 dias em volta.</p>}
      <ul>
        {oficiais.data?.map((o) => (
          <li key={o.id}>
            <span className="mudo">{dataCurta(o.data)}</span>
            <span className="nome">
              {o.descricao}
              {(o.total_parcelas ?? 1) > 1 && <span className="selo">{o.parcela}/{o.total_parcelas}</span>}
            </span>
            <span className="num">{dinheiro(o.valor_centavos)}</span>
            <button className="botao secundario" disabled={ocupado} onClick={() => onEscolher(o)}>É esta</button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Lançar uma compra do cartão conectado antes de o banco mandar (sem `l`), ou editar uma que ainda espera. */
export function FormAntecipado({ l, cartoes, categorias, onPronto }: { l?: Lancamento; cartoes: Conta[]; categorias: Categoria[]; onPronto: (texto: string) => void }) {
  const [contaId, setContaId] = useState(l?.conta_id ?? cartoes[0]?.id ?? "");
  const [data, setData] = useState(l?.data ?? hoje());
  const [hora, setHora] = useState(l?.compra_em?.slice(11) ?? "");
  const [descricao, setDescricao] = useState(l?.descricao ?? "");
  const [valor, setValor] = useState(l ? (-l.valor_centavos / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2 }) : "");
  const [parcelas, setParcelas] = useState(String(l?.total_parcelas ?? 1));
  const [final, setFinal] = useState(l?.cartao_final ?? "");
  const [categoria, setCategoria] = useState<number | null>(l?.categoria_manual ? l.categoria_id : null);
  const centavos = lerDinheiro(valor) ?? 0, n = Number(parcelas);
  const parcelasOk = Number.isInteger(n) && n >= 1 && n <= 48, finalOk = !final || /^\d{4}$/.test(final);
  const pronto = !!contaId && !!data && centavos > 0 && !!descricao.trim() && parcelasOk && finalOk;
  const salvar = useMutation({
    mutationFn: async (outra_compra: string[] | undefined) => {
      const d: EdicaoAntecipado = { data, hora: hora || null, valor: centavos, parcelas: n, cartao_final: final || null, categoria_id: categoria };
      if (l) {
        // a descrição só vai se mudou: a editada na lista é a que a compra do banco herda
        const r = await api.editarAntecipado(l.id, descricao.trim() === l.descricao ? d : { ...d, descricao: descricao.trim() });
        return r.antecipado?.situacao === "juntado" ? "Salvo, e já juntei com a compra do banco." : "Lançamento salvo.";
      }
      const { gravados: [novo], parecidas, ja_existiam } = await api.lancarAntecipados(contaId, [{ ...d, descricao: descricao.trim(), outra_compra }]);
      if (!novo) return { igual: !parecidas[0], com: parecidas[0]?.com ?? [ja_existiam[0]] };
      return novo.antecipado?.situacao === "juntado" ? "O banco já tinha mandado esta compra: juntei com ela." : "Lançado. Quando o banco mandar, a compra dele toma o lugar.";
    },
    onSuccess: (texto) => {
      if (typeof texto !== "string") return onPronto(""); // igual a uma já lançada, ou parecida: a pergunta fica no formulário, e o aviso do lançamento anterior sai
      if (!l) (setHora(""), setDescricao(""), setValor(""), setParcelas("1"), setCategoria(null));
      onPronto(texto);
    },
  });
  return (
    <form className="painel nova-conta" onSubmit={(e) => (e.preventDefault(), pronto && salvar.mutate(undefined))} onChange={() => salvar.data && salvar.reset()}>
      <div className="linha-form">
        {!l && (
          <select className="campo" name="antecipado-conta" aria-label="Cartão" value={contaId} onChange={(e) => setContaId(e.target.value)}>
            {cartoes.map((c) => <option key={c.id} value={c.id}>{c.apelido ?? c.nome}{c.pessoa === "PJ" ? " (PJ)" : ""}</option>)}
          </select>
        )}
        <input className="campo" name="antecipado-data" aria-label="Data da compra" type="date" max={hoje()} value={data} onChange={(e) => setData(e.target.value)} />
        <input className="campo" name="antecipado-hora" aria-label="Hora da compra (opcional)" type="time" value={hora} onChange={(e) => setHora(e.target.value)} />
        <input className="campo" name="antecipado-descricao" aria-label="Loja" placeholder="Loja" autoComplete="off" maxLength={200} value={descricao} onChange={(e) => setDescricao(e.target.value)} />
      </div>
      <div className="linha-form">
        <input className="campo num dia" name="antecipado-parcelas" aria-label="Número de parcelas" type="number" inputMode="numeric" min={1} max={48} value={parcelas} aria-invalid={!parcelasOk} onChange={(e) => setParcelas(e.target.value)} />
        <span className="mudo">x de</span>
        <input className="campo num" name="antecipado-valor" aria-label="Valor de cada parcela" inputMode="decimal" autoComplete="off" placeholder="Valor da parcela" value={valor} aria-invalid={!!valor && !(centavos > 0)} onChange={(e) => setValor(e.target.value)} />
        <input className="campo num" name="antecipado-final" aria-label="Final do cartão (opcional)" inputMode="numeric" autoComplete="off" maxLength={4} placeholder="Final do cartão" value={final} aria-invalid={!finalOk} onChange={(e) => setFinal(e.target.value)} />
        <SelectCategoria categorias={categorias} valor={categoria} vazio="Categoria pelas regras" onChange={setCategoria} />
        <button className="botao" disabled={!pronto || salvar.isPending}>{l ? "Salvar" : "Lançar"}</button>
      </div>
      {salvar.data && typeof salvar.data !== "string" && (
        <div className="aviso alerta" role="alert">
          Não lancei: {salvar.data.igual ? "já está lançada" : salvar.data.com.length > 1 ? "parece uma destas, já lançadas" : "parece a que já está lançada"}
          <ul>
            {salvar.data.com.map((c) => <li key={c.id}>{c.descricao}, {dinheiro(c.valor_centavos)}, de {dataCurta(c.data)}{c.compra_em?.slice(10)}</li>)}
          </ul>
          <button type="button" className="link" disabled={salvar.isPending} onClick={() => salvar.mutate((salvar.data as { com: Lancamento[] }).com.map((c) => c.id))}>É outra compra: lançar</button>
        </div>
      )}
      {salvar.error && <div className="aviso erro" role="alert">{salvar.error.message}</div>}
      <p className="mudo pequeno">Compra que o banco ainda não mandou. No mês pesa uma parcela. Com a hora, juntar com a do banco fica mais certo.</p>
    </form>
  );
}
