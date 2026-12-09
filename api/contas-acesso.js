const { sessao, criarSessao, definirCookie, origemPermitida } = require("../server/r2-auth");

function configuracaoPrincipal() {
  const url = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("A configuração segura do GEM não está pronta.");
  return { url, key };
}

function baseDaSessao(acesso) {
  const slug = String(acesso.gem || "vila-verde");
  if (slug === "vila-verde" && !acesso.externo) return configuracaoPrincipal();
  let bases;
  try { bases = JSON.parse(process.env.GEM_CONTAS_BASES || "{}"); } catch (_) { throw new Error("A configuração das contas dos GEMs está inválida."); }
  const base = bases[slug];
  if (!base?.url || !base?.serviceRoleKey || !/^https:\/\//.test(base.url)) throw new Error("As contas seguras deste GEM ainda não foram configuradas no servidor.");
  return { url: String(base.url).replace(/\/$/, ""), key: base.serviceRoleKey };
}

async function requisicao(base, caminho, opcoes = {}) {
  const resposta = await fetch(`${base.url}/rest/v1/${caminho}`, {
    ...opcoes,
    headers: { apikey: base.key, Authorization: `Bearer ${base.key}`, "Content-Type": "application/json", ...(opcoes.headers || {}) }
  });
  const corpo = await resposta.json().catch(() => ({}));
  if (!resposta.ok) {
    const erro = new Error(corpo.message || corpo.error || "O banco não confirmou a alteração.");
    erro.code = corpo.code;
    throw erro;
  }
  return corpo;
}

function dadosPermitidos(tipo, dados) {
  const campos = tipo === "aluna"
    ? ["nome", "turma", "comum", "data_inicio", "ativo", "login", "foto_path"]
    : ["nome", "ativo", "login", "foto_path"];
  const resultado = {};
  for (const campo of campos) if (Object.prototype.hasOwnProperty.call(dados, campo)) resultado[campo] = dados[campo];
  resultado.nome = String(resultado.nome || "").trim();
  resultado.login = String(resultado.login || "").trim().toLowerCase();
  resultado.ativo = resultado.ativo !== false;
  if (!resultado.nome || resultado.login.length < 3 || resultado.login.length > 80) throw new Error("Informe nome e um usuário entre 3 e 80 caracteres.");
  if (tipo === "aluna") {
    resultado.turma = String(resultado.turma || "Sem turma").trim() || "Sem turma";
    resultado.comum = String(resultado.comum || "").trim() || null;
    resultado.data_inicio = String(resultado.data_inicio || "").trim() || null;
  }
  return resultado;
}

function dataBr(data) {
  const texto = String(data || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(texto)) return null;
  return `${texto.slice(8, 10)}/${texto.slice(5, 7)}/${texto.slice(0, 4)}`;
}

module.exports = async function contasAcesso(request, response) {
  response.setHeader("Cache-Control", "no-store");
  if (!origemPermitida(request)) return response.status(403).json({ error: "Origem não permitida." });
  if (request.method !== "POST") return response.status(405).json({ error: "Método não permitido." });
  const acesso = sessao(request);
  try {
    const acao = String(request.body?.acao || "cadastro");
    if (acao === "salvar-secretaria-gem") {
      if (!acesso || acesso.perfil !== "Master") return response.status(acesso ? 403 : 401).json({ error: acesso ? "Apenas a conta Master pode gerenciar Secretarias." : "Entre novamente como Master para salvar a Secretaria." });
      const id = request.body?.id || null;
      const gemId = String(request.body?.gemId || "").trim();
      const nome = String(request.body?.nome || "").trim();
      const login = String(request.body?.login || "").trim().toLowerCase();
      const senha = String(request.body?.senha || "");
      if (!gemId || !nome || !login) return response.status(400).json({ error: "Escolha o GEM e informe nome e usuário da Secretaria." });
      if (!id && senha.length < 6) return response.status(400).json({ error: "Informe uma senha inicial com pelo menos 6 caracteres." });
      if (id && senha && senha.length < 6) return response.status(400).json({ error: "A nova senha deve ter pelo menos 6 caracteres." });
      const base = configuracaoPrincipal();
      await requisicao(base, "rpc/salvar_secretaria_gem_servidor", { method: "POST", body: JSON.stringify({ p_id: id, p_gem_id: gemId, p_nome: nome, p_login: login, p_senha: senha, p_ativo: request.body?.ativo !== false }) });
      return response.status(200).json({ ok: true });
    }
    if (acao === "listar-secretarias-gems") {
      if (!acesso || acesso.perfil !== "Master") return response.status(acesso ? 403 : 401).json({ error: acesso ? "Apenas a conta Master pode consultar as Secretarias." : "Entre novamente como Master para consultar as Secretarias." });
      const base = configuracaoPrincipal();
      const [gems, secretarias] = await Promise.all([
        requisicao(base, "gems?select=id,nome,slug,ativo&order=nome.asc"),
        requisicao(base, "gem_secretarias?select=id,gem_id,nome,login,ativo,created_at&order=nome.asc")
      ]);
      return response.status(200).json({ ok: true, gems, secretarias });
    }
    if (acao === "listar-secretaria-vila-verde") {
      if (!acesso || acesso.perfil !== "Master") return response.status(acesso ? 403 : 401).json({ error: acesso ? "Apenas a conta Master pode consultar a recuperação da Secretaria." : "Entre novamente como Master para consultar a Secretaria." });
      const contas = await requisicao(configuracaoPrincipal(), "contas_acesso?perfil=eq.secretaria&select=id,nome,login,ativo&order=created_at.asc&limit=2");
      if (contas.length !== 1) return response.status(409).json({ error: contas.length ? "Há mais de uma conta de Secretaria no Vila Verde. A recuperação foi bloqueada para evitar alterar a conta errada." : "A conta segura da Secretaria do Vila Verde não foi encontrada." });
      return response.status(200).json({ ok: true, secretaria: contas[0] });
    }
    if (acao === "salvar-secretaria-vila-verde") {
      if (!acesso || acesso.perfil !== "Master") return response.status(acesso ? 403 : 401).json({ error: acesso ? "Apenas a conta Master pode alterar a Secretaria." : "Entre novamente como Master para alterar a Secretaria." });
      const id = String(request.body?.id || "").trim();
      const nome = String(request.body?.nome || "").trim();
      const login = String(request.body?.login || "").trim().toLowerCase();
      const senha = String(request.body?.senha || "");
      if (!id || !nome || login.length < 3 || login.length > 80) return response.status(400).json({ error: "Informe nome e um usuário entre 3 e 80 caracteres." });
      if (senha && senha.length < 6) return response.status(400).json({ error: "A nova senha deve ter pelo menos 6 caracteres." });
      await requisicao(configuracaoPrincipal(), "rpc/salvar_secretaria_vila_verde_servidor", { method: "POST", body: JSON.stringify({ p_id: id, p_nome: nome, p_login: login, p_senha: senha, p_ativo: request.body?.ativo !== false }) });
      return response.status(200).json({ ok: true });
    }
    if (["chamada-listar", "chamada-salvar"].includes(acao)) {
      if (!acesso || acesso.perfil !== "Secretaria") return response.status(acesso ? 403 : 401).json({ error: "Somente a Secretaria pode acessar a chamada." });
      const data = dataBr(request.body?.data);
      if (!data) return response.status(400).json({ error: "Informe uma data válida para a chamada." });
      const base = baseDaSessao(acesso);
      const calendario = await requisicao(base, `calendario?id=eq.${encodeURIComponent(data)}&select=escala`);
      const alunas = [...new Set((calendario[0]?.escala || []).map(item => item.Aluna).filter(Boolean))].sort();
      if (acao === "chamada-listar") {
        const chamadas = await requisicao(base, `historico_geral?Data=eq.${encodeURIComponent(data)}&Tipo=eq.Chamada&select=id,Aluna,Status,Observacao&order=id.asc`);
        return response.status(200).json({ alunas, chamadas, fotos: {}, errosFotos: [] });
      }
      const registros = Array.isArray(request.body?.registros) ? request.body.registros : [];
      if (!registros.length || registros.length !== alunas.length || new Set(registros.map(item => item?.aluna)).size !== registros.length || registros.some(item => !alunas.includes(item?.aluna) || !["Presente", "Ausente", "Justificada"].includes(item?.status) || String(item?.observacao || "").length > 500)) return response.status(400).json({ error: "Confira as alunas e as situações da chamada." });
      const anteriores = await requisicao(base, `historico_geral?Data=eq.${encodeURIComponent(data)}&Tipo=eq.Chamada&select=id,Aluna`);
      const porAluna = new Map(anteriores.map(item => [item.Aluna, item.id]));
      for (const item of registros) {
        const corpo = { Status: item.status, Observacao: item.status === "Justificada" ? String(item.observacao || "") : "", Licao_Atual: "Presença em Aula" };
        if (porAluna.has(item.aluna)) await requisicao(base, `historico_geral?id=eq.${encodeURIComponent(porAluna.get(item.aluna))}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(corpo) });
        else await requisicao(base, "historico_geral", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ...corpo, Data: data, Tipo: "Chamada", Aluna: item.aluna }) });
      }
      return response.status(200).json({ data, total: registros.length, justificadas: registros.filter(item => item.status === "Justificada").length, ausentes: registros.filter(item => item.status === "Ausente").length });
    }
    if (acao === "listar-pessoas") {
      if (!acesso) return response.status(401).json({ error: "Entre novamente para consultar as pessoas." });
      if (acesso.externo || String(acesso.gem || "vila-verde") !== "vila-verde") return response.status(409).json({ error: "A consulta segura desta unidade ainda não foi configurada." });
      const secretaria = acesso.perfil === "Secretaria";
      const base = baseDaSessao(acesso);
      const [alunas, professoras, secretarias] = await Promise.all([
        requisicao(base, `alunas?select=${encodeURIComponent(secretaria ? "nome,turma,login,ativo,foto_path,comum,data_inicio" : "nome,turma,ativo,foto_path")}&order=turma.asc,nome.asc`),
        requisicao(base, `professoras?select=${encodeURIComponent(secretaria ? "nome,login,ativo,foto_path" : "nome,ativo,foto_path")}&order=nome.asc`),
        secretaria ? requisicao(base, "secretarias?select=nome,ativo&order=nome.asc") : Promise.resolve([])
      ]);
      const visiveis = itens => secretaria ? itens : itens.filter(item => item.ativo !== false);
      return response.status(200).json({
        alunas: acesso.perfil === "Aluna" ? visiveis(alunas).filter(item => item.nome === acesso.nome) : visiveis(alunas),
        professoras: visiveis(professoras),
        secretarias: secretaria ? secretarias : []
      });
    }
    if (acao === "alterar-minha-senha") {
      if (!acesso || !["Aluna", "Professora", "Secretaria"].includes(acesso.perfil)) return response.status(acesso ? 403 : 401).json({ error: "Entre novamente para alterar sua senha." });
      const senhaAtual = String(request.body?.senhaAtual || ""), senhaNova = String(request.body?.senhaNova || ""), confirmar = String(request.body?.confirmarSenha || "");
      if (!senhaAtual || senhaNova.length < 6) return response.status(400).json({ error: "Informe a senha atual e uma nova senha com pelo menos 6 caracteres." });
      if (senhaNova !== confirmar) return response.status(400).json({ error: "A confirmação da nova senha não confere." });
      const base = baseDaSessao(acesso);
      await requisicao(base, "rpc/alterar_minha_senha_conta_acesso", { method: "POST", body: JSON.stringify({ p_perfil: acesso.perfil.toLowerCase(), p_nome: acesso.nome, p_senha_atual: senhaAtual, p_senha_nova: senhaNova }) });
      definirCookie(response, criarSessao({ nome: acesso.nome, perfil: acesso.perfil, gem: acesso.gem || "vila-verde", externo: Boolean(acesso.externo), trocarSenha: false }));
      return response.status(200).json({ ok: true });
    }
    if (!acesso || !["Secretaria", "Master"].includes(acesso.perfil)) return response.status(acesso ? 403 : 401).json({ error: "Somente a Secretaria pode gerenciar estes cadastros." });
    const tipo = request.body?.tipo;
    if (!["aluna", "professora"].includes(tipo)) return response.status(400).json({ error: "Tipo de pessoa inválido." });
    const nomeAtual = String(request.body?.nomeAtual || request.body?.nome || "").trim();
    const base = baseDaSessao(acesso);
    const tabela = tipo === "aluna" ? "alunas" : "professoras";
    if (acao === "alterar-status") {
      if (!nomeAtual) return response.status(400).json({ error: "Pessoa inválida." });
      const ativo = Boolean(request.body?.ativo);
      await requisicao(base, `${tabela}?nome=eq.${encodeURIComponent(nomeAtual)}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ ativo }) });
      await requisicao(base, "rpc/alterar_status_conta_acesso", { method: "POST", body: JSON.stringify({ p_perfil: tipo, p_nome: nomeAtual, p_ativo: ativo }) });
      return response.status(200).json({ ok: true });
    }
    if (acao === "excluir-usuario") {
      return response.status(403).json({ error: "A exclusão de cadastros está desativada neste GEM." });
    }
    const dadosOriginais = request.body?.dados || {};
    const senha = dadosOriginais.senha == null ? "" : String(dadosOriginais.senha);
    if (senha && senha.length < 6) return response.status(400).json({ error: "A senha deve ter pelo menos 6 caracteres." });
    const dados = dadosPermitidos(tipo, dadosOriginais);
    // Algumas bases antigas do GEM não possuem a coluna `id` em alunas e
    // professoras. O nome já é único nesses cadastros e funciona em ambas as
    // estruturas, portanto não dependemos de um identificador inexistente.
    const filtro = nomeAtual ? `nome=eq.${encodeURIComponent(nomeAtual)}` : "";
    const corpoPessoa = { ...dados };
    delete corpoPessoa.login;
    if (filtro) {
      const alteradas = await requisicao(base, `${tabela}?${filtro}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(corpoPessoa) });
      if (!Array.isArray(alteradas) || alteradas.length !== 1) throw new Error("A pessoa não foi encontrada para atualização.");
    } else {
      try {
        await requisicao(base, `${tabela}`, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(corpoPessoa) });
      } catch (erro) {
        // Se a primeira tentativa já inseriu a pessoa e falhou apenas ao criar
        // a conta, concluir a mesma operação por atualização evita duplicidade.
        if (erro?.code !== "23505") throw erro;
        const existentes = await requisicao(base, `${tabela}?nome=eq.${encodeURIComponent(dados.nome)}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(corpoPessoa) });
        if (!Array.isArray(existentes) || existentes.length !== 1) throw new Error("Já existe uma pessoa com este nome. Abra o cadastro existente para conferir os dados.");
      }
    }
    await requisicao(base, "rpc/salvar_conta_acesso", {
      method: "POST",
      body: JSON.stringify({ p_perfil: tipo, p_nome: dados.nome, p_nome_anterior: nomeAtual, p_login: dados.login, p_senha: senha || null, p_ativo: dados.ativo })
    });
    return response.status(200).json({ ok: true });
  } catch (erro) {
    const migrationAusente = erro?.code === "PGRST202" || /salvar_conta_acesso|contas_acesso/i.test(String(erro?.message || ""));
    return response.status(migrationAusente ? 409 : 400).json({ migrationAusente, error: migrationAusente ? "Execute a migration 020_contas_acesso_seguras.sql antes de usar o cadastro seguro." : erro.message || "Não foi possível salvar o cadastro." });
  }
};
