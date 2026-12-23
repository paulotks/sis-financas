import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, dataCurta, dinheiro, nomeDoMes, type ACaminhoDoMes, type AumentoDoLimite } from "../lib/api";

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
              <details open={outros.some((a) => a.parcelas !== null)}>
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

function Aumento({ a, conta_id }: { a: AumentoDoLimite; conta_id: string }) {
  const qc = useQueryClient();
  const [n, setN] = useState(a.parcelas !== null && a.parcelas > 1 ? String(a.parcelas) : "");
  const [parcelada, setParcelada] = useState(a.parcelas !== null && a.parcelas > 1);
  const responder = useMutation({
    mutationFn: (parcelas: number | null) => api.responderACaminho({ conta_id, data: a.data, parcelas }),
    onSuccess: () => qc.invalidateQueries(),
  });
  const vezes = Number(n), valido = Number.isInteger(vezes) && vezes >= 2 && vezes <= 48;
  const escolher = (parcelas: number) => {
    setParcelada(false);
    responder.mutate(a.parcelas === parcelas ? null : parcelas); // clicar na resposta atual desfaz
  };
  return (
    <li>
      <div className="linha">
        <span>
          {dataCurta(a.dia)} <b className="num">{dinheiro(a.valor)}</b>
          {a.espera && <small className="alerta"> ⚠ Fora do gasto até você responder: como foi essa compra?</small>}
          {a.parcelas !== null && a.parcelas > 1 && <small className="mudo"> conta {dinheiro(a.soma)} neste mês (1 de {a.parcelas})</small>}
          {a.parcelas === 0 && <small className="mudo"> não conta</small>}
        </span>
        <span className="segmentado pequeno" role="group" aria-label={`Compra de ${dataCurta(a.dia)}, ${dinheiro(a.valor)}`}>
          <button className={a.parcelas === 1 ? "ativo" : ""} aria-pressed={a.parcelas === 1} disabled={responder.isPending} onClick={() => escolher(1)}>À vista</button>
          <button className={parcelada ? "ativo" : ""} aria-pressed={parcelada} disabled={responder.isPending} onClick={() => setParcelada(!parcelada)}>Parcelada</button>
          <button className={a.parcelas === 0 ? "ativo" : ""} aria-pressed={a.parcelas === 0} disabled={responder.isPending} onClick={() => escolher(0)}>Não é compra</button>
        </span>
      </div>
      {parcelada && (
        <form onSubmit={(e) => { e.preventDefault(); if (valido) responder.mutate(vezes); }}>
          <label>Em quantas vezes? <input name="vezes" type="number" inputMode="numeric" min={2} max={48} required value={n} onChange={(e) => setN(e.target.value)} /></label>
          <button className="botao secundario" disabled={!valido || responder.isPending}>Salvar</button>
          {valido && <small className="mudo">conta {dinheiro(Math.round(a.valor / vezes))} neste mês</small>}
        </form>
      )}
      {responder.error && <div className="aviso erro" role="alert">{responder.error.message}</div>}
    </li>
  );
}
