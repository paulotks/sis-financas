// Lançamentos antecipados sem base nem servidor: o casamento, o desconto no limite e o sorteio.
// SORTEIO=60000 npx tsx --test test/antecipados.puro.test.ts = o sorteio longo (cerca de um minuto; SEMENTE muda a sequência); na suíte vai o curto.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sis-financas-puro-")); // importar a-caminho.ts abre uma base
Object.assign(process.env, { DB_PATH: path.join(dir, "t.db"), COPIAS_DIR: path.join(dir, "copias") });
const { casarAntecipados, jaLancadas } = await import("../src/antecipados.js");
const { aumentosACaminho } = await import("../src/a-caminho.js");
const { db } = await import("../src/db.js");
after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

type Compra = Parameters<typeof casarAntecipados>[0][number];
const maio = (n: number) => `2031-05-${String(n).padStart(2, "0")}`;
const c = (id: string, d: number, hora: string | null, valor: number, extra: Partial<Compra> = {}): Compra =>
  ({ id, data: maio(d), hora, valor, parcelas: 1, final: null, nome: id, classe: extra.nome ?? id, ...extra });
const casar = (as: Compra[], os_: Compra[], sep: string[] = []) =>
  Object.fromEntries(casarAntecipados(as, os_, new Set(sep)).map((p) => [p.antecipado, p.oficial + (p.duvida ? "?" : "")]));

test("casar: hora a até 5 minutos, também na virada do dia; valor, parcelas e final mandam; a 1ª parcela leva os centavos", () => {
  assert.deepEqual(casar([c("a", 1, "22:58", 1000)], [c("o", 1, "22:59", 1000)]), { a: "o" });
  assert.deepEqual(casar([c("a", 1, "23:59", 1000)], [c("o", 2, "00:01", 1000)]), { a: "o" });
  assert.deepEqual(casar([c("a", 1, "10:00", 1000)], [c("o", 1, "10:05", 1000)]), { a: "o" });
  assert.deepEqual(casar([c("a", 1, "10:00", 1000)], [c("o", 1, "10:06", 1000)]), { a: "o?" });
  assert.deepEqual(casar([c("a", 1, "10:00", 1000, { final: "1111" })], [c("o", 1, "10:00", 1000, { final: "2222" })]), { a: "o?" });
  assert.deepEqual(casar([c("a", 1, "10:00", 3333, { parcelas: 3 })], [c("o", 1, "10:00", 3334, { parcelas: 3 })]), { a: "o" });
  assert.deepEqual(casar([c("a", 1, "10:00", 1000)], [c("o", 1, "10:00", 1001)]), { a: "o?" }); // à vista não tem folga: valor diferente se confere
  assert.deepEqual(casar([c("a", 1, "10:00", 1000)], [c("o", 1, "10:00", 1000, { parcelas: 2 })]), { a: "o?" });
  assert.deepEqual(casar([c("a", 1, "10:00", 1000)], [c("o", 1, "15:00", 4000), c("p", 3, "10:00", 1000)]), {});
});

test("casar: sem hora vale o dia; o vizinho, outro valor com o mesmo nome e o empate entre diferentes pedem conferência", () => {
  assert.deepEqual(casar([c("a", 1, null, 1000)], [c("o", 1, "15:00", 1000)]), { a: "o" });
  assert.deepEqual(casar([c("a", 1, null, 1000)], [c("o", 2, null, 1000)]), { a: "o?" });
  assert.deepEqual(casar([c("a", 1, null, 10000, { nome: "Cantina Bela" })], [c("o", 1, "15:00", 11000, { nome: "CANTINA*BELA" })]), { a: "o?" });
  assert.deepEqual(casar([c("a", 1, null, 10000, { nome: "Cantina Bela" })], [c("o", 1, "15:00", 11000, { nome: "LOJA" })]), {});
  // o nome desempata; sem ele, ninguém junta em silêncio, mas os dois saem da soma
  const lojas = [c("a", 1, null, 1000, { nome: "Cantina Bela" }), c("b", 1, null, 1000, { nome: "Banca Sol" })];
  assert.deepEqual(casar(lojas, [c("o", 1, null, 1000, { nome: "BANCA SOL LTDA" }), c("p", 1, null, 1000, { nome: "CANTINA" })]), { a: "p", b: "o" });
  assert.deepEqual(casar(lojas, [c("o", 1, null, 1000, { nome: "XX" }), c("p", 1, null, 1000, { nome: "YY" })]), { a: "o?", b: "p?" });
  assert.deepEqual(casar([lojas[0]], [c("o", 1, null, 1000, { nome: "XX" }), c("p", 1, null, 1000, { nome: "YY" })]), { a: "o?" });
});

test("casar: a cidade no fim do nome do banco não é a loja: vizinhas de valor próximo não viram dúvida", () => {
  const doBanco = (loja: string) => `${loja.padEnd(25)}.${"PORTO BELO".padEnd(11)}BRA`; // 40 posições: loja, cidade, país
  const a = c("a", 1, null, 10000, { nome: doBanco("PAG*CANTINA") });
  assert.deepEqual(casar([a], [c("o", 1, null, 11000, { nome: doBanco("PAG*BANCA SOL") })]), {});
  assert.deepEqual(casar([a], [c("o", 1, null, 11000, { nome: doBanco("CANTINA LTDA") })]), { a: "o?" });
  assert.deepEqual(casar([{ ...a, nome: "Mercado Porto" }], [c("o", 1, null, 11000, { nome: doBanco("PAG*BANCA SOL") })]), {});
});

test("casar: um para um; iguais no mesmo dia não vão para a mesma oficial, e o par separado não volta", () => {
  const iguais = [c("a", 1, null, 1500, { nome: "Café" }), c("b", 1, null, 1500, { nome: "Café" })];
  assert.deepEqual(casar(iguais, [c("o", 1, null, 1500)]), { a: "o" }); // trocáveis: tanto faz qual
  assert.deepEqual(casar(iguais, [c("o", 1, null, 1500), c("p", 1, null, 1500)]), { a: "o", b: "p" });
  const comHora = [c("a", 1, "10:00", 1500), c("b", 1, "10:03", 1500)];
  assert.deepEqual(casar(comHora, [c("o", 1, "10:03", 1500)]), { b: "o" });
  assert.deepEqual(casar(comHora, [c("o", 1, "10:03", 1500), c("p", 1, "10:00", 1500)]), { a: "p", b: "o" });
  assert.deepEqual(casar([iguais[0]], [c("o", 1, null, 1500)], ["a|o"]), {});
  // a que diz o final escolhe antes da que não diz
  assert.deepEqual(casar([c("a", 1, null, 900), c("b", 1, null, 900, { final: "1111" })], [c("o", 1, null, 900, { final: "1111" }), c("p", 1, null, 900, { final: "2222" })]), { a: "p", b: "o" });
});

test("repetir o print: a mesma hora basta, sem hora vale o nome, e a segunda igual é outra compra", () => {
  const ja = (novas: Compra[], existentes: Compra[]) => jaLancadas(novas, existentes).iguais;
  const a = c("a", 1, "10:00", 1500, { nome: "Café Sol" });
  assert.deepEqual(ja([{ ...a, nome: "CAFE" }, { ...a, hora: "15:00" }], [a]), ["a", null]);
  assert.deepEqual(ja([{ ...a, hora: null, nome: "CAFÉ SOL" }, { ...a, hora: null, nome: "Outra" }], [a]), ["a", null]);
  assert.deepEqual(ja([a, a], [a]), ["a", null]);
  assert.deepEqual(ja([a, a], [a, { ...a, id: "b" }]), ["a", "b"]);
  assert.deepEqual(ja([{ ...a, final: "1111" }], [{ ...a, final: "2222" }]), [null]);
  // um dia depois, outro valor ou outra quantidade de parcelas é outra
  assert.deepEqual(ja([{ ...a, data: maio(2) }, { ...a, valor: 1501 }, { ...a, parcelas: 2 }], [a]), [null, null, null]);
});

// ---------------- desconto no aumento do limite ----------------

const fotos = (...reais: number[]) => reais.map((r, i) => ({ data: maio(i + 1), saldo: r * 100 }));
const ant = (d: number, reais: number, parcelas = 1) => ({ data: maio(d), valor: Math.round(reais * 100), parcelas });
type Args = Parameters<typeof aumentosACaminho>;
const caminho = (f: Args[0], as: Args[1], respostas: Args[2] = [], chegadas: Args[1] = []) =>
  aumentosACaminho(f, chegadas, respostas, f.at(-1)!.data, as).map((a) => [a.data.slice(8), a.valor / 100, a.soma / 100, a.espera]);

test("limite: o antecipado desconta parcela × N, uma vez só, esteja em que leitura estiver; explicado inteiro, a pergunta some", () => {
  assert.deepEqual(caminho(fotos(1000, 2200), [ant(1, 1200, 12)]), []);
  assert.deepEqual(caminho(fotos(1000, 2201), [ant(1, 1200.4, 12)]), []); // arredondamento do banco
  assert.deepEqual(caminho(fotos(1000, 2250), [ant(1, 1200, 12)]), [["02", 50, 50, false]]);
  assert.deepEqual(caminho(fotos(1000, 1000), [ant(2, 1200, 12)]), []); // ainda não subiu
  assert.deepEqual(caminho(fotos(1000, 1040, 1100), [ant(2, 60)]), [["02", 40, 40, false]]); // a do dia 2 está na leitura do dia 3, onde cabe
  assert.deepEqual(caminho(fotos(1000, 1100, 1160), [ant(2, 100)]).reduce((s, a) => s + (a[2] as number), 0), 60);
  assert.deepEqual(caminho(fotos(1000, 1100, 1200), [ant(3, 100)]), [["02", 100, 100, false]]); // fora do alcance do dia 2
  assert.deepEqual(caminho(fotos(1000, 1100, 1150), [ant(1, 100), ant(2, 50)]), []);
  // junto com o que já chegou: a oficial encerra o dia dela e o antecipado continua descontando
  assert.deepEqual(caminho(fotos(1000, 1100, 1150), [ant(2, 50)], [], [ant(1, 100)]), []);
});

test("limite: o desconto sai primeiro do que já soma; a pergunta grande não some por uma compra que talvez nem tenha subido", () => {
  // 1000 em 10x (respondida) e 80 à vista antecipada: tirar os 80 da parcelada deixaria a de 80 contada duas vezes
  const r = [{ data: maio(2), aumento: 100000, parceladas: [{ valor: 10000, parcelas: 10 }] }];
  assert.deepEqual(caminho(fotos(1000, 2000, 2080), [ant(2, 80)], r), [["02", 1000, 100, false]]);
  assert.deepEqual(caminho(fotos(1000, 2000, 2080), [ant(2, 80)]), [["02", 1000, 0, true]]);
  assert.deepEqual(caminho(fotos(1000, 2000, 2450), [ant(2, 1000)]).reduce((s, a) => s + (a[2] as number), 0), 450);
  assert.deepEqual(caminho(fotos(1000, 1510), [ant(2, 80)]), [["02", 430, 0, true]]);
  // a parcelada respondida que depois foi lançada antes: sai da lista; se a lista fala de outra igual, fica
  assert.deepEqual(caminho(fotos(1000, 2050), [ant(1, 1000, 10)], [{ ...r[0], aumento: 105000 }]), [["02", 50, 50, false]]);
  assert.deepEqual(caminho(fotos(1000, 3000), [ant(1, 1000, 10)], [{ ...r[0], aumento: 200000 }]), [["02", 1000, 100, false]]);
  assert.deepEqual(caminho(fotos(1000, 2000, 2080), [ant(2, 80)], [{ ...r[0], parceladas: null }]), [["02", 1000, 0, false]]);
});

test("a forma dos prints: 2x, 12x e quatro pequenas, duas iguais; em qualquer parte lançada, o limite explica só o resto", () => {
  const compras = [ant(1, 600, 2), ant(1, 600, 12), ant(1, 20), ant(2, 10), ant(2, 15), ant(2, 15)]; // noite da véspera e dia da leitura
  for (const f of [fotos(1000, 2260), fotos(1000, 2230, 2260), fotos(1000, 2220, 2260)])
    for (let quais = 0; quais < 64; quais++) {
      const as = compras.filter((_, i) => (quais >> i) & 1), falta = 1260 - as.reduce((s, a) => s + a.valor / 100, 0);
      assert.equal(caminho(f, as).reduce((s, a) => s + (a[1] as number), 0), falta, `${quais} em ${f.length} leituras`);
    }
});

test("sorteio: nunca conta a mesma compra duas vezes; com tudo lançado, o total não muda até a última chegar", () => {
  const N = Number(process.env.SORTEIO ?? 1500);
  let semente = Number(process.env.SEMENTE ?? 20312);
  const sorteio = (de: number, ate: number) => { // semente fixa (LCG)
    semente = (semente * 1103515245 + 12345) % 2147483648;
    return de + Math.floor((semente / 2147483648) * (ate - de + 1));
  };
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const conta = { editados: 0, repetidos: 0, dias: 0, firmes: 0, duvidas: 0, trocados: 0, completos: 0, aMenos: 0 };
  for (let n = 0; n < N; n++) {
    const modo = n % 3 === 0 ? "tudo" : n % 3 === 1 ? "parte" : n % 6 === 2 ? "nada" : "parte", comHora = sorteio(0, 3) > 0, foraDeOrdem = n % 4 === 1, pagamentos = n % 5 === 0;
    const mudou = Array<number>(15).fill(0);
    const compras: { o: Compra; a: Compra | null; total: number; leitura: number; chega: number; lancada: number; print: Compra | null; edita: number }[] = [];
    const certos = new Map<string, Compra | null>();
    let chega = 0;
    for (let d = 1; d <= 12; d++) {
      chega = foraDeOrdem ? d + sorteio(0, 6) : Math.max(chega, d + sorteio(0, 6));
      const quantas = sorteio(0, 4), corte = sorteio(0, quantas), minutos = Array.from({ length: quantas }, () => sorteio(0, 1430)).sort((x, y) => x - y);
      let anterior = 0;
      for (let i = 0; i < quantas; i++) {
        const parcelas = sorteio(1, 6) === 1 ? sorteio(2, 12) : 1, repete = i > 0 && sorteio(1, 5) === 1; // igual à anterior, no mesmo dia
        const total = repete ? anterior : sorteio(1, 8) === 1 ? sorteio(50000, 150000) : sorteio(300, 20000);
        anterior = total;
        const demais = Math.floor(total / parcelas), primeira = total - demais * (parcelas - 1), leitura = i < corte ? d : d + 1, id = `${n}-${d}-${i}`;
        const loja = `loja ${"abcdefgh"[sorteio(0, 7)].repeat(4)}`, semHora = sorteio(1, 12) === 1, m = minutos[i];
        const o = c(`o${id}`, d, semHora ? null : hhmm(m), primeira, { parcelas, nome: sorteio(0, 1) ? loja : "PAG*XY" });
        const lanca = modo === "tudo" || (modo === "parte" && sorteio(0, 1) === 1);
        // o print arredonda o minuto; da parcelada pode mostrar a 1ª ou as outras
        const a = lanca ? c(`a${id}`, d, comHora ? hhmm(Math.max(0, m - sorteio(0, 1))) : null, sorteio(0, 1) ? primeira : demais, { parcelas, nome: loja }) : null;
        // um em quatro foi lido errado (loja, valor ou dia) e o Paulo corrige de 0 a 4 dias depois; `a` é sempre como está hoje
        const lancada = d + (modo === "tudo" ? 0 : sorteio(0, 3)), qual = sorteio(0, 11), nomeErrado = "nome trocado";
        const print = !a ? null : qual === 0 ? { ...a, nome: nomeErrado } : qual === 1 ? { ...a, valor: Math.round(a.valor * 1.04) } : qual === 2 && d > 1 ? { ...a, data: maio(d - 1) } : a;
        compras.push({ o, a: print, total, leitura, chega, lancada, print, edita: print === a ? 0 : lancada + sorteio(0, 4) });
        certos.set(`a${id}`, a);
        if (leitura <= 14) mudou[leitura] += total;
      }
      if (pagamentos && sorteio(1, 5) === 1) mudou[d] -= sorteio(500, 200000);
    }
    let nivel = 500000;
    const leituras = mudou.slice(1).map((m, i) => ({ data: maio(i + 1), saldo: Math.round((nivel += m) / 100) * 100 }));
    const firmes = new Map<string, string>(); // na base o par firme fica; a dúvida se refaz
    for (let d = 2; d <= 14; d++) {
      for (const x of compras) if (x.edita === d || (d === 2 && x.edita && x.edita < 2)) if (!firmes.has(x.a!.id)) (x.a = certos.get(x.a!.id)!, conta.editados++);
      const vieram = compras.filter((x) => x.chega <= d), lancadas = compras.filter((x) => x.a && x.lancada <= d && Number(x.a.data.slice(8)) <= d);
      // o print repetido, como veio: cada compra já lançada se reconhece, editada, juntada ou esperando, e nada se grava
      const guardadas = [...lancadas.map((x) => x.print!), ...lancadas.map((x) => x.a!)], repetido = jaLancadas(lancadas.map((x) => x.print!), guardadas).iguais;
      assert.ok(repetido.every((id) => id !== null) && new Set(repetido).size === lancadas.length, `print repetido, sequência ${n}, dia ${d}`);
      conta.repetidos += repetido.length;
      const usadas = new Set(firmes.values());
      const pares = casarAntecipados(lancadas.flatMap((x) => (firmes.has(x.a!.id) ? [] : [x.a!])), vieram.map((x) => x.o).filter((o) => !usadas.has(o.id)));
      for (const p of pares) if (!p.duvida) firmes.set(p.antecipado, p.oficial);
      const fora = new Set([...firmes.keys(), ...pares.map((p) => p.antecipado)]), todasOficiais = [...firmes.values(), ...pares.filter((p) => p.duvida).map((p) => p.oficial)];
      assert.equal(new Set(todasOficiais).size, todasOficiais.length); // um para um
      const esperam = lancadas.filter((x) => !fora.has(x.a!.id));
      const aumentos = aumentosACaminho(leituras.slice(0, d), vieram.map((x) => ({ data: x.o.data, valor: x.o.valor * x.o.parcelas, parcelas: x.o.parcelas })), [], maio(d),
        esperam.map((x) => ({ data: x.a!.data, valor: x.a!.valor * x.a!.parcelas, parcelas: x.a!.parcelas })));
      const soma = vieram.reduce((s, x) => s + x.o.valor, 0) + esperam.reduce((s, x) => s + x.a!.valor, 0) + aumentos.reduce((s, a) => s + a.soma, 0);
      // o máximo que pode ser verdade: uma parcela do que chegou ou foi lançado, e o que está no limite e ninguém disse o que é
      const sabidas = new Set([...vieram, ...lancadas]);
      const real = [...sabidas].reduce((s, x) => s + x.o.valor, 0) + compras.filter((x) => !sabidas.has(x) && x.leitura > 1 && x.leitura <= d).reduce((s, x) => s + x.total, 0);
      const onde = `sequência ${n} (${modo}), dia ${d}: ${soma} contra ${real}`;
      // o lido errado que ainda espera o banco e a correção: o valor errado soma, e o dia errado pode não achar o aumento. Se a do banco já chegou, não há folga
      const errados = esperam.filter((x) => x.a !== certos.get(x.a!.id) && !vieram.includes(x));
      const folga = errados.reduce((s, x) => s + Math.max(0, x.a!.valor - x.o.valor) + (x.a!.data !== x.o.data ? x.total : x.a!.valor * x.a!.parcelas - x.total + 100), 0);
      assert.ok(soma <= real + 100 * aumentos.length + folga, onde);
      if (modo === "tudo" && !lancadas.some((x) => x.a !== certos.get(x.a!.id))) {
        // centavos: o print pode ter mostrado o valor das outras parcelas; à parte, nada muda
        const centavos = lancadas.reduce((s, x) => s + Math.abs(x.o.valor - x.a!.valor), 0);
        assert.ok(aumentos.length === 0 && Math.abs(soma - real) <= centavos, `tudo lançado, ${onde}`);
        conta.completos++;
      }
      conta.dias++;
      conta.duvidas += pares.filter((p) => p.duvida).length;
      if (soma < real - 100) conta.aMenos++;
    }
    conta.firmes += firmes.size;
    for (const [a, o] of firmes) if (a.slice(1) !== o.slice(1)) conta.trocados++;
  }
  if (process.env.SORTEIO) console.log(conta);
  assert.ok(conta.firmes > N && conta.duvidas > 0);
});
