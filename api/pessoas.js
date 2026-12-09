const { sessao, origemPermitida } = require("../server/r2-auth");

async function consultar(tabela, campos, ordem) {
  const url = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const chave = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !chave) throw new Error("A configuração segura do GEM não está pronta.");
  const params = new URLSearchParams({ select: campos, order: ordem });
  const resposta = await fetch(`${url}/rest/v1/${tabela}?${params}`, { headers: { apikey: chave, Authorization: `Bearer ${chave}` } });
  if (!resposta.ok) throw new Error("Não foi possível carregar pessoas.");
  return resposta.json();
}

module.exports = async function pessoas(request, response) {
  response.setHeader("Cache-Control", "private, no-store");
  if (request.method !== "GET") return response.status(405).json({ error: "Método não permitido." });
  if (!origemPermitida(request)) return response.status(403).json({ error: "Origem não permitida." });
  const acesso = sessao(request);
  if (!acesso) return response.status(401).json({ error: "Entre novamente para consultar as pessoas." });
  if (acesso.externo || String(acesso.gem || "vila-verde") !== "vila-verde") return response.status(409).json({ error: "A consulta segura desta unidade ainda não foi configurada." });
  try {
    const secretaria = acesso.perfil === "Secretaria";
    const professora = acesso.perfil === "Professora";
    const [alunas, professoras, secretarias] = await Promise.all([
      consultar("alunas", secretaria ? "nome,turma,login,ativo,foto_path,comum,data_inicio" : "nome,turma,ativo,foto_path", "turma.asc,nome.asc"),
      consultar("professoras", secretaria ? "nome,login,ativo,foto_path" : "nome,ativo,foto_path", "nome.asc"),
      secretaria ? consultar("secretarias", "nome,ativo", "nome.asc") : Promise.resolve([])
    ]);
    const visiveis = itens => secretaria ? itens : itens.filter(item => item.ativo !== false);
    return response.status(200).json({
      alunas: acesso.perfil === "Aluna" ? visiveis(alunas).filter(item => item.nome === acesso.nome) : visiveis(alunas),
      professoras: acesso.perfil === "Aluna" ? visiveis(professoras) : visiveis(professoras),
      secretarias: secretaria ? secretarias : [],
      escopo: professora ? "professora" : secretaria ? "secretaria" : "aluna"
    });
  } catch (_) { return response.status(503).json({ error: "Não foi possível carregar pessoas com segurança." }); }
};
