const { configurado, sessaoConfigurada, criarSessao, sessao, definirCookie, limparCookie, origemPermitida } = require("../server/r2-auth");

async function supabaseRpc(nome, parametros) {
  const url = process.env.SUPABASE_URL, chave = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !chave) throw new Error("SUPABASE_SERVICE_ROLE_KEY ausente.");
  const resposta = await fetch(`${url}/rest/v1/rpc/${nome}`, {
    method: "POST", headers: { apikey: chave, Authorization: `Bearer ${chave}`, "Content-Type": "application/json" }, body: JSON.stringify(parametros)
  });
  if (!resposta.ok) throw new Error("Credenciais inválidas.");
  return resposta.json();
}

// Durante a transição, alguns GEMs ainda não terão a tabela de contas
// seguras. Essa variante diferencia uma migration ausente de uma credencial
// inválida: somente o primeiro caso pode usar o login legado como ponte.
async function supabaseRpcOpcional(nome, parametros) {
  const url = process.env.SUPABASE_URL, chave = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !chave) throw new Error("SUPABASE_SERVICE_ROLE_KEY ausente.");
  const resposta = await fetch(`${url}/rest/v1/rpc/${nome}`, {
    method: "POST", headers: { apikey: chave, Authorization: `Bearer ${chave}`, "Content-Type": "application/json" }, body: JSON.stringify(parametros)
  });
  const corpo = await resposta.json().catch(() => ({}));
  if (resposta.ok) return { disponivel: true, data: corpo };
  // PostgREST retorna PGRST202 quando a RPC ainda não existe no schema cache.
  if (resposta.status === 404 || corpo?.code === "PGRST202") return { disponivel: false, data: [] };
  throw new Error("Não foi possível validar as credenciais.");
}

function slugValido(valor) {
  const slug = String(valor || "").trim().toLowerCase();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? slug : null;
}

async function buscarGemExterno(slug) {
  const url = process.env.SUPABASE_URL, chave = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !chave) return null;
  const resposta = await fetch(`${url}/rest/v1/gems?slug=eq.${encodeURIComponent(slug)}&ativo=eq.true&select=nome,slug,supabase_url,supabase_anon_key`, {
    headers: { apikey: chave, Authorization: `Bearer ${chave}` }
  });
  if (!resposta.ok) return null;
  const gem = (await resposta.json())?.[0];
  if (!gem?.supabase_url || !gem?.supabase_anon_key || !/^https:\/\//i.test(gem.supabase_url)) return null;
  return gem;
}

async function rpcNoGem(gem, nome, parametros) {
  const resposta = await fetch(`${String(gem.supabase_url).replace(/\/$/, "")}/rest/v1/rpc/${nome}`, {
    method: "POST",
    headers: { apikey: gem.supabase_anon_key, Authorization: `Bearer ${gem.supabase_anon_key}`, "Content-Type": "application/json" },
    body: JSON.stringify(parametros)
  });
  if (!resposta.ok) return null;
  return resposta.json();
}

async function validarNoGemExterno(slug, login, senha) {
  const gem = await buscarGemExterno(slug);
  if (!gem) return null;
  const parametros = { p_login: login, p_senha: senha };
  const secretaria = await rpcNoGem(gem, "validar_acesso", parametros);
  const contaSecretaria = secretaria?.[0];
  if (contaSecretaria?.perfil === "secretaria") {
    return { nome: contaSecretaria.nome || "Coordenação", perfil: "Secretaria", gem };
  }
  const pessoas = await rpcNoGem(gem, "validar_acesso_gem_pessoas", parametros);
  const conta = pessoas?.[0];
  if (!conta) return null;
  return { nome: conta.nome, perfil: conta.perfil === "professora" ? "Professora" : "Aluna", gem };
}

async function validarMaster(email, senha) {
  const url = process.env.SUPABASE_URL, anon = process.env.SUPABASE_ANON_KEY, chave = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !anon || !chave) return null;
  const login = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: "POST", headers: { apikey: anon, "Content-Type": "application/json" }, body: JSON.stringify({ email, password: senha })
  });
  if (!login.ok) return null;
  const usuario = (await login.json()).user;
  if (!usuario?.id) return null;
  const perfil = await fetch(`${url}/rest/v1/plataforma_usuarios?auth_user_id=eq.${encodeURIComponent(usuario.id)}&select=nome,papel,ativo,status_convite`, {
    headers: { apikey: chave, Authorization: `Bearer ${chave}` }
  });
  if (!perfil.ok) return null;
  const conta = (await perfil.json())?.[0];
  return conta?.papel === "master" && conta.ativo && conta.status_convite === "ativo" ? conta : null;
}

// As contas de Secretaria das unidades criadas pela Master ficam na base
// central da plataforma. Isso evita que a Master precise guardar service keys
// das bases isoladas de cada GEM apenas para criar ou editar um login.
async function validarSecretariaDaPlataforma(slug, login, senha) {
  try {
    const conta = await supabaseRpc("validar_acesso_secretaria_gem", { p_slug: slug, p_login: login, p_senha: senha });
    const secretaria = conta?.[0];
    return secretaria?.perfil === "secretaria" ? secretaria : null;
  } catch (_) {
    // Enquanto a migration 011 ainda não foi instalada, professoras e alunas
    // dos GEMs existentes continuam usando a validação local normalmente.
    return null;
  }
}

async function validarContaSeguraLocal(login, senha) {
  const resultado = await supabaseRpcOpcional("validar_conta_acesso", { p_login: login, p_senha: senha });
  if (!resultado.disponivel) return { disponivel: false, conta: null };
  const conta = resultado.data?.[0];
  if (!conta) return { disponivel: true, conta: null };
  return {
    disponivel: true,
    conta: {
      nome: conta.nome,
      perfil: conta.perfil === "professora" ? "Professora" : conta.perfil === "secretaria" ? "Secretaria" : "Aluna",
      trocarSenha: Boolean(conta.trocar_senha_obrigatoria)
    }
  };
}

module.exports = async function r2Session(request, response) {
  response.setHeader("Cache-Control", "private, no-store");
  if (!origemPermitida(request)) return response.status(403).json({ error: "Origem não permitida." });
  if (request.method === "DELETE") { limparCookie(response); return response.status(204).end(); }
  // O cookie é HttpOnly: o navegador o envia, mas nenhum script consegue lê-lo.
  // Esta rota só devolve a identidade mínima necessária para reconstruir a tela
  // depois de atualizar a página.
  if (request.method === "GET") {
    const acesso = sessao(request);
    if (!acesso) return response.status(401).json({ session: false });
    return response.status(200).json({ enabled: configurado(), session: true, nome: acesso.nome, perfil: acesso.perfil, gem: acesso.gem || "vila-verde", externo: Boolean(acesso.externo), trocarSenha: Boolean(acesso.trocarSenha) });
  }
  if (request.method !== "POST") return response.status(405).json({ error: "Método não permitido." });
  // A mesma sessão curta protege o R2 e o Analítico IA. Todas as unidades
  // compartilham o bucket, mas os arquivos são separados pelo slug do GEM.
  if (!sessaoConfigurada() || !process.env.SUPABASE_SERVICE_ROLE_KEY) return response.status(200).json({ enabled: false, session: false });
  try {
    const login = String(request.body?.login || "").trim().toLowerCase(), senha = String(request.body?.senha || "");
    if (login.length > 320 || senha.length > 1024) return response.status(400).json({ error: "Dados de acesso inválidos." });
    if (!login || !senha) return response.status(400).json({ error: "Dados de acesso ausentes." });
    const slug = slugValido(request.body?.gem) || "vila-verde";
    if (slug !== "vila-verde") {
      const secretaria = await validarSecretariaDaPlataforma(slug, login, senha);
      if (secretaria) {
        definirCookie(response, criarSessao({ nome: secretaria.nome || "Coordenação", perfil: "Secretaria", gem: slug, externo: true }));
        return response.status(200).json({ enabled: configurado(), session: true, nome: secretaria.nome || "Coordenação", perfil: "Secretaria", gem: slug, externo: true });
      }
      const contaExterna = await validarNoGemExterno(slug, login, senha);
      if (!contaExterna) return response.status(401).json({ error: "Credenciais inválidas." });
      definirCookie(response, criarSessao({ nome: contaExterna.nome, perfil: contaExterna.perfil, gem: slug, externo: true }));
      return response.status(200).json({ enabled: configurado(), session: true, nome: contaExterna.nome, perfil: contaExterna.perfil, gem: slug, externo: true });
    }
    const emailMaster = login === "master" ? "jessicavitorioit@gmail.com" : login;
    if (emailMaster.includes("@")) {
      const master = await validarMaster(emailMaster, senha);
      if (master) {
        definirCookie(response, criarSessao({ nome: master.nome || "Master", perfil: "Master", gem: "vila-verde" }));
        return response.status(200).json({ enabled: configurado(), session: true, nome: master.nome || "Master", perfil: "Master", gem: "vila-verde", externo: false });
      }
    }
    const contaSegura = await validarContaSeguraLocal(login, senha);
    if (contaSegura.conta) {
      definirCookie(response, criarSessao({ nome: contaSegura.conta.nome, perfil: contaSegura.conta.perfil, gem: "vila-verde", trocarSenha: contaSegura.conta.trocarSenha }));
      return response.status(200).json({ enabled: configurado(), session: true, nome: contaSegura.conta.nome, perfil: contaSegura.conta.perfil, gem: "vila-verde", externo: false, trocarSenha: contaSegura.conta.trocarSenha });
    }
    // A ponte permanece temporariamente apenas para contas que ainda não foram
    // migradas. A migration 020 elimina essa dependência para alunas e professoras.
    const secretaria = await supabaseRpc("validar_acesso", { p_login: login, p_senha: senha });
    const contaSecretaria = secretaria?.[0];
    if (contaSecretaria?.perfil === "secretaria") {
      definirCookie(response, criarSessao({ nome: contaSecretaria.nome || "Coordenação", perfil: "Secretaria", gem: "vila-verde" }));
      return response.status(200).json({ enabled: configurado(), session: true, nome: contaSecretaria.nome || "Coordenação", perfil: "Secretaria", gem: "vila-verde", externo: false });
    }
    // Quando a migration 020 existe, alunas e professoras só podem entrar
    // pela conta com hash bcrypt. Não recorremos mais à senha em texto.
    if (contaSegura.disponivel) return response.status(401).json({ error: "Credenciais inválidas." });
    const pessoas = await supabaseRpc("validar_acesso_gem_pessoas", { p_login: login, p_senha: senha });
    const conta = pessoas?.[0];
    if (!conta) return response.status(401).json({ error: "Credenciais inválidas." });
    definirCookie(response, criarSessao({ nome: conta.nome, perfil: conta.perfil === "professora" ? "Professora" : "Aluna", gem: "vila-verde" }));
    return response.status(200).json({ enabled: configurado(), session: true, nome: conta.nome, perfil: conta.perfil === "professora" ? "Professora" : "Aluna", gem: "vila-verde", externo: false });
  } catch (_) { return response.status(401).json({ error: "Não foi possível validar a sessão." }); }
};
