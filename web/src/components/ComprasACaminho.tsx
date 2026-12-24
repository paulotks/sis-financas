import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, dataCurta, dinheiro, lerDinheiro, nomeDoMes, type ACaminhoDoMes, type AumentoDoLimite, type Parcelada } from "../lib/api";

/** O que o limite do cartão já conta e os lançamentos ainda não. O total já está no gasto do mês; o aumento grande espera a resposta. */
export default function ComprasACaminho({ d, mes }: { d: ACaminhoDoMes; mes: string }) {
  return (
    <>
      {d.cartoes.map((c) => {
        const total = (c.aumentos ?? []).reduce((s, a) => s + a.soma, 0);
        const esperam = (c.aumentos ?? []).filter((a) => a.espera), outros = (c.aumentos ?? []).filter((a) => !a.espera);
        return (
          <div className="painel a-caminho" key={c.conta_id}>
            <div className="painel-topo">
              <h2>{c.nome}: compras a caminho <span className="selo">estimativa</span></h2>
              <strong className="num">{c.aumentos ? dinheiro(total) : "—"}</strong>
            </div>
            <p className="mudo pequeno">
              {c.aumentos
                ? `O limite do cartão já conta estas compras, mas o banco ainda não as mandou. O valor já está no gasto de ${nomeDoMes(mes).toLowerCase()}, sem categoria, e sai quando elas chegarem.`
                : "Não dá para saber agora: o saldo do cartão está velho ou a última sincronização falhou. O gasto do mês pode estar menor que o real."}
            </p>
            {esperam.length > 0 && <ul>{esperam.map((a) => <Aumento key={a.data} a={a} conta_id={c.conta_id} />)}</ul>}
            {outros.length > 0 && (
              <details open={outros.some((a) => a.resposta !== null)}>
                <summary className="mudo pequeno">Ver por dia ({outros.length})</summary>
                <ul>{outros.map((a) => <Aumento key={a.data} a={a} conta_id={c.conta_id} />)}</ul>
              </details>
            )}
          </div>
        );
      })}
    </>
  );
}

const VAZIA = { valor: "", parcelas: "" };
const emTexto = (centavos: number) => (centavos / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2 });

function Aumento({ a, conta_id }: { a: AumentoDoLimite; conta_id: string }) {
  const qc = useQueryClient();
  const listadas = a.resposta?.parceladas ?? [];
  const [aberto, setAberto] = useState(listadas.length > 0);
  const [linhas, setLinhas] = useState(listadas.length ? listadas.map((p) => ({ valor: emTexto(p.valor), parcelas: String(p.parcelas) })) : [VAZIA]);
  const responder = useMutation({
    mutationFn: (d: { compra: boolean | null; parceladas?: Parcelada[] }) => api.responderACaminho({ conta_id, data: a.data, ...d }),
    onSuccess: () => qc.invalidateQueries(),
  });
  const aVista = !!a.resposta?.compra && !listadas.length, naoE = a.resposta?.compra === false;
  const escolher = (compra: boolean, atual: boolean) => {
    setAberto(false);
    setLinhas([VAZIA]);
    responder.mutate({ compra: atual ? null : compra }); // clicar na resposta atual desfaz
  };
  const parceladas = linhas.map((l) => ({ valor: lerDinheiro(l.valor) ?? 0, parcelas: Number(l.parcelas) }));
  const completas = parceladas.every((p) => p.valor > 0 && Number.isInteger(p.parcelas) && p.parcelas >= 2 && p.parcelas <= 48);
  const resto = a.aumento - a.antecipado - parceladas.reduce((s, p) => s + p.valor * p.parcelas, 0), cabe = resto >= -100; // o banco arredonda o limite para o real
  const mudar = (i: number, campo: Partial<typeof VAZIA>) => setLinhas(linhas.map((l, j) => (j === i ? { ...l, ...campo } : l)));
  return (
    <li>
      <div className="linha">
        <span>
          {dataCurta(a.dia)} <b className="num">{dinheiro(a.valor)}</b>
          {a.espera && <small className="alerta"> ⚠ Fora do gasto até você responder: o que foi isto?</small>}
          {a.antecipado > 0 && <small className="mudo"> fora {dinheiro(a.antecipado)} já lançados antes</small>}
          {listadas.length > 0 && <small className="mudo"> conta {dinheiro(a.soma)} neste mês</small>}
          {naoE && <small className="mudo"> não conta</small>}
        </span>
        <span className="segmentado pequeno" role="group" aria-label={`Compra de ${dataCurta(a.dia)}, ${dinheiro(a.valor)}`}>
          <button className={aVista ? "ativo" : ""} aria-pressed={aVista} disabled={responder.isPending} onClick={() => escolher(true, aVista)}>À vista</button>
          <button className={aberto ? "ativo" : ""} aria-expanded={aberto} disabled={responder.isPending} onClick={() => setAberto(!aberto)}>Tem parcelada</button>
          <button className={naoE ? "ativo" : ""} aria-pressed={naoE} disabled={responder.isPending} onClick={() => escolher(false, naoE)}>Não é compra</button>
        </span>
      </div>
      {aberto && (
        <form onSubmit={(e) => { e.preventDefault(); if (completas && cabe) responder.mutate({ compra: true, parceladas }); }}>
          {linhas.map((l, i) => (
            <div className="parcelada" key={i}>
              <input name="parcelas" type="number" inputMode="numeric" min={2} max={48} required aria-label="Número de parcelas" placeholder="nº" value={l.parcelas} onChange={(e) => mudar(i, { parcelas: e.target.value })} />
              <span>x de R$</span>
              <input name="valor" className="valor" inputMode="decimal" required aria-label="Valor de cada parcela" placeholder="0,00" value={l.valor} onChange={(e) => mudar(i, { valor: e.target.value })} />
              {linhas.length > 1 && <button type="button" className="icone-botao" aria-label="Tirar esta parcelada" onClick={() => setLinhas(linhas.filter((_, j) => j !== i))}>✕</button>}
            </div>
          ))}
          <div className="parcelada">
            {linhas.length < 20 && <button type="button" className="botao secundario" onClick={() => setLinhas([...linhas, VAZIA])}>Outra parcelada</button>}
            <button className="botao secundario" disabled={!completas || !cabe || responder.isPending}>Salvar</button>
          </div>
          {completas && (cabe
            ? <small className="mudo">{resto > 100 ? `Os outros ${dinheiro(resto)} são à vista.` : "Não sobra nada à vista."}</small>
            : <small className="alerta">Passa do aumento de {dinheiro(a.aumento - a.antecipado)}.</small>)}
        </form>
      )}
      {responder.error && <div className="aviso erro" role="alert">{responder.error.message}</div>}
    </li>
  );
}
