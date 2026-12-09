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

module.exports = async function contasAcesso(request, response) {
  response.setHeader("Cache-Control", "no-store");
  if (!origemPermitida(request)) return response.status(403).json({ error: "Origem não permitida." });
  if (request.method !== "POST") return response.status(405).json({ error: "Método não permitido." });
  const acesso = sessao(request);
  try {
    const acao = String(request.body?.acao || "cadastro");
    if (acao === "alterar-minha-senha") {
      if (!acesso || !["Aluna", "Professora"].includes(acesso.perfil)) return response.status(acesso ? 403 : 401).json({ error: "Entre novamente para alterar sua senha." });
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
      if (!nomeAtual) return response.status(400).json({ error: "Pessoa inválida." });
      // A pessoa e o histórico permanecem. Só o acesso é removido: limpamos
      // também o login legado para que ele não possa ser usado como atalho.
      await requisicao(base, `${tabela}?nome=eq.${encodeURIComponent(nomeAtual)}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ login: null, senha: null }) });
      await requisicao(base, "rpc/excluir_conta_acesso", { method: "POST", body: JSON.stringify({ p_perfil: tipo, p_nome: nomeAtual }) });
      return response.status(200).json({ ok: true });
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
