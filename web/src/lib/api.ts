// Chamadas da API local. Valores sempre em centavos (saída negativa).
// O formato das respostas é o da própria API (api/src/tipos.ts): campo renomeado lá vira erro de tipo aqui.
import type { Analises, AntecipadosLancados, ApagarContaManual, AumentoDoLimite, Bem, FaturaManual, CandidatosAPagamento, CandidatosDoCartao, Categoria, CategoriaComUsos, CompromissoCadastrado, CompromissoFatura, Compromissos, CompromissosDoAno, Conexao, Conta, ContaLinha, Contas, Grupo, Lancamento, LancamentoEditado } from "../../../api/src/tipos";
import type { ListaLancamentos, Meta, Metas, Ok, Orcamento, Parcelada, Patrimonio, Posicao, PreviaRegra, Recorrente, Regra, RegraCriada } from "../../../api/src/tipos";
import type { ResultadoSync, Resumo, Ritmo, Sentido, Sincronizacao, TotaisLancamentos } from "../../../api/src/tipos";
export type * from "../../../api/src/tipos";

/** Contas e cartões separados, sem grupo vazio. */
export const porTipo = (cs: Conta[]) =>
  ([["Contas", cs.filter((c) => c.tipo !== "CREDIT")], ["Cartões de crédito", cs.filter((c) => c.tipo === "CREDIT")]] as const).filter(([, l]) => l.length);

export const SENTIDOS: Record<Sentido, string> = { saida: "só saída", entrada: "só entrada" };

export interface EdicaoMeta {
  nome?: string;
  alvo?: number;
  prazo?: string | null;
  por_mes?: number;
  mes?: string; // o por_mes vale deste mês em diante
  medida?: Pick<Posicao, "origem" | "ref_id"> | null;
}

export interface EdicaoContaManual {
  nome?: string;
  tipo?: "cartao" | "carteira"; // só ao criar
  pessoa?: "PF" | "PJ";
  dia_vencimento?: number | null;
  dia_fechamento?: number | null;
  comeca_em?: string;
  texto_pagamento?: string | null;
}
/** Valor em centavos com sinal; categoria null = pelas regras; fatura null = a sugerida. */
export interface EdicaoLancManual {
  conta_id?: string;
  data?: string;
  valor?: number;
  descricao?: string;
  categoria_id?: number | null;
  fatura?: string | null;
  parcela?: number | null;
  total_parcelas?: number | null;
}

/** Compra antecipada: `valor` = centavos de uma parcela, positivo; hora e final nulos = não informados; categoria null = pelas regras. */
export interface EdicaoAntecipado {
  data?: string;
  hora?: string | null;
  descricao?: string;
  valor?: number;
  parcelas?: number;
  cartao_final?: string | null;
  categoria_id?: number | null;
}

/** "parcelas" no lugar de fim: a API grava fim = início + parcelas − 1. */
export type EdicaoCompromisso = Partial<Omit<CompromissoCadastrado, "id"> & { parcelas: number }>;

export interface FiltroLancamentos {
  mes?: string;
  conta?: string;
  categoria?: number;
  busca?: string;
  pendentes?: boolean;
  estornos?: boolean;
  sem_parcelas_antigas?: boolean;
  antecipados?: boolean;
  pessoa?: string;
}

async function req<T>(metodo: string, url: string, corpo?: unknown): Promise<T> {
  const r = await fetch(url, {
    method: metodo,
    headers: corpo !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: corpo !== undefined ? JSON.stringify(corpo) : undefined,
  });
  avisarCopia(r.headers.get("x-copia-de"));
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d as { erro?: string }).erro ?? `HTTP ${r.status}`);
  return d as T;
}

/** Quando a última resposta veio da cópia guardada no aparelho (PC desligado; public/sw.js), a data dela; senão null. */
let copiaDe: string | null = null;
const ouvintes = new Set<() => void>();
function avisarCopia(v: string | null) {
  if (v === copiaDe) return;
  copiaDe = v;
  ouvintes.forEach((f) => f());
}
export const copia = {
  ler: () => copiaDe,
  ouvir: (f: () => void) => (ouvintes.add(f), () => void ouvintes.delete(f)),
};

const qs = (p: Record<string, string | number | undefined | false>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== false && v !== "") s.set(k, String(v));
  const t = s.toString();
  return t ? `?${t}` : "";
};

const qsLancamentos = (f: FiltroLancamentos) => qs({ ...f, pendentes: f.pendentes ? "1" : undefined, estornos: f.estornos ? "1" : undefined, sem_parcelas_antigas: f.sem_parcelas_antigas ? "1" : undefined, antecipados: f.antecipados ? "1" : undefined });

export const api = {
  connectToken: (itemId?: string) => req<{ accessToken: string }>("POST", "/api/pluggy/connect-token", { itemId }),
  conexoes: () => req<Conexao[]>("GET", "/api/conexoes"),
  salvarConexao: (itemId: string) => req<ResultadoSync>("POST", "/api/conexoes", { itemId }),
  sincronizar: (itemId?: string) => req<Sincronizacao>("POST", "/api/sync", { itemId }),

  contas: () => req<Contas>("GET", "/api/contas"),
  editarConta: (id: string, d: { apelido?: string | null; pessoa?: "PF" | "PJ"; oculta?: boolean; usa_reservas?: boolean }) =>
    req<ContaLinha>("PATCH", `/api/contas/${id}`, d),
  criarContaManual: (d: EdicaoContaManual & { nome: string; tipo: "cartao" | "carteira" }) => req<ContaLinha>("POST", "/api/contas/manuais", d),
  editarContaManual: (id: string, d: EdicaoContaManual) => req<ContaLinha>("PATCH", `/api/contas/manuais/${id}`, d),
  oQueApagarConta: (id: string) => req<ApagarContaManual>("GET", `/api/contas/manuais/${id}/apagar`),
  apagarContaManual: (id: string, v: ApagarContaManual) => req<Ok>("DELETE", `/api/contas/manuais/${id}${qs({ lancamentos: v.lancamentos, total: v.total })}`),
  definirFaturaManual: (id: string, mes: string, valor: number) => req<FaturaManual>("PUT", `/api/contas/manuais/${id}/faturas/${mes}`, { valor }),
  candidatosDoCartao: (id: string) => req<CandidatosDoCartao>("GET", `/api/contas/manuais/${id}/candidatos`),

  meses: () => req<string[]>("GET", "/api/meses"),
  lancamentos: (f: FiltroLancamentos) => req<ListaLancamentos>("GET", `/api/lancamentos${qsLancamentos(f)}`),
  totaisLancamentos: (f: FiltroLancamentos) => req<TotaisLancamentos>("GET", `/api/lancamentos/totais${qsLancamentos(f)}`),
  editarLancamento: (
    id: string,
    d: { descricao?: string; categoria_id?: number | null; notas?: string | null; tags?: string[]; ignorado?: boolean; paga_conta_id?: string | null },
  ) => req<LancamentoEditado>("PATCH", `/api/lancamentos/${encodeURIComponent(id)}`, d),
  criarLancManual: (d: EdicaoLancManual & { conta_id: string; data: string; valor: number; descricao: string }) => req<Lancamento>("POST", "/api/lancamentos/manuais", d),
  editarLancManual: (id: string, d: EdicaoLancManual) => req<Lancamento>("PATCH", `/api/lancamentos/manuais/${encodeURIComponent(id)}`, d),
  apagarLancManual: (l: Pick<Lancamento, "id" | "descricao" | "valor_centavos">) =>
    req<Ok>("DELETE", `/api/lancamentos/manuais/${encodeURIComponent(l.id)}${qs({ descricao: l.descricao, valor: l.valor_centavos })}`),

  lancarAntecipados: (conta_id: string, compras: (EdicaoAntecipado & { outra_compra?: string[] })[]) => req<AntecipadosLancados>("POST", "/api/lancamentos/antecipados", { conta_id, compras }),
  editarAntecipado: (id: string, d: EdicaoAntecipado) => req<Lancamento>("PATCH", `/api/lancamentos/antecipados/${encodeURIComponent(id)}`, d),
  apagarAntecipado: (l: Pick<Lancamento, "id" | "descricao" | "valor_centavos">) =>
    req<Ok>("DELETE", `/api/lancamentos/antecipados/${encodeURIComponent(l.id)}${qs({ descricao: l.descricao, valor: l.valor_centavos })}`),
  oficiaisDoAntecipado: (id: string) => req<Lancamento[]>("GET", `/api/lancamentos/antecipados/${encodeURIComponent(id)}/oficiais`),
  juntarAntecipado: (id: string, oficial_id: string) => req<Lancamento>("PUT", `/api/lancamentos/antecipados/${encodeURIComponent(id)}/oficial`, { oficial_id }),
  separarAntecipado: (id: string) => req<Lancamento>("DELETE", `/api/lancamentos/antecipados/${encodeURIComponent(id)}/oficial`),

  comprasDoEstorno: (id: string) => req<Lancamento[]>("GET", `/api/lancamentos/${encodeURIComponent(id)}/compras`),

  resumo: (mes: string, pessoa = "PF") => req<Resumo>("GET", `/api/resumo${qs({ mes, pessoa })}`),

  /** compra: false = não é compra, null = desfaz; o que não está nas parceladas é à vista. */
  responderACaminho: (d: { conta_id: string; data: string; compra: boolean | null; parceladas?: Parcelada[] }) => req<AumentoDoLimite>("PUT", "/api/a-caminho", d),

  recorrentes: (pessoa: string) => req<Recorrente[]>("GET", `/api/recorrentes${qs({ pessoa })}`),
  decidirRecorrente: (d: { chave: string; valor: number; status: Recorrente["status"] }) => req<Ok>("PUT", "/api/recorrentes", d),

  patrimonio: (pessoa: string) => req<Patrimonio>("GET", `/api/patrimonio${qs({ pessoa })}`),
  criarBem: (d: { nome: string; valor_centavos: number; pessoa: "PF" | "PJ" }) => req<Bem>("POST", "/api/bens", d),
  editarBem: (id: number, d: { nome?: string; valor_centavos?: number }) => req<Bem>("PATCH", `/api/bens/${id}`, d),
  apagarBem: (id: number) => req<Ok>("DELETE", `/api/bens/${id}`),

  metas: (mes: string) => req<Metas>("GET", `/api/metas${qs({ mes })}`),
  criarMeta: (d: EdicaoMeta & { nome: string; tipo: Meta["tipo"] }) => req<Meta>("POST", "/api/metas", d),
  editarMeta: (id: number, d: EdicaoMeta & { encerrada?: boolean }) => req<Meta>("PATCH", `/api/metas/${id}`, d),
  apagarMeta: (id: number) => req<Ok>("DELETE", `/api/metas/${id}`),

  ritmo: (mes: string) => req<Ritmo>("GET", `/api/ritmo${qs({ mes })}`),
  compromissos: (mes: string) => req<Compromissos>("GET", `/api/compromissos${qs({ mes })}`),
  compromissosDoAno: (ano: string) => req<CompromissosDoAno>("GET", `/api/compromissos/ano${qs({ ano })}`),
  criarCompromisso: (d: EdicaoCompromisso & Pick<CompromissoCadastrado, "nome" | "valor" | "dia">) => req<CompromissoCadastrado>("POST", "/api/compromissos/manuais", d),
  editarCompromisso: (id: number, d: EdicaoCompromisso) => req<CompromissoCadastrado>("PATCH", `/api/compromissos/manuais/${id}`, d),
  apagarCompromisso: (id: number) => req<Ok>("DELETE", `/api/compromissos/manuais/${id}`),
  marcarCompromisso: (id: number, mes: string, pago: boolean) => req<Ok>("PUT", `/api/compromissos/manuais/${id}/pago`, { mes, pago }),
  informarFatura: (conta: string, mes: string, d: { valor: number; visto_em?: string }) => req<CompromissoFatura>("PUT", `/api/compromissos/faturas/${conta}/${mes}`, d),
  apagarFaturaInformada: (conta: string, mes: string) => req<Ok>("DELETE", `/api/compromissos/faturas/${conta}/${mes}`),
  candidatos: (id: number, mes: string) => req<CandidatosAPagamento>("GET", `/api/compromissos/manuais/${id}/candidatos${qs({ mes })}`),

  analises: (mes: string) => req<Analises>("GET", `/api/analises${qs({ mes })}`),
  definirInicio: (mes: string | null) => req<Ok>("PUT", "/api/analises/inicio", { mes }),

  orcamento: (mes: string) => req<Orcamento>("GET", `/api/orcamento${qs({ mes })}`),
  salvarOrcamento: (d: { mes: string; categoria_id: number; valor_centavos: number }) => req<Ok>("PUT", "/api/orcamento", d),

  categorias: () => req<CategoriaComUsos[]>("GET", "/api/categorias"),
  criarCategoria: (d: { nome: string; grupo: Categoria["grupo"]; cor?: string }) => req<Categoria>("POST", "/api/categorias", d),
  apagarCategoria: (id: number) => req<Ok>("DELETE", `/api/categorias/${id}`),
  mesclarCategoria: (id: number, destino: number) =>
    req<Ok & { lancamentos: number; regras: number }>("POST", `/api/categorias/${id}/mesclar`, { destino }),
  regras: () => req<Regra[]>("GET", "/api/regras"),
  previaRegra: (padrao: string, sentido: Sentido | null, categoria: number | null) =>
    req<PreviaRegra>("GET", `/api/regras/previa${qs({ padrao, sentido: sentido ?? undefined, categoria_id: categoria ?? undefined })}`),
  criarRegra: (d: { padrao: string; sentido: Sentido | null; categoria_id: number }) => req<RegraCriada>("POST", "/api/regras", d),
  apagarRegra: (id: number) => req<Ok & { recategorizados: number }>("DELETE", `/api/regras/${id}`),
};

/** Texto inicial de uma regra: a descrição sem a parcela nem os números do fim. Precisa ser um trecho contínuo do original. */
export const sugerirPadrao = (original: string) => {
  const limpo = original.replace(/\s*\d{1,2}\/\d{1,2}\s*$/, "").replace(/[\s\d*#.,:/|-]+$/, "").trim();
  return (limpo.length >= 3 ? limpo : original.trim()).slice(0, 120);
};

// ---- formatação ----
const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
export const dinheiro = (centavos: number | null | undefined) => (centavos == null ? "—" : brl.format(centavos / 100));
const brlCurto = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL", notation: "compact", maximumFractionDigits: 1 });
const reais = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** "1.234,56", sem o "R$": para grade de valores, em que o símbolo em toda célula só ocupa espaço. */
export const semSimbolo = (centavos: number) => reais.format(centavos / 100);
/** "R$ 1,2 mil": para estimativa, em que os centavos dariam uma precisão que não existe. */
export const dinheiroCurto = (centavos: number) => brlCurto.format(centavos / 100);
/** "1.234,56" -> 123456 centavos; vazio = 0; o que não for número = null. */
export const lerDinheiro = (texto: string): number | null => {
  const t = texto.replace(/[R$\s]/g, "");
  if (!t) return 0;
  const n = t.includes(",") || !/^-?\d+\.\d{1,2}$/.test(t) ? t.replace(/\./g, "").replace(",", ".") : t; // "12.50" é decimal; "1.234" é milhar
  return /^-?\d*\.?\d+$/.test(n) ? Math.round(Number(n) * 100) : null;
};
export const dataCurta = (iso: string) => {
  const [a, m, d] = iso.slice(0, 10).split("-");
  return `${d}/${m}${a !== String(new Date().getFullYear()) ? "/" + a.slice(2) : ""}`;
};
/** Horário do app (local, "AAAA-MM-DD HH:MM:SS[.mmm]") ou do banco (UTC, com Z). Com o "T", o do app vale como local em todo navegador. */
export const quando = (iso: string | null) =>
  iso ? new Date(iso.replace(" ", "T")).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "nunca";
/** O Meu Pluggy atualiza 1x por dia: passou de 48 h, o banco está atrasado. */
export const dadosVelhos = (iso: string | null) => iso !== null && Date.now() - Date.parse(iso) > 48 * 3_600_000;
export const nomeMes = (mes: string) => {
  const [a, m] = mes.split("-").map(Number);
  const s = new Date(a, m - 1, 1).toLocaleDateString("pt-BR", { month: "long", year: "numeric" });
  return s.charAt(0).toUpperCase() + s.slice(1);
};
/** "Novembro", sem o ano. */
export const nomeDoMes = (mes: string) => nomeMes(mes).split(" ")[0];
/** "nov/26" */
export const mesCurto = (mes: string) => `${nomeMes(mes).slice(0, 3).toLowerCase()}/${mes.slice(2, 4)}`;
/** Com o que o mês aberto se compara (o `teto`): sem renda conhecida, o orçado. */
export const limiteTexto = (r: Ritmo) => (r.renda.esperada === null ? "o orçado" : r.metas > 0 ? "a renda menos as metas" : "a renda esperada");
/** O nível em palavras e símbolo, para não depender só da cor. */
export const nivelTexto = (r: Ritmo) => {
  if (!r.nivel) return null;
  const limite = r.orcado > 0 ? "orçado" : "renda";
  const fechado = r.situacao === "fechado";
  if (r.nivel === "verde") return { icone: "✓", texto: `${fechado ? "Coube" : "Dentro"} ${limite === "renda" ? (fechado ? "na renda" : "da renda") : (fechado ? "no orçado" : "do orçado")}` };
  if (r.nivel === "amarelo" && r.falta_metas > 0) return { icone: "!", texto: fechado ? "Não sobrou para as metas" : "Não sobra para as metas" };
  if (r.nivel === "amarelo") return { icone: "!", texto: fechado ? "Passou do orçado" : "Passando do orçado" };
  return { icone: "▲", texto: fechado ? "Gastou mais do que entrou" : "Estourando a renda" };
};
export const somarMes = (mes: string, delta: number) => {
  const [a, m] = mes.split("-").map(Number);
  const d = new Date(a, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
export const hoje = () => new Date().toLocaleDateString("sv"); // "sv" = AAAA-MM-DD local; em UTC o dia virava às 21h
export const mesAtual = () => hoje().slice(0, 7);
/** Só as categorias da Pluggy que ficam pendentes (as outras viram categoria nossa no mapa). Nomes da documentação em português. */
const PLUGGY_PT: Record<string, string> = {
  "Transfer - PIX": "Transferência - PIX",
  "Transfer - Internal": "Transferência - Interna",
  "Transfer - Foreign Exchange": "Transferência - Câmbio",
  Transfers: "Transferências",
  Services: "Serviços",
  Insurance: "Seguro",
  "Entrepreneurial activities": "Atividades empreendedoras",
};
export const nomePluggy = (categoria: string) => PLUGGY_PT[categoria] ?? categoria;
export const GRUPOS: Record<Grupo, string> = {
  essencial: "Essencial",
  estilo_de_vida: "Estilo de vida",
  financeiro: "Financeiro",
  renda: "Renda",
  transferencia: "Transferência (fora do resumo)",
};

/**
 * Abre por baixo todas as telas (todos os meses, PF e PJ), pelas mesmas chamadas das páginas: a cópia do
 * service worker (public/sw.js) fica com o app inteiro para ver com o PC desligado. Só quando a versão dos dados
 * (GET /api/versao) mudou desde a última cópia deste aparelho.
 * Fica de fora o que depende de filtro digitado (busca, conta, categoria em Lançamentos).
 */
let guardando = false;
export async function guardarTudo() {
  if (guardando || !navigator.serviceWorker?.controller) return; // sem service worker no ar (dev, 1ª visita), nada seria guardado
  guardando = true;
  try {
    const { versao } = await req<{ versao: string }>("GET", "/api/versao");
    if (copiaDe !== null) return; // a resposta veio da cópia: PC fora do ar
    let guardada: string | null = null;
    try { guardada = localStorage.getItem("versao_guardada"); } catch { /* sem localStorage: guarda sempre */ }
    if (guardada === versao) return;
    if (!(await baixarTudo())) return; // caiu no meio: a cópia ficou incompleta, tenta de novo na próxima
    try { localStorage.setItem("versao_guardada", versao); } catch { /* idem */ }
  } catch {
    // PC fora do ar: tenta na próxima
  } finally {
    guardando = false;
  }
}

/** true se tudo veio do PC (nada falhou, nada da cópia). */
async function baixarTudo() {
  const meses = [...new Set([mesAtual(), ...(await api.meses().catch(() => []))])];
  const anos = [...new Set(meses.map((m) => m.slice(0, 4)))];
  const pedidos: (() => Promise<unknown>)[] = [
    () => import("../pages/Analises"), // o código da página de gráficos, que só carrega quando abre
    api.contas, api.categorias, api.regras, api.conexoes,
    ...["PF", "PJ"].flatMap((p) => [() => api.patrimonio(p), () => api.recorrentes(p)]),
    ...anos.map((a) => () => api.compromissosDoAno(a)),
    ...meses.flatMap((mes) => [
      () => api.ritmo(mes), () => api.orcamento(mes), () => api.metas(mes), () => api.compromissos(mes), () => api.analises(mes),
      ...["PF", "PJ"].flatMap((pessoa) => [
        () => api.resumo(mes, pessoa),
        () => api.lancamentos({ mes, pessoa }), // mesmo endereço da tela, sem filtro
        () => api.totaisLancamentos({ mes, pessoa }),
      ]),
    ]),
  ];
  // 3 de cada vez, para não pesar no PC
  const fila = pedidos.values();
  let falhas = 0;
  await Promise.all([0, 1, 2].map(async () => {
    for (const p of fila) await p().catch(() => falhas++);
  }));
  return falhas === 0 && copiaDe === null;
}
