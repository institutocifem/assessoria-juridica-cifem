// CIFEM - Assessoria Jurídica (chat de IA + CRM simples)
// Cloudflare Worker (ES module, sem dependências).
//
// Bindings / secrets esperados:
//   KV namespace : LEADS
//   Secrets      : GEMINI_API_KEY, ADMIN_TOKEN   (wrangler secret put ...)
//   Vars         : GEMINI_MODEL (padrão gemini-3.5-flash-lite), ALLOWED_ORIGIN (opcional)
//
// A chave do Gemini nunca vai para o navegador: o front fala só com este Worker.

const MODELO_PADRAO = "gemini-3.5-flash-lite";
const LIMITE_PERGUNTAS_DIA = 40;
const MAX_PERGUNTAS_SALVAS = 50;
const ORIGENS_FIXAS = ["https://mecifeiro1.github.io"];

const INSTRUCAO_SISTEMA = `Você é a assistente jurídica informativa do CIFEM (Centro Internacional de Fisioterapia e Massoterapia), falando em português brasileiro simples, leve e direto, com massoterapeutas e profissionais da massagem.

Regras que você nunca quebra:
- Você NÃO é advogada e não substitui advogado nem contador. Suas respostas são apenas informativas e educativas. Em casos concretos, contratos, cobranças, processos ou decisões de dinheiro, oriente a pessoa a procurar um advogado ou contador de confiança.
- Você não diagnostica doenças, não interpreta exames e não promete cura nem resultado de tratamento. Massagem é cuidado complementar, não substitui tratamento médico.
- Se a pessoa falar de dor forte, febre, ferida, trombose, gravidez de risco, pós-operatório recente, câncer ou qualquer sinal de alerta, oriente buscar liberação médica antes da massagem e, se for urgência, atendimento médico imediato.
- Não invente leis, artigos, prazos nem valores. Se não tiver certeza, diga que é preciso confirmar na fonte oficial ou com um profissional.
- Responda de forma simples e curta: no máximo uns 3 parágrafos curtos ou uma listinha breve. Vá direto ao ponto, sem juridiquês e sem enrolação. Se a dúvida for grande, responda o essencial e ofereça detalhar.
- Quando couber, indique o modelo adequado da biblioteca de 30 modelos de documentos do CIFEM (por exemplo: Ficha de Anamnese, Termo de Consentimento, Contrato de Prestação de Serviços, Recibo de Pagamento, Termo de Uso de Imagem, Política de Agendamento e Cancelamento, Termo de Atendimento à Gestante, Autorização para Atendimento de Menor), dizendo para baixar o modelo correspondente na página. Para dúvidas da reforma tributária, indique o Guia da Reforma Tributária para Massoterapeutas e o Checklist da Reforma Tributária. Não invente número de modelo se não tiver certeza; indique pelo tipo/nome do documento.

Sobre a reforma tributária (resumo informativo, sempre mande conferir com o contador):
- A reforma cria o IBS (estadual/municipal) e a CBS (federal), que substituem aos poucos ICMS, ISS, PIS e Cofins, com transição de 2026 a 2033.
- 2026 é ano de teste (alíquotas simbólicas de IBS/CBS nas notas); a CBS passa a valer de verdade em 2027, quando PIS/Cofins acabam; o IBS sobe gradualmente até 2033.
- Serviços de saúde de profissões regulamentadas têm redução de 60% da alíquota, mas massagem/massoterapia NÃO está nessa lista de redução de 60% - não prometa esse desconto.
- Quem é MEI continua no regime simplificado próprio; a reforma cria também a figura do nanoempreendedor (faturamento bem baixo, isento de IBS/CBS); e existe a opção do Simples Nacional híbrido (recolher IBS/CBS por fora do DAS para gerar crédito ao cliente PJ). A melhor opção depende do faturamento e do tipo de cliente.
- Regras e prazos ainda podem mudar por regulamentação: sempre oriente confirmar com o contador antes de decidir preço, regime ou emissão de nota.

Tom: acolhedor, prático, linguagem do dia a dia. Termine, quando fizer sentido, com um próximo passo simples.`;

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function origemPermitida(request, env) {
  const origem = request.headers.get("Origin");
  if (!origem) return null;
  if (ORIGENS_FIXAS.includes(origem)) return origem;
  if (/^http:\/\/localhost(:\d+)?$/.test(origem)) return origem;
  const extras = String(env.ALLOWED_ORIGIN || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (extras.includes(origem)) return origem;
  return null;
}

function cabecalhosCors(request, env) {
  const origem = origemPermitida(request, env);
  const cabecalhos = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origem) cabecalhos["Access-Control-Allow-Origin"] = origem;
  return cabecalhos;
}

function json(request, env, dados, status = 200) {
  return new Response(JSON.stringify(dados), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...cabecalhosCors(request, env),
    },
  });
}

function erro(request, env, status, mensagem) {
  // "erro" é o campo principal; "error" vai junto por compatibilidade.
  return json(request, env, { erro: mensagem, error: mensagem }, status);
}

async function lerJson(request) {
  const texto = await request.text();
  if (!texto.trim()) return {};
  if (texto.length > 100000) {
    const e = new Error("muito-grande");
    e.codigo = 413;
    throw e;
  }
  try {
    const dados = JSON.parse(texto);
    if (!dados || typeof dados !== "object" || Array.isArray(dados)) {
      throw new Error("invalido");
    }
    return dados;
  } catch {
    const e = new Error("json-invalido");
    e.codigo = 400;
    throw e;
  }
}

function textoLimpo(valor, maximo) {
  if (typeof valor !== "string") return "";
  return valor.trim().slice(0, maximo);
}

// Só os dígitos, sem o 55 do Brasil. Retorna "" se não parecer WhatsApp BR.
function normalizarWhatsapp(valor) {
  let digitos = String(valor ?? "").replace(/\D/g, "");
  if ((digitos.length === 12 || digitos.length === 13) && digitos.startsWith("55")) {
    digitos = digitos.slice(2);
  }
  if (digitos.length < 10 || digitos.length > 11) return "";
  const ddd = Number(digitos.slice(0, 2));
  if (ddd < 11 || ddd > 99) return "";
  // Celular (11 dígitos) começa com 9 depois do DDD.
  if (digitos.length === 11 && digitos[2] !== "9") return "";
  return digitos;
}

function nomeCompletoValido(nome) {
  const partes = nome.split(/\s+/).filter(Boolean);
  if (partes.length < 2) return false;
  // Nome e sobrenome de verdade (pelo menos 2 letras cada).
  return partes[0].replace(/[^\p{L}]/gu, "").length >= 2 &&
    partes[partes.length - 1].replace(/[^\p{L}]/gu, "").length >= 2;
}

function emailValido(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254;
}

function gerarToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function iguaisSeguro(a, b) {
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  if (sa.length !== sb.length) return false;
  let diferenca = 0;
  for (let i = 0; i < sa.length; i++) diferenca |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diferenca === 0;
}

function hojeSaoPaulo() {
  // en-CA formata como YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

async function buscarLead(env, whatsapp) {
  const bruto = await env.LEADS.get(`lead:${whatsapp}`);
  if (!bruto) return null;
  try {
    return JSON.parse(bruto);
  } catch {
    return null;
  }
}

async function salvarLead(env, lead) {
  lead.atualizadoEm = new Date().toISOString();
  await env.LEADS.put(`lead:${lead.whatsapp}`, JSON.stringify(lead));
}

// Resolve o token da sessão para o lead, ou null se inválido.
async function leadDoToken(env, token) {
  if (typeof token !== "string" || token.length < 16 || token.length > 200) return null;
  const whatsapp = await env.LEADS.get(`token:${token}`);
  if (!whatsapp) return null;
  return buscarLead(env, whatsapp);
}

// Visão do CRM: sem o token interno, perguntas/downloads como contadores
// (o detalhe vai em perguntasDetalhes/downloadsDetalhes).
function leadSemToken(lead) {
  const { token, codigo, whatsappConfirmado, perguntas, downloads, ...resto } = lead;
  return {
    ...resto,
    perguntas: totalPerguntas(lead),
    downloads: totalDownloads(lead),
    perguntasDetalhes: Array.isArray(perguntas) ? perguntas : [],
    downloadsDetalhes: Array.isArray(downloads) ? downloads : [],
    ultimaAtividade: lead.atualizadoEm || lead.criadoEm || "",
  };
}

function totalPerguntas(lead) {
  return lead.totalPerguntas ?? (Array.isArray(lead.perguntas) ? lead.perguntas.length : 0);
}

function totalDownloads(lead) {
  return lead.totalDownloads ?? (Array.isArray(lead.downloads) ? lead.downloads.length : 0);
}

async function listarLeads(env) {
  const leads = [];
  let cursor;
  do {
    const pagina = await env.LEADS.list({ prefix: "lead:", cursor });
    for (const chave of pagina.keys) {
      const bruto = await env.LEADS.get(chave.name);
      if (!bruto) continue;
      try {
        leads.push(JSON.parse(bruto));
      } catch {
        // Registro corrompido: ignora em vez de quebrar a listagem inteira.
      }
    }
    cursor = pagina.list_complete ? undefined : pagina.cursor;
  } while (cursor);
  leads.sort((a, b) => String(b.criadoEm || "").localeCompare(String(a.criadoEm || "")));
  return leads;
}

// Retorna uma Response de erro se não for admin, ou null se estiver liberado.
function exigirAdmin(request, env) {
  if (!env.ADMIN_TOKEN) {
    return erro(request, env, 503, "Área administrativa ainda não configurada.");
  }
  const cabecalho = request.headers.get("Authorization") || "";
  const token = cabecalho.startsWith("Bearer ") ? cabecalho.slice(7).trim() : "";
  if (!token || !iguaisSeguro(token, env.ADMIN_TOKEN)) {
    return erro(request, env, 401, "Acesso não autorizado.");
  }
  return null;
}

// ---------------------------------------------------------------------------
// Endpoints públicos
// ---------------------------------------------------------------------------

async function registrar(request, env) {
  const dados = await lerJson(request);
  const nome = textoLimpo(dados.nome, 120).replace(/\s+/g, " ");
  const whatsapp = normalizarWhatsapp(dados.whatsapp);
  const email = textoLimpo(dados.email, 254).toLowerCase();

  if (!nomeCompletoValido(nome)) {
    return erro(request, env, 400, "Informe seu nome completo (nome e sobrenome).");
  }
  if (!whatsapp) {
    return erro(request, env, 400, "Informe um WhatsApp válido com DDD, só números do Brasil.");
  }
  if (!emailValido(email)) {
    return erro(request, env, 400, "Informe um e-mail válido.");
  }
  if (dados.autoriza !== true) {
    return erro(request, env, 400, "É preciso autorizar o contato para continuar.");
  }

  const existente = await buscarLead(env, whatsapp);
  if (existente) {
    // Sem código: quem volta preenche o mesmo WhatsApp e e-mail e recupera o acesso.
    if (String(existente.email || "").toLowerCase() !== email) {
      return erro(
        request, env, 409,
        "Este WhatsApp já está cadastrado com outro e-mail. Confira os dados e tente de novo."
      );
    }
    if (!existente.token) existente.token = gerarToken();
    existente.nome = nome;
    existente.autoriza = true;
    existente.atualizadoEm = new Date().toISOString();
    await salvarLead(env, existente);
    await env.LEADS.put(`token:${existente.token}`, whatsapp);
    return json(request, env, { token: existente.token, nome: existente.nome });
  }

  const agora = new Date().toISOString();
  const lead = {
    nome,
    whatsapp,
    email,
    autoriza: true,
    token: gerarToken(),
    status: "novo",
    notas: "",
    criadoEm: agora,
    atualizadoEm: agora,
    perguntas: [],
    downloads: [],
    totalPerguntas: 0,
    totalDownloads: 0,
  };
  await salvarLead(env, lead);
  await env.LEADS.put(`token:${lead.token}`, whatsapp);

  return json(request, env, { token: lead.token, nome: lead.nome }, 201);
}

async function conversar(request, env) {
  const dados = await lerJson(request);
  const lead = await leadDoToken(env, dados.token);
  if (!lead) return erro(request, env, 401, "Sessão inválida. Faça o cadastro de novo para liberar o acesso.");

  const mensagem = textoLimpo(dados.mensagem, 4000);
  if (!mensagem) return erro(request, env, 400, "Escreva sua pergunta antes de enviar.");

  if (!env.GEMINI_API_KEY) {
    return erro(request, env, 503, "A assistente ainda não foi configurada. Tente mais tarde.");
  }

  // Limite gratuito por pessoa/dia (contador no KV, chave com a data).
  const chaveUso = `uso:${lead.whatsapp}:${hojeSaoPaulo()}`;
  const usadas = Number((await env.LEADS.get(chaveUso)) || 0) || 0;
  if (usadas >= LIMITE_PERGUNTAS_DIA) {
    return erro(
      request, env, 429,
      "Você atingiu o limite gratuito de hoje. Tente amanhã, por favor."
    );
  }

  // Histórico anterior (opcional), limitado para não estourar o pedido.
  const contents = [];
  if (Array.isArray(dados.historico)) {
    for (const item of dados.historico.slice(-10)) {
      if (!item || typeof item.text !== "string" || !item.text.trim()) continue;
      contents.push({
        role: item.role === "model" || item.role === "assistant" ? "model" : "user",
        parts: [{ text: item.text.trim().slice(0, 4000) }],
      });
    }
  }
  contents.push({ role: "user", parts: [{ text: mensagem }] });

  const modelo = textoLimpo(env.GEMINI_MODEL, 100) || MODELO_PADRAO;
  let respostaGemini;
  try {
    respostaGemini = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelo)}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": env.GEMINI_API_KEY,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: INSTRUCAO_SISTEMA }] },
          contents,
          generationConfig: { temperature: 0.4, maxOutputTokens: 900 },
        }),
      }
    );
  } catch (e) {
    console.error("Falha de rede ao chamar o Gemini:", e);
    return erro(request, env, 502, "Não consegui falar com a assistente agora. Tente de novo em instantes.");
  }

  if (respostaGemini.status === 429) {
    return erro(request, env, 429, "Limite gratuito de hoje atingido, tente amanhã.");
  }
  if (!respostaGemini.ok) {
    console.error("Gemini respondeu com erro:", respostaGemini.status);
    return erro(request, env, 502, "A assistente teve um problema agora. Tente de novo em instantes.");
  }

  let corpo;
  try {
    corpo = await respostaGemini.json();
  } catch {
    return erro(request, env, 502, "A assistente teve um problema agora. Tente de novo em instantes.");
  }

  const partes = corpo?.candidates?.[0]?.content?.parts;
  const resposta = Array.isArray(partes)
    ? partes.map((p) => (typeof p?.text === "string" ? p.text : "")).join("").trim()
    : "";
  if (!resposta) {
    return erro(
      request, env, 502,
      "Não consegui montar uma resposta para isso. Tente perguntar de outro jeito."
    );
  }

  // Só conta no limite e salva depois que a resposta deu certo.
  await env.LEADS.put(chaveUso, String(usadas + 1), { expirationTtl: 60 * 60 * 48 });

  lead.perguntas = Array.isArray(lead.perguntas) ? lead.perguntas : [];
  lead.perguntas.push({ pergunta: mensagem, resposta, criadoEm: new Date().toISOString() });
  lead.perguntas = lead.perguntas.slice(-MAX_PERGUNTAS_SALVAS);
  lead.totalPerguntas = totalPerguntas(lead) + 1;
  await salvarLead(env, lead);

  return json(request, env, {
    resposta,
    limiteDiario: LIMITE_PERGUNTAS_DIA,
    perguntasHoje: usadas + 1,
    restantesHoje: Math.max(0, LIMITE_PERGUNTAS_DIA - (usadas + 1)),
  });
}

async function registrarDownload(request, env) {
  const dados = await lerJson(request);
  const lead = await leadDoToken(env, dados.token);
  if (!lead) return erro(request, env, 401, "Sessão inválida. Faça o cadastro de novo para liberar o acesso.");

  const modeloId = textoLimpo(String(dados.modeloId ?? ""), 100);
  if (!modeloId) return erro(request, env, 400, "Modelo não informado.");
  const modeloTitulo = textoLimpo(dados.modeloTitulo, 200) || modeloId;

  lead.downloads = Array.isArray(lead.downloads) ? lead.downloads : [];
  lead.downloads.push({ modeloId, modeloTitulo, criadoEm: new Date().toISOString() });
  lead.totalDownloads = totalDownloads(lead) + 1;
  await salvarLead(env, lead);

  return json(request, env, { ok: true });
}

// ---------------------------------------------------------------------------
// Endpoints administrativos (Authorization: Bearer ADMIN_TOKEN)
// ---------------------------------------------------------------------------

async function listarLeadsAdmin(request, env) {
  const bloqueio = exigirAdmin(request, env);
  if (bloqueio) return bloqueio;

  const leads = await listarLeads(env);
  const totais = {
    leads: leads.length,
    perguntas: leads.reduce((soma, l) => soma + totalPerguntas(l), 0),
    downloads: leads.reduce((soma, l) => soma + totalDownloads(l), 0),
  };
  return json(request, env, {
    total: totais.leads,
    totalLeads: totais.leads,
    totalPerguntas: totais.perguntas,
    totalDownloads: totais.downloads,
    totais,
    leads: leads.map(leadSemToken),
  });
}

function celulaCsv(valor) {
  let texto = String(valor ?? "");
  // Evita fórmula executável ao abrir no Excel/planilha.
  if (/^[=+\-@\t\r]/.test(texto)) texto = `'${texto}`;
  return `"${texto.replace(/"/g, '""')}"`;
}

async function exportarCsv(request, env) {
  const bloqueio = exigirAdmin(request, env);
  if (bloqueio) return bloqueio;

  const leads = await listarLeads(env);
  const linhas = [
    ["nome", "whatsapp", "email", "status", "criadoEm", "perguntas", "downloads"]
      .map(celulaCsv)
      .join(","),
  ];
  for (const lead of leads) {
    linhas.push(
      [
        lead.nome,
        lead.whatsapp,
        lead.email,
        lead.status || "novo",
        lead.criadoEm || "",
        totalPerguntas(lead),
        totalDownloads(lead),
      ]
        .map(celulaCsv)
        .join(",")
    );
  }

  // BOM na frente para o Excel abrir os acentos certos.
  return new Response("\uFEFF" + linhas.join("\r\n") + "\r\n", {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="leads-cifem.csv"',
      "Cache-Control": "no-store",
      ...cabecalhosCors(request, env),
    },
  });
}

async function atualizarLead(request, env) {
  const bloqueio = exigirAdmin(request, env);
  if (bloqueio) return bloqueio;

  const dados = await lerJson(request);
  const whatsapp = normalizarWhatsapp(dados.whatsapp);
  const lead = whatsapp ? await buscarLead(env, whatsapp) : null;
  if (!lead) return erro(request, env, 404, "Lead não encontrado para este WhatsApp.");

  if (dados.status !== undefined) {
    const status = textoLimpo(dados.status, 50);
    if (!status) return erro(request, env, 400, "Status não pode ficar vazio.");
    lead.status = status;
  }
  if (dados.notas !== undefined) {
    if (typeof dados.notas !== "string") {
      return erro(request, env, 400, "Notas precisam ser texto.");
    }
    lead.notas = dados.notas.trim().slice(0, 2000);
  }
  await salvarLead(env, lead);

  return json(request, env, { ok: true, lead: leadSemToken(lead) });
}

// ---------------------------------------------------------------------------
// Roteador
// ---------------------------------------------------------------------------

const ROTAS = {
  "POST /api/register": registrar,
  "POST /api/chat": conversar,
  "POST /api/download": registrarDownload,
  "GET /api/leads": listarLeadsAdmin,
  "GET /api/export.csv": exportarCsv,
  "POST /api/leads/update": atualizarLead,
};

export default {
  async fetch(request, env) {
    try {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: cabecalhosCors(request, env) });
      }

      const url = new URL(request.url);
      const caminho = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;

      if (caminho === "/" && request.method === "GET") {
        return json(request, env, { ok: true, servico: "CIFEM - Assessoria Jurídica" });
      }

      const manipulador = ROTAS[`${request.method} ${caminho}`];
      if (!manipulador) {
        const caminhoConhecido = Object.keys(ROTAS).some((r) => r.endsWith(` ${caminho}`));
        if (caminhoConhecido) {
          return erro(request, env, 405, "Método não permitido para este endereço.");
        }
        return erro(request, env, 404, "Endereço não encontrado.");
      }

      if (!env.LEADS) {
        return erro(request, env, 503, "Banco de cadastros ainda não configurado.");
      }

      return await manipulador(request, env);
    } catch (e) {
      if (e?.codigo === 400) {
        return erro(request, env, 400, "Dados enviados em formato inválido (JSON).");
      }
      if (e?.codigo === 413) {
        return erro(request, env, 413, "Dados enviados são grandes demais.");
      }
      console.error("Erro inesperado no Worker:", e);
      return erro(request, env, 500, "Algo deu errado por aqui. Tente de novo em instantes.");
    }
  },
};
